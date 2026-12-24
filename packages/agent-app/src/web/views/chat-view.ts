import type {
  ChatFleetLaunchMeta,
  ChatImageAttachment,
  ChatMessage,
  ChatRunMode,
  DaemonWsEvent,
  DiscoveredAgentInfo,
  EngineMode,
  GoalCheckCriterion,
  GoalIterationRecord,
  GoalRunState,
  PlanApprovalAction,
  PlanProposal,
  RunStatusValue,
  SwarmEngineMode,
  SwarmRunState,
  SwarmStrategy,
  SwarmWorkerUpdate,
  SynapseBotProfile,
  VaultArchivedSession,
  WritebackMode,
} from '@synapse/shared-protocol';
import type {
  AgentApiClient,
  DiscoveredSkillItem,
  UploadedImageResult,
  WorkspaceFileEntry,
} from '../api-client';
import { AmbientOceanController } from '../ambient-ocean';
import { copyToClipboard, el, formatBytes, formatRelativeTime, replaceContent } from '../dom';
import { getLocale, t } from '../i18n';
import { svgIcon, type IconName } from '../icons';
import { openLightbox } from '../lightbox';
import { renderMarkdown } from '../markdown';
import {
  isNativeMacApp,
  nativeCancelVoiceRecording,
  nativeCopyText,
  nativeListSkills,
  nativeNotify,
  nativeOpenMicPrivacySettings,
  nativeSaveSkill,
  nativeSnapshotVoiceRecording,
  nativeStartVoiceRecording,
  nativeStopVoiceRecording,
  nativeTranscribeWavLocal,
  type NativeSkillItem,
} from '../native-bridge';
import {
  SLASH_CATEGORY_TABS,
  buildAllSlashCommands,
  filterSlashCommands,
  parseSlashCommandInput,
  type SlashCategory,
  type SlashCommandEntry,
} from '../slash-commands';
import type { AppStore } from '../state';
import { VoiceOpticalStage } from '../voice-mic';

interface PendingAttachment {
  attachment: ChatImageAttachment;
  previewUrl: string;
}

interface LiveToolEntry {
  tool: string;
  summary: string;
  targetPath?: string | null;
  time: string;
}

interface ActiveRunTracker {
  runId: string;
  sessionId: string;
  mode: ChatRunMode;
  engineLabel?: string;
  status: RunStatusValue;
  detail: string;
  thinking: string;
  replyText: string;
  tools: LiveToolEntry[];
  startedAtMs: number;
  planProposal?: PlanProposal;
  swarmState?: SwarmRunState;
  goalState?: GoalRunState;
}

interface LocalSlashAction {
  label: string;
  icon: IconName;
  variant?: 'primary' | 'secondary' | 'ghost';
  run: () => void | Promise<void>;
}

interface SlashArgCandidate {
  cmd: string;
  argValue: string;
  label: string;
  desc: string;
  badge?: string;
  icon: IconName;
  catClass?: string;
}

const MODE_META: Array<{ id: ChatRunMode; label: string; desc: string }> = [
  { id: 'direct', label: 'Direct', desc: '直接对话执行' },
  { id: 'plan', label: 'Plan', desc: '先规划后审批' },
  { id: 'swarm', label: 'Swarm', desc: '多 Worker 并行协同' },
  { id: 'goal', label: 'Goal', desc: '按目标自动多轮推进' },
];

const ENGINE_OPTIONS: Array<{ id: EngineMode; label: string }> = [
  { id: 'agy', label: 'agy CLI' },
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex CLI' },
  { id: 'api', label: 'OpenAI API' },
];

function formatVoiceTimer(totalSec: number): string {
  const sec = Math.max(0, Math.floor(totalSec));
  const mm = String(Math.floor(sec / 60)).padStart(2, '0');
  const ss = String(sec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Downsample Float32 PCM frames to 16kHz 16-bit mono Linear PCM WAV for browser fallback.
 */
function encodeFloat32ToPcm16Wav(
  chunks: Float32Array[],
  sourceSampleRate: number,
  targetSampleRate = 16000
): Uint8Array {
  let totalLen = 0;
  for (const c of chunks) totalLen += c.length;
  const merged = new Float32Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }

  let samples = merged;
  if (sourceSampleRate > targetSampleRate && totalLen > 0) {
    const ratio = sourceSampleRate / targetSampleRate;
    const outLen = Math.max(1, Math.round(totalLen / ratio));
    const downsampled = new Float32Array(outLen);
    for (let i = 0; i < outLen; i += 1) {
      const start = Math.floor(i * ratio);
      const end = Math.min(totalLen, Math.floor((i + 1) * ratio));
      let sum = 0;
      let count = 0;
      for (let j = start; j < end; j += 1) {
        sum += merged[j];
        count += 1;
      }
      downsampled[i] = count > 0 ? sum / count : merged[Math.min(start, totalLen - 1)];
    }
    samples = downsampled;
  }

  const dataByteLen = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataByteLen);
  const view = new DataView(buffer);
  const writeAscii = (pos: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(pos + i, text.charCodeAt(i));
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataByteLen, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetSampleRate, true);
  view.setUint32(28, targetSampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataByteLen, true);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return new Uint8Array(buffer);
}

export class ChatView {
  readonly root: HTMLElement;
  private readonly api: AgentApiClient;
  private readonly store: AppStore;

  private workspaceId = '';
  private sessions: VaultArchivedSession[] = [];
  private sessionLoadError = '';
  private activeSessionId = '';
  private activeSession: VaultArchivedSession | null = null;
  private bots: SynapseBotProfile[] = [];
  private selectedBotId = 'default';
  private selectedEngine: EngineMode | '' = '';
  private selectedAgentId = (() => {
    try {
      return window.localStorage.getItem('synapse:chat-agent-id') || '';
    } catch {
      return '';
    }
  })();
  private selectedModel = (() => {
    try {
      return window.localStorage.getItem('synapse:chat-model-id') || '';
    } catch {
      return '';
    }
  })();
  private discoveredAgents: DiscoveredAgentInfo[] = [];
  private workspaceDefaultEngine: EngineMode = 'agy';
  private selectedMode: ChatRunMode = 'direct';
  private writebackMode: WritebackMode = 'active';
  private writeProposalMode = false;
  private autoRagEnabled = true;
  private includeActiveNote = true;
  private botPopoverOpen = false;

  // Goal mode options
  private goalMaxIterations = 5;
  private goalCriteria: GoalCheckCriterion[] = [];

  // Swarm v2 multi-agent options
  private swarmStrategy: SwarmStrategy = 'decompose';
  private swarmEngines: SwarmEngineMode[] = ['agy', 'claude'];
  private swarmBotIds: string[] = [];
  private swarmWorktreeIsolation = false;
  private swarmMaxConcurrency = 4;
  private autoFleetDispatch = (() => {
    try {
      return window.localStorage.getItem('synapse:auto-fleet') !== '0';
    } catch {
      return true;
    }
  })();

  // Composer & attachments
  private pendingAttachments: PendingAttachment[] = [];
  private composerValue = '';
  private queuedPrompts: string[] = [];
  private promptHistory: string[] = [];
  private promptHistoryIdx = -1;
  private promptHistoryDraftBackup = '';
  private sessionFilterQuery = '';
  private renamingSessionId = '';
  private voiceAutoSend = false;
  private availableFiles: WorkspaceFileEntry[] = [];
  private discoveredSkills: Array<DiscoveredSkillItem | NativeSkillItem> = [];
  private sessionDrawerOpen = false;
  private assistMode: 'none' | 'slash' | 'slash-arg' | 'at' = 'none';
  private slashCategory: SlashCategory = 'all';
  private slashMatches: SlashCommandEntry[] = [];
  private slashArgMatches: SlashArgCandidate[] = [];
  private slashArgHeader = '';
  private atMatches: WorkspaceFileEntry[] = [];
  private assistSelectedIdx = 0;
  private lastWelcomeWsName = '';
  private welcomeExpanded = (() => {
    try {
      return localStorage.getItem('veloswarm_chat_welcome_expanded') === '1';
    } catch {
      return false;
    }
  })();
  private readonly localSlashActions = new Map<string, LocalSlashAction[]>();
  private readonly contextMeterEl: HTMLButtonElement;

  // Live run & UI state
  private activeRun: ActiveRunTracker | null = null;
  private readonly settledRunIds = new Set<string>();
  private runTimerHandle: number | null = null;
  private runReconcileTicks = 0;
  private readonly expandedThinkingIds = new Set<string>();
  private readonly planFeedbackMap = new Map<string, string>();
  private isPinnedToBottom = true;
  private loadingSessions = false;

  // Persistent DOM containers
  private readonly sessionSidebarEl: HTMLElement;
  private readonly sidebarListEl: HTMLElement;
  private readonly modeBarEl: HTMLElement;
  private readonly goalConfigEl: HTMLElement;
  private readonly swarmConfigEl: HTMLElement;
  private readonly streamScrollEl: HTMLElement;
  private readonly streamInnerEl: HTMLElement;
  private readonly jumpBottomBtn: HTMLButtonElement;
  private readonly ambientOcean: AmbientOceanController;
  private ambientOceanEnabled = true;
  private readonly assistPopoverEl: HTMLElement;
  private readonly botPopoverEl: HTMLElement;
  private readonly composerDockEl: HTMLElement;
  private readonly voiceBarEl: HTMLElement;
  private readonly queueTrayEl: HTMLElement;
  private readonly contextChipRowEl: HTMLElement;
  private readonly attachmentStripEl: HTMLElement;
  private readonly slashHintBarEl: HTMLElement;
  private readonly slashTriggerBtnEl: HTMLButtonElement;
  private readonly atTriggerBtnEl: HTMLButtonElement;
  private readonly imageBtnEl: HTMLButtonElement;
  private readonly engineSelectEl: HTMLSelectElement;
  private readonly modelSelectEl: HTMLSelectElement;
  private readonly modelWrapEl: HTMLElement;
  private readonly writebackBtnEl: HTMLButtonElement;
  private readonly queueBtnEl: HTMLButtonElement;
  private readonly textareaEl: HTMLTextAreaElement;
  private readonly sendBtnEl: HTMLButtonElement;
  private readonly stopBtnEl: HTMLButtonElement;
  private readonly fileInputEl: HTMLInputElement;
  private readonly optimizePromptBtnEl: HTMLButtonElement;
  private readonly undoOptimizeBtnEl: HTMLButtonElement;
  private readonly micBtnEl: HTMLButtonElement;
  private micTimerTextEl: HTMLElement | null = null;
  private optimizingPrompt = false;
  private promptBeforeOptimize: string | null = null;
  private voiceState: 'idle' | 'recording' | 'transcribing' = 'idle';
  private voiceStartedAtMs = 0;
  private voiceElapsedSec = 0;
  private voiceTimerHandle: number | null = null;
  private voiceLiveLoopHandle: number | null = null;
  private voiceSessionSeq = 0;
  private voiceInsertPrefix = '';
  private voiceInsertSuffix = '';
  private voiceLiveText = '';
  private voiceLiveInFlight = false;
  private voiceLastSnapshotBytes = 0;
  private voicePeakSinceSnapshot = 0;
  private voiceOpticalStage: VoiceOpticalStage | null = null;
  private voiceElapsedEl: HTMLElement | null = null;
  private voiceStatusEl: HTMLElement | null = null;
  private voiceStream: MediaStream | null = null;
  private voiceAudioCtx: AudioContext | null = null;
  private voiceProcessor: ScriptProcessorNode | null = null;
  private voicePcmChunks: Float32Array[] = [];
  private voiceSampleRate = 16000;
  private voiceAnalyser: AnalyserNode | null = null;
  private voiceLevelRaf: number | null = null;
  private voiceCancelRequested = false;

  constructor(api: AgentApiClient, store: AppStore) {
    this.api = api;
    this.store = store;

    this.sidebarListEl = el('div', { className: 'session-list' });
    this.modeBarEl = el('div', { className: 'chat-toolbar' });
    this.contextMeterEl = el(
      'button',
      {
        className: 'context-meter-pill',
        attrs: { type: 'button' },
        title: '当前会话估算上下文占用；点击查看体检或一键 /compact 压缩',
        on: {
          click: () => {
            const count = this.activeSession?.messages?.length || 0;
            const targetCmd = count > 2 ? '/compact' : '/status';
            const entry = this.getAllSlashCommands().find((c) => c.cmd === targetCmd);
            if (entry) void this.executeSlashCommand(entry, '');
          },
        },
      },
      svgIcon('activity', 12),
      el('span', { text: '0 tok' })
    );
    this.goalConfigEl = el('div', { className: 'goal-config-panel hidden' });
    this.swarmConfigEl = el('div', { className: 'swarm-config-panel hidden' });
    this.streamInnerEl = el('div', { className: 'chat-stream-inner' });
    this.streamScrollEl = el('div', { className: 'chat-stream-scroll' }, this.streamInnerEl);

    this.jumpBottomBtn = el(
      'button',
      {
        className: 'jump-bottom-btn hidden',
        attrs: { type: 'button' },
        on: { click: () => this.scrollToBottom(true) },
      },
      svgIcon('arrowDown', 14),
      el('span', { text: '回到底部' })
    );

    this.streamScrollEl.addEventListener('scroll', () => {
      const dist =
        this.streamScrollEl.scrollHeight -
        this.streamScrollEl.scrollTop -
        this.streamScrollEl.clientHeight;
      this.isPinnedToBottom = dist <= 48;
      this.jumpBottomBtn.classList.toggle('hidden', this.isPinnedToBottom);
    });

    this.assistPopoverEl = el('div', { className: 'composer-assist-popover hidden' });
    this.botPopoverEl = el('div', { className: 'composer-bot-popover hidden' });
    // Prevent clicks inside fixed body portals from bubbling to document outside-click closers
    // even when replaceContent() synchronously detaches the clicked tab/row node.
    this.assistPopoverEl.addEventListener('mousedown', (ev) => {
      ev.stopPropagation();
    });
    this.botPopoverEl.addEventListener('mousedown', (ev) => {
      ev.stopPropagation();
    });
    this.voiceBarEl = el('div', { className: 'composer-voice-bar hidden' });
    this.queueTrayEl = el('div', { className: 'composer-queue-tray hidden' });
    this.contextChipRowEl = el('div', { className: 'composer-ctx-row' });
    this.attachmentStripEl = el('div', { className: 'attachment-strip hidden' });
    this.slashHintBarEl = el('div', { className: 'composer-slash-hint hidden' });
    this.store.subscribe(() => {
      const st = this.store.getState();
      if (st.activeTab !== 'chat') {
        if (this.assistMode !== 'none') this.closeAssistPopover();
        if (this.botPopoverOpen) this.closeBotPopover();
      }
      const wsSettings = st.workspaceSettings;
      if (wsSettings) {
        if (typeof wsSettings.autoRagEnabled === 'boolean') {
          this.autoRagEnabled = wsSettings.autoRagEnabled;
        }
        if (wsSettings.writebackMode) {
          this.writebackMode = wsSettings.writebackMode;
          this.writeProposalMode = wsSettings.writebackMode === 'off';
        }
        if (wsSettings.engineMode && wsSettings.engineMode !== 'fbp') {
          this.workspaceDefaultEngine = wsSettings.engineMode;
        }
      }
      this.renderContextChips();
      this.renderComposerBottomControls();
      const wsName = this.store.getActiveWorkspace()?.name || '';
      if (
        wsName !== this.lastWelcomeWsName &&
        (!this.activeSession || this.activeSession.messages.length === 0) &&
        !this.activeRun
      ) {
        this.lastWelcomeWsName = wsName;
        this.renderStream();
      }
    });

    this.fileInputEl = el('input', {
      className: 'hidden',
      attrs: { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', multiple: true },
    });
    this.fileInputEl.addEventListener('change', () => {
      const files = this.fileInputEl.files;
      if (files && files.length > 0) {
        void this.handleImageFiles(Array.from(files));
      }
      this.fileInputEl.value = '';
    });

    this.textareaEl = el('textarea', {
      className: 'composer-textarea',
      attrs: {
        rows: 2,
        placeholder: '输入指令，/ 呼出快捷命令，@ 引用或拖入笔记 (Enter 发送)...',
      },
    });
    this.textareaEl.addEventListener('input', () => {
      this.composerValue = this.textareaEl.value;
      this.promptHistoryIdx = -1;
      this.saveDraftForWorkspace();
      this.autoResizeTextarea();
      this.updateComposerAssist();
      this.updateSlashHintBar();
    });
    this.textareaEl.addEventListener('keydown', (ev: KeyboardEvent) => {
      const matchLen =
        this.assistMode === 'slash'
          ? this.slashMatches.length
          : this.assistMode === 'slash-arg'
          ? this.slashArgMatches.length
          : this.atMatches.length;
      if (this.assistMode !== 'none' && matchLen > 0) {
        if (ev.key === 'ArrowDown') {
          ev.preventDefault();
          this.assistSelectedIdx = (this.assistSelectedIdx + 1) % matchLen;
          this.renderAssistPopover();
          return;
        }
        if (ev.key === 'ArrowUp') {
          ev.preventDefault();
          this.assistSelectedIdx = (this.assistSelectedIdx - 1 + matchLen) % matchLen;
          this.renderAssistPopover();
          return;
        }
        if (ev.key === 'Tab' && !ev.isComposing) {
          ev.preventDefault();
          if (this.assistMode === 'slash') {
            const picked = this.slashMatches[this.assistSelectedIdx];
            if (picked) this.applySlashSelection(picked, true);
          } else if (this.assistMode === 'slash-arg') {
            const picked = this.slashArgMatches[this.assistSelectedIdx];
            if (picked) this.applySlashArgSelection(picked, false);
          } else {
            const picked = this.atMatches[this.assistSelectedIdx];
            if (picked) this.applyAtSelection(picked);
          }
          return;
        }
        if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
          ev.preventDefault();
          if (this.assistMode === 'slash') {
            const picked = this.slashMatches[this.assistSelectedIdx];
            if (picked) this.applySlashSelection(picked, false);
          } else if (this.assistMode === 'slash-arg') {
            const picked = this.slashArgMatches[this.assistSelectedIdx];
            if (picked) this.applySlashArgSelection(picked, true);
          } else {
            const picked = this.atMatches[this.assistSelectedIdx];
            if (picked) this.applyAtSelection(picked);
          }
          return;
        }
        if (ev.key === 'Escape') {
          ev.preventDefault();
          this.closeAssistPopover();
          return;
        }
      }
      if (ev.key === 'Escape' && this.assistMode !== 'none') {
        ev.preventDefault();
        this.closeAssistPopover();
        return;
      }
      if (
        ev.key === 'ArrowUp' &&
        !ev.shiftKey &&
        !ev.metaKey &&
        !ev.ctrlKey &&
        !ev.isComposing &&
        this.assistMode === 'none' &&
        this.promptHistory.length > 0 &&
        (this.textareaEl.value.length === 0 ||
          (this.promptHistoryIdx >= 0 && this.textareaEl.selectionStart === 0))
      ) {
        ev.preventDefault();
        if (this.promptHistoryIdx === -1) {
          this.promptHistoryDraftBackup = this.textareaEl.value;
          this.promptHistoryIdx = this.promptHistory.length - 1;
        } else if (this.promptHistoryIdx > 0) {
          this.promptHistoryIdx -= 1;
        }
        const recalled = this.promptHistory[this.promptHistoryIdx] || '';
        this.textareaEl.value = recalled;
        this.composerValue = recalled;
        this.autoResizeTextarea();
        this.updateSlashHintBar();
        this.textareaEl.setSelectionRange(recalled.length, recalled.length);
        return;
      }
      if (
        ev.key === 'ArrowDown' &&
        !ev.shiftKey &&
        !ev.metaKey &&
        !ev.ctrlKey &&
        !ev.isComposing &&
        this.assistMode === 'none' &&
        this.promptHistoryIdx >= 0 &&
        this.textareaEl.selectionEnd === this.textareaEl.value.length
      ) {
        ev.preventDefault();
        if (this.promptHistoryIdx < this.promptHistory.length - 1) {
          this.promptHistoryIdx += 1;
          const next = this.promptHistory[this.promptHistoryIdx] || '';
          this.textareaEl.value = next;
          this.composerValue = next;
        } else {
          this.promptHistoryIdx = -1;
          this.textareaEl.value = this.promptHistoryDraftBackup;
          this.composerValue = this.promptHistoryDraftBackup;
        }
        this.autoResizeTextarea();
        this.updateSlashHintBar();
        this.textareaEl.setSelectionRange(this.textareaEl.value.length, this.textareaEl.value.length);
        return;
      }
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        void this.handleSend();
      }
    });
    this.textareaEl.addEventListener('paste', (ev: ClipboardEvent) => {
      const items = ev.clipboardData?.items;
      if (!items) return;
      const imageFiles: File[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) imageFiles.push(f);
        }
      }
      if (imageFiles.length > 0) {
        ev.preventDefault();
        void this.handleImageFiles(imageFiles);
      }
    });

    this.sendBtnEl = el(
      'button',
      {
        className: 'btn btn-primary composer-send-btn',
        attrs: { type: 'button' },
        on: { click: () => void this.handleSend() },
      },
      svgIcon('send', 15),
      el('span', { text: '发送' })
    );

    this.stopBtnEl = el(
      'button',
      {
        className: 'btn btn-danger composer-stop-btn hidden',
        attrs: { type: 'button' },
        on: { click: () => void this.handleCancelRun() },
      },
      svgIcon('stop', 14),
      el('span', { text: '中止' })
    );

    this.slashTriggerBtnEl = el(
      'button',
      {
        className: 'composer-ctx-pill is-slash',
        attrs: { type: 'button', 'aria-label': 'Open slash commands' },
        title: '呼出斜杠命令与 App 技能面板（/）',
        on: {
          mousedown: (ev) => {
            ev.preventDefault();
          },
          click: () => {
            this.closeBotPopover();
            if (this.assistMode === 'slash') {
              this.closeAssistPopover();
            } else {
              this.openSlashMenu('', true);
            }
            this.textareaEl.focus();
          },
        },
      },
      svgIcon('slash', 12),
      el('span', { text: '命令' })
    );

    this.atTriggerBtnEl = el(
      'button',
      {
        className: 'composer-ctx-pill',
        attrs: { type: 'button', 'aria-label': 'Mention workspace note' },
        title: '引用并挂载工作区笔记 (@)',
        on: {
          mousedown: (ev) => {
            ev.preventDefault();
          },
          click: () => {
            this.closeBotPopover();
            if (this.assistMode === 'at') {
              this.closeAssistPopover();
            } else {
              this.openAtMenu('');
            }
            this.textareaEl.focus();
          },
        },
      },
      svgIcon('plus', 12),
      el('span', { text: '引用笔记' })
    );

    this.imageBtnEl = el(
      'button',
      {
        className: 'composer-ctx-pill',
        attrs: { type: 'button', 'aria-label': 'Attach image' },
        title: '添加图片附件 (支持 Cmd+V 粘贴截图或直接从 Finder 拖入)',
        on: { click: () => this.fileInputEl.click() },
      },
      svgIcon('image', 12),
      el('span', { text: '图片' })
    );

    this.engineSelectEl = el('select', {
      className: 'composer-engine-select',
      attrs: { 'aria-label': 'Agent Provider Selector' },
      title: '选择本机已接入且真实可调用的 Agent / 模型厂商（与 Agent 舰队同步）',
      on: {
        change: (ev) => {
          const val = (ev.target as HTMLSelectElement).value;
          this.selectedAgentId = val;
          try {
            window.localStorage.setItem('synapse:chat-agent-id', val);
          } catch {
            // ignore storage restrictions
          }
          const matchedAgent = this.discoveredAgents.find((a) => a.id === val);
          const nextModels = this.getModelsForAgent(matchedAgent);
          this.selectedModel = matchedAgent?.defaultModel || nextModels[0] || '';
          try {
            window.localStorage.setItem('synapse:chat-model-id', this.selectedModel);
          } catch {
            // ignore
          }
          const coreEngine: EngineMode =
            val === 'agy' || val === 'claude' || val === 'codex' || val === 'api'
              ? val
              : matchedAgent?.driver === 'api-provider'
                ? 'api'
                : 'agy';
          this.selectedEngine = coreEngine;
          if (val === 'agy' || val === 'claude' || val === 'codex' || val === 'api') {
            this.workspaceDefaultEngine = val;
            if (this.workspaceId) {
              void this.api
                .updateWorkspaceSettings(this.workspaceId, { settings: { engineMode: val } })
                .then((res) => this.store.setWorkspaceSettings(res.settings))
                .catch(() => undefined);
            }
          }
          this.renderComposerBottomControls();
          const label = matchedAgent?.name || ENGINE_OPTIONS.find((item) => item.id === val)?.label || val;
          this.store.pushToast(
            'success',
            '已切换厂商 / Agent',
            this.selectedModel ? `${label} · ${this.selectedModel}` : label
          );
        },
      },
    });

    const engineWrapEl = el(
      'div',
      { className: 'composer-engine-pill' },
      this.engineSelectEl,
      el('span', { className: 'composer-engine-chevron' }, svgIcon('chevronDown', 12))
    );

    this.modelSelectEl = el('select', {
      className: 'composer-engine-select composer-model-select',
      attrs: { 'aria-label': 'Model Selector' },
      title: '切换当前厂商/Agent 下的具体可用模型',
      on: {
        change: (ev) => {
          const modelVal = (ev.target as HTMLSelectElement).value;
          this.selectedModel = modelVal;
          try {
            window.localStorage.setItem('synapse:chat-model-id', modelVal);
          } catch {
            // ignore
          }
          this.store.pushToast('info', '已切换模型', modelVal);
        },
      },
    });

    this.modelWrapEl = el(
      'div',
      { className: 'composer-engine-pill composer-model-pill hidden' },
      this.modelSelectEl,
      el('span', { className: 'composer-engine-chevron' }, svgIcon('chevronDown', 12))
    );

    this.writebackBtnEl = el('button', {
      className: 'composer-writeback-pill',
      attrs: { type: 'button' },
      on: { click: () => void this.cycleWritebackMode() },
    });

    this.optimizePromptBtnEl = el(
      'button',
      {
        className: 'composer-action-pill is-optimize',
        attrs: { type: 'button', 'aria-label': 'Optimize prompt with AI' },
        title: 'AI 提示词润色：点击将当前输入优化为结构更清晰、更专业的提示词',
        on: { click: () => void this.handleOptimizePrompt() },
      },
      svgIcon('spark', 14),
      el('span', { text: '优化' })
    );

    this.undoOptimizeBtnEl = el(
      'button',
      {
        className: 'composer-action-pill is-undo-optimize hidden',
        attrs: { type: 'button', 'aria-label': 'Revert prompt optimization' },
        title: '撤回优化，恢复刚才的原始提示词',
        on: { click: () => this.revertPromptOptimization() },
      },
      svgIcon('rollback', 13),
      el('span', { text: '撤回' })
    );

    this.micBtnEl = el(
      'button',
      {
        className: 'composer-action-pill is-voice',
        attrs: { type: 'button', 'aria-label': 'Voice dictation' },
        title: '原生 macOS 语音听写（支持边说边写入，本地 Whisper / API 转写）',
        on: { click: () => void this.toggleVoiceInput() },
      },
      svgIcon('mic', 14),
      el('span', { text: '语音' })
    );

    this.queueBtnEl = el(
      'button',
      {
        className: 'composer-action-pill is-queue',
        attrs: { type: 'button', 'aria-label': 'Queue follow-up prompt' },
        title: '将当前输入加入追问队列（任务执行中可连续排队多条指令）',
        on: { click: () => void this.handleQueueClick() },
      },
      svgIcon('listPlus', 14),
      el('span', { text: '排队' })
    );

    this.composerDockEl = el(
      'div',
      { className: 'composer-dock' },
      this.contextChipRowEl,
      this.voiceBarEl,
      this.queueTrayEl,
      this.attachmentStripEl,
      this.slashHintBarEl,
      el('div', { className: 'composer-editor-wrap' }, this.textareaEl),
      el(
        'div',
        { className: 'composer-bottom-bar' },
        el(
          'div',
          { className: 'composer-left-bar' },
          engineWrapEl,
          this.modelWrapEl,
          this.writebackBtnEl,
          this.fileInputEl
        ),
        el(
          'div',
          { className: 'composer-right-bar' },
          this.undoOptimizeBtnEl,
          this.optimizePromptBtnEl,
          this.micBtnEl,
          this.queueBtnEl,
          el('div', { className: 'composer-actions' }, this.stopBtnEl, this.sendBtnEl)
        )
      )
    );
    const composerDock = this.composerDockEl;

    document.addEventListener('mousedown', (ev) => {
      const target = ev.target as Node | null;
      const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
      const insideComposer =
        (target && composerDock.contains(target)) ||
        (target && this.assistPopoverEl.contains(target)) ||
        (target && this.botPopoverEl.contains(target)) ||
        path.includes(composerDock) ||
        path.includes(this.assistPopoverEl) ||
        path.includes(this.botPopoverEl);
      if (!insideComposer) {
        if (this.assistMode !== 'none') this.closeAssistPopover();
        if (this.botPopoverOpen) this.closeBotPopover();
      }
    });

    window.addEventListener('resize', () => {
      if (this.assistMode !== 'none') this.positionAssistPopoverPortal();
      if (this.botPopoverOpen) this.positionBotPopoverPortal();
    });

    window.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        if (this.voiceState === 'recording') {
          ev.preventDefault();
          this.cancelVoiceInput();
        } else if (this.botPopoverOpen) {
          ev.preventDefault();
          this.closeBotPopover();
        }
      }
    });

    window.addEventListener('synapse:voice-level', (ev: Event) => {
      const detail = (ev as CustomEvent<{ level?: number; elapsedMs?: number }>).detail;
      if (this.voiceState !== 'recording') return;
      const lvl = typeof detail?.level === 'number' ? detail.level : 0.1;
      // Waveform only — elapsed seconds come exclusively from our single monotonic JS timer
      // so native AVAudioRecorder startup offset never causes the clock to jump backwards!
      this.updateVoiceLevelUI(lvl);
    });

    const sidebarHeader = el(
      'div',
      { className: 'session-sidebar-header' },
      el('span', { className: 'sidebar-title', text: '当前库会话' }),
      el(
        'div',
        { className: 'inline-row' },
        el(
          'button',
          {
            className: 'btn btn-secondary btn-sm',
            attrs: { type: 'button' },
            on: { click: () => void this.handleNewSession() },
          },
          svgIcon('plus', 13),
          el('span', { text: '新建' })
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-icon-xs',
            title: '收起会话栏',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.sessionDrawerOpen = false;
                this.sessionSidebarEl.classList.add('is-collapsed');
                this.renderToolbar();
              },
            },
          },
          svgIcon('close', 13)
        )
      )
    );

    const sessionSearchInput = el('input', {
      className: 'session-search-input',
      attrs: { type: 'text', placeholder: '搜索历史会话...' },
      on: {
        input: (ev) => {
          this.sessionFilterQuery = (ev.target as HTMLInputElement).value.trim().toLowerCase();
          this.renderSidebar();
        },
      },
    });

    this.sessionSidebarEl = el(
      'aside',
      { className: 'session-sidebar is-collapsed' },
      sidebarHeader,
      el('div', { className: 'session-search-wrap' }, svgIcon('search', 12), sessionSearchInput),
      this.sidebarListEl
    );

    try {
      this.ambientOceanEnabled = window.localStorage.getItem('synapse:ambient-ocean') !== '0';
    } catch {
      this.ambientOceanEnabled = true;
    }

    const streamWrap = el('div', { className: 'chat-stream-wrap' }, this.streamScrollEl, this.jumpBottomBtn);
    this.ambientOcean = new AmbientOceanController(streamWrap, this.ambientOceanEnabled);

    const stage = el(
      'section',
      { className: 'chat-stage' },
      this.modeBarEl,
      this.goalConfigEl,
      this.swarmConfigEl,
      streamWrap,
      composerDock
    );

    this.root = el('div', { className: 'chat-layout' }, this.sessionSidebarEl, stage);
    this.loadPersistedPromptHistory();
    this.loadVoiceAutoSendPref();
    this.renderToolbar();
    this.renderGoalConfig();
    this.renderSwarmConfig();
    this.renderContextChips();
    this.renderComposerBottomControls();
    this.updateMicButton();
    this.updateQueueButton();
    this.renderStream();
    if (isNativeMacApp()) {
      void this.loadSkills();
    }
  }

  async setWorkspace(workspaceId: string): Promise<void> {
    if (this.workspaceId === workspaceId && this.sessions.length > 0) return;
    this.workspaceId = workspaceId;
    this.sessions = [];
    this.activeSessionId = '';
    this.activeSession = null;
    this.activeRun = null;
    this.stopRunWatchdog();
    this.localSlashActions.clear();
    this.bots = [];
    this.renamingSessionId = '';
    this.closeBotPopover();
    this.restoreDraftForWorkspace(workspaceId);
    this.renderSidebar();
    this.renderToolbar();
    this.renderContextChips();
    this.renderComposerBottomControls();
    this.renderStream();

    if (!workspaceId) return;
    await Promise.all([
      this.loadSessions(),
      this.loadBots(),
      this.loadSkills(),
      this.loadWorkspaceSettings(),
      this.loadDiscoveredAgents(),
    ]);
  }

  async refresh(): Promise<void> {
    if (!this.workspaceId) return;
    await Promise.all([
      this.loadSessions(),
      this.loadBots(),
      this.loadSkills(),
      this.loadWorkspaceSettings(),
      this.loadDiscoveredAgents(),
    ]);
  }

  private async loadDiscoveredAgents(): Promise<void> {
    try {
      const res = await this.api.listDiscoveredAgents(this.workspaceId || undefined, false);
      this.discoveredAgents = (res.agents || []).filter((a) => a.runnable);
      this.renderComposerBottomControls();
    } catch {
      // Keep fallback options silently
    }
  }

  private getModelsForAgent(agent?: DiscoveredAgentInfo): string[] {
    if (!agent) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    const pushModel = (m?: string) => {
      const clean = String(m || '').trim();
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      out.push(clean);
    };
    pushModel(agent.defaultModel);
    for (const item of agent.availableModels || []) {
      if (typeof item === 'string') pushModel(item);
      else if (item && typeof item === 'object') {
        const rec = item as { id?: string; name?: string };
        pushModel(rec.id || rec.name);
      }
    }
    return out;
  }

  handleWsEvent(ev: DaemonWsEvent): void {
    if (ev.workspaceId && this.workspaceId && ev.workspaceId !== this.workspaceId) {
      return;
    }

    switch (ev.type) {
      case 'run.status': {
        const run = this.ensureActiveRun(ev.runId, ev.sessionId);
        run.status = ev.status;
        run.detail = ev.detail || '';
        this.updateRunButtons();
        this.renderStream();
        break;
      }
      case 'run.thinking': {
        const run = this.ensureActiveRun(ev.runId, ev.sessionId);
        run.thinking = ev.thinking;
        this.renderStream();
        break;
      }
      case 'run.tool_call': {
        const run = this.ensureActiveRun(ev.runId, ev.sessionId);
        run.tools = [
          ...run.tools.slice(-14),
          {
            tool: ev.tool,
            summary: ev.summary,
            targetPath: ev.targetPath,
            time: formatRelativeTime(ev.timestamp),
          },
        ];
        this.renderStream();
        break;
      }
      case 'run.delta': {
        const run = this.ensureActiveRun(ev.runId, ev.sessionId);
        run.replyText = ev.accumulated || `${run.replyText}${ev.delta}`;
        this.renderStream();
        break;
      }
      case 'plan.ready': {
        const run = this.ensureActiveRun(ev.runId, ev.sessionId);
        run.status = 'waiting_plan_approval';
        run.planProposal = ev.proposal;
        this.updateRunButtons();
        this.renderStream();
        break;
      }
      case 'swarm.worker_update': {
        const run = this.ensureActiveRun(ev.runId, ev.sessionId);
        run.mode = 'swarm';
        if (!run.swarmState) {
          run.swarmState = {
            runId: ev.runId,
            workspaceId: ev.workspaceId || this.workspaceId,
            maxConcurrency: this.swarmMaxConcurrency,
            strategy: this.swarmStrategy,
            worktreeIsolated: this.swarmWorktreeIsolation,
            workers: [],
            status: 'running',
          };
        }
        const existingIdx = run.swarmState.workers.findIndex(
          (w) => w.workerId === ev.update.workerId
        );
        if (existingIdx >= 0) {
          run.swarmState.workers[existingIdx] = ev.update;
        } else {
          run.swarmState.workers.push(ev.update);
        }
        this.renderStream();
        break;
      }
      case 'goal.iteration': {
        const run = this.ensureActiveRun(ev.runId, ev.sessionId);
        run.mode = 'goal';
        if (!run.goalState) {
          run.goalState = {
            runId: ev.runId,
            workspaceId: ev.workspaceId || this.workspaceId,
            goal: ev.record.planSummary,
            maxIterations: ev.record.maxIterations,
            currentIteration: ev.record.iteration,
            converged: ev.record.converged,
            iterations: [],
          };
        }
        const idx = run.goalState.iterations.findIndex(
          (item) => item.iteration === ev.record.iteration
        );
        if (idx >= 0) {
          run.goalState.iterations[idx] = ev.record;
        } else {
          run.goalState.iterations.push(ev.record);
        }
        run.goalState.currentIteration = ev.record.iteration;
        run.goalState.maxIterations = ev.record.maxIterations;
        run.goalState.converged = ev.record.converged;
        this.renderStream();
        break;
      }
      case 'run.completed': {
        this.settledRunIds.add(ev.runId);
        const finalMsg: ChatMessage = {
          ...ev.message,
          thinking: ev.message.thinking || this.activeRun?.thinking,
          planProposal: ev.message.planProposal || this.activeRun?.planProposal,
          swarmState: ev.message.swarmState || this.activeRun?.swarmState,
          goalState: ev.message.goalState || this.activeRun?.goalState,
          durationMs: ev.durationMs ?? ev.message.durationMs,
        };
        if (this.activeSession && this.activeSession.localId === ev.sessionId) {
          this.activeSession.messages = [...this.activeSession.messages, finalMsg];
        }
        if (this.activeRun?.runId === ev.runId) {
          this.activeRun = null;
          this.stopRunWatchdog();
        }
        this.updateRunButtons();
        this.renderStream();
        void this.loadSessions(true);
        this.playCompletionChime(false);
        nativeNotify('VeloSwarm', (finalMsg.text || '任务已完成').slice(0, 72));
        this.drainNextQueuedPrompt();
        break;
      }
      case 'run.error': {
        this.settledRunIds.add(ev.runId);
        if (this.activeSession && this.activeSession.localId === ev.sessionId) {
          this.activeSession.messages = [
            ...this.activeSession.messages,
            {
              id: `err_${Date.now()}`,
              role: 'assistant',
              text: ev.error,
              mode: this.activeRun?.mode || this.selectedMode,
              engineTag: this.activeRun?.engineLabel || this.resolveCurrentEngineDisplayTag(),
              isError: true,
              time: new Date().toISOString(),
            },
          ];
        }
        if (this.activeRun?.runId === ev.runId) {
          this.activeRun = null;
          this.stopRunWatchdog();
        }
        this.updateRunButtons();
        this.renderStream();
        this.store.pushToast('error', '运行失败', ev.error);
        break;
      }
      case 'run.aborted': {
        this.settledRunIds.add(ev.runId);
        if (this.activeSession && this.activeSession.localId === ev.sessionId) {
          this.activeSession.messages = [
            ...this.activeSession.messages,
            {
              id: `abort_${Date.now()}`,
              role: 'assistant',
              text: ev.partialReply || '已中止当前任务。',
              thinking: ev.partialThinking || this.activeRun?.thinking,
              mode: this.activeRun?.mode || this.selectedMode,
              engineTag: this.activeRun?.engineLabel || this.resolveCurrentEngineDisplayTag(),
              time: new Date().toISOString(),
            },
          ];
        }
        if (this.activeRun?.runId === ev.runId) {
          this.activeRun = null;
          this.stopRunWatchdog();
        }
        this.updateRunButtons();
        this.renderStream();
        break;
      }
      default:
        break;
    }
  }

  private resolveCurrentEngineDisplayTag(): string {
    const matchedAgent = this.selectedAgentId
      ? this.discoveredAgents.find((a) => a.id === this.selectedAgentId)
      : undefined;
    const agentLabel =
      matchedAgent?.name ||
      this.selectedAgentId ||
      this.selectedEngine ||
      this.store.getState().workspaceSettings?.engineMode ||
      'agy';
    const modelLabel = (this.selectedModel || matchedAgent?.defaultModel || '').trim();
    if (agentLabel && modelLabel) {
      if (agentLabel.toLowerCase() === modelLabel.toLowerCase()) return agentLabel;
      if (modelLabel.toLowerCase().includes(agentLabel.toLowerCase())) return modelLabel;
      return `${agentLabel} · ${modelLabel}`;
    }
    return agentLabel;
  }

  private ensureActiveRun(runId: string, sessionId: string): ActiveRunTracker {
    if (this.activeRun && this.activeRun.runId === runId) {
      return this.activeRun;
    }
    this.activeRun = {
      runId,
      sessionId,
      mode: this.selectedMode,
      engineLabel: this.resolveCurrentEngineDisplayTag(),
      status: 'running',
      detail: '',
      thinking: '',
      replyText: '',
      tools: [],
      startedAtMs: Date.now(),
    };
    this.startRunWatchdog();
    this.updateRunButtons();
    return this.activeRun;
  }

  private startRunWatchdog(): void {
    this.stopRunWatchdog();
    this.runReconcileTicks = 0;
    this.runTimerHandle = window.setInterval(() => {
      if (!this.activeRun) {
        this.stopRunWatchdog();
        return;
      }
      const elapsedSec = ((Date.now() - this.activeRun.startedAtMs) / 1000).toFixed(1);
      const timerNode = this.streamInnerEl.querySelector('.live-elapsed-sec');
      if (timerNode) {
        timerNode.textContent = `${elapsedSec}s`;
      }
      const slowTip = this.streamInnerEl.querySelector('.live-slow-hint');
      if (slowTip && Date.now() - this.activeRun.startedAtMs >= 8000) {
        slowTip.classList.remove('hidden');
      }
      this.runReconcileTicks += 1;
      // Every ~3.5s, reconcile with daemon in case a WebSocket completion frame was dropped
      if (this.runReconcileTicks % 14 === 0 && this.workspaceId && this.activeRun) {
        const trackingRunId = this.activeRun.runId;
        const trackingSid = this.activeRun.sessionId;
        void this.reconcileActiveRun(trackingRunId, trackingSid);
      }
    }, 250);
  }

  private stopRunWatchdog(): void {
    if (this.runTimerHandle !== null) {
      window.clearInterval(this.runTimerHandle);
      this.runTimerHandle = null;
    }
  }

  private async reconcileActiveRun(runId: string, sessionId: string): Promise<void> {
    if (!this.workspaceId || !this.activeRun || this.activeRun.runId !== runId) return;
    try {
      const st = await this.api.getRunStatus(this.workspaceId, runId);
      if (st.active || !this.activeRun || this.activeRun.runId !== runId) return;
      // Daemon already finished this run; pull persisted session cleanly
      this.settledRunIds.add(runId);
      this.activeRun = null;
      this.stopRunWatchdog();
      this.updateRunButtons();
      const detail = await this.api.getSession(this.workspaceId, sessionId);
      if (detail.session) {
        this.activeSessionId = detail.session.localId;
        this.activeSession = detail.session;
      }
      await this.loadSessions(true);
      this.renderStream();
      this.scrollToBottom(true);
    } catch {
      // Transient poll failure; WS remains primary channel
    }
  }

  triggerVoiceToggle(): void {
    void this.toggleVoiceInput();
  }

  getSessions(): VaultArchivedSession[] {
    return this.sessions;
  }

  getPaletteSlashItems(): Array<{ cmd: string; name: string; description: string }> {
    return this.getAllSlashCommands().map((c) => ({
      cmd: c.cmd,
      name: c.title,
      description: c.desc,
    }));
  }

  private saveDraftForWorkspace(): void {
    if (!this.workspaceId) return;
    try {
      const key = `synapse_composer_draft_${this.workspaceId}`;
      const val = this.textareaEl.value;
      if (val) localStorage.setItem(key, val);
      else localStorage.removeItem(key);
    } catch {
      // ignore storage quota errors
    }
  }

  private restoreDraftForWorkspace(workspaceId: string): void {
    if (!workspaceId) return;
    try {
      const saved = localStorage.getItem(`synapse_composer_draft_${workspaceId}`) || '';
      this.textareaEl.value = saved;
      this.composerValue = saved;
      this.autoResizeTextarea();
      this.updateSlashHintBar();
    } catch {
      // ignore
    }
  }

  private loadPersistedPromptHistory(): void {
    try {
      const raw = localStorage.getItem('synapse_prompt_history_v1');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          this.promptHistory = parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(-50);
        }
      }
    } catch {
      this.promptHistory = [];
    }
  }

  private pushPromptHistory(prompt: string): void {
    const clean = prompt.trim();
    if (!clean) return;
    if (this.promptHistory[this.promptHistory.length - 1] !== clean) {
      this.promptHistory = [...this.promptHistory.slice(-49), clean];
      try {
        localStorage.setItem('synapse_prompt_history_v1', JSON.stringify(this.promptHistory));
      } catch {
        // ignore
      }
    }
    this.promptHistoryIdx = -1;
    this.promptHistoryDraftBackup = '';
  }

  private loadVoiceAutoSendPref(): void {
    try {
      this.voiceAutoSend = localStorage.getItem('synapse_voice_autosend_v1') === '1';
    } catch {
      this.voiceAutoSend = false;
    }
  }

  private toggleVoiceAutoSend(): void {
    this.voiceAutoSend = !this.voiceAutoSend;
    try {
      localStorage.setItem('synapse_voice_autosend_v1', this.voiceAutoSend ? '1' : '0');
    } catch {
      // ignore
    }
    this.renderVoiceBar();
  }

  private async loadWorkspaceSettings(): Promise<void> {
    if (!this.workspaceId) return;
    try {
      const res = await this.api.getWorkspaceSettings(this.workspaceId);
      if (res?.settings) {
        this.autoRagEnabled = res.settings.autoRagEnabled !== false;
        this.writebackMode = res.settings.writebackMode || 'active';
        this.writeProposalMode = this.writebackMode === 'off';
        if (res.settings.engineMode && res.settings.engineMode !== 'fbp') {
          this.workspaceDefaultEngine = res.settings.engineMode;
        }
        if (res.settings.activeBotId) {
          this.selectedBotId = res.settings.activeBotId;
        }
        this.store.setWorkspaceSettings(res.settings);
        this.renderContextChips();
        this.renderComposerBottomControls();
      }
    } catch {
      // Optional settings hydrate
    }
  }

  private async loadBots(): Promise<void> {
    if (!this.workspaceId) return;
    try {
      const res = await this.api.listBots(this.workspaceId);
      this.bots = res.bots || [];
      if (res.activeBotId) {
        this.selectedBotId = res.activeBotId;
      }
      this.renderContextChips();
      this.renderBotPopover();
      this.renderToolbar();
      this.renderSwarmConfig();
    } catch {
      // Optional bots endpoint
    }
  }

  setSkillsFromNative(skills: NativeSkillItem[]): void {
    const existingWfs = this.discoveredSkills.filter((s) => s.source === 'workflow');
    this.discoveredSkills = [...skills, ...existingWfs];
    if (this.assistMode === 'slash') {
      this.openSlashMenu(this.textareaEl.value.startsWith('/') ? this.textareaEl.value : '', false);
    }
  }

  prefillSlashCommand(cmd: string): void {
    const normalized = cmd.startsWith('/') ? cmd : `/${cmd}`;
    this.textareaEl.value = `${normalized} `;
    this.composerValue = this.textareaEl.value;
    this.autoResizeTextarea();
    this.updateSlashHintBar();
    this.updateComposerAssist();
    this.textareaEl.focus();
    this.textareaEl.setSelectionRange(this.textareaEl.value.length, this.textareaEl.value.length);
  }

  prefillPrompt(text: string): void {
    this.textareaEl.value = text;
    this.composerValue = text;
    this.autoResizeTextarea();
    this.updateSlashHintBar();
    this.updateComposerAssist();
    this.textareaEl.focus();
    this.textareaEl.setSelectionRange(this.textareaEl.value.length, this.textareaEl.value.length);
  }

  private async loadSkills(): Promise<void> {
    try {
      // 1. Inside macOS Synapse Agent.app: read ALL skills directly in-App via Swift FileManager (ZERO 127.0.0.1!)
      if (isNativeMacApp()) {
        const wsBase = this.store.getActiveWorkspace()?.basePath || '';
        const nativeRes = await nativeListSkills(wsBase);
        const appSkills: Array<DiscoveredSkillItem | NativeSkillItem> = nativeRes?.skills || [];
        let wfItems: DiscoveredSkillItem[] = [];
        if (this.workspaceId) {
          try {
            const wfRes = await this.api.listWorkflows(this.workspaceId);
            wfItems = (wfRes.workflows || []).map((wf) => ({
              id: `workflow:${wf.id}`,
              cmd: `/wf:${wf.id}`,
              name: wf.nameZh || wf.name,
              description: wf.descriptionZh || wf.description,
              argumentHint: wf.kind === 'writing-draft' || wf.isCustom ? '[主题/参数]' : undefined,
              source: 'workflow' as const,
              path: wf.sourcePath || `builtin:${wf.id}`,
              prompt: wf.customPrompt || wf.descriptionZh || wf.description,
              workflowId: wf.id,
            }));
          } catch {
            // Workflows remain optional when daemon is offline; App skills always work!
          }
        }
        this.discoveredSkills = [...appSkills, ...wfItems];
      } else if (this.workspaceId) {
        const res = await this.api.listSkills(this.workspaceId);
        this.discoveredSkills = res.skills || [];
      }
      if (this.assistMode === 'slash') {
        this.openSlashMenu(this.textareaEl.value.startsWith('/') ? this.textareaEl.value : '', false);
      }
    } catch {
      if (!isNativeMacApp()) {
        this.discoveredSkills = [];
      }
    }
  }

  private async loadSessions(preserveActive = false): Promise<void> {
    if (!this.workspaceId) return;
    this.loadingSessions = true;
    this.renderSidebar();
    try {
      const res = await this.api.listSessions(this.workspaceId);
      this.sessionLoadError = '';
      this.sessions = res.sessions || [];
      if (preserveActive && this.activeSessionId) {
        const match = this.sessions.find((s) => s.localId === this.activeSessionId);
        if (match) {
          this.activeSession = match;
        } else {
          this.activeSessionId = this.sessions[0]?.localId || '';
          this.activeSession = this.sessions[0] || null;
        }
      } else if (!this.activeSessionId && this.sessions.length > 0) {
        this.activeSessionId = this.sessions[0].localId;
        this.activeSession = this.sessions[0];
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '无法加载会话列表';
      this.sessionLoadError = msg;
      this.store.pushToast('warn', '会话加载失败', msg);
    } finally {
      this.loadingSessions = false;
      this.renderSidebar();
      this.renderToolbar();
      this.renderStream();
    }
  }

  setAvailableFiles(files: WorkspaceFileEntry[]): void {
    this.availableFiles = files || [];
  }

  private playCompletionChime(isError = false): void {
    try {
      const winAny = window as unknown as {
        AudioContext?: typeof AudioContext;
        webkitAudioContext?: typeof AudioContext;
      };
      const Ctor = winAny.AudioContext || winAny.webkitAudioContext;
      if (!Ctor) return;
      const ctx = new Ctor();
      const base = ctx.currentTime + 0.015;
      const freqs = isError ? [329.63, 246.94] : [783.99, 1046.5];
      freqs.forEach((f, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(f, base + idx * 0.09);
        gain.gain.setValueAtTime(0.0001, base + idx * 0.09);
        gain.gain.exponentialRampToValueAtTime(0.04, base + idx * 0.09 + 0.018);
        gain.gain.exponentialRampToValueAtTime(0.0001, base + idx * 0.09 + 0.22);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(base + idx * 0.09);
        osc.stop(base + idx * 0.09 + 0.24);
      });
      window.setTimeout(() => void ctx.close().catch(() => undefined), 650);
    } catch {
      // ignore audio restrictions
    }
  }

  focusSlashMenu(): void {
    this.textareaEl.focus();
    this.openSlashMenu('', true);
  }

  private getAllSlashCommands(): SlashCommandEntry[] {
    return buildAllSlashCommands(this.discoveredSkills);
  }

  private openSlashMenu(rawQuery = '', resetCategory = false): void {
    const query = rawQuery.trim();
    if (resetCategory || query.length > 1) {
      this.slashCategory = 'all';
    }
    const all = this.getAllSlashCommands();
    this.assistMode = 'slash';
    this.slashMatches = filterSlashCommands(all, query, this.slashCategory);
    this.slashArgMatches = [];
    this.atMatches = [];
    this.assistSelectedIdx = 0;
    this.slashTriggerBtnEl.classList.add('is-active');
    this.atTriggerBtnEl.classList.remove('is-active');
    this.renderAssistPopover();
    if (this.discoveredSkills.length === 0 && this.workspaceId) {
      void this.loadSkills();
    }
  }

  private openSlashArgMenu(cmdToken: string, argQuery: string): boolean {
    const cmd = cmdToken.toLowerCase();
    const q = argQuery.trim().toLowerCase();
    const candidates: SlashArgCandidate[] = [];
    let header = '';

    if (cmd === '/model' || cmd === '/engine') {
      header = '选择执行引擎 (/model)';
      const wsDefault = this.store.getState().workspaceSettings?.engineMode || 'agy';
      const opts: Array<{ id: string; label: string; desc: string }> = [
        { id: 'agy', label: 'Antigravity CLI (agy)', desc: '本地 Antigravity Agent ACP 协议引擎' },
        { id: 'claude', label: 'Claude Code CLI', desc: 'Anthropic Claude Code 本地命令行代理' },
        { id: 'codex', label: 'Codex CLI', desc: 'OpenAI Codex 本地沙箱代码代理' },
        { id: 'api', label: 'OpenAI-Compat API', desc: '支持 14 套国内模型预设与直连推理' },
        { id: 'default', label: `恢复默认引擎 (${wsDefault})`, desc: '清除当前会话临时覆盖' },
      ];
      for (const o of opts) {
        if (q && !o.id.includes(q) && !o.label.toLowerCase().includes(q)) continue;
        const isCurrent =
          (o.id === 'default' && !this.selectedEngine) || this.selectedEngine === o.id;
        candidates.push({
          cmd: '/model',
          argValue: o.id,
          label: o.label,
          desc: o.desc,
          badge: isCurrent ? '当前' : o.id,
          icon: 'terminal',
          catClass: 'cat-session',
        });
      }
    } else if (cmd === '/bots' || cmd === '/agents') {
      header = '选择专职助手 (/bots)';
      for (const b of this.bots) {
        if (
          q &&
          !b.id.toLowerCase().includes(q) &&
          !b.name.toLowerCase().includes(q) &&
          !(b.description || '').toLowerCase().includes(q)
        ) {
          continue;
        }
        candidates.push({
          cmd: '/bots',
          argValue: b.id,
          label: b.name,
          desc: b.description || `专职助手 (${b.id})`,
          badge: b.id === this.selectedBotId ? '当前' : b.accessMode === 'read-only' ? '只读' : '助手',
          icon: 'bot',
          catClass: 'cat-system',
        });
      }
    } else if (cmd === '/schedule' || cmd === '/workflow') {
      header = '选择要立即运行的工作流 (/schedule)';
      const wfs = this.discoveredSkills.filter((s) => s.source === 'workflow' && s.workflowId);
      for (const wf of wfs) {
        const wfId = wf.workflowId || '';
        if (q && !wfId.toLowerCase().includes(q) && !wf.name.toLowerCase().includes(q)) continue;
        candidates.push({
          cmd: '/schedule',
          argValue: wfId,
          label: `${wf.name} (${wfId})`,
          desc: wf.description,
          badge: 'Workflow',
          icon: 'workflow',
          catClass: 'cat-skills',
        });
      }
    } else if (cmd === '/workspace' || cmd === '/ws') {
      header = '切换本地工作区 (/ws)';
      const workspaces = this.store.getState().workspaces;
      const activeWsId = this.store.getState().activeWorkspaceId;
      for (const ws of workspaces) {
        if (q && !ws.name.toLowerCase().includes(q) && !ws.basePath.toLowerCase().includes(q)) continue;
        candidates.push({
          cmd: '/workspace',
          argValue: ws.id,
          label: ws.name,
          desc: ws.basePath,
          badge: ws.id === activeWsId ? '当前' : ws.kind === 'obsidian-vault' ? 'Vault' : '目录',
          icon: 'workspace',
          catClass: 'cat-system',
        });
      }
      if (!q || 'new'.includes(q) || '新建'.includes(q) || '项目'.includes(q) || '仓库'.includes(q) || 'repo'.includes(q)) {
        candidates.push({
          cmd: '/workspace',
          argValue: 'new',
          label: '+ 新建本地项目 / Git 仓库...',
          desc: '一键初始化代码仓 (git init) 或知识库模板并切换进入',
          badge: '新建',
          icon: 'plus',
          catClass: 'cat-orchestration',
        });
      }
      if (!q || 'pick'.includes(q) || '选择'.includes(q) || '挂载'.includes(q) || '打开'.includes(q)) {
        candidates.push({
          cmd: '/workspace',
          argValue: 'pick',
          label: '+ 选择新的本地文件夹...',
          desc: '通过 macOS 访达打开任意本地项目或知识库目录并立即切换',
          badge: '访达',
          icon: 'folder',
          catClass: 'cat-knowledge',
        });
      }
    } else if (cmd === '/pin') {
      header = '选择要置顶至长期记忆的笔记 (/pin)';
      for (const f of this.availableFiles) {
        if (q && !f.path.toLowerCase().includes(q) && !f.basename.toLowerCase().includes(q)) continue;
        candidates.push({
          cmd: '/pin',
          argValue: f.path,
          label: f.basename || f.path,
          desc: f.path,
          badge: f.pinned ? '已置顶' : '置顶',
          icon: 'pin',
          catClass: 'cat-knowledge',
        });
        if (candidates.length >= 12) break;
      }
    } else {
      return false;
    }

    this.assistMode = 'slash-arg';
    this.slashArgHeader = header;
    this.slashArgMatches = candidates;
    this.slashMatches = [];
    this.atMatches = [];
    this.assistSelectedIdx = 0;
    this.slashTriggerBtnEl.classList.add('is-active');
    this.atTriggerBtnEl.classList.remove('is-active');
    this.renderAssistPopover();
    return true;
  }

  private openAtMenu(query = ''): void {
    const q = query.trim().toLowerCase();
    this.assistMode = 'at';
    this.slashMatches = [];
    this.slashArgMatches = [];
    this.atMatches = this.availableFiles
      .filter((f) => !q || f.path.toLowerCase().includes(q) || f.basename.toLowerCase().includes(q))
      .slice(0, 12);
    this.assistSelectedIdx = 0;
    this.atTriggerBtnEl.classList.add('is-active');
    this.slashTriggerBtnEl.classList.remove('is-active');
    this.renderAssistPopover();
  }

  private updateComposerAssist(): void {
    const val = this.textareaEl.value;
    const atMatch = val.match(/(?:^|\s)@([^\s]*)$/);
    if (atMatch) {
      this.openAtMenu(atMatch[1] || '');
      return;
    }

    if (val.startsWith('/') && !val.includes('\n')) {
      const spIdx = val.indexOf(' ');
      if (spIdx === -1) {
        this.openSlashMenu(val, false);
        return;
      }
      const cmdTok = val.slice(0, spIdx);
      const argPart = val.slice(spIdx + 1);
      if (this.openSlashArgMenu(cmdTok, argPart)) {
        return;
      }
    }

    this.closeAssistPopover();
  }

  private updateSlashHintBar(): void {
    const val = this.textareaEl.value;
    if (!val.startsWith('/') || (!val.includes(' ') && !val.includes('\n'))) {
      this.slashHintBarEl.classList.add('hidden');
      replaceContent(this.slashHintBarEl);
      return;
    }
    const parsed = parseSlashCommandInput(val, this.getAllSlashCommands());
    if (!parsed) {
      this.slashHintBarEl.classList.add('hidden');
      replaceContent(this.slashHintBarEl);
      return;
    }
    const { entry } = parsed;
    this.slashHintBarEl.classList.remove('hidden');
    replaceContent(
      this.slashHintBarEl,
      el('span', { className: `assist-badge badge-${entry.kind}`, text: entry.badge }),
      el('strong', { text: entry.cmd }),
      entry.argHint ? el('span', { className: 'assist-arg-hint', text: entry.argHint }) : null,
      el('span', { className: 'muted-xs', text: entry.desc }),
      el(
        'button',
        {
          className: 'chip-x',
          attrs: { type: 'button', title: '清除斜杠命令' },
          on: {
            click: () => {
              this.textareaEl.value = '';
              this.composerValue = '';
              this.autoResizeTextarea();
              this.updateSlashHintBar();
              this.textareaEl.focus();
            },
          },
        },
        svgIcon('close', 11)
      )
    );
  }

  private mountAssistPopoverPortal(): void {
    if (this.assistPopoverEl.parentElement !== document.body) {
      document.body.appendChild(this.assistPopoverEl);
    }
    this.assistPopoverEl.classList.remove('hidden');
    this.positionAssistPopoverPortal();
  }

  private positionAssistPopoverPortal(): void {
    const rect = this.composerDockEl.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const gap = 10;
    const left = Math.max(12, Math.round(rect.left));
    const width = Math.min(Math.round(rect.width), window.innerWidth - left - 12);
    const bottom = Math.max(12, Math.round(window.innerHeight - rect.top + gap));
    const maxH = Math.min(390, Math.max(210, Math.floor(rect.top - 24)));
    this.assistPopoverEl.style.left = `${left}px`;
    this.assistPopoverEl.style.width = `${width}px`;
    this.assistPopoverEl.style.bottom = `${bottom}px`;
    this.assistPopoverEl.style.maxHeight = `${maxH}px`;
  }

  private closeAssistPopover(): void {
    this.assistMode = 'none';
    this.slashMatches = [];
    this.slashArgMatches = [];
    this.atMatches = [];
    this.assistSelectedIdx = 0;
    this.slashTriggerBtnEl.classList.remove('is-active');
    this.atTriggerBtnEl.classList.remove('is-active');
    this.assistPopoverEl.classList.add('hidden');
    replaceContent(this.assistPopoverEl);
    if (this.assistPopoverEl.parentElement === document.body) {
      this.assistPopoverEl.remove();
    }
  }

  private renderAssistPopover(): void {
    if (this.assistMode === 'none') {
      this.closeAssistPopover();
      return;
    }

    if (this.assistMode === 'slash-arg') {
      this.mountAssistPopoverPortal();
      const body =
        this.slashArgMatches.length > 0
          ? el(
              'div',
              { className: 'assist-popover-list' },
              ...this.slashArgMatches.map((cand, idx) =>
                el(
                  'button',
                  {
                    className: `assist-row${idx === this.assistSelectedIdx ? ' is-selected' : ''}`,
                    attrs: { type: 'button', 'data-assist-idx': String(idx) },
                    on: {
                      mousedown: (ev) => {
                        if (ev.button !== 0) return;
                        ev.preventDefault();
                        ev.stopPropagation();
                        this.applySlashArgSelection(cand, true);
                      },
                    },
                  },
                  el('span', { className: `assist-icon-box ${cand.catClass || 'cat-system'}` }, svgIcon(cand.icon, 13)),
                  el(
                    'span',
                    { className: 'assist-row-main' },
                    el('strong', { text: cand.label }),
                    el('span', { className: 'assist-row-desc', text: cand.desc })
                  ),
                  cand.badge ? el('span', { className: 'assist-badge badge-instant', text: cand.badge }) : null
                )
              )
            )
          : el('div', { className: 'assist-empty', text: '没有匹配的参数候选' });

      replaceContent(
        this.assistPopoverEl,
        el(
          'div',
          { className: 'assist-popover-header' },
          el('span', { className: 'assist-header-title', text: this.slashArgHeader || '二级参数补全' }),
          el('span', { className: 'muted-xs', text: `${this.slashArgMatches.length} 项候选` })
        ),
        body,
        el('div', { className: 'assist-popover-footer', text: '↑↓ 选择 · Tab 填入 · Enter 立即执行 · Esc 关闭' })
      );
      this.scrollSelectedAssistIntoView();
      return;
    }

    if (this.assistMode === 'at') {
      if (this.atMatches.length === 0) {
        this.mountAssistPopoverPortal();
        replaceContent(
          this.assistPopoverEl,
          el(
            'div',
            { className: 'assist-popover-header' },
            el('span', { className: 'assist-header-title', text: '引用工作区笔记 (@)' })
          ),
          el('div', { className: 'assist-empty', text: '没有匹配的工作区笔记' })
        );
        return;
      }
      this.mountAssistPopoverPortal();
      const listEl = el(
        'div',
        { className: 'assist-popover-list' },
        ...this.atMatches.map((f, idx) =>
          el(
            'button',
            {
              className: `assist-row${idx === this.assistSelectedIdx ? ' is-selected' : ''}`,
              attrs: { type: 'button', 'data-assist-idx': String(idx) },
              on: {
                mousedown: (ev) => {
                  if (ev.button !== 0) return;
                  ev.preventDefault();
                  ev.stopPropagation();
                  this.applyAtSelection(f);
                },
              },
            },
            el('span', { className: 'assist-icon-box cat-knowledge' }, svgIcon('fileText', 13)),
            el(
              'span',
              { className: 'assist-row-main' },
              el('strong', { text: f.basename || f.path }),
              el('span', { className: 'assist-row-desc', text: f.path })
            ),
            f.pinned ? el('span', { className: 'assist-badge badge-instant', text: '已置顶' }) : null
          )
        )
      );
      replaceContent(
        this.assistPopoverEl,
        el(
          'div',
          { className: 'assist-popover-header' },
          el('span', { className: 'assist-header-title', text: '引用工作区笔记 (@)' }),
          el('span', { className: 'muted-xs', text: `${this.atMatches.length} 个匹配` })
        ),
        listEl,
        el('div', { className: 'assist-popover-footer', text: '↑↓ 选择 · Enter / Tab 挂载上下文 · Esc 关闭' })
      );
      this.scrollSelectedAssistIntoView();
      return;
    }

    // Slash Command Palette (Claude Code + Antigravity style)
    const all = this.getAllSlashCommands();
    const skillCount = all.filter((c) => c.category === 'skills').length;
    const rawQ = this.textareaEl.value.startsWith('/') ? this.textareaEl.value : '';

    const tabsEl = el(
      'div',
      { className: 'assist-cat-tabs', attrs: { role: 'tablist' } },
      ...SLASH_CATEGORY_TABS.map((tab) => {
        const label = tab.id === 'skills' && skillCount > 0 ? `${tab.label} (${skillCount})` : tab.label;
        return el(
          'button',
          {
            className: `assist-cat-tab${this.slashCategory === tab.id ? ' is-active' : ''}`,
            attrs: { type: 'button', role: 'tab' },
            on: {
              mousedown: (ev) => {
                if (ev.button !== 0) return;
                ev.preventDefault();
                ev.stopPropagation();
                this.slashCategory = tab.id;
                this.slashMatches = filterSlashCommands(all, rawQ, this.slashCategory);
                this.assistSelectedIdx = 0;
                this.renderAssistPopover();
              },
            },
          },
          el('span', { text: label })
        );
      })
    );

    const listBody =
      this.slashMatches.length > 0
        ? el(
            'div',
            { className: 'assist-popover-list' },
            ...this.slashMatches.map((entry, idx) =>
              el(
                'button',
                {
                  className: `assist-row${idx === this.assistSelectedIdx ? ' is-selected' : ''}`,
                  attrs: { type: 'button', 'data-assist-idx': String(idx) },
                  on: {
                    mousedown: (ev) => {
                      if (ev.button !== 0) return;
                      ev.preventDefault();
                      ev.stopPropagation();
                      this.applySlashSelection(entry, false);
                    },
                  },
                },
                el('span', { className: `assist-icon-box cat-${entry.category}` }, svgIcon(entry.icon, 14)),
                el(
                  'span',
                  { className: 'assist-row-main' },
                  el(
                    'span',
                    { className: 'assist-row-top' },
                    el('strong', { text: entry.cmd }),
                    entry.argHint ? el('span', { className: 'assist-arg-hint', text: entry.argHint }) : null,
                    entry.aliases && entry.aliases.length > 0
                      ? el('span', { className: 'assist-alias-hint', text: entry.aliases.join(' ') })
                      : null
                  ),
                  el('span', { className: 'assist-row-desc', text: entry.desc })
                ),
                el('span', { className: `assist-badge badge-${entry.kind}`, text: entry.badge })
              )
            )
          )
        : el('div', { className: 'assist-empty', text: '没有匹配的斜杠命令，可按 Esc 关闭或切换分类' });

    this.mountAssistPopoverPortal();
    replaceContent(
      this.assistPopoverEl,
      el('div', { className: 'assist-popover-header' }, tabsEl),
      listBody,
      el(
        'div',
        { className: 'assist-popover-footer' },
        el('span', { text: '↑↓ 选择 · Tab 补全参数 · Enter 执行 · Esc 关闭' }),
        el('span', { text: `${this.slashMatches.length} 项` })
      )
    );
    this.scrollSelectedAssistIntoView();
  }

  private scrollSelectedAssistIntoView(): void {
    const active = this.assistPopoverEl.querySelector('.assist-row.is-selected') as HTMLElement | null;
    if (active && typeof active.scrollIntoView === 'function') {
      active.scrollIntoView({ block: 'nearest' });
    }
  }

  private applyAtSelection(file: WorkspaceFileEntry): void {
    this.textareaEl.value = this.textareaEl.value.replace(/(?:^|\s)@[^\s]*$/, ' ').trimStart();
    this.composerValue = this.textareaEl.value;
    this.store.attachFile(file.path);
    this.closeAssistPopover();
    this.textareaEl.focus();
  }

  private applySlashArgSelection(cand: SlashArgCandidate, executeNow: boolean): void {
    this.closeAssistPopover();
    if (!executeNow) {
      this.textareaEl.value = `${cand.cmd} ${cand.argValue}`;
      this.composerValue = this.textareaEl.value;
      this.autoResizeTextarea();
      this.updateSlashHintBar();
      this.textareaEl.focus();
      return;
    }
    this.textareaEl.value = '';
    this.composerValue = '';
    this.autoResizeTextarea();
    this.updateSlashHintBar();
    const entry = this.getAllSlashCommands().find((c) => c.cmd === cand.cmd);
    if (entry) {
      void this.executeSlashCommand(entry, cand.argValue);
    }
  }

  private applySlashSelection(entry: SlashCommandEntry, forceInsertForArgs: boolean): void {
    this.closeAssistPopover();
    if (forceInsertForArgs || entry.preferInsert) {
      this.textareaEl.value = `${entry.cmd} `;
      this.composerValue = this.textareaEl.value;
      this.autoResizeTextarea();
      this.updateSlashHintBar();
      this.updateComposerAssist();
      this.textareaEl.focus();
      this.textareaEl.setSelectionRange(this.textareaEl.value.length, this.textareaEl.value.length);
      return;
    }

    this.textareaEl.value = '';
    this.composerValue = '';
    this.autoResizeTextarea();
    this.updateSlashHintBar();
    void this.executeSlashCommand(entry, '');
  }

  private appendLocalSlashCard(
    commandLabel: string,
    markdownText: string,
    botLabel = 'Slash Command',
    actions?: LocalSlashAction[]
  ): void {
    if (!this.activeSession) {
      const ws = this.store.getActiveWorkspace();
      this.activeSession = {
        localId: `local_slash_${Date.now().toString(36)}`,
        vaultPath: ws?.basePath || '',
        title: commandLabel,
        botId: this.selectedBotId || 'default',
        engineMode: this.selectedEngine || 'agy',
        sessionId: null,
        sessionSource: null,
        brainDir: null,
        artifacts: [],
        messages: [],
        updatedAt: new Date().toISOString(),
      };
    }
    const assistId = `slash_a_${(Date.now() + 1).toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
    if (actions && actions.length > 0) {
      this.localSlashActions.set(assistId, actions);
    }
    this.activeSession.messages = [
      ...this.activeSession.messages,
      {
        id: `slash_u_${Date.now().toString(36)}`,
        role: 'user',
        text: commandLabel,
        mode: this.selectedMode,
        time: new Date().toISOString(),
      },
      {
        id: assistId,
        role: 'assistant',
        botName: botLabel,
        text: markdownText,
        time: new Date().toISOString(),
      },
    ];
    this.isPinnedToBottom = true;
    this.renderStream();
    this.scrollToBottom(true);
  }

  private async executeSlashCommand(entry: SlashCommandEntry, args: string): Promise<void> {
    const trimmedArgs = args.trim();
    const cmdDisplay = trimmedArgs ? `${entry.cmd} ${trimmedArgs}` : entry.cmd;

    // 1. Execution Mode switches (with optional immediate dispatch!)
    if (entry.id === 'fleet') {
      if (trimmedArgs && this.workspaceId) {
        try {
          const enableBrowser = this.shouldEnableBrowserForPrompt(trimmedArgs);
          await this.api.createFleetRun(this.workspaceId, {
            objective: trimmedArgs,
            strategy: 'coordinator',
            enableBrowserControl: enableBrowser || undefined,
            browserProfileMode: enableBrowser ? 'isolated' : undefined,
          });
          this.store.pushToast('success', '已启动多 Agent 协同任务', trimmedArgs.slice(0, 60));
        } catch (err) {
          this.store.pushToast('error', '启动多 Agent 任务失败', (err as Error).message);
        }
      }
      this.store.setActiveTab('fleet');
      return;
    }

    if (entry.id === 'plan' || entry.id === 'swarm' || entry.id === 'goal' || entry.id === 'direct') {
      this.selectedMode = entry.id;
      this.renderToolbar();
      this.renderGoalConfig();
      this.renderSwarmConfig();
      if (trimmedArgs) {
        await this.dispatchAgentRun(trimmedArgs, `[${entry.cmd}] ${trimmedArgs}`);
      } else {
        this.store.pushToast('info', `已切换为 ${entry.badge} 模式`, entry.desc);
        this.textareaEl.focus();
      }
      return;
    }

    // 2. Session & Context commands
    if (entry.id === 'clear') {
      await this.handleNewSession();
      this.store.pushToast('info', '已开启全新会话', '历史记录保留在会话列表中');
      return;
    }

    if (entry.id === 'export') {
      await this.exportActiveSession();
      return;
    }

    if (entry.id === 'compact') {
      if (!this.workspaceId || !this.activeSession) {
        this.store.pushToast('info', '暂无可压缩会话', '请先进行多轮对话后再运行 /compact');
        return;
      }
      try {
        const res = await this.api.compactSession(this.workspaceId, this.activeSession.localId, trimmedArgs);
        if (res.session) {
          this.activeSession = res.session;
          const idx = this.sessions.findIndex((s) => s.localId === res.session.localId);
          if (idx >= 0) this.sessions[idx] = res.session;
          this.renderSidebar();
          this.renderStream();
          this.scrollToBottom(true);
        }
        if (res.compacted) {
          const estTokens = Math.max(1, Math.round(res.savedChars / 3));
          this.store.pushToast(
            'success',
            '上下文压缩完成',
            `${res.beforeCount} -> ${res.afterCount} 条消息，约节省 ${estTokens} tokens`
          );
        } else {
          this.store.pushToast('info', '无需压缩', res.summary);
        }
      } catch (err) {
        this.store.pushToast('error', '压缩失败', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (entry.id === 'model') {
      const normalized = trimmedArgs.toLowerCase();
      const map: Record<string, { val: EngineMode | ''; label: string }> = {
        default: { val: '', label: '默认引擎' },
        auto: { val: '', label: '默认引擎' },
        agy: { val: 'agy', label: 'Antigravity CLI (agy)' },
        antigravity: { val: 'agy', label: 'Antigravity CLI (agy)' },
        claude: { val: 'claude', label: 'Claude Code CLI' },
        codex: { val: 'codex', label: 'Codex CLI' },
        api: { val: 'api', label: 'OpenAI-Compat API' },
      };
      if (normalized && map[normalized]) {
        this.selectedEngine = map[normalized].val;
        this.renderComposerBottomControls();
        this.renderToolbar();
        this.store.pushToast('success', '已切换执行引擎', map[normalized].label);
        return;
      }
      const wsSettings = this.store.getState().workspaceSettings;
      const activeEng = this.selectedEngine || wsSettings?.engineMode || 'agy';
      const md = [
        '### 当前引擎与模型配置',
        '',
        `- **当前执行引擎**：\`${activeEng}\`${this.selectedEngine ? '（会话临时覆盖）' : '（工作区默认）'}`,
        `- **API 模型配置**：\`${wsSettings?.apiModel || '未设置'}\` · \`${wsSettings?.apiBaseUrl || '默认'}\``,
        '',
        '直接点击下方按钮即可秒切当前会话引擎，或键入 `/model ` 唤起级联选择器：',
      ].join('\n');
      const switchActions: LocalSlashAction[] = (
        [
          ['agy', 'Antigravity CLI'],
          ['claude', 'Claude Code'],
          ['codex', 'Codex CLI'],
          ['api', 'OpenAI API'],
        ] as Array<[EngineMode, string]>
      ).map(([eng, label]) => ({
        label: this.selectedEngine === eng ? `${label} (当前)` : `切换 ${label}`,
        icon: 'terminal',
        variant: this.selectedEngine === eng ? 'primary' : 'secondary',
        run: () => {
          this.selectedEngine = eng;
          this.renderComposerBottomControls();
          this.renderToolbar();
          this.store.pushToast('success', '已切换执行引擎', label);
        },
      }));
      this.appendLocalSlashCard(cmdDisplay, md, 'Model Control', switchActions);
      return;
    }

    if (entry.id === 'status') {
      const st = this.store.getState();
      const ws = this.store.getActiveWorkspace();
      const msgs = this.activeSession?.messages || [];
      const totalChars = msgs.reduce((acc, m) => acc + (m.text || '').length + (m.thinking || '').length, 0);
      const estTokens = Math.round(totalChars / 3);
      let memLine = '未获取';
      if (this.workspaceId) {
        try {
          const mem = await this.api.getMemoryStatus(this.workspaceId);
          memLine = `${mem.pinnedFiles.length} 篇置顶笔记 (${formatBytes(mem.totalBytes)} / ${formatBytes(mem.byteLimit)}) · ${mem.facts.length} 条长期记忆`;
        } catch {
          // ignore
        }
      }
      const activeBot = this.bots.find((b) => b.id === this.selectedBotId);
      const md = [
        '### 会话与上下文体检 (`/status`)',
        '',
        '| 指标 | 当前值 |',
        '| :--- | :--- |',
        `| 当前工作区 | \`${ws?.name || this.workspaceId}\` |`,
        `| 编排模式 | \`${this.selectedMode.toUpperCase()}\`${this.writeProposalMode ? ' · Diff 提案保护 ON' : ''} |`,
        `| 执行引擎 | \`${this.selectedEngine || st.workspaceSettings?.engineMode || 'agy'}\` |`,
        `| 专职助手 | ${activeBot ? activeBot.name : '默认助手'} |`,
        `| 会话消息 / 估算上下文 | ${msgs.length} 条消息 · 约 **${estTokens.toLocaleString()}** tokens |`,
        `| 已挂载上下文笔记 | ${st.attachedFiles.length > 0 ? st.attachedFiles.map((f) => `\`${f}\``).join(', ') : '无（可用 `@` 挂载）'} |`,
        `| 待审批 Diff 提案 | ${st.pendingProposalCount} 条 |`,
        `| 长期记忆与规则 | ${memLine} |`,
        `| 已发现动态技能/工作流 | ${this.discoveredSkills.length} 个 |`,
      ].join('\n');
      const statusActions: LocalSlashAction[] = [
        {
          label: '压缩上下文 (/compact)',
          icon: 'sliders',
          variant: 'secondary',
          run: () => {
            const c = this.getAllSlashCommands().find((x) => x.id === 'compact');
            if (c) void this.executeSlashCommand(c, '');
          },
        },
        {
          label: '导出 Markdown',
          icon: 'download',
          variant: 'ghost',
          run: () => void this.exportActiveSession(),
        },
        {
          label: '开启新会话',
          icon: 'plus',
          variant: 'ghost',
          run: () => void this.handleNewSession(),
        },
      ];
      this.appendLocalSlashCard(cmdDisplay, md, 'Session Status', statusActions);
      return;
    }

    // 3. Knowledge, Search, Memory & Init commands
    if (entry.id === 'search') {
      if (!trimmedArgs) {
        this.textareaEl.value = '/search ';
        this.composerValue = '/search ';
        this.updateSlashHintBar();
        this.textareaEl.focus();
        return;
      }
      if (!this.workspaceId) return;
      try {
        const res = await this.api.searchNotes(this.workspaceId, trimmedArgs, 10);
        if (!res.hits || res.hits.length === 0) {
          this.appendLocalSlashCard(
            cmdDisplay,
            `未在本地混合索引（共 ${res.indexedCount} 篇笔记）中找到与 **${trimmedArgs}** 相关的内容。`,
            'Local Hybrid Search',
            [
              {
                label: '重建本地混合索引',
                icon: 'refresh',
                variant: 'secondary',
                run: async () => {
                  const rb = await this.api.rebuildSearchIndex(this.workspaceId);
                  this.store.pushToast('success', '索引已重建', `共索引 ${rb.indexed} / ${rb.total} 篇笔记`);
                },
              },
            ]
          );
          return;
        }
        const rows = res.hits.map((h, i) => {
          const snippet = (h.snippet || '').replace(/\s+/g, ' ').trim().slice(0, 140);
          return `${i + 1}. **\`${h.path}\`**（相关度 \`${h.score.toFixed(2)}\`）\n   > ${snippet || '匹配标题或关键词'}`;
        });
        const md = [
          `### 本地混合检索结果：\`${trimmedArgs}\`（共索引 ${res.indexedCount} 篇）`,
          '',
          ...rows,
        ].join('\n');
        const hitActions: LocalSlashAction[] = [];
        for (const h of res.hits.slice(0, 5)) {
          const shortName = (h.path.split('/').pop() || h.path).replace(/\.md$/i, '');
          hitActions.push({
            label: `+ 挂载 ${shortName}`,
            icon: 'plus',
            variant: 'secondary',
            run: () => {
              this.store.attachFile(h.path);
              this.store.pushToast('success', '已挂载上下文', h.path);
            },
          });
          hitActions.push({
            label: `预览 ${shortName}`,
            icon: 'fileText',
            variant: 'ghost',
            run: () => {
              window.dispatchEvent(new CustomEvent('synapse:open-inspector', { detail: { path: h.path } }));
            },
          });
        }
        this.appendLocalSlashCard(cmdDisplay, md, 'Local Hybrid Search', hitActions);
      } catch (err) {
        this.store.pushToast('error', '检索失败', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (entry.id === 'memory') {
      if (trimmedArgs && this.workspaceId) {
        try {
          await this.api.addMemoryFact(this.workspaceId, { content: trimmedArgs });
          await this.api.compileMemory(this.workspaceId);
          this.appendLocalSlashCard(
            cmdDisplay,
            `已将以下长期记忆写入当前隔离工作区，并自动重新编译多 Agent 规则文件：\n\n> ${trimmedArgs}`,
            'Memory Compiler'
          );
          this.store.pushToast('success', '已写入长期记忆', '多 Agent 规则已重新编译');
        } catch (err) {
          this.store.pushToast('error', '写入记忆失败', err instanceof Error ? err.message : String(err));
        }
        return;
      }
      this.store.setActiveTab('memory');
      return;
    }

    if (entry.id === 'learn') {
      if (trimmedArgs && this.workspaceId) {
        try {
          await this.api.addMemoryFact(this.workspaceId, { content: trimmedArgs });
          await this.api.compileMemory(this.workspaceId);
          this.appendLocalSlashCard(
            cmdDisplay,
            `已沉淀为工作区长期规则并重新编译多 Agent 规则：\n\n> ${trimmedArgs}`,
            'VeloSwarm Learn'
          );
          this.store.pushToast('success', '已沉淀长期规则', '后续对话将自动遵循该经验');
        } catch (err) {
          this.store.pushToast('error', '规则写入失败', err instanceof Error ? err.message : String(err));
        }
        return;
      }
      const learnPrompt =
        '请回顾我们本段对话中的纠正、关键决策和可复用经验，提炼出 2-4 条最值得长期保存的简洁规则（每条不超过 60 字），说明为什么重要，以便我用 `/learn <规则内容>` 一键固化到工作区长期记忆。';
      await this.dispatchAgentRun(learnPrompt, cmdDisplay);
      return;
    }

    if (entry.id === 'init') {
      if (!this.workspaceId) return;
      try {
        await this.api.compileMemory(this.workspaceId);
        const mem = await this.api.getMemoryStatus(this.workspaceId);
        const targetNames: string[] = [];
        if (mem.targets.antigravity) targetNames.push('`.agent/rules/synapse-memory.md` / `GEMINI.md`');
        if (mem.targets.claude) targetNames.push('`CLAUDE.md`');
        if (mem.targets.cursor) targetNames.push('`.cursorrules`');
        if (mem.targets.codex) targetNames.push('`AGENTS.md`');
        const md = [
          '### 工作区多 Agent 规则初始化完成 (`/init`)',
          '',
          `- **已编译目标**：${targetNames.length > 0 ? targetNames.join(' · ') : '未启用外部目标（可在「记忆与活动」勾选）'}`,
          `- **置顶笔记**：${mem.pinnedFiles.length} 篇（${formatBytes(mem.totalBytes)} / ${formatBytes(mem.byteLimit)}）`,
          `- **长期记忆事实**：${mem.facts.length} 条`,
          `- **隐私防火墙拦截**：${mem.blockedPrivateCount} 篇私密文档已自动屏蔽`,
        ].join('\n');
        this.appendLocalSlashCard(cmdDisplay, md, 'Workspace Init');
        this.store.pushToast('success', '规则初始化完成', '多 Agent 规则文件已同步');
      } catch (err) {
        this.store.pushToast('error', '初始化失败', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (entry.id === 'pin') {
      if (!this.workspaceId) return;
      const targets = trimmedArgs
        ? [trimmedArgs]
        : this.store.getState().attachedFiles.length > 0
        ? [...this.store.getState().attachedFiles]
        : this.store.getState().inspectorFilePath
        ? [this.store.getState().inspectorFilePath]
        : [];
      if (targets.length === 0) {
        this.store.pushToast('info', '请先挂载或指定笔记', '输入 @ 挂载一篇笔记，或运行 /pin <笔记路径>');
        return;
      }
      try {
        for (const p of targets) {
          await this.api.pinNoteFile(this.workspaceId, p, true);
        }
        await this.api.compileMemory(this.workspaceId);
        this.appendLocalSlashCard(
          cmdDisplay,
          `已将以下笔记置顶到工作区长期记忆并重新编译多 Agent 规则：\n\n${targets.map((t) => `- \`${t}\``).join('\n')}`,
          'Memory Pin'
        );
        this.store.pushToast('success', '已置顶至长期记忆', `${targets.length} 篇笔记`);
      } catch (err) {
        this.store.pushToast('error', '置顶失败', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // 4. System Diagnostics, MCP, Bots, Workflows & Navigation
    if (entry.id === 'doctor') {
      if (!this.workspaceId) return;
      try {
        const diag = await this.api.getDiagnostics(this.workspaceId);
        const rows = diag.items.map(
          (item) =>
            `| ${item.status === 'ok' ? '**OK**' : 'WARN'} | ${item.label} | \`${item.detail}\` |`
        );
        const md = [
          '### VeloSwarm 环境诊断报告 (`/doctor`)',
          '',
          '| 状态 | 检查项 | 详情 |',
          '| :--- | :--- | :--- |',
          ...rows,
        ].join('\n');
        this.appendLocalSlashCard(cmdDisplay, md, 'System Doctor', [
          {
            label: '重建混合检索索引',
            icon: 'refresh',
            variant: 'secondary',
            run: async () => {
              const rb = await this.api.rebuildSearchIndex(this.workspaceId);
              this.store.pushToast('success', '本地索引重建完成', `${rb.indexed}/${rb.total} 篇 (${rb.durationMs}ms)`);
            },
          },
          {
            label: '立即编译规则 (/init)',
            icon: 'sync',
            variant: 'secondary',
            run: () => {
              const initCmd = this.getAllSlashCommands().find((x) => x.id === 'init');
              if (initCmd) void this.executeSlashCommand(initCmd, '');
            },
          },
          {
            label: '打开设置中心',
            icon: 'settings',
            variant: 'ghost',
            run: () => this.store.setActiveTab('settings'),
          },
        ]);
      } catch (err) {
        this.store.pushToast('error', '诊断失败', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (entry.id === 'mcp') {
      if (!this.workspaceId) return;
      const boot = this.store.getState().bootstrap;
      let mcpPath = '';
      try {
        const diag = await this.api.getDiagnostics(this.workspaceId);
        mcpPath = diag.mcpServerPath || '';
      } catch {
        // ignore
      }
      const sseUrl = `${boot?.daemonUrl || 'http://127.0.0.1:47831'}/v1/mcp/sse`;
      const md = [
        '### Model Context Protocol (MCP) 状态 (`/mcp`)',
        '',
        `- **Daemon MCP SSE 端点**：\`${sseUrl}\`（Bearer Token 鉴权）`,
        `- **Stdio MCP Server 路径**：\`${mcpPath || '未构建（运行 npm run build:mcp）'}\``,
        '',
        '**内置已暴露知识库工具（6 项，均受 PrivacyGuard 保护）**：',
        '1. `search_notes` — 本地 BM25 + 混合索引检索',
        '2. `read_note` — 安全读取工作区 Markdown 笔记',
        '3. `list_notes` — 列出工作区非私密笔记目录',
        '4. `propose_write_note` — 生成受 Diff 审批与时光机保护的写入提案',
        '5. `get_memory` — 读取工作区隔离长期记忆与置顶规则',
        '6. `add_memory` — 写入长期记忆（自动脱敏密钥）并重编译',
      ].join('\n');
      this.appendLocalSlashCard(cmdDisplay, md, 'MCP Inspector', [
        {
          label: '复制 MCP SSE 地址',
          icon: 'copy',
          variant: 'secondary',
          run: async () => {
            const ok = (await nativeCopyText(sseUrl)) || (await copyToClipboard(sseUrl));
            if (ok) this.store.pushToast('success', '已复制 MCP SSE 端点', sseUrl);
          },
        },
        {
          label: '打开设置与诊断',
          icon: 'settings',
          variant: 'ghost',
          run: () => this.store.setActiveTab('settings'),
        },
      ]);
      return;
    }

    if (entry.id === 'bots') {
      if (trimmedArgs) {
        const q = trimmedArgs.replace(/^@/, '').toLowerCase();
        const found = this.bots.find(
          (b) =>
            b.id.toLowerCase() === q ||
            b.name.toLowerCase().includes(q) ||
            (b.description || '').toLowerCase().includes(q)
        );
        if (found) {
          this.selectedBotId = found.id;
          this.renderContextChips();
          this.renderBotPopover();
          this.renderToolbar();
          this.store.pushToast('success', '已切换专职助手', found.name);
          return;
        }
        this.store.pushToast('warn', '未找到匹配助手', `可用 /bots 查看全部 ${this.bots.length} 个助手`);
        return;
      }
      if (this.bots.length > 0) {
        const listMd = this.bots
          .map(
            (b) =>
              `- **${b.name}**（\`/bots ${b.id}\`）${b.id === this.selectedBotId ? ' — **当前使用**' : ''}${b.accessMode === 'read-only' ? ' · 只读沙箱' : ''}`
          )
          .join('\n');
        const botActions: LocalSlashAction[] = this.bots.slice(0, 6).map((b) => ({
          label: b.id === this.selectedBotId ? `${b.name} (当前)` : `切换 ${b.name}`,
          icon: 'bot',
          variant: b.id === this.selectedBotId ? 'primary' : 'secondary',
          run: () => {
            this.selectedBotId = b.id;
            this.renderContextChips();
            this.renderBotPopover();
            this.renderToolbar();
            this.store.pushToast('success', '已切换专职助手', b.name);
          },
        }));
        botActions.push({
          label: '管理专职助手',
          icon: 'settings',
          variant: 'ghost',
          run: () => this.store.setActiveTab('gateways'),
        });
        this.appendLocalSlashCard(
          cmdDisplay,
          `### 专职助手列表 (\`/bots\`)\n\n${listMd}`,
          'Specialist Bots',
          botActions
        );
      } else {
        this.store.setActiveTab('gateways');
      }
      return;
    }

    if (entry.id === 'workspace') {
      const workspaces = this.store.getState().workspaces;
      const activeWsId = this.store.getState().activeWorkspaceId;
      if (trimmedArgs) {
        const lower = trimmedArgs.toLowerCase();
        if (lower === 'new' || lower === 'create' || lower === 'init' || lower === '新建') {
          window.dispatchEvent(new CustomEvent('synapse:new-project'));
          return;
        }
        if (lower === 'pick' || lower === 'open' || lower === 'mount' || lower === '+') {
          window.dispatchEvent(new CustomEvent('synapse:pick-workspace'));
          return;
        }
        const matched = workspaces.find(
          (w) =>
            w.id === trimmedArgs ||
            w.name.toLowerCase() === lower ||
            w.name.toLowerCase().includes(lower) ||
            w.basePath.toLowerCase().includes(lower)
        );
        if (matched) {
          this.store.setActiveWorkspace(matched.id);
          this.store.pushToast('success', `已切换本地工作区：${matched.name}`, matched.basePath);
          return;
        }
        this.store.pushToast('warn', '未找到匹配工作区', '输入 /ws pick 可通过访达选择本地目录');
        return;
      }
      const rows = workspaces.map(
        (w) =>
          `- **${w.name}**${w.id === activeWsId ? '（当前）' : ''} — \`${w.basePath}\``
      );
      const wsActions: LocalSlashAction[] = workspaces.slice(0, 6).map((w) => ({
        label: w.id === activeWsId ? `${w.name} (当前)` : `切换 ${w.name}`,
        icon: 'workspace',
        variant: w.id === activeWsId ? 'primary' : 'secondary',
        run: () => {
          this.store.setActiveWorkspace(w.id);
          this.store.pushToast('success', `已切换本地工作区：${w.name}`, w.basePath);
        },
      }));
      wsActions.push({
        label: '+ 新建项目 / Git 仓库',
        icon: 'plus',
        variant: 'primary',
        run: () => {
          window.dispatchEvent(new CustomEvent('synapse:new-project'));
        },
      });
      wsActions.push({
        label: '+ 选择本地文件夹...',
        icon: 'folder',
        variant: 'secondary',
        run: () => {
          window.dispatchEvent(new CustomEvent('synapse:pick-workspace'));
        },
      });
      this.appendLocalSlashCard(
        cmdDisplay,
        `### 本地工作区快速切换 (\`/ws\`)\n\n${rows.length > 0 ? rows.join('\n') : '暂无已挂载工作区'}\n\n点击下方按钮秒切工作区，或键入 \`/ws \` 呼出键盘级联切换器：`,
        'Workspace Switcher',
        wsActions
      );
      return;
    }

    if (entry.id === 'skills') {
      this.store.setActiveTab('skills');
      return;
    }

    if (entry.id === 'new-skill') {
      if (!trimmedArgs) {
        this.textareaEl.value = '/new-skill ';
        this.composerValue = '/new-skill ';
        this.updateSlashHintBar();
        this.textareaEl.focus();
        return;
      }
      const sp = trimmedArgs.indexOf(' ');
      const skillName = sp > 0 ? trimmedArgs.slice(0, sp).trim() : trimmedArgs;
      const skillDesc = sp > 0 ? trimmedArgs.slice(sp + 1).trim() : '';
      try {
        if (isNativeMacApp()) {
          const wsBase = this.store.getActiveWorkspace()?.basePath || '';
          const created = await nativeSaveSkill({
            name: skillName,
            description: skillDesc || undefined,
            workspaceBasePath: wsBase,
          });
          if (!created || !created.ok) {
            throw new Error(created?.error || '写入 App 技能库失败');
          }
          if (Array.isArray(created.skills)) {
            this.setSkillsFromNative(created.skills);
          } else {
            await this.loadSkills();
          }
          const cmdName = created.cmd || `/${skillName.toLowerCase()}`;
          const md = [
            `### App 本地斜杠技能已创建：\`${cmdName}\``,
            '',
            `- **本地存储路径**：\`${created.path || ''}\`（完全位于 macOS App 本地，不依赖 127.0.0.1）`,
            '- **状态**：已即时热加载到 `/` 技能菜单，随时可在「技能中心」可视化编辑。',
          ].join('\n');
          this.appendLocalSlashCard(cmdDisplay, md, 'App Skills Engine', [
            {
              label: `立即试用 ${cmdName}`,
              icon: 'spark',
              variant: 'primary',
              run: () => this.prefillSlashCommand(cmdName),
            },
            {
              label: '在技能中心编辑',
              icon: 'edit',
              variant: 'secondary',
              run: () => this.store.setActiveTab('skills'),
            },
          ]);
          this.store.pushToast('success', `已创建 App 本地技能 ${cmdName}`, created.path || '');
          return;
        }
        if (!this.workspaceId) return;
        const created = await this.api.createSkill(this.workspaceId, {
          name: skillName,
          description: skillDesc || undefined,
        });
        await this.loadSkills();
        const md = [
          `### 自定义斜杠技能已创建：\`${created.cmd}\``,
          '',
          `- **文件路径**：\`${created.path}\``,
          `- **时光机快照**：\`${created.snapshotId || '已保护'}\``,
          '- **状态**：已热加载到 `/` 技能面板，随时可编辑提示词并支持 `$ARGUMENTS` 参数替换。',
        ].join('\n');
        this.appendLocalSlashCard(cmdDisplay, md, 'Skill Creator', [
          {
            label: `立即试用 ${created.cmd}`,
            icon: 'spark',
            variant: 'primary',
            run: () => this.prefillSlashCommand(created.cmd),
          },
          {
            label: '打开编辑技能模板',
            icon: 'edit',
            variant: 'secondary',
            run: () => {
              window.dispatchEvent(new CustomEvent('synapse:open-inspector', { detail: { path: created.path } }));
            },
          },
        ]);
        this.store.pushToast('success', `已创建斜杠技能 ${created.cmd}`, created.path);
      } catch (err) {
        this.store.pushToast('error', '创建技能失败', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (entry.id === 'schedule') {
      if (trimmedArgs && this.workspaceId) {
        await this.runSlashWorkflow(trimmedArgs, '', cmdDisplay);
        return;
      }
      this.store.setActiveTab('workflows');
      return;
    }

    if (entry.id === 'rollback') {
      this.store.setActiveTab('proposals');
      return;
    }

    if (entry.id === 'hub') {
      this.store.setActiveTab('hub');
      return;
    }

    if (entry.id === 'settings') {
      this.store.setActiveTab('settings');
      return;
    }

    if (entry.id === 'help') {
      const all = this.getAllSlashCommands();
      const sections = SLASH_CATEGORY_TABS.filter((t) => t.id !== 'all')
        .map((tab) => {
          const items = all.filter((c) => c.category === tab.id);
          if (items.length === 0) return '';
          const lines = items.map(
            (c) =>
              `- \`${c.cmd}${c.argHint ? ` ${c.argHint}` : ''}\`${c.aliases?.length ? ` (${c.aliases.join(', ')})` : ''} — ${c.desc}`
          );
          return `#### ${tab.label}\n${lines.join('\n')}`;
        })
        .filter(Boolean)
        .join('\n\n');
      this.appendLocalSlashCard(
        cmdDisplay,
        `### VeloSwarm 斜杠命令速查表\n\n支持像 **Claude Code** 与 **Antigravity** 一样直接在输入框键入 \`/\` 或点击左下角「/ 命令」调用，\`Tab\` 补全参数，\`Enter\` 执行：\n\n${sections}`,
        'Slash Help'
      );
      return;
    }

    // 5. Dynamic Workflow execution (/wf:<id>)
    if (entry.kind === 'workflow' && entry.workflowId) {
      await this.runSlashWorkflow(entry.workflowId, trimmedArgs, cmdDisplay);
      return;
    }

    // 6. Built-in Prompt Commands & Discovered Claude / AGY / Workspace Skills
    if (entry.kind === 'prompt' || entry.kind === 'skill') {
      const tpl = entry.promptTemplate || '';
      let composed = tpl;
      if (tpl.includes('$ARGUMENTS')) {
        composed = tpl.replace(/\$ARGUMENTS/g, trimmedArgs || '（结合当前挂载笔记与工作区上下文执行）');
      } else if (entry.kind === 'skill') {
        composed = [
          `[已调用技能 ${entry.cmd} · ${entry.title}]`,
          entry.sourcePath ? `来源：${entry.sourcePath}` : '',
          '',
          '请严格遵循以下技能指令执行：',
          tpl,
          trimmedArgs ? `\n---\n用户本次任务参数：\n${trimmedArgs}` : '',
        ]
          .filter(Boolean)
          .join('\n');
      } else if (trimmedArgs) {
        composed = `${tpl}\n\n补充任务/要求：${trimmedArgs}`;
      }
      await this.dispatchAgentRun(composed, cmdDisplay);
    }
  }

  private async runSlashWorkflow(workflowId: string, topic: string, cmdDisplay: string): Promise<void> {
    if (!this.workspaceId) return;
    try {
      this.store.pushToast('info', '正在执行工作流', workflowId);
      const res = await this.api.runWorkflow(workflowId, {
        workspaceId: this.workspaceId,
        customPrompt: topic || undefined,
      });
      const rec = res.run;
      const md = [
        `### 工作流执行${rec.status === 'ok' ? '完成' : '异常'}：\`${rec.workflowId}\``,
        '',
        `- **状态**：${rec.status}`,
        rec.outputPath ? `- **产出笔记**：\`${rec.outputPath}\`` : '',
        `- **摘要**：${rec.summary || '已完成'}`,
      ]
        .filter(Boolean)
        .join('\n');
      this.appendLocalSlashCard(cmdDisplay, md, 'Workflow Runner');
    } catch (err) {
      this.store.pushToast('error', '工作流执行失败', err instanceof Error ? err.message : String(err));
    }
  }

  private renderQueueTray(): void {
    this.updateQueueButton();
    if (this.queuedPrompts.length === 0) {
      this.queueTrayEl.classList.add('hidden');
      replaceContent(this.queueTrayEl);
      return;
    }
    this.queueTrayEl.classList.remove('hidden');
    replaceContent(
      this.queueTrayEl,
      el('span', { className: 'mini-badge is-accent', text: `追问队列 (${this.queuedPrompts.length})` }),
      ...this.queuedPrompts.map((text, idx) =>
        el(
          'span',
          { className: 'glass-chip' },
          el('span', { text: `${idx + 1}. ${text.slice(0, 32)}` }),
          el(
            'button',
            {
              className: 'chip-x',
              attrs: { type: 'button', title: '移出队列' },
              on: {
                click: () => {
                  this.queuedPrompts.splice(idx, 1);
                  this.renderQueueTray();
                },
              },
            },
            svgIcon('close', 10)
          )
        )
      )
    );
  }

  private updateQueueButton(): void {
    const count = this.queuedPrompts.length;
    this.queueBtnEl.classList.toggle('has-items', count > 0);
    replaceContent(
      this.queueBtnEl,
      svgIcon('listPlus', 14),
      el('span', { text: count > 0 ? `排队 (${count})` : '排队' })
    );
  }

  private async handleQueueClick(): Promise<void> {
    if (!this.workspaceId) {
      this.store.pushToast('warn', '未选择工作区', '请先挂载并选择一个本地工作区。');
      return;
    }
    const raw = this.textareaEl.value.trim();
    if (raw || this.pendingAttachments.length > 0) {
      this.closeAssistPopover();
      this.closeBotPopover();
      if (this.activeRun) {
        this.queuedPrompts.push(raw || '请分析附带的截图内容。');
        this.textareaEl.value = '';
        this.composerValue = '';
        this.autoResizeTextarea();
        this.updateSlashHintBar();
        this.renderQueueTray();
        this.store.pushToast(
          'info',
          '已加入追问队列',
          `当前排队 ${this.queuedPrompts.length} 条，本轮完成后自动按序执行`
        );
      } else {
        await this.handleSend();
      }
      return;
    }
    if (this.queuedPrompts.length > 0) {
      this.renderQueueTray();
      this.store.pushToast('info', `追问队列 (${this.queuedPrompts.length})`, '本轮结束后将按顺序自动发送');
      return;
    }
    this.textareaEl.focus();
    this.store.pushToast('info', '追问排队提示', '输入内容后点击「排队」，任务运行中可连续排队多条指令');
  }

  private drainNextQueuedPrompt(): void {
    if (this.queuedPrompts.length === 0 || this.activeRun) return;
    const next = this.queuedPrompts.shift();
    this.renderQueueTray();
    if (next) {
      this.textareaEl.value = next;
      void this.handleSend();
    }
  }

  private async copyFullConversation(): Promise<void> {
    if (!this.activeSession || this.activeSession.messages.length === 0) return;
    const md = this.activeSession.messages
      .map((m) => `### ${m.role === 'user' ? 'User' : m.botName || 'VeloSwarm'}\n\n${m.text || ''}`)
      .join('\n\n---\n\n');
    const ok = (await nativeCopyText(md)) || (await copyToClipboard(md));
    if (ok) this.store.pushToast('success', '已复制整段对话', `${this.activeSession.messages.length} 条消息`);
  }

  async openSessionById(sessionId: string): Promise<void> {
    await this.selectSession(sessionId);
  }

  async startNewSession(): Promise<void> {
    await this.handleNewSession();
  }

  async attachDroppedNativeImage(opts: { name: string; mimeType: string; dataBase64: string }): Promise<void> {
    try {
      const binStr = atob(opts.dataBase64);
      const bytes = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i += 1) bytes[i] = binStr.charCodeAt(i);
      const blob = new Blob([bytes], { type: opts.mimeType });
      const basePath = this.store.getActiveWorkspace()?.basePath || '';
      const uploaded = await this.api.uploadImageAttachment(blob, opts.name, basePath);
      this.pendingAttachments.push(uploaded);
      this.renderAttachmentStrip();
      this.store.pushToast('info', '已附加图片', opts.name);
    } catch (err) {
      this.store.pushToast('error', '图片拖放失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async handleRegenerateFromIndex(assistantIndex: number): Promise<void> {
    if (!this.activeSession || this.activeRun) return;
    for (let i = assistantIndex - 1; i >= 0; i -= 1) {
      const candidate = this.activeSession.messages[i];
      if (candidate?.role === 'user' && candidate.text) {
        this.textareaEl.value = candidate.text;
        this.autoResizeTextarea();
        await this.handleSend();
        return;
      }
    }
  }

  private getActiveBotName(): string {
    if (!this.selectedBotId || this.selectedBotId === 'default') return '默认助手';
    const found = this.bots.find((b) => b.id === this.selectedBotId);
    return found?.name || '默认助手';
  }

  private toggleBotPopover(): void {
    this.botPopoverOpen = !this.botPopoverOpen;
    if (this.botPopoverOpen) {
      this.closeAssistPopover();
    }
    this.renderBotPopover();
    this.renderContextChips();
  }

  private mountBotPopoverPortal(): void {
    if (this.botPopoverEl.parentElement !== document.body) {
      document.body.appendChild(this.botPopoverEl);
    }
    this.botPopoverEl.classList.remove('hidden');
    this.positionBotPopoverPortal();
  }

  private positionBotPopoverPortal(): void {
    const rect = this.composerDockEl.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const left = Math.max(12, Math.round(rect.left + 8));
    const width = Math.min(310, window.innerWidth - left - 12);
    const bottom = Math.max(12, Math.round(window.innerHeight - rect.top + 8));
    this.botPopoverEl.style.left = `${left}px`;
    this.botPopoverEl.style.width = `${width}px`;
    this.botPopoverEl.style.bottom = `${bottom}px`;
  }

  private closeBotPopover(): void {
    if (!this.botPopoverOpen) return;
    this.botPopoverOpen = false;
    this.botPopoverEl.classList.add('hidden');
    replaceContent(this.botPopoverEl);
    if (this.botPopoverEl.parentElement === document.body) {
      this.botPopoverEl.remove();
    }
    this.renderContextChips();
  }

  private renderBotPopover(): void {
    if (!this.botPopoverOpen) {
      this.botPopoverEl.classList.add('hidden');
      replaceContent(this.botPopoverEl);
      if (this.botPopoverEl.parentElement === document.body) {
        this.botPopoverEl.remove();
      }
      return;
    }
    this.mountBotPopoverPortal();
    const items: Array<{ id: string; name: string; desc: string; badge: string }> = [
      {
        id: 'default',
        name: '默认助手',
        desc: '通用全能工作区智能体（遵循当前工作区设置）',
        badge: '默认',
      },
      ...this.bots
        .filter((b) => b.id !== 'default')
        .map((b) => ({
          id: b.id,
          name: b.name,
          desc: b.description || '专职定制助手',
          badge: b.accessMode === 'read-only' ? '只读' : b.accessMode === 'diff-only' ? 'Diff' : '读写',
        })),
    ];

    const listEl = el(
      'div',
      { className: 'bot-popover-list' },
      ...items.map((item) => {
        const isSelected = (this.selectedBotId || 'default') === item.id;
        return el(
          'button',
          {
            className: `bot-popover-item${isSelected ? ' is-selected' : ''}`,
            attrs: { type: 'button' },
            on: {
              mousedown: (ev) => {
                if (ev.button !== 0) return;
                ev.preventDefault();
                ev.stopPropagation();
                this.selectedBotId = item.id;
                this.closeBotPopover();
                this.renderContextChips();
                if (this.workspaceId) {
                  void this.api
                    .updateWorkspaceSettings(this.workspaceId, { settings: { activeBotId: item.id } })
                    .then((res) => this.store.setWorkspaceSettings(res.settings))
                    .catch(() => {
                      // ignore
                    });
                }
                this.store.pushToast('success', '已切换专职助手', item.name);
              },
            },
          },
          el('span', { className: 'bot-popover-icon' }, svgIcon('bot', 14)),
          el(
            'div',
            { className: 'bot-popover-info' },
            el('div', { className: 'bot-popover-name', text: item.name }),
            el('div', { className: 'bot-popover-desc', text: item.desc })
          ),
          el('span', { className: 'bot-popover-badge', text: isSelected ? '当前' : item.badge })
        );
      })
    );

    const footerEl = el(
      'div',
      { className: 'bot-popover-footer' },
      el(
        'button',
        {
          className: 'bot-popover-manage',
          attrs: { type: 'button' },
          on: {
            mousedown: (ev) => {
              if (ev.button !== 0) return;
              ev.preventDefault();
              ev.stopPropagation();
              this.closeBotPopover();
              this.store.setActiveTab('gateways');
            },
          },
        },
        svgIcon('settings', 12),
        el('span', { text: '管理专职助手与 IM 机器人连接...' })
      )
    );

    replaceContent(
      this.botPopoverEl,
      el('div', { className: 'bot-popover-header', text: '选择专职助手' }),
      listEl,
      footerEl
    );
  }

  private async toggleAutoRag(): Promise<void> {
    this.autoRagEnabled = !this.autoRagEnabled;
    this.renderContextChips();
    if (this.workspaceId) {
      try {
        const res = await this.api.updateWorkspaceSettings(this.workspaceId, {
          settings: { autoRagEnabled: this.autoRagEnabled },
        });
        this.store.setWorkspaceSettings(res.settings);
      } catch {
        // Keep optimistic state
      }
    }
    this.store.pushToast(
      'info',
      this.autoRagEnabled ? '已开启全库检索增强 (Auto-RAG)' : '已关闭全库检索增强',
      this.autoRagEnabled ? '发送时将自动检索并注入相关知识库片段' : '仅使用当前已挂载笔记与对话历史'
    );
  }

  private async cycleWritebackMode(): Promise<void> {
    const order: WritebackMode[] = ['active', 'daily', 'off'];
    const idx = order.indexOf(this.writebackMode);
    const next = order[(idx + 1) % order.length];
    this.writebackMode = next;
    this.writeProposalMode = next === 'off';
    this.renderComposerBottomControls();
    if (this.workspaceId) {
      try {
        const res = await this.api.updateWorkspaceSettings(this.workspaceId, {
          settings: { writebackMode: next },
        });
        this.store.setWorkspaceSettings(res.settings);
      } catch {
        // Keep local toggle
      }
    }
    const labelMap: Record<WritebackMode, string> = {
      active: '回写当前笔记',
      daily: '写入日记',
      off: '仅对话（Diff 保护）',
    };
    this.store.pushToast('info', '已切换回写模式', labelMap[next]);
  }

  private renderComposerBottomControls(): void {
    const fallbackCore: EngineMode =
      (this.selectedEngine && this.selectedEngine !== 'fbp' ? this.selectedEngine : null) ||
      (this.workspaceDefaultEngine && this.workspaceDefaultEngine !== 'fbp'
        ? this.workspaceDefaultEngine
        : 'agy');

    const runnableAgents = this.discoveredAgents.filter((a) => a.runnable);
    if (runnableAgents.length > 0) {
      const cliAgents = runnableAgents.filter((a) => a.driver !== 'api-provider');
      const apiAgents = runnableAgents.filter((a) => a.driver === 'api-provider');

      const isBrokenAgent = (a: DiscoveredAgentInfo): boolean =>
        a.liveHealth?.status === 'needs-auth' || a.liveHealth?.status === 'unreachable';
      const firstHealthy =
        runnableAgents.find((a) => a.liveHealth?.status === 'verified') ||
        runnableAgents.find((a) => !isBrokenAgent(a)) ||
        runnableAgents[0];

      const effectiveAgentId =
        (this.selectedAgentId && runnableAgents.some((a) => a.id === this.selectedAgentId)
          ? this.selectedAgentId
          : null) ||
        (runnableAgents.some((a) => a.id === fallbackCore && !isBrokenAgent(a))
          ? fallbackCore
          : firstHealthy.id);
      this.selectedAgentId = effectiveAgentId;

      const formatAgentOption = (a: DiscoveredAgentInfo): string => {
        const st = a.liveHealth?.status;
        if (st === 'verified') return `${a.name} · 实测可用`;
        if (st === 'needs-auth') return `${a.name}（需先登录）`;
        if (st === 'unreachable') return `${a.name}（通道不可达）`;
        return a.name;
      };

      const optGroups: HTMLElement[] = [];
      if (cliAgents.length > 0) {
        optGroups.push(
          el(
            'optgroup',
            { attrs: { label: `本机 CLI Agent (${cliAgents.length})` } },
            ...cliAgents.map((a) => el('option', { text: formatAgentOption(a), attrs: { value: a.id } }))
          )
        );
      }
      if (apiAgents.length > 0) {
        optGroups.push(
          el(
            'optgroup',
            { attrs: { label: `API 模型通道 (${apiAgents.length})` } },
            ...apiAgents.map((a) => el('option', { text: formatAgentOption(a), attrs: { value: a.id } }))
          )
        );
      }
      replaceContent(this.engineSelectEl, ...optGroups);
      this.engineSelectEl.value = effectiveAgentId;

      const activeAgent = runnableAgents.find((a) => a.id === effectiveAgentId);
      const models = this.getModelsForAgent(activeAgent);
      if (models.length > 0) {
        const effectiveModel =
          this.selectedModel && models.includes(this.selectedModel) ? this.selectedModel : models[0];
        this.selectedModel = effectiveModel;
        replaceContent(
          this.modelSelectEl,
          ...models.map((m) => el('option', { text: m, attrs: { value: m } }))
        );
        this.modelSelectEl.value = effectiveModel;
        this.modelWrapEl.classList.remove('hidden');
      } else {
        this.selectedModel = '';
        this.modelWrapEl.classList.add('hidden');
      }
    } else {
      if (this.engineSelectEl.options.length !== ENGINE_OPTIONS.length) {
        replaceContent(
          this.engineSelectEl,
          ...ENGINE_OPTIONS.map((opt) => el('option', { text: opt.label, attrs: { value: opt.id } }))
        );
      }
      this.engineSelectEl.value = fallbackCore;
      this.modelWrapEl.classList.add('hidden');
    }

    const wbMeta: Record<WritebackMode, { label: string; icon: IconName; title: string; active: boolean }> = {
      active: {
        label: '回写当前笔记',
        icon: 'fileText',
        title: '当前模式：回写当前笔记（点击切换：回写当前笔记 → 写入日记 → 仅对话）',
        active: true,
      },
      daily: {
        label: '写入日记',
        icon: 'edit',
        title: '当前模式：写入每日日记（点击切换：写入日记 → 仅对话 → 回写当前笔记）',
        active: true,
      },
      off: {
        label: '仅对话',
        icon: 'shield',
        title: '当前模式：仅对话 / Diff 提案保护（不直接覆写原笔记；点击切换）',
        active: false,
      },
    };
    const meta = wbMeta[this.writebackMode] || wbMeta.active;
    this.writebackBtnEl.className = `composer-writeback-pill${meta.active ? ' is-active' : ' is-off'}`;
    this.writebackBtnEl.title = meta.title;
    replaceContent(this.writebackBtnEl, svgIcon(meta.icon, 13), el('span', { text: meta.label }));
  }

  private renderContextChips(): void {
    const st = this.store.getState();
    const files = st.attachedFiles || [];
    const inspector = st.inspectorFilePath || '';
    const pills: HTMLElement[] = [];

    // 1. Specialist Bot Selector Capsule (1:1 Obsidian top-left pill)
    const botPill = el(
      'button',
      {
        className: `composer-ctx-pill is-bot${this.botPopoverOpen ? ' is-active' : ''}${this.selectedBotId && this.selectedBotId !== 'default' ? ' is-accent' : ''}`,
        attrs: { type: 'button', 'aria-expanded': String(this.botPopoverOpen) },
        title: '点击切换专职助手',
        on: {
          mousedown: (ev) => ev.preventDefault(),
          click: () => this.toggleBotPopover(),
        },
      },
      svgIcon('bot', 13),
      el('span', { className: 'composer-pill-label', text: this.getActiveBotName() }),
      svgIcon('chevronDown', 11)
    );
    pills.push(botPill);

    // 2. Current / Previewed Note Toggle Capsule (ON/OFF just like Obsidian's "当前: xxx")
    if (inspector) {
      const baseName = inspector.split('/').pop() || inspector;
      const shortName = baseName.length > 22 ? `${baseName.slice(0, 20)}...` : baseName;
      pills.push(
        el(
          'button',
          {
            className: `composer-ctx-pill is-note${this.includeActiveNote ? ' is-active' : ''}`,
            attrs: { type: 'button' },
            title: this.includeActiveNote
              ? `已关联当前笔记：${inspector}（点击取消关联）`
              : `点击重新关联当前笔记：${inspector}`,
            on: {
              click: () => {
                this.includeActiveNote = !this.includeActiveNote;
                this.renderContextChips();
              },
            },
          },
          svgIcon('fileText', 12),
          el('span', { className: 'composer-pill-label', text: `当前: ${shortName}` })
        )
      );
    }

    // 3. Auto-RAG Toggle Capsule ("全库检索增强 (ON/OFF)")
    pills.push(
      el(
        'button',
        {
          className: `composer-ctx-pill is-rag${this.autoRagEnabled ? ' is-active' : ''}`,
          attrs: { type: 'button' },
          title: '开关全库本地混合检索增强（Auto-RAG）',
          on: { click: () => void this.toggleAutoRag() },
        },
        svgIcon('spark', 12),
        el('span', { text: `全库检索增强 (${this.autoRagEnabled ? 'ON' : 'OFF'})` })
      )
    );

    // 4. "+ 引用笔记", "/ 命令", "图片" Capsule Triggers
    pills.push(this.atTriggerBtnEl);
    pills.push(this.slashTriggerBtnEl);
    pills.push(this.imageBtnEl);

    // 5. Extra @-attached note chips with remove button
    for (const rel of files) {
      if (rel === inspector && this.includeActiveNote) continue;
      const baseName = rel.split('/').pop() || rel;
      const shortName = baseName.length > 22 ? `${baseName.slice(0, 20)}...` : baseName;
      pills.push(
        el(
          'span',
          { className: 'composer-ctx-pill is-active is-attached', title: rel },
          svgIcon('fileText', 12),
          el('span', { className: 'composer-pill-label', text: shortName }),
          el(
            'button',
            {
              className: 'chip-x',
              attrs: { type: 'button', title: '移除挂载笔记' },
              on: { click: () => this.store.detachFile(rel) },
            },
            svgIcon('close', 10)
          )
        )
      );
    }

    this.contextChipRowEl.classList.remove('hidden');
    replaceContent(this.contextChipRowEl, ...pills);
  }

  private async exportActiveSession(): Promise<void> {
    if (!this.workspaceId || !this.activeSession) {
      this.store.pushToast('info', '暂无可导出对话', '请先进行一段对话');
      return;
    }
    try {
      const res = await this.api.exportSessionToMarkdown(this.workspaceId, this.activeSession.localId);
      this.store.pushToast('success', '已导出为工作区 Markdown', res.path);
    } catch (err) {
      this.store.pushToast('error', '导出失败', err instanceof Error ? err.message : String(err));
    }
  }

  private updateOptimizePromptButton(): void {
    this.optimizePromptBtnEl.classList.toggle('is-optimizing', this.optimizingPrompt);
    this.optimizePromptBtnEl.disabled = this.optimizingPrompt;
    if (this.optimizingPrompt) {
      this.optimizePromptBtnEl.title = '正在将你的提示词优化为更专业的版本...';
      replaceContent(
        this.optimizePromptBtnEl,
        svgIcon('spark', 14),
        el('span', { text: '优化中...' })
      );
    } else {
      this.optimizePromptBtnEl.title = 'AI 提示词润色：点击将当前输入优化为结构更清晰、更专业的提示词';
      replaceContent(
        this.optimizePromptBtnEl,
        svgIcon('spark', 14),
        el('span', { text: '优化' })
      );
    }
    this.undoOptimizeBtnEl.classList.toggle('hidden', this.promptBeforeOptimize === null || this.optimizingPrompt);
  }

  private revertPromptOptimization(): void {
    if (this.promptBeforeOptimize === null) return;
    const orig = this.promptBeforeOptimize;
    this.promptBeforeOptimize = null;
    this.textareaEl.value = orig;
    this.composerValue = orig;
    this.saveDraftForWorkspace();
    this.autoResizeTextarea();
    this.updateSlashHintBar();
    this.updateOptimizePromptButton();
    this.textareaEl.focus();
    this.store.pushToast('info', '已撤回优化', '已恢复原始提示词');
  }

  private async handleOptimizePrompt(): Promise<void> {
    if (this.optimizingPrompt) return;
    const raw = this.textareaEl.value.trim();
    if (!raw) {
      this.store.pushToast('info', '请先输入提示词', '在输入框键入或语音说出想法后，点击小星即可一键升级为专业提示词');
      this.textareaEl.focus();
      return;
    }
    if (!this.workspaceId) {
      this.store.pushToast('warn', '请先挂载一个工作区', '提示词优化需要关联当前工作区上下文');
      return;
    }

    const originalFull = this.textareaEl.value;
    this.optimizingPrompt = true;
    this.updateOptimizePromptButton();
    try {
      const engine = this.selectedEngine || this.workspaceDefaultEngine;
      const activeFile = this.store.getState().inspectorFilePath || undefined;
      const res = await this.api.optimizePrompt(this.workspaceId, raw, engine, activeFile);
      const optimized = (res.optimized || '').trim();
      if (!optimized) {
        this.store.pushToast('warn', '未生成优化内容', '请重试或换用其他模型引擎');
        return;
      }
      this.promptBeforeOptimize = originalFull;
      this.textareaEl.value = optimized;
      this.composerValue = optimized;
      this.saveDraftForWorkspace();
      this.autoResizeTextarea();
      this.updateSlashHintBar();
      this.textareaEl.focus();
      this.textareaEl.setSelectionRange(optimized.length, optimized.length);
      this.textareaEl.classList.remove('is-just-optimized');
      void this.textareaEl.offsetWidth;
      this.textareaEl.classList.add('is-just-optimized');
      window.setTimeout(() => this.textareaEl.classList.remove('is-just-optimized'), 900);
      this.store.pushToast(
        'success',
        '提示词已升级优化',
        `${res.provider || 'AI'} · ${(res.durationMs / 1000).toFixed(1)}s（可点「撤回」恢复原词）`
      );
    } catch (err) {
      this.store.pushToast(
        'warn',
        '提示词优化失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.optimizingPrompt = false;
      this.updateOptimizePromptButton();
    }
  }

  private updateMicButton(): void {
    this.micBtnEl.classList.remove('is-recording', 'is-transcribing');
    this.micTimerTextEl = null;
    if (this.voiceState === 'recording') {
      this.micBtnEl.classList.add('is-recording');
      this.micBtnEl.title = '点击停止录音并完成最终润色（Esc 取消）';
      const timerSpan = el('span', {
        className: 'voice-btn-timer',
        text: formatVoiceTimer(this.voiceElapsedSec),
      });
      this.micTimerTextEl = timerSpan;
      replaceContent(this.micBtnEl, svgIcon('stop', 13), el('span', { text: '停止' }), timerSpan);
    } else if (this.voiceState === 'transcribing') {
      this.micBtnEl.classList.add('is-transcribing');
      this.micBtnEl.title = '正在调用 Whisper 最终校准中（点击可取消）';
      replaceContent(this.micBtnEl, svgIcon('activity', 13), el('span', { text: '转写中...' }));
    } else {
      this.micBtnEl.title = '原生语音听写（支持边说边写入，本地离线 whisper-cli / Whisper API）';
      replaceContent(this.micBtnEl, svgIcon('mic', 14), el('span', { text: '语音' }));
    }
  }

  private updateVoiceElapsedText(sec: number): void {
    if (sec <= this.voiceElapsedSec) return;
    this.voiceElapsedSec = sec;
    const formatted = formatVoiceTimer(sec);
    if (this.voiceElapsedEl) {
      this.voiceElapsedEl.textContent = formatted;
    }
    if (this.micTimerTextEl) {
      this.micTimerTextEl.textContent = formatted;
    }
  }

  private applyVoiceTextToComposer(spokenText: string, saveDraft = false): void {
    const clean = spokenText.trim();
    const prefix = this.voiceInsertPrefix;
    const suffix = this.voiceInsertSuffix;
    const leadSep = prefix && clean && !/\s$/.test(prefix) ? ' ' : '';
    const trailSep = suffix && clean && !/^\s/.test(suffix) ? ' ' : '';
    const combined = `${prefix}${leadSep}${clean}${trailSep}${suffix}`;
    this.textareaEl.value = combined;
    this.composerValue = combined;
    if (saveDraft) {
      this.saveDraftForWorkspace();
    }
    this.autoResizeTextarea();
    this.updateSlashHintBar();
    const caret = `${prefix}${leadSep}${clean}`.length;
    try {
      this.textareaEl.setSelectionRange(caret, caret);
    } catch {
      // ignore if unfocused
    }
    this.textareaEl.scrollTop = this.textareaEl.scrollHeight;
  }

  private async transcribeWavBestEffort(
    audioBase64: string
  ): Promise<{ text: string; provider: string; error?: unknown }> {
    let text = '';
    let provider = '';
    let daemonErr: unknown = null;

    if (this.workspaceId) {
      try {
        const tr = await this.api.transcribeVoice(this.workspaceId, audioBase64);
        text = (tr.text || '').trim();
        provider = tr.provider || 'Whisper';
      } catch (err) {
        daemonErr = err;
      }
    }

    // Offline / fallback in native macOS App: invoke bundled local whisper-cli directly via Swift
    if (!text && provider !== 'silence-gate' && isNativeMacApp() && (daemonErr || !this.workspaceId)) {
      const sttLang = this.store.getState().workspaceSettings?.sttLanguage || 'zh';
      const localRes = await nativeTranscribeWavLocal(audioBase64, sttLang);
      if (localRes?.ok) {
        text = (localRes.text || '').trim();
        provider = localRes.provider || 'whisper-cli (app)';
        daemonErr = null;
      } else if (!daemonErr && localRes?.error) {
        daemonErr = new Error(localRes.error);
      }
    }

    return { text, provider, error: daemonErr };
  }

  private stopVoiceTimersAndLiveLoop(): void {
    if (this.voiceTimerHandle !== null) {
      window.clearInterval(this.voiceTimerHandle);
      this.voiceTimerHandle = null;
    }
    if (this.voiceLiveLoopHandle !== null) {
      window.clearInterval(this.voiceLiveLoopHandle);
      this.voiceLiveLoopHandle = null;
    }
    this.voiceLiveInFlight = false;
  }

  private startVoiceMonotonicClockAndLiveLoop(sessionSeq: number): void {
    this.stopVoiceTimersAndLiveLoop();
    this.voiceStartedAtMs = Date.now();
    this.voiceElapsedSec = 0;

    // Single monotonic 250ms clock — never jumps backwards and never destroys button DOM
    this.voiceTimerHandle = window.setInterval(() => {
      if (this.voiceState !== 'recording' || this.voiceSessionSeq !== sessionSeq) return;
      const sec = Math.floor((Date.now() - this.voiceStartedAtMs) / 1000);
      this.updateVoiceElapsedText(sec);
    }, 250);

    // Non-overlapping live streaming transcription loop ("边说边写")
    this.voiceLiveLoopHandle = window.setInterval(() => {
      void this.runLiveVoiceSnapshotTick(sessionSeq);
    }, 1600);
  }

  private async runLiveVoiceSnapshotTick(sessionSeq: number): Promise<void> {
    if (
      this.voiceState !== 'recording' ||
      this.voiceSessionSeq !== sessionSeq ||
      this.voiceLiveInFlight
    ) {
      return;
    }
    // Skip silent intervals so we save CPU and avoid Whisper empty-air hallucinations
    if (this.voicePeakSinceSnapshot < 0.06) return;

    let audioBase64 = '';
    let byteLength = 0;
    if (isNativeMacApp()) {
      const snap = await nativeSnapshotVoiceRecording();
      if (!snap?.ok || snap.empty || !snap.audioBase64) return;
      audioBase64 = snap.audioBase64;
      byteLength = snap.byteLength || 0;
    } else {
      const chunks = this.voicePcmChunks.slice();
      if (chunks.length === 0) return;
      const wavBytes = encodeFloat32ToPcm16Wav(chunks, this.voiceSampleRate, 16000);
      byteLength = wavBytes.byteLength;
      if (byteLength < 8044) return;
      audioBase64 = bytesToBase64(wavBytes);
    }

    // Require at least ~0.35s of new audio since the previous snapshot
    if (byteLength <= this.voiceLastSnapshotBytes + 11000) return;

    this.voiceLiveInFlight = true;
    this.voiceLastSnapshotBytes = byteLength;
    this.voicePeakSinceSnapshot = 0;
    try {
      const res = await this.transcribeWavBestEffort(audioBase64);
      if (this.voiceState !== 'recording' || this.voiceSessionSeq !== sessionSeq) return;
      if (res.text && res.text !== this.voiceLiveText) {
        this.voiceLiveText = res.text;
        this.applyVoiceTextToComposer(res.text, false);
        if (this.voiceStatusEl) {
          this.voiceStatusEl.textContent = '边说边写中';
        }
      }
    } catch {
      // Silent best-effort during live streaming; full audio is still transcribed on Stop
    } finally {
      this.voiceLiveInFlight = false;
    }
  }

  private renderVoiceBar(): void {
    if (this.voiceState === 'idle') {
      this.voiceBarEl.classList.add('hidden');
      this.voiceBarEl.removeAttribute('data-voice-state');
      if (this.voiceOpticalStage) {
        this.voiceOpticalStage.attachAnalyser(null);
        this.voiceOpticalStage.setMode('idle');
      }
      this.voiceElapsedEl = null;
      this.voiceStatusEl = null;
      replaceContent(this.voiceBarEl);
      return;
    }

    this.voiceBarEl.classList.remove('hidden');
    this.voiceBarEl.dataset.voiceState = this.voiceState;
    if (!this.voiceOpticalStage) {
      this.voiceOpticalStage = new VoiceOpticalStage(156, 34, 'voice-optical-canvas');
    }

    if (this.voiceState === 'recording') {
      this.voiceOpticalStage.attachAnalyser(this.voiceAnalyser);
      this.voiceOpticalStage.setMode('recording');
      this.voiceStatusEl = el('span', {
        className: 'voice-bar-status',
        text: this.voiceLiveText ? '边说边写中' : '正在聆听 · 边说边写',
      });
      this.voiceElapsedEl = el('span', {
        className: 'voice-elapsed-timer',
        text: formatVoiceTimer(this.voiceElapsedSec),
      });

      replaceContent(
        this.voiceBarEl,
        el(
          'div',
          { className: 'voice-bar-left' },
          this.voiceOpticalStage.canvas,
          el(
            'div',
            { className: 'voice-bar-meta' },
            el('div', { className: 'voice-bar-meta-top' }, this.voiceStatusEl, this.voiceElapsedEl),
            el('span', { className: 'voice-bar-hint', text: '点击完成立即校准 · Esc 取消' })
          )
        ),
        el(
          'div',
          { className: 'voice-bar-actions' },
          el(
            'button',
            {
              className: `voice-autosend-pill${this.voiceAutoSend ? ' is-active' : ''}`,
              attrs: { type: 'button' },
              title: '开启后，语音转写完成会自动发送给智能体',
              on: { click: () => this.toggleVoiceAutoSend() },
            },
            el('span', { text: this.voiceAutoSend ? '自动发送 ON' : '自动发送 OFF' })
          ),
          el(
            'button',
            {
              className: 'btn btn-ghost btn-xs voice-bar-cancel-btn',
              attrs: { type: 'button' },
              title: '放弃本次录音并还原输入框 (Esc)',
              on: { click: () => this.cancelVoiceInput() },
            },
            el('span', { text: '取消 (Esc)' })
          ),
          el(
            'button',
            {
              className: 'btn btn-primary btn-xs voice-bar-done-btn',
              attrs: { type: 'button' },
              on: { click: () => void this.stopAndTranscribeVoice() },
            },
            svgIcon('check', 12),
            el('span', { text: '完成' })
          )
        )
      );
      return;
    }

    this.voiceOpticalStage.attachAnalyser(null);
    this.voiceOpticalStage.setMode('transcribing');
    this.voiceElapsedEl = null;
    this.voiceStatusEl = null;
    replaceContent(
      this.voiceBarEl,
      el(
        'div',
        { className: 'voice-bar-left' },
        this.voiceOpticalStage.canvas,
        el(
          'div',
          { className: 'voice-bar-meta' },
          el('span', { className: 'voice-bar-status', text: '光学声波转写中' }),
          el('span', { className: 'voice-bar-hint', text: '正在将语音波形实时转为文字...' })
        )
      ),
      el(
        'div',
        { className: 'voice-bar-actions' },
        el(
          'button',
          {
            className: 'btn btn-ghost btn-xs voice-bar-cancel-btn',
            attrs: { type: 'button' },
            on: { click: () => this.cancelVoiceInput() },
          },
          el('span', { text: '取消' })
        )
      )
    );
  }

  private updateVoiceLevelUI(level: number): void {
    const clamped = Math.max(0.05, Math.min(1, level));
    if (clamped > this.voicePeakSinceSnapshot) {
      this.voicePeakSinceSnapshot = clamped;
    }
    this.voiceOpticalStage?.pushExternalLevel(clamped);
  }

  private cleanupBrowserVoiceCapture(): void {
    if (this.voiceLevelRaf !== null) {
      cancelAnimationFrame(this.voiceLevelRaf);
      this.voiceLevelRaf = null;
    }
    this.stopVoiceTimersAndLiveLoop();
    if (this.voiceProcessor) {
      try {
        this.voiceProcessor.disconnect();
      } catch {
        // ignore
      }
      this.voiceProcessor = null;
    }
    if (this.voiceAudioCtx) {
      try {
        void this.voiceAudioCtx.close();
      } catch {
        // ignore
      }
      this.voiceAudioCtx = null;
    }
    if (this.voiceStream) {
      this.voiceStream.getTracks().forEach((t) => t.stop());
      this.voiceStream = null;
    }
    this.voiceAnalyser = null;
  }

  private async toggleVoiceInput(): Promise<void> {
    if (this.voiceState === 'recording') {
      await this.stopAndTranscribeVoice();
      return;
    }
    if (this.voiceState === 'transcribing') {
      this.cancelVoiceInput();
      return;
    }
    await this.startVoiceInput();
  }

  private async startVoiceInput(): Promise<void> {
    this.voiceCancelRequested = false;
    this.stopVoiceTimersAndLiveLoop();
    this.voiceElapsedSec = 0;
    this.voiceLiveText = '';
    this.voiceLastSnapshotBytes = 0;
    this.voicePeakSinceSnapshot = 0;
    this.voiceSessionSeq += 1;
    const sessionSeq = this.voiceSessionSeq;

    // Remember cursor insertion bounds so live dictation streams cleanly without clobbering typed text
    const curVal = this.textareaEl.value;
    const isFocused = document.activeElement === this.textareaEl;
    const selStart = isFocused && typeof this.textareaEl.selectionStart === 'number'
      ? this.textareaEl.selectionStart
      : curVal.length;
    const selEnd = isFocused && typeof this.textareaEl.selectionEnd === 'number'
      ? this.textareaEl.selectionEnd
      : curVal.length;
    this.voiceInsertPrefix = curVal.slice(0, selStart);
    this.voiceInsertSuffix = curVal.slice(selEnd);

    if (isNativeMacApp()) {
      const res = await nativeStartVoiceRecording();
      if (!res?.ok) {
        this.store.pushToast(
          'warn',
          res?.permissionDenied ? '需要 macOS 麦克风权限' : '无法启动录音',
          res?.error || '请检查系统麦克风设备与隐私设置'
        );
        if (res?.permissionDenied) {
          nativeOpenMicPrivacySettings();
        }
        return;
      }
      this.voiceState = 'recording';
      this.renderVoiceBar();
      this.updateMicButton();
      this.startVoiceMonotonicClockAndLiveLoop(sessionSeq);
      return;
    }

    // Browser fallback: real WebAudio Float32 -> 16kHz 16-bit PCM WAV capture
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.store.pushToast('warn', '无法访问麦克风', '当前运行环境不支持浏览器音频采集');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
      const AudioCtxCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtxCtor) {
        stream.getTracks().forEach((t) => t.stop());
        this.store.pushToast('warn', '音频引擎不可用', '当前环境不支持 AudioContext');
        return;
      }
      const ctx = new AudioCtxCtor();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      this.voicePcmChunks = [];
      this.voiceSampleRate = ctx.sampleRate || 48000;
      processor.onaudioprocess = (ev) => {
        if (this.voiceState !== 'recording') return;
        const ch = ev.inputBuffer.getChannelData(0);
        this.voicePcmChunks.push(new Float32Array(ch));
      };
      source.connect(analyser);
      analyser.connect(processor);
      processor.connect(ctx.destination);

      this.voiceStream = stream;
      this.voiceAudioCtx = ctx;
      this.voiceAnalyser = analyser;
      this.voiceProcessor = processor;
      this.voiceState = 'recording';
      this.renderVoiceBar();
      this.updateMicButton();
      this.startVoiceMonotonicClockAndLiveLoop(sessionSeq);

      const freqBuf = new Uint8Array(analyser.frequencyBinCount);
      const tickMeter = () => {
        if (this.voiceState !== 'recording' || !this.voiceAnalyser) return;
        this.voiceAnalyser.getByteTimeDomainData(freqBuf);
        let peak = 0;
        for (let i = 0; i < freqBuf.length; i += 1) {
          const v = Math.abs((freqBuf[i] - 128) / 128);
          if (v > peak) peak = v;
        }
        this.updateVoiceLevelUI(Math.min(1, peak * 2.8));
        this.voiceLevelRaf = requestAnimationFrame(tickMeter);
      };
      this.voiceLevelRaf = requestAnimationFrame(tickMeter);
    } catch (err) {
      this.cleanupBrowserVoiceCapture();
      this.store.pushToast('warn', '麦克风权限受限', err instanceof Error ? err.message : String(err));
    }
  }

  private cancelVoiceInput(): void {
    this.voiceCancelRequested = true;
    this.voiceSessionSeq += 1;
    const hadLiveDraft = Boolean(this.voiceLiveText);
    this.cleanupBrowserVoiceCapture();
    if (isNativeMacApp()) {
      void nativeCancelVoiceRecording();
    }
    if (hadLiveDraft) {
      this.textareaEl.value = `${this.voiceInsertPrefix}${this.voiceInsertSuffix}`;
      this.composerValue = this.textareaEl.value;
      this.autoResizeTextarea();
      this.updateSlashHintBar();
    }
    this.voicePcmChunks = [];
    this.voiceLiveText = '';
    this.voiceState = 'idle';
    this.voiceElapsedSec = 0;
    this.renderVoiceBar();
    this.updateMicButton();
  }

  private async stopAndTranscribeVoice(): Promise<void> {
    if (this.voiceState !== 'recording') return;
    this.voiceCancelRequested = false;
    this.voiceSessionSeq += 1;
    this.stopVoiceTimersAndLiveLoop();
    const fallbackLiveText = this.voiceLiveText;

    let audioBase64 = '';
    if (isNativeMacApp()) {
      this.voiceState = 'transcribing';
      this.renderVoiceBar();
      this.updateMicButton();

      const stopped = await nativeStopVoiceRecording();
      if (!stopped?.ok || !stopped.audioBase64) {
        this.voiceState = 'idle';
        this.renderVoiceBar();
        this.updateMicButton();
        this.store.pushToast('warn', '录音结束异常', stopped?.error || '未采集到有效音频');
        return;
      }
      audioBase64 = stopped.audioBase64;
    } else {
      const chunks = this.voicePcmChunks.slice();
      const sampleRate = this.voiceSampleRate;
      this.cleanupBrowserVoiceCapture();
      this.voicePcmChunks = [];
      if (chunks.length === 0) {
        this.voiceState = 'idle';
        this.renderVoiceBar();
        this.updateMicButton();
        return;
      }
      this.voiceState = 'transcribing';
      this.renderVoiceBar();
      this.updateMicButton();
      const wavBytes = encodeFloat32ToPcm16Wav(chunks, sampleRate, 16000);
      audioBase64 = bytesToBase64(wavBytes);
    }

    if (this.voiceCancelRequested) {
      this.voiceState = 'idle';
      this.renderVoiceBar();
      this.updateMicButton();
      return;
    }

    try {
      const res = await this.transcribeWavBestEffort(audioBase64);
      if (this.voiceCancelRequested) return;

      const finalText = res.text || fallbackLiveText;
      if (res.error && !finalText) {
        throw res.error;
      }

      if (finalText) {
        this.applyVoiceTextToComposer(finalText, true);
        this.textareaEl.focus();
        const provider = res.provider || 'Whisper';
        this.store.pushToast('success', '语音转写完成', `${provider} · ${finalText.slice(0, 36)}`);
        if (this.voiceAutoSend) {
          window.setTimeout(() => void this.handleSend(), 120);
        }
      } else {
        this.store.pushToast('info', '未识别到清晰人声', '请靠近麦克风重试或在设置中检查 Whisper 模型');
      }
    } catch (err) {
      if (!this.voiceCancelRequested) {
        this.store.pushToast('warn', '语音转写失败', err instanceof Error ? err.message : String(err));
      }
    } finally {
      this.voiceState = 'idle';
      this.voiceElapsedSec = 0;
      this.voiceLiveText = '';
      this.renderVoiceBar();
      this.updateMicButton();
    }
  }

  private async selectSession(sessionId: string): Promise<void> {
    if (!this.workspaceId) return;
    this.activeSessionId = sessionId;
    const cached = this.sessions.find((s) => s.localId === sessionId) || null;
    this.activeSession = cached;
    this.renderSidebar();
    this.renderStream();
    try {
      const detail = await this.api.getSession(this.workspaceId, sessionId);
      if (detail.session) {
        this.activeSession = detail.session;
        const idx = this.sessions.findIndex((s) => s.localId === sessionId);
        if (idx >= 0) this.sessions[idx] = detail.session;
        this.renderSidebar();
        this.renderStream();
        this.scrollToBottom(true);
      }
    } catch {
      // Keep cached session
    }
  }

  private async handleNewSession(): Promise<void> {
    if (!this.workspaceId) {
      this.store.pushToast('warn', '未选择工作区', '请先在「工作区」页面注册本地目录。');
      return;
    }
    try {
      const res = await this.api.createSession(this.workspaceId, {
        title: `新对话 ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
        botId: this.selectedBotId || 'default',
        engineMode: this.selectedEngine || undefined,
      });
      this.sessions = [res.session, ...this.sessions.filter((s) => s.localId !== res.session.localId)];
      this.activeSessionId = res.session.localId;
      this.activeSession = res.session;
      this.renderSidebar();
      this.renderStream();
    } catch (err) {
      this.store.pushToast('error', '新建会话失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async handleRenameSession(sessionId: string, nextTitle: string): Promise<void> {
    const trimmed = nextTitle.trim();
    this.renamingSessionId = '';
    if (!this.workspaceId || !trimmed) {
      this.renderSidebar();
      return;
    }
    try {
      const res = await this.api.renameSession(this.workspaceId, sessionId, trimmed);
      const updated = res.session;
      this.sessions = this.sessions.map((s) => (s.localId === sessionId ? updated : s));
      if (this.activeSession?.localId === sessionId) {
        this.activeSession = updated;
      }
      this.renderSidebar();
      this.store.pushToast('success', '已重命名会话', trimmed);
    } catch (err) {
      this.renderSidebar();
      this.store.pushToast('error', '重命名失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async handleDeleteSession(sessionId: string): Promise<void> {
    if (!this.workspaceId) return;
    try {
      await this.api.deleteSession(this.workspaceId, sessionId);
      this.sessions = this.sessions.filter((s) => s.localId !== sessionId);
      if (this.activeSessionId === sessionId) {
        this.activeSessionId = this.sessions[0]?.localId || '';
        this.activeSession = this.sessions[0] || null;
      }
      this.renderSidebar();
      this.renderStream();
      this.store.pushToast('info', '已删除会话', '整个会话记录已从工作区移除。');
    } catch (err) {
      this.store.pushToast('error', '删除会话失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async handleDeleteMessage(messageId: string, fallbackIndex: number): Promise<void> {
    if (!this.workspaceId || !this.activeSession) return;
    const sid = this.activeSession.localId;
    try {
      await this.api.deleteMessage(this.workspaceId, sid, messageId);
      this.activeSession.messages = this.activeSession.messages.filter(
        (m, idx) => (m.id ? m.id !== messageId : idx !== fallbackIndex)
      );
      this.renderStream();
      this.store.pushToast('info', '已删除消息', '该条消息已从会话历史中移除。');
    } catch (err) {
      this.store.pushToast('error', '删除消息失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async handleImageFiles(files: File[]): Promise<void> {
    const basePath = this.store.getActiveWorkspace()?.basePath || '';
    for (const file of files) {
      if (!file.type.startsWith('image/')) continue;
      try {
        const uploaded = await this.api.uploadImageAttachment(file, file.name, basePath);
        this.pendingAttachments.push(uploaded);
      } catch (err) {
        this.store.pushToast(
          'error',
          '图片上传失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    }
    this.renderAttachmentStrip();
  }

  private shouldEnableBrowserForPrompt(prompt: string): boolean {
    return /(联网|上网|网上|网页|浏览器|热点|资讯|最新|抓取|搜索|github|osv|cve|漏洞|动态|巡检|官网|https?:\/\/)/i.test(
      prompt
    );
  }

  private shouldAutoActivateFleet(prompt: string): boolean {
    if (!this.autoFleetDispatch || !prompt) return false;
    // Explicit multi-agent / fleet intent
    if (/(多\s*agent|多智能体|协同舰队|出动舰队|总指挥|并行分工|派几个|子\s*agent|swarm|fleet)/i.test(prompt)) {
      return true;
    }
    // Multi-stage workflow (research + analyze + generate / write / audit)
    if (
      prompt.length >= 24 &&
      /(先.{2,30}(再|然后|再去)|分析.{2,30}(并|然后|再去|给出|生成|提出)|调研.{2,30}(并|然后|生成|写)|抓取.{2,25}(汇总|分析|报告)|选题.*提案|全流程|批量审计|扫描.{2,25}并|公众号.{0,30}(分析|选题|热点|写|草稿))/i.test(
        prompt
      )
    ) {
      return true;
    }
    return false;
  }

  private async handleSend(): Promise<void> {
    if (!this.workspaceId) {
      this.store.pushToast('warn', '未选择工作区', '请先挂载并选择一个本地工作区。');
      return;
    }
    const rawPrompt = this.textareaEl.value.trim();
    if (!rawPrompt && this.pendingAttachments.length === 0) return;
    this.closeAssistPopover();

    if (rawPrompt) {
      this.pushPromptHistory(rawPrompt);
    }
    if (this.promptBeforeOptimize !== null) {
      this.promptBeforeOptimize = null;
      this.updateOptimizePromptButton();
    }

    // Parse full Claude Code / Antigravity / Synapse slash commands & discovered skills
    if (rawPrompt.startsWith('/')) {
      const parsed = parseSlashCommandInput(rawPrompt, this.getAllSlashCommands());
      if (parsed) {
        this.textareaEl.value = '';
        this.composerValue = '';
        this.saveDraftForWorkspace();
        this.autoResizeTextarea();
        this.updateSlashHintBar();
        await this.executeSlashCommand(parsed.entry, parsed.args);
        return;
      }
      // Unknown slash command: help user discover valid commands cleanly instead of wasting tokens
      const unknownToken = rawPrompt.split(/\s+/)[0];
      this.store.pushToast('warn', `未识别斜杠命令 ${unknownToken}`, '输入 / 或 /help 查看全部可用命令与技能');
      this.openSlashMenu(unknownToken, true);
      return;
    }

    // If Agent is currently running, queue follow-up prompt FIFO just like Obsidian Synapse Bridge!
    if (this.activeRun && rawPrompt) {
      this.queuedPrompts.push(rawPrompt);
      this.textareaEl.value = '';
      this.composerValue = '';
      this.saveDraftForWorkspace();
      this.autoResizeTextarea();
      this.updateSlashHintBar();
      this.renderQueueTray();
      this.store.pushToast('info', '已加入追问队列', `当前排队 ${this.queuedPrompts.length} 条，本轮完成后自动执行`);
      return;
    }

    this.textareaEl.value = '';
    this.composerValue = '';
    this.saveDraftForWorkspace();
    this.autoResizeTextarea();
    this.updateSlashHintBar();

    if (
      rawPrompt &&
      this.pendingAttachments.length === 0 &&
      (this.selectedMode === 'direct' || this.selectedMode === 'plan') &&
      this.shouldAutoActivateFleet(rawPrompt)
    ) {
      try {
        const enableBrowser = this.shouldEnableBrowserForPrompt(rawPrompt);
        await this.api.createFleetRun(this.workspaceId, {
          objective: rawPrompt,
          strategy: 'coordinator',
          engines: this.selectedAgentId ? [this.selectedAgentId as SwarmEngineMode] : undefined,
          enableBrowserControl: enableBrowser || undefined,
          browserProfileMode: enableBrowser ? 'isolated' : undefined,
        });
        this.store.pushToast(
          'success',
          '已自动切换为多 Agent 协同任务',
          `${enableBrowser ? '已同步开启内置浏览器 · ' : ''}${rawPrompt.slice(0, 56)}`
        );
        this.store.setActiveTab('fleet');
        return;
      } catch (err) {
        this.store.pushToast('warn', '自动拉起多 Agent 失败，已回退单 Agent 对话', (err as Error).message);
      }
    }

    await this.dispatchAgentRun(rawPrompt);
  }

  private async dispatchAgentRun(rawPrompt: string, displayUserText?: string): Promise<void> {
    if (!this.workspaceId) return;
    const attached = this.store.getState().attachedFiles || [];
    const prompt =
      attached.length > 0 && rawPrompt
        ? `[已附加工作区笔记：${attached.join(', ')}]\n\n${rawPrompt}`
        : rawPrompt;

    if (!this.activeSession) {
      await this.handleNewSession();
      if (!this.activeSession) return;
    }

    const images = this.pendingAttachments.map((item) => item.attachment);
    const userMsg: ChatMessage = {
      id: `local_u_${Date.now()}`,
      role: 'user',
      text: displayUserText || prompt || '(图片附件)',
      mode: this.selectedMode,
      botId: this.selectedBotId,
      images: images.length > 0 ? images : undefined,
      time: new Date().toISOString(),
    };

    this.activeSession.messages = [...this.activeSession.messages, userMsg];
    this.pendingAttachments = [];
    this.renderAttachmentStrip();
    this.isPinnedToBottom = true;
    this.renderStream();
    this.scrollToBottom(true);

    try {
      const st = this.store.getState();
      const activeFile = this.includeActiveNote && st.inspectorFilePath ? st.inspectorFilePath : null;
      const res = await this.api.runChat(this.workspaceId, {
        prompt: prompt || '请分析附带的截图内容。',
        sessionId: this.activeSession.localId,
        mode: this.selectedMode,
        engineMode: this.selectedEngine || undefined,
        agentId: this.selectedAgentId || undefined,
        model: this.selectedModel || undefined,
        botId: this.selectedBotId || undefined,
        images: images.length > 0 ? images : undefined,
        editorContext: {
          activeFilePath: activeFile,
          oneHopLinks: attached.length > 0 ? attached : undefined,
          updatedAt: new Date().toISOString(),
        },
        goalCriteria:
          this.selectedMode === 'goal' && this.goalCriteria.length > 0
            ? this.goalCriteria
            : undefined,
        maxIterations: this.selectedMode === 'goal' ? this.goalMaxIterations : undefined,
        maxSwarmConcurrency: this.selectedMode === 'swarm' ? this.swarmMaxConcurrency : undefined,
        swarmStrategy: this.selectedMode === 'swarm' ? this.swarmStrategy : undefined,
        swarmEngines:
          this.selectedMode === 'swarm' && this.swarmStrategy === 'fanout'
            ? [...this.swarmEngines]
            : undefined,
        swarmBotIds:
          this.selectedMode === 'swarm' && this.swarmStrategy === 'bots' && this.swarmBotIds.length > 0
            ? [...this.swarmBotIds]
            : undefined,
        swarmWorktreeIsolation:
          this.selectedMode === 'swarm' ? this.swarmWorktreeIsolation : undefined,
        writeProposalMode: this.writebackMode === 'off' || this.writeProposalMode || undefined,
      });

      if (res.message) {
        this.activeSession.messages = [...this.activeSession.messages, res.message];
        this.activeRun = null;
        this.stopRunWatchdog();
      } else if (!this.settledRunIds.has(res.runId)) {
        if (this.activeRun && this.activeRun.runId === res.runId) {
          // Merge without wiping live WS status/thinking/deltas already received!
          this.activeRun.sessionId = res.sessionId || this.activeRun.sessionId;
          this.activeRun.mode = res.mode || this.activeRun.mode;
          if (res.planProposal) this.activeRun.planProposal = res.planProposal;
        } else {
          this.activeRun = {
            runId: res.runId,
            sessionId: res.sessionId || this.activeSession.localId,
            mode: res.mode,
            status: res.status,
            detail: '正在启动智能体引擎...',
            thinking: '',
            replyText: '',
            tools: [],
            startedAtMs: Date.now(),
            planProposal: res.planProposal,
          };
          this.startRunWatchdog();
        }
        if (res.sessionId && this.activeSession.localId !== res.sessionId) {
          this.activeSession.localId = res.sessionId;
          this.activeSessionId = res.sessionId;
        }
      }
      this.updateRunButtons();
      this.renderStream();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.activeSession.messages = [
        ...this.activeSession.messages,
        {
          id: `local_err_${Date.now()}`,
          role: 'assistant',
          text: msg,
          isError: true,
          time: new Date().toISOString(),
        },
      ];
      this.renderStream();
      this.store.pushToast('error', '发送失败', msg);
    }
  }

  private async handleCancelRun(): Promise<void> {
    if (!this.workspaceId || !this.activeRun) return;
    try {
      await this.api.cancelRun(this.workspaceId, this.activeRun.runId);
      this.store.pushToast('info', '正在中止任务', `Run ${this.activeRun.runId}`);
    } catch (err) {
      this.store.pushToast('error', '中止失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async handlePlanDecision(
    proposal: PlanProposal,
    action: PlanApprovalAction
  ): Promise<void> {
    if (!this.workspaceId) return;
    const feedback = (this.planFeedbackMap.get(proposal.runId) || '').trim();
    try {
      const res = await this.api.approvePlan(this.workspaceId, proposal.runId, {
        decision: {
          action,
          feedback: feedback || undefined,
        },
      });
      if (this.activeRun && this.activeRun.runId === proposal.runId) {
        this.activeRun.status = res.status;
        if (res.planProposal) {
          this.activeRun.planProposal = res.planProposal;
        } else if (this.activeRun.planProposal) {
          this.activeRun.planProposal = {
            ...this.activeRun.planProposal,
            status: action === 'approve' ? 'approved' : action === 'modify' ? 'modified' : 'rejected',
            userFeedback: feedback || undefined,
          };
        }
      }
      this.renderStream();
      const label =
        action === 'approve' ? '已批准执行计划' : action === 'modify' ? '已提交修改意见' : '已拒绝计划';
      this.store.pushToast('success', label, proposal.goal);
    } catch (err) {
      this.store.pushToast('error', '审批提交失败', err instanceof Error ? err.message : String(err));
    }
  }

  private updateRunButtons(): void {
    const running = Boolean(
      this.activeRun &&
        (this.activeRun.status === 'running' ||
          this.activeRun.status === 'queued' ||
          this.activeRun.status === 'waiting_plan_approval')
    );
    this.stopBtnEl.classList.toggle('hidden', !running);
    this.sendBtnEl.classList.toggle('hidden', running);
  }

  private autoResizeTextarea(): void {
    this.textareaEl.style.height = 'auto';
    const maxH = 180;
    this.textareaEl.style.height = `${Math.min(maxH, Math.max(44, this.textareaEl.scrollHeight))}px`;
  }

  private scrollToBottom(force = false): void {
    if (!force && !this.isPinnedToBottom) return;
    requestAnimationFrame(() => {
      this.streamScrollEl.scrollTop = this.streamScrollEl.scrollHeight;
      this.isPinnedToBottom = true;
      this.jumpBottomBtn.classList.add('hidden');
    });
  }

  private renderSidebar(): void {
    if (!this.workspaceId) {
      replaceContent(
        this.sidebarListEl,
        el('div', { className: 'empty-hint', text: '请先选择工作区' })
      );
      return;
    }
    if (this.loadingSessions && this.sessions.length === 0) {
      replaceContent(this.sidebarListEl, el('div', { className: 'empty-hint', text: '加载会话中...' }));
      return;
    }
    if (this.sessions.length === 0) {
      replaceContent(
        this.sidebarListEl,
        el('div', { className: 'empty-hint', text: '暂无历史会话，点击上方「新建」开始对话。' })
      );
      return;
    }

    const q = this.sessionFilterQuery;
    const filteredSessions = q
      ? this.sessions.filter(
          (s) =>
            (s.title || '').toLowerCase().includes(q) ||
            (s.messages || []).some((m) => (m.text || '').toLowerCase().includes(q))
        )
      : this.sessions;

    if (filteredSessions.length === 0) {
      replaceContent(
        this.sidebarListEl,
        el('div', { className: 'empty-hint', text: `未找到包含「${this.sessionFilterQuery}」的会话` })
      );
      return;
    }

    const items = filteredSessions.map((sess) => {
      const isActive = sess.localId === this.activeSessionId;
      const isRenaming = this.renamingSessionId === sess.localId;

      const renameBtn = el(
        'button',
        {
          className: 'session-del-btn',
          attrs: { type: 'button', 'aria-label': 'Rename session' },
          title: '重命名会话',
          on: {
            click: (ev) => {
              ev.stopPropagation();
              this.renamingSessionId = sess.localId;
              this.renderSidebar();
            },
          },
        },
        svgIcon('edit', 12)
      );

      const delBtn = el(
        'button',
        {
          className: 'session-del-btn',
          attrs: { type: 'button', 'aria-label': 'Delete session' },
          title: '删除整个会话',
          on: {
            click: (ev) => {
              ev.stopPropagation();
              void this.handleDeleteSession(sess.localId);
            },
          },
        },
        svgIcon('trash', 12)
      );

      let titleNode: HTMLElement;
      if (isRenaming) {
        const inputEl = el('input', {
          className: 'session-rename-input',
          attrs: { type: 'text', value: sess.title || '未命名会话' },
          on: {
            click: (ev) => ev.stopPropagation(),
            keydown: (ev: KeyboardEvent) => {
              if (ev.key === 'Enter') {
                ev.preventDefault();
                void this.handleRenameSession(sess.localId, inputEl.value);
              } else if (ev.key === 'Escape') {
                ev.preventDefault();
                this.renamingSessionId = '';
                this.renderSidebar();
              }
            },
            blur: () => {
              if (this.renamingSessionId === sess.localId) {
                void this.handleRenameSession(sess.localId, inputEl.value);
              }
            },
          },
        });
        window.setTimeout(() => {
          inputEl.focus();
          inputEl.select();
        }, 10);
        titleNode = inputEl;
      } else {
        titleNode = el('div', {
          className: 'session-item-title',
          text: sess.title || '未命名会话',
          on: {
            dblclick: (ev) => {
              ev.stopPropagation();
              this.renamingSessionId = sess.localId;
              this.renderSidebar();
            },
          },
        });
      }

      return el(
        'div',
        {
          className: `session-item${isActive ? ' is-active' : ''}`,
          on: { click: () => !isRenaming && void this.selectSession(sess.localId) },
        },
        el(
          'div',
          { className: 'session-item-body' },
          titleNode,
          el(
            'div',
            { className: 'session-item-meta' },
            el('span', { text: `${sess.messages?.length || 0} 条消息` }),
            el('span', { text: formatRelativeTime(sess.updatedAt) })
          )
        ),
        el('div', { className: 'session-item-actions' }, renameBtn, delBtn)
      );
    });

    replaceContent(this.sidebarListEl, ...items);
  }

  private renderToolbar(): void {
    const modeSegment = el(
      'div',
      { className: 'mode-segment', attrs: { role: 'tablist', 'aria-label': 'Execution Mode' } },
      ...MODE_META.map((m) =>
        el(
          'button',
          {
            className: `mode-pill${this.selectedMode === m.id ? ' is-active' : ''}`,
            attrs: { type: 'button', role: 'tab', 'aria-selected': this.selectedMode === m.id },
            title: m.desc,
            on: {
              click: () => {
                this.selectedMode = m.id;
                this.renderToolbar();
                this.renderGoalConfig();
                this.renderSwarmConfig();
              },
            },
          },
          svgIcon(
            m.id === 'direct' ? 'spark' : m.id === 'plan' ? 'plan' : m.id === 'swarm' ? 'layers' : 'target',
            13
          ),
          el('span', { text: m.label })
        )
      )
    );

    const sessionsToggleBtn = el(
      'button',
      {
        className: `glass-chip${this.sessionDrawerOpen ? ' is-active' : ''}`,
        title: '展开/收起当前库会话列表',
        attrs: { type: 'button' },
        on: {
          click: () => {
            this.sessionDrawerOpen = !this.sessionDrawerOpen;
            this.sessionSidebarEl.classList.toggle('is-collapsed', !this.sessionDrawerOpen);
            this.renderToolbar();
          },
        },
      },
      svgIcon('layers', 12),
      el('span', { text: `会话 (${this.sessions.length})` })
    );

    const exportBtn = el(
      'button',
      {
        className: 'btn btn-ghost btn-icon-xs',
        title: '导出当前对话为 Markdown 笔记',
        attrs: { type: 'button', 'aria-label': 'Export markdown' },
        on: { click: () => void this.exportActiveSession() },
      },
      svgIcon('download', 13)
    );

    const copyAllBtn =
      this.activeSession && this.activeSession.messages.length > 0
        ? el(
            'button',
            {
              className: 'btn btn-ghost btn-icon-xs',
              title: '复制整段对话 Markdown',
              attrs: { type: 'button' },
              on: { click: () => void this.copyFullConversation() },
            },
            svgIcon('copy', 13)
          )
        : null;

    const oceanToggleBtn = el(
      'button',
      {
        className: `glass-chip ambient-ocean-pill${this.ambientOceanEnabled ? ' is-active' : ''}`,
        title: this.ambientOceanEnabled
          ? '关闭深水海洋 ASCII 生态背景（俯视字符马赛克：双髻鲨、礁鲨、蝠鲼与鱼群）'
          : '开启深水海洋 ASCII 生态背景（俯视字符马赛克：双髻鲨、礁鲨、蝠鲼与鱼群）',
        attrs: { type: 'button', 'aria-pressed': this.ambientOceanEnabled },
        on: {
          click: () => {
            this.ambientOceanEnabled = !this.ambientOceanEnabled;
            try {
              window.localStorage.setItem('synapse:ambient-ocean', this.ambientOceanEnabled ? '1' : '0');
            } catch {
              // ignore storage errors
            }
            this.ambientOcean.setEnabled(this.ambientOceanEnabled);
            this.renderToolbar();
          },
        },
      },
      svgIcon('waves', 12),
      el('span', { text: '海洋生态' })
    );

    const autoFleetToggleBtn = el(
      'button',
      {
        className: `glass-chip${this.autoFleetDispatch ? ' is-active' : ''}`,
        title: '开启后，输入多步骤复杂任务会自动拆分为多 Agent 协同并切换到画布查看',
        attrs: { type: 'button' },
        on: {
          click: () => {
            this.autoFleetDispatch = !this.autoFleetDispatch;
            try {
              window.localStorage.setItem('synapse:auto-fleet', this.autoFleetDispatch ? '1' : '0');
            } catch {
              // ignore storage errors
            }
            this.renderToolbar();
          },
        },
      },
      svgIcon('radar', 12),
      el('span', { text: this.autoFleetDispatch ? '自动多 Agent: 开' : '自动多 Agent: 关' })
    );

    this.updateContextMeter();

    replaceContent(
      this.modeBarEl,
      el('div', { className: 'inline-row' }, sessionsToggleBtn, modeSegment, autoFleetToggleBtn),
      el('div', { className: 'toolbar-right-group' }, oceanToggleBtn, this.contextMeterEl, exportBtn, copyAllBtn)
    );
  }

  private updateContextMeter(): void {
    const msgs = this.activeSession?.messages || [];
    const totalChars = msgs.reduce((acc, m) => acc + (m.text || '').length + (m.thinking || '').length, 0);
    const estTokens = Math.round(totalChars / 3);
    const label =
      estTokens >= 1000 ? `~${(estTokens / 1000).toFixed(1)}k tok` : `${estTokens} tok`;
    this.contextMeterEl.classList.toggle('is-warn', estTokens >= 16000 && estTokens < 48000);
    this.contextMeterEl.classList.toggle('is-high', estTokens >= 48000);
    this.contextMeterEl.title =
      msgs.length > 2
        ? `当前会话估算上下文：~${estTokens.toLocaleString()} tokens（${msgs.length} 条消息）· 点击一键执行 /compact 压缩`
        : `当前会话估算上下文：~${estTokens.toLocaleString()} tokens · 点击查看 /status 体检`;
    replaceContent(
      this.contextMeterEl,
      svgIcon('activity', 12),
      el('span', { text: label })
    );
  }

  private renderSwarmConfig(): void {
    if (this.selectedMode !== 'swarm') {
      this.swarmConfigEl.classList.add('hidden');
      return;
    }
    this.swarmConfigEl.classList.remove('hidden');

    const strategies: Array<{ id: SwarmStrategy; label: string; desc: string }> = [
      { id: 'decompose', label: 'DAG 智能拆解', desc: '自动拆分依赖图并指派专职角色' },
      { id: 'fanout', label: '多引擎 PK (Fan-out)', desc: '同一任务并行分发给多个引擎横向对比' },
      { id: 'bots', label: '多助手协同', desc: '调度多个专职助手并行处理' },
    ];

    const strategyBtns = strategies.map((s) =>
      el('button', {
        className: `glass-chip${this.swarmStrategy === s.id ? ' is-active' : ''}`,
        text: s.label,
        title: s.desc,
        attrs: { type: 'button' },
        on: {
          click: () => {
            this.swarmStrategy = s.id;
            this.renderSwarmConfig();
          },
        },
      })
    );

    const worktreeBtn = el(
      'button',
      {
        className: `glass-chip${this.swarmWorktreeIsolation ? ' is-active' : ''}`,
        title: '在 Git 仓库中为每个 Worker 创建独立 git worktree 沙箱，改动自动汇入 Diff 提案审阅',
        attrs: { type: 'button' },
        on: {
          click: () => {
            this.swarmWorktreeIsolation = !this.swarmWorktreeIsolation;
            this.renderSwarmConfig();
          },
        },
      },
      svgIcon('shield', 12),
      el('span', { text: this.swarmWorktreeIsolation ? 'Git Worktree 隔离: 开' : 'Git Worktree 隔离: 关' })
    );

    const concInput = el('input', {
      className: 'text-input input-xs',
      attrs: { type: 'number', min: 1, max: 4, value: this.swarmMaxConcurrency },
      on: {
        change: (ev) => {
          const v = Number((ev.target as HTMLInputElement).value);
          if (Number.isFinite(v) && v >= 1 && v <= 4) {
            this.swarmMaxConcurrency = Math.floor(v);
          }
        },
      },
    });

    let detailRow: HTMLElement | null = null;
    if (this.swarmStrategy === 'fanout') {
      const engineOptions: Array<{ id: SwarmEngineMode; label: string }> = [
        { id: 'agy', label: 'Antigravity' },
        { id: 'claude', label: 'Claude Code' },
        { id: 'codex', label: 'Codex' },
        { id: 'api', label: 'API Model' },
      ];
      detailRow = el(
        'div',
        { className: 'swarm-config-subrow' },
        el('span', { className: 'muted-xs', text: '参与引擎 (多选):' }),
        ...engineOptions.map((eng) => {
          const active = this.swarmEngines.includes(eng.id);
          return el('button', {
            className: `glass-chip${active ? ' is-active' : ''}`,
            text: eng.label,
            attrs: { type: 'button' },
            on: {
              click: () => {
                if (active && this.swarmEngines.length > 1) {
                  this.swarmEngines = this.swarmEngines.filter((x) => x !== eng.id);
                } else if (!active) {
                  this.swarmEngines = [...this.swarmEngines, eng.id];
                }
                this.renderSwarmConfig();
              },
            },
          });
        })
      );
    } else if (this.swarmStrategy === 'bots') {
      const botList = this.bots.length > 0 ? this.bots : [];
      detailRow = el(
        'div',
        { className: 'swarm-config-subrow' },
        el('span', {
          className: 'muted-xs',
          text: botList.length > 0 ? '协同 Bot (留空则自动全选专职 Bot):' : '尚未配置自定义 Bot，将自动以双角色协同运行',
        }),
        ...botList.slice(0, 8).map((b) => {
          const active = this.swarmBotIds.includes(b.id);
          return el('button', {
            className: `glass-chip${active ? ' is-active' : ''}`,
            text: b.name,
            title: b.description || b.id,
            attrs: { type: 'button' },
            on: {
              click: () => {
                if (active) {
                  this.swarmBotIds = this.swarmBotIds.filter((x) => x !== b.id);
                } else {
                  this.swarmBotIds = [...this.swarmBotIds, b.id];
                }
                this.renderSwarmConfig();
              },
            },
          });
        })
      );
    }

    replaceContent(
      this.swarmConfigEl,
      el(
        'div',
        { className: 'swarm-config-row' },
        el('span', { className: 'muted-xs', text: '协同策略:' }),
        ...strategyBtns,
        worktreeBtn,
        el('label', { className: 'inline-row muted-xs' }, el('span', { text: '并发:' }), concInput),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-xs',
            title: '切到独立的多 Agent 协同指挥台，支持 Coordinator 自动唤醒、Agent 间通信与分屏实时盯盘',
            attrs: { type: 'button' },
            on: { click: () => this.store.setActiveTab('fleet') },
          },
          svgIcon('layers', 12),
          el('span', { text: '打开协同指挥台 ->' })
        )
      ),
      detailRow
    );
  }

  private renderGoalConfig(): void {
    if (this.selectedMode !== 'goal') {
      this.goalConfigEl.classList.add('hidden');
      return;
    }
    this.goalConfigEl.classList.remove('hidden');

    const maxIterInput = el('input', {
      className: 'text-input input-xs',
      attrs: { type: 'number', min: 1, max: 20, value: this.goalMaxIterations },
      on: {
        change: (ev) => {
          const v = Number((ev.target as HTMLInputElement).value);
          if (Number.isFinite(v) && v >= 1 && v <= 20) {
            this.goalMaxIterations = v;
          }
        },
      },
    });

    const addCriterionBtn = el(
      'button',
      {
        className: 'btn btn-secondary btn-sm',
        attrs: { type: 'button' },
        on: {
          click: () => {
            this.goalCriteria = [
              ...this.goalCriteria,
              {
                id: `crit_${Date.now()}_${this.goalCriteria.length + 1}`,
                label: `验收条件 ${this.goalCriteria.length + 1}`,
                kind: 'file_exists',
                targetPath: '',
                expected: '',
              },
            ];
            this.renderGoalConfig();
          },
        },
      },
      svgIcon('plus', 13),
      el('span', { text: '添加验收条件' })
    );

    const criteriaRows = this.goalCriteria.map((crit, idx) => {
      const kindSelect = el('select', {
        className: 'select-input select-sm',
        on: {
          change: (ev) => {
            crit.kind = (ev.target as HTMLSelectElement).value as GoalCheckCriterion['kind'];
            this.renderGoalConfig();
          },
        },
      });
      for (const [k, label] of [
        ['file_exists', '文件存在'],
        ['contains_text', '包含文本'],
        ['regex', '正则匹配'],
        ['command', '命令返回 0'],
        ['custom', '自定义标准'],
      ]) {
        kindSelect.appendChild(el('option', { text: label, attrs: { value: k } }));
      }
      kindSelect.value = crit.kind;

      const labelInput = el('input', {
        className: 'text-input input-sm',
        attrs: { type: 'text', value: crit.label, placeholder: '验收项名称' },
        on: {
          input: (ev) => {
            crit.label = (ev.target as HTMLInputElement).value;
          },
        },
      });

      const targetOrCmd =
        crit.kind === 'command'
          ? el('input', {
              className: 'text-input input-sm',
              attrs: {
                type: 'text',
                value: crit.command || '',
                placeholder: '验证命令 (如 npm test)',
              },
              on: {
                input: (ev) => {
                  crit.command = (ev.target as HTMLInputElement).value;
                },
              },
            })
          : el('input', {
              className: 'text-input input-sm',
              attrs: {
                type: 'text',
                value: crit.targetPath || '',
                placeholder: '目标文件相对路径',
              },
              on: {
                input: (ev) => {
                  crit.targetPath = (ev.target as HTMLInputElement).value;
                },
              },
            });

      const expectedInput =
        crit.kind === 'contains_text' || crit.kind === 'regex' || crit.kind === 'custom'
          ? el('input', {
              className: 'text-input input-sm',
              attrs: {
                type: 'text',
                value: crit.expected || '',
                placeholder: crit.kind === 'regex' ? '正则表达式' : '期望内容 / 验收标准',
              },
              on: {
                input: (ev) => {
                  crit.expected = (ev.target as HTMLInputElement).value;
                },
              },
            })
          : null;

      const rmBtn = el(
        'button',
        {
          className: 'btn btn-ghost btn-icon',
          attrs: { type: 'button', 'aria-label': 'Remove criterion' },
          on: {
            click: () => {
              this.goalCriteria = this.goalCriteria.filter((_, i) => i !== idx);
              this.renderGoalConfig();
            },
          },
        },
        svgIcon('close', 14)
      );

      return el(
        'div',
        { className: 'goal-criterion-row' },
        labelInput,
        kindSelect,
        targetOrCmd,
        expectedInput,
        rmBtn
      );
    });

    replaceContent(
      this.goalConfigEl,
      el(
        'div',
        { className: 'goal-config-header' },
        el(
          'div',
          { className: 'goal-config-title' },
          svgIcon('target', 14),
          el('span', { text: 'Goal 模式参数' })
        ),
        el(
          'div',
          { className: 'goal-config-controls' },
          el('label', { className: 'inline-field' }, el('span', { text: '最大迭代轮次' }), maxIterInput),
          addCriterionBtn
        )
      ),
      criteriaRows.length > 0
        ? el('div', { className: 'goal-criteria-list' }, ...criteriaRows)
        : el('div', {
            className: 'goal-criteria-hint',
            text: '可选：添加结构化验收条件，每轮迭代自动生成快照并在检查失败时支持回滚。',
          })
    );
  }

  private renderAttachmentStrip(): void {
    if (this.pendingAttachments.length === 0) {
      this.attachmentStripEl.classList.add('hidden');
      replaceContent(this.attachmentStripEl);
      return;
    }
    this.attachmentStripEl.classList.remove('hidden');

    const chips = this.pendingAttachments.map((item, idx) =>
      el(
        'div',
        { className: 'attachment-chip' },
        el('img', {
          className: 'attachment-thumb',
          attrs: { src: item.previewUrl, alt: item.attachment.name },
          on: { click: () => openLightbox(item.previewUrl, item.attachment.name) },
        }),
        el(
          'div',
          { className: 'attachment-meta' },
          el('span', { className: 'attachment-name', text: item.attachment.name }),
          el('span', { className: 'attachment-size', text: formatBytes(item.attachment.sizeBytes) })
        ),
        el(
          'button',
          {
            className: 'attachment-remove-btn',
            attrs: { type: 'button', 'aria-label': 'Remove attachment' },
            on: {
              click: () => {
                this.pendingAttachments = this.pendingAttachments.filter((_, i) => i !== idx);
                this.renderAttachmentStrip();
              },
            },
          },
          svgIcon('close', 12)
        )
      )
    );

    replaceContent(this.attachmentStripEl, ...chips);
  }

  private renderThinkingBlock(key: string, thinkingText: string): HTMLElement {
    const isExpanded = this.expandedThinkingIds.has(key);
    const toggleBtn = el(
      'button',
      {
        className: 'thinking-toggle-btn',
        attrs: { type: 'button', 'aria-expanded': isExpanded },
        on: {
          click: () => {
            if (this.expandedThinkingIds.has(key)) {
              this.expandedThinkingIds.delete(key);
            } else {
              this.expandedThinkingIds.add(key);
            }
            this.renderStream();
          },
        },
      },
      svgIcon(isExpanded ? 'chevronDown' : 'chevronRight', 14),
      svgIcon('brain', 14),
      el('span', { text: `思考过程 (${thinkingText.length} 字符)` })
    );

    const body = isExpanded
      ? el('div', { className: 'thinking-body' }, el('pre', { className: 'thinking-pre', text: thinkingText }))
      : null;

    return el('div', { className: `thinking-panel${isExpanded ? ' is-expanded' : ''}` }, toggleBtn, body);
  }

  private renderPlanCard(proposal: PlanProposal): HTMLElement {
    const statusLabels: Record<PlanProposal['status'], string> = {
      pending_approval: '待审批',
      approved: '已批准',
      modified: '已修改',
      rejected: '已拒绝',
      executing: '执行中',
      completed: '已完成',
      failed: '执行失败',
    };

    const stepEls = (proposal.steps || []).map((step, i) =>
      el(
        'div',
        { className: 'plan-step-card' },
        el(
          'div',
          { className: 'plan-step-head' },
          el('span', { className: 'plan-step-index', text: `${i + 1}` }),
          el('strong', { className: 'plan-step-title', text: step.title }),
          el('span', { className: `pill pill-op`, text: step.operation }),
          el('span', { className: `pill pill-risk-${step.estimatedRisk}`, text: `风险: ${step.estimatedRisk}` })
        ),
        step.description ? el('div', { className: 'plan-step-desc', text: step.description }) : null,
        step.targetFiles?.length
          ? el(
              'div',
              { className: 'chip-row' },
              ...step.targetFiles.map((f) => el('code', { className: 'file-chip', text: f }))
            )
          : null
      )
    );

    const affectedBlock =
      proposal.affectedFiles && proposal.affectedFiles.length > 0
        ? el(
            'div',
            { className: 'plan-subblock' },
            el('div', { className: 'plan-sublabel', text: '涉及文件' }),
            el(
              'div',
              { className: 'chip-row' },
              ...proposal.affectedFiles.map((f) => el('code', { className: 'file-chip', text: f }))
            )
          )
        : null;

    const risksBlock =
      proposal.risks && proposal.risks.length > 0
        ? el(
            'div',
            { className: 'plan-subblock' },
            el('div', { className: 'plan-sublabel', text: '潜在风险' }),
            el(
              'ul',
              { className: 'plan-risk-list' },
              ...proposal.risks.map((r) => el('li', { text: r }))
            )
          )
        : null;

    const isPending = proposal.status === 'pending_approval';
    let controls: HTMLElement | null = null;
    if (isPending) {
      const feedbackArea = el('textarea', {
        className: 'plan-feedback-input',
        attrs: {
          rows: 2,
          placeholder: '可选：补充修改意见或约束说明（选择「修改计划」时生效）',
        },
      });
      feedbackArea.value = this.planFeedbackMap.get(proposal.runId) || '';
      feedbackArea.addEventListener('input', () => {
        this.planFeedbackMap.set(proposal.runId, feedbackArea.value);
      });

      controls = el(
        'div',
        { className: 'plan-approval-controls' },
        feedbackArea,
        el(
          'div',
          { className: 'plan-btn-row' },
          el(
            'button',
            {
              className: 'btn btn-primary btn-sm',
              attrs: { type: 'button' },
              on: { click: () => void this.handlePlanDecision(proposal, 'approve') },
            },
            svgIcon('check', 14),
            el('span', { text: '批准执行' })
          ),
          el(
            'button',
            {
              className: 'btn btn-secondary btn-sm',
              attrs: { type: 'button' },
              on: { click: () => void this.handlePlanDecision(proposal, 'modify') },
            },
            svgIcon('edit', 14),
            el('span', { text: '修改计划' })
          ),
          el(
            'button',
            {
              className: 'btn btn-danger btn-sm',
              attrs: { type: 'button' },
              on: { click: () => void this.handlePlanDecision(proposal, 'reject') },
            },
            svgIcon('close', 14),
            el('span', { text: '拒绝' })
          )
        )
      );
    }

    return el(
      'div',
      { className: 'orchestrator-card plan-card' },
      el(
        'div',
        { className: 'orch-card-header' },
        el('div', { className: 'orch-title' }, svgIcon('plan', 15), el('span', { text: 'Plan 审批提案' })),
        el('span', { className: `status-pill status-${proposal.status}`, text: statusLabels[proposal.status] || proposal.status })
      ),
      el('div', { className: 'plan-goal', text: proposal.goal }),
      proposal.summary ? el('div', { className: 'plan-summary', text: proposal.summary }) : null,
      el('div', { className: 'plan-steps-list' }, ...stepEls),
      affectedBlock,
      risksBlock,
      proposal.userFeedback
        ? el('div', { className: 'plan-user-feedback', text: `用户反馈: ${proposal.userFeedback}` })
        : null,
      controls
    );
  }

  private renderSwarmBoard(swarm: SwarmRunState): HTMLElement {
    const doneCount = swarm.workers.filter((w) => w.status === 'completed').length;
    const blockedCount = swarm.workers.filter((w) => w.status === 'blocked').length;
    const strategyLabel =
      swarm.strategy === 'fanout'
        ? '多引擎 PK'
        : swarm.strategy === 'bots'
        ? '多 Bot 协同'
        : 'DAG 拆解';

    const formatWorkerDur = (ms?: number): string => {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
      return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
    };

    const workerCards = swarm.workers.map((w: SwarmWorkerUpdate) => {
      const metaChips: Array<HTMLElement | null> = [
        w.engineMode ? el('span', { className: 'pill pill-subtle', text: w.engineMode.toUpperCase() }) : null,
        w.botName ? el('span', { className: 'pill pill-subtle', text: w.botName }) : null,
        w.worktreeBranch ? el('span', { className: 'pill pill-worktree', text: w.worktreeBranch }) : null,
        w.durationMs !== undefined ? el('span', { className: 'muted-xs', text: formatWorkerDur(w.durationMs) }) : null,
      ];
      const hasMeta = metaChips.some(Boolean);
      const proposalCount = w.proposalIds?.length || 0;

      return el(
        'div',
        { className: `swarm-worker-card worker-${w.status}` },
        el(
          'div',
          { className: 'swarm-worker-head' },
          el('strong', { text: w.role || w.workerId }),
          el('span', { className: `status-pill status-${w.status}`, text: w.status })
        ),
        hasMeta ? el('div', { className: 'swarm-meta-row' }, ...metaChips) : null,
        w.dependsOn?.length
          ? el(
              'div',
              { className: 'swarm-dep-row muted-xs' },
              el('span', { text: `前置依赖: ${w.dependsOn.join(', ')}` })
            )
          : null,
        w.objective ? el('div', { className: 'swarm-worker-obj', text: w.objective }) : null,
        w.writeFiles?.length
          ? el(
              'div',
              { className: 'chip-row' },
              ...w.writeFiles.map((f) => el('code', { className: 'file-chip', text: f }))
            )
          : null,
        proposalCount > 0
          ? el(
              'button',
              {
                className: 'btn btn-ghost btn-xs swarm-proposal-jump',
                attrs: { type: 'button' },
                on: { click: () => this.store.setActiveTab('proposals') },
              },
              svgIcon('diff', 12),
              el('span', { text: `查看 ${proposalCount} 条 Diff 提案` })
            )
          : null,
        w.progress ? el('div', { className: 'swarm-worker-progress', text: w.progress }) : null,
        w.outputSummary
          ? el('div', { className: 'swarm-worker-summary', text: w.outputSummary })
          : null,
        w.error ? el('div', { className: 'swarm-worker-error', text: w.error }) : null
      );
    });

    const blackboardBlock =
      swarm.sharedNotes && swarm.sharedNotes.length > 0
        ? el(
            'details',
            { className: 'swarm-blackboard' },
            el('summary', {
              className: 'swarm-blackboard-summary',
              text: `共享黑板 (${swarm.sharedNotes.length} 条上游发现)`,
            }),
            el(
              'div',
              { className: 'swarm-blackboard-list' },
              ...swarm.sharedNotes.map((n) =>
                el(
                  'div',
                  { className: 'swarm-blackboard-item' },
                  el('strong', { text: `${n.role} (${n.workerId}): ` }),
                  el('span', { text: n.summary })
                )
              )
            )
          )
        : null;

    const synthesisBlock = swarm.synthesis
      ? (() => {
          const box = el('div', { className: 'swarm-synthesis' });
          box.appendChild(el('div', { className: 'plan-sublabel', text: 'Swarm 汇总输出' }));
          const md = el('div', { className: 'md-content' });
          md.appendChild(renderMarkdown(swarm.synthesis));
          box.appendChild(md);
          return box;
        })()
      : null;

    return el(
      'div',
      { className: 'orchestrator-card swarm-card' },
      el(
        'div',
        { className: 'orch-card-header' },
        el(
          'div',
          { className: 'orch-title' },
          svgIcon('layers', 15),
          el('span', {
            text: `Swarm 并行看板 (${doneCount}/${swarm.workers.length}${blockedCount > 0 ? ` · ${blockedCount} 阻塞` : ''})`,
          }),
          el('span', { className: 'pill pill-subtle', text: strategyLabel }),
          swarm.worktreeIsolated
            ? el('span', { className: 'pill pill-worktree', text: 'Git Worktree 隔离' })
            : null
        ),
        el('span', { className: `status-pill status-${swarm.status}`, text: swarm.status })
      ),
      el('div', { className: 'swarm-grid' }, ...workerCards),
      blackboardBlock,
      synthesisBlock
    );
  }

  private renderGoalTracker(goal: GoalRunState): HTMLElement {
    const iterCards = (goal.iterations || []).map((rec: GoalIterationRecord) =>
      el(
        'div',
        { className: `goal-iter-card${rec.passed ? ' is-passed' : ''}${rec.rolledBack ? ' is-rolledback' : ''}` },
        el(
          'div',
          { className: 'goal-iter-head' },
          el('strong', { text: `迭代 #${rec.iteration} / ${rec.maxIterations}` }),
          el(
            'div',
            { className: 'goal-iter-badges' },
            rec.snapshotId
              ? el('span', { className: 'pill pill-snapshot', text: `快照 ${rec.snapshotId.slice(0, 12)}` })
              : null,
            el('span', {
              className: `status-pill ${rec.passed ? 'status-completed' : 'status-failed'}`,
              text: rec.passed ? '验收通过' : '存在缺陷',
            })
          )
        ),
        rec.planSummary ? el('div', { className: 'goal-iter-summary', text: rec.planSummary }) : null,
        rec.rolledBack
          ? el(
              'div',
              { className: 'rollback-notice' },
              svgIcon('rollback', 14),
              el('span', { text: '本轮修改未通过验收检查，已触发时光机快照回滚保护。' })
            )
          : null,
        rec.checks?.length
          ? el(
              'div',
              { className: 'check-pill-row' },
              ...rec.checks.map((chk) =>
                el(
                  'span',
                  {
                    className: `check-pill ${chk.passed ? 'check-pass' : 'check-fail'}`,
                    title: chk.detail,
                  },
                  svgIcon(chk.passed ? 'check' : 'close', 12),
                  el('span', { text: chk.label })
                )
              )
            )
          : null,
        rec.modifiedFiles?.length
          ? el(
              'div',
              { className: 'chip-row' },
              ...rec.modifiedFiles.map((f) => el('code', { className: 'file-chip', text: f }))
            )
          : null,
        rec.remainingDefects?.length
          ? el(
              'ul',
              { className: 'plan-risk-list' },
              ...rec.remainingDefects.map((d) => el('li', { text: d }))
            )
          : null
      )
    );

    return el(
      'div',
      { className: 'orchestrator-card goal-card' },
      el(
        'div',
        { className: 'orch-card-header' },
        el(
          'div',
          { className: 'orch-title' },
          svgIcon('target', 15),
          el('span', { text: `Goal 迭代追踪 (${goal.currentIteration}/${goal.maxIterations})` })
        ),
        el('span', {
          className: `status-pill ${goal.converged ? 'status-completed' : 'status-running'}`,
          text: goal.converged ? '已收敛达成' : '迭代收敛中',
        })
      ),
      el('div', { className: 'goal-iter-list' }, ...iterCards),
      goal.finalSummary ? el('div', { className: 'plan-summary', text: goal.finalSummary }) : null
    );
  }

  private renderImageRow(images: ChatImageAttachment[]): HTMLElement {
    return el(
      'div',
      { className: 'bubble-image-row' },
      ...images.map((img) => {
        const src = this.api.resolveImagePreviewUrl(img);
        if (!src) {
          return el('span', { className: 'file-chip', text: img.name || img.relPath });
        }
        return el(
          'button',
          {
            className: 'bubble-image-btn',
            attrs: { type: 'button', 'aria-label': `Preview ${img.name}` },
            on: { click: () => openLightbox(src, img.name) },
          },
          el('img', {
            className: 'bubble-image-thumb',
            attrs: { src, alt: img.name },
          })
        );
      })
    );
  }

  private renderMessageBubble(msg: ChatMessage, idx: number): HTMLElement {
    const msgId = msg.id || `idx_${idx}`;
    const isUser = msg.role === 'user';

    const copyBtn = el(
      'button',
      {
        className: 'bubble-action-btn',
        attrs: { type: 'button', 'aria-label': 'Copy message' },
        title: '复制消息内容',
      },
      svgIcon('copy', 13)
    );
    copyBtn.addEventListener('click', () => {
      void copyToClipboard(msg.text || '').then((ok) => {
        if (!ok) return;
        copyBtn.replaceChildren(svgIcon('check', 13));
        window.setTimeout(() => copyBtn.replaceChildren(svgIcon('copy', 13)), 1400);
      });
    });

    const delBtn = el(
      'button',
      {
        className: 'bubble-action-btn bubble-action-danger',
        attrs: { type: 'button', 'aria-label': 'Delete message' },
        title: '删除此条消息',
        on: { click: () => void this.handleDeleteMessage(msgId, idx) },
      },
      svgIcon('trash', 13)
    );

    const header = el(
      'div',
      { className: 'bubble-header' },
      el(
        'div',
        { className: 'bubble-meta-left' },
        el('span', {
          className: `bubble-role-badge ${isUser ? 'role-user' : 'role-assistant'}`,
          text: isUser ? '我' : msg.botName || (msg.author && msg.author !== 'Synapse Agent' ? msg.author : 'VeloSwarm'),
        }),
        msg.mode ? el('span', { className: 'pill pill-subtle', text: msg.mode }) : null,
        msg.engineTag ? el('span', { className: 'pill pill-subtle', text: msg.engineTag }) : null,
        msg.time ? el('span', { className: 'bubble-time', text: formatRelativeTime(msg.time) }) : null,
        msg.durationMs ? el('span', { className: 'bubble-time', text: `${(msg.durationMs / 1000).toFixed(1)}s` }) : null
      ),
      el(
        'div',
        { className: 'bubble-actions' },
        isUser && msg.text
          ? el(
              'button',
              {
                className: 'bubble-action-btn',
                title: '载入输入框编辑并重发',
                attrs: { type: 'button', 'aria-label': 'Edit and resend' },
                on: {
                  click: () => {
                    const clean = (msg.text || '').replace(/^\[已附加工作区笔记：[^\]]+\]\s*\n+/, '');
                    this.textareaEl.value = clean;
                    this.composerValue = clean;
                    this.saveDraftForWorkspace();
                    this.autoResizeTextarea();
                    this.updateSlashHintBar();
                    this.textareaEl.focus();
                    this.textareaEl.setSelectionRange(clean.length, clean.length);
                  },
                },
              },
              svgIcon('edit', 13)
            )
          : null,
        !isUser
          ? el(
              'button',
              {
                className: 'bubble-action-btn',
                title: '重新生成回复',
                attrs: { type: 'button', 'aria-label': 'Regenerate reply' },
                on: { click: () => void this.handleRegenerateFromIndex(idx) },
              },
              svgIcon('refresh', 13)
            )
          : null,
        copyBtn,
        delBtn
      )
    );

    const body = el('div', { className: 'bubble-body md-content' });
    if (msg.text) {
      body.appendChild(renderMarkdown(msg.text));
    }

    const slashActions = this.localSlashActions.get(msgId);
    const actionsRow =
      slashActions && slashActions.length > 0
        ? el(
            'div',
            { className: 'slash-card-actions' },
            ...slashActions.map((act) =>
              el(
                'button',
                {
                  className: `slash-action-pill is-${act.variant || 'secondary'}`,
                  attrs: { type: 'button' },
                  on: { click: () => void act.run() },
                },
                svgIcon(act.icon, 12),
                el('span', { text: act.label })
              )
            )
          )
        : null;

    return el(
      'article',
      { className: `chat-bubble ${isUser ? 'is-user' : 'is-assistant'}${msg.isError ? ' is-error' : ''}` },
      header,
      msg.thinking ? this.renderThinkingBlock(`msg_${msgId}`, msg.thinking) : null,
      msg.planProposal ? this.renderPlanCard(msg.planProposal) : null,
      msg.swarmState ? this.renderSwarmBoard(msg.swarmState) : null,
      msg.goalState ? this.renderGoalTracker(msg.goalState) : null,
      msg.fleetLaunch ? this.renderFleetLaunchCard(msg.fleetLaunch) : null,
      msg.images && msg.images.length > 0 ? this.renderImageRow(msg.images) : null,
      body,
      actionsRow
    );
  }

  private renderFleetLaunchCard(launch: ChatFleetLaunchMeta): HTMLElement {
    const strategyText =
      launch.strategy === 'coordinator'
        ? '总控自主编排'
        : launch.strategy === 'role-squad'
          ? '多角色分工小队'
          : launch.strategy === 'fanout'
            ? '多引擎并行'
            : launch.strategy;
    return el(
      'div',
      { className: 'chat-fleet-launch-card' },
      el(
        'div',
        { className: 'chat-fleet-launch-head' },
        el(
          'div',
          { className: 'chat-fleet-launch-title' },
          svgIcon('layers', 14),
          el('strong', { text: `已启动协同舰队 · ${launch.title}` })
        ),
        el(
          'button',
          {
            className: 'btn btn-primary btn-xs',
            attrs: { type: 'button' },
            on: {
              click: () => {
                window.dispatchEvent(
                  new CustomEvent('synapse:open-fleet-run', {
                    detail: { runId: launch.runId },
                  })
                );
              },
            },
          },
          svgIcon('externalLink', 12),
          el('span', { text: '前往协同画布查看' })
        )
      ),
      el(
        'div',
        { className: 'chat-fleet-launch-meta' },
        el('span', { className: 'chat-fleet-launch-pill', text: strategyText }),
        el('span', { className: 'chat-fleet-launch-pill', text: `${launch.workerCount} 个初始节点` }),
        launch.lockedEngineLabel || launch.lockedEngineMode
          ? el('span', {
              className: 'chat-fleet-launch-pill is-locked',
              text: `全队锁定模型: ${launch.lockedEngineLabel || launch.lockedEngineMode}`,
            })
          : null,
        launch.requireBlueprintConfirm
          ? el('span', {
              className: 'chat-fleet-launch-pill is-warn',
              text: '待确认编队方案',
            })
          : null
      )
    );
  }

  private renderLiveRunBubble(run: ActiveRunTracker): HTMLElement {
    const elapsedSec = ((Date.now() - run.startedAtMs) / 1000).toFixed(1);
    const activeEngine = run.engineLabel || this.resolveCurrentEngineDisplayTag();
    const body = el('div', { className: 'bubble-body md-content' });
    if (run.replyText) {
      body.appendChild(renderMarkdown(run.replyText));
    } else if (!run.planProposal && !run.swarmState && !run.goalState) {
      body.appendChild(
        el(
          'div',
          { className: 'streaming-placeholder' },
          el(
            'div',
            { className: 'streaming-status-row' },
            el('span', { className: 'streaming-pulse-dots' }, el('i'), el('i'), el('i')),
            el('span', { text: run.detail || '智能体正在启动并准备回复...' }),
            el('span', { className: 'live-elapsed-sec', text: `${elapsedSec}s` })
          ),
          el('div', {
            className: `live-slow-hint${Date.now() - run.startedAtMs >= 8000 ? '' : ' hidden'}`,
            text: '本地 CLI 引擎首次握手或深度推理约需 10-20 秒；如需秒回可随时输入 /model api 切换直连 API',
          })
        )
      );
    }

    const toolsBlock =
      run.tools.length > 0
        ? el(
            'div',
            { className: 'live-tools-strip' },
            ...run.tools.map((t) =>
              el(
                'div',
                { className: 'live-tool-item' },
                el('span', { className: 'pill pill-op', text: t.tool }),
                el('span', { text: t.summary }),
                t.targetPath ? el('code', { className: 'file-chip', text: t.targetPath }) : null
              )
            )
          )
        : null;

    return el(
      'article',
      { className: 'chat-bubble is-assistant is-streaming' },
      el(
        'div',
        { className: 'bubble-header' },
        el(
          'div',
          { className: 'bubble-meta-left' },
          el('span', { className: 'bubble-role-badge role-assistant', text: 'VeloSwarm' }),
          el('span', { className: 'pill pill-subtle', text: run.mode }),
          el('span', { className: 'pill pill-subtle', text: activeEngine }),
          el('span', { className: `status-pill status-${run.status}`, text: run.status }),
          el('span', { className: 'bubble-time live-elapsed-sec', text: `${elapsedSec}s` })
        )
      ),
      run.thinking ? this.renderThinkingBlock(`run_${run.runId}`, run.thinking) : null,
      toolsBlock,
      run.planProposal ? this.renderPlanCard(run.planProposal) : null,
      run.swarmState ? this.renderSwarmBoard(run.swarmState) : null,
      run.goalState ? this.renderGoalTracker(run.goalState) : null,
      body
    );
  }

  private renderStream(): void {
    this.updateContextMeter();
    const nodes: HTMLElement[] = [];

    if (!this.workspaceId) {
      nodes.push(
        el(
          'div',
          { className: 'vs-empty-state' },
          el('div', { className: 'vs-empty-icon' }, svgIcon('chat', 28)),
          el('h3', { className: 'vs-empty-title', text: t('empty.chat.title') }),
          el('p', {
            className: 'vs-empty-desc',
            text: t('empty.chat.desc'),
          }),
          el(
            'div',
            { className: 'vs-empty-actions' },
            el(
              'button',
              {
                className: 'btn btn-primary btn-sm',
                attrs: { type: 'button' },
                on: { click: () => window.dispatchEvent(new CustomEvent('synapse:pick-workspace')) },
              },
              svgIcon('folder', 13),
              el('span', { text: getLocale() === 'en-US' ? 'Open Local Workspace' : '挂载本地工作区' })
            )
          )
        )
      );
    } else if (!this.activeSession && !this.activeRun && this.sessionLoadError && this.sessions.length === 0) {
      nodes.push(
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
    } else if ((!this.activeSession || this.activeSession.messages.length === 0) && !this.activeRun) {
      const ws = this.store.getActiveWorkspace();
      const wsSettings = this.store.getState().workspaceSettings;
      const engineLabel = wsSettings?.engineMode === 'api'
        ? `API · ${wsSettings.apiModel || 'Custom'}`
        : (wsSettings?.engineMode || 'agy').toUpperCase();
      const starters = (
        wsSettings?.starterPrompts ||
        [
          '总结当前工作区近期核心文档并提炼待办事项',
          '基于当前知识库结构，用 Plan 模式制定整理方案',
          '梳理核心项目进展，并用 Swarm 模式并行汇总要点',
          '检索知识库中关键概念并给出双链优化建议',
        ].join('\n')
      )
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 4);
      const icons: Array<'spark' | 'plan' | 'layers' | 'target'> = ['spark', 'plan', 'layers', 'target'];

      const quickSlashes = ['/plan', '/swarm', '/goal', '/grill-me', '/compact', '/doctor', '/mcp', '/help'];
      this.lastWelcomeWsName = ws?.name || '';

      const rawAgentName = wsSettings?.agentName?.trim() || '';
      const displayAgentName =
        !rawAgentName || rawAgentName === 'Synapse Bridge' || rawAgentName === 'Synapse Agent'
          ? 'VeloSwarm'
          : rawAgentName;

      const toggleWelcome = () => {
        this.welcomeExpanded = !this.welcomeExpanded;
        try {
          localStorage.setItem('veloswarm_chat_welcome_expanded', this.welcomeExpanded ? '1' : '0');
        } catch {
          // ignore
        }
        this.renderStream();
      };

      const welcomeChildren: Array<Node | null> = [
        el(
          'div',
          {
            className: 'welcome-compact-bar',
            on: { click: toggleWelcome },
          },
          el(
            'div',
            { className: 'welcome-compact-id' },
            el('img', { className: 'welcome-logo-img', attrs: { src: '/app-icon.png?v=4', alt: 'VeloSwarm' } }),
            el('span', { className: 'welcome-title', text: displayAgentName }),
            el('span', { className: 'welcome-meta-sep', text: '·' }),
            el('span', {
              className: 'welcome-meta',
              text: `${ws?.name || this.workspaceId} · ${engineLabel}`,
              attrs: { title: `${ws?.name || this.workspaceId} · ${engineLabel}` },
            })
          ),
          el(
            'button',
            {
              className: 'welcome-toggle-btn',
              attrs: {
                type: 'button',
                'aria-expanded': this.welcomeExpanded ? 'true' : 'false',
                title: this.welcomeExpanded ? '收起快捷提示' : '展开快捷提示与斜杠命令',
              },
              on: {
                click: (e) => {
                  e.stopPropagation();
                  toggleWelcome();
                },
              },
            },
            el('span', { text: this.welcomeExpanded ? '收起' : '快捷提示' }),
            svgIcon('chevronDown', 12)
          )
        ),
      ];

      if (this.welcomeExpanded) {
        welcomeChildren.push(
          el(
            'div',
            { className: 'welcome-drawer' },
            el(
              'div',
              { className: 'starter-grid' },
              ...starters.map((promptText, idx) =>
                el(
                  'button',
                  {
                    className: 'starter-card',
                    attrs: { type: 'button', title: promptText },
                    on: {
                      click: () => {
                        this.textareaEl.value = promptText;
                        this.autoResizeTextarea();
                        void this.handleSend();
                      },
                    },
                  },
                  svgIcon(icons[idx % icons.length], 13),
                  el('span', { text: promptText })
                )
              )
            ),
            el(
              'div',
              { className: 'welcome-slash-strip' },
              el('span', { className: 'muted-xs', text: '斜杠：' }),
              ...quickSlashes.map((cmd) =>
                el(
                  'button',
                  {
                    className: 'welcome-slash-pill',
                    attrs: { type: 'button' },
                    on: {
                      click: () => {
                        const entry = this.getAllSlashCommands().find((c) => c.cmd === cmd);
                        if (entry) {
                          this.applySlashSelection(entry, Boolean(entry.preferInsert));
                        }
                      },
                    },
                  },
                  el('span', { text: cmd })
                )
              )
            )
          )
        );
      }

      nodes.push(
        el(
          'div',
          { className: `welcome-glass ${this.welcomeExpanded ? 'is-expanded' : 'is-collapsed'}` },
          ...welcomeChildren
        )
      );
    } else {
      const msgs = this.activeSession?.messages || [];
      msgs.forEach((m, idx) => nodes.push(this.renderMessageBubble(m, idx)));
      if (this.activeRun && (!this.activeSession || this.activeRun.sessionId === this.activeSession.localId)) {
        nodes.push(this.renderLiveRunBubble(this.activeRun));
      }
    }

    const isWelcomeScreen =
      !this.workspaceId ||
      ((!this.activeSession || this.activeSession.messages.length === 0) && !this.activeRun);
    const isCompactWelcomeDock =
      Boolean(this.workspaceId) &&
      (!this.activeSession || this.activeSession.messages.length === 0) &&
      !this.activeRun &&
      !(this.sessionLoadError && this.sessions.length === 0);
    this.streamInnerEl.classList.toggle('is-welcome-compact', isCompactWelcomeDock);
    this.ambientOcean.setMode(isWelcomeScreen ? 'welcome' : 'ambient');

    replaceContent(this.streamInnerEl, ...nodes);
    this.scrollToBottom(false);
  }
}
