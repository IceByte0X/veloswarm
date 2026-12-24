import type {
  AddMemoryFactRequest,
  AddMemoryFactResponse,
  AgentDiscoveryResponse,
  AgentHealthCheckRequest,
  AgentHealthCheckResponse,
  AntigravitySession,
  ApprovePlanRequest,
  ApprovePlanResponse,
  ArenaDiffResponse,
  ArenaInlineCommentRequest,
  BotsListResponse,
  BroadcastFleetRequest,
  BroadcastFleetResponse,
  CancelRunResponse,
  ChatImageAttachment,
  ChatRunRequest,
  ChatRunResponse,
  CliSyncApplyRequest,
  CliSyncApplyResponse,
  CliSyncListResponse,
  CliSyncPreviewRequest,
  CliSyncPreviewResponse,
  CliSyncRestoreRequest,
  CliSyncRestoreResponse,
  ConfirmFleetBlueprintRequest,
  ClientWsMessage,
  ConnectorSyncRequest,
  ConnectorSyncResponse,
  CreateDailyTodoRequest,
  CreateFleetRunRequest,
  CreateSessionRequest,
  CrossCritiqueFleetRequest,
  CrossCritiqueFleetResponse,
  CustomAgentSpec,
  DaemonWsEvent,
  DailyTodoItem,
  DiagnosticItem,
  ExternalAgentHistoryResponse,
  ExternalAgentSessionDigest,
  FleetArtifactPreview,
  FleetPreviewSurface,
  FleetRun,
  FleetRunDetailResponse,
  FleetRunListResponse,
  FleetMissionTemplate,
  FleetWorkerActionResponse,
  GatewayHealthResponse,
  GatewayPoolConfig,
  GatewayPoolsGetResponse,
  GatewayPoolsPutResponse,
  GatewayProbeRequest,
  GatewayProbeResponse,
  GatewayStatsResponse,
  GatewayStatusResponse,
  GatewaySyncFromAgentsResponse,
  WorkAdoptRequest,
  WorkAdoptResponse,
  WorkScanReport,
  HandoffFleetWorkerRequest,
  LicenseCheckResult,
  LiveActivityItem,
  MemoryListResponse,
  MemoryTargetsConfig,
  MergeArenaWinnerResponse,
  PeerFleetMessageRequest,
  PeerFleetMessageResponse,
  PrivacyVaultSetupRequest,
  PrivacyVaultStatus,
  PrivacyVaultUnlockRequest,
  ProposalListResponse,
  VaultAuditEvent,
  VaultEncryptedRestoreRequest,
  VaultEncryptedRestoreResponse,
  VaultEntryMeta,
  VaultApiProtocol,
  VaultAutofillResponse,
  VaultEntryRevealResponse,
  VaultEntryUpsertRequest,
  VaultExportRequest,
  VaultExportResponse,
  VaultHealthReportResponse,
  VaultPendingApprovalsResponse,
  VaultPushToGatewayResponse,
  VaultStatusResponse,
  VaultSyncFromGatewayResponse,
  VaultTotpResponse,
  VaultVerifyAllApiKeysResponse,
  VaultVerifyApiKeyResponse,
  RegisterWorkspaceRequest,
  RegisterWorkspaceResponse,
  ReplyFleetMailboxRequest,
  ResolveProposalRequest,
  ResolveProposalResponse,
  ReviseProposalRequest,
  ReviseProposalResponse,
  RollbackSnapshotResponse,
  RunPreviewsResponse,
  RunWorkerPreviewItem,
  FleetCapabilitiesResponse,
  RunWorkflowRequest,
  RunWorkflowResponse,
  SaveWorkflowTemplateRequest,
  SaveWorkflowTemplateResponse,
  SearchHit,
  SendFleetWorkerMessageRequest,
  SessionDetailResponse,
  SessionListResponse,
  SyncDailyNoteResponse,
  UpdateDailyTodoRequest,
  WorkHubOverviewResponse,
  SkillsHubInstallRequest,
  SkillsHubInstallResponse,
  SkillsHubRecommendRequest,
  SkillsHubRecommendResponse,
  SnapshotListResponse,
  SpawnFleetWorkerRequest,
  ToggleGatewayRequest,
  ToggleGatewayResponse,
  UpdateFleetCanvasRequest,
  UpdateWorkspaceSettingsRequest,
  UpsertBotRequest,
  VaultMemoryFact,
  VaultOutputNote,
  WorkerTerminalInputResponse,
  WorkerTerminalResponse,
  WorkflowListResponse,
  WorkspaceFile,
  WorkspaceGraphResponse,
  WorkspaceListResponse,
  WorkspaceRecord,
  WorkspaceSettingsResponse,
} from '@synapse/shared-protocol';
import { isNativeMacApp, nativeSaveClipboardImage } from './native-bridge';

export interface WorkspaceFileEntry extends WorkspaceFile {
  pinned: boolean;
}

export type WorkerPreviewItem = Omit<RunWorkerPreviewItem, 'surface'> & {
  surface?: FleetPreviewSurface;
  artifact?: FleetArtifactPreview;
};

export interface WorkerRunPreviewsResponse extends Omit<RunPreviewsResponse, 'workers'> {
  workers: WorkerPreviewItem[];
}

export interface MemoryCompilerStatusResponse {
  workspaceId: string;
  pinnedFiles: WorkspaceFile[];
  blockedPrivateCount: number;
  totalBytes: number;
  byteLimit: number;
  fileSizes: Record<string, number>;
  targets: MemoryTargetsConfig;
  injectInPrompt: boolean;
  facts: VaultMemoryFact[];
  outputs: VaultOutputNote[];
}

export interface CatalogProviderPreset {
  id: string;
  labelZh: string;
  labelEn: string;
  shortZh: string;
  shortEn: string;
  baseUrl: string;
  defaultModel: string;
  requiresKey: boolean;
}

export interface CatalogResponse {
  providers: CatalogProviderPreset[];
  slashCommands: Array<{ cmd: string; zh: string; en: string; action?: string; prompt?: string }>;
  themes: Array<{ id: string; name: string; subtitle: string }>;
}

export interface DiscoveredSkillItem {
  id: string;
  cmd: string;
  name: string;
  description: string;
  argumentHint?: string;
  source:
    | 'workflow'
    | 'workspace-skill'
    | 'claude-cmd'
    | 'agents-skill'
    | 'workbuddy-skill'
    | 'codex-skill'
    | 'agy-skill';
  sourceLabel?: string;
  category?: string;
  path: string;
  prompt: string;
  workflowId?: string;
}

export interface SkillsPageResponse {
  workspaceId: string;
  skills: DiscoveredSkillItem[];
  total?: number;
  offset?: number;
  limit?: number;
  hasMore?: boolean;
  sources?: Array<{ source: string; label: string; count: number }>;
  categories?: Array<{ category: string; count: number }>;
  indexedAt?: string;
}

export interface CompactSessionResponse {
  ok: boolean;
  compacted: boolean;
  beforeCount: number;
  afterCount: number;
  savedChars: number;
  summary: string;
  session: SessionDetailResponse['session'];
}

export interface BootstrapResponse {
  ok: boolean;
  nativeApp?: boolean;
  platform?: string;
  appVersion: string;
  daemonConnected: boolean;
  daemonUrl: string;
  daemonVersion: string;
  protocolVersion: string;
  wsUrl: string;
  wsTicket: string;
  wsTicketExpiresAt: string;
  error?: string;
}

export interface UploadedImageResult {
  attachment: ChatImageAttachment;
  previewUrl: string;
}

export interface RemoteLanUrlEntry {
  label: string;
  host: string;
  url: string;
  isTailscale: boolean;
}

export interface RemoteStatusResponse {
  enabled: boolean;
  port: number;
  pin: string;
  token: string;
  primaryUrl: string;
  urls: RemoteLanUrlEntry[];
  connectedClients: number;
  lastCommandAt: string;
  qrMatrix: boolean[][];
}

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code = 'API_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(init?.headers as Record<string, string> | undefined),
  };
  if (init?.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, { ...init, headers });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: text };
    }
  }
  if (!res.ok) {
    const errObj = (parsed && typeof parsed === 'object' ? parsed : {}) as {
      error?: string;
      code?: string;
    };
    throw new ApiRequestError(
      errObj.error || `HTTP ${res.status}`,
      res.status,
      errObj.code || `HTTP_${res.status}`
    );
  }
  return parsed as T;
}

function enc(segment: string): string {
  return encodeURIComponent(segment);
}

export class AgentApiClient {
  private readonly imagePreviewMap = new Map<string, string>();

  registerPreviewUrl(attachment: ChatImageAttachment, previewUrl: string): void {
    this.imagePreviewMap.set(attachment.id, previewUrl);
    if (attachment.relPath) {
      this.imagePreviewMap.set(attachment.relPath, previewUrl);
    }
  }

  resolveImagePreviewUrl(attachment: ChatImageAttachment): string {
    const cached =
      this.imagePreviewMap.get(attachment.id) ||
      (attachment.relPath ? this.imagePreviewMap.get(attachment.relPath) : undefined);
    if (cached) return cached;
    if (attachment.relPath && attachment.relPath.startsWith('uploads/')) {
      return `/api/attachments/${enc(attachment.relPath.slice('uploads/'.length))}`;
    }
    return '';
  }

  getBootstrap(): Promise<BootstrapResponse> {
    return fetchJson<BootstrapResponse>('/api/bootstrap', { method: 'GET' });
  }

  reconnectDaemon(): Promise<BootstrapResponse> {
    return fetchJson<BootstrapResponse>('/api/daemon/reconnect', { method: 'POST' });
  }

  readWorkspaceFile(
    workspaceId: string,
    relPath: string
  ): Promise<{ exists: boolean; content: string; truncated?: boolean }> {
    const qs = new URLSearchParams({ workspaceId, path: relPath }).toString();
    return fetchJson(`/api/workspace-file?${qs}`, { method: 'GET' });
  }

  async uploadImageAttachment(
    file: File | Blob,
    fileName?: string,
    workspaceBasePath = ''
  ): Promise<UploadedImageResult> {
    const mimeType = file.type || 'image/png';
    const name = fileName || (file instanceof File ? file.name : '') || 'screenshot.png';
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Failed to read image blob'));
      reader.readAsDataURL(file);
    });

    if (isNativeMacApp()) {
      const rawB64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
      const saved = await nativeSaveClipboardImage({
        workspaceBasePath,
        name,
        mimeType,
        dataBase64: rawB64,
      });
      if (saved) {
        this.registerPreviewUrl(saved, dataUrl);
        return { attachment: saved, previewUrl: dataUrl };
      }
    }

    try {
      const res = await fetchJson<UploadedImageResult>('/api/attachments/upload', {
        method: 'POST',
        body: JSON.stringify({
          name,
          mimeType,
          dataBase64: dataUrl,
        }),
      });
      this.registerPreviewUrl(res.attachment, res.previewUrl);
      return res;
    } catch {
      const fallbackId = `img_local_${Date.now()}`;
      const attachment: ChatImageAttachment = {
        id: fallbackId,
        name,
        mimeType,
        absPath: '',
        relPath: '',
        sizeBytes: file.size,
      };
      this.registerPreviewUrl(attachment, dataUrl);
      return { attachment, previewUrl: dataUrl };
    }
  }

  // Workspaces
  listWorkspaces(): Promise<WorkspaceListResponse> {
    return fetchJson('/api/v1/workspaces', { method: 'GET' });
  }

  registerWorkspace(body: RegisterWorkspaceRequest): Promise<RegisterWorkspaceResponse> {
    return fetchJson('/api/v1/workspaces/register', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  createWorkspaceProject(body: {
    parentDir: string;
    name: string;
    template: 'code-repo' | 'knowledge-vault' | 'empty';
    initGit: boolean;
    description?: string;
  }): Promise<{ ok: boolean; workspace: RegisterWorkspaceResponse['workspace']; path: string; gitInitialized: boolean }> {
    return fetchJson('/api/v1/workspaces/create', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  createDemoWorkspace(): Promise<{
    ok: boolean;
    workspace: RegisterWorkspaceResponse['workspace'];
    path: string;
    gitInitialized: boolean;
  }> {
    return fetchJson('/api/v1/workspaces/create-demo', {
      method: 'POST',
      body: '{}',
    });
  }

  exportDiagnostics(): Promise<{ ok: boolean; report: import('@synapse/shared-protocol').RedactedDiagnosticsReport }> {
    return fetchJson('/api/v1/diagnostics/export', { method: 'GET' });
  }

  unregisterWorkspace(workspaceId: string): Promise<{ ok?: boolean }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}`, { method: 'DELETE' });
  }

  getWorkspaceSettings(workspaceId: string): Promise<WorkspaceSettingsResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/settings`, { method: 'GET' });
  }

  updateWorkspaceSettings(
    workspaceId: string,
    body: UpdateWorkspaceSettingsRequest
  ): Promise<WorkspaceSettingsResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/settings`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  }

  // Sessions & Chat
  listSessions(workspaceId: string): Promise<SessionListResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/sessions`, { method: 'GET' });
  }

  createSession(workspaceId: string, body: CreateSessionRequest = {}): Promise<SessionDetailResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/sessions`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  getSession(workspaceId: string, sessionId: string): Promise<SessionDetailResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/sessions/${enc(sessionId)}`, {
      method: 'GET',
    });
  }

  renameSession(
    workspaceId: string,
    sessionId: string,
    title: string
  ): Promise<SessionDetailResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/sessions/${enc(sessionId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    });
  }

  deleteSession(workspaceId: string, sessionId: string): Promise<{ ok?: boolean }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/sessions/${enc(sessionId)}`, {
      method: 'DELETE',
    });
  }

  deleteMessage(
    workspaceId: string,
    sessionId: string,
    messageId: string
  ): Promise<{ ok?: boolean }> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/sessions/${enc(sessionId)}/messages/${enc(messageId)}`,
      { method: 'DELETE' }
    );
  }

  runChat(workspaceId: string, body: ChatRunRequest): Promise<ChatRunResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/chat/run`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  approvePlan(
    workspaceId: string,
    runId: string,
    body: ApprovePlanRequest
  ): Promise<ApprovePlanResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/chat/runs/${enc(runId)}/approve-plan`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    );
  }

  cancelRun(workspaceId: string, runId: string): Promise<CancelRunResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/chat/runs/${enc(runId)}/cancel`, {
      method: 'POST',
      body: '{}',
    });
  }

  getRunStatus(
    workspaceId: string,
    runId: string
  ): Promise<{ workspaceId: string; runId: string; active: boolean; run: unknown | null }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/chat/runs/${enc(runId)}`, {
      method: 'GET',
    });
  }

  // Memory & Outputs
  getMemory(workspaceId: string): Promise<MemoryListResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/memory`, { method: 'GET' });
  }

  addMemoryFact(workspaceId: string, body: AddMemoryFactRequest): Promise<AddMemoryFactResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/memory`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  deleteMemoryFact(workspaceId: string, factId: string): Promise<{ ok?: boolean }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/memory/${enc(factId)}`, {
      method: 'DELETE',
    });
  }

  // Bots
  listBots(workspaceId: string): Promise<BotsListResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/bots`, { method: 'GET' });
  }

  upsertBot(workspaceId: string, body: UpsertBotRequest): Promise<BotsListResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/bots`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  }

  deleteBot(workspaceId: string, botId: string): Promise<{ ok?: boolean }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/bots/${enc(botId)}`, {
      method: 'DELETE',
    });
  }

  // Gateways
  getGatewayStatus(workspaceId?: string): Promise<GatewayStatusResponse> {
    const qs = workspaceId ? `?workspaceId=${enc(workspaceId)}` : '';
    return fetchJson(`/api/v1/gateways/status${qs}`, { method: 'GET' });
  }

  toggleGateway(body: ToggleGatewayRequest): Promise<ToggleGatewayResponse> {
    return fetchJson('/api/v1/gateways/toggle', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  // Workflows & Connectors
  listWorkflows(workspaceId?: string): Promise<WorkflowListResponse> {
    const qs = workspaceId ? `?workspaceId=${enc(workspaceId)}` : '';
    return fetchJson(`/api/v1/workflows${qs}`, { method: 'GET' });
  }

  runWorkflow(workflowId: string, body: RunWorkflowRequest): Promise<RunWorkflowResponse> {
    return fetchJson(`/api/v1/workflows/${enc(workflowId)}/run`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  saveCustomWorkflow(body: SaveWorkflowTemplateRequest): Promise<SaveWorkflowTemplateResponse> {
    return fetchJson('/api/v1/workflows/custom', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  deleteCustomWorkflow(
    workspaceId: string,
    workflowId: string
  ): Promise<{ ok: boolean; id: string; workflows: import('@synapse/shared-protocol').WorkflowTemplate[] }> {
    return fetchJson(
      `/api/v1/workflows/custom/${enc(workflowId)}?workspaceId=${enc(workspaceId)}`,
      { method: 'DELETE' }
    );
  }

  getWorkspaceGraph(workspaceId: string, maxNodes = 720): Promise<WorkspaceGraphResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/graph?maxNodes=${maxNodes}`, {
      method: 'GET',
    });
  }

  syncConnector(
    workspaceId: string,
    body: ConnectorSyncRequest
  ): Promise<ConnectorSyncResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/connectors/sync`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  // Proposals & Snapshots
  listProposals(workspaceId: string): Promise<ProposalListResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/proposals`, { method: 'GET' });
  }

  resolveProposal(
    workspaceId: string,
    proposalId: string,
    body: ResolveProposalRequest
  ): Promise<ResolveProposalResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/proposals/${enc(proposalId)}/resolve`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    );
  }

  reviseProposal(
    workspaceId: string,
    proposalId: string,
    body: ReviseProposalRequest
  ): Promise<ReviseProposalResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/proposals/${enc(proposalId)}/revise`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    );
  }

  // Multi-Agent Fleet Command Center
  listFleetRuns(workspaceId: string): Promise<FleetRunListResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/fleet/runs`, { method: 'GET' });
  }

  createFleetRun(
    workspaceId: string,
    body: CreateFleetRunRequest
  ): Promise<FleetRunDetailResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/fleet/runs`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /** Run-level batch preview: thumbnails, telemetry & zero-VM artifact previews for every worker. */
  getRunPreviews(workspaceId: string, runId: string): Promise<WorkerRunPreviewsResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/preview`,
      { method: 'GET' }
    );
  }

  /** Single-worker preview snapshot (browser/sandbox/terminal/artifact). */
  getWorkerPreview(workspaceId: string, runId: string, workerId: string): Promise<WorkerPreviewItem> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/workers/${enc(workerId)}/preview`,
      { method: 'GET' }
    );
  }

  /** Readiness badges for the new-task advanced config panel. */
  getFleetCapabilities(): Promise<{ capabilities: FleetCapabilitiesResponse }> {
    return fetchJson('/api/v1/fleet/capabilities', { method: 'GET' });
  }

  deleteFleetRun(workspaceId: string, runId: string): Promise<{ ok: true; runId: string }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}`, {
      method: 'DELETE',
    });
  }

  confirmFleetBlueprint(
    workspaceId: string,
    runId: string,
    body: ConfirmFleetBlueprintRequest
  ): Promise<FleetRunDetailResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/blueprint/confirm`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    );
  }

  cancelFleetBlueprint(
    workspaceId: string,
    runId: string
  ): Promise<FleetRunDetailResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/blueprint/cancel`,
      {
        method: 'POST',
      }
    );
  }

  spawnFleetWorker(
    workspaceId: string,
    runId: string,
    body: SpawnFleetWorkerRequest
  ): Promise<FleetWorkerActionResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/workers`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    );
  }

  sendFleetWorkerMessage(
    workspaceId: string,
    runId: string,
    workerId: string,
    body: SendFleetWorkerMessageRequest
  ): Promise<FleetWorkerActionResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/workers/${enc(workerId)}/send`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    );
  }

  stopFleetWorker(
    workspaceId: string,
    runId: string,
    workerId: string
  ): Promise<FleetWorkerActionResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/workers/${enc(workerId)}/stop`,
      { method: 'POST', body: '{}' }
    );
  }

  retryFleetWorker(
    workspaceId: string,
    runId: string,
    workerId: string
  ): Promise<FleetWorkerActionResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/workers/${enc(workerId)}/retry`,
      { method: 'POST', body: '{}' }
    );
  }

  markFleetWorkerRead(
    workspaceId: string,
    runId: string,
    workerId: string
  ): Promise<FleetWorkerActionResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/workers/${enc(workerId)}/read`,
      { method: 'POST', body: '{}' }
    );
  }

  handoffFleetWorker(
    workspaceId: string,
    runId: string,
    workerId: string,
    body: HandoffFleetWorkerRequest
  ): Promise<FleetWorkerActionResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/workers/${enc(workerId)}/handoff`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    );
  }

  broadcastFleet(
    workspaceId: string,
    runId: string,
    body: BroadcastFleetRequest
  ): Promise<BroadcastFleetResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/broadcast`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    );
  }

  replyFleetMailbox(
    workspaceId: string,
    runId: string,
    msgId: string,
    body: ReplyFleetMailboxRequest
  ): Promise<FleetRunDetailResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/mailbox/${enc(msgId)}/reply`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    );
  }

  synthesizeFleetRun(workspaceId: string, runId: string): Promise<FleetRunDetailResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/synthesize`,
      { method: 'POST', body: '{}' }
    );
  }

  sendPeerFleetMessage(
    workspaceId: string,
    runId: string,
    body: PeerFleetMessageRequest
  ): Promise<PeerFleetMessageResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/peer-message`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    );
  }

  triggerCrossCritique(
    workspaceId: string,
    runId: string,
    body: CrossCritiqueFleetRequest = {}
  ): Promise<CrossCritiqueFleetResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/cross-critique`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    );
  }

  updateFleetCanvas(
    workspaceId: string,
    runId: string,
    body: UpdateFleetCanvasRequest
  ): Promise<FleetRunDetailResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/canvas`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      }
    );
  }

  getArenaDiff(workspaceId: string, runId: string): Promise<ArenaDiffResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/arena-diff`,
      { method: 'GET' }
    );
  }

  mergeArenaWinner(
    workspaceId: string,
    runId: string,
    workerId: string
  ): Promise<MergeArenaWinnerResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/workers/${enc(workerId)}/merge-winner`,
      { method: 'POST', body: JSON.stringify({}) }
    );
  }

  sendArenaInlineComment(
    workspaceId: string,
    runId: string,
    workerId: string,
    body: ArenaInlineCommentRequest
  ): Promise<FleetWorkerActionResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/workers/${enc(workerId)}/arena-comment`,
      { method: 'POST', body: JSON.stringify(body) }
    );
  }

  getWorkerTerminal(
    workspaceId: string,
    runId: string,
    workerId: string
  ): Promise<WorkerTerminalResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/workers/${enc(workerId)}/terminal`,
      { method: 'GET' }
    );
  }

  sendWorkerTerminalInput(
    workspaceId: string,
    runId: string,
    workerId: string,
    input: string
  ): Promise<WorkerTerminalInputResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/workers/${enc(workerId)}/terminal/input`,
      { method: 'POST', body: JSON.stringify({ input }) }
    );
  }

  listDiscoveredAgents(workspaceId?: string, refresh = false): Promise<AgentDiscoveryResponse> {
    const qs = new URLSearchParams();
    if (workspaceId) qs.set('workspaceId', workspaceId);
    if (refresh) qs.set('refresh', '1');
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return fetchJson(`/api/v1/agents/discovered${suffix}`, { method: 'GET' });
  }

  checkAgentHealth(body: AgentHealthCheckRequest = {}): Promise<AgentHealthCheckResponse> {
    return fetchJson('/api/v1/agents/healthcheck', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  inspectWorkerBrowserElement(
    workspaceId: string,
    runId: string,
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
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/workers/${enc(workerId)}/browser/inspect`,
      {
        method: 'POST',
        body: JSON.stringify({ x, y }),
      }
    );
  }

  listProactiveProposals(workspaceId?: string): Promise<{
    lastScannedAt?: string;
    proposals: Array<{
      id: string;
      workspaceId: string;
      workspaceName: string;
      title: string;
      category: string;
      priority: 'high' | 'medium' | 'low';
      rationale: string;
      evidence: string[];
      suggestedTitle: string;
      suggestedObjective: string;
      status: 'pending' | 'approved' | 'dismissed' | 'launched';
      createdAt: string;
      updatedAt: string;
      launchedRunId?: string;
    }>;
  }> {
    const qs = workspaceId ? `?workspaceId=${enc(workspaceId)}` : '';
    return fetchJson(`/api/v1/proactive/proposals${qs}`, { method: 'GET' });
  }

  scanProactiveProposals(workspaceId?: string): Promise<{
    ok: boolean;
    scannedAt: string;
    addedCount: number;
    proposals: Array<{
      id: string;
      workspaceId: string;
      workspaceName: string;
      title: string;
      category: string;
      priority: 'high' | 'medium' | 'low';
      rationale: string;
      evidence: string[];
      suggestedTitle: string;
      suggestedObjective: string;
      status: 'pending' | 'approved' | 'dismissed' | 'launched';
      createdAt: string;
      updatedAt: string;
      launchedRunId?: string;
    }>;
  }> {
    return fetchJson('/api/v1/proactive/scan', {
      method: 'POST',
      body: JSON.stringify({ workspaceId: workspaceId || undefined }),
    });
  }

  decideProactiveProposal(
    proposalId: string,
    action: 'approve' | 'dismiss'
  ): Promise<{
    ok: boolean;
    proposal?: {
      id: string;
      workspaceId: string;
      status: string;
      launchedRunId?: string;
    };
    runId?: string;
  }> {
    return fetchJson(`/api/v1/proactive/proposals/${enc(proposalId)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
  }

  saveCustomAgent(
    spec: CustomAgentSpec
  ): Promise<{ ok: boolean; agent: CustomAgentSpec; discovery: AgentDiscoveryResponse }> {
    return fetchJson('/api/v1/agents/custom', {
      method: 'POST',
      body: JSON.stringify(spec),
    });
  }

  probeCustomAgentApi(body: {
    agentId?: string;
    apiBaseUrl?: string;
    apiKey?: string;
    model?: string;
    mode: 'models' | 'test';
  }): Promise<{
    ok: boolean;
    models?: string[];
    model?: string;
    reply?: string;
    latencyMs?: number;
    error?: string;
  }> {
    return fetchJson('/api/v1/agents/probe-api', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  deleteCustomAgent(
    id: string
  ): Promise<{ ok: boolean; id: string; discovery: AgentDiscoveryResponse }> {
    return fetchJson(`/api/v1/agents/custom/${enc(id)}`, {
      method: 'DELETE',
    });
  }

  clearCustomAgents(
    keepIds: string[] = []
  ): Promise<{ ok: boolean; removedCount: number; remainingCount: number; discovery: AgentDiscoveryResponse }> {
    const qs = keepIds.length > 0 ? `?keep=${enc(keepIds.join(','))}` : '';
    return fetchJson(`/api/v1/agents/custom${qs}`, {
      method: 'DELETE',
    });
  }

  getWorkHubOverview(): Promise<WorkHubOverviewResponse> {
    return fetchJson('/api/v1/workhub/overview', { method: 'GET' });
  }

  createDailyTodo(body: CreateDailyTodoRequest): Promise<{ ok: boolean; todo: DailyTodoItem }> {
    return fetchJson('/api/v1/workhub/todos', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  updateDailyTodo(
    id: string,
    body: UpdateDailyTodoRequest
  ): Promise<{ ok: boolean; todo: DailyTodoItem }> {
    return fetchJson(`/api/v1/workhub/todos/${enc(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  }

  deleteDailyTodo(id: string): Promise<{ ok: boolean; id: string }> {
    return fetchJson(`/api/v1/workhub/todos/${enc(id)}`, {
      method: 'DELETE',
    });
  }

  syncDailyWorkNote(workspaceId?: string): Promise<SyncDailyNoteResponse> {
    return fetchJson('/api/v1/workhub/sync-note', {
      method: 'POST',
      body: JSON.stringify({ workspaceId }),
    });
  }

  listSnapshots(workspaceId: string): Promise<SnapshotListResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/snapshots`, { method: 'GET' });
  }

  rollbackSnapshot(workspaceId: string, snapshotId: string): Promise<RollbackSnapshotResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/snapshots/${enc(snapshotId)}/rollback`,
      {
        method: 'POST',
        body: '{}',
      }
    );
  }

  // Catalog, Files, Memory Compiler, Radar, External History, Hybrid Search, Diagnostics, Models, Voice, Export
  getCatalog(): Promise<CatalogResponse> {
    return fetchJson('/api/v1/catalog', { method: 'GET' });
  }

  listFiles(
    workspaceId: string
  ): Promise<{ workspaceId: string; files: WorkspaceFileEntry[]; folders?: string[]; blockedCount: number }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/files`, { method: 'GET' });
  }

  createFolder(
    workspaceId: string,
    relPath: string
  ): Promise<{ ok: boolean; workspaceId?: string; path: string }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/files/mkdir`, {
      method: 'POST',
      body: JSON.stringify({ path: relPath }),
    });
  }

  readNoteFile(
    workspaceId: string,
    relPath: string
  ): Promise<{
    workspaceId: string;
    path: string;
    content: string;
    pinned: boolean;
    mtimeMs: number;
    size: number;
    oneHopLinks: WorkspaceFile[];
  }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/files/read?path=${enc(relPath)}`, {
      method: 'GET',
    });
  }

  writeNoteFile(
    workspaceId: string,
    relPath: string,
    content: string,
    label?: string
  ): Promise<{ ok: boolean; path: string; snapshotId?: string }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/files/write`, {
      method: 'PUT',
      body: JSON.stringify({ path: relPath, content, label }),
    });
  }

  pinNoteFile(
    workspaceId: string,
    relPath: string,
    pinned: boolean
  ): Promise<{ ok: boolean; path: string; pinned: boolean }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/files/pin`, {
      method: 'POST',
      body: JSON.stringify({ path: relPath, pinned }),
    });
  }

  getMemoryStatus(workspaceId: string): Promise<MemoryCompilerStatusResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/memory/status`, { method: 'GET' });
  }

  compileMemory(
    workspaceId: string,
    targets?: Partial<MemoryTargetsConfig>
  ): Promise<{ ok: boolean; result: unknown }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/memory/compile`, {
      method: 'POST',
      body: JSON.stringify({ targets }),
    });
  }

  getRadar(workspaceId: string, limit = 15): Promise<{ workspaceId: string; activities: LiveActivityItem[] }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/radar?limit=${limit}`, { method: 'GET' });
  }

  getExternalHistory(
    workspaceId: string,
    filter: 'current' | 'ide' | 'cli' | 'all' = 'current',
    query = ''
  ): Promise<{
    workspaceId: string;
    isolated: boolean;
    readerUsed: string;
    error: string | null;
    sessions: AntigravitySession[];
  }> {
    const qs = new URLSearchParams({ filter, q: query }).toString();
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/history/external?${qs}`, { method: 'GET' });
  }

  searchNotes(
    workspaceId: string,
    query: string,
    topK = 8
  ): Promise<{ workspaceId: string; query: string; hits: SearchHit[]; indexedCount: number }> {
    const qs = new URLSearchParams({ q: query, topK: String(topK) }).toString();
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/search?${qs}`, { method: 'GET' });
  }

  rebuildSearchIndex(
    workspaceId: string
  ): Promise<{ ok: boolean; total: number; indexed: number; durationMs: number }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/search/rebuild`, {
      method: 'POST',
      body: '{}',
    });
  }

  getDiagnostics(workspaceId: string): Promise<{
    workspaceId: string;
    items: DiagnosticItem[];
    license: LicenseCheckResult;
    mcpServerPath: string;
  }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/diagnostics`, { method: 'GET' });
  }

  discoverModels(
    workspaceId: string,
    apiBaseUrl: string,
    apiKey: string
  ): Promise<{ models: string[]; error?: string }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/models/discover`, {
      method: 'POST',
      body: JSON.stringify({ apiBaseUrl, apiKey }),
    });
  }

  transcribeVoice(
    workspaceId: string,
    audioBase64: string
  ): Promise<{ ok: boolean; text: string; provider: string }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/voice/transcribe`, {
      method: 'POST',
      body: JSON.stringify({ audioBase64 }),
    });
  }

  optimizePrompt(
    workspaceId: string,
    prompt: string,
    engineMode?: string,
    activeFile?: string
  ): Promise<{ ok: boolean; optimized: string; provider: string; durationMs: number }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/prompt/optimize`, {
      method: 'POST',
      body: JSON.stringify({ prompt, engineMode, activeFile }),
    });
  }

  exportSessionToMarkdown(
    workspaceId: string,
    sessionId: string
  ): Promise<{ ok: boolean; path: string; snapshotId?: string }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/sessions/${enc(sessionId)}/export`, {
      method: 'POST',
      body: '{}',
    });
  }

  compactSession(
    workspaceId: string,
    sessionId: string,
    focus?: string,
    keepLast = 2
  ): Promise<CompactSessionResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/sessions/${enc(sessionId)}/compact`, {
      method: 'POST',
      body: JSON.stringify({ focus: focus || '', keepLast }),
    });
  }

  listSkills(
    workspaceId: string,
    params?: {
      q?: string;
      source?: string;
      category?: string;
      limit?: number;
      offset?: number;
      refresh?: boolean;
      includePrompt?: boolean;
    }
  ): Promise<SkillsPageResponse> {
    const qs = new URLSearchParams();
    if (params?.q) qs.set('q', params.q);
    if (params?.source) qs.set('source', params.source);
    if (params?.category) qs.set('category', params.category);
    if (typeof params?.limit === 'number') qs.set('limit', String(params.limit));
    if (typeof params?.offset === 'number') qs.set('offset', String(params.offset));
    if (params?.refresh) qs.set('refresh', '1');
    if (params?.includePrompt === false) qs.set('includePrompt', '0');
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/skills${suffix}`, { method: 'GET' });
  }

  listFleetTemplates(): Promise<{ templates: FleetMissionTemplate[] }> {
    return fetchJson('/api/v1/fleet/templates', { method: 'GET' });
  }

  saveFleetTemplate(
    body: Partial<FleetMissionTemplate> & { name: string; objective: string }
  ): Promise<{ ok: boolean; template: FleetMissionTemplate; templates: FleetMissionTemplate[] }> {
    return fetchJson('/api/v1/fleet/templates', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  deleteFleetTemplate(
    templateId: string
  ): Promise<{ ok: boolean; deleted: boolean; templates: FleetMissionTemplate[] }> {
    return fetchJson(`/api/v1/fleet/templates/${enc(templateId)}`, {
      method: 'DELETE',
    });
  }

  updateFleetWorkerSkills(
    workspaceId: string,
    runId: string,
    workerId: string,
    equippedSkills: string[]
  ): Promise<FleetWorkerActionResponse> {
    return fetchJson(
      `/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}/workers/${enc(workerId)}/skills`,
      {
        method: 'PATCH',
        body: JSON.stringify({ equippedSkills }),
      }
    );
  }

  renameFleetRun(
    workspaceId: string,
    runId: string,
    title: string
  ): Promise<{ workspaceId: string; run: FleetRun }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/fleet/runs/${enc(runId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    });
  }

  listExternalAgentHistory(params?: {
    agent?: string;
    project?: string;
    q?: string;
    limit?: number;
    refresh?: boolean;
  }): Promise<ExternalAgentHistoryResponse> {
    const sp = new URLSearchParams();
    if (params?.agent && params.agent !== 'all') sp.set('agent', params.agent);
    if (params?.project && params.project !== 'all') sp.set('project', params.project);
    if (params?.q && params.q.trim()) sp.set('q', params.q.trim());
    if (typeof params?.limit === 'number') sp.set('limit', String(params.limit));
    if (params?.refresh) sp.set('refresh', '1');
    const qs = sp.toString();
    return fetchJson(`/api/v1/agents/history${qs ? `?${qs}` : ''}`, { method: 'GET' });
  }

  getExternalAgentSessionDigest(id: string): Promise<ExternalAgentSessionDigest> {
    return fetchJson('/api/v1/agents/history/digest', {
      method: 'POST',
      body: JSON.stringify({ id }),
    });
  }

  createSkill(
    workspaceId: string,
    body: { name: string; description?: string; argumentHint?: string; prompt?: string }
  ): Promise<{ ok: boolean; path: string; cmd: string; snapshotId?: string; skill: DiscoveredSkillItem }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/skills`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  getPrivacyVaultStatus(): Promise<PrivacyVaultStatus> {
    return fetchJson('/api/v1/privacy-vault/status', { method: 'GET' });
  }

  setupPrivacyVault(body: PrivacyVaultSetupRequest): Promise<PrivacyVaultStatus> {
    return fetchJson('/api/v1/privacy-vault/setup', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  lockPrivacyVault(): Promise<PrivacyVaultStatus> {
    return fetchJson('/api/v1/privacy-vault/lock', {
      method: 'POST',
      body: '{}',
    });
  }

  unlockPrivacyVault(
    body: PrivacyVaultUnlockRequest
  ): Promise<{ ok: boolean; privacyVault: PrivacyVaultStatus; workspaces: WorkspaceRecord[] }> {
    return fetchJson('/api/v1/privacy-vault/unlock', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /* ---------- VeloVault ---------- */

  async getVaultStatus(): Promise<VaultStatusResponse> {
    const res = await fetchJson<VaultStatusResponse | { vault?: VaultStatusResponse }>(
      '/api/v1/vault/status',
      { method: 'GET' }
    );
    if (res && typeof res === 'object' && 'vault' in res && res.vault) {
      return res.vault;
    }
    return res as VaultStatusResponse;
  }

  initVault(password: string): Promise<{ ok: boolean; vault: VaultStatusResponse }> {
    return fetchJson('/api/v1/vault/init', {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
  }

  unlockVault(password: string): Promise<{ ok: boolean; vault: VaultStatusResponse }> {
    return fetchJson('/api/v1/vault/unlock', {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
  }

  lockVault(): Promise<{ ok: boolean; vault: VaultStatusResponse }> {
    return fetchJson('/api/v1/vault/lock', { method: 'POST', body: '{}' });
  }

  listVaultEntries(query = ''): Promise<{ entries: VaultEntryMeta[] }> {
    const q = query.trim();
    return fetchJson(`/api/v1/vault/entries${q ? `?q=${encodeURIComponent(q)}` : ''}`, {
      method: 'GET',
    });
  }

  createVaultEntry(body: VaultEntryUpsertRequest): Promise<{ ok: boolean; entry: VaultEntryMeta }> {
    return fetchJson('/api/v1/vault/entries', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  updateVaultEntry(entryId: string, body: VaultEntryUpsertRequest): Promise<{ ok: boolean; entry: VaultEntryMeta }> {
    return fetchJson(`/api/v1/vault/entries/${enc(entryId)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
  }

  deleteVaultEntry(entryId: string): Promise<{ ok: boolean; entryId: string }> {
    return fetchJson(`/api/v1/vault/entries/${enc(entryId)}`, { method: 'DELETE' });
  }

  revealVaultEntry(entryId: string): Promise<VaultEntryRevealResponse> {
    return fetchJson(`/api/v1/vault/entries/${enc(entryId)}/reveal`, { method: 'GET' });
  }

  getVaultTotp(entryId: string): Promise<VaultTotpResponse> {
    return fetchJson(`/api/v1/vault/entries/${enc(entryId)}/totp`, { method: 'GET' });
  }

  importVaultBitwarden(exportJson: string): Promise<{ ok: boolean; imported: number; skipped: number; vault: VaultStatusResponse }> {
    return fetchJson('/api/v1/vault/import/bitwarden', {
      method: 'POST',
      body: JSON.stringify({ exportJson }),
    });
  }

  getVaultFaviconUrl(domain: string): string {
    return `/api/v1/vault/favicon?domain=${encodeURIComponent(domain)}`;
  }

  getVaultHealth(): Promise<VaultHealthReportResponse> {
    return fetchJson('/api/v1/vault/health', { method: 'GET' });
  }

  getVaultAudit(limit = 100): Promise<{ events: VaultAuditEvent[] }> {
    return fetchJson(`/api/v1/vault/audit?limit=${encodeURIComponent(String(limit))}`, {
      method: 'GET',
    });
  }

  exportVault(body: VaultExportRequest): Promise<VaultExportResponse> {
    return fetchJson('/api/v1/vault/export', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  restoreVaultEncryptedBackup(body: VaultEncryptedRestoreRequest): Promise<VaultEncryptedRestoreResponse> {
    return fetchJson('/api/v1/vault/restore/encrypted', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  updateVaultSettings(autoLockMinutes: number): Promise<{ ok: boolean; vault: VaultStatusResponse }> {
    return fetchJson('/api/v1/vault/settings', {
      method: 'POST',
      body: JSON.stringify({ autoLockMinutes }),
    });
  }

  listVaultPendingApprovals(): Promise<VaultPendingApprovalsResponse> {
    return fetchJson('/api/v1/vault/autofill/pending', { method: 'GET' });
  }

  approveVaultAutofill(
    requestId: string,
    decision: 'allow' | 'deny'
  ): Promise<VaultAutofillResponse> {
    return fetchJson('/api/v1/vault/autofill/approve', {
      method: 'POST',
      body: JSON.stringify({ requestId, decision }),
    });
  }

  verifyVaultApiKey(
    entryId: string,
    deepTest = false
  ): Promise<VaultVerifyApiKeyResponse> {
    return fetchJson(`/api/v1/vault/entries/${enc(entryId)}/verify-key`, {
      method: 'POST',
      body: JSON.stringify({ deepTest }),
    });
  }

  verifyAllVaultApiKeys(
    opts?: { entryIds?: string[]; deepTest?: boolean }
  ): Promise<VaultVerifyAllApiKeysResponse> {
    return fetchJson('/api/v1/vault/verify-keys', {
      method: 'POST',
      body: JSON.stringify(opts || {}),
    });
  }

  syncVaultFromGateway(): Promise<VaultSyncFromGatewayResponse> {
    return fetchJson('/api/v1/vault/sync-from-gateway', {
      method: 'POST',
      body: '{}',
    });
  }

  pushVaultKeyToGateway(entryId: string): Promise<VaultPushToGatewayResponse> {
    return fetchJson(`/api/v1/vault/entries/${enc(entryId)}/push-to-gateway`, {
      method: 'POST',
      body: '{}',
    });
  }

  setWorkspacePrivacy(
    workspaceId: string,
    isPrivate: boolean
  ): Promise<{ ok: boolean; workspace: WorkspaceRecord; privacyVault: PrivacyVaultStatus }> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/privacy`, {
      method: 'POST',
      body: JSON.stringify({ isPrivate }),
    });
  }

  recommendSkillsHub(
    workspaceId: string,
    body: SkillsHubRecommendRequest
  ): Promise<SkillsHubRecommendResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/skills/hub/recommend`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  installSkillFromHub(
    workspaceId: string,
    body: SkillsHubInstallRequest
  ): Promise<SkillsHubInstallResponse> {
    return fetchJson(`/api/v1/workspaces/${enc(workspaceId)}/skills/hub/install`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  /* ---------- Local Model Gateway & CLI Config Sync ---------- */

  getModelGatewayHealth(): Promise<GatewayHealthResponse> {
    return fetchJson('/api/v1/gateway/health', { method: 'GET' });
  }

  getModelGatewayPools(): Promise<GatewayPoolsGetResponse> {
    return fetchJson('/api/v1/gateway/pools', { method: 'GET' });
  }

  saveModelGatewayPools(pools: GatewayPoolConfig[]): Promise<GatewayPoolsPutResponse> {
    return fetchJson('/api/v1/gateway/pools', {
      method: 'PUT',
      body: JSON.stringify({ pools }),
    });
  }

  syncModelGatewayFromAgents(): Promise<GatewaySyncFromAgentsResponse> {
    return fetchJson('/api/v1/gateway/sync-from-agents', { method: 'POST', body: '{}' });
  }

  scanLocalWork(refresh = false): Promise<WorkScanReport> {
    return fetchJson(`/api/v1/work/scan${refresh ? '?refresh=1' : ''}`, { method: 'GET' });
  }

  adoptLocalWork(body: WorkAdoptRequest): Promise<WorkAdoptResponse> {
    return fetchJson('/api/v1/work/adopt', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  deleteWorkGroup(groupId: string): Promise<{ ok: boolean; groups: WorkScanReport['groups'] }> {
    return fetchJson(`/api/v1/work/groups/${encodeURIComponent(groupId)}`, { method: 'DELETE' });
  }

  getModelGatewayStats(): Promise<GatewayStatsResponse> {
    return fetchJson('/api/v1/gateway/stats', { method: 'GET' });
  }

  probeModelGatewayChannel(body: GatewayProbeRequest): Promise<GatewayProbeResponse> {
    return fetchJson('/api/v1/gateway/probe', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  listCliSyncTargets(): Promise<CliSyncListResponse> {
    return fetchJson('/api/v1/gateway/cli-sync', { method: 'GET' });
  }

  previewCliSync(body: CliSyncPreviewRequest): Promise<CliSyncPreviewResponse> {
    return fetchJson('/api/v1/gateway/cli-sync/preview', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  applyCliSync(body: CliSyncApplyRequest): Promise<CliSyncApplyResponse> {
    return fetchJson('/api/v1/gateway/cli-sync/apply', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  restoreCliSync(body: CliSyncRestoreRequest): Promise<CliSyncRestoreResponse> {
    return fetchJson('/api/v1/gateway/cli-sync/restore', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  getRemoteStatus(host?: string): Promise<{ ok: boolean; remote: RemoteStatusResponse }> {
    const qs = host ? `?host=${encodeURIComponent(host)}` : '';
    return fetchJson(`/api/v1/remote/status${qs}`, { method: 'GET' });
  }

  startRemoteBridge(host?: string): Promise<{ ok: boolean; remote: RemoteStatusResponse }> {
    return fetchJson('/api/v1/remote/start', {
      method: 'POST',
      body: JSON.stringify(host ? { host } : {}),
    });
  }

  stopRemoteBridge(): Promise<{ ok: boolean; remote: RemoteStatusResponse }> {
    return fetchJson('/api/v1/remote/stop', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  rotateRemoteToken(host?: string): Promise<{ ok: boolean; remote: RemoteStatusResponse }> {
    return fetchJson('/api/v1/remote/rotate-token', {
      method: 'POST',
      body: JSON.stringify(host ? { host } : {}),
    });
  }
}

export type WsEventHandler = (event: DaemonWsEvent) => void;
export type WsStatusHandler = (connected: boolean) => void;

export class DaemonEventSocket {
  private ws: WebSocket | null = null;
  private readonly api: AgentApiClient;
  private readonly eventListeners = new Set<WsEventHandler>();
  private readonly statusListeners = new Set<WsStatusHandler>();
  private subscribedWorkspaceId = '';
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private reconnectAttempt = 0;
  private stopped = false;

  constructor(api: AgentApiClient) {
    this.api = api;
  }

  onEvent(handler: WsEventHandler): () => void {
    this.eventListeners.add(handler);
    return () => this.eventListeners.delete(handler);
  }

  onStatusChange(handler: WsStatusHandler): () => void {
    this.statusListeners.add(handler);
    return () => this.statusListeners.delete(handler);
  }

  setWorkspace(workspaceId: string): void {
    this.subscribedWorkspaceId = workspaceId;
    if (this.ws && this.ws.readyState === WebSocket.OPEN && workspaceId) {
      this.send({ type: 'subscribe', workspaceId });
    }
  }

  connectWithBootstrap(boot: BootstrapResponse): void {
    this.stopped = false;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close error
      }
      this.ws = null;
    }

    if (!boot.daemonConnected || !boot.wsUrl || !boot.wsTicket) {
      this.notifyStatus(false);
      this.scheduleReconnect();
      return;
    }

    const params = new URLSearchParams({ ticket: boot.wsTicket });
    if (this.subscribedWorkspaceId) {
      params.set('workspaceId', this.subscribedWorkspaceId);
    }
    const targetUrl = `${boot.wsUrl}?${params.toString()}`;

    try {
      const ws = new WebSocket(targetUrl);
      this.ws = ws;

      ws.addEventListener('open', () => {
        this.reconnectAttempt = 0;
        this.notifyStatus(true);
        if (this.subscribedWorkspaceId) {
          this.send({ type: 'subscribe', workspaceId: this.subscribedWorkspaceId });
        }
        this.startPing();
      });

      ws.addEventListener('message', (ev) => {
        if (typeof ev.data !== 'string') return;
        try {
          const parsed = JSON.parse(ev.data) as DaemonWsEvent;
          if (parsed && typeof parsed.type === 'string') {
            for (const listener of this.eventListeners) {
              listener(parsed);
            }
          }
        } catch {
          // Ignore malformed frame
        }
      });

      ws.addEventListener('close', () => {
        this.clearPing();
        this.notifyStatus(false);
        if (!this.stopped) {
          this.scheduleReconnect();
        }
      });

      ws.addEventListener('error', () => {
        this.notifyStatus(false);
      });
    } catch {
      this.notifyStatus(false);
      this.scheduleReconnect();
    }
  }

  send(msg: ClientWsMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }
    this.notifyStatus(false);
  }

  private notifyStatus(connected: boolean): void {
    for (const listener of this.statusListeners) {
      listener(connected);
    }
  }

  private startPing(): void {
    this.clearPing();
    this.pingTimer = window.setInterval(() => {
      this.send({ type: 'ping' });
    }, 25000);
  }

  private clearPing(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearPing();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    const delayMs = Math.min(15000, 1200 * Math.pow(1.6, this.reconnectAttempt));
    this.reconnectAttempt++;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      void this.api
        .getBootstrap()
        .then((boot) => {
          if (!this.stopped) {
            this.connectWithBootstrap(boot);
          }
        })
        .catch(() => {
          if (!this.stopped) {
            this.scheduleReconnect();
          }
        });
    }, delayMs);
  }
}
