import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { SynapseSettings } from '@synapse/shared-protocol';

export interface MacProxyInfo {
  checkedAt: number;
  http: string;
  https: string;
  socks: string;
}

let cachedMacProxy: MacProxyInfo = { checkedAt: 0, http: '', https: '', socks: '' };

export function detectMacSystemProxy(forceRefresh = false): MacProxyInfo | null {
  if (process.platform !== 'darwin') return null;
  const now = Date.now();
  if (!forceRefresh && now - cachedMacProxy.checkedAt < 30000) return cachedMacProxy;

  const res: MacProxyInfo = { checkedAt: now, http: '', https: '', socks: '' };
  try {
    const out = cp.execFileSync('scutil', ['--proxy'], { encoding: 'utf-8', timeout: 1500 });
    const getVal = (key: string): string => {
      const m = out.match(new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm'));
      return m ? m[1].trim() : '';
    };
    if (getVal('HTTPEnable') === '1' && getVal('HTTPProxy') && getVal('HTTPPort')) {
      res.http = `http://${getVal('HTTPProxy')}:${getVal('HTTPPort')}`;
    }
    if (getVal('HTTPSEnable') === '1' && getVal('HTTPSProxy') && getVal('HTTPSPort')) {
      res.https = `http://${getVal('HTTPSProxy')}:${getVal('HTTPSPort')}`;
    }
    if (getVal('SOCKSEnable') === '1' && getVal('SOCKSProxy') && getVal('SOCKSPort')) {
      res.socks = `socks5://${getVal('SOCKSProxy')}:${getVal('SOCKSPort')}`;
    }
  } catch {
    // ignore scutil failure
  }
  cachedMacProxy = res;
  return res;
}

export function getAugmentedEnv(customProxyUrl = ''): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const home = os.homedir();
  const sep = process.platform === 'win32' ? ';' : ':';
  const extraPaths =
    process.platform === 'win32'
      ? [
          path.join(home, '.local', 'bin'),
          path.join(home, '.gemini', 'antigravity', 'bin'),
          path.join(home, 'AppData', 'Roaming', 'npm'),
        ]
      : [
          path.join(home, '.local', 'bin'),
          path.join(home, '.gemini', 'antigravity', 'bin'),
          path.join(home, '.nvm', 'current', 'bin'),
          path.join(home, '.bun', 'bin'),
          '/opt/homebrew/bin',
          '/opt/homebrew/sbin',
          '/usr/local/bin',
          '/usr/bin',
          '/bin',
        ];
  const current = env.PATH || '';
  const merged = [...extraPaths.filter((p) => !current.includes(p)), current].filter(Boolean);
  env.PATH = merged.join(sep);

  const manualProxy = String(customProxyUrl || '').trim();
  if (manualProxy) {
    env.HTTPS_PROXY = manualProxy;
    env.HTTP_PROXY = manualProxy;
    env.https_proxy = manualProxy;
    env.http_proxy = manualProxy;
  } else if (!env.HTTPS_PROXY && !env.https_proxy && !env.ALL_PROXY && !env.all_proxy) {
    const macProxy = detectMacSystemProxy();
    if (macProxy) {
      if (macProxy.https) {
        env.HTTPS_PROXY = macProxy.https;
        env.https_proxy = macProxy.https;
      }
      if (macProxy.http || macProxy.https) {
        env.HTTP_PROXY = macProxy.http || macProxy.https;
        env.http_proxy = macProxy.http || macProxy.https;
      }
      if (!env.HTTPS_PROXY && macProxy.socks) {
        env.ALL_PROXY = macProxy.socks;
        env.all_proxy = macProxy.socks;
      }
    }
  }
  return env;
}

function resolveBinaryFromCandidates(explicit: string | undefined, names: string[], extraCandidates: string[]): string | null {
  if (explicit && explicit.trim()) {
    const expanded = explicit.trim().replace(/^~/, os.homedir());
    if (fs.existsSync(expanded)) return expanded;
  }

  for (const c of extraCandidates) {
    if (fs.existsSync(c)) return c;
  }

  const env = getAugmentedEnv();
  const sep = process.platform === 'win32' ? ';' : ':';
  const dirs = (env.PATH || '').split(sep).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function resolveAgyBinary(explicit?: string): string | null {
  const home = os.homedir();
  const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
  const extra = [
    path.join(home, '.local', 'bin', 'agy'),
    path.join(home, '.local', 'bin', 'agy.exe'),
    path.join(home, '.gemini', 'antigravity', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ];
  return resolveBinaryFromCandidates(explicit, names, extra);
}

export function resolveClaudeBinary(explicit?: string): string | null {
  const home = os.homedir();
  const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd', 'claude'] : ['claude'];
  const extra = [
    path.join(home, '.local', 'bin', 'claude'),
    path.join(home, '.claude', 'local', 'claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
  ];
  return resolveBinaryFromCandidates(explicit, names, extra);
}

export function resolveCodexBinary(explicit?: string): string | null {
  const home = os.homedir();
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex'] : ['codex'];
  const extra = [
    path.join(home, '.local', 'bin', 'codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
  ];
  return resolveBinaryFromCandidates(explicit, names, extra);
}

export function resolveOllamaBinary(): string | null {
  const names = process.platform === 'win32' ? ['ollama.exe', 'ollama'] : ['ollama'];
  return resolveBinaryFromCandidates(undefined, names, ['/opt/homebrew/bin/ollama', '/usr/local/bin/ollama']);
}

export interface DetectedEnvironment {
  agyBin: string | null;
  claudeBin: string | null;
  codexBin: string | null;
  ollamaBin: string | null;
  proxyDetected: string;
}

export function detectLocalEnvironment(settings: Pick<SynapseSettings, 'agyBinaryPath' | 'claudeBinaryPath' | 'codexBinaryPath' | 'proxyUrl'>): DetectedEnvironment {
  const macProxy = detectMacSystemProxy();
  const proxyDetected =
    settings.proxyUrl ||
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    macProxy?.https ||
    macProxy?.socks ||
    '';
  return {
    agyBin: resolveAgyBinary(settings.agyBinaryPath),
    claudeBin: resolveClaudeBinary(settings.claudeBinaryPath),
    codexBin: resolveCodexBinary(settings.codexBinaryPath),
    ollamaBin: resolveOllamaBinary(),
    proxyDetected,
  };
}
