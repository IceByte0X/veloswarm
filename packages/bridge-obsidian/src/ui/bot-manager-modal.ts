import { Modal, Notice, setIcon, type App } from 'obsidian';
import { BOT_ICON_OPTIONS, listAllBots } from '@synapse/agent-core';
import type { BotAccessMode, EngineMode, SynapseBotProfile } from '@synapse/shared-protocol';
import type SynapseBridgePlugin from '../main';

export class BotManagerModal extends Modal {
  constructor(
    app: App,
    private readonly plugin: SynapseBridgePlugin,
    private readonly onBotSelected?: (botId: string) => void
  ) {
    super(app);
  }

  onOpen(): void {
    this.render();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('ag-ob-modal', 'ag-hub-modal', 'ag-bot-modal');

    const t = (k: string, vars?: Record<string, string | number>) => this.plugin.t(k, vars);
    const lang = this.plugin.getResolvedLang();

    const head = contentEl.createDiv({ cls: 'ag-ob-head' });
    const topRow = head.createDiv({ cls: 'ag-diff-head-row' });
    const brand = topRow.createDiv({ cls: 'ag-brand' });
    setIcon(brand.createSpan({ cls: 'ag-brand-icon' }), 'bot');
    brand.createEl('h3', { cls: 'ag-diff-title', text: t('bots_modal_title') });

    const newBtn = topRow.createEl('button', { cls: 'ag-msg-btn is-accent', attr: { type: 'button' } });
    setIcon(newBtn.createSpan(), 'plus');
    newBtn.createSpan({ text: t('bot_create_btn') });
    newBtn.addEventListener('click', () => {
      new BotEditorModal(this.app, this.plugin, null, () => {
        this.plugin.refreshOpenViews();
        this.render();
      }).open();
    });
    head.createEl('p', { cls: 'ag-section-desc', text: t('bots_modal_desc') });

    const body = contentEl.createDiv({ cls: 'ag-ob-body' });
    const list = body.createDiv({ cls: 'ag-bot-modal-list' });

    const allBots = listAllBots(this.plugin.settings, lang);
    const activeBotId = this.plugin.settings.activeBotId || 'default';

    allBots.forEach((bot) => {
      const isDefault = bot.id === 'default';
      const isActive = bot.id === activeBotId;
      const card = list.createDiv({
        cls: `ag-wf-card ag-bot-card${isActive ? ' is-selected' : ''}`,
      });

      const rowHead = card.createDiv({ cls: 'ag-wf-head' });
      const titleGroup = rowHead.createDiv({ cls: 'ag-bot-title-group' });
      const iconBadge = titleGroup.createSpan({ cls: 'ag-bot-icon-badge' });
      setIcon(iconBadge, bot.icon || 'bot');

      const nameCol = titleGroup.createDiv({ cls: 'ag-bot-name-col' });
      const nameRow = nameCol.createDiv({ cls: 'ag-bot-name-row' });
      nameRow.createSpan({ cls: 'ag-bot-card-name', text: bot.name });
      if (isDefault) {
        nameRow.createSpan({ cls: 'ag-mini-tag', text: t('bot_builtin_tag') });
      }
      if (isActive) {
        nameRow.createSpan({ cls: 'ag-mini-tag is-accent', text: t('bot_active_tag') });
      }
      if (bot.description) {
        nameCol.createDiv({ cls: 'ag-bot-card-desc', text: bot.description });
      }

      const actions = rowHead.createDiv({ cls: 'ag-queue-item-actions' });
      const useBtn = actions.createEl('button', {
        cls: `ag-msg-btn${isActive ? '' : ' is-accent'}`,
        attr: { type: 'button' },
      });
      setIcon(useBtn.createSpan(), isActive ? 'check' : 'play');
      useBtn.createSpan({ text: isActive ? t('bot_in_use_btn') : t('bot_use_btn') });
      useBtn.addEventListener('click', async () => {
        this.plugin.settings.activeBotId = bot.id;
        await this.plugin.saveSettings();
        this.onBotSelected?.(bot.id);
        this.plugin.refreshOpenViews();
        new Notice(t('bot_switched_toast', { name: bot.name }));
        this.close();
      });

      if (!isDefault) {
        const editBtn = actions.createEl('button', {
          cls: 'ag-msg-btn',
          attr: { type: 'button', title: t('bot_edit_btn') },
        });
        setIcon(editBtn.createSpan(), 'pencil');
        editBtn.createSpan({ text: t('bot_edit_btn') });
        editBtn.addEventListener('click', () => {
          new BotEditorModal(this.app, this.plugin, bot, () => {
            this.plugin.refreshOpenViews();
            this.render();
          }).open();
        });

        const delBtn = actions.createEl('button', {
          cls: 'ag-msg-btn ag-msg-btn-danger',
          attr: { type: 'button', title: t('bot_delete_btn') },
        });
        setIcon(delBtn.createSpan(), 'trash-2');
        delBtn.addEventListener('click', async () => {
          this.plugin.settings.bots = (this.plugin.settings.bots || []).filter(
            (b) => b.id !== bot.id
          );
          if (this.plugin.settings.activeBotId === bot.id) {
            this.plugin.settings.activeBotId = 'default';
          }
          if (this.plugin.settings.botGateway?.defaultBotId === bot.id) {
            this.plugin.settings.botGateway.defaultBotId = 'default';
          }
          await this.plugin.saveSettings();
          this.plugin.refreshOpenViews();
          new Notice(t('bot_deleted_toast', { name: bot.name }));
          this.render();
        });
      }

      // Summary capability badges
      const tagsRow = card.createDiv({ cls: 'ag-bot-tags-row' });
      const accessKey =
        bot.accessMode === 'read-only'
          ? 'bot_access_readonly'
          : bot.accessMode === 'diff-only'
          ? 'bot_access_diff'
          : 'bot_access_write';
      tagsRow.createSpan({
        cls: `ag-mini-tag${bot.accessMode === 'read-only' ? ' is-paused' : ''}`,
        text: t(accessKey),
      });
      if (bot.tools.autoRag) tagsRow.createSpan({ cls: 'ag-mini-tag', text: 'Auto-RAG' });
      if (bot.tools.graphLinks) tagsRow.createSpan({ cls: 'ag-mini-tag', text: t('bot_tool_graph_short') });
      if (bot.tools.activeNote) tagsRow.createSpan({ cls: 'ag-mini-tag', text: t('bot_tool_active_short') });
      if (bot.tools.mcpTools) tagsRow.createSpan({ cls: 'ag-mini-tag', text: 'MCP' });
      if (bot.tools.workflows) tagsRow.createSpan({ cls: 'ag-mini-tag', text: t('bot_tool_wf_short') });
      if (bot.scopeFolders?.length > 0) {
        tagsRow.createSpan({
          cls: 'ag-mini-tag is-accent',
          text: `${t('bot_scope_short')}: ${bot.scopeFolders.join(', ')}`,
        });
      }
      if (bot.engineOverride) {
        tagsRow.createSpan({
          cls: 'ag-mini-tag',
          text: `${t(`engine_${bot.engineOverride}`)}${bot.modelOverride ? ` · ${bot.modelOverride}` : ''}`,
        });
      } else if (bot.modelOverride) {
        tagsRow.createSpan({ cls: 'ag-mini-tag', text: bot.modelOverride });
      }
      if (bot.triggerAliases && bot.triggerAliases.length > 0) {
        tagsRow.createSpan({
          cls: 'ag-mini-tag',
          text: bot.triggerAliases.map((a) => `@${a.replace(/^@/, '')}`).join(' '),
        });
      }
    });

    if ((this.plugin.settings.bots || []).length === 0) {
      const hint = body.createDiv({ cls: 'ag-empty-hint', text: t('bots_empty_hint') });
      hint.style.marginTop = '8px';
    }
  }
}

export class BotEditorModal extends Modal {
  private draft: SynapseBotProfile;
  private isEdit: boolean;

  constructor(
    app: App,
    private readonly plugin: SynapseBridgePlugin,
    existing: SynapseBotProfile | null,
    private readonly onSaved: (bot: SynapseBotProfile) => void
  ) {
    super(app);
    this.isEdit = Boolean(existing);
    const now = new Date().toISOString();
    this.draft = existing
      ? {
          ...existing,
          tools: { ...existing.tools },
          scopeFolders: [...(existing.scopeFolders || [])],
          triggerAliases: [...(existing.triggerAliases || [])],
        }
      : {
          id: `bot_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
          name: '',
          icon: 'bot',
          description: '',
          systemPrompt: '',
          accessMode: 'diff-only',
          tools: {
            autoRag: true,
            graphLinks: true,
            activeNote: true,
            mcpTools: true,
            workflows: false,
          },
          scopeFolders: [],
          engineOverride: '',
          modelOverride: '',
          triggerAliases: [],
          createdAt: now,
          updatedAt: now,
        };
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('ag-ob-modal', 'ag-hub-modal', 'ag-bot-modal');

    const t = (k: string, vars?: Record<string, string | number>) => this.plugin.t(k, vars);

    const head = contentEl.createDiv({ cls: 'ag-ob-head' });
    const brand = head.createDiv({ cls: 'ag-brand' });
    setIcon(brand.createSpan({ cls: 'ag-brand-icon' }), this.draft.icon || 'bot');
    brand.createEl('h3', {
      cls: 'ag-diff-title',
      text: this.isEdit ? t('bot_editor_edit_title') : t('bot_editor_new_title'),
    });

    const body = contentEl.createDiv({ cls: 'ag-ob-body' });

    // 1. Core Identity (First Screen)
    const idCard = body.createDiv({ cls: 'ag-section-card' });

    const nameRow = idCard.createDiv({ cls: 'ag-form-field' });
    nameRow.createEl('label', { cls: 'ag-form-label', text: t('bot_field_name') });
    const nameInput = nameRow.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      placeholder: t('bot_field_name_ph'),
    });
    nameInput.value = this.draft.name;
    nameInput.addEventListener('input', () => {
      this.draft.name = nameInput.value;
    });

    const iconRow = idCard.createDiv({ cls: 'ag-form-field' });
    iconRow.createEl('label', { cls: 'ag-form-label', text: t('bot_field_icon') });
    const iconGrid = iconRow.createDiv({ cls: 'ag-bot-icon-grid' });
    const iconBtns: Record<string, HTMLButtonElement> = {};
    BOT_ICON_OPTIONS.forEach((ico) => {
      const btn = iconGrid.createEl('button', {
        cls: `ag-bot-icon-choice${this.draft.icon === ico ? ' is-selected' : ''}`,
        attr: { type: 'button', title: ico },
      });
      setIcon(btn.createSpan(), ico);
      btn.addEventListener('click', () => {
        this.draft.icon = ico;
        Object.entries(iconBtns).forEach(([k, b]) => b.toggleClass('is-selected', k === ico));
      });
      iconBtns[ico] = btn;
    });

    const descRow = idCard.createDiv({ cls: 'ag-form-field' });
    descRow.createEl('label', { cls: 'ag-form-label', text: t('bot_field_desc') });
    const descInput = descRow.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      placeholder: t('bot_field_desc_ph'),
    });
    descInput.value = this.draft.description;
    descInput.addEventListener('input', () => {
      this.draft.description = descInput.value;
    });

    const promptRow = idCard.createDiv({ cls: 'ag-form-field' });
    promptRow.createEl('label', { cls: 'ag-form-label', text: t('bot_field_prompt') });
    const promptInput = promptRow.createEl('textarea', {
      cls: 'ag-bot-textarea',
      attr: { rows: '3', placeholder: t('bot_field_prompt_ph') },
    });
    promptInput.value = this.draft.systemPrompt;
    promptInput.addEventListener('input', () => {
      this.draft.systemPrompt = promptInput.value;
    });

    // 2. Tools & Write Permission Boundaries
    const permCard = body.createDiv({ cls: 'ag-section-card' });
    permCard.createDiv({ cls: 'ag-section-title', text: t('bot_perms_heading') });

    const accessRow = permCard.createDiv({ cls: 'ag-form-field' });
    accessRow.createEl('label', { cls: 'ag-form-label', text: t('bot_field_access') });
    const accessSel = accessRow.createEl('select', { cls: 'ag-select-input' });
    const accessOpts: Array<{ id: BotAccessMode; key: string }> = [
      { id: 'read-only', key: 'bot_access_readonly_desc' },
      { id: 'diff-only', key: 'bot_access_diff_desc' },
      { id: 'write', key: 'bot_access_write_desc' },
    ];
    accessOpts.forEach((opt) => {
      const el = accessSel.createEl('option', { value: opt.id, text: t(opt.key) });
      if (this.draft.accessMode === opt.id) el.selected = true;
    });
    accessSel.value = this.draft.accessMode;
    accessSel.addEventListener('change', () => {
      this.draft.accessMode = accessSel.value as BotAccessMode;
    });

    const toolsGrid = permCard.createDiv({ cls: 'ag-bot-perm-grid' });
    const toolDefs: Array<{ key: keyof SynapseBotProfile['tools']; labelKey: string }> = [
      { key: 'autoRag', labelKey: 'bot_tool_rag' },
      { key: 'graphLinks', labelKey: 'bot_tool_graph' },
      { key: 'activeNote', labelKey: 'bot_tool_active' },
      { key: 'mcpTools', labelKey: 'bot_tool_mcp' },
      { key: 'workflows', labelKey: 'bot_tool_wf' },
    ];
    toolDefs.forEach((td) => {
      const label = toolsGrid.createEl('label', { cls: 'ag-bot-check' });
      const cb = label.createEl('input', { type: 'checkbox' });
      cb.checked = Boolean(this.draft.tools[td.key]);
      cb.addEventListener('change', () => {
        this.draft.tools[td.key] = cb.checked;
      });
      label.createSpan({ text: t(td.labelKey) });
    });

    // 3. Collapsible Advanced Overrides (Defaults to Follow Global)
    const advDetails = body.createEl('details', { cls: 'ag-thinking-details ag-bot-adv' });
    if (
      this.draft.scopeFolders.length > 0 ||
      this.draft.engineOverride ||
      this.draft.modelOverride ||
      (this.draft.triggerAliases && this.draft.triggerAliases.length > 0)
    ) {
      advDetails.setAttribute('open', '');
    }
    const advSum = advDetails.createEl('summary', { cls: 'ag-thinking-summary' });
    setIcon(advSum.createSpan(), 'sliders-horizontal');
    advSum.createSpan({ text: t('bot_adv_summary') });
    setIcon(advSum.createSpan({ cls: 'ag-thinking-chevron' }), 'chevron-right');

    const advBody = advDetails.createDiv({ cls: 'ag-thinking-body' });

    const scopeRow = advBody.createDiv({ cls: 'ag-form-field' });
    scopeRow.createEl('label', { cls: 'ag-form-label', text: t('bot_field_scope') });
    const scopeInput = scopeRow.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      placeholder: t('bot_field_scope_ph'),
    });
    scopeInput.value = this.draft.scopeFolders.join(', ');
    scopeInput.addEventListener('input', () => {
      this.draft.scopeFolders = scopeInput.value
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
    });

    const aliasRow = advBody.createDiv({ cls: 'ag-form-field' });
    aliasRow.createEl('label', { cls: 'ag-form-label', text: t('bot_field_alias') });
    const aliasInput = aliasRow.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      placeholder: t('bot_field_alias_ph'),
    });
    aliasInput.value = (this.draft.triggerAliases || []).join(', ');
    aliasInput.addEventListener('input', () => {
      this.draft.triggerAliases = aliasInput.value
        .split(/[,，\s]+/)
        .map((s) => s.replace(/^@/, '').trim())
        .filter(Boolean);
    });

    const engRow = advBody.createDiv({ cls: 'ag-form-field' });
    engRow.createEl('label', { cls: 'ag-form-label', text: t('bot_field_engine') });
    const engSel = engRow.createEl('select', { cls: 'ag-select-input' });
    const engines: Array<{ val: EngineMode | ''; label: string }> = [
      { val: '', label: t('bot_engine_follow_global') },
      { val: 'agy', label: t('engine_agy') },
      { val: 'claude', label: t('engine_claude') },
      { val: 'codex', label: t('engine_codex') },
      { val: 'api', label: t('engine_api') },
      { val: 'fbp', label: t('engine_fbp') },
    ];
    engines.forEach((opt) => {
      const el = engSel.createEl('option', { value: opt.val, text: opt.label });
      if (this.draft.engineOverride === opt.val) el.selected = true;
    });
    engSel.value = this.draft.engineOverride || '';
    engSel.addEventListener('change', () => {
      this.draft.engineOverride = engSel.value as EngineMode | '';
    });

    const modelRow = advBody.createDiv({ cls: 'ag-form-field' });
    modelRow.createEl('label', { cls: 'ag-form-label', text: t('bot_field_model') });
    const modelInput = modelRow.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      placeholder: t('bot_field_model_ph'),
    });
    modelInput.value = this.draft.modelOverride;
    modelInput.addEventListener('input', () => {
      this.draft.modelOverride = modelInput.value.trim();
    });

    // Footer buttons
    const foot = contentEl.createDiv({ cls: 'ag-diff-foot' });
    const cancelBtn = foot.createEl('button', { cls: 'ag-msg-btn', text: t('voice_cancel'), attr: { type: 'button' } });
    cancelBtn.addEventListener('click', () => this.close());

    const saveBtn = foot.createEl('button', {
      cls: 'ag-msg-btn is-accent',
      text: t('bot_save_btn'),
      attr: { type: 'button' },
    });
    saveBtn.addEventListener('click', async () => {
      const cleanName = this.draft.name.trim();
      if (!cleanName) {
        new Notice(t('bot_name_required'));
        nameInput.focus();
        return;
      }
      this.draft.name = cleanName;
      this.draft.updatedAt = new Date().toISOString();

      const bots = [...(this.plugin.settings.bots || [])];
      const idx = bots.findIndex((b) => b.id === this.draft.id);
      if (idx >= 0) bots[idx] = this.draft;
      else bots.push(this.draft);

      this.plugin.settings.bots = bots;
      this.plugin.settings.activeBotId = this.draft.id;
      await this.plugin.saveSettings();
      new Notice(t('bot_saved_toast', { name: cleanName }));
      this.onSaved(this.draft);
      this.close();
    });
  }
}
