import * as cp from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as tls from 'tls';
import * as crypto from 'crypto';
import type { FleetArtifactPreview, FleetPreviewSurface } from '@synapse/shared-protocol';

/**
 * VeloSwarm lightweight browser execution channel (Chromium CDP runtime).
 *
 * Design goals:
 *  - Zero heavyweight browser downloads: reuses the local Chromium/Chrome binary
 *    (or attaches to an already-debuggable browser via `cdpUrl`).
 *  - Node-only transport: a tiny RFC 6455 WebSocket client over net/tls plus
 *    the CDP JSON protocol. No third-party dependencies.
 *  - Per-worker independent Page Target; isolated launches use a dedicated
 *    temp UserDataDir so the user's main profile lock files are never touched.
 *  - Zero orphan residue: every opened page tab / managed browser process is
 *    closed again by closeWorkerBrowser / closeRunBrowsers / closeAllBrowsers.
 */

export type BrowserProfileMode = 'isolated' | 'shared-cdp' | 'ego-space';

export interface CdpSessionLike {
  send(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  onEvent(listener: (method: string, params: Record<string, unknown>, sessionId?: string) => void): () => void;
  close(): Promise<void>;
  /** Optional handshake for real transports (mock sessions are born connected) */
  open?(): Promise<void>;
}

export interface BrowserProcessHandle {
  readonly pid: number | null;
  kill(): void;
}

export interface BrowserLaunchResult {
  /** Root browser DevTools WebSocket URL (ws://127.0.0.1:PORT/...) */
  wsUrl: string;
  /** Non-null when WE launched the browser process (isolated mode) */
  processHandle: BrowserProcessHandle | null;
}

export interface BrowserLauncherLike {
  launch(opts: { userDataDir: string; headless?: boolean }): Promise<BrowserLaunchResult>;
}

/* -------------------------------------------------------------------------- */
/*  Ego-Space adapter (reuses logged-in browser sessions via ego-browser)     */
/* -------------------------------------------------------------------------- */

export interface EgoSpaceAdapterLike {
  /** Whether ego-browser is installed and usable on this host. */
  isAvailable(): boolean;
  /** Create an isolated task space (browser context) for a worker. */
  createTaskSpace(name: string): Promise<{ ok: boolean; taskSpaceId?: string; error?: string }>;
  /** Execute a page-side JS expression inside the task space and return the result string. */
  executeScript(taskSpaceId: string, expression: string): Promise<{ ok: boolean; result?: string; error?: string }>;
  /** Optional native navigation via `page.goto(url)` in ego-browser. */
  navigate?(taskSpaceId: string, url: string): Promise<{ ok: boolean; url?: string; error?: string }>;
  /** Optional native pointer click via `page.mouse.click(x, y, { label })`. */
  mouseClick?(taskSpaceId: string, x: number, y: number, label?: string): Promise<{ ok: boolean; error?: string }>;
  /** Optional native keyboard press via `page.keyboard.press(key)`. */
  pressKey?(taskSpaceId: string, key: string): Promise<{ ok: boolean; error?: string }>;
  /** Optional native human takeover handoff via `await task.handOff()`. */
  handOff?(taskSpaceId: string): Promise<{ ok: boolean; error?: string }>;
  /** Optional native human takeover return via `await task.waitForControl()` / `takeOverTaskSpace()`. */
  waitForControl?(taskSpaceId: string, timeoutMs?: number): Promise<{ ok: boolean; error?: string }>;
  /** Capture a screenshot of the task space page. */
  screenshot(taskSpaceId: string): Promise<{ ok: boolean; dataUrl?: string; error?: string }>;
  /** Tear down the task space (closes managed pages without keeping tabs). */
  finishTaskSpace(taskSpaceId: string): Promise<void>;
}

const EGO_JSON_MARKER = '__VELO_EGO_JSON__';

function parseEgoJsonMarker<T = Record<string, unknown>>(stdout: string): T | null {
  const lines = String(stdout || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const idx = lines[i].indexOf(EGO_JSON_MARKER);
    if (idx !== -1) {
      const payload = lines[i].slice(idx + EGO_JSON_MARKER.length).trim();
      try {
        return JSON.parse(payload) as T;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function egoSpaceRefExpr(taskSpaceId: string): string {
  return /^\d+$/.test(taskSpaceId) ? String(Number(taskSpaceId)) : JSON.stringify(taskSpaceId);
}

type EgoExecFn = (
  cmd: string,
  timeoutMs?: number,
  stdin?: string
) => Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number | null; error?: string }>;

/**
 * Real ego-browser adapter aligned with `ego-browser` v2.2.1 CLI:
 *  - All operations run via `ego-browser nodejs` reading an ESM script over stdin.
 *  - Task space lifecycle uses `await taskSpace(nameOrId)` and `await task.finish({ keep: [] })`.
 *  - Page JS evaluation runs inside `await page.evaluate(expression)`.
 *  - Screenshots call `await page.screenshot({ path: "/abs/tmp.png" })`.
 */
export class EgoSpaceAdapter implements EgoSpaceAdapterLike {
  private readonly egoBin: string | null;
  private readonly exec: EgoExecFn;

  constructor(egoBin?: string | null, exec?: EgoExecFn) {
    this.egoBin = egoBin !== undefined ? egoBin : EgoSpaceAdapter.findEgoBin();
    this.exec = exec ?? defaultEgoExec;
  }

  static findEgoBin(): string | null {
    const override = String(process.env.VELOSWARM_EGO_BIN || '').trim();
    if (override && fs.existsSync(override)) return override;
    const platform = process.platform;
    if (platform === 'win32') {
      const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
      const candidate = path.join(pf, 'Ego', 'ego-browser.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
    const candidates = [
      path.join(os.homedir(), '.local', 'bin', 'ego-browser'),
      '/opt/homebrew/bin/ego-browser',
      '/usr/local/bin/ego-browser',
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    try {
      const which = process.platform === 'win32' ? 'where' : 'which';
      const result = cp.spawnSync(which, ['ego-browser'], { encoding: 'utf-8', timeout: 2000 });
      if (result.status === 0 && result.stdout) {
        const resolved = result.stdout.trim().split(/\r?\n/)[0].trim();
        if (resolved && fs.existsSync(resolved)) return resolved;
      }
    } catch {
      // ignore
    }
    return null;
  }

  isAvailable(): boolean {
    return this.egoBin !== null;
  }

  private async runNodejsScript(
    script: string,
    timeoutMs = 20000
  ): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number | null; error?: string }> {
    if (!this.egoBin) {
      return { ok: false, stdout: '', stderr: 'ego-browser not installed', exitCode: 1, error: 'ego-browser not installed' };
    }
    return this.exec(`"${this.egoBin}" nodejs`, timeoutMs, script);
  }

  async createTaskSpace(name: string): Promise<{ ok: boolean; taskSpaceId?: string; error?: string }> {
    if (!this.egoBin) return { ok: false, error: 'ego-browser not installed' };
    const script = [
      `const task = await taskSpace(${JSON.stringify(name)});`,
      `console.log(${JSON.stringify(EGO_JSON_MARKER)} + JSON.stringify({ spaceId: task.spaceId, name: task.name }));`,
    ].join('\n');
    try {
      const result = await this.runNodejsScript(script, 20000);
      if (!result.ok) return { ok: false, error: result.stderr || result.stdout || 'taskSpace create failed' };
      const parsed = parseEgoJsonMarker<{ spaceId?: number | string; name?: string }>(result.stdout);
      const id = parsed?.spaceId !== undefined && parsed?.spaceId !== null ? String(parsed.spaceId) : name;
      return { ok: true, taskSpaceId: id };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async executeScript(taskSpaceId: string, expression: string): Promise<{ ok: boolean; result?: string; error?: string }> {
    if (!this.egoBin) return { ok: false, error: 'ego-browser not installed' };
    const refExpr = egoSpaceRefExpr(taskSpaceId);
    const script = [
      `const task = await taskSpace(${refExpr});`,
      `const pages = await task.pages();`,
      `const page = pages[0] ?? task.page("p1");`,
      `const val = await page.evaluate(${JSON.stringify(expression)});`,
      `console.log(${JSON.stringify(EGO_JSON_MARKER)} + JSON.stringify({ value: val === undefined ? null : val }));`,
    ].join('\n');
    try {
      const result = await this.runNodejsScript(script, 20000);
      if (!result.ok) return { ok: false, error: result.stderr || result.stdout || 'executeScript failed' };
      const parsed = parseEgoJsonMarker<{ value?: unknown }>(result.stdout);
      if (parsed) {
        const out = typeof parsed.value === 'string' ? parsed.value : JSON.stringify(parsed.value);
        return { ok: true, result: out };
      }
      return { ok: true, result: result.stdout.trim() };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async navigate(taskSpaceId: string, url: string): Promise<{ ok: boolean; url?: string; error?: string }> {
    if (!this.egoBin) return { ok: false, error: 'ego-browser not installed' };
    const refExpr = egoSpaceRefExpr(taskSpaceId);
    const script = [
      `const task = await taskSpace(${refExpr});`,
      `const pages = await task.pages();`,
      `const page = pages[0] ?? task.page("p1");`,
      `await page.goto(${JSON.stringify(url)});`,
      `console.log(${JSON.stringify(EGO_JSON_MARKER)} + JSON.stringify({ url: await page.url() }));`,
    ].join('\n');
    try {
      const result = await this.runNodejsScript(script, 30000);
      if (!result.ok) return { ok: false, error: result.stderr || result.stdout || 'navigate failed' };
      const parsed = parseEgoJsonMarker<{ url?: string }>(result.stdout);
      return { ok: true, url: parsed?.url || url };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async mouseClick(taskSpaceId: string, x: number, y: number, label?: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.egoBin) return { ok: false, error: 'ego-browser not installed' };
    const refExpr = egoSpaceRefExpr(taskSpaceId);
    const safeLabel = String(label || 'click target').replace(/\s+/g, ' ').trim().slice(0, 48);
    const script = [
      `const task = await taskSpace(${refExpr});`,
      `const pages = await task.pages();`,
      `const page = pages[0] ?? task.page("p1");`,
      `await page.mouse.click(${Math.round(x)}, ${Math.round(y)}, { label: ${JSON.stringify(safeLabel)} });`,
      `console.log(${JSON.stringify(EGO_JSON_MARKER)} + JSON.stringify({ ok: true }));`,
    ].join('\n');
    try {
      const result = await this.runNodejsScript(script, 20000);
      if (!result.ok) return { ok: false, error: result.stderr || result.stdout || 'mouseClick failed' };
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async pressKey(taskSpaceId: string, key: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.egoBin) return { ok: false, error: 'ego-browser not installed' };
    const refExpr = egoSpaceRefExpr(taskSpaceId);
    const script = [
      `const task = await taskSpace(${refExpr});`,
      `const pages = await task.pages();`,
      `const page = pages[0] ?? task.page("p1");`,
      `await page.keyboard.press(${JSON.stringify(key)});`,
      `console.log(${JSON.stringify(EGO_JSON_MARKER)} + JSON.stringify({ ok: true }));`,
    ].join('\n');
    try {
      const result = await this.runNodejsScript(script, 15000);
      if (!result.ok) return { ok: false, error: result.stderr || result.stdout || 'pressKey failed' };
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async handOff(taskSpaceId: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.egoBin) {
      return {
        ok: false,
        error: '本机未检测到 ego-browser，无法发起原生 TaskSpace 接管（可切换至内置隔离浏览器模式接管）',
      };
    }
    const refExpr = egoSpaceRefExpr(taskSpaceId);
    const script = [
      `const task = await taskSpace(${refExpr});`,
      `if (typeof task.handOff !== 'function') throw new Error('ego-browser 当前版本不支持 task.handOff()');`,
      `await task.handOff();`,
      `console.log(${JSON.stringify(EGO_JSON_MARKER)} + JSON.stringify({ ok: true, ownership: task.ownership || 'user' }));`,
    ].join('\n');
    try {
      const result = await this.runNodejsScript(script, 15000);
      if (!result.ok) {
        return { ok: false, error: result.stderr || result.stdout || 'ego-space handOff failed' };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async waitForControl(taskSpaceId: string, timeoutMs = 15000): Promise<{ ok: boolean; error?: string }> {
    if (!this.egoBin) {
      return {
        ok: false,
        error: '本机未检测到 ego-browser，无法收回 TaskSpace 控制权',
      };
    }
    const refExpr = egoSpaceRefExpr(taskSpaceId);
    const safeTimeout = Math.max(1000, Math.min(120_000, Math.floor(timeoutMs)));
    const script = [
      `let task = null;`,
      `if (typeof takeOverTaskSpace === 'function') {`,
      `  try { task = await takeOverTaskSpace(${refExpr}); } catch {}`,
      `}`,
      `if (!task) {`,
      `  task = await taskSpace(${refExpr});`,
      `  if (typeof task.waitForControl === 'function') {`,
      `    await task.waitForControl({ timeout: ${safeTimeout} });`,
      `  }`,
      `}`,
      `console.log(${JSON.stringify(EGO_JSON_MARKER)} + JSON.stringify({ ok: true, ownership: task.ownership || 'agent' }));`,
    ].join('\n');
    try {
      const result = await this.runNodejsScript(script, safeTimeout + 5000);
      if (!result.ok) {
        return { ok: false, error: result.stderr || result.stdout || 'ego-space waitForControl failed' };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async screenshot(taskSpaceId: string): Promise<{ ok: boolean; dataUrl?: string; error?: string }> {
    if (!this.egoBin) return { ok: false, error: 'ego-browser not installed' };
    const safeId = taskSpaceId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const tmpPng = path.join(os.tmpdir(), `ego-sb-${safeId}-${Date.now()}.png`);
    const refExpr = egoSpaceRefExpr(taskSpaceId);
    const script = [
      `const task = await taskSpace(${refExpr});`,
      `const pages = await task.pages();`,
      `const page = pages[0] ?? task.page("p1");`,
      `const saved = await page.screenshot({ path: ${JSON.stringify(tmpPng)} });`,
      `console.log(${JSON.stringify(EGO_JSON_MARKER)} + JSON.stringify({ path: saved }));`,
    ].join('\n');
    try {
      const result = await this.runNodejsScript(script, 20000);
      const parsed = parseEgoJsonMarker<{ path?: string }>(result.stdout);
      const targetPath = parsed?.path && fs.existsSync(parsed.path) ? parsed.path : tmpPng;
      if (!result.ok || !fs.existsSync(targetPath)) {
        return { ok: false, error: result.stderr || result.stdout || 'screenshot failed' };
      }
      const raw = fs.readFileSync(targetPath);
      const dataUrl = `data:image/png;base64,${raw.toString('base64')}`;
      return { ok: true, dataUrl };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    } finally {
      try { if (fs.existsSync(tmpPng)) fs.unlinkSync(tmpPng); } catch { /* ignore */ }
    }
  }

  async finishTaskSpace(taskSpaceId: string): Promise<void> {
    if (!this.egoBin) return;
    const refExpr = egoSpaceRefExpr(taskSpaceId);
    const script = [
      `const task = await taskSpace(${refExpr});`,
      `await task.finish({ keep: [] });`,
    ].join('\n');
    try {
      await this.runNodejsScript(script, 12000);
    } catch {
      // best-effort cleanup
    }
  }
}

async function defaultEgoExec(
  cmd: string,
  timeoutMs = 20000,
  stdin?: string
): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number | null; error?: string }> {
  return new Promise((resolve) => {
    const child = cp.spawn('/bin/sh', ['-c', cmd], {
      stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: exitCode === 0, stdout, stderr, exitCode });
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      finish(124);
    }, timeoutMs);
    timer.unref?.();
    if (stdin !== undefined && child.stdin) {
      child.stdin.end(stdin, 'utf-8');
    }
    child.stdout?.on('data', (c: Buffer) => { stdout += c.toString('utf-8'); });
    child.stderr?.on('data', (c: Buffer) => { stderr += c.toString('utf-8'); });
    child.once('close', (code) => finish(code ?? null));
    child.once('error', () => finish(1));
  });
}

/**
 * Mock ego-space adapter for unit tests. Records every call and returns
 * deterministic responses without spawning any real process.
 */
export class MockEgoSpaceAdapter implements EgoSpaceAdapterLike {
  readonly calls: Array<{ method: string; args: unknown[] }> = [];
  private available = true;
  private failNext = false;

  setAvailable(v: boolean): void { this.available = v; }
  setFailNext(v: boolean): void { this.failNext = v; }

  isAvailable(): boolean { return this.available; }

  async createTaskSpace(name: string): Promise<{ ok: boolean; taskSpaceId?: string; error?: string }> {
    this.calls.push({ method: 'createTaskSpace', args: [name] });
    if (this.failNext) { this.failNext = false; return { ok: false, error: 'mock failure' }; }
    return { ok: true, taskSpaceId: name };
  }

  async executeScript(taskSpaceId: string, expression: string): Promise<{ ok: boolean; result?: string; error?: string }> {
    this.calls.push({ method: 'executeScript', args: [taskSpaceId, expression] });
    if (expression.includes('elements: out')) {
      return {
        ok: true,
        result: JSON.stringify({
          url: 'https://ego.example.com',
          title: 'Ego Space',
          elements: [{ ref: '@e1', tag: 'a', label: 'Ego Link', x: 10, y: 20, w: 80, h: 24 }],
        }),
      };
    }
    if (expression.includes('r.width / 2')) {
      return { ok: true, result: JSON.stringify({ x: 50, y: 60, label: 'Ego Link' }) };
    }
    return { ok: true, result: 'OK' };
  }

  async mouseClick(taskSpaceId: string, x: number, y: number, label?: string): Promise<{ ok: boolean; error?: string }> {
    this.calls.push({ method: 'mouseClick', args: [taskSpaceId, x, y, label] });
    if (!this.available) return { ok: false, error: 'ego-browser not installed' };
    return { ok: true };
  }

  async pressKey(taskSpaceId: string, key: string): Promise<{ ok: boolean; error?: string }> {
    this.calls.push({ method: 'pressKey', args: [taskSpaceId, key] });
    if (!this.available) return { ok: false, error: 'ego-browser not installed' };
    return { ok: true };
  }

  async handOff(taskSpaceId: string): Promise<{ ok: boolean; error?: string }> {
    this.calls.push({ method: 'handOff', args: [taskSpaceId] });
    if (!this.available) return { ok: false, error: 'ego-browser not installed' };
    return { ok: true };
  }

  async waitForControl(taskSpaceId: string, timeoutMs?: number): Promise<{ ok: boolean; error?: string }> {
    this.calls.push({ method: 'waitForControl', args: [taskSpaceId, timeoutMs] });
    if (!this.available) return { ok: false, error: 'ego-browser not installed' };
    return { ok: true };
  }

  async screenshot(taskSpaceId: string): Promise<{ ok: boolean; dataUrl?: string; error?: string }> {
    this.calls.push({ method: 'screenshot', args: [taskSpaceId] });
    return { ok: true, dataUrl: 'data:image/png;base64,' + Buffer.from('ego-mock-frame').toString('base64') };
  }

  async finishTaskSpace(taskSpaceId: string): Promise<void> {
    this.calls.push({ method: 'finishTaskSpace', args: [taskSpaceId] });
  }
}

function sanitizeShortIdForEgo(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 8) || 'x';
}

export interface BrowserActionTelemetry {
  workerId: string;
  surface: 'browser';
  action: 'navigate' | 'click' | 'type' | 'press' | 'handoff' | 'reclaim';
  targetLabel: string;
  x: number | null;
  y: number | null;
  url: string;
  timestamp: string;
  /** Who originated the action: the agent loop or a human takeover viewer. */
  originator?: 'agent' | 'human';
}

export interface BrowserWorkerSessionInfo {
  runId: string;
  workerId: string;
  profileMode: BrowserProfileMode;
  url: string;
  attachedAt: string;
}

export interface BrowserWorkerPreviewState {
  workerId: string;
  runId: string | null;
  exists: boolean;
  thumbnail: { dataUrl: string; capturedAt: string } | null;
  telemetry: BrowserActionTelemetry[];
  /** Current page viewport size (CSS px) for cursor coordinate mapping. */
  viewport?: { w: number; h: number };
  /** True while a VeloVault blind-fill is injecting credentials (UI must blur). */
  privacyMasked?: boolean;
  /** Preview surface kind: browser GUI, sandbox GUI, CLI terminal log tail, or live artifact. */
  surface?: FleetPreviewSurface;
  /** Rolling terminal output lines when surface === 'terminal'. */
  terminalTail?: string[];
  /** Associated sandboxId when rendering sandbox/terminal previews. */
  sandboxId?: string;
  /** True when the preview reflects a frozen tombstone snapshot. */
  tombstoned?: boolean;
  /** Latest structured visual artifact preview (PPTX/DOCX/XLSX/CSV/MD/HTML/Image). */
  artifact?: FleetArtifactPreview;
}

export interface CapturedBrowserState {
  runId: string;
  workerId: string;
  url: string;
  cookies: Array<Record<string, unknown>>;
  localStorage: Record<string, string>;
  lastThumbDataUrl: string | null;
  viewport?: { w: number; h: number };
  profileMode: BrowserProfileMode;
}

export interface AttachBrowserSessionResult {
  ok: boolean;
  workerId?: string;
  runId?: string;
  profileMode?: BrowserProfileMode;
  url?: string;
  reused?: boolean;
  error?: string;
}

export interface VeloBrowserManagerOptions {
  /** Injectable launcher (tests pass a mock to avoid spawning real browsers) */
  launcher?: BrowserLauncherLike;
  /** Injectable CDP session factory (tests pass a mock returning MockCdpSession) */
  sessionFactory?: (wsUrl: string, role: 'browser' | 'page') => CdpSessionLike;
  /** Injectable ego-space adapter (tests pass a MockEgoSpaceAdapter) */
  egoSpaceAdapter?: EgoSpaceAdapterLike;
  /** Explicit Chrome/Chromium binary path (null disables auto-detection) */
  chromeBin?: string | null;
  headless?: boolean;
  thumbnailThrottleMs?: number;
  telemetryBufferSize?: number;
  /** Fired on every recorded browser action telemetry event */
  onTelemetry?: (event: BrowserActionTelemetry) => void;
}

const DEFAULT_THUMBNAIL_THROTTLE_MS = 1500;
const DEFAULT_TELEMETRY_BUFFER = 50;
const MAX_SNAPSHOT_ELEMENTS = 120;
const THUMBNAIL_MAX_WIDTH = 960;
const DEFAULT_BROWSER_VIEWPORT = { w: 1280, h: 800 } as const;

/* -------------------------------------------------------------------------- */
/*  Minimal RFC 6455 WebSocket client (client->server frames masked)          */
/* -------------------------------------------------------------------------- */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OPCODE_TEXT = 0x1;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout | null;
}

export class CdpWebSocketClosedError extends Error {
  constructor(message = 'CDP WebSocket closed') {
    super(message);
    this.name = 'CdpWebSocketClosedError';
  }
}

/**
 * Zero-dependency WebSocket client good enough for CDP (text frames only).
 * Talks to ws:// (plain) and wss:// (TLS) loopback DevTools endpoints.
 */
class CdpWebSocketClient {
  private socket: net.Socket | tls.TLSSocket | null = null;
  private buffer = Buffer.alloc(0);
  private handshakeDone = false;
  private readonly pending = new Map<number, PendingRequest>();
  private seq = 0;
  private closed = false;
  private readonly eventListeners = new Set<(text: string) => void>();
  private closeTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly url: string,
    private readonly connectTimeoutMs: number
  ) {}

  private connectAttempt(parsed: URL): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const isTls = parsed.protocol === 'wss:';
      const port = parsed.port ? Number(parsed.port) : isTls ? 443 : 80;
      const host = parsed.hostname;
      const socket = isTls
        ? tls.connect({ host, port, servername: host, rejectUnauthorized: false })
        : net.connect({ host, port });
      this.socket = socket;
      const fail = (err: Error) => {
        try { socket.destroy(); } catch { /* ignore */ }
        reject(err);
      };
      socket.once('connect', () => resolve(socket));
      socket.once('error', fail);
    });
  }

  private connect(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      let parsed: URL;
      try {
        parsed = new URL(this.url);
      } catch (err) {
        reject(err as Error);
        return;
      }
      // DevToolsActivePort can be observable a few milliseconds before the
      // DevTools listener actually accepts connections -> retry briefly.
      const attempt = (left: number) => {
        this.connectAttempt(parsed).then(
          (socket) => resolve(socket),
          (err) => {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (left > 0 && (code === 'ECONNREFUSED' || code === 'ECONNABORTED')) {
              setTimeout(() => attempt(left - 1), 150);
              return;
            }
            reject(err);
          }
        );
      };
      attempt(8);
    });
  }

  async open(): Promise<void> {
    if (this.closed) throw new CdpWebSocketClosedError();
    if (this.handshakeDone) return;
    const parsed = new URL(this.url);
    const socket = await this.connect();
    const key = crypto.randomBytes(16).toString('base64');
    const reqPath = `${parsed.pathname}${parsed.search}`;
    const hostHeader = parsed.port ? `${parsed.host}` : parsed.hostname;
    socket.write(
      [
        `GET ${reqPath} HTTP/1.1`,
        `Host: ${hostHeader}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '\r\n',
      ].join('\r\n')
    );

    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => {
        socket.removeListener('data', onData);
        reject(err);
      };
      const onData = (chunk: Buffer) => {
        const text = Buffer.concat([this.buffer, chunk]).toString('utf-8');
        const idx = text.indexOf('\r\n\r\n');
        if (idx === -1) {
          this.buffer = Buffer.from(text, 'utf-8');
          return;
        }
        const head = text.slice(0, idx);
        this.buffer = Buffer.from(text.slice(idx + 4), 'utf-8');
        socket.removeListener('error', onErr);
        socket.removeListener('data', onData);
        if (!/^HTTP\/1\.1 101/i.test(head)) {
          reject(new Error(`CDP WebSocket handshake rejected: ${head.split('\r\n')[0]}`));
          return;
        }
        this.handshakeDone = true;
        socket.on('data', (c: Buffer) => this.onSocketData(c));
        socket.on('close', () => this.handleClosed());
        socket.on('end', () => this.handleClosed());
        socket.on('error', () => this.handleClosed());
        resolve();
      };
      socket.on('data', onData);
      socket.once('error', onErr);
    });
  }

  private onSocketData(chunk: Buffer): void {
    const socket = this.socket;
    if (!socket) return;
    this.buffer = this.buffer.byteLength > 0 ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    this.drainFrames();
  }

  private drainFrames(): void {
    while (this.buffer.byteLength >= 2) {
      const buf = this.buffer;
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const len7 = b1 & 0x7f;
      let offset = 2;
      let payloadLen = len7;
      if (len7 === 126) {
        if (buf.byteLength < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (len7 === 127) {
        if (buf.byteLength < 10) return;
        payloadLen = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      // Server->client frames are never masked
      const frameEnd = offset + payloadLen;
      if (buf.byteLength < frameEnd) return;
      const payload = buf.subarray(offset, frameEnd);
      this.buffer = buf.subarray(frameEnd);

      if (opcode === OPCODE_CLOSE) {
        this.handleClosed();
        return;
      }
      if (opcode === OPCODE_PING) {
        this.sendFrame(0xa, payload);
        continue;
      }
      if (opcode !== OPCODE_TEXT) continue;
      if (fin) {
        // dispatchText resolves pending request ids AND forwards protocol
        // events to registered text listeners (CdpSession).
        this.dispatchText(payload.toString('utf-8'));
      }
    }
  }

  private sendFrame(opcode: number, payload: Buffer): void {
    const socket = this.socket;
    if (!socket || this.closed) return;
    const maskKey = crypto.randomBytes(4);
    const masked = Buffer.allocUnsafe(payload.byteLength);
    for (let i = 0; i < payload.byteLength; i += 1) {
      masked[i] = payload[i] ^ maskKey[i & 3];
    }
    const len = payload.byteLength;
    let header: Buffer;
    if (len < 126) {
      header = Buffer.allocUnsafe(6);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 0x80 | len;
      maskKey.copy(header, 2);
    } else if (len <= 0xffff) {
      header = Buffer.allocUnsafe(8);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
      maskKey.copy(header, 4);
    } else {
      header = Buffer.allocUnsafe(14);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
      maskKey.copy(header, 10);
    }
    socket.write(Buffer.concat([header, masked]));
  }

  onTextMessage(listener: (text: string) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  async request(payload: Record<string, unknown>, timeoutMs = 30000): Promise<unknown> {
    const socket = this.socket;
    if (!socket || this.closed || !this.handshakeDone) {
      throw new CdpWebSocketClosedError();
    }
    const id = ++this.seq;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP request timed out: ${String(payload.method || '')}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.sendFrame(OPCODE_TEXT, Buffer.from(JSON.stringify({ id, ...payload }), 'utf-8'));
    });
  }

  private dispatchText(text: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = parsed.id;
    if (typeof id === 'number' && this.pending.has(id)) {
      const req = this.pending.get(id)!;
      this.pending.delete(id);
      if (req.timer) clearTimeout(req.timer);
      if (parsed.error) {
        const err = parsed.error as { message?: string };
        req.reject(new Error(String(err?.message || `CDP error: ${text.slice(0, 200)}`)));
      } else {
        req.resolve(parsed.result);
      }
      return;
    }
    if (parsed.method && typeof parsed.method === 'string') {
      for (const listener of Array.from(this.eventListeners)) {
        // reuse the text listener channel: events carry method+params
        listener(text);
      }
    }
  }

  private handleClosed(): void {
    if (this.closed) return;
    this.closed = true;
    for (const req of Array.from(this.pending.values())) {
      if (req.timer) clearTimeout(req.timer);
      req.reject(new CdpWebSocketClosedError());
    }
    this.pending.clear();
    for (const listener of Array.from(this.eventListeners)) listener('__closed__');
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.handleClosed();
    try {
      this.socket?.end();
      this.socket?.destroy();
    } catch {
      // ignore
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  Real CDP session over the WebSocket client                                */
/* -------------------------------------------------------------------------- */

export class CdpSession implements CdpSessionLike {
  private readonly client: CdpWebSocketClient;
  private readonly eventListeners = new Set<
    (method: string, params: Record<string, unknown>, sessionId?: string) => void
  >();
  private textUnsub: (() => void) | null = null;
  private closed = false;

  constructor(wsUrl: string, private readonly timeoutMs = 30000) {
    this.client = new CdpWebSocketClient(wsUrl, 8000);
  }

  async open(): Promise<void> {
    await this.client.open();
    this.textUnsub = this.client.onTextMessage((text) => {
      if (text === '__closed__') {
        this.handleClosed();
        return;
      }
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      if (parsed.method && typeof parsed.method === 'string') {
        const params = (parsed.params || {}) as Record<string, unknown>;
        const sessionId =
          typeof parsed.sessionId === 'string' ? (parsed.sessionId as string) : undefined;
        for (const listener of Array.from(this.eventListeners)) {
          listener(String(parsed.method), params, sessionId);
        }
      }
    });
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    if (this.closed) return Promise.reject(new CdpWebSocketClosedError());
    const payload: Record<string, unknown> = { method, params };
    if (sessionId) payload.sessionId = sessionId;
    return this.client.request(payload, this.timeoutMs) as Promise<unknown>;
  }

  onEvent(
    listener: (method: string, params: Record<string, unknown>, sessionId?: string) => void
  ): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private handleClosed(): void {
    if (this.closed) return;
    this.closed = true;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.handleClosed();
    this.textUnsub?.();
    this.textUnsub = null;
    await this.client.close();
  }
}

async function fetchJsonFromDevTools(httpUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(httpUrl);
    } catch (err) {
      reject(err as Error);
      return;
    }
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.get(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: '/json/version',
        headers: { Host: parsed.host },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf-8');
          if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
            reject(new Error(`DevTools /json/version returned HTTP ${res.statusCode}`));
            return;
          }
          try {
            const json = JSON.parse(body) as { webSocketDebuggerUrl?: string };
            if (!json.webSocketDebuggerUrl) {
              reject(new Error('DevTools /json/version response missing webSocketDebuggerUrl'));
              return;
            }
            resolve(json.webSocketDebuggerUrl);
          } catch (err) {
            reject(err as Error);
          }
        });
      }
    );
    req.on('error', (err) => reject(err));
    req.setTimeout(5000, () => {
      req.destroy(new Error('DevTools /json/version timed out'));
    });
  });
}

/* -------------------------------------------------------------------------- */
/*  Real browser launcher (local Chromium/Chrome, temp isolated UserDataDir)  */
/* -------------------------------------------------------------------------- */

export class NodeBrowserLauncher implements BrowserLauncherLike {
  private readonly chromeBin: string | null;
  private readonly headless: boolean;

  constructor(opts: { chromeBin?: string | null; headless?: boolean } = {}) {
    this.chromeBin = opts.chromeBin !== undefined ? opts.chromeBin : NodeBrowserLauncher.findChromeBin();
    this.headless = opts.headless !== false;
  }

  get isAvailable(): boolean {
    return this.chromeBin !== null;
  }

  static findChromeBin(): string | null {
    const override = String(process.env.VELOSWARM_CHROME_BIN || '').trim();
    if (override && fs.existsSync(override)) return override;
    const platform = process.platform;
    const candidates: string[] = [];
    if (platform === 'darwin') {
      candidates.push(
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
      );
    } else if (platform === 'win32') {
      const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
      const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
      candidates.push(
        path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(pf, 'Chromium', 'Application', 'chrome.exe')
      );
    } else {
      candidates.push('google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome');
    }
    for (const name of candidates) {
      if (name.includes(path.sep) || name.includes('.exe')) {
        if (fs.existsSync(name)) return name;
        continue;
      }
      try {
        const which = process.platform === 'win32' ? 'where' : 'which';
        const result = cp.spawnSync(which, [name], { encoding: 'utf-8', timeout: 2000 });
        if (result.status === 0 && result.stdout) {
          const resolved = String(result.stdout).trim().split(/\r?\n/)[0].trim();
          if (resolved && fs.existsSync(resolved)) return resolved;
        }
      } catch {
        // try next candidate
      }
    }
    return null;
  }

  async launch(opts: { userDataDir: string; headless?: boolean }): Promise<BrowserLaunchResult> {
    if (!this.chromeBin) {
      throw new Error(
        'No local Chromium/Chrome binary found. Install Chrome/Chromium or set VELOSWARM_CHROME_BIN.'
      );
    }
    const args = [
      '--remote-debugging-port=0',
      `--user-data-dir=${opts.userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-features=Translate,MediaRouter',
      '--disable-sync',
      '--no-pings',
      '--disable-extensions',
      '--disable-component-extensions-with-background-pages',
      '--disable-dev-shm-usage',
      '--mute-audio',
      '--remote-allow-origins=*',
      `--window-size=${DEFAULT_BROWSER_VIEWPORT.w},${DEFAULT_BROWSER_VIEWPORT.h}`,
      '--force-device-scale-factor=1',
      opts.headless !== false ? '--headless=new' : '--start-maximized',
    ];
    const portFile = path.join(opts.userDataDir, 'DevToolsActivePort');
    // Remove stale DevToolsActivePort / SingletonLock left behind by previous crashed Chrome instances
    for (const stale of ['DevToolsActivePort', 'SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      try {
        const fp = path.join(opts.userDataDir, stale);
        if (fs.existsSync(fp)) fs.rmSync(fp, { force: true });
      } catch {
        // best-effort
      }
    }

    let childExited = false;
    let childExitCode: number | null = null;
    let spawnErrorMsg = '';
    const child = cp.spawn(this.chromeBin, args, {
      stdio: ['ignore', 'ignore', 'ignore'],
      detached: false,
    });
    child.on('error', (err) => {
      childExited = true;
      spawnErrorMsg = err.message;
    });
    child.on('exit', (code) => {
      childExited = true;
      childExitCode = code;
    });

    const port = await this.waitForDevToolsPort(portFile, 25000, () => childExited);
    if (!port) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      const detail = spawnErrorMsg
        ? `spawn error: ${spawnErrorMsg}`
        : childExited
          ? `exited early with code ${childExitCode ?? 'unknown'}`
          : 'DevToolsActivePort never appeared (25s)';
      throw new Error(`Chromium launch failed (${detail})`);
    }
    const wsPath = fs.existsSync(portFile) ? fs.readFileSync(portFile, 'utf-8').split(/\r?\n/)[1]?.trim() || '' : '';
    const wsUrl = `ws://127.0.0.1:${port}${wsPath}`;
    const processHandle: BrowserProcessHandle = {
      pid: child.pid ?? null,
      kill: () => {
        try {
          if (child.killed) return;
          child.kill('SIGTERM');
          const force = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }, 1500);
          force.unref();
        } catch {
          // ignore
        }
      },
    };
    return { wsUrl, processHandle };
  }

  private waitForDevToolsPort(
    portFile: string,
    timeoutMs: number,
    hasExited?: () => boolean
  ): Promise<number | null> {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      const poll = () => {
        let content = '';
        try {
          content = fs.readFileSync(portFile, 'utf-8');
        } catch {
          content = '';
        }
        const port = Number(content.split(/\r?\n/)[0]?.trim());
        if (Number.isFinite(port) && port > 0) {
          resolve(port);
          return;
        }
        if (hasExited?.() || Date.now() - startedAt >= timeoutMs) {
          resolve(null);
          return;
        }
        setTimeout(poll, 100);
      };
      poll();
    });
  }
}

/* -------------------------------------------------------------------------- */
/*  Mock CDP session / launcher (unit tests & dry runs)                       */
/* -------------------------------------------------------------------------- */

export type MockCdpResponder = (
  method: string,
  params: Record<string, unknown>
) => unknown | Promise<unknown>;

/**
 * In-memory CDP session used by unit tests. Records every sent command and
 * lets tests emit protocol events deterministically. No real browser needed.
 */
export class MockCdpSession implements CdpSessionLike {
  readonly calls: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = [];
  private seq = 0;
  private readonly listeners = new Set<
    (method: string, params: Record<string, unknown>, sessionId?: string) => void
  >();
  private closed = false;

  constructor(private responder: MockCdpResponder = defaultMockResponder) {}

  setResponder(responder: MockCdpResponder): void {
    this.responder = responder;
  }

  async send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    this.calls.push({ method, params: { ...params }, sessionId });
    if (this.closed) throw new Error('MockCdpSession already closed');
    const result = await this.responder(method, params);
    return result;
  }

  onEvent(listener: (method: string, params: Record<string, unknown>) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(method: string, params: Record<string, unknown> = {}, sessionId?: string): void {
    for (const listener of Array.from(this.listeners)) {
      listener(method, { ...params }, sessionId);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  get isClosed(): boolean {
    return this.closed;
  }
}

function defaultMockResponder(method: string): unknown {
  switch (method) {
    case 'Target.createTarget':
      return { targetId: `t_mock_${Math.random().toString(36).slice(2, 8)}` };
    case 'Target.attachToTarget':
      return { sessionId: 'mock-page-session' };
    case 'Target.getTargets':
      return { targetInfos: [] };
    case 'Target.closeTarget':
      return {};
    case 'Page.enable':
    case 'Runtime.enable':
    case 'Page.navigate':
    case 'Page.loadEventFired':
    case 'Input.dispatchMouseEvent':
    case 'Input.dispatchKeyEvent':
    case 'Page.startScreencast':
    case 'Page.stopScreencast':
    case 'Page.screencastFrameAck':
    case 'Network.setCookies':
      return {};
    case 'Network.getCookies':
      return { cookies: [] };
    case 'Runtime.evaluate':
      return { result: { result: { type: 'string', value: '{"url":"about:blank","title":"","elements":[]}' } } };
    case 'Page.captureScreenshot':
      return { data: Buffer.from('mock-thumbnail').toString('base64') };
    default:
      return {};
  }
}

export class MockBrowserLauncher implements BrowserLauncherLike {
  readonly launches: Array<{ userDataDir: string; headless?: boolean }> = [];
  killedProcesses = 0;
  private failNext = false;

  failNextLaunch(): void {
    this.failNext = true;
  }

  async launch(opts: { userDataDir: string; headless?: boolean }): Promise<BrowserLaunchResult> {
    this.launches.push({ ...opts });
    if (this.failNext) {
      this.failNext = false;
      throw new Error('Mock launcher failure');
    }
    const processHandle: BrowserProcessHandle = {
      pid: -1,
      kill: () => {
        this.killedProcesses += 1;
      },
    };
    return { wsUrl: 'ws://mock/browser', processHandle };
  }
}

/* -------------------------------------------------------------------------- */
/*  DOM snapshot / action scripts (injected via Runtime.evaluate)             */
/* -------------------------------------------------------------------------- */

const INTERACTIVE_SELECTOR =
  'a, button, input:not([type="hidden"]), textarea, select, summary, [role="button"], [role="link"], [role="textbox"], [role="searchbox"], [role="combobox"], [tabindex]:not([tabindex="-1"]), label, h1, h2, h3, h4, [data-velo-ref]';

const MAX_SNAPSHOT_CHARS = 12000;

/**
 * Build a DOM snapshot script that recursively penetrates open shadow roots
 * (depth <= 4) and assigns stable short handles (@e1, @e2, ...) to every
 * interactive element. A global registry is stored on `window.__veloRefRegistry`
 * so later action scripts can resolve @eN handles without CSS selector
 * traversal. Output is truncated to MAX_SNAPSHOT_CHARS to avoid blowing the
 * LLM context window.
 */
function buildSnapshotScript(): string {
  return `(() => {
    const registry = (window.__veloRefRegistry = window.__veloRefRegistry || new Map());
    registry.clear();
    const out = [];
    const MAX_ELS = ${MAX_SNAPSHOT_ELEMENTS};
    const SEL = ${JSON.stringify(INTERACTIVE_SELECTOR)};
    function collect(root, depth) {
      if (depth > 4 || out.length >= MAX_ELS) return;
      let els;
      try { els = Array.prototype.slice.call(root.querySelectorAll(SEL)); } catch { return; }
      for (let i = 0; i < els.length && out.length < MAX_ELS; i++) {
        const el = els[i];
        const r = el.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) continue;
        const ref = 'e' + (out.length + 1);
        registry.set(ref, el);
        try { el.setAttribute('data-velo-ref', ref); } catch {}
        const label = (el.getAttribute('aria-label') || (el.textContent || '').trim() || el.placeholder || el.name || el.id || el.tagName).replace(/\\s+/g, ' ').slice(0, 60);
        out.push({ ref: '@' + ref, tag: el.tagName.toLowerCase(), type: el.getAttribute('type') || null, label: label, x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
        if (el.shadowRoot) collect(el.shadowRoot, depth + 1);
      }
    }
    collect(document, 0);
    let result = JSON.stringify({ url: location.href, title: document.title, elements: out });
    if (result.length > ${MAX_SNAPSHOT_CHARS}) {
      const half = Math.floor(MAX_ELS / 2);
      out.length = half;
      result = JSON.stringify({ url: location.href, title: document.title, elements: out, truncated: true, note: 'Snapshot truncated to fit context window' });
    }
    return result;
  })()`;
}

/**
 * Build a script that resolves an element by @eN handle (via the registry)
 * or by CSS selector (document.querySelector, non-shadow-piercing).
 * Returns the element center coordinates and label.
 */
function buildElementRectScript(target: string): string {
  const isHandle = target.startsWith('@') || /^e\d+$/.test(target);
  const handleRef = isHandle ? target.replace(/^@/, '') : null;
  const cssSelector = isHandle ? null : target;
  return `(() => {
    var el = null;
    ${handleRef ? `var reg = window.__veloRefRegistry; if (reg && reg.has(${JSON.stringify(handleRef)})) el = reg.get(${JSON.stringify(handleRef)});` : ''}
    ${!handleRef ? `if (!el) el = document.querySelector(${JSON.stringify(cssSelector)});` : ''}
    if (!el) return null;
    var r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return null;
    return JSON.stringify({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height), label: (el.getAttribute('aria-label') || (el.textContent || '').trim() || el.tagName).replace(/\\s+/g, ' ').slice(0, 60) });
  })()`;
}

function buildTypeScript(target: string, text: string): string {
  const isHandle = target.startsWith('@') || /^e\d+$/.test(target);
  const handleRef = isHandle ? target.replace(/^@/, '') : null;
  const cssSelector = isHandle ? null : target;
  return `(() => {
    var el = null;
    ${handleRef ? `var reg = window.__veloRefRegistry; if (reg && reg.has(${JSON.stringify(handleRef)})) el = reg.get(${JSON.stringify(handleRef)});` : ''}
    ${!handleRef ? `if (!el) el = document.querySelector(${JSON.stringify(cssSelector)});` : ''}
    if (!el) return 'NOT_FOUND';
    el.focus();
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      el.value = ${JSON.stringify(text)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      el.textContent = ${JSON.stringify(text)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return 'OK';
  })()`;
}

function buildSelectOptionScript(target: string, valueOrLabel: string): string {
  const isHandle = target.startsWith('@') || /^e\d+$/.test(target);
  const handleRef = isHandle ? target.replace(/^@/, '') : null;
  const cssSelector = isHandle ? null : target;
  return `(() => {
    var el = null;
    ${handleRef ? `var reg = window.__veloRefRegistry; if (reg && reg.has(${JSON.stringify(handleRef)})) el = reg.get(${JSON.stringify(handleRef)});` : ''}
    ${!handleRef ? `if (!el) el = document.querySelector(${JSON.stringify(cssSelector)});` : ''}
    if (!el || el.tagName.toLowerCase() !== 'select') return 'NOT_FOUND';
    var val = ${JSON.stringify(valueOrLabel)};
    var opts = el.options;
    for (var i = 0; i < opts.length; i++) {
      if (opts[i].value === val || opts[i].textContent.trim() === val) {
        el.selectedIndex = i;
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return 'OK:' + opts[i].value;
      }
    }
    return 'NOT_FOUND';
  })()`;
}

function buildWaitForScript(selector: string, timeoutMs: number): string {
  return `(() => {
    var sel = ${JSON.stringify(selector)};
    var start = Date.now();
    function check() {
      var el = document.querySelector(sel);
      if (el) return JSON.stringify({ found: true, tag: el.tagName.toLowerCase() });
      if (Date.now() - start >= ${timeoutMs}) return JSON.stringify({ found: false, timeout: true });
      return null;
    }
    var r = check();
    if (r) return r;
    return new Promise(function(resolve) {
      var iv = setInterval(function() {
        var v = check();
        if (v) { clearInterval(iv); resolve(v); }
      }, 100);
      setTimeout(function() { clearInterval(iv); resolve(JSON.stringify({ found: false, timeout: true })); }, ${timeoutMs});
    });
  })()`;
}

const KEY_CODE_MAP: Record<string, { key: string; code: string; vk: number }> = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13 },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  ' ': { key: ' ', code: 'Space', vk: 32 },
};

/* -------------------------------------------------------------------------- */
/*  VeloBrowserManager                                                        */
/* -------------------------------------------------------------------------- */

async function removeUserDataDirWithRetry(userDataDir: string, attempts = 4, delayMs = 250): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
      return;
    } catch {
      if (i === attempts - 1) return;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

interface BrowserWorkerRecord {
  runId: string;
  workerId: string;
  profileMode: BrowserProfileMode;
  rootSession: CdpSessionLike | null;
  pageSessionId: string | null;
  targetId: string | null;
  url: string;
  lastThumbnailAtMs: number;
  thumbnail: { dataUrl: string; capturedAt: string } | null;
  telemetry: BrowserActionTelemetry[];
  screencastSubscribers: Set<(dataUrl: string) => void>;
  screencastRunning: boolean;
  screencastQuality?: 'preview' | 'hd';
  viewport?: { w: number; h: number };
  /** Ego-space task space id (only set when profileMode === 'ego-space') */
  egoTaskSpaceId?: string;
  /** Whether ego-browser was available and the adapter was used. */
  egoSpaceActive?: boolean;
}

interface RunBrowserRoot {
  rootSession: CdpSessionLike;
  processHandle: BrowserProcessHandle | null;
  userDataDir: string | null;
  profileMode: BrowserProfileMode;
  browserWsUrl: string;
}

export class VeloBrowserManager {
  private readonly launcher: BrowserLauncherLike;
  private readonly sessionFactory: (wsUrl: string, role?: string) => CdpSessionLike;
  private readonly egoSpaceAdapter: EgoSpaceAdapterLike;
  private readonly headless: boolean;
  private readonly thumbnailThrottleMs: number;
  private readonly telemetryBufferSize: number;
  private readonly onTelemetry?: (event: BrowserActionTelemetry) => void;

  private readonly workers = new Map<string /*workerId*/, BrowserWorkerRecord>();
  private readonly runRoots = new Map<string /*runId*/, RunBrowserRoot>();
  private readonly runUserDataDirs = new Map<string /*runId*/, string>();
  /** In-flight launch lock per runId — prevents N parallel workers from spawning N separate Chromium processes! */
  private readonly pendingRunLaunches = new Map<
    string,
    Promise<{ browserWsUrl: string; processHandle: BrowserProcessHandle | null; userDataDir: string | null }>
  >();
  /** Worker ids currently injecting VeloVault credentials (viewers must blur). */
  private readonly privacyMaskedWorkerIds = new Set<string>();

  constructor(options: VeloBrowserManagerOptions = {}) {
    this.launcher = options.launcher ?? new NodeBrowserLauncher({ chromeBin: options.chromeBin });
    this.sessionFactory =
      options.sessionFactory ?? ((wsUrl) => new CdpSession(wsUrl));
    this.egoSpaceAdapter = options.egoSpaceAdapter ?? new EgoSpaceAdapter();
    this.headless = options.headless !== false;
    this.thumbnailThrottleMs = options.thumbnailThrottleMs ?? DEFAULT_THUMBNAIL_THROTTLE_MS;
    this.telemetryBufferSize = options.telemetryBufferSize ?? DEFAULT_TELEMETRY_BUFFER;
    this.onTelemetry = options.onTelemetry;
  }

  get workerCount(): number {
    return this.workers.size;
  }

  get isLauncherAvailable(): boolean {
    return this.launcher instanceof NodeBrowserLauncher ? this.launcher.isAvailable : true;
  }

  listWorkerSessions(): BrowserWorkerSessionInfo[] {
    return [...this.workers.values()].map((record) => ({
      runId: record.runId,
      workerId: record.workerId,
      profileMode: record.profileMode,
      url: record.url,
      attachedAt: new Date(record.lastThumbnailAtMs || Date.now()).toISOString(),
    }));
  }

  /** Enable/disable the credential-injection privacy mask for a worker preview. */
  setPrivacyMask(workerId: string, masked: boolean): void {
    if (masked) this.privacyMaskedWorkerIds.add(workerId);
    else this.privacyMaskedWorkerIds.delete(workerId);
  }

  isPrivacyMasked(workerId: string): boolean {
    return this.privacyMaskedWorkerIds.has(workerId);
  }

  /**
   * Attach (or lazily launch) an independent Page Target for a worker.
   * Idempotent: repeated calls with the same workerId reuse the existing session.
   */
  async attachOrLaunchSession(opts: {
    runId: string;
    workerId: string;
    profileMode?: BrowserProfileMode;
    cdpUrl?: string;
  }): Promise<AttachBrowserSessionResult> {
    const runId = String(opts.runId || '').trim();
    const workerId = String(opts.workerId || '').trim();
    if (!runId || !workerId) {
      return { ok: false, error: 'runId and workerId are required' };
    }
    const existing = this.workers.get(workerId);
    if (existing) {
      return {
        ok: true,
        workerId,
        runId,
        profileMode: existing.profileMode,
        url: existing.url,
        reused: true,
      };
    }

    const profileMode: BrowserProfileMode = opts.profileMode || 'isolated';
    let browserWsUrl: string;
    let processHandle: BrowserProcessHandle | null = null;

    // Ego-space mode: reuse logged-in browser sessions via ego-browser task spaces.
    if (profileMode === 'ego-space') {
      if (this.egoSpaceAdapter.isAvailable()) {
        const runShort = sanitizeShortIdForEgo(runId);
        const workerShort = sanitizeShortIdForEgo(workerId);
        const taskSpaceName = `vs-${runShort}-${workerShort}`;
        const tsResult = await this.egoSpaceAdapter.createTaskSpace(taskSpaceName);
        if (!tsResult.ok || !tsResult.taskSpaceId) {
          // Fall back to CDP isolated mode with a status hint
          return this.attachOrLaunchSession({ runId, workerId, profileMode: 'isolated' });
        }
        const record: BrowserWorkerRecord = {
          runId,
          workerId,
          profileMode: 'ego-space',
          rootSession: null,
          pageSessionId: null,
          targetId: null,
          url: 'about:blank',
          lastThumbnailAtMs: 0,
          thumbnail: null,
          telemetry: [],
          screencastSubscribers: new Set(),
          screencastRunning: false,
          egoTaskSpaceId: tsResult.taskSpaceId,
          egoSpaceActive: true,
        };
        this.workers.set(workerId, record);
        return { ok: true, workerId, runId, profileMode: 'ego-space', url: 'about:blank' };
      }
      // ego-browser not installed: smooth fallback to CDP isolated mode
      return this.attachOrLaunchSession({ runId, workerId, profileMode: 'isolated' });
    }

    if (profileMode === 'shared-cdp') {
      const cdpUrl = String(opts.cdpUrl || process.env.VELOSWARM_BROWSER_CDP_URL || '').trim();
      if (!cdpUrl) {
        return {
          ok: false,
          workerId,
          runId,
          error: 'shared-cdp profileMode requires cdpUrl (launch Chrome with --remote-debugging-port first)',
        };
      }
      browserWsUrl = cdpUrl.startsWith('ws://') || cdpUrl.startsWith('wss://')
        ? cdpUrl
        : await fetchJsonFromDevTools(cdpUrl);
    } else {
      if (this.launcher instanceof NodeBrowserLauncher && !this.launcher.isAvailable) {
        return {
          ok: false,
          workerId,
          runId,
          error: 'No local Chromium/Chrome binary available for isolated browser runtime',
        };
      }
      const root = this.runRoots.get(runId);
      if (root) {
        browserWsUrl = root.browserWsUrl;
        if (!browserWsUrl) {
          return { ok: false, workerId, runId, error: 'Existing run browser lost its endpoint' };
        }
      } else {
        // Deduplicate concurrent Chrome launches for the same runId so 6 parallel workers
        // share ONE Chromium browser process instead of spawning & leaking 6 separate browsers!
        let inflight = this.pendingRunLaunches.get(runId);
        let isOwner = false;
        if (!inflight) {
          isOwner = true;
          const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veloswarm-chrome-'));
          this.runUserDataDirs.set(runId, userDataDir);
          inflight = this.launcher
            .launch({ userDataDir, headless: this.headless })
            .then((launched) => ({
              browserWsUrl: launched.wsUrl,
              processHandle: launched.processHandle,
              userDataDir,
            }));
          this.pendingRunLaunches.set(runId, inflight);
        }
        try {
          const launched = await inflight;
          browserWsUrl = launched.browserWsUrl;
          if (isOwner) {
            processHandle = launched.processHandle;
          }
        } catch (err) {
          if (isOwner) {
            this.pendingRunLaunches.delete(runId);
            const staleDir = this.runUserDataDirs.get(runId);
            if (staleDir) {
              this.runUserDataDirs.delete(runId);
              try { fs.rmSync(staleDir, { recursive: true, force: true }); } catch { /* ignore */ }
            }
          }
          return { ok: false, workerId, runId, error: (err as Error).message };
        } finally {
          if (isOwner) {
            this.pendingRunLaunches.delete(runId);
          }
        }
      }
    }

    let rootSession: CdpSessionLike | null = null;
    try {
      rootSession = this.sessionFactory(browserWsUrl, 'browser');
      await rootSession.open?.();
    } catch (err) {
      if (processHandle) processHandle.kill();
      return { ok: false, workerId, runId, error: (err as Error).message };
    }

    let targetId: string | null = null;
    let pageSessionId: string | null = null;
    try {
      const created = (await rootSession.send('Target.createTarget', { url: 'about:blank' })) as {
        targetId?: string;
      };
      targetId = created?.targetId || null;
      if (!targetId) {
        throw new Error('Failed to allocate a page target via CDP Target.createTarget');
      }
      // Flattened session: all page commands ride on the browser socket with sessionId
      const attached = (await rootSession.send('Target.attachToTarget', {
        targetId,
        flatten: true,
      })) as { sessionId?: string };
      pageSessionId = attached?.sessionId || null;
      if (!pageSessionId) {
        throw new Error('Target.attachToTarget did not return a flattened sessionId');
      }
      await rootSession.send('Page.enable', {}, pageSessionId);
      await rootSession.send('Runtime.enable', {}, pageSessionId);
      // Resize the real headless window via Browser.setWindowBounds (never Emulation.setDeviceMetricsOverride,
      // which creates a compositor origin mismatch / white offset during Page.startScreencast scrolling).
      try {
        const winInfo = (await rootSession.send('Browser.getWindowForTarget', { targetId })) as {
          windowId?: number;
        };
        if (typeof winInfo?.windowId === 'number') {
          await rootSession.send('Browser.setWindowBounds', {
            windowId: winInfo.windowId,
            bounds: {
              width: DEFAULT_BROWSER_VIEWPORT.w,
              height: DEFAULT_BROWSER_VIEWPORT.h,
              windowState: 'normal',
            },
          });
        }
      } catch {
        // non-fatal: --window-size=1280,800 already sets the launch size
      }
      rootSession.onEvent((method, params, sessionId) => {
        if (sessionId !== pageSessionId) return;
        this.handlePageEvent(workerId, method, params);
      });
    } catch (err) {
      await rootSession.close().catch(() => undefined);
      if (processHandle) processHandle.kill();
      return { ok: false, workerId, runId, error: (err as Error).message };
    }

    const record: BrowserWorkerRecord = {
      runId,
      workerId,
      profileMode,
      rootSession: rootSession as CdpSessionLike,
      pageSessionId,
      targetId,
      url: 'about:blank',
      lastThumbnailAtMs: 0,
      thumbnail: null,
      telemetry: [],
      screencastSubscribers: new Set(),
      screencastRunning: false,
      viewport: { w: DEFAULT_BROWSER_VIEWPORT.w, h: DEFAULT_BROWSER_VIEWPORT.h },
    };
    this.workers.set(workerId, record);

    if (!this.runRoots.has(runId)) {
      this.runRoots.set(runId, {
        rootSession,
        processHandle,
        userDataDir: profileMode === 'isolated' ? this.runUserDataDirs.get(runId) || null : null,
        profileMode,
        browserWsUrl,
      });
    }

    return { ok: true, workerId, runId, profileMode, url: 'about:blank' };
  }

  private handlePageEvent(workerId: string, method: string, params: Record<string, unknown>): void {
    if (method !== 'Page.screencastFrame') return;
    const record = this.workers.get(workerId);
    if (!record || !record.screencastRunning || !record.rootSession) return;
    const data = String(params.data || '');
    if (!data) return;
    const dataUrl = `data:image/jpeg;base64,${data}`;
    for (const subscriber of Array.from(record.screencastSubscribers)) {
      try {
        subscriber(dataUrl);
      } catch {
        // subscriber errors must not break the stream
      }
    }
    const ackSessionId = params.sessionId;
    if (typeof ackSessionId === 'number' || typeof ackSessionId === 'string') {
      record.rootSession
        .send('Page.screencastFrameAck', { sessionId: ackSessionId }, record.pageSessionId || undefined)
        .catch(() => undefined);
    }
  }

  private requireWorker(workerId: string): BrowserWorkerRecord {
    const record = this.workers.get(workerId);
    if (!record) {
      throw new Error(`No browser session attached for workerId: ${workerId}`);
    }
    return record;
  }

  private async evaluateJson(record: BrowserWorkerRecord, expression: string): Promise<unknown> {
    if (record.rootSession) {
      const res = (await record.rootSession.send('Runtime.evaluate', {
        expression,
        returnByValue: true,
      }, record.pageSessionId || undefined)) as {
        result?: { value?: unknown; result?: { value?: unknown } };
      };
      // Real Chromium: result.value (RemoteObject). Mock harnesses may nest one level deeper.
      return res?.result?.value ?? res?.result?.result?.value;
    }
    // Ego-space mode: delegate to the ego-browser adapter
    if (record.egoTaskSpaceId) {
      const res = await this.egoSpaceAdapter.executeScript(record.egoTaskSpaceId, expression);
      if (!res.ok) return undefined;
      try { return JSON.parse(res.result || 'null'); } catch { return res.result; }
    }
    return undefined;
  }

  private recordTelemetry(
    record: BrowserWorkerRecord,
    action: BrowserActionTelemetry['action'],
    targetLabel: string,
    x: number | null,
    y: number | null,
    originator: 'agent' | 'human' = 'agent'
  ): void {
    const event: BrowserActionTelemetry = {
      workerId: record.workerId,
      surface: 'browser',
      action,
      targetLabel,
      x,
      y,
      url: record.url,
      timestamp: new Date().toISOString(),
      originator,
    };
    record.telemetry.push(event);
    if (record.telemetry.length > this.telemetryBufferSize) {
      record.telemetry.splice(0, record.telemetry.length - this.telemetryBufferSize);
    }
    try {
      this.onTelemetry?.(event);
    } catch {
      // telemetry hook failures are non-fatal
    }
  }

  async browserNavigate(workerId: string, url: string): Promise<Record<string, unknown>> {
    const record = this.requireWorker(workerId);
    const cleanUrl = String(url || '').trim();
    if (!cleanUrl) return { ok: false, error: 'Missing url' };
    try {
      if (record.rootSession) {
        await record.rootSession.send('Page.navigate', { url: cleanUrl }, record.pageSessionId || undefined);
      } else if (record.egoTaskSpaceId) {
        if (this.egoSpaceAdapter.navigate) {
          const navRes = await this.egoSpaceAdapter.navigate(record.egoTaskSpaceId, cleanUrl);
          if (!navRes.ok) return { ok: false, error: navRes.error || 'ego-space navigate failed' };
        } else {
          await this.egoSpaceAdapter.executeScript(record.egoTaskSpaceId, `location.href = ${JSON.stringify(cleanUrl)}`);
        }
      }
      record.url = cleanUrl;
      this.recordTelemetry(record, 'navigate', cleanUrl, null, null);
      return { ok: true, url: cleanUrl };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async browserSnapshot(workerId: string): Promise<Record<string, unknown>> {
    const record = this.requireWorker(workerId);
    try {
      const parsed = await this.evaluateJson(record, buildSnapshotScript());
      let snapshot: { url?: string; title?: string; elements?: Array<Record<string, unknown>>; truncated?: boolean };
      if (typeof parsed === 'string') {
        snapshot = JSON.parse(parsed) as typeof snapshot;
      } else if (parsed && typeof parsed === 'object') {
        snapshot = parsed as typeof snapshot;
      } else {
        return { ok: true, url: record.url, title: '', elements: [] };
      }
      record.url = snapshot.url || record.url;
      return {
        ok: true,
        url: snapshot.url || record.url,
        title: snapshot.title || '',
        elements: snapshot.elements || [],
        ...(snapshot.truncated ? { truncated: true } : {}),
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /**
   * Orca-inspired Design Mode element grab at viewport coordinates (x, y).
   * Pierces open Shadow DOM, builds a stable non-hashed CSS selector, collects key
   * computed styles + React/Vue component name, strips sensitive URL query params,
   * and redacts token-like text before returning to the UI.
   */
  async inspectElementAt(
    workerId: string,
    x: number,
    y: number
  ): Promise<{
    ok: boolean;
    element?: {
      selector: string;
      domPath: string;
      tag: string;
      text: string;
      componentName?: string;
      url: string;
      rect: { x: number; y: number; width: number; height: number };
      styles: Record<string, string>;
    };
    error?: string;
  }> {
    const record = this.requireWorker(workerId);
    const px = Math.max(0, Math.round(Number(x) || 0));
    const py = Math.max(0, Math.round(Number(y) || 0));
    const script = `(() => {
      function deepElementAt(root, cx, cy) {
        let el = root && typeof root.elementFromPoint === 'function' ? root.elementFromPoint(cx, cy) : null;
        let guard = 0;
        while (el && el.shadowRoot && guard < 6) {
          const inner = el.shadowRoot.elementFromPoint(cx, cy);
          if (!inner || inner === el) break;
          el = inner;
          guard++;
        }
        return el;
      }
      const el = deepElementAt(document, ${px}, ${py});
      if (!el) return JSON.stringify(null);
      const isHashed = (s) => /^[a-z0-9_-]*[0-9]{4,}[a-z0-9_-]*$/i.test(s) || /^css-[a-z0-9]+$/i.test(s) || /^sc-[a-z0-9]+$/i.test(s);
      function buildSelector(node) {
        const tag = (node.tagName || 'div').toLowerCase();
        if (node.id && !isHashed(node.id)) return '#' + CSS.escape(node.id);
        const testId = node.getAttribute && (node.getAttribute('data-testid') || node.getAttribute('data-test-id'));
        if (testId) return tag + '[data-testid="' + String(testId).replace(/"/g, '\\\\"') + '"]';
        const aria = node.getAttribute && node.getAttribute('aria-label');
        if (aria && aria.length <= 48) return tag + '[aria-label="' + String(aria).replace(/"/g, '\\\\"') + '"]';
        const classes = Array.from(node.classList || []).filter((c) => c && c.length <= 40 && !isHashed(c)).slice(0, 2);
        let seg = tag + (classes.length ? '.' + classes.map((c) => CSS.escape(c)).join('.') : '');
        const parent = node.parentElement;
        if (parent) {
          const siblings = Array.from(parent.children).filter((s) => s.tagName === node.tagName);
          if (siblings.length > 1) {
            seg += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')';
          }
        }
        return seg;
      }
      const pathParts = [];
      let cur = el;
      for (let d = 0; cur && cur.nodeType === 1 && d < 4; d++) {
        pathParts.unshift(buildSelector(cur));
        cur = cur.parentElement;
      }
      const selector = pathParts[pathParts.length - 1] || (el.tagName || 'div').toLowerCase();
      const cs = window.getComputedStyle(el);
      const r = el.getBoundingClientRect();
      let componentName = '';
      try {
        const keys = Object.keys(el);
        const fiberKey = keys.find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
        if (fiberKey && el[fiberKey]) {
          let f = el[fiberKey];
          for (let step = 0; f && step < 8; step++) {
            const name = f.type && (f.type.displayName || f.type.name);
            if (name && typeof name === 'string' && /^[A-Z]/.test(name)) { componentName = name; break; }
            f = f.return;
          }
        }
        if (!componentName && el.__vueParentComponent && el.__vueParentComponent.type) {
          componentName = el.__vueParentComponent.type.name || el.__vueParentComponent.type.__name || '';
        }
      } catch {}
      const rawText = String(el.innerText || el.textContent || el.getAttribute?.('placeholder') || el.getAttribute?.('alt') || '').replace(/\\s+/g, ' ').trim().slice(0, 140);
      return JSON.stringify({
        selector,
        domPath: pathParts.join(' > '),
        tag: (el.tagName || 'div').toLowerCase(),
        text: rawText,
        componentName: componentName || undefined,
        url: String(window.location.href || ''),
        rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
        styles: {
          display: cs.display,
          position: cs.position,
          fontSize: cs.fontSize,
          fontWeight: cs.fontWeight,
          color: cs.color,
          backgroundColor: cs.backgroundColor,
          padding: cs.padding,
          margin: cs.margin,
          borderRadius: cs.borderRadius,
          gap: cs.gap,
        },
      });
    })()`;
    try {
      const raw = await this.evaluateJson(record, script);
      if (!raw || raw === 'null') {
        return { ok: false, error: '当前坐标未命中可检查的 DOM 元素' };
      }
      const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as {
        selector?: string;
        domPath?: string;
        tag?: string;
        text?: string;
        componentName?: string;
        url?: string;
        rect?: { x: number; y: number; width: number; height: number };
        styles?: Record<string, string>;
      } | null;
      if (!parsed || !parsed.selector) {
        return { ok: false, error: '无法解析目标元素信息' };
      }
      // Boundary hardening: strip query/hash tokens from URL and redact key-like strings
      let cleanUrl = String(parsed.url || record.url || '');
      try {
        const u = new URL(cleanUrl);
        cleanUrl = `${u.origin}${u.pathname}`;
      } catch {
        cleanUrl = cleanUrl.split(/[?#]/)[0] || '';
      }
      const safeText = String(parsed.text || '')
        .replace(/(?:sk-[a-zA-Z0-9_-]{12,}|Bearer\s+[a-zA-Z0-9._-]{12,}|ghp_[a-zA-Z0-9]{16,})/gi, '[REDACTED]')
        .slice(0, 140);
      return {
        ok: true,
        element: {
          selector: String(parsed.selector).slice(0, 180),
          domPath: String(parsed.domPath || parsed.selector).slice(0, 320),
          tag: String(parsed.tag || 'div').slice(0, 32),
          text: safeText,
          componentName: parsed.componentName ? String(parsed.componentName).slice(0, 64) : undefined,
          url: cleanUrl.slice(0, 260),
          rect: {
            x: Math.round(Number(parsed.rect?.x) || px),
            y: Math.round(Number(parsed.rect?.y) || py),
            width: Math.max(0, Math.round(Number(parsed.rect?.width) || 0)),
            height: Math.max(0, Math.round(Number(parsed.rect?.height) || 0)),
          },
          styles: parsed.styles && typeof parsed.styles === 'object' ? parsed.styles : {},
        },
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async browserClick(workerId: string, target: string): Promise<Record<string, unknown>> {
    const record = this.requireWorker(workerId);
    const cleanTarget = String(target || '').trim();
    if (!cleanTarget) return { ok: false, error: 'Missing target (element ref like e3 or CSS selector)' };
    try {
      const raw = await this.evaluateJson(record, buildElementRectScript(cleanTarget));
      if (!raw) return { ok: false, error: `Element not found: ${cleanTarget}` };
      const box = JSON.parse(String(raw)) as {
        x: number;
        y: number;
        label?: string;
      };
      if (record.rootSession) {
        await record.rootSession.send('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: box.x,
          y: box.y,
          button: 'left',
          clickCount: 1,
        }, record.pageSessionId || undefined);
        await record.rootSession.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: box.x,
          y: box.y,
          button: 'left',
          clickCount: 1,
        }, record.pageSessionId || undefined);
      } else if (record.egoTaskSpaceId && this.egoSpaceAdapter.mouseClick) {
        const clickRes = await this.egoSpaceAdapter.mouseClick(record.egoTaskSpaceId, box.x, box.y, box.label || cleanTarget);
        if (!clickRes.ok) return { ok: false, error: clickRes.error || 'ego-space click failed' };
      }
      this.recordTelemetry(record, 'click', box.label || cleanTarget, box.x, box.y);
      return { ok: true, x: box.x, y: box.y, target: cleanTarget };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async browserType(
    workerId: string,
    target: string,
    text: string
  ): Promise<Record<string, unknown>> {
    const record = this.requireWorker(workerId);
    const cleanTarget = String(target || '').trim();
    const cleanText = String(text ?? '');
    if (!cleanTarget) return { ok: false, error: 'Missing target' };
    try {
      const raw = await this.evaluateJson(record, buildElementRectScript(cleanTarget));
      let label = cleanTarget;
      let x: number | null = null;
      let y: number | null = null;
      if (raw) {
        const box = JSON.parse(String(raw)) as { x: number; y: number; label?: string };
        label = box.label || cleanTarget;
        x = box.x;
        y = box.y;
      }
      const outcome = String(await this.evaluateJson(record, buildTypeScript(cleanTarget, cleanText)));
      if (outcome === 'NOT_FOUND') {
        return { ok: false, error: `Element not found: ${cleanTarget}` };
      }
      this.recordTelemetry(record, 'type', label, x, y);
      return { ok: true, typed: cleanText.length, target: cleanTarget };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async browserPress(workerId: string, key: string): Promise<Record<string, unknown>> {
    const record = this.requireWorker(workerId);
    const cleanKey = String(key || '').trim();
    if (!cleanKey) return { ok: false, error: 'Missing key' };
    const mapping = KEY_CODE_MAP[cleanKey] || { key: cleanKey, code: cleanKey, vk: 0 };
    try {
      if (record.rootSession) {
        await record.rootSession.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: mapping.key,
          code: mapping.code,
          windowsVirtualKeyCode: mapping.vk,
          nativeVirtualKeyCode: mapping.vk,
        }, record.pageSessionId || undefined);
        await record.rootSession.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: mapping.key,
          code: mapping.code,
          windowsVirtualKeyCode: mapping.vk,
          nativeVirtualKeyCode: mapping.vk,
        }, record.pageSessionId || undefined);
      } else if (record.egoTaskSpaceId && this.egoSpaceAdapter.pressKey) {
        const keyRes = await this.egoSpaceAdapter.pressKey(record.egoTaskSpaceId, mapping.key);
        if (!keyRes.ok) return { ok: false, error: keyRes.error || 'ego-space press failed' };
      }
      return { ok: true, key: cleanKey };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /**
   * Wait for a CSS selector to appear in the DOM (or for the page to reach
   * a given load state). Uses a polling loop via Runtime.evaluate so it works
   * for both CDP and ego-space modes.
   */
  async browserWaitFor(
    workerId: string,
    selector: string,
    timeoutMs = 10000
  ): Promise<Record<string, unknown>> {
    const record = this.requireWorker(workerId);
    const cleanSelector = String(selector || '').trim();
    if (!cleanSelector) return { ok: false, error: 'Missing selector' };
    try {
      const raw = await this.evaluateJson(record, buildWaitForScript(cleanSelector, timeoutMs));
      if (typeof raw === 'string') {
        const parsed = JSON.parse(raw) as { found: boolean; timeout?: boolean; tag?: string };
        if (parsed.found) return { ok: true, found: true, tag: parsed.tag };
        return { ok: false, error: `Timeout waiting for selector: ${cleanSelector}`, timeout: true };
      }
      return { ok: false, error: 'Wait returned no result' };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /**
   * Select an option in a <select> element by value or visible label text.
   * Supports @eN handles and CSS selectors.
   */
  async browserSelectOption(
    workerId: string,
    target: string,
    valueOrLabel: string
  ): Promise<Record<string, unknown>> {
    const record = this.requireWorker(workerId);
    const cleanTarget = String(target || '').trim();
    const cleanVal = String(valueOrLabel ?? '');
    if (!cleanTarget || !cleanVal) return { ok: false, error: 'Missing target or value' };
    try {
      const raw = String(await this.evaluateJson(record, buildSelectOptionScript(cleanTarget, cleanVal)));
      if (raw.startsWith('OK:')) {
        this.recordTelemetry(record, 'click', cleanTarget, null, null);
        return { ok: true, value: raw.slice(3), target: cleanTarget };
      }
      return { ok: false, error: `Element not found or not a select: ${cleanTarget}` };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /**
   * Handle a JavaScript dialog (alert/confirm/prompt). Uses the Page domain
   * dialog event to auto-accept or dismiss. For CDP mode, registers a
   * one-shot dialog handler; for ego-space mode, injects a script that
   * overrides window.alert/confirm/prompt.
   */
  async browserHandleDialog(
    workerId: string,
    accept: boolean,
    promptText?: string
  ): Promise<Record<string, unknown>> {
    const record = this.requireWorker(workerId);
    try {
      if (record.rootSession) {
        // Enable Page domain and set up a one-shot dialog handler
        await record.rootSession.send('Page.enable', {}, record.pageSessionId || undefined);
        const handler = async (method: string, params: Record<string, unknown>) => {
          if (method !== 'Page.javascriptDialogOpening') return;
          const p = params as { type?: string; message?: string };
          try {
            await record.rootSession!.send('Page.handleJavaScriptDialog', {
              accept,
              promptText: accept ? String(promptText || '') : undefined,
            }, record.pageSessionId || undefined);
          } catch { /* ignore */ }
        };
        const unsub = record.rootSession.onEvent(handler);
        // Auto-dismiss after 2s if no dialog appears
        setTimeout(() => { unsub(); }, 2000);
        return { ok: true, accept, type: 'auto' };
      }
      // Ego-space: inject an override script
      const script = `(() => {
        window.alert = function() {};
        window.confirm = function() { return ${accept}; };
        window.prompt = function(msg, def) { return ${accept ? JSON.stringify(String(promptText || '')) : 'null'}; };
        return 'DIALOG_OVERRIDE_SET';
      })()`;
      const res = await this.egoSpaceAdapter.executeScript(record.egoTaskSpaceId!, script);
      return res.ok ? { ok: true, accept } : { ok: false, error: res.error };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /**
   * Execute a batch of atomic browser actions in rapid succession.
   * Supports navigate / wait_selector / wait_load / click / type / press /
   * select_option / accept_dialog / snapshot steps. Stops on first error.
   * Returns per-step results and a final compact snapshot.
   */
  async browserBatchActions(
    workerId: string,
    steps: Array<Record<string, unknown>>,
    stepDelayMs = 80
  ): Promise<Record<string, unknown>> {
    const record = this.requireWorker(workerId);
    const results: Array<Record<string, unknown>> = [];
    const validActions = new Set([
      'navigate', 'wait_selector', 'wait_load', 'click', 'type',
      'press', 'select_option', 'accept_dialog', 'snapshot',
    ]);

    for (let i = 0; i < Math.min(steps.length, 20); i++) {
      const step = steps[i];
      if (!step || typeof step !== 'object') {
        results.push({ step: i, ok: false, error: 'Invalid step' });
        break;
      }
      const action = String(step.action || '');
      if (!validActions.has(action)) {
        results.push({ step: i, ok: false, error: `Unknown action: ${action}` });
        break;
      }
      try {
        let output: Record<string, unknown>;
        switch (action) {
          case 'navigate': {
            const url = String(step.url || '');
            output = await this.browserNavigate(workerId, url);
            break;
          }
          case 'wait_selector': {
            const sel = String(step.selector || '');
            const timeout = Number(step.timeoutMs) || 10000;
            output = await this.browserWaitFor(workerId, sel, timeout);
            break;
          }
          case 'wait_load': {
            // Wait for page load by polling document.readyState
            const raw = String(await this.evaluateJson(record, 'JSON.stringify({ready: document.readyState})'));
            const parsed = JSON.parse(raw || '{}') as { ready?: string };
            output = { ok: parsed.ready === 'complete', readyState: parsed.ready || 'unknown' };
            break;
          }
          case 'click': {
            output = await this.browserClick(workerId, String(step.target || ''));
            break;
          }
          case 'type': {
            output = await this.browserType(workerId, String(step.target || ''), String(step.text || ''));
            break;
          }
          case 'press': {
            output = await this.browserPress(workerId, String(step.key || ''));
            break;
          }
          case 'select_option': {
            output = await this.browserSelectOption(workerId, String(step.target || ''), String(step.value || step.label || ''));
            break;
          }
          case 'accept_dialog': {
            output = await this.browserHandleDialog(workerId, true, step.promptText ? String(step.promptText) : undefined);
            break;
          }
          case 'snapshot': {
            output = await this.browserSnapshot(workerId);
            break;
          }
          default:
            output = { ok: false, error: `Unsupported action: ${action}` };
        }
        results.push({ step: i, action, ...output });
        if (!output.ok) break;
      } catch (err) {
        results.push({ step: i, action, ok: false, error: (err as Error).message });
        break;
      }
      if (stepDelayMs > 0 && i < steps.length - 1) {
        await new Promise((r) => setTimeout(r, stepDelayMs));
      }
    }

    // Final compact snapshot
    const finalSnap = await this.browserSnapshot(workerId);
    return {
      ok: results.length > 0 && results.every((r) => r.ok !== false),
      steps: results,
      snapshot: finalSnap.ok
        ? {
            url: (finalSnap as Record<string, unknown>).url,
            title: (finalSnap as Record<string, unknown>).title,
            elementCount: ((finalSnap as Record<string, unknown>).elements as unknown[])?.length || 0,
          }
        : null,
    };
  }

  /**
   * Native ego-space human takeover handoff: delegates control to the human user
   * via `ego-browser`'s `task.handOff()`. Returns a clear degradation message if
   * `ego-browser` is missing or does not support handOff.
   */
  async handOffEgoSpace(workerId: string): Promise<{ ok: boolean; mode: 'ego-space' | 'cdp' | 'none'; degraded?: boolean; error?: string }> {
    const record = this.workers.get(workerId);
    if (!record) return { ok: false, mode: 'none', error: 'Worker 尚未启动浏览器会话' };
    if (record.profileMode !== 'ego-space' || !record.egoTaskSpaceId) {
      return { ok: true, mode: record.rootSession ? 'cdp' : 'none' };
    }
    if (!this.egoSpaceAdapter.isAvailable() || typeof this.egoSpaceAdapter.handOff !== 'function') {
      return {
        ok: false,
        mode: 'ego-space',
        degraded: true,
        error: '当前环境未安装或不支持 ego-browser 原生 handOff() 接管；请升级 ego-browser 或切回内置隔离浏览器模式。',
      };
    }
    const res = await this.egoSpaceAdapter.handOff(record.egoTaskSpaceId);
    if (res.ok) {
      this.recordTelemetry(record, 'handoff', '已切换至 ego-browser 原生人类接管', null, null, 'human');
      return { ok: true, mode: 'ego-space' };
    }
    return {
      ok: false,
      mode: 'ego-space',
      degraded: true,
      error: res.error || 'ego-browser 原生 handOff() 失败，请直接在 Ego Lite 窗口操作后继续',
    };
  }

  /**
   * Reclaim ego-space TaskSpace control after human takeover completes.
   */
  async waitForEgoSpaceControl(
    workerId: string,
    timeoutMs = 15_000
  ): Promise<{ ok: boolean; mode: 'ego-space' | 'cdp' | 'none'; degraded?: boolean; error?: string }> {
    const record = this.workers.get(workerId);
    if (!record) return { ok: false, mode: 'none', error: 'Worker 尚未启动浏览器会话' };
    if (record.profileMode !== 'ego-space' || !record.egoTaskSpaceId) {
      return { ok: true, mode: record.rootSession ? 'cdp' : 'none' };
    }
    if (!this.egoSpaceAdapter.isAvailable() || typeof this.egoSpaceAdapter.waitForControl !== 'function') {
      return {
        ok: false,
        mode: 'ego-space',
        degraded: true,
        error: '当前环境不支持 ego-browser 原生 waitForControl()，请确认已在浏览器完成操作。',
      };
    }
    const res = await this.egoSpaceAdapter.waitForControl(record.egoTaskSpaceId, timeoutMs);
    if (res.ok) {
      this.recordTelemetry(record, 'reclaim', '已从人类接管收回 ego-browser 控制权', null, null, 'agent');
      return { ok: true, mode: 'ego-space' };
    }
    return {
      ok: false,
      mode: 'ego-space',
      degraded: true,
      error: res.error || '等待 ego-browser 控制权交回超时',
    };
  }

  /**
   * Human takeover channel: dispatch raw pointer/keyboard events at exact
   * viewport coordinates (no element resolution) so a viewer can operate the
   * worker's page directly. Telemetry records originator='human'.
   */
  async browserHumanPointer(
    workerId: string,
    x: number,
    y: number,
    event: 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseDoubleClicked'
  ): Promise<Record<string, unknown>> {
    const record = this.requireWorker(workerId);
    const px = Number.isFinite(x) ? x : 0;
    const py = Number.isFinite(y) ? y : 0;
    if (!record.rootSession) {
      if (record.egoTaskSpaceId) {
        if (event === 'mouseMoved' || event === 'mouseReleased') {
          return { ok: true, x: px, y: py, event, mode: 'ego-space' };
        }
        if (!this.egoSpaceAdapter.isAvailable() || typeof this.egoSpaceAdapter.mouseClick !== 'function') {
          return {
            ok: false,
            degraded: true,
            error: 'ego-browser 未安装或当前版本不支持画布点击接管，请切换内置隔离浏览器或直接在 Ego Lite 窗口操作',
          };
        }
        const clickRes = await this.egoSpaceAdapter.mouseClick(record.egoTaskSpaceId, px, py, '人类接管点击');
        if (!clickRes.ok) {
          return { ok: false, error: clickRes.error || 'ego-space 人类接管点击失败' };
        }
        this.recordTelemetry(record, 'click', 'ego-space 人类接管点击', px, py, 'human');
        return { ok: true, x: px, y: py, event, mode: 'ego-space' };
      }
      return { ok: false, error: '当前浏览器会话尚未就绪，无法转发点击事件' };
    }
    try {
      await record.rootSession.send('Input.dispatchMouseEvent', {
        type: event,
        x: px,
        y: py,
        button: 'left',
        clickCount: event === 'mouseDoubleClicked' ? 2 : 1,
      }, record.pageSessionId || undefined);
      if (event === 'mousePressed' || event === 'mouseDoubleClicked') {
        await record.rootSession.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: px,
          y: py,
          button: 'left',
          clickCount: event === 'mouseDoubleClicked' ? 2 : 1,
        }, record.pageSessionId || undefined);
        this.recordTelemetry(record, 'click', '人类接管点击', px, py, 'human');
      }
      return { ok: true, x: px, y: py, event };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async browserHumanKey(workerId: string, key: string): Promise<Record<string, unknown>> {
    const record = this.requireWorker(workerId);
    const cleanKey = String(key || '').trim();
    if (!cleanKey) return { ok: false, error: 'Missing key' };
    if (!record.rootSession) {
      if (record.egoTaskSpaceId) {
        if (!this.egoSpaceAdapter.isAvailable() || typeof this.egoSpaceAdapter.pressKey !== 'function') {
          return {
            ok: false,
            degraded: true,
            error: 'ego-browser 未安装或当前版本不支持按键接管，请直接在 Ego Lite 窗口操作或切换内置隔离浏览器',
          };
        }
        const keyRes = await this.egoSpaceAdapter.pressKey(record.egoTaskSpaceId, cleanKey);
        if (!keyRes.ok) {
          return { ok: false, error: keyRes.error || 'ego-space 人类接管按键失败' };
        }
        this.recordTelemetry(record, 'press', `ego-space 人类接管按键: ${cleanKey}`, null, null, 'human');
        return { ok: true, key: cleanKey, mode: 'ego-space' };
      }
      return { ok: false, error: '当前浏览器会话尚未就绪，无法转发按键事件' };
    }
    const mapping = KEY_CODE_MAP[cleanKey] || { key: cleanKey, code: cleanKey, vk: 0 };
    try {
      await record.rootSession.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: mapping.key,
        code: mapping.code,
        text: cleanKey.length === 1 ? cleanKey : undefined,
        unmodifiedText: cleanKey.length === 1 ? cleanKey : undefined,
        windowsVirtualKeyCode: mapping.vk,
        nativeVirtualKeyCode: mapping.vk,
      }, record.pageSessionId || undefined);
      await record.rootSession.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: mapping.key,
        code: mapping.code,
        windowsVirtualKeyCode: mapping.vk,
        nativeVirtualKeyCode: mapping.vk,
      }, record.pageSessionId || undefined);
      this.recordTelemetry(record, 'press', `人类接管按键: ${cleanKey}`, null, null, 'human');
      return { ok: true, key: cleanKey };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async browserHumanWheel(
    workerId: string,
    x: number,
    y: number,
    deltaX: number,
    deltaY: number
  ): Promise<Record<string, unknown>> {
    const record = this.requireWorker(workerId);
    const px = Number.isFinite(x) ? Math.round(x) : 0;
    const py = Number.isFinite(y) ? Math.round(y) : 0;
    const dx = Number.isFinite(deltaX) ? Math.round(deltaX) : 0;
    const dy = Number.isFinite(deltaY) ? Math.round(deltaY) : 0;
    const scrollExpr = `(() => {
        const px = ${px}, py = ${py}, dx = ${dx}, dy = ${dy};
        const hit = document.elementFromPoint(px, py);
        let cur = hit;
        while (cur && cur !== document.body && cur !== document.documentElement) {
          const st = window.getComputedStyle(cur);
          const canY = dy !== 0 && (st.overflowY === 'auto' || st.overflowY === 'scroll') && cur.scrollHeight > cur.clientHeight + 2;
          const canX = dx !== 0 && (st.overflowX === 'auto' || st.overflowX === 'scroll') && cur.scrollWidth > cur.clientWidth + 2;
          if (canY || canX) {
            const prevTop = cur.scrollTop;
            const prevLeft = cur.scrollLeft;
            cur.scrollTop = Math.max(0, Math.min(cur.scrollHeight - cur.clientHeight, prevTop + dy));
            cur.scrollLeft = Math.max(0, Math.min(cur.scrollWidth - cur.clientWidth, prevLeft + dx));
            if (cur.scrollTop !== prevTop || cur.scrollLeft !== prevLeft) {
              return { target: 'element', top: cur.scrollTop, left: cur.scrollLeft };
            }
          }
          cur = cur.parentElement;
        }
        const doc = document.scrollingElement || document.documentElement || document.body;
        const maxTop = Math.max(0, (doc?.scrollHeight || 0) - window.innerHeight);
        const maxLeft = Math.max(0, (doc?.scrollWidth || 0) - window.innerWidth);
        const nextTop = Math.max(0, Math.min(maxTop, window.scrollY + dy));
        const nextLeft = Math.max(0, Math.min(maxLeft, window.scrollX + dx));
        window.scrollTo({ left: nextLeft, top: nextTop, behavior: 'instant' });
        return { target: 'window', top: window.scrollY, left: window.scrollX };
      })()`;
    if (!record.rootSession) {
      if (record.egoTaskSpaceId) {
        if (!this.egoSpaceAdapter.isAvailable()) {
          return {
            ok: false,
            degraded: true,
            error: 'ego-browser 未就绪，无法转发滚轮事件，请切换内置隔离浏览器或直接在 Ego Lite 窗口滚动',
          };
        }
        const res = await this.egoSpaceAdapter.executeScript(record.egoTaskSpaceId, scrollExpr);
        return res.ok
          ? { ok: true, x: px, y: py, deltaX: dx, deltaY: dy, mode: 'ego-space' }
          : { ok: false, error: res.error || 'ego-space 滚轮滚动失败' };
      }
      return { ok: false, error: '当前浏览器会话尚未就绪，无法转发滚轮事件' };
    }
    try {
      await this.evaluateJson(record, scrollExpr);
      return { ok: true, x: px, y: py, deltaX: dx, deltaY: dy };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async browserScreenshot(workerId: string): Promise<Record<string, unknown>> {
    const record = this.requireWorker(workerId);
    try {
      if (record.rootSession) {
        const res = (await record.rootSession.send('Page.captureScreenshot', {
          format: 'png',
        }, record.pageSessionId || undefined)) as { data?: string };
        const dataUrl = `data:image/png;base64,${String(res?.data || '')}`;
        return { ok: Boolean(res?.data), dataUrl, sizeBytes: Math.floor((res?.data || '').length * 0.75) };
      }
      if (record.egoTaskSpaceId) {
        const res = await this.egoSpaceAdapter.screenshot(record.egoTaskSpaceId);
        if (res.ok && res.dataUrl) {
          return { ok: true, dataUrl: res.dataUrl, sizeBytes: Math.floor((res.dataUrl.length - 22) * 0.75) };
        }
        return { ok: false, error: res.error };
      }
      return { ok: false, error: 'No browser session available' };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /**
   * Low-res JPEG thumbnail (<= 320px wide) with >= 1500ms internal throttle.
   * Always returns the most recent cached frame. `force` bypasses the throttle
   * for one-shot fresh captures (e.g. right after a human takeover input).
   */
  async captureThumbnail(workerId: string, force = false): Promise<BrowserWorkerPreviewState> {
    const record = this.workers.get(workerId);
    if (!record) {
      return { workerId, runId: null, exists: false, thumbnail: null, telemetry: [] };
    }
    const nowMs = Date.now();
    if (!force && nowMs - record.lastThumbnailAtMs < this.thumbnailThrottleMs) {
      return this.buildPreviewState(record);
    }
    record.lastThumbnailAtMs = nowMs;
    try {
      const viewport = (await this.evaluateJson(record, 'JSON.stringify({w: Math.max(1, window.innerWidth), h: Math.max(1, window.innerHeight)})')) as string;
      const dims = JSON.parse(viewport || '{"w":800,"h":600}') as { w: number; h: number };
      record.viewport = { w: Math.round(dims.w), h: Math.round(dims.h) };
      const scale = Math.min(1, THUMBNAIL_MAX_WIDTH / Math.max(1, dims.w));
      const clip = {
        x: 0,
        y: 0,
        width: dims.w,
        height: dims.h,
        scale,
      };
      try {
        if (record.rootSession) {
          const res = (await record.rootSession.send('Page.captureScreenshot', {
            format: 'jpeg',
            quality: 80,
            clip,
          }, record.pageSessionId || undefined)) as { data?: string };
          if (res?.data) {
            record.thumbnail = {
              dataUrl: `data:image/jpeg;base64,${res.data}`,
              capturedAt: new Date().toISOString(),
            };
          }
        } else if (record.egoTaskSpaceId) {
          const sbRes = await this.egoSpaceAdapter.screenshot(record.egoTaskSpaceId);
          if (sbRes.ok && sbRes.dataUrl) {
            record.thumbnail = {
              dataUrl: sbRes.dataUrl,
              capturedAt: new Date().toISOString(),
            };
          }
        }
      } catch {
        // Clip syntax unsupported -> fall back to full-frame JPEG
        if (record.rootSession) {
          try {
            const res = (await record.rootSession.send('Page.captureScreenshot', {
              format: 'jpeg',
              quality: 55,
            }, record.pageSessionId || undefined)) as { data?: string };
            if (res?.data) {
              record.thumbnail = {
                dataUrl: `data:image/jpeg;base64,${res.data}`,
                capturedAt: new Date().toISOString(),
              };
            }
          } catch {
            // thumbnail capture failures are non-fatal
          }
        }
      }
    } catch {
      // thumbnail capture failures are non-fatal (preview returns cached frame)
    }
    return this.buildPreviewState(record);
  }

  private buildPreviewState(record: BrowserWorkerRecord): BrowserWorkerPreviewState {
    const recent = record.telemetry.slice(-5);
    return {
      workerId: record.workerId,
      runId: record.runId,
      exists: true,
      thumbnail: record.thumbnail,
      telemetry: recent,
      viewport: record.viewport,
      privacyMasked: this.isPrivacyMasked(record.workerId),
    };
  }

  getPreviewState(workerId: string): BrowserWorkerPreviewState {
    const record = this.workers.get(workerId);
    if (!record) {
      return {
        workerId,
        runId: null,
        exists: false,
        thumbnail: null,
        telemetry: [],
        viewport: undefined,
        privacyMasked: false,
      };
    }
    return this.buildPreviewState(record);
  }

  /** Batch read of preview states for a set of workers (run-level preview polling). */
  getPreviewStates(workerIds: string[]): BrowserWorkerPreviewState[] {
    return workerIds.map((id) => this.getPreviewState(id));
  }

  /** Capture an immediate full-resolution viewport frame (no downscale) for silky HD human takeover. */
  async captureHighResFrame(workerId: string): Promise<{ dataUrl: string; viewport?: { w: number; h: number } } | null> {
    const record = this.workers.get(workerId);
    if (!record) return null;
    try {
      if (record.rootSession) {
        try {
          const viewport = (await this.evaluateJson(
            record,
            'JSON.stringify({w: Math.max(1, window.innerWidth), h: Math.max(1, window.innerHeight)})'
          )) as string;
          const dims = JSON.parse(viewport || '{"w":1280,"h":800}') as { w: number; h: number };
          record.viewport = { w: Math.round(dims.w), h: Math.round(dims.h) };
        } catch {
          // keep previous viewport
        }
        const res = (await record.rootSession.send(
          'Page.captureScreenshot',
          { format: 'jpeg', quality: 88, fromSurface: true },
          record.pageSessionId || undefined
        )) as { data?: string };
        if (res?.data) {
          return { dataUrl: `data:image/jpeg;base64,${res.data}`, viewport: record.viewport };
        }
      } else if (record.egoTaskSpaceId) {
        const sbRes = await this.egoSpaceAdapter.screenshot(record.egoTaskSpaceId);
        if (sbRes.ok && sbRes.dataUrl) {
          return { dataUrl: sbRes.dataUrl, viewport: record.viewport };
        }
      }
    } catch {
      // non-fatal
    }
    return null;
  }

  /**
   * Subscribe to the live low-latency screencast stream of one worker.
   * The underlying Page.startScreencast only runs while at least one
   * subscriber exists (never idles with zero viewers).
   */
  subscribeScreencast(
    workerId: string,
    onFrame: (dataUrl: string) => void,
    opts?: { highRes?: boolean }
  ): () => void {
    const record = this.requireWorker(workerId);
    const desiredQuality: 'preview' | 'hd' = opts?.highRes ? 'hd' : 'preview';
    record.screencastSubscribers.add(onFrame);
    const needRestart = record.screencastRunning && record.screencastQuality !== desiredQuality;
    if ((!record.screencastRunning || needRestart) && record.rootSession) {
      record.screencastRunning = true;
      record.screencastQuality = desiredQuality;
      const startParams =
        desiredQuality === 'hd'
          ? {
              format: 'jpeg',
              quality: 86,
              maxWidth: DEFAULT_BROWSER_VIEWPORT.w,
              maxHeight: DEFAULT_BROWSER_VIEWPORT.h,
              everyNthFrame: 1,
            }
          : { format: 'jpeg', quality: 74, maxWidth: 960, maxHeight: 720, everyNthFrame: 1 };
      const kick = () =>
        record.rootSession!
          .send('Page.startScreencast', startParams, record.pageSessionId || undefined)
          .catch(() => {
            record.screencastRunning = false;
            record.screencastQuality = undefined;
          });
      if (needRestart) {
        record.rootSession
          .send('Page.stopScreencast', {}, record.pageSessionId || undefined)
          .catch(() => undefined)
          .finally(() => {
            if (record.screencastRunning && record.screencastSubscribers.size > 0) {
              void kick();
            }
          });
      } else {
        void kick();
      }
    }
    const unsubscribe = () => {
      this.unsubscribeScreencast(workerId, onFrame);
    };
    return unsubscribe;
  }

  /**
   * Remove one subscriber; force-stop the screencast stream as soon as the
   * last viewer leaves (within 300ms by design: stops immediately).
   */
  unsubscribeScreencast(workerId: string, onFrame?: ((dataUrl: string) => void) | null): void {
    const record = this.workers.get(workerId);
    if (!record) return;
    if (onFrame) {
      record.screencastSubscribers.delete(onFrame);
    } else {
      record.screencastSubscribers.clear();
    }
    if (record.screencastSubscribers.size === 0 && record.screencastRunning && record.rootSession) {
      record.screencastRunning = false;
      record.rootSession
        .send('Page.stopScreencast', {}, record.pageSessionId || undefined)
        .catch(() => undefined);
    }
  }

  /** Hard stop the screencast regardless of remaining subscribers. */
  stopScreencast(workerId: string): void {
    this.unsubscribeScreencast(workerId, null);
  }

  /**
   * Capture serializable page state (URL, cookies via CDP `Network.getCookies`,
   * localStorage, and last thumbnail) for Apple-style tombstoning before closing.
   */
  async captureBrowserState(workerId: string): Promise<CapturedBrowserState | null> {
    const record = this.workers.get(workerId);
    if (!record) return null;

    let cookies: Array<Record<string, unknown>> = [];
    if (record.rootSession) {
      try {
        const res = (await record.rootSession.send(
          'Network.getCookies',
          {},
          record.pageSessionId || undefined
        )) as { cookies?: Array<Record<string, unknown>> };
        if (Array.isArray(res?.cookies)) {
          cookies = res.cookies;
        }
      } catch {
        // best-effort cookie extraction
      }
    }

    let localStorageMap: Record<string, string> = {};
    try {
      const raw = await this.evaluateJson(
        record,
        '(() => { try { const out = {}; for (let i = 0; i < window.localStorage.length; i++) { const k = window.localStorage.key(i); if (k !== null) out[k] = String(window.localStorage.getItem(k) ?? ""); } return JSON.stringify(out); } catch { return "{}"; } })()'
      );
      if (typeof raw === 'string') {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          localStorageMap = {};
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (k !== 'url' && k !== 'title' && k !== 'elements') {
              localStorageMap[k] = String(v ?? '');
            } else if (typeof v === 'string') {
              localStorageMap[k] = v;
            }
          }
        }
      }
    } catch {
      // best-effort localStorage read
    }

    if (!record.thumbnail) {
      try {
        await this.captureThumbnail(workerId, true);
      } catch {
        // best-effort last frame capture
      }
    }

    return {
      runId: record.runId,
      workerId: record.workerId,
      url: record.url,
      cookies,
      localStorage: localStorageMap,
      lastThumbDataUrl: record.thumbnail?.dataUrl || null,
      viewport: record.viewport ? { ...record.viewport } : undefined,
      profileMode: record.profileMode,
    };
  }

  /**
   * Restore previously tombstoned browser state (cookies via CDP
   * `Network.setCookies`, URL navigation, and localStorage entries).
   */
  async restoreBrowserState(
    workerId: string,
    state: {
      url?: string;
      cookies?: Array<Record<string, unknown>>;
      localStorage?: Record<string, string>;
    }
  ): Promise<{ ok: boolean; error?: string }> {
    const record = this.workers.get(workerId);
    if (!record) return { ok: false, error: `No active browser session for worker ${workerId}` };

    if (record.rootSession && Array.isArray(state.cookies) && state.cookies.length > 0) {
      try {
        await record.rootSession.send(
          'Network.setCookies',
          { cookies: state.cookies },
          record.pageSessionId || undefined
        );
      } catch {
        // best-effort cookie restore
      }
    }

    if (state.url && state.url !== 'about:blank') {
      const nav = await this.browserNavigate(workerId, state.url);
      if (!nav.ok) {
        return { ok: false, error: String(nav.error || 'Failed to restore URL') };
      }
    }

    if (state.localStorage && Object.keys(state.localStorage).length > 0) {
      const entriesJson = JSON.stringify(Object.entries(state.localStorage));
      try {
        await this.evaluateJson(
          record,
          `(() => { try { const items = ${entriesJson}; for (let i = 0; i < items.length; i++) { window.localStorage.setItem(items[i][0], items[i][1]); } return "OK"; } catch { return "ERR"; } })()`
        );
      } catch {
        // best-effort localStorage restore
      }
    }

    return { ok: true };
  }

  /**
   * Close the page tab (and its CDP session) of one worker.
   * When the run's last worker closes, the managed browser process is killed
   * too so zero orphan processes remain.
   */
  async closeWorkerBrowser(workerId: string): Promise<{ closed: boolean; runId?: string }> {
    const record = this.workers.get(workerId);
    if (!record) return { closed: false };
    this.stopScreencast(workerId);
    // Clean up ego-space task space if active
    if (record.egoTaskSpaceId) {
      await this.egoSpaceAdapter.finishTaskSpace(record.egoTaskSpaceId);
    }
    try {
      if (record.targetId && record.rootSession) {
        await record.rootSession.send('Target.closeTarget', { targetId: record.targetId });
      }
    } catch {
      // target may already be gone
    }
    this.workers.delete(workerId);
    await this.maybeCloseRunRoot(record.runId);
    return { closed: true, runId: record.runId };
  }

  async closeRunBrowsers(runId: string): Promise<{ closedWorkers: number }> {
    const runIdClean = String(runId || '').trim();
    if (!runIdClean) return { closedWorkers: 0 };
    const workerIds = Array.from(this.workers.values())
      .filter((w) => w.runId === runIdClean)
      .map((w) => w.workerId);
    for (const workerId of workerIds) {
      await this.closeWorkerBrowser(workerId);
    }
    await this.closeRunRoot(runIdClean);
    return { closedWorkers: workerIds.length };
  }

  async closeAllBrowsers(): Promise<{ closedWorkers: number }> {
    const workerIds = Array.from(this.workers.keys());
    for (const workerId of workerIds) {
      await this.closeWorkerBrowser(workerId);
    }
    const runIds = Array.from(this.runRoots.keys());
    for (const runId of runIds) {
      await this.closeRunRoot(runId);
    }
    return { closedWorkers: workerIds.length };
  }

  private async maybeCloseRunRoot(runId: string): Promise<void> {
    const remaining = Array.from(this.workers.values()).some((w) => w.runId === runId);
    if (remaining) return;
    await this.closeRunRoot(runId);
  }

  private async closeRunRoot(runId: string): Promise<void> {
    const root = this.runRoots.get(runId);
    this.runRoots.delete(runId);
    const userDataDir = this.runUserDataDirs.get(runId);
    this.runUserDataDirs.delete(runId);
    if (root?.processHandle) {
      root.processHandle.kill();
    }
    if (root?.rootSession) {
      try {
        await root.rootSession.close();
      } catch {
        // ignore
      }
    }
    if (userDataDir) {
      // The browser process needs a brief grace period to release profile
      // files; retry the removal so zero temp UserDataDirs remain.
      await removeUserDataDirWithRetry(userDataDir);
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  Process-wide registry (engine side accesses the daemon-owned manager)     */
/* -------------------------------------------------------------------------- */

let globalBrowserManager: VeloBrowserManager | null = null;

export function setGlobalBrowserManager(manager: VeloBrowserManager | null): void {
  globalBrowserManager = manager;
}

export function getGlobalBrowserManager(): VeloBrowserManager | null {
  return globalBrowserManager;
}
