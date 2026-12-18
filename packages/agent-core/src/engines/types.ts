import type {
  ChatImageAttachment,
  ChatMessage,
  EngineMode,
  FleetTimelineBlock,
  FleetToolTrace,
  SynapseSettings,
} from '@synapse/shared-protocol';

export interface EngineRunRequest {
  prompt: string;
  contextBlock: string;
  /**
   * Per-turn volatile context (live peer status, pending mailbox notices, dynamic round reminders).
   * Injected AFTER static system prompt & conversation history so message 0 remains byte-immutable
   * for KV prefix cache hits across turns.
   */
  volatileContextBlock?: string;
  history: ChatMessage[];
  cwd: string;
  settings: SynapseSettings;
  images?: ChatImageAttachment[];
  sessionId?: string | null;
  sessionSource?: EngineMode | 'history' | null;
  isRetry?: boolean;
  extraEnv?: Record<string, string>;
  allowTools?: boolean;
}

export interface EngineTokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
}

export interface EngineWrittenFileReceipt {
  path: string;
  bytes: number;
  exists: boolean;
}

export interface EngineRuntimeReceipt {
  toolCalls: number;
  writtenFiles: EngineWrittenFileReceipt[];
  failedCmds: number;
  timedOutCmds: number;
  backgroundJobsStarted: number;
  extras?: string[];
}

export interface EngineRunResult {
  reply: string;
  thinking: string;
  sessionId?: string;
  sessionSource?: EngineMode;
  durationSec: number;
  engineTag: string;
  runtimeReceipt?: EngineRuntimeReceipt;
  timeline?: FleetTimelineBlock[];
  usage?: EngineTokenUsage;
}

export interface EngineCallbacks {
  onStatus?: (statusText: string) => void;
  onThinking?: (thinkingAcc: string) => void;
  onThinkingDelta?: (thinkingAcc: string) => void;
  onTextDelta?: (replyAcc: string) => void;
  onToolEvent?: (trace: FleetToolTrace) => void;
  onSessionId?: (sessionId: string, source: EngineMode) => void;
  onTerminalData?: (chunk: string, stream?: 'stdout' | 'stderr') => void;
  onTimelineEvent?: (block: FleetTimelineBlock) => void;
}

export interface EngineExecution {
  promise: Promise<EngineRunResult>;
  abort: () => void;
  sendInput?: (text: string) => boolean;
}

export type EngineRunHandle = EngineExecution;

export class EngineAbortedError extends Error {
  constructor(public readonly partialReply: string, public readonly partialThinking: string) {
    super('Engine execution aborted');
    this.name = 'EngineAbortedError';
  }
}

export class EmptyModelResponseError extends Error {
  constructor(message = 'Model returned an empty response') {
    super(message);
    this.name = 'EmptyModelResponseError';
  }
}

export function buildContextualPrompt(
  prompt: string,
  contextBlock: string,
  history: ChatMessage[],
  includeHistory: boolean,
  images: ChatImageAttachment[] = []
): string {
  const sections: string[] = [];
  if (includeHistory && history.length > 0) {
    const compact = history
      .slice(-6)
      .filter((m) => m.text && !m.isError)
      .map((m) => `- **${m.role === 'user' ? 'User' : 'Assistant'}**: ${m.text.slice(0, 500)}`)
      .join('\n');
    if (compact) sections.push(`## Recent Conversation\n\n${compact}`);
  }
  if (contextBlock) {
    sections.push(contextBlock);
  }
  if (images && images.length > 0) {
    const imgLines = images.map(
      (img, idx) => `- [Image ${idx + 1}] ${img.name} (${img.mimeType}) -> \`${img.absPath}\``
    );
    sections.push(
      `## Attached Screenshots / Images\n\nInspect these local image files directly when needed:\n${imgLines.join('\n')}`
    );
  }
  if (sections.length === 0) {
    return `${prompt}\n\n（请使用简洁清晰的 Markdown 回复，避免使用 Emoji。）`;
  }
  return `${sections.join('\n\n---\n\n')}\n\n---\n\n请基于以上 Obsidian 笔记及上下文完成以下请求（回复请使用简洁清晰的 Markdown，避免使用 Emoji）：\n\n${prompt}`;
}

/**
 * Normalize VeloSwarm unified MCP env vars so every CLI adapter (`claude`,
 * `codex`, `agy`, and generic discovered CLIs) receives the exact same scoped
 * MCP bus coordinates (`VELOSWARM_MCP_URL`, `VELOSWARM_MCP_TOKEN`,
 * `VELOSWARM_WORKER_ID`, `VELOSWARM_RUN_ID`, `VELOSWARM_WORKSPACE_ID`).
 */
export function normalizeVeloMcpEnv(extraEnv?: Record<string, string>): Record<string, string> {
  if (!extraEnv) return {};
  const out: Record<string, string> = { ...extraEnv };
  if (!out.VELOSWARM_MCP_URL && out.VELOSWARM_DAEMON_URL) {
    const qs = new URLSearchParams();
    if (out.VELOSWARM_WORKSPACE_ID) qs.set('workspaceId', out.VELOSWARM_WORKSPACE_ID);
    if (out.VELOSWARM_RUN_ID) qs.set('runId', out.VELOSWARM_RUN_ID);
    if (out.VELOSWARM_WORKER_ID) qs.set('workerId', out.VELOSWARM_WORKER_ID);
    const suffix = qs.toString();
    out.VELOSWARM_MCP_URL = `${out.VELOSWARM_DAEMON_URL.replace(/\/+$/, '')}/v1/mcp/sse${suffix ? `?${suffix}` : ''}`;
  }
  if (!out.VELOSWARM_MCP_TOKEN && out.VELOSWARM_DAEMON_TOKEN) {
    out.VELOSWARM_MCP_TOKEN = out.VELOSWARM_DAEMON_TOKEN;
  }
  return out;
}
