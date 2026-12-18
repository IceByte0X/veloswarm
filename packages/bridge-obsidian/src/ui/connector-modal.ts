import * as fs from 'fs';
import * as path from 'path';
import { Modal, Notice, setIcon, TFile, type App } from 'obsidian';
import {
  formatClock,
  formatRelativeTime,
  listAllBots,
  parseFeishuReference,
} from '@synapse/agent-core';
import type { FeishuTargetItem, NotionTargetItem, SearchHit } from '@synapse/shared-protocol';
import type SynapseBridgePlugin from '../main';
import { renderProStatusBanner } from './pro-banner';

export type HubTabId = 'mcp' | 'evernote' | 'notion' | 'feishu' | 'reading' | 'bots';

export class ConnectorModal extends Modal {
  private activeTab: HubTabId;
  private searchQuery = '';
  private searchHits: SearchHit[] = [];
  private enexPath = '';
  private enexLog = '';
  private enexBusy = false;
  private notionTargets: NotionTargetItem[] = [];
  private notionBusy = false;
  private notionFilter = '';
  private publishPageId = '';
  private feishuSpaces: Array<{ spaceId: string; name: string; description: string }> = [];
  private feishuSelectedSpaceId = '';
  private feishuTargets: FeishuTargetItem[] = [];
  private feishuBusy = false;
  private feishuRefInput = '';
  private feishuPublishDocId = '';
  private readingSource: 'weread' | 'flomo' = 'weread';
  private readingRawText = '';
  private readingBookTitle = '';
  private readingLog = '';
  private readingPaths: string[] = [];
  private readingBusy = false;

  constructor(
    app: App,
    private readonly plugin: SynapseBridgePlugin,
    initialTab: HubTabId = 'mcp'
  ) {
    super(app);
    this.activeTab = initialTab;

    const active = app.workspace.getActiveFile();
    if (active) {
      const fm = app.metadataCache.getFileCache(active)?.frontmatter;
      if (fm && typeof fm.notion_id === 'string') {
        this.publishPageId = fm.notion_id;
      }
      if (fm && typeof fm.feishu_doc_id === 'string') {
        this.feishuPublishDocId = fm.feishu_doc_id;
      }
    }
  }

  onOpen(): void {
    this.render();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('ag-ob-modal', 'ag-hub-modal');

    const t = (k: string, vars?: Record<string, string | number>) => this.plugin.t(k, vars);

    const head = contentEl.createDiv({ cls: 'ag-ob-head' });
    const brand = head.createDiv({ cls: 'ag-brand' });
    setIcon(brand.createSpan({ cls: 'ag-brand-icon' }), 'database');
    brand.createEl('h3', { cls: 'ag-diff-title', text: t('hub_title') });
    head.createEl('p', { cls: 'ag-section-desc', text: t('hub_subtitle') });

    const tabs = contentEl.createDiv({ cls: 'ag-tabs ag-hub-tabs' });
    const defs: Array<{ id: HubTabId; icon: string; label: string }> = [
      { id: 'mcp', icon: 'search', label: t('hub_tab_mcp') },
      { id: 'evernote', icon: 'file-archive', label: t('hub_tab_enex') },
      { id: 'notion', icon: 'book-open', label: t('hub_tab_notion') },
      { id: 'feishu', icon: 'file-text', label: t('hub_tab_feishu') },
      { id: 'reading', icon: 'book-marked', label: t('hub_tab_reading') },
      { id: 'bots', icon: 'bot', label: t('hub_tab_bots') },
    ];
    defs.forEach((d) => {
      const btn = tabs.createEl('button', {
        cls: `ag-tab-btn${this.activeTab === d.id ? ' is-active' : ''}`,
      });
      setIcon(btn.createSpan(), d.icon);
      btn.createSpan({ text: d.label });
      btn.addEventListener('click', () => {
        this.activeTab = d.id;
        this.render();
      });
    });

    const body = contentEl.createDiv({ cls: 'ag-ob-body' });
    if (this.activeTab === 'mcp') this.renderMcpTab(body);
    else if (this.activeTab === 'evernote') this.renderEvernoteTab(body);
    else if (this.activeTab === 'notion') this.renderNotionTab(body);
    else if (this.activeTab === 'feishu') this.renderFeishuTab(body);
    else if (this.activeTab === 'reading') this.renderReadingTab(body);
    else this.renderBotsGatewayTab(body);
  }

  /* ---------- Tab A: Local Hybrid Search & MCP Server ---------- */

  private renderMcpTab(body: HTMLElement): void {
    const t = (k: string, vars?: Record<string, string | number>) => this.plugin.t(k, vars);

    const idxCard = body.createDiv({ cls: 'ag-section-card' });
    const idxHead = idxCard.createDiv({ cls: 'ag-section-head' });
    idxHead.createDiv({
      cls: 'ag-section-title',
      text: t('mcp_index_stats', { n: this.plugin.searchIndex.getDocumentCount() }),
    });
    const rebuildBtn = idxHead.createEl('button', { cls: 'ag-pill-btn' });
    setIcon(rebuildBtn.createSpan(), 'refresh-cw');
    rebuildBtn.createSpan({ text: t('mcp_rebuild_btn') });
    rebuildBtn.addEventListener('click', async () => {
      rebuildBtn.disabled = true;
      const res = await this.plugin.searchIndex.rebuildOrSync(true);
      rebuildBtn.disabled = false;
      new Notice(`Indexed ${res.total} notes`);
      this.render();
    });

    const searchRow = idxCard.createDiv({ cls: 'ag-history-controls' });
    const wrap = searchRow.createDiv({ cls: 'ag-search-wrap' });
    setIcon(wrap.createSpan({ cls: 'ag-search-icon' }), 'search');
    const qInput = wrap.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      placeholder: t('mcp_search_ph'),
    });
    qInput.value = this.searchQuery;
    const doSearch = async () => {
      this.searchQuery = qInput.value.trim();
      this.searchHits = this.searchQuery ? await this.plugin.searchIndex.search(this.searchQuery, 8) : [];
      this.render();
    };
    qInput.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Enter') void doSearch();
    });

    const goBtn = searchRow.createEl('button', { cls: 'ag-pill-btn is-primary', text: t('mcp_search_btn') });
    goBtn.addEventListener('click', () => void doSearch());

    if (this.searchHits.length > 0) {
      const hitsBox = idxCard.createDiv({ cls: 'ag-hub-list' });
      for (const hit of this.searchHits) {
        const row = hitsBox.createDiv({ cls: 'ag-history-item' });
        const head = row.createDiv({ cls: 'ag-history-item-head' });
        head.createDiv({ cls: 'ag-history-item-title', text: hit.title });
        head.createDiv({
          cls: 'ag-mini-tag is-accent',
          text: `score ${hit.score.toFixed(2)}`,
        });
        row.createDiv({ cls: 'ag-history-ws', text: hit.path });
        row.createDiv({ cls: 'ag-tl-detail', text: hit.snippet });
        row.addEventListener('click', async () => {
          const af = this.app.vault.getAbstractFileByPath(hit.path);
          if (af instanceof TFile) {
            await this.app.workspace.getLeaf(false).openFile(af);
            this.close();
          }
        });
      }
    }

    // Pending MCP Edit Proposals Queue
    const propCard = body.createDiv({ cls: 'ag-section-card' });
    propCard.createDiv({ cls: 'ag-section-title', text: t('mcp_proposals_title') });
    const pending = this.plugin.mcpProposals.listPending();
    if (pending.length === 0) {
      propCard.createDiv({ cls: 'ag-empty-hint', text: t('mcp_proposals_empty') });
    } else {
      const lang = this.plugin.getResolvedLang();
      const propList = propCard.createDiv({ cls: 'ag-hub-list' });
      for (const prop of pending) {
        const card = propList.createDiv({ cls: 'ag-tm-card' });
        const top = card.createDiv({ cls: 'ag-tm-card-head' });
        const meta = top.createDiv({ cls: 'ag-tm-meta' });
        meta.createDiv({ cls: 'ag-tm-label', text: prop.targetPath });
        meta.createDiv({
          cls: 'ag-tm-time',
          text: `${prop.agentName} · ${prop.reason} · ${formatRelativeTime(prop.createdAt, lang)}`,
        });

        const btns = top.createDiv({ cls: 'ag-btn-row' });
        const revBtn = btns.createEl('button', { cls: 'ag-pill-btn is-primary', text: t('mcp_review_diff') });
        revBtn.addEventListener('click', () => {
          this.close();
          void this.plugin.reviewMcpProposal(prop);
        });
        const disBtn = btns.createEl('button', { cls: 'ag-pill-btn', text: t('mcp_dismiss') });
        disBtn.addEventListener('click', () => {
          void this.plugin.dismissMcpProposal(prop.id).then(() => {
            this.plugin.refreshOpenViews();
            this.render();
          });
        });
      }
    }

    // Standard MCP Server Config Generator
    const cfgCard = body.createDiv({ cls: 'ag-section-card' });
    cfgCard.createDiv({ cls: 'ag-section-title', text: t('mcp_config_title') });
    cfgCard.createEl('p', { cls: 'ag-section-desc', text: t('mcp_config_desc') });

    const scriptPath = this.plugin.resolveMcpServerScriptPath();
    const vaultPath = this.plugin.getBasePath();
    cfgCard.createEl('code', {
      cls: 'ag-hub-path',
      text: `node "${scriptPath}" --vault "${vaultPath}"`,
    });

    const jsonSnippet = JSON.stringify(
      {
        mcpServers: {
          'synapse-bridge': {
            command: 'node',
            args: [scriptPath, '--vault', vaultPath],
          },
        },
      },
      null,
      2
    );
    const cliSnippet = `claude mcp add synapse-bridge -- node "${scriptPath}" --vault "${vaultPath}"`;

    const copyRow = cfgCard.createDiv({ cls: 'ag-btn-row' });
    const copyAg = copyRow.createEl('button', { cls: 'ag-pill-btn is-primary' });
    setIcon(copyAg.createSpan(), 'copy');
    copyAg.createSpan({ text: t('mcp_copy_ag') });
    copyAg.addEventListener('click', async () => {
      await navigator.clipboard.writeText(jsonSnippet);
      new Notice(t('copied_toast'));
    });

    const copyClaude = copyRow.createEl('button', { cls: 'ag-pill-btn' });
    setIcon(copyClaude.createSpan(), 'copy');
    copyClaude.createSpan({ text: t('mcp_copy_claude') });
    copyClaude.addEventListener('click', async () => {
      await navigator.clipboard.writeText(jsonSnippet);
      new Notice(t('copied_toast'));
    });

    const copyCli = copyRow.createEl('button', { cls: 'ag-pill-btn' });
    setIcon(copyCli.createSpan(), 'terminal');
    copyCli.createSpan({ text: t('mcp_copy_claude_cli') });
    copyCli.addEventListener('click', async () => {
      await navigator.clipboard.writeText(cliSnippet);
      new Notice(t('copied_toast'));
    });
  }

  /* ---------- Tab B: Evernote .enex Streaming Migration & AI Wash ---------- */

  private renderEvernoteTab(body: HTMLElement): void {
    const t = (k: string, vars?: Record<string, string | number>) => this.plugin.t(k, vars);
    const card = body.createDiv({ cls: 'ag-section-card' });

    card.createDiv({ cls: 'ag-ob-label', text: t('enex_file_label') });
    const dropRow = card.createDiv({ cls: 'ag-history-controls ag-enex-drop' });
    const pathInput = dropRow.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      placeholder: t('enex_path_ph'),
    });
    pathInput.style.flex = '1';
    pathInput.value = this.enexPath;
    pathInput.addEventListener('input', () => {
      this.enexPath = pathInput.value.trim();
    });

    const hiddenPicker = dropRow.createEl('input', {
      type: 'file',
      attr: { accept: '.enex,.xml' },
    });
    hiddenPicker.style.display = 'none';
    hiddenPicker.addEventListener('change', async () => {
      const f = hiddenPicker.files?.[0];
      if (!f) return;
      const fWithPath = f as unknown as { path?: string };
      if (fWithPath.path) {
        this.enexPath = fWithPath.path;
      } else {
        const tmp = path.join(this.plugin.getBridgePaths().absDir, 'uploaded.enex');
        fs.mkdirSync(path.dirname(tmp), { recursive: true });
        fs.writeFileSync(tmp, await f.text(), 'utf-8');
        this.enexPath = tmp;
      }
      pathInput.value = this.enexPath;
    });

    dropRow.addEventListener('dragover', (e: DragEvent) => {
      e.preventDefault();
      dropRow.addClass('is-dragover');
    });
    dropRow.addEventListener('dragleave', () => dropRow.removeClass('is-dragover'));
    dropRow.addEventListener('drop', async (e: DragEvent) => {
      e.preventDefault();
      dropRow.removeClass('is-dragover');
      const f = e.dataTransfer?.files?.[0];
      if (!f) return;
      const fWithPath = f as unknown as { path?: string };
      if (fWithPath.path) {
        this.enexPath = fWithPath.path;
      } else {
        const tmp = path.join(this.plugin.getBridgePaths().absDir, 'dropped.enex');
        fs.mkdirSync(path.dirname(tmp), { recursive: true });
        fs.writeFileSync(tmp, await f.text(), 'utf-8');
        this.enexPath = tmp;
      }
      pathInput.value = this.enexPath;
    });

    const pickBtn = dropRow.createEl('button', { cls: 'ag-pill-btn', text: t('enex_pick_btn') });
    pickBtn.addEventListener('click', () => hiddenPicker.click());

    card.createDiv({ cls: 'ag-ob-label', text: t('enex_folder_label') });
    const folderInput = card.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      value: this.plugin.settings.evernoteTargetFolder,
    });
    folderInput.addEventListener('change', async () => {
      this.plugin.settings.evernoteTargetFolder = folderInput.value.trim() || 'Synapse/Evernote';
      await this.plugin.saveSettings();
    });

    const washRow = card.createEl('label', { cls: 'ag-ob-check-row' });
    const washCheck = washRow.createEl('input', { type: 'checkbox' });
    washCheck.checked = this.plugin.settings.evernoteAiWash;
    washCheck.addEventListener('change', async () => {
      this.plugin.settings.evernoteAiWash = washCheck.checked;
      await this.plugin.saveSettings();
      this.render();
    });
    washRow.createSpan({ text: t('enex_wash_label') });

    if (this.plugin.settings.evernoteAiWash && !this.plugin.licenseManager.hasFeature('evernote_ai_wash')) {
      renderProStatusBanner(card, this.plugin, () => this.render());
    }

    const runBtn = card.createEl('button', { cls: 'ag-pill-btn is-primary' });
    setIcon(runBtn.createSpan(), 'file-down');
    runBtn.createSpan({ text: t('enex_start_btn') });
    runBtn.disabled = this.enexBusy;
    runBtn.addEventListener('click', async () => {
      if (!this.enexPath || !fs.existsSync(this.enexPath)) {
        new Notice(t('enex_no_file'));
        return;
      }
      this.enexBusy = true;
      this.enexLog = '...';
      this.render();
      try {
        const allowAiWash =
          this.plugin.settings.evernoteAiWash &&
          this.plugin.licenseManager.hasFeature('evernote_ai_wash');
        const res = await this.plugin.runEnexImport(this.enexPath, {
          aiWash: allowAiWash,
          onProgress: ({ done, title, stage }) => {
            this.enexLog = `[${stage}] #${done}: ${title}`;
          },
        });
        this.enexLog = t('enex_done', {
          total: res.totalParsed,
          imported: res.imported,
          skipped: res.skippedDuplicate,
          att: res.attachmentsSaved,
          washed: res.aiWashed,
        });
        if (res.errors.length > 0) {
          this.enexLog += `\n\nErrors:\n${res.errors.join('\n')}`;
        }
        new Notice(this.enexLog.split('\n')[0]);
      } catch (err) {
        this.enexLog = (err as Error).message;
      } finally {
        this.enexBusy = false;
        this.render();
      }
    });

    if (this.enexLog) {
      card.createEl('pre', { cls: 'ag-ob-verify-log', text: this.enexLog });
    }
  }

  /* ---------- Tab C: Notion Mirror Pull & Diff-Reviewed Publish ---------- */

  private renderNotionTab(body: HTMLElement): void {
    const t = (k: string, vars?: Record<string, string | number>) => this.plugin.t(k, vars);

    const cfgCard = body.createDiv({ cls: 'ag-section-card' });
    cfgCard.createDiv({ cls: 'ag-ob-label', text: t('notion_token_label') });
    const tokRow = cfgCard.createDiv({ cls: 'ag-history-controls' });
    const tokInput = tokRow.createEl('input', {
      cls: 'ag-search-input',
      type: 'password',
      placeholder: t('notion_token_ph'),
    });
    tokInput.style.flex = '1';
    tokInput.value = this.plugin.settings.notionToken;
    tokInput.addEventListener('change', async () => {
      this.plugin.settings.notionToken = tokInput.value.trim();
      await this.plugin.saveSettings();
    });

    const loadBtn = tokRow.createEl('button', { cls: 'ag-pill-btn is-primary' });
    setIcon(loadBtn.createSpan(), 'refresh-cw');
    loadBtn.createSpan({ text: t('notion_load_btn') });
    loadBtn.disabled = this.notionBusy;
    loadBtn.addEventListener('click', async () => {
      if (!this.plugin.settings.notionToken) {
        new Notice(t('notion_need_token'));
        return;
      }
      this.notionBusy = true;
      this.render();
      try {
        const client = this.plugin.createNotionClient();
        this.notionTargets = await client.searchTargets(this.notionFilter, 30);
      } catch (err) {
        new Notice((err as Error).message);
      } finally {
        this.notionBusy = false;
        this.render();
      }
    });

    if (this.notionTargets.length === 0) {
      cfgCard.createDiv({ cls: 'ag-empty-hint', text: t('notion_empty_targets') });
    } else {
      const list = cfgCard.createDiv({ cls: 'ag-hub-list' });
      for (const item of this.notionTargets) {
        const row = list.createDiv({ cls: 'ag-tm-card' });
        const top = row.createDiv({ cls: 'ag-tm-card-head' });
        const meta = top.createDiv({ cls: 'ag-tm-meta' });
        meta.createDiv({ cls: 'ag-tm-label', text: item.title });
        meta.createDiv({ cls: 'ag-tm-time', text: `${item.objectType} · ${item.id}` });

        const pullBtn = top.createEl('button', { cls: 'ag-pill-btn is-primary', text: t('notion_pull_btn') });
        pullBtn.addEventListener('click', async () => {
          pullBtn.disabled = true;
          try {
            const res = await this.plugin.pullNotionTarget(item);
            new Notice(t('notion_pulled_toast', { pulled: res.pulled, skipped: res.skippedUnchanged }));
          } catch (err) {
            new Notice((err as Error).message);
          } finally {
            pullBtn.disabled = false;
          }
        });
      }
    }

    // Publish active note back to Notion with Visual Diff
    const pubCard = body.createDiv({ cls: 'ag-section-card' });
    const active = this.app.workspace.getActiveFile();
    pubCard.createDiv({
      cls: 'ag-section-title',
      text: active ? `${t('notion_publish_active')} — ${active.basename}` : t('notion_publish_active'),
    });

    const pubRow = pubCard.createDiv({ cls: 'ag-history-controls' });
    const idInput = pubRow.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      placeholder: t('notion_page_id_ph'),
    });
    idInput.style.flex = '1';
    idInput.value = this.publishPageId;
    idInput.addEventListener('input', () => {
      this.publishPageId = idInput.value.trim();
    });

    const pubBtn = pubRow.createEl('button', { cls: 'ag-pill-btn is-primary', text: t('diff_apply') });
    pubBtn.addEventListener('click', async () => {
      this.close();
      await this.plugin.publishActiveNoteToNotionWithDiff(this.publishPageId);
    });
  }

  /* ---------- Tab D: Feishu Docx & Wiki Bi-Directional Sync ---------- */

  private renderFeishuTab(body: HTMLElement): void {
    const t = (k: string, vars?: Record<string, string | number>) => this.plugin.t(k, vars);
    renderProStatusBanner(body, this.plugin, () => this.render());

    const isPro = this.plugin.licenseManager.hasFeature('cloud_sync');
    const cfgCard = body.createDiv({ cls: 'ag-section-card' });

    const credRow = cfgCard.createDiv({ cls: 'ag-history-controls' });
    const idIn = credRow.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      placeholder: t('feishu_app_id_label'),
    });
    idIn.style.flex = '1';
    idIn.value = this.plugin.settings.feishuAppId;
    idIn.addEventListener('change', async () => {
      this.plugin.settings.feishuAppId = idIn.value.trim();
      await this.plugin.saveSettings();
    });

    const secIn = credRow.createEl('input', {
      cls: 'ag-search-input',
      type: 'password',
      placeholder: t('feishu_app_secret_label'),
    });
    secIn.style.flex = '1';
    secIn.value = this.plugin.settings.feishuAppSecret;
    secIn.addEventListener('change', async () => {
      this.plugin.settings.feishuAppSecret = secIn.value.trim();
      await this.plugin.saveSettings();
    });

    const loadSpacesBtn = credRow.createEl('button', { cls: 'ag-pill-btn is-primary' });
    setIcon(loadSpacesBtn.createSpan(), 'refresh-cw');
    loadSpacesBtn.createSpan({ text: t('feishu_load_spaces_btn') });
    loadSpacesBtn.disabled = this.feishuBusy || !isPro;
    loadSpacesBtn.addEventListener('click', async () => {
      if (!this.plugin.settings.feishuAppId || !this.plugin.settings.feishuAppSecret) {
        new Notice(t('feishu_need_creds'));
        return;
      }
      this.feishuBusy = true;
      this.render();
      try {
        const client = this.plugin.createFeishuClient();
        this.feishuSpaces = await client.listWikiSpaces(20);
        if (this.feishuSpaces.length > 0 && !this.feishuSelectedSpaceId) {
          this.feishuSelectedSpaceId = this.feishuSpaces[0].spaceId;
          this.feishuTargets = await client.listWikiNodes(this.feishuSelectedSpaceId, 30);
        }
      } catch (err) {
        new Notice((err as Error).message);
      } finally {
        this.feishuBusy = false;
        this.render();
      }
    });

    if (this.feishuSpaces.length > 0) {
      const spaceRow = cfgCard.createDiv({ cls: 'ag-history-controls' });
      const spaceWrap = spaceRow.createDiv({ cls: 'ag-mode-wrap' });
      spaceWrap.style.flex = '1';
      const spaceSel = spaceWrap.createEl('select', { cls: 'ag-wf-select' });
      spaceSel.style.width = '100%';
      setIcon(spaceWrap.createSpan({ cls: 'ag-mode-caret' }), 'chevron-down');
      for (const sp of this.feishuSpaces) {
        const opt = spaceSel.createEl('option', { value: sp.spaceId, text: sp.name });
        if (sp.spaceId === this.feishuSelectedSpaceId) opt.selected = true;
      }
      spaceSel.addEventListener('change', () => {
        this.feishuSelectedSpaceId = spaceSel.value;
      });
      const loadNodesBtn = spaceRow.createEl('button', {
        cls: 'ag-pill-btn',
        text: t('feishu_load_nodes_btn'),
      });
      loadNodesBtn.disabled = this.feishuBusy || !isPro;
      loadNodesBtn.addEventListener('click', async () => {
        if (!this.feishuSelectedSpaceId) return;
        this.feishuBusy = true;
        this.render();
        try {
          const client = this.plugin.createFeishuClient();
          this.feishuTargets = await client.listWikiNodes(this.feishuSelectedSpaceId, 40);
        } catch (err) {
          new Notice((err as Error).message);
        } finally {
          this.feishuBusy = false;
          this.render();
        }
      });
    }

    // Direct URL or Docx/Wiki Token pull
    const refRow = cfgCard.createDiv({ cls: 'ag-history-controls' });
    const refIn = refRow.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      placeholder: t('feishu_ref_ph'),
    });
    refIn.style.flex = '1';
    refIn.value = this.feishuRefInput;
    refIn.addEventListener('input', () => {
      this.feishuRefInput = refIn.value.trim();
    });
    const refPullBtn = refRow.createEl('button', {
      cls: 'ag-pill-btn is-primary',
      text: t('feishu_pull_btn'),
    });
    refPullBtn.disabled = this.feishuBusy || !isPro;
    refPullBtn.addEventListener('click', async () => {
      const parsed = parseFeishuReference(this.feishuRefInput);
      if (!parsed) {
        new Notice(t('feishu_ref_ph'));
        return;
      }
      this.feishuBusy = true;
      this.render();
      try {
        const client = this.plugin.createFeishuClient();
        const item: FeishuTargetItem =
          parsed.kind === 'wiki'
            ? await client.resolveWikiNode(parsed.token)
            : {
                token: parsed.token,
                objectType: 'docx',
                title: '',
                url: `${(this.plugin.settings.feishuApiBaseUrl || 'https://open.feishu.cn').replace('open.', '')}/docx/${parsed.token}`,
              };
        const res = await this.plugin.pullFeishuTargets([item]);
        new Notice(t('feishu_pulled_toast', { pulled: res.pulled, skipped: res.skippedUnchanged }));
      } catch (err) {
        new Notice((err as Error).message);
      } finally {
        this.feishuBusy = false;
        this.render();
      }
    });

    if (this.feishuTargets.length === 0) {
      cfgCard.createDiv({ cls: 'ag-empty-hint', text: t('feishu_empty_targets') });
    } else {
      const list = cfgCard.createDiv({ cls: 'ag-hub-list' });
      for (const item of this.feishuTargets) {
        const row = list.createDiv({ cls: 'ag-tm-card' });
        const top = row.createDiv({ cls: 'ag-tm-card-head' });
        const meta = top.createDiv({ cls: 'ag-tm-meta' });
        meta.createDiv({ cls: 'ag-tm-label', text: item.title });
        meta.createDiv({ cls: 'ag-tm-time', text: `${item.objectType} · ${item.token}` });
        const pullBtn = top.createEl('button', {
          cls: 'ag-pill-btn is-primary',
          text: t('feishu_pull_btn'),
        });
        pullBtn.disabled = !isPro;
        pullBtn.addEventListener('click', async () => {
          pullBtn.disabled = true;
          try {
            const res = await this.plugin.pullFeishuTargets([item]);
            new Notice(t('feishu_pulled_toast', { pulled: res.pulled, skipped: res.skippedUnchanged }));
          } catch (err) {
            new Notice((err as Error).message);
          } finally {
            pullBtn.disabled = false;
          }
        });
      }
    }

    // Diff-reviewed Publish back to Feishu Docx
    const pubCard = body.createDiv({ cls: 'ag-section-card' });
    const active = this.app.workspace.getActiveFile();
    pubCard.createDiv({
      cls: 'ag-section-title',
      text: active ? `${t('feishu_publish_active')} — ${active.basename}` : t('feishu_publish_active'),
    });
    const pubRow = pubCard.createDiv({ cls: 'ag-history-controls' });
    const docIdInput = pubRow.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      placeholder: t('feishu_doc_id_ph'),
    });
    docIdInput.style.flex = '1';
    docIdInput.value = this.feishuPublishDocId;
    docIdInput.addEventListener('input', () => {
      this.feishuPublishDocId = docIdInput.value.trim();
    });
    const pubBtn = pubRow.createEl('button', { cls: 'ag-pill-btn is-primary', text: t('diff_apply') });
    pubBtn.disabled = !isPro;
    pubBtn.addEventListener('click', async () => {
      this.close();
      await this.plugin.publishActiveNoteToFeishuWithDiff(this.feishuPublishDocId);
    });
  }

  /* ---------- Tab E: WeRead & Flomo Reading Highlight Importer ---------- */

  private renderReadingTab(body: HTMLElement): void {
    const t = (k: string, vars?: Record<string, string | number>) => this.plugin.t(k, vars);
    renderProStatusBanner(body, this.plugin, () => this.render());

    const isPro = this.plugin.licenseManager.hasFeature('reading_importers');
    const card = body.createDiv({ cls: 'ag-section-card' });

    const seg = card.createDiv({ cls: 'ag-seg-group' });
    const srcDefs: Array<{ id: 'weread' | 'flomo'; label: string }> = [
      { id: 'weread', label: t('reading_source_weread') },
      { id: 'flomo', label: t('reading_source_flomo') },
    ];
    for (const d of srcDefs) {
      const btn = seg.createEl('button', {
        cls: `ag-seg-btn${this.readingSource === d.id ? ' is-active' : ''}`,
        text: d.label,
      });
      btn.addEventListener('click', () => {
        this.readingSource = d.id;
        this.render();
      });
    }

    card.createDiv({ cls: 'ag-ob-label', text: t('reading_drop_label') });
    const pickerRow = card.createDiv({ cls: 'ag-history-controls ag-enex-drop' });
    const hiddenFile = pickerRow.createEl('input', {
      type: 'file',
      attr: { accept: '.md,.txt,.html,.htm,.json' },
    });
    hiddenFile.style.display = 'none';
    hiddenFile.addEventListener('change', async () => {
      const f = hiddenFile.files?.[0];
      if (!f) return;
      this.readingRawText = await f.text();
      if (!this.readingBookTitle && this.readingSource === 'weread') {
        this.readingBookTitle = f.name.replace(/\.[^.]+$/, '');
      }
      this.render();
    });

    pickerRow.addEventListener('dragover', (e: DragEvent) => {
      e.preventDefault();
      pickerRow.addClass('is-dragover');
    });
    pickerRow.addEventListener('dragleave', () => pickerRow.removeClass('is-dragover'));
    pickerRow.addEventListener('drop', async (e: DragEvent) => {
      e.preventDefault();
      pickerRow.removeClass('is-dragover');
      const f = e.dataTransfer?.files?.[0];
      if (!f) return;
      this.readingRawText = await f.text();
      if (!this.readingBookTitle && this.readingSource === 'weread') {
        this.readingBookTitle = f.name.replace(/\.[^.]+$/, '');
      }
      this.render();
    });

    const pickBtn = pickerRow.createEl('button', { cls: 'ag-pill-btn' });
    setIcon(pickBtn.createSpan(), 'upload');
    pickBtn.createSpan({ text: t('reading_pick_btn') });
    pickBtn.addEventListener('click', () => hiddenFile.click());

    if (this.readingSource === 'weread') {
      const titleInput = pickerRow.createEl('input', {
        cls: 'ag-search-input',
        type: 'text',
        placeholder: t('reading_book_ph'),
      });
      titleInput.style.flex = '1';
      titleInput.value = this.readingBookTitle;
      titleInput.addEventListener('input', () => {
        this.readingBookTitle = titleInput.value.trim();
      });
    }

    const pasteArea = card.createEl('textarea', {
      cls: 'ag-reading-textarea',
      attr: { placeholder: t('reading_paste_ph') },
    });
    pasteArea.placeholder = t('reading_paste_ph');
    pasteArea.value = this.readingRawText;
    pasteArea.addEventListener('input', () => {
      this.readingRawText = pasteArea.value;
    });

    const runBtn = card.createEl('button', { cls: 'ag-pill-btn is-primary' });
    setIcon(runBtn.createSpan(), 'book-marked');
    runBtn.createSpan({ text: t('reading_import_btn') });
    runBtn.disabled = this.readingBusy || !isPro;
    runBtn.addEventListener('click', async () => {
      if (!this.readingRawText.trim()) {
        new Notice(t('reading_need_input'));
        return;
      }
      this.readingBusy = true;
      this.readingLog = '';
      this.render();
      try {
        const res = await this.plugin.importReadingContent(
          this.readingSource,
          this.readingRawText,
          this.readingBookTitle
        );
        this.readingPaths = res.outputPaths;
        this.readingLog = t('reading_done_toast', {
          notes: res.notesUpdated,
          added: res.itemsAdded,
          skipped: res.itemsSkipped,
        });
        new Notice(this.readingLog);
      } catch (err) {
        this.readingLog = (err as Error).message;
      } finally {
        this.readingBusy = false;
        this.render();
      }
    });

    if (this.readingLog) {
      card.createEl('pre', { cls: 'ag-ob-verify-log is-ok', text: this.readingLog });
    }
    if (this.readingPaths.length > 0) {
      const outList = card.createDiv({ cls: 'ag-hub-list' });
      for (const p of this.readingPaths) {
        const linkRow = outList.createDiv({ cls: 'ag-hub-link-row' });
        linkRow.createSpan({ text: p });
        linkRow.addEventListener('click', async () => {
          const af = this.app.vault.getAbstractFileByPath(p);
          if (af instanceof TFile) {
            await this.app.workspace.getLeaf(false).openFile(af);
            this.close();
          }
        });
      }
    }
  }

  private renderBotsGatewayTab(root: HTMLElement): void {
    const t = (k: string, vars?: Record<string, string | number>) => this.plugin.t(k, vars);
    const lang = this.plugin.getResolvedLang();
    const s = this.plugin.settings;
    const cfg = s.botGateway;
    const gw = this.plugin.botGateway;
    const snap = gw?.getStatus() || {
      running: false,
      feishuConnected: false,
      slackConnected: false,
      wecomListening: false,
      wecomPort: 0,
      lastError: '',
    };

    const headCard = root.createDiv({ cls: 'ag-section-card' });
    const topBar = headCard.createDiv({ cls: 'ag-gw-head-bar' });
    const titleWrap = topBar.createDiv();
    titleWrap.createDiv({ cls: 'ag-section-title', text: t('gw_title') });
    titleWrap.createEl('p', { cls: 'ag-section-desc', text: t('gw_desc') });

    const toggleBtn = topBar.createEl('button', {
      cls: `ag-pill-btn${snap.running ? '' : ' is-primary'}`,
      attr: { type: 'button' },
    });
    setIcon(toggleBtn.createSpan(), snap.running ? 'square' : 'play');
    toggleBtn.createSpan({ text: snap.running ? t('gw_stop_btn') : t('gw_start_btn') });
    toggleBtn.addEventListener('click', async () => {
      if (!gw) return;
      if (snap.running) {
        gw.stop();
        new Notice(t('gw_stopped_toast'));
      } else {
        await this.plugin.saveSettings();
        await gw.start();
        new Notice(t('gw_started_toast'));
      }
      this.render();
    });

    const statusRow = headCard.createDiv({ cls: 'ag-bot-tags-row' });
    statusRow.createSpan({
      cls: `ag-mini-tag${snap.running ? ' is-accent' : ''}`,
      text: snap.running ? t('gw_status_running') : t('gw_status_stopped'),
    });
    statusRow.createSpan({
      cls: `ag-mini-tag${snap.feishuConnected ? ' is-accent' : ''}`,
      text: `Feishu · ${snap.feishuConnected ? t('gw_state_connected') : t('gw_state_disconnected')}`,
    });
    statusRow.createSpan({
      cls: `ag-mini-tag${snap.slackConnected ? ' is-accent' : ''}`,
      text: `Slack · ${snap.slackConnected ? t('gw_state_connected') : t('gw_state_disconnected')}`,
    });
    statusRow.createSpan({
      cls: `ag-mini-tag${snap.wecomListening ? ' is-accent' : ''}`,
      text: `WeCom · ${snap.wecomListening ? t('gw_state_listening', { port: snap.wecomPort }) : t('gw_state_disconnected')}`,
    });
    if (snap.lastError) {
      headCard.createEl('pre', { cls: 'ag-ob-verify-log is-err', text: snap.lastError });
    }

    // Routing & Allowlist
    const routeCard = root.createDiv({ cls: 'ag-section-card' });
    routeCard.createDiv({ cls: 'ag-section-title', text: t('gw_routing_title') });

    const defBotRow = routeCard.createDiv({ cls: 'ag-form-field' });
    defBotRow.createEl('label', { cls: 'ag-form-label', text: t('gw_default_bot_label') });
    const botSel = defBotRow.createEl('select', { cls: 'ag-select-input' });
    listAllBots(s, lang).forEach((b) => {
      const opt = botSel.createEl('option', { value: b.id, text: b.name });
      if ((cfg.defaultBotId || 'default') === b.id) opt.selected = true;
    });
    botSel.value = cfg.defaultBotId || 'default';
    botSel.addEventListener('change', () => {
      cfg.defaultBotId = botSel.value || 'default';
    });

    const allowRow = routeCard.createDiv({ cls: 'ag-form-field' });
    allowRow.createEl('label', { cls: 'ag-form-label', text: t('gw_allowed_users_label') });
    const allowInput = allowRow.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      placeholder: t('gw_allowed_users_ph'),
    });
    allowInput.value = (cfg.allowedUsers || []).join(', ');
    allowInput.addEventListener('input', () => {
      cfg.allowedUsers = allowInput.value
        .split(/[,，\n]/)
        .map((x) => x.trim())
        .filter(Boolean);
    });

    const addField = (
      parent: HTMLElement,
      labelKey: string,
      value: string,
      onChange: (val: string) => void,
      secret = false,
      placeholder = ''
    ): HTMLElement => {
      const row = parent.createDiv({ cls: 'ag-form-field' });
      row.createEl('label', { cls: 'ag-form-label', text: t(labelKey) });
      const inp = row.createEl('input', {
        cls: 'ag-search-input',
        type: secret ? 'password' : 'text',
        placeholder,
      });
      inp.value = value;
      inp.addEventListener('input', () => onChange(inp.value.trim()));
      return row;
    };

    // Feishu WS
    const feishuCard = root.createDiv({ cls: 'ag-section-card' });
    feishuCard.createDiv({ cls: 'ag-section-title', text: t('gw_feishu_title') });
    const fsEnableLabel = feishuCard.createEl('label', { cls: 'ag-bot-check' });
    const fsEnableCb = fsEnableLabel.createEl('input', { type: 'checkbox' });
    fsEnableCb.checked = Boolean(cfg.feishuEnabled);
    fsEnableCb.addEventListener('change', () => {
      cfg.feishuEnabled = fsEnableCb.checked;
    });
    fsEnableLabel.createSpan({ text: t('gw_feishu_enable') });

    const fsGlobalLabel = feishuCard.createEl('label', { cls: 'ag-bot-check' });
    const fsGlobalCb = fsGlobalLabel.createEl('input', { type: 'checkbox' });
    fsGlobalCb.checked = cfg.feishuUseGlobalCreds !== false;
    fsGlobalLabel.createSpan({ text: t('gw_feishu_use_global') });
    const fsCredWrap = feishuCard.createDiv();
    fsCredWrap.style.display = fsGlobalCb.checked ? 'none' : 'block';
    fsGlobalCb.addEventListener('change', () => {
      cfg.feishuUseGlobalCreds = fsGlobalCb.checked;
      fsCredWrap.style.display = cfg.feishuUseGlobalCreds ? 'none' : 'block';
    });
    addField(fsCredWrap, 'gw_feishu_appid', cfg.feishuBotAppId, (v) => {
      cfg.feishuBotAppId = v;
    });
    addField(
      fsCredWrap,
      'gw_feishu_secret',
      cfg.feishuBotAppSecret,
      (v) => {
        cfg.feishuBotAppSecret = v;
      },
      true
    );
    addField(fsCredWrap, 'gw_feishu_base', cfg.feishuBotApiBaseUrl, (v) => {
      cfg.feishuBotApiBaseUrl = v || 'https://open.feishu.cn';
    });

    // Slack Socket Mode
    const slackCard = root.createDiv({ cls: 'ag-section-card' });
    slackCard.createDiv({ cls: 'ag-section-title', text: t('gw_slack_title') });
    const slEnableLabel = slackCard.createEl('label', { cls: 'ag-bot-check' });
    const slEnableCb = slEnableLabel.createEl('input', { type: 'checkbox' });
    slEnableCb.checked = Boolean(cfg.slackEnabled);
    slEnableCb.addEventListener('change', () => {
      cfg.slackEnabled = slEnableCb.checked;
    });
    slEnableLabel.createSpan({ text: t('gw_slack_enable') });
    addField(
      slackCard,
      'gw_slack_app_token',
      cfg.slackAppToken,
      (v) => {
        cfg.slackAppToken = v;
      },
      true
    );
    addField(
      slackCard,
      'gw_slack_bot_token',
      cfg.slackBotToken,
      (v) => {
        cfg.slackBotToken = v;
      },
      true
    );

    // WeCom Callback + Webhook
    const wecomCard = root.createDiv({ cls: 'ag-section-card' });
    wecomCard.createDiv({ cls: 'ag-section-title', text: t('gw_wecom_title') });
    const wcEnableLabel = wecomCard.createEl('label', { cls: 'ag-bot-check' });
    const wcEnableCb = wcEnableLabel.createEl('input', { type: 'checkbox' });
    wcEnableCb.checked = Boolean(cfg.wecomEnabled);
    wcEnableCb.addEventListener('change', () => {
      cfg.wecomEnabled = wcEnableCb.checked;
    });
    wcEnableLabel.createSpan({ text: t('gw_wecom_enable') });

    addField(wecomCard, 'gw_wecom_port', String(cfg.wecomPort || 18910), (v) => {
      const n = Number(v);
      cfg.wecomPort = Number.isFinite(n) && n > 0 && n <= 65535 ? Math.floor(n) : 18910;
    });
    addField(wecomCard, 'gw_wecom_corpid', cfg.wecomCorpId, (v) => {
      cfg.wecomCorpId = v;
    });
    addField(wecomCard, 'gw_wecom_agentid', cfg.wecomAgentId, (v) => {
      cfg.wecomAgentId = v;
    });
    addField(
      wecomCard,
      'gw_wecom_secret',
      cfg.wecomSecret,
      (v) => {
        cfg.wecomSecret = v;
      },
      true
    );
    addField(
      wecomCard,
      'gw_wecom_token',
      cfg.wecomToken,
      (v) => {
        cfg.wecomToken = v;
      },
      true
    );
    addField(
      wecomCard,
      'gw_wecom_aeskey',
      cfg.wecomEncodingAESKey,
      (v) => {
        cfg.wecomEncodingAESKey = v;
      },
      true
    );
    addField(wecomCard, 'gw_wecom_webhook', cfg.wecomWebhookUrl, (v) => {
      cfg.wecomWebhookUrl = v;
    });

    const actionRow = wecomCard.createDiv({ cls: 'ag-queue-item-actions' });
    const saveBtn = actionRow.createEl('button', {
      cls: 'ag-pill-btn is-primary',
      attr: { type: 'button' },
    });
    setIcon(saveBtn.createSpan(), 'save');
    saveBtn.createSpan({ text: t('gw_save_btn') });
    saveBtn.addEventListener('click', async () => {
      await this.plugin.saveSettings();
      if (gw?.getStatus().running) {
        await gw.start();
      }
      new Notice(t('gw_saved_toast'));
      this.render();
    });

    const testWhBtn = actionRow.createEl('button', {
      cls: 'ag-pill-btn',
      attr: { type: 'button' },
    });
    setIcon(testWhBtn.createSpan(), 'send');
    testWhBtn.createSpan({ text: t('gw_wecom_test_webhook_btn') });
    testWhBtn.addEventListener('click', async () => {
      if (!gw) return;
      try {
        await this.plugin.saveSettings();
        await gw.sendWeComWebhook('Synapse Bridge WeCom webhook connected.');
        new Notice(t('gw_wecom_webhook_sent'));
      } catch (err) {
        new Notice((err as Error).message);
      }
    });

    // Recent Logs
    const logCard = root.createDiv({ cls: 'ag-section-card' });
    logCard.createDiv({ cls: 'ag-section-title', text: t('gw_logs_title') });
    const logs = gw?.getRecentLogs() || [];
    if (logs.length === 0) {
      logCard.createDiv({ cls: 'ag-empty-hint', text: t('gw_logs_empty') });
    } else {
      const list = logCard.createDiv({ cls: 'ag-hub-list' });
      logs.slice(0, 12).forEach((entry) => {
        const row = list.createDiv({ cls: 'ag-hub-link-row' });
        row.createSpan({
          cls: `ag-mini-tag${entry.status === 'error' ? ' is-paused' : ' is-accent'}`,
          text: `${entry.platform.toUpperCase()} · ${entry.botName}`,
        });
        row.createSpan({
          cls: 'ag-queue-text',
          text: `${entry.senderId}: ${entry.promptPreview} -> ${entry.summary}`,
        });
        row.createSpan({
          cls: 'ag-msg-time',
          text: formatClock(entry.at),
        });
      });
    }
  }
}
