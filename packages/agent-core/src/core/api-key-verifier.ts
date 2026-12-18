import type {
  VaultApiKeyCheckResult,
  VaultApiKeyHealthStatus,
  VaultApiProtocol,
} from '@synapse/shared-protocol';

export interface AiApiProviderPreset {
  id: string;
  label: string;
  baseUrl: string;
  protocol: VaultApiProtocol;
  defaultModel: string;
}

export const AI_API_PROVIDER_PRESETS: AiApiProviderPreset[] = [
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
  { id: 'custom', label: '自定义中转 / 兼容接口', baseUrl: '', protocol: 'openai', defaultModel: '' },
];

export interface VerifyAiApiKeyInput {
  apiKey: string;
  apiBaseUrl?: string;
  apiProtocol?: VaultApiProtocol;
  apiProvider?: string;
  apiModel?: string;
  deepTest?: boolean;
  timeoutMs?: number;
}

export function inferProviderFromUrl(baseUrl: string): string {
  const lower = String(baseUrl || '').toLowerCase();
  if (!lower) return 'custom';
  if (lower.includes('api.openai.com')) return 'openai';
  if (lower.includes('anthropic.com')) return 'anthropic';
  if (lower.includes('generativelanguage.googleapis.com')) return 'gemini';
  if (lower.includes('deepseek.com')) return 'deepseek';
  if (lower.includes('bigmodel.cn')) return 'zhipu';
  if (lower.includes('dashscope.aliyuncs.com')) return 'qwen';
  if (lower.includes('moonshot.cn') || lower.includes('moonshot.ai')) return 'kimi';
  if (lower.includes('minimax')) return 'minimax';
  if (lower.includes('siliconflow')) return 'siliconflow';
  if (lower.includes('openrouter.ai')) return 'openrouter';
  if (lower.includes('ctyun.cn') || lower.includes('teleai')) return 'teleai';
  return 'custom';
}

export function inferProtocolFromUrl(baseUrl: string, provider?: string): VaultApiProtocol {
  const p = String(provider || '').toLowerCase();
  const lower = String(baseUrl || '').toLowerCase();
  if (p === 'anthropic' || lower.includes('anthropic.com')) return 'anthropic';
  if (p === 'gemini' || lower.includes('generativelanguage.googleapis.com')) return 'gemini';
  return 'openai';
}

function redactSecret(text: string, secret: string): string {
  let out = String(text || '');
  if (secret && secret.length >= 6) {
    out = out.split(secret).join('***');
  }
  return out.replace(/(?:sk|AIza|xai|gsk|Bearer\s+)[A-Za-z0-9._-]{8,}/g, '***').trim();
}

function extractUpstreamErrorMessage(rawText: string, secret: string): string {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: string; code?: string; type?: string } | string;
      message?: string;
      detail?: string;
    };
    const msg =
      (typeof parsed.error === 'string'
        ? parsed.error
        : parsed.error?.message || parsed.error?.code || parsed.error?.type) ||
      parsed.message ||
      parsed.detail ||
      '';
    if (msg) return redactSecret(String(msg), secret).slice(0, 140);
  } catch {
    // non-JSON body
  }
  return redactSecret(trimmed.replace(/\s+/g, ' '), secret).slice(0, 140);
}

function classifyHttpError(
  httpStatus: number,
  rawBody: string,
  secret: string
): { status: VaultApiKeyHealthStatus; detail: string } {
  const msg = extractUpstreamErrorMessage(rawBody, secret);
  const lower = `${rawBody} ${msg}`.toLowerCase();

  if (
    httpStatus === 402 ||
    /insufficient_quota|insufficient_balance|quota.?exceeded|credit balance is too low|billing|余额不足|额度耗尽|欠费|arrearage/i.test(
      lower
    )
  ) {
    return {
      status: 'quota_exceeded',
      detail: msg ? `余额不足或额度耗尽 (HTTP ${httpStatus})：${msg}` : `余额不足或额度耗尽 (HTTP ${httpStatus})`,
    };
  }
  if (
    httpStatus === 401 ||
    /invalid.?api.?key|incorrect api key|authentication.?error|unauthorized|invalid.?token|api key not valid|expired|revoked/i.test(
      lower
    )
  ) {
    return {
      status: 'invalid',
      detail: msg ? `Key 无效或已失效 (HTTP ${httpStatus})：${msg}` : `Key 无效或已失效 (HTTP ${httpStatus})`,
    };
  }
  if (httpStatus === 403) {
    return {
      status: 'invalid',
      detail: msg ? `无访问权限或受限 (HTTP 403)：${msg}` : '无访问权限或受限 (HTTP 403)',
    };
  }
  if (httpStatus === 429) {
    return {
      status: 'rate_limited',
      detail: msg ? `Key 存活但触发限流 (HTTP 429)：${msg}` : 'Key 存活但当前触发频率限制 (HTTP 429)',
    };
  }
  if (httpStatus >= 500) {
    return {
      status: 'unreachable',
      detail: msg ? `服务端异常 (HTTP ${httpStatus})：${msg}` : `服务端异常 (HTTP ${httpStatus})`,
    };
  }
  return {
    status: 'unreachable',
    detail: msg ? `接口返回异常 (HTTP ${httpStatus})：${msg}` : `接口返回异常 (HTTP ${httpStatus})`,
  };
}

function normalizeBaseUrl(rawUrl: string | undefined, provider: string | undefined): string {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (clean) return clean;
  const preset = AI_API_PROVIDER_PRESETS.find((p) => p.id === provider);
  return preset?.baseUrl || '';
}

function buildOpenAiUrl(baseUrl: string, suffix: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (/\/(?:v\d+(?:beta\d*)?|paas\/v\d+|compatible-mode\/v\d+)$/i.test(clean)) {
    return `${clean}${suffix}`;
  }
  return `${clean}/v1${suffix}`;
}

function buildAnthropicUrl(baseUrl: string, suffix: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (/\/v1$/i.test(clean)) {
    return `${clean}${suffix}`;
  }
  return `${clean}/v1${suffix}`;
}

async function fetchBalanceBestEffort(
  provider: string,
  baseUrl: string,
  apiKey: string
): Promise<string | undefined> {
  const originMatch = baseUrl.match(/^(https?:\/\/[^/]+)/i);
  if (!originMatch) return undefined;
  const origin = originMatch[1];
  const timeout = AbortSignal.timeout(3500);

  try {
    if (provider === 'deepseek') {
      const res = await fetch(`${origin}/user/balance`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        signal: timeout,
      });
      if (!res.ok) return undefined;
      const data = (await res.json()) as {
        is_available?: boolean;
        balance_infos?: Array<{ currency?: string; total_balance?: string }>;
      };
      const first = data.balance_infos?.[0];
      if (first?.total_balance !== undefined) {
        const cur = first.currency === 'CNY' ? '¥' : first.currency === 'USD' ? '$' : `${first.currency || ''} `;
        return `余额 ${cur}${first.total_balance}`;
      }
    } else if (provider === 'kimi') {
      const res = await fetch(`${buildOpenAiUrl(baseUrl, '/users/me/balance')}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        signal: timeout,
      });
      if (!res.ok) return undefined;
      const data = (await res.json()) as { data?: { available_balance?: number } };
      if (typeof data.data?.available_balance === 'number') {
        return `余额 ¥${data.data.available_balance.toFixed(2)}`;
      }
    } else if (provider === 'siliconflow') {
      const res = await fetch(`${buildOpenAiUrl(baseUrl, '/user/info')}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        signal: timeout,
      });
      if (!res.ok) return undefined;
      const data = (await res.json()) as { data?: { totalBalance?: string | number; balance?: string | number } };
      const bal = data.data?.totalBalance ?? data.data?.balance;
      if (bal !== undefined && bal !== null && String(bal).trim() !== '') {
        return `余额 ¥${bal}`;
      }
    } else if (provider === 'openrouter') {
      const res = await fetch(`${buildOpenAiUrl(baseUrl, '/auth/key')}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        signal: timeout,
      });
      if (!res.ok) return undefined;
      const data = (await res.json()) as {
        data?: { limit_remaining?: number | null; usage?: number; limit?: number | null };
      };
      if (typeof data.data?.limit_remaining === 'number') {
        return `剩余 $${data.data.limit_remaining.toFixed(2)}`;
      }
      if (typeof data.data?.usage === 'number') {
        return `已用 $${data.data.usage.toFixed(2)}`;
      }
    }
  } catch {
    // Balance lookup is optional and best-effort
  }
  return undefined;
}

/**
 * Live AI API Key liveness & model availability probe.
 * Runs exclusively inside the local daemon; never returns or logs plaintext API keys.
 */
export async function verifyAiApiKey(input: VerifyAiApiKeyInput): Promise<VaultApiKeyCheckResult> {
  const checkedAt = new Date().toISOString();
  const startedMs = Date.now();
  const apiKey = String(input.apiKey || '').trim();
  if (!apiKey) {
    return {
      status: 'invalid',
      checkedAt,
      latencyMs: 0,
      detail: '未保存 API Key，请先编辑条目填入密钥',
    };
  }

  const provider = (input.apiProvider || '').trim().toLowerCase() || inferProviderFromUrl(input.apiBaseUrl || '');
  const baseUrl = normalizeBaseUrl(input.apiBaseUrl, provider);
  if (!baseUrl) {
    return {
      status: 'unknown',
      checkedAt,
      latencyMs: 0,
      detail: '缺少 API Base URL，请编辑条目选择厂商或填写接口地址后再验证',
    };
  }

  const protocol: VaultApiProtocol = input.apiProtocol || inferProtocolFromUrl(baseUrl, provider);
  const timeoutMs = Math.max(3000, Math.min(30_000, input.timeoutMs ?? 12_000));

  try {
    if (protocol === 'gemini') {
      const cleanBase = baseUrl.replace(/\/+$/, '');
      const modelsUrl = `${cleanBase}/models?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(modelsUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latencyMs = Date.now() - startedMs;
      const rawText = await res.text();
      if (!res.ok) {
        const classified = classifyHttpError(res.status, rawText, apiKey);
        return { status: classified.status, checkedAt, latencyMs, httpStatus: res.status, detail: classified.detail };
      }
      let sampleModels: string[] = [];
      let modelCount = 0;
      try {
        const parsed = JSON.parse(rawText) as { models?: Array<{ name?: string }> };
        const names = (parsed.models || [])
          .map((m) => String(m.name || '').replace(/^models\//, ''))
          .filter(Boolean);
        modelCount = names.length;
        sampleModels = names.slice(0, 10);
      } catch {
        // ignore parse errors on 200
      }
      return {
        status: 'alive',
        checkedAt,
        latencyMs,
        httpStatus: res.status,
        modelCount,
        sampleModels,
        detail: modelCount > 0 ? `存活可用 · ${latencyMs}ms · 检测到 ${modelCount} 个模型` : `存活可用 · ${latencyMs}ms`,
      };
    }

    if (protocol === 'anthropic') {
      const modelsUrl = buildAnthropicUrl(baseUrl, '/models');
      const headers: Record<string, string> = {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        Accept: 'application/json',
      };
      if (!input.deepTest) {
        const res = await fetch(modelsUrl, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
        const latencyMs = Date.now() - startedMs;
        const rawText = await res.text();
        if (res.ok) {
          let sampleModels: string[] = [];
          let modelCount = 0;
          try {
            const parsed = JSON.parse(rawText) as { data?: Array<{ id?: string }> };
            const ids = (parsed.data || []).map((m) => String(m.id || '')).filter(Boolean);
            modelCount = ids.length;
            sampleModels = ids.slice(0, 10);
          } catch {
            // ignore
          }
          return {
            status: 'alive',
            checkedAt,
            latencyMs,
            httpStatus: res.status,
            modelCount,
            sampleModels,
            detail: modelCount > 0 ? `存活可用 · ${latencyMs}ms · 检测到 ${modelCount} 个模型` : `存活可用 · ${latencyMs}ms`,
          };
        }
        if (res.status !== 404 && res.status !== 405 && res.status !== 501) {
          const classified = classifyHttpError(res.status, rawText, apiKey);
          return { status: classified.status, checkedAt, latencyMs, httpStatus: res.status, detail: classified.detail };
        }
      }

      // Deep test or /v1/models unsupported -> minimal 1-token messages probe
      const model = (input.apiModel || '').trim() || 'claude-3-5-haiku-latest';
      const msgUrl = buildAnthropicUrl(baseUrl, '/messages');
      const msgRes = await fetch(msgUrl, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          max_tokens: 1,
          messages: [{ role: 'user', content: 'ping' }],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latencyMs = Date.now() - startedMs;
      const msgText = await msgRes.text();
      if (msgRes.ok) {
        return {
          status: 'alive',
          checkedAt,
          latencyMs,
          httpStatus: msgRes.status,
          sampleModels: [model],
          detail: `深度探活通过 (${model}) · ${latencyMs}ms`,
        };
      }
      const classified = classifyHttpError(msgRes.status, msgText, apiKey);
      return { status: classified.status, checkedAt, latencyMs, httpStatus: msgRes.status, detail: classified.detail };
    }

    // OpenAI & OpenAI-compatible endpoints
    const authHeaders: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    };
    let modelCount = 0;
    let sampleModels: string[] = [];
    let modelsEndpointOk = false;

    if (!input.deepTest) {
      const modelsUrl = buildOpenAiUrl(baseUrl, '/models');
      const res = await fetch(modelsUrl, {
        method: 'GET',
        headers: authHeaders,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latencyMs = Date.now() - startedMs;
      const rawText = await res.text();
      if (res.ok) {
        modelsEndpointOk = true;
        try {
          const parsed = JSON.parse(rawText) as { data?: Array<{ id?: string }> };
          const ids = (parsed.data || []).map((m) => String(m.id || '')).filter(Boolean);
          modelCount = ids.length;
          sampleModels = ids.slice(0, 10);
        } catch {
          // non-standard JSON on 200
        }
        const balanceNote = await fetchBalanceBestEffort(provider, baseUrl, apiKey);
        return {
          status: 'alive',
          checkedAt,
          latencyMs,
          httpStatus: res.status,
          modelCount: modelCount || undefined,
          sampleModels: sampleModels.length > 0 ? sampleModels : undefined,
          balanceNote,
          detail:
            modelCount > 0
              ? `存活可用 · ${latencyMs}ms · 检测到 ${modelCount} 个模型${balanceNote ? ` · ${balanceNote}` : ''}`
              : `存活可用 · ${latencyMs}ms${balanceNote ? ` · ${balanceNote}` : ''}`,
        };
      }
      if (res.status !== 404 && res.status !== 405 && res.status !== 501) {
        const classified = classifyHttpError(res.status, rawText, apiKey);
        return { status: classified.status, checkedAt, latencyMs, httpStatus: res.status, detail: classified.detail };
      }
    }

    // Fallback or explicit deepTest -> minimal 1-token chat completions probe
    const preset = AI_API_PROVIDER_PRESETS.find((p) => p.id === provider);
    const probeModel = (input.apiModel || '').trim() || preset?.defaultModel || 'gpt-4o-mini';
    const chatUrl = buildOpenAiUrl(baseUrl, '/chat/completions');
    const chatRes = await fetch(chatUrl, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: probeModel,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'ping' }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Date.now() - startedMs;
    const chatText = await chatRes.text();
    if (chatRes.ok) {
      const balanceNote = await fetchBalanceBestEffort(provider, baseUrl, apiKey);
      return {
        status: 'alive',
        checkedAt,
        latencyMs,
        httpStatus: chatRes.status,
        modelCount: modelsEndpointOk ? modelCount : undefined,
        sampleModels: sampleModels.length > 0 ? sampleModels : [probeModel],
        balanceNote,
        detail: `深度探活通过 (${probeModel}) · ${latencyMs}ms${balanceNote ? ` · ${balanceNote}` : ''}`,
      };
    }
    const classified = classifyHttpError(chatRes.status, chatText, apiKey);
    return { status: classified.status, checkedAt, latencyMs, httpStatus: chatRes.status, detail: classified.detail };
  } catch (err) {
    const latencyMs = Date.now() - startedMs;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const cleanMsg = redactSecret(rawMsg, apiKey);
    const isTimeout = /timeout|aborted|TimeoutError/i.test(rawMsg);
    return {
      status: 'unreachable',
      checkedAt,
      latencyMs,
      detail: isTimeout ? `请求超时 (${Math.round(timeoutMs / 1000)}s)` : `连接失败：${cleanMsg.slice(0, 120)}`,
    };
  }
}
