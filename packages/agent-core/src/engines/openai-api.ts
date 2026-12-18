import * as cp from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import {
  getAugmentedEnv,
} from '../core/env';
import { stripEmoji } from '../core/utils';
import type {
  ChatImageAttachment,
  ChatMessage,
  FleetTimelineBlock,
  FleetToolTrace,
} from '@synapse/shared-protocol';
import {
  getGlobalBrowserManager,
} from '../core/browser-runtime';
import {
  providerRequiresApiKey,
  resolveActiveApiProvider,
  resolveChatCompletionsUrl,
} from './api-providers';
import {
  checkBackgroundCommand,
  killProcessGroup,
  startBackgroundCommand,
  stopBackgroundCommand,
} from './bg-process-manager';
import {
  EmptyModelResponseError,
  EngineAbortedError,
  type EngineCallbacks,
  type EngineExecution,
  type EngineRunRequest,
  type EngineRunResult,
  type EngineRuntimeReceipt,
  type EngineTokenUsage,
  type EngineWrittenFileReceipt,
} from './types';
import {
  buildSoftLandingReminder,
  compactToolLoopMessages,
  spillOversizedToolOutput,
} from './context-compactor';
import {
  VeloDesktopDriverClient,
  VeloSandboxManager,
  createVeloRuntime,
} from '../core/velo-runtime';
import { getGlobalFleetLaunchHandler } from '../core/fleet-bridge';
import {
  getGlobalVault,
  getGlobalVaultAutofillExecutor,
  redactKnownSecrets,
  resolveAgentAccess,
} from '../core/velo-vault';

const DEFAULT_AGENT_MAX_TOKENS = 16384;

export type OpenAiContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface OpenAiToolCallSpec {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | OpenAiContentPart[] | null;
  reasoning_content?: string | null;
  tool_calls?: OpenAiToolCallSpec[];
  tool_call_id?: string;
}

function readImageAsDataUrl(img: ChatImageAttachment): string | null {
  try {
    if (!img.absPath || !fs.existsSync(img.absPath)) return null;
    const raw = fs.readFileSync(img.absPath);
    if (raw.length === 0) return null;
    const mime = img.mimeType || 'image/png';
    return `data:${mime};base64,${raw.toString('base64')}`;
  } catch {
    return null;
  }
}

export function splitInlineThinkTags(text: string): {
  thinking: string;
  reply: string;
  inThinkBlock: boolean;
} {
  let cursor = 0;
  let thinking = '';
  let reply = '';
  let inThink = false;

  // Some domestic vLLM / SiliconFlow / Ollama DeepSeek-R1 templates omit the opening <think> tag
  // and emit "...reasoning...</think>\n\nanswer". Handle that cleanly before normal scanning.
  const firstOpen = text.indexOf('<think>');
  const firstClose = text.indexOf('</think>');
  if (firstClose !== -1 && (firstOpen === -1 || firstClose < firstOpen)) {
    thinking += `${text.slice(0, firstClose)}\n`;
    cursor = firstClose + '</think>'.length;
  }

  while (cursor < text.length) {
    if (!inThink) {
      const openIdx = text.indexOf('<think>', cursor);
      if (openIdx === -1) {
        reply += text.slice(cursor);
        break;
      }
      reply += text.slice(cursor, openIdx);
      cursor = openIdx + '<think>'.length;
      inThink = true;
    } else {
      const closeIdx = text.indexOf('</think>', cursor);
      if (closeIdx === -1) {
        thinking += text.slice(cursor);
        break;
      }
      thinking += `${text.slice(cursor, closeIdx)}\n`;
      cursor = closeIdx + '</think>'.length;
      inThink = false;
    }
  }

  return {
    thinking: thinking.trim(),
    reply: reply.trimStart(),
    inThinkBlock: inThink,
  };
}

/**
 * Normalize history + prompt into strict system -> user -> assistant -> ... -> user order.
 * Required by domestic reasoning endpoints (e.g. deepseek-reasoner, Kimi, Qianfan, MiniMax)
 * which reject consecutive user/assistant messages or leading assistant turns.
 */
export function normalizeApiMessages(
  systemContent: string,
  history: ChatMessage[],
  currentPrompt: string,
  images: ChatImageAttachment[] = []
): OpenAiChatMessage[] {
  const turns: Array<{ role: 'user' | 'assistant'; content: string | OpenAiContentPart[] }> = [];
  const rawHistory = history
    .slice(-8)
    .filter((m) => m.text && m.text.trim() && !m.isError)
    .map((m) => ({ role: m.role, content: m.text.trim() }));

  for (const item of [...rawHistory, { role: 'user' as const, content: currentPrompt }]) {
    if (!item.content) continue;
    if (turns.length === 0 && item.role !== 'user') continue;
    const prev = turns[turns.length - 1];
    if (prev && prev.role === item.role && typeof prev.content === 'string') {
      prev.content = `${prev.content}\n\n${item.content}`;
    } else {
      turns.push({ role: item.role, content: item.content });
    }
  }

  if (images && images.length > 0 && turns.length > 0) {
    const imgParts: OpenAiContentPart[] = [];
    for (const img of images) {
      const dataUrl = readImageAsDataUrl(img);
      if (dataUrl) {
        imgParts.push({ type: 'image_url', image_url: { url: dataUrl } });
      }
    }
    if (imgParts.length > 0) {
      const last = turns[turns.length - 1];
      if (last.role === 'user') {
        const textStr = typeof last.content === 'string' ? last.content : currentPrompt;
        last.content = [{ type: 'text', text: textStr }, ...imgParts];
      }
    }
  }

  return [{ role: 'system', content: systemContent }, ...turns];
}

interface OpenAiToolCallDelta {
  index?: number;
  id?: string;
  type?: 'function';
  function?: {
    name?: string;
    arguments?: string;
  };
}

interface ParsedDeltaLike {
  content?: string | null;
  reasoning_content?: string | null;
  reasoning?: string | null;
  thinking?: string | null;
  tool_calls?: Array<OpenAiToolCallSpec | OpenAiToolCallDelta>;
}

interface RawUsagePayload {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_cache_hit_tokens?: number;
  prompt_cache_miss_tokens?: number;
  cache_read_input_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
}

class ApiHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly rawBody: string,
    formattedMessage: string
  ) {
    super(formattedMessage);
    this.name = 'ApiHttpError';
  }
}

function parseUsagePayload(raw?: RawUsagePayload | null): EngineTokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const promptTokens = typeof raw.prompt_tokens === 'number' ? raw.prompt_tokens : undefined;
  const completionTokens = typeof raw.completion_tokens === 'number' ? raw.completion_tokens : undefined;
  const cacheHitTokens =
    typeof raw.prompt_cache_hit_tokens === 'number'
      ? raw.prompt_cache_hit_tokens
      : typeof raw.prompt_tokens_details?.cached_tokens === 'number'
        ? raw.prompt_tokens_details.cached_tokens
        : typeof raw.cache_read_input_tokens === 'number'
          ? raw.cache_read_input_tokens
          : undefined;
  const cacheMissTokens =
    typeof raw.prompt_cache_miss_tokens === 'number'
      ? raw.prompt_cache_miss_tokens
      : promptTokens !== undefined && cacheHitTokens !== undefined
        ? Math.max(0, promptTokens - cacheHitTokens)
        : undefined;

  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    cacheHitTokens === undefined &&
    cacheMissTokens === undefined
  ) {
    return undefined;
  }
  return { promptTokens, completionTokens, cacheHitTokens, cacheMissTokens };
}

function mergeTokenUsage(acc: EngineTokenUsage, next?: EngineTokenUsage): void {
  if (!next) return;
  if (typeof next.promptTokens === 'number') {
    acc.promptTokens = (acc.promptTokens || 0) + next.promptTokens;
  }
  if (typeof next.completionTokens === 'number') {
    acc.completionTokens = (acc.completionTokens || 0) + next.completionTokens;
  }
  if (typeof next.cacheHitTokens === 'number') {
    acc.cacheHitTokens = (acc.cacheHitTokens || 0) + next.cacheHitTokens;
  }
  if (typeof next.cacheMissTokens === 'number') {
    acc.cacheMissTokens = (acc.cacheMissTokens || 0) + next.cacheMissTokens;
  }
}

function hasAnyUsage(acc: EngineTokenUsage): boolean {
  return (
    typeof acc.promptTokens === 'number' ||
    typeof acc.completionTokens === 'number' ||
    typeof acc.cacheHitTokens === 'number' ||
    typeof acc.cacheMissTokens === 'number'
  );
}

function isStreamOptionsUnsupportedError(err: unknown): boolean {
  if (err instanceof ApiHttpError) {
    if (err.status !== 400 && err.status !== 422) return false;
    return /stream_options|include_usage|unknown.*field|extra.*inputs|unrecognized|not\s+allowed/i.test(
      err.rawBody
    );
  }
  const msg = String((err as Error)?.message || '');
  return /HTTP (?:400|422)/i.test(msg) && /stream_options|include_usage/i.test(msg);
}

function isContextOverflowError(err: unknown): boolean {
  const haystack =
    err instanceof ApiHttpError
      ? `${err.status} ${err.rawBody}`
      : String((err as Error)?.message || '');
  const isOverflowStatus =
    err instanceof ApiHttpError
      ? err.status === 400 || err.status === 413
      : /HTTP (?:400|413)/i.test(haystack);
  if (!isOverflowStatus) return false;
  return /context_length_exceeded|maximum context length|context window|too many tokens|prompt is too long|input length.*exceeds|exceeds.*token limit|tokens? limit/i.test(
    haystack
  );
}

function isTrailingSystemRoleError(err: unknown): boolean {
  const haystack =
    err instanceof ApiHttpError
      ? `${err.status} ${err.rawBody}`
      : String((err as Error)?.message || '');
  const is400 = err instanceof ApiHttpError ? err.status === 400 : /HTTP 400/i.test(haystack);
  if (!is400) return false;
  return /system.*(?:first|only|position|role|beginning|not allowed)|invalid.*role.*system|last message must be/i.test(
    haystack
  );
}

function foldTrailingVolatileSystemMessage(messages: OpenAiChatMessage[], volatileIdx: number): boolean {
  if (volatileIdx <= 0 || volatileIdx >= messages.length) return false;
  const sysMsg = messages[volatileIdx];
  if (!sysMsg || sysMsg.role !== 'system' || typeof sysMsg.content !== 'string') return false;
  const volatileText = sysMsg.content.trim();
  if (!volatileText) {
    messages.splice(volatileIdx, 1);
    return true;
  }
  const prevIdx = volatileIdx - 1;
  const prev = messages[prevIdx];
  if (!prev || prev.role !== 'user') return false;
  if (typeof prev.content === 'string') {
    messages[prevIdx] = {
      ...prev,
      content: `${prev.content}\n\n${volatileText}`,
    };
  } else if (Array.isArray(prev.content)) {
    messages[prevIdx] = {
      ...prev,
      content: [...prev.content, { type: 'text', text: `\n\n${volatileText}` }],
    };
  } else {
    messages[prevIdx] = { ...prev, content: volatileText };
  }
  messages.splice(volatileIdx, 1);
  return true;
}

function extractReasoningText(obj?: ParsedDeltaLike | null): string {
  if (!obj) return '';
  const raw = obj.reasoning_content || obj.reasoning || obj.thinking;
  return typeof raw === 'string' ? raw : '';
}

function formatApiHttpError(status: number, errBody: string, providerName: string, model: string): string {
  const snippet = errBody.slice(0, 500);
  if (status === 401) {
    return `HTTP 401 (${providerName} 鉴权失败)：请检查设置中的 API Key 是否正确或已过期。\n\n\`\`\`text\n${snippet}\n\`\`\``;
  }
  if (status === 402) {
    return `HTTP 402 (${providerName} 余额不足)：请检查对应平台账户余额或套餐额度。\n\n\`\`\`text\n${snippet}\n\`\`\``;
  }
  if (status === 404) {
    return `HTTP 404 (${providerName} 接口或模型未找到)：当前模型 \`${model}\`，请检查模型名称（火山方舟可填 ep-xxx 接入点 ID）与 Base URL。\n\n\`\`\`text\n${snippet}\n\`\`\``;
  }
  if (status === 429) {
    return `HTTP 429 (${providerName} 触发限流或配额不足)：请稍后重试或切换模型。\n\n\`\`\`text\n${snippet}\n\`\`\``;
  }
  return `HTTP ${status} (${providerName}): ${snippet}`;
}

interface NodeStreamResponse {
  status: number;
  contentType: string;
  stream: AsyncIterable<string>;
}

/**
 * Direct Node http/https streaming request fallback for Obsidian Desktop
 * when Electron renderer fetch() is blocked by missing CORS headers on domestic LLM gateways.
 */
function openNodeHttpStream(
  endpoint: string,
  headers: Record<string, string>,
  bodyStr: string,
  signal: AbortSignal
): Promise<NodeStreamResponse> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(endpoint);
    } catch (err) {
      reject(err);
      return;
    }

    let settled = false;
    const safeResolve = (value: NodeStreamResponse) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const safeReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const transport = parsed.protocol === 'http:' ? http : https;
    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': Buffer.byteLength(bodyStr, 'utf-8'),
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        const contentType = String(res.headers['content-type'] || '').toLowerCase();

        res.on('error', () => {
          // Handled by consumer async iterator; never allow unhandled EventEmitter crash
        });

        const asyncIterable: AsyncIterable<string> = {
          [Symbol.asyncIterator]() {
            res.setEncoding('utf-8');
            const iter = res[Symbol.asyncIterator]();
            return {
              next: () => iter.next(),
              return: async () => {
                try {
                  res.destroy();
                } catch {
                  // ignore
                }
                return { value: undefined, done: true };
              },
            };
          },
        };
        safeResolve({ status, contentType, stream: asyncIterable });
      }
    );

    const onAbort = () => {
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      try {
        req.destroy(abortErr);
      } catch {
        // ignore
      }
      safeReject(abortErr);
    };

    // Attach 'error' BEFORE any abort/timeout/write so ClientRequest NEVER throws unhandled 'error'!
    req.on('error', (err) => {
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        safeReject(abortErr);
        return;
      }
      safeReject(err);
    });

    req.on('socket', (sock) => {
      try {
        sock.setKeepAlive?.(true, 15_000);
      } catch {
        // ignore unsupported socket keepalive
      }
    });

    req.setTimeout(180_000, () => {
      const timeoutErr = new Error('Upstream LLM socket idle timeout (180s)');
      req.destroy(timeoutErr);
    });

    signal.addEventListener('abort', onAbort, { once: true });

    req.on('close', () => {
      signal.removeEventListener('abort', onAbort);
    });

    if (signal.aborted) {
      onAbort();
      return;
    }

    try {
      req.write(bodyStr, 'utf-8');
      req.end();
    } catch (writeErr) {
      safeReject(writeErr);
    }
  });
}

function isTransientStreamError(err: unknown, signalAborted = false): boolean {
  if (signalAborted) return false;
  if (err instanceof ApiHttpError) {
    return (
      err.status === 408 ||
      err.status === 429 ||
      err.status === 500 ||
      err.status === 502 ||
      err.status === 503 ||
      err.status === 504
    );
  }
  const code = String((err as { code?: unknown })?.code || '');
  if (
    /^(?:ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|ERR_STREAM_PREMATURE_CLOSE|UND_ERR_SOCKET|UND_ERR_BODY_TIMEOUT)$/i.test(
      code
    )
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err || '');
  // Note: Node http.IncomingMessage emits Error("aborted") when an upstream server/LB
  // drops a long SSE connection mid-stream even though our AbortSignal was NOT aborted.
  return /^(?:aborted)$/i.test(msg.trim()) ||
    /ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|ERR_STREAM_PREMATURE_CLOSE|socket hang up|Premature close|other side closed|socket idle timeout|terminated|connection reset/i.test(
      msg
    );
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    return Promise.reject(abortErr);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

interface AgentToolSchema {
  type: 'function';
  function: {
    name:
      | 'run_command'
      | 'start_background_command'
      | 'check_background_command'
      | 'stop_background_command'
      | 'read_file'
      | 'write_file'
      | 'list_dir'
      | 'sandbox_exec'
      | 'sandbox_screenshot'
      | 'desktop_action'
      | 'desktop_ocr_region'
      | 'browser_navigate'
      | 'browser_snapshot'
      | 'browser_click'
      | 'browser_type'
      | 'browser_press'
      | 'browser_screenshot'
      | 'browser_wait_for'
      | 'browser_select_option'
      | 'browser_handle_dialog'
      | 'browser_batch_actions'
      | 'vault_lookup'
      | 'browser_autofill_credential'
      | 'fleet_create_run';
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface RuntimeReceiptTracker {
  toolCalls: number;
  writtenPaths: Set<string>;
  failedCmds: number;
  timedOutCmds: number;
  backgroundJobsStarted: number;
  lastToolFailedOrTimedOut: boolean;
  sandboxExecs: number;
  sandboxScreenshots: number;
  desktopActions: number;
  browserActions: number;
}

export function buildAgentToolSchemas(
  isCoordinator: boolean,
  roleKind: string,
  extraEnv?: Record<string, string>
): AgentToolSchema[] {
  const enableSandbox = extraEnv?.VELOSWARM_ISOLATION_MODE === 'sandbox' && extraEnv?.VELOSWARM_SANDBOX_ID;
  const enableDesktop = extraEnv?.VELOSWARM_ENABLE_DESKTOP_DRIVER === '1';
  const enableBrowser = extraEnv?.VELOSWARM_ENABLE_BROWSER_CONTROL === '1';
  const enableVault = extraEnv?.VELOSWARM_ENABLE_VAULT_AUTOFILL === '1';
  const enableFleet = extraEnv?.VELOSWARM_ENABLE_FLEET_CONTROL === '1';

  const readFileTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a local text file relative to workspace cwd (or absolute path if permitted).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path to read.' },
          startLine: { type: 'integer', description: 'Optional 1-based start line.' },
          endLine: { type: 'integer', description: 'Optional 1-based end line.' },
        },
        required: ['path'],
      },
    },
  };
  const listDirTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List directory contents relative to workspace cwd.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path (default ".").' },
        },
      },
    },
  };
  if (isCoordinator) {
    return [listDirTool, readFileTool];
  }
  const runCommandTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'run_command',
      description:
        'Execute a non-interactive shell command in the workspace directory (configurable timeout_sec: default 120s, max 300s). For tasks > 120s, prefer start_background_command + check_background_command instead of nohup &. When the VeloVault password vault is unlocked, api_key entries can be injected into the subprocess environment via secret_refs (entry ids); their plaintext never appears in stdout/stderr.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command line to run.' },
          summary: { type: 'string', description: 'Short 3-8 word summary of what this command checks.' },
          timeout_sec: {
            type: 'integer',
            description: 'Optional timeout in seconds (default 120, min 5, max 300).',
          },
          secret_refs: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Optional VeloVault api_key entry ids to inject into the subprocess env as VAULT_SECRET_<NAME>. Only api_key category entries are supported; stdout/stderr are auto-redacted.',
          },
        },
        required: ['command'],
      },
    },
  };
  const startBgTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'start_background_command',
      description:
        'Start a long-running shell command in a managed background process group (logs stdout/stderr automatically and auto-cleans on run finish). Use this instead of nohup &.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command line to run in background.' },
          summary: { type: 'string', description: 'Short description of this background job.' },
        },
        required: ['command'],
      },
    },
  };
  const checkBgTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'check_background_command',
      description:
        'Wait up to wait_sec (default 15, max 60) for a managed background job to exit or progress, returning running state, exitCode, elapsedSec, and tail logs.',
      parameters: {
        type: 'object',
        properties: {
          jobId: { type: 'string', description: 'jobId returned by start_background_command.' },
          wait_sec: { type: 'integer', description: 'Seconds to wait before returning status (default 15, max 60).' },
          tail_lines: { type: 'integer', description: 'Number of tail lines to read from stdout/stderr (default 40).' },
        },
        required: ['jobId'],
      },
    },
  };
  const stopBgTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'stop_background_command',
      description: 'Stop a managed background job and its entire process group cleanly.',
      parameters: {
        type: 'object',
        properties: {
          jobId: { type: 'string', description: 'jobId returned by start_background_command.' },
        },
        required: ['jobId'],
      },
    },
  };
  const writeFileTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a UTF-8 file strictly inside the current workspace directory.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path inside workspace (e.g. "reports/eval.md").' },
          content: { type: 'string', description: 'Full file content to write.' },
        },
        required: ['path', 'content'],
      },
    },
  };
  const sandboxExecTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'sandbox_exec',
      description: 'Execute a non-interactive command inside the isolated sandbox environment (timeout_sec: default 120s, max 300s).',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command line to run inside the sandbox.' },
          summary: { type: 'string', description: 'Short 3-8 word summary of what this command checks.' },
          timeout_sec: { type: 'integer', description: 'Optional timeout in seconds (default 120, min 5, max 300).' },
        },
        required: ['command'],
      },
    },
  };
  const sandboxScreenshotTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'sandbox_screenshot',
      description: 'Capture a screenshot of the current sandbox environment state.',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  };
  const desktopActionTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'desktop_action',
      description: 'Perform a bounded desktop automation action (click, type, key, screenshot) via the Velo desktop driver.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', description: 'Action type: click, type, key, screenshot.' },
          params: { type: 'string', description: 'JSON string of action parameters (e.g. {"x":100,"y":200}).' },
        },
        required: ['action'],
      },
    },
  };
  const browserNavigateTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'browser_navigate',
      description:
        'Navigate the lightweight CDP browser page to a URL (preferred for all web tasks: browsing, forms, login state). Reuse the attached browser session.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Absolute URL to navigate to (https://...).' },
        },
        required: ['url'],
      },
    },
  };
  const browserSnapshotTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'browser_snapshot',
      description:
        'Extract a compact interactive DOM tree (elements with refs like e3, labels, coordinates) from the current page. Use this instead of dumping full HTML.',
      parameters: {
        type: 'object',
        properties: {},
      },
    },
  };
  const browserClickTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'browser_click',
      description: 'Click an element by ref (from browser_snapshot, e.g. "e3") or CSS selector.',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Element ref (e3) or CSS selector.' },
        },
        required: ['target'],
      },
    },
  };
  const browserTypeTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'browser_type',
      description: 'Type text into a focused form field by ref or CSS selector.',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Element ref (e3) or CSS selector.' },
          text: { type: 'string', description: 'Text to type.' },
        },
        required: ['target', 'text'],
      },
    },
  };
  const browserPressTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'browser_press',
      description: 'Press a keyboard key (Enter, Tab, Escape, Backspace, ArrowUp, ...).',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'Key name, e.g. Enter.' },
        },
        required: ['key'],
      },
    },
  };
  const browserScreenshotTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'browser_screenshot',
      description:
        'Capture a PNG screenshot of the current page state. Pass optional save_path (relative to workspace, e.g. "培训/images/step01.png") to save the PNG directly to disk for embedding in Markdown/PPTX without bloating context.',
      parameters: {
        type: 'object',
        properties: {
          save_path: {
            type: 'string',
            description: 'Optional workspace-relative PNG file path to save the screenshot directly to disk (e.g. "培训/images/day01-step01.png").',
          },
        },
      },
    },
  };
  const browserWaitForTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'browser_wait_for',
      description: 'Wait for a CSS selector to appear in the DOM (polls until found or timeout). Use after navigate to ensure dynamic content has loaded before interacting.',
      parameters: {
        type: 'object',
        properties: {
          selector: { type: 'string', description: 'CSS selector to wait for (e.g. "#result-table, .loaded").' },
          timeoutMs: { type: 'integer', description: 'Timeout in milliseconds (default 10000, max 30000).' },
        },
        required: ['selector'],
      },
    },
  };
  const browserSelectOptionTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'browser_select_option',
      description: 'Select an option in a <select> dropdown by value or visible label text. Supports @eN handles from browser_snapshot.',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Element ref (@e3) or CSS selector for the <select> element.' },
          value: { type: 'string', description: 'Option value attribute to match.' },
          label: { type: 'string', description: 'Visible label text to match (alternative to value).' },
        },
        required: ['target'],
      },
    },
  };
  const browserHandleDialogTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'browser_handle_dialog',
      description: 'Handle a JavaScript dialog (alert/confirm/prompt). Auto-accepts or dismisses. Use after triggering an action that opens a dialog.',
      parameters: {
        type: 'object',
        properties: {
          accept: { type: 'boolean', description: 'true to accept/confirm, false to dismiss (default true).' },
          promptText: { type: 'string', description: 'Text to enter in a prompt dialog (only when accept=true).' },
        },
        required: ['accept'],
      },
    },
  };
  const browserBatchActionsTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'browser_batch_actions',
      description: 'Execute multiple browser actions in rapid succession (2-20 steps) to eliminate per-action LLM round-trips. Supported actions: navigate, wait_selector, wait_load, click, type, press, select_option, accept_dialog, snapshot. Stops on first error and returns per-step results plus a final compact snapshot.',
      parameters: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            description: 'Array of action step objects. Each step has { action, ...params }.',
            items: {
              type: 'object',
              properties: {
                action: { type: 'string', description: 'navigate|wait_selector|wait_load|click|type|press|select_option|accept_dialog|snapshot' },
                url: { type: 'string', description: 'For navigate: target URL.' },
                selector: { type: 'string', description: 'For wait_selector: CSS selector to wait for.' },
                timeoutMs: { type: 'integer', description: 'For wait_selector: timeout in ms (default 10000).' },
                target: { type: 'string', description: 'For click/type/select_option: element ref (@e3) or CSS selector.' },
                text: { type: 'string', description: 'For type: text to enter.' },
                key: { type: 'string', description: 'For press: key name (Enter, Tab, ...).' },
                value: { type: 'string', description: 'For select_option: option value to select.' },
                label: { type: 'string', description: 'For select_option: visible label text alternative to value.' },
                accept: { type: 'boolean', description: 'For accept_dialog: true to accept.' },
                promptText: { type: 'string', description: 'For accept_dialog: prompt text if accepting.' },
              },
              required: ['action'],
            },
          },
          stepDelayMs: { type: 'integer', description: 'Delay between steps in ms (default 80).' },
        },
        required: ['steps'],
      },
    },
  };
  const desktopOcrRegionTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'desktop_ocr_region',
      description: 'OCR a region of a desktop screenshot using macOS native Vision framework (zero dependencies, ~100ms offline). Use for self-drawn desktop apps (WeChat, QQ, old clients) to read text and verify before sending to prevent misdirected messages. macOS only.',
      parameters: {
        type: 'object',
        properties: {
          imagePath: { type: 'string', description: 'Absolute path to a PNG/JPEG screenshot file.' },
          cropRatio: { type: 'number', description: 'Optional crop ratio (0-1) to OCR only a sub-region of the image (e.g. 0.5 for bottom half).' },
        },
        required: ['imagePath'],
      },
    },
  };
  const vaultLookupTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'vault_lookup',
      description:
        'MANDATORY FIRST STEP whenever a task needs website login credentials, system accounts, passwords, TOTP codes, or API keys. Search the local VeloVault password vault by domain or title. Returns metadata only (entryId, title, username, domains, hasPassword, hasTotp, riskLevel, agentAccess) — never secrets. Use the returned entryId with browser_autofill_credential to log in without ever seeing the password. NEVER search the user disk, Desktop, Documents, home directory, browser profiles, keychain, or .env files for passwords; always call vault_lookup first.',
      parameters: {
        type: 'object',
        properties: {
          query_or_domain: {
            type: 'string',
            description: 'Domain (e.g. github.com) or free text to match against titles/usernames/notes.',
          },
        },
        required: ['query_or_domain'],
      },
    },
  };
  const vaultAutofillTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'browser_autofill_credential',
      description:
        'Blind-fill the password and current TOTP code from a VeloVault entry into the current browser page, without exposing any secret to the model. The daemon verifies the page domain against the entry domain whitelist before injecting; high-risk entries require a human approval card first.',
      parameters: {
        type: 'object',
        properties: {
          entryId: {
            type: 'string',
            description: 'entryId returned by vault_lookup.',
          },
          passwordSelector: {
            type: 'string',
            description: 'Optional CSS selector for the password input (default input[type="password"]).',
          },
          totpSelector: {
            type: 'string',
            description: 'Optional CSS selector for the 2FA code input.',
          },
        },
        required: ['entryId'],
      },
    },
  };
  const fleetCreateRunTool: AgentToolSchema = {
    type: 'function',
    function: {
      name: 'fleet_create_run',
      description:
        'Create and immediately launch a real VeloSwarm multi-agent Fleet Run in the current workspace. Use this whenever the user asks to form a fleet, dispatch sub-agents, run multi-agent reconnaissance/audit/coding workflows, or take over an end-to-end multi-stage project. Supports locking all coordinator and sub-agents to a specific engine (e.g. lockedEngineMode="local-qwen4-max"), enabling built-in browser/HTTP control, pre-defining worker roles/dependencies, and enabling Team Blueprint confirmation.',
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Short Chinese or English title for the Fleet Run.',
          },
          objective: {
            type: 'string',
            description: 'Complete mission objective preserving all URLs, requirements, and constraints verbatim.',
          },
          strategy: {
            type: 'string',
            enum: ['coordinator', 'role-squad', 'fanout', 'bots'],
            description: 'Orchestration strategy. Default "coordinator" for autonomous multi-stage dispatch.',
          },
          lockedEngineMode: {
            type: 'string',
            description:
              'When user mandates ALL agents/sub-agents use one specific model/engine (e.g. "local-qwen4-max"), pass its exact agent id here to enforce a strict same-engine lock.',
          },
          engines: {
            type: 'array',
            items: { type: 'string' },
            description: 'Preferred engine id(s), e.g. ["local-qwen4-max"] or ["claude", "teleagent"].',
          },
          enableBrowserControl: {
            type: 'boolean',
            description: 'Set true when agents need to visit/recon web URLs or local HTTP dashboards.',
          },
          requireBlueprintConfirm: {
            type: 'boolean',
            description: 'Optional: pause with a Team Blueprint confirmation card before spawning sub-agents.',
          },
          verifierRequired: {
            type: 'boolean',
            description: 'Optional: require an independent verifier worker before final completion.',
          },
          deliverables: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of concrete deliverables expected from the fleet.',
          },
          workers: {
            type: 'array',
            description: 'Optional explicit initial worker roster (omit in coordinator mode to let Coordinator dispatch dynamically, or specify exact specialist roles).',
            items: {
              type: 'object',
              properties: {
                role: { type: 'string' },
                title: { type: 'string' },
                roleKind: { type: 'string', enum: ['research', 'execute_ops', 'implement', 'verify'] },
                objective: { type: 'string' },
                engineMode: { type: 'string' },
                dependsOn: { type: 'array', items: { type: 'string' } },
                scopeFolders: { type: 'array', items: { type: 'string' } },
                equippedSkills: { type: 'array', items: { type: 'string' } },
              },
              required: ['role', 'objective'],
            },
          },
        },
        required: ['objective'],
      },
    },
  };
  const browserTools: AgentToolSchema[] = [
    browserNavigateTool,
    browserSnapshotTool,
    browserClickTool,
    browserTypeTool,
    browserPressTool,
    browserScreenshotTool,
    browserWaitForTool,
    browserSelectOptionTool,
    browserHandleDialogTool,
    browserBatchActionsTool,
  ];
  if (isCoordinator) {
    const tools = [runCommandTool, startBgTool, checkBgTool, stopBgTool, readFileTool, listDirTool];
    if (enableSandbox) tools.push(sandboxExecTool, sandboxScreenshotTool);
  if (enableDesktop) tools.push(desktopActionTool, desktopOcrRegionTool);
    return tools;
  }
  const tools = [runCommandTool, startBgTool, checkBgTool, stopBgTool, readFileTool, writeFileTool, listDirTool];
  if (enableSandbox) tools.push(sandboxExecTool, sandboxScreenshotTool);
  if (enableDesktop) tools.push(desktopActionTool);
  if (enableBrowser) tools.push(...browserTools);
  if (enableVault) tools.push(vaultLookupTool, vaultAutofillTool);
  if (enableFleet) tools.push(fleetCreateRunTool);
  return tools;
}

function isShortTransitionPlanText(text: string): boolean {
  const clean = String(text || '').trim();
  if (!clean || clean.length >= 120) return false;
  if (/###\s*核心结论|已完成|已落盘|最终结论|验收通过/i.test(clean)) return false;
  return /改为后台|转后台|后台执行|后台运行|后台轮询|稍后轮询|继续等待|接下来|准备执行|即将执行|重新运行|换用后台|start_background_command|先执行|再检查|下一步/i.test(
    clean
  );
}

function scanRecentWorkspaceFiles(cwd: string, sinceMs: number, maxFiles = 24): string[] {
  const out: string[] = [];
  const skipDirs = new Set(['.git', 'node_modules', '_synapse_bridge', '.obsidian', '.next', 'dist', '__pycache__']);
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || out.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.length >= maxFiles) break;
      if (ent.name.startsWith('.') && ent.name !== '.env') {
        if (skipDirs.has(ent.name)) continue;
      }
      if (skipDirs.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs >= sinceMs - 500) {
            out.push(full);
          }
        } catch {
          // ignore
        }
      }
    }
  };
  if (cwd && fs.existsSync(cwd)) {
    walk(path.resolve(cwd), 0);
  }
  return out;
}

function buildFinalRuntimeReceipt(
  cwd: string,
  startTimeMs: number,
  tracker: RuntimeReceiptTracker
): EngineRuntimeReceipt {
  const root = path.resolve(cwd || process.cwd());
  const absPaths = new Set<string>(tracker.writtenPaths);
  for (const recent of scanRecentWorkspaceFiles(root, startTimeMs)) {
    absPaths.add(recent);
  }
  const writtenFiles: EngineWrittenFileReceipt[] = [];
  for (const abs of Array.from(absPaths).slice(0, 24)) {
    const rel = path.relative(root, abs).replace(/\\/g, '/') || path.basename(abs);
    try {
      const st = fs.statSync(abs);
      writtenFiles.push({ path: rel, bytes: st.size, exists: st.isFile() });
    } catch {
      writtenFiles.push({ path: rel, bytes: 0, exists: false });
    }
  }
  const extras: string[] = [];
  if (tracker.sandboxExecs > 0) extras.push(`sandboxExecs=${tracker.sandboxExecs}`);
  if (tracker.sandboxScreenshots > 0) extras.push(`screenshots=${tracker.sandboxScreenshots}`);
  if (tracker.desktopActions > 0) extras.push(`desktopActions=${tracker.desktopActions}`);
  if (tracker.browserActions > 0) extras.push(`browserActions=${tracker.browserActions}`);
  return {
    toolCalls: tracker.toolCalls,
    writtenFiles,
    failedCmds: tracker.failedCmds,
    timedOutCmds: tracker.timedOutCmds,
    backgroundJobsStarted: tracker.backgroundJobsStarted,
    ...(extras.length > 0 ? { extras } : {}),
  } as EngineRuntimeReceipt;
}

function truncateToolText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...(truncated ${text.length - maxChars} chars)`;
}

function resolveInsideCwd(cwd: string, targetPath: string): string {
  const root = path.resolve(cwd);
  const resolved = path.resolve(root, targetPath);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Write blocked outside workspace cwd (${root}): ${targetPath}`);
  }
  return resolved;
}

async function executeLocalAgentTool(
  toolName: string,
  rawArgs: string,
  req: EngineRunRequest,
  signal: AbortSignal,
  callbacks: EngineCallbacks,
  tracker: RuntimeReceiptTracker
): Promise<string> {
  tracker.toolCalls += 1;
  let args: Record<string, unknown> = {};
  try {
    args = rawArgs && rawArgs.trim() ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch (err) {
    tracker.lastToolFailedOrTimedOut = true;
    return JSON.stringify({ ok: false, error: `Invalid JSON tool arguments: ${(err as Error).message}` });
  }

  const cwd = req.cwd || process.cwd();
  const runId = req.extraEnv?.VELOSWARM_RUN_ID || 'default';
  const workerId = req.extraEnv?.VELOSWARM_WORKER_ID || 'default';

  if (toolName === 'list_dir') {
    const rel = String(args.path || '.').trim() || '.';
    const target = path.isAbsolute(rel) ? rel : path.resolve(cwd, rel);
    callbacks.onStatus?.(`[工具] 浏览目录 · ${rel.slice(0, 44)}`);
    try {
      const entries = fs.readdirSync(target, { withFileTypes: true }).slice(0, 120);
      const items = entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
      callbacks.onStatus?.('[完成] 浏览目录');
      return JSON.stringify({ ok: true, path: target, entries: items });
    } catch (err) {
      tracker.lastToolFailedOrTimedOut = true;
      callbacks.onStatus?.('[完成] 浏览目录（失败）');
      return JSON.stringify({ ok: false, error: (err as Error).message });
    }
  }

  if (toolName === 'read_file') {
    const rawPath = String(args.path || '').trim();
    if (!rawPath) return JSON.stringify({ ok: false, error: 'Missing path' });
    const target = path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
    callbacks.onStatus?.(`[工具] 读取文件 · ${path.basename(target).slice(0, 44)}`);
    try {
      const content = fs.readFileSync(target, 'utf-8');
      const lines = content.split(/\r?\n/);
      const sLine = Math.max(1, Number(args.startLine) || 1);
      const eLine = Math.min(lines.length, Math.max(sLine, Number(args.endLine) || Math.min(lines.length, sLine + 249)));
      const sliced = lines.slice(sLine - 1, eLine).join('\n');
      callbacks.onStatus?.('[完成] 读取文件');
      return JSON.stringify({
        ok: true,
        path: target,
        totalLines: lines.length,
        range: [sLine, eLine],
        content: truncateToolText(sliced, 12000),
      });
    } catch (err) {
      tracker.lastToolFailedOrTimedOut = true;
      callbacks.onStatus?.('[完成] 读取文件（失败）');
      return JSON.stringify({ ok: false, error: (err as Error).message });
    }
  }

  if (toolName === 'write_file') {
    const rawPath = String(args.path || '').trim();
    const content = typeof args.content === 'string' ? args.content : String(args.content ?? '');
    if (!rawPath) return JSON.stringify({ ok: false, error: 'Missing path' });
    callbacks.onStatus?.(`[工具] 写入文件 · ${rawPath.slice(0, 44)}`);
    try {
      const safeTarget = resolveInsideCwd(cwd, rawPath);
      fs.mkdirSync(path.dirname(safeTarget), { recursive: true });
      fs.writeFileSync(safeTarget, content, 'utf-8');
      tracker.writtenPaths.add(safeTarget);
      callbacks.onStatus?.('[完成] 写入文件');
      return JSON.stringify({ ok: true, path: safeTarget, bytes: Buffer.byteLength(content, 'utf-8') });
    } catch (err) {
      tracker.lastToolFailedOrTimedOut = true;
      callbacks.onStatus?.('[完成] 写入文件（失败）');
      return JSON.stringify({ ok: false, error: (err as Error).message });
    }
  }

  if (toolName === 'start_background_command') {
    const command = String(args.command || '').trim();
    if (!command) return JSON.stringify({ ok: false, error: 'Missing command' });
    const summary = String(args.summary || command).replace(/\s+/g, ' ').trim().slice(0, 48);
    callbacks.onStatus?.(`[工具] 启动后台任务 · ${summary}`);
    try {
      const env = {
        ...getAugmentedEnv(req.settings.proxyUrl),
        ...(req.extraEnv || {}),
      };
      const started = startBackgroundCommand({ command, summary, cwd, env, runId, workerId });
      tracker.backgroundJobsStarted += 1;
      callbacks.onStatus?.(`[完成] 后台任务已启动 (${started.jobId})`);
      return JSON.stringify(started);
    } catch (err) {
      tracker.failedCmds += 1;
      tracker.lastToolFailedOrTimedOut = true;
      callbacks.onStatus?.('[完成] 启动后台任务（失败）');
      return JSON.stringify({ ok: false, error: (err as Error).message });
    }
  }

  if (toolName === 'check_background_command') {
    const jobId = String(args.jobId || '').trim();
    if (!jobId) return JSON.stringify({ ok: false, error: 'Missing jobId' });
    const waitSec = args.wait_sec !== undefined ? Number(args.wait_sec) : 15;
    const tailLines = args.tail_lines !== undefined ? Number(args.tail_lines) : 40;
    callbacks.onStatus?.(`[工具] 轮询后台任务 · ${jobId}`);
    const res = await checkBackgroundCommand({ jobId, waitSec, tailLines, signal });
    if (!res.ok || (res.running === false && res.exitCode !== null && res.exitCode !== 0)) {
      tracker.lastToolFailedOrTimedOut = true;
      if (res.running === false && res.exitCode !== null && res.exitCode !== 0) {
        tracker.failedCmds += 1;
      }
    }
    callbacks.onStatus?.(
      res.running ? `[完成] 后台运行中 (${res.elapsedSec}s)` : `[完成] 后台已结束 (exit=${res.exitCode})`
    );
    return JSON.stringify(res);
  }

  if (toolName === 'stop_background_command') {
    const jobId = String(args.jobId || '').trim();
    if (!jobId) return JSON.stringify({ ok: false, error: 'Missing jobId' });
    callbacks.onStatus?.(`[工具] 终止后台任务 · ${jobId}`);
    const res = await stopBackgroundCommand(jobId);
    callbacks.onStatus?.('[完成] 已终止后台任务');
    return JSON.stringify(res);
  }

  if (toolName === 'vault_lookup') {
    const query = String(args.query_or_domain || '').trim();
    if (!query) return JSON.stringify({ ok: false, error: 'Missing query_or_domain' });
    const vault = getGlobalVault();
    if (!vault) {
      tracker.lastToolFailedOrTimedOut = true;
      return JSON.stringify({
        ok: false,
        error: 'VeloVault 密码库未解锁或不可用（请在桌面端解锁后重试）',
      });
    }
    if (!vault.isUnlocked) {
      tracker.lastToolFailedOrTimedOut = true;
      return JSON.stringify({ ok: false, error: 'VeloVault 密码库已锁定，请先在桌面端解锁' });
    }
    // Metadata-only result: password / totpSecret / apiSecret NEVER leave the vault.
    // Entries marked `agentAccess === 'deny'` (human-only) are completely invisible to Agents.
    const hits = vault
      .lookup(query)
      .filter((meta) => meta.agentAccess !== 'deny')
      .map((meta) => ({
        entryId: meta.entryId,
        title: meta.title,
        username: meta.username,
        domains: meta.domains,
        hasPassword: meta.hasPassword,
        hasTotp: meta.hasTotp,
        riskLevel: meta.riskLevel,
        agentAccess: meta.agentAccess,
      }));
    vault.recordAudit({
      actor: 'agent',
      action: 'lookup',
      workerId: req.extraEnv?.VELOSWARM_WORKER_ID || undefined,
      detail: `检索凭据 "${query.slice(0, 60)}" → 返回 ${hits.length} 条元数据（无明文）`,
    });
    callbacks.onStatus?.(`[完成] 密码库检索 · ${hits.length} 条元数据（无明文）`);
    return JSON.stringify({ ok: true, count: hits.length, entries: hits });
  }

  if (toolName === 'run_command') {
    const command = String(args.command || '').trim();
    if (!command) return JSON.stringify({ ok: false, error: 'Missing command' });
    const rawTimeout = args.timeout_sec !== undefined ? Number(args.timeout_sec) : 120;
    const timeoutSec = Math.max(5, Math.min(300, Number.isFinite(rawTimeout) ? Math.floor(rawTimeout) : 120));
    const label = String(args.summary || command).replace(/\s+/g, ' ').trim().slice(0, 46);
    callbacks.onStatus?.(`[工具] 执行命令 · ${label}`);
    // Resolve api_key secrets for subprocess env injection (plaintext never
    // reaches the model: it is redacted from stdout/stderr before returning).
    const secretRefs = Array.isArray(args.secret_refs)
      ? args.secret_refs.map((r) => String(r || '').trim()).filter(Boolean)
      : [];
    const injectedEnv: Record<string, string> = {};
    const secretValues: string[] = [];
    if (secretRefs.length > 0) {
      const vault = getGlobalVault();
      if (!vault || !vault.isUnlocked) {
        tracker.lastToolFailedOrTimedOut = true;
        return JSON.stringify({ ok: false, error: 'secret_refs 需要 VeloVault 已解锁' });
      }
      for (const ref of secretRefs) {
        const entry = vault.getEntry(ref);
        if (!entry) {
          tracker.lastToolFailedOrTimedOut = true;
          return JSON.stringify({ ok: false, error: `secret_ref 条目不存在: ${ref}` });
        }
        if (entry.category !== 'api_key') {
          tracker.lastToolFailedOrTimedOut = true;
          return JSON.stringify({ ok: false, error: `secret_ref 仅支持 api_key 类凭据: ${entry.title}` });
        }
        if (resolveAgentAccess(entry) === 'deny') {
          vault.recordAudit({
            actor: 'agent',
            action: 'secret_ref_blocked',
            entryId: entry.id,
            entryTitle: entry.title,
            workerId: req.extraEnv?.VELOSWARM_WORKER_ID || undefined,
            detail: `已拦截 Agent 注入密钥「${entry.title}」（策略：仅人用）`,
          });
          tracker.lastToolFailedOrTimedOut = true;
          return JSON.stringify({ ok: false, error: `凭据「${entry.title}」已设为禁止 Agent 使用（仅人用）` });
        }
        if (!entry.password) continue;
        const base = entry.title
          .toUpperCase()
          .replace(/[^A-Z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '')
          .slice(0, 40) || entry.id.slice(0, 24);
        injectedEnv[`VAULT_SECRET_${base}`] = entry.password;
        secretValues.push(entry.password);
        vault.recordAudit({
          actor: 'agent',
          action: 'secret_ref_injected',
          entryId: entry.id,
          entryTitle: entry.title,
          workerId: req.extraEnv?.VELOSWARM_WORKER_ID || undefined,
          detail: `向子进程环境变量注入 VAULT_SECRET_${base}（stdout/stderr 自动脱敏）`,
        });
      }
    }
    return new Promise((resolve) => {
      const env = {
        ...getAugmentedEnv(req.settings.proxyUrl),
        ...(req.extraEnv || {}),
        ...injectedEnv,
      };
      const redacted = (text: string): string => redactKnownSecrets(text, secretValues);
      let child: cp.ChildProcess;
      try {
        if (process.platform === 'win32') {
          child = cp.spawn('cmd.exe', ['/d', '/s', '/c', command], {
            cwd,
            env,
            detached: false,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } else {
          child = cp.spawn('/bin/sh', ['-c', command], {
            cwd,
            env,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        }
      } catch (err) {
        tracker.failedCmds += 1;
        tracker.lastToolFailedOrTimedOut = true;
        callbacks.onStatus?.('[完成] 执行命令（启动失败）');
        resolve(JSON.stringify({ exitCode: 1, stdout: '', stderr: redactKnownSecrets((err as Error).message, secretValues) }));
        return;
      }

      const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
      let stdoutAcc = '';
      let stderrAcc = '';
      let timedOut = false;
      let settled = false;

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdoutAcc.length < MAX_CAPTURE_BYTES) stdoutAcc += chunk.toString('utf-8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrAcc.length < MAX_CAPTURE_BYTES) stderrAcc += chunk.toString('utf-8');
      });

      const killTree = () => {
        if (child.pid) {
          killProcessGroup(child.pid, 1200);
        } else {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
        }
      };

      const finish = (exitCode: number, errMsg?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        signal.removeEventListener('abort', onAbort);
        if (timedOut) {
          tracker.timedOutCmds += 1;
          tracker.failedCmds += 1;
          tracker.lastToolFailedOrTimedOut = true;
          callbacks.onStatus?.(`[完成] 执行命令（超时 ${timeoutSec}s 已清理进程组）`);
          resolve(
            JSON.stringify({
              timedOut: true,
              exitCode: 124,
              stdout: redacted(truncateToolText(stdoutAcc, 9000)),
              stderr: redacted(truncateToolText(stderrAcc || errMsg || `Command timed out after ${timeoutSec}s`, 3000)),
              hint: '如需长耗时执行，请改用 start_background_command + check_background_command',
            })
          );
          return;
        }
        if (exitCode !== 0) {
          tracker.failedCmds += 1;
          tracker.lastToolFailedOrTimedOut = true;
        }
        callbacks.onStatus?.(exitCode === 0 ? '[完成] 执行命令' : '[完成] 执行命令（非零退出）');
        resolve(
          JSON.stringify({
            timedOut: false,
            exitCode,
            stdout: redacted(truncateToolText(stdoutAcc, 9000)),
            stderr: redacted(truncateToolText(stderrAcc || errMsg || '', 3000)),
            ...(Object.keys(injectedEnv).length > 0
              ? { injectedEnvKeys: Object.keys(injectedEnv) }
              : {}),
          })
        );
      };

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        killTree();
        // Guarantee settlement even if a stubborn grandchild holds stdio open briefly
        const forceResolve = setTimeout(() => finish(124, `Command timed out after ${timeoutSec}s`), 1800);
        forceResolve.unref?.();
      }, timeoutSec * 1000);
      timeoutTimer.unref?.();

      const onAbort = () => {
        killTree();
        finish(130, 'Aborted');
      };

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });

      child.once('close', (code) => {
        finish(typeof code === 'number' ? code : timedOut ? 124 : 1);
      });
      child.once('error', (err) => {
        finish(1, err.message);
      });
    });
  }

  tracker.lastToolFailedOrTimedOut = true;
  return JSON.stringify({ ok: false, error: `Unsupported tool: ${toolName}` });
}

/**
 * macOS native Vision OCR: runs a Swift script using Vision.VNRecognizeTextRequest
 * to recognize text in a screenshot image. Zero third-party dependencies,
 * ~100ms offline recognition for Chinese and English. Returns normalized
 * bounding boxes and recognized text.
 */
async function runVisionOcr(
  imagePath: string,
  cropRatio?: number
): Promise<{ ok: boolean; texts?: Array<{ text: string; bbox: number[] }>; error?: string }> {
  if (!fs.existsSync(imagePath)) {
    return { ok: false, error: `Image not found: ${imagePath}` };
  }

  const tmpSwift = path.join(os.tmpdir(), `velo-ocr-${Date.now()}.swift`);
  const cropLine = cropRatio !== undefined && cropRatio > 0 && cropRatio < 1
    ? `let cropRect = CGRect(x: 0, y: Int(img.size.height * (1.0 - ${cropRatio})), width: Int(img.size.width), height: Int(img.size.height * ${cropRatio}));`
    : '';

  const swiftSource = `#!/usr/bin/swift
import Vision
import AppKit

let path = "${imagePath.replace(/\\/g, '\\\\')}"
guard let img = NSImage(contentsOfFile: path), let cgImg = img.cgImage(forProposedRect: nil, context: nil) else {
    print("ERROR:cannot_load_image")
    exit(1)
}
${cropLine}
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
let handler = VNImageRequestHandler(cgImage: cgImg, options: [:])
do {
    try handler.perform([request])
    guard let results = request.results else {
        print("ERROR:no_results")
        exit(0)
    }
    var output: [[String]] = []
    for obs in results {
        for top in obs.topCandidates(1) {
            let bbox = obs.boundingBox
            output.append(["\\(top.string)", "\\(bbox.origin.x)", "\\(bbox.origin.y)", "\\(bbox.size.width)", "\\(bbox.size.height)"])
        }
    }
    print(output.description)
} catch {
    print("ERROR:\\(error.localizedDescription)")
    exit(1)
}
`;

  try {
    fs.writeFileSync(tmpSwift, swiftSource, 'utf-8');
    const result = cp.spawnSync('swift', [tmpSwift], { encoding: 'utf-8', timeout: 15000 });
    const stdout = String(result.stdout || '');
    const stderr = String(result.stderr || '');

    if (result.status !== 0 || stdout.startsWith('ERROR:')) {
      return { ok: false, error: stdout.startsWith('ERROR:') ? stdout.slice(6) : stderr || `OCR failed (exit ${result.status})` };
    }

    try {
      const parsed = JSON.parse(stdout.trim());
      if (!Array.isArray(parsed)) return { ok: false, error: 'OCR returned non-array' };
      const texts = parsed.map((item: unknown) => {
        const arr = item as string[];
        return {
          text: arr[0] || '',
          bbox: arr.slice(1).map((s) => parseFloat(s) || 0),
        };
      });
      return { ok: true, texts };
    } catch {
      return { ok: false, error: 'OCR returned invalid JSON' };
    }
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  } finally {
    try { if (fs.existsSync(tmpSwift)) fs.unlinkSync(tmpSwift); } catch { /* ignore */ }
  }
}

async function executeSandboxOrDesktopTool(
  toolName: string,
  rawArgs: string,
  req: EngineRunRequest,
  signal: AbortSignal,
  callbacks: EngineCallbacks,
  tracker: RuntimeReceiptTracker
): Promise<string> {
  tracker.toolCalls += 1;
  let args: Record<string, unknown> = {};
  try {
    args = rawArgs && rawArgs.trim() ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch (err) {
    tracker.lastToolFailedOrTimedOut = true;
    return JSON.stringify({ ok: false, error: `Invalid JSON tool arguments: ${(err as Error).message}` });
  }

  const sandboxId = req.extraEnv?.VELOSWARM_SANDBOX_ID || '';
  const enableDesktop = req.extraEnv?.VELOSWARM_ENABLE_DESKTOP_DRIVER === '1';
  const runtime = createVeloRuntime();

  if (toolName === 'sandbox_exec') {
    const command = String(args.command || '').trim();
    if (!command) return JSON.stringify({ ok: false, error: 'Missing command' });
    const rawTimeout = args.timeout_sec !== undefined ? Number(args.timeout_sec) : 120;
    const timeoutSec = Math.max(5, Math.min(300, Number.isFinite(rawTimeout) ? Math.floor(rawTimeout) : 120));
    const label = String(args.summary || command).replace(/\\s+/g, ' ').trim().slice(0, 46);
    callbacks.onStatus?.(`[工具] 沙箱执行 · ${label}`);
    if (!sandboxId) {
      tracker.lastToolFailedOrTimedOut = true;
      return JSON.stringify({ ok: false, error: 'No sandbox ID in context (isolation mode not enabled)' });
    }
    const res = await runtime.sandboxManager.execInSandbox({ sandboxId, command, timeoutSec });
    if (res.exitCode === 124) {
      tracker.timedOutCmds += 1;
      tracker.failedCmds += 1;
      tracker.lastToolFailedOrTimedOut = true;
    } else if (!res.ok) {
      tracker.failedCmds += 1;
      tracker.lastToolFailedOrTimedOut = true;
    } else {
      tracker.sandboxExecs += 1;
    }
    callbacks.onStatus?.(res.ok ? '[完成] 沙箱执行' : '[完成] 沙箱执行（失败）');
    return JSON.stringify(res);
  }

  if (toolName === 'sandbox_screenshot') {
    callbacks.onStatus?.('[工具] 沙箱截图');
    if (!sandboxId) {
      tracker.lastToolFailedOrTimedOut = true;
      return JSON.stringify({ ok: false, error: 'No sandbox ID in context (isolation mode not enabled)' });
    }
    const res = await runtime.sandboxManager.screenshotSandbox({ sandboxId });
    if (res.ok) {
      tracker.sandboxScreenshots += 1;
    } else {
      tracker.lastToolFailedOrTimedOut = true;
    }
    callbacks.onStatus?.(res.ok ? '[完成] 沙箱截图' : '[完成] 沙箱截图（失败）');
    return JSON.stringify(res);
  }

  if (toolName === 'desktop_action') {
    const action = String(args.action || '').trim();
    if (!action) return JSON.stringify({ ok: false, error: 'Missing action' });
    callbacks.onStatus?.(`[工具] 桌面操控 · ${action}`);
    if (!enableDesktop) {
      tracker.lastToolFailedOrTimedOut = true;
      return JSON.stringify({ ok: false, error: 'Desktop driver not enabled in this context' });
    }
    let params: Record<string, unknown> | undefined;
    if (args.params) {
      try { params = JSON.parse(String(args.params)); } catch { params = undefined; }
    }
    const res = await runtime.desktopDriver.call(action, params);
    if (res.ok) {
      tracker.desktopActions += 1;
    } else {
      tracker.lastToolFailedOrTimedOut = true;
    }
    callbacks.onStatus?.(res.ok ? '[完成] 桌面操控' : '[完成] 桌面操控（失败）');
    return JSON.stringify({ ok: res.ok, stdout: res.stdout, stderr: res.stderr, exitCode: res.exitCode });
  }

  if (toolName === 'desktop_ocr_region') {
    const imagePath = String(args.imagePath || '').trim();
    if (!imagePath) return JSON.stringify({ ok: false, error: 'Missing imagePath' });
    callbacks.onStatus?.('[工具] 桌面 OCR 识别');
    if (!enableDesktop) {
      tracker.lastToolFailedOrTimedOut = true;
      return JSON.stringify({ ok: false, error: 'Desktop driver not enabled in this context' });
    }
    if (process.platform !== 'darwin') {
      return JSON.stringify({ ok: false, error: 'unsupported', code: 'PLATFORM_NOT_SUPPORTED', hint: 'desktop_ocr_region requires macOS (Vision framework)' });
    }
    const cropRatio = args.cropRatio !== undefined ? Number(args.cropRatio) : undefined;
    const result = await runVisionOcr(imagePath, cropRatio);
    if (result.ok) {
      tracker.desktopActions += 1;
      tracker.lastToolFailedOrTimedOut = false;
    } else {
      tracker.lastToolFailedOrTimedOut = true;
    }
    callbacks.onStatus?.(result.ok ? '[完成] OCR 识别' : '[完成] OCR 识别（失败）');
    return JSON.stringify(result);
  }

  tracker.lastToolFailedOrTimedOut = true;
  return JSON.stringify({ ok: false, error: `Unsupported runtime tool: ${toolName}` });
}

async function executeBrowserControlTool(
  toolName: string,
  rawArgs: string,
  req: EngineRunRequest,
  signal: AbortSignal,
  callbacks: EngineCallbacks,
  tracker: RuntimeReceiptTracker
): Promise<string> {
  tracker.toolCalls += 1;
  let args: Record<string, unknown> = {};
  try {
    args = rawArgs && rawArgs.trim() ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch (err) {
    tracker.lastToolFailedOrTimedOut = true;
    return JSON.stringify({ ok: false, error: `Invalid JSON tool arguments: ${(err as Error).message}` });
  }

  const manager = getGlobalBrowserManager();
  if (!manager) {
    tracker.lastToolFailedOrTimedOut = true;
    return JSON.stringify({ ok: false, error: 'Browser runtime manager is not available in this context' });
  }

  const runId = req.extraEnv?.VELOSWARM_RUN_ID || 'default';
  const workerId = req.extraEnv?.VELOSWARM_WORKER_ID || 'default';
  const profileMode = (req.extraEnv?.VELOSWARM_BROWSER_PROFILE_MODE || 'isolated') as 'isolated' | 'shared-cdp' | 'ego-space';
  const cdpUrl = req.extraEnv?.VELOSWARM_BROWSER_CDP_URL || undefined;

  if (signal.aborted) {
    return JSON.stringify({ ok: false, error: 'Aborted' });
  }

  const attached = await manager.attachOrLaunchSession({ runId, workerId, profileMode, cdpUrl });
  if (!attached.ok) {
    tracker.lastToolFailedOrTimedOut = true;
    callbacks.onStatus?.(`[完成] 浏览器通道不可用（${attached.error || 'unknown'}）`);
    return JSON.stringify({ ok: false, error: attached.error || 'Failed to attach browser session' });
  }

  try {
    let output: Record<string, unknown>;
    switch (toolName) {
      case 'browser_navigate': {
        const url = String(args.url || '').trim();
        if (!url) return JSON.stringify({ ok: false, error: 'Missing url' });
        callbacks.onStatus?.(`[工具] 浏览器导航 · ${url.slice(0, 44)}`);
        output = await manager.browserNavigate(workerId, url);
        break;
      }
      case 'browser_snapshot': {
        callbacks.onStatus?.('[工具] 浏览器 DOM 快照');
        output = await manager.browserSnapshot(workerId);
        break;
      }
      case 'browser_click': {
        const target = String(args.target || '').trim();
        if (!target) return JSON.stringify({ ok: false, error: 'Missing target' });
        callbacks.onStatus?.(`[工具] 浏览器点击 · ${target.slice(0, 24)}`);
        output = await manager.browserClick(workerId, target);
        break;
      }
      case 'browser_type': {
        const target = String(args.target || '').trim();
        const text = String(args.text ?? '');
        if (!target) return JSON.stringify({ ok: false, error: 'Missing target' });
        callbacks.onStatus?.(`[工具] 浏览器输入 · ${target.slice(0, 24)}`);
        output = await manager.browserType(workerId, target, text);
        break;
      }
      case 'browser_press': {
        const key = String(args.key || '').trim();
        if (!key) return JSON.stringify({ ok: false, error: 'Missing key' });
        callbacks.onStatus?.(`[工具] 浏览器按键 · ${key}`);
        output = await manager.browserPress(workerId, key);
        break;
      }
      case 'browser_screenshot': {
        const savePathRaw = String(args.save_path || args.savePath || '').trim();
        callbacks.onStatus?.(savePathRaw ? `[工具] 浏览器截图并保存 · ${savePathRaw.slice(0, 36)}` : '[工具] 浏览器截图');
        output = await manager.browserScreenshot(workerId);
        if (savePathRaw && output && output.ok && typeof output.dataUrl === 'string') {
          const b64Match = output.dataUrl.match(/^data:image\/[^;]+;base64,(.+)$/);
          if (b64Match) {
            const safeRel = savePathRaw.replace(/\\/g, '/').replace(/^\/+/, '');
            const absTarget = path.resolve(req.cwd, safeRel);
            const relCheck = path.relative(req.cwd, absTarget);
            if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
              output = { ok: false, error: `save_path must stay inside workspace: ${savePathRaw}` };
            } else {
              const pngBuf = Buffer.from(b64Match[1], 'base64');
              fs.mkdirSync(path.dirname(absTarget), { recursive: true });
              fs.writeFileSync(absTarget, pngBuf);
              const normalizedRel = relCheck.replace(/\\/g, '/');
              tracker.writtenPaths.add(normalizedRel);
              output = {
                ok: true,
                savedPath: normalizedRel,
                bytes: pngBuf.length,
                url: output.url,
                note: `Screenshot saved to ${normalizedRel}. Embed in Markdown as ![说明](./${normalizedRel}) or relative path.`,
              };
            }
          }
        }
        break;
      }
      case 'browser_wait_for': {
        const sel = String(args.selector || '').trim();
        if (!sel) return JSON.stringify({ ok: false, error: 'Missing selector' });
        const timeout = Number(args.timeoutMs) || 10000;
        callbacks.onStatus?.(`[工具] 浏览器等待选择器 · ${sel.slice(0, 24)}`);
        output = await manager.browserWaitFor(workerId, sel, timeout);
        break;
      }
      case 'browser_select_option': {
        const target = String(args.target || '').trim();
        if (!target) return JSON.stringify({ ok: false, error: 'Missing target' });
        const value = String(args.value ?? args.label ?? '');
        callbacks.onStatus?.(`[工具] 浏览器选择选项 · ${target.slice(0, 24)}`);
        output = await manager.browserSelectOption(workerId, target, value);
        break;
      }
      case 'browser_handle_dialog': {
        const accept = args.accept !== false;
        const promptText = args.promptText ? String(args.promptText) : undefined;
        callbacks.onStatus?.(`[工具] 浏览器处理对话框 · ${accept ? '接受' : '取消'}`);
        output = await manager.browserHandleDialog(workerId, accept, promptText);
        break;
      }
      case 'browser_batch_actions': {
        const steps = Array.isArray(args.steps) ? args.steps : [];
        if (steps.length === 0) return JSON.stringify({ ok: false, error: 'Missing steps array' });
        const stepDelay = Number(args.stepDelayMs) || 80;
        callbacks.onStatus?.(`[工具] 浏览器批量动作 · ${steps.length} 步`);
        output = await manager.browserBatchActions(workerId, steps, stepDelay);
        break;
      }
      default:
        return JSON.stringify({ ok: false, error: `Unsupported browser tool: ${toolName}` });
    }
    if (output && output.ok) {
      tracker.browserActions += 1;
      tracker.lastToolFailedOrTimedOut = false;
    } else {
      tracker.lastToolFailedOrTimedOut = true;
    }
    callbacks.onStatus?.(output?.ok ? '[完成] 浏览器操作' : '[完成] 浏览器操作（失败）');
    return JSON.stringify(output);
  } catch (err) {
    tracker.lastToolFailedOrTimedOut = true;
    return JSON.stringify({ ok: false, error: (err as Error).message });
  }
}

async function executeVaultTool(
  toolName: string,
  rawArgs: string,
  req: EngineRunRequest,
  signal: AbortSignal,
  callbacks: EngineCallbacks,
  tracker: RuntimeReceiptTracker
): Promise<string> {
  tracker.toolCalls += 1;
  let args: Record<string, unknown> = {};
  try {
    args = rawArgs && rawArgs.trim() ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch (err) {
    tracker.lastToolFailedOrTimedOut = true;
    return JSON.stringify({ ok: false, error: `Invalid JSON tool arguments: ${(err as Error).message}` });
  }

  if (toolName === 'browser_autofill_credential') {
    const entryId = String(args.entryId || '').trim();
    if (!entryId) {
      tracker.lastToolFailedOrTimedOut = true;
      return JSON.stringify({ ok: false, error: 'Missing entryId (use vault_lookup first)' });
    }
    const passwordSelector = args.passwordSelector ? String(args.passwordSelector) : undefined;
    const totpSelector = args.totpSelector ? String(args.totpSelector) : undefined;
    const runId = req.extraEnv?.VELOSWARM_RUN_ID || 'default';
    const workerId = req.extraEnv?.VELOSWARM_WORKER_ID || 'default';

    // Prefer the in-process daemon executor (fleet workers run inside the daemon).
    const executor = getGlobalVaultAutofillExecutor();
    if (executor) {
      callbacks.onStatus?.('[工具] 密码库盲填（本地执行，不经过模型）');
      const result = await executor({
        runId,
        workerId,
        entryId,
        passwordSelector,
        totpSelector,
      });
      if (result.ok) {
        tracker.lastToolFailedOrTimedOut = false;
        callbacks.onStatus?.(`[完成] 盲填已注入 · ${result.injected?.join(' + ') || 'none'}`);
        return JSON.stringify({
          ok: true,
          injected: result.injected || [],
          riskLevel: result.riskLevel,
        });
      }
      tracker.lastToolFailedOrTimedOut = true;
      callbacks.onStatus?.(`[完成] 盲填未执行 · ${result.error || 'blocked'}`);
      return JSON.stringify({
        ok: false,
        error: result.error,
        pendingApproval: result.pendingApproval || undefined,
        requestId: result.requestId,
        riskLevel: result.riskLevel,
      });
    }

    // Fallback: HTTP to the daemon endpoint (engine running outside the daemon).
    const daemonUrl = String(req.extraEnv?.VELOSWARM_DAEMON_URL || '').trim();
    const daemonToken = String(req.extraEnv?.VELOSWARM_DAEMON_TOKEN || '').trim();
    const workspaceId = String(req.extraEnv?.VELOSWARM_WORKSPACE_ID || '').trim();
    if (daemonUrl && daemonToken && workspaceId) {
      callbacks.onStatus?.('[工具] 密码库盲填（经守护进程执行，不经过模型）');
      try {
        const resp = await fetch(`${daemonUrl}/v1/vault/autofill`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${daemonToken}`,
          },
          body: JSON.stringify({ workspaceId, runId, workerId, entryId, passwordSelector, totpSelector }),
          signal,
        });
        const result = (await resp.json()) as {
          ok: boolean;
          error?: string;
          pendingApproval?: boolean;
          requestId?: string;
          riskLevel?: string;
          injected?: string[];
        };
        if (result.ok) {
          tracker.lastToolFailedOrTimedOut = false;
          callbacks.onStatus?.(`[完成] 盲填已注入 · ${result.injected?.join(' + ') || 'none'}`);
          return JSON.stringify({ ok: true, injected: result.injected || [], riskLevel: result.riskLevel });
        }
        tracker.lastToolFailedOrTimedOut = true;
        callbacks.onStatus?.(`[完成] 盲填未执行 · ${result.error || 'blocked'}`);
        return JSON.stringify({
          ok: false,
          error: result.error,
          pendingApproval: result.pendingApproval,
          requestId: result.requestId,
          riskLevel: result.riskLevel,
        });
      } catch (err) {
        tracker.lastToolFailedOrTimedOut = true;
        return JSON.stringify({ ok: false, error: `Autofill daemon call failed: ${(err as Error).message}` });
      }
    }

    tracker.lastToolFailedOrTimedOut = true;
    return JSON.stringify({
      ok: false,
      error: 'Vault autofill executor is not available in this context (vault not unlocked or browser runtime disabled)',
    });
  }

  tracker.lastToolFailedOrTimedOut = true;
  return JSON.stringify({ ok: false, error: `Unsupported vault tool: ${toolName}` });
}

interface StreamChatCompletionResult {
  reasoningContent: string;
  rawContent: string;
  toolCalls: OpenAiToolCallSpec[];
  finishReason?: string | null;
  usage?: EngineTokenUsage;
  streamOptionsUnsupported?: boolean;
}

function normalizeCompleteToolCalls(
  rawToolCalls?: Array<OpenAiToolCallSpec | OpenAiToolCallDelta>
): OpenAiToolCallSpec[] {
  if (!Array.isArray(rawToolCalls)) return [];
  const out: OpenAiToolCallSpec[] = [];
  for (let i = 0; i < rawToolCalls.length; i += 1) {
    const tc = rawToolCalls[i];
    const fnName = tc?.function?.name || '';
    if (!fnName) continue;
    out.push({
      id: tc?.id || `call_${i}_${Date.now().toString(36)}`,
      type: 'function',
      function: {
        name: fnName,
        arguments: typeof tc?.function?.arguments === 'string' ? tc.function.arguments : '{}',
      },
    });
  }
  return out;
}

async function streamChatCompletionRound(
  endpoint: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  signal: AbortSignal,
  providerName: string,
  model: string,
  opts: {
    includeStreamOptions?: boolean;
    onStreamUpdate?: (reasoningField: string, rawContent: string) => void;
  } = {}
): Promise<StreamChatCompletionResult> {
  const backoffMs = [1200, 3000, 6000];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= backoffMs.length; attempt += 1) {
    try {
      return await streamChatCompletionRoundOnce(
        endpoint,
        headers,
        payload,
        signal,
        providerName,
        model,
        opts
      );
    } catch (err) {
      lastErr = err;
      if (signal.aborted || attempt >= backoffMs.length || !isTransientStreamError(err, signal.aborted)) {
        throw err;
      }
      await sleepAbortable(backoffMs[attempt], signal);
    }
  }
  throw lastErr;
}

async function streamChatCompletionRoundOnce(
  endpoint: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  signal: AbortSignal,
  providerName: string,
  model: string,
  opts: {
    includeStreamOptions?: boolean;
    onStreamUpdate?: (reasoningField: string, rawContent: string) => void;
  } = {}
): Promise<StreamChatCompletionResult> {
  const includeStreamOptions = opts.includeStreamOptions !== false;
  const reqPayload: Record<string, unknown> = {
    ...payload,
    stream: true,
    ...(includeStreamOptions ? { stream_options: { include_usage: true } } : {}),
  };
  const bodyStr = JSON.stringify(reqPayload);
  const nodeResp = await openNodeHttpStream(
    endpoint,
    { ...headers, Accept: 'text/event-stream, application/json' },
    bodyStr,
    signal
  );

  if (nodeResp.status < 200 || nodeResp.status >= 300) {
    let errText = '';
    for await (const chunk of nodeResp.stream) {
      errText += chunk;
      if (errText.length > 2000) break;
    }
    const httpErr = new ApiHttpError(
      nodeResp.status,
      errText,
      formatApiHttpError(nodeResp.status, errText, providerName, model)
    );
    if (includeStreamOptions && isStreamOptionsUnsupportedError(httpErr)) {
      const retryRes = await streamChatCompletionRound(
        endpoint,
        headers,
        payload,
        signal,
        providerName,
        model,
        {
          includeStreamOptions: false,
          onStreamUpdate: opts.onStreamUpdate,
        }
      );
      return { ...retryRes, streamOptionsUnsupported: true };
    }
    throw httpErr;
  }

  let reasoningAcc = '';
  let rawContentAcc = '';
  let finishReason: string | null = null;
  let usage: EngineTokenUsage | undefined;
  const toolCallMap = new Map<number, OpenAiToolCallSpec>();

  const consumeJsonPayload = (rawJsonText: string) => {
    const parsed = JSON.parse(rawJsonText) as {
      choices?: Array<{ message?: ParsedDeltaLike; finish_reason?: string | null }>;
      usage?: RawUsagePayload;
    };
    const first = parsed.choices?.[0];
    const msgObj = first?.message || {};
    finishReason = first?.finish_reason ?? null;
    const parsedUsage = parseUsagePayload(parsed.usage);
    if (parsedUsage) usage = parsedUsage;
    const rText = extractReasoningText(msgObj);
    if (rText) reasoningAcc = rText;
    rawContentAcc = typeof msgObj.content === 'string' ? msgObj.content : '';
    const completeCalls = normalizeCompleteToolCalls(msgObj.tool_calls);
    completeCalls.forEach((tc, idx) => toolCallMap.set(idx, tc));
    opts.onStreamUpdate?.(reasoningAcc, rawContentAcc);
  };

  if (nodeResp.contentType.includes('application/json')) {
    let rawText = '';
    for await (const chunk of nodeResp.stream) {
      rawText += chunk;
    }
    consumeJsonPayload(rawText);
  } else {
    let buffer = '';
    let rawAll = '';
    let sawSse = false;

    const handleDataStr = (dataStr: string) => {
      if (!dataStr || dataStr === '[DONE]') return;
      try {
        const json = JSON.parse(dataStr) as {
          choices?: Array<{
            delta?: ParsedDeltaLike;
            message?: ParsedDeltaLike;
            finish_reason?: string | null;
          }>;
          usage?: RawUsagePayload;
        };
        if (json.usage) {
          const parsedUsage = parseUsagePayload(json.usage);
          if (parsedUsage) usage = parsedUsage;
        }
        const choice = json.choices?.[0];
        if (choice?.finish_reason) {
          finishReason = choice.finish_reason;
        }
        const delta = choice?.delta || choice?.message;
        if (!delta) return;

        let changed = false;
        const rDelta = extractReasoningText(delta);
        if (rDelta) {
          reasoningAcc += rDelta;
          changed = true;
        }
        if (typeof delta.content === 'string' && delta.content) {
          rawContentAcc += delta.content;
          changed = true;
        }
        if (changed) {
          opts.onStreamUpdate?.(reasoningAcc, rawContentAcc);
        }

        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
          for (let i = 0; i < delta.tool_calls.length; i += 1) {
            const tcDelta = delta.tool_calls[i] as OpenAiToolCallDelta;
            const idx = typeof tcDelta.index === 'number' ? tcDelta.index : i;
            let slot = toolCallMap.get(idx);
            if (!slot) {
              slot = {
                id: '',
                type: 'function',
                function: { name: '', arguments: '' },
              };
              toolCallMap.set(idx, slot);
            }
            if (typeof tcDelta.id === 'string' && tcDelta.id) {
              slot.id = tcDelta.id;
            }
            if (typeof tcDelta.function?.name === 'string' && tcDelta.function.name) {
              slot.function.name += tcDelta.function.name;
            }
            if (typeof tcDelta.function?.arguments === 'string' && tcDelta.function.arguments) {
              slot.function.arguments += tcDelta.function.arguments;
            }
          }
        }
      } catch {
        // skip malformed SSE chunk
      }
    };

    for await (const chunk of nodeResp.stream) {
      rawAll += chunk;
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        sawSse = true;
        handleDataStr(line.slice(5).trim());
      }
    }

    if (buffer.trim().startsWith('data:')) {
      sawSse = true;
      handleDataStr(buffer.trim().slice(5).trim());
    } else if (!sawSse && !rawContentAcc && !reasoningAcc && rawAll.trim().startsWith('{')) {
      try {
        consumeJsonPayload(rawAll.trim());
      } catch {
        // ignore non-JSON fallback
      }
    }
  }

  const toolCalls = Array.from(toolCallMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([idx, tc]) => ({
      id: tc.id || `call_${idx}_${Date.now().toString(36)}`,
      type: 'function' as const,
      function: {
        name: tc.function.name,
        arguments: tc.function.arguments || '{}',
      },
    }))
    .filter((tc) => Boolean(tc.function.name));

  return {
    reasoningContent: reasoningAcc,
    rawContent: rawContentAcc,
    toolCalls,
    finishReason,
    usage,
  };
}

function buildOpenAiToolTrace(fnName: string, rawArgs: string, timestamp: string): FleetToolTrace {
  let parsed: Record<string, unknown> = {};
  try {
    parsed = rawArgs && rawArgs.trim() ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch {
    parsed = {};
  }
  const targetPath =
    typeof parsed.path === 'string' && parsed.path.trim()
      ? parsed.path.trim()
      : typeof parsed.imagePath === 'string' && parsed.imagePath.trim()
        ? parsed.imagePath.trim()
        : null;
  const detail =
    typeof parsed.summary === 'string' && parsed.summary.trim()
      ? parsed.summary.trim()
      : typeof parsed.command === 'string' && parsed.command.trim()
        ? parsed.command.trim()
        : typeof parsed.url === 'string' && parsed.url.trim()
          ? parsed.url.trim()
          : typeof parsed.query === 'string' && parsed.query.trim()
            ? parsed.query.trim()
            : typeof parsed.query_or_domain === 'string' && parsed.query_or_domain.trim()
              ? parsed.query_or_domain.trim()
              : typeof parsed.pattern === 'string' && parsed.pattern.trim()
                ? parsed.pattern.trim()
                : typeof parsed.action === 'string' && parsed.action.trim()
                  ? parsed.action.trim()
                  : typeof parsed.target === 'string' && parsed.target.trim()
                    ? parsed.target.trim()
                    : targetPath || '';
  const summary = detail ? `${fnName} · ${detail.replace(/\s+/g, ' ').slice(0, 88)}` : fnName;
  return {
    tool: fnName || 'tool',
    summary,
    targetPath,
    timestamp,
  };
}

export function runOpenAiApiEngine(
  req: EngineRunRequest,
  callbacks: EngineCallbacks = {}
): EngineExecution {
  const controller = new AbortController();
  let replyAcc = '';
  let thinkingAcc = '';
  let reasoningFieldAcc = '';
  let rawContentAcc = '';

  const promise: Promise<EngineRunResult> = (async () => {
    const preset = resolveActiveApiProvider(req.settings);
    const providerName = preset.shortZh;
    const baseUrl = (req.settings.apiBaseUrl || preset.baseUrl || 'http://localhost:11434/v1')
      .trim()
      .replace(/\/+$/, '');
    const endpoint = resolveChatCompletionsUrl(baseUrl);
    const apiKey = (req.settings.apiKey || '').trim();
    const model = (req.settings.apiModel || preset.defaultModel || 'qwen2.5:7b').trim();
    const startTime = Date.now();

    if (providerRequiresApiKey(req.settings) && !apiKey) {
      throw new Error(
        `尚未配置 **${preset.labelZh}** 的 API Key。\n\n` +
          `- 请打开插件设置 →「OpenAI 兼容 / 国产与本地模型直连」，填写 API Key 后重试。\n` +
          `- 若使用本机 Ollama / LM Studio，请先将厂商预设切换为对应本地引擎。`
      );
    }

    const isFleetMode = Boolean(req.extraEnv?.VELOSWARM_RUN_ID);
    const enableFleetControl = !isFleetMode && req.extraEnv?.VELOSWARM_ENABLE_FLEET_CONTROL === '1';
    const enableAgentTools = Boolean(req.allowTools ?? (isFleetMode || enableFleetControl));
    const isCoordinator =
      req.extraEnv?.VELOSWARM_IS_COORDINATOR === '1' ||
      req.extraEnv?.VELOSWARM_AGENT_ROLE === 'Fleet Coordinator';
    const roleKind = req.extraEnv?.VELOSWARM_ROLE_KIND || 'implement';
    const enableBrowser = req.extraEnv?.VELOSWARM_ENABLE_BROWSER_CONTROL === '1';

    const browserRoutingBlock = enableBrowser
      ? [
          '【VeloSwarm 轻量浏览器通道已开启（CDP Browser Runtime）】',
          '- 一切网页类任务（浏览页面、搜索、表单填写、复用登录态、抓取网页内容）优先使用 browser_navigate / browser_snapshot / browser_click / browser_type / browser_press / browser_screenshot / browser_wait_for / browser_select_option / browser_handle_dialog / browser_batch_actions，无需启动重型 VM 或桌面驱动；',
          '- 原生桌面软件（IDE、系统弹窗、本地应用界面）才走 desktop_action；',
          '- 高危或隔离代码执行走 sandbox_exec；',
          '- 仅当 browser_* 不可用时，才回退到 run_command 里的 curl/CLI 方案。',
        ].join('\n')
      : '';

    const systemContent = isFleetMode
      ? [
          req.contextBlock || `You are an autonomous agent working in "${req.cwd}".`,
          `Current workspace directory (cwd): ${req.cwd}`,
          'Respond concisely in clear Markdown matching the user language, without emojis.',
          browserRoutingBlock,
        ].filter(Boolean).join('\n\n')
      : enableFleetControl
        ? [
            `You are VeloSwarm Assistant working in workspace "${path.basename(req.cwd)}".`,
            `Current workspace directory (cwd): ${req.cwd}`,
            'You have real local tools (`run_command`, `read_file`, `write_file`, `list_dir`, and `fleet_create_run` to create & launch real multi-agent Fleets). NEVER claim you cannot probe local URLs or cannot spawn sub-agents.',
            'Respond concisely in clear Markdown matching the user language, without unnecessary emojis.',
            req.contextBlock ? `\n${req.contextBlock}` : '',
            browserRoutingBlock,
          ].filter(Boolean).join('\n')
        : [
            `You are Synapse Bridge, an Obsidian Markdown knowledge assistant working in vault "${path.basename(req.cwd)}".`,
            'Respond concisely in clear Markdown matching the user language, without unnecessary emojis.',
            req.contextBlock ? `\nAttached note & wikilink graph context:\n${req.contextBlock}` : '',
            browserRoutingBlock,
          ].join('\n');

    const messages = normalizeApiMessages(systemContent, req.history, req.prompt, req.images || []);
    const volatileContextText = String(req.volatileContextBlock || '').trim();
    let trailingVolatileSystemIdx = -1;
    if (volatileContextText) {
      // Inject volatile per-turn context as a trailing synthetic system message AFTER
      // conversation history so message 0 stays byte-immutable for KV prefix cache hits.
      trailingVolatileSystemIdx = messages.length;
      messages.push({ role: 'system', content: volatileContextText });
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream, application/json',
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const totalUsage: EngineTokenUsage = {};
    let streamOptionsSupported = true;

    if (enableAgentTools) {
      const tracker: RuntimeReceiptTracker = {
        toolCalls: 0,
        writtenPaths: new Set<string>(),
        failedCmds: 0,
        timedOutCmds: 0,
        backgroundJobsStarted: 0,
        lastToolFailedOrTimedOut: false,
        sandboxExecs: 0,
        sandboxScreenshots: 0,
        desktopActions: 0,
        browserActions: 0,
      };
      const spillRunSegment = String(req.extraEnv?.VELOSWARM_RUN_ID || 'default')
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .slice(0, 48);
      const spillDir = path.join(os.tmpdir(), 'veloswarm-spills', spillRunSegment || 'default');
      try {
        const tools = buildAgentToolSchemas(isCoordinator, roleKind, req.extraEnv);
        const MAX_TOOL_ROUNDS = isCoordinator ? 8 : 40;
        const MAX_TURN_WALL_MS = isCoordinator ? 5 * 60_000 : 10 * 60_000;
        const loopMessages: OpenAiChatMessage[] = [...messages];
        let loopVolatileIdx = trailingVolatileSystemIdx;
        const timeline: FleetTimelineBlock[] = [];
        const toolCallSignatureCounts = new Map<string, number>();
        const pushTimelineBlock = (block: FleetTimelineBlock) => {
          if (block.kind === 'tool_batch') {
            if (block.tools.length === 0) return;
            const last = timeline[timeline.length - 1];
            if (last && last.kind === 'tool_batch') {
              last.tools.push(...block.tools);
            } else {
              timeline.push({
                kind: 'tool_batch',
                tools: [...block.tools],
                timestamp: block.timestamp || new Date().toISOString(),
              });
            }
          } else {
            if (!block.text.trim()) return;
            timeline.push(block);
          }
          callbacks.onTimelineEvent?.(block);
        };
        let lengthContinuationUsed = 0;
        let transitionNudgeCount = 0;
        const emittedSoftLanding = new Set<number>();

        for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
          const hitWallClockCap = round > 0 && Date.now() - startTime >= MAX_TURN_WALL_MS;
          const isFinalSynthesisRound = round === MAX_TOOL_ROUNDS - 1 || hitWallClockCap;
          const remainingRounds = hitWallClockCap ? 1 : MAX_TOOL_ROUNDS - round;

          // Emit one-shot soft-landing guidance at checkpoints [12, 6, 3]
          if (
            !isFinalSynthesisRound &&
            !emittedSoftLanding.has(remainingRounds) &&
            loopMessages[loopMessages.length - 1]?.role === 'tool'
          ) {
            const reminder = buildSoftLandingReminder(remainingRounds);
            if (reminder) {
              emittedSoftLanding.add(remainingRounds);
              loopMessages.push({
                role: 'user',
                content: reminder,
              });
            }
          }

          if (isFinalSynthesisRound && loopMessages[loopMessages.length - 1]?.role === 'tool') {
            loopMessages.push({
              role: 'user',
              content: hitWallClockCap
                ? '【本轮执行时长已达安全上限】请立即停止调用更多工具，基于已完成的工作与已有文件直接给出清晰、客观的最终总结与交付清单。'
                : '【工具调用轮次已达上限】请停止调用更多工具，立即基于已收集的全部实测回显与证据，输出完整、清晰、结构化的最终中文 Markdown 报告与结论。',
            });
          }

          // Proactive context compaction (triggers at >80% of 96k token budget or >3 retained images)
          const compacted = compactToolLoopMessages(loopMessages);
          if (compacted.compacted) {
            loopMessages.splice(0, loopMessages.length, ...compacted.messages);
            if (compacted.foldedMessageCount > 0) {
              loopVolatileIdx = -1;
              callbacks.onStatus?.(
                `[压缩] 上下文自动压缩 (${compacted.tokensBefore} -> ${compacted.tokensAfter} est. tokens，折叠 ${compacted.foldedMessageCount} 条消息)`
              );
            }
          }

          const buildRoundPayload = (): Record<string, unknown> => {
            const nextPayload: Record<string, unknown> = {
              model,
              max_tokens: DEFAULT_AGENT_MAX_TOKENS,
              messages: loopMessages,
            };
            if (tools.length > 0 && !isFinalSynthesisRound) {
              nextPayload.tools = tools;
            }
            return nextPayload;
          };

          const roundStartedAt = Date.now();
          const priorThinkingAcc = thinkingAcc;
          const runStreamRound = async (): Promise<StreamChatCompletionResult> => {
            let roundLatestThinking = '';
            let roundLatestReply = '';
            thinkingAcc = priorThinkingAcc;
            const res = await streamChatCompletionRound(
              endpoint,
              headers,
              buildRoundPayload(),
              controller.signal,
              providerName,
              model,
              {
                includeStreamOptions: streamOptionsSupported,
                onStreamUpdate: (roundReasoningField, roundRawContent) => {
                  const liveSplit = roundRawContent
                    ? splitInlineThinkTags(roundRawContent)
                    : { thinking: '', reply: '', inThinkBlock: false };
                  const liveRoundThinking = [roundReasoningField.trim(), liveSplit.thinking.trim()]
                    .filter(Boolean)
                    .join('\n\n');
                  if (liveRoundThinking && liveRoundThinking !== roundLatestThinking) {
                    roundLatestThinking = liveRoundThinking;
                    const nextThinkingAcc = [priorThinkingAcc, liveRoundThinking]
                      .filter(Boolean)
                      .join('\n\n');
                    if (nextThinkingAcc !== thinkingAcc) {
                      thinkingAcc = nextThinkingAcc;
                      callbacks.onThinking?.(thinkingAcc);
                      callbacks.onThinkingDelta?.(thinkingAcc);
                    }
                  }
                  if (liveSplit.reply && liveSplit.reply !== roundLatestReply) {
                    roundLatestReply = liveSplit.reply;
                    replyAcc = liveSplit.reply;
                    callbacks.onTextDelta?.(replyAcc);
                  }
                },
              }
            );
            if (res.streamOptionsUnsupported) {
              streamOptionsSupported = false;
            }
            return res;
          };

          let completion: StreamChatCompletionResult;
          let retriedOverflow = false;
          let retriedTrailingSystem = false;
          while (true) {
            try {
              completion = await runStreamRound();
              break;
            } catch (roundErr) {
              const errStr = (roundErr as Error)?.message || '';
              // Fallback if a strict provider rejects trailing synthetic system message
              if (
                !retriedTrailingSystem &&
                loopVolatileIdx > 0 &&
                isTrailingSystemRoleError(roundErr) &&
                foldTrailingVolatileSystemMessage(loopMessages, loopVolatileIdx)
              ) {
                retriedTrailingSystem = true;
                loopVolatileIdx = -1;
                if (trailingVolatileSystemIdx > 0) {
                  foldTrailingVolatileSystemMessage(messages, trailingVolatileSystemIdx);
                  trailingVolatileSystemIdx = -1;
                }
                continue;
              }
              // Auto-compact and retry once on HTTP 400 context overflow
              if (!retriedOverflow && isContextOverflowError(roundErr)) {
                retriedOverflow = true;
                const forcedCompact = compactToolLoopMessages(loopMessages, {
                  force: true,
                  maxContextTokens: 64_000,
                  minTailMessages: 4,
                  targetTailTokens: 16_000,
                });
                loopMessages.splice(0, loopMessages.length, ...forcedCompact.messages);
                loopVolatileIdx = -1;
                callbacks.onStatus?.(
                  `[压缩重试] 触发上下文长度上限，已强制压缩 (${forcedCompact.tokensBefore} -> ${forcedCompact.tokensAfter} est. tokens) 并自动重试`
                );
                continue;
              }
              // Graceful fallback to non-tool streaming if provider rejects `tools` field on round 0
              if (round === 0 && /HTTP 400/i.test(errStr) && /tool/i.test(errStr)) {
                completion = null as unknown as StreamChatCompletionResult;
                break;
              }
              throw roundErr;
            }
          }
          if (!completion) {
            break;
          }

          mergeTokenUsage(totalUsage, completion.usage);

          const roundElapsedMs = Math.max(0, Date.now() - roundStartedAt);
          const roundNowIso = new Date().toISOString();
          const finishReason = completion.finishReason;

          const rText = completion.reasoningContent;
          const rawText = completion.rawContent;
          const split = rawText ? splitInlineThinkTags(rawText) : { thinking: '', reply: '' };

          const roundThinking = [rText.trim(), split.thinking.trim()].filter(Boolean).join('\n\n');
          if (roundThinking) {
            const nextThinkingAcc = [priorThinkingAcc, roundThinking].filter(Boolean).join('\n\n');
            if (nextThinkingAcc !== thinkingAcc) {
              thinkingAcc = nextThinkingAcc;
              callbacks.onThinking?.(thinkingAcc);
              callbacks.onThinkingDelta?.(thinkingAcc);
            }
            pushTimelineBlock({
              kind: 'thinking',
              text: roundThinking,
              durationMs: roundElapsedMs,
              timestamp: roundNowIso,
            });
          }

          let roundReplyText = '';
          if (rawText) {
            roundReplyText = split.reply.trim();
            if (roundReplyText && split.reply !== replyAcc) {
              replyAcc = split.reply;
              callbacks.onTextDelta?.(replyAcc);
            }
          }

          const toolCalls = completion.toolCalls;

          // Handle finish_reason === 'length' with empty content (reasoning tokens exhausted server cap)
          if (
            finishReason === 'length' &&
            toolCalls.length === 0 &&
            !roundReplyText &&
            !isFinalSynthesisRound &&
            lengthContinuationUsed < 1
          ) {
            lengthContinuationUsed += 1;
            callbacks.onStatus?.('[诊断] 模型触及 max_tokens 长度上限且正文为空，正在补发精简收尾请求...');
            loopMessages.push({
              role: 'user',
              content:
                '上一轮推理内容触及长度上限（finish_reason=length）导致正文为空。请立刻压缩思考过程，直接输出简洁明确的下一步工具调用或最终结论正文。',
            });
            continue;
          }

          if (toolCalls.length === 0 || isFinalSynthesisRound) {
            let finalText = (roundReplyText || replyAcc || rawText).trim();

            // Intercept short transitional plan text after a tool failure/timeout for execute_ops/implement
            if (
              !isCoordinator &&
              !isFinalSynthesisRound &&
              (roleKind === 'execute_ops' || roleKind === 'implement') &&
              tracker.lastToolFailedOrTimedOut &&
              transitionNudgeCount < 2 &&
              isShortTransitionPlanText(finalText)
            ) {
              transitionNudgeCount += 1;
              if (finalText) {
                pushTimelineBlock({
                  kind: 'text',
                  text: finalText,
                  timestamp: new Date().toISOString(),
                });
              }
              callbacks.onStatus?.(
                `[续推 ${transitionNudgeCount}/2] 检测到未完工过渡计划，已自动提示继续调用工具执行...`
              );
              loopMessages.push({ role: 'assistant', content: finalText });
              loopMessages.push({
                role: 'user',
                content:
                  '【系统自动续推】你刚才仅输出了简短过渡计划而未发出工具调用，任务尚未完成！请立即调用工具（如遇到命令超时请直接改用 start_background_command + check_background_command）完成实际脚本运行与结果文件核验，全部落地后再输出最终交付报告。',
              });
              replyAcc = '';
              continue;
            }

            // If still empty, perform 1 forced summary retry WITHOUT tools / tool_choice before failing
            if (!finalText) {
              callbacks.onStatus?.('[重试] 模型返回空正文，正在补发强制总结请求...');
              const summaryMessages: OpenAiChatMessage[] = [
                ...loopMessages,
                {
                  role: 'user',
                  content:
                    '请基于上方工具执行结果与上下文，直接输出清晰、客观的最终状态总结与实际产出清单（禁止返回空内容）。',
                },
              ];
              const retryStartedAt = Date.now();
              const retryPriorThinking = thinkingAcc;
              let retryLatestThinking = '';
              let retryLatestReply = '';
              const retryRes = await streamChatCompletionRound(
                endpoint,
                headers,
                {
                  model,
                  max_tokens: DEFAULT_AGENT_MAX_TOKENS,
                  messages: summaryMessages,
                },
                controller.signal,
                providerName,
                model,
                {
                  includeStreamOptions: streamOptionsSupported,
                  onStreamUpdate: (rField, rContent) => {
                    const rSplit = rContent
                      ? splitInlineThinkTags(rContent)
                      : { thinking: '', reply: '', inThinkBlock: false };
                    const rThink = [rField.trim(), rSplit.thinking.trim()].filter(Boolean).join('\n\n');
                    if (rThink && rThink !== retryLatestThinking) {
                      retryLatestThinking = rThink;
                      const nextThinking = [retryPriorThinking, rThink].filter(Boolean).join('\n\n');
                      if (nextThinking !== thinkingAcc) {
                        thinkingAcc = nextThinking;
                        callbacks.onThinking?.(thinkingAcc);
                        callbacks.onThinkingDelta?.(thinkingAcc);
                      }
                    }
                    if (rSplit.reply && rSplit.reply !== retryLatestReply) {
                      retryLatestReply = rSplit.reply;
                      replyAcc = rSplit.reply;
                      callbacks.onTextDelta?.(replyAcc);
                    }
                  },
                }
              );
              if (retryRes.streamOptionsUnsupported) {
                streamOptionsSupported = false;
              }
              mergeTokenUsage(totalUsage, retryRes.usage);
              const retryElapsedMs = Math.max(0, Date.now() - retryStartedAt);
              const retryReason = retryRes.reasoningContent;
              const retryRaw = retryRes.rawContent;
              const retrySplit = splitInlineThinkTags(retryRaw);
              const retryThinking = [retryReason.trim(), retrySplit.thinking.trim()].filter(Boolean).join('\n\n');
              if (retryThinking) {
                const nextThinking = [retryPriorThinking, retryThinking].filter(Boolean).join('\n\n');
                if (nextThinking !== thinkingAcc) {
                  thinkingAcc = nextThinking;
                  callbacks.onThinking?.(thinkingAcc);
                  callbacks.onThinkingDelta?.(thinkingAcc);
                }
                pushTimelineBlock({
                  kind: 'thinking',
                  text: retryThinking,
                  durationMs: retryElapsedMs,
                  timestamp: new Date().toISOString(),
                });
              }
              finalText = (retrySplit.reply || retryRaw).trim();
              if (finalText && finalText !== replyAcc) {
                replyAcc = finalText;
                callbacks.onTextDelta?.(replyAcc);
              }
            }

            if (!finalText) {
              throw new EmptyModelResponseError(
                `${providerName} (${model}) 返回空响应（finish_reason=${finishReason || 'unknown'}，强制总结重试后仍为空）`
              );
            }

            pushTimelineBlock({
              kind: 'text',
              text: stripEmoji(finalText),
              timestamp: new Date().toISOString(),
            });

            const durationSec = (Date.now() - startTime) / 1000;
            return {
              reply: stripEmoji(finalText),
              thinking: stripEmoji(thinkingAcc),
              sessionSource: 'api',
              durationSec,
              engineTag: model,
              runtimeReceipt: buildFinalRuntimeReceipt(req.cwd, startTime, tracker),
              timeline: timeline.length > 0 ? timeline : undefined,
              usage: hasAnyUsage(totalUsage) ? totalUsage : undefined,
            };
          }

          if (roundReplyText) {
            pushTimelineBlock({
              kind: 'text',
              text: roundReplyText,
              timestamp: new Date().toISOString(),
            });
          }

          // Preserve raw reasoning_content on assistant tool_calls turns so DeepSeek-reasoner,
          // GLM-5.3, and Xing4.1 maintain unbroken chain-of-thought across tool rounds.
          const roundReasoning = rText.trim() ? rText : '';
          loopMessages.push({
            role: 'assistant',
            content: rawText || '',
            ...(roundReasoning ? { reasoning_content: roundReasoning } : {}),
            tool_calls: toolCalls,
          });

          tracker.lastToolFailedOrTimedOut = false;
          for (let tcIdx = 0; tcIdx < toolCalls.length; tcIdx += 1) {
            const tc = toolCalls[tcIdx];
            const fnName = tc?.function?.name || '';
            const fnArgs = tc?.function?.arguments || '{}';
            const trace = buildOpenAiToolTrace(fnName, fnArgs, new Date().toISOString());
            pushTimelineBlock({
              kind: 'tool_batch',
              tools: [trace],
              timestamp: trace.timestamp,
            });
            let toolOutput: string;
            const callSig = `${fnName}:${String(fnArgs || '').replace(/\s+/g, ' ').trim().slice(0, 320)}`;
            const repeatCount = (toolCallSignatureCounts.get(callSig) || 0) + 1;
            toolCallSignatureCounts.set(callSig, repeatCount);
            if (repeatCount >= 3 && fnName !== 'check_background_command' && fnName !== 'browser_snapshot') {
              toolOutput =
                `[防死循环拦截] 你已连续 ${repeatCount} 次使用完全相同的参数调用 ${fnName}。` +
                `严禁重复空转！请立即换用其他思路、直接落盘核心交付物，或基于已有结果收尾总结。`;
              callbacks.onStatus?.(`[防死循环] 已拦截重复调用 ${fnName} (第 ${repeatCount} 次)`);
            } else if (fnName === 'sandbox_exec' || fnName === 'sandbox_screenshot' || fnName === 'desktop_action' || fnName === 'desktop_ocr_region') {
              toolOutput = await executeSandboxOrDesktopTool(
                fnName,
                fnArgs,
                req,
                controller.signal,
                callbacks,
                tracker
              );
            } else if (
              fnName === 'browser_navigate' ||
              fnName === 'browser_snapshot' ||
              fnName === 'browser_click' ||
              fnName === 'browser_type' ||
              fnName === 'browser_press' ||
              fnName === 'browser_screenshot' ||
              fnName === 'browser_wait_for' ||
              fnName === 'browser_select_option' ||
              fnName === 'browser_handle_dialog' ||
              fnName === 'browser_batch_actions'
            ) {
              toolOutput = await executeBrowserControlTool(
                fnName,
                fnArgs,
                req,
                controller.signal,
                callbacks,
                tracker
              );
            } else if (fnName === 'browser_autofill_credential') {
              toolOutput = await executeVaultTool(
                fnName,
                fnArgs,
                req,
                controller.signal,
                callbacks,
                tracker
              );
            } else if (fnName === 'fleet_create_run') {
              const handler = getGlobalFleetLaunchHandler();
              const workspaceId = String(req.extraEnv?.VELOSWARM_WORKSPACE_ID || '').trim();
              const chatRunId = String(req.extraEnv?.VELOSWARM_CHAT_RUN_ID || '').trim() || undefined;
              if (!handler || !workspaceId) {
                toolOutput = JSON.stringify({
                  ok: false,
                  error: 'Fleet launch bridge is not active in this runtime.',
                });
              } else {
                try {
                  const parsed = fnArgs && fnArgs.trim() ? (JSON.parse(fnArgs) as Record<string, unknown>) : {};
                  const mission =
                    parsed.verifierRequired || (Array.isArray(parsed.deliverables) && parsed.deliverables.length > 0)
                      ? {
                          verifierRequired:
                            typeof parsed.verifierRequired === 'boolean' ? parsed.verifierRequired : undefined,
                          deliverables: Array.isArray(parsed.deliverables)
                            ? parsed.deliverables.map(String).filter(Boolean)
                            : undefined,
                        }
                      : undefined;
                  callbacks.onStatus?.('[工具] 正在创建并启动多 Agent 协同舰队...');
                  const launchRes = await handler(
                    { workspaceId, chatRunId },
                    {
                      title: typeof parsed.title === 'string' ? parsed.title : undefined,
                      objective: String(parsed.objective || req.prompt || '').trim(),
                      strategy:
                        parsed.strategy === 'role-squad' ||
                        parsed.strategy === 'fanout' ||
                        parsed.strategy === 'bots' ||
                        parsed.strategy === 'coordinator'
                          ? parsed.strategy
                          : 'coordinator',
                      engines: Array.isArray(parsed.engines)
                        ? parsed.engines.map(String).filter(Boolean)
                        : undefined,
                      lockedEngineMode:
                        typeof parsed.lockedEngineMode === 'string' && parsed.lockedEngineMode.trim()
                          ? parsed.lockedEngineMode.trim()
                          : undefined,
                      enableBrowserControl:
                        typeof parsed.enableBrowserControl === 'boolean'
                          ? parsed.enableBrowserControl
                          : undefined,
                      requireBlueprintConfirm:
                        typeof parsed.requireBlueprintConfirm === 'boolean'
                          ? parsed.requireBlueprintConfirm
                          : undefined,
                      workers: Array.isArray(parsed.workers)
                        ? (parsed.workers as Array<Record<string, unknown>>)
                            .filter((w) => w && typeof w.objective === 'string')
                            .map((w) => ({
                              role: String(w.role || w.title || 'Specialist'),
                              title: typeof w.title === 'string' ? w.title : undefined,
                              roleKind:
                                w.roleKind === 'research' ||
                                w.roleKind === 'execute_ops' ||
                                w.roleKind === 'implement' ||
                                w.roleKind === 'verify'
                                  ? w.roleKind
                                  : undefined,
                              objective: String(w.objective),
                              engineMode: typeof w.engineMode === 'string' ? w.engineMode : undefined,
                              dependsOn: Array.isArray(w.dependsOn) ? w.dependsOn.map(String) : undefined,
                              scopeFolders: Array.isArray(w.scopeFolders) ? w.scopeFolders.map(String) : undefined,
                              equippedSkills: Array.isArray(w.equippedSkills)
                                ? w.equippedSkills.map(String)
                                : undefined,
                            }))
                        : undefined,
                      mission,
                    }
                  );
                  toolOutput = JSON.stringify(
                    launchRes.ok
                      ? {
                          ...launchRes,
                          note: '舰队已在 VeloSwarm 后台真实创建并启动，无需重复创建。请向用户清晰汇报已启动的舰队标题、引擎锁定与分工，并提示点击消息下方卡片前往协同画布实时观察或接管。',
                        }
                      : launchRes
                  );
                } catch (err) {
                  toolOutput = JSON.stringify({
                    ok: false,
                    error: `fleet_create_run failed: ${(err as Error).message}`,
                  });
                }
              }
            } else {
              toolOutput = await executeLocalAgentTool(
                fnName,
                fnArgs,
                req,
                controller.signal,
                callbacks,
                tracker
              );
            }
            const spilled = spillOversizedToolOutput(
              fnName || 'tool',
              tc.id || `r${round}_${tcIdx}`,
              toolOutput,
              { spillDir }
            );
            loopMessages.push({
              role: 'tool',
              tool_call_id: tc.id,
              content: spilled.content,
            });
          }
        }
      } catch (toolLoopErr) {
        if ((toolLoopErr as Error).name === 'AbortError' || controller.signal.aborted) {
          throw new EngineAbortedError(replyAcc, thinkingAcc);
        }
        if (toolLoopErr instanceof EmptyModelResponseError) {
          throw toolLoopErr;
        }
        const msg = (toolLoopErr as Error).message || String(toolLoopErr);
        if (msg.startsWith('HTTP ')) {
          throw new Error(msg);
        }
        throw new Error(
          `无法连接到 **${providerName}** 端点 \`${endpoint}\`：\n\n\`\`\`text\n${msg}\n\`\`\`\n\n` +
            '> 提示：请在设置中检查厂商预设、API Base URL、API Key 与模型名称。'
        );
      }
    }

    const syncContentAndThink = () => {
      const split = splitInlineThinkTags(rawContentAcc);
      const combinedThinking = [reasoningFieldAcc, split.thinking]
        .filter(Boolean)
        .join('\n')
        .trim();
      if (combinedThinking && combinedThinking !== thinkingAcc) {
        thinkingAcc = combinedThinking;
        callbacks.onThinking?.(thinkingAcc);
        callbacks.onThinkingDelta?.(thinkingAcc);
      }
      if (split.reply !== replyAcc) {
        replyAcc = split.reply;
        if (replyAcc) callbacks.onTextDelta?.(replyAcc);
      }
    };

    const consumeJsonBody = (rawJsonText: string) => {
      const json = JSON.parse(rawJsonText) as {
        choices?: Array<{
          message?: ParsedDeltaLike;
        }>;
        usage?: RawUsagePayload;
      };
      mergeTokenUsage(totalUsage, parseUsagePayload(json.usage));
      const msgObj = json.choices?.[0]?.message || {};
      const rText = extractReasoningText(msgObj);
      if (rText) reasoningFieldAcc = String(rText);
      rawContentAcc = String(msgObj.content || '');
      syncContentAndThink();
    };

    const consumeSseChunks = async (chunks: AsyncIterable<string>) => {
      let buffer = '';
      let rawAll = '';
      let sawSse = false;

      const handleDataStr = (dataStr: string) => {
        if (!dataStr || dataStr === '[DONE]') return;
        try {
          const json = JSON.parse(dataStr) as {
            choices?: Array<{
              delta?: ParsedDeltaLike;
              message?: ParsedDeltaLike;
            }>;
            usage?: RawUsagePayload;
          };
          if (json.usage) {
            mergeTokenUsage(totalUsage, parseUsagePayload(json.usage));
          }
          const delta = json.choices?.[0]?.delta || json.choices?.[0]?.message || {};
          const rDelta = extractReasoningText(delta);
          if (rDelta) {
            reasoningFieldAcc += rDelta;
            syncContentAndThink();
          }
          if (typeof delta.content === 'string' && delta.content) {
            rawContentAcc += delta.content;
            syncContentAndThink();
          }
        } catch {
          // skip malformed chunk
        }
      };

      for await (const decoded of chunks) {
        rawAll += decoded;
        buffer += decoded;
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          sawSse = true;
          handleDataStr(line.slice(5).trim());
        }
      }

      if (buffer.trim().startsWith('data:')) {
        sawSse = true;
        handleDataStr(buffer.trim().slice(5).trim());
      } else if (!sawSse && !rawContentAcc && rawAll.trim().startsWith('{')) {
        try {
          consumeJsonBody(rawAll.trim());
        } catch {
          // ignore
        }
      }
    };

    const executeSimpleStream = async (
      includeStreamOpts: boolean,
      activeMessages: OpenAiChatMessage[]
    ): Promise<void> => {
      const bodyStr = JSON.stringify({
        model,
        stream: true,
        ...(includeStreamOpts ? { stream_options: { include_usage: true } } : {}),
        max_tokens: DEFAULT_AGENT_MAX_TOKENS,
        messages: activeMessages,
      });

      let resp: Response | null = null;
      let useNodeFallback = false;

      try {
        resp = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: bodyStr,
          signal: controller.signal,
        });
      } catch (fetchErr) {
        const errName = (fetchErr as Error)?.name || '';
        const errMsg = String((fetchErr as Error)?.message || '');
        if (errName === 'AbortError' || controller.signal.aborted) {
          throw fetchErr;
        }
        // In Electron renderer, CORS-blocked domestic endpoints throw TypeError("Failed to fetch").
        if (errName === 'TypeError' || /failed to fetch|cors|load failed/i.test(errMsg)) {
          useNodeFallback = true;
        } else {
          throw fetchErr;
        }
      }

      if (useNodeFallback) {
        const nodeResp = await openNodeHttpStream(endpoint, headers, bodyStr, controller.signal);
        if (nodeResp.status < 200 || nodeResp.status >= 300) {
          let errText = '';
          for await (const c of nodeResp.stream) {
            errText += c;
            if (errText.length > 1600) break;
          }
          throw new ApiHttpError(
            nodeResp.status,
            errText,
            formatApiHttpError(nodeResp.status, errText, providerName, model)
          );
        }

        if (nodeResp.contentType.includes('application/json')) {
          let fullText = '';
          for await (const c of nodeResp.stream) fullText += c;
          consumeJsonBody(fullText);
        } else {
          await consumeSseChunks(nodeResp.stream);
        }
      } else if (resp) {
        if (!resp.ok) {
          const errBody = await resp.text();
          throw new ApiHttpError(
            resp.status,
            errBody,
            formatApiHttpError(resp.status, errBody, providerName, model)
          );
        }

        const contentType = (resp.headers?.get?.('content-type') || '').toLowerCase();
        if (
          contentType.includes('application/json') ||
          !resp.body ||
          typeof resp.body.getReader !== 'function'
        ) {
          const rawText = await resp.text();
          consumeJsonBody(rawText);
        } else {
          const reader = resp.body.getReader();
          const decoder = new TextDecoder('utf-8');
          const fetchIterable: AsyncIterable<string> = {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  const { done, value } = await reader.read();
                  if (done) return { value: undefined, done: true };
                  return { value: decoder.decode(value, { stream: true }), done: false };
                },
              };
            },
          };
          await consumeSseChunks(fetchIterable);
        }
      }
    };

    try {
      const simpleMessages = [...messages];
      let simpleVolatileIdx = trailingVolatileSystemIdx;
      let includeOpts = streamOptionsSupported;
      let retriedSimpleSystem = false;
      while (true) {
        try {
          await executeSimpleStream(includeOpts, simpleMessages);
          break;
        } catch (simpleErr) {
          if (includeOpts && isStreamOptionsUnsupportedError(simpleErr)) {
            includeOpts = false;
            continue;
          }
          if (
            !retriedSimpleSystem &&
            simpleVolatileIdx > 0 &&
            isTrailingSystemRoleError(simpleErr) &&
            foldTrailingVolatileSystemMessage(simpleMessages, simpleVolatileIdx)
          ) {
            retriedSimpleSystem = true;
            simpleVolatileIdx = -1;
            continue;
          }
          throw simpleErr;
        }
      }

      const durationSec = (Date.now() - startTime) / 1000;
      const trimmedStreamReply = replyAcc.trim();
      if (!trimmedStreamReply && isFleetMode) {
        throw new EmptyModelResponseError(`${providerName} (${model}) 流式返回空响应`);
      }
      const streamTimeline: FleetTimelineBlock[] = [];
      const streamNowIso = new Date().toISOString();
      if (thinkingAcc.trim()) {
        streamTimeline.push({
          kind: 'thinking',
          text: thinkingAcc.trim(),
          durationMs: Math.max(0, Date.now() - startTime),
          timestamp: streamNowIso,
        });
      }
      if (trimmedStreamReply) {
        streamTimeline.push({
          kind: 'text',
          text: stripEmoji(trimmedStreamReply),
          timestamp: streamNowIso,
        });
      }
      return {
        reply: stripEmoji(trimmedStreamReply || '(Empty response)'),
        thinking: stripEmoji(thinkingAcc),
        sessionSource: 'api',
        durationSec,
        engineTag: model,
        timeline: streamTimeline.length > 0 ? streamTimeline : undefined,
        usage: hasAnyUsage(totalUsage) ? totalUsage : undefined,
      };
    } catch (err) {
      if ((err as Error).name === 'AbortError' || controller.signal.aborted) {
        throw new EngineAbortedError(replyAcc, thinkingAcc);
      }
      if (err instanceof EmptyModelResponseError) {
        throw err;
      }
      const msg = (err as Error).message || String(err);
      if (msg.startsWith('HTTP ')) {
        throw new Error(msg);
      }
      throw new Error(
        `无法连接到 **${providerName}** 端点 \`${endpoint}\`：\n\n\`\`\`text\n${msg}\n\`\`\`\n\n` +
          '> 提示：请在设置中检查厂商预设、API Base URL、API Key 与模型名称；若为本地模型请先启动 Ollama / LM Studio。'
      );
    }
  })();

  return {
    promise,
    abort: () => controller.abort(),
  };
}
