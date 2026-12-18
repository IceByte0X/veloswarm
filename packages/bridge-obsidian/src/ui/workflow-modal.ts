import { Modal, Notice, setIcon, TFile, type App } from 'obsidian';
import { CUSTOM_TEMPLATE_STARTER, formatRelativeTime } from '@synapse/agent-core';
import type SynapseBridgePlugin from '../main';
import { renderProStatusBanner } from './pro-banner';

export class WorkflowModal extends Modal {
  private topicInput = '';
  private busyWorkflowId = '';

  constructor(app: App, private readonly plugin: SynapseBridgePlugin) {
    super(app);
  }

  onOpen(): void {
    void this.plugin.workflowScheduler.refreshCustomTemplates().then(() => {
      this.render();
    });
    this.render();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('ag-ob-modal', 'ag-wf-modal');

    const t = (k: string, vars?: Record<string, string | number>) => this.plugin.t(k, vars);
    const isZh = this.plugin.getResolvedLang() === 'zh';

    const head = contentEl.createDiv({ cls: 'ag-ob-head' });
    const brand = head.createDiv({ cls: 'ag-brand' });
    setIcon(brand.createSpan({ cls: 'ag-brand-icon' }), 'zap');
    brand.createEl('h3', { cls: 'ag-diff-title', text: t('wf_modal_title') });
    head.createEl('p', { cls: 'ag-section-desc', text: t('wf_modal_subtitle') });

    const body = contentEl.createDiv({ cls: 'ag-ob-body' });

    renderProStatusBanner(body, this.plugin, () => this.render(), {
      showEvenWhenUnlocked: true,
    });

    // Toolbar + topic input
    const toolCard = body.createDiv({ cls: 'ag-section-card' });
    const toolRow = toolCard.createDiv({ cls: 'ag-history-controls' });

    const topicField = toolRow.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      placeholder: t('wf_topic_ph'),
    });
    topicField.style.flex = '1';
    topicField.value = this.topicInput;
    topicField.addEventListener('input', () => {
      this.topicInput = topicField.value;
    });

    const newTplBtn = toolRow.createEl('button', { cls: 'ag-pill-btn' });
    setIcon(newTplBtn.createSpan(), 'file-plus');
    newTplBtn.createSpan({ text: t('wf_new_custom_btn') });
    newTplBtn.addEventListener('click', async () => {
      const wfRoot = (this.plugin.settings.workflowsFolder || 'Synapse/Workflows').replace(
        /^\/+|\/+$/g,
        ''
      );
      const tplDir = `${wfRoot}/_templates`;
      await this.plugin.ensureVaultFolder(tplDir);
      const tplPath = `${tplDir}/custom-topic-brief.md`;
      let file = this.app.vault.getAbstractFileByPath(tplPath);
      if (!(file instanceof TFile)) {
        file = await this.app.vault.create(tplPath, CUSTOM_TEMPLATE_STARTER);
      }
      if (file instanceof TFile) {
        const leaf = this.app.workspace.getLeaf(false);
        await leaf.openFile(file);
      }
      await this.plugin.workflowScheduler.refreshCustomTemplates();
      this.render();
    });

    const refreshBtn = toolRow.createEl('button', { cls: 'ag-pill-btn' });
    setIcon(refreshBtn.createSpan(), 'refresh-cw');
    refreshBtn.createSpan({ text: t('wf_refresh_btn') });
    refreshBtn.addEventListener('click', async () => {
      await this.plugin.workflowScheduler.refreshCustomTemplates();
      this.render();
    });

    // Workflow templates list
    const listCard = body.createDiv({ cls: 'ag-section-card' });
    const list = listCard.createDiv({ cls: 'ag-hub-list' });
    list.style.maxHeight = '380px';

    const templates = this.plugin.workflowScheduler.listTemplates();
    const isPro = this.plugin.licenseManager.hasFeature('workflows');
    const schedules = this.plugin.settings.workflowSchedules || {};

    for (const tpl of templates) {
      const wfCard = list.createDiv({ cls: 'ag-wf-card' });
      const wfHead = wfCard.createDiv({ cls: 'ag-wf-head' });

      const titleRow = wfHead.createDiv({ cls: 'ag-wf-title-row' });
      titleRow.createSpan({
        cls: 'ag-tm-label',
        text: isZh ? tpl.nameZh : tpl.name,
      });
      if (tpl.isCustom) {
        titleRow.createSpan({ cls: 'ag-pro-badge', text: t('wf_custom_badge') });
      }

      const controls = wfHead.createDiv({ cls: 'ag-wf-controls' });

      const currentCfg = schedules[tpl.id] || {
        enabled: false,
        intervalMinutes: tpl.defaultIntervalMinutes,
      };
      const currentVal = currentCfg.enabled ? String(currentCfg.intervalMinutes || 1440) : '0';

      const selWrap = controls.createDiv({ cls: 'ag-mode-wrap' });
      const sel = selWrap.createEl('select', { cls: 'ag-wf-select' });
      setIcon(selWrap.createSpan({ cls: 'ag-mode-caret' }), 'chevron-down');
      const opts = [
        { val: '0', label: t('wf_sched_manual') },
        { val: '360', label: t('wf_sched_6h') },
        { val: '1440', label: t('wf_sched_24h') },
        { val: '10080', label: t('wf_sched_7d') },
      ];
      for (const o of opts) {
        const optEl = sel.createEl('option', { value: o.val, text: o.label });
        if (o.val === currentVal) optEl.selected = true;
      }
      sel.addEventListener('change', async () => {
        const mins = Number(sel.value) || 0;
        if (!this.plugin.settings.workflowSchedules) {
          this.plugin.settings.workflowSchedules = {};
        }
        const prev = this.plugin.settings.workflowSchedules[tpl.id];
        this.plugin.settings.workflowSchedules[tpl.id] = {
          enabled: mins > 0,
          intervalMinutes: mins > 0 ? mins : tpl.defaultIntervalMinutes,
          lastRunAt: prev?.lastRunAt,
        };
        await this.plugin.saveSettings();
      });

      const isBusy = this.busyWorkflowId === tpl.id;
      const runBtn = controls.createEl('button', {
        cls: `ag-pill-btn${isPro ? ' is-primary' : ''}`,
        text: isBusy ? t('wf_running_btn') : t('wf_run_btn'),
      });
      runBtn.disabled = Boolean(this.busyWorkflowId) || !isPro;
      runBtn.addEventListener('click', async () => {
        this.busyWorkflowId = tpl.id;
        this.render();
        try {
          const rec = await this.plugin.workflowScheduler.runWorkflowNow(tpl.id, {
            topic: this.topicInput,
          });
          new Notice(t('wf_done_toast', { summary: rec.summary }));
        } catch (err) {
          new Notice((err as Error).message);
        } finally {
          this.busyWorkflowId = '';
          this.render();
        }
      });

      wfCard.createDiv({
        cls: 'ag-section-desc',
        text: isZh ? tpl.descriptionZh : tpl.description,
      });

      if (currentCfg.lastRunAt) {
        wfCard.createDiv({
          cls: 'ag-tm-time',
          text: `${isZh ? '上次运行' : 'Last run'}: ${formatRelativeTime(
            currentCfg.lastRunAt,
            this.plugin.getResolvedLang()
          )}`,
        });
      }
    }

    // Recent execution log with clickable result note
    const histCard = body.createDiv({ cls: 'ag-section-card' });
    histCard.createDiv({ cls: 'ag-section-title', text: t('wf_recent_title') });
    const history = this.plugin.workflowScheduler.getHistory();
    if (history.length === 0) {
      histCard.createDiv({ cls: 'ag-empty-hint', text: t('wf_recent_empty') });
    } else {
      const hList = histCard.createDiv({ cls: 'ag-hub-list' });
      hList.style.maxHeight = '140px';
      for (const rec of history) {
        const row = hList.createDiv({ cls: 'ag-hub-link-row' });
        row.createSpan({ text: `${rec.workflowId} · ${rec.outputPath || rec.summary}` });
        row.createSpan({
          cls: 'ag-tm-time',
          text: formatRelativeTime(rec.executedAt, this.plugin.getResolvedLang()),
        });
        if (rec.outputPath) {
          row.addEventListener('click', async () => {
            const af = this.app.vault.getAbstractFileByPath(rec.outputPath);
            if (af instanceof TFile) {
              await this.app.workspace.getLeaf(false).openFile(af);
              this.close();
            }
          });
        }
      }
    }
  }
}
