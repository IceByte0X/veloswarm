import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  EmptyModelResponseError,
  EngineAbortedError,
  cleanupAllBackgroundJobs,
  cleanupRunBackgroundJobs,
  cleanupWorkerBackgroundJobs,
  classifyAgentProbeError,
  collectWorktreeEdits,
  computeLineDiff,
  createWorkerWorktree,
  dispatchAnyAgent,
  extractArtifactPreview,
  getAugmentedEnv,
  isGitRepoWithHead,
  isPreviewableArtifactPath,
  listAllBots,
  normalizeRelPath,
  removeWorkerWorktree,
  resolveBotExecutionPlan,
  resolveBotProfile,
  resolveGitRepoRoot,
  setGlobalBrowserManager,
  VeloBrowserManager,
  VeloDesktopDriverClient,
  VeloSandboxManager,
  VeloTombstoneManager,
  VeloVault,
  computeTotp,
  resolveAgentAccess,
  setGlobalVaultAccessor,
  setGlobalVaultAutofillExecutor,
  hostnameMatchesDomain,
  urlHostname,
  type ArenaCandidateDiff,
  type ArenaDiffResponse,
  type ArenaFileDiff,
  type ArenaFileDiffLine,
  type ArenaInlineCommentRequest,
  type BrowserWorkerPreviewState,
  type MergeArenaWinnerResponse,
  type VaultAutofillRequest,
  type VaultAutofillResult,
  type VaultCredential,
  type VaultPendingApprovalItem,
  type VaultRiskLevel,
  type WorkerTerminalInputResponse,
  type WorkerTerminalResponse,
  type AgentHookEventRequest,
  type AgentLiveHealthInfo,
  type AgentRolePreset,
  type BroadcastFleetRequest,
  type BroadcastFleetResponse,
  type ConfirmFleetBlueprintRequest,
  type CreateFleetRunRequest,
  type CrossCritiqueFleetRequest,
  type CrossCritiqueFleetResponse,
  type DaemonWsEvent,
  type DiscoveredAgentInfo,
  type EngineRuntimeReceipt,
  type FleetArtifactPreview,
  type FleetBlueprintWorkerDraft,
  type FleetBroadcastTarget,
  type FleetCanvasLayoutMode,
  type FleetConstraintRule,
  type FleetDeliverableManifest,
  type FleetEngineUsageStat,
  type FleetMailboxKind,
  type FleetMailboxMessage,
  type FleetMissionCharter,
  type FleetPreviewSurface,
  type FleetQualityGateReport,
  type FleetRun,
  type FleetRunListResponse,
  type FleetRunStatus,
  type FleetRunStrategy,
  type FleetTeamBlueprint,
  type FleetTelemetrySummary,
  type FleetTimelineBlock,
  type FleetToolTrace,
  type FleetWorker,
  type FleetWorkerActionResponse,
  type FleetWorkerMessage,
  type FleetWorkerRoleKind,
  type HandoffFleetWorkerRequest,
  type NotifierAdapter,
  type PeerFleetMessageRequest,
  type PeerFleetMessageResponse,
  type ProposalLineComment,
  type SendFleetWorkerMessageRequest,
  type SpawnFleetWorkerRequest,
  type SwarmEngineMode,
  type SynapseBotProfile,
  type UpdateFleetCanvasRequest,
  type WorkerWorktreeHandle,
} from '@synapse/agent-core';
import {
  evaluateDeliverableQualityGate,
  formatQualityGateReceipt,
  type QualityGateExecFn,
} from './fleet-quality-gate';
import { WorkerTerminalBridge } from './pty-bridge';
import { extractFileEditsFromReply, type EngineExecutorFn } from './run-manager';
import {
  matchRecommendedSkillsForRole,
  resolveEquippedSkillPrompts,
  type IndexedSkillRecord,
} from './skill-index';
import { DaemonHttpError, type WorkspaceRuntime } from './workspace-registry';

const execFileAsync = promisify(execFile);

const ARTIFACT_READ_ONLY_TOOL_RE =
  /^(?:read|view|list|find|grep|search|glob|ls|cat|head|tail|stat|inspect|outline)(?:[_.-]|$)/i;

const ARTIFACT_PATH_IN_TEXT_RE =
  /(?:file:\/\/)?((?:[A-Za-z]:[\\/]|\/|\.\.?\/)?(?:[^\s"'`<>|*?()[\]{},;：，。！？、]+[\\/])*[^\s"'`<>|*?()[\]{},;：，。！？、]+\.(?:pptx|docx|xlsx|csv|tsv|md|html|htm|png|jpe?g|webp|svg))/gi;

function isReadOnlyArtifactTraceTool(tool: string): boolean {
  const clean = String(tool || '').trim();
  if (!clean) return false;
  return ARTIFACT_READ_ONLY_TOOL_RE.test(clean);
}

function cleanArtifactPathCandidate(raw: string): string {
  let cleaned = String(raw || '').trim();
  if (!cleaned) return '';
  cleaned = cleaned.replace(/^file:\/\//i, '');
  cleaned = cleaned.replace(/^['"`(\[<]+/, '').replace(/['"`)\]>.,;：，。！？、]+$/, '');
  return cleaned.trim();
}

function extractArtifactPathCandidatesFromText(text: string): string[] {
  const src = String(text || '');
  if (!src) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  ARTIFACT_PATH_IN_TEXT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ARTIFACT_PATH_IN_TEXT_RE.exec(src)) !== null) {
    const rawMatch = match[0];
    const matchStart = match.index;
    const prefix = src.slice(Math.max(0, matchStart - 12), matchStart);
    if (/(?:https?|wss?|data|mailto):\/\/?$/i.test(prefix) || /^(?:https?|wss?|data|mailto):/i.test(rawMatch)) {
      continue;
    }
    const candidate = cleanArtifactPathCandidate(match[1]);
    if (!candidate || !isPreviewableArtifactPath(candidate)) continue;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      results.push(candidate);
    }
    if (results.length >= 24) break;
  }
  return results;
}

function isIgnoredArtifactRelPath(relPosix: string, bridgeDir?: string): boolean {
  const normalized = normalizeRelPath(relPosix);
  if (!normalized) return true;
  const bridgeNorm = bridgeDir ? normalizeRelPath(bridgeDir).replace(/^\/+|\/+$/g, '') : '';
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return true;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg.startsWith('.')) return true;
    if (seg === 'node_modules' || seg === 'work' || seg === '_synapse_bridge') return true;
    if (i === 0 && bridgeNorm && seg === bridgeNorm) return true;
  }
  return false;
}

async function readGitHeadFile(worktreePath: string, relPath: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['show', `HEAD:${relPath}`], {
      cwd: worktreePath,
      timeout: 10_000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout;
  } catch {
    return '';
  }
}

function compactArenaDiffLines(allLines: ArenaFileDiffLine[], contextRadius = 3): ArenaFileDiffLine[] {
  if (allLines.length <= 80) return allLines;
  const keep = new Uint8Array(allLines.length);
  for (let i = 0; i < allLines.length; i += 1) {
    if (allLines[i].type !== 'ctx') {
      const start = Math.max(0, i - contextRadius);
      const end = Math.min(allLines.length - 1, i + contextRadius);
      for (let j = start; j <= end; j += 1) keep[j] = 1;
    }
  }
  const out: ArenaFileDiffLine[] = [];
  for (let i = 0; i < allLines.length; i += 1) {
    if (keep[i]) out.push(allLines[i]);
  }
  return out.length > 0 ? out : allLines.slice(0, 60);
}

function buildUnifiedDiffText(
  relPath: string,
  status: 'added' | 'modified' | 'deleted',
  lines: ArenaFileDiffLine[]
): string {
  const header = [
    status === 'added' ? '--- /dev/null' : `--- a/${relPath}`,
    status === 'deleted' ? '+++ /dev/null' : `+++ b/${relPath}`,
  ];
  const body = lines.map((line) => {
    const prefix = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
    return `${prefix}${line.text}`;
  });
  return [...header, ...body].join('\n');
}

const MAX_STORED_RUNS = 30;
const MAX_WORKERS_PER_RUN = 60;
const MAX_CONCURRENT_WORKERS = 10;
const MAX_NESTED_DEPTH = 4;
const DEFAULT_MAX_COORDINATOR_WAKES = 24;

const BUILTIN_ENGINE_LABELS: Record<string, string> = {
  agy: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
  gpt: 'GPT (OpenAI)',
  deepseek: 'DeepSeek',
  teleagent: 'TeleAgent (中国电信)',
  qwen: '千问 (Qwen)',
  cursor: 'Cursor Agent',
  workbuddy: 'WorkBuddy',
  zcode: 'ZCode (智谱)',
  opencode: 'OpenCode',
  kimi: 'Kimi',
  gemini: 'Gemini CLI',
  grok: 'Grok CLI (xAI)',
  copilot: 'GitHub Copilot',
  pi: 'Pi Coding Agent',
  kilocode: 'Kilo Code',
  trae: 'TRAE',
  qoder: 'Qoder',
  openclaw: 'OpenClaw',
  minimax: 'MiniMax',
  hermes: 'Hermes',
  muse: 'Muse',
  goose: 'Goose',
  ollama: 'Ollama',
  aider: 'Aider',
  cline: 'Cline',
  api: 'API Model',
};

function getEngineLabel(mode: string, discovered?: DiscoveredAgentInfo[]): string {
  const hit = discovered?.find((a) => a.id.toLowerCase() === mode.toLowerCase());
  if (hit) return hit.name;
  return BUILTIN_ENGINE_LABELS[mode.toLowerCase()] || mode.toUpperCase();
}

function deriveCompactRunTitle(rawTitle: string | undefined, objective: string): string {
  const explicit = String(rawTitle || '').replace(/\s+/g, ' ').trim();
  if (explicit) {
    return explicit.length > 36 ? `${explicit.slice(0, 35)}…` : explicit;
  }
  let base = String(objective || '')
    .split(/\r?\n/)[0]
    .replace(/\s+/g, ' ')
    .trim();
  // Strip spoken/conversational filler prefixes so auto-titles stay crisp
  base = base
    .replace(/^(?:请你|请帮我|帮我|帮忙|我想|我需要|麻烦|麻烦帮我|对了[，,\s]*)/, '')
    .replace(/^(?:分析一下|看一下|查一下|研究一下|整理一下|帮我分析一下)\s*/, '')
    .trim();
  if (!base) base = String(objective || '').replace(/\s+/g, ' ').trim();
  // Cut at first sentence/clause punctuation if already informative
  const clause = base.split(/[。！？!?;；]/)[0]?.trim() || base;
  const picked = clause.length >= 6 ? clause : base;
  if (!picked) return '多 Agent 任务';
  return picked.length > 22 ? `${picked.slice(0, 21)}…` : picked;
}

export interface FleetManagerOptions {
  broadcast: (event: DaemonWsEvent) => void;
  notifier?: NotifierAdapter;
  engineExecutor?: EngineExecutorFn;
  getDaemonEndpoint?: () => { url: string; token: string } | null;
  getDiscoveredAgents?: () => DiscoveredAgentInfo[];
  onAgentHealthObserved?: (agentId: string, info: AgentLiveHealthInfo) => void;
  getVisibleWorkspaces?: () => Array<{ name: string; kind: string; basePath: string }>;
  getWorkspaceSkills?: (rt: WorkspaceRuntime) => Promise<{ skills: IndexedSkillRecord[]; indexedAt: string }>;
  /** Injected browser runtime (tests pass a mock-backed manager) */
  browserManager?: VeloBrowserManager;
  /** Injected sandbox runtime (tests pass a mock-backed manager) */
  sandboxManager?: VeloSandboxManager;
  /** Injected desktop driver (tests pass a mock-backed driver) */
  desktopDriver?: VeloDesktopDriverClient;
  /** Injected tombstone scheduler (tests can configure small pool caps or temp stateDir) */
  tombstoneManager?: VeloTombstoneManager;
  /** Override state dir for persisted tombstone snapshots (default ~/.synapse-agent) */
  stateDir?: string;
  /** Idle delay before auto-tombstoning a needs_you worker (default 60000ms) */
  needsYouTombstoneDelayMs?: number;
  /** Injected credential vault (daemon-owned, encrypted at rest) */
  vault?: VeloVault;
  /** Injectable shell runner for deterministic quality-gate verifyCommands in tests */
  qualityGateExecCommand?: QualityGateExecFn;
}

interface PersistedFleetFile {
  version: number;
  runs: FleetRun[];
}

interface FleetStructuredAction {
  action:
    | 'spawn'
    | 'message'
    | 'ask'
    | 'reply'
    | 'handoff'
    | 'escalate_human'
    | 'layout'
    | 'complete'
    | 'set_manifest'
    | 'propose_blueprint';
  role?: string;
  roleKind?: FleetWorkerRoleKind;
  equippedSkills?: string[];
  scopeFolders?: string[];
  engineReason?: string;
  title?: string;
  objective?: string;
  engineMode?: string;
  botId?: string;
  dependsOn?: string[];
  to?: string;
  message?: string;
  subject?: string;
  question?: string;
  options?: string[];
  target?: 'coordinator' | 'human';
  messageId?: string;
  answer?: string;
  targetEngineMode?: string;
  instruction?: string;
  layout?: FleetCanvasLayoutMode;
  canvasLayout?: FleetCanvasLayoutMode;
  reason?: string;
  summary?: string;
  interrupt?: boolean;
  deliverableManifest?: FleetDeliverableManifest;
  workers?: Array<{
    id?: string;
    role?: string;
    title?: string;
    roleKind?: FleetWorkerRoleKind;
    engineMode?: string;
    engineReason?: string;
    equippedSkills?: string[];
    scopeFolders?: string[];
    objective?: string;
    dependsOn?: string[];
    botId?: string;
  }>;
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function sanitizeEngine(raw: unknown, fallback: SwarmEngineMode = 'agy'): SwarmEngineMode {
  const s = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '');
  if (!s || s === 'fbp') return fallback;
  return s as SwarmEngineMode;
}

function sanitizeCanvasLayout(raw: unknown): FleetCanvasLayoutMode | undefined {
  const v = String(raw || '').trim().toLowerCase();
  if (
    v === 'hub-spoke' ||
    v === 'pipeline' ||
    v === 'arena' ||
    v === 'war-room' ||
    v === 'constellation'
  ) {
    return v;
  }
  return undefined;
}

function defaultLayoutForStrategy(strategy: FleetRunStrategy): {
  layout: FleetCanvasLayoutMode;
  reason: string;
} {
  if (strategy === 'arena') {
    return { layout: 'arena', reason: '多模型在独立 Git Worktree 中并行实现，支持逐文件 Diff 审阅、行内批注与采纳合并' };
  }
  if (strategy === 'fanout') {
    return { layout: 'constellation', reason: '多引擎并行协同，自动采用「星团球形」聚焦布局，悬停任意角色高亮关联网络' };
  }
  if (strategy === 'bots') {
    return { layout: 'constellation', reason: '多专职助手协同，采用环形布局展示角色分工' };
  }
  if (strategy === 'role-squad') {
    return { layout: 'war-room', reason: '同引擎多角色协同（总指挥/前后端/测试/审查），采用网格矩阵布局' };
  }
  if (strategy === 'coordinator') {
    return { layout: 'hub-spoke', reason: '主控 Coordinator 统筹多子 Agent，自动采用「星型辐射」拓扑布局' };
  }
  return { layout: 'constellation', reason: '自由星团画布，支持拖拽任意摆放与动态连线' };
}

function resolveDefaultEngine(runtime: WorkspaceRuntime): SwarmEngineMode {
  const mode = runtime.settings.engineMode;
  if (mode === 'fbp') {
    return sanitizeEngine(runtime.settings.daemonBackend, 'agy');
  }
  return sanitizeEngine(mode, 'agy');
}

function resolveDaemonCliHint(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidate = path.resolve(here, 'daemon.mjs');
    if (fs.existsSync(candidate)) return `node "${candidate}"`;
  } catch {
    // ignore
  }
  return 'node packages/agent-daemon/dist/daemon.mjs';
}

function escapePosixDoubleQuoted(value: string): string {
  return value.replace(/(["\\$`])/g, '\\$1');
}

function resolveVeloToolScriptPath(): string | null {
  const candidates: string[] = [];
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.resolve(here, 'velo-tool.mjs'));
    candidates.push(path.resolve(here, '..', 'dist', 'velo-tool.mjs'));
  } catch {
    // ignore
  }
  if (process.argv[1]) {
    try {
      candidates.push(path.resolve(path.dirname(process.argv[1]), 'velo-tool.mjs'));
    } catch {
      // ignore
    }
  }
  candidates.push(path.resolve(process.cwd(), 'packages', 'agent-daemon', 'dist', 'velo-tool.mjs'));
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function parseNeedsYouSignal(
  reply: string
): { question: string; options?: string[]; toCoordinator?: boolean } | null {
  const trimmed = String(reply || '').trim();
  if (!trimmed) return null;

  const fenceMatch = trimmed.match(/```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
  if (candidate.startsWith('{') && candidate.endsWith('}')) {
    try {
      const obj = JSON.parse(candidate) as Record<string, unknown>;
      const ny = obj.needsYou;
      if (ny && typeof ny === 'object') {
        const rec = ny as Record<string, unknown>;
        const q = String(rec.question || '').trim();
        if (q) {
          const opts = Array.isArray(rec.options)
            ? rec.options.map((x) => String(x || '').trim()).filter(Boolean)
            : undefined;
          return { question: q, options: opts && opts.length > 0 ? opts : undefined };
        }
      }
    } catch {
      // ignore non-JSON
    }
  }

  const tagMatch = trimmed.match(/\[NEEDS_YOU\]\s*([\s\S]+)/i);
  if (tagMatch && tagMatch[1]) {
    const body = tagMatch[1].trim();
    const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const optLineIdx = lines.findIndex((l) => /^options?\s*[:：]/i.test(l));
    let options: string[] | undefined;
    if (optLineIdx >= 0) {
      const rawOpts = lines[optLineIdx].replace(/^options?\s*[:：]/i, '').trim();
      options = rawOpts
        .split(/[|｜,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      lines.splice(optLineIdx, 1);
    }
    const question = lines.join(' ').trim();
    if (question) {
      return { question, options: options && options.length > 0 ? options : undefined };
    }
  }

  return null;
}

const VALID_FLEET_ACTIONS = new Set([
  'spawn',
  'message',
  'ask',
  'reply',
  'handoff',
  'escalate_human',
  'layout',
  'complete',
  'set_manifest',
  'propose_blueprint',
]);

function extractValidFleetActions(parsed: unknown): FleetStructuredAction[] {
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).actions)
    ? ((parsed as Record<string, unknown>).actions as unknown[])
    : parsed && typeof parsed === 'object'
    ? [parsed]
    : [];
  const out: FleetStructuredAction[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const act = String(rec.action || '').trim().toLowerCase();
    if (VALID_FLEET_ACTIONS.has(act)) {
      out.push({
        ...(rec as unknown as FleetStructuredAction),
        action: act as FleetStructuredAction['action'],
      });
    }
  }
  return out;
}

function tryParseJsonFragment(raw: string): FleetStructuredAction[] {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return [];
  const attempts: string[] = [trimmed];
  const arrStart = trimmed.indexOf('[');
  const arrEnd = trimmed.lastIndexOf(']');
  if (arrStart >= 0 && arrEnd > arrStart) {
    attempts.push(trimmed.slice(arrStart, arrEnd + 1));
  }
  const objStart = trimmed.indexOf('{');
  const objEnd = trimmed.lastIndexOf('}');
  if (objStart >= 0 && objEnd > objStart) {
    attempts.push(trimmed.slice(objStart, objEnd + 1));
  }
  for (const candidate of attempts) {
    try {
      const parsed = JSON.parse(candidate);
      const extracted = extractValidFleetActions(parsed);
      if (extracted.length > 0) return extracted;
    } catch {
      // Try next candidate
    }
  }
  return [];
}

/**
 * Extract structured `fleet-actions` blocks emitted by Coordinator or Worker agents.
 * Supports:
 * - Standard ```fleet-actions ... ``` fenced blocks
 * - Domestic LLM native XML tags: <tool_call>fleet-actions<param_key>[...]</param_value></tool_call>
 * - Generic ```json ... ``` blocks whose top-level payload contains valid fleet `action` items
 */
export function parseFleetActionsFromReply(rawReply: string): {
  actions: FleetStructuredAction[];
  cleanText: string;
  suspectedUnparsedAction: boolean;
} {
  const actions: FleetStructuredAction[] = [];
  let cleanText = String(rawReply || '');

  // 1. Standard ```fleet-actions fenced blocks
  const fleetFenceRegex = /```fleet-actions\s*\r?\n([\s\S]*?)\r?\n\s*```/gi;
  let match: RegExpExecArray | null;
  while ((match = fleetFenceRegex.exec(rawReply)) !== null) {
    const extracted = tryParseJsonFragment(match[1]);
    if (extracted.length > 0) {
      actions.push(...extracted);
      cleanText = cleanText.replace(match[0], '').trim();
    }
  }

  // 2. XML tool_call variants (<tool_call>fleet-actions...<param_key>[...]</param_value></tool_call>)
  const xmlToolRegex = /<tool_call\b[^>]*>[\s\S]*?fleet-actions[\s\S]*?<\/tool_call>/gi;
  while ((match = xmlToolRegex.exec(rawReply)) !== null) {
    const inner = match[0]
      .replace(/^<tool_call\b[^>]*>/i, '')
      .replace(/<\/tool_call>$/i, '')
      .replace(/<\/?(?:param_key|param_value|parameter|function)[^>]*>/gi, '\n');
    const extracted = tryParseJsonFragment(inner);
    if (extracted.length > 0) {
      actions.push(...extracted);
      cleanText = cleanText.replace(match[0], '').trim();
    }
  }

  // 3. Generic ```json fenced blocks containing valid fleet action objects/arrays (only if none matched yet)
  if (actions.length === 0) {
    const jsonFenceRegex = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n\s*```/gi;
    while ((match = jsonFenceRegex.exec(rawReply)) !== null) {
      if (/^```fleet-actions/i.test(match[0])) continue;
      const extracted = tryParseJsonFragment(match[1]);
      if (extracted.length > 0) {
        actions.push(...extracted);
        cleanText = cleanText.replace(match[0], '').trim();
      }
    }
  }

  const suspectedUnparsedAction =
    actions.length === 0 &&
    (/<tool_call\b/i.test(rawReply) ||
      /```\s*fleet-actions\b/i.test(rawReply) ||
      /\bfleet-actions\b[\s\S]{0,160}(?:\[|\{|<param)/i.test(rawReply) ||
      /"action"\s*:\s*"(?:spawn|message|ask|reply|handoff|escalate_human|layout|complete)"/i.test(rawReply));

  // Strip any leftover empty XML wrapper artifacts from cleanText if actions were parsed
  if (actions.length > 0) {
    cleanText = cleanText.replace(/<\/?tool_call[^>]*>/gi, '').trim();
  }

  return {
    actions,
    cleanText: cleanText || rawReply.trim(),
    suspectedUnparsedAction,
  };
}

function formatBytesHuman(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${bytes}B`;
}

function formatRuntimeReceiptLine(
  receipt: EngineRuntimeReceipt | undefined,
  roleKind: FleetWorkerRoleKind | undefined,
  fallbackToolCount: number
): string {
  if (!receipt) {
    if (roleKind === 'execute_ops' || roleKind === 'implement') {
      return `[RUNTIME RECEIPT] tools=${fallbackToolCount}, writtenFiles=[UNTRACKED], failedCmds=0`;
    }
    return '';
  }
  const filesStr =
    receipt.writtenFiles.length > 0
      ? receipt.writtenFiles
          .map((f) => `${f.path} (${f.exists ? formatBytesHuman(f.bytes) : 'MISSING'})`)
          .join(', ')
      : roleKind === 'execute_ops' || roleKind === 'implement'
      ? 'NONE'
      : 'none';
  const extras: string[] = [];
  if (receipt.timedOutCmds > 0) extras.push(`timedOutCmds=${receipt.timedOutCmds}`);
  if (receipt.backgroundJobsStarted > 0) extras.push(`bgJobs=${receipt.backgroundJobsStarted}`);
  if (receipt.extras && receipt.extras.length > 0) extras.push(...receipt.extras);
  return `[RUNTIME RECEIPT] tools=${receipt.toolCalls}, writtenFiles=[${filesStr}], failedCmds=${receipt.failedCmds}${
    extras.length > 0 ? `, ${extras.join(', ')}` : ''
  }`;
}

function isQaRejectionVerdict(text: string): boolean {
  const s = String(text || '');
  if (!s.trim()) return false;
  // Avoid false-positives like "无 FAIL" / "0 FAIL" / "已通过" when paired with explicit PASS conclusion
  if (/(?:最终结论|验收结论|结论|verdict)\s*[:：]\s*(?:PASS|通过|放行)/i.test(s)) {
    return false;
  }
  return /\bFAIL\b|\bCONDITIONAL\b|不通过|打回|驳回|阻断|\bP0\b/i.test(s);
}

function sanitizeRoleKind(raw: unknown): FleetWorkerRoleKind | undefined {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'research' || v === 'execute_ops' || v === 'implement' || v === 'verify') {
    return v;
  }
  return undefined;
}

function inferWorkerRoleKind(
  role: string,
  title: string,
  objective: string,
  explicit?: FleetWorkerRoleKind
): FleetWorkerRoleKind {
  const clean = sanitizeRoleKind(explicit);
  if (clean) return clean;
  const text = `${role} ${title} ${objective}`.toLowerCase();
  if (/验收|复核|校验|审查|测试|qa|verify|verifier|critic|review|audit|复盘/i.test(text)) {
    return 'verify';
  }
  if (/下载|监控|执行|运维|部署|采集|抓取|安装|取证|验证复现|ops|download|monitor|deploy|run/i.test(text)) {
    return 'execute_ops';
  }
  if (/开发|编码|重构|实现|前端|后端|脚本|撰稿|写作|implement|code|engineer|frontend|backend/i.test(text)) {
    return 'implement';
  }
  if (/调研|搜寻|侦察|测绘|分析|排查|研究|资料|情报|research|recon|discover|analyst|survey/i.test(text)) {
    return 'research';
  }
  return 'implement';
}

function sanitizeDeliverableManifest(
  raw?: FleetDeliverableManifest
): FleetDeliverableManifest | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const cleanList = (arr: unknown, max: number): string[] | undefined => {
    if (!Array.isArray(arr)) return undefined;
    const items = Array.from(
      new Set(arr.map((s) => String(s || '').trim()).filter(Boolean))
    ).slice(0, max);
    return items.length > 0 ? items : undefined;
  };
  const allowedFiles = cleanList(raw.allowedFiles, 40);
  const forbiddenTempPatterns = cleanList(raw.forbiddenTempPatterns, 20);
  const requiredAssets = cleanList(raw.requiredAssets, 40);
  const verifyCommands = cleanList(raw.verifyCommands, 6);
  const outputDir =
    typeof raw.outputDir === 'string' && raw.outputDir.trim()
      ? raw.outputDir.trim().replace(/^\/+/, '').replace(/\/+$/, '')
      : undefined;
  const maxAutoRetries =
    typeof raw.maxAutoRetries === 'number' && Number.isFinite(raw.maxAutoRetries)
      ? Math.max(0, Math.min(5, Math.floor(raw.maxAutoRetries)))
      : undefined;
  let writingStyle: FleetDeliverableManifest['writingStyle'] | undefined;
  if (raw.writingStyle && typeof raw.writingStyle === 'object') {
    const antiAiTone =
      typeof raw.writingStyle.antiAiTone === 'boolean' ? raw.writingStyle.antiAiTone : undefined;
    const maxBoldLabelListRatio =
      typeof raw.writingStyle.maxBoldLabelListRatio === 'number' &&
      Number.isFinite(raw.writingStyle.maxBoldLabelListRatio) &&
      raw.writingStyle.maxBoldLabelListRatio > 0 &&
      raw.writingStyle.maxBoldLabelListRatio <= 1
        ? raw.writingStyle.maxBoldLabelListRatio
        : undefined;
    const minDocLines =
      typeof raw.writingStyle.minDocLines === 'number' &&
      Number.isFinite(raw.writingStyle.minDocLines) &&
      raw.writingStyle.minDocLines > 0
        ? Math.min(5000, Math.floor(raw.writingStyle.minDocLines))
        : undefined;
    const forbiddenPhrases = cleanList(raw.writingStyle.forbiddenPhrases, 30);
    if (
      antiAiTone !== undefined ||
      maxBoldLabelListRatio !== undefined ||
      minDocLines !== undefined ||
      forbiddenPhrases
    ) {
      writingStyle = {
        antiAiTone,
        maxBoldLabelListRatio,
        minDocLines,
        forbiddenPhrases,
      };
    }
  }
  if (
    !allowedFiles &&
    !forbiddenTempPatterns &&
    !requiredAssets &&
    !verifyCommands &&
    !outputDir &&
    maxAutoRetries === undefined &&
    !writingStyle
  ) {
    return undefined;
  }
  return {
    allowedFiles,
    forbiddenTempPatterns,
    requiredAssets,
    writingStyle,
    verifyCommands,
    maxAutoRetries,
    outputDir,
  };
}

function sanitizeMissionCharter(raw?: FleetMissionCharter): FleetMissionCharter | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const description = typeof raw.description === 'string' && raw.description.trim() ? raw.description.trim() : undefined;
  const deliverables = Array.isArray(raw.deliverables)
    ? raw.deliverables.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 20)
    : undefined;
  const deliverableManifest = sanitizeDeliverableManifest(raw.deliverableManifest);
  const constraints: FleetConstraintRule[] | undefined = Array.isArray(raw.constraints)
    ? raw.constraints
        .filter((c) => c && typeof c.text === 'string' && c.text.trim())
        .map((c) => ({
          type: (c.type === 'allow' ? 'allow' : 'deny') as 'allow' | 'deny',
          text: c.text.trim(),
        }))
        .slice(0, 30)
    : undefined;
  const referenceFiles = Array.isArray(raw.referenceFiles)
    ? raw.referenceFiles.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 20)
    : undefined;
  const sourceRunIds = Array.isArray(raw.sourceRunIds)
    ? raw.sourceRunIds.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 5)
    : undefined;
  const fallbackEngines = Array.isArray(raw.fallbackEngines)
    ? Array.from(new Set(raw.fallbackEngines.map((e) => sanitizeEngine(e)).filter(Boolean))).slice(0, 5)
    : undefined;
  const timeoutMinutes =
    typeof raw.timeoutMinutes === 'number' && Number.isFinite(raw.timeoutMinutes) && raw.timeoutMinutes > 0
      ? Math.min(480, Math.floor(raw.timeoutMinutes))
      : undefined;
  const maxCoordinatorWakes =
    typeof raw.maxCoordinatorWakes === 'number' && Number.isFinite(raw.maxCoordinatorWakes) && raw.maxCoordinatorWakes > 0
      ? Math.min(60, Math.max(4, Math.floor(raw.maxCoordinatorWakes)))
      : undefined;
  const verifierRequired = typeof raw.verifierRequired === 'boolean' ? raw.verifierRequired : undefined;
  const templateId = typeof raw.templateId === 'string' && raw.templateId.trim() ? raw.templateId.trim() : undefined;

  if (
    !description &&
    !deliverables?.length &&
    !deliverableManifest &&
    !constraints?.length &&
    !referenceFiles?.length &&
    !sourceRunIds?.length &&
    !fallbackEngines?.length &&
    !timeoutMinutes &&
    !maxCoordinatorWakes &&
    verifierRequired === undefined &&
    !templateId
  ) {
    return undefined;
  }
  return {
    description,
    deliverables: deliverables?.length ? deliverables : undefined,
    deliverableManifest,
    constraints: constraints?.length ? constraints : undefined,
    referenceFiles: referenceFiles?.length ? referenceFiles : undefined,
    sourceRunIds: sourceRunIds?.length ? sourceRunIds : undefined,
    fallbackEngines: fallbackEngines?.length ? fallbackEngines : undefined,
    timeoutMinutes,
    verifierRequired,
    maxCoordinatorWakes,
    templateId,
  };
}

function isFailoverEligibleError(errMsg: string): boolean {
  const s = String(errMsg || '');
  return /Verification\s+Required|VALIDATION_REQUIRED|Quota\s+exceeded|Individual\s+quota\s+reached|quota\s+reached|usage\s+limit\s+reached|hit\s+your\s+limit|Resets\s+in\s+\d+[hms]|upgrade\s+your\s+subscription|RESOURCE_EXHAUSTED|Rate\s+limit|Too\s+Many\s+Requests|Unauthorized|Authentication\s+required|Invalid\s+API\s+key|Insufficient\s+(?:quota|balance|credits)|credit\s+balance\s+is\s+too\s+low|out\s+of\s+credits|EmptyModelResponseError|返回空响应|empty response|安全验证|配额或频控受限|额度已耗尽|鉴权失败|鉴权或额度受限|执行中断|安全策略过滤|安全策略拦截|blocked by content safety|Prohibited Use Policy|sensitive words|violate Google|Output retries exhausted|agent executor error|CLI 执行异常|CLI 退出码|无响应（超时|未检测到 .* CLI|无法连接到|\baborted\b|ERR_STREAM_PREMATURE_CLOSE|ENOENT|ETIMEDOUT|EPIPE|ECONNREFUSED|ECONNRESET|socket hang up|Premature close|socket idle timeout|504|503|502|429|403/i.test(
    s
  );
}

function detectEngineAuthOrRuntimeBanner(rawReply: string, engineLabel: string): string | null {
  const trimmed = String(rawReply || '').trim();
  if (!trimmed) return null;
  const execErrMatch = trimmed.match(
    /(?:agent executor error:\s*[^\n]+(?:\nOutput retries exhausted after \d+ attempts)?|A response attempt was blocked by content safety filters:[^\n]+|Output retries exhausted after \d+ attempts)/i
  );
  if (execErrMatch) {
    return `${engineLabel} 执行中断（安全策略过滤或重试耗尽）：${execErrMatch[0].replace(/\s+/g, ' ').slice(0, 220)}`;
  }
  if (trimmed.length > 420) return null;
  if (
    /^(?:Error[:\s]*)?(?:Failed to authenticate\.?\s*API Error:\s*(?:401|403)|Verification\s+Required|Error\s+Verification\s+Required|Further action is required to use Antigravity|VALIDATION_REQUIRED)\b/i.test(
      trimmed
    ) ||
    (trimmed.length < 180 && /\bVerification\s+Required\b|VALIDATION_REQUIRED/i.test(trimmed))
  ) {
    return `${engineLabel} 账号触发安全验证（${trimmed.slice(0, 120)}），当前无法推理。请完成该工具账号验证，或切换至其他可用引擎重试。`;
  }
  if (
    /\b(?:Individual\s+quota\s+reached|quota\s+reached|usage\s+limit\s+reached|You'?ve\s+hit\s+your\s+limit|exceeded\s+your\s+current\s+quota|credit\s+balance\s+is\s+too\s+low|out\s+of\s+credits)\b/i.test(
      trimmed
    ) ||
    (trimmed.length < 220 && /Resets\s+in\s+\d+[hms]|upgrade\s+your\s+subscription/i.test(trimmed))
  ) {
    return `${engineLabel} 额度已耗尽（${trimmed.slice(0, 160)}），禁止误标为已完成。请等待重置、更换账号或切换其他可用引擎。`;
  }
  if (
    /^(?:Error[:\s]*)?(?:Unauthorized|Authentication\s+required|Invalid\s+API\s+key|Not\s+logged\s+in|Login\s+required|Quota\s+exceeded|Rate\s+limit\s+exceeded|Insufficient\s+(?:quota|balance|credits))\b/i.test(
      trimmed
    )
  ) {
    return `${engineLabel} 鉴权或额度受限（${trimmed.slice(0, 140)}），请检查登录态/额度或切换引擎。`;
  }
  return null;
}

function parseCoordinatorPlan(
  rawReply: string,
  objective: string,
  defaultEngine: SwarmEngineMode
): Array<{
  role: string;
  title: string;
  objective: string;
  engineMode: SwarmEngineMode;
  botId?: string;
  dependsOnTitles?: string[];
}> {
  const trimmed = String(rawReply || '').trim();
  const fenceMatch = trimmed.match(/```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
  let parsed: unknown = null;
  if (candidate.startsWith('[') || candidate.startsWith('{')) {
    try {
      parsed = JSON.parse(candidate);
    } catch {
      parsed = null;
    }
  }

  const arr = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).workers)
    ? ((parsed as Record<string, unknown>).workers as unknown[])
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).subtasks)
    ? ((parsed as Record<string, unknown>).subtasks as unknown[])
    : [];

  const specs: Array<{
    role: string;
    title: string;
    objective: string;
    engineMode: SwarmEngineMode;
    botId?: string;
    dependsOnTitles?: string[];
  }> = [];

  for (let i = 0; i < Math.min(arr.length, 4); i += 1) {
    const item = arr[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const role = String(rec.role || `Worker ${i + 1}`).trim();
    const title = String(rec.title || role).trim();
    const obj = String(rec.objective || objective).trim();
    const engineMode = sanitizeEngine(rec.engineMode, defaultEngine);
    const botId = typeof rec.botId === 'string' && rec.botId.trim() ? rec.botId.trim() : undefined;
    const dependsOnTitles = Array.isArray(rec.dependsOn)
      ? rec.dependsOn.map((d) => String(d || '').trim()).filter(Boolean)
      : undefined;
    specs.push({ role, title, objective: obj, engineMode, botId, dependsOnTitles });
  }

  if (specs.length > 0) return specs;

  return [
    {
      role: 'Stage-1 Discovery & Research Specialist',
      title: '先遣调研与核验员',
      objective: `仅执行第一阶段只读调研与客观核验（严禁擅自执行下载、安装或写盘副作用操作），围绕目标查清真实事实、可行方案与风险并回报总指挥：${objective}`,
      engineMode: defaultEngine,
    },
  ];
}

function formatPeerMailBanner(mail: FleetMailboxMessage): string {
  const sep = '─'.repeat(48);
  return [
    sep,
    `[INCOMING AGENT MAIL · ${mail.kind.toUpperCase()}]`,
    `From: ${mail.fromLabel} (${mail.fromId})`,
    `Subject: ${mail.subject}`,
    `MessageId: ${mail.id}`,
    sep,
    mail.body,
    mail.options && mail.options.length > 0 ? `Options: ${mail.options.join(' | ')}` : '',
    sep,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Orca-inspired Autonomous Multi-Agent Fleet Orchestration Engine.
 * Supports:
 * - First-class living Coordinator Agent (with monitoring state & event-driven push-wakeup)
 * - Dual-channel agent self-orchestration (CLI/MCP tools + universal `fleet-actions` JSON blocks)
 * - Peer-to-peer Agent-to-Agent messaging with queued mailbox delivery & automatic wakeup
 * - Coordinator autonomous Q&A vs human Needs-You escalation
 * - Isolated Git worktrees auto-funneling edits into Diff proposals
 */
export class FleetManager {
  private readonly broadcast: (event: DaemonWsEvent) => void;
  private readonly stateDir: string;
  private readonly notifier?: NotifierAdapter;
  private readonly customEngineExecutor?: EngineExecutorFn;
  private readonly getDaemonEndpoint?: () => { url: string; token: string } | null;
  private readonly getDiscoveredAgents?: () => DiscoveredAgentInfo[];
  private readonly onAgentHealthObserved?: (agentId: string, info: AgentLiveHealthInfo) => void;
  private readonly qualityGateExecCommand?: QualityGateExecFn;
  private readonly getVisibleWorkspaces?: () => Array<{ name: string; kind: string; basePath: string }>;
  private readonly getWorkspaceSkills?: (
    rt: WorkspaceRuntime
  ) => Promise<{ skills: IndexedSkillRecord[]; indexedAt: string }>;
  readonly sandboxManager: VeloSandboxManager;
  readonly desktopDriver: VeloDesktopDriverClient;
  readonly browserManager: VeloBrowserManager;
  readonly tombstoneManager: VeloTombstoneManager;
  readonly vault: VeloVault;
  readonly terminalBridge = new WorkerTerminalBridge();
  private readonly retainedArenaWorktrees = new Map<
    string,
    { repoRoot: string; worktreePath: string; runId: string; workerId: string }
  >();
  private readonly needsYouTombstoneDelayMs: number;
  private readonly needsYouTombstoneTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly cache = new Map<string, FleetRun[]>();
  private readonly activeControllers = new Map<string, { abort: () => void }>();
  private readonly pendingWorkerWakeups = new Map<string, string[]>();
  /** Workers currently under human takeover: their next LLM auto turn is paused. */
  private readonly takeoverPausedWorkerIds = new Map<
    string,
    { runId: string; wasWorking: boolean; wasNeedsYou: boolean }
  >();
  /** Per-worker throttled sandbox screenshot cache so repeat/first-frame preview calls never drop to null. */
  private readonly sandboxThumbCache = new Map<
    string,
    { atMs: number; thumbnail: { dataUrl: string; capturedAt: string } | null }
  >();
  private readonly pendingCoordinatorNotices = new Map<string, string[]>();
  private readonly unparsedProtocolRetries = new Map<string, number>();
  private readonly coordinatorDeadlockReminders = new Map<string, number>();
  private readonly emptyResponseRetries = new Map<string, number>();
  private readonly turnAttemptedEngines = new Map<string, Set<string>>();
  /** workerId -> runtime/run bookkeeping for vault blind-fill requests */
  private readonly workerRunIndex = new Map<string, { runtime: WorkspaceRuntime; runId: string }>();
  /** workerId -> monotonic turn generation counter so a superseded/aborted turn can NEVER overwrite a newer turn's status or tear down its browser/index */
  private readonly workerTurnSeq = new Map<string, number>();
  /** pending autofill approvals awaiting a human decision */
  private readonly pendingVaultAutofills = new Map<string, {
    requestId: string;
    runtime: WorkspaceRuntime;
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
    mailboxMessageId?: string;
    passwordSelector?: string;
    totpSelector?: string;
    createdAtMs: number;
  }>();
  private completionSeqCounter = 0;
  private closed = false;

  constructor(options: FleetManagerOptions) {
    this.broadcast = options.broadcast;
    this.notifier = options.notifier;
    this.customEngineExecutor = options.engineExecutor;
    this.getDaemonEndpoint = options.getDaemonEndpoint;
    this.getDiscoveredAgents = options.getDiscoveredAgents;
    this.onAgentHealthObserved = options.onAgentHealthObserved;
    this.qualityGateExecCommand = options.qualityGateExecCommand;
    this.getVisibleWorkspaces = options.getVisibleWorkspaces;
    this.getWorkspaceSkills = options.getWorkspaceSkills;
    this.sandboxManager = options.sandboxManager ?? new VeloSandboxManager();
    this.desktopDriver = options.desktopDriver ?? new VeloDesktopDriverClient();
    this.browserManager = options.browserManager ?? new VeloBrowserManager();
    this.needsYouTombstoneDelayMs = Math.max(50, options.needsYouTombstoneDelayMs ?? 60_000);
    // Engine-side browser_* tools resolve sessions through this process-wide handle.
    setGlobalBrowserManager(this.browserManager);
    const stateDir = options.stateDir || path.join(os.homedir(), '.synapse-agent');
    this.stateDir = stateDir;
    this.ensureVeloToolShim();
    this.tombstoneManager =
      options.tombstoneManager ??
      new VeloTombstoneManager({
        browserManager: this.browserManager,
        sandboxManager: this.sandboxManager,
        stateDir,
        maxActiveBrowsers: 4,
        maxActiveSandboxes: 4,
        isEvictable: (workerId) => {
          if (this.takeoverPausedWorkerIds.has(workerId)) return false;
          const idx = this.workerRunIndex.get(workerId);
          if (!idx) return true;
          try {
            const run = this.findRunOrThrow(idx.runtime, idx.runId);
            const w = run.workers.find((item) => item.id === workerId);
            if (!w) return true;
            return w.status === 'idle' || w.status === 'monitoring' || w.status === 'done' || w.status === 'needs_you';
          } catch {
            return true;
          }
        },
        onStateChange: (workerId, _runId, state) => {
          const idx = this.workerRunIndex.get(workerId);
          if (!idx) return;
          try {
            const run = this.findRunOrThrow(idx.runtime, idx.runId);
            const w = run.workers.find((item) => item.id === workerId);
            if (!w) return;
            w.resourceState = state;
            this.emitWorkerUpdated(idx.runtime, run, w);
          } catch {
            // run/worker may already be deleted
          }
        },
      });
    this.vault = options.vault ?? new VeloVault({ filePath: path.join(stateDir, 'velo-vault.enc') });
    // Engine-side vault tools resolve the unlocked vault through this accessor.
    // The accessor returns null while locked so no plaintext is ever reachable.
    setGlobalVaultAccessor(() => (this.vault.isUnlocked ? this.vault : null));
    // Blind-fill executor: daemon-local decrypt + direct browser injection,
    // never routed through the LLM context.
    setGlobalVaultAutofillExecutor((req) => this.requestVaultAutofill(req));
  }

  private ensureVeloToolShim(): string | null {
    const scriptPath = resolveVeloToolScriptPath();
    if (!scriptPath) return null;
    try {
      const binDir = path.join(this.stateDir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const shimPath = path.join(binDir, 'velo-tool');
      const shimContent = `#!/bin/sh\nexec "${escapePosixDoubleQuoted(process.execPath)}" "${escapePosixDoubleQuoted(scriptPath)}" "$@"\n`;
      let shouldWrite = true;
      if (fs.existsSync(shimPath)) {
        try {
          if (fs.readFileSync(shimPath, 'utf-8') === shimContent) {
            shouldWrite = false;
          }
        } catch {
          shouldWrite = true;
        }
      }
      if (shouldWrite) {
        fs.writeFileSync(shimPath, shimContent, { encoding: 'utf-8', mode: 0o755 });
      }
      try {
        fs.chmodSync(shimPath, 0o755);
      } catch {
        // ignore chmod failures on non-POSIX filesystems
      }
      if (process.platform === 'win32') {
        const cmdPath = path.join(binDir, 'velo-tool.cmd');
        const cmdContent = `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`;
        if (!fs.existsSync(cmdPath) || fs.readFileSync(cmdPath, 'utf-8') !== cmdContent) {
          fs.writeFileSync(cmdPath, cmdContent, 'utf-8');
        }
      }
      return binDir;
    } catch {
      return null;
    }
  }

  private isCliWorkerEngine(engineMode: SwarmEngineMode): boolean {
    const id = String(engineMode || '').trim().toLowerCase();
    const discovered = this.getDiscoveredAgents?.() || [];
    const info = discovered.find((a) => a.id.toLowerCase() === id);
    if (info && info.driver === 'api-provider' && (info.apiBaseUrl || info.apiKey || info.defaultModel)) {
      return false;
    }
    if (id === 'agy' || id === 'claude' || id === 'codex') return true;
    if (info && (info.driver === 'generic-cli' || info.driver === 'native-cli') && info.tier === 'cli-ready') {
      return true;
    }
    return false;
  }

  private runAgentExecutor(
    agentId: SwarmEngineMode,
    req: Parameters<EngineExecutorFn>[1],
    callbacks?: Parameters<EngineExecutorFn>[2],
    modelOverride?: string
  ) {
    if (this.customEngineExecutor) {
      return this.customEngineExecutor(agentId as Parameters<EngineExecutorFn>[0], req, callbacks);
    }
    return dispatchAnyAgent(agentId, req, callbacks, this.getDiscoveredAgents?.() || [], modelOverride);
  }

  private getStorePath(runtime: WorkspaceRuntime): string {
    return path.join(runtime.record.basePath, runtime.record.bridgeDir, 'fleet-runs.json');
  }

  private loadRuns(runtime: WorkspaceRuntime): FleetRun[] {
    const cached = this.cache.get(runtime.id);
    if (cached) return cached;

    const filePath = this.getStorePath(runtime);
    let runs: FleetRun[] = [];
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as PersistedFleetFile;
        if (parsed && Array.isArray(parsed.runs)) {
          runs = parsed.runs.map((r) => ({
            ...r,
            workers: (r.workers || []).map((w) =>
              w.status === 'working' || w.status === 'queued'
                ? {
                    ...w,
                    status: 'aborted',
                    progress: 'Interrupted by daemon restart (click Retry to resume)',
                  }
                : w
            ),
            mailbox: Array.isArray(r.mailbox) ? r.mailbox : [],
          }));
        }
      }
    } catch {
      runs = [];
    }

    this.cache.set(runtime.id, runs);
    return runs;
  }

  private saveRuns(runtime: WorkspaceRuntime): void {
    const runs = this.cache.get(runtime.id) || [];
    const trimmed = runs.slice(0, MAX_STORED_RUNS);
    this.cache.set(runtime.id, trimmed);
    const filePath = this.getStorePath(runtime);
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const payload: PersistedFleetFile = { version: 1, runs: trimmed };
      fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
    } catch {
      // Non-fatal persistence failure
    }
  }

  private computeRunStatus(run: FleetRun): FleetRunStatus {
    if (run.strategy === 'arena' && run.workers.some((w) => w.arenaWinner)) return 'completed';
    if (run.workers.length === 0) return 'active';
    if (run.workers.some((w) => w.status === 'needs_you')) return 'needs_you';
    if (
      run.workers.some(
        (w) => w.status === 'working' || w.status === 'queued' || w.status === 'monitoring'
      )
    ) {
      return 'active';
    }
    if (run.workers.some((w) => w.status === 'failed' || w.status === 'blocked')) return 'failed';
    if (run.workers.every((w) => w.status === 'done' || w.status === 'idle')) return 'completed';
    return 'paused';
  }

  private computeCounts(runs: FleetRun[]): { attentionCount: number; activeWorkerCount: number } {
    let attentionCount = 0;
    let activeWorkerCount = 0;
    for (const run of runs) {
      for (const w of run.workers) {
        if (w.status === 'working' || w.status === 'queued' || w.status === 'monitoring') {
          activeWorkerCount += 1;
        }
        if (w.status === 'needs_you') attentionCount += 1;
      }
      for (const m of run.mailbox) {
        if ((m.kind === 'question' || m.kind === 'decision_gate') && !m.resolved && m.toId === 'user') {
          const linked = run.workers.some((w) => w.status === 'needs_you' && w.askMessageId === m.id);
          if (!linked) attentionCount += 1;
        }
      }
    }
    return { attentionCount, activeWorkerCount };
  }

  private emitRunUpdated(runtime: WorkspaceRuntime, run: FleetRun): void {
    run.status = this.computeRunStatus(run);
    run.updatedAt = new Date().toISOString();
    if (run.status === 'completed' || run.status === 'failed' || run.status === 'paused') {
      const anyAlive = run.workers.some((w) => w.status === 'working' || w.status === 'queued' || w.status === 'monitoring');
      if (!anyAlive) {
        cleanupRunBackgroundJobs(run.id);
        void this.sandboxManager.destroyRunSandboxes(run.id);
      }
    }
    this.saveRuns(runtime);
    this.broadcast({
      type: 'fleet.run_updated',
      workspaceId: runtime.id,
      timestamp: run.updatedAt,
      run,
    });
  }

  private formatCoordinatorMonitorProgress(run: FleetRun): string {
    const children = run.workers.filter((w) => !w.isCoordinator && !w.superseded);
    const workingCount = children.filter((w) => w.status === 'working').length;
    const queuedCount = children.filter((w) => w.status === 'queued').length;
    const waitingCount = children.filter((w) => w.status === 'needs_you' || w.status === 'monitoring').length;
    const doneCount = children.filter((w) => w.status === 'done').length;
    return `运行中 ${workingCount} 个，排队 ${queuedCount} 个${
      waitingCount > 0 ? `，待处理 ${waitingCount} 个` : ''
    }，已完成 ${doneCount} 个`;
  }

  private refreshCoordinatorMonitorProgress(runtime: WorkspaceRuntime, run: FleetRun): void {
    if (!run.coordinatorWorkerId) return;
    const coord = run.workers.find((w) => w.id === run.coordinatorWorkerId);
    if (!coord || coord.status !== 'monitoring') return;
    const nextProg = this.formatCoordinatorMonitorProgress(run);
    if (coord.progress !== nextProg) {
      coord.progress = nextProg;
      this.emitWorkerUpdated(runtime, run, coord);
    }
  }

  private hasValidFinalVerifier(run: FleetRun): { ok: boolean; reason?: string } {
    const activeChildren = run.workers.filter((w) => !w.isCoordinator && !w.superseded);
    const implWorkers = activeChildren.filter(
      (w) => w.roleKind === 'implement' || w.roleKind === 'execute_ops'
    );
    const unfinishedImpl = implWorkers.filter((w) => w.status !== 'done');
    if (unfinishedImpl.length > 0) {
      return {
        ok: false,
        reason: `仍有 ${unfinishedImpl.length} 名执行/实现专员尚未成功完工（${unfinishedImpl
          .map((w) => `${w.title}:${w.status}`)
          .join(', ')}）`,
      };
    }

    const doneVerifiers = activeChildren.filter(
      (w) =>
        w.roleKind === 'verify' &&
        w.status === 'done' &&
        !(w.waitingReverifyTargetIds && w.waitingReverifyTargetIds.length > 0) &&
        w.lastVerifyVerdict !== 'fail'
    );
    if (doneVerifiers.length === 0) {
      return { ok: false, reason: '尚无已完工且真正通过验收的 roleKind="verify" 复核专员' };
    }

    if (implWorkers.length > 0) {
      const maxImplMs = Math.max(
        ...implWorkers.map((w) => Date.parse(w.finishedAt || w.updatedAt || '0') || 0)
      );
      const maxImplSeq = Math.max(...implWorkers.map((w) => w.completedSeq ?? 0));
      const coveredByFinalVerifier = doneVerifiers.some((v) => {
        const vMs = Date.parse(v.finishedAt || v.updatedAt || '0') || 0;
        const vSeq = v.completedSeq ?? 0;
        if (maxImplSeq > 0 && vSeq > 0) {
          return vSeq > maxImplSeq && vMs >= maxImplMs;
        }
        return vMs >= maxImplMs;
      });
      if (!coveredByFinalVerifier) {
        return {
          ok: false,
          reason:
            '现有已完工的 verify 专员属于早期阶段（早于后续 implement/execute_ops 产出），必须在全部执行/实现专员完工之后再派发最终 roleKind="verify" 独立复核专员验收通过',
        };
      }
    }

    return { ok: true };
  }

  private emitWorkerUpdated(runtime: WorkspaceRuntime, run: FleetRun, worker: FleetWorker): void {
    worker.updatedAt = new Date().toISOString();
    run.status = this.computeRunStatus(run);
    run.updatedAt = worker.updatedAt;
    this.saveRuns(runtime);
    this.broadcast({
      type: 'fleet.worker_updated',
      workspaceId: runtime.id,
      timestamp: worker.updatedAt,
      runId: run.id,
      worker,
    });
  }

  private pushMailbox(
    runtime: WorkspaceRuntime,
    run: FleetRun,
    msg: Omit<FleetMailboxMessage, 'id' | 'runId' | 'workspaceId' | 'timestamp'>
  ): FleetMailboxMessage {
    const full: FleetMailboxMessage = {
      id: makeId('fmsg'),
      runId: run.id,
      workspaceId: runtime.id,
      timestamp: new Date().toISOString(),
      ...msg,
    };
    run.mailbox.push(full);
    if (run.mailbox.length > 600) {
      run.mailbox = run.mailbox.slice(-600);
    }
    this.saveRuns(runtime);
    this.broadcast({
      type: 'fleet.mailbox_message',
      workspaceId: runtime.id,
      timestamp: full.timestamp,
      runId: run.id,
      message: full,
    });
    return full;
  }

  private findRunOrThrow(runtime: WorkspaceRuntime, runId: string): FleetRun {
    const runs = this.loadRuns(runtime);
    const run = runs.find((r) => r.id === runId);
    if (!run) {
      throw new DaemonHttpError(404, 'FLEET_RUN_NOT_FOUND', `Fleet run not found: ${runId}`);
    }
    return run;
  }

  private findWorkerOrThrow(run: FleetRun, workerId: string): FleetWorker {
    const worker = run.workers.find((w) => w.id === workerId);
    if (!worker) {
      throw new DaemonHttpError(404, 'FLEET_WORKER_NOT_FOUND', `Fleet worker not found: ${workerId}`);
    }
    return worker;
  }

  private resolveWorkerByRef(run: FleetRun, ref: string): FleetWorker | undefined {
    const clean = String(ref || '').trim();
    if (!clean) return undefined;
    if (clean === 'coordinator' && run.coordinatorWorkerId) {
      return run.workers.find((w) => w.id === run.coordinatorWorkerId);
    }
    const lower = clean.toLowerCase();
    return (
      run.workers.find((w) => w.id === clean) ||
      run.workers.find((w) => w.title.toLowerCase() === lower || w.role.toLowerCase() === lower) ||
      run.workers.find((w) => w.title.toLowerCase().includes(lower) || w.role.toLowerCase().includes(lower))
    );
  }

  private computeTelemetry(runs: FleetRun[]): FleetTelemetrySummary {
    const byEngineMap = new Map<SwarmEngineMode, FleetEngineUsageStat>();
    const stalledWorkerIds: string[] = [];
    const nowMs = Date.now();
    const STALL_THRESHOLD_MS = 90_000;

    let totalWorkers = 0;
    let totalTurns = 0;
    let totalEstTokens = 0;
    let totalDurationMs = 0;

    for (const run of runs) {
      for (const w of run.workers) {
        totalWorkers += 1;
        const turns = w.turnCount || w.messages.filter((m) => m.role === 'assistant').length;
        const tokens =
          w.estTokens ||
          Math.round(w.messages.reduce((acc, m) => acc + (m.text || '').length, 0) / 3);
        const dur = w.durationMs || 0;

        totalTurns += turns;
        totalEstTokens += tokens;
        totalDurationMs += dur;

        const existing = byEngineMap.get(w.engineMode) || {
          engineMode: w.engineMode,
          workerCount: 0,
          turnCount: 0,
          estTokens: 0,
          totalDurationMs: 0,
        };
        existing.workerCount += 1;
        existing.turnCount += turns;
        existing.estTokens += tokens;
        existing.totalDurationMs += dur;
        byEngineMap.set(w.engineMode, existing);

        if (w.status === 'working') {
          const lastIso = w.lastActivityAt || w.updatedAt || w.startedAt;
          const lastMs = lastIso ? Date.parse(lastIso) : 0;
          if (lastMs > 0 && nowMs - lastMs > STALL_THRESHOLD_MS) {
            stalledWorkerIds.push(w.id);
          }
        }
      }
    }

    return {
      totalRuns: runs.length,
      totalWorkers,
      totalTurns,
      totalEstTokens,
      totalDurationMs,
      stalledWorkerIds,
      byEngine: Array.from(byEngineMap.values()).sort((a, b) => b.estTokens - a.estTokens),
    };
  }

  listRuns(runtime: WorkspaceRuntime): FleetRunListResponse {
    const runs = this.loadRuns(runtime);
    const { attentionCount, activeWorkerCount } = this.computeCounts(runs);
    const telemetry = this.computeTelemetry(runs);
    return {
      workspaceId: runtime.id,
      runs,
      attentionCount,
      activeWorkerCount,
      telemetry,
    };
  }

  getRun(runtime: WorkspaceRuntime, runId: string): FleetRun {
    return this.findRunOrThrow(runtime, runId);
  }

  renameRun(runtime: WorkspaceRuntime, runId: string, rawTitle: string): FleetRun {
    const run = this.findRunOrThrow(runtime, runId);
    const clean = String(rawTitle || '').replace(/\s+/g, ' ').trim();
    if (!clean) {
      throw new DaemonHttpError(400, 'EMPTY_TITLE', 'Fleet run title is required.');
    }
    run.title = clean.length > 36 ? `${clean.slice(0, 35)}…` : clean;
    this.emitRunUpdated(runtime, run);
    return run;
  }

  deleteRun(runtime: WorkspaceRuntime, runId: string): { ok: true; runId: string } {
    const runs = this.loadRuns(runtime);
    const idx = runs.findIndex((r) => r.id === runId);
    if (idx < 0) {
      throw new DaemonHttpError(404, 'FLEET_RUN_NOT_FOUND', `Fleet run not found: ${runId}`);
    }
    const [removed] = runs.splice(idx, 1);
    for (const w of removed.workers) {
      this.clearNeedsYouTombstoneTimer(w.id);
      this.abortWorkerHandle(w.id);
      this.terminalBridge.clearWorker(w.id);
      this.pendingWorkerWakeups.delete(w.id);
      this.emptyResponseRetries.delete(w.id);
      this.turnAttemptedEngines.delete(w.id);
    }
    cleanupRunBackgroundJobs(runId);
    void this.cleanupRunArenaWorktrees(runtime, removed);
    void this.sandboxManager.destroyRunSandboxes(runId);
    void this.browserManager.closeRunBrowsers(runId);
    void this.tombstoneManager.reapRun(runId);
    this.pendingCoordinatorNotices.delete(runId);
    this.unparsedProtocolRetries.delete(runId);
    this.coordinatorDeadlockReminders.delete(runId);
    this.saveRuns(runtime);
    return { ok: true, runId };
  }

  async createRun(runtime: WorkspaceRuntime, req: CreateFleetRunRequest): Promise<FleetRun> {
    const objective = String(req.objective || '').trim();
    if (!objective) {
      throw new DaemonHttpError(400, 'EMPTY_OBJECTIVE', 'Fleet run objective is required.');
    }

    const strategy: FleetRunStrategy = req.strategy || 'coordinator';
    const defaultEngine = resolveDefaultEngine(runtime);
    const lang = runtime.getResolvedLang();
    const allBots = listAllBots(runtime.settings, lang);
    const botById = new Map(allBots.map((b) => [b.id, b]));

    const requestedWorktree = strategy === 'arena' || Boolean(req.worktreeIsolation);
    const canWorktree = requestedWorktree && (await isGitRepoWithHead(runtime.record.basePath));

    const now = new Date().toISOString();
    const mission = sanitizeMissionCharter(req.mission);
    const maxWakes = mission?.maxCoordinatorWakes || DEFAULT_MAX_COORDINATOR_WAKES;
    const deadlineAt =
      mission?.timeoutMinutes && mission.timeoutMinutes > 0
        ? new Date(Date.now() + mission.timeoutMinutes * 60_000).toISOString()
        : undefined;
    const initialCanvas = defaultLayoutForStrategy(strategy);
    const run: FleetRun = {
      id: makeId('fleet'),
      workspaceId: runtime.id,
      title: deriveCompactRunTitle(req.title, objective),
      objective,
      strategy,
      worktreeIsolated: canWorktree,
      isolationMode: req.isolationMode || undefined,
      enableDesktopDriver: req.enableDesktopDriver,
      enableBrowserControl: req.enableBrowserControl ?? (this.vault.exists ? true : undefined),
      enableVaultAutofill: req.enableVaultAutofill ?? (this.vault.exists ? true : undefined),
      browserProfileMode: req.browserProfileMode || undefined,
      sandboxImage: req.sandboxImage,
      status: 'active',
      coordinatorWakeCount: 0,
      maxCoordinatorWakes: maxWakes,
      canvasLayout: initialCanvas.layout,
      canvasLayoutReason: initialCanvas.reason,
      qaLoopEnabled:
        typeof req.qaLoopEnabled === 'boolean'
          ? req.qaLoopEnabled
          : strategy === 'role-squad'
            ? true
            : undefined,
      inheritWorkspaceContext:
        typeof req.inheritWorkspaceContext === 'boolean'
          ? req.inheritWorkspaceContext
          : strategy === 'role-squad'
            ? true
            : undefined,
      lockedEngineMode: req.lockedEngineMode
        ? sanitizeEngine(req.lockedEngineMode, defaultEngine)
        : undefined,
      requireBlueprintConfirm: req.requireBlueprintConfirm ? true : undefined,
      mission,
      deadlineAt,
      workers: [],
      mailbox: [],
      createdAt: now,
      updatedAt: now,
    };

    const runs = this.loadRuns(runtime);
    runs.unshift(run);
    this.saveRuns(runtime);

    this.pushMailbox(runtime, run, {
      fromId: 'user',
      fromLabel: 'You',
      toId: 'coordinator',
      toLabel: 'Coordinator',
      kind: 'dispatch',
      subject: `Fleet Run Created (${strategy})`,
      body: objective,
    });

    const addWorkerRecord = (spec: {
      role: string;
      rolePreset?: AgentRolePreset;
      scopeFolders?: string[];
      equippedSkills?: string[];
      title?: string;
      objective: string;
      engineMode?: SwarmEngineMode;
      botId?: string;
      dependsOn?: string[];
      parentWorkerId?: string;
      isCoordinator?: boolean;
      depth?: number;
    }): FleetWorker => {
      const bot = spec.botId
        ? botById.get(spec.botId) || resolveBotProfile(runtime.settings, spec.botId, lang)
        : undefined;
      const effEngine = sanitizeEngine(
        spec.engineMode || bot?.preferredAgentId || (bot?.engineOverride ? bot.engineOverride : defaultEngine),
        defaultEngine
      );
      const effScopeFolders =
        spec.scopeFolders && spec.scopeFolders.length > 0
          ? spec.scopeFolders.map((s) => String(s || '').trim()).filter(Boolean)
          : bot?.scopeFolders && bot.scopeFolders.length > 0
            ? bot.scopeFolders.map((s) => String(s || '').trim()).filter(Boolean)
            : undefined;
      const effEquippedSkills =
        spec.equippedSkills && spec.equippedSkills.length > 0
          ? spec.equippedSkills.map((s) => String(s || '').trim()).filter(Boolean)
          : bot?.equippedSkills && bot.equippedSkills.length > 0
            ? bot.equippedSkills.map((s) => String(s || '').trim()).filter(Boolean)
            : undefined;
      const worker: FleetWorker = {
        id: makeId(spec.isCoordinator ? 'coord' : 'wrk'),
        runId: run.id,
        workspaceId: runtime.id,
        role: spec.role,
        rolePreset: spec.rolePreset || bot?.rolePreset,
        scopeFolders: effScopeFolders && effScopeFolders.length > 0 ? effScopeFolders : undefined,
        equippedSkills: effEquippedSkills && effEquippedSkills.length > 0 ? effEquippedSkills : undefined,
        title: spec.title || spec.role,
        objective: spec.objective,
        engineMode: effEngine,
        isCoordinator: spec.isCoordinator,
        depth: spec.depth ?? (spec.isCoordinator ? 0 : 1),
        botId: bot?.id,
        botName: bot?.name,
        parentWorkerId: spec.parentWorkerId,
        dependsOn: spec.dependsOn && spec.dependsOn.length > 0 ? [...spec.dependsOn] : undefined,
        status: 'queued',
        progress: spec.dependsOn?.length ? `等待前置任务 (${spec.dependsOn.length})` : '准备启动...',
        proposalIds: [],
        updatedAt: new Date().toISOString(),
        messages: [
          {
            id: makeId('wmsg'),
            role: spec.isCoordinator ? 'user' : 'coordinator',
            senderLabel: spec.isCoordinator ? '你 → 总指挥' : '总指挥派工 → 子 Agent',
            text: spec.objective,
            timestamp: new Date().toISOString(),
          },
        ],
      };
      run.workers.push(worker);
      return worker;
    };

    if (Array.isArray(req.workers) && req.workers.length > 0) {
      const refToId = new Map<string, string>();
      const created: Array<{ worker: FleetWorker; rawDeps?: string[] }> = [];
      for (const spec of req.workers.slice(0, MAX_WORKERS_PER_RUN)) {
        const rawSpecObj = String(spec.objective || '').trim();
        const mergedObjective =
          objective && !rawSpecObj.includes(objective)
            ? `【本轮任务总目标】\n${objective}${rawSpecObj ? `\n\n【你的岗位职责】\n${rawSpecObj}` : ''}`
            : rawSpecObj || objective;
        const w = addWorkerRecord({
          ...spec,
          objective: mergedObjective,
          engineMode: spec.engineMode || (strategy === 'role-squad' ? req.engines?.[0] || 'agy' : undefined),
          dependsOn: undefined,
        });
        refToId.set(w.id.toLowerCase(), w.id);
        refToId.set(w.role.toLowerCase(), w.id);
        refToId.set(w.title.toLowerCase(), w.id);
        if (w.rolePreset) refToId.set(w.rolePreset.toLowerCase(), w.id);
        created.push({ worker: w, rawDeps: spec.dependsOn });
      }
      for (const item of created) {
        if (!item.rawDeps || item.rawDeps.length === 0) continue;
        const resolved = Array.from(
          new Set(
            item.rawDeps
              .map((ref) => refToId.get(String(ref || '').trim().toLowerCase()))
              .filter((id): id is string => Boolean(id) && id !== item.worker.id)
          )
        );
        if (resolved.length > 0) {
          item.worker.dependsOn = resolved;
          item.worker.progress = `等待前置任务 (${resolved.length})`;
        }
      }
      this.emitRunUpdated(runtime, run);
      this.scheduleReadyWorkers(runtime, run);
      return run;
    }

    if (strategy === 'role-squad') {
      const squadEngine = sanitizeEngine(req.engines?.[0] || 'agy', defaultEngine);
      const commander = addWorkerRecord({
        role: '总指挥 · 架构规划',
        rolePreset: 'commander',
        title: '总指挥 (Commander)',
        objective: `统筹拆解目标、明确接口契约与目录边界、跟进全队交付并给出验收基准：\n${objective}`,
        engineMode: squadEngine,
      });
      const frontend = addWorkerRecord({
        role: '前端工程',
        rolePreset: 'frontend',
        title: '前端开发 (Frontend)',
        objective: `聚焦前端视图、交互组件与样式实现，严格遵循总指挥契约与目录边界：\n${objective}`,
        engineMode: squadEngine,
        dependsOn: [commander.id],
      });
      const backend = addWorkerRecord({
        role: '后端核心',
        rolePreset: 'backend',
        title: '后端开发 (Backend)',
        objective: `聚焦后端服务、API 路由、数据持久化与边界校验实现，严格遵循契约与目录边界：\n${objective}`,
        engineMode: squadEngine,
        dependsOn: [commander.id],
      });
      addWorkerRecord({
        role: '测试验收',
        rolePreset: 'qa',
        title: '测试验收 (QA)',
        objective: `对前后端交付执行全面功能与边界验证、回归排查；若发现阻断问题请明确标注 FAIL / 不通过 并给出修复指引：\n${objective}`,
        engineMode: squadEngine,
        dependsOn: [frontend.id, backend.id],
      });
      addWorkerRecord({
        role: '代码审查',
        rolePreset: 'reviewer',
        title: '代码审查 (Reviewer)',
        objective: `审查前后端代码质量、类型安全、红线规范与潜在隐患；若发现 P0 或严重缺陷请明确标注 FAIL / 驳回 并指出修改意见：\n${objective}`,
        engineMode: squadEngine,
        dependsOn: [frontend.id, backend.id],
      });
      this.emitRunUpdated(runtime, run);
      this.scheduleReadyWorkers(runtime, run);
      return run;
    }

    if (strategy === 'arena') {
      const uniqueEngines = Array.from(
        new Set((req.engines || []).map((e) => sanitizeEngine(e, defaultEngine)))
      ).slice(0, 4);
      if (uniqueEngines.length === 0) {
        uniqueEngines.push(defaultEngine);
        uniqueEngines.push(defaultEngine === 'claude' ? 'codex' : 'claude');
      } else if (uniqueEngines.length === 1) {
        const only = uniqueEngines[0];
        uniqueEngines.push(only === 'claude' ? 'codex' : 'claude');
      }
      for (const eng of uniqueEngines) {
        const lbl = getEngineLabel(eng, this.getDiscoveredAgents?.());
        addWorkerRecord({
          role: `${lbl} 擂台候选`,
          title: `${lbl} · 候选方案`,
          objective: `你在多模型打擂台 (Arena) 的独立 Git Worktree 沙箱中独立实现以下目标，请直接修改当前目录中的文件并保持改动清晰可合并：\n\n${objective}`,
          engineMode: eng,
        });
      }
      this.emitRunUpdated(runtime, run);
      this.scheduleReadyWorkers(runtime, run);
      return run;
    }

    if (strategy === 'fanout') {
      const uniqueEngines = Array.from(
        new Set((req.engines || []).map((e) => sanitizeEngine(e, defaultEngine)))
      );
      if (uniqueEngines.length === 0) {
        uniqueEngines.push(defaultEngine);
        uniqueEngines.push(defaultEngine === 'claude' ? 'codex' : 'claude');
      } else if (uniqueEngines.length === 1) {
        const only = uniqueEngines[0];
        const lbl = getEngineLabel(only, this.getDiscoveredAgents?.());
        addWorkerRecord({
          role: `${lbl} · 务实直达`,
          title: `${lbl} (Pragmatic)`,
          objective: `Provide a direct, practical, low-risk solution for:\n${objective}`,
          engineMode: only,
        });
        addWorkerRecord({
          role: `${lbl} · 架构深挖`,
          title: `${lbl} (Deep Review)`,
          objective: `Provide a deep architecture-first solution with edge cases and critiques for:\n${objective}`,
          engineMode: only,
        });
        this.emitRunUpdated(runtime, run);
        this.scheduleReadyWorkers(runtime, run);
        return run;
      }

      for (const eng of uniqueEngines.slice(0, 6)) {
        const lbl = getEngineLabel(eng, this.getDiscoveredAgents?.());
        addWorkerRecord({
          role: `${lbl} Solver`,
          title: lbl,
          objective: `Independently solve the task with concrete recommendations or edits:\n${objective}`,
          engineMode: eng,
        });
      }
      this.emitRunUpdated(runtime, run);
      this.scheduleReadyWorkers(runtime, run);
      return run;
    }

    if (strategy === 'bots') {
      const requestedIds = (req.botIds || []).map((id) => String(id || '').trim()).filter(Boolean);
      let selected: SynapseBotProfile[] = requestedIds
        .map((id) => botById.get(id))
        .filter((b): b is SynapseBotProfile => Boolean(b));
      if (selected.length === 0) {
        const custom = allBots.filter((b) => b.id !== 'default');
        selected = custom.length >= 2 ? custom.slice(0, 12) : allBots.slice(0, 12);
      }
      if (selected.length === 1) {
        const b = selected[0];
        const w1 = addWorkerRecord({
          role: `${b.name} · 调研分析`,
          title: `${b.name} (Analyst)`,
          objective: `Analyze workspace context, constraints, and risks for:\n${objective}`,
          botId: b.id,
        });
        addWorkerRecord({
          role: `${b.name} · 执行落地`,
          title: `${b.name} (Implementer)`,
          objective: `Based on upstream findings, produce concrete deliverables for:\n${objective}`,
          botId: b.id,
          dependsOn: [w1.id],
        });
      } else {
        for (const b of selected.slice(0, 12)) {
          addWorkerRecord({
            role: b.name,
            title: b.name,
            objective: b.description
              ? `From your specialist perspective (${b.description}), address:\n${objective}`
              : `Address this task from your specialist perspective:\n${objective}`,
            botId: b.id,
          });
        }
      }
      this.emitRunUpdated(runtime, run);
      this.scheduleReadyWorkers(runtime, run);
      return run;
    }

    if (strategy === 'manual') {
      this.emitRunUpdated(runtime, run);
      return run;
    }

    // strategy === 'coordinator': spawn a REAL living Coordinator Agent that decides squad size,
    // selects engines/roles dynamically, and orchestrates child workers via push-wakeup mailbox loop.
    let coordEngine = run.lockedEngineMode || sanitizeEngine(req.engines?.[0] || defaultEngine, defaultEngine);
    // Security/vulnerability/CVE campaigns frequently trigger Google's content-safety filter on agy CLI;
    // when user did not explicitly lock to agy, prefer a runnable Claude/TeleAgent/Codex coordinator up front.
    if (
      coordEngine === 'agy' &&
      !run.lockedEngineMode &&
      !(req.engines && req.engines.length > 0) &&
      /(漏洞|cve|rce|exploit|poc|渗透|攻防|红蓝|安全审计|靶场|cnnvd|cnvd)/i.test(
        `${run.title || ''} ${run.objective || ''}`
      )
    ) {
      const discovered = this.getDiscoveredAgents?.() || [];
      const preferred = (['claude', 'teleagent', 'codex'] as SwarmEngineMode[]).find((id) =>
        discovered.some((a) => a.runnable && a.id === id)
      );
      if (preferred) coordEngine = preferred;
    }
    const coordinator = addWorkerRecord({
      role: 'Fleet Coordinator',
      rolePreset: 'commander',
      title: '总指挥 · Coordinator',
      objective,
      engineMode: coordEngine,
      isCoordinator: true,
      depth: 0,
    });
    run.coordinatorWorkerId = coordinator.id;
    this.emitRunUpdated(runtime, run);
    const engineLockHint = run.lockedEngineMode
      ? `【同引擎锁定约束】用户已开启「同引擎编队锁定」，请由你自主决定需要几个子 Agent 及各自岗位，但所有 spawn 的子 Agent 必须统一使用 engineMode="${run.lockedEngineMode}"，禁止调用其他引擎。`
      : `你可以从上方本机已就绪且通过鉴权的 Agent 花名册中，自主挑选最合适的引擎组合并决定人数。`;
    const coordDispatchPrompt = [
      `【用户下达的战役总目标】`,
      objective,
      '',
      `【总指挥首轮调度要求】`,
      engineLockHint,
      `请你作为总指挥先快速拆解任务、自主决定需要几个协同 Agent 参与以及各自的角色分工，并务必在回复末尾输出 \`\`\`fleet-actions JSON 数组（先设 layout，再通过 spawn 动作立即拉起你决定的子 Agent 团队）。`,
    ].join('\n');
    setImmediate(() => {
      void this.executeWorkerTurn(runtime, run, coordinator, coordDispatchPrompt);
    });
    return run;
  }

  async spawnWorker(
    runtime: WorkspaceRuntime,
    runId: string,
    req: SpawnFleetWorkerRequest
  ): Promise<FleetWorkerActionResponse> {
    const run = this.findRunOrThrow(runtime, runId);
    const objective = String(req.objective || '').trim();
    if (!objective) {
      throw new DaemonHttpError(400, 'EMPTY_OBJECTIVE', 'Worker objective is required.');
    }
    if (run.workers.length >= MAX_WORKERS_PER_RUN) {
      throw new DaemonHttpError(
        400,
        'MAX_WORKERS_REACHED',
        `Maximum ${MAX_WORKERS_PER_RUN} workers per fleet run reached.`
      );
    }

    const parent = req.parentWorkerId
      ? run.workers.find((w) => w.id === req.parentWorkerId)
      : undefined;
    const depth = parent ? (parent.depth ?? 0) + 1 : 1;
    if (depth > MAX_NESTED_DEPTH) {
      throw new DaemonHttpError(
        400,
        'MAX_WORKER_DEPTH_REACHED',
        `Nested worker depth limit (${MAX_NESTED_DEPTH}) exceeded.`
      );
    }

    const defaultEngine = resolveDefaultEngine(runtime);
    const lang = runtime.getResolvedLang();
    const bot = req.botId ? resolveBotProfile(runtime.settings, req.botId, lang) : undefined;
    let engineMode = sanitizeEngine(
      req.engineMode || bot?.preferredAgentId || (bot?.engineOverride ? bot.engineOverride : defaultEngine),
      defaultEngine
    );
    // When built-in visual browser control is enabled and this worker explicitly performs live web browsing,
    // route away from agy CLI (which lacks native browser_* function tools and can be mid-turn cancelled on security web queries)
    // to a runnable native-browser API engine (e.g. teleagent) unless lockedEngineMode explicitly locks to agy.
    const wantsVisualBrowser =
      Boolean(req.enableBrowserControl || run.enableBrowserControl) &&
      /(内置浏览器|browser_|ego-browser|浏览器|联网抓取|网页抓取|实时巡检|热点情报|漏洞情报)/i.test(
        `${req.role || ''} ${req.title || ''} ${objective}`
      );
    if (wantsVisualBrowser && !run.lockedEngineMode && engineMode === 'agy') {
      const discovered = this.getDiscoveredAgents?.() || [];
      const nativeBrowserApi = discovered.find(
        (a) => a.runnable && (a.id === 'teleagent' || a.driver === 'api-provider')
      );
      if (nativeBrowserApi) {
        engineMode = nativeBrowserApi.id as SwarmEngineMode;
      }
    }

    const validDeps = (req.dependsOn || [])
      .map((ref) => this.resolveWorkerByRef(run, ref)?.id)
      .filter((id): id is string => Boolean(id));

    const effScopeFolders =
      req.scopeFolders && req.scopeFolders.length > 0
        ? req.scopeFolders.map((s) => String(s || '').trim()).filter(Boolean)
        : bot?.scopeFolders && bot.scopeFolders.length > 0
          ? bot.scopeFolders.map((s) => String(s || '').trim()).filter(Boolean)
          : undefined;
    let effEquippedSkills =
      req.equippedSkills && req.equippedSkills.length > 0
        ? req.equippedSkills.map((s) => String(s || '').trim()).filter(Boolean)
        : bot?.equippedSkills && bot.equippedSkills.length > 0
          ? bot.equippedSkills.map((s) => String(s || '').trim()).filter(Boolean)
          : undefined;

    let recommendedSkills =
      req.recommendedSkills && req.recommendedSkills.length > 0
        ? req.recommendedSkills.map((s) => String(s || '').trim()).filter(Boolean)
        : undefined;

    if (!recommendedSkills && this.getWorkspaceSkills) {
      try {
        const { skills: indexed } = await this.getWorkspaceSkills(runtime);
        const matched = matchRecommendedSkillsForRole(req.role || '', objective, indexed, 2);
        if (matched.length > 0) {
          recommendedSkills = matched.map((m) => m.id);
          if (!effEquippedSkills || effEquippedSkills.length === 0) {
            effEquippedSkills = [...recommendedSkills];
          }
        }
      } catch {
        // Non-fatal: skill matching failure never blocks spawning
      }
    }

    const roleKind = inferWorkerRoleKind(
      String(req.role || 'Specialist Worker'),
      String(req.title || req.role || ''),
      objective,
      req.roleKind
    );

    const worker: FleetWorker = {
      id: makeId('wrk'),
      runId: run.id,
      workspaceId: runtime.id,
      role: String(req.role || 'Specialist Worker').trim(),
      rolePreset: req.rolePreset || bot?.rolePreset,
      roleKind,
      scopeFolders: effScopeFolders && effScopeFolders.length > 0 ? effScopeFolders : undefined,
      equippedSkills: effEquippedSkills && effEquippedSkills.length > 0 ? effEquippedSkills : undefined,
      recommendedSkills: recommendedSkills && recommendedSkills.length > 0 ? recommendedSkills : undefined,
      title: String(req.title || req.role || 'Specialist Worker').trim(),
      objective,
      engineMode,
      model: req.model ? String(req.model).trim() || undefined : undefined,
      pinnedEngine: Boolean(
        req.pinnedEngine || (!req.parentWorkerId && req.engineMode)
      ),
      depth,
      botId: bot?.id,
      botName: bot?.name,
      parentWorkerId: parent?.id || run.coordinatorWorkerId || undefined,
      dependsOn: validDeps.length > 0 ? Array.from(new Set(validDeps)) : undefined,
      isolationMode: req.isolationMode || run.isolationMode || undefined,
      sandboxId: req.sandboxId,
      enableDesktopDriver: req.enableDesktopDriver || run.enableDesktopDriver,
      enableBrowserControl: req.enableBrowserControl || run.enableBrowserControl || undefined,
      enableVaultAutofill: req.enableVaultAutofill || run.enableVaultAutofill || undefined,
      sandboxImage: req.sandboxImage || run.sandboxImage,
      status: 'queued',
      progress: validDeps.length > 0 ? `等待前置任务 (${validDeps.length})` : '准备启动...',
      proposalIds: [],
      updatedAt: new Date().toISOString(),
      messages: [
        {
          id: makeId('wmsg'),
          role: 'coordinator',
          senderLabel: parent?.title ? `${parent.title} 派工 → 子 Agent` : '总指挥派工 → 子 Agent',
          text: objective,
          timestamp: new Date().toISOString(),
        },
      ],
    };

    if (req.worktreeIsolation && !run.worktreeIsolated) {
      const canWt = await isGitRepoWithHead(runtime.record.basePath);
      if (canWt) run.worktreeIsolated = true;
    }

    run.workers.push(worker);
    // Also record the exact outgoing dispatch prompt on Coordinator's own conversation stream
    // so users inspecting Coordinator can see every prompt dispatched to every sub-agent!
    if (parent) {
      parent.messages.push({
        id: makeId('wmsg'),
        role: 'coordinator',
        senderLabel: `总指挥派工 → ${worker.title}`,
        text: objective,
        timestamp: new Date().toISOString(),
      });
    }
    this.pushMailbox(runtime, run, {
      fromId: parent?.id || 'user',
      fromLabel: parent?.title || 'You',
      toId: worker.id,
      toLabel: worker.title,
      kind: 'dispatch',
      subject: `派发新任务 · ${worker.title}`,
      body: objective,
    });
    this.emitRunUpdated(runtime, run);
    this.scheduleReadyWorkers(runtime, run);
    return { workspaceId: runtime.id, runId: run.id, worker, run };
  }

  /**
   * True Agent-to-Agent peer messaging (Orca mailbox send + push-wakeup).
   * Supports worker -> peer worker, worker -> coordinator, or coordinator -> worker.
   */
  async sendPeerMessage(
    runtime: WorkspaceRuntime,
    runId: string,
    req: PeerFleetMessageRequest
  ): Promise<PeerFleetMessageResponse> {
    const run = this.findRunOrThrow(runtime, runId);
    const fromWorker = this.resolveWorkerByRef(run, req.fromWorkerId);
    const fromId = fromWorker?.id || req.fromWorkerId || 'agent';
    const fromLabel = fromWorker?.title || req.fromWorkerId || 'Agent';
    const messageText = String(req.message || '').trim();
    if (!messageText) {
      throw new DaemonHttpError(400, 'EMPTY_MESSAGE', 'Peer message body is required.');
    }

    const kind: FleetMailboxKind = req.kind || 'steer';
    const targetRef = String(req.toWorkerId || '').trim();

    // Case 1: Explicitly escalating/asking the Human operator -> Needs You Inbox
    if (targetRef === 'user' || targetRef === 'human') {
      const mail = this.pushMailbox(runtime, run, {
        fromId,
        fromLabel,
        toId: 'user',
        toLabel: 'You',
        kind: kind === 'question' || kind === 'decision_gate' ? kind : 'question',
        subject: req.subject || `${fromLabel} 需要你拍板`,
        body: messageText,
        options: req.options,
        resolved: false,
      });
      if (fromWorker) {
        fromWorker.status = 'needs_you';
        fromWorker.askQuestion = messageText;
        fromWorker.askOptions = req.options;
        fromWorker.askMessageId = mail.id;
        fromWorker.progress = `等待你的拍板: ${messageText.slice(0, 60)}`;
        this.emitWorkerUpdated(runtime, run, fromWorker);
      }
      this.notifier?.notify({
        workspaceId: runtime.id,
        level: 'warn',
        title: `Needs You · ${fromLabel}`,
        message: messageText.slice(0, 120),
      });
      return { workspaceId: runtime.id, runId: run.id, mail, run };
    }

    // Case 2: Group broadcast from an agent (@all / @idle / @claude / ...)
    if (targetRef.startsWith('@')) {
      const bc = await this.broadcastMessage(runtime, runId, {
        target: targetRef as FleetBroadcastTarget,
        message: `[From ${fromLabel}] ${messageText}`,
        interrupt: req.interrupt,
      });
      const latestMail = run.mailbox[run.mailbox.length - 1];
      return {
        workspaceId: runtime.id,
        runId: run.id,
        mail: latestMail,
        wokeTargetId: bc.targetedWorkerIds[0],
        run: bc.run,
      };
    }

    // Case 3: Direct Agent-to-Agent (Peer or Coordinator)
    const targetWorker = this.resolveWorkerByRef(run, targetRef);
    if (!targetWorker) {
      throw new DaemonHttpError(
        404,
        'TARGET_WORKER_NOT_FOUND',
        `Target agent "${targetRef}" not found in run ${runId}.`
      );
    }

    const mail = this.pushMailbox(runtime, run, {
      fromId,
      fromLabel,
      toId: targetWorker.id,
      toLabel: targetWorker.title,
      kind,
      subject: req.subject || `${fromLabel} -> ${targetWorker.title}`,
      body: messageText,
      options: req.options,
      resolved: kind === 'question' ? false : undefined,
    });

    if (kind === 'question' && fromWorker && !fromWorker.isCoordinator) {
      fromWorker.status = 'needs_you';
      fromWorker.askQuestion = `[向 ${targetWorker.title} 提问] ${messageText}`;
      fromWorker.askOptions = req.options;
      fromWorker.askMessageId = mail.id;
      fromWorker.progress = `等待 ${targetWorker.title} 答复...`;
      this.emitWorkerUpdated(runtime, run, fromWorker);
    }

    const banner = formatPeerMailBanner(mail);

    if (targetWorker.isCoordinator) {
      this.enqueueCoordinatorWakeup(runtime, run, banner);
    } else {
      this.deliverAndWakeWorker(runtime, run, targetWorker, banner, fromLabel, Boolean(req.interrupt));
    }

    return {
      workspaceId: runtime.id,
      runId: run.id,
      mail,
      wokeTargetId: targetWorker.id,
      run,
    };
  }

  private deliverAndWakeWorker(
    runtime: WorkspaceRuntime,
    run: FleetRun,
    target: FleetWorker,
    bannerText: string,
    senderLabel: string,
    interrupt: boolean
  ): void {
    if (target.status === 'working') {
      if (interrupt) {
        this.abortWorkerHandle(target.id);
      } else {
        const q = this.pendingWorkerWakeups.get(target.id) || [];
        q.push(bannerText);
        this.pendingWorkerWakeups.set(target.id, q);
        target.messages.push({
          id: makeId('wmsg'),
          role: 'peer',
          senderLabel,
          text: bannerText,
          timestamp: new Date().toISOString(),
        });
        this.emitWorkerUpdated(runtime, run, target);
        return;
      }
    }

    if (target.status === 'needs_you') {
      target.askQuestion = undefined;
      target.askOptions = undefined;
      target.askMessageId = undefined;
    }

    target.messages.push({
      id: makeId('wmsg'),
      role: 'peer',
      senderLabel,
      text: bannerText,
      timestamp: new Date().toISOString(),
    });
    target.unreadDone = false;
    this.emitWorkerUpdated(runtime, run, target);
    setImmediate(() => {
      void this.executeWorkerTurn(runtime, run, target, bannerText);
    });
  }

  private enqueueCoordinatorWakeup(
    runtime: WorkspaceRuntime,
    run: FleetRun,
    noticeText: string
  ): void {
    if (!run.coordinatorWorkerId) return;
    const coord = run.workers.find((w) => w.id === run.coordinatorWorkerId);
    if (!coord || coord.status === 'done' || coord.status === 'aborted') return;

    const maxWakes = run.maxCoordinatorWakes ?? DEFAULT_MAX_COORDINATOR_WAKES;
    if ((run.coordinatorWakeCount ?? 0) >= maxWakes) return;

    const q = this.pendingCoordinatorNotices.get(run.id) || [];
    q.push(noticeText);
    this.pendingCoordinatorNotices.set(run.id, q);

    if (coord.status === 'working') {
      return;
    }

    this.flushCoordinatorWakeup(runtime, run, coord);
  }

  private flushCoordinatorWakeup(
    runtime: WorkspaceRuntime,
    run: FleetRun,
    coord: FleetWorker
  ): void {
    const notices = this.pendingCoordinatorNotices.get(run.id);
    if (!notices || notices.length === 0) return;

    const maxWakes = run.maxCoordinatorWakes ?? DEFAULT_MAX_COORDINATOR_WAKES;
    const curWakes = run.coordinatorWakeCount ?? 0;
    if (curWakes >= maxWakes) {
      this.pendingCoordinatorNotices.delete(run.id);
      return;
    }

    this.pendingCoordinatorNotices.delete(run.id);
    run.coordinatorWakeCount = curWakes + 1;

    const rosterSummary = run.workers
      .filter((w) => !w.isCoordinator)
      .map((w) => {
        const last = [...w.messages].reverse().find((m) => m.role === 'assistant');
        const snippet = last ? last.text.slice(0, 220).replace(/\s+/g, ' ') : w.progress;
        return `- ${w.id} | ${w.title} (roleKind=${w.roleKind || 'implement'}) [${w.engineMode}] | status=${w.status} | proposals=${w.proposalIds.length} | latest="${snippet}"`;
      })
      .join('\n');

    const deadlineReached = Boolean(run.deadlineAt && Date.now() >= new Date(run.deadlineAt).getTime());
    const finalWakeRound = run.coordinatorWakeCount >= maxWakes;
    const shouldWrapup = deadlineReached || finalWakeRound;
    if (shouldWrapup) {
      run.wrapupTriggered = true;
    }

    const wrapupDirective = shouldWrapup
      ? [
          '### 【优雅收尾结算指令 (Wrap-up Settlement · 覆盖常规规划)】',
          deadlineReached
            ? '本战役已到达任务总超时上限，即将收束。'
            : `本战役已达最大总指挥调度轮次 (${run.coordinatorWakeCount}/${maxWakes})，即将收束。`,
          '1. 禁止再 `spawn` 任何新的子 Agent；',
          '2. 盘点当前所有已完成交付物、客观证据路径以及未完成项/阻塞原因；',
          '3. 立即使用 `complete` 动作输出清晰的结构化总结报告交卷。',
        ].join('\n')
      : '';

    const verifierNote =
      !shouldWrapup &&
      run.mission?.verifierRequired &&
      !run.workers.some((w) => !w.isCoordinator && w.roleKind === 'verify' && w.status === 'done')
        ? '【独立复核门禁已开启】：在宣布 `complete` 结项前，务必先派发 1 名 `roleKind="verify"` 的独立复核员核验全部交付物与原始实测证据闭环。'
        : '';

    const wakePrompt = [
      `[COORDINATOR WAKEUP #${run.coordinatorWakeCount}/${maxWakes}]`,
      '【本次触发本轮的实际变动（先看这里，再决定下一步）】：',
      ...notices,
      '### Current Fleet Status',
      rosterSummary || '(no child workers yet)',
      wrapupDirective,
      verifierNote,
      'Decide your next coordination step using a `fleet-actions` block (reply to questions, steer/handoff workers if rework is needed, spawn NEW specialist follow-up workers with explicit `roleKind` & `dependsOn`, escalate_human if user decision is needed, or emit `complete` with your final synthesized report once all deliverables are verified).',
    ]
      .filter(Boolean)
      .join('\n\n');

    coord.messages.push({
      id: makeId('wmsg'),
      role: 'peer',
      senderLabel: '子 Agent 回传 → 总指挥',
      text: notices.join('\n\n'),
      timestamp: new Date().toISOString(),
    });
    this.emitWorkerUpdated(runtime, run, coord);

    setImmediate(() => {
      void this.executeWorkerTurn(runtime, run, coord, wakePrompt);
    });
  }

  async sendWorkerMessage(
    runtime: WorkspaceRuntime,
    runId: string,
    workerId: string,
    req: SendFleetWorkerMessageRequest
  ): Promise<FleetWorkerActionResponse> {
    const run = this.findRunOrThrow(runtime, runId);
    const worker = this.findWorkerOrThrow(run, workerId);
    const message = String(req.message || '').trim();
    if (!message) {
      throw new DaemonHttpError(400, 'EMPTY_MESSAGE', 'Message text is required.');
    }

    const wasWaiting = worker.status === 'needs_you';
    if (wasWaiting && worker.askMessageId) {
      const mail = run.mailbox.find((m) => m.id === worker.askMessageId);
      if (mail) {
        mail.resolved = true;
        mail.resolution = message;
      }
      worker.askQuestion = undefined;
      worker.askOptions = undefined;
      worker.askMessageId = undefined;
    }

    if (worker.status === 'working') {
      if (!req.interrupt) {
        const q = this.pendingWorkerWakeups.get(worker.id) || [];
        q.push(message);
        this.pendingWorkerWakeups.set(worker.id, q);
        worker.messages.push({
          id: makeId('wmsg'),
          role: 'user',
          senderLabel: worker.isCoordinator ? '你追加指令 → 总指挥' : '你追加任务 → 子 Agent',
          text: message,
          timestamp: new Date().toISOString(),
        });
        this.pushMailbox(runtime, run, {
          fromId: 'user',
          fromLabel: 'You',
          toId: worker.id,
          toLabel: worker.title,
          kind: 'steer',
          subject: `投递给 ${worker.title}`,
          body: message,
        });
        this.emitWorkerUpdated(runtime, run, worker);
        return { workspaceId: runtime.id, runId: run.id, worker, run };
      }
      this.abortWorkerHandle(worker.id);
    }

    worker.messages.push({
      id: makeId('wmsg'),
      role: 'user',
      senderLabel: worker.isCoordinator ? '你追加指令 → 总指挥' : '你追加任务 → 子 Agent',
      text: message,
      timestamp: new Date().toISOString(),
    });
    worker.unreadDone = false;
    worker.error = undefined;

    this.pushMailbox(runtime, run, {
      fromId: 'user',
      fromLabel: 'You',
      toId: worker.id,
      toLabel: worker.title,
      kind: wasWaiting ? 'reply' : 'steer',
      subject: wasWaiting
        ? `回复 ${worker.title}`
        : req.interrupt
        ? `中断重导向 ${worker.title}`
        : `追问 ${worker.title}`,
      body: message,
    });

    void this.executeWorkerTurn(runtime, run, worker, message);
    return { workspaceId: runtime.id, runId: run.id, worker, run };
  }

  async stopWorker(runtime: WorkspaceRuntime, runId: string, workerId: string): Promise<FleetWorkerActionResponse> {
    const run = this.findRunOrThrow(runtime, runId);
    const worker = this.findWorkerOrThrow(run, workerId);
    this.clearNeedsYouTombstoneTimer(worker.id);
    this.abortWorkerHandle(worker.id);
    cleanupWorkerBackgroundJobs(worker.id);
    await this.sandboxManager.destroyWorkerSandboxes(worker.id);
    void this.browserManager.closeWorkerBrowser(worker.id);
    await this.tombstoneManager.reapWorker(worker.id, run.id);
    worker.resourceState = 'reaped';
    this.pendingWorkerWakeups.delete(worker.id);
    worker.status = 'aborted';
    worker.progress = '已手动停止';
    worker.finishedAt = new Date().toISOString();
    this.emitWorkerUpdated(runtime, run, worker);
    return { workspaceId: runtime.id, runId: run.id, worker, run };
  }

  retryWorker(runtime: WorkspaceRuntime, runId: string, workerId: string): FleetWorkerActionResponse {
    const run = this.findRunOrThrow(runtime, runId);
    const worker = this.findWorkerOrThrow(run, workerId);
    this.abortWorkerHandle(worker.id);
    worker.error = undefined;
    worker.askQuestion = undefined;
    worker.askOptions = undefined;
    worker.unreadDone = false;
    const lastUserMsg = [...worker.messages]
      .reverse()
      .find((m) => m.role === 'user' || m.role === 'coordinator' || m.role === 'peer');
    void this.executeWorkerTurn(runtime, run, worker, lastUserMsg?.text || worker.objective);
    return { workspaceId: runtime.id, runId: run.id, worker, run };
  }

  markWorkerRead(runtime: WorkspaceRuntime, runId: string, workerId: string): FleetWorkerActionResponse {
    const run = this.findRunOrThrow(runtime, runId);
    const worker = this.findWorkerOrThrow(run, workerId);
    worker.unreadDone = false;
    this.emitWorkerUpdated(runtime, run, worker);
    return { workspaceId: runtime.id, runId: run.id, worker, run };
  }

  async handoffWorker(
    runtime: WorkspaceRuntime,
    runId: string,
    workerId: string,
    req: HandoffFleetWorkerRequest
  ): Promise<FleetWorkerActionResponse> {
    const run = this.findRunOrThrow(runtime, runId);
    const source = this.findWorkerOrThrow(run, workerId);
    const instruction =
      String(req.instruction || '').trim() || 'Review and continue the work from the previous agent.';
    const lastAssistant = [...source.messages].reverse().find((m) => m.role === 'assistant');

    const discovered = this.getDiscoveredAgents?.();
    const handoffObjective = [
      `Handoff from ${source.title} (${getEngineLabel(source.engineMode, discovered)}):`,
      `Instruction: ${instruction}`,
      `Original Objective: ${source.objective}`,
      lastAssistant ? `Previous Agent Output:\n${lastAssistant.text.slice(0, 6000)}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const targetEngine = sanitizeEngine(req.targetEngineMode, resolveDefaultEngine(runtime));
    const targetLbl = getEngineLabel(targetEngine, discovered);
    const res = await this.spawnWorker(runtime, runId, {
      role: req.role?.trim() || `${targetLbl} Handoff`,
      title: req.role?.trim() || `${targetLbl} 接力`,
      objective: handoffObjective,
      engineMode: targetEngine,
      botId: req.targetBotId,
      parentWorkerId: source.id,
      worktreeIsolation: req.worktreeIsolation ?? run.worktreeIsolated,
    });

    this.pushMailbox(runtime, run, {
      fromId: source.id,
      fromLabel: source.title,
      toId: res.worker.id,
      toLabel: res.worker.title,
      kind: 'handoff',
      subject: `跨引擎交接: ${source.title} -> ${res.worker.title}`,
      body: instruction,
    });

    return res;
  }

  async broadcastMessage(
    runtime: WorkspaceRuntime,
    runId: string,
    req: BroadcastFleetRequest
  ): Promise<BroadcastFleetResponse> {
    const run = this.findRunOrThrow(runtime, runId);
    const message = String(req.message || '').trim();
    if (!message) {
      throw new DaemonHttpError(400, 'EMPTY_MESSAGE', 'Broadcast message is required.');
    }

    const target: FleetBroadcastTarget = req.target || '@all';
    const coordinator = run.coordinatorWorkerId
      ? run.workers.find((w) => w.id === run.coordinatorWorkerId)
      : undefined;

    // When a live Coordinator exists and the user broadcasts to @all, route through
    // the Coordinator instead of unleashing all sub-workers to collide on the same files.
    if (target === '@all' && coordinator && coordinator.status !== 'aborted') {
      this.pushMailbox(runtime, run, {
        fromId: 'user',
        fromLabel: 'You',
        toId: coordinator.id,
        toLabel: coordinator.title,
        kind: 'broadcast',
        subject: `群发广播（由总控统筹拆解 · ${coordinator.title}）`,
        body: message,
      });
      await this.sendWorkerMessage(runtime, runId, coordinator.id, {
        message:
          `[Broadcast @all · 人类最新指令] ${message}\n\n` +
          `【总控防冲突要求】请先按这条最新人类指令统一口径与目录结构（覆盖旧目标中与之冲突的要求），` +
          `明确划分每个子 Agent 的文件所有权后再派发，严禁让多个 Agent 同时改写同一个文件。`,
        interrupt: req.interrupt,
      });
      return {
        workspaceId: runtime.id,
        runId: run.id,
        targetedWorkerIds: [coordinator.id],
        run,
      };
    }

    const isQuotaDeadWorker = (w: FleetWorker): boolean =>
      w.status === 'failed' &&
      /额度已耗尽|Individual\s+quota\s+reached|Quota\s+exceeded|Authentication\s+required|安全验证/i.test(
        w.error || ''
      );

    const matched = run.workers.filter((w) => {
      if (w.isCoordinator) return false;
      if (target === '@all') return !isQuotaDeadWorker(w);
      if (target === '@idle') return w.status === 'idle' || w.status === 'done';
      if (target === '@done') return w.status === 'done';
      if (target === '@working') return w.status === 'working';
      if (target.startsWith('@')) {
        return w.engineMode.toLowerCase() === target.slice(1).toLowerCase();
      }
      return false;
    });

    this.pushMailbox(runtime, run, {
      fromId: 'user',
      fromLabel: 'You',
      toId: target,
      toLabel: target,
      kind: 'broadcast',
      subject: `群发广播 (${target} · ${matched.length} 个 Agent)`,
      body: message,
    });

    const antiCollisionSuffix =
      matched.length > 1
        ? '\n\n【多 Agent 协同防冲突提醒】本条指令已同时发给多名成员。请先检查队友已产出的文件列表与现有目录，严格按你的角色分工行事：严禁多名成员重复改写同一个文件，严禁制造多套互相矛盾的目录/版本，严禁反驳用户；若发现目录凌乱或版本分裂，由总控/主责角色统一整理为单一权威版本。'
        : '';

    const targetedIds: string[] = [];
    for (const w of matched) {
      targetedIds.push(w.id);
      await this.sendWorkerMessage(runtime, runId, w.id, {
        message: `[Broadcast ${target}] ${message}${antiCollisionSuffix}`,
        interrupt: req.interrupt,
      });
    }

    return {
      workspaceId: runtime.id,
      runId: run.id,
      targetedWorkerIds: targetedIds,
      run,
    };
  }

  async replyMailbox(
    runtime: WorkspaceRuntime,
    runId: string,
    msgId: string,
    answer: string,
    fromWorkerId?: string
  ): Promise<FleetRun> {
    const run = this.findRunOrThrow(runtime, runId);
    const msg = run.mailbox.find((m) => m.id === msgId);
    if (!msg) {
      throw new DaemonHttpError(404, 'MAILBOX_MSG_NOT_FOUND', `Mailbox message not found: ${msgId}`);
    }
    const cleanAnswer = String(answer || '').trim();
    if (!cleanAnswer) {
      throw new DaemonHttpError(400, 'EMPTY_ANSWER', 'Reply answer is required.');
    }

    msg.resolved = true;
    msg.resolution = cleanAnswer;

    const cleanFromId = typeof fromWorkerId === 'string' ? fromWorkerId.trim() : '';
    const isExplicitUser = !cleanFromId || cleanFromId === 'user' || cleanFromId === 'human';
    const responder = !isExplicitUser ? this.resolveWorkerByRef(run, cleanFromId) : undefined;
    const senderId = responder?.id || (!isExplicitUser ? cleanFromId : 'user');
    const senderLabel = responder?.title || (!isExplicitUser ? cleanFromId : 'You');
    const askingWorker = run.workers.find((w) => w.id === msg.fromId || w.askMessageId === msg.id);
    const coordinator = run.coordinatorWorkerId
      ? run.workers.find((w) => w.id === run.coordinatorWorkerId)
      : undefined;

    this.coordinatorDeadlockReminders.delete(run.id);

    if (askingWorker) {
      if (!isExplicitUser) {
        askingWorker.askQuestion = undefined;
        askingWorker.askOptions = undefined;
        askingWorker.askMessageId = undefined;
        const replyMail = this.pushMailbox(runtime, run, {
          fromId: senderId,
          fromLabel: senderLabel,
          toId: askingWorker.id,
          toLabel: askingWorker.title,
          kind: 'reply',
          subject: `回复: ${msg.subject}`,
          body: cleanAnswer,
        });
        this.deliverAndWakeWorker(
          runtime,
          run,
          askingWorker,
          formatPeerMailBanner(replyMail),
          senderLabel,
          false
        );
      } else if (askingWorker.isCoordinator) {
        const decisionDirective = [
          `[HUMAN DECISION APPROVED]`,
          `原请示问题：${msg.body}`,
          `人类拍板决定：${cleanAnswer}`,
          `【分工铁律】若人类已批准执行下一阶段动作（例如开始下载、执行变更、授权验证、落盘实施），请保持已完工的调研角色（roleKind="research"）为 done 归档状态，**必须使用 spawn 派发一名全新的专职执行角色（roleKind="execute_ops" 或 "implement"）并把原调研员填入 dependsOn**，严禁把执行动作塞回给原调研员！`,
        ].join('\n');
        await this.sendWorkerMessage(runtime, runId, askingWorker.id, {
          message: decisionDirective,
          interrupt: false,
        });
      } else if (coordinator && coordinator.status !== 'aborted') {
        // Single Command Chain safety: route human resolution through Coordinator so completed researchers aren't repurposed
        askingWorker.askQuestion = undefined;
        askingWorker.askOptions = undefined;
        askingWorker.askMessageId = undefined;
        if (askingWorker.status === 'needs_you') {
          askingWorker.status = 'done';
          askingWorker.progress = '已向总指挥交卷归档';
        }
        this.emitWorkerUpdated(runtime, run, askingWorker);
        const decisionMail = this.pushMailbox(runtime, run, {
          fromId: 'user',
          fromLabel: 'You',
          toId: coordinator.id,
          toLabel: coordinator.title,
          kind: 'reply',
          subject: `人类拍板（源自 ${askingWorker.title}）`,
          body: `人类已拍板确认：${cleanAnswer}\n\n请保持原角色「${askingWorker.title}」归档，由总指挥据此动态 spawn 新的专职执行角色（roleKind="execute_ops" 或 "implement"，dependsOn=["${askingWorker.id}"]）推进落地！`,
        });
        this.enqueueCoordinatorWakeup(runtime, run, formatPeerMailBanner(decisionMail));
      } else {
        await this.sendWorkerMessage(runtime, runId, askingWorker.id, {
          message: cleanAnswer,
          interrupt: false,
        });
      }
    } else {
      this.pushMailbox(runtime, run, {
        fromId: senderId,
        fromLabel: senderLabel,
        toId: msg.fromId,
        toLabel: msg.fromLabel,
        kind: 'reply',
        subject: `回复: ${msg.subject}`,
        body: cleanAnswer,
      });
      this.emitRunUpdated(runtime, run);
    }
    return run;
  }

  /**
   * Orca-style Agent Hook ingestion endpoint: allows running CLI hooks or external agents
   * to report exact lifecycle events (`tool_start`, `permission_needed`, `waiting_input`, `heartbeat`).
   */
  ingestAgentHookEvent(
    runtime: WorkspaceRuntime,
    req: AgentHookEventRequest
  ): { ok: true; worker: FleetWorker } {
    const run = this.findRunOrThrow(runtime, req.runId);
    const worker = this.findWorkerOrThrow(run, req.workerId);
    const nowIso = new Date().toISOString();
    worker.lastActivityAt = nowIso;

    if (req.event === 'tool_start' || req.event === 'tool_end') {
      const toolName = req.tool || 'hook.tool';
      const summary = req.summary || (req.event === 'tool_start' ? `Running ${toolName}` : `Finished ${toolName}`);
      worker.toolCallCount = (worker.toolCallCount || 0) + (req.event === 'tool_start' ? 1 : 0);
      worker.progress = `${toolName}: ${summary.slice(0, 80)}`;
      worker.activeTools = [
        ...(worker.activeTools || []).slice(-11),
        { tool: toolName, summary, targetPath: null, timestamp: nowIso },
      ];
      if (!isReadOnlyArtifactTraceTool(toolName)) {
        for (const cand of extractArtifactPathCandidatesFromText(summary)) {
          this.recordWorkerTouchedArtifact(runtime, worker, cand, { promoteSurface: true });
        }
      }
      this.broadcast({
        type: 'fleet.worker_tool_call',
        workspaceId: runtime.id,
        timestamp: nowIso,
        runId: run.id,
        workerId: worker.id,
        tool: toolName,
        summary,
        targetPath: null,
      });
      this.emitWorkerUpdated(runtime, run, worker);
      return { ok: true, worker };
    }

    if (req.event === 'permission_needed' || req.event === 'waiting_input') {
      const question =
        req.question ||
        req.summary ||
        (req.event === 'permission_needed'
          ? `${worker.title} 请求执行权限审批`
          : `${worker.title} 正在等待你的输入`);
      const options =
        req.options && req.options.length > 0
          ? req.options
          : req.event === 'permission_needed'
          ? ['允许并继续', '拒绝并换方案']
          : undefined;

      worker.status = 'needs_you';
      worker.askQuestion = question;
      worker.askOptions = options;
      worker.progress = `Hook 提醒: ${question.slice(0, 64)}`;
      const mail = this.pushMailbox(runtime, run, {
        fromId: worker.id,
        fromLabel: worker.title,
        toId: 'user',
        toLabel: 'You',
        kind: 'decision_gate',
        subject:
          req.event === 'permission_needed'
            ? `权限审批 · ${worker.title}`
            : `等待输入 · ${worker.title}`,
        body: question,
        options,
        resolved: false,
      });
      worker.askMessageId = mail.id;
      this.emitWorkerUpdated(runtime, run, worker);
      this.notifier?.notify({
        workspaceId: runtime.id,
        level: 'warn',
        title: `Needs You · ${worker.title}`,
        message: question.slice(0, 120),
      });
      return { ok: true, worker };
    }

    if (req.event === 'error') {
      worker.error = req.summary || 'Agent hook reported an error';
      worker.progress = `错误: ${worker.error.slice(0, 72)}`;
      this.emitWorkerUpdated(runtime, run, worker);
      return { ok: true, worker };
    }

    // heartbeat / turn_complete
    if (req.summary) {
      worker.progress = req.summary.slice(0, 80);
    }
    this.emitWorkerUpdated(runtime, run, worker);
    return { ok: true, worker };
  }

  /**
   * One-click bidirectional Cross-Critique: pairs finished peer workers in a ring so each agent
   * critically reviews the peer's solution and wakes up to produce refined verdicts.
   */
  updateCanvas(
    runtime: WorkspaceRuntime,
    runId: string,
    req: UpdateFleetCanvasRequest
  ): FleetRun {
    const run = this.findRunOrThrow(runtime, runId);
    const nextLayout = sanitizeCanvasLayout(req.canvasLayout);
    if (nextLayout) {
      run.canvasLayout = nextLayout;
      if (!req.nodePositions || Object.keys(req.nodePositions).length === 0) {
        for (const w of run.workers) {
          w.canvasPos = undefined;
        }
      }
    }
    if (typeof req.canvasLayoutReason === 'string') {
      run.canvasLayoutReason = req.canvasLayoutReason.trim().slice(0, 200);
    }
    if (req.nodePositions && typeof req.nodePositions === 'object') {
      for (const [wid, pos] of Object.entries(req.nodePositions)) {
        if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) continue;
        const w = run.workers.find((x) => x.id === wid);
        if (w) {
          w.canvasPos = { x: Math.round(pos.x), y: Math.round(pos.y) };
        }
      }
    }
    this.emitRunUpdated(runtime, run);
    return run;
  }

  async confirmTeamBlueprint(
    runtime: WorkspaceRuntime,
    runId: string,
    req: ConfirmFleetBlueprintRequest
  ): Promise<FleetRun> {
    const run = this.findRunOrThrow(runtime, runId);
    const bp = run.teamBlueprint;
    if (!bp || bp.status !== 'pending') {
      throw new DaemonHttpError(400, 'NO_PENDING_BLUEPRINT', '当前任务没有待确认的编队方案。');
    }
    const overrideById = new Map((req.workers || []).map((w) => [w.id, w]));
    const nextLayout = sanitizeCanvasLayout(req.canvasLayout || bp.canvasLayout);
    if (nextLayout) {
      run.canvasLayout = nextLayout;
    }

    const updatedDrafts: FleetBlueprintWorkerDraft[] = [];
    for (const draft of bp.workers) {
      const ov = overrideById.get(draft.id);
      if (ov?.removed) continue;
      updatedDrafts.push({
        ...draft,
        engineMode: ov?.engineMode ? sanitizeEngine(ov.engineMode, draft.engineMode) : draft.engineMode,
        equippedSkills: Array.isArray(ov?.equippedSkills)
          ? Array.from(new Set(ov.equippedSkills.map((s) => String(s || '').trim()).filter(Boolean)))
          : draft.equippedSkills,
        scopeFolders: Array.isArray(ov?.scopeFolders)
          ? ov.scopeFolders.map((s) => String(s || '').trim()).filter(Boolean)
          : draft.scopeFolders,
        objective: typeof ov?.objective === 'string' && ov.objective.trim() ? ov.objective.trim() : draft.objective,
      });
    }

    if (updatedDrafts.length === 0) {
      throw new DaemonHttpError(400, 'EMPTY_BLUEPRINT', '请至少保留一个执行岗位后再启动编队。');
    }

    bp.workers = updatedDrafts;
    bp.status = 'confirmed';
    bp.confirmedAt = new Date().toISOString();

    const coord = run.coordinatorWorkerId
      ? run.workers.find((w) => w.id === run.coordinatorWorkerId)
      : undefined;
    if (coord) {
      coord.status = 'monitoring';
      coord.askQuestion = undefined;
      coord.askOptions = undefined;
      coord.progress = `已确认 ${updatedDrafts.length} 个岗位编队，正在启动执行...`;
    }

    const draftRefToWorkerId = new Map<string, string>();
    for (const draft of updatedDrafts) {
      const resolvedDeps = (draft.dependsOn || [])
        .map(
          (ref) =>
            draftRefToWorkerId.get(ref.toLowerCase()) ||
            this.resolveWorkerByRef(run, ref)?.id
        )
        .filter((id): id is string => Boolean(id));
      const spawned = await this.spawnWorker(runtime, run.id, {
        role: draft.role,
        roleKind: draft.roleKind,
        title: draft.title,
        objective: draft.objective,
        engineMode: run.lockedEngineMode || draft.engineMode,
        pinnedEngine: Boolean(overrideById.get(draft.id)?.engineMode),
        equippedSkills: draft.equippedSkills,
        scopeFolders: draft.scopeFolders,
        botId: draft.botId,
        parentWorkerId: coord?.id,
        dependsOn: resolvedDeps,
        worktreeIsolation: run.worktreeIsolated,
      });
      draftRefToWorkerId.set(draft.id.toLowerCase(), spawned.worker.id);
      draftRefToWorkerId.set(draft.role.toLowerCase(), spawned.worker.id);
      draftRefToWorkerId.set(draft.title.toLowerCase(), spawned.worker.id);
    }

    this.pushMailbox(runtime, run, {
      fromId: 'user',
      fromLabel: 'You',
      toId: coord?.id || 'coordinator',
      toLabel: coord?.title || 'Coordinator',
      kind: 'reply',
      subject: `编队方案已确认（${updatedDrafts.length} 岗位）`,
      body: updatedDrafts
        .map(
          (d) =>
            `- ${d.title} (${d.roleKind}) -> engine=${d.engineMode}${
              d.equippedSkills.length > 0 ? `, skills=[${d.equippedSkills.join(', ')}]` : ''
            }`
        )
        .join('\n'),
    });

    if (coord) {
      this.refreshCoordinatorMonitorProgress(runtime, run);
    }
    this.emitRunUpdated(runtime, run);
    return run;
  }

  cancelTeamBlueprint(runtime: WorkspaceRuntime, runId: string): FleetRun {
    const run = this.findRunOrThrow(runtime, runId);
    if (run.teamBlueprint && run.teamBlueprint.status === 'pending') {
      run.teamBlueprint.status = 'cancelled';
    }
    const coord = run.coordinatorWorkerId
      ? run.workers.find((w) => w.id === run.coordinatorWorkerId)
      : undefined;
    if (coord) {
      coord.status = 'idle';
      coord.askQuestion = undefined;
      coord.askOptions = undefined;
      coord.progress = '已取消本次编队方案，可继续向总指挥发消息调整';
    }
    this.emitRunUpdated(runtime, run);
    return run;
  }

  async triggerCrossCritique(
    runtime: WorkspaceRuntime,
    runId: string,
    req: CrossCritiqueFleetRequest = {}
  ): Promise<CrossCritiqueFleetResponse> {
    const run = this.findRunOrThrow(runtime, runId);
    const eligible = run.workers.filter(
      (w) =>
        !w.isCoordinator &&
        (w.status === 'done' || w.status === 'idle' || w.status === 'working') &&
        w.messages.some((m) => m.role === 'assistant')
    );

    if (eligible.length < 2) {
      throw new DaemonHttpError(
        400,
        'NOT_ENOUGH_WORKERS',
        'Cross-critique requires at least 2 workers with completed outputs.'
      );
    }

    const focus = String(req.focusPrompt || '').trim();
    const targetedWorkerIds: string[] = [];

    const discovered = this.getDiscoveredAgents?.();
    for (let i = 0; i < eligible.length; i += 1) {
      const reviewer = eligible[i];
      const author = eligible[(i + 1) % eligible.length];
      const authorLast = [...author.messages].reverse().find((m) => m.role === 'assistant');
      const critiquePrompt = [
        `[Cross-Critique Request] Review the solution produced by peer agent "${author.title}" (${getEngineLabel(author.engineMode, discovered)}).`,
        focus ? `Review Focus: ${focus}` : 'Identify blind spots, security/edge-case flaws, trade-offs vs your own approach, and propose concrete improvements.',
        `### Peer Solution (${author.title})\n${(authorLast?.text || '').slice(0, 5000)}`,
      ].join('\n\n');

      targetedWorkerIds.push(reviewer.id);
      await this.sendPeerMessage(runtime, runId, {
        fromWorkerId: author.id,
        toWorkerId: reviewer.id,
        kind: 'steer',
        subject: `交叉互评: 请审查 ${author.title} 的方案`,
        message: critiquePrompt,
      });
    }

    return {
      workspaceId: runtime.id,
      runId: run.id,
      pairedCount: eligible.length,
      targetedWorkerIds,
      run,
    };
  }

  async synthesizeRun(runtime: WorkspaceRuntime, runId: string): Promise<FleetRun> {
    const run = this.findRunOrThrow(runtime, runId);
    const defaultEngine = resolveDefaultEngine(runtime);

    const discovered = this.getDiscoveredAgents?.();
    const sections = run.workers
      .filter((w) => !w.isCoordinator)
      .map((w) => {
        const last = [...w.messages].reverse().find((m) => m.role === 'assistant');
        return `## ${w.title} [${getEngineLabel(w.engineMode, discovered)} | ${w.status}]\n${
          last?.text || w.error || w.progress
        }`;
      });

    const prompt = [
      `Synthesize all worker results for the multi-agent Fleet Run: "${run.title}"`,
      `Original Objective: ${run.objective}`,
      run.strategy === 'fanout'
        ? 'Provide a clear comparison table across engines/perspectives, highlight consensus vs trade-offs, and recommend the best path.'
        : 'Provide a cohesive executive summary, list concrete deliverables/proposals, and call out any remaining blockers.',
      ...sections,
    ].join('\n\n');

    const exec = this.runAgentExecutor(defaultEngine, {
      prompt,
      contextBlock: '',
      history: [],
      cwd: runtime.record.basePath,
      settings: runtime.settings,
    });
    const res = await exec.promise;
    run.coordinatorSummary = res.reply;
    this.pushMailbox(runtime, run, {
      fromId: run.coordinatorWorkerId || 'coordinator',
      fromLabel: 'Coordinator',
      toId: 'user',
      toLabel: 'You',
      kind: 'status',
      subject: 'Coordinator 汇总报告已生成',
      body: res.reply.slice(0, 320),
    });
    this.emitRunUpdated(runtime, run);
    return run;
  }

  async dispatchProposalCommentsToWorker(
    runtime: WorkspaceRuntime,
    runId: string,
    workerId: string,
    targetPath: string,
    feedback: string,
    lineComments: ProposalLineComment[]
  ): Promise<FleetWorkerActionResponse> {
    const formatted = lineComments
      .map((c, idx) => {
        const sideLabel = c.side === 'old' ? 'old line' : c.side === 'ctx' ? 'line' : 'new line';
        return `${idx + 1}. [${sideLabel} #${c.line}] ${c.comment}${c.snippet ? ` (\`${c.snippet}\`)` : ''}`;
      })
      .join('\n');

    const prompt = [
      `[Diff Review Feedback on \`${targetPath}\`]`,
      feedback ? `Overall feedback: ${feedback}` : '',
      formatted ? `Inline line comments:\n${formatted}` : '',
      'Please revise the file accordingly and explain what you changed.',
    ]
      .filter(Boolean)
      .join('\n\n');

    return this.sendWorkerMessage(runtime, runId, workerId, {
      message: prompt,
      interrupt: false,
    });
  }

  private scheduleReadyWorkers(runtime: WorkspaceRuntime, run: FleetRun): void {
    let changed = true;
    while (changed) {
      changed = false;
      for (const w of run.workers) {
        if (w.isCoordinator || w.status !== 'queued' || !w.dependsOn?.length) continue;
        const failedDeps = w.dependsOn.filter((depId) => {
          const dep = run.workers.find((x) => x.id === depId);
          return dep && (dep.status === 'failed' || dep.status === 'aborted' || dep.status === 'blocked');
        });
        if (failedDeps.length > 0) {
          w.status = 'blocked';
          w.progress = '前置依赖未成功，已暂停';
          w.error = `Blocked by upstream worker(s): ${failedDeps.join(', ')}`;
          this.emitWorkerUpdated(runtime, run, w);
          changed = true;
        }
      }
    }

    const runningCount = run.workers.filter((w) => !w.isCoordinator && w.status === 'working').length;
    let availableSlots = Math.max(0, MAX_CONCURRENT_WORKERS - runningCount);

    for (const w of run.workers) {
      if (availableSlots <= 0) break;
      if (w.isCoordinator || w.status !== 'queued') continue;
      const depsReady = (w.dependsOn || []).every((depId) => {
        const dep = run.workers.find((x) => x.id === depId);
        return (
          dep &&
          dep.status === 'done' &&
          !(dep.waitingReverifyTargetIds && dep.waitingReverifyTargetIds.length > 0)
        );
      });
      if (depsReady) {
        availableSlots -= 1;
        void this.executeWorkerTurn(runtime, run, w, w.objective);
      }
    }
    this.refreshCoordinatorMonitorProgress(runtime, run);
  }

  private readWorkspaceContextBaseline(basePath: string): string {
    const candidates = ['ENGINEERING_LOG.md', 'EXECUTION_STATE.json', 'AGENTS.md', 'CLAUDE.md'];
    const maxTotalChars = 2400;
    const maxPerFileChars = 700;
    const parts: string[] = [];
    let usedChars = 0;

    for (const rel of candidates) {
      if (usedChars >= maxTotalChars) break;
      const abs = path.join(basePath, rel);
      try {
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
        const raw = fs.readFileSync(abs, 'utf-8').trim();
        if (!raw) continue;
        const remaining = maxTotalChars - usedChars;
        const budget = Math.min(maxPerFileChars, remaining);
        if (budget < 80) break;
        const excerpt = raw.length > budget ? `${raw.slice(0, budget - 16)}\n...(truncated)` : raw;
        const block = `### ${rel}\n${excerpt}`;
        parts.push(block);
        usedChars += block.length + 2;
      } catch {
        // Ignore unreadable baseline file
      }
    }

    if (parts.length === 0) return '';
    return `## 项目当前进度与规范底图\n\n${parts.join('\n\n')}`;
  }

  updateWorkerSkills(
    runtime: WorkspaceRuntime,
    runId: string,
    workerId: string,
    equippedSkills: string[]
  ): FleetWorkerActionResponse {
    const run = this.findRunOrThrow(runtime, runId);
    const worker = this.findWorkerOrThrow(run, workerId);
    const clean = Array.from(
      new Set(equippedSkills.map((s) => String(s || '').trim()).filter(Boolean))
    ).slice(0, 12);
    worker.equippedSkills = clean.length > 0 ? clean : undefined;
    this.emitWorkerUpdated(runtime, run, worker);
    return { workspaceId: runtime.id, runId: run.id, worker, run };
  }

  private async loadEquippedSkillsPrompt(
    runtime: WorkspaceRuntime,
    slugs?: string[]
  ): Promise<string> {
    if (!slugs || slugs.length === 0) return '';
    const basePath = runtime.record.basePath;
    const blocks: string[] = [];
    const seen = new Set<string>();

    if (this.getWorkspaceSkills) {
      try {
        const { skills: indexed } = await this.getWorkspaceSkills(runtime);
        const resolved = resolveEquippedSkillPrompts(slugs, indexed, 6);
        for (const item of resolved) {
          seen.add(item.name.toLowerCase());
          const excerpt =
            item.content.length > 1800 ? `${item.content.slice(0, 1784)}\n...(truncated)` : item.content;
          blocks.push(`### Equipped Skill: ${item.name} [${item.sourceLabel} / ${item.category}]\n${excerpt}`);
        }
      } catch {
        // Fallback to direct disk lookup below
      }
    }

    const home = os.homedir();
    for (const raw of slugs) {
      const clean = String(raw || '').trim().replace(/^\/+/, '');
      if (!clean || clean.includes('..') || clean.includes('/') || clean.includes('\\')) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const candidates = [
        path.join(home, '.synapse-agent', 'skills', clean, 'SKILL.md'),
        path.join(basePath, '.agents', 'skills', clean, 'SKILL.md'),
        path.join(basePath, '.claude', 'skills', clean, 'SKILL.md'),
        path.join(basePath, '.claude', 'commands', `${clean}.md`),
      ];

      for (const fp of candidates) {
        try {
          if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) continue;
          const content = fs.readFileSync(fp, 'utf-8').trim();
          if (!content) continue;
          const excerpt = content.length > 1500 ? `${content.slice(0, 1484)}\n...(truncated)` : content;
          blocks.push(`### Equipped Skill: /${clean}\n${excerpt}`);
          break;
        } catch {
          // Ignore unreadable skill file
        }
      }
    }

    if (blocks.length === 0) return '';
    return `## 已装备专精技能 (Equipped Skills)\n\n${blocks.join('\n\n')}`;
  }

  private buildMissionCharterBlock(runtime: WorkspaceRuntime, run: FleetRun): string {
    const m = run.mission;
    if (!m) return '';
    const parts: string[] = [];

    const allowRules = (m.constraints || []).filter((c) => c.type === 'allow').map((c) => `- ${c.text}`);
    const denyRules = (m.constraints || []).filter((c) => c.type === 'deny').map((c) => `- ${c.text}`);
    if (allowRules.length > 0 || denyRules.length > 0) {
      const lines = [
        '### 【最高优先级操作约束（allow / deny 硬红线，凌驾于下方一切探索与执行启发式；每次动作前必须自检，违反即禁止执行）】',
      ];
      if (allowRules.length > 0) {
        lines.push('允许范围 (ALLOW 白名单 — 若配置了允许范围，仅限在以下范围内操作)：', ...allowRules);
      }
      if (denyRules.length > 0) {
        lines.push('禁止红线 (DENY — 命中即严禁执行)：', ...denyRules);
      }
      lines.push('（超出授权/允许范围的新目标记为 out-of-scope 客观事实并跳过，绝不得擅自派活或越界操作。）');
      parts.push(lines.join('\n'));
    }

    if (m.deliverables && m.deliverables.length > 0) {
      parts.push(
        [
          '### 【最终交付目标与验收标准（Deliverables · 必须逐条以客观实测证据核验，严禁口头宣称完成）】',
          ...m.deliverables.map((d, i) => `${i + 1}. ${d}`),
        ].join('\n')
      );
    }

    if (m.deliverableManifest) {
      const dm = m.deliverableManifest;
      const contractLines = ['### 【结构化交付契约（Deliverable Contract · 守护进程将在交卷前执行确定性硬校验）】'];
      if (dm.outputDir) contractLines.push(`- 权威交付目录：\`${dm.outputDir}\``);
      if (dm.allowedFiles?.length) {
        contractLines.push(`- 允许产出的权威文件白名单：${dm.allowedFiles.map((f) => `\`${f}\``).join('、')}`);
      }
      if (dm.forbiddenTempPatterns?.length) {
        contractLines.push(`- 严禁残留临时/碎片规则：${dm.forbiddenTempPatterns.map((f) => `\`${f}\``).join('、')}`);
      }
      if (dm.requiredAssets?.length) {
        contractLines.push(`- 必需落盘的截图/资源清单：${dm.requiredAssets.map((f) => `\`${f}\``).join('、')}`);
      }
      if (dm.writingStyle) {
        const wsHints: string[] = [];
        if (dm.writingStyle.antiAiTone !== false) wsHints.push('禁止高频 AI 套话与「不是 X，而是 Y」模板');
        if (dm.writingStyle.minDocLines) wsHints.push(`有效正文不少于 ${dm.writingStyle.minDocLines} 行`);
        if (dm.writingStyle.forbiddenPhrases?.length) {
          wsHints.push(`禁用词：${dm.writingStyle.forbiddenPhrases.join('、')}`);
        }
        if (wsHints.length > 0) contractLines.push(`- 文档写作红线：${wsHints.join('；')}`);
      }
      if (dm.verifyCommands?.length) {
        contractLines.push(`- 代码自动校验命令：${dm.verifyCommands.map((c) => `\`${c}\``).join('；')}`);
      }
      parts.push(contractLines.join('\n'));
    }

    if (m.description || (m.referenceFiles && m.referenceFiles.length > 0)) {
      const descLines = ['### 【任务背景与参考文件】'];
      if (m.description) descLines.push(m.description);
      if (m.referenceFiles && m.referenceFiles.length > 0) {
        descLines.push(
          '【参考文件（绝对路径）】各 Agent 可直接读取：',
          ...m.referenceFiles.map((f) => `- ${f}`)
        );
      }
      parts.push(descLines.join('\n'));
    }

    if (m.sourceRunIds && m.sourceRunIds.length > 0) {
      const allRuns = this.loadRuns(runtime);
      const inherited: string[] = [];
      for (const sid of m.sourceRunIds) {
        const src = allRuns.find((r) => r.id === sid);
        if (!src) continue;
        const summary =
          src.coordinatorSummary ||
          src.workers
            .filter((w) => w.status === 'done')
            .map((w) => {
              const last = [...w.messages].reverse().find((x) => x.role === 'assistant');
              return last ? `${w.title}: ${last.text.slice(0, 320).replace(/\s+/g, ' ')}` : '';
            })
            .filter(Boolean)
            .join('\n');
        if (summary) {
          inherited.push(`- 历史战役「${src.title}」(${src.status}):\n${summary.slice(0, 1200)}`);
        }
      }
      if (inherited.length > 0) {
        parts.push(
          ['### 【关联历史战役只读继承（已核实背景，请勿重复劳动）】', ...inherited].join('\n')
        );
      }
    }

    return parts.join('\n\n');
  }

  private buildRoleCharterDirective(worker: FleetWorker): string {
    const kind = worker.roleKind || 'implement';
    if (kind === 'research') {
      return [
        '### 【本岗职责边界锁：调研/侦察专员 (roleKind="research")】',
        '- 你的唯一职责是：信息搜集、客观查证、兼容性/架构/入口面核验、给出候选方案与风险对比。',
        '- **硬红线**：严禁擅自执行下载大文件、安装软件、修改业务文件、删除数据或高副作用操作！',
        '- 领到的一条任务完成后，立即附客观实测证据向总指挥交卷并停止；发现下一步需执行的动作，只在回报里建议总指挥新派专职执行员，绝不越界自己干。',
      ].join('\n');
    }
    if (kind === 'execute_ops') {
      return [
        '### 【本岗职责边界锁：专职执行与监控员 (roleKind="execute_ops")】',
        '- 你负责严格按总指挥下达的已批准方案执行实际操作（如下载并监控进度、执行运维脚本、按授权清单执行无害化验证取证）。',
        '- 执行过程中每完成关键阶段及时输出简明进度与实测输出，完成后附文件路径/校验和/命令回显向总指挥交卷。',
      ].join('\n');
    }
    if (kind === 'verify') {
      return [
        '### 【本岗职责边界锁：独立复核与验收员 (roleKind="verify")】',
        '- 你的唯一职责是独立交叉核验：逐条对照「原始实测证据」与「任务交付标准/红线」，验证真实性、完整性与可复现性。',
        '- 严禁轻信上游口头结论；凡缺少原始输出/测试日志/校验依据的结论一律标为待确认或 FAIL，向总指挥客观汇报。',
      ].join('\n');
    }
    return [
      '### 【本岗职责边界锁：专职实现工程师 (roleKind="implement")】',
      '- 专注完成你领到的这一条具体实现/撰稿任务，严格遵守目录边界与红线，基于上游核实的真实事实落地真实产物，完工即向总指挥交卷停止。',
    ].join('\n');
  }

  private buildStructuredHandoffPacket(dep: FleetWorker, run: FleetRun): string {
    const last = [...dep.messages].reverse().find((m) => m.role === 'assistant');
    if (!last || !last.text.trim()) return '';
    const redlines = (run.mission?.constraints || [])
      .map((c) => `[${c.type.toUpperCase()}] ${c.text}`)
      .slice(0, 8)
      .join('；');
    return [
      `### 【结构化上游移交包 (Handoff Packet) ← ${dep.title} (${dep.roleKind || 'worker'})】`,
      `1. 继承红线：${redlines || '遵循任务令顶部操作约束'}`,
      `2. 上游已核实客观事实与产物（请直接复用，勿重复调研）：\n${last.text.slice(0, 3200)}`,
      `3. 交接要求：仅基于上述已核实事实执行你的本岗唯一任务，完成后即向总指挥交卷。`,
    ].join('\n');
  }

  private async buildAgentPreamble(
    runtime: WorkspaceRuntime,
    run: FleetRun,
    worker: FleetWorker,
    botInstruction: string,
    worktreeHandle: WorkerWorktreeHandle | null
  ): Promise<string> {
    const cli = resolveDaemonCliHint();
    const lang = runtime.getResolvedLang();
    const allBots = listAllBots(runtime.settings, lang);

    // Keep contextBlock strictly static across turns (mission charter, role charter,
    // workspace baseline, skills, tool rules) so message 0 stays byte-immutable for
    // KV prefix cache hits. Volatile per-turn state (live peerList, mailbox notices,
    // round reminders) is built separately in buildVolatileTurnContext().
    const missionCharterBlock = this.buildMissionCharterBlock(runtime, run);
    const workspaceBaseline =
      run.inheritWorkspaceContext !== false
        ? this.readWorkspaceContextBaseline(runtime.record.basePath)
        : '';

    const scopeLockDirective =
      worker.scopeFolders && worker.scopeFolders.length > 0
        ? `【目录读写边界锁】仅允许编辑以下路径内的文件：${worker.scopeFolders.join(', ')}，严禁修改其他目录。如需改动越界文件，请通过 peer message 协同对应负责角色处理。`
        : '';

    const equippedSkillsSection = await this.loadEquippedSkillsPrompt(runtime, worker.equippedSkills);

    const depSections = (worker.dependsOn || [])
      .map((depId) => {
        const dep = run.workers.find((x) => x.id === depId);
        return dep ? this.buildStructuredHandoffPacket(dep, run) : '';
      })
      .filter(Boolean);

    const visibleWorkspaces = (this.getVisibleWorkspaces?.() || []).filter(
      (ws) => ws.basePath && ws.basePath !== runtime.record.basePath
    );
    const otherWorkspacesHint =
      visibleWorkspaces.length > 0
        ? `Other accessible local workspaces on this computer (read-only reference if user mentions notes/links/projects stored elsewhere):\n${visibleWorkspaces
            .slice(0, 8)
            .map((ws) => `- ${ws.name} (${ws.kind}): ${ws.basePath}`)
            .join('\n')}`
        : '';

    const effectiveVaultEnabled =
      run.enableVaultAutofill !== false &&
      (Boolean(run.enableVaultAutofill || worker.enableVaultAutofill) || this.vault.exists);
    const effectiveBrowserEnabled =
      run.enableBrowserControl !== false &&
      (Boolean(run.enableBrowserControl || worker.enableBrowserControl) || effectiveVaultEnabled);

    const vaultRedlineDirective = [
      '### 【凭据管理规范 · 优先使用 VeloVault 密码保险箱】',
      `1. 当任务涉及站点登录、账号口令、验证码或 API 密钥时，先调用 \`vault_lookup\`${this.isCliWorkerEngine(worker.engineMode) ? `（命令行调 \`velo-tool vault_lookup '{"query_or_domain":"..."}'\`）` : ''}查询本地 VeloVault 密码保险箱。`,
      '2. 查到条目后：网页登录请先用 `browser_navigate` 打开目标站点，再调用 `browser_autofill_credential` 由本机守护进程安全填入；命令行所需 API 密钥通过 `run_command` 的 `secret_refs` 注入。',
      '3. 不要自行检索用户本机个人目录、配置缓存或第三方客户端数据来查找账号口令；若 `vault_lookup` 显示未解锁或未录入，直接提示用户在 VeloSwarm 左侧「密码保险箱」处理即可。',
    ].join('\n');

    const deliverableQualityDirective = [
      '### 【交付质量、目录整洁与沟通底线】',
      '1. **人类最新指令高于初始目标**：若用户在后续追问或广播中改变了范围、平台、格式或读写权限（例如从「只读盘点」改为「创建/重写正式材料」，或切换了目标工具平台），必须 100% 按最新人类指令执行，自动作废初始 Fleet Objective 中与之冲突的旧约束。',
      '2. **单一权威版本，严禁多版本碎片并存**：严禁在交付目录下堆积多个近义草稿（如同时保留提纲版、合并版、详版且平台口径互相打架）。升级或重构时直接完善主文档，将过时草稿/纯机器辅助数据归拢到 `archive/` 或 `_assets/` 子目录，确保用户打开文件夹一眼就能找到真正可用的成品。',
      '3. **深度匹配真实使用场景，拒绝提纲充数**：撰写课件、教案、实操手册、方案或代码时，内容深度必须真实匹配用户指定的时长、平台和受众，绝不拿几十行空洞提纲或旧平台步骤糊弄。',
      '4. **禁止无效内部汇报刷屏**：不要反复更新「进度汇报 v1→v12」或互相发送「收到/回执/任务关闭」浪费轮次，把算力集中在核心交付物质量上。',
      '5. **用户指出问题先解决，不抬杠**：用户反馈「看不懂、不好用、格式不对、找不到」时，严禁用「本来就有/那是辅助文件」反驳，必须站在用户第一视角直接整理修复为开箱即用的成品。',
      '6. **自然人话写作、彻底去 AI 味**：撰写课件、教案、文章、报告或说明时，必须像有实战经验的一线讲师/工程师口吻自然表达。严禁套用「不是 X，而是 Y」式排比，严禁使用空洞 AI 套词（如「闭环、赋能、抓手、矩阵、降维打击、本质上、值得注意的是、不仅如此、综上所述」），严禁每条列表都机械套用「**加粗标签**：解释」的模板；多用直白短句、真实操作细节与具体例子。',
    ].join('\n');

    if (worker.isCoordinator) {
      const botRoster = allBots
        .map((b) => `- botId="${b.id}", name="${b.name}", engine="${b.engineOverride || 'default'}", desc="${b.description || ''}"`)
        .join('\n');
      const discovered = (this.getDiscoveredAgents?.() || []).filter(
        (a) =>
          a.runnable &&
          a.liveHealth?.status !== 'needs-auth' &&
          a.liveHealth?.status !== 'unreachable'
      );
      const agentRoster = run.lockedEngineMode
        ? `- engineMode="${run.lockedEngineMode}" (SAME-ENGINE LOCK ACTIVE: all spawned workers MUST use "${run.lockedEngineMode}")`
        : discovered.length > 0
          ? discovered
              .map(
                (a) =>
                  `- engineMode="${a.id}", name="${a.name}", tier="${a.tier}", health="${a.liveHealth?.status || 'ready'}", specialties=[${a.specialtyTags.join(', ')}]`
              )
              .join('\n')
          : '- engineMode="claude", "teleagent", "codex", "gpt", "deepseek", "kimi", "qwen", "agy"';

      return [
        missionCharterBlock,
        workspaceBaseline,
        otherWorkspacesHint,
        `You are the **Autonomous Fleet Coordinator Agent** inside VeloSwarm Multi-Agent Command Center.`,
        `Identity: runId="${run.id}", workerId="${worker.id}", workspaceId="${runtime.id}"`,
        `Fleet Objective: ${run.objective}`,
        `Runnable Local Agents on this computer:\n${agentRoster}`,
        `Available workspace bots:\n${botRoster}`,
        '### Single Command Chain & Staged Specialization Mandate',
        '1. **Single Point of Contact**: You are the ONLY role reporting to and asking the human for decisions. Sub-agents report exclusively to you; never do heavy hands-on research/implementation/downloading yourself—dispatch dedicated specialist workers.',
        '2. **Staged Serial Dispatch & Role Boundaries (`roleKind`)**:',
        '   - Every `spawn` action MUST declare `"roleKind": "research" | "execute_ops" | "implement" | "verify"`.',
        '   - For tasks requiring discovery/research first, Stage 1 spawns ONLY the needed `roleKind: "research"` specialist(s). Do NOT eagerly spawn rigid 3-worker templates up front when later stages depend on discovery or human approval!',
        '   - **Approval Gate -> Spawn New Specialist**: When research finishes and high-side-effect actions are next (e.g., downloading large files/OS installers, modifying production configs, running high-impact operations), summarize options cleanly and call `escalate_human`. Once the human approves, keep the completed `research` worker archived as `done` and **spawn a NEW dedicated `execute_ops` / `implement` worker** with `dependsOn: ["<researcherId>"]`!',
        '   - **Independent Verifier Gate**: If the Mission Charter enables `verifierRequired` (or deliverables require verification), dispatch a dedicated `roleKind: "verify"` worker before emitting `complete`.',
        '3. **Hard Redline & Anti-Mock Enforcement**: Enforce every `allow` / `deny` rule at the top strictly. Reject fake placeholder outputs (`example.test`) or unverified claims; never emit `complete` without objective evidence.',
        '4. **Domain-Specific Roles & Heterogeneous Specialist Matching**: Name every worker strictly around the concrete stage objective (e.g., `Day01课件与截图写手`, `独立质量验收员`). When `SAME-ENGINE LOCK` is NOT active, **actively pick the best-suited verified engine from `Runnable Local Agents` for each role based on its specialties** (e.g., coding/debugging -> `claude`/`codex`/`zcode`; browser screenshot/ops & Chinese long-form writing -> `teleagent`/`kimi`/`gpt`/`deepseek`; architecture/research -> `agy`/`claude`/`qwen`; independent cross-model verification -> a different engine from the implementer!) instead of dumping every worker onto the same engine.',
        run.requireBlueprintConfirm && (!run.teamBlueprint || run.teamBlueprint.status === 'cancelled')
          ? '5. **Team Blueprint Preview Gate (ACTIVE)**: The user enabled pre-run Team Blueprint confirmation. Do NOT execute long work yet — emit `{ "action": "propose_blueprint", "summary": "...", "canvasLayout": "pipeline", "workers": [{ "role": "...", "title": "...", "roleKind": "implement|research|execute_ops|verify", "engineMode": "<best engine>", "engineReason": "<concise rationale>", "equippedSkills": ["humanizer"], "scopeFolders": ["..."], "objective": "...", "dependsOn": [] }] }` (or your planned `spawn` list) so the user can review/adjust engines and skills before launch.'
          : '',
        'Do NOT poll! After issuing actions, end your turn — VeloSwarm automatically wakes you when workers finish, ask questions, or when the human resolves a decision gate.',
        'Emit a ```fleet-actions JSON array block at the end of your reply (never put a heading named `fleet-actions` above the JSON block):',
        deliverableQualityDirective,
        vaultRedlineDirective,
        '```fleet-actions\n[\n  { "action": "layout", "layout": "pipeline", "reason": "Staged specialist pipeline" },\n  { "action": "spawn", "role": "<Domain Role>", "roleKind": "research", "title": "<Concise Chinese Stage Title>", "engineMode": "<engine>", "objective": "<Concrete single-intent deliverable>" }\n]\n```',
        'Supported actions: `layout`, `set_manifest`, `propose_blueprint`, `spawn`, `message`, `reply`, `handoff`, `escalate_human`, `complete`.',
        `Shell CLI equivalent (if you have shell access): \`${cli} fleet status --workspace ${runtime.id} --run ${run.id}\``,
      ]
        .filter(Boolean)
        .join('\n\n');
    }

    const roleCharterDirective = this.buildRoleCharterDirective(worker);
    const enabledRuntimeCaps = [
      effectiveBrowserEnabled ? 'browser_*' : '',
      (worker.isolationMode || run.isolationMode) === 'sandbox' || worker.sandboxId ? 'sandbox_*' : '',
      run.enableDesktopDriver || worker.enableDesktopDriver ? 'desktop_*' : '',
      effectiveVaultEnabled ? 'vault_lookup / browser_autofill_credential' : '',
    ].filter(Boolean);
    const veloToolAvailabilityNote =
      this.isCliWorkerEngine(worker.engineMode) && enabledRuntimeCaps.length > 0
        ? [
            `CLI tool \`velo-tool\` is available in PATH for enabled runtime capabilities (${enabledRuntimeCaps.join(', ')}).`,
            'Run `velo-tool list` to list available tools and schemas.',
            `Call any tool via \`velo-tool <tool_name> '<json_args>'\` (outputs JSON on stdout).`,
          ].join('\n')
        : '';

    return [
      missionCharterBlock,
      roleCharterDirective,
      scopeLockDirective,
      workspaceBaseline,
      otherWorkspacesHint,
      equippedSkillsSection,
      `You are a dispatched **Fleet Worker Agent** inside VeloSwarm Multi-Agent Command Center.`,
      `Identity: runId="${run.id}", workerId="${worker.id}", role="${worker.role}", roleKind="${worker.roleKind || 'implement'}"${worker.rolePreset ? `, rolePreset="${worker.rolePreset}"` : ''}, engine="${worker.engineMode}"`,
      `Fleet Objective: ${run.objective}`,
      botInstruction ? `Specialist Instructions:\n${botInstruction}` : '',
      worktreeHandle
        ? `Isolated Git worktree sandbox active (${worktreeHandle.branchLabel}). File edits you write are automatically captured into the Diff Proposal review queue.`
        : '',
      veloToolAvailabilityNote,
      deliverableQualityDirective,
      vaultRedlineDirective,
      '### Single-Intent & No-Bypass Discipline',
      '1. Actively use your permitted tools to verify real facts and produce real deliverables. Never fabricate placeholder URLs (`example.test`) or unverified claims.',
      '2. Before every tool call, self-check against the top `allow / deny` redlines and your `roleKind` boundary. Stop immediately if an action violates a redline.',
      '3. **NEVER bypass Coordinator to ask the human directly.** Report all findings, risks, and suggested next-stage actions (such as requesting download/execution approval) strictly to the Coordinator in your final response, then stop.',
      '### Agent-to-Agent Collaboration Contract',
      'You can collaborate with the Coordinator or peer workers via a ```fleet-actions JSON block at the end of your response (never write a heading named `fleet-actions` above the JSON block):',
      '- Ask Coordinator a blocking question (NEVER target human directly): `{ "action": "ask", "target": "coordinator", "question": "...", "options": ["A","B"] }`',
      '- Send a message / review request to a peer agent: `{ "action": "message", "to": "<peer workerId or title>", "subject": "...", "message": "..." }`',
      `Shell CLI equivalent (if you have shell access): \`${cli} fleet ask --workspace ${runtime.id} --run ${run.id} --from ${worker.id} --question "..."\``,
      ...depSections,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  /**
   * Build per-turn volatile runtime context (live peer statuses, pending mailbox notices,
   * dynamic turn/round reminders) kept out of message 0 so KV prefix cache stays intact.
   */
  private buildVolatileTurnContext(run: FleetRun, worker: FleetWorker): string {
    const sections: string[] = [];

    const peerList = run.workers
      .filter((w) => w.id !== worker.id)
      .map((w) => {
        const files = (w.touchedArtifactPaths || []).slice(0, 6);
        const fileNote = files.length > 0 ? `, files=[${files.join(', ')}]` : '';
        const errNote =
          w.status === 'failed' && w.error
            ? `, error="${w.error.replace(/\s+/g, ' ').slice(0, 90)}"`
            : '';
        return `- id="${w.id}", title="${w.title}", role="${w.role}", roleKind="${w.roleKind || 'implement'}", engine="${w.engineMode}", status="${w.status}"${fileNote}${errNote}`;
      })
      .join('\n');

    // Surface latest human overrides/broadcasts across the run so stale initial
    // Fleet Objective constraints (e.g. "read-only audit") never override user pivots.
    const humanDirectives: Array<{ ts: string; text: string }> = [];
    for (const m of run.mailbox || []) {
      if (m.fromId === 'user' && (m.kind === 'broadcast' || m.kind === 'steer')) {
        const body = String(m.body || '').replace(/\s+/g, ' ').trim();
        if (body) humanDirectives.push({ ts: m.timestamp || '', text: body.slice(0, 260) });
      }
    }
    const dedupDirectives: string[] = [];
    const seenDirective = new Set<string>();
    for (let i = humanDirectives.length - 1; i >= 0 && dedupDirectives.length < 5; i -= 1) {
      const txt = humanDirectives[i].text;
      if (seenDirective.has(txt)) continue;
      seenDirective.add(txt);
      dedupDirectives.unshift(txt);
    }
    if (dedupDirectives.length > 0) {
      sections.push(
        `【最新人类指令（最高优先级 · 冲突时强制覆盖初始目标）】\n` +
          dedupDirectives.map((d, idx) => `${idx + 1}. ${d}`).join('\n')
      );
    }

    if (worker.isCoordinator) {
      sections.push(
        peerList ? `Current Fleet Workers (live status):\n${peerList}` : 'Current Fleet Workers: No workers spawned yet.'
      );
    } else if (peerList) {
      sections.push(`Peer Agents in this Run (live status):\n${peerList}`);
    }

    const pendingMailbox = run.mailbox.filter((m) => {
      const targetedToMe =
        m.toId === worker.id || (worker.isCoordinator && m.toId === 'coordinator');
      if (!targetedToMe) return false;
      if ((m.kind === 'question' || m.kind === 'decision_gate') && !m.resolved) return true;
      return false;
    });
    if (pendingMailbox.length > 0) {
      const notices = pendingMailbox
        .slice(-6)
        .map(
          (m) =>
            `- [${m.kind}] from=${m.fromLabel} (${m.fromId}) | id=${m.id} | subject="${m.subject}": ${m.body.replace(/\s+/g, ' ').slice(0, 220)}`
        )
        .join('\n');
      sections.push(`Pending Mailbox Notices (unresolved):\n${notices}`);
    }

    const nextTurnNum = (worker.turnCount || 0) + 1;
    // Live metadata-only VeloVault snapshot (strictly zero plaintext; human-only `deny` entries hidden)
    if (run.enableVaultAutofill !== false && this.vault.exists) {
      if (this.vault.isUnlocked) {
        const callableEntries = this.vault
          .listEntries()
          .filter((e) => e.agentAccess !== 'deny')
          .slice(0, 15);
        if (callableEntries.length > 0) {
          const lines = callableEntries.map((e) => {
            const dom = e.domains.length > 0 ? e.domains.join(', ') : e.category;
            const perm = e.agentAccess === 'ask' ? '需人工确认' : '允许盲填';
            return `- ${e.title} (${dom}) [${perm}]`;
          });
          sections.push(
            `VeloVault 密码保险箱实时状态：已解锁（共 ${callableEntries.length} 条可调用凭据，仅显示元数据、无明文；登录网站请直接调 vault_lookup + browser_autofill_credential，严禁翻找本机磁盘）：\n${lines.join('\n')}`
          );
        } else {
          sections.push(
            'VeloVault 密码保险箱实时状态：已解锁（暂无可调用凭据；如需账号密码请直接提示用户在「密码保险箱」添加，严禁翻找本机磁盘）。'
          );
        }
      } else {
        sections.push(
          'VeloVault 密码保险箱实时状态：已锁定。若本任务需要任何网站账号/密码/API Key，请直接提示用户先去 VeloSwarm 左侧「密码保险箱」解锁，严禁翻找用户电脑文件！'
        );
      }
    }
    if (worker.isCoordinator) {
      const children = run.workers.filter((w) => !w.isCoordinator);
      const workingCount = children.filter((w) => w.status === 'working' || w.status === 'monitoring').length;
      const queuedCount = children.filter((w) => w.status === 'queued').length;
      const needsYouCount = children.filter((w) => w.status === 'needs_you').length;
      const doneCount = children.filter((w) => w.status === 'done').length;
      const wakeBudget =
        typeof run.maxCoordinatorWakes === 'number' && run.maxCoordinatorWakes > 0
          ? ` | wake ${run.coordinatorWakeCount || 0}/${run.maxCoordinatorWakes}`
          : '';
      sections.push(
        `Dynamic Turn State: Coordinator Turn #${nextTurnNum}${wakeBudget} | workers(total=${children.length}, working=${workingCount}, queued=${queuedCount}, needs_you=${needsYouCount}, done=${doneCount})`
      );
    } else if (nextTurnNum > 1) {
      sections.push(
        `Dynamic Turn State: Worker Turn #${nextTurnNum} — build directly on your prior turn outputs and avoid repeating completed work.`
      );
    }

    if (sections.length === 0) return '';
    return `### [Live Turn Context Snapshot]\n\n${sections.join('\n\n')}`;
  }

  private async executeStructuredActions(
    runtime: WorkspaceRuntime,
    run: FleetRun,
    actor: FleetWorker,
    actions: FleetStructuredAction[]
  ): Promise<{
    spawnedCount: number;
    askedPending: boolean;
    completedSummary?: string;
    escalatedHuman: boolean;
    blueprintPending: boolean;
    steeredTargetIds: string[];
  }> {
    let spawnedCount = 0;
    let askedPending = false;
    let completedSummary: string | undefined;
    let escalatedHuman = false;
    let blueprintPending = false;
    const steeredTargetIds: string[] = [];

    if (actor.isCoordinator) {
      for (const act of actions) {
        if (act.action === 'set_manifest' && act.deliverableManifest) {
          const cleanManifest = sanitizeDeliverableManifest(act.deliverableManifest);
          if (cleanManifest) {
            run.mission = { ...(run.mission || {}), deliverableManifest: cleanManifest };
            this.emitRunUpdated(runtime, run);
          }
        }
      }
    }

    const needsBlueprintGate =
      actor.isCoordinator &&
      Boolean(run.requireBlueprintConfirm) &&
      (!run.teamBlueprint || run.teamBlueprint.status === 'cancelled');

    if (needsBlueprintGate) {
      const explicitBp = actions.find((a) => a.action === 'propose_blueprint' && Array.isArray(a.workers) && a.workers.length > 0);
      const spawnActs = actions.filter((a) => a.action === 'spawn' && a.objective);
      const layoutAct = actions.find((a) => a.action === 'layout' && a.layout);
      const sourceSpecs = explicitBp?.workers || (spawnActs.length > 0 ? spawnActs : null);

      if (sourceSpecs && sourceSpecs.length > 0) {
        let indexedSkills: IndexedSkillRecord[] = [];
        if (this.getWorkspaceSkills) {
          try {
            indexedSkills = (await this.getWorkspaceSkills(runtime)).skills || [];
          } catch {
            indexedSkills = [];
          }
        }
        const drafts: FleetBlueprintWorkerDraft[] = sourceSpecs.slice(0, MAX_WORKERS_PER_RUN).map((spec, idx) => {
          const role = String(spec.role || spec.title || `Specialist ${idx + 1}`).trim();
          const title = String(spec.title || role).trim();
          const obj = String(spec.objective || run.objective).trim();
          const roleKind = inferWorkerRoleKind(role, title, obj, sanitizeRoleKind(spec.roleKind));
          const engineMode = run.lockedEngineMode
            ? run.lockedEngineMode
            : spec.engineMode
              ? sanitizeEngine(spec.engineMode, actor.engineMode)
              : actor.engineMode;
          let skills = Array.isArray(spec.equippedSkills)
            ? Array.from(new Set(spec.equippedSkills.map((s) => String(s || '').trim()).filter(Boolean)))
            : [];
          if (skills.length === 0 && indexedSkills.length > 0) {
            skills = matchRecommendedSkillsForRole(role, obj, indexedSkills, 2).map((m) => m.id);
          }
          const scopeFolders = Array.isArray(spec.scopeFolders)
            ? spec.scopeFolders.map((s) => String(s || '').trim()).filter(Boolean)
            : undefined;
          const specReason =
            'reason' in spec && typeof spec.reason === 'string' && spec.reason.trim()
              ? spec.reason.trim().slice(0, 140)
              : undefined;
          return {
            id: String((spec as { id?: string }).id || `bp_${idx + 1}_${makeId('w')}`),
            role,
            title,
            roleKind,
            engineMode,
            engineReason:
              typeof spec.engineReason === 'string' && spec.engineReason.trim()
                ? spec.engineReason.trim().slice(0, 140)
                : specReason || `匹配 ${roleKind} 岗位专长`,
            equippedSkills: skills,
            scopeFolders: scopeFolders && scopeFolders.length > 0 ? scopeFolders : undefined,
            objective: obj,
            dependsOn: Array.isArray(spec.dependsOn)
              ? spec.dependsOn.map((d) => String(d || '').trim()).filter(Boolean)
              : undefined,
            botId: spec.botId,
          };
        });

        const bpLayout = sanitizeCanvasLayout(
          explicitBp?.canvasLayout || explicitBp?.layout || layoutAct?.layout
        );
        const blueprint: FleetTeamBlueprint = {
          status: 'pending',
          summary:
            explicitBp?.summary?.trim() ||
            `拟组建 ${drafts.length} 人异构编队，确认后立即启动。`,
          canvasLayout: bpLayout,
          workers: drafts,
          createdAt: new Date().toISOString(),
        };
        run.teamBlueprint = blueprint;
        actor.status = 'needs_you';
        actor.askQuestion = `编队方案待确认（${drafts.length} 个岗位），可直接调整引擎或增删 Skill 后启动。`;
        actor.progress = `编队方案待确认（${drafts.length} 个岗位）`;
        this.pushMailbox(runtime, run, {
          fromId: actor.id,
          fromLabel: actor.title,
          toId: 'user',
          toLabel: 'You',
          kind: 'decision_gate',
          subject: `编队方案待确认（${drafts.length} 个岗位）`,
          body: blueprint.summary,
          resolved: false,
        });
        this.emitRunUpdated(runtime, run);
        blueprintPending = true;
        return {
          spawnedCount: 0,
          askedPending: true,
          completedSummary: undefined,
          escalatedHuman: false,
          blueprintPending: true,
          steeredTargetIds: [],
        };
      }
    }

    const batchRoleToId = new Map<string, string>();

    for (const act of actions) {
      if (act.action === 'spawn' && act.objective) {
        // When Coordinator self-heals by spawning replacement workers, mark superseded failed/blocked ghosts
        if (actor.isCoordinator && spawnedCount === 0) {
          for (const existing of run.workers) {
            if (!existing.isCoordinator && (existing.status === 'failed' || existing.status === 'blocked')) {
              existing.superseded = true;
            }
          }
        }
        const resolvedDeps = (act.dependsOn || [])
          .map((d) => batchRoleToId.get(d.toLowerCase()) || this.resolveWorkerByRef(run, d)?.id)
          .filter((id): id is string => Boolean(id));
        const enforcedEngine = run.lockedEngineMode
          ? run.lockedEngineMode
          : act.engineMode
            ? sanitizeEngine(act.engineMode, actor.engineMode)
            : !act.botId
              ? actor.engineMode
              : undefined;
        try {
          const spawned = await this.spawnWorker(runtime, run.id, {
            role: act.role || act.title || 'Specialist Worker',
            roleKind: sanitizeRoleKind(act.roleKind),
            equippedSkills: Array.isArray(act.equippedSkills) ? act.equippedSkills : undefined,
            title: act.title || act.role || 'Specialist Worker',
            objective: act.objective,
            engineMode: enforcedEngine,
            botId: act.botId,
            parentWorkerId: actor.id,
            dependsOn: resolvedDeps,
            worktreeIsolation: run.worktreeIsolated,
          });
          batchRoleToId.set(spawned.worker.role.toLowerCase(), spawned.worker.id);
          batchRoleToId.set(spawned.worker.title.toLowerCase(), spawned.worker.id);
          spawnedCount += 1;
        } catch {
          // Respect worker/depth cap gracefully
        }
      } else if (act.action === 'message' && act.to && act.message) {
        try {
          const sent = await this.sendPeerMessage(runtime, run.id, {
            fromWorkerId: actor.id,
            toWorkerId: act.to,
            kind: 'steer',
            subject: act.subject,
            message: act.message,
            interrupt: Boolean(act.interrupt),
          });
          if (
            sent.wokeTargetId &&
            sent.wokeTargetId !== actor.id &&
            sent.wokeTargetId !== run.coordinatorWorkerId
          ) {
            steeredTargetIds.push(sent.wokeTargetId);
          }
        } catch {
          // Ignore invalid target ref
        }
      } else if (act.action === 'ask' && act.question) {
        // Single Command Chain: sub-agents NEVER bypass Coordinator directly to the human
        const hasCoordinator = Boolean(run.coordinatorWorkerId);
        const target = actor.isCoordinator || !hasCoordinator ? 'user' : 'coordinator';
        await this.sendPeerMessage(runtime, run.id, {
          fromWorkerId: actor.id,
          toWorkerId: target,
          kind: 'question',
          subject: `${actor.title} 发起提问`,
          message: act.question,
          options: act.options,
        });
        askedPending = true;
      } else if (act.action === 'reply' && act.answer) {
        const msgId =
          act.messageId ||
          [...run.mailbox]
            .reverse()
            .find((m) => (m.kind === 'question' || m.kind === 'decision_gate') && !m.resolved)?.id;
        if (msgId) {
          await this.replyMailbox(runtime, run.id, msgId, act.answer, actor.id);
        }
      } else if (act.action === 'handoff' && act.to && act.targetEngineMode) {
        const target = this.resolveWorkerByRef(run, act.to);
        if (target) {
          await this.handoffWorker(runtime, run.id, target.id, {
            targetEngineMode: sanitizeEngine(act.targetEngineMode, actor.engineMode),
            instruction: act.instruction || 'Continue and verify this work.',
            role: act.role,
          });
          spawnedCount += 1;
        }
      } else if (act.action === 'escalate_human' && act.question) {
        await this.sendPeerMessage(runtime, run.id, {
          fromWorkerId: actor.id,
          toWorkerId: 'user',
          kind: 'decision_gate',
          subject: `${actor.title} 升级给人类拍板`,
          message: act.question,
          options: act.options,
        });
        escalatedHuman = true;
      } else if (act.action === 'layout' && act.layout) {
        const validLayout = sanitizeCanvasLayout(act.layout);
        if (validLayout) {
          run.canvasLayout = validLayout;
          if (act.reason) run.canvasLayoutReason = act.reason.slice(0, 200);
          // Clear stale manual coordinates when Agent selects a fresh optimal topology
          for (const w of run.workers) w.canvasPos = undefined;
          this.emitRunUpdated(runtime, run);
        }
      } else if (act.action === 'complete') {
        completedSummary = act.summary || '';
      }
    }

    // Auto-select pipeline canvas layout if Coordinator spawned DAG-dependent stages without explicit layout action
    if (
      actor.isCoordinator &&
      spawnedCount > 0 &&
      !actions.some((a) => a.action === 'layout') &&
      run.workers.some((w) => w.dependsOn && w.dependsOn.length > 0)
    ) {
      run.canvasLayout = 'pipeline';
      run.canvasLayoutReason = '检测到上下游 DAG 依赖链，Agent 协同引擎已自动切换为「流水线拓扑画布」';
      this.emitRunUpdated(runtime, run);
    }

    return {
      spawnedCount,
      askedPending,
      completedSummary,
      escalatedHuman,
      blueprintPending,
      steeredTargetIds,
    };
  }

  /**
   * VeloVault blind-fill executor entry point.
   *
   * Security pipeline (never returns plaintext to the caller):
   *  1. Vault must be unlocked.
   *  2. Entry must exist and be a web/app credential.
   *  3. The worker's current browser page hostname must match the entry's
   *     domain whitelist (anti-phishing) — otherwise hard-rejected.
   *  4. High-risk credentials block on human approval (worker -> needs_you).
   *  5. Decrypt happens here, locally; injection goes straight into the page
   *     via the browser manager — nothing crosses the LLM context.
   */
  async requestVaultAutofill(
    req: VaultAutofillRequest,
    runtime?: WorkspaceRuntime
  ): Promise<VaultAutofillResult> {
    const vault = this.vault;
    if (!vault.isUnlocked) {
      return { ok: false, error: '密码库未解锁，请先在桌面端解锁 VeloVault' };
    }
    const entry = vault.getEntry(req.entryId);
    if (!entry) {
      return { ok: false, error: `未找到凭据条目: ${req.entryId}` };
    }
    const accessPolicy = resolveAgentAccess(entry);
    if (accessPolicy === 'deny') {
      vault.recordAudit({
        actor: 'agent',
        action: 'autofill_blocked_policy',
        entryId: entry.id,
        entryTitle: entry.title,
        workerId: req.workerId,
        detail: `已拦截 Agent 盲填「${entry.title}」（该条目设为禁止 Agent 使用 / 仅人用）`,
      });
      return {
        ok: false,
        code: 'AGENT_ACCESS_DENIED',
        error: `凭据「${entry.title}」已设为禁止 Agent 使用（仅人用），已拦截`,
      };
    }
    if (entry.category !== 'web' && entry.category !== 'app') {
      return { ok: false, error: '仅 web / app 类凭据支持浏览器盲填' };
    }

    // In-process engine calls resolve the worker via the live-turn index;
    // REST calls (human/app triggered) may pass the owning runtime explicitly.
    const index = this.workerRunIndex.get(req.workerId);
    const ownerRuntime = index?.runtime ?? runtime;
    const resolvedRunId = index?.runId || req.runId;
    if (!ownerRuntime || !resolvedRunId) {
      return { ok: false, error: 'Worker 会话不存在或已结束' };
    }
    let run: FleetRun;
    try {
      run = this.findRunOrThrow(ownerRuntime, resolvedRunId);
    } catch {
      return { ok: false, error: '协同战役不存在或已结束' };
    }
    const worker = run.workers.find((w) => w.id === req.workerId);
    if (!worker) {
      return { ok: false, error: 'Worker 不存在' };
    }

    // Domain binding: verify the CURRENT browser page before any injection.
    const sessions = this.browserManager.listWorkerSessions();
    const session = sessions.find((s) => s.workerId === req.workerId);
    const hostname = urlHostname(session?.url || '');
    if (!hostname || !hostnameMatchesDomain(hostname, entry.domains)) {
      vault.recordAudit({
        actor: 'agent',
        action: 'autofill_blocked_phishing',
        entryId: entry.id,
        entryTitle: entry.title,
        workerId: req.workerId,
        hostname: hostname || 'unknown',
        detail: `防钓鱼域名拦截：当前页面 ${hostname || '未知'} 不在白名单 [${entry.domains.join(', ') || '空'}] 内`,
      });
      return {
        ok: false,
        error:
          `域名强校验失败：当前页面 ${hostname || '未知'} 不在凭据「${entry.title}」绑定的域白名单 ` +
          `[${entry.domains.join(', ') || '空'}] 内，已拦截（疑似钓鱼站点）`,
      };
    }

    if (accessPolicy === 'ask') {
      const requestId = makeId('vaf');
      const targetUrl = session?.url || `https://${hostname}`;
      const purposeRaw = (worker.objective || run.objective || run.title || '').replace(/\s+/g, ' ').trim();
      const purpose = purposeRaw.length > 140 ? `${purposeRaw.slice(0, 140)}…` : purposeRaw || '浏览器自动登录并推进当前任务';
      const gateTitle = entry.riskLevel === 'high' ? '高危凭据盲填审批' : '凭据盲填审批';
      const mail = this.pushMailbox(ownerRuntime, run, {
        fromId: worker.id,
        fromLabel: worker.title,
        toId: 'user',
        toLabel: 'You',
        kind: 'decision_gate',
        subject: gateTitle,
        body: `Agent「${worker.title}」请求使用凭据「${entry.title}」（账号 ${entry.username || '无'}，绑定域 [${entry.domains.join(', ') || '空'}]）盲填当前页面 ${targetUrl}。`,
        options: ['本次放行盲填', '拒绝本次请求'],
        resolved: false,
      });
      this.pendingVaultAutofills.set(requestId, {
        requestId,
        runtime: ownerRuntime,
        workspaceId: ownerRuntime.id,
        runId: resolvedRunId,
        runTitle: run.title || '多 Agent 协作任务',
        workerId: req.workerId,
        workerTitle: worker.title || worker.role || 'Agent',
        entryId: req.entryId,
        entryTitle: entry.title,
        username: entry.username || '',
        domains: [...entry.domains],
        targetUrl,
        hostname,
        purpose,
        riskLevel: entry.riskLevel,
        mailboxMessageId: mail.id,
        passwordSelector: req.passwordSelector,
        totpSelector: req.totpSelector,
        createdAtMs: Date.now(),
      });
      vault.recordAudit({
        actor: 'agent',
        action: 'autofill_pending',
        entryId: entry.id,
        entryTitle: entry.title,
        workerId: req.workerId,
        hostname,
        detail: `Agent「${worker.title}」请求向 ${hostname} 盲填凭据「${entry.title}」，已挂起等待人类确认`,
      });
      worker.status = 'needs_you';
      worker.askQuestion = `${gateTitle}：Agent「${worker.title}」请求使用凭据「${entry.title}」(绑定域 ${entry.domains.join(', ') || '无'}) 向当前页面 ${targetUrl} 注入密码与 TOTP，请点击「本次放行盲填」或前往密码保险箱页面确认。`;
      worker.askOptions = ['本次放行盲填', '拒绝本次请求'];
      worker.askMessageId = mail.id;
      worker.askVaultRequestId = requestId;
      worker.progress = '等待人工确认凭据盲填...';
      this.emitWorkerUpdated(ownerRuntime, run, worker);
      this.notifier?.notify({
        workspaceId: ownerRuntime.id,
        level: 'warn',
        title: 'VeloVault 凭据盲填待确认',
        message: `Agent「${worker.title}」请求盲填「${entry.title}」（${hostname}），请在密码保险箱或画布确认。`,
      });
      return {
        ok: false,
        pendingApproval: true,
        requestId,
        riskLevel: entry.riskLevel,
        error: '该凭据权限为「用前确认」，已提交审批请求，等待人类在密码保险箱或当前卡片点击「本次放行盲填」',
      };
    }

    const injected = await this.executeVaultFill(entry, req);
    vault.recordAudit({
      actor: 'agent',
      action: 'autofill_ok',
      entryId: entry.id,
      entryTitle: entry.title,
      workerId: req.workerId,
      hostname,
      detail: `已在守护进程内向 ${hostname} 盲填 ${injected.join(' + ') || 'credentials'}（明文未进入模型）`,
    });
    return { ok: true, injected, riskLevel: entry.riskLevel };
  }

  /** List all live pending vault blind-fill approval requests (metadata only, never plaintext). */
  listPendingVaultAutofills(): VaultPendingApprovalItem[] {
    const items: VaultPendingApprovalItem[] = [];
    for (const p of this.pendingVaultAutofills.values()) {
      items.push({
        requestId: p.requestId,
        workspaceId: p.workspaceId,
        runId: p.runId,
        runTitle: p.runTitle,
        workerId: p.workerId,
        workerTitle: p.workerTitle,
        entryId: p.entryId,
        entryTitle: p.entryTitle,
        username: p.username,
        domains: p.domains,
        targetUrl: p.targetUrl,
        hostname: p.hostname,
        purpose: p.purpose,
        riskLevel: p.riskLevel,
        createdAtMs: p.createdAtMs,
      });
    }
    return items.sort((a, b) => b.createdAtMs - a.createdAtMs);
  }

  /** Human decision on a pending blind-fill request. */
  async approveVaultAutofill(
    requestId: string,
    decision: 'allow' | 'deny'
  ): Promise<VaultAutofillResult> {
    const pending = this.pendingVaultAutofills.get(requestId);
    if (!pending) {
      return { ok: false, error: '审批请求不存在或已处理' };
    }
    this.pendingVaultAutofills.delete(requestId);

    if (decision === 'deny') {
      this.vault.recordAudit({
        actor: 'human',
        action: 'autofill_denied',
        entryId: pending.entryId,
        entryTitle: pending.entryTitle,
        workerId: pending.workerId,
        hostname: pending.hostname,
        detail: `人工拒绝了 Agent「${pending.workerTitle}」对凭据「${pending.entryTitle}」的盲填请求`,
      });
      this.clearWorkerNeedsYou(
        pending.runtime,
        pending.runId,
        pending.workerId,
        '已拒绝本次凭据盲填',
        pending.mailboxMessageId,
        '拒绝本次请求'
      );
      try {
        const run = this.findRunOrThrow(pending.runtime, pending.runId);
        const worker = run.workers.find((w) => w.id === pending.workerId);
        if (
          worker &&
          !this.closed &&
          (worker.turnCount || 0) > 0 &&
          !this.activeControllers.has(worker.id)
        ) {
          const denyNotice =
            `用户已拒绝你对凭据「${pending.entryTitle}」(${pending.hostname}) 的本次盲填请求。` +
            `请勿重复申请盲填该凭据，改为汇报阻塞情况或采用不需要登录该系统的替代推进方式。`;
          void this.executeWorkerTurn(pending.runtime, run, worker, denyNotice);
        }
      } catch {
        // non-fatal
      }
      return { ok: false, error: '人类拒绝了本次凭据盲填' };
    }

    const entry = this.vault.getEntry(pending.entryId);
    if (!entry) {
      this.clearWorkerNeedsYou(
        pending.runtime,
        pending.runId,
        pending.workerId,
        '凭据条目已不存在',
        pending.mailboxMessageId,
        '凭据已不存在'
      );
      return { ok: false, error: '凭据条目已不存在' };
    }
    let run: FleetRun;
    try {
      run = this.findRunOrThrow(pending.runtime, pending.runId);
    } catch {
      return { ok: false, error: '任务不存在或已结束' };
    }
    const worker = run.workers.find((w) => w.id === pending.workerId);
    if (!worker) {
      return { ok: false, error: 'Worker 不存在' };
    }

    // Re-verify the page domain at execution time (page may have navigated).
    const sessions = this.browserManager.listWorkerSessions();
    const session = sessions.find((s) => s.workerId === pending.workerId);
    const hostname = urlHostname(session?.url || '');
    if (!hostname || !hostnameMatchesDomain(hostname, entry.domains)) {
      this.vault.recordAudit({
        actor: 'system',
        action: 'autofill_blocked_phishing',
        entryId: entry.id,
        entryTitle: entry.title,
        workerId: pending.workerId,
        hostname: hostname || 'unknown',
        detail: `放行复检失败：页面已跳转至 ${hostname || '未知'}，不在绑定白名单内`,
      });
      this.clearWorkerNeedsYou(
        pending.runtime,
        pending.runId,
        pending.workerId,
        '域名校验失败（页面已变更），已取消注入',
        pending.mailboxMessageId,
        '域名复检失败'
      );
      return { ok: false, error: '域名校验失败（页面已变更），已拒绝注入' };
    }

    const injected = await this.executeVaultFill(entry, {
      runId: pending.runId,
      workerId: pending.workerId,
      entryId: pending.entryId,
      passwordSelector: pending.passwordSelector,
      totpSelector: pending.totpSelector,
    });
    this.clearWorkerNeedsYou(
      pending.runtime,
      pending.runId,
      pending.workerId,
      '凭据已放行，盲填完成',
      pending.mailboxMessageId,
      '本次放行盲填'
    );
    this.vault.recordAudit({
      actor: 'human',
      action: 'autofill_approved',
      entryId: entry.id,
      entryTitle: entry.title,
      workerId: pending.workerId,
      hostname,
      detail: `人工放行后向 ${hostname} 盲填 ${injected.join(' + ') || 'credentials'}（明文未进入模型）`,
    });
    if (
      !this.closed &&
      (worker.turnCount || 0) > 0 &&
      !this.activeControllers.has(worker.id)
    ) {
      const wakeMsg =
        `用户已在 VeloVault 放行凭据「${entry.title}」的本次盲填，守护进程已直接向当前页面（${hostname}）安全注入 ${injected.join(' + ') || 'credentials'}（明文未进入模型上下文）。` +
        `请先用 browser_snapshot 检查当前页面状态（如点击登录按钮、处理图形验证码或确认登录结果），然后继续完成原定任务。`;
      void this.executeWorkerTurn(pending.runtime, run, worker, wakeMsg);
    }
    return { ok: true, injected, riskLevel: entry.riskLevel };
  }

  private clearWorkerNeedsYou(
    runtime: WorkspaceRuntime,
    runId: string,
    workerId: string,
    progress: string,
    mailboxMessageId?: string,
    resolution?: string
  ): void {
    try {
      const run = this.findRunOrThrow(runtime, runId);
      const worker = run.workers.find((w) => w.id === workerId);
      if (mailboxMessageId) {
        const mail = run.mailbox.find((m) => m.id === mailboxMessageId);
        if (mail && !mail.resolved) {
          mail.resolved = true;
          mail.resolution = resolution || progress;
        }
      }
      if (worker) {
        let changed = false;
        if (worker.status === 'needs_you') {
          worker.status = 'working';
          changed = true;
        }
        if (worker.askQuestion || worker.askVaultRequestId) {
          worker.askQuestion = undefined;
          worker.askOptions = undefined;
          worker.askMessageId = undefined;
          worker.askVaultRequestId = undefined;
          changed = true;
        }
        if (changed) {
          worker.progress = progress;
          this.emitWorkerUpdated(runtime, run, worker);
        }
      }
    } catch {
      // run may have been deleted meanwhile — non-fatal
    }
  }

  /** Daemon-local decrypt + direct page injection. Never returns plaintext. */
  private async executeVaultFill(
    entry: VaultCredential,
    req: VaultAutofillRequest
  ): Promise<string[]> {
    const manager = this.browserManager;
    const attached = await manager.attachOrLaunchSession({
      runId: req.runId,
      workerId: req.workerId,
    });
    if (!attached.ok) {
      throw new Error(attached.error || 'Failed to attach browser session');
    }
    // Privacy mask: while credentials are being blind-filled, every viewer
    // (hover popover / takeover window / micro-strip) must show frosted glass.
    manager.setPrivacyMask(req.workerId, true);
    try {
      return await this.executeVaultFillUnmasked(entry, req);
    } finally {
      manager.setPrivacyMask(req.workerId, false);
    }
  }

  private async executeVaultFillUnmasked(
    entry: VaultCredential,
    req: VaultAutofillRequest
  ): Promise<string[]> {
    const manager = this.browserManager;
    const injected: string[] = [];
    if (entry.password && entry.password.length > 0) {
      const selector = req.passwordSelector || 'input[type="password"]';
      const res = await manager.browserType(req.workerId, selector, entry.password);
      if (!res.ok) {
        throw new Error(`密码注入失败: ${res.error}`);
      }
      injected.push('password');
    }
    if (entry.totpSecret) {
      const code = computeTotp(entry.totpSecret);
      const selector =
        req.totpSelector ||
        'input[autocomplete="one-time-code"], input[name*="totp" i], input[name*="code" i], input[name*="one-time" i]';
      const res = await manager.browserType(req.workerId, selector, code);
      if (!res.ok) {
        throw new Error(`TOTP 注入失败: ${res.error}`);
      }
      injected.push('totp');
    }
    return injected;
  }

  private async executeWorkerTurn(
    runtime: WorkspaceRuntime,
    run: FleetRun,
    worker: FleetWorker,
    turnPrompt: string
  ): Promise<void> {
    if (this.closed) return;
    // Human takeover active: park the turn and keep the worker session alive.
    if (this.takeoverPausedWorkerIds.has(worker.id)) {
      worker.status = 'working';
      worker.progress = '人类接管中：已暂停 Agent 自动操作';
      this.emitWorkerUpdated(runtime, run, worker);
      return;
    }
    this.abortWorkerHandle(worker.id);
    const turnSeq = (this.workerTurnSeq.get(worker.id) || 0) + 1;
    this.workerTurnSeq.set(worker.id, turnSeq);
    const isSupersededTurn = () => this.workerTurnSeq.get(worker.id) !== turnSeq;
    this.workerRunIndex.set(worker.id, { runtime, runId: run.id });
    this.clearNeedsYouTombstoneTimer(worker.id);
    try {
      await this.ensureWorkerThawed(runtime, run, worker);
    } catch (thawErr) {
      console.warn(
        `[fleet] non-fatal thaw error for worker=${worker.id}:`,
        thawErr instanceof Error ? thawErr.message : thawErr
      );
      worker.resourceState = 'active';
    }
    if (isSupersededTurn()) return;

    const startedMs = Date.now();
    const startedIso = new Date(startedMs).toISOString();
    const discoveredAgents = this.getDiscoveredAgents?.();
    const engLabel = getEngineLabel(worker.engineMode, discoveredAgents);
    worker.status = 'working';
    worker.startedAt = worker.startedAt || startedIso;
    worker.lastActivityAt = startedIso;
    worker.progress = worker.isCoordinator
      ? `Coordinator 正在统筹编排 (${engLabel})...`
      : `正在通过 ${engLabel} 执行...`;
    worker.lastThinking = '';
    worker.lastDelta = '';
    worker.activeTools = [];
    worker.error = undefined;
    this.emitWorkerUpdated(runtime, run, worker);

    const lang = runtime.getResolvedLang();
    const bot = worker.botId
      ? resolveBotProfile(runtime.settings, worker.botId, lang)
      : resolveBotProfile(runtime.settings, runtime.settings.activeBotId, lang);
    const planEngineMode: 'agy' | 'claude' | 'codex' | 'api' =
      worker.engineMode === 'agy' ||
      worker.engineMode === 'claude' ||
      worker.engineMode === 'codex' ||
      worker.engineMode === 'api'
        ? (worker.engineMode as 'agy' | 'claude' | 'codex' | 'api')
        : 'api';
    const plan = resolveBotExecutionPlan(
      runtime.settings,
      bot,
      {
        forceMode: planEngineMode,
        runMode: 'swarm',
        botId: bot.id,
      },
      {},
      lang
    );

    let worktreeHandle: WorkerWorktreeHandle | null = null;
    let effectiveCwd = runtime.record.basePath;
    let sandboxId: string | undefined;
    const isArenaCandidate = run.strategy === 'arena' && !worker.isCoordinator;

    if (!worker.isCoordinator && run.worktreeIsolated && bot.accessMode !== 'read-only') {
      try {
        const repoRoot = await resolveGitRepoRoot(runtime.record.basePath);
        if (repoRoot) {
          if (isArenaCandidate && worker.arenaWorktreePath && fs.existsSync(worker.arenaWorktreePath)) {
            worktreeHandle = {
              repoRoot,
              worktreePath: worker.arenaWorktreePath,
              branchLabel: worker.arenaBranch || worker.worktreeBranch || 'worktree@arena',
              relDisplayPath:
                worker.worktreePath || normalizeRelPath(path.relative(repoRoot, worker.arenaWorktreePath)),
            };
            effectiveCwd = worktreeHandle.worktreePath;
            this.retainedArenaWorktrees.set(worker.id, {
              repoRoot,
              worktreePath: worktreeHandle.worktreePath,
              runId: run.id,
              workerId: worker.id,
            });
            worker.progress = `复用打擂 Worktree ${worktreeHandle.branchLabel} 修订中...`;
            this.emitWorkerUpdated(runtime, run, worker);
          } else {
            worker.progress = '正在创建独立 Git Worktree 沙箱...';
            this.emitWorkerUpdated(runtime, run, worker);
            worktreeHandle = await createWorkerWorktree({
              repoRoot,
              bridgeDir: runtime.record.bridgeDir,
              runId: run.id,
              workerId: worker.id,
            });
            effectiveCwd = worktreeHandle.worktreePath;
            worker.worktreeBranch = worktreeHandle.branchLabel;
            worker.worktreePath = worktreeHandle.relDisplayPath;
            if (isArenaCandidate) {
              worker.arenaWorktreePath = worktreeHandle.worktreePath;
              worker.arenaBranch = worktreeHandle.branchLabel;
              this.retainedArenaWorktrees.set(worker.id, {
                repoRoot,
                worktreePath: worktreeHandle.worktreePath,
                runId: run.id,
                workerId: worker.id,
              });
            }
            worker.progress = `沙箱 ${worktreeHandle.branchLabel} 运行中...`;
            this.emitWorkerUpdated(runtime, run, worker);
          }
        }
      } catch {
        worktreeHandle = null;
        effectiveCwd = runtime.record.basePath;
      }
    }

    const effectiveIsolation = worker.isolationMode || run.isolationMode;
    if (!worker.isCoordinator && effectiveIsolation === 'sandbox' && !sandboxId && !worker.sandboxId) {
      try {
        worker.progress = '正在创建隔离沙箱...';
        this.emitWorkerUpdated(runtime, run, worker);
        await this.tombstoneManager.acquireSandboxSlot(worker.id, run.id, {
          image: run.sandboxImage,
          outDir: runtime.record.basePath,
        });
        const sandboxResult = await this.sandboxManager.createWorkerSandbox({
          runId: run.id,
          workerId: worker.id,
          image: run.sandboxImage,
        });
        if (sandboxResult.ok && sandboxResult.sandboxId) {
          sandboxId = sandboxResult.sandboxId;
          worker.sandboxId = sandboxId;
          worker.resourceState = 'active';
          this.tombstoneManager.registerActiveSandbox(worker.id, run.id, sandboxId, run.sandboxImage);
          worker.progress = '隔离沙箱已就绪...';
          this.emitWorkerUpdated(runtime, run, worker);
        }
      } catch {
        sandboxId = undefined;
      }
    } else if (!worker.isCoordinator && effectiveIsolation === 'sandbox' && worker.sandboxId) {
      // Reuse existing sandbox across turns (e.g. needs_you wakeup)
      sandboxId = worker.sandboxId;
      if (this.sandboxManager.getSandboxRecord(sandboxId)) {
        this.tombstoneManager.registerActiveSandbox(worker.id, run.id, sandboxId, run.sandboxImage);
      }
    }

    const priorHistory = worker.messages.slice(0, -1).map((m) => ({
      role: (m.role === 'assistant' ? 'assistant' : 'user') as 'user' | 'assistant',
      text: m.text,
      time: m.timestamp,
    }));

    const preamble = await this.buildAgentPreamble(
      runtime,
      run,
      worker,
      plan.systemInstructionPrefix,
      worktreeHandle
    );
    const volatileContext = this.buildVolatileTurnContext(run, worker);
    const effectiveTurnPrompt =
      volatileContext && this.isCliWorkerEngine(worker.engineMode)
        ? `${turnPrompt}\n\n---\n\n${volatileContext}`
        : turnPrompt;

    const toolsAcc: FleetToolTrace[] = [];
    const nativeTimeline: FleetTimelineBlock[] = [];
    const synthesizedTimeline: FleetTimelineBlock[] = [];
    let prevReplyAcc = '';
    let prevThinkingAcc = '';
    let thinkingStartedAtMs = 0;
    let lastProgressBroadcastAt = 0;
    let lastTimelineBroadcastAt = 0;
    worker.liveTimeline = [];

    const syncLiveTimeline = (forceBroadcast = false): void => {
      if (isSupersededTurn()) return;
      worker.liveTimeline = nativeTimeline.length > 0 ? nativeTimeline : synthesizedTimeline;
      const nowMs = Date.now();
      if (forceBroadcast || nowMs - lastTimelineBroadcastAt >= 600) {
        lastTimelineBroadcastAt = nowMs;
        this.emitWorkerUpdated(runtime, run, worker);
      }
    };

    const appendTimelineBlock = (target: FleetTimelineBlock[], block: FleetTimelineBlock): void => {
      if (block.kind === 'tool_batch') {
        if (!Array.isArray(block.tools) || block.tools.length === 0) return;
        const last = target[target.length - 1];
        if (last && last.kind === 'tool_batch') {
          for (const t of block.tools) {
            const prev = last.tools[last.tools.length - 1];
            if (!prev || prev.tool !== t.tool || prev.summary !== t.summary || prev.timestamp !== t.timestamp) {
              last.tools.push(t);
            }
          }
        } else {
          target.push({
            kind: 'tool_batch',
            tools: [...block.tools],
            timestamp: block.timestamp || new Date().toISOString(),
          });
        }
        return;
      }
      if (!block.text.trim()) return;
      target.push(block);
    };

    const finalizeActiveSynthesizedThinking = (): void => {
      const last = synthesizedTimeline[synthesizedTimeline.length - 1];
      if (last && last.kind === 'thinking' && thinkingStartedAtMs > 0) {
        last.durationMs = Math.max(100, last.durationMs || 0, Date.now() - thinkingStartedAtMs);
        thinkingStartedAtMs = 0;
      }
    };

    const isNoisyStatusHeartbeat = (text: string): boolean =>
      /^(?:正在继续推理与组织回复|智能体思考推理中|思考中[:：]|正在整理回复|已发送指令|正在校验|正在建立|正在启动|启动\s+\S+.*CLI|Continuing reasoning|Agent is thinking|Waiting for first token|Starting\s+.*CLI|Verifying\s+.*session|Opening\s+agent\s+session)/i.test(
        text.trim()
      );

    const recordToolTrace = (trace: FleetToolTrace): void => {
      const cleanSummary = String(trace.summary || '').trim().slice(0, 120);
      if (!cleanSummary) return;
      if (trace.tool === 'agent.status' && isNoisyStatusHeartbeat(cleanSummary)) {
        return;
      }
      const normalizedTrace: FleetToolTrace = {
        tool: String(trace.tool || 'tool').trim() || 'tool',
        summary: cleanSummary,
        targetPath: trace.targetPath ?? null,
        timestamp: trace.timestamp || new Date().toISOString(),
      };
      const lastTrace = toolsAcc[toolsAcc.length - 1];
      if (
        lastTrace &&
        lastTrace.tool === normalizedTrace.tool &&
        lastTrace.summary === normalizedTrace.summary
      ) {
        return;
      }
      worker.lastActivityAt = normalizedTrace.timestamp;
      worker.toolCallCount = (worker.toolCallCount || 0) + 1;
      toolsAcc.push(normalizedTrace);
      worker.activeTools = toolsAcc.slice(-12);
      if (!isReadOnlyArtifactTraceTool(normalizedTrace.tool)) {
        if (normalizedTrace.targetPath) {
          this.recordWorkerTouchedArtifact(runtime, worker, normalizedTrace.targetPath, {
            promoteSurface: true,
          });
        }
        for (const cand of extractArtifactPathCandidatesFromText(normalizedTrace.summary)) {
          this.recordWorkerTouchedArtifact(runtime, worker, cand, {
            requireExists: normalizedTrace.tool === 'agent.status',
            promoteSurface: true,
          });
        }
      }
      if (nativeTimeline.length === 0) {
        finalizeActiveSynthesizedThinking();
        appendTimelineBlock(synthesizedTimeline, {
          kind: 'tool_batch',
          tools: [normalizedTrace],
          timestamp: normalizedTrace.timestamp,
        });
        syncLiveTimeline(false);
      }
      this.broadcast({
        type: 'fleet.worker_tool_call',
        workspaceId: runtime.id,
        timestamp: normalizedTrace.timestamp,
        runId: run.id,
        workerId: worker.id,
        tool: normalizedTrace.tool,
        summary: normalizedTrace.summary,
        targetPath: normalizedTrace.targetPath,
      });
      emitLiveProgress(normalizedTrace.summary, true);
    };

    const emitLiveProgress = (nextProgress: string, force = false): void => {
      if (isSupersededTurn()) return;
      const cleanProg = String(nextProgress || '').trim().slice(0, 88);
      if (!cleanProg) return;
      const changed = worker.progress !== cleanProg;
      worker.progress = cleanProg;
      const nowMs = Date.now();
      if (force || (changed && nowMs - lastProgressBroadcastAt >= 850)) {
        lastProgressBroadcastAt = nowMs;
        this.emitWorkerUpdated(runtime, run, worker);
      }
    };
    const daemonEp = this.getDaemonEndpoint?.();
    const scopedMcpUrl = daemonEp
      ? `${daemonEp.url}/v1/mcp/sse?${new URLSearchParams({
          workspaceId: runtime.id,
          runId: run.id,
          workerId: worker.id,
        }).toString()}`
      : '';
    const veloBinDir = this.ensureVeloToolShim();
    const augmentedBasePath = getAugmentedEnv(plan.effectiveSettings.proxyUrl).PATH || process.env.PATH || '';
    const prependedPath = veloBinDir
      ? [
          veloBinDir,
          ...augmentedBasePath.split(path.delimiter).filter((p) => p && p !== veloBinDir),
        ].join(path.delimiter)
      : '';
    const effectiveVaultEnabled =
      run.enableVaultAutofill !== false &&
      (Boolean(run.enableVaultAutofill || worker.enableVaultAutofill) || this.vault.exists);
    const effectiveBrowserEnabled =
      run.enableBrowserControl !== false &&
      (Boolean(run.enableBrowserControl || worker.enableBrowserControl) || effectiveVaultEnabled);
    const extraEnv: Record<string, string> = {
      VELOSWARM_WORKSPACE_ID: runtime.id,
      VELOSWARM_RUN_ID: run.id,
      VELOSWARM_WORKER_ID: worker.id,
      VELOSWARM_AGENT_ROLE: worker.role,
      VELOSWARM_ROLE_KIND: worker.roleKind || 'implement',
      VELOSWARM_IS_COORDINATOR: worker.isCoordinator ? '1' : '0',
      VELOSWARM_ISOLATION_MODE: run.isolationMode || 'none',
      ...(veloBinDir ? { PATH: prependedPath, VELOSWARM_BIN_DIR: veloBinDir } : {}),
      ...(run.enableDesktopDriver ? { VELOSWARM_ENABLE_DESKTOP_DRIVER: '1' } : {}),
      ...(effectiveBrowserEnabled ? { VELOSWARM_ENABLE_BROWSER_CONTROL: '1' } : {}),
      ...(effectiveVaultEnabled ? { VELOSWARM_ENABLE_VAULT_AUTOFILL: '1' } : {}),
      ...(run.browserProfileMode ? { VELOSWARM_BROWSER_PROFILE_MODE: run.browserProfileMode } : {}),
      ...(sandboxId ? { VELOSWARM_SANDBOX_ID: sandboxId } : {}),
      ...(daemonEp
        ? {
            VELOSWARM_DAEMON_URL: daemonEp.url,
            VELOSWARM_DAEMON_TOKEN: daemonEp.token,
            VELOSWARM_MCP_URL: scopedMcpUrl,
            VELOSWARM_MCP_TOKEN: daemonEp.token,
            VELOSWARM_HOOK_URL: `${daemonEp.url}/v1/internal/hooks/agent-event`,
          }
        : {}),
    };

    let hasRawTerminalData = false;
    try {
      const exec = this.runAgentExecutor(
        worker.engineMode,
        {
          prompt: effectiveTurnPrompt,
          contextBlock: preamble,
          volatileContextBlock: volatileContext || undefined,
          history: priorHistory,
          cwd: effectiveCwd,
          settings: plan.effectiveSettings,
          extraEnv,
        },
        {
          onTimelineEvent: (block) => {
            if (isSupersededTurn()) return;
            appendTimelineBlock(nativeTimeline, block);
            syncLiveTimeline(false);
          },
          onTerminalData: (chunk) => {
            if (isSupersededTurn()) return;
            hasRawTerminalData = true;
            this.terminalBridge.appendOutput(worker.id, chunk);
          },
          onToolEvent: (trace) => {
            if (!trace || isSupersededTurn()) return;
            recordToolTrace(trace);
          },
          onStatus: (statusText) => {
            if (isSupersededTurn()) return;
            const clean = String(statusText || '').trim();
            if (!clean) return;
            if (!hasRawTerminalData) {
              this.terminalBridge.appendOutput(worker.id, `\x1b[36m[status]\x1b[0m ${clean}\n`);
            }
            const nowIso = new Date().toISOString();
            worker.lastActivityAt = nowIso;
            if (!isNoisyStatusHeartbeat(clean)) {
              recordToolTrace({
                tool: 'agent.status',
                summary: clean.slice(0, 120),
                targetPath: null,
                timestamp: nowIso,
              });
            } else {
              emitLiveProgress(clean, false);
            }
          },
          onThinking: (thinking) => {
            if (isSupersededTurn()) return;
            const nowIso = new Date().toISOString();
            const thinkDelta = thinking.startsWith(prevThinkingAcc)
              ? thinking.slice(prevThinkingAcc.length)
              : thinking;
            prevThinkingAcc = thinking;
            worker.lastActivityAt = nowIso;
            worker.lastThinking = thinking;
            if (nativeTimeline.length === 0) {
              const pureThinkingDelta = thinkDelta
                .split('\n')
                .filter((line) => !/^\s*\[(?:tool|done|error)\]\s*/i.test(line))
                .join('\n');
              if (pureThinkingDelta.trim()) {
                const last = synthesizedTimeline[synthesizedTimeline.length - 1];
                if (last && last.kind === 'thinking') {
                  last.text += pureThinkingDelta;
                  if (thinkingStartedAtMs > 0) {
                    last.durationMs = Math.max(0, Date.now() - thinkingStartedAtMs);
                  }
                } else {
                  thinkingStartedAtMs = Date.now();
                  synthesizedTimeline.push({
                    kind: 'thinking',
                    text: pureThinkingDelta.replace(/^\n+/, ''),
                    durationMs: 0,
                    timestamp: nowIso,
                  });
                }
                syncLiveTimeline(false);
              }
            }
            emitLiveProgress('深度思考推理中...', false);
            this.broadcast({
              type: 'fleet.worker_thinking',
              workspaceId: runtime.id,
              timestamp: worker.lastActivityAt,
              runId: run.id,
              workerId: worker.id,
              thinking,
            });
          },
          onTextDelta: (replyAcc) => {
            if (isSupersededTurn()) return;
            const nowIso = new Date().toISOString();
            const delta = replyAcc.startsWith(prevReplyAcc)
              ? replyAcc.slice(prevReplyAcc.length)
              : replyAcc;
            prevReplyAcc = replyAcc;
            worker.lastActivityAt = nowIso;
            worker.lastDelta = replyAcc;
            if (nativeTimeline.length === 0 && delta) {
              finalizeActiveSynthesizedThinking();
              const last = synthesizedTimeline[synthesizedTimeline.length - 1];
              if (last && last.kind === 'text') {
                last.text += delta;
              } else if (delta.trim()) {
                synthesizedTimeline.push({
                  kind: 'text',
                  text: delta,
                  timestamp: nowIso,
                });
              }
              syncLiveTimeline(false);
            }
            emitLiveProgress('正在输出结构化结论...', false);
            this.broadcast({
              type: 'fleet.worker_delta',
              workspaceId: runtime.id,
              timestamp: worker.lastActivityAt,
              runId: run.id,
              workerId: worker.id,
              delta,
              accumulated: replyAcc,
            });
          },
        },
        worker.model
      );

      const turnController = { abort: () => exec.abort() };
      if (isSupersededTurn()) {
        try {
          exec.abort();
        } catch {
          // ignore
        }
        return;
      }
      this.activeControllers.set(worker.id, turnController);
      if (typeof exec.sendInput === 'function') {
        this.terminalBridge.attachStdin(worker.id, exec.sendInput);
      }
      const res = await exec.promise;
      if (this.activeControllers.get(worker.id) === turnController) {
        this.activeControllers.delete(worker.id);
      }
      if (isSupersededTurn()) {
        return;
      }
      this.terminalBridge.detachStdin(worker.id);

      // Guard against the race where pauseWorkerForTakeover fired just as the
      // engine resolved: keep the worker alive in takeover state instead of
      // transitioning to done/closing browser+sandbox.
      if (this.takeoverPausedWorkerIds.has(worker.id)) {
        worker.status = 'working';
        worker.progress = '人类接管中：已暂停 Agent 自动操作';
        worker.lastActivityAt = new Date().toISOString();
        this.emitWorkerUpdated(runtime, run, worker);
        return;
      }

      const trimmedReply = String(res.reply || '').trim();
      if (!trimmedReply || /^\((?:empty response|completed)\)$/i.test(trimmedReply)) {
        throw new EmptyModelResponseError(`${engLabel} 返回空响应，禁止误标为已完成`);
      }

      const bannerErr = detectEngineAuthOrRuntimeBanner(res.reply, engLabel);
      if (bannerErr) {
        throw new Error(bannerErr);
      }

      // Clear empty-response & failover retry counters once we get a genuine non-empty turn
      this.emptyResponseRetries.delete(worker.id);
      this.turnAttemptedEngines.delete(worker.id);

      const durationMs = Math.max(0, Date.now() - startedMs);
      worker.durationMs = (worker.durationMs || 0) + durationMs;
      worker.turnCount = (worker.turnCount || 0) + 1;
      const turnChars =
        turnPrompt.length +
        preamble.length +
        volatileContext.length +
        (res.reply || '').length +
        (res.thinking || '').length;
      const actualTurnTokens =
        res.usage &&
        (typeof res.usage.promptTokens === 'number' || typeof res.usage.completionTokens === 'number')
          ? (res.usage.promptTokens || 0) + (res.usage.completionTokens || 0)
          : 0;
      worker.estTokens =
        (worker.estTokens || 0) +
        (actualTurnTokens > 0 ? actualTurnTokens : Math.max(1, Math.round(turnChars / 3)));
      if (
        res.usage &&
        (typeof res.usage.promptTokens === 'number' || typeof res.usage.cacheHitTokens === 'number')
      ) {
        const promptTok = res.usage.promptTokens ?? 0;
        const compTok = res.usage.completionTokens ?? 0;
        const hitTok = res.usage.cacheHitTokens ?? 0;
        const hitPct = promptTok > 0 && hitTok > 0 ? ` (${Math.round((hitTok / promptTok) * 100)}% KV hit)` : '';
        console.info(
          `[fleet][usage] run=${run.id} worker=${worker.id} model=${res.engineTag} prompt=${promptTok} completion=${compTok} cacheHit=${hitTok}${hitPct}`
        );
      }
      worker.lastActivityAt = new Date().toISOString();
      worker.lastDelta = '';
      worker.lastThinking = '';

      if (!worker.isCoordinator && bot.accessMode !== 'read-only') {
        if (isArenaCandidate && worktreeHandle) {
          const candidateDiff = await this.computeArenaCandidateDiff(runtime, worker);
          worker.arenaDiffStats = candidateDiff.stats;
        } else {
          const agentLabel = `${worker.title} (${engLabel})`;
          const queuedPaths = new Set<string>();
          if (worktreeHandle) {
            const wtEdits = await collectWorktreeEdits({
              worktreePath: worktreeHandle.worktreePath,
              bridgeDir: runtime.record.bridgeDir,
              isPathBlocked: (rel) => runtime.privacy.isPathBlocked(rel),
            });
            for (const edit of wtEdits) {
              const prop = this.queueProposal(
                runtime,
                edit.path,
                edit.content,
                `[Fleet ${worker.title}] ${edit.reason}`,
                agentLabel
              );
              if (prop) {
                worker.proposalIds.push(prop.id);
                queuedPaths.add(edit.path.toLowerCase());
                this.recordWorkerTouchedArtifact(runtime, worker, edit.path, {
                  promoteSurface: true,
                });
              }
            }
          }
          const parsedEdits = extractFileEditsFromReply(res.reply);
          for (const edit of parsedEdits.edits) {
            if (queuedPaths.has(edit.path.toLowerCase())) continue;
            const prop = this.queueProposal(
              runtime,
              edit.path,
              edit.content,
              edit.reason || `[Fleet ${worker.title}] Proposed edit`,
              agentLabel
            );
            if (prop) {
              worker.proposalIds.push(prop.id);
              queuedPaths.add(edit.path.toLowerCase());
              this.recordWorkerTouchedArtifact(runtime, worker, edit.path, {
                promoteSurface: true,
              });
            }
          }
        }
      }

      const { actions, cleanText, suspectedUnparsedAction } = parseFleetActionsFromReply(res.reply);
      const receiptLine = formatRuntimeReceiptLine(
        res.runtimeReceipt,
        worker.roleKind,
        worker.toolCallCount || toolsAcc.length
      );
      const usageSummaryPart =
        res.usage && typeof res.usage.promptTokens === 'number' && res.usage.promptTokens > 0
          ? typeof res.usage.cacheHitTokens === 'number' && res.usage.cacheHitTokens > 0
            ? `KV命中 ${Math.round((res.usage.cacheHitTokens / res.usage.promptTokens) * 100)}% (${res.usage.cacheHitTokens}/${res.usage.promptTokens})`
            : `Tokens ${res.usage.promptTokens}/${res.usage.completionTokens ?? 0}`
          : '';
      const combinedReceiptLine = [receiptLine, usageSummaryPart].filter(Boolean).join(' · ');
      if (combinedReceiptLine) {
        worker.runtimeReceiptSummary = combinedReceiptLine;
      }
      finalizeActiveSynthesizedThinking();
      const rawFinalTimeline: FleetTimelineBlock[] =
        Array.isArray(res.timeline) && res.timeline.length > 0
          ? res.timeline.map((b) => (b.kind === 'tool_batch' ? { ...b, tools: [...b.tools] } : { ...b }))
          : nativeTimeline.length > 0
            ? nativeTimeline.map((b) => (b.kind === 'tool_batch' ? { ...b, tools: [...b.tools] } : { ...b }))
            : synthesizedTimeline.map((b) => (b.kind === 'tool_batch' ? { ...b, tools: [...b.tools] } : { ...b }));
      // Clean trailing fleet-actions protocol fences from the final timeline text block if present
      if (rawFinalTimeline.length > 0) {
        const lastBlock = rawFinalTimeline[rawFinalTimeline.length - 1];
        if (lastBlock.kind === 'text') {
          const stripped = parseFleetActionsFromReply(lastBlock.text).cleanText.trim();
          if (stripped) {
            lastBlock.text = stripped;
          } else {
            rawFinalTimeline.pop();
          }
        }
      }
      const finalMsgText = cleanText || res.reply;
      const msgTimestamp = new Date().toISOString();
      if (rawFinalTimeline.length > 0) {
        const hasThinkingInTimeline = rawFinalTimeline.some(
          (b) => b.kind === 'thinking' && Boolean(b.text && b.text.trim())
        );
        if (!hasThinkingInTimeline && res.thinking && res.thinking.trim()) {
          rawFinalTimeline.unshift({
            kind: 'thinking',
            text: res.thinking.trim(),
            durationMs,
            timestamp: msgTimestamp,
          });
        }
        const lastBlock = rawFinalTimeline[rawFinalTimeline.length - 1];
        if (lastBlock.kind !== 'text' && finalMsgText.trim()) {
          rawFinalTimeline.push({ kind: 'text', text: finalMsgText.trim(), timestamp: msgTimestamp });
        }
      } else if (res.thinking && res.thinking.trim()) {
        rawFinalTimeline.push({ kind: 'thinking', text: res.thinking.trim(), durationMs, timestamp: msgTimestamp });
        if (finalMsgText.trim()) {
          rawFinalTimeline.push({ kind: 'text', text: finalMsgText.trim(), timestamp: msgTimestamp });
        }
      }
      const assistantMsg: FleetWorkerMessage = {
        id: makeId('wmsg'),
        role: 'assistant',
        senderLabel: worker.title,
        text: finalMsgText,
        thinking: res.thinking || undefined,
        tools: toolsAcc.length > 0 ? toolsAcc : undefined,
        timeline: rawFinalTimeline.length > 0 ? rawFinalTimeline : undefined,
        timestamp: msgTimestamp,
        durationMs,
      };
      worker.messages.push(assistantMsg);
      worker.liveTimeline = undefined;
      for (const cand of extractArtifactPathCandidatesFromText(finalMsgText)) {
        this.recordWorkerTouchedArtifact(runtime, worker, cand, {
          requireExists: true,
          promoteSurface: true,
        });
      }

      const actionOutcome = await this.executeStructuredActions(runtime, run, worker, actions);

      if (worker.isCoordinator) {
        if (actions.length > 0) {
          this.unparsedProtocolRetries.delete(run.id);
        }
        const wakeCap = run.maxCoordinatorWakes ?? DEFAULT_MAX_COORDINATOR_WAKES;

        // Guard 1: Suspected unparsed protocol block (e.g. malformed XML <tool_call> or broken JSON)
        if (
          actions.length === 0 &&
          suspectedUnparsedAction &&
          !run.wrapupTriggered &&
          (this.unparsedProtocolRetries.get(run.id) || 0) < 2 &&
          (run.coordinatorWakeCount ?? 0) < wakeCap
        ) {
          const retryNum = (this.unparsedProtocolRetries.get(run.id) || 0) + 1;
          this.unparsedProtocolRetries.set(run.id, retryNum);
          worker.status = 'monitoring';
          worker.progress = `上一轮动作块解析失败，自动要求重发 (${retryNum}/2)...`;
          this.emitWorkerUpdated(runtime, run, worker);
          this.enqueueCoordinatorWakeup(
            runtime,
            run,
            [
              `[SYSTEM GUARD · 动作块格式解析失败 (${retryNum}/2)]`,
              '上一轮回复命中了疑似协议标签（如 <tool_call>、fleet-actions 或 "action" 字段），但未能解析出任何有效动作！',
              '严禁使用 XML 标签或残缺 JSON！请严格在回复末尾使用标准 Markdown 代码块 ```fleet-actions\\n[ ... ]\\n``` 重发完整的合法 JSON 数组。',
            ].join('\n')
          );
          return;
        }

        if (actionOutcome.blueprintPending || actionOutcome.escalatedHuman) {
          return;
        }
        if (actionOutcome.completedSummary !== undefined) {
          // Guard 1: Deterministic deliverable quality gate at final run completion when manifest is declared
          if (
            run.mission?.deliverableManifest &&
            !run.wrapupTriggered &&
            (run.coordinatorWakeCount ?? 0) < wakeCap
          ) {
            const allTouched = Array.from(
              new Set(
                run.workers
                  .filter((w) => !w.isCoordinator && !w.superseded)
                  .flatMap((w) => w.touchedArtifactPaths || [])
              )
            );
            const finalGateReport = await evaluateDeliverableQualityGate({
              workspaceRoot: runtime.record.basePath,
              manifest: run.mission.deliverableManifest,
              touchedFiles: allTouched,
              runVerifyCommands: true,
              execCommand: this.qualityGateExecCommand,
            });
            worker.qualityGateReport = finalGateReport;
            if (!finalGateReport.passed) {
              const gateReceipt = formatQualityGateReceipt(finalGateReport);
              worker.status = 'monitoring';
              worker.progress = '确定性交付质量门禁未通过，已拦截提前结项...';
              this.emitWorkerUpdated(runtime, run, worker);
              this.enqueueCoordinatorWakeup(
                runtime,
                run,
                [
                  '[SYSTEM GUARD · 确定性交付质量门禁拦截提前结项]',
                  gateReceipt,
                  '请立即派发对应岗位修复上述客观问题，修复通过后再发出 complete！',
                ].join('\n\n')
              );
              return;
            }
          }
          // Guard 2: Do not allow premature `complete` if verifierRequired=true and no final verifier passed after all impl workers
          if (
            run.mission?.verifierRequired &&
            !run.wrapupTriggered &&
            (run.coordinatorWakeCount ?? 0) < wakeCap
          ) {
            const vCheck = this.hasValidFinalVerifier(run);
            if (!vCheck.ok) {
              worker.status = 'monitoring';
              worker.progress = '最终独立复核尚未闭环，已拦截提前结项...';
              this.emitWorkerUpdated(runtime, run, worker);
              this.enqueueCoordinatorWakeup(
                runtime,
                run,
                [
                  '[SYSTEM GUARD · 拦截提前结项（缺少最终独立复核）]',
                  `你发出了 complete 动作，但当前不满足最终复核门禁：${vCheck.reason}。`,
                  '请立即派发（或等待）最终阶段 roleKind="verify" 独立复核专员，在所有 implement/execute_ops 专员全部完工之后完成验收通过，再输出 complete！',
                ].join('\n')
              );
              return;
            }
          }
          run.coordinatorSummary = actionOutcome.completedSummary || cleanText;
          worker.status = 'done';
          worker.unreadDone = true;
          worker.finishedAt = new Date().toISOString();
          worker.progress = '已完成统筹并产出最终汇总';
          this.emitRunUpdated(runtime, run);
          return;
        }

        const childWorkers = run.workers.filter((w) => !w.isCoordinator);
        const meaningfulCoordinatorReply = (cleanText || res.reply || '').trim();
        if (
          childWorkers.length === 0 &&
          (run.coordinatorWakeCount ?? 0) === 0 &&
          meaningfulCoordinatorReply.length >= 24
        ) {
          const fallbackSpecs = parseCoordinatorPlan(res.reply, run.objective, worker.engineMode);
          const roleToId = new Map<string, string>();
          for (const spec of fallbackSpecs) {
            const deps = (spec.dependsOnTitles || [])
              .map((t) => roleToId.get(t.toLowerCase()))
              .filter((id): id is string => Boolean(id));
            const spawned = await this.spawnWorker(runtime, run.id, {
              role: spec.role,
              title: spec.title,
              objective: spec.objective,
              engineMode: run.lockedEngineMode || spec.engineMode,
              botId: spec.botId,
              parentWorkerId: worker.id,
              dependsOn: deps,
              worktreeIsolation: run.worktreeIsolated,
            });
            roleToId.set(spec.role.toLowerCase(), spawned.worker.id);
            roleToId.set(spec.title.toLowerCase(), spawned.worker.id);
          }
        }

        const liveChildren = run.workers.filter(
          (w) =>
            !w.isCoordinator &&
            (w.status === 'working' ||
              w.status === 'queued' ||
              w.status === 'needs_you' ||
              w.status === 'monitoring')
        );
        if (liveChildren.length > 0) {
          let workingChildren = run.workers.filter((w) => !w.isCoordinator && w.status === 'working');
          const queuedChildren = run.workers.filter((w) => !w.isCoordinator && w.status === 'queued');
          if (workingChildren.length === 0 && queuedChildren.length > 0) {
            this.scheduleReadyWorkers(runtime, run);
            workingChildren = run.workers.filter((w) => !w.isCoordinator && w.status === 'working');
          }

          const pendingCoordQuestions = run.mailbox.filter(
            (m) =>
              (m.kind === 'question' || m.kind === 'decision_gate') &&
              !m.resolved &&
              (m.toId === run.coordinatorWorkerId || m.toId === 'coordinator')
          );
          const pendingUserQuestions = run.mailbox.filter(
            (m) =>
              (m.kind === 'question' || m.kind === 'decision_gate') &&
              !m.resolved &&
              m.toId === 'user'
          );

          // Deadlock self-healing: 0 working children while unresolved Coordinator questions or stalled queued workers exist!
          if (
            workingChildren.length === 0 &&
            (pendingCoordQuestions.length > 0 ||
              (queuedChildren.length > 0 && pendingUserQuestions.length === 0))
          ) {
            const reminderNum = (this.coordinatorDeadlockReminders.get(run.id) || 0) + 1;
            if (pendingCoordQuestions.length > 0 && reminderNum > 2) {
              // After 2 unanswered reminders, auto-escalate pending questions to the human operator
              this.coordinatorDeadlockReminders.delete(run.id);
              for (const pq of pendingCoordQuestions) {
                pq.toId = 'user';
                pq.toLabel = 'You';
                pq.subject = `[自动升级] ${pq.subject}`;
                const asker = run.workers.find((w) => w.id === pq.fromId || w.askMessageId === pq.id);
                if (asker) {
                  asker.status = 'needs_you';
                  asker.askQuestion = pq.body;
                  asker.askMessageId = pq.id;
                  asker.progress = '总指挥连续 2 次未答复，已自动升级给人类拍板';
                  this.emitWorkerUpdated(runtime, run, asker);
                }
                this.notifier?.notify({
                  workspaceId: runtime.id,
                  level: 'warn',
                  title: `Needs You (自动升级) · ${pq.fromLabel}`,
                  message: pq.body.slice(0, 120),
                });
              }
              worker.status = 'monitoring';
              worker.progress = `未决提问已自动升级给人类拍板（${pendingCoordQuestions.length} 条）`;
              this.emitRunUpdated(runtime, run);
              return;
            }

            if ((run.coordinatorWakeCount ?? 0) < wakeCap) {
              this.coordinatorDeadlockReminders.set(run.id, reminderNum);
              worker.status = 'monitoring';
              worker.progress = `检测到 0 活跃死锁，自动唤醒总指挥解决未决阻塞 (${reminderNum}/2)...`;
              this.emitWorkerUpdated(runtime, run, worker);
              const qLines = pendingCoordQuestions.map(
                (q) => `- messageId="${q.id}" | from="${q.fromLabel}" | question="${q.body.slice(0, 260)}"`
              );
              const deadlockAlert = [
                `[SYSTEM DEADLOCK GUARD · 0 活跃 Worker 闭环死锁告警 (${reminderNum}/2)]`,
                `当前运行中子 Agent 为 0 个，但存在 ${pendingCoordQuestions.length} 条发给总指挥的未决提问和 ${queuedChildren.length} 个排队等待前置依赖的 Worker，直接切入 monitoring 会导致全队永久死锁！`,
                qLines.length > 0 ? `未决提问清单：\n${qLines.join('\n')}` : '',
                '你必须在回复末尾的 ```fleet-actions 中立即通过 `{ "action": "reply", "messageId": "<id>", "answer": "..." }` 答复上述提问（或使用 `escalate_human` 升级给人类），严禁继续遗漏！',
              ]
                .filter(Boolean)
                .join('\n\n');
              this.enqueueCoordinatorWakeup(runtime, run, deadlockAlert);
              return;
            }
          } else if (workingChildren.length > 0) {
            this.coordinatorDeadlockReminders.delete(run.id);
          }

          worker.status = 'monitoring';
          worker.progress = this.formatCoordinatorMonitorProgress(run);
          this.emitWorkerUpdated(runtime, run, worker);
          this.flushCoordinatorWakeup(runtime, run, worker);
        } else {
          const activeChildren = run.workers.filter((w) => !w.isCoordinator && !w.superseded);
          const allChildrenFailed =
            activeChildren.length > 0 &&
            activeChildren.every(
              (w) => w.status === 'failed' || w.status === 'blocked' || w.status === 'aborted'
            );
          if (allChildrenFailed) {
            worker.status = 'failed';
            worker.error = '所有已派发子 Agent 均执行失败且未能自动恢复';
            worker.progress = '子 Agent 执行异常，等待重试或切换引擎';
            worker.finishedAt = new Date().toISOString();
            this.emitRunUpdated(runtime, run);
            return;
          }

          const finalVerifyCheck = this.hasValidFinalVerifier(run);
          if (
            run.mission?.verifierRequired &&
            !finalVerifyCheck.ok &&
            !run.wrapupTriggered &&
            (run.coordinatorWakeCount ?? 0) < wakeCap
          ) {
            worker.status = 'monitoring';
            worker.progress = '等待继续派发后续阶段与最终独立复核专员...';
            this.emitWorkerUpdated(runtime, run, worker);
            this.enqueueCoordinatorWakeup(
              runtime,
              run,
              [
                '[SYSTEM GUARD · 最终独立复核未闭环提醒]',
                `当前任务令已开启「独立复核员 (verifierRequired=true)」，但尚未满足最终复核门禁：${finalVerifyCheck.reason}。`,
                '请勿提前结束战役！请基于上游已完工子 Agent 的结论，立即在回复末尾输出 ```fleet-actions JSON 数组继续 spawn 下一阶段专员（或最终阶段 roleKind="verify" 独立复核专员）；待最终复核专员在全部 implement/execute_ops 完工后验收通过，再输出 { "action": "complete", "summary": "..." }。',
              ].join('\n')
            );
            return;
          }

          run.coordinatorSummary = run.coordinatorSummary || cleanText;
          worker.status = 'done';
          worker.unreadDone = true;
          worker.finishedAt = new Date().toISOString();
          worker.progress = '统筹完成';
          this.emitRunUpdated(runtime, run);
        }
        return;
      }

      if (actionOutcome.askedPending) {
        this.refreshCoordinatorMonitorProgress(runtime, run);
        return;
      }

      const needsYou = parseNeedsYouSignal(res.reply);
      if (needsYou) {
        if (!worker.isCoordinator && run.coordinatorWorkerId) {
          // Single Command Chain: intercept sub-agent NEEDS_YOU and route to Coordinator for review/escalation
          worker.status = 'done';
          worker.unreadDone = true;
          worker.finishedAt = new Date().toISOString();
          worker.completedSeq = ++this.completionSeqCounter;
          worker.progress = '已完成调研，已转交总指挥请示拍板';
          const coordMail = this.pushMailbox(runtime, run, {
            fromId: worker.id,
            fromLabel: worker.title,
            toId: run.coordinatorWorkerId,
            toLabel: 'Coordinator',
            kind: 'question',
            subject: `${worker.title} 提请总指挥审核并向人类拍板`,
            body: `子 Agent「${worker.title}」(${worker.roleKind || 'research'}) 完成本阶段并提出需人类确认事项：\n${needsYou.question}\n\n【总指挥处理规范】请审阅后决定是否调用 escalate_human 向人类发起拍板卡；人类批准后务必新派专职执行员（roleKind="execute_ops"/"implement"），勿让原调研员兼职执行。`,
            options: needsYou.options,
            resolved: false,
          });
          this.emitWorkerUpdated(runtime, run, worker);
          this.enqueueCoordinatorWakeup(runtime, run, formatPeerMailBanner(coordMail));
          return;
        }
        worker.status = 'needs_you';
        worker.askQuestion = needsYou.question;
        worker.askOptions = needsYou.options;
        worker.progress = `等待你的拍板: ${needsYou.question.slice(0, 60)}`;
        const askMail = this.pushMailbox(runtime, run, {
          fromId: worker.id,
          fromLabel: worker.title,
          toId: 'user',
          toLabel: 'You',
          kind: 'question',
          subject: `${worker.title} 需要你拍板`,
          body: needsYou.question,
          options: needsYou.options,
          resolved: false,
        });
        worker.askMessageId = askMail.id;
        this.emitWorkerUpdated(runtime, run, worker);
        this.notifier?.notify({
          workspaceId: runtime.id,
          level: 'warn',
          title: `Needs You · ${worker.title}`,
          message: needsYou.question.slice(0, 120),
        });
        return;
      }

      // Fix 4 (P1 Race Condition): Before marking worker `done` or releasing downstream `dependsOn`,
      // check if this gatekeeper/QA/verify worker issued a `steer` rejection (explicit or auto QA-loop).
      const hasDownstreamDependents = run.workers.some(
        (other) => !other.isCoordinator && (other.dependsOn || []).includes(worker.id)
      );
      const isGatekeeperWorker =
        worker.roleKind === 'verify' ||
        worker.rolePreset === 'qa' ||
        worker.rolePreset === 'reviewer' ||
        hasDownstreamDependents;

      const reverifyTargetIds: string[] = [];
      if (isGatekeeperWorker && actionOutcome.steeredTargetIds.length > 0) {
        reverifyTargetIds.push(...actionOutcome.steeredTargetIds);
      }

      if (
        reverifyTargetIds.length === 0 &&
        run.qaLoopEnabled &&
        (worker.rolePreset === 'qa' || worker.rolePreset === 'reviewer' || worker.roleKind === 'verify') &&
        isQaRejectionVerdict(cleanText || res.reply) &&
        (run.coordinatorWakeCount || 0) < (run.maxCoordinatorWakes || DEFAULT_MAX_COORDINATOR_WAKES)
      ) {
        let devTargets = run.workers.filter(
          (w) =>
            w.id !== worker.id &&
            !w.isCoordinator &&
            (w.rolePreset === 'frontend' || w.rolePreset === 'backend')
        );
        if (devTargets.length === 0) {
          devTargets = run.workers.filter(
            (w) =>
              w.id !== worker.id &&
              !w.isCoordinator &&
              w.rolePreset !== 'qa' &&
              w.rolePreset !== 'reviewer' &&
              w.roleKind !== 'verify' &&
              (w.roleKind === 'implement' ||
                w.roleKind === 'execute_ops' ||
                /front|前端|back|后端|dev|开发|工程/i.test(`${w.role} ${w.title}`))
          );
        }
        if (devTargets.length > 0) {
          run.coordinatorWakeCount = (run.coordinatorWakeCount || 0) + 1;
          for (const target of devTargets) {
            try {
              const sent = await this.sendPeerMessage(runtime, run.id, {
                fromWorkerId: worker.id,
                toWorkerId: target.id,
                kind: 'steer',
                subject: `[QA 自动打回] ${worker.title} 验收未通过，请修复后回报`,
                message: `验收/审查角色「${worker.title}」在验收中发现阻断问题，请立即根据以下反馈定位修复并在完成后回报结果：\n\n${(cleanText || res.reply).slice(0, 1800)}`,
              });
              if (sent.wokeTargetId) {
                reverifyTargetIds.push(sent.wokeTargetId);
              }
            } catch {
              // Ignore peer wake failure if target became unavailable
            }
          }
        }
      }

      if (reverifyTargetIds.length > 0) {
        const uniqueTargets = Array.from(new Set(reverifyTargetIds));
        worker.status = 'monitoring';
        worker.waitingReverifyTargetIds = uniqueTargets;
        worker.lastVerifyVerdict = 'fail';
        worker.progress = `已打回上游修复（${uniqueTargets.length} 个目标），等待复验...`;
        this.emitWorkerUpdated(runtime, run, worker);
        this.refreshCoordinatorMonitorProgress(runtime, run);
        return;
      }

      const queuedMail = this.pendingWorkerWakeups.get(worker.id);
      if (queuedMail && queuedMail.length > 0 && !this.takeoverPausedWorkerIds.has(worker.id)) {
        const nextMsg = queuedMail.shift()!;
        if (queuedMail.length === 0) this.pendingWorkerWakeups.delete(worker.id);
        this.emitWorkerUpdated(runtime, run, worker);
        setImmediate(() => {
          void this.executeWorkerTurn(runtime, run, worker, nextMsg);
        });
        return;
      }

      // Deterministic Deliverable Quality Gate (before marking implement/execute_ops worker done):
      // Runs whenever the mission declares a deliverableManifest OR the worker wrote Markdown files.
      const isDeliverableProducer =
        !worker.isCoordinator &&
        worker.roleKind !== 'verify' &&
        worker.roleKind !== 'research' &&
        worker.rolePreset !== 'qa' &&
        worker.rolePreset !== 'reviewer';
      const workerTouched = Array.isArray(worker.touchedArtifactPaths) ? worker.touchedArtifactPaths : [];
      const hasTouchedMarkdown = workerTouched.some((p) => /\.(?:md|markdown)$/i.test(p));
      const runManifest = run.mission?.deliverableManifest;
      let workerGateReceipt = '';

      if (isDeliverableProducer && (runManifest || hasTouchedMarkdown)) {
        const gateReport: FleetQualityGateReport = await evaluateDeliverableQualityGate({
          workspaceRoot: runtime.record.basePath,
          execCwd: worktreeHandle?.worktreePath || runtime.record.basePath,
          manifest: runManifest,
          touchedFiles: workerTouched,
          runVerifyCommands: Boolean(runManifest?.verifyCommands?.length),
          execCommand: this.qualityGateExecCommand,
        });
        worker.qualityGateReport = gateReport;
        workerGateReceipt = formatQualityGateReceipt(gateReport);

        const maxAutoRetries =
          typeof runManifest?.maxAutoRetries === 'number' ? runManifest.maxAutoRetries : 2;
        const usedRetries = worker.qualityGateRetries ?? 0;

        if (!gateReport.passed && usedRetries < maxAutoRetries) {
          worker.qualityGateRetries = usedRetries + 1;
          worker.status = 'working';
          worker.progress = `质量门禁拦截（${gateReport.issues.length} 项问题），自动打回修复 (${worker.qualityGateRetries}/${maxAutoRetries})...`;
          worker.messages.push({
            id: makeId('wmsg'),
            role: 'system',
            senderLabel: '确定性质量门禁',
            text: workerGateReceipt,
            timestamp: new Date().toISOString(),
          });
          this.pushMailbox(runtime, run, {
            fromId: 'quality_gate',
            fromLabel: '质量门禁',
            toId: worker.id,
            toLabel: worker.title,
            kind: 'steer',
            subject: `[质量门禁自动打回 ${worker.qualityGateRetries}/${maxAutoRetries}] ${worker.title}`,
            body: workerGateReceipt,
          });
          this.emitWorkerUpdated(runtime, run, worker);
          const reworkPrompt = [
            `[SYSTEM QUALITY GATE REJECTION · 第 ${worker.qualityGateRetries}/${maxAutoRetries} 次自动打回]`,
            workerGateReceipt,
            '请先逐项修复上述客观问题（补齐断链截图、清理多余 v1~vN 临时文件、去除套话、确保校验命令通过），完成后直接汇报修复结果。',
          ].join('\n\n');
          setImmediate(() => {
            void this.executeWorkerTurn(runtime, run, worker, reworkPrompt);
          });
          return;
        }
      }

      worker.status = 'done';
      worker.waitingReverifyTargetIds = undefined;
      if (worker.roleKind === 'verify') {
        worker.lastVerifyVerdict = isQaRejectionVerdict(cleanText || res.reply) ? 'fail' : 'pass';
      }
      worker.unreadDone = true;
      worker.finishedAt = new Date().toISOString();
      worker.completedSeq = ++this.completionSeqCounter;
      worker.progress =
        isArenaCandidate && worker.arenaDiffStats
          ? worker.arenaDiffStats.filesChanged > 0
            ? `候选完成 · +${worker.arenaDiffStats.insertions} / -${worker.arenaDiffStats.deletions} (${worker.arenaDiffStats.filesChanged} 文件)`
            : '候选完成 · 暂无文件改动'
          : worker.proposalIds.length > 0
            ? `已完成 · 产出 ${worker.proposalIds.length} 条 Diff 提案`
            : '已完成';

      const mailBodyParts = [cleanText.slice(0, 600)];
      if (receiptLine) {
        mailBodyParts.push(receiptLine);
      }
      if (workerGateReceipt) {
        mailBodyParts.push(workerGateReceipt);
      }
      const doneMail = this.pushMailbox(runtime, run, {
        fromId: worker.id,
        fromLabel: worker.title,
        toId: run.coordinatorWorkerId || 'coordinator',
        toLabel: 'Coordinator',
        kind: 'worker_done',
        subject: `${worker.title} 已完成`,
        body: mailBodyParts.filter(Boolean).join('\n\n'),
      });
      this.emitWorkerUpdated(runtime, run, worker);

      // If any gatekeeper/QA worker was waiting for this upstream worker to finish fixing, wake it for re-verification!
      const waitingReviewers = run.workers.filter(
        (other) =>
          !other.isCoordinator &&
          other.id !== worker.id &&
          Array.isArray(other.waitingReverifyTargetIds) &&
          other.waitingReverifyTargetIds.includes(worker.id)
      );
      for (const reviewer of waitingReviewers) {
        reviewer.waitingReverifyTargetIds = (reviewer.waitingReverifyTargetIds || []).filter(
          (id) => id !== worker.id
        );
        if (reviewer.waitingReverifyTargetIds.length === 0) {
          reviewer.waitingReverifyTargetIds = undefined;
          reviewer.progress = `${worker.title} 已完成修复，正在执行二次复验...`;
          const reverifyMail = this.pushMailbox(runtime, run, {
            fromId: worker.id,
            fromLabel: worker.title,
            toId: reviewer.id,
            toLabel: reviewer.title,
            kind: 'reply',
            subject: `[修复完成 · 请二次复验] ${worker.title}`,
            body: `上游「${worker.title}」已按你的打回意见完成修复并交卷，请立刻执行二次复验。若复验通过请直接输出明确 PASS 结论且不再发 steer；若仍有缺陷请再次 steer 打回。\n\n${mailBodyParts.join('\n\n')}`,
          });
          this.deliverAndWakeWorker(
            runtime,
            run,
            reviewer,
            formatPeerMailBanner(reverifyMail),
            worker.title,
            false
          );
        } else {
          reviewer.progress = `等待剩余 ${reviewer.waitingReverifyTargetIds.length} 个上游修复后复验...`;
          this.emitWorkerUpdated(runtime, run, reviewer);
        }
      }

      this.scheduleReadyWorkers(runtime, run);

      if (run.coordinatorWorkerId) {
        const stillBusySiblings = run.workers.some(
          (w) =>
            !w.isCoordinator &&
            (w.status === 'working' ||
              w.status === 'queued' ||
              w.status === 'needs_you' ||
              w.status === 'monitoring')
        );
        const notice = formatPeerMailBanner(doneMail);
        if (stillBusySiblings) {
          const q = this.pendingCoordinatorNotices.get(run.id) || [];
          q.push(notice);
          this.pendingCoordinatorNotices.set(run.id, q);
          this.refreshCoordinatorMonitorProgress(runtime, run);
        } else {
          this.enqueueCoordinatorWakeup(runtime, run, notice);
        }
      }
    } catch (err) {
      // If a newer turn already superseded this worker (e.g. human follow-up,
      // vault approval wakeup, or retry), silently exit — NEVER overwrite the
      // newer turn's 'working' status to 'aborted', and NEVER delete its
      // activeControllers / workerRunIndex / live browser session!
      if (isSupersededTurn()) {
        return;
      }
      this.activeControllers.delete(worker.id);
      const isAbort =
        err instanceof EngineAbortedError || (err instanceof Error && err.name === 'AbortError');
      const errMessage = err instanceof Error ? err.message : String(err);

      // P0: this abort was triggered by pauseWorkerForTakeover (human takeover),
      // NOT a manual abort. The worker must stay alive and keep its browser
      // session — never mark it aborted/failed and never notify the coordinator
      // about a failure during takeover.
      if (this.takeoverPausedWorkerIds.has(worker.id)) {
        worker.status = 'working';
        worker.progress = '人类接管中：已暂停 Agent 自动操作';
        worker.lastActivityAt = new Date().toISOString();
        this.emitWorkerUpdated(runtime, run, worker);
        return;
      }

      // Observe runtime auth / quota / dead-proxy failures immediately so Agent Radar & future failovers stay honest
      if (
        !isAbort &&
        /Authentication required|Please use \/login|No authentication information found|service account is deleted or disabled|Unauthorized|Invalid API key|Individual quota reached|quota reached|usage limit reached|Quota exceeded|额度已耗尽|ECONNREFUSED|error sending request for url|Cannot find module|HTTP 401|HTTP 403|\b401\b/i.test(
          errMessage
        )
      ) {
        const classified = classifyAgentProbeError(worker.engineMode, errMessage);
        this.onAgentHealthObserved?.(worker.engineMode, {
          ...classified,
          checkedAt: new Date().toISOString(),
          testedModel: worker.model || undefined,
          source: 'runtime',
        });
      }

      // Respect explicit engine pinning: NEVER silently morph a user-selected Agent (e.g. WorkBuddy,
      // Codex, or Arena/Fan-out comparison candidates) into a different brand behind the user's back!
      const isEnginePinned = Boolean(
        worker.pinnedEngine ||
          run.strategy === 'arena' ||
          run.strategy === 'fanout' ||
          (!worker.isCoordinator &&
            Boolean(worker.model) &&
            !(run.mission?.fallbackEngines && run.mission.fallbackEngines.length > 0))
      );

      // Engine Failover Chain (ARTEX-style ordered fallback when primary engine hits auth/quota/safety/empty error)
      const discoveredAll = this.getDiscoveredAgents?.() || [];
      const unhealthyIds = new Set(
        discoveredAll
          .filter(
            (a) =>
              a.liveHealth?.status === 'needs-auth' || a.liveHealth?.status === 'unreachable'
          )
          .map((a) => a.id.toLowerCase())
      );
      const verifiedIds = new Set(
        discoveredAll
          .filter((a) => a.liveHealth?.status === 'verified')
          .map((a) => a.id.toLowerCase())
      );
      const discoveredRunnableIds = discoveredAll
        .filter((a) => a.runnable && !unhealthyIds.has(a.id.toLowerCase()))
        .map((a) => a.id as SwarmEngineMode);
      const preferredAutoOrder: SwarmEngineMode[] = [
        'claude',
        'teleagent',
        'codex',
        'opencode',
        'kilocode',
        'agy',
        'zcode',
        'deepseek',
      ];
      const autoFallbackChain = preferredAutoOrder
        .filter((id) => discoveredRunnableIds.includes(id))
        .sort((a, b) => {
          const av = verifiedIds.has(a.toLowerCase()) ? 0 : 1;
          const bv = verifiedIds.has(b.toLowerCase()) ? 0 : 1;
          return av - bv;
        });
      const combinedPool: SwarmEngineMode[] = [];
      for (const eng of [...(run.mission?.fallbackEngines || []), ...autoFallbackChain]) {
        if (
          eng &&
          !unhealthyIds.has(eng.toLowerCase()) &&
          !combinedPool.some((x) => x.toLowerCase() === eng.toLowerCase())
        ) {
          combinedPool.push(eng);
        }
      }
      if (!isAbort && !isEnginePinned && combinedPool.length > 0 && isFailoverEligibleError(errMessage)) {
        const attempted = this.turnAttemptedEngines.get(worker.id) || new Set<string>();
        attempted.add(worker.engineMode.toLowerCase());
        this.turnAttemptedEngines.set(worker.id, attempted);
        const nextEngine = combinedPool.find((e) => !attempted.has(e.toLowerCase()));
        if (nextEngine) {
          const prevEngine = worker.engineMode;
          const prevLabel = getEngineLabel(prevEngine, this.getDiscoveredAgents?.());
          const nextLabel = getEngineLabel(nextEngine, this.getDiscoveredAgents?.());
          worker.engineMode = nextEngine;
          // Clear previous engine's model override so e.g. WorkBuddy's model ID never leaks into Claude/Codex!
          worker.model = undefined;
          worker.activeFallbackEngine = nextEngine;
          worker.failoverTrail = [
            ...(worker.failoverTrail || []),
            {
              from: prevEngine,
              to: nextEngine,
              reason: errMessage.slice(0, 140),
              at: new Date().toISOString(),
            },
          ].slice(-6);
          if (worker.isCoordinator && run.lockedEngineMode) {
            run.lockedEngineMode = nextEngine;
          }
          worker.error = undefined;
          worker.progress = `主力 ${prevLabel} 受限，已自动故障转移至 ${nextLabel}...`;
          worker.messages.push({
            id: makeId('wmsg'),
            role: 'system',
            senderLabel: '自动故障转移',
            text: `原引擎 ${prevLabel} 触发异常（${errMessage.slice(0, 160)}），已自动切换至 ${nextLabel}（使用其默认模型）继续执行。`,
            timestamp: new Date().toISOString(),
          });
          this.pushMailbox(runtime, run, {
            fromId: worker.id,
            fromLabel: worker.title,
            toId: run.coordinatorWorkerId || 'user',
            toLabel: 'Fleet Failover',
            kind: 'status',
            subject: `引擎故障转移：${prevLabel} -> ${nextLabel}`,
            body: `原引擎 ${prevLabel} 触发异常（${errMessage.slice(0, 160)}），已按任务令备用链自动切换至 ${nextLabel} 继续执行。`,
          });
          this.emitWorkerUpdated(runtime, run, worker);
          if (worktreeHandle) {
            await removeWorkerWorktree(worktreeHandle.repoRoot, worktreeHandle.worktreePath);
            if (isArenaCandidate) {
              worker.arenaWorktreePath = undefined;
              worker.arenaBranch = undefined;
              this.retainedArenaWorktrees.delete(worker.id);
            }
            worktreeHandle = null;
          }
          await this.executeWorkerTurn(runtime, run, worker, turnPrompt);
          return;
        }
      }

      // Single automatic retry on EmptyModelResponseError when no fallback engine is available
      const isEmptyErr =
        err instanceof EmptyModelResponseError || /EmptyModelResponseError|返回空响应/i.test(errMessage);
      if (!isAbort && isEmptyErr && (this.emptyResponseRetries.get(worker.id) || 0) < 1) {
        this.emptyResponseRetries.set(worker.id, 1);
        worker.error = undefined;
        worker.progress = '模型返回空响应，正在自动重试一次...';
        this.emitWorkerUpdated(runtime, run, worker);
        if (worktreeHandle) {
          await removeWorkerWorktree(worktreeHandle.repoRoot, worktreeHandle.worktreePath);
          if (isArenaCandidate) {
            worker.arenaWorktreePath = undefined;
            worker.arenaBranch = undefined;
            this.retainedArenaWorktrees.delete(worker.id);
          }
          worktreeHandle = null;
        }
        await this.executeWorkerTurn(
          runtime,
          run,
          worker,
          `${turnPrompt}\n\n【空响应重试提示】上一轮模型返回了空正文。请直接给出简洁清晰的结果正文或工具调用，严禁返回空响应。`
        );
        return;
      }

      this.turnAttemptedEngines.delete(worker.id);
      worker.status = isAbort ? 'aborted' : 'failed';
      worker.error = isAbort ? undefined : errMessage;
      worker.progress = isAbort ? '已中止' : '执行失败';
      worker.finishedAt = new Date().toISOString();
      worker.lastDelta = '';
      worker.liveTimeline = undefined;
      cleanupWorkerBackgroundJobs(worker.id);
      this.emitWorkerUpdated(runtime, run, worker);
      this.refreshCoordinatorMonitorProgress(runtime, run);
      if (!isAbort && !worker.isCoordinator) {
        this.scheduleReadyWorkers(runtime, run);
        if (run.coordinatorWorkerId) {
          const esc = this.pushMailbox(runtime, run, {
            fromId: worker.id,
            fromLabel: worker.title,
            toId: run.coordinatorWorkerId,
            toLabel: 'Coordinator',
            kind: 'status',
            subject: `${worker.title} 执行失败`,
            body: worker.error || 'Unknown error',
          });
          this.enqueueCoordinatorWakeup(runtime, run, formatPeerMailBanner(esc));
        }
      }
    } finally {
      try {
        if (worktreeHandle && !isArenaCandidate) {
          await removeWorkerWorktree(worktreeHandle.repoRoot, worktreeHandle.worktreePath).catch(
            () => undefined
          );
        }
        // Superseded turn must NEVER touch the newer turn's stdin, browser,
        // sandbox, tombstone, or workerRunIndex!
        if (isSupersededTurn()) {
          return;
        }
        this.terminalBridge.detachStdin(worker.id);
        // P0: during a human takeover the browser session, sandbox and background
        // jobs must stay 100% alive so the takeover画面 keeps streaming. The
        // worker is woken by resumeWorkerAfterTakeover once the human hands back.
        if (this.takeoverPausedWorkerIds.has(worker.id)) {
          return;
        }
        // Apple-style Tombstone Resource Scheduling:
        //  - monitoring / done: snapshot state + last frame/terminalTail and
        //    immediately release the real browser/sandbox to reclaim RAM while
        //    allowing instant lossless thaw on QA re-verify, follow-ups, or takeover.
        //  - needs_you: schedule a 60s idle timer (cleared on resume/takeover).
        //  - failed / aborted: collect outputs, destroy resources, and reap cleanly.
        const hasLiveBrowser = this.browserManager.getPreviewState(worker.id).exists;
        const hasLiveSandbox = Boolean(sandboxId && this.sandboxManager.getSandboxRecord(sandboxId));

        if (worker.status === 'monitoring' || worker.status === 'done') {
          const capturedKeyframe = await this.captureAndPersistWorkerPreviewKeyframe(
            runtime,
            run,
            worker
          ).catch(() => false);
          if (hasLiveBrowser || hasLiveSandbox) {
            const snap = await this.tombstoneManager
              .tombstoneWorker(worker.id, {
                runId: run.id,
                outDir: runtime.record.basePath,
                lastSandboxThumbDataUrl: this.sandboxThumbCache.get(worker.id)?.thumbnail?.dataUrl || null,
              })
              .catch(() => null);
            if (snap) {
              if (snap.browser?.lastThumbDataUrl) {
                this.recordWorkerPreviewKeyframe(worker, snap.browser.lastThumbDataUrl, {
                  url: snap.browser.url || undefined,
                  surface: 'browser',
                  capturedAt: snap.savedAt,
                });
              } else if (snap.sandbox?.lastThumbDataUrl) {
                this.recordWorkerPreviewKeyframe(worker, snap.sandbox.lastThumbDataUrl, {
                  url: `sandbox://${snap.sandbox.sandboxId}`,
                  surface: 'sandbox',
                  capturedAt: snap.savedAt,
                });
              }
              worker.resourceState = 'tombstoned';
              this.sandboxThumbCache.delete(worker.id);
              this.emitWorkerUpdated(runtime, run, worker);
            } else if (capturedKeyframe) {
              this.emitWorkerUpdated(runtime, run, worker);
            }
          } else if (capturedKeyframe) {
            this.emitWorkerUpdated(runtime, run, worker);
          }
          if (worker.status === 'done') {
            this.workerRunIndex.delete(worker.id);
          }
        } else if (worker.status === 'failed' || worker.status === 'aborted') {
          const capturedKeyframe = await this.captureAndPersistWorkerPreviewKeyframe(
            runtime,
            run,
            worker
          ).catch(() => false);
          if (sandboxId) {
            try {
              const collected = await this.sandboxManager.collectSandboxOutputs(
                sandboxId,
                runtime.record.basePath
              );
              if (collected.ok && collected.files.length > 0) {
                worker.progress = `沙箱产物已回收: ${collected.files.length} 个文件`;
                this.emitWorkerUpdated(runtime, run, worker);
              }
            } catch {
              // collection is best-effort
            }
            await this.sandboxManager.destroyWorkerSandboxes(worker.id).catch(() => undefined);
            this.sandboxThumbCache.delete(worker.id);
          }
          await this.browserManager.closeWorkerBrowser(worker.id).catch(() => undefined);
          await this.tombstoneManager.reapWorker(worker.id, run.id).catch(() => undefined);
          worker.resourceState = 'reaped';
          if (capturedKeyframe) {
            this.emitWorkerUpdated(runtime, run, worker);
          } else {
            this.saveRuns(runtime);
          }
          this.workerRunIndex.delete(worker.id);
        } else if (worker.status === 'needs_you') {
          this.scheduleNeedsYouTombstone(runtime, run, worker);
        }
      } catch (cleanupErr) {
        console.warn(
          `[fleet] non-fatal worker finally cleanup error (${worker.id}):`,
          cleanupErr instanceof Error ? cleanupErr.message : cleanupErr
        );
      }
    }
  }

  private queueProposal(
    runtime: WorkspaceRuntime,
    targetPath: string,
    content: string,
    reason: string,
    agentName: string
  ) {
    let safeRel: string;
    try {
      safeRel = runtime.workspace.resolveSafePath(targetPath).relPosix;
    } catch {
      return null;
    }
    if (runtime.privacy.isPathBlocked(safeRel)) return null;
    const proposal = runtime.proposalStore.createProposal({
      targetPath: safeRel,
      proposedContent: content,
      reason,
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

  private abortWorkerHandle(workerId: string): void {
    this.terminalBridge.detachStdin(workerId);
    const handle = this.activeControllers.get(workerId);
    if (handle) {
      this.activeControllers.delete(workerId);
      try {
        handle.abort();
      } catch {
        // ignore
      }
    }
    // P0: while a human takeover is active the worker's background jobs must
    // stay alive — aborting the in-flight engine must not kill them.
    if (!this.takeoverPausedWorkerIds.has(workerId)) {
      cleanupWorkerBackgroundJobs(workerId);
    }
    // Note: sandbox destruction is NOT done here because abortWorkerHandle
    // is called at the start of every executeWorkerTurn to abort in-flight
    // engines. Sandbox is destroyed only on terminal states (done/failed/
    // aborted) in executeWorkerTurn's finally block, or in stopWorker/
    // deleteRun/cancelAll.
  }

  cancelAll(): void {
    this.closed = true;
    for (const timer of this.needsYouTombstoneTimers.values()) {
      clearTimeout(timer);
    }
    this.needsYouTombstoneTimers.clear();
    for (const [id, handle] of Array.from(this.activeControllers.entries())) {
      this.activeControllers.delete(id);
      try {
        handle.abort();
      } catch {
        // ignore
      }
    }
    cleanupAllBackgroundJobs();
    for (const entry of Array.from(this.retainedArenaWorktrees.values())) {
      void removeWorkerWorktree(entry.repoRoot, entry.worktreePath);
    }
    this.retainedArenaWorktrees.clear();
    this.terminalBridge.clearAll();
    void this.sandboxManager.destroyAllSandboxes();
    void this.browserManager.closeAllBrowsers();
    void this.tombstoneManager.reapAll();
    this.pendingWorkerWakeups.clear();
    this.pendingCoordinatorNotices.clear();
    this.sandboxThumbCache.clear();
  }

  private clearNeedsYouTombstoneTimer(workerId: string): void {
    const existing = this.needsYouTombstoneTimers.get(workerId);
    if (existing) {
      clearTimeout(existing);
      this.needsYouTombstoneTimers.delete(workerId);
    }
  }

  private scheduleNeedsYouTombstone(runtime: WorkspaceRuntime, run: FleetRun, worker: FleetWorker): void {
    this.clearNeedsYouTombstoneTimer(worker.id);
    const timer = setTimeout(() => {
      this.needsYouTombstoneTimers.delete(worker.id);
      if (this.closed) return;
      if (this.takeoverPausedWorkerIds.has(worker.id)) return;
      if (worker.status !== 'needs_you') return;
      const hasLiveBrowser = this.browserManager.getPreviewState(worker.id).exists;
      const hasLiveSandbox = Boolean(worker.sandboxId && this.sandboxManager.getSandboxRecord(worker.sandboxId));
      if (!hasLiveBrowser && !hasLiveSandbox) return;
      void this.captureAndPersistWorkerPreviewKeyframe(runtime, run, worker)
        .then(() =>
          this.tombstoneManager.tombstoneWorker(worker.id, {
            runId: run.id,
            outDir: runtime.record.basePath,
            lastSandboxThumbDataUrl: this.sandboxThumbCache.get(worker.id)?.thumbnail?.dataUrl || null,
          })
        )
        .then((snap) => {
          if (snap) {
            if (snap.browser?.lastThumbDataUrl) {
              this.recordWorkerPreviewKeyframe(worker, snap.browser.lastThumbDataUrl, {
                url: snap.browser.url || undefined,
                surface: 'browser',
                capturedAt: snap.savedAt,
              });
            } else if (snap.sandbox?.lastThumbDataUrl) {
              this.recordWorkerPreviewKeyframe(worker, snap.sandbox.lastThumbDataUrl, {
                url: `sandbox://${snap.sandbox.sandboxId}`,
                surface: 'sandbox',
                capturedAt: snap.savedAt,
              });
            }
            worker.resourceState = 'tombstoned';
            this.sandboxThumbCache.delete(worker.id);
            this.emitWorkerUpdated(runtime, run, worker);
          }
        })
        .catch(() => undefined);
    }, this.needsYouTombstoneDelayMs);
    timer.unref?.();
    this.needsYouTombstoneTimers.set(worker.id, timer);
  }

  /** Lookup helper for MCP tools and daemon endpoints. */
  findWorkerContext(runtime: WorkspaceRuntime, runId: string, workerId: string): { run: FleetRun; worker: FleetWorker } {
    const run = this.findRunOrThrow(runtime, runId);
    const worker = this.findWorkerOrThrow(run, workerId);
    return { run, worker };
  }

  /** Auto-thaw a tombstoned worker before executing a turn, tool call, or takeover. */
  async ensureWorkerThawed(runtime: WorkspaceRuntime, run: FleetRun, worker: FleetWorker): Promise<void> {
    this.clearNeedsYouTombstoneTimer(worker.id);
    const snap = this.tombstoneManager.getSnapshot(worker.id, run.id);
    if (!snap && worker.resourceState !== 'tombstoned') return;
    if (!snap) {
      worker.resourceState = 'active';
      this.emitWorkerUpdated(runtime, run, worker);
      return;
    }
    worker.resourceState = 'thawing';
    this.emitWorkerUpdated(runtime, run, worker);
    try {
      const res = await this.tombstoneManager.thawWorker(worker.id, {
        runId: run.id,
        profileMode: run.browserProfileMode,
      });
      if (res.sandboxId) {
        worker.sandboxId = res.sandboxId;
      }
      worker.resourceState = res.ok ? 'active' : 'tombstoned';
      this.emitWorkerUpdated(runtime, run, worker);
    } catch (err) {
      console.warn(
        `[fleet] thawWorker failed for ${worker.id}, falling back to active state:`,
        err instanceof Error ? err.message : err
      );
      worker.resourceState = 'active';
      this.emitWorkerUpdated(runtime, run, worker);
    }
  }

  /** Ensure a worker has a live browser session (auto-thawing & enforcing pool cap). */
  async ensureWorkerBrowser(runtime: WorkspaceRuntime, run: FleetRun, worker: FleetWorker) {
    this.workerRunIndex.set(worker.id, { runtime, runId: run.id });
    await this.ensureWorkerThawed(runtime, run, worker);
    const existing = this.browserManager.getPreviewState(worker.id);
    if (existing.exists) {
      this.tombstoneManager.registerActiveBrowser(worker.id, run.id, {
        profileMode: run.browserProfileMode || 'isolated',
      });
      return { ok: true, workerId: worker.id, runId: run.id, reused: true };
    }
    await this.tombstoneManager.acquireBrowserSlot(worker.id, run.id, {
      profileMode: run.browserProfileMode || 'isolated',
    });
    const attached = await this.browserManager.attachOrLaunchSession({
      runId: run.id,
      workerId: worker.id,
      profileMode: run.browserProfileMode || 'isolated',
    });
    if (attached.ok) {
      worker.resourceState = 'active';
      this.tombstoneManager.registerActiveBrowser(worker.id, run.id, {
        profileMode: attached.profileMode || run.browserProfileMode || 'isolated',
      });
    }
    return attached;
  }

  /**
   * Persist a lightweight preview keyframe (data:image/* <= 68,000 bytes) onto a worker
   * so post-run and tombstoned hover peeks still show the last captured real frame.
   */
  /**
   * Record a workspace-contained previewable visual artifact touched/produced by a worker.
   * Prevents path traversal, ignores hidden/system/node_modules paths, and prepends
   * the normalized relative path to `worker.touchedArtifactPaths` (deduped, max 10).
   */
  recordWorkerTouchedArtifact(
    runtime: WorkspaceRuntime,
    worker: FleetWorker,
    candidatePath: string | null | undefined,
    opts?: { requireExists?: boolean; promoteSurface?: boolean }
  ): boolean {
    const cleaned = cleanArtifactPathCandidate(candidatePath || '');
    if (!cleaned || !isPreviewableArtifactPath(cleaned)) {
      return false;
    }

    const roots = [worker.arenaWorktreePath, runtime.record.basePath].filter(
      (r): r is string => Boolean(r && r.trim())
    );
    if (roots.length === 0) return false;

    let bestRel: string | null = null;
    let foundExisting = false;

    for (const root of roots) {
      const rootAbs = path.resolve(root);
      const resolvedAbs = path.isAbsolute(cleaned)
        ? path.resolve(cleaned)
        : path.resolve(rootAbs, cleaned);
      const rel = path.relative(rootAbs, resolvedAbs);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        continue;
      }
      const relPosix = normalizeRelPath(rel);
      if (
        !relPosix ||
        isIgnoredArtifactRelPath(relPosix, runtime.record.bridgeDir) ||
        runtime.privacy.isPathBlocked(relPosix)
      ) {
        continue;
      }

      let existsOnDisk = false;
      try {
        existsOnDisk = fs.statSync(resolvedAbs).isFile();
      } catch {
        existsOnDisk = false;
      }

      if (existsOnDisk) {
        bestRel = relPosix;
        foundExisting = true;
        break;
      }
      if (!opts?.requireExists && !bestRel) {
        bestRel = relPosix;
      }
    }

    if (!bestRel || (opts?.requireExists && !foundExisting)) {
      return false;
    }

    const prev = Array.isArray(worker.touchedArtifactPaths) ? worker.touchedArtifactPaths : [];
    worker.touchedArtifactPaths = [bestRel, ...prev.filter((p) => p !== bestRel)].slice(0, 10);

    if (
      opts?.promoteSurface &&
      foundExisting &&
      !this.browserManager.getPreviewState(worker.id).exists
    ) {
      worker.lastPreviewSurface = 'artifact';
    }
    return true;
  }

  private resolveWorkerFreshestArtifact(
    runtime: WorkspaceRuntime,
    worker: FleetWorker
  ): FleetArtifactPreview | null {
    const touched = Array.isArray(worker.touchedArtifactPaths)
      ? worker.touchedArtifactPaths
      : [];
    if (touched.length === 0) return null;

    const roots = [worker.arenaWorktreePath, runtime.record.basePath].filter(
      (r): r is string => Boolean(r && r.trim())
    );
    if (roots.length === 0) return null;

    const candidates: Array<{
      absPath: string;
      relPosix: string;
      mtimeMs: number;
      order: number;
    }> = [];

    for (let i = 0; i < touched.length; i += 1) {
      const rawRel = touched[i];
      if (!rawRel || !isPreviewableArtifactPath(rawRel)) continue;
      const relPosix = normalizeRelPath(rawRel);
      if (
        !relPosix ||
        isIgnoredArtifactRelPath(relPosix, runtime.record.bridgeDir) ||
        runtime.privacy.isPathBlocked(relPosix)
      ) {
        continue;
      }

      for (const root of roots) {
        const rootAbs = path.resolve(root);
        const resolvedAbs = path.resolve(rootAbs, relPosix);
        const relCheck = path.relative(rootAbs, resolvedAbs);
        if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          continue;
        }
        try {
          const stat = fs.statSync(resolvedAbs);
          if (stat.isFile()) {
            candidates.push({
              absPath: resolvedAbs,
              relPosix,
              mtimeMs: stat.mtimeMs,
              order: i,
            });
            break;
          }
        } catch {
          // try next root
        }
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.order - b.order);
    for (const cand of candidates) {
      const preview = extractArtifactPreview(cand.absPath, cand.relPosix);
      if (preview) return preview;
    }
    return null;
  }

  recordWorkerPreviewKeyframe(
    worker: FleetWorker,
    dataUrl: string | null | undefined,
    meta: {
      url?: string;
      surface: FleetPreviewSurface;
      capturedAt?: string;
      runtime?: WorkspaceRuntime;
      persist?: boolean;
    }
  ): boolean {
    if (typeof dataUrl !== 'string') return false;
    const trimmed = dataUrl.trim();
    if (!trimmed.startsWith('data:image/') || trimmed.length > 68_000) {
      return false;
    }
    const nextUrl = meta.url !== undefined ? meta.url : worker.lastPreviewUrl;
    const changed =
      worker.lastPreviewDataUrl !== trimmed ||
      worker.lastPreviewUrl !== nextUrl ||
      worker.lastPreviewSurface !== meta.surface;
    worker.lastPreviewDataUrl = trimmed;
    if (nextUrl !== undefined) {
      worker.lastPreviewUrl = nextUrl;
    }
    worker.lastPreviewSurface = meta.surface;
    worker.lastPreviewAt = meta.capturedAt || new Date().toISOString();
    if (meta.persist && changed && meta.runtime) {
      this.saveRuns(meta.runtime);
    }
    return true;
  }

  private async captureAndPersistWorkerPreviewKeyframe(
    runtime: WorkspaceRuntime,
    run: FleetRun,
    worker: FleetWorker
  ): Promise<boolean> {
    try {
      const browserPrev = this.browserManager.getPreviewState(worker.id);
      if (browserPrev.exists) {
        const captured = await this.browserManager.captureThumbnail(worker.id, false);
        const dataUrl = captured.thumbnail?.dataUrl || browserPrev.thumbnail?.dataUrl;
        const tel = captured.telemetry || browserPrev.telemetry || [];
        const url = tel[tel.length - 1]?.url || tel[0]?.url || worker.lastPreviewUrl;
        if (
          this.recordWorkerPreviewKeyframe(worker, dataUrl, {
            url,
            surface: 'browser',
            capturedAt: captured.thumbnail?.capturedAt || browserPrev.thumbnail?.capturedAt,
          })
        ) {
          return true;
        }
      }

      if (worker.sandboxId && this.sandboxManager.getSandboxRecord(worker.sandboxId)) {
        let thumb = this.sandboxThumbCache.get(worker.id)?.thumbnail || null;
        if (!thumb?.dataUrl) {
          const sbRes = await this.sandboxManager.screenshotSandbox({ sandboxId: worker.sandboxId });
          if (sbRes.ok && sbRes.dataUrl) {
            thumb = { dataUrl: sbRes.dataUrl, capturedAt: new Date().toISOString() };
            this.sandboxThumbCache.set(worker.id, { atMs: Date.now(), thumbnail: thumb });
          }
        }
        if (
          this.recordWorkerPreviewKeyframe(worker, thumb?.dataUrl, {
            url: `sandbox://${worker.sandboxId}`,
            surface: 'sandbox',
            capturedAt: thumb?.capturedAt,
          })
        ) {
          return true;
        }
      }

      if (!worker.lastPreviewDataUrl) {
        const snap = this.tombstoneManager.getSnapshot(worker.id, run.id);
        if (snap?.browser?.lastThumbDataUrl) {
          return this.recordWorkerPreviewKeyframe(worker, snap.browser.lastThumbDataUrl, {
            url: snap.browser.url || undefined,
            surface: 'browser',
            capturedAt: snap.savedAt,
          });
        }
        if (snap?.sandbox?.lastThumbDataUrl) {
          return this.recordWorkerPreviewKeyframe(worker, snap.sandbox.lastThumbDataUrl, {
            url: `sandbox://${snap.sandbox.sandboxId}`,
            surface: 'sandbox',
            capturedAt: snap.savedAt,
          });
        }
      }
    } catch {
      // Best-effort keyframe capture must never block lifecycle transitions
    }
    return false;
  }

  /** Daemon preview endpoint: latest low-res thumbnail + last 5 browser action telemetry, or CLI terminal tail, or frozen tombstone snapshot, or live visual artifact preview. */
  async getWorkerPreview(
    runtime: WorkspaceRuntime,
    runId: string,
    workerId: string,
    force = false
  ) {
    const run = this.findRunOrThrow(runtime, runId);
    const worker = this.findWorkerOrThrow(run, workerId);
    const artifact = this.resolveWorkerFreshestArtifact(runtime, worker);
    let state: BrowserWorkerPreviewState = await this.browserManager.captureThumbnail(workerId, force);
    if (state.exists) {
      state = { ...state, surface: 'browser' };
    }
    // Sandbox-only worker: no browser session but has an active sandbox.
    // Poll the sandbox screenshot (throttled >= 1500ms); for CLI-only containers
    // (e.g. alpine:latest) where screenshot fails or has no GUI, return
    // surface: 'terminal' + rolling terminalTail instead of an empty black frame.
    if (!state.exists && worker.sandboxId && this.sandboxManager.getSandboxRecord(worker.sandboxId)) {
      const nowMs = Date.now();
      const cached = this.sandboxThumbCache.get(workerId);
      let thumb: { dataUrl: string; capturedAt: string } | null = cached?.thumbnail || null;
      if (force || !cached || nowMs - cached.atMs >= 1500) {
        const sbRes = await this.sandboxManager.screenshotSandbox({ sandboxId: worker.sandboxId });
        thumb = sbRes.ok && sbRes.dataUrl
          ? { dataUrl: sbRes.dataUrl, capturedAt: new Date().toISOString() }
          : cached?.thumbnail || null;
        this.sandboxThumbCache.set(workerId, { atMs: nowMs, thumbnail: thumb });
      }
      if (thumb) {
        state = {
          workerId,
          runId,
          exists: true,
          surface: 'sandbox',
          sandboxId: worker.sandboxId,
          thumbnail: thumb,
          telemetry: [],
        };
      } else {
        const terminalTail = this.sandboxManager.getSandboxTerminalTail(worker.sandboxId);
        state = {
          workerId,
          runId,
          exists: true,
          surface: 'terminal',
          terminalTail,
          sandboxId: worker.sandboxId,
          thumbnail: null,
          telemetry: [],
        };
      }
    }
    // Tombstoned worker: keep frozen last thumbnail / terminal tail accessible
    // while the real browser/sandbox is sleeping to save RAM.
    if (!state.exists) {
      const snap = this.tombstoneManager.getSnapshot(workerId, runId);
      if (snap) {
        if (snap.browser) {
          state = {
            workerId,
            runId,
            exists: true,
            surface: 'browser',
            tombstoned: true,
            thumbnail: snap.browser.lastThumbDataUrl
              ? { dataUrl: snap.browser.lastThumbDataUrl, capturedAt: snap.savedAt }
              : null,
            viewport: snap.browser.viewport,
            telemetry: snap.browser.url
              ? [
                  {
                    workerId,
                    surface: 'browser',
                    action: 'navigate',
                    targetLabel: snap.browser.url,
                    x: null,
                    y: null,
                    url: snap.browser.url,
                    timestamp: snap.savedAt,
                  },
                ]
              : [],
          };
        } else if (snap.sandbox) {
          const hasGuiThumb = Boolean(snap.sandbox.lastThumbDataUrl);
          state = {
            workerId,
            runId,
            exists: true,
            surface: hasGuiThumb ? 'sandbox' : 'terminal',
            tombstoned: true,
            sandboxId: snap.sandbox.sandboxId,
            terminalTail: snap.sandbox.terminalTail || [],
            thumbnail: snap.sandbox.lastThumbDataUrl
              ? { dataUrl: snap.sandbox.lastThumbDataUrl, capturedAt: snap.savedAt }
              : null,
            telemetry: [],
          };
        }
      }
    }
    if (state.exists) {
      if (state.thumbnail?.dataUrl) {
        const surface: FleetPreviewSurface =
          state.surface === 'sandbox'
            ? 'sandbox'
            : state.surface === 'terminal'
              ? 'terminal'
              : state.surface === 'artifact'
                ? 'artifact'
                : 'browser';
        const tel = state.telemetry || [];
        const previewUrl =
          surface === 'sandbox'
            ? worker.sandboxId
              ? `sandbox://${worker.sandboxId}`
              : worker.lastPreviewUrl
            : tel[tel.length - 1]?.url || tel[0]?.url || worker.lastPreviewUrl;
        this.recordWorkerPreviewKeyframe(worker, state.thumbnail.dataUrl, {
          url: previewUrl,
          surface,
          capturedAt: state.thumbnail.capturedAt,
          runtime,
          persist: true,
        });
      }
      if (artifact) {
        state = { ...state, artifact };
      }
    } else if (artifact && (!worker.lastPreviewDataUrl || worker.lastPreviewSurface === 'artifact')) {
      state = {
        workerId,
        runId,
        exists: true,
        surface: 'artifact',
        artifact,
        thumbnail: null,
        telemetry: [],
        privacyMasked: false,
      };
    } else if (worker.lastPreviewDataUrl) {
      const surface: FleetPreviewSurface = worker.lastPreviewSurface || 'browser';
      state = {
        workerId,
        runId,
        exists: true,
        surface,
        tombstoned: true,
        thumbnail: {
          dataUrl: worker.lastPreviewDataUrl,
          capturedAt: worker.lastPreviewAt || worker.updatedAt,
        },
        telemetry:
          surface === 'browser' && worker.lastPreviewUrl
            ? [
                {
                  workerId,
                  surface: 'browser',
                  action: 'navigate',
                  targetLabel: worker.lastPreviewUrl,
                  x: null,
                  y: null,
                  url: worker.lastPreviewUrl,
                  timestamp: worker.lastPreviewAt || worker.updatedAt,
                },
              ]
            : [],
        ...(artifact ? { artifact } : {}),
      };
    } else if (artifact) {
      state = {
        workerId,
        runId,
        exists: true,
        surface: 'artifact',
        artifact,
        thumbnail: null,
        telemetry: [],
        privacyMasked: false,
      };
    }
    return {
      workspaceId: runtime.id,
      workerTitle: worker.title,
      ...state,
    };
  }

  /** Run-level batch preview: one HTTP call refreshes every worker's micro-strip. */
  async getRunPreviews(runtime: WorkspaceRuntime, runId: string) {
    const run = this.findRunOrThrow(runtime, runId);
    // Concurrent real capture per worker: captureThumbnail (1500ms-throttled
    // live screenshot, or sandbox screenshot fallback) so the run-level poll
    // returns REAL thumbnails instead of an empty read-only cache that keeps
    // the micro-strip stuck on "浏览器会话待命".
    const states = await Promise.all(
      run.workers.map((w) => this.getWorkerPreview(runtime, run.id, w.id))
    );
    return {
      workspaceId: runtime.id,
      runId: run.id,
      workers: states,
    };
  }

  /** Capture an immediate full-resolution viewport frame for silky HD takeover. */
  async captureTakeoverFrame(workerId: string): Promise<{ dataUrl: string; viewport?: { w: number; h: number } } | null> {
    return this.browserManager.captureHighResFrame(workerId);
  }

  /**
   * Ensure a worker's browser session is live before HD human takeover.
   * Automatically thaws tombstoned workers, or re-opens the worker's last
   * captured http(s) URL after completion / daemon restart so finished
   * workers can ALWAYS be taken over interactively.
   */
  async ensureWorkerBrowserLiveForTakeover(
    runtime: WorkspaceRuntime,
    runId: string,
    workerId: string
  ): Promise<boolean> {
    if (this.browserManager.getPreviewState(workerId).exists) {
      return true;
    }
    let run: FleetRun;
    let worker: FleetWorker;
    try {
      run = this.findRunOrThrow(runtime, runId);
      worker = this.findWorkerOrThrow(run, workerId);
    } catch {
      return false;
    }
    if (!run.enableBrowserControl && !worker.enableBrowserControl && !worker.lastPreviewUrl) {
      return false;
    }
    // 1. Try lossless Apple-style tombstone thaw first (restores URL + cookies + localStorage)
    try {
      await this.ensureWorkerThawed(runtime, run, worker);
    } catch {
      // fall through to URL reopen
    }
    if (this.browserManager.getPreviewState(workerId).exists) {
      return true;
    }
    // 2. Finished or post-restart worker: re-open its last visited URL in a fresh 1280x800 tab
    const rawUrl = (worker.lastPreviewUrl || '').trim();
    const targetUrl = /^https?:\/\//i.test(rawUrl)
      ? rawUrl
      : rawUrl && !rawUrl.startsWith('sandbox') && rawUrl.includes('.')
        ? `https://${rawUrl}`
        : '';
    if (!targetUrl) return false;
    try {
      const profileMode = run.browserProfileMode === 'shared-cdp' ? 'shared-cdp' : 'isolated';
      const attached = await this.browserManager.attachOrLaunchSession({
        runId: run.id,
        workerId: worker.id,
        profileMode,
      });
      if (!attached.ok) return false;
      this.tombstoneManager.registerActiveBrowser(worker.id, run.id, { profileMode });
      await this.browserManager.browserNavigate(worker.id, targetUrl).catch(() => undefined);
      worker.resourceState = 'active';
      this.saveRuns(runtime);
      return this.browserManager.getPreviewState(workerId).exists;
    } catch {
      return false;
    }
  }

  /** Human takeover input: raw pointer/wheel/keyboard events forwarded to the worker page. */
  async humanTakeoverInput(
    runtime: WorkspaceRuntime,
    runId: string,
    workerId: string,
    payload: { kind: 'pointer' | 'key' | 'wheel'; x?: number; y?: number; event?: string; deltaX?: number; deltaY?: number; key?: string }
  ): Promise<{ ok: boolean; error?: string }> {
    const run = this.findRunOrThrow(runtime, runId);
    const worker = this.findWorkerOrThrow(run, workerId);
    if (!run.enableBrowserControl && !worker.enableBrowserControl) {
      return { ok: false, error: '该战役未启用内置浏览器，无法接管' };
    }
    await this.ensureWorkerThawed(runtime, run, worker);
    try {
      if (payload.kind === 'pointer') {
        const res = await this.browserManager.browserHumanPointer(
          workerId,
          Number(payload.x || 0),
          Number(payload.y || 0),
          (payload.event as 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseDoubleClicked') || 'mousePressed'
        );
        return res.ok ? { ok: true } : { ok: false, error: String(res.error || 'pointer injection failed') };
      }
      if (payload.kind === 'wheel') {
        const res = await this.browserManager.browserHumanWheel(
          workerId,
          Number(payload.x || 0),
          Number(payload.y || 0),
          Number(payload.deltaX || 0),
          Number(payload.deltaY || 0)
        );
        return res.ok ? { ok: true } : { ok: false, error: String(res.error || 'wheel injection failed') };
      }
      const res = await this.browserManager.browserHumanKey(workerId, String(payload.key || ''));
      return res.ok ? { ok: true } : { ok: false, error: String(res.error || 'key injection failed') };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /** Pause the worker's next LLM auto turn while a human takeover is active. */
  pauseWorkerForTakeover(runtime: WorkspaceRuntime, runId: string, workerId: string): FleetWorkerActionResponse {
    const run = this.findRunOrThrow(runtime, runId);
    const worker = this.findWorkerOrThrow(run, workerId);
    this.clearNeedsYouTombstoneTimer(worker.id);
    if (worker.resourceState === 'tombstoned' || this.tombstoneManager.getSnapshot(worker.id, run.id)) {
      void this.ensureWorkerThawed(runtime, run, worker).catch(() => undefined);
    }
    // Flag BEFORE aborting so the in-flight turn's catch/finally see the
    // takeover state and keep the browser session + sandbox + bg jobs alive.
    // Preserve prior status flags if pause is called idempotently.
    const existing = this.takeoverPausedWorkerIds.get(worker.id);
    if (!existing) {
      this.takeoverPausedWorkerIds.set(worker.id, {
        runId: run.id,
        wasWorking: worker.status === 'working',
        wasNeedsYou: worker.status === 'needs_you',
      });
    }
    this.abortWorkerHandle(worker.id);
    // Bridge native ego-browser TaskSpace handOff() when worker runs in ego-space mode
    void this.browserManager.handOffEgoSpace(worker.id).catch(() => undefined);
    worker.status = 'working';
    worker.progress = '人类接管中：已暂停 Agent 自动操作';
    worker.lastActivityAt = new Date().toISOString();
    this.emitWorkerUpdated(runtime, run, worker);
    return { workspaceId: runtime.id, runId: run.id, worker, run };
  }

  /**
   * Hand the worker back to the agent. If the worker was parked in needs_you
   * (captcha / 2FA style gates) the pending question is cleared and the next
   * turn auto-resumes; a mid-turn pause restarts the current turn.
   */
  resumeWorkerAfterTakeover(runtime: WorkspaceRuntime, runId: string, workerId: string): FleetWorkerActionResponse {
    const run = this.findRunOrThrow(runtime, runId);
    const worker = this.findWorkerOrThrow(run, workerId);
    const paused = this.takeoverPausedWorkerIds.get(worker.id);
    this.takeoverPausedWorkerIds.delete(worker.id);
    if (!paused) {
      return { workspaceId: runtime.id, runId: run.id, worker, run };
    }
    worker.progress = '';
    worker.lastActivityAt = new Date().toISOString();
    // Inject the takeover-completion hint so the agent re-reads the CURRENT
    // page state (the human may have changed it) before continuing the task.
    const takeoverResumeHint = '【人类接管已完成】请先调用 browser_snapshot 读取当前最新页面状态再继续完成任务。';
    const lastUserMsg = [...worker.messages]
      .reverse()
      .find((m) => m.role === 'user' || m.role === 'coordinator' || m.role === 'peer');
    const resumePrompt = `${lastUserMsg?.text || worker.objective}\n\n${takeoverResumeHint}`;
    const wakeNextTurn = () => {
      setImmediate(() => {
        void this.browserManager
          .waitForEgoSpaceControl(worker.id, 10_000)
          .catch(() => undefined)
          .finally(() => {
            void this.executeWorkerTurn(runtime, run, worker, resumePrompt);
          });
      });
    };
    if (paused.wasNeedsYou || worker.status === 'needs_you') {
      worker.status = 'working';
      worker.askQuestion = undefined;
      worker.askOptions = undefined;
      worker.error = undefined;
      this.emitWorkerUpdated(runtime, run, worker);
      wakeNextTurn();
      return { workspaceId: runtime.id, runId: run.id, worker, run };
    }
    if (paused.wasWorking || worker.status === 'working') {
      worker.status = 'working';
      this.emitWorkerUpdated(runtime, run, worker);
      wakeNextTurn();
    } else {
      worker.status = 'idle';
      this.emitWorkerUpdated(runtime, run, worker);
    }
    return { workspaceId: runtime.id, runId: run.id, worker, run };
  }

  isTakeoverPaused(workerId: string): boolean {
    return this.takeoverPausedWorkerIds.has(workerId);
  }

  /* ---------------------------------------------------------------------- */
  /*  Wave D: Orca-Grade Arena Worktree Diff, Inline Review & Safe Merge     */
  /* ---------------------------------------------------------------------- */

  private async cleanupRunArenaWorktrees(runtime: WorkspaceRuntime, run: FleetRun): Promise<number> {
    const repoRoot =
      (await resolveGitRepoRoot(runtime.record.basePath)) || path.resolve(runtime.record.basePath);
    let cleaned = 0;
    for (const w of run.workers) {
      const tracked = this.retainedArenaWorktrees.get(w.id);
      const wtPath = w.arenaWorktreePath || tracked?.worktreePath;
      if (wtPath) {
        try {
          await removeWorkerWorktree(tracked?.repoRoot || repoRoot, wtPath);
          cleaned += 1;
        } catch {
          // Best-effort cleanup
        }
      }
      this.retainedArenaWorktrees.delete(w.id);
      w.arenaWorktreePath = undefined;
    }
    return cleaned;
  }

  private async computeArenaCandidateDiff(
    runtime: WorkspaceRuntime,
    worker: FleetWorker
  ): Promise<ArenaCandidateDiff> {
    const files: ArenaFileDiff[] = [];
    let totalInsertions = 0;
    let totalDeletions = 0;

    if (worker.arenaWorktreePath && fs.existsSync(worker.arenaWorktreePath)) {
      const edits = await collectWorktreeEdits({
        worktreePath: worker.arenaWorktreePath,
        bridgeDir: runtime.record.bridgeDir,
        isPathBlocked: (rel) => runtime.privacy.isPathBlocked(rel),
      });
      for (const edit of edits) {
        const oldText =
          edit.status === 'modified' || edit.status === 'deleted'
            ? await readGitHeadFile(worker.arenaWorktreePath, edit.path)
            : '';
        const rawDiffLines: ArenaFileDiffLine[] = computeLineDiff(oldText, edit.content);
        let insertions = 0;
        let deletions = 0;
        for (const line of rawDiffLines) {
          if (line.type === 'add') insertions += 1;
          else if (line.type === 'del') deletions += 1;
        }
        totalInsertions += insertions;
        totalDeletions += deletions;
        const lines = compactArenaDiffLines(rawDiffLines);
        const arenaStatus: 'added' | 'modified' = edit.status === 'added' ? 'added' : 'modified';
        files.push({
          path: edit.path,
          status: arenaStatus,
          insertions,
          deletions,
          unifiedDiff: buildUnifiedDiffText(edit.path, edit.status, lines),
          lines,
        });
      }
    }

    const stats = {
      filesChanged: files.length,
      insertions: totalInsertions,
      deletions: totalDeletions,
    };
    worker.arenaDiffStats = stats;

    return {
      workerId: worker.id,
      title: worker.title,
      engineMode: worker.engineMode,
      status: worker.status,
      durationMs: worker.durationMs,
      arenaWinner: worker.arenaWinner,
      arenaWorktreePath: worker.arenaWorktreePath,
      arenaBranch: worker.arenaBranch || worker.worktreeBranch,
      stats,
      files,
    };
  }

  async getArenaDiff(runtime: WorkspaceRuntime, runId: string): Promise<ArenaDiffResponse> {
    const run = this.findRunOrThrow(runtime, runId);
    const candidateWorkers = run.workers.filter((w) => !w.isCoordinator);
    const candidates: ArenaCandidateDiff[] = [];
    for (const w of candidateWorkers) {
      candidates.push(await this.computeArenaCandidateDiff(runtime, w));
    }
    this.saveRuns(runtime);
    const winner = candidateWorkers.find((w) => w.arenaWinner);
    return {
      workspaceId: runtime.id,
      runId: run.id,
      strategy: run.strategy,
      winnerWorkerId: winner?.id,
      candidates,
    };
  }

  async mergeArenaWinner(
    runtime: WorkspaceRuntime,
    runId: string,
    workerId: string
  ): Promise<MergeArenaWinnerResponse> {
    const run = this.findRunOrThrow(runtime, runId);
    const winner = this.findWorkerOrThrow(run, workerId);
    if (!winner.arenaWorktreePath || !fs.existsSync(winner.arenaWorktreePath)) {
      throw new DaemonHttpError(
        400,
        'ARENA_WORKTREE_MISSING',
        '该候选方案的隔离 Worktree 不存在或已被清理，无法合并。'
      );
    }

    for (const w of run.workers) {
      if (w.status === 'working' || w.status === 'queued') {
        this.abortWorkerHandle(w.id);
        if (w.id !== winner.id) {
          w.status = 'aborted';
          w.progress = '已结束（已采纳其他候选方案）';
        }
      }
    }

    const rawEdits = await collectWorktreeEdits({
      worktreePath: winner.arenaWorktreePath,
      bridgeDir: runtime.record.bridgeDir,
      isPathBlocked: (rel) => runtime.privacy.isPathBlocked(rel),
    });

    const safeEdits: Array<{ safeRel: string; absPath: string; content: string }> = [];
    for (const edit of rawEdits) {
      let resolved: { relPosix: string; absPath: string };
      try {
        resolved = runtime.workspace.resolveSafePath(edit.path);
      } catch {
        continue;
      }
      if (runtime.privacy.isPathBlocked(resolved.relPosix)) {
        continue;
      }
      safeEdits.push({
        safeRel: resolved.relPosix,
        absPath: resolved.absPath,
        content: edit.content,
      });
    }

    const targetRels = safeEdits.map((e) => e.safeRel);
    const capture = runtime.timeMachine.beginCapture(
      `Arena Merge: ${winner.title} (${run.title.slice(0, 48)})`
    );
    capture.recordBefore(targetRels);

    const mergedFiles: string[] = [];
    for (const item of safeEdits) {
      fs.mkdirSync(path.dirname(item.absPath), { recursive: true });
      fs.writeFileSync(item.absPath, item.content, 'utf8');
      mergedFiles.push(item.safeRel);
      try {
        await runtime.searchIndex.indexFile(item.safeRel, true);
      } catch {
        // Best-effort search index refresh
      }
    }
    if (mergedFiles.length > 0) {
      try {
        runtime.searchIndex.save();
      } catch {
        // Non-fatal
      }
    }

    const snap = capture.commit(targetRels);
    const cleanedWorktrees = await this.cleanupRunArenaWorktrees(runtime, run);

    for (const w of run.workers) {
      w.arenaWinner = w.id === winner.id;
    }
    winner.status = 'done';
    winner.finishedAt = winner.finishedAt || new Date().toISOString();
    winner.progress = `已采纳并合并 ${mergedFiles.length} 个文件${snap ? ` (快照 ${snap.id})` : ''}`;
    run.status = 'completed';
    run.coordinatorSummary = `已采纳候选方案「${winner.title}」并合并 ${mergedFiles.length} 个文件到主工作区，已自动清理 ${cleanedWorktrees} 个临时 Worktree。`;

    this.pushMailbox(runtime, run, {
      fromId: 'user',
      fromLabel: 'You',
      toId: winner.id,
      toLabel: winner.title,
      kind: 'status',
      subject: `Arena 胜出方案已合并 (${mergedFiles.length} 文件)`,
      body: `已合并文件：${mergedFiles.join(', ') || '(无改动)'}${snap ? `\n回滚快照：${snap.id}` : ''}`,
    });

    this.emitRunUpdated(runtime, run);
    return {
      workspaceId: runtime.id,
      runId: run.id,
      winnerWorkerId: winner.id,
      mergedFiles,
      snapshotId: snap?.id,
      cleanedWorktrees,
      run,
    };
  }

  async sendArenaInlineComment(
    runtime: WorkspaceRuntime,
    runId: string,
    workerId: string,
    req: ArenaInlineCommentRequest
  ): Promise<FleetWorkerActionResponse> {
    const filePath = String(req.filePath || '').trim();
    const comment = String(req.comment || '').trim();
    if (!filePath || !comment) {
      throw new DaemonHttpError(400, 'INVALID_ARENA_COMMENT', 'filePath and comment are required.');
    }
    const run = this.findRunOrThrow(runtime, runId);
    const worker = this.findWorkerOrThrow(run, workerId);
    if (!worker.arenaWorktreePath || !fs.existsSync(worker.arenaWorktreePath)) {
      throw new DaemonHttpError(
        400,
        'ARENA_WORKTREE_MISSING',
        '该候选方案的隔离 Worktree 不存在或已被清理，无法发送行内修订指令。'
      );
    }

    const loc = typeof req.line === 'number' && req.line > 0 ? `${filePath}:${req.line}` : filePath;
    const prompt = [
      `[Arena Diff 行内审阅意见 · ${loc}]`,
      `审阅者针对你在候选 Worktree 中的文件 \`${loc}\` 提出如下修改意见：`,
      '',
      comment,
      '',
      '请仅在当前候选 Worktree 中针对该意见修订代码并验证，完成后简述改动点。',
    ].join('\n');

    worker.messages.push({
      id: makeId('wmsg'),
      role: 'user',
      senderLabel: 'You (Arena Review)',
      text: prompt,
      timestamp: new Date().toISOString(),
    });
    this.pushMailbox(runtime, run, {
      fromId: 'user',
      fromLabel: 'You',
      toId: worker.id,
      toLabel: worker.title,
      kind: 'steer',
      subject: `Arena 行内批注 · ${loc}`,
      body: comment,
    });
    worker.status = 'queued';
    worker.progress = `收到行内批注 (${loc})，准备在候选 Worktree 中修订...`;
    worker.updatedAt = new Date().toISOString();
    this.emitWorkerUpdated(runtime, run, worker);

    setImmediate(() => {
      void this.executeWorkerTurn(runtime, run, worker, prompt);
    });

    return {
      workspaceId: runtime.id,
      runId: run.id,
      worker,
      run,
    };
  }

  /* ---------------------------------------------------------------------- */
  /*  Wave D: Interactive CLI Terminal Bridge                                */
  /* ---------------------------------------------------------------------- */

  getWorkerTerminal(
    runtime: WorkspaceRuntime,
    runId: string,
    workerId: string
  ): WorkerTerminalResponse {
    const run = this.findRunOrThrow(runtime, runId);
    this.findWorkerOrThrow(run, workerId);
    const snap = this.terminalBridge.getSnapshot(workerId);
    return {
      workspaceId: runtime.id,
      runId: run.id,
      workerId: snap.workerId,
      interactive: snap.interactive,
      lines: snap.lines,
    };
  }

  sendWorkerTerminalInput(
    runtime: WorkspaceRuntime,
    runId: string,
    workerId: string,
    input: string
  ): WorkerTerminalInputResponse {
    const run = this.findRunOrThrow(runtime, runId);
    this.findWorkerOrThrow(run, workerId);
    const payload = String(input ?? '');
    const sent = this.terminalBridge.writeStdin(workerId, payload);
    return { ok: sent, sent };
  }
}
