import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import {
  DAEMON_STATE_DIR_NAME,
  DAEMON_STATE_FILE_NAME,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  type AddMemoryFactResponse,
  type ApiErrorResponse,
  type ApprovePlanResponse,
  type CancelRunResponse,
  type ChatRunRequest,
  type ChatRunResponse,
  type ClientWsMessage,
  type DaemonConnectionInfo,
  type DaemonWsEvent,
  type EditorContextPayload,
  type HealthResponse,
  type PlanApprovalDecision,
  type ProposalListResponse,
  type RegisterWorkspaceRequest,
  type RegisterWorkspaceResponse,
  type ResolveProposalResponse,
  type SessionListResponse,
  type SynapseSettings,
  type WsTicketResponse,
} from '@synapse/shared-protocol';
import { getAugmentedEnv } from '@synapse/agent-core';

export type DaemonConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting';

export interface DaemonClientOptions {
  getDaemonUrl?: () => string;
  getStateFilePath?: () => string;
  getDaemonEntryCandidates?: () => string[];
  probeTimeoutMs?: number;
  autoReconnect?: boolean;
  clientId?: string;
}

export interface DaemonStatusInfo {
  state: DaemonConnectionState;
  baseUrl: string;
  workspaceId: string;
  health: HealthResponse | null;
  lastError: string;
  pid: number;
}

export interface DiscoveredDaemonConnection {
  baseUrl: string;
  token: string;
  info: DaemonConnectionInfo | null;
  explicitUrl: boolean;
}

interface LocalHttpResult {
  status: number;
  body: string;
}

function normalizeBaseUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, '');
}

function toDaemonWsUrl(httpBaseUrl: string): string {
  const base = normalizeBaseUrl(httpBaseUrl);
  if (base.startsWith('https://')) {
    return `wss://${base.slice('https://'.length)}/v1/events`;
  }
  if (base.startsWith('http://')) {
    return `ws://${base.slice('http://'.length)}/v1/events`;
  }
  return `ws://${base}/v1/events`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requestLocalHttp(
  urlStr: string,
  options?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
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
      options?.body !== undefined ? Buffer.from(options.body, 'utf-8') : undefined;
    if (bodyBuf && !reqHeaders['Content-Length'] && !reqHeaders['content-length']) {
      reqHeaders['Content-Length'] = String(bodyBuf.byteLength);
    }

    const timeoutMs = options?.timeoutMs ?? 4000;
    const req = lib.request(
      {
        protocol: parsedUrl.protocol,
        hostname: parsedUrl.hostname,
        port: parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: options?.method || 'GET',
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf-8'),
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Daemon HTTP timeout after ${timeoutMs}ms`));
    });
    req.on('error', reject);

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function isAutomatedTestRuntime(): boolean {
  if (typeof process === 'undefined') return false;
  if (process.env.SYNAPSE_DISABLE_DAEMON_AUTOLAUNCH === '1') return true;
  if (process.env.NODE_TEST_CONTEXT) return true;
  if (Array.isArray(process.execArgv) && process.execArgv.some((a) => a === '--test')) {
    return true;
  }
  return false;
}

function resolveNodeExecutable(env: NodeJS.ProcessEnv): { cmd: string; extraEnv: NodeJS.ProcessEnv } {
  const isElectron = Boolean(
    typeof process !== 'undefined' &&
      process.versions &&
      Object.prototype.hasOwnProperty.call(process.versions, 'electron')
  );
  if (!isElectron) {
    return { cmd: process.execPath, extraEnv: {} };
  }

  const pathVar = env.PATH || env.Path || '';
  const exeName = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exeName);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { cmd: candidate, extraEnv: {} };
      }
    } catch {
      // continue scanning
    }
  }
  return { cmd: process.execPath, extraEnv: { ELECTRON_RUN_AS_NODE: '1' } };
}

export class SynapseDaemonClient {
  private state: DaemonConnectionState = 'disconnected';
  private baseUrl = `http://${DEFAULT_DAEMON_HOST}:${DEFAULT_DAEMON_PORT}`;
  private token = '';
  private workspaceId = '';
  private health: HealthResponse | null = null;
  private lastError = '';
  private pid = 0;

  private ws: WebSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private disposed = false;
  private intentionalClose = false;
  private connectInFlight: Promise<boolean> | null = null;

  private lastVaultBasePath = '';
  private lastVaultName = '';
  private lastBridgeDir = '_synapse_bridge';
  private latestEditorContext: EditorContextPayload | null = null;

  private readonly eventListeners = new Set<(event: DaemonWsEvent) => void>();
  private readonly stateListeners = new Set<
    (state: DaemonConnectionState, info: DaemonStatusInfo) => void
  >();
  private readonly clientId: string;
  private readonly probeTimeoutMs: number;
  private readonly autoReconnect: boolean;

  constructor(private readonly options: DaemonClientOptions = {}) {
    this.clientId =
      options.clientId ||
      `obsidian_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 600;
    this.autoReconnect = options.autoReconnect !== false;
  }

  getState(): DaemonConnectionState {
    return this.state;
  }

  isConnected(): boolean {
    return this.state === 'connected' && Boolean(this.workspaceId);
  }

  getWorkspaceId(): string {
    return this.workspaceId;
  }

  getStatusInfo(): DaemonStatusInfo {
    return {
      state: this.state,
      baseUrl: this.baseUrl,
      workspaceId: this.workspaceId,
      health: this.health,
      lastError: this.lastError,
      pid: this.pid,
    };
  }

  onEvent(listener: (event: DaemonWsEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onStateChange(
    listener: (state: DaemonConnectionState, info: DaemonStatusInfo) => void
  ): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private setState(next: DaemonConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    const snapshot = this.getStatusInfo();
    for (const listener of this.stateListeners) {
      try {
        listener(next, snapshot);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  private emitEvent(event: DaemonWsEvent): void {
    for (const listener of this.eventListeners) {
      try {
        listener(event);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  getStateFilePath(): string {
    const custom = this.options.getStateFilePath?.().trim();
    if (custom) return custom;
    return path.join(os.homedir(), DAEMON_STATE_DIR_NAME, DAEMON_STATE_FILE_NAME);
  }

  readDaemonStateFile(): DaemonConnectionInfo | null {
    const target = this.getStateFilePath();
    try {
      if (!fs.existsSync(target)) return null;
      const parsed = JSON.parse(fs.readFileSync(target, 'utf-8')) as Partial<DaemonConnectionInfo>;
      if (
        typeof parsed.port !== 'number' ||
        !Number.isFinite(parsed.port) ||
        parsed.port <= 0 ||
        typeof parsed.token !== 'string' ||
        !parsed.token
      ) {
        return null;
      }
      return {
        pid: typeof parsed.pid === 'number' ? parsed.pid : 0,
        host: typeof parsed.host === 'string' && parsed.host ? parsed.host : DEFAULT_DAEMON_HOST,
        port: parsed.port,
        token: parsed.token,
        version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
        protocolVersion:
          typeof parsed.protocolVersion === 'string' ? parsed.protocolVersion : '1.0',
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
      };
    } catch {
      return null;
    }
  }

  discoverConnection(): DiscoveredDaemonConnection {
    const explicit = (
      this.options.getDaemonUrl?.() ||
      process.env.SYNAPSE_DAEMON_URL ||
      ''
    ).trim();
    const fileInfo = this.readDaemonStateFile();
    const envToken = (process.env.SYNAPSE_DAEMON_TOKEN || '').trim();

    if (explicit) {
      return {
        baseUrl: normalizeBaseUrl(explicit),
        token: envToken || fileInfo?.token || '',
        info: fileInfo,
        explicitUrl: true,
      };
    }

    if (fileInfo) {
      return {
        baseUrl: `http://${fileInfo.host || DEFAULT_DAEMON_HOST}:${fileInfo.port}`,
        token: envToken || fileInfo.token,
        info: fileInfo,
        explicitUrl: false,
      };
    }

    return {
      baseUrl: `http://${DEFAULT_DAEMON_HOST}:${DEFAULT_DAEMON_PORT}`,
      token: envToken,
      info: null,
      explicitUrl: false,
    };
  }

  async probeHealth(
    overrideUrl?: string,
    overrideToken?: string,
    timeoutMs = this.probeTimeoutMs
  ): Promise<HealthResponse | null> {
    const discovered = this.discoverConnection();
    const url = normalizeBaseUrl(overrideUrl || discovered.baseUrl);
    const token = overrideToken ?? discovered.token;

    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await requestLocalHttp(`${url}/v1/health`, {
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
        workspaceCount:
          typeof parsed.workspaceCount === 'number' ? parsed.workspaceCount : 0,
      };
    } catch {
      return null;
    }
  }

  private async requestJson<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    endpoint: string,
    body?: unknown,
    timeoutMs = 10_000
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    let bodyStr: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      bodyStr = JSON.stringify(body);
    }

    const res = await requestLocalHttp(`${this.baseUrl}${endpoint}`, {
      method,
      headers,
      body: bodyStr,
      timeoutMs,
    });

    let parsed: unknown = null;
    if (res.body) {
      try {
        parsed = JSON.parse(res.body);
      } catch {
        parsed = null;
      }
    }

    if (res.status < 200 || res.status >= 300) {
      const errBody = parsed as Partial<ApiErrorResponse> | null;
      const msg = errBody?.error || `Daemon HTTP ${res.status}`;
      throw new Error(msg);
    }
    return (parsed ?? {}) as T;
  }

  async connect(
    vaultBasePath: string,
    vaultName: string,
    bridgeDir = '_synapse_bridge'
  ): Promise<boolean> {
    this.disposed = false;
    this.intentionalClose = false;
    this.lastVaultBasePath = vaultBasePath;
    this.lastVaultName = vaultName;
    this.lastBridgeDir = bridgeDir || '_synapse_bridge';

    if (this.connectInFlight) return this.connectInFlight;

    this.connectInFlight = this.doConnect().finally(() => {
      this.connectInFlight = null;
    });
    return this.connectInFlight;
  }

  private async doConnect(): Promise<boolean> {
    this.clearReconnectTimer();
    const wasConnected = this.state === 'connected' || this.state === 'reconnecting';
    this.setState(wasConnected ? 'reconnecting' : 'connecting');

    const discovered = this.discoverConnection();
    this.baseUrl = discovered.baseUrl;
    this.token = discovered.token;
    this.pid = discovered.info?.pid || 0;

    const health = await this.probeHealth(this.baseUrl, this.token, this.probeTimeoutMs);
    if (!health) {
      this.health = null;
      this.lastError = `Daemon unreachable at ${this.baseUrl}`;
      this.setState('disconnected');
      return false;
    }

    this.health = health;
    this.pid = health.pid || this.pid;

    try {
      const regReq: RegisterWorkspaceRequest = {
        basePath: this.lastVaultBasePath,
        name: this.lastVaultName || path.basename(this.lastVaultBasePath) || 'Obsidian Vault',
        kind: 'obsidian-vault',
        bridgeDir: this.lastBridgeDir,
      };
      const reg = await this.requestJson<RegisterWorkspaceResponse>(
        'POST',
        '/v1/workspaces/register',
        regReq,
        4000
      );
      if (!reg?.workspace?.id) {
        throw new Error('Daemon did not return workspace ID');
      }
      this.workspaceId = reg.workspace.id;

      // Request one-time WebSocket ticket and open /v1/events
      let ticket = '';
      try {
        const ticketRes = await this.requestJson<WsTicketResponse>(
          'POST',
          '/v1/auth/ws-ticket',
          {},
          3000
        );
        ticket = ticketRes?.ticket || '';
      } catch {
        ticket = '';
      }

      if (typeof WebSocket !== 'undefined' && ticket) {
        await this.openWebSocket(ticket);
      }

      this.lastError = '';
      this.reconnectAttempt = 0;
      this.setState('connected');

      if (this.latestEditorContext) {
        this.sendEditorContext(this.latestEditorContext);
      }
      return true;
    } catch (err) {
      this.lastError = (err as Error).message || 'Failed to connect to daemon';
      this.closeWebSocket(true);
      this.setState('disconnected');
      return false;
    }
  }

  private openWebSocket(ticket: string): Promise<void> {
    this.closeWebSocket(true);
    const wsUrl = `${toDaemonWsUrl(this.baseUrl)}?workspaceId=${encodeURIComponent(
      this.workspaceId
    )}&ticket=${encodeURIComponent(ticket)}`;

    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          clearTimeout(openTimeout);
          resolve();
        }
      };

      const openTimeout = setTimeout(done, 1800);

      let socket: WebSocket;
      try {
        socket = new WebSocket(wsUrl);
      } catch {
        done();
        return;
      }

      this.ws = socket;

      socket.addEventListener('open', () => {
        if (this.ws !== socket) {
          done();
          return;
        }
        this.sendWsFrame({
          type: 'subscribe',
          workspaceId: this.workspaceId,
        });
        this.startPingTimer();
        if (this.latestEditorContext) {
          this.sendEditorContext(this.latestEditorContext);
        }
        done();
      });

      socket.addEventListener('message', (evt: MessageEvent) => {
        if (this.ws !== socket) return;
        const raw = typeof evt.data === 'string' ? evt.data : '';
        if (!raw) return;
        try {
          const frame = JSON.parse(raw) as DaemonWsEvent;
          if (frame && typeof frame.type === 'string') {
            if (frame.type === 'pong') return;
            this.emitEvent(frame);
          }
        } catch {
          // ignore malformed WS frame
        }
      });

      socket.addEventListener('error', () => {
        done();
      });

      socket.addEventListener('close', () => {
        done();
        if (this.ws === socket) {
          this.ws = null;
          this.clearPingTimer();
        }
        if (!this.disposed && !this.intentionalClose && this.autoReconnect) {
          this.scheduleReconnect();
        }
      });
    });
  }

  private sendWsFrame(frame: ClientWsMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  private startPingTimer(): void {
    this.clearPingTimer();
    this.pingTimer = setInterval(() => {
      this.sendWsFrame({ type: 'ping' });
    }, 25_000);
  }

  private clearPingTimer(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private closeWebSocket(suppressReconnect: boolean): void {
    this.clearPingTimer();
    const prevIntentional = this.intentionalClose;
    if (suppressReconnect) this.intentionalClose = true;
    const sock = this.ws;
    this.ws = null;
    if (sock) {
      try {
        sock.close();
      } catch {
        // ignore close errors
      }
    }
    if (suppressReconnect) this.intentionalClose = prevIntentional;
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.intentionalClose || !this.lastVaultBasePath) return;
    if (this.reconnectTimer) return;
    this.setState('reconnecting');
    const delayMs = Math.min(15_000, 1000 * Math.pow(2, Math.min(this.reconnectAttempt, 4)));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.disposed || this.intentionalClose) return;
      void this.connect(this.lastVaultBasePath, this.lastVaultName, this.lastBridgeDir).then(
        (ok) => {
          if (!ok && !this.disposed && !this.intentionalClose && this.autoReconnect) {
            if (this.reconnectAttempt < 8) {
              this.scheduleReconnect();
            } else {
              this.setState('disconnected');
            }
          }
        }
      );
    }, delayMs);
  }

  findLocalDaemonEntry(customEntryPath?: string): string | null {
    const candidates: string[] = [];
    if (customEntryPath?.trim()) {
      candidates.push(path.resolve(customEntryPath.trim()));
    }
    if (process.env.SYNAPSE_DAEMON_ENTRY) {
      candidates.push(path.resolve(process.env.SYNAPSE_DAEMON_ENTRY));
    }
    if (this.options.getDaemonEntryCandidates) {
      candidates.push(...this.options.getDaemonEntryCandidates());
    }
    if (this.lastVaultBasePath) {
      candidates.push(
        path.join(this.lastVaultBasePath, 'packages', 'agent-daemon', 'dist', 'daemon.mjs'),
        path.join(this.lastVaultBasePath, 'synapse-agent', 'packages', 'agent-daemon', 'dist', 'daemon.mjs')
      );
    }
    candidates.push(path.resolve(process.cwd(), 'packages/agent-daemon/dist/daemon.mjs'));

    for (const candidate of candidates) {
      if (!candidate) continue;
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // continue
      }
    }
    return null;
  }

  async launchLocalDaemon(
    customEntryPath?: string,
    opts?: { force?: boolean; waitTimeoutMs?: number }
  ): Promise<boolean> {
    if (!opts?.force && isAutomatedTestRuntime()) {
      this.lastError = 'Daemon auto-launch skipped in test runtime';
      return false;
    }

    // Check if already alive first
    const existing = await this.probeHealth(undefined, undefined, this.probeTimeoutMs);
    if (existing) {
      this.health = existing;
      return true;
    }

    const entry = this.findLocalDaemonEntry(customEntryPath);
    if (!entry) {
      this.lastError = 'Local agent-daemon bundle (daemon.mjs) not found';
      return false;
    }

    try {
      const env = getAugmentedEnv();
      const { cmd, extraEnv } = resolveNodeExecutable(env);
      const child = spawn(cmd, [entry], {
        detached: true,
        stdio: 'ignore',
        env: { ...env, ...extraEnv },
      });
      child.unref();
    } catch (err) {
      this.lastError = (err as Error).message || 'Failed to spawn local daemon';
      return false;
    }

    const deadline = Date.now() + (opts?.waitTimeoutMs ?? 6000);
    while (Date.now() < deadline && !this.disposed) {
      await sleep(220);
      const disc = this.discoverConnection();
      const health = await this.probeHealth(disc.baseUrl, disc.token, 500);
      if (health) {
        this.baseUrl = disc.baseUrl;
        this.token = disc.token;
        this.health = health;
        this.pid = health.pid || disc.info?.pid || 0;
        return true;
      }
    }

    this.lastError = 'Timed out waiting for local daemon startup';
    return false;
  }

  sendEditorContext(ctx: EditorContextPayload): boolean {
    const payload: EditorContextPayload = {
      ...ctx,
      clientId: ctx.clientId || this.clientId,
      clientType: ctx.clientType || 'obsidian',
      updatedAt: ctx.updatedAt || new Date().toISOString(),
    };
    this.latestEditorContext = payload;
    if (!this.workspaceId) return false;
    return this.sendWsFrame({
      type: 'editor.context_sync',
      workspaceId: this.workspaceId,
      context: payload,
    });
  }

  private requireWorkspaceId(): string {
    if (!this.workspaceId) {
      throw new Error('Not connected to Synapse Agent Daemon workspace');
    }
    return encodeURIComponent(this.workspaceId);
  }

  async startChat(req: ChatRunRequest): Promise<ChatRunResponse> {
    const wsId = this.requireWorkspaceId();
    return this.requestJson<ChatRunResponse>(
      'POST',
      `/v1/workspaces/${wsId}/chat/run`,
      req,
      15_000
    );
  }

  async approvePlan(
    runId: string,
    decision: PlanApprovalDecision
  ): Promise<ApprovePlanResponse> {
    const wsId = this.requireWorkspaceId();
    return this.requestJson<ApprovePlanResponse>(
      'POST',
      `/v1/workspaces/${wsId}/chat/runs/${encodeURIComponent(runId)}/approve-plan`,
      { decision },
      10_000
    );
  }

  async cancelRun(runId: string): Promise<CancelRunResponse> {
    const wsId = this.requireWorkspaceId();
    return this.requestJson<CancelRunResponse>(
      'POST',
      `/v1/workspaces/${wsId}/chat/runs/${encodeURIComponent(runId)}/cancel`,
      {},
      5000
    );
  }

  async listSessions(): Promise<SessionListResponse> {
    const wsId = this.requireWorkspaceId();
    return this.requestJson<SessionListResponse>(
      'GET',
      `/v1/workspaces/${wsId}/sessions`,
      undefined,
      6000
    );
  }

  async deleteSession(sid: string): Promise<void> {
    const wsId = this.requireWorkspaceId();
    await this.requestJson(
      'DELETE',
      `/v1/workspaces/${wsId}/sessions/${encodeURIComponent(sid)}`,
      undefined,
      5000
    );
  }

  async deleteMessage(sid: string, mid: string): Promise<void> {
    const wsId = this.requireWorkspaceId();
    await this.requestJson(
      'DELETE',
      `/v1/workspaces/${wsId}/sessions/${encodeURIComponent(sid)}/messages/${encodeURIComponent(mid)}`,
      undefined,
      5000
    );
  }

  async listProposals(): Promise<ProposalListResponse> {
    const wsId = this.requireWorkspaceId();
    return this.requestJson<ProposalListResponse>(
      'GET',
      `/v1/workspaces/${wsId}/proposals`,
      undefined,
      5000
    );
  }

  async resolveProposal(
    pid: string,
    action: 'apply' | 'dismiss',
    editedContent?: string
  ): Promise<ResolveProposalResponse> {
    const wsId = this.requireWorkspaceId();
    return this.requestJson<ResolveProposalResponse>(
      'POST',
      `/v1/workspaces/${wsId}/proposals/${encodeURIComponent(pid)}/resolve`,
      { action, editedContent },
      8000
    );
  }

  async addMemoryFact(content: string): Promise<AddMemoryFactResponse> {
    const wsId = this.requireWorkspaceId();
    return this.requestJson<AddMemoryFactResponse>(
      'POST',
      `/v1/workspaces/${wsId}/memory`,
      { content },
      5000
    );
  }

  async removeMemoryFact(factId: string): Promise<void> {
    const wsId = this.requireWorkspaceId();
    await this.requestJson(
      'DELETE',
      `/v1/workspaces/${wsId}/memory/${encodeURIComponent(factId)}`,
      undefined,
      5000
    );
  }

  async syncSettings(settings: Partial<SynapseSettings>): Promise<void> {
    const wsId = this.requireWorkspaceId();
    await this.requestJson(
      'PUT',
      `/v1/workspaces/${wsId}/settings`,
      { settings },
      5000
    );
  }

  disconnect(): void {
    this.disposed = true;
    this.intentionalClose = true;
    this.clearReconnectTimer();
    this.clearPingTimer();
    this.closeWebSocket(true);
    this.workspaceId = '';
    this.health = null;
    this.setState('disconnected');
  }
}
