import crypto from 'node:crypto';
import {
  EngineAbortedError,
  GoalOrchestrator,
  PlanOrchestrator,
  SwarmOrchestrator,
  collectNoteContext,
  collectWorktreeEdits,
  createWorkerWorktree,
  dispatchAnyAgent,
  dispatchEngine,
  isGitRepoWithHead,
  listAllBots,
  removeWorkerWorktree,
  resolveBotExecutionPlan,
  resolveBotProfile,
  resolveGitRepoRoot,
  routePromptToBot,
  type ActiveRunSummary,
  type ApprovePlanResponse,
  type CancelRunResponse,
  type ChatFleetLaunchMeta,
  type ChatMessage,
  type ChatRunMode,
  type ChatRunRequest,
  type ChatRunResponse,
  type CreateFleetRunRequest,
  type DaemonWsEvent,
  type DiscoveredAgentInfo,
  type EngineCallbacks,
  type EngineExecution,
  type EngineMode,
  type EngineRunRequest,
  type EngineRunResult,
  type FleetRun,
  type GoalCheckCriterion,
  type GoalRunState,
  type NotifierAdapter,
  type PlanApprovalDecision,
  type PlanProposal,
  type ProposalLineComment,
  type ReviseProposalRequest,
  type ReviseProposalResponse,
  type RunStatusValue,
  type SwarmEngineMode,
  type SwarmRunState,
  type SwarmStrategy,
  type SwarmSubtaskSpec,
  type SynapseBotProfile,
  type VaultArchivedSession,
  type WorkerWorktreeHandle,
} from '@synapse/agent-core';
import { DaemonHttpError, type WorkspaceRuntime } from './workspace-registry';

export type EngineExecutorFn = (
  mode: Exclude<EngineMode, 'fbp'>,
  req: EngineRunRequest,
  callbacks?: EngineCallbacks
) => EngineExecution;

export interface RunManagerOptions {
  broadcast: (event: DaemonWsEvent) => void;
  notifier?: NotifierAdapter;
  engineExecutor?: EngineExecutorFn;
  getDiscoveredAgents?: () => DiscoveredAgentInfo[];
  createFleetRun?: (runtime: WorkspaceRuntime, req: CreateFleetRunRequest) => Promise<FleetRun>;
  vault?: {
    exists: boolean;
    isUnlocked: boolean;
    listEntries: () => Array<{ title: string; domains: string[]; category: string; agentAccess?: string }>;
  };
}

export interface ExtractedFileEdit {
  path: string;
  content: string;
  reason?: string;
}

interface ActiveRunEntry {
  runId: string;
  workspaceId: string;
  sessionId: string;
  mode: ChatRunMode;
  status: RunStatusValue;
  botId: string;
  bot: SynapseBotProfile;
  engineMode: Exclude<EngineMode, 'fbp'>;
  agentId?: string;
  modelOverride?: string;
  writeProposalMode: boolean;
  startedAtMs: number;
  startedAt: string;
  updatedAt: string;
  abortController: AbortController;
  abortHandles: Set<() => void>;
  settled: boolean;
  partialReply: string;
  partialThinking: string;
  planOrchestrator?: PlanOrchestrator;
  planProposal?: PlanProposal;
  planContextBlock?: string;
  swarmState?: SwarmRunState;
  goalState?: GoalRunState;
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function tryParseJsonCandidate(rawText: string): unknown {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return null;

  const fenceMatch = trimmed.match(/```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
  if (
    (candidate.startsWith('{') && candidate.endsWith('}')) ||
    (candidate.startsWith('[') && candidate.endsWith(']'))
  ) {
    try {
      return JSON.parse(candidate);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Parse structured file edits from an engine reply (JSON `edits`/`writes`/`files` array,
 * fenced ```file:<path> blocks, or fallback to plan affectedFiles).
 */
export function extractFileEditsFromReply(
  replyText: string,
  planProposal?: PlanProposal
): { edits: ExtractedFileEdit[]; summary?: string; ok?: boolean; error?: string } {
  const edits: ExtractedFileEdit[] = [];
  const parsed = tryParseJsonCandidate(replyText);
  let summary: string | undefined;
  let ok: boolean | undefined;
  let error: string | undefined;

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.planSummary === 'string') summary = obj.planSummary;
    else if (typeof obj.summary === 'string') summary = obj.summary;
    if (typeof obj.ok === 'boolean') ok = obj.ok;
    if (typeof obj.error === 'string') error = obj.error;

    const rawList = Array.isArray(obj.edits)
      ? obj.edits
      : Array.isArray(obj.writes)
      ? obj.writes
      : Array.isArray(obj.files)
      ? obj.files
      : [];

    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const target = String(rec.path || rec.targetPath || '').trim();
      const content =
        typeof rec.content === 'string'
          ? rec.content
          : typeof rec.proposedContent === 'string'
          ? rec.proposedContent
          : null;
      if (target && content !== null) {
        edits.push({
          path: target,
          content,
          reason: typeof rec.reason === 'string' ? rec.reason : undefined,
        });
      }
    }
  }

  // Also parse ```file:path/to/note.md ... ``` blocks
  if (edits.length === 0) {
    const fileFenceRe = /```file:([^\r\n`]+)\r?\n([\s\S]*?)\r?\n```/gi;
    let m: RegExpExecArray | null;
    while ((m = fileFenceRe.exec(replyText)) !== null) {
      const target = m[1].trim();
      const content = m[2];
      if (target) {
        edits.push({ path: target, content });
      }
    }
  }

  // Fallback for approved plans whose reply is plain Markdown targeting a single mutable file
  if (edits.length === 0 && planProposal) {
    const mutableTarget =
      planProposal.steps
        .filter((s) => s.operation === 'create' || s.operation === 'modify')
        .flatMap((s) => s.targetFiles)[0] || planProposal.affectedFiles[0];
    if (mutableTarget && replyText.trim()) {
      edits.push({
        path: mutableTarget,
        content: replyText.trim(),
        reason: planProposal.goal,
      });
    }
  }

  return { edits, summary, ok, error };
}

const VALID_SWARM_ENGINES: ReadonlySet<SwarmEngineMode> = new Set([
  'agy',
  'claude',
  'codex',
  'api',
]);

const SWARM_ENGINE_LABELS: Record<SwarmEngineMode, string> = {
  agy: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
  api: 'API Model',
};

function sanitizeSwarmEngineMode(raw: unknown): SwarmEngineMode | undefined {
  const val = String(raw || '').trim().toLowerCase() as SwarmEngineMode;
  return VALID_SWARM_ENGINES.has(val) ? val : undefined;
}

function sanitizeSubtaskDependencies(specs: SwarmSubtaskSpec[]): SwarmSubtaskSpec[] {
  const validIds = new Set(specs.map((s) => s.workerId));
  // Strip unknown/self refs first
  const cleaned = specs.map((s) => {
    const deps = Array.from(
      new Set((s.dependsOn || []).filter((d) => d && d !== s.workerId && validIds.has(d)))
    );
    return {
      ...s,
      dependsOn: deps.length > 0 ? deps : undefined,
    };
  });

  // Break any accidental cycles emitted by an LLM decomposer (drop back-edge gracefully)
  const byId = new Map(cleaned.map((s) => [s.workerId, s]));
  const color = new Map<string, number>();
  const dfs = (id: string) => {
    color.set(id, 1);
    const node = byId.get(id);
    if (node && node.dependsOn) {
      const kept: string[] = [];
      for (const dep of node.dependsOn) {
        const st = color.get(dep) || 0;
        if (st === 1) {
          // Back-edge creates a cycle; drop it so swarm still converges
          continue;
        }
        kept.push(dep);
        if (st === 0) dfs(dep);
      }
      node.dependsOn = kept.length > 0 ? kept : undefined;
    }
    color.set(id, 2);
  };
  for (const s of cleaned) {
    if ((color.get(s.workerId) || 0) === 0) dfs(s.workerId);
  }
  return cleaned;
}

function parseSwarmSubtasks(rawReply: string, prompt: string): SwarmSubtaskSpec[] {
  const parsed = tryParseJsonCandidate(rawReply);
  const rawArr = Array.isArray(parsed)
    ? parsed
    : parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as Record<string, unknown>).subtasks)
    ? ((parsed as Record<string, unknown>).subtasks as unknown[])
    : [];

  const specs: SwarmSubtaskSpec[] = [];
  const usedIds = new Set<string>();
  for (let i = 0; i < rawArr.length; i += 1) {
    const item = rawArr[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    let workerId = String(rec.workerId || `worker_${i + 1}`).trim() || `worker_${i + 1}`;
    if (usedIds.has(workerId)) workerId = `${workerId}_${i + 1}`;
    usedIds.add(workerId);
    const role = String(rec.role || `Specialist ${i + 1}`).trim();
    const objective = String(rec.objective || prompt).trim();
    const readFiles = Array.isArray(rec.readFiles)
      ? rec.readFiles.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    const writeFiles = Array.isArray(rec.writeFiles)
      ? rec.writeFiles.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    const dependsOn = Array.isArray(rec.dependsOn)
      ? rec.dependsOn.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    const engineMode = sanitizeSwarmEngineMode(rec.engineMode);
    const botId = typeof rec.botId === 'string' && rec.botId.trim() ? rec.botId.trim() : undefined;
    specs.push({
      workerId,
      role,
      objective,
      readFiles,
      writeFiles,
      engineMode,
      botId,
      dependsOn: dependsOn.length > 0 ? dependsOn : undefined,
    });
  }

  if (specs.length > 0) return sanitizeSubtaskDependencies(specs);

  return [
    {
      workerId: 'worker_1',
      role: 'Context Analyst',
      objective: `Analyze workspace context and key requirements for: ${prompt}`,
      readFiles: [],
      writeFiles: [],
    },
    {
      workerId: 'worker_2',
      role: 'Solution Architect',
      objective: `Draft actionable recommendations and verification points for: ${prompt}`,
      readFiles: [],
      writeFiles: [],
      dependsOn: ['worker_1'],
    },
  ];
}

function extractRevisedContentFromReply(
  rawReply: string
): { content: string; summary?: string } {
  const parsed = tryParseJsonCandidate(rawReply);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.content === 'string' && obj.content.trim()) {
      return {
        content: obj.content,
        summary: typeof obj.summary === 'string' ? obj.summary.trim() : undefined,
      };
    }
    if (Array.isArray(obj.edits) && obj.edits.length > 0) {
      const first = obj.edits[0] as Record<string, unknown>;
      if (first && typeof first.content === 'string') {
        return {
          content: first.content,
          summary:
            typeof obj.summary === 'string'
              ? obj.summary.trim()
              : typeof first.reason === 'string'
              ? first.reason.trim()
              : undefined,
        };
      }
    }
  }

  const fenceMatch = rawReply.match(/```(?:[a-zA-Z0-9._:/-]+)?\r?\n([\s\S]*?)\r?\n```/);
  if (fenceMatch && fenceMatch[1].trim()) {
    return { content: fenceMatch[1] };
  }

  return { content: rawReply.trim() };
}

function resolveEffectiveEngineMode(
  requested: EngineMode | undefined,
  planMode: EngineMode,
  daemonBackend: Exclude<EngineMode, 'fbp'>
): Exclude<EngineMode, 'fbp'> {
  const raw = requested || planMode || 'agy';
  if (raw === 'fbp') return daemonBackend || 'agy';
  return raw;
}

/**
 * Coordinates direct, plan, swarm, and goal runs across isolated WorkspaceRuntimes,
 * streaming DaemonWsEvent frames and persisting session messages via VaultIsolationStore.
 */
function resolveEngineIdFromHint(
  raw: unknown,
  discovered: DiscoveredAgentInfo[]
): SwarmEngineMode | undefined {
  const text = String(raw || '').trim();
  if (!text) return undefined;
  const norm = text.toLowerCase().replace(/[\s_-]+/g, '');
  for (const agent of discovered) {
    if (agent.id.toLowerCase() === text.toLowerCase()) return agent.id as SwarmEngineMode;
  }
  for (const agent of discovered) {
    const nameNorm = agent.name.toLowerCase().replace(/[\s_-]+/g, '');
    const idNorm = agent.id.toLowerCase().replace(/[\s_-]+/g, '');
    const modelNorm = String(agent.defaultModel || '').toLowerCase().replace(/[\s_-]+/g, '');
    if (
      (nameNorm && (nameNorm === norm || nameNorm.includes(norm) || norm.includes(nameNorm))) ||
      (idNorm && (idNorm === norm || idNorm.includes(norm) || norm.includes(idNorm))) ||
      (modelNorm && modelNorm.length >= 4 && (modelNorm === norm || norm.includes(modelNorm)))
    ) {
      return agent.id as SwarmEngineMode;
    }
  }
  const ascii = text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '')
    .trim();
  return ascii ? (ascii as SwarmEngineMode) : undefined;
}

function parseFleetLaunchBlockFromReply(rawReply: string): {
  req: CreateFleetRunRequest | null;
  cleanedReply: string;
} {
  const re = /```fleet-launch\s*\r?\n([\s\S]*?)\r?\n```/i;
  const m = rawReply.match(re);
  if (!m) return { req: null, cleanedReply: rawReply };
  try {
    const parsed = JSON.parse(m[1].trim()) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') {
      return { req: null, cleanedReply: rawReply };
    }
    const objective = String(parsed.objective || '').trim();
    if (!objective) {
      return { req: null, cleanedReply: rawReply };
    }
    const strategy =
      parsed.strategy === 'role-squad' ||
      parsed.strategy === 'fanout' ||
      parsed.strategy === 'bots' ||
      parsed.strategy === 'coordinator'
        ? parsed.strategy
        : 'coordinator';
    const mission =
      parsed.mission && typeof parsed.mission === 'object'
        ? (parsed.mission as CreateFleetRunRequest['mission'])
        : parsed.verifierRequired || (Array.isArray(parsed.deliverables) && parsed.deliverables.length > 0)
          ? {
              verifierRequired:
                typeof parsed.verifierRequired === 'boolean' ? parsed.verifierRequired : undefined,
              deliverables: Array.isArray(parsed.deliverables)
                ? parsed.deliverables.map(String).filter(Boolean)
                : undefined,
            }
          : undefined;
    const req: CreateFleetRunRequest = {
      title: typeof parsed.title === 'string' ? parsed.title.trim() || undefined : undefined,
      objective,
      strategy,
      engines: Array.isArray(parsed.engines)
        ? parsed.engines.map(String).filter(Boolean)
        : undefined,
      lockedEngineMode:
        typeof parsed.lockedEngineMode === 'string' && parsed.lockedEngineMode.trim()
          ? parsed.lockedEngineMode.trim()
          : undefined,
      enableBrowserControl:
        typeof parsed.enableBrowserControl === 'boolean' ? parsed.enableBrowserControl : undefined,
      requireBlueprintConfirm:
        typeof parsed.requireBlueprintConfirm === 'boolean' ? parsed.requireBlueprintConfirm : undefined,
      workers: Array.isArray(parsed.workers)
        ? (parsed.workers as Array<Record<string, unknown>>)
            .filter((w) => w && typeof w.objective === 'string' && w.objective.trim())
            .map((w) => ({
              role: String(w.role || w.title || 'Specialist'),
              title: typeof w.title === 'string' ? w.title : undefined,
              roleKind:
                w.roleKind === 'research' ||
                w.roleKind === 'execute_ops' ||
                w.roleKind === 'implement' ||
                w.roleKind === 'verify'
                  ? w.roleKind
                  : undefined,
              objective: String(w.objective).trim(),
              engineMode: typeof w.engineMode === 'string' ? w.engineMode : undefined,
              dependsOn: Array.isArray(w.dependsOn) ? w.dependsOn.map(String) : undefined,
              scopeFolders: Array.isArray(w.scopeFolders) ? w.scopeFolders.map(String) : undefined,
              equippedSkills: Array.isArray(w.equippedSkills) ? w.equippedSkills.map(String) : undefined,
            }))
        : undefined,
      mission,
    };
    const cleanedReply = rawReply.replace(m[0], '').trim();
    return { req, cleanedReply };
  } catch {
    return { req: null, cleanedReply: rawReply };
  }
}

export class RunManager {
  private readonly broadcast: (event: DaemonWsEvent) => void;
  private readonly notifier?: NotifierAdapter;
  private readonly engineExecutor: EngineExecutorFn;
  private readonly customEngineExecutor: boolean;
  private readonly getDiscoveredAgents?: () => DiscoveredAgentInfo[];
  private readonly createFleetRunFn?: (
    runtime: WorkspaceRuntime,
    req: CreateFleetRunRequest
  ) => Promise<FleetRun>;
  private readonly vault?: RunManagerOptions['vault'];
  private readonly activeRuns = new Map<string, ActiveRunEntry>();
  private readonly launchedFleetByChatRunId = new Map<string, ChatFleetLaunchMeta>();

  constructor(options: RunManagerOptions) {
    this.broadcast = options.broadcast;
    this.notifier = options.notifier;
    this.vault = options.vault;
    this.customEngineExecutor = Boolean(options.engineExecutor);
    this.engineExecutor = options.engineExecutor || dispatchEngine;
    this.getDiscoveredAgents = options.getDiscoveredAgents;
    this.createFleetRunFn = options.createFleetRun;
  }

  listActiveRuns(workspaceId?: string): ActiveRunSummary[] {
    const out: ActiveRunSummary[] = [];
    for (const run of this.activeRuns.values()) {
      if (workspaceId && run.workspaceId !== workspaceId) continue;
      out.push(this.toRunSummary(run));
    }
    return out;
  }

  getActiveRun(workspaceId: string, runId: string): ActiveRunSummary | null {
    const run = this.activeRuns.get(runId);
    if (!run || run.workspaceId !== workspaceId) return null;
    return this.toRunSummary(run);
  }

  private toRunSummary(run: ActiveRunEntry): ActiveRunSummary {
    return {
      runId: run.runId,
      workspaceId: run.workspaceId,
      sessionId: run.sessionId,
      mode: run.mode,
      status: run.status,
      botId: run.botId,
      startedAt: run.startedAt,
      updatedAt: run.updatedAt,
      planProposal: run.planProposal,
      swarmState: run.swarmState,
      goalState: run.goalState,
    };
  }

  private emitStatus(run: ActiveRunEntry, status: RunStatusValue, detail?: string): void {
    run.status = status;
    run.updatedAt = new Date().toISOString();
    this.broadcast({
      type: 'run.status',
      workspaceId: run.workspaceId,
      timestamp: run.updatedAt,
      runId: run.runId,
      sessionId: run.sessionId,
      status,
      detail,
    });
  }

  private emitToolCall(
    run: ActiveRunEntry,
    tool: string,
    summary: string,
    targetPath?: string | null
  ): void {
    this.broadcast({
      type: 'run.tool_call',
      workspaceId: run.workspaceId,
      timestamp: new Date().toISOString(),
      runId: run.runId,
      sessionId: run.sessionId,
      tool,
      summary,
      targetPath: targetPath ?? null,
    });
  }

  /** Normalize engine names/aliases and enforce lockedEngineMode when launching a Fleet from Chat. */
  normalizeChatFleetRequest(req: CreateFleetRunRequest): CreateFleetRunRequest {
    const discovered = this.getDiscoveredAgents?.() || [];
    const locked = resolveEngineIdFromHint(req.lockedEngineMode, discovered);
    const engines = Array.isArray(req.engines)
      ? req.engines
          .map((e) => resolveEngineIdFromHint(e, discovered))
          .filter((e): e is SwarmEngineMode => Boolean(e))
      : undefined;
    const effEngines = locked ? [locked] : engines && engines.length > 0 ? engines : undefined;
    const workers = Array.isArray(req.workers)
      ? req.workers.map((w) => ({
          ...w,
          engineMode: locked || resolveEngineIdFromHint(w.engineMode, discovered) || w.engineMode,
        }))
      : undefined;
    return {
      ...req,
      lockedEngineMode: locked,
      engines: effEngines,
      workers,
    };
  }

  /** Build a clear human-readable engine + model label (e.g. "Local Qwen · qwen4") for chat bubble headers. */
  private resolveRunEngineDisplayTag(run: ActiveRunEntry, rawEngineTag?: string): string {
    const discovered = this.getDiscoveredAgents?.() || [];
    const lookupId = (run.agentId || run.engineMode || '').toLowerCase();
    const matchedAgent = lookupId
      ? discovered.find((a) => a.id.toLowerCase() === lookupId)
      : undefined;
    const agentLabel = matchedAgent?.name || run.agentId || run.engineMode;
    const modelLabel = (run.modelOverride || rawEngineTag || matchedAgent?.defaultModel || '').trim();
    if (agentLabel && modelLabel) {
      if (agentLabel.toLowerCase() === modelLabel.toLowerCase()) return agentLabel;
      if (modelLabel.toLowerCase().includes(agentLabel.toLowerCase())) return modelLabel;
      return `${agentLabel} · ${modelLabel}`;
    }
    return agentLabel || modelLabel || 'VeloSwarm';
  }

  /** Record a FleetRun created via native tool call during an in-flight direct Chat turn. */
  recordFleetLaunchForChatRun(chatRunId: string | undefined, run: FleetRun): ChatFleetLaunchMeta {
    const discovered = this.getDiscoveredAgents?.() || [];
    const lockedAgent = run.lockedEngineMode
      ? discovered.find((a) => a.id.toLowerCase() === run.lockedEngineMode?.toLowerCase())
      : undefined;
    const meta: ChatFleetLaunchMeta = {
      runId: run.id,
      title: run.title,
      strategy: run.strategy,
      workerCount: run.workers.length,
      lockedEngineMode: run.lockedEngineMode,
      lockedEngineLabel: lockedAgent?.name || run.lockedEngineMode,
      requireBlueprintConfirm: run.requireBlueprintConfirm,
    };
    if (chatRunId) {
      this.launchedFleetByChatRunId.set(chatRunId, meta);
    }
    return meta;
  }

  private async buildIsolatedContext(
    runtime: WorkspaceRuntime,
    prompt: string,
    bot: SynapseBotProfile,
    options: {
      includeActive: boolean;
      includeGraph: boolean;
      useAutoRag: boolean;
      scopeFolders: string[];
      systemInstructionPrefix: string;
    }
  ): Promise<string> {
    const editorCtx = runtime.editorContext;
    const extraFiles: string[] = [];
    if (editorCtx?.oneHopLinks && editorCtx.oneHopLinks.length > 0) {
      extraFiles.push(...editorCtx.oneHopLinks);
    }

    // Skip heavy Auto-RAG document retrieval on trivial greetings so replies stay fast & focused
    const compactPrompt = prompt.trim();
    const isTrivialGreeting =
      compactPrompt.length <= 8 &&
      !/[?？/\\.]/.test(compactPrompt) &&
      /^(你好|您好|hi|hello|hey|ok|好的|谢谢|在吗|测试|test)[!！。,.]*$/i.test(compactPrompt);
    const shouldAutoRag = options.useAutoRag && !isTrivialGreeting;

    const noteCtx = await collectNoteContext(runtime.workspace, runtime.privacy, {
      activeFile: editorCtx?.activeFilePath || null,
      includeActive: options.includeActive && Boolean(editorCtx?.activeFilePath),
      extraFiles,
      includeOneHopGraph: options.includeGraph,
      maxChars: runtime.settings.maxNoteContextChars || 14000,
      searchIndex: shouldAutoRag ? runtime.searchIndex : undefined,
      autoRagQuery: shouldAutoRag ? prompt : undefined,
      autoRagTopK: runtime.settings.autoRagTopK || 4,
      scopeFolders: options.scopeFolders,
    });

    const parts: string[] = [];
    if (options.systemInstructionPrefix) {
      parts.push(options.systemInstructionPrefix);
    }

    if (runtime.settings.injectPinnedMemoryInPrompt !== false) {
      const memBlock = await runtime.memoryCompiler.buildPromptMemoryContext();
      if (memBlock) parts.push(memBlock);
    }

    if (noteCtx.contextBlock) {
      parts.push(noteCtx.contextBlock);
    }

    if (editorCtx?.selectionText && editorCtx.selectionText.trim()) {
      const safeSelection = runtime.privacy.sanitizeText(editorCtx.selectionText.trim());
      parts.push(
        `### Active Editor Selection (${editorCtx.activeFilePath || 'editor'})\n\`\`\`\n${safeSelection}\n\`\`\``
      );
    }

    const vault = this.vault;
    if (vault?.exists) {
      const vaultLines = [
        '### 【凭据与密码安全硬红线 · 必须先查 VeloVault 密码保险箱】',
        '- 凡涉及网站登录、系统账号、密码、TOTP 验证码或 API Key，**第一步必须先调用 `vault_lookup`** 检索本地 VeloVault 密码保险箱，再通过 `browser_autofill_credential` 盲填或 `secret_refs` 注入。',
        '- **严禁翻找用户电脑磁盘（桌面/文档/~/浏览器缓存/.env/Bitwarden/钥匙串）搜寻账号密码**。',
      ];
      if (vault.isUnlocked) {
        const callable = vault
          .listEntries()
          .filter((e) => e.agentAccess !== 'deny')
          .slice(0, 12);
        if (callable.length > 0) {
          vaultLines.push(
            `- 当前 VeloVault 已解锁（元数据索引，无明文）：${callable
              .map((e) => `${e.title}(${e.domains[0] || e.category})`)
              .join('、')}`
          );
        }
      } else {
        vaultLines.push('- 当前 VeloVault 已锁定；若需要密码请直接提示用户在左侧「密码保险箱」解锁，严禁翻找本地文件。');
      }
      parts.push(vaultLines.join('\n'));
    }

    if (this.createFleetRunFn) {
      const runnableAgents = (this.getDiscoveredAgents?.() || [])
        .filter(
          (a) =>
            a.runnable &&
            a.liveHealth?.status !== 'needs-auth' &&
            a.liveHealth?.status !== 'unreachable'
        )
        .sort((a, b) => Number(Boolean(b.isCustom)) - Number(Boolean(a.isCustom)));
      const rosterLines =
        runnableAgents.length > 0
          ? runnableAgents
              .slice(0, 24)
              .map(
                (a) =>
                  `- engineId="${a.id}" | 名称="${a.name}"${a.defaultModel ? ` | 默认模型="${a.defaultModel}"` : ''} | 状态="${a.liveHealth?.status || 'ready'}"`
              )
              .join('\n')
          : '- engineId="claude", "codex", "deepseek", "qwen", "agy"';
      parts.push(
        [
          '### 【VeloSwarm 多 Agent 舰队直连调度能力（可直接在本对话创建真实舰队）】',
          '- 你正运行在 **VeloSwarm 多 Agent 协同平台**内，**不是**纯只读笔记助手。你可以直接在本对话发起真实的后端舰队编排（支持真实 HTTP/本地服务侦察、多子 Agent 并行/流水线协作、全队统一模型锁定）。**严禁声称「我无法访问 127.0.0.1 或无法创建子 Agent」**。',
          '- 当用户要求「编排舰队、派发子 Agent、组建项目组、接管全流程、侦察平台并多角色协同」时：',
          '  1. 若你支持工具调用，直接调用 `fleet_create_run` 工具立即在后台拉起真实舰队；',
          '  2. 若当前引擎未挂载函数调用工具，则在回复末尾输出一个标准 JSON 代码块（VeloSwarm 会自动解析并立即创建启动真实舰队）：',
          '```fleet-launch\n{\n  "title": "简短中文任务标题",\n  "objective": "完整保留用户原始目标、所有 URL 与约束",\n  "strategy": "coordinator",\n  "lockedEngineMode": "若用户指定全队统一用某模型则填对应 engineId，否则省略",\n  "engines": ["若锁定则填同一个 engineId"],\n  "enableBrowserControl": true\n}\n```',
          '- **全队模型锁定规则**：若用户强调所有主/子 Agent 必须统一使用某个本地或自定义模型（例如「全用本地 Qwen 模型」），必须在 `lockedEngineMode` 与 `engines` 中填入下方匹配的 `engineId`！',
          `- 当前本机可用引擎花名册：\n${rosterLines}`,
        ].join('\n')
      );
    }

    return parts.join('\n\n');
  }

  private runTrackedEngine(
    run: ActiveRunEntry,
    runtime: WorkspaceRuntime,
    req: EngineRunRequest,
    callbacks: EngineCallbacks = {},
    engineModeOverride?: Exclude<EngineMode, 'fbp'>
  ): Promise<EngineRunResult> {
    if (run.abortController.signal.aborted) {
      return Promise.reject(new EngineAbortedError(run.partialReply, run.partialThinking));
    }

    const effectiveEngine = engineModeOverride || run.engineMode;
    const extraEnvPatch: Record<string, string> = {};
    if (this.vault?.exists) {
      extraEnvPatch.VELOSWARM_ENABLE_VAULT_AUTOFILL = '1';
    }
    if (this.createFleetRunFn && run.mode === 'direct') {
      extraEnvPatch.VELOSWARM_ENABLE_FLEET_CONTROL = '1';
      extraEnvPatch.VELOSWARM_WORKSPACE_ID = runtime.id;
      extraEnvPatch.VELOSWARM_CHAT_RUN_ID = run.runId;
    }
    const enrichedReq: EngineRunRequest =
      Object.keys(extraEnvPatch).length > 0
        ? { ...req, extraEnv: { ...extraEnvPatch, ...(req.extraEnv || {}) } }
        : req;
    const useAnyAgent = !this.customEngineExecutor && !engineModeOverride && Boolean(run.agentId || run.modelOverride);
    const exec = useAnyAgent
      ? dispatchAnyAgent(
          run.agentId || effectiveEngine,
          enrichedReq,
          callbacks,
          this.getDiscoveredAgents?.() || [],
          run.modelOverride
        )
      : this.engineExecutor(effectiveEngine, enrichedReq, callbacks);
    const onAbort = () => {
      try {
        exec.abort();
      } catch {
        // Ignore abort failure
      }
    };
    run.abortHandles.add(onAbort);
    run.abortController.signal.addEventListener('abort', onAbort, { once: true });

    return exec.promise.finally(() => {
      run.abortHandles.delete(onAbort);
      run.abortController.signal.removeEventListener('abort', onAbort);
    });
  }

  private appendAssistantMessage(
    runtime: WorkspaceRuntime,
    sessionId: string,
    message: ChatMessage,
    engineSessionId?: string,
    engineSessionSource?: EngineMode
  ): VaultArchivedSession {
    const session = runtime.getSession(sessionId) || runtime.createSession({ localId: sessionId });
    const next: VaultArchivedSession = {
      ...session,
      sessionId: engineSessionId || session.sessionId,
      sessionSource: engineSessionSource || session.sessionSource,
      messages: [...session.messages, message],
      updatedAt: new Date().toISOString(),
    };
    return runtime.saveSession(next);
  }

  private finalizeCompleted(
    run: ActiveRunEntry,
    runtime: WorkspaceRuntime,
    message: ChatMessage,
    engineSessionId?: string,
    engineSessionSource?: EngineMode
  ): void {
    if (run.settled) return;
    run.settled = true;
    const durationMs = Math.max(0, Date.now() - run.startedAtMs);
    const persistedMsg: ChatMessage = {
      ...message,
      id: message.id || makeId('msg'),
      durationMs,
      time: message.time || new Date().toISOString(),
    };

    this.appendAssistantMessage(
      runtime,
      run.sessionId,
      persistedMsg,
      engineSessionId,
      engineSessionSource
    );

    this.emitStatus(run, 'completed', 'Run completed');
    this.broadcast({
      type: 'run.completed',
      workspaceId: run.workspaceId,
      timestamp: new Date().toISOString(),
      runId: run.runId,
      sessionId: run.sessionId,
      message: persistedMsg,
      durationMs,
    });

    if (this.notifier && runtime.settings.notifyOnComplete !== false) {
      this.notifier.notify({
        workspaceId: run.workspaceId,
        level: persistedMsg.isError ? 'error' : 'success',
        title: `${run.bot.name} (${run.mode})`,
        message: persistedMsg.text.slice(0, 140) || 'Task completed',
        desktop: runtime.settings.notifyDesktop === 'always',
        sound: runtime.settings.notifySound !== false,
      });
    }

    this.activeRuns.delete(run.runId);
  }

  private finalizeAborted(
    run: ActiveRunEntry,
    partialReply?: string,
    partialThinking?: string
  ): void {
    if (run.settled) return;
    run.settled = true;
    this.emitStatus(run, 'aborted', 'Run aborted');
    this.broadcast({
      type: 'run.aborted',
      workspaceId: run.workspaceId,
      timestamp: new Date().toISOString(),
      runId: run.runId,
      sessionId: run.sessionId,
      partialReply: partialReply ?? (run.partialReply || undefined),
      partialThinking: partialThinking ?? (run.partialThinking || undefined),
    });
    this.activeRuns.delete(run.runId);
  }

  private finalizeError(run: ActiveRunEntry, err: unknown): void {
    if (run.settled) return;
    if (err instanceof EngineAbortedError || run.abortController.signal.aborted) {
      this.finalizeAborted(
        run,
        err instanceof EngineAbortedError ? err.partialReply : run.partialReply,
        err instanceof EngineAbortedError ? err.partialThinking : run.partialThinking
      );
      return;
    }
    run.settled = true;
    const msg = err instanceof Error ? err.message : String(err);
    this.emitStatus(run, 'error', msg);
    this.broadcast({
      type: 'run.error',
      workspaceId: run.workspaceId,
      timestamp: new Date().toISOString(),
      runId: run.runId,
      sessionId: run.sessionId,
      error: msg,
    });
    this.activeRuns.delete(run.runId);
  }

  /**
   * Entry point for POST /v1/workspaces/:id/chat (and /chat/run).
   */
  async startChatRun(
    runtime: WorkspaceRuntime,
    req: ChatRunRequest
  ): Promise<ChatRunResponse> {
    const rawPrompt = String(req?.prompt || '').trim();
    if (!rawPrompt) {
      throw new DaemonHttpError(400, 'EMPTY_PROMPT', 'prompt is required.');
    }

    if (req.editorContext) {
      runtime.setEditorContext(req.editorContext);
    }

    const lang = runtime.getResolvedLang();
    const routed = req.botId
      ? {
          bot: resolveBotProfile(runtime.settings, req.botId, lang),
          cleanPrompt: rawPrompt,
          routedByAlias: false,
        }
      : routePromptToBot(runtime.settings, rawPrompt, runtime.settings.activeBotId, lang);

    const bot = routed.bot;
    const prompt = routed.cleanPrompt || rawPrompt;
    const mode: ChatRunMode = req.mode || 'direct';
    const execPlan = resolveBotExecutionPlan(
      runtime.settings,
      bot,
      {
        forceMode: req.engineMode,
        runMode: mode,
        botId: bot.id,
      },
      {},
      lang
    );
    const engineMode = resolveEffectiveEngineMode(
      req.engineMode,
      execPlan.effectiveMode,
      runtime.settings.daemonBackend
    );

    const session = req.sessionId
      ? runtime.getSession(req.sessionId) ||
        runtime.createSession({
          localId: req.sessionId,
          title: prompt.slice(0, 48),
          botId: bot.id,
          engineMode,
        })
      : runtime.createSession({
          title: prompt.slice(0, 48),
          botId: bot.id,
          engineMode,
        });

    const userMsg: ChatMessage = {
      id: (req.userMessageId || '').trim() || makeId('msg'),
      role: 'user',
      text: prompt,
      botId: bot.id,
      botName: bot.name,
      mode,
      time: new Date().toISOString(),
      selectionMeta: req.editorContext?.selectionMeta ?? runtime.editorContext?.selectionMeta ?? null,
      images: req.images,
    };

    const updatedTitle =
      session.messages.length === 0 && (!session.title || session.title === 'New Session')
        ? prompt.slice(0, 48)
        : session.title;
    const savedSession = runtime.saveSession({
      ...session,
      title: updatedTitle,
      botId: bot.id,
      engineMode,
      messages: [...session.messages, userMsg],
      updatedAt: new Date().toISOString(),
    });

    const runId = makeId('run');
    const nowIso = new Date().toISOString();
    const writeProposalMode =
      req.writeProposalMode === true || bot.accessMode === 'diff-only';

    const run: ActiveRunEntry = {
      runId,
      workspaceId: runtime.id,
      sessionId: savedSession.localId,
      mode,
      status: 'queued',
      botId: bot.id,
      bot,
      engineMode,
      agentId: req.agentId ? String(req.agentId).trim() : undefined,
      modelOverride: req.model ? String(req.model).trim() : undefined,
      writeProposalMode,
      startedAtMs: Date.now(),
      startedAt: nowIso,
      updatedAt: nowIso,
      abortController: new AbortController(),
      abortHandles: new Set(),
      settled: false,
      partialReply: '',
      partialThinking: '',
    };
    this.activeRuns.set(runId, run);

    const contextBlock = await this.buildIsolatedContext(runtime, prompt, bot, {
      includeActive: execPlan.includeActive,
      includeGraph: execPlan.includeGraph,
      useAutoRag: execPlan.useAutoRag,
      scopeFolders: execPlan.scopeFolders,
      systemInstructionPrefix: execPlan.systemInstructionPrefix,
    });

    if (mode === 'plan') {
      const planRes = await this.startPlanMode(run, runtime, prompt, contextBlock, execPlan.effectiveSettings, execPlan.scopeFolders);
      return { ...planRes, userMessageId: userMsg.id };
    }

    if (mode === 'swarm') {
      run.status = 'running';
      setImmediate(() => {
        void this.executeSwarmMode(
          run,
          runtime,
          prompt,
          contextBlock,
          execPlan.effectiveSettings,
          {
            maxSwarmConcurrency: req.maxSwarmConcurrency,
            strategy: req.swarmStrategy,
            engines: req.swarmEngines,
            botIds: req.swarmBotIds,
            worktreeIsolation: req.swarmWorktreeIsolation,
          }
        );
      });
      return {
        runId,
        workspaceId: runtime.id,
        sessionId: savedSession.localId,
        userMessageId: userMsg.id,
        mode: 'swarm',
        status: 'running',
      };
    }

    if (mode === 'goal') {
      run.status = 'running';
      setImmediate(() => {
        void this.executeGoalMode(
          run,
          runtime,
          prompt,
          contextBlock,
          execPlan.effectiveSettings,
          req.goalCriteria || [],
          req.maxIterations
        );
      });
      return {
        runId,
        workspaceId: runtime.id,
        sessionId: savedSession.localId,
        userMessageId: userMsg.id,
        mode: 'goal',
        status: 'running',
      };
    }

    // Default: 'direct'
    run.status = 'running';
    setImmediate(() => {
      void this.executeDirectMode(
        run,
        runtime,
        savedSession,
        prompt,
        contextBlock,
        execPlan.effectiveSettings,
        req.images
      );
    });

    return {
      runId,
      workspaceId: runtime.id,
      sessionId: savedSession.localId,
      userMessageId: userMsg.id,
      mode: 'direct',
      status: 'running',
    };
  }

  private async executeDirectMode(
    run: ActiveRunEntry,
    runtime: WorkspaceRuntime,
    session: VaultArchivedSession,
    prompt: string,
    contextBlock: string,
    effectiveSettings: WorkspaceRuntime['settings'],
    images?: ChatRunRequest['images']
  ): Promise<void> {
    this.emitStatus(run, 'running', 'Generating response');
    let lastAccumulated = '';
    let resolvedSessionId: string | undefined;
    let resolvedSessionSource: EngineMode | undefined;

    try {
      const result = await this.runTrackedEngine(
        run,
        runtime,
        {
          prompt,
          contextBlock,
          history: session.messages.slice(0, -1),
          cwd: runtime.record.basePath,
          settings: effectiveSettings,
          images,
          sessionId: session.sessionId,
          sessionSource: session.sessionSource,
        },
        {
          onStatus: (detail) => {
            this.emitStatus(run, 'running', detail);
          },
          onThinking: (thinkingAcc) => {
            run.partialThinking = thinkingAcc;
            this.broadcast({
              type: 'run.thinking',
              workspaceId: run.workspaceId,
              timestamp: new Date().toISOString(),
              runId: run.runId,
              sessionId: run.sessionId,
              thinking: thinkingAcc,
            });
          },
          onTextDelta: (replyAcc) => {
            const delta = replyAcc.startsWith(lastAccumulated)
              ? replyAcc.slice(lastAccumulated.length)
              : replyAcc;
            lastAccumulated = replyAcc;
            run.partialReply = replyAcc;
            if (delta) {
              this.broadcast({
                type: 'run.delta',
                workspaceId: run.workspaceId,
                timestamp: new Date().toISOString(),
                runId: run.runId,
                sessionId: run.sessionId,
                delta,
                accumulated: replyAcc,
              });
            }
          },
          onSessionId: (sid, src) => {
            resolvedSessionId = sid;
            resolvedSessionSource = src;
          },
        }
      );

      // Ensure at least one run.delta is emitted when engine returns directly without streaming
      if (!lastAccumulated && result.reply) {
        this.broadcast({
          type: 'run.delta',
          workspaceId: run.workspaceId,
          timestamp: new Date().toISOString(),
          runId: run.runId,
          sessionId: run.sessionId,
          delta: result.reply,
          accumulated: result.reply,
        });
      }

      // If writeProposalMode requested and reply contains structured edits, queue proposals
      if (run.writeProposalMode) {
        const extracted = extractFileEditsFromReply(result.reply);
        for (const edit of extracted.edits) {
          this.queueEditProposalIfAllowed(runtime, edit, run.bot.name);
        }
      }

      // Bridge direct Chat -> real Fleet Run (either already created via native `fleet_create_run` tool
      // OR declared via universal `fleet-launch` JSON block by CLI/non-tool-calling engines).
      let finalReplyText = result.reply;
      let fleetLaunch = this.launchedFleetByChatRunId.get(run.runId);
      this.launchedFleetByChatRunId.delete(run.runId);

      const parsedLaunch = parseFleetLaunchBlockFromReply(result.reply);
      if (parsedLaunch.req) {
        finalReplyText = parsedLaunch.cleanedReply;
        if (!fleetLaunch && this.createFleetRunFn) {
          try {
            const normalizedReq = this.normalizeChatFleetRequest(parsedLaunch.req);
            const createdRun = await this.createFleetRunFn(runtime, normalizedReq);
            fleetLaunch = this.recordFleetLaunchForChatRun(undefined, createdRun);
            this.notifier?.notify({
              workspaceId: runtime.id,
              level: 'info',
              title: `已从对话启动舰队 · ${createdRun.title}`,
              message: `策略 ${createdRun.strategy}${
                fleetLaunch.lockedEngineLabel ? ` · 全队锁定 ${fleetLaunch.lockedEngineLabel}` : ''
              }`,
            });
          } catch (launchErr) {
            finalReplyText = `${finalReplyText}\n\n> 舰队自动创建未成功：${
              launchErr instanceof Error ? launchErr.message : String(launchErr)
            }`.trim();
          }
        }
      }

      const assistantMsg: ChatMessage = {
        id: makeId('msg'),
        role: 'assistant',
        text: finalReplyText,
        thinking: result.thinking || undefined,
        botId: run.bot.id,
        botName: run.bot.name,
        engineTag: this.resolveRunEngineDisplayTag(run, result.engineTag),
        mode: 'direct',
        time: new Date().toISOString(),
        fleetLaunch,
      };

      this.finalizeCompleted(
        run,
        runtime,
        assistantMsg,
        resolvedSessionId || result.sessionId,
        resolvedSessionSource || result.sessionSource
      );
    } catch (err) {
      this.finalizeError(run, err);
    }
  }

  private async startPlanMode(
    run: ActiveRunEntry,
    runtime: WorkspaceRuntime,
    prompt: string,
    contextBlock: string,
    effectiveSettings: WorkspaceRuntime['settings'],
    scopeFolders: string[]
  ): Promise<ChatRunResponse> {
    this.emitStatus(run, 'running', 'Drafting read-only execution plan');

    const planOrchestrator = new PlanOrchestrator({
      workspace: runtime.workspace,
      privacy: runtime.privacy,
      searchIndex: runtime.searchIndex,
      timeMachine: runtime.timeMachine,
      proposalStore: runtime.proposalStore,
      planRunner: async ({ goal, contextBlock: planCtx, feedback, previousProposal }) => {
        const planningPrompt = [
          'You are in strict READ-ONLY planning mode. Do NOT modify any files.',
          `Goal: ${goal}`,
          feedback ? `User revision feedback: ${feedback}` : '',
          previousProposal ? `Previous plan summary: ${previousProposal.summary}` : '',
          'Return a JSON object with shape: { "summary": string, "steps": [{ "id": string, "title": string, "description": string, "targetFiles": string[], "operation": "read"|"create"|"modify"|"delete"|"verify", "estimatedRisk": "low"|"medium"|"high" }], "affectedFiles": string[], "risks": string[] }.',
        ]
          .filter(Boolean)
          .join('\n');

        const res = await this.runTrackedEngine(run, runtime, {
          prompt: planningPrompt,
          contextBlock: [contextBlock, planCtx].filter(Boolean).join('\n\n'),
          history: [],
          cwd: runtime.record.basePath,
          settings: effectiveSettings,
        });
        return res.reply;
      },
      onPlanReady: (proposal) => {
        run.planProposal = proposal;
        this.broadcast({
          type: 'plan.ready',
          workspaceId: run.workspaceId,
          timestamp: new Date().toISOString(),
          runId: run.runId,
          sessionId: run.sessionId,
          proposal,
        });
      },
    });

    run.planOrchestrator = planOrchestrator;
    run.planContextBlock = contextBlock;

    try {
      const proposal = await planOrchestrator.startPlan({
        runId: run.runId,
        goal: prompt,
        activeFile: runtime.editorContext?.activeFilePath || null,
        includeOneHopGraph: true,
        maxChars: runtime.settings.maxNoteContextChars || 12000,
        autoRagTopK: runtime.settings.autoRagTopK || 4,
        scopeFolders,
        signal: run.abortController.signal,
      });

      run.planProposal = proposal;
      this.emitStatus(run, 'waiting_plan_approval', 'Awaiting user plan approval');

      return {
        runId: run.runId,
        workspaceId: run.workspaceId,
        sessionId: run.sessionId,
        mode: 'plan',
        status: 'waiting_plan_approval',
        planProposal: proposal,
      };
    } catch (err) {
      this.finalizeError(run, err);
      throw err;
    }
  }

  /**
   * Entry point for POST /v1/workspaces/:id/runs/:runId/approve-plan (and /chat/runs/:runId/approve-plan).
   */
  async approvePlan(
    runtime: WorkspaceRuntime,
    runId: string,
    decision: PlanApprovalDecision
  ): Promise<ApprovePlanResponse> {
    const run = this.activeRuns.get(runId);
    if (!run || run.workspaceId !== runtime.id || !run.planOrchestrator) {
      throw new DaemonHttpError(
        404,
        'PLAN_RUN_NOT_FOUND',
        `No pending plan run found for runId: ${runId}`
      );
    }

    if (decision.action === 'reject') {
      const outcome = await run.planOrchestrator.resolveApproval(runId, decision);
      run.planProposal = outcome.proposal;
      this.finalizeAborted(run);
      return {
        runId,
        status: 'aborted',
        planProposal: outcome.proposal,
      };
    }

    if (decision.action === 'modify') {
      const outcome = await run.planOrchestrator.resolveApproval(
        runId,
        decision,
        undefined,
        run.abortController.signal
      );
      run.planProposal = outcome.proposal;
      this.emitStatus(run, 'waiting_plan_approval', 'Plan revised; awaiting approval');
      return {
        runId,
        status: 'waiting_plan_approval',
        planProposal: outcome.proposal,
      };
    }

    // decision.action === 'approve'
    const approvedPreview: PlanProposal | undefined = run.planProposal
      ? {
          ...run.planProposal,
          status: 'approved',
          userFeedback: decision.feedback ?? run.planProposal.userFeedback,
          updatedAt: new Date().toISOString(),
        }
      : undefined;
    run.planProposal = approvedPreview;
    run.status = 'running';

    const effectiveSettings = resolveBotExecutionPlan(
      runtime.settings,
      run.bot,
      { forceMode: run.engineMode, runMode: 'plan', botId: run.botId },
      {},
      runtime.getResolvedLang()
    ).effectiveSettings;

    setImmediate(() => {
      void this.executeApprovedPlan(run, runtime, decision, effectiveSettings);
    });

    return {
      runId,
      status: 'running',
      planProposal: approvedPreview,
    };
  }

  private async executeApprovedPlan(
    run: ActiveRunEntry,
    runtime: WorkspaceRuntime,
    decision: PlanApprovalDecision,
    effectiveSettings: WorkspaceRuntime['settings']
  ): Promise<void> {
    this.emitStatus(run, 'running', 'Executing approved plan');
    try {
      const outcome = await run.planOrchestrator!.resolveApproval(
        run.runId,
        decision,
        async ({ proposal, workspace, timeMachine }) => {
          for (const step of proposal.steps) {
            this.emitToolCall(
              run,
              `plan.${step.operation}`,
              step.title,
              step.targetFiles[0] || null
            );
          }

          const execPrompt = [
            `Execute the approved plan for goal: ${proposal.goal}`,
            decision.feedback ? `Approval notes: ${decision.feedback}` : '',
            'Approved plan steps:',
            proposal.markdown,
            'Return JSON { "summary": string, "edits": [{ "path": string, "content": string, "reason": string }] } for any file changes.',
          ]
            .filter(Boolean)
            .join('\n\n');

          const res = await this.runTrackedEngine(run, runtime, {
            prompt: execPrompt,
            contextBlock: run.planContextBlock || '',
            history: [],
            cwd: runtime.record.basePath,
            settings: effectiveSettings,
          });

          const parsed = extractFileEditsFromReply(res.reply, proposal);
          const modifiedFiles: string[] = [];

          if (run.writeProposalMode) {
            for (const edit of parsed.edits) {
              const queued = this.queueEditProposalIfAllowed(runtime, edit, run.bot.name);
              if (queued) {
                modifiedFiles.push(queued.targetPath);
              }
            }
          } else if (parsed.edits.length > 0 && run.bot.accessMode !== 'read-only') {
            const safeEdits: ExtractedFileEdit[] = [];
            for (const edit of parsed.edits) {
              try {
                const { relPosix } = runtime.workspace.resolveSafePath(edit.path);
                if (!runtime.privacy.isPathBlocked(relPosix)) {
                  safeEdits.push({ ...edit, path: relPosix });
                }
              } catch {
                // Skip invalid out-of-workspace paths
              }
            }
            if (safeEdits.length > 0 && timeMachine) {
              const cap = timeMachine.beginCapture(`Plan ${run.runId}: ${proposal.goal.slice(0, 60)}`);
              cap.recordBefore(safeEdits.map((e) => e.path));
              for (const edit of safeEdits) {
                await workspace.writeText(edit.path, edit.content);
                modifiedFiles.push(edit.path);
              }
              cap.commit(modifiedFiles);
            }
          }

          return {
            summary:
              parsed.summary ||
              (run.writeProposalMode
                ? `Queued ${modifiedFiles.length} edit proposal(s) for Diff review.`
                : `Applied ${modifiedFiles.length} file edit(s).`),
            modifiedFiles,
            output: res.reply,
          };
        },
        run.abortController.signal
      );

      run.planProposal = outcome.proposal;
      const assistantMsg: ChatMessage = {
        id: makeId('msg'),
        role: 'assistant',
        text: outcome.summary || outcome.output || 'Plan executed.',
        botId: run.bot.id,
        botName: run.bot.name,
        engineTag: this.resolveRunEngineDisplayTag(run),
        mode: 'plan',
        planProposal: outcome.proposal,
        time: new Date().toISOString(),
      };
      this.finalizeCompleted(run, runtime, assistantMsg);
    } catch (err) {
      this.finalizeError(run, err);
    }
  }

  private async executeSwarmMode(
    run: ActiveRunEntry,
    runtime: WorkspaceRuntime,
    prompt: string,
    contextBlock: string,
    effectiveSettings: WorkspaceRuntime['settings'],
    swarmOpts: {
      maxSwarmConcurrency?: number;
      strategy?: SwarmStrategy;
      engines?: SwarmEngineMode[];
      botIds?: string[];
      worktreeIsolation?: boolean;
    } = {}
  ): Promise<void> {
    const strategy: SwarmStrategy = swarmOpts.strategy || 'decompose';
    const lang = runtime.getResolvedLang();
    const allBots = listAllBots(runtime.settings, lang);
    const botById = new Map(allBots.map((b) => [b.id, b]));

    const requestedWorktree = Boolean(swarmOpts.worktreeIsolation);
    const gitRepoRoot = requestedWorktree
      ? (await isGitRepoWithHead(runtime.record.basePath))
        ? await resolveGitRepoRoot(runtime.record.basePath)
        : null
      : null;
    const worktreeIsolated = Boolean(requestedWorktree && gitRepoRoot);

    this.emitStatus(
      run,
      'running',
      strategy === 'fanout'
        ? 'Launching multi-engine fan-out swarm'
        : strategy === 'bots'
        ? 'Launching multi-bot specialist swarm'
        : 'Decomposing DAG swarm workers'
    );

    const orchestrator = new SwarmOrchestrator({
      workspace: runtime.workspace,
      privacy: runtime.privacy,
    });

    const buildExplicitSubtasks = (): SwarmSubtaskSpec[] | undefined => {
      if (strategy === 'fanout') {
        const rawEngines = (swarmOpts.engines || [])
          .map((e) => sanitizeSwarmEngineMode(e))
          .filter((e): e is SwarmEngineMode => Boolean(e));
        const uniqueEngines = Array.from(new Set(rawEngines));
        if (uniqueEngines.length === 0) {
          uniqueEngines.push(run.engineMode);
          const fallback: SwarmEngineMode = run.engineMode === 'claude' ? 'codex' : 'claude';
          uniqueEngines.push(fallback);
        } else if (uniqueEngines.length === 1) {
          // Single-engine fanout compares two distinct analytical angles
          const only = uniqueEngines[0];
          return [
            {
              workerId: `fanout_${only}_pragmatic`,
              role: `${SWARM_ENGINE_LABELS[only]} (Pragmatic Path)`,
              objective: `Provide the most direct, low-risk implementation plan and answer for:\n${prompt}`,
              readFiles: [],
              writeFiles: [],
              engineMode: only,
            },
            {
              workerId: `fanout_${only}_thorough`,
              role: `${SWARM_ENGINE_LABELS[only]} (Deep Architecture Path)`,
              objective: `Provide an architecture-first, edge-case-hardened solution and critique for:\n${prompt}`,
              readFiles: [],
              writeFiles: [],
              engineMode: only,
            },
          ];
        }

        return uniqueEngines.slice(0, 4).map((eng, idx) => ({
          workerId: `engine_${eng}_${idx + 1}`,
          role: `${SWARM_ENGINE_LABELS[eng]} Solver`,
          objective: `Independently solve the following task using your strongest reasoning and produce concrete recommendations or edits:\n${prompt}`,
          readFiles: [],
          writeFiles: [],
          engineMode: eng,
        }));
      }

      if (strategy === 'bots') {
        const requestedIds = (swarmOpts.botIds || []).map((id) => String(id || '').trim()).filter(Boolean);
        let selectedBots = requestedIds
          .map((id) => botById.get(id))
          .filter((b): b is SynapseBotProfile => Boolean(b));
        if (selectedBots.length === 0) {
          const customBots = allBots.filter((b) => b.id !== 'default');
          selectedBots = customBots.length >= 2 ? customBots.slice(0, 4) : allBots.slice(0, 4);
        }
        if (selectedBots.length === 1) {
          const primary = selectedBots[0];
          return [
            {
              workerId: `bot_${primary.id}_analysis`,
              role: `${primary.name} (Analyst)`,
              objective: `Analyze context, constraints, and key risks for: ${prompt}`,
              readFiles: [],
              writeFiles: [],
              botId: primary.id,
            },
            {
              workerId: `bot_${primary.id}_execution`,
              role: `${primary.name} (Implementer)`,
              objective: `Produce concrete solution and verification steps based on upstream analysis for: ${prompt}`,
              readFiles: [],
              writeFiles: [],
              botId: primary.id,
              dependsOn: [`bot_${primary.id}_analysis`],
            },
          ];
        }

        return selectedBots.slice(0, 4).map((b, idx) => ({
          workerId: `bot_${b.id.replace(/[^a-zA-Z0-9_-]/g, '_')}_${idx + 1}`,
          role: b.name,
          objective: b.description
            ? `From your specialist perspective (${b.description}), address this task:\n${prompt}`
            : `Address this task from your specialist perspective:\n${prompt}`,
          readFiles: [],
          writeFiles: [],
          botId: b.id,
        }));
      }

      return undefined;
    };

    try {
      const explicitSubtasks = buildExplicitSubtasks();
      const swarmState = await orchestrator.run({
        runId: run.runId,
        prompt,
        strategy,
        worktreeIsolated,
        allowOverlappingWrites: worktreeIsolated || strategy === 'fanout',
        maxConcurrency: Math.max(1, Math.min(4, swarmOpts.maxSwarmConcurrency ?? 4)),
        signal: run.abortController.signal,
        subtasks: explicitSubtasks,
        decomposer: explicitSubtasks
          ? undefined
          : async ({ prompt: goalPrompt, maxConcurrency }) => {
              const botRoster = allBots
                .map(
                  (b) =>
                    `- botId="${b.id}", name="${b.name}", engine="${b.engineOverride || 'default'}", desc="${b.description || ''}"`
                )
                .join('\n');
              const decompPrompt = [
                `Decompose the following task into up to ${maxConcurrency} specialist subtasks forming a DAG (independent subtasks run in parallel; dependent subtasks use "dependsOn").`,
                worktreeIsolated
                  ? 'Git worktree isolation is ENABLED: workers may safely propose edits in isolated sandboxes.'
                  : 'Ensure writeFiles are mutually exclusive across concurrent workers.',
                `Available workspace bots:\n${botRoster}`,
                `Task: ${goalPrompt}`,
                'Return JSON array: [{ "workerId": string, "role": string, "objective": string, "readFiles": string[], "writeFiles": string[], "dependsOn"?: string[], "botId"?: string, "engineMode"?: "agy"|"claude"|"codex"|"api" }].',
              ].join('\n\n');

              const res = await this.runTrackedEngine(run, runtime, {
                prompt: decompPrompt,
                contextBlock,
                history: [],
                cwd: runtime.record.basePath,
                settings: effectiveSettings,
              });
              return parseSwarmSubtasks(res.reply, goalPrompt);
            },
        workerRunner: async ({
          subtask,
          dependencyOutputs,
          sharedNotes,
          reportProgress,
          reportMeta,
        }) => {
          const workerBot = subtask.botId
            ? resolveBotProfile(runtime.settings, subtask.botId, lang)
            : run.bot;
          const builtinSubtaskEngine: 'agy' | 'claude' | 'codex' | 'api' | undefined =
            subtask.engineMode === 'agy' ||
            subtask.engineMode === 'claude' ||
            subtask.engineMode === 'codex' ||
            subtask.engineMode === 'api'
              ? (subtask.engineMode as 'agy' | 'claude' | 'codex' | 'api')
              : undefined;
          const workerPlan = resolveBotExecutionPlan(
            runtime.settings,
            workerBot,
            {
              forceMode: builtinSubtaskEngine,
              runMode: 'swarm',
              botId: workerBot.id,
            },
            {},
            lang
          );
          const workerEngineMode = resolveEffectiveEngineMode(
            builtinSubtaskEngine,
            workerPlan.effectiveMode,
            runtime.settings.daemonBackend
          );

          reportMeta({
            engineMode: workerEngineMode,
            botId: workerBot.id,
            botName: workerBot.name,
          });
          reportProgress(`Running via ${SWARM_ENGINE_LABELS[workerEngineMode]} (${workerBot.name})`);

          this.emitToolCall(
            run,
            `swarm.${subtask.workerId}`,
            `[${SWARM_ENGINE_LABELS[workerEngineMode]}] ${subtask.role}: ${subtask.objective.slice(0, 72)}`,
            subtask.writeFiles[0] || subtask.readFiles[0] || null
          );

          let worktreeHandle: WorkerWorktreeHandle | null = null;
          let effectiveCwd = runtime.record.basePath;

          if (worktreeIsolated && gitRepoRoot && workerBot.accessMode !== 'read-only') {
            try {
              reportProgress('Provisioning isolated Git worktree...');
              worktreeHandle = await createWorkerWorktree({
                repoRoot: gitRepoRoot,
                bridgeDir: runtime.record.bridgeDir,
                runId: run.runId,
                workerId: subtask.workerId,
              });
              effectiveCwd = worktreeHandle.worktreePath;
              reportMeta({
                worktreeBranch: worktreeHandle.branchLabel,
                worktreePath: worktreeHandle.relDisplayPath,
              });
              reportProgress(`Working in ${worktreeHandle.branchLabel}`);
            } catch {
              worktreeHandle = null;
              effectiveCwd = runtime.record.basePath;
            }
          }

          const depSections = Object.entries(dependencyOutputs).map(
            ([depId, out]) => `### Upstream Result from ${depId}\n${out.slice(0, 4000)}`
          );
          const blackboardSection =
            sharedNotes.length > 0
              ? `### Swarm Shared Blackboard\n${sharedNotes
                  .slice(-6)
                  .map((n) => `- [${n.role} (${n.workerId})]: ${n.summary}`)
                  .join('\n')}`
              : '';

          const workerPrompt = [
            `Swarm Worker Role: ${subtask.role} (${subtask.workerId})`,
            `Assigned Bot: ${workerBot.name} | Engine: ${SWARM_ENGINE_LABELS[workerEngineMode]}`,
            workerPlan.systemInstructionPrefix ? `Specialist Instructions:\n${workerPlan.systemInstructionPrefix}` : '',
            `Objective: ${subtask.objective}`,
            subtask.readFiles.length > 0 ? `Read files: ${subtask.readFiles.join(', ')}` : '',
            subtask.writeFiles.length > 0
              ? `Target write scope: ${subtask.writeFiles.join(', ')}`
              : worktreeHandle
              ? 'Isolated Git worktree sandbox active: any file edits you make will be captured for Diff proposal review.'
              : 'Read-only analysis scope (no direct writes).',
            depSections.length > 0 ? depSections.join('\n\n') : '',
            blackboardSection,
          ]
            .filter(Boolean)
            .join('\n\n');

          const createdProposalIds: string[] = [];
          try {
            const res = await this.runTrackedEngine(
              run,
              runtime,
              {
                prompt: workerPrompt,
                contextBlock,
                history: [],
                cwd: effectiveCwd,
                settings: workerPlan.effectiveSettings,
              },
              {},
              workerEngineMode
            );

            const queuedPaths = new Set<string>();
            const agentLabel = `${workerBot.name} / ${subtask.role} (${SWARM_ENGINE_LABELS[workerEngineMode]})`;

            // 1) Collect actual disk modifications from isolated Git worktree if enabled
            if (worktreeHandle && workerBot.accessMode !== 'read-only') {
              reportProgress('Collecting worktree diff proposals...');
              const wtEdits = await collectWorktreeEdits({
                worktreePath: worktreeHandle.worktreePath,
                bridgeDir: runtime.record.bridgeDir,
                isPathBlocked: (rel) => runtime.privacy.isPathBlocked(rel),
              });
              for (const wtEdit of wtEdits) {
                const queued = this.queueEditProposalIfAllowed(
                  runtime,
                  {
                    path: wtEdit.path,
                    content: wtEdit.content,
                    reason: `[Swarm ${subtask.role}] ${wtEdit.reason}`,
                  },
                  agentLabel
                );
                if (queued) {
                  createdProposalIds.push(queued.id);
                  queuedPaths.add(wtEdit.path.toLowerCase());
                }
              }
            }

            // 2) Also parse structured edits from reply text when in proposal mode
            if (
              (run.writeProposalMode || worktreeHandle !== null) &&
              workerBot.accessMode !== 'read-only'
            ) {
              const allowedSet =
                subtask.writeFiles.length > 0 && !worktreeHandle
                  ? new Set(
                      subtask.writeFiles.map((f) =>
                        f.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
                      )
                    )
                  : null;
              const parsed = extractFileEditsFromReply(res.reply);
              for (const edit of parsed.edits) {
                const norm = edit.path.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
                if (queuedPaths.has(norm)) continue;
                if (!allowedSet || allowedSet.has(norm)) {
                  const queued = this.queueEditProposalIfAllowed(runtime, edit, agentLabel);
                  if (queued) {
                    createdProposalIds.push(queued.id);
                    queuedPaths.add(norm);
                  }
                }
              }
            }

            if (createdProposalIds.length > 0) {
              reportMeta({ proposalIds: createdProposalIds });
            }

            return {
              outputSummary: res.reply.slice(0, 320) || `${subtask.role} finished.`,
              rawOutput: res.reply,
              sharedNote: res.reply.slice(0, 360),
              proposalIds: createdProposalIds,
            };
          } finally {
            if (worktreeHandle) {
              await removeWorkerWorktree(worktreeHandle.repoRoot, worktreeHandle.worktreePath);
            }
          }
        },
        synthesizer: async ({ prompt: goalPrompt, workers, outputs }) => {
          const synthHeader =
            strategy === 'fanout'
              ? `Synthesize all swarm worker results (multi-engine fan-out comparison) for task: ${goalPrompt}\nProduce a concise comparison matrix (strengths, trade-offs, risks) and a clear recommended synthesis.`
              : strategy === 'bots'
              ? `Synthesize all swarm worker results (multi-bot specialist perspectives) for task: ${goalPrompt}`
              : `Synthesize all swarm worker results for task: ${goalPrompt}`;

          const synthPrompt = [
            synthHeader,
            ...workers.map((w) => {
              const metaTags = [
                w.engineMode ? `engine=${w.engineMode}` : '',
                w.botName ? `bot=${w.botName}` : '',
                w.proposalIds?.length ? `proposals=${w.proposalIds.length}` : '',
              ]
                .filter(Boolean)
                .join(', ');
              return `## ${w.role} (${w.workerId}) [${w.status}${metaTags ? ` | ${metaTags}` : ''}]\n${
                outputs[w.workerId] || w.outputSummary || w.error || ''
              }`;
            }),
          ].join('\n\n');

          const res = await this.runTrackedEngine(run, runtime, {
            prompt: synthPrompt,
            contextBlock: '',
            history: [],
            cwd: runtime.record.basePath,
            settings: effectiveSettings,
          });
          return res.reply;
        },
        onWorkerUpdate: (update) => {
          this.broadcast({
            type: 'swarm.worker_update',
            workspaceId: run.workspaceId,
            timestamp: new Date().toISOString(),
            runId: run.runId,
            sessionId: run.sessionId,
            update,
          });
        },
        onStateChange: (state) => {
          run.swarmState = state;
        },
      });

      run.swarmState = swarmState;
      if (swarmState.status === 'aborted' || run.abortController.signal.aborted) {
        this.finalizeAborted(run);
        return;
      }

      const assistantMsg: ChatMessage = {
        id: makeId('msg'),
        role: 'assistant',
        text: swarmState.synthesis || 'Swarm execution finished.',
        botId: run.bot.id,
        botName: run.bot.name,
        engineTag: this.resolveRunEngineDisplayTag(run),
        mode: 'swarm',
        swarmState,
        time: new Date().toISOString(),
      };
      this.finalizeCompleted(run, runtime, assistantMsg);
    } catch (err) {
      this.finalizeError(run, err);
    }
  }

  private async executeGoalMode(
    run: ActiveRunEntry,
    runtime: WorkspaceRuntime,
    prompt: string,
    contextBlock: string,
    effectiveSettings: WorkspaceRuntime['settings'],
    criteria: GoalCheckCriterion[],
    maxIterations?: number
  ): Promise<void> {
    this.emitStatus(run, 'running', 'Starting goal convergence loop');

    const orchestrator = new GoalOrchestrator({
      workspace: runtime.workspace,
      timeMachine: runtime.timeMachine,
    });

    try {
      const goalState: GoalRunState = await orchestrator.run({
        runId: run.runId,
        goal: prompt,
        criteria,
        maxIterations: Math.max(1, Math.min(20, maxIterations ?? 5)),
        rollbackOnFailure: true,
        signal: run.abortController.signal,
        executor: async ({ goal, iteration, maxIterations: maxIter, remainingDefects, workspace }) => {
          this.emitToolCall(
            run,
            'goal.iteration',
            `Iteration ${iteration}/${maxIter}`,
            criteria[0]?.targetPath || null
          );

          const iterPrompt = [
            `Goal Iteration ${iteration}/${maxIter}`,
            `Goal: ${goal}`,
            remainingDefects.length > 0
              ? `Remaining defects to fix:\n${remainingDefects.map((d) => `- ${d}`).join('\n')}`
              : 'Initial iteration.',
            'Return JSON { "planSummary": string, "edits": [{ "path": string, "content": string }], "ok": true } to apply workspace edits.',
          ].join('\n\n');

          const res = await this.runTrackedEngine(run, runtime, {
            prompt: iterPrompt,
            contextBlock,
            history: [],
            cwd: runtime.record.basePath,
            settings: effectiveSettings,
          });

          const parsed = extractFileEditsFromReply(res.reply);
          const modifiedFiles: string[] = [];

          if (run.bot.accessMode !== 'read-only') {
            for (const edit of parsed.edits) {
              try {
                const { relPosix } = runtime.workspace.resolveSafePath(edit.path);
                if (!runtime.privacy.isPathBlocked(relPosix)) {
                  await workspace.writeText(relPosix, edit.content);
                  modifiedFiles.push(relPosix);
                }
              } catch {
                // Ignore unsafe paths
              }
            }
          }

          return {
            planSummary: parsed.summary || res.reply.slice(0, 200) || `Iteration ${iteration}`,
            modifiedFiles,
            ok: parsed.ok !== false,
            error: parsed.error,
          };
        },
        onIteration: (record) => {
          this.broadcast({
            type: 'goal.iteration',
            workspaceId: run.workspaceId,
            timestamp: new Date().toISOString(),
            runId: run.runId,
            sessionId: run.sessionId,
            record,
          });
        },
      });

      run.goalState = goalState;
      if (run.abortController.signal.aborted) {
        this.finalizeAborted(run);
        return;
      }

      const assistantMsg: ChatMessage = {
        id: makeId('msg'),
        role: 'assistant',
        text: goalState.finalSummary || 'Goal execution finished.',
        botId: run.bot.id,
        botName: run.bot.name,
        engineTag: this.resolveRunEngineDisplayTag(run),
        mode: 'goal',
        goalState,
        time: new Date().toISOString(),
      };
      this.finalizeCompleted(run, runtime, assistantMsg);
    } catch (err) {
      this.finalizeError(run, err);
    }
  }

  private queueEditProposalIfAllowed(
    runtime: WorkspaceRuntime,
    edit: ExtractedFileEdit,
    agentName: string
  ) {
    let safeRel: string;
    try {
      safeRel = runtime.workspace.resolveSafePath(edit.path).relPosix;
    } catch {
      return null;
    }
    if (runtime.privacy.isPathBlocked(safeRel)) return null;

    const proposal = runtime.proposalStore.createProposal({
      targetPath: safeRel,
      proposedContent: edit.content,
      reason: edit.reason || 'Proposed by Synapse Agent',
      agentName,
    });

    this.broadcast({
      type: 'proposal.created',
      workspaceId: runtime.id,
      timestamp: new Date().toISOString(),
      proposal,
    });
    return proposal;
  }

  /**
   * Revise a pending Diff proposal using inline review comments and/or general feedback
   * (Orca-style review feedback loop), creating a clean revised proposal and dismissing the old one.
   */
  async reviseProposal(
    runtime: WorkspaceRuntime,
    proposalId: string,
    req: ReviseProposalRequest
  ): Promise<ReviseProposalResponse> {
    const existing = runtime.proposalStore.getProposal(proposalId);
    if (!existing) {
      throw new DaemonHttpError(404, 'PROPOSAL_NOT_FOUND', `Proposal not found: ${proposalId}`);
    }

    let safeRel: string;
    try {
      safeRel = runtime.workspace.resolveSafePath(existing.targetPath).relPosix;
    } catch (err) {
      throw new DaemonHttpError(
        403,
        'PATH_FORBIDDEN',
        err instanceof Error ? err.message : 'Invalid proposal targetPath'
      );
    }
    if (runtime.privacy.isPathBlocked(safeRel)) {
      throw new DaemonHttpError(
        403,
        'PRIVACY_BLOCKED',
        `PrivacyGuard forbids revising: ${safeRel}`
      );
    }

    const feedback = String(req.feedback || '').trim();
    const lineComments: ProposalLineComment[] = Array.isArray(req.lineComments)
      ? req.lineComments
          .filter((c) => c && typeof c.comment === 'string' && c.comment.trim())
          .map((c) => ({
            line: Number(c.line) || 1,
            side: c.side === 'old' || c.side === 'new' || c.side === 'ctx' ? c.side : 'new',
            snippet: typeof c.snippet === 'string' ? c.snippet.slice(0, 240) : undefined,
            comment: c.comment.trim(),
          }))
      : [];

    if (!feedback && lineComments.length === 0) {
      throw new DaemonHttpError(
        400,
        'EMPTY_REVISION_FEEDBACK',
        'Please provide overall feedback or at least one inline diff comment.'
      );
    }

    let currentDiskContent = '';
    try {
      currentDiskContent = (await runtime.workspace.readText(safeRel)) || '';
    } catch {
      currentDiskContent = '';
    }

    const lang = runtime.getResolvedLang();
    const bot = resolveBotProfile(runtime.settings, req.botId || runtime.settings.activeBotId, lang);
    const execPlan = resolveBotExecutionPlan(
      runtime.settings,
      bot,
      { forceMode: req.engineMode },
      {},
      lang
    );
    const engineMode = resolveEffectiveEngineMode(
      req.engineMode,
      execPlan.effectiveMode,
      runtime.settings.daemonBackend
    );

    const formattedComments = lineComments
      .map((c, idx) => {
        const sideLabel = c.side === 'old' ? 'old line' : c.side === 'ctx' ? 'line' : 'new line';
        const snippetLine = c.snippet ? `\n   Code: \`${c.snippet}\`` : '';
        return `${idx + 1}. [${sideLabel} #${c.line}] ${c.comment}${snippetLine}`;
      })
      .join('\n');

    const revisionPrompt = [
      `Revise the proposed file edit for \`${safeRel}\` based on the reviewer's feedback and inline diff comments.`,
      feedback ? `### Overall Reviewer Feedback\n${feedback}` : '',
      formattedComments ? `### Inline Diff Comments\n${formattedComments}` : '',
      `### Current File on Disk\n\`\`\`\n${currentDiskContent.slice(0, 16000)}\n\`\`\``,
      `### Previous Proposed Content\n\`\`\`\n${existing.proposedContent.slice(0, 16000)}\n\`\`\``,
      'Return ONLY JSON: { "summary": "brief description of what changed", "content": "<full revised file content>" }.',
    ]
      .filter(Boolean)
      .join('\n\n');

    const exec = this.engineExecutor(engineMode, {
      prompt: revisionPrompt,
      contextBlock: '',
      history: [],
      cwd: runtime.record.basePath,
      settings: execPlan.effectiveSettings,
    });
    const res = await exec.promise;
    const extracted = extractRevisedContentFromReply(res.reply);
    const revisedContent = extracted.content || existing.proposedContent;
    const summary =
      extracted.summary ||
      (feedback ? feedback.slice(0, 120) : `Addressed ${lineComments.length} inline comment(s)`);

    // Supersede the previous proposal so the pending review queue stays clean
    runtime.proposalStore.markStatus(proposalId, 'dismissed');
    this.broadcast({
      type: 'proposal.resolved',
      workspaceId: runtime.id,
      timestamp: new Date().toISOString(),
      proposalId,
      status: 'dismissed',
    });

    const newProposal = runtime.proposalStore.createProposal({
      targetPath: safeRel,
      proposedContent: revisedContent,
      reason: `[Revised from ${proposalId.slice(0, 12)}] ${summary}`,
      agentName: `${existing.agentName || bot.name} (Revised)`,
    });

    this.broadcast({
      type: 'proposal.created',
      workspaceId: runtime.id,
      timestamp: new Date().toISOString(),
      proposal: newProposal,
    });

    return {
      workspaceId: runtime.id,
      originalProposalId: proposalId,
      proposal: newProposal,
      summary,
    };
  }

  /**
   * Cancel an active run cleanly and broadcast `run.aborted`.
   */
  cancelRun(workspaceId: string, runId: string): CancelRunResponse {
    const run = this.activeRuns.get(runId);
    if (!run || run.workspaceId !== workspaceId) {
      return { runId, cancelled: false };
    }
    run.abortController.abort();
    for (const abortFn of Array.from(run.abortHandles)) {
      try {
        abortFn();
      } catch {
        // Ignore
      }
    }
    this.finalizeAborted(run);
    return { runId, cancelled: true };
  }

  /**
   * Execute a single prompt directly for RemoteBotGateway or WorkflowScheduler.
   */
  async executeOneShotPrompt(
    runtime: WorkspaceRuntime,
    prompt: string,
    options?: { botId?: string; contextBlock?: string }
  ): Promise<string> {
    const lang = runtime.getResolvedLang();
    const bot = resolveBotProfile(runtime.settings, options?.botId || runtime.settings.activeBotId, lang);
    const execPlan = resolveBotExecutionPlan(runtime.settings, bot, {}, {}, lang);
    const engineMode = resolveEffectiveEngineMode(
      undefined,
      execPlan.effectiveMode,
      runtime.settings.daemonBackend
    );
    const contextBlock =
      options?.contextBlock ??
      (await this.buildIsolatedContext(runtime, prompt, bot, {
        includeActive: false,
        includeGraph: execPlan.includeGraph,
        useAutoRag: execPlan.useAutoRag,
        scopeFolders: execPlan.scopeFolders,
        systemInstructionPrefix: execPlan.systemInstructionPrefix,
      }));

    const exec = this.engineExecutor(engineMode, {
      prompt,
      contextBlock,
      history: [],
      cwd: runtime.record.basePath,
      settings: execPlan.effectiveSettings,
    });
    const res = await exec.promise;
    return res.reply;
  }

  cancelAll(): void {
    for (const run of Array.from(this.activeRuns.values())) {
      this.cancelRun(run.workspaceId, run.runId);
    }
  }
}
