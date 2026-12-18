import type { DaemonWsEvent, FleetRun, FleetWorker } from '@synapse/shared-protocol';
import { agentHoverPeek, renderAgentMoodAvatar, resolveAgentMood } from './agent-avatar';
import { AgentApiClient, DaemonEventSocket, type WorkspaceFileEntry } from './api-client';
import { CommandPaletteModal } from './command-palette';
import { el, replaceContent } from './dom';
import { getLocale, onLocaleChange, t, type I18nKey } from './i18n';
import { svgIcon, type IconName } from './icons';
import {
  getPlatformFileManagerLabel,
  isNativeMacApp,
  nativePickFolder,
  nativeRevealInFinder,
  nativeSetDockBadge,
  nativeStartWindowDrag,
  nativeToggleWindowZoom,
  supportsLocalDesktopActions,
} from './native-bridge';
import { NewProjectModal } from './new-project-modal';
import { MobileRemoteModal } from './mobile-remote-modal';
import { hasCompletedOnboarding, OnboardingWizardModal } from './onboarding-modal';
import { WorkScanModal } from './work-scan-modal';
import { AppStore, type AppStateSnapshot, type ExtensionId, type NavTabId } from './state';
import { applyPaletteAndTheme } from './themes';
import { ChatView } from './views/chat-view';
import { FleetView } from './views/fleet-view';
import { GatewayPoolView } from './views/gateway-pool-view';
import { HistoryView } from './views/history-view';
import { InspectorDrawer, type InspectorFileProvenance } from './views/inspector-drawer';
import { SettingsView, type SettingsSectionId } from './views/settings-view';
import { VaultView } from './views/vault-view';
import type { GatewaysView } from './views/gateways-view';
import type { KnowledgeHubView } from './views/hub-view';
import type { MemoryRadarView } from './views/memory-radar-view';
import type { ProposalsView } from './views/proposals-view';
import type { SkillsView } from './views/skills-view';
import type { TodayView } from './views/today-view';
import type { WorkflowsView } from './views/workflows-view';
import type { WorkspacesView } from './views/workspaces-view';

interface CoreNavSpec {
  id: NavTabId;
  labelKey: I18nKey;
  icon: IconName;
}

interface ExtensionNavSpec {
  id: ExtensionId;
  labelKey: I18nKey;
  icon: IconName;
}

const PRIMARY_CORE_TABS: CoreNavSpec[] = [
  { id: 'fleet', labelKey: 'nav.fleet', icon: 'layers' },
  { id: 'chat', labelKey: 'nav.chat', icon: 'chat' },
  { id: 'model-gateway', labelKey: 'nav.modelGateway', icon: 'sliders' },
  { id: 'vault', labelKey: 'nav.vault', icon: 'key' },
  { id: 'history', labelKey: 'nav.history', icon: 'history' },
];

const EXTENSION_NAV_MAP: Record<ExtensionId, ExtensionNavSpec> = {
  today: { id: 'today', labelKey: 'ext.today', icon: 'target' },
  proposals: { id: 'proposals', labelKey: 'ext.proposals', icon: 'diff' },
  skills: { id: 'skills', labelKey: 'ext.skills', icon: 'spark' },
  gateways: { id: 'gateways', labelKey: 'ext.gateways', icon: 'gateway' },
  memory: { id: 'memory', labelKey: 'ext.memory', icon: 'brain' },
  hub: { id: 'hub', labelKey: 'ext.hub', icon: 'database' },
  workflows: { id: 'workflows', labelKey: 'ext.workflows', icon: 'zap' },
  'motion-lab': { id: 'motion-lab', labelKey: 'ext.motionLab', icon: 'activity' },
};

const TAB_LABEL_KEYS: Record<NavTabId, I18nKey> = {
  fleet: 'nav.fleet',
  chat: 'nav.chat',
  'model-gateway': 'nav.modelGateway',
  vault: 'nav.vault',
  history: 'nav.history',
  today: 'ext.today',
  proposals: 'ext.proposals',
  skills: 'ext.skills',
  gateways: 'ext.gateways',
  memory: 'ext.memory',
  hub: 'ext.hub',
  workflows: 'ext.workflows',
  workspaces: 'app.workspaces',
  settings: 'app.settings',
};

class VeloSwarmDesktopApp {
  private readonly root: HTMLElement;
  private readonly api = new AgentApiClient();
  private readonly store = new AppStore();
  private readonly socket = new DaemonEventSocket(this.api);

  // Core eager views
  private readonly chatView: ChatView;
  private readonly fleetView: FleetView;
  private readonly historyView: HistoryView;
  private readonly gatewayPoolView: GatewayPoolView;
  private readonly settingsView: SettingsView;
  private readonly vaultView: VaultView;
  private readonly inspector: InspectorDrawer;

  // Lazy-loaded secondary views (dynamic import() chunks)
  private todayView: TodayView | null = null;
  private skillsView: SkillsView | null = null;
  private memoryRadarView: MemoryRadarView | null = null;
  private hubView: KnowledgeHubView | null = null;
  private gatewaysView: GatewaysView | null = null;
  private workflowsView: WorkflowsView | null = null;
  private proposalsView: ProposalsView | null = null;
  private workspacesView: WorkspacesView | null = null;
  private readonly lazyLoaders = new Map<string, Promise<HTMLElement>>();

  private readonly commandPalette: CommandPaletteModal;
  private readonly onboardingModal: OnboardingWizardModal;
  private readonly newProjectModal: NewProjectModal;
  private readonly workScanModal: WorkScanModal;
  private readonly mobileRemoteModal: MobileRemoteModal;
  private mobileRemoteEnabled = false;

  private readonly segBarEl: HTMLElement;
  private readonly statusChipEl: HTMLElement;
  private readonly quickActionsEl: HTMLElement;
  private readonly sidebarEl: HTMLElement;
  private readonly sidebarWorkspacesEl: HTMLElement;
  private readonly sidebarFleetEl: HTMLElement;
  private readonly sidebarFilesEl: HTMLElement;
  private readonly sidebarToolsEl: HTMLElement;
  private readonly sidebarFooterEl: HTMLElement;
  private readonly sidebarContextTabsEl: HTMLElement;
  private readonly sidebarFilesPaneEl: HTMLElement;
  private readonly sidebarFleetPaneEl: HTMLElement;
  private readonly offlineBannerEl: HTMLElement;
  private readonly viewHostEl: HTMLElement;
  private readonly toastStackEl: HTMLElement;
  private readonly fileSearchInputEl: HTMLInputElement;
  private readonly sidebarFleetToolbarLabelEl: HTMLElement;
  private readonly sidebarFleetNewBtnLabelEl: HTMLElement;

  private sidebarContextTab: 'files' | 'runs' = 'runs';
  private sidebarExtensionsExpanded = true;
  private sidebarFleetNavExpanded = true;
  private readonly expandedSidebarRunIds = new Set<string>();
  private readonly collapsedNavRunIds = new Set<string>();
  private readonly sidebarFleetNavSubEl: HTMLElement;
  private lastSidebarFleetNavSig = '';
  private cachedFleetRuns: FleetRun[] = [];
  private workspaceFiles: WorkspaceFileEntry[] = [];
  private fileFilterQuery = '';
  private fileBrowserMode: 'tree' | 'flat' = 'tree';
  private collapsedFolders = new Set<string>();
  private initializedCollapsedForWs = '';
  private wsSwitcherOpen = false;
  private wsSwitcherFilter = '';
  private wsPopoverPortalEl: HTMLElement | null = null;
  private lastRenderedWorkspaceId = '';
  private lastRenderedTab: NavTabId = 'fleet';
  private readonly fileModeToggleBtnEl: HTMLButtonElement;
  private readonly fileCountBadgeEl: HTMLElement;
  private readonly newNoteRowEl: HTMLElement;
  private readonly newNoteInputEl: HTMLInputElement;
  private readonly openFileInInspector: (relPath: string) => void;

  constructor(root: HTMLElement) {
    this.root = root;
    document.documentElement.lang = getLocale();
    if (isNativeMacApp()) {
      document.body.classList.add('is-macos-app');
    }

    const openFileInInspector = (relPath: string) => {
      const wsId = this.store.getState().activeWorkspaceId;
      if (!wsId || !relPath) return;
      this.store.setInspectorFilePath(relPath);
      void this.inspector.openFile(wsId, relPath);
    };
    this.openFileInInspector = openFileInInspector;

    const openSessionInChat = (sessionId: string) => {
      this.store.setActiveTab('chat');
      void this.chatView.openSessionById(sessionId);
    };

    this.sidebarFleetNavSubEl = el('div', { className: 'sb-fleet-nav-sub' });
    this.chatView = new ChatView(this.api, this.store);
    this.fleetView = new FleetView(
      this.api,
      this.store,
      (runs) => {
        this.cachedFleetRuns = runs;
        this.renderSidebarFleet(runs);
        this.renderSidebarFleetNavSub();
        this.renderSidebarContextTabs();
      },
      (relPath) => {
        void this.refreshWorkspaceFiles();
        void this.memoryRadarView?.refresh();
        openFileInInspector(relPath);
      },
      () => {
        if (this.segBarEl && this.store.getState().activeTab === 'fleet') {
          this.renderTopbarCenter(this.store.getState());
        }
      },
      async (projectPath: string, projectName: string): Promise<string | null> => {
        const norm = projectPath.replace(/\/+$/, '');
        const existing = this.store
          .getState()
          .workspaces.find((w) => w.basePath.replace(/\/+$/, '') === norm);
        if (existing) {
          this.store.setActiveWorkspace(existing.id);
          return existing.id;
        }
        try {
          const res = await this.api.registerWorkspace({
            basePath: projectPath,
            name: projectName || undefined,
          });
          await this.loadWorkspaces();
          this.store.setActiveWorkspace(res.workspace.id);
          this.store.pushToast(
            'success',
            getLocale() === 'en-US' ? 'Workspace bound and activated' : '已自动挂载并切换项目工作区',
            res.workspace.name
          );
          return res.workspace.id;
        } catch (err) {
          this.store.pushToast(
            'error',
            getLocale() === 'en-US' ? 'Failed to switch directory' : '切换项目目录失败',
            err instanceof Error ? err.message : String(err)
          );
          return null;
        }
      },
      (msg) => {
        this.socket.send(msg);
      }
    );
    this.historyView = new HistoryView(this.api, this.store, openSessionInChat, openFileInInspector);
    this.gatewayPoolView = new GatewayPoolView(this.api, this.store);
    this.settingsView = new SettingsView(
      this.api,
      this.store,
      (extId) => this.openExtension(extId),
      () => void this.mobileRemoteModal.open()
    );
    this.mobileRemoteModal = new MobileRemoteModal(this.api, this.store, (enabled) => {
      if (this.mobileRemoteEnabled !== enabled) {
        this.mobileRemoteEnabled = enabled;
        this.syncUiFromState(this.store.getState());
      }
    });
    this.vaultView = new VaultView(this.api, this.store);
    this.inspector = new InspectorDrawer(this.api, this.store, () => {
      void this.refreshWorkspaceFiles();
      void this.memoryRadarView?.refresh();
    });

    this.onboardingModal = new OnboardingWizardModal(this.api, this.store, {
      onReloadWorkspaces: () => this.loadWorkspaces(),
      onLaunchArena: () => {
        this.store.setActiveTab('fleet');
        this.sidebarContextTab = 'runs';
        this.renderSidebarContextTabs();
        this.fleetView.launchFromContext({
          title: '',
          objective: '',
          strategy: 'arena',
          autoCreate: false,
        });
      },
      onOpenModelGateway: () => this.store.setActiveTab('model-gateway'),
      onOpenVault: () => this.store.setActiveTab('vault'),
      onFinishToWorkspace: () => this.store.setActiveTab('fleet'),
      onReconnectDaemon: () => this.handleReconnect(),
    });
    this.newProjectModal = new NewProjectModal(this.api, this.store, async (newWorkspaceId) => {
      this.store.setActiveWorkspace(newWorkspaceId);
      await this.loadWorkspaces();
      this.store.setActiveTab('fleet');
    });
    this.workScanModal = new WorkScanModal(this.api, this.store, {
      onAdopted: async (firstWorkspaceId) => {
        await this.loadWorkspaces();
        if (firstWorkspaceId) {
          this.store.setActiveWorkspace(firstWorkspaceId);
        }
      },
      onOpenFleetRun: (workspaceId, runId) => {
        this.store.setActiveWorkspace(workspaceId);
        this.store.setActiveTab('fleet');
        void this.fleetView.focusRun(runId);
      },
    });

    this.commandPalette = new CommandPaletteModal({
      getWorkspaces: () => this.store.getState().workspaces,
      getActiveWorkspaceId: () => this.store.getState().activeWorkspaceId,
      getFiles: () => this.workspaceFiles,
      getSessions: () => this.chatView.getSessions(),
      getSkills: () => this.chatView.getPaletteSlashItems(),
      onSwitchWorkspace: (id) => this.store.setActiveWorkspace(id),
      onSelectTab: (tab) => this.store.setActiveTab(tab),
      onOpenExtension: (extId) => this.openExtension(extId),
      onOpenSettingsSection: (section) => this.openSettingsSection(section),
      onOpenFile: (relPath) => openFileInInspector(relPath),
      onAttachFile: (relPath) => {
        this.store.attachFile(relPath);
        this.store.setActiveTab('chat');
      },
      onOpenSession: (sessionId) => openSessionInChat(sessionId),
      onRunSlashCommand: (cmd) => {
        this.store.setActiveTab('chat');
        this.chatView.prefillSlashCommand(cmd);
      },
      onToggleVoice: () => {
        this.store.setActiveTab('chat');
        this.chatView.triggerVoiceToggle();
      },
      onNewNote: () => this.openQuickNewNoteInput(),
      onNewChat: () => {
        this.store.setActiveTab('chat');
        void this.chatView.startNewSession();
      },
      onNewProject: () => this.newProjectModal.open(),
      onMountFolder: () => void this.handleQuickMountFolder(),
      onCompileMemory: async () => {
        const wsId = this.store.getState().activeWorkspaceId;
        if (!wsId) return;
        try {
          await this.api.compileMemory(wsId);
          this.store.pushToast(
            'success',
            getLocale() === 'en-US' ? 'Memory rules compiled' : '长期记忆规则已编译同步',
            'Antigravity / CLAUDE.md / Cursor / AGENTS.md'
          );
          void this.memoryRadarView?.refresh();
        } catch (err) {
          this.store.pushToast(
            'error',
            getLocale() === 'en-US' ? 'Compile failed' : '编译失败',
            err instanceof Error ? err.message : String(err)
          );
        }
      },
      onRebuildIndex: async () => {
        const wsId = this.store.getState().activeWorkspaceId;
        if (!wsId) return;
        try {
          const res = await this.api.rebuildSearchIndex(wsId);
          this.store.pushToast(
            'success',
            getLocale() === 'en-US' ? 'Search index rebuilt' : '本地混合索引重建完成',
            getLocale() === 'en-US' ? `Indexed ${res.total} files` : `共索引 ${res.total} 篇文档`
          );
        } catch (err) {
          this.store.pushToast(
            'error',
            getLocale() === 'en-US' ? 'Rebuild failed' : '重建索引失败',
            err instanceof Error ? err.message : String(err)
          );
        }
      },
      onOpenOnboarding: () => this.onboardingModal.open(),
      onOpenMobileRemote: () => void this.mobileRemoteModal.open(),
      onCycleAppearance: () => this.store.cycleTheme(),
      onSelectPalette: (id) => this.store.setPalette(id),
      onReconnectDaemon: () => void this.handleReconnect(),
    });

    this.segBarEl = el('div', { className: 'titlebar-seg-bar' });
    this.statusChipEl = el('button', {
      className: 'status-chip',
      attrs: { type: 'button' },
      title: getLocale() === 'en-US' ? 'Reconnect local VeloSwarm Daemon' : '点击重连本地 VeloSwarm Daemon',
      on: { click: () => void this.handleReconnect() },
    });
    this.quickActionsEl = el('div', { className: 'titlebar-quick-actions' });

    const sidebarToggleBtn = el(
      'button',
      {
        className: 'icon-pill-btn',
        attrs: { type: 'button', title: '折叠 / 展开左侧边栏 (Cmd+B / Cmd+\\)' },
        on: { click: () => this.store.toggleSidebar() },
      },
      svgIcon('sidebar', 15)
    );

    const brandGroup = el(
      'div',
      { className: 'brand-group' },
      el('img', {
        className: 'titlebar-app-icon',
        attrs: { src: '/app-icon.png', alt: 'VeloSwarm' },
      }),
      el('span', { className: 'brand-name', text: 'VeloSwarm' })
    );

    const titlebar = el(
      'header',
      {
        className: 'macos-titlebar',
        on: {
          mousedown: (ev: MouseEvent) => {
            if (ev.button !== 0) return;
            const target = ev.target as HTMLElement | null;
            if (target && target.closest('button, input, select, a, .titlebar-seg-btn')) return;
            if (ev.detail >= 2) {
              ev.preventDefault();
              nativeToggleWindowZoom();
              return;
            }
            nativeStartWindowDrag();
          },
          dblclick: (ev: MouseEvent) => {
            const target = ev.target as HTMLElement | null;
            if (target && target.closest('button, input, select, a, .titlebar-seg-btn')) return;
            ev.preventDefault();
            nativeToggleWindowZoom();
          },
        },
      },
      el('div', { className: 'titlebar-left' }, sidebarToggleBtn, brandGroup),
      this.segBarEl,
      el('div', { className: 'titlebar-right' }, this.statusChipEl, this.quickActionsEl)
    );

    // Left macOS Vibrancy Sidebar (Strict 4-Zone IA: Scope -> Nav -> Context Panel -> System Footer)
    this.sidebarWorkspacesEl = el('div', { className: 'sb-ws-slot' });
    this.sidebarFleetEl = el('div', { className: 'sb-fleet-list' });
    this.sidebarFilesEl = el('div', { className: 'sb-file-list' });
    this.sidebarToolsEl = el('div', { className: 'sb-nav-block' });
    this.sidebarFooterEl = el('div', { className: 'sb-footer-bar' });
    this.sidebarContextTabsEl = el('div', { className: 'sb-ctx-tabs' });

    this.fileSearchInputEl = el('input', {
      className: 'sb-search-input',
      attrs: {
        type: 'text',
        placeholder: getLocale() === 'en-US' ? 'Filter workspace files...' : '过滤工作区文件...',
      },
      on: {
        input: (ev) => {
          this.fileFilterQuery = (ev.target as HTMLInputElement).value.trim().toLowerCase();
          this.renderSidebarFiles();
        },
      },
    });
    const fileSearchInput = this.fileSearchInputEl;

    this.fileCountBadgeEl = el('span', { className: 'sb-count-pill', text: '0' });
    this.fileModeToggleBtnEl = el(
      'button',
      {
        className: 'sb-mini-btn',
        attrs: { type: 'button', title: '切换目录树 / 扁平列表视图' },
        on: {
          click: () => {
            this.fileBrowserMode = this.fileBrowserMode === 'tree' ? 'flat' : 'tree';
            this.fileModeToggleBtnEl.classList.toggle('is-active', this.fileBrowserMode === 'flat');
            this.renderSidebarFiles();
          },
        },
      },
      svgIcon('layers', 12)
    );

    this.newNoteInputEl = el('input', {
      className: 'sb-search-input sb-new-note-input',
      attrs: { type: 'text', placeholder: '输入文件名（支持子目录如 周报/方案），Enter 创建...' },
      on: {
        keydown: (ev: KeyboardEvent) => {
          if (ev.key === 'Enter' && !ev.isComposing) {
            ev.preventDefault();
            void this.handleCreateQuickNote(this.newNoteInputEl.value);
          } else if (ev.key === 'Escape') {
            ev.preventDefault();
            this.newNoteRowEl.classList.add('hidden');
            this.newNoteInputEl.value = '';
          }
        },
      },
    });
    this.newNoteRowEl = el(
      'div',
      { className: 'sb-new-note-row hidden' },
      this.newNoteInputEl,
      el(
        'button',
        {
          className: 'sb-mini-btn',
          attrs: { type: 'button', title: '确认创建' },
          on: { click: () => void this.handleCreateQuickNote(this.newNoteInputEl.value) },
        },
        svgIcon('check', 12)
      )
    );

    this.sidebarFilesPaneEl = el(
      'div',
      { className: 'sb-ctx-pane' },
      el(
        'div',
        { className: 'sb-ctx-toolbar' },
        fileSearchInput,
        el(
          'button',
          {
            className: 'sb-mini-btn',
            attrs: { type: 'button', title: '在当前工作区新建 Markdown 文件' },
            on: { click: () => this.openQuickNewNoteInput() },
          },
          svgIcon('plus', 12)
        ),
        this.fileModeToggleBtnEl,
        el(
          'button',
          {
            className: 'sb-mini-btn',
            attrs: { type: 'button', title: '刷新文件树' },
            on: { click: () => void this.refreshWorkspaceFiles() },
          },
          svgIcon('refresh', 12)
        )
      ),
      this.newNoteRowEl,
      this.sidebarFilesEl
    );

    this.sidebarFleetToolbarLabelEl = el('span', {
      className: 'muted-xs',
      text: getLocale() === 'en-US' ? 'Swarm Runs' : '当前工作区任务',
    });
    this.sidebarFleetNewBtnLabelEl = el('span', {
      text: getLocale() === 'en-US' ? 'New' : '新建',
    });

    this.sidebarFleetPaneEl = el(
      'div',
      { className: 'sb-ctx-pane hidden' },
      el(
        'div',
        { className: 'sb-ctx-toolbar' },
        this.sidebarFleetToolbarLabelEl,
        el(
          'button',
          {
            className: 'sb-mini-btn',
            attrs: { type: 'button', title: t('app.newTask') },
            on: {
              click: () => {
                this.store.setActiveTab('fleet');
                this.fleetView.openNewRunLauncher();
              },
            },
          },
          svgIcon('plus', 11),
          this.sidebarFleetNewBtnLabelEl
        )
      ),
      this.sidebarFleetEl
    );

    this.sidebarEl = el(
      'aside',
      { className: 'macos-sidebar' },
      // Zone 1: Fixed 1-Row Workspace Scope Anchor + Quick Collapse Button
      el('div', { className: 'sb-top-scope' }, this.sidebarWorkspacesEl),
      // Zone 2: Fixed Unified Primary Navigation
      this.sidebarToolsEl,
      // Zone 3: Flexible Context-Aware Panel (Workspace Files | Fleet Runs)
      el(
        'div',
        { className: 'sb-context-zone' },
        this.sidebarContextTabsEl,
        this.sidebarFilesPaneEl,
        this.sidebarFleetPaneEl
      ),
      // Zone 4: Fixed 1-Row System Footer
      this.sidebarFooterEl
    );
    this.renderSidebarContextTabs();

    this.offlineBannerEl = el('div', { className: 'offline-banner hidden' });
    this.viewHostEl = el('main', { className: 'view-host' });
    this.toastStackEl = el('div', { className: 'toast-stack', attrs: { 'aria-live': 'polite' } });

    const bodyShell = el(
      'div',
      { className: 'desktop-body' },
      this.sidebarEl,
      el('div', { className: 'desktop-main-col' }, this.offlineBannerEl, this.viewHostEl),
      this.inspector.root
    );

    replaceContent(this.root, titlebar, bodyShell, this.toastStackEl);

    this.store.subscribe((state) => this.syncUiFromState(state));
    onLocaleChange(() => {
      const isEn = getLocale() === 'en-US';
      this.fileSearchInputEl.placeholder = isEn ? 'Filter workspace files...' : '过滤工作区文件...';
      this.sidebarFleetToolbarLabelEl.textContent = isEn ? 'Swarm Runs' : '当前工作区任务';
      this.sidebarFleetNewBtnLabelEl.textContent = isEn ? 'New' : '新建';
      this.statusChipEl.title = isEn ? 'Reconnect local VeloSwarm Daemon' : '点击重连本地 VeloSwarm Daemon';
      this.lastSidebarFleetSig = '';
      this.lastSidebarFleetNavSig = '';
      this.renderSidebarFleet(this.cachedFleetRuns);
      this.renderSidebarFleetNavSub();
      this.renderSidebarFiles();
      this.syncUiFromState(this.store.getState());
      const activeTab = this.store.getState().activeTab;
      if (activeTab === 'fleet') void this.fleetView.refresh();
      else if (activeTab === 'model-gateway') void this.gatewayPoolView.refresh();
      else if (activeTab === 'vault') void this.vaultView.refresh();
      else if (activeTab === 'history') void this.historyView.refresh();
    });
    this.socket.onStatusChange((connected) => this.store.setWsConnected(connected));
    this.socket.onEvent((ev) => this.handleWsEvent(ev));

    // macOS Native Menu Bar Keyboard Shortcuts
    window.addEventListener('synapse:menu', ((ev: CustomEvent<{ action?: string }>) => {
      const action = ev.detail?.action;
      if (action === 'new-chat') {
        this.store.setActiveTab('chat');
        void this.chatView.startNewSession();
      } else if (action === 'new-project') {
        this.wsSwitcherOpen = false;
        this.newProjectModal.open();
      } else if (action === 'mount-workspace') {
        void this.handleQuickMountFolder();
      } else if (action === 'open-settings') {
        this.store.setActiveTab('settings');
      } else if (action === 'toggle-sidebar') {
        this.store.toggleSidebar();
      } else if (action === 'toggle-appearance') {
        this.store.cycleTheme();
      } else if (action === 'open-command-palette') {
        this.commandPalette.toggle();
      } else if (action === 'open-slash') {
        this.store.setActiveTab('chat');
        this.chatView.focusSlashMenu();
      } else if (action === 'toggle-voice') {
        this.store.setActiveTab('chat');
        this.chatView.triggerVoiceToggle();
      } else if (action === 'open-workspace-switcher') {
        this.store.toggleSidebar(true);
        this.wsSwitcherOpen = !this.wsSwitcherOpen;
        this.wsSwitcherFilter = '';
        this.syncUiFromState(this.store.getState());
      } else if (action === 'daemon-reconnected') {
        void this.handleReconnect();
      }
    }) as EventListener);

    // Global Cmd+B shortcut to smoothly collapse/expand left sidebar
    window.addEventListener('keydown', (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === 'b') {
        const tag = (ev.target as HTMLElement | null)?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA') return;
        ev.preventDefault();
        this.store.toggleSidebar();
      }
    });

    window.addEventListener('synapse:pick-workspace', () => {
      void this.handleQuickMountFolder();
    });

    window.addEventListener('synapse:new-project', () => {
      this.wsSwitcherOpen = false;
      this.newProjectModal.open();
    });

    document.addEventListener('mousedown', (ev) => {
      if (!this.wsSwitcherOpen) return;
      const target = ev.target as Node | null;
      const inTrigger = Boolean(target && this.sidebarWorkspacesEl.contains(target));
      const inPortal = Boolean(target && this.wsPopoverPortalEl?.contains(target));
      if (!inTrigger && !inPortal) {
        this.wsSwitcherOpen = false;
        this.wsSwitcherFilter = '';
        this.syncUiFromState(this.store.getState());
      }
    });

    window.addEventListener('resize', () => {
      if (this.wsSwitcherOpen) {
        this.wsSwitcherOpen = false;
        this.removeWsPopoverPortal();
        this.syncUiFromState(this.store.getState());
      }
    });

    window.addEventListener('synapse:open-inspector', ((ev: CustomEvent<{ path?: string; provenance?: InspectorFileProvenance }>) => {
      const relPath = ev.detail?.path;
      const wsId = this.store.getState().activeWorkspaceId;
      if (wsId && relPath) {
        this.store.setInspectorFilePath(relPath);
        void this.inspector.openFile(wsId, relPath, false, ev.detail?.provenance ?? null);
      }
    }) as EventListener);

    window.addEventListener('synapse:open-fleet-run', ((ev: CustomEvent<{ runId?: string }>) => {
      const runId = (ev.detail?.runId || '').trim();
      if (!runId) return;
      this.store.setActiveTab('fleet');
      void this.fleetView.focusRun(runId);
    }) as EventListener);

    window.addEventListener('synapse:open-wikilink', ((ev: CustomEvent<{ target?: string }>) => {
      const rawTarget = (ev.detail?.target || '').trim();
      if (!rawTarget) return;
      this.openWikilinkTarget(rawTarget);
    }) as EventListener);

    window.addEventListener('keydown', (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
        ev.preventDefault();
        this.commandPalette.toggle();
      } else if ((ev.metaKey || ev.ctrlKey) && ev.key === '/') {
        ev.preventDefault();
        this.store.setActiveTab('chat');
        this.chatView.focusSlashMenu();
      } else if ((ev.metaKey || ev.ctrlKey) && ev.shiftKey && ev.key.toLowerCase() === 'v') {
        ev.preventDefault();
        this.store.setActiveTab('chat');
        this.chatView.triggerVoiceToggle();
      } else if ((ev.metaKey || ev.ctrlKey) && ev.shiftKey && ev.key.toLowerCase() === 'w') {
        ev.preventDefault();
        this.store.toggleSidebar(true);
        this.wsSwitcherOpen = !this.wsSwitcherOpen;
        this.wsSwitcherFilter = '';
        this.syncUiFromState(this.store.getState());
      } else if (ev.key === 'Escape' && this.wsSwitcherOpen) {
        ev.preventDefault();
        this.wsSwitcherOpen = false;
        this.wsSwitcherFilter = '';
        this.syncUiFromState(this.store.getState());
      } else if ((ev.metaKey || ev.ctrlKey) && ev.shiftKey && ev.key.toLowerCase() === 'n') {
        ev.preventDefault();
        this.wsSwitcherOpen = false;
        this.newProjectModal.open();
      } else if ((ev.metaKey || ev.ctrlKey) && ev.shiftKey && ev.key.toLowerCase() === 'p') {
        ev.preventDefault();
        void this.handlePrivacyVaultTrigger();
      }
    });

    // Native macOS Finder Drag-and-Drop (folders -> mount workspace, images -> chat, .md -> open & attach)
    window.addEventListener('synapse:native-drop', ((ev: CustomEvent<Array<{
      path: string;
      name: string;
      isDirectory: boolean;
      ext: string;
      mimeType?: string;
      dataBase64?: string;
    }>>) => {
      const items = Array.isArray(ev.detail) ? ev.detail : [];
      void this.handleNativeDrop(items);
    }) as EventListener);

    if (window.matchMedia) {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      mq.addEventListener('change', () => {
        const st = this.store.getState();
        if (st.theme === 'system') {
          applyPaletteAndTheme(st.palette, 'system');
        }
      });
    }

    this.mountActiveView(this.store.getState().activeTab);
    this.syncUiFromState(this.store.getState());
  }

  private openSettingsSection(section: SettingsSectionId): void {
    this.settingsView.openSection(section);
    this.store.setActiveTab('settings');
  }

  private openExtension(id: ExtensionId): void {
    this.store.setExtensionEnabled(id, true);
    if (id === 'motion-lab') {
      this.store.setActiveTab('fleet');
      window.dispatchEvent(new CustomEvent('veloswarm:open-motion-lab'));
      return;
    }
    this.store.setActiveTab(id);
  }

  private async ensureLazyView(tab: NavTabId): Promise<HTMLElement> {
    const activeWsId = this.store.getState().activeWorkspaceId;
    const loadOnce = (key: string, factory: () => Promise<HTMLElement>): Promise<HTMLElement> => {
      const existing = this.lazyLoaders.get(key);
      if (existing) return existing;
      const promise = factory().catch((err) => {
        this.lazyLoaders.delete(key);
        throw err;
      });
      this.lazyLoaders.set(key, promise);
      return promise;
    };

    switch (tab) {
      case 'today':
        return loadOnce('today', async () => {
          const { TodayView: Ctor } = await import('./views/today-view');
          this.todayView = new Ctor(this.api, this.store, {
            onOpenChatWithPrompt: (workspaceId, prompt) => {
              if (workspaceId && workspaceId !== this.store.getState().activeWorkspaceId) {
                this.store.setActiveWorkspace(workspaceId);
              }
              this.store.setActiveTab('chat');
              this.chatView.prefillPrompt(prompt);
            },
            onLaunchFleetTask: (opts) => {
              if (opts.workspaceId && opts.workspaceId !== this.store.getState().activeWorkspaceId) {
                this.store.setActiveWorkspace(opts.workspaceId);
              }
              this.store.setActiveTab('fleet');
              this.fleetView.launchFromContext({
                title: opts.title,
                objective: opts.objective,
                strategy: opts.botIds && opts.botIds.length > 0 ? 'bots' : 'role-squad',
                botIds: opts.botIds,
                autoCreate: false,
              });
            },
            onSwitchWorkspace: (workspaceId, targetTab) => {
              if (workspaceId && workspaceId !== this.store.getState().activeWorkspaceId) {
                this.store.setActiveWorkspace(workspaceId);
              }
              if (targetTab) {
                this.store.setActiveTab(targetTab);
              }
            },
            onOpenFileInInspector: (workspaceId, relPath) => {
              if (workspaceId && workspaceId !== this.store.getState().activeWorkspaceId) {
                this.store.setActiveWorkspace(workspaceId);
              }
              this.store.setInspectorFilePath(relPath);
              void this.inspector.openFile(workspaceId, relPath);
            },
            onOpenFleetRun: (workspaceId, runId) => {
              if (workspaceId && workspaceId !== this.store.getState().activeWorkspaceId) {
                this.store.setActiveWorkspace(workspaceId);
              }
              this.store.setActiveTab('fleet');
              void this.fleetView.focusRun(runId);
            },
          });
          if (activeWsId) void this.todayView.setWorkspace(activeWsId);
          return this.todayView.root;
        });

      case 'proposals':
        return loadOnce('proposals', async () => {
          const { ProposalsView: Ctor } = await import('./views/proposals-view');
          this.proposalsView = new Ctor(this.api, this.store);
          if (activeWsId) void this.proposalsView.setWorkspace(activeWsId);
          return this.proposalsView.root;
        });

      case 'skills':
        return loadOnce('skills', async () => {
          const { SkillsView: Ctor } = await import('./views/skills-view');
          this.skillsView = new Ctor(
            this.api,
            this.store,
            (cmd) => {
              this.store.setActiveTab('chat');
              this.chatView.prefillSlashCommand(cmd);
            },
            (skills) => {
              this.chatView.setSkillsFromNative(skills);
            }
          );
          if (activeWsId) void this.skillsView.setWorkspace(activeWsId);
          return this.skillsView.root;
        });

      case 'gateways':
        return loadOnce('gateways', async () => {
          const { GatewaysView: Ctor } = await import('./views/gateways-view');
          this.gatewaysView = new Ctor(
            this.api,
            this.store,
            (botIds, title, objectiveHint) => {
              this.store.setActiveTab('fleet');
              this.fleetView.launchFromContext({
                title,
                objective:
                  objectiveHint ||
                  (getLocale() === 'en-US'
                    ? 'Collaborate using your specialist roles and workspace context to accomplish:'
                    : '请各位专职助手结合自身职责与工作区上下文协同完成以下目标：'),
                strategy: 'bots',
                botIds,
                autoCreate: false,
              });
            },
            () => this.fleetView.getDiscoveredAgents(),
            () => {
              void this.fleetView.reloadBots();
            }
          );
          if (activeWsId) void this.gatewaysView.setWorkspace(activeWsId);
          return this.gatewaysView.root;
        });

      case 'memory':
        return loadOnce('memory', async () => {
          const { MemoryRadarView: Ctor } = await import('./views/memory-radar-view');
          this.memoryRadarView = new Ctor(
            this.api,
            this.store,
            this.openFileInInspector,
            (title, objective) => {
              this.store.setActiveTab('fleet');
              this.fleetView.launchFromContext({
                title,
                objective,
                strategy: 'coordinator',
                autoCreate: false,
              });
            }
          );
          if (activeWsId) void this.memoryRadarView.setWorkspace(activeWsId);
          return this.memoryRadarView.root;
        });

      case 'hub':
        return loadOnce('hub', async () => {
          const { KnowledgeHubView: Ctor } = await import('./views/hub-view');
          this.hubView = new Ctor(this.api, this.store, this.openFileInInspector);
          if (activeWsId) void this.hubView.setWorkspace(activeWsId);
          return this.hubView.root;
        });

      case 'workflows':
        return loadOnce('workflows', async () => {
          const { WorkflowsView: Ctor } = await import('./views/workflows-view');
          this.workflowsView = new Ctor(
            this.api,
            this.store,
            (fleetRunId) => {
              this.store.setActiveTab('fleet');
              void this.fleetView.focusRun(fleetRunId);
            },
            () => this.fleetView.getDiscoveredAgents()
          );
          if (activeWsId) void this.workflowsView.setWorkspace(activeWsId);
          return this.workflowsView.root;
        });

      case 'workspaces':
        return loadOnce('workspaces', async () => {
          const { WorkspacesView: Ctor } = await import('./views/workspaces-view');
          this.workspacesView = new Ctor(this.api, this.store, () => this.loadWorkspaces());
          void this.workspacesView.refresh();
          return this.workspacesView.root;
        });

      default:
        return this.fleetView.root;
    }
  }

  async init(): Promise<void> {
    try {
      const boot = await this.api.getBootstrap();
      this.store.setBootstrap(boot);
      if (boot.daemonConnected) {
        await this.loadWorkspaces();
        this.socket.connectWithBootstrap(boot);
        void this.mobileRemoteModal.syncBadgeStatus();
        if (this.store.getState().workspaces.length === 0 && !hasCompletedOnboarding()) {
          this.onboardingModal.open();
        }
      }
    } catch (err) {
      this.store.pushToast(
        'error',
        getLocale() === 'en-US' ? 'Initialization failed' : '初始化失败',
        err instanceof Error
          ? err.message
          : getLocale() === 'en-US'
          ? 'Unable to connect to local daemon'
          : '无法连接本地 Daemon'
      );
    }
  }

  private async handleNativeDrop(
    items: Array<{
      path: string;
      name: string;
      isDirectory: boolean;
      ext: string;
      mimeType?: string;
      dataBase64?: string;
    }>
  ): Promise<void> {
    const activeWs = this.store.getActiveWorkspace();
    for (const item of items) {
      if (item.isDirectory) {
        try {
          const res = await this.api.registerWorkspace({ basePath: item.path, name: item.name });
          this.store.pushToast('success', '已通过拖放挂载工作区', res.workspace.name);
          await this.loadWorkspaces();
          this.store.setActiveWorkspace(res.workspace.id);
        } catch (err) {
          this.store.pushToast('error', '挂载目录失败', err instanceof Error ? err.message : String(err));
        }
        continue;
      }
      if (item.dataBase64 && item.mimeType) {
        this.store.setActiveTab('chat');
        await this.chatView.attachDroppedNativeImage({
          name: item.name,
          mimeType: item.mimeType,
          dataBase64: item.dataBase64,
        });
        continue;
      }
      if (item.ext === 'md' && activeWs && item.path.startsWith(`${activeWs.basePath}/`)) {
        const rel = item.path.slice(activeWs.basePath.length + 1);
        this.store.attachFile(rel);
        this.store.setInspectorFilePath(rel);
        void this.inspector.openFile(activeWs.id, rel);
        this.store.pushToast('info', '已打开并附加笔记', rel);
      }
    }
  }

  private openQuickNewNoteInput(): void {
    this.store.toggleSidebar(true);
    this.newNoteRowEl.classList.remove('hidden');
    window.setTimeout(() => {
      this.newNoteInputEl.focus();
      this.newNoteInputEl.select();
    }, 10);
  }

  private async handleCreateQuickNote(rawName: string): Promise<void> {
    const wsId = this.store.getState().activeWorkspaceId;
    if (!wsId) {
      this.store.pushToast('warn', '未选择工作区', '请先挂载一个本地工作区。');
      return;
    }
    const cleaned = rawName
      .trim()
      .replace(/^\/+/, '')
      .replace(/\.\.+/g, '');
    if (!cleaned) return;
    const relPath = cleaned.endsWith('.md') ? cleaned : `${cleaned}.md`;
    const title = (relPath.split('/').pop() || relPath).replace(/\.md$/i, '');
    try {
      const initialContent = `# ${title}\n\n`;
      await this.api.writeNoteFile(wsId, relPath, initialContent, `Quick Create Note: ${relPath}`);
      this.newNoteInputEl.value = '';
      this.newNoteRowEl.classList.add('hidden');
      await this.refreshWorkspaceFiles();
      this.store.setInspectorFilePath(relPath);
      await this.inspector.openFile(wsId, relPath, true);
      this.store.pushToast('success', '已创建笔记并进入编辑模式', relPath);
    } catch (err) {
      this.store.pushToast('error', '新建笔记失败', err instanceof Error ? err.message : String(err));
    }
  }

  private openWikilinkTarget(rawTarget: string): void {
    const wsId = this.store.getState().activeWorkspaceId;
    if (!wsId) return;
    const clean = rawTarget.split('#')[0].trim();
    if (!clean) return;
    const lower = clean.toLowerCase();
    const withMd = lower.endsWith('.md') ? lower : `${lower}.md`;

    const match =
      this.workspaceFiles.find((f) => f.path.toLowerCase() === lower || f.path.toLowerCase() === withMd) ||
      this.workspaceFiles.find(
        (f) =>
          (f.basename || '').toLowerCase() === lower ||
          f.path.toLowerCase().endsWith(`/${withMd}`)
      ) ||
      this.workspaceFiles.find(
        (f) =>
          (f.basename || '').toLowerCase().includes(lower) ||
          f.path.toLowerCase().includes(lower)
      );

    if (match) {
      this.store.setInspectorFilePath(match.path);
      void this.inspector.openFile(wsId, match.path);
      return;
    }
    this.openQuickNewNoteInput();
    this.newNoteInputEl.value = clean;
    this.store.pushToast(
      'info',
      `工作区暂无笔记「${clean}」`,
      '已在左侧预填名称，按 Enter 即可直接新建该双链笔记'
    );
  }

  private removeWsPopoverPortal(): void {
    if (this.wsPopoverPortalEl) {
      this.wsPopoverPortalEl.remove();
      this.wsPopoverPortalEl = null;
    }
  }

  private async handleQuickMountFolder(): Promise<void> {
    this.wsSwitcherOpen = false;
    this.removeWsPopoverPortal();
    if (isNativeMacApp()) {
      const folder = await nativePickFolder();
      if (!folder) return;
      try {
        const res = await this.api.registerWorkspace({
          basePath: folder,
          name: folder.split('/').pop() || folder,
        });
        this.store.setActiveWorkspace(res.workspace.id);
        await this.loadWorkspaces();
        this.store.setActiveTab('chat');
        this.store.pushToast('success', `已切换至工作区：${res.workspace.name}`, res.workspace.basePath);
      } catch (err) {
        this.store.pushToast('error', '挂载失败', err instanceof Error ? err.message : String(err));
      }
    } else {
      this.store.setActiveTab('workspaces');
    }
  }

  private async handleRemoveWorkspace(wsId: string, name: string): Promise<void> {
    try {
      await this.api.unregisterWorkspace(wsId);
      await this.loadWorkspaces();
      this.store.pushToast('info', '已从列表移除工作区', `${name}（本地文件不受影响）`);
    } catch (err) {
      this.store.pushToast('error', '移除失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async handleReconnect(): Promise<void> {
    try {
      const boot = await this.api.reconnectDaemon();
      this.store.setBootstrap(boot);
      if (boot.daemonConnected) {
        this.store.pushToast('success', 'Daemon 已连接', `v${boot.daemonVersion || '6.0'}`);
        await this.loadWorkspaces();
        this.socket.connectWithBootstrap(boot);
      } else {
        this.store.pushToast('warn', 'Daemon 仍离线', boot.error || '请稍候重试');
      }
    } catch (err) {
      this.store.pushToast('error', '重连失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async loadWorkspaces(): Promise<void> {
    try {
      const res = await this.api.listWorkspaces();
      if (res.privacyVault) {
        this.store.setPrivacyVault(res.privacyVault);
      }
      this.store.setWorkspaces(res.workspaces || []);
      const activeId = this.store.getState().activeWorkspaceId;
      if (activeId) {
        this.socket.setWorkspace(activeId);
        await this.propagateWorkspaceToViews(activeId);
      }
    } catch (err) {
      this.store.pushToast('warn', '加载工作区失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async handlePrivacyVaultTrigger(): Promise<void> {
    const pv = this.store.getState().privacyVault;
    if (pv.configured && !pv.locked) {
      try {
        const next = await this.api.lockPrivacyVault();
        this.store.setPrivacyVault(next);
        this.wsSwitcherOpen = false;
        this.removeWsPopoverPortal();
        await this.loadWorkspaces();
        this.store.pushToast(
          'success',
          '已进入演示隐藏模式',
          next.privateCount > 0
            ? `${next.privateCount} 个私密工作区已彻底隐身（Shift+Cmd+P 可输密解锁）`
            : '隐私保险箱已上锁，当前为纯净公开演示视图'
        );
      } catch (err) {
        this.store.pushToast('error', '隐私锁定失败', err instanceof Error ? err.message : String(err));
      }
      return;
    }
    this.openPrivacyVaultModal();
  }

  private openPrivacyVaultModal(): void {
    const existing = document.getElementById('synapse-privacy-vault-modal');
    if (existing) existing.remove();

    const pv = this.store.getState().privacyVault;
    const isSetup = !pv.configured;

    const passInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'password',
        placeholder: isSetup ? '设置至少 4 位隐私保险箱密码...' : '输入隐私保险箱密码以解锁...',
        autocomplete: 'off',
      },
    });
    const confirmInput = isSetup
      ? el('input', {
          className: 'text-input',
          attrs: {
            type: 'password',
            placeholder: '再次确认密码...',
            autocomplete: 'off',
          },
        })
      : null;
    const errEl = el('div', { className: 'privacy-modal-error hidden' });
    const submitBtn = el('button', {
      className: 'btn btn-primary btn-sm',
      text: isSetup ? '保存密码并开启保险箱' : '解锁私密工作区',
      attrs: { type: 'submit' },
    });

    const closeModal = () => {
      overlay.remove();
    };

    const form = el(
      'form',
      {
        className: 'privacy-modal-card',
        on: {
          submit: async (ev) => {
            ev.preventDefault();
            errEl.classList.add('hidden');
            const pwd = passInput.value;
            if (pwd.length < 4) {
              errEl.textContent = '密码长度至少需要 4 位。';
              errEl.classList.remove('hidden');
              return;
            }
            if (isSetup && confirmInput && confirmInput.value !== pwd) {
              errEl.textContent = '两次输入的密码不一致。';
              errEl.classList.remove('hidden');
              return;
            }
            submitBtn.disabled = true;
            try {
              if (isSetup) {
                const st = await this.api.setupPrivacyVault({ password: pwd });
                this.store.setPrivacyVault(st);
                await this.loadWorkspaces();
                this.store.pushToast(
                  'success',
                  '隐私保险箱已启用',
                  '现在可在「工作区注册中心」将任意目录设为私密，顶栏一键锁定隐身（Shift+Cmd+P）'
                );
              } else {
                const res = await this.api.unlockPrivacyVault({ password: pwd });
                this.store.setPrivacyVault(res.privacyVault);
                this.store.setWorkspaces(res.workspaces || []);
                const activeId = this.store.getState().activeWorkspaceId;
                if (activeId) await this.propagateWorkspaceToViews(activeId);
                this.store.pushToast(
                  'success',
                  '隐私保险箱已解锁',
                  `已恢复显示全部 ${res.privacyVault.privateCount} 个私密工作区（演示前按 Shift+Cmd+P 一键隐藏）`
                );
              }
              closeModal();
            } catch (err) {
              errEl.textContent = err instanceof Error ? err.message : '密码校验失败';
              errEl.classList.remove('hidden');
            } finally {
              submitBtn.disabled = false;
            }
          },
        },
      },
      el(
        'div',
        { className: 'privacy-modal-head' },
        el(
          'div',
          { className: 'inline-row' },
          svgIcon('lock', 16),
          el('strong', { text: isSetup ? '启用隐私保险箱与演示隐藏模式' : '解锁隐私保险箱' })
        ),
        el('button', {
          className: 'btn btn-ghost btn-icon-xs',
          attrs: { type: 'button' },
          on: { click: closeModal },
        }, svgIcon('close', 14))
      ),
      el('p', {
        className: 'muted-xs',
        text: isSetup
          ? '密码仅以加盐 SHA-256 哈希保存在本机，永不明文存储。启用后可将敏感工作区一键设为私密，演示时点击顶栏隐私锁瞬间全部隐藏。'
          : `当前已隐藏 ${pv.privateCount} 个私密工作区。输入解锁密码后即可查看与协同管理。`,
      }),
      passInput,
      confirmInput,
      errEl,
      el(
        'div',
        { className: 'privacy-modal-actions' },
        el('button', {
          className: 'btn btn-ghost btn-sm',
          text: '管理工作区隐私',
          attrs: { type: 'button' },
          on: {
            click: () => {
              closeModal();
              this.store.setActiveTab('workspaces');
            },
          },
        }),
        el(
          'div',
          { className: 'inline-row' },
          el('button', {
            className: 'btn btn-ghost btn-sm',
            text: '取消',
            attrs: { type: 'button' },
            on: { click: closeModal },
          }),
          submitBtn
        )
      )
    );

    const overlay = el(
      'div',
      {
        id: 'synapse-privacy-vault-modal',
        className: 'privacy-modal-backdrop',
        on: {
          mousedown: (ev) => {
            if (ev.target === overlay) closeModal();
          },
        },
      },
      form
    );
    document.body.appendChild(overlay);
    window.setTimeout(() => passInput.focus(), 40);
  }

  private async refreshWorkspaceFiles(): Promise<void> {
    const wsId = this.store.getState().activeWorkspaceId;
    if (!wsId) {
      this.workspaceFiles = [];
      this.renderSidebarFiles();
      return;
    }
    try {
      const res = await this.api.listFiles(wsId);
      this.workspaceFiles = res.files || [];
      this.chatView.setAvailableFiles(this.workspaceFiles);
      this.store.setPinnedCount(this.workspaceFiles.filter((f) => f.pinned).length);
    } catch {
      this.workspaceFiles = [];
      this.chatView.setAvailableFiles([]);
    }
    this.renderSidebarFiles();
  }

  private async propagateWorkspaceToViews(workspaceId: string): Promise<void> {
    this.lastRenderedWorkspaceId = workspaceId;
    this.socket.setWorkspace(workspaceId);
    this.inspector.close();
    const tasks: Array<Promise<unknown>> = [
      this.refreshWorkspaceFiles(),
      this.chatView.setWorkspace(workspaceId),
      this.fleetView.setWorkspace(workspaceId),
      this.historyView.setWorkspace(workspaceId),
      this.settingsView.setWorkspace(workspaceId),
    ];
    if (this.todayView) tasks.push(this.todayView.setWorkspace(workspaceId));
    if (this.skillsView) tasks.push(this.skillsView.setWorkspace(workspaceId));
    if (this.memoryRadarView) tasks.push(this.memoryRadarView.setWorkspace(workspaceId));
    if (this.hubView) tasks.push(this.hubView.setWorkspace(workspaceId));
    if (this.gatewaysView) tasks.push(this.gatewaysView.setWorkspace(workspaceId));
    if (this.workflowsView) tasks.push(this.workflowsView.setWorkspace(workspaceId));
    if (this.proposalsView) tasks.push(this.proposalsView.setWorkspace(workspaceId));
    await Promise.all(tasks);
    if (this.workspacesView) {
      await this.workspacesView.refresh();
    }
  }

  private handleWsEvent(ev: DaemonWsEvent): void {
    if (ev.type === 'notice' && ev.notice) {
      this.store.pushToast(
        ev.notice.level || 'info',
        ev.notice.title || (getLocale() === 'en-US' ? 'Notice' : '通知'),
        ev.notice.message || '',
        ev.notice.durationMs || 4500
      );
      return;
    }
    this.chatView.handleWsEvent(ev);
    this.fleetView.handleWsEvent(ev);
    this.gatewaysView?.handleWsEvent(ev);
    this.proposalsView?.handleWsEvent(ev);
    this.vaultView.handleWsEvent(ev);
  }

  private lastSidebarFleetSig = '';

  private renderSidebarContextTabs(): void {
    const isEn = getLocale() === 'en-US';
    const fileCount = this.workspaceFiles.length;
    const runCount = this.cachedFleetRuns.length;
    replaceContent(
      this.sidebarContextTabsEl,
      el(
        'button',
        {
          className: `sb-ctx-tab${this.sidebarContextTab === 'files' ? ' is-active' : ''}`,
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.sidebarContextTab = 'files';
              this.renderSidebarContextTabs();
            },
          },
        },
        el('span', { text: isEn ? 'Files' : '工作区文件' }),
        fileCount > 0 ? el('span', { className: 'sb-count-pill', text: String(fileCount) }) : null
      ),
      el(
        'button',
        {
          className: `sb-ctx-tab${this.sidebarContextTab === 'runs' ? ' is-active' : ''}`,
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.sidebarContextTab = 'runs';
              this.renderSidebarContextTabs();
            },
          },
        },
        el('span', { text: isEn ? 'Runs' : '任务列表' }),
        runCount > 0 ? el('span', { className: 'sb-count-pill', text: String(runCount) }) : null
      )
    );
    this.sidebarFilesPaneEl.classList.toggle('hidden', this.sidebarContextTab !== 'files');
    this.sidebarFleetPaneEl.classList.toggle('hidden', this.sidebarContextTab !== 'runs');
  }

  private renderTopbarCenter(state: AppStateSnapshot): void {
    if (!this.segBarEl) return;
    this.segBarEl.classList.remove('is-plain-title');
    const isCoreActive = PRIMARY_CORE_TABS.some((tab) => tab.id === state.activeTab);
    const coreButtons = PRIMARY_CORE_TABS.map((tab) => {
      const active = state.activeTab === tab.id;
      let badge: HTMLElement | null = null;
      if (tab.id === 'fleet') {
        if (state.fleetAttentionCount > 0) {
          badge = el('span', {
            className: 'seg-count seg-count-warn',
            text: String(state.fleetAttentionCount),
          });
        } else if (state.fleetActiveCount > 0) {
          badge = el('span', {
            className: 'seg-count',
            text: String(state.fleetActiveCount),
          });
        }
      } else if (tab.id === 'vault' && state.vaultPendingApprovalCount > 0) {
        badge = el('span', {
          className: 'seg-count seg-count-warn',
          text: String(state.vaultPendingApprovalCount),
        });
      }
      return el(
        'button',
        {
          className: `titlebar-seg-btn${active ? ' is-active' : ''}`,
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.store.setActiveTab(tab.id);
              if (tab.id === 'fleet') {
                this.sidebarContextTab = 'runs';
                this.renderSidebarContextTabs();
              } else if (tab.id === 'chat') {
                this.sidebarContextTab = 'files';
                this.renderSidebarContextTabs();
              }
            },
          },
        },
        svgIcon(tab.icon, 13),
        el('span', { text: t(tab.labelKey) }),
        badge
      );
    });

    const activeSecondaryPill = !isCoreActive
      ? el(
          'span',
          { className: 'titlebar-seg-btn is-active is-secondary-crumb' },
          el('span', { text: t(TAB_LABEL_KEYS[state.activeTab]) })
        )
      : null;

    replaceContent(this.segBarEl, ...coreButtons, activeSecondaryPill);
  }

  private getCompactWorkerStatusMeta(w: FleetWorker): { label: string; cls: string } {
    const mood = resolveAgentMood(w);
    if (w.status === 'needs_you' || mood === 'needs_you') return { label: '待确认', cls: 'is-warn' };
    if (w.status === 'aborted') return { label: '已中断', cls: 'is-warn' };
    if (w.status === 'failed' || mood === 'failed') return { label: '失败', cls: 'is-fail' };
    if (w.status === 'working' || mood === 'working') return { label: '执行中', cls: 'is-busy' };
    if (mood === 'thinking') return { label: '思考中', cls: 'is-busy' };
    if (w.status === 'queued') return { label: '排队', cls: 'is-busy' };
    if (w.status === 'done' || mood === 'done') return { label: '已完成', cls: 'is-done' };
    if (w.status === 'blocked' || mood === 'blocked') return { label: '阻塞', cls: 'is-warn' };
    return { label: '待命', cls: 'is-idle' };
  }

  private buildSidebarWorkerRow(run: FleetRun, w: FleetWorker, focusedWorkerId: string): HTMLElement {
    const meta = this.getCompactWorkerStatusMeta(w);
    const mood = resolveAgentMood(w);
    const isFocused = w.id === focusedWorkerId && run.id === this.fleetView.getActiveRunId();
    const openThisWorker = () => {
      this.store.setActiveTab('fleet');
      this.fleetView.focusWorker(run.id, w.id);
      this.lastSidebarFleetSig = '';
      this.lastSidebarFleetNavSig = '';
      this.renderSidebarFleet(this.cachedFleetRuns);
      this.renderSidebarFleetNavSub();
    };

    const avatarEl = renderAgentMoodAvatar({
      engineMode: w.engineMode,
      status: w.status,
      mood,
      size: 'sm',
      rolePreset: w.rolePreset,
      isCoordinator: w.isCoordinator,
      discovered: this.fleetView.getDiscoveredAgents(),
    });

    const isChild = !w.isCoordinator && run.workers.some((x) => x.isCoordinator);
    const rowEl = el(
      'button',
      {
        className: `sb-fleet-worker-row sb-agent-living-row${isChild ? ' is-child' : ''}${
          isFocused ? ' is-active' : ''
        }${w.status === 'needs_you' ? ' is-attention' : ''}`,
        attrs: { type: 'button' },
        on: {
          click: openThisWorker,
          contextmenu: (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            agentHoverPeek.hideNow();
            this.store.setActiveTab('fleet');
            this.fleetView.openWorkerContextMenu(run.id, w.id, ev.clientX, ev.clientY);
          },
        },
      },
      avatarEl,
      el(
        'span',
        { className: 'sb-agent-living-meta' },
        el('span', { className: 'sb-agent-living-name', text: w.title || w.role }),
        el(
          'span',
          { className: `sb-agent-living-sub ${meta.cls}` },
          el('span', { className: `sb-run-dot ${meta.cls}` }),
          el('span', { text: `${w.engineMode.toUpperCase()} · ${meta.label}` })
        )
      )
    );
    agentHoverPeek.attach(rowEl, () => ({
      worker: w,
      run,
      discovered: this.fleetView.getDiscoveredAgents(),
      hint: '左键打开详情 · 右键配置技能(Skills)',
    }));
    return rowEl;
  }

  private renderSidebarFleetNavSub(): void {
    const expanded = this.sidebarFleetNavExpanded;
    this.sidebarFleetNavSubEl.classList.toggle('hidden', !expanded);
    if (!expanded) return;

    const runs = this.cachedFleetRuns.slice(0, 12);
    const activeRunId = this.fleetView.getActiveRunId();
    const focusedWorkerId = this.fleetView.getFocusedWorkerId();
    const targetRun = runs.find((r) => r.id === activeRunId) || runs[0] || null;
    const collapsedSig = Array.from(this.collapsedNavRunIds).sort().join(',');
    const sig = targetRun
      ? `${targetRun.id}|${focusedWorkerId}|${collapsedSig}|${runs
          .map(
            (r) =>
              `${r.id}:${r.status}:${r.title}:${r.workers
                .filter((w) => !w.superseded)
                .map((w) => `${w.id}:${w.status}:${w.title}:${w.engineMode}`)
                .join(',')}`
          )
          .join('|')}`
      : 'empty';
    if (sig === this.lastSidebarFleetNavSig && this.sidebarFleetNavSubEl.childElementCount > 0) {
      return;
    }
    this.lastSidebarFleetNavSig = sig;

    if (!targetRun) {
      replaceContent(
        this.sidebarFleetNavSubEl,
        el('div', { className: 'sb-fleet-nav-empty', text: '当前工作区暂无运行中的协同任务' })
      );
      return;
    }

    const runBlocks = runs.map((run) => {
      const activeWorkers = run.workers.filter((w) => !w.superseded);
      const displayWorkers = activeWorkers.length > 0 ? activeWorkers : run.workers;
      const doneCount = displayWorkers.filter((w) => w.status === 'done').length;
      const busy = displayWorkers.some((w) => w.status === 'working' || w.status === 'queued');
      const warn = displayWorkers.some((w) => w.status === 'needs_you' || w.status === 'failed');
      const done = displayWorkers.length > 0 && doneCount === displayWorkers.length;
      const dotCls = warn ? 'is-warn' : busy ? 'is-busy' : done ? 'is-done' : 'is-idle';
      const isActive = run.id === targetRun.id;
      const showWorkers = isActive && !this.collapsedNavRunIds.has(run.id);

      const header = el(
        'div',
        { className: `sb-fleet-nav-run-row${isActive ? ' is-active' : ''}` },
        el(
          'button',
          {
            className: 'sb-fleet-nav-run-toggle',
            title: isActive
              ? showWorkers
                ? '收起当前任务成员'
                : '展开当前任务成员'
              : '切换并展开该任务',
            attrs: { type: 'button', 'aria-expanded': String(showWorkers) },
            on: {
              click: (ev) => {
                ev.stopPropagation();
                if (isActive) {
                  if (this.collapsedNavRunIds.has(run.id)) {
                    this.collapsedNavRunIds.delete(run.id);
                  } else {
                    this.collapsedNavRunIds.add(run.id);
                  }
                } else {
                  this.collapsedNavRunIds.delete(run.id);
                  this.store.setActiveTab('fleet');
                  this.expandedSidebarRunIds.add(run.id);
                  void this.fleetView.focusRun(run.id);
                }
                this.lastSidebarFleetNavSig = '';
                this.lastSidebarFleetSig = '';
                this.renderSidebarFleetNavSub();
                this.renderSidebarFleet(this.cachedFleetRuns);
              },
            },
          },
          svgIcon(showWorkers ? 'chevronDown' : 'chevronRight', 11)
        ),
        el(
          'button',
          {
            className: 'sb-fleet-nav-run-btn',
            attrs: { type: 'button' },
            title: `${run.title}\n${run.objective || ''}`,
            on: {
              click: () => {
                this.collapsedNavRunIds.delete(run.id);
                this.store.setActiveTab('fleet');
                this.expandedSidebarRunIds.add(run.id);
                void this.fleetView.focusRun(run.id);
                this.lastSidebarFleetNavSig = '';
                this.lastSidebarFleetSig = '';
                this.renderSidebarFleetNavSub();
                this.renderSidebarFleet(this.cachedFleetRuns);
              },
            },
          },
          el('span', { className: `sb-run-dot ${dotCls}` }),
          el('span', { className: 'sb-fleet-nav-run-title', text: run.title }),
          el('span', { className: 'sb-count-pill', text: `${doneCount}/${displayWorkers.length}` })
        )
      );

      if (!showWorkers) {
        return header;
      }

      return el(
        'div',
        { className: 'sb-fleet-nav-run-group' },
        header,
        el(
          'div',
          { className: 'sb-fleet-nav-workers' },
          ...displayWorkers.map((w) => this.buildSidebarWorkerRow(run, w, focusedWorkerId))
        )
      );
    });

    const toolbar =
      runs.length > 1
        ? el(
            'div',
            { className: 'sb-fleet-nav-meta' },
            el('span', { className: 'sb-fleet-nav-meta-label', text: `共 ${runs.length} 个任务 · 点击切换` }),
            el('button', {
              className: 'sb-fleet-nav-new-btn',
              text: '+ 新建',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.store.setActiveTab('fleet');
                  this.fleetView.openNewRunLauncher();
                },
              },
            })
          )
        : null;

    replaceContent(this.sidebarFleetNavSubEl, toolbar, ...runBlocks);
  }

  private renderSidebarFleet(runs: FleetRun[]): void {
    const activeRunId = this.fleetView.getActiveRunId();
    const focusedWorkerId = this.fleetView.getFocusedWorkerId();
    if (activeRunId && this.expandedSidebarRunIds.size === 0) {
      this.expandedSidebarRunIds.add(activeRunId);
    }
    const expandedSig = Array.from(this.expandedSidebarRunIds).sort().join(',');
    const sig = `${activeRunId}|${focusedWorkerId}|${expandedSig}|${runs
      .slice(0, 14)
      .map(
        (r) =>
          `${r.id}:${r.status}:${r.title}:${r.workers.map((w) => `${w.id}:${w.status}`).join(',')}`
      )
      .join('|')}`;
    if (sig === this.lastSidebarFleetSig && this.sidebarFleetEl.childElementCount > 0) {
      return;
    }
    this.lastSidebarFleetSig = sig;
    if (runs.length === 0) {
      replaceContent(
        this.sidebarFleetEl,
        el(
          'button',
          {
            className: 'sb-fleet-cta',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.store.setActiveTab('fleet');
                this.fleetView.openNewRunLauncher();
              },
            },
          },
          svgIcon('layers', 13),
          el('span', { text: '新建首个多 Agent 任务...' })
        )
      );
      return;
    }

    // Collapsible campaign tree: 1-line compact header + expandable per-Agent live status rows
    const blocks = runs.slice(0, 14).map((run) => {
      const busy = run.workers.some((w) => w.status === 'working' || w.status === 'queued');
      const warn = run.workers.some((w) => w.status === 'needs_you' || w.status === 'failed');
      const doneCount = run.workers.filter((w) => w.status === 'done').length;
      const done = run.workers.length > 0 && doneCount === run.workers.length;
      const dotCls = warn ? 'is-warn' : busy ? 'is-busy' : done ? 'is-done' : 'is-idle';
      const isActive = run.id === activeRunId;
      const isExpanded = this.expandedSidebarRunIds.has(run.id);

      const headerRow = el(
        'div',
        { className: `sb-run-compact-row${isActive ? ' is-active' : ''}` },
        el(
          'button',
          {
            className: 'sb-run-expand-btn',
            title: isExpanded ? '折叠 Agent 状态列表' : '展开查看各 Agent 状态',
            attrs: { type: 'button', 'aria-expanded': String(isExpanded) },
            on: {
              click: (ev) => {
                ev.stopPropagation();
                if (this.expandedSidebarRunIds.has(run.id)) {
                  this.expandedSidebarRunIds.delete(run.id);
                } else {
                  this.expandedSidebarRunIds.add(run.id);
                }
                this.lastSidebarFleetSig = '';
                this.renderSidebarFleet(this.cachedFleetRuns);
              },
            },
          },
          svgIcon(isExpanded ? 'chevronDown' : 'chevronRight', 11)
        ),
        el(
          'button',
          {
            className: 'sb-run-main-btn',
            attrs: { type: 'button' },
            title: `${run.title}\n${run.objective || ''}`,
            on: {
              click: () => {
                this.store.setActiveTab('fleet');
                this.expandedSidebarRunIds.add(run.id);
                void this.fleetView.focusRun(run.id);
                this.lastSidebarFleetSig = '';
                this.renderSidebarFleet(this.cachedFleetRuns);
                this.renderSidebarFleetNavSub();
              },
            },
          },
          el('span', { className: `sb-run-dot ${dotCls}` }),
          el('span', { className: 'sb-run-compact-title', text: run.title }),
          el('span', { className: 'sb-count-pill', text: `${doneCount}/${run.workers.length}` })
        )
      );

      if (!isExpanded || run.workers.length === 0) {
        return headerRow;
      }
      return el(
        'div',
        { className: 'sb-run-group is-expanded' },
        headerRow,
        el(
          'div',
          { className: 'sb-run-agents-sub' },
          ...run.workers.map((w) => this.buildSidebarWorkerRow(run, w, focusedWorkerId))
        )
      );
    });

    replaceContent(this.sidebarFleetEl, ...blocks);
  }

  private triggerSonarTransition(): void {
    if (document.documentElement.dataset.palette !== 'deep-ocean') return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const ping = el('div', { className: 'vs-sonar-ping', attrs: { 'aria-hidden': 'true' } });
    this.viewHostEl.appendChild(ping);
    window.setTimeout(() => ping.remove(), 680);
  }

  private mountActiveView(tab: NavTabId): void {
    const prevTab = this.lastRenderedTab;
    this.lastRenderedTab = tab;

    const eagerMap: Partial<Record<NavTabId, HTMLElement>> = {
      chat: this.chatView.root,
      fleet: this.fleetView.root,
      history: this.historyView.root,
      'model-gateway': this.gatewayPoolView.root,
      settings: this.settingsView.root,
      vault: this.vaultView.root,
    };

    const eagerEl = eagerMap[tab];
    if (eagerEl) {
      replaceContent(this.viewHostEl, eagerEl);
      if (prevTab !== tab) this.triggerSonarTransition();
      if (tab === 'fleet') void this.fleetView.refresh();
      else if (tab === 'history') void this.historyView.refresh();
      else if (tab === 'model-gateway') void this.gatewayPoolView.refresh();
      else if (tab === 'settings') void this.settingsView.refresh();
      else if (tab === 'vault') void this.vaultView.refresh();
      return;
    }

    // Already instantiated lazy view? Mount immediately with zero flicker
    const loadedLazyMap: Partial<Record<NavTabId, HTMLElement | undefined>> = {
      today: this.todayView?.root,
      proposals: this.proposalsView?.root,
      skills: this.skillsView?.root,
      gateways: this.gatewaysView?.root,
      memory: this.memoryRadarView?.root,
      hub: this.hubView?.root,
      workflows: this.workflowsView?.root,
      workspaces: this.workspacesView?.root,
    };
    const alreadyEl = loadedLazyMap[tab];
    if (alreadyEl) {
      replaceContent(this.viewHostEl, alreadyEl);
      this.refreshLazyView(tab);
      return;
    }

    // Clean loading placeholder while dynamic import() chunk resolves
    const isEn = getLocale() === 'en-US';
    replaceContent(
      this.viewHostEl,
      el(
        'div',
        { className: 'vs-lazy-loading' },
        svgIcon('refresh', 16),
        el('span', { text: isEn ? `Loading ${t(TAB_LABEL_KEYS[tab])}...` : `正在加载「${t(TAB_LABEL_KEYS[tab])}」...` })
      )
    );

    void this.ensureLazyView(tab)
      .then((viewRoot) => {
        if (this.store.getState().activeTab !== tab) return;
        replaceContent(this.viewHostEl, viewRoot);
        this.refreshLazyView(tab);
      })
      .catch((err) => {
        if (this.store.getState().activeTab !== tab) return;
        replaceContent(
          this.viewHostEl,
          el(
            'div',
            { className: 'vs-empty-state' },
            el('div', { className: 'vs-empty-icon' }, svgIcon('alert', 22)),
            el('h3', {
              className: 'vs-empty-title',
              text: isEn ? 'Failed to load module' : '模块加载失败',
            }),
            el('p', {
              className: 'vs-empty-desc',
              text: err instanceof Error ? err.message : String(err),
            }),
            el(
              'div',
              { className: 'vs-empty-actions' },
              el(
                'button',
                {
                  className: 'btn btn-primary btn-sm',
                  attrs: { type: 'button' },
                  on: { click: () => this.mountActiveView(tab) },
                },
                el('span', { text: t('app.retry') })
              )
            )
          )
        );
      });
  }

  private refreshLazyView(tab: NavTabId): void {
    if (tab === 'today') void this.todayView?.refresh(false);
    else if (tab === 'skills') void this.skillsView?.refresh();
    else if (tab === 'memory') void this.memoryRadarView?.refresh();
    else if (tab === 'gateways') void this.gatewaysView?.refresh();
    else if (tab === 'workflows') void this.workflowsView?.refresh();
    else if (tab === 'proposals') void this.proposalsView?.refresh();
    else if (tab === 'workspaces') void this.workspacesView?.refresh();
  }

  private renderSidebarFiles(): void {
    const q = this.fileFilterQuery;
    const wsId = this.store.getState().activeWorkspaceId;
    const activeWs = this.store.getActiveWorkspace();
    const canReveal = supportsLocalDesktopActions();
    const fmLabel = getPlatformFileManagerLabel(getLocale());
    this.fileCountBadgeEl.textContent = String(this.workspaceFiles.length);

    const items = q
      ? this.workspaceFiles.filter((f) => f.path.toLowerCase().includes(q))
      : this.workspaceFiles;

    if (items.length === 0) {
      replaceContent(
        this.sidebarFilesEl,
        el('div', {
          className: 'sb-empty',
          text: wsId
            ? q
              ? '未匹配到 Markdown 笔记'
              : '当前目录暂无 .md 笔记（仍可直接对话分析全部本地文件）'
            : '挂载工作区后显示笔记',
        })
      );
      return;
    }

    const activeInspector = this.store.getState().inspectorFilePath;

    const buildFileRow = (f: WorkspaceFileEntry, depth: number, showDirSubtitle: boolean): HTMLElement => {
      const slashIdx = f.path.lastIndexOf('/');
      const parentDir = slashIdx > 0 ? f.path.slice(0, slashIdx) : '';
      const absPath = activeWs ? `${activeWs.basePath}/${f.path}` : '';

      const row = el(
        'div',
        { className: `sb-file-row${activeInspector === f.path ? ' is-active' : ''}` },
        el(
          'button',
          {
            className: 'sb-file-btn',
            title: f.path,
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.store.setInspectorFilePath(f.path);
                void this.inspector.openFile(wsId, f.path);
              },
            },
          },
          svgIcon(f.pinned ? 'pin' : 'fileText', 13),
          el(
            'span',
            { className: 'sb-file-meta' },
            el('span', { className: 'sb-file-name', text: f.basename || f.path }),
            showDirSubtitle && parentDir
              ? el('span', { className: 'sb-file-dir', text: parentDir })
              : null
          )
        ),
        el(
          'div',
          { className: 'sb-file-actions' },
          canReveal && absPath
            ? el(
                'button',
                {
                  className: 'sb-file-add sb-file-finder',
                  title: getLocale() === 'en-US' ? `Reveal in ${fmLabel}` : `在${fmLabel}中显示`,
                  attrs: { type: 'button' },
                  on: {
                    click: (ev) => {
                      ev.stopPropagation();
                      nativeRevealInFinder(absPath);
                    },
                  },
                },
                svgIcon('externalLink', 11)
              )
            : null,
          el(
            'button',
            {
              className: 'sb-file-add',
              title: '附加到当前对话上下文',
              attrs: { type: 'button' },
              on: {
                click: (ev) => {
                  ev.stopPropagation();
                  this.store.attachFile(f.path);
                  this.store.setActiveTab('chat');
                },
              },
            },
            svgIcon('plus', 11)
          )
        )
      );
      if (depth > 0) {
        row.style.paddingLeft = `${Math.min(depth, 5) * 12}px`;
      }
      return row;
    };

    // Flat mode or active search query -> always display disambiguating parent directory subtitle!
    if (q || this.fileBrowserMode === 'flat') {
      const rows = items.slice(0, 150).map((f) => buildFileRow(f, 0, true));
      replaceContent(this.sidebarFilesEl, ...rows);
      return;
    }

    // Collapsible Folder Tree Mode
    interface FolderNode {
      name: string;
      fullPath: string;
      folders: Map<string, FolderNode>;
      files: WorkspaceFileEntry[];
      totalFiles: number;
    }
    const rootNode: FolderNode = {
      name: '',
      fullPath: '',
      folders: new Map(),
      files: [],
      totalFiles: 0,
    };

    for (const f of items) {
      const parts = f.path.split('/').filter(Boolean);
      let cursor = rootNode;
      cursor.totalFiles += 1;
      for (let i = 0; i < parts.length - 1; i += 1) {
        const seg = parts[i];
        const nextPath = cursor.fullPath ? `${cursor.fullPath}/${seg}` : seg;
        let child = cursor.folders.get(seg);
        if (!child) {
          child = { name: seg, fullPath: nextPath, folders: new Map(), files: [], totalFiles: 0 };
          cursor.folders.set(seg, child);
        }
        cursor = child;
        cursor.totalFiles += 1;
      }
      cursor.files.push(f);
    }

    // On first render of a large workspace, default folders collapsed so duplicate-basename subfolders stay tidy
    if (this.initializedCollapsedForWs !== wsId) {
      this.initializedCollapsedForWs = wsId;
      this.collapsedFolders.clear();
      if (items.length > 18) {
        const seedCollapsed = (node: FolderNode, depth: number) => {
          for (const child of node.folders.values()) {
            if (depth >= 0) this.collapsedFolders.add(child.fullPath);
            seedCollapsed(child, depth + 1);
          }
        };
        seedCollapsed(rootNode, 0);
      }
    }

    // Always auto-expand ancestor folders of the active inspected file
    if (activeInspector && activeInspector.includes('/')) {
      const segs = activeInspector.split('/').slice(0, -1);
      let acc = '';
      for (const s of segs) {
        acc = acc ? `${acc}/${s}` : s;
        this.collapsedFolders.delete(acc);
      }
    }

    const rendered: HTMLElement[] = [];
    let renderedCount = 0;
    const renderNode = (node: FolderNode, depth: number) => {
      const sortedFolders = Array.from(node.folders.values()).sort((a, b) =>
        a.name.localeCompare(b.name, 'zh-CN')
      );
      for (const folder of sortedFolders) {
        if (renderedCount >= 220) return;
        const isCollapsed = this.collapsedFolders.has(folder.fullPath);
        const absFolder = activeWs ? `${activeWs.basePath}/${folder.fullPath}` : '';
        const folderRow = el(
          'div',
          { className: 'sb-folder-row' },
          el(
            'button',
            {
              className: 'sb-folder-btn',
              title: folder.fullPath,
              attrs: { type: 'button', 'aria-expanded': String(!isCollapsed) },
              on: {
                click: () => {
                  if (this.collapsedFolders.has(folder.fullPath)) {
                    this.collapsedFolders.delete(folder.fullPath);
                  } else {
                    this.collapsedFolders.add(folder.fullPath);
                  }
                  this.renderSidebarFiles();
                },
              },
            },
            svgIcon(isCollapsed ? 'chevronRight' : 'chevronDown', 12),
            svgIcon('folder', 13),
            el('span', { className: 'sb-folder-name', text: folder.name }),
            el('span', { className: 'sb-folder-count', text: String(folder.totalFiles) })
          ),
          canReveal && absFolder
            ? el(
                'button',
                {
                  className: 'sb-file-add sb-file-finder',
                  title: getLocale() === 'en-US' ? `Open in ${fmLabel}` : `在${fmLabel}中打开目录`,
                  attrs: { type: 'button' },
                  on: {
                    click: (ev) => {
                      ev.stopPropagation();
                      nativeRevealInFinder(absFolder);
                    },
                  },
                },
                svgIcon('externalLink', 11)
              )
            : null
        );
        if (depth > 0) {
          folderRow.style.paddingLeft = `${Math.min(depth, 5) * 12}px`;
        }
        rendered.push(folderRow);
        renderedCount += 1;
        if (!isCollapsed) {
          renderNode(folder, depth + 1);
        }
      }

      const sortedFiles = [...node.files].sort((a, b) =>
        (a.basename || a.path).localeCompare(b.basename || b.path, 'zh-CN')
      );
      for (const f of sortedFiles) {
        if (renderedCount >= 220) return;
        rendered.push(buildFileRow(f, depth, false));
        renderedCount += 1;
      }
    };

    renderNode(rootNode, 0);
    replaceContent(this.sidebarFilesEl, ...rendered);
  }

  private syncUiFromState(state: AppStateSnapshot): void {
    this.sidebarEl.classList.toggle('is-collapsed', !state.sidebarOpen);
    nativeSetDockBadge(state.pendingProposalCount);

    if (state.activeWorkspaceId !== this.lastRenderedWorkspaceId) {
      void this.propagateWorkspaceToViews(state.activeWorkspaceId);
    }

    // 1. Center Dynamic Context Slot (Fleet Sub-View Tabs when in Fleet, clean title pill otherwise!)
    this.renderTopbarCenter(state);

    // 2. Daemon Status Pill
    const isEn = getLocale() === 'en-US';
    const daemonOk = Boolean(state.bootstrap?.daemonConnected);
    const wsOk = state.wsConnected;
    const dotClass = daemonOk && wsOk ? 'dot-ok' : daemonOk ? 'dot-warn' : 'dot-off';
    const label = daemonOk ? (wsOk ? t('app.online') : t('app.reconnecting')) : t('app.offline');
    replaceContent(
      this.statusChipEl,
      el('span', { className: `status-dot ${dotClass}` }),
      el('span', { text: label })
    );

    // 3. Slim Top-Right Actions
    const themeIcon: IconName =
      state.theme === 'dark' ? 'moon' : state.theme === 'light' ? 'sun' : 'monitor';

    replaceContent(
      this.quickActionsEl,
      el(
        'button',
        {
          className: `remote-trigger-pill${this.mobileRemoteEnabled ? ' is-live' : ''}`,
          title: this.mobileRemoteEnabled
            ? isEn
              ? 'Mobile Remote Sharing is active — click to view QR or pause'
              : '手机远程遥控在线 · 点击查看二维码或一键暂停共享'
            : isEn
              ? 'Pair iPhone / Android to monitor & steer agents remotely'
              : '手机扫码远程遥控：查看舰队进度、语音发指令与一键审批',
          attrs: { type: 'button' },
          on: { click: () => void this.mobileRemoteModal.open() },
        },
        this.mobileRemoteEnabled ? el('span', { className: 'remote-sonar-dot' }) : svgIcon('smartphone', 13),
        el('span', { text: isEn ? 'Remote' : '手机遥控' })
      ),
      el(
        'button',
        {
          className: 'work-scan-trigger-pill',
          title: isEn
            ? 'Scan local agents, active repos, docs and recent sessions'
            : '扫描本机 Agent 与正在推进的项目、文档与历史任务',
          attrs: { type: 'button' },
          on: { click: () => this.workScanModal.open(false) },
        },
        svgIcon('radar', 13),
        el('span', { text: isEn ? 'Scan Work' : '扫描工作' })
      ),
      el(
        'button',
        {
          className: 'cmdk-trigger-pill',
          title: isEn ? 'Command Palette (Cmd+K)' : '快速命令面板 (Cmd+K)',
          attrs: { type: 'button' },
          on: { click: () => this.commandPalette.open() },
        },
        svgIcon('search', 13),
        el('span', { text: 'Cmd+K' })
      ),
      el(
        'button',
        {
          className: `privacy-vault-pill${
            state.privacyVault.configured
              ? state.privacyVault.locked
                ? ' is-locked'
                : ' is-unlocked'
              : ''
          }`,
          title: state.privacyVault.configured
            ? state.privacyVault.locked
              ? t('app.privacyLocked')
              : isEn
              ? 'Click to hide private workspaces (Shift+Cmd+P)'
              : '隐私已解锁 · 点击一键进入演示隐藏模式 (Shift+Cmd+P)'
            : isEn
            ? 'Set up presentation privacy lock (Shift+Cmd+P)'
            : '设置隐私保护密码，实现敏感工作区一键隐藏 (Shift+Cmd+P)',
          attrs: { type: 'button' },
          on: { click: () => void this.handlePrivacyVaultTrigger() },
        },
        svgIcon(state.privacyVault.configured && !state.privacyVault.locked ? 'shield' : 'lock', 13),
        el('span', {
          text: state.privacyVault.configured
            ? state.privacyVault.locked
              ? t('app.privacyHide')
              : isEn
              ? 'Lock'
              : '锁定隐私'
            : t('app.privacyHide'),
        })
      )
    );

    // 4. Zone 1: Compact 1-Line Workspace Scope Switcher + Inline Collapse Button (Zero chip clutter!)
    const activeWs = state.workspaces.find((w) => w.id === state.activeWorkspaceId) || state.workspaces[0] || null;
    const shortenPath = (full: string): string => {
      const parts = full.split('/').filter(Boolean);
      if (parts.length <= 3) return full;
      return `.../${parts.slice(-2).join('/')}`;
    };
    const kindTag = (kind: string): string => {
      if (kind === 'obsidian-vault') return 'Vault';
      if (kind === 'vscode') return 'Code';
      if (kind === 'folder') return '目录';
      return kind;
    };

    const triggerBtn = el(
      'button',
      {
        className: `ws-switcher-trigger is-compact${this.wsSwitcherOpen ? ' is-open' : ''}`,
        title: activeWs
          ? `${activeWs.basePath}\n点击切换本地工作区或新建/挂载 (Shift+Cmd+W)`
          : '点击选择本地文件夹作为工作区',
        attrs: { type: 'button', 'aria-expanded': String(this.wsSwitcherOpen) },
        on: {
          click: () => {
            if (!activeWs) {
              void this.handleQuickMountFolder();
              return;
            }
            this.wsSwitcherOpen = !this.wsSwitcherOpen;
            this.wsSwitcherFilter = '';
            this.syncUiFromState(this.store.getState());
          },
        },
      },
      el('span', { className: 'ws-switcher-icon' }, svgIcon('workspace', 14)),
      el('span', { className: 'ws-switcher-name', text: activeWs ? activeWs.name : '选择工作区...' }),
      activeWs ? el('span', { className: 'sb-ws-kind', text: kindTag(activeWs.kind) }) : null,
      svgIcon('chevronDown', 12, 'ws-switcher-chevron')
    );

    const inlineCollapseBtn = el(
      'button',
      {
        className: 'sb-collapse-inline-btn',
        title: '折叠左侧边栏 (Cmd+B)',
        attrs: { type: 'button' },
        on: { click: () => this.store.toggleSidebar(false) },
      },
      svgIcon('sidebar', 13)
    );

    replaceContent(
      this.sidebarWorkspacesEl,
      el('div', { className: 'ws-switcher-row' }, triggerBtn, inlineCollapseBtn)
    );

    // Mount Workspace Switcher Popover as a fixed top-level body portal so sidebar overflow NEVER clips it
    // and WebKit renders authentic frosted blur with zero text bleed-through!
    this.removeWsPopoverPortal();
    if (this.wsSwitcherOpen) {
      const filterQ = this.wsSwitcherFilter.trim().toLowerCase();
      const filteredWs = filterQ
        ? state.workspaces.filter(
            (w) => w.name.toLowerCase().includes(filterQ) || w.basePath.toLowerCase().includes(filterQ)
          )
        : state.workspaces;

      const filterBox =
        state.workspaces.length >= 3
          ? el('input', {
              className: 'sb-search-input ws-pop-search',
              attrs: { type: 'search', value: this.wsSwitcherFilter, placeholder: '过滤已挂载工作区...' },
              on: {
                input: (ev) => {
                  this.wsSwitcherFilter = (ev.target as HTMLInputElement).value;
                  this.syncUiFromState(this.store.getState());
                },
              },
            })
          : null;

      const popRows = filteredWs.map((ws) => {
        const isCurrent = ws.id === state.activeWorkspaceId;
        return el(
          'div',
          { className: `ws-pop-row${isCurrent ? ' is-active' : ''}` },
          el(
            'button',
            {
              className: 'ws-pop-btn',
              title: ws.basePath,
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.wsSwitcherOpen = false;
                  this.wsSwitcherFilter = '';
                  this.removeWsPopoverPortal();
                  if (!isCurrent) {
                    this.store.setActiveWorkspace(ws.id);
                    this.store.pushToast('success', `已切换本地工作区：${ws.name}`, ws.basePath, 2600);
                  } else {
                    this.syncUiFromState(this.store.getState());
                  }
                },
              },
            },
            svgIcon(isCurrent ? 'check' : 'folder', 13),
            el(
              'span',
              { className: 'ws-pop-meta' },
              el('span', { className: 'ws-pop-name', text: ws.name }),
              el('span', { className: 'ws-pop-path', text: shortenPath(ws.basePath) })
            ),
            el('span', { className: 'sb-ws-kind', text: kindTag(ws.kind) })
          ),
          supportsLocalDesktopActions()
            ? el(
                'button',
                {
                  className: 'sb-file-add',
                  title:
                    getLocale() === 'en-US'
                      ? `Reveal in ${getPlatformFileManagerLabel('en-US')}`
                      : `在${getPlatformFileManagerLabel('zh-CN')}中显示`,
                  attrs: { type: 'button' },
                  on: {
                    click: (ev) => {
                      ev.stopPropagation();
                      nativeRevealInFinder(ws.basePath);
                    },
                  },
                },
                svgIcon('externalLink', 11)
              )
            : null,
          state.workspaces.length > 1
            ? el(
                'button',
                {
                  className: 'sb-file-add',
                  title: '从列表移除（不删除本地文件）',
                  attrs: { type: 'button' },
                  on: {
                    click: (ev) => {
                      ev.stopPropagation();
                      void this.handleRemoveWorkspace(ws.id, ws.name);
                    },
                  },
                },
                svgIcon('close', 11)
              )
            : null
        );
      });

      const popover = el(
        'div',
        { className: 'ws-switcher-popover' },
        el(
          'div',
          { className: 'ws-pop-head' },
          el('span', { text: `本地工作区 (${state.workspaces.length})` }),
          el('kbd', { className: 'ws-pop-kbd', text: '⇧⌘W' })
        ),
        filterBox,
        el(
          'div',
          { className: 'ws-pop-list' },
          ...(popRows.length > 0 ? popRows : [el('div', { className: 'sb-empty', text: '无匹配工作区' })])
        ),
        el(
          'div',
          { className: 'ws-pop-footer' },
          el(
            'button',
            {
              className: 'ws-pop-action is-primary',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.wsSwitcherOpen = false;
                  this.removeWsPopoverPortal();
                  this.syncUiFromState(this.store.getState());
                  this.newProjectModal.open();
                },
              },
            },
            svgIcon('plus', 13),
            el('span', { className: 'ws-pop-action-label', text: '新建项目 / Git 仓库...' }),
            el('kbd', { className: 'ws-pop-kbd', text: '⇧⌘N' })
          ),
          el(
            'button',
            {
              className: 'ws-pop-action',
              attrs: { type: 'button' },
              on: { click: () => void this.handleQuickMountFolder() },
            },
            svgIcon('folder', 13),
            el('span', { className: 'ws-pop-action-label', text: '打开 / 挂载已有文件夹...' }),
            el('kbd', { className: 'ws-pop-kbd', text: '⌘O' })
          ),
          el(
            'button',
            {
              className: 'ws-pop-action',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.wsSwitcherOpen = false;
                  this.removeWsPopoverPortal();
                  this.store.setActiveTab('workspaces');
                },
              },
            },
            svgIcon('sliders', 12),
            el('span', { className: 'ws-pop-action-label', text: '打开工作区注册中心' })
          )
        )
      );

      const rect = triggerBtn.getBoundingClientRect();
      const popWidth = Math.max(Math.round(rect.width), 300);
      const maxLeft = Math.max(12, window.innerWidth - popWidth - 12);
      popover.style.left = `${Math.min(Math.round(rect.left), maxLeft)}px`;
      popover.style.top = `${Math.round(rect.bottom + 6)}px`;
      popover.style.width = `${popWidth}px`;

      document.body.appendChild(popover);
      this.wsPopoverPortalEl = popover;
    }

    // 5. Zone 2: Converged 5-Entry Primary Navigation + Compact Enabled Extensions Section
    const enabledExts = this.store.getEnabledExtensions();
    const renderCoreNavBtn = (tab: CoreNavSpec) => {
      const active = state.activeTab === tab.id;
      let badge: HTMLElement | null = null;
      if (tab.id === 'fleet') {
        if (state.fleetAttentionCount > 0) {
          badge = el('span', { className: 'nav-badge is-warn', text: String(state.fleetAttentionCount) });
        } else if (state.fleetActiveCount > 0) {
          badge = el('span', { className: 'nav-badge is-live', text: String(state.fleetActiveCount) });
        }
      } else if (tab.id === 'vault' && state.vaultPendingApprovalCount > 0) {
        badge = el('span', {
          className: 'nav-badge is-warn',
          text: String(state.vaultPendingApprovalCount),
        });
      }

      if (tab.id === 'fleet') {
        const navBtn = el(
          'button',
          {
            className: `sb-tool-btn sb-fleet-nav-main${active ? ' is-active' : ''}`,
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.store.setActiveTab('fleet');
                this.sidebarContextTab = 'runs';
                this.renderSidebarContextTabs();
              },
            },
          },
          svgIcon(tab.icon, 14),
          el('span', { text: t(tab.labelKey) }),
          badge
        );
        const expandBtn = el(
          'button',
          {
            className: `sb-fleet-nav-chevron${this.sidebarFleetNavExpanded ? ' is-open' : ''}`,
            title: this.sidebarFleetNavExpanded
              ? isEn
                ? 'Collapse active runs'
                : '折叠任务列表'
              : isEn
              ? 'Expand active runs'
              : '展开任务列表',
            attrs: { type: 'button', 'aria-expanded': String(this.sidebarFleetNavExpanded) },
            on: {
              click: () => {
                this.sidebarFleetNavExpanded = !this.sidebarFleetNavExpanded;
                this.lastSidebarFleetNavSig = '';
                this.syncUiFromState(this.store.getState());
              },
            },
          },
          svgIcon(this.sidebarFleetNavExpanded ? 'chevronDown' : 'chevronRight', 12)
        );
        return el(
          'div',
          { className: 'sb-fleet-nav-block' },
          el('div', { className: 'sb-fleet-nav-row' }, navBtn, expandBtn),
          this.sidebarFleetNavSubEl
        );
      }

      return el(
        'button',
        {
          className: `sb-tool-btn${active ? ' is-active' : ''}`,
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.store.setActiveTab(tab.id);
              if (tab.id === 'chat') {
                this.sidebarContextTab = 'files';
                this.renderSidebarContextTabs();
              }
            },
          },
        },
        svgIcon(tab.icon, 14),
        el('span', { text: t(tab.labelKey) }),
        badge
      );
    };

    const renderExtNavBtn = (extId: ExtensionId) => {
      const spec = EXTENSION_NAV_MAP[extId];
      const active = extId !== 'motion-lab' && state.activeTab === extId;
      let badge: HTMLElement | null = null;
      if (extId === 'proposals' && state.pendingProposalCount > 0) {
        badge = el('span', { className: 'nav-badge', text: String(state.pendingProposalCount) });
      } else if (extId === 'memory' && state.pinnedCount > 0) {
        badge = el('span', { className: 'sb-count-pill', text: String(state.pinnedCount) });
      }
      return el(
        'button',
        {
          className: `sb-tool-btn vs-sb-ext-item${active ? ' is-active' : ''}`,
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.openExtension(extId);
              if (extId === 'memory' || extId === 'hub') {
                this.sidebarContextTab = 'files';
                this.renderSidebarContextTabs();
              }
            },
          },
        },
        svgIcon(spec.icon, 13),
        el('span', { text: t(spec.labelKey) }),
        badge
      );
    };

    this.renderSidebarFleetNavSub();

    const activeInExtensions = enabledExts.some((id) => id !== 'motion-lab' && id === state.activeTab);
    const extSectionOpen = this.sidebarExtensionsExpanded || activeInExtensions;
    const extSectionEl =
      enabledExts.length > 0
        ? el(
            'div',
            { className: 'vs-sb-ext-section' },
            el(
              'button',
              {
                className: `sb-assets-toggle${extSectionOpen ? ' is-open' : ''}`,
                attrs: { type: 'button', 'aria-expanded': String(extSectionOpen) },
                on: {
                  click: () => {
                    this.sidebarExtensionsExpanded = !extSectionOpen;
                    this.syncUiFromState(this.store.getState());
                  },
                },
              },
              svgIcon(extSectionOpen ? 'chevronDown' : 'chevronRight', 12),
              el('span', { text: t('ext.section') }),
              el('span', { className: 'sb-count-pill', text: String(enabledExts.length) })
            ),
            extSectionOpen
              ? el('div', { className: 'sb-list sb-assets-list' }, ...enabledExts.map(renderExtNavBtn))
              : null
          )
        : null;

    replaceContent(
      this.sidebarToolsEl,
      el('div', { className: 'sb-list' }, ...PRIMARY_CORE_TABS.map(renderCoreNavBtn)),
      extSectionEl
    );

    // 5b. Zone 4: Lightweight Bottom Links (Workspaces, Extensions, Settings + Theme)
    const isExtSettingsActive =
      state.activeTab === 'settings' && this.settingsView.getActiveSection() === 'extensions';
    replaceContent(
      this.sidebarFooterEl,
      el(
        'div',
        { className: 'vs-sb-footer-links' },
        el(
          'button',
          {
            className: `vs-sb-footer-link${state.activeTab === 'workspaces' ? ' is-active' : ''}`,
            title: t('app.workspaces'),
            attrs: { type: 'button' },
            on: { click: () => this.store.setActiveTab('workspaces') },
          },
          svgIcon('workspace', 13),
          el('span', { text: t('app.workspaces') })
        ),
        el(
          'button',
          {
            className: `vs-sb-footer-link${isExtSettingsActive ? ' is-active' : ''}`,
            title: t('ext.center'),
            attrs: { type: 'button' },
            on: { click: () => this.openSettingsSection('extensions') },
          },
          svgIcon('plug', 13),
          el('span', { text: t('app.extensions') })
        ),
        el(
          'button',
          {
            className: `vs-sb-footer-link${state.activeTab === 'settings' && !isExtSettingsActive ? ' is-active' : ''}`,
            title: `${t('app.settings')} (Cmd+,)`,
            attrs: { type: 'button' },
            on: { click: () => this.openSettingsSection('general') },
          },
          svgIcon('settings', 13),
          el('span', { text: t('app.settings') })
        )
      ),
      el(
        'button',
        {
          className: 'sb-footer-icon-btn',
          title: isEn ? 'Cycle Light / Dark / System (Shift+Cmd+L)' : '切换亮色 / 暗色 / 跟随系统 (Shift+Cmd+L)',
          attrs: { type: 'button' },
          on: { click: () => this.store.cycleTheme() },
        },
        svgIcon(themeIcon, 13)
      )
    );

    this.renderSidebarContextTabs();

    // 6. Offline banner
    if (state.bootstrap && !state.bootstrap.daemonConnected) {
      this.offlineBannerEl.classList.remove('hidden');
      replaceContent(
        this.offlineBannerEl,
        el(
          'div',
          { className: 'offline-banner-text' },
          svgIcon('alert', 15),
          el('span', { text: `${t('err.daemonOffline.title')} — ${t('err.daemonOffline.desc')}` })
        ),
        el(
          'button',
          {
            className: 'btn btn-primary btn-sm',
            attrs: { type: 'button' },
            on: { click: () => void this.handleReconnect() },
          },
          svgIcon('refresh', 13),
          el('span', { text: t('app.retry') })
        )
      );
    } else {
      this.offlineBannerEl.classList.add('hidden');
    }

    if (state.activeTab !== this.lastRenderedTab) {
      this.mountActiveView(state.activeTab);
    }

    // 7. Toasts
    replaceContent(
      this.toastStackEl,
      ...state.toasts.map((toast) =>
        el(
          'div',
          { className: `toast-card toast-${toast.level}` },
          el(
            'div',
            { className: 'toast-body' },
            el('strong', { className: 'toast-title', text: toast.title }),
            toast.message ? el('div', { className: 'toast-msg', text: toast.message }) : null
          ),
          el(
            'button',
            {
              className: 'toast-close-btn',
              attrs: { type: 'button' },
              on: { click: () => this.store.dismissToast(toast.id) },
            },
            svgIcon('close', 13)
          )
        )
      )
    );
  }
}

const rootEl = document.getElementById('app-root');
if (rootEl) {
  const app = new VeloSwarmDesktopApp(rootEl);
  void app.init();
}
