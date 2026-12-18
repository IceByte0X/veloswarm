import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface CompactableContentPart {
  type: string;
  text?: string;
  image_url?: { url: string };
}

export interface CompactableToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface CompactableMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | CompactableContentPart[] | null;
  reasoning_content?: string | null;
  tool_calls?: CompactableToolCall[];
  tool_call_id?: string;
}

export interface SpillOversizedToolOutputOptions {
  /** Preferred spill directory; falls back to `<os.tmpdir()>/veloswarm-spills` on failure. */
  spillDir?: string;
  /** Maximum inline character count before spilling to disk (default 10_000). */
  maxInlineChars?: number;
  /** Head snippet character count retained inline when spilled (default 3_500). */
  headChars?: number;
  /** Tail snippet character count retained inline when spilled (default 2_000). */
  tailChars?: number;
}

export interface SpillOversizedToolOutputResult {
  content: string;
  spilled: boolean;
  spillPath?: string;
  originalChars: number;
  omittedChars: number;
}

export interface CompactToolLoopOptions {
  /** Maximum context budget in estimated tokens (default 96_000). */
  maxContextTokens?: number;
  /** Ratio of maxContextTokens at which proactive compaction triggers (default 0.80). */
  triggerRatio?: number;
  /** Force compaction regardless of token estimate (e.g. after HTTP 400 context overflow). */
  force?: boolean;
  /** Minimum number of recent tail messages to retain (default 6). */
  minTailMessages?: number;
  /** Target token budget for retained tail messages (default 24_000). */
  targetTailTokens?: number;
  /** Maximum number of base64/dataURL images retained in tool messages (default 3). */
  maxRetainedImages?: number;
}

export interface CompactToolLoopResult<T extends CompactableMessage = CompactableMessage> {
  messages: T[];
  compacted: boolean;
  prunedImages: number;
  foldedMessageCount: number;
  tokensBefore: number;
  tokensAfter: number;
}

export const DEFAULT_MAX_INLINE_TOOL_CHARS = 10_000;
export const DEFAULT_SPILL_HEAD_CHARS = 3_500;
export const DEFAULT_SPILL_TAIL_CHARS = 2_000;
export const DEFAULT_CONTEXT_BUDGET_TOKENS = 96_000;
export const DEFAULT_COMPACT_TRIGGER_RATIO = 0.8;
export const DEFAULT_MIN_TAIL_MESSAGES = 6;
export const DEFAULT_TARGET_TAIL_TOKENS = 24_000;
export const DEFAULT_MAX_RETAINED_IMAGES = 3;
export const SOFT_LANDING_CHECKPOINTS = [12, 6, 3] as const;

const INLINE_DATA_URL_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]{128,}/g;
const SPILL_PATH_HINT_RE = /Full output saved to:\s*([^\s—\]\)]+)/g;

function sanitizeFileSegment(input: string, fallback: string): string {
  const cleaned = String(input || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

function ensureSpillFile(preferredDir: string | undefined, fileName: string, content: string): string | undefined {
  const candidates: string[] = [];
  if (preferredDir && preferredDir.trim()) {
    candidates.push(preferredDir.trim());
  }
  const fallbackDir = path.join(os.tmpdir(), 'veloswarm-spills');
  if (!candidates.includes(fallbackDir)) {
    candidates.push(fallbackDir);
  }

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const fullPath = path.join(dir, fileName);
      fs.writeFileSync(fullPath, content, 'utf-8');
      return fullPath;
    } catch {
      // try next candidate directory
    }
  }
  return undefined;
}

/**
 * Persist oversized tool outputs (> 10_000 chars by default) to disk so the model
 * retains a clean head + tail plus exact file path hint for ranged `read_file`
 * without bloating the context window.
 */
export function spillOversizedToolOutput(
  toolName: string,
  callId: string,
  rawOutput: string,
  opts: SpillOversizedToolOutputOptions = {}
): SpillOversizedToolOutputResult {
  const text = typeof rawOutput === 'string' ? rawOutput : String(rawOutput ?? '');
  const maxInlineChars = Math.max(1024, opts.maxInlineChars ?? DEFAULT_MAX_INLINE_TOOL_CHARS);
  if (text.length <= maxInlineChars) {
    return {
      content: text,
      spilled: false,
      originalChars: text.length,
      omittedChars: 0,
    };
  }

  const headChars = Math.max(256, opts.headChars ?? DEFAULT_SPILL_HEAD_CHARS);
  const tailChars = Math.max(256, opts.tailChars ?? DEFAULT_SPILL_TAIL_CHARS);
  const safeTool = sanitizeFileSegment(toolName, 'tool');
  const safeCallId = sanitizeFileSegment(callId || Date.now().toString(36), 'call');
  const fileName = `${safeTool}_${safeCallId}.log`;
  const spillPath = ensureSpillFile(opts.spillDir, fileName, text);

  const head = text.slice(0, headChars);
  const tail = text.slice(-tailChars);
  const omittedChars = Math.max(0, text.length - headChars - tailChars);
  const totalLines = text.split(/\r?\n/).length;

  const locationHint = spillPath
    ? `Full output saved to: ${spillPath} — use read_file(path="${spillPath}", startLine=..., endLine=...) to inspect any omitted section without losing data.`
    : 'Disk spill unavailable; only head and tail excerpts are retained.';

  const content = [
    head,
    `\n... [Tool output truncated: omitted ${omittedChars} chars of ${text.length} total chars (~${totalLines} lines). ${locationHint}] ...\n`,
    tail,
  ].join('\n');

  return {
    content,
    spilled: true,
    spillPath,
    originalChars: text.length,
    omittedChars,
  };
}

function estimateStringTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkCount += 1;
    }
  }
  const nonCjkCount = text.length - cjkCount;
  return Math.ceil(cjkCount / 1.5 + nonCjkCount / 3.8);
}

/**
 * Estimate token footprint of a single chat message, accounting for CJK density,
 * reasoning_content, tool_calls JSON, and image data URLs.
 */
export function estimateMessageTokens(message: CompactableMessage): number {
  let tokens = 4; // per-message framing overhead
  if (typeof message.content === 'string') {
    tokens += estimateStringTokens(message.content);
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part.type === 'text' && typeof part.text === 'string') {
        tokens += estimateStringTokens(part.text);
      } else if (part.type === 'image_url' && part.image_url?.url) {
        // Vision tokens + payload pressure for inline data URLs
        tokens += part.image_url.url.startsWith('data:') ? 1200 : 600;
      }
    }
  }
  if (typeof message.reasoning_content === 'string' && message.reasoning_content) {
    tokens += estimateStringTokens(message.reasoning_content);
  }
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    for (const tc of message.tool_calls) {
      tokens += 12;
      tokens += estimateStringTokens(tc.function?.name || '');
      tokens += estimateStringTokens(tc.function?.arguments || '');
    }
  }
  return tokens;
}

/**
 * Estimate total token count across an entire OpenAI-compatible message loop.
 */
export function estimateLoopTokens(messages: readonly CompactableMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += estimateMessageTokens(m);
  }
  return total;
}

function pruneExcessToolImages<T extends CompactableMessage>(
  messages: readonly T[],
  maxRetainedImages: number
): { messages: T[]; prunedImages: number } {
  const result = messages.slice();
  let keptImages = 0;
  let prunedImages = 0;

  // Walk newest-to-oldest, never mutating message 0 (immutable system prompt)
  for (let i = result.length - 1; i >= 1; i -= 1) {
    const msg = result[i];
    if (msg.role !== 'tool') continue;

    if (Array.isArray(msg.content)) {
      let modified = false;
      const nextParts = msg.content.slice();
      for (let p = nextParts.length - 1; p >= 0; p -= 1) {
        const part = nextParts[p];
        if (part.type === 'image_url' && part.image_url?.url?.startsWith('data:')) {
          if (keptImages < maxRetainedImages) {
            keptImages += 1;
          } else {
            nextParts[p] = {
              type: 'text',
              text: '[Older base64 image omitted to stay within context budget]',
            };
            prunedImages += 1;
            modified = true;
          }
        }
      }
      if (modified) {
        result[i] = { ...msg, content: nextParts };
      }
    } else if (typeof msg.content === 'string' && msg.content.includes('data:image/')) {
      const matches = Array.from(msg.content.matchAll(INLINE_DATA_URL_RE));
      if (matches.length > 0) {
        // Decide which occurrences inside this string stay (keep rightmost/newest first)
        const keepFlags = new Array<boolean>(matches.length).fill(false);
        for (let mIdx = matches.length - 1; mIdx >= 0; mIdx -= 1) {
          if (keptImages < maxRetainedImages) {
            keptImages += 1;
            keepFlags[mIdx] = true;
          } else {
            prunedImages += 1;
          }
        }
        let occurrence = 0;
        const replaced = msg.content.replace(INLINE_DATA_URL_RE, (full) => {
          const keep = keepFlags[occurrence];
          occurrence += 1;
          return keep ? full : '[older-base64-image-omitted]';
        });
        if (replaced !== msg.content) {
          result[i] = { ...msg, content: replaced };
        }
      }
    }
  }

  return { messages: result, prunedImages };
}

function extractTextFromMessage(msg: CompactableMessage): string {
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => (part.type === 'text' ? part.text || '' : part.type === 'image_url' ? '[image]' : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function summarizeToolArgsBrief(rawArgs: string): string {
  try {
    const parsed = rawArgs && rawArgs.trim() ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
    const target =
      parsed.path ||
      parsed.command ||
      parsed.url ||
      parsed.query ||
      parsed.pattern ||
      parsed.action ||
      parsed.summary ||
      parsed.target;
    if (typeof target === 'string' && target.trim()) {
      return target.trim().replace(/\s+/g, ' ').slice(0, 96);
    }
  } catch {
    // ignore malformed json
  }
  return '';
}

function buildMiddleFoldSummary(middle: readonly CompactableMessage[]): string {
  const toolLines: string[] = [];
  const spillPaths = new Set<string>();
  const writtenFiles = new Set<string>();
  const errorSnippets: string[] = [];

  for (const msg of middle) {
    const text = extractTextFromMessage(msg);
    if (text) {
      for (const match of text.matchAll(SPILL_PATH_HINT_RE)) {
        const p = (match[1] || '').trim();
        if (p) spillPaths.add(p);
      }
    }

    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        const fnName = tc.function?.name || 'tool';
        const brief = summarizeToolArgsBrief(tc.function?.arguments || '');
        if (fnName === 'write_file' && brief) {
          writtenFiles.add(brief);
        }
        if (toolLines.length < 28) {
          toolLines.push(brief ? `- ${fnName}: ${brief}` : `- ${fnName}`);
        }
      }
    } else if (msg.role === 'tool' && text) {
      if (/"ok"\s*:\s*false|error|failed|timed out/i.test(text) && errorSnippets.length < 6) {
        errorSnippets.push(`- ${text.replace(/\s+/g, ' ').slice(0, 180)}`);
      }
    }
  }

  const sections: string[] = [
    `【上下文自动压缩摘要】已折叠中间 ${middle.length} 条历史消息以保持在上下文预算内。`,
  ];
  if (toolLines.length > 0) {
    const extra = toolLines.length >= 28 ? '\n- ... (earlier tool calls omitted)' : '';
    sections.push(`已执行工具轨迹:\n${toolLines.join('\n')}${extra}`);
  }
  if (writtenFiles.size > 0) {
    sections.push(
      `已写入文件:\n${Array.from(writtenFiles)
        .slice(0, 16)
        .map((p) => `- ${p}`)
        .join('\n')}`
    );
  }
  if (spillPaths.size > 0) {
    sections.push(
      `已落盘完整输出路径（可随时用 read_file 按行号读取）:\n${Array.from(spillPaths)
        .map((p) => `- ${p}`)
        .join('\n')}`
    );
  }
  if (errorSnippets.length > 0) {
    sections.push(`关键异常/失败回显摘要:\n${errorSnippets.join('\n')}`);
  }

  const combined = sections.join('\n\n');
  return combined.length > 3600 ? `${combined.slice(0, 3600)}\n... [summary truncated]` : combined;
}

function forceShrinkOversizedToolMessages<T extends CompactableMessage>(
  messages: readonly T[],
  preserveFromIndex: number
): T[] {
  return messages.map((msg, idx) => {
    if (idx < preserveFromIndex || msg.role !== 'tool' || typeof msg.content !== 'string') {
      return msg;
    }
    if (msg.content.length <= 2800) return msg;
    const spillMatches = Array.from(msg.content.matchAll(SPILL_PATH_HINT_RE))
      .map((m) => m[1])
      .filter(Boolean);
    const spillNote =
      spillMatches.length > 0
        ? ` Full output saved to: ${spillMatches.join(', ')}`
        : '';
    const shrunk = [
      msg.content.slice(0, 1400),
      `\n... [Compacted after context overflow: omitted ${msg.content.length - 2200} chars.${spillNote}] ...\n`,
      msg.content.slice(-800),
    ].join('\n');
    return { ...msg, content: shrunk };
  });
}

/**
 * Compact tool-loop messages when estimated tokens exceed `triggerRatio * maxContextTokens`
 * (default 80% of 96_000 tokens) or when `force` is set (e.g. after HTTP 400 context overflow).
 *
 * Guarantees:
 * - Message 0 (static system prompt) is NEVER mutated (KV prefix cache safe).
 * - Initial user prompt is preserved intact.
 * - Recent tail (>= 6 messages / ~24k tokens) is preserved on clean turn boundaries
 *   (never splitting an assistant `tool_calls` message from its `tool` replies).
 * - Middle tool rounds are folded into a structured summary retaining all spilled file paths.
 * - Retained base64/dataURL images in tool messages are capped to the 3 most recent.
 */
export function compactToolLoopMessages<T extends CompactableMessage>(
  messages: readonly T[],
  opts: CompactToolLoopOptions = {}
): CompactToolLoopResult<T> {
  const maxContextTokens = Math.max(8_000, opts.maxContextTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS);
  const triggerRatio = opts.triggerRatio ?? DEFAULT_COMPACT_TRIGGER_RATIO;
  const minTailMessages = Math.max(2, opts.minTailMessages ?? DEFAULT_MIN_TAIL_MESSAGES);
  const targetTailTokens = Math.max(4_000, opts.targetTailTokens ?? DEFAULT_TARGET_TAIL_TOKENS);
  const maxRetainedImages = Math.max(0, opts.maxRetainedImages ?? DEFAULT_MAX_RETAINED_IMAGES);

  const tokensBefore = estimateLoopTokens(messages);

  // Step 1: Always cap retained base64/dataURL images in tool messages to maxRetainedImages
  const { messages: working, prunedImages } = pruneExcessToolImages(messages, maxRetainedImages);
  const tokensAfterImagePrune = estimateLoopTokens(working);
  const triggerThreshold = Math.floor(maxContextTokens * triggerRatio);

  if (!opts.force && tokensAfterImagePrune <= triggerThreshold) {
    return {
      messages: working,
      compacted: prunedImages > 0,
      prunedImages,
      foldedMessageCount: 0,
      tokensBefore,
      tokensAfter: tokensAfterImagePrune,
    };
  }

  // Locate immutable head boundary: message 0 (system) + initial user prompt
  let headEndIdx = 0;
  for (let i = 1; i < working.length; i += 1) {
    if (working[i].role === 'user') {
      headEndIdx = i;
      break;
    }
  }
  const head = working.slice(0, headEndIdx + 1);

  // Select recent tail keeping at least `minTailMessages` and up to `targetTailTokens`
  let tailStartIdx = Math.max(headEndIdx + 1, working.length - minTailMessages);
  let tailTokens = 0;
  for (let i = working.length - 1; i >= headEndIdx + 1; i -= 1) {
    const msgTok = estimateMessageTokens(working[i]);
    const countFromEnd = working.length - i;
    if (countFromEnd <= minTailMessages) {
      tailTokens += msgTok;
      tailStartIdx = i;
    } else if (tailTokens + msgTok <= targetTailTokens) {
      tailTokens += msgTok;
      tailStartIdx = i;
    } else {
      break;
    }
  }

  // Never split an assistant tool_calls turn from its tool results:
  // if tailStartIdx lands on a 'tool' message, walk backward to its issuing assistant message.
  while (tailStartIdx > headEndIdx + 1 && working[tailStartIdx]?.role === 'tool') {
    tailStartIdx -= 1;
  }
  // If walking backward stopped at headEndIdx + 1 and that message is still an orphaned 'tool',
  // walk forward to the next non-tool turn boundary.
  while (tailStartIdx < working.length && working[tailStartIdx]?.role === 'tool') {
    tailStartIdx += 1;
  }

  const middle = working.slice(headEndIdx + 1, tailStartIdx);
  let tail = working.slice(tailStartIdx);

  if (middle.length === 0) {
    // Nothing in the middle to fold; if forced (HTTP 400 overflow), shrink oversized tool payloads in tail.
    if (opts.force) {
      const shrunkAll = forceShrinkOversizedToolMessages(working, headEndIdx + 1);
      const tokensAfter = estimateLoopTokens(shrunkAll);
      return {
        messages: shrunkAll,
        compacted: prunedImages > 0 || tokensAfter < tokensAfterImagePrune,
        prunedImages,
        foldedMessageCount: 0,
        tokensBefore,
        tokensAfter,
      };
    }
    return {
      messages: working,
      compacted: prunedImages > 0,
      prunedImages,
      foldedMessageCount: 0,
      tokensBefore,
      tokensAfter: tokensAfterImagePrune,
    };
  }

  const summaryText = buildMiddleFoldSummary(middle);
  const bridgeMessages: CompactableMessage[] = [];

  // Maintain strict role alternation after head (which ends with 'user') so reasoning
  // endpoints (DeepSeek-reasoner, GLM, Kimi, Qwen) never see consecutive identical roles.
  const firstTailRole = tail[0]?.role;
  if (firstTailRole === 'assistant') {
    bridgeMessages.push(
      { role: 'assistant', content: summaryText },
      { role: 'user', content: '请基于上述已压缩的历史执行摘要继续完成任务，避免重复已完成步骤。' }
    );
  } else {
    bridgeMessages.push({ role: 'assistant', content: summaryText });
  }

  if (opts.force) {
    tail = forceShrinkOversizedToolMessages(tail, 0);
  }

  const nextMessages = [...head, ...(bridgeMessages as T[]), ...tail];
  const tokensAfter = estimateLoopTokens(nextMessages);

  return {
    messages: nextMessages,
    compacted: true,
    prunedImages,
    foldedMessageCount: middle.length,
    tokensBefore,
    tokensAfter,
  };
}

/**
 * Emit a concise one-shot soft-landing guidance message at remaining round checkpoints
 * `[12, 6, 3]` so the agent converges and checkpoints cleanly instead of opening huge tangents.
 */
export function buildSoftLandingReminder(remainingRounds: number): string | null {
  if (remainingRounds === 12) {
    return '【软着陆预算提醒 · 剩余 12 轮】请开始收敛工作流：优先推进当前主线实现与关键落盘，避免开启新的大型支线调研或无关重构。';
  }
  if (remainingRounds === 6) {
    return '【软着陆预算提醒 · 剩余 6 轮】进入收尾检查点：请尽快完成剩余文件落盘与核心校验（构建/测试/核验），不要启动新的长耗时探索。';
  }
  if (remainingRounds === 3) {
    return '【软着陆预算提醒 · 剩余 3 轮】仅剩最后 3 轮工具调用额度：请完成最终结果确认与收口，准备输出完整、结构化、带实测证据的最终交付报告。';
  }
  return null;
}
