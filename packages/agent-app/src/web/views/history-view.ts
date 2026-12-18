import type { AntigravitySession, VaultArchivedSession, VaultOutputNote } from '@synapse/shared-protocol';
import type { AgentApiClient } from '../api-client';
import { el, formatBytes, formatRelativeTime, replaceContent } from '../dom';
import { getLocale, t } from '../i18n';
import { svgIcon } from '../icons';
import type { AppStore } from '../state';

export class HistoryView {
  readonly root: HTMLElement;
  private workspaceId = '';
  private query = '';
  private filter: 'current' | 'ide' | 'cli' | 'all' = 'current';
  private isolated = true;
  private readerUsed = '';
  private archivedSessions: VaultArchivedSession[] = [];
  private externalSessions: AntigravitySession[] = [];
  private outputs: VaultOutputNote[] = [];
  private loading = false;
  private loadError = '';

  constructor(
    private readonly api: AgentApiClient,
    private readonly store: AppStore,
    private readonly onOpenSession: (sessionId: string) => void,
    private readonly onOpenFile: (relPath: string) => void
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
      this.archivedSessions = [];
      this.externalSessions = [];
      this.outputs = [];
      this.render();
      return;
    }
    this.loading = true;
    this.render();
    try {
      const [sessRes, extRes, memRes] = await Promise.all([
        this.api.listSessions(this.workspaceId),
        this.api.getExternalHistory(this.workspaceId, this.filter, this.query),
        this.api.getMemoryStatus(this.workspaceId),
      ]);
      this.archivedSessions = sessRes.sessions || [];
      this.externalSessions = extRes.sessions || [];
      this.isolated = extRes.isolated;
      this.readerUsed = extRes.readerUsed || 'fs';
      this.outputs = memRes.outputs || [];
      this.loadError = '';
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
      this.store.pushToast('warn', '加载历史与产出失败', this.loadError);
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private async toggleIsolation(): Promise<void> {
    if (!this.workspaceId) return;
    const next = !this.isolated;
    try {
      await this.api.updateWorkspaceSettings(this.workspaceId, {
        settings: { isolateVaultWorkspace: next },
      });
      this.isolated = next;
      if (next) this.filter = 'current';
      await this.refresh();
    } catch (err) {
      this.store.pushToast('error', '切换隔离模式失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async exportSession(sid: string): Promise<void> {
    if (!this.workspaceId) return;
    try {
      const res = await this.api.exportSessionToMarkdown(this.workspaceId, sid);
      this.store.pushToast('success', '已导出为 Markdown', res.path);
      await this.refresh();
      this.onOpenFile(res.path);
    } catch (err) {
      this.store.pushToast('error', '导出失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async deleteSession(sid: string): Promise<void> {
    if (!this.workspaceId) return;
    try {
      await this.api.deleteSession(this.workspaceId, sid);
      this.store.pushToast('info', '已删除会话', sid);
      await this.refresh();
    } catch (err) {
      this.store.pushToast('error', '删除失败', err instanceof Error ? err.message : String(err));
    }
  }

  private render(): void {
    if (!this.workspaceId) {
      replaceContent(
        this.root,
        el(
          'div',
          { className: 'vs-empty-state' },
          el('div', { className: 'vs-empty-icon' }, svgIcon('history', 28)),
          el('h3', { className: 'vs-empty-title', text: t('empty.history.title') }),
          el('p', {
            className: 'vs-empty-desc',
            text:
              getLocale() === 'en-US'
                ? 'Select a local workspace on the left to search archived sessions and cross-agent history.'
                : '请先在左侧选择或挂载工作区，即可检索归档会话与跨 Agent 历史记录。',
          })
        )
      );
      return;
    }

    if (
      !this.loading &&
      this.loadError &&
      this.archivedSessions.length === 0 &&
      this.externalSessions.length === 0 &&
      this.outputs.length === 0
    ) {
      replaceContent(
        this.root,
        el(
          'div',
          { className: 'vs-empty-state' },
          el('div', { className: 'vs-empty-icon' }, svgIcon('alert', 28)),
          el('h3', { className: 'vs-empty-title', text: t('err.daemonOffline.title') }),
          el('p', { className: 'vs-empty-desc', text: t('err.daemonOffline.desc') }),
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

    const searchInput = el('input', {
      className: 'text-input',
      attrs: { type: 'text', placeholder: '搜索会话标题或内容...', value: this.query },
      on: {
        input: (ev) => {
          this.query = (ev.target as HTMLInputElement).value;
        },
        keydown: (ev) => {
          if ((ev as KeyboardEvent).key === 'Enter') void this.refresh();
        },
      },
    });

    const filterBtns: Array<{ id: 'current' | 'ide' | 'cli' | 'all'; label: string }> = [
      { id: 'current', label: '当前库' },
      { id: 'ide', label: 'IDE' },
      { id: 'cli', label: 'CLI' },
      { id: 'all', label: '全部项目' },
    ];

    const seg = el(
      'div',
      { className: 'seg-control' },
      ...filterBtns
        .filter((f) => !(this.isolated && f.id === 'all'))
        .map((f) =>
          el('button', {
            className: `seg-btn${this.filter === f.id ? ' is-active' : ''}`,
            text: f.label,
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.filter = f.id;
                void this.refresh();
              },
            },
          })
        )
    );

    const toolbar = el(
      'section',
      { className: 'glass-card compact-card' },
      el(
        'div',
        { className: 'inline-form' },
        searchInput,
        el(
          'button',
          { className: 'btn btn-ghost btn-sm', attrs: { type: 'button' }, on: { click: () => void this.refresh() } },
          svgIcon('refresh', 13),
          el('span', { text: '刷新' })
        ),
        el(
          'button',
          {
            className: `glass-chip${this.isolated ? ' is-active' : ''}`,
            attrs: { type: 'button' },
            on: { click: () => void this.toggleIsolation() },
          },
          svgIcon('lock', 12),
          el('span', { text: this.isolated ? '严格本库隔离' : '允许跨项目历史' })
        )
      ),
      el(
        'div',
        { className: 'toolbar-subrow' },
        seg,
        el('span', { className: 'muted-xs', text: `本地读取 (${this.readerUsed || 'fs'}) · 归档 ${this.archivedSessions.length} · 外部 ${this.externalSessions.length}` })
      )
    );

    const q = this.query.trim().toLowerCase();
    const filteredArchived = q
      ? this.archivedSessions.filter(
          (s) =>
            (s.title || '').toLowerCase().includes(q) ||
            s.messages.some((m) => (m.text || '').toLowerCase().includes(q))
        )
      : this.archivedSessions;

    const archivedCard = el(
      'section',
      { className: 'glass-card' },
      el('div', { className: 'card-title' }, svgIcon('chat', 16), el('span', { text: `工作区归档对话 (${filteredArchived.length})` })),
      filteredArchived.length
        ? el(
            'div',
            { className: 'history-list' },
            ...filteredArchived.map((s) =>
              el(
                'div',
                { className: 'history-row' },
                el(
                  'button',
                  {
                    className: 'history-row-main',
                    attrs: { type: 'button' },
                    on: { click: () => this.onOpenSession(s.localId) },
                  },
                  el('strong', { text: s.title || '未命名对话' }),
                  el('span', { className: 'muted-xs', text: `${s.messages.length} 条消息 · ${s.engineMode} · ${formatRelativeTime(s.updatedAt)}` })
                ),
                el(
                  'div',
                  { className: 'row-actions' },
                  el(
                    'button',
                    {
                      className: 'btn btn-ghost btn-icon-xs',
                      title: '导出为 Markdown 笔记',
                      attrs: { type: 'button' },
                      on: { click: () => void this.exportSession(s.localId) },
                    },
                    svgIcon('download', 13)
                  ),
                  el(
                    'button',
                    {
                      className: 'btn btn-ghost btn-icon-xs is-danger',
                      title: '删除整段对话',
                      attrs: { type: 'button' },
                      on: { click: () => void this.deleteSession(s.localId) },
                    },
                    svgIcon('trash', 13)
                  )
                )
              )
            )
          )
        : el('div', { className: 'muted-hint', text: this.loading ? '正在加载...' : '暂无归档对话。' })
    );

    const extCard = el(
      'section',
      { className: 'glass-card' },
      el('div', { className: 'card-title' }, svgIcon('history', 16), el('span', { text: `Antigravity IDE / CLI 历史 (${this.externalSessions.length})` })),
      this.externalSessions.length
        ? el(
            'div',
            { className: 'history-list' },
            ...this.externalSessions.slice(0, 30).map((s) =>
              el(
                'div',
                { className: 'history-row' },
                el(
                  'div',
                  { className: 'history-row-main' },
                  el(
                    'div',
                    { className: 'inline-row' },
                    el('strong', { text: s.title || s.conversation_id.slice(0, 12) }),
                    el('span', { className: 'mini-badge', text: s._source.toUpperCase() })
                  ),
                  s.preview ? el('div', { className: 'muted-xs clamp-2', text: s.preview }) : null,
                  el('span', { className: 'muted-xs', text: formatRelativeTime(s.last_modified_time) })
                )
              )
            )
          )
        : el('div', { className: 'muted-hint', text: '未检测到匹配当前筛选范围的外部 IDE/CLI 会话。' })
    );

    const outputCard = el(
      'section',
      { className: 'glass-card' },
      el('div', { className: 'card-title' }, svgIcon('fileText', 16), el('span', { text: `工作区产出文档 (${this.outputs.length})` })),
      this.outputs.length
        ? el(
            'div',
            { className: 'pin-list' },
            ...this.outputs.map((o) =>
              el(
                'div',
                { className: 'pin-row' },
                el(
                  'button',
                  {
                    className: 'pin-main-btn',
                    attrs: { type: 'button' },
                    on: { click: () => this.onOpenFile(o.path) },
                  },
                  svgIcon('fileText', 14),
                  el('span', { className: 'pin-path', text: o.path })
                ),
                el('span', { className: 'mini-badge', text: o.kind }),
                el('span', { className: 'muted-xs', text: formatBytes(o.size) })
              )
            )
          )
        : el('div', { className: 'muted-hint', text: '导出的会话或沉淀文档将归类显示在这里。' })
    );

    if (
      !this.loading &&
      !q &&
      filteredArchived.length === 0 &&
      this.externalSessions.length === 0 &&
      this.outputs.length === 0
    ) {
      replaceContent(
        this.root,
        toolbar,
        el(
          'div',
          { className: 'vs-empty-state' },
          el('div', { className: 'vs-empty-icon' }, svgIcon('history', 28)),
          el('h3', { className: 'vs-empty-title', text: t('empty.history.title') }),
          el('p', { className: 'vs-empty-desc', text: t('empty.history.desc') }),
          el(
            'div',
            { className: 'vs-empty-actions' },
            el(
              'button',
              {
                className: 'btn btn-primary btn-sm',
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    if (this.isolated) {
                      void this.toggleIsolation();
                    } else {
                      this.filter = 'all';
                      void this.refresh();
                    }
                  },
                },
              },
              svgIcon('refresh', 13),
              el('span', { text: t('empty.history.cta') })
            )
          )
        )
      );
      return;
    }

    replaceContent(
      this.root,
      toolbar,
      el('div', { className: 'two-col-grid' }, archivedCard, el('div', { className: 'stack-col' }, outputCard, extCard))
    );
  }
}
