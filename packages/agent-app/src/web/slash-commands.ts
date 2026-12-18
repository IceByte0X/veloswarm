import type { DiscoveredSkillItem } from './api-client';
import type { IconName } from './icons';
import type { NativeSkillItem } from './native-bridge';

export type SlashCategory =
  | 'all'
  | 'orchestration'
  | 'session'
  | 'knowledge'
  | 'system'
  | 'skills';

export type SlashExecutionKind =
  | 'mode'
  | 'instant'
  | 'prompt'
  | 'workflow'
  | 'skill';

export interface SlashCommandEntry {
  id: string;
  cmd: string;
  aliases?: string[];
  argHint?: string;
  category: Exclude<SlashCategory, 'all'>;
  kind: SlashExecutionKind;
  badge: string;
  icon: IconName;
  title: string;
  desc: string;
  /** If true, clicking or pressing Enter without args fills `/cmd ` instead of running immediately */
  preferInsert?: boolean;
  /** Prompt template for prompt/skill commands */
  promptTemplate?: string;
  /** Workflow id for workflow entries */
  workflowId?: string;
  /** Source metadata for discovered skills */
  sourcePath?: string;
}

export const SLASH_CATEGORY_TABS: Array<{ id: SlashCategory; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'orchestration', label: '编排模式' },
  { id: 'session', label: '会话上下文' },
  { id: 'knowledge', label: '笔记与记忆' },
  { id: 'system', label: '系统工具' },
  { id: 'skills', label: '技能与工作流' },
];

export const BUILTIN_SLASH_COMMANDS: SlashCommandEntry[] = [
  // ---------- Orchestration (Antigravity + Claude Code) ----------
  {
    id: 'plan',
    cmd: '/plan',
    aliases: ['/planning'],
    argHint: '[任务描述]',
    category: 'orchestration',
    kind: 'mode',
    badge: 'Plan',
    icon: 'plan',
    title: 'Plan 先规划后审批',
    desc: '先输出拆解蓝图并等待审批，不直接改写文件；带参数立即启动规划',
  },
  {
    id: 'swarm',
    cmd: '/swarm',
    aliases: ['/teamwork'],
    argHint: '[并行任务]',
    category: 'orchestration',
    kind: 'mode',
    badge: 'Swarm',
    icon: 'layers',
    title: 'Swarm 多代理协同',
    desc: '对齐 Antigravity /teamwork，拆分子任务并行执行并汇总结果',
  },
  {
    id: 'fleet',
    cmd: '/fleet',
    aliases: ['/orchestration', '/multi'],
    argHint: '[多 Agent 自主协同目标]',
    category: 'orchestration',
    kind: 'instant',
    badge: 'Fleet',
    icon: 'layers',
    title: '启动多 Agent 自主协同指挥台',
    desc: '拉起持久化 Coordinator + 异构并行 Workers，支持自动唤醒、Agent 互信、Needs You 与分屏实时盯盘',
  },
  {
    id: 'goal',
    cmd: '/goal',
    argHint: '[目标与验收标准]',
    category: 'orchestration',
    kind: 'mode',
    badge: 'Goal',
    icon: 'target',
    title: 'Goal 目标持续推进',
    desc: '对齐 Antigravity /goal，带时光机回滚保护循环执行直至满足验收条件',
  },
  {
    id: 'direct',
    cmd: '/direct',
    argHint: '[指令]',
    category: 'orchestration',
    kind: 'mode',
    badge: 'Direct',
    icon: 'spark',
    title: 'Direct 快速直答',
    desc: '切换回默认单轮直接执行模式',
  },
  {
    id: 'grill-me',
    cmd: '/grill-me',
    aliases: ['/grill'],
    argHint: '[方案或想法]',
    category: 'orchestration',
    kind: 'prompt',
    badge: 'AGY',
    icon: 'activity',
    title: 'Grill Me 深度追问对齐',
    desc: 'Antigravity 招牌模式：逐条反问边界条件与设计权衡，对齐后再动手',
    preferInsert: true,
    promptTemplate:
      '【Grill Me 交互式方案拷打模式】先不要直接给出最终实现。请你作为资深架构师，围绕以下想法/方案，逐条识别隐藏假设、边界漏洞与关键设计分支，向我提出 3-5 个最尖锐、有选项建议的澄清问题，等我回答并达成一致后再执行：',
  },
  {
    id: 'boost',
    cmd: '/boost',
    aliases: ['/think'],
    argHint: '[复杂任务]',
    category: 'orchestration',
    kind: 'prompt',
    badge: 'AGY',
    icon: 'zap',
    title: 'Boost 深度推理增压',
    desc: 'Antigravity /boost：强制多视角推演、风险核查与严格验证清单',
    preferInsert: true,
    promptTemplate:
      '【Boost 深度思考与严谨验证模式】请先从架构、边界条件、性能与风险四个视角系统拆解问题，列出备选方案对比与推荐理由，再给出可执行的高质量结论与自检清单。任务目标：',
  },

  // ---------- Session & Context (Claude Code + Antigravity) ----------
  {
    id: 'compact',
    cmd: '/compact',
    argHint: '[重点保留内容]',
    category: 'session',
    kind: 'instant',
    badge: 'Claude',
    icon: 'sliders',
    title: '压缩对话上下文',
    desc: '将早期多轮对话折叠为要点摘要并释放上下文窗口，可选指定重点保留项',
  },
  {
    id: 'clear',
    cmd: '/clear',
    aliases: ['/new', '/reset'],
    category: 'session',
    kind: 'instant',
    badge: '即时',
    icon: 'plus',
    title: '清空并开启新会话',
    desc: '保留历史归档，立即在当前工作区开启一段干净的新对话',
  },
  {
    id: 'model',
    cmd: '/model',
    aliases: ['/engine'],
    argHint: '[agy|claude|codex|api]',
    category: 'session',
    kind: 'instant',
    badge: 'Claude',
    icon: 'terminal',
    title: '查看或切换引擎 / 模型',
    desc: '传入 agy / claude / codex / api 秒切执行引擎，无参数查看当前模型详情',
  },
  {
    id: 'status',
    cmd: '/status',
    aliases: ['/context', '/cost'],
    category: 'session',
    kind: 'instant',
    badge: '体检',
    icon: 'activity',
    title: '会话上下文与 Token 体检',
    desc: '内联输出当前工作区、引擎、消息轮次、估算 Token、已挂载笔记与提案数',
  },
  {
    id: 'export',
    cmd: '/export',
    category: 'session',
    kind: 'instant',
    badge: '归档',
    icon: 'download',
    title: '导出对话为 Markdown 笔记',
    desc: '将当前完整对话（含思考过程）归档写入工作区 Sessions 目录',
  },

  // ---------- Knowledge, Notes & Memory (VeloSwarm + Claude Code) ----------
  {
    id: 'summarize',
    cmd: '/summarize',
    aliases: ['/sum'],
    argHint: '[补充要求]',
    category: 'knowledge',
    kind: 'prompt',
    badge: 'Prompt',
    icon: 'fileText',
    title: '总结当前笔记核心结论',
    desc: '按「核心结论 / 关键论据 / 后续建议」提炼当前挂载笔记的结构化摘要',
    promptTemplate:
      '请总结当前附带笔记（或当前工作区近期核心文档）的核心观点，按「核心结论 / 关键论据 / 后续建议」输出精炼的 Markdown 摘要。',
  },
  {
    id: 'polish',
    cmd: '/polish',
    argHint: '[风格要求]',
    category: 'knowledge',
    kind: 'prompt',
    badge: 'Prompt',
    icon: 'edit',
    title: '润色笔记表达',
    desc: '保持原意与事实细节，精炼润色文本并输出可直接对比合并的 Markdown',
    promptTemplate:
      '请保持原意与所有事实细节，对当前附带笔记进行自然精炼的润色优化，消除啰嗦表达，直接输出改写后的 Markdown 正文（不要多余开场白，方便直接对比合并）。',
  },
  {
    id: 'todos',
    cmd: '/todos',
    category: 'knowledge',
    kind: 'prompt',
    badge: 'Prompt',
    icon: 'check',
    title: '提取可执行待办 (- [ ])',
    desc: '从当前挂载笔记或上下文中提取行动项并按优先级输出标准任务清单',
    promptTemplate:
      '请从当前附带笔记与对话上下文中提取所有可执行的行动项，按优先级整理为标准的 Markdown 任务列表（- [ ]），并标注建议负责人或截止节点。',
  },
  {
    id: 'links',
    cmd: '/links',
    category: 'knowledge',
    kind: 'prompt',
    badge: 'Prompt',
    icon: 'radar',
    title: '推荐 [[双向链接]]',
    desc: '分析核心概念并推荐 5-8 个最适合在知识库中建立双链的主题与理由',
    promptTemplate:
      '请分析当前附带笔记的主题与核心概念，列出 5-8 个最适合在知识库中建立双向链接（[[概念名]]）的关键词，并说明每个关联的理由。',
  },
  {
    id: 'review',
    cmd: '/review',
    argHint: '[审阅重点]',
    category: 'knowledge',
    kind: 'prompt',
    badge: 'Claude',
    icon: 'shield',
    title: '深度审阅结构与逻辑漏洞',
    desc: '对齐 Claude Code /review，排查文档/方案的逻辑缺口、冗余与改进点',
    promptTemplate:
      '请从严谨评审专家的视角审阅当前附带笔记或工作区内容，按「高优先风险 / 逻辑与论证缺口 / 结构优化建议」分条列出问题，并给出具体可落地的修改方案。',
  },
  {
    id: 'search',
    cmd: '/search',
    aliases: ['/find'],
    argHint: '<检索关键词>',
    category: 'knowledge',
    kind: 'instant',
    badge: '索引',
    icon: 'search',
    title: '本地混合索引检索知识库',
    desc: '调用 BM25 + 混合索引秒搜整个工作区笔记，结果直接内联返回',
    preferInsert: true,
  },
  {
    id: 'memory',
    cmd: '/memory',
    aliases: ['/mem'],
    argHint: '[要记住的长期事实]',
    category: 'knowledge',
    kind: 'instant',
    badge: 'Claude',
    icon: 'brain',
    title: '写入长期记忆 / 打开记忆中心',
    desc: '带参数直接写入工作区长期记忆并编译规则；无参数打开「记忆与雷达」',
  },
  {
    id: 'learn',
    cmd: '/learn',
    argHint: '[沉淀的规则或经验]',
    category: 'knowledge',
    kind: 'instant',
    badge: 'AGY',
    icon: 'spark',
    title: 'Learn 沉淀经验为长期规则',
    desc: 'Antigravity /learn：带参数直接写入长期规则；无参数让 AI 从当前对话提炼经验',
  },
  {
    id: 'init',
    cmd: '/init',
    category: 'knowledge',
    kind: 'instant',
    badge: 'Claude',
    icon: 'sync',
    title: '初始化并编译多 Agent 规则',
    desc: '对齐 Claude Code /init，一键编译同步 CLAUDE.md / GEMINI.md / .cursorrules / AGENTS.md',
  },
  {
    id: 'pin',
    cmd: '/pin',
    argHint: '[笔记路径]',
    category: 'knowledge',
    kind: 'instant',
    badge: '记忆',
    icon: 'pin',
    title: '置顶笔记至长期记忆规则',
    desc: '将当前已挂载（或指定路径）笔记设为置顶记忆并重新编译规则文件',
  },

  // ---------- System, Agents & Automation ----------
  {
    id: 'doctor',
    cmd: '/doctor',
    aliases: ['/diag'],
    category: 'system',
    kind: 'instant',
    badge: 'Claude',
    icon: 'shield',
    title: '全栈环境健康诊断',
    desc: '对齐 Claude Code /doctor，检查 agy / claude / codex / Whisper / MCP / 隐私防火墙',
  },
  {
    id: 'mcp',
    cmd: '/mcp',
    category: 'system',
    kind: 'instant',
    badge: 'Claude',
    icon: 'plug',
    title: '查看 MCP 协议与工具状态',
    desc: '内联展示本地 MCP SSE 端点、Stdio 路径与 6 个已暴露的知识库工具',
  },
  {
    id: 'bots',
    cmd: '/bots',
    aliases: ['/agents'],
    argHint: '[@助手名]',
    category: 'system',
    kind: 'instant',
    badge: 'Claude',
    icon: 'bot',
    title: '切换或管理专职助手',
    desc: '对齐 Claude Code /agents，按名称快速切换专职 Bot 或打开管理面板',
  },
  {
    id: 'schedule',
    cmd: '/schedule',
    aliases: ['/workflow'],
    argHint: '[工作流ID]',
    category: 'system',
    kind: 'instant',
    badge: 'AGY',
    icon: 'workflow',
    title: '运行或管理自动化工作流',
    desc: '对齐 Antigravity /schedule，传 ID 立即执行工作流，无参数打开工作流中心',
  },
  {
    id: 'rollback',
    cmd: '/rollback',
    aliases: ['/undo'],
    category: 'system',
    kind: 'instant',
    badge: '保护',
    icon: 'rollback',
    title: 'Diff 提案与时光机回滚',
    desc: '打开 Diff 审阅队列与文件写入前快照列表，一键安全回滚',
  },
  {
    id: 'hub',
    cmd: '/hub',
    category: 'system',
    kind: 'instant',
    badge: '中枢',
    icon: 'database',
    title: '打开跨平台知识中枢',
    desc: '管理 Notion / 飞书 / 印象笔记 / 微信读书 / Flomo 同步连接器',
  },
  {
    id: 'settings',
    cmd: '/settings',
    aliases: ['/config'],
    category: 'system',
    kind: 'instant',
    badge: '设置',
    icon: 'settings',
    title: '打开设置、主题与开机自启',
    desc: '配置 AI 引擎、模型预设、精选主题与系统守护',
  },
  {
    id: 'workspace',
    cmd: '/workspace',
    aliases: ['/ws'],
    argHint: '[工作区名|pick]',
    category: 'system',
    kind: 'instant',
    badge: '工作区',
    icon: 'workspace',
    title: '切换或打开本地工作区',
    desc: '输入 /ws 敲空格呼出所有已挂载工作区，或 /ws pick 用访达选择任意本地目录',
  },
  {
    id: 'skills',
    cmd: '/skills',
    category: 'system',
    kind: 'instant',
    badge: 'App',
    icon: 'spark',
    title: '打开 App 本地技能中心',
    desc: '浏览、编辑、导入、启停所有 App 内置与本地自定义技能（完全独立于 127.0.0.1）',
  },
  {
    id: 'new-skill',
    cmd: '/new-skill',
    aliases: ['/create-skill'],
    argHint: '<技能名> [简介]',
    category: 'system',
    kind: 'instant',
    badge: '创建',
    icon: 'plus',
    title: '创建 App 本地自定义斜杠技能',
    desc: '直接保存到 macOS App 本地技能库并立即热加载生效',
    preferInsert: true,
  },
  {
    id: 'help',
    cmd: '/help',
    aliases: ['/?'],
    category: 'system',
    kind: 'instant',
    badge: '指南',
    icon: 'helpCircle',
    title: '斜杠命令速查表',
    desc: '在对话流中直接展示所有内置斜杠命令与已发现技能的分类指南',
  },
];

export function buildAllSlashCommands(
  skills: Array<DiscoveredSkillItem | NativeSkillItem>
): SlashCommandEntry[] {
  const dynamicEntries: SlashCommandEntry[] = skills
    .filter((s) => ('enabled' in s ? s.enabled !== false : true))
    .map((s) => {
      const isWf = s.source === 'workflow';
      const badge =
        s.source === 'app-builtin'
          ? 'App 内置'
          : s.source === 'app-custom'
          ? 'App 自定义'
          : s.source === 'workflow'
          ? 'Workflow'
          : s.source === 'claude-cmd'
          ? 'Claude'
          : s.source === 'agy-skill'
          ? 'AGY Skill'
          : 'Skill';
      return {
        id: s.id,
        cmd: s.cmd,
        argHint: s.argumentHint || '[补充指令]',
        category: 'skills',
        kind: isWf ? 'workflow' : 'skill',
        badge,
        icon: isWf ? 'workflow' : 'spark',
        title: s.name,
        desc: s.description,
        preferInsert: !isWf,
        promptTemplate: s.prompt,
        workflowId: s.workflowId,
        sourcePath: s.path,
      };
    });

  const seen = new Set(BUILTIN_SLASH_COMMANDS.map((c) => c.cmd.toLowerCase()));
  const uniqueDynamic = dynamicEntries.filter((d) => !seen.has(d.cmd.toLowerCase()));
  return [...BUILTIN_SLASH_COMMANDS, ...uniqueDynamic];
}

export function filterSlashCommands(
  all: SlashCommandEntry[],
  rawQuery: string,
  category: SlashCategory
): SlashCommandEntry[] {
  const q = rawQuery.trim().toLowerCase().replace(/^\/+/, '');
  const scoped = category === 'all' ? all : all.filter((c) => c.category === category);
  if (!q) return scoped;

  const scored: Array<{ item: SlashCommandEntry; score: number }> = [];
  for (const item of scoped) {
    const cmdBare = item.cmd.slice(1).toLowerCase();
    const aliases = (item.aliases || []).map((a) => a.slice(1).toLowerCase());
    let score = 0;
    if (cmdBare === q || aliases.includes(q)) {
      score = 100;
    } else if (cmdBare.startsWith(q)) {
      score = 80;
    } else if (aliases.some((a) => a.startsWith(q))) {
      score = 70;
    } else if (cmdBare.includes(q) || aliases.some((a) => a.includes(q))) {
      score = 50;
    } else if (
      item.title.toLowerCase().includes(q) ||
      item.desc.toLowerCase().includes(q) ||
      item.badge.toLowerCase().includes(q)
    ) {
      score = 30;
    }
    if (score > 0) scored.push({ item, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.item);
}

export function parseSlashCommandInput(
  rawInput: string,
  all: SlashCommandEntry[]
): { entry: SlashCommandEntry; token: string; args: string } | null {
  const trimmed = rawInput.trim();
  if (!trimmed.startsWith('/')) return null;
  const match = trimmed.match(/^(\/[^\s\n]+)(?:[\s\n]+([\s\S]*))?$/);
  if (!match) return null;
  const token = match[1].toLowerCase();
  const args = (match[2] || '').trim();
  for (const entry of all) {
    if (entry.cmd.toLowerCase() === token) {
      return { entry, token, args };
    }
    if (entry.aliases && entry.aliases.some((a) => a.toLowerCase() === token)) {
      return { entry, token, args };
    }
  }
  return null;
}
