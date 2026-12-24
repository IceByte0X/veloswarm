import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface ObsidianVaultEntry {
  id: string;
  name: string;
  path: string;
  exists: boolean;
  hasObsidianDir: boolean;
  isOpen: boolean;
  ts: number;
}

export interface VaultPluginState {
  installed: boolean;
  enabled: boolean;
  version: string;
}

export interface SyncVaultResult {
  vaultPath: string;
  vaultName: string;
  pluginDir: string;
  installed: boolean;
  enabledNow: boolean;
  copiedSettings: boolean;
  error?: string;
}

export function getObsidianGlobalConfigPath(): string {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'obsidian', 'obsidian.json');
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'obsidian', 'obsidian.json');
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(xdgConfig, 'obsidian', 'obsidian.json');
}

export function discoverObsidianVaults(customConfigPath?: string): ObsidianVaultEntry[] {
  const cfgPath = customConfigPath || getObsidianGlobalConfigPath();
  if (!fs.existsSync(cfgPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as {
      vaults?: Record<string, { path?: string; ts?: number; open?: boolean }>;
    };
    const rawVaults = parsed?.vaults;
    if (!rawVaults || typeof rawVaults !== 'object') return [];

    const seen = new Set<string>();
    const out: ObsidianVaultEntry[] = [];
    for (const [id, info] of Object.entries(rawVaults)) {
      const rawPath = typeof info?.path === 'string' ? info.path.trim() : '';
      if (!rawPath) continue;
      const resolved = path.resolve(rawPath);
      if (seen.has(resolved)) continue;
      seen.add(resolved);

      const exists = fs.existsSync(resolved);
      const hasObsidianDir = exists && fs.existsSync(path.join(resolved, '.obsidian'));
      out.push({
        id,
        name: path.basename(resolved) || resolved,
        path: resolved,
        exists,
        hasObsidianDir,
        isOpen: Boolean(info?.open),
        ts: Number(info?.ts || 0),
      });
    }
    return out.sort((a, b) => Number(b.isOpen) - Number(a.isOpen) || b.ts - a.ts);
  } catch {
    return [];
  }
}

export function inspectVaultPluginState(vaultPath: string, pluginId: string): VaultPluginState {
  const obsDir = path.join(vaultPath, '.obsidian');
  const pluginDir = path.join(obsDir, 'plugins', pluginId);
  const mainJs = path.join(pluginDir, 'main.js');
  const manifestPath = path.join(pluginDir, 'manifest.json');
  const installed = fs.existsSync(mainJs) && fs.existsSync(manifestPath);

  let version = '';
  if (installed) {
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as { version?: string };
      version = String(m.version || '');
    } catch {
      version = '';
    }
  }

  let enabled = false;
  const communityPath = path.join(obsDir, 'community-plugins.json');
  if (fs.existsSync(communityPath)) {
    try {
      const list = JSON.parse(fs.readFileSync(communityPath, 'utf-8'));
      enabled = Array.isArray(list) && list.includes(pluginId);
    } catch {
      enabled = false;
    }
  }
  return { installed, enabled, version };
}

export function syncPluginToVault(opts: {
  sourcePluginDir: string;
  targetVaultPath: string;
  pluginId: string;
  copySettingsIfMissing?: boolean;
  mergeMissingFields?: boolean;
  preserveTargetViewType?: boolean;
}): SyncVaultResult {
  const targetVaultPath = path.resolve(opts.targetVaultPath);
  const vaultName = path.basename(targetVaultPath) || targetVaultPath;
  const targetObsDir = path.join(targetVaultPath, '.obsidian');
  const targetPluginDir = path.join(targetObsDir, 'plugins', opts.pluginId);

  try {
    if (!fs.existsSync(targetVaultPath)) {
      throw new Error('Target vault directory does not exist.');
    }
    const srcManifestPath = path.join(opts.sourcePluginDir, 'manifest.json');
    const srcMainPath = path.join(opts.sourcePluginDir, 'main.js');
    if (!fs.existsSync(srcManifestPath) || !fs.existsSync(srcMainPath)) {
      throw new Error(`Built plugin files missing in ${opts.sourcePluginDir}`);
    }

    fs.mkdirSync(targetPluginDir, { recursive: true });
    for (const fileName of ['main.js', 'styles.css', 'synapse-mcp.mjs']) {
      const src = path.join(opts.sourcePluginDir, fileName);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(targetPluginDir, fileName));
      }
    }

    // Ensure manifest id matches target plugin folder id cleanly
    const srcManifest = JSON.parse(fs.readFileSync(srcManifestPath, 'utf-8')) as Record<string, unknown>;
    const targetManifest = { ...srcManifest, id: opts.pluginId };
    fs.writeFileSync(
      path.join(targetPluginDir, 'manifest.json'),
      JSON.stringify(targetManifest, null, 2) + '\n',
      'utf-8'
    );

    let copiedSettings = false;
    if (opts.copySettingsIfMissing !== false) {
      const srcData = path.join(opts.sourcePluginDir, 'data.json');
      const dstData = path.join(targetPluginDir, 'data.json');
      if (fs.existsSync(srcData) && !fs.existsSync(dstData)) {
        try {
          const seeded = JSON.parse(fs.readFileSync(srcData, 'utf-8')) as Record<string, unknown>;
          // Never leak source-vault paths, personal API keys, or Pro license keys into newly synced vaults
          const secretFields = [
            'antigravityDataDir',
            'proLicenseKey',
            'proTrialStartedAt',
            'proActivationEndpoint',
            'apiKey',
            'sttApiKey',
            'embeddingApiKey',
            'notionToken',
            'feishuAppSecret',
          ];
          for (const sf of secretFields) {
            if (sf in seeded) seeded[sf] = '';
          }
          if ('workflowSchedules' in seeded) seeded.workflowSchedules = {};
          if (seeded.apiProviderConfigs && typeof seeded.apiProviderConfigs === 'object') {
            const cleanedProfiles: Record<string, unknown> = {};
            for (const [pid, prof] of Object.entries(seeded.apiProviderConfigs as Record<string, unknown>)) {
              if (prof && typeof prof === 'object') {
                cleanedProfiles[pid] = { ...(prof as Record<string, unknown>), apiKey: '' };
              }
            }
            seeded.apiProviderConfigs = cleanedProfiles;
          }
          fs.writeFileSync(dstData, JSON.stringify(seeded, null, 2) + '\n', 'utf-8');
        } catch {
          fs.copyFileSync(srcData, dstData);
        }
        copiedSettings = true;
      } else if (opts.mergeMissingFields && fs.existsSync(srcData) && fs.existsSync(dstData)) {
        try {
          const srcObj = JSON.parse(fs.readFileSync(srcData, 'utf-8')) as Record<string, unknown>;
          const dstObj = JSON.parse(fs.readFileSync(dstData, 'utf-8')) as Record<string, unknown>;
          // Strictly non-secret preferences only (NEVER backfill proLicenseKey, apiKey, sttApiKey, etc.)
          const globalFillKeys = [
            'sttMode',
            'sttBaseUrl',
            'sttModel',
            'sttLanguage',
            'sttCommandPath',
            'sttModelPath',
            'sttAutoStopOnSilence',
            'sttAutoSend',
            'proxyUrl',
            'apiProvider',
            'apiBaseUrl',
            'apiModel',
          ];
          let changed = false;
          for (const key of globalFillKeys) {
            const curVal = dstObj[key];
            const srcVal = srcObj[key];
            if ((curVal === undefined || curVal === '') && srcVal !== undefined && srcVal !== '') {
              dstObj[key] = srcVal;
              changed = true;
            }
          }
          if (srcObj.apiProviderConfigs && typeof srcObj.apiProviderConfigs === 'object') {
            const dstProfiles =
              dstObj.apiProviderConfigs && typeof dstObj.apiProviderConfigs === 'object'
                ? ({ ...(dstObj.apiProviderConfigs as Record<string, unknown>) } as Record<string, unknown>)
                : {};
            for (const [pid, prof] of Object.entries(srcObj.apiProviderConfigs as Record<string, unknown>)) {
              if (!dstProfiles[pid] && prof && typeof prof === 'object') {
                dstProfiles[pid] = { ...(prof as Record<string, unknown>), apiKey: '' };
                changed = true;
              }
            }
            if (changed) dstObj.apiProviderConfigs = dstProfiles;
          }
          if (changed) {
            fs.writeFileSync(dstData, JSON.stringify(dstObj, null, 2) + '\n', 'utf-8');
            copiedSettings = true;
          }
        } catch {
          // ignore malformed settings JSON
        }
      }
    }

    // Enable plugin cleanly in community-plugins.json without touching existing plugins
    const communityPath = path.join(targetObsDir, 'community-plugins.json');
    let enabledList: string[] = [];
    if (fs.existsSync(communityPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(communityPath, 'utf-8'));
        if (Array.isArray(parsed)) {
          enabledList = parsed.filter((x): x is string => typeof x === 'string' && x.length > 0);
        }
      } catch {
        enabledList = [];
      }
    }
    let enabledNow = false;
    if (!enabledList.includes(opts.pluginId)) {
      enabledList.push(opts.pluginId);
      fs.writeFileSync(communityPath, JSON.stringify(enabledList, null, 2) + '\n', 'utf-8');
      enabledNow = true;
    }

    return {
      vaultPath: targetVaultPath,
      vaultName,
      pluginDir: targetPluginDir,
      installed: true,
      enabledNow,
      copiedSettings,
    };
  } catch (err) {
    return {
      vaultPath: targetVaultPath,
      vaultName,
      pluginDir: targetPluginDir,
      installed: false,
      enabledNow: false,
      copiedSettings: false,
      error: (err as Error).message,
    };
  }
}

export function syncPluginToRegisteredVaults(opts: {
  sourcePluginDir: string;
  pluginId: string;
  copySettingsIfMissing?: boolean;
  mergeMissingFields?: boolean;
  skipVaultPath?: string;
  customConfigPath?: string;
}): SyncVaultResult[] {
  const vaults = discoverObsidianVaults(opts.customConfigPath);
  const skipResolved = opts.skipVaultPath ? path.resolve(opts.skipVaultPath) : '';
  const results: SyncVaultResult[] = [];

  for (const v of vaults) {
    if (!v.exists) continue;
    if (skipResolved && path.resolve(v.path) === skipResolved) continue;
    results.push(
      syncPluginToVault({
        sourcePluginDir: opts.sourcePluginDir,
        targetVaultPath: v.path,
        pluginId: opts.pluginId,
        copySettingsIfMissing: opts.copySettingsIfMissing,
        mergeMissingFields: opts.mergeMissingFields,
      })
    );
  }
  return results;
}
