import type {
  LiveActivityItem,
  MemoryTargetsConfig,
  WorkspaceGraphResponse,
} from '@synapse/shared-protocol';
import type { AgentApiClient, MemoryCompilerStatusResponse } from '../api-client';
import { el, formatBytes, formatRelativeTime, replaceContent } from '../dom';
import { renderKnowledgeGalaxy } from '../galaxy-graph';
import { svgIcon } from '../icons';
import type { AppStore } from '../state';

export class MemoryRadarView {
  readonly root: HTMLElement;
  private workspaceId = '';
  private status: MemoryCompilerStatusResponse | null = null;
  private activities: LiveActivityItem[] = [];
  private graphData: WorkspaceGraphResponse | null = null;
  private loading = false;
  private compiling = false;

  constructor(
    private readonly api: AgentApiClient,
    private readonly store: AppStore,
    private readonly onOpenFile: (relPath: string) => void,
    private readonly onLaunchFleetForCluster?: (title: string, objective: string) => void
  ) {
    this.root = el('div', { className: 'view-scroll liquid-stage' });
    this.render();
  }

  async setWorkspace(workspaceId: string): Promise<void> {
    this.workspaceId = workspaceId;
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (!this.workspaceId) {
      this.status = null;
      this.activities = [];
      this.render();
      return;
    }
    this.loading = true;
    this.render();
    try {
      const [memRes, radarRes, graphRes] = await Promise.all([
        this.api.getMemoryStatus(this.workspaceId),
        this.api.getRadar(this.workspaceId, 16),
        this.api.getWorkspaceGraph(this.workspaceId, 900).catch(() => null),
      ]);
      this.status = memRes;
      this.activities = radarRes.activities || [];
      this.graphData = graphRes;
      this.store.setPinnedCount(memRes.pinnedFiles?.length || 0);
    } catch (err) {
      this.store.pushToast('warn', '加载记忆与活动记录失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private async toggleTarget(key: keyof MemoryTargetsConfig): Promise<void> {
    if (!this.workspaceId || !this.status) return;
    const nextTargets: MemoryTargetsConfig = {
      ...this.status.targets,
      [key]: !this.status.targets[key],
    };
    this.compiling = true;
    this.render();
    try {
      await this.api.compileMemory(this.workspaceId, nextTargets);
      this.store.pushToast('success', '已更新编译目标', `规则已重新编译同步`);
      await this.refresh();
    } catch (err) {
      this.store.pushToast('error', '编译失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.compiling = false;
      this.render();
    }
  }

  private async compileNow(): Promise<void> {
    if (!this.workspaceId) return;
    this.compiling = true;
    this.render();
    try {
      await this.api.compileMemory(this.workspaceId);
      this.store.pushToast('success', '多 Agent 长期记忆编译完成', 'Antigravity / CLAUDE.md / Cursor / AGENTS.md 已同步');
      await this.refresh();
    } catch (err) {
      this.store.pushToast('error', '编译失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.compiling = false;
      this.render();
    }
  }

  private async toggleInject(): Promise<void> {
    if (!this.workspaceId || !this.status) return;
    const next = !this.status.injectInPrompt;
    try {
      await this.api.updateWorkspaceSettings(this.workspaceId, {
        settings: { injectPinnedMemoryInPrompt: next },
      });
      await this.refresh();
    } catch (err) {
      this.store.pushToast('error', '更新失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async addFact(content: string): Promise<void> {
    const clean = content.trim();
    if (!clean || !this.workspaceId) return;
    try {
      await this.api.addMemoryFact(this.workspaceId, { content: clean });
      await this.refresh();
    } catch (err) {
      this.store.pushToast('error', '添加记忆失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async removeFact(factId: string): Promise<void> {
    if (!this.workspaceId) return;
    try {
      await this.api.deleteMemoryFact(this.workspaceId, factId);
      await this.refresh();
    } catch (err) {
      this.store.pushToast('error', '删除记忆失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async unpinFile(relPath: string): Promise<void> {
    if (!this.workspaceId) return;
    try {
      await this.api.pinNoteFile(this.workspaceId, relPath, false);
      this.store.pushToast('info', '已取消置顶', relPath);
      await this.refresh();
    } catch (err) {
      this.store.pushToast('error', '操作失败', err instanceof Error ? err.message : String(err));
    }
  }

  private render(): void {
    if (!this.workspaceId) {
      replaceContent(
        this.root,
        el('div', { className: 'empty-glass-card' }, svgIcon('brain', 28), el('h3', { text: '请先挂载一个工作区' }), el('p', { text: '点击左侧「+ 挂载文件夹」后，即可管理该工作区的长期记忆、同步多 Agent 规则并查看实时活动记录。' }))
      );
      return;
    }

    const ws = this.store.getActiveWorkspace();
    const st = this.status;
    const totalBytes = st?.totalBytes || 0;
    const limitBytes = st?.byteLimit || 24576;
    const pct = Math.min(100, Math.round((totalBytes / limitBytes) * 100));

    // Card 1: Multi-Agent Memory Compiler + 24KB Budget + Pinned Notes + Facts
    const targetDefs: Array<{ key: keyof MemoryTargetsConfig; label: string }> = [
      { key: 'antigravity', label: 'Antigravity' },
      { key: 'claude', label: 'CLAUDE.md' },
      { key: 'cursor', label: 'Cursor .mdc' },
      { key: 'codex', label: 'AGENTS.md' },
    ];

    const targetRow = el(
      'div',
      { className: 'chip-row' },
      ...targetDefs.map((td) => {
        const active = Boolean(st?.targets?.[td.key]);
        return el(
          'button',
          {
            className: `glass-chip${active ? ' is-active' : ''}`,
            attrs: { type: 'button', disabled: this.compiling },
            on: { click: () => void this.toggleTarget(td.key) },
          },
          svgIcon(active ? 'check' : 'plus', 12),
          el('span', { text: td.label })
        );
      })
    );

    const budgetCard = el(
      'div',
      { className: 'budget-wrap' },
      el(
        'div',
        { className: 'budget-meta' },
        el('span', { text: `${(totalBytes / 1024).toFixed(1)} KB / ${(limitBytes / 1024).toFixed(0)} KB` }),
        el('span', { text: `${pct}% 规则字节预算` })
      ),
      el(
        'div',
        { className: 'budget-track' },
        el('div', {
          className: `budget-fill${pct >= 95 ? ' is-over' : pct >= 75 ? ' is-warn' : ''}`,
          style: { width: `${pct}%` },
        })
      )
    );

    const pinnedList = st?.pinnedFiles?.length
      ? el(
          'div',
          { className: 'pin-list' },
          ...st.pinnedFiles.map((f) =>
            el(
              'div',
              { className: 'pin-row' },
              el(
                'button',
                {
                  className: 'pin-main-btn',
                  attrs: { type: 'button' },
                  on: { click: () => this.onOpenFile(f.path) },
                },
                svgIcon('fileText', 14),
                el('span', { className: 'pin-path', text: f.path })
              ),
              el('span', { className: 'muted-xs', text: formatBytes(st.fileSizes?.[f.path] || f.size) }),
              el(
                'button',
                {
                  className: 'btn btn-ghost btn-icon-xs',
                  title: '取消置顶',
                  attrs: { type: 'button' },
                  on: { click: () => void this.unpinFile(f.path) },
                },
                svgIcon('close', 12)
              )
            )
          )
        )
      : el('div', { className: 'muted-hint', text: '尚无置顶笔记。在左侧文件树打开任意 Markdown 笔记并点击「置顶记忆」即可自动编入规则。' });

    const factInput = el('input', {
      className: 'text-input',
      attrs: { type: 'text', placeholder: '添加仅属于当前工作区的长期记忆事实（如：项目技术栈、命名约定、禁用模式）...' },
    });
    const submitFact = () => {
      const val = factInput.value.trim();
      if (!val) return;
      factInput.value = '';
      void this.addFact(val);
    };
    factInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        submitFact();
      }
    });

    const factsList = st?.facts?.length
      ? el(
          'div',
          { className: 'pin-list' },
          ...st.facts.map((fact) =>
            el(
              'div',
              { className: 'pin-row' },
              el('span', { className: 'fact-text', text: fact.content }),
              el(
                'button',
                {
                  className: 'btn btn-ghost btn-icon-xs',
                  title: '删除此条记忆',
                  attrs: { type: 'button' },
                  on: { click: () => void this.removeFact(fact.id) },
                },
                svgIcon('close', 12)
              )
            )
          )
        )
      : el('div', { className: 'muted-hint', text: '暂无自定义记忆事实。每库独立存储，严格零串库。' });

    const memoryCard = el(
      'section',
      { className: 'glass-card' },
      el(
        'div',
        { className: 'card-head' },
        el('div', { className: 'card-title' }, svgIcon('pin', 16), el('span', { text: '多 Agent 长期记忆同步' })),
        el(
          'div',
          { className: 'card-actions' },
          el(
            'button',
            {
              className: `glass-chip${st?.injectInPrompt !== false ? ' is-active' : ''}`,
              attrs: { type: 'button' },
              on: { click: () => void this.toggleInject() },
            },
            svgIcon('spark', 12),
            el('span', { text: st?.injectInPrompt !== false ? '自动注入对话: 开' : '自动注入对话: 关' })
          ),
          el(
            'button',
            {
              className: 'btn btn-primary btn-sm',
              attrs: { type: 'button', disabled: this.compiling },
              on: { click: () => void this.compileNow() },
            },
            svgIcon('refresh', 13),
            el('span', { text: this.compiling ? '编译中...' : '立即编译同步规则' })
          )
        )
      ),
      el(
        'div',
        { className: 'iso-pill-row' },
        el('span', { className: 'mini-badge is-accent' }, svgIcon('lock', 11), el('span', { text: `隔离库：${ws?.name || this.workspaceId}` })),
        st && st.blockedPrivateCount > 0
          ? el('span', { className: 'mini-badge is-warn', text: `隐私防火墙已自动排除 ${st.blockedPrivateCount} 篇私密笔记` })
          : null
      ),
      el('p', { className: 'card-desc', text: '勾选同步目标后，自动将本库置顶笔记与自定义事实编译进 Antigravity (<=24KB)、CLAUDE.md、Cursor .mdc 与 AGENTS.md，保留原有用户规则不覆盖。' }),
      targetRow,
      budgetCard,
      el('div', { className: 'sub-heading', text: `已置顶笔记 (${st?.pinnedFiles?.length || 0})` }),
      pinnedList,
      el('div', { className: 'sub-heading', text: `当前工作区长期记忆事实 (${st?.facts?.length || 0})` }),
      el(
        'div',
        { className: 'inline-form' },
        factInput,
        el(
          'button',
          { className: 'btn btn-primary btn-sm', attrs: { type: 'button' }, on: { click: submitFact } },
          svgIcon('plus', 13),
          el('span', { text: '添加事实' })
        )
      ),
      factsList
    );

    // Card 2: Live Brain Radar Timeline
    const radarTimeline = this.activities.length
      ? el(
          'div',
          { className: 'radar-timeline' },
          ...this.activities.map((act) =>
            el(
              'div',
              { className: 'radar-item' },
              el('span', { className: 'radar-dot' }),
              el(
                'div',
                { className: 'radar-body' },
                el(
                  'div',
                  { className: 'radar-head' },
                  el('span', { className: 'radar-tool', text: act.tool || 'Activity' }),
                  el('span', { className: 'muted-xs', text: formatRelativeTime(act.time) })
                ),
                act.summary ? el('div', { className: 'radar-detail', text: act.summary }) : null,
                act.vaultFilePath
                  ? el(
                      'button',
                      {
                        className: 'glass-chip is-file',
                        attrs: { type: 'button' },
                        on: { click: () => this.onOpenFile(act.vaultFilePath || '') },
                      },
                      svgIcon('fileText', 12),
                      el('span', { text: act.vaultFilePath })
                    )
                  : null
              )
            )
          )
        )
      : el('div', { className: 'muted-hint', text: this.loading ? '正在加载实时活动记录...' : '暂无当前工作区工具调用记录。运行 Antigravity / Claude / Codex 后，相关活动会自动汇总到这里。' });

    const radarCard = el(
      'section',
      { className: 'glass-card' },
      el(
        'div',
        { className: 'card-head' },
        el('div', { className: 'card-title' }, svgIcon('radar', 16), el('span', { text: '实时活动追踪' })),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button' },
            on: { click: () => void this.refresh() },
          },
          svgIcon('refresh', 13),
          el('span', { text: '刷新活动' })
        )
      ),
      el('p', { className: 'card-desc', text: '实时感知当前工作区关联的 AI 读写、检索与思考轨迹，点击文件芯片可直接在右侧预览器打开。' }),
      radarTimeline
    );

    const galaxyCard = el(
      'section',
      { className: 'glass-card galaxy-hero-card' },
      el(
        'div',
        { className: 'card-head' },
        el(
          'div',
          { className: 'card-title' },
          svgIcon('spark', 16),
          el('span', { text: '球形知识图谱（Spherical Knowledge Galaxy）' })
        ),
        el('span', {
          className: 'muted-xs',
          text: '悬停高亮一阶双链邻域 · 滚轮缩放渐显标题 · 选中星团一键派发多 Agent 协同分析',
        })
      ),
      this.graphData
        ? renderKnowledgeGalaxy({
            graph: this.graphData,
            onOpenFile: this.onOpenFile,
            onLaunchFleetForCluster: (title, objective) => {
              this.onLaunchFleetForCluster?.(title, objective);
            },
            onSaveClusterWorkflow: (clusterTitle, prompt) => {
              if (!this.workspaceId) return;
              void this.api
                .saveCustomWorkflow({
                  workspaceId: this.workspaceId,
                  name: `星团巡检 · ${clusterTitle}`,
                  description: `由球形知识图谱创建的「${clusterTitle}」知识星团定期巡检与多 Agent 洞察工作流`,
                  prompt,
                  intervalMinutes: 1440,
                  scheduleEnabled: false,
                  fleetConfig: {
                    strategy: 'bots',
                    canvasLayout: 'constellation',
                    worktreeIsolation: false,
                  },
                })
                .then(() => {
                  this.store.pushToast(
                    'success',
                    '已保存为星团巡检工作流',
                    `「星团巡检 · ${clusterTitle}」已存入自动化工作流，可随时开启定时调度`
                  );
                })
                .catch((err) => {
                  this.store.pushToast(
                    'error',
                    '保存工作流失败',
                    err instanceof Error ? err.message : String(err)
                  );
                });
            },
            onRefresh: () => void this.refresh(),
          })
        : el('div', {
            className: 'muted-hint',
            text: this.loading ? '正在构建球形知识星团图谱...' : '暂无图谱数据，点击刷新重新扫描当前工作区笔记。',
          })
    );

    replaceContent(
      this.root,
      galaxyCard,
      el('div', { className: 'two-col-grid' }, memoryCard, radarCard)
    );
  }
}
