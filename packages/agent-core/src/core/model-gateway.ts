import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import type {
  GatewayChannelConfig,
  GatewayChannelPublic,
  GatewayChannelStats,
  GatewayHealthResponse,
  GatewayPoolConfig,
  GatewayPoolPublic,
  GatewayProbeRequest,
  GatewayProbeResponse,
  GatewayRoutingStrategy,
  GatewayStatsResponse,
  ModelGatewayClientProtocol,
  ModelGatewayProtocol,
} from '@synapse/shared-protocol';

const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_BASE_COOLDOWN_MS = 15_000;
const DEFAULT_MAX_COOLDOWN_MS = 300_000;
const DEFAULT_AFFINITY_TTL_MS = 300_000;
const LONG_AFFINITY_TTL_MS = 3_600_000;
const LONG_AFFINITY_PROVIDER_RE = /deepseek|openai|anthropic/i;
const EWMA_ALPHA = 0.3;
const DEFAULT_NEUTRAL_LATENCY_MS = 500;
const MAX_AFFINITY_ENTRIES = 1024;
const RESPONSES_ENDPOINT_PATH = '/v1/gateway/v1/responses';
const FAILOVER_HTTP_STATUSES = new Set([401, 403, 408, 429, 500, 502, 503, 504, 529]);
const RATE_LIMIT_RE = /rate[_\s-]?limit|too many requests|quota|insufficient_quota|overloaded|capacity/i;

/* ==========================================================================
 * Security & Secret Masking Helpers
 * ========================================================================== */

export function maskApiKey(apiKey?: string): { hasApiKey: boolean; apiKeyPreview: string } {
  const raw = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!raw) {
    return { hasApiKey: false, apiKeyPreview: '' };
  }
  if (raw.length <= 8) {
    return { hasApiKey: true, apiKeyPreview: `••••${raw.slice(-2)}` };
  }
  return {
    hasApiKey: true,
    apiKeyPreview: `${raw.slice(0, 4)}••••${raw.slice(-4)}`,
  };
}

function isMaskedPreviewPlaceholder(val: string): boolean {
  return val.includes('••••');
}

function sanitizeChannel(ch: GatewayChannelConfig): GatewayChannelPublic {
  const { hasApiKey, apiKeyPreview } = maskApiKey(ch.apiKey);
  const out: GatewayChannelPublic = {
    id: ch.id,
    name: ch.name,
    protocol: ch.protocol,
    baseUrl: ch.baseUrl,
    hasApiKey,
    apiKeyPreview,
    priority: ch.priority,
    enabled: ch.enabled,
  };
  if (ch.modelMap && Object.keys(ch.modelMap).length > 0) {
    out.modelMap = { ...ch.modelMap };
  }
  if (ch.defaultModel) out.defaultModel = ch.defaultModel;
  if (typeof ch.weight === 'number') out.weight = ch.weight;
  if (typeof ch.timeoutMs === 'number') out.timeoutMs = ch.timeoutMs;
  if (ch.anthropicVersion) out.anthropicVersion = ch.anthropicVersion;
  if (ch.extraHeaders && Object.keys(ch.extraHeaders).length > 0) {
    out.extraHeaders = { ...ch.extraHeaders };
  }
  return out;
}

function sanitizePool(pool: GatewayPoolConfig): GatewayPoolPublic {
  return {
    id: pool.id,
    name: pool.name,
    description: pool.description,
    isDefault: pool.isDefault,
    routingStrategy: pool.routingStrategy === 'fast' ? 'fast' : 'priority',
    enableAffinity: pool.enableAffinity !== false,
    channels: pool.channels.map(sanitizeChannel),
  };
}

function writeSecureJson(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Ignore on non-POSIX platforms
  }
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, serialized, { encoding: 'utf-8', mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Ignore on non-POSIX platforms
  }
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on non-POSIX platforms
  }
}

/* ==========================================================================
 * URL & Error Detection Helpers
 * ========================================================================== */

export function resolveUpstreamUrl(baseUrl: string, protocol: ModelGatewayProtocol): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (protocol === 'openai') {
    if (/\/chat\/completions$/i.test(clean)) return clean;
    if (/\/v\d+(?:alpha|beta)?$/i.test(clean) || /\/compatible-mode\/v\d+$/i.test(clean)) {
      return `${clean}/chat/completions`;
    }
    return `${clean}/v1/chat/completions`;
  }
  // Anthropic Messages
  if (/\/messages$/i.test(clean)) return clean;
  if (/\/v\d+(?:alpha|beta)?$/i.test(clean)) {
    return `${clean}/messages`;
  }
  return `${clean}/v1/messages`;
}

function genId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

function safeParseJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== 'string' || !raw.trim()) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { raw };
  }
}

function stringifyToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
          return String((part as Record<string, unknown>).text);
        }
        return JSON.stringify(part);
      })
      .join('\n');
  }
  if (content === null || content === undefined) return '';
  return JSON.stringify(content);
}

function detectRateLimitOrQuotaError(bodyText: string): string | null {
  if (!bodyText || !bodyText.trim()) return null;
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const err = parsed?.error as Record<string, unknown> | string | undefined;
    if (err) {
      const msg =
        typeof err === 'string'
          ? err
          : [err.type, err.code, err.message].filter((v) => typeof v === 'string').join(' ');
      if (msg && RATE_LIMIT_RE.test(msg)) {
        return msg.slice(0, 200);
      }
    }
  } catch {
    if (RATE_LIMIT_RE.test(bodyText) && bodyText.length < 1024) {
      return bodyText.slice(0, 200);
    }
  }
  return null;
}

/* ==========================================================================
 * Bidirectional Protocol Translation: Anthropic Messages <-> OpenAI Chat
 * ========================================================================== */

/**
 * Translate an Anthropic Messages API request payload into an OpenAI Chat Completions payload.
 * Preserves system prompts, multi-turn messages, tool_use/tool_result, and native thinking blocks verbatim.
 */
export function anthropicRequestToOpenAi(
  body: Record<string, unknown>,
  resolvedModel?: string
): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];

  // 1. System prompt
  if (typeof body.system === 'string' && body.system.length > 0) {
    messages.push({ role: 'system', content: body.system });
  } else if (Array.isArray(body.system)) {
    const sysText = body.system
      .map((blk) => {
        if (typeof blk === 'string') return blk;
        if (blk && typeof blk === 'object' && typeof (blk as Record<string, unknown>).text === 'string') {
          return String((blk as Record<string, unknown>).text);
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
    if (sysText) {
      messages.push({ role: 'system', content: sysText });
    }
  }

  // 2. Conversation turns
  const inputMessages = Array.isArray(body.messages) ? body.messages : [];
  for (const rawMsg of inputMessages) {
    if (!rawMsg || typeof rawMsg !== 'object') continue;
    const msg = rawMsg as Record<string, unknown>;
    const role = String(msg.role || 'user');
    const content = msg.content;

    if (typeof content === 'string') {
      messages.push({ role, content });
      continue;
    }

    if (!Array.isArray(content)) {
      messages.push({ role, content: content == null ? '' : String(content) });
      continue;
    }

    if (role === 'user') {
      const userParts: Array<Record<string, unknown>> = [];
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== 'object') continue;
        const blk = rawBlock as Record<string, unknown>;
        const type = String(blk.type || '');
        if (type === 'tool_result') {
          messages.push({
            role: 'tool',
            tool_call_id: String(blk.tool_use_id || ''),
            content: stringifyToolResultContent(blk.content),
          });
        } else if (type === 'text') {
          userParts.push({ type: 'text', text: String(blk.text ?? '') });
        } else if (type === 'image') {
          const src = blk.source as Record<string, unknown> | undefined;
          if (src && src.type === 'base64' && typeof src.data === 'string') {
            const mediaType = String(src.media_type || 'image/png');
            userParts.push({
              type: 'image_url',
              image_url: { url: `data:${mediaType};base64,${src.data}` },
            });
          } else if (src && src.type === 'url' && typeof src.url === 'string') {
            userParts.push({
              type: 'image_url',
              image_url: { url: src.url },
            });
          }
        }
      }
      if (userParts.length > 0) {
        const allText = userParts.every((p) => p.type === 'text');
        messages.push({
          role: 'user',
          content: allText ? userParts.map((p) => String(p.text)).join('\n') : userParts,
        });
      }
      continue;
    }

    if (role === 'assistant') {
      const thinkingParts: string[] = [];
      const textParts: string[] = [];
      const toolCalls: Array<Record<string, unknown>> = [];

      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== 'object') continue;
        const blk = rawBlock as Record<string, unknown>;
        const type = String(blk.type || '');
        if (type === 'thinking') {
          if (typeof blk.thinking === 'string') {
            thinkingParts.push(blk.thinking);
          }
        } else if (type === 'text') {
          if (typeof blk.text === 'string') {
            textParts.push(blk.text);
          }
        } else if (type === 'tool_use') {
          toolCalls.push({
            id: String(blk.id || genId('call')),
            type: 'function',
            function: {
              name: String(blk.name || ''),
              arguments:
                typeof blk.input === 'string' ? blk.input : JSON.stringify(blk.input ?? {}),
            },
          });
        }
      }

      const oaAssistant: Record<string, unknown> = {
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('') : toolCalls.length > 0 ? null : '',
      };
      if (thinkingParts.length > 0) {
        oaAssistant.reasoning_content = thinkingParts.join('');
      }
      if (toolCalls.length > 0) {
        oaAssistant.tool_calls = toolCalls;
      }
      messages.push(oaAssistant);
    }
  }

  const out: Record<string, unknown> = {
    model: resolvedModel || String(body.model || ''),
    messages,
  };

  if (typeof body.max_tokens === 'number') out.max_tokens = body.max_tokens;
  if (typeof body.temperature === 'number') out.temperature = body.temperature;
  if (typeof body.top_p === 'number') out.top_p = body.top_p;
  if (typeof body.stream === 'boolean') out.stream = body.stream;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) {
    out.stop = body.stop_sequences;
  }

  // 3. Tools & tool_choice
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    out.tools = body.tools.map((rawTool) => {
      const t = rawTool as Record<string, unknown>;
      return {
        type: 'function',
        function: {
          name: String(t.name || ''),
          description: typeof t.description === 'string' ? t.description : undefined,
          parameters: t.input_schema || { type: 'object', properties: {} },
        },
      };
    });
  }

  if (body.tool_choice && typeof body.tool_choice === 'object') {
    const tc = body.tool_choice as Record<string, unknown>;
    if (tc.type === 'auto') out.tool_choice = 'auto';
    else if (tc.type === 'any') out.tool_choice = 'required';
    else if (tc.type === 'none') out.tool_choice = 'none';
    else if (tc.type === 'tool' && typeof tc.name === 'string') {
      out.tool_choice = { type: 'function', function: { name: tc.name } };
    }
  }

  return out;
}

function mapOpenAiFinishReasonToAnthropic(reason: unknown): string {
  switch (reason) {
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'length':
      return 'max_tokens';
    case 'stop':
    default:
      return 'end_turn';
  }
}

function mapAnthropicStopReasonToOpenAi(reason: unknown): string {
  switch (reason) {
    case 'tool_use':
      return 'tool_calls';
    case 'max_tokens':
      return 'length';
    case 'end_turn':
    case 'stop_sequence':
    default:
      return 'stop';
  }
}

/**
 * Translate a non-streaming OpenAI Chat Completions JSON response into Anthropic Messages JSON.
 * Preserves `reasoning_content` verbatim as an Anthropic `thinking` content block.
 */
export function openAiResponseToAnthropic(
  oa: Record<string, unknown>,
  fallbackModel = ''
): Record<string, unknown> {
  const choices = Array.isArray(oa.choices) ? (oa.choices as Array<Record<string, unknown>>) : [];
  const first = choices[0] || {};
  const msg = (first.message && typeof first.message === 'object'
    ? first.message
    : {}) as Record<string, unknown>;

  const content: Array<Record<string, unknown>> = [];

  const reasoning =
    typeof msg.reasoning_content === 'string'
      ? msg.reasoning_content
      : typeof msg.reasoning === 'string'
        ? msg.reasoning
        : '';
  if (reasoning.length > 0) {
    content.push({ type: 'thinking', thinking: reasoning });
  }

  if (typeof msg.content === 'string' && msg.content.length > 0) {
    content.push({ type: 'text', text: msg.content });
  }

  if (Array.isArray(msg.tool_calls)) {
    for (const rawTc of msg.tool_calls) {
      if (!rawTc || typeof rawTc !== 'object') continue;
      const tc = rawTc as Record<string, unknown>;
      const fn = (tc.function && typeof tc.function === 'object'
        ? tc.function
        : {}) as Record<string, unknown>;
      content.push({
        type: 'tool_use',
        id: String(tc.id || genId('toolu')),
        name: String(fn.name || ''),
        input: safeParseJsonObject(fn.arguments),
      });
    }
  }

  const usage = (oa.usage && typeof oa.usage === 'object'
    ? oa.usage
    : {}) as Record<string, unknown>;

  const rawId = typeof oa.id === 'string' && oa.id ? oa.id : genId('msg');
  const msgId = rawId.startsWith('msg_') ? rawId : `msg_${rawId.replace(/^chatcmpl[-_]?/, '')}`;

  return {
    id: msgId,
    type: 'message',
    role: 'assistant',
    model: String(oa.model || fallbackModel),
    content,
    stop_reason: mapOpenAiFinishReasonToAnthropic(first.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0,
      output_tokens: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0,
    },
  };
}

/**
 * Translate an OpenAI Chat Completions request payload into an Anthropic Messages API payload.
 * Preserves system messages, multi-turn history, tools/tool_calls/tool results, and `reasoning_content` verbatim.
 */
export function openAiRequestToAnthropic(
  body: Record<string, unknown>,
  resolvedModel?: string
): Record<string, unknown> {
  const systemParts: string[] = [];
  const anthMessages: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [];

  const pushMessage = (role: 'user' | 'assistant', blocks: Array<Record<string, unknown>>) => {
    if (blocks.length === 0) return;
    const prev = anthMessages[anthMessages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      anthMessages.push({ role, content: [...blocks] });
    }
  };

  const inputMessages = Array.isArray(body.messages) ? body.messages : [];
  for (const rawMsg of inputMessages) {
    if (!rawMsg || typeof rawMsg !== 'object') continue;
    const msg = rawMsg as Record<string, unknown>;
    const role = String(msg.role || 'user');

    if (role === 'system' || role === 'developer') {
      if (typeof msg.content === 'string' && msg.content.length > 0) {
        systemParts.push(msg.content);
      } else if (Array.isArray(msg.content)) {
        const joined = msg.content
          .map((p) => (p && typeof p === 'object' && typeof (p as Record<string, unknown>).text === 'string'
            ? String((p as Record<string, unknown>).text)
            : ''))
          .filter(Boolean)
          .join('\n');
        if (joined) systemParts.push(joined);
      }
      continue;
    }

    if (role === 'tool') {
      pushMessage('user', [
        {
          type: 'tool_result',
          tool_use_id: String(msg.tool_call_id || ''),
          content: stringifyToolResultContent(msg.content),
        },
      ]);
      continue;
    }

    if (role === 'user') {
      if (typeof msg.content === 'string') {
        pushMessage('user', [{ type: 'text', text: msg.content }]);
      } else if (Array.isArray(msg.content)) {
        const blocks: Array<Record<string, unknown>> = [];
        for (const rawPart of msg.content) {
          if (!rawPart || typeof rawPart !== 'object') continue;
          const part = rawPart as Record<string, unknown>;
          if (part.type === 'text' && typeof part.text === 'string') {
            blocks.push({ type: 'text', text: part.text });
          } else if (part.type === 'image_url') {
            const imgObj = part.image_url as Record<string, unknown> | undefined;
            const url = typeof imgObj?.url === 'string' ? imgObj.url : '';
            const dataMatch = url.match(/^data:([^;]+);base64,(.+)$/);
            if (dataMatch) {
              blocks.push({
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: dataMatch[1],
                  data: dataMatch[2],
                },
              });
            } else if (url) {
              blocks.push({
                type: 'image',
                source: { type: 'url', url },
              });
            }
          }
        }
        pushMessage('user', blocks);
      }
      continue;
    }

    if (role === 'assistant') {
      const blocks: Array<Record<string, unknown>> = [];
      const reasoning =
        typeof msg.reasoning_content === 'string'
          ? msg.reasoning_content
          : typeof msg.reasoning === 'string'
            ? msg.reasoning
            : '';
      if (reasoning.length > 0) {
        blocks.push({ type: 'thinking', thinking: reasoning });
      }
      if (typeof msg.content === 'string' && msg.content.length > 0) {
        blocks.push({ type: 'text', text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const rawPart of msg.content) {
          if (rawPart && typeof rawPart === 'object' && (rawPart as Record<string, unknown>).type === 'text') {
            blocks.push({ type: 'text', text: String((rawPart as Record<string, unknown>).text ?? '') });
          }
        }
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const rawTc of msg.tool_calls) {
          if (!rawTc || typeof rawTc !== 'object') continue;
          const tc = rawTc as Record<string, unknown>;
          const fn = (tc.function && typeof tc.function === 'object'
            ? tc.function
            : {}) as Record<string, unknown>;
          blocks.push({
            type: 'tool_use',
            id: String(tc.id || genId('toolu')),
            name: String(fn.name || ''),
            input: safeParseJsonObject(fn.arguments),
          });
        }
      }
      pushMessage('assistant', blocks);
    }
  }

  const maxTokensRaw =
    typeof body.max_completion_tokens === 'number'
      ? body.max_completion_tokens
      : typeof body.max_tokens === 'number'
        ? body.max_tokens
        : 4096;

  const out: Record<string, unknown> = {
    model: resolvedModel || String(body.model || ''),
    max_tokens: maxTokensRaw,
    messages: anthMessages.map((m) =>
      m.content.length === 1 && m.content[0].type === 'text'
        ? { role: m.role, content: m.content[0].text }
        : { role: m.role, content: m.content }
    ),
  };

  if (systemParts.length > 0) {
    out.system = systemParts.join('\n\n');
  }
  if (typeof body.temperature === 'number') out.temperature = body.temperature;
  if (typeof body.top_p === 'number') out.top_p = body.top_p;
  if (typeof body.stream === 'boolean') out.stream = body.stream;
  if (typeof body.stop === 'string') {
    out.stop_sequences = [body.stop];
  } else if (Array.isArray(body.stop) && body.stop.length > 0) {
    out.stop_sequences = body.stop.map((s) => String(s));
  }

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    out.tools = body.tools.map((rawTool) => {
      const t = rawTool as Record<string, unknown>;
      const fn = (t.function && typeof t.function === 'object'
        ? t.function
        : t) as Record<string, unknown>;
      return {
        name: String(fn.name || ''),
        description: typeof fn.description === 'string' ? fn.description : undefined,
        input_schema: fn.parameters || { type: 'object', properties: {} },
      };
    });
  }

  if (typeof body.tool_choice === 'string') {
    if (body.tool_choice === 'auto') out.tool_choice = { type: 'auto' };
    else if (body.tool_choice === 'required') out.tool_choice = { type: 'any' };
    else if (body.tool_choice === 'none') out.tool_choice = { type: 'none' };
  } else if (body.tool_choice && typeof body.tool_choice === 'object') {
    const tc = body.tool_choice as Record<string, unknown>;
    const fn = tc.function as Record<string, unknown> | undefined;
    if (fn && typeof fn.name === 'string') {
      out.tool_choice = { type: 'tool', name: fn.name };
    }
  }

  return out;
}

/**
 * Translate a non-streaming Anthropic Messages JSON response into OpenAI Chat Completions JSON.
 * Preserves Anthropic `thinking` content blocks verbatim as `message.reasoning_content`.
 */
export function anthropicResponseToOpenAi(
  anth: Record<string, unknown>,
  fallbackModel = ''
): Record<string, unknown> {
  const blocks = Array.isArray(anth.content)
    ? (anth.content as Array<Record<string, unknown>>)
    : [];

  const thinkingParts: string[] = [];
  const textParts: string[] = [];
  const toolCalls: Array<Record<string, unknown>> = [];

  for (const blk of blocks) {
    if (!blk || typeof blk !== 'object') continue;
    if (blk.type === 'thinking' && typeof blk.thinking === 'string') {
      thinkingParts.push(blk.thinking);
    } else if (blk.type === 'text' && typeof blk.text === 'string') {
      textParts.push(blk.text);
    } else if (blk.type === 'tool_use') {
      toolCalls.push({
        id: String(blk.id || genId('call')),
        type: 'function',
        function: {
          name: String(blk.name || ''),
          arguments:
            typeof blk.input === 'string' ? blk.input : JSON.stringify(blk.input ?? {}),
        },
      });
    }
  }

  const message: Record<string, unknown> = {
    role: 'assistant',
    content: textParts.length > 0 ? textParts.join('') : toolCalls.length > 0 ? null : '',
  };
  if (thinkingParts.length > 0) {
    message.reasoning_content = thinkingParts.join('');
  }
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }

  const usage = (anth.usage && typeof anth.usage === 'object'
    ? anth.usage
    : {}) as Record<string, unknown>;
  const promptTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0;
  const completionTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0;

  const rawId = typeof anth.id === 'string' && anth.id ? anth.id : genId('chatcmpl');
  const oaId = rawId.startsWith('chatcmpl') ? rawId : `chatcmpl-${rawId.replace(/^msg_/, '')}`;

  return {
    id: oaId,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: String(anth.model || fallbackModel),
    choices: [
      {
        index: 0,
        message,
        finish_reason: mapAnthropicStopReasonToOpenAi(anth.stop_reason),
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

/* ==========================================================================
 * OpenAI Responses API (/v1/responses) <-> OpenAI Chat Translation
 * ========================================================================== */

function normalizeResponsesContentParts(content: unknown): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    return content == null ? '' : String(content);
  }
  const parts: Array<Record<string, unknown>> = [];
  for (const rawPart of content) {
    if (typeof rawPart === 'string') {
      parts.push({ type: 'text', text: rawPart });
      continue;
    }
    if (!rawPart || typeof rawPart !== 'object') continue;
    const part = rawPart as Record<string, unknown>;
    const type = String(part.type || '');
    if (type === 'input_text' || type === 'output_text' || type === 'text') {
      parts.push({ type: 'text', text: String(part.text ?? '') });
    } else if (type === 'input_image') {
      const imgVal = part.image_url;
      const url =
        typeof imgVal === 'string'
          ? imgVal
          : imgVal && typeof imgVal === 'object' && typeof (imgVal as Record<string, unknown>).url === 'string'
            ? String((imgVal as Record<string, unknown>).url)
            : typeof part.url === 'string'
              ? part.url
              : '';
      if (url) {
        parts.push({ type: 'image_url', image_url: { url } });
      }
    } else if (type === 'image_url' && part.image_url) {
      parts.push(part);
    } else if (typeof part.text === 'string') {
      parts.push({ type: 'text', text: part.text });
    }
  }
  if (parts.length === 0) return '';
  if (parts.every((p) => p.type === 'text')) {
    return parts.map((p) => String(p.text ?? '')).join('\n');
  }
  return parts;
}

/**
 * Translate an OpenAI Responses API (/v1/responses) request payload into
 * an OpenAI Chat Completions (/v1/chat/completions) request payload.
 */
export function responsesRequestToOpenAiChat(
  body: Record<string, unknown>,
  resolvedModel?: string
): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];

  if (typeof body.instructions === 'string' && body.instructions.length > 0) {
    messages.push({ role: 'system', content: body.instructions });
  }

  const input = body.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const rawItem of input) {
      if (typeof rawItem === 'string') {
        messages.push({ role: 'user', content: rawItem });
        continue;
      }
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as Record<string, unknown>;
      const type = String(item.type || '');

      if (type === 'function_call') {
        const callId = String(item.call_id || item.id || genId('call'));
        const fnName = String(item.name || '');
        const fnArgs =
          typeof item.arguments === 'string'
            ? item.arguments
            : JSON.stringify(item.arguments ?? {});
        const toolCall = {
          id: callId,
          type: 'function',
          function: {
            name: fnName,
            arguments: fnArgs,
          },
        };
        const prev = messages[messages.length - 1];
        if (prev && prev.role === 'assistant') {
          const existing = Array.isArray(prev.tool_calls)
            ? (prev.tool_calls as Array<Record<string, unknown>>)
            : [];
          prev.tool_calls = [...existing, toolCall];
        } else {
          messages.push({
            role: 'assistant',
            content: null,
            tool_calls: [toolCall],
          });
        }
        continue;
      }

      if (type === 'function_call_output') {
        messages.push({
          role: 'tool',
          tool_call_id: String(item.call_id || item.id || ''),
          content: stringifyToolResultContent(item.output),
        });
        continue;
      }

      if (type === 'reasoning') {
        continue;
      }

      // Standard message item ({ type: 'message', role, content }) or shorthand { role, content }
      const rawRole = String(item.role || 'user');
      const role = rawRole === 'developer' ? 'system' : rawRole;
      const normalizedContent = normalizeResponsesContentParts(item.content);
      messages.push({ role, content: normalizedContent });
    }
  } else if (Array.isArray(body.messages)) {
    // Defensive fallback if caller sent messages instead of input
    for (const rawMsg of body.messages) {
      if (rawMsg && typeof rawMsg === 'object') {
        messages.push(rawMsg as Record<string, unknown>);
      }
    }
  }

  const out: Record<string, unknown> = {
    model: resolvedModel || String(body.model || ''),
    messages,
  };

  if (typeof body.max_output_tokens === 'number') {
    out.max_tokens = body.max_output_tokens;
  } else if (typeof body.max_tokens === 'number') {
    out.max_tokens = body.max_tokens;
  }
  if (typeof body.temperature === 'number') out.temperature = body.temperature;
  if (typeof body.top_p === 'number') out.top_p = body.top_p;
  if (typeof body.stream === 'boolean') out.stream = body.stream;

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const mappedTools: Array<Record<string, unknown>> = [];
    for (const rawTool of body.tools) {
      if (!rawTool || typeof rawTool !== 'object') continue;
      const t = rawTool as Record<string, unknown>;
      const fnObj =
        t.function && typeof t.function === 'object'
          ? (t.function as Record<string, unknown>)
          : t;
      const name = typeof fnObj.name === 'string' ? fnObj.name : '';
      if (!name) continue;
      mappedTools.push({
        type: 'function',
        function: {
          name,
          ...(typeof fnObj.description === 'string' ? { description: fnObj.description } : {}),
          parameters: fnObj.parameters || { type: 'object', properties: {} },
        },
      });
    }
    if (mappedTools.length > 0) {
      out.tools = mappedTools;
    }
  }

  if (typeof body.tool_choice === 'string') {
    out.tool_choice = body.tool_choice;
  } else if (body.tool_choice && typeof body.tool_choice === 'object') {
    const tc = body.tool_choice as Record<string, unknown>;
    if (tc.type === 'function' && typeof tc.name === 'string') {
      out.tool_choice = { type: 'function', function: { name: tc.name } };
    } else if (tc.type === 'function' && tc.function && typeof tc.function === 'object') {
      out.tool_choice = tc;
    }
  }

  return out;
}

/**
 * Translate a non-streaming OpenAI Chat Completions JSON response into
 * an OpenAI Responses API (/v1/responses) JSON response, preserving caller's requested model alias.
 */
export function openAiChatToResponsesJson(
  oa: Record<string, unknown>,
  requestedModel = ''
): Record<string, unknown> {
  const choices = Array.isArray(oa.choices) ? (oa.choices as Array<Record<string, unknown>>) : [];
  const first = choices[0] || {};
  const msg = (first.message && typeof first.message === 'object'
    ? first.message
    : {}) as Record<string, unknown>;

  const text = typeof msg.content === 'string' ? msg.content : '';
  const toolCalls = Array.isArray(msg.tool_calls)
    ? (msg.tool_calls as Array<Record<string, unknown>>)
    : [];

  const output: Array<Record<string, unknown>> = [];

  if (text.length > 0 || toolCalls.length === 0) {
    output.push({
      id: genId('msg'),
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [
        {
          type: 'output_text',
          text,
          annotations: [],
        },
      ],
    });
  }

  for (const rawTc of toolCalls) {
    if (!rawTc || typeof rawTc !== 'object') continue;
    const fn = (rawTc.function && typeof rawTc.function === 'object'
      ? rawTc.function
      : {}) as Record<string, unknown>;
    output.push({
      id: genId('fc'),
      type: 'function_call',
      status: 'completed',
      call_id: String(rawTc.id || genId('call')),
      name: String(fn.name || ''),
      arguments:
        typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
    });
  }

  const usage = (oa.usage && typeof oa.usage === 'object'
    ? oa.usage
    : {}) as Record<string, unknown>;
  const inputTokens = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0;
  const outputTokens = typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0;
  const totalTokens =
    typeof usage.total_tokens === 'number' ? usage.total_tokens : inputTokens + outputTokens;

  const rawId = typeof oa.id === 'string' && oa.id ? oa.id : genId('resp');
  const respId = rawId.startsWith('resp_')
    ? rawId
    : `resp_${rawId.replace(/^(?:chatcmpl|msg)[-_]?/, '')}`;

  return {
    id: respId,
    object: 'response',
    created_at: typeof oa.created === 'number' ? oa.created : Math.floor(Date.now() / 1000),
    status: 'completed',
    model: requestedModel || String(oa.model || ''),
    output,
    output_text: text,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: totalTokens,
    },
  };
}

/* ==========================================================================
 * Real-Time SSE Stream Translators
 * ========================================================================== */

export interface SseStreamTransformer {
  push(chunk: string): string;
  finish(): string;
}

function formatAnthropicSse(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function formatOpenAiSse(data: Record<string, unknown>): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

/**
 * Stateful OpenAI SSE -> Anthropic Messages SSE translator.
 * Maps `delta.reasoning_content` -> `thinking_delta`, `delta.content` -> `text_delta`,
 * and `delta.tool_calls` -> `tool_use` + `input_json_delta`.
 */
export function createOpenAiToAnthropicSseTransformer(fallbackModel = ''): SseStreamTransformer {
  let buffer = '';
  let messageStarted = false;
  let finished = false;
  let messageId = genId('msg');
  let model = fallbackModel;
  let nextBlockIndex = 0;
  let activeBlockType: null | 'thinking' | 'text' | 'tool_use' = null;
  let activeBlockIndex = -1;
  let activeToolCallIdx = -1;
  const toolCallBlockMap = new Map<number, { blockIndex: number; id: string; name: string }>();
  let finishReason: string | null = null;
  let inputTokens = 0;
  let outputTokens = 0;

  const ensureMessageStart = (out: string[]) => {
    if (messageStarted) return;
    messageStarted = true;
    out.push(
      formatAnthropicSse('message_start', {
        type: 'message_start',
        message: {
          id: messageId,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: inputTokens, output_tokens: 0 },
        },
      })
    );
  };

  const closeActiveBlock = (out: string[]) => {
    if (activeBlockType === null) return;
    out.push(
      formatAnthropicSse('content_block_stop', {
        type: 'content_block_stop',
        index: activeBlockIndex,
      })
    );
    activeBlockType = null;
    activeBlockIndex = -1;
    activeToolCallIdx = -1;
  };

  const processDataPayload = (payload: string, out: string[]) => {
    const trimmed = payload.trim();
    if (!trimmed) return;
    if (trimmed === '[DONE]') {
      return;
    }

    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof chunk.id === 'string' && chunk.id && !messageStarted) {
      messageId = chunk.id.startsWith('msg_')
        ? chunk.id
        : `msg_${chunk.id.replace(/^chatcmpl[-_]?/, '')}`;
    }
    if (typeof chunk.model === 'string' && chunk.model) {
      model = chunk.model;
    }

    const usage = chunk.usage as Record<string, unknown> | undefined;
    if (usage && typeof usage === 'object') {
      if (typeof usage.prompt_tokens === 'number') inputTokens = usage.prompt_tokens;
      if (typeof usage.completion_tokens === 'number') outputTokens = usage.completion_tokens;
    }

    const choices = Array.isArray(chunk.choices)
      ? (chunk.choices as Array<Record<string, unknown>>)
      : [];
    const choice = choices[0];
    if (!choice) return;

    ensureMessageStart(out);

    const delta = (choice.delta && typeof choice.delta === 'object'
      ? choice.delta
      : {}) as Record<string, unknown>;

    const reasoning =
      typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string'
          ? delta.reasoning
          : '';
    if (reasoning.length > 0) {
      if (activeBlockType !== 'thinking') {
        closeActiveBlock(out);
        activeBlockType = 'thinking';
        activeBlockIndex = nextBlockIndex++;
        out.push(
          formatAnthropicSse('content_block_start', {
            type: 'content_block_start',
            index: activeBlockIndex,
            content_block: { type: 'thinking', thinking: '' },
          })
        );
      }
      out.push(
        formatAnthropicSse('content_block_delta', {
          type: 'content_block_delta',
          index: activeBlockIndex,
          delta: { type: 'thinking_delta', thinking: reasoning },
        })
      );
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      if (activeBlockType !== 'text') {
        closeActiveBlock(out);
        activeBlockType = 'text';
        activeBlockIndex = nextBlockIndex++;
        out.push(
          formatAnthropicSse('content_block_start', {
            type: 'content_block_start',
            index: activeBlockIndex,
            content_block: { type: 'text', text: '' },
          })
        );
      }
      out.push(
        formatAnthropicSse('content_block_delta', {
          type: 'content_block_delta',
          index: activeBlockIndex,
          delta: { type: 'text_delta', text: delta.content },
        })
      );
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const rawTc of delta.tool_calls) {
        if (!rawTc || typeof rawTc !== 'object') continue;
        const tc = rawTc as Record<string, unknown>;
        const tcIdx = typeof tc.index === 'number' ? tc.index : 0;
        const fn = (tc.function && typeof tc.function === 'object'
          ? tc.function
          : {}) as Record<string, unknown>;

        let tracked = toolCallBlockMap.get(tcIdx);
        if (!tracked) {
          closeActiveBlock(out);
          const blockIndex = nextBlockIndex++;
          const id = typeof tc.id === 'string' && tc.id ? tc.id : genId('toolu');
          const name = typeof fn.name === 'string' ? fn.name : '';
          tracked = { blockIndex, id, name };
          toolCallBlockMap.set(tcIdx, tracked);
          activeBlockType = 'tool_use';
          activeBlockIndex = blockIndex;
          activeToolCallIdx = tcIdx;
          out.push(
            formatAnthropicSse('content_block_start', {
              type: 'content_block_start',
              index: blockIndex,
              content_block: {
                type: 'tool_use',
                id,
                name,
                input: {},
              },
            })
          );
        } else if (activeToolCallIdx !== tcIdx) {
          activeBlockType = 'tool_use';
          activeBlockIndex = tracked.blockIndex;
          activeToolCallIdx = tcIdx;
        }

        if (typeof fn.arguments === 'string' && fn.arguments.length > 0) {
          out.push(
            formatAnthropicSse('content_block_delta', {
              type: 'content_block_delta',
              index: tracked.blockIndex,
              delta: { type: 'input_json_delta', partial_json: fn.arguments },
            })
          );
        }
      }
    }

    if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
      finishReason = choice.finish_reason;
    }
  };

  const drainBuffer = (flushAll: boolean, out: string[]) => {
    const normalized = buffer.replace(/\r\n/g, '\n');
    const frames = normalized.split('\n\n');
    if (!flushAll) {
      buffer = frames.pop() ?? '';
    } else {
      buffer = '';
    }

    for (const frame of frames) {
      if (!frame.trim()) continue;
      const dataLines: string[] = [];
      for (const line of frame.split('\n')) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        processDataPayload(dataLines.join('\n'), out);
      }
    }
  };

  return {
    push(chunk: string): string {
      if (finished) return '';
      buffer += chunk;
      const out: string[] = [];
      drainBuffer(false, out);
      return out.join('');
    },
    finish(): string {
      if (finished) return '';
      finished = true;
      const out: string[] = [];
      drainBuffer(true, out);
      ensureMessageStart(out);
      closeActiveBlock(out);
      out.push(
        formatAnthropicSse('message_delta', {
          type: 'message_delta',
          delta: {
            stop_reason: mapOpenAiFinishReasonToAnthropic(finishReason),
            stop_sequence: null,
          },
          usage: { output_tokens: outputTokens },
        })
      );
      out.push(formatAnthropicSse('message_stop', { type: 'message_stop' }));
      return out.join('');
    },
  };
}

/**
 * Stateful Anthropic Messages SSE -> OpenAI Chat Completions SSE translator.
 * Maps `thinking_delta` -> `delta.reasoning_content`, `text_delta` -> `delta.content`,
 * and `tool_use` + `input_json_delta` -> `delta.tool_calls`.
 */
export function createAnthropicToOpenAiSseTransformer(fallbackModel = ''): SseStreamTransformer {
  let buffer = '';
  let doneSent = false;
  let sentRole = false;
  let oaId = `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
  let model = fallbackModel;
  const created = Math.floor(Date.now() / 1000);
  const blockIndexToToolIdx = new Map<number, number>();
  let nextToolIdx = 0;
  let inputTokens = 0;
  let outputTokens = 0;

  const makeChunk = (
    delta: Record<string, unknown>,
    finishReason: string | null = null,
    usage?: Record<string, number>
  ): string => {
    const payload: Record<string, unknown> = {
      id: oaId,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [
        {
          index: 0,
          delta,
          finish_reason: finishReason,
        },
      ],
    };
    if (usage) {
      payload.usage = usage;
    }
    return formatOpenAiSse(payload);
  };

  const ensureRole = (out: string[]) => {
    if (sentRole) return;
    sentRole = true;
    out.push(makeChunk({ role: 'assistant' }));
  };

  const processEvent = (eventName: string, dataText: string, out: string[]) => {
    const trimmed = dataText.trim();
    if (!trimmed) return;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = String(payload.type || eventName || '');

    if (type === 'message_start') {
      const msg = payload.message as Record<string, unknown> | undefined;
      if (msg) {
        if (typeof msg.id === 'string' && msg.id) {
          oaId = msg.id.startsWith('chatcmpl')
            ? msg.id
            : `chatcmpl-${msg.id.replace(/^msg_/, '')}`;
        }
        if (typeof msg.model === 'string' && msg.model) {
          model = msg.model;
        }
        const usage = msg.usage as Record<string, unknown> | undefined;
        if (usage && typeof usage.input_tokens === 'number') {
          inputTokens = usage.input_tokens;
        }
      }
      ensureRole(out);
      return;
    }

    if (type === 'content_block_start') {
      ensureRole(out);
      const idx = typeof payload.index === 'number' ? payload.index : 0;
      const cb = payload.content_block as Record<string, unknown> | undefined;
      if (!cb) return;
      if (cb.type === 'tool_use') {
        const toolIdx = nextToolIdx++;
        blockIndexToToolIdx.set(idx, toolIdx);
        out.push(
          makeChunk({
            tool_calls: [
              {
                index: toolIdx,
                id: String(cb.id || genId('call')),
                type: 'function',
                function: {
                  name: String(cb.name || ''),
                  arguments: '',
                },
              },
            ],
          })
        );
      } else if (cb.type === 'thinking' && typeof cb.thinking === 'string' && cb.thinking.length > 0) {
        out.push(makeChunk({ reasoning_content: cb.thinking }));
      } else if (cb.type === 'text' && typeof cb.text === 'string' && cb.text.length > 0) {
        out.push(makeChunk({ content: cb.text }));
      }
      return;
    }

    if (type === 'content_block_delta') {
      ensureRole(out);
      const idx = typeof payload.index === 'number' ? payload.index : 0;
      const delta = payload.delta as Record<string, unknown> | undefined;
      if (!delta) return;
      if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        out.push(makeChunk({ reasoning_content: delta.thinking }));
      } else if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        out.push(makeChunk({ content: delta.text }));
      } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const toolIdx = blockIndexToToolIdx.get(idx) ?? 0;
        out.push(
          makeChunk({
            tool_calls: [
              {
                index: toolIdx,
                function: {
                  arguments: delta.partial_json,
                },
              },
            ],
          })
        );
      }
      return;
    }

    if (type === 'message_delta') {
      ensureRole(out);
      const delta = payload.delta as Record<string, unknown> | undefined;
      const usage = payload.usage as Record<string, unknown> | undefined;
      if (usage && typeof usage.output_tokens === 'number') {
        outputTokens = usage.output_tokens;
      }
      const finishReason = mapAnthropicStopReasonToOpenAi(delta?.stop_reason);
      out.push(
        makeChunk({}, finishReason, {
          prompt_tokens: inputTokens,
          completion_tokens: outputTokens,
          total_tokens: inputTokens + outputTokens,
        })
      );
      return;
    }

    if (type === 'message_stop') {
      if (!doneSent) {
        doneSent = true;
        out.push('data: [DONE]\n\n');
      }
    }
  };

  const drainBuffer = (flushAll: boolean, out: string[]) => {
    const normalized = buffer.replace(/\r\n/g, '\n');
    const frames = normalized.split('\n\n');
    if (!flushAll) {
      buffer = frames.pop() ?? '';
    } else {
      buffer = '';
    }

    for (const frame of frames) {
      if (!frame.trim()) continue;
      let eventName = '';
      const dataLines: string[] = [];
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        processEvent(eventName, dataLines.join('\n'), out);
      }
    }
  };

  return {
    push(chunk: string): string {
      if (doneSent) return '';
      buffer += chunk;
      const out: string[] = [];
      drainBuffer(false, out);
      return out.join('');
    },
    finish(): string {
      const out: string[] = [];
      drainBuffer(true, out);
      if (!doneSent) {
        doneSent = true;
        out.push('data: [DONE]\n\n');
      }
      return out.join('');
    },
  };
}

function formatResponsesSse(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Stateful OpenAI Chat Completions SSE -> OpenAI Responses API (/v1/responses) SSE translator.
 * Emits response.created, response.output_text.delta, response.output_text.done,
 * function_call argument deltas, and response.completed while preserving the caller's requested model alias.
 */
export function createOpenAiChatToResponsesSseTransformer(requestedModel = ''): SseStreamTransformer {
  let buffer = '';
  let createdSent = false;
  let finished = false;
  let respId = genId('resp');
  const msgId = genId('msg');
  const createdAt = Math.floor(Date.now() / 1000);
  let model = requestedModel;
  let seq = 0;
  let nextOutputIndex = 0;
  let textStarted = false;
  let textDone = false;
  let textOutputIndex = -1;
  let accumulatedText = '';
  let inputTokens = 0;
  let outputTokens = 0;
  const toolCalls = new Map<
    number,
    { outputIndex: number; itemId: string; callId: string; name: string; arguments: string }
  >();

  const nextSeq = () => seq++;

  const ensureCreated = (out: string[]) => {
    if (createdSent) return;
    createdSent = true;
    out.push(
      formatResponsesSse('response.created', {
        type: 'response.created',
        sequence_number: nextSeq(),
        response: {
          id: respId,
          object: 'response',
          created_at: createdAt,
          status: 'in_progress',
          model,
          output: [],
        },
      })
    );
  };

  const ensureTextStarted = (out: string[]) => {
    if (textStarted) return;
    textStarted = true;
    textOutputIndex = nextOutputIndex++;
    out.push(
      formatResponsesSse('response.output_item.added', {
        type: 'response.output_item.added',
        sequence_number: nextSeq(),
        output_index: textOutputIndex,
        item: {
          id: msgId,
          type: 'message',
          status: 'in_progress',
          role: 'assistant',
          content: [],
        },
      })
    );
    out.push(
      formatResponsesSse('response.content_part.added', {
        type: 'response.content_part.added',
        sequence_number: nextSeq(),
        item_id: msgId,
        output_index: textOutputIndex,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      })
    );
  };

  const processDataPayload = (payload: string, out: string[]) => {
    const trimmed = payload.trim();
    if (!trimmed || trimmed === '[DONE]') return;

    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    if (!createdSent && typeof chunk.id === 'string' && chunk.id) {
      respId = chunk.id.startsWith('resp_')
        ? chunk.id
        : `resp_${chunk.id.replace(/^(?:chatcmpl|msg)[-_]?/, '')}`;
    }
    if (!requestedModel && typeof chunk.model === 'string' && chunk.model) {
      model = chunk.model;
    }

    const usage = chunk.usage as Record<string, unknown> | undefined;
    if (usage && typeof usage === 'object') {
      if (typeof usage.prompt_tokens === 'number') inputTokens = usage.prompt_tokens;
      if (typeof usage.completion_tokens === 'number') outputTokens = usage.completion_tokens;
    }

    const choices = Array.isArray(chunk.choices)
      ? (chunk.choices as Array<Record<string, unknown>>)
      : [];
    const choice = choices[0];
    if (!choice) return;

    ensureCreated(out);

    const delta = (choice.delta && typeof choice.delta === 'object'
      ? choice.delta
      : {}) as Record<string, unknown>;

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      ensureTextStarted(out);
      accumulatedText += delta.content;
      out.push(
        formatResponsesSse('response.output_text.delta', {
          type: 'response.output_text.delta',
          sequence_number: nextSeq(),
          item_id: msgId,
          output_index: textOutputIndex,
          content_index: 0,
          delta: delta.content,
        })
      );
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const rawTc of delta.tool_calls) {
        if (!rawTc || typeof rawTc !== 'object') continue;
        const tc = rawTc as Record<string, unknown>;
        const tcIdx = typeof tc.index === 'number' ? tc.index : 0;
        const fn = (tc.function && typeof tc.function === 'object'
          ? tc.function
          : {}) as Record<string, unknown>;

        let tracked = toolCalls.get(tcIdx);
        if (!tracked) {
          const outputIndex = nextOutputIndex++;
          const itemId = genId('fc');
          const callId = typeof tc.id === 'string' && tc.id ? tc.id : genId('call');
          const name = typeof fn.name === 'string' ? fn.name : '';
          tracked = { outputIndex, itemId, callId, name, arguments: '' };
          toolCalls.set(tcIdx, tracked);
          out.push(
            formatResponsesSse('response.output_item.added', {
              type: 'response.output_item.added',
              sequence_number: nextSeq(),
              output_index: outputIndex,
              item: {
                id: itemId,
                type: 'function_call',
                status: 'in_progress',
                call_id: callId,
                name,
                arguments: '',
              },
            })
          );
        } else if (typeof fn.name === 'string' && fn.name && !tracked.name) {
          tracked.name = fn.name;
        }

        if (typeof fn.arguments === 'string' && fn.arguments.length > 0) {
          tracked.arguments += fn.arguments;
          out.push(
            formatResponsesSse('response.function_call_arguments.delta', {
              type: 'response.function_call_arguments.delta',
              sequence_number: nextSeq(),
              item_id: tracked.itemId,
              output_index: tracked.outputIndex,
              delta: fn.arguments,
            })
          );
        }
      }
    }
  };

  const drainBuffer = (flushAll: boolean, out: string[]) => {
    const normalized = buffer.replace(/\r\n/g, '\n');
    const frames = normalized.split('\n\n');
    if (!flushAll) {
      buffer = frames.pop() ?? '';
    } else {
      buffer = '';
    }

    for (const frame of frames) {
      if (!frame.trim()) continue;
      const dataLines: string[] = [];
      for (const line of frame.split('\n')) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        processDataPayload(dataLines.join('\n'), out);
      }
    }
  };

  return {
    push(chunk: string): string {
      if (finished) return '';
      buffer += chunk;
      const out: string[] = [];
      drainBuffer(false, out);
      return out.join('');
    },
    finish(): string {
      if (finished) return '';
      finished = true;
      const out: string[] = [];
      drainBuffer(true, out);
      ensureCreated(out);

      const finalItems: Array<{ outputIndex: number; item: Record<string, unknown> }> = [];

      if (textStarted && !textDone) {
        textDone = true;
        out.push(
          formatResponsesSse('response.output_text.done', {
            type: 'response.output_text.done',
            sequence_number: nextSeq(),
            item_id: msgId,
            output_index: textOutputIndex,
            content_index: 0,
            text: accumulatedText,
          })
        );
        const messageItem: Record<string, unknown> = {
          id: msgId,
          type: 'message',
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: accumulatedText, annotations: [] }],
        };
        out.push(
          formatResponsesSse('response.content_part.done', {
            type: 'response.content_part.done',
            sequence_number: nextSeq(),
            item_id: msgId,
            output_index: textOutputIndex,
            content_index: 0,
            part: { type: 'output_text', text: accumulatedText, annotations: [] },
          })
        );
        out.push(
          formatResponsesSse('response.output_item.done', {
            type: 'response.output_item.done',
            sequence_number: nextSeq(),
            output_index: textOutputIndex,
            item: messageItem,
          })
        );
        finalItems.push({ outputIndex: textOutputIndex, item: messageItem });
      }

      const sortedTools = Array.from(toolCalls.values()).sort(
        (a, b) => a.outputIndex - b.outputIndex
      );
      for (const tc of sortedTools) {
        out.push(
          formatResponsesSse('response.function_call_arguments.done', {
            type: 'response.function_call_arguments.done',
            sequence_number: nextSeq(),
            item_id: tc.itemId,
            output_index: tc.outputIndex,
            call_id: tc.callId,
            name: tc.name,
            arguments: tc.arguments,
          })
        );
        const fcItem: Record<string, unknown> = {
          id: tc.itemId,
          type: 'function_call',
          status: 'completed',
          call_id: tc.callId,
          name: tc.name,
          arguments: tc.arguments,
        };
        out.push(
          formatResponsesSse('response.output_item.done', {
            type: 'response.output_item.done',
            sequence_number: nextSeq(),
            output_index: tc.outputIndex,
            item: fcItem,
          })
        );
        finalItems.push({ outputIndex: tc.outputIndex, item: fcItem });
      }

      if (finalItems.length === 0) {
        finalItems.push({
          outputIndex: 0,
          item: {
            id: msgId,
            type: 'message',
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text: '', annotations: [] }],
          },
        });
      }

      finalItems.sort((a, b) => a.outputIndex - b.outputIndex);

      out.push(
        formatResponsesSse('response.completed', {
          type: 'response.completed',
          sequence_number: nextSeq(),
          response: {
            id: respId,
            object: 'response',
            created_at: createdAt,
            status: 'completed',
            model,
            output: finalItems.map((entry) => entry.item),
            output_text: accumulatedText,
            usage: {
              input_tokens: inputTokens,
              output_tokens: outputTokens,
              total_tokens: inputTokens + outputTokens,
            },
          },
        })
      );

      return out.join('');
    },
  };
}

function chainSseTransformers(
  first: SseStreamTransformer,
  second: SseStreamTransformer
): SseStreamTransformer {
  return {
    push(chunk: string): string {
      const mid = first.push(chunk);
      return mid ? second.push(mid) : '';
    },
    finish(): string {
      const tailMid = first.finish();
      const pushed = tailMid ? second.push(tailMid) : '';
      return pushed + second.finish();
    },
  };
}

/* ==========================================================================
 * ModelGateway Runtime (Pools, Failover, Circuit Breaker, Probe, HTTP Proxy)
 * ========================================================================== */

interface ChannelMetricState {
  requests: number;
  successes: number;
  failures: number;
  failovers: number;
  consecutiveFailures: number;
  totalTtftMs: number;
  ttftSamples: number;
  ewmaLatencyMs: number | null;
  lastTtftMs: number | null;
  cooldownUntil: number;
  lastStatus?: number;
  lastError?: string;
  lastUsedAt?: string;
}

export interface ModelGatewayOptions {
  /** Directory where gateway-pools.json is stored (0600). */
  stateDir: string;
  /** Optional explicit pools file path override. */
  poolsFilePath?: string;
  /** Base exponential cooldown in ms (default 15000). */
  baseCooldownMs?: number;
  /** Max exponential cooldown in ms (default 300000). */
  maxCooldownMs?: number;
  /** Injectable clock for deterministic testing. */
  now?: () => number;
}

export class ModelGateway {
  readonly poolsFilePath: string;
  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly now: () => number;
  private pools: GatewayPoolConfig[] = [];
  private readonly metrics = new Map<string, ChannelMetricState>();
  private readonly sessionAffinity = new Map<string, { channelId: string; expiresAt: number }>();
  private affinityHits = 0;

  constructor(options: ModelGatewayOptions) {
    this.poolsFilePath = options.poolsFilePath
      ? path.resolve(options.poolsFilePath)
      : path.join(path.resolve(options.stateDir), 'gateway-pools.json');
    this.baseCooldownMs = options.baseCooldownMs ?? DEFAULT_BASE_COOLDOWN_MS;
    this.maxCooldownMs = options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
    this.loadPoolsFromDisk();
  }

  private getOrCreateMetric(channelId: string): ChannelMetricState {
    let m = this.metrics.get(channelId);
    if (!m) {
      m = {
        requests: 0,
        successes: 0,
        failures: 0,
        failovers: 0,
        consecutiveFailures: 0,
        totalTtftMs: 0,
        ttftSamples: 0,
        ewmaLatencyMs: null,
        lastTtftMs: null,
        cooldownUntil: 0,
      };
      this.metrics.set(channelId, m);
    }
    return m;
  }

  private loadPoolsFromDisk(): void {
    if (!fs.existsSync(this.poolsFilePath)) {
      this.pools = [];
      return;
    }
    try {
      const raw = fs.readFileSync(this.poolsFilePath, 'utf-8');
      const parsed = JSON.parse(raw) as { pools?: GatewayPoolConfig[] } | GatewayPoolConfig[];
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.pools) ? parsed.pools : [];
      this.pools = list.map((p, idx) => this.normalizePool(p, idx, new Map()));
    } catch {
      this.pools = [];
    }
  }

  private normalizePool(
    raw: GatewayPoolConfig,
    poolIndex: number,
    existingKeys: Map<string, string>
  ): GatewayPoolConfig {
    const id = String(raw.id || `pool-${poolIndex + 1}`).trim() || `pool-${poolIndex + 1}`;
    const rawName = String(raw.name || id).trim() || id;
    const name = rawName === '主力多通道弹药池（自动同步）' ? '默认模型通道池（自动同步）' : rawName;
    const channels = Array.isArray(raw.channels)
      ? raw.channels.map((ch, cIdx) => {
          const cid = String(ch.id || `${id}-ch-${cIdx + 1}`).trim() || `${id}-ch-${cIdx + 1}`;
          const incomingKey = typeof ch.apiKey === 'string' ? ch.apiKey.trim() : '';
          const preservedKey = existingKeys.get(cid) || '';
          const resolvedKey =
            !incomingKey || isMaskedPreviewPlaceholder(incomingKey)
              ? preservedKey
              : incomingKey;
          const protocol: ModelGatewayProtocol =
            ch.protocol === 'anthropic' ? 'anthropic' : 'openai';
          const normalized: GatewayChannelConfig = {
            id: cid,
            name: String(ch.name || cid).trim() || cid,
            protocol,
            baseUrl: String(ch.baseUrl || '').trim(),
            apiKey: resolvedKey,
            priority:
              typeof ch.priority === 'number' && Number.isFinite(ch.priority)
                ? ch.priority
                : cIdx + 1,
            weight:
              typeof ch.weight === 'number' && Number.isFinite(ch.weight) && ch.weight > 0
                ? ch.weight
                : 1,
            enabled: ch.enabled !== false,
          };
          if (ch.modelMap && typeof ch.modelMap === 'object') {
            const cleanMap: Record<string, string> = {};
            for (const [k, v] of Object.entries(ch.modelMap)) {
              if (k.trim() && typeof v === 'string' && v.trim()) {
                cleanMap[k.trim()] = v.trim();
              }
            }
            if (Object.keys(cleanMap).length > 0) normalized.modelMap = cleanMap;
          }
          if (typeof ch.defaultModel === 'string' && ch.defaultModel.trim()) {
            normalized.defaultModel = ch.defaultModel.trim();
          }
          if (typeof ch.timeoutMs === 'number' && ch.timeoutMs >= 1000) {
            normalized.timeoutMs = Math.floor(ch.timeoutMs);
          }
          if (typeof ch.anthropicVersion === 'string' && ch.anthropicVersion.trim()) {
            normalized.anthropicVersion = ch.anthropicVersion.trim();
          }
          if (ch.extraHeaders && typeof ch.extraHeaders === 'object') {
            const cleanHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(ch.extraHeaders)) {
              if (k.trim() && typeof v === 'string') {
                cleanHeaders[k.trim()] = v;
              }
            }
            if (Object.keys(cleanHeaders).length > 0) normalized.extraHeaders = cleanHeaders;
          }
          return normalized;
        })
      : [];

    const routingStrategy: GatewayRoutingStrategy =
      raw.routingStrategy === 'fast' ? 'fast' : 'priority';
    const enableAffinity = raw.enableAffinity !== false;

    return {
      id,
      name,
      description: typeof raw.description === 'string' ? raw.description.trim() : undefined,
      isDefault: Boolean(raw.isDefault),
      routingStrategy,
      enableAffinity,
      channels,
    };
  }

  getPublicPools(): GatewayPoolPublic[] {
    return this.pools.map(sanitizePool);
  }

  savePools(incomingPools: GatewayPoolConfig[]): GatewayPoolPublic[] {
    const existingKeys = new Map<string, string>();
    for (const pool of this.pools) {
      for (const ch of pool.channels) {
        if (ch.apiKey) {
          existingKeys.set(ch.id, ch.apiKey);
        }
      }
    }

    const list = Array.isArray(incomingPools) ? incomingPools : [];
    const normalized = list.map((p, idx) => this.normalizePool(p, idx, existingKeys));

    // Ensure at most one default pool (if none marked, leave first as effective default)
    let foundDefault = false;
    for (const p of normalized) {
      if (p.isDefault) {
        if (foundDefault) p.isDefault = false;
        else foundDefault = true;
      }
    }

    this.pools = normalized;
    writeSecureJson(this.poolsFilePath, {
      version: 1,
      updatedAt: new Date(this.now()).toISOString(),
      pools: this.pools,
    });
    return this.getPublicPools();
  }

  /** Internal read-only snapshot of pools including disk keys (never expose over public HTTP). */
  getPoolsInternal(): GatewayPoolConfig[] {
    return this.pools.map((p) => ({
      ...p,
      channels: p.channels.map((ch) => ({
        ...ch,
        ...(ch.modelMap ? { modelMap: { ...ch.modelMap } } : {}),
        ...(ch.extraHeaders ? { extraHeaders: { ...ch.extraHeaders } } : {}),
      })),
    }));
  }

  /**
   * Merge missing channels into the default pool (creating one if no pools exist),
   * deduplicating by protocol + normalized baseUrl + apiKey + defaultModel while
   * preserving all existing pools and their disk-stored keys.
   */
  mergeChannelsIntoDefaultPool(
    incomingChannels: GatewayChannelConfig[],
    defaultPoolMeta?: { id?: string; name?: string; description?: string }
  ): { imported: number; poolId: string; pools: GatewayPoolPublic[] } {
    const channelDedupKey = (ch: GatewayChannelConfig): string => {
      const protocol = ch.protocol === 'anthropic' ? 'anthropic' : 'openai';
      const base = String(ch.baseUrl || '').trim().replace(/\/+$/, '').toLowerCase();
      const key = String(ch.apiKey || '').trim();
      const model = String(ch.defaultModel || '').trim();
      return `${protocol}\0${base}\0${key}\0${model}`;
    };

    const existingPools = this.getPoolsInternal();
    const existingDedupKeys = new Set<string>();
    const existingIds = new Set<string>();
    for (const pool of existingPools) {
      for (const ch of pool.channels) {
        existingDedupKeys.add(channelDedupKey(ch));
        existingIds.add(ch.id);
      }
    }

    const toAdd: GatewayChannelConfig[] = [];
    for (const raw of incomingChannels) {
      if (!raw) continue;
      const baseUrl = String(raw.baseUrl || '').trim();
      const apiKey = String(raw.apiKey || '').trim();
      if (!baseUrl || !apiKey) continue;
      const candidate: GatewayChannelConfig = {
        ...raw,
        protocol: raw.protocol === 'anthropic' ? 'anthropic' : 'openai',
        baseUrl,
        apiKey,
        defaultModel: typeof raw.defaultModel === 'string' && raw.defaultModel.trim()
          ? raw.defaultModel.trim()
          : undefined,
        enabled: raw.enabled !== false,
      };
      const dedupKey = channelDedupKey(candidate);
      if (existingDedupKeys.has(dedupKey)) continue;

      let uniqueId = String(candidate.id || 'auto-channel').trim() || 'auto-channel';
      if (existingIds.has(uniqueId)) {
        let suffix = 2;
        while (existingIds.has(`${uniqueId}-${suffix}`)) {
          suffix += 1;
        }
        uniqueId = `${uniqueId}-${suffix}`;
      }
      candidate.id = uniqueId;
      existingDedupKeys.add(dedupKey);
      existingIds.add(uniqueId);
      toAdd.push(candidate);
    }

    const fallbackPoolId = defaultPoolMeta?.id?.trim() || 'default-auto';
    if (existingPools.length === 0) {
      if (toAdd.length === 0) {
        return { imported: 0, poolId: fallbackPoolId, pools: this.getPublicPools() };
      }
      const createdPool: GatewayPoolConfig = {
        id: fallbackPoolId,
        name: defaultPoolMeta?.name?.trim() || '默认模型通道池（自动同步）',
        description:
          defaultPoolMeta?.description?.trim() ||
          '自动同步自已配置的 Agent API 通道，支持按优先级自动故障转移与熔断',
        isDefault: true,
        channels: toAdd,
      };
      const saved = this.savePools([createdPool]);
      return { imported: toAdd.length, poolId: createdPool.id, pools: saved };
    }

    const targetIdx = existingPools.findIndex((p) => p.isDefault);
    const resolvedIdx = targetIdx >= 0 ? targetIdx : 0;
    const targetPool = existingPools[resolvedIdx];
    if (toAdd.length === 0) {
      return { imported: 0, poolId: targetPool.id, pools: this.getPublicPools() };
    }

    targetPool.channels = [...targetPool.channels, ...toAdd];
    const saved = this.savePools(existingPools);
    return { imported: toAdd.length, poolId: targetPool.id, pools: saved };
  }

  getHealth(): GatewayHealthResponse {
    const nowMs = this.now();
    let enabledChannels = 0;
    let healthyChannels = 0;
    for (const pool of this.pools) {
      for (const ch of pool.channels) {
        if (!ch.enabled) continue;
        enabledChannels++;
        const m = this.metrics.get(ch.id);
        if (!m || m.cooldownUntil <= nowMs) {
          healthyChannels++;
        }
      }
    }
    return {
      ok: true,
      poolCount: this.pools.length,
      enabledChannels,
      healthyChannels,
      affinityHits: this.affinityHits,
      responsesEndpoint: RESPONSES_ENDPOINT_PATH,
    };
  }

  getStats(): GatewayStatsResponse {
    const nowMs = this.now();
    const channels: GatewayChannelStats[] = [];
    let totalRequests = 0;
    let totalSuccesses = 0;
    let totalFailures = 0;
    let totalFailovers = 0;

    for (const pool of this.pools) {
      for (const ch of pool.channels) {
        const m = this.getOrCreateMetric(ch.id);
        totalRequests += m.requests;
        totalSuccesses += m.successes;
        totalFailures += m.failures;
        totalFailovers += m.failovers;
        const avgTtftMs = m.ttftSamples > 0 ? Math.round(m.totalTtftMs / m.ttftSamples) : 0;
        const inCooldown = m.cooldownUntil > nowMs;
        channels.push({
          channelId: ch.id,
          poolId: pool.id,
          channelName: ch.name,
          protocol: ch.protocol,
          enabled: ch.enabled,
          requests: m.requests,
          successes: m.successes,
          failures: m.failures,
          failovers: m.failovers,
          consecutiveFailures: m.consecutiveFailures,
          avgTtftMs,
          lastTtftMs: m.lastTtftMs,
          cooldownUntil: inCooldown ? m.cooldownUntil : 0,
          inCooldown,
          lastStatus: m.lastStatus,
          lastError: m.lastError,
          lastUsedAt: m.lastUsedAt,
        });
      }
    }

    return {
      updatedAt: new Date(nowMs).toISOString(),
      totalRequests,
      totalSuccesses,
      totalFailures,
      totalFailovers,
      affinityHits: this.affinityHits,
      responsesEndpoint: RESPONSES_ENDPOINT_PATH,
      channels,
    };
  }

  private resolvePoolAndModel(
    requestedModel: string,
    headerPoolId?: string
  ): { pool: GatewayPoolConfig | null; effectiveModel: string } {
    const explicitPoolId = headerPoolId?.trim();
    if (explicitPoolId) {
      const found = this.pools.find((p) => p.id === explicitPoolId);
      if (found) {
        return { pool: found, effectiveModel: requestedModel };
      }
    }

    // Model prefix <pool>/<model> when prefix matches an existing pool ID
    const slashIdx = requestedModel.indexOf('/');
    if (slashIdx > 0) {
      const prefix = requestedModel.slice(0, slashIdx);
      const rest = requestedModel.slice(slashIdx + 1);
      const matchedPool = this.pools.find((p) => p.id === prefix);
      if (matchedPool && rest) {
        return { pool: matchedPool, effectiveModel: rest };
      }
    }

    const defaultPool =
      this.pools.find((p) => p.isDefault && p.channels.some((c) => c.enabled)) ||
      this.pools.find((p) => p.channels.some((c) => c.enabled)) ||
      this.pools[0] ||
      null;

    return { pool: defaultPool, effectiveModel: requestedModel };
  }

  private getAffinityTtlMs(channel: GatewayChannelConfig): number {
    if (
      channel.protocol === 'anthropic' ||
      LONG_AFFINITY_PROVIDER_RE.test(
        `${channel.baseUrl} ${channel.name} ${channel.defaultModel || ''}`
      )
    ) {
      return LONG_AFFINITY_TTL_MS;
    }
    return DEFAULT_AFFINITY_TTL_MS;
  }

  private extractTextSummary(content: unknown): string {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === 'string') return part;
          if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
            return String((part as Record<string, unknown>).text);
          }
          return '';
        })
        .filter(Boolean)
        .join('\n');
    }
    return '';
  }

  private computeAffinityKey(
    poolId: string,
    body: Record<string, unknown>,
    headers: http.IncomingHttpHeaders
  ): string | null {
    const headerCandidates = [
      headers['x-session-id'],
      headers['x-veloswarm-session'],
      headers['x-conversation-id'],
    ];
    for (const rawHeader of headerCandidates) {
      const val = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
      const trimmed = typeof val === 'string' ? val.trim() : '';
      if (trimmed) {
        return `hdr:${poolId}:${trimmed}`;
      }
    }

    // Deterministic SHA-256 of poolId + system + first user message
    let systemText = '';
    if (typeof body.instructions === 'string' && body.instructions.trim()) {
      systemText = body.instructions.trim();
    } else if (body.system) {
      systemText = this.extractTextSummary(body.system).trim();
    }

    let firstUserText = '';
    if (typeof body.input === 'string' && body.input.trim()) {
      firstUserText = body.input.trim();
    } else if (Array.isArray(body.input)) {
      for (const rawItem of body.input) {
        if (typeof rawItem === 'string' && rawItem.trim()) {
          if (!firstUserText) firstUserText = rawItem.trim();
          continue;
        }
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = rawItem as Record<string, unknown>;
        const role = String(item.role || '');
        if ((role === 'system' || role === 'developer') && !systemText) {
          systemText = this.extractTextSummary(item.content).trim();
        } else if (role === 'user' && !firstUserText) {
          firstUserText = this.extractTextSummary(item.content).trim();
        }
        if (systemText && firstUserText) break;
      }
    }

    if (Array.isArray(body.messages)) {
      for (const rawMsg of body.messages) {
        if (!rawMsg || typeof rawMsg !== 'object') continue;
        const msg = rawMsg as Record<string, unknown>;
        const role = String(msg.role || '');
        if ((role === 'system' || role === 'developer') && !systemText) {
          systemText = this.extractTextSummary(msg.content).trim();
        } else if (role === 'user' && !firstUserText) {
          firstUserText = this.extractTextSummary(msg.content).trim();
        }
        if (systemText && firstUserText) break;
      }
    }

    if (!systemText && !firstUserText) {
      return null;
    }

    const digest = crypto
      .createHash('sha256')
      .update(`${poolId}\0${systemText}\0${firstUserText}`)
      .digest('hex');
    return `fp:${digest}`;
  }

  private pruneExpiredAffinity(nowMs: number): void {
    if (this.sessionAffinity.size <= MAX_AFFINITY_ENTRIES) return;
    for (const [key, entry] of this.sessionAffinity.entries()) {
      if (entry.expiresAt <= nowMs) {
        this.sessionAffinity.delete(key);
      }
    }
    if (this.sessionAffinity.size > MAX_AFFINITY_ENTRIES) {
      const overflow = this.sessionAffinity.size - MAX_AFFINITY_ENTRIES;
      let removed = 0;
      for (const key of this.sessionAffinity.keys()) {
        this.sessionAffinity.delete(key);
        removed++;
        if (removed >= overflow) break;
      }
    }
  }

  private selectCandidates(
    pool: GatewayPoolConfig,
    pinnedChannelId?: string | null
  ): { candidates: GatewayChannelConfig[]; pinnedMatched: boolean } {
    const nowMs = this.now();
    const enabledItems = pool.channels
      .map((ch, idx) => ({ ch, idx }))
      .filter((item) => item.ch.enabled && Boolean(item.ch.baseUrl));

    const healthyItems: Array<{ ch: GatewayChannelConfig; idx: number }> = [];
    const cooling: Array<{ ch: GatewayChannelConfig; until: number }> = [];

    for (const item of enabledItems) {
      const m = this.metrics.get(item.ch.id);
      if (!m || m.cooldownUntil <= nowMs) {
        healthyItems.push(item);
      } else {
        cooling.push({ ch: item.ch, until: m.cooldownUntil });
      }
    }

    if (healthyItems.length > 0) {
      if (pool.routingStrategy === 'fast' && healthyItems.length > 1) {
        const measured: number[] = [];
        for (const item of healthyItems) {
          const ewma = this.metrics.get(item.ch.id)?.ewmaLatencyMs;
          if (typeof ewma === 'number' && Number.isFinite(ewma)) {
            measured.push(ewma);
          }
        }
        measured.sort((a, b) => a - b);
        const median =
          measured.length > 0
            ? measured.length % 2 === 1
              ? measured[(measured.length - 1) / 2]
              : (measured[measured.length / 2 - 1] + measured[measured.length / 2]) / 2
            : DEFAULT_NEUTRAL_LATENCY_MS;
        const neutralScore = Math.min(DEFAULT_NEUTRAL_LATENCY_MS, median);

        healthyItems.sort((a, b) => {
          const scoreA = this.metrics.get(a.ch.id)?.ewmaLatencyMs ?? neutralScore;
          const scoreB = this.metrics.get(b.ch.id)?.ewmaLatencyMs ?? neutralScore;
          if (scoreA !== scoreB) return scoreA - scoreB;
          if (a.ch.priority !== b.ch.priority) return a.ch.priority - b.ch.priority;
          const wa = a.ch.weight ?? 1;
          const wb = b.ch.weight ?? 1;
          if (wa !== wb) return wb - wa;
          return a.idx - b.idx;
        });
      } else {
        healthyItems.sort((a, b) => {
          if (a.ch.priority !== b.ch.priority) return a.ch.priority - b.ch.priority;
          const wa = a.ch.weight ?? 1;
          const wb = b.ch.weight ?? 1;
          if (wa !== wb) return wb - wa;
          return a.idx - b.idx;
        });
      }

      const ordered = healthyItems.map((item) => item.ch);
      if (pinnedChannelId) {
        const pinnedIdx = ordered.findIndex((c) => c.id === pinnedChannelId);
        if (pinnedIdx >= 0) {
          if (pinnedIdx > 0) {
            const [pinned] = ordered.splice(pinnedIdx, 1);
            ordered.unshift(pinned);
          }
          return { candidates: ordered, pinnedMatched: true };
        }
      }

      return { candidates: ordered, pinnedMatched: false };
    }

    // All enabled channels are cooling down -> try the ones closest to expiry
    cooling.sort((a, b) => a.until - b.until);
    return { candidates: cooling.map((c) => c.ch), pinnedMatched: false };
  }

  private resolveChannelModel(channel: GatewayChannelConfig, requestedModel: string): string {
    if (channel.modelMap) {
      if (requestedModel && channel.modelMap[requestedModel]) {
        return channel.modelMap[requestedModel];
      }
      if (channel.modelMap['*']) {
        return channel.modelMap['*'];
      }
    }
    return requestedModel || channel.defaultModel || 'gpt-4o-mini';
  }

  private buildUpstreamHeaders(channel: GatewayChannelConfig): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(channel.extraHeaders || {}),
    };
    if (channel.protocol === 'openai') {
      if (channel.apiKey) {
        headers.Authorization = `Bearer ${channel.apiKey}`;
      }
    } else {
      if (channel.apiKey) {
        headers['x-api-key'] = channel.apiKey;
      }
      headers['anthropic-version'] = channel.anthropicVersion || DEFAULT_ANTHROPIC_VERSION;
    }
    return headers;
  }

  private recordSuccess(channelId: string, status: number, ttftMs: number): void {
    const m = this.getOrCreateMetric(channelId);
    m.successes++;
    m.consecutiveFailures = 0;
    m.cooldownUntil = 0;
    m.lastStatus = status;
    m.lastError = undefined;
    m.lastTtftMs = ttftMs;
    m.totalTtftMs += ttftMs;
    m.ttftSamples++;
    m.ewmaLatencyMs =
      m.ewmaLatencyMs === null
        ? ttftMs
        : EWMA_ALPHA * ttftMs + (1 - EWMA_ALPHA) * m.ewmaLatencyMs;
    m.lastUsedAt = new Date(this.now()).toISOString();
  }

  private recordFailure(
    channelId: string,
    status: number,
    errorMsg: string,
    triggeredFailover: boolean
  ): void {
    const nowMs = this.now();
    const m = this.getOrCreateMetric(channelId);
    m.failures++;
    if (triggeredFailover) {
      m.failovers++;
    }
    m.consecutiveFailures++;
    const cooldownDuration = Math.min(
      this.maxCooldownMs,
      this.baseCooldownMs * 2 ** (m.consecutiveFailures - 1)
    );
    m.cooldownUntil = nowMs + cooldownDuration;
    m.lastStatus = status;
    m.lastError = errorMsg.slice(0, 240);
    m.lastUsedAt = new Date(nowMs).toISOString();
  }

  private findChannelById(channelId: string, poolId?: string): GatewayChannelConfig | null {
    for (const pool of this.pools) {
      if (poolId && pool.id !== poolId) continue;
      const found = pool.channels.find((c) => c.id === channelId);
      if (found) return found;
    }
    return null;
  }

  /**
   * Live connectivity & TTFT probe against a saved channel or unsaved channel draft.
   */
  async probeChannel(req: GatewayProbeRequest): Promise<GatewayProbeResponse> {
    const saved = req.channelId ? this.findChannelById(req.channelId, req.poolId) : null;
    const draft = req.channel || {};
    const protocol: ModelGatewayProtocol =
      draft.protocol === 'anthropic'
        ? 'anthropic'
        : draft.protocol === 'openai'
          ? 'openai'
          : saved?.protocol || 'openai';
    const baseUrl = (draft.baseUrl || saved?.baseUrl || '').trim();
    const incomingKey = typeof draft.apiKey === 'string' ? draft.apiKey.trim() : '';
    const apiKey =
      !incomingKey || isMaskedPreviewPlaceholder(incomingKey)
        ? saved?.apiKey || ''
        : incomingKey;

    if (!baseUrl) {
      return {
        ok: false,
        status: 400,
        ttftMs: 0,
        error: 'Channel baseUrl is required for probing.',
        channelId: req.channelId || draft.id,
      };
    }

    const effectiveChannel: GatewayChannelConfig = {
      id: req.channelId || draft.id || 'probe',
      name: draft.name || saved?.name || 'probe',
      protocol,
      baseUrl,
      apiKey,
      priority: draft.priority ?? saved?.priority ?? 1,
      enabled: true,
      defaultModel: draft.defaultModel || saved?.defaultModel,
      modelMap: draft.modelMap || saved?.modelMap,
      timeoutMs: Math.min(draft.timeoutMs ?? saved?.timeoutMs ?? 15_000, 20_000),
      anthropicVersion: draft.anthropicVersion || saved?.anthropicVersion,
      extraHeaders: draft.extraHeaders || saved?.extraHeaders,
    };

    const probeModel =
      req.model?.trim() ||
      effectiveChannel.defaultModel ||
      (effectiveChannel.modelMap ? Object.values(effectiveChannel.modelMap)[0] : undefined) ||
      (protocol === 'anthropic' ? 'claude-sonnet-4-20250514' : 'gpt-4o-mini');

    const url = resolveUpstreamUrl(effectiveChannel.baseUrl, protocol);
    const headers = this.buildUpstreamHeaders(effectiveChannel);
    const body =
      protocol === 'anthropic'
        ? {
            model: probeModel,
            max_tokens: 1,
            messages: [{ role: 'user', content: 'ping' }],
            stream: false,
          }
        : {
            model: probeModel,
            max_tokens: 1,
            messages: [{ role: 'user', content: 'ping' }],
            stream: false,
          };

    const startMs = Date.now();
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(effectiveChannel.timeoutMs || 15_000),
      });
      const ttftMs = Math.max(1, Date.now() - startMs);
      const text = await resp.text();

      if (!resp.ok) {
        return {
          ok: false,
          status: resp.status,
          ttftMs,
          error: text.slice(0, 240) || `HTTP ${resp.status}`,
          channelId: saved?.id || draft.id,
          model: probeModel,
        };
      }

      const rateLimitErr = detectRateLimitOrQuotaError(text);
      if (rateLimitErr) {
        return {
          ok: false,
          status: 429,
          ttftMs,
          error: rateLimitErr,
          channelId: saved?.id || draft.id,
          model: probeModel,
        };
      }

      if (saved) {
        const m = this.getOrCreateMetric(saved.id);
        m.consecutiveFailures = 0;
        m.cooldownUntil = 0;
        m.lastStatus = resp.status;
        m.lastError = undefined;
        m.lastTtftMs = ttftMs;
        m.ewmaLatencyMs =
          m.ewmaLatencyMs === null
            ? ttftMs
            : EWMA_ALPHA * ttftMs + (1 - EWMA_ALPHA) * m.ewmaLatencyMs;
      }

      return {
        ok: true,
        status: resp.status,
        ttftMs,
        channelId: saved?.id || draft.id,
        model: probeModel,
      };
    } catch (err) {
      const ttftMs = Math.max(1, Date.now() - startMs);
      return {
        ok: false,
        status: 0,
        ttftMs,
        error: err instanceof Error ? err.message : String(err),
        channelId: saved?.id || draft.id,
        model: probeModel,
      };
    }
  }

  /**
   * Convenience entry point for OpenAI Responses API (/v1/responses) proxy requests.
   */
  async handleResponsesProxyRequest(params: {
    body: Record<string, unknown>;
    headers: http.IncomingHttpHeaders;
    res: http.ServerResponse;
    corsOrigin?: string;
  }): Promise<void> {
    return this.handleProxyRequest({
      ...params,
      clientProtocol: 'openai-responses',
    });
  }

  /**
   * Handle an incoming OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages HTTP request
   * with bidirectional protocol translation, prompt-cache session affinity, pooled routing,
   * and sub-second in-request failover.
   */
  async handleProxyRequest(params: {
    clientProtocol: ModelGatewayClientProtocol;
    body: Record<string, unknown>;
    headers: http.IncomingHttpHeaders;
    res: http.ServerResponse;
    corsOrigin?: string;
  }): Promise<void> {
    const { clientProtocol, body, headers, res, corsOrigin } = params;
    const requestedModel = typeof body.model === 'string' ? body.model.trim() : '';
    const rawPoolHeader = headers['x-veloswarm-pool'];
    const poolHeader = Array.isArray(rawPoolHeader) ? rawPoolHeader[0] : rawPoolHeader;
    const { pool, effectiveModel } = this.resolvePoolAndModel(requestedModel, poolHeader);

    const baseCorsHeaders: Record<string, string> = corsOrigin
      ? { 'Access-Control-Allow-Origin': corsOrigin }
      : {};

    if (!pool) {
      this.writeError(res, clientProtocol, 503, 'No model gateway pool is configured.', baseCorsHeaders);
      return;
    }

    const affinityEnabled = pool.enableAffinity !== false;
    const nowMs = this.now();
    const affinityKey = affinityEnabled ? this.computeAffinityKey(pool.id, body, headers) : null;
    let pinnedChannelId: string | null = null;
    if (affinityKey) {
      const existingPin = this.sessionAffinity.get(affinityKey);
      if (existingPin) {
        if (existingPin.expiresAt > nowMs) {
          pinnedChannelId = existingPin.channelId;
        } else {
          this.sessionAffinity.delete(affinityKey);
        }
      }
    }

    const { candidates, pinnedMatched } = this.selectCandidates(pool, pinnedChannelId);
    if (candidates.length === 0) {
      this.writeError(
        res,
        clientProtocol,
        503,
        `Pool "${pool.id}" has no enabled channels with a valid baseUrl.`,
        baseCorsHeaders
      );
      return;
    }

    const isStreaming = Boolean(body.stream);
    let lastStatus = 502;
    let lastError = 'All upstream channels in pool failed.';
    let failoverCount = 0;

    const clearStalePin = (channelId: string) => {
      if (affinityKey && this.sessionAffinity.get(affinityKey)?.channelId === channelId) {
        this.sessionAffinity.delete(affinityKey);
      }
    };

    const commitAffinitySuccess = (channel: GatewayChannelConfig): boolean => {
      const isHit = Boolean(pinnedMatched && pinnedChannelId && channel.id === pinnedChannelId);
      if (isHit) {
        this.affinityHits++;
      }
      if (affinityEnabled && affinityKey) {
        const curNow = this.now();
        this.sessionAffinity.set(affinityKey, {
          channelId: channel.id,
          expiresAt: curNow + this.getAffinityTtlMs(channel),
        });
        this.pruneExpiredAffinity(curNow);
      }
      return isHit;
    };

    for (let i = 0; i < candidates.length; i++) {
      const channel = candidates[i];
      const hasNextCandidate = i + 1 < candidates.length;
      const metric = this.getOrCreateMetric(channel.id);
      metric.requests++;

      const upstreamModel = this.resolveChannelModel(channel, effectiveModel);
      const upstreamUrl = resolveUpstreamUrl(channel.baseUrl, channel.protocol);
      const upstreamHeaders = this.buildUpstreamHeaders(channel);

      // Build upstream request payload (passthrough vs cross-protocol translation)
      let upstreamBody: Record<string, unknown>;
      if (clientProtocol === 'openai-responses') {
        const chatBody = responsesRequestToOpenAiChat(body, upstreamModel);
        upstreamBody =
          channel.protocol === 'anthropic'
            ? openAiRequestToAnthropic(chatBody, upstreamModel)
            : chatBody;
      } else if (clientProtocol === channel.protocol) {
        upstreamBody = { ...body, model: upstreamModel };
      } else if (clientProtocol === 'anthropic' && channel.protocol === 'openai') {
        upstreamBody = anthropicRequestToOpenAi(body, upstreamModel);
      } else {
        upstreamBody = openAiRequestToAnthropic(body, upstreamModel);
      }

      const startMs = Date.now();
      const timeoutMs = channel.timeoutMs ?? DEFAULT_TIMEOUT_MS;

      try {
        const upstreamRes = await fetch(upstreamUrl, {
          method: 'POST',
          headers: upstreamHeaders,
          body: JSON.stringify(upstreamBody),
          signal: AbortSignal.timeout(timeoutMs),
        });

        const ttftMs = Math.max(1, Date.now() - startMs);

        // Non-2xx status check BEFORE committing headers
        if (!upstreamRes.ok) {
          const errText = await upstreamRes.text().catch(() => '');
          lastStatus = upstreamRes.status;
          lastError = errText.slice(0, 300) || `Upstream HTTP ${upstreamRes.status}`;

          const shouldFailover =
            FAILOVER_HTTP_STATUSES.has(upstreamRes.status) ||
            Boolean(detectRateLimitOrQuotaError(errText));

          clearStalePin(channel.id);
          this.recordFailure(channel.id, upstreamRes.status, lastError, shouldFailover && hasNextCandidate);
          if (shouldFailover && hasNextCandidate) {
            failoverCount++;
            continue;
          }

          this.writeError(res, clientProtocol, upstreamRes.status, lastError, {
            ...baseCorsHeaders,
            'x-veloswarm-pool': pool.id,
            'x-veloswarm-channel': channel.id,
            'x-veloswarm-failovers': String(failoverCount),
          });
          return;
        }

        // Streaming response path (verify first chunk BEFORE committing HTTP 200 headers!)
        if (isStreaming) {
          const bodyStream = upstreamRes.body;
          if (!bodyStream) {
            lastStatus = 502;
            lastError = 'Upstream returned empty streaming body.';
            clearStalePin(channel.id);
            this.recordFailure(channel.id, 502, lastError, hasNextCandidate);
            if (hasNextCandidate) {
              failoverCount++;
              continue;
            }
            this.writeError(res, clientProtocol, 502, lastError, baseCorsHeaders);
            return;
          }

          const reader = bodyStream.getReader();
          const decoder = new TextDecoder();
          let firstChunkText = '';
          let streamEndedEarly = false;

          while (!firstChunkText) {
            const { value, done } = await reader.read();
            if (done) {
              streamEndedEarly = true;
              break;
            }
            const decoded = decoder.decode(value, { stream: true });
            if (decoded.length > 0) {
              firstChunkText = decoded;
              break;
            }
          }

          if (streamEndedEarly || !firstChunkText) {
            reader.releaseLock();
            lastStatus = 502;
            lastError = 'Upstream streaming response closed with empty body.';
            clearStalePin(channel.id);
            this.recordFailure(channel.id, 502, lastError, hasNextCandidate);
            if (hasNextCandidate) {
              failoverCount++;
              continue;
            }
            this.writeError(res, clientProtocol, 502, lastError, baseCorsHeaders);
            return;
          }

          // Check if upstream returned an inline JSON rate-limit error with 200 status
          const trimmedFirst = firstChunkText.trimStart();
          if (trimmedFirst.startsWith('{')) {
            const rlErr = detectRateLimitOrQuotaError(firstChunkText);
            if (rlErr) {
              try {
                await reader.cancel();
              } catch {
                // ignore
              }
              lastStatus = 429;
              lastError = rlErr;
              clearStalePin(channel.id);
              this.recordFailure(channel.id, 429, lastError, hasNextCandidate);
              if (hasNextCandidate) {
                failoverCount++;
                continue;
              }
              this.writeError(res, clientProtocol, 429, lastError, baseCorsHeaders);
              return;
            }
          }

          // Commit SSE response headers now that we have a healthy live first chunk!
          const firstChunkTtft = Math.max(1, Date.now() - startMs);
          this.recordSuccess(channel.id, upstreamRes.status, firstChunkTtft);
          const affinityHit = commitAffinitySuccess(channel);

          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            'x-veloswarm-pool': pool.id,
            'x-veloswarm-channel': channel.id,
            'x-veloswarm-failovers': String(failoverCount),
            'x-veloswarm-affinity': affinityHit ? 'hit' : 'miss',
            ...baseCorsHeaders,
          });

          const requestedAlias = requestedModel || upstreamModel;
          let transformer: SseStreamTransformer | null = null;
          if (clientProtocol === 'openai-responses') {
            transformer =
              channel.protocol === 'anthropic'
                ? chainSseTransformers(
                    createAnthropicToOpenAiSseTransformer(requestedAlias),
                    createOpenAiChatToResponsesSseTransformer(requestedAlias)
                  )
                : createOpenAiChatToResponsesSseTransformer(requestedAlias);
          } else if (clientProtocol !== channel.protocol) {
            transformer =
              clientProtocol === 'anthropic' && channel.protocol === 'openai'
                ? createOpenAiToAnthropicSseTransformer(upstreamModel)
                : createAnthropicToOpenAiSseTransformer(upstreamModel);
          }

          const writeOut = (text: string) => {
            if (!text || res.writableEnded) return;
            res.write(text);
          };

          if (transformer) {
            writeOut(transformer.push(firstChunkText));
          } else {
            writeOut(firstChunkText);
          }

          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              const chunkStr = decoder.decode(value, { stream: true });
              if (!chunkStr) continue;
              if (transformer) {
                writeOut(transformer.push(chunkStr));
              } else {
                writeOut(chunkStr);
              }
            }
            const tail = decoder.decode();
            if (tail) {
              if (transformer) writeOut(transformer.push(tail));
              else writeOut(tail);
            }
            if (transformer) {
              writeOut(transformer.finish());
            }
          } finally {
            reader.releaseLock();
            if (!res.writableEnded) {
              res.end();
            }
          }
          return;
        }

        // Non-streaming JSON response path
        const rawText = await upstreamRes.text();
        if (!rawText || !rawText.trim()) {
          lastStatus = 502;
          lastError = 'Upstream returned empty response body.';
          clearStalePin(channel.id);
          this.recordFailure(channel.id, 502, lastError, hasNextCandidate);
          if (hasNextCandidate) {
            failoverCount++;
            continue;
          }
          this.writeError(res, clientProtocol, 502, lastError, baseCorsHeaders);
          return;
        }

        const rateLimitErr = detectRateLimitOrQuotaError(rawText);
        if (rateLimitErr) {
          lastStatus = 429;
          lastError = rateLimitErr;
          clearStalePin(channel.id);
          this.recordFailure(channel.id, 429, lastError, hasNextCandidate);
          if (hasNextCandidate) {
            failoverCount++;
            continue;
          }
          this.writeError(res, clientProtocol, 429, lastError, baseCorsHeaders);
          return;
        }

        let parsedJson: Record<string, unknown>;
        try {
          parsedJson = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          lastStatus = 502;
          lastError = 'Upstream returned invalid JSON payload.';
          clearStalePin(channel.id);
          this.recordFailure(channel.id, 502, lastError, hasNextCandidate);
          if (hasNextCandidate) {
            failoverCount++;
            continue;
          }
          this.writeError(res, clientProtocol, 502, lastError, baseCorsHeaders);
          return;
        }

        this.recordSuccess(channel.id, upstreamRes.status, ttftMs);
        const affinityHit = commitAffinitySuccess(channel);

        const requestedAlias = requestedModel || upstreamModel;
        let responsePayload: Record<string, unknown>;
        if (clientProtocol === 'openai-responses') {
          const oaJson =
            channel.protocol === 'anthropic'
              ? anthropicResponseToOpenAi(parsedJson, requestedAlias)
              : parsedJson;
          responsePayload = openAiChatToResponsesJson(oaJson, requestedAlias);
        } else if (clientProtocol === channel.protocol) {
          responsePayload = parsedJson;
        } else if (clientProtocol === 'anthropic' && channel.protocol === 'openai') {
          responsePayload = openAiResponseToAnthropic(parsedJson, upstreamModel);
        } else {
          responsePayload = anthropicResponseToOpenAi(parsedJson, upstreamModel);
        }

        const serialized = JSON.stringify(responsePayload);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(serialized, 'utf-8'),
          'x-veloswarm-pool': pool.id,
          'x-veloswarm-channel': channel.id,
          'x-veloswarm-failovers': String(failoverCount),
          'x-veloswarm-affinity': affinityHit ? 'hit' : 'miss',
          ...baseCorsHeaders,
        });
        res.end(serialized);
        return;
      } catch (err) {
        lastStatus = 502;
        lastError = err instanceof Error ? err.message : String(err);
        clearStalePin(channel.id);
        this.recordFailure(channel.id, 0, lastError, hasNextCandidate);
        if (hasNextCandidate) {
          failoverCount++;
          continue;
        }
        if (!res.headersSent) {
          this.writeError(res, clientProtocol, 502, lastError, {
            ...baseCorsHeaders,
            'x-veloswarm-pool': pool.id,
            'x-veloswarm-channel': channel.id,
            'x-veloswarm-failovers': String(failoverCount),
          });
        } else if (!res.writableEnded) {
          res.end();
        }
        return;
      }
    }

    if (!res.headersSent) {
      this.writeError(res, clientProtocol, lastStatus, lastError, baseCorsHeaders);
    }
  }

  private writeError(
    res: http.ServerResponse,
    protocol: ModelGatewayClientProtocol,
    status: number,
    message: string,
    extraHeaders: Record<string, string>
  ): void {
    const payload =
      protocol === 'anthropic'
        ? {
            type: 'error',
            error: {
              type: status === 429 ? 'rate_limit_error' : 'api_error',
              message,
            },
          }
        : {
            error: {
              message,
              type: status === 429 ? 'rate_limit_error' : 'server_error',
              code: status === 429 ? 'rate_limit_exceeded' : 'gateway_error',
            },
          };
    const serialized = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(serialized, 'utf-8'),
      ...extraHeaders,
    });
    res.end(serialized);
  }
}
