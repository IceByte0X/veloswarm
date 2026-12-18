import type {
  FleetFailoverRecord,
  FleetQualityGateReport,
  WorkspaceFile,
} from '@synapse/shared-protocol';
import type { AgentApiClient } from '../api-client';
import { el, replaceContent } from '../dom';
import { svgIcon } from '../icons';
import { renderMarkdown } from '../markdown';
import { isNativeMacApp, nativeRevealInFinder } from '../native-bridge';
import type { AppStore } from '../state';

export interface InspectorFileProvenance {
  workerTitle: string;
  engineLabel: string;
  failoverTrail?: FleetFailoverRecord[];
  equippedSkills?: string[];
  upstreamTitles?: string[];
  downstreamTitles?: string[];
  deliverableCount?: number;
  qualityGateReport?: FleetQualityGateReport;
}

export class InspectorDrawer {
  readonly root: HTMLElement;
  private workspaceId = '';
  private relPath = '';
  private content = '';
  private pinned = false;
  private oneHopLinks: WorkspaceFile[] = [];
  private provenance: InspectorFileProvenance | null = null;
  private editMode = false;
  private isDirty = false;
  private loading = false;
  private saving = false;

  constructor(
    private readonly api: AgentApiClient,
    private readonly store: AppStore,
    private readonly onFileMutated: () => void
  ) {
    this.root = el('aside', { className: 'inspector-drawer hidden' });
  }

  async openFile(
    workspaceId: string,
    relPath: string,
    startInEditMode = false,
    provenance?: InspectorFileProvenance | null
  ): Promise<void> {
    if (!workspaceId || !relPath) {
      this.close();
      return;
    }
    this.workspaceId = workspaceId;
    this.relPath = relPath;
    this.provenance = provenance ?? null;
    this.editMode = startInEditMode;
    this.isDirty = false;
    this.loading = true;
    this.root.classList.remove('hidden');
    this.render();
    try {
      const res = await this.api.readNoteFile(workspaceId, relPath);
      this.content = res.content;
      this.pinned = res.pinned;
      this.oneHopLinks = res.oneHopLinks || [];
    } catch (err) {
      this.content = `无法读取文件：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      this.loading = false;
      this.render();
    }
  }

  close(): void {
    this.relPath = '';
    this.provenance = null;
    this.root.classList.add('hidden');
    this.store.setInspectorFilePath('');
  }

  private async togglePin(): Promise<void> {
    if (!this.workspaceId || !this.relPath) return;
    try {
      const next = !this.pinned;
      await this.api.pinNoteFile(this.workspaceId, this.relPath, next);
      this.pinned = next;
      this.store.pushToast('success', next ? '已置顶至长期记忆' : '已取消置顶', this.relPath);
      this.onFileMutated();
      this.render();
    } catch (err) {
      this.store.pushToast('error', '操作失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async saveContent(nextText: string): Promise<void> {
    if (!this.workspaceId || !this.relPath) return;
    this.saving = true;
    this.render();
    try {
      const res = await this.api.writeNoteFile(this.workspaceId, this.relPath, nextText, `Inspector Edit: ${this.relPath}`);
      this.content = nextText;
      this.editMode = false;
      this.isDirty = false;
      this.store.pushToast(
        'success',
        '笔记已保存',
        res.snapshotId ? `已自动拍时光机快照 ${res.snapshotId}` : this.relPath
      );
      this.onFileMutated();
    } catch (err) {
      this.store.pushToast('error', '保存失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.saving = false;
      this.render();
    }
  }

  private render(): void {
    if (!this.relPath) return;
    const ws = this.store.getActiveWorkspace();
    const absPath = ws ? `${ws.basePath}/${this.relPath}` : '';

    const head = el(
      'div',
      { className: 'inspector-head' },
      el('div', { className: 'inspector-title', title: this.relPath }, svgIcon('fileText', 14), el('span', { text: this.relPath.split('/').pop() || this.relPath })),
      el(
        'div',
        { className: 'inspector-actions' },
        el(
          'button',
          {
            className: `btn btn-ghost btn-icon-xs${this.pinned ? ' is-accent' : ''}`,
            title: this.pinned ? '取消置顶记忆' : '置顶至长期记忆',
            attrs: { type: 'button' },
            on: { click: () => void this.togglePin() },
          },
          svgIcon('pin', 13)
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-icon-xs',
            title: '附加到当前对话上下文',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.store.attachFile(this.relPath);
                this.store.setActiveTab('chat');
                this.store.pushToast('info', '已附加到对话', this.relPath);
              },
            },
          },
          svgIcon('plus', 13)
        ),
        el(
          'button',
          {
            className: `btn btn-ghost btn-icon-xs${this.editMode ? ' is-accent' : ''}`,
            title: this.editMode ? '返回预览' : '编辑源码',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.editMode = !this.editMode;
                this.render();
              },
            },
          },
          svgIcon('edit', 13)
        ),
        isNativeMacApp() && absPath
          ? el(
              'button',
              {
                className: 'btn btn-ghost btn-icon-xs',
                title: '在 macOS 访达中显示',
                attrs: { type: 'button' },
                on: { click: () => nativeRevealInFinder(absPath) },
              },
              svgIcon('externalLink', 13)
            )
          : null,
        el(
          'button',
          {
            className: 'btn btn-ghost btn-icon-xs',
            title: '关闭预览',
            attrs: { type: 'button' },
            on: { click: () => this.close() },
          },
          svgIcon('close', 13)
        )
      )
    );

    const linksRow = this.oneHopLinks.length
      ? el(
          'div',
          { className: 'inspector-links' },
          el('span', { className: 'muted-xs', text: '1-Hop 双链：' }),
          ...this.oneHopLinks.map((lnk) =>
            el('button', {
              className: 'glass-chip is-file',
              text: lnk.basename,
              attrs: { type: 'button' },
              on: { click: () => void this.openFile(this.workspaceId, lnk.path) },
            })
          )
        )
      : null;

    let bodyEl: HTMLElement;
    if (this.loading) {
      bodyEl = el('div', { className: 'inspector-body muted-hint', text: '正在读取文档...' });
    } else if (this.editMode) {
      const dirtyBadge = el('span', {
        className: `inspector-dirty-badge${this.isDirty ? '' : ' hidden'}`,
        text: '未保存 · Cmd+S',
      });
      const editor = el('textarea', {
        className: 'inspector-editor',
        attrs: { spellcheck: 'false' },
        on: {
          input: () => {
            this.isDirty = editor.value !== this.content;
            dirtyBadge.classList.toggle('hidden', !this.isDirty);
          },
          keydown: (ev: KeyboardEvent) => {
            if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') {
              ev.preventDefault();
              void this.saveContent(editor.value);
            } else if (ev.key === 'Escape') {
              ev.preventDefault();
              this.editMode = false;
              this.isDirty = false;
              this.render();
            }
          },
        },
      });
      editor.value = this.content;
      bodyEl = el(
        'div',
        { className: 'inspector-body is-edit' },
        editor,
        el(
          'div',
          { className: 'card-actions inspector-edit-footer' },
          dirtyBadge,
          el(
            'div',
            { className: 'inline-row' },
            el(
              'button',
              {
                className: 'btn btn-ghost btn-sm',
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    this.editMode = false;
                    this.isDirty = false;
                    this.render();
                  },
                },
              },
              el('span', { text: '取消' })
            ),
            el(
              'button',
              {
                className: 'btn btn-primary btn-sm',
                attrs: { type: 'button', disabled: this.saving },
                on: { click: () => void this.saveContent(editor.value) },
              },
              svgIcon('check', 13),
              el('span', { text: this.saving ? '保存中...' : '保存 (Cmd+S)' })
            )
          )
        )
      );
      window.setTimeout(() => editor.focus(), 10);
    } else {
      bodyEl = el(
        'div',
        { className: 'inspector-body markdown-body' },
        renderMarkdown(this.content, 0, {
          workspaceId: this.workspaceId,
          docRelPath: this.relPath,
        })
      );
    }

    const provenanceBar = this.provenance
      ? (() => {
          const p = this.provenance;
          const failoverText =
            p.failoverTrail && p.failoverTrail.length > 0
              ? p.failoverTrail.map((f) => `${f.from} -> ${f.to}`).join(' / ')
              : '';
          const gate = p.qualityGateReport;
          return el(
            'div',
            { className: 'inspector-provenance' },
            el(
              'div',
              { className: 'inspector-provenance-row' },
              el('span', { className: 'inspector-prov-badge is-worker', text: p.workerTitle }),
              el('span', { className: 'inspector-prov-badge is-engine', text: p.engineLabel }),
              failoverText
                ? el('span', {
                    className: 'inspector-prov-badge is-failover',
                    text: `故障转移: ${failoverText}`,
                    title: p.failoverTrail?.map((f) => `${f.from} -> ${f.to} (${f.reason})`).join('\n'),
                  })
                : null,
              typeof p.deliverableCount === 'number' && p.deliverableCount > 0
                ? el('span', {
                    className: 'inspector-prov-badge is-artifact',
                    text: `${p.deliverableCount} 产物`,
                  })
                : null,
              gate
                ? el('span', {
                    className: `inspector-prov-badge ${gate.passed ? 'is-pass' : 'is-warn'}`,
                    text: gate.passed ? '质量门禁通过' : `门禁发现 ${gate.issues.length} 项问题`,
                    title: gate.summary,
                  })
                : null
            ),
            p.equippedSkills && p.equippedSkills.length > 0
              ? el(
                  'div',
                  { className: 'inspector-provenance-row' },
                  el('span', { className: 'muted-xs', text: '已装配 Skill：' }),
                  ...p.equippedSkills.map((sk) =>
                    el('span', { className: 'fleet-skill-pill', text: sk })
                  )
                )
              : null,
            (p.upstreamTitles && p.upstreamTitles.length > 0) ||
            (p.downstreamTitles && p.downstreamTitles.length > 0)
              ? el(
                  'div',
                  { className: 'inspector-provenance-row' },
                  p.upstreamTitles && p.upstreamTitles.length > 0
                    ? el('span', {
                        className: 'muted-xs',
                        text: `上游交接：${p.upstreamTitles.join('、')}`,
                      })
                    : null,
                  p.downstreamTitles && p.downstreamTitles.length > 0
                    ? el('span', {
                        className: 'muted-xs',
                        text: `下游衔接：${p.downstreamTitles.join('、')}`,
                      })
                    : null
                )
              : null
          );
        })()
      : null;

    replaceContent(
      this.root,
      head,
      el('div', { className: 'inspector-path', text: this.relPath }),
      provenanceBar,
      linksRow,
      bodyEl
    );
  }
}
