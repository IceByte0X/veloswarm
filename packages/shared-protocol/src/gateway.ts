/**
 * Local Universal Model Gateway & Surgical CLI Config Sync DTOs.
 */

export type ModelGatewayProtocol = 'openai' | 'anthropic';

export type ModelGatewayClientProtocol = ModelGatewayProtocol | 'openai-responses';

export type GatewayRoutingStrategy = 'priority' | 'fast';

export interface GatewayChannelConfig {
  id: string;
  name: string;
  protocol: ModelGatewayProtocol;
  baseUrl: string;
  /** Write-only / disk-only secret. Never returned by GET /v1/gateway/pools. */
  apiKey?: string;
  /** Optional mapping from requested model (or '*') to upstream model ID. */
  modelMap?: Record<string, string>;
  /** Optional fallback model ID when request omits model. */
  defaultModel?: string;
  /** Lower number = higher priority (tried first). */
  priority: number;
  /** Secondary tie-breaker when priority is equal (higher = preferred). */
  weight?: number;
  enabled: boolean;
  /** Per-request timeout in ms (default 60000). */
  timeoutMs?: number;
  /** Custom anthropic-version header for Anthropic upstreams (default 2023-06-01). */
  anthropicVersion?: string;
  /** Optional extra HTTP headers sent to upstream. */
  extraHeaders?: Record<string, string>;
}

export interface GatewayChannelPublic {
  id: string;
  name: string;
  protocol: ModelGatewayProtocol;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyPreview: string;
  modelMap?: Record<string, string>;
  defaultModel?: string;
  priority: number;
  weight?: number;
  enabled: boolean;
  timeoutMs?: number;
  anthropicVersion?: string;
  extraHeaders?: Record<string, string>;
}

export interface GatewayPoolConfig {
  id: string;
  name: string;
  description?: string;
  isDefault?: boolean;
  /** Channel selection strategy: 'priority' (default) or 'fast' (lowest EWMA latency). */
  routingStrategy?: GatewayRoutingStrategy;
  /** Enable Prompt-Cache session affinity pinning (default true). */
  enableAffinity?: boolean;
  channels: GatewayChannelConfig[];
}

export interface GatewayPoolPublic {
  id: string;
  name: string;
  description?: string;
  isDefault?: boolean;
  /** Channel selection strategy: 'priority' (default) or 'fast' (lowest EWMA latency). */
  routingStrategy?: GatewayRoutingStrategy;
  /** Enable Prompt-Cache session affinity pinning (default true). */
  enableAffinity?: boolean;
  channels: GatewayChannelPublic[];
}

export interface GatewayHealthResponse {
  ok: boolean;
  poolCount: number;
  enabledChannels: number;
  healthyChannels: number;
  affinityHits?: number;
  responsesEndpoint?: string;
}

export interface GatewayChannelStats {
  channelId: string;
  poolId: string;
  channelName: string;
  protocol: ModelGatewayProtocol;
  enabled: boolean;
  requests: number;
  successes: number;
  failures: number;
  failovers: number;
  consecutiveFailures: number;
  avgTtftMs: number;
  lastTtftMs: number | null;
  cooldownUntil: number;
  inCooldown: boolean;
  lastStatus?: number;
  lastError?: string;
  lastUsedAt?: string;
}

export interface GatewayStatsResponse {
  updatedAt: string;
  totalRequests: number;
  totalSuccesses: number;
  totalFailures: number;
  totalFailovers: number;
  affinityHits?: number;
  responsesEndpoint?: string;
  channels: GatewayChannelStats[];
}

export interface GatewayPoolsGetResponse {
  pools: GatewayPoolPublic[];
}

export interface GatewayPoolsPutRequest {
  pools: GatewayPoolConfig[];
}

export interface GatewayPoolsPutResponse {
  ok: boolean;
  pools: GatewayPoolPublic[];
}

export interface GatewaySyncFromAgentsResponse {
  ok: boolean;
  imported: number;
  poolId: string;
  pools: GatewayPoolPublic[];
}

export interface GatewayProbeRequest {
  poolId?: string;
  channelId?: string;
  channel?: Partial<GatewayChannelConfig>;
  model?: string;
}

export interface GatewayProbeResponse {
  ok: boolean;
  status: number;
  ttftMs: number;
  error?: string;
  channelId?: string;
  model?: string;
}

/* ---------- Surgical Non-Destructive CLI Config Sync ---------- */

export type CliSyncTargetId = 'claude' | 'codex' | 'opencode' | 'gemini' | 'workbuddy';

export interface CliSyncTargetStatus {
  target: CliSyncTargetId;
  label: string;
  configPath: string;
  exists: boolean;
  synced: boolean;
  hasBackup: boolean;
  latestBackupPath?: string;
  latestBackupAt?: string;
  currentBaseUrl?: string;
  managedKeys: string[];
  /** True when target was previously synced in backup manifest but current file no longer points to VeloSwarm gateway. */
  drifted?: boolean;
  driftNote?: string;
}

export interface CliSyncDiffLine {
  type: 'ctx' | 'add' | 'del';
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface CliSyncListResponse {
  targets: CliSyncTargetStatus[];
  gatewayBaseUrl: string;
}

export interface CliSyncPreviewRequest {
  target: CliSyncTargetId;
  gatewayBaseUrl?: string;
  poolId?: string;
  model?: string;
}

export interface CliSyncPreviewResponse {
  target: CliSyncTargetId;
  configPath: string;
  exists: boolean;
  changed: boolean;
  before: string;
  after: string;
  unifiedDiff: string;
  diffLines: CliSyncDiffLine[];
}

export interface CliSyncApplyRequest {
  target: CliSyncTargetId;
  gatewayBaseUrl?: string;
  poolId?: string;
  model?: string;
}

export interface CliSyncApplyResponse {
  ok: boolean;
  target: CliSyncTargetId;
  configPath: string;
  backupPath: string;
  changed: boolean;
  status: CliSyncTargetStatus;
}

export interface CliSyncRestoreRequest {
  target: CliSyncTargetId;
  backupPath?: string;
}

export interface CliSyncRestoreResponse {
  ok: boolean;
  target: CliSyncTargetId;
  configPath: string;
  restoredFrom: string;
  status: CliSyncTargetStatus;
}
