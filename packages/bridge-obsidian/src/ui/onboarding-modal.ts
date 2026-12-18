import { Modal, Notice, setIcon, type App } from 'obsidian';
import {
  API_PROVIDER_PRESETS,
  detectLocalEnvironment,
  resolveActiveApiProvider,
  switchApiProviderInSettings,
  type DetectedEnvironment,
} from '@synapse/agent-core';
import type { ApiProviderId, EngineMode, MemoryTargetsConfig } from '@synapse/shared-protocol';
import type SynapseBridgePlugin from '../main';

export class OnboardingModal extends Modal {
  private step: 1 | 2 | 3 = 1;
  private envInfo: DetectedEnvironment | null = null;
  private verifyLog = '';
  private verifyOk: boolean | null = null;

  constructor(app: App, private readonly plugin: SynapseBridgePlugin) {
    super(app);
  }

  onOpen(): void {
    this.envInfo = detectLocalEnvironment(this.plugin.settings);
    this.render();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('ag-ob-modal');

    const head = contentEl.createDiv({ cls: 'ag-ob-head' });
    const brand = head.createDiv({ cls: 'ag-brand' });
    const icon = brand.createSpan({ cls: 'ag-brand-icon' });
    setIcon(icon, 'synapse-logo');
    brand.createEl('h3', { cls: 'ag-diff-title', text: this.plugin.t('ob_title') });
    head.createEl('p', { cls: 'ag-section-desc', text: this.plugin.t('ob_subtitle') });

    const stepper = contentEl.createDiv({ cls: 'ag-ob-stepper' });
    ([1, 2, 3] as const).forEach((n) => {
      const cls =
        n < this.step
          ? 'ag-fbp-step is-done'
          : n === this.step
            ? 'ag-fbp-step is-active'
            : 'ag-fbp-step';
      stepper.createSpan({ cls, text: this.plugin.t(`ob_step${n}`) });
    });

    const body = contentEl.createDiv({ cls: 'ag-ob-body' });
    if (this.step === 1) this.renderStep1(body);
    else if (this.step === 2) this.renderStep2(body);
    else this.renderStep3(body);

    const footer = contentEl.createDiv({ cls: 'ag-diff-footer' });
    const skipBtn = footer.createEl('button', { text: this.plugin.t('ob_skip') });
    skipBtn.addEventListener('click', async () => {
      this.plugin.settings.onboardingCompleted = true;
      await this.plugin.saveSettings();
      this.close();
    });

    if (this.step > 1) {
      const prevBtn = footer.createEl('button', { text: this.plugin.t('ob_prev') });
      prevBtn.addEventListener('click', () => {
        this.step = (this.step - 1) as 1 | 2 | 3;
        this.render();
      });
    }

    if (this.step < 3) {
      const nextBtn = footer.createEl('button', { cls: 'mod-cta', text: this.plugin.t('ob_next') });
      nextBtn.addEventListener('click', () => {
        this.step = (this.step + 1) as 1 | 2 | 3;
        this.render();
      });
    } else {
      const finishBtn = footer.createEl('button', {
        cls: 'mod-cta',
        text: this.plugin.t('ob_finish'),
      });
      finishBtn.addEventListener('click', async () => {
        this.plugin.settings.onboardingCompleted = true;
        await this.plugin.saveSettings();
        this.plugin.refreshOpenViews();
        this.close();
        await this.plugin.activateChatView();
      });
    }
  }

  private renderStep1(body: HTMLElement): void {
    const info = this.envInfo || detectLocalEnvironment(this.plugin.settings);
    const isEn = this.plugin.getResolvedLang() === 'en';
    const grid = body.createDiv({ cls: 'ag-diag-box' });

    const rows: Array<{ label: string; ok: boolean; detail: string; mode?: EngineMode }> = [
      {
        label: 'Google Antigravity CLI (agy)',
        ok: Boolean(info.agyBin),
        detail: info.agyBin || (isEn ? 'Not detected' : '未检测到'),
        mode: 'agy',
      },
      {
        label: 'Claude Code CLI (claude)',
        ok: Boolean(info.claudeBin),
        detail: info.claudeBin || (isEn ? 'Not detected' : '未检测到'),
        mode: 'claude',
      },
      {
        label: 'OpenAI Codex CLI (codex)',
        ok: Boolean(info.codexBin),
        detail: info.codexBin || (isEn ? 'Not detected' : '未检测到'),
        mode: 'codex',
      },
      {
        label: 'Local Ollama',
        ok: Boolean(info.ollamaBin),
        detail: info.ollamaBin || (isEn ? 'Not detected' : '未检测到'),
        mode: 'api',
      },
      {
        label: isEn ? 'Network proxy' : '网络代理',
        ok: Boolean(info.proxyDetected),
        detail: info.proxyDetected || (isEn ? 'Direct connection' : '直连模式'),
      },
    ];

    for (const r of rows) {
      const row = grid.createDiv({ cls: 'ag-diag-row' });
      row.createSpan({ cls: 'ag-diag-label', text: r.label });
      row.createSpan({
        cls: `ag-diag-val ${r.ok ? 'is-ok' : 'is-warn'}`,
        text: r.detail,
      });
    }

    const rescanWrap = body.createDiv({ cls: 'ag-btn-row' });
    const rescanBtn = rescanWrap.createEl('button', { cls: 'ag-pill-btn' });
    setIcon(rescanBtn.createSpan(), 'refresh-cw');
    rescanBtn.createSpan({ text: this.plugin.t('ob_rescan') });
    rescanBtn.addEventListener('click', () => {
      this.envInfo = detectLocalEnvironment(this.plugin.settings);
      this.render();
    });

    const picker = body.createDiv({ cls: 'ag-ob-section' });
    picker.createDiv({ cls: 'ag-ob-label', text: this.plugin.t('ob_engine_picker') });

    const engineRow = picker.createDiv({ cls: 'ag-btn-row' });
    const engines: Array<{ id: EngineMode; available: boolean }> = [
      { id: 'agy', available: Boolean(info.agyBin) },
      { id: 'claude', available: Boolean(info.claudeBin) },
      { id: 'codex', available: Boolean(info.codexBin) },
      { id: 'fbp', available: true },
      { id: 'api', available: true },
    ];

    for (const e of engines) {
      const btn = engineRow.createEl('button', {
        cls: `ag-pill-btn${this.plugin.settings.engineMode === e.id ? ' is-primary' : ''}`,
        text: `${this.plugin.t(`engine_${e.id}`)}${e.available ? '' : this.plugin.t('ob_not_detected_tag')}`,
      });
      btn.addEventListener('click', async () => {
        this.plugin.settings.engineMode = e.id;
        await this.plugin.saveSettings();
        this.render();
      });
    }

    if (this.plugin.settings.engineMode === 'api') {
      const quickIds: ApiProviderId[] = [
        'deepseek',
        'dashscope',
        'zhipu',
        'moonshot',
        'volcengine',
        'siliconflow',
        'ollama',
      ];
      const activeProv = resolveActiveApiProvider(this.plugin.settings);
      const provSec = body.createDiv({ cls: 'ag-ob-section' });
      provSec.createDiv({ cls: 'ag-ob-label', text: this.plugin.t('ob_api_preset_label') });
      const provRow = provSec.createDiv({ cls: 'ag-btn-row' });
      for (const pid of quickIds) {
        const preset = API_PROVIDER_PRESETS.find((p) => p.id === pid);
        if (!preset) continue;
        const pBtn = provRow.createEl('button', {
          cls: `ag-pill-btn${activeProv.id === pid ? ' is-primary' : ''}`,
          text: isEn ? preset.shortEn : preset.shortZh,
        });
        pBtn.addEventListener('click', async () => {
          switchApiProviderInSettings(this.plugin.settings, pid);
          await this.plugin.saveSettings();
          this.render();
        });
      }
    }
  }

  private renderStep2(body: HTMLElement): void {
    const targetsSec = body.createDiv({ cls: 'ag-ob-section' });
    targetsSec.createDiv({
      cls: 'ag-ob-label',
      text: this.plugin.t('ob_targets_label'),
    });

    const targetDefs: Array<{ key: keyof MemoryTargetsConfig; label: string }> = [
      { key: 'antigravity', label: 'Antigravity (.agents/rules/synapse-memory.md)' },
      { key: 'claude', label: 'Claude Code (CLAUDE.md)' },
      { key: 'cursor', label: 'Cursor (.cursor/rules/synapse-memory.mdc)' },
      { key: 'codex', label: 'Codex / Universal (AGENTS.md)' },
    ];

    const list = targetsSec.createDiv({ cls: 'ag-ob-checks' });
    for (const td of targetDefs) {
      const row = list.createEl('label', { cls: 'ag-ob-check-row' });
      const input = row.createEl('input', { type: 'checkbox' });
      input.checked = this.plugin.settings.memoryTargets[td.key];
      input.addEventListener('change', async () => {
        this.plugin.settings.memoryTargets[td.key] = input.checked;
        await this.plugin.saveSettings();
      });
      row.createSpan({ text: td.label });
    }

    const privacySec = body.createDiv({ cls: 'ag-ob-section' });
    privacySec.createDiv({
      cls: 'ag-ob-label',
      text: this.plugin.t('ob_privacy_label'),
    });
    const folderInput = privacySec.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      value: this.plugin.settings.privacy.blockedFolders.join(', '),
    });
    folderInput.addEventListener('change', async () => {
      this.plugin.settings.privacy.blockedFolders = folderInput.value
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      await this.plugin.saveSettings();
    });

    const actions = body.createDiv({ cls: 'ag-btn-row' });
    const skillBtn = actions.createEl('button', { cls: 'ag-pill-btn' });
    setIcon(skillBtn.createSpan(), 'sparkles');
    skillBtn.createSpan({ text: this.plugin.t('ob_deploy_skill') });
    skillBtn.addEventListener('click', async () => {
      await this.plugin.deployBridgeSkill();
    });

    const ignoreBtn = actions.createEl('button', { cls: 'ag-pill-btn' });
    setIcon(ignoreBtn.createSpan(), 'shield');
    ignoreBtn.createSpan({ text: this.plugin.t('ob_create_ignore') });
    ignoreBtn.addEventListener('click', () => {
      const fp = this.plugin.privacy.ensureIgnoreFile();
      new Notice(this.plugin.t('notice_ready', { path: fp }));
    });
  }

  private renderStep3(body: HTMLElement): void {
    const box = body.createDiv({ cls: 'ag-ob-section' });
    box.createEl('p', {
      cls: 'ag-section-desc',
      text: this.plugin.t('ob_step3_desc', {
        engine: this.plugin.t(`engine_${this.plugin.settings.engineMode}`),
      }),
    });

    const runBtn = box.createEl('button', { cls: 'ag-pill-btn is-primary' });
    setIcon(runBtn.createSpan(), 'play');
    runBtn.createSpan({ text: this.plugin.t('ob_run_check') });
    runBtn.addEventListener('click', async () => {
      runBtn.disabled = true;
      const report = await this.plugin.runDiagnostics();
      const okCount = report.filter((r) => r.status === 'ok').length;
      this.verifyOk = okCount > 0;
      this.verifyLog = report
        .map((r) => `[${r.status.toUpperCase()}] ${r.label}: ${r.detail}`)
        .join('\n');
      runBtn.disabled = false;
      this.render();
    });

    if (this.verifyLog) {
      const pre = box.createEl('pre', { cls: 'ag-ob-verify-log', text: this.verifyLog });
      if (this.verifyOk) pre.addClass('is-ok');
    }
  }
}
