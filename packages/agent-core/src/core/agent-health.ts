import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import {
  DEFAULT_SETTINGS,
  type AgentLiveHealthInfo,
  type ApiProviderId,
  type DiscoveredAgentInfo,
  type SynapseSettings,
} from '@synapse/shared-protocol';
import { API_PROVIDER_PRESETS, dispatchAnyAgent } from '../engines';

export interface ClassifiedProbeError {
  status: 'needs-auth' | 'unreachable';
  summary: string;
  fixCommand?: string;
}

function defaultFixCommandForAgent(agentId: string): string | undefined {
  switch (agentId.toLowerCase()) {
    case 'workbuddy':
      return 'CODEBUDDY_FORCE_LITE_WB_BUNDLE=1 workbuddy /login';
    case 'copilot':
      return 'copilot';
    case 'gemini':
      return 'gemini';
    case 'pi':
      return 'pi';
    case 'claude':
      return 'claude /login';
    case 'codex':
      return 'codex login';
    case 'agy':
      return 'agy login';
    default:
      return undefined;
  }
}

/**
 * Classifies a real CLI / API probe error into an honest health status, concise Chinese
 * diagnosis, and copyable terminal fix command when applicable.
 */
export function classifyAgentProbeError(agentId: string, rawError: string): ClassifiedProbeError {
  const id = String(agentId || '').trim().toLowerCase();
  const msg = String(rawError || '').trim();
  const lower = msg.toLowerCase();

  if (
    /authentication required|please use \/login|no authentication information found|not logged in|please log in|unauthorized|invalid api key|incorrect api key|api key not valid|http 401|status 401|\b401\b|http 403|status 403|\b403\b|service account is deleted or disabled|鉴权失败|未配置 api key/i.test(
      msg
    )
  ) {
    const fixCommand = defaultFixCommandForAgent(id);
    if (id === 'workbuddy') {
      return {
        status: 'needs-auth',
        summary: 'WorkBuddy 独立 CLI 尚未登录（与桌面端登录态分开）',
        fixCommand,
      };
    }
    if (id === 'copilot') {
      return {
        status: 'needs-auth',
        summary: 'GitHub Copilot CLI 未登录或缺少 GH_TOKEN',
        fixCommand,
      };
    }
    if (/service account is deleted or disabled/i.test(msg)) {
      return {
        status: 'needs-auth',
        summary: '绑定的账号/服务凭证已失效 (401)，需重新登录或改配 API',
        fixCommand,
      };
    }
    return {
      status: 'needs-auth',
      summary: /403/.test(msg) ? '无访问权限或余额不足 (403)' : '需要重新登录或 API Key 鉴权失效',
      fixCommand,
    };
  }

  if (/127\.0\.0\.1|localhost|econnrefused|error sending request for url/i.test(lower)) {
    const urlMatch = msg.match(/https?:\/\/[^\s)]+/i);
    const endpoint = urlMatch ? ` (${urlMatch[0]})` : '';
    return {
      status: 'unreachable',
      summary: `本地代理或目标端点无法连接${endpoint}`,
      fixCommand:
        id === 'grok'
          ? '检查 ~/.grok/config.toml 中的 base_url 或启动对应本地代理服务'
          : undefined,
    };
  }

  if (/timeout|timed out|etimedout|响应超时|abort/i.test(lower)) {
    return {
      status: 'unreachable',
      summary: '实测响应超时（网络不通或 CLI 正在等待交互确认）',
      fixCommand: defaultFixCommandForAgent(id),
    };
  }

  if (/cannot find module|enoent|not found|退出码 127/i.test(lower)) {
    return {
      status: 'unreachable',
      summary: `本机 CLI 依赖损坏或路径异常：${msg.slice(0, 90)}`,
    };
  }

  if (/model.*not found|does not exist|invalid model|unknown model|404/i.test(lower)) {
    return {
      status: 'unreachable',
      summary: '当前所选模型在该通道不可用，请切换模型后重测',
    };
  }

  return {
    status: 'unreachable',
    summary: msg ? msg.replace(/\s+/g, ' ').slice(0, 120) : '实测连接失败',
  };
}

function checkTcpPortOpen(host: string, port: number, timeoutMs = 280): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(ok);
    };
    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

function extractLoopbackHostPort(rawUrl: string): { host: string; port: number; url: string } | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const h = parsed.hostname.toLowerCase();
    if (h !== '127.0.0.1' && h !== 'localhost' && h !== '::1') return null;
    const port = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === 'https:'
        ? 443
        : 80;
    if (!Number.isFinite(port) || port <= 0) return null;
    return { host: h === 'localhost' ? '127.0.0.1' : h, port, url: `${parsed.protocol}//${parsed.host}` };
  } catch {
    return null;
  }
}

/**
 * Deterministic, zero-LLM local preflight checks (< 300ms) that immediately surface
 * obviously dead loopback proxies (e.g., ~/.grok/config.toml -> 127.0.0.1:8000 not listening)
 * without making any external API calls or spawning heavy CLI processes.
 */
export async function detectLocalPreflightHealth(
  agent: Pick<DiscoveredAgentInfo, 'id' | 'driver' | 'runnable' | 'apiBaseUrl'>,
  homeDir: string = os.homedir()
): Promise<AgentLiveHealthInfo | undefined> {
  if (!agent.runnable) return undefined;
  const id = String(agent.id || '').toLowerCase();
  const checkedAt = new Date().toISOString();

  if (id === 'grok' && agent.driver !== 'api-provider') {
    const tomlPath = path.join(homeDir, '.grok', 'config.toml');
    try {
      if (fs.existsSync(tomlPath)) {
        const raw = fs.readFileSync(tomlPath, 'utf8');
        const m = raw.match(/base_url\s*=\s*["']([^"']+)["']/i);
        if (m?.[1]) {
          const lb = extractLoopbackHostPort(m[1]);
          if (lb) {
            const open = await checkTcpPortOpen(lb.host, lb.port, 250);
            if (!open) {
              return {
                status: 'unreachable',
                checkedAt,
                summary: `本地代理未启动 (${lb.host}:${lb.port} 未监听)`,
                fixCommand: '请先启动本机 Grok 代理服务，或在雷达点击「配 API」直连',
                source: 'preflight',
              };
            }
          }
        }
      }
    } catch {
      // ignore non-fatal preflight failure
    }
  }

  if (agent.driver === 'api-provider' && agent.apiBaseUrl) {
    const lb = extractLoopbackHostPort(agent.apiBaseUrl);
    if (lb) {
      const open = await checkTcpPortOpen(lb.host, lb.port, 250);
      if (!open) {
        return {
          status: 'unreachable',
          checkedAt,
          summary: `本地 API 服务未监听 (${lb.host}:${lb.port})`,
          source: 'preflight',
        };
      }
    }
  }

  return undefined;
}

async function probeApiProviderHealth(
  agent: DiscoveredAgentInfo,
  modelOverride: string | undefined,
  settings: SynapseSettings,
  timeoutMs: number
): Promise<AgentLiveHealthInfo> {
  const checkedAt = new Date().toISOString();
  const providerId = (agent.apiProviderId || 'custom') as ApiProviderId;
  const preset = API_PROVIDER_PRESETS.find((p) => p.id === providerId);
  const savedProfile = settings.apiProviderConfigs?.[providerId];
  const baseUrl = String(
    agent.apiBaseUrl || savedProfile?.apiBaseUrl || preset?.baseUrl || settings.apiBaseUrl || ''
  )
    .trim()
    .replace(/\/+$/, '');
  const apiKey = String(
    agent.apiKey || savedProfile?.apiKey || settings.apiKey || ''
  ).trim();
  const model = String(
    modelOverride || agent.defaultModel || savedProfile?.apiModel || preset?.defaultModel || settings.apiModel || ''
  ).trim();

  if (!baseUrl) {
    return {
      status: 'unreachable',
      checkedAt,
      summary: '未配置 API Base URL',
      testedModel: model || undefined,
      source: 'probe',
    };
  }
  if (!apiKey && providerId !== 'ollama') {
    return {
      status: 'needs-auth',
      checkedAt,
      summary: '未配置 API Key，请点击「配 API」填写密钥',
      testedModel: model || undefined,
      source: 'probe',
    };
  }

  const startMs = Date.now();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: model || 'gpt-4o-mini',
          messages: [{ role: 'user', content: 'Reply OK' }],
          max_tokens: 8,
          temperature: 0,
        }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const latencyMs = Math.max(1, Date.now() - startMs);
    if (res.ok) {
      return {
        status: 'verified',
        checkedAt: new Date().toISOString(),
        latencyMs,
        summary: `API 实测连通 (${(latencyMs / 1000).toFixed(1)}s)`,
        testedModel: model || undefined,
        source: 'probe',
      };
    }

    const errBody = await res.text().catch(() => '');
    const classified = classifyAgentProbeError(
      agent.id,
      `HTTP ${res.status}: ${errBody.slice(0, 220)}`
    );
    return {
      ...classified,
      checkedAt: new Date().toISOString(),
      latencyMs,
      testedModel: model || undefined,
      source: 'probe',
    };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - startMs);
    const classified = classifyAgentProbeError(
      agent.id,
      err instanceof Error ? err.message : String(err)
    );
    return {
      ...classified,
      checkedAt: new Date().toISOString(),
      latencyMs,
      testedModel: model || undefined,
      source: 'probe',
    };
  }
}

/**
 * Runs a real live readiness probe against a single discovered Agent (API or CLI)
 * with strict timeout and clean process cleanup.
 */
export async function probeDiscoveredAgentHealth(
  agent: DiscoveredAgentInfo,
  options: {
    model?: string;
    cwd?: string;
    settings?: Partial<SynapseSettings>;
    timeoutMs?: number;
  } = {}
): Promise<AgentLiveHealthInfo> {
  const checkedAt = new Date().toISOString();
  if (!agent.runnable) {
    return {
      status: 'unreachable',
      checkedAt,
      summary: agent.healthNote || '尚未接入或未安装可执行 CLI',
      source: 'probe',
    };
  }

  // Fast deterministic loopback check before spawning CLI
  const preflight = await detectLocalPreflightHealth(agent);
  if (preflight && preflight.status !== 'verified') {
    return { ...preflight, source: 'probe' };
  }

  const mergedSettings: SynapseSettings = {
    ...DEFAULT_SETTINGS,
    ...(options.settings || {}),
  };
  const explicitModel = String(options.model || agent.defaultModel || '').trim() || undefined;

  if (agent.driver === 'api-provider') {
    return probeApiProviderHealth(agent, explicitModel, mergedSettings, options.timeoutMs ?? 12_000);
  }

  const timeoutMs =
    options.timeoutMs ??
    (agent.driver === 'native-cli' ? 28_000 : 18_000);
  const startMs = Date.now();
  const probeCwd = options.cwd && fs.existsSync(options.cwd) ? options.cwd : os.tmpdir();

  const exec = dispatchAnyAgent(
    agent.id,
    {
      prompt: 'Reply with OK only. Do not run any tools or edit any files.',
      cwd: probeCwd,
      contextBlock: '',
      history: [],
      settings: mergedSettings,
    },
    {},
    [agent],
    explicitModel
  );

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    exec.abort();
  }, timeoutMs);

  try {
    const result = await exec.promise;
    clearTimeout(timer);
    const latencyMs = Math.max(1, Date.now() - startMs);
    const replyText = String(result?.reply || '').trim();
    if (!replyText) {
      return {
        status: 'unreachable',
        checkedAt: new Date().toISOString(),
        latencyMs,
        summary: 'CLI 返回空响应',
        testedModel: explicitModel,
        source: 'probe',
      };
    }
    return {
      status: 'verified',
      checkedAt: new Date().toISOString(),
      latencyMs,
      summary: `CLI 实测连通 (${(latencyMs / 1000).toFixed(1)}s)`,
      testedModel: explicitModel,
      source: 'probe',
    };
  } catch (err) {
    clearTimeout(timer);
    const latencyMs = Math.max(1, Date.now() - startMs);
    const rawMsg = timedOut
      ? `timeout after ${Math.round(timeoutMs / 1000)}s`
      : err instanceof Error
        ? err.message
        : String(err);
    const classified = classifyAgentProbeError(agent.id, rawMsg);
    return {
      ...classified,
      checkedAt: new Date().toISOString(),
      latencyMs,
      testedModel: explicitModel,
      source: 'probe',
    };
  }
}

/**
 * Probes multiple runnable agents concurrently with bounded worker pool.
 */
export async function probeMultipleAgentsHealth(
  agents: DiscoveredAgentInfo[],
  options: {
    cwd?: string;
    settings?: Partial<SynapseSettings>;
    concurrency?: number;
    timeoutMs?: number;
  } = {}
): Promise<Record<string, AgentLiveHealthInfo>> {
  const runnable = agents.filter((a) => a.runnable);
  const results: Record<string, AgentLiveHealthInfo> = {};
  if (runnable.length === 0) return results;

  const limit = Math.max(1, Math.min(options.concurrency ?? 4, runnable.length));
  let cursor = 0;

  const worker = async () => {
    while (cursor < runnable.length) {
      const idx = cursor++;
      const agent = runnable[idx];
      results[agent.id] = await probeDiscoveredAgentHealth(agent, {
        cwd: options.cwd,
        settings: options.settings,
        timeoutMs: options.timeoutMs,
      });
    }
  };

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}
