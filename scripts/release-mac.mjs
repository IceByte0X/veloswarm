#!/usr/bin/env node
/**
 * VeloSwarm macOS Commercial DMG Release Packager
 *
 * Pure Node ESM packager (zero third-party dependencies):
 *  1. Builds daemon + VeloSwarm.app unless --skip-build is specified.
 *  2. Signs VeloSwarm.app with Developer ID Application when APPLE_SIGN_IDENTITY is set,
 *     otherwise packages a local ad-hoc/unsigned verification DMG with release guidance.
 *  3. Stages VeloSwarm.app + /Applications symlink and creates a compressed UDZO DMG:
 *     dist/VeloSwarm-<version>-macOS-<arch>.dmg
 *  4. Signs, notarizes, and staples the DMG when both APPLE_SIGN_IDENTITY and
 *     APPLE_NOTARY_PROFILE are configured.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const appBundlePath = path.join(repoRoot, 'packages', 'agent-app', 'dist', 'VeloSwarm.app');
const outDistDir = path.join(repoRoot, 'dist');

const args = new Set(process.argv.slice(2));
if (args.has('--help') || args.has('-h')) {
  console.log(
    [
      'VeloSwarm macOS DMG Release Packager',
      '',
      'Usage:',
      '  node scripts/release-mac.mjs [--skip-build]',
      '',
      'Options:',
      '  --skip-build  Reuse existing packages/agent-app/dist/VeloSwarm.app without rebuilding',
      '  -h, --help    Show this help message',
      '',
      'Environment variables (optional, for signed & notarized commercial releases):',
      '  APPLE_SIGN_IDENTITY   Developer ID Application signing identity',
      '  APPLE_NOTARY_PROFILE  Keychain profile name configured via `xcrun notarytool store-credentials`',
    ].join('\n')
  );
  process.exit(0);
}

if (process.platform !== 'darwin') {
  console.error('[release-mac] macOS (darwin) is required to build and package VeloSwarm.dmg.');
  process.exit(1);
}

const skipBuild = args.has('--skip-build');
const signIdentity = (process.env.APPLE_SIGN_IDENTITY || '').trim();
const notaryProfile = (process.env.APPLE_NOTARY_PROFILE || '').trim();

function runStep(cmd, cmdArgs, options = {}) {
  console.log(`[release-mac] $ ${cmd} ${cmdArgs.join(' ')}`);
  execFileSync(cmd, cmdArgs, {
    cwd: repoRoot,
    stdio: 'inherit',
    ...options,
  });
}

function readBundleShortVersion(bundlePath) {
  const plistPath = path.join(bundlePath, 'Contents', 'Info.plist');
  if (!fs.existsSync(plistPath)) return '1.0.0';
  const raw = fs.readFileSync(plistPath, 'utf-8');
  const match = raw.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
  return match && match[1] ? match[1].trim() : '1.0.0';
}

if (!skipBuild) {
  runStep('npm', ['run', 'build:daemon']);
  runStep('npm', ['run', 'build:app']);
}

if (!fs.existsSync(appBundlePath)) {
  console.error(
    `[release-mac] Missing app bundle: ${path.relative(repoRoot, appBundlePath)}. Run without --skip-build or execute \`npm run build:daemon && npm run build:app\` first.`
  );
  process.exit(1);
}

if (signIdentity) {
  console.log(`[release-mac] Signing VeloSwarm.app with Developer ID identity: ${signIdentity}`);
  runStep('codesign', [
    '--force',
    '--deep',
    '--options',
    'runtime',
    '--timestamp',
    '--sign',
    signIdentity,
    appBundlePath,
  ]);
  runStep('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appBundlePath]);
} else {
  console.log('');
  console.log('[release-mac] NOTICE: Building a local unsigned/ad-hoc verification DMG.');
  console.log('[release-mac] For a signed and notarized commercial macOS release, set:');
  console.log('[release-mac]   export APPLE_SIGN_IDENTITY="Developer ID Application: <Organization> (<TEAM_ID>)"');
  console.log('[release-mac]   export APPLE_NOTARY_PROFILE="<notarytool-keychain-profile>"');
  console.log('[release-mac]   npm run package:mac-dmg');
  console.log('');
}

const version = readBundleShortVersion(appBundlePath);
const arch = process.arch;
const dmgFileName = `VeloSwarm-${version}-macOS-${arch}.dmg`;
const dmgPath = path.join(outDistDir, dmgFileName);

fs.mkdirSync(outDistDir, { recursive: true });
const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veloswarm-dmg-stage-'));

try {
  const stagedAppPath = path.join(stageDir, 'VeloSwarm.app');
  runStep('ditto', [appBundlePath, stagedAppPath]);
  fs.symlinkSync('/Applications', path.join(stageDir, 'Applications'));

  runStep('hdiutil', [
    'create',
    '-volname',
    'VeloSwarm',
    '-srcfolder',
    stageDir,
    '-ov',
    '-format',
    'UDZO',
    dmgPath,
  ]);

  if (signIdentity && notaryProfile) {
    console.log('[release-mac] Signing DMG and submitting to Apple Notary Service...');
    runStep('codesign', ['--force', '--timestamp', '--sign', signIdentity, dmgPath]);
    runStep('xcrun', [
      'notarytool',
      'submit',
      dmgPath,
      '--keychain-profile',
      notaryProfile,
      '--wait',
    ]);
    runStep('xcrun', ['stapler', 'staple', dmgPath]);
  } else if (signIdentity) {
    runStep('codesign', ['--force', '--timestamp', '--sign', signIdentity, dmgPath]);
    console.log(
      '[release-mac] DMG signed with Developer ID. Set APPLE_NOTARY_PROFILE to enable Apple notarization & stapling.'
    );
  }
} finally {
  fs.rmSync(stageDir, { recursive: true, force: true });
}

const stats = fs.statSync(dmgPath);
const sizeMb = (stats.size / (1024 * 1024)).toFixed(2);
console.log(
  `[release-mac] Packaged DMG ready: ${dmgPath} (${stats.size} bytes / ${sizeMb} MB)`
);
