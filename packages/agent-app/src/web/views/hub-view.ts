import type { SearchHit } from '@synapse/shared-protocol';
import type { AgentApiClient } from '../api-client';
import { copyToClipboard, el, replaceContent } from '../dom';
import { svgIcon } from '../icons';
import { isNativeMacApp, nativeCopyText, nativePickFile } from '../native-bridge';
import type { AppStore } from '../state';

type HubSubTab = 'mcp' | 'evernote' | 'notion' | 'feishu' | 'reading';

export class KnowledgeHubView {
  readonly root: HTMLElement;
  private workspaceId = '';
  private activeSubTab: HubSubTab = 'mcp';
  private searchQuery = '';
  private searchHits: SearchHit[] = [];
  private indexedCount = 0;
  private busy = false;
  private statusMsg = '';
  private mcpPath = '';

  constructor(
    private readonly api: AgentApiClient,
    private readonly store: AppStore,
    private readonly onOpenFile: (relPath: string) => void
  ) {
    this.root = el('div', { className: 'view-scroll liquid-stage' });
    this.render();
  }

  async setWorkspace(workspaceId: string): Promise<void> {
    this.workspaceId = workspaceId;
    this.searchHits = [];
    this.statusMsg = '';
    if (workspaceId) {
      try {
        const diag = await this.api.getDiagnostics(workspaceId);
        this.mcpPath = diag.mcpServerPath || '';
      } catch {
        // non-fatal
      }
    }
    this.render();
  }

  private async runSearch(): Promise<void> {
    if (!this.workspaceId || !this.searchQuery.trim()) return;
    this.busy = true;
    this.render();
    try {
      const res = await this.api.searchNotes(this.workspaceId, this.searchQuery.trim(), 10);
      this.searchHits = res.hits || [];
      this.indexedCount = res.indexedCount || 0;
    } catch (err) {
      this.store.pushToast('error', '检索失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private async rebuildIndex(): Promise<void> {
    if (!this.workspaceId) return;
    this.busy = true;
    this.render();
    try {
      const res = await this.api.rebuildSearchIndex(this.workspaceId);
      this.indexedCount = res.total;
      this.store.pushToast('success', '本地混合检索索引重建完成', `共索引 ${res.total} 篇笔记 (${res.durationMs}ms)`);
    } catch (err) {
      this.store.pushToast('error', '重建索引失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private async copyText(text: string, label: string): Promise<void> {
    const ok = (await nativeCopyText(text)) || (await copyToClipboard(text));
    if (ok) this.store.pushToast('success', '已复制', label);
  }

  private renderMcpTab(): HTMLElement {
    const searchInput = el('input', {
      className: 'text-input',
      attrs: { type: 'text', placeholder: '输入中英文关键词测试本地 BM25 + 向量 RRF 混合检索...', value: this.searchQuery },
      on: {
        input: (ev) => {
          this.searchQuery = (ev.target as HTMLInputElement).value;
        },
        keydown: (ev) => {
          if ((ev as KeyboardEvent).key === 'Enter') void this.runSearch();
        },
      },
    });

    const boot = this.store.getState().bootstrap;
    const sseEndpoint = `${boot?.daemonUrl || 'http://127.0.0.1:47831'}/v1/mcp/sse?workspaceId=${this.workspaceId}`;
    const mcpJson = JSON.stringify(
      {
        mcpServers: {
          'synapse-agent': {
            command: 'node',
            args: [this.mcpPath || 'mcp-server/dist/synapse-mcp.mjs', '--vault', this.store.getActiveWorkspace()?.basePath || ''],
          },
        },
      },
      null,
      2
    );

    return el(
      'div',
      { className: 'stack-col' },
      el(
        'section',
        { className: 'glass-card' },
        el(
          'div',
          { className: 'card-head' },
          el('div', { className: 'card-title' }, svgIcon('search', 16), el('span', { text: `本地混合检索引擎（已索引 ${this.indexedCount} 篇）` })),
          el(
            'button',
            { className: 'btn btn-ghost btn-sm', attrs: { type: 'button', disabled: this.busy }, on: { click: () => void this.rebuildIndex() } },
            svgIcon('refresh', 13),
            el('span', { text: '重建索引' })
          )
        ),
        el(
          'div',
          { className: 'inline-form' },
          searchInput,
          el(
            'button',
            { className: 'btn btn-primary btn-sm', attrs: { type: 'button', disabled: this.busy }, on: { click: () => void this.runSearch() } },
            svgIcon('search', 13),
            el('span', { text: '检索' })
          )
        ),
        this.searchHits.length
          ? el(
              'div',
              { className: 'history-list' },
              ...this.searchHits.map((hit) =>
                el(
                  'button',
                  {
                    className: 'search-hit-card',
                    attrs: { type: 'button' },
                    on: { click: () => this.onOpenFile(hit.path) },
                  },
                  el(
                    'div',
                    { className: 'inline-row' },
                    el('strong', { text: hit.title || hit.path }),
                    el('span', { className: 'mini-badge is-accent', text: `score ${hit.score.toFixed(2)}` })
                  ),
                  el('div', { className: 'muted-xs', text: hit.path }),
                  hit.snippet ? el('div', { className: 'hit-snippet', text: hit.snippet }) : null
                )
              )
            )
          : el('div', { className: 'muted-hint', text: '所有检索均经过 PrivacyGuard 过滤，屏蔽目录与 #private 笔记绝不泄露。' })
      ),
      el(
        'section',
        { className: 'glass-card' },
        el(
          'div',
          { className: 'card-head' },
          el('div', { className: 'card-title' }, svgIcon('plug', 16), el('span', { text: '标准 MCP Server（stdio + HTTP SSE）' })),
          el(
            'button',
            { className: 'btn btn-ghost btn-sm', attrs: { type: 'button' }, on: { click: () => void this.copyText(mcpJson, 'MCP 配置 JSON') } },
            svgIcon('copy', 13),
            el('span', { text: '复制配置' })
          )
        ),
        el('div', { className: 'muted-xs', text: `SSE 端点：${sseEndpoint}` }),
        el('pre', { className: 'code-preview', text: mcpJson })
      )
    );
  }

  private renderEvernoteTab(): HTMLElement {
    const pathInput = el('input', {
      className: 'text-input',
      attrs: { type: 'text', placeholder: '选择本地印象笔记 .enex 导出文件...' },
    });
    const aiWashCheck = el('input', { attrs: { type: 'checkbox' } });

    const pickEnex = async () => {
      const picked = await nativePickFile(['enex', 'xml']);
      if (picked) pathInput.value = picked.path;
    };

    const runImport = async () => {
      const enexFilePath = pathInput.value.trim();
      if (!enexFilePath || !this.workspaceId) return;
      this.busy = true;
      this.render();
      try {
        const res = await this.api.syncConnector(this.workspaceId, {
          workspaceId: this.workspaceId,
          connector: 'evernote',
          payload: { enexFilePath, aiWash: aiWashCheck.checked },
        });
        this.statusMsg = res.summary;
        this.store.pushToast('success', '印象笔记导入完成', res.summary);
      } catch (err) {
        this.store.pushToast('error', '导入失败', err instanceof Error ? err.message : String(err));
      } finally {
        this.busy = false;
        this.render();
      }
    };

    return el(
      'section',
      { className: 'glass-card' },
      el('div', { className: 'card-title' }, svgIcon('database', 16), el('span', { text: '印象笔记 .enex 迁移（ENML 转换 + MD5 附件去重）' })),
      el(
        'div',
        { className: 'inline-form' },
        pathInput,
        isNativeMacApp()
          ? el(
              'button',
              { className: 'btn btn-ghost btn-sm', attrs: { type: 'button' }, on: { click: () => void pickEnex() } },
              svgIcon('folder', 13),
              el('span', { text: '访达选择 .enex' })
            )
          : null,
        el(
          'button',
          { className: 'btn btn-primary btn-sm', attrs: { type: 'button', disabled: this.busy }, on: { click: () => void runImport() } },
          el('span', { text: '开始导入' })
        )
      ),
      el('label', { className: 'check-row' }, aiWashCheck, el('span', { text: '导入后自动执行 AI 排版清洗与摘要标签补全' })),
      this.statusMsg ? el('div', { className: 'status-note', text: this.statusMsg }) : null
    );
  }

  private renderNotionTab(): HTMLElement {
    const queryInput = el('input', {
      className: 'text-input',
      attrs: { type: 'text', placeholder: '可选搜索关键词或留空同步最新页面...' },
    });
    const runSync = async () => {
      if (!this.workspaceId) return;
      this.busy = true;
      this.render();
      try {
        const res = await this.api.syncConnector(this.workspaceId, {
          workspaceId: this.workspaceId,
          connector: 'notion',
          payload: { query: queryInput.value.trim() },
        });
        this.statusMsg = res.summary;
        this.store.pushToast('success', 'Notion 同步完成', res.summary);
      } catch (err) {
        this.store.pushToast('error', 'Notion 同步失败', err instanceof Error ? err.message : String(err));
      } finally {
        this.busy = false;
        this.render();
      }
    };

    return el(
      'section',
      { className: 'glass-card' },
      el('div', { className: 'card-title' }, svgIcon('sync', 16), el('span', { text: 'Notion 知识库镜像与增量同步' })),
      el('p', { className: 'card-desc', text: '请在「设置中心」填写 Notion Integration Token，即可增量拉取页面与数据库并写入当前工作区（自动拍摄时光机快照）。' }),
      el(
        'div',
        { className: 'inline-form' },
        queryInput,
        el(
          'button',
          { className: 'btn btn-primary btn-sm', attrs: { type: 'button', disabled: this.busy }, on: { click: () => void runSync() } },
          svgIcon('sync', 13),
          el('span', { text: '拉取同步' })
        )
      ),
      this.statusMsg ? el('div', { className: 'status-note', text: this.statusMsg }) : null
    );
  }

  private renderFeishuTab(): HTMLElement {
    const refInput = el('input', {
      className: 'text-input',
      attrs: { type: 'text', placeholder: '粘贴飞书 Docx / Wiki 链接或 Token...' },
    });
    const runSync = async () => {
      if (!this.workspaceId || !refInput.value.trim()) return;
      this.busy = true;
      this.render();
      try {
        const res = await this.api.syncConnector(this.workspaceId, {
          workspaceId: this.workspaceId,
          connector: 'feishu',
          payload: { reference: refInput.value.trim() },
        });
        this.statusMsg = res.summary;
        this.store.pushToast('success', '飞书同步完成', res.summary);
      } catch (err) {
        this.store.pushToast('error', '飞书同步失败', err instanceof Error ? err.message : String(err));
      } finally {
        this.busy = false;
        this.render();
      }
    };

    return el(
      'section',
      { className: 'glass-card' },
      el('div', { className: 'card-title' }, svgIcon('sync', 16), el('span', { text: '飞书文档 / 知识库双向同步' })),
      el('p', { className: 'card-desc', text: '请在「设置中心」配置飞书 App ID / App Secret 后输入文档或知识库节点链接进行增量拉取。' }),
      el(
        'div',
        { className: 'inline-form' },
        refInput,
        el(
          'button',
          { className: 'btn btn-primary btn-sm', attrs: { type: 'button', disabled: this.busy }, on: { click: () => void runSync() } },
          svgIcon('sync', 13),
          el('span', { text: '拉取同步' })
        )
      ),
      this.statusMsg ? el('div', { className: 'status-note', text: this.statusMsg }) : null
    );
  }

  private renderReadingTab(): HTMLElement {
    const sourceSelect = el(
      'select',
      { className: 'select-input' },
      el('option', { text: '微信读书 (Markdown / JSON)', attrs: { value: 'weread' } }),
      el('option', { text: 'Flomo 浮墨 (HTML / JSON)', attrs: { value: 'flomo' } })
    );
    const area = el('textarea', {
      className: 'textarea-input',
      attrs: { rows: '7', placeholder: '粘贴微信读书笔记或 Flomo 导出内容，或点击「访达选择文件」直接载入...' },
    });

    const pickFile = async () => {
      const picked = await nativePickFile(['md', 'json', 'html', 'txt']);
      if (picked) {
        area.value = picked.content;
        this.store.pushToast('info', '已载入文件', picked.name);
      }
    };

    const runImport = async () => {
      if (!this.workspaceId || !area.value.trim()) return;
      this.busy = true;
      this.render();
      try {
        const connector = sourceSelect.value === 'flomo' ? 'flomo' : 'weread';
        const res = await this.api.syncConnector(this.workspaceId, {
          workspaceId: this.workspaceId,
          connector,
          payload: { rawText: area.value },
        });
        this.statusMsg = res.summary;
        this.store.pushToast('success', '阅读笔记导入完成', res.summary);
      } catch (err) {
        this.store.pushToast('error', '导入失败', err instanceof Error ? err.message : String(err));
      } finally {
        this.busy = false;
        this.render();
      }
    };

    return el(
      'section',
      { className: 'glass-card' },
      el('div', { className: 'card-title' }, svgIcon('fileText', 16), el('span', { text: '微信读书 & Flomo 增量去重导入' })),
      el(
        'div',
        { className: 'inline-form' },
        sourceSelect,
        isNativeMacApp()
          ? el(
              'button',
              { className: 'btn btn-ghost btn-sm', attrs: { type: 'button' }, on: { click: () => void pickFile() } },
              svgIcon('folder', 13),
              el('span', { text: '访达选择文件' })
            )
          : null,
        el(
          'button',
          { className: 'btn btn-primary btn-sm', attrs: { type: 'button', disabled: this.busy }, on: { click: () => void runImport() } },
          el('span', { text: '立即去重导入' })
        )
      ),
      area,
      this.statusMsg ? el('div', { className: 'status-note', text: this.statusMsg }) : null
    );
  }

  private render(): void {
    if (!this.workspaceId) {
      replaceContent(
        this.root,
        el('div', { className: 'empty-glass-card' }, svgIcon('database', 28), el('h3', { text: '跨平台知识中枢' }), el('p', { text: '请先挂载并选择一个本地工作区。' }))
      );
      return;
    }

    const tabs: Array<{ id: HubSubTab; label: string }> = [
      { id: 'mcp', label: '混合检索 & MCP' },
      { id: 'evernote', label: '印象笔记 .enex' },
      { id: 'notion', label: 'Notion' },
      { id: 'feishu', label: '飞书文档' },
      { id: 'reading', label: '微信读书 & Flomo' },
    ];

    const segBar = el(
      'div',
      { className: 'seg-control hub-seg' },
      ...tabs.map((t) =>
        el('button', {
          className: `seg-btn${this.activeSubTab === t.id ? ' is-active' : ''}`,
          text: t.label,
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.activeSubTab = t.id;
              this.statusMsg = '';
              this.render();
            },
          },
        })
      )
    );

    const body =
      this.activeSubTab === 'mcp'
        ? this.renderMcpTab()
        : this.activeSubTab === 'evernote'
        ? this.renderEvernoteTab()
        : this.activeSubTab === 'notion'
        ? this.renderNotionTab()
        : this.activeSubTab === 'feishu'
        ? this.renderFeishuTab()
        : this.renderReadingTab();

    replaceContent(this.root, segBar, body);
  }
}
