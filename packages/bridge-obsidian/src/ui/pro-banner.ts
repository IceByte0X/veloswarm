import { Notice, setIcon } from 'obsidian';
import type SynapseBridgePlugin from '../main';

export interface ProBannerOptions {
  showEvenWhenUnlocked?: boolean;
}

/**
 * Render shared Synapse Pro status, 14-day trial activation, and Ed25519 key input banner.
 */
export function renderProStatusBanner(
  container: HTMLElement,
  plugin: SynapseBridgePlugin,
  onChanged: () => void,
  options: ProBannerOptions = {}
): void {
  const status = plugin.licenseManager.getStatus();
  if (status.isPro && !options.showEvenWhenUnlocked) return;

  const t = (k: string, vars?: Record<string, string | number>) => plugin.t(k, vars);
  const card = container.createDiv({ cls: 'ag-section-card ag-pro-banner' });
  const head = card.createDiv({ cls: 'ag-pro-banner-head' });

  const badgeText =
    status.status === 'active'
      ? t('pro_badge_active', { tier: status.tier || 'pro' })
      : status.status === 'trial'
      ? t('pro_badge_trial', { days: status.trialDaysRemaining ?? 14 })
      : t('pro_badge_free');

  const badgeCls =
    status.status === 'active'
      ? 'ag-pro-badge is-active'
      : status.status === 'trial'
      ? 'ag-pro-badge is-trial'
      : 'ag-pro-badge';

  const badge = head.createSpan({ cls: badgeCls });
  setIcon(badge.createSpan(), status.isPro ? 'shield-check' : 'sparkles');
  badge.createSpan({ text: badgeText });

  if (status.holder) {
    head.createSpan({ cls: 'ag-section-desc', text: status.holder });
  }

  if (!status.isPro) {
    card.createEl('p', { cls: 'ag-section-desc', text: t('pro_gate_hint') });

    const row = card.createDiv({ cls: 'ag-history-controls' });

    if (!plugin.settings.proTrialStartedAt) {
      const trialBtn = row.createEl('button', {
        cls: 'ag-pill-btn is-primary',
        text: t('pro_start_trial_btn'),
      });
      trialBtn.addEventListener('click', async () => {
        const started = plugin.licenseManager.startTrial();
        if (started.startedAtIso) {
          plugin.settings.proTrialStartedAt = started.startedAtIso;
          await plugin.saveSettings();
        }
        new Notice(
          started.status.valid
            ? t('pro_trial_started_toast')
            : started.status.reason || 'Trial period already used'
        );
        onChanged();
      });
    }

    const keyInput = row.createEl('input', {
      cls: 'ag-search-input',
      type: 'text',
      placeholder: t('pro_key_ph'),
    });
    keyInput.style.flex = '1';
    keyInput.value = plugin.settings.proLicenseKey || '';

    const activateBtn = row.createEl('button', {
      cls: 'ag-pill-btn',
      text: t('pro_activate_btn'),
    });
    activateBtn.addEventListener('click', async () => {
      const raw = keyInput.value.trim();
      const check = plugin.licenseManager.verifyKey(raw);
      if (check.valid) {
        plugin.settings.proLicenseKey = raw;
        await plugin.saveSettings();
        new Notice(t('pro_badge_active', { tier: check.tier || 'pro' }));
        onChanged();
      } else {
        new Notice(check.reason || 'Invalid license key');
      }
    });
  }
}
