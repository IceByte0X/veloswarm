import type {
  ChatRunMode,
  GoalRunState,
  PlanProposal,
  SwarmRunState,
} from './orchestrator';

export type EngineMode = 'agy' | 'claude' | 'codex' | 'fbp' | 'api';
export type ApiProviderId =
  | 'deepseek'
  | 'dashscope'
  | 'zhipu'
  | 'moonshot'
  | 'volcengine'
  | 'siliconflow'
  | 'minimax'
  | 'hunyuan'
  | 'qianfan'
  | 'stepfun'
  | 'ollama'
  | 'lmstudio'
  | 'openrouter'
  | 'custom';

export interface ApiProviderProfile {
  apiBaseUrl: string;
  apiKey: string;
  apiModel: string;
}

export type WritebackMode = 'active' | 'daily' | 'off';
export type AgyPermissionMode = 'plan' | 'accept-edits' | 'auto';
export type AgyEffortLevel = '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type ClaudePermissionMode = 'plan' | 'acceptEdits' | 'bypassPermissions';
export type CodexSandboxMode = 'read-only' | 'workspace-write';
export type LanguageSetting = 'auto' | 'zh' | 'en';
export type ResolvedLang = 'zh' | 'en';
export type SttMode = 'auto' | 'api' | 'local' | 'webspeech';
export type SttLanguage = 'auto' | 'zh' | 'en';
export type DesktopNotifyMode = 'background' | 'always' | 'off';
export type BotAccessMode = 'write' | 'diff-only' | 'read-only';

export type AgentRolePreset =
  | 'commander'
  | 'frontend'
  | 'backend'
  | 'qa'
  | 'reviewer'
  | 'ops'
  | 'architect'
  | 'custom';

export interface SynapseBotProfile {
  id: string;
  name: string;
  icon: string;
  description: string;
  systemPrompt: string;
  accessMode: BotAccessMode;
  tools: {
    autoRag: boolean;
    graphLinks: boolean;
    activeNote: boolean;
    mcpTools: boolean;
    workflows: boolean;
  };
  scopeFolders: string[];
  engineOverride: EngineMode | '';
  /** Optional discovered/custom agent ID (e.g. agy, claude, codex, teleagent, deepseek, qwen) for Fleet dispatch */
  preferredAgentId?: string;
  /** Functional role badge overlaid on the transparent engine logo */
  rolePreset?: AgentRolePreset;
  /** Skill slugs/commands equipped to this specialist role (including Skills Hub installs) */
  equippedSkills?: string[];
  modelOverride: string;
  triggerAliases?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface BotGatewayConfig {
  enabled: boolean;
  autoStart: boolean;
  defaultBotId: string;
  allowedUsers: string[];
  feishuEnabled: boolean;
  feishuUseGlobalCreds: boolean;
  feishuBotAppId: string;
  feishuBotAppSecret: string;
  feishuBotApiBaseUrl: string;
  slackEnabled: boolean;
  slackAppToken: string;
  slackBotToken: string;
  wecomEnabled: boolean;
  wecomPort: number;
  wecomCorpId: string;
  wecomAgentId: string;
  wecomSecret: string;
  wecomToken: string;
  wecomEncodingAESKey: string;
  wecomWebhookUrl: string;
}

export const DEFAULT_BOT_GATEWAY_CONFIG: BotGatewayConfig = {
  enabled: false,
  autoStart: false,
  defaultBotId: 'default',
  allowedUsers: [],
  feishuEnabled: false,
  feishuUseGlobalCreds: true,
  feishuBotAppId: '',
  feishuBotAppSecret: '',
  feishuBotApiBaseUrl: 'https://open.feishu.cn',
  slackEnabled: false,
  slackAppToken: '',
  slackBotToken: '',
  wecomEnabled: false,
  wecomPort: 18910,
  wecomCorpId: '',
  wecomAgentId: '',
  wecomSecret: '',
  wecomToken: '',
  wecomEncodingAESKey: '',
  wecomWebhookUrl: '',
};

export interface MemoryTargetsConfig {
  antigravity: boolean;
  claude: boolean;
  cursor: boolean;
  codex: boolean;
}

export interface PrivacyConfig {
  enabled: boolean;
  blockedFolders: string[];
  redactSecrets: boolean;
}

export interface WorkflowScheduleConfig {
  enabled: boolean;
  intervalMinutes: number;
  lastRunAt?: string;
}

export interface SynapseSettings {
  language: LanguageSetting;
  agentName: string;
  engineMode: EngineMode;
  bridgeDir: string;
  antigravityDataDir: string;
  agyBinaryPath: string;
  claudeBinaryPath: string;
  codexBinaryPath: string;
  agyPermissionMode: AgyPermissionMode;
  claudePermissionMode: ClaudePermissionMode;
  codexSandboxMode: CodexSandboxMode;
  agyModel: string;
  agyEffort: AgyEffortLevel;
  claudeModel: string;
  codexModel: string;
  agyUseNativeAuth: boolean;
  agySkipPermissions: boolean;
  proxyUrl: string;
  apiProvider: ApiProviderId;
  apiBaseUrl: string;
  apiKey: string;
  apiModel: string;
  apiProviderConfigs: Record<string, ApiProviderProfile>;
  daemonBackend: Exclude<EngineMode, 'fbp'>;
  daemonAutoStart: boolean;
  writebackMode: WritebackMode;
  archiveFolder: string;
  attachActiveNoteByDefault: boolean;
  expandWikilinksByDefault: boolean;
  includeHistoryInFbp: boolean;
  persistSession: boolean;
  showThinkingByDefault: boolean;
  autoCollapseThinking: boolean;
  settingsSchemaVersion?: number;
  notifyOnComplete: boolean;
  notifyDesktop: DesktopNotifyMode;
  notifySound: boolean;
  autoRadarSync: boolean;
  autoCompileMemory: boolean;
  memoryTargets: MemoryTargetsConfig;
  privacy: PrivacyConfig;
  maxSnapshots: number;
  maxNoteContextChars: number;
  onboardingCompleted: boolean;
  starterPrompts: string;
  /* Phase 2: Local Hybrid Search, MCP, Evernote & Notion */
  autoRagEnabled: boolean;
  autoRagTopK: number;
  embeddingEnabled: boolean;
  embeddingBaseUrl: string;
  embeddingApiKey: string;
  embeddingModel: string;
  evernoteTargetFolder: string;
  evernoteAiWash: boolean;
  notionToken: string;
  notionApiBaseUrl: string;
  notionTargetFolder: string;
  /* Phase 3: Feishu, WeRead/Flomo, Workflows & Pro Licensing */
  feishuAppId: string;
  feishuAppSecret: string;
  feishuApiBaseUrl: string;
  feishuTargetFolder: string;
  readingTargetFolder: string;
  workflowsFolder: string;
  workflowSchedules: Record<string, WorkflowScheduleConfig>;
  proLicenseKey: string;
  proTrialStartedAt: string;
  proActivationEndpoint: string;
  /* Voice Input / Speech-to-Text */
  sttMode: SttMode;
  sttBaseUrl: string;
  sttApiKey: string;
  sttModel: string;
  sttLanguage: SttLanguage;
  sttCommandPath: string;
  sttModelPath: string;
  sttAutoStopOnSilence: boolean;
  sttAutoSend: boolean;
  /* Specialist Bots & Remote IM Gateway */
  bots: SynapseBotProfile[];
  activeBotId: string;
  botGateway: BotGatewayConfig;
  /* Strict Per-Vault Isolation */
  isolateVaultWorkspace: boolean;
  injectPinnedMemoryInPrompt: boolean;
  /* Phase 4: Local Daemon Thin-Client Connection */
  daemonUrl?: string;
  daemonAutoLaunch?: boolean;
  preferDaemonTransport?: boolean;
}

export const DEFAULT_SETTINGS: SynapseSettings = {
  language: 'auto',
  agentName: 'Synapse Bridge',
  engineMode: 'agy',
  bridgeDir: '_synapse_bridge',
  antigravityDataDir: '',
  agyBinaryPath: '',
  claudeBinaryPath: '',
  codexBinaryPath: '',
  agyPermissionMode: 'accept-edits',
  claudePermissionMode: 'acceptEdits',
  codexSandboxMode: 'workspace-write',
  agyModel: '',
  agyEffort: '',
  claudeModel: '',
  codexModel: '',
  agyUseNativeAuth: true,
  agySkipPermissions: true,
  proxyUrl: '',
  apiProvider: 'ollama',
  apiBaseUrl: 'http://localhost:11434/v1',
  apiKey: '',
  apiModel: 'qwen2.5:7b',
  apiProviderConfigs: {},
  daemonBackend: 'agy',
  daemonAutoStart: false,
  writebackMode: 'active',
  archiveFolder: 'Synapse',
  attachActiveNoteByDefault: true,
  expandWikilinksByDefault: true,
  showThinkingByDefault: false,
  autoCollapseThinking: true,
  settingsSchemaVersion: 2,
  notifyOnComplete: true,
  notifyDesktop: 'background',
  notifySound: true,
  includeHistoryInFbp: true,
  persistSession: true,
  autoRadarSync: false,
  autoCompileMemory: true,
  memoryTargets: {
    antigravity: true,
    claude: false,
    cursor: false,
    codex: false,
  },
  privacy: {
    enabled: true,
    blockedFolders: ['Private', 'Secrets', 'Diary'],
    redactSecrets: true,
  },
  maxSnapshots: 30,
  maxNoteContextChars: 14000,
  onboardingCompleted: false,
  starterPrompts: [
    '总结当前笔记的核心观点并提炼待办事项',
    '审阅当前文档结构，提出精简与润色建议',
    '梳理当前工作区近期文档，汇总关键进展',
    '基于当前笔记与双链上下文，推荐结构优化方案',
  ].join('\n'),
  autoRagEnabled: true,
  autoRagTopK: 4,
  embeddingEnabled: false,
  embeddingBaseUrl: '',
  embeddingApiKey: '',
  embeddingModel: 'nomic-embed-text',
  evernoteTargetFolder: 'Synapse/Evernote',
  evernoteAiWash: false,
  notionToken: '',
  notionApiBaseUrl: 'https://api.notion.com',
  notionTargetFolder: 'Synapse/Notion',
  feishuAppId: '',
  feishuAppSecret: '',
  feishuApiBaseUrl: 'https://open.feishu.cn',
  feishuTargetFolder: 'Synapse/Feishu',
  readingTargetFolder: 'Synapse/Reading',
  workflowsFolder: 'Synapse/Workflows',
  workflowSchedules: {},
  proLicenseKey: '',
  proTrialStartedAt: '',
  proActivationEndpoint: '',
  sttMode: 'auto',
  sttBaseUrl: '',
  sttApiKey: '',
  sttModel: 'whisper-1',
  sttLanguage: 'auto',
  sttCommandPath: '',
  sttModelPath: '',
  sttAutoStopOnSilence: true,
  sttAutoSend: false,
  bots: [],
  activeBotId: 'default',
  botGateway: { ...DEFAULT_BOT_GATEWAY_CONFIG },
  isolateVaultWorkspace: true,
  injectPinnedMemoryInPrompt: true,
  daemonUrl: '',
  daemonAutoLaunch: true,
  preferDaemonTransport: true,
};

export interface VaultMemoryFact {
  id: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}

export interface SessionArtifact {
  name: string;
  path: string;
}

export interface SelectionMeta {
  filePath: string;
  from: { line: number; ch: number };
  to: { line: number; ch: number };
  originalText: string;
}

export interface ChatImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  absPath: string;
  relPath: string;
  sizeBytes: number;
}

export interface ChatFleetLaunchMeta {
  runId: string;
  title: string;
  strategy: string;
  workerCount: number;
  lockedEngineMode?: string;
  lockedEngineLabel?: string;
  requireBlueprintConfirm?: boolean;
}

export interface ChatMessage {
  id?: string;
  role: 'user' | 'assistant';
  text: string;
  thinking?: string;
  author?: string;
  botId?: string;
  botName?: string;
  engineTag?: string;
  mode?: ChatRunMode;
  time?: string;
  durationMs?: number;
  isError?: boolean;
  selectionMeta?: SelectionMeta | null;
  images?: ChatImageAttachment[];
  planProposal?: PlanProposal;
  swarmState?: SwarmRunState;
  goalState?: GoalRunState;
  fleetLaunch?: ChatFleetLaunchMeta;
}

export interface VaultArchivedSession {
  localId: string;
  vaultPath: string;
  title: string;
  botId: string;
  engineMode: EngineMode;
  sessionId: string | null;
  sessionSource: EngineMode | 'history' | null;
  brainDir: string | null;
  artifacts: SessionArtifact[];
  messages: ChatMessage[];
  updatedAt: string;
}

export interface VaultOutputNote {
  path: string;
  name: string;
  kind: 'artifact' | 'session';
  mtimeMs: number;
  size: number;
}

export interface SearchIndexDocument {
  path: string;
  title: string;
  mtimeMs: number;
  contentHash: string;
  tags: string[];
  headings: string[];
  excerpt: string;
  snippetText: string;
  docLen: number;
  tf: Record<string, number>;
  vector?: number[];
}

export interface SearchHit {
  path: string;
  title: string;
  score: number;
  bm25Score: number;
  vectorScore?: number;
  snippet: string;
  tags: string[];
}

export interface NoteContextResult {
  activeFilePath: string;
  attachedPaths: string[];
  blockedPaths: string[];
  contextBlock: string;
  ragHits?: SearchHit[];
}

export interface AntigravitySession {
  conversation_id: string;
  title: string;
  preview: string;
  last_modified_time: string;
  workspace_uris: string;
  artifacts: SessionArtifact[];
  _brainDir: string;
  _source: 'cli' | 'ide' | 'fs';
}

export interface LiveActivityItem {
  tool: string;
  summary: string;
  time?: string;
  vaultFilePath: string | null;
}

export interface DiagnosticItem {
  label: string;
  status: 'ok' | 'warn' | 'err';
  detail: string;
}

export interface TaskCardConfig {
  id: string;
  title: string;
  prompt: string;
  auto_writeback: boolean;
  mode?: EngineMode | '';
}

export interface QueuedPrompt {
  id: string;
  text: string;
  createdAt: string;
  forceMode?: EngineMode;
  runMode?: ChatRunMode;
  botId?: string;
  images?: ChatImageAttachment[];
  selectionMeta?: SelectionMeta | null;
  taskId?: string;
  taskTitle?: string;
  targetNote?: string;
  resumedFromInterrupt?: boolean;
}

export interface SendMessageOptions {
  forceMode?: EngineMode;
  runMode?: ChatRunMode;
  botId?: string;
  images?: ChatImageAttachment[];
  targetNote?: string;
  taskId?: string;
  taskTitle?: string;
  selectionMeta?: SelectionMeta | null;
  onComplete?: (replyText: string) => void | Promise<void>;
  onError?: (errText: string) => void;
}

export interface DiffLine {
  type: 'ctx' | 'add' | 'del';
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface SnapshotFileEntry {
  path: string;
  existed: boolean;
  backupRel?: string;
  afterExisted?: boolean;
  status: 'modified' | 'created' | 'deleted';
}

export interface SnapshotRecord {
  id: string;
  timestamp: string;
  label: string;
  files: SnapshotFileEntry[];
}

export interface McpEditProposal {
  id: string;
  targetPath: string;
  proposedContent: string;
  reason: string;
  agentName: string;
  createdAt: string;
  status: 'pending' | 'applied' | 'dismissed';
}

export interface EnexNoteRecord {
  title: string;
  created?: string;
  updated?: string;
  tags: string[];
  sourceUrl?: string;
  rawContent: string;
  resources: Array<{
    dataB64: string;
    mime: string;
    fileName?: string;
    md5: string;
  }>;
}

export interface EnexImportResult {
  totalParsed: number;
  imported: number;
  skippedDuplicate: number;
  attachmentsSaved: number;
  aiWashed: number;
  createdPaths: string[];
  errors: string[];
}

export interface NotionTargetItem {
  id: string;
  objectType: 'database' | 'page';
  title: string;
  url: string;
  lastEditedTime: string;
}

export interface NotionSyncResult {
  pulled: number;
  skippedUnchanged: number;
  updatedPaths: string[];
  errors: string[];
}

export interface FeishuTargetItem {
  token: string;
  nodeToken?: string;
  objectType: 'docx' | 'wiki';
  title: string;
  url: string;
  revisionId?: number;
}

export interface FeishuSyncResult {
  pulled: number;
  skippedUnchanged: number;
  updatedPaths: string[];
  errors: string[];
}

export interface ReadingImportResult {
  source: 'weread' | 'flomo';
  totalItems: number;
  notesUpdated: number;
  itemsAdded: number;
  itemsSkipped: number;
  outputPaths: string[];
}

export interface WorkflowFleetConfig {
  strategy: 'coordinator' | 'fanout' | 'bots' | 'role-squad' | 'manual' | 'arena';
  engines?: string[];
  botIds?: string[];
  canvasLayout?: 'hub-spoke' | 'pipeline' | 'arena' | 'war-room' | 'constellation';
  worktreeIsolation?: boolean;
  workers?: Array<{
    role: string;
    rolePreset?: AgentRolePreset;
    scopeFolders?: string[];
    equippedSkills?: string[];
    title?: string;
    objective: string;
    engineMode?: string;
    botId?: string;
    dependsOn?: string[];
  }>;
}

export interface WorkflowTemplate {
  id: string;
  name: string;
  nameZh: string;
  description: string;
  descriptionZh: string;
  kind: 'daily-review' | 'orphan-linker' | 'weekly-digest' | 'writing-draft' | 'fleet' | 'custom';
  defaultIntervalMinutes: number;
  isCustom?: boolean;
  customPrompt?: string;
  sourcePath?: string;
  fleetConfig?: WorkflowFleetConfig;
}

export interface WorkflowRunRecord {
  workflowId: string;
  outputPath: string;
  status: 'ok' | 'error';
  summary: string;
  executedAt: string;
  fleetRunId?: string;
}

/**
 * Feature identifiers for Open-Core licensing:
 * - Legacy personal PKM IDs retained for backward compatibility with existing tests & licenses.
 * - Future Team / Enterprise commercial IDs reserved for Open-Core expansion.
 */
export type ProFeatureId =
  | 'evernote_ai_wash'
  | 'cloud_sync'
  | 'reading_importers'
  | 'workflows'
  | 'team_gateway'
  | 'team_vault'
  | 'enterprise_audit'
  | 'sso_auth';

export interface RedactedDiagnosticsReport {
  generatedAt: string;
  product: 'VeloSwarm';
  daemonVersion: string;
  protocolVersion: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  uptimeMs: number;
  workspaceCount: number;
  vaultConfigured: boolean;
  vaultUnlocked: boolean;
  gatewayHealthy: boolean;
  gatewayPoolCount: number;
  runtimeCapabilities: {
    egoBrowser: boolean;
    cuaCli: boolean;
    cuaDriver: boolean;
    desktopDriver: boolean;
    sandbox: boolean;
  };
  discoveredAgents: Array<{
    id: string;
    name: string;
    driver: string;
    tier: string;
    runnable: boolean;
    healthStatus: string;
  }>;
  redactionNotice: string;
}

export interface LicensePayload {
  plan: 'pro';
  tier: 'lifetime' | 'annual';
  holder: string;
  issuedAt: string;
  expiresAt?: string | null;
  features: string[];
  /** Optional hardware fingerprint binding (prevents key sharing across unrelated devices) */
  deviceId?: string | null;
  /** Maximum concurrent seats permitted by the activation authority */
  maxDevices?: number;
  /** Unique revocable license / lease key identifier */
  keyId?: string;
}

export interface LicenseCheckResult {
  status: 'active' | 'trial' | 'expired' | 'invalid' | 'free';
  valid: boolean;
  isPro: boolean;
  trialDaysRemaining?: number;
  holder?: string;
  tier?: string;
  expiresAt?: string | null;
  reason?: string;
  /** Verified Ed25519-signed license token (returned on online activation for local storage) */
  signedKey?: string;
  /** Verified device binding identifier when bound */
  deviceId?: string;
  /** Verified feature claims from signed payload */
  features?: string[];
}

export type WorkspaceKind = 'obsidian-vault' | 'folder' | 'siyuan' | 'logseq' | 'vscode';

export interface WorkspaceRecord {
  id: string;
  name: string;
  basePath: string;
  kind: WorkspaceKind;
  bridgeDir: string;
  createdAt: string;
  lastActiveAt: string;
  connectedClients?: number;
  /** When true, workspace is stored in Privacy Vault and hidden during Presentation/Locked mode */
  isPrivate?: boolean;
}

export interface PrivacyVaultStatus {
  configured: boolean;
  locked: boolean;
  privateCount: number;
}

export interface SkillsHubItem {
  id: string;
  slug: string;
  name: string;
  repo: string;
  source: 'skills.sh' | 'github' | 'curated';
  stars: number;
  description: string;
  matchReason?: string;
  matchScore?: number;
  repoUrl: string;
  hubUrl?: string;
  rawSkillUrl?: string;
  rolePresets: AgentRolePreset[];
  tags: string[];
  installed?: boolean;
}

export interface DaemonConnectionInfo {
  pid: number;
  host: string;
  port: number;
  token: string;
  version: string;
  protocolVersion: string;
  startedAt: string;
}

export interface EditorContextPayload {
  clientId?: string;
  clientType?: 'obsidian' | 'agent-app' | 'siyuan' | 'logseq' | 'vscode' | 'custom';
  activeFilePath: string | null;
  selectionText?: string;
  selectionMeta?: SelectionMeta | null;
  oneHopLinks?: string[];
  updatedAt: string;
}

export interface GatewayChannelStatus {
  channel: 'feishu' | 'slack' | 'wecom';
  enabled: boolean;
  connected: boolean;
  detail: string;
  lastEventAt?: string;
}

export interface GatewayLogEntry {
  id: string;
  channel: 'feishu' | 'slack' | 'wecom' | 'system';
  direction: 'in' | 'out' | 'info' | 'error';
  workspaceId?: string;
  botId?: string;
  summary: string;
  timestamp: string;
}

export interface GatewayStatusSnapshot {
  running: boolean;
  workspaceId?: string;
  channels: GatewayChannelStatus[];
  logs: GatewayLogEntry[];
}
