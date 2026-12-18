import esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const pkgDir = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(pkgDir, 'dist');
const distWebDir = path.join(distDir, 'web');
const srcWebDir = path.join(pkgDir, 'src', 'web');
const tsconfigPath = path.join(pkgDir, 'tsconfig.json');

const nodeExternals = [
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
];

fs.mkdirSync(distWebDir, { recursive: true });

// 1. Build local Node app server (ESM CLI + programmatic API for headless E2E & cross-platform)
const serverOut = path.join(distDir, 'server.mjs');
await esbuild.build({
  banner: {
    js: '#!/usr/bin/env node\n/* VeloSwarm App Server — standalone local control console host */',
  },
  entryPoints: [path.join(pkgDir, 'src', 'server.ts')],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'esm',
  external: nodeExternals,
  tsconfig: tsconfigPath,
  outfile: serverOut,
});
fs.chmodSync(serverOut, 0o755);
console.log(`Built ${path.relative(process.cwd(), serverOut)}`);

// 2. Build Apple Liquid Glass Desktop UI bundle (ESM code splitting)
const distChunksDir = path.join(distWebDir, 'chunks');
fs.rmSync(distChunksDir, { recursive: true, force: true });
const webOut = path.join(distWebDir, 'app.js');
await esbuild.build({
  entryPoints: { app: path.join(srcWebDir, 'main.ts') },
  bundle: true,
  splitting: true,
  minify: true,
  platform: 'browser',
  target: 'es2022',
  format: 'esm',
  outdir: distWebDir,
  chunkNames: 'chunks/[name]-[hash]',
  tsconfig: tsconfigPath,
});
const appJsBytes = fs.existsSync(webOut) ? fs.statSync(webOut).size : 0;
const splitChunkCount = fs.existsSync(distChunksDir)
  ? fs.readdirSync(distChunksDir).filter((f) => f.endsWith('.js')).length
  : 0;
console.log(
  `Built ${path.relative(process.cwd(), webOut)} (${(appJsBytes / 1024).toFixed(1)} KB, ${appJsBytes} bytes) + ${splitChunkCount} split chunk(s)`
);

// 3. Copy static UI assets (index.html, styles.css, assets/agent-logos/)
for (const asset of ['index.html', 'styles.css']) {
  const srcFile = path.join(srcWebDir, asset);
  const dstFile = path.join(distWebDir, asset);
  fs.copyFileSync(srcFile, dstFile);
  console.log(`Copied ${path.relative(process.cwd(), dstFile)}`);
}
const fallbackAppIconSrc = path.join(pkgDir, 'assets', 'app-icon-source.png');
const fallbackAppIconDst = path.join(distWebDir, 'app-icon.png');
if (fs.existsSync(fallbackAppIconSrc)) {
  fs.copyFileSync(fallbackAppIconSrc, fallbackAppIconDst);
  console.log(`Copied ${path.relative(process.cwd(), fallbackAppIconDst)}`);
}
const srcLogosDir = path.join(srcWebDir, 'assets', 'agent-logos');
const distLogosDir = path.join(distWebDir, 'assets', 'agent-logos');
if (fs.existsSync(srcLogosDir)) {
  fs.rmSync(distLogosDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(distLogosDir), { recursive: true });
  fs.cpSync(srcLogosDir, distLogosDir, { recursive: true });
  console.log(`Copied ${path.relative(process.cwd(), distLogosDir)}`);
}

// 4. On macOS, assemble the full native `VeloSwarm.app` desktop application bundle
if (process.platform === 'darwin') {
  const legacyBundleDir = path.join(distDir, 'Synapse Agent.app');
  if (fs.existsSync(legacyBundleDir)) {
    fs.rmSync(legacyBundleDir, { recursive: true, force: true });
  }
  const appBundleDir = path.join(distDir, 'VeloSwarm.app');
  const contentsDir = path.join(appBundleDir, 'Contents');
  const macosDir = path.join(contentsDir, 'MacOS');
  const resourcesDir = path.join(contentsDir, 'Resources');
  const bundleWebDir = path.join(resourcesDir, 'web');
  const bundleDaemonDir = path.join(resourcesDir, 'daemon');
  const bundleSkillsDir = path.join(resourcesDir, 'skills');
  const tmpBuildDir = path.join(distDir, 'tmp');

  fs.mkdirSync(macosDir, { recursive: true });
  fs.mkdirSync(bundleWebDir, { recursive: true });
  fs.mkdirSync(bundleDaemonDir, { recursive: true });
  fs.mkdirSync(bundleSkillsDir, { recursive: true });
  fs.mkdirSync(tmpBuildDir, { recursive: true });

  // 4a. Generate Display-P3 Apple Liquid Glass AppIcon.icns + 512px app-icon.png
  const iconBuilderSrc = path.join(pkgDir, 'native', 'build-icns.swift');
  const iconBuilderBin = path.join(tmpBuildDir, 'build-icns');
  const customIconPng = path.join(pkgDir, 'assets', 'app-icon-source.png');
  const appIcnsPath = path.join(resourcesDir, 'AppIcon.icns');
  const webIconPngPath = path.join(distWebDir, 'app-icon.png');

  if (fs.existsSync(iconBuilderSrc)) {
    try {
      execFileSync(
        'swiftc',
        ['-framework', 'AppKit', '-framework', 'CoreGraphics', '-O', iconBuilderSrc, '-o', iconBuilderBin],
        { stdio: 'pipe' }
      );
      const args = [appIcnsPath, webIconPngPath];
      if (fs.existsSync(customIconPng)) args.push(customIconPng);
      execFileSync(iconBuilderBin, args, { stdio: 'inherit' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[agent-app] Warning: AppIcon generation skipped: ${msg}`);
    }
  }

  // 4b. Compile native Cocoa + WKWebView macOS Desktop App executable
  const macAppSrc = path.join(pkgDir, 'native', 'SynapseAgentApp.swift');
  const macAppBin = path.join(macosDir, 'VeloSwarm');
  if (fs.existsSync(macAppSrc)) {
    try {
      execFileSync(
        'swiftc',
        [
          '-framework',
          'Cocoa',
          '-framework',
          'WebKit',
          '-framework',
          'UniformTypeIdentifiers',
          '-framework',
          'AVFoundation',
          '-framework',
          'LocalAuthentication',
          '-O',
          macAppSrc,
          '-o',
          macAppBin,
        ],
        { stdio: 'pipe' }
      );
      fs.chmodSync(macAppBin, 0o755);
      console.log(`Compiled ${path.relative(process.cwd(), macAppBin)}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[agent-app] Error: VeloSwarm.app compilation failed: ${msg}`);
      process.exit(1);
    }
  }

  // 4c. Write macOS Bundle Info.plist
  const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>VeloSwarm</string>
  <key>CFBundleExecutable</key>
  <string>VeloSwarm</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.veloswarm.app</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>VeloSwarm</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>100</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>VeloSwarm uses the microphone for local voice dictation and Whisper transcription.</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
`;
  fs.writeFileSync(path.join(contentsDir, 'Info.plist'), infoPlist, 'utf-8');

  // 4d. Bundle UI assets & daemon runtime inside VeloSwarm.app/Contents/Resources/
  for (const name of ['index.html', 'app.js', 'styles.css', 'app-icon.png']) {
    const src = path.join(distWebDir, name);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(bundleWebDir, name));
    }
  }
  const bundleChunksDir = path.join(bundleWebDir, 'chunks');
  fs.rmSync(bundleChunksDir, { recursive: true, force: true });
  if (fs.existsSync(distChunksDir)) {
    fs.cpSync(distChunksDir, bundleChunksDir, { recursive: true });
    const bundledChunks = fs.readdirSync(bundleChunksDir).filter((f) => f.endsWith('.js')).length;
    console.log(
      `Bundled ${bundledChunks} split chunk(s) into ${path.relative(process.cwd(), bundleChunksDir)}`
    );
  }
  const bundleLogosDir = path.join(bundleWebDir, 'assets', 'agent-logos');
  if (fs.existsSync(distLogosDir)) {
    fs.rmSync(bundleLogosDir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(bundleLogosDir), { recursive: true });
    fs.cpSync(distLogosDir, bundleLogosDir, { recursive: true });
    console.log(`Bundled agent logos into ${path.relative(process.cwd(), bundleLogosDir)}`);
  }
  const builtDaemon = path.resolve(pkgDir, '..', 'agent-daemon', 'dist', 'daemon.mjs');
  if (fs.existsSync(builtDaemon)) {
    fs.copyFileSync(builtDaemon, path.join(bundleDaemonDir, 'daemon.mjs'));
  }
  const builtVeloTool = path.resolve(pkgDir, '..', 'agent-daemon', 'dist', 'velo-tool.mjs');
  if (fs.existsSync(builtVeloTool)) {
    const dstVeloTool = path.join(bundleDaemonDir, 'velo-tool.mjs');
    fs.copyFileSync(builtVeloTool, dstVeloTool);
    fs.chmodSync(dstVeloTool, 0o755);
  }

  // 4d-2. Bundle App-native built-in skills directly inside VeloSwarm.app/Contents/Resources/skills/
  const srcSkillsDir = path.join(pkgDir, 'skills');
  if (fs.existsSync(srcSkillsDir)) {
    fs.rmSync(bundleSkillsDir, { recursive: true, force: true });
    fs.cpSync(srcSkillsDir, bundleSkillsDir, { recursive: true });
    console.log(`Bundled native App skills into ${path.relative(process.cwd(), bundleSkillsDir)}`);
  }

  // 4d-3. Bundle Velo runtime binaries (cua / cua-driver) if VELO_BUNDLE_RUNTIME_DIR is set
  const bundleRuntimeDir = path.join(resourcesDir, 'runtime', 'bin');
  const veloBundleRuntimeDir = process.env.VELO_BUNDLE_RUNTIME_DIR || '';
  if (veloBundleRuntimeDir && fs.existsSync(veloBundleRuntimeDir) && fs.statSync(veloBundleRuntimeDir).isDirectory()) {
    fs.mkdirSync(bundleRuntimeDir, { recursive: true });
    let copiedCount = 0;
    for (const binName of ['cua', 'cua-driver']) {
      const srcBin = path.join(veloBundleRuntimeDir, binName);
      if (fs.existsSync(srcBin) && fs.statSync(srcBin).isFile()) {
        fs.copyFileSync(srcBin, path.join(bundleRuntimeDir, binName));
        fs.chmodSync(path.join(bundleRuntimeDir, binName), 0o755);
        copiedCount += 1;
        console.log(`Bundled runtime binary: ${binName}`);
      }
    }
    if (copiedCount > 0) {
      console.log(`Bundled ${copiedCount} runtime binary(s) into ${path.relative(process.cwd(), bundleRuntimeDir)}`);
    }
  } else {
    console.log('[agent-app] Velo runtime binaries not bundled (set VELO_BUNDLE_RUNTIME_DIR to enable)');
  }

  // 4e. Ad-hoc sign bundle so macOS Sequoia/Tahoe launches smoothly
  try {
    execFileSync('codesign', ['--force', '--deep', '--sign', '-', appBundleDir], { stdio: 'pipe' });
    console.log(`Assembled & signed ${path.relative(process.cwd(), appBundleDir)}`);
  } catch {
    console.log(`Assembled ${path.relative(process.cwd(), appBundleDir)}`);
  }

  // 4f. Also keep standalone menu bar tray binary built for CLI/E2E parity
  const swiftTraySrc = path.join(pkgDir, 'native', 'macos-tray.swift');
  const trayOut = path.join(distDir, 'SynapseAgentTray');
  if (fs.existsSync(swiftTraySrc)) {
    try {
      execFileSync('swiftc', ['-framework', 'Cocoa', '-O', swiftTraySrc, '-o', trayOut], {
        stdio: 'pipe',
      });
      fs.chmodSync(trayOut, 0o755);
      console.log(`Compiled ${path.relative(process.cwd(), trayOut)}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[agent-app] Warning: skipped macOS tray compilation: ${msg}`);
    }
  }

  // Clean temporary build scratch folder
  fs.rmSync(tmpBuildDir, { recursive: true, force: true });
}
