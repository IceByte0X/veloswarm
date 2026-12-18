import * as cp from 'child_process';
import type { DiscoveredAgentInfo } from '@synapse/shared-protocol';
import { getAugmentedEnv } from '../core/env';
import {
  buildContextualPrompt,
  EngineAbortedError,
  normalizeVeloMcpEnv,
  type EngineCallbacks,
  type EngineExecution,
  type EngineRunRequest,
  type EngineRunResult,
} from './types';

/**
 * Generic headless CLI runner enabling any discovered external CLI Agent
 * (DeepSeek Harness, Qwen Code, Cursor CLI, WorkBuddy, ZCode, OpenCode, Kimi, Gemini, Aider, custom CLIs)
 * to participate as a first-class worker inside VeloSwarm Multi-Agent Fleet.
 */
export function runGenericCliEngine(
  agent: Pick<DiscoveredAgentInfo, 'id' | 'name' | 'binaryPath' | 'cliArgsTemplate' | 'defaultModel'>,
  req: EngineRunRequest,
  callbacks: EngineCallbacks = {}
): EngineExecution {
  let childProc: cp.ChildProcess | null = null;
  let aborted = false;
  let stdoutAcc = '';
  let stderrAcc = '';

  const promise = new Promise<EngineRunResult>((resolve, reject) => {
    const bin = (agent.binaryPath || '').trim();
    if (!bin) {
      reject(new Error(`Agent "${agent.name}" has no executable CLI binary path.`));
      return;
    }

    const fullPrompt = buildContextualPrompt(
      req.prompt,
      req.contextBlock,
      req.history,
      true,
      req.images || []
    );

    const template =
      agent.cliArgsTemplate && agent.cliArgsTemplate.length > 0
        ? agent.cliArgsTemplate
        : ['-p', '{prompt}'];

    let usesPromptArg = false;
    const rawArgs = template.map((tok) => {
      if (tok.includes('{prompt}')) {
        usesPromptArg = true;
        return tok.replace(/\{prompt\}/g, fullPrompt);
      }
      return tok;
    });

    // Inject CLI-specific headless flags and explicit model override when selected
    const agentIdLower = String(agent.id || '').toLowerCase();
    const explicitModel = String(agent.defaultModel || '').trim();
    const finalArgs = [...rawArgs];
    if (agentIdLower === 'workbuddy') {
      if (!finalArgs.includes('-y') && !finalArgs.includes('--dangerously-skip-permissions')) {
        finalArgs.unshift('-y');
      }
      if (explicitModel && !finalArgs.includes('--model')) {
        finalArgs.unshift('--model', explicitModel);
      }
    } else if (
      (agentIdLower === 'gemini' || agentIdLower === 'grok' || agentIdLower === 'pi') &&
      explicitModel &&
      !finalArgs.includes('--model') &&
      !finalArgs.includes('-m')
    ) {
      finalArgs.unshift('--model', explicitModel);
    } else if (
      (agentIdLower === 'opencode' || agentIdLower === 'kilocode') &&
      explicitModel &&
      explicitModel.includes('/') &&
      !finalArgs.includes('-m') &&
      !finalArgs.includes('--model')
    ) {
      // `opencode run -m provider/model <prompt>`
      if (finalArgs[0] === 'run') {
        finalArgs.splice(1, 0, '-m', explicitModel);
      } else {
        finalArgs.unshift('-m', explicitModel);
      }
    }
    if (agentIdLower === 'gemini' && !finalArgs.includes('--yolo') && !finalArgs.includes('-y')) {
      finalArgs.unshift('--yolo');
    }

    const isNodeScript = bin.endsWith('.cjs') || bin.endsWith('.mjs') || bin.endsWith('.js');
    const spawnCmd = isNodeScript ? process.execPath : bin;
    const spawnArgs = isNodeScript ? [bin, ...finalArgs] : finalArgs;

    const extraCliEnv: Record<string, string> = {};
    if (agentIdLower === 'workbuddy') {
      // WorkBuddy Desktop ships ONLY dist/codebuddy-lite-wb.mjs; setting this env selects the lite-wb bundle cleanly.
      extraCliEnv.CODEBUDDY_FORCE_LITE_WB_BUNDLE = '1';
    }
    if (agentIdLower === 'gemini') {
      // Allow headless execution in any user-adopted VeloSwarm workspace without interactive trust prompt.
      extraCliEnv.GEMINI_CLI_TRUST_WORKSPACE = 'true';
    }

    const env = {
      ...getAugmentedEnv(req.settings.proxyUrl),
      ...extraCliEnv,
      ...normalizeVeloMcpEnv(req.extraEnv),
    };

    const startTime = Date.now();
    callbacks.onStatus?.(`启动 ${agent.name} CLI...`);

    try {
      childProc = cp.spawn(spawnCmd, spawnArgs, {
        cwd: req.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(new Error(`无法启动 ${agent.name} CLI: ${(err as Error).message}`));
      return;
    }

    if (!usesPromptArg && childProc.stdin) {
      childProc.stdin.write(fullPrompt);
    }
    childProc.stdin?.end();

    let settled = false;
    let idleTimedOut = false;
    const IDLE_TIMEOUT_MS = 240_000;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const clearIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const resetIdleTimer = () => {
      clearIdleTimer();
      idleTimer = setTimeout(() => {
        if (settled || aborted) return;
        idleTimedOut = true;
        try {
          childProc?.kill('SIGTERM');
          setTimeout(() => {
            try {
              if (childProc && !childProc.killed) childProc.kill('SIGKILL');
            } catch {
              // ignore
            }
          }, 2000).unref();
        } catch {
          // ignore
        }
      }, IDLE_TIMEOUT_MS);
      idleTimer.unref?.();
    };
    resetIdleTimer();

    childProc.stdout?.on('data', (chunk: Buffer) => {
      resetIdleTimer();
      const text = chunk.toString('utf8');
      callbacks.onTerminalData?.(text, 'stdout');
      stdoutAcc += text;
      callbacks.onTextDelta?.(stdoutAcc);
    });

    childProc.stderr?.on('data', (chunk: Buffer) => {
      resetIdleTimer();
      const text = chunk.toString('utf8');
      callbacks.onTerminalData?.(text, 'stderr');
      stderrAcc += text;
      const line = text.trim().split(/\r?\n/).pop();
      if (line) {
        callbacks.onStatus?.(line.slice(0, 100));
      }
    });

    childProc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearIdleTimer();
      if (aborted) {
        reject(new EngineAbortedError(stdoutAcc, ''));
      } else {
        reject(new Error(`${agent.name} CLI 执行错误: ${err.message}`));
      }
    });

    childProc.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearIdleTimer();
      const durationSec = Math.max(0.01, (Date.now() - startTime) / 1000);
      if (aborted) {
        reject(new EngineAbortedError(stdoutAcc, ''));
        return;
      }
      if (idleTimedOut) {
        reject(
          new Error(
            `${agent.name} CLI 连续 ${Math.round(IDLE_TIMEOUT_MS / 1000)} 秒无响应（超时已中止），请检查网络/模型或切换其他 Agent`
          )
        );
        return;
      }
      const reply = stdoutAcc.trim();
      const errText = stderrAcc.trim();
      const combinedDiag = `${reply}\n${errText}`.trim();

      // Catch auth / disabled-account / local-endpoint errors even when CLI exits 0 with stderr-only output
      if (!reply && /Authentication required|Please use \/login|No authentication information found|service account is deleted or disabled|Unauthorized|Invalid API key/i.test(errText)) {
        const hint =
          agentIdLower === 'workbuddy'
            ? '（WorkBuddy 桌面端与独立 CLI 登录态分开，请在终端执行 `CODEBUDDY_FORCE_LITE_WB_BUNDLE=1 workbuddy /login` 完成一次 CLI 登录，或点击雷达卡片「配 API」直连）'
            : agentIdLower === 'copilot'
              ? '（请在终端运行 `copilot` 完成 GitHub 登录，或配置 GH_TOKEN）'
              : '';
        reject(new Error(`${agent.name} CLI 鉴权失败：${errText.slice(0, 220)}${hint}`));
        return;
      }
      if (code !== 0 && !reply) {
        reject(
          new Error(
            `${agent.name} CLI 退出码 ${code}: ${(combinedDiag || '无输出').slice(0, 300)}`
          )
        );
        return;
      }
      resolve({
        reply: reply || errText || `${agent.name} 已完成执行。`,
        thinking: '',
        durationSec,
        engineTag: agent.id,
      });
    });
  });

  return {
    promise,
    abort: () => {
      aborted = true;
      if (childProc && !childProc.killed) {
        try {
          childProc.kill('SIGTERM');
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
        childProc.stdin.write(text, 'utf8');
        return true;
      } catch {
        return false;
      }
    },
  };
}
