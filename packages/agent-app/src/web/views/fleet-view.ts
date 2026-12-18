import type {
  AgentRolePreset,
  ArenaCandidateDiff,
  ArenaDiffResponse,
  CustomAgentSpec,
  DaemonWsEvent,
  DiscoveredAgentInfo,
  ExternalAgentHistoryResponse,
  ExternalAgentProjectGroup,
  ExternalAgentSessionItem,
  FleetBroadcastTarget,
  FleetCanvasLayoutMode,
  FleetCanvasPoint,
  FleetConstraintRule,
  FleetCapabilitiesResponse,
  FleetInitialWorkerSpec,
  FleetMailboxMessage,
  FleetMissionCharter,
  FleetMissionTemplate,
  FleetRun,
  FleetRunStrategy,
  FleetTelemetrySummary,
  FleetTimelineBlock,
  FleetToolTrace,
  ClientWsMessage,
  FleetWorker,
  FleetWorkerRoleKind,
  FleetWorkerStatus,
  RunWorkerPreviewItem,
  SkillsHubItem,
  SwarmEngineMode,
  SynapseBotProfile,
  WorkerTerminalResponse,
} from '@synapse/shared-protocol';
import {
  AGENT_MOOD_CATALOG,
  SHOWCASE_AGENT_GROUPS,
  agentHoverPeek,
  getAgentBrand,
  renderAgentMoodAvatar,
  resolveAgentMood,
  type AgentMood,
} from '../agent-avatar';
import type { AgentApiClient, DiscoveredSkillItem } from '../api-client';
import {
  buildArenaReportMarkdown,
  copyArenaReportPngToClipboard,
  downloadArenaReportPng,
} from '../arena-report';
import { copyToClipboard, el, formatRelativeTime, replaceContent } from '../dom';
import { getLocale, t } from '../i18n';
import { svgIcon } from '../icons';
import { renderMarkdown } from '../markdown';
import { nativeOpenExternal } from '../native-bridge';
import type { AppStore } from '../state';
import { createInlineVoiceMicButton } from '../voice-mic';
import { renderFleetCanvas, updateFleetMicroStrip, type CanvasViewportState, type WorkerPreviewInfo } from './fleet-canvas';
import type { InspectorFileProvenance } from './inspector-drawer';
import { LivePeekManager } from './live-peek-popover';

type FleetSubView = 'canvas' | 'split' | 'arena-diff' | 'kanban' | 'inbox' | 'mailbox' | 'motion-lab';
type SplitDensity = '2col' | '4grid' | 'focus';

const ENGINE_OPTIONS: Array<{ id: SwarmEngineMode; label: string; short: string }> = [
  { id: 'agy', label: 'Antigravity', short: 'AGY' },
  { id: 'claude', label: 'Claude Code', short: 'CLAUDE' },
  { id: 'codex', label: 'Codex', short: 'CODEX' },
  { id: 'api', label: 'API Model', short: 'API' },
];

const STRATEGY_META: Array<{ id: FleetRunStrategy; label: string; desc: string }> = [
  { id: 'coordinator', label: '总指挥自主编排', desc: '先派出 1 位总指挥，由总指挥根据任务自主决定需要几个 Agent、选什么引擎并动态拉起分工协同' },
  { id: 'arena', label: '多模型对比 (Arena)', desc: '2-4 个模型各自在独立 Git Worktree 中并行实现，完成后逐文件 Diff 审阅、行内批注并一键采纳合并' },
  { id: 'role-squad', label: '固定角色小组 (4岗)', desc: '用同一主力引擎派出固定 4 岗（总控 / 后端 / 前端 / 测试），带目录隔离与自动测试校验' },
  { id: 'fanout', label: '多引擎并行对比', desc: '同一任务同时交给多个引擎并行求解，分屏横向对比结果' },
  { id: 'bots', label: '多助手协同', desc: '同时调度多个专职助手（各自独立引擎与规则）' },
  { id: 'manual', label: '自由组合', desc: '创建空白协同任务，按需随时追加与交接成员' },
];

interface FleetPresetTemplate {
  id: string;
  label: string;
  strategy: FleetRunStrategy;
  engines?: SwarmEngineMode[];
  squadEngine?: SwarmEngineMode;
  qaLoop?: boolean;
  inheritContext?: boolean;
  workers?: FleetInitialWorkerSpec[];
  worktree: boolean;
  promptPlaceholder: string;
}

const DEFAULT_ROLE_SQUAD_WORKERS: FleetInitialWorkerSpec[] = [
  {
    role: '总指挥',
    rolePreset: 'commander',
    title: '总指挥 · 任务统筹与验收调度',
    objective: '读取项目最新进度日志与目标，拆解前后端与测试分工、协调接口契约并汇总最终交付结论。',
  },
  {
    role: '后端架构师',
    rolePreset: 'backend',
    title: '后端架构师 · 服务与契约实现',
    scopeFolders: ['backend', 'server', 'contracts', 'packages/agent-daemon'],
    objective: '严格在后端与契约目录边界内完成逻辑实现、接口加固与自动化单测，不越界修改前端界面文件。',
  },
  {
    role: '前端工程师',
    rolePreset: 'frontend',
    title: '前端工程师 · 界面与交互打磨',
    scopeFolders: ['frontend', 'web', 'src/web', 'packages/agent-app/src/web'],
    objective: '严格在前端目录边界内完成页面重构、视觉交互与接口联调，保持安全 DOM 渲染与零 Emoji 红线。',
  },
  {
    role: '独立测试 QA',
    rolePreset: 'qa',
    title: '独立 QA · 真机验证与回归压测',
    scopeFolders: ['tests'],
    objective: '基于真实构建与接口执行端到端回归测试，输出清晰缺陷工单（通过标 PASS，阻断标 FAIL 并定向回传修复）。',
  },
];

const FLEET_PRESETS: FleetPresetTemplate[] = [
  {
    id: 'arena-code-duel',
    label: '多模型代码对比 (Worktree Arena)',
    strategy: 'arena',
    engines: ['claude', 'codex'],
    worktree: true,
    promptPlaceholder: '输入一句话需求目标，让 2-4 个模型在隔离 Git Worktree 中并行写代码，随后逐文件 Diff 审阅并一键合并胜出方案。',
  },
  {
    id: 'fullstack-4',
    label: '4 人分工小组（总控/前后端/测试）',
    strategy: 'role-squad',
    squadEngine: 'agy',
    qaLoop: true,
    inheritContext: true,
    worktree: false,
    workers: DEFAULT_ROLE_SQUAD_WORKERS,
    promptPlaceholder: '请用同一主力引擎分饰总控、后端、前端、测试四个岗位并行推进需求，测试不通过时自动退回修改。',
  },
  {
    id: 'dual-pk',
    label: '双引擎方案对比 (Fan-out)',
    strategy: 'fanout',
    engines: ['claude', 'codex'],
    worktree: false,
    promptPlaceholder: '请针对以下技术问题各自独立给出最优方案、关键边界条件与取舍对比，完成后发起双引擎交叉互评：',
  },
];

function formatTokens(tok?: number): string {
  if (!tok || tok <= 0) return '0 tok';
  return tok >= 1000 ? `~${(tok / 1000).toFixed(1)}k tok` : `~${tok} tok`;
}

function engineLabel(mode: SwarmEngineMode): string {
  return ENGINE_OPTIONS.find((e) => e.id === mode)?.label || mode.toUpperCase();
}

function formatDur(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

/**
 * Strip internal XML tool tags (<tool_call>, <param_value>) and raw ```fleet-actions JSON
 * blocks so user-facing Inspector & Canvas views stay crisp, readable, and never leak raw protocol!
 */
function sanitizeAgentDisplayText(raw?: string): string {
  if (!raw) return '';
  let text = String(raw);
  // Remove complete or in-progress ```fleet-actions JSON protocol blocks
  text = text.replace(/```fleet-actions[^\n]*\n[\s\S]*?(?:```|$)/gi, '');
  // Remove trailing or standalone protocol sections titled "fleet-actions" (e.g. "## 五、fleet-actions")
  text = text.replace(/(?:^|\n)(?:#{1,6}\s*|\*{1,2})?(?:[一二三四五六七八九十\d]+[、.．)\s]*)?fleet-actions\b[^\n]*[\s\S]*$/gi, '');
  // Remove raw XML tool-call wrappers and orphan closing tags
  text = text.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '');
  text = text.replace(/<function_calls>[\s\S]*?<\/function_calls>/gi, '');
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  text = text.replace(/<\/?(?:tool_call|invoke|parameter|param_name|param_value|function_calls|antml:[^>\s]+)[^>]*>/gi, '');
  // Clean leftover stray tool-call fragments before first closing tag
  text = text.replace(/^[^\n]*<\/(?:param_value|tool_call|invoke)>\s*/gim, '');
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  return text;
}

function sanitizeLiveProgressText(raw?: string, fallback = '处理中...'): string {
  const s = String(raw || '').trim();
  if (!s) return fallback;
  if (/```fleet-actions|"action"\s*:\s*"(?:spawn|ask|handoff|peer|complete)"/i.test(s)) {
    return '正在编排并派发协同子任务...';
  }
  if (/<\/?(?:tool_call|param_value|invoke|function_calls)/i.test(s)) {
    return '正在调用工具检视工作区...';
  }
  const cleaned = sanitizeAgentDisplayText(s).replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > 96 ? `${cleaned.slice(-96)}` : cleaned;
}

function statusLabel(st: FleetWorkerStatus): string {
  switch (st) {
    case 'working':
      return '运行中';
    case 'monitoring':
      return '监控等待唤醒';
    case 'needs_you':
      return '待确认';
    case 'done':
      return '已完成';
    case 'failed':
      return '失败';
    case 'aborted':
      return '已中止';
    case 'blocked':
      return '依赖阻塞';
    case 'queued':
      return '排队中';
    default:
      return '待命';
  }
}

function previewActionVerb(action: 'navigate' | 'click' | 'type' | 'press'): string {
  if (action === 'navigate') return '打开页面';
  if (action === 'click') return '点击';
  if (action === 'type') return '输入';
  return '按键';
}

export function renderAgentStateDot(status: FleetWorkerStatus, unreadDone = false): HTMLElement {
  const cls =
    status === 'done' && unreadDone
      ? 'agent-state-dot dot-done-unread'
      : `agent-state-dot dot-${status}`;
  return el('span', { className: cls, title: statusLabel(status) });
}

export class FleetView {
  readonly root: HTMLElement;
  private readonly api: AgentApiClient;
  private readonly store: AppStore;
  private readonly onRunsChanged?: (runs: FleetRun[]) => void;
  private readonly onNoteExported?: (relPath: string) => void;
  private readonly onSubViewChanged?: () => void;
  private readonly onEnsureProjectWorkspace?: (
    projectPath: string,
    projectName: string
  ) => Promise<string | null>;
  private exportingNote = false;

  private workspaceId = '';
  private runs: FleetRun[] = [];
  private loadError = '';
  private telemetry: FleetTelemetrySummary | null = null;
  private bots: SynapseBotProfile[] = [];
  private discoveredAgents: DiscoveredAgentInfo[] = [];
  private discoveryLoading = false;
  private healthCheckAllBusy = false;
  private readonly healthCheckingIds = new Set<string>();
  private lastScannedAt = '';
  private radarOpen = false;
  private radarFilter: 'ready' | 'cli' | 'api' | 'detected' | 'all' = 'ready';
  private readonly radarExpandedModels = new Set<string>();
  private readonly radarSelectedModels = new Map<string, string>();
  private showUnavailableAgents = true;
  private customFormOpen = false;
  private customAgentId = '';
  private customAgentName = '';
  private customAgentDriver: 'generic-cli' | 'api-provider' = 'api-provider';
  private customAgentBinary = '';
  private customAgentArgs = '-p {prompt}';
  private customAgentBaseUrl = '';
  private customAgentApiKey = '';
  private customAgentModel = '';
  private customProbeModels: string[] = [];
  private probingCustomModels = false;
  private testingCustomApi = false;
  private customProbeNotice: { ok: boolean; text: string } | null = null;
  private savingCustomAgent = false;

  private activeRunId = '';
  private focusedWorkerId = '';
  private readonly workerPaneModes = new Map<string, 'structured' | 'fulltext' | 'terminal'>();
  private readonly workerTerminalCache = new Map<string, WorkerTerminalResponse>();
  private readonly workerTerminalDrafts = new Map<string, string>();
  private readonly workerTerminalSending = new Set<string>();
  private terminalPollTimer: number | null = null;
  private arenaDiffData: ArenaDiffResponse | null = null;
  private arenaDiffRunId = '';
  private arenaDiffLoading = false;
  private arenaSelectedWorkerId = '';
  private arenaConfirmMergeWorkerId = '';
  private arenaMergingWorkerId = '';
  private readonly arenaCommentDrafts = new Map<string, { line: string; comment: string }>();
  private readonly arenaCommentBusy = new Set<string>();
  private readonly expandedToolBatches = new Set<string>();
  private subView: FleetSubView = 'canvas';
  private splitDensity: SplitDensity = '2col';
  private canvasViewport: CanvasViewportState = { panX: 0, panY: 0, zoom: 1, densityMode: 'living' };
  private motionLabMood: AgentMood = 'working';
  private motionLabSize: 'lg' | 'xl' = 'xl';
  private motionLabAutoPlay = false;
  private motionLabTimer: number | null = null;
  private renderAllRaf: number | null = null;
  private renderAllTimer: number | null = null;
  private lastRunsSig = '';

  // Launch composer / Mission Charter state
  private launcherOpen = false;
  private launchFormMode: 'simple' | 'complex' = (() => {
    try {
      return localStorage.getItem('veloswarm.launchFormMode') === 'complex' ? 'complex' : 'simple';
    } catch {
      return 'simple';
    }
  })();
  private fleetTemplates: FleetMissionTemplate[] = [];
  private fleetTemplatesLoaded = false;
  private launchTemplateId = '';
  private launchTitle = '';
  private launchDescription = '';
  private launchObjective = '';
  private launchDeliverablesText = '';
  private launchConstraints: FleetConstraintRule[] = [];
  private launchNewConstraintType: 'allow' | 'deny' = 'deny';
  private launchNewConstraintText = '';
  private launchRefFiles: string[] = [];
  private launchRefFileInput = '';
  private launchSourceRunIds: string[] = [];
  private launchFallbackEngines: SwarmEngineMode[] = [];
  private launchTimeoutMinutes = '';
  private launchVerifierRequired = false;
  private launchRequireBlueprintConfirm = false;
  private launchMaxWakes = '12';
  private launchAdvancedOpen = false;
  private saveTemplateOpen = false;
  private saveTemplateName = '';
  private launchStrategy: FleetRunStrategy = 'coordinator';
  private launchLockSameEngine = false;
  private launchEngines: SwarmEngineMode[] = ['agy', 'claude'];
  private launchSquadEngine: SwarmEngineMode = 'agy';
  private launchSquadWorkers: FleetInitialWorkerSpec[] = DEFAULT_ROLE_SQUAD_WORKERS.map((w) => ({ ...w }));
  private launchQaLoop = true;
  private launchInheritContext = true;
  private launchBotIds: string[] = [];
  private launchWorktree = false;
  private creatingRun = false;

  // Pending Team Blueprint confirmation card drafts (keyed by runId -> draftId)
  private blueprintOverrides = new Map<
    string,
    Map<string, { engineMode?: SwarmEngineMode; equippedSkills?: string[]; removed?: boolean }>
  >();
  private blueprintSkillInputs = new Map<string, string>();
  private blueprintSubmitting = false;

  // Context menu & Agent Skills Configurator modal state
  private activeCtxMenuEl: HTMLElement | null = null;
  private renamingRunId = '';
  private renameRunDraft = '';
  private savingRunRename = false;
  private skillsModalOpen = false;
  private skillsModalRunId = '';
  private skillsModalWorkerId = '';
  private skillsModalTab: 'equipped' | 'local' | 'hub' = 'equipped';
  private skillsModalLocalItems: DiscoveredSkillItem[] = [];
  private skillsModalLocalTotal = 0;
  private skillsModalLocalOffset = 0;
  private readonly skillsModalLocalLimit = 40;
  private skillsModalLocalHasMore = false;
  private skillsModalLocalSources: Array<{ source: string; label: string; count: number }> = [];
  private skillsModalLocalCategories: Array<{ category: string; count: number }> = [];
  private skillsModalSource = 'all';
  private skillsModalCategory = 'all';
  private skillsModalQuery = '';
  private skillsModalLocalLoading = false;
  private skillsModalSearchTimer: number | null = null;
  private skillsModalHubItems: SkillsHubItem[] = [];
  private skillsModalHubLoading = false;
  private skillsModalHubQuery = '';
  private skillsModalHubConfirmSlug = '';
  private skillsModalHubInstallingSlug = '';
  private skillsModalSaving = false;

  // Cross-Agent Project History Continuation modal state
  private historyModalOpen = false;
  private historyLoading = false;
  private historyError = '';
  private historyDigestBusyId = '';
  private historyData: ExternalAgentHistoryResponse | null = null;
  private historyAgentFilter = 'all';
  private historyProjectFilter = 'all';
  private historyQuery = '';
  private historySearchTimer: number | null = null;

  // Inline role-picker state before adding an Agent from Radar into the active Canvas
  private radarJoinAgent: DiscoveredAgentInfo | null = null;
  private radarJoinModel = '';
  private radarJoinRolePreset: AgentRolePreset = 'custom';
  private radarJoinRoleKind: FleetWorkerRoleKind = 'research';
  private radarJoinRoleTitle = '';
  private radarJoinObjective = '';
  private radarJoinSubmitting = false;

  // Spawn worker modal inline state
  private spawnOpen = false;
  private spawnRole = '';
  private spawnRolePreset: AgentRolePreset = 'custom';
  private spawnScopeFolders = '';
  private spawnObjective = '';
  private spawnEngine: SwarmEngineMode = 'agy';
  private spawnBotId = '';
  private spawnDepId = '';
  private spawnWorktree = false;

  // Per-worker UI state
  private readonly workerDrafts = new Map<string, string>();
  private readonly workerInterruptMap = new Map<string, boolean>();
  private readonly handoffOpenWorkerIdSet = new Set<string>();
  private readonly handoffTargetEngine = new Map<string, SwarmEngineMode>();
  private readonly handoffInstruction = new Map<string, string>();
  private readonly peerForwardOpenSet = new Set<string>();
  private readonly peerForwardTarget = new Map<string, string>();
  private readonly peerForwardText = new Map<string, string>();
  private readonly inboxDrafts = new Map<string, string>();
  private readonly busyWorkerIds = new Set<string>();
  private synthesizing = false;
  private critiquing = false;

  // Broadcast state
  private broadcastTarget: FleetBroadcastTarget = '@all';
  private broadcastText = '';
  private broadcastInterrupt = false;

  // Live streaming DOM refs to update smoothly without full re-render flicker
  private readonly liveDeltaEls = new Map<string, HTMLElement>();
  private readonly liveThinkingEls = new Map<string, HTMLElement>();
  private readonly liveProgressEls = new Map<string, HTMLElement>();
  private readonly liveToolsEls = new Map<string, HTMLElement>();
  private readonly liveTimelineEls = new Map<string, HTMLElement>();

  // Fleet hover live-peek (stage 4): preview polling + single-stream popover
  private readonly livePeek: LivePeekManager;
  private readonly previewSnapshot = new Map<string, WorkerPreviewInfo>();
  private previewPollTimer: number | null = null;
  private previewPollRunId: string | null = null;
  private previewArtifactSig = '';
  private fleetCapabilities: FleetCapabilitiesResponse | null = null;

  // New-task advanced config (stage 5)
  private launchBrowserControl = false;
  private launchBrowserControlTouched = false;
  private launchDesktopDriver = false;
  private launchIsolationMode: 'none' | 'worktree' | 'sandbox' = 'none';
  private launchVaultAutofill = false;
  private launchBrowserProfileMode: 'auto' | 'isolated' | 'shared-cdp' | 'ego-space' | 'off' = 'auto';

  private readonly headerEl: HTMLElement;
  private readonly radarEl: HTMLElement;
  private readonly launcherEl: HTMLElement;
  private readonly spawnEl: HTMLElement;
  private readonly bodyEl: HTMLElement;
  private readonly skillsModalEl: HTMLElement;
  private readonly historyModalEl: HTMLElement;

  constructor(
    api: AgentApiClient,
    store: AppStore,
    onRunsChanged?: (runs: FleetRun[]) => void,
    onNoteExported?: (relPath: string) => void,
    onSubViewChanged?: () => void,
    onEnsureProjectWorkspace?: (projectPath: string, projectName: string) => Promise<string | null>,
    send?: (msg: ClientWsMessage) => void
  ) {
    this.api = api;
    this.store = store;
    this.onRunsChanged = onRunsChanged;
    this.onNoteExported = onNoteExported;
    this.onSubViewChanged = onSubViewChanged;
    this.onEnsureProjectWorkspace = onEnsureProjectWorkspace;
    this.livePeek = new LivePeekManager(send ?? (() => undefined), {
      inspectElement: (wsId, runId, workerId, x, y) =>
        this.api.inspectWorkerBrowserElement(wsId, runId, workerId, x, y),
      sendDesignNotes: async (wsId, runId, workerId, markdownPrompt) => {
        await this.api.sendFleetWorkerMessage(wsId, runId, workerId, { message: markdownPrompt });
      },
      notify: (kind, title, detail) => this.store.pushToast(kind, title, detail || ''),
    });

    this.headerEl = el('div', { className: 'fleet-topbar' });
    this.radarEl = el('div', { className: 'fleet-radar-modal-overlay hidden' });
    this.radarEl.addEventListener('click', (ev) => {
      if (ev.target === this.radarEl && this.radarOpen) {
        this.radarOpen = false;
        this.renderRadarDrawer();
        this.renderHeader();
      }
    });
    this.launcherEl = el('div', { className: 'fleet-charter-overlay hidden' });
    this.spawnEl = el('div', { className: 'fleet-drawer-panel hidden' });
    this.bodyEl = el('div', { className: 'fleet-body' });
    this.skillsModalEl = el('div', { className: 'fleet-skills-modal-overlay hidden' });
    this.historyModalEl = el('div', { className: 'fleet-skills-modal-overlay hidden' });

    this.root = el(
      'div',
      { className: 'fleet-shell' },
      this.headerEl,
      this.radarEl,
      this.launcherEl,
      this.spawnEl,
      this.bodyEl,
      this.skillsModalEl,
      this.historyModalEl
    );

    this.renderAll();
    void this.loadDiscoveredAgents(false);
    void this.loadFleetTemplates();
    void this.loadFleetCapabilities();

    // Pressing Escape smoothly closes floating Agent Radar modal or collapses right inspector drawer.
    window.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Escape') return;
      if (this.radarOpen) {
        const tag = (ev.target as HTMLElement | null)?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
        ev.preventDefault();
        this.radarOpen = false;
        this.renderRadarDrawer();
        this.renderHeader();
        return;
      }
      if (this.subView !== 'canvas' || !this.focusedWorkerId) return;
      if (
        this.livePeek.isTakeoverActive() ||
        this.launcherOpen ||
        this.skillsModalOpen ||
        this.historyModalOpen ||
        this.activeCtxMenuEl
      ) {
        return;
      }
      const tag = (ev.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const activeRun = this.getActiveRun();
      this.focusedWorkerId = '';
      if (activeRun && !this.patchCanvasInspectorOnly(activeRun)) {
        this.renderBody();
      }
    });
  }

  private async loadFleetTemplates(): Promise<void> {
    try {
      const res = await this.api.listFleetTemplates();
      this.fleetTemplates = res.templates || [];
      this.fleetTemplatesLoaded = true;
      if (this.launcherOpen) this.renderLauncher();
    } catch {
      // Non-fatal
    }
  }

  private applyDefaultBrowserControlFromCapabilities(): void {
    if (this.launchBrowserControlTouched) return;
    if (this.fleetCapabilities?.egoBrowser?.ready || this.fleetCapabilities?.browser?.ready) {
      this.launchBrowserControl = true;
    }
  }

  private async loadFleetCapabilities(): Promise<void> {
    try {
      const res = await this.api.getFleetCapabilities();
      this.fleetCapabilities = res.capabilities;
      this.applyDefaultBrowserControlFromCapabilities();
      if (this.launcherOpen) this.renderLauncher();
    } catch {
      this.fleetCapabilities = null;
    }
  }

  private applyMissionTemplate(tpl: FleetMissionTemplate): void {
    this.launchTemplateId = tpl.id;
    this.launchObjective = tpl.objective || '';
    this.launchDescription = tpl.description || '';
    this.launchDeliverablesText = (tpl.deliverables || []).join('\n');
    this.launchConstraints = (tpl.constraints || []).map((c) => ({ ...c }));
    this.launchVerifierRequired = Boolean(tpl.verifierRequired);
    this.launchTimeoutMinutes = tpl.timeoutMinutes ? String(tpl.timeoutMinutes) : '';
    this.launchMaxWakes = tpl.maxCoordinatorWakes ? String(tpl.maxCoordinatorWakes) : '12';
    this.launchStrategy = tpl.strategy || 'coordinator';
    if (Array.isArray(tpl.engines) && tpl.engines.length >= 2) {
      this.launchEngines = [...tpl.engines].slice(0, 4);
    }
    this.launchWorktree = this.launchStrategy === 'arena';
    if (tpl.enableBrowserControl !== undefined) {
      this.launchBrowserControl = Boolean(tpl.enableBrowserControl);
      this.launchBrowserControlTouched = true;
    } else {
      this.applyDefaultBrowserControlFromCapabilities();
    }
    this.launchIsolationMode = tpl.isolationMode || 'none';
    if (this.launchBrowserControl || this.launchIsolationMode !== 'none') {
      this.launchAdvancedOpen = true;
    }
    this.renderLauncher();
  }

  private dismissWorkerContextMenu(): void {
    if (this.activeCtxMenuEl) {
      this.activeCtxMenuEl.remove();
      this.activeCtxMenuEl = null;
    }
  }

  openWorkerContextMenu(runId: string, workerId: string, clientX: number, clientY: number): void {
    this.dismissWorkerContextMenu();
    const run = this.runs.find((r) => r.id === runId);
    const worker = run?.workers.find((w) => w.id === workerId);
    if (!run || !worker) return;

    const closeOnOutside = (ev: MouseEvent) => {
      if (this.activeCtxMenuEl && !this.activeCtxMenuEl.contains(ev.target as Node)) {
        this.dismissWorkerContextMenu();
        window.removeEventListener('mousedown', closeOnOutside);
        window.removeEventListener('keydown', closeOnEsc);
      }
    };
    const closeOnEsc = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        this.dismissWorkerContextMenu();
        window.removeEventListener('mousedown', closeOnOutside);
        window.removeEventListener('keydown', closeOnEsc);
      }
    };
    const cleanup = () => {
      this.dismissWorkerContextMenu();
      window.removeEventListener('mousedown', closeOnOutside);
      window.removeEventListener('keydown', closeOnEsc);
    };

    const menu = el(
      'div',
      { className: 'fleet-ctx-menu' },
      el('div', { className: 'fleet-ctx-menu-head', text: `${worker.title} (${worker.engineMode.toUpperCase()})` }),
      el(
        'button',
        {
          className: 'fleet-ctx-item is-primary',
          attrs: { type: 'button' },
          on: {
            click: () => {
              cleanup();
              this.openWorkerSkillsModal(run.id, worker.id);
            },
          },
        },
        svgIcon('spark', 13),
        el('span', {
          text: `配置技能 (Skills)${worker.equippedSkills?.length ? ` · 已装 ${worker.equippedSkills.length}` : ''}...`,
        })
      ),
      el(
        'button',
        {
          className: 'fleet-ctx-item',
          attrs: { type: 'button' },
          on: {
            click: () => {
              cleanup();
              this.focusWorker(run.id, worker.id);
            },
          },
        },
        svgIcon('chat', 13),
        el('span', { text: '打开详情与私聊微调' })
      ),
      worker.status === 'working'
        ? el(
            'button',
            {
              className: 'fleet-ctx-item is-danger',
              attrs: { type: 'button' },
              on: {
                click: async () => {
                  cleanup();
                  if (!this.workspaceId) return;
                  await this.api.stopFleetWorker(this.workspaceId, run.id, worker.id);
                  await this.refresh();
                },
              },
            },
            svgIcon('stop', 13),
            el('span', { text: '中止当前任务' })
          )
        : el(
            'button',
            {
              className: 'fleet-ctx-item',
              attrs: { type: 'button' },
              on: {
                click: async () => {
                  cleanup();
                  if (!this.workspaceId) return;
                  await this.api.retryFleetWorker(this.workspaceId, run.id, worker.id);
                },
              },
            },
            svgIcon('refresh', 13),
            el('span', { text: '重试此 Agent' })
          )
    );

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    menu.style.left = `${Math.max(8, Math.min(vw - 240, clientX))}px`;
    menu.style.top = `${Math.max(8, Math.min(vh - 190, clientY))}px`;
    document.body.appendChild(menu);
    this.activeCtxMenuEl = menu;
    window.setTimeout(() => {
      window.addEventListener('mousedown', closeOnOutside);
      window.addEventListener('keydown', closeOnEsc);
    }, 0);
  }

  openWorkerSkillsModal(runId: string, workerId: string): void {
    this.skillsModalRunId = runId;
    this.skillsModalWorkerId = workerId;
    this.skillsModalOpen = true;
    this.skillsModalTab = 'equipped';
    this.skillsModalSource = 'all';
    this.skillsModalCategory = 'all';
    this.skillsModalQuery = '';
    this.skillsModalLocalOffset = 0;
    this.skillsModalHubConfirmSlug = '';
    this.skillsModalHubItems = [];
    this.renderSkillsModal();
    void this.loadModalLocalSkills(false);
  }

  private async loadModalLocalSkills(forceRefresh = false): Promise<void> {
    if (!this.workspaceId) return;
    this.skillsModalLocalLoading = true;
    this.renderSkillsModal();
    try {
      const res = await this.api.listSkills(this.workspaceId, {
        q: this.skillsModalQuery.trim() || undefined,
        source: this.skillsModalSource !== 'all' ? this.skillsModalSource : undefined,
        category: this.skillsModalCategory !== 'all' ? this.skillsModalCategory : undefined,
        limit: this.skillsModalLocalLimit,
        offset: this.skillsModalLocalOffset,
        refresh: forceRefresh,
        includePrompt: false,
      });
      this.skillsModalLocalItems = res.skills || [];
      this.skillsModalLocalTotal = res.total ?? this.skillsModalLocalItems.length;
      this.skillsModalLocalHasMore = Boolean(res.hasMore);
      this.skillsModalLocalSources = res.sources || [];
      this.skillsModalLocalCategories = res.categories || [];
    } catch (err) {
      this.store.pushToast('warn', '加载本机技能库失败', (err as Error).message);
    } finally {
      this.skillsModalLocalLoading = false;
      this.renderSkillsModal();
    }
  }

  private async loadModalHubSkills(refresh = false): Promise<void> {
    if (!this.workspaceId) return;
    const run = this.runs.find((r) => r.id === this.skillsModalRunId);
    const worker = run?.workers.find((w) => w.id === this.skillsModalWorkerId);
    if (!run || !worker) return;
    this.skillsModalHubLoading = true;
    this.renderSkillsModal();
    try {
      const query =
        this.skillsModalHubQuery.trim() ||
        `${worker.role} ${worker.title} ${run.objective.slice(0, 60)}`;
      const res = await this.api.recommendSkillsHub(this.workspaceId, {
        rolePreset: worker.rolePreset,
        query,
        limit: 12,
        refresh,
      });
      this.skillsModalHubItems = res.items || [];
    } catch (err) {
      this.store.pushToast('warn', '加载 Skills Hub 推荐失败', (err as Error).message);
    } finally {
      this.skillsModalHubLoading = false;
      this.renderSkillsModal();
    }
  }

  private async handleToggleWorkerSkill(run: FleetRun, worker: FleetWorker, skillRef: string): Promise<void> {
    if (!this.workspaceId || this.skillsModalSaving) return;
    const current = [...(worker.equippedSkills || [])];
    const exists = current.some((s) => s.toLowerCase() === skillRef.toLowerCase());
    const next = exists
      ? current.filter((s) => s.toLowerCase() !== skillRef.toLowerCase())
      : [...current, skillRef];
    this.skillsModalSaving = true;
    this.renderSkillsModal();
    try {
      const res = await this.api.updateFleetWorkerSkills(this.workspaceId, run.id, worker.id, next);
      const idx = this.runs.findIndex((r) => r.id === res.run.id);
      if (idx >= 0) this.runs[idx] = res.run;
      this.store.pushToast(
        'success',
        exists ? `已卸载技能` : `已装备技能`,
        `${worker.title} 当前已装备 ${res.worker.equippedSkills?.length || 0} 项技能（下轮自动生效）`
      );
      this.renderBody();
    } catch (err) {
      this.store.pushToast('error', '更新技能失败', (err as Error).message);
    } finally {
      this.skillsModalSaving = false;
      this.renderSkillsModal();
    }
  }

  private async handleInstallAndEquipHubSkill(
    run: FleetRun,
    worker: FleetWorker,
    item: SkillsHubItem
  ): Promise<void> {
    if (!this.workspaceId || this.skillsModalHubInstallingSlug) return;
    this.skillsModalHubInstallingSlug = item.slug;
    this.renderSkillsModal();
    try {
      const installed = await this.api.installSkillFromHub(this.workspaceId, {
        itemId: item.id,
        slug: item.slug,
        name: item.name,
        repo: item.repo,
        repoUrl: item.repoUrl,
        rawSkillUrl: item.rawSkillUrl,
        description: item.description,
      });
      item.installed = true;
      const skillRef = installed.slug || item.slug;
      const current = [...(worker.equippedSkills || [])];
      if (!current.some((s) => s.toLowerCase() === skillRef.toLowerCase())) {
        const res = await this.api.updateFleetWorkerSkills(this.workspaceId, run.id, worker.id, [
          ...current,
          skillRef,
        ]);
        const idx = this.runs.findIndex((r) => r.id === res.run.id);
        if (idx >= 0) this.runs[idx] = res.run;
      }
      this.skillsModalHubConfirmSlug = '';
      this.store.pushToast(
        'success',
        `已安装并装备 /${skillRef}`,
        `已为「${worker.title}」挂载高星技能，下一轮执行立即生效`
      );
      this.renderBody();
      void this.loadModalLocalSkills(true);
    } catch (err) {
      this.store.pushToast('error', '安装高星技能失败', (err as Error).message);
    } finally {
      this.skillsModalHubInstallingSlug = '';
      this.renderSkillsModal();
    }
  }

  private renderSkillsModal(): void {
    const run = this.runs.find((r) => r.id === this.skillsModalRunId);
    const worker = run?.workers.find((w) => w.id === this.skillsModalWorkerId);
    const show = Boolean(this.skillsModalOpen && run && worker);
    this.skillsModalEl.classList.toggle('hidden', !show);
    if (!show || !run || !worker) {
      replaceContent(this.skillsModalEl);
      return;
    }

    const equipped = worker.equippedSkills || [];
    const recommended = (worker.recommendedSkills || []).filter(
      (r) => !equipped.some((e) => e.toLowerCase() === r.toLowerCase())
    );
    const isEquipped = (ref: string) =>
      equipped.some(
        (e) =>
          e.toLowerCase() === ref.toLowerCase() ||
          e.toLowerCase() === ref.replace(/^[^:]+:/, '').toLowerCase()
      );

    const tabsBar = el(
      'div',
      { className: 'fleet-skills-modal-tabs' },
      ...(
        [
          { id: 'equipped', label: `已装备 (${equipped.length})` },
          { id: 'local', label: `本机技能库 (${this.skillsModalLocalTotal || '...'})` },
          { id: 'hub', label: 'Skills Hub 高星推荐' },
        ] as Array<{ id: 'equipped' | 'local' | 'hub'; label: string }>
      ).map((t) =>
        el('button', {
          className: `glass-chip${this.skillsModalTab === t.id ? ' is-active' : ''}`,
          text: t.label,
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.skillsModalTab = t.id;
              if (t.id === 'hub' && this.skillsModalHubItems.length === 0) {
                void this.loadModalHubSkills(false);
              } else {
                this.renderSkillsModal();
              }
            },
          },
        })
      )
    );

    let tabBody: HTMLElement;
    if (this.skillsModalTab === 'equipped') {
      tabBody = el(
        'div',
        { className: 'fleet-skills-tab-body' },
        equipped.length === 0
          ? el('div', {
              className: 'empty-hint',
              text: '该 Agent 尚未装备专精技能。切换到「本机技能库」挑选 Claude / WorkBuddy / Agents 技能，或去「Skills Hub 高星推荐」按角色一键安装。',
            })
          : el(
              'div',
              { className: 'fleet-skills-list' },
              ...equipped.map((ref) =>
                el(
                  'div',
                  { className: 'fleet-skill-row is-equipped' },
                  el(
                    'div',
                    { className: 'fleet-skill-row-main' },
                    el('strong', { text: ref }),
                    el('span', { className: 'muted-xs', text: '已挂载，下轮执行/追问自动注入规范' })
                  ),
                  el('button', {
                    className: 'btn btn-ghost btn-xs',
                    text: '卸载',
                    attrs: { type: 'button', disabled: this.skillsModalSaving },
                    on: { click: () => void this.handleToggleWorkerSkill(run, worker, ref) },
                  })
                )
              )
            ),
        recommended.length > 0
          ? el(
              'div',
              { className: 'fleet-skills-rec-box' },
              el('div', { className: 'muted-xs', text: '总指挥按本岗职责推荐的本机技能（一键装备）：' }),
              el(
                'div',
                { className: 'fleet-radar-tags' },
                ...recommended.map((r) =>
                  el('button', {
                    className: 'glass-chip',
                    text: `+ 装备 ${r}`,
                    attrs: { type: 'button', disabled: this.skillsModalSaving },
                    on: { click: () => void this.handleToggleWorkerSkill(run, worker, r) },
                  })
                )
              )
            )
          : null
      );
    } else if (this.skillsModalTab === 'local') {
      const searchIn = el('input', {
        className: 'text-input input-xs',
        attrs: {
          type: 'search',
          value: this.skillsModalQuery,
          placeholder: '搜索本机 Claude / WorkBuddy / Agents / Codex / 工作区技能...',
        },
        on: {
          input: (ev) => {
            this.skillsModalQuery = (ev.target as HTMLInputElement).value;
            this.skillsModalLocalOffset = 0;
            if (this.skillsModalSearchTimer !== null) window.clearTimeout(this.skillsModalSearchTimer);
            this.skillsModalSearchTimer = window.setTimeout(() => {
              this.skillsModalSearchTimer = null;
              void this.loadModalLocalSkills(false);
            }, 220);
          },
        },
      });

      const sourcePills = el(
        'div',
        { className: 'fleet-option-row' },
        el('button', {
          className: `glass-chip${this.skillsModalSource === 'all' ? ' is-active' : ''}`,
          text: '全部来源',
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.skillsModalSource = 'all';
              this.skillsModalCategory = 'all';
              this.skillsModalLocalOffset = 0;
              void this.loadModalLocalSkills(false);
            },
          },
        }),
        ...this.skillsModalLocalSources.map((s) =>
          el('button', {
            className: `glass-chip${this.skillsModalSource === s.source ? ' is-active' : ''}`,
            text: `${s.label} (${s.count})`,
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.skillsModalSource = s.source;
                this.skillsModalCategory = 'all';
                this.skillsModalLocalOffset = 0;
                void this.loadModalLocalSkills(false);
              },
            },
          })
        )
      );

      const catSelect =
        this.skillsModalLocalCategories.length > 1
          ? el(
              'select',
              {
                className: 'select-input input-xs',
                on: {
                  change: (ev) => {
                    this.skillsModalCategory = (ev.target as HTMLSelectElement).value;
                    this.skillsModalLocalOffset = 0;
                    void this.loadModalLocalSkills(false);
                  },
                },
              },
              el('option', {
                text: `全部分类 (${this.skillsModalLocalCategories.length})`,
                attrs: { value: 'all', selected: this.skillsModalCategory === 'all' },
              }),
              ...this.skillsModalLocalCategories.map((c) =>
                el('option', {
                  text: `${c.category} (${c.count})`,
                  attrs: { value: c.category, selected: this.skillsModalCategory === c.category },
                })
              )
            )
          : null;

      tabBody = el(
        'div',
        { className: 'fleet-skills-tab-body' },
        el(
          'div',
          { className: 'inline-row' },
          searchIn,
          catSelect,
          el('button', {
            className: 'btn btn-ghost btn-xs',
            text: '刷新索引',
            attrs: { type: 'button' },
            on: { click: () => void this.loadModalLocalSkills(true) },
          })
        ),
        sourcePills,
        this.skillsModalLocalLoading
          ? el('div', { className: 'empty-hint', text: '正在检索本机技能索引...' })
          : this.skillsModalLocalItems.length === 0
          ? el('div', { className: 'empty-hint', text: '没有匹配的本机技能，换个关键词或去 Skills Hub 推荐看看。' })
          : el(
              'div',
              { className: 'fleet-skills-list' },
              ...this.skillsModalLocalItems.map((s) => {
                const eq = isEquipped(s.id) || isEquipped(s.name);
                return el(
                  'div',
                  { className: `fleet-skill-row${eq ? ' is-equipped' : ''}` },
                  el(
                    'div',
                    { className: 'fleet-skill-row-main' },
                    el(
                      'div',
                      { className: 'inline-row' },
                      el('strong', { text: s.name }),
                      el('span', { className: 'pill pill-subtle', text: s.sourceLabel || s.source }),
                      s.category ? el('span', { className: 'pill pill-subtle', text: s.category }) : null
                    ),
                    el('div', { className: 'muted-xs', text: s.description })
                  ),
                  el('button', {
                    className: `btn ${eq ? 'btn-secondary' : 'btn-primary'} btn-xs`,
                    text: eq ? '已装备' : '装备',
                    attrs: { type: 'button', disabled: this.skillsModalSaving },
                    on: { click: () => void this.handleToggleWorkerSkill(run, worker, s.id) },
                  })
                );
              })
            ),
        this.skillsModalLocalTotal > this.skillsModalLocalLimit
          ? el(
              'div',
              { className: 'skills-pager-bar' },
              el('span', {
                className: 'muted-xs',
                text: `第 ${this.skillsModalLocalOffset + 1}-${Math.min(
                  this.skillsModalLocalTotal,
                  this.skillsModalLocalOffset + this.skillsModalLocalLimit
                )} / 共 ${this.skillsModalLocalTotal} 项`,
              }),
              el(
                'div',
                { className: 'inline-row' },
                el('button', {
                  className: 'btn btn-ghost btn-xs',
                  text: '上一页',
                  attrs: { type: 'button', disabled: this.skillsModalLocalOffset <= 0 },
                  on: {
                    click: () => {
                      this.skillsModalLocalOffset = Math.max(
                        0,
                        this.skillsModalLocalOffset - this.skillsModalLocalLimit
                      );
                      void this.loadModalLocalSkills(false);
                    },
                  },
                }),
                el('button', {
                  className: 'btn btn-ghost btn-xs',
                  text: '下一页',
                  attrs: { type: 'button', disabled: !this.skillsModalLocalHasMore },
                  on: {
                    click: () => {
                      this.skillsModalLocalOffset += this.skillsModalLocalLimit;
                      void this.loadModalLocalSkills(false);
                    },
                  },
                })
              )
            )
          : null
      );
    } else {
      const hubSearchIn = el('input', {
        className: 'text-input input-xs',
        attrs: {
          type: 'search',
          value: this.skillsModalHubQuery,
          placeholder: `按「${worker.title}」职责检索 GitHub / skills.sh 高星技能...`,
        },
        on: {
          input: (ev) => {
            this.skillsModalHubQuery = (ev.target as HTMLInputElement).value;
          },
          keydown: (ev) => {
            if (ev.key === 'Enter') {
              ev.preventDefault();
              void this.loadModalHubSkills(true);
            }
          },
        },
      });
      tabBody = el(
        'div',
        { className: 'fleet-skills-tab-body' },
        el(
          'div',
          { className: 'inline-row' },
          hubSearchIn,
          el('button', {
            className: 'btn btn-secondary btn-xs',
            text: '重新匹配高星',
            attrs: { type: 'button', disabled: this.skillsModalHubLoading },
            on: { click: () => void this.loadModalHubSkills(true) },
          })
        ),
        this.skillsModalHubLoading
          ? el('div', { className: 'empty-hint', text: '正在根据该 Agent 角色特性与工作目标匹配高星技能仓库...' })
          : this.skillsModalHubItems.length === 0
          ? el('div', { className: 'empty-hint', text: '暂无匹配推荐，输入关键词再搜索一次。' })
          : el(
              'div',
              { className: 'fleet-skills-list' },
              ...this.skillsModalHubItems.map((item) => {
                const confirming = this.skillsModalHubConfirmSlug === item.slug;
                const installing = this.skillsModalHubInstallingSlug === item.slug;
                const starsText =
                  item.stars >= 1000 ? `${(item.stars / 1000).toFixed(1)}k` : String(item.stars || 'NEW');
                return el(
                  'div',
                  { className: 'fleet-skill-row is-hub' },
                  el(
                    'div',
                    { className: 'fleet-skill-row-main' },
                    el(
                      'div',
                      { className: 'inline-row' },
                      el('strong', { text: item.name }),
                      el('span', { className: 'pill skills-star-pill', text: `Star ${starsText}` }),
                      el('span', { className: 'muted-xs', text: item.repo })
                    ),
                    el('div', { className: 'muted-xs', text: item.description }),
                    item.matchReason
                      ? el('div', { className: 'fleet-skill-reason', text: item.matchReason })
                      : null
                  ),
                  el(
                    'div',
                    { className: 'inline-row' },
                    el('button', {
                      className: 'btn btn-ghost btn-xs',
                      text: '查看原仓库',
                      title: item.repoUrl,
                      attrs: { type: 'button' },
                      on: { click: () => nativeOpenExternal(item.hubUrl || item.repoUrl) },
                    }),
                    confirming
                      ? el('button', {
                          className: 'btn btn-primary btn-xs',
                          text: installing ? '安装装备中...' : '确认安装并装备',
                          attrs: { type: 'button', disabled: Boolean(this.skillsModalHubInstallingSlug) },
                          on: { click: () => void this.handleInstallAndEquipHubSkill(run, worker, item) },
                        })
                      : el('button', {
                          className: 'btn btn-secondary btn-xs',
                          text: item.installed ? '装备已装技能' : '安装并装备',
                          attrs: { type: 'button', disabled: Boolean(this.skillsModalHubInstallingSlug) },
                          on: {
                            click: () => {
                              if (item.installed) {
                                void this.handleToggleWorkerSkill(run, worker, item.slug);
                              } else {
                                this.skillsModalHubConfirmSlug = item.slug;
                                this.renderSkillsModal();
                              }
                            },
                          },
                        })
                  )
                );
              })
            )
      );
    }

    const modalCard = el(
      'div',
      {
        className: 'fleet-skills-modal',
        on: { click: (ev) => ev.stopPropagation() },
      },
      el(
        'div',
        { className: 'fleet-skills-modal-head' },
        el(
          'div',
          {},
          el('strong', { text: `配置技能 (Skills) · ${worker.title}` }),
          el('div', {
            className: 'muted-xs',
            text: `角色：${worker.role}${worker.roleKind ? ` (${worker.roleKind})` : ''} · 仅装备到本 Agent 的技能才会注入上下文`,
          })
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-xs',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.skillsModalOpen = false;
                this.renderSkillsModal();
              },
            },
          },
          svgIcon('close', 13)
        )
      ),
      tabsBar,
      tabBody
    );

    this.skillsModalEl.onclick = () => {
      this.skillsModalOpen = false;
      this.renderSkillsModal();
    };
    replaceContent(this.skillsModalEl, modalCard);
  }

  private openHistoryModal(refresh = false): void {
    this.historyModalOpen = true;
    this.radarOpen = false;
    this.spawnOpen = false;
    this.renderHistoryModal();
    if (!this.historyData || refresh) {
      void this.loadExternalAgentHistory(refresh);
    }
  }

  private async loadExternalAgentHistory(refresh = false): Promise<void> {
    this.historyLoading = true;
    this.historyError = '';
    this.renderHistoryModal();
    try {
      const data = await this.api.listExternalAgentHistory({
        agent: this.historyAgentFilter,
        project: this.historyProjectFilter,
        q: this.historyQuery,
        limit: 100,
        refresh,
      });
      this.historyData = data;
    } catch (err) {
      this.historyError = err instanceof Error ? err.message : String(err);
    } finally {
      this.historyLoading = false;
      this.renderHistoryModal();
    }
  }

  private async handleContinueFromHistory(item: ExternalAgentSessionItem): Promise<void> {
    if (this.historyDigestBusyId) return;
    this.historyDigestBusyId = item.id;
    this.renderHistoryModal();
    try {
      const digest = await this.api.getExternalAgentSessionDigest(item.id);
      if (item.projectPath && item.projectExists && this.onEnsureProjectWorkspace) {
        const wsId = await this.onEnsureProjectWorkspace(item.projectPath, item.projectName);
        if (wsId) {
          this.workspaceId = wsId;
        }
      }
      this.historyModalOpen = false;
      this.renderHistoryModal();

      this.launchTemplateId = '';
      this.launchTitle = digest.suggestedTitle;
      this.launchObjective = digest.suggestedObjective;
      this.launchDescription = digest.handoffSummary;
      this.launchRefFiles = item.projectPath ? [item.projectPath] : [];
      this.launchStrategy = 'coordinator';
      this.launcherOpen = true;
      this.radarOpen = false;
      this.spawnOpen = false;
      this.renderAll();
      this.store.pushToast(
        'success',
        '已导入历史上下文到任务令',
        `已定位项目「${item.projectName}」，可直接微调红线与引擎后一键发起多 Agent 协同`
      );
    } catch (err) {
      this.store.pushToast(
        'error',
        '提取历史会话失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.historyDigestBusyId = '';
      if (this.historyModalOpen) this.renderHistoryModal();
    }
  }

  private async handleContinueFromProject(project: ExternalAgentProjectGroup): Promise<void> {
    if (project.projectPath && project.projectExists && this.onEnsureProjectWorkspace) {
      const wsId = await this.onEnsureProjectWorkspace(project.projectPath, project.projectName);
      if (wsId) {
        this.workspaceId = wsId;
      }
    }
    this.historyModalOpen = false;
    this.renderHistoryModal();

    const matchedSessions = (this.historyData?.sessions || [])
      .filter((s) => s.projectPath === project.projectPath)
      .slice(0, 4);
    const summaryLines = [
      `【跨 Agent 项目目录交接】`,
      `- 项目目录：${project.projectPath}`,
      `- 历史活跃 Agent：${project.agentIds.map((id) => id.toUpperCase()).join(' / ')}（共 ${project.sessionCount} 条历史记录）`,
      matchedSessions.length > 0
        ? `- 最近历史记录概览：\n${matchedSessions
            .map((s) => `  · [${s.agentName}] ${s.title}${s.lastUserPrompt ? ` — ${s.lastUserPrompt}` : ''}`)
            .join('\n')}`
        : '',
    ].filter(Boolean);

    this.launchTemplateId = '';
    this.launchTitle = `续跑 · ${project.projectName}`;
    this.launchObjective = `接续「${project.projectName}」项目的历史进度，盘点当前代码/文档现状并由多 Agent 协同推进下一阶段交付`;
    this.launchDescription = summaryLines.join('\n');
    this.launchRefFiles = [project.projectPath];
    this.launchStrategy = 'coordinator';
    this.launcherOpen = true;
    this.radarOpen = false;
    this.spawnOpen = false;
    this.renderAll();
    this.store.pushToast(
      'success',
      '已载入项目历史上下文',
      `已切换至「${project.projectName}」，可直接下发多 Agent 续跑任务`
    );
  }

  private renderHistoryModal(): void {
    const show = this.historyModalOpen;
    this.historyModalEl.classList.toggle('hidden', !show);
    if (!show) {
      replaceContent(this.historyModalEl);
      return;
    }

    const data = this.historyData;
    const totalAll = data ? data.agents.reduce((sum, a) => sum + a.count, 0) : 0;
    const agentPills: Array<{ id: string; label: string; count: number }> = [
      { id: 'all', label: '全部 Agent', count: totalAll },
      ...(data?.agents || []).map((a) => ({ id: a.agentId, label: a.agentName, count: a.count })),
    ];

    const searchInput = el('input', {
      className: 'text-input input-xs fleet-history-search',
      attrs: {
        type: 'text',
        placeholder: '按项目名称、目录路径或会话内容搜索...',
      },
    });
    searchInput.value = this.historyQuery;
    searchInput.addEventListener('input', () => {
      this.historyQuery = searchInput.value;
      if (this.historySearchTimer !== null) {
        window.clearTimeout(this.historySearchTimer);
      }
      this.historySearchTimer = window.setTimeout(() => {
        this.historySearchTimer = null;
        void this.loadExternalAgentHistory(false);
      }, 220);
    });

    const selectedProjectObj =
      this.historyProjectFilter !== 'all'
        ? (data?.projects || []).find((p) => p.projectPath === this.historyProjectFilter) || null
        : null;

    const projectRows: HTMLElement[] = [
      el(
        'button',
        {
          className: `fleet-history-project-item${this.historyProjectFilter === 'all' ? ' is-active' : ''}`,
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.historyProjectFilter = 'all';
              void this.loadExternalAgentHistory(false);
            },
          },
        },
        el(
          'div',
          { className: 'fleet-history-project-top' },
          el('strong', { text: '全部项目目录' }),
          el('span', { className: 'pill', text: String(data?.projects.length || 0) })
        ),
        el('div', {
          className: 'fleet-history-project-path',
          text: '展示本机全部 Agent 的最近项目会话',
        })
      ),
      ...(data?.projects || []).map((proj) =>
        el(
          'button',
          {
            className: `fleet-history-project-item${
              this.historyProjectFilter === proj.projectPath ? ' is-active' : ''
            }`,
            attrs: { type: 'button' },
            title: proj.projectPath,
            on: {
              click: () => {
                this.historyProjectFilter = proj.projectPath;
                void this.loadExternalAgentHistory(false);
              },
            },
          },
          el(
            'div',
            { className: 'fleet-history-project-top' },
            el('strong', { text: proj.projectName }),
            el(
              'div',
              { className: 'inline-row' },
              proj.registeredWorkspaceId
                ? el('span', { className: 'pill pill-ok', text: '已挂载' })
                : null,
              el('span', { className: 'pill', text: `${proj.sessionCount}` })
            )
          ),
          el('div', { className: 'fleet-history-project-path', text: proj.projectPath }),
          el(
            'div',
            { className: 'fleet-history-project-agents' },
            ...proj.agentIds.map((aid) =>
              el('span', { className: `fleet-history-agent-tag agent-${aid}`, text: aid.toUpperCase() })
            ),
            el('span', {
              className: 'muted-xs',
              text: formatRelativeTime(proj.latestUpdatedAt),
            })
          )
        )
      ),
    ];

    const sessionCards: HTMLElement[] = this.historyLoading && !data
      ? [el('div', { className: 'empty-hint', text: '正在扫描本机 Antigravity / Claude Code / Codex / WorkBuddy 项目历史...' })]
      : this.historyError
      ? [el('div', { className: 'empty-hint', text: `读取项目历史失败：${this.historyError}` })]
      : (data?.sessions || []).length === 0
      ? [el('div', { className: 'empty-hint', text: '当前筛选条件下暂无匹配的历史会话记录。' })]
      : (data?.sessions || []).map((sess) => {
          const isBusy = this.historyDigestBusyId === sess.id;
          return el(
            'div',
            { className: 'fleet-history-session-card' },
            el(
              'div',
              { className: 'fleet-history-session-head' },
              el(
                'div',
                { className: 'fleet-history-session-ident' },
                renderAgentMoodAvatar({
                  engineMode: sess.agentId,
                  status: 'done',
                  mood: 'idle',
                  size: 'sm',
                  discovered: this.discoveredAgents,
                }),
                el(
                  'div',
                  { className: 'fleet-history-session-meta' },
                  el('strong', { className: 'fleet-history-session-title', text: sess.title }),
                  el(
                    'div',
                    { className: 'inline-row' },
                    el('span', {
                      className: `fleet-history-agent-tag agent-${sess.agentId}`,
                      text: sess.agentName,
                    }),
                    el('span', { className: 'pill', text: sess.projectName }),
                    el('span', { className: 'muted-xs', text: formatRelativeTime(sess.updatedAt) }),
                    sess.messageCount
                      ? el('span', { className: 'muted-xs', text: `${sess.messageCount} 条消息` })
                      : null
                  )
                )
              ),
              el(
                'button',
                {
                  className: 'btn btn-primary btn-xs',
                  attrs: { type: 'button', disabled: Boolean(this.historyDigestBusyId) },
                  on: { click: () => void this.handleContinueFromHistory(sess) },
                },
                svgIcon('play', 12),
                el('span', { text: isBusy ? '正在提取交接...' : '组建多 Agent 继续任务' })
              )
            ),
            sess.projectPath
              ? el('div', { className: 'fleet-history-session-path', text: sess.projectPath })
              : null,
            sess.lastUserPrompt
              ? el('div', {
                  className: 'fleet-history-session-snippet',
                  text: `最近指令：${sess.lastUserPrompt}`,
                })
              : null,
            sess.lastAssistantSummary
              ? el('div', {
                  className: 'fleet-history-session-reply',
                  text: `最近进展：${sess.lastAssistantSummary}`,
                })
              : null
          );
        });

    const modalCard = el(
      'div',
      {
        className: 'fleet-skills-modal fleet-history-modal',
        on: { click: (ev) => ev.stopPropagation() },
      },
      el(
        'div',
        { className: 'fleet-skills-modal-head' },
        el(
          'div',
          { className: 'fleet-skills-modal-title-group' },
          el('strong', { text: '跨 Agent 项目历史 · 组建多 Agent 续跑' }),
          el('span', {
            className: 'muted-xs',
            text: '自动聚合本机 Antigravity / Claude Code / Codex / WorkBuddy 项目与会话记录（密钥自动脱敏），一键挂载目录并注入交接摘要',
          })
        ),
        el(
          'div',
          { className: 'inline-row' },
          el(
            'button',
            {
              className: 'btn btn-secondary btn-xs',
              attrs: { type: 'button', disabled: this.historyLoading },
              on: { click: () => void this.loadExternalAgentHistory(true) },
            },
            svgIcon('refresh', 12),
            el('span', { text: this.historyLoading ? '扫描中...' : '重新扫描' })
          ),
          el(
            'button',
            {
              className: 'btn btn-ghost btn-xs',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.historyModalOpen = false;
                  this.renderHistoryModal();
                },
              },
            },
            svgIcon('close', 13)
          )
        )
      ),
      el(
        'div',
        { className: 'fleet-history-toolbar' },
        el(
          'div',
          { className: 'inline-row fleet-history-agent-pills' },
          ...agentPills.map((p) =>
            el('button', {
              className: `glass-chip${this.historyAgentFilter === p.id ? ' is-active' : ''}`,
              text: `${p.label} (${p.count})`,
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.historyAgentFilter = p.id;
                  this.historyProjectFilter = 'all';
                  void this.loadExternalAgentHistory(false);
                },
              },
            })
          )
        ),
        searchInput
      ),
      el(
        'div',
        { className: 'fleet-history-split' },
        el(
          'div',
          { className: 'fleet-history-projects' },
          el('div', { className: 'fleet-history-col-head', text: `项目目录 (${data?.projects.length || 0})` }),
          el('div', { className: 'fleet-history-projects-list' }, ...projectRows)
        ),
        el(
          'div',
          { className: 'fleet-history-sessions' },
          el(
            'div',
            { className: 'fleet-history-col-head fleet-history-col-head-row' },
            el('span', {
              text: selectedProjectObj
                ? `项目「${selectedProjectObj.projectName}」历史会话 (${data?.sessions.length || 0})`
                : `全部历史会话 (${data?.sessions.length || 0})`,
            }),
            selectedProjectObj
              ? el(
                  'button',
                  {
                    className: 'btn btn-secondary btn-xs',
                    attrs: { type: 'button' },
                    on: { click: () => void this.handleContinueFromProject(selectedProjectObj) },
                  },
                  svgIcon('spark', 12),
                  el('span', { text: '直接对此项目组建多 Agent 续跑' })
                )
              : null
          ),
          el('div', { className: 'fleet-history-sessions-list' }, ...sessionCards)
        )
      )
    );

    this.historyModalEl.onclick = () => {
      this.historyModalOpen = false;
      this.renderHistoryModal();
    };
    replaceContent(this.historyModalEl, modalCard);
  }

  getRuns(): FleetRun[] {
    return this.runs;
  }

  getDiscoveredAgents(): DiscoveredAgentInfo[] {
    return this.discoveredAgents;
  }

  private getSelectableEngines(): Array<{
    id: SwarmEngineMode;
    label: string;
    short: string;
    runnable: boolean;
    tier: string;
  }> {
    if (this.discoveredAgents.length === 0) {
      return ENGINE_OPTIONS.map((e) => ({ ...e, runnable: true, tier: 'cli-ready' }));
    }
    const list: Array<{
      id: SwarmEngineMode;
      label: string;
      short: string;
      runnable: boolean;
      tier: string;
    }> = [];
    for (const a of this.discoveredAgents) {
      list.push({
        id: a.id,
        label: a.name,
        short: a.id.toUpperCase(),
        runnable: a.runnable,
        tier: a.tier,
      });
    }
    return list.length > 0
      ? list
      : ENGINE_OPTIONS.map((e) => ({ ...e, runnable: true, tier: 'cli-ready' }));
  }

  async loadDiscoveredAgents(refresh = false): Promise<void> {
    if (this.discoveryLoading) return;
    this.discoveryLoading = true;
    this.renderHeader();
    if (this.radarOpen) this.renderRadarDrawer();
    try {
      const res = await this.api.listDiscoveredAgents(this.workspaceId || undefined, refresh);
      this.discoveredAgents = res.agents || [];
      this.lastScannedAt = res.scannedAt || new Date().toISOString();
      const teleReady = this.discoveredAgents.find((a) => a.id === 'teleagent' && a.runnable);
      if (teleReady && this.launchSquadEngine === 'agy' && this.runs.length <= 1) {
        this.launchSquadEngine = 'teleagent';
        const claudeReady = this.discoveredAgents.find((a) => a.id === 'claude' && a.runnable);
        if (this.launchFallbackEngines.length === 0 && claudeReady) {
          this.launchFallbackEngines = ['claude'];
        }
      }
      if (refresh) {
        const cliCount = this.discoveredAgents.filter((a) => a.tier === 'cli-ready').length;
        const apiCount = this.discoveredAgents.filter((a) => a.tier === 'api-ready').length;
        const detectedCount = this.discoveredAgents.filter((a) => a.tier === 'detected-only').length;
        this.store.pushToast(
          'success',
          '本机 Agent 扫描完成',
          `本机 CLI ${cliCount} 个 · API 桥接 ${apiCount} 个 · 桌面端/待接入 ${detectedCount} 个`
        );
      }
    } catch (err) {
      if (refresh) {
        this.store.pushToast(
          'error',
          '重新扫描本机 Agent 失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    } finally {
      this.discoveryLoading = false;
      this.renderHeader();
      this.renderRadarDrawer();
      if (this.launcherOpen || this.runs.length === 0) this.renderLauncher();
      if (this.spawnOpen) this.renderSpawnForm();
      if (this.subView === 'canvas') this.renderBody();
    }
  }

  private async handleRunHealthCheck(agentId?: string): Promise<void> {
    if (agentId) {
      if (this.healthCheckingIds.has(agentId) || this.healthCheckAllBusy) return;
      this.healthCheckingIds.add(agentId);
    } else {
      if (this.healthCheckAllBusy) return;
      this.healthCheckAllBusy = true;
    }
    this.renderRadarDrawer();
    try {
      const selectedModel = agentId ? this.radarSelectedModels.get(agentId) : undefined;
      const res = await this.api.checkAgentHealth({
        agentId: agentId || undefined,
        model: selectedModel || undefined,
        workspaceId: this.workspaceId || undefined,
      });
      if (res.discovery?.agents) {
        this.discoveredAgents = res.discovery.agents;
        this.lastScannedAt = res.discovery.scannedAt || this.lastScannedAt;
      }
      if (agentId) {
        const info = res.results?.[agentId];
        const label = this.discoveredAgents.find((a) => a.id === agentId)?.name || agentId;
        if (info?.status === 'verified') {
          this.store.pushToast(
            'success',
            `${label} 实测可用`,
            info.latencyMs ? `响应耗时 ${(info.latencyMs / 1000).toFixed(1)}s` : info.summary
          );
        } else {
          this.store.pushToast(
            'warn',
            `${label} 暂不可用`,
            info?.summary || '请检查登录态或网络代理'
          );
        }
      } else {
        const vals = Object.values(res.results || {});
        const okCount = vals.filter((v) => v.status === 'verified').length;
        const warnCount = vals.filter(
          (v) => v.status === 'needs-auth' || v.status === 'unreachable'
        ).length;
        this.store.pushToast(
          okCount > 0 ? 'success' : 'warn',
          '全部 Agent 体检完成',
          `实测可用 ${okCount} 个 · 需登录/修复 ${warnCount} 个`
        );
      }
    } catch (err) {
      this.store.pushToast(
        'error',
        agentId ? '单点测通失败' : '全量 Agent 体检失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      if (agentId) this.healthCheckingIds.delete(agentId);
      else this.healthCheckAllBusy = false;
      this.renderHeader();
      this.renderRadarDrawer();
    }
  }

  private async handleProbeCustomModels(): Promise<void> {
    if (this.probingCustomModels) return;
    if (!this.customAgentBaseUrl.trim() && !this.customAgentId) {
      this.store.pushToast('warn', '缺少 API Base URL', '请先填写 API Base URL（例如 https://api-maas.teleai.com.cn/v1）。');
      return;
    }
    this.probingCustomModels = true;
    this.customProbeNotice = null;
    this.renderRadarDrawer();
    try {
      const res = await this.api.probeCustomAgentApi({
        agentId: this.customAgentId || undefined,
        apiBaseUrl: this.customAgentBaseUrl.trim(),
        apiKey: this.customAgentApiKey.trim(),
        mode: 'models',
      });
      if (res.ok && Array.isArray(res.models) && res.models.length > 0) {
        this.customProbeModels = res.models;
        if (!this.customAgentModel.trim()) {
          this.customAgentModel = res.models[0];
        }
        this.customProbeNotice = {
          ok: true,
          text: `已获取 ${res.models.length} 个可用模型（${res.latencyMs || 0}ms），点击下方模型名即可快速填入`,
        };
      } else {
        this.customProbeModels = [];
        this.customProbeNotice = {
          ok: false,
          text: res.error || '端点未返回可用模型列表（可手动填写模型名并点「测试连接」）',
        };
      }
    } catch (err) {
      this.customProbeNotice = {
        ok: false,
        text: err instanceof Error ? err.message : '获取可用模型失败',
      };
    } finally {
      this.probingCustomModels = false;
      this.renderRadarDrawer();
    }
  }

  private async handleTestCustomApi(): Promise<void> {
    if (this.testingCustomApi) return;
    if (!this.customAgentBaseUrl.trim() && !this.customAgentId) {
      this.store.pushToast('warn', '缺少 API Base URL', '请先填写 API Base URL 与 API Key。');
      return;
    }
    this.testingCustomApi = true;
    this.customProbeNotice = null;
    this.renderRadarDrawer();
    try {
      const res = await this.api.probeCustomAgentApi({
        agentId: this.customAgentId || undefined,
        apiBaseUrl: this.customAgentBaseUrl.trim(),
        apiKey: this.customAgentApiKey.trim(),
        model: this.customAgentModel.trim() || undefined,
        mode: 'test',
      });
      if (Array.isArray(res.models) && res.models.length > 0) {
        this.customProbeModels = res.models;
      }
      if (res.model && !this.customAgentModel.trim()) {
        this.customAgentModel = res.model;
      }
      if (res.ok) {
        this.customProbeNotice = {
          ok: true,
          text: `连接测试通过 · 模型 ${res.model || this.customAgentModel} · 延迟 ${res.latencyMs || 0}ms`,
        };
        this.store.pushToast('success', 'API 连接测试通过', `${res.model || ''} (${res.latencyMs || 0}ms)`);
      } else {
        this.customProbeNotice = {
          ok: false,
          text: `连接失败：${res.error || '请检查 Base URL、Key 与模型名'}`,
        };
      }
    } catch (err) {
      this.customProbeNotice = {
        ok: false,
        text: `连接失败：${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      this.testingCustomApi = false;
      this.renderRadarDrawer();
    }
  }

  private async handleClearCustomOverrides(keepIds: string[]): Promise<void> {
    if (this.discoveryLoading) return;
    this.discoveryLoading = true;
    this.renderRadarDrawer();
    try {
      const res = await this.api.clearCustomAgents(keepIds);
      this.discoveredAgents = res.discovery?.agents || [];
      this.lastScannedAt = res.discovery?.scannedAt || new Date().toISOString();
      const cliCount = this.discoveredAgents.filter((a) => a.tier === 'cli-ready').length;
      const apiCount = this.discoveredAgents.filter((a) => a.tier === 'api-ready').length;
      this.store.pushToast(
        'success',
        '已清理自定义 API 覆盖',
        `移除 ${res.removedCount} 项覆盖；当前本机 CLI ${cliCount} 个 · API 通道 ${apiCount} 个`
      );
    } catch (err) {
      this.store.pushToast('error', '清理失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.discoveryLoading = false;
      this.renderHeader();
      this.renderRadarDrawer();
    }
  }

  openNewRunLauncher(): void {
    this.launcherOpen = true;
    this.spawnOpen = false;
    this.applyDefaultBrowserControlFromCapabilities();
    this.renderAll();
  }

  async focusRun(runId: string, workerId?: string): Promise<void> {
    this.activeRunId = runId;
    this.focusedWorkerId = workerId || '';
    this.subView = 'canvas';
    this.canvasViewport.autoFittedRunId = undefined;
    this.lastRunsSig = '';
    this.renderAll();
    await this.refresh();
  }

  getFocusedWorkerId(): string {
    return this.focusedWorkerId;
  }

  async reloadBots(): Promise<void> {
    await this.loadBots();
  }

  launchFromContext(opts: {
    title?: string;
    objective: string;
    strategy?: FleetRunStrategy;
    botIds?: string[];
    engines?: SwarmEngineMode[];
    autoCreate?: boolean;
  }): void {
    this.subView = 'canvas';
    this.launchTitle = opts.title || '';
    this.launchObjective = opts.objective;
    if (opts.strategy) this.launchStrategy = opts.strategy;
    if (opts.botIds) this.launchBotIds = [...opts.botIds];
    if (opts.engines && opts.engines.length > 0) this.launchEngines = [...opts.engines];
    this.launcherOpen = !opts.autoCreate;
    this.spawnOpen = false;
    this.radarOpen = false;
    this.renderAll();
    void this.loadBots();
    if (opts.autoCreate) {
      void this.handleCreateRun();
    } else if (opts.title) {
      this.store.pushToast(
        'info',
        `已载入「${opts.title}」到画布发起栏`,
        '确认下方目标后点击「开始执行」或按 Cmd+Enter 即可启动'
      );
    }
  }

  private async handleSaveRunAsWorkflow(run: FleetRun): Promise<void> {
    if (!this.workspaceId) return;
    try {
      const workers = run.workers
        .filter((w) => !w.isCoordinator)
        .map((w) => ({
          role: w.role,
          title: w.title,
          objective: w.objective,
          engineMode: w.engineMode,
          botId: w.botId,
        }));
      await this.api.saveCustomWorkflow({
        workspaceId: this.workspaceId,
        name: run.title || '多 Agent 协同工作流',
        description: `由自由画布保存的 ${run.workers.length}-Agent 协同编排工作流`,
        prompt: run.objective,
        intervalMinutes: 0,
        scheduleEnabled: false,
        fleetConfig: {
          strategy: run.strategy,
          canvasLayout: run.canvasLayout || 'constellation',
          worktreeIsolation: run.worktreeIsolated,
          workers: workers.length > 0 ? workers : undefined,
        },
      });
      this.store.pushToast(
        'success',
        '已保存为自动化工作流',
        `「${run.title}」已存入自动化工作流，可随时一键复用或开启定时调度`
      );
    } catch (err) {
      this.store.pushToast('error', '保存工作流失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async handleExportRunToNote(run: FleetRun): Promise<void> {
    if (!this.workspaceId || this.exportingNote) return;
    this.exportingNote = true;
    this.renderHeader();
    try {
      const dateStr = new Date().toISOString().slice(0, 10);
      const safeSlug = (run.title || run.id)
        .replace(/[\\/:*?"<>|#^\[\]]+/g, '-')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 48) || run.id;
      const relPath = `VeloSwarm/Fleet/${dateStr}-${safeSlug}.md`;
      const lines: string[] = [
        `---`,
        `title: "${(run.title || '多 Agent 协同沉淀').replace(/"/g, '\\"')}"`,
        `created: ${new Date().toISOString()}`,
        `fleetRunId: ${run.id}`,
        `strategy: ${run.strategy}`,
        `workers: ${run.workers.length}`,
        `tags: [fleet, multi-agent, veloswarm]`,
        `---`,
        ``,
        `# ${run.title || '多 Agent 协同任务总结'}`,
        ``,
        `#fleet #multi-agent #veloswarm`,
        ``,
        `> **协同目标**：${run.objective}`,
        `> **参与规模**：${run.workers.length} 个 Agent（策略：${run.strategy}）`,
        ``,
      ];

      if (run.coordinatorSummary) {
        lines.push(`## 全局汇总报告`, ``, run.coordinatorSummary.trim(), ``);
      }

      lines.push(`## 各 Agent 成果明细`, ``);
      for (const w of run.workers) {
        const latestOutput =
          [...(w.messages || [])].reverse().find((m) => m.role === 'assistant')?.text?.trim() ||
          w.lastDelta?.trim() ||
          w.progress ||
          '（暂无文本输出）';
        lines.push(
          `### ${w.title} (\`${w.engineMode}\` · ${statusLabel(w.status)})`,
          ``,
          `- **职责**：${w.role}`,
          w.objective ? `- **子目标**：${w.objective}` : '',
          ``,
          latestOutput,
          ``
        );
      }

      await this.api.writeNoteFile(
        this.workspaceId,
        relPath,
        lines.filter((x) => x !== undefined).join('\n'),
        `多 Agent 协同成果沉淀：${run.title}`
      );
      this.store.pushToast(
        'success',
        '已沉淀为知识库笔记',
        `${relPath} 已写入工作区并自动纳入球形知识图谱`
      );
      this.onNoteExported?.(relPath);
    } catch (err) {
      this.store.pushToast('error', '沉淀笔记失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.exportingNote = false;
      this.renderHeader();
    }
  }

  private async handlePromoteWorkerToBot(w: FleetWorker): Promise<void> {
    if (!this.workspaceId) return;
    const now = new Date().toISOString();
    try {
      const bot: SynapseBotProfile = {
        id: `bot_${Date.now().toString(36)}`,
        name: w.title || w.role,
        icon: 'bot',
        description: `从多 Agent 画布沉淀的专职助手（原引擎: ${w.engineMode}）`,
        systemPrompt: `你是一位专职 AI 助手「${w.title}」，专注领域与工作准则：\n${w.objective}`,
        accessMode: 'diff-only',
        tools: {
          autoRag: true,
          graphLinks: true,
          activeNote: true,
          mcpTools: true,
          workflows: true,
        },
        scopeFolders: [],
        engineOverride:
          w.engineMode === 'agy' || w.engineMode === 'claude' || w.engineMode === 'codex' || w.engineMode === 'api'
            ? (w.engineMode as 'agy' | 'claude' | 'codex' | 'api')
            : 'api',
        preferredAgentId: w.engineMode,
        modelOverride: '',
        triggerAliases: [`@${w.engineMode}`],
        createdAt: now,
        updatedAt: now,
      };
      await this.api.upsertBot(this.workspaceId, { bot });
      await this.loadBots();
      this.store.pushToast('success', '已沉淀为专职助手', `「${bot.name}」已加入专职助手库，可在对话、IM 机器人连接与工作流中复用`);
    } catch (err) {
      this.store.pushToast('error', '沉淀专职助手失败', err instanceof Error ? err.message : String(err));
    }
  }

  focusWorker(runId: string, workerId: string): void {
    this.activeRunId = runId;
    this.focusedWorkerId = workerId;
    if (this.subView !== 'canvas' && this.subView !== 'split') {
      this.subView = 'canvas';
    }
    const run = this.runs.find((r) => r.id === runId);
    const worker = run?.workers.find((w) => w.id === workerId);
    if (worker?.unreadDone && this.workspaceId) {
      worker.unreadDone = false;
      void this.api.markFleetWorkerRead(this.workspaceId, runId, workerId).catch(() => {});
    }
    this.renderAll();
  }

  async setWorkspace(workspaceId: string): Promise<void> {
    this.workspaceId = workspaceId;
    this.runs = [];
    this.activeRunId = '';
    this.focusedWorkerId = '';
    this.launcherOpen = false;
    this.spawnOpen = false;
    if (!workspaceId) {
      this.syncCounts();
      this.renderAll();
      return;
    }
    await Promise.all([this.refresh(), this.loadBots(), this.loadDiscoveredAgents(false)]);
  }

  private async loadBots(): Promise<void> {
    if (!this.workspaceId) return;
    try {
      const res = await this.api.listBots(this.workspaceId);
      this.bots = res.bots || [];
    } catch {
      this.bots = [];
    }
    if (this.launcherOpen || this.spawnOpen) {
      this.renderLauncher();
      this.renderSpawnForm();
    }
  }

  private computeRunsSig(): string {
    return `${this.activeRunId}|${this.runs.map((r) => `${r.id}:${r.status}:${r.workers.length}:${r.canvasLayout || ''}:${r.workers.map((w) => `${w.id}:${w.status}:${w.unreadDone ? 1 : 0}`).join(',')}`).join(';')}`;
  }

  private scheduleRenderAll(): void {
    // Trailing debounce coalesces rapid multi-agent spawn bursts (6~10 agents) into 1 clean paint!
    if (this.renderAllTimer !== null) {
      window.clearTimeout(this.renderAllTimer);
      this.renderAllTimer = null;
    }
    const delayMs = this.subView === 'canvas' ? 420 : 180;
    this.renderAllTimer = window.setTimeout(() => {
      this.renderAllTimer = null;
      if (this.renderAllRaf !== null) return;
      this.renderAllRaf = window.requestAnimationFrame(() => {
        this.renderAllRaf = null;
        const scroller = this.bodyEl.querySelector<HTMLElement>(
          '.fleet-inspector-messages, .fleet-inspector-body, .fleet-inspector-scroll'
        );
        const savedScrollTop = scroller ? scroller.scrollTop : null;
        this.renderAll();
        if (savedScrollTop !== null) {
          const nextScroller = this.bodyEl.querySelector<HTMLElement>(
            '.fleet-inspector-messages, .fleet-inspector-body, .fleet-inspector-scroll'
          );
          if (nextScroller) nextScroller.scrollTop = savedScrollTop;
        }
      });
    }, delayMs);
  }

  async refresh(): Promise<void> {
    if (!this.workspaceId) return;
    // If we already have runs cached, paint immediately so tab switch feels instant (<16ms)!
    if (this.runs.length > 0 && this.bodyEl.childElementCount === 0) {
      this.renderAll();
    }
    try {
      const res = await this.api.listFleetRuns(this.workspaceId);
      this.loadError = '';
      this.runs = res.runs || [];
      this.telemetry = res.telemetry || null;
      if (!this.activeRunId || !this.runs.some((r) => r.id === this.activeRunId)) {
        this.activeRunId = this.runs[0]?.id || '';
      }
      this.syncCounts();
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
      this.runs = [];
      this.telemetry = null;
      this.syncCounts();
    }
    const sig = this.computeRunsSig();
    if (sig !== this.lastRunsSig || this.bodyEl.childElementCount === 0) {
      this.lastRunsSig = sig;
      this.scheduleRenderAll();
    }
  }

  handleWsEvent(ev: DaemonWsEvent): void {
    if (ev.workspaceId && this.workspaceId && ev.workspaceId !== this.workspaceId) return;

    // Stage 4: live preview frames feed the hover popover (single active stream).
    if (ev.type === 'fleet.preview.frame' || ev.type === 'fleet.preview.subscribed') {
      this.livePeek.handleWsEvent(ev);
      return;
    }

    if (ev.type === 'fleet.run_updated') {
      const idx = this.runs.findIndex((r) => r.id === ev.run.id);
      const prevLayout = idx >= 0 ? this.runs[idx].canvasLayout : '';
      const prevSummaryLen = idx >= 0 ? (this.runs[idx].coordinatorSummary || '').length : 0;
      if (idx >= 0) this.runs[idx] = ev.run;
      else this.runs.unshift(ev.run);
      if (!this.activeRunId) this.activeRunId = ev.run.id;
      this.syncCounts();
      const nextSig = this.computeRunsSig();
      const layoutOrSummaryChanged =
        ev.run.id === this.activeRunId &&
        (prevLayout !== ev.run.canvasLayout || prevSummaryLen !== (ev.run.coordinatorSummary || '').length);
      if (nextSig !== this.lastRunsSig || layoutOrSummaryChanged) {
        this.lastRunsSig = nextSig;
        this.scheduleRenderAll();
      }
      return;
    }

    if (ev.type === 'fleet.worker_updated') {
      const run = this.runs.find((r) => r.id === ev.runId);
      if (!run) {
        void this.refresh();
        return;
      }
      const wIdx = run.workers.findIndex((w) => w.id === ev.worker.id);
      const prev = wIdx >= 0 ? run.workers[wIdx] : null;
      if (wIdx >= 0) run.workers[wIdx] = ev.worker;
      else run.workers.push(ev.worker);

      const isNonStructuralUpdate =
        Boolean(prev) &&
        prev!.status === ev.worker.status &&
        prev!.title === ev.worker.title &&
        prev!.error === ev.worker.error &&
        prev!.askQuestion === ev.worker.askQuestion &&
        prev!.askVaultRequestId === ev.worker.askVaultRequestId &&
        prev!.engineMode === ev.worker.engineMode &&
        Boolean(prev!.unreadDone) === Boolean(ev.worker.unreadDone) &&
        (prev!.proposalIds?.length || 0) === (ev.worker.proposalIds?.length || 0) &&
        Boolean(prev!.superseded) === Boolean(ev.worker.superseded);

      if (isNonStructuralUpdate) {
        const progEl = this.liveProgressEls.get(ev.worker.id);
        if (progEl && ev.worker.progress) {
          progEl.textContent = sanitizeLiveProgressText(ev.worker.progress, ev.worker.progress);
        }
        const toolsBox = this.liveToolsEls.get(ev.worker.id);
        if (toolsBox) {
          this.renderLiveToolsInto(toolsBox, ev.worker);
        }
        const liveTlBox = this.liveTimelineEls.get(ev.worker.id);
        if (liveTlBox && ev.worker.liveTimeline && ev.worker.liveTimeline.length > 0) {
          liveTlBox.classList.remove('hidden');
          replaceContent(
            liveTlBox,
            this.renderChronologicalTimeline(ev.worker.liveTimeline, {
              keyPrefix: `live:${ev.worker.id}`,
              isLive: ev.worker.status === 'working' || ev.worker.status === 'monitoring',
            })
          );
          toolsBox?.classList.add('hidden');
          this.liveThinkingEls.get(ev.worker.id)?.classList.add('hidden');
          this.liveDeltaEls.get(ev.worker.id)?.classList.add('hidden');
        }
        if (
          prev!.messages.length !== ev.worker.messages.length &&
          ev.worker.id === this.focusedWorkerId &&
          this.subView === 'canvas'
        ) {
          this.patchCanvasInspectorOnly(run);
        }
        agentHoverPeek.refreshIfVisible();
        const latestAsst = [...(ev.worker.messages || [])].reverse().find((m) => m.role === 'assistant');
        const isLiveNow = ev.worker.status === 'working' || ev.worker.status === 'monitoring';
        const effTimeline =
          isLiveNow && ev.worker.liveTimeline?.length
            ? ev.worker.liveTimeline
            : latestAsst?.timeline?.length
              ? latestAsst.timeline
              : ev.worker.liveTimeline?.length
                ? ev.worker.liveTimeline
                : undefined;
        const elapsedMs =
          isLiveNow && ev.worker.startedAt
            ? Math.max(0, Date.now() - Date.parse(ev.worker.startedAt))
            : ev.worker.durationMs;
        this.livePeek.refreshWorkerMeta(ev.worker.id, {
          status: ev.worker.status,
          statusText: statusLabel(ev.worker.status),
          progress: ev.worker.progress || statusLabel(ev.worker.status),
          toolCount: Math.max(ev.worker.toolCallCount || 0, ev.worker.activeTools?.length || 0),
          askQuestion: ev.worker.status === 'needs_you' ? ev.worker.askQuestion : undefined,
          error: ev.worker.error,
          elapsedText: elapsedMs ? formatDur(elapsedMs) : undefined,
          tokensText: ev.worker.estTokens ? formatTokens(ev.worker.estTokens) : undefined,
          timeline: effTimeline,
          fallbackText: sanitizeAgentDisplayText(
            isLiveNow ? ev.worker.lastDelta || latestAsst?.text : latestAsst?.text || ev.worker.lastDelta
          ),
          fallbackTools:
            ev.worker.activeTools && ev.worker.activeTools.length > 0
              ? ev.worker.activeTools
              : latestAsst?.tools || [],
        });
        if (
          run.id === this.activeRunId &&
          this.subView === 'canvas' &&
          (ev.worker.touchedArtifactPaths?.length || 0) > 0
        ) {
          this.syncPreviewPolling(run);
        }
        return;
      }

      // If this worker belongs to a background run (not activeRunId), only update counts — never flash active canvas!
      if (run.id !== this.activeRunId) {
        this.syncCounts();
        this.lastRunsSig = this.computeRunsSig();
        return;
      }

      this.syncCounts();
      this.lastRunsSig = this.computeRunsSig();
      this.scheduleRenderAll();
      return;
    }

    if (ev.type === 'fleet.mailbox_message') {
      const run = this.runs.find((r) => r.id === ev.runId);
      if (run && !run.mailbox.some((m) => m.id === ev.message.id)) {
        run.mailbox.push(ev.message);
        this.syncCounts();
        if (this.subView === 'mailbox' || this.subView === 'inbox') {
          this.scheduleRenderAll();
        } else {
          this.renderHeader();
        }
      }
      return;
    }

    if (ev.type === 'fleet.worker_delta') {
      const run = this.runs.find((r) => r.id === ev.runId);
      const w = run?.workers.find((x) => x.id === ev.workerId);
      if (w) w.lastDelta = ev.accumulated;
      const cleanDelta = sanitizeAgentDisplayText(ev.accumulated);
      const liveEl = this.liveDeltaEls.get(ev.workerId);
      if (liveEl) {
        if (cleanDelta) {
          liveEl.classList.remove('hidden');
          liveEl.textContent = cleanDelta;
          liveEl.scrollTop = liveEl.scrollHeight;
        } else {
          liveEl.classList.add('hidden');
        }
      }
      if (this.subView === 'canvas') {
        const progEl = this.liveProgressEls.get(ev.workerId);
        if (progEl && ev.accumulated) {
          progEl.textContent = sanitizeLiveProgressText(ev.accumulated, '正在执行任务...');
        }
      }
      agentHoverPeek.refreshIfVisible();
      this.livePeek.refreshWorkerMeta(ev.workerId, {
        fallbackText: cleanDelta,
        timeline: w?.liveTimeline?.length ? w.liveTimeline : undefined,
      });
      return;
    }

    if (ev.type === 'fleet.worker_thinking') {
      const run = this.runs.find((r) => r.id === ev.runId);
      const w = run?.workers.find((x) => x.id === ev.workerId);
      if (w) w.lastThinking = ev.thinking;
      const thinkEl = this.liveThinkingEls.get(ev.workerId);
      const rawThink = String(ev.thinking || '').trim();
      if (thinkEl) {
        if (rawThink) {
          thinkEl.classList.remove('hidden');
          const body = thinkEl.querySelector<HTMLElement>('.fleet-live-thinking-body');
          if (body) {
            const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 32;
            body.textContent = rawThink;
            if (nearBottom) body.scrollTop = body.scrollHeight;
          } else {
            thinkEl.textContent = rawThink;
          }
        }
      }
      if (this.subView === 'canvas') {
        const progEl = this.liveProgressEls.get(ev.workerId);
        if (progEl && rawThink) {
          const singleLine = rawThink.replace(/\s+/g, ' ');
          progEl.textContent = `思考中: ${singleLine.length > 80 ? singleLine.slice(-80) : singleLine}`;
        }
      }
      agentHoverPeek.refreshIfVisible();
      this.livePeek.refreshWorkerMeta(ev.workerId, {
        thinkingExcerpt: rawThink,
        timeline: w?.liveTimeline?.length ? w.liveTimeline : undefined,
      });
      return;
    }

    if (ev.type === 'fleet.worker_tool_call') {
      const run = this.runs.find((r) => r.id === ev.runId);
      const w = run?.workers.find((x) => x.id === ev.workerId);
      const label = ev.tool === 'agent.status' ? ev.summary : `${ev.tool}: ${ev.summary}`;
      if (w) {
        w.progress = label;
        w.lastActivityAt = ev.timestamp || new Date().toISOString();
        w.activeTools = [
          ...(w.activeTools || []).slice(-39),
          {
            tool: ev.tool,
            summary: ev.summary,
            targetPath: ev.targetPath,
            timestamp: w.lastActivityAt,
          },
        ];
      }
      const progEl = this.liveProgressEls.get(ev.workerId);
      if (progEl) {
        progEl.textContent = label;
      }
      const toolsBox = this.liveToolsEls.get(ev.workerId);
      if (toolsBox && w) {
        this.renderLiveToolsInto(toolsBox, w);
      }
      agentHoverPeek.refreshIfVisible();
      if (w) {
        this.livePeek.refreshWorkerMeta(ev.workerId, {
          progress: label,
          toolCount: Math.max(w.toolCallCount || 0, w.activeTools?.length || 0),
          fallbackTools: w.activeTools || [],
          timeline: w.liveTimeline?.length ? w.liveTimeline : undefined,
        });
      }
    }
  }

  private syncCounts(): void {
    let attention = 0;
    let active = 0;
    for (const r of this.runs) {
      for (const w of r.workers) {
        if (w.status === 'working' || w.status === 'queued' || w.status === 'monitoring') active += 1;
        if (w.status === 'needs_you') attention += 1;
      }
      for (const m of r.mailbox) {
        if ((m.kind === 'question' || m.kind === 'decision_gate') && !m.resolved) {
          const linked = r.workers.some((w) => w.status === 'needs_you' && w.askMessageId === m.id);
          if (!linked) attention += 1;
        }
      }
    }
    this.store.setFleetCounts(attention, active);
    this.onRunsChanged?.(this.runs);
  }

  private patchCanvasInspectorOnly(activeRun: FleetRun): boolean {
    if (this.subView !== 'canvas') return false;
    const shellEl = this.bodyEl.querySelector<HTMLElement>('.fleet-canvas-shell');
    if (!shellEl) return false;

    const nodes = shellEl.querySelectorAll<HTMLElement>('.fleet-canvas-node[data-worker-id]');
    nodes.forEach((node) => {
      node.classList.toggle('is-selected', Boolean(this.focusedWorkerId && node.dataset.workerId === this.focusedWorkerId));
    });

    const oldInspector = shellEl.querySelector('.fleet-canvas-inspector');
    if (oldInspector) oldInspector.remove();

    const selectedWorker = this.focusedWorkerId
      ? activeRun.workers.find((w) => w.id === this.focusedWorkerId) || null
      : null;

    if (selectedWorker) {
      const inspectorEl = el(
        'div',
        { className: 'fleet-canvas-inspector' },
        this.renderWorkerPane(activeRun, selectedWorker, () => {
          this.focusedWorkerId = '';
          if (!this.patchCanvasInspectorOnly(activeRun)) this.renderBody();
        })
      );
      shellEl.appendChild(inspectorEl);
      shellEl.classList.add('has-inspector');
    } else {
      shellEl.classList.remove('has-inspector');
    }
    return true;
  }

  private getActiveRun(): FleetRun | null {
    return this.runs.find((r) => r.id === this.activeRunId) || this.runs[0] || null;
  }

  private collectAttentionItems(): Array<{
    run: FleetRun;
    worker?: FleetWorker;
    mail?: FleetMailboxMessage;
    kind: 'needs_you' | 'failed';
  }> {
    const list: Array<{
      run: FleetRun;
      worker?: FleetWorker;
      mail?: FleetMailboxMessage;
      kind: 'needs_you' | 'failed';
    }> = [];
    for (const run of this.runs) {
      for (const w of run.workers) {
        if (w.status === 'needs_you') {
          const mail = w.askMessageId
            ? run.mailbox.find((m) => m.id === w.askMessageId)
            : undefined;
          list.push({ run, worker: w, mail, kind: 'needs_you' });
        } else if (w.status === 'failed') {
          list.push({ run, worker: w, kind: 'failed' });
        }
      }
      for (const m of run.mailbox) {
        if ((m.kind === 'question' || m.kind === 'decision_gate') && !m.resolved) {
          const dup = list.some((item) => item.mail?.id === m.id);
          if (!dup) {
            list.push({ run, mail: m, kind: 'needs_you' });
          }
        }
      }
    }
    return list;
  }

  private async handleCreateRun(): Promise<void> {
    if (!this.workspaceId || this.creatingRun) return;
    const objective = this.launchObjective.trim();
    if (!objective) {
      this.store.pushToast('warn', '请输入协同任务目标', '描述你想让多个 Agent 并行完成的目标。');
      return;
    }
    this.creatingRun = true;
    this.renderLauncher();
    try {
      const squadWorkers: FleetInitialWorkerSpec[] | undefined =
        this.launchStrategy === 'role-squad'
          ? this.launchSquadWorkers.map((w) => ({
              ...w,
              engineMode: w.engineMode || this.launchSquadEngine,
            }))
          : undefined;

      const deliverables = this.launchDeliverablesText
        .split(/\r?\n/)
        .map((s) => s.replace(/^[-*\d.)\s]+/, '').trim())
        .filter(Boolean);
      const timeoutNum = Math.floor(Number(this.launchTimeoutMinutes) || 0);
      const maxWakesNum = Math.floor(Number(this.launchMaxWakes) || 0);
      const mission: FleetMissionCharter | undefined =
        this.launchDescription.trim() ||
        deliverables.length > 0 ||
        this.launchConstraints.length > 0 ||
        this.launchRefFiles.length > 0 ||
        this.launchSourceRunIds.length > 0 ||
        this.launchFallbackEngines.length > 0 ||
        timeoutNum > 0 ||
        this.launchVerifierRequired ||
        (maxWakesNum > 0 && maxWakesNum !== 12) ||
        this.launchTemplateId
          ? {
              description: this.launchDescription.trim() || undefined,
              deliverables: deliverables.length > 0 ? deliverables : undefined,
              constraints:
                this.launchConstraints.length > 0
                  ? this.launchConstraints.map((c) => ({ ...c }))
                  : undefined,
              referenceFiles: this.launchRefFiles.length > 0 ? [...this.launchRefFiles] : undefined,
              sourceRunIds:
                this.launchSourceRunIds.length > 0 ? [...this.launchSourceRunIds] : undefined,
              fallbackEngines:
                this.launchFallbackEngines.length > 0 ? [...this.launchFallbackEngines] : undefined,
              timeoutMinutes: timeoutNum > 0 ? timeoutNum : undefined,
              verifierRequired: this.launchVerifierRequired || undefined,
              maxCoordinatorWakes: maxWakesNum > 0 ? maxWakesNum : undefined,
              templateId: this.launchTemplateId || undefined,
            }
          : undefined;

      const res = await this.api.createFleetRun(this.workspaceId, {
        title: this.launchTitle.trim() || undefined,
        objective,
        strategy: this.launchStrategy,
        engines:
          this.launchStrategy === 'arena'
            ? [...this.launchEngines].slice(0, 4)
            : this.launchStrategy === 'fanout'
            ? [...this.launchEngines]
            : this.launchStrategy === 'role-squad' || this.launchStrategy === 'coordinator'
            ? [this.launchSquadEngine]
            : undefined,
        botIds:
          this.launchStrategy === 'bots' && this.launchBotIds.length > 0
            ? [...this.launchBotIds]
            : undefined,
        workers: squadWorkers,
        lockedEngineMode:
          this.launchStrategy === 'coordinator' && this.launchLockSameEngine
            ? this.launchSquadEngine
            : this.launchStrategy === 'role-squad'
              ? this.launchSquadEngine
              : undefined,
        requireBlueprintConfirm:
          this.launchStrategy === 'coordinator' && this.launchRequireBlueprintConfirm
            ? true
            : undefined,
        qaLoopEnabled: this.launchStrategy === 'role-squad' ? this.launchQaLoop : undefined,
        inheritWorkspaceContext: this.launchInheritContext,
        worktreeIsolation: this.launchStrategy === 'arena' ? true : this.launchWorktree,
        enableBrowserControl: this.launchBrowserControl || undefined,
        enableDesktopDriver: this.launchDesktopDriver || undefined,
        isolationMode: this.launchIsolationMode === 'none' ? undefined : this.launchIsolationMode,
        enableVaultAutofill: this.launchVaultAutofill || undefined,
        browserProfileMode:
          this.launchBrowserProfileMode === 'auto'
            ? undefined
            : this.launchBrowserProfileMode === 'off'
              ? undefined
              : this.launchBrowserProfileMode === 'isolated'
                ? 'isolated'
                : this.launchBrowserProfileMode,
        mission,
      });
      this.launchTitle = '';
      this.launchObjective = '';
      this.launchDescription = '';
      this.launchDeliverablesText = '';
      this.launchConstraints = [];
      this.launchRefFiles = [];
      this.launchSourceRunIds = [];
      this.launchFallbackEngines = [];
      this.launchTemplateId = '';
      this.launcherOpen = false;
      const idx = this.runs.findIndex((r) => r.id === res.run.id);
      if (idx >= 0) this.runs[idx] = res.run;
      else this.runs.unshift(res.run);
      this.activeRunId = res.run.id;
      this.focusedWorkerId = '';
      this.subView = 'canvas';
      this.syncCounts();
      this.store.pushToast('success', '多 Agent 任务已启动', res.run.title);
    } catch (err) {
      this.store.pushToast('error', '启动协同任务失败', (err as Error).message);
    } finally {
      this.creatingRun = false;
      this.renderAll();
    }
  }

  private async handleSpawnWorker(): Promise<void> {
    const run = this.getActiveRun();
    if (!this.workspaceId || !run) return;
    const objective = this.spawnObjective.trim();
    if (!objective) {
      this.store.pushToast('warn', '请填写新 Worker 的任务目标', '描述要派发给该 Agent 的具体任务。');
      return;
    }
    try {
      const scopes = this.spawnScopeFolders
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const chosenBot = this.bots.find((b) => b.id === this.spawnBotId);
      const res = await this.api.spawnFleetWorker(this.workspaceId, run.id, {
        role: this.spawnRole.trim() || `${engineLabel(this.spawnEngine)} Worker`,
        rolePreset:
          this.spawnRolePreset !== 'custom'
            ? this.spawnRolePreset
            : chosenBot?.rolePreset || undefined,
        scopeFolders: scopes.length > 0 ? scopes : chosenBot?.scopeFolders,
        equippedSkills: chosenBot?.equippedSkills,
        objective,
        engineMode: this.spawnEngine,
        botId: this.spawnBotId || undefined,
        dependsOn: this.spawnDepId ? [this.spawnDepId] : undefined,
        worktreeIsolation: this.spawnWorktree,
      });
      this.spawnOpen = false;
      this.spawnRole = '';
      this.spawnRolePreset = 'custom';
      this.spawnScopeFolders = '';
      this.spawnObjective = '';
      this.spawnDepId = '';
      const idx = this.runs.findIndex((r) => r.id === res.run.id);
      if (idx >= 0) this.runs[idx] = res.run;
      this.syncCounts();
      this.store.pushToast('success', '已追加新并行 Agent', res.worker.title);
      this.renderAll();
    } catch (err) {
      this.store.pushToast('error', '追加 Worker 失败', (err as Error).message);
    }
  }

  private async handleSendToWorker(run: FleetRun, worker: FleetWorker, textOverride?: string): Promise<void> {
    if (!this.workspaceId || this.busyWorkerIds.has(worker.id)) return;
    const message = (textOverride ?? this.workerDrafts.get(worker.id) ?? '').trim();
    if (!message) return;
    const interrupt = Boolean(this.workerInterruptMap.get(worker.id));

    this.busyWorkerIds.add(worker.id);
    this.workerDrafts.set(worker.id, '');
    this.renderAll();
    try {
      const res = await this.api.sendFleetWorkerMessage(this.workspaceId, run.id, worker.id, {
        message,
        interrupt,
      });
      const idx = this.runs.findIndex((r) => r.id === res.run.id);
      if (idx >= 0) this.runs[idx] = res.run;
      this.syncCounts();
    } catch (err) {
      this.store.pushToast('error', `发送给 ${worker.title} 失败`, (err as Error).message);
    } finally {
      this.busyWorkerIds.delete(worker.id);
      this.renderAll();
    }
  }

  private async handlePeerForward(run: FleetRun, source: FleetWorker): Promise<void> {
    if (!this.workspaceId) return;
    const peers = run.workers.filter((w) => w.id !== source.id);
    const targetId = this.peerForwardTarget.get(source.id) || peers[0]?.id || '';
    if (!targetId) return;
    const lastReply = [...source.messages].reverse().find((m) => m.role === 'assistant');
    const custom = (this.peerForwardText.get(source.id) || '').trim();
    const message =
      custom ||
      `请协同处理并审阅来自 ${source.title} 的最新产出：\n${(lastReply?.text || source.objective).slice(0, 1500)}`;
    try {
      const res = await this.api.sendPeerFleetMessage(this.workspaceId, run.id, {
        fromWorkerId: source.id,
        toWorkerId: targetId,
        kind: 'steer',
        subject: `${source.title} 发来协同请求`,
        message,
      });
      this.peerForwardOpenSet.delete(source.id);
      this.peerForwardText.delete(source.id);
      const idx = this.runs.findIndex((r) => r.id === res.run.id);
      if (idx >= 0) this.runs[idx] = res.run;
      this.syncCounts();
      this.store.pushToast('success', '已发送 Agent 间协同消息并自动唤醒对方', res.mail.subject);
      this.renderAll();
    } catch (err) {
      this.store.pushToast('error', '发送伙伴协同消息失败', (err as Error).message);
    }
  }

  private async handleHandoffWorker(run: FleetRun, worker: FleetWorker): Promise<void> {
    if (!this.workspaceId) return;
    const targetEngine =
      this.handoffTargetEngine.get(worker.id) || (worker.engineMode === 'claude' ? 'codex' : 'claude');
    const instruction =
      (this.handoffInstruction.get(worker.id) || '').trim() ||
      'Review the previous agent output, fix any issues, and propose refinements.';
    try {
      const res = await this.api.handoffFleetWorker(this.workspaceId, run.id, worker.id, {
        targetEngineMode: targetEngine,
        instruction,
      });
      this.handoffOpenWorkerIdSet.delete(worker.id);
      this.handoffInstruction.delete(worker.id);
      const idx = this.runs.findIndex((r) => r.id === res.run.id);
      if (idx >= 0) this.runs[idx] = res.run;
      this.syncCounts();
      this.store.pushToast(
        'success',
        '已完成跨引擎交接 (Handoff)',
        `${worker.title} -> ${res.worker.title}`
      );
      this.renderAll();
    } catch (err) {
      this.store.pushToast('error', '交接失败', (err as Error).message);
    }
  }

  private async handleBroadcast(run: FleetRun): Promise<void> {
    if (!this.workspaceId) return;
    const msg = this.broadcastText.trim();
    if (!msg) return;
    try {
      const res = await this.api.broadcastFleet(this.workspaceId, run.id, {
        target: this.broadcastTarget,
        message: msg,
        interrupt: this.broadcastInterrupt,
      });
      this.broadcastText = '';
      const idx = this.runs.findIndex((r) => r.id === res.run.id);
      if (idx >= 0) this.runs[idx] = res.run;
      this.syncCounts();
      this.store.pushToast(
        'success',
        `已向 ${this.broadcastTarget} 群发指令`,
        `命中 ${res.targetedWorkerIds.length} 个 Agent`
      );
      this.renderAll();
    } catch (err) {
      this.store.pushToast('error', '群发失败', (err as Error).message);
    }
  }

  private async handleCrossCritique(run: FleetRun): Promise<void> {
    if (!this.workspaceId || this.critiquing) return;
    this.critiquing = true;
    this.renderHeader();
    try {
      const res = await this.api.triggerCrossCritique(this.workspaceId, run.id);
      const idx = this.runs.findIndex((r) => r.id === res.run.id);
      if (idx >= 0) this.runs[idx] = res.run;
      this.syncCounts();
      this.store.pushToast(
        'success',
        '已发起双向交叉互评 (Cross-Critique)',
        `${res.pairedCount} 个 Agent 正在互相挑刺与审阅`
      );
    } catch (err) {
      this.store.pushToast('error', '发起交叉互评失败', (err as Error).message);
    } finally {
      this.critiquing = false;
      this.renderAll();
    }
  }

  private async handleSynthesize(run: FleetRun): Promise<void> {
    if (!this.workspaceId || this.synthesizing) return;
    this.synthesizing = true;
    this.renderHeader();
    try {
      const res = await this.api.synthesizeFleetRun(this.workspaceId, run.id);
      const idx = this.runs.findIndex((r) => r.id === res.run.id);
      if (idx >= 0) this.runs[idx] = res.run;
      this.store.pushToast('success', 'Coordinator 汇总完成', res.run.title);
    } catch (err) {
      this.store.pushToast('error', '汇总失败', (err as Error).message);
    } finally {
      this.synthesizing = false;
      this.renderAll();
    }
  }

  private renderAll(): void {
    this.renderHeader();
    this.renderRadarDrawer();
    this.renderLauncher();
    this.renderSpawnForm();
    this.renderBody();
  }

  private async handleSaveCustomAgent(): Promise<void> {
    const name = this.customAgentName.trim();
    if (!name || this.savingCustomAgent) return;
    if (this.customAgentDriver === 'generic-cli' && !this.customAgentBinary.trim()) {
      this.store.pushToast('warn', '缺少命令路径', '请填写 CLI 命令名或绝对路径（如 /usr/local/bin/my-agent）');
      return;
    }
    this.savingCustomAgent = true;
    this.renderRadarDrawer();
    try {
      const id =
        this.customAgentId.trim() ||
        name
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, '-')
          .replace(/^-+|-+$/g, '') ||
        `custom-${Date.now().toString(36)}`;
      const argsList = this.customAgentArgs
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      const spec: CustomAgentSpec = {
        id,
        name,
        vendor: 'Custom',
        accentColor: '#6366f1',
        driver: this.customAgentDriver,
        binaryPath: this.customAgentDriver === 'generic-cli' ? this.customAgentBinary.trim() : undefined,
        cliArgsTemplate: argsList.length > 0 ? argsList : ['-p', '{prompt}'],
        apiProviderId: 'custom',
        apiBaseUrl: this.customAgentDriver === 'api-provider' ? this.customAgentBaseUrl.trim() || undefined : undefined,
        apiKey: this.customAgentDriver === 'api-provider' ? this.customAgentApiKey.trim() || undefined : undefined,
        defaultModel: this.customAgentModel.trim() || undefined,
        specialtyTags: ['自定义协同'],
      };
      const res = await this.api.saveCustomAgent(spec);
      this.discoveredAgents = res.discovery?.agents || this.discoveredAgents;
      this.customAgentId = '';
      this.customAgentName = '';
      this.customAgentBinary = '';
      this.customAgentBaseUrl = '';
      this.customAgentApiKey = '';
      this.customAgentModel = '';
      this.customFormOpen = false;
      this.store.pushToast('success', '已配置 Agent', `${spec.name} 现已加入自由编排队列`);
    } catch (err) {
      this.store.pushToast('error', '接入失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.savingCustomAgent = false;
      this.renderAll();
    }
  }

  private async handleDeleteCustomAgent(id: string): Promise<void> {
    try {
      const res = await this.api.deleteCustomAgent(id);
      this.discoveredAgents = res.discovery?.agents || this.discoveredAgents;
      this.store.pushToast('info', '已移除自定义 Agent', id);
      this.renderAll();
    } catch (err) {
      this.store.pushToast('error', '移除失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async handleCanvasLayoutChange(
    run: FleetRun,
    layout: FleetCanvasLayoutMode,
    resetPositions: boolean
  ): Promise<void> {
    if (!this.workspaceId) return;
    run.canvasLayout = layout;
    if (resetPositions) {
      for (const w of run.workers) w.canvasPos = undefined;
    }
    this.renderBody();
    try {
      const res = await this.api.updateFleetCanvas(this.workspaceId, run.id, {
        canvasLayout: layout,
        canvasLayoutReason: resetPositions ? '手动切换并自动重排画布布局' : undefined,
      });
      const idx = this.runs.findIndex((r) => r.id === run.id);
      if (idx >= 0 && res.run) {
        if (resetPositions) {
          for (const w of res.run.workers) w.canvasPos = undefined;
        }
        this.runs[idx] = res.run;
      }
      this.renderBody();
    } catch (err) {
      this.store.pushToast('error', '画布布局保存失败', err instanceof Error ? err.message : String(err));
    }
  }

  private handleCanvasSavePositions(
    run: FleetRun,
    positions: Record<string, FleetCanvasPoint>
  ): void {
    if (!this.workspaceId) return;
    void this.api
      .updateFleetCanvas(this.workspaceId, run.id, { nodePositions: positions })
      .catch(() => {});
  }

  private renderRadarDrawer(): void {
    this.radarEl.classList.toggle('hidden', !this.radarOpen);
    if (!this.radarOpen) return;

    const cliCount = this.discoveredAgents.filter((a) => a.tier === 'cli-ready').length;
    const apiCount = this.discoveredAgents.filter((a) => a.tier === 'api-ready').length;
    const detectedCount = this.discoveredAgents.filter((a) => a.tier === 'detected-only').length;
    const customApiCount = this.discoveredAgents.filter(
      (a) => a.isCustom && a.tier === 'api-ready'
    ).length;
    const activeRun = this.getActiveRun();

    const visibleAgents = this.discoveredAgents
      .filter((a) => {
        if (this.radarFilter === 'cli') return a.tier === 'cli-ready';
        if (this.radarFilter === 'api') return a.tier === 'api-ready';
        if (this.radarFilter === 'detected') return a.tier === 'detected-only';
        if (this.radarFilter === 'ready') return a.runnable;
        return true;
      })
      .sort((a, b) => {
        const rankHealth = (item: DiscoveredAgentInfo): number => {
          if (!item.runnable) return 4;
          const st = item.liveHealth?.status;
          if (st === 'verified') return 0;
          if (!st || st === 'untested') return 1;
          if (st === 'needs-auth') return 2;
          return 3;
        };
        return rankHealth(a) - rankHealth(b);
      });

    const verifiedCount = this.discoveredAgents.filter(
      (a) => a.runnable && a.liveHealth?.status === 'verified'
    ).length;
    const issueCount = this.discoveredAgents.filter(
      (a) =>
        a.runnable &&
        (a.liveHealth?.status === 'needs-auth' || a.liveHealth?.status === 'unreachable')
    ).length;

    const tierLabel = (a: DiscoveredAgentInfo): string => {
      if (a.tier === 'cli-ready') return '本机 CLI';
      if (a.tier === 'api-ready') return a.isCustom ? 'API 桥接' : 'API 通道';
      if (a.appPath) return '已装桌面 App';
      if (a.binaryPath) return 'CLI 待修复/未启动';
      return '未安装/仅配置';
    };

    const healthBadgeMeta = (
      a: DiscoveredAgentInfo
    ): { cls: string; text: string } | null => {
      const h = a.liveHealth;
      if (!h || h.status === 'untested') return null;
      if (h.status === 'verified') {
        const sec = h.latencyMs ? ` ${(h.latencyMs / 1000).toFixed(1)}s` : '';
        return { cls: 'is-verified', text: `实测可用${sec}` };
      }
      if (h.status === 'needs-auth') {
        return { cls: 'is-needs-auth', text: '需先登录' };
      }
      return { cls: 'is-unreachable', text: '通道不可达' };
    };

    const scanClock = this.lastScannedAt
      ? new Date(this.lastScannedAt).toLocaleTimeString('zh-CN', { hour12: false })
      : '';

    const cards = visibleAgents.map((agent) => {
      const hMeta = healthBadgeMeta(agent);
      const healthCls =
        agent.liveHealth?.status === 'needs-auth'
          ? ' is-health-warn'
          : agent.liveHealth?.status === 'unreachable'
            ? ' is-health-bad'
            : agent.liveHealth?.status === 'verified'
              ? ' is-health-ok'
              : '';
      const cardStatus: FleetWorkerStatus =
        agent.liveHealth?.status === 'needs-auth' || agent.liveHealth?.status === 'unreachable'
          ? 'blocked'
          : agent.runnable
            ? 'done'
            : agent.tier === 'detected-only'
              ? 'idle'
              : 'blocked';
      const pathHint = agent.binaryPath || agent.appPath || agent.configDir || '';

      return el(
        'div',
        { className: `fleet-radar-card tier-${agent.tier}${healthCls}` },
        el(
          'div',
          { className: 'fleet-radar-card-head' },
          renderAgentMoodAvatar({
            engineMode: agent.id,
            status: cardStatus,
            mood:
              agent.liveHealth?.status === 'needs-auth' || agent.liveHealth?.status === 'unreachable'
                ? 'blocked'
                : agent.runnable
                  ? 'idle'
                  : agent.tier === 'detected-only'
                    ? 'monitoring'
                    : 'blocked',
            size: 'md',
            discovered: this.discoveredAgents,
          }),
          el(
            'div',
            { className: 'fleet-radar-ident' },
            el(
              'div',
              { className: 'inline-row' },
              el('strong', { text: agent.name }),
              hMeta
                ? el('span', {
                    className: `fleet-radar-health-pill ${hMeta.cls}`,
                    text: hMeta.text,
                    title: agent.liveHealth?.summary || hMeta.text,
                  })
                : el('span', { className: `fleet-radar-tier tier-${agent.tier}`, text: tierLabel(agent) })
            ),
            el('div', {
              className: 'muted-xs',
              text: `${agent.vendor}${
                this.radarSelectedModels.get(agent.id) || agent.defaultModel
                  ? ` · 当前模型: ${this.radarSelectedModels.get(agent.id) || agent.defaultModel}`
                  : ''
              }`,
            })
          )
        ),
        agent.accountLabel || agent.planLabel || agent.quotaNote
          ? (() => {
              const fullTip = [agent.planLabel, agent.accountLabel, agent.quotaNote].filter(Boolean).join(' · ');
              const billingUrlMap: Record<string, string> = {
                workbuddy: 'https://www.codebuddy.cn',
                codex: 'https://chatgpt.com/#settings/DataControls',
                agy: 'https://aistudio.google.com/usage',
                gemini: 'https://aistudio.google.com/usage',
                zcode: 'https://bigmodel.cn/finance/overview',
                teleagent: 'https://maas.teleai.com.cn',
                claude:
                  agent.accountLabel && /teleai/i.test(agent.accountLabel)
                    ? 'https://maas.teleai.com.cn'
                    : 'https://console.anthropic.com/settings/billing',
              };
              const billingUrl = billingUrlMap[agent.id.toLowerCase()];
              return el(
                'div',
                { className: 'fleet-radar-subbar', title: fullTip },
                el(
                  'div',
                  { className: 'fleet-radar-subbar-top' },
                  agent.planLabel
                    ? el('span', { className: 'fleet-radar-plan-pill', text: agent.planLabel })
                    : null,
                  agent.accountLabel
                    ? el('span', {
                        className: 'fleet-radar-account-id',
                        text: agent.accountLabel,
                        title: agent.accountLabel,
                      })
                    : null,
                  agent.driver !== 'api-provider'
                    ? el('button', {
                        className: 'fleet-radar-sync-btn',
                        text: this.discoveryLoading ? '同步中...' : '同步本地',
                        title: '立即重新读取本机最新模型列表、消耗倍率与本地用量记录',
                        attrs: { type: 'button', disabled: this.discoveryLoading },
                        on: {
                          click: (ev) => {
                            ev.stopPropagation();
                            void this.loadDiscoveredAgents(true);
                          },
                        },
                      })
                    : null,
                  billingUrl
                    ? el('a', {
                        className: 'fleet-radar-billing-link',
                        text: '查余额 ↗',
                        title: `打开官方账单/积分页面：${billingUrl}`,
                        attrs: { href: billingUrl, target: '_blank', rel: 'noopener noreferrer' },
                        on: { click: (ev) => ev.stopPropagation() },
                      })
                    : null
                ),
                agent.quotaNote
                  ? el('div', {
                      className: 'fleet-radar-quota-line',
                      text: agent.quotaNote,
                      title: agent.quotaNote,
                    })
                  : null
              );
            })()
          : null,
        agent.liveHealth &&
        (agent.liveHealth.status === 'needs-auth' || agent.liveHealth.status === 'unreachable')
          ? el(
              'div',
              {
                className: `fleet-radar-health-diag ${
                  agent.liveHealth.status === 'needs-auth' ? 'is-warn' : 'is-bad'
                }`,
              },
              el('div', {
                className: 'fleet-radar-health-diag-text',
                text: agent.liveHealth.summary,
                title: agent.liveHealth.summary,
              }),
              agent.liveHealth.fixCommand
                ? el('button', {
                    className: 'fleet-radar-fix-btn',
                    text: '复制修复命令',
                    title: agent.liveHealth.fixCommand,
                    attrs: { type: 'button' },
                    on: {
                      click: () => {
                        const cmd = agent.liveHealth?.fixCommand || '';
                        if (!cmd) return;
                        void navigator.clipboard
                          ?.writeText(cmd)
                          .then(() => {
                            this.store.pushToast('success', '已复制修复命令', cmd);
                          })
                          .catch(() => {
                            this.store.pushToast('info', '请在终端执行', cmd);
                          });
                      },
                    },
                  })
                : null
            )
          : null,
        agent.specialtyTags.length > 0
          ? el(
              'div',
              { className: 'fleet-radar-tags' },
              ...agent.specialtyTags.slice(0, 3).map((tag) =>
                el('span', { className: 'pill pill-subtle', text: tag })
              )
            )
          : null,
        pathHint || agent.healthNote
          ? el('div', {
              className: 'fleet-radar-meta-line',
              text: agent.healthNote || pathHint,
              title: [agent.healthNote, pathHint].filter(Boolean).join(' · '),
            })
          : null,
        (() => {
          const rawModels = agent.availableModels || [];
          // Deduplicate models by normalized name, preferring the entry that carries multiplier/default metadata
          const byName = new Map<string, (typeof rawModels)[number]>();
          for (const m of rawModels) {
            const key = String(m.name || m.id || '').trim().toLowerCase();
            if (!key) continue;
            const prev = byName.get(key);
            if (!prev || (!prev.multiplier && m.multiplier) || (!prev.isDefault && m.isDefault)) {
              byName.set(key, m);
            }
          }
          const allModels = Array.from(byName.values());
          const selectedModelId =
            this.radarSelectedModels.get(agent.id) ||
            allModels.find((m) => m.isDefault)?.id ||
            agent.defaultModel ||
            allModels[0]?.id ||
            '';

          if (allModels.length === 0) {
            return el(
              'div',
              { className: 'fleet-radar-models-compact is-empty' },
              el('span', { className: 'fleet-radar-models-label', text: '可用模型' }),
              el('span', { className: 'fleet-radar-models-fallback', text: '使用本机 CLI 默认配置模型' })
            );
          }

          const isExpanded = this.radarExpandedModels.has(agent.id);
          const MAX_INLINE = 6;
          const shown = isExpanded ? allModels : allModels.slice(0, MAX_INLINE);
          const hiddenCount = Math.max(0, allModels.length - shown.length);
          return el(
            'div',
            { className: 'fleet-radar-models-compact' },
            el(
              'div',
              { className: 'fleet-radar-models-head' },
              el('span', {
                className: 'fleet-radar-models-label',
                text: `可用模型 (${allModels.length}) · 点击可选`,
              }),
              allModels.length > MAX_INLINE
                ? el('button', {
                    className: 'fleet-radar-models-toggle',
                    text: isExpanded ? '收起' : `+${hiddenCount} 展开全部`,
                    attrs: { type: 'button' },
                    on: {
                      click: () => {
                        if (isExpanded) this.radarExpandedModels.delete(agent.id);
                        else this.radarExpandedModels.add(agent.id);
                        this.renderRadarDrawer();
                      },
                    },
                  })
                : null
            ),
            el(
              'div',
              { className: `fleet-radar-model-chips${isExpanded ? ' is-expanded' : ''}` },
              ...shown.map((m) => {
                const isSelected =
                  selectedModelId === m.id ||
                  (!this.radarSelectedModels.has(agent.id) && Boolean(m.isDefault));
                return el(
                  'button',
                  {
                    className: `fleet-radar-model-chip is-selectable${isSelected ? ' is-selected' : ''}`,
                    attrs: { type: 'button' },
                    title: `点击选用模型 ${m.name} (${m.id})${m.description ? ` — ${m.description}` : ''}`,
                    on: {
                      click: () => {
                        this.radarSelectedModels.set(agent.id, m.id);
                        this.renderRadarDrawer();
                      },
                    },
                  },
                  el('span', { className: 'fleet-radar-model-chip-name', text: m.name }),
                  m.multiplier
                    ? el('span', {
                        className: `fleet-radar-model-chip-mult${
                          m.multiplier === '0.00x' || m.multiplier === '0x' ? ' is-zero' : ''
                        }`,
                        text: m.multiplier,
                      })
                    : null
                );
              })
            )
          );
        })(),
        el(
          'div',
          { className: 'fleet-radar-actions' },
          agent.runnable && activeRun
            ? (() => {
                const chosenModel = this.radarSelectedModels.get(agent.id) || agent.defaultModel || '';
                const onCanvasCount = (activeRun.workers || []).filter(
                  (w) => !w.isCoordinator && String(w.engineMode || '').toLowerCase() === agent.id.toLowerCase()
                ).length;
                return el('button', {
                  className: `btn btn-xs${onCanvasCount > 0 ? ' btn-secondary' : ' btn-primary'}`,
                  text: onCanvasCount > 0 ? `已在画布 (${onCanvasCount}) · +1` : '加入当前画布',
                  title: chosenModel
                    ? `点击立即将 ${agent.name}（模型：${chosenModel}）加入当前自由画布`
                    : `点击立即将 ${agent.name} 加入当前自由画布（可连续点击加入多个 Agent）`,
                  attrs: { type: 'button' },
                  on: {
                    click: () => {
                      if (!this.workspaceId || !activeRun) return;
                      this.customFormOpen = false;
                      this.radarJoinAgent = agent;
                      this.radarJoinModel = chosenModel;
                      this.radarJoinRolePreset = 'custom';
                      this.radarJoinRoleKind = 'research';
                      this.radarJoinRoleTitle = `${agent.name} · 调研分析`;
                      this.radarJoinObjective = '';
                      this.radarJoinSubmitting = false;
                      this.renderRadarDrawer();
                      this.radarEl.querySelector('.fleet-radar-sheet')?.scrollTo({ top: 0, behavior: 'smooth' });
                    },
                  },
                });
              })()
            : null,
          agent.runnable
            ? el('button', {
                className: `glass-chip${this.launchEngines.includes(agent.id) ? ' is-active' : ''}`,
                text: this.launchEngines.includes(agent.id) ? '已加入对比' : '加入对比',
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    if (this.launchEngines.includes(agent.id)) {
                      if (this.launchEngines.length > 1) {
                        this.launchEngines = this.launchEngines.filter((x) => x !== agent.id);
                      }
                    } else {
                      this.launchEngines = [...this.launchEngines, agent.id];
                    }
                    this.launchStrategy = 'fanout';
                    this.renderRadarDrawer();
                    this.renderLauncher();
                  },
                },
              })
            : null,
          agent.runnable
            ? el('button', {
                className: 'btn btn-ghost btn-xs',
                text: this.healthCheckingIds.has(agent.id) ? '测通中...' : '测通',
                title: `实时发送轻量探测请求验证 ${agent.name} 当前是否真正可用`,
                attrs: {
                  type: 'button',
                  disabled: this.healthCheckingIds.has(agent.id) || this.healthCheckAllBusy,
                },
                on: { click: () => void this.handleRunHealthCheck(agent.id) },
              })
            : null,
          el('button', {
            className: 'btn btn-ghost btn-xs',
            text: agent.hasApiKey ? '改 API/模型' : '配 API',
            title: '为该 Agent 绑定 OpenAI 兼容 API Base URL、Key 与模型',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.customAgentId = agent.id;
                this.customAgentName = agent.name;
                this.customAgentDriver = 'api-provider';
                this.customAgentBaseUrl = agent.apiBaseUrl || '';
                this.customAgentApiKey = '';
                this.customAgentModel = agent.defaultModel || '';
                this.customProbeModels = [];
                this.customProbeNotice = null;
                this.customFormOpen = true;
                this.renderRadarDrawer();
              },
            },
          }),
          agent.isCustom
            ? el('button', {
                className: 'btn btn-ghost btn-xs',
                text: '恢复默认',
                attrs: { type: 'button' },
                on: { click: () => void this.handleDeleteCustomAgent(agent.id) },
              })
            : null
        )
      );
    });

    let joinRoleForm: HTMLElement | null = null;
    if (this.radarJoinAgent && activeRun) {
      const targetAgent = this.radarJoinAgent;
      const roleChoices: Array<{
        key: string;
        label: string;
        preset: AgentRolePreset;
        kind: FleetWorkerRoleKind;
        defaultTitle: string;
      }> = [
        { key: 'research', label: '调研分析', preset: 'custom', kind: 'research', defaultTitle: '调研分析专员' },
        { key: 'commander', label: '总控与汇报', preset: 'commander', kind: 'research', defaultTitle: '总控与汇报官' },
        { key: 'architect', label: '架构与方案', preset: 'architect', kind: 'research', defaultTitle: '架构方案专家' },
        { key: 'backend', label: '后端/核心开发', preset: 'backend', kind: 'implement', defaultTitle: '核心开发工程师' },
        { key: 'frontend', label: '前端/页面设计', preset: 'frontend', kind: 'implement', defaultTitle: '前端交互工程师' },
        { key: 'ops', label: '实操/浏览器执行', preset: 'ops', kind: 'execute_ops', defaultTitle: '自动化实操专员' },
        { key: 'qa', label: '测试与核验 QA', preset: 'qa', kind: 'verify', defaultTitle: '质量核验 QA' },
        { key: 'reviewer', label: '材料/代码审查', preset: 'reviewer', kind: 'verify', defaultTitle: '合规与内容审查官' },
      ];

      const roleTitleInput = el('input', {
        className: 'text-input',
        attrs: {
          type: 'text',
          placeholder: '岗位名称（如：CCRC 材料核查员 / 漏洞审计员 / 周五汇报官）',
          value: this.radarJoinRoleTitle,
        },
        on: {
          input: (ev) => {
            this.radarJoinRoleTitle = (ev.target as HTMLInputElement).value;
          },
        },
      }) as HTMLInputElement;

      const objInput = el('input', {
        className: 'text-input',
        attrs: {
          type: 'text',
          placeholder: '首轮任务指令（留空则按该角色简短报到并待命；填写后立即开干）',
          value: this.radarJoinObjective,
        },
        on: {
          input: (ev) => {
            this.radarJoinObjective = (ev.target as HTMLInputElement).value;
          },
        },
      }) as HTMLInputElement;

      const confirmJoin = () => {
        if (!this.workspaceId || !activeRun || this.radarJoinSubmitting) return;
        const roleName = this.radarJoinRoleTitle.trim() || `${targetAgent.name} 协同专家`;
        const chosenModel = this.radarJoinModel;
        const customObj = this.radarJoinObjective.trim();
        const objective =
          customObj ||
          `你已被加入当前协同画布「${activeRun.title}」，担任「${roleName}」（引擎：${targetAgent.name}${chosenModel ? ` · ${chosenModel}` : ''}）。请用 1~2 句话按该岗位职责简短报到并进入待命状态，等待画布群发指令或后续任务，切勿擅自修改业务文件。`;
        this.radarJoinSubmitting = true;
        this.renderRadarDrawer();
        void this.api
          .spawnFleetWorker(this.workspaceId, activeRun.id, {
            role: roleName,
            title: `${roleName} · ${targetAgent.name}`,
            rolePreset: this.radarJoinRolePreset !== 'custom' ? this.radarJoinRolePreset : undefined,
            roleKind: this.radarJoinRoleKind,
            engineMode: targetAgent.id as SwarmEngineMode,
            model: chosenModel || undefined,
            pinnedEngine: true,
            objective,
          })
          .then((res) => {
            const idx = this.runs.findIndex((r) => r.id === res.run.id);
            if (idx >= 0) this.runs[idx] = res.run;
            this.subView = 'canvas';
            this.radarJoinAgent = null;
            this.radarJoinSubmitting = false;
            this.syncCounts();
            this.store.pushToast(
              'success',
              `已加入画布：${roleName} (${targetAgent.name})`,
              chosenModel ? `绑定模型 ${chosenModel}` : '已按所选角色进入当前自由画布'
            );
            this.renderBody();
            this.renderHeader();
            this.renderRadarDrawer();
          })
          .catch((err) => {
            this.radarJoinSubmitting = false;
            this.store.pushToast('error', `加入 ${targetAgent.name} 失败`, (err as Error).message);
            this.renderRadarDrawer();
          });
      };

      joinRoleForm = el(
        'div',
        { className: 'fleet-radar-join-panel' },
        el(
          'div',
          { className: 'fleet-radar-join-head' },
          el(
            'div',
            { className: 'inline-row' },
            el('strong', { text: `为「${targetAgent.name}」选择加入画布的角色` }),
            this.radarJoinModel
              ? el('span', { className: 'mini-badge is-accent', text: this.radarJoinModel })
              : null
          ),
          el('button', {
            className: 'btn btn-ghost btn-xs',
            text: '取消',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.radarJoinAgent = null;
                this.renderRadarDrawer();
              },
            },
          })
        ),
        el(
          'div',
          { className: 'fleet-radar-role-chips' },
          ...roleChoices.map((rc) => {
            const isSelected =
              this.radarJoinRolePreset === rc.preset && this.radarJoinRoleKind === rc.kind &&
              (this.radarJoinRoleTitle.includes(rc.defaultTitle) || this.radarJoinRoleTitle.includes(rc.label));
            return el('button', {
              className: `glass-chip${isSelected ? ' is-active' : ''}`,
              text: rc.label,
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.radarJoinRolePreset = rc.preset;
                  this.radarJoinRoleKind = rc.kind;
                  this.radarJoinRoleTitle = rc.defaultTitle;
                  this.renderRadarDrawer();
                },
              },
            });
          })
        ),
        el('div', { className: 'fleet-radar-join-inputs' }, roleTitleInput, objInput),
        el(
          'div',
          { className: 'inline-row' },
          el('button', {
            className: 'btn btn-primary btn-sm',
            text: this.radarJoinSubmitting ? '正在加入画布...' : '确认以此角色加入画布',
            attrs: { type: 'button', disabled: this.radarJoinSubmitting },
            on: { click: confirmJoin },
          }),
          el('span', { className: 'muted-xs', text: `目标画布：${activeRun.title}` })
        )
      );
    }

    let customForm: HTMLElement | null = null;
    if (this.customFormOpen) {
      const nameInput = el('input', {
        className: 'text-input',
        attrs: { type: 'text', placeholder: 'Agent 显示名称（如 DeepSeek CLI / 自定义本地助手）' },
      });
      nameInput.value = this.customAgentName;
      nameInput.addEventListener('input', () => {
        this.customAgentName = nameInput.value;
      });

      const driverSel = el(
        'select',
        {
          className: 'select-input',
          on: {
            change: (ev) => {
              this.customAgentDriver = (ev.target as HTMLSelectElement).value as 'generic-cli' | 'api-provider';
              this.renderRadarDrawer();
            },
          },
        },
        el('option', {
          text: '本机 CLI 命令',
          attrs: { value: 'generic-cli', selected: this.customAgentDriver === 'generic-cli' },
        }),
        el('option', {
          text: 'API Provider 模型',
          attrs: { value: 'api-provider', selected: this.customAgentDriver === 'api-provider' },
        })
      );

      const binInput = el('input', {
        className: 'text-input',
        attrs: {
          type: 'text',
          placeholder:
            this.customAgentDriver === 'generic-cli'
              ? '命令或路径（如 dsh / ollama / /usr/local/bin/my-agent）'
              : '默认模型名（如 gpt-4.1 / deepseek-reasoner / qwen-max）',
        },
      });
      binInput.value =
        this.customAgentDriver === 'generic-cli' ? this.customAgentBinary : this.customAgentModel;
      binInput.addEventListener('input', () => {
        if (this.customAgentDriver === 'generic-cli') this.customAgentBinary = binInput.value;
        else this.customAgentModel = binInput.value;
      });

      const argsInput = el('input', {
        className: 'text-input',
        attrs: { type: 'text', placeholder: 'CLI 参数模板（默认: -p {prompt}）' },
      });
      argsInput.value = this.customAgentArgs;
      argsInput.addEventListener('input', () => {
        this.customAgentArgs = argsInput.value;
      });

      const baseUrlInput = el('input', {
        className: 'text-input',
        attrs: { type: 'text', placeholder: 'API Base URL（如 https://api-maas.teleai.com.cn/v1）' },
      });
      baseUrlInput.value = this.customAgentBaseUrl;
      baseUrlInput.addEventListener('input', () => {
        this.customAgentBaseUrl = baseUrlInput.value;
      });

      const apiKeyInput = el('input', {
        className: 'text-input',
        attrs: { type: 'password', placeholder: 'API Key（留空则沿用已保存 Key）' },
      });
      apiKeyInput.value = this.customAgentApiKey;
      apiKeyInput.addEventListener('input', () => {
        this.customAgentApiKey = apiKeyInput.value;
      });

      const modelChoicesRow =
        this.customAgentDriver === 'api-provider' && this.customProbeModels.length > 0
          ? el(
              'div',
              { className: 'fleet-probe-models-row' },
              el('span', { className: 'muted-xs', text: `可用模型 (${this.customProbeModels.length}):` }),
              ...this.customProbeModels.slice(0, 16).map((m) =>
                el('button', {
                  className: `glass-chip${this.customAgentModel.trim() === m ? ' is-active' : ''}`,
                  text: m,
                  attrs: { type: 'button' },
                  on: {
                    click: () => {
                      this.customAgentModel = m;
                      this.renderRadarDrawer();
                    },
                  },
                })
              )
            )
          : null;

      const probeNoticeEl = this.customProbeNotice
        ? el('div', {
            className: `fleet-probe-notice ${this.customProbeNotice.ok ? 'is-ok' : 'is-err'}`,
            text: this.customProbeNotice.text,
          })
        : null;

      customForm = el(
        'div',
        { className: 'fleet-custom-agent-form' },
        el('div', { className: 'fleet-spawn-grid' }, nameInput, driverSel, binInput),
        this.customAgentDriver === 'generic-cli'
          ? argsInput
          : el('div', { className: 'fleet-spawn-grid' }, baseUrlInput, apiKeyInput),
        modelChoicesRow,
        probeNoticeEl,
        el(
          'div',
          { className: 'fleet-drawer-actions' },
          this.customAgentDriver === 'api-provider'
            ? el('button', {
                className: 'btn btn-secondary btn-xs',
                text: this.probingCustomModels ? '正在获取模型...' : '获取可用模型',
                attrs: { type: 'button', disabled: this.probingCustomModels || this.testingCustomApi },
                on: { click: () => void this.handleProbeCustomModels() },
              })
            : null,
          this.customAgentDriver === 'api-provider'
            ? el('button', {
                className: 'btn btn-secondary btn-xs',
                text: this.testingCustomApi ? '正在测试连接...' : '测试连接',
                attrs: { type: 'button', disabled: this.testingCustomApi || this.probingCustomModels },
                on: { click: () => void this.handleTestCustomApi() },
              })
            : null,
          el('button', {
            className: 'btn btn-ghost btn-xs',
            text: '取消',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.customFormOpen = false;
                this.customProbeNotice = null;
                this.renderRadarDrawer();
              },
            },
          }),
          el('button', {
            className: 'btn btn-primary btn-xs',
            text: this.savingCustomAgent ? '正在探测并保存...' : '保存并探测接入',
            attrs: { type: 'button', disabled: this.savingCustomAgent },
            on: { click: () => void this.handleSaveCustomAgent() },
          })
        )
      );
    }

    const sheetEl = el(
      'div',
      { className: 'fleet-radar-sheet' },
      el(
        'div',
        { className: 'fleet-drawer-head fleet-radar-sheet-head' },
        el(
          'div',
          { className: 'inline-row' },
          el('strong', { text: '本机 AI Agent 与 API 通道管理' }),
          el('span', {
            className: 'pill pill-subtle',
            text: `本机 CLI ${cliCount} · API 通道 ${apiCount} · 桌面端/待接入 ${detectedCount}${
              verifiedCount > 0 || issueCount > 0
                ? ` · 实测可用 ${verifiedCount} / 需修复 ${issueCount}`
                : ''
            }${scanClock ? ` · ${scanClock}` : ''}`,
          })
        ),
        el(
          'div',
          { className: 'inline-row' },
          el('button', {
            className: 'btn btn-secondary btn-xs',
            text: this.healthCheckAllBusy ? '正在体检全部 Agent...' : '一键体检全部 Agent',
            title: '并发实测全部可协同 CLI 与 API 通道，标出真正可用和需要登录/修复的 Agent',
            attrs: {
              type: 'button',
              disabled: this.healthCheckAllBusy || this.discoveryLoading,
            },
            on: { click: () => void this.handleRunHealthCheck() },
          }),
          customApiCount > 1
            ? el('button', {
                className: 'btn btn-ghost btn-xs',
                text: `重置 API 覆盖 (${customApiCount})`,
                title: '移除多余的 API 桥接覆盖（保留 TeleAgent），恢复本机真实 CLI 直连',
                attrs: { type: 'button', disabled: this.discoveryLoading },
                on: { click: () => void this.handleClearCustomOverrides(['teleagent']) },
              })
            : null,
          el('button', {
            className: 'btn btn-secondary btn-xs',
            text: this.discoveryLoading ? '正在扫描本机...' : '重新扫描本机',
            attrs: { type: 'button', disabled: this.discoveryLoading },
            on: { click: () => void this.loadDiscoveredAgents(true) },
          }),
          el('button', {
            className: `btn btn-primary btn-xs`,
            text: this.customFormOpen ? '收起自定义' : '+ 接入自定义 Agent',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.customFormOpen = !this.customFormOpen;
                this.renderRadarDrawer();
              },
            },
          }),
          el(
            'button',
            {
              className: 'btn btn-ghost btn-xs',
              title: '关闭（或按 Esc / 点击空白背景）',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.radarOpen = false;
                  this.renderRadarDrawer();
                  this.renderHeader();
                },
              },
            },
            svgIcon('close', 13),
            el('span', { text: '关闭' })
          )
        )
      ),
      el(
        'div',
        { className: 'fleet-radar-filter-row' },
        ...(
          [
            { id: 'ready', label: `全部可协同 (${cliCount + apiCount})` },
            { id: 'cli', label: `本机 CLI (${cliCount})` },
            { id: 'api', label: `API 通道 (${apiCount})` },
            { id: 'detected', label: `桌面端/待接入 (${detectedCount})` },
            { id: 'all', label: `全部 (${this.discoveredAgents.length})` },
          ] as Array<{ id: 'ready' | 'cli' | 'api' | 'detected' | 'all'; label: string }>
        ).map((tab) =>
          el('button', {
            className: `glass-chip${this.radarFilter === tab.id ? ' is-active' : ''}`,
            text: tab.label,
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.radarFilter = tab.id;
                this.renderRadarDrawer();
              },
            },
          })
        )
      ),
      joinRoleForm,
      customForm,
      visibleAgents.length > 0
        ? el('div', { className: 'fleet-radar-grid' }, ...cards)
        : el('div', {
            className: 'empty-hint',
            text: this.discoveryLoading
              ? '正在自动探测本机安装的 Claude Code / Codex / GPT / DeepSeek / 千问 / Cursor / WorkBuddy 等 AI 软件...'
              : '当前分类下暂无 Agent，可切换上方分类或点击「重新扫描本机」。',
          })
    );
    replaceContent(this.radarEl, sheetEl);
  }

  getActiveRunId(): string {
    return this.activeRunId;
  }

  renderTopbarSubTabs(): HTMLElement {
    const activeRun = this.getActiveRun();
    const attentionCount = this.collectAttentionItems().length;
    const runningWorkers = this.runs.reduce(
      (sum, r) => sum + r.workers.filter((w) => w.status === 'working' || w.status === 'queued').length,
      0
    );

    const motionLabEnabled = Boolean(
      (this.store as { isExtensionEnabled?: (id: string) => boolean }).isExtensionEnabled?.('motion-lab')
    );
    const subViewTabs: Array<{ id: FleetSubView; label: string; count?: number; warn?: boolean }> = [
      { id: 'canvas', label: '自由画布', count: activeRun?.workers.length || 0 },
      ...(activeRun?.strategy === 'arena'
        ? [{ id: 'arena-diff' as FleetSubView, label: '对比 Diff 审阅', count: activeRun.workers.length }]
        : []),
      { id: 'split', label: '分屏', count: activeRun?.workers.length || 0 },
      { id: 'kanban', label: '看板', count: runningWorkers > 0 ? runningWorkers : undefined },
      { id: 'inbox', label: '待板', count: attentionCount > 0 ? attentionCount : undefined, warn: attentionCount > 0 },
      { id: 'mailbox', label: '总线', count: activeRun?.mailbox.length || 0 },
      ...(motionLabEnabled
        ? [{ id: 'motion-lab' as FleetSubView, label: t('ext.motionLab'), count: 46 }]
        : []),
    ];

    return el(
      'div',
      { className: 'titlebar-fleet-tabs' },
      ...subViewTabs.map((t) =>
        el(
          'button',
          {
            className: `titlebar-seg-btn${this.subView === t.id ? ' is-active' : ''}${t.warn ? ' is-attention' : ''}`,
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.subView = t.id;
                if (t.id === 'canvas') {
                  // Default to full-width canvas with right inspector collapsed when entering Canvas view.
                  this.focusedWorkerId = '';
                }
                if (t.id === 'arena-diff' && activeRun) {
                  void this.loadArenaDiff(activeRun.id);
                }
                this.renderAll();
                this.onSubViewChanged?.();
              },
            },
          },
          el('span', { text: t.label }),
          t.count !== undefined && t.count > 0
            ? el('span', {
                className: `seg-count${t.warn ? ' seg-count-warn' : ''}`,
                text: String(t.count),
              })
            : null
        )
      )
    );
  }

  private formatShortRunTitle(raw: string, maxLen = 22): string {
    const clean = String(raw || '').replace(/\s+/g, ' ').trim();
    if (clean.length <= maxLen) return clean;
    return `${clean.slice(0, maxLen - 1)}…`;
  }

  private async handleSaveRunRename(run: FleetRun): Promise<void> {
    if (!this.workspaceId || this.savingRunRename) return;
    const nextTitle = this.renameRunDraft.trim();
    if (!nextTitle) {
      this.store.pushToast('warn', '任务名称不能为空', '请输入简短易辨识的任务名称。');
      return;
    }
    this.savingRunRename = true;
    this.renderHeader();
    try {
      const res = await this.api.renameFleetRun(this.workspaceId, run.id, nextTitle);
      const idx = this.runs.findIndex((r) => r.id === res.run.id);
      if (idx >= 0) this.runs[idx] = res.run;
      this.renamingRunId = '';
      this.renameRunDraft = '';
      this.syncCounts();
      this.store.pushToast('success', '任务已重命名', res.run.title);
    } catch (err) {
      this.store.pushToast('error', '重命名失败', (err as Error).message);
    } finally {
      this.savingRunRename = false;
      this.renderHeader();
    }
  }

  private renderHeader(): void {
    const activeRun = this.getActiveRun();

    const runSelect =
      activeRun && this.renamingRunId === activeRun.id
        ? (() => {
            const renameInput = el('input', {
              className: 'text-input input-xs fleet-run-rename-input',
              attrs: {
                type: 'text',
                maxlength: '36',
                placeholder: '输入自定义任务名称（建议 ≤ 20 字）',
              },
            });
            renameInput.value = this.renameRunDraft;
            renameInput.addEventListener('input', () => {
              this.renameRunDraft = renameInput.value;
            });
            renameInput.addEventListener('keydown', (ev) => {
              if (ev.key === 'Enter' && !ev.isComposing) {
                ev.preventDefault();
                void this.handleSaveRunRename(activeRun);
              } else if (ev.key === 'Escape') {
                this.renamingRunId = '';
                this.renameRunDraft = '';
                this.renderHeader();
              }
            });
            window.setTimeout(() => {
              if (renameInput.isConnected) {
                renameInput.focus();
                renameInput.select();
              }
            }, 0);
            return el(
              'div',
              { className: 'inline-row' },
              renameInput,
              el('button', {
                className: 'btn btn-primary btn-xs',
                text: this.savingRunRename ? '保存中...' : '保存',
                attrs: { type: 'button', disabled: this.savingRunRename },
                on: { click: () => void this.handleSaveRunRename(activeRun) },
              }),
              el('button', {
                className: 'btn btn-ghost btn-xs',
                text: '取消',
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    this.renamingRunId = '';
                    this.renameRunDraft = '';
                    this.renderHeader();
                  },
                },
              })
            );
          })()
        : this.runs.length > 0
        ? el(
            'div',
            { className: 'inline-row' },
            el(
              'select',
              {
                className: 'select-input fleet-run-select',
                title: activeRun ? activeRun.title : '切换协同任务',
                on: {
                  change: (ev) => {
                    this.activeRunId = (ev.target as HTMLSelectElement).value;
                    this.focusedWorkerId = '';
                    this.renamingRunId = '';
                    this.renderAll();
                  },
                },
              },
              ...this.runs.map((r) =>
                el('option', {
                  text: `${this.formatShortRunTitle(r.title, 22)} (${r.workers.length})`,
                  title: r.title,
                  attrs: { value: r.id, selected: r.id === activeRun?.id },
                })
              )
            ),
            activeRun
              ? el(
                  'button',
                  {
                    className: 'btn btn-ghost btn-xs',
                    title: '重命名当前任务',
                    attrs: { type: 'button' },
                    on: {
                      click: () => {
                        this.renamingRunId = activeRun.id;
                        this.renameRunDraft = activeRun.title;
                        this.renderHeader();
                      },
                    },
                  },
                  svgIcon('edit', 12)
                )
              : null
          )
        : el('span', { className: 'muted-xs', text: '尚无协同任务' });

    const densityControls =
      this.subView === 'split' && activeRun && activeRun.workers.length > 0
        ? el(
            'div',
            { className: 'inline-row' },
            ...(
              [
                { id: '2col', label: '2栏' },
                { id: '4grid', label: '4宫格' },
                { id: 'focus', label: '聚焦' },
              ] as Array<{ id: SplitDensity; label: string }>
            ).map((d) =>
              el('button', {
                className: `glass-chip${this.splitDensity === d.id ? ' is-active' : ''}`,
                text: d.label,
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    this.splitDensity = d.id;
                    this.renderAll();
                  },
                },
              })
            )
          )
        : null;

    // Compact 1-Pill Collapsible Telemetry Popover (replaces the old 2-3 row grey token pill wall!)
    const telemetryPill =
      this.telemetry && this.telemetry.totalWorkers > 0
        ? el(
            'details',
            { className: 'fleet-tel-popover-wrap' },
            el(
              'summary',
              {
                className: `fleet-tel-summary-pill${
                  this.telemetry.stalledWorkerIds.length > 0 ? ' has-warn' : ''
                }`,
                title: '点击查看按引擎拆分的 Token 与轮次明细',
              },
              el('span', {
                text: `${this.telemetry.totalTurns} 轮 · ${formatTokens(this.telemetry.totalEstTokens)} · ${
                  formatDur(this.telemetry.totalDurationMs) || '0ms'
                }`,
              }),
              this.telemetry.stalledWorkerIds.length > 0
                ? el('span', {
                    className: 'fleet-tel-warn-dot',
                    title: `疑似卡顿 ${this.telemetry.stalledWorkerIds.length} 个`,
                  })
                : null,
              svgIcon('chevronDown', 11)
            ),
            el(
              'div',
              { className: 'fleet-tel-popover-card' },
              el(
                'div',
                { className: 'fleet-tel-pop-head' },
                el('strong', { text: '本次任务 Token 与引擎明细' }),
                el('span', {
                  className: 'muted-xs',
                  text: `共 ${this.telemetry.totalWorkers} 位 Agent`,
                })
              ),
              ...this.telemetry.byEngine.map((eng) =>
                el(
                  'div',
                  { className: 'fleet-tel-pop-row' },
                  el('span', { className: 'fleet-tel-pop-eng', text: eng.engineMode.toUpperCase() }),
                  el('span', { className: 'muted-xs', text: `${eng.turnCount} 轮` }),
                  el('span', { className: 'fleet-tel-pop-tok', text: formatTokens(eng.estTokens) })
                )
              ),
              this.telemetry.stalledWorkerIds.length > 0
                ? el('div', {
                    className: 'fleet-tel-stall',
                    text: `疑似卡顿 ${this.telemetry.stalledWorkerIds.length} 个 Agent`,
                  })
                : null
            )
          )
        : null;

    const canCritique =
      Boolean(activeRun) &&
      activeRun!.workers.filter((w) => !w.isCoordinator && (w.status === 'done' || w.status === 'idle')).length >= 2;

    // Compact "更多 ▾" menu for low-frequency run actions (keeps topbar crisp & single-line!)
    const moreMenu = activeRun
      ? el(
          'details',
          { className: 'fleet-more-menu' },
          el(
            'summary',
            { className: 'btn btn-ghost btn-sm fleet-more-trigger', title: '更多任务操作' },
            el('span', { text: '更多' }),
            svgIcon('chevronDown', 12)
          ),
          el(
            'div',
            { className: 'fleet-more-dropdown' },
            el(
              'button',
              {
                className: 'fleet-more-item',
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    this.spawnOpen = !this.spawnOpen;
                    this.launcherOpen = false;
                    this.renderAll();
                  },
                },
              },
              svgIcon('bot', 13),
              el('span', { text: '追加 Worker' })
            ),
            canCritique
              ? el(
                  'button',
                  {
                    className: 'fleet-more-item',
                    attrs: { type: 'button', disabled: this.critiquing },
                    on: { click: () => void this.handleCrossCritique(activeRun) },
                  },
                  svgIcon('sliders', 13),
                  el('span', { text: this.critiquing ? '互评派发中...' : '发起交叉互评' })
                )
              : null,
            activeRun.workers.length > 0
              ? el(
                  'button',
                  {
                    className: 'fleet-more-item',
                    attrs: { type: 'button', disabled: this.synthesizing },
                    on: { click: () => void this.handleSynthesize(activeRun) },
                  },
                  svgIcon('spark', 13),
                  el('span', { text: this.synthesizing ? '汇总中...' : 'Coordinator 汇总成果' })
                )
              : null,
            activeRun.workers.length > 0
              ? el(
                  'button',
                  {
                    className: 'fleet-more-item',
                    attrs: { type: 'button' },
                    on: { click: () => void this.handleSaveRunAsWorkflow(activeRun) },
                  },
                  svgIcon('workflow', 13),
                  el('span', { text: '存为自动化工作流' })
                )
              : null,
            activeRun.workers.length > 0
              ? el(
                  'button',
                  {
                    className: 'fleet-more-item',
                    attrs: { type: 'button', disabled: this.exportingNote },
                    on: { click: () => void this.handleExportRunToNote(activeRun) },
                  },
                  svgIcon('fileText', 13),
                  el('span', { text: this.exportingNote ? '沉淀中...' : '沉淀为工作区笔记' })
                )
              : null,
            el('div', { className: 'fleet-more-sep' }),
            el(
              'button',
              {
                className: 'fleet-more-item is-danger',
                attrs: { type: 'button' },
                on: {
                  click: async () => {
                    if (!this.workspaceId) return;
                    await this.api.deleteFleetRun(this.workspaceId, activeRun.id);
                    await this.refresh();
                  },
                },
              },
              svgIcon('trash', 13),
              el('span', { text: '删除当前任务' })
            )
          )
        )
      : null;

    replaceContent(
      this.headerEl,
      el(
        'div',
        { className: 'fleet-topbar-row fleet-compact-bar' },
        el(
          'div',
          { className: 'inline-row' },
          runSelect,
          telemetryPill,
          activeRun?.worktreeIsolated
            ? el('span', { className: 'pill pill-worktree', text: 'Worktree' })
            : null,
          densityControls
        ),
        el(
          'div',
          { className: 'inline-row' },
          activeRun && activeRun.workers.some((w) => w.status === 'aborted' || w.status === 'failed')
            ? el(
                'button',
                {
                  className: 'btn btn-secondary btn-sm',
                  title: '恢复并重试当前任务中所有中断或失败的 Agent',
                  attrs: { type: 'button' },
                  on: {
                    click: async () => {
                      if (!this.workspaceId) return;
                      const targets = activeRun.workers.filter(
                        (w) => w.status === 'aborted' || w.status === 'failed'
                      );
                      for (const w of targets) {
                        await this.api.retryFleetWorker(this.workspaceId, activeRun.id, w.id).catch(() => {});
                      }
                      this.store.pushToast('success', '已批量重试中断/失败 Agent', `共重新派发 ${targets.length} 位 Agent`);
                      await this.refresh();
                    },
                  },
                },
                svgIcon('refresh', 13),
                el('span', {
                  text: `重试中断 (${
                    activeRun.workers.filter((w) => w.status === 'aborted' || w.status === 'failed').length
                  })`,
                })
              )
            : null,
          el(
            'button',
            {
              className: `btn btn-secondary btn-sm${this.historyModalOpen ? ' is-active' : ''}`,
              title: '读取 Antigravity / Claude Code / Codex / WorkBuddy 项目历史，选定项目一键组建多 Agent 续跑',
              attrs: { type: 'button' },
              on: {
                click: () => this.openHistoryModal(false),
              },
            },
            svgIcon('history', 13),
            el('span', { text: '项目历史续跑' })
          ),
          el(
            'button',
            {
              className: `btn btn-secondary btn-sm${this.radarOpen ? ' is-active' : ''}`,
              title: '自动探测本机所有已安装 AI 软件与 CLI 并接入协同',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.radarOpen = !this.radarOpen;
                  if (this.radarOpen) {
                    this.launcherOpen = false;
                    this.spawnOpen = false;
                    if (this.discoveredAgents.length === 0) {
                      void this.loadDiscoveredAgents(false);
                    }
                  }
                  this.renderAll();
                },
              },
            },
            svgIcon('radar', 13),
            el('span', {
              text: (() => {
                if (this.discoveryLoading) return '正在扫描本机...';
                if (this.discoveredAgents.length === 0) return 'Agent 管理';
                const cliN = this.discoveredAgents.filter((a) => a.tier === 'cli-ready').length;
                const apiN = this.discoveredAgents.filter((a) => a.tier === 'api-ready').length;
                return apiN > 0 ? `Agent 管理 (${cliN} CLI · ${apiN} API)` : `本机 CLI (${cliN})`;
              })(),
            })
          ),
          el(
            'button',
            {
              className: `btn ${this.launcherOpen && this.launchStrategy === 'arena' ? 'btn-primary' : 'btn-secondary'} btn-sm`,
              attrs: { type: 'button', title: '多模型在独立 Git Worktree 中并行实现，支持并排 Diff 审阅与采纳合并' },
              on: {
                click: () => {
                  const openingArena = !(this.launcherOpen && this.launchStrategy === 'arena');
                  this.launcherOpen = openingArena;
                  if (openingArena) {
                    this.launchStrategy = 'arena';
                    this.launchWorktree = true;
                  }
                  this.spawnOpen = false;
                  this.radarOpen = false;
                  this.renderAll();
                },
              },
            },
            svgIcon('diff', 13),
            el('span', { text: '多模型对比' })
          ),
          el(
            'button',
            {
              className: `btn ${this.launcherOpen && this.launchStrategy !== 'arena' ? 'btn-secondary' : 'btn-primary'} btn-sm`,
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.launcherOpen = !this.launcherOpen;
                  if (this.launcherOpen) {
                    this.applyDefaultBrowserControlFromCapabilities();
                  }
                  this.spawnOpen = false;
                  this.radarOpen = false;
                  this.renderAll();
                },
              },
            },
            svgIcon('plus', 13),
            el('span', { text: this.launcherOpen ? '收起' : '新建任务' })
          ),
          moreMenu
        )
      ),
      el('div', { className: 'fleet-subtabs-strip' }, this.renderTopbarSubTabs())
    );
    this.onSubViewChanged?.();
  }

  private renderFleetEnvironmentPanel(): HTMLElement {
    const caps = this.fleetCapabilities;
    const badge = (ok: boolean, text: string) =>
      el('span', { className: `fleet-env-badge ${ok ? 'is-ok' : 'is-warn'}`, text });

    const browserBadge = caps
      ? badge(caps.browser.ready, caps.browser.ready ? '就绪' : '未检测到 Chrome')
      : el('span', { className: 'fleet-env-badge is-warn', text: '检测中...' });
    const desktopBadge = caps
      ? badge(caps.desktopDriver.ready, caps.desktopDriver.ready ? '就绪' : '需辅助功能权限')
      : el('span', { className: 'fleet-env-badge is-warn', text: '检测中...' });
    const egoBadge = caps
      ? badge(caps.egoBrowser.ready, caps.egoBrowser.ready ? 'Ego Space 就绪' : '未检测到 ego-browser')
      : el('span', { className: 'fleet-env-badge is-warn', text: '检测中...' });
    const vaultBadge = caps
      ? caps.vault.exists && caps.vault.unlocked
        ? badge(caps.vault.entryCount > 0, `凭据库 ${caps.vault.entryCount} 条`)
        : el('span', { className: 'fleet-env-badge is-warn', text: '凭据库未就绪' })
      : el('span', { className: 'fleet-env-badge is-warn', text: '检测中...' });

    const browserProfileOptions: Array<{ id: 'auto' | 'isolated' | 'shared-cdp' | 'ego-space' | 'off'; label: string; desc: string }> = [
      { id: 'auto', label: '自动优先已登录会话', desc: '优先使用 Ego Space 复用登录态，未安装则回落 CDP 隔离模式' },
      { id: 'ego-space', label: 'Ego Space', desc: '强制使用 ego-browser TaskSpace 复用已登录浏览器会话' },
      { id: 'isolated', label: '隔离全新浏览器', desc: '每次启动全新 Chromium CDP 隔离实例' },
      { id: 'shared-cdp', label: '共享 CDP', desc: '复用外部已启动的 Chrome 调试端口' },
      { id: 'off', label: '关闭', desc: '不启用浏览器控制' },
    ];

    const isolationOptions: Array<{ id: 'none' | 'worktree' | 'sandbox'; label: string; desc: string }> = [
      { id: 'none', label: '无隔离', desc: '直接在当前工作区执行（最快，适合只读调研）' },
      { id: 'worktree', label: 'Git Worktree', desc: '每个 Worker 独立分支副本，互不踩踏' },
      { id: 'sandbox', label: '独立沙箱', desc: '容器级隔离，需配置沙箱镜像' },
    ];

    return el(
      'div',
      { className: 'fleet-charter-section fleet-env-section' },
      el('div', { className: 'fleet-charter-sec-head' }, el('strong', { text: 'Fleet 运行环境（观战与接管前置能力）' })),
      el(
        'div',
        { className: 'fleet-option-row' },
        el(
          'button',
          {
            className: `glass-chip${this.launchBrowserControl ? ' is-active' : ''}`,
            text: this.launchBrowserControl ? '启用内置浏览器: 开' : '启用内置浏览器: 关',
            title: 'Worker 使用内置 Chromium CDP 通道执行网页任务；画布悬停可实时观战、一键接管',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.launchBrowserControl = !this.launchBrowserControl;
                this.launchBrowserControlTouched = true;
                this.renderLauncher();
              },
            },
          },
          browserBadge
        ),
        el(
          'button',
          {
            className: `glass-chip${this.launchDesktopDriver ? ' is-active' : ''}`,
            text: this.launchDesktopDriver ? '启用后台桌面操控: 开' : '启用后台桌面操控: 关',
            title: '允许 Worker 在后台直接操控本机桌面（截屏分析、GUI 自动化）',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.launchDesktopDriver = !this.launchDesktopDriver;
                this.renderLauncher();
              },
            },
          },
          desktopBadge
        ),
        el(
          'button',
          {
            className: `glass-chip${this.launchVaultAutofill ? ' is-active' : ''}`,
            text: this.launchVaultAutofill ? '允许 VeloVault 安全盲填: 开' : '允许 VeloVault 安全盲填: 关',
            title: '允许 Worker 通过 VeloVault 零知识凭据库盲填登录页（域名强校验 + 高危人工审批）',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.launchVaultAutofill = !this.launchVaultAutofill;
                this.renderLauncher();
              },
            },
          },
          vaultBadge
        )
      ),
      el(
        'div',
        { className: 'fleet-option-row' },
        el('span', { className: 'muted-xs', text: '隔离模式:' }),
        ...isolationOptions.map((opt) =>
          el('button', {
            className: `glass-chip${this.launchIsolationMode === opt.id ? ' is-active' : ''}`,
            text: opt.label,
            title: opt.desc,
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.launchIsolationMode = opt.id;
                this.renderLauncher();
              },
            },
          })
        ),
        this.launchIsolationMode === 'sandbox'
          ? el('span', { className: 'fleet-env-badge is-warn', text: '沙箱镜像未配置' })
          : null
      ),
      el(
        'div',
        { className: 'fleet-option-row' },
        el('span', { className: 'muted-xs', text: '浏览器模式:' }),
        ...browserProfileOptions.map((opt) =>
          el('button', {
            className: `glass-chip${this.launchBrowserProfileMode === opt.id ? ' is-active' : ''}`,
            text: opt.label,
            title: opt.desc,
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.launchBrowserProfileMode = opt.id;
                this.renderLauncher();
              },
            },
          })
        ),
        egoBadge
      )
    );
  }

  private renderLauncher(): void {
    const show = this.launcherOpen;
    this.launcherEl.classList.toggle('hidden', !show);
    if (!show) {
      replaceContent(this.launcherEl);
      return;
    }
    if (!this.fleetTemplatesLoaded) {
      void this.loadFleetTemplates();
    }
    if (!this.fleetCapabilities) {
      void this.loadFleetCapabilities();
    }

    const titleInput = el('input', {
      className: 'text-input input-sm',
      attrs: { type: 'text', placeholder: '任务名称（可选，留空将按目标自动生成）' },
    });
    titleInput.value = this.launchTitle;
    titleInput.addEventListener('input', () => {
      this.launchTitle = titleInput.value;
    });

    const isSimpleMode = this.launchFormMode === 'simple';
    const objInput = el('textarea', {
      className: 'textarea-input fleet-launch-textarea',
      attrs: {
        rows: isSimpleMode ? 6 : 3,
        placeholder: isSimpleMode
          ? '直接说明想让 Agent 完成什么目标（Cmd+Enter 发送）。\n例：先分析当前仓库的测试覆盖缺口，再用两个模型并行补齐边界单测并对比 Diff...'
          : '写清最终要达成的目标（Cmd+Enter 发送）。例：排查构建体积瓶颈、拆分首屏异步模块并跑通全量测试验证...',
      },
    });
    objInput.value = this.launchObjective;
    objInput.addEventListener('input', () => {
      this.launchObjective = objInput.value;
    });
    objInput.addEventListener('keydown', (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
        ev.preventDefault();
        void this.handleCreateRun();
      }
    });

    const descInput = el('textarea', {
      className: 'textarea-input',
      attrs: {
        rows: 3,
        placeholder: '任务背景、操作对象、靶场地址或现状说明（可选，供总指挥与全体子 Agent 共享背景）...',
      },
    });
    descInput.value = this.launchDescription;
    descInput.addEventListener('input', () => {
      this.launchDescription = descInput.value;
    });

    const delivInput = el('textarea', {
      className: 'textarea-input',
      attrs: {
        rows: 3,
        placeholder:
          '每行一条最终可核验的交付物或验收标准（总指挥结项前逐条核验，无实证不许盖章）：\n- 产出 reports/result.md 含实测来源\n- 自动化单测全部通过',
      },
    });
    delivInput.value = this.launchDeliverablesText;
    delivInput.addEventListener('input', () => {
      this.launchDeliverablesText = delivInput.value;
    });

    const refInput = el('input', {
      className: 'text-input input-xs',
      attrs: { type: 'text', placeholder: '添加参考文件/目录绝对路径（如 /path/to/spec.md），回车挂载' },
    });
    refInput.value = this.launchRefFileInput;
    refInput.addEventListener('input', () => {
      this.launchRefFileInput = refInput.value;
    });
    const pushRefFile = () => {
      const p = this.launchRefFileInput.trim();
      if (!p) return;
      if (!this.launchRefFiles.includes(p)) this.launchRefFiles = [...this.launchRefFiles, p];
      this.launchRefFileInput = '';
      this.renderLauncher();
    };
    refInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        pushRefFile();
      }
    });

    const QUICK_REDLINES: FleetConstraintRule[] = [
      { type: 'deny', text: '调研阶段禁止擅自执行下载、安装、删改文件等副作用操作，必须先经总指挥向人类拍板' },
      { type: 'deny', text: '禁止编造未实测验证的 URL、数据或验收结果' },
      { type: 'deny', text: '严禁触碰授权白名单以外的任何主机、端口或生产环境' },
      { type: 'allow', text: '仅操作当前工作区及任务令明确挂载的参考目录' },
    ];

    const newRuleTypeSel = el(
      'select',
      {
        className: 'select-input input-xs',
        on: {
          change: (ev) => {
            this.launchNewConstraintType = (ev.target as HTMLSelectElement).value as 'allow' | 'deny';
          },
        },
      },
      el('option', { text: 'DENY 禁止红线', attrs: { value: 'deny', selected: this.launchNewConstraintType === 'deny' } }),
      el('option', { text: 'ALLOW 允许范围', attrs: { value: 'allow', selected: this.launchNewConstraintType === 'allow' } })
    );
    const newRuleInput = el('input', {
      className: 'text-input input-xs',
      attrs: { type: 'text', placeholder: '输入具体自包含规则（例如：仅测试 127.0.0.1:8080 / 禁止修改 src/core）' },
    });
    newRuleInput.value = this.launchNewConstraintText;
    newRuleInput.addEventListener('input', () => {
      this.launchNewConstraintText = newRuleInput.value;
    });
    const addCustomRule = () => {
      const text = this.launchNewConstraintText.trim();
      if (!text) return;
      this.launchConstraints = [...this.launchConstraints, { type: this.launchNewConstraintType, text }];
      this.launchNewConstraintText = '';
      this.renderLauncher();
    };
    newRuleInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        addCustomRule();
      }
    });

    const templateBar = el(
      'div',
      { className: 'fleet-charter-section' },
      el(
        'div',
        { className: 'fleet-charter-sec-head' },
        el('strong', { text: '场景任务令模板' }),
        el('button', {
          className: 'btn btn-ghost btn-xs',
          text: this.saveTemplateOpen ? '收起保存' : '+ 另存当前为模板',
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.saveTemplateOpen = !this.saveTemplateOpen;
              this.renderLauncher();
            },
          },
        })
      ),
      el(
        'div',
        { className: 'fleet-option-row' },
        ...this.fleetTemplates.map((tpl) =>
          el(
            'div',
            { className: 'inline-row' },
            el('button', {
              className: `glass-chip${this.launchTemplateId === tpl.id ? ' is-active' : ''}`,
              text: tpl.name,
              title: `${tpl.category} · ${tpl.description || tpl.objective}`,
              attrs: { type: 'button' },
              on: { click: () => this.applyMissionTemplate(tpl) },
            }),
            !tpl.isBuiltin
              ? el('button', {
                  className: 'btn btn-ghost btn-xs',
                  text: '×',
                  title: '删除自定义模板',
                  attrs: { type: 'button' },
                  on: {
                    click: async () => {
                      const res = await this.api.deleteFleetTemplate(tpl.id);
                      this.fleetTemplates = res.templates || [];
                      if (this.launchTemplateId === tpl.id) this.launchTemplateId = '';
                      this.renderLauncher();
                    },
                  },
                })
              : null
          )
        )
      ),
      this.saveTemplateOpen
        ? (() => {
            const tplNameIn = el('input', {
              className: 'text-input input-xs',
              attrs: { type: 'text', placeholder: '输入自定义模板名称（如：每周竞品采集模板）' },
            });
            tplNameIn.value = this.saveTemplateName;
            tplNameIn.addEventListener('input', () => {
              this.saveTemplateName = tplNameIn.value;
            });
            return el(
              'div',
              { className: 'inline-row' },
              tplNameIn,
              el('button', {
                className: 'btn btn-primary btn-xs',
                text: '保存模板',
                attrs: { type: 'button' },
                on: {
                  click: async () => {
                    const name = this.saveTemplateName.trim();
                    const objective = this.launchObjective.trim();
                    if (!name || !objective) {
                      this.store.pushToast('warn', '请先填写模板名称与任务目标', '保存自定义模板需要填写模板名称与核心目标。');
                      return;
                    }
                    const res = await this.api.saveFleetTemplate({
                      name,
                      objective,
                      description: this.launchDescription.trim() || undefined,
                      deliverables: this.launchDeliverablesText
                        .split(/\r?\n/)
                        .map((s) => s.replace(/^[-*\d.)\s]+/, '').trim())
                        .filter(Boolean),
                      constraints: this.launchConstraints,
                      verifierRequired: this.launchVerifierRequired,
                      timeoutMinutes: Math.floor(Number(this.launchTimeoutMinutes) || 0) || undefined,
                      maxCoordinatorWakes: Math.floor(Number(this.launchMaxWakes) || 12),
                    });
                    this.fleetTemplates = res.templates || [];
                    this.launchTemplateId = res.template.id;
                    this.saveTemplateName = '';
                    this.saveTemplateOpen = false;
                    this.store.pushToast('success', '已保存任务令模板', res.template.name);
                    this.renderLauncher();
                  },
                },
              })
            );
          })()
        : null
    );

    const strategyChips = STRATEGY_META.map((s) =>
      el('button', {
        className: `glass-chip${this.launchStrategy === s.id ? ' is-active' : ''}`,
        text: s.label,
        title: s.desc,
        attrs: { type: 'button' },
        on: {
          click: () => {
            this.launchStrategy = s.id;
            this.renderLauncher();
          },
        },
      })
    );

    const selectableRunnable = this.getSelectableEngines().filter((e) => e.runnable);
    const failoverRow =
      selectableRunnable.length > 1
        ? el(
            'div',
            { className: 'fleet-charter-subsection' },
            el('div', {
              className: 'muted-xs',
              text: '引擎故障转移链（主力遇验证/额度受限时按顺序自动接力，点击增删）：',
            }),
            el(
              'div',
              { className: 'fleet-option-row' },
              ...selectableRunnable
                .filter((e) => e.id !== this.launchSquadEngine)
                .slice(0, 7)
                .map((eng) => {
                  const idx = this.launchFallbackEngines.indexOf(eng.id);
                  const active = idx >= 0;
                  return el('button', {
                    className: `glass-chip${active ? ' is-active' : ''}`,
                    text: active ? `备用 ${idx + 1} · ${eng.label}` : `+ ${eng.label}`,
                    attrs: { type: 'button' },
                    on: {
                      click: () => {
                        if (active) {
                          this.launchFallbackEngines = this.launchFallbackEngines.filter((x) => x !== eng.id);
                        } else {
                          this.launchFallbackEngines = [...this.launchFallbackEngines, eng.id];
                        }
                        this.renderLauncher();
                      },
                    },
                  });
                })
            )
          )
        : null;

    let extraSelector: HTMLElement | null = null;
    if (this.launchStrategy === 'coordinator') {
      extraSelector = el(
        'div',
        { className: 'fleet-squad-config' },
        el(
          'div',
          { className: 'fleet-option-row' },
          el('span', { className: 'muted-xs', text: '子 Agent 算力模式:' }),
          el('button', {
            className: `glass-chip${!this.launchLockSameEngine ? ' is-active' : ''}`,
            text: '智能异构编队（推荐 · 按岗配最合适 Agent）',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.launchLockSameEngine = false;
                this.renderLauncher();
              },
            },
          }),
          el('button', {
            className: `glass-chip${this.launchLockSameEngine ? ' is-active' : ''}`,
            text: '锁定单一引擎',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.launchLockSameEngine = true;
                this.renderLauncher();
              },
            },
          })
        ),
        el(
          'div',
          { className: 'fleet-option-row' },
          el('span', {
            className: 'muted-xs',
            text: this.launchLockSameEngine ? '全队主力引擎:' : '总指挥主控引擎:',
          }),
          ...selectableRunnable.slice(0, 8).map((eng) =>
            el('button', {
              className: `glass-chip${this.launchSquadEngine === eng.id ? ' is-active' : ''}`,
              text: eng.label,
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.launchSquadEngine = eng.id;
                  this.launchFallbackEngines = this.launchFallbackEngines.filter((x) => x !== eng.id);
                  this.renderLauncher();
                },
              },
            })
          )
        ),
        failoverRow
      );
    } else if (this.launchStrategy === 'role-squad') {
      const selectableEngines = this.getSelectableEngines();
      extraSelector = el(
        'div',
        { className: 'fleet-squad-config' },
        el(
          'div',
          { className: 'fleet-option-row' },
          el('span', { className: 'muted-xs', text: '主力算力引擎 (同引擎多角色):' }),
          ...selectableEngines.slice(0, 8).map((eng) =>
            el('button', {
              className: `glass-chip${this.launchSquadEngine === eng.id ? ' is-active' : ''}${!eng.runnable ? ' is-muted' : ''}`,
              text: eng.label,
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.launchSquadEngine = eng.id;
                  this.renderLauncher();
                },
              },
            })
          )
        ),
        failoverRow
      );
    } else if (this.launchStrategy === 'arena') {
      const selectableEngines = this.getSelectableEngines();
      extraSelector = el(
        'div',
        { className: 'fleet-squad-config' },
        el(
          'div',
          { className: 'fleet-option-row' },
          el('span', { className: 'muted-xs', text: '对比候选引擎 (多选 2-4 个，自动隔离 Git Worktree):' }),
          ...selectableEngines.slice(0, 10).map((eng) => {
            const active = this.launchEngines.includes(eng.id);
            return el('button', {
              className: `glass-chip${active ? ' is-active' : ''}${!eng.runnable ? ' is-muted' : ''}`,
              text: eng.runnable ? eng.label : `${eng.label} (仅发现)`,
              attrs: { type: 'button' },
              on: {
                click: () => {
                  if (active && this.launchEngines.length > 2) {
                    this.launchEngines = this.launchEngines.filter((x) => x !== eng.id);
                  } else if (!active && this.launchEngines.length < 4) {
                    this.launchEngines = [...this.launchEngines, eng.id];
                  }
                  this.renderLauncher();
                },
              },
            });
          })
        ),
        el('div', {
          className: 'muted-xs',
          text: '每个候选引擎在独立 Git Worktree 中独立实现；完成后可在「对比 Diff 审阅」逐文件对比、行内批注修订并采纳合并（合并前自动创建快照）。',
        })
      );
    } else if (this.launchStrategy === 'fanout') {
      const selectableEngines = this.getSelectableEngines();
      extraSelector = el(
        'div',
        { className: 'fleet-option-row' },
        el('span', { className: 'muted-xs', text: '并行引擎 (多选):' }),
        ...selectableEngines.slice(0, 10).map((eng) => {
          const active = this.launchEngines.includes(eng.id);
          return el('button', {
            className: `glass-chip${active ? ' is-active' : ''}${!eng.runnable ? ' is-muted' : ''}`,
            text: eng.runnable ? eng.label : `${eng.label} (仅发现)`,
            attrs: { type: 'button' },
            on: {
              click: () => {
                if (active && this.launchEngines.length > 1) {
                  this.launchEngines = this.launchEngines.filter((x) => x !== eng.id);
                } else if (!active) {
                  this.launchEngines = [...this.launchEngines, eng.id];
                }
                this.renderLauncher();
              },
            },
          });
        })
      );
    } else if (this.launchStrategy === 'bots') {
      extraSelector = el(
        'div',
        { className: 'fleet-option-row' },
        el('span', {
          className: 'muted-xs',
          text:
            this.bots.length > 0
              ? '选择参与助手 (留空则全部参与):'
              : '未配置自定义助手，将自动启用双角色协同',
        }),
        ...this.bots.slice(0, 8).map((b) => {
          const active = this.launchBotIds.includes(b.id);
          return el('button', {
            className: `glass-chip${active ? ' is-active' : ''}`,
            text: b.name,
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.launchBotIds = active
                  ? this.launchBotIds.filter((x) => x !== b.id)
                  : [...this.launchBotIds, b.id];
                this.renderLauncher();
              },
            },
          });
        })
      );
    }

    const historySection =
      this.runs.length > 0
        ? el(
            'div',
            { className: 'fleet-charter-section' },
            el('strong', { text: '关联历史任务（只读继承已核实结论，最多 5 个）' }),
            el(
              'div',
              { className: 'fleet-option-row' },
              ...this.runs.slice(0, 8).map((r) => {
                const selected = this.launchSourceRunIds.includes(r.id);
                return el('button', {
                  className: `glass-chip${selected ? ' is-active' : ''}`,
                  title: r.objective,
                  attrs: { type: 'button' },
                  on: {
                    click: () => {
                      if (selected) {
                        this.launchSourceRunIds = this.launchSourceRunIds.filter((id) => id !== r.id);
                      } else if (this.launchSourceRunIds.length < 5) {
                        this.launchSourceRunIds = [...this.launchSourceRunIds, r.id];
                      }
                      this.renderLauncher();
                    },
                  },
                },
                selected ? svgIcon('check', 10) : null,
                el('span', { text: r.title.slice(0, 26) }));
              })
            )
          )
        : null;

    const timeoutInput = el('input', {
      className: 'text-input input-xs',
      attrs: { type: 'number', min: '0', max: '480', placeholder: '留空=不限时' },
    });
    timeoutInput.value = this.launchTimeoutMinutes;
    timeoutInput.addEventListener('input', () => {
      this.launchTimeoutMinutes = timeoutInput.value;
    });

    const maxWakesInput = el('input', {
      className: 'text-input input-xs',
      attrs: { type: 'number', min: '4', max: '60', placeholder: '默认 24' },
    });
    maxWakesInput.value = this.launchMaxWakes;
    maxWakesInput.addEventListener('input', () => {
      this.launchMaxWakes = maxWakesInput.value;
    });

    const prevDrawerScroll =
      this.launcherEl.querySelector<HTMLElement>('.fleet-charter-body')?.scrollTop ?? 0;

    const setFormMode = (mode: 'simple' | 'complex') => {
      if (this.launchFormMode === mode) return;
      this.launchFormMode = mode;
      try {
        localStorage.setItem('veloswarm.launchFormMode', mode);
      } catch {
        // ignore storage restrictions
      }
      if (mode === 'simple') {
        this.launchStrategy = 'coordinator';
      }
      this.renderLauncher();
    };

    const modeSwitchEl = el(
      'div',
      { className: 'fleet-charter-mode-switch', attrs: { role: 'tablist' } },
      el('button', {
        className: `fleet-charter-mode-btn${isSimpleMode ? ' is-active' : ''}`,
        text: '简单任务',
        title: '只填一句话目标，自动拆解执行',
        attrs: { type: 'button' },
        on: { click: () => setFormMode('simple') },
      }),
      el('button', {
        className: `fleet-charter-mode-btn${!isSimpleMode ? ' is-active' : ''}`,
        text: '复杂任务',
        title: '展开完整任务令：模板、交付验收、红线、故障转移链与沙箱',
        attrs: { type: 'button' },
        on: { click: () => setFormMode('complex') },
      })
    );

    const simpleQuickPrompts = [
      {
        label: '分析历史 + 主动给新选题',
        prompt:
          '先阅读当前工作区的历史内容与风格，再去网上调研近 7 天最契合的高价值新动态，去重后给出 3 个可直接开写的选题提案（含拟定标题、核心切入点与大纲），整理成一份 Markdown 提案等你拍板。',
        enableBrowser: true,
      },
      {
        label: '联网实时巡检汇总',
        prompt:
          '使用内置浏览器实时巡检当前领域最新动态与权威来源，核验链接与事实后输出一份精炼汇总报告。',
        enableBrowser: true,
      },
      {
        label: '梳理项目并出交付报告',
        prompt:
          '全面梳理当前工作区的核心文件、最新进展与待办风险，直接产出一份结构清晰的可交付总结文档。',
        enableBrowser: false,
      },
    ];

    const buildSimpleBody = (): HTMLElement =>
      el(
        'div',
        { className: 'fleet-charter-body is-simple' },
        el(
          'div',
          { className: 'fleet-charter-section' },
          el(
            'div',
            { className: 'fleet-charter-sec-head' },
            el('label', { className: 'fleet-charter-label', text: '想让多 Agent 帮你做什么？（Cmd+Enter 发送）' }),
            createInlineVoiceMicButton({
              api: this.api,
              store: this.store,
              getWorkspaceId: () => this.workspaceId,
              inputEl: objInput,
              onValueChange: (val) => {
                this.launchObjective = val;
              },
              title: '语音口述任务目标（点击录音，再次点击转写）',
            })
          ),
          objInput,
          el(
            'div',
            { className: 'fleet-option-row fleet-simple-presets' },
            el('span', { className: 'muted-xs', text: '一键填入:' }),
            ...simpleQuickPrompts.map((qp) =>
              el('button', {
                className: 'glass-chip',
                text: qp.label,
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    this.launchObjective = qp.prompt;
                    if (qp.enableBrowser) {
                      this.launchBrowserControl = true;
                      this.launchBrowserControlTouched = true;
                    }
                    this.renderLauncher();
                  },
                },
              })
            )
          )
        ),
        el(
          'div',
          { className: 'fleet-charter-section' },
          el('label', { className: 'fleet-charter-label', text: '主力执行引擎' }),
          el(
            'div',
            { className: 'fleet-option-row' },
            ...selectableRunnable.slice(0, 8).map((eng) =>
              el('button', {
                className: `glass-chip${this.launchSquadEngine === eng.id ? ' is-active' : ''}`,
                text: eng.label,
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    this.launchSquadEngine = eng.id;
                    this.launchFallbackEngines = this.launchFallbackEngines.filter((x) => x !== eng.id);
                    this.renderLauncher();
                  },
                },
              })
            )
          )
        ),
        el(
          'div',
          { className: 'fleet-charter-section' },
          el(
            'div',
            { className: 'fleet-option-row' },
            el('button', {
              className: `glass-chip${this.launchBrowserControl ? ' is-active' : ''}`,
              text: this.launchBrowserControl ? '内置浏览器实时观战: 开' : '内置浏览器实时观战: 关',
              title: '开启后子 Agent 可自动打开网页采集信息，画布悬停/点击即可实时观看或接管',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.launchBrowserControl = !this.launchBrowserControl;
                  this.launchBrowserControlTouched = true;
                  this.renderLauncher();
                },
              },
            })
          )
        ),
        el(
          'div',
          { className: 'fleet-simple-hint' },
          el('span', {
            text: '简单模式自动采用「总指挥自主拆解 + 默认安全护栏」。如需设置交付验收清单、DENY/ALLOW 红线、多模型混编或保存模板，',
          }),
          el('button', {
            className: 'fleet-simple-switch-link',
            text: '切到复杂任务',
            attrs: { type: 'button' },
            on: { click: () => setFormMode('complex') },
          })
        )
      );

    const buildComplexBody = (): HTMLElement =>
      el(
        'div',
        { className: 'fleet-charter-body' },
        templateBar,
        el(
          'div',
          { className: 'fleet-charter-section' },
          el('label', { className: 'fleet-charter-label', text: '任务名称（可选）' }),
          titleInput
        ),
        el(
          'div',
          { className: 'fleet-charter-section' },
          el(
            'div',
            { className: 'fleet-charter-sec-head' },
            el('label', { className: 'fleet-charter-label', text: '核心任务目标 (Goal · 必填)' }),
            createInlineVoiceMicButton({
              api: this.api,
              store: this.store,
              getWorkspaceId: () => this.workspaceId,
              inputEl: objInput,
              onValueChange: (val) => {
                this.launchObjective = val;
              },
              title: '语音口述任务目标（点击录音，再次点击转写）',
            })
          ),
          objInput
        ),
        el(
          'div',
          { className: 'fleet-charter-section' },
          el('label', { className: 'fleet-charter-label', text: '任务背景、对象与参考文件 (Description & Refs)' }),
          descInput,
          el(
            'div',
            { className: 'inline-row' },
            refInput,
            el('button', {
              className: 'btn btn-secondary btn-xs',
              text: '挂载路径',
              attrs: { type: 'button' },
              on: { click: pushRefFile },
            })
          ),
          this.launchRefFiles.length > 0
            ? el(
                'div',
                { className: 'fleet-radar-tags' },
                ...this.launchRefFiles.map((f) =>
                  el('button', {
                    className: 'pill pill-subtle',
                    text: `${f} ×`,
                    title: '点击移除参考文件',
                    attrs: { type: 'button' },
                    on: {
                      click: () => {
                        this.launchRefFiles = this.launchRefFiles.filter((x) => x !== f);
                        this.renderLauncher();
                      },
                    },
                  })
                )
              )
            : null
        ),
        el(
          'div',
          { className: 'fleet-charter-section' },
          el('label', { className: 'fleet-charter-label', text: '预期交付结果与验收标准 (Deliverables · 每行一条)' }),
          delivInput
        ),
        el(
          'div',
          { className: 'fleet-charter-section' },
          el('label', {
            className: 'fleet-charter-label',
            text: '任务级操作约束（DENY 硬红线 / ALLOW 允许白名单 · 最高优先级硬继承给全体子 Agent）',
          }),
          el(
            'div',
            { className: 'fleet-option-row' },
            ...QUICK_REDLINES.map((qr) => {
              const exists = this.launchConstraints.some((c) => c.text === qr.text);
              return el('button', {
                className: `glass-chip${exists ? ' is-active' : ''}`,
                text: `${qr.type === 'allow' ? 'ALLOW' : 'DENY'} · ${qr.text.slice(0, 22)}...`,
                title: qr.text,
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    if (exists) {
                      this.launchConstraints = this.launchConstraints.filter((c) => c.text !== qr.text);
                    } else {
                      this.launchConstraints = [...this.launchConstraints, { ...qr }];
                    }
                    this.renderLauncher();
                  },
                },
              });
            })
          ),
          el(
            'div',
            { className: 'inline-row' },
            newRuleTypeSel,
            newRuleInput,
            el('button', {
              className: 'btn btn-secondary btn-xs',
              text: '添加规则',
              attrs: { type: 'button' },
              on: { click: addCustomRule },
            })
          ),
          this.launchConstraints.length > 0
            ? el(
                'div',
                { className: 'fleet-constraints-list' },
                ...this.launchConstraints.map((c, idx) =>
                  el(
                    'div',
                    { className: `fleet-constraint-item is-${c.type}` },
                    el('span', { className: 'fleet-constraint-badge', text: c.type.toUpperCase() }),
                    el('span', { className: 'fleet-constraint-text', text: c.text }),
                    el('button', {
                      className: 'btn btn-ghost btn-xs',
                      text: '×',
                      attrs: { type: 'button' },
                      on: {
                        click: () => {
                          this.launchConstraints = this.launchConstraints.filter((_, i) => i !== idx);
                          this.renderLauncher();
                        },
                      },
                    })
                  )
                )
              )
            : null
        ),
        el(
          'div',
          { className: 'fleet-charter-section' },
          el('label', { className: 'fleet-charter-label', text: '编排模式与引擎调度' }),
          el('div', { className: 'fleet-option-row' }, ...strategyChips),
          extraSelector
        ),
        historySection,
        el(
          'details',
          {
            className: 'fleet-charter-advanced',
            attrs: this.launchAdvancedOpen ? { open: '' } : undefined,
          },
          el(
            'summary',
            {
              className: 'fleet-charter-adv-summary',
              on: {
                click: () => {
                  this.launchAdvancedOpen = !this.launchAdvancedOpen;
                },
              },
            },
            el('span', { text: '高级护栏设置（超时收尾 · 独立复核员 · 运行环境 · 轮次上限）' })
          ),
          el(
            'div',
            { className: 'fleet-charter-adv-body' },
            el(
              'div',
              { className: 'fleet-option-row' },
              el('button', {
                className: `glass-chip${this.launchVerifierRequired ? ' is-active' : ''}`,
                text: this.launchVerifierRequired
                  ? '独立复核员 (Verifier): 开启'
                  : '独立复核员 (Verifier): 关闭',
                title: '完成前派发独立核验员检查原始结果，减少遗漏与误判',
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    this.launchVerifierRequired = !this.launchVerifierRequired;
                    this.renderLauncher();
                  },
                },
              }),
              el('button', {
                className: `glass-chip${this.launchRequireBlueprintConfirm ? ' is-active' : ''}`,
                text: this.launchRequireBlueprintConfirm
                  ? '启动前确认编队方案: 开启'
                  : '启动前确认编队方案: 关闭',
                title: '开启后总控先产出岗位/引擎/技能预览卡，确认或改派后再启动子 Agent（简单模式默认关闭）',
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    this.launchRequireBlueprintConfirm = !this.launchRequireBlueprintConfirm;
                    this.renderLauncher();
                  },
                },
              }),
              el('button', {
                className: `glass-chip${this.launchWorktree ? ' is-active' : ''}`,
                text: this.launchWorktree ? 'Git Worktree 沙箱: 开' : 'Git Worktree 沙箱: 关',
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    this.launchWorktree = !this.launchWorktree;
                    this.renderLauncher();
                  },
                },
              })
            ),
            el(
              'div',
              { className: 'fleet-charter-adv-grid' },
              el('label', { className: 'form-field' }, el('span', { text: '任务总超时（分钟，到点优雅收尾）' }), timeoutInput),
              el('label', { className: 'form-field' }, el('span', { text: '最大总指挥调度轮次（默认 12）' }), maxWakesInput)
            ),
            this.renderFleetEnvironmentPanel()
          )
        )
      );

    const activeBodyEl = isSimpleMode ? buildSimpleBody() : buildComplexBody();

    const drawerCard = el(
      'div',
      {
        className: `fleet-charter-drawer${isSimpleMode ? ' is-simple' : ''}`,
        on: { click: (ev) => ev.stopPropagation() },
      },
      el(
        'div',
        { className: 'fleet-charter-head' },
        el(
          'div',
          { className: 'fleet-charter-head-main' },
          el('strong', {
            text: isSimpleMode ? '新建多 Agent 任务' : '新建多 Agent 任务 · 完整配置',
          }),
          el('div', {
            className: 'muted-xs',
            text: isSimpleMode
              ? '一句话说清目标，总指挥自动拆解分工并执行'
              : '完整任务令：配齐模板、交付验收、ALLOW/DENY 红线与故障转移链',
          })
        ),
        el(
          'div',
          { className: 'fleet-charter-head-actions' },
          modeSwitchEl,
          el(
            'button',
            {
              className: 'btn btn-ghost btn-xs',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.launcherOpen = false;
                  this.renderLauncher();
                  this.renderHeader();
                },
              },
            },
            svgIcon('close', 14)
          )
        )
      ),
      activeBodyEl,
      el(
        'div',
        { className: 'fleet-charter-foot' },
        el('button', {
          className: 'btn btn-ghost btn-sm',
          text: '取消',
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.launcherOpen = false;
              this.renderLauncher();
              this.renderHeader();
            },
          },
        }),
        el(
          'button',
          {
            className: 'btn btn-primary btn-sm',
            attrs: { type: 'button', disabled: this.creatingRun || !this.workspaceId },
            on: { click: () => void this.handleCreateRun() },
          },
          svgIcon('play', 13),
          el('span', {
            text: this.creatingRun
              ? '正在启动...'
              : isSimpleMode
                ? '开始执行'
                : '按配置启动',
          })
        )
      )
    );

    this.launcherEl.onclick = () => {
      this.launcherOpen = false;
      this.renderLauncher();
      this.renderHeader();
    };
    replaceContent(this.launcherEl, drawerCard);
    if (prevDrawerScroll > 0) {
      activeBodyEl.scrollTop = prevDrawerScroll;
    }
  }

  private renderSpawnForm(): void {
    const activeRun = this.getActiveRun();
    const show = Boolean(this.spawnOpen && activeRun);
    this.spawnEl.classList.toggle('hidden', !show);
    if (!show || !activeRun) return;

    const roleInput = el('input', {
      className: 'text-input',
      attrs: { type: 'text', placeholder: 'Worker 角色名（如 Codex 安全审查员 / 前端实现）' },
    });
    roleInput.value = this.spawnRole;
    roleInput.addEventListener('input', () => {
      this.spawnRole = roleInput.value;
    });

    const selectableEngines = this.getSelectableEngines();
    const engineSel = el(
      'select',
      {
        className: 'select-input',
        on: {
          change: (ev) => {
            this.spawnEngine = (ev.target as HTMLSelectElement).value as SwarmEngineMode;
          },
        },
      },
      ...selectableEngines.map((e) =>
        el('option', {
          text: e.runnable ? e.label : `${e.label} (需配置桥接)`,
          attrs: { value: e.id, selected: e.id === this.spawnEngine },
        })
      )
    );

    const depSel = el(
      'select',
      {
        className: 'select-input',
        on: {
          change: (ev) => {
            this.spawnDepId = (ev.target as HTMLSelectElement).value;
          },
        },
      },
      el('option', { text: '无前置依赖（立即并行启动）', attrs: { value: '' } }),
      ...activeRun.workers.map((w) =>
        el('option', {
          text: `等待完成: ${w.title}`,
          attrs: { value: w.id, selected: w.id === this.spawnDepId },
        })
      )
    );

    const objInput = el('textarea', {
      className: 'textarea-input',
      attrs: { rows: 2, placeholder: '输入要派发给这个新 Agent 的具体任务说明...' },
    });
    objInput.value = this.spawnObjective;
    objInput.addEventListener('input', () => {
      this.spawnObjective = objInput.value;
    });

    const botSel = el(
      'select',
      {
        className: 'select-input',
        on: {
          change: (ev) => {
            this.spawnBotId = (ev.target as HTMLSelectElement).value;
            const chosen = this.bots.find((b) => b.id === this.spawnBotId);
            if (chosen) {
              if (!this.spawnRole.trim()) this.spawnRole = chosen.name;
              const pref = chosen.preferredAgentId || chosen.engineOverride;
              if (pref) this.spawnEngine = pref as SwarmEngineMode;
              this.renderSpawnForm();
            }
          },
        },
      },
      el('option', { text: '不绑定专职助手（通用）', attrs: { value: '', selected: this.spawnBotId === '' } }),
      ...this.bots.map((b) =>
        el('option', {
          text: `专职助手: ${b.name}`,
          attrs: { value: b.id, selected: b.id === this.spawnBotId },
        })
      )
    );

    replaceContent(
      this.spawnEl,
      el('strong', { text: `向「${activeRun.title}」追加新并行 Agent` }),
      el('div', { className: 'fleet-spawn-grid' }, roleInput, engineSel, botSel, depSel),
      objInput,
      el(
        'div',
        { className: 'fleet-drawer-actions' },
        el(
          'button',
          {
            className: `glass-chip${this.spawnWorktree ? ' is-active' : ''}`,
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.spawnWorktree = !this.spawnWorktree;
                this.renderSpawnForm();
              },
            },
          },
          svgIcon('shield', 12),
          el('span', { text: this.spawnWorktree ? 'Git Worktree 沙箱: 开' : 'Git Worktree 沙箱: 关' })
        ),
        el('button', {
          className: 'btn btn-ghost btn-sm',
          text: '取消',
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.spawnOpen = false;
              this.renderAll();
            },
          },
        }),
        el(
          'button',
          {
            className: 'btn btn-primary btn-sm',
            attrs: { type: 'button' },
            on: { click: () => void this.handleSpawnWorker() },
          },
          svgIcon('plus', 13),
          el('span', { text: '派发并启动' })
        )
      )
    );
  }

  private renderBody(): void {
    this.liveDeltaEls.clear();
    this.liveThinkingEls.clear();
    this.liveProgressEls.clear();

    if (this.subView === 'motion-lab') {
      const motionLabEnabled = Boolean(
        (this.store as { isExtensionEnabled?: (id: string) => boolean }).isExtensionEnabled?.('motion-lab')
      );
      if (motionLabEnabled) {
        this.renderMotionLab();
        return;
      }
      this.subView = 'canvas';
    }

    if (!this.workspaceId) {
      replaceContent(
        this.bodyEl,
        el(
          'div',
          { className: 'vs-empty-state' },
          el('div', { className: 'vs-empty-icon' }, svgIcon('layers', 28)),
          el('h3', { className: 'vs-empty-title', text: t('empty.fleet.title') }),
          el('p', {
            className: 'vs-empty-desc',
            text:
              getLocale() === 'en-US'
                ? 'Select or bind a local workspace on the left to launch multi-agent tasks.'
                : '请先在左侧选择或挂载一个本地工作区，即可启动多 Agent 协同任务。',
          })
        )
      );
      return;
    }

    if (this.subView === 'inbox') {
      this.renderNeedsYouInbox();
      return;
    }

    if (this.subView === 'kanban') {
      this.renderKanbanBoard();
      return;
    }

    const activeRun = this.getActiveRun();
    if (!activeRun && this.loadError) {
      replaceContent(
        this.bodyEl,
        el(
          'div',
          { className: 'vs-empty-state' },
          el('div', { className: 'vs-empty-icon' }, svgIcon('alert', 28)),
          el('h3', { className: 'vs-empty-title', text: t('err.daemonOffline.title') }),
          el('p', { className: 'vs-empty-desc', text: t('err.daemonOffline.desc') }),
          el(
            'div',
            { className: 'vs-empty-actions' },
            el(
              'button',
              {
                className: 'btn btn-primary btn-sm',
                attrs: { type: 'button' },
                on: { click: () => void this.refresh() },
              },
              svgIcon('refresh', 13),
              el('span', { text: t('app.retry') })
            )
          )
        )
      );
      return;
    }

    if (!activeRun) {
      replaceContent(
        this.bodyEl,
        el(
          'div',
          { className: 'vs-empty-state' },
          el('div', { className: 'vs-empty-icon' }, svgIcon('layers', 28)),
          el('h3', { className: 'vs-empty-title', text: t('empty.fleet.title') }),
          el('p', {
            className: 'vs-empty-desc',
            text: t('empty.fleet.desc'),
          }),
          el(
            'div',
            { className: 'vs-empty-actions' },
            el(
              'button',
              {
                className: 'btn btn-primary btn-sm',
                attrs: { type: 'button' },
                on: { click: () => this.openNewRunLauncher() },
              },
              svgIcon('plus', 13),
              el('span', { text: t('empty.fleet.cta') })
            )
          ),
          this.fleetTemplates.length > 0
            ? el(
                'div',
                { className: 'fleet-empty-templates' },
                ...this.fleetTemplates.slice(0, 4).map((tpl) =>
                  el('button', {
                    className: 'glass-chip',
                    text: tpl.name,
                    attrs: { type: 'button' },
                    on: {
                      click: () => {
                        this.applyMissionTemplate(tpl);
                        this.launcherOpen = true;
                        this.renderLauncher();
                      },
                    },
                  })
                )
              )
            : null
        )
      );
      return;
    }

    if (this.subView === 'mailbox') {
      this.renderMailboxView(activeRun);
      return;
    }

    if (this.subView === 'arena-diff') {
      this.renderArenaDiffView(activeRun);
      return;
    }

    if (this.subView === 'canvas') {
      this.syncPreviewPolling(activeRun);
      this.syncTerminalPolling(activeRun);
      const arenaBanner =
        activeRun.strategy === 'arena'
          ? el(
              'div',
              { className: 'arena-banner-bar' },
              el(
                'div',
                { className: 'arena-banner-info' },
                el('span', { className: 'pill pill-worktree', text: '多模型并行对比 (Worktree)' }),
                el('span', {
                  text: activeRun.workers.some((w) => w.arenaWinner)
                    ? `已采纳胜出方案：${activeRun.workers.find((w) => w.arenaWinner)?.title || ''}`
                    : `${activeRun.workers.length} 个候选方案正在独立 Git Worktree 中比拼，完成后可逐文件审阅 Diff 并一键合并。`,
                })
              ),
              el(
                'button',
                {
                  className: 'btn btn-primary btn-xs',
                  attrs: { type: 'button' },
                  on: {
                    click: () => {
                      this.subView = 'arena-diff';
                      void this.loadArenaDiff(activeRun.id);
                      this.renderAll();
                      this.onSubViewChanged?.();
                    },
                  },
                },
                svgIcon('diff', 12),
                el('span', { text: '查看对比 Diff' })
              )
            )
          : null;
      const summaryBanner = activeRun.coordinatorSummary
        ? el(
            'details',
            { className: 'fleet-summary-banner' },
            el('summary', { className: 'fleet-summary-title', text: 'Coordinator 全局汇总报告（点击展开）' }),
            (() => {
              const box = el('div', { className: 'md-content fleet-summary-md' });
              box.appendChild(renderMarkdown(activeRun.coordinatorSummary));
              return box;
            })()
          )
        : null;

      if (activeRun.workers.length === 0) {
        replaceContent(
          this.bodyEl,
          summaryBanner,
          el(
            'div',
            { className: 'empty-hint' },
            el('span', {
              text:
                activeRun.strategy === 'coordinator' && activeRun.status === 'active'
                  ? 'Coordinator 正在规划自由画布拓扑并拆解子任务，Agent 节点即将自动入场...'
                  : '当前自由画布暂无 Agent，点击上方「追加 Agent」或打开「Agent 管理」选择成员加入画布。',
            })
          )
        );
        return;
      }

      const canvasEl = renderFleetCanvas({
        run: activeRun,
        discoveredAgents: this.discoveredAgents,
        selectedWorkerId: this.focusedWorkerId,
        viewport: this.canvasViewport,
        liveProgressEls: this.liveProgressEls,
        previewSnapshot: this.previewSnapshot,
        livePeek: this.livePeek,
        onSelectWorker: (wid) => {
          if (!wid && !this.focusedWorkerId) return;
          this.focusedWorkerId = wid === this.focusedWorkerId ? '' : wid;
          if (this.focusedWorkerId && this.workspaceId) {
            const w = activeRun.workers.find((x) => x.id === this.focusedWorkerId);
            if (w?.unreadDone) {
              w.unreadDone = false;
              void this.api.markFleetWorkerRead(this.workspaceId, activeRun.id, w.id).catch(() => {});
            }
          }
          if (!this.patchCanvasInspectorOnly(activeRun)) {
            this.renderBody();
          }
        },
        onChangeLayout: (layout, resetPositions) => {
          void this.handleCanvasLayoutChange(activeRun, layout, resetPositions);
        },
        onSavePositions: (positions) => {
          this.handleCanvasSavePositions(activeRun, positions);
        },
        onViewportChange: (next) => {
          const needsRerender =
            next.focusFilter !== this.canvasViewport.focusFilter ||
            next.densityMode !== this.canvasViewport.densityMode ||
            next.stageFilter !== this.canvasViewport.stageFilter;
          this.canvasViewport = next;
          if (needsRerender) this.renderBody();
        },
        renderInspectorPane: (worker, onClose) => this.renderWorkerPane(activeRun, worker, onClose),
        onQuickBroadcast: (message) => {
          this.broadcastTarget = '@all';
          this.broadcastText = message;
          this.broadcastInterrupt = false;
          void this.handleBroadcast(activeRun);
        },
        onQuickCritique: () => {
          void this.handleCrossCritique(activeRun);
        },
        onQuickSpawn: () => {
          this.spawnOpen = true;
          this.renderHeader();
          this.renderSpawnForm();
        },
        onRetryWorker: (wid) => {
          if (!this.workspaceId) return;
          void this.api
            .retryFleetWorker(this.workspaceId, activeRun.id, wid)
            .then(() => {
              this.store.pushToast('success', '已重新派发 Agent', '正在重启执行流程');
              void this.refresh();
            })
            .catch((err) => {
              this.store.pushToast('error', '重试失败', (err as Error).message);
            });
        },
        onContextMenuWorker: (wid, cx, cy) => {
          this.openWorkerContextMenu(activeRun.id, wid, cx, cy);
        },
        renderVoiceMic: (inputEl) =>
          createInlineVoiceMicButton({
            api: this.api,
            store: this.store,
            getWorkspaceId: () => this.workspaceId,
            inputEl,
            title: '语音输入群发指令 (@all)（点击录音，再次点击转写）',
          }),
      });

      const blueprintCard = this.renderTeamBlueprintCard(activeRun);
      replaceContent(this.bodyEl, blueprintCard, arenaBanner, summaryBanner, canvasEl);
      return;
    }

    this.syncTerminalPolling(activeRun);
    this.renderSplitWorkbench(activeRun);
  }

  private renderTeamBlueprintCard(run: FleetRun): HTMLElement | null {
    const bp = run.teamBlueprint;
    if (!bp || bp.status !== 'pending' || !bp.workers.length) return null;

    let runOv = this.blueprintOverrides.get(run.id);
    if (!runOv) {
      runOv = new Map();
      this.blueprintOverrides.set(run.id, runOv);
    }

    const runnableAgents = this.discoveredAgents.filter(
      (a) =>
        a.runnable &&
        a.liveHealth?.status !== 'needs-auth' &&
        a.liveHealth?.status !== 'unreachable'
    );
    const engineChoices: Array<{ id: SwarmEngineMode; label: string }> =
      runnableAgents.length > 0
        ? runnableAgents.map((a) => ({ id: a.id as SwarmEngineMode, label: a.name }))
        : [
            { id: 'claude', label: 'Claude Code' },
            { id: 'teleagent', label: 'TeleAgent' },
            { id: 'codex', label: 'Codex' },
            { id: 'deepseek', label: 'DeepSeek' },
            { id: 'kimi', label: 'Kimi' },
            { id: 'qwen', label: 'Qwen' },
            { id: 'agy', label: 'Antigravity' },
          ];

    const rows = bp.workers.map((draft) => {
      const ov = runOv!.get(draft.id) || {};
      const isRemoved = Boolean(ov.removed);
      const effEngine = ov.engineMode || draft.engineMode;
      const effSkills = ov.equippedSkills ?? draft.equippedSkills ?? [];

      const selectEl = el('select', {
        className: 'select-input fleet-bp-engine-select',
        attrs: { disabled: this.blueprintSubmitting || isRemoved || Boolean(run.lockedEngineMode) },
        on: {
          change: () => {
            const nextEng = selectEl.value as SwarmEngineMode;
            runOv!.set(draft.id, { ...ov, engineMode: nextEng });
            this.renderBody();
          },
        },
      }) as HTMLSelectElement;

      const hasCurrent = engineChoices.some((c) => c.id === effEngine);
      const allOptions = hasCurrent
        ? engineChoices
        : [{ id: effEngine, label: getAgentBrand(effEngine, this.discoveredAgents).label }, ...engineChoices];
      for (const opt of allOptions) {
        const optEl = el('option', { text: opt.label, attrs: { value: opt.id } }) as HTMLOptionElement;
        if (opt.id === effEngine) optEl.selected = true;
        selectEl.appendChild(optEl);
      }

      const inputKey = `${run.id}:${draft.id}`;
      const skillInput = el('input', {
        className: 'text-input fleet-bp-skill-input',
        attrs: {
          type: 'text',
          placeholder: '添加 Skill 名称后回车',
          disabled: this.blueprintSubmitting || isRemoved,
        },
      }) as HTMLInputElement;
      skillInput.value = this.blueprintSkillInputs.get(inputKey) || '';
      skillInput.addEventListener('input', () => {
        this.blueprintSkillInputs.set(inputKey, skillInput.value);
      });
      skillInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.isComposing) {
          ev.preventDefault();
          const val = skillInput.value.trim();
          if (!val) return;
          const nextSkills = Array.from(new Set([...effSkills, val]));
          runOv!.set(draft.id, { ...ov, equippedSkills: nextSkills });
          this.blueprintSkillInputs.set(inputKey, '');
          this.renderBody();
        }
      });

      const roleKindLabel =
        draft.roleKind === 'research'
          ? '调研'
          : draft.roleKind === 'execute_ops'
            ? '执行监控'
            : draft.roleKind === 'verify'
              ? '独立验收'
              : '执行实现';

      return el(
        'div',
        { className: `fleet-bp-row${isRemoved ? ' is-removed' : ''}` },
        el(
          'div',
          { className: 'fleet-bp-role-col' },
          el(
            'div',
            { className: 'fleet-bp-role-head' },
            el('strong', { text: draft.title }),
            el('span', { className: `fleet-node-chip is-role-${draft.roleKind}`, text: roleKindLabel }),
            draft.scopeFolders && draft.scopeFolders.length > 0
              ? el('span', {
                  className: 'fleet-bp-scope-badge',
                  text: `目录锁: ${draft.scopeFolders.join(', ')}`,
                })
              : null
          ),
          el('div', { className: 'fleet-bp-obj', text: draft.objective.slice(0, 140) }),
          draft.engineReason
            ? el('div', { className: 'fleet-bp-reason', text: `选型理由：${draft.engineReason}` })
            : null
        ),
        el(
          'div',
          { className: 'fleet-bp-engine-col' },
          el('span', { className: 'muted-xs', text: '运行引擎' }),
          selectEl
        ),
        el(
          'div',
          { className: 'fleet-bp-skills-col' },
          el(
            'div',
            { className: 'fleet-bp-skill-pills' },
            ...effSkills.map((sk) =>
              el(
                'span',
                { className: 'fleet-skill-pill' },
                el('span', { text: sk }),
                el('button', {
                  className: 'fleet-skill-pill-rm',
                  text: '×',
                  title: `移除 ${sk}`,
                  attrs: { type: 'button', disabled: this.blueprintSubmitting || isRemoved },
                  on: {
                    click: () => {
                      runOv!.set(draft.id, {
                        ...ov,
                        equippedSkills: effSkills.filter((x) => x !== sk),
                      });
                      this.renderBody();
                    },
                  },
                })
              )
            ),
            effSkills.length === 0 ? el('span', { className: 'muted-xs', text: '未挂载额外 Skill' }) : null
          ),
          skillInput
        ),
        el(
          'div',
          { className: 'fleet-bp-act-col' },
          el('button', {
            className: 'btn btn-ghost btn-xs',
            text: isRemoved ? '恢复' : '移除',
            attrs: { type: 'button', disabled: this.blueprintSubmitting },
            on: {
              click: () => {
                runOv!.set(draft.id, { ...ov, removed: !isRemoved });
                this.renderBody();
              },
            },
          })
        )
      );
    });

    const activeCount = bp.workers.filter((d) => !runOv!.get(d.id)?.removed).length;

    return el(
      'section',
      { className: 'fleet-blueprint-card' },
      el(
        'div',
        { className: 'fleet-bp-head' },
        el(
          'div',
          { className: 'fleet-bp-title-group' },
          svgIcon('layers', 15),
          el('strong', { text: `编队方案确认（${activeCount}/${bp.workers.length} 个岗位）` }),
          el('span', { className: 'muted-xs', text: bp.summary })
        ),
        el(
          'div',
          { className: 'fleet-bp-actions' },
          el('button', {
            className: 'btn btn-ghost btn-sm',
            text: '取消',
            attrs: { type: 'button', disabled: this.blueprintSubmitting },
            on: {
              click: async () => {
                if (!this.workspaceId) return;
                this.blueprintSubmitting = true;
                this.renderBody();
                try {
                  const res = await this.api.cancelFleetBlueprint(this.workspaceId, run.id);
                  const idx = this.runs.findIndex((r) => r.id === run.id);
                  if (idx >= 0) this.runs[idx] = res.run;
                  this.blueprintOverrides.delete(run.id);
                  this.store.pushToast('info', '已取消待确认编队方案', '可继续向总指挥发送调整意见');
                } catch (err) {
                  this.store.pushToast('error', '取消失败', (err as Error).message);
                } finally {
                  this.blueprintSubmitting = false;
                  this.renderBody();
                }
              },
            },
          }),
          el(
            'button',
            {
              className: 'btn btn-primary btn-sm',
              attrs: { type: 'button', disabled: this.blueprintSubmitting || activeCount === 0 },
              on: {
                click: async () => {
                  if (!this.workspaceId) return;
                  this.blueprintSubmitting = true;
                  this.renderBody();
                  try {
                    const payload = {
                      canvasLayout: bp.canvasLayout,
                      workers: bp.workers.map((d) => {
                        const ov = runOv!.get(d.id);
                        return {
                          id: d.id,
                          engineMode: ov?.engineMode || d.engineMode,
                          equippedSkills: ov?.equippedSkills ?? d.equippedSkills,
                          scopeFolders: d.scopeFolders,
                          objective: d.objective,
                          removed: Boolean(ov?.removed),
                        };
                      }),
                    };
                    const res = await this.api.confirmFleetBlueprint(this.workspaceId, run.id, payload);
                    const idx = this.runs.findIndex((r) => r.id === run.id);
                    if (idx >= 0) this.runs[idx] = res.run;
                    this.blueprintOverrides.delete(run.id);
                    this.store.pushToast('success', '编队已确认并启动', `共启动 ${activeCount} 个岗位`);
                  } catch (err) {
                    this.store.pushToast('error', '启动编队失败', (err as Error).message);
                  } finally {
                    this.blueprintSubmitting = false;
                    this.renderBody();
                  }
                },
              },
            },
            svgIcon('check', 13),
            el('span', { text: this.blueprintSubmitting ? '正在启动...' : '确认并启动编队' })
          )
        )
      ),
      el('div', { className: 'fleet-bp-list' }, ...rows)
    );
  }

  private async loadArenaDiff(runId: string): Promise<void> {
    if (!this.workspaceId) return;
    this.arenaDiffLoading = true;
    this.arenaDiffRunId = runId;
    if (this.subView === 'arena-diff') this.renderBody();
    try {
      const res = await this.api.getArenaDiff(this.workspaceId, runId);
      if (this.arenaDiffRunId === runId) {
        this.arenaDiffData = res;
        if (!this.arenaSelectedWorkerId || !res.candidates.some((c) => c.workerId === this.arenaSelectedWorkerId)) {
          this.arenaSelectedWorkerId = res.winnerWorkerId || res.candidates[0]?.workerId || '';
        }
      }
    } catch (err) {
      this.store.pushToast('error', '读取对比 Diff 失败', (err as Error).message);
    } finally {
      this.arenaDiffLoading = false;
      if (this.subView === 'arena-diff') this.renderBody();
    }
  }

  private async handleMergeArenaWinner(run: FleetRun, workerId: string): Promise<void> {
    if (!this.workspaceId || this.arenaMergingWorkerId) return;
    this.arenaMergingWorkerId = workerId;
    this.renderBody();
    try {
      const res = await this.api.mergeArenaWinner(this.workspaceId, run.id, workerId);
      const idx = this.runs.findIndex((r) => r.id === res.run.id);
      if (idx >= 0) this.runs[idx] = res.run;
      this.arenaConfirmMergeWorkerId = '';
      this.store.pushToast(
        'success',
        '已采纳胜出方案并安全合并',
        `合并 ${res.mergedFiles.length} 个文件，已清理 ${res.cleanedWorktrees} 个临时 Worktree${res.snapshotId ? `（时光机快照 ${res.snapshotId} 可一键回滚）` : ''}`
      );
      await this.loadArenaDiff(run.id);
      this.renderAll();
    } catch (err) {
      this.store.pushToast('error', '合并候选方案失败', (err as Error).message);
    } finally {
      this.arenaMergingWorkerId = '';
      this.renderBody();
    }
  }

  private async handleSendArenaComment(run: FleetRun, workerId: string, filePath: string): Promise<void> {
    if (!this.workspaceId) return;
    const key = `${workerId}:${filePath}`;
    const draft = this.arenaCommentDrafts.get(key);
    const comment = (draft?.comment || '').trim();
    if (!comment) {
      this.store.pushToast('warn', '请输入行内批注内容', '填写具体修改建议后将仅唤醒该候选模型在其 Worktree 中修订。');
      return;
    }
    const parsedLine = draft?.line ? Number.parseInt(draft.line, 10) : undefined;
    this.arenaCommentBusy.add(key);
    this.renderBody();
    try {
      const res = await this.api.sendArenaInlineComment(this.workspaceId, run.id, workerId, {
        filePath,
        line: parsedLine && parsedLine > 0 ? parsedLine : undefined,
        comment,
      });
      const idx = this.runs.findIndex((r) => r.id === res.run.id);
      if (idx >= 0) this.runs[idx] = res.run;
      this.arenaCommentDrafts.delete(key);
      this.store.pushToast('success', '已发送行内修订意见', `已唤醒 ${res.worker.title} 在其独立 Worktree 中修订 ${filePath}`);
    } catch (err) {
      this.store.pushToast('error', '发送行内批注失败', (err as Error).message);
    } finally {
      this.arenaCommentBusy.delete(key);
      this.renderBody();
    }
  }

  private renderArenaDiffView(run: FleetRun): void {
    if (this.arenaDiffRunId !== run.id && !this.arenaDiffLoading) {
      void this.loadArenaDiff(run.id);
    }
    const diffData = this.arenaDiffRunId === run.id ? this.arenaDiffData : null;
    const candidates: ArenaCandidateDiff[] = diffData?.candidates || [];
    const selected =
      candidates.find((c) => c.workerId === this.arenaSelectedWorkerId) || candidates[0] || null;
    const alreadyMerged = Boolean(diffData?.winnerWorkerId || run.workers.some((w) => w.arenaWinner));

    const header = el(
      'div',
      { className: 'arena-diff-header' },
      el(
        'div',
        { className: 'arena-diff-header-meta' },
        el('strong', { text: `对比 Diff 审阅 · ${run.title}` }),
        el('span', {
          className: 'muted-xs',
          text: alreadyMerged
            ? '已完成胜出方案合并并清理所有临时 Worktree；如需撤回可前往顶部时光机一键回滚。'
            : '切换下方候选方案逐文件审阅 Diff，支持发送行内批注局部修订；合并前自动创建时光机快照保障 1 键无损回滚。',
        })
      ),
      el(
        'div',
        { className: 'arena-diff-header-actions' },
        el(
          'button',
          {
            className: 'btn btn-secondary btn-xs',
            attrs: { type: 'button', disabled: this.arenaDiffLoading },
            on: { click: () => void this.loadArenaDiff(run.id) },
          },
          svgIcon('refresh', 12),
          el('span', { text: this.arenaDiffLoading ? '刷新中...' : '刷新 Diff' })
        ),
        selected && !alreadyMerged && selected.arenaWorktreePath
          ? el(
              'button',
              {
                className: 'btn btn-primary btn-xs',
                attrs: { type: 'button', disabled: Boolean(this.arenaMergingWorkerId) },
                on: {
                  click: () => {
                    this.arenaConfirmMergeWorkerId =
                      this.arenaConfirmMergeWorkerId === selected.workerId ? '' : selected.workerId;
                    this.renderBody();
                  },
                },
              },
              svgIcon('check', 12),
              el('span', { text: '采纳此方案合并' })
            )
          : null
      )
    );

    const confirmBar =
      selected && this.arenaConfirmMergeWorkerId === selected.workerId && !alreadyMerged
        ? el(
            'div',
            { className: 'arena-merge-confirm' },
            el('span', {
              text: `确认将「${selected.title}」的 ${selected.stats.filesChanged} 个改动文件合并至主工作区？系统会先自动保存时光机回滚快照，并清理全部临时 Worktree。`,
            }),
            el(
              'button',
              {
                className: 'btn btn-primary btn-xs',
                attrs: { type: 'button', disabled: Boolean(this.arenaMergingWorkerId) },
                on: { click: () => void this.handleMergeArenaWinner(run, selected.workerId) },
              },
              el('span', { text: this.arenaMergingWorkerId === selected.workerId ? '合并中...' : '确认合并并快照' })
            ),
            el(
              'button',
              {
                className: 'btn btn-ghost btn-xs',
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    this.arenaConfirmMergeWorkerId = '';
                    this.renderBody();
                  },
                },
              },
              el('span', { text: '取消' })
            )
          )
        : null;

    const candidateBar = el(
      'div',
      { className: 'arena-candidate-bar' },
      ...candidates.map((cand) => {
        const isActive = selected?.workerId === cand.workerId;
        const brandLabel = getAgentBrand(cand.engineMode, this.discoveredAgents).label;
        return el(
          'button',
          {
            className: `arena-candidate-pill${isActive ? ' is-active' : ''}${cand.arenaWinner ? ' is-winner' : ''}`,
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.arenaSelectedWorkerId = cand.workerId;
                this.arenaConfirmMergeWorkerId = '';
                this.renderBody();
              },
            },
          },
          el(
            'div',
            { className: 'arena-candidate-head' },
            el('span', { text: cand.title }),
            el('span', { className: 'pill pill-subtle', text: brandLabel }),
            cand.arenaWinner ? el('span', { className: 'pill pill-ok', text: '已采纳' }) : null
          ),
          el(
            'div',
            { className: 'arena-candidate-stats' },
            el('span', { className: 'arena-stat-add', text: `+${cand.stats.insertions}` }),
            el('span', { className: 'arena-stat-del', text: `-${cand.stats.deletions}` }),
            el('span', { text: `${cand.stats.filesChanged} 文件` }),
            cand.durationMs !== undefined ? el('span', { text: formatDur(cand.durationMs) }) : null,
            el('span', { text: statusLabel(cand.status) })
          )
        );
      })
    );

    let filesSection: HTMLElement;
    if (this.arenaDiffLoading && !diffData) {
      filesSection = el('div', { className: 'empty-hint', text: '正在计算各候选 Worktree 的真实文件 Diff...' });
    } else if (!selected) {
      filesSection = el('div', { className: 'empty-hint', text: '当前任务尚无对比候选方案。' });
    } else if (selected.files.length === 0) {
      filesSection = el('div', {
        className: 'empty-hint',
        text: alreadyMerged
          ? '该候选 Worktree 已在合并后自动清理。'
          : '该候选方案暂未在独立 Worktree 中产生文件改动（可能仍在执行中，可稍后点击刷新 Diff）。',
      });
    } else {
      filesSection = el(
        'div',
        { className: 'arena-diff-files' },
        ...selected.files.map((file) => {
          const draftKey = `${selected.workerId}:${file.path}`;
          const draft = this.arenaCommentDrafts.get(draftKey) || { line: '', comment: '' };
          const lineInput = el('input', {
            className: 'text-input input-xs arena-inline-line-input',
            attrs: { type: 'text', placeholder: '行号(选填)' },
          });
          lineInput.value = draft.line;
          lineInput.addEventListener('input', () => {
            const cur = this.arenaCommentDrafts.get(draftKey) || { line: '', comment: '' };
            this.arenaCommentDrafts.set(draftKey, { ...cur, line: lineInput.value });
          });

          const commentInput = el('input', {
            className: 'text-input input-xs',
            attrs: { type: 'text', placeholder: `对 ${file.path} 提出行内修订意见，仅唤醒该候选模型修订...` },
          });
          commentInput.value = draft.comment;
          commentInput.addEventListener('input', () => {
            const cur = this.arenaCommentDrafts.get(draftKey) || { line: '', comment: '' };
            this.arenaCommentDrafts.set(draftKey, { ...cur, comment: commentInput.value });
          });
          commentInput.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter' && !ev.isComposing) {
              ev.preventDefault();
              void this.handleSendArenaComment(run, selected.workerId, file.path);
            }
          });

          const diffLineEls = file.lines.map((ln) => {
            const lineNum = ln.newLine ?? ln.oldLine ?? '';
            const sign = ln.type === 'add' ? '+' : ln.type === 'del' ? '-' : ' ';
            return el(
              'div',
              {
                className: `arena-diff-line is-${ln.type}`,
                title: '点击选中此行号进行行内批注',
                on: {
                  click: () => {
                    if (lineNum) {
                      lineInput.value = String(lineNum);
                      const cur = this.arenaCommentDrafts.get(draftKey) || { line: '', comment: '' };
                      this.arenaCommentDrafts.set(draftKey, { ...cur, line: String(lineNum) });
                      commentInput.focus();
                    }
                  },
                },
              },
              el('span', { className: 'arena-diff-lineno', text: lineNum ? String(lineNum) : '' }),
              el('span', { className: 'arena-diff-sign', text: sign }),
              el('span', { className: 'arena-diff-code', text: ln.text })
            );
          });

          return el(
            'div',
            { className: 'arena-diff-file' },
            el(
              'div',
              { className: 'arena-diff-file-head' },
              el('span', { text: file.path }),
              el(
                'div',
                { className: 'arena-candidate-stats' },
                el('span', { className: 'pill pill-subtle', text: file.status === 'added' ? '新增' : '修改' }),
                el('span', { className: 'arena-stat-add', text: `+${file.insertions}` }),
                el('span', { className: 'arena-stat-del', text: `-${file.deletions}` })
              )
            ),
            el('div', { className: 'arena-diff-lines' }, ...diffLineEls),
            !alreadyMerged && selected.arenaWorktreePath
              ? el(
                  'div',
                  { className: 'arena-inline-comment-bar' },
                  lineInput,
                  commentInput,
                  el(
                    'button',
                    {
                      className: 'btn btn-secondary btn-xs',
                      attrs: { type: 'button', disabled: this.arenaCommentBusy.has(draftKey) },
                      on: { click: () => void this.handleSendArenaComment(run, selected.workerId, file.path) },
                    },
                    el('span', { text: this.arenaCommentBusy.has(draftKey) ? '派发中...' : '发送修订意见' })
                  )
                )
              : null
          );
        })
      );
    }

    const reportBar =
      diffData && candidates.length > 0
        ? el(
            'div',
            { className: 'vs-arena-report-bar' },
            el('span', { className: 'muted-xs', text: t('arena.exportReport') }),
            el(
              'button',
              {
                className: 'btn btn-secondary btn-xs',
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    try {
                      downloadArenaReportPng(run, diffData);
                      this.store.pushToast(
                        'success',
                        t('arena.exportPng'),
                        getLocale() === 'en-US'
                          ? 'Arena report PNG card downloaded.'
                          : '多模型对比战报 PNG 已开始下载。'
                      );
                    } catch (err) {
                      this.store.pushToast(
                        'error',
                        t('arena.exportPng'),
                        err instanceof Error ? err.message : String(err)
                      );
                    }
                  },
                },
              },
              svgIcon('download', 12),
              el('span', { text: t('arena.exportPng') })
            ),
            el(
              'button',
              {
                className: 'btn btn-secondary btn-xs',
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    void (async () => {
                      const ok = await copyArenaReportPngToClipboard(run, diffData);
                      if (ok) {
                        this.store.pushToast(
                          'success',
                          t('arena.copyPng'),
                          getLocale() === 'en-US'
                            ? 'PNG card copied to clipboard.'
                            : '对比战报图片已复制到剪贴板。'
                        );
                      } else {
                        this.store.pushToast(
                          'warn',
                          t('arena.copyPng'),
                          getLocale() === 'en-US'
                            ? 'Clipboard image write is unsupported here; use Download PNG Card instead.'
                            : '当前环境不支持直接写入图片剪贴板，请使用「下载 PNG 战报图」。'
                        );
                      }
                    })();
                  },
                },
              },
              svgIcon('image', 12),
              el('span', { text: t('arena.copyPng') })
            ),
            el(
              'button',
              {
                className: 'btn btn-ghost btn-xs',
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    void (async () => {
                      const md = buildArenaReportMarkdown(run, diffData);
                      const ok = await copyToClipboard(md);
                      this.store.pushToast(
                        ok ? 'success' : 'error',
                        t('arena.copyMd'),
                        ok
                          ? getLocale() === 'en-US'
                            ? 'Markdown summary table copied to clipboard.'
                            : 'Markdown 对比战报表格已复制到剪贴板。'
                          : getLocale() === 'en-US'
                            ? 'Failed to copy to clipboard.'
                            : '写入剪贴板失败。'
                      );
                    })();
                  },
                },
              },
              svgIcon('copy', 12),
              el('span', { text: t('arena.copyMd') })
            )
          )
        : null;

    replaceContent(
      this.bodyEl,
      el('div', { className: 'arena-diff-shell' }, header, reportBar, confirmBar, candidateBar, filesSection)
    );
  }

  private async loadWorkerTerminal(runId: string, workerId: string, silent = false): Promise<void> {
    if (!this.workspaceId) return;
    try {
      const snap = await this.api.getWorkerTerminal(this.workspaceId, runId, workerId);
      this.workerTerminalCache.set(workerId, snap);
      if (!silent) {
        const activeRun = this.getActiveRun();
        if (activeRun && this.subView === 'canvas' && this.focusedWorkerId === workerId) {
          if (!this.patchCanvasInspectorOnly(activeRun)) this.renderBody();
        } else {
          this.renderBody();
        }
      }
    } catch {
      // Non-fatal
    }
  }

  private syncTerminalPolling(activeRun: FleetRun | null): void {
    const termWorkers = activeRun
      ? activeRun.workers.filter((w) => this.workerPaneModes.get(w.id) === 'terminal')
      : [];
    const needsPoll = Boolean(
      activeRun &&
        this.workspaceId &&
        termWorkers.some((w) => w.status === 'working' || w.status === 'queued' || w.status === 'needs_you')
    );
    if (needsPoll && activeRun) {
      if (this.terminalPollTimer === null) {
        const targetRunId = activeRun.id;
        this.terminalPollTimer = window.setInterval(() => {
          const cur = this.runs.find((r) => r.id === targetRunId);
          if (!cur) return;
          for (const w of cur.workers) {
            if (this.workerPaneModes.get(w.id) === 'terminal') {
              void this.loadWorkerTerminal(cur.id, w.id, false);
            }
          }
        }, 1500);
      }
    } else if (this.terminalPollTimer !== null) {
      window.clearInterval(this.terminalPollTimer);
      this.terminalPollTimer = null;
    }
  }

  private async handleSendTerminalInput(run: FleetRun, w: FleetWorker): Promise<void> {
    if (!this.workspaceId || this.workerTerminalSending.has(w.id)) return;
    const raw = this.workerTerminalDrafts.get(w.id) ?? '';
    const payload = raw.endsWith('\n') ? raw : `${raw}\n`;
    this.workerTerminalSending.add(w.id);
    this.renderBody();
    try {
      const res = await this.api.sendWorkerTerminalInput(this.workspaceId, run.id, w.id, payload);
      if (res.sent) {
        this.workerTerminalDrafts.set(w.id, '');
        await this.loadWorkerTerminal(run.id, w.id, false);
      } else {
        this.store.pushToast('warn', '当前终端不可写入', '该 Worker 进程已结束或未开放交互式 stdin。');
      }
    } catch (err) {
      this.store.pushToast('error', '发送终端输入失败', (err as Error).message);
    } finally {
      this.workerTerminalSending.delete(w.id);
      this.renderBody();
    }
  }

  private renderWorkerTerminalView(run: FleetRun, w: FleetWorker): HTMLElement {
    const snap = this.workerTerminalCache.get(w.id);
    if (!snap && this.workspaceId) {
      void this.loadWorkerTerminal(run.id, w.id, false);
    }
    const lines = snap?.lines || [];
    const interactive = Boolean(snap?.interactive);

    const termBody = el(
      'div',
      { className: 'fleet-term-body' },
      ...(lines.length > 0
        ? lines.map((line) =>
            el(
              'div',
              { className: 'term-line' },
              ...line.segments.map((seg) => {
                const classes: string[] = [];
                let inlineStyle: Record<string, string> | undefined;
                if (seg.bold) classes.push('term-bold');
                if (seg.dim) classes.push('term-dim');
                if (seg.fg) {
                  if (/^#[0-9a-fA-F]{6}$/.test(seg.fg)) {
                    inlineStyle = { color: seg.fg };
                  } else if (/^[a-z-]+$/.test(seg.fg)) {
                    classes.push(`term-fg-${seg.fg}`);
                  }
                }
                return el('span', {
                  className: classes.join(' '),
                  style: inlineStyle,
                  text: seg.text,
                });
              })
            )
          )
        : [el('div', { className: 'muted-xs', text: '暂无 CLI 终端输出（进程运行后将实时显示 ANSI 日志）。' })])
    );
    window.requestAnimationFrame(() => {
      if (termBody.isConnected) {
        termBody.scrollTop = termBody.scrollHeight;
      }
    });

    let inputBar: HTMLElement | null = null;
    if (interactive) {
      const termInput = el('input', {
        className: 'text-input input-xs',
        attrs: { type: 'text', placeholder: '发送终端输入，如 y + 回车' },
      });
      termInput.value = this.workerTerminalDrafts.get(w.id) || '';
      termInput.addEventListener('input', () => {
        this.workerTerminalDrafts.set(w.id, termInput.value);
      });
      termInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.isComposing) {
          ev.preventDefault();
          void this.handleSendTerminalInput(run, w);
        }
      });
      inputBar = el(
        'div',
        { className: 'fleet-term-input-bar' },
        termInput,
        el(
          'button',
          {
            className: 'btn btn-primary btn-xs',
            attrs: { type: 'button', disabled: this.workerTerminalSending.has(w.id) },
            on: { click: () => void this.handleSendTerminalInput(run, w) },
          },
          el('span', { text: '发送' })
        )
      );
    }

    return el(
      'div',
      { className: 'fleet-term-view' },
      el(
        'div',
        { className: 'fleet-term-header' },
        el('span', {
          className: `pill ${interactive ? 'pill-ok' : 'pill-subtle'}`,
          text: interactive ? '实时交互终端 (stdin 就绪)' : '终端日志回放',
        }),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-xs',
            attrs: { type: 'button' },
            on: { click: () => void this.loadWorkerTerminal(run.id, w.id, false) },
          },
          svgIcon('refresh', 11),
          el('span', { text: '刷新' })
        )
      ),
      termBody,
      inputBar
    );
  }

  /** Stage-4/5 micro-strip & zero-VM artifact polling: 1 fetch on switch/artifact update, 3s interval ONLY while workers are live (0% idle CPU). */
  private syncPreviewPolling(activeRun: FleetRun | null): void {
    const hasVisualCap = Boolean(
      activeRun &&
        this.subView === 'canvas' &&
        (activeRun.enableBrowserControl ||
          activeRun.isolationMode === 'sandbox' ||
          activeRun.workers.some(
            (w) =>
              w.enableBrowserControl ||
              w.isolationMode === 'sandbox' ||
              Boolean(w.sandboxId) ||
              (w.touchedArtifactPaths?.length || 0) > 0 ||
              w.lastPreviewSurface === 'artifact'
          ))
    );
    const hasLiveWorkers = Boolean(
      activeRun &&
        activeRun.workers.some((w) => w.status === 'working' || w.status === 'monitoring' || w.status === 'queued')
    );
    if (hasVisualCap && activeRun && this.workspaceId) {
      const artifactSig = activeRun.workers
        .map((w) => `${w.id}:${(w.touchedArtifactPaths || []).join(',')}:${w.status}`)
        .join('|');
      const switchedRun = this.previewPollRunId !== activeRun.id;
      const artifactChanged = !switchedRun && artifactSig !== this.previewArtifactSig;
      if (switchedRun) {
        if (this.previewPollTimer !== null) {
          window.clearInterval(this.previewPollTimer);
          this.previewPollTimer = null;
        }
        this.previewSnapshot.clear();
        this.previewPollRunId = activeRun.id;
        this.previewArtifactSig = artifactSig;
        void this.pollRunPreviewsById(activeRun.id);
      } else if (artifactChanged) {
        this.previewArtifactSig = artifactSig;
        void this.pollRunPreviewsById(activeRun.id);
      }
      if (hasLiveWorkers && this.previewPollTimer === null) {
        const targetRunId = activeRun.id;
        this.previewPollTimer = window.setInterval(() => {
          void this.pollRunPreviewsById(targetRunId);
        }, 3000);
      } else if (!hasLiveWorkers && this.previewPollTimer !== null) {
        window.clearInterval(this.previewPollTimer);
        this.previewPollTimer = null;
      }
    } else if (!hasVisualCap && (this.previewPollTimer !== null || this.previewPollRunId !== null)) {
      if (this.previewPollTimer !== null) {
        window.clearInterval(this.previewPollTimer);
        this.previewPollTimer = null;
      }
      this.previewPollRunId = null;
      this.previewArtifactSig = '';
      this.previewSnapshot.clear();
    }
  }

  private async pollRunPreviewsById(runId: string): Promise<void> {
    if (!this.workspaceId) return;
    try {
      const res = await this.api.getRunPreviews(this.workspaceId, runId);
      for (const item of res.workers) {
        const last = item.telemetry[item.telemetry.length - 1];
        const navItem = [...item.telemetry].reverse().find((t) => t.action === 'navigate' && t.targetLabel);
        const lastTermLine =
          item.surface === 'terminal' && Array.isArray(item.terminalTail) && item.terminalTail.length > 0
            ? item.terminalTail[item.terminalTail.length - 1].slice(0, 46)
            : '';
        const isArtifact = item.surface === 'artifact' && Boolean(item.artifact);
        const info: WorkerPreviewInfo = {
          workerId: item.workerId,
          exists: item.exists || isArtifact,
          actionLabel:
            isArtifact && item.artifact
              ? item.artifact.metaBadge || item.artifact.fileName
              : item.surface === 'terminal'
                ? lastTermLine || (item.tombstoned ? '休眠快照 · 终端日志' : '沙箱终端运行中')
                : last
                  ? `${previewActionVerb(last.action)}：${last.targetLabel}`
                  : item.exists
                    ? item.tombstoned
                      ? getLocale() === 'en-US'
                        ? 'Smart Hibernation · Snapshot'
                        : '智能休眠 · 快照'
                      : '画面已连接'
                    : '',
          thumbDataUrl: item.thumbnail?.dataUrl || null,
          privacyMasked: Boolean(item.privacyMasked),
          currentUrl: navItem?.targetLabel,
          surface: item.surface,
          terminalTail: item.terminalTail,
          sandboxId: item.sandboxId,
          tombstoned: item.tombstoned,
          artifact: item.artifact,
        };
        this.previewSnapshot.set(item.workerId, info);
        updateFleetMicroStrip(item.workerId, info);
        this.livePeek.updatePreviewSnapshot(item.workerId, {
          exists: item.exists,
          thumbnail: item.thumbnail,
          telemetry: item.telemetry,
          viewport: item.viewport,
          privacyMasked: item.privacyMasked,
          surface: item.surface,
          terminalTail: item.terminalTail,
          tombstoned: item.tombstoned,
          artifact: item.artifact,
        });
      }
    } catch {
      // daemon restart / transient failure: retry on next tick
    }
  }

  private setMotionLabAutoPlay(enabled: boolean): void {
    this.motionLabAutoPlay = enabled;
    if (this.motionLabTimer !== null) {
      window.clearInterval(this.motionLabTimer);
      this.motionLabTimer = null;
    }
    if (enabled) {
      this.motionLabTimer = window.setInterval(() => {
        if (this.subView !== 'motion-lab' || !this.bodyEl.isConnected) {
          this.setMotionLabAutoPlay(false);
          return;
        }
        const idx = AGENT_MOOD_CATALOG.findIndex((m) => m.mood === this.motionLabMood);
        const next = AGENT_MOOD_CATALOG[(idx + 1) % AGENT_MOOD_CATALOG.length];
        this.motionLabMood = next.mood;
        this.renderMotionLab();
      }, 2800);
    }
  }

  private renderMotionLab(): void {
    const activeMeta =
      AGENT_MOOD_CATALOG.find((m) => m.mood === this.motionLabMood) || AGENT_MOOD_CATALOG[0];

    const gridWrap = el('div', { className: 'motion-lab-groups' });
    const avatarNodes: HTMLElement[] = [];

    for (const group of SHOWCASE_AGENT_GROUPS) {
      const cards = group.ids.map((id) => {
        const brand = getAgentBrand(id, this.discoveredAgents);
        const statusForMood: FleetWorkerStatus =
          this.motionLabMood === 'done'
            ? 'done'
            : this.motionLabMood === 'failed'
            ? 'failed'
            : this.motionLabMood === 'needs_you'
            ? 'needs_you'
            : this.motionLabMood === 'blocked'
            ? 'blocked'
            : this.motionLabMood === 'monitoring'
            ? 'monitoring'
            : this.motionLabMood === 'idle' || this.motionLabMood === 'dozing'
            ? 'idle'
            : 'working';

        const avatar = renderAgentMoodAvatar({
          engineMode: id,
          status: statusForMood,
          mood: this.motionLabMood,
          isCoordinator: id === 'agy' && this.motionLabMood === 'synthesizing',
          hasSubagents: id === 'agy' && this.motionLabMood === 'synthesizing',
          size: this.motionLabSize,
          discovered: this.discoveredAgents,
          lookTarget: this.motionLabMood === 'blocked' ? { dx: -0.75, dy: -0.25 } : null,
        });
        avatarNodes.push(avatar);

        return el(
          'div',
          {
            className: `motion-lab-card mood-${this.motionLabMood}`,
            title: `${brand.label} · 单击戳一戳 / 双击 360° 翻转彩蛋`,
            on: {
              click: (ev) => {
                if (ev.target !== avatar && !avatar.contains(ev.target as Node)) {
                  avatar.dispatchEvent(new MouseEvent('click', { bubbles: false }));
                }
              },
              dblclick: (ev) => {
                if (ev.target !== avatar && !avatar.contains(ev.target as Node)) {
                  avatar.dispatchEvent(new MouseEvent('dblclick', { bubbles: false }));
                }
              },
            },
          },
          el('div', { className: 'motion-lab-stage' }, avatar),
          el('strong', { className: 'motion-lab-name', text: brand.label }),
          el('span', { className: 'motion-lab-code', text: brand.short })
        );
      });

      gridWrap.appendChild(
        el(
          'section',
          { className: 'motion-lab-group' },
          el(
            'div',
            { className: 'motion-lab-group-head' },
            el('strong', { text: group.title }),
            el('span', { className: 'muted-xs', text: `${group.ids.length} 款` })
          ),
          el('div', { className: 'motion-lab-grid' }, ...cards)
        )
      );
    }

    const moodStrip = el(
      'div',
      { className: 'motion-lab-mood-strip' },
      ...AGENT_MOOD_CATALOG.map((item) =>
        el(
          'button',
          {
            className: `motion-lab-mood-pill${item.mood === this.motionLabMood ? ' is-active' : ''}`,
            attrs: { type: 'button' },
            title: item.desc,
            on: {
              click: () => {
                if (this.motionLabAutoPlay) this.setMotionLabAutoPlay(false);
                this.motionLabMood = item.mood;
                this.renderMotionLab();
              },
            },
          },
          el('span', { text: item.short })
        )
      )
    );

    const labRoot = el(
      'div',
      { className: 'motion-lab-page' },
      el(
        'div',
        { className: 'motion-lab-hero' },
        el(
          'div',
          { className: 'motion-lab-hero-copy' },
          el('h3', { text: t('ext.motionLab') }),
          el('p', {
            className: 'muted-xs',
            text: '46 款主流 AI 真实透明前景抠图 · 待命极简无眼，悬停或执行时 0.18s 自然眨出柔光小眼 · 单击戳一戳，双击 360° 翻转撒礼花。',
          })
        ),
        el(
          'div',
          { className: 'inline-row' },
          el('button', {
            className: `btn btn-sm ${this.motionLabAutoPlay ? 'btn-primary' : 'btn-secondary'}`,
            text: this.motionLabAutoPlay ? '停止自动轮播' : '自动轮播状态',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.setMotionLabAutoPlay(!this.motionLabAutoPlay);
                this.renderMotionLab();
              },
            },
          }),
          el('button', {
            className: 'btn btn-secondary btn-sm',
            text: this.motionLabSize === 'xl' ? '切换标准 56px' : '切换高清 76px',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.motionLabSize = this.motionLabSize === 'xl' ? 'lg' : 'xl';
                this.renderMotionLab();
              },
            },
          }),
          el('button', {
            className: 'btn btn-secondary btn-sm',
            text: '全员 360° 齐欢呼',
            attrs: { type: 'button' },
            on: {
              click: () => {
                avatarNodes.forEach((node, i) => {
                  window.setTimeout(() => {
                    node.dispatchEvent(new MouseEvent('dblclick', { bubbles: false }));
                  }, i * 18);
                });
              },
            },
          })
        )
      ),
      moodStrip,
      el(
        'div',
        { className: 'motion-lab-state-banner' },
        el('strong', { text: `当前状态：${activeMeta.label}` }),
        el('span', { className: 'muted-xs', text: activeMeta.desc })
      ),
      gridWrap
    );

    replaceContent(this.bodyEl, labRoot);
  }

  private renderSplitWorkbench(run: FleetRun): void {
    const summaryBanner = run.coordinatorSummary
      ? el(
          'details',
          { className: 'fleet-summary-banner', attrs: { open: true } },
          el('summary', { className: 'fleet-summary-title', text: 'Coordinator 全局汇总报告' }),
          (() => {
            const box = el('div', { className: 'md-content fleet-summary-md' });
            box.appendChild(renderMarkdown(run.coordinatorSummary));
            return box;
          })()
        )
      : null;

    if (run.workers.length === 0) {
      replaceContent(
        this.bodyEl,
        summaryBanner,
        el(
          'div',
          { className: 'empty-hint' },
          el('span', {
            text:
              run.strategy === 'coordinator' && run.status === 'active'
                ? 'Coordinator 正在分析目标并拆解子任务拓扑，Worker 窗格即将自动出现...'
                : '当前任务暂无 Agent，点击上方「追加 Agent」添加成员。',
          })
        )
      );
      return;
    }

    const visibleWorkers =
      this.splitDensity === 'focus' && this.focusedWorkerId
        ? run.workers.filter((w) => w.id === this.focusedWorkerId)
        : run.workers;
    const workersToRender = visibleWorkers.length > 0 ? visibleWorkers : run.workers;

    const focusBar =
      this.splitDensity === 'focus'
        ? el(
            'div',
            { className: 'fleet-focus-strip' },
            ...run.workers.map((w) =>
              el(
                'button',
                {
                  className: `glass-chip${w.id === (this.focusedWorkerId || run.workers[0]?.id) ? ' is-active' : ''}`,
                  attrs: { type: 'button' },
                  on: {
                    click: () => {
                      this.focusedWorkerId = w.id;
                      this.renderBody();
                    },
                  },
                },
                renderAgentStateDot(w.status, Boolean(w.unreadDone)),
                el('span', { text: `${w.title} (${w.engineMode.toUpperCase()})` })
              )
            )
          )
        : null;

    const gridCls =
      this.splitDensity === 'focus'
        ? 'fleet-split-grid is-focus'
        : this.splitDensity === '4grid'
        ? 'fleet-split-grid is-4grid'
        : 'fleet-split-grid is-2col';

    const topologyStrip =
      run.workers.length > 0
        ? el(
            'div',
            { className: 'fleet-topology-strip' },
            el('span', { className: 'muted-xs', text: '协同拓扑:' }),
            ...run.workers.map((w) =>
              el(
                'button',
                {
                  className: `fleet-topo-node${w.isCoordinator ? ' is-coord' : ''}${w.id === this.focusedWorkerId ? ' is-focused' : ''}`,
                  attrs: { type: 'button' },
                  title: `${w.title} · ${statusLabel(w.status)}${w.dependsOn?.length ? ` · 依赖 ${w.dependsOn.length} 项` : ''}`,
                  on: {
                    click: () => {
                      this.focusedWorkerId = w.id;
                      this.renderBody();
                    },
                  },
                },
                renderAgentStateDot(w.status, Boolean(w.unreadDone)),
                el('span', { text: w.isCoordinator ? `${w.title} (唤醒 ${run.coordinatorWakeCount ?? 0}/${run.maxCoordinatorWakes ?? 8})` : w.title }),
                el('span', { className: 'fleet-topo-eng', text: w.engineMode.toUpperCase() })
              )
            )
          )
        : null;

    const panes = workersToRender.map((w) => this.renderWorkerPane(run, w));

    replaceContent(
      this.bodyEl,
      summaryBanner,
      topologyStrip,
      focusBar,
      el('div', { className: gridCls }, ...panes)
    );
  }

  private renderNativeThinkingBlock(
    rawThinking: string,
    opts?: { durationMs?: number; isLive?: boolean; defaultOpen?: boolean }
  ): HTMLElement {
    const text = String(rawThinking || '').trim();
    const durLabel = opts?.durationMs ? ` · 持续 ${formatDur(opts.durationMs)}` : '';
    const isOpen = opts?.defaultOpen !== undefined ? opts.defaultOpen : true;
    const summaryText = opts?.isLive
      ? `思考中${durLabel}`
      : `思考${durLabel}`;
    return el(
      'details',
      {
        className: 'fleet-native-thinking',
        attrs: { open: isOpen },
      },
      el('summary', { className: 'fleet-native-thinking-sum', text: summaryText }),
      el('div', { className: 'fleet-native-thinking-body', text })
    );
  }

  private renderChronologicalTimeline(
    blocks: FleetTimelineBlock[],
    opts: { keyPrefix: string; isLive?: boolean }
  ): HTMLElement {
    const valid = blocks.filter((b) => {
      if (b.kind === 'thinking' || b.kind === 'text') return Boolean(b.text && b.text.trim());
      return Array.isArray(b.tools) && b.tools.length > 0;
    });
    const children: HTMLElement[] = [];
    valid.forEach((block, idx) => {
      const isLast = idx === valid.length - 1;
      if (block.kind === 'thinking') {
        children.push(
          this.renderNativeThinkingBlock(block.text, {
            durationMs: block.durationMs,
            isLive: Boolean(opts.isLive && isLast),
            defaultOpen: true,
          })
        );
        return;
      }
      if (block.kind === 'tool_batch') {
        const msgTools = block.tools.filter((t) => t.tool !== 'agent.status' || t.summary.trim());
        if (msgTools.length === 0) return;
        children.push(
          this.renderToolBatchFold(msgTools, {
            batchKey: `${opts.keyPrefix}:tb:${idx}`,
            totalCount: msgTools.length,
          })
        );
        return;
      }
      const cleaned = sanitizeAgentDisplayText(block.text);
      const display = cleaned || block.text.trim();
      if (!display) return;
      const mdEl = el('div', { className: 'md-content fleet-msg-md fleet-timeline-prose' });
      mdEl.appendChild(renderMarkdown(display));
      children.push(mdEl);
    });
    return el('div', { className: 'fleet-timeline-stack' }, ...children);
  }

  private renderToolBatchFold(
    tools: FleetToolTrace[],
    opts?: { batchKey?: string; totalCount?: number; elapsedText?: string; defaultOpen?: boolean }
  ): HTMLElement {
    const count = Math.max(opts?.totalCount || 0, tools.length);
    const isOpen = opts?.batchKey
      ? this.expandedToolBatches.has(opts.batchKey)
      : Boolean(opts?.defaultOpen);
    const rowsEl = el(
      'div',
      { className: 'fleet-live-tools-list' },
      ...tools.map((t) => {
        const clk = t.timestamp
          ? new Date(t.timestamp).toLocaleTimeString('zh-CN', { hour12: false })
          : '';
        const text = t.tool === 'agent.status' ? t.summary : `${t.tool} · ${t.summary}`;
        return el(
          'div',
          { className: 'fleet-live-tool-row' },
          el('span', { className: 'fleet-live-tool-time', text: clk }),
          el('span', { className: 'fleet-live-tool-text', text, title: t.targetPath || text })
        );
      })
    );
    const detailsEl = el(
      'details',
      {
        className: 'fleet-done-tools-fold fleet-tool-batch',
        attrs: { open: isOpen },
      },
      el(
        'summary',
        { className: 'fleet-done-tools-sum' },
        el(
          'span',
          { className: 'inline-row' },
          el('span', { className: 'sb-run-dot is-done' }),
          el('span', { text: `已执行 ${count} 步工具（点击展开）` })
        ),
        opts?.elapsedText ? el('span', { className: 'muted-xs', text: opts.elapsedText }) : null
      ),
      el('div', { className: 'fleet-done-tools-body' }, rowsEl)
    ) as HTMLDetailsElement;
    if (opts?.batchKey) {
      const key = opts.batchKey;
      detailsEl.addEventListener('toggle', () => {
        if (detailsEl.open) this.expandedToolBatches.add(key);
        else this.expandedToolBatches.delete(key);
      });
    }
    return detailsEl;
  }

  private renderLiveToolsInto(container: HTMLElement, w: FleetWorker): void {
    const isFiller = (s: string): boolean =>
      /^(?:正在继续推理与组织回复|智能体思考推理中|正在整理回复|已发送指令|正在校验|正在建立|正在启动|Continuing reasoning|Agent is thinking|\[工具\]\s*update_steps)/i.test(
        s.trim()
      );
    const rawTools = (w.activeTools || []).filter((t) => !isFiller(t.summary || ''));
    const isWorking = w.status === 'working';
    const show = isWorking || rawTools.length > 0;
    container.classList.toggle('hidden', !show);
    container.classList.toggle('is-completed', !isWorking);
    if (!show) return;

    const elapsedMs =
      isWorking && w.startedAt
        ? Math.max(0, Date.now() - Date.parse(w.startedAt))
        : w.durationMs || 0;
    const elapsedText = elapsedMs > 0 ? formatDur(elapsedMs) : '刚启动';

    if (!isWorking) {
      replaceContent(
        container,
        this.renderToolBatchFold(rawTools, {
          batchKey: `done:${w.id}`,
          totalCount: Math.max(w.toolCallCount || 0, rawTools.length),
          elapsedText,
        })
      );
      return;
    }

    const latestTool = rawTools[rawTools.length - 1];
    const earlierTools = rawTools.length > 1 ? rawTools.slice(0, -1) : [];
    const latestRow = latestTool
      ? (() => {
          const clk = latestTool.timestamp
            ? new Date(latestTool.timestamp).toLocaleTimeString('zh-CN', { hour12: false })
            : '';
          const text =
            latestTool.tool === 'agent.status'
              ? latestTool.summary
              : `${latestTool.tool} · ${latestTool.summary}`;
          return el(
            'div',
            { className: 'fleet-live-tool-row is-latest' },
            el('span', { className: 'fleet-live-tool-time', text: clk }),
            el('span', { className: 'fleet-live-tool-text', text })
          );
        })()
      : el('div', { className: 'muted-xs', text: w.progress || '等待引擎返回首个动作...' });

    const earlierFold =
      earlierTools.length > 0
        ? this.renderToolBatchFold(earlierTools, {
            batchKey: `live:${w.id}`,
            totalCount: earlierTools.length,
          })
        : null;

    replaceContent(
      container,
      el(
        'div',
        { className: 'fleet-live-tools-head' },
        el(
          'div',
          { className: 'inline-row' },
          el('span', { className: 'sb-run-dot is-busy' }),
          el('strong', { text: '实时执行轨迹' }),
          el('span', { className: 'muted-xs', text: `共 ${Math.max(w.toolCallCount || 0, rawTools.length)} 步` })
        ),
        el('span', { className: 'fleet-live-elapsed', text: `已运行 ${elapsedText}` })
      ),
      earlierFold,
      latestRow
    );
  }

  private parseStructuredSections(rawText: string): Array<{
    title: string;
    body: string;
    preview: string;
    tone?: 'pass' | 'reject' | 'warn';
    priority: boolean;
  }> {
    const lines = String(rawText || '').split(/\r?\n/);
    const sections: Array<{ title: string; bodyLines: string[] }> = [];
    let current: { title: string; bodyLines: string[] } = { title: '', bodyLines: [] };
    let inCode = false;

    const cleanTitle = (s: string): string =>
      s
        .replace(/^#{1,6}\s+/, '')
        .replace(/\*\*(.*?)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .trim();

    for (const line of lines) {
      const trimmed = line.trim();
      if (/^```/.test(trimmed)) {
        inCode = !inCode;
        current.bodyLines.push(line);
        continue;
      }
      const isHeading =
        !inCode &&
        (/^#{1,3}\s+\S/.test(trimmed) ||
          /^(?:\*\*)?[一二三四五六七八九十]+[、.．]\s*[^*]{2,42}(?:\*\*)?$/.test(trimmed));
      if (isHeading) {
        if (current.title || current.bodyLines.some((l) => l.trim())) {
          sections.push(current);
        }
        current = { title: cleanTitle(trimmed), bodyLines: [] };
      } else {
        current.bodyLines.push(line);
      }
    }
    if (current.title || current.bodyLines.some((l) => l.trim())) {
      sections.push(current);
    }

    const detectTone = (text: string): 'pass' | 'reject' | 'warn' | undefined => {
      if (/驳回|不予批准|否决|FAIL|打回|禁止/.test(text)) return 'reject';
      if (/盲点|风险|待确认|附条件|待补|阻塞|缺失|警告/.test(text)) return 'warn';
      if (/核心结论|结论|总评|通过|同意|PASS|已完成|建议/.test(text)) return 'pass';
      return undefined;
    };

    return sections
      .map((sec) => {
        const body = sec.bodyLines.join('\n').trim();
        const firstRealLine =
          sec.bodyLines
            .map((l) =>
              l
                .trim()
                .replace(/^[-*+•>]\s+/, '')
                .replace(/\*\*(.*?)\*\*/g, '$1')
                .replace(/`([^`]+)`/g, '$1')
            )
            .find((l) => l.length >= 6 && !/^```|^\|/.test(l)) || '';
        const preview = firstRealLine.length > 64 ? `${firstRealLine.slice(0, 62)}…` : firstRealLine;
        const tone = detectTone(`${sec.title}\n${preview}`);
        const priority = /核心|结论|裁定|摘要|总结|风险|盲点|行动/.test(sec.title);
        return { title: sec.title, body, preview, tone, priority };
      })
      .filter((s) => !/fleet-actions/i.test(s.title) && (s.body.length > 0 || s.title.length > 0));
  }

  private renderWorkerPane(run: FleetRun, w: FleetWorker, onClose?: () => void): HTMLElement {
    const isBusy = this.busyWorkerIds.has(w.id);
    const isFocused = this.focusedWorkerId === w.id;
    const handoffOpen = this.handoffOpenWorkerIdSet.has(w.id);
    const peerOpen = this.peerForwardOpenSet.has(w.id);
    const otherPeers = run.workers.filter((x) => x.id !== w.id);

    const progressEl = el('span', {
      className: 'fleet-pane-progress',
      text: sanitizeLiveProgressText(w.progress, statusLabel(w.status)),
    });
    this.liveProgressEls.set(w.id, progressEl);

    const headTitleGroup = el(
      'div',
      { className: 'fleet-pane-title-group' },
      renderAgentMoodAvatar({
        engineMode: w.engineMode,
        status: w.status,
        mood: resolveAgentMood(w),
        unreadDone: Boolean(w.unreadDone),
        isCoordinator: w.isCoordinator,
        size: 'sm',
        discovered: this.discoveredAgents,
      }),
      w.isCoordinator ? el('span', { className: 'pill fleet-coord-badge', text: 'Coordinator' }) : null,
      el('strong', { className: 'fleet-pane-title', text: w.title }),
      el('span', {
        className: 'pill pill-subtle',
        text: getAgentBrand(w.engineMode, this.discoveredAgents).label,
      }),
      w.botName ? el('span', { className: 'pill pill-subtle', text: w.botName }) : null,
      w.worktreeBranch ? el('span', { className: 'pill pill-worktree', text: w.worktreeBranch }) : null,
      w.estTokens ? el('span', { className: 'muted-xs', text: formatTokens(w.estTokens) }) : null,
      w.durationMs !== undefined ? el('span', { className: 'muted-xs', text: formatDur(w.durationMs) }) : null
    );
    agentHoverPeek.attach(headTitleGroup, () => ({
      worker: w,
      run,
      discovered: this.discoveredAgents,
      hint: '可在下方直接发消息、跨引擎交接或转发给其他协同 Agent',
    }));

    // Compact single-layer Worker Pane tools: primary stop/retry + "···" menu + optional close X
    const paneMoreMenu = el(
      'details',
      { className: 'fleet-more-menu' },
      el('summary', { className: 'btn btn-ghost btn-xs fleet-more-trigger', title: '更多操作' }, el('span', { text: '···' })),
      el(
        'div',
        { className: 'fleet-more-dropdown' },
        otherPeers.length > 0
          ? el(
              'button',
              {
                className: 'fleet-more-item',
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    if (peerOpen) this.peerForwardOpenSet.delete(w.id);
                    else {
                      this.peerForwardOpenSet.add(w.id);
                      this.handoffOpenWorkerIdSet.delete(w.id);
                    }
                    this.renderBody();
                  },
                },
              },
              svgIcon('chat', 12),
              el('span', { text: '协同伙伴发信' })
            )
          : null,
        el(
          'button',
          {
            className: 'fleet-more-item',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.openWorkerSkillsModal(run.id, w.id);
              },
            },
          },
          svgIcon('spark', 12),
          el('span', {
            text: `配置技能 (Skills)${w.equippedSkills?.length ? ` (${w.equippedSkills.length})` : ''}...`,
          })
        ),
        el(
          'button',
          {
            className: 'fleet-more-item',
            attrs: { type: 'button' },
            on: {
              click: () => {
                if (handoffOpen) this.handoffOpenWorkerIdSet.delete(w.id);
                else {
                  this.handoffOpenWorkerIdSet.add(w.id);
                  this.peerForwardOpenSet.delete(w.id);
                }
                this.renderBody();
              },
            },
          },
          svgIcon('send', 12),
          el('span', { text: '跨引擎交接' })
        ),
        !w.isCoordinator
          ? el(
              'button',
              {
                className: 'fleet-more-item',
                attrs: { type: 'button' },
                on: { click: () => void this.handlePromoteWorkerToBot(w) },
              },
              svgIcon('bot', 12),
              el('span', { text: '存为专职助手' })
            )
          : null,
        w.proposalIds.length > 0
          ? el(
              'button',
              {
                className: 'fleet-more-item',
                attrs: { type: 'button' },
                on: { click: () => this.store.setActiveTab('proposals') },
              },
              svgIcon('diff', 12),
              el('span', { text: `查看 ${w.proposalIds.length} 个 Diff` })
            )
          : null
      )
    );

    const head = el(
      'div',
      { className: 'fleet-pane-head' },
      headTitleGroup,
      el(
        'div',
        { className: 'fleet-pane-tools' },
        w.status === 'working'
          ? el(
              'button',
              {
                className: 'btn btn-ghost btn-xs',
                title: '停止此 Worker',
                attrs: { type: 'button' },
                on: {
                  click: async () => {
                    if (!this.workspaceId) return;
                    await this.api.stopFleetWorker(this.workspaceId, run.id, w.id);
                    await this.refresh();
                  },
                },
              },
              svgIcon('stop', 11),
              el('span', { text: '停止' })
            )
          : el(
              'button',
              {
                className: 'btn btn-ghost btn-xs',
                title: '重试此 Worker',
                attrs: { type: 'button' },
                on: {
                  click: async () => {
                    if (!this.workspaceId) return;
                    await this.api.retryFleetWorker(this.workspaceId, run.id, w.id);
                  },
                },
              },
              svgIcon('refresh', 11),
              el('span', { text: '重试' })
            ),
        paneMoreMenu,
        onClose
          ? el(
              'button',
              {
                className: 'btn btn-ghost btn-xs',
                title: '收起操控台',
                attrs: { type: 'button' },
                on: { click: onClose },
              },
              svgIcon('close', 12)
            )
          : null
      )
    );

    const handleVaultDecision = async (requestId: string, decision: 'allow' | 'deny') => {
      try {
        const res = await this.api.approveVaultAutofill(requestId, decision);
        if (decision === 'allow' && res.ok) {
          this.store.pushToast(
            'success',
            '已放行并完成盲填',
            `已向目标页面注入 ${(res.injected || ['password']).join(' + ')}（明文未暴露给模型），Agent 将自动继续。`
          );
        } else if (decision === 'deny') {
          this.store.pushToast('info', '已拒绝本次盲填请求', 'Agent 已收到拒绝通知。');
        } else {
          this.store.pushToast('warn', '放行未完成', res.error || '请检查当前页面状态');
        }
      } catch (err) {
        this.store.pushToast(
          'error',
          '审批提交失败',
          err instanceof Error ? err.message : String(err)
        );
      } finally {
        await this.refresh();
      }
    };

    const needsYouBanner =
      w.status === 'needs_you' && w.askQuestion
        ? el(
            'div',
            { className: 'fleet-needs-you-banner' },
            el('div', { className: 'fleet-ny-head', text: w.askVaultRequestId ? '密码保险箱盲填待确认' : '等待你的确认' }),
            el('div', { className: 'fleet-ny-question', text: w.askQuestion }),
            w.askVaultRequestId
              ? el(
                  'div',
                  { className: 'fleet-ny-options' },
                  el('button', {
                    className: 'btn btn-primary btn-xs',
                    text: '本次放行盲填',
                    attrs: { type: 'button', disabled: isBusy },
                    on: { click: () => void handleVaultDecision(w.askVaultRequestId!, 'allow') },
                  }),
                  el('button', {
                    className: 'btn btn-secondary btn-xs',
                    text: '拒绝本次请求',
                    attrs: { type: 'button', disabled: isBusy },
                    on: { click: () => void handleVaultDecision(w.askVaultRequestId!, 'deny') },
                  }),
                  el('button', {
                    className: 'btn btn-ghost btn-xs',
                    text: '打开密码保险箱',
                    attrs: { type: 'button' },
                    on: { click: () => this.store.setActiveTab('vault') },
                  })
                )
              : w.askOptions && w.askOptions.length > 0
                ? el(
                    'div',
                    { className: 'fleet-ny-options' },
                    ...w.askOptions.map((opt) =>
                      el('button', {
                        className: 'btn btn-primary btn-xs',
                        text: opt,
                        attrs: { type: 'button', disabled: isBusy },
                        on: { click: () => void this.handleSendToWorker(run, w, opt) },
                      })
                    )
                  )
                : null
          )
        : null;

    let handoffPanel: HTMLElement | null = null;
    if (handoffOpen) {
      const curTarget =
        this.handoffTargetEngine.get(w.id) || (w.engineMode === 'claude' ? 'codex' : 'claude');
      const selectableEngines = this.getSelectableEngines();
      const targetSel = el(
        'select',
        {
          className: 'select-input input-xs',
          on: {
            change: (ev) => {
              this.handoffTargetEngine.set(w.id, (ev.target as HTMLSelectElement).value as SwarmEngineMode);
            },
          },
        },
        ...selectableEngines.map((e) =>
          el('option', {
            text: e.runnable ? e.label : `${e.label} (仅发现)`,
            attrs: { value: e.id, selected: e.id === curTarget },
          })
        )
      );
      const instrInput = el('input', {
        className: 'text-input input-xs',
        attrs: { type: 'text', placeholder: '交接说明（例如：请审查上述方案的边界与安全性）' },
      });
      instrInput.value = this.handoffInstruction.get(w.id) || '';
      instrInput.addEventListener('input', () => {
        this.handoffInstruction.set(w.id, instrInput.value);
      });
      handoffPanel = el(
        'div',
        { className: 'fleet-handoff-bar' },
        el('span', { className: 'muted-xs', text: '交接给:' }),
        targetSel,
        instrInput,
        el('button', {
          className: 'btn btn-primary btn-xs',
          text: '确认交接',
          attrs: { type: 'button' },
          on: { click: () => void this.handleHandoffWorker(run, w) },
        })
      );
    }

    let peerPanel: HTMLElement | null = null;
    if (peerOpen && otherPeers.length > 0) {
      const curPeerId = this.peerForwardTarget.get(w.id) || otherPeers[0].id;
      const peerSel = el(
        'select',
        {
          className: 'select-input input-xs',
          on: {
            change: (ev) => {
              this.peerForwardTarget.set(w.id, (ev.target as HTMLSelectElement).value);
            },
          },
        },
        ...otherPeers.map((p) =>
          el('option', {
            text: `${p.title} (${p.engineMode.toUpperCase()})`,
            attrs: { value: p.id, selected: p.id === curPeerId },
          })
        )
      );
      const peerInput = el('input', {
        className: 'text-input input-xs',
        attrs: { type: 'text', placeholder: '留空则自动转发最新产出给对方审阅/继续...' },
      });
      peerInput.value = this.peerForwardText.get(w.id) || '';
      peerInput.addEventListener('input', () => {
        this.peerForwardText.set(w.id, peerInput.value);
      });
      peerPanel = el(
        'div',
        { className: 'fleet-handoff-bar' },
        el('span', { className: 'muted-xs', text: '发信唤醒:' }),
        peerSel,
        peerInput,
        el('button', {
          className: 'btn btn-primary btn-xs',
          text: '发送协同',
          attrs: { type: 'button' },
          on: { click: () => void this.handlePeerForward(run, w) },
        })
      );
    }

    const paneMode = this.workerPaneModes.get(w.id) || 'structured';
    const isFullTextMode = paneMode === 'fulltext';
    const isTerminalMode = paneMode === 'terminal';

    const normalizedMsgs = w.messages
      .map((m) => {
        const cleaned = sanitizeAgentDisplayText(m.text);
        const displayText =
          cleaned ||
          (m.role === 'assistant' && /```fleet-actions/i.test(m.text || '')
            ? '已自动完成任务拆解与子 Agent 派发。'
            : m.text?.trim()
            ? sanitizeLiveProgressText(m.text, '已执行协同动作')
            : '');
        if (!displayText) return null;
        return { msg: m, displayText };
      })
      .filter((x): x is { msg: FleetWorker['messages'][number]; displayText: string } => Boolean(x));

    const buildFullMsgBubble = (item: { msg: FleetWorker['messages'][number]; displayText: string }): HTMLElement => {
      const { msg: m, displayText } = item;
      const hasTimeline = m.role === 'assistant' && Array.isArray(m.timeline) && m.timeline.length > 0;
      const timelineHasThinking =
        hasTimeline && m.timeline!.some((b) => b.kind === 'thinking' && Boolean(b.text && b.text.trim()));
      const timelineEl = hasTimeline
        ? this.renderChronologicalTimeline(m.timeline!, { keyPrefix: `msg:${m.id}` })
        : null;
      const contentEl = hasTimeline ? null : el('div', { className: 'md-content fleet-msg-md' });
      if (contentEl) contentEl.appendChild(renderMarkdown(displayText));
      const thinkingEl =
        !timelineHasThinking && m.role === 'assistant' && m.thinking && m.thinking.trim()
          ? this.renderNativeThinkingBlock(m.thinking, { durationMs: m.durationMs, defaultOpen: true })
          : null;
      const msgTools = (m.tools || []).filter((t) => t.tool !== 'agent.status' || t.summary.trim());
      const toolBatchEl =
        !hasTimeline && m.role === 'assistant' && msgTools.length > 0
          ? this.renderToolBatchFold(msgTools, {
              batchKey: `msg:${m.id}`,
              totalCount: msgTools.length,
              elapsedText: m.durationMs ? formatDur(m.durationMs) : undefined,
            })
          : null;
      return el(
        'div',
        { className: `fleet-msg fleet-msg-${m.role}` },
        el(
          'div',
          { className: 'fleet-msg-meta' },
          el('span', {
            text:
              m.senderLabel ||
              (m.role === 'assistant'
                ? w.title
                : m.role === 'peer'
                ? '伙伴 Agent 来信'
                : m.role === 'system'
                ? '系统自动唤醒'
                : m.role === 'coordinator'
                ? 'Coordinator 指令'
                : '你'),
          }),
          el('span', { className: 'muted-xs', text: formatRelativeTime(m.timestamp) })
        ),
        thinkingEl,
        timelineEl,
        toolBatchEl,
        contentEl
      );
    };

    const msgEls: HTMLElement[] = [];
    if (isFullTextMode || normalizedMsgs.length === 0) {
      for (const item of normalizedMsgs) {
        msgEls.push(buildFullMsgBubble(item));
      }
    } else {
      // Structured Reading Mode: ALWAYS show the opening prompt/dispatch + all recent turns (up to 8)
      // expanded by default so user -> coordinator, coordinator -> sub-agent, sub-agent -> coordinator,
      // and user follow-up prompts are 100% transparent and never hidden behind closed folds!
      const MAX_VISIBLE_RECENT = 8;
      const keepFirstPrompt =
        normalizedMsgs.length > MAX_VISIBLE_RECENT && normalizedMsgs[0].msg.role !== 'assistant';
      const splitStart = Math.max(keepFirstPrompt ? 1 : 0, normalizedMsgs.length - MAX_VISIBLE_RECENT);
      const historyItems = normalizedMsgs.slice(keepFirstPrompt ? 1 : 0, splitStart);
      const recentItems = keepFirstPrompt
        ? [normalizedMsgs[0], ...normalizedMsgs.slice(splitStart)]
        : normalizedMsgs.slice(splitStart);

      if (keepFirstPrompt) {
        msgEls.push(buildFullMsgBubble(recentItems[0]));
      }
      if (historyItems.length > 0) {
        msgEls.push(
          el(
            'details',
            { className: 'fleet-history-fold' },
            el('summary', {
              className: 'fleet-history-fold-sum',
              text: `查看中间 ${historyItems.length} 条历史交互`,
            }),
            el('div', { className: 'fleet-history-fold-body' }, ...historyItems.map(buildFullMsgBubble))
          )
        );
      }

      const tailItems = keepFirstPrompt ? recentItems.slice(1) : recentItems;
      for (const item of tailItems) {
        if (item.msg.role !== 'assistant') {
          // Always show user / coordinator / sub-agent report / follow-up prompts expanded in full!
          msgEls.push(buildFullMsgBubble(item));
          continue;
        }

        if (Array.isArray(item.msg.timeline) && item.msg.timeline.length > 0) {
          msgEls.push(buildFullMsgBubble(item));
          continue;
        }

        const sections = this.parseStructuredSections(item.displayText);
        if (sections.length >= 2) {
          let openCount = 0;
          const sectionCards = sections.map((sec, idx) => {
            // Keep first 3 sections (and priority/conclusion sections) OPEN with real readable content!
            const shouldOpen = sec.priority || idx < 3 || openCount < 2;
            if (shouldOpen) openCount += 1;
            const bodyEl = el('div', { className: 'md-content fleet-msg-md fleet-sec-md' });
            if (sec.body) bodyEl.appendChild(renderMarkdown(sec.body));

            if (!sec.title) {
              return el('div', { className: 'fleet-sec-card is-intro' }, bodyEl);
            }

            return el(
              'details',
              {
                className: `fleet-sec-card${sec.tone ? ` tone-${sec.tone}` : ''}`,
                attrs: { open: shouldOpen },
              },
              el(
                'summary',
                { className: 'fleet-sec-head' },
                el('span', { className: `fleet-sec-dot${sec.tone ? ` tone-${sec.tone}` : ''}` }),
                el(
                  'div',
                  { className: 'fleet-sec-head-text' },
                  el('strong', { className: 'fleet-sec-title', text: sec.title }),
                  !shouldOpen && sec.preview
                    ? el('span', { className: 'fleet-sec-preview', text: sec.preview })
                    : null
                )
              ),
              sec.body ? el('div', { className: 'fleet-sec-body' }, bodyEl) : null
            );
          });

          const msgThinkingEl =
            item.msg.thinking && item.msg.thinking.trim()
              ? this.renderNativeThinkingBlock(item.msg.thinking, { durationMs: item.msg.durationMs })
              : null;
          const msgTools = (item.msg.tools || []).filter((t) => t.tool !== 'agent.status' || t.summary.trim());
          const msgToolBatchEl =
            msgTools.length > 0
              ? this.renderToolBatchFold(msgTools, {
                  batchKey: `msg:${item.msg.id}`,
                  totalCount: msgTools.length,
                  elapsedText: item.msg.durationMs ? formatDur(item.msg.durationMs) : undefined,
                })
              : null;

          msgEls.push(
            el(
              'div',
              { className: 'fleet-structured-reply' },
              el(
                'div',
                { className: 'fleet-msg-meta' },
                el('span', { text: `${w.title} · 共 ${sections.length} 节` }),
                el('span', { className: 'muted-xs', text: formatRelativeTime(item.msg.timestamp) })
              ),
              msgThinkingEl,
              msgToolBatchEl,
              ...sectionCards
            )
          );
        } else {
          msgEls.push(buildFullMsgBubble(item));
        }
      }
    }

    const hasLiveTimeline =
      (w.status === 'working' || w.status === 'monitoring') &&
      Array.isArray(w.liveTimeline) &&
      w.liveTimeline.length > 0;
    const liveTimelineEl = el(
      'div',
      { className: `fleet-live-timeline${hasLiveTimeline ? '' : ' hidden'}` },
      hasLiveTimeline
        ? this.renderChronologicalTimeline(w.liveTimeline!, { keyPrefix: `live:${w.id}`, isLive: true })
        : null
    );
    this.liveTimelineEls.set(w.id, liveTimelineEl);

    const rawLiveThinking = String(w.lastThinking || '').trim();
    const liveThinkingEl = el(
      'details',
      {
        className: `fleet-live-thinking${!hasLiveTimeline && rawLiveThinking ? '' : ' hidden'}`,
        attrs: { open: true },
      },
      el('summary', { className: 'fleet-live-thinking-sum', text: '思考中' }),
      el('div', {
        className: 'fleet-live-thinking-body',
        text: rawLiveThinking,
      })
    );
    this.liveThinkingEls.set(w.id, liveThinkingEl);

    const cleanDelta = w.status === 'working' ? sanitizeAgentDisplayText(w.lastDelta) : '';
    const liveDeltaEl = el('div', {
      className: `fleet-live-delta${!hasLiveTimeline && cleanDelta ? '' : ' hidden'}`,
      text: cleanDelta,
    });
    this.liveDeltaEls.set(w.id, liveDeltaEl);

    const lastAssistantMsg = [...(w.messages || [])].reverse().find((m) => m.role === 'assistant');
    const lastMsgHasTools = Boolean(
      lastAssistantMsg &&
        ((Array.isArray(lastAssistantMsg.tools) && lastAssistantMsg.tools.length > 0) ||
          (Array.isArray(lastAssistantMsg.timeline) &&
            lastAssistantMsg.timeline.some((b) => b.kind === 'tool_batch' && b.tools.length > 0)))
    );
    const liveToolsEl = el('div', { className: 'fleet-live-tools-card hidden' });
    if (!hasLiveTimeline && (w.status === 'working' || !lastMsgHasTools)) {
      this.renderLiveToolsInto(liveToolsEl, w);
    }
    this.liveToolsEls.set(w.id, liveToolsEl);

    const errEl = w.error ? el('div', { className: 'fleet-pane-error', text: w.error }) : null;

    const streamBox = el(
      'div',
      { className: 'fleet-pane-stream' },
      ...msgEls,
      liveTimelineEl,
      liveToolsEl,
      liveThinkingEl,
      liveDeltaEl,
      errEl
    );
    window.requestAnimationFrame(() => {
      if (streamBox.isConnected) {
        streamBox.scrollTop = streamBox.scrollHeight;
      }
    });

    const draftInput = el('input', {
      className: 'text-input fleet-pane-input',
      attrs: {
        type: 'text',
        placeholder:
          w.status === 'needs_you'
            ? '输入回复确认，继续执行该 Agent...'
            : w.status === 'working'
            ? '给此 Agent 发送实时纠偏/补充指令...'
            : '继续向此 Agent 追问 (Follow-up)...',
      },
    });
    draftInput.value = this.workerDrafts.get(w.id) || '';
    draftInput.addEventListener('input', () => {
      this.workerDrafts.set(w.id, draftInput.value);
    });
    draftInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        void this.handleSendToWorker(run, w);
      }
    });

    const workerMicBtn = createInlineVoiceMicButton({
      api: this.api,
      store: this.store,
      getWorkspaceId: () => this.workspaceId,
      inputEl: draftInput,
      onValueChange: (val) => {
        this.workerDrafts.set(w.id, val);
      },
      title: `语音输入给「${w.title}」（点击录音，再次点击转写）`,
    });

    const interruptActive = Boolean(this.workerInterruptMap.get(w.id));
    const footer = el(
      'div',
      { className: 'fleet-pane-footer' },
      draftInput,
      workerMicBtn,
      w.status === 'working'
        ? el('button', {
            className: `glass-chip${interruptActive ? ' is-active' : ''}`,
            text: '中断重导向',
            title: '开启后将立即中止当前轮次并以新指令重启',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.workerInterruptMap.set(w.id, !interruptActive);
                this.renderBody();
              },
            },
          })
        : null,
      el(
        'button',
        {
          className: 'btn btn-primary btn-xs',
          attrs: { type: 'button', disabled: isBusy },
          on: { click: () => void this.handleSendToWorker(run, w) },
        },
        svgIcon('send', 12)
      )
    );

    const mainContentBox = isTerminalMode
      ? el('div', { className: 'fleet-pane-stream' }, this.renderWorkerTerminalView(run, w))
      : streamBox;

    const workerBrand = getAgentBrand(w.engineMode, this.discoveredAgents);
    const failoverTrail = Array.isArray(w.failoverTrail) ? w.failoverTrail : [];
    const equippedSkills = Array.isArray(w.equippedSkills) ? w.equippedSkills : [];
    const upstreamWorkers = (w.dependsOn || [])
      .map((id) => run.workers.find((x) => x.id === id))
      .filter((x): x is FleetWorker => Boolean(x));
    const downstreamWorkers = run.workers.filter(
      (x) => !x.isCoordinator && Array.isArray(x.dependsOn) && x.dependsOn.includes(w.id)
    );
    const touchedArtifacts = Array.isArray(w.touchedArtifactPaths) ? w.touchedArtifactPaths : [];
    const gateReport = w.qualityGateReport;
    const hasProvenanceMeta =
      failoverTrail.length > 0 ||
      Boolean(w.activeFallbackEngine) ||
      equippedSkills.length > 0 ||
      upstreamWorkers.length > 0 ||
      downstreamWorkers.length > 0 ||
      touchedArtifacts.length > 0 ||
      Boolean(gateReport);

    const openArtifactInDrawer = (relPath: string) => {
      const provenance: InspectorFileProvenance = {
        workerTitle: w.title,
        engineLabel: workerBrand.label,
        failoverTrail: failoverTrail.length > 0 ? failoverTrail : undefined,
        equippedSkills: equippedSkills.length > 0 ? equippedSkills : undefined,
        upstreamTitles: upstreamWorkers.map((u) => u.title),
        downstreamTitles: downstreamWorkers.map((d) => d.title),
        deliverableCount: touchedArtifacts.length,
        qualityGateReport: gateReport,
      };
      window.dispatchEvent(
        new CustomEvent('synapse:open-inspector', {
          detail: { path: relPath, provenance },
        })
      );
    };

    const provenanceStrip = hasProvenanceMeta
      ? el(
          'div',
          { className: 'fleet-pane-provenance' },
          failoverTrail.length > 0
            ? el('span', {
                className: 'fleet-prov-chip is-failover',
                text: `故障转移: ${failoverTrail
                  .map(
                    (f) =>
                      `${getAgentBrand(f.from, this.discoveredAgents).short} -> ${getAgentBrand(f.to, this.discoveredAgents).short}`
                  )
                  .join(' / ')}`,
                title: failoverTrail
                  .map(
                    (f) =>
                      `${getAgentBrand(f.from, this.discoveredAgents).label} -> ${getAgentBrand(f.to, this.discoveredAgents).label} (${f.reason})`
                  )
                  .join('\n'),
              })
            : w.activeFallbackEngine
              ? el('span', {
                  className: 'fleet-prov-chip is-failover',
                  text: `备用引擎: ${workerBrand.label}`,
                })
              : null,
          ...equippedSkills.map((sk) =>
            el('button', {
              className: 'fleet-skill-pill',
              text: sk,
              title: `已装配技能 ${sk}（点击管理该岗位技能）`,
              attrs: { type: 'button' },
              on: { click: () => this.openWorkerSkillsModal(run.id, w.id) },
            })
          ),
          ...upstreamWorkers.map((up) =>
            el('button', {
              className: 'fleet-prov-chip is-link',
              text: `上游: ${up.title}`,
              title: `点击切换到上游岗位「${up.title}」`,
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.focusedWorkerId = up.id;
                  this.renderBody();
                },
              },
            })
          ),
          ...downstreamWorkers.map((dn) =>
            el('button', {
              className: 'fleet-prov-chip is-link',
              text: `下游: ${dn.title}`,
              title: `点击切换到下游岗位「${dn.title}」`,
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.focusedWorkerId = dn.id;
                  this.renderBody();
                },
              },
            })
          ),
          touchedArtifacts.length > 0
            ? el('span', {
                className: 'fleet-prov-chip is-artifact-count',
                text: `${touchedArtifacts.length} 个交付物`,
              })
            : null,
          ...touchedArtifacts.slice(0, 4).map((rel) =>
            el('button', {
              className: 'fleet-prov-chip is-artifact-file',
              text: rel.split('/').pop() || rel,
              title: `点击在右侧抽屉预览：${rel}`,
              attrs: { type: 'button' },
              on: { click: () => openArtifactInDrawer(rel) },
            })
          ),
          gateReport
            ? el('span', {
                className: `fleet-prov-chip ${gateReport.passed ? 'is-gate-pass' : 'is-gate-fail'}`,
                text: gateReport.passed
                  ? '质量门禁通过'
                  : `质量门禁: ${gateReport.issues.length} 项待修`,
                title: gateReport.summary,
              })
            : null
        )
      : null;

    return el(
      'section',
      {
        className: `fleet-pane-card state-${w.status}${isFocused ? ' is-focused' : ''}`,
        on: {
          click: () => {
            if (w.unreadDone && this.workspaceId) {
              w.unreadDone = false;
              void this.api.markFleetWorkerRead(this.workspaceId, run.id, w.id).catch(() => {});
            }
          },
        },
      },
      head,
      el(
        'div',
        { className: 'fleet-pane-subbar' },
        progressEl,
        el(
          'div',
          { className: 'fleet-pane-mode-seg' },
          el('button', {
            className: `fleet-pane-mode-btn${paneMode === 'structured' ? ' is-active' : ''}`,
            text: '结构化',
            title: '按章节分卡高亮阅读（直接看重点与内容）',
            attrs: { type: 'button' },
            on: {
              click: () => {
                if (paneMode === 'structured') return;
                this.workerPaneModes.set(w.id, 'structured');
                this.syncTerminalPolling(run);
                this.renderBody();
              },
            },
          }),
          el('button', {
            className: `fleet-pane-mode-btn${paneMode === 'fulltext' ? ' is-active' : ''}`,
            text: '全文流',
            title: '按时间顺序平铺全部历史对话原文',
            attrs: { type: 'button' },
            on: {
              click: () => {
                if (paneMode === 'fulltext') return;
                this.workerPaneModes.set(w.id, 'fulltext');
                this.syncTerminalPolling(run);
                this.renderBody();
              },
            },
          }),
          el('button', {
            className: `fleet-pane-mode-btn${paneMode === 'terminal' ? ' is-active' : ''}`,
            text: '终端',
            title: '查看 ANSI 彩色 CLI 终端日志并发送交互式 stdin 输入',
            attrs: { type: 'button' },
            on: {
              click: () => {
                if (paneMode === 'terminal') return;
                this.workerPaneModes.set(w.id, 'terminal');
                void this.loadWorkerTerminal(run.id, w.id, false);
                this.syncTerminalPolling(run);
                this.renderBody();
              },
            },
          })
        )
      ),
      provenanceStrip,
      needsYouBanner,
      handoffPanel,
      peerPanel,
      mainContentBox,
      footer
    );
  }

  private renderKanbanBoard(): void {
    const allItems: Array<{ run: FleetRun; worker: FleetWorker }> = [];
    for (const run of this.runs) {
      for (const worker of run.workers) {
        allItems.push({ run, worker });
      }
    }

    const buckets: Array<{
      id: string;
      title: string;
      accent: string;
      items: Array<{ run: FleetRun; worker: FleetWorker }>;
    }> = [
      {
        id: 'needs_you',
        title: '待确认 (Needs You)',
        accent: 'warn',
        items: allItems.filter((x) => x.worker.status === 'needs_you' || x.worker.status === 'failed'),
      },
      {
        id: 'working',
        title: 'Working / Monitoring (协同中)',
        accent: 'accent',
        items: allItems.filter(
          (x) =>
            x.worker.status === 'working' ||
            x.worker.status === 'queued' ||
            x.worker.status === 'monitoring'
        ),
      },
      {
        id: 'done',
        title: 'Done (已完成)',
        accent: 'ok',
        items: allItems.filter((x) => x.worker.status === 'done'),
      },
      {
        id: 'idle',
        title: 'Blocked / Idle (阻塞与待命)',
        accent: 'muted',
        items: allItems.filter(
          (x) =>
            x.worker.status === 'blocked' ||
            x.worker.status === 'aborted' ||
            x.worker.status === 'idle'
        ),
      },
    ];

    const cols = buckets.map((col) =>
      el(
        'div',
        { className: `fleet-kanban-col col-${col.accent}` },
        el(
          'div',
          { className: 'fleet-kanban-col-head' },
          el('strong', { text: col.title }),
          el('span', { className: 'pill pill-subtle', text: String(col.items.length) })
        ),
        col.items.length === 0
          ? el('div', { className: 'fleet-kanban-empty', text: '暂无 Agent' })
          : el(
              'div',
              { className: 'fleet-kanban-list' },
              ...col.items.map(({ run, worker }) => {
                const lastReply = [...worker.messages].reverse().find((m) => m.role === 'assistant');
                const preview =
                  worker.askQuestion ||
                  worker.error ||
                  lastReply?.text.slice(0, 140) ||
                  worker.progress ||
                  worker.objective.slice(0, 120);
                const card = el(
                  'div',
                  {
                    className: `fleet-kanban-card state-${worker.status}`,
                    on: { click: () => this.focusWorker(run.id, worker.id) },
                  },
                  el(
                    'div',
                    { className: 'fleet-kanban-card-head' },
                    renderAgentMoodAvatar({
                      engineMode: worker.engineMode,
                      status: worker.status,
                      mood: resolveAgentMood(worker),
                      unreadDone: Boolean(worker.unreadDone),
                      isCoordinator: worker.isCoordinator,
                      size: 'sm',
                      discovered: this.discoveredAgents,
                    }),
                    el('strong', { text: worker.title }),
                    el('span', {
                      className: 'pill pill-subtle',
                      text: getAgentBrand(worker.engineMode, this.discoveredAgents).label,
                    })
                  ),
                  el('div', { className: 'muted-xs', text: `任务: ${run.title}` }),
                  el('div', { className: 'fleet-kanban-preview', text: preview }),
                  el(
                    'div',
                    { className: 'fleet-kanban-foot' },
                    worker.worktreeBranch
                      ? el('span', { className: 'pill pill-worktree', text: worker.worktreeBranch })
                      : null,
                    worker.proposalIds.length > 0
                      ? el('span', { className: 'pill pill-subtle', text: `${worker.proposalIds.length} Diff` })
                      : null,
                    el('span', { className: 'muted-xs', text: formatRelativeTime(worker.updatedAt) })
                  )
                );
                agentHoverPeek.attach(card, () => ({
                  worker,
                  run,
                  discovered: this.discoveredAgents,
                  hint: '点击在自由画布中定位并操控此 Agent',
                }));
                return card;
              })
            )
      )
    );

    replaceContent(this.bodyEl, el('div', { className: 'fleet-kanban-grid' }, ...cols));
  }

  private renderNeedsYouInbox(): void {
    const items = this.collectAttentionItems();
    if (items.length === 0) {
      replaceContent(
        this.bodyEl,
        el(
          'div',
          { className: 'fleet-empty-hero' },
          svgIcon('check', 26),
          el('h3', { text: 'Needs You 收件箱已清零' }),
          el('p', {
            className: 'muted-xs',
            text: '当前没有待你确认的提问、权限审批或异常告警。',
          })
        )
      );
      return;
    }

    const cards = items.map((item) => {
      const key = item.mail?.id || item.worker?.id || item.run.id;
      const question = item.worker?.askQuestion || item.mail?.body || item.worker?.error || '需要处理';
      const options = item.worker?.askOptions || item.mail?.options || [];

      const replyInput = el('input', {
        className: 'text-input',
        attrs: { type: 'text', placeholder: '输入你的确认结论或补充说明，按 Enter 继续执行...' },
      });
      replyInput.value = this.inboxDrafts.get(key) || '';
      replyInput.addEventListener('input', () => {
        this.inboxDrafts.set(key, replyInput.value);
      });

      const submitAnswer = async (ans: string) => {
        if (!this.workspaceId || !ans.trim()) return;
        this.inboxDrafts.delete(key);
        if (item.mail) {
          await this.api.replyFleetMailbox(this.workspaceId, item.run.id, item.mail.id, { answer: ans });
        } else if (item.worker) {
          await this.api.sendFleetWorkerMessage(this.workspaceId, item.run.id, item.worker.id, {
            message: ans,
          });
        }
        await this.refresh();
      };

      replyInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.isComposing) {
          ev.preventDefault();
          void submitAnswer(replyInput.value);
        }
      });

      const vaultReqId = item.worker?.askVaultRequestId;
      const submitVaultDecision = async (decision: 'allow' | 'deny') => {
        if (!vaultReqId) return;
        try {
          const res = await this.api.approveVaultAutofill(vaultReqId, decision);
          if (decision === 'allow' && res.ok) {
            this.store.pushToast(
              'success',
              '已放行并完成盲填',
              `已安全注入 ${(res.injected || ['password']).join(' + ')}，Agent 将自动继续。`
            );
          } else if (decision === 'deny') {
            this.store.pushToast('info', '已拒绝本次盲填请求', 'Agent 已收到拒绝通知。');
          } else {
            this.store.pushToast('warn', '放行未完成', res.error || '请检查当前页面状态');
          }
        } catch (err) {
          this.store.pushToast('error', '审批提交失败', err instanceof Error ? err.message : String(err));
        } finally {
          await this.refresh();
        }
      };

      return el(
        'div',
        { className: `fleet-inbox-card is-${item.kind}` },
        el(
          'div',
          { className: 'fleet-inbox-head' },
          el(
            'div',
            { className: 'inline-row' },
            renderAgentStateDot(item.kind === 'failed' ? 'failed' : 'needs_you'),
            el('strong', { text: item.worker ? item.worker.title : item.mail?.fromLabel || 'Agent' }),
            el('span', { className: 'pill pill-subtle', text: item.run.title })
          ),
          item.worker
            ? el('button', {
                className: 'btn btn-ghost btn-xs',
                text: '打开 Agent 窗格',
                attrs: { type: 'button' },
                on: { click: () => this.focusWorker(item.run.id, item.worker!.id) },
              })
            : null
        ),
        el('div', { className: 'fleet-inbox-body', text: question }),
        vaultReqId
          ? el(
              'div',
              { className: 'fleet-ny-options' },
              el('button', {
                className: 'btn btn-primary btn-xs',
                text: '本次放行盲填',
                attrs: { type: 'button' },
                on: { click: () => void submitVaultDecision('allow') },
              }),
              el('button', {
                className: 'btn btn-secondary btn-xs',
                text: '拒绝本次请求',
                attrs: { type: 'button' },
                on: { click: () => void submitVaultDecision('deny') },
              }),
              el('button', {
                className: 'btn btn-ghost btn-xs',
                text: '打开密码保险箱',
                attrs: { type: 'button' },
                on: { click: () => this.store.setActiveTab('vault') },
              })
            )
          : options.length > 0
            ? el(
                'div',
                { className: 'fleet-ny-options' },
                ...options.map((opt) =>
                  el('button', {
                    className: 'btn btn-primary btn-xs',
                    text: opt,
                    attrs: { type: 'button' },
                    on: { click: () => void submitAnswer(opt) },
                  })
                )
              )
            : null,
        item.kind === 'failed' && item.worker
          ? el('div', { className: 'fleet-inbox-reply-row' },
              el('button', {
                className: 'btn btn-secondary btn-sm',
                text: '立即重试此 Agent',
                attrs: { type: 'button' },
                on: {
                  click: async () => {
                    if (!this.workspaceId || !item.worker) return;
                    await this.api.retryFleetWorker(this.workspaceId, item.run.id, item.worker.id);
                    await this.refresh();
                  },
                },
              })
            )
          : el(
              'div',
              { className: 'fleet-inbox-reply-row' },
              replyInput,
              el('button', {
                className: 'btn btn-primary btn-sm',
                text: '回复并唤醒',
                attrs: { type: 'button' },
                on: { click: () => void submitAnswer(replyInput.value) },
              })
            )
      );
    });

    replaceContent(this.bodyEl, el('div', { className: 'fleet-inbox-list' }, ...cards));
  }

  private renderMailboxView(run: FleetRun): void {
    const dynamicEngineTargets = Array.from(
      new Set([
        ...run.workers.map((w) => `@${w.engineMode}` as FleetBroadcastTarget),
        ...this.discoveredAgents
          .filter((a) => a.runnable)
          .map((a) => `@${a.id}` as FleetBroadcastTarget),
      ])
    );
    const targetOptions: FleetBroadcastTarget[] = [
      '@all',
      '@idle',
      '@done',
      '@working',
      ...dynamicEngineTargets,
    ];

    const targetSel = el(
      'select',
      {
        className: 'select-input input-xs',
        on: {
          change: (ev) => {
            this.broadcastTarget = (ev.target as HTMLSelectElement).value as FleetBroadcastTarget;
          },
        },
      },
      ...targetOptions.map((t) =>
        el('option', {
          text: t,
          attrs: { value: t, selected: t === this.broadcastTarget },
        })
      )
    );

    const broadcastInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        placeholder: '输入群发广播指令（如：@all 暂停修改，优先统一接口字段名）...',
      },
    });
    broadcastInput.value = this.broadcastText;
    broadcastInput.addEventListener('input', () => {
      this.broadcastText = broadcastInput.value;
    });
    broadcastInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        void this.handleBroadcast(run);
      }
    });

    const broadcastBar = el(
      'div',
      { className: 'fleet-broadcast-bar' },
      el('strong', { className: 'muted-xs', text: '群发广播:' }),
      targetSel,
      broadcastInput,
      el('button', {
        className: `glass-chip${this.broadcastInterrupt ? ' is-active' : ''}`,
        text: '中断',
        attrs: { type: 'button' },
        on: {
          click: () => {
            this.broadcastInterrupt = !this.broadcastInterrupt;
            this.renderBody();
          },
        },
      }),
      el(
        'button',
        {
          className: 'btn btn-primary btn-sm',
          attrs: { type: 'button' },
          on: { click: () => void this.handleBroadcast(run) },
        },
        svgIcon('send', 12),
        el('span', { text: '群发' })
      )
    );

    const rows = [...run.mailbox]
      .reverse()
      .map((m) =>
        el(
          'div',
          { className: `fleet-mail-row kind-${m.kind}` },
          el(
            'div',
            { className: 'fleet-mail-head' },
            el('span', { className: 'pill pill-subtle', text: m.kind }),
            el('strong', { text: `${m.fromLabel} -> ${m.toLabel}` }),
            el('span', { className: 'fleet-mail-subj', text: m.subject }),
            el('span', { className: 'muted-xs', text: formatRelativeTime(m.timestamp) })
          ),
          el('div', { className: 'fleet-mail-body', text: m.body }),
          m.resolved && m.resolution
            ? el('div', { className: 'fleet-mail-resolved', text: `已拍板: ${m.resolution}` })
            : null
        )
      );

    replaceContent(
      this.bodyEl,
      broadcastBar,
      rows.length > 0
        ? el('div', { className: 'fleet-mail-list' }, ...rows)
        : el('div', { className: 'empty-hint', text: '暂无协同通信消息。' })
    );
  }
}
