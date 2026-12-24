import type { DiscoveredAgentInfo, FleetCapabilitiesResponse } from '@synapse/shared-protocol';
import type { AgentApiClient } from './api-client';
import { el, replaceContent } from './dom';
import { getLocale, onLocaleChange, t } from './i18n';
import { svgIcon, type IconName } from './icons';
import {
  getPlatformFileManagerLabel,
  nativePickFolder,
  supportsLocalDesktopActions,
} from './native-bridge';
import type { AppStore } from './state';

const ONBOARDING_COMPLETED_KEY = 'veloswarm_onboarding_completed';
const LEGACY_ONBOARDING_KEY = 'synapse_onboarding_completed';

export function hasCompletedOnboarding(): boolean {
  try {
    return (
      localStorage.getItem(ONBOARDING_COMPLETED_KEY) === '1' ||
      localStorage.getItem(LEGACY_ONBOARDING_KEY) === '1'
    );
  } catch {
    return false;
  }
}

export function markOnboardingCompleted(): void {
  try {
    localStorage.setItem(ONBOARDING_COMPLETED_KEY, '1');
  } catch {
    // ignore storage errors
  }
}

export interface OnboardingWizardCallbacks {
  onReloadWorkspaces: () => Promise<void>;
  onLaunchArena: () => void;
  onOpenModelGateway: () => void;
  onOpenVault: () => void;
  onFinishToWorkspace?: () => void;
  onReconnectDaemon?: () => Promise<void>;
}

const INSTALL_HINTS: Array<{ id: string; label: string; command: string }> = [
  { id: 'claude', label: 'Claude Code CLI', command: 'npm install -g @anthropic-ai/claude-code' },
  { id: 'codex', label: 'OpenAI Codex CLI', command: 'npm install -g @openai/codex' },
  { id: 'ollama', label: 'Ollama (Local)', command: 'brew install ollama' },
];

export class OnboardingWizardModal {
  private overlayEl: HTMLElement | null = null;
  private step: 1 | 2 | 3 = 1;
  private discoveredAgents: DiscoveredAgentInfo[] = [];
  private capabilities: FleetCapabilitiesResponse | null = null;
  private daemonOnline = false;
  private scanning = false;
  private creatingDemo = false;
  private mountingLocal = false;
  private demoCreatedName = '';
  private demoCreatedPath = '';
  private unsubLocale: (() => void) | null = null;

  constructor(
    private readonly api: AgentApiClient,
    private readonly store: AppStore,
    private readonly callbacks: OnboardingWizardCallbacks
  ) {}

  open(): void {
    if (this.overlayEl) return;
    this.step = 1;
    this.overlayEl = el('div', {
      className: 'cmdk-overlay vs-ob-overlay',
      on: { click: () => this.close() },
    });
    document.body.appendChild(this.overlayEl);
    this.unsubLocale = onLocaleChange(() => this.render());
    this.render();
    void this.scanEnvironment(false);
  }

  close(): void {
    markOnboardingCompleted();
    if (this.unsubLocale) {
      this.unsubLocale();
      this.unsubLocale = null;
    }
    if (!this.overlayEl) return;
    this.overlayEl.remove();
    this.overlayEl = null;
  }

  private async copyHint(command: string, label: string): Promise<void> {
    const isEn = getLocale() === 'en-US';
    try {
      await navigator.clipboard.writeText(command);
      this.store.pushToast(
        'success',
        isEn ? `Copied install command (${label})` : `已复制安装命令 (${label})`,
        command,
        2600
      );
    } catch {
      this.store.pushToast('info', label, command, 4000);
    }
  }

  private async scanEnvironment(forceRefresh: boolean): Promise<void> {
    this.scanning = true;
    this.render();
    try {
      const wsId = this.store.getState().activeWorkspaceId || undefined;
      const [bootRes, agentsRes, capsRes] = await Promise.all([
        this.api.getBootstrap().catch(() => this.store.getState().bootstrap),
        this.api.listDiscoveredAgents(wsId, forceRefresh).catch(() => ({ agents: [] as DiscoveredAgentInfo[] })),
        this.api.getFleetCapabilities().catch(() => null),
      ]);
      if (bootRes) {
        this.store.setBootstrap(bootRes);
        this.daemonOnline = Boolean(bootRes.daemonConnected);
      } else {
        this.daemonOnline = Boolean(this.store.getState().bootstrap?.daemonConnected);
      }
      this.discoveredAgents = agentsRes.agents || [];
      this.capabilities = capsRes?.capabilities || null;
    } catch {
      this.daemonOnline = Boolean(this.store.getState().bootstrap?.daemonConnected);
    } finally {
      this.scanning = false;
      this.render();
    }
  }

  private async mountLocalPath(rawPath: string): Promise<void> {
    const trimmed = rawPath.trim();
    if (!trimmed || this.mountingLocal) return;
    const isEn = getLocale() === 'en-US';
    this.mountingLocal = true;
    this.render();
    try {
      const res = await this.api.registerWorkspace({
        basePath: trimmed,
        name: trimmed.split('/').filter(Boolean).pop() || 'Workspace',
      });
      await this.callbacks.onReloadWorkspaces();
      this.store.setActiveWorkspace(res.workspace.id);
      this.demoCreatedName = '';
      this.demoCreatedPath = '';
      this.store.pushToast(
        'success',
        isEn ? 'Project bound' : '项目已绑定',
        res.workspace.name
      );
    } catch (err) {
      this.store.pushToast(
        'error',
        isEn ? 'Failed to bind project' : '绑定项目失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.mountingLocal = false;
      this.render();
    }
  }

  private async handleCreateDemoWorkspace(): Promise<void> {
    if (this.creatingDemo) return;
    const isEn = getLocale() === 'en-US';
    this.creatingDemo = true;
    this.render();
    try {
      const res = await this.api.createDemoWorkspace();
      await this.callbacks.onReloadWorkspaces();
      this.store.setActiveWorkspace(res.workspace.id);
      this.demoCreatedName = res.workspace.name;
      this.demoCreatedPath = res.path || res.workspace.basePath;
      this.store.pushToast(
        'success',
        isEn ? 'Demo sandbox ready' : '示例沙箱项目已就绪',
        this.demoCreatedPath
      );
    } catch (err) {
      this.store.pushToast(
        'error',
        isEn ? 'Failed to create demo workspace' : '创建示例项目失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.creatingDemo = false;
      this.render();
    }
  }

  private renderStep1(): HTMLElement {
    const isEn = getLocale() === 'en-US';
    const runnableAgents = this.discoveredAgents.filter((a) => a.runnable);
    const missingHints = INSTALL_HINTS.filter(
      (h) => !runnableAgents.some((a) => a.id.toLowerCase().includes(h.id) || a.name.toLowerCase().includes(h.id))
    );

    const browserReady = Boolean(this.capabilities?.egoBrowser.ready || this.capabilities?.browser.ready);
    const browserDetail = this.capabilities?.egoBrowser.ready
      ? this.capabilities.egoBrowser.detail
      : this.capabilities?.browser.ready
      ? this.capabilities.browser.detail
      : isEn
      ? 'Playwright / Chromium browser not detected yet'
      : '暂未检测到本机 Playwright 或浏览器驱动';

    const desktopReady = Boolean(this.capabilities?.desktopDriver.ready);
    const desktopDetail =
      this.capabilities?.desktopDriver.detail ||
      (isEn ? 'Optional desktop automation driver' : '可选桌面操控运行时');

    const buildCheckRow = (opts: {
      ok: boolean;
      title: string;
      detail: string;
      actionEl?: HTMLElement | null;
      chipsEl?: HTMLElement | null;
    }) =>
      el(
        'div',
        { className: `vs-ob-check-row${opts.ok ? ' is-ok' : ' is-warn'}` },
        el(
          'div',
          { className: `vs-ob-check-icon${opts.ok ? ' is-ok' : ' is-warn'}` },
          svgIcon(opts.ok ? 'check' : 'alert', 13)
        ),
        el(
          'div',
          { className: 'vs-ob-check-main' },
          el(
            'div',
            { className: 'vs-ob-check-head' },
            el('strong', { className: 'vs-ob-check-title', text: opts.title }),
            el('span', {
              className: `vs-ob-status-pill${opts.ok ? ' is-ok' : ' is-warn'}`,
              text: opts.ok ? t('ob.step1.ready') : t('ob.step1.missing'),
            })
          ),
          el('div', { className: 'vs-ob-check-detail', text: opts.detail }),
          opts.chipsEl || null
        ),
        opts.actionEl || null
      );

    const cliChips =
      runnableAgents.length > 0
        ? el(
            'div',
            { className: 'vs-ob-agent-chips' },
            ...runnableAgents.slice(0, 8).map((a) =>
              el(
                'span',
                { className: 'vs-ob-agent-chip', title: a.binaryPath || a.healthNote || a.name },
                el('span', { className: 'vs-ob-agent-dot' }),
                el('span', { text: a.name }),
                a.version ? el('span', { className: 'muted-xs', text: a.version }) : null
              )
            )
          )
        : null;

    const hintRow =
      !this.scanning && missingHints.length > 0
        ? el(
            'div',
            { className: 'vs-ob-hint-box' },
            el('div', {
              className: 'vs-ob-hint-label',
              text: isEn ? 'One-click install command for additional CLIs:' : '缺少 CLI？一键复制安装命令：',
            }),
            el(
              'div',
              { className: 'vs-ob-hint-chips' },
              ...missingHints.map((h) =>
                el(
                  'button',
                  {
                    className: 'vs-ob-copy-btn',
                    attrs: { type: 'button' },
                    title: h.command,
                    on: { click: () => void this.copyHint(h.command, h.label) },
                  },
                  svgIcon('copy', 11),
                  el('span', { text: h.label })
                )
              )
            )
          )
        : null;

    const browserFixBtn =
      !browserReady && !this.scanning
        ? el(
            'button',
            {
              className: 'btn btn-ghost btn-xs',
              attrs: { type: 'button' },
              on: {
                click: () =>
                  void this.copyHint(
                    'npx playwright install chromium',
                    isEn ? 'Browser runtime' : '浏览器驱动'
                  ),
              },
            },
            svgIcon('copy', 11),
            el('span', { text: isEn ? 'Copy Fix' : '复制修复命令' })
          )
        : null;

    return el(
      'div',
      { className: 'vs-ob-step-body' },
      el(
        'div',
        { className: 'vs-ob-step-head' },
        el('p', { className: 'card-desc', text: t('ob.step1.desc') }),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-xs',
            attrs: { type: 'button', disabled: this.scanning },
            on: { click: () => void this.scanEnvironment(true) },
          },
          svgIcon('refresh', 12),
          el('span', { text: this.scanning ? t('ob.step1.scanning') : t('ob.step1.rescan') })
        )
      ),
      el(
        'div',
        { className: 'vs-ob-check-list' },
        buildCheckRow({
          ok: this.daemonOnline,
          title: isEn ? 'Local Daemon' : '本地守护进程 (Daemon)',
          detail: this.daemonOnline ? t('ob.step1.daemonOk') : t('ob.step1.daemonErr'),
          actionEl:
            !this.daemonOnline && this.callbacks.onReconnectDaemon
              ? el(
                  'button',
                  {
                    className: 'btn btn-secondary btn-xs',
                    attrs: { type: 'button' },
                    on: {
                      click: async () => {
                        await this.callbacks.onReconnectDaemon?.();
                        await this.scanEnvironment(false);
                      },
                    },
                  },
                  svgIcon('refresh', 11),
                  el('span', { text: t('app.retry') })
                )
              : null,
        }),
        buildCheckRow({
          ok: runnableAgents.length > 0,
          title: isEn ? 'Agent CLI Engines' : '本机 Agent CLI 引擎',
          detail: this.scanning
            ? t('ob.step1.scanning')
            : runnableAgents.length > 0
            ? t('ob.step1.agentsFound', { count: runnableAgents.length })
            : t('ob.step1.agentsNone'),
          chipsEl: cliChips,
        }),
        buildCheckRow({
          ok: browserReady,
          title: isEn ? 'Browser Runtime' : '浏览器自动化运行时',
          detail: this.scanning ? t('ob.step1.scanning') : browserDetail,
          actionEl: browserFixBtn,
        }),
        buildCheckRow({
          ok: desktopReady,
          title: isEn ? 'Desktop & Sandbox Runtime' : '桌面与沙箱运行时',
          detail: this.scanning ? t('ob.step1.scanning') : desktopDetail,
        })
      ),
      hintRow
    );
  }

  private renderStep2(): HTMLElement {
    const isEn = getLocale() === 'en-US';
    const activeWs = this.store.getActiveWorkspace();

    const pathInput = el('input', {
      className: 'text-input vs-ob-path-input',
      attrs: {
        type: 'text',
        placeholder: isEn ? '/path/to/your/repository' : '输入本地 Git 仓库或文件夹路径...',
      },
      on: {
        keydown: (ev: KeyboardEvent) => {
          if (ev.key === 'Enter' && !ev.isComposing) {
            ev.preventDefault();
            void this.mountLocalPath(pathInput.value);
          }
        },
      },
    });

    const openLocalCard = el(
      'div',
      { className: 'vs-ob-choice-card' },
      el('div', { className: 'vs-ob-choice-icon' }, svgIcon('folder', 18)),
      el('strong', { className: 'vs-ob-choice-title', text: t('ob.step2.openLocal') }),
      el('p', { className: 'vs-ob-choice-desc', text: t('ob.step2.openLocalDesc') }),
      el(
        'div',
        { className: 'vs-ob-choice-controls' },
        supportsLocalDesktopActions()
          ? el(
              'button',
              {
                className: 'btn btn-primary btn-sm',
                attrs: { type: 'button', disabled: this.mountingLocal },
                on: {
                  click: async () => {
                    const picked = await nativePickFolder();
                    if (picked) await this.mountLocalPath(picked);
                  },
                },
              },
              svgIcon('folder', 13),
              el('span', {
                text: isEn
                  ? 'Choose Folder...'
                  : `从${getPlatformFileManagerLabel('zh-CN')}选择目录...`,
              })
            )
          : null,
        el(
          'div',
          { className: 'vs-ob-inline-bind' },
          pathInput,
          el(
            'button',
            {
              className: 'btn btn-secondary btn-sm',
              attrs: { type: 'button', disabled: this.mountingLocal },
              on: { click: () => void this.mountLocalPath(pathInput.value) },
            },
            el('span', { text: isEn ? 'Bind' : '绑定' })
          )
        )
      )
    );

    const demoCard = el(
      'div',
      { className: `vs-ob-choice-card${this.demoCreatedName ? ' is-selected' : ''}` },
      el('div', { className: 'vs-ob-choice-icon is-accent' }, svgIcon('spark', 18)),
      el('strong', { className: 'vs-ob-choice-title', text: t('ob.step2.loadDemo') }),
      el('p', { className: 'vs-ob-choice-desc', text: t('ob.step2.loadDemoDesc') }),
      el(
        'div',
        { className: 'vs-ob-choice-controls' },
        el(
          'button',
          {
            className: 'btn btn-primary btn-sm',
            attrs: { type: 'button', disabled: this.creatingDemo },
            on: { click: () => void this.handleCreateDemoWorkspace() },
          },
          svgIcon(this.demoCreatedName ? 'check' : 'play', 13),
          el('span', {
            text: this.creatingDemo
              ? t('ob.step2.creatingDemo')
              : this.demoCreatedName
              ? isEn
                ? 'Demo Sandbox Ready'
                : '示例项目已就绪'
              : t('ob.step2.loadDemo'),
          })
        ),
        this.demoCreatedPath
          ? el(
              'div',
              { className: 'vs-ob-success-badge' },
              svgIcon('check', 12),
              el('span', { text: this.demoCreatedPath })
            )
          : null
      )
    );

    return el(
      'div',
      { className: 'vs-ob-step-body' },
      el('p', { className: 'card-desc', text: t('ob.step2.desc') }),
      el('div', { className: 'vs-ob-choice-grid' }, openLocalCard, demoCard),
      activeWs
        ? el(
            'div',
            { className: 'vs-ob-selected-banner' },
            svgIcon('check', 13),
            el('span', { text: t('ob.step2.selected', { name: activeWs.name }) }),
            el('span', { className: 'muted-xs', text: activeWs.basePath })
          )
        : null
    );
  }

  private renderStep3(): HTMLElement {
    const flows: Array<{
      id: string;
      icon: IconName;
      title: string;
      desc: string;
      action: () => void;
    }> = [
      {
        id: 'arena',
        icon: 'layers',
        title: t('ob.step3.arenaTitle'),
        desc: t('ob.step3.arenaDesc'),
        action: () => {
          this.close();
          this.callbacks.onLaunchArena();
        },
      },
      {
        id: 'router',
        icon: 'sliders',
        title: t('ob.step3.routerTitle'),
        desc: t('ob.step3.routerDesc'),
        action: () => {
          this.close();
          this.callbacks.onOpenModelGateway();
        },
      },
      {
        id: 'vault',
        icon: 'key',
        title: t('ob.step3.vaultTitle'),
        desc: t('ob.step3.vaultDesc'),
        action: () => {
          this.close();
          this.callbacks.onOpenVault();
        },
      },
    ];

    return el(
      'div',
      { className: 'vs-ob-step-body' },
      el('p', { className: 'card-desc', text: t('ob.step3.desc') }),
      el(
        'div',
        { className: 'vs-ob-flow-grid' },
        ...flows.map((flow) =>
          el(
            'button',
            {
              className: 'vs-ob-flow-card',
              attrs: { type: 'button' },
              on: { click: flow.action },
            },
            el('div', { className: 'vs-ob-flow-icon' }, svgIcon(flow.icon, 18)),
            el('strong', { className: 'vs-ob-flow-title', text: flow.title }),
            el('span', { className: 'vs-ob-flow-desc', text: flow.desc }),
            el(
              'span',
              { className: 'vs-ob-flow-go' },
              svgIcon('chevronRight', 13)
            )
          )
        )
      )
    );
  }

  private render(): void {
    if (!this.overlayEl) return;

    const steps: Array<{ num: 1 | 2 | 3; label: string }> = [
      { num: 1, label: t('ob.step1.title') },
      { num: 2, label: t('ob.step2.title') },
      { num: 3, label: t('ob.step3.title') },
    ];

    const stepper = el(
      'div',
      { className: 'vs-ob-stepper' },
      ...steps.map((s) =>
        el('button', {
          className: `vs-ob-step-pill${this.step === s.num ? ' is-active' : ''}${
            this.step > s.num ? ' is-done' : ''
          }`,
          attrs: { type: 'button' },
          text: s.label,
          on: {
            click: () => {
              this.step = s.num;
              this.render();
            },
          },
        })
      )
    );

    const bodyEl =
      this.step === 1
        ? this.renderStep1()
        : this.step === 2
        ? this.renderStep2()
        : this.renderStep3();

    const finishToWorkspace = () => {
      this.close();
      this.callbacks.onFinishToWorkspace?.();
    };

    const modal = el(
      'div',
      {
        className: 'cmdk-modal vs-ob-modal',
        on: { click: (ev) => ev.stopPropagation() },
      },
      el(
        'div',
        { className: 'vs-ob-header' },
        el('img', { className: 'vs-ob-logo', attrs: { src: '/app-icon.png?v=4', alt: t('app.name') } }),
        el(
          'div',
          { className: 'vs-ob-header-text' },
          el('h3', { className: 'vs-ob-title', text: t('ob.title') }),
          el('div', { className: 'vs-ob-subtitle', text: t('ob.subtitle') })
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-icon-xs',
            attrs: { type: 'button', title: t('app.close') },
            on: { click: () => this.close() },
          },
          svgIcon('close', 14)
        )
      ),
      stepper,
      bodyEl,
      el(
        'div',
        { className: 'vs-ob-footer' },
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm vs-ob-skip-btn',
            attrs: { type: 'button' },
            on: { click: finishToWorkspace },
          },
          el('span', { text: t('app.skip') })
        ),
        el(
          'div',
          { className: 'vs-ob-footer-nav' },
          this.step > 1
            ? el(
                'button',
                {
                  className: 'btn btn-ghost btn-sm',
                  attrs: { type: 'button' },
                  on: {
                    click: () => {
                      this.step = (this.step - 1) as 1 | 2 | 3;
                      this.render();
                    },
                  },
                },
                el('span', { text: t('app.prev') })
              )
            : null,
          this.step < 3
            ? el(
                'button',
                {
                  className: 'btn btn-primary btn-sm',
                  attrs: { type: 'button' },
                  on: {
                    click: () => {
                      this.step = (this.step + 1) as 1 | 2 | 3;
                      this.render();
                    },
                  },
                },
                el('span', { text: t('app.next') })
              )
            : el(
                'button',
                {
                  className: 'btn btn-primary btn-sm',
                  attrs: { type: 'button' },
                  on: { click: finishToWorkspace },
                },
                svgIcon('check', 13),
                el('span', { text: t('app.finish') })
              )
        )
      )
    );

    replaceContent(this.overlayEl, modal);
  }
}
