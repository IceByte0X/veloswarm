#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repoRoot = process.cwd();
const primaryVaultRoot = path.resolve(repoRoot, '..');
const primaryPluginDir = path.join(primaryVaultRoot, '.obsidian', 'plugins', 'agent-task-bridge');
const args = process.argv.slice(2);
const syncAllVaults = args.includes('--all-vaults');
const withTheme = args.includes('--with-theme');
const lightTheme = args.includes('--light-theme');
const explicitTheme = (args.find((a) => a.startsWith('--theme=')) || '').slice('--theme='.length).trim();

function parseVaultArgs(argv) {
  const vaults = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--vault=')) {
      const p = a.slice('--vault='.length).trim();
      if (p) vaults.push(p);
    } else if (a === '--vault' && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      vaults.push(argv[i + 1].trim());
      i += 1;
    } else if (!a.startsWith('--') && fs.existsSync(a)) {
      vaults.push(a);
    }
  }
  return vaults;
}

const explicitVaults = parseVaultArgs(args);

const builtMain = fs.readFileSync(path.join(repoRoot, 'main.js'), 'utf-8');
if (!builtMain.includes("'synapse-bridge-view'") && !builtMain.includes('"synapse-bridge-view"')) {
  console.error('Expected synapse-bridge-view constant in built main.js');
  process.exit(1);
}

// Preserve 'agent-chat-view' view type in the live copy so existing open sidebar stays attached
const liveMain = builtMain.replace(/['"]synapse-bridge-view['"]/g, "'agent-chat-view'");
const srcManifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'manifest.json'), 'utf-8'));
const builtMcp = path.join(repoRoot, 'mcp-server', 'dist', 'synapse-mcp.mjs');
const builtDaemon = path.join(repoRoot, 'packages', 'agent-daemon', 'dist', 'daemon.mjs');
const primaryDataPath = path.join(primaryPluginDir, 'data.json');
const themesBaseDir = path.join(repoRoot, 'assets', 'obsidian-theme');

function getObsidianConfigPath() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'obsidian', 'obsidian.json');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'obsidian', 'obsidian.json');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'obsidian', 'obsidian.json');
}

function syncTargetVault(vaultRoot, enableInCommunityPlugins = false) {
  const obsDir = path.join(vaultRoot, '.obsidian');
  const targetPluginDir = path.join(obsDir, 'plugins', 'agent-task-bridge');
  fs.mkdirSync(targetPluginDir, { recursive: true });

  fs.writeFileSync(path.join(targetPluginDir, 'main.js'), liveMain, 'utf-8');
  fs.copyFileSync(path.join(repoRoot, 'styles.css'), path.join(targetPluginDir, 'styles.css'));
  if (fs.existsSync(builtMcp)) {
    fs.copyFileSync(builtMcp, path.join(targetPluginDir, 'synapse-mcp.mjs'));
  }
  if (fs.existsSync(builtDaemon)) {
    fs.copyFileSync(builtDaemon, path.join(targetPluginDir, 'daemon.mjs'));
  }

  const targetManifestPath = path.join(targetPluginDir, 'manifest.json');
  const liveManifest = fs.existsSync(targetManifestPath)
    ? JSON.parse(fs.readFileSync(targetManifestPath, 'utf-8'))
    : { id: 'agent-task-bridge' };

  liveManifest.id = 'agent-task-bridge';
  liveManifest.name = srcManifest.name;
  liveManifest.version = srcManifest.version;
  liveManifest.minAppVersion = srcManifest.minAppVersion;
  liveManifest.description = srcManifest.description;
  liveManifest.author = srcManifest.author;
  liveManifest.isDesktopOnly = srcManifest.isDesktopOnly;
  fs.writeFileSync(targetManifestPath, JSON.stringify(liveManifest, null, 2) + '\n', 'utf-8');

  // Seed missing settings cleanly without overwriting existing per-vault data.json
  const targetDataPath = path.join(targetPluginDir, 'data.json');
  if (fs.existsSync(primaryDataPath) && !fs.existsSync(targetDataPath)) {
    fs.copyFileSync(primaryDataPath, targetDataPath);
  }

  if (enableInCommunityPlugins) {
    const communityPath = path.join(obsDir, 'community-plugins.json');
    let enabled = [];
    if (fs.existsSync(communityPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(communityPath, 'utf-8'));
        if (Array.isArray(parsed)) enabled = parsed.filter((x) => typeof x === 'string' && x);
      } catch {
        enabled = [];
      }
    }
    if (!enabled.includes('agent-task-bridge')) {
      enabled.push('agent-task-bridge');
      fs.writeFileSync(communityPath, JSON.stringify(enabled, null, 2) + '\n', 'utf-8');
    }
  }
  syncThemeToVault(vaultRoot, enableInCommunityPlugins);
  console.log(`Synced Synapse Bridge v${srcManifest.version} -> ${targetPluginDir}`);
}

/**
 * Sync all bundled Synapse Obsidian themes (Liquid Glass, Matcha Zen, Warm Paper,
 * Rose Quartz, Swiss Minimal) into target vaults, and optionally apply an explicit theme
 * or Porcelain Light Mode (`--light-theme`).
 */
function syncThemeToVault(vaultRoot, allowInstallAll = false) {
  if (!fs.existsSync(themesBaseDir)) return;
  const themeDirs = fs.readdirSync(themesBaseDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (themeDirs.length === 0) return;

  const obsDir = path.join(vaultRoot, '.obsidian');
  const legacyLiquidDir = path.join(obsDir, 'themes', 'Synapse Liquid Glass');
  const shouldSyncThemes =
    withTheme || lightTheme || Boolean(explicitTheme) || allowInstallAll || fs.existsSync(legacyLiquidDir);
  if (!shouldSyncThemes) return;

  for (const ent of themeDirs) {
    const srcDir = path.join(themesBaseDir, ent.name);
    const dstDir = path.join(obsDir, 'themes', ent.name);
    fs.mkdirSync(dstDir, { recursive: true });
    for (const name of ['manifest.json', 'theme.css']) {
      const srcFile = path.join(srcDir, name);
      if (fs.existsSync(srcFile)) {
        fs.copyFileSync(srcFile, path.join(dstDir, name));
      }
    }
  }

  const chosenTheme = explicitTheme || (lightTheme ? 'Synapse Liquid Glass' : '');
  if (chosenTheme) {
    const appearancePath = path.join(obsDir, 'appearance.json');
    let appearance = {};
    if (fs.existsSync(appearancePath)) {
      try {
        appearance = JSON.parse(fs.readFileSync(appearancePath, 'utf-8')) || {};
      } catch {
        appearance = {};
      }
    }
    appearance.theme = lightTheme ? 'moonstone' : appearance.theme || 'moonstone';
    appearance.cssTheme = chosenTheme;
    if (lightTheme && !appearance.accentColor) appearance.accentColor = '#4f46e5';
    fs.writeFileSync(appearancePath, JSON.stringify(appearance, null, 2) + '\n', 'utf-8');
    console.log(`Applied ${chosenTheme} -> ${appearancePath}`);
  }
}

if (explicitVaults.length > 0) {
  for (const v of explicitVaults) {
    const resolved = path.resolve(v);
    if (!fs.existsSync(resolved)) {
      console.error(`Target vault directory not found: ${resolved}`);
      process.exit(1);
    }
    syncTargetVault(resolved, true);
  }
} else if (!syncAllVaults) {
  if (!fs.existsSync(primaryPluginDir)) {
    console.error(`Live plugin directory not found: ${primaryPluginDir}`);
    process.exit(1);
  }
  syncTargetVault(primaryVaultRoot, false);
} else {
  const cfgPath = getObsidianConfigPath();
  const seen = new Set();
  const targets = fs.existsSync(path.join(primaryVaultRoot, '.obsidian')) ? [primaryVaultRoot] : [];
  if (fs.existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
      for (const info of Object.values(cfg?.vaults || {})) {
        if (info?.path && fs.existsSync(info.path)) targets.push(info.path);
      }
    } catch {
      // fall back to primaryVaultRoot only
    }
  }
  for (const v of targets) {
    const resolved = path.resolve(v);
    if (seen.has(resolved) || !fs.existsSync(resolved)) continue;
    seen.add(resolved);
    syncTargetVault(resolved, true);
  }
}
