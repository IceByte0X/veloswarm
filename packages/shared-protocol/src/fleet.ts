import type { SwarmEngineMode } from './orchestrator';
import type { AgentRolePreset } from './types';

export type FleetWorkerStatus =
  | 'queued'
  | 'working'
  | 'monitoring'
  | 'needs_you'
  | 'done'
  | 'failed'
  | 'aborted'
  | 'blocked'
  | 'idle';

export type FleetRunStatus = 'active' | 'needs_you' | 'completed' | 'failed' | 'paused';

export type FleetRunStrategy = 'coordinator' | 'fanout' | 'bots' | 'role-squad' | 'manual' | 'arena';

export type FleetCanvasLayoutMode =
  | 'hub-spoke'
  | 'pipeline'
  | 'arena'
  | 'war-room'
  | 'constellation';

export type FleetWorkerRoleKind = 'research' | 'execute_ops' | 'implement' | 'verify';

export interface FleetConstraintRule {
  type: 'allow' | 'deny';
  text: string;
}

export interface FleetWritingStyleRule {
  antiAiTone?: boolean;
  maxBoldLabelListRatio?: number;
  minDocLines?: number;
  forbiddenPhrases?: string[];
}

export interface FleetDeliverableManifest {
  /** Allowed authoritative file paths or glob patterns (relative to workspace root) */
  allowedFiles?: string[];
  /** Forbidden temporary or multi-version conflict patterns */
  forbiddenTempPatterns?: string[];
  /** Required image or asset paths (relative to workspace root) that must exist and be non-empty */
  requiredAssets?: string[];
  /** Writing quality & anti-AI style checks for markdown/text deliverables */
  writingStyle?: FleetWritingStyleRule;
  /** Shell commands to verify code deliverables (e.g. ["npm run typecheck"]) */
  verifyCommands?: string[];
  /** Max deterministic auto-rework bounces per worker before escalating (default 2) */
  maxAutoRetries?: number;
  /** Optional relative directory scope for whitelist and conflict scanning */
  outputDir?: string;
}

export type FleetQualityGateIssueCode =
  | 'UNDECLARED_FILE'
  | 'TEMP_ARTIFACT'
  | 'MISSING_REQUIRED_ASSET'
  | 'BROKEN_IMAGE'
  | 'EMPTY_OR_PLACEHOLDER_IMAGE'
  | 'BROKEN_LINK'
  | 'AI_CLICHE'
  | 'BOLD_LIST_OVERUSE'
  | 'SHALLOW_OUTLINE'
  | 'VERIFY_CMD_FAILED';

export interface FleetQualityGateIssue {
  code: FleetQualityGateIssueCode;
  severity: 'error' | 'warn';
  filePath?: string;
  detail: string;
  suggestion?: string;
}

export interface FleetQualityGateCommandResult {
  command: string;
  exitCode: number;
  outputExcerpt: string;
  durationMs: number;
}

export interface FleetQualityGateReport {
  passed: boolean;
  checkedAt: string;
  checkedFiles: string[];
  issues: FleetQualityGateIssue[];
  verifyCommandResults?: FleetQualityGateCommandResult[];
  summary: string;
}

export interface FleetFailoverRecord {
  from: SwarmEngineMode;
  to: SwarmEngineMode;
  reason: string;
  at: string;
}

export interface FleetBlueprintWorkerDraft {
  id: string;
  role: string;
  title: string;
  roleKind: FleetWorkerRoleKind;
  engineMode: SwarmEngineMode;
  engineReason?: string;
  equippedSkills: string[];
  scopeFolders?: string[];
  objective: string;
  dependsOn?: string[];
  botId?: string;
}

export interface FleetTeamBlueprint {
  status: 'pending' | 'confirmed' | 'cancelled';
  summary: string;
  canvasLayout?: FleetCanvasLayoutMode;
  workers: FleetBlueprintWorkerDraft[];
  createdAt: string;
  confirmedAt?: string;
}

export interface ConfirmFleetBlueprintRequest {
  workers: Array<{
    id: string;
    engineMode?: SwarmEngineMode;
    equippedSkills?: string[];
    scopeFolders?: string[];
    objective?: string;
    removed?: boolean;
  }>;
  canvasLayout?: FleetCanvasLayoutMode;
}

export interface FleetMissionCharter {
  description?: string;
  deliverables?: string[];
  deliverableManifest?: FleetDeliverableManifest;
  constraints?: FleetConstraintRule[];
  referenceFiles?: string[];
  sourceRunIds?: string[];
  fallbackEngines?: SwarmEngineMode[];
  timeoutMinutes?: number;
  verifierRequired?: boolean;
  maxCoordinatorWakes?: number;
  templateId?: string;
}

export interface FleetMissionTemplate {
  id: string;
  name: string;
  category: string;
  isBuiltin?: boolean;
  objective: string;
  description?: string;
  deliverables?: string[];
  constraints?: FleetConstraintRule[];
  verifierRequired?: boolean;
  timeoutMinutes?: number;
  maxCoordinatorWakes?: number;
  strategy?: FleetRunStrategy;
  engines?: SwarmEngineMode[];
  enableBrowserControl?: boolean;
  isolationMode?: FleetIsolationMode;
  createdAt?: string;
}

export interface UpdateFleetWorkerSkillsRequest {
  equippedSkills: string[];
}

export type ExternalHistoryAgentId = 'agy' | 'claude' | 'codex' | 'workbuddy';

export interface ExternalAgentSessionItem {
  id: string;
  agentId: ExternalHistoryAgentId;
  agentName: string;
  sessionId: string;
  title: string;
  projectPath: string;
  projectName: string;
  projectExists: boolean;
  updatedAt: string;
  messageCount: number;
  lastUserPrompt?: string;
  lastAssistantSummary?: string;
  sourcePath: string;
}

export interface ExternalAgentProjectGroup {
  projectPath: string;
  projectName: string;
  projectExists: boolean;
  agentIds: ExternalHistoryAgentId[];
  sessionCount: number;
  latestUpdatedAt: string;
  registeredWorkspaceId?: string;
}

export interface ExternalAgentHistoryResponse {
  scannedAt: string;
  totalSessions: number;
  agents: Array<{ agentId: ExternalHistoryAgentId; agentName: string; count: number }>;
  projects: ExternalAgentProjectGroup[];
  sessions: ExternalAgentSessionItem[];
}

export interface ExternalAgentSessionDigest {
  item: ExternalAgentSessionItem;
  recentTurns: Array<{ role: 'user' | 'assistant'; text: string; timestamp?: string }>;
  handoffSummary: string;
  suggestedTitle: string;
  suggestedObjective: string;
}

export type AgentCapabilityTier = 'cli-ready' | 'api-ready' | 'detected-only';

export type AgentDriverKind = 'native-cli' | 'generic-cli' | 'api-provider' | 'gui-app';

export interface DiscoveredAgentModelInfo {
  id: string;
  name: string;
  multiplier?: string;
  tags?: string[];
  isDefault?: boolean;
  vendor?: string;
  description?: string;
}

export type AgentLiveHealthStatus = 'verified' | 'needs-auth' | 'unreachable' | 'untested';

export interface AgentLiveHealthInfo {
  status: AgentLiveHealthStatus;
  checkedAt: string;
  latencyMs?: number;
  summary: string;
  fixCommand?: string;
  testedModel?: string;
  source?: 'probe' | 'preflight' | 'runtime';
}

export interface DiscoveredAgentInfo {
  id: string;
  name: string;
  vendor: string;
  accentColor: string;
  driver: AgentDriverKind;
  tier: AgentCapabilityTier;
  runnable: boolean;
  binaryPath?: string | null;
  appPath?: string | null;
  configDir?: string | null;
  version?: string | null;
  healthNote: string;
  specialtyTags: string[];
  cliArgsTemplate?: string[];
  apiProviderId?: string;
  apiBaseUrl?: string;
  apiKey?: string;
  hasApiKey?: boolean;
  defaultModel?: string;
  installHint?: string;
  isCustom?: boolean;
  accountLabel?: string;
  planLabel?: string;
  quotaNote?: string;
  availableModels?: DiscoveredAgentModelInfo[];
  liveHealth?: AgentLiveHealthInfo;
}

export interface CustomAgentSpec {
  id: string;
  name: string;
  vendor?: string;
  accentColor?: string;
  driver: 'generic-cli' | 'api-provider';
  binaryPath?: string;
  cliArgsTemplate?: string[];
  apiProviderId?: string;
  apiBaseUrl?: string;
  apiKey?: string;
  defaultModel?: string;
  specialtyTags?: string[];
}

export interface AgentDiscoveryResponse {
  scannedAt: string;
  agents: DiscoveredAgentInfo[];
  readyCount: number;
  detectedCount: number;
}

export interface AgentHealthCheckRequest {
  agentId?: string;
  model?: string;
  workspaceId?: string;
}

export interface AgentHealthCheckResponse {
  checkedAt: string;
  results: Record<string, AgentLiveHealthInfo>;
  discovery: AgentDiscoveryResponse;
}

export interface FleetCanvasPoint {
  x: number;
  y: number;
}

export interface UpdateFleetCanvasRequest {
  canvasLayout?: FleetCanvasLayoutMode;
  canvasLayoutReason?: string;
  nodePositions?: Record<string, FleetCanvasPoint>;
}

export type FleetMailboxKind =
  | 'dispatch'
  | 'question'
  | 'reply'
  | 'steer'
  | 'broadcast'
  | 'handoff'
  | 'worker_done'
  | 'decision_gate'
  | 'status';

export interface FleetToolTrace {
  tool: string;
  summary: string;
  targetPath?: string | null;
  timestamp: string;
}

export type FleetTimelineBlock =
  | { kind: 'thinking'; text: string; durationMs?: number; timestamp?: string }
  | { kind: 'text'; text: string; timestamp?: string }
  | { kind: 'tool_batch'; tools: FleetToolTrace[]; timestamp?: string };

export interface FleetWorkerMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'coordinator' | 'peer';
  senderLabel?: string;
  text: string;
  thinking?: string;
  tools?: FleetToolTrace[];
  timeline?: FleetTimelineBlock[];
  timestamp: string;
  durationMs?: number;
}

export type FleetIsolationMode = 'none' | 'worktree' | 'sandbox';

export type FleetExecutionSurface = 'shell' | 'browser' | 'desktop' | 'sandbox';

export type FleetWorkerResourceState = 'active' | 'tombstoned' | 'thawing' | 'reaped';

export interface RuntimeCapabilities {
  desktopDriver: boolean;
  desktopDriverVersion?: string | null;
  sandbox: boolean;
  sandboxImage?: string | null;
  cuaCli: boolean;
  cuaDriver: boolean;
  egoBrowser: boolean;
  egoBrowserVersion?: string | null;
  permissionMode: 'bounded' | 'unrestricted' | 'none';
  detectedAt: string;
}

export interface FleetWorker {
  id: string;
  runId: string;
  workspaceId: string;
  role: string;
  rolePreset?: AgentRolePreset;
  roleKind?: FleetWorkerRoleKind;
  scopeFolders?: string[];
  equippedSkills?: string[];
  recommendedSkills?: string[];
  title: string;
  objective: string;
  engineMode: SwarmEngineMode;
  /** Optional explicit model override selected from Agent Radar or spawn request */
  model?: string;
  /** When true, this worker is strictly pinned to its user-selected engine and must never silently fail over to another brand */
  pinnedEngine?: boolean;
  activeFallbackEngine?: SwarmEngineMode;
  /** Recorded automatic engine failover transitions for canvas & inspector provenance */
  failoverTrail?: FleetFailoverRecord[];
  /** Latest deterministic quality gate report for this worker's deliverables */
  qualityGateReport?: FleetQualityGateReport;
  /** Number of automatic deterministic quality-gate rework bounces already used */
  qualityGateRetries?: number;
  isCoordinator?: boolean;
  depth?: number;
  botId?: string;
  botName?: string;
  parentWorkerId?: string;
  dependsOn?: string[];
  status: FleetWorkerStatus;
  progress: string;
  askQuestion?: string;
  askOptions?: string[];
  askMessageId?: string;
  /** When worker is paused on a VeloVault blind-fill approval gate, holds the approval requestId */
  askVaultRequestId?: string;
  worktreeBranch?: string;
  worktreePath?: string;
  proposalIds: string[];
  unreadDone?: boolean;
  startedAt?: string;
  finishedAt?: string;
  updatedAt: string;
  lastActivityAt?: string;
  durationMs?: number;
  turnCount?: number;
  estTokens?: number;
  toolCallCount?: number;
  canvasPos?: FleetCanvasPoint;
  messages: FleetWorkerMessage[];
  lastThinking?: string;
  lastDelta?: string;
  activeTools?: FleetToolTrace[];
  liveTimeline?: FleetTimelineBlock[];
  waitingReverifyTargetIds?: string[];
  completedSeq?: number;
  lastVerifyVerdict?: 'pass' | 'fail';
  runtimeReceiptSummary?: string;
  superseded?: boolean;
  error?: string;
  isolationMode?: FleetIsolationMode;
  enableDesktopDriver?: boolean;
  enableBrowserControl?: boolean;
  enableVaultAutofill?: boolean;
  sandboxImage?: string;
  sandboxId?: string;
  resourceState?: FleetWorkerResourceState;
  /** Lightweight last captured browser/sandbox thumbnail (data URL <= 60KB) persisted for post-run hover peek */
  lastPreviewDataUrl?: string;
  /** URL or sandbox label captured alongside lastPreviewDataUrl */
  lastPreviewUrl?: string;
  /** Surface type of lastPreviewDataUrl */
  lastPreviewSurface?: FleetPreviewSurface;
  /** ISO timestamp when lastPreviewDataUrl was captured */
  lastPreviewAt?: string;
  /** Recently created/modified visual deliverable paths (PPTX/DOCX/XLSX/CSV/MD/HTML/SVG/PNG) */
  touchedArtifactPaths?: string[];
  arenaWinner?: boolean;
  arenaWorktreePath?: string;
  arenaBranch?: string;
  arenaDiffStats?: {
    filesChanged: number;
    insertions: number;
    deletions: number;
  };
}

export type FleetPreviewSurface = 'browser' | 'sandbox' | 'terminal' | 'artifact';

export type FleetArtifactKind = 'slides' | 'document' | 'table' | 'html' | 'image';

export interface FleetArtifactSlide {
  index: number;
  title: string;
  bullets: string[];
  body?: string;
  notes?: string;
}

export interface FleetArtifactPreview {
  kind: FleetArtifactKind;
  filePath: string;
  fileName: string;
  updatedAt: string;
  /** For 'slides' (.pptx, slide markdown) */
  slides?: FleetArtifactSlide[];
  /** For 'document' (.docx, .md, .txt) */
  markdown?: string;
  /** For 'table' (.xlsx, .csv, .tsv) */
  headers?: string[];
  rows?: string[][];
  /** For 'html' (.html/.htm) rendered in strictly sandboxed iframe */
  html?: string;
  /** For 'image' (.png/.jpg/.webp/.svg) data URL */
  imageDataUrl?: string;
  /** Compact summary badge e.g. "12 页 PPT" / "Word · 1,820 字" / "表格 · 42 行" */
  metaBadge?: string;
}

export interface FleetMailboxMessage {
  id: string;
  runId: string;
  workspaceId: string;
  fromId: string;
  fromLabel: string;
  toId: string;
  toLabel: string;
  kind: FleetMailboxKind;
  subject: string;
  body: string;
  options?: string[];
  resolved?: boolean;
  resolution?: string;
  timestamp: string;
}

export interface FleetRun {
  id: string;
  workspaceId: string;
  title: string;
  objective: string;
  strategy: FleetRunStrategy;
  worktreeIsolated: boolean;
  isolationMode?: FleetIsolationMode;
  enableDesktopDriver?: boolean;
  enableBrowserControl?: boolean;
  enableVaultAutofill?: boolean;
  browserProfileMode?: 'isolated' | 'shared-cdp' | 'ego-space';
  sandboxImage?: string;
  status: FleetRunStatus;
  coordinatorWorkerId?: string;
  coordinatorWakeCount?: number;
  maxCoordinatorWakes?: number;
  coordinatorSummary?: string;
  canvasLayout?: FleetCanvasLayoutMode;
  canvasLayoutReason?: string;
  qaLoopEnabled?: boolean;
  inheritWorkspaceContext?: boolean;
  lockedEngineMode?: SwarmEngineMode;
  requireBlueprintConfirm?: boolean;
  teamBlueprint?: FleetTeamBlueprint;
  mission?: FleetMissionCharter;
  deadlineAt?: string;
  wrapupTriggered?: boolean;
  workers: FleetWorker[];
  mailbox: FleetMailboxMessage[];
  createdAt: string;
  updatedAt: string;
}

export interface FleetInitialWorkerSpec {
  role: string;
  rolePreset?: AgentRolePreset;
  roleKind?: FleetWorkerRoleKind;
  scopeFolders?: string[];
  equippedSkills?: string[];
  title?: string;
  objective: string;
  engineMode?: SwarmEngineMode;
  botId?: string;
  dependsOn?: string[];
}

export interface CreateFleetRunRequest {
  title?: string;
  objective: string;
  strategy?: FleetRunStrategy;
  engines?: SwarmEngineMode[];
  botIds?: string[];
  worktreeIsolation?: boolean;
  isolationMode?: FleetIsolationMode;
  enableDesktopDriver?: boolean;
  enableBrowserControl?: boolean;
  enableVaultAutofill?: boolean;
  browserProfileMode?: 'isolated' | 'shared-cdp' | 'ego-space';
  sandboxImage?: string;
  maxConcurrency?: number;
  qaLoopEnabled?: boolean;
  inheritWorkspaceContext?: boolean;
  lockedEngineMode?: SwarmEngineMode;
  requireBlueprintConfirm?: boolean;
  mission?: FleetMissionCharter;
  workers?: FleetInitialWorkerSpec[];
}

export interface FleetEngineUsageStat {
  engineMode: SwarmEngineMode;
  workerCount: number;
  turnCount: number;
  estTokens: number;
  totalDurationMs: number;
}

export interface FleetTelemetrySummary {
  totalRuns: number;
  totalWorkers: number;
  totalTurns: number;
  totalEstTokens: number;
  totalDurationMs: number;
  stalledWorkerIds: string[];
  byEngine: FleetEngineUsageStat[];
}

export interface FleetRunListResponse {
  workspaceId: string;
  runs: FleetRun[];
  attentionCount: number;
  activeWorkerCount: number;
  telemetry?: FleetTelemetrySummary;
}

export interface FleetRunDetailResponse {
  workspaceId: string;
  run: FleetRun;
}

export interface SpawnFleetWorkerRequest {
  role: string;
  rolePreset?: AgentRolePreset;
  roleKind?: FleetWorkerRoleKind;
  scopeFolders?: string[];
  equippedSkills?: string[];
  recommendedSkills?: string[];
  title?: string;
  objective: string;
  engineMode?: SwarmEngineMode;
  /** Optional explicit model ID selected from Agent Radar */
  model?: string;
  /** Pin this worker to the requested engine (disables silent cross-brand failover) */
  pinnedEngine?: boolean;
  botId?: string;
  parentWorkerId?: string;
  dependsOn?: string[];
  worktreeIsolation?: boolean;
  isolationMode?: FleetIsolationMode;
  enableDesktopDriver?: boolean;
  enableBrowserControl?: boolean;
  enableVaultAutofill?: boolean;
  sandboxImage?: string;
  sandboxId?: string;
}

export interface FleetWorkerActionResponse {
  workspaceId: string;
  runId: string;
  worker: FleetWorker;
  run: FleetRun;
}

export interface SendFleetWorkerMessageRequest {
  message: string;
  interrupt?: boolean;
}

export interface HandoffFleetWorkerRequest {
  targetEngineMode: SwarmEngineMode;
  targetBotId?: string;
  role?: string;
  instruction: string;
  worktreeIsolation?: boolean;
  isolationMode?: FleetIsolationMode;
  enableDesktopDriver?: boolean;
  sandboxImage?: string;
}

export type FleetBroadcastTarget =
  | '@all'
  | '@idle'
  | '@done'
  | '@working'
  | `@${string}`;

export interface BroadcastFleetRequest {
  target: FleetBroadcastTarget;
  message: string;
  interrupt?: boolean;
}

export interface BroadcastFleetResponse {
  workspaceId: string;
  runId: string;
  targetedWorkerIds: string[];
  run: FleetRun;
}

export interface ReplyFleetMailboxRequest {
  answer: string;
  fromWorkerId?: string;
}

export interface PeerFleetMessageRequest {
  fromWorkerId: string;
  toWorkerId: string;
  kind?: FleetMailboxKind;
  subject?: string;
  message: string;
  options?: string[];
  interrupt?: boolean;
}

export interface PeerFleetMessageResponse {
  workspaceId: string;
  runId: string;
  mail: FleetMailboxMessage;
  wokeTargetId?: string;
  run: FleetRun;
}

export interface CrossCritiqueFleetRequest {
  focusPrompt?: string;
}

export interface CrossCritiqueFleetResponse {
  workspaceId: string;
  runId: string;
  pairedCount: number;
  targetedWorkerIds: string[];
  run: FleetRun;
}

export type AgentHookEventType =
  | 'tool_start'
  | 'tool_end'
  | 'permission_needed'
  | 'waiting_input'
  | 'heartbeat'
  | 'turn_complete'
  | 'error';

export interface AgentHookEventRequest {
  workspaceId?: string;
  runId: string;
  workerId: string;
  event: AgentHookEventType;
  tool?: string;
  summary?: string;
  question?: string;
  options?: string[];
}

export interface ArenaFileDiffLine {
  type: 'ctx' | 'add' | 'del';
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface ArenaFileDiff {
  path: string;
  status: 'added' | 'modified';
  insertions: number;
  deletions: number;
  unifiedDiff: string;
  lines: ArenaFileDiffLine[];
}

export interface ArenaCandidateDiff {
  workerId: string;
  title: string;
  engineMode: SwarmEngineMode;
  status: FleetWorkerStatus;
  durationMs?: number;
  arenaWinner?: boolean;
  arenaWorktreePath?: string;
  arenaBranch?: string;
  stats: {
    filesChanged: number;
    insertions: number;
    deletions: number;
  };
  files: ArenaFileDiff[];
}

export interface ArenaDiffResponse {
  workspaceId: string;
  runId: string;
  strategy: FleetRunStrategy;
  winnerWorkerId?: string;
  candidates: ArenaCandidateDiff[];
}

export interface MergeArenaWinnerResponse {
  workspaceId: string;
  runId: string;
  winnerWorkerId: string;
  mergedFiles: string[];
  snapshotId?: string;
  cleanedWorktrees: number;
  run: FleetRun;
}

export interface ArenaInlineCommentRequest {
  filePath: string;
  line?: number;
  comment: string;
}

export interface TerminalAnsiSegment {
  text: string;
  fg?: string;
  bold?: boolean;
  dim?: boolean;
}

export interface TerminalOutputLine {
  raw: string;
  segments: TerminalAnsiSegment[];
}

export interface WorkerTerminalResponse {
  workspaceId: string;
  runId: string;
  workerId: string;
  interactive: boolean;
  lines: TerminalOutputLine[];
}

export interface WorkerTerminalInputRequest {
  input: string;
}

export interface WorkerTerminalInputResponse {
  ok: boolean;
  sent: boolean;
}
