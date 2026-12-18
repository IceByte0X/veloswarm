import type {
  DaemonWsEvent,
  EngineMode,
  FleetRun,
  McpEditProposal,
  ProposalLineComment,
  SnapshotRecord,
} from '@synapse/shared-protocol';
import type { AgentApiClient } from '../api-client';
import { renderDiffViewer } from '../diff';
import { el, formatRelativeTime, replaceContent } from '../dom';
import { svgIcon } from '../icons';
import type { AppStore } from '../state';

type ExtendedProposal = McpEditProposal & { originalContent?: string };

export class ProposalsView {
  readonly root: HTMLElement;
  private readonly api: AgentApiClient;
  private readonly store: AppStore;

  private workspaceId = '';
  private proposals: ExtendedProposal[] = [];
  private snapshots: SnapshotRecord[] = [];
  private fleetRuns: FleetRun[] = [];
  private showResolved = false;

  private readonly originalContentCache = new Map<string, string>();
  private readonly editedContentMap = new Map<string, string>();
  private readonly editingIds = new Set<string>();
  private readonly lineCommentsMap = new Map<string, ProposalLineComment[]>();
  private readonly revisionFeedbackMap = new Map<string, string>();
  private readonly revisionTargetMap = new Map<string, string>();
  private readonly revisionOpenIds = new Set<string>();
  private readonly busyIds = new Set<string>();
  private confirmRollbackId = '';

  private readonly proposalsCardEl: HTMLElement;
  private readonly snapshotsCardEl: HTMLElement;

  constructor(api: AgentApiClient, store: AppStore) {
    this.api = api;
    this.store = store;

    this.proposalsCardEl = el('div', { className: 'card' });
    this.snapshotsCardEl = el('div', { className: 'card' });

    this.root = el('div', { className: 'page-scroll' }, this.proposalsCardEl, this.snapshotsCardEl);

    this.renderProposals();
    this.renderSnapshots();
  }

  async setWorkspace(workspaceId: string): Promise<void> {
    this.workspaceId = workspaceId;
    this.originalContentCache.clear();
    this.editedContentMap.clear();
    this.editingIds.clear();
    this.lineCommentsMap.clear();
    this.revisionFeedbackMap.clear();
    this.revisionTargetMap.clear();
    this.revisionOpenIds.clear();
    this.confirmRollbackId = '';
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (!this.workspaceId) {
      this.proposals = [];
      this.snapshots = [];
      this.store.setPendingProposalCount(0);
      this.renderProposals();
      this.renderSnapshots();
      return;
    }

    await Promise.all([this.loadProposals(), this.loadSnapshots(), this.loadFleetTargets()]);
  }

  private async loadFleetTargets(): Promise<void> {
    if (!this.workspaceId) return;
    try {
      const res = await this.api.listFleetRuns(this.workspaceId);
      this.fleetRuns = res.runs || [];
    } catch {
      this.fleetRuns = [];
    }
  }

  handleWsEvent(ev: DaemonWsEvent): void {
    if (ev.workspaceId && this.workspaceId && ev.workspaceId !== this.workspaceId) {
      return;
    }
    if (ev.type === 'proposal.created') {
      const existing = this.proposals.findIndex((p) => p.id === ev.proposal.id);
      if (existing >= 0) {
        this.proposals[existing] = ev.proposal;
      } else {
        this.proposals = [ev.proposal, ...this.proposals];
      }
      this.syncPendingCount();
      void this.preloadOriginals([ev.proposal]);
      this.renderProposals();
    } else if (ev.type === 'proposal.resolved') {
      this.proposals = this.proposals.map((p) =>
        p.id === ev.proposalId ? { ...p, status: ev.status } : p
      );
      this.syncPendingCount();
      this.renderProposals();
      void this.loadSnapshots();
    }
  }

  private syncPendingCount(): void {
    const pending = this.proposals.filter((p) => p.status === 'pending').length;
    this.store.setPendingProposalCount(pending);
  }

  private async loadProposals(): Promise<void> {
    if (!this.workspaceId) return;
    try {
      const res = await this.api.listProposals(this.workspaceId);
      this.proposals = (res.proposals || []) as ExtendedProposal[];
      this.syncPendingCount();
      await this.preloadOriginals(this.proposals);
    } catch {
      this.proposals = [];
      this.syncPendingCount();
    }
    this.renderProposals();
  }

  private async preloadOriginals(list: ExtendedProposal[]): Promise<void> {
    if (!this.workspaceId) return;
    const tasks = list
      .filter((p) => p.status === 'pending')
      .map(async (p) => {
        if (typeof p.originalContent === 'string') {
          this.originalContentCache.set(p.id, p.originalContent);
          return;
        }
        if (this.originalContentCache.has(p.id)) return;
        try {
          const res = await this.api.readWorkspaceFile(this.workspaceId, p.targetPath);
          this.originalContentCache.set(p.id, res.exists ? res.content : '');
        } catch {
          this.originalContentCache.set(p.id, '');
        }
      });
    await Promise.all(tasks);
  }

  private async loadSnapshots(): Promise<void> {
    if (!this.workspaceId) return;
    try {
      const res = await this.api.listSnapshots(this.workspaceId);
      this.snapshots = res.snapshots || [];
    } catch {
      this.snapshots = [];
    }
    this.renderSnapshots();
  }

  private async handleResolveProposal(
    proposal: ExtendedProposal,
    action: 'apply' | 'dismiss'
  ): Promise<void> {
    if (!this.workspaceId) return;
    this.busyIds.add(proposal.id);
    this.renderProposals();
    try {
      const editedContent = this.editedContentMap.get(proposal.id);
      const res = await this.api.resolveProposal(this.workspaceId, proposal.id, {
        action,
        editedContent: action === 'apply' && editedContent !== undefined ? editedContent : undefined,
      });
      this.proposals = this.proposals.map((p) =>
        p.id === proposal.id ? { ...p, status: res.proposal?.status || (action === 'apply' ? 'applied' : 'dismissed') } : p
      );
      this.editingIds.delete(proposal.id);
      this.syncPendingCount();
      if (action === 'apply') {
        this.store.pushToast(
          'success',
          'Diff 提案已应用',
          res.snapshotId
            ? `${proposal.targetPath} 已更新 (快照 ${res.snapshotId})`
            : `${proposal.targetPath} 已更新`
        );
        await this.loadSnapshots();
      } else {
        this.store.pushToast('info', 'Diff 提案已忽略', proposal.targetPath);
      }
    } catch (err) {
      this.store.pushToast('error', '处理提案失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.busyIds.delete(proposal.id);
      this.renderProposals();
    }
  }

  private async handleRollback(snap: SnapshotRecord): Promise<void> {
    if (!this.workspaceId) return;
    if (this.confirmRollbackId !== snap.id) {
      this.confirmRollbackId = snap.id;
      this.renderSnapshots();
      return;
    }
    this.confirmRollbackId = '';
    this.busyIds.add(snap.id);
    this.renderSnapshots();
    try {
      const res = await this.api.rollbackSnapshot(this.workspaceId, snap.id);
      this.store.pushToast(
        'success',
        '时光机回滚完成',
        `已恢复 ${res.restoredFiles?.length || 0} 个文件 (${snap.label || snap.id})`
      );
      await this.refresh();
    } catch (err) {
      this.store.pushToast('error', '快照回滚失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.busyIds.delete(snap.id);
      this.renderSnapshots();
    }
  }

  private async handleReviseProposal(p: ExtendedProposal): Promise<void> {
    if (!this.workspaceId || this.busyIds.has(p.id)) return;
    const feedback = (this.revisionFeedbackMap.get(p.id) || '').trim();
    const lineComments = this.lineCommentsMap.get(p.id) || [];
    if (!feedback && lineComments.length === 0) {
      this.store.pushToast(
        'warn',
        '请补充修订意见',
        '请填写总体反馈或点击 Diff 行尾 + 添加至少一条行级批注。'
      );
      return;
    }

    this.busyIds.add(p.id);
    this.renderProposals();
    try {
      const targetVal = this.revisionTargetMap.get(p.id) || '';
      let engineMode: EngineMode | undefined;
      let fleetRunId: string | undefined;
      let fleetWorkerId: string | undefined;
      if (targetVal.startsWith('engine:')) {
        engineMode = targetVal.slice('engine:'.length) as EngineMode;
      } else if (targetVal.startsWith('fleet:')) {
        const parts = targetVal.slice('fleet:'.length).split('::');
        fleetRunId = parts[0];
        fleetWorkerId = parts[1];
      }

      const res = await this.api.reviseProposal(this.workspaceId, p.id, {
        feedback: feedback || undefined,
        lineComments: lineComments.length > 0 ? lineComments : undefined,
        engineMode,
        fleetRunId,
        fleetWorkerId,
      });
      this.lineCommentsMap.delete(p.id);
      this.revisionFeedbackMap.delete(p.id);
      this.revisionOpenIds.delete(p.id);
      this.store.pushToast(
        'success',
        fleetWorkerId ? '已将批注派发给 Fleet Worker' : 'Agent 已生成修订版 Diff 提案',
        res.summary || res.proposal.targetPath
      );
      if (fleetWorkerId) {
        this.store.setActiveTab('fleet');
      }
      await this.loadProposals();
    } catch (err) {
      this.store.pushToast('error', '提案修订失败', (err as Error).message);
    } finally {
      this.busyIds.delete(p.id);
      this.renderProposals();
    }
  }

  private renderProposals(): void {
    const pendingCount = this.proposals.filter((p) => p.status === 'pending').length;
    const visible = this.showResolved
      ? this.proposals
      : this.proposals.filter((p) => p.status === 'pending');

    const header = el(
      'div',
      { className: 'card-header' },
      el(
        'h3',
        { className: 'card-title' },
        svgIcon('diff', 16),
        el('span', { text: `待审阅 Diff 提案 (${pendingCount})` })
      ),
      el(
        'div',
        { className: 'header-btn-group' },
        el(
          'label',
          { className: 'checkbox-pill' },
          el('input', {
            attrs: { type: 'checkbox', checked: this.showResolved },
            on: {
              change: (ev) => {
                this.showResolved = (ev.target as HTMLInputElement).checked;
                this.renderProposals();
              },
            },
          }),
          el('span', { text: '显示已处理记录' })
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

    if (!this.workspaceId) {
      replaceContent(
        this.proposalsCardEl,
        header,
        el('div', { className: 'empty-hint', text: '请先选择工作区以查看 Diff 提案。' })
      );
      return;
    }

    if (visible.length === 0) {
      replaceContent(
        this.proposalsCardEl,
        header,
        el('div', { className: 'empty-hint', text: '当前工作区没有待处理的 Diff 修改提案。' })
      );
      return;
    }

    const cards = visible.map((p) => {
      const isPending = p.status === 'pending';
      const isBusy = this.busyIds.has(p.id);
      const isEditing = this.editingIds.has(p.id);
      const comments = this.lineCommentsMap.get(p.id) || [];
      const feedbackText = this.revisionFeedbackMap.get(p.id) || '';
      const showRevisionPanel =
        isPending && (this.revisionOpenIds.has(p.id) || comments.length > 0);
      const oldText = this.originalContentCache.get(p.id) ?? p.originalContent ?? '';
      const newText = this.editedContentMap.get(p.id) ?? p.proposedContent;

      let editorArea: HTMLElement | null = null;
      if (isEditing && isPending) {
        const area = el('textarea', {
          className: 'textarea-input diff-edit-textarea',
          attrs: { rows: 10 },
        });
        area.value = newText;
        area.addEventListener('input', () => {
          this.editedContentMap.set(p.id, area.value);
        });
        editorArea = area;
      }

      let revisionPanel: HTMLElement | null = null;
      if (showRevisionPanel) {
        const fbInput = el('textarea', {
          className: 'textarea-input proposal-revise-input',
          attrs: {
            rows: 2,
            placeholder: '输入整体修订意见（可搭配上方 Diff 行级批注一键发回 Agent 返工）...',
          },
        });
        fbInput.value = feedbackText;
        fbInput.addEventListener('input', () => {
          this.revisionFeedbackMap.set(p.id, fbInput.value);
        });

        const targetVal = this.revisionTargetMap.get(p.id) || '';
        const fleetWorkerOptions: HTMLElement[] = [];
        for (const r of this.fleetRuns.slice(0, 4)) {
          for (const w of r.workers) {
            const val = `fleet:${r.id}::${w.id}`;
            fleetWorkerOptions.push(
              el('option', {
                text: `派给协同 Worker: ${w.title} (${w.engineMode.toUpperCase()})`,
                attrs: { value: val, selected: val === targetVal },
              })
            );
          }
        }

        const targetSelect = el(
          'select',
          {
            className: 'select-input input-xs',
            title: '选择接收此 Diff 批注的引擎或协同 Worker',
            on: {
              change: (ev) => {
                this.revisionTargetMap.set(p.id, (ev.target as HTMLSelectElement).value);
              },
            },
          },
          el('option', { text: '派发目标: 当前默认引擎', attrs: { value: '', selected: targetVal === '' } }),
          el('option', { text: '指定引擎: Claude Code', attrs: { value: 'engine:claude', selected: targetVal === 'engine:claude' } }),
          el('option', { text: '指定引擎: Codex', attrs: { value: 'engine:codex', selected: targetVal === 'engine:codex' } }),
          el('option', { text: '指定引擎: Antigravity', attrs: { value: 'engine:agy', selected: targetVal === 'engine:agy' } }),
          el('option', { text: '指定引擎: API Model', attrs: { value: 'engine:api', selected: targetVal === 'engine:api' } }),
          ...fleetWorkerOptions
        );

        revisionPanel = el(
          'div',
          { className: 'proposal-revise-box' },
          el(
            'div',
            { className: 'proposal-revise-head' },
            el('strong', { text: '审阅批注回传 (Request Revision)' }),
            el('span', {
              className: 'muted-xs',
              text:
                comments.length > 0
                  ? `已收集 ${comments.length} 条行级批注`
                  : '点击 Diff 任意行尾 + 可附加精准行号批注',
            })
          ),
          fbInput,
          el(
            'div',
            { className: 'proposal-revise-actions' },
            targetSelect,
            comments.length > 0
              ? el('button', {
                  className: 'btn btn-ghost btn-xs',
                  text: '清空行批注',
                  attrs: { type: 'button', disabled: isBusy },
                  on: {
                    click: () => {
                      this.lineCommentsMap.delete(p.id);
                      this.renderProposals();
                    },
                  },
                })
              : null,
            el(
              'button',
              {
                className: 'btn btn-secondary btn-sm',
                attrs: { type: 'button', disabled: isBusy },
                on: { click: () => void this.handleReviseProposal(p) },
              },
              svgIcon('send', 13),
              el('span', {
                text: isBusy
                  ? 'Agent 正在处理...'
                  : `派发批注${comments.length > 0 ? ` (${comments.length})` : ''}`,
              })
            )
          )
        );
      }

      return el(
        'div',
        { className: `proposal-card status-border-${p.status}` },
        el(
          'div',
          { className: 'proposal-head' },
          el(
            'div',
            { className: 'proposal-title-group' },
            el('code', { className: 'proposal-path', text: p.targetPath }),
            el('span', { className: 'pill pill-subtle', text: p.agentName || 'Agent' }),
            el('span', { className: `status-pill status-${p.status}`, text: p.status })
          ),
          el('span', { className: 'muted-xs', text: formatRelativeTime(p.createdAt) })
        ),
        p.reason ? el('div', { className: 'proposal-reason', text: p.reason }) : null,
        isEditing
          ? editorArea
          : renderDiffViewer(oldText, newText, {
              interactiveComments: isPending,
              comments,
              onAddComment: (c) => {
                const next = [...(this.lineCommentsMap.get(p.id) || []), c];
                this.lineCommentsMap.set(p.id, next);
                this.revisionOpenIds.add(p.id);
                this.renderProposals();
              },
              onRemoveComment: (idx) => {
                const cur = [...(this.lineCommentsMap.get(p.id) || [])];
                cur.splice(idx, 1);
                if (cur.length > 0) this.lineCommentsMap.set(p.id, cur);
                else this.lineCommentsMap.delete(p.id);
                this.renderProposals();
              },
            }),
        revisionPanel,
        isPending
          ? el(
              'div',
              { className: 'proposal-actions' },
              el(
                'button',
                {
                  className: `btn btn-ghost btn-sm${showRevisionPanel ? ' is-active' : ''}`,
                  attrs: { type: 'button', disabled: isBusy },
                  on: {
                    click: () => {
                      if (this.revisionOpenIds.has(p.id)) {
                        this.revisionOpenIds.delete(p.id);
                      } else {
                        this.revisionOpenIds.add(p.id);
                      }
                      this.renderProposals();
                    },
                  },
                },
                svgIcon('send', 13),
                el('span', {
                  text:
                    comments.length > 0
                      ? `批注修订 (${comments.length})`
                      : showRevisionPanel
                      ? '收起批注栏'
                      : '批注打回修订',
                })
              ),
              el(
                'button',
                {
                  className: 'btn btn-ghost btn-sm',
                  attrs: { type: 'button', disabled: isBusy },
                  on: {
                    click: () => {
                      if (this.editingIds.has(p.id)) {
                        this.editingIds.delete(p.id);
                      } else {
                        this.editingIds.add(p.id);
                      }
                      this.renderProposals();
                    },
                  },
                },
                svgIcon('edit', 13),
                el('span', { text: isEditing ? '返回 Diff 对比' : '微调内容' })
              ),
              el(
                'button',
                {
                  className: 'btn btn-secondary btn-sm',
                  attrs: { type: 'button', disabled: isBusy },
                  on: { click: () => void this.handleResolveProposal(p, 'dismiss') },
                },
                svgIcon('close', 13),
                el('span', { text: '忽略 (Dismiss)' })
              ),
              el(
                'button',
                {
                  className: 'btn btn-primary btn-sm',
                  attrs: { type: 'button', disabled: isBusy },
                  on: { click: () => void this.handleResolveProposal(p, 'apply') },
                },
                svgIcon('check', 13),
                el('span', { text: isBusy ? '处理中...' : '应用变更 (Apply)' })
              )
            )
          : null
      );
    });

    replaceContent(this.proposalsCardEl, header, el('div', { className: 'stack-list' }, ...cards));
  }

  private renderSnapshots(): void {
    const header = el(
      'div',
      { className: 'card-header' },
      el('h3', { className: 'card-title' }, svgIcon('history', 16), el('span', { text: `时光机快照 (${this.snapshots.length})` })),
      el('span', { className: 'muted-xs', text: '每次应用 Diff 或 Goal 迭代前自动留存可回滚快照' })
    );

    if (!this.workspaceId) {
      replaceContent(
        this.snapshotsCardEl,
        header,
        el('div', { className: 'empty-hint', text: '请先选择工作区以查看时光机快照。' })
      );
      return;
    }

    if (this.snapshots.length === 0) {
      replaceContent(
        this.snapshotsCardEl,
        header,
        el('div', { className: 'empty-hint', text: '该工作区尚无时光机快照记录。' })
      );
      return;
    }

    const rows = this.snapshots.map((snap) => {
      const isBusy = this.busyIds.has(snap.id);
      const awaitingConfirm = this.confirmRollbackId === snap.id;
      return el(
        'div',
        { className: 'snapshot-row' },
        el(
          'div',
          { className: 'snapshot-main' },
          el(
            'div',
            { className: 'snapshot-title-line' },
            el('strong', { text: snap.label || '自动快照' }),
            el('code', { className: 'file-chip', text: snap.id }),
            el('span', { className: 'muted-xs', text: formatRelativeTime(snap.timestamp) })
          ),
          el(
            'div',
            { className: 'chip-row' },
            ...(snap.files || []).map((f) =>
              el('span', { className: `pill pill-file-${f.status}`, text: `${f.status}: ${f.path}` })
            )
          )
        ),
        el(
          'div',
          { className: 'snapshot-actions' },
          awaitingConfirm
            ? el(
                'button',
                {
                  className: 'btn btn-ghost btn-sm',
                  attrs: { type: 'button' },
                  on: {
                    click: () => {
                      this.confirmRollbackId = '';
                      this.renderSnapshots();
                    },
                  },
                },
                el('span', { text: '取消' })
              )
            : null,
          el(
            'button',
            {
              className: `btn ${awaitingConfirm ? 'btn-danger' : 'btn-secondary'} btn-sm`,
              attrs: { type: 'button', disabled: isBusy },
              on: { click: () => void this.handleRollback(snap) },
            },
            svgIcon('rollback', 13),
            el('span', { text: isBusy ? '回滚中...' : awaitingConfirm ? '确认立即回滚' : '一键回滚' })
          )
        )
      );
    });

    replaceContent(this.snapshotsCardEl, header, el('div', { className: 'stack-list' }, ...rows));
  }
}
