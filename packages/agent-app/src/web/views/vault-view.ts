import type {
  DaemonWsEvent,
  VaultAgentAccessPolicy,
  VaultApiKeyCheckResult,
  VaultApiProtocol,
  VaultAuditEvent,
  VaultEntryMeta,
  VaultEntryRevealResponse,
  VaultEntryUpsertRequest,
  VaultExportFormat,
  VaultHealthReportResponse,
  VaultPendingApprovalItem,
  VaultRiskLevel,
  VaultStatusResponse,
} from '@synapse/shared-protocol';
import type { AgentApiClient } from '../api-client';
import { el, replaceContent } from '../dom';
import { getLocale, t } from '../i18n';
import { svgIcon, type IconName } from '../icons';
import {
  isNativeMacApp,
  nativeAuthenticateBiometrics,
  nativeCopyText,
  nativePickFile,
  nativeSaveFile,
} from '../native-bridge';
import type { AppStore } from '../state';

type VaultNavSection =
  | 'all'
  | 'web'
  | 'app'
  | 'api_key'
  | 'note'
  | 'high_risk'
  | 'health'
  | 'audit'
  | 'generator'
  | 'import'
  | 'export';

const CATEGORY_LABELS: Record<string, string> = {
  web: '网站登录',
  app: '应用账号',
  api_key: 'API 密钥',
  note: '安全笔记',
};

const RISK_LABELS: Record<VaultRiskLevel, string> = {
  low: '低风险',
  normal: '常规',
  high: '高敏感',
};

const AGENT_ACCESS_LABELS: Record<VaultAgentAccessPolicy, string> = {
  allow: '允许盲填（无需确认，自动填入）',
  ask: '用前确认（使用前需我放行）',
  deny: '禁止使用（仅限人工查看）',
};

const AGENT_ACCESS_SHORT: Record<VaultAgentAccessPolicy, string> = {
  allow: '允许盲填',
  ask: '用前确认',
  deny: '禁止使用',
};

function agentAccessBadgeClass(policy: VaultAgentAccessPolicy): string {
  if (policy === 'deny') return 'is-danger';
  if (policy === 'ask') return 'is-warn';
  return 'is-ok';
}

function nextAgentAccessPolicy(cur: VaultAgentAccessPolicy): VaultAgentAccessPolicy {
  if (cur === 'allow') return 'ask';
  if (cur === 'ask') return 'deny';
  return 'allow';
}

function formatAuditTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const AUDIT_ACTION_LABELS: Record<string, { label: string; cls: string }> = {
  unlock: { label: '解锁', cls: 'is-accent' },
  lock: { label: '锁定', cls: 'is-muted' },
  auto_lock: { label: '超时自动锁', cls: 'is-muted' },
  lookup: { label: '元数据检索', cls: 'is-accent' },
  autofill_ok: { label: '盲填成功', cls: 'is-ok' },
  autofill_pending: { label: '待人确认', cls: 'is-warn' },
  autofill_approved: { label: '放行盲填', cls: 'is-ok' },
  autofill_denied: { label: '拒绝盲填', cls: 'is-danger' },
  autofill_blocked_policy: { label: '策略拦截', cls: 'is-danger' },
  autofill_blocked_phishing: { label: '防钓鱼拦截', cls: 'is-danger' },
  secret_ref_injected: { label: '环境变量注入', cls: 'is-ok' },
  secret_ref_blocked: { label: '策略拦截', cls: 'is-danger' },
  reveal: { label: '人工查看', cls: 'is-muted' },
  export: { label: '全量导出', cls: 'is-warn' },
  key_verify: { label: 'Key 存活验证', cls: 'is-accent' },
};

interface ApiProviderPresetOption {
  id: string;
  label: string;
  baseUrl: string;
  protocol: VaultApiProtocol;
  defaultModel: string;
}

const API_PROVIDER_PRESETS: ApiProviderPresetOption[] = [
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', protocol: 'openai', defaultModel: 'gpt-4o-mini' },
  { id: 'anthropic', label: 'Anthropic Claude', baseUrl: 'https://api.anthropic.com', protocol: 'anthropic', defaultModel: 'claude-3-5-haiku-latest' },
  { id: 'gemini', label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', protocol: 'gemini', defaultModel: 'gemini-2.5-flash' },
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', protocol: 'openai', defaultModel: 'deepseek-chat' },
  { id: 'zhipu', label: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', protocol: 'openai', defaultModel: 'glm-4-flash' },
  { id: 'qwen', label: '阿里云百炼 / 通义千问', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', protocol: 'openai', defaultModel: 'qwen-plus' },
  { id: 'kimi', label: 'Moonshot Kimi', baseUrl: 'https://api.moonshot.cn/v1', protocol: 'openai', defaultModel: 'moonshot-v1-8k' },
  { id: 'minimax', label: 'MiniMax', baseUrl: 'https://api.minimax.chat/v1', protocol: 'openai', defaultModel: 'MiniMax-Text-01' },
  { id: 'siliconflow', label: '硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', protocol: 'openai', defaultModel: 'Qwen/Qwen2.5-7B-Instruct' },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', protocol: 'openai', defaultModel: 'openai/gpt-4o-mini' },
  { id: 'teleai', label: '电信星辰', baseUrl: 'https://wishub-x1.ctyun.cn/v1', protocol: 'openai', defaultModel: 'xing4.1-preview' },
  { id: 'custom', label: '自定义中转 / OpenAI 兼容', baseUrl: '', protocol: 'openai', defaultModel: '' },
];

function providerPresetLabel(providerId?: string): string {
  const found = API_PROVIDER_PRESETS.find((p) => p.id === providerId);
  return found ? found.label : providerId ? providerId.toUpperCase() : 'AI API';
}

function apiKeyCheckBadgeMeta(check?: VaultApiKeyCheckResult): { label: string; cls: string; title: string } {
  if (!check) {
    return { label: '未验证', cls: 'is-muted', title: '点击右侧「验证存活」检测该 API Key 是否有效' };
  }
  const lat = check.latencyMs > 0 ? ` · ${check.latencyMs}ms` : '';
  const models = check.modelCount ? ` · ${check.modelCount} 模型` : '';
  if (check.status === 'alive') {
    return { label: `存活${lat}${models}`, cls: 'is-ok', title: check.detail };
  }
  if (check.status === 'quota_exceeded') {
    return { label: '余额不足', cls: 'is-warn', title: check.detail };
  }
  if (check.status === 'rate_limited') {
    return { label: '触发限流', cls: 'is-warn', title: check.detail };
  }
  if (check.status === 'invalid') {
    return { label: `已失效${check.httpStatus ? ` (${check.httpStatus})` : ''}`, cls: 'is-danger', title: check.detail };
  }
  if (check.status === 'unreachable') {
    return { label: '不可达', cls: 'is-muted', title: check.detail };
  }
  return { label: '待完善', cls: 'is-muted', title: check.detail };
}

function riskBadgeClass(risk: VaultRiskLevel): string {
  return risk === 'high' ? 'is-danger' : risk === 'low' ? 'is-ok' : 'is-accent';
}

function formatDomains(domains: string[]): string {
  return domains.length > 0 ? domains.join(', ') : '—';
}

function siteAvatarAccent(seed: string): string {
  const palette = ['#2563eb', '#0891b2', '#059669', '#d97706', '#7c3aed', '#e11d48', '#4f46e5'];
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return palette[hash % palette.length];
}

function generateStrongPassword(opts: {
  length: number;
  upper: boolean;
  lower: boolean;
  digits: boolean;
  symbols: boolean;
}): string {
  const pools: string[] = [];
  if (opts.upper) pools.push('ABCDEFGHJKLMNPQRSTUVWXYZ');
  if (opts.lower) pools.push('abcdefghijkmnopqrstuvwxyz');
  if (opts.digits) pools.push('23456789');
  if (opts.symbols) pools.push('!@#$%^&*-_=+?');
  if (pools.length === 0) pools.push('abcdefghijkmnopqrstuvwxyz23456789');

  const all = pools.join('');
  const len = Math.max(8, Math.min(64, Math.round(opts.length)));
  const randByte = (): number => {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const arr = new Uint32Array(1);
      crypto.getRandomValues(arr);
      return arr[0];
    }
    return Math.floor(Math.random() * 0xffffffff);
  };

  const chars: string[] = [];
  for (const pool of pools) {
    if (chars.length < len) {
      chars.push(pool[randByte() % pool.length]);
    }
  }
  while (chars.length < len) {
    chars.push(all[randByte() % all.length]);
  }
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randByte() % (i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join('');
}

/**
 * VeloVault local password manager view (Bitwarden-inspired two-pane workbench).
 * Zero-knowledge: vault is scrypt + AES-256-GCM encrypted at rest (0600);
 * this view never accesses any third-party password database and only manages
 * VeloSwarm's own encrypted local vault.
 */
export class VaultView {
  readonly root: HTMLElement;
  private status: VaultStatusResponse | null = null;
  private entries: VaultEntryMeta[] = [];
  private query = '';
  private activeSection: VaultNavSection = 'all';
  private sortAsc = true;
  private loading = false;
  private submittingGate = false;

  private editorOpen = false;
  private editingId: string | null = null;
  private pendingDeleteId: string | null = null;
  private pendingDeleteTimer: ReturnType<typeof setTimeout> | null = null;
  private revealId: string | null = null;
  private revealData: VaultEntryRevealResponse | null = null;
  private revealPasswordVisible = false;

  private totpTimer: ReturnType<typeof setInterval> | null = null;
  private totpState = { entryId: '', code: '', expiresAtMs: 0 };

  // Clipboard auto-clear timer for copied passwords/secrets (30s)
  private clipboardClearTimer: ReturnType<typeof setTimeout> | null = null;
  private lastCopiedSecret = '';

  // Local security health, pending approvals, API key verification & audit state
  private healthReport: VaultHealthReportResponse | null = null;
  private auditEvents: VaultAuditEvent[] = [];
  private pendingApprovals: VaultPendingApprovalItem[] = [];
  private decidingApprovalIds = new Set<string>();
  private verifyingKeyIds = new Set<string>();
  private batchVerifyingKeys = false;
  private syncingGatewayKeys = false;
  private pendingRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private exportFormat: VaultExportFormat = 'encrypted-backup';
  private exporting = false;

  // Built-in Password Generator state
  private genOpts = { length: 20, upper: true, lower: true, digits: true, symbols: true };
  private genValue = generateStrongPassword({ length: 20, upper: true, lower: true, digits: true, symbols: true });

  // Stable list container reference so live search never steals input focus
  private tableHostEl: HTMLElement | null = null;
  private searchInputEl: HTMLInputElement | null = null;
  private loadError = '';

  constructor(
    private readonly api: AgentApiClient,
    private readonly store: AppStore
  ) {
    this.root = el('div', { className: 'view-scroll liquid-stage vault-page' });
    this.render();
    void this.refresh();
  }

  async refresh(): Promise<void> {
    this.loading = true;
    if (!this.status) this.render();
    try {
      const [status, pendingRes] = await Promise.all([
        this.api.getVaultStatus(),
        this.api.listVaultPendingApprovals().catch(() => ({ pending: [] as VaultPendingApprovalItem[] })),
      ]);
      this.status = status;
      this.loadError = '';
      this.pendingApprovals = pendingRes.pending || [];
      this.store.setVaultPendingApprovalCount(this.pendingApprovals.length);
      if (status.unlocked) {
        const [list, health, audit] = await Promise.all([
          this.api.listVaultEntries('').catch(() => ({ entries: [] as VaultEntryMeta[] })),
          this.api.getVaultHealth().catch(() => null),
          this.api.getVaultAudit(80).catch(() => ({ events: [] as VaultAuditEvent[] })),
        ]);
        this.entries = list.entries || [];
        this.healthReport = health;
        this.auditEvents = audit.events || [];
      } else {
        this.entries = [];
        this.healthReport = null;
        this.auditEvents = [];
      }
    } catch (err) {
      this.loadError = err instanceof Error ? err.message : String(err);
      this.store.pushToast(
        'warn',
        '密码保险箱状态获取失败',
        this.loadError
      );
    } finally {
      this.loading = false;
      this.render();
    }
  }

  handleWsEvent(ev: DaemonWsEvent): void {
    if (ev.type !== 'fleet.worker_updated' && ev.type !== 'fleet.run_updated') return;
    const worker = ev.type === 'fleet.worker_updated' ? ev.worker : null;
    const relevant =
      Boolean(worker && (worker.status === 'needs_you' || worker.askVaultRequestId)) ||
      this.pendingApprovals.length > 0;
    if (!relevant) return;
    if (this.pendingRefreshTimer) clearTimeout(this.pendingRefreshTimer);
    this.pendingRefreshTimer = setTimeout(() => {
      this.pendingRefreshTimer = null;
      void this.refreshPendingApprovals();
    }, 220);
  }

  private async refreshPendingApprovals(): Promise<void> {
    try {
      const res = await this.api.listVaultPendingApprovals();
      const next = res.pending || [];
      const prevSig = this.pendingApprovals.map((p) => p.requestId).join(',');
      const nextSig = next.map((p) => p.requestId).join(',');
      this.pendingApprovals = next;
      this.store.setVaultPendingApprovalCount(next.length);
      if (prevSig !== nextSig) {
        const isVaultActive = this.store.getState().activeTab === 'vault';
        const hasSearchFocus = Boolean(this.searchInputEl && document.activeElement === this.searchInputEl);
        if (isVaultActive && !hasSearchFocus) {
          this.render();
        }
      }
    } catch {
      // ignore background poll failures
    }
  }

  private async decidePendingApproval(
    item: VaultPendingApprovalItem,
    decision: 'allow' | 'deny'
  ): Promise<void> {
    if (this.decidingApprovalIds.has(item.requestId)) return;
    this.decidingApprovalIds.add(item.requestId);
    this.render();
    try {
      const res = await this.api.approveVaultAutofill(item.requestId, decision);
      if (decision === 'allow' && res.ok) {
        this.store.pushToast(
          'success',
          '已放行并完成盲填',
          `已为「${item.workerTitle}」向 ${item.hostname} 安全注入「${item.entryTitle}」（${(res.injected || ['password']).join(' + ')}），Agent 将自动继续。`
        );
      } else if (decision === 'deny') {
        this.store.pushToast(
          'info',
          '已拒绝本次盲填请求',
          `已拦截「${item.workerTitle}」使用「${item.entryTitle}」。`
        );
      } else {
        this.store.pushToast('warn', '未能完成盲填', res.error || '请检查目标页面状态');
      }
    } catch (err) {
      this.store.pushToast(
        'error',
        '审批处理失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.decidingApprovalIds.delete(item.requestId);
      await this.refresh();
    }
  }

  private stopTotpTimer(): void {
    if (this.totpTimer) {
      clearInterval(this.totpTimer);
      this.totpTimer = null;
    }
  }

  private async copyText(text: string, label: string, sensitive = false): Promise<void> {
    if (!text) {
      this.store.pushToast('warn', `无${label}`, `该条目未保存${label}`);
      return;
    }
    try {
      let copied = false;
      if (isNativeMacApp()) {
        copied = await nativeCopyText(text);
      }
      if (!copied) {
        await navigator.clipboard.writeText(text);
      }
      if (sensitive) {
        this.lastCopiedSecret = text;
        if (this.clipboardClearTimer) clearTimeout(this.clipboardClearTimer);
        this.clipboardClearTimer = setTimeout(() => {
          void this.clearSensitiveClipboard();
        }, 30_000);
        this.store.pushToast('success', '已复制（30 秒后自动清空）', `${label}已复制到剪贴板`);
      } else {
        this.store.pushToast('success', '已复制', `${label}已复制到剪贴板`);
      }
    } catch {
      this.store.pushToast('error', '复制失败', '剪贴板暂不可用');
    }
  }

  private async clearSensitiveClipboard(): Promise<void> {
    this.clipboardClearTimer = null;
    const target = this.lastCopiedSecret;
    this.lastCopiedSecret = '';
    if (!target) return;
    try {
      let shouldClear = true;
      if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
        const current = await navigator.clipboard.readText().catch(() => null);
        if (current !== null && current !== target) {
          shouldClear = false;
        }
      }
      if (!shouldClear) return;
      if (isNativeMacApp()) {
        await nativeCopyText('');
      } else {
        await navigator.clipboard.writeText('');
      }
      this.store.pushToast('info', '剪贴板已自动清空', '为防止敏感凭据残留，已自动清除 30 秒前复制的密码');
    } catch {
      // ignore background clipboard clear errors
    }
  }

  private async doInit(password: string, confirmPassword: string): Promise<void> {
    const clean = password.trim();
    if (clean.length < 8) {
      this.store.pushToast('error', '主密码过短', '请设置至少 8 位主密码');
      return;
    }
    if (confirmPassword !== '' && password !== confirmPassword) {
      this.store.pushToast('error', '两次密码不一致', '请核对确认主密码');
      return;
    }
    this.submittingGate = true;
    this.render();
    try {
      const res = await this.api.initVault(clean);
      if (res?.vault) this.status = res.vault;
      this.store.pushToast('success', '本地密码保险箱已创建并解锁', '请妥善牢记主密码，丢失后无法找回');
      await this.refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.store.pushToast('error', '创建失败', msg);
      await this.refresh();
    } finally {
      this.submittingGate = false;
      this.render();
    }
  }

  private async doUnlock(password: string): Promise<void> {
    if (!password) {
      this.store.pushToast('warn', '请输入主密码', '主密码不能为空');
      return;
    }
    this.submittingGate = true;
    this.render();
    try {
      const res = await this.api.unlockVault(password);
      if (res?.vault) this.status = res.vault;
      this.store.pushToast('success', '密码保险箱已解锁', '可查看管理凭据，或授权 Agent 按需盲填');
      await this.refresh();
    } catch (err) {
      this.store.pushToast(
        'error',
        '解锁失败',
        err instanceof Error ? err.message : '主密码错误，请重试'
      );
    } finally {
      this.submittingGate = false;
      this.render();
    }
  }

  private async doLock(): Promise<void> {
    this.stopTotpTimer();
    this.revealId = null;
    this.revealData = null;
    this.editorOpen = false;
    this.editingId = null;
    try {
      const res = await this.api.lockVault();
      if (res?.vault) this.status = res.vault;
      this.store.pushToast('info', '密码保险箱已锁定', '派生密钥已从内存清零');
      await this.refresh();
    } catch (err) {
      this.store.pushToast('error', '锁定失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async saveEntry(body: VaultEntryUpsertRequest, verifyAfterSave = false): Promise<void> {
    try {
      let savedEntryId = this.editingId || '';
      if (this.editingId) {
        const res = await this.api.updateVaultEntry(this.editingId, body);
        savedEntryId = res.entry?.entryId || this.editingId;
        this.store.pushToast('success', '条目已更新', body.title);
      } else {
        const res = await this.api.createVaultEntry(body);
        savedEntryId = res.entry?.entryId || '';
        this.store.pushToast('success', '条目已保存', body.title);
      }
      this.editingId = null;
      this.editorOpen = false;
      if (
        this.activeSection === 'generator' ||
        this.activeSection === 'import' ||
        this.activeSection === 'export' ||
        this.activeSection === 'health' ||
        this.activeSection === 'audit'
      ) {
        this.activeSection = body.category === 'api_key' ? 'api_key' : 'all';
      }
      await this.refresh();
      if (verifyAfterSave && savedEntryId && body.category === 'api_key') {
        void this.verifySingleApiKey(savedEntryId, body.title, false);
      }
    } catch (err) {
      this.store.pushToast('error', '保存失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async verifySingleApiKey(entryId: string, title: string, deepTest = false): Promise<void> {
    if (this.verifyingKeyIds.has(entryId)) return;
    this.verifyingKeyIds.add(entryId);
    this.renderTableOnly();
    try {
      const res = await this.api.verifyVaultApiKey(entryId, deepTest);
      const c = res.check;
      const level = c.status === 'alive' ? 'success' : c.status === 'quota_exceeded' || c.status === 'rate_limited' ? 'warn' : 'error';
      this.store.pushToast(level, `${title} · ${apiKeyCheckBadgeMeta(c).label}`, c.detail);
      await this.refresh();
      if (this.revealId === entryId) {
        this.revealData = await this.api.revealVaultEntry(entryId).catch(() => this.revealData);
        this.renderTableOnly();
      }
    } catch (err) {
      this.store.pushToast('error', '验证失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.verifyingKeyIds.delete(entryId);
      this.renderTableOnly();
    }
  }

  private async verifyAllApiKeys(deepTest = false): Promise<void> {
    if (this.batchVerifyingKeys) return;
    const apiEntries = this.entries.filter((e) => e.category === 'api_key');
    if (apiEntries.length === 0) {
      this.store.pushToast('info', '暂无 AI API 密钥', `请先添加或从${t('nav.modelGateway')}导入 API Key`);
      return;
    }
    this.batchVerifyingKeys = true;
    apiEntries.forEach((e) => this.verifyingKeyIds.add(e.entryId));
    this.render();
    try {
      const res = await this.api.verifyAllVaultApiKeys({ deepTest });
      const level = res.alive === res.total ? 'success' : res.alive > 0 ? 'warn' : 'error';
      this.store.pushToast(
        level,
        `批量验证完成（${res.alive}/${res.total} 存活）`,
        `存活 ${res.alive} · 余额不足 ${res.quotaExceeded} · 限流 ${res.rateLimited} · 失效 ${res.invalid} · 不可达 ${res.unreachable}`
      );
      await this.refresh();
    } catch (err) {
      this.store.pushToast('error', '批量验证失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.batchVerifyingKeys = false;
      this.verifyingKeyIds.clear();
      this.render();
    }
  }

  private async syncFromModelGateway(): Promise<void> {
    if (this.syncingGatewayKeys) return;
    this.syncingGatewayKeys = true;
    this.render();
    try {
      const res = await this.api.syncVaultFromGateway();
      if (res.imported > 0) {
        this.store.pushToast(
          'success',
          `已从${t('nav.modelGateway')}导入 ${res.imported} 个 AI API Key`,
          res.skipped > 0 ? `已自动跳过 ${res.skipped} 个重复或空密钥通道` : '已加密存入本地 VeloVault，可一键验证存活'
        );
      } else {
        this.store.pushToast('info', '没有可新增的通道密钥', `${t('nav.modelGateway')}中已有密钥均已存在于密码保险箱内`);
      }
      await this.refresh();
    } catch (err) {
      this.store.pushToast('error', '同步失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.syncingGatewayKeys = false;
      this.render();
    }
  }

  private async pushKeyToModelGateway(entry: VaultEntryMeta): Promise<void> {
    try {
      const res = await this.api.pushVaultKeyToGateway(entry.entryId);
      this.store.pushToast(
        'success',
        `已推送至${t('nav.modelGateway')}`,
        `「${res.channelName}」已加入默认路由池，Agent 可直接调用。`
      );
    } catch (err) {
      this.store.pushToast('error', '推送失败', err instanceof Error ? err.message : String(err));
    }
  }

  private clearPendingDelete(): void {
    if (this.pendingDeleteTimer) {
      clearTimeout(this.pendingDeleteTimer);
      this.pendingDeleteTimer = null;
    }
    this.pendingDeleteId = null;
  }

  private armDeleteConfirm(entryId: string): void {
    this.clearPendingDelete();
    this.pendingDeleteId = entryId;
    this.pendingDeleteTimer = setTimeout(() => {
      if (this.pendingDeleteId === entryId) {
        this.pendingDeleteId = null;
        this.pendingDeleteTimer = null;
        this.renderTableOnly();
      }
    }, 8000);
    this.renderTableOnly();
  }

  private async removeEntry(entryId: string, title: string): Promise<void> {
    this.clearPendingDelete();
    try {
      await this.api.deleteVaultEntry(entryId);
      this.store.pushToast('info', '条目已删除', title);
      if (this.revealId === entryId) {
        this.revealId = null;
        this.revealData = null;
      }
      await this.refresh();
    } catch (err) {
      this.store.pushToast('error', '删除失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async setAgentAccess(entry: VaultEntryMeta, next: VaultAgentAccessPolicy): Promise<void> {
    try {
      await this.api.updateVaultEntry(entry.entryId, {
        title: entry.title,
        category: entry.category,
        domains: entry.domains,
        username: entry.username,
        riskLevel: next === 'ask' ? 'high' : entry.riskLevel === 'high' ? 'normal' : entry.riskLevel,
        agentAccess: next,
      });
      this.store.pushToast('info', 'Agent 使用权限已更新', `${entry.title} → ${AGENT_ACCESS_LABELS[next]}`);
      await this.refresh();
    } catch (err) {
      this.store.pushToast('error', '更新失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async updateAutoLock(minutes: number): Promise<void> {
    try {
      const res = await this.api.updateVaultSettings(minutes);
      if (res?.vault) this.status = res.vault;
      this.store.pushToast(
        'info',
        '自动锁定已更新',
        minutes > 0 ? `空闲 ${minutes} 分钟后自动锁定并清零密钥` : '已设为不自动锁定'
      );
      this.render();
    } catch (err) {
      this.store.pushToast('error', '保存设置失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async doDualFactorExport(masterPassword: string): Promise<boolean> {
    if (this.exporting) return false;
    if (!masterPassword) {
      this.store.pushToast('warn', '请输入主密码', '导出全量密码前必须先输入 VeloVault 主密码');
      return false;
    }
    this.exporting = true;
    this.render();
    try {
      let biometricVerified = false;
      if (isNativeMacApp()) {
        const bio = await nativeAuthenticateBiometrics(
          '验证你的 Mac 指纹或系统密码，授权导出 VeloVault 全部密码'
        );
        if (!bio?.ok) {
          this.store.pushToast(
            'warn',
            '身份验证未通过',
            bio?.error || '已取消 Mac 指纹 / 系统密码验证，导出已中止'
          );
          return false;
        }
        biometricVerified = true;
      }

      const exported = await this.api.exportVault({
        masterPassword,
        format: this.exportFormat,
        biometricVerified,
      });

      if (isNativeMacApp()) {
        const exts =
          this.exportFormat === 'csv'
            ? ['csv']
            : this.exportFormat === 'bitwarden-json'
              ? ['json']
              : [];
        const saved = await nativeSaveFile({
          defaultName: exported.filename,
          content: exported.content,
          extensions: exts,
        });
        if (!saved?.ok) {
          if (!saved?.cancelled) {
            this.store.pushToast('error', '保存失败', saved?.error || '无法写入目标路径');
          }
          return false;
        }
        this.store.pushToast(
          'success',
          '密码库已安全导出',
          `已写入 ${saved.name || exported.filename}（共 ${exported.entryCount} 条，文件权限 0600）`
        );
      } else {
        const mime =
          this.exportFormat === 'csv'
            ? 'text/csv;charset=utf-8'
            : 'application/json;charset=utf-8';
        const blob = new Blob([exported.content], { type: mime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = exported.filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        this.store.pushToast(
          'success',
          '密码库已导出',
          `已下载 ${exported.filename}（共 ${exported.entryCount} 条）`
        );
      }
      await this.refresh();
      return true;
    } catch (err) {
      this.store.pushToast(
        'error',
        '导出失败',
        err instanceof Error ? err.message : '主密码错误或导出中止'
      );
      return false;
    } finally {
      this.exporting = false;
      this.render();
    }
  }

  private async copySecretDirect(entry: VaultEntryMeta, field: 'username' | 'password'): Promise<void> {
    if (field === 'username') {
      await this.copyText(entry.username || '', '用户名', false);
      return;
    }
    try {
      const data = await this.api.revealVaultEntry(entry.entryId);
      await this.copyText(data.password || '', `${entry.title} 的密码`, true);
    } catch (err) {
      this.store.pushToast('error', '复制密码失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async toggleRevealRow(entry: VaultEntryMeta): Promise<void> {
    if (this.revealId === entry.entryId) {
      this.revealId = null;
      this.revealData = null;
      this.revealPasswordVisible = false;
      this.stopTotpTimer();
      this.renderTableOnly();
      return;
    }
    try {
      this.revealData = await this.api.revealVaultEntry(entry.entryId);
      this.revealId = entry.entryId;
      this.revealPasswordVisible = false;
      this.renderTableOnly();
      if (entry.hasTotp) {
        void this.pollTotp(entry);
      }
    } catch (err) {
      this.store.pushToast('error', '查看详情失败', err instanceof Error ? err.message : String(err));
    }
  }

  private async pollTotp(entry: VaultEntryMeta): Promise<void> {
    this.stopTotpTimer();
    const tick = async () => {
      try {
        const res = await this.api.getVaultTotp(entry.entryId);
        this.totpState = { entryId: entry.entryId, code: res.code, expiresAtMs: res.expiresAtMs };
        this.renderTotpBadges();
      } catch {
        this.totpState = { entryId: '', code: '', expiresAtMs: 0 };
        this.renderTotpBadges();
      }
    };
    await tick();
    this.totpTimer = setInterval(() => void tick(), 1000);
  }

  private renderTotpBadges(): void {
    const hosts = this.root.querySelectorAll<HTMLElement>('[data-totp-entry]');
    const { entryId, code, expiresAtMs } = this.totpState;
    const remain = entryId && code ? Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000)) : 0;
    hosts.forEach((host) => {
      const targetId = host.dataset.totpEntry || '';
      if (targetId && targetId === entryId && code) {
        replaceContent(
          host,
          el(
            'button',
            {
              className: 'glass-chip is-active',
              attrs: { type: 'button', title: '点击复制 6 位 TOTP 验证码' },
              on: {
                click: (ev) => {
                  ev.stopPropagation();
                  void this.copyText(code, 'TOTP 验证码', true);
                },
              },
            },
            el('span', { className: 'mono-strong', text: code }),
            el('span', { className: 'muted-xs', text: `${remain}s` })
          )
        );
      }
    });
  }

  private async doRestoreEncrypted(backupContent: string, backupPassword: string): Promise<boolean> {
    if (!backupContent.trim()) {
      this.store.pushToast('warn', '未选择备份文件', '请先选择本地 .enc 加密备份文件');
      return false;
    }
    if (!backupPassword) {
      this.store.pushToast('warn', '请输入备份主密码', '需要输入导出该 .enc 文件时的主密码才能解密');
      return false;
    }
    try {
      const res = await this.api.restoreVaultEncryptedBackup({ backupContent, backupPassword });
      this.store.pushToast(
        'success',
        '加密备份已恢复',
        `新增 ${res.imported} 条凭据，跳过 ${res.skipped} 条重复项`
      );
      this.activeSection = 'all';
      await this.refresh();
      return true;
    } catch (err) {
      this.store.pushToast('error', '恢复失败', err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  private async doImport(exportJson: string): Promise<void> {
    const clean = exportJson.trim();
    if (!clean) {
      this.store.pushToast('error', '内容为空', '请选择或粘贴 Bitwarden 导出的 JSON 文件');
      return;
    }
    try {
      const res = await this.api.importVaultBitwarden(clean);
      this.store.pushToast(
        'success',
        'Bitwarden 导入完成',
        `新增 ${res.imported} 条凭据，跳过 ${res.skipped} 条重复项`
      );
      this.activeSection = 'all';
      await this.refresh();
    } catch (err) {
      this.store.pushToast('error', '导入失败', err instanceof Error ? err.message : String(err));
    }
  }

  private getFilteredEntries(): VaultEntryMeta[] {
    const q = this.query.trim().toLowerCase();
    return this.entries
      .filter((e) => {
        if (this.activeSection === 'web' && e.category !== 'web') return false;
        if (this.activeSection === 'app' && e.category !== 'app') return false;
        if (this.activeSection === 'api_key' && e.category !== 'api_key') return false;
        if (this.activeSection === 'note' && e.category !== 'note') return false;
        if (this.activeSection === 'high_risk') {
          const policy = e.agentAccess || (e.riskLevel === 'high' ? 'ask' : 'allow');
          if (policy !== 'ask') return false;
        }
        if (!q) return true;
        const hay = `${e.title} ${e.username || ''} ${(e.domains || []).join(' ')} ${e.notes || ''}`.toLowerCase();
        return hay.includes(q);
      })
      .sort((a, b) => {
        const cmp = a.title.localeCompare(b.title, 'zh-CN');
        return this.sortAsc ? cmp : -cmp;
      });
  }

  private renderLockedGate(): HTMLElement {
    const st = this.status;
    const exists = Boolean(st?.exists);
    let showPwd = false;

    const passwordInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'password',
        autocomplete: exists ? 'current-password' : 'new-password',
        placeholder: exists ? '输入主密码解锁本地密码库...' : '设置主密码（至少 8 位字符）',
      },
    }) as HTMLInputElement;

    const confirmInput = !exists
      ? (el('input', {
          className: 'text-input',
          attrs: {
            type: 'password',
            autocomplete: 'new-password',
            placeholder: '再次输入主密码确认（可选）',
          },
        }) as HTMLInputElement)
      : null;

    const eyeBtn = el(
      'button',
      {
        className: 'btn btn-ghost btn-sm',
        attrs: { type: 'button', title: '显示 / 隐藏密码' },
        on: {
          click: () => {
            showPwd = !showPwd;
            passwordInput.type = showPwd ? 'text' : 'password';
            if (confirmInput) confirmInput.type = showPwd ? 'text' : 'password';
          },
        },
      },
      svgIcon('eye', 14)
    );

    const submit = async () => {
      if (this.submittingGate) return;
      const pwd = passwordInput.value;
      const confirm = confirmInput ? confirmInput.value : '';
      if (exists) {
        await this.doUnlock(pwd);
      } else {
        await this.doInit(pwd, confirm);
      }
    };

    const onEnter = (ev: KeyboardEvent) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        void submit();
      }
    };
    passwordInput.addEventListener('keydown', onEnter);
    confirmInput?.addEventListener('keydown', onEnter);

    return el(
      'div',
      { className: 'vault-gate-shell' },
      el(
        'section',
        { className: 'glass-card vault-gate-card' },
        el(
          'div',
          { className: 'vault-gate-brand' },
          el('div', { className: 'vault-gate-emblem' }, svgIcon('shield', 24)),
          el(
            'div',
            { className: 'vault-gate-brand-text' },
            el(
              'div',
              { className: 'inline-row' },
              el('h2', {
                className: 'vault-gate-title',
                text: exists ? t('nav.vault') : t('empty.vault.title'),
              }),
              el('span', {
                className: `mini-badge ${exists ? 'is-accent' : ''}`,
                text: exists ? `已锁定 · ${st?.entryCount ?? 0} 条凭据` : '首次初始化',
              })
            ),
            el('p', {
              className: 'card-desc',
              text: exists
                ? '输入主密码解锁你的本地加密密码库。派生密钥仅驻留内存，锁库即清零。'
                : t('empty.vault.desc'),
            })
          )
        ),
        el(
          'div',
          { className: 'vault-gate-form' },
          el('div', { className: 'inline-form' }, passwordInput, eyeBtn),
          confirmInput ? el('div', { className: 'inline-form' }, confirmInput) : null,
          el(
            'div',
            { className: 'vault-gate-actions' },
            el(
              'button',
              {
                className: 'btn btn-primary',
                attrs: { type: 'button', disabled: this.submittingGate },
                on: { click: () => void submit() },
              },
              svgIcon('lock', 14),
              el('span', {
                text: this.submittingGate
                  ? exists
                    ? '正在解锁...'
                    : '正在加密创建...'
                  : exists
                    ? '解锁密码库'
                    : t('empty.vault.cta'),
              })
            ),
            el(
              'button',
              {
                className: 'btn btn-ghost btn-sm',
                attrs: { type: 'button', disabled: this.loading },
                on: { click: () => void this.refresh() },
              },
              svgIcon('refresh', 13),
              el('span', { text: '刷新状态' })
            )
          )
        )
      )
    );
  }

  private renderSidebar(): HTMLElement {
    const countAll = this.entries.length;
    const countWeb = this.entries.filter((e) => e.category === 'web').length;
    const countApp = this.entries.filter((e) => e.category === 'app').length;
    const countApi = this.entries.filter((e) => e.category === 'api_key').length;
    const countNote = this.entries.filter((e) => e.category === 'note').length;
    const countHigh = this.entries.filter((e) => {
      const policy = e.agentAccess || (e.riskLevel === 'high' ? 'ask' : 'allow');
      return policy === 'ask';
    }).length;
    const issueCount = this.healthReport?.issues.length ?? 0;
    const autoLockMinutes = this.status?.autoLockMinutes ?? 30;

    const navItem = (id: VaultNavSection, icon: IconName, label: string, count?: number, warn = false) =>
      el(
        'button',
        {
          className: `vault-nav-item${this.activeSection === id ? ' is-active' : ''}`,
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.activeSection = id;
              if (id === 'generator' || id === 'import' || id === 'export' || id === 'health' || id === 'audit') {
                this.editorOpen = false;
              }
              if (id === 'health' || id === 'audit') {
                void this.refresh();
              } else {
                this.render();
              }
            },
          },
        },
        svgIcon(icon, 14),
        el('span', { className: 'vault-nav-label', text: label }),
        typeof count === 'number'
          ? el('span', {
              className: `vault-nav-count${warn && count > 0 ? ' is-warn' : ''}`,
              text: String(count),
            })
          : null
      );

    const autoLockSelect = el(
      'select',
      {
        className: 'select-input vault-autolock-select',
        attrs: { title: '空闲自动锁定时间' },
        on: {
          change: () => void this.updateAutoLock(Number(autoLockSelect.value)),
        },
      },
      ...[
        { v: 5, label: '自动锁 · 5 分钟' },
        { v: 15, label: '自动锁 · 15 分钟' },
        { v: 30, label: '自动锁 · 30 分钟' },
        { v: 60, label: '自动锁 · 1 小时' },
        { v: 0, label: '自动锁 · 从不' },
      ].map((o) =>
        el('option', {
          attrs: { value: String(o.v), selected: autoLockMinutes === o.v },
          text: o.label,
        })
      )
    ) as HTMLSelectElement;

    return el(
      'aside',
      { className: 'vault-sidebar' },
      el(
        'div',
        { className: 'vault-sidebar-brand' },
        svgIcon('shield', 18),
        el('strong', { text: 'VeloVault' })
      ),
      el(
        'div',
        { className: 'vault-nav-group' },
        navItem('all', 'key', '我的密码库', countAll),
        navItem('web', 'globe', '网站登录', countWeb),
        navItem('app', 'folder', '应用账号', countApp),
        navItem('api_key', 'sliders', 'API 密钥', countApi),
        navItem('note', 'fileText', '安全笔记', countNote)
      ),
      el('div', { className: 'vault-nav-section-label', text: '安全与工具' }),
      el(
        'div',
        { className: 'vault-nav-group' },
        navItem('high_risk', 'alert', '用前确认', countHigh),
        navItem('health', 'shield', '密码体检', issueCount, true),
        navItem('audit', 'activity', '安全审计日志', this.auditEvents.length),
        navItem('generator', 'refresh', '密码生成器'),
        navItem('import', 'sync', '导入与恢复'),
        navItem('export', 'download', '导出密码库')
      ),
      el(
        'div',
        { className: 'vault-sidebar-foot' },
        autoLockSelect,
        el('div', { className: 'vault-foot-status', text: 'AES-256-GCM · 本地 0600' }),
        el(
          'button',
          {
            className: 'btn btn-secondary btn-sm vault-lock-btn',
            attrs: { type: 'button' },
            on: { click: () => void this.doLock() },
          },
          svgIcon('lock', 13),
          el('span', { text: '立即锁定' })
        )
      )
    );
  }

  private renderGeneratorPanel(): HTMLElement {
    const outEl = el('div', { className: 'vault-gen-output mono-strong', text: this.genValue });
    const lenValEl = el('span', { className: 'mini-badge is-accent', text: `${this.genOpts.length} 位` });

    const regen = () => {
      this.genValue = generateStrongPassword(this.genOpts);
      outEl.textContent = this.genValue;
    };

    const lenSlider = el('input', {
      className: 'vault-gen-slider',
      attrs: { type: 'range', min: '8', max: '48', value: String(this.genOpts.length) },
      on: {
        input: () => {
          this.genOpts.length = Number(lenSlider.value);
          lenValEl.textContent = `${this.genOpts.length} 位`;
          regen();
        },
      },
    }) as HTMLInputElement;

    const toggleOpt = (label: string, key: 'upper' | 'lower' | 'digits' | 'symbols') => {
      const cb = el('input', {
        attrs: { type: 'checkbox', checked: this.genOpts[key] },
        on: {
          change: () => {
            this.genOpts[key] = cb.checked;
            regen();
          },
        },
      }) as HTMLInputElement;
      return el('label', { className: 'vault-gen-toggle' }, cb, el('span', { text: label }));
    };

    return el(
      'div',
      { className: 'vault-tool-card' },
      el('h3', { className: 'vault-main-title', text: '强密码生成器' }),
      el('p', { className: 'card-desc', text: '纯本地密码学随机生成（Web Crypto API），不经过任何网络或模型。' }),
      el(
        'div',
        { className: 'vault-gen-preview-box' },
        outEl,
        el(
          'div',
          { className: 'inline-row' },
          el(
            'button',
            {
              className: 'btn btn-primary btn-sm',
              attrs: { type: 'button' },
              on: { click: () => void this.copyText(this.genValue, '随机强密码', true) },
            },
            svgIcon('copy', 13),
            el('span', { text: '复制密码' })
          ),
          el(
            'button',
            {
              className: 'btn btn-secondary btn-sm',
              attrs: { type: 'button' },
              on: { click: regen },
            },
            svgIcon('refresh', 13),
            el('span', { text: '重新生成' })
          )
        )
      ),
      el(
        'div',
        { className: 'vault-gen-row' },
        el('span', { className: 'vault-gen-label', text: '密码长度' }),
        lenSlider,
        lenValEl
      ),
      el(
        'div',
        { className: 'vault-gen-toggles' },
        toggleOpt('大写字母 (A-Z)', 'upper'),
        toggleOpt('小写字母 (a-z)', 'lower'),
        toggleOpt('数字 (0-9)', 'digits'),
        toggleOpt('特殊符号 (!@#$%)', 'symbols')
      )
    );
  }

  private renderImportPanel(): HTMLElement {
    let loadedEncContent = '';
    const encFileLabel = el('span', { className: 'muted-xs', text: '尚未选择 .enc 加密备份文件' });
    const encPwdInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'password',
        autocomplete: 'off',
        placeholder: '输入该 .enc 备份文件对应的主密码...',
      },
    }) as HTMLInputElement;

    const pickLocalEnc = async () => {
      if (isNativeMacApp()) {
        const picked = await nativePickFile([]);
        if (picked?.content) {
          loadedEncContent = picked.content;
          encFileLabel.textContent = `已加载：${picked.name}（${picked.content.length} 字节）`;
          this.store.pushToast('info', '已加载加密备份', `${picked.name}，请输入备份主密码并点击「解密恢复」`);
        }
        return;
      }
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.enc,.json';
      input.onchange = async () => {
        const file = input.files?.[0];
        if (!file) return;
        loadedEncContent = await file.text();
        encFileLabel.textContent = `已加载：${file.name}（${loadedEncContent.length} 字节）`;
        this.store.pushToast('info', '已加载加密备份', `${file.name}，请输入备份主密码并点击「解密恢复」`);
      };
      input.click();
    };

    const textarea = el('textarea', {
      className: 'text-input vault-import-area',
      attrs: {
        placeholder: '粘贴 Bitwarden 导出的未加密 JSON（文件 → 导出密码库 → .json），或点击上方「选择本地 JSON 文件」...',
      },
    }) as HTMLTextAreaElement;

    const pickLocalJson = async () => {
      if (isNativeMacApp()) {
        const picked = await nativePickFile(['json']);
        if (picked?.content) {
          textarea.value = picked.content;
          this.store.pushToast('info', '已加载导出文件', `${picked.name}，点击「开始导入」写入加密库`);
        }
        return;
      }
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.json,application/json';
      input.onchange = async () => {
        const file = input.files?.[0];
        if (!file) return;
        textarea.value = await file.text();
        this.store.pushToast('info', '已加载导出文件', `${file.name}，点击「开始导入」写入加密库`);
      };
      input.click();
    };

    return el(
      'div',
      { className: 'vault-import-stack' },
      el(
        'div',
        { className: 'vault-tool-card' },
        el('h3', { className: 'vault-main-title', text: '从 VeloVault 加密备份恢复 (.enc)' }),
        el('p', {
          className: 'card-desc',
          text: '选择之前导出的 AES-256-GCM 加密备份文件（.enc），输入对应主密码即可在本地解密并去重合并回当前密码库。',
        }),
        el(
          'div',
          { className: 'inline-row' },
          el(
            'button',
            {
              className: 'btn btn-secondary btn-sm',
              attrs: { type: 'button' },
              on: { click: () => void pickLocalEnc() },
            },
            svgIcon('folder', 13),
            el('span', { text: '选择 .enc 备份文件' })
          ),
          encFileLabel
        ),
        el(
          'div',
          { className: 'inline-form' },
          encPwdInput,
          el(
            'button',
            {
              className: 'btn btn-primary btn-sm',
              attrs: { type: 'button' },
              on: {
                click: async () => {
                  const ok = await this.doRestoreEncrypted(loadedEncContent, encPwdInput.value);
                  if (ok) encPwdInput.value = '';
                },
              },
            },
            svgIcon('check', 13),
            el('span', { text: '解密并恢复' })
          )
        )
      ),
      el(
        'div',
        { className: 'vault-tool-card' },
        el('h3', { className: 'vault-main-title', text: '从 Bitwarden 导入 (.json)' }),
        el('p', {
          className: 'card-desc',
          text: '不会读取你电脑上 Bitwarden 的运行数据；仅当你主动导出 .json 文件并在此导入时，才会将登录条目去重写入本地加密库。',
        }),
        el(
          'div',
          { className: 'inline-row' },
          el(
            'button',
            {
              className: 'btn btn-secondary btn-sm',
              attrs: { type: 'button' },
              on: { click: () => void pickLocalJson() },
            },
            svgIcon('folder', 13),
            el('span', { text: '选择本地 JSON 文件' })
          ),
          el(
            'button',
            {
              className: 'btn btn-primary btn-sm',
              attrs: { type: 'button' },
              on: { click: () => void this.doImport(textarea.value) },
            },
            svgIcon('check', 13),
            el('span', { text: '开始导入' })
          )
        ),
        textarea
      )
    );
  }

  private renderHealthPanel(): HTMLElement {
    const report = this.healthReport;
    if (!report) {
      return el(
        'div',
        { className: 'vault-tool-card' },
        el('h3', { className: 'vault-main-title', text: '本地密码安全体检' }),
        el('p', { className: 'card-desc', text: '正在本地分析密码强度、重复复用与二步验证配置...' })
      );
    }

    const scoreTone = report.score >= 85 ? 'is-ok' : report.score >= 60 ? 'is-warn' : 'is-danger';
    const scoreText = report.score >= 85 ? '安全状况良好' : report.score >= 60 ? '存在改进空间' : '存在高危隐患';

    const issueKindLabel: Record<string, string> = {
      weak_password: '弱密码',
      reused_password: '重复密码',
      missing_totp: '缺少 2FA',
      empty_password: '密码为空',
    };

    return el(
      'div',
      { className: 'vault-tool-card' },
      el(
        'div',
        { className: 'vault-health-banner' },
        el(
          'div',
          { className: `vault-health-score ${scoreTone}` },
          el('div', { className: 'vault-health-num', text: String(report.score) }),
          el('div', { className: 'vault-health-unit', text: '安全分' })
        ),
        el(
          'div',
          { className: 'vault-health-summary' },
          el(
            'div',
            { className: 'inline-row' },
            el('h3', { className: 'vault-main-title', text: scoreText }),
            el('span', { className: 'mini-badge is-muted', text: '100% 本地离线计算 · 零明文外发' })
          ),
          el(
            'div',
            { className: 'vault-health-metrics' },
            el('span', { className: `mini-badge ${report.weakCount > 0 ? 'is-danger' : 'is-ok'}`, text: `弱密码 ${report.weakCount}` }),
            el('span', { className: `mini-badge ${report.reusedCount > 0 ? 'is-danger' : 'is-ok'}`, text: `重复密码 ${report.reusedCount}` }),
            el('span', { className: `mini-badge ${report.missingTotpCount > 0 ? 'is-warn' : 'is-ok'}`, text: `高危缺 2FA ${report.missingTotpCount}` }),
            el('span', { className: 'mini-badge is-accent', text: `仅人用保护 ${report.agentBlockedCount}` })
          )
        ),
        el(
          'button',
          {
            className: 'btn btn-secondary btn-sm',
            attrs: { type: 'button' },
            on: { click: () => void this.refresh() },
          },
          svgIcon('refresh', 13),
          el('span', { text: '重新体检' })
        )
      ),
      report.issues.length === 0
        ? el(
            'div',
            { className: 'vs-empty-state' },
            el('div', { className: 'vs-empty-icon' }, svgIcon('check', 26)),
            el('h3', { className: 'vs-empty-title', text: '全部条目已通过本地安全体检' }),
            el('p', { className: 'vs-empty-desc', text: '未发现弱口令、跨站重复密码或高危缺 2FA 条目。' })
          )
        : el(
            'div',
            { className: 'vault-issue-list' },
            ...report.issues.map((issue) =>
              el(
                'div',
                { className: 'vault-issue-row' },
                el(
                  'div',
                  { className: 'vault-issue-main' },
                  el(
                    'div',
                    { className: 'inline-row' },
                    el('span', {
                      className: `mini-badge ${issue.severity === 'high' ? 'is-danger' : issue.severity === 'medium' ? 'is-warn' : 'is-muted'}`,
                      text: issueKindLabel[issue.kind] || issue.kind,
                    }),
                    el('strong', { text: issue.title }),
                    issue.username ? el('span', { className: 'muted-xs', text: issue.username }) : null
                  ),
                  el('div', { className: 'vault-issue-detail', text: issue.detail })
                ),
                el(
                  'button',
                  {
                    className: 'btn btn-secondary btn-xs',
                    attrs: { type: 'button' },
                    on: {
                      click: () => {
                        this.activeSection = 'all';
                        this.editingId = issue.entryId;
                        this.editorOpen = true;
                        this.render();
                      },
                    },
                  },
                  svgIcon('edit', 12),
                  el('span', { text: '立即修改' })
                )
              )
            )
          )
    );
  }

  private renderAuditPanel(): HTMLElement {
    const actorLabels: Record<string, string> = {
      agent: 'Agent',
      human: '人工',
      system: '系统',
    };

    const guards = [
      {
        title: '1. 元数据隔离（模型零接触明文）',
        desc: 'Agent 调用 vault_lookup 只能拿到标题、账号与绑定域名，密码和 TOTP 明文永不进入提示词或聊天日志。',
      },
      {
        title: '2. 守护进程盲填 + 观战打码',
        desc: '登录填表由本机 daemon 直接向浏览器内核注入，触发盲填时实时画面自动遮罩，防止视觉模型或录屏截获。',
      },
      {
        title: '3. 防钓鱼域名白名单 + 放行二次复检',
        desc: '盲填前严格校验当前页面域名，跨站或跳转伪造站点立即阻断；高危条目强制暂停等待人工点击「本次放行」。',
      },
      {
        title: '4. 环境变量脱敏 + 逐条权限开关',
        desc: 'API Key 仅注入子进程环境变量，stdout/stderr 自动擦除原文、Base64 与 URL 编码；「仅人用」条目对 Agent 完全不可见。',
      },
    ];

    return el(
      'div',
      { className: 'vault-tool-card' },
      el(
        'div',
        { className: 'card-head' },
        el('h3', { className: 'vault-main-title', text: 'Agent 零外泄防护与安全审计日志' }),
        el(
          'button',
          {
            className: 'btn btn-secondary btn-sm',
            attrs: { type: 'button' },
            on: { click: () => void this.refresh() },
          },
          svgIcon('refresh', 13),
          el('span', { text: '刷新日志' })
        )
      ),
      el(
        'div',
        { className: 'vault-guard-grid' },
        ...guards.map((g) =>
          el(
            'div',
            { className: 'vault-guard-card' },
            el('div', { className: 'vault-guard-title', text: g.title }),
            el('div', { className: 'vault-guard-desc', text: g.desc })
          )
        )
      ),
      this.auditEvents.length === 0
        ? el(
            'div',
            { className: 'vs-empty-state' },
            el('div', { className: 'vs-empty-icon' }, svgIcon('activity', 24)),
            el('h3', { className: 'vs-empty-title', text: '暂无安全审计记录' }),
            el('p', { className: 'vs-empty-desc', text: '解锁、人工查看、Agent 检索/盲填、防钓鱼拦截和全量导出都会在此留痕（绝不记录明文）。' })
          )
        : el(
            'div',
            { className: 'vault-audit-list' },
            ...this.auditEvents.map((ev) => {
              const spec = AUDIT_ACTION_LABELS[ev.action] || { label: ev.action, cls: 'is-muted' };
              return el(
                'div',
                { className: 'vault-audit-row' },
                el('span', { className: 'vault-audit-time', text: formatAuditTime(ev.ts) }),
                el('span', { className: `mini-badge ${ev.actor === 'agent' ? 'is-accent' : 'is-muted'}`, text: actorLabels[ev.actor] || ev.actor }),
                el('span', { className: `mini-badge ${spec.cls}`, text: spec.label }),
                el('span', { className: 'vault-audit-detail', text: ev.detail })
              );
            })
          )
    );
  }

  private renderExportPanel(): HTMLElement {
    let showPwd = false;
    const pwdInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'password',
        autocomplete: 'current-password',
        placeholder: '输入 VeloVault 主密码以确认身份...',
      },
    }) as HTMLInputElement;

    const eyeBtn = el(
      'button',
      {
        className: 'btn btn-ghost btn-sm',
        attrs: { type: 'button', title: '显示 / 隐藏密码' },
        on: {
          click: () => {
            showPwd = !showPwd;
            pwdInput.type = showPwd ? 'text' : 'password';
          },
        },
      },
      svgIcon('eye', 14)
    );

    const formatOption = (
      fmt: VaultExportFormat,
      title: string,
      badge: string,
      desc: string
    ) =>
      el(
        'button',
        {
          className: `vault-export-format-card${this.exportFormat === fmt ? ' is-selected' : ''}`,
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.exportFormat = fmt;
              this.render();
            },
          },
        },
        el(
          'div',
          { className: 'inline-row' },
          el('strong', { text: title }),
          el('span', { className: `mini-badge ${fmt === 'encrypted-backup' ? 'is-ok' : 'is-warn'}`, text: badge })
        ),
        el('div', { className: 'vault-guard-desc', text: desc })
      );

    const runExport = async () => {
      const pwd = pwdInput.value;
      const ok = await this.doDualFactorExport(pwd);
      if (ok) {
        pwdInput.value = '';
      }
    };

    pwdInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.isComposing) {
        ev.preventDefault();
        void runExport();
      }
    });

    return el(
      'div',
      { className: 'vault-tool-card' },
      el('h3', { className: 'vault-main-title', text: '安全导出全部密码' }),
      el('p', {
        className: 'card-desc',
        text: isNativeMacApp()
          ? '高敏操作采用双重验证：必须同时通过「VeloVault 主密码」与「Mac Touch ID 指纹 / 系统密码」校验，导出文件将自动设为 0600 仅本机用户可读权限。'
          : '导出前必须重新校验 VeloVault 主密码；如需 Mac Touch ID 指纹双因素保护，请在桌面端 VeloSwarm.app 中执行导出。',
      }),
      el(
        'div',
        { className: 'vault-export-formats' },
        formatOption(
          'encrypted-backup',
          'AES-256-GCM 加密备份 (.enc)',
          '最安全 · 推荐',
          '纯密文归档，外泄也无法破解；后续可在「导入与恢复」页用主密码一键解密还原。'
        ),
        formatOption(
          'csv',
          'Excel / Chrome 通用表格 (.csv)',
          '明文慎存',
          '带 UTF-8 BOM 防乱码，可直接用 Excel / Numbers 查看或导入 Chrome / Apple 密码；用完请立刻彻底删除。'
        ),
        formatOption(
          'bitwarden-json',
          'Bitwarden 兼容明文 JSON (.json)',
          '明文慎存',
          '标准 Bitwarden 迁移格式，含完整多域名与备注结构；迁移完毕请及时清理明文文件。'
        )
      ),
      el(
        'div',
        { className: 'vault-export-verify-box' },
        el(
          'div',
          { className: 'inline-row' },
          svgIcon('shield', 15),
          el('strong', { text: isNativeMacApp() ? '双因素验证：主密码 + Mac 指纹 / 系统密码' : '验证 VeloVault 主密码' }),
          el('span', { className: 'mini-badge is-accent', text: `待导出 ${this.entries.length} 条` })
        ),
        el('div', { className: 'inline-form' }, pwdInput, eyeBtn),
        el(
          'div',
          { className: 'inline-row' },
          el(
            'button',
            {
              className: 'btn btn-primary btn-sm',
              attrs: { type: 'button', disabled: this.exporting || this.entries.length === 0 },
              on: { click: () => void runExport() },
            },
            svgIcon('download', 13),
            el('span', {
              text: this.exporting
                ? '正在验证并导出...'
                : isNativeMacApp()
                  ? '验证指纹并导出密码库'
                  : '验证主密码并导出',
            })
          )
        )
      )
    );
  }

  private renderEditorDrawer(): HTMLElement {
    const editing = this.editingId
      ? this.entries.find((e) => e.entryId === this.editingId) || null
      : null;
    const initialCategory: VaultEntryUpsertRequest['category'] =
      editing?.category || (this.activeSection === 'api_key' ? 'api_key' : 'web');

    const titleInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        placeholder: initialCategory === 'api_key' ? '密钥名称（如 DeepSeek 主力 / OpenAI 个人 / 电信 Key1）' : '名称（如 GitHub / 阿里云 / 12306）',
        value: editing?.title || '',
      },
    }) as HTMLInputElement;
    const categorySelect = el(
      'select',
      { className: 'select-input' },
      ...(['web', 'app', 'api_key', 'note'] as const).map((c) =>
        el('option', { attrs: { value: c, selected: initialCategory === c }, text: CATEGORY_LABELS[c] })
      )
    ) as HTMLSelectElement;

    const providerSelect = el(
      'select',
      { className: 'select-input' },
      ...API_PROVIDER_PRESETS.map((p) =>
        el('option', {
          attrs: { value: p.id, selected: (editing?.apiProvider || 'openai') === p.id },
          text: `厂商：${p.label}`,
        })
      )
    ) as HTMLSelectElement;
    const protocolSelect = el(
      'select',
      { className: 'select-input' },
      ...(
        [
          { id: 'openai', label: '协议：OpenAI 兼容' },
          { id: 'anthropic', label: '协议：Anthropic' },
          { id: 'gemini', label: '协议：Google Gemini' },
        ] as const
      ).map((p) =>
        el('option', {
          attrs: { value: p.id, selected: (editing?.apiProtocol || 'openai') === p.id },
          text: p.label,
        })
      )
    ) as HTMLSelectElement;
    const defaultPreset = API_PROVIDER_PRESETS.find((p) => p.id === (editing?.apiProvider || 'openai'));
    const apiBaseUrlInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        placeholder: 'API Base URL（如 https://api.openai.com/v1）',
        value: editing?.apiBaseUrl || (initialCategory === 'api_key' ? defaultPreset?.baseUrl || '' : ''),
      },
    }) as HTMLInputElement;
    const apiModelInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        placeholder: '默认 / 测试模型（可选，如 gpt-4o-mini / deepseek-chat）',
        value: editing?.apiModel || (initialCategory === 'api_key' ? defaultPreset?.defaultModel || '' : ''),
      },
    }) as HTMLInputElement;

    const domainsInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        placeholder: '绑定域名（逗号分隔，用于防钓鱼匹配，如 github.com）',
        value: editing && editing.domains.length > 0 ? editing.domains.join(', ') : '',
      },
    }) as HTMLInputElement;
    const usernameInput = el('input', {
      className: 'text-input',
      attrs: { type: 'text', placeholder: '用户名 / 邮箱 / 账号', value: editing?.username || '' },
    }) as HTMLInputElement;
    const passwordInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'password',
        placeholder: editing
          ? '留空保持原密钥 / 密码不变'
          : initialCategory === 'api_key'
            ? 'AI API Key（如 sk-...，本地 AES-256-GCM 加密存储）'
            : '密码（本地加密存储，盲填时模型不可见）',
        value: '',
      },
    }) as HTMLInputElement;
    const totpInput = el('input', {
      className: 'text-input',
      attrs: { type: 'text', placeholder: 'TOTP 二步验证密钥（Base32，可选）', value: '' },
    }) as HTMLInputElement;
    const riskSelect = el(
      'select',
      { className: 'select-input' },
      ...(['normal', 'low', 'high'] as VaultRiskLevel[]).map((r) =>
        el('option', { attrs: { value: r, selected: (editing?.riskLevel || 'normal') === r }, text: `风险：${RISK_LABELS[r]}` })
      )
    ) as HTMLSelectElement;
    const defaultAgentAccess: VaultAgentAccessPolicy =
      editing?.agentAccess || (editing?.riskLevel === 'high' ? 'ask' : 'allow');
    const agentAccessSelect = el(
      'select',
      { className: 'select-input' },
      ...(['allow', 'ask', 'deny'] as VaultAgentAccessPolicy[]).map((p) =>
        el('option', { attrs: { value: p, selected: defaultAgentAccess === p }, text: `权限：${AGENT_ACCESS_LABELS[p]}` })
      )
    ) as HTMLSelectElement;
    const notesInput = el('input', {
      className: 'text-input',
      attrs: { type: 'text', placeholder: '备注（如账号归属、充值记录、限额说明等，可选）', value: editing?.notes || '' },
    }) as HTMLInputElement;

    const genBtn = el(
      'button',
      {
        className: 'btn btn-secondary btn-sm',
        attrs: { type: 'button', title: '生成 20 位强密码并填入' },
        on: {
          click: () => {
            const pwd = generateStrongPassword(this.genOpts);
            passwordInput.value = pwd;
            passwordInput.type = 'text';
          },
        },
      },
      svgIcon('refresh', 12),
      el('span', { text: '生成' })
    );
    const saveVerifyBtn = el(
      'button',
      {
        className: 'btn btn-primary btn-sm',
        attrs: { type: 'button' },
        on: { click: () => submit(true) },
      },
      svgIcon('activity', 13),
      el('span', { text: '保存并立即验证存活' })
    );
    const saveOnlyBtn = el(
      'button',
      {
        className: 'btn btn-primary btn-sm',
        attrs: { type: 'button' },
        on: { click: () => submit(false) },
      },
      svgIcon('check', 13),
      el('span', { text: editing ? '保存修改' : '保存到密码库' })
    );

    const applyCategoryFields = () => {
      const isApi = categorySelect.value === 'api_key';
      providerSelect.classList.toggle('hidden', !isApi);
      protocolSelect.classList.toggle('hidden', !isApi);
      apiBaseUrlInput.classList.toggle('hidden', !isApi);
      apiModelInput.classList.toggle('hidden', !isApi);
      usernameInput.classList.toggle('hidden', isApi);
      domainsInput.classList.toggle('hidden', isApi);
      totpInput.classList.toggle('hidden', isApi);
      genBtn.classList.toggle('hidden', isApi);
      saveVerifyBtn.classList.toggle('hidden', !isApi);
      saveOnlyBtn.className = isApi ? 'btn btn-secondary btn-sm' : 'btn btn-primary btn-sm';
      titleInput.placeholder = isApi
        ? '密钥名称（如 DeepSeek 主力 / OpenAI 个人 / 电信 Key1）'
        : '名称（如 GitHub / 阿里云 / 12306）';
      passwordInput.placeholder = editing
        ? '留空保持原密钥 / 密码不变'
        : isApi
          ? 'AI API Key（如 sk-...，本地 AES-256-GCM 加密存储）'
          : '密码（本地加密存储，盲填时模型不可见）';
    };

    providerSelect.addEventListener('change', () => {
      const preset = API_PROVIDER_PRESETS.find((p) => p.id === providerSelect.value);
      if (!preset) return;
      if (preset.baseUrl) apiBaseUrlInput.value = preset.baseUrl;
      protocolSelect.value = preset.protocol;
      if (preset.defaultModel) apiModelInput.value = preset.defaultModel;
      if (!editing && !titleInput.value.trim() && preset.id !== 'custom') {
        titleInput.value = `${preset.label} API Key`;
      }
    });
    categorySelect.addEventListener('change', () => {
      applyCategoryFields();
      if (categorySelect.value === 'api_key' && !apiBaseUrlInput.value.trim()) {
        const preset = API_PROVIDER_PRESETS.find((p) => p.id === providerSelect.value);
        if (preset?.baseUrl) apiBaseUrlInput.value = preset.baseUrl;
        if (preset?.defaultModel && !apiModelInput.value.trim()) apiModelInput.value = preset.defaultModel;
      }
    });
    applyCategoryFields();

    const submit = (verifyAfterSave = false) => {
      const isApi = categorySelect.value === 'api_key';
      const domains = domainsInput.value
        .split(/[,，\s]+/)
        .map((d) => d.trim().toLowerCase())
        .filter(Boolean);
      const body: VaultEntryUpsertRequest = {
        title: titleInput.value.trim(),
        category: categorySelect.value as VaultEntryUpsertRequest['category'],
        domains: isApi ? [] : domains,
        username: isApi ? apiModelInput.value.trim() : usernameInput.value,
        password: passwordInput.value || undefined,
        totpSecret: isApi ? undefined : totpInput.value.trim() || undefined,
        riskLevel: riskSelect.value as VaultRiskLevel,
        agentAccess: agentAccessSelect.value as VaultAgentAccessPolicy,
        apiProvider: isApi ? providerSelect.value : undefined,
        apiBaseUrl: isApi ? apiBaseUrlInput.value.trim() : undefined,
        apiProtocol: isApi ? (protocolSelect.value as VaultApiProtocol) : undefined,
        apiModel: isApi ? apiModelInput.value.trim() || undefined : undefined,
        notes: notesInput.value || undefined,
      };
      if (!body.title) {
        this.store.pushToast('error', '名称必填', '请填写凭据名称');
        return;
      }
      if (isApi && !editing && !passwordInput.value.trim()) {
        this.store.pushToast('error', 'API Key 必填', '请粘贴需要加密保存的 AI API Key');
        return;
      }
      void this.saveEntry(body, verifyAfterSave);
    };

    return el(
      'div',
      { className: 'vault-editor-panel' },
      el(
        'div',
        { className: 'card-head' },
        el(
          'div',
          { className: 'card-title' },
          svgIcon('edit', 15),
          el('span', {
            text: editing
              ? `编辑 · ${editing.title}`
              : initialCategory === 'api_key'
                ? '新增 AI API 密钥'
                : '新增密码条目',
          })
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.editorOpen = false;
                this.editingId = null;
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
        { className: 'vault-form-grid' },
        titleInput,
        categorySelect,
        providerSelect,
        protocolSelect,
        apiBaseUrlInput,
        apiModelInput,
        usernameInput,
        el('div', { className: 'inline-form' }, passwordInput, genBtn),
        domainsInput,
        totpInput,
        riskSelect,
        agentAccessSelect,
        notesInput
      ),
      el(
        'div',
        { className: 'vault-editor-foot' },
        saveVerifyBtn,
        saveOnlyBtn
      )
    );
  }

  private renderEntryRow(entry: VaultEntryMeta): HTMLElement {
    const isExpanded = this.revealId === entry.entryId;
    const revealData = isExpanded ? this.revealData : null;
    const initial = (entry.title || '?').trim().slice(0, 1).toUpperCase();
    const primaryDomain = (entry.domains || []).find((d) => Boolean(String(d || '').trim())) || '';
    const avatarBg = siteAvatarAccent(primaryDomain || entry.title);
    const accessPolicy: VaultAgentAccessPolicy =
      entry.agentAccess || (entry.riskLevel === 'high' ? 'ask' : 'allow');

    const fallbackGlyph =
      entry.category === 'web' && !/^[A-Za-z0-9]/.test(initial)
        ? svgIcon('globe', 15)
        : el('span', { text: initial });
    const fallbackWrap = el('span', { className: 'vault-bw-avatar-fallback' }, fallbackGlyph);
    const avatarEl = el(
      'div',
      { className: 'vault-bw-avatar', attrs: { style: `background:${avatarBg}` } },
      fallbackWrap
    );
    if (primaryDomain) {
      const favImg = el('img', {
        className: 'vault-bw-favicon',
        attrs: {
          src: this.api.getVaultFaviconUrl(primaryDomain),
          alt: '',
          loading: 'lazy',
        },
        on: {
          load: () => {
            if ((favImg as HTMLImageElement).naturalWidth > 0) {
              avatarEl.classList.add('has-favicon');
            }
          },
          error: () => {
            favImg.remove();
          },
        },
      });
      avatarEl.appendChild(favImg);
    }

    const policySelect = el(
      'select',
      {
        className: `vault-access-select ${agentAccessBadgeClass(accessPolicy)}`,
        attrs: {
          title: `选择该凭据的 Agent 使用权限（当前：${AGENT_ACCESS_LABELS[accessPolicy]}）`,
          'aria-label': 'Agent 使用权限',
        },
        on: {
          click: (ev) => ev.stopPropagation(),
          mousedown: (ev) => ev.stopPropagation(),
          change: (ev) => {
            ev.stopPropagation();
            const next = policySelect.value as VaultAgentAccessPolicy;
            void this.setAgentAccess(entry, next);
          },
        },
      },
      ...(['allow', 'ask', 'deny'] as VaultAgentAccessPolicy[]).map((p) =>
        el('option', {
          attrs: { value: p, selected: accessPolicy === p },
          text: AGENT_ACCESS_SHORT[p],
        })
      )
    ) as HTMLSelectElement;

    const isApiKey = entry.category === 'api_key';
    const isVerifyingKey = this.verifyingKeyIds.has(entry.entryId);
    const checkMeta = isApiKey ? apiKeyCheckBadgeMeta(entry.apiKeyCheck) : null;

    const row = el(
      'div',
      {
        className: `vault-bw-row${entry.riskLevel === 'high' || accessPolicy === 'deny' ? ' is-high' : ''}${isExpanded ? ' is-expanded' : ''}`,
      },
      el(
        'div',
        {
          className: 'vault-bw-row-top',
          on: { click: () => void this.toggleRevealRow(entry) },
        },
        el(
          'div',
          { className: 'vault-bw-col-name' },
          avatarEl,
          el(
            'div',
            { className: 'vault-bw-name-meta' },
            el('div', { className: 'vault-bw-title', text: entry.title }),
            el('div', {
              className: 'vault-bw-sub',
              text: isApiKey
                ? [providerPresetLabel(entry.apiProvider), entry.apiModel || entry.apiBaseUrl || primaryDomain].filter(Boolean).join(' · ')
                : entry.username || (primaryDomain || CATEGORY_LABELS[entry.category] || entry.category),
            })
          )
        ),
        el(
          'div',
          { className: 'vault-bw-col-folder' },
          isApiKey && checkMeta
            ? el('span', {
                className: `mini-badge ${isVerifyingKey ? 'is-accent' : checkMeta.cls}`,
                text: isVerifyingKey ? '验证中...' : checkMeta.label,
                title: checkMeta.title,
              })
            : el('span', { className: 'mini-badge is-muted', text: CATEGORY_LABELS[entry.category] || entry.category }),
          isApiKey && entry.apiKeyCheck?.balanceNote
            ? el('span', {
                className: 'mini-badge is-accent',
                text: entry.apiKeyCheck.balanceNote,
              })
            : null,
          isApiKey
            ? entry.apiBaseUrl
              ? el('span', { className: 'vault-bw-domain', text: entry.apiBaseUrl, title: entry.apiBaseUrl })
              : null
            : entry.domains.length > 0
              ? el('span', { className: 'vault-bw-domain', text: formatDomains(entry.domains), title: formatDomains(entry.domains) })
              : null
        ),
        el(
          'div',
          { className: 'vault-bw-col-risk' },
          el(
            'div',
            { className: 'vault-access-select-wrap' },
            policySelect,
            el('span', { className: 'vault-access-caret' }, svgIcon('chevronDown', 11))
          )
        ),
        el(
          'div',
          { className: 'vault-bw-col-actions' },
          entry.hasTotp
            ? el('span', { attrs: { 'data-totp-entry': entry.entryId } })
            : null,
          isApiKey
            ? el(
                'button',
                {
                  className: 'btn btn-secondary btn-xs vault-copy-btn',
                  attrs: { type: 'button', disabled: isVerifyingKey, title: '零费用探测该 AI API Key 是否存活及可用模型数' },
                  on: {
                    click: (ev) => {
                      ev.stopPropagation();
                      void this.verifySingleApiKey(entry.entryId, entry.title, false);
                    },
                  },
                },
                svgIcon('activity', 12),
                el('span', { text: isVerifyingKey ? '验证中' : '验证存活' })
              )
            : entry.username
              ? el(
                  'button',
                  {
                    className: 'btn btn-secondary btn-xs vault-copy-btn',
                    attrs: { type: 'button', title: '点击复制账号到剪贴板' },
                    on: {
                      click: (ev) => {
                        ev.stopPropagation();
                        void this.copySecretDirect(entry, 'username');
                      },
                    },
                  },
                  svgIcon('copy', 12),
                  el('span', { text: '账号' })
                )
              : null,
          entry.hasPassword
            ? el(
                'button',
                {
                  className: 'btn btn-secondary btn-xs vault-copy-btn',
                  attrs: {
                    type: 'button',
                    title: isApiKey
                      ? '直接复制 API Key 到剪贴板（30 秒后自动清空）'
                      : '直接复制密码到剪贴板（30 秒后自动清空，不显示明文）',
                  },
                  on: {
                    click: (ev) => {
                      ev.stopPropagation();
                      void this.copySecretDirect(entry, 'password');
                    },
                  },
                },
                svgIcon('copy', 12),
                el('span', { text: isApiKey ? 'Key' : '密码' })
              )
            : null,
          el(
            'button',
            {
              className: 'btn btn-ghost btn-icon-xs',
              attrs: { type: 'button', title: '展开 / 收起详情' },
              on: {
                click: (ev) => {
                  ev.stopPropagation();
                  void this.toggleRevealRow(entry);
                },
              },
            },
            svgIcon('eye', 13)
          ),
          el(
            'button',
            {
              className: 'btn btn-ghost btn-icon-xs',
              attrs: { type: 'button', title: '编辑' },
              on: {
                click: (ev) => {
                  ev.stopPropagation();
                  this.editingId = entry.entryId;
                  this.editorOpen = true;
                  this.render();
                },
              },
            },
            svgIcon('edit', 13)
          ),
          this.pendingDeleteId === entry.entryId
            ? el(
                'span',
                {
                  className: 'vault-delete-confirm',
                  on: { click: (ev) => ev.stopPropagation() },
                },
                el(
                  'button',
                  {
                    className: 'btn btn-danger btn-xs',
                    attrs: { type: 'button', title: `确认永久删除「${entry.title}」` },
                    on: {
                      click: (ev) => {
                        ev.stopPropagation();
                        void this.removeEntry(entry.entryId, entry.title);
                      },
                    },
                  },
                  el('span', { text: '确认删除' })
                ),
                el(
                  'button',
                  {
                    className: 'btn btn-ghost btn-xs',
                    attrs: { type: 'button', title: '取消删除' },
                    on: {
                      click: (ev) => {
                        ev.stopPropagation();
                        this.clearPendingDelete();
                        this.renderTableOnly();
                      },
                    },
                  },
                  el('span', { text: '取消' })
                )
              )
            : el(
                'button',
                {
                  className: 'btn btn-ghost btn-icon-xs',
                  attrs: { type: 'button', title: '删除（需二次确认）' },
                  on: {
                    click: (ev) => {
                      ev.stopPropagation();
                      this.armDeleteConfirm(entry.entryId);
                    },
                  },
                },
                svgIcon('trash', 13)
              )
        )
      )
    );

    if (isExpanded && revealData) {
      row.appendChild(
        el(
          'div',
          { className: 'vault-bw-detail' },
          el(
            'div',
            { className: 'vault-reveal-line' },
            el('span', { className: 'vault-detail-k', text: '账号' }),
            el('span', { className: 'mono-strong', text: revealData.username || '（空）' }),
            revealData.username
              ? el(
                  'button',
                  {
                    className: 'btn btn-ghost btn-xs',
                    attrs: { type: 'button' },
                    on: { click: () => void this.copyText(revealData.username, '账号') },
                  },
                  svgIcon('copy', 12),
                  el('span', { text: '复制' })
                )
              : null
          ),
          el(
            'div',
            { className: 'vault-reveal-line' },
            el('span', { className: 'vault-detail-k', text: '密码' }),
            el('span', {
              className: 'mono-strong',
              text: revealData.password
                ? this.revealPasswordVisible
                  ? revealData.password
                  : '••••••••••••'
                : '（空）',
            }),
            revealData.password
              ? el(
                  'button',
                  {
                    className: 'btn btn-ghost btn-xs',
                    attrs: { type: 'button' },
                    on: {
                      click: () => {
                        this.revealPasswordVisible = !this.revealPasswordVisible;
                        this.renderTableOnly();
                      },
                    },
                  },
                  svgIcon('eye', 12),
                  el('span', { text: this.revealPasswordVisible ? '隐藏' : '显示' })
                )
              : null,
            revealData.password
              ? el(
                  'button',
                  {
                    className: 'btn btn-ghost btn-xs',
                    attrs: { type: 'button' },
                    on: { click: () => void this.copyText(revealData.password, '密码', true) },
                  },
                  svgIcon('copy', 12),
                  el('span', { text: '复制' })
                )
              : null
          ),
          revealData.domains.length > 0
            ? el(
                'div',
                { className: 'vault-reveal-line' },
                el('span', { className: 'vault-detail-k', text: '绑定域名' }),
                el('span', { text: revealData.domains.join(', ') })
              )
            : null,
          revealData.notes
            ? el(
                'div',
                { className: 'vault-reveal-line' },
                el('span', { className: 'vault-detail-k', text: '备注' }),
                el('span', { text: revealData.notes })
              )
            : null,
          isApiKey
            ? el(
                'div',
                { className: 'vault-apikey-detail-box' },
                el(
                  'div',
                  { className: 'vault-reveal-line' },
                  el('span', { className: 'vault-detail-k', text: '接口地址' }),
                  el('span', { className: 'mono', text: revealData.apiBaseUrl || '未填写（请编辑设置）' }),
                  revealData.apiProtocol
                    ? el('span', { className: 'mini-badge is-muted', text: revealData.apiProtocol.toUpperCase() })
                    : null
                ),
                revealData.apiModel
                  ? el(
                      'div',
                      { className: 'vault-reveal-line' },
                      el('span', { className: 'vault-detail-k', text: '测试模型' }),
                      el('span', { className: 'mono', text: revealData.apiModel })
                    )
                  : null,
                revealData.apiKeyCheck
                  ? el(
                      'div',
                      { className: 'vault-reveal-line' },
                      el('span', { className: 'vault-detail-k', text: '存活诊断' }),
                      el('span', {
                        className: `mini-badge ${apiKeyCheckBadgeMeta(revealData.apiKeyCheck).cls}`,
                        text: apiKeyCheckBadgeMeta(revealData.apiKeyCheck).label,
                      }),
                      el('span', { text: revealData.apiKeyCheck.detail }),
                      el('span', {
                        className: 'muted-xs',
                        text: `(${formatAuditTime(revealData.apiKeyCheck.checkedAt)})`,
                      })
                    )
                  : null,
                revealData.apiKeyCheck?.sampleModels && revealData.apiKeyCheck.sampleModels.length > 0
                  ? el(
                      'div',
                      { className: 'vault-reveal-line vault-apikey-models-row' },
                      el('span', { className: 'vault-detail-k', text: '可用模型' }),
                      el(
                        'div',
                        { className: 'vault-apikey-model-chips' },
                        ...revealData.apiKeyCheck.sampleModels.map((m) =>
                          el('button', {
                            className: 'vault-model-chip',
                            text: m,
                            attrs: { type: 'button', title: '点击复制模型 ID' },
                            on: { click: () => void this.copyText(m, '模型 ID') },
                          })
                        )
                      )
                    )
                  : null,
                el(
                  'div',
                  { className: 'vault-apikey-detail-actions' },
                  el(
                    'button',
                    {
                      className: 'btn btn-secondary btn-xs',
                      attrs: {
                        type: 'button',
                        disabled: isVerifyingKey,
                        title: '发送 1 token 极简对话请求验证真实推理可用性（适合禁用 /models 的中转站）',
                      },
                      on: { click: () => void this.verifySingleApiKey(entry.entryId, entry.title, true) },
                    },
                    svgIcon('activity', 12),
                    el('span', { text: isVerifyingKey ? '验证中...' : '深度验证 (1 token)' })
                  ),
                  el(
                    'button',
                    {
                      className: 'btn btn-secondary btn-xs',
                      attrs: { type: 'button', title: `将该 Key 一键加入${t('nav.modelGateway')}默认路由池供 Agent 使用` },
                      on: { click: () => void this.pushKeyToModelGateway(entry) },
                    },
                    svgIcon('sync', 12),
                    el('span', { text: `推送到${t('nav.modelGateway')}` })
                  )
                )
              )
            : null
        )
      );
    }

    return row;
  }

  private renderTableOnly(): void {
    const host = this.tableHostEl;
    if (!host) return;
    const list = this.getFilteredEntries();
    if (list.length === 0) {
      replaceContent(
        host,
        el(
          'div',
          { className: 'vs-empty-state' },
          el('div', { className: 'vs-empty-icon' }, svgIcon('key', 26)),
          el('h3', {
            className: 'vs-empty-title',
            text: this.query
              ? getLocale() === 'en-US'
                ? `No entries matching "${this.query}"`
                : `未找到包含「${this.query}」的条目`
              : getLocale() === 'en-US'
                ? 'No credentials in this category yet'
                : '当前分类还没有密码条目',
          }),
          el('p', {
            className: 'vs-empty-desc',
            text:
              getLocale() === 'en-US'
                ? 'Add a local encrypted credential or import an existing Bitwarden export.'
                : '添加一条本地加密凭据，或通过左侧「导入」载入已有密码库文件。',
          }),
          !this.query
            ? el(
                'div',
                { className: 'vs-empty-actions' },
                el(
                  'button',
                  {
                    className: 'btn btn-primary btn-sm',
                    attrs: { type: 'button' },
                    on: {
                      click: () => {
                        this.editingId = null;
                        this.editorOpen = true;
                        this.render();
                      },
                    },
                  },
                  svgIcon('plus', 13),
                  el('span', { text: getLocale() === 'en-US' ? 'Add Credential' : '添加密码条目' })
                )
              )
            : null
        )
      );
      return;
    }
    replaceContent(host, ...list.map((entry) => this.renderEntryRow(entry)));
    this.renderTotpBadges();
  }

  private render(): void {
    this.stopTotpTimer();
    const st = this.status;
    if (!st && !this.loading && this.loadError) {
      this.tableHostEl = null;
      this.searchInputEl = null;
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
    if (!st?.unlocked) {
      this.tableHostEl = null;
      this.searchInputEl = null;
      replaceContent(this.root, this.renderLockedGate());
      return;
    }

    const sectionTitles: Record<VaultNavSection, string> = {
      all: '我的密码库',
      web: '网站登录',
      app: '应用账号',
      api_key: 'API 密钥',
      note: '安全笔记',
      high_risk: '用前确认条目',
      health: '本地密码体检',
      audit: '安全审计日志',
      generator: '密码生成器',
      import: '导入与恢复',
      export: '导出密码库',
    };

    let mainContent: HTMLElement;
    if (this.activeSection === 'generator') {
      this.tableHostEl = null;
      mainContent = this.renderGeneratorPanel();
    } else if (this.activeSection === 'import') {
      this.tableHostEl = null;
      mainContent = this.renderImportPanel();
    } else if (this.activeSection === 'export') {
      this.tableHostEl = null;
      mainContent = this.renderExportPanel();
    } else if (this.activeSection === 'health') {
      this.tableHostEl = null;
      mainContent = this.renderHealthPanel();
    } else if (this.activeSection === 'audit') {
      this.tableHostEl = null;
      mainContent = this.renderAuditPanel();
    } else {
      const searchInput = el('input', {
        className: 'vault-bw-search-input',
        attrs: { type: 'text', placeholder: '搜索名称、账号、域名...', value: this.query },
        on: {
          input: () => {
            this.query = searchInput.value;
            this.renderTableOnly();
          },
        },
      }) as HTMLInputElement;
      this.searchInputEl = searchInput;

      const tableBody = el('div', { className: 'vault-bw-table-body' });
      this.tableHostEl = tableBody;

      const apiKeySummaryBar =
        this.activeSection === 'api_key' ? this.renderApiKeyMonitorBar() : null;

      mainContent = el(
        'div',
        { className: 'vault-bw-sheet' },
        apiKeySummaryBar,
        el(
          'div',
          { className: 'vault-bw-toolbar' },
          el(
            'div',
            { className: 'vault-bw-search-box' },
            svgIcon('search', 14),
            searchInput,
            this.query
              ? el('button', {
                  className: 'btn btn-ghost btn-icon-xs',
                  attrs: { type: 'button', title: '清空搜索' },
                  on: {
                    click: () => {
                      this.query = '';
                      searchInput.value = '';
                      this.renderTableOnly();
                    },
                  },
                }, svgIcon('close', 12))
              : el('span', { className: 'vault-kbd-hint', text: '⌘F' })
          ),
          el(
            'button',
            {
              className: 'btn btn-secondary btn-sm',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.activeSection = 'import';
                  this.render();
                },
              },
            },
            svgIcon('sync', 13),
            el('span', { text: '导入' })
          ),
          el(
            'button',
            {
              className: 'btn btn-primary btn-sm',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.editingId = null;
                  this.editorOpen = !this.editorOpen;
                  this.render();
                },
              },
            },
            svgIcon('plus', 13),
            el('span', { text: '添加' })
          )
        ),
        this.editorOpen ? this.renderEditorDrawer() : null,
        el(
          'div',
          { className: 'vault-bw-table-head' },
          el(
            'button',
            {
              className: 'vault-bw-sort-btn vault-bw-col-name',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.sortAsc = !this.sortAsc;
                  this.render();
                },
              },
            },
            el('span', { text: `名称 ${this.sortAsc ? '↑' : '↓'}` })
          ),
          el('div', { className: 'vault-bw-col-folder', text: this.activeSection === 'api_key' ? '存活状态 / 接口地址' : '类型 / 绑定域名' }),
          el('div', { className: 'vault-bw-col-risk', text: 'Agent 权限' }),
          el('div', { className: 'vault-bw-col-actions', text: '操作' })
        ),
        tableBody
      );
      this.renderTableOnly();
    }

    const pendingBanner = this.renderPendingApprovalsBanner();

    const layout = el(
      'div',
      { className: 'vault-bw-layout' },
      this.renderSidebar(),
      el(
        'main',
        { className: 'vault-bw-main' },
        el(
          'div',
          { className: 'vault-bw-header' },
          el('h2', { className: 'vault-bw-heading', text: sectionTitles[this.activeSection] }),
          el('span', {
            className: 'mini-badge is-accent',
            text: `共 ${this.entries.length} 条 · 本地加密`,
          })
        ),
        pendingBanner,
        mainContent
      )
    );

    replaceContent(this.root, layout);
  }

  private renderApiKeyMonitorBar(): HTMLElement {
    const apiKeys = this.entries.filter((e) => e.category === 'api_key');
    const total = apiKeys.length;
    const alive = apiKeys.filter((e) => e.apiKeyCheck?.status === 'alive').length;
    const warn = apiKeys.filter(
      (e) => e.apiKeyCheck?.status === 'quota_exceeded' || e.apiKeyCheck?.status === 'rate_limited'
    ).length;
    const dead = apiKeys.filter(
      (e) => e.apiKeyCheck?.status === 'invalid' || e.apiKeyCheck?.status === 'unreachable'
    ).length;
    const unchecked = Math.max(0, total - alive - warn - dead);

    return el(
      'div',
      { className: 'vault-apikey-bar' },
      el(
        'div',
        { className: 'vault-apikey-kpis' },
        el('span', { className: 'mini-badge is-accent', text: `共 ${total} 个 Key` }),
        el('span', { className: `mini-badge ${alive > 0 ? 'is-ok' : 'is-muted'}`, text: `存活 ${alive}` }),
        warn > 0 ? el('span', { className: 'mini-badge is-warn', text: `余额/限流 ${warn}` }) : null,
        dead > 0 ? el('span', { className: 'mini-badge is-danger', text: `失效/不可达 ${dead}` }) : null,
        unchecked > 0 ? el('span', { className: 'mini-badge is-muted', text: `未验证 ${unchecked}` }) : null
      ),
      el(
        'div',
        { className: 'vault-apikey-bar-actions' },
        el(
          'button',
          {
            className: 'btn btn-secondary btn-sm',
            attrs: {
              type: 'button',
              disabled: this.syncingGatewayKeys,
              title: `将${t('nav.modelGateway')}里已配置的 AI API Key 一键加密同步到密码保险箱`,
            },
            on: { click: () => void this.syncFromModelGateway() },
          },
          svgIcon('sync', 13),
          el('span', { text: this.syncingGatewayKeys ? '同步中...' : `从${t('nav.modelGateway')}导入` })
        ),
        el(
          'button',
          {
            className: 'btn btn-primary btn-sm',
            attrs: {
              type: 'button',
              disabled: this.batchVerifyingKeys || total === 0,
              title: '并发探测全部 AI API Key 的存活度、延迟、可用模型数及余额（优先零费用接口）',
            },
            on: { click: () => void this.verifyAllApiKeys(false) },
          },
          svgIcon('activity', 13),
          el('span', { text: this.batchVerifyingKeys ? '正在批量验证...' : '一键验证全部存活' })
        )
      )
    );
  }

  private renderPendingApprovalsBanner(): HTMLElement | null {
    if (this.pendingApprovals.length === 0) return null;
    return el(
      'section',
      { className: 'vault-pending-panel' },
      el(
        'div',
        { className: 'vault-pending-head' },
        el(
          'div',
          { className: 'inline-row' },
          svgIcon('shield', 16),
          el('strong', { text: `待你确认的 Agent 凭据请求（${this.pendingApprovals.length}）` }),
          el('span', {
            className: 'mini-badge is-warn',
            text: '等待放行',
          })
        ),
        el('span', {
          className: 'muted-xs',
          text: '若想跳过人工确认，可在下方将条目 Agent 权限设为「允许盲填」',
        })
      ),
      el(
        'div',
        { className: 'vault-pending-list' },
        ...this.pendingApprovals.map((item) => {
          const busy = this.decidingApprovalIds.has(item.requestId);
          return el(
            'div',
            { className: 'vault-pending-card' },
            el(
              'div',
              { className: 'vault-pending-info' },
              el(
                'div',
                { className: 'vault-pending-title-row' },
                el('span', { className: 'mini-badge is-accent', text: item.workerTitle }),
                el('span', { className: 'muted-xs', text: '请求盲填凭据' }),
                el('strong', { text: `「${item.entryTitle}」` }),
                item.username ? el('span', { className: 'muted-xs mono', text: `(${item.username})` }) : null,
                el('span', { className: 'muted-xs', text: `· ${formatAuditTime(new Date(item.createdAtMs).toISOString())}` })
              ),
              el(
                'div',
                { className: 'vault-pending-meta' },
                el('span', { className: 'vault-pending-k', text: '目标页面' }),
                el('span', { className: 'mono vault-pending-url', text: item.targetUrl, title: item.targetUrl }),
                el('span', { className: 'mini-badge is-ok', text: `域名已核验: ${item.hostname}` })
              ),
              el(
                'div',
                { className: 'vault-pending-meta' },
                el('span', { className: 'vault-pending-k', text: '任务用途' }),
                el('span', { className: 'vault-pending-purpose', text: `${item.runTitle} — ${item.purpose}` })
              )
            ),
            el(
              'div',
              { className: 'vault-pending-actions' },
              el(
                'button',
                {
                  className: 'btn btn-primary btn-sm',
                  attrs: { type: 'button', disabled: busy },
                  on: { click: () => void this.decidePendingApproval(item, 'allow') },
                },
                svgIcon('check', 13),
                el('span', { text: busy ? '处理中...' : '本次放行盲填' })
              ),
              el(
                'button',
                {
                  className: 'btn btn-secondary btn-sm',
                  attrs: { type: 'button', disabled: busy },
                  on: { click: () => void this.decidePendingApproval(item, 'deny') },
                },
                svgIcon('close', 13),
                el('span', { text: '拒绝本次请求' })
              )
            )
          );
        })
      )
    );
  }
}
