import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  ItemView,
  MarkdownRenderer,
  Modal,
  Notice,
  setIcon,
  type App,
  type TFile,
  type WorkspaceLeaf,
} from 'obsidian';
import {
  ANTIGRAVITY_RULE_BYTE_LIMIT,
  audioBlobToWav16k,
  collectNoteContext,
  dispatchEngine,
  EngineAbortedError,
  extractWorkspaceName,
  formatClock,
  formatDuration,
  formatRelativeTime,
  formatToolDisplayName,
  getApiModeShortLabel,
  getVoiceBackendHint,
  isAttachableTextFile,
  listAllBots,
  normalizeVaultRoot,
  resolveActiveApiProvider,
  resolveBotExecutionPlan,
  resolveBotProfile,
  resolveLocalWhisperCli,
  resolveSttEndpointConfig,
  routePromptToBot,
  SLASH_COMMANDS,
  stripEmoji,
  SYNAPSE_VIEW_TYPE,
  transcribeAudioBuffer,
  VoiceSttError,
  type BotExecutionPlan,
  type SlashCommandDef,
} from '@synapse/agent-core';
import type {
  AntigravitySession,
  ChatImageAttachment,
  ChatMessage,
  ChatRunMode,
  DaemonWsEvent,
  EngineMode,
  GoalIterationRecord,
  MemoryTargetsConfig,
  NoteContextResult,
  PlanProposal,
  QueuedPrompt,
  SelectionMeta,
  SendMessageOptions,
  SessionArtifact,
  SwarmWorkerUpdate,
  VaultArchivedSession,
} from '@synapse/shared-protocol';
import {
  countPinnedNotesSync,
  emitTaskDoneNotification,
  findTFile,
  toWorkspaceFile,
} from '../adapters';
import type SynapseBridgePlugin from '../main';
import { NotePickerModal } from './note-picker-modal';
import { TimeMachineModal } from './timemachine-modal';

interface LiveSlotUi {
  card: HTMLElement;
  bodyEl: HTMLElement;
  engineTagEl: HTMLElement;
  headMetaEl?: HTMLElement;
  initLabel: HTMLElement | null;
  thinkingUI: {
    details: HTMLElement;
    summaryLabel: HTMLElement;
    body: HTMLElement;
    renderedText?: string;
  } | null;
  hasReplyText: boolean;
  streamPreviewEl?: HTMLElement | null;
  planContainerEl?: HTMLElement | null;
  swarmContainerEl?: HTMLElement | null;
  goalContainerEl?: HTMLElement | null;
  steps?: { step1: HTMLElement; step2: HTMLElement; step3: HTMLElement; statusLabel: HTMLElement };
}

interface ActiveDaemonRunHandle {
  runId: string;
  slot: ConversationSlot;
  onStatus: (detail: string) => void;
  onThinking: (thinking: string) => void;
  onToolCall: (tool: string, summary: string) => void;
  onDelta: (accumulated: string) => void;
  onPlanReady: (proposal: PlanProposal) => void;
  onSwarmUpdate: (update: SwarmWorkerUpdate) => void;
  onGoalIteration: (record: GoalIterationRecord) => void;
  onCompleted: (message: ChatMessage, durationMs: number) => void;
  onError: (error: string) => void;
  onAborted: (partialReply?: string, partialThinking?: string) => void;
}

interface RuntimeQueueItem extends QueuedPrompt {
  onComplete?: (replyText: string) => void | Promise<void>;
  onError?: (errText: string) => void;
}

interface ActiveRunSnapshot {
  text: string;
  forceMode?: EngineMode;
  botId?: string;
  images?: ChatImageAttachment[];
  selectionMeta?: SelectionMeta | null;
  taskId?: string;
  taskTitle?: string;
  targetNote?: string;
}

class ImagePreviewModal extends Modal {
  constructor(
    app: App,
    private readonly img: ChatImageAttachment,
    private readonly src: string,
    private readonly labels: { copyPath: string; close: string },
    private readonly onCopyPath: (btn: HTMLButtonElement, ico: HTMLElement, lbl: HTMLElement, text: string, idle: string) => void
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('ag-img-lightbox-modal');

    const head = contentEl.createDiv({ cls: 'ag-diff-header' });
    head.createEl('h3', { cls: 'ag-diff-title', text: this.img.name });

    const stage = contentEl.createDiv({ cls: 'ag-img-lightbox-stage' });
    stage.createEl('img', {
      cls: 'ag-img-lightbox-img',
      attr: { src: this.src, alt: this.img.name },
    });

    if (this.img.absPath) {
      contentEl.createDiv({ cls: 'ag-img-lightbox-path', text: this.img.absPath });
    }

    const actions = contentEl.createDiv({ cls: 'ag-diff-actions' });
    if (this.img.absPath) {
      const copyBtn = actions.createEl('button', { cls: 'ag-msg-btn', attr: { type: 'button' } });
      const ico = copyBtn.createSpan();
      setIcon(ico, 'copy');
      const lbl = copyBtn.createSpan({ text: this.labels.copyPath });
      copyBtn.addEventListener('click', () => {
        this.onCopyPath(copyBtn, ico, lbl, this.img.absPath, this.labels.copyPath);
      });
    }
    const closeBtn = actions.createEl('button', {
      cls: 'ag-msg-btn is-accent',
      text: this.labels.close,
      attr: { type: 'button' },
    });
    closeBtn.addEventListener('click', () => this.close());
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

interface ConversationSlot {
  localId: string;
  title: string;
  botId: string;
  messages: ChatMessage[];
  sessionId: string | null;
  sessionSource: EngineMode | 'history' | null;
  brainDir: string | null;
  artifacts: SessionArtifact[];
  isBusy: boolean;
  stoppedByUser: boolean;
  hasUnreadDone: boolean;
  startedAt: number | null;
  mode: EngineMode | null;
  statusText: string;
  liveThinking: string;
  liveReply: string;
  activeRequest: ActiveRunSnapshot | null;
  queue: RuntimeQueueItem[];
  queuePaused: boolean;
  abortFn: (() => void) | null;
  fbpPollTimer: ReturnType<typeof setInterval> | null;
  fbpElapsedTimer: ReturnType<typeof setInterval> | null;
  liveUi: LiveSlotUi | null;
  daemonRunId?: string | null;
  pendingPlan?: PlanProposal | null;
  swarmWorkers?: Map<string, SwarmWorkerUpdate>;
  goalIterations?: GoalIterationRecord[];
  updatedAt: number;
}

export class SynapseChatView extends ItemView {
  activeTab: 'chat' | 'memory' | 'history' = 'chat';
  private conversations = new Map<string, ConversationSlot>();
  private activeConvId = '';
  private convSeq = 0;
  private convPopoverOpen = false;
  historyFilter: 'all' | 'current' | 'ide' | 'cli' = 'current';
  historyQuery = '';
  historyVisibleLimit = 60;
  cachedSessions: AntigravitySession[] = [];
  private historyFilterButtons: Record<string, HTMLButtonElement> = {};
  private historySummaryEl: HTMLElement | null = null;
  attachActiveNote: boolean;
  expandWikilinks: boolean;
  extraContextFiles: TFile[] = [];

  modeSelectEl: HTMLSelectElement | null = null;
  runModeSelectEl: HTMLSelectElement | null = null;
  runMode: ChatRunMode = 'direct';
  private runModeWrapEl: HTMLElement | null = null;
  private daemonStatusPillEl: HTMLButtonElement | null = null;
  private daemonRuns = new Map<string, ActiveDaemonRunHandle>();
  private bufferedDaemonEvents: Array<{ receivedAt: number; event: DaemonWsEvent }> = [];
  chatPaneEl!: HTMLElement;
  memoryPaneEl!: HTMLElement;
  historyPaneEl!: HTMLElement;
  memoryScrollEl!: HTMLElement;
  historyListEl!: HTMLElement;
  messagesEl!: HTMLElement;
  inputEl!: HTMLTextAreaElement;
  slashMenuEl!: HTMLElement;
  slashMatches: SlashCommandDef[] = [];
  slashSelectedIdx = 0;

  private tabButtons: Record<string, HTMLButtonElement> = {};
  private pinnedBadgeEl: HTMLElement | null = null;
  private subbarEl!: HTMLElement;
  private bgStripEl!: HTMLElement;
  private convPopoverEl!: HTMLElement;
  private botPopoverEl!: HTMLElement;
  private botPopoverOpen = false;
  private artifactsBarEl!: HTMLElement;
  private composerWrapEl!: HTMLElement;
  private scrollBottomBtnEl!: HTMLButtonElement;
  private composerResizeObserver: ResizeObserver | null = null;
  private lastComposerHeight = 0;
  private lastSbClearance = -1;
  private queueBarEl!: HTMLElement;
  private ctxRowEl!: HTMLElement;
  private imageStripEl!: HTMLElement;
  private voiceBarEl!: HTMLElement;
  private pendingImages: ChatImageAttachment[] = [];
  private writebackPillEl!: HTMLButtonElement;
  private micBtnEl!: HTMLButtonElement;
  private queueBtnEl: HTMLButtonElement | null = null;
  private sendBtnEl!: HTMLButtonElement;

  private bgUiTicker: ReturnType<typeof setInterval> | null = null;
  private unloadingHandled = false;
  private draftSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private hasUnreadChatTabDot = false;
  private lastDoneSlotId = '';
  private lastDoneKind: 'done' | 'error' | null = null;
  private lastDoneTimer: ReturnType<typeof setTimeout> | null = null;
  private voiceState: 'idle' | 'recording' | 'transcribing' = 'idle';
  private voiceAbort: AbortController | null = null;
  private activeMediaStream: MediaStream | null = null;
  private activeMediaRecorder: MediaRecorder | null = null;
  private activeAudioCtx: AudioContext | null = null;
  private activeWebSpeechRec: { stop?: () => void; abort?: () => void } | null = null;
  private voiceRafId: number | null = null;
  private voiceTimerId: ReturnType<typeof setInterval> | null = null;
  private voicePreviewUrl: string | null = null;
  private voiceCancelled = false;
  private leafChangeBound = false;
  private windowFocusHandler: (() => void) | null = null;
  private windowResizeHandler: (() => void) | null = null;
  private lastAutoSyncMs = 0;
  private openSeq = 0;
  private memoryRenderSeq = 0;
  private historyLoadSeq = 0;
  private autoScrollSticky = true;
  private programmaticScrollUntil = 0;

  constructor(leaf: WorkspaceLeaf, public readonly plugin: SynapseBridgePlugin) {
    super(leaf);
    this.attachActiveNote = plugin.settings.attachActiveNoteByDefault;
    this.expandWikilinks = plugin.settings.expandWikilinksByDefault;
    const initSlot = this.createConversationSlot();
    this.activeConvId = initSlot.localId;
  }

  get messages(): ChatMessage[] {
    return this.getActiveSlot().messages;
  }
  set messages(val: ChatMessage[]) {
    this.getActiveSlot().messages = val;
  }

  get currentSessionId(): string | null {
    return this.getActiveSlot().sessionId;
  }
  set currentSessionId(val: string | null) {
    this.getActiveSlot().sessionId = val;
  }

  get currentSessionSource(): EngineMode | 'history' | null {
    return this.getActiveSlot().sessionSource;
  }
  set currentSessionSource(val: EngineMode | 'history' | null) {
    this.getActiveSlot().sessionSource = val;
  }

  get currentSessionTitle(): string {
    return this.getActiveSlot().title;
  }
  set currentSessionTitle(val: string) {
    this.getActiveSlot().title = val;
  }

  get currentBrainDir(): string | null {
    return this.getActiveSlot().brainDir;
  }
  set currentBrainDir(val: string | null) {
    this.getActiveSlot().brainDir = val;
  }

  get currentArtifacts(): SessionArtifact[] {
    return this.getActiveSlot().artifacts;
  }
  set currentArtifacts(val: SessionArtifact[]) {
    this.getActiveSlot().artifacts = val;
  }

  get isBusy(): boolean {
    return this.getActiveSlot().isBusy;
  }
  set isBusy(val: boolean) {
    this.getActiveSlot().isBusy = val;
  }

  private createConversationSlot(title?: string): ConversationSlot {
    this.convSeq += 1;
    const localId = `conv_${Date.now()}_${this.convSeq}`;
    const slot: ConversationSlot = {
      localId,
      title: title || this.t('new_chat'),
      botId: this.plugin.settings.activeBotId || 'default',
      messages: [],
      sessionId: null,
      sessionSource: null,
      brainDir: null,
      artifacts: [],
      isBusy: false,
      stoppedByUser: false,
      hasUnreadDone: false,
      startedAt: null,
      mode: null,
      statusText: '',
      liveThinking: '',
      liveReply: '',
      activeRequest: null,
      queue: [],
      queuePaused: false,
      abortFn: null,
      fbpPollTimer: null,
      fbpElapsedTimer: null,
      liveUi: null,
      updatedAt: Date.now(),
    };
    this.conversations.set(localId, slot);
    return slot;
  }

  private getActiveSlot(): ConversationSlot {
    let slot = this.conversations.get(this.activeConvId);
    if (!slot) {
      slot = this.createConversationSlot();
      this.activeConvId = slot.localId;
    }
    return slot;
  }

  hasAnyBusySlot(): boolean {
    for (const s of this.conversations.values()) {
      if (s.isBusy) return true;
    }
    return false;
  }

  private hasBackgroundActivity(): boolean {
    for (const s of this.conversations.values()) {
      if (s.localId !== this.activeConvId && (s.isBusy || s.hasUnreadDone || s.queue.length > 0)) {
        return true;
      }
    }
    return false;
  }

  private getManageableConversations(): ConversationSlot[] {
    return Array.from(this.conversations.values())
      .filter(
        (s) =>
          s.localId === this.activeConvId ||
          s.messages.length > 0 ||
          s.isBusy ||
          s.queue.length > 0 ||
          s.hasUnreadDone
      )
      .sort((a, b) => {
        if (a.isBusy !== b.isBusy) return a.isBusy ? -1 : 1;
        if (a.hasUnreadDone !== b.hasUnreadDone) return a.hasUnreadDone ? -1 : 1;
        return b.updatedAt - a.updatedAt;
      });
  }

  getQueuedPrompts(): QueuedPrompt[] {
    return this.getActiveSlot().queue.map(({ id, text, createdAt, forceMode, selectionMeta, taskId, taskTitle, targetNote, resumedFromInterrupt }) => ({
      id,
      text,
      createdAt,
      forceMode,
      selectionMeta,
      taskId,
      taskTitle,
      targetNote,
      resumedFromInterrupt,
    }));
  }

  getConversationSummaries(): Array<{
    localId: string;
    title: string;
    isBusy: boolean;
    isActive: boolean;
    hasUnreadDone: boolean;
    queueLength: number;
    messageCount: number;
    sessionId: string | null;
  }> {
    return this.getManageableConversations().map((s) => ({
      localId: s.localId,
      title: s.title,
      isBusy: s.isBusy,
      isActive: s.localId === this.activeConvId,
      hasUnreadDone: s.hasUnreadDone,
      queueLength: s.queue.length,
      messageCount: s.messages.length,
      sessionId: s.sessionId,
    }));
  }

  t(key: string, vars?: Record<string, string | number>): string {
    return this.plugin.t(key, vars);
  }

  getViewType(): string {
    return SYNAPSE_VIEW_TYPE;
  }

  getDisplayText(): string {
    return this.plugin.settings.agentName || 'Synapse Bridge';
  }

  getIcon(): string {
    return 'synapse-logo';
  }

  async onOpen(): Promise<void> {
    const seq = ++this.openSeq;
    this.unloadingHandled = false;
    const activeTab = this.activeTab || 'chat';
    const root = this.containerEl.children[1] as HTMLElement;
    root.empty();
    root.addClass('ag-view-root');

    this.buildHeader(root);
    this.buildTabs(root);

    this.chatPaneEl = root.createDiv({
      cls: `ag-tab-pane${activeTab === 'chat' ? ' is-active' : ''}`,
    });
    this.subbarEl = this.chatPaneEl.createDiv({ cls: 'ag-subbar' });
    this.bgStripEl = this.chatPaneEl.createDiv({ cls: 'ag-bg-strip' });
    this.convPopoverEl = this.chatPaneEl.createDiv({ cls: 'ag-conv-popover' });
    this.artifactsBarEl = this.chatPaneEl.createDiv({ cls: 'ag-artifacts-bar' });
    this.messagesEl = this.chatPaneEl.createDiv({ cls: 'ag-messages' });
    this.messagesEl.addEventListener('scroll', () => {
      if (Date.now() >= this.programmaticScrollUntil) {
        this.autoScrollSticky = this.isMessagesNearBottom(72);
      }
      this.updateScrollBottomButton();
    });

    this.scrollBottomBtnEl = this.chatPaneEl.createEl('button', {
      cls: 'ag-scroll-bottom-btn',
      attr: { type: 'button', title: this.t('scroll_to_bottom') },
    });
    setIcon(this.scrollBottomBtnEl.createSpan(), 'arrow-down');
    this.scrollBottomBtnEl.createSpan({ text: this.t('scroll_to_bottom') });
    this.scrollBottomBtnEl.addEventListener('click', () => this.scrollToBottom(true, true));

    this.buildComposer(this.chatPaneEl);

    this.memoryPaneEl = root.createDiv({
      cls: `ag-tab-pane${activeTab === 'memory' ? ' is-active' : ''}`,
    });
    this.memoryScrollEl = this.memoryPaneEl.createDiv({ cls: 'ag-scroll-pane' });

    this.historyPaneEl = root.createDiv({
      cls: `ag-tab-pane${activeTab === 'history' ? ' is-active' : ''}`,
    });
    this.buildHistoryPane(this.historyPaneEl);

    if (!this.leafChangeBound) {
      this.leafChangeBound = true;
      this.registerEvent(
        this.app.workspace.on('active-leaf-change', () => {
          this.refreshContextChips();
        })
      );
    }

    if (!this.windowFocusHandler && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this.windowFocusHandler = () => {
        const now = Date.now();
        if (this.activeTab === 'history' && now - this.lastAutoSyncMs > 10000) {
          this.lastAutoSyncMs = now;
          void this.loadHistorySessions(false);
        }
      };
      window.addEventListener('focus', this.windowFocusHandler);
    }

    if (!this.windowResizeHandler && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      let resizeRaf = false;
      this.windowResizeHandler = () => {
        if (resizeRaf) return;
        resizeRaf = true;
        const schedule = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn: () => void) => setTimeout(fn, 16);
        schedule(() => {
          resizeRaf = false;
          this.syncMessagesBottomPadding();
        });
      };
      window.addEventListener('resize', this.windowResizeHandler);
    }
    this.syncMessagesBottomPadding(true);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (seq === this.openSeq) this.syncMessagesBottomPadding(true);
      });
    }
    setTimeout(() => {
      if (seq === this.openSeq && this.composerWrapEl?.isConnected) {
        this.syncMessagesBottomPadding(false);
      }
    }, 200);

    const curSlot = this.getActiveSlot();
    if (curSlot.messages.length > 0 || curSlot.isBusy) {
      await this.renderActiveSlotView();
      if (seq !== this.openSeq) return;
    } else {
      const restored = await this.restorePersistedSession();
      if (seq !== this.openSeq) return;
      if (!restored) this.renderWelcome();
    }

    this.refreshContextChips();
    this.updateSubbar();
    this.refreshBackgroundStrip();
    this.renderQueueTray();
    this.updateSendButton();
    this.ensureBgUiTicker();
    this.updatePinnedCountBadge();
    this.refreshDaemonUi();

    if (activeTab === 'memory') {
      void this.renderMemoryAndRadarPane();
    } else if (activeTab === 'history') {
      void this.loadHistorySessions(false);
    }
  }

  prepareForUnload(): void {
    if (this.unloadingHandled) return;
    this.unloadingHandled = true;
    if (this.draftSaveTimer) {
      clearTimeout(this.draftSaveTimer);
      this.draftSaveTimer = null;
    }
    if (this.bgUiTicker) {
      clearInterval(this.bgUiTicker);
      this.bgUiTicker = null;
    }
    if (this.lastDoneTimer) {
      clearTimeout(this.lastDoneTimer);
      this.lastDoneTimer = null;
    }

    for (const slot of this.conversations.values()) {
      if (!slot.isBusy || !slot.activeRequest || slot.stoppedByUser) continue;
      const partialReply = stripEmoji(slot.liveReply || '').trim();
      const partialThinking = stripEmoji(slot.liveThinking || '').trim();
      if (partialReply || partialThinking) {
        slot.messages.push({
          role: 'assistant',
          text: partialReply || this.t('interrupt_saved_note'),
          thinking: partialThinking || undefined,
          author: 'Synapse',
          engineTag: `${slot.mode || 'agy'} · interrupted`,
          time: new Date().toISOString(),
          selectionMeta: slot.activeRequest.selectionMeta || null,
        });
      }
      const alreadyQueued =
        slot.queue[0]?.resumedFromInterrupt && slot.queue[0]?.text === slot.activeRequest.text;
      if (!alreadyQueued) {
        slot.queue.unshift({
          id: `resume_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          text: slot.activeRequest.text,
          createdAt: new Date().toISOString(),
          forceMode: slot.activeRequest.forceMode,
          botId: slot.activeRequest.botId || slot.botId,
          images: slot.activeRequest.images,
          selectionMeta: slot.activeRequest.selectionMeta,
          taskId: slot.activeRequest.taskId,
          taskTitle: slot.activeRequest.taskTitle,
          targetNote: slot.activeRequest.targetNote,
          resumedFromInterrupt: true,
        });
      }
      slot.queuePaused = true;
      slot.activeRequest = null;
    }

    this.savePersistedSession();
    this.stopAllExecutions(true);
  }

  async onClose(): Promise<void> {
    if (this.bgUiTicker) {
      clearInterval(this.bgUiTicker);
      this.bgUiTicker = null;
    }
    if (this.lastDoneTimer) {
      clearTimeout(this.lastDoneTimer);
      this.lastDoneTimer = null;
    }
    this.prepareForUnload();
    this.cancelVoiceSession(true);
    if (this.composerResizeObserver) {
      this.composerResizeObserver.disconnect();
      this.composerResizeObserver = null;
    }
    if (this.windowFocusHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('focus', this.windowFocusHandler);
      this.windowFocusHandler = null;
    }
    if (this.windowResizeHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', this.windowResizeHandler);
      this.windowResizeHandler = null;
    }
  }

  private buildHeader(root: HTMLElement): void {
    const header = root.createDiv({ cls: 'ag-header' });
    const brand = header.createDiv({ cls: 'ag-brand' });

    const iconEl = brand.createSpan({ cls: 'ag-brand-icon' });
    setIcon(iconEl, 'synapse-logo');
    brand.createSpan({
      cls: 'ag-brand-title',
      text: this.plugin.settings.agentName || 'Synapse Bridge',
    });

    const actions = header.createDiv({ cls: 'ag-header-actions' });

    this.daemonStatusPillEl = actions.createEl('button', {
      cls: 'ag-pill-btn ag-daemon-pill',
      attr: { type: 'button', title: 'Synapse Agent Daemon' },
    });
    this.daemonStatusPillEl.addEventListener('click', async () => {
      const isEn = this.plugin.getResolvedLang() === 'en';
      if (this.plugin.daemonClient.isConnected()) {
        const info = this.plugin.daemonClient.getStatusInfo();
        new Notice(
          isEn
            ? `Daemon connected: ${info.baseUrl}`
            : `Daemon 已连接：${info.baseUrl}`
        );
        return;
      }
      const ok = await this.plugin.connectOrLaunchDaemon(true);
      this.refreshDaemonUi();
      new Notice(
        ok
          ? isEn
            ? 'Connected to Synapse Agent Daemon'
            : '已连接到 Synapse Agent Daemon'
          : isEn
          ? 'Daemon offline; using local engine fallback'
          : 'Daemon 离线，继续使用本地引擎回退'
      );
    });
    this.refreshDaemonUi();

    const tmBtn = actions.createEl('button', {
      cls: 'ag-icon-btn',
      attr: { title: this.t('timemachine') },
    });
    setIcon(tmBtn.createSpan(), 'rotate-ccw');
    tmBtn.addEventListener('click', () => {
      new TimeMachineModal(this.app, this.plugin).open();
    });

    const hubBtn = actions.createEl('button', {
      cls: 'ag-icon-btn',
      attr: { title: this.t('hub_title') },
    });
    setIcon(hubBtn.createSpan(), 'database');
    hubBtn.addEventListener('click', () => {
      this.plugin.openConnectorModal('mcp');
    });

    const wfBtn = actions.createEl('button', {
      cls: 'ag-icon-btn',
      attr: { title: this.t('workflows_btn_title') },
    });
    setIcon(wfBtn.createSpan(), 'zap');
    wfBtn.addEventListener('click', () => {
      this.plugin.openWorkflowModal();
    });

    const newChatBtn = actions.createEl('button', {
      cls: 'ag-icon-btn',
      attr: { title: this.t('new_chat_tip') },
    });
    setIcon(newChatBtn.createSpan(), 'plus');
    newChatBtn.addEventListener('click', () => {
      this.switchTab('chat');
      this.resetConversation();
    });

    const settingsBtn = actions.createEl('button', {
      cls: 'ag-icon-btn',
      attr: { title: this.t('settings') },
    });
    setIcon(settingsBtn.createSpan(), 'settings');
    settingsBtn.addEventListener('click', () => this.openSettingsTab());
  }

  private openSettingsTab(scrollToVoice = false): void {
    const appAny = this.app as unknown as {
      setting?: { open: () => void; openTabById: (id: string) => void };
    };
    if (appAny.setting) {
      appAny.setting.open();
      appAny.setting.openTabById(this.plugin.manifest.id);
      if (scrollToVoice) {
        setTimeout(() => {
          document.querySelector('.ag-voice-settings-anchor')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 80);
      }
    }
  }

  private buildTabs(root: HTMLElement): void {
    const tabsBar = root.createDiv({ cls: 'ag-tabs' });
    this.tabButtons = {};

    const defs: Array<{ id: 'chat' | 'memory' | 'history'; icon: string; label: string }> = [
      { id: 'chat', icon: 'message-square', label: this.t('tab_chat') },
      { id: 'memory', icon: 'brain', label: this.t('tab_memory') },
      { id: 'history', icon: 'history', label: this.t('tab_history') },
    ];

    defs.forEach((def) => {
      const btn = tabsBar.createEl('button', {
        cls: `ag-tab-btn${def.id === this.activeTab ? ' is-active' : ''}`,
      });
      setIcon(btn.createSpan(), def.icon);
      btn.createSpan({ text: def.label });
      if (def.id === 'memory') {
        this.pinnedBadgeEl = btn.createSpan({ cls: 'ag-tab-count', text: '0' });
      }
      btn.addEventListener('click', () => this.switchTab(def.id));
      this.tabButtons[def.id] = btn;
    });
  }

  switchTab(tabId: 'chat' | 'memory' | 'history'): void {
    this.activeTab = tabId;
    Object.entries(this.tabButtons).forEach(([k, btn]) => {
      btn.toggleClass('is-active', k === tabId);
    });
    if (tabId === 'chat') {
      this.hasUnreadChatTabDot = false;
      this.tabButtons.chat?.removeClass('has-done-dot');
    } else if (this.hasUnreadChatTabDot) {
      this.tabButtons.chat?.addClass('has-done-dot');
    }
    this.chatPaneEl.toggleClass('is-active', tabId === 'chat');
    this.memoryPaneEl.toggleClass('is-active', tabId === 'memory');
    this.historyPaneEl.toggleClass('is-active', tabId === 'history');

    if (tabId === 'memory') {
      void this.renderMemoryAndRadarPane();
    } else if (tabId === 'history') {
      void this.loadHistorySessions(false);
    }
  }

  updatePinnedCountBadge(): void {
    if (!this.pinnedBadgeEl) return;
    const count = countPinnedNotesSync(this.app, this.plugin.privacy);
    this.pinnedBadgeEl.textContent = String(count);
    this.pinnedBadgeEl.style.display = count > 0 ? 'inline-block' : 'none';
  }

  /* ---------- Tab 2: Multi-Agent Memory Compiler & Live Radar ---------- */

  async renderMemoryAndRadarPane(): Promise<void> {
    const seq = ++this.memoryRenderSeq;
    this.updatePinnedCountBadge();

    const { allowed: pinnedFiles, blockedPrivate } =
      await this.plugin.memoryCompiler.getPinnedMemoryFiles();
    const { totalBytes, fileSizes } =
      await this.plugin.memoryCompiler.measurePinnedMemoryBytes(pinnedFiles);
    if (seq !== this.memoryRenderSeq) return;

    this.memoryScrollEl.empty();

    const memCard = this.memoryScrollEl.createDiv({ cls: 'ag-section-card' });
    const memHead = memCard.createDiv({ cls: 'ag-section-head' });
    const memTitle = memHead.createDiv({ cls: 'ag-section-title' });
    setIcon(memTitle.createSpan(), 'pin');
    memTitle.createSpan({ text: this.t('mem_title') });

    const vaultLabel = path.basename(this.plugin.getBasePath()) || 'Vault';
    const isoRow = memCard.createDiv({ cls: 'ag-target-row ag-iso-row' });
    const vaultBadge = isoRow.createSpan({ cls: 'ag-mini-tag is-accent ag-iso-badge' });
    setIcon(vaultBadge.createSpan(), 'lock');
    vaultBadge.createSpan({ text: this.t('mem_vault_badge', { name: vaultLabel }) });

    const injectOn = this.plugin.settings.injectPinnedMemoryInPrompt !== false;
    const injectChip = isoRow.createEl('button', {
      cls: `ag-ctx-chip ${injectOn ? 'is-attached' : 'is-detached'}`,
      attr: { type: 'button', title: this.t('set_inject_mem_desc') },
    });
    setIcon(injectChip.createSpan(), injectOn ? 'sparkles' : 'circle-slash');
    injectChip.createSpan({ text: this.t(injectOn ? 'mem_inject_on' : 'mem_inject_off') });
    injectChip.addEventListener('click', async () => {
      this.plugin.settings.injectPinnedMemoryInPrompt = !injectOn;
      await this.plugin.saveSettings();
      void this.renderMemoryAndRadarPane();
    });

    memCard.createEl('p', { cls: 'ag-section-desc', text: this.t('mem_desc') });

    // Multi-Agent Rule Target Pills
    const targetRow = memCard.createDiv({ cls: 'ag-target-row' });
    const targetDefs: Array<{ key: keyof MemoryTargetsConfig; label: string }> = [
      { key: 'antigravity', label: 'Antigravity' },
      { key: 'claude', label: 'CLAUDE.md' },
      { key: 'cursor', label: 'Cursor .mdc' },
      { key: 'codex', label: 'AGENTS.md' },
    ];
    for (const td of targetDefs) {
      const active = this.plugin.settings.memoryTargets[td.key];
      const pill = targetRow.createEl('button', {
        cls: `ag-ctx-chip ${active ? 'is-attached' : 'is-detached'}`,
      });
      setIcon(pill.createSpan(), active ? 'check' : 'plus');
      pill.createSpan({ text: td.label });
      pill.addEventListener('click', async () => {
        this.plugin.settings.memoryTargets[td.key] = !active;
        await this.plugin.saveSettings();
        await this.plugin.compilePinnedMemoryRule(false);
        void this.renderMemoryAndRadarPane();
      });
    }

    const pct = Math.min(100, Math.round((totalBytes / ANTIGRAVITY_RULE_BYTE_LIMIT) * 100));
    const budgetWrap = memCard.createDiv({ cls: 'ag-budget-wrap' });
    const budgetMeta = budgetWrap.createDiv({ cls: 'ag-budget-meta' });
    budgetMeta.createSpan({
      text: `${(totalBytes / 1024).toFixed(1)} KB / ${(ANTIGRAVITY_RULE_BYTE_LIMIT / 1024).toFixed(0)} KB`,
    });
    budgetMeta.createSpan({ text: `${pct}% Rule Budget` });

    const track = budgetWrap.createDiv({ cls: 'ag-budget-track' });
    const fill = track.createDiv({
      cls: `ag-budget-fill${pct >= 95 ? ' is-over' : pct >= 75 ? ' is-warn' : ''}`,
    });
    fill.style.width = `${pct}%`;

    if (blockedPrivate.length > 0) {
      memCard.createDiv({
        cls: 'ag-pending-meta',
        text: this.t('privacy_mem_excluded', { n: blockedPrivate.length }),
      });
    }

    const btnRow = memCard.createDiv({ cls: 'ag-btn-row' });
    const pinActiveBtn = btnRow.createEl('button', { cls: 'ag-pill-btn is-primary' });
    setIcon(pinActiveBtn.createSpan(), 'pin');
    pinActiveBtn.createSpan({ text: this.t('mem_pin_active') });
    pinActiveBtn.addEventListener('click', async () => {
      await this.plugin.togglePinActiveNote();
      void this.renderMemoryAndRadarPane();
    });

    const compileBtn = btnRow.createEl('button', { cls: 'ag-pill-btn' });
    setIcon(compileBtn.createSpan(), 'refresh-cw');
    compileBtn.createSpan({ text: this.t('mem_compile_now') });
    compileBtn.addEventListener('click', async () => {
      await this.plugin.compilePinnedMemoryRule(true);
      void this.renderMemoryAndRadarPane();
    });

    const pinList = memCard.createDiv({ cls: 'ag-pin-list' });
    if (pinnedFiles.length === 0) {
      pinList.createDiv({ cls: 'ag-empty-hint', text: this.t('mem_empty') });
    } else {
      pinnedFiles.forEach((file) => {
        const row = pinList.createDiv({ cls: 'ag-pin-item' });
        const main = row.createDiv({ cls: 'ag-pin-main' });
        setIcon(main.createSpan(), 'file-text');
        main.createSpan({ cls: 'ag-pin-name', text: file.path });
        main.addEventListener('click', () => {
          const tf = findTFile(this.app, file.path);
          if (tf) void this.app.workspace.getLeaf(false).openFile(tf);
        });

        const bytes = fileSizes[file.path] || 0;
        row.createSpan({ cls: 'ag-pin-size', text: `${(bytes / 1024).toFixed(1)}KB` });

        const rmBtn = row.createEl('button', {
          cls: 'ag-pin-remove',
          attr: { title: 'Unpin' },
        });
        setIcon(rmBtn.createSpan(), 'x');
        rmBtn.addEventListener('click', async () => {
          await this.plugin.setNotePinned(file, false);
          void this.renderMemoryAndRadarPane();
        });
      });
    }

    // Per-Vault Custom Memory Facts (strictly stored inside current vault's bridge directory)
    const factsSection = memCard.createDiv({ cls: 'ag-vault-facts-wrap' });
    const factsHead = factsSection.createDiv({ cls: 'ag-history-section-label', text: this.t('mem_facts_title') });
    factsHead.style.marginTop = '8px';

    const factsForm = factsSection.createDiv({ cls: 'ag-vault-fact-form' });
    const factInput = factsForm.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      placeholder: this.t('mem_facts_ph'),
    });
    const addFactBtn = factsForm.createEl('button', {
      cls: 'ag-pill-btn is-primary',
      attr: { type: 'button' },
    });
    setIcon(addFactBtn.createSpan(), 'plus');
    addFactBtn.createSpan({ text: this.t('mem_facts_add') });
    const submitFact = async () => {
      const val = factInput.value.trim();
      if (!val) return;
      factInput.value = '';
      this.plugin.vaultIsolation.addMemoryFact(val);
      if (this.plugin.daemonClient.isConnected()) {
        void this.plugin.daemonClient.addMemoryFact(val).catch(() => undefined);
      }
      await this.plugin.compilePinnedMemoryRule(false);
      void this.renderMemoryAndRadarPane();
    };
    addFactBtn.addEventListener('click', () => void submitFact());
    factInput.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        void submitFact();
      }
    });

    const facts = this.plugin.vaultIsolation.listMemoryFacts();
    if (facts.length === 0) {
      factsSection.createDiv({ cls: 'ag-empty-hint', text: this.t('mem_facts_empty') });
    } else {
      const factList = factsSection.createDiv({ cls: 'ag-pin-list' });
      facts.forEach((f) => {
        const fRow = factList.createDiv({ cls: 'ag-pin-item ag-vault-fact-item' });
        fRow.createSpan({ cls: 'ag-vault-fact-text', text: f.content });
        const delBtn = fRow.createEl('button', {
          cls: 'ag-pin-remove',
          attr: { type: 'button', title: 'Remove' },
        });
        setIcon(delBtn.createSpan(), 'x');
        delBtn.addEventListener('click', async () => {
          this.plugin.vaultIsolation.removeMemoryFact(f.id);
          if (this.plugin.daemonClient.isConnected()) {
            void this.plugin.daemonClient.removeMemoryFact(f.id).catch(() => undefined);
          }
          await this.plugin.compilePinnedMemoryRule(false);
          void this.renderMemoryAndRadarPane();
        });
      });
    }

    // Card B: Live Brain Radar
    const radarCard = this.memoryScrollEl.createDiv({ cls: 'ag-section-card' });
    const radarHead = radarCard.createDiv({ cls: 'ag-section-head' });
    const radarTitle = radarHead.createDiv({ cls: 'ag-section-title' });
    setIcon(radarTitle.createSpan(), 'radar');
    radarTitle.createSpan({ text: this.t('radar_title') });

    radarCard.createEl('p', { cls: 'ag-section-desc', text: this.t('radar_desc') });

    const radarBtns = radarCard.createDiv({ cls: 'ag-btn-row' });
    const autoBtn = radarBtns.createEl('button', {
      cls: `ag-pill-btn${this.plugin.settings.autoRadarSync ? ' is-primary' : ''}`,
    });
    setIcon(autoBtn.createSpan(), this.plugin.settings.autoRadarSync ? 'radio' : 'pause');
    autoBtn.createSpan({
      text: this.t(this.plugin.settings.autoRadarSync ? 'radar_auto_on' : 'radar_auto_off'),
    });
    autoBtn.addEventListener('click', async () => {
      this.plugin.settings.autoRadarSync = !this.plugin.settings.autoRadarSync;
      await this.plugin.saveSettings();
      this.plugin.configureAutoRadar();
      void this.renderMemoryAndRadarPane();
    });

    const refreshFeedBtn = radarBtns.createEl('button', { cls: 'ag-pill-btn' });
    setIcon(refreshFeedBtn.createSpan(), 'refresh-cw');
    refreshFeedBtn.createSpan({ text: this.t('radar_refresh') });
    refreshFeedBtn.addEventListener('click', () => void this.renderMemoryAndRadarPane());

    const timeline = radarCard.createDiv({ cls: 'ag-timeline' });
    timeline.createDiv({ cls: 'ag-empty-hint', text: '...' });

    const activities = await this.plugin.sessionStore.getWorkspaceLiveActivity(10);
    if (seq !== this.memoryRenderSeq) return;
    timeline.empty();
    if (activities.length === 0) {
      timeline.createDiv({ cls: 'ag-empty-hint', text: this.t('radar_empty') });
    } else {
      const lang = this.plugin.getResolvedLang();
      activities.forEach((act) => {
        const item = timeline.createDiv({ cls: 'ag-tl-item' });
        item.createSpan({ cls: 'ag-tl-dot' });
        const body = item.createDiv({ cls: 'ag-tl-body' });

        const head = body.createDiv({ cls: 'ag-tl-head' });
        head.createSpan({ cls: 'ag-tl-tool', text: act.tool });
        head.createSpan({
          cls: 'ag-tl-time',
          text: formatRelativeTime(act.time, lang),
        });

        if (act.summary) {
          body.createDiv({ cls: 'ag-tl-detail', text: stripEmoji(act.summary) });
        }

        if (act.vaultFilePath) {
          const targetFile = findTFile(this.app, act.vaultFilePath);
          if (targetFile) {
            const chip = body.createEl('button', { cls: 'ag-tl-file-chip' });
            setIcon(chip.createSpan(), 'file-code');
            chip.createSpan({ text: targetFile.path });
            chip.addEventListener('click', () => {
              void this.app.workspace.getLeaf(false).openFile(targetFile);
            });
          }
        }
      });
    }
  }

  /* ---------- Tab 3: Sessions & Artifacts ---------- */

  private buildHistoryPane(pane: HTMLElement): void {
    const bar = pane.createDiv({ cls: 'ag-history-bar' });

    const controls = bar.createDiv({ cls: 'ag-history-controls' });
    const searchWrap = controls.createDiv({ cls: 'ag-search-wrap' });
    setIcon(searchWrap.createSpan({ cls: 'ag-search-icon' }), 'search');
    const searchInput = searchWrap.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      placeholder: this.t('search_history'),
    });
    searchInput.value = this.historyQuery;
    searchInput.addEventListener('input', () => {
      this.historyQuery = searchInput.value.trim().toLowerCase();
      this.historyVisibleLimit = 60;
      this.renderHistoryList();
    });

    const refreshBtn = controls.createEl('button', {
      cls: 'ag-icon-btn',
      attr: { title: 'Refresh' },
    });
    setIcon(refreshBtn.createSpan(), 'refresh-cw');
    refreshBtn.addEventListener('click', () => void this.loadHistorySessions(true));

    const row2 = bar.createDiv({ cls: 'ag-history-controls' });
    const seg = row2.createDiv({ cls: 'ag-seg-group' });
    this.historyFilterButtons = {};
    const filterDefs: Array<{ id: 'all' | 'current' | 'ide' | 'cli'; labelKey: string }> = [
      { id: 'current', labelKey: 'current_project' },
      { id: 'ide', labelKey: 'filter_ide' },
      { id: 'cli', labelKey: 'filter_cli' },
      { id: 'all', labelKey: 'all_projects' },
    ];
    for (const fd of filterDefs) {
      const btn = seg.createEl('button', {
        cls: `ag-seg-btn${this.historyFilter === fd.id ? ' is-active' : ''}`,
        text: this.t(fd.labelKey),
      });
      btn.addEventListener('click', () => {
        this.historyFilter = fd.id;
        this.historyVisibleLimit = 60;
        Object.entries(this.historyFilterButtons).forEach(([k, b]) =>
          b.toggleClass('is-active', k === fd.id)
        );
        this.renderHistoryList();
      });
      this.historyFilterButtons[fd.id] = btn;
    }

    const isoBtn = row2.createEl('button', {
      cls: 'ag-pill-btn ag-iso-scope-btn',
      attr: { type: 'button' },
    });
    const updateIsoBtn = () => {
      isoBtn.empty();
      const strict = this.plugin.settings.isolateVaultWorkspace !== false;
      isoBtn.toggleClass('is-primary', strict);
      setIcon(isoBtn.createSpan(), strict ? 'lock' : 'globe');
      isoBtn.createSpan({
        text: this.t(strict ? 'hist_toggle_cross_show' : 'hist_toggle_cross_hide'),
      });
      if (this.historyFilterButtons.all) {
        this.historyFilterButtons.all.style.display = strict ? 'none' : '';
      }
    };
    updateIsoBtn();
    isoBtn.addEventListener('click', async () => {
      const nextStrict = !(this.plugin.settings.isolateVaultWorkspace !== false);
      this.plugin.settings.isolateVaultWorkspace = nextStrict;
      this.historyFilter = nextStrict ? 'current' : 'all';
      Object.entries(this.historyFilterButtons).forEach(([k, b]) =>
        b.toggleClass('is-active', k === this.historyFilter)
      );
      await this.plugin.saveSettings();
      updateIsoBtn();
      this.renderHistoryList();
    });

    const row3 = bar.createDiv({ cls: 'ag-history-controls' });
    this.historySummaryEl = row3.createDiv({ cls: 'ag-pending-meta', text: '' });

    const batchBtn = row3.createEl('button', { cls: 'ag-pill-btn is-primary' });
    setIcon(batchBtn.createSpan(), 'folder-sync');
    batchBtn.createSpan({ text: this.t('batch_import_btn') });
    batchBtn.addEventListener('click', () => void this.plugin.batchSyncVaultArtifacts());

    this.historyListEl = pane.createDiv({ cls: 'ag-history-list' });
  }

  async loadHistorySessions(showToast: boolean): Promise<void> {
    const seq = ++this.historyLoadSeq;
    this.historyListEl.empty();
    this.historyListEl.createDiv({ cls: 'ag-empty-hint', text: this.t('loading_sessions') });

    // limit = 0 loads ALL Antigravity (IDE + CLI) conversations without truncating at 80
    const { error, sessions } = await this.plugin.sessionStore.getConversations(0);
    if (seq !== this.historyLoadSeq) return;
    if (error) {
      this.historyListEl.empty();
      this.historyListEl.createDiv({ cls: 'ag-empty-hint', text: error });
      return;
    }

    this.cachedSessions = sessions || [];
    this.lastAutoSyncMs = Date.now();
    this.historyVisibleLimit = 60;
    this.renderHistoryList();
    if (showToast) {
      new Notice(this.t('sessions_sync_toast', { n: this.cachedSessions.length }));
    }
  }

  renderHistoryList(): void {
    this.historyListEl.empty();
    const vaultBasePath = this.plugin.getBasePath();
    const vaultName = path.basename(vaultBasePath) || 'Vault';
    const lang = this.plugin.getResolvedLang();
    const strictIsolation = this.plugin.settings.isolateVaultWorkspace !== false;
    if (strictIsolation && this.historyFilter === 'all') {
      this.historyFilter = 'current';
    }

    const vaultOnlyExternal = this.cachedSessions.filter((item) =>
      this.plugin.sessionStore.sessionBelongsToVault(item, vaultBasePath)
    );
    const scopePool = strictIsolation ? vaultOnlyExternal : this.cachedSessions;

    const totalAll = this.cachedSessions.length;
    const totalCur = vaultOnlyExternal.length;
    const totalIde = scopePool.filter((item) => item._source !== 'cli').length;
    const totalCli = scopePool.filter((item) => item._source === 'cli').length;

    if (this.historyFilterButtons.all) {
      this.historyFilterButtons.all.textContent = `${this.t('all_projects')} (${totalAll})`;
      this.historyFilterButtons.all.style.display = strictIsolation ? 'none' : '';
    }
    if (this.historyFilterButtons.current) {
      this.historyFilterButtons.current.textContent = `${this.t('current_project')} (${totalCur})`;
    }
    if (this.historyFilterButtons.ide) {
      this.historyFilterButtons.ide.textContent = `IDE (${totalIde})`;
    }
    if (this.historyFilterButtons.cli) {
      this.historyFilterButtons.cli.textContent = `CLI (${totalCli})`;
    }
    Object.entries(this.historyFilterButtons).forEach(([k, b]) =>
      b.toggleClass('is-active', k === this.historyFilter)
    );

    const isoBanner = this.historyListEl.createDiv({ cls: 'ag-iso-status-row' });
    const isoTag = isoBanner.createSpan({
      cls: `ag-mini-tag ${strictIsolation ? 'is-accent' : 'is-paused'}`,
    });
    setIcon(isoTag.createSpan(), strictIsolation ? 'lock' : 'globe');
    isoTag.createSpan({
      text: strictIsolation
        ? this.t('hist_scope_badge', { name: vaultName })
        : this.t('hist_scope_all_badge'),
    });
    if (!strictIsolation) {
      isoBanner.createSpan({ cls: 'ag-pending-meta', text: this.t('hist_cross_warn') });
    }

    const liveWindowConvs = this.getManageableConversations().filter(
      (s) => s.messages.length > 0 || s.isBusy || s.queue.length > 0 || s.hasUnreadDone
    );
    const hasQuery = Boolean(this.historyQuery);
    const filteredLocalConvs = hasQuery
      ? liveWindowConvs.filter((s) => {
          const lastMsg = s.messages[s.messages.length - 1]?.text || '';
          const hay = `${s.title} ${s.statusText} ${lastMsg} ${s.sessionId || ''}`.toLowerCase();
          return hay.includes(this.historyQuery);
        })
      : liveWindowConvs;

    if (filteredLocalConvs.length > 0) {
      this.historyListEl.createDiv({
        cls: 'ag-history-section-label',
        text: this.t('bg_section_title', { n: filteredLocalConvs.length }),
      });

      filteredLocalConvs.forEach((slot) => {
        const isCurrent = slot.localId === this.activeConvId;
        const row = this.historyListEl.createDiv({
          cls: `ag-history-item ag-runtime-item${isCurrent ? ' is-selected' : ''}${slot.isBusy ? ' is-running' : ''}`,
        });
        const head = row.createDiv({ cls: 'ag-history-item-head' });
        head.createDiv({
          cls: 'ag-history-item-title',
          text: stripEmoji(slot.title || this.t('new_chat')),
        });

        const statusBadge = head.createSpan({
          cls: `ag-live-badge${slot.isBusy ? ' is-running' : slot.hasUnreadDone ? ' is-done' : ''}`,
        });
        if (slot.isBusy) {
          const sec = slot.startedAt ? Math.max(0, Math.floor((Date.now() - slot.startedAt) / 1000)) : 0;
          statusBadge.textContent = `${this.t('bg_state_running')} ${formatDuration(sec)}`;
        } else if (slot.hasUnreadDone) {
          statusBadge.textContent = this.t('bg_state_done');
        } else {
          statusBadge.textContent = formatRelativeTime(new Date(slot.updatedAt).toISOString(), lang);
        }

        const foot = row.createDiv({ cls: 'ag-history-item-foot' });
        const previewTxt = slot.isBusy
          ? slot.statusText || this.t('agy_thinking')
          : (slot.messages[slot.messages.length - 1]?.text || '').replace(/\s+/g, ' ').slice(0, 56) ||
            this.t('bg_state_idle');
        foot.createDiv({ cls: 'ag-history-ws', text: previewTxt });

        const badges = foot.createDiv({ cls: 'ag-history-badges' });
        if (slot.queue.length > 0) {
          badges.createSpan({
            cls: 'ag-mini-tag is-accent',
            text: this.t('bg_strip_queued', { n: slot.queue.length }),
          });
        }
        badges.createSpan({
          cls: 'ag-mini-tag',
          text: `${slot.messages.length}`,
        });
        if (slot.isBusy) {
          const stopMini = badges.createEl('button', {
            cls: 'ag-mini-action-btn is-danger',
            text: this.t('bg_stop_conv'),
            attr: { type: 'button' },
          });
          stopMini.addEventListener('click', (e) => {
            e.stopPropagation();
            this.stopSlotExecution(slot, false);
          });
        } else if (this.conversations.size > 1 || slot.messages.length > 0 || slot.queue.length > 0) {
          const closeMini = badges.createEl('button', {
            cls: 'ag-mini-action-btn is-danger-hover',
            attr: { type: 'button', title: this.t('delete_chat_title') },
          });
          setIcon(closeMini.createSpan(), 'trash-2');
          closeMini.addEventListener('click', (e) => {
            e.stopPropagation();
            return this.deleteConversation(slot.localId);
          });
        }

        row.addEventListener('click', () => void this.switchToConversation(slot.localId));
      });
    }

    // 2. Per-Vault Archived Chat Sessions (direct Synapse chats across API/Claude/Codex/agy/FBP inside THIS vault)
    const activeIds = new Set(Array.from(this.conversations.values()).map((s) => s.localId));
    const archivedVaultChats = this.plugin.vaultIsolation
      .listArchivedSessions()
      .filter((s) => !activeIds.has(s.localId))
      .filter((s) => {
        if (!this.historyQuery) return true;
        const preview = s.messages[s.messages.length - 1]?.text || '';
        return `${s.title} ${preview} ${s.engineMode}`.toLowerCase().includes(this.historyQuery);
      });

    if (archivedVaultChats.length > 0 && this.historyFilter !== 'ide') {
      this.historyListEl.createDiv({
        cls: 'ag-history-section-label',
        text: this.t('hist_vault_archive_title', { n: archivedVaultChats.length }),
      });

      archivedVaultChats.slice(0, 30).forEach((arch) => {
        const row = this.historyListEl.createDiv({ cls: 'ag-history-item ag-vault-archive-item' });
        const head = row.createDiv({ cls: 'ag-history-item-head' });
        head.createDiv({ cls: 'ag-history-item-title', text: stripEmoji(arch.title || this.t('new_chat')) });
        head.createDiv({ cls: 'ag-history-item-time', text: formatRelativeTime(arch.updatedAt, lang) });

        const foot = row.createDiv({ cls: 'ag-history-item-foot' });
        foot.createDiv({
          cls: 'ag-history-ws',
          text: `${vaultName} · ${this.t('hist_source_local')}`,
        });
        const badges = foot.createDiv({ cls: 'ag-history-badges' });
        badges.createSpan({ cls: 'ag-mini-tag', text: arch.engineMode.toUpperCase() });
        badges.createSpan({ cls: 'ag-mini-tag', text: `${arch.messages.length}` });
        const rmBtn = badges.createEl('button', {
          cls: 'ag-mini-action-btn is-danger-hover',
          attr: { type: 'button', title: this.t('delete_chat_title') },
        });
        setIcon(rmBtn.createSpan(), 'trash-2');
        rmBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.plugin.vaultIsolation.deleteArchivedSession(arch.localId);
          this.renderHistoryList();
        });
        row.addEventListener('click', () => void this.openArchivedVaultSession(arch));
      });
    }

    const list = scopePool.filter((item) => {
      if (this.historyFilter === 'current') {
        if (!this.plugin.sessionStore.sessionBelongsToVault(item, vaultBasePath)) {
          return false;
        }
      } else if (this.historyFilter === 'ide') {
        if (item._source === 'cli') return false;
      } else if (this.historyFilter === 'cli') {
        if (item._source !== 'cli') return false;
      }

      if (this.historyQuery) {
        const haystack = `${item.title || ''} ${item.preview || ''} ${extractWorkspaceName(item.workspace_uris)} ${item.conversation_id}`.toLowerCase();
        if (!haystack.includes(this.historyQuery)) return false;
      }
      return true;
    });

    if (this.historySummaryEl) {
      this.historySummaryEl.textContent = this.t('sessions_count_summary', {
        n: list.length + archivedVaultChats.length,
        total: list.length + archivedVaultChats.length,
        shown: Math.min(list.length, this.historyVisibleLimit) + archivedVaultChats.length,
      });
    }

    if (list.length > 0) {
      this.historyListEl.createDiv({
        cls: 'ag-history-section-label',
        text: this.t('hist_external_title', { n: list.length }),
      });

      const visible = list.slice(0, this.historyVisibleLimit);
      visible.forEach((item) => {
        const row = this.historyListEl.createDiv({
          cls: `ag-history-item${item.conversation_id === this.currentSessionId ? ' is-selected' : ''}`,
        });

        const head = row.createDiv({ cls: 'ag-history-item-head' });
        head.createDiv({
          cls: 'ag-history-item-title',
          text: stripEmoji(item.title || 'Untitled'),
        });
        head.createDiv({
          cls: 'ag-history-item-time',
          text: formatRelativeTime(item.last_modified_time, lang),
        });

        const foot = row.createDiv({ cls: 'ag-history-item-foot' });
        const wsName = extractWorkspaceName(item.workspace_uris) || (item._source === 'cli' ? 'CLI' : 'Workspace');
        foot.createDiv({ cls: 'ag-history-ws', text: wsName });

        const badges = foot.createDiv({ cls: 'ag-history-badges' });
        badges.createSpan({
          cls: 'ag-mini-tag',
          text: item._source === 'cli' ? 'CLI' : 'IDE',
        });
        if (item.artifacts && item.artifacts.length > 0) {
          const artLabel = this.t('docs_count_tag', { n: item.artifacts.length });
          badges.createSpan({ cls: 'ag-mini-tag is-accent', text: artLabel });
        }

        row.addEventListener('click', () => void this.openHistorySession(item));
      });

      const remaining = list.length - visible.length;
      if (remaining > 0) {
        const moreBtn = this.historyListEl.createEl('button', {
          cls: 'ag-pill-btn',
          text: this.t('load_more_sessions', { n: remaining }),
        });
        moreBtn.style.alignSelf = 'center';
        moreBtn.addEventListener('click', () => {
          this.historyVisibleLimit += 80;
          this.renderHistoryList();
        });
      }
    }

    // 4. Per-Vault Outputs & Artifacts Section (strictly notes in THIS vault's archiveFolder + matched external artifacts)
    const vaultOutputs = this.plugin
      .listVaultOutputNotesSync()
      .filter((o) => !this.historyQuery || o.name.toLowerCase().includes(this.historyQuery) || o.path.toLowerCase().includes(this.historyQuery));
    const matchedVaultArtifacts = vaultOnlyExternal.flatMap((s) =>
      (s.artifacts || []).map((art) => ({ session: s, art }))
    ).filter(({ art, session }) => {
      if (!this.historyQuery) return true;
      return `${art.name} ${session.title}`.toLowerCase().includes(this.historyQuery);
    });

    this.historyListEl.createDiv({
      cls: 'ag-history-section-label',
      text: this.t('hist_outputs_title', { n: vaultOutputs.length + matchedVaultArtifacts.length }),
    });
    if (vaultOutputs.length === 0 && matchedVaultArtifacts.length === 0) {
      if (filteredLocalConvs.length === 0 && archivedVaultChats.length === 0 && list.length === 0) {
        const hint =
          this.historyFilter === 'current' ? this.t('no_sessions_cur') : this.t('no_sessions_all');
        this.historyListEl.createDiv({ cls: 'ag-empty-hint', text: hint });
      }
      this.historyListEl.createDiv({ cls: 'ag-empty-hint', text: this.t('hist_outputs_empty') });
    } else {
      vaultOutputs.slice(0, 20).forEach((outNote) => {
        const row = this.historyListEl.createDiv({ cls: 'ag-history-item ag-output-item' });
        const head = row.createDiv({ cls: 'ag-history-item-head' });
        head.createDiv({ cls: 'ag-history-item-title', text: outNote.name });
        head.createDiv({
          cls: 'ag-history-item-time',
          text: formatRelativeTime(new Date(outNote.mtimeMs).toISOString(), lang),
        });
        const foot = row.createDiv({ cls: 'ag-history-item-foot' });
        foot.createDiv({ cls: 'ag-history-ws', text: outNote.path });
        const badges = foot.createDiv({ cls: 'ag-history-badges' });
        badges.createSpan({
          cls: `ag-mini-tag${outNote.kind === 'artifact' ? ' is-accent' : ''}`,
          text: this.t(outNote.kind === 'artifact' ? 'hist_output_artifact' : 'hist_output_session'),
        });
        row.addEventListener('click', () => {
          const af = this.app.vault.getAbstractFileByPath(outNote.path);
          if (af && 'extension' in af) {
            void this.app.workspace.getLeaf(false).openFile(af as TFile);
          }
        });
      });

      matchedVaultArtifacts.slice(0, 15).forEach(({ session, art }) => {
        const row = this.historyListEl.createDiv({ cls: 'ag-history-item ag-output-item' });
        const head = row.createDiv({ cls: 'ag-history-item-head' });
        head.createDiv({ cls: 'ag-history-item-title', text: art.name });
        head.createDiv({
          cls: 'ag-history-item-time',
          text: formatRelativeTime(session.last_modified_time, lang),
        });
        const foot = row.createDiv({ cls: 'ag-history-item-foot' });
        foot.createDiv({ cls: 'ag-history-ws', text: stripEmoji(session.title || vaultName) });
        const badges = foot.createDiv({ cls: 'ag-history-badges' });
        const impBtn = badges.createEl('button', {
          cls: 'ag-mini-action-btn is-accent',
          attr: { type: 'button' },
        });
        setIcon(impBtn.createSpan(), 'download');
        impBtn.createSpan({ text: this.t('hist_import_artifact') });
        impBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          void this.plugin.importArtifactToVault(art.path, session.conversation_id, session.title, true);
        });
        row.addEventListener('click', () => void this.openHistorySession(session));
      });
    }
  }

  private async openArchivedVaultSession(arch: VaultArchivedSession): Promise<void> {
    const existing = this.conversations.get(arch.localId);
    if (existing) {
      await this.switchToConversation(existing.localId);
      return;
    }

    const cur = this.getActiveSlot();
    let targetSlot: ConversationSlot;
    if (!cur.isBusy && cur.messages.length === 0 && cur.queue.length === 0) {
      targetSlot = cur;
    } else {
      cur.liveUi = null;
      if (cur.isBusy) new Notice(this.t('bg_moved_notice'));
      targetSlot = this.createConversationSlot(arch.title);
    }
    for (const [k, v] of this.conversations.entries()) {
      if (v === targetSlot) {
        this.conversations.delete(k);
        break;
      }
    }
    targetSlot.localId = arch.localId;
    this.conversations.set(targetSlot.localId, targetSlot);
    targetSlot.title = arch.title || this.t('new_chat');
    targetSlot.botId = arch.botId || 'default';
    targetSlot.mode = arch.engineMode || null;
    targetSlot.sessionId = arch.sessionId;
    targetSlot.sessionSource = arch.sessionSource;
    targetSlot.brainDir = arch.brainDir;
    targetSlot.artifacts = Array.isArray(arch.artifacts) ? arch.artifacts : [];
    targetSlot.messages = Array.isArray(arch.messages) ? arch.messages.slice() : [];
    targetSlot.hasUnreadDone = false;
    targetSlot.updatedAt = Date.now();
    this.activeConvId = targetSlot.localId;
    this.convPopoverOpen = false;
    this.switchTab('chat');
    await this.renderActiveSlotView();
    this.renderArtifactsBar();
    this.updateSubbar();
    this.refreshBackgroundStrip();
    this.renderQueueTray();
    this.refreshContextChips();
    this.updateSendButton();
    this.savePersistedSession();
  }

  async openHistorySession(item: AntigravitySession): Promise<void> {
    for (const existing of this.conversations.values()) {
      if (existing.sessionId === item.conversation_id) {
        await this.switchToConversation(existing.localId);
        return;
      }
    }

    const cur = this.getActiveSlot();
    let targetSlot: ConversationSlot;
    if (!cur.isBusy && cur.messages.length === 0 && cur.queue.length === 0) {
      targetSlot = cur;
    } else {
      cur.liveUi = null;
      if (cur.isBusy) new Notice(this.t('bg_moved_notice'));
      targetSlot = this.createConversationSlot();
    }

    targetSlot.sessionId = item.conversation_id;
    targetSlot.sessionSource = item._source === 'cli' ? 'agy' : 'history';
    targetSlot.title = stripEmoji(item.title || 'Session');
    targetSlot.brainDir = item._brainDir || null;
    targetSlot.artifacts = item.artifacts || [];
    targetSlot.messages = [];
    targetSlot.hasUnreadDone = false;
    targetSlot.updatedAt = Date.now();
    this.activeConvId = targetSlot.localId;
    this.convPopoverOpen = false;
    this.switchTab('chat');

    this.messagesEl.empty();
    this.renderArtifactsBar();
    this.updateSubbar();
    this.refreshBackgroundStrip();
    this.renderQueueTray();
    this.updateSendButton();

    const loading = this.messagesEl.createDiv({ cls: 'ag-empty-hint', text: '...' });
    const parsed = this.plugin.sessionStore.getTranscript(item.conversation_id, item._brainDir);
    loading.remove();

    if (parsed.length === 0) {
      await this.appendMessage({
        role: 'assistant',
        text: `**${targetSlot.title}** — No readable transcript entries found.`,
        author: 'Synapse',
        time: item.last_modified_time,
      });
      return;
    }

    // Keep FULL transcript in slot.messages so Export captures every turn while rendering latest window fast
    const allMsgs: ChatMessage[] = parsed.map((m) => ({
      role: m.role,
      text: m.text,
      thinking: m.thinking || '',
      author: m.role === 'user' ? this.t('user_label') : 'Antigravity',
      time: m.time,
    }));
    targetSlot.messages = allMsgs;
    if (targetSlot.localId === this.activeConvId) {
      await this.renderActiveSlotView();
    }
    this.updateSubbar();
    this.refreshBackgroundStrip();
    this.savePersistedSession();
  }

  async syncActiveSession(): Promise<void> {
    const slot = this.getActiveSlot();
    if (!slot.sessionId || slot.isBusy) return;
    const parsed = this.plugin.sessionStore.getTranscript(
      slot.sessionId,
      slot.brainDir || undefined
    );
    if (parsed.length === 0) {
      new Notice(this.t('sync_session_none'));
      return;
    }

    if (slot.brainDir) {
      const convDir = path.join(slot.brainDir, slot.sessionId);
      const arts = this.plugin.sessionStore.listArtifactsSync(convDir);
      if (arts.length > 0) {
        slot.artifacts = arts;
        if (slot.localId === this.activeConvId) this.renderArtifactsBar();
      }
    }

    const prevLen = slot.messages.length;
    const prevLast = slot.messages[prevLen - 1]?.text || '';
    const nextLast = parsed[parsed.length - 1]?.text || '';
    if (parsed.length === prevLen && prevLast === nextLast) {
      new Notice(this.t('sync_session_none'));
      return;
    }

    const allMsgs: ChatMessage[] = parsed.map((m) => ({
      role: m.role,
      text: m.text,
      thinking: m.thinking || '',
      author: m.role === 'user' ? this.t('user_label') : 'Antigravity',
      time: m.time,
    }));
    slot.messages = allMsgs;
    slot.updatedAt = Date.now();
    if (slot.localId === this.activeConvId) {
      await this.renderActiveSlotView();
    }
    this.updateSubbar();
    this.savePersistedSession();
    new Notice(this.t('sync_session_done', { n: Math.max(1, parsed.length - prevLen) }));
  }

  /* ---------- Tab 1: Subbar, Background Switcher, Artifacts & Composer ---------- */

  updateSubbar(): void {
    if (!this.subbarEl) return;
    const slot = this.getActiveSlot();
    this.subbarEl.empty();

    const left = this.subbarEl.createDiv({ cls: 'ag-subbar-left' });
    const dotCls = slot.isBusy
      ? ' is-busy'
      : this.lastDoneSlotId === slot.localId && this.lastDoneKind === 'error'
      ? ' is-error'
      : this.lastDoneSlotId === slot.localId && this.lastDoneKind === 'done'
      ? ' is-done'
      : '';
    left.createSpan({ cls: `ag-status-dot${dotCls}` });

    const vaultName = path.basename(this.plugin.getBasePath()) || 'Vault';
    left.createSpan({ cls: 'ag-vault-badge', text: vaultName });
    left.createSpan({ cls: 'ag-subbar-sep', text: '/' });
    left.createSpan({
      cls: 'ag-session-label',
      text: slot.title || this.t('new_chat'),
    });

    const right = this.subbarEl.createDiv({ cls: 'ag-subbar-right' });

    const convs = this.getManageableConversations();
    const bgBusyCount = convs.filter((s) => s.localId !== slot.localId && s.isBusy).length;
    const bgUnreadCount = convs.filter((s) => s.localId !== slot.localId && !s.isBusy && s.hasUnreadDone).length;
    if (convs.length > 1 || bgBusyCount > 0 || bgUnreadCount > 0) {
      const convBtn = right.createEl('button', {
        cls: `ag-pill-btn ag-convs-pill${bgBusyCount > 0 ? ' is-running' : bgUnreadCount > 0 ? ' is-done' : ''}`,
        attr: { type: 'button', title: this.t('bg_convs_btn', { n: convs.length }) },
      });
      setIcon(convBtn.createSpan(), 'layers');
      const label =
        bgBusyCount > 0
          ? this.t('bg_running_badge', { n: bgBusyCount })
          : bgUnreadCount > 0
          ? this.t('bg_done_badge', { n: bgUnreadCount })
          : this.t('bg_convs_btn', { n: convs.length });
      convBtn.createSpan({ text: label });
      convBtn.addEventListener('click', () => {
        this.convPopoverOpen = !this.convPopoverOpen;
        this.renderConvPopover();
      });
    } else {
      this.convPopoverOpen = false;
    }

    const pendingProposals = this.plugin.mcpProposals.listPending();
    if (pendingProposals.length > 0 && !slot.isBusy) {
      const mcpBtn = right.createEl('button', {
        cls: 'ag-pill-btn is-primary',
        attr: { title: this.t('mcp_proposals_title') },
      });
      setIcon(mcpBtn.createSpan(), 'git-pull-request');
      mcpBtn.createSpan({
        text: this.t('mcp_pending_badge', { n: pendingProposals.length }),
      });
      mcpBtn.addEventListener('click', () => this.plugin.openConnectorModal('mcp'));
    }
    if (
      slot.sessionId &&
      !slot.isBusy &&
      (slot.sessionSource === 'history' || slot.sessionSource === 'agy')
    ) {
      const syncBtn = right.createEl('button', {
        cls: 'ag-pill-btn',
        attr: { title: this.t('sync_session_btn') },
      });
      setIcon(syncBtn.createSpan(), 'refresh-cw');
      syncBtn.addEventListener('click', () => void this.syncActiveSession());
    }
    if (slot.messages.length > 0) {
      const copyChatBtn = right.createEl('button', {
        cls: 'ag-pill-btn ag-copy-chat-btn',
        attr: { type: 'button', title: this.t('copy_chat_title') },
      });
      const copyChatIco = copyChatBtn.createSpan();
      setIcon(copyChatIco, 'copy');
      const copyChatLbl = copyChatBtn.createSpan({ text: this.t('copy') });
      copyChatBtn.addEventListener('click', () => {
        const transcript = this.formatSlotConversationMarkdown(slot);
        void this.writeClipboardWithFeedback(
          copyChatBtn,
          copyChatIco,
          copyChatLbl,
          transcript,
          this.t('copy'),
          true
        );
      });

      const exportBtn = right.createEl('button', {
        cls: 'ag-pill-btn',
        attr: { title: this.t('export_btn') },
      });
      setIcon(exportBtn.createSpan(), 'download');
      exportBtn.createSpan({ text: this.t('export_btn') });
      exportBtn.addEventListener('click', () => void this.exportCurrentSession());
    }

    if (slot.messages.length > 0 || slot.queue.length > 0 || slot.isBusy || convs.length > 1) {
      const delChatBtn = right.createEl('button', {
        cls: 'ag-pill-btn ag-delete-chat-btn is-danger-hover',
        attr: { type: 'button', title: this.t('delete_chat_title') },
      });
      setIcon(delChatBtn.createSpan(), 'trash-2');
      delChatBtn.createSpan({ cls: 'ag-pill-label', text: this.t('delete_chat_btn') });
      delChatBtn.addEventListener('click', () => this.deleteConversation(slot.localId));
    }
    this.renderConvPopover();
  }

  private refreshBackgroundStrip(): void {
    if (!this.bgStripEl) return;
    this.bgStripEl.empty();

    const bgSlots = this.getManageableConversations().filter(
      (s) => s.localId !== this.activeConvId && (s.isBusy || s.hasUnreadDone || s.queue.length > 0)
    );
    if (bgSlots.length === 0) {
      this.bgStripEl.removeClass('is-visible');
      return;
    }

    this.bgStripEl.addClass('is-visible');
    bgSlots.forEach((slot) => {
      const chip = this.bgStripEl.createDiv({
        cls: `ag-bg-card${slot.isBusy ? ' is-running' : slot.hasUnreadDone ? ' is-done' : ''}`,
      });
      chip.createSpan({ cls: `ag-status-dot${slot.isBusy ? ' is-busy' : ' is-done'}` });

      const sec = slot.startedAt ? Math.max(0, Math.floor((Date.now() - slot.startedAt) / 1000)) : 0;
      const stateTxt = slot.isBusy
        ? this.t('bg_strip_running', { t: formatDuration(sec) })
        : slot.hasUnreadDone
        ? this.t('bg_strip_done')
        : this.t('bg_strip_queued', { n: slot.queue.length });
      chip.createSpan({ cls: 'ag-bg-state', text: stateTxt });
      chip.createSpan({
        cls: 'ag-bg-title',
        text: stripEmoji(slot.title || this.t('new_chat')),
        attr: { title: slot.statusText || slot.title },
      });
      if (slot.isBusy && slot.queue.length > 0) {
        chip.createSpan({
          cls: 'ag-mini-tag is-accent',
          text: this.t('bg_strip_queued', { n: slot.queue.length }),
        });
      }

      const actions = chip.createDiv({ cls: 'ag-bg-actions' });
      const switchBtn = actions.createEl('button', {
        cls: 'ag-mini-action-btn is-accent',
        text: this.t('bg_switch_btn'),
        attr: { type: 'button' },
      });
      switchBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void this.switchToConversation(slot.localId);
      });

      if (slot.isBusy) {
        const stopBtn = actions.createEl('button', {
          cls: 'ag-mini-action-btn is-danger',
          attr: { type: 'button', title: this.t('bg_stop_conv') },
        });
        setIcon(stopBtn.createSpan(), 'square');
        stopBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.stopSlotExecution(slot, false);
        });
      } else if (slot.hasUnreadDone) {
        const dismissBtn = actions.createEl('button', {
          cls: 'ag-mini-action-btn',
          attr: { type: 'button', title: this.t('queue_remove') },
        });
        setIcon(dismissBtn.createSpan(), 'x');
        dismissBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          slot.hasUnreadDone = false;
          this.updateSubbar();
          this.refreshBackgroundStrip();
        });
      }

      chip.addEventListener('click', () => void this.switchToConversation(slot.localId));
    });
  }

  private renderConvPopover(): void {
    if (!this.convPopoverEl) return;
    this.convPopoverEl.empty();
    if (!this.convPopoverOpen) {
      this.convPopoverEl.removeClass('is-open');
      return;
    }

    const convs = this.getManageableConversations();
    if (convs.length === 0) {
      this.convPopoverOpen = false;
      this.convPopoverEl.removeClass('is-open');
      return;
    }

    this.convPopoverEl.addClass('is-open');
    convs.forEach((slot) => {
      const isCurrent = slot.localId === this.activeConvId;
      const row = this.convPopoverEl.createDiv({
        cls: `ag-conv-row${isCurrent ? ' is-current' : ''}${slot.isBusy ? ' is-running' : ''}`,
      });
      row.createSpan({ cls: `ag-status-dot${slot.isBusy ? ' is-busy' : slot.hasUnreadDone ? ' is-done' : ''}` });

      const info = row.createDiv({ cls: 'ag-conv-row-info' });
      info.createDiv({
        cls: 'ag-conv-row-title',
        text: stripEmoji(slot.title || this.t('new_chat')),
      });
      const sec = slot.startedAt ? Math.max(0, Math.floor((Date.now() - slot.startedAt) / 1000)) : 0;
      const subParts: string[] = [];
      if (slot.isBusy) {
        subParts.push(this.t('bg_strip_running', { t: formatDuration(sec) }));
      } else if (slot.hasUnreadDone) {
        subParts.push(this.t('bg_state_done'));
      } else {
        subParts.push(`${slot.messages.length} msgs`);
      }
      if (slot.queue.length > 0) {
        subParts.push(this.t('bg_strip_queued', { n: slot.queue.length }));
      }
      info.createDiv({ cls: 'ag-conv-row-meta', text: subParts.join(' · ') });

      const btns = row.createDiv({ cls: 'ag-conv-row-actions' });
      if (slot.isBusy) {
        const stopBtn = btns.createEl('button', {
          cls: 'ag-mini-action-btn is-danger',
          text: this.t('bg_stop_conv'),
          attr: { type: 'button' },
        });
        stopBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.stopSlotExecution(slot, false);
        });
      } else if (convs.length > 1 || slot.messages.length > 0 || slot.queue.length > 0) {
        const rmBtn = btns.createEl('button', {
          cls: 'ag-mini-action-btn is-danger-hover',
          attr: { type: 'button', title: this.t('delete_chat_title') },
        });
        setIcon(rmBtn.createSpan(), 'trash-2');
        rmBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          return this.deleteConversation(slot.localId);
        });
      }

      row.addEventListener('click', () => {
        this.convPopoverOpen = false;
        void this.switchToConversation(slot.localId);
      });
    });
  }

  private removeIdleSlot(localId: string): void {
    const slot = this.conversations.get(localId);
    if (!slot || slot.isBusy || localId === this.activeConvId) return;
    void this.deleteConversation(localId);
  }

  async deleteConversation(localId: string = this.activeConvId): Promise<void> {
    const slot = this.conversations.get(localId);
    const deletingCurrent = localId === this.activeConvId;
    if (slot) {
      if (slot.isBusy) {
        this.stopSlotExecution(slot, true);
      }
      slot.liveUi = null;
      slot.queue = [];
      slot.messages = [];
      this.conversations.delete(localId);
    }

    this.plugin.vaultIsolation?.deleteArchivedSession(localId);
    if (this.plugin.daemonClient?.isConnected()) {
      void this.plugin.daemonClient.deleteSession(localId).catch(() => undefined);
    }
    const remaining = this.getManageableConversations();

    if (deletingCurrent) {
      const next = remaining[0] || this.createConversationSlot();
      this.activeConvId = next.localId;
      next.hasUnreadDone = false;
      this.convPopoverOpen = false;
      this.botPopoverOpen = false;
      this.autoScrollSticky = true;
    } else if (remaining.length <= 1) {
      this.convPopoverOpen = false;
    }

    this.renderArtifactsBar();
    this.updateSubbar();
    this.refreshBackgroundStrip();
    this.renderQueueTray();
    this.refreshContextChips();
    this.renderBotPopover();
    this.updateSendButton();
    this.plugin.updateStatusBar(this.hasAnyBusySlot());
    this.savePersistedSession();
    if (this.activeTab === 'history') this.renderHistoryList();
    if (deletingCurrent) {
      await this.renderActiveSlotView();
    }
    new Notice(this.t('delete_chat_done'));
  }

  private deleteSingleMessage(
    slot: ConversationSlot,
    msg: ChatMessage,
    card?: HTMLElement
  ): void {
    const idx = slot.messages.indexOf(msg);
    if (idx === -1) return;
    slot.messages.splice(idx, 1);
    slot.updatedAt = Date.now();
    card?.remove();
    if (msg.id && this.plugin.daemonClient?.isConnected()) {
      void this.plugin.daemonClient
        .deleteMessage(slot.localId, msg.id)
        .catch(() => undefined);
    }

    if (slot.messages.length === 0) {
      slot.sessionId = null;
      slot.sessionSource = null;
      slot.brainDir = null;
      slot.artifacts = [];
      slot.title = this.t('new_chat');
      this.plugin.vaultIsolation?.deleteArchivedSession(slot.localId);
    } else {
      const firstUser = slot.messages.find((m) => m.role === 'user');
      if (firstUser?.text) {
        slot.title = firstUser.text.replace(/\s+/g, ' ').trim().slice(0, 28) || this.t('new_chat');
      }
      this.archiveSlotToVaultHistory(slot);
    }

    if (slot.localId === this.activeConvId) {
      if (slot.messages.length === 0 && !slot.isBusy) {
        this.renderWelcome();
      } else if (!this.messagesEl.querySelector('.ag-msg-regen')) {
        const lastMsg = slot.messages[slot.messages.length - 1];
        if (lastMsg?.role === 'assistant') {
          const cards = this.messagesEl.querySelectorAll('.ag-msg.is-assistant');
          const lastCard = cards[cards.length - 1] as HTMLElement | undefined;
          if (lastCard) {
            this.appendAssistantActions(
              lastCard,
              stripEmoji(lastMsg.text || ''),
              lastMsg.selectionMeta || null,
              true,
              lastMsg.isError === true
            );
          }
        }
      }
    }

    this.updateSubbar();
    this.refreshBackgroundStrip();
    this.savePersistedSession();
    if (this.activeTab === 'history') this.renderHistoryList();
    new Notice(this.t('delete_msg_done'));
  }

  private ensureBgUiTicker(): void {
    const anyBusy = this.hasAnyBusySlot();
    if (anyBusy && !this.bgUiTicker) {
      this.bgUiTicker = setInterval(() => {
        if (!this.hasAnyBusySlot()) {
          if (this.bgUiTicker) {
            clearInterval(this.bgUiTicker);
            this.bgUiTicker = null;
          }
          return;
        }
        const active = this.getActiveSlot();
        if (active.isBusy && active.liveUi?.initLabel?.isConnected && !active.liveUi.hasReplyText) {
          const sec = active.startedAt ? Math.max(0, Math.floor((Date.now() - active.startedAt) / 1000)) : 0;
          active.liveUi.initLabel.textContent = `${active.statusText || this.t('agy_thinking')}（${formatDuration(sec)}）`;
        }
        if (this.hasBackgroundActivity()) {
          this.refreshBackgroundStrip();
          if (this.convPopoverOpen) this.renderConvPopover();
        }
        if (this.activeTab === 'history') {
          this.renderHistoryList();
        }
      }, 1000);
    } else if (!anyBusy && this.bgUiTicker) {
      clearInterval(this.bgUiTicker);
      this.bgUiTicker = null;
    }
  }

  async switchToConversation(localId: string): Promise<void> {
    const target = this.conversations.get(localId);
    if (!target) return;

    const cur = this.conversations.get(this.activeConvId);
    if (cur && cur.localId !== target.localId) {
      cur.liveUi = null;
      if (!cur.isBusy && cur.messages.length === 0 && cur.queue.length === 0) {
        this.conversations.delete(cur.localId);
      }
    }

    this.activeConvId = target.localId;
    target.hasUnreadDone = false;
    this.convPopoverOpen = false;
    this.botPopoverOpen = false;
    this.switchTab('chat');

    await this.renderActiveSlotView();
    this.renderArtifactsBar();
    this.updateSubbar();
    this.refreshBackgroundStrip();
    this.renderQueueTray();
    this.refreshContextChips();
    this.renderBotPopover();
    this.updateSendButton();
    this.syncMessagesBottomPadding(true);
    this.savePersistedSession();
  }

  renderArtifactsBar(): void {
    this.artifactsBarEl.empty();
    if (!this.currentArtifacts || this.currentArtifacts.length === 0) {
      this.artifactsBarEl.removeClass('is-visible');
      return;
    }

    this.artifactsBarEl.addClass('is-visible');
    const title = this.artifactsBarEl.createDiv({ cls: 'ag-artifacts-title' });
    setIcon(title.createSpan(), 'layers');
    title.createSpan({
      text: this.t('artifacts_header', { n: this.currentArtifacts.length }),
    });

    const list = this.artifactsBarEl.createDiv({ cls: 'ag-artifacts-list' });
    this.currentArtifacts.forEach((art) => {
      const chip = list.createEl('button', {
        cls: 'ag-artifact-chip',
        attr: { title: art.name },
      });
      setIcon(chip.createSpan(), 'file-down');
      chip.createSpan({ cls: 'ag-artifact-name', text: art.name });
      chip.addEventListener('click', async () => {
        await this.plugin.importArtifactToVault(
          art.path,
          this.currentSessionId || '',
          this.currentSessionTitle
        );
      });
    });
  }

  private syncMessagesBottomPadding(forceKeepBottom = false): void {
    if (!this.messagesEl || !this.composerWrapEl) return;

    // Keep floating Liquid Glass composer cleanly above Obsidian's bottom-right .status-bar overlay
    const wrapRect = this.composerWrapEl.getBoundingClientRect?.();
    if (wrapRect && wrapRect.height > 0 && typeof document !== 'undefined') {
      let sbClearance = 12;
      const statusBar = document.querySelector?.('.status-bar') as HTMLElement | null;
      const sbRect = statusBar?.getBoundingClientRect?.();
      if (
        sbRect &&
        sbRect.height > 0 &&
        sbRect.left < wrapRect.right - 4 &&
        sbRect.right > wrapRect.left + 4 &&
        wrapRect.bottom > sbRect.top - 4
      ) {
        sbClearance = Math.min(58, Math.max(14, Math.ceil(wrapRect.bottom - sbRect.top) + 16));
      } else if (this.composerWrapEl.closest?.('.workspace-split.mod-right-split')) {
        sbClearance = 36;
      }
      if (Math.abs(sbClearance - this.lastSbClearance) >= 2) {
        this.lastSbClearance = sbClearance;
        if (typeof this.composerWrapEl.style?.setProperty === 'function') {
          this.composerWrapEl.style.setProperty('--ag-sb-clearance', `${sbClearance}px`);
        }
      }
    }

    const updatedRect = this.composerWrapEl.getBoundingClientRect?.() || wrapRect;
    const prevPad = this.lastComposerHeight || 156;
    const h = updatedRect?.height || 0;
    if (h <= 0) return;
    const nextPad = Math.max(156, Math.ceil(h) + 14);
    if (Math.abs(nextPad - prevPad) < 2) {
      this.updateScrollBottomButton();
      return;
    }
    const distFromBottom =
      this.messagesEl.scrollHeight - this.messagesEl.scrollTop - this.messagesEl.clientHeight;
    this.lastComposerHeight = nextPad;
    this.messagesEl.style.paddingBottom = `${nextPad}px`;
    if (typeof this.scrollBottomBtnEl?.style?.setProperty === 'function') {
      this.scrollBottomBtnEl.style.setProperty('--ag-scroll-btn-bottom', `${Math.ceil(h) + 8}px`);
    }
    if (forceKeepBottom || distFromBottom < 110) {
      this.scrollToBottom(false, true);
    } else {
      this.updateScrollBottomButton();
    }
  }

  private buildComposer(root: HTMLElement): void {
    const wrap = root.createDiv({ cls: 'ag-composer-wrap' });
    this.composerWrapEl = wrap;
    this.slashMenuEl = wrap.createDiv({ cls: 'ag-slash-menu' });
    this.botPopoverEl = wrap.createDiv({ cls: 'ag-bot-popover' });

    const box = wrap.createDiv({ cls: 'ag-composer' });
    this.bindComposerDrop(box);
    this.queueBarEl = box.createDiv({ cls: 'ag-queue-tray' });
    this.ctxRowEl = box.createDiv({ cls: 'ag-ctx-row' });
    this.imageStripEl = box.createDiv({ cls: 'ag-image-strip' });
    this.voiceBarEl = box.createDiv({ cls: 'ag-voice-bar' });

    if (typeof ResizeObserver !== 'undefined') {
      this.composerResizeObserver?.disconnect();
      let rafScheduled = false;
      this.composerResizeObserver = new ResizeObserver(() => {
        if (rafScheduled) return;
        rafScheduled = true;
        const schedule = typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame
          : (fn: () => void) => setTimeout(fn, 16);
        schedule(() => {
          rafScheduled = false;
          this.syncMessagesBottomPadding();
        });
      });
      this.composerResizeObserver.observe(wrap);
    }

    this.inputEl = box.createEl('textarea', {
      cls: 'ag-textarea',
      attr: { placeholder: this.t('placeholder') },
    });
    this.inputEl.placeholder = this.t('placeholder');

    this.inputEl.addEventListener('input', () => {
      this.inputEl.style.height = 'auto';
      this.inputEl.style.height = `${Math.min(this.inputEl.scrollHeight, 150)}px`;
      this.handleComposerInputAssist();
      this.updateQueueButtonState();
      if (this.draftSaveTimer) clearTimeout(this.draftSaveTimer);
      this.draftSaveTimer = setTimeout(() => {
        this.draftSaveTimer = null;
        this.savePersistedSession();
      }, 350);
    });

    this.inputEl.addEventListener('keydown', (e: KeyboardEvent) => {
      if (this.slashMatches.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          this.slashSelectedIdx = (this.slashSelectedIdx + 1) % this.slashMatches.length;
          this.renderSlashMenu();
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          this.slashSelectedIdx =
            (this.slashSelectedIdx - 1 + this.slashMatches.length) % this.slashMatches.length;
          this.renderSlashMenu();
          return;
        }
        if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing) {
          e.preventDefault();
          void this.applySlashCommand(this.slashMatches[this.slashSelectedIdx]);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          this.closeSlashMenu();
          return;
        }
      }

      if (e.key === 'Escape' && this.botPopoverOpen) {
        e.preventDefault();
        this.botPopoverOpen = false;
        this.renderBotPopover();
        return;
      }

      if (e.key === 'Escape' && this.voiceState !== 'idle') {
        e.preventDefault();
        this.cancelVoiceSession(false);
        return;
      }

      if (e.key === 'Escape' && this.isBusy) {
        e.preventDefault();
        this.stopCurrentExecution(false);
        return;
      }

      if (e.key === 'ArrowUp' && !this.inputEl.value && !this.isBusy) {
        for (let i = this.messages.length - 1; i >= 0; i--) {
          if (this.messages[i].role === 'user' && this.messages[i].text) {
            e.preventDefault();
            this.inputEl.value = this.messages[i].text;
            this.inputEl.style.height = 'auto';
            this.inputEl.style.height = `${Math.min(this.inputEl.scrollHeight, 150)}px`;
            return;
          }
        }
      }

      if (((e.key === 'Enter' && !e.shiftKey) || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) && !e.isComposing) {
        e.preventDefault();
        this.handleSendClick();
      }
    });

    this.inputEl.addEventListener('blur', () => {
      this.closeSlashMenu();
    });

    const handledPaste = new WeakSet<Event>();
    const handlePaste = (e: ClipboardEvent) => {
      if (handledPaste.has(e) || e.defaultPrevented) return;
      const files = this.extractClipboardImages(e.clipboardData);
      if (files.length === 0) return;
      handledPaste.add(e);
      e.preventDefault();
      e.stopPropagation();
      void this.attachImageFiles(files);
    };
    this.inputEl.addEventListener('paste', handlePaste as EventListener);
    box.addEventListener('paste', ((e: ClipboardEvent) => {
      if (e.target === this.inputEl) return;
      handlePaste(e);
    }) as EventListener);

    const bar = box.createDiv({ cls: 'ag-composer-bar' });
    const left = bar.createDiv({ cls: 'ag-composer-left' });

    const modeWrap = left.createDiv({ cls: 'ag-mode-wrap' });
    this.modeSelectEl = modeWrap.createEl('select', { cls: 'ag-mode-select' });
    this.refreshModeSelect();
    setIcon(modeWrap.createSpan({ cls: 'ag-mode-caret' }), 'chevron-down');
    this.modeSelectEl.addEventListener('change', async () => {
      this.plugin.settings.engineMode = this.modeSelectEl!.value as EngineMode;
      await this.plugin.saveSettings();
      if (this.messages.length === 0) this.renderWelcome();
      const noticeLabel =
        this.plugin.settings.engineMode === 'api'
          ? `${getApiModeShortLabel(this.plugin.settings, this.plugin.getResolvedLang())} (${this.plugin.settings.apiModel})`
          : this.t(`engine_${this.plugin.settings.engineMode}`);
      new Notice(noticeLabel);
    });

    this.runModeWrapEl = left.createDiv({ cls: 'ag-mode-wrap ag-runmode-wrap' });
    this.runModeSelectEl = this.runModeWrapEl.createEl('select', { cls: 'ag-runmode-select' });
    const runModeDefs: Array<{ val: ChatRunMode; label: string }> = [
      { val: 'direct', label: 'Direct' },
      { val: 'plan', label: 'Plan' },
      { val: 'swarm', label: 'Swarm' },
      { val: 'goal', label: 'Goal' },
    ];
    runModeDefs.forEach((opt) => {
      const optEl = this.runModeSelectEl!.createEl('option', { value: opt.val, text: opt.label });
      if (opt.val === this.runMode) optEl.selected = true;
    });
    this.runModeSelectEl.value = this.runMode;
    this.runModeSelectEl.addEventListener('change', () => {
      this.runMode = (this.runModeSelectEl?.value as ChatRunMode) || 'direct';
    });
    setIcon(this.runModeWrapEl.createSpan({ cls: 'ag-mode-caret' }), 'chevron-down');
    this.refreshDaemonUi();

    this.writebackPillEl = left.createEl('button', { cls: 'ag-toggle-pill' });
    this.updateWritebackPill();
    this.writebackPillEl.addEventListener('click', async () => {
      const order: Array<'active' | 'daily' | 'off'> = ['active', 'daily', 'off'];
      const curIdx = order.indexOf(this.plugin.settings.writebackMode);
      this.plugin.settings.writebackMode = order[(curIdx + 1) % order.length];
      await this.plugin.saveSettings();
      this.updateWritebackPill();
    });

    const right = bar.createDiv({ cls: 'ag-composer-right' });

    this.micBtnEl = right.createEl('button', {
      cls: 'ag-mic-btn',
      attr: {
        type: 'button',
        title: getVoiceBackendHint(this.plugin.settings, this.plugin.getResolvedLang()),
      },
    });
    this.updateMicButton();
    this.micBtnEl.addEventListener('click', () => {
      void this.handleMicClick();
    });

    this.queueBtnEl = right.createEl('button', {
      cls: 'ag-queue-btn',
      attr: { type: 'button', title: this.t('queue_btn_title') },
    });
    setIcon(this.queueBtnEl.createSpan(), 'list-plus');
    this.queueBtnEl.createSpan({ cls: 'ag-queue-btn-label', text: this.t('queue_btn') });
    this.queueBtnEl.addEventListener('click', () => {
      const slot = this.getActiveSlot();
      const raw = this.inputEl.value.trim();
      const imgs = this.pendingImages.length > 0 ? this.pendingImages.splice(0) : [];
      if (raw || imgs.length > 0) {
        this.closeSlashMenu();
        this.inputEl.value = '';
        this.inputEl.style.height = 'auto';
        if (imgs.length > 0) this.renderImageStrip();
        this.enqueueIntoSlot(
          slot,
          raw || this.t('img_default_prompt'),
          imgs.length > 0 ? { images: imgs } : {},
          !slot.isBusy
        );
        this.updateQueueButtonState();
      } else if (slot.queue.length > 0) {
        this.renderQueueTray();
      } else {
        this.inputEl.focus?.();
        new Notice(this.t('queue_idle_hint'));
      }
    });

    this.sendBtnEl = right.createEl('button', { cls: 'ag-send-btn' });
    this.updateSendButton();
    this.sendBtnEl.addEventListener('click', () => {
      if (this.isBusy) this.stopCurrentExecution(false);
      else this.handleSendClick();
    });
  }

  refreshVoiceUi(): void {
    this.updateMicButton();
  }

  refreshModeSelect(): void {
    if (!this.modeSelectEl) return;
    const lang = this.plugin.getResolvedLang();
    const modes: EngineMode[] = ['agy', 'claude', 'codex', 'fbp', 'api'];
    this.modeSelectEl.empty();
    modes.forEach((val) => {
      const label =
        val === 'api'
          ? getApiModeShortLabel(this.plugin.settings, lang)
          : this.t(`engine_${val}`);
      const opt = this.modeSelectEl!.createEl('option', {
        value: val,
        text: label,
      });
      if (val === this.plugin.settings.engineMode) opt.selected = true;
    });
    this.modeSelectEl.value = this.plugin.settings.engineMode;
    this.refreshContextChips();
    this.renderBotPopover();
    if (this.messages.length === 0 && this.messagesEl) {
      this.renderWelcome();
    }
  }

  private updateMicButton(): void {
    if (!this.micBtnEl) return;
    this.micBtnEl.empty();
    this.micBtnEl.removeClass('is-recording', 'is-transcribing');
    if (this.voiceState === 'recording') {
      this.micBtnEl.addClass('is-recording');
      this.micBtnEl.setAttribute('title', this.t('voice_btn_stop'));
      setIcon(this.micBtnEl.createSpan(), 'square');
      this.micBtnEl.createSpan({ text: this.t('voice_pill_stop') });
    } else if (this.voiceState === 'transcribing') {
      this.micBtnEl.addClass('is-transcribing');
      this.micBtnEl.setAttribute('title', this.t('voice_cancel'));
      setIcon(this.micBtnEl.createSpan(), 'loader-2');
      this.micBtnEl.createSpan({ text: this.t('voice_pill_transcribing') });
    } else {
      this.micBtnEl.setAttribute('title', getVoiceBackendHint(this.plugin.settings, this.plugin.getResolvedLang()));
      setIcon(this.micBtnEl.createSpan(), 'mic');
      this.micBtnEl.createSpan({ text: this.t('voice_pill_idle') });
    }
  }

  private cleanupAudioHardware(): void {
    if (this.voiceRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.voiceRafId);
      this.voiceRafId = null;
    }
    if (this.voiceTimerId) {
      clearInterval(this.voiceTimerId);
      this.voiceTimerId = null;
    }
    if (this.activeMediaStream) {
      this.activeMediaStream.getTracks().forEach((tr) => {
        try {
          tr.stop();
        } catch {
          // ignore
        }
      });
      this.activeMediaStream = null;
    }
    if (this.activeAudioCtx) {
      void this.activeAudioCtx.close().catch(() => undefined);
      this.activeAudioCtx = null;
    }
    this.activeMediaRecorder = null;
  }

  private clearVoicePreviewUrl(): void {
    if (this.voicePreviewUrl && typeof URL !== 'undefined') {
      try {
        URL.revokeObjectURL(this.voicePreviewUrl);
      } catch {
        // ignore
      }
      this.voicePreviewUrl = null;
    }
  }

  private hideVoiceBar(): void {
    if (!this.voiceBarEl) return;
    this.voiceBarEl.removeClass('is-visible', 'is-setup');
    this.voiceBarEl.empty();
    this.clearVoicePreviewUrl();
    this.syncMessagesBottomPadding();
  }

  private cancelVoiceSession(silent = false): void {
    this.voiceCancelled = true;
    if (this.activeWebSpeechRec) {
      try {
        this.activeWebSpeechRec.abort?.();
        this.activeWebSpeechRec.stop?.();
      } catch {
        // ignore
      }
      this.activeWebSpeechRec = null;
    }
    if (this.activeMediaRecorder && this.activeMediaRecorder.state !== 'inactive') {
      try {
        this.activeMediaRecorder.stop();
      } catch {
        // ignore
      }
    }
    if (this.voiceAbort) {
      this.voiceAbort.abort();
      this.voiceAbort = null;
    }
    this.cleanupAudioHardware();
    this.voiceState = 'idle';
    this.updateMicButton();
    if (!silent) this.hideVoiceBar();
  }

  private insertTranscribedText(rawText: string, provider: string): void {
    const clean = rawText.trim();
    if (!clean) {
      new Notice(this.t('voice_empty_toast'));
      return;
    }
    const existing = this.inputEl.value;
    const start = typeof this.inputEl.selectionStart === 'number' ? this.inputEl.selectionStart : existing.length;
    const end = typeof this.inputEl.selectionEnd === 'number' ? this.inputEl.selectionEnd : existing.length;
    const before = existing.slice(0, start);
    const after = existing.slice(end);
    const needLeadSpace = before.length > 0 && !/[\s\n]$/.test(before);
    const needTrailSpace = after.length > 0 && !/^[\s\n]/.test(after);
    const inserted = `${needLeadSpace ? ' ' : ''}${clean}${needTrailSpace ? ' ' : ''}`;
    this.inputEl.value = `${before}${inserted}${after}`;
    const nextPos = before.length + inserted.length;
    this.inputEl.setSelectionRange?.(nextPos, nextPos);
    this.inputEl.style.height = 'auto';
    this.inputEl.style.height = `${Math.min(this.inputEl.scrollHeight, 150)}px`;
    this.inputEl.focus();
    new Notice(this.t('voice_done_toast', { provider }));

    if (this.plugin.settings.sttAutoSend) {
      this.handleSendClick();
    }
  }

  private showVoiceClipSetupCard(wavBytes: Uint8Array, noteMessage?: string): void {
    this.clearVoicePreviewUrl();
    const copyBytes = new Uint8Array(wavBytes.byteLength);
    copyBytes.set(wavBytes);
    const wavBlob = new Blob([copyBytes.buffer], { type: 'audio/wav' });
    this.voicePreviewUrl = URL.createObjectURL(wavBlob);

    this.voiceBarEl.empty();
    this.voiceBarEl.addClass('is-visible', 'is-setup');

    const head = this.voiceBarEl.createDiv({ cls: 'ag-voice-setup-head' });
    setIcon(head.createSpan(), 'volume-2');
    head.createSpan({
      cls: 'ag-voice-setup-msg',
      text: noteMessage || this.t('voice_setup_hint'),
    });
    const closeBtn = head.createEl('button', {
      cls: 'ag-voice-close-btn',
      attr: { type: 'button', title: this.t('voice_cancel') },
    });
    setIcon(closeBtn.createSpan(), 'x');
    closeBtn.addEventListener('click', () => this.hideVoiceBar());

    const controlsRow = this.voiceBarEl.createDiv({ cls: 'ag-voice-setup-controls' });
    const audioEl = controlsRow.createEl('audio', {
      cls: 'ag-voice-audio',
      attr: { controls: '' },
    });
    audioEl.src = this.voicePreviewUrl;

    const btnGroup = controlsRow.createDiv({ cls: 'ag-voice-setup-actions' });
    const saveBtn = btnGroup.createEl('button', { cls: 'ag-pill-btn', attr: { type: 'button' } });
    setIcon(saveBtn.createSpan(), 'save');
    saveBtn.createSpan({ text: this.t('voice_save_vault') });
    saveBtn.addEventListener('click', async () => {
      try {
        const folder = (this.plugin.settings.archiveFolder || 'Synapse').replace(/\/+$/, '');
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const targetPath = `${folder}/voice-${stamp}.wav`;
        await this.app.vault.createFolder(folder).catch(() => undefined);
        const ab = copyBytes.buffer.slice(copyBytes.byteOffset, copyBytes.byteOffset + copyBytes.byteLength);
        await this.app.vault.createBinary(targetPath, ab);
        new Notice(this.t('voice_saved_vault', { path: targetPath }));
        this.insertTranscribedText(`![[${targetPath}]]`, 'Vault Audio');
        this.hideVoiceBar();
      } catch (err) {
        new Notice(`Save failed: ${(err as Error).message}`);
      }
    });

    const cfgBtn = btnGroup.createEl('button', { cls: 'ag-pill-btn is-primary', attr: { type: 'button' } });
    setIcon(cfgBtn.createSpan(), 'settings');
    cfgBtn.createSpan({ text: this.t('voice_open_settings') });
    cfgBtn.addEventListener('click', () => {
      this.openSettingsTab(true);
    });
  }

  async toggleVoiceCapture(): Promise<void> {
    this.switchTab('chat');
    await this.handleMicClick();
  }

  private async handleMicClick(): Promise<void> {
    if (this.voiceState === 'recording') {
      if (this.activeWebSpeechRec) {
        try {
          this.activeWebSpeechRec.stop?.();
        } catch {
          // ignore
        }
        return;
      }
      if (this.activeMediaRecorder && this.activeMediaRecorder.state !== 'inactive') {
        this.activeMediaRecorder.stop();
      }
      return;
    }

    if (this.voiceState === 'transcribing') {
      this.cancelVoiceSession(false);
      return;
    }

    this.voiceCancelled = false;
    this.hideVoiceBar();

    if (this.plugin.settings.sttMode === 'webspeech') {
      const ok = await this.tryWebSpeechDictation();
      if (ok || this.voiceCancelled) return;
      // Electron builds without Chromium Google Speech keys fall through to MediaRecorder + WAV seamlessly
    }

    await this.startMediaRecorderCapture();
  }

  private tryWebSpeechDictation(): Promise<boolean> {
    return new Promise((resolve) => {
      const winAny = window as unknown as {
        SpeechRecognition?: new () => Record<string, unknown>;
        webkitSpeechRecognition?: new () => Record<string, unknown>;
      };
      const Ctor = winAny.SpeechRecognition || winAny.webkitSpeechRecognition;
      if (!Ctor) {
        resolve(false);
        return;
      }

      const rec = new Ctor();
      this.activeWebSpeechRec = rec as { stop?: () => void; abort?: () => void };
      this.voiceState = 'recording';
      this.updateMicButton();

      const langPref = this.plugin.settings.sttLanguage;
      rec.lang = langPref === 'en' ? 'en-US' : langPref === 'zh' ? 'zh-CN' : this.plugin.getResolvedLang() === 'en' ? 'en-US' : 'zh-CN';
      rec.interimResults = true;
      rec.continuous = true;

      let finalAcc = '';
      let settled = false;
      const startedAt = Date.now();

      this.voiceBarEl.empty();
      this.voiceBarEl.addClass('is-visible');
      const liveText = this.voiceBarEl.createSpan({
        cls: 'ag-voice-status-text',
        text: this.t('voice_listening', { t: '00:00' }),
      });
      const cancelBtn = this.voiceBarEl.createEl('button', {
        cls: 'ag-pill-btn',
        attr: { type: 'button' },
        text: this.t('voice_cancel'),
      });
      cancelBtn.addEventListener('click', () => this.cancelVoiceSession(false));

      this.voiceTimerId = setInterval(() => {
        const sec = Math.floor((Date.now() - startedAt) / 1000);
        liveText.textContent = finalAcc
          ? `${finalAcc.slice(-36)} (${formatDuration(sec)})`
          : this.t('voice_listening', { t: formatDuration(sec) });
      }, 400);

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        this.activeWebSpeechRec = null;
        this.cleanupAudioHardware();
        this.voiceState = 'idle';
        this.updateMicButton();
        this.hideVoiceBar();
        if (ok && finalAcc.trim() && !this.voiceCancelled) {
          this.insertTranscribedText(finalAcc, 'WebSpeech');
        }
        resolve(ok);
      };

      rec.onresult = (ev: { resultIndex?: number; results?: ArrayLike<{ isFinal?: boolean; 0?: { transcript?: string } }> }) => {
        if (!ev.results) return;
        let interim = '';
        for (let i = ev.resultIndex || 0; i < ev.results.length; i += 1) {
          const item = ev.results[i];
          const chunk = item?.[0]?.transcript || '';
          if (item?.isFinal) finalAcc += chunk;
          else interim += chunk;
        }
        const preview = `${finalAcc}${interim}`.trim();
        if (preview) liveText.textContent = preview.slice(-56);
      };

      rec.onerror = (ev: { error?: string }) => {
        if (ev?.error === 'network' || ev?.error === 'service-not-allowed') {
          finish(false);
          return;
        }
        if (ev?.error === 'not-allowed') {
          new Notice(`${this.t('voice_mic_denied')}not-allowed`);
        }
        finish(true);
      };

      rec.onend = () => {
        finish(true);
      };

      try {
        (rec.start as () => void)();
      } catch {
        finish(false);
      }
    });
  }

  private async startMediaRecorderCapture(): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      new Notice(this.t('voice_mic_denied') + 'MediaRecorder unsupported');
      return;
    }

    let stream: MediaStream;
    try {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 1,
          },
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      }
    } catch (err) {
      new Notice(`${this.t('voice_mic_denied')}${(err as Error).message}`);
      return;
    }

    if (this.voiceCancelled) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    this.activeMediaStream = stream;
    const chunks: BlobPart[] = [];
    const mimeCandidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
    const pickedMime = mimeCandidates.find((m) => MediaRecorder.isTypeSupported?.(m)) || '';
    const recorder = pickedMime ? new MediaRecorder(stream, { mimeType: pickedMime }) : new MediaRecorder(stream);
    this.activeMediaRecorder = recorder;
    this.voiceState = 'recording';
    this.updateMicButton();

    this.voiceBarEl.empty();
    this.voiceBarEl.addClass('is-visible');
    const meter = this.voiceBarEl.createDiv({ cls: 'ag-voice-bars' });
    const bars: HTMLElement[] = [];
    for (let i = 0; i < 6; i += 1) {
      bars.push(meter.createSpan({ cls: 'ag-voice-bar-item' }));
    }
    const statusSpan = this.voiceBarEl.createSpan({
      cls: 'ag-voice-status-text',
      text: this.t('voice_listening', { t: '00:00' }),
    });
    const cancelBtn = this.voiceBarEl.createEl('button', {
      cls: 'ag-pill-btn',
      attr: { type: 'button' },
      text: this.t('voice_cancel'),
    });
    cancelBtn.addEventListener('click', () => this.cancelVoiceSession(false));

    const progressTrack = this.voiceBarEl.createDiv({ cls: 'ag-voice-progress' });
    const progressFill = progressTrack.createDiv({ cls: 'ag-voice-progress-fill' });

    const startedAt = Date.now();
    const autoStop = this.plugin.settings.sttAutoStopOnSilence !== false;
    const silenceMsToStop = 1750;
    let speechDetected = false;
    let lastSpeechAt = startedAt;
    let autoStoppedTriggered = false;
    let idleTimeoutTriggered = false;
    let ambientPeakSum = 0;
    let ambientPeakCount = 0;

    const refreshRecordingLabel = () => {
      const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
      const tStr = formatDuration(elapsedSec);
      if (!autoStop) {
        statusSpan.textContent = this.t('voice_listening_active', { t: tStr });
        progressTrack.removeClass('is-counting');
        progressFill.style.width = '0%';
        return;
      }
      const now = Date.now();
      const silenceGap = now - lastSpeechAt;
      if (!speechDetected) {
        statusSpan.textContent = this.t('voice_listening', { t: tStr });
        progressTrack.removeClass('is-counting');
        progressFill.style.width = '0%';
      } else if (silenceGap >= 650) {
        const remSec = Math.max(0.1, (silenceMsToStop - silenceGap) / 1000).toFixed(1);
        const pct = Math.min(100, Math.round((silenceGap / silenceMsToStop) * 100));
        statusSpan.textContent = this.t('voice_listening_pause', { sec: remSec, t: tStr });
        progressTrack.addClass('is-counting');
        progressFill.style.width = `${pct}%`;
      } else {
        statusSpan.textContent = this.t('voice_listening_active', { t: tStr });
        progressTrack.removeClass('is-counting');
        progressFill.style.width = '0%';
      }
    };

    refreshRecordingLabel();
    this.voiceTimerId = setInterval(refreshRecordingLabel, 120);

    try {
      const winAny = window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
      const AudioCtor = winAny.AudioContext || winAny.webkitAudioContext;
      if (AudioCtor) {
        const ctx = new AudioCtor();
        this.activeAudioCtx = ctx;
        const src = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 64;
        src.connect(analyser);
        const bins = new Uint8Array(analyser.frequencyBinCount);
        const tickMeter = () => {
          if (this.voiceState !== 'recording') return;
          analyser.getByteFrequencyData(bins);
          let framePeak = 0;
          bars.forEach((b, idx) => {
            const val = bins[idx * 2 + 1] || 0;
            if (val > framePeak) framePeak = val;
            const h = Math.max(4, Math.min(18, Math.round((val / 255) * 18) + 4));
            b.style.height = `${h}px`;
          });
          const now = Date.now();
          const elapsed = now - startedAt;
          if (elapsed <= 350) {
            ambientPeakSum += framePeak;
            ambientPeakCount += 1;
          } else if (autoStop && !autoStoppedTriggered) {
            const ambientAvg = ambientPeakCount > 0 ? ambientPeakSum / ambientPeakCount : 6;
            const speechThresh = Math.max(12, Math.min(48, ambientAvg * 2.1 + 4));
            if (framePeak >= speechThresh) {
              speechDetected = true;
              lastSpeechAt = now;
            } else if (speechDetected && now - lastSpeechAt >= silenceMsToStop && elapsed >= 900) {
              autoStoppedTriggered = true;
              if (recorder.state !== 'inactive') recorder.stop();
              return;
            } else if (!speechDetected && elapsed >= 15000) {
              autoStoppedTriggered = true;
              idleTimeoutTriggered = true;
              if (recorder.state !== 'inactive') recorder.stop();
              return;
            }
          }
          this.voiceRafId = requestAnimationFrame(tickMeter);
        };
        this.voiceRafId = requestAnimationFrame(tickMeter);
      }
    } catch {
      // Waveform meter is purely visual; continue cleanly if WebAudio fails
    }

    recorder.ondataavailable = (ev: BlobEvent) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };

    recorder.onstop = async () => {
      this.cleanupAudioHardware();
      if (this.voiceCancelled || chunks.length === 0 || (idleTimeoutTriggered && !speechDetected)) {
        const silentTimeout = !this.voiceCancelled && idleTimeoutTriggered && !speechDetected;
        this.voiceState = 'idle';
        this.updateMicButton();
        this.hideVoiceBar();
        if (silentTimeout) new Notice(this.t('voice_empty_toast'));
        return;
      }

      const rawBlob = new Blob(chunks, { type: recorder.mimeType || pickedMime || 'audio/webm' });
      this.voiceState = 'transcribing';
      this.updateMicButton();
      this.voiceBarEl.empty();
      this.voiceBarEl.addClass('is-visible');
      const spin = this.voiceBarEl.createSpan({ cls: 'ag-voice-spin' });
      setIcon(spin, 'loader-2');
      const endpointCfg = resolveSttEndpointConfig(this.plugin.settings);
      const localCli = resolveLocalWhisperCli(this.plugin.settings.sttCommandPath);
      const providerBadge =
        this.plugin.settings.sttMode === 'local'
          ? localCli?.flavor || 'whisper-cli'
          : this.plugin.settings.sttMode === 'api'
            ? endpointCfg?.model || 'Whisper API'
            : endpointCfg?.model || localCli?.flavor || 'Whisper';
      this.voiceBarEl.createSpan({
        cls: 'ag-voice-status-text',
        text: this.t('voice_transcribing', { provider: providerBadge }),
      });

      const controller = new AbortController();
      this.voiceAbort = controller;
      let wavBytes: Uint8Array;
      try {
        wavBytes = await audioBlobToWav16k(rawBlob);
      } catch {
        wavBytes = new Uint8Array(await rawBlob.arrayBuffer());
      }

      try {
        const res = await transcribeAudioBuffer(wavBytes, this.plugin.settings, { signal: controller.signal });
        this.voiceAbort = null;
        this.voiceState = 'idle';
        this.updateMicButton();
        this.hideVoiceBar();
        this.insertTranscribedText(res.text, res.provider);
      } catch (err) {
        this.voiceAbort = null;
        this.voiceState = 'idle';
        this.updateMicButton();
        if (err instanceof VoiceSttError && err.code === 'ABORTED') {
          this.hideVoiceBar();
          return;
        }
        if (err instanceof VoiceSttError && err.code === 'STT_NOT_CONFIGURED') {
          this.showVoiceClipSetupCard(wavBytes);
          return;
        }
        this.showVoiceClipSetupCard(wavBytes, `${this.t('voice_error_prefix')}${(err as Error).message}`);
      }
    };

    recorder.start(250);
  }

  private handleComposerInputAssist(): void {
    const val = this.inputEl.value;
    if (/(^|\s)@$/.test(val)) {
      this.closeSlashMenu();
      this.inputEl.value = val.slice(0, -1);
      new NotePickerModal(this.app, this.t('add_note'), this.plugin.privacy, (file) => {
        if (!this.extraContextFiles.some((f) => f.path === file.path)) {
          this.extraContextFiles.push(file);
          this.refreshContextChips();
        }
        this.inputEl.focus();
      }).open();
      return;
    }

    if (val.startsWith('/') && !val.includes(' ') && !val.includes('\n')) {
      const q = val.toLowerCase();
      this.slashMatches = SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q));
      this.slashSelectedIdx = 0;
      this.renderSlashMenu();
    } else {
      this.closeSlashMenu();
    }
  }

  private renderSlashMenu(): void {
    this.slashMenuEl.empty();
    if (this.slashMatches.length === 0) {
      this.slashMenuEl.removeClass('is-open');
      return;
    }
    const lang = this.plugin.getResolvedLang();
    this.slashMenuEl.addClass('is-open');

    this.slashMatches.forEach((item, idx) => {
      const btn = this.slashMenuEl.createEl('button', {
        cls: `ag-slash-item${idx === this.slashSelectedIdx ? ' is-selected' : ''}`,
      });
      btn.createSpan({ cls: 'ag-slash-cmd', text: item.cmd });
      btn.createSpan({ cls: 'ag-slash-desc', text: lang === 'en' ? item.en : item.zh });
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        void this.applySlashCommand(item);
      });
    });
  }

  closeSlashMenu(): void {
    this.slashMatches = [];
    this.slashSelectedIdx = 0;
    if (this.slashMenuEl) {
      this.slashMenuEl.removeClass('is-open');
      this.slashMenuEl.empty();
    }
  }

  async applySlashCommand(item: SlashCommandDef): Promise<void> {
    this.closeSlashMenu();
    this.inputEl.value = '';
    this.inputEl.style.height = 'auto';
    if (item.action === 'clear') {
      this.resetConversation();
      return;
    }
    if (item.action === 'export') {
      await this.exportCurrentSession();
      return;
    }
    if (item.action === 'pin') {
      await this.plugin.togglePinActiveNote();
      this.updatePinnedCountBadge();
      return;
    }
    if (item.action === 'timemachine') {
      new TimeMachineModal(this.app, this.plugin).open();
      return;
    }
    if (item.action === 'bots') {
      this.plugin.openBotManagerModal((selectedBotId) => {
        const slot = this.getActiveSlot();
        slot.botId = selectedBotId;
        this.botPopoverOpen = false;
        this.refreshContextChips();
        this.renderBotPopover();
        this.savePersistedSession();
      });
      return;
    }
    if (item.prompt) {
      await this.sendMessage(item.prompt);
    }
  }

  updateWritebackPill(): void {
    if (!this.writebackPillEl) return;
    this.writebackPillEl.empty();
    const mode = this.plugin.settings.writebackMode;
    const isOn = mode !== 'off';
    this.writebackPillEl.toggleClass('is-on', isOn);
    setIcon(this.writebackPillEl.createSpan(), isOn ? 'file-check-2' : 'file-minus-2');
    this.writebackPillEl.createSpan({ text: this.t(`wb_${mode}`) });
  }

  private updateQueueButtonState(): void {
    if (!this.queueBtnEl) return;
    const slot = this.getActiveSlot();
    const qLen = slot.queue.length;
    const hasPayload = Boolean(this.inputEl?.value?.trim()) || this.pendingImages.length > 0;
    this.queueBtnEl.removeClass('is-hidden');
    this.queueBtnEl.toggleClass('is-ready', hasPayload);
    this.queueBtnEl.toggleClass('has-items', qLen > 0);
    const lbl = this.queueBtnEl.querySelector('.ag-queue-btn-label') as HTMLElement | null;
    if (lbl) {
      lbl.textContent = qLen > 0 ? `${this.t('queue_btn')} (${qLen})` : this.t('queue_btn');
    }
  }

  updateSendButton(): void {
    const slot = this.getActiveSlot();
    if (this.inputEl) {
      this.inputEl.placeholder = this.t(slot.isBusy ? 'queue_placeholder' : 'placeholder');
    }
    this.updateQueueButtonState();
    if (!this.sendBtnEl) return;
    this.sendBtnEl.empty();
    if (slot.isBusy) {
      this.sendBtnEl.addClass('is-stop');
      setIcon(this.sendBtnEl.createSpan(), 'square');
      this.sendBtnEl.createSpan({ text: this.t('stop') });
    } else {
      this.sendBtnEl.removeClass('is-stop');
      setIcon(this.sendBtnEl.createSpan(), 'send');
      this.sendBtnEl.createSpan({ text: this.t('send') });
    }
  }

  private renderQueueTray(): void {
    if (!this.queueBarEl) return;
    this.queueBarEl.empty();
    this.updateQueueButtonState();
    const slot = this.getActiveSlot();
    if (slot.queue.length === 0) {
      this.queueBarEl.removeClass('is-visible');
      return;
    }

    this.queueBarEl.addClass('is-visible');
    const head = this.queueBarEl.createDiv({ cls: 'ag-queue-head' });
    const titleWrap = head.createDiv({ cls: 'ag-queue-title-wrap' });
    setIcon(titleWrap.createSpan(), 'list-ordered');
    titleWrap.createSpan({
      cls: 'ag-queue-title',
      text: this.t('queue_header', { n: slot.queue.length }),
    });
    if (!slot.isBusy && slot.queuePaused) {
      titleWrap.createSpan({
        cls: 'ag-mini-tag is-paused',
        text: this.t('queue_paused'),
      });
    }

    const headActions = head.createDiv({ cls: 'ag-queue-head-actions' });
    if (!slot.isBusy) {
      const resumeBtn = headActions.createEl('button', {
        cls: 'ag-mini-action-btn is-accent',
        attr: { type: 'button' },
      });
      setIcon(resumeBtn.createSpan(), 'play');
      resumeBtn.createSpan({ text: this.t('queue_resume') });
      resumeBtn.addEventListener('click', () => {
        slot.queuePaused = false;
        void this.drainSlotQueue(slot);
      });
    }

    const clearBtn = headActions.createEl('button', {
      cls: 'ag-mini-action-btn',
      text: this.t('queue_clear'),
      attr: { type: 'button' },
    });
    clearBtn.addEventListener('click', () => {
      slot.queue = [];
      slot.queuePaused = false;
      this.renderQueueTray();
      this.refreshBackgroundStrip();
      this.savePersistedSession();
    });

    const list = this.queueBarEl.createDiv({ cls: 'ag-queue-list' });
    slot.queue.forEach((item, idx) => {
      const row = list.createDiv({ cls: 'ag-queue-item' });
      row.createSpan({ cls: 'ag-queue-idx', text: `${idx + 1}` });
      if (item.resumedFromInterrupt) {
        row.createSpan({
          cls: 'ag-mini-tag is-resumed',
          text: this.t('queue_resumed_tag'),
        });
      }
      row.createSpan({
        cls: 'ag-queue-text',
        text: item.text.replace(/\s+/g, ' ').trim(),
        attr: { title: item.text },
      });

      const itemActions = row.createDiv({ cls: 'ag-queue-item-actions' });
      if (idx > 0) {
        const upBtn = itemActions.createEl('button', {
          cls: 'ag-mini-action-btn',
          attr: { type: 'button', title: this.t('queue_move_up') },
        });
        setIcon(upBtn.createSpan(), 'arrow-up');
        upBtn.addEventListener('click', () => {
          const prev = slot.queue[idx - 1];
          slot.queue[idx - 1] = slot.queue[idx];
          slot.queue[idx] = prev;
          this.renderQueueTray();
          this.savePersistedSession();
        });
      }

      const editBtn = itemActions.createEl('button', {
        cls: 'ag-mini-action-btn',
        attr: { type: 'button', title: this.t('queue_edit') },
      });
      setIcon(editBtn.createSpan(), 'pencil');
      editBtn.addEventListener('click', () => {
        slot.queue.splice(idx, 1);
        if (this.inputEl) {
          const curVal = this.inputEl.value.trim();
          this.inputEl.value = curVal ? `${item.text}\n${curVal}` : item.text;
          this.inputEl.style.height = 'auto';
          this.inputEl.style.height = `${Math.min(this.inputEl.scrollHeight, 150)}px`;
          this.inputEl.focus?.();
          this.updateQueueButtonState();
        }
        this.renderQueueTray();
        this.refreshBackgroundStrip();
        this.savePersistedSession();
      });

      const delBtn = itemActions.createEl('button', {
        cls: 'ag-mini-action-btn',
        attr: { type: 'button', title: this.t('queue_remove') },
      });
      setIcon(delBtn.createSpan(), 'x');
      delBtn.addEventListener('click', () => {
        slot.queue.splice(idx, 1);
        if (slot.queue.length === 0) slot.queuePaused = false;
        this.renderQueueTray();
        this.refreshBackgroundStrip();
        this.savePersistedSession();
      });
    });
  }

  refreshContextChips(): void {
    if (!this.ctxRowEl) return;
    this.ctxRowEl.empty();

    const lang = this.plugin.getResolvedLang();
    const activeSlot = this.getActiveSlot();
    const curBot = resolveBotProfile(
      this.plugin.settings,
      activeSlot.botId || this.plugin.settings.activeBotId,
      lang
    );
    const botChip = this.ctxRowEl.createEl('button', {
      cls: `ag-ctx-chip ag-bot-chip${curBot.id !== 'default' ? ' is-custom' : ''}`,
      attr: { type: 'button', title: this.t('bot_chip_title') },
    });
    setIcon(botChip.createSpan(), curBot.icon || 'bot');
    botChip.createSpan({ cls: 'ag-ctx-label', text: curBot.name });
    setIcon(botChip.createSpan({ cls: 'ag-bot-caret' }), 'chevron-down');
    botChip.addEventListener('click', (e) => {
      e.stopPropagation();
      this.botPopoverOpen = !this.botPopoverOpen;
      this.renderBotPopover();
    });

    const activeFile = this.app.workspace.getActiveFile();
    if (activeFile && isAttachableTextFile(activeFile)) {
      if (this.plugin.privacy.isFileBlocked(activeFile)) {
        const shield = this.ctxRowEl.createSpan({
          cls: 'ag-ctx-chip is-private',
          attr: { title: `${activeFile.path} blocked by Privacy Firewall` },
        });
        setIcon(shield.createSpan(), 'shield');
        shield.createSpan({
          cls: 'ag-ctx-label',
          text: this.t('privacy_shield_chip', { name: activeFile.basename }),
        });
      } else {
        const chip = this.ctxRowEl.createEl('button', {
          cls: `ag-ctx-chip ${this.attachActiveNote ? 'is-attached' : 'is-detached'}`,
        });
        setIcon(chip.createSpan(), 'file-text');
        chip.createSpan({
          cls: 'ag-ctx-label',
          text: this.t(this.attachActiveNote ? 'cur_note_on' : 'cur_note_off', {
            name: activeFile.basename,
          }),
        });
        chip.addEventListener('click', () => {
          this.attachActiveNote = !this.attachActiveNote;
          this.refreshContextChips();
        });

        if (this.attachActiveNote) {
          const linked = this.plugin.workspaceAdapter
            .resolveOneHopLinksSync(activeFile.path, 5)
            .filter((f) => !this.plugin.privacy.isFileBlocked(f));
          if (linked.length > 0) {
            const graphChip = this.ctxRowEl.createEl('button', {
              cls: `ag-ctx-chip ${this.expandWikilinks ? 'is-graph' : 'is-detached'}`,
              attr: { title: linked.map((f) => f.basename).join(', ') },
            });
            setIcon(graphChip.createSpan(), 'network');
            graphChip.createSpan({
              cls: 'ag-ctx-label',
              text: this.expandWikilinks
                ? this.t('graph_on', { n: linked.length })
                : this.t('graph_off'),
            });
            graphChip.addEventListener('click', () => {
              this.expandWikilinks = !this.expandWikilinks;
              this.refreshContextChips();
            });
          }
        }
      }
    }

    this.extraContextFiles.forEach((file) => {
      const chip = this.ctxRowEl.createEl('button', {
        cls: 'ag-ctx-chip is-attached',
        attr: { title: file.path },
      });
      setIcon(chip.createSpan(), 'link-2');
      const chipLabel = file.extension === 'md' ? file.basename : file.name;
      chip.createSpan({ cls: 'ag-ctx-label', text: chipLabel });
      setIcon(chip.createSpan(), 'x');
      chip.addEventListener('click', () => {
        this.extraContextFiles = this.extraContextFiles.filter((f) => f.path !== file.path);
        this.refreshContextChips();
      });
    });

    if (this.extraContextFiles.length >= 2) {
      const clearExtraBtn = this.ctxRowEl.createEl('button', { cls: 'ag-ctx-chip' });
      setIcon(clearExtraBtn.createSpan(), 'x');
      clearExtraBtn.createSpan({
        text: this.t('clear_extra_notes', { n: this.extraContextFiles.length }),
      });
      clearExtraBtn.addEventListener('click', () => {
        this.extraContextFiles = [];
        this.refreshContextChips();
      });
    }

    const ragChip = this.ctxRowEl.createEl('button', {
      cls: `ag-ctx-chip ${this.plugin.settings.autoRagEnabled ? 'is-rag' : 'is-detached'}`,
      attr: { title: this.t('set_rag_enable_desc') },
    });
    setIcon(ragChip.createSpan(), 'sparkles');
    ragChip.createSpan({
      cls: 'ag-ctx-label',
      text: this.t(this.plugin.settings.autoRagEnabled ? 'autorag_on' : 'autorag_off'),
    });
    ragChip.addEventListener('click', async () => {
      this.plugin.settings.autoRagEnabled = !this.plugin.settings.autoRagEnabled;
      await this.plugin.saveSettings();
      this.refreshContextChips();
    });

    const addBtn = this.ctxRowEl.createEl('button', { cls: 'ag-ctx-chip' });
    setIcon(addBtn.createSpan(), 'plus');
    addBtn.createSpan({ text: this.t('add_note') });
    addBtn.addEventListener('click', () => {
      new NotePickerModal(this.app, this.t('add_note'), this.plugin.privacy, (file) => {
        if (!this.extraContextFiles.some((f) => f.path === file.path)) {
          this.extraContextFiles.push(file);
          this.refreshContextChips();
        }
      }).open();
    });

    const hiddenImgInput = this.ctxRowEl.createEl('input', {
      type: 'file',
      attr: { accept: 'image/png,image/jpeg,image/webp,image/gif,image/bmp', multiple: '' },
    });
    hiddenImgInput.style.display = 'none';
    hiddenImgInput.addEventListener('change', () => {
      const files = hiddenImgInput.files ? Array.from(hiddenImgInput.files) : [];
      hiddenImgInput.value = '';
      if (files.length > 0) void this.attachImageFiles(files);
    });
    const addImgBtn = this.ctxRowEl.createEl('button', {
      cls: 'ag-ctx-chip',
      attr: { type: 'button', title: this.t('img_add_title') },
    });
    setIcon(addImgBtn.createSpan(), 'image-plus');
    addImgBtn.createSpan({ text: this.t('img_add_btn') });
    addImgBtn.addEventListener('click', () => {
      hiddenImgInput.click();
    });
  }

  private renderBotPopover(): void {
    if (!this.botPopoverEl) return;
    this.botPopoverEl.empty();
    if (!this.botPopoverOpen) {
      this.botPopoverEl.removeClass('is-open');
      return;
    }

    const lang = this.plugin.getResolvedLang();
    const slot = this.getActiveSlot();
    const activeBot = resolveBotProfile(
      this.plugin.settings,
      slot.botId || this.plugin.settings.activeBotId,
      lang
    );
    this.botPopoverEl.addClass('is-open');

    const head = this.botPopoverEl.createDiv({ cls: 'ag-bot-popover-head' });
    head.createSpan({ text: this.t('bot_popover_title') });
    const manageBtn = head.createEl('button', {
      cls: 'ag-mini-action-btn is-accent',
      attr: { type: 'button' },
    });
    setIcon(manageBtn.createSpan(), 'sliders-horizontal');
    manageBtn.createSpan({ text: this.t('bot_manage_btn') });
    manageBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.botPopoverOpen = false;
      this.renderBotPopover();
      this.plugin.openBotManagerModal((selectedBotId) => {
        const cur = this.getActiveSlot();
        cur.botId = selectedBotId;
        this.refreshContextChips();
        this.renderBotPopover();
        this.savePersistedSession();
      });
    });

    const list = this.botPopoverEl.createDiv({ cls: 'ag-bot-popover-list' });
    listAllBots(this.plugin.settings, lang).forEach((bot) => {
      const isSelected = bot.id === activeBot.id;
      const item = list.createEl('button', {
        cls: `ag-bot-pop-item${isSelected ? ' is-selected' : ''}`,
        attr: { type: 'button' },
      });
      setIcon(item.createSpan({ cls: 'ag-bot-pop-icon' }), bot.icon || 'bot');
      const info = item.createDiv({ cls: 'ag-bot-pop-info' });
      const top = info.createDiv({ cls: 'ag-bot-pop-name-row' });
      top.createSpan({ cls: 'ag-bot-pop-name', text: bot.name });
      if (bot.id !== 'default') {
        const accessKey =
          bot.accessMode === 'read-only'
            ? 'bot_access_readonly'
            : bot.accessMode === 'diff-only'
            ? 'bot_access_diff'
            : 'bot_access_write';
        top.createSpan({ cls: 'ag-mini-tag', text: this.t(accessKey) });
      }
      if (bot.description) {
        info.createDiv({ cls: 'ag-bot-pop-desc', text: bot.description });
      }
      if (isSelected) {
        setIcon(item.createSpan({ cls: 'ag-bot-pop-check' }), 'check');
      }
      item.addEventListener('click', async (e) => {
        e.stopPropagation();
        slot.botId = bot.id;
        this.plugin.settings.activeBotId = bot.id;
        this.botPopoverOpen = false;
        await this.plugin.saveSettings();
        this.refreshContextChips();
        this.renderBotPopover();
        this.savePersistedSession();
        new Notice(this.t('bot_switched_toast', { name: bot.name }));
      });
    });
  }

  private resolveDroppedMarkdownFile(raw: string): TFile | null {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return null;

    let candidate = trimmed;
    if (candidate.startsWith('obsidian://')) {
      try {
        const url = new URL(candidate);
        const fileParam = url.searchParams.get('file') || url.searchParams.get('path') || '';
        if (fileParam) candidate = decodeURIComponent(fileParam);
      } catch {
        // fallback below
      }
    } else if (candidate.startsWith('file://')) {
      candidate = decodeURIComponent(candidate.replace(/^file:\/\//i, ''));
    }

    const wiki = candidate.match(/^\[\[([^\]|#]+)/);
    if (wiki) candidate = wiki[1].trim();

    candidate = candidate.replace(/\\/g, '/').replace(/^\/[a-zA-Z]:\//, (m) => m.slice(1));
    const vaultBase = this.plugin.getBasePath().replace(/\\/g, '/').replace(/\/+$/, '');
    if (vaultBase && candidate.toLowerCase().startsWith(`${vaultBase.toLowerCase()}/`)) {
      candidate = candidate.slice(vaultBase.length + 1);
    }

    const byExact =
      this.app.vault.getAbstractFileByPath(candidate) ||
      this.app.vault.getAbstractFileByPath(candidate.endsWith('.md') ? candidate : `${candidate}.md`);
    if (byExact && 'extension' in byExact && isAttachableTextFile(byExact as TFile)) {
      return byExact as TFile;
    }

    const byLink = this.app.metadataCache.getFirstLinkpathDest(candidate.replace(/\.md$/i, ''), '');
    if (byLink && isAttachableTextFile(byLink)) return byLink;
    return null;
  }

  private bindComposerDrop(box: HTMLElement): void {
    box.addEventListener('dragover', (e: DragEvent) => {
      e.preventDefault();
      box.addClass('is-dragover');
    });
    box.addEventListener('dragleave', () => {
      box.removeClass('is-dragover');
    });
    box.addEventListener('drop', (e: DragEvent) => {
      box.removeClass('is-dragover');
      const dt = e.dataTransfer;
      const imageFiles = dt?.files ? this.filterImageFiles(Array.from(dt.files)) : [];
      if (imageFiles.length > 0) {
        e.preventDefault();
        void this.attachImageFiles(imageFiles);
      }
      const payloads: string[] = [];
      const dragMgr = (this.app as unknown as { dragManager?: { draggable?: { type?: string; file?: TFile } } }).dragManager;
      if (dragMgr?.draggable?.type === 'file' && dragMgr.draggable.file) {
        payloads.push(dragMgr.draggable.file.path);
      }
      if (dt) {
        const plain = dt.getData('text/plain');
        const uriList = dt.getData('text/uri-list');
        if (plain) payloads.push(...plain.split(/\r?\n/));
        if (uriList) payloads.push(...uriList.split(/\r?\n/));
        if (dt.files && dt.files.length > 0) {
          Array.from(dt.files).forEach((f) => {
            const withPath = f as unknown as { path?: string };
            if (withPath.path) payloads.push(withPath.path);
            else if (f.name) payloads.push(f.name);
          });
        }
      }

      const resolved: TFile[] = [];
      for (const rawItem of payloads) {
        const cleanItem = rawItem.trim();
        if (!cleanItem || cleanItem.startsWith('#')) continue;
        const found = this.resolveDroppedMarkdownFile(cleanItem);
        if (found && !resolved.some((r) => r.path === found.path)) {
          resolved.push(found);
        }
      }

      if (resolved.length === 0) return;
      e.preventDefault();
      for (const file of resolved) {
        if (this.plugin.privacy.isFileBlocked(file)) {
          new Notice(this.t('drop_blocked'));
          continue;
        }
        if (!this.extraContextFiles.some((f) => f.path === file.path)) {
          this.extraContextFiles.push(file);
          new Notice(this.t('drop_attached', { name: file.basename }));
        }
      }
      this.refreshContextChips();
    });
  }

  private extractClipboardImages(dt: DataTransfer | null | undefined): File[] {
    if (!dt) return [];
    const out: File[] = [];
    if (dt.items && dt.items.length > 0) {
      for (const item of Array.from(dt.items)) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile?.();
          if (f) out.push(f);
        }
      }
    }
    if (out.length === 0 && dt.files && dt.files.length > 0) {
      out.push(...this.filterImageFiles(Array.from(dt.files)));
    }
    return out;
  }

  private filterImageFiles(files: File[]): File[] {
    return files.filter((f) => {
      if (f.type && f.type.startsWith('image/')) return true;
      return /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name || '');
    });
  }

  private async attachImageFiles(files: File[]): Promise<void> {
    if (files.length === 0) return;
    const bridge = this.plugin.getBridgePaths();
    const attDir = path.join(bridge.absDir, 'attachments');
    fs.mkdirSync(attDir, { recursive: true });

    let added = 0;
    const batchHashes = new Set<string>();
    for (const file of files) {
      let buf: Buffer | null = null;
      const fileAny = file as unknown as {
        arrayBuffer?: () => Promise<ArrayBuffer>;
        path?: string;
        _bytes?: Uint8Array;
      };
      try {
        if (fileAny._bytes instanceof Uint8Array) {
          buf = Buffer.from(fileAny._bytes);
        } else if (typeof fileAny.arrayBuffer === 'function') {
          buf = Buffer.from(await fileAny.arrayBuffer());
        } else if (fileAny.path && fs.existsSync(fileAny.path)) {
          buf = fs.readFileSync(fileAny.path);
        }
      } catch {
        buf = null;
      }
      if (!buf || buf.length === 0) continue;
      const hash = crypto.createHash('sha1').update(buf).digest('hex');
      if (batchHashes.has(hash)) continue;
      batchHashes.add(hash);

      const mime = file.type && file.type.startsWith('image/') ? file.type : 'image/png';
      const extMap: Record<string, string> = {
        'image/png': '.png',
        'image/jpeg': '.jpg',
        'image/webp': '.webp',
        'image/gif': '.gif',
        'image/bmp': '.bmp',
      };
      const ext = extMap[mime.toLowerCase()] || path.extname(file.name || '') || '.png';
      const id = `img_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const safeName = `${id}${ext}`;
      const absPath = path.join(attDir, safeName);
      const relPath = `${bridge.relDir}/attachments/${safeName}`;
      fs.writeFileSync(absPath, buf);

      this.pendingImages.push({
        id,
        name: file.name && file.name !== 'image.png' ? file.name : safeName,
        mimeType: mime,
        absPath,
        relPath,
        sizeBytes: buf.length,
      });
      added += 1;
    }

    if (added > 0) {
      this.renderImageStrip();
      this.updateQueueButtonState();
      this.syncMessagesBottomPadding(false);
      new Notice(this.t('img_pasted_toast', { n: this.pendingImages.length }));
    }
  }

  private resolveImagePreviewSrc(img: ChatImageAttachment): string {
    try {
      const adapter = this.app.vault.adapter as unknown as {
        getResourcePath?: (rel: string) => string;
      };
      if (typeof adapter?.getResourcePath === 'function' && img.relPath) {
        const resUrl = adapter.getResourcePath(img.relPath);
        if (resUrl && (resUrl.startsWith('app://') || resUrl.startsWith('http'))) {
          return resUrl;
        }
      }
    } catch {
      // fall back to inline data URL
    }
    try {
      if (img.absPath && fs.existsSync(img.absPath)) {
        const st = fs.statSync(img.absPath);
        if (st.size > 0 && st.size <= 4 * 1024 * 1024) {
          const b64 = fs.readFileSync(img.absPath).toString('base64');
          return `data:${img.mimeType || 'image/png'};base64,${b64}`;
        }
      }
    } catch {
      // ignore missing file
    }
    return '';
  }

  private openImagePreviewModal(img: ChatImageAttachment): void {
    const src = this.resolveImagePreviewSrc(img);
    if (!src) return;
    new ImagePreviewModal(
      this.app,
      img,
      src,
      { copyPath: this.t('img_copy_path'), close: this.t('close_btn') },
      (btn, ico, lbl, text, idle) => {
        void this.writeClipboardWithFeedback(btn, ico, lbl, text, idle);
      }
    ).open();
  }

  private renderImageStrip(): void {
    if (!this.imageStripEl) return;
    this.imageStripEl.empty();
    if (this.pendingImages.length === 0) {
      this.imageStripEl.removeClass('is-visible');
      return;
    }
    this.imageStripEl.addClass('is-visible');
    this.pendingImages.forEach((img, idx) => {
      const chip = this.imageStripEl.createDiv({
        cls: 'ag-image-chip',
        attr: { title: `${this.t('img_preview_hint')}: ${img.absPath || img.name}` },
      });
      const src = this.resolveImagePreviewSrc(img);
      if (src) {
        chip.createEl('img', { cls: 'ag-image-thumb', attr: { src, alt: img.name } });
      }
      chip.createSpan({ cls: 'ag-image-name', text: img.name });
      chip.addEventListener('click', () => {
        this.openImagePreviewModal(img);
      });
      const rmBtn = chip.createEl('button', {
        cls: 'ag-image-remove',
        attr: { type: 'button', title: this.t('img_remove_title') },
      });
      setIcon(rmBtn.createSpan(), 'x');
      rmBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.pendingImages.splice(idx, 1);
        this.renderImageStrip();
        this.updateQueueButtonState();
        this.syncMessagesBottomPadding(false);
      });
    });
  }

  renderWelcome(): void {
    this.messagesEl.empty();
    const box = this.messagesEl.createDiv({ cls: 'ag-welcome' });
    const logo = box.createDiv({ cls: 'ag-welcome-logo' });
    setIcon(logo, 'synapse-logo');

    box.createEl('h3', { cls: 'ag-welcome-title', text: this.plugin.settings.agentName });

    const mode = this.plugin.settings.engineMode || 'agy';
    const activeProvider = resolveActiveApiProvider(this.plugin.settings);
    const providerLabel =
      this.plugin.getResolvedLang() === 'en' ? activeProvider.shortEn : activeProvider.shortZh;
    box.createEl('p', {
      cls: 'ag-welcome-desc',
      text: this.t(`welcome_${mode}`, {
        provider: providerLabel,
        model: this.plugin.settings.apiModel,
      }),
    });

    const starters = (this.plugin.settings.starterPrompts || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 4);

    if (starters.length > 0) {
      const grid = box.createDiv({ cls: 'ag-starter-grid' });
      const icons = ['sparkles', 'file-edit', 'folder-search', 'git-branch'];
      starters.forEach((prompt, idx) => {
        const card = grid.createEl('button', { cls: 'ag-starter-card' });
        setIcon(card.createSpan(), icons[idx % icons.length]);
        card.createSpan({ text: prompt });
        card.addEventListener('click', () => void this.sendMessage(prompt));
      });
    }
  }

  resetConversation(): void {
    const cur = this.getActiveSlot();
    this.convPopoverOpen = false;
    if (!cur.isBusy && cur.messages.length === 0 && cur.queue.length === 0) {
      cur.sessionId = null;
      cur.sessionSource = null;
      cur.brainDir = null;
      cur.title = this.t('new_chat');
      cur.artifacts = [];
      cur.hasUnreadDone = false;
      cur.queuePaused = false;
      this.renderArtifactsBar();
      this.updateSubbar();
      this.refreshBackgroundStrip();
      this.renderQueueTray();
      this.renderWelcome();
      this.savePersistedSession();
      return;
    }

    cur.liveUi = null;
    this.archiveSlotToVaultHistory(cur);
    if (cur.isBusy) {
      new Notice(this.t('bg_moved_notice'));
    }

    const nextSlot = this.createConversationSlot();
    this.activeConvId = nextSlot.localId;
    this.botPopoverOpen = false;
    this.renderArtifactsBar();
    this.updateSubbar();
    this.refreshBackgroundStrip();
    this.renderQueueTray();
    this.refreshContextChips();
    this.renderBotPopover();
    this.updateSendButton();
    this.renderWelcome();
    this.plugin.updateStatusBar(this.hasAnyBusySlot());
    this.savePersistedSession();
    if (this.activeTab === 'history') this.renderHistoryList();
  }

  /* ---------- Session Persistence ---------- */

  private getSessionCachePath(): string {
    return path.join(this.plugin.getBridgePaths().absDir, 'last_session.json');
  }

  private getMultiSessionCachePath(): string {
    return path.join(this.plugin.getBridgePaths().absDir, 'sessions_state.json');
  }

  private archiveSlotToVaultHistory(slot: ConversationSlot): void {
    if (!slot || slot.messages.length === 0) return;
    this.plugin.vaultIsolation?.saveArchivedSession({
      localId: slot.localId,
      title: slot.title || this.t('new_chat'),
      botId: slot.botId || 'default',
      engineMode: slot.mode || this.plugin.settings.engineMode || 'agy',
      sessionId: slot.sessionId,
      sessionSource: slot.sessionSource,
      brainDir: slot.brainDir,
      artifacts: slot.artifacts,
      messages: slot.messages,
      updatedAt: new Date(slot.updatedAt || Date.now()).toISOString(),
    });
  }

  savePersistedSession(): void {
    if (!this.plugin.settings.persistSession) return;
    try {
      const p = this.plugin.getBridgePaths();
      fs.mkdirSync(p.absDir, { recursive: true });
      const active = this.getActiveSlot();
      const curVaultPath = this.plugin.getBasePath();
      const singlePayload = {
        vaultPath: curVaultPath,
        sessionId: active.sessionId,
        sessionSource: active.sessionSource,
        sessionTitle: active.title,
        brainDir: active.brainDir,
        artifacts: active.artifacts,
        messages: active.messages.slice(-100),
      };
      fs.writeFileSync(this.getSessionCachePath(), JSON.stringify(singlePayload, null, 2), 'utf-8');

      const slotsToSave = this.getManageableConversations()
        .filter((s) => s.messages.length > 0 || s.queue.length > 0 || s.localId === this.activeConvId)
        .slice(0, 12)
        .map((s) => ({
          localId: s.localId,
          title: s.title,
          botId: s.botId || 'default',
          sessionId: s.sessionId,
          sessionSource: s.sessionSource,
          brainDir: s.brainDir,
          artifacts: s.artifacts,
          messages: s.messages.slice(-100),
          queue: s.queue.map(({ id, text, createdAt, forceMode, botId, images, selectionMeta, taskId, taskTitle, targetNote, resumedFromInterrupt }) => ({
            id,
            text,
            createdAt,
            forceMode,
            ...(botId ? { botId } : {}),
            ...(images && images.length > 0 ? { images } : {}),
            selectionMeta,
            taskId,
            taskTitle,
            targetNote,
            ...(resumedFromInterrupt ? { resumedFromInterrupt: true } : {}),
          })),
          updatedAt: s.updatedAt,
        }));
      fs.writeFileSync(
        this.getMultiSessionCachePath(),
        JSON.stringify(
          {
            vaultPath: curVaultPath,
            activeLocalId: active.localId,
            composerDraft: this.inputEl?.value || '',
            slots: slotsToSave,
          },
          null,
          2
        ),
        'utf-8'
      );
    } catch {
      // ignore disk errors
    }
  }

  clearPersistedSession(): void {
    try {
      const fp = this.getSessionCachePath();
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
      const mp = this.getMultiSessionCachePath();
      if (fs.existsSync(mp)) fs.unlinkSync(mp);
    } catch {
      // ignore
    }
  }

  async restorePersistedSession(): Promise<boolean> {
    if (!this.plugin.settings.persistSession) return false;
    try {
      const multiPath = this.getMultiSessionCachePath();
      if (fs.existsSync(multiPath)) {
        const multi = JSON.parse(fs.readFileSync(multiPath, 'utf-8')) as {
          vaultPath?: string;
          activeLocalId?: string;
          composerDraft?: string;
          slots?: Array<{
            localId?: string;
            title?: string;
            botId?: string;
            sessionId?: string | null;
            sessionSource?: EngineMode | 'history' | null;
            brainDir?: string | null;
            artifacts?: SessionArtifact[];
            messages?: ChatMessage[];
            queue?: QueuedPrompt[];
            updatedAt?: number;
          }>;
        };
        const curRoot = normalizeVaultRoot(this.plugin.getBasePath());
        const sameVault = !multi.vaultPath || !curRoot || normalizeVaultRoot(multi.vaultPath) === curRoot;
        if (sameVault && typeof multi.composerDraft === 'string' && this.inputEl && multi.composerDraft.length > 0) {
          this.inputEl.value = multi.composerDraft;
          this.inputEl.style.height = 'auto';
          this.inputEl.style.height = `${Math.min(this.inputEl.scrollHeight, 150)}px`;
          this.updateQueueButtonState();
        }
        if (sameVault && Array.isArray(multi.slots) && multi.slots.length > 0) {
          this.conversations.clear();
          let restoredActive = '';
          for (const raw of multi.slots) {
            if (!Array.isArray(raw.messages) && (!Array.isArray(raw.queue) || raw.queue.length === 0)) continue;
            const slot = this.createConversationSlot(raw.title || this.t('new_chat'));
            if (raw.localId) slot.localId = raw.localId;
            // Re-key with cleaned localId
            for (const [k, v] of this.conversations.entries()) {
              if (v === slot && k !== slot.localId) {
                this.conversations.delete(k);
                this.conversations.set(slot.localId, slot);
                break;
              }
            }
            slot.sessionId = raw.sessionId || null;
            slot.sessionSource = raw.sessionSource || null;
            slot.botId = raw.botId || this.plugin.settings.activeBotId || 'default';
            slot.brainDir = raw.brainDir || null;
            slot.artifacts = Array.isArray(raw.artifacts) ? raw.artifacts : [];
            slot.messages = Array.isArray(raw.messages) ? raw.messages.slice() : [];
            slot.queue = Array.isArray(raw.queue) ? raw.queue.slice() : [];
            slot.queuePaused = slot.queue.length > 0;
            slot.updatedAt = raw.updatedAt || Date.now();
            if (raw.localId === multi.activeLocalId) restoredActive = slot.localId;
          }
          if (this.conversations.size > 0) {
            const firstKey = restoredActive || Array.from(this.conversations.keys())[0];
            this.activeConvId = firstKey;
            await this.renderActiveSlotView();
            return this.getActiveSlot().messages.length > 0 || this.getActiveSlot().queue.length > 0;
          }
        }
      }

      const fp = this.getSessionCachePath();
      if (!fs.existsSync(fp)) return false;
      const data = JSON.parse(fs.readFileSync(fp, 'utf-8')) as {
        vaultPath?: string;
        sessionId?: string | null;
        sessionSource?: EngineMode | 'history' | null;
        sessionTitle?: string;
        brainDir?: string | null;
        artifacts?: SessionArtifact[];
        messages?: ChatMessage[];
      };
      const curRootSingle = normalizeVaultRoot(this.plugin.getBasePath());
      if (data.vaultPath && curRootSingle && normalizeVaultRoot(data.vaultPath) !== curRootSingle) {
        return false;
      }
      if (!Array.isArray(data.messages) || data.messages.length === 0) return false;

      const slot = this.getActiveSlot();
      slot.sessionId = data.sessionId || null;
      slot.sessionSource = data.sessionSource || null;
      slot.title = data.sessionTitle || this.t('new_chat');
      slot.brainDir = data.brainDir || null;
      slot.artifacts = Array.isArray(data.artifacts) ? data.artifacts : [];
      slot.messages = data.messages.slice();
      await this.renderActiveSlotView();
      return true;
    } catch {
      return false;
    }
  }

  /* ---------- Message Rendering & Execution ---------- */

  handleSendClick(): void {
    const text = this.inputEl.value.trim();
    const images = this.pendingImages.length > 0 ? this.pendingImages.splice(0) : [];
    const slot = this.getActiveSlot();
    if (!text && images.length === 0) {
      if (!slot.isBusy && slot.queue.length > 0) {
        this.closeSlashMenu();
        slot.queuePaused = false;
        void this.drainSlotQueue(slot);
      }
      return;
    }
    this.closeSlashMenu();
    this.inputEl.value = '';
    this.inputEl.style.height = 'auto';
    if (images.length > 0) this.renderImageStrip();
    this.updateQueueButtonState();
    const finalText = text || this.t('img_default_prompt');
    const sendOpts: SendMessageOptions = images.length > 0 ? { images } : {};
    if (slot.isBusy) {
      this.enqueueIntoSlot(slot, finalText, sendOpts);
      return;
    }
    void this.sendMessageIntoSlot(slot, finalText, sendOpts);
  }

  enqueuePrompt(userPrompt: string, options: SendMessageOptions = {}): boolean {
    const trimmed = (userPrompt || '').trim();
    if (!trimmed) return false;
    const slot = this.getActiveSlot();
    this.enqueueIntoSlot(slot, trimmed, options, !slot.isBusy);
    return true;
  }

  private enqueueIntoSlot(
    slot: ConversationSlot,
    trimmed: string,
    options: SendMessageOptions = {},
    pauseWhenIdle = false
  ): void {
    slot.queue.push({
      id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      text: trimmed,
      createdAt: new Date().toISOString(),
      forceMode: options.forceMode,
      botId: options.botId,
      images: options.images,
      selectionMeta: options.selectionMeta,
      taskId: options.taskId,
      taskTitle: options.taskTitle,
      targetNote: options.targetNote,
      onComplete: options.onComplete,
      onError: options.onError,
    });
    slot.queuePaused = !slot.isBusy && pauseWhenIdle ? true : false;
    slot.updatedAt = Date.now();
    if (slot.localId === this.activeConvId) {
      this.renderQueueTray();
      this.updateQueueButtonState();
    }
    this.refreshBackgroundStrip();
    this.savePersistedSession();
    new Notice(this.t('queue_added_toast', { n: slot.queue.length }));
  }

  private async drainSlotQueue(slot: ConversationSlot): Promise<void> {
    if (slot.isBusy || slot.queuePaused || slot.queue.length === 0) return;
    const next = slot.queue.shift();
    if (!next) return;
    slot.updatedAt = Date.now();
    if (slot.localId === this.activeConvId) {
      this.renderQueueTray();
    }
    this.refreshBackgroundStrip();
    this.savePersistedSession();
    await this.sendMessageIntoSlot(slot, next.text, {
      forceMode: next.forceMode,
      botId: next.botId,
      images: next.images,
      selectionMeta: next.selectionMeta,
      taskId: next.taskId,
      taskTitle: next.taskTitle,
      targetNote: next.targetNote,
      onComplete: next.onComplete,
      onError: next.onError,
    });
  }

  private async renderActiveSlotView(): Promise<void> {
    const slot = this.getActiveSlot();
    this.messagesEl.empty();
    slot.liveUi = null;

    if (slot.messages.length === 0 && !slot.isBusy) {
      this.renderWelcome();
      return;
    }

    const INITIAL_RENDER = 40;
    const earlierCount = Math.max(0, slot.messages.length - INITIAL_RENDER);
    const toRender = earlierCount > 0 ? slot.messages.slice(-INITIAL_RENDER) : slot.messages;

    if (earlierCount > 0) {
      const topSlot = this.messagesEl.createDiv({ cls: 'ag-earlier-slot' });
      const loadEarlierBtn = topSlot.createEl('button', {
        cls: 'ag-pill-btn',
        text: this.t('load_earlier_msgs', { n: earlierCount }),
      });
      loadEarlierBtn.addEventListener('click', async () => {
        loadEarlierBtn.disabled = true;
        const earlierSlice = slot.messages.slice(0, earlierCount);
        const batchWrap = this.messagesEl.createDiv({ cls: 'ag-earlier-batch' });
        for (const em of earlierSlice) {
          await this.renderMessageCardInto(batchWrap, em, false);
        }
        while (batchWrap.children.length > 0) {
          this.messagesEl.insertBefore(batchWrap.children[0], topSlot);
        }
        batchWrap.remove();
        topSlot.remove();
      });
    }

    for (let idx = 0; idx < toRender.length; idx++) {
      const isLastFinished = !slot.isBusy && idx === toRender.length - 1;
      await this.renderMessageCardInto(this.messagesEl, toRender[idx], isLastFinished);
    }

    if (slot.isBusy) {
      await this.mountLiveSlotCard(slot);
    }
    this.scrollToBottom(false, true);
  }

  private async mountLiveSlotCard(slot: ConversationSlot): Promise<LiveSlotUi> {
    const mode = slot.mode || this.plugin.settings.engineMode || 'agy';
    const lang = this.plugin.getResolvedLang();
    const slotBot = resolveBotProfile(this.plugin.settings, slot.botId, lang);
    const card = this.messagesEl.createDiv({ cls: 'ag-msg is-assistant' });
    const head = card.createDiv({ cls: 'ag-msg-head' });
    const author = head.createSpan({ cls: 'ag-msg-author' });
    author.createSpan({ text: 'Synapse' });
    if (slotBot.id !== 'default') {
      const bTag = author.createSpan({ cls: 'ag-mini-tag is-accent ag-msg-bot-tag' });
      setIcon(bTag.createSpan(), slotBot.icon || 'bot');
      bTag.createSpan({ text: slotBot.name });
    }
    const engineTagEl = author.createSpan({
      cls: 'ag-msg-engine-tag',
      text: mode === 'fbp' ? 'FBP' : this.t(`engine_${mode}`),
    });
    const headMetaEl = head.createSpan({ cls: 'ag-msg-head-right' });
    headMetaEl.createSpan({ cls: 'ag-msg-time', text: formatClock() });

    let thinkingUI: LiveSlotUi['thinkingUI'] = null;
    if (slot.liveThinking) {
      const expandStream = this.shouldExpandThinkingWhileStreaming();
      thinkingUI = this.appendThinkingBlock(card, expandStream ? slot.liveThinking : '', {
        open: expandStream,
        streaming: true,
      });
      if (expandStream) {
        thinkingUI.renderedText = slot.liveThinking;
        thinkingUI.body.scrollTop = thinkingUI.body.scrollHeight;
      } else {
        thinkingUI.summaryLabel.textContent = this.formatThinkingSummaryLabel(slot.liveThinking, true);
      }
      this.bindLazyThinkingToggle(thinkingUI, () => slot.liveThinking);
    }

    const bodyEl = card.createDiv({ cls: 'ag-msg-body' });
    const hasReplyText = Boolean(slot.liveReply.trim());
    let initLabel: HTMLElement | null = null;

    if (hasReplyText) {
      await MarkdownRenderer.render(this.app, stripEmoji(slot.liveReply), bodyEl, '', this);
      this.wireMarkdownLinks(bodyEl);
    } else {
      const initRow = bodyEl.createDiv({ cls: 'ag-pending-status' });
      setIcon(initRow.createSpan(), 'loader-2');
      const sec = slot.startedAt ? Math.max(0, Math.floor((Date.now() - slot.startedAt) / 1000)) : 0;
      initLabel = initRow.createSpan({
        text: `${slot.statusText || this.t('agy_thinking')}（${formatDuration(sec)}）`,
      });
    }

    const ui: LiveSlotUi = {
      card,
      bodyEl,
      engineTagEl,
      headMetaEl,
      initLabel,
      thinkingUI,
      hasReplyText,
    };
    slot.liveUi = ui;
    if (slot.pendingPlan) {
      this.renderPlanProposalCard(slot, ui, slot.pendingPlan);
    }
    if (slot.swarmWorkers && slot.swarmWorkers.size > 0) {
      this.renderSwarmWorkersPanel(slot, ui);
    }
    if (slot.goalIterations && slot.goalIterations.length > 0) {
      this.renderGoalIterationsPanel(slot, ui);
    }
    return ui;
  }

  refreshDaemonUi(): void {
    const info = this.plugin.daemonClient?.getStatusInfo();
    const state = info?.state || 'disconnected';
    const isConnected = state === 'connected';
    const isConnecting = state === 'connecting' || state === 'reconnecting';
    const isEn = this.plugin.getResolvedLang() === 'en';

    if (this.daemonStatusPillEl) {
      this.daemonStatusPillEl.empty();
      this.daemonStatusPillEl.toggleClass('is-connected', isConnected);
      this.daemonStatusPillEl.toggleClass('is-connecting', isConnecting);
      this.daemonStatusPillEl.toggleClass('is-offline', !isConnected && !isConnecting);
      this.daemonStatusPillEl.createSpan({
        cls: `ag-daemon-dot${isConnected ? ' is-ok' : isConnecting ? ' is-warn' : ''}`,
      });
      const label = isConnected
        ? 'Daemon'
        : isConnecting
        ? isEn
          ? 'Connecting...'
          : '连接中...'
        : isEn
        ? 'Local'
        : '本地';
      this.daemonStatusPillEl.createSpan({ text: label });
      const tip = isConnected
        ? isEn
          ? `Connected to Synapse Agent Daemon (${info?.baseUrl || ''})`
          : `已连接 Synapse Agent Daemon（${info?.baseUrl || ''}）`
        : isEn
        ? 'Daemon offline (local fallback active). Click to connect or launch Daemon.'
        : 'Daemon 离线（已启用本地回退）。点击连接或启动 Daemon。';
      this.daemonStatusPillEl.setAttribute('title', tip);
    }

    if (this.runModeWrapEl) {
      this.runModeWrapEl.style.display = isConnected ? '' : 'none';
    }
  }

  handleDaemonEvent(event: DaemonWsEvent): void {
    const runId = 'runId' in event ? event.runId : '';
    if (!runId) return;

    const handle = this.daemonRuns.get(runId);
    if (!handle) {
      // Buffer briefly in case WS frames arrive slightly before startChat HTTP response resolves
      const now = Date.now();
      this.bufferedDaemonEvents.push({ receivedAt: now, event });
      this.bufferedDaemonEvents = this.bufferedDaemonEvents
        .filter((e) => now - e.receivedAt < 10_000)
        .slice(-80);
      return;
    }

    this.dispatchDaemonEventToHandle(handle, event);
  }

  private flushBufferedDaemonEvents(runId: string, handle: ActiveDaemonRunHandle): void {
    if (this.bufferedDaemonEvents.length === 0) return;
    const remaining: Array<{ receivedAt: number; event: DaemonWsEvent }> = [];
    for (const item of this.bufferedDaemonEvents) {
      const evRunId = 'runId' in item.event ? item.event.runId : '';
      if (evRunId === runId) {
        this.dispatchDaemonEventToHandle(handle, item.event);
      } else {
        remaining.push(item);
      }
    }
    this.bufferedDaemonEvents = remaining;
  }

  private dispatchDaemonEventToHandle(handle: ActiveDaemonRunHandle, event: DaemonWsEvent): void {
    switch (event.type) {
      case 'run.status':
        handle.onStatus(event.detail || event.status);
        break;
      case 'run.thinking':
        handle.onThinking(event.thinking);
        break;
      case 'run.tool_call':
        handle.onToolCall(event.tool, event.summary);
        break;
      case 'run.delta':
        handle.onDelta(event.accumulated || event.delta);
        break;
      case 'plan.ready':
        handle.onPlanReady(event.proposal);
        break;
      case 'swarm.worker_update':
        handle.onSwarmUpdate(event.update);
        break;
      case 'goal.iteration':
        handle.onGoalIteration(event.record);
        break;
      case 'run.completed':
        handle.onCompleted(event.message, event.durationMs);
        break;
      case 'run.error':
        handle.onError(event.error);
        break;
      case 'run.aborted':
        handle.onAborted(event.partialReply, event.partialThinking);
        break;
      default:
        break;
    }
  }

  private renderPlanProposalCard(
    slot: ConversationSlot,
    ui: LiveSlotUi,
    proposal: PlanProposal
  ): void {
    if (!ui.planContainerEl || !ui.planContainerEl.isConnected) {
      ui.planContainerEl = ui.card.createDiv({ cls: 'ag-plan-card' });
      ui.card.insertBefore(ui.planContainerEl, ui.bodyEl);
    }
    const box = ui.planContainerEl;
    box.empty();

    const isEn = this.plugin.getResolvedLang() === 'en';
    const head = box.createDiv({ cls: 'ag-plan-head' });
    setIcon(head.createSpan(), 'list-checks');
    head.createSpan({
      cls: 'ag-plan-title',
      text: isEn ? `Execution Plan (${proposal.steps.length} steps)` : `执行计划（共 ${proposal.steps.length} 步）`,
    });
    head.createSpan({
      cls: 'ag-mini-tag is-accent',
      text: proposal.status,
    });

    if (proposal.summary) {
      box.createDiv({ cls: 'ag-plan-summary', text: stripEmoji(proposal.summary) });
    }

    const list = box.createDiv({ cls: 'ag-plan-steps' });
    proposal.steps.forEach((step, idx) => {
      const row = list.createDiv({ cls: 'ag-plan-step' });
      const top = row.createDiv({ cls: 'ag-plan-step-head' });
      top.createSpan({ cls: 'ag-plan-step-title', text: `${idx + 1}. ${stripEmoji(step.title)}` });
      top.createSpan({ cls: 'ag-mini-tag', text: step.operation });
      top.createSpan({
        cls: `ag-mini-tag${step.estimatedRisk === 'high' ? ' is-paused' : ''}`,
        text: step.estimatedRisk,
      });
      if (step.description) {
        row.createDiv({ cls: 'ag-plan-step-desc', text: stripEmoji(step.description) });
      }
      if (step.targetFiles && step.targetFiles.length > 0) {
        row.createDiv({ cls: 'ag-plan-step-files', text: step.targetFiles.join(', ') });
      }
    });

    if (proposal.status === 'pending_approval') {
      const fbRow = box.createDiv({ cls: 'ag-plan-feedback-row' });
      const fbInput = fbRow.createEl('input', {
        cls: 'ag-search-input ag-plan-feedback-input',
        type: 'text',
        placeholder: isEn
          ? 'Optional feedback or adjustments...'
          : '可选补充要求或修改意见...',
      });

      const actions = box.createDiv({ cls: 'ag-plan-actions' });
      const sendDecision = async (action: 'approve' | 'modify' | 'reject') => {
        approveBtn.disabled = true;
        modifyBtn.disabled = true;
        rejectBtn.disabled = true;
        try {
          await this.plugin.daemonClient.approvePlan(proposal.runId, {
            action,
            feedback: fbInput.value.trim() || undefined,
          });
          if (slot.pendingPlan && slot.pendingPlan.runId === proposal.runId) {
            slot.pendingPlan = {
              ...slot.pendingPlan,
              status:
                action === 'approve'
                  ? 'approved'
                  : action === 'modify'
                  ? 'modified'
                  : 'rejected',
            };
            this.renderPlanProposalCard(slot, ui, slot.pendingPlan);
          }
        } catch (err) {
          approveBtn.disabled = false;
          modifyBtn.disabled = false;
          rejectBtn.disabled = false;
          new Notice((err as Error).message || 'Plan approval failed');
        }
      };

      const approveBtn = actions.createEl('button', {
        cls: 'ag-pill-btn is-primary ag-plan-approve-btn',
        attr: { type: 'button' },
        text: isEn ? 'Approve & Execute' : '批准并执行',
      });
      approveBtn.addEventListener('click', () => void sendDecision('approve'));

      const modifyBtn = actions.createEl('button', {
        cls: 'ag-pill-btn ag-plan-modify-btn',
        attr: { type: 'button' },
        text: isEn ? 'Modify Plan' : '修改计划',
      });
      modifyBtn.addEventListener('click', () => void sendDecision('modify'));

      const rejectBtn = actions.createEl('button', {
        cls: 'ag-pill-btn ag-plan-reject-btn',
        attr: { type: 'button' },
        text: isEn ? 'Reject' : '拒绝',
      });
      rejectBtn.addEventListener('click', () => void sendDecision('reject'));
    }
  }

  private renderSwarmWorkersPanel(slot: ConversationSlot, ui: LiveSlotUi): void {
    const workers = slot.swarmWorkers ? Array.from(slot.swarmWorkers.values()) : [];
    if (workers.length === 0) return;
    if (!ui.swarmContainerEl || !ui.swarmContainerEl.isConnected) {
      ui.swarmContainerEl = ui.card.createDiv({ cls: 'ag-swarm-panel' });
      ui.card.insertBefore(ui.swarmContainerEl, ui.bodyEl);
    }
    const box = ui.swarmContainerEl;
    box.empty();

    const isEn = this.plugin.getResolvedLang() === 'en';
    box.createDiv({
      cls: 'ag-plan-title',
      text: isEn ? `Swarm Workers (${workers.length})` : `多代理并行任务（${workers.length}）`,
    });
    for (const w of workers) {
      const row = box.createDiv({ cls: 'ag-swarm-worker-row' });
      const head = row.createDiv({ cls: 'ag-plan-step-head' });
      head.createSpan({ cls: 'ag-plan-step-title', text: `${w.role} (${w.workerId})` });
      head.createSpan({
        cls: `ag-mini-tag${w.status === 'completed' ? ' is-accent' : w.status === 'failed' ? ' is-paused' : ''}`,
        text: w.status,
      });
      if (w.progress || w.outputSummary || w.error) {
        row.createDiv({
          cls: 'ag-plan-step-desc',
          text: stripEmoji(w.error || w.outputSummary || w.progress),
        });
      }
    }
  }

  private renderGoalIterationsPanel(slot: ConversationSlot, ui: LiveSlotUi): void {
    const iterations = slot.goalIterations || [];
    if (iterations.length === 0) return;
    if (!ui.goalContainerEl || !ui.goalContainerEl.isConnected) {
      ui.goalContainerEl = ui.card.createDiv({ cls: 'ag-goal-panel' });
      ui.card.insertBefore(ui.goalContainerEl, ui.bodyEl);
    }
    const box = ui.goalContainerEl;
    box.empty();

    const isEn = this.plugin.getResolvedLang() === 'en';
    const latest = iterations[iterations.length - 1];
    box.createDiv({
      cls: 'ag-plan-title',
      text: isEn
        ? `Goal Loop (${latest.iteration}/${latest.maxIterations})`
        : `目标闭环迭代（${latest.iteration}/${latest.maxIterations}）`,
    });
    for (const iter of iterations) {
      const row = box.createDiv({ cls: 'ag-goal-iter-row' });
      const head = row.createDiv({ cls: 'ag-plan-step-head' });
      head.createSpan({ cls: 'ag-plan-step-title', text: `#${iter.iteration}: ${stripEmoji(iter.planSummary)}` });
      head.createSpan({
        cls: `ag-mini-tag${iter.passed ? ' is-accent' : ' is-paused'}`,
        text: iter.converged ? 'converged' : iter.passed ? 'passed' : iter.rolledBack ? 'rolled-back' : 'iterating',
      });
    }
  }

  private bindLazyThinkingToggle(
    tui: NonNullable<LiveSlotUi['thinkingUI']>,
    getText: () => string
  ): void {
    tui.details.addEventListener('toggle', () => {
      const det = tui.details as HTMLDetailsElement;
      if (!det.open) return;
      const latest = (getText() || '').trim();
      if (latest && tui.renderedText !== latest) {
        this.renderThinkingContent(tui.body, latest);
        tui.renderedText = latest;
        tui.body.scrollTop = tui.body.scrollHeight;
      }
    });
  }

  private hasSelectionInside(el: HTMLElement): boolean {
    if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
    const anchor = sel.anchorNode;
    return Boolean(anchor && typeof el.contains === 'function' && el.contains(anchor));
  }

  private wrapRenderedTables(containerEl: HTMLElement): void {
    containerEl.querySelectorAll('table').forEach((node) => {
      const table = node as HTMLElement;
      const parent = (table.parentElement || (table as unknown as { parentNode?: HTMLElement | null }).parentNode) as HTMLElement | null;
      if (!parent || parent.classList?.contains('ag-table-wrap') || parent.hasClass?.('ag-table-wrap')) {
        return;
      }
      if (typeof parent.insertBefore !== 'function') return;
      const wrap =
        typeof parent.createDiv === 'function'
          ? parent.createDiv({ cls: 'ag-table-wrap' })
          : typeof document !== 'undefined' && typeof document.createElement === 'function'
            ? document.createElement('div')
            : null;
      if (!wrap) return;
      if (!wrap.classList?.contains('ag-table-wrap')) {
        wrap.addClass?.('ag-table-wrap');
        if (!wrap.classList?.contains('ag-table-wrap')) wrap.className = 'ag-table-wrap';
      }
      if (typeof wrap.remove === 'function') wrap.remove();
      parent.insertBefore(wrap, table);
      if (typeof table.remove === 'function') table.remove();
      wrap.appendChild(table);
    });
  }

  private wireMarkdownLinks(containerEl: HTMLElement): void {
    this.wrapRenderedTables(containerEl);
    const activePath = this.app.workspace.getActiveFile()?.path || '';
    containerEl.querySelectorAll('a.internal-link').forEach((node) => {
      const anchor = node as HTMLAnchorElement;
      const target = anchor.getAttribute('data-href') || anchor.getAttribute('href') || '';
      if (!target) return;
      anchor.addEventListener('click', (e) => {
        e.preventDefault();
        void this.app.workspace.openLinkText(target, activePath, e.metaKey || e.ctrlKey);
      });
      anchor.addEventListener('mouseover', (e) => {
        this.app.workspace.trigger('hover-link', {
          event: e,
          source: SYNAPSE_VIEW_TYPE,
          hoverParent: this,
          targetEl: anchor,
          linktext: target,
          sourcePath: activePath,
        });
      });
    });
  }

  async renderMessageCardInto(
    parentEl: HTMLElement,
    msg: ChatMessage,
    isLatestAssistant = false
  ): Promise<{ card: HTMLElement; bodyEl: HTMLElement }> {
    const card = parentEl.createDiv({
      cls: `ag-msg ${msg.role === 'user' ? 'is-user' : 'is-assistant'}${msg.isError ? ' is-error' : ''}`,
    });

    const head = card.createDiv({ cls: 'ag-msg-head' });
    const authorWrap = head.createSpan({ cls: 'ag-msg-author' });
    authorWrap.createSpan({
      text: msg.author || (msg.role === 'user' ? this.t('user_label') : 'Synapse'),
    });
    if (msg.botName && msg.botId !== 'default') {
      const botMeta = resolveBotProfile(this.plugin.settings, msg.botId, this.plugin.getResolvedLang());
      const bTag = authorWrap.createSpan({ cls: 'ag-mini-tag is-accent ag-msg-bot-tag' });
      setIcon(bTag.createSpan(), botMeta.icon || 'bot');
      bTag.createSpan({ text: msg.botName });
    }
    if (msg.engineTag) {
      authorWrap.createSpan({ cls: 'ag-msg-engine-tag', text: msg.engineTag });
    }
    const headMetaEl = head.createSpan({ cls: 'ag-msg-head-right' });
    headMetaEl.createSpan({ cls: 'ag-msg-time', text: formatClock(msg.time) });
    this.appendCompletionBadge(headMetaEl, msg.durationMs, msg.isError);

    if (msg.thinking) {
      const keepOpen = this.shouldKeepThinkingOpenWhenDone(isLatestAssistant);
      this.appendThinkingBlock(card, msg.thinking, { open: keepOpen });
    }

    const bodyEl = card.createDiv({ cls: 'ag-msg-body' });
    if (msg.images && msg.images.length > 0) {
      const imgWrap = bodyEl.createDiv({ cls: 'ag-msg-images' });
      for (const img of msg.images) {
        const cardEl = imgWrap.createDiv({
          cls: 'ag-msg-img-card',
          attr: { title: `${this.t('img_preview_hint')}: ${img.absPath || img.name}` },
        });
        const src = this.resolveImagePreviewSrc(img);
        if (src) {
          cardEl.createEl('img', { cls: 'ag-msg-img-preview', attr: { src, alt: img.name } });
        }
        cardEl.createSpan({ cls: 'ag-msg-img-name', text: img.name });
        cardEl.addEventListener('click', () => {
          this.openImagePreviewModal(img);
        });
      }
    }
    const cleanText = stripEmoji(msg.text || '');
    await MarkdownRenderer.render(this.app, cleanText, bodyEl, '', this);
    this.wireMarkdownLinks(bodyEl);

    if (cleanText || msg) {
      this.attachHeaderCopyButton(headMetaEl, cleanText, {
        assistantActions: msg.role === 'assistant',
        selectionMeta: msg.selectionMeta || null,
        isError: msg.isError === true,
        card,
        slot: this.getActiveSlot(),
        msg,
      });
    }
    if (cleanText && msg.role === 'assistant') {
      this.appendAssistantActions(
        card,
        cleanText,
        msg.selectionMeta || null,
        isLatestAssistant,
        msg.isError === true
      );
    }

    return { card, bodyEl };
  }

  async renderMessageCard(
    msg: ChatMessage,
    isLatestAssistant = false
  ): Promise<{ card: HTMLElement; bodyEl: HTMLElement }> {
    const welcome = this.messagesEl.querySelector('.ag-welcome');
    if (welcome) welcome.remove();
    const res = await this.renderMessageCardInto(this.messagesEl, msg, isLatestAssistant);
    this.scrollToBottom(false, true);
    return res;
  }

  async appendMessage(
    msg: ChatMessage,
    pushToHistory = true
  ): Promise<{ card: HTMLElement; bodyEl: HTMLElement }> {
    if (pushToHistory) this.messages.push(msg);
    return this.renderMessageCard(msg, msg.role === 'assistant');
  }

  private appendCompletionBadge(
    headMetaEl: HTMLElement | undefined,
    durationMs?: number,
    isError?: boolean
  ): void {
    if (!headMetaEl || typeof durationMs !== 'number') return;
    const existing = headMetaEl.querySelector('.ag-msg-done-pill');
    if (existing) existing.remove();
    const durSec = durationMs >= 1000 ? Math.floor(durationMs / 1000) : 0;
    const label = isError
      ? durSec > 0
        ? this.t('msg_err_dur', { t: formatDuration(durSec) })
        : this.t('task_error')
      : durSec > 0
      ? this.t('msg_done_dur', { t: formatDuration(durSec) })
      : this.t('task_done');
    const pill = headMetaEl.createSpan({
      cls: `ag-msg-done-pill${isError ? ' is-error' : ' is-done'}`,
    });
    setIcon(pill.createSpan(), isError ? 'alert-circle' : 'check-circle-2');
    pill.createSpan({ text: label });
    const timeEl = headMetaEl.children?.[0];
    if (timeEl && timeEl !== pill && typeof headMetaEl.insertBefore === 'function') {
      headMetaEl.insertBefore(pill, timeEl);
    }
  }

  private notifySlotFinished(
    slot: ConversationSlot,
    params: { durationMs: number; preview: string; isError: boolean; options: SendMessageOptions }
  ): void {
    const isBackgroundSlot = slot.localId !== this.activeConvId;
    const isViewingChat = !isBackgroundSlot && this.activeTab === 'chat';
    if (!isViewingChat) {
      if (isBackgroundSlot) slot.hasUnreadDone = true;
      if (this.activeTab !== 'chat') {
        this.hasUnreadChatTabDot = true;
        this.tabButtons.chat?.addClass('has-done-dot');
      }
    }

    if (this.lastDoneTimer) {
      clearTimeout(this.lastDoneTimer);
      this.lastDoneTimer = null;
    }
    this.lastDoneSlotId = slot.localId;
    this.lastDoneKind = params.isError ? 'error' : 'done';
    this.updateSubbar();
    this.refreshBackgroundStrip();
    if (!this.hasAnyBusySlot()) {
      this.plugin.flashStatusBarDone(params.isError);
    }
    this.lastDoneTimer = setTimeout(() => {
      this.lastDoneTimer = null;
      this.lastDoneSlotId = '';
      this.lastDoneKind = null;
      this.updateSubbar();
    }, 8000);

    emitTaskDoneNotification({
      app: this.app,
      settings: this.plugin.settings,
      t: (k, vars) => this.t(k, vars),
      title: params.options.taskTitle || slot.title || this.t('new_chat'),
      durationMs: params.durationMs,
      isError: params.isError,
      isBackgroundSlot,
      preview: params.preview,
      tag: `synapse-done-${slot.localId}`,
      onActivate: () => {
        void this.plugin.activateChatView().then(() => this.switchToConversation(slot.localId));
      },
    });
  }

  private parseThinkingStats(rawText: string): { steps: number; proseChars: number } {
    let steps = 0;
    let proseChars = 0;
    const activeBases: string[] = [];
    for (const line of rawText.split(/\r?\n/)) {
      const trimmed = line.trim();
      const match = trimmed.match(/^\[(工具|tool|完成|done)\]\s*(.+)$/i);
      if (match) {
        const tag = match[1].toLowerCase();
        const text = match[2].trim();
        const isDone = tag === '完成' || tag === 'done';
        if (!isDone) {
          steps += 1;
          activeBases.push(text.split(/\s*[·:]\s*/)[0].trim());
        } else {
          const doneBase = text.replace(/（失败）|\(error\)$/i, '').trim();
          const idx = activeBases.findIndex((b) => b === doneBase || b.startsWith(doneBase));
          if (idx >= 0) {
            activeBases.splice(idx, 1);
          } else {
            steps += 1;
          }
        }
      } else if (trimmed) {
        proseChars += trimmed.length;
      }
    }
    return { steps, proseChars };
  }

  private shouldExpandThinkingWhileStreaming(): boolean {
    return this.plugin.settings.showThinkingByDefault === true;
  }

  private shouldKeepThinkingOpenWhenDone(isLatestAssistant = true): boolean {
    return (
      isLatestAssistant &&
      this.plugin.settings.showThinkingByDefault === true &&
      this.plugin.settings.autoCollapseThinking !== true
    );
  }

  private setThinkingOpenState(details: HTMLElement, open: boolean): void {
    (details as HTMLDetailsElement).open = open;
    if (open) {
      details.setAttribute('open', '');
    } else if (typeof (details as unknown as { removeAttribute?: (k: string) => void }).removeAttribute === 'function') {
      details.removeAttribute('open');
    }
  }

  private formatThinkingSummaryLabel(rawText: string, streaming = false): string {
    const clean = rawText.trim();
    if (streaming) {
      if (!clean) return this.t('thinking_streaming');
      const { steps, proseChars } = this.parseThinkingStats(clean);
      if (steps > 0 && proseChars > 0) {
        return this.t('thinking_streaming_steps_chars', { steps, n: proseChars });
      }
      if (steps > 0) {
        return this.t('thinking_streaming_steps_only', { steps });
      }
      if (proseChars > 0) {
        return this.t('thinking_streaming_chars', { n: proseChars });
      }
      return this.t('thinking_streaming');
    }
    if (!clean) return this.t('thinking_title');
    const { steps, proseChars } = this.parseThinkingStats(clean);
    if (steps > 0 && proseChars > 0) {
      return this.t('thinking_steps_chars', { steps, n: proseChars });
    }
    if (steps > 0) {
      return this.t('thinking_steps_only', { steps });
    }
    return this.t('thinking_chars', { n: clean.length });
  }

  private renderThinkingContent(bodyEl: HTMLElement, rawText: string): void {
    bodyEl.empty();
    const lines = rawText.split(/\r?\n/);
    let proseBuf: string[] = [];
    const pendingSteps: Array<{ toolBase: string; row: HTMLElement; ico: HTMLElement }> = [];

    const flushProse = () => {
      const joined = proseBuf.join('\n').trim();
      proseBuf = [];
      if (!joined) return;
      bodyEl.createDiv({ cls: 'ag-think-prose', text: joined });
    };

    for (const line of lines) {
      const trimmed = line.trim();
      const stepMatch = trimmed.match(/^\[(工具|tool|完成|done)\]\s*(.+)$/i);
      if (stepMatch) {
        flushProse();
        const tag = stepMatch[1].toLowerCase();
        const isDone = tag === '完成' || tag === 'done';
        const stepContent = stepMatch[2].trim();
        const isErr = /（失败）|\(error\)/i.test(stepContent);

        if (isDone) {
          const doneBase = stepContent.replace(/（失败）|\(error\)$/i, '').trim();
          let matchIdx = -1;
          for (let i = pendingSteps.length - 1; i >= 0; i -= 1) {
            const pb = pendingSteps[i].toolBase;
            if (pb === doneBase || pb.startsWith(doneBase) || doneBase.startsWith(pb)) {
              matchIdx = i;
              break;
            }
          }
          if (matchIdx >= 0) {
            const matched = pendingSteps.splice(matchIdx, 1)[0];
            matched.row.removeClass('is-running');
            matched.row.addClass(isErr ? 'is-error' : 'is-done');
            setIcon(matched.ico, isErr ? 'alert-circle' : 'check');
            continue;
          }
        }

        const row = bodyEl.createDiv({
          cls: `ag-think-step${isErr ? ' is-error' : isDone ? ' is-done' : ' is-running'}`,
        });
        const ico = row.createSpan({ cls: 'ag-think-step-ico' });
        setIcon(ico, isErr ? 'alert-circle' : isDone ? 'check' : 'wrench');
        row.createSpan({ cls: 'ag-think-step-txt', text: stepContent });

        if (!isDone && !isErr) {
          const toolBase = stepContent.split(/\s*[·:]\s*/)[0].trim();
          pendingSteps.push({ toolBase, row, ico });
        }
      } else {
        proseBuf.push(line);
      }
    }
    flushProse();
  }

  private appendThinkingBlock(
    card: HTMLElement,
    thinkingText: string,
    options: { open?: boolean; streaming?: boolean } = {}
  ): { details: HTMLElement; summaryLabel: HTMLElement; body: HTMLElement } {
    const clean = stripEmoji(thinkingText);
    const details = card.createEl('details', {
      cls: `ag-thinking-details${options.streaming ? ' is-streaming' : ''}`,
    });
    const shouldOpen = options.open ?? this.shouldKeepThinkingOpenWhenDone(true);
    this.setThinkingOpenState(details, shouldOpen);
    const summary = details.createEl('summary', { cls: 'ag-thinking-summary' });
    setIcon(summary.createSpan(), 'cpu');
    const summaryLabel = summary.createSpan({
      text: this.formatThinkingSummaryLabel(clean, Boolean(options.streaming)),
    });
    setIcon(summary.createSpan({ cls: 'ag-thinking-chevron' }), 'chevron-right');
    const body = details.createDiv({ cls: 'ag-thinking-body' });
    if (clean) this.renderThinkingContent(body, clean);
    return { details, summaryLabel, body };
  }

  private formatSlotConversationMarkdown(slot: ConversationSlot): string {
    const title = stripEmoji(slot.title || this.t('new_chat')).trim();
    const lines = slot.messages
      .filter((m) => Boolean((m.text || '').trim()))
      .map((m) => {
        const who = m.role === 'user' ? this.t('user_label') : m.author || 'Synapse';
        const stamp = formatClock(m.time);
        return `### ${who} (${stamp})\n\n${stripEmoji(m.text || '').trim()}`;
      });
    return [`# ${title}`, ...lines].join('\n\n---\n\n');
  }

  private async writeClipboardWithFeedback(
    btn: HTMLButtonElement,
    iconEl: HTMLElement,
    labelEl: HTMLElement | null,
    rawText: string,
    idleLabel?: string,
    showToast = false
  ): Promise<void> {
    let copied = false;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(rawText);
        copied = true;
      } catch {
        copied = false;
      }
    }
    if (!copied && typeof document !== 'undefined' && document.body?.appendChild) {
      try {
        const ta = document.createElement('textarea');
        ta.value = rawText;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        copied = document.execCommand?.('copy') === true;
        ta.remove();
      } catch {
        // ignore fallback copy failure
      }
    }
    if (!copied) return;
    btn.addClass('is-copied');
    setIcon(iconEl, 'check');
    if (labelEl) labelEl.textContent = this.t('copied_btn');
    if (showToast) new Notice(this.t('copied_toast'));
    setTimeout(() => {
      if (btn.isConnected) {
        btn.removeClass('is-copied');
        setIcon(iconEl, 'copy');
        if (labelEl && idleLabel !== undefined) labelEl.textContent = idleLabel;
      }
    }, 1500);
  }

  private attachHeaderCopyButton(
    headMetaEl: HTMLElement | undefined,
    rawText: string,
    opts: {
      assistantActions?: boolean;
      selectionMeta?: SelectionMeta | null;
      isError?: boolean;
      card?: HTMLElement;
      slot?: ConversationSlot;
      msg?: ChatMessage;
    } = {}
  ): void {
    const clean = stripEmoji(rawText || '').trim();
    if (!headMetaEl) return;
    headMetaEl.querySelectorAll('.ag-msg-head-action').forEach((node) => node.remove());
    const prev = headMetaEl.querySelector('.ag-msg-head-copy');
    if (prev) prev.remove();
    const prevDel = headMetaEl.querySelector('.ag-msg-head-delete');
    if (prevDel) prevDel.remove();

    if (clean) {
      if (opts.assistantActions && !opts.isError && clean.length >= 600) {
        const diffTitle = opts.selectionMeta?.originalText ? this.t('diff_replace_sel') : this.t('diff_apply');
        const diffBtn = headMetaEl.createEl('button', {
          cls: 'ag-msg-head-action is-accent',
          attr: { type: 'button', title: diffTitle },
        });
        setIcon(diffBtn.createSpan(), 'git-compare');
        diffBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          void this.plugin.openDiffMerge(clean, opts.selectionMeta || null);
        });

        const newBtn = headMetaEl.createEl('button', {
          cls: 'ag-msg-head-action',
          attr: { type: 'button', title: this.t('new_note') },
        });
        setIcon(newBtn.createSpan(), 'file-plus');
        newBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          void this.plugin.createNoteFromReply(clean, this.currentSessionTitle);
        });
      }

      const copyBtn = headMetaEl.createEl('button', {
        cls: 'ag-msg-head-copy',
        attr: { type: 'button', title: this.t('copy_msg_title') },
      });
      const copyIcon = copyBtn.createSpan();
      setIcon(copyIcon, 'copy');
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void this.writeClipboardWithFeedback(copyBtn, copyIcon, null, clean);
      });
    }

    if (opts.card && opts.msg && opts.slot) {
      const delBtn = headMetaEl.createEl('button', {
        cls: 'ag-msg-head-delete is-danger-hover',
        attr: { type: 'button', title: this.t('delete_msg_title') },
      });
      setIcon(delBtn.createSpan(), 'trash-2');
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.deleteSingleMessage(opts.slot!, opts.msg!, opts.card!);
      });
    }
  }

  private appendAssistantActions(
    card: HTMLElement,
    cleanText: string,
    selectionMeta: SelectionMeta | null = null,
    allowRegenerate = true,
    isError = false
  ): void {
    const existing = card.querySelector('.ag-msg-foot');
    if (existing) existing.remove();

    // Remove Regenerate button from any previous assistant turn so only the latest shows it
    this.messagesEl.querySelectorAll('.ag-msg-regen').forEach((el) => el.remove());

    const foot = card.createDiv({ cls: 'ag-msg-foot' });

    if (!isError) {
      const diffBtn = foot.createEl('button', { cls: 'ag-msg-btn is-accent' });
      setIcon(diffBtn.createSpan(), 'git-compare');
      diffBtn.createSpan({
        text:
          selectionMeta && selectionMeta.originalText
            ? this.t('diff_replace_sel')
            : this.t('diff_apply'),
      });
      diffBtn.addEventListener('click', () => void this.plugin.openDiffMerge(cleanText, selectionMeta));

      const insertBtn = foot.createEl('button', { cls: 'ag-msg-btn' });
      setIcon(insertBtn.createSpan(), 'file-input');
      insertBtn.createSpan({ text: this.t('insert_note') });
      insertBtn.addEventListener('click', () => void this.plugin.insertIntoActiveNote(cleanText));

      const newNoteBtn = foot.createEl('button', { cls: 'ag-msg-btn' });
      setIcon(newNoteBtn.createSpan(), 'file-plus');
      newNoteBtn.createSpan({ text: this.t('new_note') });
      newNoteBtn.addEventListener(
        'click',
        () => void this.plugin.createNoteFromReply(cleanText, this.currentSessionTitle)
      );
    }

    if (allowRegenerate && this.messages.some((m) => m.role === 'user')) {
      const regenBtn = foot.createEl('button', { cls: 'ag-msg-btn ag-msg-regen' });
      setIcon(regenBtn.createSpan(), 'rotate-ccw');
      regenBtn.createSpan({ text: this.t('regenerate') });
      regenBtn.addEventListener('click', () => void this.regenerateLastReply());
    }

    const copyBtn = foot.createEl('button', { cls: 'ag-msg-btn' });
    const copyIcon = copyBtn.createSpan();
    setIcon(copyIcon, 'copy');
    const copyLabel = copyBtn.createSpan({ text: this.t('copy') });
    copyBtn.addEventListener('click', () => {
      void this.writeClipboardWithFeedback(copyBtn, copyIcon, copyLabel, cleanText, this.t('copy'));
    });
  }

  async regenerateLastReply(): Promise<void> {
    if (this.isBusy) return;
    let lastUserIdx = -1;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this.messages[i].role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx === -1) return;
    const promptText = this.messages[lastUserIdx].text;
    const prevAssistant = this.messages[this.messages.length - 1];
    const selMeta = prevAssistant?.selectionMeta || null;

    this.messages = this.messages.slice(0, lastUserIdx);
    const renderedCards = this.messagesEl.querySelectorAll('.ag-msg');
    if (renderedCards.length >= 2) {
      renderedCards[renderedCards.length - 1].remove();
      renderedCards[renderedCards.length - 2].remove();
    }
    await this.sendMessage(promptText, { selectionMeta: selMeta });
  }

  private isMessagesNearBottom(threshold = 96): boolean {
    if (!this.messagesEl) return true;
    const sh = this.messagesEl.scrollHeight || 0;
    const ch = this.messagesEl.clientHeight || 0;
    if (sh <= ch) return true;
    return sh - (this.messagesEl.scrollTop || 0) - ch <= threshold;
  }

  private updateScrollBottomButton(): void {
    if (!this.scrollBottomBtnEl || !this.messagesEl) return;
    const sh = this.messagesEl.scrollHeight || 0;
    const ch = this.messagesEl.clientHeight || 0;
    const dist = sh - (this.messagesEl.scrollTop || 0) - ch;
    this.scrollBottomBtnEl.toggleClass('is-visible', dist > 180 && this.messages.length > 0);
  }

  scrollToBottom(smooth = false, force = false): void {
    if (!this.messagesEl) return;
    if (!force && !this.autoScrollSticky) {
      this.updateScrollBottomButton();
      return;
    }
    this.autoScrollSticky = true;
    this.programmaticScrollUntil = Date.now() + (smooth ? 320 : 60);
    const targetTop = this.messagesEl.scrollHeight || 0;
    if (smooth && typeof this.messagesEl.scrollTo === 'function') {
      this.messagesEl.scrollTo({ top: targetTop, behavior: 'smooth' });
    } else {
      this.messagesEl.scrollTop = targetTop;
    }
    this.updateScrollBottomButton();
  }

  setBusy(flag: boolean): void {
    this.setSlotBusy(this.getActiveSlot(), flag);
  }

  private setSlotBusy(slot: ConversationSlot, flag: boolean): void {
    slot.isBusy = flag;
    slot.updatedAt = Date.now();
    this.ensureBgUiTicker();
    if (slot.localId === this.activeConvId) {
      this.updateSendButton();
      this.renderQueueTray();
      this.updateSubbar();
    } else {
      this.updateSubbar();
    }
    this.refreshBackgroundStrip();
    this.plugin.updateStatusBar(this.hasAnyBusySlot());
    if (this.activeTab === 'history') this.renderHistoryList();
  }

  stopCurrentExecution(silent: boolean): void {
    this.stopSlotExecution(this.getActiveSlot(), silent);
  }

  private stopSlotExecution(slot: ConversationSlot, silent: boolean): void {
    if (slot.fbpPollTimer) {
      clearInterval(slot.fbpPollTimer);
      slot.fbpPollTimer = null;
    }
    if (slot.fbpElapsedTimer) {
      clearInterval(slot.fbpElapsedTimer);
      slot.fbpElapsedTimer = null;
    }
    if (slot.queue.length > 0 && !silent) {
      slot.queuePaused = true;
    }
    if (slot.abortFn) {
      slot.stoppedByUser = !silent;
      if (!silent) slot.activeRequest = null;
      const fn = slot.abortFn;
      slot.abortFn = null;
      try {
        fn();
      } catch {
        // ignore
      }
    }
    if (slot.isBusy) {
      this.setSlotBusy(slot, false);
      if (!silent) new Notice('Stopped');
    }
  }

  private stopAllExecutions(silent: boolean): void {
    for (const slot of this.conversations.values()) {
      this.stopSlotExecution(slot, silent);
    }
  }

  private collapsePreviousThinkingBlocks(): void {
    if (!this.messagesEl) return;
    this.messagesEl.querySelectorAll('details.ag-thinking-details').forEach((node) => {
      this.setThinkingOpenState(node as HTMLElement, false);
    });
  }

  async sendMessage(userPrompt: string, options: SendMessageOptions = {}): Promise<void> {
    await this.sendMessageIntoSlot(this.getActiveSlot(), userPrompt, options);
  }

  private async sendMessageIntoSlot(
    slot: ConversationSlot,
    userPrompt: string,
    options: SendMessageOptions = {}
  ): Promise<void> {
    const trimmed = (userPrompt || '').trim();
    if (!trimmed) return;

    if (slot.isBusy) {
      this.enqueueIntoSlot(slot, trimmed, options);
      return;
    }

    const isViewingSlot = slot.localId === this.activeConvId;
    if (isViewingSlot) {
      this.switchTab('chat');
      this.collapsePreviousThinkingBlocks();
      if (this.botPopoverOpen) {
        this.botPopoverOpen = false;
        this.renderBotPopover();
      }
    }

    const lang = this.plugin.getResolvedLang();
    const routed = routePromptToBot(
      this.plugin.settings,
      trimmed,
      options.botId || slot.botId || this.plugin.settings.activeBotId,
      lang
    );
    const effectivePrompt = routed.cleanPrompt || trimmed;
    if (routed.routedByAlias) {
      slot.botId = routed.bot.id;
      if (isViewingSlot) this.refreshContextChips();
    }

    const plan = resolveBotExecutionPlan(
      this.plugin.settings,
      routed.bot,
      options,
      {
        attachActiveNote: this.attachActiveNote,
        expandWikilinks: this.expandWikilinks,
        autoRagEnabled: this.plugin.settings.autoRagEnabled,
      },
      lang
    );

    if (!slot.title || slot.title === this.t('new_chat')) {
      slot.title = effectivePrompt.slice(0, 60);
    }
    slot.hasUnreadDone = false;
    slot.stoppedByUser = false;
    slot.activeRequest = {
      text: trimmed,
      forceMode: options.forceMode,
      botId: routed.bot.id,
      images: options.images,
      selectionMeta: options.selectionMeta,
      taskId: options.taskId,
      taskTitle: options.taskTitle,
      targetNote: options.targetNote,
    };
    slot.updatedAt = Date.now();

    const userMsg: ChatMessage = {
      id: `msg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      role: 'user',
      text: trimmed,
      author: this.t('user_label'),
      botId: routed.bot.id,
      botName: routed.bot.id !== 'default' ? routed.bot.name : undefined,
      images: options.images,
      time: new Date().toISOString(),
    };
    slot.messages.push(userMsg);
    if (isViewingSlot) {
      const welcome = this.messagesEl.querySelector('.ag-welcome');
      if (welcome) welcome.remove();
      await this.renderMessageCardInto(this.messagesEl, userMsg, false);
      this.scrollToBottom(false, true);
    }
    this.savePersistedSession();

    const activeFile = this.app.workspace.getActiveFile();
    const ctx = await collectNoteContext(this.plugin.workspaceAdapter, this.plugin.privacy, {
      activeFile: activeFile ? toWorkspaceFile(activeFile) : null,
      includeActive: plan.includeActive,
      extraFiles: this.extraContextFiles.map(toWorkspaceFile),
      includeOneHopGraph: plan.includeGraph,
      maxChars: plan.effectiveSettings.maxNoteContextChars,
      searchIndex: plan.useAutoRag ? this.plugin.searchIndex : undefined,
      autoRagQuery: plan.useAutoRag ? effectivePrompt : undefined,
      autoRagTopK: plan.effectiveSettings.autoRagTopK,
      scopeFolders: plan.scopeFolders,
    });
    const memoryBlock =
      this.plugin.settings.injectPinnedMemoryInPrompt !== false
        ? await this.plugin.memoryCompiler.buildPromptMemoryContext()
        : '';
    if (plan.systemInstructionPrefix || memoryBlock) {
      ctx.contextBlock = [plan.systemInstructionPrefix, memoryBlock, ctx.contextBlock]
        .filter(Boolean)
        .join('\n\n');
    }

    if (ctx.blockedPaths.length > 0) {
      new Notice(this.t('privacy_shield_toast', { n: ctx.blockedPaths.length }));
    }

    const mode: EngineMode = plan.effectiveMode;
    slot.mode = mode;
    slot.startedAt = Date.now();
    slot.statusText = mode === 'fbp' ? this.t('fbp_waiting', { t: '00:00' }) : this.t('agy_thinking');
    slot.liveThinking = '';
    slot.liveReply = '';
    slot.pendingPlan = null;
    slot.swarmWorkers = new Map();
    slot.goalIterations = [];
    this.setSlotBusy(slot, true);

    if (mode === 'fbp') {
      await this.executeViaFbp(slot, effectivePrompt, ctx, options, plan);
    } else if (
      this.plugin.daemonClient?.isConnected() &&
      this.plugin.settings.preferDaemonTransport !== false
    ) {
      const handledByDaemon = await this.executeViaDaemon(
        slot,
        mode,
        effectivePrompt,
        ctx,
        options,
        plan
      );
      if (!handledByDaemon) {
        await this.executeViaDirectEngine(slot, mode, effectivePrompt, ctx, options, plan);
      }
    } else {
      await this.executeViaDirectEngine(slot, mode, effectivePrompt, ctx, options, plan);
    }
  }

  private resolveEffectiveRunMode(prompt: string, options: SendMessageOptions): ChatRunMode {
    if (options.runMode) return options.runMode;
    if (/^\/plan\b/i.test(prompt)) return 'plan';
    if (/^\/swarm\b/i.test(prompt)) return 'swarm';
    if (/^\/goal\b/i.test(prompt)) return 'goal';
    return this.runMode || 'direct';
  }

  private async executeViaDaemon(
    slot: ConversationSlot,
    mode: Exclude<EngineMode, 'fbp'>,
    userPrompt: string,
    ctx: NoteContextResult,
    options: SendMessageOptions,
    plan?: BotExecutionPlan
  ): Promise<boolean> {
    const runMode = this.resolveEffectiveRunMode(userPrompt, options);
    const botMeta = plan?.bot;
    const sanitizedPrompt = this.plugin.privacy.sanitizeText(userPrompt);
    const editorContext = this.plugin.buildEditorContextPayload(options.selectionMeta || null);

    const lastUserMsg = [...slot.messages].reverse().find((m) => m.role === 'user');
    let startRes;
    try {
      startRes = await this.plugin.daemonClient.startChat({
        prompt: sanitizedPrompt,
        sessionId: slot.localId,
        userMessageId: lastUserMsg?.id,
        mode: runMode,
        engineMode: mode,
        botId: botMeta?.id || slot.botId || this.plugin.settings.activeBotId || 'default',
        editorContext,
        images: options.images,
        writeProposalMode: true,
      });
    } catch {
      // Daemon unreachable right before send -> seamless offline local fallback without losing state
      return false;
    }

    const runId = startRes.runId;
    slot.daemonRunId = runId;

    if (slot.localId === this.activeConvId) {
      await this.mountLiveSlotCard(slot);
      if (slot.liveUi) {
        slot.liveUi.engineTagEl.textContent = `Daemon · ${runMode}`;
      }
      this.scrollToBottom();
    }

    const getLiveUi = (): LiveSlotUi | null => {
      if (slot.localId !== this.activeConvId) return null;
      if (!slot.liveUi || !slot.liveUi.card?.isConnected) return null;
      return slot.liveUi;
    };

    // If the daemon already returned a synchronous final message (non-streaming mock/fast path)
    if (startRes.status === 'completed' && startRes.message) {
      const durationMs = slot.startedAt ? Math.max(0, Date.now() - slot.startedAt) : 0;
      await this.finalizeDaemonSuccess(slot, mode, runMode, userPrompt, startRes.message, durationMs, options, plan);
      return true;
    }

    let isDone = false;
    let renderChain: Promise<void> = Promise.resolve();
    const lang = this.plugin.getResolvedLang();

    const ensureThinking = (streaming = true) => {
      const ui = getLiveUi();
      if (!ui) return null;
      if (!ui.thinkingUI) {
        const shouldOpen = streaming
          ? this.shouldExpandThinkingWhileStreaming()
          : this.shouldKeepThinkingOpenWhenDone(true);
        ui.thinkingUI = this.appendThinkingBlock(ui.card, '', { open: shouldOpen, streaming });
        ui.card.insertBefore(ui.thinkingUI.details, ui.bodyEl);
        this.bindLazyThinkingToggle(ui.thinkingUI, () => slot.liveThinking);
      }
      return ui.thinkingUI;
    };

    const finalizeThinkingUI = (rawThinking?: string) => {
      const clean = stripEmoji(rawThinking || '').trim();
      const ui = getLiveUi();
      if (!ui) return;
      if (!clean && !ui.thinkingUI) return;
      const tui = ensureThinking(false);
      if (!tui) return;
      const finalText = clean || slot.liveThinking;
      if (finalText && tui.renderedText !== finalText) {
        this.renderThinkingContent(tui.body, finalText);
        tui.renderedText = finalText;
      }
      tui.details.removeClass('is-streaming');
      tui.summaryLabel.textContent = this.formatThinkingSummaryLabel(finalText, false);
      this.setThinkingOpenState(tui.details, this.shouldKeepThinkingOpenWhenDone(true));
    };

    if (startRes.planProposal) {
      slot.pendingPlan = startRes.planProposal;
      const ui = getLiveUi();
      if (ui) this.renderPlanProposalCard(slot, ui, startRes.planProposal);
    }

    await new Promise<void>((resolveRun) => {
      const cleanup = () => {
        if (isDone) return;
        isDone = true;
        this.daemonRuns.delete(runId);
        slot.daemonRunId = null;
        slot.abortFn = null;
      };

      const handle: ActiveDaemonRunHandle = {
        runId,
        slot,
        onStatus: (detail) => {
          if (isDone) return;
          slot.statusText = detail;
          const ui = getLiveUi();
          if (ui && !ui.hasReplyText && ui.initLabel?.isConnected) {
            const sec = slot.startedAt ? Math.floor((Date.now() - slot.startedAt) / 1000) : 0;
            ui.initLabel.textContent = `${detail}（${formatDuration(sec)}）`;
          }
        },
        onThinking: (thinking) => {
          if (isDone) return;
          const clean = stripEmoji(thinking);
          slot.liveThinking = clean;
          const tui = ensureThinking(true);
          if (tui) {
            tui.details.addClass('is-streaming');
            tui.summaryLabel.textContent = this.formatThinkingSummaryLabel(clean, true);
            if ((tui.details as HTMLDetailsElement).open && tui.renderedText !== clean) {
              this.renderThinkingContent(tui.body, clean);
              tui.renderedText = clean;
            }
          }
        },
        onToolCall: (tool, summary) => {
          if (isDone) return;
          const { displayName } = formatToolDisplayName(tool, lang);
          const prefix = lang === 'en' ? '[tool]' : '[工具]';
          const line = summary ? `${prefix} ${displayName} · ${stripEmoji(summary)}` : `${prefix} ${displayName}`;
          slot.liveThinking = slot.liveThinking ? `${slot.liveThinking}\n${line}` : line;
          const tui = ensureThinking(true);
          if (tui) {
            tui.details.addClass('is-streaming');
            tui.summaryLabel.textContent = this.formatThinkingSummaryLabel(slot.liveThinking, true);
            if ((tui.details as HTMLDetailsElement).open) {
              this.renderThinkingContent(tui.body, slot.liveThinking);
              tui.renderedText = slot.liveThinking;
            }
          }
        },
        onDelta: (accumulated) => {
          if (isDone) return;
          const clean = stripEmoji(accumulated);
          slot.liveReply = clean;
          const ui = getLiveUi();
          if (ui) {
            ui.hasReplyText = Boolean(clean.trim());
            renderChain = renderChain.then(async () => {
              const activeUi = getLiveUi();
              if (isDone || !activeUi) return;
              activeUi.bodyEl.empty();
              await MarkdownRenderer.render(this.app, clean, activeUi.bodyEl, '', this);
              this.wireMarkdownLinks(activeUi.bodyEl);
              this.scrollToBottom();
            });
          }
        },
        onPlanReady: (proposal) => {
          if (isDone) return;
          slot.pendingPlan = proposal;
          slot.statusText = lang === 'en' ? 'Waiting for plan approval' : '等待计划审批';
          const ui = getLiveUi();
          if (ui) {
            this.renderPlanProposalCard(slot, ui, proposal);
            if (ui.initLabel?.isConnected) {
              ui.initLabel.textContent = slot.statusText;
            }
            this.scrollToBottom();
          }
        },
        onSwarmUpdate: (update) => {
          if (isDone) return;
          if (!slot.swarmWorkers) slot.swarmWorkers = new Map();
          slot.swarmWorkers.set(update.workerId, update);
          const ui = getLiveUi();
          if (ui) {
            this.renderSwarmWorkersPanel(slot, ui);
            this.scrollToBottom();
          }
        },
        onGoalIteration: (record) => {
          if (isDone) return;
          if (!slot.goalIterations) slot.goalIterations = [];
          slot.goalIterations.push(record);
          const ui = getLiveUi();
          if (ui) {
            this.renderGoalIterationsPanel(slot, ui);
            this.scrollToBottom();
          }
        },
        onCompleted: (message, durationMs) => {
          cleanup();
          void renderChain.then(async () => {
            if (this.unloadingHandled) {
              resolveRun();
              return;
            }
            finalizeThinkingUI(message.thinking || slot.liveThinking);
            const dur =
              typeof durationMs === 'number' && durationMs >= 0
                ? durationMs
                : slot.startedAt
                ? Math.max(0, Date.now() - slot.startedAt)
                : 0;
            await this.finalizeDaemonSuccess(slot, mode, runMode, userPrompt, message, dur, options, plan);
            resolveRun();
          });
        },
        onError: (errText) => {
          cleanup();
          void renderChain.then(async () => {
            if (this.unloadingHandled) {
              resolveRun();
              return;
            }
            const durationMs = slot.startedAt ? Math.max(0, Date.now() - slot.startedAt) : 0;
            const errObj: ChatMessage = {
              role: 'assistant',
              text: errText || 'Daemon execution failed',
              author: 'Synapse',
              botId: botMeta?.id,
              botName: botMeta && botMeta.id !== 'default' ? botMeta.name : undefined,
              engineTag: `Daemon · ${mode}`,
              time: new Date().toISOString(),
              durationMs,
              isError: true,
            };
            slot.messages.push(errObj);
            slot.queuePaused = slot.queue.length > 0;
            const ui = getLiveUi();
            if (ui) {
              finalizeThinkingUI(slot.liveThinking);
              this.appendCompletionBadge(ui.headMetaEl, durationMs, true);
              this.attachHeaderCopyButton(ui.headMetaEl, errObj.text, {
                isError: true,
                card: ui.card,
                slot,
                msg: errObj,
              });
              ui.card.addClass('is-error');
              ui.bodyEl.empty();
              await MarkdownRenderer.render(this.app, errObj.text, ui.bodyEl, '', this);
              this.wireMarkdownLinks(ui.bodyEl);
              this.appendAssistantActions(ui.card, errObj.text, options.selectionMeta || null, true, true);
              this.scrollToBottom();
            } else {
              slot.hasUnreadDone = true;
            }
            slot.liveUi = null;
            slot.liveThinking = '';
            slot.liveReply = '';
            slot.statusText = '';
            slot.activeRequest = null;
            this.setSlotBusy(slot, false);
            this.archiveSlotToVaultHistory(slot);
            this.savePersistedSession();
            this.notifySlotFinished(slot, {
              durationMs,
              preview: errObj.text,
              isError: true,
              options,
            });
            options.onError?.(errObj.text);
            resolveRun();
          });
        },
        onAborted: (partialReply, partialThinking) => {
          cleanup();
          void renderChain.then(async () => {
            if (this.unloadingHandled) {
              resolveRun();
              return;
            }
            slot.activeRequest = null;
            const ui = getLiveUi();
            if (ui) finalizeThinkingUI(partialThinking || slot.liveThinking);
            const cleanPartial = stripEmoji((partialReply ?? slot.liveReply ?? '').trim());
            if (cleanPartial) {
              const partialMsg: ChatMessage = {
                role: 'assistant',
                text: cleanPartial,
                thinking: partialThinking || slot.liveThinking || undefined,
                author: 'Synapse',
                botId: botMeta?.id,
                botName: botMeta && botMeta.id !== 'default' ? botMeta.name : undefined,
                engineTag: `Daemon · stopped`,
                time: new Date().toISOString(),
                selectionMeta: options.selectionMeta || null,
              };
              slot.messages.push(partialMsg);
              if (ui) {
                ui.bodyEl.empty();
                await MarkdownRenderer.render(this.app, cleanPartial, ui.bodyEl, '', this);
                this.wireMarkdownLinks(ui.bodyEl);
                this.attachHeaderCopyButton(ui.headMetaEl, cleanPartial, {
                  assistantActions: true,
                  selectionMeta: options.selectionMeta || null,
                  card: ui.card,
                  slot,
                  msg: partialMsg,
                });
                this.appendAssistantActions(ui.card, cleanPartial, options.selectionMeta || null, true);
              }
            } else if (ui) {
              ui.bodyEl.empty();
              ui.bodyEl.createDiv({ cls: 'ag-pending-meta', text: this.t('gen_stopped') });
            }
            slot.liveUi = null;
            slot.liveThinking = '';
            slot.liveReply = '';
            slot.statusText = '';
            this.setSlotBusy(slot, false);
            this.savePersistedSession();
            options.onError?.('Cancelled');
            resolveRun();
          });
        },
      };

      this.daemonRuns.set(runId, handle);
      slot.abortFn = () => {
        void this.plugin.daemonClient.cancelRun(runId).catch(() => undefined);
        handle.onAborted(slot.liveReply, slot.liveThinking);
      };
      this.flushBufferedDaemonEvents(runId, handle);
    });

    void ctx;
    return true;
  }

  private async finalizeDaemonSuccess(
    slot: ConversationSlot,
    mode: Exclude<EngineMode, 'fbp'>,
    runMode: ChatRunMode,
    userPrompt: string,
    message: ChatMessage,
    durationMs: number,
    options: SendMessageOptions,
    plan?: BotExecutionPlan
  ): Promise<void> {
    const botMeta = plan?.bot;
    const cleanReply = stripEmoji(message.text || '');
    const finalMsg: ChatMessage = {
      ...message,
      role: 'assistant',
      text: cleanReply,
      thinking: message.thinking || slot.liveThinking || undefined,
      author: message.author || 'Synapse',
      botId: message.botId || botMeta?.id,
      botName:
        message.botName || (botMeta && botMeta.id !== 'default' ? botMeta.name : undefined),
      engineTag: message.engineTag || `Daemon · ${runMode === 'direct' ? mode : runMode}`,
      mode: message.mode || runMode,
      time: message.time || new Date().toISOString(),
      durationMs,
      selectionMeta: options.selectionMeta || null,
      planProposal: message.planProposal || slot.pendingPlan || undefined,
    };
    slot.messages.push(finalMsg);

    const ui =
      slot.localId === this.activeConvId && slot.liveUi?.card?.isConnected ? slot.liveUi : null;
    if (ui) {
      ui.engineTagEl.textContent = finalMsg.engineTag || `Daemon · ${mode}`;
      this.appendCompletionBadge(ui.headMetaEl, durationMs, false);
      ui.bodyEl.empty();
      await MarkdownRenderer.render(this.app, cleanReply, ui.bodyEl, '', this);
      this.wireMarkdownLinks(ui.bodyEl);
      this.attachHeaderCopyButton(ui.headMetaEl, cleanReply, {
        assistantActions: true,
        selectionMeta: options.selectionMeta || null,
        card: ui.card,
        slot,
        msg: finalMsg,
      });
      this.appendAssistantActions(ui.card, cleanReply, options.selectionMeta || null, true);
      this.scrollToBottom();
    } else {
      slot.hasUnreadDone = true;
    }

    slot.liveUi = null;
    slot.liveThinking = '';
    slot.liveReply = '';
    slot.statusText = '';
    slot.activeRequest = null;
    slot.pendingPlan = null;
    this.setSlotBusy(slot, false);
    this.archiveSlotToVaultHistory(slot);
    this.savePersistedSession();
    this.notifySlotFinished(slot, {
      durationMs,
      preview: cleanReply,
      isError: false,
      options,
    });

    if (options.onComplete) await options.onComplete(cleanReply);
    else if (plan?.allowAutoWriteback !== false) {
      await this.plugin.maybeAutoWriteback(userPrompt, cleanReply);
    }

    if (!slot.stoppedByUser && !slot.queuePaused && slot.queue.length > 0) {
      void this.drainSlotQueue(slot);
    }
  }

  private async executeViaDirectEngine(
    slot: ConversationSlot,
    mode: Exclude<EngineMode, 'fbp'>,
    userPrompt: string,
    ctx: NoteContextResult,
    options: SendMessageOptions,
    plan?: BotExecutionPlan
  ): Promise<void> {
    if (slot.localId === this.activeConvId) {
      await this.mountLiveSlotCard(slot);
      this.scrollToBottom();
    }

    let isDone = false;
    let lastRender = 0;
    let renderSeq = 0;
    let renderChain: Promise<void> = Promise.resolve();
    let lastThinkingRenderAt = 0;
    let pendingThinkingTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingPartialTimer: ReturnType<typeof setTimeout> | null = null;
    let latestPartialSnapshot = '';

    const getLiveUi = (): LiveSlotUi | null => {
      if (slot.localId !== this.activeConvId) return null;
      if (!slot.liveUi || !slot.liveUi.card?.isConnected) return null;
      return slot.liveUi;
    };

    const ensureThinking = (streaming = true) => {
      const ui = getLiveUi();
      if (!ui) return null;
      if (!ui.thinkingUI) {
        const shouldOpen = streaming ? this.shouldExpandThinkingWhileStreaming() : this.shouldKeepThinkingOpenWhenDone(true);
        ui.thinkingUI = this.appendThinkingBlock(ui.card, '', { open: shouldOpen, streaming });
        ui.card.insertBefore(ui.thinkingUI.details, ui.bodyEl);
        this.bindLazyThinkingToggle(ui.thinkingUI, () => slot.liveThinking);
      }
      return ui.thinkingUI;
    };

    const flushThinkingRender = () => {
      if (pendingThinkingTimer) {
        clearTimeout(pendingThinkingTimer);
        pendingThinkingTimer = null;
      }
      const tui = ensureThinking(true);
      if (!tui || !slot.liveThinking) return;
      tui.summaryLabel.textContent = this.formatThinkingSummaryLabel(slot.liveThinking, true);
      if ((tui.details as HTMLDetailsElement).open && tui.renderedText !== slot.liveThinking) {
        this.renderThinkingContent(tui.body, slot.liveThinking);
        tui.renderedText = slot.liveThinking;
        tui.body.scrollTop = tui.body.scrollHeight;
      }
      lastThinkingRenderAt = Date.now();
    };

    const scheduleThinkingRender = () => {
      const elapsedSince = Date.now() - lastThinkingRenderAt;
      if (elapsedSince >= 90) {
        flushThinkingRender();
        return;
      }
      if (!pendingThinkingTimer) {
        pendingThinkingTimer = setTimeout(() => {
          pendingThinkingTimer = null;
          if (!isDone) {
            flushThinkingRender();
            if (getLiveUi()) this.scrollToBottom();
          }
        }, 90 - elapsedSince);
      }
    };

    const finalizeThinkingUI = (rawThinking?: string) => {
      if (pendingThinkingTimer) {
        clearTimeout(pendingThinkingTimer);
        pendingThinkingTimer = null;
      }
      const clean = stripEmoji(rawThinking || '').trim();
      const ui = getLiveUi();
      if (!ui) return;
      if (!clean && !ui.thinkingUI) return;
      const tui = ensureThinking(false);
      if (!tui) return;
      const finalText = clean || slot.liveThinking;
      if (finalText && tui.renderedText !== finalText) {
        this.renderThinkingContent(tui.body, finalText);
        tui.renderedText = finalText;
      }
      tui.details.removeClass('is-streaming');
      tui.summaryLabel.textContent = this.formatThinkingSummaryLabel(finalText, false);
      this.setThinkingOpenState(tui.details, this.shouldKeepThinkingOpenWhenDone(true));
    };

    const renderPartialSnapshot = (snapshot: string) => {
      if (isDone) return;
      lastRender = Date.now();
      const mySeq = ++renderSeq;
      renderChain = renderChain.then(async () => {
        const activeUi = getLiveUi();
        if (isDone || mySeq !== renderSeq || !activeUi) return;
        if (this.hasSelectionInside(activeUi.bodyEl)) return;
        const savedTableScroll = Array.from(activeUi.bodyEl.querySelectorAll('.ag-table-wrap') || []).map(
          (el) => (el as HTMLElement).scrollLeft || 0
        );
        const savedPreScroll = Array.from(activeUi.bodyEl.querySelectorAll('pre') || []).map(
          (el) => (el as HTMLElement).scrollLeft || 0
        );
        activeUi.bodyEl.empty();
        await MarkdownRenderer.render(this.app, snapshot, activeUi.bodyEl, '', this);
        this.wireMarkdownLinks(activeUi.bodyEl);
        if (savedTableScroll.some((x) => x > 0)) {
          Array.from(activeUi.bodyEl.querySelectorAll('.ag-table-wrap') || []).forEach((el, i) => {
            if (savedTableScroll[i]) (el as HTMLElement).scrollLeft = savedTableScroll[i];
          });
        }
        if (savedPreScroll.some((x) => x > 0)) {
          Array.from(activeUi.bodyEl.querySelectorAll('pre') || []).forEach((el, i) => {
            if (savedPreScroll[i]) (el as HTMLElement).scrollLeft = savedPreScroll[i];
          });
        }
        if (!isDone && mySeq === renderSeq && getLiveUi()) this.scrollToBottom();
      });
    };

    const schedulePartialRender = (replyAcc: string) => {
      if (isDone) return;
      const cleanSnapshot = stripEmoji(replyAcc);
      slot.liveReply = cleanSnapshot;
      const ui = getLiveUi();
      if (ui) ui.hasReplyText = Boolean(cleanSnapshot.trim());
      if (!ui || !cleanSnapshot.trim()) return;
      latestPartialSnapshot = cleanSnapshot;
      const minInterval = cleanSnapshot.length > 2400 ? 220 : cleanSnapshot.length > 900 ? 140 : 90;
      const elapsed = Date.now() - lastRender;
      if (elapsed >= minInterval) {
        if (pendingPartialTimer) {
          clearTimeout(pendingPartialTimer);
          pendingPartialTimer = null;
        }
        renderPartialSnapshot(latestPartialSnapshot);
      } else if (!pendingPartialTimer) {
        pendingPartialTimer = setTimeout(() => {
          pendingPartialTimer = null;
          if (!isDone && latestPartialSnapshot) {
            renderPartialSnapshot(latestPartialSnapshot);
          }
        }, minInterval - elapsed);
      }
    };

    // Snapshot attached/target files before CLI engine runs (protects against direct CLI edits)
    const snapCapture = this.plugin.timeMachine.beginCapture(
      `${mode}: ${userPrompt.slice(0, 32)}`
    );
    const trackedPaths = [...ctx.attachedPaths];
    if (options.targetNote && !trackedPaths.includes(options.targetNote)) {
      trackedPaths.push(options.targetNote);
    }
    snapCapture.recordBefore(trackedPaths);

    const runSettings = plan?.effectiveSettings || this.plugin.settings;
    const botMeta = plan?.bot;
    const sanitizedPrompt = this.plugin.privacy.sanitizeText(userPrompt);
    const exec = dispatchEngine(
      mode,
      {
        prompt: sanitizedPrompt,
        contextBlock: ctx.contextBlock,
        history: slot.messages.slice(0, -1),
        cwd: this.plugin.getBasePath(),
        settings: runSettings,
        images: options.images,
        sessionId: slot.sessionId,
        sessionSource: slot.sessionSource,
      },
      {
        onStatus: (s) => {
          slot.statusText = s;
          const ui = getLiveUi();
          if (!isDone && ui && !ui.hasReplyText && ui.initLabel?.isConnected) {
            const sec = slot.startedAt ? Math.floor((Date.now() - slot.startedAt) / 1000) : 0;
            ui.initLabel.textContent = `${s}（${formatDuration(sec)}）`;
          }
        },
        onThinking: (acc) => {
          const clean = stripEmoji(acc);
          slot.liveThinking = clean;
          const ui = getLiveUi();
          if (ui) {
            const tui = ensureThinking(true);
            if (tui) {
              tui.details.addClass('is-streaming');
              tui.summaryLabel.textContent = this.formatThinkingSummaryLabel(clean, true);
              scheduleThinkingRender();
              this.scrollToBottom();
            }
          }
        },
        onTextDelta: (acc) => {
          schedulePartialRender(acc);
        },
        onSessionId: (sid, src) => {
          slot.sessionId = sid;
          slot.sessionSource = src;
        },
      }
    );

    slot.abortFn = () => {
      if (pendingThinkingTimer) {
        clearTimeout(pendingThinkingTimer);
        pendingThinkingTimer = null;
      }
      if (pendingPartialTimer) {
        clearTimeout(pendingPartialTimer);
        pendingPartialTimer = null;
      }
      exec.abort();
    };

    try {
      const result = await exec.promise;
      if (this.unloadingHandled) return;
      isDone = true;
      renderSeq += 1;
      slot.abortFn = null;
      if (pendingThinkingTimer) {
        clearTimeout(pendingThinkingTimer);
        pendingThinkingTimer = null;
      }
      if (pendingPartialTimer) {
        clearTimeout(pendingPartialTimer);
        pendingPartialTimer = null;
      }

      await renderChain;
      snapCapture.commit();

      if (result.sessionId) {
        slot.sessionId = result.sessionId;
        slot.sessionSource = result.sessionSource || mode;
      }

      const durationMs = slot.startedAt ? Math.max(0, Date.now() - slot.startedAt) : 0;
      const finalMsg: ChatMessage = {
        role: 'assistant',
        text: result.reply,
        thinking: result.thinking,
        author: 'Synapse',
        botId: botMeta?.id,
        botName: botMeta && botMeta.id !== 'default' ? botMeta.name : undefined,
        engineTag: result.engineTag,
        time: new Date().toISOString(),
        durationMs,
        selectionMeta: options.selectionMeta || null,
      };
      slot.messages.push(finalMsg);

      const ui = getLiveUi();
      if (ui) {
        ui.engineTagEl.textContent = result.engineTag;
        this.appendCompletionBadge(ui.headMetaEl, durationMs, false);
        finalizeThinkingUI(result.thinking);
        ui.bodyEl.empty();
        await MarkdownRenderer.render(this.app, result.reply, ui.bodyEl, '', this);
        this.wireMarkdownLinks(ui.bodyEl);
        this.attachHeaderCopyButton(ui.headMetaEl, result.reply, {
          assistantActions: true,
          selectionMeta: options.selectionMeta || null,
          card: ui.card,
          slot,
          msg: finalMsg,
        });
        this.appendAssistantActions(ui.card, result.reply, options.selectionMeta || null, true);
        this.scrollToBottom();
      } else {
        slot.hasUnreadDone = true;
      }

      slot.liveUi = null;
      slot.liveThinking = '';
      slot.liveReply = '';
      slot.statusText = '';
      slot.activeRequest = null;
      this.setSlotBusy(slot, false);
      this.archiveSlotToVaultHistory(slot);
      this.savePersistedSession();
      this.notifySlotFinished(slot, {
        durationMs,
        preview: result.reply,
        isError: false,
        options,
      });

      if (options.onComplete) await options.onComplete(result.reply);
      else if (plan?.allowAutoWriteback !== false) {
        await this.plugin.maybeAutoWriteback(userPrompt, result.reply);
      }

      if (!slot.stoppedByUser && !slot.queuePaused && slot.queue.length > 0) {
        void this.drainSlotQueue(slot);
      }
    } catch (err) {
      isDone = true;
      renderSeq += 1;
      if (pendingThinkingTimer) {
        clearTimeout(pendingThinkingTimer);
        pendingThinkingTimer = null;
      }
      if (pendingPartialTimer) {
        clearTimeout(pendingPartialTimer);
        pendingPartialTimer = null;
      }
      slot.abortFn = null;
      await renderChain;
      snapCapture.commit();

      if (err instanceof EngineAbortedError) {
        if (this.unloadingHandled) return;
        slot.activeRequest = null;
        const ui = getLiveUi();
        if (ui) finalizeThinkingUI(err.partialThinking);
        if (err.partialReply.trim()) {
          const partial = stripEmoji(err.partialReply.trim());
          const partialMsg: ChatMessage = {
            role: 'assistant',
            text: partial,
            thinking: err.partialThinking,
            author: 'Synapse',
            botId: botMeta?.id,
            botName: botMeta && botMeta.id !== 'default' ? botMeta.name : undefined,
            engineTag: `${mode} · stopped`,
            time: new Date().toISOString(),
            selectionMeta: options.selectionMeta || null,
          };
          slot.messages.push(partialMsg);
          if (ui) {
            ui.bodyEl.empty();
            await MarkdownRenderer.render(this.app, partial, ui.bodyEl, '', this);
            this.wireMarkdownLinks(ui.bodyEl);
            this.attachHeaderCopyButton(ui.headMetaEl, partial, {
              assistantActions: true,
              selectionMeta: options.selectionMeta || null,
              card: ui.card,
              slot,
              msg: partialMsg,
            });
            this.appendAssistantActions(ui.card, partial, options.selectionMeta || null, true);
          }
        } else if (ui) {
          ui.bodyEl.empty();
          ui.bodyEl.createDiv({ cls: 'ag-pending-meta', text: this.t('gen_stopped') });
        }
        slot.liveUi = null;
        slot.liveThinking = '';
        slot.liveReply = '';
        slot.statusText = '';
        this.setSlotBusy(slot, false);
        this.savePersistedSession();
        options.onError?.('Cancelled');
        return;
      }

      const durationMs = slot.startedAt ? Math.max(0, Date.now() - slot.startedAt) : 0;
      const errMsg = (err as Error).message || 'Execution failed';
      const errObj: ChatMessage = {
        role: 'assistant',
        text: errMsg,
        author: 'Synapse',
        botId: botMeta?.id,
        botName: botMeta && botMeta.id !== 'default' ? botMeta.name : undefined,
        engineTag: mode,
        time: new Date().toISOString(),
        durationMs,
        isError: true,
      };
      slot.messages.push(errObj);
      slot.queuePaused = slot.queue.length > 0;
      const ui = getLiveUi();
      if (ui) {
        finalizeThinkingUI(slot.liveThinking);
        this.appendCompletionBadge(ui.headMetaEl, durationMs, true);
        this.attachHeaderCopyButton(ui.headMetaEl, errMsg, {
          isError: true,
          card: ui.card,
          slot,
          msg: errObj,
        });
        ui.card.addClass('is-error');
        ui.bodyEl.empty();
        await MarkdownRenderer.render(this.app, errMsg, ui.bodyEl, '', this);
        this.wireMarkdownLinks(ui.bodyEl);
        this.appendAssistantActions(ui.card, errMsg, options.selectionMeta || null, true, true);
        this.scrollToBottom();
      } else {
        slot.hasUnreadDone = true;
      }
      slot.liveUi = null;
      slot.liveThinking = '';
      slot.liveReply = '';
      slot.statusText = '';
      slot.activeRequest = null;
      this.setSlotBusy(slot, false);
      this.archiveSlotToVaultHistory(slot);
      this.savePersistedSession();
      this.notifySlotFinished(slot, {
        durationMs,
        preview: errMsg,
        isError: true,
        options,
      });
      options.onError?.(errMsg);
    }
  }

  private async executeViaFbp(
    slot: ConversationSlot,
    userPrompt: string,
    ctx: NoteContextResult,
    options: SendMessageOptions,
    plan?: BotExecutionPlan
  ): Promise<void> {
    const reqId = `req_${Date.now()}`;
    const recentHistory = this.plugin.settings.includeHistoryInFbp
      ? slot.messages
          .slice(-7, -1)
          .filter((m) => m.text && !m.isError)
          .map((m) => `- **${m.role === 'user' ? 'User' : 'Assistant'}**: ${m.text.slice(0, 600)}`)
          .join('\n')
      : '';

    const imgBlock =
      options.images && options.images.length > 0
        ? `## Attached Screenshots / Images\n${options.images.map((i) => `- ${i.name} (${i.mimeType}) -> \`${i.absPath}\``).join('\n')}`
        : '';
    const combinedContextText = [ctx.contextBlock, imgBlock].filter(Boolean).join('\n\n');
    const inboxInfo = this.plugin.writeInboxPayload({
      id: reqId,
      prompt: this.plugin.privacy.sanitizeText(userPrompt),
      historyBlock: recentHistory,
      contextText: combinedContextText,
      targetNote: options.targetNote || ctx.activeFilePath || '',
      taskId: options.taskId || '',
      attachedNotes: [
        ...ctx.attachedPaths,
        ...(options.images || []).map((i) => i.relPath).filter(Boolean),
      ],
      mode: (plan?.effectiveSettings || this.plugin.settings).agyPermissionMode,
    });

    const ui = await this.mountLiveSlotCard(slot);
    ui.bodyEl.empty();
    const pendingBox = ui.bodyEl.createDiv({ cls: 'ag-pending-box' });

    const stepsRow = pendingBox.createDiv({ cls: 'ag-fbp-steps' });
    const step1 = stepsRow.createSpan({ cls: 'ag-fbp-step is-done', text: this.t('step_inbox') });
    const step2 = stepsRow.createSpan({
      cls: 'ag-fbp-step is-active',
      text: this.t('step_processing'),
    });
    const step3 = stepsRow.createSpan({ cls: 'ag-fbp-step', text: this.t('step_done') });

    const statusRow = pendingBox.createDiv({ cls: 'ag-pending-status' });
    setIcon(statusRow.createSpan(), 'loader-2');
    const statusLabel = statusRow.createSpan({
      text: this.t('fbp_waiting', { t: '00:00' }),
    });
    ui.steps = { step1, step2, step3, statusLabel };

    const streamPreviewEl = pendingBox.createDiv({ cls: 'ag-msg-body' });

    const metaRow = pendingBox.createDiv({ cls: 'ag-pending-meta' });
    metaRow.createSpan({ text: 'Inbox: ' });
    metaRow.createEl('code', { text: inboxInfo.relInbox });
    metaRow.createSpan({ text: ' · ID: ' });
    metaRow.createEl('code', { text: reqId });

    const wakePrompt = `请使用 synapse-bridge 技能处理 ${inboxInfo.relInbox} 中的待办请求 (${reqId})，完成后按相同 id 将结果写入 ${inboxInfo.relOutbox}（status: completed）。`;

    const actionRow = pendingBox.createDiv({ cls: 'ag-pending-actions' });
    let isPolling = false;
    let isDone = false;
    let streamRenderSeq = 0;

    if (!this.plugin.nativeDaemon.isRunning()) {
      const startDaemonBtn = actionRow.createEl('button', { cls: 'ag-msg-btn is-accent' });
      setIcon(startDaemonBtn.createSpan(), 'play');
      startDaemonBtn.createSpan({ text: this.t('start_daemon_btn') });
      startDaemonBtn.addEventListener('click', () => {
        this.plugin.startNativeDaemon();
        if (this.plugin.nativeDaemon.isRunning()) startDaemonBtn.remove();
      });

      const directCli = this.plugin.detectBestDirectCli();
      if (directCli) {
        const switchBtn = actionRow.createEl('button', { cls: 'ag-msg-btn' });
        setIcon(switchBtn.createSpan(), 'zap');
        switchBtn.createSpan({
          text: this.t('switch_cli_btn', { cli: this.t(`engine_${directCli}`) }),
        });
        switchBtn.addEventListener('click', async () => {
          isDone = true;
          if (slot.fbpPollTimer) {
            clearInterval(slot.fbpPollTimer);
            slot.fbpPollTimer = null;
          }
          if (slot.fbpElapsedTimer) {
            clearInterval(slot.fbpElapsedTimer);
            slot.fbpElapsedTimer = null;
          }
          slot.abortFn = null;
          this.plugin.markInboxStatus('cancelled');
          if (ui.card.isConnected) ui.card.remove();
          slot.liveUi = null;
          this.plugin.settings.engineMode = directCli;
          await this.plugin.saveSettings();
          if (this.modeSelectEl) this.modeSelectEl.value = directCli;
          slot.mode = directCli;
          this.setSlotBusy(slot, true);
          await this.executeViaDirectEngine(slot, directCli, userPrompt, ctx, options);
        });
      }
    }

    const copyWakeBtn = actionRow.createEl('button', { cls: 'ag-msg-btn' });
    setIcon(copyWakeBtn.createSpan(), 'clipboard-copy');
    copyWakeBtn.createSpan({ text: this.t('copy_wake') });
    copyWakeBtn.addEventListener('click', async () => {
      await navigator.clipboard.writeText(wakePrompt);
      new Notice(this.t('wake_copied'));
    });

    const cancelBtn = actionRow.createEl('button', { cls: 'ag-msg-btn' });
    setIcon(cancelBtn.createSpan(), 'x');
    cancelBtn.createSpan({ text: this.t('cancel_wait') });
    cancelBtn.addEventListener('click', () => this.stopSlotExecution(slot, false));

    this.scrollToBottom();

    const startTime = Date.now();
    let stage: 'waiting' | 'processing' | 'streaming' = 'waiting';
    let lastStreamText = '';

    slot.fbpElapsedTimer = setInterval(() => {
      if (isDone) return;
      const sec = Math.floor((Date.now() - startTime) / 1000);
      const tStr = formatDuration(sec);
      const sTxt =
        stage === 'streaming'
          ? this.t('fbp_streaming', { t: tStr })
          : stage === 'processing'
          ? this.t('fbp_processing', { t: tStr })
          : this.t('fbp_waiting', { t: tStr });
      slot.statusText = sTxt;
      if (slot.localId === this.activeConvId && statusLabel.isConnected) {
        statusLabel.textContent = sTxt;
      }
    }, 1000);

    const finalize = async (
      isError: boolean,
      replyText: string,
      extraMeta: Record<string, string> = {}
    ) => {
      if (isDone || this.unloadingHandled) return;
      isDone = true;
      streamRenderSeq += 1;
      if (slot.fbpPollTimer) {
        clearInterval(slot.fbpPollTimer);
        slot.fbpPollTimer = null;
      }
      if (slot.fbpElapsedTimer) {
        clearInterval(slot.fbpElapsedTimer);
        slot.fbpElapsedTimer = null;
      }
      slot.abortFn = null;

      const durationMs = slot.startedAt ? Math.max(0, Date.now() - slot.startedAt) : 0;
      const cleanReply = stripEmoji(replyText || '(Completed with empty output)');
      const fbpMsg: ChatMessage = {
        role: 'assistant',
        text: cleanReply,
        author: 'Synapse',
        botId: plan?.bot?.id,
        botName: plan?.bot && plan.bot.id !== 'default' ? plan.bot.name : undefined,
        engineTag: extraMeta.backend ? `FBP/${extraMeta.backend}` : 'FBP',
        time: new Date().toISOString(),
        durationMs,
        isError,
        selectionMeta: options.selectionMeta || null,
      };
      slot.messages.push(fbpMsg);

      if (slot.localId === this.activeConvId && slot.liveUi?.card?.isConnected) {
        const liveCard = slot.liveUi.card;
        const liveBody = slot.liveUi.bodyEl;
        this.appendCompletionBadge(slot.liveUi.headMetaEl, durationMs, isError);
        if (isError) liveCard.addClass('is-error');
        liveBody.empty();
        await MarkdownRenderer.render(this.app, cleanReply, liveBody, '', this);
        this.wireMarkdownLinks(liveBody);
        this.attachHeaderCopyButton(slot.liveUi.headMetaEl, cleanReply, {
          assistantActions: true,
          selectionMeta: options.selectionMeta || null,
          isError,
          card: liveCard,
          slot,
          msg: fbpMsg,
        });
        this.appendAssistantActions(liveCard, cleanReply, options.selectionMeta || null, true, isError);
        this.scrollToBottom();
      } else {
        slot.hasUnreadDone = true;
      }

      if (isError) slot.queuePaused = slot.queue.length > 0;
      slot.liveUi = null;
      slot.liveReply = '';
      slot.statusText = '';
      slot.activeRequest = null;
      this.setSlotBusy(slot, false);
      this.archiveSlotToVaultHistory(slot);
      this.savePersistedSession();
      this.notifySlotFinished(slot, {
        durationMs,
        preview: cleanReply,
        isError,
        options,
      });

      if (!isError) {
        if (options.onComplete) await options.onComplete(cleanReply);
        else if (plan?.allowAutoWriteback !== false) {
          await this.plugin.maybeAutoWriteback(userPrompt, cleanReply);
        }
        if (!slot.stoppedByUser && !slot.queuePaused && slot.queue.length > 0) {
          void this.drainSlotQueue(slot);
        }
      } else {
        options.onError?.(cleanReply);
      }
    };

    slot.abortFn = () => {
      if (isDone) return;
      isDone = true;
      streamRenderSeq += 1;
      this.plugin.markInboxStatus('cancelled');
      if (slot.localId === this.activeConvId && slot.liveUi?.bodyEl?.isConnected) {
        slot.liveUi.bodyEl.empty();
        slot.liveUi.bodyEl.createDiv({ cls: 'ag-pending-meta', text: this.t('fbp_cancelled') });
      }
      slot.liveUi = null;
      options.onError?.('Cancelled');
    };

    const pollBridge = async () => {
      if (isDone || isPolling) return;
      isPolling = true;
      try {
        if (stage === 'waiting') {
          const inboxState = this.plugin.readInboxPayload();
          if (inboxState && inboxState.meta.id === reqId && inboxState.meta.status === 'processing') {
            stage = 'processing';
            if (step1.isConnected) step1.className = 'ag-fbp-step is-done';
            if (step2.isConnected) step2.className = 'ag-fbp-step is-active';
          }
        }

        const out = this.plugin.readOutboxPayload();
        if (!out || out.meta.id !== reqId || isDone) return;

        if (out.meta.status === 'streaming') {
          if (out.meta.status_text) {
            slot.statusText = out.meta.status_text;
            if (slot.localId === this.activeConvId && statusLabel.isConnected) {
              statusLabel.textContent = out.meta.status_text;
            }
          }
          if (out.body && out.body.trim() && out.body !== lastStreamText) {
            stage = 'streaming';
            lastStreamText = out.body;
            slot.liveReply = stripEmoji(out.body);
            if (slot.localId === this.activeConvId && streamPreviewEl.isConnected) {
              step2.className = 'ag-fbp-step is-done';
              step3.className = 'ag-fbp-step is-active';
              const mySeq = ++streamRenderSeq;
              streamPreviewEl.empty();
              await MarkdownRenderer.render(this.app, slot.liveReply, streamPreviewEl, '', this);
              this.wireMarkdownLinks(streamPreviewEl);
              if (!isDone && mySeq === streamRenderSeq) this.scrollToBottom();
            }
          }
        } else if (out.meta.status === 'completed') {
          await finalize(false, out.body, out.meta);
        } else if (out.meta.status === 'error') {
          await finalize(true, out.body, out.meta);
        }
      } finally {
        isPolling = false;
      }
    };

    slot.fbpPollTimer = setInterval(() => void pollBridge(), 500);
  }

  async exportCurrentSession(): Promise<void> {
    if (this.messages.length === 0) return;
    await this.plugin.exportSessionToVault(
      this.currentSessionTitle,
      this.currentSessionId || '',
      this.messages
    );
  }
}
