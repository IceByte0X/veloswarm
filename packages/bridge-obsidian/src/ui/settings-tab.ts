import * as os from 'os';
import * as path from 'path';
import { Notice, PluginSettingTab, Setting, type App } from 'obsidian';
import type {
  AgyEffortLevel,
  AgyPermissionMode,
  ApiProviderId,
  ClaudePermissionMode,
  CodexSandboxMode,
  DesktopNotifyMode,
  EngineMode,
  LanguageSetting,
  MemoryTargetsConfig,
  SttLanguage,
  SttMode,
} from '@synapse/shared-protocol';
import {
  API_PROVIDER_PRESETS,
  discoverObsidianVaults,
  fetchApiProviderModels,
  getVoiceBackendHint,
  inspectVaultPluginState,
  providerRequiresApiKey,
  resolveActiveApiProvider,
  saveCurrentApiProviderConfig,
  switchApiProviderInSettings,
} from '@synapse/agent-core';
import { emitTaskDoneNotification } from '../adapters/obsidian-notifier';
import type SynapseBridgePlugin from '../main';
import { OnboardingModal } from './onboarding-modal';
import { TimeMachineModal } from './timemachine-modal';

export class SynapseSettingTab extends PluginSettingTab {
  private fetchedApiModels: Record<string, string[]> = {};
  private apiTestStatusText = '';
  private apiTestStatusKind: 'ok' | 'warn' | 'err' | '' = '';

  constructor(app: App, private readonly plugin: SynapseBridgePlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const t = (k: string, vars?: Record<string, string | number>) => this.plugin.t(k, vars);

    containerEl.createEl('h2', { text: `Synapse Bridge v${this.plugin.manifest.version}` });

    /* Environment Diagnostics & Quick Actions */
    const diagSetting = new Setting(containerEl)
      .setName(t('diag_title'))
      .setDesc(t('diag_desc'));

    const diagBox = containerEl.createDiv({ cls: 'ag-diag-box' });
    diagBox.createDiv({ cls: 'ag-empty-hint', text: t('diag_hint') });

    diagSetting
      .addButton((btn) =>
        btn.setButtonText(t('diag_wizard_btn')).onClick(() => {
          new OnboardingModal(this.app, this.plugin).open();
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText(t('diag_run'))
          .setCta()
          .onClick(async () => {
            diagBox.empty();
            diagBox.createDiv({ cls: 'ag-empty-hint', text: t('diag_running') });
            const report = await this.plugin.runDiagnostics();
            diagBox.empty();
            report.forEach((item) => {
              const row = diagBox.createDiv({ cls: 'ag-diag-row' });
              row.createSpan({ cls: 'ag-diag-label', text: item.label });
              row.createSpan({ cls: `ag-diag-val is-${item.status}`, text: item.detail });
            });
          })
      );

    /* Multi-Vault Plugin Sync */
    let copyCfgMissing = true;
    new Setting(containerEl)
      .setName(t('set_multivault_heading'))
      .setDesc(t('set_multivault_desc'));

    const vaultsBox = containerEl.createDiv({ cls: 'ag-diag-box' });
    const detectedCount = discoverObsidianVaults().filter((v) => v.exists).length;
    vaultsBox.createDiv({
      cls: 'ag-empty-hint',
      text: detectedCount > 0 ? t('set_multivault_hint', { n: detectedCount }) : t('set_multivault_none'),
    });

    const renderVaultRows = () => {
      vaultsBox.empty();
      const vaults = discoverObsidianVaults().filter((v) => v.exists);
      if (vaults.length === 0) {
        vaultsBox.createDiv({ cls: 'ag-empty-hint', text: t('set_multivault_none') });
        return;
      }
      const curBase = this.plugin.getBasePath();
      const pid = this.plugin.manifest.id;
      vaults.forEach((v) => {
        const st = inspectVaultPluginState(v.path, pid);
        const row = vaultsBox.createDiv({ cls: 'ag-diag-row' });
        const isCurrent = curBase && v.path === curBase;
        row.createSpan({
          cls: 'ag-diag-label',
          text: `${v.name}${isCurrent ? ' (Current)' : ''}`,
        });
        const statusBase = st.installed
          ? `${st.enabled ? 'OK' : 'Installed (Disabled)'}${st.version ? ` v${st.version}` : ''}`
          : 'Missing';
        row.createSpan({
          cls: `ag-diag-val is-${st.installed && st.enabled ? 'ok' : st.installed ? 'warn' : 'err'}`,
          text: !isCurrent && v.isOpen ? `${statusBase} (${t('set_multivault_open_badge')})` : statusBase,
        });
      });
    };

    new Setting(containerEl)
      .setName(t('set_multivault_copy_cfg'))
      .addToggle((tg) =>
        tg.setValue(copyCfgMissing).onChange((v) => {
          copyCfgMissing = v;
        })
      )
      .addButton((btn) =>
        btn.setButtonText(t('ob_rescan')).onClick(() => renderVaultRows())
      )
      .addButton((btn) =>
        btn
          .setButtonText(t('set_multivault_btn'))
          .setCta()
          .onClick(() => {
            const res = this.plugin.syncPluginAcrossAllVaults(copyCfgMissing);
            const ok = res.filter((r) => r.installed).length;
            renderVaultRows();
            new Notice(t('set_multivault_done', { ok }));
          })
      );

    /* General */
    new Setting(containerEl)
      .setName(t('set_lang_name'))
      .addDropdown((dd) =>
        dd
          .addOption('auto', 'Auto')
          .addOption('zh', '简体中文')
          .addOption('en', 'English')
          .setValue(this.plugin.settings.language)
          .onChange(async (v) => {
            this.plugin.settings.language = v as LanguageSetting;
            await this.plugin.saveSettings();
            this.display();
            this.plugin.reopenOpenViews();
          })
      );

    new Setting(containerEl)
      .setName(t('set_engine_name'))
      .addDropdown((dd) => {
        const modes: EngineMode[] = ['agy', 'claude', 'codex', 'fbp', 'api'];
        modes.forEach((k) => dd.addOption(k, t(`engine_${k}`)));
        dd.setValue(this.plugin.settings.engineMode).onChange(async (val) => {
          this.plugin.settings.engineMode = val as EngineMode;
          await this.plugin.saveSettings();
          this.plugin.refreshOpenViews();
        });
      });

    /* Multi-Agent Long-Term Memory Compiler */
    containerEl.createEl('h3', { text: t('set_mem_heading') });

    new Setting(containerEl)
      .setName(t('set_mem_auto_name'))
      .setDesc(t('set_mem_auto_desc'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.autoCompileMemory).onChange(async (v) => {
          this.plugin.settings.autoCompileMemory = v;
          await this.plugin.saveSettings();
        })
      );

    const targetConfigs: Array<{
      key: keyof MemoryTargetsConfig;
      name: string;
      desc: string;
    }> = [
      { key: 'antigravity', name: t('set_mem_ag_name'), desc: t('set_mem_ag_desc') },
      { key: 'claude', name: t('set_mem_claude_name'), desc: t('set_mem_claude_desc') },
      { key: 'cursor', name: t('set_mem_cursor_name'), desc: t('set_mem_cursor_desc') },
      { key: 'codex', name: t('set_mem_codex_name'), desc: t('set_mem_codex_desc') },
    ];

    for (const tc of targetConfigs) {
      new Setting(containerEl)
        .setName(tc.name)
        .setDesc(tc.desc)
        .addToggle((tg) =>
          tg.setValue(this.plugin.settings.memoryTargets[tc.key]).onChange(async (v) => {
            this.plugin.settings.memoryTargets[tc.key] = v;
            await this.plugin.saveSettings();
            await this.plugin.compilePinnedMemoryRule(false);
            this.plugin.refreshOpenViews();
          })
        );
    }

    /* Privacy Firewall & Time Machine */
    containerEl.createEl('h3', { text: t('set_privacy_heading') });

    new Setting(containerEl)
      .setName(t('set_privacy_enable_name'))
      .setDesc(t('set_privacy_enable_desc'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.privacy.enabled).onChange(async (v) => {
          this.plugin.settings.privacy.enabled = v;
          await this.plugin.saveSettings();
          this.plugin.refreshOpenViews();
        })
      );

    new Setting(containerEl)
      .setName(t('set_privacy_folders_name'))
      .setDesc(t('set_privacy_folders_desc'))
      .addText((txt) =>
        txt
          .setPlaceholder('Private, Secrets, Diary')
          .setValue(this.plugin.settings.privacy.blockedFolders.join(', '))
          .onChange(async (v) => {
            this.plugin.settings.privacy.blockedFolders = v
              .split(/[,，]/)
              .map((s) => s.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('set_privacy_redact_name'))
      .setDesc(t('set_privacy_redact_desc'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.privacy.redactSecrets).onChange(async (v) => {
          this.plugin.settings.privacy.redactSecrets = v;
          await this.plugin.saveSettings();
        })
      )
      .addButton((btn) =>
        btn.setButtonText(t('set_privacy_create_ignore')).onClick(() => {
          const fp = this.plugin.privacy.ensureIgnoreFile();
          new Notice(t('notice_ready', { path: fp }));
        })
      );

    const snapCount = this.plugin.timeMachine.listSnapshots().length;
    new Setting(containerEl)
      .setName(t('set_tm_name'))
      .setDesc(t('set_tm_desc', { count: snapCount, max: this.plugin.settings.maxSnapshots }))
      .addButton((btn) =>
        btn.setButtonText(t('set_tm_open')).onClick(() => {
          new TimeMachineModal(this.app, this.plugin).open();
        })
      );

    /* Synapse Agent Daemon (Thin-Client) */
    const isEnLang = this.plugin.getResolvedLang() === 'en';
    const daemonInfo = this.plugin.daemonClient.getStatusInfo();
    const daemonConnected = daemonInfo.state === 'connected';
    const daemonStateLabel =
      daemonInfo.state === 'connected'
        ? isEnLang
          ? `Connected (${daemonInfo.baseUrl})`
          : `已连接（${daemonInfo.baseUrl}）`
        : daemonInfo.state === 'connecting' || daemonInfo.state === 'reconnecting'
        ? isEnLang
          ? `Connecting (${daemonInfo.baseUrl})...`
          : `正在连接（${daemonInfo.baseUrl}）...`
        : isEnLang
        ? `Offline local fallback (${daemonInfo.lastError || daemonInfo.baseUrl})`
        : `离线本地模式（${daemonInfo.lastError || daemonInfo.baseUrl}）`;

    containerEl.createEl('h3', {
      text: isEnLang ? 'Synapse Agent Daemon (Thin-Client)' : 'Synapse Agent Daemon 本地引擎服务',
    });

    const daemonStatusSetting = new Setting(containerEl)
      .setName(isEnLang ? 'Daemon connection status' : 'Daemon 连接状态')
      .setDesc(daemonStateLabel);
    daemonStatusSetting
      .addButton((btn) =>
        btn
          .setButtonText(
            daemonConnected
              ? isEnLang
                ? 'Disconnect'
                : '断开连接'
              : isEnLang
              ? 'Connect / Launch'
              : '连接 / 启动服务'
          )
          .setCta()
          .onClick(async () => {
            if (this.plugin.daemonClient.isConnected()) {
              this.plugin.daemonClient.disconnect();
            } else {
              const ok = await this.plugin.connectOrLaunchDaemon(true);
              new Notice(
                ok
                  ? isEnLang
                    ? 'Connected to Synapse Agent Daemon'
                    : '已连接到 Synapse Agent Daemon'
                  : isEnLang
                  ? 'Daemon unavailable; staying in local offline mode'
                  : 'Daemon 暂未就绪，继续使用本地离线引擎'
              );
            }
            this.plugin.refreshOpenViews();
            this.display();
          })
      );

    new Setting(containerEl)
      .setName(isEnLang ? 'Prefer Daemon thin-client transport' : '优先通过本地 Daemon 通信')
      .setDesc(
        isEnLang
          ? 'Route chat, Plan/Swarm/Goal orchestration, proposals, and editor context sync via local agent-daemon when online, with automatic offline fallback.'
          : '在线时将对话、Plan/Swarm/Goal 编排、提案与编辑器上下文路由至本地 agent-daemon；离线时自动无缝回退至本地内核。'
      )
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.preferDaemonTransport !== false).onChange(async (v) => {
          this.plugin.settings.preferDaemonTransport = v;
          await this.plugin.saveSettings();
          if (v) {
            void this.plugin.connectOrLaunchDaemon(false);
          } else {
            this.plugin.daemonClient.disconnect();
          }
          this.plugin.refreshOpenViews();
        })
      );

    new Setting(containerEl)
      .setName(isEnLang ? 'Auto-launch local Daemon' : '自动拉起本地 Daemon 服务')
      .setDesc(
        isEnLang
          ? 'Automatically start local agent-daemon in the background when Obsidian loads if it is not already running.'
          : '当本地 agent-daemon 未运行时，启动 Obsidian 时自动在后台拉起。'
      )
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.daemonAutoLaunch !== false).onChange(async (v) => {
          this.plugin.settings.daemonAutoLaunch = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(isEnLang ? 'Custom Daemon URL (optional)' : '自定义 Daemon 地址（可选）')
      .setDesc(
        isEnLang
          ? 'Leave empty to auto-discover from ~/.synapse-agent/daemon.json (default http://127.0.0.1:47831).'
          : '留空则自动读取 ~/.synapse-agent/daemon.json（默认 http://127.0.0.1:47831）。'
      )
      .addText((txt) => {
        txt.inputEl.style.width = '260px';
        txt
          .setPlaceholder('http://127.0.0.1:47831')
          .setValue(this.plugin.settings.daemonUrl || '')
          .onChange(async (v) => {
            this.plugin.settings.daemonUrl = v.trim();
            await this.plugin.saveSettings();
          });
      });

    /* Zero-Python Native FBP Daemon */
    containerEl.createEl('h3', { text: t('set_fbp_heading') });

    const daemonRunning = this.plugin.nativeDaemon.isRunning();
    new Setting(containerEl)
      .setName(t('set_fbp_daemon_name'))
      .setDesc(
        daemonRunning
          ? t('set_fbp_daemon_running', { backend: this.plugin.settings.daemonBackend })
          : t('set_fbp_daemon_stopped')
      )
      .addDropdown((dd) =>
        dd
          .addOption('agy', 'backend: agy')
          .addOption('claude', 'backend: claude')
          .addOption('codex', 'backend: codex')
          .addOption('api', 'backend: api')
          .setValue(this.plugin.settings.daemonBackend)
          .onChange(async (v) => {
            this.plugin.settings.daemonBackend = v as Exclude<EngineMode, 'fbp'>;
            await this.plugin.saveSettings();
          })
      )
      .addButton((btn) =>
        btn
          .setButtonText(daemonRunning ? t('set_fbp_stop') : t('set_fbp_start'))
          .setCta()
          .onClick(() => {
            if (this.plugin.nativeDaemon.isRunning()) this.plugin.stopNativeDaemon();
            else this.plugin.startNativeDaemon();
            this.display();
          })
      );

    new Setting(containerEl)
      .setName(t('set_fbp_autostart_name'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.daemonAutoStart).onChange(async (v) => {
          this.plugin.settings.daemonAutoStart = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('set_fbp_skill_name'))
      .setDesc(t('set_fbp_skill_desc'))
      .addButton((btn) =>
        btn.setButtonText(t('set_fbp_skill_btn')).onClick(() => void this.plugin.deployBridgeSkill())
      );

    /* CLI Engines Configuration */
    containerEl.createEl('h3', { text: t('set_cli_heading') });

    new Setting(containerEl)
      .setName(t('set_proxy_name'))
      .setDesc(t('set_proxy_desc'))
      .addText((txt) =>
        txt
          .setPlaceholder(t('set_proxy_ph'))
          .setValue(this.plugin.settings.proxyUrl || '')
          .onChange(async (v) => {
            this.plugin.settings.proxyUrl = v.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('set_agy_mode_name'))
      .addDropdown((dd) =>
        dd
          .addOption('plan', 'plan (read-only)')
          .addOption('accept-edits', 'accept-edits (recommended)')
          .addOption('auto', 'auto (full tool approval)')
          .setValue(this.plugin.settings.agyPermissionMode)
          .onChange(async (v) => {
            this.plugin.settings.agyPermissionMode = v as AgyPermissionMode;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('set_agy_model_name'))
      .setDesc(t('set_agy_model_desc'))
      .addText((txt) =>
        txt
          .setPlaceholder('gemini-4-hydrogen-xhigh')
          .setValue(this.plugin.settings.agyModel || '')
          .onChange(async (v) => {
            this.plugin.settings.agyModel = v.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('set_agy_effort_name'))
      .addDropdown((dd) =>
        dd
          .addOption('', t('set_agy_effort_default'))
          .addOption('low', 'low')
          .addOption('medium', 'medium')
          .addOption('high', 'high')
          .addOption('xhigh', 'xhigh')
          .addOption('max', 'max')
          .setValue(this.plugin.settings.agyEffort || '')
          .onChange(async (v) => {
            this.plugin.settings.agyEffort = v as AgyEffortLevel;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('set_agy_auth_name'))
      .setDesc(t('set_agy_auth_desc'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.agyUseNativeAuth !== false).onChange(async (v) => {
          this.plugin.settings.agyUseNativeAuth = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('set_claude_mode_name'))
      .addDropdown((dd) =>
        dd
          .addOption('plan', 'plan')
          .addOption('acceptEdits', 'acceptEdits')
          .addOption('bypassPermissions', 'bypassPermissions')
          .setValue(this.plugin.settings.claudePermissionMode)
          .onChange(async (v) => {
            this.plugin.settings.claudePermissionMode = v as ClaudePermissionMode;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('set_claude_model_name'))
      .addText((txt) =>
        txt
          .setPlaceholder(t('set_claude_model_ph'))
          .setValue(this.plugin.settings.claudeModel || '')
          .onChange(async (v) => {
            this.plugin.settings.claudeModel = v.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('set_codex_mode_name'))
      .addDropdown((dd) =>
        dd
          .addOption('read-only', 'read-only')
          .addOption('workspace-write', 'workspace-write')
          .setValue(this.plugin.settings.codexSandboxMode)
          .onChange(async (v) => {
            this.plugin.settings.codexSandboxMode = v as CodexSandboxMode;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('set_codex_model_name'))
      .addText((txt) =>
        txt
          .setPlaceholder('gpt-5-codex')
          .setValue(this.plugin.settings.codexModel || '')
          .onChange(async (v) => {
            this.plugin.settings.codexModel = v.trim();
            await this.plugin.saveSettings();
          })
      );

    /* OpenAI / Domestic & Local LLM */
    const isEn = this.plugin.getResolvedLang() === 'en';
    const activeProvider = resolveActiveApiProvider(this.plugin.settings);
    const activeProviderName = isEn ? activeProvider.labelEn : activeProvider.labelZh;
    const activeProviderShort = isEn ? activeProvider.shortEn : activeProvider.shortZh;
    const activeProviderNote = isEn ? activeProvider.noteEn : activeProvider.noteZh;

    containerEl.createEl('h3', { text: t('set_api_heading') });

    const apiNoteBox = containerEl.createDiv({ cls: 'ag-diag-box' });
    const apiNoteRow = apiNoteBox.createDiv({ cls: 'ag-diag-row' });
    apiNoteRow.createSpan({ cls: 'ag-diag-label', text: activeProviderName });
    apiNoteRow.createSpan({
      cls: `ag-diag-val is-${
        !providerRequiresApiKey(this.plugin.settings) || (this.plugin.settings.apiKey || '').trim()
          ? 'ok'
          : 'warn'
      }`,
      text: activeProviderNote,
    });

    new Setting(containerEl)
      .setName(t('set_api_provider_name'))
      .setDesc(t('set_api_provider_desc'))
      .addDropdown((dd) => {
        API_PROVIDER_PRESETS.forEach((p) => {
          dd.addOption(p.id, isEn ? p.labelEn : p.labelZh);
        });
        dd.setValue(activeProvider.id).onChange(async (v) => {
          switchApiProviderInSettings(this.plugin.settings, v as ApiProviderId);
          this.apiTestStatusText = '';
          this.apiTestStatusKind = '';
          await this.plugin.saveSettings();
          this.plugin.refreshOpenViews();
          this.display();
        });
      });

    new Setting(containerEl)
      .setName(t('set_api_url_name'))
      .addText((txt) => {
        txt.inputEl.style.width = '280px';
        txt
          .setPlaceholder(activeProvider.baseUrl)
          .setValue(this.plugin.settings.apiBaseUrl)
          .onChange(async (v) => {
            this.plugin.settings.apiBaseUrl = v.trim() || activeProvider.baseUrl;
            saveCurrentApiProviderConfig(this.plugin.settings);
            await this.plugin.saveSettings();
            this.plugin.refreshOpenViews();
          });
      });

    const apiKeySetting = new Setting(containerEl).setName(t('set_api_key_name'));
    if (!activeProvider.requiresKey) {
      apiKeySetting.setDesc(t('set_api_key_optional_desc'));
    }
    apiKeySetting.addText((txt) => {
      txt.inputEl.type = 'password';
      txt.inputEl.style.width = '280px';
      txt
        .setPlaceholder(activeProvider.keyPlaceholder)
        .setValue(this.plugin.settings.apiKey)
        .onChange(async (v) => {
          this.plugin.settings.apiKey = v.trim();
          saveCurrentApiProviderConfig(this.plugin.settings);
          await this.plugin.saveSettings();
        });
    });

    const liveModels = this.fetchedApiModels[activeProvider.id] || [];
    const candidateModels = Array.from(
      new Set([
        ...activeProvider.models,
        ...liveModels,
      ])
    );
    const currentModelVal = (this.plugin.settings.apiModel || activeProvider.defaultModel).trim();
    let modelInputEl: HTMLInputElement | null = null;

    new Setting(containerEl)
      .setName(t('set_api_model_preset_name'))
      .setDesc(t('set_api_model_preset_desc'))
      .addDropdown((dd) => {
        candidateModels.forEach((m) => dd.addOption(m, m));
        dd.addOption('__custom__', t('set_api_model_custom_opt'));
        dd.setValue(candidateModels.includes(currentModelVal) ? currentModelVal : '__custom__').onChange(
          async (v) => {
            if (v === '__custom__') return;
            this.plugin.settings.apiModel = v;
            saveCurrentApiProviderConfig(this.plugin.settings);
            if (modelInputEl) modelInputEl.value = v;
            await this.plugin.saveSettings();
            this.plugin.refreshOpenViews();
          }
        );
      });

    new Setting(containerEl)
      .setName(t('set_api_model_name'))
      .addText((txt) => {
        modelInputEl = txt.inputEl;
        txt.inputEl.style.width = '280px';
        txt
          .setPlaceholder(activeProvider.defaultModel)
          .setValue(this.plugin.settings.apiModel)
          .onChange(async (v) => {
            this.plugin.settings.apiModel = v.trim() || activeProvider.defaultModel;
            saveCurrentApiProviderConfig(this.plugin.settings);
            await this.plugin.saveSettings();
            this.plugin.refreshOpenViews();
          });
      });

    const apiTestSetting = new Setting(containerEl)
      .setName(t('set_api_test_name'))
      .setDesc(this.apiTestStatusText || activeProvider.baseUrl);
    apiTestSetting.addButton((btn) =>
      btn
        .setButtonText(t('set_api_test_btn'))
        .onClick(async () => {
          if (providerRequiresApiKey(this.plugin.settings) && !(this.plugin.settings.apiKey || '').trim()) {
            const msg = t('set_api_need_key', { provider: activeProviderShort });
            this.apiTestStatusText = msg;
            this.apiTestStatusKind = 'warn';
            new Notice(msg);
            this.display();
            return;
          }
          new Notice(t('set_api_testing', { provider: activeProviderShort }));
          const res = await fetchApiProviderModels(
            this.plugin.settings.apiBaseUrl,
            this.plugin.settings.apiKey
          );
          if (res.ok) {
            if (res.models.length > 0) {
              this.fetchedApiModels[activeProvider.id] = res.models;
              this.apiTestStatusText = t('set_api_test_ok', {
                ms: res.latencyMs,
                n: res.models.length,
              });
            } else {
              this.apiTestStatusText = t('set_api_test_ok_empty', { ms: res.latencyMs });
            }
            this.apiTestStatusKind = 'ok';
          } else {
            this.apiTestStatusText = t('set_api_test_fail', { err: res.error || 'Unknown error' });
            this.apiTestStatusKind = 'err';
          }
          new Notice(this.apiTestStatusText);
          this.display();
        })
    );
    if (this.apiTestStatusText && this.apiTestStatusKind) {
      const statusRow = apiNoteBox.createDiv({ cls: 'ag-diag-row' });
      statusRow.createSpan({ cls: 'ag-diag-label', text: t('set_api_test_name') });
      statusRow.createSpan({
        cls: `ag-diag-val is-${this.apiTestStatusKind}`,
        text: this.apiTestStatusText,
      });
    }

    /* Voice Input & Speech-to-Text */
    const voiceHeading = containerEl.createEl('h3', {
      cls: 'ag-voice-settings-anchor',
      text: t('set_voice_heading'),
    });
    const sttBadge = containerEl.createDiv({ cls: 'ag-diag-box' });
    const sttRow = sttBadge.createDiv({ cls: 'ag-diag-row' });
    sttRow.createSpan({ cls: 'ag-diag-label', text: voiceHeading.textContent || 'STT' });
    const sttStatusVal = sttRow.createSpan({ cls: 'ag-diag-val', text: '' });
    const refreshVoiceStatusBadge = () => {
      const hint = getVoiceBackendHint(this.plugin.settings, this.plugin.getResolvedLang());
      sttStatusVal.className = `ag-diag-val is-${hint.includes('就绪') || hint.includes('ready') ? 'ok' : 'warn'}`;
      sttStatusVal.textContent = hint;
    };
    refreshVoiceStatusBadge();

    new Setting(containerEl)
      .setName(t('set_voice_mode_name'))
      .setDesc(t('set_voice_mode_desc'))
      .addDropdown((dd) =>
        dd
          .addOption('auto', 'auto (API -> Local Whisper CLI)')
          .addOption('api', 'api (OpenAI / Groq / Whisper Server)')
          .addOption('local', 'local (whisper-cli / mlx_whisper / whisper)')
          .addOption('webspeech', 'webspeech (Browser SpeechRecognition)')
          .setValue(this.plugin.settings.sttMode || 'auto')
          .onChange(async (v) => {
            this.plugin.settings.sttMode = v as SttMode;
            await this.plugin.saveSettings();
            refreshVoiceStatusBadge();
            this.plugin.refreshOpenViews();
          })
      );

    new Setting(containerEl)
      .setName(t('set_voice_url_name'))
      .setDesc(t('set_voice_url_desc'))
      .addText((txt) =>
        txt
          .setPlaceholder('https://api.openai.com/v1 or http://127.0.0.1:8080/inference')
          .setValue(this.plugin.settings.sttBaseUrl || '')
          .onChange(async (v) => {
            this.plugin.settings.sttBaseUrl = v.trim();
            await this.plugin.saveSettings();
            refreshVoiceStatusBadge();
            this.plugin.refreshOpenViews();
          })
      );

    new Setting(containerEl)
      .setName(t('set_voice_key_name'))
      .addText((txt) => {
        txt.inputEl.type = 'password';
        txt
          .setPlaceholder('sk-... / gsk_...')
          .setValue(this.plugin.settings.sttApiKey || '')
          .onChange(async (v) => {
            this.plugin.settings.sttApiKey = v.trim();
            await this.plugin.saveSettings();
            refreshVoiceStatusBadge();
            this.plugin.refreshOpenViews();
          });
      });

    new Setting(containerEl)
      .setName(t('set_voice_model_name'))
      .addText((txt) =>
        txt
          .setPlaceholder('whisper-1')
          .setValue(this.plugin.settings.sttModel || 'whisper-1')
          .onChange(async (v) => {
            this.plugin.settings.sttModel = v.trim() || 'whisper-1';
            await this.plugin.saveSettings();
            refreshVoiceStatusBadge();
            this.plugin.refreshOpenViews();
          })
      );

    new Setting(containerEl)
      .setName(t('set_voice_lang_name'))
      .addDropdown((dd) =>
        dd
          .addOption('auto', 'auto')
          .addOption('zh', 'zh (Chinese)')
          .addOption('en', 'en (English)')
          .setValue(this.plugin.settings.sttLanguage || 'auto')
          .onChange(async (v) => {
            this.plugin.settings.sttLanguage = v as SttLanguage;
            await this.plugin.saveSettings();
            refreshVoiceStatusBadge();
            this.plugin.refreshOpenViews();
          })
      );

    new Setting(containerEl)
      .setName(t('set_voice_cmd_name'))
      .addText((txt) =>
        txt
          .setPlaceholder('/opt/homebrew/bin/whisper-cli')
          .setValue(this.plugin.settings.sttCommandPath || '')
          .onChange(async (v) => {
            this.plugin.settings.sttCommandPath = v.trim();
            await this.plugin.saveSettings();
            refreshVoiceStatusBadge();
            this.plugin.refreshOpenViews();
          })
      );

    new Setting(containerEl)
      .setName(t('set_voice_model_path_name'))
      .addText((txt) =>
        txt
          .setPlaceholder('~/models/ggml-base.bin')
          .setValue(this.plugin.settings.sttModelPath || '')
          .onChange(async (v) => {
            this.plugin.settings.sttModelPath = v.trim();
            await this.plugin.saveSettings();
            refreshVoiceStatusBadge();
            this.plugin.refreshOpenViews();
          })
      );

    new Setting(containerEl)
      .setName(t('set_voice_autostop_name'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.sttAutoStopOnSilence !== false).onChange(async (v) => {
          this.plugin.settings.sttAutoStopOnSilence = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('set_voice_autosend_name'))
      .addToggle((tg) =>
        tg.setValue(Boolean(this.plugin.settings.sttAutoSend)).onChange(async (v) => {
          this.plugin.settings.sttAutoSend = v;
          await this.plugin.saveSettings();
        })
      );

    /* Local Hybrid Search & Auto-RAG */
    containerEl.createEl('h3', { text: t('set_rag_heading') });

    new Setting(containerEl)
      .setName(t('set_rag_enable_name'))
      .setDesc(t('set_rag_enable_desc'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.autoRagEnabled).onChange(async (v) => {
          this.plugin.settings.autoRagEnabled = v;
          await this.plugin.saveSettings();
          this.plugin.refreshOpenViews();
        })
      );

    new Setting(containerEl)
      .setName(t('set_rag_topk_name'))
      .addDropdown((dd) =>
        dd
          .addOption('2', '2')
          .addOption('4', '4')
          .addOption('6', '6')
          .addOption('8', '8')
          .setValue(String(this.plugin.settings.autoRagTopK || 4))
          .onChange(async (v) => {
            this.plugin.settings.autoRagTopK = Number(v) || 4;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('set_embed_enable_name'))
      .setDesc(t('set_embed_enable_desc'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.embeddingEnabled).onChange(async (v) => {
          this.plugin.settings.embeddingEnabled = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('set_embed_model_name'))
      .addText((txt) =>
        txt
          .setPlaceholder('nomic-embed-text')
          .setValue(this.plugin.settings.embeddingModel)
          .onChange(async (v) => {
            this.plugin.settings.embeddingModel = v.trim() || 'nomic-embed-text';
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('set_embed_url_name'))
      .addText((txt) =>
        txt
          .setPlaceholder(this.plugin.settings.apiBaseUrl)
          .setValue(this.plugin.settings.embeddingBaseUrl)
          .onChange(async (v) => {
            this.plugin.settings.embeddingBaseUrl = v.trim();
            await this.plugin.saveSettings();
          })
      );

    /* MCP Server & Cross-Platform Connectors */
    containerEl.createEl('h3', { text: t('set_hub_heading') });

    new Setting(containerEl)
      .setName(t('set_hub_open_name'))
      .setDesc(t('set_hub_open_desc'))
      .addButton((btn) =>
        btn
          .setButtonText(t('set_hub_open_btn'))
          .setCta()
          .onClick(() => this.plugin.openConnectorModal('mcp'))
      );

    new Setting(containerEl)
      .setName(t('set_notion_token_name'))
      .addText((txt) => {
        txt.inputEl.type = 'password';
        txt
          .setPlaceholder('ntn_...')
          .setValue(this.plugin.settings.notionToken)
          .onChange(async (v) => {
            this.plugin.settings.notionToken = v.trim();
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName(t('set_notion_folder_name'))
      .addText((txt) =>
        txt.setValue(this.plugin.settings.notionTargetFolder).onChange(async (v) => {
          this.plugin.settings.notionTargetFolder = v.trim() || 'Synapse/Notion';
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('set_notion_api_base_name'))
      .addText((txt) =>
        txt.setValue(this.plugin.settings.notionApiBaseUrl).onChange(async (v) => {
          this.plugin.settings.notionApiBaseUrl = v.trim() || 'https://api.notion.com';
          await this.plugin.saveSettings();
        })
      );

    /* Phase 3: Feishu, Reading & Workflows */
    containerEl.createEl('h3', { text: t('set_feishu_heading') });

    new Setting(containerEl)
      .setName(t('set_feishu_id_name'))
      .addText((txt) =>
        txt.setValue(this.plugin.settings.feishuAppId).onChange(async (v) => {
          this.plugin.settings.feishuAppId = v.trim();
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('set_feishu_secret_name'))
      .addText((txt) => {
        txt.inputEl.type = 'password';
        txt.setValue(this.plugin.settings.feishuAppSecret).onChange(async (v) => {
          this.plugin.settings.feishuAppSecret = v.trim();
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t('set_feishu_base_name'))
      .addText((txt) => {
        txt.inputEl.style.width = '240px';
        txt.setValue(this.plugin.settings.feishuApiBaseUrl).onChange(async (v) => {
          this.plugin.settings.feishuApiBaseUrl = v.trim() || 'https://open.feishu.cn';
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(t('set_feishu_folder_name'))
      .addText((txt) =>
        txt.setValue(this.plugin.settings.feishuTargetFolder).onChange(async (v) => {
          this.plugin.settings.feishuTargetFolder = v.trim() || 'Synapse/Feishu';
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('set_reading_folder_name'))
      .addText((txt) =>
        txt.setValue(this.plugin.settings.readingTargetFolder).onChange(async (v) => {
          this.plugin.settings.readingTargetFolder = v.trim() || 'Synapse/Reading';
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('set_wf_folder_name'))
      .addText((txt) =>
        txt.setValue(this.plugin.settings.workflowsFolder).onChange(async (v) => {
          this.plugin.settings.workflowsFolder = v.trim() || 'Synapse/Workflows';
          await this.plugin.saveSettings();
        })
      );

    /* Phase 3: Synapse Pro License */
    containerEl.createEl('h3', { text: t('set_pro_heading') });

    const licStatus = this.plugin.licenseManager.getStatus();
    const statusLabel =
      licStatus.status === 'active'
        ? t('pro_badge_active', { tier: licStatus.tier || 'pro' })
        : licStatus.status === 'trial'
        ? t('pro_badge_trial', { days: licStatus.trialDaysRemaining ?? 14 })
        : t('pro_badge_free');

    const proStatusSetting = new Setting(containerEl)
      .setName(t('set_pro_status_name'))
      .setDesc(
        [statusLabel, licStatus.holder ? `Holder: ${licStatus.holder}` : '', licStatus.reason || '']
          .filter(Boolean)
          .join(' · ')
      );
    if (!licStatus.isPro && !this.plugin.settings.proTrialStartedAt) {
      proStatusSetting.addButton((btn) =>
        btn
          .setButtonText(t('pro_start_trial_btn'))
          .setCta()
          .onClick(async () => {
            this.plugin.settings.proTrialStartedAt = new Date().toISOString();
            await this.plugin.saveSettings();
            new Notice(t('pro_trial_started_toast'));
            this.display();
          })
      );
    }

    let pendingKey = this.plugin.settings.proLicenseKey;
    new Setting(containerEl)
      .setName(t('set_pro_key_name'))
      .addText((txt) => {
        txt.inputEl.style.width = '240px';
        txt
          .setPlaceholder('SYNAPSE-PRO-...')
          .setValue(this.plugin.settings.proLicenseKey)
          .onChange(async (v) => {
            pendingKey = v.trim();
            this.plugin.settings.proLicenseKey = pendingKey;
            await this.plugin.saveSettings();
          });
      })
      .addButton((btn) =>
        btn
          .setButtonText(t('pro_activate_btn'))
          .setCta()
          .onClick(async () => {
            const check = this.plugin.licenseManager.verifyKey(pendingKey);
            if (check.valid) {
              this.plugin.settings.proLicenseKey = pendingKey;
              await this.plugin.saveSettings();
              new Notice(t('pro_badge_active', { tier: check.tier || 'pro' }));
              this.display();
            } else if (this.plugin.settings.proActivationEndpoint) {
              const online = await this.plugin.licenseManager.activateOnline(pendingKey);
              new Notice(
                online.valid
                  ? t('pro_badge_active', { tier: online.tier || 'pro' })
                  : online.reason || 'Activation failed'
              );
              this.display();
            } else {
              new Notice(check.reason || 'Invalid license key');
            }
          })
      );

    new Setting(containerEl)
      .setName(t('set_pro_endpoint_name'))
      .addText((txt) => {
        txt.inputEl.style.width = '280px';
        txt
          .setPlaceholder('https://api.synapsebridge.dev/v1/activate')
          .setValue(this.plugin.settings.proActivationEndpoint)
          .onChange(async (v) => {
            this.plugin.settings.proActivationEndpoint = v.trim();
            await this.plugin.saveSettings();
          });
      });

    /* Archive & Radar */
    containerEl.createEl('h3', { text: t('set_behavior_heading') });

    new Setting(containerEl)
      .setName(t('set_attach_active_name'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.attachActiveNoteByDefault).onChange(async (v) => {
          this.plugin.settings.attachActiveNoteByDefault = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('set_graph_default_name'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.expandWikilinksByDefault).onChange(async (v) => {
          this.plugin.settings.expandWikilinksByDefault = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('set_iso_vault_name'))
      .setDesc(t('set_iso_vault_desc'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.isolateVaultWorkspace !== false).onChange(async (v) => {
          this.plugin.settings.isolateVaultWorkspace = v;
          await this.plugin.saveSettings();
          this.plugin.refreshOpenViews();
        })
      );

    new Setting(containerEl)
      .setName(t('set_inject_mem_name'))
      .setDesc(t('set_inject_mem_desc'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.injectPinnedMemoryInPrompt !== false).onChange(async (v) => {
          this.plugin.settings.injectPinnedMemoryInPrompt = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('set_persist_name'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.persistSession).onChange(async (v) => {
          this.plugin.settings.persistSession = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('set_show_thinking_name'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.showThinkingByDefault === true).onChange(async (v) => {
          this.plugin.settings.showThinkingByDefault = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('set_auto_collapse_thinking_name'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.autoCollapseThinking !== false).onChange(async (v) => {
          this.plugin.settings.autoCollapseThinking = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('set_notify_toast_name'))
      .setDesc(t('set_notify_toast_desc'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.notifyOnComplete !== false).onChange(async (v) => {
          this.plugin.settings.notifyOnComplete = v;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('set_notify_desktop_name'))
      .setDesc(t('set_notify_desktop_desc'))
      .addDropdown((dd) =>
        dd
          .addOption('background', t('set_notify_desktop_bg'))
          .addOption('always', t('set_notify_desktop_always'))
          .addOption('off', t('set_notify_desktop_off'))
          .setValue(this.plugin.settings.notifyDesktop || 'background')
          .onChange(async (v) => {
            this.plugin.settings.notifyDesktop = v as DesktopNotifyMode;
            await this.plugin.saveSettings();
            if (
              v !== 'off' &&
              typeof Notification !== 'undefined' &&
              Notification.permission === 'default' &&
              typeof Notification.requestPermission === 'function'
            ) {
              void Notification.requestPermission().catch(() => undefined);
            }
          })
      );

    new Setting(containerEl)
      .setName(t('set_notify_sound_name'))
      .setDesc(t('set_notify_sound_desc'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.notifySound !== false).onChange(async (v) => {
          this.plugin.settings.notifySound = v;
          await this.plugin.saveSettings();
        })
      )
      .addButton((btn) =>
        btn.setButtonText(t('set_notify_test_btn')).onClick(() => {
          emitTaskDoneNotification({
            app: this.app,
            settings: this.plugin.settings,
            t,
            title: t('set_notify_test_toast'),
            durationMs: 8000,
            preview: t('notify_os_done_title'),
            tag: `synapse-test-${Date.now()}`,
            onActivate: () => void this.plugin.activateChatView(),
          });
          this.plugin.flashStatusBarDone(false);
        })
      );

    new Setting(containerEl)
      .setName(t('set_radar_auto_name'))
      .addToggle((tg) =>
        tg.setValue(this.plugin.settings.autoRadarSync).onChange(async (v) => {
          this.plugin.settings.autoRadarSync = v;
          await this.plugin.saveSettings();
          this.plugin.configureAutoRadar();
        })
      );

    containerEl.createEl('h3', { text: t('set_bots_heading') });

    new Setting(containerEl)
      .setName(t('set_bots_mgr_name'))
      .setDesc(t('set_bots_mgr_desc'))
      .addButton((btn) =>
        btn.setButtonText(t('set_bots_mgr_btn')).onClick(() => {
          this.plugin.openBotManagerModal();
        })
      );

    new Setting(containerEl)
      .setName(t('set_gw_launcher_name'))
      .setDesc(t('set_gw_launcher_desc'))
      .addButton((btn) =>
        btn.setButtonText(t('set_gw_launcher_btn')).onClick(() => {
          this.plugin.openConnectorModal('bots');
        })
      );

    new Setting(containerEl)
      .setName(t('set_datadir_name'))
      .setDesc(t('set_datadir_desc', { dir: path.join(os.homedir(), '.gemini', 'antigravity') }))
      .addText((txt) =>
        txt
          .setPlaceholder(path.join(os.homedir(), '.gemini', 'antigravity'))
          .setValue(this.plugin.settings.antigravityDataDir)
          .onChange(async (v) => {
            this.plugin.settings.antigravityDataDir = v.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(t('set_archive_name'))
      .addText((txt) =>
        txt.setValue(this.plugin.settings.archiveFolder).onChange(async (v) => {
          this.plugin.settings.archiveFolder = v.trim() || 'Synapse';
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(t('set_starters_name'))
      .setDesc(t('set_starters_desc'))
      .addTextArea((txt) => {
        txt.inputEl.rows = 4;
        txt.inputEl.style.width = '100%';
        txt.setValue(this.plugin.settings.starterPrompts).onChange(async (v) => {
          this.plugin.settings.starterPrompts = v;
          await this.plugin.saveSettings();
        });
      });
  }
}
