import * as cp from 'child_process';
import * as fs from 'fs';
import { getAugmentedEnv, resolveCodexBinary } from '../core/env';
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

export function buildCodexMcpConfigArgs(env: Record<string, string | undefined>): string[] {
  const mcpUrl = String(env.VELOSWARM_MCP_URL || '').trim();
  if (!mcpUrl) return [];
  const args: string[] = ['-c', `mcp_servers.veloswarm.url=${JSON.stringify(mcpUrl)}`];
  const token = String(env.VELOSWARM_MCP_TOKEN || env.VELOSWARM_DAEMON_TOKEN || '').trim();
  if (token) {
    args.push('-c', 'mcp_servers.veloswarm.bearer_token_env_var="VELOSWARM_MCP_TOKEN"');
  }
  return args;
}

export function runCodexCliEngine(
  req: EngineRunRequest,
  callbacks: EngineCallbacks = {}
): EngineExecution {
  let childProc: cp.ChildProcess | null = null;
  let aborted = false;
  let replyAcc = '';
  let thinkingAcc = '';

  const startAttempt = (isRetry: boolean): Promise<EngineRunResult> =>
    new Promise((resolve, reject) => {
      const codexBin = resolveCodexBinary(req.settings.codexBinaryPath);
      if (!codexBin) {
        reject(
          new Error(
            '未检测到 `codex` (OpenAI Codex) CLI 可执行文件。\n\n' +
              '- 请确认已安装 Codex CLI，或在设置中指定 `codex` 路径。'
          )
        );
        return;
      }

      const canResume =
        !isRetry &&
        Boolean(req.sessionId && req.sessionId.length >= 8) &&
        req.sessionSource === 'codex';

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

      const args: string[] = ['exec'];
      if (canResume && req.sessionId) {
        args.push('resume', req.sessionId);
      }
      args.push('--json', '--skip-git-repo-check', '-C', req.cwd);
      const sandboxMode = req.settings.codexSandboxMode || 'workspace-write';
      if (!canResume && sandboxMode) {
        args.push('-s', sandboxMode);
      }
      if (req.settings.codexModel) {
        args.push('-m', req.settings.codexModel);
      }
      args.push(...buildCodexMcpConfigArgs(env));
      for (const img of req.images || []) {
        if (img.absPath && fs.existsSync(img.absPath)) {
          args.push('-i', img.absPath);
        }
      }
      args.push('-'); // read prompt cleanly from stdin
      const startTime = Date.now();
      let settled = false;
      let stderrAcc = '';
      let lineBuf = '';
      let discoveredThreadId = canResume ? req.sessionId || '' : '';
      const seenReasoningById = new Map<string, string>();

      try {
        childProc = cp.spawn(codexBin, args, {
          cwd: req.cwd,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        reject(new Error(`无法启动 Codex CLI：${(err as Error).message}`));
        return;
      }

      childProc.stdin?.end(fullPrompt, 'utf-8');

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const evt = JSON.parse(trimmed) as Record<string, unknown>;
          if (evt.type === 'thread.started' && typeof evt.thread_id === 'string') {
            discoveredThreadId = evt.thread_id;
            callbacks.onSessionId?.(discoveredThreadId, 'codex');
            return;
          }

          if ((evt.type === 'item.completed' || evt.type === 'item.updated') && evt.item && typeof evt.item === 'object') {
            const item = evt.item as Record<string, unknown>;
            if (item.type === 'agent_message' && typeof item.text === 'string') {
              replyAcc = item.text;
              callbacks.onTextDelta?.(replyAcc);
            } else if (item.type === 'reasoning') {
              const rawReasoning =
                typeof item.text === 'string'
                  ? item.text
                  : Array.isArray(item.summary)
                    ? item.summary
                        .map((s) =>
                          typeof s === 'string'
                            ? s
                            : s && typeof s === 'object' && typeof (s as Record<string, unknown>).text === 'string'
                              ? String((s as Record<string, unknown>).text)
                              : ''
                        )
                        .filter(Boolean)
                        .join('\n')
                    : '';
              if (rawReasoning) {
                const itemId = typeof item.id === 'string' && item.id ? item.id : '';
                const prevSeen = itemId ? seenReasoningById.get(itemId) || '' : '';
                const delta = prevSeen && rawReasoning.startsWith(prevSeen)
                  ? rawReasoning.slice(prevSeen.length)
                  : prevSeen === rawReasoning
                    ? ''
                    : rawReasoning;
                if (itemId) seenReasoningById.set(itemId, rawReasoning);
                if (delta) {
                  thinkingAcc += `${delta}${delta.endsWith('\n') ? '' : '\n'}`;
                  callbacks.onThinking?.(thinkingAcc);
                }
              }
            } else if (item.type === 'command_execution' || item.type === 'mcp_tool_call') {
              const cmdLabel = String(item.command || item.tool || item.type);
              callbacks.onStatus?.(`正在调用工具：${cmdLabel.slice(0, 40)}`);
              thinkingAcc += `[tool] ${cmdLabel}\n`;
              callbacks.onThinking?.(thinkingAcc);
            }
            return;
          }

          if (evt.type === 'error' || evt.type === 'turn.failed') {
            const errMsg =
              typeof evt.message === 'string'
                ? evt.message
                : typeof evt.error === 'object' && evt.error !== null
                  ? JSON.stringify(evt.error)
                  : String(evt.error || 'Codex turn failed');
            stderrAcc += `\n${errMsg}`;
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
        if (aborted) {
          reject(new EngineAbortedError(replyAcc, thinkingAcc));
          return;
        }
        reject(new Error(`无法启动 Codex CLI (${codexBin})：${err.message}`));
      });

      childProc.on('close', (code) => {
        if (settled) return;
        settled = true;
        if (aborted) {
          reject(new EngineAbortedError(replyAcc, thinkingAcc));
          return;
        }
        if (lineBuf.trim()) handleLine(lineBuf);

        const combined = replyAcc.trim();
        const failed = code !== 0 && !combined;

        if (failed && canResume && /not found|unknown thread/i.test(stderrAcc)) {
          replyAcc = '';
          thinkingAcc = '';
          startAttempt(true).then(resolve, reject);
          return;
        }

        if (failed) {
          reject(
            new Error(
              `Codex CLI 执行异常（退出码 ${code}）：\n\n` +
                `\`\`\`text\n${(stderrAcc || 'No details').trim().slice(0, 1200)}\n\`\`\``
            )
          );
          return;
        }

        const durationSec = (Date.now() - startTime) / 1000;
        resolve({
          reply: stripEmoji(combined || '(Completed)'),
          thinking: stripEmoji(thinkingAcc),
          sessionId: discoveredThreadId || undefined,
          sessionSource: 'codex',
          durationSec,
          engineTag: `codex · ${durationSec.toFixed(1)}s`,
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
