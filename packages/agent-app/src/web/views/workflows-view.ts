import type {
  ConnectorSyncRequest,
  DiscoveredAgentInfo,
  FleetCanvasLayoutMode,
  FleetRunStrategy,
  SynapseBotProfile,
  WorkflowRunRecord,
  WorkflowTemplate,
} from '@synapse/shared-protocol';
import type { AgentApiClient } from '../api-client';
import { el, formatRelativeTime, replaceContent } from '../dom';
import { getLocale, t } from '../i18n';
import { svgIcon } from '../icons';
import type { AppStore } from '../state';

interface ConnectorDescriptor {
  id: ConnectorSyncRequest['connector'];
  name: string;
  desc: string;
  payloadLabel: string;
  payloadKey: string;
  payloadPlaceholder: string;
}

const CONNECTORS: ConnectorDescriptor[] = [
  {
    id: 'feishu',
    name: '飞书文档 (Feishu)',
    desc: '拉取飞书云文档与知识库节点，自动转为本地 Markdown 笔记。',
    payloadLabel: '目标文档/知识库 Token (可选)',
    payloadKey: 'token',
    payloadPlaceholder: '留空按工作区默认配置同步',
  },
  {
    id: 'notion',
    name: 'Notion',
    desc: '增量同步 Notion Database 与 Page，保留属性 Frontmatter。',
    payloadLabel: 'Database / Page ID (可选)',
    payloadKey: 'targetId',
    payloadPlaceholder: '留空同步所有已授权目标',
  },
  {
    id: 'evernote',
    name: 'Evernote (.enex)',
    desc: '解析印象笔记 .enex 归档文件，导出附件并支持 AI 清洗排版。',
    payloadLabel: '.enex 本地文件路径',
    payloadKey: 'filePath',
    payloadPlaceholder: '/path/to/export.enex',
  },
  {
    id: 'weread',
    name: '微信读书 (WeRead)',
    desc: '导入微信读书划线与书评，按书籍去重归档至阅读目录。',
    payloadLabel: '导出文本 / 文件路径',
    payloadKey: 'source',
    payloadPlaceholder: '粘贴划线文本或导出文件路径',
  },
  {
    id: 'flomo',
    name: '浮墨笔记 (Flomo)',
    desc: '导入 Flomo HTML/CSV 导出内容，自动保留标签与时间线。',
    payloadLabel: '导出 HTML/CSV 路径或内容',
    payloadKey: 'source',
    payloadPlaceholder: '/path/to/flomo-export.html',
  },
];

export class WorkflowsView {
  readonly root: HTMLElement;
  private readonly api: AgentApiClient;
  private readonly store: AppStore;

  private workspaceId = '';
  private workflows: WorkflowTemplate[] = [];
  private recentRuns: WorkflowRunRecord[] = [];
  private schedules: Record<string, { enabled: boolean; intervalMinutes: number; lastRunAt?: string }> = {};
  private bots: SynapseBotProfile[] = [];
  private builderOpen = false;
  private wfName = '';
  private wfDesc = '';
  private wfPrompt = '';
  private wfStrategy: FleetRunStrategy = 'bots';
  private wfBotIds: string[] = [];
  private wfEngines: string[] = ['teleagent', 'claude', 'deepseek'];
  private wfLayout: FleetCanvasLayoutMode = 'constellation';
  private wfWorktree = false;
  private wfIntervalMin = 1440;
  private wfScheduleEnabled = false;
  private savingWorkflow = false;

  private readonly runningWorkflowIds = new Set<string>();
  private readonly syncingConnectors = new Set<string>();
  private readonly connectorInputs = new Map<string, string>();
  private readonly connectorResults = new Map<string, { ok: boolean; summary: string }>();

  private readonly workflowsCardEl: HTMLElement;
  private readonly runLogsCardEl: HTMLElement;
  private readonly connectorsCardEl: HTMLElement;
  private readonly onOpenFleetRun?: (fleetRunId: string) => void;
  private readonly getDiscoveredAgents?: () => DiscoveredAgentInfo[];

  constructor(
    api: AgentApiClient,
    store: AppStore,
    onOpenFleetRun?: (fleetRunId: string) => void,
    getDiscoveredAgents?: () => DiscoveredAgentInfo[]
  ) {
    this.api = api;
    this.store = store;
    this.onOpenFleetRun = onOpenFleetRun;
    this.getDiscoveredAgents = getDiscoveredAgents;

    this.workflowsCardEl = el('div', { className: 'card' });
    this.runLogsCardEl = el('div', { className: 'card' });
    this.connectorsCardEl = el('div', { className: 'card' });

    this.root = el(
      'div',
      { className: 'page-scroll' },
      this.workflowsCardEl,
      this.runLogsCardEl,
      this.connectorsCardEl
    );

    this.renderWorkflows();
    this.renderRunLogs();
    this.renderConnectors();
  }

  async setWorkspace(workspaceId: string): Promise<void> {
    this.workspaceId = workspaceId;
    await this.refresh();
  }

  async refresh(): Promise<void> {
    try {
      const [res, botsRes] = await Promise.all([
        this.api.listWorkflows(this.workspaceId || undefined),
        this.workspaceId ? this.api.listBots(this.workspaceId).catch(() => ({ bots: [] })) : Promise.resolve({ bots: [] }),
      ]);
      this.workflows = res.workflows || [];
      this.recentRuns = res.recentRuns || [];
      this.schedules = res.schedules || {};
      this.bots = botsRes.bots || [];
    } catch {
      this.workflows = [];
      this.recentRuns = [];
      this.schedules = {};
      this.bots = [];
    }
    this.renderWorkflows();
    this.renderRunLogs();
    this.renderConnectors();
  }

  private async handleSaveFleetWorkflow(): Promise<void> {
    if (!this.workspaceId) return;
    if (!this.wfName.trim() || !this.wfPrompt.trim()) {
      this.store.pushToast('warn', '信息不完整', '请填写工作流名称和协同指令。');
      return;
    }
    this.savingWorkflow = true;
    this.renderWorkflows();
    try {
      const res = await this.api.saveCustomWorkflow({
        workspaceId: this.workspaceId,
        name: this.wfName.trim(),
        description: this.wfDesc.trim() || undefined,
        prompt: this.wfPrompt.trim(),
        intervalMinutes: this.wfIntervalMin,
        scheduleEnabled: this.wfScheduleEnabled,
        fleetConfig: {
          strategy: this.wfStrategy,
          botIds: this.wfStrategy === 'bots' ? [...this.wfBotIds] : undefined,
          engines: this.wfStrategy === 'fanout' ? [...this.wfEngines] : undefined,
          canvasLayout: this.wfLayout,
          worktreeIsolation: this.wfWorktree,
        },
      });
      this.workflows = res.workflows || this.workflows;
      this.wfName = '';
      this.wfDesc = '';
      this.wfPrompt = '';
      this.builderOpen = false;
      this.store.pushToast('success', '多 Agent 自动化工作流已保存', '可随时一键运行或按定时周期自动触发自由画布协同');
      await this.refresh();
    } catch (err) {
      this.store.pushToast('error', '保存工作流失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.savingWorkflow = false;
      this.renderWorkflows();
    }
  }

  private async handleDeleteWorkflow(wf: WorkflowTemplate): Promise<void> {
    if (!this.workspaceId) return;
    try {
      await this.api.deleteCustomWorkflow(this.workspaceId, wf.id);
      this.store.pushToast('info', '已删除自定义工作流', wf.nameZh || wf.name);
      await this.refresh();
    } catch (err) {
      this.store.pushToast('error', '删除失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async handleRunWorkflow(wf: WorkflowTemplate): Promise<void> {
    if (!this.workspaceId) {
      this.store.pushToast('warn', '未选择工作区', '请先选择要执行工作区的目标目录。');
      return;
    }
    this.runningWorkflowIds.add(wf.id);
    this.renderWorkflows();
    try {
      const res = await this.api.runWorkflow(wf.id, {
        workspaceId: this.workspaceId,
      });
      if (res.run) {
        this.recentRuns = [res.run, ...this.recentRuns];
      }
      const fleetRunId = res.fleetRunId || res.run?.fleetRunId;
      this.store.pushToast(
        res.run?.status === 'ok' ? 'success' : 'warn',
        `工作流已执行: ${wf.nameZh || wf.name}`,
        res.run?.summary || res.run?.outputPath || '执行完成'
      );
      if (fleetRunId && this.onOpenFleetRun) {
        this.onOpenFleetRun(fleetRunId);
      }
    } catch (err) {
      this.store.pushToast('error', '工作流执行失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.runningWorkflowIds.delete(wf.id);
      this.renderWorkflows();
      this.renderRunLogs();
    }
  }

  private async handleSyncConnector(desc: ConnectorDescriptor): Promise<void> {
    if (!this.workspaceId) {
      this.store.pushToast('warn', '未选择工作区', '请先选择一个目标工作区。');
      return;
    }
    this.syncingConnectors.add(desc.id);
    this.renderConnectors();
    try {
      const val = (this.connectorInputs.get(desc.id) || '').trim();
      const payload = val ? { [desc.payloadKey]: val } : undefined;
      const res = await this.api.syncConnector(this.workspaceId, {
        workspaceId: this.workspaceId,
        connector: desc.id,
        payload,
      });
      this.connectorResults.set(desc.id, { ok: res.ok, summary: res.summary });
      this.store.pushToast(
        res.ok ? 'success' : 'warn',
        `${desc.name} 同步${res.ok ? '完成' : '异常'}`,
        res.summary
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.connectorResults.set(desc.id, { ok: false, summary: msg });
      this.store.pushToast('error', `${desc.name} 同步失败`, msg);
    } finally {
      this.syncingConnectors.delete(desc.id);
      this.renderConnectors();
    }
  }

  private renderWorkflows(): void {
    const header = el(
      'div',
      { className: 'card-header' },
      el('h3', { className: 'card-title' }, svgIcon('workflow', 16), el('span', { text: `${t('ext.workflows')} (${this.workflows.length})` })),
      el(
        'div',
        { className: 'inline-row' },
        el(
          'button',
          {
            className: `btn ${this.builderOpen ? 'btn-secondary' : 'btn-primary'} btn-sm`,
            attrs: { type: 'button', disabled: !this.workspaceId },
            on: {
              click: () => {
                this.builderOpen = !this.builderOpen;
                this.renderWorkflows();
              },
            },
          },
          svgIcon('plus', 13),
          el('span', { text: this.builderOpen ? '收起编排器' : '新建多 Agent 工作流' })
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button' },
            on: { click: () => void this.refresh() },
          },
          svgIcon('refresh', 14),
          el('span', { text: '刷新' })
        )
      )
    );

    let builderEl: HTMLElement | null = null;
    if (this.builderOpen) {
      const nameIn = el('input', {
        className: 'text-input',
        attrs: { type: 'text', placeholder: '工作流名称（如：每日安全与架构多 Agent 联合复盘）' },
      });
      nameIn.value = this.wfName;
      nameIn.addEventListener('input', () => {
        this.wfName = nameIn.value;
      });

      const descIn = el('input', {
        className: 'text-input',
        attrs: { type: 'text', placeholder: '简短说明（可选）' },
      });
      descIn.value = this.wfDesc;
      descIn.addEventListener('input', () => {
        this.wfDesc = descIn.value;
      });

      const promptIn = el('textarea', {
        className: 'textarea-input',
        attrs: { rows: 2, placeholder: '输入交给多 Agent 协同编排的任务目标与产出要求...' },
      });
      promptIn.value = this.wfPrompt;
      promptIn.addEventListener('input', () => {
        this.wfPrompt = promptIn.value;
      });

      const stratSel = el(
        'select',
        {
          className: 'select-input',
          on: {
            change: (ev) => {
              this.wfStrategy = (ev.target as HTMLSelectElement).value as FleetRunStrategy;
              this.renderWorkflows();
            },
          },
        },
        el('option', { text: '专职助手联合 (Bots)', attrs: { value: 'bots', selected: this.wfStrategy === 'bots' } }),
        el('option', { text: 'Coordinator 自动拆解 DAG', attrs: { value: 'coordinator', selected: this.wfStrategy === 'coordinator' } }),
        el('option', { text: '多引擎并行 PK (Fan-out)', attrs: { value: 'fanout', selected: this.wfStrategy === 'fanout' } })
      );

      const layoutSel = el(
        'select',
        {
          className: 'select-input',
          on: {
            change: (ev) => {
              this.wfLayout = (ev.target as HTMLSelectElement).value as FleetCanvasLayoutMode;
            },
          },
        },
        el('option', { text: '画布布局: 环形分布', attrs: { value: 'constellation', selected: this.wfLayout === 'constellation' } }),
        el('option', { text: '画布布局: 流水线 DAG', attrs: { value: 'pipeline', selected: this.wfLayout === 'pipeline' } }),
        el('option', { text: '画布布局: 星型调度', attrs: { value: 'hub-spoke', selected: this.wfLayout === 'hub-spoke' } }),
        el('option', { text: '画布布局: 网格布局', attrs: { value: 'war-room', selected: this.wfLayout === 'war-room' } })
      );

      const intervalIn = el('input', {
        className: 'text-input',
        attrs: { type: 'number', min: '0', placeholder: '定时间隔(分钟，0=仅手动)' },
      });
      intervalIn.value = String(this.wfIntervalMin);
      intervalIn.addEventListener('input', () => {
        this.wfIntervalMin = Math.max(0, Number(intervalIn.value) || 0);
      });

      let participantRow: HTMLElement | null = null;
      if (this.wfStrategy === 'bots') {
        participantRow = el(
          'div',
          { className: 'chip-row' },
          el('span', { className: 'muted-xs', text: '绑定专职助手 (留空则全员出动):' }),
          ...this.bots.map((b) => {
            const active = this.wfBotIds.includes(b.id);
            return el('button', {
              className: `glass-chip${active ? ' is-active' : ''}`,
              text: b.name,
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.wfBotIds = active
                    ? this.wfBotIds.filter((x) => x !== b.id)
                    : [...this.wfBotIds, b.id];
                  this.renderWorkflows();
                },
              },
            });
          })
        );
      } else if (this.wfStrategy === 'fanout') {
        const discovered = (this.getDiscoveredAgents?.() || []).filter((a) => a.runnable);
        const engineChoices =
          discovered.length > 0
            ? discovered.map((a) => ({ id: a.id, label: a.name }))
            : [
                { id: 'teleagent', label: 'TeleAgent' },
                { id: 'claude', label: 'Claude Code' },
                { id: 'deepseek', label: 'DeepSeek' },
                { id: 'codex', label: 'Codex' },
              ];
        participantRow = el(
          'div',
          { className: 'chip-row' },
          el('span', { className: 'muted-xs', text: '绑定并行 Agent:' }),
          ...engineChoices.slice(0, 15).map((eng) => {
            const active = this.wfEngines.includes(eng.id);
            return el('button', {
              className: `glass-chip${active ? ' is-active' : ''}`,
              text: eng.label,
              attrs: { type: 'button' },
              on: {
                click: () => {
                  if (active && this.wfEngines.length > 1) {
                    this.wfEngines = this.wfEngines.filter((x) => x !== eng.id);
                  } else if (!active) {
                    this.wfEngines = [...this.wfEngines, eng.id];
                  }
                  this.renderWorkflows();
                },
              },
            });
          })
        );
      }

      builderEl = el(
        'div',
        { className: 'workflow-fleet-builder' },
        el('div', { className: 'fleet-spawn-grid' }, nameIn, descIn, intervalIn),
        el('div', { className: 'fleet-spawn-grid' }, stratSel, layoutSel),
        participantRow,
        promptIn,
        el(
          'div',
          { className: 'fleet-drawer-actions' },
          el('button', {
            className: `glass-chip${this.wfScheduleEnabled ? ' is-active' : ''}`,
            text: this.wfScheduleEnabled ? '定时自动触发: 开' : '定时自动触发: 关',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.wfScheduleEnabled = !this.wfScheduleEnabled;
                this.renderWorkflows();
              },
            },
          }),
          el('button', {
            className: `glass-chip${this.wfWorktree ? ' is-active' : ''}`,
            text: this.wfWorktree ? 'Git Worktree 沙箱: 开' : 'Git Worktree 沙箱: 关',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.wfWorktree = !this.wfWorktree;
                this.renderWorkflows();
              },
            },
          }),
          el('button', {
            className: 'btn btn-primary btn-sm',
            text: this.savingWorkflow ? '保存中...' : '保存为协同工作流',
            attrs: { type: 'button', disabled: this.savingWorkflow },
            on: { click: () => void this.handleSaveFleetWorkflow() },
          })
        )
      );
    }

    if (this.workflows.length === 0) {
      replaceContent(
        this.workflowsCardEl,
        header,
        builderEl,
        el(
          'div',
          { className: 'vs-empty-state' },
          el('div', { className: 'vs-empty-icon' }, svgIcon('workflow', 26)),
          el('h3', {
            className: 'vs-empty-title',
            text: getLocale() === 'en-US' ? 'No Workflows Available Yet' : '暂无可用工作流模板',
          }),
          el('p', {
            className: 'vs-empty-desc',
            text:
              getLocale() === 'en-US'
                ? 'VeloSwarm has not loaded workflow templates yet. Retry or create a custom multi-agent workflow above.'
                : 'VeloSwarm 暂未返回工作流模板，可点击重试刷新，或在上方新建多 Agent 协同工作流。',
          }),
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

    const cards = this.workflows.map((wf) => {
      const isRunning = this.runningWorkflowIds.has(wf.id);
      const isFleet = wf.kind === 'fleet' || Boolean(wf.fleetConfig);
      const sched = this.schedules[wf.id];
      return el(
        'div',
        { className: `workflow-card${isFleet ? ' is-fleet-workflow' : ''}` },
        el(
          'div',
          { className: 'workflow-card-head' },
          el('strong', { text: wf.nameZh || wf.name }),
          el(
            'div',
            { className: 'inline-row' },
            isFleet ? el('span', { className: 'pill fleet-coord-badge', text: '多 Agent 编排' }) : null,
            sched?.enabled ? el('span', { className: 'pill pill-worktree', text: '定时运行中' }) : null,
            el('span', { className: 'pill pill-subtle', text: wf.fleetConfig?.strategy || wf.kind })
          )
        ),
        el('div', { className: 'workflow-card-desc', text: wf.descriptionZh || wf.description }),
        wf.fleetConfig
          ? el(
              'div',
              { className: 'chip-row' },
              wf.fleetConfig.canvasLayout
                ? el('span', { className: 'pill pill-subtle', text: `画布: ${wf.fleetConfig.canvasLayout}` })
                : null,
              wf.fleetConfig.botIds?.length
                ? el('span', { className: 'pill pill-subtle', text: `${wf.fleetConfig.botIds.length} 位专职助手` })
                : null,
              wf.fleetConfig.engines?.length
                ? el('span', { className: 'pill pill-subtle', text: `${wf.fleetConfig.engines.length} 个引擎` })
                : null,
              wf.fleetConfig.workers?.length
                ? el('span', { className: 'pill pill-subtle', text: `${wf.fleetConfig.workers.length} 个编排节点` })
                : null
            )
          : null,
        el(
          'div',
          { className: 'workflow-card-footer' },
          el('span', {
            className: 'muted-xs',
            text:
              wf.defaultIntervalMinutes > 0
                ? `周期: 每 ${wf.defaultIntervalMinutes} 分钟`
                : '手动 / 按需触发',
          }),
          el(
            'div',
            { className: 'inline-row' },
            wf.isCustom
              ? el('button', {
                  className: 'btn btn-ghost btn-xs',
                  text: '删除',
                  attrs: { type: 'button' },
                  on: { click: () => void this.handleDeleteWorkflow(wf) },
                })
              : null,
            el(
              'button',
              {
                className: 'btn btn-primary btn-sm',
                attrs: { type: 'button', disabled: isRunning || !this.workspaceId },
                on: { click: () => void this.handleRunWorkflow(wf) },
              },
              svgIcon(isFleet ? 'layers' : 'play', 13),
              el('span', { text: isRunning ? '启动中...' : isFleet ? '运行并进画布' : '立即运行' })
            )
          )
        )
      );
    });

    replaceContent(this.workflowsCardEl, header, builderEl, el('div', { className: 'cards-grid-2' }, ...cards));
  }

  private renderRunLogs(): void {
    const header = el(
      'div',
      { className: 'card-header' },
      el('h3', { className: 'card-title' }, svgIcon('history', 16), el('span', { text: `近期执行记录 (${this.recentRuns.length})` }))
    );

    if (this.recentRuns.length === 0) {
      replaceContent(
        this.runLogsCardEl,
        header,
        el('div', { className: 'empty-hint', text: '暂无工作流执行记录。' })
      );
      return;
    }

    const thead = el(
      'thead',
      null,
      el(
        'tr',
        null,
        el('th', { text: '工作流 ID' }),
        el('th', { text: '状态' }),
        el('th', { text: '产出路径' }),
        el('th', { text: '摘要' }),
        el('th', { text: '执行时间' })
      )
    );

    const tbody = el(
      'tbody',
      null,
      ...this.recentRuns.slice(0, 30).map((run) =>
        el(
          'tr',
          null,
          el('td', null, el('code', { className: 'file-chip', text: run.workflowId })),
          el(
            'td',
            null,
            el('span', {
              className: `status-pill ${run.status === 'ok' ? 'status-completed' : 'status-failed'}`,
              text: run.status.toUpperCase(),
            })
          ),
          el('td', null, run.outputPath ? el('code', { className: 'file-chip', text: run.outputPath }) : '-'),
          el('td', { text: run.summary || '-' }),
          el(
            'td',
            null,
            el(
              'div',
              { className: 'inline-row' },
              el('span', { text: formatRelativeTime(run.executedAt) }),
              run.fleetRunId && this.onOpenFleetRun
                ? el('button', {
                    className: 'btn btn-ghost btn-xs',
                    text: '观战画布',
                    attrs: { type: 'button' },
                    on: { click: () => this.onOpenFleetRun?.(run.fleetRunId!) },
                  })
                : null
            )
          )
        )
      )
    );

    replaceContent(
      this.runLogsCardEl,
      header,
      el('div', { className: 'synapse-table-wrap' }, el('table', { className: 'md-table' }, thead, tbody))
    );
  }

  private renderConnectors(): void {
    const header = el(
      'div',
      { className: 'card-header' },
      el('h3', { className: 'card-title' }, svgIcon('plug', 16), el('span', { text: '外部知识连接器中心' })),
      el('span', { className: 'muted-xs', text: '数据均增量写入当前所选工作区' })
    );

    const cards = CONNECTORS.map((desc) => {
      const isSyncing = this.syncingConnectors.has(desc.id);
      const lastResult = this.connectorResults.get(desc.id);
      const inputEl = el('input', {
        className: 'text-input input-sm',
        attrs: {
          type: 'text',
          value: this.connectorInputs.get(desc.id) || '',
          placeholder: desc.payloadPlaceholder,
        },
        on: {
          input: (ev) => {
            this.connectorInputs.set(desc.id, (ev.target as HTMLInputElement).value);
          },
        },
      });

      return el(
        'div',
        { className: 'connector-card' },
        el('div', { className: 'connector-head' }, el('strong', { text: desc.name })),
        el('div', { className: 'connector-desc', text: desc.desc }),
        el(
          'label',
          { className: 'field-group' },
          el('span', { text: desc.payloadLabel }),
          inputEl
        ),
        lastResult
          ? el('div', {
              className: `connector-result ${lastResult.ok ? 'is-ok' : 'is-err'}`,
              text: lastResult.summary,
            })
          : null,
        el(
          'div',
          { className: 'connector-footer' },
          el(
            'button',
            {
              className: 'btn btn-secondary btn-sm',
              attrs: { type: 'button', disabled: isSyncing || !this.workspaceId },
              on: { click: () => void this.handleSyncConnector(desc) },
            },
            svgIcon('sync', 13),
            el('span', { text: isSyncing ? '同步中...' : '立即同步' })
          )
        )
      );
    });

    replaceContent(this.connectorsCardEl, header, el('div', { className: 'cards-grid-3' }, ...cards));
  }
}
