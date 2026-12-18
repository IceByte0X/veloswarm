import type {
  CliSyncPreviewResponse,
  CliSyncTargetId,
  CliSyncTargetStatus,
  GatewayChannelConfig,
  GatewayChannelPublic,
  GatewayChannelStats,
  GatewayHealthResponse,
  GatewayPoolConfig,
  GatewayPoolPublic,
  GatewayProbeResponse,
  GatewayRoutingStrategy,
  GatewayStatsResponse,
  ModelGatewayProtocol,
} from '@synapse/shared-protocol';
import type { AgentApiClient } from '../api-client';
import { copyToClipboard, el, formatRelativeTime, replaceContent } from '../dom';
import { t } from '../i18n';
import { svgIcon } from '../icons';
import type { AppStore } from '../state';

interface ChannelFormState {
  mode: 'create' | 'edit';
  poolId: string;
  channelId: string;
  name: string;
  protocol: ModelGatewayProtocol;
  baseUrl: string;
  apiKey: string;
  hasApiKey: boolean;
  apiKeyPreview: string;
  priority: number;
  weight: number;
  defaultModel: string;
  modelMapText: string;
  enabled: boolean;
}

function parseModelMapText(text: string): Record<string, string> | undefined {
  const map: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (k && v) map[k] = v;
  }
  return Object.keys(map).length > 0 ? map : undefined;
}

function formatModelMapText(map?: Record<string, string>): string {
  if (!map) return '';
  return Object.entries(map)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

const CLI_TARGET_INFO: Record<
  CliSyncTargetId,
  { label: string; defaultPath: string; managedKeys: string[]; description: string }
> = {
  claude: {
    label: 'Claude Code',
    defaultPath: '~/.claude/settings.json',
    managedKeys: ['env.ANTHROPIC_BASE_URL', 'env.ANTHROPIC_AUTH_TOKEN'],
    description:
      '字节级 JSONC 无损拼接：原样保留所有注释与缩进，仅写入 env.ANTHROPIC_BASE_URL 与 ANTHROPIC_AUTH_TOKEN。',
  },
  codex: {
    label: 'Codex CLI',
    defaultPath: '~/.codex/config.toml',
    managedKeys: ['model_provider', '[model_providers.veloswarm]'],
    description:
      '精确更新 TOML 配置段：切换 wire_api = "responses" 并标记 # veloswarm-managed，保留其余注释与字段。',
  },
  opencode: {
    label: 'OpenCode',
    defaultPath: '~/.config/opencode/opencode.json',
    managedKeys: ['provider.veloswarm', 'model'],
    description:
      '字节级 JSONC 无损拼接：仅注册 provider.veloswarm 本地模型路由端点，不触碰其他 Provider 与注释。',
  },
  gemini: {
    label: 'Gemini CLI',
    defaultPath: '~/.gemini/settings.json',
    managedKeys: ['env.GOOGLE_GEMINI_BASE_URL', 'env.GEMINI_API_KEY'],
    description:
      '字节级 JSONC 无损拼接：保留注释与其余配置，仅写入 env.GOOGLE_GEMINI_BASE_URL 与 GEMINI_API_KEY。',
  },
  workbuddy: {
    label: 'WorkBuddy / CodeBuddy',
    defaultPath: '~/.codebuddy/settings.json',
    managedKeys: ['env.OPENAI_BASE_URL', 'env.OPENAI_API_KEY', 'model'],
    description:
      '字节级 JSONC 无损拼接：配置自定义 OpenAI 兼容本地模型路由 URL 与模型，完整保留原有注释与其他字段。',
  },
};

function getCliTargetLabel(target: CliSyncTargetId): string {
  return CLI_TARGET_INFO[target]?.label || target;
}

function toEditablePools(pools: GatewayPoolPublic[]): GatewayPoolConfig[] {
  return pools.map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    isDefault: p.isDefault,
    routingStrategy: p.routingStrategy === 'fast' ? 'fast' : 'priority',
    enableAffinity: p.enableAffinity !== false,
    channels: p.channels.map((ch) => ({
      id: ch.id,
      name: ch.name,
      protocol: ch.protocol,
      baseUrl: ch.baseUrl,
      // Intentionally omit apiKey; backend preserves stored secret when omitted/blank
      modelMap: ch.modelMap ? { ...ch.modelMap } : undefined,
      defaultModel: ch.defaultModel,
      priority: ch.priority,
      weight: ch.weight,
      enabled: ch.enabled,
      timeoutMs: ch.timeoutMs,
      anthropicVersion: ch.anthropicVersion,
      extraHeaders: ch.extraHeaders ? { ...ch.extraHeaders } : undefined,
    })),
  }));
}

function formatCooldownRemaining(cooldownUntil: number): string {
  const sec = Math.max(1, Math.ceil((cooldownUntil - Date.now()) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
}

/**
 * Local Model Gateway & Channel Pool Management View (模型网关与通道池).
 * Pure DOM (el/svgIcon) + CSS variables for full Swiss Light & Dark compatibility.
 */
export class GatewayPoolView {
  readonly root: HTMLElement;

  private health: GatewayHealthResponse | null = null;
  private pools: GatewayPoolPublic[] = [];
  private stats: GatewayStatsResponse | null = null;
  private cliTargets: CliSyncTargetStatus[] = [];
  private gatewayBaseUrl = '';
  private selectedPoolId = '';
  private loading = false;
  private loadError = '';
  private saving = false;
  private syncingFromAgents = false;

  private channelForm: ChannelFormState | null = null;
  private poolCreatorOpen = false;
  private newPoolDraft = { id: '', name: '', description: '' };

  private probingChannelId: string | null = null;
  private probeResults = new Map<string, GatewayProbeResponse>();

  private cliBusyTarget: CliSyncTargetId | null = null;
  private cliPreview: CliSyncPreviewResponse | null = null;

  constructor(
    private readonly api: AgentApiClient,
    private readonly store: AppStore
  ) {
    this.root = el('div', { className: 'view-scroll liquid-stage' });
    this.render();
  }

  async refresh(): Promise<void> {
    this.loading = true;
    this.render();
    try {
      const [health, poolsRes, stats, cliRes] = await Promise.all([
        this.api.getModelGatewayHealth().catch(() => null),
        this.api.getModelGatewayPools(),
        this.api.getModelGatewayStats().catch(() => null),
        this.api.listCliSyncTargets().catch(() => ({ targets: [], gatewayBaseUrl: '' })),
      ]);
      this.health = health;
      this.pools = poolsRes.pools || [];
      this.stats = stats;
      this.cliTargets = cliRes.targets || [];
      this.loadError = '';
      if (cliRes.gatewayBaseUrl) {
        this.gatewayBaseUrl = cliRes.gatewayBaseUrl;
      }
      if (!this.pools.some((p) => p.id === this.selectedPoolId)) {
        const def = this.pools.find((p) => p.isDefault) || this.pools[0];
        this.selectedPoolId = def?.id || '';
      }
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
      this.store.pushToast(
        'warn',
        '加载模型路由状态失败',
        this.loadError
      );
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private resolveGatewayOriginBase(): string {
    if (this.gatewayBaseUrl) {
      return this.gatewayBaseUrl.replace(/\/+$/, '');
    }
    const daemonUrl = (this.store.getState().bootstrap?.daemonUrl || 'http://127.0.0.1:47831').replace(
      /\/+$/,
      ''
    );
    return `${daemonUrl}/v1/gateway`;
  }

  private getChannelStats(channelId: string): GatewayChannelStats | undefined {
    return this.stats?.channels.find((c) => c.channelId === channelId);
  }

  private async handleCopy(text: string, label: string): Promise<void> {
    const ok = await copyToClipboard(text);
    if (ok) {
      this.store.pushToast('success', '已复制到剪贴板', label);
    } else {
      this.store.pushToast('error', '复制失败', '当前环境不支持剪贴板写入');
    }
  }

  private async handleSyncFromAgents(): Promise<void> {
    if (this.syncingFromAgents) return;
    this.syncingFromAgents = true;
    this.render();
    try {
      const res = await this.api.syncModelGatewayFromAgents();
      if (Array.isArray(res.pools)) {
        this.pools = res.pools;
      }
      if (res.poolId) {
        this.selectedPoolId = res.poolId;
      }
      if (res.imported > 0) {
        this.store.pushToast(
          'success',
          '已从现有 Agent 通道同步',
          `成功导入 ${res.imported} 个上游通道至模型池「${res.poolId}」`
        );
      } else {
        this.store.pushToast(
          'info',
          '暂无新增可同步通道',
          '已发现的 Agent API 通道均已在模型池中，或尚未配置 API 通道'
        );
      }
      await this.refresh();
    } catch (err) {
      this.store.pushToast(
        'error',
        '同步现有 Agent 通道失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.syncingFromAgents = false;
      this.render();
    }
  }

  private async persistPools(nextPools: GatewayPoolConfig[], toastTitle: string): Promise<void> {
    this.saving = true;
    this.render();
    try {
      const res = await this.api.saveModelGatewayPools(nextPools);
      this.pools = res.pools || [];
      if (!this.pools.some((p) => p.id === this.selectedPoolId)) {
        this.selectedPoolId = this.pools[0]?.id || '';
      }
      const [health, stats] = await Promise.all([
        this.api.getModelGatewayHealth().catch(() => this.health),
        this.api.getModelGatewayStats().catch(() => this.stats),
      ]);
      this.health = health;
      this.stats = stats;
      this.store.pushToast('success', toastTitle, '配置已加密权限 (0600) 落盘并立即生效');
    } catch (err) {
      this.store.pushToast(
        'error',
        '保存模型池失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.saving = false;
      this.render();
    }
  }

  private async createPool(): Promise<void> {
    const name = this.newPoolDraft.name.trim();
    const rawId = this.newPoolDraft.id.trim() || name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    const id = rawId || `pool-${Date.now().toString(36)}`;
    if (!name) {
      this.store.pushToast('warn', '请填写模型池名称', '例如「主力推理池」或「Claude 备用池」');
      return;
    }
    if (this.pools.some((p) => p.id === id)) {
      this.store.pushToast('warn', '模型池 ID 重复', `ID "${id}" 已存在，请更换标识`);
      return;
    }
    const editable = toEditablePools(this.pools);
    editable.push({
      id,
      name,
      description: this.newPoolDraft.description.trim() || undefined,
      isDefault: editable.length === 0,
      channels: [],
    });
    this.selectedPoolId = id;
    this.poolCreatorOpen = false;
    this.newPoolDraft = { id: '', name: '', description: '' };
    await this.persistPools(editable, `已新建模型池「${name}」`);
  }

  private async setDefaultPool(poolId: string): Promise<void> {
    const editable = toEditablePools(this.pools).map((p) => ({
      ...p,
      isDefault: p.id === poolId,
    }));
    await this.persistPools(editable, '已切换默认模型池');
  }

  private async setPoolRoutingStrategy(
    poolId: string,
    strategy: GatewayRoutingStrategy
  ): Promise<void> {
    const editable = toEditablePools(this.pools);
    const target = editable.find((p) => p.id === poolId);
    if (!target || (target.routingStrategy || 'priority') === strategy) return;
    target.routingStrategy = strategy;
    await this.persistPools(
      editable,
      strategy === 'fast'
        ? '已切换路由策略为「低延迟优先」'
        : '已切换路由策略为「优先级优先」'
    );
  }

  private async togglePoolAffinity(poolId: string): Promise<void> {
    const editable = toEditablePools(this.pools);
    const target = editable.find((p) => p.id === poolId);
    if (!target) return;
    const nextEnabled = target.enableAffinity === false;
    target.enableAffinity = nextEnabled;
    await this.persistPools(
      editable,
      nextEnabled ? '已开启 Prompt-Cache 会话亲和度' : '已关闭 Prompt-Cache 会话亲和度'
    );
  }

  private async deletePool(poolId: string): Promise<void> {
    const target = this.pools.find((p) => p.id === poolId);
    if (!target) return;
    const editable = toEditablePools(this.pools).filter((p) => p.id !== poolId);
    if (editable.length > 0 && !editable.some((p) => p.isDefault)) {
      editable[0].isDefault = true;
    }
    if (this.channelForm?.poolId === poolId) {
      this.channelForm = null;
    }
    await this.persistPools(editable, `已删除模型池「${target.name}」`);
  }

  private openCreateChannelForm(pool: GatewayPoolPublic): void {
    const nextPriority =
      pool.channels.length > 0
        ? Math.max(...pool.channels.map((c) => c.priority)) + 1
        : 1;
    this.channelForm = {
      mode: 'create',
      poolId: pool.id,
      channelId: `${pool.id}-ch-${Date.now().toString(36)}`,
      name: '',
      protocol: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: '',
      hasApiKey: false,
      apiKeyPreview: '',
      priority: nextPriority,
      weight: 1,
      defaultModel: '',
      modelMapText: '',
      enabled: true,
    };
    this.render();
  }

  private openEditChannelForm(pool: GatewayPoolPublic, ch: GatewayChannelPublic): void {
    this.channelForm = {
      mode: 'edit',
      poolId: pool.id,
      channelId: ch.id,
      name: ch.name,
      protocol: ch.protocol,
      baseUrl: ch.baseUrl,
      apiKey: '',
      hasApiKey: ch.hasApiKey,
      apiKeyPreview: ch.apiKeyPreview,
      priority: ch.priority,
      weight: ch.weight ?? 1,
      defaultModel: ch.defaultModel || '',
      modelMapText: formatModelMapText(ch.modelMap),
      enabled: ch.enabled,
    };
    this.render();
  }

  private async saveChannelForm(): Promise<void> {
    const form = this.channelForm;
    if (!form) return;
    const name = form.name.trim();
    const baseUrl = form.baseUrl.trim();
    if (!name || !baseUrl) {
      this.store.pushToast('warn', '请补全必填字段', '通道名称与上游 Base URL 不能为空');
      return;
    }

    const editable = toEditablePools(this.pools);
    const pool = editable.find((p) => p.id === form.poolId);
    if (!pool) return;

    const nextChannel: GatewayChannelConfig = {
      id: form.channelId.trim() || `${pool.id}-ch-${Date.now().toString(36)}`,
      name,
      protocol: form.protocol,
      baseUrl,
      ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      priority: Number.isFinite(form.priority) ? form.priority : 1,
      weight: Number.isFinite(form.weight) && form.weight > 0 ? form.weight : 1,
      defaultModel: form.defaultModel.trim() || undefined,
      modelMap: parseModelMapText(form.modelMapText),
      enabled: form.enabled,
    };

    if (form.mode === 'edit') {
      const idx = pool.channels.findIndex((c) => c.id === form.channelId);
      if (idx >= 0) {
        pool.channels[idx] = nextChannel;
      } else {
        pool.channels.push(nextChannel);
      }
    } else {
      pool.channels.push(nextChannel);
    }

    this.channelForm = null;
    await this.persistPools(editable, form.mode === 'edit' ? `已更新通道「${name}」` : `已添加通道「${name}」`);
  }

  private async toggleChannelEnabled(poolId: string, channelId: string): Promise<void> {
    const editable = toEditablePools(this.pools);
    const pool = editable.find((p) => p.id === poolId);
    const ch = pool?.channels.find((c) => c.id === channelId);
    if (!ch) return;
    ch.enabled = !ch.enabled;
    await this.persistPools(editable, ch.enabled ? `已启用通道「${ch.name}」` : `已停用通道「${ch.name}」`);
  }

  private async deleteChannel(poolId: string, channelId: string): Promise<void> {
    const editable = toEditablePools(this.pools);
    const pool = editable.find((p) => p.id === poolId);
    if (!pool) return;
    const ch = pool.channels.find((c) => c.id === channelId);
    pool.channels = pool.channels.filter((c) => c.id !== channelId);
    if (this.channelForm?.channelId === channelId) {
      this.channelForm = null;
    }
    await this.persistPools(editable, `已删除通道「${ch?.name || channelId}」`);
  }

  private async moveChannelPriority(
    poolId: string,
    channelId: string,
    direction: -1 | 1
  ): Promise<void> {
    const editable = toEditablePools(this.pools);
    const pool = editable.find((p) => p.id === poolId);
    if (!pool) return;
    const sorted = [...pool.channels].sort((a, b) => a.priority - b.priority);
    const idx = sorted.findIndex((c) => c.id === channelId);
    const swapIdx = idx + direction;
    if (idx < 0 || swapIdx < 0 || swapIdx >= sorted.length) return;
    const temp = sorted[idx];
    sorted[idx] = sorted[swapIdx];
    sorted[swapIdx] = temp;
    sorted.forEach((c, i) => {
      c.priority = i + 1;
    });
    pool.channels = sorted;
    await this.persistPools(editable, '已调整通道优先级顺序');
  }

  private async probeChannel(poolId: string, ch: GatewayChannelPublic): Promise<void> {
    this.probingChannelId = ch.id;
    this.render();
    try {
      const res = await this.api.probeModelGatewayChannel({
        poolId,
        channelId: ch.id,
        model: ch.defaultModel,
      });
      this.probeResults.set(ch.id, res);
      if (res.ok) {
        this.store.pushToast('success', `探活成功 · ${ch.name}`, `HTTP ${res.status} · TTFT ${res.ttftMs} ms`);
      } else {
        this.store.pushToast(
          'warn',
          `探活失败 · ${ch.name}`,
          res.error || `HTTP ${res.status} (${res.ttftMs} ms)`
        );
      }
      const [health, stats] = await Promise.all([
        this.api.getModelGatewayHealth().catch(() => this.health),
        this.api.getModelGatewayStats().catch(() => this.stats),
      ]);
      this.health = health;
      this.stats = stats;
    } catch (err) {
      this.store.pushToast(
        'error',
        `探活异常 · ${ch.name}`,
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.probingChannelId = null;
      this.render();
    }
  }

  private async handlePreviewCliSync(target: CliSyncTargetId): Promise<void> {
    this.cliBusyTarget = target;
    this.render();
    try {
      const preview = await this.api.previewCliSync({
        target,
        poolId: this.selectedPoolId || undefined,
      });
      this.cliPreview = preview;
    } catch (err) {
      this.store.pushToast(
        'error',
        '预览改动失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.cliBusyTarget = null;
      this.render();
    }
  }

  private async handleApplyCliSync(target: CliSyncTargetId): Promise<void> {
    this.cliBusyTarget = target;
    this.render();
    try {
      const res = await this.api.applyCliSync({
        target,
        poolId: this.selectedPoolId || undefined,
      });
      this.store.pushToast(
        'success',
        `${getCliTargetLabel(target)} 已接入${t('nav.modelGateway')}`,
        `已自动生成 0600 备份：${res.backupPath}`
      );
      if (this.cliPreview?.target === target) {
        this.cliPreview = null;
      }
      await this.refresh();
    } catch (err) {
      this.store.pushToast(
        'error',
        '一键接入失败',
        err instanceof Error ? err.message : String(err)
      );
      this.cliBusyTarget = null;
      this.render();
    }
  }

  private async handleRestoreCliSync(target: CliSyncTargetId): Promise<void> {
    this.cliBusyTarget = target;
    this.render();
    try {
      const res = await this.api.restoreCliSync({ target });
      this.store.pushToast(
        'info',
        `${getCliTargetLabel(target)} 已无损还原`,
        `已按字节还原自：${res.restoredFrom}`
      );
      if (this.cliPreview?.target === target) {
        this.cliPreview = null;
      }
      await this.refresh();
    } catch (err) {
      this.store.pushToast(
        'error',
        '无损还原失败',
        err instanceof Error ? err.message : String(err)
      );
      this.cliBusyTarget = null;
      this.render();
    }
  }

  private renderHeroSection(): HTMLElement {
    const base = this.resolveGatewayOriginBase();
    const openaiEndpoint = `${base}/v1/chat/completions`;
    const responsesEndpoint = `${base}/v1/responses`;
    const anthropicEndpoint = `${base}/v1/messages`;

    const poolCount = this.health?.poolCount ?? this.pools.length;
    const enabledCount = this.health?.enabledChannels ?? 0;
    const healthyCount = this.health?.healthyChannels ?? 0;
    const totalReqs = this.stats?.totalRequests ?? 0;
    const totalFailovers = this.stats?.totalFailovers ?? 0;

    const metricPill = (label: string, value: string, tone = ''): HTMLElement =>
      el(
        'div',
        { className: `mgw-metric-pill${tone ? ` ${tone}` : ''}` },
        el('span', { className: 'mgw-metric-val', text: value }),
        el('span', { className: 'mgw-metric-label', text: label })
      );

    const endpointRow = (badge: string, url: string, copyLabel: string): HTMLElement =>
      el(
        'div',
        { className: 'mgw-endpoint-row' },
        el('span', { className: 'mini-badge is-accent', text: badge }),
        el('code', { className: 'mgw-endpoint-url', text: url }),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button' },
            title: `复制 ${copyLabel}`,
            on: { click: () => void this.handleCopy(url, copyLabel) },
          },
          svgIcon('copy', 13),
          el('span', { text: '复制' })
        )
      );

    return el(
      'section',
      { className: 'card mgw-hero-card' },
      el(
        'div',
        { className: 'mgw-hero-head' },
        el(
          'div',
          { className: 'mgw-hero-title-wrap' },
          el(
            'div',
            { className: 'card-title mgw-title-row' },
            svgIcon('sliders', 17),
            el('span', { text: t('nav.modelGateway') })
          ),
          el('div', {
            className: 'card-sub',
            text: '支持 OpenAI Chat、OpenAI Responses (/v1/responses) 与 Anthropic Messages 协议互转（含流式思考与工具调用）；上游遇 429/502/503 时自动切换备用通道。',
          })
        ),
        el(
          'div',
          { className: 'mgw-hero-actions' },
          el(
            'button',
            {
              className: 'btn btn-primary btn-sm',
              attrs: { type: 'button', disabled: this.loading || this.saving || this.syncingFromAgents },
              title: '自动扫描本机已配置的 Agent API 通道并导入到默认模型池',
              on: { click: () => void this.handleSyncFromAgents() },
            },
            svgIcon('sync', 13),
            el('span', { text: this.syncingFromAgents ? '同步中...' : '从现有 Agent 通道同步' })
          ),
          el(
            'button',
            {
              className: 'btn btn-ghost btn-sm',
              attrs: { type: 'button', disabled: this.loading || this.saving || this.syncingFromAgents },
              on: { click: () => void this.refresh() },
            },
            svgIcon('refresh', 13),
            el('span', { text: this.loading ? '刷新中...' : '刷新状态' })
          )
        )
      ),
      el(
        'div',
        { className: 'mgw-metrics-grid' },
        metricPill('模型池', String(poolCount)),
        metricPill('启用通道', String(enabledCount)),
        metricPill('健康通道', `${healthyCount}/${enabledCount}`, healthyCount > 0 ? 'is-ok' : ''),
        metricPill('累计请求', String(totalReqs)),
        metricPill('自动切换', String(totalFailovers), totalFailovers > 0 ? 'is-warn' : '')
      ),
      el(
        'div',
        { className: 'mgw-endpoints-box' },
        endpointRow('OpenAI Chat', openaiEndpoint, 'OpenAI Chat 本地模型路由端点'),
        endpointRow('OpenAI Responses', responsesEndpoint, 'OpenAI Responses 本地模型路由端点'),
        endpointRow('Anthropic Messages', anthropicEndpoint, 'Anthropic Messages 本地模型路由端点')
      )
    );
  }

  private renderChannelEditor(): HTMLElement | null {
    const form = this.channelForm;
    if (!form) return null;

    const nameInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        placeholder: '例如：DeepSeek 主力 / Anthropic 官方',
        value: form.name,
      },
      on: { input: (e) => { form.name = (e.target as HTMLInputElement).value; } },
    });

    const protoSelect = el(
      'select',
      {
        className: 'text-input',
        on: {
          change: (e) => {
            form.protocol = (e.target as HTMLSelectElement).value as ModelGatewayProtocol;
          },
        },
      },
      el('option', {
        text: 'OpenAI Chat 兼容协议 (/v1/chat/completions)',
        attrs: { value: 'openai', selected: form.protocol === 'openai' },
      }),
      el('option', {
        text: 'Anthropic Messages 协议 (/v1/messages)',
        attrs: { value: 'anthropic', selected: form.protocol === 'anthropic' },
      })
    );

    const baseUrlInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        placeholder: 'https://api.deepseek.com/v1 或 https://api.anthropic.com',
        value: form.baseUrl,
      },
      on: { input: (e) => { form.baseUrl = (e.target as HTMLInputElement).value; } },
    });

    const apiKeyPlaceholder =
      form.mode === 'edit' && form.hasApiKey
        ? `已保存 (${form.apiKeyPreview}) — 留空则保持原密钥不变`
        : 'sk-...（仅加密落盘 0600，绝不明文回传）';

    const apiKeyInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'password',
        autocomplete: 'off',
        placeholder: apiKeyPlaceholder,
        value: form.apiKey,
      },
      on: { input: (e) => { form.apiKey = (e.target as HTMLInputElement).value; } },
    });

    const priorityInput = el('input', {
      className: 'text-input',
      attrs: { type: 'number', min: '1', step: '1', value: String(form.priority) },
      on: {
        input: (e) => {
          form.priority = Number((e.target as HTMLInputElement).value) || 1;
        },
      },
    });

    const defaultModelInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        placeholder: '例如：deepseek-reasoner / claude-sonnet-4-20250514',
        value: form.defaultModel,
      },
      on: { input: (e) => { form.defaultModel = (e.target as HTMLInputElement).value; } },
    });

    const modelMapArea = el('textarea', {
      className: 'text-input mgw-map-area',
      attrs: {
        rows: '3',
        placeholder: '可选模型映射，每行一条：claude-sonnet-4-20250514=deepseek-reasoner 或 *=qwen-plus',
      },
      on: { input: (e) => { form.modelMapText = (e.target as HTMLTextAreaElement).value; } },
    });
    modelMapArea.value = form.modelMapText;

    const field = (label: string, control: HTMLElement, full = false): HTMLElement =>
      el(
        'label',
        { className: `mgw-field${full ? ' is-full' : ''}` },
        el('span', { className: 'mgw-field-label', text: label }),
        control
      );

    return el(
      'div',
      { className: 'mgw-editor-box' },
      el(
        'div',
        { className: 'mgw-editor-head' },
        el('span', {
          className: 'mgw-editor-title',
          text: form.mode === 'edit' ? `编辑通道 · ${form.name || form.channelId}` : '新增上游通道',
        }),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.channelForm = null;
                this.render();
              },
            },
          },
          svgIcon('close', 13),
          el('span', { text: '取消' })
        )
      ),
      el(
        'div',
        { className: 'mgw-form-grid' },
        field('通道名称', nameInput),
        field('上游协议类型', protoSelect),
        field('上游 Base URL', baseUrlInput, true),
        field('API Key（脱敏存储）', apiKeyInput, true),
        field('优先级（数字越小越优先）', priorityInput),
        field('默认 / 探活模型 ID', defaultModelInput),
        field('模型名映射规则（src=dst，可留空）', modelMapArea, true)
      ),
      el(
        'div',
        { className: 'mgw-editor-foot' },
        el(
          'button',
          {
            className: 'btn btn-primary btn-sm',
            attrs: { type: 'button', disabled: this.saving },
            on: { click: () => void this.saveChannelForm() },
          },
          svgIcon('check', 13),
          el('span', { text: this.saving ? '保存中...' : '保存通道配置' })
        )
      )
    );
  }

  private renderChannelRow(
    pool: GatewayPoolPublic,
    ch: GatewayChannelPublic,
    index: number,
    total: number
  ): HTMLElement {
    const stat = this.getChannelStats(ch.id);
    const probe = this.probeResults.get(ch.id);
    const isProbing = this.probingChannelId === ch.id;
    const inCooldown = Boolean(stat?.inCooldown && stat.cooldownUntil > Date.now());

    let healthLabel = '就绪';
    let healthTone = 'is-ok';
    if (!ch.enabled) {
      healthLabel = '已停用';
      healthTone = 'is-muted';
    } else if (inCooldown && stat) {
      healthLabel = `熔断冷却 ${formatCooldownRemaining(stat.cooldownUntil)}`;
      healthTone = 'is-danger';
    } else if (stat && stat.failures > 0 && stat.successes === 0) {
      healthLabel = '近期异常';
      healthTone = 'is-warn';
    } else if (stat && stat.successes > 0) {
      healthLabel = '健康';
      healthTone = 'is-ok';
    }

    const metaItems: HTMLElement[] = [
      el('span', { className: 'mgw-meta-item', text: `优先级 #${ch.priority}` }),
      el('span', { className: 'mgw-meta-item mgw-mono', text: ch.baseUrl }),
      el('span', {
        className: 'mgw-meta-item mgw-mono',
        text: ch.hasApiKey ? `Key ${ch.apiKeyPreview}` : '无 API Key',
      }),
    ];
    if (ch.defaultModel) {
      metaItems.push(el('span', { className: 'mgw-meta-item', text: `默认模型 ${ch.defaultModel}` }));
    }

    const statItems: HTMLElement[] = [];
    if (stat && stat.requests > 0) {
      statItems.push(
        el('span', {
          className: 'mgw-stat-chip',
          text: `请求 ${stat.requests} · 成功 ${stat.successes} · 失败 ${stat.failures}`,
        })
      );
      if (stat.failovers > 0) {
        statItems.push(
          el('span', { className: 'mgw-stat-chip is-warn', text: `故障转移 ${stat.failovers} 次` })
        );
      }
      if (stat.avgTtftMs > 0) {
        statItems.push(
          el('span', { className: 'mgw-stat-chip', text: `平均 TTFT ${stat.avgTtftMs} ms` })
        );
      }
      if (stat.lastUsedAt) {
        statItems.push(
          el('span', { className: 'mgw-stat-chip', text: `最近使用 ${formatRelativeTime(stat.lastUsedAt)}` })
        );
      }
    }

    if (probe) {
      statItems.push(
        el('span', {
          className: `mgw-stat-chip ${probe.ok ? 'is-ok' : 'is-danger'}`,
          text: probe.ok
            ? `测速正常 · TTFT ${probe.ttftMs} ms (HTTP ${probe.status})`
            : `测速失败 · ${probe.error || `HTTP ${probe.status}`} (${probe.ttftMs} ms)`,
        })
      );
    } else if (stat?.lastError) {
      statItems.push(
        el('span', { className: 'mgw-stat-chip is-danger', text: `最近错误：${stat.lastError}` })
      );
    }

    return el(
      'div',
      { className: `mgw-channel-row${!ch.enabled ? ' is-disabled' : ''}${inCooldown ? ' is-cooling' : ''}` },
      el(
        'div',
        { className: 'mgw-channel-main' },
        el(
          'div',
          { className: 'mgw-channel-title-line' },
          el('span', { className: 'mgw-channel-name', text: ch.name }),
          el('span', {
            className: `mini-badge ${ch.protocol === 'anthropic' ? 'is-accent' : ''}`,
            text: ch.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI',
          }),
          el('span', { className: `mini-badge ${healthTone}`, text: healthLabel })
        ),
        el('div', { className: 'mgw-channel-meta' }, ...metaItems),
        statItems.length > 0 ? el('div', { className: 'mgw-channel-stats' }, ...statItems) : null
      ),
      el(
        'div',
        { className: 'mgw-channel-actions' },
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button', disabled: isProbing },
            title: '实时发送轻量化探针并测量 TTFT 延迟',
            on: { click: () => void this.probeChannel(pool.id, ch) },
          },
          svgIcon('activity', 13),
          el('span', { text: isProbing ? '测试中...' : '测试连通' })
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button', disabled: this.saving || index === 0 },
            title: '提升优先级',
            on: { click: () => void this.moveChannelPriority(pool.id, ch.id, -1) },
          },
          svgIcon('arrowUp', 13)
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button', disabled: this.saving || index === total - 1 },
            title: '降低优先级',
            on: { click: () => void this.moveChannelPriority(pool.id, ch.id, 1) },
          },
          svgIcon('arrowDown', 13)
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button', disabled: this.saving },
            title: ch.enabled ? '停用通道' : '启用通道',
            on: { click: () => void this.toggleChannelEnabled(pool.id, ch.id) },
          },
          el('span', { text: ch.enabled ? '停用' : '启用' })
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button', disabled: this.saving },
            title: '编辑通道',
            on: { click: () => this.openEditChannelForm(pool, ch) },
          },
          svgIcon('edit', 13)
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button', disabled: this.saving },
            title: '删除通道',
            on: { click: () => void this.deleteChannel(pool.id, ch.id) },
          },
          svgIcon('trash', 13)
        )
      )
    );
  }

  private renderPoolsSection(): HTMLElement {
    const activePool =
      this.pools.find((p) => p.id === this.selectedPoolId) || this.pools[0] || null;

    const poolTabs = this.pools.map((p) =>
      el(
        'button',
        {
          className: `mgw-pool-tab${p.id === activePool?.id ? ' is-active' : ''}`,
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.selectedPoolId = p.id;
              this.channelForm = null;
              this.render();
            },
          },
        },
        el('span', { text: p.name }),
        p.isDefault ? el('span', { className: 'mini-badge is-accent', text: '默认' }) : null,
        el('span', { className: 'mgw-pool-count', text: String(p.channels.length) })
      )
    );

    const creatorPanel = this.poolCreatorOpen
      ? el(
          'div',
          { className: 'mgw-editor-box' },
          el(
            'div',
            { className: 'mgw-form-grid' },
            el(
              'label',
              { className: 'mgw-field' },
              el('span', { className: 'mgw-field-label', text: '模型池名称' }),
              el('input', {
                className: 'text-input',
                attrs: {
                  type: 'text',
                  placeholder: '例如：主力高可用池',
                  value: this.newPoolDraft.name,
                },
                on: { input: (e) => { this.newPoolDraft.name = (e.target as HTMLInputElement).value; } },
              })
            ),
            el(
              'label',
              { className: 'mgw-field' },
              el('span', { className: 'mgw-field-label', text: '路由 ID（可选，用于 <pool>/<model> 前缀）' }),
              el('input', {
                className: 'text-input',
                attrs: {
                  type: 'text',
                  placeholder: '例如：reasoning 或 main',
                  value: this.newPoolDraft.id,
                },
                on: { input: (e) => { this.newPoolDraft.id = (e.target as HTMLInputElement).value; } },
              })
            )
          ),
          el(
            'div',
            { className: 'mgw-editor-foot' },
            el(
              'button',
              {
                className: 'btn btn-ghost btn-sm',
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    this.poolCreatorOpen = false;
                    this.render();
                  },
                },
              },
              el('span', { text: '取消' })
            ),
            el(
              'button',
              {
                className: 'btn btn-primary btn-sm',
                attrs: { type: 'button', disabled: this.saving },
                on: { click: () => void this.createPool() },
              },
              svgIcon('check', 13),
              el('span', { text: '创建模型池' })
            )
          )
        )
      : null;

    let poolBody: HTMLElement;
    if (!activePool) {
      poolBody = el(
        'div',
        { className: 'vs-empty-state' },
        el('div', { className: 'vs-empty-icon' }, svgIcon('sliders', 26)),
        el('h3', { className: 'vs-empty-title', text: t('empty.router.title') }),
        el('p', {
          className: 'vs-empty-desc',
          text: t('empty.router.desc'),
        }),
        el(
          'div',
          { className: 'vs-empty-actions' },
          el(
            'button',
            {
              className: 'btn btn-primary btn-sm',
              attrs: { type: 'button', disabled: this.loading || this.saving },
              on: {
                click: () => {
                  this.poolCreatorOpen = true;
                  this.render();
                },
              },
            },
            svgIcon('plus', 13),
            el('span', { text: t('empty.router.cta') })
          )
        )
      );
    } else {
      const sortedChannels = [...activePool.channels].sort((a, b) => a.priority - b.priority);
      const currentStrategy: GatewayRoutingStrategy =
        activePool.routingStrategy === 'fast' ? 'fast' : 'priority';
      const affinityEnabled = activePool.enableAffinity !== false;
      const affinityHits = this.stats?.affinityHits ?? this.health?.affinityHits ?? 0;

      const strategyToggle = el(
        'div',
        { className: 'mgw-pool-toolbar-actions', title: '选择当前模型池的通道调度策略' },
        el(
          'button',
          {
            className: `btn btn-sm ${currentStrategy === 'priority' ? 'btn-primary' : 'btn-ghost'}`,
            attrs: { type: 'button', disabled: this.saving },
            title: '按通道优先级数字从小到大依次调度',
            on: { click: () => void this.setPoolRoutingStrategy(activePool.id, 'priority') },
          },
          svgIcon('layers', 12),
          el('span', { text: '优先级优先' })
        ),
        el(
          'button',
          {
            className: `btn btn-sm ${currentStrategy === 'fast' ? 'btn-primary' : 'btn-ghost'}`,
            attrs: { type: 'button', disabled: this.saving },
            title: '按实时 EWMA 首字延迟 (TTFT) 由低到高动态调度',
            on: { click: () => void this.setPoolRoutingStrategy(activePool.id, 'fast') },
          },
          svgIcon('zap', 12),
          el('span', { text: '低延迟优先' })
        ),
        el(
          'button',
          {
            className: `mgw-stat-chip ${affinityEnabled ? 'is-ok' : ''}`,
            attrs: { type: 'button', disabled: this.saving },
            title: affinityEnabled
              ? 'Prompt-Cache 会话亲和已开启：同一会话优先固定至上次通道保持缓存命中（点击切换）'
              : 'Prompt-Cache 会话亲和已关闭（点击开启）',
            on: { click: () => void this.togglePoolAffinity(activePool.id) },
          },
          el('span', {
            text: affinityEnabled
              ? `Prompt-Cache 亲和命中 ${affinityHits}`
              : `Prompt-Cache 亲和已停用 (${affinityHits})`,
          })
        )
      );

      poolBody = el(
        'div',
        { className: 'mgw-pool-body' },
        el(
          'div',
          { className: 'mgw-pool-toolbar' },
          el(
            'div',
            { className: 'mgw-pool-info' },
            el('strong', { text: activePool.name }),
            el('code', { className: 'mgw-pool-id-chip', text: `pool: ${activePool.id}` }),
            strategyToggle,
            el('span', {
              className: 'card-sub',
              text: '支持 Header x-veloswarm-pool 或模型前缀 <pool>/<model> 精准路由',
            })
          ),
          el(
            'div',
            { className: 'mgw-pool-toolbar-actions' },
            !activePool.isDefault
              ? el(
                  'button',
                  {
                    className: 'btn btn-ghost btn-sm',
                    attrs: { type: 'button', disabled: this.saving },
                    on: { click: () => void this.setDefaultPool(activePool.id) },
                  },
                  el('span', { text: '设为默认池' })
                )
              : null,
            el(
              'button',
              {
                className: 'btn btn-primary btn-sm',
                attrs: { type: 'button', disabled: this.saving },
                on: { click: () => this.openCreateChannelForm(activePool) },
              },
              svgIcon('plus', 13),
              el('span', { text: '添加上游通道' })
            ),
            el(
              'button',
              {
                className: 'btn btn-ghost btn-sm',
                attrs: { type: 'button', disabled: this.saving },
                title: '删除此模型池',
                on: { click: () => void this.deletePool(activePool.id) },
              },
              svgIcon('trash', 13)
            )
          )
        ),
        this.renderChannelEditor(),
        sortedChannels.length > 0
          ? el(
              'div',
              { className: 'mgw-channel-list' },
              ...sortedChannels.map((ch, idx) =>
                this.renderChannelRow(activePool, ch, idx, sortedChannels.length)
              )
            )
          : el(
              'div',
              { className: 'vs-empty-state' },
              el('div', { className: 'vs-empty-icon' }, svgIcon('sliders', 26)),
              el('h3', { className: 'vs-empty-title', text: t('empty.router.title') }),
              el('p', {
                className: 'vs-empty-desc',
                text: t('empty.router.desc'),
              }),
              el(
                'div',
                { className: 'vs-empty-actions' },
                el(
                  'button',
                  {
                    className: 'btn btn-primary btn-sm',
                    attrs: { type: 'button', disabled: this.loading || this.saving },
                    on: { click: () => this.openCreateChannelForm(activePool) },
                  },
                  svgIcon('plus', 13),
                  el('span', { text: t('empty.router.cta') })
                )
              )
            )
      );
    }

    return el(
      'section',
      { className: 'card mgw-section-card' },
      el(
        'div',
        { className: 'mgw-section-head' },
        el(
          'div',
          null,
          el(
            'div',
            { className: 'card-title mgw-title-row' },
            svgIcon('layers', 16),
            el('span', { text: '模型池与上游通道管理' })
          ),
          el('div', {
            className: 'card-sub',
            text: '按优先级依次调度；单通道连续失败自动进入指数熔断冷却（15s -> 30s -> 60s -> 300s）。',
          })
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.poolCreatorOpen = !this.poolCreatorOpen;
                this.render();
              },
            },
          },
          svgIcon('plus', 13),
          el('span', { text: '新建模型池' })
        )
      ),
      creatorPanel,
      this.pools.length > 0 ? el('div', { className: 'mgw-pool-tabs' }, ...poolTabs) : null,
      poolBody
    );
  }

  private renderCliSyncSection(): HTMLElement {
    const defaultTargets: CliSyncTargetStatus[] = (
      ['claude', 'codex', 'opencode', 'gemini', 'workbuddy'] as CliSyncTargetId[]
    ).map((id) => ({
      target: id,
      label: CLI_TARGET_INFO[id].label,
      configPath: CLI_TARGET_INFO[id].defaultPath,
      exists: false,
      synced: false,
      hasBackup: false,
      managedKeys: CLI_TARGET_INFO[id].managedKeys,
      drifted: false,
    }));

    const targets: CliSyncTargetStatus[] =
      this.cliTargets.length > 0 ? this.cliTargets : defaultTargets;

    const cards = targets.map((t) => {
      const busy = this.cliBusyTarget === t.target;
      const info = CLI_TARGET_INFO[t.target];
      return el(
        'div',
        { className: `mgw-cli-card${t.synced ? ' is-synced' : ''}` },
        el(
          'div',
          { className: 'mgw-cli-head' },
          el(
            'div',
            { className: 'mgw-cli-title' },
            svgIcon('terminal', 15),
            el('strong', { text: t.label || info?.label || t.target }),
            el('span', {
              className: `mini-badge ${t.synced ? 'is-ok' : 'is-muted'}`,
              text: t.synced ? '已接入路由' : '未接入',
            }),
            t.drifted
              ? el('span', {
                  className: 'mini-badge is-warn',
                  title: t.driftNote || '配置文件已偏离 VeloSwarm 模型路由',
                  text: '配置已漂移',
                })
              : null,
            t.hasBackup
              ? el('span', { className: 'mini-badge is-accent', text: '已有 0600 备份' })
              : null
          ),
          el('code', { className: 'mgw-cli-path', text: t.configPath })
        ),
        el(
          'div',
          { className: 'mgw-cli-meta' },
          el('span', {
            className: 'card-sub',
            text:
              info?.description ||
              '仅修改代理相关字段，自动保留原有注释与其余配置。',
          }),
          t.drifted && t.driftNote
            ? el('span', { className: 'mgw-stat-chip is-warn', text: t.driftNote })
            : null
        ),
        el(
          'div',
          { className: 'mgw-cli-actions' },
          el(
            'button',
            {
              className: 'btn btn-ghost btn-sm',
              attrs: { type: 'button', disabled: busy },
              on: { click: () => void this.handlePreviewCliSync(t.target) },
            },
            svgIcon('diff', 13),
            el('span', { text: '预览改动' })
          ),
          el(
            'button',
            {
              className: 'btn btn-primary btn-sm',
              attrs: { type: 'button', disabled: busy },
              on: { click: () => void this.handleApplyCliSync(t.target) },
            },
            svgIcon('plug', 13),
            el('span', { text: busy ? '同步中...' : '接入模型路由' })
          ),
          el(
            'button',
            {
              className: 'btn btn-ghost btn-sm',
              attrs: { type: 'button', disabled: busy || !t.hasBackup },
              title: t.hasBackup ? '从最近一次备份恢复原配置文件' : '暂无可还原的备份文件',
              on: { click: () => void this.handleRestoreCliSync(t.target) },
            },
            svgIcon('rollback', 13),
            el('span', { text: '从备份还原' })
          )
        )
      );
    });

    const previewPanel = this.cliPreview
      ? el(
          'div',
          { className: 'mgw-diff-box' },
          el(
            'div',
            { className: 'mgw-diff-head' },
            el(
              'div',
              { className: 'mgw-diff-title' },
              svgIcon('diff', 14),
              el('span', {
                text: `改动预览 · ${getCliTargetLabel(this.cliPreview.target)}`,
              }),
              el('code', { className: 'mgw-cli-path', text: this.cliPreview.configPath }),
              el('span', {
                className: `mini-badge ${this.cliPreview.changed ? 'is-accent' : 'is-ok'}`,
                text: this.cliPreview.changed ? '存在变更（未写入磁盘）' : '已与目标一致',
              })
            ),
            el(
              'button',
              {
                className: 'btn btn-ghost btn-sm',
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    this.cliPreview = null;
                    this.render();
                  },
                },
              },
              svgIcon('close', 13),
              el('span', { text: '关闭预览' })
            )
          ),
          el(
            'div',
            { className: 'mgw-diff-lines' },
            ...this.cliPreview.diffLines.map((line) =>
              el(
                'div',
                { className: `mgw-diff-line is-${line.type}` },
                el('span', {
                  className: 'mgw-diff-gutter',
                  text: line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ',
                }),
                el('span', { className: 'mgw-diff-text', text: line.text })
              )
            )
          )
        )
      : null;

    return el(
      'section',
      { className: 'card mgw-section-card' },
      el(
        'div',
        { className: 'mgw-section-head' },
        el(
          'div',
          null,
          el(
            'div',
            { className: 'card-title mgw-title-row' },
            svgIcon('shield', 16),
            el('span', { text: '外部 CLI 配置同步（Claude / Codex / OpenCode / Gemini / WorkBuddy）' })
          ),
          el('div', {
            className: 'card-sub',
            text: '修改前会自动生成本地备份（0600 权限），支持先预览改动，随时可恢复原配置。',
          })
        )
      ),
      el('div', { className: 'mgw-cli-grid' }, ...cards),
      previewPanel
    );
  }

  private render(): void {
    if (!this.loading && this.loadError && this.pools.length === 0 && !this.health) {
      replaceContent(
        this.root,
        el(
          'div',
          { className: 'vs-empty-state' },
          el('div', { className: 'vs-empty-icon' }, svgIcon('alert', 28)),
          el('h3', { className: 'vs-empty-title', text: t('err.daemonOffline.title') }),
          el('p', { className: 'vs-empty-desc', text: t('err.daemonOffline.desc') }),
          el(
            'div',
            { className: 'vs-empty-actions' },
            el(
              'button',
              {
                className: 'btn btn-primary btn-sm',
                attrs: { type: 'button' },
                on: { click: () => void this.refresh() },
              },
              svgIcon('refresh', 13),
              el('span', { text: t('app.retry') })
            )
          )
        )
      );
      return;
    }

    replaceContent(
      this.root,
      el(
        'div',
        { className: 'view-stack mgw-root' },
        this.renderHeroSection(),
        this.renderPoolsSection(),
        this.renderCliSyncSection()
      )
    );
  }
}
