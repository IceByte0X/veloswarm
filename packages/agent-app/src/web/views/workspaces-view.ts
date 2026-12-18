import type {
  VaultMemoryFact,
  VaultOutputNote,
  WorkspaceKind,
  WorkspaceRecord,
} from '@synapse/shared-protocol';
import type { AgentApiClient } from '../api-client';
import { el, formatBytes, formatRelativeTime, replaceContent } from '../dom';
import { svgIcon } from '../icons';
import { isNativeMacApp, nativePickFolder, nativeRevealInFinder } from '../native-bridge';
import type { AppStore } from '../state';

export class WorkspacesView {
  readonly root: HTMLElement;
  private readonly api: AgentApiClient;
  private readonly store: AppStore;
  private readonly onWorkspacesChanged: () => Promise<void>;

  private selectedWorkspaceId = '';
  private facts: VaultMemoryFact[] = [];
  private outputs: VaultOutputNote[] = [];
  private loadingMemory = false;

  private readonly listContainerEl: HTMLElement;
  private readonly detailContainerEl: HTMLElement;

  // Register form inputs
  private readonly pathInputEl: HTMLInputElement;
  private readonly nameInputEl: HTMLInputElement;
  private readonly kindSelectEl: HTMLSelectElement;
  private readonly bridgeDirInputEl: HTMLInputElement;

  constructor(
    api: AgentApiClient,
    store: AppStore,
    onWorkspacesChanged: () => Promise<void>
  ) {
    this.api = api;
    this.store = store;
    this.onWorkspacesChanged = onWorkspacesChanged;

    this.pathInputEl = el('input', {
      className: 'text-input',
      attrs: { type: 'text', placeholder: '/path/to/your/notes-or-project', required: true },
    });
    this.nameInputEl = el('input', {
      className: 'text-input',
      attrs: { type: 'text', placeholder: '工作区显示名称 (可选)' },
    });
    this.kindSelectEl = el('select', { className: 'select-input' });
    for (const [k, label] of [
      ['folder', '本地目录 (Folder)'],
      ['obsidian-vault', 'Obsidian Vault'],
      ['siyuan', '思源笔记 (SiYuan)'],
      ['logseq', 'Logseq Graph'],
      ['vscode', 'VS Code 工作区'],
    ]) {
      this.kindSelectEl.appendChild(el('option', { text: label, attrs: { value: k } }));
    }
    this.bridgeDirInputEl = el('input', {
      className: 'text-input',
      attrs: { type: 'text', value: '_synapse_bridge', placeholder: '_synapse_bridge' },
    });

    const registerForm = el(
      'form',
      {
        className: 'card form-grid-card',
        on: {
          submit: (ev) => {
            ev.preventDefault();
            void this.handleRegister();
          },
        },
      },
      el(
        'div',
        { className: 'card-header' },
        el('h3', { className: 'card-title' }, svgIcon('folder', 16), el('span', { text: '注册本地工作区 / 知识库' })),
        el(
          'button',
          {
            className: 'btn btn-primary btn-sm',
            attrs: { type: 'button' },
            on: {
              click: () => {
                window.dispatchEvent(new CustomEvent('synapse:new-project'));
              },
            },
          },
          svgIcon('plus', 13),
          el('span', { text: '新建本地项目 / Git 仓库' })
        )
      ),
      el(
        'div',
        { className: 'form-grid' },
        el('label', { className: 'field-group field-span-2' }, el('span', { text: '本地绝对路径 *' }), this.pathInputEl),
        el('label', { className: 'field-group' }, el('span', { text: '工作区名称' }), this.nameInputEl),
        el('label', { className: 'field-group' }, el('span', { text: '类型' }), this.kindSelectEl),
        el('label', { className: 'field-group' }, el('span', { text: '隔离数据目录' }), this.bridgeDirInputEl),
        el(
          'div',
          { className: 'field-actions' },
          isNativeMacApp()
            ? el(
                'button',
                {
                  className: 'btn btn-ghost',
                  attrs: { type: 'button' },
                  on: {
                    click: async () => {
                      const picked = await nativePickFolder();
                      if (picked) {
                        this.pathInputEl.value = picked;
                        if (!this.nameInputEl.value.trim()) {
                          this.nameInputEl.value = picked.split('/').pop() || '';
                        }
                      }
                    },
                  },
                },
                svgIcon('folder', 14),
                el('span', { text: '访达选择目录...' })
              )
            : null,
          el(
            'button',
            { className: 'btn btn-primary', attrs: { type: 'submit' } },
            svgIcon('plus', 14),
            el('span', { text: '注册工作区' })
          )
        )
      )
    );

    this.listContainerEl = el('div', { className: 'card workspace-list-card' });
    this.detailContainerEl = el('div', { className: 'workspace-isolation-column' });

    const split = el('div', { className: 'two-col-grid' }, this.listContainerEl, this.detailContainerEl);
    this.root = el('div', { className: 'page-scroll' }, registerForm, split);
  }

  async refresh(): Promise<void> {
    const state = this.store.getState();
    if (!this.selectedWorkspaceId || !state.workspaces.some((w) => w.id === this.selectedWorkspaceId)) {
      this.selectedWorkspaceId = state.activeWorkspaceId || state.workspaces[0]?.id || '';
    }
    this.renderWorkspaceList(state.workspaces, state.activeWorkspaceId);
    if (this.selectedWorkspaceId) {
      await this.loadWorkspaceMemory(this.selectedWorkspaceId);
    } else {
      this.facts = [];
      this.outputs = [];
      this.renderIsolationDetail();
    }
  }

  private async handleRegister(): Promise<void> {
    const basePath = this.pathInputEl.value.trim();
    if (!basePath) {
      this.store.pushToast('warn', '路径为空', '请填写有效的本地目录绝对路径。');
      return;
    }
    try {
      const res = await this.api.registerWorkspace({
        basePath,
        name: this.nameInputEl.value.trim() || undefined,
        kind: this.kindSelectEl.value as WorkspaceKind,
        bridgeDir: this.bridgeDirInputEl.value.trim() || undefined,
      });
      this.pathInputEl.value = '';
      this.nameInputEl.value = '';
      this.selectedWorkspaceId = res.workspace.id;
      this.store.setActiveWorkspace(res.workspace.id);
      await this.onWorkspacesChanged();
      await this.refresh();
      this.store.pushToast('success', '工作区已注册', `${res.workspace.name} (${res.workspace.basePath})`);
    } catch (err) {
      this.store.pushToast('error', '注册失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async handleUnregister(ws: WorkspaceRecord): Promise<void> {
    try {
      await this.api.unregisterWorkspace(ws.id);
      if (this.selectedWorkspaceId === ws.id) {
        this.selectedWorkspaceId = '';
      }
      await this.onWorkspacesChanged();
      await this.refresh();
      this.store.pushToast('info', '已取消注册', ws.name);
    } catch (err) {
      this.store.pushToast('error', '移除失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async loadWorkspaceMemory(workspaceId: string): Promise<void> {
    this.loadingMemory = true;
    this.renderIsolationDetail();
    try {
      const res = await this.api.getMemory(workspaceId);
      this.facts = res.facts || [];
      this.outputs = res.outputs || [];
    } catch (err) {
      this.facts = [];
      this.outputs = [];
      this.store.pushToast('warn', '读取隔离记忆失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.loadingMemory = false;
      this.renderIsolationDetail();
    }
  }

  private async handleAddFact(content: string): Promise<void> {
    if (!this.selectedWorkspaceId || !content.trim()) return;
    try {
      const res = await this.api.addMemoryFact(this.selectedWorkspaceId, { content: content.trim() });
      this.facts = [res.fact, ...this.facts];
      this.renderIsolationDetail();
      this.store.pushToast('success', '已固定工作区记忆', '仅对当前工作区生效，严禁跨库泄漏。');
    } catch (err) {
      this.store.pushToast('error', '保存记忆失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async handleDeleteFact(factId: string): Promise<void> {
    if (!this.selectedWorkspaceId) return;
    try {
      await this.api.deleteMemoryFact(this.selectedWorkspaceId, factId);
      this.facts = this.facts.filter((f) => f.id !== factId);
      this.renderIsolationDetail();
      this.store.pushToast('info', '已删除记忆条目', factId);
    } catch (err) {
      this.store.pushToast('error', '删除记忆失败', err instanceof Error ? err.message : String(err));
    }
  }

  private renderWorkspaceList(workspaces: WorkspaceRecord[], activeId: string): void {
    const header = el(
      'div',
      { className: 'card-header' },
      el('h3', { className: 'card-title' }, svgIcon('workspace', 16), el('span', { text: `已注册工作区 (${workspaces.length})` })),
      el(
        'button',
        {
          className: 'btn btn-ghost btn-sm',
          attrs: { type: 'button' },
          on: { click: () => void this.onWorkspacesChanged().then(() => this.refresh()) },
        },
        svgIcon('refresh', 14),
        el('span', { text: '刷新' })
      )
    );

    if (workspaces.length === 0) {
      replaceContent(
        this.listContainerEl,
        header,
        el('div', { className: 'empty-hint', text: '暂无已注册工作区，请使用上方表单添加本地目录。' })
      );
      return;
    }

    const cards = workspaces.map((ws) => {
      const isInspecting = ws.id === this.selectedWorkspaceId;
      const isGlobalActive = ws.id === activeId;
      return el(
        'div',
        {
          className: `workspace-row${isInspecting ? ' is-selected' : ''}`,
          on: {
            click: () => {
              this.selectedWorkspaceId = ws.id;
              this.renderWorkspaceList(workspaces, activeId);
              void this.loadWorkspaceMemory(ws.id);
            },
          },
        },
        el(
          'div',
          { className: 'workspace-row-main' },
          el(
            'div',
            { className: 'workspace-row-title' },
            el('strong', { text: ws.name }),
            el('span', { className: 'pill pill-subtle', text: ws.kind }),
            ws.isPrivate ? el('span', { className: 'pill pill-private-vault', text: '私密保险箱' }) : null,
            isGlobalActive ? el('span', { className: 'status-pill status-completed', text: '当前工作区' }) : null
          ),
          el('code', { className: 'workspace-path-code', text: ws.basePath }),
          el(
            'div',
            { className: 'workspace-row-meta' },
            el('span', { text: `ID: ${ws.id}` }),
            el('span', { text: `隔离目录: ${ws.bridgeDir}` }),
            el('span', { text: `最近活跃: ${formatRelativeTime(ws.lastActiveAt)}` })
          )
        ),
        el(
          'div',
          { className: 'workspace-row-actions' },
          !isGlobalActive
            ? el(
                'button',
                {
                  className: 'btn btn-secondary btn-sm',
                  attrs: { type: 'button' },
                  on: {
                    click: (ev) => {
                      ev.stopPropagation();
                      this.store.setActiveWorkspace(ws.id);
                      this.renderWorkspaceList(workspaces, ws.id);
                    },
                  },
                },
                el('span', { text: '设为当前' })
              )
            : null,
          el(
            'button',
            {
              className: `btn ${ws.isPrivate ? 'btn-primary' : 'btn-ghost'} btn-sm`,
              attrs: { type: 'button' },
              title: ws.isPrivate
                ? '点击移出隐私保险箱，使其在演示模式下公开可见'
                : '设为私密工作区：进入演示/隐私锁定时自动彻底隐藏',
              on: {
                click: async (ev) => {
                  ev.stopPropagation();
                  try {
                    const res = await this.api.setWorkspacePrivacy(ws.id, !ws.isPrivate);
                    this.store.setPrivacyVault(res.privacyVault);
                    await this.onWorkspacesChanged();
                    await this.refresh();
                    this.store.pushToast(
                      'success',
                      !ws.isPrivate ? '已移入隐私保险箱' : '已设为公开工作区',
                      !ws.isPrivate
                        ? `「${ws.name}」在顶栏一键隐私锁定时将彻底隐身`
                        : `「${ws.name}」现在公开可见`
                    );
                  } catch (err) {
                    this.store.pushToast(
                      'error',
                      '更新隐私状态失败',
                      err instanceof Error ? err.message : String(err)
                    );
                  }
                },
              },
            },
            svgIcon('lock', 12),
            el('span', { text: ws.isPrivate ? '已私密' : '设为私密' })
          ),
          el(
            'button',
            {
              className: 'btn btn-ghost btn-icon btn-danger-text',
              attrs: { type: 'button', 'aria-label': 'Unregister workspace' },
              title: '移除工作区注册 (不删除本地文件)',
              on: {
                click: (ev) => {
                  ev.stopPropagation();
                  void this.handleUnregister(ws);
                },
              },
            },
            svgIcon('trash', 14)
          )
        )
      );
    });

    replaceContent(this.listContainerEl, header, el('div', { className: 'stack-list' }, ...cards));
  }

  private renderIsolationDetail(): void {
    const ws = this.store.getState().workspaces.find((w) => w.id === this.selectedWorkspaceId);
    if (!ws) {
      replaceContent(
        this.detailContainerEl,
        el('div', { className: 'card empty-hint', text: '点击左侧任意工作区以管理其独立记忆与产物笔记。' })
      );
      return;
    }

    const factInput = el('input', {
      className: 'text-input',
      attrs: { type: 'text', placeholder: `添加仅属于「${ws.name}」的长期约束或固定事实...` },
    });

    const addFactForm = el(
      'form',
      {
        className: 'inline-submit-form',
        on: {
          submit: (ev) => {
            ev.preventDefault();
            const val = factInput.value.trim();
            if (!val) return;
            factInput.value = '';
            void this.handleAddFact(val);
          },
        },
      },
      factInput,
      el(
        'button',
        { className: 'btn btn-primary btn-sm', attrs: { type: 'submit' } },
        svgIcon('plus', 14),
        el('span', { text: '固定记忆' })
      )
    );

    const factsBody = this.loadingMemory
      ? el('div', { className: 'empty-hint', text: '读取隔离记忆中...' })
      : this.facts.length === 0
      ? el('div', { className: 'empty-hint', text: '该工作区尚未添加 Pinned Memory Facts。' })
      : el(
          'div',
          { className: 'stack-list' },
          ...this.facts.map((fact) =>
            el(
              'div',
              { className: 'fact-item' },
              el(
                'div',
                { className: 'fact-content' },
                el('div', { text: fact.content }),
                el('span', { className: 'muted-xs', text: formatRelativeTime(fact.updatedAt || fact.createdAt) })
              ),
              el(
                'button',
                {
                  className: 'btn btn-ghost btn-icon btn-danger-text',
                  attrs: { type: 'button', 'aria-label': 'Delete memory fact' },
                  on: { click: () => void this.handleDeleteFact(fact.id) },
                },
                svgIcon('trash', 13)
              )
            )
          )
        );

    const memoryCard = el(
      'div',
      { className: 'card' },
      el(
        'div',
        { className: 'card-header' },
        el(
          'h3',
          { className: 'card-title' },
          svgIcon('shield', 16),
          el('span', { text: `隔离记忆 — ${ws.name}` })
        ),
        el('span', { className: 'pill pill-isolated', text: `Scope: ${ws.id}` })
      ),
      addFactForm,
      factsBody
    );

    const outputsCard = el(
      'div',
      { className: 'card' },
      el(
        'div',
        { className: 'card-header' },
        el('h3', { className: 'card-title' }, svgIcon('plan', 16), el('span', { text: `工作区产物笔记 (${this.outputs.length})` }))
      ),
      this.outputs.length === 0
        ? el('div', { className: 'empty-hint', text: '当前工作区暂无归档产物笔记。' })
        : el(
            'div',
            { className: 'stack-list' },
            ...this.outputs.map((note) =>
              el(
                'div',
                { className: 'output-note-row' },
                el(
                  'div',
                  { className: 'output-note-main' },
                  el('span', { className: 'pill pill-subtle', text: note.kind }),
                  el('strong', { text: note.name }),
                  el('code', { className: 'file-chip', text: note.path })
                ),
                el(
                  'div',
                  { className: 'muted-xs' },
                  `${formatBytes(note.size)} · ${formatRelativeTime(note.mtimeMs)}`
                )
              )
            )
          )
    );

    replaceContent(this.detailContainerEl, memoryCard, outputsCard);
  }
}
