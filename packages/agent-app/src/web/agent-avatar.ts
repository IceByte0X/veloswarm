import type {
  AgentRolePreset,
  DiscoveredAgentInfo,
  FleetRun,
  FleetWorker,
  FleetWorkerStatus,
  SwarmEngineMode,
} from '@synapse/shared-protocol';
import { botStageDirector } from './bot-stage';
import { el, replaceContent } from './dom';

const SVG_NS = 'http://www.w3.org/2000/svg';

export type AgentMood =
  | 'working'
  | 'thinking'
  | 'monitoring'
  | 'needs_you'
  | 'done'
  | 'failed'
  | 'blocked'
  | 'queued'
  | 'dozing'
  | 'sending'
  | 'receiving'
  | 'critiquing'
  | 'synthesizing'
  | 'idle';

export interface AgentMoodCatalogItem {
  mood: AgentMood;
  label: string;
  short: string;
  desc: string;
}

export const AGENT_MOOD_CATALOG: readonly AgentMoodCatalogItem[] = [
  { mood: 'idle', label: '在线待命', short: '待命', desc: '极简无眼纯剪影 · 轻柔零重力呼吸' },
  { mood: 'dozing', label: '摸鱼打盹', short: '打盹', desc: '慵懒慢呼吸 · 飘出像素 Z · 悬停秒醒' },
  { mood: 'thinking', label: '深度推演', short: '思考', desc: '后仰沉思 · 眨出小眼仰望 · 彩色气泡上升' },
  { mood: 'working', label: '全速执行', short: '执行', desc: '三拍爆发节奏 · 非对称推进与专属特效' },
  { mood: 'needs_you', label: '待你确认', short: '确认', desc: '等待人类回复或审批' },
  { mood: 'blocked', label: '等待依赖', short: '阻塞', desc: '焦虑踱步 · 眼神锁定上游节点 · 像素沙漏' },
  { mood: 'sending', label: '传球派发', short: '传球', desc: '前倾投掷后坐力 · 发射协作光弧' },
  { mood: 'receiving', label: '接球入账', short: '接球', desc: '接球压扁蓄力 · 弹性回弹点头 · 接收涟漪' },
  { mood: 'critiquing', label: '交叉互评', short: '互评', desc: '锐利前探凝视 · 蓝橙双色火花对撞' },
  { mood: 'monitoring', label: '哨兵巡航', short: '哨兵', desc: '低耗巡航漂浮 · 雷达声呐涟漪扩散' },
  { mood: 'failed', label: '遇到异常', short: '报错', desc: '受惊颤抖 · 11°眩晕歪头 · 墨水烟/故障噪点' },
  { mood: 'done', label: '任务达成', short: '胜利', desc: '迪士尼压扁起跳 · 彩纸礼花 · 笑眼 ^ ^' },
  { mood: 'synthesizing', label: '全局汇总', short: '汇总', desc: '悬浮升空 · 收敛光流汇聚 · 指挥光环' },
];

export interface AgentBrandStyle {
  id: string;
  label: string;
  short: string;
  accent: string;
  crest: 'orbit' | 'star' | 'hex' | 'wave' | 'diamond' | 'chevron' | 'halo' | 'grid';
}

export type AgentBrandVisual = AgentBrandStyle;

export type RolePresetIconId =
  | 'star'
  | 'layout'
  | 'server'
  | 'shield'
  | 'check'
  | 'spark'
  | 'compass'
  | 'bot';

export interface RolePresetVisual {
  id: AgentRolePreset;
  label: string;
  short: string;
  color: string;
  ring: string;
  icon: RolePresetIconId;
}

export const ROLE_PRESET_META: Record<AgentRolePreset, RolePresetVisual> = {
  commander: {
    id: 'commander',
    label: '总指挥',
    short: '指挥',
    color: '#d97706',
    ring: '#f59e0b',
    icon: 'star',
  },
  frontend: {
    id: 'frontend',
    label: '前端开发',
    short: '前端',
    color: '#0284c7',
    ring: '#38bdf8',
    icon: 'layout',
  },
  backend: {
    id: 'backend',
    label: '后端开发',
    short: '后端',
    color: '#4f46e5',
    ring: '#818cf8',
    icon: 'server',
  },
  qa: {
    id: 'qa',
    label: '独立测试 QA',
    short: '测试',
    color: '#ea580c',
    ring: '#fb923c',
    icon: 'shield',
  },
  reviewer: {
    id: 'reviewer',
    label: '验收合规',
    short: '验收',
    color: '#059669',
    ring: '#34d399',
    icon: 'check',
  },
  ops: {
    id: 'ops',
    label: '运营与内容',
    short: '运营',
    color: '#e11d48',
    ring: '#fb7185',
    icon: 'spark',
  },
  architect: {
    id: 'architect',
    label: '架构师',
    short: '架构',
    color: '#7c3aed',
    ring: '#a78bfa',
    icon: 'compass',
  },
  custom: {
    id: 'custom',
    label: '自定义角色',
    short: '专职',
    color: '#64748b',
    ring: '#94a3b8',
    icon: 'bot',
  },
};

export const ROLE_PRESET_LIST: RolePresetVisual[] = [
  ROLE_PRESET_META.commander,
  ROLE_PRESET_META.frontend,
  ROLE_PRESET_META.backend,
  ROLE_PRESET_META.qa,
  ROLE_PRESET_META.reviewer,
  ROLE_PRESET_META.ops,
  ROLE_PRESET_META.architect,
  ROLE_PRESET_META.custom,
];

export function getRolePresetVisual(preset?: AgentRolePreset): RolePresetVisual {
  if (preset && preset in ROLE_PRESET_META) {
    return ROLE_PRESET_META[preset];
  }
  return ROLE_PRESET_META.custom;
}

export function inferRolePreset(
  role?: string,
  title?: string,
  isCoordinator?: boolean
): AgentRolePreset {
  if (isCoordinator) return 'commander';

  const normalizedRole = (role || '').trim().toLowerCase();
  if (normalizedRole && normalizedRole in ROLE_PRESET_META) {
    return normalizedRole as AgentRolePreset;
  }

  const hay = `${role || ''} ${title || ''}`.trim().toLowerCase();
  if (!hay) return 'custom';

  if (/(总指挥|指挥|统筹|协调|coordinator|commander|orchestrator|\blead\b|leader|captain)/i.test(hay)) {
    return 'commander';
  }
  if (/(测试|质检|回归|验证|\bqa\b|\btest\b|testing|tester|playwright|cypress|e2e|selenium)/i.test(hay)) {
    return 'qa';
  }
  if (/(验收|评审|审查|合规|审计|风控|review|reviewer|audit|compliance|gatekeeper|security)/i.test(hay)) {
    return 'reviewer';
  }
  if (/(架构|靶场|蓝图|系统设计|architect|architecture|system\s*design|principal)/i.test(hay)) {
    return 'architect';
  }
  if (/(前端|界面|交互|视觉|样式|页面|frontend|front-end|\bui\b|\bux\b|css|react|vue|svelte|deck|canvas)/i.test(hay)) {
    return 'frontend';
  }
  if (/(后端|服务|接口|引擎|数据库|守护|backend|back-end|\bapi\b|server|daemon|infra|database|sql)/i.test(hay)) {
    return 'backend';
  }
  if (/(运营|自媒体|待办|内容|写作|文案|选题|推广|发布|营销|编辑|\bops\b|devops|content|writer|editor|growth|marketing|media)/i.test(hay)) {
    return 'ops';
  }

  return 'custom';
}

const EXTRACTED_LOGO_IDS = new Set([
  'agy',
  'claude',
  'gpt',
  'codex',
  'qwen',
  'teleagent',
  'workbuddy',
  'codebuddy',
  'zcode',
  'cursor',
  'opencode',
  'trae',
  'qoder',
  'kimi',
  'doubao',
  'yuanbao',
  'deepseek',
  'copilot',
  'grok',
  'minimax',
  'openclaw',
  'goose',
  'cline',
  'devin',
  'hermes',
  'pi',
  'kilocode',
  'glm',
  'roo-code',
  'gemini',
  'ollama',
  'aider',
  'muse',
  'windsurf',
  'manus',
  'dify',
  'coze',
  'n8n',
  'v0',
  'bolt',
  'lovable',
  'replit',
  'langchain',
  'crewai',
  'qianfan',
  'bailian',
]);

const ENGINE_LOGO_ALIASES: Record<string, string> = {
  antigravity: 'agy',
  'claude-code': 'claude',
  claudecode: 'claude',
  chatgpt: 'gpt',
  openai: 'gpt',
  qianwen: 'qwen',
  tongyi: 'qwen',
  'tele-agent': 'teleagent',
  'work-buddy': 'workbuddy',
  'code-buddy': 'codebuddy',
  'z-code': 'zcode',
  'trae-cn': 'trae',
  'trae-solo': 'trae',
  roocode: 'roo-code',
  'roo': 'roo-code',
  'kilo-code': 'kilocode',
  'kilo': 'kilocode',
  'gemini-cli': 'gemini',
  'cline-cli': 'cline',
  'bolt.new': 'bolt',
  langgraph: 'langchain',
  zhipu: 'glm',
  chatglm: 'glm',
  wenxin: 'qianfan',
  aionclaw: 'openclaw',
};

export interface ShowcaseAgentGroup {
  title: string;
  ids: readonly string[];
}

export const SHOWCASE_AGENT_GROUPS: readonly ShowcaseAgentGroup[] = [
  {
    title: '核心主力与国产旗舰',
    ids: ['agy', 'claude', 'teleagent', 'qwen', 'deepseek', 'kimi', 'doubao', 'yuanbao', 'glm', 'minimax', 'qianfan', 'bailian'],
  },
  {
    title: '编程 Agent (Coding)',
    ids: ['cursor', 'codex', 'opencode', 'trae', 'qoder', 'windsurf', 'devin', 'copilot', 'cline', 'aider', 'pi', 'kilocode', 'zcode', 'roo-code'],
  },
  {
    title: '通用桌面与本地引擎',
    ids: ['gpt', 'gemini', 'grok', 'manus', 'workbuddy', 'codebuddy', 'ollama', 'hermes', 'muse', 'openclaw', 'goose'],
  },
  {
    title: '建站 · 低代码 · 框架',
    ids: ['dify', 'coze', 'n8n', 'lovable', 'bolt', 'v0', 'replit', 'langchain', 'crewai'],
  },
];

export function getAgentLogoSrc(engineMode: SwarmEngineMode): string | null {
  const raw = String(engineMode || '').trim().toLowerCase();
  if (!raw) return null;
  const canonical = ENGINE_LOGO_ALIASES[raw] || raw;
  if (EXTRACTED_LOGO_IDS.has(canonical)) {
    return `./assets/agent-logos/${canonical}.png`;
  }
  return null;
}

const BUILTIN_BRANDS: Record<string, AgentBrandStyle> = {
  agy: { id: 'agy', label: 'Antigravity', short: 'AGY', accent: '#4285f4', crest: 'orbit' },
  claude: { id: 'claude', label: 'Claude Code', short: 'CLAUDE', accent: '#d97757', crest: 'star' },
  codex: { id: 'codex', label: 'Codex', short: 'CODEX', accent: '#10a37f', crest: 'hex' },
  gpt: { id: 'gpt', label: 'ChatGPT / GPT', short: 'GPT', accent: '#10a37f', crest: 'hex' },
  deepseek: { id: 'deepseek', label: 'DeepSeek', short: 'DEEPSEEK', accent: '#2563eb', crest: 'wave' },
  teleagent: { id: 'teleagent', label: 'TeleAgent (中国电信)', short: 'TELE', accent: '#06b6d4', crest: 'wave' },
  qwen: { id: 'qwen', label: '通义千问', short: 'QWEN', accent: '#7c3aed', crest: 'diamond' },
  cursor: { id: 'cursor', label: 'Cursor', short: 'CURSOR', accent: '#4f46e5', crest: 'chevron' },
  workbuddy: { id: 'workbuddy', label: 'WorkBuddy', short: 'WORKBUDDY', accent: '#00cd8c', crest: 'halo' },
  codebuddy: { id: 'codebuddy', label: 'CodeBuddy', short: 'CODEBUDDY', accent: '#5b52f6', crest: 'halo' },
  zcode: { id: 'zcode', label: 'ZCode', short: 'ZCODE', accent: '#0d9488', crest: 'grid' },
  opencode: { id: 'opencode', label: 'OpenCode', short: 'OPENCODE', accent: '#d97706', crest: 'chevron' },
  kimi: { id: 'kimi', label: 'Kimi', short: 'KIMI', accent: '#0284c7', crest: 'orbit' },
  doubao: { id: 'doubao', label: '豆包', short: 'DOUBAO', accent: '#3b82f6', crest: 'halo' },
  yuanbao: { id: 'yuanbao', label: '腾讯元宝', short: 'YUANBAO', accent: '#10b981', crest: 'star' },
  gemini: { id: 'gemini', label: 'Gemini CLI', short: 'GEMINI', accent: '#3b82f6', crest: 'star' },
  grok: { id: 'grok', label: 'Grok', short: 'GROK', accent: '#334155', crest: 'orbit' },
  copilot: { id: 'copilot', label: 'GitHub Copilot', short: 'COPILOT', accent: '#2563eb', crest: 'halo' },
  pi: { id: 'pi', label: 'Pi Coding Agent', short: 'PI', accent: '#6366f1', crest: 'grid' },
  kilocode: { id: 'kilocode', label: 'Kilo Code', short: 'KILO', accent: '#eab308', crest: 'diamond' },
  trae: { id: 'trae', label: 'TRAE', short: 'TRAE', accent: '#10b981', crest: 'chevron' },
  qoder: { id: 'qoder', label: 'Qoder', short: 'QODER', accent: '#22c55e', crest: 'star' },
  openclaw: { id: 'openclaw', label: 'OpenClaw', short: 'CLAW', accent: '#ef4444', crest: 'wave' },
  minimax: { id: 'minimax', label: 'MiniMax', short: 'MINIMAX', accent: '#ec4899', crest: 'halo' },
  hermes: { id: 'hermes', label: 'Hermes Agent', short: 'HERMES', accent: '#94a3b8', crest: 'orbit' },
  muse: { id: 'muse', label: 'Muse', short: 'MUSE', accent: '#8b5cf6', crest: 'star' },
  goose: { id: 'goose', label: 'Goose', short: 'GOOSE', accent: '#14b8a6', crest: 'halo' },
  ollama: { id: 'ollama', label: 'Ollama', short: 'OLLAMA', accent: '#64748b', crest: 'halo' },
  aider: { id: 'aider', label: 'Aider', short: 'AIDER', accent: '#16a34a', crest: 'grid' },
  cline: { id: 'cline', label: 'Cline', short: 'CLINE', accent: '#ec4899', crest: 'diamond' },
  devin: { id: 'devin', label: 'Devin', short: 'DEVIN', accent: '#10b981', crest: 'hex' },
  glm: { id: 'glm', label: '智谱 GLM', short: 'GLM', accent: '#3b82f6', crest: 'diamond' },
  'roo-code': { id: 'roo-code', label: 'Roo Code', short: 'ROO', accent: '#6366f1', crest: 'chevron' },
  windsurf: { id: 'windsurf', label: 'Windsurf', short: 'WINDSURF', accent: '#06b6d4', crest: 'wave' },
  manus: { id: 'manus', label: 'Manus AI', short: 'MANUS', accent: '#475569', crest: 'star' },
  dify: { id: 'dify', label: 'Dify', short: 'DIFY', accent: '#1d4ed8', crest: 'grid' },
  coze: { id: 'coze', label: 'Coze 扣子', short: 'COZE', accent: '#4f46e5', crest: 'wave' },
  n8n: { id: 'n8n', label: 'n8n', short: 'N8N', accent: '#f43f5e', crest: 'orbit' },
  v0: { id: 'v0', label: 'Vercel v0', short: 'V0', accent: '#334155', crest: 'chevron' },
  bolt: { id: 'bolt', label: 'Bolt.new', short: 'BOLT', accent: '#38bdf8', crest: 'star' },
  lovable: { id: 'lovable', label: 'Lovable', short: 'LOVABLE', accent: '#ec4899', crest: 'halo' },
  replit: { id: 'replit', label: 'Replit Agent', short: 'REPLIT', accent: '#f97316', crest: 'grid' },
  langchain: { id: 'langchain', label: 'LangChain', short: 'LANGCHAIN', accent: '#38bdf8', crest: 'wave' },
  crewai: { id: 'crewai', label: 'CrewAI', short: 'CREWAI', accent: '#991b1b', crest: 'orbit' },
  qianfan: { id: 'qianfan', label: '百度千帆', short: 'QIANFAN', accent: '#2563eb', crest: 'hex' },
  bailian: { id: 'bailian', label: '阿里百炼', short: 'BAILIAN', accent: '#6366f1', crest: 'hex' },
  api: { id: 'api', label: 'API Model', short: 'API', accent: '#64748b', crest: 'orbit' },
};

export function getAgentBrand(
  engineMode: SwarmEngineMode,
  discovered?: DiscoveredAgentInfo[]
): AgentBrandStyle {
  const key = String(engineMode || 'api').toLowerCase();
  const found = discovered?.find((a) => a.id.toLowerCase() === key);
  const builtin = BUILTIN_BRANDS[key];
  if (builtin) {
    return {
      ...builtin,
      label: found?.name || builtin.label,
      accent: found?.accentColor || builtin.accent,
    };
  }
  return {
    id: key,
    label: found?.name || key.toUpperCase(),
    short: key.slice(0, 8).toUpperCase(),
    accent: found?.accentColor || '#6366f1',
    crest: 'orbit',
  };
}

export function resolveAgentMood(worker: Pick<FleetWorker, 'status' | 'lastThinking' | 'lastDelta'>): AgentMood {
  if (worker.status === 'working') {
    if (worker.lastThinking && (!worker.lastDelta || worker.lastDelta.trim().length < 8)) {
      return 'thinking';
    }
    return 'working';
  }
  if (worker.status === 'monitoring') return 'monitoring';
  if (worker.status === 'needs_you') return 'needs_you';
  if (worker.status === 'done') return 'done';
  if (worker.status === 'failed' || worker.status === 'aborted') return 'failed';
  if (worker.status === 'blocked') return 'blocked';
  if (worker.status === 'queued') return 'queued';
  return 'idle';
}

export function moodLabel(mood: AgentMood): string {
  switch (mood) {
    case 'working':
      return '全速执行中';
    case 'thinking':
      return '深度推演中';
    case 'monitoring':
      return '哨兵巡航中';
    case 'needs_you':
      return '等待你的确认';
    case 'done':
      return '任务已达成';
    case 'failed':
      return '遇到异常';
    case 'blocked':
      return '等待前置依赖';
    case 'queued':
      return '队列待命';
    case 'dozing':
      return '摸鱼打盹中';
    case 'sending':
      return '传球派发中';
    case 'receiving':
      return '接球入账中';
    case 'critiquing':
      return '交叉互评中';
    case 'synthesizing':
      return '全局汇总中';
    default:
      return '在线待命';
  }
}

function moodToAnimStateClass(mood: AgentMood): string {
  switch (mood) {
    case 'working':
    case 'monitoring':
    case 'sending':
    case 'receiving':
    case 'critiquing':
    case 'synthesizing':
      return 'is-working';
    case 'thinking':
      return 'is-thinking';
    case 'needs_you':
    case 'blocked':
      return 'is-needs-you';
    case 'done':
      return 'is-done';
    case 'failed':
      return 'is-error';
    default:
      return 'is-idle';
  }
}

// ---------------------------------------------------------------------------
// Pure DOM SVG Builders (createElementNS only, zero raw HTML injection)
// ---------------------------------------------------------------------------

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number>
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
  }
  return node;
}

export function renderRolePresetIcon(icon: RolePresetIconId, size = 12): SVGSVGElement {
  const svg = svgEl('svg', {
    viewBox: '0 0 16 16',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 1.65,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  });

  switch (icon) {
    case 'star':
      svg.appendChild(
        svgEl('path', {
          d: 'M8 1.9l1.82 3.68 4.06.59-2.94 2.86.69 4.05L8 11.17l-3.63 1.91.69-4.05-2.94-2.86 4.06-.59L8 1.9z',
          fill: 'currentColor',
          stroke: 'none',
        })
      );
      break;
    case 'layout':
      svg.appendChild(svgEl('rect', { x: 2.2, y: 2.6, width: 11.6, height: 10.8, rx: 2 }));
      svg.appendChild(svgEl('line', { x1: 2.2, y1: 6.2, x2: 13.8, y2: 6.2 }));
      svg.appendChild(svgEl('line', { x1: 6.6, y1: 6.2, x2: 6.6, y2: 13.4 }));
      break;
    case 'server':
      svg.appendChild(svgEl('rect', { x: 2.2, y: 2.4, width: 11.6, height: 4.5, rx: 1.4 }));
      svg.appendChild(svgEl('rect', { x: 2.2, y: 9.1, width: 11.6, height: 4.5, rx: 1.4 }));
      svg.appendChild(svgEl('circle', { cx: 4.8, cy: 4.65, r: 0.75, fill: 'currentColor', stroke: 'none' }));
      svg.appendChild(svgEl('circle', { cx: 4.8, cy: 11.35, r: 0.75, fill: 'currentColor', stroke: 'none' }));
      break;
    case 'shield':
      svg.appendChild(
        svgEl('path', {
          d: 'M8 2.1L13.1 4v3.8c0 3.1-2.2 5.3-5.1 6.2-2.9-.9-5.1-3.1-5.1-6.2V4L8 2.1z',
        })
      );
      svg.appendChild(svgEl('path', { d: 'M5.8 8.1l1.5 1.5 3-3.1' }));
      break;
    case 'check':
      svg.appendChild(svgEl('circle', { cx: 8, cy: 8, r: 5.7 }));
      svg.appendChild(svgEl('path', { d: 'M5.4 8.2l1.8 1.8 3.5-3.8' }));
      break;
    case 'spark':
      svg.appendChild(
        svgEl('path', {
          d: 'M8 1.8l1.55 4.65L14.2 8l-4.65 1.55L8 14.2l-1.55-4.65L1.8 8l4.65-1.55L8 1.8z',
          fill: 'currentColor',
          stroke: 'none',
        })
      );
      break;
    case 'compass':
      svg.appendChild(svgEl('circle', { cx: 8, cy: 8, r: 5.7 }));
      svg.appendChild(
        svgEl('polygon', {
          points: '10.6,5.4 9.1,9.1 5.4,10.6 6.9,6.9',
          fill: 'currentColor',
          stroke: 'none',
        })
      );
      break;
    default:
      svg.appendChild(svgEl('rect', { x: 2.8, y: 4.6, width: 10.4, height: 8.2, rx: 2.4 }));
      svg.appendChild(svgEl('line', { x1: 8, y1: 2.2, x2: 8, y2: 4.6 }));
      svg.appendChild(svgEl('circle', { cx: 6.1, cy: 8.7, r: 0.9, fill: 'currentColor', stroke: 'none' }));
      svg.appendChild(svgEl('circle', { cx: 9.9, cy: 8.7, r: 0.9, fill: 'currentColor', stroke: 'none' }));
      break;
  }

  return svg;
}

export function renderAgentBrandSvg(
  engineMode: SwarmEngineMode,
  discovered?: DiscoveredAgentInfo[],
  size?: number
): SVGSVGElement {
  const brand = getAgentBrand(engineMode, discovered);
  const key = brand.id.toLowerCase();
  const accent = brand.accent;

  const svg = svgEl('svg', {
    viewBox: '0 0 32 32',
    ...(size ? { width: size, height: size } : {}),
    fill: 'none',
    'aria-hidden': 'true',
  });
  svg.classList.add('agent-logo-svg');

  switch (key) {
    case 'cursor': {
      // Crisp isometric facet arrow emblem
      svg.appendChild(
        svgEl('polygon', {
          points: '16,3 27.5,9.6 27.5,22.4 16,29 4.5,22.4 4.5,9.6',
          fill: accent,
          'fill-opacity': '0.16',
          stroke: accent,
          'stroke-width': 1.7,
          'stroke-linejoin': 'round',
        })
      );
      svg.appendChild(
        svgEl('polygon', {
          points: '11.2,9.4 23.2,15.6 16.7,17.4 14.3,23.6',
          fill: accent,
        })
      );
      break;
    }
    case 'deepseek': {
      // Crisp ocean-wave fin emblem
      svg.appendChild(
        svgEl('path', {
          d: 'M5.5 18.6c2.2-6.2 7.2-10.4 13.7-10.4 3.4 0 6.1 1.3 7.8 3.6-2.8-.2-5.1.8-6.7 2.8 2.4.3 4.3 1.5 5.4 3.4-2.7 3.6-7.1 5.8-12 5.8-3.8 0-6.6-1.9-8.2-5.2z',
          fill: accent,
          'fill-opacity': '0.92',
        })
      );
      svg.appendChild(
        svgEl('circle', {
          cx: 13.8,
          cy: 14.3,
          r: 1.5,
          fill: '#ffffff',
        })
      );
      svg.appendChild(
        svgEl('path', {
          d: 'M7.5 23.5c3.2 1.8 8.3 2.2 13.6.3',
          stroke: '#60a5fa',
          'stroke-width': 1.8,
          'stroke-linecap': 'round',
        })
      );
      break;
    }
    case 'opencode': {
      // Crisp angled code brackets + core spark
      svg.appendChild(
        svgEl('rect', {
          x: 3.5,
          y: 4.5,
          width: 25,
          height: 23,
          rx: 6.5,
          fill: accent,
          'fill-opacity': '0.15',
          stroke: accent,
          'stroke-width': 1.8,
        })
      );
      svg.appendChild(
        svgEl('path', {
          d: 'M12.4 11.4L7.8 16l4.6 4.6M19.6 11.4L24.2 16l-4.6 4.6',
          stroke: accent,
          'stroke-width': 2.2,
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
        })
      );
      svg.appendChild(
        svgEl('line', {
          x1: 17.4,
          y1: 10.6,
          x2: 14.6,
          y2: 21.4,
          stroke: '#fbbf24',
          'stroke-width': 2,
          'stroke-linecap': 'round',
        })
      );
      break;
    }
    case 'gemini': {
      // Crisp 4-point luminous Gemini diamond star
      svg.appendChild(
        svgEl('path', {
          d: 'M16 3.2C17.9 10.8 21.2 14.1 28.8 16 21.2 17.9 17.9 21.2 16 28.8 14.1 21.2 10.8 17.9 3.2 16 10.8 14.1 14.1 10.8 16 3.2z',
          fill: accent,
        })
      );
      svg.appendChild(
        svgEl('path', {
          d: 'M16 8.2C17 12.2 19.8 15 23.8 16 19.8 17 17 19.8 16 23.8 15 19.8 12.2 17 8.2 16 12.2 15 15 12.2 16 8.2z',
          fill: '#93c5fd',
          'fill-opacity': '0.75',
        })
      );
      break;
    }
    case 'kimi': {
      // Crisp orbital crescent + luminous dot
      svg.appendChild(
        svgEl('path', {
          d: 'M21.8 6.4a10.6 10.6 0 1 0 3.8 14.5 8.2 8.2 0 1 1-3.8-14.5z',
          fill: accent,
        })
      );
      svg.appendChild(svgEl('circle', { cx: 22.8, cy: 10.6, r: 2.8, fill: '#38bdf8' }));
      break;
    }
    case 'copilot': {
      // Crisp twin-visor goggle emblem
      svg.appendChild(
        svgEl('path', {
          d: 'M5.2 16.8c0-5.4 4.7-9.6 10.8-9.6s10.8 4.2 10.8 9.6v2.2c0 2.6-2.1 4.6-4.7 4.6H9.9c-2.6 0-4.7-2-4.7-4.6v-2.2z',
          fill: accent,
          'fill-opacity': '0.18',
          stroke: accent,
          'stroke-width': 1.9,
        })
      );
      svg.appendChild(svgEl('rect', { x: 8.6, y: 14.1, width: 5.8, height: 5.8, rx: 2.2, fill: accent }));
      svg.appendChild(svgEl('rect', { x: 17.6, y: 14.1, width: 5.8, height: 5.8, rx: 2.2, fill: accent }));
      break;
    }
    case 'grok': {
      // Crisp diagonal slash through ring
      svg.appendChild(
        svgEl('circle', {
          cx: 16,
          cy: 16,
          r: 10.2,
          stroke: accent,
          'stroke-width': 2.6,
        })
      );
      svg.appendChild(
        svgEl('line', {
          x1: 7.4,
          y1: 24.6,
          x2: 24.6,
          y2: 7.4,
          stroke: accent,
          'stroke-width': 2.8,
          'stroke-linecap': 'round',
        })
      );
      break;
    }
    case 'pi': {
      // Crisp geometric Pi emblem
      svg.appendChild(
        svgEl('rect', {
          x: 4,
          y: 4,
          width: 24,
          height: 24,
          rx: 7,
          fill: accent,
          'fill-opacity': '0.16',
          stroke: accent,
          'stroke-width': 1.7,
        })
      );
      svg.appendChild(
        svgEl('path', {
          d: 'M9.2 11.4h13.6M13.2 11.4v10.2M19.4 11.4v7.9c0 1.4.8 2.2 2.2 2.2',
          stroke: accent,
          'stroke-width': 2.3,
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
        })
      );
      break;
    }
    case 'kilocode': {
      // Crisp prism lightning diamond
      svg.appendChild(
        svgEl('polygon', {
          points: '16,3.2 28.2,16 16,28.8 3.8,16',
          fill: accent,
          'fill-opacity': '0.18',
          stroke: accent,
          'stroke-width': 1.9,
          'stroke-linejoin': 'round',
        })
      );
      svg.appendChild(
        svgEl('polygon', {
          points: '17.4,8.6 11.2,17.1 15.8,17.1 14.4,23.4 20.8,14.9 16.2,14.9',
          fill: accent,
        })
      );
      break;
    }
    case 'ollama': {
      // Crisp minimalist llama silhouette
      svg.appendChild(
        svgEl('path', {
          d: 'M11.6 6.2c1.1 0 2 1.3 2 3v3.1h4.8V9.2c0-1.7.9-3 2-3s2 1.3 2 3v5.4c1.5 1.3 2.4 3.2 2.4 5.4 0 3.7-3.4 6.2-8.8 6.2s-8.8-2.5-8.8-6.2c0-2.2.9-4.1 2.4-5.4V9.2c0-1.7.9-3 2-3z',
          fill: accent,
          'fill-opacity': '0.2',
          stroke: accent,
          'stroke-width': 1.8,
          'stroke-linejoin': 'round',
        })
      );
      svg.appendChild(svgEl('circle', { cx: 13.1, cy: 18.2, r: 1.3, fill: accent }));
      svg.appendChild(svgEl('circle', { cx: 18.9, cy: 18.2, r: 1.3, fill: accent }));
      svg.appendChild(svgEl('path', { d: 'M14.5 21.4h3', stroke: accent, 'stroke-width': 1.6, 'stroke-linecap': 'round' }));
      break;
    }
    case 'api': {
      // Crisp neural API node cluster
      svg.appendChild(svgEl('circle', { cx: 16, cy: 16, r: 4.1, fill: accent }));
      svg.appendChild(svgEl('circle', { cx: 7.5, cy: 10.5, r: 2.3, fill: accent, 'fill-opacity': '0.78' }));
      svg.appendChild(svgEl('circle', { cx: 24.5, cy: 10.5, r: 2.3, fill: accent, 'fill-opacity': '0.78' }));
      svg.appendChild(svgEl('circle', { cx: 16, cy: 25.8, r: 2.3, fill: accent, 'fill-opacity': '0.78' }));
      svg.appendChild(
        svgEl('path', {
          d: 'M9.5 11.8L12.6 13.8M22.5 11.8L19.4 13.8M16 20.1V23.5',
          stroke: accent,
          'stroke-width': 1.8,
          'stroke-linecap': 'round',
        })
      );
      break;
    }
    default: {
      // Crisp generic brand crest fallback (also used if an extracted PNG fails to load)
      renderCrestFallback(svg, brand.crest, accent);
      break;
    }
  }

  return svg;
}

function renderCrestFallback(
  svg: SVGSVGElement,
  crest: AgentBrandStyle['crest'],
  accent: string
): void {
  svg.appendChild(
    svgEl('circle', {
      cx: 16,
      cy: 16,
      r: 12.2,
      fill: accent,
      'fill-opacity': '0.15',
      stroke: accent,
      'stroke-width': 1.7,
    })
  );

  switch (crest) {
    case 'star':
      svg.appendChild(
        svgEl('path', {
          d: 'M16 7.5l2.3 6.2 6.2 2.3-6.2 2.3L16 24.5l-2.3-6.2-6.2-2.3 6.2-2.3L16 7.5z',
          fill: accent,
        })
      );
      break;
    case 'hex':
      svg.appendChild(
        svgEl('polygon', {
          points: '16,8.2 22.8,12.1 22.8,19.9 16,23.8 9.2,19.9 9.2,12.1',
          fill: accent,
          'fill-opacity': '0.26',
          stroke: accent,
          'stroke-width': 2,
          'stroke-linejoin': 'round',
        })
      );
      break;
    case 'wave':
      svg.appendChild(
        svgEl('path', {
          d: 'M8.5 17.5c2.2-4.8 5.2-4.8 7.5 0s5.3 4.8 7.5 0',
          stroke: accent,
          'stroke-width': 2.4,
          'stroke-linecap': 'round',
        })
      );
      break;
    case 'diamond':
      svg.appendChild(
        svgEl('polygon', {
          points: '16,7.6 24.4,16 16,24.4 7.6,16',
          fill: accent,
        })
      );
      break;
    case 'chevron':
      svg.appendChild(
        svgEl('path', {
          d: 'M12.2 10.6L18.2 16l-6 5.4M16.8 10.6L22.8 16l-6 5.4',
          stroke: accent,
          'stroke-width': 2.2,
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
        })
      );
      break;
    case 'halo':
      svg.appendChild(svgEl('circle', { cx: 16, cy: 16, r: 5.5, stroke: accent, 'stroke-width': 2.5 }));
      svg.appendChild(svgEl('circle', { cx: 16, cy: 16, r: 2, fill: accent }));
      break;
    case 'grid':
      svg.appendChild(svgEl('rect', { x: 10.2, y: 10.2, width: 4.8, height: 4.8, rx: 1.2, fill: accent }));
      svg.appendChild(svgEl('rect', { x: 17, y: 10.2, width: 4.8, height: 4.8, rx: 1.2, fill: accent, 'fill-opacity': '0.65' }));
      svg.appendChild(svgEl('rect', { x: 10.2, y: 17, width: 4.8, height: 4.8, rx: 1.2, fill: accent, 'fill-opacity': '0.65' }));
      svg.appendChild(svgEl('rect', { x: 17, y: 17, width: 4.8, height: 4.8, rx: 1.2, fill: accent }));
      break;
    default:
      svg.appendChild(svgEl('circle', { cx: 16, cy: 16, r: 3.4, fill: accent }));
      svg.appendChild(
        svgEl('ellipse', {
          cx: 16,
          cy: 16,
          rx: 9.2,
          ry: 4.2,
          transform: 'rotate(-28 16 16)',
          stroke: accent,
          'stroke-width': 1.8,
        })
      );
      break;
  }
}

export interface AgentAvatarOptions {
  engineMode: SwarmEngineMode;
  status: FleetWorkerStatus;
  mood?: AgentMood;
  unreadDone?: boolean;
  isCoordinator?: boolean;
  hasSubagents?: boolean;
  size?: 'sm' | 'md' | 'lg' | 'xl';
  sizePx?: number;
  discovered?: DiscoveredAgentInfo[];
  rolePreset?: AgentRolePreset;
  roleLabel?: string;
  preferLogo?: boolean;
  lookTarget?: { dx: number; dy: number } | null;
  transientMood?: AgentMood | null;
  transientUntilMs?: number;
}

export function renderAgentMoodAvatar(opts: AgentAvatarOptions): HTMLElement {
  const brand = getAgentBrand(opts.engineMode, opts.discovered);
  const mood: AgentMood =
    opts.mood ||
    resolveAgentMood({
      status: opts.status,
      lastThinking: undefined,
      lastDelta: undefined,
    });
  const size = opts.size || 'md';
  const px = opts.sizePx ?? (size === 'sm' ? 28 : size === 'xl' ? 84 : size === 'lg' ? 56 : 42);

  const effectiveRolePreset: AgentRolePreset | undefined =
    opts.rolePreset || (opts.isCoordinator ? 'commander' : undefined);
  const roleVisual = effectiveRolePreset ? getRolePresetVisual(effectiveRolePreset) : undefined;
  const roleDisplay = opts.roleLabel?.trim() || roleVisual?.label || '';
  const stateClass = moodToAnimStateClass(mood);

  // Dual-Layer Living Character (60fps Background-Free Brand Creature x Role Ring x Role Micro-Badge)
  const wrap = el('span', {
    className: `agent-avatar is-dual-layer is-living-creature size-${size} mood-${mood} ${stateClass}${
      opts.unreadDone ? ' is-unread' : ''
    }${opts.isCoordinator ? ' is-coord' : ''}${effectiveRolePreset ? ` role-${effectiveRolePreset}` : ''}`,
    title: `${brand.label}${roleDisplay ? ` · ${roleDisplay}` : ''} · ${moodLabel(mood)}`,
    dataset: {
      engine: brand.id,
      role: effectiveRolePreset,
    },
  });

  wrap.style.setProperty('--agent-accent', brand.accent);
  wrap.style.setProperty('--agent-role-color', roleVisual?.color || brand.accent);
  wrap.style.setProperty('--agent-role-ring', roleVisual?.ring || brand.accent);
  wrap.style.setProperty('--avatar-size', `${px}px`);

  // Layer 1: 60fps Living Real-Cutout Creature (floats freely with zero suffocating circle cage!)
  const canvas = document.createElement('canvas');
  canvas.className = 'agent-avatar-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  wrap.appendChild(canvas);

  const actor = botStageDirector.mount(canvas, {
    engineMode: opts.engineMode,
    status: opts.status,
    mood,
    accentColor: brand.accent,
    isCoordinator: opts.isCoordinator,
    hasSubagents: opts.hasSubagents,
    sizePx: px,
    lookTarget: opts.lookTarget ?? null,
    transientMood: opts.transientMood ?? null,
    transientUntilMs: opts.transientUntilMs,
  });

  wrap.addEventListener('mouseenter', () => actor.setHovered(true));
  wrap.addEventListener('mouseleave', () => actor.setHovered(false));
  wrap.addEventListener('click', () => actor.poke(false));
  wrap.addEventListener('dblclick', () => actor.poke(true));

  // Layer 2: Compact corner Role Jewel (sleek, unobtrusive — never clips the living mascot!)
  if (effectiveRolePreset && roleVisual && effectiveRolePreset !== 'custom') {
    const badgeIconSize = size === 'sm' ? 8 : size === 'lg' ? 10 : 9;
    const roleBadge = el(
      'span',
      {
        className: `agent-role-badge role-${effectiveRolePreset}`,
        title: roleDisplay || roleVisual.label,
        attrs: { 'aria-label': roleDisplay || roleVisual.label },
      },
      renderRolePresetIcon(roleVisual.icon, badgeIconSize)
    );
    wrap.appendChild(roleBadge);
  }

  // Layer 4: Live mood status dot indicator
  const moodDot = el('span', {
    className: `mood-dot agent-mood-dot mood-${mood} ${stateClass}`,
    attrs: { 'aria-hidden': 'true' },
  });
  wrap.appendChild(moodDot);

  return wrap;
}

export interface AgentHoverPeekData {
  worker: FleetWorker;
  run?: FleetRun;
  discovered?: DiscoveredAgentInfo[];
  hint?: string;
}

class AgentHoverPeekController {
  private cardEl: HTMLElement | null = null;
  private hideTimer: number | null = null;
  private showTimer: number | null = null;
  private currentAnchor: HTMLElement | null = null;
  private currentGetter: (() => AgentHoverPeekData | null) | null = null;

  private ensureCard(): HTMLElement {
    if (!this.cardEl) {
      this.cardEl = el('div', { className: 'agent-peek-card hidden' });
      this.cardEl.addEventListener('mouseenter', () => {
        this.clearTimers();
      });
      this.cardEl.addEventListener('mouseleave', () => {
        this.scheduleHide(120);
      });
      document.body.appendChild(this.cardEl);
    }
    return this.cardEl;
  }

  private clearTimers(): void {
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    if (this.showTimer !== null) {
      window.clearTimeout(this.showTimer);
      this.showTimer = null;
    }
  }

  private scheduleHide(delayMs = 150): void {
    this.clearTimers();
    this.hideTimer = window.setTimeout(() => {
      if (this.cardEl) {
        this.cardEl.classList.add('hidden');
      }
      this.currentAnchor = null;
      this.currentGetter = null;
    }, delayMs);
  }

  hideNow(): void {
    this.clearTimers();
    if (this.cardEl) {
      this.cardEl.classList.add('hidden');
    }
    this.currentAnchor = null;
    this.currentGetter = null;
  }

  attach(target: HTMLElement, getData: () => AgentHoverPeekData | null): void {
    target.addEventListener('mouseenter', () => {
      this.clearTimers();
      this.currentAnchor = target;
      this.currentGetter = getData;
      this.showTimer = window.setTimeout(() => {
        this.renderAndPosition();
      }, 95);
    });
    target.addEventListener('mouseleave', () => {
      this.scheduleHide(140);
    });
    target.addEventListener('mousedown', () => {
      this.hideNow();
    });
  }

  refreshIfVisible(): void {
    if (!this.cardEl || this.cardEl.classList.contains('hidden')) return;
    if (!this.currentAnchor || !this.currentGetter) return;
    if (!document.body.contains(this.currentAnchor)) {
      this.hideNow();
      return;
    }
    this.renderAndPosition();
  }

  private renderAndPosition(): void {
    if (!this.currentAnchor || !this.currentGetter) return;
    const data = this.currentGetter();
    if (!data) {
      this.hideNow();
      return;
    }

    const { worker, run, discovered, hint } = data;
    const mood = resolveAgentMood(worker);
    const brand = getAgentBrand(worker.engineMode, discovered);
    const rolePreset =
      worker.rolePreset || inferRolePreset(worker.role, worker.title, worker.isCoordinator);
    const roleVisual = getRolePresetVisual(rolePreset);
    const agentInfo = discovered?.find((d) => d.id === worker.engineMode);
    const card = this.ensureCard();

    const lastAssistant = [...worker.messages].reverse().find((m) => m.role === 'assistant');
    const cleanPeekRaw = (s?: string) =>
      String(s || '')
        .replace(/```fleet-actions[^\n]*\n[\s\S]*?(?:```|$)/gi, '')
        .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
        .replace(/<\/?(?:tool_call|invoke|parameter|param_name|param_value|function_calls)[^>]*>/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
    const liveSnippet = (
      cleanPeekRaw(worker.lastThinking) ||
      cleanPeekRaw(worker.lastDelta) ||
      cleanPeekRaw(lastAssistant?.text) ||
      cleanPeekRaw(worker.objective) ||
      ''
    ).slice(0, 180);

    const depNames =
      worker.dependsOn && worker.dependsOn.length > 0 && run
        ? worker.dependsOn
            .map((id) => run.workers.find((w) => w.id === id)?.title || id)
            .join(', ')
        : '';

    const durLabel =
      typeof worker.durationMs === 'number' && Number.isFinite(worker.durationMs)
        ? worker.durationMs >= 1000
          ? `${(worker.durationMs / 1000).toFixed(1)}s`
          : `${Math.round(worker.durationMs)}ms`
        : '';
    const tokLabel =
      worker.estTokens && worker.estTokens > 0
        ? worker.estTokens >= 1000
          ? `~${(worker.estTokens / 1000).toFixed(1)}k tok`
          : `~${worker.estTokens} tok`
        : '';

    const metaParts: string[] = [];
    if (worker.turnCount) metaParts.push(`${worker.turnCount} 轮`);
    if (tokLabel) metaParts.push(tokLabel);
    if (durLabel) metaParts.push(durLabel);
    if (worker.proposalIds.length > 0) metaParts.push(`${worker.proposalIds.length} Diff`);
    if (worker.worktreeBranch) metaParts.push(worker.worktreeBranch);

    replaceContent(
      card,
      el(
        'div',
        { className: 'agent-peek-head' },
        renderAgentMoodAvatar({
          engineMode: worker.engineMode,
          status: worker.status,
          mood,
          unreadDone: worker.unreadDone,
          isCoordinator: worker.isCoordinator,
          rolePreset,
          roleLabel: worker.role || roleVisual.label,
          size: 'md',
          discovered,
        }),
        el(
          'div',
          { className: 'agent-peek-title-col' },
          el(
            'div',
            { className: 'agent-peek-name-row' },
            el('strong', { text: worker.title }),
            el('span', { className: 'pill pill-subtle', text: brand.label })
          ),
          el(
            'div',
            { className: 'agent-peek-mood-row' },
            el('span', { className: `agent-peek-mood-badge mood-${mood}`, text: moodLabel(mood) }),
            rolePreset !== 'custom'
              ? el('span', {
                  className: `pill pill-subtle role-${rolePreset}`,
                  text: roleVisual.label,
                })
              : null,
            agentInfo?.tier
              ? el('span', {
                  className: 'muted-xs',
                  text:
                    agentInfo.tier === 'cli-ready'
                      ? '本机 CLI 直连'
                      : agentInfo.tier === 'api-ready'
                      ? 'API 桥接'
                      : '已发现',
                })
              : null
          )
        )
      ),
      el(
        'div',
        { className: 'agent-peek-activity' },
        el('div', { className: 'agent-peek-label', text: '当前正在处理' }),
        el('div', {
          className: 'agent-peek-progress',
          text: worker.progress || moodLabel(mood),
        }),
        (() => {
          const realTools = (worker.activeTools || [])
            .filter((t) => Boolean(t && t.tool && t.tool !== 'agent.status' && t.tool !== 'tool'))
            .map((t) => t.tool);
          const uniqueTools = Array.from(new Set(realTools)).slice(-3);
          return uniqueTools.length > 0
            ? el(
                'div',
                { className: 'agent-peek-tools' },
                ...uniqueTools.map((toolName) =>
                  el('span', { className: 'pill pill-subtle', text: toolName })
                )
              )
            : null;
        })(),
        worker.status === 'needs_you' && worker.askQuestion
          ? el('div', {
              className: 'agent-peek-ask',
              text: `待确认: ${worker.askQuestion}`,
            })
          : null,
        liveSnippet
          ? el('div', {
              className: 'agent-peek-snippet',
              text: liveSnippet.length >= 180 ? `${liveSnippet}...` : liveSnippet,
            })
          : null
      ),
      depNames
        ? el('div', { className: 'agent-peek-deps', text: `前置依赖: ${depNames}` })
        : null,
      metaParts.length > 0
        ? el(
            'div',
            { className: 'agent-peek-meta' },
            ...metaParts.map((m) => el('span', { className: 'agent-peek-meta-chip', text: m }))
          )
        : null,
      el('div', {
        className: 'agent-peek-hint',
        text: hint || '点击打开实时对话与操控抽屉 · 拖拽节点可自由编排位置',
      })
    );

    card.classList.remove('hidden');

    // Position cleanly inside viewport near anchor
    const rect = this.currentAnchor.getBoundingClientRect();
    const cardW = 320;
    const cardH = Math.min(340, card.offsetHeight || 220);
    const pad = 12;

    let left = rect.right + 10;
    if (left + cardW > window.innerWidth - pad) {
      left = rect.left - cardW - 10;
    }
    if (left < pad) {
      left = Math.max(pad, Math.min(window.innerWidth - cardW - pad, rect.left));
    }

    let top = rect.top - 6;
    if (top + cardH > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - cardH - pad);
    }
    if (top < pad) top = pad;

    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(top)}px`;
  }
}

export const agentHoverPeek = new AgentHoverPeekController();
