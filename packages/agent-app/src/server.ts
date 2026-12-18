import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  DAEMON_STATE_DIR_NAME,
  DEFAULT_DAEMON_HOST,
  type ChatImageAttachment,
  type WorkspaceListResponse,
} from '@synapse/shared-protocol';
import {
  locateOrLaunchDaemon,
  normalizeBaseUrl,
  probeDaemonHealth,
  requestDaemonWsTicket,
  requestLocalHttp,
  toDaemonWsUrl,
  type DaemonLocatorOptions,
  type ResolvedDaemonConnection,
} from './daemon-locator';

export const DEFAULT_APP_PORT = 47832;
const MAX_PORT_INCREMENT = 20;
const APP_VERSION = '1.0.0';
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const MAX_PROXY_BODY_BYTES = 25 * 1024 * 1024;

export interface AgentAppServerOptions {
  port?: number;
  daemonUrl?: string;
  daemonToken?: string;
  autoLaunch?: boolean;
  stateFilePath?: string;
  daemonEntryPath?: string;
  webDistDir?: string;
  probeTimeoutMs?: number;
  launchTimeoutMs?: number;
}

export interface AgentAppServerHandle {
  url: string;
  host: string;
  port: number;
  daemon: ResolvedDaemonConnection;
  close(): Promise<void>;
}

export interface AgentAppCliArgs {
  port: number;
  daemonUrl?: string;
  daemonToken?: string;
  autoLaunch: boolean;
  open: boolean;
  headless: boolean;
  help: boolean;
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const EXT_BY_IMAGE_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export function isAllowedLocalOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true;
  const trimmed = originHeader.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

export function parseCliArgs(argv: string[]): AgentAppCliArgs {
  const result: AgentAppCliArgs = {
    port: DEFAULT_APP_PORT,
    autoLaunch: true,
    open: false,
    headless: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      result.help = true;
    } else if (arg === '--no-auto-launch') {
      result.autoLaunch = false;
    } else if (arg === '--open') {
      result.open = true;
    } else if (arg === '--headless') {
      result.headless = true;
    } else if (arg === '--port' && argv[i + 1] !== undefined) {
      const parsed = Number(argv[++i]);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
        result.port = parsed;
      }
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
        result.port = parsed;
      }
    } else if (arg === '--daemon-url' && argv[i + 1] !== undefined) {
      result.daemonUrl = argv[++i];
    } else if (arg.startsWith('--daemon-url=')) {
      result.daemonUrl = arg.slice('--daemon-url='.length);
    } else if (arg === '--daemon-token' && argv[i + 1] !== undefined) {
      result.daemonToken = argv[++i];
    } else if (arg.startsWith('--daemon-token=')) {
      result.daemonToken = arg.slice('--daemon-token='.length);
    }
  }

  return result;
}

export function openBrowserUrl(url: string): void {
  try {
    if (process.platform === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    } else if (process.platform === 'win32') {
      // Prefer chromeless Edge/Chrome App window on Windows for a native desktop feel
      const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
      const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
      const localAppData = process.env['LOCALAPPDATA'] || os.tmpdir();
      const browserCandidates = [
        path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ];
      const appBrowser = browserCandidates.find((p) => fs.existsSync(p));
      if (appBrowser) {
        const profileDir = path.join(localAppData, 'VeloSwarm', 'WebProfile');
        const child = spawn(
          appBrowser,
          [`--app=${url}`, `--user-data-dir=${profileDir}`, '--window-size=1360,860'],
          { detached: true, stdio: 'ignore', windowsHide: true }
        );
        child.unref();
      } else {
        const child = spawn('cmd', ['/c', 'start', '', url], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref();
      }
    } else {
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  } catch {
    // Non-fatal in headless environments
  }
}

function revealPathInOsFileManager(targetPath: string): { ok: boolean; error?: string } {
  const cleaned = path.resolve(String(targetPath || '').trim());
  if (!cleaned || !fs.existsSync(cleaned)) {
    return { ok: false, error: 'Target path does not exist' };
  }
  try {
    const isDir = fs.statSync(cleaned).isDirectory();
    if (process.platform === 'darwin') {
      const child = spawn('open', isDir ? [cleaned] : ['-R', cleaned], { detached: true, stdio: 'ignore' });
      child.unref();
      return { ok: true };
    }
    if (process.platform === 'win32') {
      const args = isDir ? [cleaned] : [`/select,${cleaned}`];
      const child = spawn('explorer.exe', args, { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      return { ok: true };
    }
    const dirToOpen = isDir ? cleaned : path.dirname(cleaned);
    const child = spawn('xdg-open', [dirToOpen], { detached: true, stdio: 'ignore' });
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Unable to open file manager' };
  }
}

function pickFolderNativeOs(): Promise<string | null> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
        '$dlg.Description = "Select a local project folder for VeloSwarm"',
        '$dlg.UseDescriptionForTitle = $true',
        'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }',
      ].join('; ');
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-Command', psScript],
        { timeout: 120_000, windowsHide: true },
        (err, stdout) => {
          if (err) return resolve(null);
          const chosen = String(stdout || '').trim();
          resolve(chosen || null);
        }
      );
      return;
    }
    if (process.platform === 'darwin') {
      execFile(
        'osascript',
        ['-e', 'POSIX path of (choose folder with prompt "Select a local project folder for VeloSwarm")'],
        { timeout: 120_000 },
        (err, stdout) => {
          if (err) return resolve(null);
          const chosen = String(stdout || '').trim().replace(/\/+$/, '');
          resolve(chosen || null);
        }
      );
      return;
    }
    execFile(
      'zenity',
      ['--file-selection', '--directory', '--title=Select VeloSwarm Project Folder'],
      { timeout: 120_000 },
      (err, stdout) => {
        if (err) return resolve(null);
        const chosen = String(stdout || '').trim();
        resolve(chosen || null);
      }
    );
  });
}

function resolveWebDistDir(explicitDir?: string): string {
  if (explicitDir && fs.existsSync(explicitDir)) {
    return path.resolve(explicitDir);
  }
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(selfDir, 'web'),
    path.resolve(selfDir, '../dist/web'),
    path.resolve(process.cwd(), 'packages/agent-app/dist/web'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }
  return candidates[0];
}

function getUploadsDir(): string {
  const dir = path.join(os.homedir(), DAEMON_STATE_DIR_NAME, 'uploads');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function writeJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string>
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'no-referrer',
    ...(extraHeaders || {}),
  });
  res.end(body);
}

function readRequestBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function bindServerWithFallback(
  server: http.Server,
  preferredPort: number
): Promise<number> {
  const maxAttempts = preferredPort === 0 ? 1 : MAX_PORT_INCREMENT + 1;
  let lastError: Error | null = null;

  for (let offset = 0; offset < maxAttempts; offset++) {
    const candidatePort = preferredPort === 0 ? 0 : preferredPort + offset;
    try {
      const boundPort = await new Promise<number>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          server.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          const addr = server.address();
          if (addr && typeof addr === 'object') {
            resolve(addr.port);
          } else {
            resolve(candidatePort);
          }
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(candidatePort, DEFAULT_DAEMON_HOST);
      });
      return boundPort;
    } catch (err) {
      const nodeErr = err as NodeJS.ErrnoException;
      lastError = nodeErr;
      if (nodeErr.code !== 'EADDRINUSE' || preferredPort === 0) {
        throw nodeErr;
      }
    }
  }

  throw lastError || new Error(`Unable to bind on ${DEFAULT_DAEMON_HOST}:${preferredPort}`);
}

export async function startAgentAppServer(
  options: AgentAppServerOptions = {}
): Promise<AgentAppServerHandle> {
  const webDistDir = resolveWebDistDir(options.webDistDir);
  const locatorOpts: DaemonLocatorOptions = {
    daemonUrl: options.daemonUrl,
    daemonToken: options.daemonToken,
    autoLaunch: options.autoLaunch ?? true,
    stateFilePath: options.stateFilePath,
    daemonEntryPath: options.daemonEntryPath,
    probeTimeoutMs: options.probeTimeoutMs ?? 2000,
    launchTimeoutMs: options.launchTimeoutMs ?? 8000,
  };

  let daemonState: ResolvedDaemonConnection = await locateOrLaunchDaemon(locatorOpts);
  let boundPort = options.port ?? DEFAULT_APP_PORT;

  async function refreshDaemon(allowAutoLaunch: boolean): Promise<ResolvedDaemonConnection> {
    if (daemonState.connected && daemonState.url) {
      const health = await probeDaemonHealth(
        daemonState.url,
        daemonState.token,
        options.probeTimeoutMs ?? 2000
      );
      if (health) {
        daemonState = { ...daemonState, connected: true, health, error: undefined };
        return daemonState;
      }
    }
    daemonState = await locateOrLaunchDaemon({
      ...locatorOpts,
      autoLaunch: allowAutoLaunch && (options.autoLaunch ?? true),
    });
    return daemonState;
  }

  async function buildBootstrapPayload(allowAutoLaunch: boolean) {
    const conn = await refreshDaemon(allowAutoLaunch);
    let wsTicket = '';
    let wsTicketExpiresAt = '';
    if (conn.connected) {
      const ticketRes = await requestDaemonWsTicket(
        conn.url,
        conn.token,
        options.probeTimeoutMs ?? 2500
      );
      if (ticketRes) {
        wsTicket = ticketRes.ticket;
        wsTicketExpiresAt = ticketRes.expiresAt;
      }
    }
    return {
      ok: true,
      appVersion: APP_VERSION,
      daemonConnected: conn.connected,
      daemonUrl: conn.url,
      daemonVersion: conn.health?.version || conn.info?.version || '',
      protocolVersion: conn.health?.protocolVersion || conn.info?.protocolVersion || '1.0',
      wsUrl: toDaemonWsUrl(conn.url),
      wsTicket,
      wsTicketExpiresAt,
      error: conn.connected ? undefined : conn.error || 'Daemon offline',
    };
  }

  async function handleProxyToDaemon(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    targetPathAndQuery: string
  ): Promise<void> {
    if (!daemonState.connected) {
      await refreshDaemon(false);
    }
    if (!daemonState.url) {
      writeJson(res, 503, { error: 'Daemon offline', code: 'DAEMON_OFFLINE' });
      return;
    }

    let bodyBuf: Buffer | undefined;
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        bodyBuf = await readRequestBody(req, MAX_PROXY_BODY_BYTES);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Body read error';
        writeJson(res, msg === 'PAYLOAD_TOO_LARGE' ? 413 : 400, {
          error: msg,
          code: 'INVALID_BODY',
        });
        return;
      }
    }

    const upstreamUrl = new URL(`${normalizeBaseUrl(daemonState.url)}${targetPathAndQuery}`);
    const isHttps = upstreamUrl.protocol === 'https:';
    const lib = isHttps ? https : http;

    const proxyHeaders: Record<string, string> = {
      Accept: typeof req.headers.accept === 'string' ? req.headers.accept : 'application/json',
      Origin: `http://${DEFAULT_DAEMON_HOST}:${boundPort}`,
    };
    if (typeof req.headers['content-type'] === 'string') {
      proxyHeaders['Content-Type'] = req.headers['content-type'];
    }
    if (daemonState.token) {
      proxyHeaders.Authorization = `Bearer ${daemonState.token}`;
    }
    if (bodyBuf && bodyBuf.byteLength > 0) {
      proxyHeaders['Content-Length'] = String(bodyBuf.byteLength);
    }

    await new Promise<void>((resolve) => {
      const upstreamReq = lib.request(
        {
          protocol: upstreamUrl.protocol,
          hostname: upstreamUrl.hostname,
          port: upstreamUrl.port ? Number(upstreamUrl.port) : isHttps ? 443 : 80,
          path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
          method,
          headers: proxyHeaders,
          timeout: 60000,
        },
        (upstreamRes) => {
          const outHeaders: Record<string, string | string[]> = {
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'SAMEORIGIN',
            'Referrer-Policy': 'no-referrer',
          };
          if (upstreamRes.headers['content-type']) {
            outHeaders['Content-Type'] = upstreamRes.headers['content-type'];
          }
          res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
          upstreamRes.pipe(res);
          upstreamRes.on('end', () => resolve());
        }
      );

      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('Upstream daemon request timed out'));
      });
      upstreamReq.on('error', (err) => {
        daemonState = { ...daemonState, connected: false, error: err.message };
        if (!res.headersSent) {
          writeJson(res, 503, {
            error: `Daemon unreachable: ${err.message}`,
            code: 'DAEMON_OFFLINE',
          });
        } else {
          res.end();
        }
        resolve();
      });

      if (bodyBuf && bodyBuf.byteLength > 0) {
        upstreamReq.write(bodyBuf);
      }
      upstreamReq.end();
    });
  }

  async function handleAttachmentUpload(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    try {
      const bodyBuf = await readRequestBody(req, MAX_UPLOAD_BYTES);
      const parsed = JSON.parse(bodyBuf.toString('utf-8')) as {
        name?: string;
        mimeType?: string;
        dataBase64?: string;
      };
      const mimeType = String(parsed.mimeType || 'image/png').toLowerCase();
      const ext = EXT_BY_IMAGE_MIME[mimeType];
      if (!ext) {
        writeJson(res, 400, { error: `Unsupported image mimeType: ${mimeType}`, code: 'INVALID_MIME' });
        return;
      }
      const rawB64 = String(parsed.dataBase64 || '').replace(/^data:[^;]+;base64,/, '');
      if (!rawB64) {
        writeJson(res, 400, { error: 'Missing image payload', code: 'EMPTY_PAYLOAD' });
        return;
      }
      const imgBytes = Buffer.from(rawB64, 'base64');
      if (imgBytes.byteLength === 0 || imgBytes.byteLength > MAX_UPLOAD_BYTES) {
        writeJson(res, 413, { error: 'Image size out of bounds', code: 'IMAGE_TOO_LARGE' });
        return;
      }

      const id = `img_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const fileName = `${id}.${ext}`;
      const uploadsDir = getUploadsDir();
      const absPath = path.join(uploadsDir, fileName);
      fs.writeFileSync(absPath, imgBytes, { mode: 0o600 });

      const cleanName = String(parsed.name || `screenshot.${ext}`)
        .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5 ]+/g, '_')
        .slice(0, 80);

      const attachment: ChatImageAttachment = {
        id,
        name: cleanName || fileName,
        mimeType,
        absPath,
        relPath: `uploads/${fileName}`,
        sizeBytes: imgBytes.byteLength,
      };
      writeJson(res, 200, {
        attachment,
        previewUrl: `/api/attachments/${fileName}`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Upload failed';
      writeJson(res, msg === 'PAYLOAD_TOO_LARGE' ? 413 : 400, {
        error: msg,
        code: 'UPLOAD_FAILED',
      });
    }
  }

  function handleAttachmentServe(res: http.ServerResponse, fileName: string): void {
    if (!/^[a-zA-Z0-9_-]+\.(png|jpg|jpeg|webp|gif)$/.test(fileName)) {
      writeJson(res, 400, { error: 'Invalid attachment name', code: 'INVALID_NAME' });
      return;
    }
    const uploadsDir = getUploadsDir();
    const target = path.join(uploadsDir, fileName);
    if (!fs.existsSync(target)) {
      writeJson(res, 404, { error: 'Attachment not found', code: 'NOT_FOUND' });
      return;
    }
    const ext = path.extname(fileName).toLowerCase();
    const data = fs.readFileSync(target);
    res.writeHead(200, {
      'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream',
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  }

  async function handleWorkspaceFileRead(
    res: http.ServerResponse,
    workspaceId: string,
    relPath: string
  ): Promise<void> {
    if (!workspaceId || !relPath) {
      writeJson(res, 400, { error: 'Missing workspaceId or path', code: 'BAD_REQUEST' });
      return;
    }
    if (!daemonState.connected) {
      await refreshDaemon(false);
    }
    if (!daemonState.connected) {
      writeJson(res, 503, { error: 'Daemon offline', code: 'DAEMON_OFFLINE' });
      return;
    }
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (daemonState.token) headers.Authorization = `Bearer ${daemonState.token}`;
      const wsRes = await requestLocalHttp(`${normalizeBaseUrl(daemonState.url)}/v1/workspaces`, {
        method: 'GET',
        headers,
        timeoutMs: 3000,
      });
      if (wsRes.status < 200 || wsRes.status >= 300) {
        writeJson(res, 200, { exists: false, content: '' });
        return;
      }
      const list = JSON.parse(wsRes.body) as WorkspaceListResponse;
      const ws = (list.workspaces || []).find((item) => item.id === workspaceId);
      if (!ws || !ws.basePath) {
        writeJson(res, 404, { error: 'Workspace not found', code: 'WORKSPACE_NOT_FOUND' });
        return;
      }
      const rootResolved = path.resolve(ws.basePath);
      const targetResolved = path.resolve(rootResolved, relPath);
      const relCheck = path.relative(rootResolved, targetResolved);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        writeJson(res, 403, { error: 'Path escapes workspace root', code: 'PATH_FORBIDDEN' });
        return;
      }
      if (!fs.existsSync(targetResolved) || !fs.statSync(targetResolved).isFile()) {
        writeJson(res, 200, { exists: false, content: '' });
        return;
      }
      const stat = fs.statSync(targetResolved);
      if (stat.size > 2 * 1024 * 1024) {
        writeJson(res, 200, { exists: true, content: '', truncated: true });
        return;
      }
      const content = fs.readFileSync(targetResolved, 'utf-8');
      writeJson(res, 200, { exists: true, content });
    } catch {
      writeJson(res, 200, { exists: false, content: '' });
    }
  }

  function handleStaticAsset(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void {
    const cleanPath = pathname === '/' ? '/index.html' : pathname;
    const allowedStatic = new Set(['/index.html', '/app.js', '/styles.css', '/app-icon.png']);
    const isAgentLogoPng = /^\/assets\/agent-logos\/[a-z0-9_-]+\.png$/i.test(cleanPath);
    const isSplitChunkJs = /^\/chunks\/[a-zA-Z0-9._-]+\.js$/.test(cleanPath);
    if (!allowedStatic.has(cleanPath) && !isAgentLogoPng && !isSplitChunkJs) {
      writeJson(res, 404, { error: 'Not found', code: 'NOT_FOUND' });
      return;
    }

    const webRootResolved = path.resolve(webDistDir);
    const resolved = path.resolve(webRootResolved, cleanPath.slice(1));
    if (!resolved.startsWith(webRootResolved + path.sep)) {
      writeJson(res, 403, { error: 'Forbidden path', code: 'PATH_FORBIDDEN' });
      return;
    }
    if (!fs.existsSync(resolved)) {
      writeJson(res, 500, {
        error: `Missing web asset ${cleanPath}. Run packages/agent-app/esbuild.app.mjs first.`,
        code: 'MISSING_ASSET',
      });
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    const content = fs.readFileSync(resolved);
    res.writeHead(200, {
      'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream',
      'Content-Length': String(content.byteLength),
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'no-referrer',
    });
    if ((req.method || 'GET').toUpperCase() === 'HEAD') {
      res.end();
    } else {
      res.end(content);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      if (!isAllowedLocalOrigin(origin)) {
        writeJson(res, 403, { error: 'Forbidden origin', code: 'ORIGIN_FORBIDDEN' });
        return;
      }

      if ((req.method || 'GET').toUpperCase() === 'OPTIONS') {
        res.writeHead(204, {
          ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
          'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Accept',
          'Access-Control-Max-Age': '600',
        });
        res.end();
        return;
      }

      const rawUrl = req.url || '/';
      const parsedUrl = new URL(rawUrl, `http://${DEFAULT_DAEMON_HOST}:${boundPort}`);
      const pathname = parsedUrl.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (pathname === '/api/bootstrap' && method === 'GET') {
        const payload = await buildBootstrapPayload(false);
        writeJson(res, 200, payload);
        return;
      }

      if (pathname === '/api/daemon/reconnect' && method === 'POST') {
        const payload = await buildBootstrapPayload(true);
        writeJson(res, 200, payload);
        return;
      }

      if (pathname === '/api/attachments/upload' && method === 'POST') {
        await handleAttachmentUpload(req, res);
        return;
      }

      if (pathname.startsWith('/api/attachments/') && method === 'GET') {
        const fileName = pathname.slice('/api/attachments/'.length);
        handleAttachmentServe(res, fileName);
        return;
      }

      if (pathname === '/api/workspace-file' && method === 'GET') {
        const wsId = parsedUrl.searchParams.get('workspaceId') || '';
        const relPath = parsedUrl.searchParams.get('path') || '';
        await handleWorkspaceFileRead(res, wsId, relPath);
        return;
      }

      if (pathname === '/api/local/reveal' && method === 'POST') {
        const raw = await readRequestBody(req, 64 * 1024);
        const body = JSON.parse(raw.toString('utf-8') || '{}') as { path?: string };
        const result = revealPathInOsFileManager(String(body.path || ''));
        writeJson(res, result.ok ? 200 : 400, result);
        return;
      }

      if (pathname === '/api/local/pick-folder' && method === 'POST') {
        const chosen = await pickFolderNativeOs();
        writeJson(res, 200, { ok: Boolean(chosen), path: chosen });
        return;
      }

      if (pathname === '/api/v1' || pathname.startsWith('/api/v1/')) {
        const targetPath = pathname.slice('/api'.length) + parsedUrl.search;
        await handleProxyToDaemon(req, res, targetPath);
        return;
      }

      if (method === 'GET' || method === 'HEAD') {
        handleStaticAsset(req, res, pathname);
        return;
      }

      writeJson(res, 405, { error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Internal server error';
      if (!res.headersSent) {
        writeJson(res, 500, { error: msg, code: 'INTERNAL_ERROR' });
      }
    }
  });

  boundPort = await bindServerWithFallback(server, options.port ?? DEFAULT_APP_PORT);
  const url = `http://${DEFAULT_DAEMON_HOST}:${boundPort}`;

  return {
    url,
    host: DEFAULT_DAEMON_HOST,
    port: boundPort,
    daemon: daemonState,
    close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

function isDirectExecution(): boolean {
  try {
    if (!process.argv[1]) return false;
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync(path.resolve(process.argv[1]));
    return selfPath === entryPath;
  } catch {
    return false;
  }
}

async function runCli(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      [
        'VeloSwarm Control Console',
        '',
        'Usage:',
        '  veloswarm [options]',
        '',
        'Options:',
        `  --port <port>           Bind port on 127.0.0.1 (default: ${DEFAULT_APP_PORT}, 0 for ephemeral)`,
        '  --daemon-url <url>      Override daemon base URL (or SYNAPSE_DAEMON_URL)',
        '  --daemon-token <token>  Override daemon Bearer token (or SYNAPSE_DAEMON_TOKEN)',
        '  --no-auto-launch        Do not auto-launch local agent-daemon if offline',
        '  --open                  Open Control Console URL in default browser',
        '  --headless              Run silently without launching a browser window',
        '  -h, --help              Show this help message',
      ].join('\n')
    );
    return;
  }

  const handle = await startAgentAppServer({
    port: args.port,
    daemonUrl: args.daemonUrl,
    daemonToken: args.daemonToken,
    autoLaunch: args.autoLaunch,
  });

  const statusText = handle.daemon.connected
    ? `connected to daemon ${handle.daemon.url} (v${handle.daemon.health?.version || 'unknown'})`
    : `daemon offline (${handle.daemon.url})`;

  console.log(`[VeloSwarm] Listening at ${handle.url} — ${statusText}`);

  if (args.open && !args.headless) {
    openBrowserUrl(handle.url);
  }

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      await handle.close();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => {
    void shutdown();
  });
  process.on('SIGTERM', () => {
    void shutdown();
  });
}

if (isDirectExecution()) {
  runCli().catch((err) => {
    console.error('[VeloSwarm] Fatal startup error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
