import type { VaultArchivedSession, WorkspaceRecord } from '@synapse/shared-protocol';
import type { WorkspaceFileEntry } from './api-client';
import { el, replaceContent } from './dom';
import { getLocale, t } from './i18n';
import { svgIcon, type IconName } from './icons';
import type { ExtensionId, NavTabId } from './state';
import { CURATED_PALETTES, type PaletteId } from './themes';
import type { SettingsSectionId } from './views/settings-view';

export interface CommandPaletteItem {
  id: string;
  group: string;
  title: string;
  subtitle?: string;
  icon: IconName;
  shortcut?: string;
  run: () => void;
}

export interface CommandPaletteDeps {
  getWorkspaces: () => WorkspaceRecord[];
  getActiveWorkspaceId: () => string;
  getFiles: () => WorkspaceFileEntry[];
  getSessions?: () => VaultArchivedSession[];
  getSkills?: () => Array<{ cmd: string; name: string; description: string }>;
  onSwitchWorkspace: (id: string) => void;
  onSelectTab: (tab: NavTabId) => void;
  onOpenExtension?: (id: ExtensionId) => void;
  onOpenSettingsSection?: (section: SettingsSectionId) => void;
  onOpenFile: (relPath: string) => void;
  onAttachFile: (relPath: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onRunSlashCommand?: (cmd: string) => void;
  onToggleVoice?: () => void;
  onNewNote?: () => void;
  onNewChat: () => void;
  onNewProject: () => void;
  onMountFolder: () => void;
  onCompileMemory: () => void;
  onRebuildIndex: () => void;
  onOpenOnboarding: () => void;
  onOpenMobileRemote?: () => void;
  onCycleAppearance: () => void;
  onSelectPalette: (id: PaletteId) => void;
  onReconnectDaemon: () => void;
}

export class CommandPaletteModal {
  private overlayEl: HTMLElement | null = null;
  private inputEl: HTMLInputElement | null = null;
  private listEl: HTMLElement | null = null;
  private query = '';
  private selectedIdx = 0;
  private filtered: CommandPaletteItem[] = [];

  constructor(private readonly deps: CommandPaletteDeps) {}

  isOpen(): boolean {
    return Boolean(this.overlayEl);
  }

  toggle(): void {
    if (this.isOpen()) this.close();
    else this.open();
  }

  open(): void {
    if (this.overlayEl) return;
    this.query = '';
    this.selectedIdx = 0;
    const isEn = getLocale() === 'en-US';

    this.inputEl = el('input', {
      className: 'cmdk-input',
      attrs: {
        type: 'text',
        placeholder: t('app.searchPlaceholder'),
        autocomplete: 'off',
      },
      on: {
        input: () => {
          this.query = (this.inputEl?.value || '').trim().toLowerCase();
          this.selectedIdx = 0;
          this.renderList();
        },
        keydown: (ev: KeyboardEvent) => {
          if (ev.key === 'Escape') {
            ev.preventDefault();
            this.close();
          } else if (ev.key === 'ArrowDown') {
            ev.preventDefault();
            if (this.filtered.length > 0) {
              this.selectedIdx = (this.selectedIdx + 1) % this.filtered.length;
              this.renderList();
            }
          } else if (ev.key === 'ArrowUp') {
            ev.preventDefault();
            if (this.filtered.length > 0) {
              this.selectedIdx = (this.selectedIdx - 1 + this.filtered.length) % this.filtered.length;
              this.renderList();
            }
          } else if (ev.key === 'Enter') {
            ev.preventDefault();
            const item = this.filtered[this.selectedIdx];
            if (item) {
              this.close();
              item.run();
            }
          }
        },
      },
    });

    this.listEl = el('div', { className: 'cmdk-list' });

    const modal = el(
      'div',
      {
        className: 'cmdk-modal',
        on: { click: (ev) => ev.stopPropagation() },
      },
      el('div', { className: 'cmdk-head' }, svgIcon('search', 16), this.inputEl, el('kbd', { className: 'cmdk-kbd', text: 'ESC' })),
      this.listEl,
      el(
        'div',
        { className: 'cmdk-foot' },
        el('span', {
          text: isEn
            ? 'Arrow keys to navigate · Enter to run · Cmd+K anytime'
            : '方向键选择 · Enter 执行 · Cmd+K 随时呼出',
        })
      )
    );

    this.overlayEl = el(
      'div',
      {
        className: 'cmdk-overlay',
        on: { click: () => this.close() },
      },
      modal
    );

    document.body.appendChild(this.overlayEl);
    this.renderList();
    window.setTimeout(() => this.inputEl?.focus(), 10);
  }

  close(): void {
    if (!this.overlayEl) return;
    this.overlayEl.remove();
    this.overlayEl = null;
    this.inputEl = null;
    this.listEl = null;
  }

  private openExt(id: ExtensionId): void {
    if (this.deps.onOpenExtension) {
      this.deps.onOpenExtension(id);
    } else if (id !== 'motion-lab') {
      this.deps.onSelectTab(id);
    } else {
      this.deps.onSelectTab('fleet');
    }
  }

  private buildAllItems(): CommandPaletteItem[] {
    const isEn = getLocale() === 'en-US';
    const gAction = isEn ? 'Actions' : '快捷命令';
    const gCore = isEn ? 'Core Views' : '核心工作台';
    const gExt = t('ext.section');
    const gTheme = isEn ? 'Themes' : '精选主题';
    const gWs = t('app.workspaces');

    const items: CommandPaletteItem[] = [
      // Core 5 Workspaces
      {
        id: 'tab-fleet',
        group: gCore,
        title: t('nav.fleet'),
        subtitle: isEn ? 'Multi-agent canvas, split panes, Kanban & Model Arena' : '多 Agent 协同画布、分屏、看板与多模型对比 (Arena)',
        icon: 'layers',
        run: () => this.deps.onSelectTab('fleet'),
      },
      {
        id: 'tab-chat',
        group: gCore,
        title: t('nav.chat'),
        subtitle: isEn ? 'Direct / Plan / Swarm / Goal conversation' : '单模型直答、Plan 规划、Swarm 协同与 Goal 目标推进',
        icon: 'chat',
        run: () => this.deps.onSelectTab('chat'),
      },
      {
        id: 'tab-model-gateway',
        group: gCore,
        title: t('nav.modelGateway'),
        subtitle: isEn ? 'Protocol routing, 429 failover & CLI config sync' : '多通道协议转发、429 故障转移与本机 CLI 配置同步',
        icon: 'sliders',
        run: () => this.deps.onSelectTab('model-gateway'),
      },
      {
        id: 'tab-vault',
        group: gCore,
        title: t('nav.vault'),
        subtitle: isEn ? 'Local AES-256-GCM credentials & blind browser autofill' : 'AES-256-GCM 本地加密密码箱与域验证盲填',
        icon: 'key',
        run: () => this.deps.onSelectTab('vault'),
      },
      {
        id: 'tab-history',
        group: gCore,
        title: t('nav.history'),
        subtitle: isEn ? 'Cross-agent sessions & project deliverables' : '历史会话记录、跨 Agent 续跑与项目产出',
        icon: 'history',
        run: () => this.deps.onSelectTab('history'),
      },
      {
        id: 'tab-workspaces',
        group: gCore,
        title: t('app.workspaces'),
        subtitle: isEn ? 'Manage local repositories & privacy visibility' : '管理本地代码仓库、目录挂载与隐私可见性',
        icon: 'workspace',
        run: () => this.deps.onSelectTab('workspaces'),
      },
      {
        id: 'tab-settings',
        group: gCore,
        title: t('app.settings'),
        subtitle: isEn ? 'Language, appearance, models, extensions & diagnostics' : '语言、外观主题、模型环境、扩展中心与诊断导出',
        icon: 'settings',
        shortcut: 'Cmd+,',
        run: () => this.deps.onSelectTab('settings'),
      },
      {
        id: 'tab-extensions-center',
        group: gExt,
        title: t('ext.center'),
        subtitle: isEn ? 'Enable or hide optional workspace modules' : '按需启用或隐藏扩展模块',
        icon: 'plug',
        run: () =>
          this.deps.onOpenSettingsSection
            ? this.deps.onOpenSettingsSection('extensions')
            : this.deps.onSelectTab('settings'),
      },

      // Extensions (auto-enable + jump)
      {
        id: 'ext-today',
        group: gExt,
        title: t('ext.today'),
        subtitle: isEn ? 'Daily focus overview & quick launch' : '今日待办概览与快捷启动台',
        icon: 'target',
        run: () => this.openExt('today'),
      },
      {
        id: 'ext-proposals',
        group: gExt,
        title: t('ext.proposals'),
        subtitle: isEn ? 'Diff review queue & snapshot rollback' : '红绿 Diff 变更审阅队列与快照回滚',
        icon: 'diff',
        run: () => this.openExt('proposals'),
      },
      {
        id: 'ext-skills',
        group: gExt,
        title: t('ext.skills'),
        subtitle: isEn ? 'Local custom slash skills & templates' : '本地内置与自定义斜杠技能管理',
        icon: 'spark',
        run: () => this.openExt('skills'),
      },
      {
        id: 'ext-gateways',
        group: gExt,
        title: t('ext.gateways'),
        subtitle: isEn ? 'Dedicated bots & Feishu / Slack / WeCom bridge' : '专职助手与 24x7 IM 机器人连接',
        icon: 'gateway',
        run: () => this.openExt('gateways'),
      },
      {
        id: 'ext-memory',
        group: gExt,
        title: t('ext.memory'),
        subtitle: isEn ? 'Long-term memory rules & activity timeline' : '长期记忆编译同步与实时活动记录',
        icon: 'brain',
        run: () => this.openExt('memory'),
      },
      {
        id: 'ext-hub',
        group: gExt,
        title: t('ext.hub'),
        subtitle: isEn ? 'MCP, Notion, Feishu & external knowledge sync' : 'MCP / Notion / 飞书 / 外部知识库连接器',
        icon: 'database',
        run: () => this.openExt('hub'),
      },
      {
        id: 'ext-workflows',
        group: gExt,
        title: t('ext.workflows'),
        subtitle: isEn ? 'Scheduled multi-agent automation templates' : '自动化工作流模板与定时任务调度',
        icon: 'zap',
        run: () => this.openExt('workflows'),
      },
      {
        id: 'ext-motion-lab',
        group: gExt,
        title: t('ext.motionLab'),
        subtitle: isEn ? 'Preview brand avatars and state animations' : '预览各模型品牌角色图标与状态动效',
        icon: 'activity',
        run: () => this.openExt('motion-lab'),
      },

      // Quick Actions
      {
        id: 'act-new',
        group: gAction,
        title: isEn ? 'New Chat' : '新建对话',
        subtitle: isEn ? 'Start a fresh conversation in the current workspace' : '开启新的智能体对话窗口',
        icon: 'plus',
        shortcut: 'Cmd+N',
        run: () => this.deps.onNewChat(),
      },
      ...(this.deps.onToggleVoice
        ? [
            {
              id: 'act-voice',
              group: gAction,
              title: isEn ? 'Toggle Voice Dictation' : '开始 / 停止语音听写',
              subtitle: isEn ? '16kHz recording + local Whisper transcription' : '原生录音 + 本地 Whisper 离线转写',
              icon: 'mic' as IconName,
              shortcut: 'Shift+Cmd+V',
              run: () => this.deps.onToggleVoice?.(),
            },
          ]
        : []),
      ...(this.deps.onNewNote
        ? [
            {
              id: 'act-new-note',
              group: gAction,
              title: isEn ? 'New Markdown File...' : '在当前工作区新建 Markdown 文件...',
              subtitle: isEn ? 'Create and open in the side editor (Cmd+S)' : '创建并直接进入右侧源码编辑器 (支持 Cmd+S)',
              icon: 'edit' as IconName,
              run: () => this.deps.onNewNote?.(),
            },
          ]
        : []),
      {
        id: 'act-new-proj',
        group: gAction,
        title: isEn ? 'New Local Project / Git Repo...' : '新建本地项目 / Git 仓库...',
        subtitle: isEn ? 'Code repository (git init), docs template or empty folder' : '支持代码仓库 (git init)、文档模板与空白目录',
        icon: 'workspace',
        shortcut: 'Shift+Cmd+N',
        run: () => this.deps.onNewProject(),
      },
      {
        id: 'act-mount',
        group: gAction,
        title: isEn ? 'Open Local Folder...' : '挂载本地文件夹...',
        subtitle: isEn ? 'Add a local repository or folder as workspace' : '添加本地代码仓库或文件夹为工作区',
        icon: 'folder',
        shortcut: 'Cmd+O',
        run: () => this.deps.onMountFolder(),
      },
      {
        id: 'act-compile',
        group: gAction,
        title: isEn ? 'Compile Multi-Agent Memory Rules' : '立即编译多 Agent 长期记忆规则',
        subtitle: 'Antigravity / CLAUDE.md / Cursor / AGENTS.md',
        icon: 'pin',
        run: () => this.deps.onCompileMemory(),
      },
      {
        id: 'act-reindex',
        group: gAction,
        title: isEn ? 'Rebuild Hybrid Search Index' : '重建本地 BM25 / RRF 混合索引',
        subtitle: isEn ? 'Refresh workspace full-text retrieval index' : '全量刷新当前工作区检索引擎',
        icon: 'refresh',
        run: () => this.deps.onRebuildIndex(),
      },
      {
        id: 'act-mobile-remote',
        group: gAction,
        title: isEn ? 'Mobile Remote Control (QR Pairing)' : '手机远程遥控（局域网扫码配对）',
        subtitle: isEn
          ? 'Monitor Fleet runs, dictate voice commands & approve requests from phone'
          : '手机扫码查看舰队实时输出、语音遥控与一键审批',
        icon: 'smartphone',
        run: () => this.deps.onOpenMobileRemote?.(),
      },
      {
        id: 'act-onboard',
        group: gAction,
        title: isEn ? 'Run Setup Wizard' : '运行 3 步引导向导',
        subtitle: isEn ? 'Environment check, sandbox demo & quick launch' : '环境自检、示例项目与快速体验引导',
        icon: 'spark',
        run: () => this.deps.onOpenOnboarding(),
      },
      {
        id: 'act-appearance',
        group: gAction,
        title: isEn ? 'Cycle Light / Dark / System Theme' : '切换亮色 / 暗色 / 跟随系统',
        icon: 'moon',
        shortcut: 'Shift+Cmd+L',
        run: () => this.deps.onCycleAppearance(),
      },
      {
        id: 'act-reconnect',
        group: gAction,
        title: isEn ? 'Reconnect Local Daemon' : '重连 / 启动本地 Daemon',
        icon: 'zap',
        run: () => this.deps.onReconnectDaemon(),
      },
    ];

    for (const p of CURATED_PALETTES) {
      items.push({
        id: `theme-${p.id}`,
        group: gTheme,
        title: isEn ? `Theme: ${p.name}` : `切换主题：${p.nameZh}`,
        subtitle: `${p.name} · ${p.subtitle}`,
        icon: 'palette',
        run: () => this.deps.onSelectPalette(p.id),
      });
    }

    const activeWsId = this.deps.getActiveWorkspaceId();
    for (const ws of this.deps.getWorkspaces()) {
      items.push({
        id: `ws-${ws.id}`,
        group: gWs,
        title: ws.name,
        subtitle:
          ws.id === activeWsId
            ? `${isEn ? 'Active' : '当前工作区'} · ${ws.basePath}`
            : ws.basePath,
        icon: 'workspace',
        run: () => this.deps.onSwitchWorkspace(ws.id),
      });
    }

    const skills = this.deps.getSkills?.() || [];
    for (const sk of skills.slice(0, 40)) {
      items.push({
        id: `skill-${sk.cmd}`,
        group: isEn ? 'Skills & Slash Commands' : '技能与斜杠命令',
        title: `${sk.cmd} · ${sk.name}`,
        subtitle: sk.description,
        icon: 'slash',
        run: () => this.deps.onRunSlashCommand?.(sk.cmd),
      });
    }

    const sessions = this.deps.getSessions?.() || [];
    for (const sess of sessions.slice(0, 20)) {
      items.push({
        id: `sess-${sess.localId}`,
        group: isEn ? 'Recent Sessions' : '切换历史会话',
        title: sess.title || (isEn ? 'Untitled Session' : '未命名会话'),
        subtitle: isEn
          ? `${sess.messages?.length || 0} messages`
          : `${sess.messages?.length || 0} 条消息`,
        icon: 'chat',
        run: () => this.deps.onOpenSession?.(sess.localId),
      });
    }

    for (const f of this.deps.getFiles().slice(0, 80)) {
      items.push({
        id: `file-open-${f.path}`,
        group: isEn ? 'Open Workspace File' : '打开工作区文件',
        title: f.basename || f.path,
        subtitle: f.path,
        icon: f.pinned ? 'pin' : 'fileText',
        run: () => this.deps.onOpenFile(f.path),
      });
      if (this.query.length >= 2) {
        items.push({
          id: `file-attach-${f.path}`,
          group: isEn ? 'Attach File to Chat' : '附加文件到对话上下文',
          title: `${isEn ? 'Attach' : '附加'}：${f.basename || f.path}`,
          subtitle: f.path,
          icon: 'plus',
          run: () => this.deps.onAttachFile(f.path),
        });
      }
    }

    return items;
  }

  private renderList(): void {
    if (!this.listEl) return;
    const isEn = getLocale() === 'en-US';
    const all = this.buildAllItems();
    const q = this.query;
    this.filtered = q
      ? all.filter(
          (item) =>
            item.title.toLowerCase().includes(q) ||
            (item.subtitle || '').toLowerCase().includes(q) ||
            item.group.toLowerCase().includes(q)
        )
      : all.slice(0, 18);

    if (this.filtered.length === 0) {
      replaceContent(
        this.listEl,
        el('div', {
          className: 'cmdk-empty',
          text: isEn ? 'No matching commands or files' : '没有匹配的命令或文件',
        })
      );
      return;
    }

    if (this.selectedIdx >= this.filtered.length) this.selectedIdx = 0;

    const nodes = this.filtered.slice(0, 24).map((item, idx) =>
      el(
        'button',
        {
          className: `cmdk-row${idx === this.selectedIdx ? ' is-selected' : ''}`,
          attrs: { type: 'button' },
          on: {
            mouseenter: () => {
              this.selectedIdx = idx;
              this.renderList();
            },
            click: () => {
              this.close();
              item.run();
            },
          },
        },
        svgIcon(item.icon, 15),
        el(
          'div',
          { className: 'cmdk-row-text' },
          el('span', { className: 'cmdk-row-title', text: item.title }),
          item.subtitle ? el('span', { className: 'cmdk-row-sub', text: item.subtitle }) : null
        ),
        el('span', { className: 'cmdk-row-group', text: item.shortcut || item.group })
      )
    );

    replaceContent(this.listEl, ...nodes);
    const activeRow = this.listEl.querySelector('.cmdk-row.is-selected');
    if (activeRow) {
      activeRow.scrollIntoView({ block: 'nearest' });
    }
  }
}
