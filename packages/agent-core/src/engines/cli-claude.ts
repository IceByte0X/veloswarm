import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getAugmentedEnv, resolveClaudeBinary } from '../core/env';
import { stripEmoji } from '../core/utils';
import {
  buildContextualPrompt,
  EngineAbortedError,
  normalizeVeloMcpEnv,
  type EngineCallbacks,
  type EngineExecution,
  type EngineRunRequest,
  type EngineRunResult,
} from './types';

export function buildClaudeMcpConfigFile(env: Record<string, string | undefined>): string | null {
  const mcpUrl = String(env.VELOSWARM_MCP_URL || '').trim();
  if (!mcpUrl) return null;
  const headers: Record<string, string> = {};
  const token = String(env.VELOSWARM_MCP_TOKEN || env.VELOSWARM_DAEMON_TOKEN || '').trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  const wsId = String(env.VELOSWARM_WORKSPACE_ID || '').trim();
  const runId = String(env.VELOSWARM_RUN_ID || '').trim();
  const workerId = String(env.VELOSWARM_WORKER_ID || '').trim();
  if (wsId) headers['x-veloswarm-workspace-id'] = wsId;
  if (runId) headers['x-veloswarm-run-id'] = runId;
  if (workerId) headers['x-veloswarm-worker-id'] = workerId;

  const cfgPath = path.join(
    os.tmpdir(),
    `veloswarm-claude-mcp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.json`
  );
  const payload = {
    mcpServers: {
      veloswarm: {
        type: 'sse',
        url: mcpUrl,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      },
    },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(payload, null, 2), { encoding: 'utf-8', mode: 0o600 });
  return cfgPath;
}

export function runClaudeCliEngine(
  req: EngineRunRequest,
  callbacks: EngineCallbacks = {}
): EngineExecution {
  let childProc: cp.ChildProcess | null = null;
  let aborted = false;
  let replyAcc = '';
  let thinkingAcc = '';
  let activeCleanupMcpConfig: (() => void) | null = null;

  const startAttempt = (isRetry: boolean, omitModel = false): Promise<EngineRunResult> =>
    new Promise((resolve, reject) => {
      const claudeBin = resolveClaudeBinary(req.settings.claudeBinaryPath);
      if (!claudeBin) {
        reject(
          new Error(
            '未检测到 `claude` (Claude Code) CLI 可执行文件。\n\n' +
              '- 请确认已安装 Claude Code，或在设置中指定 `claude` 路径。'
          )
        );
        return;
      }

      const canResume =
        !isRetry &&
        Boolean(req.sessionId && req.sessionId.length >= 8) &&
        req.sessionSource === 'claude';

      const fullPrompt = buildContextualPrompt(
        req.prompt,
        req.contextBlock,
        req.history,
        !canResume,
        req.images || []
      );

      const env = {
        ...getAugmentedEnv(req.settings.proxyUrl),
        ...normalizeVeloMcpEnv(req.extraEnv),
      };

      let mcpConfigPath: string | null = null;
      try {
        mcpConfigPath = buildClaudeMcpConfigFile(env);
      } catch {
        mcpConfigPath = null;
      }
      const cleanupMcpConfig = () => {
        if (!mcpConfigPath) return;
        const target = mcpConfigPath;
        mcpConfigPath = null;
        try {
          if (fs.existsSync(target)) fs.unlinkSync(target);
        } catch {
          // ignore temp cleanup errors
        }
      };
      activeCleanupMcpConfig = cleanupMcpConfig;

      const permMode = req.settings.claudePermissionMode || 'acceptEdits';
      const args = ['-p', '--output-format', 'stream-json', '--verbose'];
      if (permMode === 'bypassPermissions') {
        args.push('--dangerously-skip-permissions');
      } else {
        args.push('--permission-mode', permMode);
        if (permMode === 'acceptEdits') {
          const allowed = mcpConfigPath
            ? 'Read,Write,Edit,MultiEdit,Glob,Grep,Bash,WebSearch,WebFetch,mcp__veloswarm__*'
            : 'Read,Write,Edit,MultiEdit,Glob,Grep,Bash,WebSearch,WebFetch';
          args.push('--allowedTools', allowed);
        }
      }
      if (mcpConfigPath) {
        args.push('--mcp-config', mcpConfigPath);
      }
      if (req.settings.claudeModel && !omitModel) {
        args.push('--model', req.settings.claudeModel);
      }
      if (canResume && req.sessionId) {
        args.push('--resume', req.sessionId);
      }
      const startTime = Date.now();
      let settled = false;
      let finalResultText = '';
      let stderrAcc = '';
      let lineBuf = '';
      let isResultError = false;
      let discoveredSessionId = canResume ? req.sessionId || '' : '';

      try {
        childProc = cp.spawn(claudeBin, args, {
          cwd: req.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        cleanupMcpConfig();
        reject(new Error(`无法启动 Claude Code CLI：${(err as Error).message}`));
        return;
      }

      // Send prompt cleanly via stdin to bypass OS command-line length and flag parsing limits
      childProc.stdin?.end(fullPrompt, 'utf-8');

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const evt = JSON.parse(trimmed) as Record<string, unknown>;
          if (typeof evt.session_id === 'string' && evt.session_id) {
            discoveredSessionId = evt.session_id;
            callbacks.onSessionId?.(discoveredSessionId, 'claude');
          }

          if (evt.type === 'assistant' && evt.message && typeof evt.message === 'object') {
            const msg = evt.message as { content?: Array<Record<string, unknown>> };
            const blocks = Array.isArray(msg.content) ? msg.content : [];
            let textPiece = '';
            let flushedTextInTurn = false;
            const flushPendingText = () => {
              if (!textPiece) return;
              replyAcc = flushedTextInTurn ? `${replyAcc}${textPiece}` : textPiece;
              flushedTextInTurn = true;
              textPiece = '';
              callbacks.onTextDelta?.(replyAcc);
            };
            for (const b of blocks) {
              if (b.type === 'text' && typeof b.text === 'string') {
                textPiece += b.text;
              } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
                flushPendingText();
                thinkingAcc += `${b.thinking}\n`;
                callbacks.onThinking?.(thinkingAcc);
              } else if (b.type === 'tool_use') {
                flushPendingText();
                const name = String(b.name || 'tool');
                const input = (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown>;
                const rawTarget = String(
                  input.file_path || input.path || input.command || input.pattern || input.query || ''
                ).trim();
                const shortTarget = rawTarget
                  ? rawTarget.includes('/')
                    ? rawTarget.split('/').slice(-2).join('/')
                    : rawTarget.slice(0, 56)
                  : '';
                const statusLabel = shortTarget ? `${name} · ${shortTarget}` : `正在调用工具：${name}`;
                callbacks.onStatus?.(statusLabel);
                thinkingAcc += `[tool] ${name}${shortTarget ? ` ${shortTarget}` : ''}\n`;
                callbacks.onThinking?.(thinkingAcc);
              }
            }
            flushPendingText();
            return;
          }

          if (evt.type === 'stream_event' && evt.event && typeof evt.event === 'object') {
            const inner = evt.event as Record<string, unknown>;
            const delta = inner.delta as Record<string, unknown> | undefined;
            if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
              replyAcc += delta.text;
              callbacks.onTextDelta?.(replyAcc);
            } else if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
              thinkingAcc += delta.thinking;
              callbacks.onThinking?.(thinkingAcc);
            }
            return;
          }

          if (evt.type === 'result') {
            if (evt.is_error === true || evt.subtype === 'error') {
              isResultError = true;
            }
            if (typeof evt.result === 'string' && evt.result.trim()) {
              finalResultText = evt.result;
            }
            if (typeof evt.error === 'string' && evt.error) {
              stderrAcc += `\n${evt.error}`;
            }
          }
        } catch {
          if (trimmed.toLowerCase().startsWith('error:')) {
            stderrAcc += `\n${trimmed}`;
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
        cleanupMcpConfig();
        if (aborted) {
          reject(new EngineAbortedError(replyAcc, thinkingAcc));
          return;
        }
        reject(new Error(`无法启动 Claude Code CLI (${claudeBin})：${err.message}`));
      });

      childProc.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanupMcpConfig();
        if (aborted) {
          reject(new EngineAbortedError(replyAcc, thinkingAcc));
          return;
        }
        if (lineBuf.trim()) handleLine(lineBuf);

        const combined = (finalResultText || replyAcc).trim();
        const isAuthBanner =
          combined.length < 480 &&
          /^Failed to authenticate\.?\s*API Error:\s*(?:401|403)\b/i.test(combined);
        const failed = isResultError || isAuthBanner || (code !== 0 && !combined);

        if (failed && canResume && /not found|no conversation/i.test(stderrAcc)) {
          replyAcc = '';
          thinkingAcc = '';
          startAttempt(true, omitModel).then(resolve, reject);
          return;
        }

        // Auto-recover once when an incompatible model ID was passed to Claude CLI (e.g. 403 model access denied)
        if (
          failed &&
          !omitModel &&
          Boolean(req.settings.claudeModel) &&
          /无模型.*访问权限|unrecognized_model|model.*not found|invalid.*model|not supported.*model|403/i.test(
            `${combined}\n${stderrAcc}`
          )
        ) {
          callbacks.onStatus?.('检测到模型不兼容，正在使用 Claude 默认可用模型重试...');
          replyAcc = '';
          thinkingAcc = '';
          startAttempt(true, true).then(resolve, reject);
          return;
        }

        if (failed) {
          const detail = (combined || stderrAcc || 'No details').trim().slice(0, 1200);
          reject(
            new Error(
              `Claude Code CLI 执行异常（退出码 ${code}）：\n\n` +
                `\`\`\`text\n${detail}\n\`\`\``
            )
          );
          return;
        }

        const durationSec = (Date.now() - startTime) / 1000;
        resolve({
          reply: stripEmoji(combined || '(Completed)'),
          thinking: stripEmoji(thinkingAcc),
          sessionId: discoveredSessionId || undefined,
          sessionSource: 'claude',
          durationSec,
          engineTag: `claude · ${durationSec.toFixed(1)}s`,
        });
      });
    });

  const promise = startAttempt(Boolean(req.isRetry));
  return {
    promise,
    abort: () => {
      if (aborted) return;
      aborted = true;
      try {
        childProc?.kill('SIGTERM');
      } catch {
        // ignore
      }
      activeCleanupMcpConfig?.();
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
