export type AppLocale = 'zh-CN' | 'en-US';

const LOCALE_STORAGE_KEY = 'veloswarm_locale_pref';

function detectInitialLocale(): AppLocale {
  try {
    const stored = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (stored === 'zh-CN' || stored === 'en-US') return stored;
  } catch {
    // ignore storage errors
  }
  try {
    const nav = (typeof navigator !== 'undefined' ? navigator.language || '' : '').toLowerCase();
    if (nav.startsWith('en')) return 'en-US';
  } catch {
    // ignore
  }
  return 'zh-CN';
}

let currentLocale: AppLocale = detectInitialLocale();
const listeners = new Set<(locale: AppLocale) => void>();

export function getLocale(): AppLocale {
  return currentLocale;
}

export function setLocale(locale: AppLocale): void {
  if (locale === currentLocale) return;
  currentLocale = locale;
  try {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // ignore
  }
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = locale;
  }
  for (const fn of listeners) {
    try {
      fn(locale);
    } catch {
      // ignore listener error
    }
  }
}

export function onLocaleChange(fn: (locale: AppLocale) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const DICT_ZH = {
  // Primary 5 Navigation Entries
  'nav.fleet': '任务画布',
  'nav.chat': '对话',
  'nav.modelGateway': '模型路由',
  'nav.vault': '密码保险箱',
  'nav.history': '会话历史',

  // Extensions & Labs
  'ext.section': '扩展模块',
  'ext.center': '扩展中心',
  'ext.today': '今日工作台',
  'ext.proposals': '变更审阅',
  'ext.skills': '技能中心',
  'ext.gateways': 'IM 机器人连接',
  'ext.memory': '长期记忆',
  'ext.hub': '知识库连接器',
  'ext.workflows': '定时工作流',
  'ext.motionLab': '角色动效实验室',

  // Chrome & Global Actions
  'app.name': 'VeloSwarm',
  'app.tagline': '本地多 Agent 指挥台与零知识安全工作台',
  'app.workspaces': '工作区',
  'app.settings': '设置',
  'app.extensions': '扩展',
  'app.online': '已连接',
  'app.offline': '离线',
  'app.reconnecting': '重连中',
  'app.searchPlaceholder': '快速跳转或执行命令...',
  'app.privacyHide': '演示隐藏',
  'app.privacyLocked': '已隐藏私密项目',
  'app.newTask': '新建任务',
  'app.cancel': '取消',
  'app.confirm': '确认',
  'app.save': '保存',
  'app.close': '关闭',
  'app.retry': '重试',
  'app.skip': '跳过引导，直接进入工作台',
  'app.next': '下一步',
  'app.prev': '上一步',
  'app.finish': '进入工作台',

  // Onboarding (3-Step Commercial Flow)
  'ob.title': '欢迎使用 VeloSwarm',
  'ob.subtitle': '3 分钟完成本机环境自检，启动你的第一个多 Agent 协同任务',
  'ob.step1.title': '1. 环境自检',
  'ob.step1.desc': '自动检测本机已安装的 AI CLI、Git 与浏览器运行时，缺项提供一步修复指引。',
  'ob.step1.scanning': '正在扫描本机运行环境...',
  'ob.step1.rescan': '重新检测',
  'ob.step1.ready': '已就绪',
  'ob.step1.missing': '未检测到',
  'ob.step1.daemonOk': '本地守护进程在线',
  'ob.step1.daemonErr': '守护进程未连接，请重启应用',
  'ob.step1.agentsFound': '发现 {count} 个可用 Agent 引擎',
  'ob.step1.agentsNone': '未发现已登录的本地 CLI，可稍后在「模型路由」接入 API Key',
  'ob.step2.title': '2. 选择工作项目',
  'ob.step2.desc': '绑定一个本地代码目录，或一键创建内置示例项目立即体验。',
  'ob.step2.openLocal': '打开本地代码项目',
  'ob.step2.openLocalDesc': '选择本机已有的 Git 仓库或文件夹',
  'ob.step2.loadDemo': '加载内置示例项目',
  'ob.step2.loadDemoDesc': '在 ~/VeloSwarm-Demo 创建轻量 TypeScript 示例，零门槛体验',
  'ob.step2.creatingDemo': '正在创建示例项目...',
  'ob.step2.selected': '已就绪项目：{name}',
  'ob.step3.title': '3. 发起首个体验',
  'ob.step3.desc': '选一个最关心的场景直接开始，或跳过进入主工作台。',
  'ob.step3.arenaTitle': '多模型对比 (Arena)',
  'ob.step3.arenaDesc': '让 2 个引擎在隔离 Worktree 中并行实现同一需求并对比 Diff',
  'ob.step3.routerTitle': '接入本机 CLI 防 429',
  'ob.step3.routerDesc': '配置模型路由池并一键同步 Claude Code / Codex 客户端配置',
  'ob.step3.vaultTitle': '体验零知识密码箱',
  'ob.step3.vaultDesc': '启用本地加密密码库，让 Agent 盲填网页登录且不暴露明文',

  // Settings 5 Groups
  'settings.title': '应用设置',
  'settings.tab.general': '通用与语言',
  'settings.tab.appearance': '外观与主题',
  'settings.tab.models': '模型与环境',
  'settings.tab.extensions': '扩展中心',
  'settings.tab.about': '关于与诊断',
  'settings.lang.label': '界面语言',
  'settings.lang.desc': '实时切换中文与英文界面，默认跟随系统语言。',
  'settings.ext.desc': '默认精简模式仅展示 5 个核心工作台入口。按需开启扩展模块，随时可隐藏。',
  'settings.about.version': '当前版本',
  'settings.about.checkUpdate': '检查更新',
  'settings.about.exportDiag': '导出脱敏诊断包',
  'settings.about.exportDiagDesc': '自动剔除全部密钥、口令与本机私密路径，适合附在 GitHub Issue 中排查问题。',
  'settings.about.enterprise': '团队与企业授权（可选）',
  'settings.about.communityNote': 'VeloSwarm 个人单机版所有核心能力完整开放，无需激活码。',

  // Empty States & Error Recovery
  'empty.fleet.title': '开启你的第一个多 Agent 任务',
  'empty.fleet.desc': '派发异构专家并行调研、编码与验收，或在隔离 Worktree 中进行多模型对比。',
  'empty.fleet.cta': '新建协同任务',
  'empty.chat.title': '直接对话或一句话启动舰队',
  'empty.chat.desc': '支持单模型快速问答、本地工具执行，或直接下令组建多 Agent 协同任务。',
  'empty.router.title': '尚未配置模型路由通道',
  'empty.router.desc': '添加至少一个上游模型通道后，可自动获得 429/503 故障转移与本机 CLI 一键配置同步。',
  'empty.router.cta': '添加模型通道',
  'empty.vault.title': '创建你的零知识本地密码保险箱',
  'empty.vault.desc': '采用 AES-256-GCM 本地加密，Agent 仅能看到元数据，登录盲填全程不经过模型上下文。',
  'empty.vault.cta': '初始化密码保险箱',
  'empty.history.title': '暂无历史会话记录',
  'empty.history.desc': '开始对话或扫描本机 Claude Code / Codex / Antigravity 历史记录即可一键接管续跑。',
  'empty.history.cta': '扫描跨 Agent 历史',
  'err.daemonOffline.title': '本地守护进程未连接',
  'err.daemonOffline.desc': '请点击重试连接，或重启 VeloSwarm 桌面应用。',

  // Arena Report Export
  'arena.exportReport': '导出对比战报',
  'arena.exportPng': '下载 PNG 战报图',
  'arena.copyPng': '复制图片到剪贴板',
  'arena.copyMd': '复制 Markdown 战报',
  'arena.reportTitle': '多模型对比战报',
  'arena.winner': '胜出方案',
} as const;

export type I18nKey = keyof typeof DICT_ZH;

const DICT_EN: Record<I18nKey, string> = {
  // Primary 5 Navigation Entries
  'nav.fleet': 'Swarm',
  'nav.chat': 'Chat',
  'nav.modelGateway': 'Model Router',
  'nav.vault': 'Vault',
  'nav.history': 'History',

  // Extensions & Labs
  'ext.section': 'Extensions',
  'ext.center': 'Extensions',
  'ext.today': 'Today',
  'ext.proposals': 'Changes',
  'ext.skills': 'Skills',
  'ext.gateways': 'IM Bots',
  'ext.memory': 'Memory',
  'ext.hub': 'Knowledge Hub',
  'ext.workflows': 'Workflows',
  'ext.motionLab': 'Motion Lab',

  // Chrome & Global Actions
  'app.name': 'VeloSwarm',
  'app.tagline': 'Local Multi-Agent Command Center & Zero-Knowledge Workspace',
  'app.workspaces': 'Workspaces',
  'app.settings': 'Settings',
  'app.extensions': 'Extensions',
  'app.online': 'Online',
  'app.offline': 'Offline',
  'app.reconnecting': 'Reconnecting',
  'app.searchPlaceholder': 'Jump to view or run a command...',
  'app.privacyHide': 'Presentation Mode',
  'app.privacyLocked': 'Private Workspaces Hidden',
  'app.newTask': 'New Task',
  'app.cancel': 'Cancel',
  'app.confirm': 'Confirm',
  'app.save': 'Save',
  'app.close': 'Close',
  'app.retry': 'Retry',
  'app.skip': 'Skip setup and open workspace',
  'app.next': 'Next',
  'app.prev': 'Back',
  'app.finish': 'Open Workspace',

  // Onboarding
  'ob.title': 'Welcome to VeloSwarm',
  'ob.subtitle': 'Check your local setup and launch your first multi-agent workflow in under 3 minutes.',
  'ob.step1.title': '1. Environment Check',
  'ob.step1.desc': 'Scans installed Agent CLIs, Git, browser runtime, and local daemon health.',
  'ob.step1.scanning': 'Scanning local environment...',
  'ob.step1.rescan': 'Re-scan',
  'ob.step1.ready': 'Ready',
  'ob.step1.missing': 'Not detected',
  'ob.step1.daemonOk': 'Local daemon is online',
  'ob.step1.daemonErr': 'Daemon offline — restart VeloSwarm to recover',
  'ob.step1.agentsFound': '{count} runnable agent engine(s) detected',
  'ob.step1.agentsNone': 'No authenticated local CLI detected yet — add an API key in Model Router anytime.',
  'ob.step2.title': '2. Choose a Project',
  'ob.step2.desc': 'Open a local repository or create a built-in sandbox project to explore safely.',
  'ob.step2.openLocal': 'Open Local Repository',
  'ob.step2.openLocalDesc': 'Bind an existing Git repo or project folder on disk',
  'ob.step2.loadDemo': 'Load Built-in Sandbox Demo',
  'ob.step2.loadDemoDesc': 'Creates a clean TypeScript sample at ~/VeloSwarm-Demo',
  'ob.step2.creatingDemo': 'Creating demo workspace...',
  'ob.step2.selected': 'Ready project: {name}',
  'ob.step3.title': '3. Launch Your First Flow',
  'ob.step3.desc': 'Pick a quick-start scenario or skip straight into the Swarm canvas.',
  'ob.step3.arenaTitle': 'Model Arena Diff',
  'ob.step3.arenaDesc': 'Run 2 engines in isolated Git worktrees and compare side-by-side diffs',
  'ob.step3.routerTitle': 'CLI Router & 429 Failover',
  'ob.step3.routerDesc': 'Configure pooled API channels and sync Claude Code / Codex in one click',
  'ob.step3.vaultTitle': 'Zero-Knowledge Vault',
  'ob.step3.vaultDesc': 'Set up local AES-256-GCM credentials for domain-verified blind autofill',

  // Settings 5 Groups
  'settings.title': 'Settings',
  'settings.tab.general': 'General & Language',
  'settings.tab.appearance': 'Appearance',
  'settings.tab.models': 'Models & Runtime',
  'settings.tab.extensions': 'Extensions & Labs',
  'settings.tab.about': 'About & Diagnostics',
  'settings.lang.label': 'Interface Language',
  'settings.lang.desc': 'Switch between Chinese and English immediately (defaults to system language).',
  'settings.ext.desc': 'Clean mode shows 5 core workspaces. Toggle optional modules on or off anytime.',
  'settings.about.version': 'Version',
  'settings.about.checkUpdate': 'Check for Updates',
  'settings.about.exportDiag': 'Export Redacted Diagnostics',
  'settings.about.exportDiagDesc': 'Strips all API keys, tokens, passwords, and private paths for safe issue reporting.',
  'settings.about.enterprise': 'Team & Enterprise License (Optional)',
  'settings.about.communityNote': 'All local single-user features are fully unlocked in VeloSwarm Community.',

  // Empty States & Error Recovery
  'empty.fleet.title': 'Start Your First Multi-Agent Run',
  'empty.fleet.desc': 'Dispatch specialist agents in parallel or compare models inside isolated Git worktrees.',
  'empty.fleet.cta': 'New Swarm Task',
  'empty.chat.title': 'Chat Directly or Launch a Swarm',
  'empty.chat.desc': 'Run quick Q&A, local tools, or ask the assistant to spin up a multi-agent team.',
  'empty.router.title': 'No Model Channels Configured',
  'empty.router.desc': 'Add an upstream model channel to enable automatic 429/503 failover and CLI sync.',
  'empty.router.cta': 'Add Channel',
  'empty.vault.title': 'Create Your Zero-Knowledge Vault',
  'empty.vault.desc': 'AES-256-GCM local encryption keeps secrets out of model prompts during browser login.',
  'empty.vault.cta': 'Initialize Vault',
  'empty.history.title': 'No Sessions Yet',
  'empty.history.desc': 'Start a conversation or scan local Claude Code / Codex / Antigravity sessions to resume.',
  'empty.history.cta': 'Scan Cross-Agent History',
  'err.daemonOffline.title': 'Local Daemon Disconnected',
  'err.daemonOffline.desc': 'Retry the connection or relaunch the VeloSwarm desktop app.',

  // Arena Report Export
  'arena.exportReport': 'Export Arena Report',
  'arena.exportPng': 'Download PNG Card',
  'arena.copyPng': 'Copy Image',
  'arena.copyMd': 'Copy Markdown',
  'arena.reportTitle': 'Model Arena Report',
  'arena.winner': 'Winner',
};

export function t(key: I18nKey, params?: Record<string, string | number>): string {
  const table = currentLocale === 'en-US' ? DICT_EN : DICT_ZH;
  let text: string = table[key] ?? DICT_ZH[key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
    }
  }
  return text;
}
