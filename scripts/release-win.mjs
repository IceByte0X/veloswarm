#!/usr/bin/env node
/**
 * VeloSwarm Windows x64 Commercial Installer (.exe via NSIS) & Portable ZIP Packager
 *
 * Pure Node ESM packager (zero npm runtime dependencies; uses `makensis` + `zip` if available):
 *  1. Builds daemon + web console unless --skip-build is passed.
 *  2. Generates a real multi-resolution Windows `VeloSwarm.ico` from `app-icon-source.png`.
 *  3. Optionally bundles an official SHA-256-verified Node.js v22 LTS win-x64 `node.exe`
 *     into `runtime/node.exe` (default ON unless --no-bundle-node is passed) so Windows users
 *     can install and run VeloSwarm with zero prerequisites.
 *  4. Compiles a bilingual (EN / ZH-CN) NSIS Modern UI 2 per-user installer:
 *     `dist/VeloSwarm-<version>-Setup-Windows-x64.exe`
 *  5. Packages a zero-install portable archive:
 *     `dist/VeloSwarm-<version>-Windows-x64-Portable.zip`
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const appPkgDir = path.join(repoRoot, 'packages', 'agent-app');
const daemonDistDir = path.join(repoRoot, 'packages', 'agent-daemon', 'dist');
const appDistDir = path.join(appPkgDir, 'dist');
const outDistDir = path.join(repoRoot, 'dist');
const cacheDir = path.join(repoRoot, '.cache', 'win-node');

const APP_VERSION = '1.0.0';
const NODE_WIN_VERSION = process.env.VELO_WIN_NODE_VERSION || '22.14.0';

const args = new Set(process.argv.slice(2));
if (args.has('--help') || args.has('-h')) {
  console.log(
    [
      'VeloSwarm Windows x64 Installer & Portable Packager',
      '',
      'Usage:',
      '  node scripts/release-win.mjs [--skip-build] [--no-bundle-node]',
      '',
      'Options:',
      '  --skip-build      Reuse existing dist/ builds for daemon and app',
      '  --no-bundle-node  Build lightweight installer without embedded win-x64 node.exe',
      '  -h, --help        Show this help message',
      '',
      'Environment variables (optional):',
      '  VELO_WIN_NODE_EXE      Path to a pre-downloaded Windows x64 node.exe',
      '  VELO_WIN_NODE_VERSION  Official Node.js version to bundle (default: 22.14.0)',
    ].join('\n')
  );
  process.exit(0);
}

const skipBuild = args.has('--skip-build');
const bundleNode = !args.has('--no-bundle-node');

function runStep(cmd, cmdArgs, options = {}) {
  console.log(`[release-win] $ ${cmd} ${cmdArgs.join(' ')}`);
  execFileSync(cmd, cmdArgs, {
    cwd: repoRoot,
    stdio: 'inherit',
    ...options,
  });
}

function hasCommand(cmd) {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Build a multi-resolution Windows .ico (16, 32, 48, 256 px PNG-in-ICO, Vista+ standard).
 * Uses macOS `sips` when available for crisp downsampling, falling back to single 256px PNG frame.
 */
function buildWindowsIco(sourcePngPath, outputIcoPath) {
  const sizes = [16, 32, 48, 256];
  const pngFrames = [];
  const tmpIconDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veloswarm-ico-'));

  try {
    const canSips = process.platform === 'darwin' && hasCommand('sips');
    if (canSips) {
      for (const sz of sizes) {
        const outPng = path.join(tmpIconDir, `icon-${sz}.png`);
        execFileSync('sips', ['-z', String(sz), String(sz), sourcePngPath, '--out', outPng], {
          stdio: 'pipe',
        });
        pngFrames.push({ size: sz, data: fs.readFileSync(outPng) });
      }
    } else {
      pngFrames.push({ size: 256, data: fs.readFileSync(sourcePngPath) });
    }
  } finally {
    fs.rmSync(tmpIconDir, { recursive: true, force: true });
  }

  const headerSize = 6;
  const dirEntrySize = 16;
  const count = pngFrames.length;
  let offset = headerSize + dirEntrySize * count;

  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = ICO
  header.writeUInt16LE(count, 4);

  const entries = [];
  for (const frame of pngFrames) {
    const entry = Buffer.alloc(dirEntrySize);
    const dim = frame.size >= 256 ? 0 : frame.size;
    entry.writeUInt8(dim, 0); // width
    entry.writeUInt8(dim, 1); // height
    entry.writeUInt8(0, 2); // color palette
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(frame.data.length, 8); // bytes in resource
    entry.writeUInt32LE(offset, 12); // offset
    entries.push(entry);
    offset += frame.data.length;
  }

  const icoBuffer = Buffer.concat([header, ...entries, ...pngFrames.map((f) => f.data)]);
  fs.writeFileSync(outputIcoPath, icoBuffer);
  console.log(
    `[release-win] Generated Windows multi-size icon: ${path.basename(outputIcoPath)} (${pngFrames.length} frame(s), ${icoBuffer.length} bytes)`
  );
}

function downloadWithTimeout(url, destPath, maxSeconds = 90) {
  if (hasCommand('curl')) {
    execFileSync(
      'curl',
      ['-fsSL', '--connect-timeout', '10', '--max-time', String(maxSeconds), url, '-o', destPath],
      { cwd: repoRoot, stdio: 'pipe' }
    );
    return;
  }
  throw new Error('curl not available');
}

async function fetchToFile(url, destPath, timeoutMs = 90_000) {
  try {
    downloadWithTimeout(url, destPath, Math.ceil(timeoutMs / 1000));
    return;
  } catch {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetch(url, { signal: controller.signal });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = Buffer.from(await resp.arrayBuffer());
      fs.writeFileSync(destPath, buf);
    } finally {
      clearTimeout(timer);
    }
  }
}

async function resolveWindowsNodeExe() {
  const explicit = (process.env.VELO_WIN_NODE_EXE || '').trim();
  if (explicit && fs.existsSync(explicit)) {
    console.log(`[release-win] Using pre-supplied win-x64 node.exe: ${explicit}`);
    return explicit;
  }

  fs.mkdirSync(cacheDir, { recursive: true });
  const cachedExe = path.join(cacheDir, `node-v${NODE_WIN_VERSION}-win-x64.exe`);
  if (fs.existsSync(cachedExe) && fs.statSync(cachedExe).size > 20 * 1024 * 1024) {
    console.log(`[release-win] Using cached win-x64 node.exe: ${path.relative(repoRoot, cachedExe)}`);
    return cachedExe;
  }

  const mirrorBases = [
    process.env.VELO_WIN_NODE_MIRROR || '',
    `https://npmmirror.com/mirrors/node/v${NODE_WIN_VERSION}`,
    `https://nodejs.org/dist/v${NODE_WIN_VERSION}`,
  ].filter(Boolean);

  let lastError = null;
  for (const baseUrl of mirrorBases) {
    const sumsUrl = `${baseUrl.replace(/\/+$/, '')}/SHASUMS256.txt`;
    const exeUrl = `${baseUrl.replace(/\/+$/, '')}/win-x64/node.exe`;
    const tmpSums = `${cachedExe}.sums.tmp`;
    const tmpFile = `${cachedExe}.tmp`;
    try {
      console.log(`[release-win] Downloading Node.js v${NODE_WIN_VERSION} win-x64 runtime from ${baseUrl}...`);
      await fetchToFile(sumsUrl, tmpSums, 20_000);
      const sumsText = fs.readFileSync(tmpSums, 'utf-8');
      const expectedMatch = sumsText.match(/^([a-f0-9]{64})\s+win-x64\/node\.exe$/m);
      if (!expectedMatch) {
        throw new Error(`Could not locate win-x64/node.exe hash in ${sumsUrl}`);
      }
      const expectedSha = expectedMatch[1].toLowerCase();

      await fetchToFile(exeUrl, tmpFile, 90_000);
      const exeBuf = fs.readFileSync(tmpFile);
      const actualSha = crypto.createHash('sha256').update(exeBuf).digest('hex').toLowerCase();
      if (actualSha !== expectedSha) {
        throw new Error(`SHA-256 mismatch for win-x64/node.exe (expected ${expectedSha}, got ${actualSha})`);
      }

      fs.renameSync(tmpFile, cachedExe);
      fs.rmSync(tmpSums, { force: true });
      console.log(
        `[release-win] Verified & cached win-x64 node.exe (${(exeBuf.length / (1024 * 1024)).toFixed(1)} MB, SHA-256 OK)`
      );
      return cachedExe;
    } catch (err) {
      lastError = err;
      fs.rmSync(tmpSums, { force: true });
      fs.rmSync(tmpFile, { force: true });
      console.warn(`[release-win] Mirror ${baseUrl} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw lastError || new Error('Unable to download Node.js win-x64 runtime');
}

function buildNsisScript({ stageDir, outputExePath, icoPath, version, hasBundledNode }) {
  const esc = (p) => p.replace(/\\/g, '\\\\');
  const stageWin = esc(stageDir);
  const outWin = esc(outputExePath);
  const icoWin = esc(icoPath);
  const licensePath = esc(path.join(stageDir, 'LICENSE'));

  return `!include "MUI2.nsh"
!include "FileFunc.nsh"

Unicode True
Name "VeloSwarm ${version}"
OutFile "${outWin}"
InstallDir "$LOCALAPPDATA\\VeloSwarm"
InstallDirRegKey HKCU "Software\\VeloSwarm" "InstallDir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 32

!define MUI_ABORTWARNING
!define MUI_ICON "${icoWin}"
!define MUI_UNICON "${icoWin}"
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION "LaunchVeloSwarm"
!define MUI_FINISHPAGE_RUN_TEXT "Launch VeloSwarm"

Function LaunchVeloSwarm
  Exec '"$SYSDIR\\wscript.exe" "$INSTDIR\\native\\VeloSwarm.vbs"'
FunctionEnd

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "${licensePath}"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

VIProductVersion "${version}.0"
VIAddVersionKey "ProductName" "VeloSwarm"
VIAddVersionKey "CompanyName" "VeloSwarm Contributors"
VIAddVersionKey "FileDescription" "VeloSwarm Local Multi-Agent Command Center Installer"
VIAddVersionKey "FileVersion" "${version}.0"
VIAddVersionKey "ProductVersion" "${version}"
VIAddVersionKey "LegalCopyright" "Copyright (c) 2026 VeloSwarm Contributors"

Section "VeloSwarm Core" SecCore
  SectionIn RO
  SetOutPath "$INSTDIR"

  ; Gracefully stop any running bundled VeloSwarm processes before upgrading
  nsExec::ExecToLog 'powershell.exe -NoProfile -WindowStyle Hidden -Command "Get-CimInstance Win32_Process | Where-Object { $$_.CommandLine -like ''*VeloSwarm*'' -and ($$_.Name -eq ''node.exe'' -or $$_.Name -eq ''powershell.exe'') } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"'

  File /r "${stageWin}\\*"

  WriteRegStr HKCU "Software\\VeloSwarm" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\\VeloSwarm" "Version" "${version}"
  WriteRegStr HKCU "Software\\VeloSwarm" "RuntimeMode" "${hasBundledNode ? 'bundled-node' : 'system-node'}"

  ; Start Menu shortcuts
  CreateDirectory "$SMPROGRAMS\\VeloSwarm"
  CreateShortCut "$SMPROGRAMS\\VeloSwarm\\VeloSwarm.lnk" "$SYSDIR\\wscript.exe" '"$INSTDIR\\native\\VeloSwarm.vbs"' "$INSTDIR\\native\\VeloSwarm.ico" 0
  CreateShortCut "$SMPROGRAMS\\VeloSwarm\\Uninstall VeloSwarm.lnk" "$INSTDIR\\Uninstall.exe" "" "$INSTDIR\\native\\VeloSwarm.ico" 0

  ; Desktop shortcut
  CreateShortCut "$DESKTOP\\VeloSwarm.lnk" "$SYSDIR\\wscript.exe" '"$INSTDIR\\native\\VeloSwarm.vbs"' "$INSTDIR\\native\\VeloSwarm.ico" 0

  ; Write uninstaller and Add/Remove Programs metadata
  WriteUninstaller "$INSTDIR\\Uninstall.exe"
  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\VeloSwarm" "DisplayName" "VeloSwarm ${version}"
  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\VeloSwarm" "DisplayVersion" "${version}"
  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\VeloSwarm" "Publisher" "VeloSwarm Contributors"
  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\VeloSwarm" "DisplayIcon" "$INSTDIR\\native\\VeloSwarm.ico"
  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\VeloSwarm" "UninstallString" '"$INSTDIR\\Uninstall.exe"'
  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\VeloSwarm" "InstallLocation" "$INSTDIR"
  WriteRegDWORD HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\VeloSwarm" "NoModify" 1
  WriteRegDWORD HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\VeloSwarm" "NoRepair" 1

  \${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\VeloSwarm" "EstimatedSize" "$0"
SectionEnd

Section "Uninstall"
  nsExec::ExecToLog 'powershell.exe -NoProfile -WindowStyle Hidden -Command "Get-CimInstance Win32_Process | Where-Object { $$_.CommandLine -like ''*VeloSwarm*'' -and ($$_.Name -eq ''node.exe'' -or $$_.Name -eq ''powershell.exe'') } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"'

  Delete "$DESKTOP\\VeloSwarm.lnk"
  Delete "$SMPROGRAMS\\VeloSwarm\\VeloSwarm.lnk"
  Delete "$SMPROGRAMS\\VeloSwarm\\Uninstall VeloSwarm.lnk"
  RMDir "$SMPROGRAMS\\VeloSwarm"

  RMDir /r "$INSTDIR"
  DeleteRegKey HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\VeloSwarm"
  DeleteRegKey HKCU "Software\\VeloSwarm"
SectionEnd
`;
}

async function main() {
  if (!skipBuild) {
    runStep('npm', ['run', 'build:daemon']);
    runStep('npm', ['run', 'build:app']);
  }

  const requiredFiles = [
    path.join(daemonDistDir, 'daemon.mjs'),
    path.join(appDistDir, 'server.mjs'),
    path.join(appDistDir, 'web', 'index.html'),
    path.join(appDistDir, 'web', 'app.js'),
    path.join(appDistDir, 'web', 'styles.css'),
  ];
  for (const f of requiredFiles) {
    if (!fs.existsSync(f)) {
      console.error(`[release-win] Missing build artifact: ${path.relative(repoRoot, f)}`);
      process.exit(1);
    }
  }

  fs.mkdirSync(outDistDir, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veloswarm-win-pkg-'));
  const stageDir = path.join(workDir, `VeloSwarm-${APP_VERSION}-Windows-x64`);
  const stageAppDir = path.join(stageDir, 'app');
  const stageWebDir = path.join(stageAppDir, 'web');
  const stageDaemonDir = path.join(stageDir, 'daemon');
  const stageNativeDir = path.join(stageDir, 'native');
  const stageSkillsDir = path.join(stageDir, 'skills');

  try {
    fs.mkdirSync(stageWebDir, { recursive: true });
    fs.mkdirSync(stageDaemonDir, { recursive: true });
    fs.mkdirSync(stageNativeDir, { recursive: true });
    fs.mkdirSync(stageSkillsDir, { recursive: true });

    // 1. Copy app server + web bundle (app.js, split chunks, styles, logos, icon)
    fs.copyFileSync(path.join(appDistDir, 'server.mjs'), path.join(stageAppDir, 'server.mjs'));
    fs.cpSync(path.join(appDistDir, 'web'), stageWebDir, { recursive: true });

    // 2. Copy daemon runtime
    fs.copyFileSync(path.join(daemonDistDir, 'daemon.mjs'), path.join(stageDaemonDir, 'daemon.mjs'));
    const veloToolSrc = path.join(daemonDistDir, 'velo-tool.mjs');
    if (fs.existsSync(veloToolSrc)) {
      fs.copyFileSync(veloToolSrc, path.join(stageDaemonDir, 'velo-tool.mjs'));
    }

    // 3. Copy built-in app skills
    const srcSkillsDir = path.join(appPkgDir, 'skills');
    if (fs.existsSync(srcSkillsDir)) {
      fs.cpSync(srcSkillsDir, stageSkillsDir, { recursive: true });
    }

    // 4. Copy Windows native launchers & generate VeloSwarm.ico
    for (const nativeFile of ['win-tray.ps1', 'VeloSwarm-Launch.ps1', 'VeloSwarm.vbs']) {
      const src = path.join(appPkgDir, 'native', nativeFile);
      if (!fs.existsSync(src)) {
        throw new Error(`Missing Windows native file: ${src}`);
      }
      fs.copyFileSync(src, path.join(stageNativeDir, nativeFile));
    }

    const icoSrcPng = fs.existsSync(path.join(appDistDir, 'web', 'app-icon.png'))
      ? path.join(appDistDir, 'web', 'app-icon.png')
      : path.join(appPkgDir, 'assets', 'app-icon-source.png');
    const stageIcoPath = path.join(stageNativeDir, 'VeloSwarm.ico');
    buildWindowsIco(icoSrcPng, stageIcoPath);

    // 5. Add convenient root VeloSwarm.cmd for portable/CLI users
    const cmdLauncher = [
      '@echo off',
      'setlocal',
      'wscript.exe "%~dp0native\\VeloSwarm.vbs"',
      '',
    ].join('\r\n');
    fs.writeFileSync(path.join(stageDir, 'VeloSwarm.cmd'), cmdLauncher, 'utf-8');

    // 6. Copy licenses and READMEs
    for (const docFile of ['LICENSE', 'LICENSE-MIT', 'LICENSE-AGPL-3.0', 'README.md', 'README.en.md']) {
      const src = path.join(repoRoot, docFile);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(stageDir, docFile));
      }
    }

    // 7. Optionally bundle official verified win-x64 node.exe for zero-dependency Windows install
    let hasBundledNode = false;
    if (bundleNode) {
      try {
        const nodeExePath = await resolveWindowsNodeExe();
        const runtimeDir = path.join(stageDir, 'runtime');
        fs.mkdirSync(runtimeDir, { recursive: true });
        fs.copyFileSync(nodeExePath, path.join(runtimeDir, 'node.exe'));
        hasBundledNode = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[release-win] Warning: could not bundle win-x64 node.exe (${msg}); falling back to system Node.js 20+.`);
      }
    }

    // 8. Package Portable ZIP archive
    const portableZipName = `VeloSwarm-${APP_VERSION}-Windows-x64-Portable.zip`;
    const portableZipPath = path.join(outDistDir, portableZipName);
    if (fs.existsSync(portableZipPath)) fs.unlinkSync(portableZipPath);

    if (process.platform === 'win32') {
      runStep('powershell.exe', [
        '-NoProfile',
        '-Command',
        `Compress-Archive -Path "${stageDir}" -DestinationPath "${portableZipPath}" -Force`,
      ]);
    } else if (hasCommand('zip')) {
      runStep('zip', ['-r', '-q', portableZipPath, path.basename(stageDir)], { cwd: workDir });
    } else if (hasCommand('7z')) {
      runStep('7z', ['a', '-tzip', portableZipPath, path.basename(stageDir)], { cwd: workDir });
    } else {
      throw new Error('Neither zip nor 7z is available to create Windows portable archive');
    }

    const zipStats = fs.statSync(portableZipPath);
    console.log(
      `[release-win] Portable ZIP ready: ${portableZipPath} (${(zipStats.size / (1024 * 1024)).toFixed(2)} MB)`
    );

    // 9. Compile NSIS Setup .exe installer when makensis is installed
    const setupExeName = `VeloSwarm-${APP_VERSION}-Setup-Windows-x64.exe`;
    const setupExePath = path.join(outDistDir, setupExeName);
    if (hasCommand('makensis')) {
      const nsiPath = path.join(workDir, 'veloswarm-installer.nsi');
      const nsiSource = buildNsisScript({
        stageDir,
        outputExePath: setupExePath,
        icoPath: stageIcoPath,
        version: APP_VERSION,
        hasBundledNode,
      });
      fs.writeFileSync(nsiPath, nsiSource, 'utf-8');
      runStep('makensis', ['-V2', nsiPath]);
      const exeStats = fs.statSync(setupExePath);
      console.log(
        `[release-win] Windows Setup EXE ready: ${setupExePath} (${(exeStats.size / (1024 * 1024)).toFixed(2)} MB, runtime=${hasBundledNode ? `bundled Node v${NODE_WIN_VERSION}` : 'system Node 20+'})`
      );
    } else {
      console.warn('[release-win] `makensis` not found; skipped .exe installer compilation (Portable ZIP was built). Install NSIS (`brew install nsis` / `apt-get install nsis` / `choco install nsis`) to compile Setup .exe.');
    }

    // 10. Generate unified SHA256SUMS.txt across all release binaries in dist/
    const releaseFiles = fs
      .readdirSync(outDistDir)
      .filter((f) => /^VeloSwarm-.*\.(dmg|exe|zip)$/i.test(f))
      .sort();
    const checksumLines = releaseFiles.map((fileName) => {
      const buf = fs.readFileSync(path.join(outDistDir, fileName));
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      return `${sha}  ${fileName}`;
    });
    if (checksumLines.length > 0) {
      const sumsPath = path.join(outDistDir, 'SHA256SUMS.txt');
      fs.writeFileSync(sumsPath, `${checksumLines.join('\n')}\n`, 'utf-8');
      console.log(`[release-win] Updated ${path.relative(repoRoot, sumsPath)} (${checksumLines.length} asset(s))`);
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`[release-win] Fatal error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
