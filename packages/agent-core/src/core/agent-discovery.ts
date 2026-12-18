import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

function formatCompactUsageTokens(total: number): string {
  if (!Number.isFinite(total) || total <= 0) return '0 tok';
  if (total >= 1e9) return `${(total / 1e9).toFixed(2)}B tok`;
  if (total >= 1e6) return `${(total / 1e6).toFixed(1)}M tok`;
  if (total >= 1e3) return `${(total / 1e3).toFixed(1)}K tok`;
  return `${Math.round(total)} tok`;
}

function queryLocalSqliteRow(dbPath: string, sql: string): string[] {
  if (!fs.existsSync(dbPath)) return [];
  const uri = `file:${dbPath.replace(/\?/g, '%3F').replace(/#/g, '%23')}?immutable=1`;
  try {
    const out = execFileSync(
      'sqlite3',
      ['-batch', '-list', '-noheader', '-separator', '\t', uri, sql],
      {
        encoding: 'utf8',
        timeout: 900,
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    ).trim();
    return out ? out.split(/\r?\n/)[0].split('\t') : [];
  } catch {
    return [];
  }
}

function safeCountFilesUnder(dirPath: string, ext: string, maxDepth = 2): number {
  if (!fs.existsSync(dirPath)) return 0;
  let count = 0;
  const walk = (d: string, depth: number) => {
    if (depth > maxDepth || count > 2000) return;
    try {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) walk(full, depth + 1);
        else if (ent.isFile() && ent.name.endsWith(ext)) count += 1;
      }
    } catch {
      // ignore
    }
  };
  walk(dirPath, 0);
  return count;
}
import type {
  AgentCapabilityTier,
  AgentDiscoveryResponse,
  ApiProviderId,
  CustomAgentSpec,
  DiscoveredAgentInfo,
  DiscoveredAgentModelInfo,
  SynapseSettings,
} from '@synapse/shared-protocol';
import { API_PROVIDER_PRESETS } from '../engines/api-providers';
import { detectLocalPreflightHealth } from './agent-health';
import { getAugmentedEnv } from './env';

const execFileAsync = promisify(execFile);

interface BuiltinAgentFingerprint {
  id: string;
  name: string;
  vendor: string;
  accentColor: string;
  driver: 'native-cli' | 'generic-cli' | 'api-provider' | 'gui-app';
  binNames: string[];
  extraBinPaths?: (home: string) => string[];
  appNames?: string[];
  extraAppPaths?: (home: string) => string[];
  configDirs?: string[];
  cliArgsTemplate?: string[];
  apiProviderId?: string;
  defaultModel?: string;
  specialtyTags: string[];
  installHint?: string;
  probeArgs?: string[];
}

const BUILTIN_AGENT_FINGERPRINTS: BuiltinAgentFingerprint[] = [
  {
    id: 'agy',
    name: 'Antigravity',
    vendor: 'Google',
    accentColor: '#6366f1',
    driver: 'native-cli',
    binNames: ['agy'],
    extraBinPaths: (h) => [
      path.join(h, '.local', 'bin', 'agy'),
      path.join(h, '.gemini', 'antigravity', 'bin', 'agy'),
    ],
    appNames: ['Antigravity.app'],
    configDirs: ['.gemini'],
    specialtyTags: ['全局统筹', '多模态推理', '跨工具编排'],
    installHint: '安装 Google Antigravity CLI (agy)',
  },
  {
    id: 'claude',
    name: 'Claude Code',
    vendor: 'Anthropic',
    accentColor: '#d97757',
    driver: 'native-cli',
    binNames: ['claude', 'fcc-claude'],
    extraBinPaths: (h) => [
      path.join(h, '.claude', 'local', 'claude'),
      path.join(h, '.local', 'bin', 'claude'),
    ],
    appNames: ['Claude.app'],
    configDirs: ['.claude'],
    specialtyTags: ['架构设计', '复杂重构', '高质量编码'],
    installHint: 'npm i -g @anthropic-ai/claude-code',
  },
  {
    id: 'codex',
    name: 'OpenAI Codex',
    vendor: 'OpenAI',
    accentColor: '#10a37f',
    driver: 'native-cli',
    binNames: ['codex', 'fcc-codex'],
    configDirs: ['.codex'],
    specialtyTags: ['代码审查', '安全边界', '测试验证'],
    installHint: 'npm i -g @openai/codex',
  },
  {
    id: 'gpt',
    name: 'GPT (OpenAI)',
    vendor: 'OpenAI',
    accentColor: '#059669',
    driver: 'api-provider',
    binNames: [],
    appNames: ['ChatGPT.app'],
    apiProviderId: 'custom',
    defaultModel: 'gpt-4.1',
    specialtyTags: ['通识规划', '长文写作', '多视角分析'],
    installHint: '在设置中配置 OpenAI / 兼容 API Key 即可直接使用',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    vendor: 'DeepSeek',
    accentColor: '#2563eb',
    driver: 'generic-cli',
    binNames: ['dsh', 'deepseek', 'deepseek-harness', 'fcc-dsh'],
    appNames: ['DeepSeek Harness.app', 'DeepSeek.app'],
    configDirs: ['.dsh', '.deepseek'],
    cliArgsTemplate: ['-p', '{prompt}'],
    apiProviderId: 'deepseek',
    defaultModel: 'deepseek-reasoner',
    specialtyTags: ['深度逻辑推理', '算法拆解', '中文架构'],
    installHint: '安装 DeepSeek Harness CLI 或在设置配置 DeepSeek API Key',
  },
  {
    id: 'teleagent',
    name: 'TeleAgent (中国电信)',
    vendor: 'China Telecom',
    accentColor: '#0070f3',
    driver: 'generic-cli',
    binNames: ['teleagent', 'teleagent-cli'],
    appNames: ['TeleAgent.app'],
    configDirs: ['.config/teleagent', '.local/share/TeleAgent'],
    cliArgsTemplate: ['run', '{prompt}'],
    specialtyTags: ['中国电信', '政企智能体', '文档协同'],
    installHint: '已安装 TeleAgent 桌面端，配置 CLI 或兼容 API 端点即可直接使用',
  },
  {
    id: 'qwen',
    name: '千问 (Qwen)',
    vendor: 'Alibaba',
    accentColor: '#7c3aed',
    driver: 'generic-cli',
    binNames: ['qwen', 'qwen-code'],
    appNames: ['Qianwen.app'],
    configDirs: ['.qwen'],
    cliArgsTemplate: ['-p', '{prompt}'],
    apiProviderId: 'dashscope',
    defaultModel: 'qwen-max',
    specialtyTags: ['中文方案', 'PRD 与文档', '长上下文综合'],
    installHint: 'npm i -g @qwen-code/qwen-code 或配置通义千问 DashScope API Key',
  },
  {
    id: 'cursor',
    name: 'Cursor Agent',
    vendor: 'Cursor',
    accentColor: '#334155',
    driver: 'generic-cli',
    binNames: ['cursor-agent', 'agent'],
    appNames: ['Cursor.app'],
    configDirs: ['.cursor'],
    cliArgsTemplate: ['-p', '{prompt}'],
    specialtyTags: ['IDE 代码编辑', '快速补全', '工程改造'],
    installHint: '在 Cursor 中安装 cursor-agent CLI',
  },
  {
    id: 'workbuddy',
    name: 'WorkBuddy / CodeBuddy',
    vendor: 'Tencent',
    accentColor: '#0ea5e9',
    driver: 'generic-cli',
    binNames: ['workbuddy', 'codebuddy'],
    extraBinPaths: (h) => [path.join(h, '.local', 'bin', 'workbuddy')],
    appNames: ['WorkBuddy.app', 'CodeBuddy.app'],
    configDirs: ['.workbuddy', '.codebuddy'],
    cliArgsTemplate: ['-p', '{prompt}'],
    specialtyTags: ['办公协同', '中文项目助手', '文档整理'],
    installHint: '在 WorkBuddy 设置中重新安装/修复命令行工具 (CLI)',
  },
  {
    id: 'zcode',
    name: 'ZCode (智谱)',
    vendor: 'Zhipu AI',
    accentColor: '#0284c7',
    driver: 'generic-cli',
    binNames: ['zcode'],
    extraBinPaths: () => ['/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs'],
    appNames: ['ZCode.app'],
    cliArgsTemplate: ['-p', '{prompt}'],
    apiProviderId: 'zhipu',
    defaultModel: 'glm-4-plus',
    specialtyTags: ['中文编码', 'GLM 推理', '全栈辅助'],
    installHint: '安装 ZCode CLI 或配置智谱 API Key',
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    vendor: 'OpenCode',
    accentColor: '#0f766e',
    driver: 'generic-cli',
    binNames: ['opencode', 'fcc-opencode'],
    configDirs: ['.opencode'],
    cliArgsTemplate: ['run', '{prompt}'],
    specialtyTags: ['开源多模型 CLI', '终端自动化'],
    installHint: 'brew install opencode',
  },
  {
    id: 'kimi',
    name: 'Kimi',
    vendor: 'Moonshot',
    accentColor: '#4f46e5',
    driver: 'generic-cli',
    binNames: ['kimi'],
    configDirs: ['.kimi'],
    cliArgsTemplate: ['-p', '{prompt}'],
    apiProviderId: 'moonshot',
    defaultModel: 'moonshot-v1-128k',
    specialtyTags: ['超长文阅读', '资料汇总', '研究综述'],
    installHint: '安装 Kimi CLI 或配置 Moonshot API Key',
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    vendor: 'Google',
    accentColor: '#3b82f6',
    driver: 'generic-cli',
    binNames: ['gemini'],
    cliArgsTemplate: ['-p', '{prompt}'],
    specialtyTags: ['超长上下文', '多模态分析'],
    installHint: 'npm i -g @google/gemini-cli',
  },
  {
    id: 'ollama',
    name: 'Ollama (本地模型)',
    vendor: 'Local',
    accentColor: '#52525b',
    driver: 'api-provider',
    binNames: ['ollama'],
    appNames: ['Ollama.app'],
    configDirs: ['.ollama'],
    apiProviderId: 'ollama',
    defaultModel: 'qwen2.5:latest',
    specialtyTags: ['离线隐私', '零成本本地推理'],
    installHint: '运行 ollama serve 并拉取本地模型',
  },
  {
    id: 'aider',
    name: 'Aider',
    vendor: 'Open Source',
    accentColor: '#16a34a',
    driver: 'generic-cli',
    binNames: ['aider', 'fcc-aider'],
    cliArgsTemplate: ['--message', '{prompt}', '--yes-always'],
    specialtyTags: ['Git 结对编程', '精准补丁'],
    installHint: 'pip install aider-chat',
  },
  {
    id: 'cline',
    name: 'Cline CLI',
    vendor: 'Cline',
    accentColor: '#ec4899',
    driver: 'generic-cli',
    binNames: ['cline', 'fcc-cline'],
    cliArgsTemplate: ['-p', '{prompt}'],
    specialtyTags: ['自主工程执行', '端到端任务'],
    installHint: 'npm i -g cline',
  },
  {
    id: 'grok',
    name: 'Grok CLI (xAI)',
    vendor: 'xAI',
    accentColor: '#0f172a',
    driver: 'generic-cli',
    binNames: ['grok', 'fcc-grok'],
    configDirs: ['.grok'],
    cliArgsTemplate: ['-p', '{prompt}'],
    specialtyTags: ['实时检索', '犀利点评', '多角度推理'],
    installHint: '安装 xAI Grok CLI',
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot CLI',
    vendor: 'GitHub',
    accentColor: '#2563eb',
    driver: 'generic-cli',
    binNames: ['copilot'],
    configDirs: ['.copilot'],
    cliArgsTemplate: ['-p', '{prompt}'],
    specialtyTags: ['工程补全', 'PR 审查', 'Shell 专家'],
    installHint: 'npm i -g @github/copilot',
  },
  {
    id: 'pi',
    name: 'Pi Coding Agent',
    vendor: 'Pi',
    accentColor: '#6366f1',
    driver: 'generic-cli',
    binNames: ['pi', 'fcc-pi'],
    cliArgsTemplate: ['-p', '{prompt}'],
    specialtyTags: ['轻量极速', '代码改造', '终端任务'],
    installHint: 'npm i -g @mariozechner/pi-coding-agent',
  },
  {
    id: 'kilocode',
    name: 'Kilo Code',
    vendor: 'Kilo',
    accentColor: '#eab308',
    driver: 'generic-cli',
    binNames: ['kilocode', 'kilo'],
    cliArgsTemplate: ['run', '{prompt}'],
    specialtyTags: ['快速迭代', '多模型路由', '代码生成'],
    installHint: 'npm i -g @kilocode/cli',
  },
  {
    id: 'trae',
    name: 'TRAE (字节)',
    vendor: 'ByteDance',
    accentColor: '#10b981',
    driver: 'generic-cli',
    binNames: ['trae-cli'],
    appNames: ['Trae.app', 'Trae CN.app'],
    configDirs: ['.trae', '.trae-cn'],
    cliArgsTemplate: ['-p', '{prompt}'],
    specialtyTags: ['中文 IDE', '全栈构建', '项目分析'],
    installHint: '安装 TRAE 桌面端或 CLI',
  },
  {
    id: 'qoder',
    name: 'Qoder (阿里)',
    vendor: 'Alibaba',
    accentColor: '#22c55e',
    driver: 'generic-cli',
    binNames: ['qoder', 'qoder-cli'],
    appNames: ['Qoder.app'],
    configDirs: ['.qoder'],
    cliArgsTemplate: ['-p', '{prompt}'],
    specialtyTags: ['中文工程', '代码洞察'],
    installHint: '安装 Qoder CLI / 桌面端',
  },
  {
    id: 'openclaw',
    name: 'OpenClaw',
    vendor: 'OpenClaw',
    accentColor: '#ef4444',
    driver: 'generic-cli',
    binNames: ['openclaw'],
    configDirs: ['.openclaw'],
    cliArgsTemplate: ['-p', '{prompt}'],
    specialtyTags: ['自主技能执行', '跨工具代理'],
    installHint: '安装 OpenClaw CLI',
  },
  {
    id: 'minimax',
    name: 'MiniMax Agent',
    vendor: 'MiniMax',
    accentColor: '#db2777',
    driver: 'api-provider',
    binNames: ['minimax'],
    configDirs: ['.minimax', '.minimax-agent-cn'],
    apiProviderId: 'minimax',
    defaultModel: 'MiniMax-M1',
    specialtyTags: ['长上下文', '中文多轮对话'],
    installHint: '在设置中配置 MiniMax API Key 即可使用',
  },
  {
    id: 'hermes',
    name: 'Hermes Agent',
    vendor: 'Nous',
    accentColor: '#94a3b8',
    driver: 'generic-cli',
    binNames: ['hermes', 'fcc-hermes'],
    configDirs: ['.hermes'],
    cliArgsTemplate: ['-p', '{prompt}'],
    specialtyTags: ['推理协作', '工具调用'],
    installHint: '安装 Hermes CLI',
  },
  {
    id: 'muse',
    name: 'Muse',
    vendor: 'Muse',
    accentColor: '#8b5cf6',
    driver: 'generic-cli',
    binNames: ['muse', 'fcc-muse'],
    appNames: ['Muse.app'],
    cliArgsTemplate: ['-p', '{prompt}'],
    specialtyTags: ['创意灵感', '方案起草'],
    installHint: '安装 Muse 桌面端 / CLI',
  },
  {
    id: 'goose',
    name: 'Goose',
    vendor: 'Block',
    accentColor: '#14b8a6',
    driver: 'generic-cli',
    binNames: ['goose'],
    configDirs: ['.config/goose'],
    cliArgsTemplate: ['run', '-t', '{prompt}'],
    specialtyTags: ['开源终端代理', '自动化脚本'],
    installHint: 'brew install block-goose-cli',
  },
  {
    id: 'doubao',
    name: '豆包 (Doubao)',
    vendor: 'ByteDance',
    accentColor: '#3b82f6',
    driver: 'gui-app',
    binNames: [],
    appNames: ['Doubao.app', '豆包.app'],
    configDirs: ['Library/Application Support/Doubao'],
    apiProviderId: 'custom',
    defaultModel: 'doubao-seed-1-6',
    specialtyTags: ['中文问答', '浏览器协同', '内容创作'],
    installHint: '已装豆包桌面端；点击「配 API」填入火山方舟 Key 即可直接加入舰队协同',
  },
  {
    id: 'api',
    name: '通用 API 模型',
    vendor: 'Custom',
    accentColor: '#64748b',
    driver: 'api-provider',
    binNames: [],
    apiProviderId: 'custom',
    specialtyTags: ['灵活模型', '快速对话'],
    installHint: '在设置中心配置任意 OpenAI 兼容端点',
  },
];

function findCandidateBinaries(
  binNames: string[],
  extraPaths: string[],
  searchDirs: string[]
): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const addIfExists = (full: string) => {
    try {
      if (!seen.has(full) && fs.existsSync(full)) {
        seen.add(full);
        results.push(full);
      }
    } catch {
      // ignore
    }
  };

  for (const candidate of extraPaths) {
    addIfExists(candidate);
  }
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  // Iterate binNames in priority order OUTER so native binaries (e.g. `claude` in /opt/homebrew/bin)
  // always beat fallback wrappers (e.g. `fcc-claude` in ~/.local/bin).
  for (const name of binNames) {
    for (const dir of searchDirs) {
      for (const ext of exts) {
        addIfExists(path.join(dir, `${name}${ext}`));
      }
    }
  }
  return results;
}

function findMacApp(appNames: string[] | undefined, extraAppPaths?: string[]): string | null {
  if (process.platform !== 'darwin') return null;
  for (const extra of extraAppPaths || []) {
    try {
      if (fs.existsSync(extra)) return extra;
    } catch {
      // ignore
    }
  }
  if (!appNames || appNames.length === 0) return null;
  const home = os.homedir();
  const roots = ['/Applications', path.join(home, 'Applications')];
  for (const root of roots) {
    for (const app of appNames) {
      const full = path.join(root, app);
      try {
        if (fs.existsSync(full)) return full;
      } catch {
        // ignore
      }
    }
  }
  return null;
}

function findConfigDir(configDirs: string[] | undefined): string | null {
  if (!configDirs || configDirs.length === 0) return null;
  const home = os.homedir();
  for (const rel of configDirs) {
    const full = path.join(home, rel);
    try {
      if (fs.existsSync(full)) return full;
    } catch {
      // ignore
    }
  }
  return null;
}

async function probeCliRunnable(
  binaryPath: string,
  env: NodeJS.ProcessEnv,
  probeArgs: string[] = ['--version']
): Promise<{ ok: boolean; version?: string; error?: string }> {
  const isNodeScript = binaryPath.endsWith('.cjs') || binaryPath.endsWith('.mjs') || binaryPath.endsWith('.js');
  const cmd = isNodeScript ? process.execPath : binaryPath;
  const args = isNodeScript ? [binaryPath, ...probeArgs] : probeArgs;

  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      env,
      timeout: 2200,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    const combined = `${stdout || ''}\n${stderr || ''}`.trim();
    const firstLine = combined.split(/\r?\n/).find((l) => l.trim()) || '';
    if (/Cannot find module|MODULE_NOT_FOUND/i.test(combined)) {
      return { ok: false, error: firstLine.slice(0, 120) };
    }
    return { ok: true, version: firstLine.slice(0, 48) || undefined };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string; killed?: boolean };
    const combined = `${e.stdout || ''}\n${e.stderr || ''}`.trim();
    if (/Cannot find module|MODULE_NOT_FOUND|ENOENT/i.test(combined || e.message || '')) {
      const firstErr = (combined || e.message || 'CLI error').split(/\r?\n/)[0];
      return { ok: false, error: firstErr.slice(0, 120) };
    }
    // Some CLIs exit 1 on --version; retry --help quickly
    if (probeArgs[0] === '--version') {
      return probeCliRunnable(binaryPath, env, ['--help']);
    }
    if (e.killed) {
      return { ok: true, version: 'CLI detected' };
    }
    const line = (combined || e.message || 'Probe failed').split(/\r?\n/)[0];
    return { ok: false, error: line.slice(0, 120) };
  }
}

const MODEL_PROBE_CACHE_TTL_MS = 60_000;
const agyModelsCache = new Map<string, { fetchedAt: number; models: DiscoveredAgentModelInfo[] }>();
const codexSqliteModelsCache = new Map<string, { fetchedAt: number; models: string[] }>();
const openAiModelsCache = new Map<string, { fetchedAt: number; models: DiscoveredAgentModelInfo[] }>();
const claudeProxyModelsCache = new Map<string, { fetchedAt: number; models: DiscoveredAgentModelInfo[] }>();

export function clearAgentDiscoveryModelCaches(): void {
  agyModelsCache.clear();
  codexSqliteModelsCache.clear();
  openAiModelsCache.clear();
  claudeProxyModelsCache.clear();
}

function decodeJwtPayloadSafe(rawJwt: unknown): Record<string, unknown> | null {
  if (typeof rawJwt !== 'string') return null;
  const parts = rawJwt.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const decoded = Buffer.from(padded, 'base64').toString('utf8');
    const parsed = JSON.parse(decoded) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function parseAgyModelsOutput(stdout: string): DiscoveredAgentModelInfo[] {
  const models: DiscoveredAgentModelInfo[] = [];
  const seen = new Set<string>();
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(?:fetching|loading|available models|usage:|error:|---+|===+|id\s+name)/i.test(line)) {
      continue;
    }
    let id = '';
    let name = '';
    if (line.includes('\t')) {
      const parts = line.split('\t').map((p) => p.trim()).filter(Boolean);
      id = parts[0] || '';
      name = parts[1] || id;
    } else if (/\s{2,}/.test(line)) {
      const parts = line.split(/\s{2,}/).map((p) => p.trim()).filter(Boolean);
      id = parts[0] || '';
      name = parts[1] || id;
    } else if (/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,80}$/.test(line)) {
      id = line;
      name = line;
    }
    if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{1,80}$/.test(id)) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    models.push({ id, name: name || id });
  }
  return models;
}

export function parseCodexTomlNuxModels(tomlRaw: string): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const lines = String(tomlRaw || '').split(/\r?\n/);
  let inSection = false;
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (line.startsWith('[')) {
      inSection = /^\[tui\.model_availability_nux\]$/i.test(line);
      continue;
    }
    if (!inSection) continue;
    const m = line.match(/^(?:"([^"]+)"|'([^']+)'|([a-zA-Z0-9._:/-]+))\s*=/);
    const slug = (m?.[1] || m?.[2] || m?.[3] || '').trim();
    if (!slug) continue;
    const key = slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(slug);
  }
  return results;
}

export function parseCodexModelsCache(rawJson: string): DiscoveredAgentModelInfo[] {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    const items: unknown[] = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object'
        ? Array.isArray((parsed as Record<string, unknown>).models)
          ? ((parsed as Record<string, unknown>).models as unknown[])
          : Array.isArray((parsed as Record<string, unknown>).data)
            ? ((parsed as Record<string, unknown>).data as unknown[])
            : []
        : [];
    const results: DiscoveredAgentModelInfo[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      if (typeof item === 'string') {
        const slug = item.trim();
        if (slug && !seen.has(slug.toLowerCase())) {
          seen.add(slug.toLowerCase());
          results.push({ id: slug, name: slug });
        }
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const slug = String(obj.slug || obj.id || obj.model || obj.name || '').trim();
      if (!slug || seen.has(slug.toLowerCase())) continue;
      seen.add(slug.toLowerCase());
      const displayName = String(obj.display_name || obj.displayName || obj.name || slug).trim() || slug;
      const description = typeof obj.description === 'string' && obj.description.trim() ? obj.description.trim() : undefined;
      results.push({ id: slug, name: displayName, description });
    }
    return results;
  } catch {
    return [];
  }
}

export function mergeDiscoveredModels(
  lists: DiscoveredAgentModelInfo[][],
  preferredDefaultId?: string
): DiscoveredAgentModelInfo[] {
  const byKey = new Map<string, DiscoveredAgentModelInfo>();
  const order: string[] = [];
  for (const list of lists) {
    for (const item of list) {
      const id = String(item?.id || '').trim();
      if (!id) continue;
      const key = id.toLowerCase();
      const existing = byKey.get(key);
      if (!existing) {
        order.push(key);
        byKey.set(key, {
          ...item,
          id,
          name: (item.name || id).trim() || id,
          tags: item.tags ? Array.from(new Set(item.tags.filter(Boolean))) : undefined,
        });
      } else {
        if (existing.name === existing.id && item.name && item.name !== id) {
          existing.name = item.name;
        }
        if (!existing.description && item.description) {
          existing.description = item.description;
        }
        if (!existing.vendor && item.vendor) {
          existing.vendor = item.vendor;
        }
        if (!existing.multiplier && item.multiplier) {
          existing.multiplier = item.multiplier;
        }
        if (item.isDefault) {
          existing.isDefault = true;
        }
        if (item.tags && item.tags.length > 0) {
          existing.tags = Array.from(new Set([...(existing.tags || []), ...item.tags.filter(Boolean)]));
        }
      }
    }
  }

  const defKey = preferredDefaultId ? preferredDefaultId.trim().toLowerCase() : '';
  const merged = order.map((k) => byKey.get(k)!);
  if (defKey) {
    const idx = merged.findIndex((m) => m.id.toLowerCase() === defKey);
    if (idx >= 0) {
      const [defItem] = merged.splice(idx, 1);
      defItem.isDefault = true;
      defItem.tags = Array.from(new Set(['当前默认', ...(defItem.tags || [])]));
      merged.unshift(defItem);
    }
  }
  return merged;
}

export function ensureDefaultModelIncluded(
  availableModels: DiscoveredAgentModelInfo[] | undefined,
  defaultModel?: string
): DiscoveredAgentModelInfo[] | undefined {
  const def = String(defaultModel || '').trim();
  const list = Array.isArray(availableModels) ? availableModels.map((m) => ({ ...m })) : [];
  if (!def) {
    return list.length > 0 ? list : undefined;
  }
  const defKey = def.toLowerCase();
  const existingIdx = list.findIndex((m) => String(m?.id || '').trim().toLowerCase() === defKey);
  if (existingIdx >= 0) {
    const existing = list[existingIdx];
    existing.isDefault = true;
    existing.tags = Array.from(new Set(['当前默认', ...(existing.tags || [])]));
    return list;
  }
  return [
    {
      id: def,
      name: def,
      tags: ['当前默认'],
      isDefault: true,
    },
    ...list,
  ];
}

function isNonAnthropicGatewayUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (!host) return false;
    return host !== 'anthropic.com' && !host.endsWith('.anthropic.com');
  } catch {
    return false;
  }
}

export async function probeClaudeProxyModels(
  baseUrl: string,
  authToken: string,
  forceRefresh = false
): Promise<DiscoveredAgentModelInfo[]> {
  const clean = String(baseUrl || '').trim().replace(/\/+$/, '');
  const token = String(authToken || '').trim();
  if (!clean || !token || !isNonAnthropicGatewayUrl(clean)) return [];

  const candidates: string[] = [];
  if (/\/models$/i.test(clean)) {
    candidates.push(clean);
  } else if (/\/v\d+(?:alpha|beta)?$/i.test(clean)) {
    candidates.push(`${clean}/models`);
  } else {
    candidates.push(`${clean}/v1/models`);
  }
  try {
    const originEndpoint = `${new URL(clean).origin}/v1/models`;
    if (!candidates.includes(originEndpoint)) {
      candidates.push(originEndpoint);
    }
  } catch {
    // ignore invalid URL
  }

  const keyHash = crypto.createHash('sha256').update(token).digest('hex').slice(0, 12);
  const cacheKey = `${clean}::${keyHash}`;
  const now = Date.now();
  const cached = claudeProxyModelsCache.get(cacheKey);
  if (!forceRefresh && cached && now - cached.fetchedAt < MODEL_PROBE_CACHE_TTL_MS) {
    return cached.models;
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
    'x-api-key': token,
    'anthropic-version': '2023-06-01',
  };

  for (const endpoint of candidates) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    try {
      const res = await fetch(endpoint, { method: 'GET', headers, signal: ctrl.signal });
      if (!res.ok) continue;
      const payload = (await res.json()) as {
        data?: Array<{ id?: string; display_name?: string; name?: string; owned_by?: string }>;
        models?: Array<{ id?: string; display_name?: string; name?: string; owned_by?: string } | string>;
      };
      const rawItems = Array.isArray(payload.data)
        ? payload.data
        : Array.isArray(payload.models)
          ? payload.models
          : [];
      const list: DiscoveredAgentModelInfo[] = [];
      const seen = new Set<string>();
      for (const item of rawItems) {
        if (list.length >= 60) break;
        if (typeof item === 'string') {
          const id = item.trim();
          if (id && !seen.has(id.toLowerCase())) {
            seen.add(id.toLowerCase());
            list.push({ id, name: id });
          }
          continue;
        }
        if (!item || typeof item !== 'object') continue;
        const id = String(item.id || item.name || '').trim();
        if (!id || seen.has(id.toLowerCase())) continue;
        seen.add(id.toLowerCase());
        list.push({
          id,
          name: String(item.display_name || item.name || id).trim() || id,
          vendor: typeof item.owned_by === 'string' && item.owned_by.trim() ? item.owned_by.trim() : undefined,
        });
      }
      if (list.length > 0) {
        claudeProxyModelsCache.set(cacheKey, { fetchedAt: now, models: list });
        return list;
      }
    } catch {
      // Try next candidate or fall back to cached
    } finally {
      clearTimeout(timer);
    }
  }
  return cached?.models || [];
}

async function probeAgyCliModels(
  binaryPath: string,
  env: NodeJS.ProcessEnv,
  forceRefresh = false
): Promise<DiscoveredAgentModelInfo[]> {
  const now = Date.now();
  const cached = agyModelsCache.get(binaryPath);
  if (!forceRefresh && cached && now - cached.fetchedAt < MODEL_PROBE_CACHE_TTL_MS) {
    return cached.models;
  }
  try {
    const isNodeScript =
      binaryPath.endsWith('.cjs') || binaryPath.endsWith('.mjs') || binaryPath.endsWith('.js');
    const cmd = isNodeScript ? process.execPath : binaryPath;
    // Match cli-agy.ts native auth behavior: unset GEMINI_API_KEY and clear modelProvider override
    // so `agy models` returns the exact models actually callable under native Antigravity ACP!
    const nativeEnv: NodeJS.ProcessEnv = { ...env };
    delete nativeEnv.GEMINI_API_KEY;
    const nativeArgs = isNodeScript
      ? [binaryPath, '--settings', '{"modelProvider":""}', 'models']
      : ['--settings', '{"modelProvider":""}', 'models'];
    let stdout = '';
    try {
      const res = await execFileAsync(cmd, nativeArgs, {
        env: nativeEnv,
        timeout: 8000,
        maxBuffer: 256 * 1024,
        windowsHide: true,
      });
      stdout = res.stdout || '';
    } catch {
      const fallbackArgs = isNodeScript ? [binaryPath, 'models'] : ['models'];
      const res = await execFileAsync(cmd, fallbackArgs, {
        env,
        timeout: 4000,
        maxBuffer: 256 * 1024,
        windowsHide: true,
      });
      stdout = res.stdout || '';
    }
    const models = parseAgyModelsOutput(stdout);
    agyModelsCache.set(binaryPath, { fetchedAt: now, models });
    return models;
  } catch {
    return cached?.models || [];
  }
}

async function probeCodexSqliteModels(home: string, forceRefresh = false): Promise<string[]> {
  const dbPath = path.join(home, '.codex', 'state_5.sqlite');
  if (!fs.existsSync(dbPath)) return [];
  const now = Date.now();
  const cached = codexSqliteModelsCache.get(dbPath);
  if (!forceRefresh && cached && now - cached.fetchedAt < MODEL_PROBE_CACHE_TTL_MS) {
    return cached.models;
  }
  try {
    const { stdout } = await execFileAsync(
      'sqlite3',
      [
        '-readonly',
        dbPath,
        'SELECT DISTINCT model FROM threads WHERE model IS NOT NULL ORDER BY updated_at DESC LIMIT 30',
      ],
      {
        timeout: 1500,
        maxBuffer: 64 * 1024,
        windowsHide: true,
      }
    );
    const models = String(stdout || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => Boolean(s) && /^[a-zA-Z0-9._:/-]+$/.test(s));
    const unique = Array.from(new Set(models));
    codexSqliteModelsCache.set(dbPath, { fetchedAt: now, models: unique });
    return unique;
  } catch {
    return cached?.models || [];
  }
}

function resolveModelsEndpointUrl(rawBaseUrl: string): string | null {
  const trimmed = String(rawBaseUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  if (/\/models$/i.test(trimmed)) return trimmed;
  if (/\/chat\/completions$/i.test(trimmed)) {
    return trimmed.replace(/\/chat\/completions$/i, '/models');
  }
  return `${trimmed}/models`;
}

export async function probeOpenAiCompatibleModels(
  baseUrl: string,
  apiKey?: string,
  forceRefresh = false
): Promise<DiscoveredAgentModelInfo[]> {
  const endpoint = resolveModelsEndpointUrl(baseUrl);
  if (!endpoint) return [];
  const keyHash = apiKey
    ? crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 12)
    : 'anon';
  const cacheKey = `${endpoint}::${keyHash}`;
  const now = Date.now();
  const cached = openAiModelsCache.get(cacheKey);
  if (!forceRefresh && cached && now - cached.fetchedAt < MODEL_PROBE_CACHE_TTL_MS) {
    return cached.models;
  }

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2000);
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (apiKey && apiKey.trim()) {
        headers.Authorization = `Bearer ${apiKey.trim()}`;
      }
      const res = await fetch(endpoint, { method: 'GET', headers, signal: ctrl.signal });
      if (!res.ok) return cached?.models || [];
      const payload = (await res.json()) as {
        data?: Array<{ id?: string; name?: string; owned_by?: string }>;
        models?: Array<{ id?: string; name?: string; owned_by?: string } | string>;
      };
      const rawItems = Array.isArray(payload.data)
        ? payload.data
        : Array.isArray(payload.models)
          ? payload.models
          : [];
      const list: DiscoveredAgentModelInfo[] = [];
      const seen = new Set<string>();
      for (const item of rawItems) {
        if (list.length >= 60) break;
        if (typeof item === 'string') {
          const id = item.trim();
          if (id && !seen.has(id.toLowerCase())) {
            seen.add(id.toLowerCase());
            list.push({ id, name: id });
          }
          continue;
        }
        if (!item || typeof item !== 'object') continue;
        const id = String(item.id || item.name || '').trim();
        if (!id || seen.has(id.toLowerCase())) continue;
        seen.add(id.toLowerCase());
        list.push({
          id,
          name: String(item.name || id).trim() || id,
          vendor: typeof item.owned_by === 'string' && item.owned_by.trim() ? item.owned_by.trim() : undefined,
        });
      }
      openAiModelsCache.set(cacheKey, { fetchedAt: now, models: list });
      return list;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return cached?.models || [];
  }
}

function resolveApiCredentialsForProvider(
  settings: Partial<SynapseSettings> | undefined,
  providerId?: string
): { baseUrl?: string; apiKey?: string; defaultModel?: string } {
  if (!settings || !providerId) return {};
  const preset = API_PROVIDER_PRESETS.find((p) => p.id === (providerId as ApiProviderId));
  const profile =
    settings.apiProviderConfigs?.[providerId as keyof NonNullable<SynapseSettings['apiProviderConfigs']>];
  const profileKey = profile?.apiKey?.trim();
  const rootMatches = settings.apiProvider === providerId || providerId === 'custom';
  const apiKey = profileKey || (rootMatches ? settings.apiKey?.trim() : undefined) || undefined;
  const baseUrl =
    profile?.apiBaseUrl?.trim() ||
    (rootMatches ? settings.apiBaseUrl?.trim() : undefined) ||
    preset?.baseUrl ||
    undefined;
  const defaultModel =
    profile?.apiModel?.trim() ||
    (rootMatches ? settings.apiModel?.trim() : undefined) ||
    preset?.defaultModel ||
    undefined;
  return { baseUrl, apiKey, defaultModel };
}

async function probeOllamaModels(): Promise<string[]> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1200);
    try {
      const res = await fetch('http://127.0.0.1:11434/api/tags', { signal: ctrl.signal });
      if (!res.ok) return [];
      const data = (await res.json()) as { models?: Array<{ name?: string }> };
      return (data.models || []).map((m) => String(m.name || '').trim()).filter(Boolean).slice(0, 10);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return [];
  }
}

function hasConfiguredApiForProvider(
  settings: Partial<SynapseSettings> | undefined,
  providerId?: string
): boolean {
  if (!settings || !providerId) return false;
  if (providerId === 'ollama') return true;
  const profile = settings.apiProviderConfigs?.[providerId as keyof NonNullable<SynapseSettings['apiProviderConfigs']>];
  if (profile && profile.apiKey && profile.apiKey.trim()) return true;
  if (settings.apiProvider === providerId && settings.apiKey && settings.apiKey.trim()) return true;
  if (providerId === 'custom' && settings.apiKey && settings.apiKey.trim()) return true;
  return false;
}

/**
 * Fast local credential/login readiness check for CLIs that exit 0 on `--version`
 * even when never authenticated, preventing Coordinator from dispatching unauthenticated CLIs.
 */
function checkCliAuthReady(
  agentId: string,
  home: string,
  env: NodeJS.ProcessEnv
): { ok: boolean; hint?: string } {
  try {
    if (agentId === 'qwen') {
      if (env.DASHSCOPE_API_KEY || env.QWEN_API_KEY || env.OPENAI_API_KEY) return { ok: true };
      const oauthPath = path.join(home, '.qwen', 'oauth_creds.json');
      if (fs.existsSync(oauthPath)) return { ok: true };
      const settingsPath = path.join(home, '.qwen', 'settings.json');
      if (fs.existsSync(settingsPath)) {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
        if (parsed.selectedAuthType || parsed.auth || (parsed.security && (parsed.security as Record<string, unknown>).auth)) {
          return { ok: true };
        }
      }
      return { ok: false, hint: 'CLI 已安装但尚未登录（在终端运行 qwen 完成登录后即可使用）' };
    }
    if (agentId === 'kimi') {
      if (env.MOONSHOT_API_KEY || env.KIMI_API_KEY) return { ok: true };
      const kimiDir = path.join(home, '.kimi');
      if (fs.existsSync(kimiDir)) {
        const entries = fs.readdirSync(kimiDir).filter((n) => !n.startsWith('.DS_Store'));
        if (entries.length > 0) return { ok: true };
      }
      return { ok: false, hint: 'CLI 已安装但尚未登录（在终端运行 kimi login 登录后即可使用）' };
    }
    if (agentId === 'opencode') {
      if (env.OPENAI_API_KEY || env.ANTHROPIC_API_KEY || env.DEEPSEEK_API_KEY) return { ok: true };
      const candidates = [
        path.join(home, '.local', 'share', 'opencode', 'auth.json'),
        path.join(home, '.config', 'opencode', 'opencode.json'),
        path.join(home, '.opencode'),
      ];
      if (candidates.some((p) => fs.existsSync(p))) return { ok: true };
      return { ok: false, hint: 'CLI 已安装但尚未配置模型鉴权（运行 opencode 完成配置后即可使用）' };
    }
  } catch {
    // Non-fatal: assume ready if inspection throws
  }
  return { ok: true };
}

interface LocalAgentMetadata {
  accountLabel?: string;
  planLabel?: string;
  quotaNote?: string;
  defaultModel?: string;
  availableModels?: DiscoveredAgentModelInfo[];
}

function formatMultiplier(raw: unknown): string | undefined {
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
  const s = String(raw).trim();
  if (!s) return undefined;
  if (/^x\d/i.test(s)) return `${s.slice(1)}x`;
  if (/^\d+(?:\.\d+)?x$/i.test(s)) return s.toLowerCase();
  if (/^\d+(?:\.\d+)?$/.test(s)) return `${s}x`;
  return s;
}

function safeHostFromUrl(rawUrl?: string): string | undefined {
  if (!rawUrl || !rawUrl.trim()) return undefined;
  try {
    return new URL(rawUrl.trim()).host || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Strictly read-only, zero-secret local metadata inspection for installed AI agents.
 * Reads only non-secret config/product-cache files (never auth tokens, cookies, or secrets).
 */
function inspectLocalAgentMetadata(
  agentId: string,
  home: string,
  ollamaModels: string[],
  apiBaseUrl?: string,
  defaultModel?: string
): LocalAgentMetadata {
  const meta: LocalAgentMetadata = {};
  try {
    if (agentId === 'workbuddy') {
      const wbDir = path.join(home, '.workbuddy');
      const cacheDir = path.join(wbDir, 'cache');
      const models: DiscoveredAgentModelInfo[] = [];
      const seen = new Set<string>();

      type WbProductCfg = {
        models?: Array<{
          id?: string;
          name?: string;
          credits?: string;
          isDefault?: boolean;
          vendor?: string;
          descriptionZh?: string;
          tags?: string[];
        }>;
        agents?: Array<{ name?: string; models?: string[] }>;
        modelPromotions?: Array<{
          enabled?: boolean;
          modelIds?: string[];
          badge?: { label?: string };
          discount?: { discountedCredits?: string };
        }>;
        modelTiers?: Array<{
          enabled?: boolean;
          modelIds?: string[];
          badge?: { label?: string };
        }>;
      };

      const mergeProductConfig = (cfg: WbProductCfg) => {
        const promoByModel = new Map<string, { tags: Set<string>; discounted?: string }>();
        for (const p of cfg.modelPromotions || []) {
          if (p.enabled === false) continue;
          const label = p.badge?.label?.trim();
          for (const mid of p.modelIds || []) {
            const cur = promoByModel.get(mid) || { tags: new Set<string>() };
            if (label) cur.tags.add(label);
            if (p.discount?.discountedCredits) cur.discounted = formatMultiplier(p.discount.discountedCredits);
            promoByModel.set(mid, cur);
          }
        }
        for (const t of cfg.modelTiers || []) {
          if (t.enabled === false) continue;
          const label = t.badge?.label?.trim();
          if (!label) continue;
          for (const mid of t.modelIds || []) {
            const cur = promoByModel.get(mid) || { tags: new Set<string>() };
            cur.tags.add(label);
            promoByModel.set(mid, cur);
          }
        }

        const byId = new Map<string, NonNullable<WbProductCfg['models']>[number]>();
        for (const m of cfg.models || []) {
          if (m.id) byId.set(m.id, m);
        }

        // Include ALL models with credit multipliers (not only the shorter CLI subset), prioritizing CLI order first
        const cliAgent = (cfg.agents || []).find(
          (a) => a.name === 'cli' && Array.isArray(a.models) && a.models.length > 0
        );
        const allIds = [
          ...(cliAgent?.models || []),
          ...(cfg.models || [])
            .filter((m) => Boolean(m.id) && (typeof m.credits === 'string' || Boolean(m.name)))
            .map((m) => m.id || ''),
        ];

        for (const mid of allIds) {
          if (!mid || seen.has(mid)) continue;
          const m = byId.get(mid);
          if (!m) continue;
          seen.add(mid);
          const promo = promoByModel.get(mid);
          const mult = formatMultiplier(m.credits) || promo?.discounted;
          const tags = promo ? Array.from(promo.tags) : [];
          if (m.isDefault && !meta.defaultModel) {
            meta.defaultModel = mid;
          }
          models.push({
            id: mid,
            name: m.name || mid,
            multiplier: mult,
            tags: tags.length > 0 ? tags : undefined,
            isDefault: Boolean(m.isDefault),
            description: m.descriptionZh || undefined,
          });
        }
      };

      // 1. Primary source: WorkBuddy Desktop's newest local wb-product-config.json (full 60+ models & live credit multipliers!)
      const storageRoot = path.join(wbDir, 'storage');
      if (fs.existsSync(storageRoot)) {
        const cfgFiles: Array<{ fp: string; mtime: number }> = [];
        try {
          for (const userDir of fs.readdirSync(storageRoot)) {
            if (!userDir.startsWith('user-')) continue;
            const scopedDir = path.join(storageRoot, userDir, 'scoped');
            if (!fs.existsSync(scopedDir)) continue;
            for (const scopeId of fs.readdirSync(scopedDir)) {
              const cand = path.join(scopedDir, scopeId, 'wb-product-config.json');
              if (fs.existsSync(cand)) {
                try {
                  cfgFiles.push({ fp: cand, mtime: fs.statSync(cand).mtimeMs });
                } catch {
                  // ignore
                }
              }
            }
          }
        } catch {
          // ignore
        }
        cfgFiles.sort((a, b) => b.mtime - a.mtime);
        for (const f of cfgFiles.slice(0, 2)) {
          try {
            const raw = JSON.parse(fs.readFileSync(f.fp, 'utf8')) as {
              'product-config-snapshot'?: { data?: WbProductCfg };
            };
            const data = raw?.['product-config-snapshot']?.data;
            if (data) mergeProductConfig(data);
          } catch {
            // ignore malformed snapshot
          }
        }
      }

      // 2. Secondary source: ~/.workbuddy/cache/acc-product-config-v3-*.json
      if (fs.existsSync(cacheDir)) {
        const accFiles = fs
          .readdirSync(cacheDir)
          .filter((f) => f.startsWith('acc-product-config-v3-') && f.endsWith('.json'))
          .map((f) => {
            const fp = path.join(cacheDir, f);
            let mtime = 0;
            try {
              mtime = fs.statSync(fp).mtimeMs;
            } catch {
              // ignore
            }
            return { fp, mtime };
          })
          .sort((a, b) => b.mtime - a.mtime);

        if (accFiles[0]) {
          try {
            const cfg = JSON.parse(fs.readFileSync(accFiles[0].fp, 'utf8')) as WbProductCfg;
            mergeProductConfig(cfg);
          } catch {
            // ignore
          }
        }
      }

      const customModelsPath = path.join(wbDir, 'models.json');
      if (fs.existsSync(customModelsPath)) {
        const customRaw = JSON.parse(fs.readFileSync(customModelsPath, 'utf8')) as Array<{
          id?: string;
          name?: string;
          vendor?: string;
        }>;
        if (Array.isArray(customRaw)) {
          for (const cm of customRaw) {
            const id = String(cm.id || cm.name || '').trim();
            if (!id || seen.has(id)) continue;
            seen.add(id);
            models.push({
              id,
              name: cm.name || id,
              multiplier: '0.00x',
              tags: ['自定义', ...(cm.vendor ? [cm.vendor] : [])],
              vendor: cm.vendor,
            });
          }
        }
      }

      const settingsPath = path.join(wbDir, 'settings.json');
      if (fs.existsSync(settingsPath)) {
        const st = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
          claw?: { legacyOwnerUid?: string };
        };
        if (st.claw?.legacyOwnerUid) {
          meta.accountLabel = '已登录 WorkBuddy 个人账户';
        }
      }
      // Read real local account tier & nickname from ~/.workbuddy/storage/skeleton/account-snapshot.json
      const snapPath = path.join(wbDir, 'storage', 'skeleton', 'account-snapshot.json');
      let editionTag = '';
      if (fs.existsSync(snapPath)) {
        try {
          const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8')) as {
            primary?: { nickname?: string; editionType?: string; isPro?: boolean; type?: string };
          };
          const p = snap.primary;
          if (p) {
            editionTag = p.isPro ? 'Pro 订阅' : p.editionType === 'free' ? '个人免费版' : p.editionType || '个人账户';
            const nick = String(p.nickname || '').trim();
            if (nick) meta.accountLabel = `${nick} (${p.type || 'personal'})`;
          }
        } catch {
          // ignore malformed snapshot
        }
      }
      const freeModelsCount = models.filter((m) => m.multiplier === '0.00x' || m.multiplier === '0x').length;
      const wbProjRoot = path.join(wbDir, 'projects');
      const wbSessionCount = safeCountFilesUnder(wbProjRoot, '.jsonl', 2);
      // Tally recent local WorkBuddy token consumption directly from ~/.workbuddy/projects/*/*.jsonl
      let recentWbTokens = 0;
      if (fs.existsSync(wbProjRoot)) {
        try {
          const jsonls: Array<{ fp: string; mtime: number }> = [];
          const walkWb = (dir: string, depth: number) => {
            if (depth > 2 || jsonls.length > 80) return;
            for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
              const fp = path.join(dir, ent.name);
              if (ent.isDirectory()) walkWb(fp, depth + 1);
              else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
                try {
                  jsonls.push({ fp, mtime: fs.statSync(fp).mtimeMs });
                } catch {
                  // ignore
                }
              }
            }
          };
          walkWb(wbProjRoot, 0);
          jsonls.sort((a, b) => b.mtime - a.mtime);
          const sevenDaysAgo = Date.now() - 7 * 86400 * 1000;
          for (const item of jsonls.slice(0, 12)) {
            if (item.mtime < sevenDaysAgo) continue;
            try {
              const stat = fs.statSync(item.fp);
              if (stat.size > 4 * 1024 * 1024) continue;
              const rawLines = fs.readFileSync(item.fp, 'utf8').split(/\r?\n/);
              for (const ln of rawLines) {
                if (!ln || !ln.includes('usage')) continue;
                try {
                  const o = JSON.parse(ln) as {
                    usage?: { input_tokens?: number; output_tokens?: number; prompt_tokens?: number; completion_tokens?: number };
                    message?: { usage?: { input_tokens?: number; output_tokens?: number; prompt_tokens?: number; completion_tokens?: number } };
                  };
                  const u = o.usage || o.message?.usage;
                  if (u) {
                    recentWbTokens +=
                      Number(u.input_tokens || u.prompt_tokens || 0) +
                      Number(u.output_tokens || u.completion_tokens || 0);
                  }
                } catch {
                  // skip malformed line
                }
              }
            } catch {
              // skip unreadable file
            }
          }
        } catch {
          // non-fatal
        }
      }
      if (models.length > 0) {
        meta.availableModels = models;
        meta.planLabel = editionTag ? `${editionTag} · ${models.length} 模型` : `${models.length} 个模型已同步`;
      } else if (editionTag) {
        meta.planLabel = editionTag;
      }
      const wbParts: string[] = [];
      if (freeModelsCount > 0) wbParts.push(`含 ${freeModelsCount} 个 0.00x 免费模型`);
      if (recentWbTokens > 0) wbParts.push(`近 7 日本地已耗 ${formatCompactUsageTokens(recentWbTokens)}`);
      if (wbSessionCount > 0) wbParts.push(`本机累计 ${wbSessionCount} 次会话`);
      wbParts.push('模型与倍率已本地同步（剩余积分仅存客户端内存，未明文落盘）');
      meta.quotaNote = wbParts.join(' · ');
      return meta;
    }

    if (agentId === 'agy' || agentId === 'gemini') {
      const gAccPath = path.join(home, '.gemini', 'google_accounts.json');
      if (fs.existsSync(gAccPath)) {
        const gAcc = JSON.parse(fs.readFileSync(gAccPath, 'utf8')) as { active?: string };
        if (gAcc.active && gAcc.active.trim()) {
          meta.accountLabel = gAcc.active.trim();
        }
      }
      if (agentId === 'agy') {
        const agySettingsPath = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
        if (fs.existsSync(agySettingsPath)) {
          const agySt = JSON.parse(fs.readFileSync(agySettingsPath, 'utf8')) as { model?: string };
          if (agySt.model && agySt.model.trim()) {
            meta.defaultModel = agySt.model.trim();
            meta.availableModels = [
              { id: agySt.model.trim(), name: agySt.model.trim(), tags: ['当前默认'], isDefault: true },
            ];
          }
        }
        meta.planLabel = 'Google Antigravity';
        if (!meta.accountLabel) meta.accountLabel = 'Google 本机登录';
        const agyDb = path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db');
        const agyRow = queryLocalSqliteRow(
          agyDb,
          "SELECT count(*), SUM(CASE WHEN last_modified_time >= datetime('now','-7 days') THEN 1 ELSE 0 END) FROM conversation_summaries WHERE COALESCE(nesting_depth,0)=0 AND COALESCE(parent_conversation_id,'')='' AND COALESCE(source,'')!='CORTEX_TRAJECTORY_SOURCE_CLI';"
        );
        const agyTotal = Number(agyRow[0] || 0);
        const agy7d = Number(agyRow[1] || 0);
        meta.quotaNote =
          agyTotal > 0
            ? `近7天 ${agy7d} 场对话 · 累计 ${agyTotal} 场 · 配额由 Google 账号托管`
            : '配额与账号验证状态由 Antigravity / Google 账号实时托管';
      } else {
        meta.planLabel = 'Gemini CLI';
        if (!meta.accountLabel) meta.accountLabel = 'Google 本机登录';
        meta.quotaNote = '配额由 Google 账号 / Gemini API 托管';
      }
      return meta;
    }

    if (agentId === 'claude') {
      const claudeStPath = path.join(home, '.claude', 'settings.json');
      if (fs.existsSync(claudeStPath)) {
        const st = JSON.parse(fs.readFileSync(claudeStPath, 'utf8')) as { env?: Record<string, string> };
        const e = st.env || {};
        const host = safeHostFromUrl(e.ANTHROPIC_BASE_URL);
        meta.accountLabel = host ? `路由: ${host}` : 'Anthropic 官方账户';
        meta.planLabel = host ? '自定义代理网关' : 'Claude 订阅 / API';
        const modelMap = new Map<string, Set<string>>();
        const pushM = (val: string | undefined, tag: string) => {
          const id = (val || '').trim();
          if (!id) return;
          const set = modelMap.get(id) || new Set<string>();
          set.add(tag);
          modelMap.set(id, set);
        };
        pushM(e.ANTHROPIC_MODEL, '主力');
        pushM(e.ANTHROPIC_DEFAULT_OPUS_MODEL, 'Opus');
        pushM(e.ANTHROPIC_DEFAULT_SONNET_MODEL, 'Sonnet');
        pushM(e.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'Haiku');
        pushM(e.CLAUDE_CODE_SUBAGENT_MODEL, 'Subagent');
        const list: DiscoveredAgentModelInfo[] = [];
        for (const [id, tagSet] of modelMap.entries()) {
          list.push({
            id,
            name: id,
            tags: Array.from(tagSet),
            isDefault: id === (e.ANTHROPIC_MODEL || '').trim(),
          });
        }
        if (list.length > 0) {
          meta.availableModels = list;
          meta.defaultModel = (e.ANTHROPIC_MODEL || list[0].id).trim();
        }
        meta.quotaNote = host
          ? `当前 Claude CLI 已转发至 ${host}，额度按该平台计费`
          : '额度由 Anthropic 账号实时托管';
      } else {
        const claudeJsonPath = path.join(home, '.claude.json');
        if (fs.existsSync(claudeJsonPath)) {
          try {
            const cj = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8')) as {
              oauthAccount?: { emailAddress?: string; organizationName?: string };
            };
            const email = cj.oauthAccount?.emailAddress?.trim();
            const org = cj.oauthAccount?.organizationName?.trim();
            if (email) meta.accountLabel = email;
            if (org) meta.planLabel = `Claude · ${org}`;
          } catch {
            // ignore
          }
        }
        if (!meta.accountLabel) meta.accountLabel = 'Anthropic 官方账户';
        if (!meta.planLabel) meta.planLabel = 'Claude 订阅 / API';
        meta.quotaNote = '额度由 Anthropic 账号实时托管';
      }
      return meta;
    }

    if (agentId === 'codex') {
      const codexDir = path.join(home, '.codex');
      const tomlPath = path.join(codexDir, 'config.toml');
      const authPath = path.join(codexDir, 'auth.json');
      const modelsCachePath = path.join(codexDir, 'models_cache.json');
      const defaultModels: DiscoveredAgentModelInfo[] = [];
      const nuxModels: DiscoveredAgentModelInfo[] = [];
      let cacheModels: DiscoveredAgentModelInfo[] = [];
      let defaultModelId: string | undefined;
      let configTier: string | undefined;

      if (fs.existsSync(tomlPath)) {
        const raw = fs.readFileSync(tomlPath, 'utf8');
        const modelMatch = raw.match(/^\s*model\s*=\s*"([^"]+)"/m);
        const tierMatch = raw.match(/^\s*service_tier\s*=\s*"([^"]+)"/m);
        const effortMatch = raw.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m);
        const modelId = modelMatch?.[1]?.trim();
        const tier = tierMatch?.[1]?.trim();
        const effort = effortMatch?.[1]?.trim();
        if (tier) {
          configTier = tier;
          meta.planLabel = `Tier: ${tier}`;
        }
        if (modelId) {
          defaultModelId = modelId;
          meta.defaultModel = modelId;
          const tags = ['当前默认'];
          if (effort) tags.push(`推理: ${effort}`);
          if (tier) tags.push(tier);
          defaultModels.push({ id: modelId, name: modelId, tags, isDefault: true });
        }
        for (const slug of parseCodexTomlNuxModels(raw)) {
          nuxModels.push({ id: slug, name: slug });
        }
        meta.accountLabel = 'OpenAI / ChatGPT 本机登录';
        meta.quotaNote = '订阅额度由 OpenAI / ChatGPT 云端托管';
      }

      if (fs.existsSync(authPath)) {
        try {
          const authJson = JSON.parse(fs.readFileSync(authPath, 'utf8')) as {
            auth_mode?: string;
            OPENAI_API_KEY?: string | null;
            tokens?: { id_token?: string };
          };
          const authMode = String(authJson.auth_mode || '').trim().toLowerCase();
          if (authJson.tokens?.id_token) {
            const claims = decodeJwtPayloadSafe(authJson.tokens.id_token);
            const email = typeof claims?.email === 'string' ? claims.email.trim() : '';
            const authClaim =
              claims && typeof claims['https://api.openai.com/auth'] === 'object' && claims['https://api.openai.com/auth'] !== null
                ? (claims['https://api.openai.com/auth'] as Record<string, unknown>)
                : null;
            const rawPlan =
              typeof authClaim?.chatgpt_plan_type === 'string'
                ? authClaim.chatgpt_plan_type.trim()
                : '';
            if (email) {
              meta.accountLabel = email;
            } else if (!meta.accountLabel) {
              meta.accountLabel = 'OpenAI / ChatGPT 本机登录';
            }
            if (rawPlan) {
              const prettyPlan = `ChatGPT ${rawPlan.charAt(0).toUpperCase()}${rawPlan.slice(1)}`;
              meta.planLabel = configTier ? `${prettyPlan} · ${configTier}` : prettyPlan;
            } else if (!meta.planLabel) {
              meta.planLabel = configTier ? `ChatGPT · ${configTier}` : 'ChatGPT 订阅';
            }
            meta.quotaNote = '订阅额度由 OpenAI / ChatGPT 云端托管';
          } else if (authMode === 'api_key' || Boolean(authJson.OPENAI_API_KEY)) {
            meta.accountLabel = 'OpenAI API Key 认证';
            meta.planLabel = configTier ? `OpenAI API · ${configTier}` : 'OpenAI API 按量计费';
            meta.quotaNote = '按 OpenAI API 实际 Token 用量计费';
          }
        } catch {
          // Non-fatal: ignore malformed auth.json
        }
      }

      if (fs.existsSync(modelsCachePath)) {
        cacheModels = parseCodexModelsCache(fs.readFileSync(modelsCachePath, 'utf8'));
      }

      const merged = mergeDiscoveredModels([defaultModels, cacheModels, nuxModels], defaultModelId);
      if (merged.length > 0) {
        meta.availableModels = merged;
        if (!meta.defaultModel) meta.defaultModel = merged[0].id;
      }
      // Enrich Codex with real local 7-day & cumulative token consumption from ~/.codex/state_*.sqlite
      try {
        if (fs.existsSync(codexDir)) {
          const stateDbs = fs
            .readdirSync(codexDir)
            .filter((f) => /^state_\d+\.sqlite$/i.test(f))
            .sort();
          if (stateDbs.length > 0) {
            const dbPath = path.join(codexDir, stateDbs[stateDbs.length - 1]);
            const row = queryLocalSqliteRow(
              dbPath,
              "SELECT count(*), COALESCE(SUM(tokens_used),0), SUM(CASE WHEN updated_at >= strftime('%s','now','-7 days') THEN 1 ELSE 0 END), COALESCE(SUM(CASE WHEN updated_at >= strftime('%s','now','-7 days') THEN tokens_used ELSE 0 END),0) FROM threads;"
            );
            const totThreads = Number(row[0] || 0);
            const day7Threads = Number(row[2] || 0);
            const day7Tok = Number(row[3] || 0);
            if (totThreads > 0) {
              meta.quotaNote = `近7天消耗 ${formatCompactUsageTokens(day7Tok)}（${day7Threads} 会话）· 累计 ${totThreads} 会话`;
            }
          }
        }
      } catch {
        // non-fatal
      }
      return meta;
    }

    if (agentId === 'opencode') {
      const ocPath = path.join(home, '.config', 'opencode', 'opencode.json');
      if (fs.existsSync(ocPath)) {
        const oc = JSON.parse(fs.readFileSync(ocPath, 'utf8')) as {
          provider?: Record<
            string,
            { name?: string; options?: { baseURL?: string }; models?: Record<string, { name?: string }> }
          >;
        };
        const list: DiscoveredAgentModelInfo[] = [];
        const hosts = new Set<string>();
        const providerCount = Object.keys(oc.provider || {}).length;
        for (const [pkey, pval] of Object.entries(oc.provider || {})) {
          const h = safeHostFromUrl(pval?.options?.baseURL);
          if (h) hosts.add(h);
          for (const [mid, mval] of Object.entries(pval?.models || {})) {
            list.push({
              id: mid,
              name: mval?.name || mid,
              tags: [pval?.name || pkey],
            });
          }
        }
        if (hosts.size > 0) meta.accountLabel = `Provider: ${Array.from(hosts).slice(0, 2).join(', ')}`;
        if (list.length > 0) {
          meta.availableModels = list;
          meta.defaultModel = list[0].id;
        }
        meta.planLabel = providerCount > 0 ? `${providerCount} 个自定义网关` : 'OpenCode 多模型 CLI';
        meta.quotaNote = '按 OpenCode 配置的自定义模型网关计费';
      } else {
        const ocAuthPath = path.join(home, '.local', 'share', 'opencode', 'auth.json');
        if (fs.existsSync(ocAuthPath)) {
          meta.accountLabel = 'OpenCode 本机认证';
          meta.planLabel = 'OpenCode 多模型 CLI';
          meta.quotaNote = '按 OpenCode 绑定的模型服务商计费';
        }
      }
      return meta;
    }

    if (agentId === 'ollama') {
      if (ollamaModels.length > 0) {
        meta.planLabel = '本机免费算力';
        meta.quotaNote = '本地 Ollama 模型无限次调用（0 积分消耗）';
        meta.availableModels = ollamaModels.map((m, i) => ({
          id: m,
          name: m,
          multiplier: '0.00x',
          tags: ['本机免费'],
          isDefault: i === 0,
        }));
      }
      return meta;
    }

    if (apiBaseUrl || defaultModel) {
      const host = safeHostFromUrl(apiBaseUrl);
      if (host) meta.accountLabel = `网关: ${host}`;
      meta.planLabel = 'OpenAI 兼容 API';
      if (defaultModel) {
        meta.availableModels = [{ id: defaultModel, name: defaultModel, tags: ['已绑定'], isDefault: true }];
      }
      meta.quotaNote = '按所配 API 平台计费（点「改 API/模型」可拉取完整模型列表并测试连接）';
    }
  } catch {
    // Non-fatal metadata enrichment failure
  }
  return meta;
}

/**
 * Scan the local computer across PATH, common bin dirs, macOS /Applications, home dotdirs,
 * and local Ollama service to discover all installed AI Agents and verify their real runnability.
 */
export async function discoverLocalAgents(options: {
  settings?: Partial<SynapseSettings>;
  customAgents?: CustomAgentSpec[];
  forceRefresh?: boolean;
} = {}): Promise<AgentDiscoveryResponse> {
  const forceRefresh = Boolean(options.forceRefresh);
  if (forceRefresh) {
    clearAgentDiscoveryModelCaches();
  }
  const home = os.homedir();
  const env = getAugmentedEnv(options.settings?.proxyUrl || '');
  const sep = process.platform === 'win32' ? ';' : ':';
  const searchDirs = Array.from(
    new Set(
      [
        path.join(home, 'bin'),
        path.join(home, '.local', 'bin'),
        path.join(home, '.bun', 'bin'),
        path.join(home, '.cargo', 'bin'),
        path.join(home, '.npm-global', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        ...(env.PATH || '').split(sep),
      ].filter(Boolean)
    )
  );

  const ollamaModelsPromise = probeOllamaModels();

  const discoveredBuiltins = await Promise.all(
    BUILTIN_AGENT_FINGERPRINTS.map(async (fp): Promise<DiscoveredAgentInfo> => {
      const explicitPath =
        fp.id === 'agy'
          ? options.settings?.agyBinaryPath
          : fp.id === 'claude'
          ? options.settings?.claudeBinaryPath
          : fp.id === 'codex'
          ? options.settings?.codexBinaryPath
          : undefined;

      const extraPaths = [
        ...(explicitPath ? [explicitPath.replace(/^~/, home)] : []),
        ...(fp.extraBinPaths ? fp.extraBinPaths(home) : []),
      ];

      const candidateBins =
        fp.binNames.length > 0 || extraPaths.length > 0
          ? findCandidateBinaries(fp.binNames, extraPaths, searchDirs)
          : [];
      let binaryPath: string | null = candidateBins[0] || null;
      const appPath = findMacApp(fp.appNames, fp.extraAppPaths ? fp.extraAppPaths(home) : undefined);
      const configDir = findConfigDir(fp.configDirs);

      let tier: AgentCapabilityTier = 'detected-only';
      let runnable = false;
      let version: string | null = null;
      let healthNote = '未在本机检测到安装';
      let effectiveDriver = fp.driver;
      let defaultModel = fp.defaultModel;

      if (fp.id === 'ollama') {
        const models = await ollamaModelsPromise;
        if (models.length > 0) {
          tier = 'api-ready';
          runnable = true;
          defaultModel = models[0];
          version = `${models.length} 本地模型在线`;
          healthNote = `Ollama 服务在线 (${models.slice(0, 3).join(', ')})`;
        } else if (binaryPath || appPath || configDir) {
          tier = 'detected-only';
          runnable = false;
          healthNote = '已安装 Ollama，但本地服务未启动（运行 ollama serve 即可使用）';
        }
      } else if (candidateBins.length > 0 && (fp.driver === 'native-cli' || fp.driver === 'generic-cli')) {
        let lastProbeError = '';
        let passedProbe: { path: string; version?: string } | null = null;
        for (const cand of candidateBins.slice(0, 3)) {
          const probe = await probeCliRunnable(cand, env, fp.probeArgs);
          if (probe.ok) {
            passedProbe = { path: cand, version: probe.version };
            break;
          }
          lastProbeError = probe.error || '无法启动';
        }

        if (passedProbe) {
          binaryPath = passedProbe.path;
          version = passedProbe.version || null;
          const authCheck = checkCliAuthReady(fp.id, home, env);
          if (authCheck.ok) {
            tier = 'cli-ready';
            runnable = true;
            healthNote = `CLI 就绪 (${path.basename(passedProbe.path)})`;
          } else if (hasConfiguredApiForProvider(options.settings, fp.apiProviderId)) {
            tier = 'api-ready';
            runnable = true;
            effectiveDriver = 'api-provider';
            healthNote = `CLI 未登录，已自动回退 API 桥接就绪 (${fp.apiProviderId})`;
          } else {
            tier = 'detected-only';
            runnable = false;
            healthNote = authCheck.hint || `CLI 已安装但尚未登录认证 (${path.basename(passedProbe.path)})`;
          }
        } else if (hasConfiguredApiForProvider(options.settings, fp.apiProviderId)) {
          tier = 'api-ready';
          runnable = true;
          effectiveDriver = 'api-provider';
          healthNote = `CLI 异常 (${lastProbeError || '不可执行'})，已自动回退 API 桥接就绪`;
        } else {
          tier = 'detected-only';
          runnable = false;
          healthNote = `检测到 CLI 但体检异常: ${lastProbeError || '无法启动'}`;
        }
      } else if (hasConfiguredApiForProvider(options.settings, fp.apiProviderId)) {
        tier = 'api-ready';
        runnable = true;
        effectiveDriver = 'api-provider';
        healthNote = appPath
          ? `已装桌面端 + API 桥接就绪 (${fp.apiProviderId})`
          : `API 桥接就绪 (${fp.apiProviderId})`;
      } else if (appPath || configDir) {
        tier = 'detected-only';
        runnable = false;
        let isRunningApp = false;
        if (appPath && process.platform !== 'win32') {
          try {
            const appBase = `/${path.basename(appPath).toLowerCase()}/`;
            const psOut = execFileSync('ps', ['-Ao', 'comm'], {
              encoding: 'utf8',
              timeout: 800,
              stdio: ['ignore', 'pipe', 'ignore'],
            }).toLowerCase();
            isRunningApp = psOut.includes(appBase);
          } catch {
            // ignore
          }
        }
        healthNote = appPath
          ? isRunningApp
            ? `桌面端正在运行 (${path.basename(appPath)})，点击「配 API」后可直接加入舰队协同`
            : `已检测到桌面端 (${path.basename(appPath)})，配置 API Key 或安装 CLI 后即可使用`
          : `已检测到配置目录 (${path.basename(configDir || '')})，安装 CLI 或配置 API Key 即可使用`;
      } else if (fp.id === 'api') {
        tier = hasConfiguredApiForProvider(options.settings, 'custom') ? 'api-ready' : 'detected-only';
        runnable = tier === 'api-ready';
        healthNote = runnable ? '自定义 OpenAI 兼容 API 已配置' : '在设置中心配置兼容 API Key 即可使用';
      }

      const apiCreds =
        tier === 'api-ready' && fp.apiProviderId && fp.id !== 'ollama'
          ? resolveApiCredentialsForProvider(options.settings, fp.apiProviderId)
          : {};
      if (apiCreds.defaultModel && !defaultModel) {
        defaultModel = apiCreds.defaultModel;
      }

      const localMeta = inspectLocalAgentMetadata(
        fp.id,
        home,
        fp.id === 'ollama' ? await ollamaModelsPromise : [],
        apiCreds.baseUrl,
        defaultModel
      );
      if (localMeta.defaultModel) {
        defaultModel = localMeta.defaultModel;
      }

      let availableModels = localMeta.availableModels;
      let accountLabel = localMeta.accountLabel;
      let planLabel = localMeta.planLabel;
      let quotaNote = localMeta.quotaNote;

      // Best-effort live model catalog enrichment (short timeouts + cached + safe fallbacks)
      if (fp.id === 'agy' && binaryPath && tier === 'cli-ready') {
        const agyCliModels = await probeAgyCliModels(binaryPath, env, forceRefresh);
        if (agyCliModels.length > 0) {
          // Resolve any display-label defaultModel (e.g. "Gemini 4 Neon (Medium)") to its canonical CLI id
          const normDefault = String(defaultModel || '').trim().toLowerCase();
          const matchedDefault = agyCliModels.find(
            (m) =>
              m.id.toLowerCase() === normDefault ||
              m.name.toLowerCase() === normDefault
          );
          defaultModel = matchedDefault ? matchedDefault.id : agyCliModels[0].id;
          availableModels = agyCliModels.map((m) => ({
            ...m,
            isDefault: m.id === defaultModel,
          }));
          planLabel = `Google Antigravity · ${availableModels.length} 个模型`;
        }
      } else if (fp.id === 'claude') {
        try {
          let settingsEnv: Record<string, string> = {};
          const claudeStPath = path.join(home, '.claude', 'settings.json');
          if (fs.existsSync(claudeStPath)) {
            const st = JSON.parse(fs.readFileSync(claudeStPath, 'utf8')) as { env?: Record<string, string> };
            if (st?.env && typeof st.env === 'object') {
              settingsEnv = st.env;
            }
          }
          const claudeBaseUrl = String(
            settingsEnv.ANTHROPIC_BASE_URL || env.ANTHROPIC_BASE_URL || ''
          ).trim();
          const claudeAuthToken = String(
            settingsEnv.ANTHROPIC_AUTH_TOKEN ||
              settingsEnv.ANTHROPIC_API_KEY ||
              env.ANTHROPIC_AUTH_TOKEN ||
              env.ANTHROPIC_API_KEY ||
              ''
          ).trim();
          if (claudeBaseUrl && claudeAuthToken && isNonAnthropicGatewayUrl(claudeBaseUrl)) {
            const proxyModels = await probeClaudeProxyModels(
              claudeBaseUrl,
              claudeAuthToken,
              forceRefresh
            );
            if (proxyModels.length > 0) {
              availableModels = mergeDiscoveredModels(
                [availableModels || [], proxyModels],
                defaultModel
              );
              if (!defaultModel && availableModels[0]) {
                defaultModel = availableModels[0].id;
              }
              planLabel = `自定义代理网关 · ${availableModels.length} 个模型`;
            }
          }
        } catch {
          // Non-fatal Claude proxy probe fallback
        }
      } else if (fp.id === 'codex') {
        const sqliteSlugs = await probeCodexSqliteModels(home, forceRefresh);
        if (sqliteSlugs.length > 0) {
          availableModels = mergeDiscoveredModels(
            [
              availableModels || [],
              sqliteSlugs.map((slug) => ({ id: slug, name: slug, tags: ['历史使用'] })),
            ],
            defaultModel
          );
          if (!defaultModel && availableModels[0]) {
            defaultModel = availableModels[0].id;
          }
        }
      } else if (fp.id === 'opencode') {
        try {
          const ocPath = path.join(home, '.config', 'opencode', 'opencode.json');
          if (fs.existsSync(ocPath)) {
            const oc = JSON.parse(fs.readFileSync(ocPath, 'utf8')) as {
              provider?: Record<
                string,
                { name?: string; options?: { baseURL?: string; apiKey?: string } }
              >;
            };
            const probedLists: DiscoveredAgentModelInfo[][] = [];
            for (const [pkey, pval] of Object.entries(oc.provider || {}).slice(0, 4)) {
              const pBase = pval?.options?.baseURL?.trim();
              const pKey = pval?.options?.apiKey?.trim();
              if (pBase && pKey) {
                const live = await probeOpenAiCompatibleModels(pBase, pKey, forceRefresh);
                if (live.length > 0) {
                  probedLists.push(
                    live.map((m) => ({
                      ...m,
                      tags: Array.from(new Set([...(m.tags || []), pval?.name || pkey])),
                    }))
                  );
                }
              }
            }
            if (probedLists.length > 0) {
              availableModels = mergeDiscoveredModels(
                [availableModels || [], ...probedLists],
                defaultModel
              );
            }
          }
        } catch {
          // Non-fatal OpenCode probe fallback
        }
      } else if (tier === 'api-ready' && fp.apiProviderId && fp.id !== 'ollama') {
        if (apiCreds.baseUrl && apiCreds.apiKey) {
          const liveModels = await probeOpenAiCompatibleModels(
            apiCreds.baseUrl,
            apiCreds.apiKey,
            forceRefresh
          );
          if (liveModels.length > 0) {
            availableModels = mergeDiscoveredModels(
              [
                availableModels || (defaultModel ? [{ id: defaultModel, name: defaultModel, isDefault: true }] : []),
                liveModels,
              ],
              defaultModel
            );
            planLabel = `OpenAI 兼容 API · ${availableModels.length} 个模型`;
          }
        }
      }

      if (tier === 'cli-ready') {
        if (!planLabel) {
          planLabel =
            availableModels && availableModels.length > 0
              ? `本机 CLI · ${availableModels.length} 个模型`
              : '本机 CLI 已就绪';
        }
        if (!quotaNote) {
          quotaNote = '额度由对应 CLI 本机登录账号托管';
        }
      }

      return {
        id: fp.id,
        name: fp.name,
        vendor: fp.vendor,
        accentColor: fp.accentColor,
        driver: effectiveDriver,
        tier,
        runnable,
        binaryPath,
        appPath,
        configDir,
        version,
        healthNote,
        specialtyTags: [...fp.specialtyTags],
        cliArgsTemplate: fp.cliArgsTemplate ? [...fp.cliArgsTemplate] : undefined,
        apiProviderId: fp.apiProviderId,
        defaultModel,
        installHint: fp.installHint,
        accountLabel,
        planLabel,
        quotaNote,
        availableModels,
      };
    })
  );

  // Merge user-registered custom agents (if id matches a builtin agent, upgrade/override it in-place
  // while preserving its brand name, vendor, accent color, and animated character species!)
  const customList: DiscoveredAgentInfo[] = [];
  const overriddenBuiltinIds = new Set<string>();
  for (const spec of options.customAgents || []) {
    if (!spec || !spec.id) continue;
    let tier: AgentCapabilityTier = 'detected-only';
    let runnable = false;
    let healthNote = '自定义 Agent';
    let version: string | null = null;

    if (spec.driver === 'generic-cli' && spec.binaryPath) {
      const resolved = spec.binaryPath.replace(/^~/, home);
      if (fs.existsSync(resolved)) {
        const probe = await probeCliRunnable(resolved, env);
        tier = probe.ok ? 'cli-ready' : 'detected-only';
        runnable = probe.ok;
        version = probe.version || null;
        healthNote = probe.ok ? '自定义 CLI 就绪' : `CLI 异常: ${probe.error || '不可执行'}`;
      } else {
        healthNote = `未找到路径: ${spec.binaryPath}`;
      }
    } else if (spec.driver === 'api-provider') {
      tier = 'api-ready';
      runnable = true;
      healthNote = `API 桥接就绪 (${spec.defaultModel || 'default'})`;
    }

    const builtinMatch = discoveredBuiltins.find((b) => b.id.toLowerCase() === spec.id.toLowerCase());
    if (builtinMatch) {
      const hadNativeCli = builtinMatch.tier === 'cli-ready' && Boolean(builtinMatch.binaryPath);
      overriddenBuiltinIds.add(builtinMatch.id);
      builtinMatch.driver = spec.driver;
      builtinMatch.tier = tier;
      builtinMatch.runnable = runnable;
      if (spec.binaryPath) builtinMatch.binaryPath = spec.binaryPath;
      if (spec.cliArgsTemplate) builtinMatch.cliArgsTemplate = [...spec.cliArgsTemplate];
      if (spec.apiProviderId) builtinMatch.apiProviderId = spec.apiProviderId;
      if (spec.apiBaseUrl) builtinMatch.apiBaseUrl = spec.apiBaseUrl;
      if (spec.apiKey) {
        builtinMatch.apiKey = spec.apiKey;
        builtinMatch.hasApiKey = true;
      }
      if (spec.defaultModel) builtinMatch.defaultModel = spec.defaultModel;
      if (spec.driver === 'api-provider') {
        const customMeta = inspectLocalAgentMetadata(
          spec.id,
          home,
          [],
          spec.apiBaseUrl,
          spec.defaultModel
        );
        if (customMeta.accountLabel) builtinMatch.accountLabel = customMeta.accountLabel;
        if (customMeta.planLabel) builtinMatch.planLabel = customMeta.planLabel;
        if (customMeta.quotaNote) builtinMatch.quotaNote = customMeta.quotaNote;
        const liveCustomModels =
          spec.apiBaseUrl && spec.apiKey
            ? await probeOpenAiCompatibleModels(spec.apiBaseUrl, spec.apiKey, forceRefresh)
            : [];
        if (liveCustomModels.length > 0 || (customMeta.availableModels && !builtinMatch.availableModels?.length)) {
          builtinMatch.availableModels = mergeDiscoveredModels(
            [
              customMeta.availableModels || [],
              builtinMatch.availableModels || [],
              liveCustomModels,
            ],
            spec.defaultModel || builtinMatch.defaultModel
          );
        }
      }
      if (spec.name && spec.name !== spec.id) builtinMatch.name = spec.name;
      if (spec.specialtyTags && spec.specialtyTags.length > 0) {
        builtinMatch.specialtyTags = [...spec.specialtyTags];
      }
      builtinMatch.healthNote =
        spec.driver === 'api-provider' && hadNativeCli
          ? `自定义 API 覆盖 (${spec.defaultModel || 'default'}) · 可点「恢复默认」切回本机 CLI`
          : healthNote;
      builtinMatch.isCustom = true;
      continue;
    }

    const customMeta =
      spec.driver === 'api-provider'
        ? inspectLocalAgentMetadata(spec.id, home, [], spec.apiBaseUrl, spec.defaultModel)
        : {};
    let customAvailableModels = customMeta.availableModels;
    if (spec.driver === 'api-provider' && spec.apiBaseUrl && spec.apiKey) {
      const liveCustomModels = await probeOpenAiCompatibleModels(
        spec.apiBaseUrl,
        spec.apiKey,
        forceRefresh
      );
      if (liveCustomModels.length > 0) {
        customAvailableModels = mergeDiscoveredModels(
          [customMeta.availableModels || [], liveCustomModels],
          spec.defaultModel
        );
      }
    }

    customList.push({
      id: spec.id,
      name: spec.name || spec.id,
      vendor: spec.vendor || 'Custom',
      accentColor: spec.accentColor || '#6366f1',
      driver: spec.driver,
      tier,
      runnable,
      binaryPath: spec.binaryPath || null,
      version,
      healthNote,
      specialtyTags: spec.specialtyTags && spec.specialtyTags.length > 0 ? spec.specialtyTags : ['自定义协同'],
      cliArgsTemplate: spec.cliArgsTemplate,
      apiProviderId: spec.apiProviderId || 'custom',
      apiBaseUrl: spec.apiBaseUrl,
      apiKey: spec.apiKey,
      hasApiKey: Boolean(spec.apiKey),
      defaultModel: spec.defaultModel,
      isCustom: true,
      accountLabel: customMeta.accountLabel,
      planLabel: customMeta.planLabel,
      quotaNote: customMeta.quotaNote,
      availableModels: customAvailableModels,
    });
  }

  // Keep all detected/runnable agents plus core anchors (agy/claude/codex/gpt/deepseek/qwen/cursor/workbuddy)
  const coreVisible = new Set([
    'agy',
    'claude',
    'codex',
    'gpt',
    'deepseek',
    'qwen',
    'cursor',
    'workbuddy',
    'ollama',
    'api',
  ]);
  const filtered = discoveredBuiltins.filter(
    (a) => a.runnable || a.binaryPath || a.appPath || a.configDir || coreVisible.has(a.id)
  );

  // Sort: runnable cli-ready first, then api-ready, then detected-only
  const rank = (a: DiscoveredAgentInfo): number => {
    if (a.tier === 'cli-ready') return 0;
    if (a.tier === 'api-ready') return 1;
    if (a.binaryPath || a.appPath || a.configDir) return 2;
    return 3;
  };
  const rawAgents = [...filtered, ...customList]
    .map((agent) => ({
      ...agent,
      availableModels: ensureDefaultModelIncluded(agent.availableModels, agent.defaultModel),
    }));

  const agents = (
    await Promise.all(
      rawAgents.map(async (agent) => {
        if (!agent.runnable || agent.liveHealth) return agent;
        const preflight = await detectLocalPreflightHealth(agent, home);
        return preflight ? { ...agent, liveHealth: preflight } : agent;
      })
    )
  ).sort((a, b) => rank(a) - rank(b));

  return {
    scannedAt: new Date().toISOString(),
    agents,
    readyCount: agents.filter((a) => a.runnable).length,
    detectedCount: agents.filter((a) => Boolean(a.binaryPath || a.appPath || a.configDir || a.runnable)).length,
  };
}
