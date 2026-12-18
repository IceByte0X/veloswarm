import type {
  ActiveRunSummary,
  ChatRunMode,
  GoalCheckCriterion,
  PlanApprovalDecision,
  PlanProposal,
  SwarmEngineMode,
  SwarmStrategy,
} from './orchestrator';
import type {
  ChatImageAttachment,
  ChatMessage,
  EditorContextPayload,
  EngineMode,
  GatewayStatusSnapshot,
  McpEditProposal,
  PrivacyVaultStatus,
  SkillsHubItem,
  SnapshotRecord,
  SynapseBotProfile,
  SynapseSettings,
  VaultArchivedSession,
  VaultMemoryFact,
  VaultOutputNote,
  WorkflowRunRecord,
  WorkflowTemplate,
  WorkspaceKind,
  WorkspaceRecord,
} from './types';

export interface ApiErrorResponse {
  error: string;
  code: string;
  details?: unknown;
}

export interface HealthResponse {
  ok: true;
  version: string;
  protocolVersion: string;
  pid: number;
  uptimeMs: number;
  workspaceCount: number;
}

export interface RuntimeCapabilitiesResponse {
  capabilities: import('./fleet').RuntimeCapabilities;
}

export interface WsTicketResponse {
  ticket: string;
  expiresAt: string;
}

export interface RegisterWorkspaceRequest {
  basePath: string;
  name?: string;
  kind?: WorkspaceKind;
  bridgeDir?: string;
  isPrivate?: boolean;
}

export interface WorkspaceListResponse {
  workspaces: WorkspaceRecord[];
  privacyVault?: PrivacyVaultStatus;
}

export interface PrivacyVaultSetupRequest {
  password: string;
  currentPassword?: string;
}

export interface PrivacyVaultUnlockRequest {
  password: string;
}

export interface PrivacyVaultToggleWorkspaceRequest {
  isPrivate: boolean;
}

export interface SkillsHubRecommendRequest {
  role?: string;
  rolePreset?: import('./types').AgentRolePreset;
  background?: string;
  objective?: string;
  query?: string;
  limit?: number;
  refresh?: boolean;
}

export interface SkillsHubRecommendResponse {
  items: SkillsHubItem[];
  sourceSummary: string;
  fetchedAt: string;
}

export interface SkillsHubInstallRequest {
  itemId?: string;
  slug: string;
  name: string;
  repo: string;
  repoUrl: string;
  rawSkillUrl?: string;
  description?: string;
  bindBotId?: string;
}

export interface SkillsHubInstallResponse {
  ok: boolean;
  slug: string;
  path: string;
  skillCommand: string;
  boundBotId?: string;
}

export interface RegisterWorkspaceResponse {
  workspace: WorkspaceRecord;
}

export interface CreateSessionRequest {
  title?: string;
  botId?: string;
  engineMode?: EngineMode;
  localId?: string;
}

export interface SessionListResponse {
  workspaceId: string;
  sessions: VaultArchivedSession[];
}

export interface SessionDetailResponse {
  workspaceId: string;
  session: VaultArchivedSession;
}

export interface ChatRunRequest {
  prompt: string;
  sessionId?: string;
  mode?: ChatRunMode;
  engineMode?: EngineMode;
  /** Optional specific discovered Fleet/Radar agent or API provider ID (e.g. 'claude', 'codex', 'workbuddy', 'teleagent', 'custom_...') */
  agentId?: string;
  /** Optional specific model ID from that agent's discovered availableModels */
  model?: string;
  botId?: string;
  editorContext?: EditorContextPayload;
  images?: ChatImageAttachment[];
  goalCriteria?: GoalCheckCriterion[];
  maxIterations?: number;
  maxSwarmConcurrency?: number;
  swarmStrategy?: SwarmStrategy;
  swarmEngines?: SwarmEngineMode[];
  swarmBotIds?: string[];
  swarmWorktreeIsolation?: boolean;
  writeProposalMode?: boolean;
  userMessageId?: string;
}

export interface ChatRunResponse {
  runId: string;
  workspaceId: string;
  sessionId: string;
  userMessageId?: string;
  mode: ChatRunMode;
  status: ActiveRunSummary['status'];
  planProposal?: PlanProposal;
  message?: ChatMessage;
}

export interface ApprovePlanRequest {
  decision: PlanApprovalDecision;
}

export interface ApprovePlanResponse {
  runId: string;
  status: ActiveRunSummary['status'];
  planProposal?: PlanProposal;
}

export interface CancelRunResponse {
  runId: string;
  cancelled: boolean;
}

export interface MemoryListResponse {
  workspaceId: string;
  facts: VaultMemoryFact[];
  outputs?: VaultOutputNote[];
}

export interface AddMemoryFactRequest {
  content: string;
}

export interface AddMemoryFactResponse {
  workspaceId: string;
  fact: VaultMemoryFact;
}

export interface ProposalListResponse {
  workspaceId: string;
  proposals: McpEditProposal[];
}

export interface ResolveProposalRequest {
  action: 'apply' | 'dismiss';
  editedContent?: string;
}

export interface ResolveProposalResponse {
  workspaceId: string;
  proposal: McpEditProposal;
  snapshotId?: string;
}

export interface ProposalLineComment {
  line: number;
  side?: 'old' | 'new' | 'ctx';
  snippet?: string;
  comment: string;
}

export interface ReviseProposalRequest {
  feedback?: string;
  lineComments?: ProposalLineComment[];
  engineMode?: EngineMode;
  botId?: string;
  fleetRunId?: string;
  fleetWorkerId?: string;
}

export interface ReviseProposalResponse {
  workspaceId: string;
  originalProposalId: string;
  proposal: McpEditProposal;
  summary?: string;
}

export interface SnapshotListResponse {
  workspaceId: string;
  snapshots: SnapshotRecord[];
}

export interface RollbackSnapshotResponse {
  workspaceId: string;
  snapshotId: string;
  restoredFiles: string[];
}

export interface GatewayStatusResponse {
  status: GatewayStatusSnapshot;
}

export interface ToggleGatewayRequest {
  workspaceId?: string;
  enabled: boolean;
  channel?: 'all' | 'feishu' | 'slack' | 'wecom';
}

export interface ToggleGatewayResponse {
  status: GatewayStatusSnapshot;
}

export interface WorkflowListResponse {
  workspaceId?: string;
  workflows: WorkflowTemplate[];
  recentRuns: WorkflowRunRecord[];
  schedules?: Record<string, { enabled: boolean; intervalMinutes: number; lastRunAt?: string }>;
}

export interface SaveWorkflowTemplateRequest {
  workspaceId: string;
  id?: string;
  name: string;
  description?: string;
  prompt: string;
  intervalMinutes?: number;
  scheduleEnabled?: boolean;
  fleetConfig?: import('./types').WorkflowFleetConfig;
}

export interface SaveWorkflowTemplateResponse {
  ok: boolean;
  workflow: WorkflowTemplate;
  workflows: WorkflowTemplate[];
}

export interface WorkspaceGraphNode {
  id: string;
  label: string;
  path?: string;
  group: string;
  kind: 'note' | 'folder' | 'tag';
  degree: number;
  size: number;
  snippet?: string;
  tags?: string[];
}

export interface WorkspaceGraphEdge {
  source: string;
  target: string;
  kind: 'wikilink' | 'folder' | 'tag';
}

export interface WorkspaceGraphResponse {
  workspaceId: string;
  nodes: WorkspaceGraphNode[];
  edges: WorkspaceGraphEdge[];
  totalFiles: number;
  clusters: Array<{ name: string; count: number }>;
}

export interface RunWorkflowRequest {
  workspaceId?: string;
  customPrompt?: string;
}

export interface RunWorkflowResponse {
  run: WorkflowRunRecord;
  fleetRunId?: string;
}

export interface WorkspaceSettingsResponse {
  workspaceId: string;
  settings: Partial<SynapseSettings>;
}

export interface UpdateWorkspaceSettingsRequest {
  settings: Partial<SynapseSettings>;
}

export interface BotsListResponse {
  workspaceId: string;
  activeBotId: string;
  bots: SynapseBotProfile[];
}

export interface UpsertBotRequest {
  bot: SynapseBotProfile;
}

export interface ConnectorSyncRequest {
  workspaceId: string;
  connector: 'notion' | 'feishu' | 'evernote' | 'weread' | 'flomo';
  payload?: Record<string, unknown>;
}

export interface ConnectorSyncResponse {
  ok: boolean;
  connector: ConnectorSyncRequest['connector'];
  summary: string;
  details?: unknown;
}

export type DailyTodoPriority = 'p0' | 'p1' | 'p2';

export interface DailyTodoItem {
  id: string;
  title: string;
  done: boolean;
  priority: DailyTodoPriority;
  workspaceId?: string;
  workspaceName?: string;
  source?: 'manual' | 'scanned' | 'workflow';
  sourcePath?: string;
  notes?: string;
  linkedRunId?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface WorkspaceScannedTask {
  id: string;
  workspaceId: string;
  workspaceName: string;
  filePath: string;
  text: string;
}

export interface WorkspaceProjectPulse {
  workspaceId: string;
  name: string;
  kind: WorkspaceKind;
  basePath: string;
  isPrivate?: boolean;
  phaseHint?: string;
  recentNoteHint?: string;
  botsCount: number;
  workflowsCount: number;
  activeFleetCount: number;
  pendingProposalsCount: number;
  scannedTaskCount: number;
  bots: Array<{ id: string; name: string; roleTitle?: string; engineMode?: string }>;
  workflows: Array<{
    id: string;
    name: string;
    description?: string;
    scheduleEnabled: boolean;
    intervalMinutes: number;
  }>;
}

export interface WorkHubOverviewResponse {
  generatedAt: string;
  dateLabel: string;
  todos: DailyTodoItem[];
  projects: WorkspaceProjectPulse[];
  scannedTasks: WorkspaceScannedTask[];
  stats: {
    pendingTodos: number;
    completedToday: number;
    activeProjects: number;
    activeFleetRuns: number;
    pendingProposals: number;
  };
}

export interface CreateDailyTodoRequest {
  title: string;
  priority?: DailyTodoPriority;
  workspaceId?: string;
  source?: 'manual' | 'scanned' | 'workflow';
  sourcePath?: string;
  notes?: string;
}

export interface UpdateDailyTodoRequest {
  title?: string;
  done?: boolean;
  priority?: DailyTodoPriority;
  workspaceId?: string;
  notes?: string;
  linkedRunId?: string;
}

export interface SyncDailyNoteResponse {
  ok: boolean;
  workspaceId: string;
  path: string;
  todoCount: number;
  completedCount: number;
}

/* -------------------------------------------------------------------------- */
/*  VeloVault: zero-knowledge local credential vault                           */
/* -------------------------------------------------------------------------- */

export type VaultCredentialCategory = 'web' | 'app' | 'api_key' | 'note';
export type VaultRiskLevel = 'low' | 'normal' | 'high';
export type VaultAgentAccessPolicy = 'allow' | 'ask' | 'deny';

export interface VaultStatusResponse {
  exists: boolean;
  unlocked: boolean;
  entryCount: number;
  autoLockMinutes?: number;
}

/** Run-level batch preview: one call refreshes every worker's live micro-strip. */
export interface RunWorkerPreviewItem {
  workerId: string;
  workerTitle: string;
  runId: string | null;
  exists: boolean;
  thumbnail: { dataUrl: string; capturedAt: string } | null;
  telemetry: Array<{
    action: 'navigate' | 'click' | 'type' | 'press';
    targetLabel: string;
    x: number | null;
    y: number | null;
    originator?: 'agent' | 'human';
  }>;
  viewport?: { w: number; h: number };
  privacyMasked?: boolean;
  surface?: 'browser' | 'sandbox' | 'terminal';
  terminalTail?: string[];
  sandboxId?: string;
  tombstoned?: boolean;
}

export interface RunPreviewsResponse {
  workspaceId: string;
  runId: string;
  workers: RunWorkerPreviewItem[];
}

/** Readiness badges for the new-task advanced config panel. */
export interface FleetCapabilitiesResponse {
  browser: { ready: boolean; detail: string };
  desktopDriver: { ready: boolean; detail: string };
  egoBrowser: { ready: boolean; detail: string };
  vault: VaultStatusResponse;
}

export interface VaultUnlockRequest {
  password: string;
}

export type VaultApiProtocol = 'openai' | 'anthropic' | 'gemini';

export type VaultApiKeyHealthStatus =
  | 'alive'
  | 'invalid'
  | 'quota_exceeded'
  | 'rate_limited'
  | 'unreachable'
  | 'unknown';

export interface VaultApiKeyCheckResult {
  status: VaultApiKeyHealthStatus;
  checkedAt: string;
  latencyMs: number;
  httpStatus?: number;
  modelCount?: number;
  sampleModels?: string[];
  balanceNote?: string;
  detail: string;
}

export interface VaultEntryMeta {
  entryId: string;
  title: string;
  category: VaultCredentialCategory;
  domains: string[];
  username: string;
  hasPassword: boolean;
  hasTotp: boolean;
  riskLevel: VaultRiskLevel;
  agentAccess: VaultAgentAccessPolicy;
  apiProvider?: string;
  apiBaseUrl?: string;
  apiProtocol?: VaultApiProtocol;
  apiModel?: string;
  apiKeyCheck?: VaultApiKeyCheckResult;
  notes?: string;
  updatedAt: string;
}

export interface VaultEntryUpsertRequest {
  title: string;
  category?: VaultCredentialCategory;
  domains?: string[];
  username?: string;
  password?: string;
  totpSecret?: string;
  riskLevel?: VaultRiskLevel;
  agentAccess?: VaultAgentAccessPolicy;
  apiProvider?: string;
  apiBaseUrl?: string;
  apiProtocol?: VaultApiProtocol;
  apiModel?: string;
  notes?: string;
}

export interface VaultEntryRevealResponse {
  entryId: string;
  title: string;
  category: VaultCredentialCategory;
  domains: string[];
  username: string;
  password: string;
  totpSecret?: string;
  riskLevel: VaultRiskLevel;
  agentAccess: VaultAgentAccessPolicy;
  apiProvider?: string;
  apiBaseUrl?: string;
  apiProtocol?: VaultApiProtocol;
  apiModel?: string;
  apiKeyCheck?: VaultApiKeyCheckResult;
  notes?: string;
  updatedAt: string;
}

export interface VaultVerifyApiKeyResponse {
  ok: boolean;
  entryId: string;
  title: string;
  check: VaultApiKeyCheckResult;
}

export interface VaultVerifyAllApiKeysResponse {
  total: number;
  alive: number;
  invalid: number;
  quotaExceeded: number;
  rateLimited: number;
  unreachable: number;
  results: VaultVerifyApiKeyResponse[];
}

export interface VaultSyncFromGatewayResponse {
  imported: number;
  skipped: number;
}

export interface VaultPushToGatewayResponse {
  ok: boolean;
  poolId: string;
  channelId: string;
  channelName: string;
}

export interface VaultTotpResponse {
  entryId: string;
  code: string;
  expiresAtMs: number;
}

export interface VaultBitwardenImportRequest {
  exportJson: string;
}

export interface VaultBitwardenImportResponse {
  imported: number;
  skipped: number;
}

export interface VaultAutofillRequest {
  workspaceId?: string;
  runId: string;
  workerId: string;
  entryId: string;
  passwordSelector?: string;
  totpSelector?: string;
}

export interface VaultAutofillResponse {
  ok: boolean;
  error?: string;
  code?: string;
  pendingApproval?: boolean;
  requestId?: string;
  riskLevel?: VaultRiskLevel;
  injected?: string[];
}

export interface VaultAutofillApproveRequest {
  requestId: string;
  decision: 'allow' | 'deny';
}

export interface VaultPendingApprovalItem {
  requestId: string;
  workspaceId: string;
  runId: string;
  runTitle: string;
  workerId: string;
  workerTitle: string;
  entryId: string;
  entryTitle: string;
  username: string;
  domains: string[];
  targetUrl: string;
  hostname: string;
  purpose: string;
  riskLevel: VaultRiskLevel;
  createdAtMs: number;
}

export interface VaultPendingApprovalsResponse {
  pending: VaultPendingApprovalItem[];
}

export interface VaultHealthIssue {
  entryId: string;
  title: string;
  username: string;
  category: VaultCredentialCategory;
  severity: 'high' | 'medium' | 'low';
  kind: 'weak_password' | 'reused_password' | 'missing_totp' | 'empty_password';
  detail: string;
}

export interface VaultHealthReportResponse {
  score: number;
  totalEntries: number;
  weakCount: number;
  reusedCount: number;
  missingTotpCount: number;
  agentBlockedCount: number;
  issues: VaultHealthIssue[];
}

export type VaultAuditAction =
  | 'unlock'
  | 'lock'
  | 'auto_lock'
  | 'lookup'
  | 'autofill_ok'
  | 'autofill_pending'
  | 'autofill_approved'
  | 'autofill_denied'
  | 'autofill_blocked_policy'
  | 'autofill_blocked_phishing'
  | 'secret_ref_injected'
  | 'secret_ref_blocked'
  | 'reveal'
  | 'export'
  | 'key_verify';

export interface VaultAuditEvent {
  id: string;
  ts: string;
  actor: 'agent' | 'human' | 'system';
  action: VaultAuditAction;
  entryId?: string;
  entryTitle?: string;
  detail: string;
  workerId?: string;
  hostname?: string;
}

export type VaultExportFormat = 'bitwarden-json' | 'encrypted-backup' | 'csv';

export interface VaultExportRequest {
  masterPassword: string;
  format: VaultExportFormat;
  biometricVerified?: boolean;
}

export interface VaultExportResponse {
  ok: boolean;
  filename: string;
  content: string;
  entryCount: number;
  format: VaultExportFormat;
}

export interface VaultEncryptedRestoreRequest {
  backupContent: string;
  backupPassword: string;
}

export interface VaultEncryptedRestoreResponse {
  ok: boolean;
  imported: number;
  skipped: number;
  vault: VaultStatusResponse;
}

export interface VaultSettingsUpdateRequest {
  autoLockMinutes: number;
}

export type {
  ArenaCandidateDiff,
  ArenaDiffResponse,
  ArenaFileDiff,
  ArenaFileDiffLine,
  ArenaInlineCommentRequest,
  MergeArenaWinnerResponse,
  TerminalAnsiSegment,
  TerminalOutputLine,
  WorkerTerminalInputRequest,
  WorkerTerminalInputResponse,
  WorkerTerminalResponse,
} from './fleet';
