import type {
  DailyTodoItem,
  DailyTodoPriority,
  WorkHubOverviewResponse,
  WorkspaceProjectPulse,
  WorkspaceScannedTask,
} from '@synapse/shared-protocol';
import type { AgentApiClient } from '../api-client';
import { el, replaceContent } from '../dom';
import { svgIcon } from '../icons';
import type { AppStore } from '../state';

export interface TodayViewCallbacks {
  onOpenChatWithPrompt: (workspaceId: string | undefined, prompt: string) => void;
  onLaunchFleetTask: (opts: {
    workspaceId?: string;
    title: string;
    objective: string;
    botIds?: string[];
  }) => void;
  onSwitchWorkspace: (workspaceId: string, targetTab?: 'chat' | 'fleet' | 'workflows') => void;
  onOpenFileInInspector: (workspaceId: string, relPath: string) => void;
  onOpenFleetRun: (workspaceId: string, runId: string) => void;
}

const PRIORITY_LABELS: Record<DailyTodoPriority, string> = {
  p0: 'P0 紧急',
  p1: 'P1 今日',
  p2: 'P2 稍后',
};

const KIND_LABELS: Record<string, string> = {
  'obsidian-vault': '知识库',
  vscode: '研发项目',
  folder: '工作目录',
};

function getGreetingText(): string {
  const h = new Date().getHours();
  if (h < 6) return '夜深了，注意休息';
  if (h < 12) return '早上好';
  if (h < 18) return '下午好';
  return '晚上好';
}

function formatChineseDate(): string {
  const now = new Date();
  const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  return `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 · ${weekdays[now.getDay()]}`;
}

export class TodayView {
  readonly root: HTMLElement;
  private readonly api: AgentApiClient;
  private readonly store: AppStore;
  private readonly callbacks: TodayViewCallbacks;

  private overview: WorkHubOverviewResponse | null = null;
  private proactiveProposals: Array<{
    id: string;
    workspaceId: string;
    workspaceName: string;
    title: string;
    category: string;
    priority: 'high' | 'medium' | 'low';
    rationale: string;
    evidence: string[];
    suggestedTitle: string;
    suggestedObjective: string;
    status: 'pending' | 'approved' | 'dismissed' | 'launched';
    createdAt: string;
    updatedAt: string;
    launchedRunId?: string;
  }> = [];
  private proactiveLastScannedAt = '';
  private scanningProactive = false;
  private decidingProposalId = '';
  private loading = false;
  private syncingNote = false;
  private runningWorkflowId = '';
  private todoFilter: 'pending' | 'done' | 'all' = 'pending';
  private onlyActiveWorkspace = false;

  // Quick add state
  private draftTitle = '';
  private draftPriority: DailyTodoPriority = 'p1';
  private draftWorkspaceId = '';
  private addingTodo = false;

  private readonly hostEl: HTMLElement;

  constructor(api: AgentApiClient, store: AppStore, callbacks: TodayViewCallbacks) {
    this.api = api;
    this.store = store;
    this.callbacks = callbacks;

    this.hostEl = el('div', { className: 'today-hub-container' });
    this.root = el('div', { className: 'page-scroll today-hub-page' }, this.hostEl);
    this.render();
  }

  async setWorkspace(workspaceId: string): Promise<void> {
    if (!this.draftWorkspaceId && workspaceId) {
      this.draftWorkspaceId = workspaceId;
    }
    await this.refresh(false);
  }

  async refresh(notify = false): Promise<void> {
    this.loading = true;
    this.render();
    try {
      this.overview = await this.api.getWorkHubOverview();
      const activeWsId = this.store.getState().activeWorkspaceId;
      try {
        const pRes = await this.api.listProactiveProposals(activeWsId || undefined);
        this.proactiveProposals = pRes.proposals || [];
        this.proactiveLastScannedAt = pRes.lastScannedAt || '';
      } catch {
        // non-fatal
      }
      if (!this.draftWorkspaceId && activeWsId) {
        this.draftWorkspaceId = activeWsId;
      }
      if (notify) {
        this.store.pushToast(
          'success',
          '今日工作台已刷新',
          `已同步 ${this.overview.stats.activeProjects} 个工作区与 ${this.overview.stats.pendingTodos} 项待办`
        );
      }
    } catch (err) {
      if (notify) {
        this.store.pushToast(
          'error',
          '工作台刷新失败',
          err instanceof Error ? err.message : String(err)
        );
      }
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private async handleAddTodo(): Promise<void> {
    const title = this.draftTitle.trim();
    if (!title || this.addingTodo) return;
    this.addingTodo = true;
    this.render();
    try {
      const wsId = this.draftWorkspaceId || this.store.getState().activeWorkspaceId || undefined;
      await this.api.createDailyTodo({
        title,
        priority: this.draftPriority,
        workspaceId: wsId,
        source: 'manual',
      });
      this.draftTitle = '';
      await this.refresh(false);
    } catch (err) {
      this.store.pushToast('error', '添加待办失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.addingTodo = false;
      this.render();
    }
  }

  private async handleToggleTodo(todo: DailyTodoItem): Promise<void> {
    const nextDone = !todo.done;
    todo.done = nextDone;
    this.render();
    try {
      await this.api.updateDailyTodo(todo.id, { done: nextDone });
      await this.refresh(false);
    } catch (err) {
      todo.done = !nextDone;
      this.render();
      this.store.pushToast('error', '更新状态失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async handleDeleteTodo(todo: DailyTodoItem): Promise<void> {
    try {
      await this.api.deleteDailyTodo(todo.id);
      await this.refresh(false);
    } catch (err) {
      this.store.pushToast('error', '删除待办失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async handleAdoptScannedTask(task: WorkspaceScannedTask): Promise<void> {
    try {
      await this.api.createDailyTodo({
        title: task.text,
        priority: 'p1',
        workspaceId: task.workspaceId,
        source: 'scanned',
        sourcePath: task.filePath,
      });
      this.store.pushToast('success', '已收入今日待办', `[${task.workspaceName}] ${task.text}`);
      await this.refresh(false);
    } catch (err) {
      this.store.pushToast('error', '收入待办失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async handleSyncDailyNote(): Promise<void> {
    const activeWsId =
      this.store.getState().activeWorkspaceId || this.overview?.projects[0]?.workspaceId;
    if (!activeWsId || this.syncingNote) return;
    this.syncingNote = true;
    this.render();
    try {
      const res = await this.api.syncDailyWorkNote(activeWsId);
      this.store.pushToast(
        'success',
        '今日工作记录已保存为 Markdown',
        `已写入 ${res.path}（共 ${res.todoCount} 项，已完成 ${res.completedCount} 项）`
      );
      this.callbacks.onOpenFileInInspector(res.workspaceId, res.path);
    } catch (err) {
      this.store.pushToast('error', '保存工作日报失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.syncingNote = false;
      this.render();
    }
  }

  private handleMorningBriefing(): void {
    const ov = this.overview;
    const activeWsId = this.store.getState().activeWorkspaceId || ov?.projects[0]?.workspaceId;
    const pendingList = (ov?.todos || [])
      .filter((t) => !t.done)
      .slice(0, 8)
      .map((t) => `- [${t.priority.toUpperCase()}]${t.workspaceName ? ` (${t.workspaceName})` : ''} ${t.title}`)
      .join('\n');
    const projectSummary = (ov?.projects || [])
      .map(
        (p) =>
          `- ${p.name}: ${p.phaseHint || p.recentNoteHint || '常规推进中'}（待处理扫描项 ${p.scannedTaskCount}）`
      )
      .join('\n');

    const prompt = [
      `请作为我的「今日日常工作总管」，结合当前工作区文件与以下实时待办/项目状态，帮我生成今天的【晨间工作简报与时间盒排期】：`,
      '',
      '当前待办队列：',
      pendingList || '- （暂无手动待办，请结合工作区近期文档梳理今日优先事项）',
      '',
      '活跃项目态势：',
      projectSummary || '- （读取当前工作区上下文）',
      '',
      '请输出：1) 今日最优先的 3 项核心任务；2) 上午/下午建议执行顺序；3) 哪些事项适合交给多 Agent 并行处理。',
    ].join('\n');

    this.callbacks.onOpenChatWithPrompt(activeWsId, prompt);
  }

  private async handleRunWorkflow(workspaceId: string, wfId: string, wfName: string): Promise<void> {
    if (this.runningWorkflowId) return;
    this.runningWorkflowId = wfId;
    this.render();
    try {
      const res = await this.api.runWorkflow(wfId, { workspaceId });
      this.store.pushToast('success', '例行工作流已触发', `${wfName} 已开始执行`);
      if (res.fleetRunId) {
        this.callbacks.onOpenFleetRun(workspaceId, res.fleetRunId);
      } else {
        await this.refresh(false);
      }
    } catch (err) {
      this.store.pushToast('error', '工作流触发失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.runningWorkflowId = '';
      this.render();
    }
  }

  private async handleScanProactive(): Promise<void> {
    if (this.scanningProactive) return;
    this.scanningProactive = true;
    this.render();
    try {
      const activeWsId = this.store.getState().activeWorkspaceId || undefined;
      const res = await this.api.scanProactiveProposals(activeWsId);
      this.proactiveProposals = res.proposals || [];
      this.proactiveLastScannedAt = res.scannedAt || '';
      this.store.pushToast(
        'success',
        '主动巡检提案已生成',
        `基于工作区近期内容整理了 ${res.addedCount} 条待确认建议`
      );
    } catch (err) {
      this.store.pushToast(
        'error',
        '主动巡检失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.scanningProactive = false;
      this.render();
    }
  }

  private async handleDecideProposal(
    proposalId: string,
    action: 'approve' | 'dismiss'
  ): Promise<void> {
    if (this.decidingProposalId) return;
    this.decidingProposalId = proposalId;
    this.render();
    try {
      const res = await this.api.decideProactiveProposal(proposalId, action);
      if (action === 'approve' && res.runId) {
        const prop = this.proactiveProposals.find((p) => p.id === proposalId);
        this.store.pushToast(
          'success',
          '已确认并启动多 Agent 任务',
          prop?.suggestedTitle || '正在切换到协同画布'
        );
        if (prop) {
          this.callbacks.onOpenFleetRun(prop.workspaceId, res.runId);
        }
      } else if (action === 'dismiss') {
        this.store.pushToast('info', '已忽略该条建议', '已从待确认列表移除');
      }
      const activeWsId = this.store.getState().activeWorkspaceId || undefined;
      const latest = await this.api.listProactiveProposals(activeWsId);
      this.proactiveProposals = latest.proposals || [];
    } catch (err) {
      this.store.pushToast(
        'error',
        action === 'approve' ? '启动协同任务失败' : '操作失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.decidingProposalId = '';
      this.render();
    }
  }

  private render(): void {
    const ov = this.overview;
    const activeWsId = this.store.getState().activeWorkspaceId;
    const stats = ov?.stats || {
      pendingTodos: 0,
      completedToday: 0,
      activeProjects: this.store.getState().workspaces.length,
      activeFleetRuns: 0,
      pendingProposals: 0,
    };

    // 1. Top Greeting & Pulse Strip
    const headerStrip = el(
      'div',
      { className: 'today-hero-bar' },
      el(
        'div',
        { className: 'today-hero-left' },
        el(
          'div',
          { className: 'today-hero-title-row' },
          el('h2', { className: 'today-hero-title', text: getGreetingText() }),
          el('span', { className: 'pill pill-subtle', text: formatChineseDate() })
        ),
        el(
          'div',
          { className: 'today-kpi-strip' },
          el('span', { className: 'today-kpi-chip is-accent', text: `待办 ${stats.pendingTodos}` }),
          el('span', { className: 'today-kpi-chip is-done', text: `今日完成 ${stats.completedToday}` }),
          el('span', { className: 'today-kpi-chip', text: `活跃项目 ${stats.activeProjects}` }),
          stats.activeFleetRuns > 0
            ? el('span', { className: 'today-kpi-chip is-busy', text: `协同运行中 ${stats.activeFleetRuns}` })
            : null,
          stats.pendingProposals > 0
            ? el('span', { className: 'today-kpi-chip is-warn', text: `待审 Diff ${stats.pendingProposals}` })
            : null
        )
      ),
      el(
        'div',
        { className: 'today-hero-actions' },
        el(
          'button',
          {
            className: 'btn btn-primary btn-sm',
            attrs: { type: 'button' },
            on: { click: () => this.handleMorningBriefing() },
          },
          svgIcon('spark', 13),
          el('span', { text: '生成今日晨报' })
        ),
        el(
          'button',
          {
            className: 'btn btn-secondary btn-sm',
            attrs: { type: 'button', disabled: this.syncingNote },
            on: { click: () => void this.handleSyncDailyNote() },
          },
          svgIcon('fileText', 13),
          el('span', { text: this.syncingNote ? '保存中...' : '生成今日复盘' })
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button', disabled: this.loading },
            on: { click: () => void this.refresh(true) },
          },
          svgIcon('refresh', 13),
          el('span', { text: this.loading ? '刷新中...' : '刷新' })
        )
      )
    );

    // 2. Left Column: Daily Todos + Auto-Scanned Workspace Tasks
    const workspaces = ov?.projects || [];
    const allTodos = ov?.todos || [];
    const existingTodoTitles = new Set(allTodos.map((t) => t.title.trim().toLowerCase()));

    const filteredTodos = allTodos
      .filter((t) => {
        if (this.todoFilter === 'pending' && t.done) return false;
        if (this.todoFilter === 'done' && !t.done) return false;
        if (this.onlyActiveWorkspace && activeWsId && t.workspaceId !== activeWsId) return false;
        return true;
      })
      .sort((a, b) => {
        if (a.done !== b.done) return a.done ? 1 : -1;
        const pRank = { p0: 0, p1: 1, p2: 2 };
        return pRank[a.priority] - pRank[b.priority];
      });

    const addInput = el('input', {
      className: 'text-input today-add-input',
      attrs: {
        type: 'text',
        placeholder: '输入今天要推进的事，回车立即加入队列...',
      },
      on: {
        keydown: (ev) => {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            void this.handleAddTodo();
          }
        },
      },
    });
    addInput.value = this.draftTitle;
    addInput.addEventListener('input', () => {
      this.draftTitle = addInput.value;
    });

    const wsSelect = el(
      'select',
      {
        className: 'select-input today-add-select',
        on: {
          change: (ev) => {
            this.draftWorkspaceId = (ev.target as HTMLSelectElement).value;
          },
        },
      },
      el('option', { text: '不限工作区', attrs: { value: '', selected: !this.draftWorkspaceId } }),
      ...workspaces.map((w) =>
        el('option', {
          text: w.name,
          attrs: { value: w.workspaceId, selected: w.workspaceId === this.draftWorkspaceId },
        })
      )
    );

    const priSelect = el(
      'select',
      {
        className: 'select-input today-add-select',
        on: {
          change: (ev) => {
            this.draftPriority = (ev.target as HTMLSelectElement).value as DailyTodoPriority;
          },
        },
      },
      ...(['p0', 'p1', 'p2'] as DailyTodoPriority[]).map((p) =>
        el('option', {
          text: PRIORITY_LABELS[p],
          attrs: { value: p, selected: this.draftPriority === p },
        })
      )
    );

    const pendingCount = allTodos.filter((t) => !t.done).length;
    const doneCount = allTodos.filter((t) => t.done).length;

    const todoRows =
      filteredTodos.length > 0
        ? filteredTodos.map((todo) =>
            el(
              'div',
              { className: `today-todo-row${todo.done ? ' is-done' : ''}` },
              el(
                'button',
                {
                  className: `today-todo-check${todo.done ? ' is-checked' : ''}`,
                  title: todo.done ? '标记为未完成' : '标记为已完成',
                  attrs: { type: 'button' },
                  on: { click: () => void this.handleToggleTodo(todo) },
                },
                todo.done ? svgIcon('check', 12) : null
              ),
              el(
                'div',
                { className: 'today-todo-body' },
                el(
                  'div',
                  { className: 'today-todo-title-line' },
                  el('span', { className: `today-pri-dot pri-${todo.priority}`, text: todo.priority.toUpperCase() }),
                  el('span', { className: 'today-todo-title', text: todo.title })
                ),
                el(
                  'div',
                  { className: 'today-todo-meta' },
                  todo.workspaceName
                    ? el('span', { className: 'today-ws-tag', text: todo.workspaceName })
                    : null,
                  todo.sourcePath && todo.workspaceId
                    ? el('button', {
                        className: 'today-source-link',
                        text: todo.sourcePath,
                        attrs: { type: 'button' },
                        on: {
                          click: () =>
                            this.callbacks.onOpenFileInInspector(todo.workspaceId!, todo.sourcePath!),
                        },
                      })
                    : null
                )
              ),
              el(
                'div',
                { className: 'today-todo-actions' },
                !todo.done
                  ? el(
                      'button',
                      {
                        className: 'btn btn-ghost btn-xs',
                        title: '在对应工作区开启对话直接处理此任务',
                        attrs: { type: 'button' },
                        on: {
                          click: () =>
                            this.callbacks.onOpenChatWithPrompt(
                              todo.workspaceId || activeWsId,
                              `请协助我直接推进并完成以下今日待办事项：\n- 任务：${todo.title}${
                                todo.sourcePath ? `\n- 参考文件：${todo.sourcePath}` : ''
                              }\n请先给出精简执行步骤，然后直接着手落地产出。`
                            ),
                        },
                      },
                      svgIcon('chat', 12),
                      el('span', { text: '对话办' })
                    )
                  : null,
                !todo.done
                  ? el(
                      'button',
                      {
                        className: 'btn btn-ghost btn-xs',
                        title: '拉起多 Agent 协同战班并行攻克此任务',
                        attrs: { type: 'button' },
                        on: {
                          click: () =>
                            this.callbacks.onLaunchFleetTask({
                              workspaceId: todo.workspaceId || activeWsId,
                              title: todo.title.slice(0, 28),
                              objective: `今日重点待办推进：${todo.title}${
                                todo.sourcePath ? `（关联上下文：${todo.sourcePath}）` : ''
                              }\n请分工协作、交叉核验，最终交付可直接验收的落地结果。`,
                            }),
                        },
                      },
                      svgIcon('layers', 12),
                      el('span', { text: '多 Agent 办' })
                    )
                  : null,
                el(
                  'button',
                  {
                    className: 'icon-btn',
                    title: '删除此待办',
                    attrs: { type: 'button' },
                    on: { click: () => void this.handleDeleteTodo(todo) },
                  },
                  svgIcon('trash', 12)
                )
              )
            )
          )
        : [
            el('div', {
              className: 'empty-hint',
              text:
                this.todoFilter === 'done'
                  ? '今日还没有勾选已完成的任务。'
                  : '队列很清爽。可以在上方快速记一条待办，或从下方「工作区自动发现」一键收入今日队列。',
            }),
          ];

    const todosCard = el(
      'section',
      { className: 'card today-card' },
      el(
        'div',
        { className: 'today-card-head' },
        el(
          'div',
          { className: 'inline-row' },
          svgIcon('check', 15),
          el('h3', { text: '今日待办与执行队列' })
        ),
        el(
          'div',
          { className: 'inline-row' },
          ...(
            [
              { id: 'pending', label: `待办 ${pendingCount}` },
              { id: 'done', label: `已完成 ${doneCount}` },
              { id: 'all', label: `全部 ${allTodos.length}` },
            ] as Array<{ id: 'pending' | 'done' | 'all'; label: string }>
          ).map((f) =>
            el('button', {
              className: `glass-chip${this.todoFilter === f.id ? ' is-active' : ''}`,
              text: f.label,
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.todoFilter = f.id;
                  this.render();
                },
              },
            })
          ),
          el('button', {
            className: `glass-chip${this.onlyActiveWorkspace ? ' is-active' : ''}`,
            text: '仅当前区',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.onlyActiveWorkspace = !this.onlyActiveWorkspace;
                this.render();
              },
            },
          })
        )
      ),
      el(
        'div',
        { className: 'today-add-bar' },
        addInput,
        wsSelect,
        priSelect,
        el('button', {
          className: 'btn btn-primary btn-sm',
          text: this.addingTodo ? '...' : '添加',
          attrs: { type: 'button', disabled: this.addingTodo },
          on: { click: () => void this.handleAddTodo() },
        })
      ),
      el('div', { className: 'today-todo-list' }, ...todoRows)
    );

    // Scanned Markdown Tasks Card
    const availableScanned = (ov?.scannedTasks || []).filter(
      (t) => !existingTodoTitles.has(t.text.trim().toLowerCase())
    );
    const scannedCard = el(
      'section',
      { className: 'card today-card' },
      el(
        'div',
        { className: 'today-card-head' },
        el(
          'div',
          { className: 'inline-row' },
          svgIcon('radar', 15),
          el('h3', { text: '工作区文档未完成事项 (- [ ])' }),
          el('span', { className: 'pill pill-subtle', text: String(availableScanned.length) })
        )
      ),
      availableScanned.length > 0
        ? el(
            'div',
            { className: 'today-scanned-list' },
            ...availableScanned.slice(0, 10).map((task) =>
              el(
                'div',
                { className: 'today-scanned-row' },
                el(
                  'div',
                  { className: 'today-scanned-info' },
                  el('span', { className: 'today-scanned-text', text: task.text }),
                  el(
                    'div',
                    { className: 'today-todo-meta' },
                    el('span', { className: 'today-ws-tag', text: task.workspaceName }),
                    el('button', {
                      className: 'today-source-link',
                      text: task.filePath,
                      attrs: { type: 'button' },
                      on: {
                        click: () =>
                          this.callbacks.onOpenFileInInspector(task.workspaceId, task.filePath),
                      },
                    })
                  )
                ),
                el('button', {
                  className: 'btn btn-secondary btn-xs',
                  text: '+ 收入今日',
                  attrs: { type: 'button' },
                  on: { click: () => void this.handleAdoptScannedTask(task) },
                })
              )
            )
          )
        : el('div', {
            className: 'empty-hint',
            text: '各工作区近期文档中的 - [ ] 待办均已同步或暂无遗漏项。',
          })
    );

    // 3. Right Column: Cross-Workspace Project Pulse + Active Routines & Specialist Bots
    const projectCards = workspaces.map((p: WorkspaceProjectPulse) => {
      const isActive = p.workspaceId === activeWsId;
      return el(
        'div',
        { className: `today-project-card${isActive ? ' is-active' : ''}` },
        el(
          'div',
          { className: 'today-project-head' },
          el(
            'div',
            { className: 'inline-row' },
            el('strong', { className: 'today-project-name', text: p.name }),
            el('span', { className: 'pill pill-subtle', text: KIND_LABELS[p.kind] || '工作区' }),
            isActive ? el('span', { className: 'pill pill-accent', text: '当前' }) : null
          ),
          el(
            'div',
            { className: 'inline-row' },
            el('button', {
              className: 'btn btn-ghost btn-xs',
              text: '进入',
              attrs: { type: 'button' },
              on: { click: () => this.callbacks.onSwitchWorkspace(p.workspaceId, 'chat') },
            }),
            el('button', {
              className: 'btn btn-secondary btn-xs',
              text: '派战班',
              attrs: { type: 'button' },
              on: {
                click: () =>
                  this.callbacks.onLaunchFleetTask({
                    workspaceId: p.workspaceId,
                    title: `${p.name} 今日推进`,
                    objective: `围绕 ${p.name} 当前最新进度（${
                      p.phaseHint || p.recentNoteHint || '工作区核心文档'
                    }），梳理今日优先任务并分工并行推进。`,
                  }),
              },
            })
          )
        ),
        p.phaseHint || p.recentNoteHint
          ? el('div', {
              className: 'today-project-hint',
              text: p.phaseHint ? `进度：${p.phaseHint}` : `最近活跃：${p.recentNoteHint}`,
            })
          : null,
        el(
          'div',
          { className: 'today-project-stats' },
          el('span', { text: `助手 ${p.botsCount}` }),
          el('span', { text: `工作流 ${p.workflowsCount}` }),
          p.activeFleetCount > 0
            ? el('span', { className: 'is-busy', text: `运行中协同 ${p.activeFleetCount}` })
            : null,
          p.pendingProposalsCount > 0
            ? el('span', { className: 'is-warn', text: `待审 Diff ${p.pendingProposalsCount}` })
            : null,
          p.scannedTaskCount > 0 ? el('span', { text: `文档待办 ${p.scannedTaskCount}` }) : null
        )
      );
    });

    const projectsCard = el(
      'section',
      { className: 'card today-card' },
      el(
        'div',
        { className: 'today-card-head' },
        el(
          'div',
          { className: 'inline-row' },
          svgIcon('workspace', 15),
          el('h3', { text: '我的工作区项目态势' })
        ),
        el('span', { className: 'muted-xs', text: '遵循隐私保险箱隔离' })
      ),
      projectCards.length > 0
        ? el('div', { className: 'today-project-list' }, ...projectCards)
        : el('div', { className: 'empty-hint', text: '尚未加载到工作区，点击右上角刷新或前往工作区管理挂载目录。' })
    );

    const activeProject = workspaces.find((p) => p.workspaceId === activeWsId) || workspaces[0];
    const routinesCard = el(
      'section',
      { className: 'card today-card' },
      el(
        'div',
        { className: 'today-card-head' },
        el(
          'div',
          { className: 'inline-row' },
          svgIcon('zap', 15),
          el('h3', { text: `例行自动化与专职助手${activeProject ? ` · ${activeProject.name}` : ''}` })
        ),
        activeProject
          ? el('button', {
              className: 'btn btn-ghost btn-xs',
              text: '管理工作流',
              attrs: { type: 'button' },
              on: { click: () => this.callbacks.onSwitchWorkspace(activeProject.workspaceId, 'workflows') },
            })
          : null
      ),
      activeProject && activeProject.workflows.length > 0
        ? el(
            'div',
            { className: 'today-wf-list' },
            ...activeProject.workflows.map((wf) =>
              el(
                'div',
                { className: 'today-wf-row' },
                el(
                  'div',
                  { className: 'today-wf-info' },
                  el(
                    'div',
                    { className: 'inline-row' },
                    el('strong', { text: wf.name }),
                    el('span', {
                      className: `pill ${wf.scheduleEnabled ? 'pill-accent' : 'pill-subtle'}`,
                      text: wf.scheduleEnabled
                        ? `定时 · 每 ${Math.round(wf.intervalMinutes / 60) || 1}h`
                        : '手动触发',
                    })
                  ),
                  wf.description ? el('div', { className: 'muted-xs', text: wf.description }) : null
                ),
                el(
                  'button',
                  {
                    className: 'btn btn-secondary btn-xs',
                    attrs: { type: 'button', disabled: this.runningWorkflowId === wf.id },
                    on: {
                      click: () => void this.handleRunWorkflow(activeProject.workspaceId, wf.id, wf.name),
                    },
                  },
                  svgIcon('play', 11),
                  el('span', { text: this.runningWorkflowId === wf.id ? '启动中...' : '运行' })
                )
              )
            )
          )
        : el('div', { className: 'empty-hint', text: '当前工作区暂无例行自动化工作流，可前往「自动化工作流」创建。' }),
      activeProject && activeProject.bots.length > 0
        ? el(
            'div',
            { className: 'today-bots-section' },
            el(
              'div',
              { className: 'today-bots-head' },
              el('span', { className: 'muted-xs', text: `当前工作区助手 (${activeProject.bots.length})` }),
              activeProject.bots.length >= 2
                ? el('button', {
                    className: 'btn btn-ghost btn-xs',
                    text: '全部助手协同',
                    attrs: { type: 'button' },
                    on: {
                      click: () =>
                        this.callbacks.onLaunchFleetTask({
                          workspaceId: activeProject.workspaceId,
                          title: `${activeProject.name} 多助手协同`,
                          objective: `请各位专职助手结合 ${activeProject.name} 当前最新上下文，完成今日核心任务拆解与落地推进。`,
                          botIds: activeProject.bots.map((b) => b.id),
                        }),
                    },
                  })
                : null
            ),
            el(
              'div',
              { className: 'today-bots-chips' },
              ...activeProject.bots.map((bot) =>
                el(
                  'button',
                  {
                    className: 'today-bot-chip',
                    title: bot.roleTitle || bot.name,
                    attrs: { type: 'button' },
                    on: {
                      click: () =>
                        this.callbacks.onOpenChatWithPrompt(
                          activeProject.workspaceId,
                          `@${bot.name} 请基于你的职责（${bot.roleTitle || '专职助手'}），协助我处理当前工作区今天的重点工作：`
                        ),
                    },
                  },
                  svgIcon('bot', 12),
                  el('span', { text: bot.name }),
                  bot.roleTitle ? el('span', { className: 'muted-xs', text: bot.roleTitle }) : null
                )
              )
            )
          )
        : null
    );

    const pendingProactive = this.proactiveProposals.filter((p) => p.status === 'pending');
    const proactiveCard = el(
      'section',
      { className: 'today-card today-proactive-card' },
      el(
        'div',
        { className: 'today-card-head' },
        el(
          'div',
          { className: 'inline-row' },
          svgIcon('spark', 15),
          el('h3', { text: '主动建议 · 待你确认' }),
          pendingProactive.length > 0
            ? el('span', { className: 'today-kpi-chip is-accent', text: `${pendingProactive.length} 条待确认` })
            : null,
          this.proactiveLastScannedAt
            ? el('span', {
                className: 'muted-xs',
                text: `上次巡检 ${new Date(this.proactiveLastScannedAt).toLocaleTimeString('zh-CN', { hour12: false })}`,
              })
            : null
        ),
        el(
          'button',
          {
            className: 'btn btn-primary btn-xs',
            attrs: { type: 'button', disabled: this.scanningProactive },
            on: { click: () => void this.handleScanProactive() },
          },
          svgIcon('refresh', 12),
          el('span', { text: this.scanningProactive ? '正在分析工作区...' : '立即巡检' })
        )
      ),
      pendingProactive.length > 0
        ? el(
            'div',
            { className: 'today-proactive-list' },
            ...pendingProactive.map((prop) =>
              el(
                'div',
                { className: `today-proactive-item priority-${prop.priority}` },
                el(
                  'div',
                  { className: 'today-proactive-item-top' },
                  el(
                    'div',
                    { className: 'inline-row' },
                    el('span', {
                      className: `today-proactive-pri pri-${prop.priority}`,
                      text: prop.priority === 'high' ? '高优先' : prop.priority === 'medium' ? '推荐' : '备选',
                    }),
                    el('span', { className: 'pill pill-subtle', text: prop.category }),
                    el('strong', { className: 'today-proactive-title', text: prop.title })
                  ),
                  el(
                    'div',
                    { className: 'inline-row' },
                    el('button', {
                      className: 'btn btn-primary btn-xs',
                      text: this.decidingProposalId === prop.id ? '启动中...' : '确认并派多 Agent 执行',
                      attrs: { type: 'button', disabled: Boolean(this.decidingProposalId) },
                      on: { click: () => void this.handleDecideProposal(prop.id, 'approve') },
                    }),
                    el('button', {
                      className: 'btn btn-ghost btn-xs',
                      text: '忽略',
                      attrs: { type: 'button', disabled: Boolean(this.decidingProposalId) },
                      on: { click: () => void this.handleDecideProposal(prop.id, 'dismiss') },
                    })
                  )
                ),
                el('p', { className: 'today-proactive-rationale', text: prop.rationale }),
                prop.evidence.length > 0
                  ? el(
                      'div',
                      { className: 'today-proactive-evidence' },
                      el('span', { className: 'muted-xs', text: '依据：' }),
                      ...prop.evidence.map((ev) => el('span', { className: 'pill pill-subtle', text: ev }))
                    )
                  : null
              )
            )
          )
        : el('div', {
            className: 'empty-hint',
            text: '点击右上角「立即巡检」，Agent 会结合当前工作区历史内容与近期改动，给出 2~3 条可执行建议，确认后自动派多 Agent 执行。',
          })
    );

    replaceContent(
      this.hostEl,
      headerStrip,
      proactiveCard,
      el(
        'div',
        { className: 'today-hub-grid' },
        el('div', { className: 'today-hub-col' }, todosCard, scannedCard),
        el('div', { className: 'today-hub-col' }, projectsCard, routinesCard)
      )
    );
  }
}
