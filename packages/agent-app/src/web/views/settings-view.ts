import type {
  DiagnosticItem,
  EngineMode,
  LicenseCheckResult,
  RedactedDiagnosticsReport,
  SynapseSettings,
} from '@synapse/shared-protocol';
import type { AgentApiClient, CatalogProviderPreset } from '../api-client';
import { el, replaceContent } from '../dom';
import { getLocale, onLocaleChange, setLocale, t, type AppLocale } from '../i18n';
import { svgIcon, type IconName } from '../icons';
import { isNativeMacApp, nativeGetLaunchAtLogin, nativeSetLaunchAtLogin } from '../native-bridge';
import type { AppStore, ExtensionId } from '../state';
import { CURATED_PALETTES, type AppearanceMode } from '../themes';

export type SettingsSectionId = 'general' | 'appearance' | 'models' | 'extensions' | 'about';

interface ExtensionCatalogItem {
  id: ExtensionId;
  icon: IconName;
  titleKey:
    | 'ext.today'
    | 'ext.proposals'
    | 'ext.skills'
    | 'ext.gateways'
    | 'ext.memory'
    | 'ext.hub'
    | 'ext.workflows'
    | 'ext.motionLab';
  descZh: string;
  descEn: string;
}

const EXTENSION_CATALOG: ExtensionCatalogItem[] = [
  {
    id: 'today',
    icon: 'target',
    titleKey: 'ext.today',
    descZh: '每日待办概览、近期任务脉络与一键发起入口。',
    descEn: 'Daily focus overview, active threads, and quick launch cards.',
  },
  {
    id: 'proposals',
    icon: 'diff',
    titleKey: 'ext.proposals',
    descZh: '集中审阅 Agent 提出的代码与文档 Diff，支持写入前快照回滚。',
    descEn: 'Review agent file diffs in one queue with snapshot rollback.',
  },
  {
    id: 'skills',
    icon: 'spark',
    titleKey: 'ext.skills',
    descZh: '浏览、编辑、导入和开关本地斜杠技能与 Prompt 模板。',
    descEn: 'Browse, edit, import, and toggle local slash skills and templates.',
  },
  {
    id: 'gateways',
    icon: 'gateway',
    titleKey: 'ext.gateways',
    descZh: '管理专职助手并连接飞书、Slack、企业微信等 24x7 IM 通道。',
    descEn: 'Manage specialist bots and connect Feishu, Slack, and WeCom.',
  },
  {
    id: 'memory',
    icon: 'brain',
    titleKey: 'ext.memory',
    descZh: '维护项目长期记忆，并自动同步编译 CLAUDE.md / AGENTS.md 规则。',
    descEn: 'Maintain project memory and compile CLAUDE.md / AGENTS.md rules.',
  },
  {
    id: 'hub',
    icon: 'database',
    titleKey: 'ext.hub',
    descZh: '接入本地 MCP 服务及 Notion、飞书等外部知识库同步源。',
    descEn: 'Connect local MCP servers and Notion / Feishu knowledge sources.',
  },
  {
    id: 'workflows',
    icon: 'zap',
    titleKey: 'ext.workflows',
    descZh: '编排可复用的多 Agent 自动化工作流与定时调度任务。',
    descEn: 'Build reusable multi-agent automation templates and cron runs.',
  },
  {
    id: 'motion-lab',
    icon: 'activity',
    titleKey: 'ext.motionLab',
    descZh: '预览 46 个模型与工具品牌角色图标及多状态动效表现。',
    descEn: 'Preview 46 model/tool brand avatars and live state animations.',
  },
];

const APP_VERSION = '1.1.0';
const GITHUB_RELEASES_API = 'https://api.github.com/repos/IceByte0X/veloswarm/releases/latest';

export class SettingsView {
  readonly root: HTMLElement;
  private workspaceId = '';
  private activeSection: SettingsSectionId = 'general';
  private settings: Partial<SynapseSettings> = {};
  private providers: CatalogProviderPreset[] = [];
  private diagnostics: DiagnosticItem[] = [];
  private license: LicenseCheckResult | null = null;
  private discoveredModels: string[] = [];
  private launchAtLogin = false;
  private saving = false;
  private checkingUpdate = false;
  private updateStatusText = '';
  private exportingDiag = false;
  private exportedDiagJson = '';
  private exportedReport: RedactedDiagnosticsReport | null = null;

  constructor(
    private readonly api: AgentApiClient,
    private readonly store: AppStore,
    private readonly onOpenExtension?: (id: ExtensionId) => void,
    private readonly onOpenMobileRemote?: () => void
  ) {
    this.root = el('div', { className: 'view-scroll liquid-stage' });
    onLocaleChange(() => this.render());
    this.store.subscribe(() => {
      if (this.root.isConnected) {
        this.render();
      }
    });
    this.render();
  }

  openSection(section: SettingsSectionId): void {
    this.activeSection = section;
    this.render();
  }

  getActiveSection(): SettingsSectionId {
    return this.activeSection;
  }

  async setWorkspace(workspaceId: string): Promise<void> {
    this.workspaceId = workspaceId;
    await this.refresh();
  }

  async refresh(): Promise<void> {
    try {
      const cat = await this.api.getCatalog();
      this.providers = cat.providers || [];
    } catch {
      // non-fatal
    }
    if (isNativeMacApp()) {
      this.launchAtLogin = await nativeGetLaunchAtLogin();
    }
    if (!this.workspaceId) {
      this.render();
      return;
    }
    try {
      const [setRes, diagRes] = await Promise.all([
        this.api.getWorkspaceSettings(this.workspaceId),
        this.api.getDiagnostics(this.workspaceId),
      ]);
      this.settings = setRes.settings || {};
      this.store.setWorkspaceSettings(this.settings);
      this.diagnostics = diagRes.items || [];
      this.license = diagRes.license || null;
    } catch (err) {
      const isEn = getLocale() === 'en-US';
      this.store.pushToast(
        'warn',
        isEn ? 'Failed to load settings' : '读取设置失败',
        err instanceof Error ? err.message : String(err)
      );
    }
    this.render();
  }

  private async savePatch(patch: Partial<SynapseSettings>, toastLabel?: string): Promise<void> {
    if (!this.workspaceId) return;
    const isEn = getLocale() === 'en-US';
    this.saving = true;
    try {
      const res = await this.api.updateWorkspaceSettings(this.workspaceId, { settings: patch });
      this.settings = res.settings || { ...this.settings, ...patch };
      this.store.setWorkspaceSettings(this.settings);
      this.store.pushToast(
        'success',
        toastLabel || (isEn ? 'Settings saved' : '设置已保存'),
        isEn ? 'Synced with local daemon' : '已同步至本地 Daemon'
      );
    } catch (err) {
      this.store.pushToast(
        'error',
        isEn ? 'Save failed' : '保存失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.saving = false;
      this.render();
    }
  }

  private async probeModels(): Promise<void> {
    if (!this.workspaceId) return;
    const isEn = getLocale() === 'en-US';
    try {
      const res = await this.api.discoverModels(
        this.workspaceId,
        String(this.settings.apiBaseUrl || ''),
        String(this.settings.apiKey || '')
      );
      if (res.error) {
        this.store.pushToast('warn', isEn ? 'Model discovery failed' : '探测模型失败', res.error);
      } else {
        this.discoveredModels = res.models || [];
        this.store.pushToast(
          'success',
          isEn ? 'Models discovered' : '模型发现完成',
          isEn
            ? `Found ${this.discoveredModels.length} available models`
            : `获取到 ${this.discoveredModels.length} 个可用模型`
        );
        this.render();
      }
    } catch (err) {
      this.store.pushToast(
        'error',
        isEn ? 'Discovery error' : '探测异常',
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  private async checkForUpdates(): Promise<void> {
    if (this.checkingUpdate) return;
    const isEn = getLocale() === 'en-US';
    this.checkingUpdate = true;
    this.updateStatusText = isEn ? 'Checking GitHub Releases...' : '正在检查最新版本...';
    this.render();
    try {
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 5000);
      const resp = await fetch(GITHUB_RELEASES_API, {
        headers: { Accept: 'application/vnd.github+json' },
        signal: ctrl.signal,
      });
      window.clearTimeout(timer);
      if (!resp.ok) {
        this.updateStatusText = isEn
          ? `You are on VeloSwarm ${APP_VERSION} (release feed unavailable offline or private).`
          : `当前版本 VeloSwarm ${APP_VERSION}（暂无法连接发布通道或处于离线环境）。`;
      } else {
        const data = (await resp.json()) as { tag_name?: string; html_url?: string };
        const latest = (data.tag_name || '').replace(/^v/i, '');
        if (!latest || latest === APP_VERSION) {
          this.updateStatusText = isEn
            ? `VeloSwarm ${APP_VERSION} is up to date.`
            : `当前已是最新版本 VeloSwarm ${APP_VERSION}。`;
        } else {
          this.updateStatusText = isEn
            ? `New version available: v${latest} (current v${APP_VERSION}).`
            : `发现新版本 v${latest}（当前版本 v${APP_VERSION}）。`;
        }
      }
    } catch {
      this.updateStatusText = isEn
        ? `Offline or timeout — running VeloSwarm ${APP_VERSION}.`
        : `当前处于离线环境或请求超时，正在运行 VeloSwarm ${APP_VERSION}。`;
    } finally {
      this.checkingUpdate = false;
      this.render();
    }
  }

  private async handleExportDiagnostics(): Promise<void> {
    if (this.exportingDiag) return;
    const isEn = getLocale() === 'en-US';
    this.exportingDiag = true;
    this.render();
    try {
      const res = await this.api.exportDiagnostics();
      this.exportedReport = res.report;
      const pretty = JSON.stringify(res.report, null, 2);
      this.exportedDiagJson = pretty;

      const blob = new Blob([pretty], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'veloswarm-diagnostics-redacted.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);

      this.store.pushToast(
        'success',
        isEn ? 'Redacted diagnostics exported' : '已导出脱敏诊断包',
        'veloswarm-diagnostics-redacted.json'
      );
    } catch (err) {
      this.store.pushToast(
        'error',
        isEn ? 'Diagnostics export failed' : '导出诊断包失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.exportingDiag = false;
      this.render();
    }
  }

  private async copyExportedDiagnostics(): Promise<void> {
    if (!this.exportedDiagJson) return;
    const isEn = getLocale() === 'en-US';
    try {
      await navigator.clipboard.writeText(this.exportedDiagJson);
      this.store.pushToast(
        'success',
        isEn ? 'Copied diagnostics JSON' : '已复制脱敏诊断 JSON',
        isEn ? 'Safe to paste into a GitHub Issue' : '可直接粘贴到 GitHub Issue 中'
      );
    } catch (err) {
      this.store.pushToast(
        'error',
        isEn ? 'Copy failed' : '复制失败',
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  private renderGeneralSection(): HTMLElement {
    const locale = getLocale();
    const isEn = locale === 'en-US';

    const langSeg = el(
      'div',
      { className: 'seg-control' },
      ...(
        [
          ['zh-CN', '简体中文'],
          ['en-US', 'English'],
        ] as Array<[AppLocale, string]>
      ).map(([code, label]) =>
        el('button', {
          className: `seg-btn${locale === code ? ' is-active' : ''}`,
          text: label,
          attrs: { type: 'button' },
          on: { click: () => setLocale(code) },
        })
      )
    );

    const languageCard = el(
      'section',
      { className: 'glass-card' },
      el(
        'div',
        { className: 'card-head' },
        el(
          'div',
          { className: 'card-title' },
          svgIcon('globe', 16),
          el('span', { text: t('settings.lang.label') })
        ),
        langSeg
      ),
      el('p', { className: 'card-desc', text: t('settings.lang.desc') }),
      isNativeMacApp()
        ? el(
            'label',
            { className: 'check-row' },
            el('input', {
              attrs: { type: 'checkbox', checked: this.launchAtLogin },
              on: {
                change: async (ev) => {
                  const want = (ev.target as HTMLInputElement).checked;
                  this.launchAtLogin = await nativeSetLaunchAtLogin(want);
                  this.store.pushToast(
                    'success',
                    this.launchAtLogin
                      ? isEn
                        ? 'Launch at login enabled'
                        : '已开启 24x7 开机自启守护'
                      : isEn
                      ? 'Launch at login disabled'
                      : '已关闭开机自启守护',
                    'macOS LaunchAgent'
                  );
                  this.render();
                },
              },
            }),
            el('span', {
              text: isEn
                ? 'Start local daemon automatically at macOS login (for background IM bots & scheduled workflows)'
                : '开机自动启动 24x7 本地守护进程（macOS LaunchAgent，持续运行 IM 通道与定时工作流）',
            })
          )
        : null
    );

    const remoteCard = this.onOpenMobileRemote
      ? el(
          'section',
          { className: 'glass-card' },
          el(
            'div',
            { className: 'card-head' },
            el(
              'div',
              { className: 'card-title' },
              svgIcon('smartphone', 16),
              el('span', { text: isEn ? 'Mobile Remote Control (LAN PWA)' : '手机远程遥控（局域网扫码直连）' })
            ),
            el(
              'button',
              {
                className: 'btn btn-primary btn-sm',
                attrs: { type: 'button' },
                on: { click: () => this.onOpenMobileRemote?.() },
              },
              svgIcon('radio', 13),
              el('span', { text: isEn ? 'Open Pairing & QR' : '打开配对二维码' })
            )
          ),
          el('p', {
            className: 'card-desc',
            text: isEn
              ? 'Scan a local offline QR code from iPhone, iPad, or Android on Wi-Fi or Tailscale to monitor Fleet runs, dictate voice commands with draft recovery, and approve requests. Paused by default.'
              : '默认关闭，按需开启。手机或 iPad 在同一 Wi-Fi / Tailscale 下扫码直连，支持实时查看多 Agent 输出、语音下发指令（草稿自动防丢）与一键处理编队/密码箱审批，随时可一键暂停共享。',
          })
        )
      : null;

    if (!this.workspaceId) {
      return el(
        'div',
        { className: 'vs-settings-stack' },
        languageCard,
        remoteCard,
        el(
          'section',
          { className: 'glass-card' },
          el('p', {
            className: 'card-desc',
            text: isEn
              ? 'Select or bind a workspace to configure workspace-level privacy firewall, Whisper STT, and connector tokens.'
              : '绑定并选择一个工作区后，可配置该项目的隐私防火墙、语音转写与云端连接器凭证。',
          })
        )
      );
    }

    const privacyEnabled = el('input', {
      attrs: { type: 'checkbox', checked: this.settings.privacy?.enabled !== false },
    });
    const redactSecrets = el('input', {
      attrs: { type: 'checkbox', checked: this.settings.privacy?.redactSecrets !== false },
    });
    const blockedInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        value: (this.settings.privacy?.blockedFolders || ['Private', 'Secrets', 'Diary']).join(', '),
      },
    });
    const sttBaseInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        value: String(this.settings.sttBaseUrl || ''),
        placeholder: isEn
          ? 'Whisper API Base URL (blank falls back to local whisper-cli)'
          : 'Whisper API Base URL（留空自动回退本地 whisper-cli）',
      },
    });
    const sttKeyInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'password',
        value: String(this.settings.sttApiKey || ''),
        placeholder: 'Whisper API Key',
      },
    });
    const notionTokInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'password',
        value: String(this.settings.notionToken || ''),
        placeholder: 'ntn_... / secret_...',
      },
    });
    const feishuIdInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        value: String(this.settings.feishuAppId || ''),
        placeholder: 'cli_...',
      },
    });
    const feishuSecInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'password',
        value: String(this.settings.feishuAppSecret || ''),
        placeholder: 'Feishu App Secret',
      },
    });

    const securityCard = el(
      'section',
      { className: 'glass-card' },
      el(
        'div',
        { className: 'card-title' },
        svgIcon('shield', 16),
        el('span', {
          text: isEn ? 'Privacy Firewall, Voice STT & Connectors' : '隐私防火墙、语音转写与云端凭证',
        })
      ),
      el(
        'label',
        { className: 'check-row' },
        privacyEnabled,
        el('span', {
          text: isEn
            ? 'Enable privacy firewall (block sensitive folders and #private notes)'
            : '启用隐私防火墙（拦截敏感目录与 #private 笔记）',
        })
      ),
      el(
        'label',
        { className: 'check-row' },
        redactSecrets,
        el('span', {
          text: isEn
            ? 'Auto-redact API keys, tokens, and private key blocks'
            : '自动脱敏 API Key / Token / 私钥块',
        })
      ),
      el(
        'div',
        { className: 'form-grid' },
        el(
          'label',
          { className: 'field-group' },
          el('span', { text: isEn ? 'Blocked Folders (comma-separated)' : '屏蔽目录（逗号分隔）' }),
          blockedInput
        ),
        el('label', { className: 'field-group' }, el('span', { text: 'Whisper STT Endpoint' }), sttBaseInput),
        el('label', { className: 'field-group' }, el('span', { text: 'Whisper STT Key' }), sttKeyInput),
        el('label', { className: 'field-group' }, el('span', { text: 'Notion Token' }), notionTokInput),
        el(
          'label',
          { className: 'field-group' },
          el('span', { text: isEn ? 'Feishu App ID' : '飞书 App ID' }),
          feishuIdInput
        ),
        el(
          'label',
          { className: 'field-group' },
          el('span', { text: isEn ? 'Feishu App Secret' : '飞书 App Secret' }),
          feishuSecInput
        )
      ),
      el(
        'div',
        { className: 'card-actions' },
        el(
          'button',
          {
            className: 'btn btn-primary btn-sm',
            attrs: { type: 'button', disabled: this.saving },
            on: {
              click: () =>
                void this.savePatch({
                  privacy: {
                    enabled: privacyEnabled.checked,
                    redactSecrets: redactSecrets.checked,
                    blockedFolders: blockedInput.value
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean),
                  },
                  sttBaseUrl: sttBaseInput.value.trim(),
                  sttApiKey: sttKeyInput.value.trim(),
                  notionToken: notionTokInput.value.trim(),
                  feishuAppId: feishuIdInput.value.trim(),
                  feishuAppSecret: feishuSecInput.value.trim(),
                }),
            },
          },
          svgIcon('check', 13),
          el('span', { text: t('app.save') })
        )
      )
    );

    return el('div', { className: 'vs-settings-stack' }, languageCard, remoteCard, securityCard);
  }

  private renderAppearanceSection(): HTMLElement {
    const appState = this.store.getState();
    const isEn = getLocale() === 'en-US';

    const appearanceSeg = el(
      'div',
      { className: 'seg-control' },
      ...(['system', 'light', 'dark'] as AppearanceMode[]).map((mode) =>
        el('button', {
          className: `seg-btn${appState.theme === mode ? ' is-active' : ''}`,
          text:
            mode === 'system'
              ? isEn
                ? 'System'
                : '跟随系统'
              : mode === 'light'
              ? isEn
                ? 'Light'
                : '瓷白亮色'
              : isEn
              ? 'Dark'
              : '午夜暗色',
          attrs: { type: 'button' },
          on: { click: () => this.store.setTheme(mode) },
        })
      )
    );

    const paletteGrid = el(
      'div',
      { className: 'palette-grid' },
      ...CURATED_PALETTES.map((p) => {
        const active = appState.palette === p.id;
        return el(
          'button',
          {
            className: `palette-card${active ? ' is-active' : ''}`,
            attrs: { type: 'button' },
            on: { click: () => this.store.setPalette(p.id) },
          },
          el(
            'div',
            { className: 'palette-swatches' },
            ...p.swatches.map((hex) => el('span', { className: 'swatch-dot', style: { background: hex } }))
          ),
          el('strong', { text: isEn ? p.name : p.nameZh }),
          el('span', { className: 'muted-xs', text: p.subtitle })
        );
      })
    );

    return el(
      'div',
      { className: 'vs-settings-stack' },
      el(
        'section',
        { className: 'glass-card' },
        el(
          'div',
          { className: 'card-head' },
          el(
            'div',
            { className: 'card-title' },
            svgIcon('palette', 16),
            el('span', { text: isEn ? 'Theme & Color Palette' : '外观模式与精选配色方案' })
          ),
          appearanceSeg
        ),
        el('p', {
          className: 'card-desc',
          text: isEn
            ? 'Choose a curated dual-mode palette. Press Shift+Cmd+L anytime to cycle light and dark.'
            : '挑选偏爱的双模配色方案，随时可按 Shift+Cmd+L 切换亮暗模式。',
        }),
        paletteGrid
      )
    );
  }

  private renderModelsSection(): HTMLElement {
    const isEn = getLocale() === 'en-US';
    if (!this.workspaceId) {
      return el(
        'div',
        { className: 'vs-settings-stack' },
        el(
          'section',
          { className: 'glass-card' },
          el('p', {
            className: 'card-desc',
            text: isEn
              ? 'Bind or select a workspace first to configure default engine settings and run environment diagnostics.'
              : '绑定并选择一个工作区后，可配置默认执行引擎、API 预设并查看本机运行环境诊断。',
          })
        )
      );
    }

    const engineSelect = el(
      'select',
      { className: 'select-input' },
      ...(
        [
          ['agy', 'Antigravity CLI (ACP)'],
          ['claude', 'Claude Code CLI'],
          ['codex', 'Codex CLI'],
          ['api', isEn ? 'OpenAI-Compatible API' : 'OpenAI 兼容 API'],
          ['fbp', isEn ? 'Local FBP Runtime' : '本地 FBP 守护进程'],
        ] as Array<[EngineMode, string]>
      ).map(([val, label]) =>
        el('option', {
          text: label,
          attrs: { value: val, selected: (this.settings.engineMode || 'agy') === val },
        })
      )
    );

    const providerSelect = el(
      'select',
      { className: 'select-input' },
      ...(this.providers.length
        ? this.providers
        : [
            { id: 'deepseek', labelZh: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat', requiresKey: true },
            { id: 'ollama', labelZh: 'Ollama Local', baseUrl: 'http://localhost:11434/v1', defaultModel: 'qwen2.5:7b', requiresKey: false },
          ]
      ).map((p) =>
        el('option', {
          text: p.labelZh,
          attrs: { value: p.id, selected: (this.settings.apiProvider || 'ollama') === p.id },
        })
      )
    );

    const apiBaseInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        value: String(this.settings.apiBaseUrl || ''),
        placeholder: 'https://api.deepseek.com/v1',
      },
    });
    const apiKeyInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'password',
        value: String(this.settings.apiKey || ''),
        placeholder: 'sk-...',
      },
    });
    const apiModelInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        value: String(this.settings.apiModel || ''),
        placeholder: 'deepseek-chat / qwen2.5:7b',
      },
    });

    providerSelect.addEventListener('change', () => {
      const chosen = this.providers.find((p) => p.id === providerSelect.value);
      if (chosen) {
        apiBaseInput.value = chosen.baseUrl;
        apiModelInput.value = chosen.defaultModel;
        this.settings.apiProvider = chosen.id as SynapseSettings['apiProvider'];
        this.settings.apiBaseUrl = chosen.baseUrl;
        this.settings.apiModel = chosen.defaultModel;
      }
    });

    const engineCard = el(
      'section',
      { className: 'glass-card' },
      el(
        'div',
        { className: 'card-title' },
        svgIcon('sliders', 16),
        el('span', { text: isEn ? 'Default Engine & API Presets' : '默认执行引擎与 API 模型预设' })
      ),
      el(
        'div',
        { className: 'form-grid' },
        el('label', { className: 'field-group' }, el('span', { text: isEn ? 'Default Engine' : '默认执行引擎' }), engineSelect),
        el('label', { className: 'field-group' }, el('span', { text: isEn ? 'API Provider Preset' : 'API 服务商预设' }), providerSelect),
        el('label', { className: 'field-group' }, el('span', { text: 'API Base URL' }), apiBaseInput),
        el('label', { className: 'field-group' }, el('span', { text: isEn ? 'API Key (local only)' : 'API Key（仅存本机）' }), apiKeyInput),
        el('label', { className: 'field-group' }, el('span', { text: isEn ? 'Model ID' : '模型 ID' }), apiModelInput)
      ),
      this.discoveredModels.length
        ? el(
            'div',
            { className: 'chip-row' },
            ...this.discoveredModels.slice(0, 12).map((m) =>
              el('button', {
                className: 'glass-chip',
                text: m,
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    apiModelInput.value = m;
                  },
                },
              })
            )
          )
        : null,
      el(
        'div',
        { className: 'card-actions' },
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button' },
            on: { click: () => void this.probeModels() },
          },
          svgIcon('search', 13),
          el('span', { text: isEn ? 'Fetch /models' : '自动拉取 /models 列表' })
        ),
        el(
          'button',
          {
            className: 'btn btn-primary btn-sm',
            attrs: { type: 'button', disabled: this.saving },
            on: {
              click: () =>
                void this.savePatch({
                  engineMode: engineSelect.value as EngineMode,
                  apiProvider: providerSelect.value as SynapseSettings['apiProvider'],
                  apiBaseUrl: apiBaseInput.value.trim(),
                  apiKey: apiKeyInput.value.trim(),
                  apiModel: apiModelInput.value.trim(),
                }),
            },
          },
          svgIcon('check', 13),
          el('span', { text: t('app.save') })
        )
      )
    );

    const diagCard = el(
      'section',
      { className: 'glass-card' },
      el(
        'div',
        { className: 'card-head' },
        el(
          'div',
          { className: 'card-title' },
          svgIcon('zap', 16),
          el('span', { text: isEn ? 'Runtime Environment Diagnostics' : '本机运行环境诊断' })
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button' },
            on: { click: () => void this.refresh() },
          },
          svgIcon('refresh', 13),
          el('span', { text: t('ob.step1.rescan') })
        )
      ),
      el(
        'div',
        { className: 'diag-list' },
        ...this.diagnostics.map((item) =>
          el(
            'div',
            { className: 'diag-row' },
            el('span', { className: 'diag-label', text: item.label }),
            el('span', { className: `diag-val is-${item.status}`, text: item.detail })
          )
        )
      )
    );

    return el('div', { className: 'vs-settings-stack' }, engineCard, diagCard);
  }

  private renderExtensionsSection(): HTMLElement {
    const isEn = getLocale() === 'en-US';
    const enabled = this.store.getEnabledExtensions();

    const cards = EXTENSION_CATALOG.map((item) => {
      const isOn = enabled.includes(item.id);
      return el(
        'div',
        { className: `vs-ext-card${isOn ? ' is-enabled' : ''}` },
        el(
          'div',
          { className: 'vs-ext-card-top' },
          el(
            'div',
            { className: 'vs-ext-card-title-row' },
            el('span', { className: 'vs-ext-icon' }, svgIcon(item.icon, 15)),
            el('strong', { className: 'vs-ext-name', text: t(item.titleKey) })
          ),
          el(
            'button',
            {
              className: `vs-ext-toggle${isOn ? ' is-on' : ''}`,
              attrs: {
                type: 'button',
                role: 'switch',
                'aria-checked': String(isOn),
                'aria-label': t(item.titleKey),
              },
              on: {
                click: () => {
                  this.store.toggleExtension(item.id);
                  this.render();
                },
              },
            },
            el('span', { className: 'vs-ext-toggle-thumb' })
          )
        ),
        el('p', { className: 'vs-ext-desc', text: isEn ? item.descEn : item.descZh }),
        el(
          'div',
          { className: 'vs-ext-card-foot' },
          el('span', {
            className: `vs-ext-state-label${isOn ? ' is-on' : ''}`,
            text: isOn ? (isEn ? 'Enabled in sidebar' : '已在侧边栏显示') : isEn ? 'Hidden' : '已隐藏',
          }),
          isOn && this.onOpenExtension
            ? el(
                'button',
                {
                  className: 'btn btn-ghost btn-xs vs-ext-open-btn',
                  attrs: { type: 'button' },
                  on: { click: () => this.onOpenExtension?.(item.id) },
                },
                el('span', { text: isEn ? 'Open' : '打开' }),
                svgIcon('chevronRight', 12)
              )
            : null
        )
      );
    });

    return el(
      'div',
      { className: 'vs-settings-stack' },
      el(
        'section',
        { className: 'glass-card' },
        el(
          'div',
          { className: 'card-head' },
          el('div', { className: 'card-title' }, svgIcon('plug', 16), el('span', { text: t('ext.center') })),
          el('span', {
            className: 'pill pill-subtle',
            text: isEn ? `${enabled.length} / ${EXTENSION_CATALOG.length} active` : `已开启 ${enabled.length} / ${EXTENSION_CATALOG.length}`,
          })
        ),
        el('p', { className: 'card-desc', text: t('settings.ext.desc') }),
        el('div', { className: 'vs-ext-grid' }, ...cards)
      )
    );
  }

  private renderAboutSection(): HTMLElement {
    const isEn = getLocale() === 'en-US';
    const boot = this.store.getState().bootstrap;

    const versionCard = el(
      'section',
      { className: 'glass-card' },
      el(
        'div',
        { className: 'vs-about-hero' },
        el('img', { className: 'vs-about-logo', attrs: { src: '/app-icon.png?v=4', alt: t('app.name') } }),
        el(
          'div',
          { className: 'vs-about-meta' },
          el('h3', { className: 'vs-about-name', text: `VeloSwarm 1.0` }),
          el('div', { className: 'muted-xs', text: t('app.tagline') }),
          el(
            'div',
            { className: 'vs-about-badges' },
            el('span', {
              className: 'pill pill-subtle',
              text: `${t('settings.about.version')}: v${APP_VERSION}`,
            }),
            boot?.daemonVersion
              ? el('span', { className: 'pill pill-subtle', text: `Daemon v${boot.daemonVersion}` })
              : null
          )
        ),
        el(
          'button',
          {
            className: 'btn btn-secondary btn-sm',
            attrs: { type: 'button', disabled: this.checkingUpdate },
            on: { click: () => void this.checkForUpdates() },
          },
          svgIcon('refresh', 13),
          el('span', { text: t('settings.about.checkUpdate') })
        )
      ),
      this.updateStatusText
        ? el('div', { className: 'vs-about-status-note', text: this.updateStatusText })
        : null,
      el('div', { className: 'vs-about-community-note', text: t('settings.about.communityNote') })
    );

    const diagnosticsCard = el(
      'section',
      { className: 'glass-card' },
      el(
        'div',
        { className: 'card-head' },
        el(
          'div',
          { className: 'card-title' },
          svgIcon('download', 16),
          el('span', { text: t('settings.about.exportDiag') })
        ),
        el(
          'div',
          { className: 'inline-row' },
          this.exportedDiagJson
            ? el(
                'button',
                {
                  className: 'btn btn-ghost btn-sm',
                  attrs: { type: 'button' },
                  on: { click: () => void this.copyExportedDiagnostics() },
                },
                svgIcon('copy', 13),
                el('span', { text: isEn ? 'Copy JSON' : '复制 JSON' })
              )
            : null,
          el(
            'button',
            {
              className: 'btn btn-primary btn-sm',
              attrs: { type: 'button', disabled: this.exportingDiag },
              on: { click: () => void this.handleExportDiagnostics() },
            },
            svgIcon('download', 13),
            el('span', {
              text: this.exportingDiag
                ? isEn
                  ? 'Exporting...'
                  : '正在生成...'
                : t('settings.about.exportDiag'),
            })
          )
        )
      ),
      el('p', { className: 'card-desc', text: t('settings.about.exportDiagDesc') }),
      this.exportedReport
        ? el(
            'div',
            { className: 'vs-diag-preview-box' },
            el('div', {
              className: 'muted-xs',
              text: this.exportedReport.redactionNotice,
            }),
            el('pre', { className: 'vs-diag-json', text: this.exportedDiagJson })
          )
        : null
    );

    const licenseDetails = el(
      'details',
      { className: 'glass-card vs-license-details' },
      el('summary', { className: 'vs-license-summary', text: t('settings.about.enterprise') }),
      el(
        'div',
        { className: 'vs-license-body' },
        el('p', {
          className: 'card-desc',
          text: isEn
            ? 'Individual local use is completely free with no activation code required. Enterprise license keys unlock optional team audit policies and shared gateway controls.'
            : '个人单机版完整免费且无需激活码。团队与企业授权仅用于可选的组织审计策略与共享网关管理。',
        }),
        el('div', {
          className: 'vs-license-status',
          text: this.license
            ? `Status: ${this.license.status}${this.license.holder ? ` · ${this.license.holder}` : ''}${
                this.license.tier ? ` (${this.license.tier})` : ''
              }`
            : isEn
            ? 'Status: Community Edition (Local Unlimited)'
            : '当前状态：个人社区版（本机完整能力已开放）',
        })
      )
    );

    return el('div', { className: 'vs-settings-stack' }, versionCard, diagnosticsCard, licenseDetails);
  }

  private render(): void {
    const tabs: Array<{ id: SettingsSectionId; label: string; icon: IconName }> = [
      { id: 'general', label: t('settings.tab.general'), icon: 'sliders' },
      { id: 'appearance', label: t('settings.tab.appearance'), icon: 'palette' },
      { id: 'models', label: t('settings.tab.models'), icon: 'zap' },
      { id: 'extensions', label: t('settings.tab.extensions'), icon: 'plug' },
      { id: 'about', label: t('settings.tab.about'), icon: 'helpCircle' },
    ];

    const header = el(
      'div',
      { className: 'vs-settings-header' },
      el('h2', { className: 'vs-settings-title', text: t('settings.title') }),
      el(
        'div',
        { className: 'vs-settings-tabs', attrs: { role: 'tablist' } },
        ...tabs.map((tab) =>
          el(
            'button',
            {
              className: `vs-settings-tab${this.activeSection === tab.id ? ' is-active' : ''}`,
              attrs: {
                type: 'button',
                role: 'tab',
                'aria-selected': String(this.activeSection === tab.id),
              },
              on: {
                click: () => {
                  this.activeSection = tab.id;
                  this.render();
                },
              },
            },
            svgIcon(tab.icon, 14),
            el('span', { text: tab.label })
          )
        )
      )
    );

    let sectionEl: HTMLElement;
    switch (this.activeSection) {
      case 'appearance':
        sectionEl = this.renderAppearanceSection();
        break;
      case 'models':
        sectionEl = this.renderModelsSection();
        break;
      case 'extensions':
        sectionEl = this.renderExtensionsSection();
        break;
      case 'about':
        sectionEl = this.renderAboutSection();
        break;
      default:
        sectionEl = this.renderGeneralSection();
        break;
    }

    replaceContent(this.root, el('div', { className: 'vs-settings-shell' }, header, sectionEl));
  }
}
