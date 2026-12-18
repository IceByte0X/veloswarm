import type {
  ApiProviderId,
  DiscoveredAgentInfo,
  EngineMode,
} from '@synapse/shared-protocol';
import { API_PROVIDER_PRESETS } from './api-providers';
import { runAgyCliEngine } from './cli-agy';
import { runClaudeCliEngine } from './cli-claude';
import { runCodexCliEngine } from './cli-codex';
import { runGenericCliEngine } from './cli-generic';
import { runOpenAiApiEngine } from './openai-api';
import type { EngineCallbacks, EngineExecution, EngineRunRequest } from './types';

export * from './types';
export * from './api-providers';
export * from './bg-process-manager';
export * from './cli-generic';
export * from './context-compactor';

export function dispatchEngine(
  mode: Exclude<EngineMode, 'fbp'>,
  req: EngineRunRequest,
  callbacks: EngineCallbacks = {}
): EngineExecution {
  switch (mode) {
    case 'agy':
      return runAgyCliEngine(req, callbacks);
    case 'claude':
      return runClaudeCliEngine(req, callbacks);
    case 'codex':
      return runCodexCliEngine(req, callbacks);
    case 'api':
    default:
      return runOpenAiApiEngine(req, callbacks);
  }
}

/**
 * Open plugin-based dispatcher supporting native CLIs, any discovered external CLI Agent
 * (DeepSeek Harness, Qwen Code, Cursor, WorkBuddy, ZCode, OpenCode, Kimi, Aider, custom CLIs),
 * and API-bridged Agents (GPT, DeepSeek API, Qwen DashScope, Ollama local models).
 */
export function dispatchAnyAgent(
  agentId: string,
  req: EngineRunRequest,
  callbacks: EngineCallbacks = {},
  discoveredAgents: DiscoveredAgentInfo[] = [],
  modelOverride?: string
): EngineExecution {
  const id = String(agentId || 'agy').trim().toLowerCase();
  const info = discoveredAgents.find((a) => a.id.toLowerCase() === id);
  const explicitModel = String(modelOverride || '').trim();

  // If the user explicitly bridged this agent to an API endpoint/model, honor the API bridge directly!
  if (info && info.driver === 'api-provider' && (info.apiBaseUrl || info.apiKey || info.defaultModel)) {
    const providerId = (info.apiProviderId || 'custom') as ApiProviderId;
    const preset = API_PROVIDER_PRESETS.find((p) => p.id === providerId);
    const savedProfile = req.settings.apiProviderConfigs?.[providerId];
    const mergedSettings = {
      ...req.settings,
      apiProvider: providerId,
      apiBaseUrl: info.apiBaseUrl || savedProfile?.apiBaseUrl || preset?.baseUrl || req.settings.apiBaseUrl,
      apiKey: info.apiKey || savedProfile?.apiKey || req.settings.apiKey,
      apiModel: explicitModel || info.defaultModel || savedProfile?.apiModel || preset?.defaultModel || req.settings.apiModel,
    };
    return runOpenAiApiEngine({ ...req, settings: mergedSettings }, callbacks);
  }

  if (id === 'agy') {
    const nextReq = explicitModel ? { ...req, settings: { ...req.settings, agyModel: explicitModel } } : req;
    return runAgyCliEngine(nextReq, callbacks);
  }
  if (id === 'claude') {
    const nextReq = explicitModel ? { ...req, settings: { ...req.settings, claudeModel: explicitModel } } : req;
    return runClaudeCliEngine(nextReq, callbacks);
  }
  if (id === 'codex') {
    const nextReq = explicitModel ? { ...req, settings: { ...req.settings, codexModel: explicitModel } } : req;
    return runCodexCliEngine(nextReq, callbacks);
  }

  if (info && info.driver === 'generic-cli' && info.tier === 'cli-ready' && info.binaryPath) {
    const nextInfo = explicitModel ? { ...info, defaultModel: explicitModel } : info;
    return runGenericCliEngine(nextInfo, req, callbacks);
  }

  // API-provider bridge (e.g. gpt, deepseek, qwen -> dashscope, kimi -> moonshot, ollama)
  const providerId = (info?.apiProviderId ||
    (id === 'deepseek'
      ? 'deepseek'
      : id === 'qwen'
      ? 'dashscope'
      : id === 'kimi'
      ? 'moonshot'
      : id === 'zcode'
      ? 'zhipu'
      : id === 'ollama'
      ? 'ollama'
      : 'custom')) as ApiProviderId;

  const preset = API_PROVIDER_PRESETS.find((p) => p.id === providerId);
  const savedProfile = req.settings.apiProviderConfigs?.[providerId];
  const mergedSettings = {
    ...req.settings,
    apiProvider: providerId,
    apiBaseUrl: info?.apiBaseUrl || savedProfile?.apiBaseUrl || preset?.baseUrl || req.settings.apiBaseUrl,
    apiKey: info?.apiKey || savedProfile?.apiKey || req.settings.apiKey,
    apiModel: explicitModel || info?.defaultModel || savedProfile?.apiModel || preset?.defaultModel || req.settings.apiModel,
  };

  return runOpenAiApiEngine({ ...req, settings: mergedSettings }, callbacks);
}
