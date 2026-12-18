import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  addIcon,
  MarkdownView,
  Notice,
  Plugin,
  setIcon,
  TFile,
  type MarkdownPostProcessorContext,
} from 'obsidian';
import {
  BRAND_LOGO_SVG,
  buildFrontmatterMessage,
  BUILTIN_SKILL_MD,
  collectNoteContext,
  detectApiProviderFromUrl,
  detectLocalEnvironment,
  dispatchEngine,
  escapeRegExp,
  extractNoteMetaFromMarkdown,
  FeishuBridgeClient,
  formatClock,
  getAugmentedEnv,
  getDefaultStarterPrompts,
  I18N,
  importEnexToVault,
  importFlomoNotes,
  importWeReadNotes,
  LicenseManager,
  LocalSearchIndex,
  McpProposalStore,
  MemoryCompiler,
  NativeBridgeDaemon,
  NotionBridgeClient,
  parseFeishuReference,
  parseFrontmatterMessage,
  PrivacyGuard,
  providerRequiresApiKey,
  pullNotionTargetToVault,
  RemoteBotGateway,
  resolveAgyBinary,
  resolveActiveApiProvider,
  resolveBotExecutionPlan,
  resolveClaudeBinary,
  resolveCodexBinary,
  sanitizeFilename,
  SessionStore,
  setDefaultHttpAdapter,
  stripEmoji,
  SYNAPSE_VIEW_TYPE,
  syncFeishuTargetsToVault,
  syncPluginToRegisteredVaults,
  TimeMachine,
  unwrapOuterMarkdownFence,
  VaultIsolationStore,
  WorkflowScheduler,
  type EnexImportOptions,
  type IncomingRemoteTask,
  type ParsedFrontmatterMsg,
  type SyncVaultResult,
} from '@synapse/agent-core';
import {
  DEFAULT_BOT_GATEWAY_CONFIG,
  DEFAULT_SETTINGS,
  type ChatMessage,
  type DaemonWsEvent,
  type DiagnosticItem,
  type EditorContextPayload,
  type EnexImportResult,
  type EngineMode,
  type FeishuSyncResult,
  type FeishuTargetItem,
  type McpEditProposal,
  type NotionSyncResult,
  type NotionTargetItem,
  type ReadingImportResult,
  type ResolvedLang,
  type SelectionMeta,
  type SendMessageOptions,
  type SynapseSettings,
  type TaskCardConfig,
  type VaultOutputNote,
  type WorkspaceFile,
} from '@synapse/shared-protocol';
import {
  emitTaskDoneNotification,
  isNotePinnedSync,
  ObsidianHttpAdapter,
  ObsidianNotifierAdapter,
  ObsidianWorkspaceAdapter,
  toWorkspaceFile,
} from './adapters';
import { SynapseDaemonClient } from './daemon-client';
import { SynapseChatView } from './ui/chat-view';
import { BotManagerModal } from './ui/bot-manager-modal';
import { ConnectorModal, type HubTabId } from './ui/connector-modal';
import { DiffReviewModal } from './ui/diff-modal';
import { OnboardingModal } from './ui/onboarding-modal';
import { SynapseSettingTab } from './ui/settings-tab';
import { TimeMachineModal } from './ui/timemachine-modal';
import { WorkflowModal } from './ui/workflow-modal';

export interface BridgePaths {
  relDir: string;
  absDir: string;
  relInbox: string;
  relOutbox: string;
  absInbox: string;
  absOutbox: string;
}

export default class SynapseBridgePlugin extends Plugin {
  settings: SynapseSettings = { ...DEFAULT_SETTINGS };
  workspaceAdapter!: ObsidianWorkspaceAdapter;
  httpAdapter!: ObsidianHttpAdapter;
  notifierAdapter!: ObsidianNotifierAdapter;
  daemonClient!: SynapseDaemonClient;

  privacy!: PrivacyGuard;
  timeMachine!: TimeMachine;
  vaultIsolation!: VaultIsolationStore;
  memoryCompiler!: MemoryCompiler;
  sessionStore!: SessionStore;
  nativeDaemon!: NativeBridgeDaemon;
  searchIndex!: LocalSearchIndex;
  mcpProposals!: McpProposalStore;
  licenseManager!: LicenseManager;
  workflowScheduler!: WorkflowScheduler;
  botGateway!: RemoteBotGateway;

  private statusBarEl: HTMLElement | null = null;
  private statusBarDoneTimer: ReturnType<typeof setTimeout> | null = null;
  private radarTimer: ReturnType<typeof setInterval> | null = null;
  private radarKnownArtifacts = new Map<string, number>();
  private memoryDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private indexDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private editorContextSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private daemonUnsubEvent: (() => void) | null = null;
  private daemonUnsubState: (() => void) | null = null;
  private openProposalModalIds = new Set<string>();
  private cachedFeishuClient: FeishuBridgeClient | null = null;
  private cachedFeishuKey = '';

  async onload(): Promise<void> {
    addIcon('synapse-logo', BRAND_LOGO_SVG);
    addIcon('antigravity-logo', BRAND_LOGO_SVG);

    await this.loadSettings();
    this.migrateLegacyBridgeDir();

    this.workspaceAdapter = new ObsidianWorkspaceAdapter(this.app);
    this.httpAdapter = new ObsidianHttpAdapter();
    setDefaultHttpAdapter(this.httpAdapter);
    this.notifierAdapter = new ObsidianNotifierAdapter(() => {
      void this.activateChatView();
    });

    this.privacy = new PrivacyGuard(this.workspaceAdapter, () => this.settings.privacy);

    this.timeMachine = new TimeMachine(
      this.workspaceAdapter,
      () => path.join(this.getBridgePaths().absDir, 'snapshots'),
      () => this.settings.maxSnapshots
    );

    this.vaultIsolation = new VaultIsolationStore(
      this.workspaceAdapter,
      () => this.getBridgePaths().absDir,
      () => this.settings.archiveFolder || 'Synapse',
      this.privacy
    );

    this.memoryCompiler = new MemoryCompiler(
      this.workspaceAdapter,
      () => this.settings.memoryTargets,
      this.privacy,
      () => this.vaultIsolation.listMemoryFacts()
    );

    this.sessionStore = new SessionStore(
      () => this.settings.antigravityDataDir,
      this.workspaceAdapter
    );

    this.nativeDaemon = new NativeBridgeDaemon(
      () => this.getBasePath(),
      () => this.settings.bridgeDir,
      () => this.settings
    );

    this.searchIndex = new LocalSearchIndex(
      this.workspaceAdapter,
      () => path.join(this.getBridgePaths().absDir, 'search-index.json'),
      this.privacy,
      () => this.settings
    );

    this.mcpProposals = new McpProposalStore(() =>
      path.join(this.getBridgePaths().absDir, 'proposals')
    );

    this.licenseManager = new LicenseManager(() => this.settings);
    this.workflowScheduler = new WorkflowScheduler({
      workspace: this.workspaceAdapter,
      getSettings: () => this.settings,
      saveSettings: () => this.saveSettings(),
      privacy: this.privacy,
      timeMachine: this.timeMachine,
      searchIndex: this.searchIndex,
      licenseManager: this.licenseManager,
      runPrompt: async (prompt, contextBlock) => {
        const wfEngine: Exclude<EngineMode, 'fbp'> =
          this.settings.engineMode === 'fbp'
            ? this.detectBestDirectCli() || 'api'
            : this.settings.engineMode;
        if (wfEngine === 'api' && providerRequiresApiKey(this.settings) && !this.settings.apiKey) return '';
        const exec = dispatchEngine(wfEngine, {
          prompt,
          contextBlock,
          history: [],
          cwd: this.getBasePath(),
          settings: this.settings,
        });
        const res = await exec.promise;
        return res.reply || '';
      },
      onRunCompleted: (record) => {
        const isErr = record.status === 'error';
        emitTaskDoneNotification({
          app: this.app,
          settings: this.settings,
          t: (k, vars) => this.t(k, vars),
          title: `Workflow · ${record.workflowId}`,
          isError: isErr,
          preview: record.summary,
          tag: `synapse-wf-${record.workflowId}`,
          onActivate: () => {
            if (record.outputPath) {
              const targetFile = this.app.vault.getAbstractFileByPath(record.outputPath);
              if (targetFile instanceof TFile) {
                void this.app.workspace.getLeaf(false).openFile(targetFile);
                return;
              }
            }
            void this.activateChatView();
          },
        });
        this.flashStatusBarDone(isErr);
      },
    });

    this.botGateway = new RemoteBotGateway({
      getSettings: () => this.settings,
      getLang: () => this.getResolvedLang(),
      privacy: this.privacy,
      executeTask: async (task: IncomingRemoteTask) => this.executeRemoteBotTask(task),
      onTaskFinished: (entry) => {
        const isErr = entry.status === 'error';
        emitTaskDoneNotification({
          app: this.app,
          settings: this.settings,
          t: (k, vars) => this.t(k, vars),
          title: this.t('gw_notify_done', {
            platform: entry.platform.toUpperCase(),
            bot: entry.botName,
          }),
          isError: isErr,
          preview: entry.summary,
          tag: `synapse-gw-${entry.platform}`,
          onActivate: () => void this.activateChatView(),
        });
        this.flashStatusBarDone(isErr);
      },
    });

    this.daemonClient = new SynapseDaemonClient({
      getDaemonUrl: () => this.settings.daemonUrl || '',
      getDaemonEntryCandidates: () => {
        const base = this.getBasePath();
        const pluginId = this.manifest?.id || 'synapse-bridge';
        const configDir = this.app.vault.configDir || '.obsidian';
        return base
          ? [
              path.join(base, configDir, 'plugins', pluginId, 'daemon.mjs'),
              path.join(base, configDir, 'plugins', 'synapse-bridge', 'daemon.mjs'),
              path.join(base, configDir, 'plugins', 'agent-task-bridge', 'daemon.mjs'),
              path.join(base, 'packages', 'agent-daemon', 'dist', 'daemon.mjs'),
            ]
          : [];
      },
    });
    this.daemonUnsubEvent = this.daemonClient.onEvent((ev) => this.handleDaemonEvent(ev));
    this.daemonUnsubState = this.daemonClient.onStateChange((state) => {
      this.refreshOpenViews();
      if (state === 'connected') {
        this.scheduleEditorContextSync();
      }
    });

    this.registerView(SYNAPSE_VIEW_TYPE, (leaf) => new SynapseChatView(leaf, this));

    this.addRibbonIcon('synapse-logo', 'Open Synapse Bridge', () => {
      void this.activateChatView();
    });

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass('ag-statusbar-item');
    this.statusBarEl.setAttribute('title', 'Synapse Bridge');
    this.statusBarEl.addEventListener('click', () => {
      if (this.statusBarDoneTimer) {
        clearTimeout(this.statusBarDoneTimer);
        this.statusBarDoneTimer = null;
      }
      this.updateStatusBar(false);
      void this.activateChatView();
    });
    this.updateStatusBar(false);

    /* Commands */
    this.addCommand({
      id: 'open-synapse-bridge',
      name: 'Open Synapse Bridge sidebar / 打开侧边栏',
      callback: () => void this.activateChatView(),
    });

    this.addCommand({
      id: 'open-onboarding-wizard',
      name: 'Run 3-step setup wizard / 运行 3 步引导向导',
      callback: () => new OnboardingModal(this.app, this).open(),
    });

    this.addCommand({
      id: 'open-time-machine',
      name: 'Open Time Machine snapshots / 打开时光机回滚',
      callback: () => new TimeMachineModal(this.app, this).open(),
    });

    this.addCommand({
      id: 'pin-active-note-to-memory',
      name: 'Pin active note to multi-agent memory / 置顶当前笔记至长期记忆',
      callback: () => void this.togglePinActiveNote(),
    });

    this.addCommand({
      id: 'compile-multi-agent-memory',
      name: 'Compile pinned notes to agent rules / 编译多 Agent 长期记忆规则',
      callback: () => void this.compilePinnedMemoryRule(true),
    });

    this.addCommand({
      id: 'send-selection-to-agent',
      name: 'Send selection to agent / 发送选中文本至智能体',
      editorCallback: (editor, view) => {
        const sel = editor.getSelection();
        if (!sel) {
          new Notice(this.t('notice_select_text_first'));
          return;
        }
        const selectionMeta: SelectionMeta = {
          filePath: view?.file?.path || '',
          from: editor.getCursor('from'),
          to: editor.getCursor('to'),
          originalText: sel,
        };
        void this.sendPromptToSidebar(
          `请分析以下选中内容并给出清晰建议：\n\n> ${sel.replace(/\n/g, '\n> ')}`,
          { selectionMeta }
        );
      },
    });

    this.addCommand({
      id: 'insert-synapse-task-card',
      name: 'Insert interactive task card / 插入交互式任务卡片模板',
      editorCallback: (editor) => {
        const id = `task-${Date.now().toString(36).slice(-5)}`;
        const snippet = [
          '```synapse-task',
          `id: ${id}`,
          'title: 任务名称',
          'prompt: 描述希望智能体基于当前知识库执行的具体指令',
          'auto_writeback: true',
          '```',
          '',
          `<!-- SYNAPSE_RESULT_START:${id} -->`,
          `<!-- SYNAPSE_RESULT_END:${id} -->`,
          '',
        ].join('\n');
        editor.replaceSelection(snippet);
      },
    });

    this.addCommand({
      id: 'batch-sync-vault-artifacts',
      name: 'Batch import vault artifacts (MOC) / 批量沉淀当前项目产出文档',
      callback: () => void this.batchSyncVaultArtifacts(),
    });

    this.addCommand({
      id: 'deploy-bridge-skill',
      name: 'Deploy synapse-bridge SKILL.md / 一键部署协议技能',
      callback: () => void this.deployBridgeSkill(),
    });

    this.addCommand({
      id: 'open-knowledge-hub',
      name: 'Open Knowledge Hub (Search, MCP, .enex, Notion) / 打开跨平台知识中枢',
      callback: () => this.openConnectorModal('mcp'),
    });

    this.addCommand({
      id: 'rebuild-search-index',
      name: 'Rebuild local hybrid search index / 重建本地混合检索引擎',
      callback: async () => {
        const res = await this.searchIndex.rebuildOrSync(true);
        new Notice(`Indexed ${res.total} note(s)`);
      },
    });

    this.addCommand({
      id: 'publish-note-to-notion',
      name: 'Publish active note to Notion (Diff) / 将当前笔记发布至 Notion',
      callback: () => void this.publishActiveNoteToNotionWithDiff(),
    });

    this.addCommand({
      id: 'open-vault-workflows',
      name: 'Open Vault Workflow Automation / 打开自动化工作流模板库',
      callback: () => this.openWorkflowModal(),
    });

    this.addCommand({
      id: 'open-feishu-reading-hub',
      name: 'Open Feishu & WeRead/Flomo Hub / 打开飞书与微信读书同步',
      callback: () => this.openConnectorModal('feishu'),
    });

    this.addCommand({
      id: 'publish-note-to-feishu',
      name: 'Publish active note to Feishu Docx (Diff) / 将当前笔记发布至飞书文档',
      callback: () => void this.publishActiveNoteToFeishuWithDiff(),
    });

    this.addCommand({
      id: 'sync-plugin-to-all-vaults',
      name: 'Sync Synapse Bridge to all Obsidian vaults / 一键同步安装插件到全部 Obsidian 仓库',
      callback: () => {
        const res = this.syncPluginAcrossAllVaults(true);
        const okCount = res.filter((r) => r.installed).length;
        new Notice(this.t('set_multivault_done', { ok: okCount }));
      },
    });

    this.addCommand({
      id: 'toggle-voice-input',
      name: 'Toggle voice dictation (auto-transcribe) / 开启或停止语音输入（自动转文字）',
      callback: async () => {
        const view = await this.activateChatView();
        if (view) await view.toggleVoiceCapture();
      },
    });

    this.addCommand({
      id: 'manage-synapse-bots',
      name: 'Manage Specialist Bots / 管理专职小助手',
      callback: () => this.openBotManagerModal(),
    });

    this.addCommand({
      id: 'open-remote-bot-gateway',
      name: 'Open Remote IM Bot Gateway (Feishu / Slack / WeCom) / 打开远程 IM 机器人网关',
      callback: () => this.openConnectorModal('bots'),
    });

    this.addCommand({
      id: 'connect-synapse-daemon',
      name: 'Connect or launch Synapse Agent Daemon / 连接或启动本地 Daemon 服务',
      callback: async () => {
        const ok = await this.connectOrLaunchDaemon(true);
        const isEn = this.getResolvedLang() === 'en';
        new Notice(
          ok
            ? isEn
              ? 'Connected to Synapse Agent Daemon'
              : '已连接到 Synapse Agent Daemon'
            : isEn
            ? 'Daemon unavailable; staying in local offline mode'
            : 'Daemon 暂未就绪，继续使用本地离线模式'
        );
      },
    });

    /* Editor Context Sync to Daemon */
    this.registerEvent(
      this.app.workspace.on('active-leaf-change', () => {
        this.scheduleEditorContextSync();
      })
    );
    this.registerEvent(
      this.app.workspace.on('file-open', () => {
        this.scheduleEditorContextSync();
      })
    );

    /* File Explorer Context Menu */
    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (!(file instanceof TFile) || file.extension !== 'md') return;
        const pinned = isNotePinnedSync(this.app, file);
        const isPrivate = this.privacy.isFileBlocked(file);
        menu.addSeparator();
        menu.addItem((item) => {
          item
            .setTitle(pinned ? this.t('menu_unpin') : this.t('menu_pin'))
            .setIcon('synapse-logo')
            .onClick(() => void this.setNotePinned(file, !pinned));
        });
        menu.addItem((item) => {
          item
            .setTitle(isPrivate ? this.t('menu_private_remove') : this.t('menu_private_add'))
            .setIcon('shield')
            .onClick(async () => {
              await this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
                if (isPrivate) delete fm.private;
                else fm.private = true;
              });
              new Notice(
                isPrivate
                  ? this.t('notice_private_removed', { name: file.basename })
                  : this.t('notice_private_added', { name: file.basename })
              );
              this.refreshOpenViews();
            });
        });
      })
    );

    /* Auto-Recompile Multi-Agent Memory on Modify / Delete / Rename */
    const scheduleMemoryRecompile = () => {
      if (!this.settings.autoCompileMemory) return;
      if (this.memoryDebounceTimer) clearTimeout(this.memoryDebounceTimer);
      this.memoryDebounceTimer = setTimeout(() => {
        void this.compilePinnedMemoryRule(false).then(() => this.refreshOpenViews());
      }, 1500);
    };

    this.registerEvent(
      this.app.vault.on('modify', (file) => {
        if (!(file instanceof TFile) || file.extension !== 'md') return;
        if (this.settings.autoCompileMemory && isNotePinnedSync(this.app, file)) {
          scheduleMemoryRecompile();
        }
        if (this.indexDebounceTimer) clearTimeout(this.indexDebounceTimer);
        this.indexDebounceTimer = setTimeout(() => {
          void this.searchIndex.indexFile(toWorkspaceFile(file), true).then(() => this.searchIndex.save());
        }, 1200);
      })
    );
    this.registerEvent(
      this.app.vault.on('delete', (file) => {
        if (!(file instanceof TFile) || file.extension !== 'md') return;
        if (this.settings.autoCompileMemory) scheduleMemoryRecompile();
        this.searchIndex.removePath(file.path);
        this.searchIndex.save();
      })
    );
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        if (!(file instanceof TFile) || file.extension !== 'md') return;
        if (this.settings.autoCompileMemory && isNotePinnedSync(this.app, file)) {
          scheduleMemoryRecompile();
        }
        if (oldPath) this.searchIndex.removePath(oldPath);
        void this.searchIndex.indexFile(toWorkspaceFile(file), true).then(() => this.searchIndex.save());
      })
    );

    /* Editor Context Menu */
    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu, editor, view) => {
        const selection = editor.getSelection();
        if (!selection || !selection.trim()) return;

        const selectionMeta: SelectionMeta = {
          filePath: view?.file?.path || '',
          from: editor.getCursor('from'),
          to: editor.getCursor('to'),
          originalText: selection,
        };

        menu.addSeparator();
        menu.addItem((item) => {
          item
            .setTitle(this.t('menu_analyze_sel'))
            .setIcon('synapse-logo')
            .onClick(
              () =>
                void this.sendPromptToSidebar(
                  `请分析以下选中段落，提炼要点并给出改进建议：\n\n${selection}`,
                  { selectionMeta }
                )
            );
        });
        menu.addItem((item) => {
          item
            .setTitle(this.t('menu_polish_sel'))
            .setIcon('pen-line')
            .onClick(
              () =>
                void this.sendPromptToSidebar(
                  `请保持原意，将以下文本润色得更加自然、精炼、逻辑清晰。直接输出改写后的正文（不要添加额外开场白或代码块包裹，以便直接进行 Diff 对比替换）：\n\n${selection}`,
                  { selectionMeta }
                )
            );
        });
        menu.addItem((item) => {
          item
            .setTitle(this.t('menu_todos_sel'))
            .setIcon('check-square')
            .onClick(
              () =>
                void this.sendPromptToSidebar(
                  `请从以下文本中提取所有可执行的行动项，以 Obsidian 任务列表（- [ ]）格式输出：\n\n${selection}`,
                  { selectionMeta }
                )
            );
        });
      })
    );

    this.addSettingTab(new SynapseSettingTab(this.app, this));

    /* Interactive Task Cards (supports both synapse-task and legacy antigravity-task) */
    const registerCardLang = (lang: string) => {
      this.registerMarkdownCodeBlockProcessor(lang, (source, el, ctx) => {
        const cfg: TaskCardConfig = {
          id: '',
          title: '',
          prompt: '',
          auto_writeback: true,
          mode: '',
        };
        let currentKey = '';
        source.split(/\r?\n/).forEach((line) => {
          const m = line.match(/^([a-zA-Z0-9_]+)\s*:\s*(.*)$/);
          if (m && Object.prototype.hasOwnProperty.call(cfg, m[1].toLowerCase())) {
            currentKey = m[1].toLowerCase();
            const val = m[2].trim();
            if (currentKey === 'auto_writeback') {
              cfg.auto_writeback = val.toLowerCase() !== 'false';
            } else if (currentKey === 'mode') {
              cfg.mode = val as EngineMode | '';
            } else if (currentKey === 'id') {
              cfg.id = val;
            } else if (currentKey === 'title') {
              cfg.title = val;
            } else if (currentKey === 'prompt') {
              cfg.prompt = val;
            }
          } else if (currentKey === 'prompt' && line.trim()) {
            cfg.prompt += `\n${line.trim()}`;
          }
        });

        if (!cfg.id) cfg.id = `task_${Math.random().toString(36).slice(2, 8)}`;
        if (!cfg.title) cfg.title = cfg.id;
        if (!cfg.prompt) cfg.prompt = `执行任务「${cfg.title}」(${cfg.id})`;

        this.renderTaskCard(el, cfg, ctx);
      });
    };
    registerCardLang('synapse-task');
    registerCardLang('antigravity-task');

    this.registerMarkdownPostProcessor((element, ctx) => {
      element.querySelectorAll('.agent-task-action').forEach((el) => {
        const htmlEl = el as HTMLElement;
        const id = htmlEl.getAttribute('data-task-id') || `task_${Date.now()}`;
        const title = htmlEl.getAttribute('data-task-name') || id;
        this.renderTaskCard(
          htmlEl,
          { id, title, prompt: `执行任务「${title}」(${id})`, auto_writeback: true },
          ctx
        );
      });
    });

    this.configureAutoRadar();
    this.workflowScheduler.start(60_000);
    if (
      this.settings.botGateway.feishuEnabled ||
      this.settings.botGateway.slackEnabled ||
      this.settings.botGateway.wecomEnabled
    ) {
      void this.botGateway.start();
    }
    if (this.settings.daemonAutoStart) {
      this.startNativeDaemon(true);
    }

    // Non-blocking thin-client connection to local agent-daemon in desktop UI or when explicit daemonUrl is set
    const isDesktopUi = typeof window !== 'undefined' && typeof document !== 'undefined';
    const hasExplicitDaemonUrl = Boolean((this.settings.daemonUrl || '').trim());
    if (this.settings.preferDaemonTransport !== false && (isDesktopUi || hasExplicitDaemonUrl)) {
      void this.connectOrLaunchDaemon(false);
    }

    // Show 3-step onboarding wizard once on fresh install (only when workspace layout is ready)
    if (!this.settings.onboardingCompleted && typeof this.app.workspace.onLayoutReady === 'function') {
      this.app.workspace.onLayoutReady(() => {
        if (!this.settings.onboardingCompleted) {
          new OnboardingModal(this.app, this).open();
        }
      });
    }
  }

  onunload(): void {
    this.app.workspace.getLeavesOfType(SYNAPSE_VIEW_TYPE).forEach((leaf) => {
      const view = leaf.view as SynapseChatView | undefined;
      view?.prepareForUnload();
    });
    this.nativeDaemon?.stop();
    this.workflowScheduler?.stop();
    this.botGateway?.stop();
    if (this.editorContextSyncTimer) {
      clearTimeout(this.editorContextSyncTimer);
      this.editorContextSyncTimer = null;
    }
    this.daemonUnsubEvent?.();
    this.daemonUnsubEvent = null;
    this.daemonUnsubState?.();
    this.daemonUnsubState = null;
    this.daemonClient?.disconnect();
    this.openProposalModalIds.clear();
    if (this.radarTimer) {
      clearInterval(this.radarTimer);
      this.radarTimer = null;
    }
    if (this.memoryDebounceTimer) {
      clearTimeout(this.memoryDebounceTimer);
      this.memoryDebounceTimer = null;
    }
    if (this.indexDebounceTimer) {
      clearTimeout(this.indexDebounceTimer);
      this.indexDebounceTimer = null;
    }
    if (this.statusBarDoneTimer) {
      clearTimeout(this.statusBarDoneTimer);
      this.statusBarDoneTimer = null;
    }
  }

  /* ---------- Memory Helpers ---------- */

  async setNotePinned(file: TFile | WorkspaceFile | string, pinned: boolean): Promise<void> {
    const relPath = typeof file === 'string' ? file : file.path;
    const baseName =
      typeof file === 'string'
        ? path.posix.basename(relPath, path.posix.extname(relPath))
        : file.basename;
    await this.memoryCompiler.setNotePinned(relPath, pinned);
    setTimeout(() => {
      void this.compilePinnedMemoryRule(false).then(() => this.refreshOpenViews());
    }, 350);
    new Notice(
      pinned
        ? this.t('notice_pinned', { name: baseName })
        : this.t('notice_unpinned', { name: baseName })
    );
  }

  async togglePinActiveNote(): Promise<void> {
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== 'md') {
      new Notice(this.t('notice_open_md_first'));
      return;
    }
    const pinned = await this.memoryCompiler.isNotePinned(active.path);
    await this.setNotePinned(active, !pinned);
  }

  async compilePinnedMemoryRule(showToast = false): Promise<void> {
    const res = await this.memoryCompiler.compile();
    if (!showToast) return;
    if (res.included === 0 && res.truncatedCount === 0) {
      new Notice(this.t('notice_compiled_empty'));
      return;
    }
    const kb = (res.totalBytes / 1024).toFixed(1);
    const targetsStr = res.writtenTargets.join(', ') || 'none';
    const isEn = this.getResolvedLang() === 'en';
    const skipped =
      res.skippedPrivate > 0
        ? isEn
          ? ` (${res.skippedPrivate} private skipped)`
          : `（隐私屏蔽 ${res.skippedPrivate} 篇）`
        : '';
    new Notice(this.t('notice_compiled_ok', { n: res.included, kb, targets: targetsStr, skipped }));
  }

  /* ---------- Live Brain Radar ---------- */

  configureAutoRadar(): void {
    if (this.radarTimer) {
      clearInterval(this.radarTimer);
      this.radarTimer = null;
    }
    if (!this.settings.autoRadarSync) return;

    void this.scanWorkspaceArtifacts(true);
    this.radarTimer = setInterval(() => {
      void this.scanWorkspaceArtifacts(false);
    }, 12000);
  }

  async scanWorkspaceArtifacts(isBaseline: boolean): Promise<void> {
    const { error, sessions } = await this.sessionStore.getConversations(30);
    if (error || !sessions) return;

    const vaultBasePath = this.getBasePath();
    const matched = sessions.filter(
      (item) =>
        item.artifacts &&
        item.artifacts.length > 0 &&
        this.sessionStore.sessionBelongsToVault(item, vaultBasePath)
    );

    let importedNew = 0;
    for (const s of matched) {
      for (const art of s.artifacts) {
        try {
          const stat = fs.statSync(art.path);
          const mtime = stat.mtimeMs;
          const prev = this.radarKnownArtifacts.get(art.path);
          this.radarKnownArtifacts.set(art.path, mtime);
          if (!isBaseline && (prev === undefined || mtime > prev)) {
            await this.importArtifactToVault(art.path, s.conversation_id, s.title, false);
            importedNew += 1;
            new Notice(this.t('notice_radar_imported', { name: art.name }));
          }
        } catch {
          // ignore stat errors
        }
      }
    }
    if (importedNew > 0) this.refreshOpenViews();
  }

  /* ---------- Visual Diff & Merge (with Time Machine Snapshot) ---------- */

  findMarkdownViewForFile(targetPath?: string): MarkdownView | null {
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (activeView && activeView.editor && (!targetPath || activeView.file?.path === targetPath)) {
      return activeView;
    }
    const leaves = this.app.workspace.getLeavesOfType('markdown') || [];
    if (targetPath) {
      const exact = leaves.find(
        (l) => l.view instanceof MarkdownView && l.view.editor && l.view.file?.path === targetPath
      );
      if (exact) return exact.view as MarkdownView;
    }
    const activeFile = this.app.workspace.getActiveFile();
    if (activeFile) {
      const matchActive = leaves.find(
        (l) => l.view instanceof MarkdownView && l.view.editor && l.view.file?.path === activeFile.path
      );
      if (matchActive) return matchActive.view as MarkdownView;
    }
    if (!targetPath) {
      const anyMd = leaves.find((l) => l.view instanceof MarkdownView && l.view.editor);
      if (anyMd) return anyMd.view as MarkdownView;
    }
    return null;
  }

  async openDiffMerge(proposedText: string, selectionMeta: SelectionMeta | null): Promise<void> {
    const activeFile = this.app.workspace.getActiveFile();
    const targetPath = selectionMeta?.filePath || activeFile?.path || '';
    const targetView = this.findMarkdownViewForFile(targetPath);

    if (selectionMeta && selectionMeta.originalText && targetView && targetView.editor) {
      const cleanProposed = unwrapOuterMarkdownFence(proposedText, selectionMeta.originalText);
      const editor = targetView.editor;

      let applyFrom = selectionMeta.from;
      let applyTo = selectionMeta.to;
      let canApplyAtRange = true;
      if (typeof editor.getRange === 'function') {
        const currentSlice = editor.getRange(applyFrom, applyTo);
        if (currentSlice !== selectionMeta.originalText) {
          const fullDoc = typeof editor.getValue === 'function' ? editor.getValue() : '';
          const idx = fullDoc ? fullDoc.indexOf(selectionMeta.originalText) : -1;
          if (idx !== -1 && typeof editor.offsetToPos === 'function') {
            applyFrom = editor.offsetToPos(idx);
            applyTo = editor.offsetToPos(idx + selectionMeta.originalText.length);
          } else {
            canApplyAtRange = false;
          }
        }
      }

      if (!canApplyAtRange) {
        new Notice(this.t('notice_sel_changed'));
        return;
      }

      const filePath = targetView.file?.path || targetPath;
      new DiffReviewModal(this.app, this, {
        targetLabel: `${filePath || 'Active Note'} (Selection)`,
        oldText: selectionMeta.originalText,
        newText: cleanProposed,
        onApply: async () => {
          const snap = filePath
            ? this.timeMachine.captureSingleFileBeforeWrite(filePath, `Diff 替换选区: ${path.basename(filePath)}`)
            : null;
          editor.replaceRange(cleanProposed, applyFrom, applyTo);
          if (filePath && targetView.file) {
            await this.app.vault.modify(targetView.file, editor.getValue());
          }
          snap?.commit();
          new Notice(this.t('notice_diff_sel_applied'));
        },
      }).open();
      return;
    }

    if (activeFile && activeFile.extension === 'md') {
      const currentContent = await this.app.vault.read(activeFile);
      const cleanProposed = unwrapOuterMarkdownFence(proposedText, currentContent);
      new DiffReviewModal(this.app, this, {
        targetLabel: activeFile.path,
        oldText: currentContent,
        newText: cleanProposed,
        onApply: async () => {
          const snap = this.timeMachine.captureSingleFileBeforeWrite(
            activeFile.path,
            `Diff 合并笔记: ${activeFile.basename}`
          );
          await this.app.vault.modify(activeFile, cleanProposed);
          snap.commit();
          new Notice(this.t('notice_diff_note_applied', { name: activeFile.basename }));
        },
      }).open();
      return;
    }

    new Notice(this.t('notice_diff_open_md'));
  }

  /* ---------- Native Zero-Python Daemon & CLI Detection ---------- */

  startNativeDaemon(silent = false): void {
    this.nativeDaemon.start();
    if (!silent) {
      new Notice(this.t('notice_daemon_started', { backend: this.settings.daemonBackend }));
    }
  }

  stopNativeDaemon(silent = false): void {
    this.nativeDaemon.stop();
    if (!silent) new Notice(this.t('notice_daemon_stopped'));
  }

  detectBestDirectCli(): Exclude<EngineMode, 'fbp' | 'api'> | null {
    if (resolveAgyBinary(this.settings.agyBinaryPath)) return 'agy';
    if (resolveClaudeBinary(this.settings.claudeBinaryPath)) return 'claude';
    if (resolveCodexBinary(this.settings.codexBinaryPath)) return 'codex';
    return null;
  }

  /* ---------- Environment Diagnostics (Zero Python) ---------- */

  async runDiagnostics(): Promise<DiagnosticItem[]> {
    const results: DiagnosticItem[] = [];
    const env = getAugmentedEnv(this.settings.proxyUrl);
    const local = detectLocalEnvironment(this.settings);
    const isEn = this.getResolvedLang() === 'en';
    const missingLabel = isEn ? 'Not detected' : '未检测到';

    const probeVersion = (bin: string): Promise<string> =>
      new Promise((resolve) => {
        cp.execFile(bin, ['--version'], { env, timeout: 4000 }, (err, stdout) => {
          resolve(err ? 'installed' : (stdout || '').trim().split(/\r?\n/)[0] || 'installed');
        });
      });

    if (local.agyBin) {
      const v = await probeVersion(local.agyBin);
      results.push({ label: 'Antigravity CLI (agy)', status: 'ok', detail: `${v} (${local.agyBin})` });
    } else {
      results.push({ label: 'Antigravity CLI (agy)', status: 'warn', detail: missingLabel });
    }

    if (local.claudeBin) {
      const v = await probeVersion(local.claudeBin);
      results.push({ label: 'Claude Code CLI', status: 'ok', detail: `${v} (${local.claudeBin})` });
    } else {
      results.push({ label: 'Claude Code CLI', status: 'warn', detail: missingLabel });
    }

    if (local.codexBin) {
      const v = await probeVersion(local.codexBin);
      results.push({ label: 'OpenAI Codex CLI', status: 'ok', detail: `${v} (${local.codexBin})` });
    } else {
      results.push({ label: 'OpenAI Codex CLI', status: 'warn', detail: missingLabel });
    }

    const { error, sessions, readerUsed } = await this.sessionStore.getConversations(0);
    results.push({
      label: isEn ? 'Session store (zero-Python)' : '本地会话库（零 Python）',
      status: error ? 'warn' : 'ok',
      detail:
        error ||
        (isEn
          ? `Connected (${sessions.length} sessions · driver: ${readerUsed})`
          : `已连接 (共 ${sessions.length} 条反重力对话 · 驱动: ${readerUsed})`),
    });

    const { allowed, blockedPrivate } = await this.memoryCompiler.getPinnedMemoryFiles();
    const enabledTargets = Object.entries(this.settings.memoryTargets)
      .filter(([, on]) => on)
      .map(([k]) => k)
      .join(', ');
    results.push({
      label: isEn ? 'Multi-agent memory targets' : '多 Agent 记忆编译目标',
      status: enabledTargets ? 'ok' : 'warn',
      detail: isEn
        ? `${allowed.length} pinned · targets: ${enabledTargets || 'none'}${
            blockedPrivate.length > 0 ? ` · ${blockedPrivate.length} private excluded` : ''
          }`
        : `${allowed.length} 篇置顶 · 目标: ${enabledTargets || '无'}${
            blockedPrivate.length > 0 ? ` · 隐私排除 ${blockedPrivate.length} 篇` : ''
          }`,
    });

    results.push({
      label: isEn ? 'Privacy firewall & Time Machine' : '隐私围栏与时光机',
      status: this.settings.privacy.enabled ? 'ok' : 'warn',
      detail: isEn
        ? `${this.settings.privacy.enabled ? 'Enabled' : 'Disabled'} · ${
            this.timeMachine.listSnapshots().length
          } snapshot(s)`
        : `${this.settings.privacy.enabled ? '围栏已开启' : '围栏已关闭'} · 快照数 ${
            this.timeMachine.listSnapshots().length
          }`,
    });

    const apiPreset = resolveActiveApiProvider(this.settings);
    const apiNeedsKey = providerRequiresApiKey(this.settings);
    const apiReady = !apiNeedsKey || Boolean((this.settings.apiKey || '').trim());
    results.push({
      label: isEn ? 'API / domestic & local LLM' : 'API / 国产与本地模型',
      status: apiReady ? 'ok' : 'warn',
      detail: isEn
        ? `${apiPreset.shortEn} · ${this.settings.apiModel || apiPreset.defaultModel}${
            apiReady ? ' (ready)' : ' (API key missing)'
          }`
        : `${apiPreset.shortZh} · ${this.settings.apiModel || apiPreset.defaultModel}${
            apiReady ? '（已就绪）' : '（未填 API Key）'
          }`,
    });

    results.push({
      label: isEn ? 'Network proxy' : '网络代理继承',
      status: 'ok',
      detail: local.proxyDetected || (isEn ? 'Direct connection' : '直连（未检测到系统代理）'),
    });

    const skillPath = path.join(this.getBasePath(), '.agents', 'skills', 'synapse-bridge', 'SKILL.md');
    const legacySkill = path.join(
      this.getBasePath(),
      '.agents',
      'skills',
      'obsidian-bridge',
      'SKILL.md'
    );
    const hasSkill = fs.existsSync(skillPath) || fs.existsSync(legacySkill);
    results.push({
      label: isEn ? 'Protocol SKILL.md' : '协议 SKILL.md',
      status: hasSkill ? 'ok' : 'warn',
      detail: hasSkill
        ? isEn
          ? 'Deployed'
          : '已部署'
        : isEn
          ? 'Not deployed (deploy in Settings)'
          : '未部署（可在设置一键部署）',
    });

    const mcpScript = this.resolveMcpServerScriptPath();
    const mcpReady = fs.existsSync(mcpScript);
    results.push({
      label: isEn ? 'Hybrid Search & MCP Server' : '混合检索与标准 MCP Server',
      status: mcpReady ? 'ok' : 'warn',
      detail: isEn
        ? `${this.searchIndex.getDocumentCount()} indexed · MCP ${mcpReady ? 'ready' : 'not bundled'}`
        : `已索引 ${this.searchIndex.getDocumentCount()} 篇 · MCP ${mcpReady ? '已就绪' : '未找到可执行文件'}`,
    });

    const dInfo = this.daemonClient.getStatusInfo();
    results.push({
      label: isEn ? 'Synapse Agent Daemon' : 'Synapse Agent Daemon 引擎',
      status: dInfo.state === 'connected' ? 'ok' : 'warn',
      detail:
        dInfo.state === 'connected'
          ? isEn
            ? `Connected (${dInfo.baseUrl})`
            : `已连接（${dInfo.baseUrl}）`
          : isEn
          ? 'Offline (using local @synapse/agent-core fallback)'
          : '离线（自动使用本地 @synapse/agent-core 回退）',
    });

    return results;
  }

  /* ---------- Knowledge Hub, MCP Proposals, Evernote & Notion ---------- */

  openConnectorModal(initialTab: HubTabId = 'mcp'): void {
    new ConnectorModal(this.app, this, initialTab).open();
  }

  openBotManagerModal(onBotSelected?: (botId: string) => void): void {
    new BotManagerModal(this.app, this, onBotSelected).open();
  }

  async executeRemoteBotTask(task: IncomingRemoteTask): Promise<string> {
    const lang = this.getResolvedLang();
    const plan = resolveBotExecutionPlan(this.settings, task.bot, {}, {}, lang);
    const runMode: Exclude<EngineMode, 'fbp'> =
      plan.effectiveMode === 'fbp' ? this.detectBestDirectCli() || 'api' : plan.effectiveMode;
    if (
      runMode === 'api' &&
      providerRequiresApiKey(plan.effectiveSettings) &&
      !plan.effectiveSettings.apiKey
    ) {
      throw new Error(
        lang === 'en'
          ? 'API key required for remote gateway execution'
          : '远程网关调用 API 引擎前请先配置 API Key'
      );
    }

    const activeFile = this.app.workspace.getActiveFile();
    const ctx = await collectNoteContext(this.workspaceAdapter, this.privacy, {
      activeFile: activeFile ? toWorkspaceFile(activeFile) : null,
      includeActive: plan.includeActive,
      extraFiles: [],
      includeOneHopGraph: plan.includeGraph,
      maxChars: plan.effectiveSettings.maxNoteContextChars,
      searchIndex: plan.useAutoRag ? this.searchIndex : undefined,
      autoRagQuery: plan.useAutoRag ? task.cleanPrompt : undefined,
      autoRagTopK: plan.effectiveSettings.autoRagTopK,
      scopeFolders: plan.scopeFolders,
    });

    const memoryBlock =
      this.settings.injectPinnedMemoryInPrompt !== false
        ? await this.memoryCompiler.buildPromptMemoryContext()
        : '';

    const combinedContext = [plan.systemInstructionPrefix, memoryBlock, ctx.contextBlock]
      .filter(Boolean)
      .join('\n\n');
    const cleanPrompt = this.privacy.sanitizeText(task.cleanPrompt);
    const capture = this.timeMachine.beginCapture(`im-${task.platform}: ${cleanPrompt.slice(0, 28)}`);
    capture.recordBefore(ctx.attachedPaths);

    try {
      const exec = dispatchEngine(runMode, {
        prompt: cleanPrompt,
        contextBlock: combinedContext,
        history: [],
        cwd: this.getBasePath(),
        settings: plan.effectiveSettings,
      });
      const res = await exec.promise;
      return res.reply || '';
    } finally {
      capture.commit();
    }
  }

  resolveMcpServerScriptPath(): string {
    const base = this.getBasePath();
    const pluginId = this.manifest?.id || 'synapse-bridge';
    const candidates = [
      path.join(base, '.obsidian', 'plugins', pluginId, 'synapse-mcp.mjs'),
      path.join(base, '.obsidian', 'plugins', 'synapse-bridge', 'synapse-mcp.mjs'),
      path.join(base, '.obsidian', 'plugins', 'agent-task-bridge', 'synapse-mcp.mjs'),
      path.join(base, 'synapse-bridge', 'mcp-server', 'dist', 'synapse-mcp.mjs'),
      path.join(base, 'mcp-server', 'dist', 'synapse-mcp.mjs'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return candidates[0];
  }

  async reviewMcpProposal(
    proposal: McpEditProposal,
    options?: { fromDaemon?: boolean }
  ): Promise<void> {
    const cleanRel = proposal.targetPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (this.privacy.isPathBlocked(cleanRel)) {
      new Notice(this.t('drop_blocked'));
      return;
    }
    const existingFile = this.app.vault.getAbstractFileByPath(cleanRel);
    const oldText = existingFile instanceof TFile ? await this.app.vault.read(existingFile) : '';

    if (this.openProposalModalIds.has(proposal.id)) return;
    this.openProposalModalIds.add(proposal.id);

    const modal = new DiffReviewModal(this.app, this, {
      targetLabel: `${options?.fromDaemon ? 'Daemon' : 'MCP'} (${proposal.agentName}): ${cleanRel}`,
      oldText,
      newText: proposal.proposedContent,
      onApply: async () => {
        this.openProposalModalIds.delete(proposal.id);
        if (options?.fromDaemon && this.daemonClient.isConnected()) {
          try {
            await this.daemonClient.resolveProposal(proposal.id, 'apply', proposal.proposedContent);
            this.mcpProposals.markStatus(proposal.id, 'applied');
            this.refreshOpenViews();
            new Notice(this.t('notice_diff_note_applied', { name: path.basename(cleanRel) }));
            return;
          } catch {
            // Fall through to local TimeMachine-protected apply if daemon disappeared
          }
        }
        const snap = this.timeMachine.captureSingleFileBeforeWrite(
          cleanRel,
          `MCP Edit: ${path.basename(cleanRel)}`
        );
        await this.ensureVaultFolder(path.dirname(cleanRel) === '.' ? '' : path.dirname(cleanRel));
        if (existingFile instanceof TFile) {
          await this.app.vault.modify(existingFile, proposal.proposedContent);
        } else {
          await this.app.vault.create(cleanRel, proposal.proposedContent);
        }
        snap.commit([cleanRel]);
        this.mcpProposals.markStatus(proposal.id, 'applied');
        this.refreshOpenViews();
        new Notice(this.t('notice_diff_note_applied', { name: path.basename(cleanRel) }));
      },
    });
    const origOnClose = typeof modal.onClose === 'function' ? modal.onClose.bind(modal) : null;
    modal.onClose = () => {
      this.openProposalModalIds.delete(proposal.id);
      origOnClose?.();
    };
    modal.open();
  }

  async dismissMcpProposal(proposalId: string): Promise<void> {
    this.mcpProposals.markStatus(proposalId, 'dismissed');
    if (this.daemonClient.isConnected()) {
      await this.daemonClient.resolveProposal(proposalId, 'dismiss').catch(() => undefined);
    }
  }

  async runEnexImport(
    enexFilePath: string,
    overrides: Partial<EnexImportOptions> = {}
  ): Promise<EnexImportResult> {
    const washEngine: Exclude<EngineMode, 'fbp'> =
      this.settings.engineMode === 'fbp'
        ? this.detectBestDirectCli() || 'api'
        : this.settings.engineMode;

    const result = await importEnexToVault(this.workspaceAdapter, enexFilePath, {
      targetFolder: overrides.targetFolder || this.settings.evernoteTargetFolder || 'Synapse/Evernote',
      attachmentsFolder:
        overrides.attachmentsFolder || `${this.settings.archiveFolder || 'Synapse'}/Attachments/Evernote`,
      aiWash: overrides.aiWash ?? this.settings.evernoteAiWash,
      suggestCandidateLinks: async (title, body) => {
        const hits = await this.searchIndex.search(`${title} ${body.slice(0, 300)}`, 5);
        return hits.map((h) => h.title);
      },
      washNoteFn:
        overrides.washNoteFn ||
        (async ({ title, markdown, tags, candidateLinks }) => {
          const washPrompt = [
            `Clean up this imported Evernote note titled "${title}" into crisp Obsidian Markdown.`,
            'Preserve every technical detail, fact, URL, and attachment link (![[...]]) accurately.',
            'Add a concise 2-3 line `> [!summary]` callout at the top, normalize checklist items (- [ ]), and naturally link relevant concepts with [[wikilinks]] when appropriate.',
            tags.length ? `Tags: ${tags.join(', ')}` : '',
            candidateLinks.length ? `Related vault notes you can link with [[...]]: ${candidateLinks.join(', ')}` : '',
            'Return ONLY the cleaned Markdown body without outer code fences.',
            '',
            markdown.slice(0, 10000),
          ]
            .filter(Boolean)
            .join('\n');

          const exec = dispatchEngine(washEngine, {
            prompt: washPrompt,
            contextBlock: '',
            history: [],
            cwd: this.getBasePath(),
            settings: this.settings,
          });
          const res = await exec.promise;
          return unwrapOuterMarkdownFence(res.reply, markdown);
        }),
      onProgress: overrides.onProgress,
    });

    for (const rel of result.createdPaths) {
      const af = this.app.vault.getAbstractFileByPath(rel);
      if (af instanceof TFile) {
        await this.searchIndex.indexFile(toWorkspaceFile(af), true);
      }
    }
    this.searchIndex.save();
    return result;
  }

  createNotionClient(): NotionBridgeClient {
    return new NotionBridgeClient({
      token: this.settings.notionToken,
      apiBaseUrl: this.settings.notionApiBaseUrl,
      httpAdapter: this.httpAdapter,
    });
  }

  async pullNotionTarget(target: NotionTargetItem): Promise<NotionSyncResult> {
    const client = this.createNotionClient();
    return pullNotionTargetToVault(
      this.workspaceAdapter,
      client,
      target,
      this.settings.notionTargetFolder,
      (file) => this.searchIndex.indexFile(file, true).then(() => this.searchIndex.save())
    );
  }

  async publishActiveNoteToNotionWithDiff(notionPageIdOverride?: string): Promise<void> {
    if (!this.settings.notionToken) {
      new Notice(this.t('notion_need_token'));
      return;
    }
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== 'md') {
      new Notice(this.t('notice_open_md_first'));
      return;
    }
    const fm = this.app.metadataCache.getFileCache(active)?.frontmatter;
    const pageId = (
      notionPageIdOverride ||
      (fm && typeof fm.notion_id === 'string' ? fm.notion_id : '')
    ).trim();
    if (!pageId) {
      new Notice(this.t('notion_page_id_ph'));
      return;
    }

    const rawLocal = await this.app.vault.read(active);
    const localBody = extractNoteMetaFromMarkdown(rawLocal).bodyWithoutFrontmatter.trim();
    const client = this.createNotionClient();
    const remote = await client.fetchPageMarkdown(pageId);

    new DiffReviewModal(this.app, this, {
      targetLabel: `Notion: ${remote.title} (${pageId.slice(0, 8)})`,
      oldText: remote.markdown,
      newText: localBody,
      onApply: async () => {
        await client.overwritePageBlocks(pageId, localBody, active.basename);
        const snap = this.timeMachine.captureSingleFileBeforeWrite(
          active.path,
          `Notion sync meta: ${active.basename}`
        );
        await this.app.fileManager.processFrontMatter(active, (meta: Record<string, unknown>) => {
          meta.notion_id = pageId;
          meta.notion_synced_at = new Date().toISOString();
        });
        snap.commit();
        new Notice(this.t('notion_published_toast'));
      },
    }).open();
  }

  openWorkflowModal(): void {
    new WorkflowModal(this.app, this).open();
  }

  createFeishuClient(): FeishuBridgeClient {
    const key = `${this.settings.feishuAppId}|${this.settings.feishuAppSecret}|${this.settings.feishuApiBaseUrl}`;
    if (!this.cachedFeishuClient || this.cachedFeishuKey !== key) {
      this.cachedFeishuClient = new FeishuBridgeClient({
        appId: this.settings.feishuAppId,
        appSecret: this.settings.feishuAppSecret,
        apiBaseUrl: this.settings.feishuApiBaseUrl,
        httpAdapter: this.httpAdapter,
      });
      this.cachedFeishuKey = key;
    }
    return this.cachedFeishuClient;
  }

  async pullFeishuTargets(targets: FeishuTargetItem[]): Promise<FeishuSyncResult> {
    if (!this.licenseManager.hasFeature('cloud_sync')) {
      throw new Error(this.t('pro_gate_hint'));
    }
    const client = this.createFeishuClient();
    const pendingSnaps = new Map<string, ReturnType<TimeMachine['captureSingleFileBeforeWrite']>>();
    const res = await syncFeishuTargetsToVault(
      this.workspaceAdapter,
      client,
      targets,
      this.settings.feishuTargetFolder,
      {
        onBeforeModify: (file) => {
          pendingSnaps.set(
            file.path,
            this.timeMachine.captureSingleFileBeforeWrite(file.path, `Feishu pull: ${file.basename}`)
          );
        },
        onImportedFile: async (file) => {
          pendingSnaps.get(file.path)?.commit([file.path]);
          pendingSnaps.delete(file.path);
          await this.searchIndex.indexFile(file, true);
        },
      }
    );
    this.searchIndex.save();
    return res;
  }

  async publishActiveNoteToFeishuWithDiff(docIdOrUrlOverride?: string): Promise<void> {
    if (!this.licenseManager.hasFeature('cloud_sync')) {
      new Notice(this.t('pro_gate_hint'));
      return;
    }
    if (!this.settings.feishuAppId || !this.settings.feishuAppSecret) {
      new Notice(this.t('feishu_need_creds'));
      return;
    }
    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== 'md') {
      new Notice(this.t('notice_open_md_first'));
      return;
    }
    const fm = this.app.metadataCache.getFileCache(active)?.frontmatter;
    const rawOverride = (docIdOrUrlOverride || '').trim();
    const parsedOverride = rawOverride ? parseFeishuReference(rawOverride) : null;
    const client = this.createFeishuClient();
    let docId =
      parsedOverride?.kind === 'docx'
        ? parsedOverride.token
        : parsedOverride?.kind === 'wiki'
        ? (await client.resolveWikiNode(parsedOverride.token)).token
        : rawOverride || (fm && typeof fm.feishu_doc_id === 'string' ? fm.feishu_doc_id : '');
    docId = docId.trim();

    if (!docId) {
      new Notice(this.t('feishu_doc_id_ph'));
      return;
    }

    const rawLocal = await this.app.vault.read(active);
    const localBody = extractNoteMetaFromMarkdown(rawLocal).bodyWithoutFrontmatter.trim();
    const remote = await client.fetchDocumentMarkdown(docId);

    new DiffReviewModal(this.app, this, {
      targetLabel: `Feishu: ${remote.meta.title} (${docId.slice(0, 8)})`,
      oldText: remote.markdown,
      newText: localBody,
      onApply: async () => {
        const res = await client.overwriteDocxBlocks(docId, localBody);
        const snap = this.timeMachine.captureSingleFileBeforeWrite(
          active.path,
          `Feishu sync meta: ${active.basename}`
        );
        await this.app.fileManager.processFrontMatter(active, (meta: Record<string, unknown>) => {
          meta.feishu_doc_id = docId;
          meta.feishu_revision = res.revisionId;
          meta.feishu_synced_at = new Date().toISOString();
        });
        snap.commit([active.path]);
        new Notice(this.t('feishu_published_toast'));
      },
    }).open();
  }

  async importReadingContent(
    source: 'weread' | 'flomo',
    rawText: string,
    fallbackTitle?: string
  ): Promise<ReadingImportResult> {
    if (!this.licenseManager.hasFeature('reading_importers')) {
      throw new Error(this.t('pro_gate_hint'));
    }
    const targetFolder = this.settings.readingTargetFolder || 'Synapse/Reading';
    const pendingSnaps = new Map<string, ReturnType<TimeMachine['captureSingleFileBeforeWrite']>>();
    const opts = {
      fallbackTitle,
      onBeforeModify: (file: WorkspaceFile) => {
        pendingSnaps.set(
          file.path,
          this.timeMachine.captureSingleFileBeforeWrite(file.path, `${source} import: ${file.basename}`)
        );
      },
      onImportedFile: async (file: WorkspaceFile) => {
        pendingSnaps.get(file.path)?.commit([file.path]);
        pendingSnaps.delete(file.path);
        await this.searchIndex.indexFile(file, true);
      },
    };
    const res =
      source === 'weread'
        ? await importWeReadNotes(this.workspaceAdapter, rawText, targetFolder, opts)
        : await importFlomoNotes(this.workspaceAdapter, rawText, targetFolder, opts);
    this.searchIndex.save();
    return res;
  }

  /* ---------- Interactive Task Cards ---------- */

  renderTaskCard(
    containerEl: HTMLElement,
    cfg: TaskCardConfig,
    ctx: MarkdownPostProcessorContext | { sourcePath?: string }
  ): void {
    containerEl.empty();
    const card = containerEl.createDiv({ cls: 'ag-task-card' });

    const head = card.createDiv({ cls: 'ag-task-head' });
    const titleWrap = head.createDiv({ cls: 'ag-task-title-wrap' });
    setIcon(titleWrap.createSpan({ cls: 'ag-task-logo' }), 'synapse-logo');
    titleWrap.createSpan({ cls: 'ag-task-title', text: stripEmoji(cfg.title) });

    const badge = head.createSpan({ cls: 'ag-task-badge', text: this.t('task_pending') });

    if (cfg.prompt && cfg.prompt !== `执行任务「${cfg.title}」(${cfg.id})`) {
      card.createDiv({ cls: 'ag-task-prompt', text: stripEmoji(cfg.prompt) });
    }

    const foot = card.createDiv({ cls: 'ag-task-foot' });
    foot.createSpan({ cls: 'ag-task-id', text: cfg.id });

    const btn = foot.createEl('button', { cls: 'ag-task-run-btn' });
    const btnIcon = btn.createSpan();
    setIcon(btnIcon, 'play');
    const btnLabel = btn.createSpan({ text: this.t('task_run_btn') });

    btn.addEventListener('click', async () => {
      const view = await this.activateChatView();
      if (!view) return;
      if (view.isBusy) {
        new Notice('A request is already running. Wait or click Stop.');
        return;
      }

      btn.disabled = true;
      btn.removeClass('is-done', 'is-error');
      btn.addClass('is-loading');
      setIcon(btnIcon, 'loader-2');
      btnLabel.textContent = `${this.t('task_running')}...`;
      badge.className = 'ag-task-badge is-running';
      badge.textContent = this.t('task_running');

      await view.sendMessage(cfg.prompt, {
        taskId: cfg.id,
        taskTitle: cfg.title,
        targetNote: ctx?.sourcePath || '',
        forceMode: cfg.mode || undefined,
        onComplete: async (replyText) => {
          btn.disabled = false;
          btn.removeClass('is-loading');
          btn.addClass('is-done');
          setIcon(btnIcon, 'check');
          btnLabel.textContent = this.t('task_rerun_btn');
          badge.className = 'ag-task-badge is-done';
          badge.textContent = this.t('task_done');

          if (cfg.auto_writeback && ctx?.sourcePath) {
            await this.writeTaskResultToNote(ctx.sourcePath, cfg.id, cfg.title, replyText);
          }
        },
        onError: () => {
          btn.disabled = false;
          btn.removeClass('is-loading');
          btn.addClass('is-error');
          setIcon(btnIcon, 'alert-circle');
          btnLabel.textContent = this.t('task_retry_btn');
          badge.className = 'ag-task-badge is-error';
          badge.textContent = this.t('task_error');
        },
      });
    });
  }

  async writeTaskResultToNote(
    notePath: string,
    taskId: string,
    taskTitle: string,
    replyText: string
  ): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(notePath);
    if (!(file instanceof TFile)) return;

    const snap = this.timeMachine.captureSingleFileBeforeWrite(
      file.path,
      `任务回写: ${taskTitle}`
    );

    let content = await this.app.vault.read(file);
    const nowStr = new Date().toLocaleString();
    const quotedReply = stripEmoji(replyText)
      .split('\n')
      .map((l) => `> ${l}`)
      .join('\n');

    const block = [
      `<!-- SYNAPSE_RESULT_START:${taskId} -->`,
      `> [!check] ${stripEmoji(taskTitle)} (${nowStr})`,
      quotedReply,
      `<!-- SYNAPSE_RESULT_END:${taskId} -->`,
    ].join('\n');

    const escapedId = escapeRegExp(taskId);
    const synRe = new RegExp(
      `<!-- SYNAPSE_RESULT_START:${escapedId} -->[\\s\\S]*?<!-- SYNAPSE_RESULT_END:${escapedId} -->`,
      'g'
    );
    const agRe = new RegExp(
      `<!-- ANTIGRAVITY_RESULT_START:${escapedId} -->[\\s\\S]*?<!-- ANTIGRAVITY_RESULT_END:${escapedId} -->`,
      'g'
    );
    const legacyRe = new RegExp(
      `<!-- TASK_RESULT_START:${escapedId} -->[\\s\\S]*?<!-- TASK_RESULT_END:${escapedId} -->`,
      'g'
    );

    if (synRe.test(content)) content = content.replace(synRe, () => block);
    else if (agRe.test(content)) content = content.replace(agRe, () => block);
    else if (legacyRe.test(content)) content = content.replace(legacyRe, () => block);
    else content = `${content.trimEnd()}\n\n${block}\n`;

    await this.app.vault.modify(file, content);
    snap.commit();
  }

  /* ---------- FBP I/O ---------- */

  getBridgePaths(): BridgePaths {
    const basePath = this.getBasePath();
    const relDir = (this.settings.bridgeDir || '_synapse_bridge').replace(/^\/+|\/+$/g, '');
    const absDir = path.join(basePath, relDir);
    return {
      relDir,
      absDir,
      relInbox: `${relDir}/inbox.md`,
      relOutbox: `${relDir}/outbox.md`,
      absInbox: path.join(absDir, 'inbox.md'),
      absOutbox: path.join(absDir, 'outbox.md'),
    };
  }

  writeInboxPayload(params: {
    id: string;
    prompt: string;
    historyBlock: string;
    contextText: string;
    targetNote: string;
    taskId: string;
    attachedNotes: string[];
    mode: string;
  }): BridgePaths {
    const p = this.getBridgePaths();
    fs.mkdirSync(p.absDir, { recursive: true });

    const bodyParts = ['## User Instruction', '', params.prompt.trim()];
    if (params.historyBlock) bodyParts.push('', '## Recent Conversation', '', params.historyBlock);
    if (params.contextText) bodyParts.push('', '## Attached Obsidian Context', '', params.contextText);

    const payload = buildFrontmatterMessage(
      {
        id: params.id,
        status: 'pending',
        timestamp: new Date().toISOString(),
        target_note: params.targetNote || '',
        task_id: params.taskId || '',
        attached_notes: (params.attachedNotes || []).join(', '),
        mode: params.mode || 'accept-edits',
      },
      bodyParts.join('\n')
    );

    fs.writeFileSync(p.absInbox, payload, 'utf-8');
    return p;
  }

  readInboxPayload(): ParsedFrontmatterMsg | null {
    const p = this.getBridgePaths();
    if (!fs.existsSync(p.absInbox)) return null;
    try {
      return parseFrontmatterMessage(fs.readFileSync(p.absInbox, 'utf-8'));
    } catch {
      return null;
    }
  }

  markInboxStatus(newStatus: string): void {
    const p = this.getBridgePaths();
    if (!fs.existsSync(p.absInbox)) return;
    try {
      const raw = fs.readFileSync(p.absInbox, 'utf-8');
      const { meta, body } = parseFrontmatterMessage(raw);
      meta.status = newStatus;
      fs.writeFileSync(p.absInbox, buildFrontmatterMessage(meta, body), 'utf-8');
    } catch {
      // ignore
    }
  }

  readOutboxPayload(): ParsedFrontmatterMsg | null {
    const p = this.getBridgePaths();
    if (!fs.existsSync(p.absOutbox)) return null;
    try {
      return parseFrontmatterMessage(fs.readFileSync(p.absOutbox, 'utf-8'));
    } catch {
      return null;
    }
  }

  /* ---------- Knowledge Precipitation, Writeback & Skill ---------- */

  async ensureVaultFolder(folderPath: string): Promise<void> {
    const clean = folderPath.replace(/^\/+|\/+$/g, '');
    if (!clean) return;
    const parts = clean.split('/');
    let acc = '';
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(acc)) {
        try {
          await this.app.vault.createFolder(acc);
        } catch {
          // ignore if concurrently created
        }
      }
    }
  }

  async importArtifactToVault(
    absArtifactPath: string,
    conversationId: string,
    sessionTitle: string,
    openFile = true
  ): Promise<TFile | null> {
    if (!fs.existsSync(absArtifactPath)) {
      if (openFile) new Notice('Artifact file not found');
      return null;
    }
    const raw = fs.readFileSync(absArtifactPath, 'utf-8');
    const baseName = path.basename(absArtifactPath);
    const folder = `${this.settings.archiveFolder || 'Synapse'}/Artifacts`;
    await this.ensureVaultFolder(folder);

    const destPath = `${folder}/${baseName}`;
    const hasFrontmatter = /^---\s*\r?\n/.test(raw);
    const finalContent = hasFrontmatter
      ? raw
      : `---\nsource: synapse-artifact\nconversation_id: ${conversationId || ''}\nsession: "${(
          sessionTitle || ''
        ).replace(/"/g, "'")}"\nimported_at: ${new Date().toISOString()}\n---\n\n${raw}`;

    let file = this.app.vault.getAbstractFileByPath(destPath);
    if (file instanceof TFile) {
      await this.app.vault.modify(file, finalContent);
    } else {
      file = await this.app.vault.create(destPath, finalContent);
    }

    if (openFile && file instanceof TFile) {
      await this.app.workspace.getLeaf(false).openFile(file);
      new Notice(`Imported: ${destPath}`);
    }
    return file instanceof TFile ? file : null;
  }

  async batchSyncVaultArtifacts(): Promise<void> {
    const { error, sessions } = await this.sessionStore.getConversations(0);
    if (error) {
      new Notice(error);
      return;
    }
    const vaultBasePath = this.getBasePath();
    const matched = sessions.filter(
      (item) =>
        item.artifacts &&
        item.artifacts.length > 0 &&
        this.sessionStore.sessionBelongsToVault(item, vaultBasePath)
    );

    if (matched.length === 0) {
      new Notice(this.t('notice_no_vault_artifacts'));
      return;
    }

    const indexLines = [
      '---',
      'title: Synapse 产出文档总索引',
      `updated_at: ${new Date().toISOString()}`,
      '---',
      '',
      `# Synapse 产出文档索引（${path.basename(this.getBasePath())}）`,
      '',
      '| 文档链接 | 来源会话 | 最后更新 |',
      '| :--- | :--- | :--- |',
    ];

    let count = 0;
    for (const s of matched) {
      for (const art of s.artifacts) {
        const file = await this.importArtifactToVault(art.path, s.conversation_id, s.title, false);
        if (file) {
          count += 1;
          indexLines.push(
            `| [[${file.basename}]] | ${stripEmoji(s.title || 'Untitled').replace(/\|/g, '/')} | ${formatClock(
              s.last_modified_time
            )} |`
          );
        }
      }
    }

    const folder = `${this.settings.archiveFolder || 'Synapse'}/Artifacts`;
    const mocPath = `${folder}/_产出文档索引.md`;
    let mocFile = this.app.vault.getAbstractFileByPath(mocPath);
    const mocContent = `${indexLines.join('\n')}\n`;
    if (mocFile instanceof TFile) await this.app.vault.modify(mocFile, mocContent);
    else mocFile = await this.app.vault.create(mocPath, mocContent);

    if (mocFile instanceof TFile) {
      await this.app.workspace.getLeaf(false).openFile(mocFile);
    }
    new Notice(this.t('notice_batch_imported', { n: count }));
  }

  async exportSessionToVault(
    sessionTitle: string,
    sessionId: string,
    messages: ChatMessage[]
  ): Promise<void> {
    const folder = `${this.settings.archiveFolder || 'Synapse'}/Sessions`;
    await this.ensureVaultFolder(folder);

    const datePrefix = new Date().toISOString().slice(0, 10);
    const safeName = sanitizeFilename(sessionTitle || 'Synapse-Session');
    const destPath = `${folder}/${datePrefix}-${safeName}.md`;

    const body = messages
      .map((m) => {
        const who = m.role === 'user' ? 'User' : 'Synapse';
        return `## ${who} (${formatClock(m.time)})\n\n${stripEmoji(m.text)}\n`;
      })
      .join('\n---\n\n');

    const fullDoc = [
      '---',
      'source: synapse-session',
      `conversation_id: ${sessionId || ''}`,
      `exported_at: ${new Date().toISOString()}`,
      '---',
      '',
      `# ${stripEmoji(sessionTitle || 'Synapse Session')}`,
      '',
      body,
    ].join('\n');

    let file = this.app.vault.getAbstractFileByPath(destPath);
    if (file instanceof TFile) await this.app.vault.modify(file, fullDoc);
    else file = await this.app.vault.create(destPath, fullDoc);

    if (file instanceof TFile) {
      await this.app.workspace.getLeaf(false).openFile(file);
    }
    new Notice(`Exported: ${destPath}`);
  }

  async createNoteFromReply(replyText: string, titleHint: string): Promise<void> {
    const folder = `${this.settings.archiveFolder || 'Synapse'}/Notes`;
    await this.ensureVaultFolder(folder);

    const stamp = new Date().toISOString().slice(0, 16).replace('T', '-').replace(':', '');
    const safeHint = sanitizeFilename(titleHint || 'Agent-Note').slice(0, 32);
    let destPath = `${folder}/${stamp}-${safeHint}.md`;
    let suffix = 2;
    while (this.app.vault.getAbstractFileByPath(destPath)) {
      destPath = `${folder}/${stamp}-${safeHint}-${suffix}.md`;
      suffix += 1;
    }

    const snap = this.timeMachine.captureSingleFileBeforeWrite(destPath, `新建笔记: ${safeHint}`);
    const file = await this.app.vault.create(destPath, `${stripEmoji(replyText)}\n`);
    snap.commit([destPath]);
    await this.app.workspace.getLeaf(false).openFile(file);
    new Notice(`Created: ${destPath}`);
  }

  async insertIntoActiveNote(text: string): Promise<void> {
    const activeFile = this.app.workspace.getActiveFile();
    const targetView = this.findMarkdownViewForFile(activeFile?.path || '');
    if (targetView && targetView.editor) {
      const targetPath = targetView.file?.path || '';
      const snap = targetPath
        ? this.timeMachine.captureSingleFileBeforeWrite(targetPath, `插入内容: ${path.basename(targetPath)}`)
        : null;
      targetView.editor.replaceSelection(`\n\n${text}\n\n`);
      if (targetView.file) {
        await this.app.vault.modify(targetView.file, targetView.editor.getValue());
      }
      snap?.commit();
      new Notice('Inserted at cursor');
      return;
    }
    if (activeFile && activeFile.extension === 'md') {
      const snap = this.timeMachine.captureSingleFileBeforeWrite(
        activeFile.path,
        `追加内容: ${activeFile.basename}`
      );
      const content = await this.app.vault.read(activeFile);
      await this.app.vault.modify(activeFile, `${content.trimEnd()}\n\n${text}\n`);
      snap.commit();
      new Notice(`Appended to ${activeFile.basename}`);
    } else {
      new Notice('No active Markdown note found');
    }
  }

  async maybeAutoWriteback(prompt: string, response: string): Promise<void> {
    const mode = this.settings.writebackMode;
    if (mode === 'off') return;

    const nowStr = new Date().toLocaleString();
    const quotedResp = stripEmoji(response)
      .trim()
      .split('\n')
      .map((l) => `> ${l}`)
      .join('\n');

    const callout = [
      '',
      `> [!note] Synapse (${nowStr})`,
      `> **Prompt**: ${stripEmoji(prompt).replace(/\n+/g, ' ').trim()}`,
      '>',
      quotedResp,
      '',
    ].join('\n');

    if (mode === 'active') {
      const activeFile = this.app.workspace.getActiveFile();
      if (activeFile && activeFile.extension === 'md' && !this.privacy.isFileBlocked(activeFile)) {
        const snap = this.timeMachine.captureSingleFileBeforeWrite(
          activeFile.path,
          `自动回写: ${activeFile.basename}`
        );
        const content = await this.app.vault.read(activeFile);
        await this.app.vault.modify(activeFile, `${content.trimEnd()}\n${callout}`);
        snap.commit();
        new Notice(`Recorded to ${activeFile.basename}`);
        return;
      }
    }

    const logsFolder = `${this.settings.archiveFolder || 'Synapse'}/Logs`;
    await this.ensureVaultFolder(logsFolder);
    const dayStr = new Date().toISOString().slice(0, 10);
    const logPath = `${logsFolder}/${dayStr}.md`;
    const snap = this.timeMachine.captureSingleFileBeforeWrite(logPath, `日志归档: ${dayStr}`);
    let file = this.app.vault.getAbstractFileByPath(logPath);
    if (!(file instanceof TFile)) {
      file = await this.app.vault.create(logPath, `# Synapse Log · ${dayStr}\n${callout}`);
    } else {
      const content = await this.app.vault.read(file);
      await this.app.vault.modify(file, `${content.trimEnd()}\n${callout}`);
    }
    snap.commit([logPath]);
    new Notice(`Archived to ${logPath}`);
  }

  async deployBridgeSkill(): Promise<void> {
    const skillDir = path.join(this.getBasePath(), '.agents', 'skills', 'synapse-bridge');
    const skillPath = path.join(skillDir, 'SKILL.md');
    try {
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(skillPath, BUILTIN_SKILL_MD, 'utf-8');
      new Notice('Deployed: .agents/skills/synapse-bridge/SKILL.md');
    } catch (e) {
      new Notice(`Deploy failed: ${(e as Error).message}`);
    }
  }

  syncPluginAcrossAllVaults(copySettingsIfMissing = true): SyncVaultResult[] {
    const pluginId = this.manifest.id || 'synapse-bridge';
    const basePath = this.getBasePath();
    if (!basePath) return [];
    const sourcePluginDir = path.join(basePath, this.app.vault.configDir || '.obsidian', 'plugins', pluginId);
    return syncPluginToRegisteredVaults({
      sourcePluginDir,
      pluginId,
      copySettingsIfMissing,
      mergeMissingFields: copySettingsIfMissing,
      skipVaultPath: basePath,
    });
  }

  /* ---------- Thin-Client Daemon Transport & Legacy Bridge Migration ---------- */

  migrateLegacyBridgeDir(): { migratedFiles: string[] } {
    const migratedFiles: string[] = [];
    const basePath = this.getBasePath();
    if (!basePath) return { migratedFiles };

    const targetRel = (this.settings.bridgeDir || '_synapse_bridge').replace(/^\/+|\/+$/g, '');
    if (!targetRel || targetRel === '_antigravity_bridge') return { migratedFiles };

    const legacyAbs = path.join(basePath, '_antigravity_bridge');
    const targetAbs = path.join(basePath, targetRel);
    if (!fs.existsSync(legacyAbs)) return { migratedFiles };

    try {
      fs.mkdirSync(targetAbs, { recursive: true });
      const legacyFiles = [
        'vault_memory.json',
        'vault_history.json',
        'sessions_state.json',
        'last_session.json',
        'search-index.json',
      ];
      for (const fname of legacyFiles) {
        const src = path.join(legacyAbs, fname);
        const dst = path.join(targetAbs, fname);
        if (fs.existsSync(src) && !fs.existsSync(dst)) {
          fs.copyFileSync(src, dst);
          migratedFiles.push(fname);
        }
      }

      const copyMissingDir = (subDir: string) => {
        const srcSub = path.join(legacyAbs, subDir);
        const dstSub = path.join(targetAbs, subDir);
        if (!fs.existsSync(srcSub)) return;
        const walkCopy = (curSrc: string, curDst: string) => {
          fs.mkdirSync(curDst, { recursive: true });
          for (const ent of fs.readdirSync(curSrc, { withFileTypes: true })) {
            const s = path.join(curSrc, ent.name);
            const d = path.join(curDst, ent.name);
            if (ent.isDirectory()) {
              walkCopy(s, d);
            } else if (ent.isFile() && !fs.existsSync(d)) {
              fs.copyFileSync(s, d);
              migratedFiles.push(path.relative(targetAbs, d).replace(/\\/g, '/'));
            }
          }
        };
        walkCopy(srcSub, dstSub);
      };

      for (const sub of ['proposals', 'snapshots', 'attachments']) {
        copyMissingDir(sub);
      }
    } catch {
      // Non-fatal migration best effort; never clobber existing files
    }
    return { migratedFiles };
  }

  async connectOrLaunchDaemon(allowForceLaunch = false): Promise<boolean> {
    const basePath = this.getBasePath();
    if (!basePath) return false;
    const isTestRunner =
      typeof process !== 'undefined' &&
      (Boolean(process.env.NODE_TEST_CONTEXT) ||
        (Array.isArray(process.execArgv) && process.execArgv.includes('--test')));
    if (
      isTestRunner &&
      !allowForceLaunch &&
      !(this.settings.daemonUrl || '').trim() &&
      process.env.SYNAPSE_TEST_ALLOW_DEFAULT_DAEMON !== '1'
    ) {
      return false;
    }
    const vaultName = path.basename(basePath) || 'Obsidian Vault';
    const bridgeDir = this.settings.bridgeDir || '_synapse_bridge';

    let connected = await this.daemonClient.connect(basePath, vaultName, bridgeDir);
    if (!connected && (allowForceLaunch || this.settings.daemonAutoLaunch !== false)) {
      const launched = await this.daemonClient.launchLocalDaemon(undefined, {
        force: allowForceLaunch,
      });
      if (launched) {
        connected = await this.daemonClient.connect(basePath, vaultName, bridgeDir);
      }
    }

    if (connected) {
      void this.daemonClient.syncSettings(this.settings).catch(() => undefined);
      this.syncActiveEditorContext();
    }
    this.refreshOpenViews();
    return connected;
  }

  buildEditorContextPayload(selectionOverride?: SelectionMeta | null): EditorContextPayload {
    const activeFile = this.app.workspace.getActiveFile();
    if (!activeFile || this.privacy.isFileBlocked(activeFile)) {
      return {
        clientType: 'obsidian',
        activeFilePath: null,
        oneHopLinks: [],
        updatedAt: new Date().toISOString(),
      };
    }

    let selectionText = selectionOverride?.originalText || '';
    let selectionMeta: SelectionMeta | null = selectionOverride || null;
    if (!selectionText) {
      const mdView = this.findMarkdownViewForFile(activeFile.path);
      if (mdView?.editor && typeof mdView.editor.getSelection === 'function') {
        const sel = mdView.editor.getSelection();
        if (sel) {
          selectionText = sel;
          selectionMeta = {
            filePath: activeFile.path,
            from: mdView.editor.getCursor('from'),
            to: mdView.editor.getCursor('to'),
            originalText: sel,
          };
        }
      }
    }

    const sanitizedSelection = selectionText
      ? this.privacy.sanitizeText(selectionText)
      : undefined;
    const sanitizedMeta =
      selectionMeta && sanitizedSelection !== undefined
        ? { ...selectionMeta, originalText: sanitizedSelection }
        : selectionMeta;

    const oneHopLinks = this.workspaceAdapter
      .resolveOneHopLinksSync(activeFile.path, 6)
      .filter((f) => !this.privacy.isFileBlocked(f))
      .map((f) => f.path);

    return {
      clientType: 'obsidian',
      activeFilePath: activeFile.path,
      selectionText: sanitizedSelection,
      selectionMeta: sanitizedMeta,
      oneHopLinks,
      updatedAt: new Date().toISOString(),
    };
  }

  syncActiveEditorContext(selectionOverride?: SelectionMeta | null): boolean {
    if (!this.daemonClient?.isConnected()) return false;
    return this.daemonClient.sendEditorContext(this.buildEditorContextPayload(selectionOverride));
  }

  scheduleEditorContextSync(): void {
    if (!this.daemonClient?.isConnected()) return;
    if (this.editorContextSyncTimer) clearTimeout(this.editorContextSyncTimer);
    this.editorContextSyncTimer = setTimeout(() => {
      this.editorContextSyncTimer = null;
      this.syncActiveEditorContext();
    }, 220);
  }

  private handleDaemonEvent(event: DaemonWsEvent): void {
    const wsId = this.daemonClient.getWorkspaceId();
    if (event.workspaceId && wsId && event.workspaceId !== wsId) return;

    if (event.type === 'proposal.created') {
      void this.reviewMcpProposal(event.proposal, { fromDaemon: true });
      this.refreshOpenViews();
      return;
    }

    if (event.type === 'proposal.resolved') {
      this.refreshOpenViews();
      return;
    }

    if (event.type === 'notice') {
      this.notifierAdapter.notify(event.notice);
      return;
    }

    this.app.workspace.getLeavesOfType(SYNAPSE_VIEW_TYPE).forEach((leaf) => {
      const view = leaf.view as SynapseChatView | undefined;
      view?.handleDaemonEvent?.(event);
    });
  }

  listVaultOutputNotesSync(): VaultOutputNote[] {
    const archiveRoot = (this.settings.archiveFolder || 'Synapse')
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '');
    if (!archiveRoot) return [];
    const artifactsPrefix = `${archiveRoot}/Artifacts/`.toLowerCase();
    const sessionsPrefix = `${archiveRoot}/Sessions/`.toLowerCase();

    const files = this.workspaceAdapter.listMarkdownFilesSync();
    const notes: VaultOutputNote[] = [];
    for (const f of files) {
      if (this.privacy.isFileBlocked(f)) continue;
      const lower = f.path.toLowerCase();
      if (lower.startsWith(artifactsPrefix)) {
        notes.push({
          path: f.path,
          name: f.basename,
          kind: 'artifact',
          mtimeMs: f.mtimeMs || 0,
          size: f.size || 0,
        });
      } else if (lower.startsWith(sessionsPrefix)) {
        notes.push({
          path: f.path,
          name: f.basename,
          kind: 'session',
          mtimeMs: f.mtimeMs || 0,
          size: f.size || 0,
        });
      }
    }
    return notes.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  /* ---------- i18n, Status Bar, Settings & Migration ---------- */

  getResolvedLang(): ResolvedLang {
    if (this.settings.language === 'zh' || this.settings.language === 'en') {
      return this.settings.language;
    }
    const stored =
      (typeof window !== 'undefined' && window.localStorage?.getItem('language')) ||
      (typeof navigator !== 'undefined' && navigator.language) ||
      'zh';
    return String(stored).toLowerCase().startsWith('zh') ? 'zh' : 'en';
  }

  t(key: string, vars?: Record<string, string | number>): string {
    const lang = this.getResolvedLang();
    const table = I18N[lang] || I18N.zh;
    let str = table[key] || I18N.zh[key] || key;
    if (vars) {
      Object.entries(vars).forEach(([k, v]) => {
        str = str.replace(new RegExp(`\\{${escapeRegExp(k)}\\}`, 'g'), String(v ?? ''));
      });
    }
    return str;
  }

  updateStatusBar(isBusy: boolean, doneState?: 'done' | 'error' | null): void {
    if (!this.statusBarEl) return;
    if (isBusy && this.statusBarDoneTimer) {
      clearTimeout(this.statusBarDoneTimer);
      this.statusBarDoneTimer = null;
    }
    this.statusBarEl.empty();
    this.statusBarEl.toggleClass('is-busy', isBusy);
    this.statusBarEl.toggleClass('is-done', !isBusy && doneState === 'done');
    this.statusBarEl.toggleClass('is-error', !isBusy && doneState === 'error');
    setIcon(this.statusBarEl.createSpan(), 'synapse-logo');
    const text = isBusy
      ? this.t('status_busy')
      : doneState === 'done'
      ? this.t('status_done')
      : doneState === 'error'
      ? this.t('status_error')
      : this.t('status_ready');
    this.statusBarEl.createSpan({ text });
  }

  flashStatusBarDone(isError = false): void {
    if (this.statusBarDoneTimer) {
      clearTimeout(this.statusBarDoneTimer);
      this.statusBarDoneTimer = null;
    }
    this.updateStatusBar(false, isError ? 'error' : 'done');
    this.statusBarDoneTimer = setTimeout(() => {
      this.statusBarDoneTimer = null;
      this.updateStatusBar(false, null);
    }, 12_000);
  }

  async sendPromptToSidebar(prompt: string, options: SendMessageOptions = {}): Promise<void> {
    const view = await this.activateChatView();
    if (view) await view.sendMessage(prompt, options);
  }

  refreshOpenViews(): void {
    this.app.workspace.getLeavesOfType(SYNAPSE_VIEW_TYPE).forEach((leaf) => {
      const view = leaf.view as SynapseChatView | undefined;
      if (!view) return;
      view.updateWritebackPill();
      view.updatePinnedCountBadge();
      view.refreshContextChips();
      view.refreshVoiceUi?.();
      view.refreshModeSelect?.();
      view.refreshDaemonUi?.();
      if (view.activeTab === 'memory') void view.renderMemoryAndRadarPane();
    });
  }

  reopenOpenViews(): void {
    this.app.workspace.getLeavesOfType(SYNAPSE_VIEW_TYPE).forEach((leaf) => {
      const view = leaf.view as SynapseChatView | undefined;
      if (view) void view.onOpen();
    });
    this.updateStatusBar(false);
  }

  async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as Partial<SynapseSettings> | null;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(saved || {}),
      memoryTargets: {
        ...DEFAULT_SETTINGS.memoryTargets,
        ...(saved?.memoryTargets || {}),
      },
      privacy: {
        ...DEFAULT_SETTINGS.privacy,
        ...(saved?.privacy || {}),
      },
      apiProviderConfigs: {
        ...(saved?.apiProviderConfigs || {}),
      },
      bots: Array.isArray(saved?.bots) ? saved.bots : [],
      activeBotId: saved?.activeBotId || 'default',
      botGateway: {
        ...DEFAULT_BOT_GATEWAY_CONFIG,
        ...(saved?.botGateway || {}),
      },
      isolateVaultWorkspace: saved?.isolateVaultWorkspace !== false,
      injectPinnedMemoryInPrompt: saved?.injectPinnedMemoryInPrompt !== false,
      daemonUrl: saved?.daemonUrl ?? DEFAULT_SETTINGS.daemonUrl ?? '',
      daemonAutoLaunch: saved?.daemonAutoLaunch !== false,
      preferDaemonTransport: saved?.preferDaemonTransport !== false,
    };
    if (!saved?.settingsSchemaVersion || saved.settingsSchemaVersion < 2) {
      if (saved && saved.showThinkingByDefault === true && saved.autoCollapseThinking === false) {
        this.settings.showThinkingByDefault = false;
        this.settings.autoCollapseThinking = true;
      }
      this.settings.settingsSchemaVersion = 2;
      if (saved) {
        await this.saveSettings();
      }
    }
    if (!saved?.apiProvider) {
      this.settings.apiProvider = detectApiProviderFromUrl(this.settings.apiBaseUrl);
    }

    // Smoothly auto-select an installed engine & matching starter language on first launch
    if (!saved) {
      const bestCli = this.detectBestDirectCli();
      this.settings.engineMode = bestCli || 'fbp';
      if (bestCli) this.settings.daemonBackend = bestCli;
      if (this.getResolvedLang() === 'en') {
        this.settings.starterPrompts = getDefaultStarterPrompts('en');
      }
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  getBasePath(): string {
    const adapter = this.app.vault.adapter as unknown as { basePath?: string };
    return adapter.basePath || '';
  }

  async activateChatView(): Promise<SynapseChatView | null> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(SYNAPSE_VIEW_TYPE)[0];
    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      if (rightLeaf) {
        await rightLeaf.setViewState({ type: SYNAPSE_VIEW_TYPE, active: true });
        leaf = rightLeaf;
      }
    }
    if (leaf) {
      workspace.revealLeaf(leaf);
      return leaf.view as SynapseChatView;
    }
    return null;
  }
}
