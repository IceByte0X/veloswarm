import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_BOT_GATEWAY_CONFIG,
  DEFAULT_SETTINGS,
  LicenseManager,
  LocalSearchIndex,
  McpProposalStore,
  MemoryCompiler,
  NodeFsWorkspaceAdapter,
  PrivacyGuard,
  RemoteBotGateway,
  SessionStore,
  TimeMachine,
  VaultIsolationStore,
  WorkflowScheduler,
  computeWorkspaceId,
  listAllBots,
  type ChatMessage,
  type CreateSessionRequest,
  type DaemonWsEvent,
  type EditorContextPayload,
  type IncomingRemoteTask,
  type PrivacyVaultStatus,
  type RegisterWorkspaceRequest,
  type ResolvedLang,
  type SynapseBotProfile,
  type SynapseSettings,
  type VaultArchivedSession,
  type WorkspaceKind,
  type WorkspaceRecord,
} from '@synapse/agent-core';
import {
  getWorkspacesStateFilePath,
  writeSecureJsonFile,
} from './daemon-state';

export class DaemonHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = 'DaemonHttpError';
  }
}

interface PersistedWorkspacesFile {
  version: number;
  workspaces: WorkspaceRecord[];
}

interface PersistedSessionShellsFile {
  version: number;
  sessions: VaultArchivedSession[];
}

interface PersistedPrivacyVaultFile {
  version: number;
  salt: string;
  hash: string;
  updatedAt: string;
}

function mergeWorkspaceSettings(
  base: SynapseSettings,
  patch?: Partial<SynapseSettings> | null
): SynapseSettings {
  if (!patch || typeof patch !== 'object') {
    return {
      ...base,
      memoryTargets: { ...base.memoryTargets },
      privacy: {
        ...base.privacy,
        blockedFolders: [...base.privacy.blockedFolders],
      },
      botGateway: {
        ...DEFAULT_BOT_GATEWAY_CONFIG,
        ...base.botGateway,
        allowedUsers: [...(base.botGateway.allowedUsers || [])],
      },
      apiProviderConfigs: { ...base.apiProviderConfigs },
      workflowSchedules: { ...base.workflowSchedules },
      bots: [...(base.bots || [])],
    };
  }

  return {
    ...base,
    ...patch,
    memoryTargets: {
      ...base.memoryTargets,
      ...(patch.memoryTargets || {}),
    },
    privacy: {
      ...base.privacy,
      ...(patch.privacy || {}),
      blockedFolders: Array.isArray(patch.privacy?.blockedFolders)
        ? [...patch.privacy.blockedFolders]
        : [...base.privacy.blockedFolders],
    },
    botGateway: {
      ...DEFAULT_BOT_GATEWAY_CONFIG,
      ...base.botGateway,
      ...(patch.botGateway || {}),
      allowedUsers: Array.isArray(patch.botGateway?.allowedUsers)
        ? [...patch.botGateway.allowedUsers]
        : [...(base.botGateway.allowedUsers || [])],
    },
    apiProviderConfigs: {
      ...base.apiProviderConfigs,
      ...(patch.apiProviderConfigs || {}),
    },
    workflowSchedules: {
      ...base.workflowSchedules,
      ...(patch.workflowSchedules || {}),
    },
    bots: Array.isArray(patch.bots) ? [...patch.bots] : [...(base.bots || [])],
  };
}

function detectWorkspaceKind(basePath: string): WorkspaceKind {
  if (fs.existsSync(path.join(basePath, '.obsidian'))) return 'obsidian-vault';
  if (fs.existsSync(path.join(basePath, '.vscode'))) return 'vscode';
  if (fs.existsSync(path.join(basePath, 'logseq'))) return 'logseq';
  return 'folder';
}

function normalizeBridgeDir(raw?: string): string {
  const clean = String(raw || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .trim();
  if (!clean || clean.includes('..') || path.isAbsolute(clean)) {
    return '_synapse_bridge';
  }
  return clean;
}

function ensureMessageIds(sessionId: string, messages: ChatMessage[]): ChatMessage[] {
  return messages.map((msg, idx) => {
    if (msg.id && String(msg.id).trim()) return msg;
    return {
      ...msg,
      id: `msg_${sessionId}_${idx + 1}`,
    };
  });
}

export interface WorkspaceRuntimeHooks {
  broadcast: (event: DaemonWsEvent) => void;
  executeRemoteTask: (
    runtime: WorkspaceRuntime,
    task: IncomingRemoteTask
  ) => Promise<string>;
  runWorkflowPrompt?: (
    runtime: WorkspaceRuntime,
    prompt: string,
    contextBlock: string
  ) => Promise<string>;
  runFleetWorkflow?: (
    runtime: WorkspaceRuntime,
    tpl: import('@synapse/agent-core').WorkflowTemplate,
    topic?: string
  ) => Promise<{ fleetRunId: string; summary: string }>;
}

/**
 * Strictly isolated per-workspace runtime container.
 * All workspace state (settings, memory, sessions, snapshots, proposals, search index)
 * is confined to `<basePath>/<bridgeDir>/` with zero cross-workspace sharing.
 */
export class WorkspaceRuntime {
  readonly id: string;
  readonly record: WorkspaceRecord;
  readonly workspace: NodeFsWorkspaceAdapter;
  readonly privacy: PrivacyGuard;
  readonly isolationStore: VaultIsolationStore;
  readonly timeMachine: TimeMachine;
  readonly proposalStore: McpProposalStore;
  readonly searchIndex: LocalSearchIndex;
  readonly memoryCompiler: MemoryCompiler;
  readonly licenseManager: LicenseManager;
  readonly sessionStore: SessionStore;
  readonly workflowScheduler: WorkflowScheduler;
  readonly gateway: RemoteBotGateway;

  settings: SynapseSettings;
  editorContext: EditorContextPayload | null = null;
  private readonly sessionShells = new Map<string, VaultArchivedSession>();

  constructor(record: WorkspaceRecord, private readonly hooks: WorkspaceRuntimeHooks) {
    this.id = record.id;
    this.record = { ...record };
    this.workspace = new NodeFsWorkspaceAdapter(record.basePath, { workspaceId: record.id });
    this.settings = this.loadInitialSettings();

    this.migrateLegacyBridgeDataNonDestructively();

    this.privacy = new PrivacyGuard(this.workspace, () => this.settings.privacy);
    this.isolationStore = new VaultIsolationStore(
      this.workspace,
      () => this.getBridgeAbsDir(),
      () => this.settings.archiveFolder,
      this.privacy
    );
    this.timeMachine = new TimeMachine(
      this.workspace,
      () => path.join(this.getBridgeAbsDir(), 'snapshots'),
      () => this.settings.maxSnapshots
    );
    this.proposalStore = new McpProposalStore(() =>
      path.join(this.getBridgeAbsDir(), 'proposals')
    );
    this.searchIndex = new LocalSearchIndex(
      this.workspace,
      () => path.join(this.getBridgeAbsDir(), 'search_index.json'),
      this.privacy,
      () => this.settings
    );
    this.memoryCompiler = new MemoryCompiler(
      this.workspace,
      () => this.settings.memoryTargets,
      this.privacy,
      () => this.isolationStore.listMemoryFacts()
    );
    this.licenseManager = new LicenseManager(() => this.settings);
    this.sessionStore = new SessionStore(
      () => this.settings.antigravityDataDir || '',
      this.workspace
    );

    this.workflowScheduler = new WorkflowScheduler({
      workspace: this.workspace,
      getSettings: () => this.settings,
      saveSettings: async () => {
        this.saveSettings();
      },
      privacy: this.privacy,
      timeMachine: this.timeMachine,
      searchIndex: this.searchIndex,
      licenseManager: this.licenseManager,
      runPrompt: this.hooks.runWorkflowPrompt
        ? (prompt, contextBlock) => this.hooks.runWorkflowPrompt!(this, prompt, contextBlock)
        : undefined,
      runFleetWorkflow: this.hooks.runFleetWorkflow
        ? (tpl, topic) => this.hooks.runFleetWorkflow!(this, tpl, topic)
        : undefined,
      onRunCompleted: (runRec) => {
        this.hooks.broadcast({
          type: 'notice',
          workspaceId: this.id,
          timestamp: new Date().toISOString(),
          notice: {
            level: runRec.status === 'ok' ? 'success' : 'error',
            title: `Workflow: ${runRec.workflowId}`,
            message: runRec.summary,
            workspaceId: this.id,
          },
        });
      },
    });

    this.gateway = new RemoteBotGateway({
      getSettings: () => this.settings,
      getLang: () => this.getResolvedLang(),
      privacy: this.privacy,
      executeTask: (task) => this.hooks.executeRemoteTask(this, task),
      onTaskFinished: () => {
        this.hooks.broadcast({
          type: 'gateway.status',
          workspaceId: this.id,
          timestamp: new Date().toISOString(),
          status: this.gateway.toProtocolStatus(this.id),
        });
      },
    });

    this.loadSessionShells();
  }

  getBridgeDirName(): string {
    return normalizeBridgeDir(this.settings?.bridgeDir || this.record.bridgeDir);
  }

  getBridgeAbsDir(): string {
    return path.join(this.record.basePath, this.getBridgeDirName());
  }

  getSettingsFilePath(): string {
    return path.join(this.getBridgeAbsDir(), 'workspace_settings.json');
  }

  private getSessionShellsFilePath(): string {
    return path.join(this.getBridgeAbsDir(), 'sessions_meta.json');
  }

  getResolvedLang(): ResolvedLang {
    if (this.settings.language === 'en') return 'en';
    return 'zh';
  }

  private loadInitialSettings(): SynapseSettings {
    const base = mergeWorkspaceSettings(DEFAULT_SETTINGS, {
      bridgeDir: normalizeBridgeDir(this.record.bridgeDir),
    });

    const settingsPath = path.join(
      this.record.basePath,
      normalizeBridgeDir(this.record.bridgeDir),
      'workspace_settings.json'
    );
    if (fs.existsSync(settingsPath)) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(settingsPath, 'utf-8')
        ) as Partial<SynapseSettings>;
        return mergeWorkspaceSettings(base, parsed);
      } catch {
        return base;
      }
    }

    // Non-destructive legacy settings import from Obsidian plugin data.json
    const legacyCandidates = [
      path.join(this.record.basePath, '.obsidian', 'plugins', 'synapse-bridge', 'data.json'),
      path.join(this.record.basePath, '.obsidian', 'plugins', 'agent-task-bridge', 'data.json'),
    ];
    for (const candidate of legacyCandidates) {
      if (!fs.existsSync(candidate)) continue;
      try {
        const parsed = JSON.parse(
          fs.readFileSync(candidate, 'utf-8')
        ) as Partial<SynapseSettings>;
        return mergeWorkspaceSettings(base, parsed);
      } catch {
        // Skip unreadable legacy config
      }
    }

    return base;
  }

  private migrateLegacyBridgeDataNonDestructively(): void {
    const legacyDir = path.join(this.record.basePath, '_antigravity_bridge');
    if (!fs.existsSync(legacyDir)) return;
    const targetDir = this.getBridgeAbsDir();
    if (path.resolve(legacyDir) === path.resolve(targetDir)) return;

    const filesToMirror = ['vault_memory.json', 'vault_history.json'];
    for (const filename of filesToMirror) {
      const srcPath = path.join(legacyDir, filename);
      const dstPath = path.join(targetDir, filename);
      if (!fs.existsSync(srcPath) || fs.existsSync(dstPath)) continue;
      try {
        fs.mkdirSync(targetDir, { recursive: true });
        fs.copyFileSync(srcPath, dstPath);
      } catch {
        // Non-destructive best-effort copy
      }
    }
  }

  saveSettings(): void {
    const target = this.getSettingsFilePath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(this.settings, null, 2)}\n`, 'utf-8');
    fs.renameSync(tmp, target);
  }

  updateSettings(patch: Partial<SynapseSettings>): SynapseSettings {
    this.settings = mergeWorkspaceSettings(this.settings, patch);
    if (patch.bridgeDir) {
      this.record.bridgeDir = normalizeBridgeDir(patch.bridgeDir);
      this.settings.bridgeDir = this.record.bridgeDir;
    }
    this.touchLastActive();
    this.saveSettings();
    return this.settings;
  }

  touchLastActive(): void {
    this.record.lastActiveAt = new Date().toISOString();
  }

  setEditorContext(ctx: EditorContextPayload): void {
    this.editorContext = {
      ...ctx,
      updatedAt: ctx.updatedAt || new Date().toISOString(),
    };
    this.touchLastActive();
  }

  /* ---------- Per-Workspace Bots ---------- */

  listBots(): SynapseBotProfile[] {
    return listAllBots(this.settings, this.getResolvedLang());
  }

  upsertBot(bot: SynapseBotProfile): SynapseBotProfile[] {
    const nowIso = new Date().toISOString();
    const cleanId = String(bot.id || '').trim() || `bot_${Date.now().toString(36)}`;
    if (cleanId === 'default') {
      return this.listBots();
    }
    const existing = Array.isArray(this.settings.bots) ? [...this.settings.bots] : [];
    const idx = existing.findIndex((item) => item.id === cleanId);
    const normalized: SynapseBotProfile = {
      ...bot,
      id: cleanId,
      createdAt: idx >= 0 ? existing[idx].createdAt || nowIso : bot.createdAt || nowIso,
      updatedAt: nowIso,
    };
    if (idx >= 0) {
      existing[idx] = normalized;
    } else {
      existing.push(normalized);
    }
    this.settings.bots = existing;
    this.saveSettings();
    return this.listBots();
  }

  deleteBot(botId: string): boolean {
    const cleanId = String(botId || '').trim();
    if (!cleanId || cleanId === 'default') return false;
    const prev = Array.isArray(this.settings.bots) ? this.settings.bots : [];
    const next = prev.filter((item) => item.id !== cleanId);
    if (next.length === prev.length) return false;
    this.settings.bots = next;
    if (this.settings.activeBotId === cleanId) {
      this.settings.activeBotId = 'default';
    }
    this.saveSettings();
    return true;
  }

  /* ---------- Per-Workspace Sessions (Backed by VaultIsolationStore) ---------- */

  private loadSessionShells(): void {
    const fp = this.getSessionShellsFilePath();
    if (!fs.existsSync(fp)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf-8')) as Partial<PersistedSessionShellsFile>;
      const list = Array.isArray(parsed.sessions) ? parsed.sessions : [];
      for (const s of list) {
        if (s && s.localId) {
          this.sessionShells.set(s.localId, {
            ...s,
            vaultPath: this.record.basePath,
            messages: ensureMessageIds(s.localId, Array.isArray(s.messages) ? s.messages : []),
          });
        }
      }
    } catch {
      // Ignore corrupt shells metadata
    }
  }

  private saveSessionShells(): void {
    const fp = this.getSessionShellsFilePath();
    try {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      const payload: PersistedSessionShellsFile = {
        version: 1,
        sessions: Array.from(this.sessionShells.values()).slice(0, 120),
      };
      const tmp = `${fp}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8');
      fs.renameSync(tmp, fp);
    } catch {
      // Best-effort shell metadata persistence
    }
  }

  listSessions(): VaultArchivedSession[] {
    const merged = new Map<string, VaultArchivedSession>();
    for (const shell of this.sessionShells.values()) {
      merged.set(shell.localId, {
        ...shell,
        messages: ensureMessageIds(shell.localId, shell.messages || []),
      });
    }
    for (const archived of this.isolationStore.listArchivedSessions()) {
      merged.set(archived.localId, {
        ...archived,
        messages: ensureMessageIds(archived.localId, archived.messages || []),
      });
    }
    return Array.from(merged.values()).sort((a, b) =>
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    );
  }

  getSession(sessionId: string): VaultArchivedSession | null {
    const targetId = String(sessionId || '').trim();
    if (!targetId) return null;
    return this.listSessions().find((s) => s.localId === targetId) || null;
  }

  createSession(req: CreateSessionRequest = {}): VaultArchivedSession {
    const nowIso = new Date().toISOString();
    const localId =
      req.localId?.trim() ||
      `sess_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const existing = this.getSession(localId);
    if (existing) return existing;

    const session: VaultArchivedSession = {
      localId,
      vaultPath: this.record.basePath,
      title: req.title?.trim() || 'New Session',
      botId: req.botId?.trim() || this.settings.activeBotId || 'default',
      engineMode: req.engineMode || this.settings.engineMode || 'agy',
      sessionId: null,
      sessionSource: null,
      brainDir: null,
      artifacts: [],
      messages: [],
      updatedAt: nowIso,
    };

    this.sessionShells.set(localId, session);
    this.saveSessionShells();
    this.touchLastActive();
    return session;
  }

  saveSession(session: VaultArchivedSession): VaultArchivedSession {
    const nowIso = new Date().toISOString();
    const normalized: VaultArchivedSession = {
      ...session,
      vaultPath: this.record.basePath,
      messages: ensureMessageIds(session.localId, session.messages || []).slice(-120),
      updatedAt: session.updatedAt || nowIso,
    };

    if (normalized.messages.length > 0) {
      const { vaultPath: _vp, ...rest } = normalized;
      this.isolationStore.saveArchivedSession(rest);
      this.sessionShells.delete(normalized.localId);
    } else {
      this.isolationStore.deleteArchivedSession(normalized.localId);
      this.sessionShells.set(normalized.localId, normalized);
    }
    this.saveSessionShells();
    this.touchLastActive();
    return normalized;
  }

  deleteSession(sessionId: string): boolean {
    const targetId = String(sessionId || '').trim();
    if (!targetId) return false;
    const existed = Boolean(this.getSession(targetId));
    this.sessionShells.delete(targetId);
    this.isolationStore.deleteArchivedSession(targetId);
    this.saveSessionShells();
    return existed;
  }

  deleteSessionMessage(sessionId: string, messageId: string): boolean {
    const session = this.getSession(sessionId);
    if (!session) return false;
    const targetMid = String(messageId || '').trim();
    const beforeLen = session.messages.length;
    const remaining = session.messages.filter((m) => m.id !== targetMid);
    if (remaining.length === beforeLen) return false;

    this.saveSession({
      ...session,
      messages: remaining,
      updatedAt: new Date().toISOString(),
    });
    return true;
  }

  stop(): void {
    this.workflowScheduler.stop();
    this.gateway.stop();
  }
}

/**
 * Multi-workspace registry persisted in `<stateDir>/workspaces.json` (0600).
 */
export class WorkspaceRegistry {
  private readonly records = new Map<string, WorkspaceRecord>();
  private readonly runtimes = new Map<string, WorkspaceRuntime>();
  private vaultSalt = '';
  private vaultHash = '';
  private privateVaultLocked = false;

  constructor(
    private readonly stateDir: string,
    private readonly hooks: WorkspaceRuntimeHooks
  ) {
    this.loadPersistedWorkspaces();
    this.loadPrivacyVault();
  }

  private getPrivacyVaultFilePath(): string {
    return path.join(this.stateDir, 'privacy-vault.json');
  }

  private loadPrivacyVault(): void {
    const fp = this.getPrivacyVaultFilePath();
    if (!fs.existsSync(fp)) {
      this.vaultSalt = '';
      this.vaultHash = '';
      this.privateVaultLocked = false;
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf-8')) as Partial<PersistedPrivacyVaultFile>;
      if (typeof parsed.salt === 'string' && parsed.salt && typeof parsed.hash === 'string' && parsed.hash) {
        this.vaultSalt = parsed.salt;
        this.vaultHash = parsed.hash;
        // Presentation-safe by default on boot whenever a vault password is configured
        this.privateVaultLocked = true;
      } else {
        this.vaultSalt = '';
        this.vaultHash = '';
        this.privateVaultLocked = false;
      }
    } catch {
      this.vaultSalt = '';
      this.vaultHash = '';
      this.privateVaultLocked = false;
    }
  }

  private verifyVaultPassword(password: string): boolean {
    if (!this.vaultSalt || !this.vaultHash) return false;
    try {
      const derived = crypto.scryptSync(password, this.vaultSalt, 64);
      const stored = Buffer.from(this.vaultHash, 'hex');
      if (derived.length !== stored.length) return false;
      return crypto.timingSafeEqual(derived, stored);
    } catch {
      return false;
    }
  }

  isPrivacyVaultConfigured(): boolean {
    return Boolean(this.vaultSalt && this.vaultHash);
  }

  isPrivacyVaultLocked(): boolean {
    return this.privateVaultLocked;
  }

  getPrivacyVaultStatus(): PrivacyVaultStatus {
    const configured = this.isPrivacyVaultConfigured();
    let privateCount = 0;
    for (const rec of this.records.values()) {
      const current = this.runtimes.get(rec.id)?.record || rec;
      if (current.isPrivate === true) privateCount += 1;
    }
    return {
      configured,
      locked: this.privateVaultLocked,
      privateCount,
    };
  }

  setupPrivacyVault(password: string, currentPassword?: string): PrivacyVaultStatus {
    const pwd = String(password ?? '');
    if (pwd.length < 4) {
      throw new DaemonHttpError(
        400,
        'INVALID_VAULT_PASSWORD',
        'Privacy vault password must be at least 4 characters.'
      );
    }
    if (this.isPrivacyVaultConfigured()) {
      const cur = String(currentPassword ?? '');
      if (!cur || !this.verifyVaultPassword(cur)) {
        throw new DaemonHttpError(
          401,
          'INVALID_VAULT_PASSWORD',
          'Current privacy vault password is incorrect.'
        );
      }
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(pwd, salt, 64).toString('hex');
    const payload: PersistedPrivacyVaultFile = {
      version: 1,
      salt,
      hash,
      updatedAt: new Date().toISOString(),
    };
    writeSecureJsonFile(this.getPrivacyVaultFilePath(), payload);
    this.vaultSalt = salt;
    this.vaultHash = hash;
    this.privateVaultLocked = false;
    return this.getPrivacyVaultStatus();
  }

  lockPrivacyVault(): PrivacyVaultStatus {
    this.privateVaultLocked = true;
    return this.getPrivacyVaultStatus();
  }

  unlockPrivacyVault(password: string): boolean {
    if (!this.isPrivacyVaultConfigured()) {
      return false;
    }
    if (!this.verifyVaultPassword(String(password ?? ''))) {
      return false;
    }
    this.privateVaultLocked = false;
    return true;
  }

  setWorkspacePrivacy(workspaceId: string, isPrivate: boolean): WorkspaceRecord | null {
    const id = String(workspaceId || '').trim();
    if (!id) return null;
    const rec = this.records.get(id);
    if (!rec) return null;
    const flag = Boolean(isPrivate) ? true : undefined;
    rec.isPrivate = flag;
    const rt = this.runtimes.get(id);
    if (rt) {
      rt.record.isPrivate = flag;
    }
    this.persistWorkspaces();
    return { ...(rt ? rt.record : rec) };
  }

  private loadPersistedWorkspaces(): void {
    const fp = getWorkspacesStateFilePath(this.stateDir);
    if (!fs.existsSync(fp)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf-8')) as Partial<PersistedWorkspacesFile>;
      const list = Array.isArray(parsed.workspaces) ? parsed.workspaces : [];
      for (const rec of list) {
        if (!rec || !rec.id || !rec.basePath) continue;
        const resolved = path.resolve(rec.basePath);
        if (!fs.existsSync(resolved)) continue;
        const normalized: WorkspaceRecord = {
          id: rec.id,
          name: rec.name || path.basename(resolved),
          basePath: resolved,
          kind: rec.kind || detectWorkspaceKind(resolved),
          bridgeDir: normalizeBridgeDir(rec.bridgeDir),
          createdAt: rec.createdAt || new Date().toISOString(),
          lastActiveAt: rec.lastActiveAt || new Date().toISOString(),
          ...(rec.isPrivate === true ? { isPrivate: true } : {}),
        };
        this.records.set(normalized.id, normalized);
      }
    } catch {
      // Ignore corrupt workspaces.json on boot
    }
  }

  private persistWorkspaces(): void {
    const fp = getWorkspacesStateFilePath(this.stateDir);
    const payload: PersistedWorkspacesFile = {
      version: 1,
      workspaces: Array.from(this.records.values()),
    };
    writeSecureJsonFile(fp, payload);
  }

  private ensureRuntime(record: WorkspaceRecord): WorkspaceRuntime {
    const existing = this.runtimes.get(record.id);
    if (existing) return existing;
    const rt = new WorkspaceRuntime(record, this.hooks);
    this.runtimes.set(record.id, rt);
    return rt;
  }

  registerWorkspace(req: RegisterWorkspaceRequest): WorkspaceRecord {
    const rawBase = String(req?.basePath || '').trim();
    if (!rawBase) {
      throw new DaemonHttpError(400, 'INVALID_WORKSPACE_PATH', 'basePath is required.');
    }
    const absPath = path.resolve(rawBase);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isDirectory()) {
      throw new DaemonHttpError(
        400,
        'WORKSPACE_DIR_NOT_FOUND',
        `Workspace directory does not exist: ${absPath}`
      );
    }

    const id = computeWorkspaceId(absPath);
    const nowIso = new Date().toISOString();
    const existing = this.records.get(id);
    const bridgeDir = req.bridgeDir
      ? normalizeBridgeDir(req.bridgeDir)
      : existing?.bridgeDir || '_synapse_bridge';

    const isPrivate =
      typeof req.isPrivate === 'boolean' ? req.isPrivate : existing?.isPrivate === true;

    const record: WorkspaceRecord = {
      id,
      name: req.name?.trim() || existing?.name || path.basename(absPath) || id,
      basePath: absPath,
      kind: req.kind || existing?.kind || detectWorkspaceKind(absPath),
      bridgeDir,
      createdAt: existing?.createdAt || nowIso,
      lastActiveAt: nowIso,
      ...(isPrivate ? { isPrivate: true } : {}),
    };

    this.records.set(id, record);
    const rt = this.ensureRuntime(record);
    rt.record.name = record.name;
    rt.record.kind = record.kind;
    rt.record.bridgeDir = record.bridgeDir;
    rt.record.lastActiveAt = nowIso;
    rt.record.isPrivate = isPrivate ? true : undefined;
    this.persistWorkspaces();
    return { ...rt.record };
  }

  unregisterWorkspace(workspaceId: string): boolean {
    const id = String(workspaceId || '').trim();
    if (!id || !this.records.has(id)) return false;
    const rt = this.runtimes.get(id);
    if (rt) {
      rt.stop();
      this.runtimes.delete(id);
    }
    this.records.delete(id);
    this.persistWorkspaces();
    return true;
  }

  listWorkspaces(
    clientCountFnOrOptions?:
      | ((workspaceId: string) => number)
      | { includePrivate?: boolean; clientCountFn?: (workspaceId: string) => number },
    options?: { includePrivate?: boolean }
  ): WorkspaceRecord[] {
    const includePrivate =
      typeof clientCountFnOrOptions === 'object' && clientCountFnOrOptions !== null
        ? Boolean(clientCountFnOrOptions.includePrivate)
        : Boolean(options?.includePrivate);
    const clientCountFn =
      typeof clientCountFnOrOptions === 'function'
        ? clientCountFnOrOptions
        : typeof clientCountFnOrOptions === 'object' && clientCountFnOrOptions !== null
          ? clientCountFnOrOptions.clientCountFn
          : undefined;
    const hidePrivate = !includePrivate && this.isPrivacyVaultLocked();

    return Array.from(this.records.values())
      .map((rec) => {
        const rt = this.runtimes.get(rec.id);
        const current = rt ? rt.record : rec;
        return {
          ...current,
          connectedClients: clientCountFn ? clientCountFn(current.id) : 0,
        };
      })
      .filter((rec) => !(hidePrivate && rec.isPrivate === true))
      .sort((a, b) => String(b.lastActiveAt || '').localeCompare(String(a.lastActiveAt || '')));
  }

  count(): number {
    return this.records.size;
  }

  getRuntime(workspaceId: string): WorkspaceRuntime | null {
    const id = String(workspaceId || '').trim();
    if (!id) return null;
    const rec = this.records.get(id);
    if (!rec) return null;
    return this.ensureRuntime(rec);
  }

  getRuntimeOrThrow(workspaceId: string): WorkspaceRuntime {
    const rt = this.getRuntime(workspaceId);
    if (!rt) {
      throw new DaemonHttpError(
        404,
        'WORKSPACE_NOT_FOUND',
        `Workspace not found: ${workspaceId}`
      );
    }
    return rt;
  }

  resolveRuntime(workspaceId?: string | null): WorkspaceRuntime | null {
    const explicit = String(workspaceId || '').trim();
    if (explicit) return this.getRuntime(explicit);
    const first = this.records.values().next().value as WorkspaceRecord | undefined;
    return first ? this.ensureRuntime(first) : null;
  }

  startBackgroundServices(): void {
    for (const rec of this.records.values()) {
      const rt = this.ensureRuntime(rec);
      const hasScheduledWorkflow = Object.values(rt.settings.workflowSchedules || {}).some(
        (cfg) => cfg && cfg.enabled && cfg.intervalMinutes > 0
      );
      if (hasScheduledWorkflow) {
        rt.workflowScheduler.start();
      }
      if (rt.settings.botGateway?.enabled && rt.settings.botGateway?.autoStart) {
        void rt.gateway.start();
      }
    }
  }

  stopAll(): void {
    for (const rt of this.runtimes.values()) {
      rt.stop();
    }
  }
}
