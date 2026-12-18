import type { ApiProviderId, ApiProviderProfile, ResolvedLang, SynapseSettings } from '@synapse/shared-protocol';
import { performHttp } from '../connectors/http';

export interface ApiProviderPreset {
  id: ApiProviderId;
  labelZh: string;
  labelEn: string;
  shortZh: string;
  shortEn: string;
  baseUrl: string;
  defaultModel: string;
  models: string[];
  requiresKey: boolean;
  keyPlaceholder: string;
  noteZh: string;
  noteEn: string;
  hostHints: string[];
}

export const API_PROVIDER_PRESETS: ApiProviderPreset[] = [
  {
    id: 'deepseek',
    labelZh: 'DeepSeek (深度求索)',
    labelEn: 'DeepSeek',
    shortZh: 'DeepSeek',
    shortEn: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    requiresKey: true,
    keyPlaceholder: 'sk-...',
    noteZh: '支持 deepseek-chat (V3) 与 deepseek-reasoner (R1 思维链)，自动规范交替消息结构。',
    noteEn: 'Supports deepseek-chat (V3) and deepseek-reasoner (R1 reasoning), with automatic alternating-role normalization.',
    hostHints: ['api.deepseek.com', 'deepseek.com'],
  },
  {
    id: 'dashscope',
    labelZh: '通义千问 / 阿里云百炼 (Qwen)',
    labelEn: 'Alibaba Qwen (DashScope)',
    shortZh: '通义千问',
    shortEn: 'Qwen',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    models: ['qwen-plus', 'qwen-max', 'qwen-turbo', 'qwen3-235b-a22b', 'qwq-plus', 'deepseek-r1'],
    requiresKey: true,
    keyPlaceholder: 'sk-...',
    noteZh: '阿里云百炼 OpenAI 兼容模式，可直接调用通义千问全系及 QwQ / DeepSeek 推理模型。',
    noteEn: 'Alibaba Cloud DashScope OpenAI-compatible endpoint for Qwen, QwQ, and hosted DeepSeek models.',
    hostHints: ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com'],
  },
  {
    id: 'zhipu',
    labelZh: '智谱清言 / BigModel (GLM)',
    labelEn: 'Zhipu AI (GLM)',
    shortZh: '智谱 GLM',
    shortEn: 'GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-plus',
    models: ['glm-4-plus', 'glm-4.5', 'glm-4-air', 'glm-4-flash', 'glm-z1-air'],
    requiresKey: true,
    keyPlaceholder: 'id.secret',
    noteZh: '智谱开放平台 v4 接口，glm-4-flash 免费高速，glm-z1-air 支持深度推理。',
    noteEn: 'Zhipu BigModel v4 API supporting GLM-4.5, GLM-4-Plus, fast GLM-4-Flash, and GLM-Z1 reasoning.',
    hostHints: ['open.bigmodel.cn', 'bigmodel.cn'],
  },
  {
    id: 'moonshot',
    labelZh: 'Kimi / 月之暗面 (Moonshot)',
    labelEn: 'Kimi (Moonshot AI)',
    shortZh: 'Kimi',
    shortEn: 'Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k2-0905-preview',
    models: ['kimi-k2-0905-preview', 'kimi-k2-thinking', 'moonshot-v1-8k', 'moonshot-v1-32k', 'moonshot-v1-128k'],
    requiresKey: true,
    keyPlaceholder: 'sk-...',
    noteZh: '月之暗面长上下文接口，支持 Kimi K2 与 128K 长笔记阅读。',
    noteEn: 'Moonshot AI endpoint supporting Kimi K2, K2-thinking, and up to 128K long-context notes.',
    hostHints: ['api.moonshot.cn', 'api.moonshot.ai', 'moonshot.cn'],
  },
  {
    id: 'volcengine',
    labelZh: '豆包 / 火山方舟 (Volcengine Ark)',
    labelEn: 'Doubao (Volcengine Ark)',
    shortZh: '豆包',
    shortEn: 'Doubao',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-1-5-pro-32k-250115',
    models: ['doubao-1-5-pro-32k-250115', 'doubao-1-5-thinking-pro-250415', 'deepseek-r1-250120'],
    requiresKey: true,
    keyPlaceholder: 'ark-api-key',
    noteZh: '火山方舟 v3 接口，模型名称既可填官方模型 ID，也可填你在控制台创建的接入点 ID（如 ep-2025...）。',
    noteEn: 'Volcengine Ark v3 API. Model field accepts either official model IDs or custom Endpoint IDs (ep-...).',
    hostHints: ['ark.cn-beijing.volces.com', 'volces.com'],
  },
  {
    id: 'siliconflow',
    labelZh: '硅基流动 (SiliconFlow)',
    labelEn: 'SiliconFlow',
    shortZh: '硅基流动',
    shortEn: 'SiliconFlow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    models: [
      'deepseek-ai/DeepSeek-V3',
      'deepseek-ai/DeepSeek-R1',
      'Qwen/Qwen3-235B-A22B',
      'Qwen/Qwen2.5-72B-Instruct',
      'THUDM/GLM-4-9B-Chat',
    ],
    requiresKey: true,
    keyPlaceholder: 'sk-...',
    noteZh: '聚合标准版 DeepSeek、Qwen3、GLM 等开源国产大模型，国内直连低延迟。',
    noteEn: 'Hosted hub for full-size DeepSeek, Qwen3, and GLM models with OpenAI-compatible API.',
    hostHints: ['api.siliconflow.cn', 'api.siliconflow.com', 'siliconflow'],
  },
  {
    id: 'minimax',
    labelZh: 'MiniMax (海螺开放平台)',
    labelEn: 'MiniMax',
    shortZh: 'MiniMax',
    shortEn: 'MiniMax',
    baseUrl: 'https://api.minimax.chat/v1',
    defaultModel: 'MiniMax-Text-01',
    models: ['MiniMax-Text-01', 'MiniMax-M1', 'abab6.5s-chat'],
    requiresKey: true,
    keyPlaceholder: 'eyJ...',
    noteZh: 'MiniMax OpenAI 兼容接口，支持超长上下文与 M1 推理模型。',
    noteEn: 'MiniMax OpenAI-compatible API supporting ultra-long context and M1 reasoning models.',
    hostHints: ['api.minimax.chat', 'api.minimaxi.com', 'minimax'],
  },
  {
    id: 'hunyuan',
    labelZh: '腾讯混元 (Hunyuan)',
    labelEn: 'Tencent Hunyuan',
    shortZh: '腾讯混元',
    shortEn: 'Hunyuan',
    baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    defaultModel: 'hunyuan-turbos-latest',
    models: ['hunyuan-turbos-latest', 'hunyuan-t1-latest', 'hunyuan-pro'],
    requiresKey: true,
    keyPlaceholder: 'sk-...',
    noteZh: '腾讯云混元 OpenAI 兼容接口，支持 TurboS 与 T1 深度思考模型。',
    noteEn: 'Tencent Cloud Hunyuan OpenAI-compatible endpoint supporting TurboS and T1 reasoning.',
    hostHints: ['api.hunyuan.cloud.tencent.com', 'hunyuan.cloud.tencent.com'],
  },
  {
    id: 'qianfan',
    labelZh: '百度千帆 (文心 ERNIE v2)',
    labelEn: 'Baidu Qianfan (ERNIE v2)',
    shortZh: '百度千帆',
    shortEn: 'Qianfan',
    baseUrl: 'https://qianfan.baidubce.com/v2',
    defaultModel: 'ernie-4.5-turbo-128k',
    models: ['ernie-4.5-turbo-128k', 'ernie-x1-turbo-32k', 'deepseek-r1'],
    requiresKey: true,
    keyPlaceholder: 'bce-v3/...',
    noteZh: '百度千帆 v2 Bearer Token 兼容接口，支持文心 4.5 / X1 与托管 DeepSeek。',
    noteEn: 'Baidu Qianfan v2 Bearer-token OpenAI-compatible API for ERNIE 4.5, X1, and hosted DeepSeek.',
    hostHints: ['qianfan.baidubce.com', 'baidubce.com'],
  },
  {
    id: 'stepfun',
    labelZh: '阶跃星辰 (StepFun)',
    labelEn: 'StepFun',
    shortZh: '阶跃星辰',
    shortEn: 'StepFun',
    baseUrl: 'https://api.stepfun.com/v1',
    defaultModel: 'step-2-16k',
    models: ['step-2-16k', 'step-1-8k', 'step-r1-v-mini'],
    requiresKey: true,
    keyPlaceholder: 'sk-...',
    noteZh: '阶跃星辰 OpenAI 兼容接口，中文写作与逻辑总结表现均衡。',
    noteEn: 'StepFun OpenAI-compatible endpoint for Chinese writing and reasoning.',
    hostHints: ['api.stepfun.com', 'stepfun.com'],
  },
  {
    id: 'ollama',
    labelZh: '本地 Ollama (离线免 Key)',
    labelEn: 'Local Ollama (offline, no key)',
    shortZh: 'Ollama',
    shortEn: 'Ollama',
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'qwen2.5:7b',
    models: ['qwen3:8b', 'deepseek-r1:8b', 'qwen2.5:7b', 'glm4:9b'],
    requiresKey: false,
    keyPlaceholder: 'Optional (local)',
    noteZh: '纯本地离线运行 Qwen / DeepSeek-R1 / GLM 等开源权重，无需 API Key。',
    noteEn: 'Run local Qwen / DeepSeek-R1 / GLM weights offline via Ollama without an API key.',
    hostHints: ['11434'],
  },
  {
    id: 'lmstudio',
    labelZh: '本地 LM Studio (离线免 Key)',
    labelEn: 'Local LM Studio (offline, no key)',
    shortZh: 'LM Studio',
    shortEn: 'LM Studio',
    baseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'qwen2.5-7b-instruct',
    models: ['qwen2.5-7b-instruct', 'deepseek-r1-distill-qwen-7b'],
    requiresKey: false,
    keyPlaceholder: 'Optional (local)',
    noteZh: '连接本机 LM Studio Local Server（默认 1234 端口），支持点击拉取当前已加载模型。',
    noteEn: 'Connect to LM Studio Local Server (port 1234) and fetch loaded models automatically.',
    hostHints: ['1234'],
  },
  {
    id: 'openrouter',
    labelZh: 'OpenRouter (多模型聚合)',
    labelEn: 'OpenRouter (multi-model)',
    shortZh: 'OpenRouter',
    shortEn: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'deepseek/deepseek-chat-v3-0324',
    models: ['deepseek/deepseek-chat-v3-0324', 'qwen/qwen3-235b-a22b', 'anthropic/claude-sonnet-4'],
    requiresKey: true,
    keyPlaceholder: 'sk-or-v1-...',
    noteZh: '单一 Key 统一调用 DeepSeek / Qwen / Claude / Gemini / GPT 等海内外模型。',
    noteEn: 'Single key routing to DeepSeek, Qwen, Claude, Gemini, and GPT models.',
    hostHints: ['openrouter.ai'],
  },
  {
    id: 'custom',
    labelZh: 'OpenAI / 自定义兼容接口',
    labelEn: 'OpenAI / custom compatible',
    shortZh: '自定义 API',
    shortEn: 'Custom API',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
    models: ['gpt-4.1', 'gpt-4o-mini'],
    requiresKey: true,
    keyPlaceholder: 'sk-...',
    noteZh: '支持任意自建 OneAPI / NewAPI / vLLM / SGLang / 企业内网 OpenAI 兼容网关。',
    noteEn: 'Works with OpenAI, OneAPI, NewAPI, vLLM, SGLang, or any private OpenAI-compatible gateway.',
    hostHints: ['api.openai.com'],
  },
];

export function getApiProviderPreset(id?: string): ApiProviderPreset {
  return (
    API_PROVIDER_PRESETS.find((p) => p.id === id) ||
    API_PROVIDER_PRESETS[API_PROVIDER_PRESETS.length - 1]
  );
}

export function isLocalApiBaseUrl(baseUrl?: string): boolean {
  const raw = String(baseUrl || '').trim();
  if (!raw) return true;
  try {
    const u = new URL(raw);
    const h = u.hostname.toLowerCase();
    return (
      h === 'localhost' ||
      h === '127.0.0.1' ||
      h === '0.0.0.0' ||
      h === '::1' ||
      h.endsWith('.local') ||
      /^192\.168\.\d+\.\d+$/.test(h) ||
      /^10\.\d+\.\d+\.\d+$/.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(h)
    );
  } catch {
    return false;
  }
}

export function detectApiProviderFromUrl(baseUrl?: string): ApiProviderId {
  const normalized = String(baseUrl || '').trim().toLowerCase();
  if (!normalized) return 'ollama';
  for (const preset of API_PROVIDER_PRESETS) {
    if (preset.id === 'custom') continue;
    if (preset.hostHints.some((hint) => normalized.includes(hint))) {
      return preset.id;
    }
  }
  return 'custom';
}

export function resolveActiveApiProvider(settings: Pick<SynapseSettings, 'apiProvider' | 'apiBaseUrl'>): ApiProviderPreset {
  const explicitId = settings.apiProvider;
  const detectedId = detectApiProviderFromUrl(settings.apiBaseUrl);
  if (explicitId && API_PROVIDER_PRESETS.some((p) => p.id === explicitId)) {
    if (explicitId === 'custom' && detectedId !== 'custom') {
      return getApiProviderPreset(detectedId);
    }
    return getApiProviderPreset(explicitId);
  }
  return getApiProviderPreset(detectedId);
}

export function providerRequiresApiKey(
  settings: Pick<SynapseSettings, 'apiProvider' | 'apiBaseUrl'>
): boolean {
  if (isLocalApiBaseUrl(settings.apiBaseUrl)) return false;
  const preset = resolveActiveApiProvider(settings);
  return preset.requiresKey;
}

export function resolveChatCompletionsUrl(rawBaseUrl?: string): string {
  const trimmed = String(rawBaseUrl || 'http://localhost:11434/v1').trim().replace(/\/+$/, '');
  if (!trimmed) return 'http://localhost:11434/v1/chat/completions';
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  if (/\/completions$/i.test(trimmed)) return trimmed;
  try {
    const u = new URL(trimmed);
    const pathname = u.pathname.replace(/\/+$/, '');
    if (!pathname) {
      return `${trimmed}/v1/chat/completions`;
    }
    return `${trimmed}/chat/completions`;
  } catch {
    return `${trimmed}/chat/completions`;
  }
}

export function resolveModelsUrl(rawBaseUrl?: string): string {
  const trimmed = String(rawBaseUrl || 'http://localhost:11434/v1').trim().replace(/\/+$/, '');
  if (!trimmed) return 'http://localhost:11434/v1/models';
  const stripped = trimmed.replace(/\/chat\/completions$/i, '').replace(/\/models$/i, '');
  try {
    const u = new URL(stripped);
    const pathname = u.pathname.replace(/\/+$/, '');
    if (!pathname) {
      return `${stripped}/v1/models`;
    }
    return `${stripped}/models`;
  } catch {
    return `${stripped}/models`;
  }
}

export function resolveEmbeddingsUrl(rawBaseUrl?: string): string {
  const trimmed = String(rawBaseUrl || 'http://localhost:11434/v1').trim().replace(/\/+$/, '');
  if (!trimmed) return 'http://localhost:11434/v1/embeddings';
  if (/\/embeddings$/i.test(trimmed)) return trimmed;
  const stripped = trimmed.replace(/\/chat\/completions$/i, '');
  try {
    const u = new URL(stripped);
    const pathname = u.pathname.replace(/\/+$/, '');
    if (!pathname) {
      return `${stripped}/v1/embeddings`;
    }
    return `${stripped}/embeddings`;
  } catch {
    return `${stripped}/embeddings`;
  }
}

export function saveCurrentApiProviderConfig(settings: SynapseSettings): void {
  const activeId = settings.apiProvider || detectApiProviderFromUrl(settings.apiBaseUrl);
  if (!settings.apiProviderConfigs || typeof settings.apiProviderConfigs !== 'object') {
    settings.apiProviderConfigs = {};
  }
  settings.apiProviderConfigs[activeId] = {
    apiBaseUrl: settings.apiBaseUrl,
    apiKey: settings.apiKey,
    apiModel: settings.apiModel,
  };
}

export function switchApiProviderInSettings(
  settings: SynapseSettings,
  nextId: ApiProviderId
): ApiProviderPreset {
  saveCurrentApiProviderConfig(settings);
  const preset = getApiProviderPreset(nextId);
  settings.apiProvider = preset.id;

  const saved: ApiProviderProfile | undefined = settings.apiProviderConfigs?.[preset.id];
  if (saved && (saved.apiBaseUrl || saved.apiKey || saved.apiModel)) {
    settings.apiBaseUrl = saved.apiBaseUrl || preset.baseUrl;
    settings.apiKey = saved.apiKey ?? '';
    settings.apiModel = saved.apiModel || preset.defaultModel;
  } else {
    settings.apiBaseUrl = preset.baseUrl;
    settings.apiKey = '';
    settings.apiModel = preset.defaultModel;
  }
  saveCurrentApiProviderConfig(settings);
  return preset;
}

export function getApiModeShortLabel(
  settings: Pick<SynapseSettings, 'apiProvider' | 'apiBaseUrl'>,
  lang: ResolvedLang
): string {
  const preset = resolveActiveApiProvider(settings);
  const shortName = lang === 'en' ? preset.shortEn : preset.shortZh;
  return `API · ${shortName}`;
}

export interface FetchModelsResult {
  ok: boolean;
  models: string[];
  latencyMs: number;
  endpoint: string;
  error?: string;
}

export async function fetchApiProviderModels(
  baseUrl: string,
  apiKey?: string
): Promise<FetchModelsResult> {
  const endpoint = resolveModelsUrl(baseUrl);
  const start = Date.now();
  const headers: Record<string, string> = { Accept: 'application/json' };
  const cleanKey = String(apiKey || '').trim();
  if (cleanKey) {
    headers.Authorization = `Bearer ${cleanKey}`;
  }

  try {
    const resp = await performHttp({
      url: endpoint,
      method: 'GET',
      headers,
    });
    const latencyMs = Date.now() - start;
    if (resp.status < 200 || resp.status >= 300) {
      return {
        ok: false,
        models: [],
        latencyMs,
        endpoint,
        error: `HTTP ${resp.status}: ${String(resp.text || '').slice(0, 260)}`,
      };
    }

    const payload = resp.json as
      | { data?: Array<{ id?: string; name?: string }>; models?: Array<{ id?: string; name?: string }> }
      | Array<{ id?: string; name?: string }>
      | null;
    const rawList = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.data)
        ? payload.data
        : Array.isArray(payload?.models)
          ? payload.models
          : [];

    const models = Array.from(
      new Set(
        rawList
          .map((item) => String(item?.id || item?.name || '').trim())
          .filter(Boolean)
      )
    ).sort((a, b) => a.localeCompare(b));

    return { ok: true, models, latencyMs, endpoint };
  } catch (err) {
    return {
      ok: false,
      models: [],
      latencyMs: Date.now() - start,
      endpoint,
      error: (err as Error).message || 'Network error',
    };
  }
}
