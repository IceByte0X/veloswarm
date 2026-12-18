import type {
  ScannedAgentTaskItem,
  ScannedHostAgent,
  ScannedProjectItem,
  WorkScanReport,
  WorkTaskGroup,
  WorkTaskGroupEntry,
} from '@synapse/shared-protocol';
import { renderAgentMoodAvatar } from './agent-avatar';
import type { AgentApiClient } from './api-client';
import { el, replaceContent } from './dom';
import { svgIcon } from './icons';
import type { AppStore } from './state';

/** Compact relative timestamp matching clean sidebar rhythm: 15m / 3h / 3d */
function formatCompactAge(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

function formatFullTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleString();
}

function agentBadgeTone(agentId: string): string {
  switch (agentId.toLowerCase()) {
    case 'agy':
      return 'is-agy';
    case 'claude':
      return 'is-claude';
    case 'codex':
      return 'is-codex';
    case 'workbuddy':
      return 'is-workbuddy';
    case 'opencode':
      return 'is-opencode';
    case 'veloswarm':
      return 'is-veloswarm';
    case 'dsh':
      return 'is-dsh';
    case 'zcode':
      return 'is-zcode';
    case 'teleagent':
      return 'is-teleagent';
    case 'qclaw':
      return 'is-qclaw';
    case 'codebuddy':
      return 'is-codebuddy';
    default:
      return '';
  }
}

/**
 * Agent-First Waving Chief-of-Staff Work Scanner & Folder Group Manager.
 *
 * Step 1: Scans all installed local Agents on this computer (even when closed!) + live status.
 * Step 2: Scans real tasks/sessions inside each Agent with source Agent tag & last-run age (15m / 3d).
 * Step 3: Full select-all / individual toggle / deselect-all + create/assign folder groups right while selecting.
 */
export class WorkScanModal {
  private overlayEl: HTMLElement | null = null;
  private sheetEl: HTMLElement | null = null;
  private report: WorkScanReport | null = null;
  private scanning = false;
  private adopting = false;
  private scanError = '';

  private activeTab: 'tasks' | 'groups' | 'projects' = 'tasks';
  private taskViewMode: 'by-project' | 'flat' = 'by-project';
  private agentFilter = 'all';
  private searchQuery = '';

  private selectedTaskIds = new Set<string>();
  private selectedProjectPaths = new Set<string>();
  private collapsedGroupIds = new Set<string>();
  private collapsedProjectKeys = new Set<string>();
  private expandedProjectKeys = new Set<string>();
  private expandAllProjects = false;

  private groupMode: 'none' | 'new' | 'existing' = 'new';
  private newGroupName = '';
  private targetGroupId = '';

  private createNewRepoOpen = false;
  private newRepoName = '';
  private newRepoParent = '';

  private keyHandler: ((ev: KeyboardEvent) => void) | null = null;

  constructor(
    private readonly api: AgentApiClient,
    private readonly store: AppStore,
    private readonly callbacks: {
      onAdopted: (firstWorkspaceId?: string) => Promise<void> | void;
      onOpenFleetRun: (workspaceId: string, runId: string) => void;
    }
  ) {}

  open(autoScan = false): void {
    if (this.overlayEl?.isConnected) {
      if (autoScan && !this.scanning) void this.runScan(false);
      return;
    }
    this.scanError = '';
    const sheet = el('div', { className: 'work-scan-sheet' });
    const overlay = el('div', { className: 'work-scan-overlay' }, sheet);
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) this.close();
    });
    document.body.appendChild(overlay);
    this.overlayEl = overlay;
    this.sheetEl = sheet;

    this.keyHandler = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        this.close();
      }
    };
    window.addEventListener('keydown', this.keyHandler);
    this.render();
    if (autoScan) {
      void this.runScan(false);
    }
  }

  close(): void {
    if (this.keyHandler) {
      window.removeEventListener('keydown', this.keyHandler);
      this.keyHandler = null;
    }
    if (this.overlayEl?.isConnected) this.overlayEl.remove();
    this.overlayEl = null;
    this.sheetEl = null;
  }

  private async runScan(forceRefresh: boolean): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    this.scanError = '';
    this.render();
    try {
      const report = await this.api.scanLocalWork(forceRefresh);
      this.report = report;
      this.newRepoParent = report.suggestedNewParentDir || '';
      if (!this.targetGroupId && report.groups.length > 0) {
        this.targetGroupId = report.groups[0].id;
      }
    } catch (err) {
      this.scanError = err instanceof Error ? err.message : String(err);
    } finally {
      this.scanning = false;
      this.render();
    }
  }

  private getFilteredTasks(): ScannedAgentTaskItem[] {
    const all = this.report?.agentTasks || [];
    const q = this.searchQuery.trim().toLowerCase();
    return all.filter((t) => {
      if (this.agentFilter !== 'all' && t.agentId !== this.agentFilter) return false;
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        t.agentName.toLowerCase().includes(q) ||
        t.projectName.toLowerCase().includes(q) ||
        (t.groupName || '').toLowerCase().includes(q)
      );
    });
  }

  private async handleAdoptAndGroup(): Promise<void> {
    if (this.adopting || !this.report) return;
    const allTasks = this.report.agentTasks || [];
    const selectedTasks: WorkTaskGroupEntry[] = allTasks
      .filter((t) => this.selectedTaskIds.has(t.id))
      .map((t) => ({
        id: t.id,
        agentId: t.agentId,
        agentName: t.agentName,
        title: t.title,
        projectName: t.projectName,
        projectPath: t.projectPath,
        lastRunAt: t.lastRunAt,
        kind: t.kind,
        workspaceId: t.workspaceId,
        runId: t.runId,
      }));
    const paths = Array.from(this.selectedProjectPaths);
    const trimmedNewRepo = this.newRepoName.trim();
    const trimmedGroup = this.groupMode === 'new' ? this.newGroupName.trim() : '';
    const existingGroupId = this.groupMode === 'existing' ? this.targetGroupId : '';

    if (selectedTasks.length === 0 && paths.length === 0 && !trimmedNewRepo && !trimmedGroup) {
      this.store.pushToast('info', '尚未选择任何工作', '请勾选要接管的 Agent 任务、项目，或输入新分组名。');
      return;
    }

    this.adopting = true;
    this.render();
    try {
      const res = await this.api.adoptLocalWork({
        paths,
        tasks: selectedTasks,
        newGroupName: trimmedGroup || undefined,
        groupId: existingGroupId || undefined,
        createNew: trimmedNewRepo
          ? { name: trimmedNewRepo, parentDir: this.newRepoParent.trim() || undefined }
          : undefined,
      });

      this.report = {
        ...this.report,
        groups: res.groups || this.report.groups,
      };
      if (res.group) {
        this.targetGroupId = res.group.id;
        // Reflect newly assigned group directly in current task list
        const assignedSet = new Set(selectedTasks.map((x) => x.id));
        this.report.agentTasks = this.report.agentTasks.map((t) =>
          assignedSet.has(t.id) ? { ...t, groupId: res.group!.id, groupName: res.group!.name, adopted: true } : t
        );
      }

      const summaryParts: string[] = [];
      if (res.group) summaryParts.push(`已归入分组「${res.group.name}」(${selectedTasks.length} 项)`);
      if (res.adopted.length > 0) summaryParts.push(`已接管 ${res.adopted.length} 个工作区`);
      this.store.pushToast('success', '接管与分组完成', summaryParts.join(' · ') || '已更新');

      this.selectedTaskIds.clear();
      this.selectedProjectPaths.clear();
      this.newGroupName = '';
      this.newRepoName = '';
      this.createNewRepoOpen = false;

      if (res.adopted.length > 0) {
        await this.callbacks.onAdopted(res.adopted[0]?.workspaceId);
      }
      if (res.group) {
        this.activeTab = 'groups';
      }
    } catch (err) {
      this.store.pushToast('error', '操作失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.adopting = false;
      this.render();
    }
  }

  private async handleDeleteGroup(group: WorkTaskGroup): Promise<void> {
    try {
      const res = await this.api.deleteWorkGroup(group.id);
      if (this.report) {
        this.report.groups = res.groups || [];
        this.report.agentTasks = this.report.agentTasks.map((t) =>
          t.groupId === group.id ? { ...t, groupId: undefined, groupName: undefined } : t
        );
      }
      this.store.pushToast('info', '已删除分组', `已移除分组「${group.name}」（原任务记录保留）`);
      this.render();
    } catch (err) {
      this.store.pushToast('error', '删除分组失败', err instanceof Error ? err.message : String(err));
    }
  }

  private renderHostAgentStrip(agents: ScannedHostAgent[], totalTasks: number): HTMLElement {
    const allChip = el(
      'button',
      {
        className: `work-scan-agent-card${this.agentFilter === 'all' ? ' is-active' : ''}`,
        attrs: { type: 'button' },
        on: {
          click: () => {
            this.agentFilter = 'all';
            this.activeTab = 'tasks';
            this.render(true);
          },
        },
      },
      el(
        'div',
        { className: 'work-scan-agent-top' },
        el('strong', { text: '全部本机 Agent' }),
        el('span', { className: 'work-scan-agent-count', text: `${totalTasks} 项` })
      ),
      el('span', { className: 'work-scan-agent-state', text: `已扫出 ${agents.length} 个有历史任务的 Agent` })
    );

    const visibleAgents = agents.filter((a) => a.taskCount > 0);
    const cards = visibleAgents.map((a) => {
      const active = this.agentFilter === a.agentId;
      const presence = a.presence || (a.runningNow ? 'running' : a.installed ? 'installed' : 'residual');
      const dotCls =
        presence === 'running'
          ? 'work-scan-live-dot is-online'
          : presence === 'residual'
            ? 'work-scan-live-dot is-residual'
            : 'work-scan-live-dot';
      const stateLabel =
        presence === 'running'
          ? '运行中'
          : presence === 'residual'
            ? '已卸载·残留历史'
            : '未打开·已读历史';
      return el(
        'button',
        {
          className: `work-scan-agent-card${active ? ' is-active' : ''}`,
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.agentFilter = active ? 'all' : a.agentId;
              this.activeTab = 'tasks';
              this.render(true);
            },
          },
        },
        el(
          'div',
          { className: 'work-scan-agent-top' },
          el('span', { className: dotCls }),
          el('strong', { text: a.agentName }),
          el('span', { className: 'work-scan-agent-count', text: `${a.taskCount} 项` })
        ),
        el('span', {
          className: 'work-scan-agent-state',
          text: `${a.projectCount ? `${a.projectCount} 个项目 · ` : ''}${stateLabel}${a.latestRunAt ? ` · ${formatCompactAge(a.latestRunAt)}` : ''}`,
        })
      );
    });

    return el(
      'div',
      { className: 'work-scan-agent-strip-wrap' },
      el(
        'div',
        { className: 'work-scan-step-label' },
        el('span', { className: 'work-scan-step-num', text: '1' }),
        el('span', { text: '已扫出历史工作的本机 Agent（仅展示有任务的来源，含未打开与已卸载残留历史，点击筛选）' })
      ),
      el('div', { className: 'work-scan-agent-strip' }, allChip, ...cards)
    );
  }

  private renderProjectTreeTasks(tasks: ScannedAgentTaskItem[]): HTMLElement {
    interface ProjectBucket {
      key: string;
      name: string;
      path: string;
      latestRunAt: string;
      agentNames: string[];
      items: ScannedAgentTaskItem[];
    }
    const buckets = new Map<string, ProjectBucket>();
    for (const t of tasks) {
      const hasRealProj = Boolean(t.projectPath || (t.projectName && t.projectName !== '未绑定目录'));
      const key = t.projectPath
        ? `path:${t.projectPath}`
        : hasRealProj
          ? `name:${t.projectName}`
          : '__unbound__';
      let b = buckets.get(key);
      if (!b) {
        b = {
          key,
          name: hasRealProj ? t.projectName : '未绑定项目目录的对话',
          path: t.projectPath || '',
          latestRunAt: t.lastRunAt,
          agentNames: [t.agentName],
          items: [],
        };
        buckets.set(key, b);
      } else {
        if (!b.agentNames.includes(t.agentName)) b.agentNames.push(t.agentName);
        if (Date.parse(t.lastRunAt) > Date.parse(b.latestRunAt)) b.latestRunAt = t.lastRunAt;
      }
      b.items.push(t);
    }

    const sortedBuckets = Array.from(buckets.values()).sort((a, b) => {
      if (a.key === '__unbound__' && b.key !== '__unbound__') return 1;
      if (b.key === '__unbound__' && a.key !== '__unbound__') return -1;
      return Date.parse(b.latestRunAt) - Date.parse(a.latestRunAt);
    });

    const hasSearch = this.searchQuery.trim().length > 0;
    const nodes = sortedBuckets.map((b, idx) => {
      const isExpanded =
        hasSearch ||
        this.expandAllProjects ||
        this.expandedProjectKeys.has(b.key) ||
        (idx < 5 && !this.collapsedProjectKeys.has(b.key));
      const selectedCount = b.items.filter((it) => this.selectedTaskIds.has(it.id)).length;
      const allInProjSelected = b.items.length > 0 && selectedCount === b.items.length;
      const someInProjSelected = selectedCount > 0 && selectedCount < b.items.length;

      const projCheckbox = el('input', {
        className: 'work-scan-checkbox',
        attrs: {
          type: 'checkbox',
          ...(allInProjSelected ? { checked: 'checked' } : {}),
        },
        on: {
          click: (ev) => ev.stopPropagation(),
          change: () => {
            if (allInProjSelected) {
              for (const it of b.items) this.selectedTaskIds.delete(it.id);
            } else {
              for (const it of b.items) this.selectedTaskIds.add(it.id);
            }
            this.render();
          },
        },
      }) as HTMLInputElement;
      if (someInProjSelected) projCheckbox.indeterminate = true;

      const toggleExpand = () => {
        if (isExpanded) {
          this.expandedProjectKeys.delete(b.key);
          this.collapsedProjectKeys.add(b.key);
          this.expandAllProjects = false;
        } else {
          this.collapsedProjectKeys.delete(b.key);
          this.expandedProjectKeys.add(b.key);
        }
        this.render();
      };

      return el(
        'div',
        { className: `work-scan-proj-group${selectedCount > 0 ? ' has-selected' : ''}` },
        el(
          'div',
          { className: 'work-scan-proj-head', on: { click: () => toggleExpand() } },
          projCheckbox,
          el('span', { className: `work-scan-caret${isExpanded ? ' is-open' : ''}`, text: isExpanded ? '▾' : '▸' }),
          svgIcon('folder', 15),
          el('strong', { className: 'work-scan-proj-name', text: b.name, title: b.path || b.name }),
          el('span', { className: 'work-scan-pill', text: `${b.items.length} 项对话` }),
          selectedCount > 0
            ? el('span', { className: 'work-scan-pill is-selected-count', text: `已选 ${selectedCount}` })
            : null,
          ...b.agentNames.slice(0, 3).map((an) => el('span', { className: 'work-scan-proj-agent-chip', text: an })),
          b.path ? el('span', { className: 'work-scan-proj-path', text: b.path, title: b.path }) : null,
          el('span', {
            className: 'work-scan-age',
            text: formatCompactAge(b.latestRunAt),
            title: `最近活跃：${formatFullTime(b.latestRunAt)}`,
          })
        ),
        isExpanded
          ? el(
              'div',
              { className: 'work-scan-proj-children' },
              ...b.items.map((t) => this.renderTaskRow(t, true))
            )
          : null
      );
    });

    return el(
      'div',
      { className: 'work-scan-proj-tree' },
      el(
        'div',
        { className: 'work-scan-proj-summary-bar' },
        el('span', {
          className: 'muted-xs',
          text: `共 ${sortedBuckets.length} 个项目 · ${tasks.length} 项对话任务（勾选项目可整组全选，点项目名展开/收起对话）`,
        }),
        el('button', {
          className: 'btn btn-ghost btn-xs',
          text: this.expandAllProjects ? '折叠其余项目' : '全部展开',
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.expandAllProjects = !this.expandAllProjects;
              this.collapsedProjectKeys.clear();
              this.expandedProjectKeys.clear();
              this.render();
            },
          },
        })
      ),
      ...nodes
    );
  }

  private renderTaskRow(t: ScannedAgentTaskItem, compactInProject = false): HTMLElement {
    const checked = this.selectedTaskIds.has(t.id);
    const toggle = () => {
      if (this.selectedTaskIds.has(t.id)) this.selectedTaskIds.delete(t.id);
      else this.selectedTaskIds.add(t.id);
      this.render();
    };
    const checkbox = el('input', {
      className: 'work-scan-checkbox',
      attrs: {
        type: 'checkbox',
        ...(checked ? { checked: 'checked' } : {}),
      },
      on: {
        click: (ev) => ev.stopPropagation(),
        change: () => toggle(),
      },
    });

    const showProjectTag = !compactInProject && Boolean(t.projectName && t.projectName !== '未绑定目录');
    const trimmedSummary = String(t.summary || '').trim();
    const showSummary = Boolean(trimmedSummary && trimmedSummary !== t.title.trim());
    const hasMeta = showProjectTag || Boolean(t.groupName) || showSummary;

    return el(
      'div',
      {
        className: `work-scan-task-row${checked ? ' is-selected' : ''}${compactInProject ? ' is-nested' : ''}`,
        on: { click: () => toggle() },
      },
      checkbox,
      el('span', {
        className: `work-scan-agent-tag ${agentBadgeTone(t.agentId)}`,
        text: t.agentName,
      }),
      el(
        'div',
        { className: 'work-scan-task-main' },
        el('span', { className: 'work-scan-task-title', text: t.title, title: t.title }),
        hasMeta
          ? el(
              'div',
              { className: 'work-scan-task-meta' },
              showProjectTag
                ? el('span', { className: 'work-scan-folder-tag', text: t.projectName, title: t.projectPath })
                : null,
              t.groupName
                ? el('span', { className: 'work-scan-group-tag', text: `分组: ${t.groupName}` })
                : null,
              showSummary ? el('span', { className: 'work-scan-task-summary', text: trimmedSummary }) : null
            )
          : null
      ),
      el('span', {
        className: 'work-scan-age',
        text: formatCompactAge(t.lastRunAt),
        title: `上次运行：${formatFullTime(t.lastRunAt)}`,
      })
    );
  }

  private renderGroupsView(groups: WorkTaskGroup[]): HTMLElement {
    if (groups.length === 0) {
      return el(
        'div',
        { className: 'work-scan-empty' },
        el('div', { text: '还没有创建工作分组。' }),
        el('div', {
          className: 'muted-xs',
          text: '切到「Agent 工作清单」，勾选任意任务后在底部直接输入分组名（如：前端重构、API 安全审计、版本发布）即可一键建组！',
        })
      );
    }

    const nodes = groups.map((g) => {
      const collapsed = this.collapsedGroupIds.has(g.id);
      return el(
        'div',
        { className: 'work-scan-folder-group' },
        el(
          'div',
          {
            className: 'work-scan-folder-head',
            on: {
              click: () => {
                if (this.collapsedGroupIds.has(g.id)) this.collapsedGroupIds.delete(g.id);
                else this.collapsedGroupIds.add(g.id);
                this.render();
              },
            },
          },
          svgIcon('folder', 15),
          el('strong', { className: 'work-scan-folder-name', text: g.name }),
          el('span', { className: 'work-scan-pill', text: `${g.items.length} 项任务` }),
          el('span', {
            className: 'work-scan-age',
            text: formatCompactAge(g.updatedAt),
            title: `更新于：${formatFullTime(g.updatedAt)}`,
          }),
          el(
            'button',
            {
              className: 'btn btn-ghost btn-xs',
              title: '删除此分组',
              attrs: { type: 'button' },
              on: {
                click: (ev) => {
                  ev.stopPropagation();
                  void this.handleDeleteGroup(g);
                },
              },
            },
            svgIcon('close', 12)
          )
        ),
        !collapsed
          ? el(
              'div',
              { className: 'work-scan-folder-children' },
              ...g.items.map((it) =>
                el(
                  'div',
                  {
                    className: 'work-scan-folder-item',
                    on: {
                      click: () => {
                        if (it.kind === 'fleet-run' && it.workspaceId && it.runId) {
                          this.callbacks.onOpenFleetRun(it.workspaceId, it.runId);
                          this.close();
                        } else if (it.workspaceId) {
                          void this.callbacks.onAdopted(it.workspaceId);
                          this.close();
                        }
                      },
                    },
                  },
                  el('span', {
                    className: `work-scan-agent-tag ${agentBadgeTone(it.agentId)}`,
                    text: it.agentName,
                  }),
                  el('span', { className: 'work-scan-folder-item-title', text: it.title, title: it.title }),
                  el('span', {
                    className: 'work-scan-age',
                    text: formatCompactAge(it.lastRunAt),
                    title: `上次运行：${formatFullTime(it.lastRunAt)}`,
                  })
                )
              )
            )
          : null
      );
    });

    return el('div', { className: 'work-scan-folder-tree' }, ...nodes);
  }

  private renderProjectRow(p: ScannedProjectItem): HTMLElement {
    const isChecked = this.selectedProjectPaths.has(p.path);
    const toggle = () => {
      if (p.alreadyManaged) return;
      if (this.selectedProjectPaths.has(p.path)) this.selectedProjectPaths.delete(p.path);
      else this.selectedProjectPaths.add(p.path);
      this.render();
    };
    const checkbox = el('input', {
      className: 'work-scan-checkbox',
      attrs: {
        type: 'checkbox',
        ...(p.alreadyManaged || isChecked ? { checked: 'checked' } : {}),
        ...(p.alreadyManaged ? { disabled: 'disabled' } : {}),
      },
      on: {
        click: (ev) => ev.stopPropagation(),
        change: () => toggle(),
      },
    });
    return el(
      'div',
      {
        className: `work-scan-item${isChecked ? ' is-selected' : ''}${p.alreadyManaged ? ' is-managed' : ''}`,
        on: { click: () => toggle() },
      },
      checkbox,
      el(
        'div',
        { className: 'work-scan-item-main' },
        el(
          'div',
          { className: 'work-scan-item-head' },
          el('strong', { className: 'work-scan-item-title', text: p.name }),
          p.branch ? el('span', { className: 'work-scan-pill is-branch', text: p.branch }) : null,
          p.dirtyCount > 0
            ? el('span', { className: 'work-scan-pill is-dirty', text: `${p.dirtyCount} 处未提交` })
            : null,
          p.alreadyManaged ? el('span', { className: 'work-scan-pill is-managed', text: '已接管' }) : null,
          el('span', { className: 'work-scan-age', text: formatCompactAge(p.lastActivityAt) })
        ),
        el('div', { className: 'work-scan-item-path', text: p.path, title: p.path })
      )
    );
  }

  private render(resetScroll = false): void {
    if (!this.sheetEl) return;

    const prevBodyScroll = resetScroll
      ? 0
      : this.sheetEl.querySelector<HTMLElement>('.work-scan-body')?.scrollTop ?? 0;
    const prevStripScroll =
      this.sheetEl.querySelector<HTMLElement>('.work-scan-agent-strip')?.scrollLeft ?? 0;

    const mascot = renderAgentMoodAvatar({
      engineMode: 'teleagent',
      status: this.scanning ? 'working' : 'idle',
      mood: this.scanning ? 'thinking' : 'idle',
      isCoordinator: true,
      size: 'lg',
      sizePx: 68,
    });

    const header = el(
      'div',
      { className: 'work-scan-hero' },
      el('div', { className: `work-scan-mascot${this.scanning ? ' is-scanning' : ' is-waving'}` }, mascot),
      el(
        'div',
        { className: 'work-scan-hero-copy' },
        el('div', { className: 'work-scan-hero-badge', text: '本机 Agent 与工作扫描' }),
        el('h2', {
          className: 'work-scan-hero-title',
          text: this.report
            ? `已扫描到 ${this.report.hostAgents.length} 个本机 Agent 与 ${this.report.agentTasks.length} 项真实工作`
            : '嗨，想先扫描你电脑上所有 Agent（含未打开的）和它们正在推进的工作吗？',
        }),
        el('p', {
          className: 'work-scan-hero-desc',
          text: this.report
            ? `耗时 ${this.report.durationMs}ms · 每项工作均标注来源 Agent 与上次运行时间，支持全选 / 单选 / 取消选择，并可直接归入新建分组。`
            : '步骤 1：扫描本机存活与已安装的 AI Agent（Antigravity / Claude Code / Codex / WorkBuddy / OpenCode / VeloSwarm）；步骤 2：读取各 Agent 历史工作，由你勾选接管或新建分组管理。',
        })
      ),
      el(
        'button',
        {
          className: 'btn btn-ghost btn-xs work-scan-close',
          title: '关闭 (Esc)',
          attrs: { type: 'button' },
          on: { click: () => this.close() },
        },
        svgIcon('close', 15)
      )
    );

    const pinnedNodes: Array<HTMLElement | null> = [];
    const bodyNodes: Array<HTMLElement | null> = [];

    if (this.scanError) {
      bodyNodes.push(el('div', { className: 'work-scan-error', text: `扫描失败：${this.scanError}` }));
    }

    if (!this.report && !this.scanning) {
      bodyNodes.push(
        el(
          'div',
          { className: 'work-scan-welcome-cta' },
          el(
            'button',
            {
              className: 'btn btn-primary work-scan-start-btn',
              attrs: { type: 'button' },
              on: { click: () => void this.runScan(false) },
            },
            svgIcon('radar', 16),
            el('span', { text: '扫描本机所有 Agent 与正在推进的工作' })
          ),
          el(
            'button',
            {
              className: 'btn btn-secondary',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.createNewRepoOpen = true;
                  this.render();
                },
              },
            },
            svgIcon('plus', 15),
            el('span', { text: '直接新建工作仓' })
          )
        )
      );
    } else if (this.scanning) {
      bodyNodes.push(
        el(
          'div',
          { className: 'work-scan-loading' },
          el('div', { className: 'work-scan-spinner' }),
          el('strong', { text: '正在扫描本机全部 Agent 与历史任务...' }),
          el('span', {
            className: 'muted-xs',
            text: '探测 Antigravity · Claude Code · Codex · WorkBuddy · OpenCode · VeloSwarm（离线 App 也会读取磁盘记录）',
          })
        )
      );
    } else if (this.report) {
      const r = this.report;
      pinnedNodes.push(this.renderHostAgentStrip(r.hostAgents, r.agentTasks.length));

      const filteredTasks = this.getFilteredTasks();
      const allFilteredSelected =
        filteredTasks.length > 0 && filteredTasks.every((t) => this.selectedTaskIds.has(t.id));

      // Step 2: View tabs + Search + Select All / Deselect All toolbar
      const searchInput = el('input', {
        className: 'text-input input-xs work-scan-search',
        attrs: { type: 'text', placeholder: '筛选项目名、对话标题或来源 Agent...', 'data-work-scan-search': '1' },
      }) as HTMLInputElement;
      searchInput.value = this.searchQuery;
      searchInput.addEventListener('input', () => {
        const pos = searchInput.selectionStart ?? searchInput.value.length;
        this.searchQuery = searchInput.value;
        this.render(true);
        const nextInput = this.sheetEl?.querySelector<HTMLInputElement>('input[data-work-scan-search="1"]');
        if (nextInput) {
          nextInput.focus();
          nextInput.setSelectionRange(pos, pos);
        }
      });

      pinnedNodes.push(
        el(
          'div',
          { className: 'work-scan-toolbar' },
          el(
            'div',
            { className: 'work-scan-tabs' },
            ...(
              [
                ['tasks', `Agent 工作清单 (${filteredTasks.length})`],
                ['groups', `我的分组 (${r.groups.length})`],
                ['projects', `本地代码仓 (${r.projects.length})`],
              ] as const
            ).map(([id, label]) =>
              el('button', {
                className: `work-scan-tab${this.activeTab === id ? ' is-active' : ''}`,
                text: label,
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    this.activeTab = id;
                    this.render(true);
                  },
                },
              })
            )
          ),
          this.activeTab === 'tasks'
            ? el(
                'div',
                { className: 'work-scan-select-bar' },
                searchInput,
                el(
                  'div',
                  { className: 'work-scan-view-toggle' },
                  el('button', {
                    className: `btn btn-xs${this.taskViewMode === 'by-project' ? ' btn-primary' : ' btn-ghost'}`,
                    text: '按项目',
                    attrs: { type: 'button' },
                    on: {
                      click: () => {
                        this.taskViewMode = 'by-project';
                        this.render();
                      },
                    },
                  }),
                  el('button', {
                    className: `btn btn-xs${this.taskViewMode === 'flat' ? ' btn-primary' : ' btn-ghost'}`,
                    text: '按时间',
                    attrs: { type: 'button' },
                    on: {
                      click: () => {
                        this.taskViewMode = 'flat';
                        this.render();
                      },
                    },
                  })
                ),
                el('button', {
                  className: 'btn btn-secondary btn-xs',
                  text: allFilteredSelected ? '取消全选当前' : `全选当前 (${filteredTasks.length})`,
                  attrs: { type: 'button', disabled: filteredTasks.length === 0 },
                  on: {
                    click: () => {
                      if (allFilteredSelected) {
                        for (const t of filteredTasks) this.selectedTaskIds.delete(t.id);
                      } else {
                        for (const t of filteredTasks) this.selectedTaskIds.add(t.id);
                      }
                      this.render();
                    },
                  },
                }),
                this.selectedTaskIds.size > 0
                  ? el('button', {
                      className: 'btn btn-ghost btn-xs',
                      text: `清空选择 (${this.selectedTaskIds.size})`,
                      attrs: { type: 'button' },
                      on: {
                        click: () => {
                          this.selectedTaskIds.clear();
                          this.render();
                        },
                      },
                    })
                  : null
              )
            : null
        )
      );

      if (this.activeTab === 'tasks') {
        bodyNodes.push(
          filteredTasks.length > 0
            ? this.taskViewMode === 'by-project'
              ? this.renderProjectTreeTasks(filteredTasks)
              : el('div', { className: 'work-scan-task-list' }, ...filteredTasks.map((t) => this.renderTaskRow(t, false)))
            : el('div', { className: 'work-scan-empty', text: '当前筛选条件下没有匹配的任务。' })
        );
      } else if (this.activeTab === 'groups') {
        bodyNodes.push(this.renderGroupsView(r.groups));
      } else {
        const unmanaged = r.projects.filter((p) => !p.alreadyManaged);
        bodyNodes.push(
          el(
            'div',
            { className: 'work-scan-section' },
            unmanaged.length > 0
              ? el(
                  'div',
                  { className: 'work-scan-section-head' },
                  el('span', { className: 'muted-xs', text: '可单独勾选或全选未接管的本地代码仓库' }),
                  el('button', {
                    className: 'btn btn-ghost btn-xs',
                    text:
                      this.selectedProjectPaths.size === unmanaged.length
                        ? '取消全选项目'
                        : `全选未接管 (${unmanaged.length})`,
                    attrs: { type: 'button' },
                    on: {
                      click: () => {
                        if (this.selectedProjectPaths.size === unmanaged.length) {
                          this.selectedProjectPaths.clear();
                        } else {
                          for (const p of unmanaged) this.selectedProjectPaths.add(p.path);
                        }
                        this.render();
                      },
                    },
                  })
                )
              : null,
            el('div', { className: 'work-scan-list' }, ...r.projects.map((p) => this.renderProjectRow(p)))
          )
        );
      }
    }

    if (this.createNewRepoOpen) {
      const nameInput = el('input', {
        className: 'text-input input-sm',
        attrs: { type: 'text', placeholder: '新项目名，如：公众号运营中心' },
      }) as HTMLInputElement;
      nameInput.value = this.newRepoName;
      nameInput.addEventListener('input', () => {
        this.newRepoName = nameInput.value;
      });
      const parentInput = el('input', {
        className: 'text-input input-sm',
        attrs: { type: 'text', placeholder: '父目录路径（留空默认文档目录）' },
      }) as HTMLInputElement;
      parentInput.value = this.newRepoParent;
      parentInput.addEventListener('input', () => {
        this.newRepoParent = parentInput.value;
      });
      bodyNodes.push(
        el(
          'div',
          { className: 'work-scan-create-box' },
          el('strong', { text: '新建专属工作仓并接管' }),
          el(
            'div',
            { className: 'work-scan-create-grid' },
            el('label', { className: 'work-scan-field' }, el('span', { text: '项目名' }), nameInput),
            el('label', { className: 'work-scan-field' }, el('span', { text: '存放目录' }), parentInput)
          )
        )
      );
    }

    const pinnedEl =
      pinnedNodes.length > 0 ? el('div', { className: 'work-scan-pinned' }, ...pinnedNodes) : null;
    const bodyEl = el('div', { className: 'work-scan-body' }, ...bodyNodes);

    // Inline group creation/assignment right inside footer while selecting tasks!
    const existingGroups = this.report?.groups || [];
    const selectedTotal =
      this.selectedTaskIds.size + this.selectedProjectPaths.size + (this.newRepoName.trim() ? 1 : 0);

    const groupModeSelect = el(
      'select',
      {
        className: 'select-input input-xs work-scan-group-select',
        on: {
          change: (ev) => {
            const val = (ev.target as HTMLSelectElement).value;
            if (val === '__new__') {
              this.groupMode = 'new';
            } else if (val === '__none__') {
              this.groupMode = 'none';
            } else {
              this.groupMode = 'existing';
              this.targetGroupId = val;
            }
            this.render();
          },
        },
      },
      el('option', {
        text: '+ 顺手新建分组...',
        attrs: { value: '__new__', ...(this.groupMode === 'new' ? { selected: 'selected' } : {}) },
      }),
      ...existingGroups.map((g) =>
        el('option', {
          text: `归入分组：${g.name}`,
          attrs: {
            value: g.id,
            ...(this.groupMode === 'existing' && this.targetGroupId === g.id ? { selected: 'selected' } : {}),
          },
        })
      ),
      el('option', {
        text: '暂不分组（仅接管）',
        attrs: { value: '__none__', ...(this.groupMode === 'none' ? { selected: 'selected' } : {}) },
      })
    );

    const newGroupInput =
      this.groupMode === 'new'
        ? (() => {
            const inp = el('input', {
              className: 'text-input input-xs work-scan-group-input',
              attrs: { type: 'text', placeholder: '输入分组名，如：前端重构 / 安全审计' },
            }) as HTMLInputElement;
            inp.value = this.newGroupName;
            inp.addEventListener('input', () => {
              this.newGroupName = inp.value;
            });
            return inp;
          })()
        : null;

    const canSubmit = selectedTotal > 0 || (this.groupMode === 'new' && this.newGroupName.trim().length > 0);
    const footer = el(
      'div',
      { className: 'work-scan-footer' },
      el(
        'div',
        { className: 'work-scan-footer-left' },
        el(
          'button',
          {
            className: 'btn btn-secondary btn-xs',
            attrs: { type: 'button', disabled: this.scanning },
            on: { click: () => void this.runScan(true) },
          },
          svgIcon('refresh', 12),
          el('span', { text: '刷新扫描' })
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-xs',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.createNewRepoOpen = !this.createNewRepoOpen;
                this.render();
              },
            },
          },
          svgIcon('plus', 12),
          el('span', { text: this.createNewRepoOpen ? '收起新建仓' : '新建仓' })
        )
      ),
      this.report
        ? el(
            'div',
            { className: 'work-scan-footer-right' },
            this.selectedTaskIds.size > 0 || this.groupMode === 'new' ? groupModeSelect : null,
            this.selectedTaskIds.size > 0 || this.groupMode === 'new' ? newGroupInput : null,
            el(
              'button',
              {
                className: 'btn btn-primary btn-sm',
                attrs: { type: 'button', disabled: this.adopting || !canSubmit },
                on: { click: () => void this.handleAdoptAndGroup() },
              },
              el('span', {
                text: this.adopting
                  ? '处理中...'
                  : this.selectedTaskIds.size > 0 && this.groupMode !== 'none'
                    ? `接管并归入分组 (${this.selectedTaskIds.size} 项)`
                    : selectedTotal > 0
                      ? `确认接管 (${selectedTotal} 项)`
                      : '先勾选任务或输入新分组名',
              })
            )
          )
        : null
    );

    replaceContent(this.sheetEl, header, pinnedEl, bodyEl, footer);
    if (prevBodyScroll > 0) {
      bodyEl.scrollTop = prevBodyScroll;
    }
    if (prevStripScroll > 0) {
      const nextStrip = this.sheetEl.querySelector<HTMLElement>('.work-scan-agent-strip');
      if (nextStrip) nextStrip.scrollLeft = prevStripScroll;
    }
  }
}
