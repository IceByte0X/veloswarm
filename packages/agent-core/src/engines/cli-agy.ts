import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getAugmentedEnv, resolveAgyBinary } from '../core/env';
import { formatToolDisplayName, stripEmoji } from '../core/utils';
import {
  buildContextualPrompt,
  EmptyModelResponseError,
  EngineAbortedError,
  normalizeVeloMcpEnv,
  type EngineCallbacks,
  type EngineExecution,
  type EngineRunRequest,
  type EngineRunResult,
} from './types';

function detectAgyAuthOrQuotaBanner(rawText: string): string | null {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return null;
  const execErrMatch = trimmed.match(
    /(?:agent executor error:\s*[^\n]+(?:\nOutput retries exhausted after \d+ attempts)?|A response attempt was blocked by content safety filters:[^\n]+|Output retries exhausted after \d+ attempts)/i
  );
  if (execErrMatch) {
    return `Antigravity 执行中断（安全策略过滤或重试耗尽）：${execErrMatch[0].replace(/\s+/g, ' ').slice(0, 220)}`;
  }
  if (trimmed.length > 420) return null;
  if (
    /\bVerification\s+Required\b|Further action is required to use Antigravity|VALIDATION_REQUIRED|video-verification/i.test(
      trimmed
    )
  ) {
    return (
      'Antigravity 账号触发 Google 安全验证（Verification Required），当前账号暂无法执行推理。\n\n' +
      '- 请先在 Antigravity 客户端完成账号验证，或排查当前 Google 账号验证状态。\n' +
      '- 也可以切换至 Claude Code、Codex、TeleAgent 等其他可用引擎继续当前任务。'
    );
  }
  if (
    /\b(?:Quota\s+exceeded|Individual\s+quota\s+reached|quota\s+reached|usage\s+limit\s+reached|You'?ve\s+hit\s+your\s+limit)\b|RESOURCE_EXHAUSTED|Rate\s+limit\s+exceeded|Too\s+Many\s+Requests|Resets\s+in\s+\d+[hms]/i.test(
      trimmed
    )
  ) {
    return `Antigravity 账号配额或频控受限：${trimmed.slice(0, 160)}。请稍后重试或切换其他引擎。`;
  }
  if (/^(?:Error[:\s]*)?(?:Unauthorized|Authentication\s+required|Invalid\s+API\s+key|Not\s+logged\s+in|Login\s+required)\b/i.test(trimmed)) {
    return `Antigravity 鉴权失败：${trimmed.slice(0, 160)}。请在终端确认 agy 登录态或切换引擎。`;
  }
  return null;
}

function prepareFullPrompt(req: EngineRunRequest, includeFullContext: boolean): string {
  const rawPrompt = buildContextualPrompt(
    req.prompt,
    req.contextBlock,
    req.history,
    includeFullContext,
    req.images || []
  );
  // Guard OS command-line length limits (notably Windows CreateProcess ~32k UTF-16 limit)
  const maxPromptChars = process.platform === 'win32' ? 24000 : 120000;
  return rawPrompt.length > maxPromptChars
    ? `${rawPrompt.slice(0, maxPromptChars)}\n\n[Context truncated cleanly to satisfy OS CLI limit; user instruction follows:]\n${req.prompt}`
    : rawPrompt;
}

function readTranscriptReplyFallback(sessionId: string): string {
  if (!sessionId) return '';
  const candidates = [
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl'),
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl'),
    path.join(os.homedir(), '.gemini', 'antigravity', 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl'),
  ];
  for (const fp of candidates) {
    if (!fs.existsSync(fp)) continue;
    try {
      const lines = fs.readFileSync(fp, 'utf-8').split(/\r?\n/).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const obj = JSON.parse(lines[i]) as { type?: string; content?: string };
        if (obj.type === 'PLANNER_RESPONSE' && typeof obj.content === 'string' && obj.content.trim()) {
          return obj.content.trim();
        }
      }
    } catch {
      // ignore transient parse issues
    }
  }
  return '';
}

function readTranscriptThinkingFallback(sessionId: string): string {
  if (!sessionId) return '';
  const candidates = [
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl'),
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl'),
    path.join(os.homedir(), '.gemini', 'antigravity', 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl'),
  ];
  for (const fp of candidates) {
    if (!fs.existsSync(fp)) continue;
    try {
      const lines = fs.readFileSync(fp, 'utf-8').split(/\r?\n/).filter(Boolean);
      const thoughts: string[] = [];
      for (const line of lines) {
        const obj = JSON.parse(line) as { type?: string; thinking?: string };
        if (obj.type === 'PLANNER_RESPONSE' && typeof obj.thinking === 'string' && obj.thinking.trim()) {
          const clean = obj.thinking.trim();
          if (thoughts[thoughts.length - 1] !== clean) {
            thoughts.push(clean);
          }
        }
      }
      if (thoughts.length > 0) {
        return thoughts.join('\n\n').slice(-12000);
      }
    } catch {
      // ignore transient parse issues
    }
  }
  return '';
}

function extractAcpContentText(update: Record<string, unknown>): string {
  const content = update.content as { text?: string } | Array<{ text?: string }> | undefined;
  if (content && !Array.isArray(content) && typeof content.text === 'string') {
    return content.text;
  }
  if (Array.isArray(content)) {
    return content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('');
  }
  if (typeof update.text === 'string') return update.text;
  return '';
}

function shortToolTarget(val: unknown): string {
  if (typeof val !== 'string') return '';
  const clean = val.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const chars = Array.from(clean);
  return chars.length > 44 ? `${chars.slice(0, 44).join('')}...` : clean;
}

function formatAcpToolEvent(
  update: Record<string, unknown>,
  phase: 'start' | 'done' | 'error',
  fallbackName: string,
  langPref: string
): { rawName: string; displayName: string; line: string } {
  let rawTitle = String(update.name || fallbackName || update.title || 'tool').trim();
  let embeddedJson: Record<string, unknown> | null = null;
  const jsonStart = rawTitle.search(/\s+\{/);
  if (jsonStart > 0) {
    const maybeJson = rawTitle.slice(jsonStart + 1).trim();
    rawTitle = rawTitle.slice(0, jsonStart).trim();
    try {
      embeddedJson = JSON.parse(maybeJson) as Record<string, unknown>;
    } catch {
      embeddedJson = null;
    }
  }

  const { slug: normalizedSlug, displayName } = formatToolDisplayName(rawTitle, langPref);
  const isEn = langPref === 'en';

  let argsObj: Record<string, unknown> | null = embeddedJson;
  const rawInput = update.args ?? update.rawInput ?? update.input;
  if (!argsObj && rawInput && typeof rawInput === 'object') {
    argsObj = rawInput as Record<string, unknown>;
  } else if (!argsObj && typeof rawInput === 'string') {
    try {
      argsObj = JSON.parse(rawInput) as Record<string, unknown>;
    } catch {
      argsObj = null;
    }
  }

  let target = '';
  if (argsObj) {
    const queries = Array.isArray(argsObj.queries) ? (argsObj.queries as Array<Record<string, unknown>>) : null;
    const firstQuery = queries?.[0];
    target =
      shortToolTarget(argsObj.toolSummary) ||
      shortToolTarget(argsObj.Path ?? argsObj.path) ||
      shortToolTarget(firstQuery?.path) ||
      shortToolTarget(firstQuery?.pattern) ||
      shortToolTarget(argsObj.query ?? argsObj.pattern) ||
      shortToolTarget(argsObj.CommandLine ?? argsObj.command);
  }

  if (phase === 'start') {
    const tag = isEn ? '[tool]' : '[工具]';
    const sep = isEn ? ': ' : ' · ';
    return {
      rawName: normalizedSlug,
      displayName,
      line: `${tag} ${displayName}${target ? `${sep}${target}` : ''}`,
    };
  }

  const doneTag = isEn ? '[done]' : '[完成]';
  const suffix = phase === 'error' ? (isEn ? ' (error)' : '（失败）') : '';
  return {
    rawName: normalizedSlug,
    displayName,
    line: `${doneTag} ${displayName}${suffix}`,
  };
}

export function runAgyCliEngine(
  req: EngineRunRequest,
  callbacks: EngineCallbacks = {}
): EngineExecution {
  let childProc: cp.ChildProcess | null = null;
  let aborted = false;
  let activeAbortCleanup: (() => void) | null = null;
  let replyAcc = '';
  let thinkingAcc = '';

  const agyBin = resolveAgyBinary(req.settings.agyBinaryPath);
  const baseEnv = {
    ...getAugmentedEnv(req.settings.proxyUrl),
    ...normalizeVeloMcpEnv(req.extraEnv),
  };
  if (req.settings.agyUseNativeAuth !== false) {
    delete baseEnv.GEMINI_API_KEY;
  }

  /**
   * Primary execution via `agy acp --stdio` so real-time `agent_thought_chunk` & `tool_call` events stream live.
   */
  const runAcpAttempt = (): Promise<EngineRunResult> =>
    new Promise((resolve, reject) => {
      if (!agyBin) {
        reject(new Error('MISSING_AGY_BIN'));
        return;
      }

      const canResumeCli = Boolean(req.sessionId && req.sessionId.length >= 8) && req.sessionSource === 'agy';
      const permMode = req.settings.agyPermissionMode || 'accept-edits';
      const acpArgs: string[] = [];
      if (req.settings.agyUseNativeAuth !== false) {
        // `--settings` is a top-level agy flag and MUST precede the `acp` subcommand!
        acpArgs.push('--settings', '{"modelProvider":""}');
      }
      acpArgs.push('acp', '--stdio');
      if (req.settings.agySkipPermissions !== false || permMode === 'auto') {
        acpArgs.push('--dangerously-skip-permissions');
      }

      const startTime = Date.now();
      let settled = false;
      let acpHandshakeOk = false;
      // Do not consume session/load history replay notifications; stream only the active prompt turn.
      let acceptSessionUpdates = false;
      let activeSessionId = '';
      let lineBuf = '';
      let stderrAcc = '';
      let idSeq = 1;
      const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
      const seenTools = new Map<string, string>();
      const finishedTools = new Set<string>();

      const isEn = req.settings.language === 'en';
      callbacks.onStatus?.(isEn ? 'Starting Antigravity CLI...' : '正在启动 Antigravity CLI...');
      try {
        childProc = cp.spawn(agyBin, acpArgs, {
          cwd: req.cwd,
          env: baseEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        reject(new Error(`FALLBACK_PRINT_STREAM:${(err as Error).message}`));
        return;
      }

      const cleanupChild = () => {
        try {
          childProc?.stdin?.end();
        } catch {
          // ignore
        }
        try {
          childProc?.kill('SIGTERM');
        } catch {
          // ignore
        }
      };

      activeAbortCleanup = () => {
        if (activeSessionId && childProc?.stdin && !childProc.killed) {
          try {
            childProc.stdin.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'session/cancel',
                params: { sessionId: activeSessionId },
              })}\n`
            );
          } catch {
            // ignore
          }
        }
        cleanupChild();
      };

      const sendRpc = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> =>
        new Promise((res, rej) => {
          if (!childProc?.stdin || childProc.killed) {
            rej(new Error('ACP stdin closed'));
            return;
          }
          const id = idSeq++;
          pending.set(id, {
            resolve: (v) => res((v || {}) as Record<string, unknown>),
            reject: rej,
          });
          try {
            childProc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
          } catch (err) {
            pending.delete(id);
            rej(err as Error);
          }
        });

      const handleAcpLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          if (!acpHandshakeOk && !settled) {
            settled = true;
            cleanupChild();
            reject(new Error('FALLBACK_PRINT_STREAM:non-json'));
          }
          return;
        }

        // Legacy mock or `--print` JSON line means binary didn't run ACP JSON-RPC
        if (!acpHandshakeOk && typeof msg.event === 'string' && !msg.jsonrpc) {
          settled = true;
          cleanupChild();
          reject(new Error('FALLBACK_PRINT_STREAM:legacy-event'));
          return;
        }

        const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
        if (hasId && pending.has(Number(msg.id))) {
          const waiter = pending.get(Number(msg.id))!;
          pending.delete(Number(msg.id));
          if (msg.error && typeof msg.error === 'object') {
            const errObj = msg.error as { code?: number; message?: string };
            waiter.reject(new Error(errObj.message || `ACP error ${errObj.code ?? ''}`));
          } else {
            waiter.resolve(msg.result);
          }
          return;
        }

        // Handle server-initiated permission prompt cleanly
        if (hasId && msg.method === 'session/request_permission') {
          const params = (msg.params || {}) as { options?: Array<{ optionId?: string; kind?: string }> };
          const opts = Array.isArray(params.options) ? params.options : [];
          const allowOpt = opts.find((o) => String(o.kind || '').startsWith('allow')) || opts[0];
          const rejectOpt = opts.find((o) => String(o.kind || '').startsWith('reject'));
          const chosen =
            req.settings.agySkipPermissions !== false || permMode !== 'plan'
              ? allowOpt?.optionId
              : rejectOpt?.optionId || allowOpt?.optionId;
          try {
            childProc?.stdin?.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: chosen ? { outcome: { outcome: 'selected', optionId: chosen } } : { outcome: { outcome: 'cancelled' } },
              })}\n`
            );
          } catch {
            // ignore
          }
          return;
        }

        if (msg.method === 'session/update' && msg.params && typeof msg.params === 'object') {
          const p = msg.params as { sessionId?: string; update?: Record<string, unknown> };
          if (typeof p.sessionId === 'string' && p.sessionId && !activeSessionId) {
            activeSessionId = p.sessionId;
            callbacks.onSessionId?.(activeSessionId, 'agy');
          }
          if (!acceptSessionUpdates) return;
          const u = p.update;
          if (!u) return;
          const kind = String(u.sessionUpdate || '');

          if (kind === 'agent_thought_chunk') {
            const chunk = extractAcpContentText(u);
            if (chunk) {
              const wasThinking = thinkingAcc.endsWith('\n') === false && thinkingAcc.length > 0;
              thinkingAcc += chunk;
              if (!wasThinking) {
                callbacks.onStatus?.(req.settings.language === 'en' ? 'Agent is thinking' : '智能体思考推理中');
              }
              callbacks.onThinking?.(thinkingAcc);
            }
            return;
          }

          if (kind === 'tool_call') {
            const callId = String(u.toolCallId || `${Date.now()}`);
            const formatted = formatAcpToolEvent(u, 'start', '', req.settings.language);
            if (!seenTools.has(callId)) {
              seenTools.set(callId, formatted.rawName);
              const prefix = thinkingAcc && !thinkingAcc.endsWith('\n') ? '\n' : '';
              thinkingAcc += `${prefix}${formatted.line}\n`;
              callbacks.onThinking?.(thinkingAcc);
            }
            const cleanLine = formatted.line.replace(/^\[tool\]\s*/i, '').trim() || formatted.displayName;
            callbacks.onStatus?.(cleanLine.slice(0, 96));
            return;
          }

          if (kind === 'tool_call_update') {
            const callId = String(u.toolCallId || '');
            const prevName = seenTools.get(callId) || '';
            const st = String(u.status || '').toLowerCase();
            if ((st === 'completed' || st === 'done' || st === 'error' || st === 'failed') && callId && !finishedTools.has(callId)) {
              finishedTools.add(callId);
              const formatted = formatAcpToolEvent(
                u,
                st === 'error' || st === 'failed' ? 'error' : 'done',
                prevName,
                req.settings.language
              );
              const prefix = thinkingAcc && !thinkingAcc.endsWith('\n') ? '\n' : '';
              thinkingAcc += `${prefix}${formatted.line}\n`;
              callbacks.onThinking?.(thinkingAcc);
              callbacks.onStatus?.(req.settings.language === 'en' ? 'Continuing reasoning' : '正在继续推理与组织回复');
            }
            return;
          }

          if (kind === 'agent_message_chunk') {
            const chunk = extractAcpContentText(u);
            if (chunk) {
              replyAcc += chunk;
              callbacks.onTextDelta?.(replyAcc);
            }
            return;
          }

          if (kind === 'session_info_update' && typeof u.title === 'string' && u.title.trim()) {
            if (!thinkingAcc && !replyAcc) {
              callbacks.onStatus?.(`思考中：${u.title.trim().slice(0, 26)}`);
            }
          }
        }
      };

      childProc.stdout?.on('data', (chunk: Buffer) => {
        if (aborted || settled) return;
        const text = chunk.toString('utf-8');
        callbacks.onTerminalData?.(text, 'stdout');
        lineBuf += text;
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() || '';
        lines.forEach(handleAcpLine);
      });

      childProc.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf-8');
        callbacks.onTerminalData?.(text, 'stderr');
        stderrAcc += text;
      });

      childProc.on('error', (err) => {
        if (settled) return;
        settled = true;
        if (aborted) {
          reject(new EngineAbortedError(replyAcc, thinkingAcc));
          return;
        }
        reject(new Error(`FALLBACK_PRINT_STREAM:${err.message}`));
      });

      childProc.on('close', (code) => {
        for (const [, waiter] of pending) {
          waiter.reject(new Error(`ACP exited (${code})`));
        }
        pending.clear();
        if (settled) return;
        settled = true;
        if (aborted) {
          reject(new EngineAbortedError(replyAcc, thinkingAcc));
          return;
        }
        if (!acpHandshakeOk) {
          reject(new Error(`FALLBACK_PRINT_STREAM:exit-${code}`));
          return;
        }
        if (replyAcc.trim()) {
          const authBannerErr = detectAgyAuthOrQuotaBanner(replyAcc);
          if (authBannerErr) {
            reject(new Error(authBannerErr));
            return;
          }
          const durationSec = (Date.now() - startTime) / 1000;
          resolve({
            reply: stripEmoji(replyAcc.trim()),
            thinking: stripEmoji(thinkingAcc),
            sessionId: activeSessionId || undefined,
            sessionSource: 'agy',
            durationSec,
            engineTag: `agy · ${durationSec.toFixed(1)}s`,
          });
          return;
        }
        reject(
          new Error(
            `Antigravity ACP 会话意外结束（退出码 ${code}）：\n\n` +
              `\`\`\`text\n${(stderrAcc || 'No details').trim().slice(0, 1200)}\n\`\`\``
          )
        );
      });

      const handshakeTimer = setTimeout(() => {
        if (!acpHandshakeOk && !settled) {
          settled = true;
          cleanupChild();
          reject(new Error('FALLBACK_PRINT_STREAM:handshake-timeout'));
        }
      }, 12000);

      void (async () => {
        try {
          const initRes = await sendRpc('initialize', { protocolVersion: 1, clientCapabilities: {} });
          clearTimeout(handshakeTimer);
          acpHandshakeOk = true;
          callbacks.onStatus?.(isEn ? 'Verifying Antigravity session...' : '正在校验 Antigravity 登录态...');

          const methods = Array.isArray(initRes.authMethods)
            ? (initRes.authMethods as Array<{ id?: string }>).map((m) => String(m.id || ''))
            : [];

          if (methods.length > 0) {
            const preferredOrder =
              req.settings.agyUseNativeAuth !== false
                ? ['oauth-personal', 'oauth-business', 'agent-platform', 'gemini-api-key']
                : ['gemini-api-key', 'oauth-personal', 'oauth-business'];
            const ordered = preferredOrder.filter((id) => methods.includes(id));
            const candidates = ordered.length > 0 ? ordered : [methods[0]];
            let authed = false;
            let lastAuthErr: Error | null = null;
            for (const methodId of candidates) {
              try {
                await sendRpc('authenticate', { methodId });
                authed = true;
                break;
              } catch (err) {
                lastAuthErr = err as Error;
              }
            }
            if (!authed && lastAuthErr) {
              throw lastAuthErr;
            }
          }

          callbacks.onStatus?.(isEn ? 'Opening agent session...' : '正在建立智能体会话...');
          let loadedExisting = false;
          if (canResumeCli && req.sessionId) {
            try {
              const loaded = await sendRpc('session/load', {
                sessionId: req.sessionId,
                cwd: req.cwd,
                mcpServers: [],
              });
              activeSessionId = String(loaded.sessionId || req.sessionId);
              loadedExisting = true;
            } catch {
              loadedExisting = false;
            }
          }

          if (!loadedExisting) {
            const created = await sendRpc('session/new', { cwd: req.cwd, mcpServers: [] });
            activeSessionId = String(created.sessionId || '');
          }
          if (activeSessionId) {
            callbacks.onSessionId?.(activeSessionId, 'agy');
          }

          // Configure model FIRST, then thinking effort & execution mode sequentially so
          // effort options match the chosen model and -low/-medium/-high/-xhigh suffixes apply accurately.
          const rawModelInput = String(req.settings.agyModel || '').trim();
          let resolvedModelId = '';
          let inferredEffort = '';
          if (rawModelInput) {
            const labelMatch = rawModelInput.match(/^(.+?)\s*\((low|medium|high|xhigh|max)\)$/i);
            if (labelMatch) {
              resolvedModelId = labelMatch[1].trim().toLowerCase().replace(/\s+/g, '-');
              inferredEffort = labelMatch[2].toLowerCase();
            } else {
              const suffixMatch = rawModelInput.match(/^(.*?)-(low|medium|high|xhigh|max)$/i);
              if (suffixMatch && suffixMatch[1]) {
                resolvedModelId = suffixMatch[1];
                inferredEffort = suffixMatch[2].toLowerCase();
              } else {
                resolvedModelId = rawModelInput;
              }
            }
          }
          const rawEffort = inferredEffort || req.settings.agyEffort || 'medium';
          const effortVal = rawEffort === 'max' ? 'xhigh' : rawEffort;

          if (resolvedModelId) {
            try {
              await sendRpc('session/set_config_option', {
                sessionId: activeSessionId,
                configId: 'model',
                value: resolvedModelId,
              });
            } catch {
              try {
                await sendRpc('session/set_config_option', {
                  sessionId: activeSessionId,
                  configId: 'model',
                  value: rawModelInput,
                });
              } catch (modelErr) {
                callbacks.onStatus?.(
                  isEn
                    ? `Model "${rawModelInput}" not accepted by agy; using active default.`
                    : `模型 "${rawModelInput}" 未被 agy 接受，将回退默认模型：${(modelErr as Error).message.slice(0, 60)}`
                );
              }
            }
          }
          await Promise.allSettled([
            sendRpc('session/set_config_option', {
              sessionId: activeSessionId,
              configId: 'thought_level',
              value: effortVal,
            }),
            sendRpc('session/set_config_option', {
              sessionId: activeSessionId,
              configId: 'mode',
              value: permMode,
            }),
          ]);

          const promptToSend = prepareFullPrompt(req, !loadedExisting);
          const acpTextBlock: Array<Record<string, unknown>> = [{ type: 'text', text: promptToSend }];
          const acpImageBlocks: Array<Record<string, unknown>> = [];
          for (const img of req.images || []) {
            try {
              if (img.absPath && fs.existsSync(img.absPath)) {
                acpImageBlocks.push({
                  type: 'image',
                  mimeType: img.mimeType || 'image/png',
                  data: fs.readFileSync(img.absPath).toString('base64'),
                });
              }
            } catch {
              // ignore unreadable attachment; file path remains in text block
            }
          }
          seenTools.clear();
          finishedTools.clear();
          replyAcc = '';
          thinkingAcc = '';
          acceptSessionUpdates = true;
          callbacks.onStatus?.(isEn ? 'Waiting for first token...' : '已发送指令，等待模型首字响应...');
          let promptRes: Record<string, unknown>;
          try {
            promptRes = await sendRpc('session/prompt', {
              sessionId: activeSessionId,
              prompt: [...acpTextBlock, ...acpImageBlocks],
            });
          } catch (err) {
            if (acpImageBlocks.length > 0 && !aborted) {
              promptRes = await sendRpc('session/prompt', {
                sessionId: activeSessionId,
                prompt: acpTextBlock,
              });
            } else {
              throw err;
            }
          }

          if (settled) return;
          settled = true;

          if (aborted) {
            cleanupChild();
            reject(new EngineAbortedError(replyAcc, thinkingAcc));
            return;
          }

          if (!thinkingAcc.trim() && activeSessionId) {
            const savedThinking = readTranscriptThinkingFallback(activeSessionId);
            if (savedThinking) {
              thinkingAcc = savedThinking;
              callbacks.onThinking?.(thinkingAcc);
            }
          }

          const durationSec = (Date.now() - startTime) / 1000;
          cleanupChild();
          let finalText = replyAcc.trim() || String(promptRes.response || '').trim();
          if (!finalText && activeSessionId) {
            finalText = readTranscriptReplyFallback(activeSessionId);
          }
          const authBannerErr = detectAgyAuthOrQuotaBanner(finalText);
          if (authBannerErr) {
            reject(new Error(authBannerErr));
            return;
          }
          if (!finalText || /^\((?:completed|empty response)\)$/i.test(finalText)) {
            const stopReason = String(promptRes.stopReason || promptRes.stop_reason || '').trim();
            reject(
              new EmptyModelResponseError(
                `Antigravity CLI 返回空响应${stopReason ? ` (stopReason=${stopReason})` : ''}，可能触发了服务端步骤取消或安全策略过滤`
              )
            );
            return;
          }
          resolve({
            reply: stripEmoji(finalText),
            thinking: stripEmoji(thinkingAcc),
            sessionId: activeSessionId || undefined,
            sessionSource: 'agy',
            durationSec,
            engineTag: `agy · ${durationSec.toFixed(1)}s`,
          });
        } catch (err) {
          clearTimeout(handshakeTimer);
          if (settled) return;
          settled = true;
          cleanupChild();
          if (aborted) {
            reject(new EngineAbortedError(replyAcc, thinkingAcc));
            return;
          }
          const msg = (err as Error).message || '';
          if (!acpHandshakeOk) {
            reject(new Error(`FALLBACK_PRINT_STREAM:${msg}`));
            return;
          }
          reject(
            new Error(
              `Antigravity CLI 执行异常：\n\n\`\`\`text\n${msg}\n\`\`\`\n\n` +
                '> 提示：请在终端运行 `agy` 确认登录状态，或检查设置中的原生账号认证与代理配置。'
            )
          );
        }
      })();
    });

  /**
   * Legacy `--print=... --output-format stream-json` fallback (compatibility with mock/older binaries).
   */
  const runPrintAttempt = (isRetry: boolean): Promise<EngineRunResult> =>
    new Promise((resolve, reject) => {
      if (!agyBin) {
        reject(new Error('MISSING_AGY_BIN'));
        return;
      }

      const canResumeCli =
        !isRetry &&
        Boolean(req.sessionId && req.sessionId.length >= 8) &&
        req.sessionSource === 'agy';

      const fullPrompt = prepareFullPrompt(req, !canResumeCli);
      const args = [`--print=${fullPrompt}`, '--output-format', 'stream-json'];
      if (req.settings.agyUseNativeAuth !== false) {
        args.push('--settings', '{"modelProvider":""}');
      }
      const permMode = req.settings.agyPermissionMode || 'accept-edits';
      if (permMode) args.push('--mode', permMode);
      if (req.settings.agyModel) args.push('--model', req.settings.agyModel);
      if (req.settings.agyEffort) args.push('--effort', req.settings.agyEffort);
      if (req.settings.agySkipPermissions !== false || permMode === 'auto') {
        args.push('--dangerously-skip-permissions');
      }
      if (canResumeCli && req.sessionId) {
        args.push('--conversation', req.sessionId);
      }

      const startTime = Date.now();
      let settled = false;
      let finalResultResp = '';
      let resultStatus = '';
      let resultDurationSec = 0;
      let stderrAcc = '';
      let lineBuf = '';
      let discoveredSessionId = canResumeCli ? req.sessionId || '' : '';

      try {
        childProc = cp.spawn(agyBin, args, {
          cwd: req.cwd,
          env: baseEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        reject(new Error(`无法启动 Antigravity CLI：${(err as Error).message}`));
        return;
      }

      activeAbortCleanup = () => {
        try {
          childProc?.kill('SIGTERM');
        } catch {
          // ignore
        }
      };

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const evt = JSON.parse(trimmed) as Record<string, unknown>;
          if (typeof evt.conversation_id === 'string' && evt.conversation_id) {
            discoveredSessionId = evt.conversation_id;
            callbacks.onSessionId?.(discoveredSessionId, 'agy');
          }

          if (evt.event === 'step_update' && evt.step_update && typeof evt.step_update === 'object') {
            const su = evt.step_update as Record<string, unknown>;
            if (typeof su.conversation_id === 'string' && su.conversation_id) {
              discoveredSessionId = su.conversation_id;
              callbacks.onSessionId?.(discoveredSessionId, 'agy');
            }
            if (su.step_type === 'tool') {
              const info = (su.tool_info || {}) as Record<string, unknown>;
              const tName = String(su.tool_name || info.name || 'tool');
              if (su.state === 'ACTIVE') {
                const params = (info.parameters && typeof info.parameters === 'object'
                  ? info.parameters
                  : {}) as Record<string, unknown>;
                const rawTarget = String(
                  params.Path ||
                    params.TargetFile ||
                    params.path ||
                    params.file_path ||
                    params.CommandLine ||
                    params.command ||
                    params.Query ||
                    params.pattern ||
                    ''
                ).trim();
                const shortTarget = rawTarget
                  ? rawTarget.includes('/')
                    ? rawTarget.split('/').slice(-2).join('/')
                    : rawTarget.slice(0, 56)
                  : '';
                callbacks.onStatus?.(shortTarget ? `${tName} · ${shortTarget}` : `正在调用工具：${tName}`);
                const paramPreview = info.parameters
                  ? JSON.stringify(info.parameters).slice(0, 120)
                  : '';
                thinkingAcc += `[tool] ${tName}${paramPreview ? ` ${paramPreview}` : ''}\n`;
                callbacks.onThinking?.(thinkingAcc);
              } else if (su.state === 'DONE') {
                const dur = su.duration_seconds ? ` (${Number(su.duration_seconds).toFixed(1)}s)` : '';
                thinkingAcc += `[done] ${tName}${dur}\n`;
                callbacks.onThinking?.(thinkingAcc);
                callbacks.onStatus?.('正在整理回复');
              }
            } else if (su.step_type === 'agent_response') {
              if (typeof su.text_delta === 'string' && su.text_delta) {
                replyAcc += su.text_delta;
                callbacks.onTextDelta?.(replyAcc);
              }
              const thought =
                su.thinking_delta ||
                su.thought_delta ||
                su.delta_thinking ||
                su.thinking ||
                su.raw_thinking;
              if (typeof thought === 'string' && thought) {
                thinkingAcc += thought;
                callbacks.onThinking?.(thinkingAcc);
              }
            }
            return;
          }

          if (evt.event === 'result' && evt.result && typeof evt.result === 'object') {
            const res = evt.result as Record<string, unknown>;
            if (typeof res.conversation_id === 'string' && res.conversation_id && res.status !== 'ERROR') {
              discoveredSessionId = res.conversation_id;
              callbacks.onSessionId?.(discoveredSessionId, 'agy');
            }
            if (typeof res.status === 'string') resultStatus = res.status.toUpperCase();
            if (typeof res.response === 'string' && res.response.trim()) {
              finalResultResp = res.response;
            }
            if (res.duration_seconds) resultDurationSec = Number(res.duration_seconds);
            if (res.error) stderrAcc += `\n${String(res.error)}`;
            return;
          }

          const genericDelta =
            typeof evt.delta === 'string'
              ? evt.delta
              : evt.type === 'assistant' || evt.type === 'text' || evt.type === 'message'
                ? String(evt.content || evt.text || '')
                : '';
          if (genericDelta) {
            replyAcc += genericDelta;
            callbacks.onTextDelta?.(replyAcc);
          }
          if (evt.error) {
            stderrAcc += `\n${typeof evt.error === 'string' ? evt.error : JSON.stringify(evt.error)}`;
          }
        } catch {
          if (trimmed.startsWith('AGY_ERROR:') || trimmed.startsWith('error:') || trimmed.startsWith('[agy]')) {
            stderrAcc += `\n${trimmed}`;
          } else {
            replyAcc += `${trimmed}\n`;
            callbacks.onTextDelta?.(replyAcc);
          }
        }
      };

      childProc.stdout?.on('data', (chunk: Buffer) => {
        if (aborted || settled) return;
        const text = chunk.toString('utf-8');
        callbacks.onTerminalData?.(text, 'stdout');
        lineBuf += text;
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() || '';
        lines.forEach(handleLine);
      });

      childProc.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf-8');
        callbacks.onTerminalData?.(text, 'stderr');
        stderrAcc += text;
      });

      childProc.on('error', (err) => {
        if (settled) return;
        settled = true;
        if (aborted) {
          reject(new EngineAbortedError(replyAcc, thinkingAcc));
          return;
        }
        reject(new Error(`无法启动 Antigravity CLI (${agyBin})：${err.message}`));
      });

      childProc.on('close', (code) => {
        if (settled) return;
        settled = true;
        if (aborted) {
          reject(new EngineAbortedError(replyAcc, thinkingAcc));
          return;
        }
        if (lineBuf.trim()) handleLine(lineBuf);

        const combinedReply = (finalResultResp || replyAcc).trim();
        const failed = (code !== 0 || resultStatus === 'ERROR') && !combinedReply;

        if (failed && canResumeCli && /conversation.*not found/i.test(stderrAcc)) {
          replyAcc = '';
          thinkingAcc = '';
          runPrintAttempt(true).then(resolve, reject);
          return;
        }

        if (failed) {
          reject(
            new Error(
              `Antigravity CLI 执行异常（退出码 ${code}）：\n\n` +
                `\`\`\`text\n${(stderrAcc || 'No details').trim().slice(0, 1200)}\n\`\`\`\n\n` +
                '> 提示：请在终端运行 `agy` 确认登录状态，或检查设置中的原生账号认证与代理配置。'
            )
          );
          return;
        }

        if (!thinkingAcc.trim() && discoveredSessionId) {
          thinkingAcc = readTranscriptThinkingFallback(discoveredSessionId);
        }

        let resolvedReply = combinedReply.trim();
        if (!resolvedReply && discoveredSessionId) {
          resolvedReply = readTranscriptReplyFallback(discoveredSessionId);
        }
        const authBannerErr = detectAgyAuthOrQuotaBanner(resolvedReply);
        if (authBannerErr) {
          reject(new Error(authBannerErr));
          return;
        }
        if (!resolvedReply || /^\((?:completed|empty response)\)$/i.test(resolvedReply)) {
          reject(new EmptyModelResponseError('Antigravity CLI 返回空响应，禁止误标为已完成'));
          return;
        }

        const durationSec = resultDurationSec || (Date.now() - startTime) / 1000;
        resolve({
          reply: stripEmoji(resolvedReply),
          thinking: stripEmoji(thinkingAcc),
          sessionId: discoveredSessionId || undefined,
          sessionSource: 'agy',
          durationSec,
          engineTag: `agy · ${durationSec.toFixed(1)}s`,
        });
      });
    });

  const promise = (async (): Promise<EngineRunResult> => {
    if (!agyBin) {
      throw new Error(
        '未检测到 `agy` CLI 可执行文件。\n\n' +
          '- 请在设置中填写 `agy` 路径，或运行「环境自检」查看详情。\n' +
          '- 也可以切换至 **Claude Code**、**Codex CLI**、**文件信箱 (FBP)** 或 **API / 本地模型** 模式。'
      );
    }

    if (req.isRetry) {
      return runPrintAttempt(true);
    }

    try {
      return await runAcpAttempt();
    } catch (err) {
      if (aborted || err instanceof EngineAbortedError) throw err;
      const msg = (err as Error).message || '';
      if (msg.startsWith('FALLBACK_PRINT_STREAM')) {
        replyAcc = '';
        thinkingAcc = '';
        return runPrintAttempt(false);
      }
      throw err;
    }
  })();

  return {
    promise,
    abort: () => {
      if (aborted) return;
      aborted = true;
      if (activeAbortCleanup) activeAbortCleanup();
      else {
        try {
          childProc?.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    },
    sendInput: (text: string): boolean => {
      if (aborted || !childProc?.stdin || childProc.killed || childProc.stdin.writableEnded) {
        return false;
      }
      try {
        childProc.stdin.write(text, 'utf-8');
        return true;
      } catch {
        return false;
      }
    },
  };
}
