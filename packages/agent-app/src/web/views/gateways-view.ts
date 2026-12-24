import type {
  AgentRolePreset,
  BotAccessMode,
  DaemonWsEvent,
  DiscoveredAgentInfo,
  EngineMode,
  GatewayChannelStatus,
  GatewayStatusSnapshot,
  SkillsHubItem,
  SynapseBotProfile,
} from '@synapse/shared-protocol';
import { inferRolePreset, renderAgentMoodAvatar } from '../agent-avatar';
import type { AgentApiClient } from '../api-client';
import { el, formatRelativeTime, replaceContent } from '../dom';
import { getLocale, t } from '../i18n';
import { svgIcon } from '../icons';
import { nativeOpenExternal } from '../native-bridge';
import type { AppStore } from '../state';

const ROLE_PRESET_OPTIONS: Array<{ id: AgentRolePreset; label: string }> = [
  { id: 'custom', label: '自定义专职' },
  { id: 'commander', label: '总指挥 (Commander)' },
  { id: 'frontend', label: '前端开发 (Frontend)' },
  { id: 'backend', label: '后端开发 (Backend)' },
  { id: 'qa', label: '独立测试 (QA)' },
  { id: 'reviewer', label: '验收合规 (Reviewer)' },
  { id: 'ops', label: '运营与内容 (Ops)' },
  { id: 'architect', label: '系统架构师 (Architect)' },
];

function formatHubStars(stars: number): string {
  if (!Number.isFinite(stars) || stars <= 0) return 'NEW';
  return stars >= 1000 ? `${(stars / 1000).toFixed(1)}k` : String(stars);
}

const CHANNEL_LABELS: Record<'feishu' | 'slack' | 'wecom', string> = {
  feishu: '飞书 (Feishu)',
  slack: 'Slack Socket Mode',
  wecom: '企业微信 (WeCom)',
};

export class GatewaysView {
  readonly root: HTMLElement;
  private readonly api: AgentApiClient;
  private readonly store: AppStore;

  private workspaceId = '';
  private bots: SynapseBotProfile[] = [];
  private activeBotId = 'default';
  private editingBot: SynapseBotProfile | null = null;
  private gatewayStatus: GatewayStatusSnapshot = {
    running: false,
    channels: [
      { channel: 'feishu', enabled: false, connected: false, detail: '未启用' },
      { channel: 'slack', enabled: false, connected: false, detail: '未启用' },
      { channel: 'wecom', enabled: false, connected: false, detail: '未启用' },
    ],
    logs: [],
  };

  private readonly botsCardEl: HTMLElement;
  private readonly gatewayCardEl: HTMLElement;
  private readonly logsCardEl: HTMLElement;

  private readonly onLaunchBotsInFleet?: (botIds: string[], title?: string, objectiveHint?: string) => void;
  private readonly getDiscoveredAgents?: () => DiscoveredAgentInfo[];
  private readonly onBotsChanged?: () => void;

  private recommendedSkills: SkillsHubItem[] = [];
  private loadingSkillRecs = false;
  private installingSkillSlug = '';

  constructor(
    api: AgentApiClient,
    store: AppStore,
    onLaunchBotsInFleet?: (botIds: string[], title?: string, objectiveHint?: string) => void,
    getDiscoveredAgents?: () => DiscoveredAgentInfo[],
    onBotsChanged?: () => void
  ) {
    this.api = api;
    this.store = store;
    this.onLaunchBotsInFleet = onLaunchBotsInFleet;
    this.getDiscoveredAgents = getDiscoveredAgents;
    this.onBotsChanged = onBotsChanged;

    this.botsCardEl = el('div', { className: 'card' });
    this.gatewayCardEl = el('div', { className: 'card' });
    this.logsCardEl = el('div', { className: 'card' });

    this.root = el(
      'div',
      { className: 'page-scroll' },
      this.botsCardEl,
      this.gatewayCardEl,
      this.logsCardEl
    );

    this.renderBotsSection();
    this.renderGatewaySection();
    this.renderLogsSection();
  }

  async setWorkspace(workspaceId: string): Promise<void> {
    this.workspaceId = workspaceId;
    this.editingBot = null;
    await this.refresh();
  }

  async refresh(): Promise<void> {
    await Promise.all([this.loadBots(), this.loadGatewayStatus()]);
  }

  handleWsEvent(ev: DaemonWsEvent): void {
    if (ev.type === 'gateway.status') {
      this.gatewayStatus = ev.status;
      this.renderGatewaySection();
      this.renderLogsSection();
    }
  }

  private async loadBots(): Promise<void> {
    if (!this.workspaceId) {
      this.bots = [];
      this.renderBotsSection();
      return;
    }
    try {
      const res = await this.api.listBots(this.workspaceId);
      this.bots = res.bots || [];
      this.activeBotId = res.activeBotId || 'default';
    } catch {
      this.bots = [];
    }
    this.renderBotsSection();
  }

  private async loadGatewayStatus(): Promise<void> {
    try {
      const res = await this.api.getGatewayStatus(this.workspaceId || undefined);
      if (res.status) {
        this.gatewayStatus = res.status;
      }
    } catch {
      // Keep default status
    }
    this.renderGatewaySection();
    this.renderLogsSection();
  }

  private createBlankBot(): SynapseBotProfile {
    const now = new Date().toISOString();
    return {
      id: `bot_${Date.now().toString(36)}`,
      name: '',
      icon: 'bot',
      description: '',
      systemPrompt: '',
      accessMode: 'diff-only',
      tools: {
        autoRag: true,
        graphLinks: true,
        activeNote: true,
        mcpTools: true,
        workflows: false,
      },
      scopeFolders: [],
      engineOverride: '',
      modelOverride: '',
      triggerAliases: [],
      createdAt: now,
      updatedAt: now,
    };
  }

  private async handleSaveBot(bot: SynapseBotProfile): Promise<void> {
    if (!this.workspaceId) {
      this.store.pushToast('warn', '未选择工作区', '请先选择目标工作区。');
      return;
    }
    if (!bot.name.trim()) {
      this.store.pushToast('warn', '名称为空', '请输入专职小助手名称。');
      return;
    }
    try {
      const payload: SynapseBotProfile = {
        ...bot,
        name: bot.name.trim(),
        updatedAt: new Date().toISOString(),
      };
      const res = await this.api.upsertBot(this.workspaceId, { bot: payload });
      this.bots = res.bots || this.bots;
      this.activeBotId = res.activeBotId || this.activeBotId;
      this.editingBot = null;
      this.recommendedSkills = [];
      this.renderBotsSection();
      this.onBotsChanged?.();
      this.store.pushToast('success', '专职小助手已保存', payload.name);
    } catch (err) {
      this.store.pushToast('error', '保存小助手失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async fetchRoleSkillRecommendations(
    role: string,
    rolePreset: AgentRolePreset | undefined,
    background: string,
    objective: string
  ): Promise<void> {
    if (!this.workspaceId) return;
    this.loadingSkillRecs = true;
    this.renderBotsSection();
    try {
      const res = await this.api.recommendSkillsHub(this.workspaceId, {
        role,
        rolePreset,
        background,
        objective,
        limit: 6,
      });
      this.recommendedSkills = res.items || [];
    } catch (err) {
      this.store.pushToast(
        'warn',
        '获取高星技能推荐失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.loadingSkillRecs = false;
      this.renderBotsSection();
    }
  }

  private async equipHubSkillForDraft(draft: SynapseBotProfile, item: SkillsHubItem): Promise<void> {
    if (!this.workspaceId || this.installingSkillSlug) return;
    this.installingSkillSlug = item.slug;
    this.renderBotsSection();
    try {
      const res = await this.api.installSkillFromHub(this.workspaceId, {
        itemId: item.id,
        slug: item.slug,
        name: item.name,
        repo: item.repo,
        repoUrl: item.repoUrl,
        rawSkillUrl: item.rawSkillUrl,
        description: item.description,
      });
      const existing = new Set(draft.equippedSkills || []);
      existing.add(res.slug);
      draft.equippedSkills = [...existing];
      item.installed = true;
      this.store.pushToast(
        'success',
        `已为「${draft.name || '当前角色'}」装备技能 ${res.skillCommand}`,
        `点击下方「保存小助手」即可持久化生效`
      );
    } catch (err) {
      this.store.pushToast(
        'error',
        '装备技能失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.installingSkillSlug = '';
      this.renderBotsSection();
    }
  }

  private async handleToggleGateway(
    enabled: boolean,
    channel: 'all' | 'feishu' | 'slack' | 'wecom'
  ): Promise<void> {
    try {
      const res = await this.api.toggleGateway({
        workspaceId: this.workspaceId || undefined,
        enabled,
        channel,
      });
      if (res.status) {
        this.gatewayStatus = res.status;
      }
      this.renderGatewaySection();
      this.renderLogsSection();
      const target = channel === 'all' ? t('ext.gateways') : CHANNEL_LABELS[channel];
      this.store.pushToast(
        'success',
        `${target}${enabled ? '已开启' : '已关闭'}`,
        getLocale() === 'en-US' ? 'IM Bot connection status synced.' : 'IM 机器人连接状态已同步。'
      );
    } catch (err) {
      this.store.pushToast(
        'error',
        getLocale() === 'en-US' ? 'Failed to toggle IM Bot' : '切换 IM 机器人连接失败',
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  private renderBotEditor(draft: SynapseBotProfile): HTMLElement {
    const nameInput = el('input', {
      className: 'text-input',
      attrs: { type: 'text', value: draft.name, placeholder: '例如：架构审阅专家 / 周报汇总助手' },
    });
    const descInput = el('input', {
      className: 'text-input',
      attrs: { type: 'text', value: draft.description, placeholder: '简短职责描述' },
    });
    const accessSelect = el('select', { className: 'select-input' });
    for (const [val, label] of [
      ['read-only', '只读 (read-only)'],
      ['diff-only', 'Diff 提案保护 (diff-only)'],
      ['write', '允许写入 (write)'],
    ]) {
      accessSelect.appendChild(el('option', { text: label, attrs: { value: val } }));
    }
    accessSelect.value = draft.accessMode;

    const roleSelect = el('select', { className: 'select-input' });
    for (const opt of ROLE_PRESET_OPTIONS) {
      roleSelect.appendChild(el('option', { text: opt.label, attrs: { value: opt.id } }));
    }
    roleSelect.value = draft.rolePreset || 'custom';
    roleSelect.addEventListener('change', () => {
      draft.rolePreset = roleSelect.value as AgentRolePreset;
    });

    const engineSelect = el('select', { className: 'select-input' });
    for (const [val, label] of [
      ['', '跟随工作区默认引擎'],
      ['agy', 'Antigravity CLI'],
      ['claude', 'Claude Code'],
      ['codex', 'Codex CLI'],
      ['api', 'OpenAI-Compat API'],
    ]) {
      engineSelect.appendChild(el('option', { text: label, attrs: { value: val } }));
    }
    engineSelect.value = draft.engineOverride || '';

    const agentSelect = el('select', { className: 'select-input' });
    agentSelect.appendChild(el('option', { text: '跟随上方默认引擎', attrs: { value: '' } }));
    const discovered = this.getDiscoveredAgents?.() || [];
    const agentOpts =
      discovered.length > 0
        ? discovered.map((a) => [a.id, `${a.name}${a.runnable ? '' : ' (仅发现)'}`] as const)
        : ([
            ['teleagent', 'TeleAgent (中国电信)'],
            ['deepseek', 'DeepSeek'],
            ['claude', 'Claude Code'],
            ['codex', 'Codex'],
            ['gpt', 'GPT (OpenAI)'],
            ['qwen', '千问 (Qwen)'],
            ['cursor', 'Cursor'],
            ['workbuddy', 'WorkBuddy'],
          ] as const);
    for (const [val, label] of agentOpts) {
      agentSelect.appendChild(el('option', { text: label, attrs: { value: val } }));
    }
    agentSelect.value = draft.preferredAgentId || '';

    const modelInput = el('input', {
      className: 'text-input',
      attrs: { type: 'text', value: draft.modelOverride || '', placeholder: '可选模型覆盖' },
    });
    const scopeInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        value: (draft.scopeFolders || []).join(', '),
        placeholder: '限定目录 (逗号分隔，留空为全库)',
      },
    });
    const aliasInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        value: (draft.triggerAliases || []).join(', '),
        placeholder: 'IM 触发别名，如 @arch, /review',
      },
    });
    const promptArea = el('textarea', {
      className: 'textarea-input',
      attrs: { rows: 3, placeholder: 'System Prompt：定义专职小助手角色、格式规范与边界...' },
    });
    promptArea.value = draft.systemPrompt || '';

    const toolsState = { ...draft.tools };
    const toolChecks = (
      [
        ['autoRag', 'Auto-RAG 检索'],
        ['graphLinks', '双链图谱展开'],
        ['activeNote', '当前笔记上下文'],
        ['mcpTools', 'MCP 工具调用'],
        ['workflows', '工作流执行'],
      ] as const
    ).map(([key, label]) =>
      el(
        'label',
        { className: 'checkbox-pill' },
        el('input', {
          attrs: { type: 'checkbox', checked: toolsState[key] },
          on: {
            change: (ev) => {
              toolsState[key] = (ev.target as HTMLInputElement).checked;
            },
          },
        }),
        el('span', { text: label })
      )
    );

    return el(
      'form',
      {
        className: 'bot-editor-box',
        on: {
          submit: (ev) => {
            ev.preventDefault();
            const splitCsv = (s: string) =>
              s
                .split(',')
                .map((x) => x.trim())
                .filter(Boolean);
            void this.handleSaveBot({
              ...draft,
              name: nameInput.value,
              description: descInput.value,
              accessMode: accessSelect.value as BotAccessMode,
              rolePreset: roleSelect.value as AgentRolePreset,
              engineOverride: engineSelect.value as EngineMode | '',
              preferredAgentId: agentSelect.value || undefined,
              modelOverride: modelInput.value.trim(),
              scopeFolders: splitCsv(scopeInput.value),
              triggerAliases: splitCsv(aliasInput.value),
              systemPrompt: promptArea.value,
              equippedSkills: draft.equippedSkills || [],
              tools: toolsState,
            });
          },
        },
      },
      el(
        'div',
        { className: 'bot-editor-head' },
        el('strong', { text: draft.name ? `编辑专职小助手: ${draft.name}` : '新建专职小助手' }),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.editingBot = null;
                this.renderBotsSection();
              },
            },
          },
          el('span', { text: '取消' })
        )
      ),
      el(
        'div',
        { className: 'form-grid' },
        el('label', { className: 'field-group' }, el('span', { text: '名称 *' }), nameInput),
        el('label', { className: 'field-group' }, el('span', { text: '岗位角色徽章' }), roleSelect),
        el('label', { className: 'field-group' }, el('span', { text: '权限级别' }), accessSelect),
        el('label', { className: 'field-group' }, el('span', { text: '底层算力引擎' }), agentSelect),
        el('label', { className: 'field-group field-span-2' }, el('span', { text: '角色背景与职责简介' }), descInput),
        el('label', { className: 'field-group' }, el('span', { text: '引擎覆盖 (兼容)' }), engineSelect),
        el('label', { className: 'field-group' }, el('span', { text: '模型覆盖' }), modelInput),
        el('label', { className: 'field-group' }, el('span', { text: '关注目录（可选）' }), scopeInput),
        el('label', { className: 'field-group' }, el('span', { text: 'IM 路由触发词' }), aliasInput),
        el('label', { className: 'field-group field-span-2' }, el('span', { text: 'System Prompt' }), promptArea)
      ),
      el('div', { className: 'chip-row' }, ...toolChecks),
      el(
        'div',
        { className: 'bot-hub-rec-panel' },
        el(
          'div',
          { className: 'bot-hub-rec-head' },
          el(
            'div',
            { className: 'inline-row' },
            svgIcon('spark', 14),
            el('strong', { text: 'Skills Hub 高星技能智能推荐' }),
            draft.equippedSkills && draft.equippedSkills.length > 0
              ? el('span', { className: 'pill fleet-coord-badge', text: `已装备 ${draft.equippedSkills.length} 项` })
              : null
          ),
          el(
            'button',
            {
              className: 'btn btn-secondary btn-xs',
              attrs: { type: 'button', disabled: this.loadingSkillRecs },
              on: {
                click: () => {
                  draft.name = nameInput.value;
                  draft.description = descInput.value;
                  draft.systemPrompt = promptArea.value;
                  draft.rolePreset = roleSelect.value as AgentRolePreset;
                  void this.fetchRoleSkillRecommendations(
                    nameInput.value,
                    roleSelect.value as AgentRolePreset,
                    descInput.value,
                    promptArea.value
                  );
                },
              },
            },
            svgIcon('search', 12),
            el('span', { text: this.loadingSkillRecs ? '正在匹配高星技能...' : '按角色特性推荐高星技能' })
          )
        ),
        draft.equippedSkills && draft.equippedSkills.length > 0
          ? el(
              'div',
              { className: 'chip-row' },
              ...draft.equippedSkills.map((slug) =>
                el(
                  'span',
                  { className: 'file-chip' },
                  el('span', { text: `/${slug}` }),
                  el('button', {
                    className: 'chip-remove-btn',
                    text: 'x',
                    attrs: { type: 'button', title: '卸下该技能' },
                    on: {
                      click: () => {
                        draft.equippedSkills = (draft.equippedSkills || []).filter((x) => x !== slug);
                        this.renderBotsSection();
                      },
                    },
                  })
                )
              )
            )
          : null,
        this.recommendedSkills.length > 0
          ? el(
              'div',
              { className: 'bot-hub-rec-list' },
              ...this.recommendedSkills.map((item) => {
                const isEquipped = (draft.equippedSkills || []).includes(item.slug);
                const isBusy = this.installingSkillSlug === item.slug;
                return el(
                  'div',
                  { className: 'bot-hub-rec-item' },
                  el(
                    'div',
                    { className: 'bot-hub-rec-main' },
                    el(
                      'div',
                      { className: 'inline-row' },
                      el('strong', { text: item.name }),
                      el('span', { className: 'pill skills-star-pill', text: `Star ${formatHubStars(item.stars)}` }),
                      el('span', { className: 'muted-xs', text: item.repo })
                    ),
                    el('div', { className: 'muted-xs', text: item.matchReason || item.description })
                  ),
                  el(
                    'div',
                    { className: 'inline-row' },
                    el(
                      'button',
                      {
                        className: 'btn btn-ghost btn-xs',
                        attrs: { type: 'button' },
                        title: `打开原仓库查看效果与详情：${item.repoUrl}`,
                        on: { click: () => nativeOpenExternal(item.hubUrl || item.repoUrl) },
                      },
                      svgIcon('externalLink', 12),
                      el('span', { text: '原仓库' })
                    ),
                    el(
                      'button',
                      {
                        className: `btn ${isEquipped ? 'btn-secondary' : 'btn-primary'} btn-xs`,
                        attrs: { type: 'button', disabled: isBusy || isEquipped },
                        on: { click: () => void this.equipHubSkillForDraft(draft, item) },
                      },
                      svgIcon(isEquipped ? 'check' : 'plus', 12),
                      el('span', { text: isEquipped ? '已装备' : isBusy ? '装入中...' : '装备' })
                    )
                  )
                );
              })
            )
          : el('div', {
              className: 'muted-xs',
              text: '填写角色名称/背景后点击右上角按钮，将自动从 skills.sh 与 GitHub 匹配 Star 数最高的专属技能。',
            })
      ),
      el(
        'div',
        { className: 'bot-editor-footer' },
        el(
          'button',
          { className: 'btn btn-primary btn-sm', attrs: { type: 'submit' } },
          svgIcon('check', 14),
          el('span', { text: '保存专职小助手' })
        )
      )
    );
  }

  private renderBotsSection(): void {
    const header = el(
      'div',
      { className: 'card-header' },
      el('h3', { className: 'card-title' }, svgIcon('bot', 16), el('span', { text: `专职小助手 (${this.bots.length})` })),
      el(
        'div',
        { className: 'header-btn-group' },
        this.bots.length > 0 && this.onLaunchBotsInFleet
          ? el(
              'button',
              {
                className: 'btn btn-secondary btn-sm',
                title: '把当前工作区的专职助手一键编入多 Agent 自由画布联合协同',
                attrs: { type: 'button', disabled: !this.workspaceId },
                on: {
                  click: () => {
                    const custom = this.bots.filter((b) => b.id !== 'default');
                    const ids = (custom.length >= 2 ? custom : this.bots).map((b) => b.id);
                    this.onLaunchBotsInFleet?.(ids, '多助手协作任务');
                  },
                },
              },
              svgIcon('layers', 13),
              el('span', { text: '全员联合出动' })
            )
          : null,
        el(
          'button',
          {
            className: 'btn btn-primary btn-sm',
            attrs: { type: 'button', disabled: !this.workspaceId },
            on: {
              click: () => {
                this.editingBot = this.createBlankBot();
                this.renderBotsSection();
              },
            },
          },
          svgIcon('plus', 14),
          el('span', { text: '新建小助手' })
        )
      )
    );

    const editorEl = this.editingBot ? this.renderBotEditor(this.editingBot) : null;

    let body: HTMLElement;
    if (!this.workspaceId) {
      body = el('div', { className: 'empty-hint', text: '请先选择工作区以管理专职小助手。' });
    } else if (this.bots.length === 0) {
      body = el('div', { className: 'empty-hint', text: '当前工作区尚未配置自定义专职小助手，可点击右上角快速创建。' });
    } else {
      body = el(
        'div',
        { className: 'cards-grid-3' },
        ...this.bots.map((bot) =>
          el(
            'div',
            { className: `bot-card${bot.id === this.activeBotId ? ' is-selected' : ''}` },
            el(
              'div',
              { className: 'bot-card-head' },
              el(
                'div',
                { className: 'inline-row' },
                renderAgentMoodAvatar({
                  engineMode: bot.preferredAgentId || bot.engineOverride || 'agy',
                  status: 'idle',
                  mood: 'idle',
                  size: 'sm',
                  discovered: this.getDiscoveredAgents?.(),
                  rolePreset: bot.rolePreset || inferRolePreset(bot.name, bot.description, false),
                  roleLabel: bot.name,
                }),
                el('strong', { text: bot.name })
              ),
              el('span', { className: `pill pill-access-${bot.accessMode}`, text: bot.accessMode })
            ),
            bot.description ? el('div', { className: 'bot-card-desc', text: bot.description }) : null,
            el(
              'div',
              { className: 'chip-row' },
              bot.rolePreset && bot.rolePreset !== 'custom'
                ? el('span', {
                    className: 'pill pill-role-badge',
                    text: ROLE_PRESET_OPTIONS.find((r) => r.id === bot.rolePreset)?.label.split(' ')[0] || bot.rolePreset,
                  })
                : null,
              bot.preferredAgentId
                ? el('span', { className: 'pill fleet-coord-badge', text: `引擎: ${bot.preferredAgentId}` })
                : bot.engineOverride
                ? el('span', { className: 'pill pill-subtle', text: bot.engineOverride })
                : null,
              bot.modelOverride ? el('span', { className: 'pill pill-subtle', text: bot.modelOverride }) : null,
              ...(bot.equippedSkills || []).map((sk) => el('code', { className: 'file-chip', text: `/${sk}` })),
              ...(bot.triggerAliases || []).map((al) => el('code', { className: 'file-chip', text: al }))
            ),
            el(
              'div',
              { className: 'bot-card-footer' },
              el('span', { className: 'muted-xs', text: `目录范围: ${bot.scopeFolders?.length ? bot.scopeFolders.join(', ') : '全工作区'}` }),
              el(
                'div',
                { className: 'inline-row' },
                this.onLaunchBotsInFleet
                  ? el(
                      'button',
                      {
                        className: 'btn btn-primary btn-sm',
                        title: '直接将该专职助手派入多 Agent 自由画布干活',
                        attrs: { type: 'button' },
                        on: {
                          click: (ev) => {
                            ev.stopPropagation();
                            const hint = bot.description
                              ? `请「${bot.name}」立即围绕职责开展工作：${bot.description}`
                              : `请「${bot.name}」结合当前工作区上下文立即开始协同任务：`;
                            this.onLaunchBotsInFleet?.([bot.id], `${bot.name} 协同专场`, hint);
                          },
                        },
                      },
                      svgIcon('layers', 12),
                      el('span', { text: '派入画布' })
                    )
                  : null,
                el(
                  'button',
                  {
                    className: 'btn btn-secondary btn-sm',
                    attrs: { type: 'button' },
                    on: {
                      click: () => {
                        this.editingBot = {
                          ...bot,
                          tools: { ...bot.tools },
                          equippedSkills: [...(bot.equippedSkills || [])],
                        };
                        this.recommendedSkills = [];
                        this.renderBotsSection();
                        void this.fetchRoleSkillRecommendations(
                          bot.name,
                          bot.rolePreset,
                          bot.description,
                          bot.systemPrompt
                        );
                      },
                    },
                  },
                  svgIcon('edit', 13),
                  el('span', { text: '编辑' })
                )
              )
            )
          )
        )
      );
    }

    replaceContent(this.botsCardEl, header, editorEl, body);
  }

  private renderGatewaySection(): void {
    const masterSwitch = el(
      'label',
      { className: 'switch-control' },
      el('input', {
        attrs: { type: 'checkbox', checked: this.gatewayStatus.running },
        on: {
          change: (ev) => {
            const next = (ev.target as HTMLInputElement).checked;
            void this.handleToggleGateway(next, 'all');
          },
        },
      }),
      el('span', { className: 'switch-track' }),
      el('span', {
        className: 'switch-label',
        text: this.gatewayStatus.running
          ? getLocale() === 'en-US'
            ? '24x7 IM Bots Running'
            : '24x7 IM 机器人运行中'
          : getLocale() === 'en-US'
            ? 'IM Bots Stopped'
            : 'IM 机器人已停止',
      })
    );

    const header = el(
      'div',
      { className: 'card-header' },
      el(
        'div',
        null,
        el(
          'h3',
          { className: 'card-title' },
          svgIcon('gateway', 16),
          el('span', {
            text:
              getLocale() === 'en-US'
                ? `${t('ext.gateways')} (Feishu / WeCom / Slack)`
                : `${t('ext.gateways')}（飞书 / 企业微信 / Slack）`,
          })
        ),
        el('div', {
          className: 'muted-xs',
          text:
            getLocale() === 'en-US'
              ? 'Connect Feishu, WeCom, and Slack bots to your local VeloSwarm workspace.'
              : '将飞书、企业微信与 Slack 机器人接入本地 VeloSwarm 工作区，支持 24x7 消息触发。',
        })
      ),
      el(
        'div',
        { className: 'header-btn-group' },
        masterSwitch,
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button' },
            on: { click: () => void this.loadGatewayStatus() },
          },
          svgIcon('refresh', 14),
          el('span', { text: '刷新' })
        )
      )
    );

    const channels: GatewayChannelStatus[] =
      this.gatewayStatus.channels?.length > 0
        ? this.gatewayStatus.channels
        : [
            { channel: 'feishu', enabled: false, connected: false, detail: '未启用' },
            { channel: 'slack', enabled: false, connected: false, detail: '未启用' },
            { channel: 'wecom', enabled: false, connected: false, detail: '未启用' },
          ];

    const channelCards = channels.map((ch) =>
      el(
        'div',
        { className: `gateway-channel-card${ch.connected ? ' is-connected' : ''}` },
        el(
          'div',
          { className: 'gateway-ch-head' },
          el(
            'div',
            { className: 'gateway-ch-name' },
            el('span', { className: `status-dot ${ch.connected ? 'dot-ok' : ch.enabled ? 'dot-warn' : 'dot-off'}` }),
            el('strong', { text: CHANNEL_LABELS[ch.channel] || ch.channel })
          ),
          el(
            'label',
            { className: 'switch-control switch-compact' },
            el('input', {
              attrs: { type: 'checkbox', checked: ch.enabled },
              on: {
                change: (ev) => {
                  const next = (ev.target as HTMLInputElement).checked;
                  void this.handleToggleGateway(next, ch.channel);
                },
              },
            }),
            el('span', { className: 'switch-track' })
          )
        ),
        el('div', { className: 'gateway-ch-detail', text: ch.detail || (ch.connected ? '连接正常' : '未连接') }),
        el(
          'div',
          { className: 'muted-xs' },
          ch.lastEventAt ? `最近事件: ${formatRelativeTime(ch.lastEventAt)}` : '尚无路由事件'
        )
      )
    );

    replaceContent(this.gatewayCardEl, header, el('div', { className: 'cards-grid-3' }, ...channelCards));
  }

  private renderLogsSection(): void {
    const logs = this.gatewayStatus.logs || [];
    const header = el(
      'div',
      { className: 'card-header' },
      el('h3', { className: 'card-title' }, svgIcon('shield', 16), el('span', { text: `脱敏消息路由日志 (${logs.length})` })),
      el('span', { className: 'muted-xs', text: '敏感凭证与私密内容已由 VeloSwarm 本地服务自动脱敏' })
    );

    if (logs.length === 0) {
      replaceContent(
        this.logsCardEl,
        header,
        el('div', { className: 'empty-hint', text: '暂无 IM 机器人消息日志。开启飞书 / 企业微信 / Slack 渠道并接收消息后将实时显示。' })
      );
      return;
    }

    const logRows = logs.slice(0, 60).map((entry) =>
      el(
        'div',
        { className: `gateway-log-row log-dir-${entry.direction}` },
        el('span', { className: 'pill pill-subtle', text: entry.channel }),
        el('span', { className: `pill pill-dir-${entry.direction}`, text: entry.direction.toUpperCase() }),
        entry.botId ? el('code', { className: 'file-chip', text: entry.botId }) : null,
        el('span', { className: 'gateway-log-summary', text: entry.summary }),
        el('span', { className: 'muted-xs', text: formatRelativeTime(entry.timestamp) })
      )
    );

    replaceContent(this.logsCardEl, header, el('div', { className: 'gateway-log-list' }, ...logRows));
  }
}
