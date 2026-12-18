import type {
  EngineMode,
  ResolvedLang,
  SendMessageOptions,
  SynapseBotProfile,
  SynapseSettings,
} from '@synapse/shared-protocol';

export const BOT_ICON_OPTIONS = [
  'bot',
  'shield',
  'pen-tool',
  'search',
  'code-2',
  'database',
  'workflow',
  'sparkles',
] as const;

export interface BotExecutionPlan {
  bot: SynapseBotProfile;
  effectiveMode: EngineMode;
  effectiveSettings: SynapseSettings;
  allowAutoWriteback: boolean;
  includeActive: boolean;
  includeGraph: boolean;
  useAutoRag: boolean;
  scopeFolders: string[];
  systemInstructionPrefix: string;
}

/**
 * Return the built-in default general-purpose Synapse assistant profile backed by global settings.
 */
export function getDefaultBotProfile(
  settings: SynapseSettings,
  lang: ResolvedLang = 'zh'
): SynapseBotProfile {
  return {
    id: 'default',
    name: lang === 'en' ? 'Default Bot' : '默认助手',
    icon: 'bot',
    description:
      lang === 'en'
        ? 'Follows global workspace settings with full tool access.'
        : '遵循插件全局默认设置，具备完整笔记读写与检索能力。',
    systemPrompt: '',
    accessMode: settings.writebackMode === 'off' ? 'diff-only' : 'write',
    tools: {
      autoRag: settings.autoRagEnabled !== false,
      graphLinks: settings.expandWikilinksByDefault !== false,
      activeNote: settings.attachActiveNoteByDefault !== false,
      mcpTools: true,
      workflows: true,
    },
    scopeFolders: [],
    engineOverride: '',
    modelOverride: '',
    triggerAliases: [],
    createdAt: '',
    updatedAt: '',
  };
}

/**
 * Return all available bots (default general assistant + user-created specialist bots).
 */
export function listAllBots(
  settings: SynapseSettings,
  lang: ResolvedLang = 'zh'
): SynapseBotProfile[] {
  const custom = Array.isArray(settings.bots) ? settings.bots : [];
  return [getDefaultBotProfile(settings, lang), ...custom];
}

/**
 * Resolve a bot profile by ID, falling back to the built-in default assistant.
 */
export function resolveBotProfile(
  settings: SynapseSettings,
  botId?: string | null,
  lang: ResolvedLang = 'zh'
): SynapseBotProfile {
  const id = (botId || '').trim();
  if (id && id !== 'default' && Array.isArray(settings.bots)) {
    const found = settings.bots.find((b) => b.id === id);
    if (found) return found;
  }
  return getDefaultBotProfile(settings, lang);
}

/**
 * Route an inline or remote prompt starting with `@Alias` to the matching specialist bot.
 */
export function routePromptToBot(
  settings: SynapseSettings,
  rawPrompt: string,
  fallbackBotId?: string | null,
  lang: ResolvedLang = 'zh'
): { bot: SynapseBotProfile; cleanPrompt: string; routedByAlias: boolean } {
  const trimmed = (rawPrompt || '').trim();
  const match = trimmed.match(/^@([^\s:：]+)(?:[:：]?\s+([\s\S]+))$/);
  if (match && match[2]) {
    const token = match[1].toLowerCase();
    const custom = Array.isArray(settings.bots) ? settings.bots : [];
    const hit = custom.find((b) => {
      if (b.id.toLowerCase() === token) return true;
      if (b.name.replace(/\s+/g, '').toLowerCase() === token.replace(/\s+/g, '')) return true;
      if (b.name.toLowerCase() === token) return true;
      return (b.triggerAliases || []).some((a) => a.trim().replace(/^@/, '').toLowerCase() === token);
    });
    if (hit) {
      return {
        bot: hit,
        cleanPrompt: match[2].trim(),
        routedByAlias: true,
      };
    }
  }

  return {
    bot: resolveBotProfile(settings, fallbackBotId || settings.activeBotId, lang),
    cleanPrompt: trimmed,
    routedByAlias: false,
  };
}

/**
 * Build an isolated execution plan (engine, model override, permission sandbox, scoped tools) for a bot.
 */
export function resolveBotExecutionPlan(
  settings: SynapseSettings,
  bot: SynapseBotProfile,
  options: SendMessageOptions = {},
  uiToggles: {
    attachActiveNote?: boolean;
    expandWikilinks?: boolean;
    autoRagEnabled?: boolean;
  } = {},
  lang: ResolvedLang = 'zh'
): BotExecutionPlan {
  const effectiveMode: EngineMode =
    options.forceMode ||
    (bot.engineOverride ? bot.engineOverride : settings.engineMode) ||
    'agy';

  const effectiveSettings: SynapseSettings = {
    ...settings,
  };

  const model = (bot.modelOverride || '').trim();
  if (model) {
    if (effectiveMode === 'agy') effectiveSettings.agyModel = model;
    else if (effectiveMode === 'claude') effectiveSettings.claudeModel = model;
    else if (effectiveMode === 'codex') effectiveSettings.codexModel = model;
    else if (effectiveMode === 'api') effectiveSettings.apiModel = model;
  }

  let allowAutoWriteback = settings.writebackMode !== 'off';
  if (bot.accessMode === 'read-only') {
    // Hard sandbox enforcement: read-only bots cannot edit vault files or run write-enabled CLI modes
    effectiveSettings.agyPermissionMode = 'plan';
    effectiveSettings.agySkipPermissions = false;
    effectiveSettings.claudePermissionMode = 'plan';
    effectiveSettings.codexSandboxMode = 'read-only';
    allowAutoWriteback = false;
  } else if (bot.accessMode === 'diff-only') {
    allowAutoWriteback = false;
  }

  const isCustom = bot.id !== 'default';
  const includeActive =
    (uiToggles.attachActiveNote ?? settings.attachActiveNoteByDefault) &&
    (isCustom ? bot.tools.activeNote : true);
  const includeGraph =
    (uiToggles.expandWikilinks ?? settings.expandWikilinksByDefault) &&
    (isCustom ? bot.tools.graphLinks : true);
  const useAutoRag =
    (uiToggles.autoRagEnabled ?? settings.autoRagEnabled) &&
    (isCustom ? bot.tools.autoRag : true);
  const scopeFolders = Array.isArray(bot.scopeFolders)
    ? bot.scopeFolders.map((f) => f.trim()).filter(Boolean)
    : [];

  return {
    bot,
    effectiveMode,
    effectiveSettings,
    allowAutoWriteback,
    includeActive,
    includeGraph,
    useAutoRag,
    scopeFolders,
    systemInstructionPrefix: buildBotInstructionPrefix(bot, lang),
  };
}

/**
 * Format structured persona & tool-permission constraints prepended to context for specialist bots.
 */
export function buildBotInstructionPrefix(
  bot: SynapseBotProfile,
  lang: ResolvedLang = 'zh'
): string {
  if (!bot || bot.id === 'default') return '';
  const isEn = lang === 'en';
  const lines: string[] = [];

  lines.push(
    isEn
      ? `### Active Specialist Bot: ${bot.name}`
      : `### 当前专职小助手角色：${bot.name}`
  );
  if (bot.systemPrompt?.trim()) {
    lines.push(bot.systemPrompt.trim());
  }

  const constraints: string[] = [];
  if (bot.accessMode === 'read-only') {
    constraints.push(
      isEn
        ? '- Access boundary: STRICT READ-ONLY. Do not modify, create, delete files, or execute mutating commands.'
        : '- 权限边界：严格只读分析模式。严禁修改、新建、删除任何文件或执行写入类命令。'
    );
  } else if (bot.accessMode === 'diff-only') {
    constraints.push(
      isEn
        ? '- Access boundary: Advisory only. Propose edits cleanly for Diff review; avoid direct file overwrites.'
        : '- 权限边界：仅输出修改建议供 Diff 对比合并，不要直接覆盖原笔记。'
    );
  }

  if (bot.scopeFolders && bot.scopeFolders.length > 0) {
    const joined = bot.scopeFolders.join(', ');
    constraints.push(
      isEn
        ? `- Focused workspace folders: prioritize and scope vault inspection strictly to [${joined}].`
        : `- 专注目录限制：优先且严格围绕以下目录检索与作答 [${joined}]。`
    );
  }

  if (!bot.tools.mcpTools) {
    constraints.push(
      isEn
        ? '- MCP tools: disabled for this assistant.'
        : '- MCP 工具权限：已关闭（本次不调用 MCP 写改提案）。'
    );
  }
  if (!bot.tools.workflows) {
    constraints.push(
      isEn
        ? '- Vault workflows: disabled for this assistant.'
        : '- 自动化工作流权限：已关闭。'
    );
  }

  if (constraints.length > 0) {
    lines.push(constraints.join('\n'));
  }

  return lines.join('\n\n');
}
