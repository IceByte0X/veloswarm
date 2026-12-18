import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  DAEMON_STATE_DIR_NAME,
  DAEMON_STATE_FILE_NAME,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  type DaemonConnectionInfo,
  type HealthResponse,
  type WsTicketResponse,
} from '@synapse/shared-protocol';

export interface DaemonLocatorOptions {
  daemonUrl?: string;
  daemonToken?: string;
  autoLaunch?: boolean;
  stateFilePath?: string;
  daemonEntryPath?: string;
  probeTimeoutMs?: number;
  launchTimeoutMs?: number;
}

export interface ResolvedDaemonConnection {
  url: string;
  token: string;
  connected: boolean;
  autoLaunched: boolean;
  info?: DaemonConnectionInfo;
  health?: HealthResponse;
  error?: string;
}

export function getDefaultDaemonStatePath(): string {
  return path.join(os.homedir(), DAEMON_STATE_DIR_NAME, DAEMON_STATE_FILE_NAME);
}

export function normalizeBaseUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '');
}

export function toDaemonWsUrl(httpBaseUrl: string): string {
  const base = normalizeBaseUrl(httpBaseUrl);
  if (base.startsWith('https://')) {
    return `wss://${base.slice('https://'.length)}/v1/events`;
  }
  if (base.startsWith('http://')) {
    return `ws://${base.slice('http://'.length)}/v1/events`;
  }
  return `ws://${base}/v1/events`;
}

export function readDaemonConnectionFile(statePath?: string): DaemonConnectionInfo | null {
  const target = statePath || getDefaultDaemonStatePath();
  try {
    if (!fs.existsSync(target)) return null;
    const raw = fs.readFileSync(target, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<DaemonConnectionInfo>;
    if (
      typeof parsed.port !== 'number' ||
      !Number.isFinite(parsed.port) ||
      parsed.port <= 0 ||
      typeof parsed.token !== 'string' ||
      parsed.token.length === 0
    ) {
      return null;
    }
    return {
      pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
      host: typeof parsed.host === 'string' && parsed.host ? parsed.host : DEFAULT_DAEMON_HOST,
      port: parsed.port,
      token: parsed.token,
      version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
      protocolVersion: typeof parsed.protocolVersion === 'string' ? parsed.protocolVersion : '1.0',
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
    };
  } catch {
    return null;
  }
}

export interface LocalHttpResult {
  status: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}

export function requestLocalHttp(
  urlStr: string,
  options?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
    timeoutMs?: number;
  }
): Promise<LocalHttpResult> {
  return new Promise((resolve, reject) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(urlStr);
    } catch (err) {
      reject(err);
      return;
    }

    const isHttps = parsedUrl.protocol === 'https:';
    const lib = isHttps ? https : http;
    const reqHeaders: Record<string, string> = { ...(options?.headers || {}) };
    const bodyBuf =
      options?.body !== undefined
        ? Buffer.isBuffer(options.body)
          ? options.body
          : Buffer.from(options.body, 'utf-8')
        : undefined;
    if (bodyBuf && !reqHeaders['content-length'] && !reqHeaders['Content-Length']) {
      reqHeaders['Content-Length'] = String(bodyBuf.byteLength);
    }

    const req = lib.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: options?.method || 'GET',
        headers: reqHeaders,
        timeout: options?.timeoutMs ?? 3000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf-8'),
            headers: res.headers,
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Request timeout after ${options?.timeoutMs ?? 3000}ms`));
    });
    req.on('error', reject);

    if (bodyBuf) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

export async function probeDaemonHealth(
  baseUrl: string,
  token?: string,
  timeoutMs = 2000
): Promise<HealthResponse | null> {
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await requestLocalHttp(`${normalizeBaseUrl(baseUrl)}/v1/health`, {
      method: 'GET',
      headers,
      timeoutMs,
    });
    if (res.status < 200 || res.status >= 300) return null;
    const parsed = JSON.parse(res.body) as Partial<HealthResponse>;
    if (!parsed || parsed.ok !== true) return null;
    return {
      ok: true,
      version: String(parsed.version || 'unknown'),
      protocolVersion: String(parsed.protocolVersion || '1.0'),
      pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
      uptimeMs: typeof parsed.uptimeMs === 'number' ? parsed.uptimeMs : 0,
      workspaceCount: typeof parsed.workspaceCount === 'number' ? parsed.workspaceCount : 0,
    };
  } catch {
    return null;
  }
}

export async function requestDaemonWsTicket(
  baseUrl: string,
  token: string,
  timeoutMs = 3000
): Promise<WsTicketResponse | null> {
  try {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await requestLocalHttp(`${normalizeBaseUrl(baseUrl)}/v1/auth/ws-ticket`, {
      method: 'POST',
      headers,
      body: '{}',
      timeoutMs,
    });
    if (res.status < 200 || res.status >= 300) return null;
    const parsed = JSON.parse(res.body) as Partial<WsTicketResponse>;
    if (typeof parsed.ticket !== 'string' || !parsed.ticket) return null;
    return {
      ticket: parsed.ticket,
      expiresAt: typeof parsed.expiresAt === 'string' ? parsed.expiresAt : '',
    };
  } catch {
    return null;
  }
}

export function findDaemonEntryScript(customPath?: string): string | null {
  const candidates: string[] = [];
  if (customPath) {
    candidates.push(path.resolve(customPath));
  }
  const envEntry = process.env.SYNAPSE_DAEMON_ENTRY;
  if (envEntry) {
    candidates.push(path.resolve(envEntry));
  }

  try {
    const selfDir = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(
      path.resolve(selfDir, '../daemon/daemon.mjs'),
      path.resolve(selfDir, './daemon/daemon.mjs'),
      path.resolve(selfDir, '../../daemon/daemon.mjs'),
      path.resolve(selfDir, '../../agent-daemon/dist/daemon.mjs'),
      path.resolve(selfDir, '../../../agent-daemon/dist/daemon.mjs'),
      path.resolve(selfDir, '../../../packages/agent-daemon/dist/daemon.mjs')
    );
  } catch {
    // Ignore resolution fallback
  }

  candidates.push(
    path.resolve(process.cwd(), 'daemon/daemon.mjs'),
    path.resolve(process.cwd(), 'packages/agent-daemon/dist/daemon.mjs')
  );

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Keep scanning
    }
  }
  return null;
}

export function launchDaemonProcess(entryScript: string): boolean {
  try {
    const child = spawn(process.execPath, [entryScript], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env },
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function locateOrLaunchDaemon(
  options: DaemonLocatorOptions = {}
): Promise<ResolvedDaemonConnection> {
  const probeTimeoutMs = options.probeTimeoutMs ?? 2000;
  const launchTimeoutMs = options.launchTimeoutMs ?? 8000;
  const explicitUrl = options.daemonUrl || process.env.SYNAPSE_DAEMON_URL || '';
  const explicitToken = options.daemonToken || process.env.SYNAPSE_DAEMON_TOKEN || '';

  // 1. Explicit daemon URL/token override
  if (explicitUrl) {
    const normalized = normalizeBaseUrl(explicitUrl);
    const fileInfo = readDaemonConnectionFile(options.stateFilePath);
    const effectiveToken = explicitToken || fileInfo?.token || '';
    const health = await probeDaemonHealth(normalized, effectiveToken, probeTimeoutMs);
    if (health) {
      return {
        url: normalized,
        token: effectiveToken,
        connected: true,
        autoLaunched: false,
        info: fileInfo ?? undefined,
        health,
      };
    }
    return {
      url: normalized,
      token: effectiveToken,
      connected: false,
      autoLaunched: false,
      error: `Daemon at ${normalized} did not respond to /v1/health`,
    };
  }

  // 2. Discover from ~/.synapse-agent/daemon.json
  const existingInfo = readDaemonConnectionFile(options.stateFilePath);
  if (existingInfo) {
    const url = `http://${existingInfo.host || DEFAULT_DAEMON_HOST}:${existingInfo.port}`;
    const token = explicitToken || existingInfo.token;
    const health = await probeDaemonHealth(url, token, probeTimeoutMs);
    if (health) {
      return {
        url,
        token,
        connected: true,
        autoLaunched: false,
        info: existingInfo,
        health,
      };
    }
  }

  // 3. Optionally auto-launch local daemon if not disabled
  const fallbackUrl = `http://${DEFAULT_DAEMON_HOST}:${DEFAULT_DAEMON_PORT}`;
  if (options.autoLaunch !== false) {
    const entry = findDaemonEntryScript(options.daemonEntryPath);
    if (entry && launchDaemonProcess(entry)) {
      const deadline = Date.now() + launchTimeoutMs;
      while (Date.now() < deadline) {
        await sleep(220);
        const freshInfo = readDaemonConnectionFile(options.stateFilePath);
        if (freshInfo) {
          const url = `http://${freshInfo.host || DEFAULT_DAEMON_HOST}:${freshInfo.port}`;
          const token = explicitToken || freshInfo.token;
          const health = await probeDaemonHealth(url, token, Math.min(probeTimeoutMs, 1500));
          if (health) {
            return {
              url,
              token,
              connected: true,
              autoLaunched: true,
              info: freshInfo,
              health,
            };
          }
        }
      }
      return {
        url: fallbackUrl,
        token: explicitToken,
        connected: false,
        autoLaunched: true,
        error: 'Timed out waiting for auto-launched agent-daemon to become healthy',
      };
    }
  }

  // 4. Final probe against default loopback port (in case daemon is running without daemon.json)
  const fallbackHealth = await probeDaemonHealth(fallbackUrl, explicitToken, probeTimeoutMs);
  if (fallbackHealth) {
    return {
      url: fallbackUrl,
      token: explicitToken,
      connected: true,
      autoLaunched: false,
      health: fallbackHealth,
    };
  }

  return {
    url: existingInfo
      ? `http://${existingInfo.host || DEFAULT_DAEMON_HOST}:${existingInfo.port}`
      : fallbackUrl,
    token: explicitToken || existingInfo?.token || '',
    connected: false,
    autoLaunched: false,
    info: existingInfo ?? undefined,
    error: 'VeloSwarm daemon is not running',
  };
}
