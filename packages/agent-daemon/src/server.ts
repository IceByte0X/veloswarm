import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  ANTIGRAVITY_RULE_BYTE_LIMIT,
  API_PROVIDER_PRESETS,
  DAEMON_PROTOCOL_VERSION,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  ModelGateway,
  NodeBrowserLauncher,
  EgoSpaceAdapter,
  applyCliSync,
  detectRuntimeCapabilities,
  FeishuBridgeClient,
  NotionBridgeClient,
  SLASH_COMMANDS,
  buildProactiveScoutPrompt,
  collectWorkspaceProactiveDigest,
  deleteCustomWorkflowTemplate,
  detectLocalEnvironment,
  discoverLocalAgents,
  dispatchAnyAgent,
  loadProactiveStore,
  parseProactiveProposalsFromLlm,
  probeDiscoveredAgentHealth,
  probeMultipleAgentsHealth,
  saveProactiveStore,
  importEnexToVault,
  importFlomoNotes,
  importWeReadNotes,
  installSkillFromHub,
  isMarkdownContentPinned,
  listCliSyncTargets,
  parseFeishuReference,
  parseFrontmatterMessage,
  performHttp,
  previewCliSync,
  pullNotionTargetToVault,
  recommendSkillsHub,
  resolveLocalWhisperCli,
  resolveModelsUrl,
  resolveSttEndpointConfig,
  restoreCliSync,
  sanitizeFilename,
  saveCustomWorkflowTemplate,
  setGlobalFleetLaunchHandler,
  syncFeishuTargetsToVault,
  transcribeAudioBuffer,
  type AddMemoryFactRequest,
  type AgentDiscoveryResponse,
  type AgentHealthCheckRequest,
  type AgentHealthCheckResponse,
  type AgentHookEventRequest,
  type AgentLiveHealthInfo,
  type ApiErrorResponse,
  type ApprovePlanRequest,
  type ArenaInlineCommentRequest,
  type BroadcastFleetRequest,
  type ChatRunRequest,
  type CliSyncApplyRequest,
  type CliSyncPreviewRequest,
  type CliSyncRestoreRequest,
  type CliSyncTargetId,
  type ConfirmFleetBlueprintRequest,
  type ConnectorSyncRequest,
  type ConnectorSyncResponse,
  type CreateDailyTodoRequest,
  type CreateFleetRunRequest,
  type CreateSessionRequest,
  type CrossCritiqueFleetRequest,
  type CustomAgentSpec,
  type DaemonConnectionInfo,
  type DaemonWsEvent,
  type DailyTodoItem,
  type DailyTodoPriority,
  type DiagnosticItem,
  type DiscoveredAgentInfo,
  type FeishuTargetItem,
  type FleetMissionTemplate,
  type GatewayChannelConfig,
  type GatewayPoolsPutRequest,
  type GatewayProbeRequest,
  type GatewaySyncFromAgentsResponse,
  type HandoffFleetWorkerRequest,
  type HealthResponse,
  type ModelGatewayProtocol,
  type UpdateFleetWorkerSkillsRequest,
  type MemoryTargetsConfig,
  type NotionTargetItem,
  type PeerFleetMessageRequest,
  type PrivacyVaultSetupRequest,
  type PrivacyVaultToggleWorkspaceRequest,
  type PrivacyVaultUnlockRequest,
  type ReplyFleetMailboxRequest,
  type ReviseProposalRequest,
  type SendFleetWorkerMessageRequest,
  type SkillsHubInstallRequest,
  type SkillsHubInstallResponse,
  type SkillsHubRecommendRequest,
  type SpawnFleetWorkerRequest,
  type UpdateFleetCanvasRequest,
  type RegisterWorkspaceRequest,
  type RuntimeCapabilitiesResponse,
  type ResolveProposalRequest,
  type RunWorkflowRequest,
  type SaveWorkflowTemplateRequest,
  type ToggleGatewayRequest,
  type UpdateDailyTodoRequest,
  type UpdateWorkspaceSettingsRequest,
  type WorkAdoptRequest,
  type WorkAdoptResponse,
  type WorkHubOverviewResponse,
  type ScannedAgentTaskItem,
  type ScannedHostAgent,
  type ScannedPendingFleetItem,
  type WorkTaskGroup,
  type WorkTaskGroupEntry,
  detectInstalledExtraHostAgents,
  detectRunningHostAgents,
  scanAdditionalOfflineAgentSessions,
  scanLocalActiveWork,
  type WorkspaceGraphEdge,
  type WorkspaceGraphNode,
  type WorkspaceGraphResponse,
  type WorkspaceProjectPulse,
  type WorkspaceScannedTask,
  type UpsertBotRequest,
  type VaultBitwardenImportRequest,
  type VaultBitwardenImportResponse,
  type VaultEncryptedRestoreRequest,
  type VaultEncryptedRestoreResponse,
  type VaultEntryMeta,
  type VaultEntryRevealResponse,
  type VaultEntryUpsertRequest,
  type VaultExportRequest,
  type VaultExportResponse,
  type VaultPushToGatewayResponse,
  type VaultSettingsUpdateRequest,
  type VaultSyncFromGatewayResponse,
  type VaultVerifyAllApiKeysResponse,
  type VaultVerifyApiKeyResponse,
  type VaultAutofillApproveRequest,
  type VaultAutofillRequest,
  type VaultAutofillResponse,
  type VaultStatusResponse,
  type VaultTotpResponse,
  type WorkerTerminalInputRequest,
  type VaultUnlockRequest,
  VeloVault,
  inferProtocolFromUrl,
  inferProviderFromUrl,
  registrableDomain,
  resolveAgentAccess,
  urlHostname,
  verifyAiApiKey,
} from '@synapse/agent-core';
import {
  buildExternalSessionDigest,
  scanExternalAgentHistory,
} from './agent-history';
import { DaemonAuthManager, isAllowedDaemonOrigin } from './auth';
import {
  DAEMON_VERSION,
  removeDaemonConnectionInfoIfOwned,
  resolveDaemonStateDir,
  writeDaemonConnectionInfo,
} from './daemon-state';
import { FleetManager } from './fleet-manager';
import { McpSseBridge } from './mcp-sse';
import { MobileRemoteBridge } from './mobile-remote';
import { DaemonNotifierAdapter } from './notifier';
import { RunManager, type EngineExecutorFn } from './run-manager';
import {
  deleteCustomFleetTemplate,
  invalidateGlobalSkillIndexCache,
  loadFleetTemplates,
  queryIndexedSkills,
  saveCustomFleetTemplate,
  scanGlobalLocalSkills,
  scanSkillsRootRecursive,
  type IndexedSkillRecord,
} from './skill-index';
import {
  DaemonHttpError,
  WorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry';
import { SimpleWsServer } from './ws-server';
import type {
  VeloBrowserManager,
  VeloDesktopDriverClient,
  VeloSandboxManager,
  VeloTombstoneManager,
} from '@synapse/agent-core';

const MAX_JSON_BODY_BYTES = 10 * 1024 * 1024;
const MAX_PORT_FALLBACK_OFFSET = 30;

/** Probe macOS Accessibility permission (required for background desktop control). */
function probeMacOSAccessibility(): { ready: boolean; detail: string } {
  try {
    const out = execFileSync(
      'osascript',
      ['-e', 'tell application "System Events" to return name of first process'],
      { timeout: 2500, encoding: 'utf-8' }
    ).trim();
    if (out.length > 0) {
      return { ready: true, detail: '辅助功能权限已授予' };
    }
  } catch {
    // Not granted, osascript blocked, or non-macOS runtime.
  }
  return { ready: false, detail: '需系统「辅助功能」权限（系统设置 > 隐私与安全性）' };
}

export interface StartAgentDaemonOptions {
  /** Port on 127.0.0.1 (default 47831; 0 binds an ephemeral test port) */
  port?: number;
  /** Override state dir for daemon.json & workspaces.json (default ~/.synapse-agent) */
  stateDir?: string;
  /** Optional deterministic Bearer token (auto-generated 256-bit hex if omitted) */
  token?: string;
  /** Disable native OS desktop notifications (recommended in automated tests) */
  disableOsNotify?: boolean;
  /** Disable auto-starting background IM gateways / workflow timers on boot */
  disableAutoServices?: boolean;
  /** Optional custom engine executor (defaults to real dispatchEngine from @synapse/agent-core) */
  engineExecutor?: EngineExecutorFn;
  /** Optional injected browser runtime (tests pass a mock-backed manager) */
  browserManager?: VeloBrowserManager;
  /** Optional injected sandbox runtime (tests pass a mock-backed manager) */
  sandboxManager?: VeloSandboxManager;
  /** Optional injected desktop driver (tests pass a mock-backed driver) */
  desktopDriver?: VeloDesktopDriverClient;
  /** Optional injected tombstone resource scheduler */
  tombstoneManager?: VeloTombstoneManager;
  /** Optional home directory override for surgical CLI config sync (recommended in tests) */
  cliSyncHomeDir?: string;
  /** Optional backup directory override for surgical CLI config sync */
  cliSyncBackupDir?: string;
  /** Optional base circuit-breaker cooldown ms for ModelGateway */
  gatewayBaseCooldownMs?: number;
}

export interface AgentDaemonHandle {
  server: AgentDaemonServer;
  host: string;
  port: number;
  url: string;
  wsUrl: string;
  token: string;
  stateDir: string;
  stateFilePath: string;
  info: DaemonConnectionInfo;
  registry: WorkspaceRegistry;
  runManager: RunManager;
  fleetManager: FleetManager;
  wsServer: SimpleWsServer;
  close(): Promise<void>;
}

function readBodyText(req: http.IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        reject(new DaemonHttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds limit.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

async function readJsonBody<T = Record<string, unknown>>(req: http.IncomingMessage): Promise<T> {
  const raw = (await readBodyText(req)).trim();
  if (!raw) return {} as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new DaemonHttpError(400, 'INVALID_JSON', 'Request body is not valid JSON.');
  }
}

function writeJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
  corsOrigin?: string
): void {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (corsOrigin) {
    headers['Access-Control-Allow-Origin'] = corsOrigin;
  }
  res.writeHead(statusCode, headers);
  res.end(body);
}

function decodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function bindLoopbackServer(
  server: http.Server,
  preferredPort: number
): Promise<number> {
  const tryListen = (port: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        const addr = server.address() as AddressInfo | null;
        resolve(addr ? addr.port : port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, DEFAULT_DAEMON_HOST);
    });

  if (preferredPort === 0) {
    return tryListen(0);
  }

  return (async () => {
    let lastErr: unknown;
    for (let offset = 0; offset <= MAX_PORT_FALLBACK_OFFSET; offset += 1) {
      const candidate = preferredPort + offset;
      try {
        return await tryListen(candidate);
      } catch (err) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'EADDRINUSE' && code !== 'EACCES') {
          throw err;
        }
      }
    }
    throw lastErr instanceof Error
      ? lastErr
      : new Error(`Failed to bind loopback port starting at ${preferredPort}`);
  })();
}

/**
 * Local-first 24x7 HTTP + RFC 6455 WebSocket server strictly bound to 127.0.0.1.
 */
export class AgentDaemonServer {
  readonly stateDir: string;
  readonly auth: DaemonAuthManager;
  readonly registry: WorkspaceRegistry;
  readonly wsServer: SimpleWsServer;
  readonly notifier: DaemonNotifierAdapter;
  readonly runManager: RunManager;
  readonly fleetManager: FleetManager;
  readonly mcpSse: McpSseBridge;
  /** Opt-in LAN Mobile Remote PWA Bridge (off by default until user enables pairing) */
  readonly mobileRemote: MobileRemoteBridge;
  /** VeloVault: zero-knowledge local credential vault (encrypted at rest) */
  readonly vault: VeloVault;
  /** Local Universal Protocol Translation & Pooled Failover Model Gateway */
  readonly modelGateway: ModelGateway;

  private readonly httpServer: http.Server;
  private readonly startedAtMs: number;
  private readonly startedAtIso: string;
  private boundPort = 0;
  private stateFilePath = '';
  private connectionInfo: DaemonConnectionInfo | null = null;
  private closed = false;
  private cachedAgentDiscovery: AgentDiscoveryResponse | null = null;
  /** clientId -> subscribed worker preview stream */
  private readonly previewSubscriptions = new Map<string, { runId: string; workerId: string }>();
  /** clientId -> screencast unsubscribe handle */
  private readonly previewUnsubscribers = new Map<string, () => void>();
  /** clientId -> timestamp of last live screencast frame pushed to this client */
  private readonly lastScreencastFrameAt = new Map<string, number>();
  /** clientId -> debounced fallback capture timer after takeover input */
  private readonly takeoverFallbackTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Timer for sandbox screenshot polling (sandbox-only preview) */
  private previewTimer: ReturnType<typeof setTimeout> | null = null;
  /** VeloVault idle auto-lock settings and watchdog timer */
  private vaultAutoLockMinutes = 30;
  private vaultLastActivityMs = Date.now();
  private vaultAutoLockTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: StartAgentDaemonOptions = {}) {
    this.stateDir = resolveDaemonStateDir(options.stateDir);
    this.startedAtMs = Date.now();
    this.startedAtIso = new Date(this.startedAtMs).toISOString();
    this.auth = new DaemonAuthManager({ token: options.token });
    this.vault = new VeloVault({
      filePath: path.join(this.stateDir, 'velo-vault.enc'),
    });
    this.vaultAutoLockMinutes = this.loadVaultAutoLockMinutes();
    this.vaultAutoLockTimer = setInterval(() => {
      if (
        this.vault.isUnlocked &&
        this.vaultAutoLockMinutes > 0 &&
        Date.now() - this.vaultLastActivityMs >= this.vaultAutoLockMinutes * 60_000
      ) {
        this.vault.lock();
        this.vault.recordAudit({
          actor: 'system',
          action: 'auto_lock',
          detail: `空闲超过 ${this.vaultAutoLockMinutes} 分钟，已自动锁定并清零内存密钥`,
        });
      }
    }, 30_000);
    this.vaultAutoLockTimer.unref?.();
    this.modelGateway = new ModelGateway({
      stateDir: this.stateDir,
      baseCooldownMs: options.gatewayBaseCooldownMs,
    });
    if (this.modelGateway.getPublicPools().length === 0) {
      this.syncGatewayPoolsFromCustomAgents(false);
    }
    // Sweep orphaned headless veloswarm-chrome-* processes left behind by prior crashes/restarts
    if (!options.browserManager && process.platform !== 'win32') {
      try {
        execFileSync('pkill', ['-9', '-f', 'veloswarm-chrome-'], { timeout: 2000, stdio: 'ignore' });
      } catch {
        // exit 1 when no stale processes exist
      }
    }

    const broadcast = (event: DaemonWsEvent) => {
      this.wsServer.broadcast(event);
      if (this.mobileRemote?.isEnabled()) {
        this.mobileRemote.pushEvent(event.type);
      }
    };

    this.notifier = new DaemonNotifierAdapter({
      broadcast,
      disableOsNotify: options.disableOsNotify,
    });

    this.runManager = new RunManager({
      broadcast,
      notifier: this.notifier,
      engineExecutor: options.engineExecutor,
      getDiscoveredAgents: () => this.cachedAgentDiscovery?.agents || [],
      createFleetRun: (rt, req) => this.fleetManager.createRun(rt, req),
      vault: this.vault,
    });

    this.fleetManager = new FleetManager({
      broadcast,
      notifier: this.notifier,
      engineExecutor: options.engineExecutor,
      browserManager: options.browserManager,
      sandboxManager: options.sandboxManager,
      desktopDriver: options.desktopDriver,
      tombstoneManager: options.tombstoneManager,
      stateDir: this.stateDir,
      vault: this.vault,
      getDaemonEndpoint: () =>
        this.boundPort > 0
          ? { url: `http://${DEFAULT_DAEMON_HOST}:${this.boundPort}`, token: this.auth.token }
          : null,
      getDiscoveredAgents: () => this.cachedAgentDiscovery?.agents || [],
      onAgentHealthObserved: (agentId, info) => this.recordAgentHealth(agentId, info),
      getVisibleWorkspaces: () =>
        this.registry.listWorkspaces().map((w) => ({
          name: w.name,
          kind: w.kind,
          basePath: w.basePath,
        })),
      getWorkspaceSkills: (rt) => this.getAllWorkspaceSkills(rt),
    });

    setGlobalFleetLaunchHandler(async (ctx, rawReq) => {
      try {
        const rt = this.registry.getRuntime(ctx.workspaceId);
        if (!rt) {
          return { ok: false, error: `Workspace not found: ${ctx.workspaceId}` };
        }
        const normalizedReq = this.runManager.normalizeChatFleetRequest(rawReq);
        const createdRun = await this.fleetManager.createRun(rt, normalizedReq);
        const meta = this.runManager.recordFleetLaunchForChatRun(ctx.chatRunId, createdRun);
        return {
          ok: true,
          runId: meta.runId,
          title: meta.title,
          strategy: meta.strategy,
          workerCount: meta.workerCount,
          lockedEngineMode: meta.lockedEngineMode,
          lockedEngineLabel: meta.lockedEngineLabel,
          requireBlueprintConfirm: meta.requireBlueprintConfirm,
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });

    this.registry = new WorkspaceRegistry(this.stateDir, {
      broadcast,
      executeRemoteTask: (rt, task) =>
        this.runManager.executeOneShotPrompt(rt, task.cleanPrompt, { botId: task.bot.id }),
      runWorkflowPrompt: (rt, prompt, contextBlock) =>
        this.runManager.executeOneShotPrompt(rt, prompt, { contextBlock }),
      runFleetWorkflow: async (rt, tpl, topic) => {
        const fc = tpl.fleetConfig;
        const baseObjective = (tpl.customPrompt || tpl.descriptionZh || tpl.nameZh || tpl.name).trim();
        const objective = topic?.trim() ? `${baseObjective}\n\n本次主题：${topic.trim()}` : baseObjective;
        const fleetRun = await this.fleetManager.createRun(rt, {
          title: `工作流 · ${tpl.nameZh || tpl.name}`,
          objective,
          strategy: fc?.strategy || 'bots',
          engines: fc?.engines,
          botIds: fc?.botIds,
          worktreeIsolation: Boolean(fc?.worktreeIsolation),
          workers: fc?.workers,
        });
        if (fc?.canvasLayout) {
          this.fleetManager.updateCanvas(rt, fleetRun.id, {
            canvasLayout: fc.canvasLayout,
            canvasLayoutReason: `自动化工作流「${tpl.nameZh || tpl.name}」自动规划画布布局`,
          });
        }
        return {
          fleetRunId: fleetRun.id,
          summary: `已自动启动多 Agent 协同战役 (${fleetRun.workers.length} 个 Agent · 策略 ${fleetRun.strategy})`,
        };
      },
    });

    this.wsServer = new SimpleWsServer({
      auth: this.auth,
      path: '/v1/events',
      onEditorContextSync: (workspaceId, context) => {
        const rt = this.registry.getRuntime(workspaceId);
        if (rt) {
          rt.setEditorContext(context);
        }
      },
      onClientMessage: (clientId, workspaceId, message) => {
        void this.handleWsClientMessage(clientId, workspaceId, message);
      },
      onClientDisconnect: (clientId) => {
        this.handleWsClientDisconnect(clientId);
      },
    });

    this.mcpSse = new McpSseBridge({
      registry: this.registry,
      fleetManager: this.fleetManager,
      broadcast,
    });

    this.mobileRemote = new MobileRemoteBridge({
      listWorkspaces: () =>
        this.registry.listWorkspaces((id) => this.wsServer.countClientsForWorkspace(id)),
      listFleetRuns: (workspaceId) => {
        const rt = this.registry.getRuntime(workspaceId);
        return rt ? this.fleetManager.listRuns(rt).runs || [] : [];
      },
      getFleetRun: (workspaceId, runId) => {
        const rt = this.registry.getRuntime(workspaceId);
        return rt ? this.fleetManager.getRun(rt, runId) : null;
      },
      getWorkerTerminal: (workspaceId, runId, workerId) => {
        const rt = this.registry.getRuntime(workspaceId);
        if (!rt) return null;
        try {
          const snap = this.fleetManager.getWorkerTerminal(rt, runId, workerId);
          const output = Array.isArray(snap.lines) ? snap.lines.map((l) => l.raw).join('\n') : '';
          return { output, status: snap.interactive ? 'interactive' : 'readonly' };
        } catch {
          return null;
        }
      },
      sendWorkerSteer: async (workspaceId, runId, workerId, message, interrupt) => {
        const rt = this.registry.getRuntime(workspaceId);
        if (!rt) throw new Error('Workspace not found');
        return this.fleetManager.sendWorkerMessage(rt, runId, workerId, {
          message,
          interrupt: Boolean(interrupt),
        });
      },
      replyMailbox: async (workspaceId, runId, messageId, answer) => {
        const rt = this.registry.getRuntime(workspaceId);
        if (!rt) throw new Error('Workspace not found');
        return this.fleetManager.replyMailbox(rt, runId, messageId, answer);
      },
      confirmBlueprint: async (workspaceId, runId, approve) => {
        const rt = this.registry.getRuntime(workspaceId);
        if (!rt) throw new Error('Workspace not found');
        if (!approve) {
          return this.fleetManager.cancelTeamBlueprint(rt, runId);
        }
        const run = this.fleetManager.getRun(rt, runId);
        const workers = run?.teamBlueprint?.workers || [];
        return this.fleetManager.confirmTeamBlueprint(rt, runId, { workers });
      },
      listPendingVaultApprovals: () =>
        this.fleetManager.listPendingVaultAutofills().map((p) => ({
          requestId: p.requestId,
          domain: p.hostname || p.domains?.[0] || p.targetUrl,
          reason: p.purpose,
          entryLabel: p.entryTitle,
          createdAt: new Date(p.createdAtMs).toISOString(),
        })),
      resolveVaultApproval: (requestId, decision) =>
        this.fleetManager.approveVaultAutofill(requestId, decision),
      startWorkspaceChat: async (workspaceId, prompt) => {
        const rt = this.registry.getRuntime(workspaceId);
        if (!rt) throw new Error('Workspace not found');
        const sessions = rt.listSessions();
        const targetSession = sessions[0] || rt.createSession({ title: 'Mobile Remote' });
        const result = await this.runManager.startChatRun(rt, {
          sessionId: targetSession.localId,
          prompt,
          mode: 'direct',
        });
        return { runId: result.runId, sessionId: targetSession.localId };
      },
    });

    this.httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    this.wsServer.attach(this.httpServer);
  }

  async start(): Promise<AgentDaemonHandle> {
    const preferredPort =
      typeof this.options.port === 'number' && Number.isFinite(this.options.port)
        ? this.options.port
        : DEFAULT_DAEMON_PORT;

    this.boundPort = await bindLoopbackServer(this.httpServer, preferredPort);

    const info: DaemonConnectionInfo = {
      pid: process.pid,
      host: DEFAULT_DAEMON_HOST,
      port: this.boundPort,
      token: this.auth.token,
      version: DAEMON_VERSION,
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      startedAt: this.startedAtIso,
    };
    this.connectionInfo = info;
    this.stateFilePath = writeDaemonConnectionInfo(this.stateDir, info);

    if (!this.options.disableAutoServices) {
      this.registry.startBackgroundServices();
    }

    const url = `http://${DEFAULT_DAEMON_HOST}:${this.boundPort}`;
    const wsUrl = `ws://${DEFAULT_DAEMON_HOST}:${this.boundPort}/v1/events`;

    return {
      server: this,
      host: DEFAULT_DAEMON_HOST,
      port: this.boundPort,
      url,
      wsUrl,
      token: this.auth.token,
      stateDir: this.stateDir,
      stateFilePath: this.stateFilePath,
      info,
      registry: this.registry,
      runManager: this.runManager,
      fleetManager: this.fleetManager,
      wsServer: this.wsServer,
      close: () => this.close(),
    };
  }

  private getVaultSettingsFilePath(): string {
    return path.join(this.stateDir, 'vault-settings.json');
  }

  private loadVaultAutoLockMinutes(): number {
    try {
      const p = this.getVaultSettingsFilePath();
      if (!fs.existsSync(p)) return 30;
      const parsed = JSON.parse(fs.readFileSync(p, 'utf-8')) as { autoLockMinutes?: unknown };
      const v = Number(parsed?.autoLockMinutes);
      if (Number.isFinite(v) && v >= 0 && v <= 1440) return Math.round(v);
    } catch {
      // default 30m
    }
    return 30;
  }

  private saveVaultAutoLockMinutes(minutes: number): number {
    const clean = Number.isFinite(minutes) ? Math.max(0, Math.min(1440, Math.round(minutes))) : 30;
    this.vaultAutoLockMinutes = clean;
    try {
      fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        this.getVaultSettingsFilePath(),
        JSON.stringify({ autoLockMinutes: clean }, null, 2),
        { mode: 0o600 }
      );
    } catch {
      // non-fatal
    }
    return clean;
  }

  private getVaultStatusWithSettings(): VaultStatusResponse {
    return {
      ...this.vault.status(),
      autoLockMinutes: this.vaultAutoLockMinutes,
    };
  }

  private touchVaultActivity(): void {
    this.vaultLastActivityMs = Date.now();
  }

  private isSafePublicHostname(host: string): boolean {
    const clean = String(host || '').trim().toLowerCase();
    if (!clean || clean.length > 253 || !clean.includes('.')) return false;
    if (!/^[a-z0-9.-]+$/.test(clean) || clean.includes('..')) return false;
    if (
      clean === 'localhost' ||
      clean.endsWith('.local') ||
      clean.endsWith('.internal') ||
      clean.endsWith('.lan')
    ) {
      return false;
    }
    if (/^\d+\.\d+\.\d+\.\d+$/.test(clean)) return false;
    return true;
  }

  private detectImageMime(buf: Buffer, headerType: string): string | null {
    if (buf.byteLength < 20 || buf.byteLength > 256 * 1024) return null;
    const ct = String(headerType || '').split(';')[0].trim().toLowerCase();
    // Reject obvious HTML error pages
    const headAscii = buf.subarray(0, 64).toString('utf-8').trimStart().toLowerCase();
    if (headAscii.startsWith('<!doctype') || headAscii.startsWith('<html') || headAscii.startsWith('<head')) {
      return null;
    }
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0x00 && buf[1] === 0x00 && (buf[2] === 0x01 || buf[2] === 0x02) && buf[3] === 0x00) {
      return 'image/x-icon';
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
    if (
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return 'image/webp';
    }
    if (headAscii.includes('<svg')) return 'image/svg+xml';
    if (ct.startsWith('image/') && !ct.includes('html')) return ct;
    return null;
  }

  private async fetchRemoteIconBytes(
    iconUrl: string
  ): Promise<{ data: Buffer; contentType: string } | null> {
    try {
      const parsed = new URL(iconUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
      if (!this.isSafePublicHostname(parsed.hostname)) return null;
      const resp = await fetch(iconUrl, {
        redirect: 'follow',
        signal: AbortSignal.timeout(3500),
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
        },
      });
      if (!resp.ok) return null;
      const ab = await resp.arrayBuffer();
      const buf = Buffer.from(ab);
      const mime = this.detectImageMime(buf, resp.headers.get('content-type') || '');
      if (!mime) return null;
      return { data: buf, contentType: mime };
    } catch {
      return null;
    }
  }

  private async discoverHtmlFaviconUrl(hostname: string): Promise<string[]> {
    try {
      const resp = await fetch(`https://${hostname}/`, {
        redirect: 'follow',
        signal: AbortSignal.timeout(3500),
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        },
      });
      if (!resp.ok) return [];
      const text = (await resp.text()).slice(0, 64_000);
      const links = text.match(/<link\b[^>]*>/gi) || [];
      const found: Array<{ priority: number; url: string }> = [];
      for (const tag of links) {
        const relMatch = tag.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
        const rel = String(relMatch?.[1] || relMatch?.[2] || relMatch?.[3] || '').toLowerCase();
        if (!rel.includes('icon')) continue;
        const hrefMatch = tag.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
        const rawHref = String(hrefMatch?.[1] || hrefMatch?.[2] || hrefMatch?.[3] || '').trim();
        if (!rawHref || rawHref.startsWith('data:')) continue;
        try {
          const resolved = new URL(rawHref, resp.url || `https://${hostname}/`).toString();
          const priority = rel.includes('apple-touch-icon') ? 1 : rel.includes('shortcut') ? 2 : 3;
          found.push({ priority, url: resolved });
        } catch {
          // skip invalid href
        }
      }
      found.sort((a, b) => a.priority - b.priority);
      return Array.from(new Set(found.map((f) => f.url))).slice(0, 4);
    } catch {
      return [];
    }
  }

  private async resolveSiteFavicon(
    rawDomain: string
  ): Promise<{ data: Buffer; contentType: string } | null> {
    const hostname = urlHostname(rawDomain);
    if (!this.isSafePublicHostname(hostname)) return null;

    const cacheDir = path.join(this.stateDir, 'favicon-cache');
    const hash = crypto.createHash('sha256').update(hostname).digest('hex').slice(0, 24);
    const binPath = path.join(cacheDir, `${hash}.bin`);
    const metaPath = path.join(cacheDir, `${hash}.json`);

    try {
      if (fs.existsSync(metaPath)) {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as {
          ok?: boolean;
          contentType?: string;
          fetchedAtMs?: number;
        };
        const ageMs = Date.now() - Number(meta.fetchedAtMs || 0);
        if (meta.ok && meta.contentType && ageMs < 7 * 24 * 60 * 60 * 1000 && fs.existsSync(binPath)) {
          return { data: fs.readFileSync(binPath), contentType: meta.contentType };
        }
        if (meta.ok === false && ageMs < 10 * 60 * 1000) {
          return null;
        }
      }
    } catch {
      // ignore corrupted cache
    }

    const candidates: string[] = [`https://${hostname}/favicon.ico`];
    let hit: { data: Buffer; contentType: string } | null = null;

    // 1. Try direct /favicon.ico first (fast, zero third-party dependency)
    hit = await this.fetchRemoteIconBytes(candidates[0]);

    // 2. Parse <link rel="icon"> from site HTML (critical for sites like mp.weixin.qq.com -> res.wx.qq.com)
    if (!hit) {
      const htmlIcons = await this.discoverHtmlFaviconUrl(hostname);
      for (const u of htmlIcons) {
        hit = await this.fetchRemoteIconBytes(u);
        if (hit) break;
      }
    }

    // 3. Try registrable root domain (including www.<rootDomain> HTML <link rel="icon">,
    //    essential for enterprise/gov login portals like svapp.isccc.gov.cn -> www.isccc.gov.cn)
    if (!hit) {
      const rootDomain = registrableDomain(hostname);
      if (rootDomain && rootDomain !== hostname) {
        const parentHosts = Array.from(new Set([`www.${rootDomain}`, rootDomain])).filter(
          (h) => h !== hostname && this.isSafePublicHostname(h)
        );
        for (const pHost of parentHosts) {
          hit = await this.fetchRemoteIconBytes(`https://${pHost}/favicon.ico`);
          if (hit) break;
          const parentHtmlIcons = await this.discoverHtmlFaviconUrl(pHost);
          for (const u of parentHtmlIcons) {
            hit = await this.fetchRemoteIconBytes(u);
            if (hit) break;
          }
          if (hit) break;
        }
      }
    }

    // 4. Privacy-friendly icon service fallbacks (subdomain first, then registrable root domain)
    if (!hit) {
      const rootDomain = registrableDomain(hostname);
      const lookupDomains = Array.from(new Set([hostname, rootDomain].filter(Boolean)));
      const fallbacks: string[] = [];
      for (const d of lookupDomains) {
        fallbacks.push(`https://icons.duckduckgo.com/ip3/${encodeURIComponent(d)}.ico`);
        fallbacks.push(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(d)}&sz=64`);
      }
      for (const u of fallbacks) {
        hit = await this.fetchRemoteIconBytes(u);
        if (hit) break;
      }
    }

    try {
      fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      if (hit) {
        fs.writeFileSync(binPath, hit.data, { mode: 0o600 });
        fs.writeFileSync(
          metaPath,
          JSON.stringify({ ok: true, hostname, contentType: hit.contentType, fetchedAtMs: Date.now() }),
          { mode: 0o600 }
        );
      } else {
        fs.writeFileSync(
          metaPath,
          JSON.stringify({ ok: false, hostname, fetchedAtMs: Date.now() }),
          { mode: 0o600 }
        );
      }
    } catch {
      // non-fatal cache failure
    }
    return hit;
  }

  private getCustomAgentsFilePath(): string {
    return path.join(this.stateDir, 'custom-agents.json');
  }

  private getAgentHealthFilePath(): string {
    return path.join(this.stateDir, 'agent-health.json');
  }

  private loadAgentHealthCache(): Record<string, AgentLiveHealthInfo> {
    const file = this.getAgentHealthFilePath();
    if (!fs.existsSync(file)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as {
        results?: Record<string, AgentLiveHealthInfo>;
      };
      const raw = parsed?.results && typeof parsed.results === 'object' ? parsed.results : {};
      const now = Date.now();
      const maxAgeMs = 2 * 60 * 60 * 1000;
      const fresh: Record<string, AgentLiveHealthInfo> = {};
      for (const [id, info] of Object.entries(raw)) {
        if (!info || !info.status || !info.checkedAt) continue;
        const ts = Date.parse(info.checkedAt);
        if (!Number.isFinite(ts) || now - ts > maxAgeMs) continue;
        fresh[id.toLowerCase()] = info;
      }
      return fresh;
    } catch {
      return {};
    }
  }

  private saveAgentHealthCache(results: Record<string, AgentLiveHealthInfo>): void {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      fs.writeFileSync(
        this.getAgentHealthFilePath(),
        JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), results }, null, 2),
        'utf-8'
      );
    } catch {
      // non-fatal persistence failure
    }
  }

  private recordAgentHealth(agentId: string, info: AgentLiveHealthInfo): void {
    const key = String(agentId || '').trim().toLowerCase();
    if (!key) return;
    const cache = this.loadAgentHealthCache();
    cache[key] = info;
    this.saveAgentHealthCache(cache);
    if (this.cachedAgentDiscovery) {
      this.cachedAgentDiscovery = this.applyHealthCacheToDiscovery(this.cachedAgentDiscovery, cache);
    }
  }

  private applyHealthCacheToDiscovery(
    discovery: AgentDiscoveryResponse,
    cacheOverride?: Record<string, AgentLiveHealthInfo>
  ): AgentDiscoveryResponse {
    const cache = cacheOverride || this.loadAgentHealthCache();
    const healthOrder = (status?: AgentLiveHealthInfo['status']): number => {
      if (status === 'verified') return 0;
      if (!status || status === 'untested') return 1;
      if (status === 'needs-auth') return 2;
      return 3;
    };
    const tierOrder = (tier: string): number => {
      if (tier === 'cli-ready') return 0;
      if (tier === 'api-ready') return 1;
      if (tier === 'detected-only') return 2;
      return 3;
    };
    const merged = discovery.agents.map((a) => {
      const cached = cache[a.id.toLowerCase()];
      const liveHealth = cached || a.liveHealth;
      return liveHealth ? { ...a, liveHealth } : a;
    });
    merged.sort((a, b) => {
      const td = tierOrder(a.tier) - tierOrder(b.tier);
      if (td !== 0) return td;
      return healthOrder(a.liveHealth?.status) - healthOrder(b.liveHealth?.status);
    });
    return { ...discovery, agents: merged };
  }

  private workGroupsFilePath(): string {
    return path.join(this.stateDir, 'work-groups.json');
  }

  private loadWorkTaskGroups(): WorkTaskGroup[] {
    const file = this.workGroupsFilePath();
    if (!fs.existsSync(file)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { groups?: WorkTaskGroup[] };
      return Array.isArray(parsed?.groups) ? parsed.groups : [];
    } catch {
      return [];
    }
  }

  private saveWorkTaskGroups(groups: WorkTaskGroup[]): void {
    fs.mkdirSync(this.stateDir, { recursive: true });
    fs.writeFileSync(
      this.workGroupsFilePath(),
      JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), groups }, null, 2),
      'utf-8'
    );
  }

  private loadCustomAgents(): CustomAgentSpec[] {
    try {
      const p = this.getCustomAgentsFilePath();
      if (!fs.existsSync(p)) return [];
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as { agents?: CustomAgentSpec[] };
      return Array.isArray(parsed?.agents) ? parsed.agents : [];
    } catch {
      return [];
    }
  }

  private saveCustomAgents(agents: CustomAgentSpec[]): void {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      fs.writeFileSync(
        this.getCustomAgentsFilePath(),
        JSON.stringify({ version: 1, agents }, null, 2),
        'utf8'
      );
    } catch {
      // Non-fatal
    }
  }

  /**
   * Synchronize valid API channels from <stateDir>/custom-agents.json into ModelGateway.
   * When forceMerge is false (startup auto-seed), only seeds if no pools exist yet.
   * When forceMerge is true (POST /v1/gateway/sync-from-agents), merges any missing channels
   * into the default pool while preserving existing pools and disk-stored keys.
   */
  syncGatewayPoolsFromCustomAgents(forceMerge = false): GatewaySyncFromAgentsResponse {
    const currentPools = this.modelGateway.getPublicPools();
    if (!forceMerge && currentPools.length > 0) {
      const defPool = currentPools.find((p) => p.isDefault) || currentPools[0];
      return {
        ok: true,
        imported: 0,
        poolId: defPool?.id || 'default-auto',
        pools: currentPools,
      };
    }

    type RawCustomAgentEntry = CustomAgentSpec & {
      baseUrl?: string;
      apiProtocol?: string;
      model?: string;
      enabled?: boolean;
    };

    let rawAgents: RawCustomAgentEntry[] = [];
    try {
      const p = this.getCustomAgentsFilePath();
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as
          | { agents?: RawCustomAgentEntry[] }
          | RawCustomAgentEntry[];
        rawAgents = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.agents)
            ? parsed.agents
            : [];
      }
    } catch {
      rawAgents = [];
    }

    const mapped: GatewayChannelConfig[] = [];
    let nextPriority = 3;
    for (const agent of rawAgents) {
      if (!agent || agent.enabled === false) continue;
      const baseUrl = String(agent.apiBaseUrl || agent.baseUrl || '').trim();
      const apiKey = String(agent.apiKey || '').trim();
      if (!baseUrl || !apiKey) continue;

      const rawId = String(agent.id || agent.name || '').trim();
      const idLower = rawId.toLowerCase();
      const slug = idLower.replace(/[^a-z0-9_-]/g, '') || 'agent';
      const protocol: ModelGatewayProtocol =
        agent.apiProtocol === 'anthropic' || /anthropic/i.test(baseUrl) ? 'anthropic' : 'openai';
      const defaultModel = String(agent.defaultModel || agent.model || '').trim() || undefined;
      const priority = idLower === 'teleagent' ? 1 : idLower === 'api' ? 2 : nextPriority++;

      mapped.push({
        id: `auto-${slug}`,
        name: String(agent.name || rawId || slug).trim(),
        protocol,
        baseUrl,
        apiKey,
        ...(defaultModel ? { defaultModel } : {}),
        priority,
        enabled: true,
      });
    }

    mapped.sort((a, b) => a.priority - b.priority);

    const merged = this.modelGateway.mergeChannelsIntoDefaultPool(mapped, {
      id: 'default-auto',
      name: '主力多通道弹药池（自动同步）',
      description: '自动同步自已配置的 Agent API 通道，支持按优先级自动故障转移与熔断',
    });

    return {
      ok: true,
      imported: merged.imported,
      poolId: merged.poolId,
      pools: merged.pools,
    };
  }

  private getDailyTodosFilePath(): string {
    return path.join(this.stateDir, 'daily-todos.json');
  }

  private loadDailyTodos(): DailyTodoItem[] {
    try {
      const p = this.getDailyTodosFilePath();
      if (!fs.existsSync(p)) return [];
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as { todos?: DailyTodoItem[] };
      return Array.isArray(parsed?.todos) ? parsed.todos : [];
    } catch {
      return [];
    }
  }

  private saveDailyTodos(todos: DailyTodoItem[]): void {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      fs.writeFileSync(
        this.getDailyTodosFilePath(),
        JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), todos }, null, 2),
        'utf8'
      );
    } catch {
      // Non-fatal
    }
  }

  private scanWorkspaceRealSignals(
    wsId: string,
    wsName: string,
    basePath: string
  ): { phaseHint?: string; recentNoteHint?: string; tasks: WorkspaceScannedTask[] } {
    const tasks: WorkspaceScannedTask[] = [];
    let phaseHint: string | undefined;
    let recentNoteHint: string | undefined;
    if (!basePath || !fs.existsSync(basePath)) {
      return { tasks };
    }

    // 1. EXECUTION_STATE.json (real engineering project state)
    try {
      const stateFile = path.join(basePath, 'EXECUTION_STATE.json');
      if (fs.existsSync(stateFile)) {
        const st = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
        const phase = st.current_phase || st.phase || st.stage || st.status;
        const activeTask = st.current_task || st.next_step || st.next_action || st.active_milestone;
        const parts = [phase ? String(phase) : '', activeTask ? String(activeTask) : ''].filter(Boolean);
        if (parts.length > 0) {
          phaseHint = parts.join(' · ').slice(0, 96);
        }
      }
    } catch {
      // ignore invalid JSON
    }

    // 2. Scan priority markdown files + top-level recently modified .md files for unchecked checkboxes `- [ ]`
    const candidateFiles: Array<{ rel: string; abs: string; mtimeMs: number }> = [];
    const seenRel = new Set<string>();
    const addCandidate = (rel: string) => {
      const norm = rel.replace(/\\/g, '/');
      if (seenRel.has(norm)) return;
      const abs = path.join(basePath, norm);
      try {
        const stat = fs.statSync(abs);
        if (stat.isFile() && stat.size <= 512 * 1024) {
          seenRel.add(norm);
          candidateFiles.push({ rel: norm, abs, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // ignore
      }
    };

    for (const fixed of ['TODO.md', 'ENGINEERING_LOG.md', 'README.md']) {
      addCandidate(fixed);
    }
    try {
      const topEntries = fs.readdirSync(basePath, { withFileTypes: true });
      const topMd: Array<{ rel: string; abs: string; mtimeMs: number }> = [];
      for (const entry of topEntries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        if (entry.isFile() && entry.name.endsWith('.md')) {
          const abs = path.join(basePath, entry.name);
          try {
            const st = fs.statSync(abs);
            topMd.push({ rel: entry.name, abs, mtimeMs: st.mtimeMs });
          } catch {
            // ignore
          }
        }
      }
      topMd.sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (topMd[0]) {
        recentNoteHint = topMd[0].rel;
      }
      for (const item of topMd.slice(0, 6)) {
        addCandidate(item.rel);
      }
    } catch {
      // ignore
    }

    const seenText = new Set<string>();
    for (const f of candidateFiles.slice(0, 8)) {
      if (tasks.length >= 6) break;
      try {
        const content = fs.readFileSync(f.abs, 'utf8');
        const lines = content.split(/\r?\n/);
        for (const line of lines) {
          if (tasks.length >= 6) break;
          const m = line.match(/^\s*[-*]\s+\[\s\]\s+(.+)$/);
          if (!m) continue;
          const cleanText = m[1].replace(/[*`#]+/g, '').trim().slice(0, 120);
          if (cleanText.length < 3) continue;
          const dedupeKey = cleanText.toLowerCase();
          if (seenText.has(dedupeKey)) continue;
          seenText.add(dedupeKey);
          tasks.push({
            id: `${wsId}:${f.rel}:${tasks.length}`,
            workspaceId: wsId,
            workspaceName: wsName,
            filePath: f.rel,
            text: cleanText,
          });
        }
      } catch {
        // ignore
      }
    }

    return { phaseHint, recentNoteHint, tasks };
  }

  private async buildWorkHubOverview(): Promise<WorkHubOverviewResponse> {
    const visibleWorkspaces = this.registry.listWorkspaces((id) =>
      this.wsServer.countClientsForWorkspace(id)
    );
    const visibleIds = new Set(visibleWorkspaces.map((w) => w.id));
    const wsNameById = new Map(visibleWorkspaces.map((w) => [w.id, w.name]));

    const allTodos = this.loadDailyTodos();
    // Strictly hide todos bound to currently locked private workspaces
    const todos = allTodos
      .filter((t) => !t.workspaceId || visibleIds.has(t.workspaceId))
      .map((t) => ({
        ...t,
        workspaceName: t.workspaceId ? wsNameById.get(t.workspaceId) || t.workspaceName : undefined,
      }));

    const projects: WorkspaceProjectPulse[] = [];
    const scannedTasks: WorkspaceScannedTask[] = [];
    let totalActiveFleet = 0;
    let totalPendingProposals = 0;

    for (const ws of visibleWorkspaces) {
      const rt = this.registry.resolveRuntime(ws.id);
      if (!rt) continue;
      const bots = rt.listBots();
      const workflows = await rt.workflowScheduler.refreshCustomTemplates().catch(() => []);
      const runs = this.fleetManager.listRuns(rt).runs || [];
      const activeFleetCount = runs.filter(
        (r) =>
          r.status === 'active' ||
          r.workers.some((w) => w.status === 'working' || w.status === 'queued')
      ).length;
      const pendingProposalsCount = rt.proposalStore
        .listAll()
        .filter((p) => p.status === 'pending').length;
      totalActiveFleet += activeFleetCount;
      totalPendingProposals += pendingProposalsCount;

      const signals = this.scanWorkspaceRealSignals(ws.id, ws.name, ws.basePath);
      scannedTasks.push(...signals.tasks);

      const schedules = rt.settings.workflowSchedules || {};
      projects.push({
        workspaceId: ws.id,
        name: ws.name,
        kind: ws.kind,
        basePath: ws.basePath,
        isPrivate: ws.isPrivate,
        phaseHint: signals.phaseHint,
        recentNoteHint: signals.recentNoteHint,
        botsCount: bots.length,
        workflowsCount: workflows.length,
        activeFleetCount,
        pendingProposalsCount,
        scannedTaskCount: signals.tasks.length,
        bots: bots.slice(0, 8).map((b) => ({
          id: b.id,
          name: b.name,
          roleTitle: b.description || undefined,
          engineMode: b.preferredAgentId || b.engineOverride || undefined,
        })),
        workflows: workflows.slice(0, 8).map((wf) => ({
          id: wf.id,
          name: wf.nameZh || wf.name,
          description: wf.descriptionZh || wf.description,
          scheduleEnabled: Boolean(schedules[wf.id]?.enabled),
          intervalMinutes: schedules[wf.id]?.intervalMinutes ?? wf.defaultIntervalMinutes ?? 0,
        })),
      });
    }

    const now = new Date();
    const todayIso = now.toISOString().slice(0, 10);
    const completedToday = todos.filter(
      (t) => t.done && (!t.completedAt || t.completedAt.slice(0, 10) === todayIso)
    ).length;

    return {
      generatedAt: now.toISOString(),
      dateLabel: todayIso,
      todos,
      projects,
      scannedTasks: scannedTasks.slice(0, 24),
      stats: {
        pendingTodos: todos.filter((t) => !t.done).length,
        completedToday,
        activeProjects: projects.length,
        activeFleetRuns: totalActiveFleet,
        pendingProposals: totalPendingProposals,
      },
    };
  }

  private writeDailyWorkMarkdown(workspaceId: string): { path: string; todoCount: number; completedCount: number } {
    const rt = this.registry.resolveRuntime(workspaceId);
    if (!rt) {
      throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found for daily note sync.');
    }
    const visibleIds = new Set(
      this.registry.listWorkspaces((id) => this.wsServer.countClientsForWorkspace(id)).map((w) => w.id)
    );
    const todos = this.loadDailyTodos().filter((t) => !t.workspaceId || visibleIds.has(t.workspaceId));
    const dateStr = new Date().toISOString().slice(0, 10);
    const relPath = `工作日志/${dateStr}-日常工作看板.md`;
    const absPath = path.join(rt.record.basePath, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });

    const pending = todos.filter((t) => !t.done);
    const done = todos.filter((t) => t.done);
    const fmtItem = (t: DailyTodoItem): string => {
      const pri = t.priority.toUpperCase();
      const ws = t.workspaceName ? ` [${t.workspaceName}]` : '';
      return `- [${t.done ? 'x' : ' '}] (${pri})${ws} ${t.title}`;
    };

    const lines = [
      `# 日常工作看板 · ${dateStr}`,
      '',
      `> 由 VeloSwarm 今日工作台于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })} 自动同步`,
      '',
      `## 待办事项 (${pending.length})`,
      ...(pending.length > 0 ? pending.map(fmtItem) : ['- 暂无未完成待办']),
      '',
      `## 已完成 (${done.length})`,
      ...(done.length > 0 ? done.map(fmtItem) : ['- 今日尚未勾选完成项']),
      '',
      '## 今日复盘与明日聚焦',
      '- 今日核心推进：',
      '- 遇到的阻塞与风险：',
      '- 明日 Top 3 优先事项：',
      '',
    ];
    fs.writeFileSync(absPath, lines.join('\n'), 'utf8');
    return { path: relPath, todoCount: todos.length, completedCount: done.length };
  }

  private async getDiscoveredAgentsSnapshot(
    workspaceId?: string,
    forceRefresh = false
  ): Promise<AgentDiscoveryResponse> {
    if (
      !forceRefresh &&
      !workspaceId &&
      this.cachedAgentDiscovery &&
      Date.now() - Date.parse(this.cachedAgentDiscovery.scannedAt) < 45_000
    ) {
      return this.cachedAgentDiscovery;
    }
    let rt = this.registry.resolveRuntime(workspaceId);
    if (!rt || !rt.settings.apiKey) {
      for (const ws of this.registry.listWorkspaces(() => 0)) {
        const cand = this.registry.resolveRuntime(ws.id);
        if (cand?.settings?.apiKey) {
          if (!rt) rt = cand;
          break;
        }
      }
    }
    const customAgents = this.loadCustomAgents();
    const res = await discoverLocalAgents({
      settings: rt?.settings,
      customAgents,
      forceRefresh,
    });
    const enriched = this.applyHealthCacheToDiscovery(res);
    this.cachedAgentDiscovery = enriched;
    return enriched;
  }

  private async handleWsClientMessage(
    clientId: string,
    workspaceId: string | null,
    message: {
      type: string;
      runId?: string;
      workerId?: string;
      quality?: string;
      kind?: string;
      x?: number;
      y?: number;
      deltaX?: number;
      deltaY?: number;
      event?: string;
      key?: string;
    }
  ): Promise<void> {
    if (message.type === 'fleet.preview.subscribe') {
      const runId = String(message.runId || '').trim();
      const workerId = String(message.workerId || '').trim();
      const highRes = message.quality === 'hd';
      if (!runId || !workerId) return;
      const preview = this.resolvePreviewTarget(workspaceId, runId, workerId);
      if (!preview) return;
      // Single-stream mutex: releasing any previous subscription of this
      // client guarantees at most ONE active screencast app-wide at any time.
      this.releasePreviewSubscription(clientId);
      this.previewSubscriptions.set(clientId, { runId, workerId });

      // Push an immediate first frame: in HD takeover mode auto-wake tombstoned
      // or finished browser sessions first, then capture a crisp 1280x800 HD frame.
      const previewRuntime = workspaceId ? this.registry.getRuntime(workspaceId) : null;
      const startBrowserStream = () => {
        const activeSub = this.previewSubscriptions.get(clientId);
        if (!activeSub || activeSub.runId !== runId || activeSub.workerId !== workerId) return;
        const stateNow = this.fleetManager.browserManager.getPreviewState(workerId);
        if (!stateNow.exists) return;
        const unsubscribe = this.fleetManager.browserManager.subscribeScreencast(
          workerId,
          (dataUrl) => {
            this.lastScreencastFrameAt.set(clientId, Date.now());
            this.wsServer.sendToClient(clientId, {
              type: 'fleet.preview.frame',
              workspaceId: workspaceId || undefined,
              runId,
              workerId,
              dataUrl,
              timestamp: new Date().toISOString(),
            });
          },
          { highRes }
        );
        this.previewUnsubscribers.set(clientId, unsubscribe);
      };

      if (highRes) {
        void (async () => {
          if (previewRuntime) {
            await this.fleetManager.ensureWorkerBrowserLiveForTakeover(previewRuntime, runId, workerId);
          }
          const activeSub = this.previewSubscriptions.get(clientId);
          if (!activeSub || activeSub.runId !== runId || activeSub.workerId !== workerId) return;
          startBrowserStream();
          const hd = await this.fleetManager.captureTakeoverFrame(workerId);
          const stillSub = this.previewSubscriptions.get(clientId);
          if (!stillSub || stillSub.runId !== runId || stillSub.workerId !== workerId) return;
          if (hd?.dataUrl) {
            this.wsServer.sendToClient(clientId, {
              type: 'fleet.preview.frame',
              workspaceId: workspaceId || undefined,
              runId,
              workerId,
              dataUrl: hd.dataUrl,
              timestamp: new Date().toISOString(),
            });
          }
        })().catch(() => undefined);
      } else if (previewRuntime) {
        void this.fleetManager
          .getWorkerPreview(previewRuntime, runId, workerId)
          .then((firstFrame) => {
            const activeSub = this.previewSubscriptions.get(clientId);
            if (!activeSub || activeSub.runId !== runId || activeSub.workerId !== workerId) return;
            if (firstFrame.thumbnail?.dataUrl) {
              this.wsServer.sendToClient(clientId, {
                type: 'fleet.preview.frame',
                workspaceId: workspaceId || undefined,
                runId,
                workerId,
                dataUrl: firstFrame.thumbnail.dataUrl,
                timestamp: new Date().toISOString(),
              });
            }
          })
          .catch(() => undefined);
      }

      // Check if the worker has a browser session or only a sandbox
      const browserState = this.fleetManager.browserManager.getPreviewState(workerId);
      if (browserState.exists && !highRes) {
        startBrowserStream();
      } else if (!browserState.exists && !highRes && preview.sandboxId) {
        // Sandbox-only worker: poll sandbox screenshots (throttled >= 1500ms)
        let lastThumbMs = 0;
        let disposed = false;
        let pollTimer: ReturnType<typeof setTimeout> | null = null;
        const poll = () => {
          if (disposed) return;
          const activeSub = this.previewSubscriptions.get(clientId);
          if (!activeSub || activeSub.runId !== runId || activeSub.workerId !== workerId) return;
          const nowMs = Date.now();
          if (nowMs - lastThumbMs < 1500) {
            pollTimer = setTimeout(poll, 500);
            return;
          }
          lastThumbMs = nowMs;
          if (!preview.sandboxId) return;
          void this.fleetManager.sandboxManager.screenshotSandbox({ sandboxId: preview.sandboxId }).then((res) => {
            if (disposed) return;
            const currentSub = this.previewSubscriptions.get(clientId);
            if (!currentSub || currentSub.runId !== runId || currentSub.workerId !== workerId) return;
            if (res.ok && res.dataUrl) {
              this.wsServer.sendToClient(clientId, {
                type: 'fleet.preview.frame',
                workspaceId: workspaceId || undefined,
                runId,
                workerId,
                dataUrl: res.dataUrl,
                timestamp: new Date().toISOString(),
              });
            }
            pollTimer = setTimeout(poll, 1500);
          });
        };
        pollTimer = setTimeout(poll, 200);
        this.previewUnsubscribers.set(clientId, () => {
          disposed = true;
          if (pollTimer) {
            clearTimeout(pollTimer);
            pollTimer = null;
          }
        });
      }
      this.wsServer.sendToClient(clientId, {
        type: 'fleet.preview.subscribed',
        workspaceId: workspaceId || undefined,
        runId,
        workerId,
        workerTitle: preview.workerTitle,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    if (message.type === 'fleet.preview.unsubscribe') {
      this.releasePreviewSubscription(clientId);
      return;
    }

    if (message.type === 'fleet.takeover.input') {
      const runId = String(message.runId || '').trim();
      const workerId = String(message.workerId || '').trim();
      if (!runId || !workerId || !workspaceId) return;
      const runtime = this.registry.getRuntime(workspaceId);
      if (!runtime) return;
      const inputKind: 'pointer' | 'key' | 'wheel' =
        message.kind === 'key' ? 'key' : message.kind === 'wheel' ? 'wheel' : 'pointer';
      const isMoveOnly = inputKind === 'pointer' && message.event === 'mouseMoved';
      void this.fleetManager
        .humanTakeoverInput(runtime, runId, workerId, {
          kind: inputKind,
          x: message.x,
          y: message.y,
          event: message.event,
          deltaX: message.deltaX,
          deltaY: message.deltaY,
          key: message.key,
        })
        .then(() => {
          // Never fight live Page.startScreencast during mouseMoved/scrolling/typing!
          // Schedule ONE debounced fallback capture (240ms after input settles) ONLY
          // if Chrome screencast did not already repaint on its own.
          if (isMoveOnly) return;
          const prevTimer = this.takeoverFallbackTimers.get(clientId);
          if (prevTimer) clearTimeout(prevTimer);
          const inputAt = Date.now();
          const timer = setTimeout(() => {
            this.takeoverFallbackTimers.delete(clientId);
            const activeSub = this.previewSubscriptions.get(clientId);
            if (!activeSub || activeSub.runId !== runId || activeSub.workerId !== workerId) return;
            const lastLive = this.lastScreencastFrameAt.get(clientId) || 0;
            if (lastLive >= inputAt) return; // live screencast already delivered a newer frame
            void this.fleetManager
              .captureTakeoverFrame(workerId)
              .then((hd) => {
                const stillSub = this.previewSubscriptions.get(clientId);
                if (!stillSub || stillSub.runId !== runId || stillSub.workerId !== workerId) return;
                if ((this.lastScreencastFrameAt.get(clientId) || 0) >= inputAt) return;
                if (hd?.dataUrl) {
                  this.wsServer.sendToClient(clientId, {
                    type: 'fleet.preview.frame',
                    workspaceId: workspaceId || undefined,
                    runId,
                    workerId,
                    dataUrl: hd.dataUrl,
                    timestamp: new Date().toISOString(),
                  });
                }
              })
              .catch(() => undefined);
          }, 240);
          timer.unref?.();
          this.takeoverFallbackTimers.set(clientId, timer);
        })
        .catch(() => undefined);
      return;
    }

    if (message.type === 'fleet.takeover.pause' || message.type === 'fleet.takeover.resume') {
      const runId = String(message.runId || '').trim();
      const workerId = String(message.workerId || '').trim();
      if (!runId || !workerId || !workspaceId) return;
      const runtime = this.registry.getRuntime(workspaceId);
      if (!runtime) return;
      try {
        if (message.type === 'fleet.takeover.pause') {
          this.fleetManager.pauseWorkerForTakeover(runtime, runId, workerId);
        } else {
          this.fleetManager.resumeWorkerAfterTakeover(runtime, runId, workerId);
        }
      } catch {
        // Worker/run may have vanished mid-takeover; ignore stale frames.
      }
      return;
    }
  }

  private resolvePreviewTarget(
    workspaceId: string | null,
    runId: string,
    workerId: string
  ): { workerTitle: string; sandboxId?: string } | null {
    if (!workspaceId) return null;
    const rt = this.registry.getRuntime(workspaceId);
    if (!rt) return null;
    try {
      const run = this.fleetManager.getRun(rt, runId);
      const worker = run.workers.find((w) => w.id === workerId);
      if (!worker) return null;
      return { workerTitle: worker.title, sandboxId: worker.sandboxId };
    } catch {
      return null;
    }
  }

  /** Readiness badges for the new-task advanced config panel (cached 60s). */
  private capabilitiesCache: { atMs: number; value: unknown } | null = null;

  private resolveFleetCapabilities(): {
    browser: { ready: boolean; detail: string };
    desktopDriver: { ready: boolean; detail: string };
    egoBrowser: { ready: boolean; detail: string };
    vault: VaultStatusResponse;
  } {
    if (this.capabilitiesCache && Date.now() - this.capabilitiesCache.atMs < 60_000) {
      return this.capabilitiesCache.value as never;
    }
    const chromeBin = NodeBrowserLauncher.findChromeBin();
    const browser = chromeBin
      ? { ready: true, detail: `Chrome 已检测到：${chromeBin}` }
      : { ready: false, detail: '未检测到 Chrome/Chromium 内核浏览器' };
    const desktopDriver = process.platform === 'darwin' ? probeMacOSAccessibility() : { ready: false, detail: '仅 macOS 支持后台桌面操控' };
    const egoBin = EgoSpaceAdapter.findEgoBin();
    const egoBrowser = egoBin
      ? { ready: true, detail: `ego-browser 已检测到：${egoBin}` }
      : { ready: false, detail: '未检测到 ego-browser（将使用 CDP 隔离模式）' };
    const vault: VaultStatusResponse = this.vault.status();
    const value = { browser, desktopDriver, egoBrowser, vault };
    this.capabilitiesCache = { atMs: Date.now(), value };
    return value;
  }

  private releasePreviewSubscription(clientId: string): void {
    const unsubscribe = this.previewUnsubscribers.get(clientId);
    if (unsubscribe) {
      unsubscribe();
      this.previewUnsubscribers.delete(clientId);
    }
    this.previewSubscriptions.delete(clientId);
    if (this.previewTimer) {
      clearTimeout(this.previewTimer);
      this.previewTimer = null;
    }
  }

  private handleWsClientDisconnect(clientId: string): void {
    // Force-stop the screencast within 300ms when the viewer leaves.
    this.releasePreviewSubscription(clientId);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.vaultAutoLockTimer) {
      clearInterval(this.vaultAutoLockTimer);
      this.vaultAutoLockTimer = null;
    }
    this.runManager.cancelAll();
    this.fleetManager.cancelAll();
    this.registry.stopAll();
    this.mcpSse.closeAll();
    await this.mobileRemote.stop();
    this.wsServer.closeAll();
    this.auth.wsTickets.clear();

    removeDaemonConnectionInfoIfOwned(this.stateDir, process.pid, this.auth.token);

    await new Promise<void>((resolve) => {
      try {
        this.httpServer.closeAllConnections?.();
      } catch {
        // Ignore if unsupported
      }
      this.httpServer.close(() => resolve());
    });
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';

    try {
      // 1. Strict Origin validation on ALL endpoints
      if (!isAllowedDaemonOrigin(req.headers.origin)) {
        const errBody: ApiErrorResponse = {
          error: 'Forbidden origin',
          code: 'ORIGIN_FORBIDDEN',
        };
        writeJson(res, 403, errBody);
        return;
      }

      const corsOrigin = originHeader || undefined;
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'OPTIONS') {
        const headers: Record<string, string> = {
          'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
          'Access-Control-Allow-Headers':
            'Content-Type, Accept, Authorization, x-api-key, anthropic-version, x-veloswarm-pool, x-veloswarm-workspace-id, x-veloswarm-run-id, x-veloswarm-worker-id',
          'Access-Control-Max-Age': '600',
        };
        if (corsOrigin) {
          headers['Access-Control-Allow-Origin'] = corsOrigin;
        }
        res.writeHead(204, headers);
        res.end();
        return;
      }

      const parsedUrl = new URL(
        req.url || '/',
        `http://${DEFAULT_DAEMON_HOST}:${this.boundPort || DEFAULT_DAEMON_PORT}`
      );
      const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';

      // 2. Public minimal health endpoints (zero sensitive fields)
      if (pathname === '/v1/health' && method === 'GET') {
        const health: HealthResponse = {
          ok: true,
          version: DAEMON_VERSION,
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          pid: process.pid,
          uptimeMs: Math.max(0, Date.now() - this.startedAtMs),
          workspaceCount: this.registry.count(),
        };
        writeJson(res, 200, health, corsOrigin);
        return;
      }
      if (pathname === '/v1/gateway/health' && method === 'GET') {
        writeJson(res, 200, this.modelGateway.getHealth(), corsOrigin);
        return;
      }

      // 2b. Local Model Gateway inference entrypoints (accept Bearer token OR x-api-key)
      if (
        (pathname === '/v1/gateway/v1/chat/completions' ||
          pathname === '/v1/gateway/v1/messages' ||
          pathname === '/v1/gateway/v1/responses') &&
        method === 'POST'
      ) {
        const rawApiKey = req.headers['x-api-key'];
        const apiKeyCandidate = Array.isArray(rawApiKey) ? rawApiKey[0] : rawApiKey;
        const authorized =
          this.auth.verifyHeader(req.headers.authorization) ||
          this.auth.verifyToken(apiKeyCandidate?.trim());
        if (!authorized) {
          const errBody: ApiErrorResponse = {
            error: 'Missing or invalid gateway token (Authorization Bearer or x-api-key)',
            code: 'UNAUTHORIZED',
          };
          writeJson(res, 401, errBody, corsOrigin);
          return;
        }
        const body = await readJsonBody<Record<string, unknown>>(req);
        const clientProtocol = pathname.endsWith('/messages')
          ? 'anthropic'
          : pathname.endsWith('/responses')
            ? 'openai-responses'
            : 'openai';
        await this.modelGateway.handleProxyRequest({
          clientProtocol,
          body,
          headers: req.headers,
          res,
          corsOrigin,
        });
        return;
      }

      // 3. Strict Bearer authentication on ALL other routes
      if (!this.auth.verifyHeader(req.headers.authorization)) {
        const errBody: ApiErrorResponse = {
          error: 'Missing or invalid Bearer token',
          code: 'UNAUTHORIZED',
        };
        writeJson(res, 401, errBody, corsOrigin);
        return;
      }

      // 3b. Local Model Gateway management & Surgical CLI Config Sync routes (Bearer protected)
      if (pathname === '/v1/gateway/stats' && method === 'GET') {
        writeJson(res, 200, this.modelGateway.getStats(), corsOrigin);
        return;
      }
      if (pathname === '/v1/gateway/pools' && method === 'GET') {
        writeJson(res, 200, { pools: this.modelGateway.getPublicPools() }, corsOrigin);
        return;
      }
      if (pathname === '/v1/gateway/pools' && method === 'PUT') {
        const body = await readJsonBody<GatewayPoolsPutRequest>(req);
        if (!body || !Array.isArray(body.pools)) {
          throw new DaemonHttpError(400, 'INVALID_POOLS', 'Request body must include a pools array.');
        }
        const pools = this.modelGateway.savePools(body.pools);
        writeJson(res, 200, { ok: true, pools }, corsOrigin);
        return;
      }
      if (pathname === '/v1/gateway/sync-from-agents' && method === 'POST') {
        const result = this.syncGatewayPoolsFromCustomAgents(true);
        writeJson(res, 200, result, corsOrigin);
        return;
      }
      if (pathname === '/v1/gateway/probe' && method === 'POST') {
        const body = await readJsonBody<GatewayProbeRequest>(req);
        const result = await this.modelGateway.probeChannel(body || {});
        writeJson(res, 200, result, corsOrigin);
        return;
      }
      if (pathname === '/v1/gateway/cli-sync' && method === 'GET') {
        const gatewayBaseUrl = `http://${DEFAULT_DAEMON_HOST}:${this.boundPort || DEFAULT_DAEMON_PORT}/v1/gateway`;
        const backupDir =
          this.options.cliSyncBackupDir || path.join(this.stateDir, 'cli-sync-backups');
        const targets = listCliSyncTargets({
          homeDir: this.options.cliSyncHomeDir,
          backupDir,
        });
        writeJson(res, 200, { targets, gatewayBaseUrl }, corsOrigin);
        return;
      }
      const VALID_CLI_SYNC_TARGETS = new Set<CliSyncTargetId>([
        'claude',
        'codex',
        'opencode',
        'gemini',
        'workbuddy',
      ]);
      if (pathname === '/v1/gateway/cli-sync/preview' && method === 'POST') {
        const body = await readJsonBody<CliSyncPreviewRequest>(req);
        const target = body?.target;
        if (!target || !VALID_CLI_SYNC_TARGETS.has(target as CliSyncTargetId)) {
          throw new DaemonHttpError(
            400,
            'INVALID_CLI_TARGET',
            'target must be one of claude, codex, opencode, gemini, workbuddy.'
          );
        }
        const gatewayBaseUrl =
          body.gatewayBaseUrl?.trim() ||
          `http://${DEFAULT_DAEMON_HOST}:${this.boundPort || DEFAULT_DAEMON_PORT}/v1/gateway`;
        const backupDir =
          this.options.cliSyncBackupDir || path.join(this.stateDir, 'cli-sync-backups');
        try {
          const preview = previewCliSync(target as CliSyncTargetId, {
            homeDir: this.options.cliSyncHomeDir,
            backupDir,
            gatewayBaseUrl,
            authToken: this.auth.token,
            poolId: body.poolId,
            model: body.model,
          });
          writeJson(res, 200, preview, corsOrigin);
        } catch (err) {
          throw new DaemonHttpError(
            400,
            'CLI_SYNC_PREVIEW_FAILED',
            err instanceof Error ? err.message : String(err)
          );
        }
        return;
      }
      if (pathname === '/v1/gateway/cli-sync/apply' && method === 'POST') {
        const body = await readJsonBody<CliSyncApplyRequest>(req);
        const target = body?.target;
        if (!target || !VALID_CLI_SYNC_TARGETS.has(target as CliSyncTargetId)) {
          throw new DaemonHttpError(
            400,
            'INVALID_CLI_TARGET',
            'target must be one of claude, codex, opencode, gemini, workbuddy.'
          );
        }
        const gatewayBaseUrl =
          body.gatewayBaseUrl?.trim() ||
          `http://${DEFAULT_DAEMON_HOST}:${this.boundPort || DEFAULT_DAEMON_PORT}/v1/gateway`;
        const backupDir =
          this.options.cliSyncBackupDir || path.join(this.stateDir, 'cli-sync-backups');
        try {
          const applied = applyCliSync(target as CliSyncTargetId, {
            homeDir: this.options.cliSyncHomeDir,
            backupDir,
            gatewayBaseUrl,
            authToken: this.auth.token,
            poolId: body.poolId,
            model: body.model,
          });
          writeJson(res, 200, applied, corsOrigin);
        } catch (err) {
          throw new DaemonHttpError(
            400,
            'CLI_SYNC_APPLY_FAILED',
            err instanceof Error ? err.message : String(err)
          );
        }
        return;
      }
      if (pathname === '/v1/gateway/cli-sync/restore' && method === 'POST') {
        const body = await readJsonBody<CliSyncRestoreRequest>(req);
        const target = body?.target;
        if (!target || !VALID_CLI_SYNC_TARGETS.has(target as CliSyncTargetId)) {
          throw new DaemonHttpError(
            400,
            'INVALID_CLI_TARGET',
            'target must be one of claude, codex, opencode, gemini, workbuddy.'
          );
        }
        const backupDir =
          this.options.cliSyncBackupDir || path.join(this.stateDir, 'cli-sync-backups');
        try {
          const restored = restoreCliSync(target as CliSyncTargetId, {
            homeDir: this.options.cliSyncHomeDir,
            backupDir,
            backupPath: body.backupPath,
          });
          writeJson(res, 200, restored, corsOrigin);
        } catch (err) {
          throw new DaemonHttpError(
            400,
            'CLI_SYNC_RESTORE_FAILED',
            err instanceof Error ? err.message : String(err)
          );
        }
        return;
      }

      // 4. Auth WS ticket
      if (pathname === '/v1/auth/ws-ticket' && method === 'POST') {
        const ticket = this.auth.issueWsTicket();
        writeJson(res, 200, ticket, corsOrigin);
        return;
      }

      // 5. MCP SSE Bridge
      if (pathname === '/v1/mcp/sse' && method === 'GET') {
        this.mcpSse.handleSse(req, res, parsedUrl, corsOrigin);
        return;
      }
      if (pathname === '/v1/mcp/messages' && method === 'POST') {
        const rawBody = await readBodyText(req);
        const result = await this.mcpSse.handleMessage(parsedUrl, rawBody, req.headers);
        if (result.body === null) {
          res.writeHead(result.statusCode, corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin } : {});
          res.end();
        } else {
          writeJson(res, result.statusCode, result.body, corsOrigin);
        }
        return;
      }
      if (pathname === '/v1/mcp/tools' && method === 'GET') {
        const listing = this.mcpSse.listScopedTools(parsedUrl, req.headers);
        writeJson(res, 200, listing, corsOrigin);
        return;
      }
      if (pathname === '/v1/mcp/tool-call' && method === 'POST') {
        const rawBody = await readBodyText(req);
        const result = await this.mcpSse.handleHttpToolCall(parsedUrl, rawBody, req.headers);
        writeJson(res, result.statusCode, result.body, corsOrigin);
        return;
      }

      // 5b. Static catalog (14 LLM presets, slash commands, curated dual-mode themes)
      if (pathname === '/v1/catalog' && method === 'GET') {
        writeJson(
          res,
          200,
          {
            providers: API_PROVIDER_PRESETS,
            slashCommands: SLASH_COMMANDS,
            themes: [
              { id: 'liquid-glass', name: 'Synapse Liquid Glass', subtitle: 'Porcelain Light Aurora + Midnight Indigo Dark' },
              { id: 'matcha-zen', name: 'Synapse Matcha Zen', subtitle: 'Mist Sage Paper + Deep Pine Night' },
              { id: 'warm-paper', name: 'Synapse Warm Paper', subtitle: 'Alabaster Editorial + Espresso Ink' },
              { id: 'rose-quartz', name: 'Synapse Rose Quartz', subtitle: 'Blush Silk + Velvet Plum Night' },
              { id: 'swiss-minimal', name: 'Synapse Swiss Minimal', subtitle: 'Studio Silver + Carbon Graphite' },
              { id: 'swiss-light', name: 'Synapse Swiss Light', subtitle: 'Gallery Silver White · Dedicated Light' },
            ],
          },
          corsOrigin
        );
        return;
      }

      // 5c. Runtime capabilities (Velo desktop driver + sandbox detection)
      if (pathname === '/v1/runtime/capabilities' && method === 'GET') {
        const capabilities = await detectRuntimeCapabilities();
        const body: RuntimeCapabilitiesResponse = { capabilities };
        writeJson(res, 200, body, corsOrigin);
        return;
      }

      if (pathname === '/v1/work/scan' && method === 'GET') {
        const forceRefresh = parsedUrl.searchParams.get('refresh') === '1';
        const workspaces = this.registry.listWorkspaces();
        const wsByRealPath = new Map<string, string>();
        for (const ws of workspaces) {
          if (ws.basePath) {
            try {
              wsByRealPath.set(fs.realpathSync(ws.basePath), ws.id);
            } catch {
              wsByRealPath.set(path.resolve(ws.basePath), ws.id);
            }
          }
        }
        const groups = this.loadWorkTaskGroups();
        const groupByTaskId = new Map<string, { id: string; name: string }>();
        for (const g of groups) {
          for (const it of g.items || []) {
            groupByTaskId.set(it.id, { id: g.id, name: g.name });
          }
        }

        // Step 1: Discover all installed local Agents (even if closed) + check which ones are running right now
        const runningSet = detectRunningHostAgents();
        const discovered = await this.getDiscoveredAgentsSnapshot(undefined, forceRefresh);
        const agents = discovered.agents || [];
        const cliReady = agents.filter((a) => a.driver !== 'api-provider' && a.runnable).length;
        const apiReady = agents.filter((a) => a.driver === 'api-provider' && a.runnable).length;
        const totalModels = agents.reduce((acc, a) => acc + (a.availableModels?.length || 0), 0);
        const topNames = agents
          .filter((a) => a.runnable && (a.availableModels?.length || 0) > 0)
          .slice(0, 6)
          .map((a) => a.name);

        // Step 2: Scan real tasks inside EVERY discovered local Agent (offline disk readers + VeloSwarm runs)
        const pendingFleets: ScannedPendingFleetItem[] = [];
        const agentTasks: ScannedAgentTaskItem[] = [];
        const isInternalBoilerplate = (title: string): boolean =>
          /^###\s*【本岗职责边界锁|^You are executing a focused|^You are building the\b|^\[COORDINATOR WAKEUP/i.test(
            title.trim()
          );

        const extHistory = scanExternalAgentHistory({
          refresh: forceRefresh,
          limit: 2000,
          registeredWorkspaces: workspaces.map((w) => ({ id: w.id, basePath: w.basePath })),
        });
        for (const s of extHistory.sessions || []) {
          const cleanTitle = String(s.title || '').trim();
          if (!cleanTitle || isInternalBoilerplate(cleanTitle)) continue;
          const tid = `ext:${s.agentId}:${s.sessionId || s.id}`;
          let matchedWsId: string | undefined;
          if (s.projectPath) {
            try {
              matchedWsId = wsByRealPath.get(fs.realpathSync(s.projectPath));
            } catch {
              matchedWsId = wsByRealPath.get(path.resolve(s.projectPath));
            }
          }
          const grp = groupByTaskId.get(tid);
          agentTasks.push({
            id: tid,
            agentId: s.agentId,
            agentName: s.agentName,
            title: cleanTitle.slice(0, 120),
            projectName: s.projectName || '未绑定目录',
            projectPath: s.projectPath || '',
            projectExists: Boolean(s.projectExists),
            lastRunAt: s.updatedAt,
            summary: (s.lastAssistantSummary || s.lastUserPrompt || '').slice(0, 140) || undefined,
            kind: 'external-session',
            workspaceId: matchedWsId,
            groupId: grp?.id,
            groupName: grp?.name,
            adopted: Boolean(grp || matchedWsId),
          });
        }

        for (const extra of scanAdditionalOfflineAgentSessions(os.homedir())) {
          const grp = groupByTaskId.get(extra.id);
          let matchedWsId: string | undefined;
          if (extra.projectPath) {
            try {
              matchedWsId = wsByRealPath.get(fs.realpathSync(extra.projectPath));
            } catch {
              matchedWsId = wsByRealPath.get(path.resolve(extra.projectPath));
            }
          }
          agentTasks.push({
            ...extra,
            workspaceId: matchedWsId,
            groupId: grp?.id,
            groupName: grp?.name,
            adopted: Boolean(grp || matchedWsId),
          });
        }

        for (const ws of workspaces) {
          const rt = this.registry.getRuntime(ws.id);
          if (!rt) continue;
          const runs = this.fleetManager.listRuns(rt).runs || [];
          for (const run of runs) {
            const totalCount = (run.workers || []).length;
            const doneCount = (run.workers || []).filter((w) => w.status === 'done').length;
            const updatedAt = run.updatedAt || run.createdAt;
            const tid = `fleet:${ws.id}:${run.id}`;
            const grp = groupByTaskId.get(tid);
            agentTasks.push({
              id: tid,
              agentId: 'veloswarm',
              agentName: 'VeloSwarm',
              title: (run.title || run.objective || '协同战役').slice(0, 120),
              projectName: ws.name,
              projectPath: ws.basePath,
              projectExists: true,
              lastRunAt: updatedAt,
              summary: `进度 ${doneCount}/${totalCount} · 状态 ${run.status}`,
              kind: 'fleet-run',
              workspaceId: ws.id,
              runId: run.id,
              groupId: grp?.id,
              groupName: grp?.name,
              adopted: true,
            });
            if (run.status !== 'completed') {
              pendingFleets.push({
                workspaceId: ws.id,
                workspaceName: ws.name,
                runId: run.id,
                title: run.title || run.objective.slice(0, 48),
                status: run.status,
                doneCount,
                totalCount,
                updatedAt,
              });
            }
          }
        }

        agentTasks.sort((a, b) => Date.parse(b.lastRunAt) - Date.parse(a.lastRunAt));

        // Assemble Step 1 hostAgents summary: ONLY include Agents with real scanned tasks (taskCount > 0),
        // and accurately distinguish running vs closed-installed vs uninstalled-residual history (e.g. DSH).
        const installedIds = detectInstalledExtraHostAgents(os.homedir());
        installedIds.add('veloswarm');
        const modelCountByAgent = new Map<string, number>();
        for (const a of agents) {
          if (a.driver === 'api-provider') continue;
          if (a.runnable || a.binaryPath || a.appPath) {
            installedIds.add(a.id);
          }
          if (a.availableModels?.length) {
            modelCountByAgent.set(a.id, a.availableModels.length);
          }
        }

        const hostAgentMap = new Map<string, ScannedHostAgent>();
        const projectsPerAgent = new Map<string, Set<string>>();
        for (const t of agentTasks) {
          let ha = hostAgentMap.get(t.agentId);
          if (!ha) {
            const runningNow = runningSet.has(t.agentId);
            const installed = runningNow || installedIds.has(t.agentId);
            ha = {
              agentId: t.agentId,
              agentName: t.agentName,
              installed,
              runningNow,
              presence: runningNow ? 'running' : installed ? 'installed' : 'residual',
              taskCount: 0,
              projectCount: 0,
              modelCount: modelCountByAgent.get(t.agentId),
            };
            hostAgentMap.set(t.agentId, ha);
            projectsPerAgent.set(t.agentId, new Set<string>());
          }
          ha.taskCount += 1;
          const projKey = t.projectPath
            ? path.resolve(t.projectPath)
            : t.projectName && t.projectName !== '未绑定目录'
              ? `name:${t.projectName}`
              : '';
          if (projKey) {
            projectsPerAgent.get(t.agentId)!.add(projKey);
            ha.projectCount = projectsPerAgent.get(t.agentId)!.size;
          }
          if (!ha.latestRunAt || Date.parse(t.lastRunAt) > Date.parse(ha.latestRunAt)) {
            ha.latestRunAt = t.lastRunAt;
          }
        }
        const hostAgents = Array.from(hostAgentMap.values())
          .filter((a) => a.taskCount > 0)
          .sort((a, b) => {
            if (b.taskCount !== a.taskCount) return b.taskCount - a.taskCount;
            return (b.runningNow ? 1 : 0) - (a.runningNow ? 1 : 0);
          });

        const report = scanLocalActiveWork({
          registeredWorkspaces: workspaces.map((w) => ({
            id: w.id,
            name: w.name,
            basePath: w.basePath,
            kind: w.kind,
          })),
          hostAgents,
          agentTasks,
          groups,
          pendingFleets,
          aiSummary: { cliReady, apiReady, totalModels, topNames },
        });
        writeJson(res, 200, report, corsOrigin);
        return;
      }
      if (pathname === '/v1/work/groups' && method === 'GET') {
        writeJson(res, 200, { groups: this.loadWorkTaskGroups() }, corsOrigin);
        return;
      }
      if (pathname.startsWith('/v1/work/groups/') && method === 'DELETE') {
        const groupId = decodeParam(pathname.slice('/v1/work/groups/'.length));
        const next = this.loadWorkTaskGroups().filter((g) => g.id !== groupId);
        this.saveWorkTaskGroups(next);
        writeJson(res, 200, { ok: true, groups: next }, corsOrigin);
        return;
      }
      if (pathname === '/v1/work/adopt' && method === 'POST') {
        const body = await readJsonBody<WorkAdoptRequest>(req);
        const adopted: WorkAdoptResponse['adopted'] = [];
        const skipped: WorkAdoptResponse['skipped'] = [];
        const pathSet = new Set<string>();
        for (const rawPath of body?.paths || []) {
          const trimmed = String(rawPath || '').trim();
          if (trimmed) pathSet.add(trimmed);
        }
        for (const t of body?.tasks || []) {
          const tp = String(t?.projectPath || '').trim();
          if (tp && fs.existsSync(tp) && fs.statSync(tp).isDirectory()) {
            pathSet.add(tp);
          }
        }
        for (const rawPath of pathSet) {
          const abs = path.resolve(rawPath);
          if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
            skipped.push({ path: rawPath, reason: '目录不存在' });
            continue;
          }
          try {
            const hasObsidian = fs.existsSync(path.join(abs, '.obsidian'));
            const hasGit = fs.existsSync(path.join(abs, '.git'));
            const ws = this.registry.registerWorkspace({
              basePath: abs,
              name: path.basename(abs),
              kind: hasObsidian ? 'obsidian-vault' : hasGit ? 'vscode' : 'folder',
            });
            adopted.push({ workspaceId: ws.id, name: ws.name, path: ws.basePath });
          } catch (err) {
            skipped.push({ path: abs, reason: err instanceof Error ? err.message : String(err) });
          }
        }
        if (body?.createNew?.name) {
          const rawName = String(body.createNew.name).trim().replace(/[/\\]+/g, '-');
          if (rawName && rawName !== '.' && rawName !== '..' && !rawName.includes('..')) {
            const parentAbs = path.resolve(
              String(body.createNew.parentDir || '').trim() || path.join(os.homedir(), 'Documents')
            );
            if (fs.existsSync(parentAbs) && fs.statSync(parentAbs).isDirectory()) {
              const targetAbs = path.resolve(parentAbs, rawName);
              if (targetAbs.startsWith(parentAbs + path.sep)) {
                fs.mkdirSync(targetAbs, { recursive: true });
                const readmePath = path.join(targetAbs, 'README.md');
                if (!fs.existsSync(readmePath)) {
                  fs.writeFileSync(readmePath, `# ${rawName}\n\n由 VeloSwarm 总管家创建的本地工作仓。\n`, 'utf-8');
                }
                try {
                  execFileSync('git', ['init', '-b', 'main'], { cwd: targetAbs, stdio: 'ignore' });
                } catch {
                  // git init optional
                }
                const ws = this.registry.registerWorkspace({
                  basePath: targetAbs,
                  name: rawName,
                  kind: 'vscode',
                });
                adopted.push({ workspaceId: ws.id, name: ws.name, path: ws.basePath, createdNew: true });
              }
            } else {
              skipped.push({ path: parentAbs, reason: '父目录不存在' });
            }
          }
        }

        // Persist user folder grouping when newGroupName or groupId is supplied
        let groups = this.loadWorkTaskGroups();
        let targetGroup: WorkTaskGroup | undefined;
        const incomingTasks: WorkTaskGroupEntry[] = Array.isArray(body?.tasks) ? body.tasks : [];
        const cleanNewGroup = String(body?.newGroupName || '').trim();
        const targetGroupId = String(body?.groupId || '').trim();
        if (cleanNewGroup || (targetGroupId && incomingTasks.length > 0)) {
          const nowIso = new Date().toISOString();
          if (cleanNewGroup) {
            const existingByName = groups.find((g) => g.name === cleanNewGroup);
            if (existingByName) {
              targetGroup = existingByName;
            } else {
              targetGroup = {
                id: `grp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
                name: cleanNewGroup,
                createdAt: nowIso,
                updatedAt: nowIso,
                items: [],
              };
              groups = [targetGroup, ...groups];
            }
          } else if (targetGroupId) {
            targetGroup = groups.find((g) => g.id === targetGroupId);
          }
          if (targetGroup && incomingTasks.length > 0) {
            const wsByPath = new Map(adopted.map((a) => [path.resolve(a.path), a.workspaceId]));
            const byId = new Map(targetGroup.items.map((it) => [it.id, it]));
            for (const item of incomingTasks) {
              if (!item?.id) continue;
              const resolvedWs =
                item.workspaceId ||
                (item.projectPath ? wsByPath.get(path.resolve(item.projectPath)) : undefined);
              byId.set(item.id, { ...item, workspaceId: resolvedWs });
            }
            targetGroup.items = Array.from(byId.values()).sort(
              (a, b) => Date.parse(b.lastRunAt) - Date.parse(a.lastRunAt)
            );
            targetGroup.updatedAt = nowIso;
          }
          this.saveWorkTaskGroups(groups);
        }

        writeJson(
          res,
          200,
          { ok: true, adopted, skipped, group: targetGroup, groups } as WorkAdoptResponse,
          corsOrigin
        );
        return;
      }

      // 6. Workspaces collection & Privacy Vault
      if (pathname === '/v1/workspaces' && method === 'GET') {
        const workspaces = this.registry.listWorkspaces((id) =>
          this.wsServer.countClientsForWorkspace(id)
        );
        const privacyVault = this.registry.getPrivacyVaultStatus();
        writeJson(res, 200, { workspaces, privacyVault }, corsOrigin);
        return;
      }
      if ((pathname === '/v1/workspaces' || pathname === '/v1/workspaces/register') && method === 'POST') {
        const body = await readJsonBody<RegisterWorkspaceRequest>(req);
        const workspace = this.registry.registerWorkspace(body);
        writeJson(res, 200, { workspace, privacyVault: this.registry.getPrivacyVaultStatus() }, corsOrigin);
        return;
      }
      if (pathname === '/v1/workspaces/create-demo' && method === 'POST') {
        const demoRoot = path.join(os.homedir(), 'VeloSwarm-Demo');
        const srcDir = path.join(demoRoot, 'src');
        fs.mkdirSync(srcDir, { recursive: true });
        const readmePath = path.join(demoRoot, 'README.md');
        if (!fs.existsSync(readmePath)) {
          fs.writeFileSync(
            readmePath,
            [
              '# VeloSwarm Demo Project',
              '',
              'A clean sandbox repository created by VeloSwarm onboarding.',
              '',
              '## Try These Flows',
              '- Run a **Model Arena** task to add a new helper function to `src/calc.ts` and compare diffs.',
              '- Ask **Chat** to explain `src/calc.ts` or launch a multi-agent review team.',
              '- Run `node --test src/calc.test.mjs` to verify changes locally.',
            ].join('\n'),
            'utf-8'
          );
        }
        const calcPath = path.join(srcDir, 'calc.ts');
        if (!fs.existsSync(calcPath)) {
          fs.writeFileSync(
            calcPath,
            [
              'export function add(a: number, b: number): number {',
              '  return a + b;',
              '}',
              '',
              'export function clamp(value: number, min: number, max: number): number {',
              '  if (min > max) throw new Error("min cannot exceed max");',
              '  return Math.min(max, Math.max(min, value));',
              '}',
              '',
              'export function average(nums: number[]): number {',
              '  if (nums.length === 0) return 0;',
              '  return nums.reduce((acc, n) => acc + n, 0) / nums.length;',
              '}',
            ].join('\n'),
            'utf-8'
          );
        }
        const testPath = path.join(srcDir, 'calc.test.mjs');
        if (!fs.existsSync(testPath)) {
          fs.writeFileSync(
            testPath,
            [
              "import assert from 'node:assert/strict';",
              "import { test } from 'node:test';",
              '',
              "test('demo sanity check', () => {",
              '  assert.equal(2 + 2, 4);',
              '});',
            ].join('\n'),
            'utf-8'
          );
        }
        let gitInitialized = fs.existsSync(path.join(demoRoot, '.git'));
        if (!gitInitialized) {
          try {
            execFileSync('git', ['init'], { cwd: demoRoot, stdio: 'pipe', timeout: 5000 });
            execFileSync('git', ['config', 'user.email', 'demo@veloswarm.local'], { cwd: demoRoot, stdio: 'pipe', timeout: 5000 });
            execFileSync('git', ['config', 'user.name', 'VeloSwarm Demo'], { cwd: demoRoot, stdio: 'pipe', timeout: 5000 });
            execFileSync('git', ['add', '.'], { cwd: demoRoot, stdio: 'pipe', timeout: 5000 });
            execFileSync('git', ['commit', '-m', 'chore: init VeloSwarm demo workspace'], { cwd: demoRoot, stdio: 'pipe', timeout: 5000 });
            gitInitialized = true;
          } catch {
            // Non-fatal if git is unavailable
          }
        }
        const workspace = this.registry.registerWorkspace({
          basePath: demoRoot,
          name: 'VeloSwarm Demo',
          kind: 'folder',
        });
        writeJson(
          res,
          200,
          {
            ok: true,
            workspace,
            path: demoRoot,
            gitInitialized,
            privacyVault: this.registry.getPrivacyVaultStatus(),
          },
          corsOrigin
        );
        return;
      }
      if (pathname === '/v1/remote/status' && method === 'GET') {
        const host = parsedUrl.searchParams.get('host') || undefined;
        writeJson(res, 200, { ok: true, remote: this.mobileRemote.getStatus(host) }, corsOrigin);
        return;
      }
      if (pathname === '/v1/remote/start' && method === 'POST') {
        const body = await readJsonBody<{ port?: number; host?: string }>(req);
        const remote = await this.mobileRemote.start(
          typeof body?.port === 'number' && Number.isInteger(body.port) && body.port >= 0
            ? body.port
            : undefined
        );
        const status = body?.host ? this.mobileRemote.getStatus(body.host) : remote;
        writeJson(res, 200, { ok: true, remote: status }, corsOrigin);
        return;
      }
      if (pathname === '/v1/remote/stop' && method === 'POST') {
        const remote = await this.mobileRemote.stop();
        writeJson(res, 200, { ok: true, remote }, corsOrigin);
        return;
      }
      if (pathname === '/v1/remote/rotate-token' && method === 'POST') {
        const body = await readJsonBody<{ host?: string }>(req);
        this.mobileRemote.rotateToken();
        writeJson(res, 200, { ok: true, remote: this.mobileRemote.getStatus(body?.host) }, corsOrigin);
        return;
      }
      if (pathname === '/v1/diagnostics/export' && method === 'GET') {
        const caps = await detectRuntimeCapabilities();
        const discovery = this.cachedAgentDiscovery || (await this.getDiscoveredAgentsSnapshot(undefined, false).catch(() => null));
        const gwHealth = this.modelGateway.getHealth();
        const report = {
          generatedAt: new Date().toISOString(),
          product: 'VeloSwarm',
          daemonVersion: DAEMON_VERSION,
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          platform: process.platform,
          arch: process.arch,
          nodeVersion: process.version,
          uptimeMs: Math.max(0, Date.now() - this.startedAtMs),
          workspaceCount: this.registry.count(),
          vaultConfigured: this.vault.exists,
          vaultUnlocked: this.vault.isUnlocked,
          gatewayHealthy: Boolean(gwHealth?.ok),
          gatewayPoolCount: this.modelGateway.getPublicPools().length,
          runtimeCapabilities: {
            egoBrowser: Boolean(caps.egoBrowser),
            cuaCli: Boolean(caps.cuaCli),
            cuaDriver: Boolean(caps.cuaDriver),
            desktopDriver: Boolean(caps.desktopDriver),
            sandbox: Boolean(caps.sandbox),
          },
          discoveredAgents: (discovery?.agents || []).map((a) => ({
            id: a.id,
            name: a.name,
            driver: a.driver,
            tier: a.tier,
            runnable: Boolean(a.runnable),
            healthStatus: a.liveHealth?.status || 'untested',
          })),
          redactionNotice:
            'All API keys, tokens, passwords, workspace paths, and private project names have been excluded from this diagnostics export.',
        };
        writeJson(res, 200, { ok: true, report }, corsOrigin);
        return;
      }
      if (pathname === '/v1/privacy-vault/status' && method === 'GET') {
        writeJson(res, 200, this.registry.getPrivacyVaultStatus(), corsOrigin);
        return;
      }
      if (pathname === '/v1/privacy-vault/setup' && method === 'POST') {
        const body = await readJsonBody<PrivacyVaultSetupRequest>(req);
        const status = this.registry.setupPrivacyVault(body?.password, body?.currentPassword);
        writeJson(res, 200, { ...status, ok: true, privacyVault: status }, corsOrigin);
        return;
      }
      if (pathname === '/v1/privacy-vault/lock' && method === 'POST') {
        const status = this.registry.lockPrivacyVault();
        writeJson(res, 200, { ...status, ok: true, privacyVault: status }, corsOrigin);
        return;
      }
      if (pathname === '/v1/privacy-vault/unlock' && method === 'POST') {
        const body = await readJsonBody<PrivacyVaultUnlockRequest>(req);
        const unlocked = this.registry.unlockPrivacyVault(body?.password);
        if (!unlocked) {
          throw new DaemonHttpError(401, 'INVALID_VAULT_PASSWORD', 'Invalid privacy vault password.');
        }
        const privacyVault = this.registry.getPrivacyVaultStatus();
        const workspaces = this.registry.listWorkspaces((id) =>
          this.wsServer.countClientsForWorkspace(id)
        );
        writeJson(res, 200, { ok: true, privacyVault, workspaces }, corsOrigin);
        return;
      }

      // 6a2. VeloVault: zero-knowledge local credential vault (encrypted at rest)
      if (pathname === '/v1/vault/status' && method === 'GET') {
        const status: VaultStatusResponse = this.getVaultStatusWithSettings();
        writeJson(res, 200, { vault: status }, corsOrigin);
        return;
      }
      if (pathname === '/v1/vault/favicon' && method === 'GET') {
        const domain = String(parsedUrl.searchParams.get('domain') || '').trim();
        const icon = await this.resolveSiteFavicon(domain);
        if (!icon) {
          writeJson(res, 404, { error: 'Favicon not available', code: 'FAVICON_NOT_FOUND' }, corsOrigin);
          return;
        }
        const headers: Record<string, string> = {
          'Content-Type': icon.contentType,
          'Content-Length': String(icon.data.byteLength),
          'Cache-Control': 'public, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
        };
        if (corsOrigin) headers['Access-Control-Allow-Origin'] = corsOrigin;
        res.writeHead(200, headers);
        res.end(icon.data);
        return;
      }
      if (pathname === '/v1/vault/settings' && method === 'POST') {
        const body = await readJsonBody<VaultSettingsUpdateRequest>(req);
        this.saveVaultAutoLockMinutes(Number(body?.autoLockMinutes ?? 30));
        this.touchVaultActivity();
        writeJson(res, 200, { ok: true, vault: this.getVaultStatusWithSettings() }, corsOrigin);
        return;
      }
      if (pathname === '/v1/vault/health' && method === 'GET') {
        this.touchVaultActivity();
        const report = this.vault.analyzeHealth();
        writeJson(res, 200, report, corsOrigin);
        return;
      }
      if (pathname === '/v1/vault/audit' && method === 'GET') {
        const limitRaw = Number(parsedUrl.searchParams.get('limit') || 100);
        const limit = Number.isFinite(limitRaw) ? Math.max(10, Math.min(200, Math.round(limitRaw))) : 100;
        writeJson(res, 200, { events: this.vault.listAudit(limit) }, corsOrigin);
        return;
      }
      if (pathname === '/v1/vault/export' && method === 'POST') {
        this.touchVaultActivity();
        const body = await readJsonBody<VaultExportRequest>(req);
        const masterPassword = String(body?.masterPassword || '');
        const format =
          body?.format === 'encrypted-backup'
            ? 'encrypted-backup'
            : body?.format === 'csv'
              ? 'csv'
              : 'bitwarden-json';
        if (!masterPassword) {
          throw new DaemonHttpError(400, 'MASTER_PASSWORD_REQUIRED', '请输入主密码以验证导出权限');
        }
        if (!this.vault.verifyMasterPassword(masterPassword)) {
          throw new DaemonHttpError(401, 'INVALID_VAULT_PASSWORD', '主密码校验失败，已拒绝导出');
        }
        const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        let content = '';
        let entryCount = 0;
        let filename = '';
        let formatLabel = 'Bitwarden JSON';
        if (format === 'encrypted-backup') {
          const exp = this.vault.exportEncryptedBackup(masterPassword);
          content = exp.raw;
          entryCount = exp.entryCount;
          filename = `velovault-backup-${stamp}.enc`;
          formatLabel = 'AES-256-GCM 加密备份';
        } else if (format === 'csv') {
          const exp = this.vault.exportCsv(masterPassword);
          content = exp.csv;
          entryCount = exp.entryCount;
          filename = `velovault-export-${stamp}.csv`;
          formatLabel = 'Excel / Chrome 通用 CSV';
        } else {
          const exp = this.vault.exportBitwardenJson(masterPassword);
          content = exp.json;
          entryCount = exp.entryCount;
          filename = `velovault-export-${stamp}.json`;
          formatLabel = 'Bitwarden JSON';
        }
        this.vault.recordAudit({
          actor: 'human',
          action: 'export',
          detail: `导出全量密码库（${formatLabel}，共 ${entryCount} 条，指纹验证：${body?.biometricVerified ? '已通过' : '仅主密码'}）`,
        });
        const respBody: VaultExportResponse = {
          ok: true,
          filename,
          content,
          entryCount,
          format,
        };
        writeJson(res, 200, respBody, corsOrigin);
        return;
      }
      if (pathname === '/v1/vault/restore/encrypted' && method === 'POST') {
        this.touchVaultActivity();
        const body = await readJsonBody<VaultEncryptedRestoreRequest>(req);
        const backupContent = String(body?.backupContent || '').trim();
        const backupPassword = String(body?.backupPassword || '');
        if (!backupContent) {
          throw new DaemonHttpError(400, 'BACKUP_CONTENT_REQUIRED', '请先选择 VeloVault .enc 加密备份文件');
        }
        if (!backupPassword) {
          throw new DaemonHttpError(400, 'BACKUP_PASSWORD_REQUIRED', '请输入该加密备份对应的主密码');
        }
        const result = this.vault.restoreEncryptedBackup(backupContent, backupPassword);
        this.vault.recordAudit({
          actor: 'human',
          action: 'unlock',
          detail: `从 .enc 加密备份恢复：新增 ${result.imported} 条，跳过 ${result.skipped} 条重复项`,
        });
        const respBody: VaultEncryptedRestoreResponse = {
          ok: true,
          imported: result.imported,
          skipped: result.skipped,
          vault: this.getVaultStatusWithSettings(),
        };
        writeJson(res, 200, respBody, corsOrigin);
        return;
      }
      if (pathname === '/v1/fleet/capabilities' && method === 'GET') {
        writeJson(res, 200, { capabilities: this.resolveFleetCapabilities() }, corsOrigin);
        return;
      }
      if (pathname === '/v1/vault/init' && method === 'POST') {
        const body = await readJsonBody<{ password: string }>(req);
        this.vault.init(String(body?.password || ''));
        this.touchVaultActivity();
        this.vault.recordAudit({ actor: 'human', action: 'unlock', detail: '首次创建并解锁本地 VeloVault 密码库' });
        writeJson(res, 200, { ok: true, vault: this.getVaultStatusWithSettings() }, corsOrigin);
        return;
      }
      if (pathname === '/v1/vault/unlock' && method === 'POST') {
        const body = await readJsonBody<VaultUnlockRequest>(req);
        const unlocked = this.vault.unlock(String(body?.password || ''));
        if (!unlocked) {
          throw new DaemonHttpError(401, 'INVALID_VAULT_PASSWORD', '主密码错误，请重试');
        }
        this.touchVaultActivity();
        this.vault.recordAudit({ actor: 'human', action: 'unlock', detail: '主密码验证通过，密码库已解锁' });
        writeJson(res, 200, { ok: true, vault: this.getVaultStatusWithSettings() }, corsOrigin);
        return;
      }
      if (pathname === '/v1/vault/lock' && method === 'POST') {
        this.vault.lock();
        this.vault.recordAudit({ actor: 'human', action: 'lock', detail: '手动锁定密码库，内存密钥已清零' });
        writeJson(res, 200, { ok: true, vault: this.getVaultStatusWithSettings() }, corsOrigin);
        return;
      }
      if (pathname === '/v1/vault/entries' && method === 'GET') {
        this.touchVaultActivity();
        const query = String(parsedUrl.searchParams.get('q') || '').trim();
        const entries: VaultEntryMeta[] = this.vault.lookup(query);
        writeJson(res, 200, { entries }, corsOrigin);
        return;
      }
      if (pathname === '/v1/vault/entries' && method === 'POST') {
        this.touchVaultActivity();
        const body = await readJsonBody<VaultEntryUpsertRequest>(req);
        const entry = this.vault.addEntry(body || {});
        writeJson(res, 200, { ok: true, entry: this.vault.listEntries().find((e) => e.entryId === entry.id) }, corsOrigin);
        return;
      }
      const vaultEntryMatch = pathname.match(/^\/v1\/vault\/entries\/([^/]+)$/);
      if (vaultEntryMatch && method === 'PUT') {
        this.touchVaultActivity();
        const entryId = decodeParam(vaultEntryMatch[1]);
        const body = await readJsonBody<VaultEntryUpsertRequest>(req);
        const entry = this.vault.updateEntry(entryId, body || {});
        writeJson(res, 200, { ok: true, entry: this.vault.listEntries().find((e) => e.entryId === entry.id) }, corsOrigin);
        return;
      }
      if (vaultEntryMatch && method === 'DELETE') {
        this.touchVaultActivity();
        const entryId = decodeParam(vaultEntryMatch[1]);
        const deleted = this.vault.deleteEntry(entryId);
        if (!deleted) {
          throw new DaemonHttpError(404, 'VAULT_ENTRY_NOT_FOUND', `Vault entry not found: ${entryId}`);
        }
        writeJson(res, 200, { ok: true, entryId }, corsOrigin);
        return;
      }
      const vaultRevealMatch = pathname.match(/^\/v1\/vault\/entries\/([^/]+)\/reveal$/);
      if (vaultRevealMatch && method === 'GET') {
        this.touchVaultActivity();
        const entryId = decodeParam(vaultRevealMatch[1]);
        const entry = this.vault.revealEntry(entryId);
        if (!entry) {
          throw new DaemonHttpError(404, 'VAULT_ENTRY_NOT_FOUND', `Vault entry not found: ${entryId}`);
        }
        this.vault.recordAudit({
          actor: 'human',
          action: 'reveal',
          entryId: entry.id,
          entryTitle: entry.title,
          detail: `在桌面端查看或复制条目「${entry.title}」的凭据详情`,
        });
        const body: VaultEntryRevealResponse = {
          entryId: entry.id,
          title: entry.title,
          category: entry.category,
          domains: entry.domains,
          username: entry.username,
          password: entry.password,
          totpSecret: entry.totpSecret,
          riskLevel: entry.riskLevel,
          agentAccess: resolveAgentAccess(entry),
          apiProvider: entry.apiProvider,
          apiBaseUrl: entry.apiBaseUrl,
          apiProtocol: entry.apiProtocol,
          apiModel: entry.apiModel,
          apiKeyCheck: entry.apiKeyCheck,
          notes: entry.notes,
          updatedAt: entry.updatedAt,
        };
        writeJson(res, 200, body, corsOrigin);
        return;
      }
      const vaultTotpMatch = pathname.match(/^\/v1\/vault\/entries\/([^/]+)\/totp$/);
      if (vaultTotpMatch && method === 'GET') {
        this.touchVaultActivity();
        const entryId = decodeParam(vaultTotpMatch[1]);
        const totp = this.vault.totpFor(entryId);
        if (!totp) {
          throw new DaemonHttpError(404, 'VAULT_TOTP_NOT_FOUND', `Entry has no TOTP secret: ${entryId}`);
        }
        const body: VaultTotpResponse = {
          entryId,
          code: totp.code,
          expiresAtMs: totp.expiresAtMs,
        };
        writeJson(res, 200, body, corsOrigin);
        return;
      }
      const vaultVerifyKeyMatch = pathname.match(/^\/v1\/vault\/entries\/([^/]+)\/verify-key$/);
      if (vaultVerifyKeyMatch && method === 'POST') {
        this.touchVaultActivity();
        const entryId = decodeParam(vaultVerifyKeyMatch[1]);
        const entry = this.vault.getEntry(entryId);
        if (!entry) {
          throw new DaemonHttpError(404, 'VAULT_ENTRY_NOT_FOUND', `Vault entry not found: ${entryId}`);
        }
        const rawText = (await readBodyText(req)).trim();
        let deepTest = false;
        if (rawText) {
          try {
            const parsed = JSON.parse(rawText) as { deepTest?: boolean };
            deepTest = Boolean(parsed?.deepTest);
          } catch {
            // ignore optional body
          }
        }
        const baseUrl = entry.apiBaseUrl || (entry.domains[0] ? `https://${entry.domains[0]}` : '');
        const check = await verifyAiApiKey({
          apiKey: entry.password,
          apiBaseUrl: baseUrl,
          apiProtocol: entry.apiProtocol,
          apiProvider: entry.apiProvider,
          apiModel: entry.apiModel,
          deepTest,
        });
        this.vault.recordApiKeyCheck(entry.id, check);
        this.vault.recordAudit({
          actor: 'human',
          action: 'key_verify',
          entryId: entry.id,
          entryTitle: entry.title,
          hostname: urlHostname(baseUrl) || undefined,
          detail: `${deepTest ? '深度' : ''}验证 AI API Key「${entry.title}」：${check.detail}`,
        });
        const resp: VaultVerifyApiKeyResponse = {
          ok: check.status === 'alive',
          entryId: entry.id,
          title: entry.title,
          check,
        };
        writeJson(res, 200, resp, corsOrigin);
        return;
      }
      if (pathname === '/v1/vault/verify-keys' && method === 'POST') {
        this.touchVaultActivity();
        const rawText = (await readBodyText(req)).trim();
        let entryIds: string[] | null = null;
        let deepTest = false;
        if (rawText) {
          try {
            const parsed = JSON.parse(rawText) as { entryIds?: string[]; deepTest?: boolean };
            if (Array.isArray(parsed?.entryIds) && parsed.entryIds.length > 0) {
              entryIds = parsed.entryIds.map((x) => String(x));
            }
            deepTest = Boolean(parsed?.deepTest);
          } catch {
            // ignore optional body
          }
        }
        const targets = this.vault
          .listEntries()
          .filter((e) => (entryIds ? entryIds.includes(e.entryId) : e.category === 'api_key'));

        const results: VaultVerifyApiKeyResponse[] = new Array(targets.length);
        let cursor = 0;
        const concurrency = Math.min(4, Math.max(1, targets.length));
        const runWorker = async () => {
          while (cursor < targets.length) {
            const idx = cursor++;
            const meta = targets[idx];
            const full = this.vault.getEntry(meta.entryId);
            if (!full) continue;
            const baseUrl = full.apiBaseUrl || (full.domains[0] ? `https://${full.domains[0]}` : '');
            const check = await verifyAiApiKey({
              apiKey: full.password,
              apiBaseUrl: baseUrl,
              apiProtocol: full.apiProtocol,
              apiProvider: full.apiProvider,
              apiModel: full.apiModel,
              deepTest,
            });
            this.vault.recordApiKeyCheck(full.id, check);
            results[idx] = {
              ok: check.status === 'alive',
              entryId: full.id,
              title: full.title,
              check,
            };
          }
        };
        await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
        const cleanResults = results.filter(Boolean);
        let alive = 0;
        let invalid = 0;
        let quotaExceeded = 0;
        let rateLimited = 0;
        let unreachable = 0;
        for (const r of cleanResults) {
          if (r.check.status === 'alive') alive += 1;
          else if (r.check.status === 'invalid') invalid += 1;
          else if (r.check.status === 'quota_exceeded') quotaExceeded += 1;
          else if (r.check.status === 'rate_limited') rateLimited += 1;
          else unreachable += 1;
        }
        this.vault.recordAudit({
          actor: 'human',
          action: 'key_verify',
          detail: `批量验证 ${cleanResults.length} 个 AI API Key：存活 ${alive}，余额不足 ${quotaExceeded}，限流 ${rateLimited}，失效 ${invalid}，不可达 ${unreachable}`,
        });
        const resp: VaultVerifyAllApiKeysResponse = {
          total: cleanResults.length,
          alive,
          invalid,
          quotaExceeded,
          rateLimited,
          unreachable,
          results: cleanResults,
        };
        writeJson(res, 200, resp, corsOrigin);
        return;
      }
      if (pathname === '/v1/vault/sync-from-gateway' && method === 'POST') {
        this.touchVaultActivity();
        const pools = this.modelGateway.getPoolsInternal();
        const existingEntries = this.vault.listEntries();
        const existingSignatures = new Set<string>();
        for (const m of existingEntries) {
          if (m.category !== 'api_key') continue;
          const full = this.vault.getEntry(m.entryId);
          if (!full) continue;
          const base = String(full.apiBaseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
          existingSignatures.add(`${base}\0${full.password.trim()}`);
        }
        let imported = 0;
        let skipped = 0;
        for (const pool of pools) {
          for (const ch of pool.channels) {
            const key = String(ch.apiKey || '').trim();
            const baseUrl = String(ch.baseUrl || '').trim();
            if (!key || !baseUrl) {
              skipped += 1;
              continue;
            }
            const sig = `${baseUrl.replace(/\/+$/, '').toLowerCase()}\0${key}`;
            if (existingSignatures.has(sig)) {
              skipped += 1;
              continue;
            }
            existingSignatures.add(sig);
            const provider = inferProviderFromUrl(baseUrl);
            const protocol = ch.protocol === 'anthropic' ? 'anthropic' : inferProtocolFromUrl(baseUrl, provider);
            const host = urlHostname(baseUrl);
            this.vault.addEntry({
              title: ch.name || `${provider.toUpperCase()} API Key`,
              category: 'api_key',
              domains: host ? [host] : [],
              username: ch.defaultModel || '',
              password: key,
              riskLevel: 'normal',
              agentAccess: 'allow',
              apiProvider: provider,
              apiBaseUrl: baseUrl,
              apiProtocol: protocol,
              apiModel: ch.defaultModel || undefined,
              notes: `从模型网关「${pool.name}」导入`,
            });
            imported += 1;
          }
        }
        const resp: VaultSyncFromGatewayResponse = { imported, skipped };
        writeJson(res, 200, resp, corsOrigin);
        return;
      }
      const vaultPushGatewayMatch = pathname.match(/^\/v1\/vault\/entries\/([^/]+)\/push-to-gateway$/);
      if (vaultPushGatewayMatch && method === 'POST') {
        this.touchVaultActivity();
        const entryId = decodeParam(vaultPushGatewayMatch[1]);
        const entry = this.vault.getEntry(entryId);
        if (!entry) {
          throw new DaemonHttpError(404, 'VAULT_ENTRY_NOT_FOUND', `Vault entry not found: ${entryId}`);
        }
        if (entry.category !== 'api_key') {
          throw new DaemonHttpError(400, 'NOT_API_KEY', '仅 API 密钥类条目可推送至模型网关。');
        }
        const baseUrl = String(entry.apiBaseUrl || '').trim();
        if (!baseUrl || !entry.password.trim()) {
          throw new DaemonHttpError(400, 'INCOMPLETE_API_KEY', '该条目缺少 API Base URL 或密钥。');
        }
        const protocol: ModelGatewayProtocol = entry.apiProtocol === 'anthropic' ? 'anthropic' : 'openai';
        const channelId = `vault-${entry.id.replace(/[^a-zA-Z0-9_-]/g, '')}`;
        const merged = this.modelGateway.mergeChannelsIntoDefaultPool([
          {
            id: channelId,
            name: entry.title,
            protocol,
            baseUrl,
            apiKey: entry.password.trim(),
            defaultModel: entry.apiModel || entry.apiKeyCheck?.sampleModels?.[0] || undefined,
            priority: 10,
            enabled: true,
          },
        ]);
        const resp: VaultPushToGatewayResponse = {
          ok: true,
          poolId: merged.poolId,
          channelId,
          channelName: entry.title,
        };
        writeJson(res, 200, resp, corsOrigin);
        return;
      }
      if (pathname === '/v1/vault/import/bitwarden' && method === 'POST') {
        this.touchVaultActivity();
        const raw = (await readBodyText(req)).trim();
        let exportJson = raw;
        if (raw.startsWith('{')) {
          try {
            const parsed = JSON.parse(raw) as { exportJson?: unknown };
            if (typeof parsed?.exportJson === 'string') {
              exportJson = parsed.exportJson.trim();
            }
          } catch {
            // Let importBitwarden report JSON syntax error cleanly
          }
        }
        if (!exportJson) {
          throw new DaemonHttpError(400, 'EXPORT_JSON_REQUIRED', 'Bitwarden export JSON is required.');
        }
        const result: VaultBitwardenImportResponse = this.vault.importBitwarden(exportJson);
        writeJson(res, 200, { ok: true, ...result, vault: this.getVaultStatusWithSettings() }, corsOrigin);
        return;
      }
      if (pathname === '/v1/vault/autofill' && method === 'POST') {
        const body = await readJsonBody<VaultAutofillRequest>(req);
        const workspaceId = String(body?.workspaceId || '').trim();
        if (!workspaceId) {
          throw new DaemonHttpError(400, 'WORKSPACE_ID_REQUIRED', 'workspaceId is required for autofill.');
        }
        const runtime = this.registry.getRuntime(workspaceId);
        if (!runtime) {
          throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
        }
        return this.runVaultAutofill(runtime, res, corsOrigin, body);
      }
      if (pathname === '/v1/vault/autofill/pending' && method === 'GET') {
        const pending = this.fleetManager.listPendingVaultAutofills();
        writeJson(res, 200, { pending }, corsOrigin);
        return;
      }
      if (pathname === '/v1/vault/autofill/approve' && method === 'POST') {
        const body = await readJsonBody<VaultAutofillApproveRequest>(req);
        if (body?.decision !== 'allow' && body?.decision !== 'deny') {
          throw new DaemonHttpError(400, 'INVALID_DECISION', 'decision must be "allow" or "deny".');
        }
        const result = await this.fleetManager.approveVaultAutofill(String(body?.requestId || ''), body.decision);
        writeJson(res, 200, result as VaultAutofillResponse, corsOrigin);
        return;
      }
      if (pathname === '/v1/workspaces/create' && method === 'POST') {
        const body = await readJsonBody<{
          parentDir?: string;
          name?: string;
          template?: 'code-repo' | 'knowledge-vault' | 'empty';
          initGit?: boolean;
          description?: string;
          isPrivate?: boolean;
        }>(req);
        const rawName = String(body?.name || '').trim().replace(/[/\\]+/g, '-');
        if (!rawName || rawName === '.' || rawName === '..' || rawName.includes('..')) {
          throw new DaemonHttpError(400, 'INVALID_PROJECT_NAME', 'Valid project name is required.');
        }
        const parentAbs = path.resolve(String(body?.parentDir || '').trim() || path.join(os.homedir(), 'Documents'));
        if (!fs.existsSync(parentAbs) || !fs.statSync(parentAbs).isDirectory()) {
          throw new DaemonHttpError(400, 'PARENT_DIR_NOT_FOUND', `Parent directory not found: ${parentAbs}`);
        }
        const targetAbs = path.resolve(parentAbs, rawName);
        if (!targetAbs.startsWith(parentAbs + path.sep)) {
          throw new DaemonHttpError(400, 'INVALID_PROJECT_PATH', 'Invalid project path.');
        }
        if (fs.existsSync(targetAbs) && fs.readdirSync(targetAbs).length > 0) {
          throw new DaemonHttpError(409, 'PROJECT_EXISTS', `Directory already exists and is non-empty: ${targetAbs}`);
        }
        fs.mkdirSync(targetAbs, { recursive: true });
        const template = body?.template || 'code-repo';
        const desc = String(body?.description || '').trim() || '由 Synapse Agent 创建的本地工作区。';
        if (template === 'code-repo') {
          fs.writeFileSync(path.join(targetAbs, 'README.md'), `# ${rawName}\n\n${desc}\n`, 'utf-8');
          fs.writeFileSync(
            path.join(targetAbs, '.gitignore'),
            '.DS_Store\nnode_modules/\ndist/\n.env\n.env.local\n_synapse_bridge/\n',
            'utf-8'
          );
          fs.writeFileSync(
            path.join(targetAbs, 'AGENTS.md'),
            `# ${rawName} — Agent Instructions\n\n${desc}\n`,
            'utf-8'
          );
        } else if (template === 'knowledge-vault') {
          fs.writeFileSync(
            path.join(targetAbs, 'README.md'),
            `# ${rawName}\n\n${desc}\n\n- [[00-收件箱]]\n- [[01-项目规划]]\n- [[02-规范与长期记忆]]\n`,
            'utf-8'
          );
          fs.writeFileSync(path.join(targetAbs, '00-收件箱.md'), '# 00-收件箱\n\n- [ ] 整理首批核心主题\n', 'utf-8');
          fs.writeFileSync(path.join(targetAbs, '01-项目规划.md'), `# 01-项目规划\n\n${desc}\n`, 'utf-8');
          fs.writeFileSync(
            path.join(targetAbs, '02-规范与长期记忆.md'),
            '---\nsynapse_pin: true\n---\n\n# 02-规范与长期记忆\n\n记录本工作区核心原则与长期上下文。\n',
            'utf-8'
          );
        }
        let gitInitialized = false;
        const shouldInitGit = body?.initGit ?? template === 'code-repo';
        if (shouldInitGit) {
          try {
            execFileSync('git', ['init', '-b', 'main'], { cwd: targetAbs, stdio: 'ignore' });
            gitInitialized = true;
          } catch {
            try {
              execFileSync('git', ['init'], { cwd: targetAbs, stdio: 'ignore' });
              gitInitialized = true;
            } catch {
              gitInitialized = false;
            }
          }
        }
        const workspace = this.registry.registerWorkspace({
          basePath: targetAbs,
          name: rawName,
          kind: template === 'code-repo' || gitInitialized ? 'vscode' : 'folder',
          isPrivate: typeof body?.isPrivate === 'boolean' ? body.isPrivate : undefined,
        });
        writeJson(res, 200, { ok: true, workspace, path: targetAbs, gitInitialized }, corsOrigin);
        return;
      }

      // 6a. Local Agent Auto-Discovery Radar & Custom Agent Registry
      const redactDiscovery = (d: AgentDiscoveryResponse): AgentDiscoveryResponse => ({
        ...d,
        agents: d.agents.map((a) => ({
          ...a,
          apiKey: undefined,
          hasApiKey: Boolean(a.apiKey || a.hasApiKey),
        })),
      });
      if (pathname === '/v1/agents/discovered' && method === 'GET') {
        const wsId = parsedUrl.searchParams.get('workspaceId') || undefined;
        const refresh = parsedUrl.searchParams.get('refresh') === '1' || parsedUrl.searchParams.get('refresh') === 'true';
        const data = await this.getDiscoveredAgentsSnapshot(wsId, refresh);
        writeJson(res, 200, redactDiscovery(data), corsOrigin);
        return;
      }
      if (pathname === '/v1/agents/healthcheck' && method === 'POST') {
        const body = await readJsonBody<AgentHealthCheckRequest>(req);
        const wsId = body?.workspaceId || undefined;
        const rt = this.registry.resolveRuntime(wsId);
        const discovery = await this.getDiscoveredAgentsSnapshot(wsId, false);
        const cache = this.loadAgentHealthCache();
        const checkedAt = new Date().toISOString();
        const results: Record<string, AgentLiveHealthInfo> = {};

        if (body?.agentId) {
          const targetId = String(body.agentId).trim().toLowerCase();
          const target = discovery.agents.find((a) => a.id.toLowerCase() === targetId);
          if (!target) {
            throw new DaemonHttpError(404, 'AGENT_NOT_FOUND', `未找到 Agent: ${body.agentId}`);
          }
          const health = await probeDiscoveredAgentHealth(target, {
            model: body.model || undefined,
            cwd: rt?.record.basePath,
            settings: rt?.settings,
          });
          results[target.id] = health;
          cache[target.id.toLowerCase()] = health;
        } else {
          const batch = await probeMultipleAgentsHealth(discovery.agents, {
            cwd: rt?.record.basePath,
            settings: rt?.settings,
            concurrency: 4,
          });
          for (const [id, health] of Object.entries(batch)) {
            results[id] = health;
            cache[id.toLowerCase()] = health;
          }
        }

        this.saveAgentHealthCache(cache);
        const updatedDiscovery = this.applyHealthCacheToDiscovery(discovery, cache);
        this.cachedAgentDiscovery = updatedDiscovery;
        const responsePayload: AgentHealthCheckResponse = {
          checkedAt,
          results,
          discovery: redactDiscovery(updatedDiscovery),
        };
        writeJson(res, 200, responsePayload, corsOrigin);
        return;
      }
      // 6a-2. Fleet Mission Charter Templates (builtin + user custom)
      const fleetTemplatesPath = path.join(this.stateDir, 'fleet-templates.json');
      if (pathname === '/v1/fleet/templates' && method === 'GET') {
        const templates = loadFleetTemplates(fleetTemplatesPath);
        writeJson(res, 200, { templates }, corsOrigin);
        return;
      }
      if (pathname === '/v1/fleet/templates' && method === 'POST') {
        const body = await readJsonBody<Partial<FleetMissionTemplate>>(req);
        if (!body?.name?.trim() || !body?.objective?.trim()) {
          throw new DaemonHttpError(400, 'INVALID_TEMPLATE', 'Template name and objective are required.');
        }
        const template = saveCustomFleetTemplate(fleetTemplatesPath, {
          id: body.id,
          name: body.name,
          category: body.category || '自定义',
          objective: body.objective,
          description: body.description,
          deliverables: body.deliverables,
          constraints: body.constraints,
          verifierRequired: body.verifierRequired,
          timeoutMinutes: body.timeoutMinutes,
          maxCoordinatorWakes: body.maxCoordinatorWakes,
        });
        const templates = loadFleetTemplates(fleetTemplatesPath);
        writeJson(res, 200, { ok: true, template, templates }, corsOrigin);
        return;
      }
      if (pathname.startsWith('/v1/fleet/templates/') && method === 'DELETE') {
        const templateId = decodeURIComponent(pathname.slice('/v1/fleet/templates/'.length));
        const deleted = deleteCustomFleetTemplate(fleetTemplatesPath, templateId);
        const templates = loadFleetTemplates(fleetTemplatesPath);
        writeJson(res, 200, { ok: true, deleted, templates }, corsOrigin);
        return;
      }
      // 6a-3. Cross-Agent Local Project & Session History (Antigravity / Claude Code / Codex / WorkBuddy)
      const buildHistoryScanGuards = () => {
        const hiddenRoots = this.registry.isPrivacyVaultLocked()
          ? this.registry
              .listWorkspaces({ includePrivate: true })
              .filter((w) => w.isPrivate === true && w.basePath)
              .map((w) => path.resolve(w.basePath))
          : [];
        const isPathHidden = (absPath: string): boolean => {
          if (hiddenRoots.length === 0) return false;
          const norm = path.resolve(absPath);
          return hiddenRoots.some(
            (root) => norm === root || norm.startsWith(`${root}${path.sep}`)
          );
        };
        const registeredWorkspaces = this.registry
          .listWorkspaces()
          .map((w) => ({ id: w.id, basePath: w.basePath }));
        return { isPathHidden, registeredWorkspaces };
      };
      if (pathname === '/v1/agents/history' && method === 'GET') {
        const agentFilter = parsedUrl.searchParams.get('agent') || undefined;
        const projectFilter = parsedUrl.searchParams.get('project') || undefined;
        const q = parsedUrl.searchParams.get('q') || undefined;
        const rawLimit = Number(parsedUrl.searchParams.get('limit') || '80');
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 80;
        const refresh =
          parsedUrl.searchParams.get('refresh') === '1' ||
          parsedUrl.searchParams.get('refresh') === 'true';
        const { isPathHidden, registeredWorkspaces } = buildHistoryScanGuards();
        const data = scanExternalAgentHistory({
          refresh,
          agentFilter,
          projectFilter,
          q,
          limit,
          isPathHidden,
          registeredWorkspaces,
        });
        writeJson(res, 200, data, corsOrigin);
        return;
      }
      if (pathname === '/v1/agents/history/digest' && method === 'POST') {
        const body = await readJsonBody<{ id?: string }>(req);
        const sessionId = String(body?.id || '').trim();
        if (!sessionId) {
          throw new DaemonHttpError(400, 'INVALID_HISTORY_ID', 'History session id is required.');
        }
        const { isPathHidden, registeredWorkspaces } = buildHistoryScanGuards();
        const scanned = scanExternalAgentHistory({
          limit: 200,
          isPathHidden,
          registeredWorkspaces,
        });
        const target = scanned.sessions.find((s) => s.id === sessionId);
        if (!target) {
          throw new DaemonHttpError(404, 'HISTORY_SESSION_NOT_FOUND', 'History session not found.');
        }
        const digest = buildExternalSessionDigest(target);
        writeJson(res, 200, digest, corsOrigin);
        return;
      }
      if (pathname === '/v1/agents/probe-api' && method === 'POST') {
        const body = await readJsonBody<{
          agentId?: string;
          apiBaseUrl?: string;
          apiKey?: string;
          model?: string;
          mode?: 'models' | 'test';
        }>(req);
        const existing = body?.agentId
          ? this.loadCustomAgents().find((a) => a.id.toLowerCase() === String(body.agentId).toLowerCase())
          : undefined;
        const baseUrl = String(body?.apiBaseUrl || existing?.apiBaseUrl || '')
          .trim()
          .replace(/\/+$/, '');
        const apiKey = String(body?.apiKey || existing?.apiKey || '').trim();
        let model = String(body?.model || existing?.defaultModel || '').trim();
        const mode = body?.mode === 'test' ? 'test' : 'models';

        if (!baseUrl) {
          writeJson(res, 200, { ok: false, models: [], error: '请先填写 API Base URL' }, corsOrigin);
          return;
        }

        const startMs = Date.now();
        const authHeaders: Record<string, string> = {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        };
        if (apiKey) authHeaders.Authorization = `Bearer ${apiKey}`;

        const fetchModelsList = async (): Promise<{ models: string[]; error?: string }> => {
          const modelsUrl = resolveModelsUrl(baseUrl);
          try {
            const resp = await performHttp({
              url: modelsUrl,
              method: 'GET',
              headers: authHeaders,
              timeoutMs: 10000,
            });
            if (resp.status < 200 || resp.status >= 300) {
              return { models: [], error: `HTTP ${resp.status} (${modelsUrl})` };
            }
            const data = resp.json as {
              data?: Array<{ id?: string }>;
              models?: Array<{ id?: string; name?: string }>;
            } | null;
            const list: string[] = [];
            if (Array.isArray(data?.data)) {
              for (const item of data.data) {
                if (item?.id) list.push(String(item.id));
              }
            } else if (Array.isArray(data?.models)) {
              for (const item of data.models) {
                const id = item?.id || item?.name;
                if (id) list.push(String(id));
              }
            }
            return { models: Array.from(new Set(list)).sort() };
          } catch (err) {
            return { models: [], error: err instanceof Error ? err.message : '获取模型列表失败' };
          }
        };

        if (mode === 'models') {
          const mRes = await fetchModelsList();
          writeJson(
            res,
            200,
            {
              ok: !mRes.error,
              models: mRes.models,
              latencyMs: Date.now() - startMs,
              error: mRes.error,
            },
            corsOrigin
          );
          return;
        }

        // mode === 'test': discover models if model empty, then run a minimal real chat ping
        let discoveredModels: string[] = [];
        if (!model) {
          const mRes = await fetchModelsList();
          discoveredModels = mRes.models;
          model = discoveredModels[0] || '';
        }
        if (!model) {
          writeJson(
            res,
            200,
            {
              ok: false,
              models: discoveredModels,
              latencyMs: Date.now() - startMs,
              error: '未指定模型且无法自动探测模型名，请先填写默认模型名。',
            },
            corsOrigin
          );
          return;
        }

        const chatUrl = /\/chat\/completions$/i.test(baseUrl) ? baseUrl : `${baseUrl}/chat/completions`;
        try {
          const pingResp = await performHttp({
            url: chatUrl,
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({
              model,
              messages: [{ role: 'user', content: '只回复两个字母：OK' }],
              max_tokens: 64,
            }),
            timeoutMs: 18000,
          });
          const latencyMs = Date.now() - startMs;
          if (pingResp.status < 200 || pingResp.status >= 300) {
            const errBody = String(pingResp.text || '').slice(0, 180);
            writeJson(
              res,
              200,
              {
                ok: false,
                model,
                models: discoveredModels,
                latencyMs,
                error: `HTTP ${pingResp.status}: ${errBody || '请求被拒'}`,
              },
              corsOrigin
            );
            return;
          }
          const json = pingResp.json as {
            choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
          } | null;
          const msg = json?.choices?.[0]?.message;
          const reply = String(msg?.content || msg?.reasoning_content || 'OK').trim().slice(0, 60);
          writeJson(
            res,
            200,
            {
              ok: true,
              model,
              models: discoveredModels,
              reply,
              latencyMs,
            },
            corsOrigin
          );
          return;
        } catch (err) {
          writeJson(
            res,
            200,
            {
              ok: false,
              model,
              models: discoveredModels,
              latencyMs: Date.now() - startMs,
              error: err instanceof Error ? err.message : '连接测试失败',
            },
            corsOrigin
          );
          return;
        }
      }
      if (pathname === '/v1/agents/custom' && method === 'POST') {
        const body = await readJsonBody<CustomAgentSpec>(req);
        const cleanId = String(body?.id || body?.name || '')
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, '-');
        if (!cleanId) {
          throw new DaemonHttpError(400, 'INVALID_AGENT_ID', 'Custom agent id or name is required.');
        }
        const existing = this.loadCustomAgents().find((a) => a.id === cleanId);
        const spec: CustomAgentSpec = {
          id: cleanId,
          name: String(body?.name || cleanId).trim(),
          vendor: body?.vendor ? String(body.vendor).trim() : existing?.vendor || 'Custom',
          accentColor: body?.accentColor ? String(body.accentColor).trim() : existing?.accentColor || '#6366f1',
          driver: body?.driver === 'api-provider' ? 'api-provider' : 'generic-cli',
          binaryPath: body?.binaryPath ? String(body.binaryPath).trim() : undefined,
          cliArgsTemplate: Array.isArray(body?.cliArgsTemplate)
            ? body.cliArgsTemplate.map(String)
            : ['-p', '{prompt}'],
          apiProviderId: body?.apiProviderId ? String(body.apiProviderId).trim() : 'custom',
          apiBaseUrl: body?.apiBaseUrl ? String(body.apiBaseUrl).trim() : existing?.apiBaseUrl,
          apiKey: body?.apiKey ? String(body.apiKey).trim() : existing?.apiKey,
          defaultModel: body?.defaultModel ? String(body.defaultModel).trim() : existing?.defaultModel,
          specialtyTags: Array.isArray(body?.specialtyTags)
            ? body.specialtyTags.map(String).filter(Boolean)
            : existing?.specialtyTags || ['自定义协同'],
        };
        const current = this.loadCustomAgents().filter((a) => a.id !== cleanId);
        current.push(spec);
        this.saveCustomAgents(current);
        const data = await this.getDiscoveredAgentsSnapshot(undefined, true);
        writeJson(
          res,
          200,
          { ok: true, agent: { ...spec, apiKey: undefined }, discovery: redactDiscovery(data) },
          corsOrigin
        );
        return;
      }
      const customAgentDel = pathname.match(/^\/v1\/agents\/custom\/([^/]+)$/);
      if (customAgentDel && method === 'DELETE') {
        const targetId = decodeURIComponent(customAgentDel[1]);
        const current = this.loadCustomAgents().filter((a) => a.id !== targetId);
        this.saveCustomAgents(current);
        const data = await this.getDiscoveredAgentsSnapshot(undefined, true);
        writeJson(res, 200, { ok: true, id: targetId, discovery: redactDiscovery(data) }, corsOrigin);
        return;
      }
      if (pathname === '/v1/agents/custom' && method === 'DELETE') {
        const keepParam = parsedUrl.searchParams.get('keep') || '';
        const keepSet = new Set(
          keepParam
            .split(',')
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean)
        );
        const current = this.loadCustomAgents();
        const next = keepSet.size > 0 ? current.filter((a) => keepSet.has(a.id.toLowerCase())) : [];
        const removedCount = current.length - next.length;
        this.saveCustomAgents(next);
        const data = await this.getDiscoveredAgentsSnapshot(undefined, true);
        writeJson(
          res,
          200,
          { ok: true, removedCount, remainingCount: next.length, discovery: redactDiscovery(data) },
          corsOrigin
        );
        return;
      }

      // 6c. Daily Work Hub: cross-workspace pulse + unified persistent daily todos
      if (pathname === '/v1/workhub/overview' && method === 'GET') {
        const overview = await this.buildWorkHubOverview();
        writeJson(res, 200, overview, corsOrigin);
        return;
      }
      if (pathname === '/v1/workhub/todos' && method === 'POST') {
        const body = await readJsonBody<CreateDailyTodoRequest>(req);
        const title = String(body?.title || '').trim();
        if (!title) {
          throw new DaemonHttpError(400, 'INVALID_TODO', 'Todo title is required.');
        }
        const priority: DailyTodoPriority =
          body?.priority === 'p0' || body?.priority === 'p2' ? body.priority : 'p1';
        const visible = this.registry.listWorkspaces((id) => this.wsServer.countClientsForWorkspace(id));
        const matchedWs = body?.workspaceId ? visible.find((w) => w.id === body.workspaceId) : undefined;
        const nowIso = new Date().toISOString();
        const item: DailyTodoItem = {
          id: `todo_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
          title,
          done: false,
          priority,
          workspaceId: matchedWs?.id,
          workspaceName: matchedWs?.name,
          source: body?.source || 'manual',
          sourcePath: body?.sourcePath ? String(body.sourcePath).trim() : undefined,
          notes: body?.notes ? String(body.notes).trim() : undefined,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        const todos = this.loadDailyTodos();
        todos.unshift(item);
        this.saveDailyTodos(todos);
        writeJson(res, 200, { ok: true, todo: item }, corsOrigin);
        return;
      }
      const todoMatch = pathname.match(/^\/v1\/workhub\/todos\/([^/]+)$/);
      if (todoMatch && method === 'PATCH') {
        const todoId = decodeParam(todoMatch[1]);
        const body = await readJsonBody<UpdateDailyTodoRequest>(req);
        const todos = this.loadDailyTodos();
        const idx = todos.findIndex((t) => t.id === todoId);
        if (idx < 0) {
          throw new DaemonHttpError(404, 'TODO_NOT_FOUND', 'Daily todo not found.');
        }
        const cur = todos[idx];
        const nowIso = new Date().toISOString();
        const nextDone = typeof body?.done === 'boolean' ? body.done : cur.done;
        const nextWsId = body?.workspaceId !== undefined ? body.workspaceId || undefined : cur.workspaceId;
        const visible = this.registry.listWorkspaces((id) => this.wsServer.countClientsForWorkspace(id));
        const wsName = nextWsId ? visible.find((w) => w.id === nextWsId)?.name || cur.workspaceName : undefined;
        const updated: DailyTodoItem = {
          ...cur,
          title: body?.title !== undefined ? String(body.title).trim() || cur.title : cur.title,
          done: nextDone,
          priority:
            body?.priority === 'p0' || body?.priority === 'p1' || body?.priority === 'p2'
              ? body.priority
              : cur.priority,
          workspaceId: nextWsId,
          workspaceName: wsName,
          notes: body?.notes !== undefined ? String(body.notes) : cur.notes,
          linkedRunId: body?.linkedRunId !== undefined ? body.linkedRunId : cur.linkedRunId,
          updatedAt: nowIso,
          completedAt: nextDone ? cur.completedAt || nowIso : undefined,
        };
        todos[idx] = updated;
        this.saveDailyTodos(todos);
        writeJson(res, 200, { ok: true, todo: updated }, corsOrigin);
        return;
      }
      if (todoMatch && method === 'DELETE') {
        const todoId = decodeParam(todoMatch[1]);
        const todos = this.loadDailyTodos().filter((t) => t.id !== todoId);
        this.saveDailyTodos(todos);
        writeJson(res, 200, { ok: true, id: todoId }, corsOrigin);
        return;
      }
      if (pathname === '/v1/workhub/sync-note' && method === 'POST') {
        const body = await readJsonBody<{ workspaceId?: string }>(req);
        const visible = this.registry.listWorkspaces((id) => this.wsServer.countClientsForWorkspace(id));
        const wsId = body?.workspaceId || visible[0]?.id;
        if (!wsId) {
          throw new DaemonHttpError(400, 'NO_WORKSPACE', 'No visible workspace available.');
        }
        const result = this.writeDailyWorkMarkdown(wsId);
        writeJson(res, 200, { ok: true, workspaceId: wsId, ...result }, corsOrigin);
        return;
      }

      // 6a-4. Proactive Proposals Inbox (autonomous scouting + 1-click approve-to-launch Fleet)
      const proactiveFile = path.join(this.stateDir, 'proactive-proposals.json');
      if (pathname === '/v1/proactive/proposals' && method === 'GET') {
        const wsFilter = parsedUrl.searchParams.get('workspaceId') || '';
        const store = loadProactiveStore(proactiveFile);
        const visibleIds = new Set(
          this.registry.listWorkspaces((id) => this.wsServer.countClientsForWorkspace(id)).map((w) => w.id)
        );
        const filtered = store.proposals.filter(
          (p) => visibleIds.has(p.workspaceId) && (!wsFilter || p.workspaceId === wsFilter)
        );
        writeJson(
          res,
          200,
          { lastScannedAt: store.lastScannedAt, proposals: filtered },
          corsOrigin
        );
        return;
      }
      if (pathname === '/v1/proactive/scan' && method === 'POST') {
        const body = await readJsonBody<{ workspaceId?: string }>(req);
        const visible = this.registry.listWorkspaces((id) => this.wsServer.countClientsForWorkspace(id));
        const targetWs =
          (body?.workspaceId ? visible.find((w) => w.id === body.workspaceId) : undefined) ||
          visible[0];
        if (!targetWs) {
          throw new DaemonHttpError(400, 'NO_WORKSPACE', '当前暂无可用工作区进行主动巡检');
        }
        const rt = this.registry.resolveRuntime(targetWs.id);
        if (!rt) {
          throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', '工作区运行时不可用');
        }
        const digest = collectWorkspaceProactiveDigest(
          targetWs.id,
          targetWs.name,
          targetWs.kind || 'folder',
          rt.record.basePath
        );
        const discovery = await this.getDiscoveredAgentsSnapshot(targetWs.id, false);
        const healthyAgent =
          discovery.agents.find(
            (a) => a.runnable && a.driver === 'api-provider' && a.liveHealth?.status === 'verified'
          ) ||
          discovery.agents.find(
            (a) => a.runnable && a.liveHealth?.status === 'verified'
          ) ||
          discovery.agents.find(
            (a) =>
              a.runnable &&
              a.liveHealth?.status !== 'needs-auth' &&
              a.liveHealth?.status !== 'unreachable'
          );
        let rawLlm = '';
        if (healthyAgent) {
          try {
            const prompt = buildProactiveScoutPrompt(digest);
            const exec = dispatchAnyAgent(
              healthyAgent.id,
              {
                prompt,
                cwd: rt.record.basePath,
                contextBlock: '',
                history: [],
                settings: rt.settings,
              },
              {},
              discovery.agents,
              healthyAgent.defaultModel
            );
            const timer = setTimeout(() => exec.abort(), 35_000);
            try {
              const resLlm = await exec.promise;
              rawLlm = resLlm.reply || '';
            } finally {
              clearTimeout(timer);
            }
          } catch {
            // Fall back cleanly to local deterministic digest proposals
          }
        }
        const newItems = parseProactiveProposalsFromLlm(rawLlm, digest);
        const store = loadProactiveStore(proactiveFile);
        const nowIso = new Date().toISOString();
        // Keep dismissed/launched history + non-duplicate pending items
        const existingPendingTitles = new Set(
          store.proposals
            .filter((p) => p.workspaceId === targetWs.id && p.status === 'pending')
            .map((p) => p.title.trim().toLowerCase())
        );
        const uniqueNew = newItems.filter(
          (p) => !existingPendingTitles.has(p.title.trim().toLowerCase())
        );
        store.proposals = [...uniqueNew, ...store.proposals].slice(0, 60);
        store.lastScannedAt = nowIso;
        saveProactiveStore(proactiveFile, store);
        const scoped = store.proposals.filter((p) => p.workspaceId === targetWs.id);
        writeJson(
          res,
          200,
          { ok: true, scannedAt: nowIso, addedCount: uniqueNew.length, proposals: scoped },
          corsOrigin
        );
        return;
      }
      const proactiveDecideMatch = pathname.match(/^\/v1\/proactive\/proposals\/([^/]+)\/decide$/);
      if (proactiveDecideMatch && method === 'POST') {
        const proposalId = decodeParam(proactiveDecideMatch[1]);
        const body = await readJsonBody<{ action?: 'approve' | 'dismiss' }>(req);
        const store = loadProactiveStore(proactiveFile);
        const idx = store.proposals.findIndex((p) => p.id === proposalId);
        if (idx < 0) {
          throw new DaemonHttpError(404, 'PROPOSAL_NOT_FOUND', `未找到主动提案: ${proposalId}`);
        }
        const prop = store.proposals[idx];
        const nowIso = new Date().toISOString();
        if (body?.action === 'dismiss') {
          store.proposals[idx] = { ...prop, status: 'dismissed', updatedAt: nowIso };
          saveProactiveStore(proactiveFile, store);
          writeJson(res, 200, { ok: true, proposal: store.proposals[idx] }, corsOrigin);
          return;
        }
        if (body?.action === 'approve') {
          const rt = this.registry.resolveRuntime(prop.workspaceId);
          if (!rt) {
            throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', '提案对应的工作区不可用');
          }
          const run = await this.fleetManager.createRun(rt, {
            title: prop.suggestedTitle || prop.title,
            objective: prop.suggestedObjective,
            strategy: 'coordinator',
          });
          store.proposals[idx] = {
            ...prop,
            status: 'launched',
            launchedRunId: run.id,
            updatedAt: nowIso,
          };
          saveProactiveStore(proactiveFile, store);
          writeJson(
            res,
            200,
            { ok: true, proposal: store.proposals[idx], runId: run.id },
            corsOrigin
          );
          return;
        }
        throw new DaemonHttpError(400, 'INVALID_ACTION', 'action 必须是 approve 或 dismiss');
      }

      // 6b. Agent Hook Event Ingestion (Orca-style CLI/external lifecycle hooks)
      if (pathname === '/v1/internal/hooks/agent-event' && method === 'POST') {
        const body = await readJsonBody<AgentHookEventRequest>(req);
        const rt = this.registry.resolveRuntime(body?.workspaceId);
        if (!rt) {
          throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found for agent hook event.');
        }
        if (!body?.runId || !body?.workerId || !body?.event) {
          throw new DaemonHttpError(400, 'INVALID_HOOK_PAYLOAD', 'runId, workerId, and event are required.');
        }
        const result = this.fleetManager.ingestAgentHookEvent(rt, body);
        writeJson(res, 200, { workspaceId: rt.id, ...result }, corsOrigin);
        return;
      }

      // 7. Gateways (24x7 IM)
      if (pathname === '/v1/gateways/status' && method === 'GET') {
        const wsId = parsedUrl.searchParams.get('workspaceId') || undefined;
        const rt = this.registry.resolveRuntime(wsId);
        const status = rt
          ? rt.gateway.toProtocolStatus(rt.id)
          : {
              running: false,
              workspaceId: wsId,
              channels: [
                { channel: 'feishu' as const, enabled: false, connected: false, detail: 'no workspace' },
                { channel: 'slack' as const, enabled: false, connected: false, detail: 'no workspace' },
                { channel: 'wecom' as const, enabled: false, connected: false, detail: 'no workspace' },
              ],
              logs: [],
            };
        writeJson(res, 200, { status }, corsOrigin);
        return;
      }
      if (pathname === '/v1/gateways/toggle' && method === 'POST') {
        const body = await readJsonBody<ToggleGatewayRequest>(req);
        const rt = this.registry.resolveRuntime(body.workspaceId);
        if (!rt) {
          throw new DaemonHttpError(
            404,
            'WORKSPACE_NOT_FOUND',
            'No registered workspace available to toggle gateway.'
          );
        }
        const channel = body.channel || 'all';
        const enabled = Boolean(body.enabled);
        const nextGateway = { ...rt.settings.botGateway };
        if (channel === 'all') {
          nextGateway.enabled = enabled;
        } else if (channel === 'feishu') {
          nextGateway.feishuEnabled = enabled;
          if (enabled) nextGateway.enabled = true;
        } else if (channel === 'slack') {
          nextGateway.slackEnabled = enabled;
          if (enabled) nextGateway.enabled = true;
        } else if (channel === 'wecom') {
          nextGateway.wecomEnabled = enabled;
          if (enabled) nextGateway.enabled = true;
        }
        rt.updateSettings({ botGateway: nextGateway });

        const shouldRun =
          nextGateway.enabled &&
          (channel === 'all'
            ? enabled
            : nextGateway.feishuEnabled || nextGateway.slackEnabled || nextGateway.wecomEnabled);

        if (shouldRun) {
          await rt.gateway.start();
        } else {
          rt.gateway.stop();
        }

        const status = rt.gateway.toProtocolStatus(rt.id);
        this.wsServer.broadcast({
          type: 'gateway.status',
          workspaceId: rt.id,
          timestamp: new Date().toISOString(),
          status,
        });
        writeJson(res, 200, { status }, corsOrigin);
        return;
      }

      // 8. Workflows
      if (pathname === '/v1/workflows' && method === 'GET') {
        const wsId = parsedUrl.searchParams.get('workspaceId') || undefined;
        const rt = this.registry.resolveRuntime(wsId);
        if (!rt) {
          writeJson(res, 200, { workspaceId: wsId, workflows: [], recentRuns: [] }, corsOrigin);
          return;
        }
        const workflows = await rt.workflowScheduler.refreshCustomTemplates();
        const recentRuns = rt.workflowScheduler.getHistory();
        writeJson(
          res,
          200,
          {
            workspaceId: rt.id,
            workflows,
            recentRuns,
            schedules: rt.settings.workflowSchedules || {},
          },
          corsOrigin
        );
        return;
      }
      if (pathname === '/v1/workflows/custom' && method === 'POST') {
        const body = await readJsonBody<SaveWorkflowTemplateRequest>(req);
        const rt = this.registry.resolveRuntime(body.workspaceId);
        if (!rt) {
          throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
        }
        if (!body?.name?.trim() || !body?.prompt?.trim()) {
          throw new DaemonHttpError(400, 'INVALID_WORKFLOW', 'Workflow name and prompt are required.');
        }
        const wfFolder = rt.settings.workflowsFolder || 'Synapse/Workflows';
        const saved = await saveCustomWorkflowTemplate(rt.workspace, wfFolder, {
          id: body.id,
          name: body.name.trim(),
          description: body.description?.trim(),
          prompt: body.prompt.trim(),
          intervalMinutes: body.intervalMinutes,
          fleetConfig: body.fleetConfig,
        });
        if (typeof body.scheduleEnabled === 'boolean' || typeof body.intervalMinutes === 'number') {
          if (!rt.settings.workflowSchedules) rt.settings.workflowSchedules = {};
          const prev = rt.settings.workflowSchedules[saved.id];
          rt.settings.workflowSchedules[saved.id] = {
            enabled: body.scheduleEnabled ?? prev?.enabled ?? false,
            intervalMinutes: Math.max(0, Number(body.intervalMinutes ?? prev?.intervalMinutes ?? 0) || 0),
            lastRunAt: prev?.lastRunAt,
          };
          rt.saveSettings();
        }
        const workflows = await rt.workflowScheduler.refreshCustomTemplates();
        const workflow = workflows.find((w) => w.id === saved.id) || workflows[workflows.length - 1];
        writeJson(res, 200, { ok: true, workflow, workflows }, corsOrigin);
        return;
      }
      const wfDelMatch = pathname.match(/^\/v1\/workflows\/custom\/([^/]+)$/);
      if (wfDelMatch && method === 'DELETE') {
        const workflowId = decodeParam(wfDelMatch[1]);
        const wsId = parsedUrl.searchParams.get('workspaceId') || undefined;
        const rt = this.registry.resolveRuntime(wsId);
        if (!rt) {
          throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
        }
        const wfFolder = rt.settings.workflowsFolder || 'Synapse/Workflows';
        await deleteCustomWorkflowTemplate(rt.workspace, wfFolder, workflowId);
        if (rt.settings.workflowSchedules?.[workflowId]) {
          delete rt.settings.workflowSchedules[workflowId];
          rt.saveSettings();
        }
        const workflows = await rt.workflowScheduler.refreshCustomTemplates();
        writeJson(res, 200, { ok: true, id: workflowId, workflows }, corsOrigin);
        return;
      }
      const wfRunMatch = pathname.match(/^\/v1\/workflows\/([^/]+)\/run$/);
      if (wfRunMatch && method === 'POST') {
        const workflowId = decodeParam(wfRunMatch[1]);
        const body = await readJsonBody<RunWorkflowRequest>(req);
        const rt = this.registry.resolveRuntime(body.workspaceId);
        if (!rt) {
          throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
        }
        try {
          const run = await rt.workflowScheduler.runWorkflowNow(workflowId, {
            topic: body.customPrompt,
            useAi: false,
            bypassLicenseCheck: true,
          });
          writeJson(res, 200, { run, fleetRunId: run.fleetRunId }, corsOrigin);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const isLicense = /license|trial/i.test(msg);
          throw new DaemonHttpError(
            isLicense ? 403 : 400,
            isLicense ? 'LICENSE_REQUIRED' : 'WORKFLOW_RUN_FAILED',
            msg
          );
        }
        return;
      }

      // 9. Workspace-scoped routes: /v1/workspaces/:id/...
      if (pathname.startsWith('/v1/workspaces/')) {
        const segments = pathname.slice('/v1/workspaces/'.length).split('/').map(decodeParam);
        const workspaceId = segments[0];
        const sub = segments.slice(1);

        if (sub.length === 0 && method === 'DELETE') {
          const removed = this.registry.unregisterWorkspace(workspaceId);
          if (!removed) {
            throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', `Workspace not found: ${workspaceId}`);
          }
          writeJson(res, 200, { ok: true, workspaceId }, corsOrigin);
          return;
        }

        const rt = this.registry.getRuntimeOrThrow(workspaceId);
        const handled = await this.handleWorkspaceSubroute(rt, method, sub, parsedUrl, req, res, corsOrigin);
        if (handled) return;
      }

      writeJson(
        res,
        404,
        { error: `Route not found: ${method} ${pathname}`, code: 'NOT_FOUND' },
        corsOrigin
      );
    } catch (err) {
      const corsOrigin = originHeader && isAllowedDaemonOrigin(originHeader) ? originHeader : undefined;
      if (err instanceof DaemonHttpError) {
        writeJson(
          res,
          err.statusCode,
          { error: err.message, code: err.code, details: err.details },
          corsOrigin
        );
        return;
      }
      const message = err instanceof Error ? err.message : 'Internal daemon error';
      if (!res.headersSent) {
        writeJson(res, 500, { error: message, code: 'INTERNAL_ERROR' }, corsOrigin);
      }
    }
  }

  private async runVaultAutofill(
    runtime: WorkspaceRuntime,
    res: http.ServerResponse,
    corsOrigin: string | undefined,
    body: VaultAutofillRequest
  ): Promise<void> {
    const result = await this.fleetManager.requestVaultAutofill(
      {
        workspaceId: runtime.id,
        runId: String(body?.runId || '').trim(),
        workerId: String(body?.workerId || '').trim(),
        entryId: String(body?.entryId || '').trim(),
        passwordSelector: body?.passwordSelector ? String(body.passwordSelector) : undefined,
        totpSelector: body?.totpSelector ? String(body.totpSelector) : undefined,
      },
      runtime
    );
    writeJson(res, 200, result as VaultAutofillResponse, corsOrigin);
  }

  private async handleWorkspaceSubroute(
    rt: WorkspaceRuntime,
    method: string,
    sub: string[],
    parsedUrl: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    corsOrigin?: string
  ): Promise<boolean> {
    // Sessions: /sessions, /sessions/:sid, /sessions/:sid/messages/:mid
    if (sub[0] === 'sessions') {
      if (sub.length === 1 && method === 'GET') {
        writeJson(res, 200, { workspaceId: rt.id, sessions: rt.listSessions() }, corsOrigin);
        return true;
      }
      if (sub.length === 1 && method === 'POST') {
        const body = await readJsonBody<CreateSessionRequest>(req);
        const session = rt.createSession(body);
        writeJson(res, 200, { workspaceId: rt.id, session }, corsOrigin);
        return true;
      }
      if (sub.length === 2 && method === 'GET') {
        const session = rt.getSession(sub[1]);
        if (!session) {
          throw new DaemonHttpError(404, 'SESSION_NOT_FOUND', `Session not found: ${sub[1]}`);
        }
        writeJson(res, 200, { workspaceId: rt.id, session }, corsOrigin);
        return true;
      }
      if (sub.length === 2 && method === 'PATCH') {
        const existing = rt.getSession(sub[1]);
        if (!existing) {
          throw new DaemonHttpError(404, 'SESSION_NOT_FOUND', `Session not found: ${sub[1]}`);
        }
        const body = await readJsonBody<{ title?: string }>(req);
        const nextTitle = String(body?.title || '').trim().slice(0, 120);
        if (!nextTitle) {
          throw new DaemonHttpError(400, 'TITLE_REQUIRED', 'Session title is required.');
        }
        const saved = rt.saveSession({
          ...existing,
          title: nextTitle,
          updatedAt: new Date().toISOString(),
        });
        writeJson(res, 200, { ok: true, workspaceId: rt.id, session: saved }, corsOrigin);
        return true;
      }
      if (sub.length === 2 && method === 'DELETE') {
        const deleted = rt.deleteSession(sub[1]);
        if (!deleted) {
          throw new DaemonHttpError(404, 'SESSION_NOT_FOUND', `Session not found: ${sub[1]}`);
        }
        writeJson(res, 200, { ok: true, workspaceId: rt.id, sessionId: sub[1] }, corsOrigin);
        return true;
      }
      if (sub.length === 3 && sub[2] === 'export' && method === 'POST') {
        const session = rt.getSession(sub[1]);
        if (!session) {
          throw new DaemonHttpError(404, 'SESSION_NOT_FOUND', `Session not found: ${sub[1]}`);
        }
        const folder = (rt.settings.archiveFolder || 'Synapse').replace(/\/+$/, '');
        const safeTitle = sanitizeFilename(session.title || 'session').slice(0, 48) || 'session';
        const stamp = new Date().toISOString().slice(0, 10);
        const relPath = `${folder}/Sessions/${stamp}-${safeTitle}.md`;
        const lines: string[] = [
          '---',
          `title: ${JSON.stringify(session.title || 'Synapse Session')}`,
          `exported_at: ${new Date().toISOString()}`,
          `workspace: ${JSON.stringify(rt.record.name)}`,
          `engine: ${session.engineMode || 'agy'}`,
          '---',
          '',
          `# ${session.title || 'Synapse Session'}`,
          '',
        ];
        for (const msg of session.messages) {
          lines.push(`## ${msg.role === 'user' ? 'User' : msg.botName || 'Synapse Agent'}`);
          if (msg.thinking) {
            lines.push('', '<details><summary>Thinking</summary>', '', msg.thinking, '', '</details>');
          }
          lines.push('', msg.text || '', '');
        }
        const cap = rt.timeMachine.captureSingleFileBeforeWrite(relPath, `Export session ${session.localId}`);
        await rt.workspace.writeText(relPath, lines.join('\n'));
        const snap = cap.commit([relPath]);
        try {
          await rt.searchIndex.indexFile(relPath, true);
          rt.searchIndex.save();
        } catch {
          // best effort
        }
        writeJson(res, 200, { ok: true, workspaceId: rt.id, path: relPath, snapshotId: snap?.id }, corsOrigin);
        return true;
      }
      if (sub.length === 3 && sub[2] === 'compact' && method === 'POST') {
        const session = rt.getSession(sub[1]);
        if (!session) {
          throw new DaemonHttpError(404, 'SESSION_NOT_FOUND', `Session not found: ${sub[1]}`);
        }
        const body = await readJsonBody<{ focus?: string; keepLast?: number }>(req);
        const focus = String(body?.focus || '').trim();
        const keepLast = Math.max(0, Math.min(8, Number(body?.keepLast ?? 2) || 2));
        const allMsgs = session.messages || [];
        const beforeCount = allMsgs.length;
        if (beforeCount <= Math.max(2, keepLast)) {
          writeJson(
            res,
            200,
            {
              ok: true,
              compacted: false,
              beforeCount,
              afterCount: beforeCount,
              savedChars: 0,
              summary: '当前会话消息较少，无需压缩。',
              session,
            },
            corsOrigin
          );
          return true;
        }
        const splitIdx = Math.max(1, beforeCount - keepLast);
        const older = allMsgs.slice(0, splitIdx);
        const recent = allMsgs.slice(splitIdx);
        const beforeChars = older.reduce((acc, m) => acc + (m.text || '').length + (m.thinking || '').length, 0);
        const bulletLines: string[] = [];
        for (const m of older) {
          const rawText = (m.text || '').replace(/\s+/g, ' ').trim();
          if (!rawText) continue;
          const roleLabel = m.role === 'user' ? '用户需求' : '助手结论';
          const snippet = rawText.length > 180 ? `${rawText.slice(0, 180)}...` : rawText;
          bulletLines.push(`- **${roleLabel}**：${snippet}`);
          if (bulletLines.length >= 12) break;
        }
        const summaryLines = [
          `### 上下文已压缩（Compact Summary）`,
          focus ? `> 重点保留指令：${focus}` : '',
          `已将早期 **${older.length}** 条对话压缩为要点摘要，并保留最近 **${recent.length}** 条完整上下文：`,
          '',
          ...(bulletLines.length > 0 ? bulletLines : ['- （早期历史为空）']),
        ].filter((line, i) => !(i === 1 && !line));
        const summaryText = summaryLines.join('\n');
        const compactMsg = {
          id: `compact_${Date.now().toString(36)}`,
          role: 'assistant' as const,
          botName: 'Context Compactor',
          text: summaryText,
          time: new Date().toISOString(),
        };
        const updatedSession = rt.saveSession({
          ...session,
          sessionId: null,
          messages: [compactMsg, ...recent],
          updatedAt: new Date().toISOString(),
        });
        const savedChars = Math.max(0, beforeChars - summaryText.length);
        writeJson(
          res,
          200,
          {
            ok: true,
            compacted: true,
            beforeCount,
            afterCount: updatedSession.messages.length,
            savedChars,
            summary: summaryText,
            session: updatedSession,
          },
          corsOrigin
        );
        return true;
      }
      if (sub.length === 4 && sub[2] === 'messages' && method === 'DELETE') {
        const deleted = rt.deleteSessionMessage(sub[1], sub[3]);
        if (!deleted) {
          throw new DaemonHttpError(
            404,
            'MESSAGE_NOT_FOUND',
            `Message ${sub[3]} not found in session ${sub[1]}`
          );
        }
        writeJson(
          res,
          200,
          { ok: true, workspaceId: rt.id, sessionId: sub[1], messageId: sub[3] },
          corsOrigin
        );
        return true;
      }
    }

    // Chat & runs: support BOTH /chat + /runs/:runId/* AND /chat/run + /chat/runs/:runId/*
    if (
      method === 'POST' &&
      ((sub.length === 1 && sub[0] === 'chat') ||
        (sub.length === 2 && sub[0] === 'chat' && sub[1] === 'run'))
    ) {
      const body = await readJsonBody<ChatRunRequest>(req);
      if (!this.cachedAgentDiscovery) {
        await this.getDiscoveredAgentsSnapshot(rt.id, false).catch(() => undefined);
      }
      const result = await this.runManager.startChatRun(rt, body);
      writeJson(res, 200, result, corsOrigin);
      return true;
    }

    if (
      method === 'POST' &&
      ((sub.length === 3 && sub[0] === 'runs' && sub[2] === 'approve-plan') ||
        (sub.length === 4 && sub[0] === 'chat' && sub[1] === 'runs' && sub[3] === 'approve-plan'))
    ) {
      const runId = sub[0] === 'runs' ? sub[1] : sub[2];
      const body = await readJsonBody<ApprovePlanRequest>(req);
      if (!body?.decision?.action) {
        throw new DaemonHttpError(400, 'INVALID_DECISION', 'decision.action is required.');
      }
      const result = await this.runManager.approvePlan(rt, runId, body.decision);
      writeJson(res, 200, result, corsOrigin);
      return true;
    }

    if (
      method === 'GET' &&
      ((sub.length === 2 && sub[0] === 'runs') ||
        (sub.length === 3 && sub[0] === 'chat' && sub[1] === 'runs'))
    ) {
      const runId = sub[0] === 'runs' ? sub[1] : sub[2];
      const run = this.runManager.getActiveRun(rt.id, runId);
      writeJson(res, 200, { workspaceId: rt.id, runId, active: Boolean(run), run }, corsOrigin);
      return true;
    }

    if (
      method === 'POST' &&
      ((sub.length === 3 && sub[0] === 'runs' && sub[2] === 'cancel') ||
        (sub.length === 4 && sub[0] === 'chat' && sub[1] === 'runs' && sub[3] === 'cancel'))
    ) {
      const runId = sub[0] === 'runs' ? sub[1] : sub[2];
      const result = this.runManager.cancelRun(rt.id, runId);
      writeJson(res, 200, result, corsOrigin);
      return true;
    }

    // Memory: /memory, /memory/:factId
    if (sub[0] === 'memory') {
      if (sub.length === 1 && method === 'GET') {
        const facts = rt.isolationStore.listMemoryFacts();
        const outputs = await rt.isolationStore.listVaultOutputNotes();
        writeJson(res, 200, { workspaceId: rt.id, facts, outputs }, corsOrigin);
        return true;
      }
      if (sub.length === 1 && method === 'POST') {
        const body = await readJsonBody<AddMemoryFactRequest>(req);
        const content = String(body?.content || '').trim();
        if (!content) {
          throw new DaemonHttpError(400, 'EMPTY_FACT', 'content is required.');
        }
        const fact = rt.isolationStore.addMemoryFact(content);
        if (rt.settings.autoCompileMemory) {
          try {
            await rt.memoryCompiler.compile();
          } catch {
            // Non-fatal compile error
          }
        }
        writeJson(res, 200, { workspaceId: rt.id, fact }, corsOrigin);
        return true;
      }
      if (sub.length === 2 && method === 'DELETE') {
        const factId = sub[1];
        const before = rt.isolationStore.listMemoryFacts();
        if (!before.some((f) => f.id === factId)) {
          throw new DaemonHttpError(404, 'FACT_NOT_FOUND', `Memory fact not found: ${factId}`);
        }
        rt.isolationStore.removeMemoryFact(factId);
        if (rt.settings.autoCompileMemory) {
          try {
            await rt.memoryCompiler.compile();
          } catch {
            // Non-fatal compile error
          }
        }
        writeJson(res, 200, { ok: true, workspaceId: rt.id, factId }, corsOrigin);
        return true;
      }
    }

    // Proposals: /proposals, /proposals/:pid/resolve
    if (sub[0] === 'proposals') {
      if (sub.length === 1 && method === 'GET') {
        const proposals = rt.proposalStore.listAll();
        writeJson(res, 200, { workspaceId: rt.id, proposals }, corsOrigin);
        return true;
      }
      if (sub.length === 3 && sub[2] === 'resolve' && method === 'POST') {
        const pid = sub[1];
        const body = await readJsonBody<ResolveProposalRequest>(req);
        const action = body?.action;
        if (action !== 'apply' && action !== 'dismiss') {
          throw new DaemonHttpError(
            400,
            'INVALID_ACTION',
            'action must be "apply" or "dismiss".'
          );
        }

        const existing = rt.proposalStore.getProposal(pid);
        if (!existing) {
          throw new DaemonHttpError(404, 'PROPOSAL_NOT_FOUND', `Proposal not found: ${pid}`);
        }

        if (action === 'dismiss') {
          const updated = rt.proposalStore.markStatus(pid, 'dismissed') || {
            ...existing,
            status: 'dismissed' as const,
          };
          this.wsServer.broadcast({
            type: 'proposal.resolved',
            workspaceId: rt.id,
            timestamp: new Date().toISOString(),
            proposalId: pid,
            status: 'dismissed',
          });
          writeJson(res, 200, { workspaceId: rt.id, proposal: updated }, corsOrigin);
          return true;
        }

        // action === 'apply'
        let safeRel: string;
        try {
          safeRel = rt.workspace.resolveSafePath(existing.targetPath).relPosix;
        } catch (err) {
          throw new DaemonHttpError(
            403,
            'PATH_FORBIDDEN',
            err instanceof Error ? err.message : 'Invalid proposal targetPath'
          );
        }
        if (rt.privacy.isPathBlocked(safeRel)) {
          throw new DaemonHttpError(
            403,
            'PRIVACY_BLOCKED',
            `PrivacyGuard forbids writing to: ${safeRel}`
          );
        }

        const finalContent =
          typeof body.editedContent === 'string'
            ? body.editedContent
            : existing.proposedContent;

        const cap = rt.timeMachine.captureSingleFileBeforeWrite(
          safeRel,
          `Proposal ${pid}: ${existing.reason.slice(0, 60)}`
        );
        await rt.workspace.writeText(safeRel, finalContent);
        const snap = cap.commit([safeRel]);

        try {
          await rt.searchIndex.indexFile(safeRel, true);
          rt.searchIndex.save();
        } catch {
          // Best-effort search index refresh
        }

        const updated = rt.proposalStore.markStatus(pid, 'applied') || {
          ...existing,
          status: 'applied' as const,
        };
        this.wsServer.broadcast({
          type: 'proposal.resolved',
          workspaceId: rt.id,
          timestamp: new Date().toISOString(),
          proposalId: pid,
          status: 'applied',
        });

        writeJson(
          res,
          200,
          {
            workspaceId: rt.id,
            proposal: updated,
            snapshotId: snap?.id,
          },
          corsOrigin
        );
        return true;
      }
      if (sub.length === 3 && sub[2] === 'revise' && method === 'POST') {
        const pid = sub[1];
        const body = await readJsonBody<ReviseProposalRequest>(req);
        // If caller explicitly targeted a live Fleet Worker, also deliver notes to that worker
        if (body?.fleetRunId && body?.fleetWorkerId) {
          const existing = rt.proposalStore.getProposal(pid);
          if (!existing) {
            throw new DaemonHttpError(404, 'PROPOSAL_NOT_FOUND', `Proposal not found: ${pid}`);
          }
          const workerRes = await this.fleetManager.dispatchProposalCommentsToWorker(
            rt,
            body.fleetRunId,
            body.fleetWorkerId,
            existing.targetPath,
            body.feedback || '',
            body.lineComments || []
          );
          writeJson(
            res,
            200,
            {
              workspaceId: rt.id,
              originalProposalId: pid,
              proposal: existing,
              summary: `已将批注派发给 Fleet Worker: ${workerRes.worker.title}`,
              dispatchedWorkerId: workerRes.worker.id,
            },
            corsOrigin
          );
          return true;
        }
        const result = await this.runManager.reviseProposal(rt, pid, body || {});
        writeJson(res, 200, result, corsOrigin);
        return true;
      }
    }

    // Multi-Agent Fleet Command Center: /fleet/runs, /fleet/runs/:runId/*
    if (sub[0] === 'fleet') {
      if (sub.length === 2 && sub[1] === 'runs' && method === 'GET') {
        writeJson(res, 200, this.fleetManager.listRuns(rt), corsOrigin);
        return true;
      }
      if (sub.length === 2 && sub[1] === 'runs' && method === 'POST') {
        const body = await readJsonBody<CreateFleetRunRequest>(req);
        const run = await this.fleetManager.createRun(rt, body || { objective: '' });
        writeJson(res, 200, { workspaceId: rt.id, run }, corsOrigin);
        return true;
      }
      if (sub.length === 3 && sub[1] === 'runs' && method === 'GET') {
        const run = this.fleetManager.getRun(rt, sub[2]);
        writeJson(res, 200, { workspaceId: rt.id, run }, corsOrigin);
        return true;
      }
      if (sub.length === 3 && sub[1] === 'runs' && (method === 'PATCH' || method === 'PUT')) {
        const body = await readJsonBody<{ title?: string }>(req);
        const run = this.fleetManager.renameRun(rt, sub[2], body?.title || '');
        writeJson(res, 200, { workspaceId: rt.id, run }, corsOrigin);
        return true;
      }
      if (sub.length === 3 && sub[1] === 'runs' && method === 'DELETE') {
        const result = this.fleetManager.deleteRun(rt, sub[2]);
        writeJson(res, 200, { workspaceId: rt.id, ...result }, corsOrigin);
        return true;
      }
      if (sub.length === 4 && sub[1] === 'runs' && sub[3] === 'peer-message' && method === 'POST') {
        const body = await readJsonBody<PeerFleetMessageRequest>(req);
        const result = await this.fleetManager.sendPeerMessage(
          rt,
          sub[2],
          body || { fromWorkerId: 'agent', toWorkerId: 'coordinator', message: '' }
        );
        writeJson(res, 200, result, corsOrigin);
        return true;
      }
      if (sub.length === 4 && sub[1] === 'runs' && sub[3] === 'workers' && method === 'POST') {
        const body = await readJsonBody<SpawnFleetWorkerRequest>(req);
        const result = await this.fleetManager.spawnWorker(
          rt,
          sub[2],
          body || { role: 'Worker', objective: '' }
        );
        writeJson(res, 200, result, corsOrigin);
        return true;
      }
      if (sub.length === 4 && sub[1] === 'runs' && sub[3] === 'broadcast' && method === 'POST') {
        const body = await readJsonBody<BroadcastFleetRequest>(req);
        const result = await this.fleetManager.broadcastMessage(
          rt,
          sub[2],
          body || { target: '@all', message: '' }
        );
        writeJson(res, 200, result, corsOrigin);
        return true;
      }
      if (sub.length === 4 && sub[1] === 'runs' && sub[3] === 'synthesize' && method === 'POST') {
        const run = await this.fleetManager.synthesizeRun(rt, sub[2]);
        writeJson(res, 200, { workspaceId: rt.id, run }, corsOrigin);
        return true;
      }
      if (sub.length === 4 && sub[1] === 'runs' && sub[3] === 'cross-critique' && method === 'POST') {
        const body = await readJsonBody<CrossCritiqueFleetRequest>(req);
        const result = await this.fleetManager.triggerCrossCritique(rt, sub[2], body || {});
        writeJson(res, 200, result, corsOrigin);
        return true;
      }
      if (sub.length === 4 && sub[1] === 'runs' && sub[3] === 'canvas' && (method === 'PATCH' || method === 'POST')) {
        const body = await readJsonBody<UpdateFleetCanvasRequest>(req);
        const run = this.fleetManager.updateCanvas(rt, sub[2], body || {});
        writeJson(res, 200, { workspaceId: rt.id, run }, corsOrigin);
        return true;
      }
      if (sub.length === 5 && sub[1] === 'runs' && sub[3] === 'blueprint' && sub[4] === 'confirm' && method === 'POST') {
        const body = await readJsonBody<ConfirmFleetBlueprintRequest>(req);
        const run = await this.fleetManager.confirmTeamBlueprint(rt, sub[2], body || { workers: [] });
        writeJson(res, 200, { workspaceId: rt.id, run }, corsOrigin);
        return true;
      }
      if (sub.length === 5 && sub[1] === 'runs' && sub[3] === 'blueprint' && sub[4] === 'cancel' && method === 'POST') {
        const run = this.fleetManager.cancelTeamBlueprint(rt, sub[2]);
        writeJson(res, 200, { workspaceId: rt.id, run }, corsOrigin);
        return true;
      }
      if (sub.length === 4 && sub[1] === 'runs' && sub[3] === 'arena-diff' && method === 'GET') {
        const diff = await this.fleetManager.getArenaDiff(rt, sub[2]);
        writeJson(res, 200, diff, corsOrigin);
        return true;
      }
      if (
        sub.length === 6 &&
        sub[1] === 'runs' &&
        sub[3] === 'workers' &&
        method === 'POST'
      ) {
        const runId = sub[2];
        const workerId = sub[4];
        const action = sub[5];
        if (action === 'merge-winner') {
          const result = await this.fleetManager.mergeArenaWinner(rt, runId, workerId);
          writeJson(res, 200, result, corsOrigin);
          return true;
        }
        if (action === 'arena-comment') {
          const body = await readJsonBody<ArenaInlineCommentRequest>(req);
          const result = await this.fleetManager.sendArenaInlineComment(
            rt,
            runId,
            workerId,
            body || { filePath: '', comment: '' }
          );
          writeJson(res, 200, result, corsOrigin);
          return true;
        }
        if (action === 'send') {
          const body = await readJsonBody<SendFleetWorkerMessageRequest>(req);
          const result = await this.fleetManager.sendWorkerMessage(
            rt,
            runId,
            workerId,
            body || { message: '' }
          );
          writeJson(res, 200, result, corsOrigin);
          return true;
        }
        if (action === 'stop') {
          const result = this.fleetManager.stopWorker(rt, runId, workerId);
          writeJson(res, 200, result, corsOrigin);
          return true;
        }
        if (action === 'retry') {
          const result = this.fleetManager.retryWorker(rt, runId, workerId);
          writeJson(res, 200, result, corsOrigin);
          return true;
        }
        if (action === 'read') {
          const result = this.fleetManager.markWorkerRead(rt, runId, workerId);
          writeJson(res, 200, result, corsOrigin);
          return true;
        }
        if (action === 'handoff') {
          const body = await readJsonBody<HandoffFleetWorkerRequest>(req);
          const result = await this.fleetManager.handoffWorker(
            rt,
            runId,
            workerId,
            body || { targetEngineMode: 'claude', instruction: '' }
          );
          writeJson(res, 200, result, corsOrigin);
          return true;
        }
      }
      if (
        sub.length === 6 &&
        sub[1] === 'runs' &&
        sub[3] === 'workers' &&
        sub[5] === 'terminal' &&
        method === 'GET'
      ) {
        const term = this.fleetManager.getWorkerTerminal(rt, sub[2], sub[4]);
        writeJson(res, 200, term, corsOrigin);
        return true;
      }
      if (
        sub.length === 7 &&
        sub[1] === 'runs' &&
        sub[3] === 'workers' &&
        sub[5] === 'terminal' &&
        sub[6] === 'input' &&
        method === 'POST'
      ) {
        const body = await readJsonBody<WorkerTerminalInputRequest>(req);
        const result = this.fleetManager.sendWorkerTerminalInput(
          rt,
          sub[2],
          sub[4],
          String(body?.input ?? '')
        );
        writeJson(res, 200, result, corsOrigin);
        return true;
      }
      if (
        sub.length === 7 &&
        sub[1] === 'runs' &&
        sub[3] === 'workers' &&
        sub[5] === 'browser' &&
        sub[6] === 'inspect' &&
        method === 'POST'
      ) {
        const body = await readJsonBody<{ x?: number; y?: number }>(req);
        const result = await this.fleetManager.browserManager.inspectElementAt(
          sub[4],
          Number(body?.x ?? 0),
          Number(body?.y ?? 0)
        );
        writeJson(res, 200, result, corsOrigin);
        return true;
      }
      if (
        sub.length === 6 &&
        sub[1] === 'runs' &&
        sub[3] === 'workers' &&
        sub[5] === 'preview' &&
        method === 'GET'
      ) {
        const preview = await this.fleetManager.getWorkerPreview(rt, sub[2], sub[4]);
        writeJson(res, 200, preview, corsOrigin);
        return true;
      }
      if (
        sub.length === 4 &&
        sub[1] === 'runs' &&
        sub[3] === 'preview' &&
        method === 'GET'
      ) {
        const previews = await this.fleetManager.getRunPreviews(rt, sub[2]);
        writeJson(res, 200, previews, corsOrigin);
        return true;
      }
      if (
        sub.length === 6 &&
        sub[1] === 'runs' &&
        sub[3] === 'workers' &&
        sub[5] === 'skills' &&
        (method === 'PATCH' || method === 'PUT')
      ) {
        const body = await readJsonBody<UpdateFleetWorkerSkillsRequest>(req);
        const result = this.fleetManager.updateWorkerSkills(
          rt,
          sub[2],
          sub[4],
          Array.isArray(body?.equippedSkills) ? body.equippedSkills : []
        );
        writeJson(res, 200, result, corsOrigin);
        return true;
      }
      if (
        sub.length === 6 &&
        sub[1] === 'runs' &&
        sub[3] === 'mailbox' &&
        sub[5] === 'reply' &&
        method === 'POST'
      ) {
        const body = await readJsonBody<ReplyFleetMailboxRequest>(req);
        const run = await this.fleetManager.replyMailbox(
          rt,
          sub[2],
          sub[4],
          body?.answer || '',
          body?.fromWorkerId
        );
        writeJson(res, 200, { workspaceId: rt.id, run }, corsOrigin);
        return true;
      }
    }

    // Snapshots: /snapshots, /snapshots/:snapId/rollback
    if (sub[0] === 'snapshots') {
      if (sub.length === 1 && method === 'GET') {
        const snapshots = rt.timeMachine.listSnapshots();
        writeJson(res, 200, { workspaceId: rt.id, snapshots }, corsOrigin);
        return true;
      }
      if (sub.length === 3 && sub[2] === 'rollback' && method === 'POST') {
        const snapId = sub[1];
        const result = rt.timeMachine.rollback(snapId);
        if (!result.record) {
          throw new DaemonHttpError(404, 'SNAPSHOT_NOT_FOUND', `Snapshot not found: ${snapId}`);
        }
        for (const rel of result.restoredFiles) {
          try {
            const exists = await rt.workspace.exists(rel);
            if (exists) {
              await rt.searchIndex.indexFile(rel, true);
            } else {
              rt.searchIndex.removePath(rel);
            }
          } catch {
            // Best-effort index refresh
          }
        }
        rt.searchIndex.save();
        writeJson(
          res,
          200,
          {
            workspaceId: rt.id,
            snapshotId: snapId,
            restoredFiles: result.restoredFiles,
          },
          corsOrigin
        );
        return true;
      }
    }

    // Settings: GET/PUT /settings
    if (sub.length === 1 && sub[0] === 'settings') {
      if (method === 'GET') {
        writeJson(res, 200, { workspaceId: rt.id, settings: rt.settings }, corsOrigin);
        return true;
      }
      if (method === 'PUT') {
        const body = await readJsonBody<UpdateWorkspaceSettingsRequest>(req);
        const patch = body?.settings && typeof body.settings === 'object' ? body.settings : {};
        const settings = rt.updateSettings(patch);
        writeJson(res, 200, { workspaceId: rt.id, settings }, corsOrigin);
        return true;
      }
    }

    // Bots: GET/PUT /bots, DELETE /bots/:botId
    if (sub[0] === 'bots') {
      if (sub.length === 1 && method === 'GET') {
        writeJson(
          res,
          200,
          {
            workspaceId: rt.id,
            activeBotId: rt.settings.activeBotId || 'default',
            bots: rt.listBots(),
          },
          corsOrigin
        );
        return true;
      }
      if (sub.length === 1 && method === 'PUT') {
        const body = await readJsonBody<UpsertBotRequest>(req);
        if (!body?.bot || typeof body.bot !== 'object') {
          throw new DaemonHttpError(400, 'INVALID_BOT', 'bot payload is required.');
        }
        const bots = rt.upsertBot(body.bot);
        writeJson(
          res,
          200,
          {
            workspaceId: rt.id,
            activeBotId: rt.settings.activeBotId || 'default',
            bots,
          },
          corsOrigin
        );
        return true;
      }
      if (sub.length === 2 && method === 'DELETE') {
        const deleted = rt.deleteBot(sub[1]);
        if (!deleted) {
          throw new DaemonHttpError(404, 'BOT_NOT_FOUND', `Bot not found or protected: ${sub[1]}`);
        }
        writeJson(res, 200, { ok: true, workspaceId: rt.id, botId: sub[1] }, corsOrigin);
        return true;
      }
    }

    // Connectors sync: POST /connectors/sync
    if (sub.length === 2 && sub[0] === 'connectors' && sub[1] === 'sync' && method === 'POST') {
      const body = await readJsonBody<ConnectorSyncRequest>(req);
      const response = await this.handleConnectorSync(rt, body);
      writeJson(res, 200, response, corsOrigin);
      return true;
    }

    // Files: GET /files, GET /files/read?path=..., PUT /files/write, POST /files/pin
    if (sub[0] === 'files') {
      if (sub.length === 1 && method === 'GET') {
        const isCodeWs = rt.record.kind !== 'obsidian-vault';
        const files: Array<{
          path: string;
          basename: string;
          extension: string;
          mtimeMs: number;
          size: number;
          pinned: boolean;
        }> = [];
        const folderSet = new Set<string>();
        let blockedCount = 0;

        const SKIP_DIRS = new Set([
          'node_modules', '.git', '__pycache__', '.venv', 'venv', 'dist', 'build', '.next', '.cache',
        ]);

        if (isCodeWs && rt.record.basePath && fs.existsSync(rt.record.basePath)) {
          const CODE_EXTS = new Set([
            '.md', '.py', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
            '.json', '.yaml', '.yml', '.toml', '.sh', '.html', '.css', '.sql', '.go', '.rs',
          ]);
          const walkCodeFiles = (dirAbs: string, relPrefix: string, depth: number) => {
            if (depth > 5 || files.length >= 450) return;
            let entries: fs.Dirent[] = [];
            try {
              entries = fs.readdirSync(dirAbs, { withFileTypes: true });
            } catch {
              return;
            }
            for (const entry of entries) {
              if (files.length >= 450) break;
              if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;
              if (entry.isDirectory()) {
                if (SKIP_DIRS.has(entry.name)) continue;
                const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
                if (rt.privacy.isPathBlocked(nextRel)) {
                  blockedCount += 1;
                  continue;
                }
                if (folderSet.size < 250) {
                  folderSet.add(nextRel);
                }
                walkCodeFiles(path.join(dirAbs, entry.name), nextRel, depth + 1);
              } else if (entry.isFile()) {
                const ext = path.extname(entry.name).toLowerCase();
                if (!CODE_EXTS.has(ext)) continue;
                const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
                if (rt.privacy.isPathBlocked(relPath)) {
                  blockedCount += 1;
                  continue;
                }
                try {
                  const st = fs.statSync(path.join(dirAbs, entry.name));
                  let pinned = false;
                  if (ext === '.md' && st.size <= 256 * 1024) {
                    try {
                      pinned = isMarkdownContentPinned(fs.readFileSync(path.join(dirAbs, entry.name), 'utf8'));
                    } catch {
                      pinned = false;
                    }
                  }
                  files.push({
                    path: relPath,
                    basename: entry.name,
                    extension: ext.slice(1),
                    mtimeMs: st.mtimeMs,
                    size: st.size,
                    pinned,
                  });
                } catch {
                  // ignore unreadable file
                }
              }
            }
          };
          walkCodeFiles(rt.record.basePath, '', 0);
        } else {
          const all = await rt.workspace.listMarkdownFiles();
          for (const f of all) {
            if (rt.privacy.isPathBlocked(f.path)) {
              blockedCount += 1;
              continue;
            }
            let pinned = false;
            try {
              const raw = await rt.workspace.readText(f.path);
              pinned = isMarkdownContentPinned(raw);
            } catch {
              pinned = false;
            }
            files.push({ ...f, pinned });
          }
          if (rt.record.basePath && fs.existsSync(rt.record.basePath)) {
            const walkVaultDirs = (dirAbs: string, relPrefix: string, depth: number) => {
              if (depth > 5 || folderSet.size >= 250) return;
              let entries: fs.Dirent[] = [];
              try {
                entries = fs.readdirSync(dirAbs, { withFileTypes: true });
              } catch {
                return;
              }
              for (const entry of entries) {
                if (folderSet.size >= 250) break;
                if (!entry.isDirectory()) continue;
                if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
                const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
                if (rt.privacy.isPathBlocked(nextRel)) continue;
                folderSet.add(nextRel);
                walkVaultDirs(path.join(dirAbs, entry.name), nextRel, depth + 1);
              }
            };
            walkVaultDirs(rt.record.basePath, '', 0);
          }
        }
        files.sort((a, b) => a.path.localeCompare(b.path));
        const folders = Array.from(folderSet).sort((a, b) => a.localeCompare(b));
        writeJson(res, 200, { workspaceId: rt.id, files, folders, blockedCount }, corsOrigin);
        return true;
      }
      if (sub.length === 2 && sub[1] === 'mkdir' && method === 'POST') {
        const body = await readJsonBody<{ path?: string }>(req);
        const rawPath = String(body?.path || '').trim().replace(/^\/+|\/+$/g, '');
        if (!rawPath) throw new DaemonHttpError(400, 'PATH_REQUIRED', 'path is required.');
        let safeRel: string;
        try {
          safeRel = rt.workspace.resolveSafePath(rawPath).relPosix;
        } catch (err) {
          throw new DaemonHttpError(403, 'PATH_FORBIDDEN', err instanceof Error ? err.message : 'Invalid path');
        }
        if (rt.privacy.isPathBlocked(safeRel)) {
          throw new DaemonHttpError(403, 'PRIVACY_BLOCKED', `PrivacyGuard blocked: ${safeRel}`);
        }
        await rt.workspace.ensureDir(safeRel);
        writeJson(res, 200, { ok: true, workspaceId: rt.id, path: safeRel }, corsOrigin);
        return true;
      }
      if (sub.length === 2 && sub[1] === 'raw' && method === 'GET') {
        const rawPath = parsedUrl.searchParams.get('path') || '';
        if (!rawPath) throw new DaemonHttpError(400, 'PATH_REQUIRED', 'path query param is required.');
        let resolved: { absPath: string; relPosix: string };
        try {
          resolved = rt.workspace.resolveSafePath(rawPath);
        } catch (err) {
          throw new DaemonHttpError(403, 'PATH_FORBIDDEN', err instanceof Error ? err.message : 'Invalid path');
        }
        if (rt.privacy.isPathBlocked(resolved.relPosix)) {
          throw new DaemonHttpError(403, 'PRIVACY_BLOCKED', `PrivacyGuard blocked: ${resolved.relPosix}`);
        }
        const ext = path.extname(resolved.absPath).toLowerCase();
        const MIME_BY_EXT: Record<string, string> = {
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.webp': 'image/webp',
          '.gif': 'image/gif',
          '.svg': 'image/svg+xml',
          '.ico': 'image/x-icon',
          '.bmp': 'image/bmp',
          '.pdf': 'application/pdf',
        };
        const contentType = MIME_BY_EXT[ext];
        if (!contentType) {
          throw new DaemonHttpError(415, 'UNSUPPORTED_MEDIA_TYPE', `Unsupported raw asset type: ${ext}`);
        }
        if (!fs.existsSync(resolved.absPath) || !fs.statSync(resolved.absPath).isFile()) {
          throw new DaemonHttpError(404, 'FILE_NOT_FOUND', `Asset not found: ${resolved.relPosix}`);
        }
        const stat = fs.statSync(resolved.absPath);
        if (stat.size > 25 * 1024 * 1024) {
          throw new DaemonHttpError(413, 'ASSET_TOO_LARGE', 'Asset exceeds 25MB limit.');
        }
        const buf = fs.readFileSync(resolved.absPath);
        const headers: Record<string, string | number> = {
          'Content-Type': contentType,
          'Content-Length': buf.length,
          'Cache-Control': 'private, max-age=60',
          'X-Content-Type-Options': 'nosniff',
        };
        if (corsOrigin) {
          headers['Access-Control-Allow-Origin'] = corsOrigin;
          headers['Vary'] = 'Origin';
        }
        res.writeHead(200, headers);
        res.end(buf);
        return true;
      }
      if (sub.length === 2 && sub[1] === 'read' && method === 'GET') {
        const rawPath = parsedUrl.searchParams.get('path') || '';
        if (!rawPath) throw new DaemonHttpError(400, 'PATH_REQUIRED', 'path query param is required.');
        let safeRel: string;
        try {
          safeRel = rt.workspace.resolveSafePath(rawPath).relPosix;
        } catch (err) {
          throw new DaemonHttpError(403, 'PATH_FORBIDDEN', err instanceof Error ? err.message : 'Invalid path');
        }
        if (rt.privacy.isPathBlocked(safeRel)) {
          throw new DaemonHttpError(403, 'PRIVACY_BLOCKED', `PrivacyGuard blocked: ${safeRel}`);
        }
        const meta = await rt.workspace.getFileByPath(safeRel);
        if (!meta) throw new DaemonHttpError(404, 'FILE_NOT_FOUND', `File not found: ${safeRel}`);
        const content = await rt.workspace.readText(safeRel);
        const pinned = isMarkdownContentPinned(content);
        const oneHopLinks = await rt.workspace.resolveOneHopLinks(safeRel, 12);
        writeJson(
          res,
          200,
          {
            workspaceId: rt.id,
            path: safeRel,
            content,
            pinned,
            mtimeMs: meta.mtimeMs,
            size: meta.size,
            oneHopLinks: oneHopLinks.filter((l) => !rt.privacy.isPathBlocked(l.path)),
          },
          corsOrigin
        );
        return true;
      }
      if (sub.length === 2 && sub[1] === 'write' && method === 'PUT') {
        const body = await readJsonBody<{ path?: string; content?: string; label?: string }>(req);
        const rawPath = String(body?.path || '').trim();
        if (!rawPath) throw new DaemonHttpError(400, 'PATH_REQUIRED', 'path is required.');
        let safeRel: string;
        try {
          safeRel = rt.workspace.resolveSafePath(rawPath).relPosix;
        } catch (err) {
          throw new DaemonHttpError(403, 'PATH_FORBIDDEN', err instanceof Error ? err.message : 'Invalid path');
        }
        if (rt.privacy.isPathBlocked(safeRel)) {
          throw new DaemonHttpError(403, 'PRIVACY_BLOCKED', `PrivacyGuard blocked: ${safeRel}`);
        }
        const content = String(body?.content ?? '');
        const cap = rt.timeMachine.captureSingleFileBeforeWrite(safeRel, body?.label || `Edit ${safeRel}`);
        await rt.workspace.writeText(safeRel, content);
        const snap = cap.commit([safeRel]);
        try {
          await rt.searchIndex.indexFile(safeRel, true);
          rt.searchIndex.save();
        } catch {
          // best effort
        }
        writeJson(res, 200, { ok: true, workspaceId: rt.id, path: safeRel, snapshotId: snap?.id }, corsOrigin);
        return true;
      }
      if (sub.length === 2 && sub[1] === 'pin' && method === 'POST') {
        const body = await readJsonBody<{ path?: string; pinned?: boolean }>(req);
        const rawPath = String(body?.path || '').trim();
        if (!rawPath) throw new DaemonHttpError(400, 'PATH_REQUIRED', 'path is required.');
        let safeRel: string;
        try {
          safeRel = rt.workspace.resolveSafePath(rawPath).relPosix;
        } catch (err) {
          throw new DaemonHttpError(403, 'PATH_FORBIDDEN', err instanceof Error ? err.message : 'Invalid path');
        }
        if (rt.privacy.isPathBlocked(safeRel)) {
          throw new DaemonHttpError(403, 'PRIVACY_BLOCKED', `PrivacyGuard blocked: ${safeRel}`);
        }
        const pinned = Boolean(body?.pinned);
        await rt.memoryCompiler.setNotePinned(safeRel, pinned);
        if (rt.settings.autoCompileMemory) {
          try {
            await rt.memoryCompiler.compile();
          } catch {
            // non-fatal
          }
        }
        writeJson(res, 200, { ok: true, workspaceId: rt.id, path: safeRel, pinned }, corsOrigin);
        return true;
      }
    }

    // Memory Compiler status & compile: GET /memory/status, POST /memory/compile
    if (sub[0] === 'memory' && sub.length === 2) {
      if (sub[1] === 'status' && method === 'GET') {
        const { allowed: pinnedFiles, blockedPrivate } = await rt.memoryCompiler.getPinnedMemoryFiles();
        const { totalBytes, fileSizes } = await rt.memoryCompiler.measurePinnedMemoryBytes(pinnedFiles);
        const facts = rt.isolationStore.listMemoryFacts();
        const outputs = await rt.isolationStore.listVaultOutputNotes();
        writeJson(
          res,
          200,
          {
            workspaceId: rt.id,
            pinnedFiles,
            blockedPrivateCount: blockedPrivate.length,
            totalBytes,
            byteLimit: ANTIGRAVITY_RULE_BYTE_LIMIT,
            fileSizes,
            targets: rt.settings.memoryTargets,
            injectInPrompt: rt.settings.injectPinnedMemoryInPrompt !== false,
            facts,
            outputs,
          },
          corsOrigin
        );
        return true;
      }
      if (sub[1] === 'compile' && method === 'POST') {
        const body = await readJsonBody<{ targets?: Partial<MemoryTargetsConfig> }>(req);
        if (body?.targets && typeof body.targets === 'object') {
          rt.updateSettings({
            memoryTargets: { ...rt.settings.memoryTargets, ...body.targets },
          });
        }
        const result = await rt.memoryCompiler.compile();
        writeJson(res, 200, { ok: true, workspaceId: rt.id, result }, corsOrigin);
        return true;
      }
    }

    // Live Brain Radar: GET /radar?limit=15
    if (sub.length === 1 && sub[0] === 'radar' && method === 'GET') {
      const limit = Math.max(1, Math.min(50, Number(parsedUrl.searchParams.get('limit') || 15) || 15));
      const activities = await rt.sessionStore.getWorkspaceLiveActivity(limit);
      writeJson(res, 200, { workspaceId: rt.id, activities }, corsOrigin);
      return true;
    }

    // Obsidian-style Spherical Knowledge Graph: GET /graph?maxNodes=900
    if (sub.length === 1 && sub[0] === 'graph' && method === 'GET') {
      const maxNodes = Math.max(60, Math.min(1500, Number(parsedUrl.searchParams.get('maxNodes') || 900) || 900));
      const bridgeDir = (rt.settings.bridgeDir || '_synapse_bridge').replace(/^\/+|\/+$/g, '');
      const allMd = await rt.workspace.listMarkdownFiles();
      const allowed = allMd
        .filter((f) => {
          const norm = f.path.replace(/\\/g, '/');
          if (norm.startsWith('.')) return false;
          if (bridgeDir && (norm === bridgeDir || norm.startsWith(`${bridgeDir}/`))) return false;
          if (norm.startsWith('_antigravity_bridge/')) return false;
          if (rt.privacy.isFileBlocked(f)) return false;
          return true;
        })
        .sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));

      const slice = allowed.slice(0, maxNodes);
      const basenameMap = new Map<string, string>();
      const pathSet = new Set<string>();
      const folderCounts = new Map<string, number>();

      for (const f of slice) {
        pathSet.add(f.path);
        const key = f.basename.toLowerCase();
        if (!basenameMap.has(key)) basenameMap.set(key, f.path);
        const segs = f.path.split('/');
        const group = segs.length > 1 ? segs[0] : '根目录';
        folderCounts.set(group, (folderCounts.get(group) || 0) + 1);
      }

      const nodesMap = new Map<string, WorkspaceGraphNode>();
      const edges: WorkspaceGraphEdge[] = [];
      const edgeSeen = new Set<string>();
      const addEdge = (source: string, target: string, kind: WorkspaceGraphEdge['kind']) => {
        if (source === target) return;
        const k = source < target ? `${source}|${target}|${kind}` : `${target}|${source}|${kind}`;
        if (edgeSeen.has(k)) return;
        edgeSeen.add(k);
        edges.push({ source, target, kind });
      };

      // Add folder cluster hub nodes for folders with >= 2 notes
      for (const [folderName, count] of folderCounts.entries()) {
        if (count >= 2) {
          const hubId = `folder:${folderName}`;
          nodesMap.set(hubId, {
            id: hubId,
            label: folderName,
            group: folderName,
            kind: 'folder',
            degree: count,
            size: count * 1024,
          });
        }
      }

      for (const f of slice) {
        const segs = f.path.split('/');
        const group = segs.length > 1 ? segs[0] : '根目录';
        let snippet = '';
        const tags: string[] = [];
        try {
          const raw = await rt.workspace.readText(f.path);
          const safe = rt.privacy.sanitizeText(raw);
          snippet = safe
            .replace(/^---[\s\S]*?---/, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 120);

          // Parse [[wikilinks]]
          for (const m of safe.matchAll(/\[\[([^\]|#]+)(?:[#|][^\]]+)?\]\]/g)) {
            const targetName = m[1].trim();
            if (!targetName) continue;
            const resolved =
              (pathSet.has(targetName) ? targetName : null) ||
              (pathSet.has(`${targetName}.md`) ? `${targetName}.md` : null) ||
              basenameMap.get(targetName.toLowerCase()) ||
              basenameMap.get(targetName.split('/').pop()?.toLowerCase() || '');
            if (resolved) {
              addEdge(f.path, resolved, 'wikilink');
            }
          }

          // Parse #tags (up to 4)
          for (const tm of safe.matchAll(/(?:^|\s)#([a-zA-Z0-9_\u4e00-\u9fa5/-]{2,28})/g)) {
            const tag = tm[1];
            if (tags.length < 4 && !tags.includes(tag)) tags.push(tag);
          }
        } catch {
          // ignore unreadable note
        }

        nodesMap.set(f.path, {
          id: f.path,
          label: f.basename,
          path: f.path,
          group,
          kind: 'note',
          degree: 0,
          size: f.size || 256,
          snippet,
          tags,
        });

        const hubId = `folder:${group}`;
        if (nodesMap.has(hubId)) {
          addEdge(hubId, f.path, 'folder');
        }
      }

      // Add #tag semantic bridge nodes for tags shared across >= 2 notes (top 40)
      const tagFiles = new Map<string, string[]>();
      for (const n of nodesMap.values()) {
        if (n.kind !== 'note' || !n.tags?.length) continue;
        for (const tag of n.tags) {
          const arr = tagFiles.get(tag) || [];
          arr.push(n.id);
          tagFiles.set(tag, arr);
        }
      }
      const sharedTags = [...tagFiles.entries()]
        .filter(([, list]) => list.length >= 2)
        .sort((a, b) => b[1].length - a[1].length)
        .slice(0, 40);
      for (const [tag, list] of sharedTags) {
        const tagId = `tag:${tag}`;
        nodesMap.set(tagId, {
          id: tagId,
          label: `#${tag}`,
          group: '标签',
          kind: 'tag',
          degree: list.length,
          size: list.length * 512,
        });
        for (const noteId of list) {
          addEdge(tagId, noteId, 'tag');
        }
      }

      // Compute final degrees
      for (const e of edges) {
        const sn = nodesMap.get(e.source);
        const tn = nodesMap.get(e.target);
        if (sn) sn.degree += 1;
        if (tn) tn.degree += 1;
      }

      const clusters = [...folderCounts.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 24);

      const payload: WorkspaceGraphResponse = {
        workspaceId: rt.id,
        nodes: [...nodesMap.values()],
        edges,
        totalFiles: allowed.length,
        clusters,
      };
      writeJson(res, 200, payload, corsOrigin);
      return true;
    }

    // External Antigravity History: GET /history/external?filter=current&q=
    if (sub.length === 2 && sub[0] === 'history' && sub[1] === 'external' && method === 'GET') {
      const filter = parsedUrl.searchParams.get('filter') || 'current';
      const query = (parsedUrl.searchParams.get('q') || '').trim().toLowerCase();
      const isolated = rt.settings.isolateVaultWorkspace !== false;
      const fetched = await rt.sessionStore.getConversations(200);
      let list = fetched.sessions || [];
      if (isolated || filter === 'current') {
        list = list.filter((s) => rt.sessionStore.sessionBelongsToVault(s));
      } else if (filter === 'ide') {
        list = list.filter((s) => s._source === 'ide');
      } else if (filter === 'cli') {
        list = list.filter((s) => s._source === 'cli');
      }
      if (query) {
        list = list.filter(
          (s) =>
            (s.title || '').toLowerCase().includes(query) ||
            (s.preview || '').toLowerCase().includes(query)
        );
      }
      writeJson(
        res,
        200,
        {
          workspaceId: rt.id,
          isolated,
          readerUsed: fetched.readerUsed,
          error: fetched.error,
          sessions: list.slice(0, 80),
        },
        corsOrigin
      );
      return true;
    }

    // Local Hybrid Search: GET /search?q=...&topK=8, POST /search/rebuild
    if (sub[0] === 'search') {
      if (sub.length === 1 && method === 'GET') {
        const q = (parsedUrl.searchParams.get('q') || '').trim();
        const topK = Math.max(1, Math.min(30, Number(parsedUrl.searchParams.get('topK') || 8) || 8));
        await rt.searchIndex.rebuildOrSync(false);
        const hits = q ? await rt.searchIndex.search(q, topK) : [];
        writeJson(
          res,
          200,
          { workspaceId: rt.id, query: q, hits, indexedCount: rt.searchIndex.getDocumentCount() },
          corsOrigin
        );
        return true;
      }
      if (sub.length === 2 && sub[1] === 'rebuild' && method === 'POST') {
        const started = Date.now();
        const stats = await rt.searchIndex.rebuildOrSync(true);
        rt.searchIndex.save();
        writeJson(
          res,
          200,
          { ok: true, workspaceId: rt.id, total: stats.total, indexed: stats.indexed, durationMs: Date.now() - started },
          corsOrigin
        );
        return true;
      }
    }

    // Diagnostics & License: GET /diagnostics, GET /license
    if (sub.length === 1 && sub[0] === 'diagnostics' && method === 'GET') {
      const env = detectLocalEnvironment(rt.settings);
      const whisperCli = resolveLocalWhisperCli(rt.settings.sttCommandPath);
      const sttEndpoint = resolveSttEndpointConfig(rt.settings);
      const license = rt.licenseManager.getStatus();
      const mcpCandidate = path.resolve(process.cwd(), 'mcp-server/dist/synapse-mcp.mjs');
      const items: DiagnosticItem[] = [
        {
          label: 'Antigravity CLI (agy)',
          status: env.agyBin ? 'ok' : 'warn',
          detail: env.agyBin || 'Not detected in PATH',
        },
        {
          label: 'Claude Code CLI',
          status: env.claudeBin ? 'ok' : 'warn',
          detail: env.claudeBin || 'Not detected in PATH',
        },
        {
          label: 'Codex CLI',
          status: env.codexBin ? 'ok' : 'warn',
          detail: env.codexBin || 'Not detected in PATH',
        },
        {
          label: 'Voice STT Backend',
          status: sttEndpoint || whisperCli ? 'ok' : 'warn',
          detail: sttEndpoint
            ? `Whisper API (${sttEndpoint.model})`
            : whisperCli
            ? `Local ${whisperCli.flavor} (${whisperCli.bin})`
            : 'Configure Whisper API or whisper-cli in Settings',
        },
        {
          label: 'Privacy Firewall',
          status: rt.settings.privacy.enabled ? 'ok' : 'warn',
          detail: rt.settings.privacy.enabled
            ? `Active (${rt.settings.privacy.blockedFolders.length} blocked folders, secret redaction ${rt.settings.privacy.redactSecrets ? 'ON' : 'OFF'})`
            : 'Disabled',
        },
        {
          label: 'MCP Server Bundle',
          status: fs.existsSync(mcpCandidate) ? 'ok' : 'warn',
          detail: fs.existsSync(mcpCandidate) ? mcpCandidate : 'Run npm run build:mcp to generate stdio MCP binary',
        },
        {
          label: 'Pro License Status',
          status: license.isPro ? 'ok' : 'warn',
          detail: `${license.status}${license.holder ? ` (${license.holder})` : ''}${license.trialDaysRemaining ? ` · ${license.trialDaysRemaining}d trial` : ''}`,
        },
      ];
      writeJson(res, 200, { workspaceId: rt.id, items, license, mcpServerPath: fs.existsSync(mcpCandidate) ? mcpCandidate : '' }, corsOrigin);
      return true;
    }

    if (sub.length === 1 && sub[0] === 'license' && method === 'GET') {
      writeJson(res, 200, { workspaceId: rt.id, license: rt.licenseManager.getStatus() }, corsOrigin);
      return true;
    }

    // Model Discovery: POST /models/discover
    if (sub.length === 2 && sub[0] === 'models' && sub[1] === 'discover' && method === 'POST') {
      const body = await readJsonBody<{ apiBaseUrl?: string; apiKey?: string }>(req);
      const baseUrl = String(body?.apiBaseUrl || rt.settings.apiBaseUrl || '').trim();
      const apiKey = String(body?.apiKey ?? rt.settings.apiKey ?? '').trim();
      const modelsUrl = resolveModelsUrl(baseUrl);
      try {
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        const resp = await performHttp({ url: modelsUrl, method: 'GET', headers, timeoutMs: 8000 });
        if (resp.status < 200 || resp.status >= 300) {
          writeJson(res, 200, { models: [], error: `HTTP ${resp.status} from ${modelsUrl}` }, corsOrigin);
          return true;
        }
        const data = resp.json as { data?: Array<{ id?: string }>; models?: Array<{ name?: string; id?: string }> } | null;
        const models: string[] = [];
        if (Array.isArray(data?.data)) {
          for (const item of data.data) {
            if (item?.id) models.push(String(item.id));
          }
        } else if (Array.isArray(data?.models)) {
          for (const item of data.models) {
            const id = item?.id || item?.name;
            if (id) models.push(String(id));
          }
        }
        writeJson(res, 200, { models: Array.from(new Set(models)).sort() }, corsOrigin);
      } catch (err) {
        writeJson(res, 200, { models: [], error: err instanceof Error ? err.message : 'Model discovery failed' }, corsOrigin);
      }
      return true;
    }

    // Voice STT Transcription: POST /voice/transcribe
    if (sub.length === 2 && sub[0] === 'voice' && sub[1] === 'transcribe' && method === 'POST') {
      const body = await readJsonBody<{ audioBase64?: string }>(req);
      const b64 = String(body?.audioBase64 || '').trim();
      if (!b64) throw new DaemonHttpError(400, 'AUDIO_REQUIRED', 'audioBase64 is required.');
      const wavBytes = new Uint8Array(Buffer.from(b64, 'base64'));
      try {
        const result = await transcribeAudioBuffer(wavBytes, rt.settings);
        writeJson(res, 200, { ok: true, workspaceId: rt.id, text: result.text, provider: result.provider }, corsOrigin);
      } catch (err) {
        if (err instanceof Error && err.name === 'VoiceSttError') {
          const code = (err as { code?: string }).code || 'STT_ERROR';
          throw new DaemonHttpError(400, code, err.message);
        }
        throw err;
      }
      return true;
    }

    // Prompt Optimizer (Sparkle): POST /prompt/optimize
    if (sub.length === 2 && sub[0] === 'prompt' && sub[1] === 'optimize' && method === 'POST') {
      const body = await readJsonBody<{
        prompt?: string;
        engineMode?: string;
        activeFile?: string;
      }>(req);
      const rawPrompt = String(body?.prompt || '').trim();
      if (!rawPrompt) {
        throw new DaemonHttpError(400, 'PROMPT_REQUIRED', 'prompt is required.');
      }

      const started = Date.now();
      const discovery = await this.getDiscoveredAgentsSnapshot(rt.id, false);
      const allAgents = discovery.agents || [];
      const activeProviderKey =
        rt.settings.apiKey?.trim() ||
        rt.settings.apiProviderConfigs?.[rt.settings.apiProvider]?.apiKey?.trim() ||
        '';
      const apiAgents = allAgents.filter(
        (a) => a.driver === 'api-provider' && Boolean(a.apiBaseUrl) && Boolean(a.apiKey)
      );
      const fastApiAgent =
        apiAgents.find((a) => /(?:29b|a4b|mini|flash|lite|turbo|haiku|small|fast|7b|8b|14b)/i.test(a.defaultModel || '')) ||
        apiAgents[0];
      const requestedEngine = String(body?.engineMode || '').trim();
      const targetAgentId = activeProviderKey
        ? 'api'
        : fastApiAgent
        ? fastApiAgent.id
        : requestedEngine && requestedEngine !== 'fbp'
        ? requestedEngine
        : rt.settings.engineMode && rt.settings.engineMode !== 'fbp'
        ? rt.settings.engineMode
        : 'agy';

      const optInstruction = [
        '你是幕后的提示词改写器（严禁把“Prompt 工程专家”写进改写后的角色设定里）。请将下方用户的原始口语或简短需求，改写为直接发送给 AI 助手执行的专业级提示词。',
        '',
        '严格要求：',
        '1. 保持用户原始语言（中文保持中文，英文保持英文）。',
        '2. 完整保留原始提示词中的 @文件名、[[双链]]、/斜杠命令、文件路径、代码标识符、专有名词、数值与业务意图，不得篡改或编造未提及的事实。',
        '3. 根据用户的实际业务领域自动匹配合适的执行角色，补全清晰的任务目标、关键约束与期望输出格式，保持简洁精炼、拒绝废话。',
        '4. 只直接输出改写后的提示词正文，不要输出任何开场白、不要解释修改理由、不要用 ``` 代码块包裹整段输出。',
        body?.activeFile ? `5. 当前工作区关联文件参考：${body.activeFile}` : '',
        '',
        '--- 用户原始输入 ---',
        rawPrompt,
      ]
        .filter(Boolean)
        .join('\n');

      const exec = dispatchAnyAgent(
        targetAgentId,
        {
          prompt: optInstruction,
          contextBlock: '',
          history: [],
          cwd: rt.record.basePath,
          settings: {
            ...rt.settings,
            autoRagEnabled: false,
          },
        },
        {},
        allAgents
      );

      let timeoutHandle: NodeJS.Timeout | null = null;
      try {
        const result = await Promise.race([
          exec.promise,
          new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(() => {
              exec.abort();
              reject(new DaemonHttpError(504, 'OPTIMIZE_TIMEOUT', '提示词优化超时，请重试。'));
            }, 45000);
          }),
        ]);
        if (timeoutHandle) clearTimeout(timeoutHandle);

        let optimized = String(result.reply || '').trim();
        // Strip accidental markdown fence wrapper or conversational lead-in
        const fenceMatch = optimized.match(/^```(?:markdown|md|text|prompt)?\s*\n([\s\S]*?)\n```$/i);
        if (fenceMatch) optimized = fenceMatch[1].trim();
        optimized = optimized
          .replace(/^(?:好的[，,。！!]?\s*)?(?:这是|以下是)?(?:为您)?优化后的(?:专业)?提示词[：:]\s*/i, '')
          .trim();

        if (!optimized) {
          throw new DaemonHttpError(502, 'OPTIMIZE_EMPTY', '模型未返回有效的优化提示词。');
        }
        writeJson(
          res,
          200,
          {
            ok: true,
            workspaceId: rt.id,
            optimized,
            provider: result.engineTag || targetAgentId,
            durationMs: Date.now() - started,
          },
          corsOrigin
        );
      } catch (err) {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        throw err;
      }
      return true;
    }

    // Workspace Privacy Vault flag: PATCH|POST /privacy
    if (sub.length === 1 && sub[0] === 'privacy' && (method === 'PATCH' || method === 'POST')) {
      const body = await readJsonBody<PrivacyVaultToggleWorkspaceRequest>(req);
      const workspace = this.registry.setWorkspacePrivacy(rt.id, Boolean(body?.isPrivate));
      if (!workspace) {
        throw new DaemonHttpError(404, 'WORKSPACE_NOT_FOUND', `Workspace not found: ${rt.id}`);
      }
      writeJson(
        res,
        200,
        { ok: true, workspace, privacyVault: this.registry.getPrivacyVaultStatus() },
        corsOrigin
      );
      return true;
    }

    // Skills Hub Recommender & Safe Installer: POST /skills/hub/recommend, POST /skills/hub/install
    if (sub.length === 3 && sub[0] === 'skills' && sub[1] === 'hub' && method === 'POST') {
      if (sub[2] === 'recommend') {
        const body = await readJsonBody<SkillsHubRecommendRequest>(req);
        const discovered = await this.discoverWorkspaceSkills(rt);
        const installedSlugs = new Set<string>();
        for (const s of discovered) {
          installedSlugs.add(s.cmd.replace(/^\/+/, '').toLowerCase());
          if (s.path && path.basename(s.path).toLowerCase() === 'skill.md') {
            installedSlugs.add(path.basename(path.dirname(s.path)).toLowerCase());
          }
        }
        const hubSkillsDir = path.join(os.homedir(), '.synapse-agent', 'skills');
        if (fs.existsSync(hubSkillsDir)) {
          try {
            for (const ent of fs.readdirSync(hubSkillsDir, { withFileTypes: true })) {
              if (ent.isDirectory() && !ent.name.startsWith('.')) {
                installedSlugs.add(ent.name.toLowerCase());
              }
            }
          } catch {
            // ignore unreadable skills directory
          }
        }
        const recommendation = await recommendSkillsHub(body || {}, installedSlugs);
        writeJson(res, 200, recommendation, corsOrigin);
        return true;
      }

      if (sub[2] === 'install') {
        const body = await readJsonBody<SkillsHubInstallRequest>(req);
        const hubSkillsDir = path.join(os.homedir(), '.synapse-agent', 'skills');
        let installed: { slug: string; filePath: string; skillCommand: string; content: string };
        try {
          installed = await installSkillFromHub(body, hubSkillsDir);
        } catch (err) {
          throw new DaemonHttpError(
            400,
            'SKILL_INSTALL_FAILED',
            err instanceof Error ? err.message : 'Failed to install skill from hub.'
          );
        }

        let boundBotId: string | undefined;
        const requestedBotId = String(body?.bindBotId || '').trim();
        if (requestedBotId && requestedBotId !== 'default') {
          const existingBots = Array.isArray(rt.settings.bots) ? [...rt.settings.bots] : [];
          let targetIdx = existingBots.findIndex((b) => b.id === requestedBotId);
          if (targetIdx < 0) {
            const fromAll = rt.listBots().find((b) => b.id === requestedBotId);
            if (fromAll) {
              existingBots.push({ ...fromAll });
              targetIdx = existingBots.length - 1;
            }
          }
          if (targetIdx >= 0) {
            const targetBot = existingBots[targetIdx];
            const prevSkills = Array.isArray(targetBot.equippedSkills)
              ? targetBot.equippedSkills.filter(Boolean)
              : [];
            const nextSkills = prevSkills.includes(installed.slug)
              ? prevSkills
              : [...prevSkills, installed.slug];
            existingBots[targetIdx] = {
              ...targetBot,
              equippedSkills: nextSkills,
              updatedAt: new Date().toISOString(),
            };
            rt.settings.bots = existingBots;
            rt.saveSettings();
            boundBotId = requestedBotId;
          }
        }

        const response: SkillsHubInstallResponse = {
          ok: true,
          slug: installed.slug,
          path: installed.filePath,
          skillCommand: installed.skillCommand,
          ...(boundBotId ? { boundBotId } : {}),
        };
        invalidateGlobalSkillIndexCache();
        writeJson(res, 200, response, corsOrigin);
        return true;
      }
    }

    // Dynamic Skills, Workflows & Custom Slash Commands: GET /skills, POST /skills
    if (sub.length === 1 && sub[0] === 'skills') {
      if (method === 'GET') {
        const refresh =
          parsedUrl.searchParams.get('refresh') === '1' ||
          parsedUrl.searchParams.get('refresh') === 'true';
        const q = parsedUrl.searchParams.get('q') || '';
        const source = parsedUrl.searchParams.get('source') || '';
        const category = parsedUrl.searchParams.get('category') || '';
        const limitRaw = Number(parsedUrl.searchParams.get('limit') || '0');
        const offsetRaw = Number(parsedUrl.searchParams.get('offset') || '0');
        const includePrompt = parsedUrl.searchParams.get('includePrompt') !== '0';
        const { skills: allSkills, indexedAt } = await this.getAllWorkspaceSkills(rt, refresh);
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 120;
        const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0;
        const page = queryIndexedSkills(allSkills, indexedAt, {
          q,
          source,
          category,
          limit,
          offset,
          includePrompt,
        });
        writeJson(res, 200, { workspaceId: rt.id, ...page }, corsOrigin);
        return true;
      }
      if (method === 'POST') {
        const body = await readJsonBody<{
          name?: string;
          description?: string;
          argumentHint?: string;
          prompt?: string;
        }>(req);
        const rawName = String(body?.name || '').trim();
        if (!rawName) {
          throw new DaemonHttpError(400, 'SKILL_NAME_REQUIRED', 'Skill name is required.');
        }
        const slug =
          rawName
            .toLowerCase()
            .replace(/^\/+/, '')
            .replace(/[^a-z0-9_\u4e00-\u9fa5-]+/g, '-')
            .replace(/^-+|-+$/g, '') || 'custom-skill';
        const desc = String(body?.description || `Custom workspace slash command: /${slug}`).trim();
        const argHint = String(body?.argumentHint || '[参数或补充要求]').trim();
        const promptBody =
          String(body?.prompt || '').trim() ||
          `请围绕以下输入执行「${rawName}」任务，并给出结构化、可执行的 Markdown 输出：\n\n$ARGUMENTS`;
        const relPath = `.claude/commands/${slug}.md`;
        const mdContent = [
          '---',
          `name: ${rawName}`,
          `description: ${desc}`,
          `argument-hint: ${argHint}`,
          '---',
          '',
          promptBody,
          '',
        ].join('\n');
        const cap = rt.timeMachine.captureSingleFileBeforeWrite(relPath, `Create custom slash skill /${slug}`);
        await rt.workspace.writeText(relPath, mdContent);
        const snap = cap.commit([relPath]);
        invalidateGlobalSkillIndexCache();
        const { skills } = await this.getAllWorkspaceSkills(rt, true);
        const created = skills.find((s) => s.cmd === `/${slug}`) || {
          id: `claude-cmd:${slug}`,
          cmd: `/${slug}`,
          name: rawName,
          description: desc,
          argumentHint: argHint,
          source: 'claude-cmd' as const,
          sourceLabel: 'Claude Code',
          category: 'commands',
          path: relPath,
          prompt: promptBody,
        };
        writeJson(
          res,
          200,
          { ok: true, workspaceId: rt.id, path: relPath, cmd: `/${slug}`, snapshotId: snap?.id, skill: created },
          corsOrigin
        );
        return true;
      }
    }

    return false;
  }

  private readonly workspaceSkillsCache = new Map<
    string,
    { mtimeMs: number; indexedAt: string; skills: IndexedSkillRecord[] }
  >();

  private async getAllWorkspaceSkills(
    rt: WorkspaceRuntime,
    refresh = false
  ): Promise<{ skills: IndexedSkillRecord[]; indexedAt: string }> {
    const cached = this.workspaceSkillsCache.get(rt.id);
    if (!refresh && cached && Date.now() - cached.mtimeMs < 60_000) {
      return { skills: cached.skills, indexedAt: cached.indexedAt };
    }
    const results: IndexedSkillRecord[] = [];
    const seenIds = new Set<string>();
    const seenPaths = new Set<string>();

    const toSlug = (raw: string): string =>
      raw
        .trim()
        .toLowerCase()
        .replace(/^\/+/, '')
        .replace(/[^a-z0-9_\u4e00-\u9fa5:-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'skill';

    const pushUnique = (item: IndexedSkillRecord): void => {
      if (item.path && seenPaths.has(item.path)) return;
      let id = item.id;
      if (seenIds.has(id)) {
        id = `${item.id}:${results.length}`;
      }
      seenIds.add(id);
      if (item.path) seenPaths.add(item.path);
      results.push({ ...item, id });
    };

    // 1. Workspace built-in & custom Markdown workflows
    try {
      const workflows = await rt.workflowScheduler.refreshCustomTemplates();
      for (const wf of workflows) {
        const slug = toSlug(wf.id);
        pushUnique({
          id: `workflow:${slug}`,
          cmd: `/wf:${slug}`,
          name: wf.nameZh || wf.name,
          description: wf.descriptionZh || wf.description,
          argumentHint: wf.kind === 'writing-draft' || wf.isCustom ? '[主题/参数]' : undefined,
          source: 'workflow',
          sourceLabel: '工作流',
          category: '工作流',
          path: wf.sourcePath || `builtin:${wf.id}`,
          prompt: wf.customPrompt || wf.descriptionZh || wf.description,
          workflowId: wf.id,
        });
      }
    } catch {
      // ignore workflow refresh errors
    }

    // 2. Workspace SKILL.md files (recursive, respecting PrivacyGuard)
    const wsBase = rt.record.basePath;
    const isBlockedAbs = (absPath: string): boolean => {
      const rel = path.relative(wsBase, absPath).split(path.sep).join('/');
      if (rel.startsWith('..')) return false;
      return rt.privacy.isPathBlocked(rel);
    };

    const wsRoots: Array<{ dir: string; source: IndexedSkillRecord['source']; mode: 'nested-skill' | 'flat-md'; cat?: string }> = [
      { dir: path.join(wsBase, '.claude', 'commands'), source: 'claude-cmd', mode: 'flat-md', cat: '工作区命令' },
      { dir: path.join(wsBase, '.claude', 'skills'), source: 'claude-cmd', mode: 'nested-skill' },
      { dir: path.join(wsBase, '.agents', 'skills'), source: 'agents-skill', mode: 'nested-skill' },
      { dir: path.join(wsBase, '.gemini', 'skills'), source: 'agy-skill', mode: 'nested-skill' },
      { dir: wsBase, source: 'workspace-skill', mode: 'nested-skill' },
    ];
    for (const root of wsRoots) {
      const scanned = scanSkillsRootRecursive({
        rootDir: root.dir,
        source: root.source,
        mode: root.mode,
        maxDepth: root.dir === wsBase ? 3 : 4,
        maxFiles: 400,
        categoryPrefix: root.cat,
        isBlockedPath: isBlockedAbs,
      });
      for (const s of scanned) pushUnique(s);
    }

    // 3. Global user-level recursive skill index (~/.claude/skills 1,900+, ~/.agents, ~/.workbuddy, ~/.codex, ~/.gemini, ~/.synapse-agent)
    const globalRes = scanGlobalLocalSkills({ refresh });
    for (const s of globalRes.skills) pushUnique(s);

    this.workspaceSkillsCache.set(rt.id, {
      mtimeMs: Date.now(),
      indexedAt: globalRes.indexedAt,
      skills: results,
    });
    return { skills: results, indexedAt: globalRes.indexedAt };
  }

  private async discoverWorkspaceSkills(rt: WorkspaceRuntime): Promise<IndexedSkillRecord[]> {
    const { skills } = await this.getAllWorkspaceSkills(rt);
    return skills;
  }

  private async handleConnectorSync(
    rt: WorkspaceRuntime,
    body: ConnectorSyncRequest
  ): Promise<ConnectorSyncResponse> {
    const connector = body?.connector;
    const payload = (body?.payload && typeof body.payload === 'object' ? body.payload : {}) as Record<
      string,
      unknown
    >;

    if (connector === 'notion') {
      const token = String(payload.token || rt.settings.notionToken || '').trim();
      if (!token) {
        throw new DaemonHttpError(400, 'NOTION_TOKEN_MISSING', 'Notion token is not configured.');
      }
      const client = new NotionBridgeClient({
        token,
        apiBaseUrl: String(payload.apiBaseUrl || rt.settings.notionApiBaseUrl || 'https://api.notion.com'),
      });
      const targetId = String(payload.targetId || '').trim();
      let target: NotionTargetItem | undefined;
      if (targetId) {
        target = {
          id: targetId,
          objectType: payload.objectType === 'database' ? 'database' : 'page',
          title: String(payload.title || targetId),
          url: String(payload.url || ''),
          lastEditedTime: new Date().toISOString(),
        };
      } else {
        const found = await client.searchTargets(String(payload.query || ''), 5);
        target = found[0];
      }
      if (!target) {
        return { ok: true, connector: 'notion', summary: 'No Notion targets found to sync.' };
      }
      const result = await pullNotionTargetToVault(
        rt.workspace,
        client,
        target,
        rt.settings.notionTargetFolder || 'Synapse/Notion',
        {
          timeMachine: rt.timeMachine,
          onImportedFile: async (f) => {
            await rt.searchIndex.indexFile(f, true);
          },
        }
      );
      rt.searchIndex.save();
      return {
        ok: result.errors.length === 0,
        connector: 'notion',
        summary: `Pulled ${result.pulled} Notion page(s), skipped ${result.skippedUnchanged}.`,
        details: result,
      };
    }

    if (connector === 'feishu') {
      const appId = String(payload.appId || rt.settings.feishuAppId || '').trim();
      const appSecret = String(payload.appSecret || rt.settings.feishuAppSecret || '').trim();
      if (!appId || !appSecret) {
        throw new DaemonHttpError(
          400,
          'FEISHU_CREDS_MISSING',
          'Feishu appId and appSecret are not configured.'
        );
      }
      const client = new FeishuBridgeClient({
        appId,
        appSecret,
        apiBaseUrl: String(payload.apiBaseUrl || rt.settings.feishuApiBaseUrl || 'https://open.feishu.cn'),
      });
      const rawRef = String(payload.reference || payload.url || payload.token || '').trim();
      const parsedRef = parseFeishuReference(rawRef);
      if (!parsedRef) {
        throw new DaemonHttpError(
          400,
          'FEISHU_TARGET_MISSING',
          'Provide payload.reference (Feishu Docx/Wiki URL or token).'
        );
      }
      const targets: FeishuTargetItem[] = [
        {
          token: parsedRef.token,
          nodeToken: parsedRef.kind === 'wiki' ? parsedRef.token : undefined,
          objectType: parsedRef.kind,
          title: String(payload.title || parsedRef.token),
          url: rawRef,
        },
      ];
      const result = await syncFeishuTargetsToVault(
        rt.workspace,
        client,
        targets,
        rt.settings.feishuTargetFolder || 'Synapse/Feishu',
        {
          timeMachine: rt.timeMachine,
          onImportedFile: async (f) => {
            await rt.searchIndex.indexFile(f, true);
          },
        }
      );
      rt.searchIndex.save();
      return {
        ok: result.errors.length === 0,
        connector: 'feishu',
        summary: `Synced ${result.pulled} Feishu doc(s), skipped ${result.skippedUnchanged}.`,
        details: result,
      };
    }

    if (connector === 'evernote') {
      const enexFilePath = String(payload.enexFilePath || payload.filePath || '').trim();
      if (!enexFilePath) {
        throw new DaemonHttpError(400, 'ENEX_PATH_MISSING', 'payload.enexFilePath is required.');
      }
      const result = await importEnexToVault(rt.workspace, enexFilePath, {
        targetFolder: rt.settings.evernoteTargetFolder || 'Synapse/Evernote',
        aiWash: Boolean(payload.aiWash ?? rt.settings.evernoteAiWash),
      });
      await rt.searchIndex.rebuildOrSync(false);
      return {
        ok: result.errors.length === 0,
        connector: 'evernote',
        summary: `Imported ${result.imported}/${result.totalParsed} Evernote note(s).`,
        details: result,
      };
    }

    if (connector === 'weread') {
      const rawText = String(payload.rawText || payload.content || '');
      if (!rawText.trim()) {
        throw new DaemonHttpError(400, 'WEREAD_CONTENT_MISSING', 'payload.rawText is required.');
      }
      const result = await importWeReadNotes(
        rt.workspace,
        rawText,
        rt.settings.readingTargetFolder || 'Synapse/Reading',
        {
          fallbackTitle: typeof payload.title === 'string' ? payload.title : undefined,
          timeMachine: rt.timeMachine,
          onImportedFile: async (f) => {
            await rt.searchIndex.indexFile(f, true);
          },
        }
      );
      rt.searchIndex.save();
      return {
        ok: true,
        connector: 'weread',
        summary: `Imported ${result.itemsAdded} WeRead highlight(s) across ${result.notesUpdated} note(s).`,
        details: result,
      };
    }

    if (connector === 'flomo') {
      const rawText = String(payload.rawText || payload.content || '');
      if (!rawText.trim()) {
        throw new DaemonHttpError(400, 'FLOMO_CONTENT_MISSING', 'payload.rawText is required.');
      }
      const result = await importFlomoNotes(
        rt.workspace,
        rawText,
        rt.settings.readingTargetFolder || 'Synapse/Reading',
        {
          timeMachine: rt.timeMachine,
          onImportedFile: async (f) => {
            await rt.searchIndex.indexFile(f, true);
          },
        }
      );
      rt.searchIndex.save();
      return {
        ok: true,
        connector: 'flomo',
        summary: `Imported ${result.itemsAdded} Flomo memo(s) across ${result.notesUpdated} note(s).`,
        details: result,
      };
    }

    throw new DaemonHttpError(
      400,
      'UNKNOWN_CONNECTOR',
      `Unsupported connector: ${String(connector)}`
    );
  }
}

export async function startAgentDaemon(
  options: StartAgentDaemonOptions = {}
): Promise<AgentDaemonHandle> {
  const server = new AgentDaemonServer(options);
  return server.start();
}
