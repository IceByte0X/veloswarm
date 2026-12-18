import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FleetMissionTemplate } from '@synapse/shared-protocol';

export type IndexedSkillSource =
  | 'workflow'
  | 'workspace-skill'
  | 'claude-cmd'
  | 'agents-skill'
  | 'workbuddy-skill'
  | 'codex-skill'
  | 'agy-skill';

export interface IndexedSkillRecord {
  id: string;
  cmd: string;
  name: string;
  description: string;
  argumentHint?: string;
  source: IndexedSkillSource;
  sourceLabel: string;
  category: string;
  path: string;
  prompt: string;
  workflowId?: string;
}

export interface IndexedSkillQueryOptions {
  q?: string;
  source?: string;
  category?: string;
  limit?: number;
  offset?: number;
  includePrompt?: boolean;
}

export interface IndexedSkillQueryResult {
  skills: IndexedSkillRecord[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  sources: Array<{ source: IndexedSkillSource; label: string; count: number }>;
  categories: Array<{ category: string; count: number }>;
  indexedAt: string;
}

const SOURCE_LABELS: Record<IndexedSkillSource, string> = {
  'claude-cmd': 'Claude Code',
  'agents-skill': 'Agents 通用',
  'workbuddy-skill': 'WorkBuddy',
  'codex-skill': 'Codex',
  'agy-skill': 'Antigravity',
  'workspace-skill': '工作区 / 自定义',
  workflow: '工作流',
};

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.obsidian',
  '_synapse_bridge',
  '_antigravity_bridge',
  'dist',
  'build',
  '__pycache__',
  '.venv',
]);

function toSlug(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/^\/+/, '')
      .replace(/[^a-z0-9_\u4e00-\u9fa5:-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'skill'
  );
}

function parseFrontmatterLight(raw: string): { meta: Record<string, string>; body: string } {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: raw };
  const meta: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    meta[kv[1].trim()] = kv[2].trim().replace(/^["']|["']$/g, '');
  }
  return { meta, body: m[2] };
}

function isDirFollowSymlink(fullPath: string, dirent: fs.Dirent): boolean {
  if (dirent.isDirectory()) return true;
  if (dirent.isSymbolicLink()) {
    try {
      return fs.statSync(fullPath).isDirectory();
    } catch {
      return false;
    }
  }
  return false;
}

function isFileFollowSymlink(fullPath: string, dirent: fs.Dirent): boolean {
  if (dirent.isFile()) return true;
  if (dirent.isSymbolicLink()) {
    try {
      return fs.statSync(fullPath).isFile();
    } catch {
      return false;
    }
  }
  return false;
}

interface GlobalSkillCacheEntry {
  indexedAt: string;
  mtimeMs: number;
  skills: IndexedSkillRecord[];
}

let globalSkillCache: GlobalSkillCacheEntry | null = null;
const GLOBAL_CACHE_TTL_MS = 60_000;

export function invalidateGlobalSkillIndexCache(): void {
  globalSkillCache = null;
}

/**
 * Recursively scan a skill root directory up to `maxDepth`, supporting symlinked directories,
 * nested skill packs (e.g. ~/.claude/skills/<category>/<skill>/SKILL.md), and flat .md command files.
 */
export function scanSkillsRootRecursive(options: {
  rootDir: string;
  source: IndexedSkillSource;
  mode: 'nested-skill' | 'flat-md';
  maxDepth?: number;
  maxFiles?: number;
  categoryPrefix?: string;
  isBlockedPath?: (absPath: string) => boolean;
}): IndexedSkillRecord[] {
  const { rootDir, source, mode } = options;
  const maxDepth = options.maxDepth ?? 4;
  const maxFiles = options.maxFiles ?? 4000;
  const out: IndexedSkillRecord[] = [];
  if (!fs.existsSync(rootDir)) return out;

  const visitedRealDirs = new Set<string>();
  const sourceLabel = SOURCE_LABELS[source] || source;

  const parseFile = (filePath: string, relDir: string, fallbackName: string): void => {
    if (options.isBlockedPath?.(filePath)) return;
    let raw: string;
    try {
      const stat = fs.statSync(filePath);
      if (stat.size > 512 * 1024) return;
      raw = fs.readFileSync(filePath, 'utf-8');
    } catch {
      return;
    }
    const { meta, body } = parseFrontmatterLight(raw);
    const trimmedBody = body.trim();
    if (!trimmedBody) return;

    const name = String(meta.name || fallbackName).trim() || fallbackName;
    const firstLine = trimmedBody.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#')) || '';
    const description = String(
      meta.description || meta.description_zh || firstLine.slice(0, 110) || `Skill (${fallbackName})`
    )
      .trim()
      .slice(0, 160);
    const argHint = String(meta['argument-hint'] || meta.argumentHint || meta.args || '').trim() || undefined;
    const relParts = relDir.split(path.sep).filter(Boolean);
    const topCategory =
      options.categoryPrefix ||
      (relParts.length >= 2 ? relParts[0] : relParts.length === 1 ? '通用' : '通用');
    const uniqueKey = relParts.length > 0 ? relParts.join(':') : fallbackName;
    const slug = toSlug(String(meta.cmd || meta.slug || name || fallbackName));
    const uniqueSlug = toSlug(uniqueKey);

    out.push({
      id: `${source}:${uniqueSlug}`,
      cmd: `/${slug}`,
      name,
      description,
      argumentHint: argHint,
      source,
      sourceLabel,
      category: topCategory,
      path: filePath,
      prompt: trimmedBody.slice(0, 6000),
    });
  };

  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth || out.length >= maxFiles) return;
    let realDir: string;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      realDir = dir;
    }
    if (visitedRealDirs.has(realDir)) return;
    visitedRealDirs.add(realDir);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const ent of entries) {
      if (out.length >= maxFiles) return;
      if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);

      if (mode === 'flat-md' && depth === 0 && isFileFollowSymlink(full, ent) && /\.md$/i.test(ent.name)) {
        const base = ent.name.replace(/\.md$/i, '');
        if (!/^readme/i.test(base) && !/^license/i.test(base)) {
          parseFile(full, '', base);
        }
        continue;
      }

      if (mode === 'nested-skill' && isFileFollowSymlink(full, ent) && /^skill\.md$/i.test(ent.name)) {
        const relDir = path.relative(rootDir, dir);
        const fallbackName = path.basename(dir);
        parseFile(full, relDir, fallbackName);
        continue;
      }

      if (isDirFollowSymlink(full, ent)) {
        walk(full, depth + 1);
      }
    }
  };

  walk(rootDir, 0);
  return out;
}

/**
 * Scan all global user-level local skill roots across Claude Code, Agents, WorkBuddy,
 * Codex, Antigravity (including plugins), and Synapse custom skills, with TTL caching.
 */
export function scanGlobalLocalSkills(options: { homeDir?: string; refresh?: boolean } = {}): {
  skills: IndexedSkillRecord[];
  indexedAt: string;
} {
  const home = options.homeDir || os.homedir();
  const useDefaultCache = !options.homeDir;
  if (
    useDefaultCache &&
    !options.refresh &&
    globalSkillCache &&
    Date.now() - globalSkillCache.mtimeMs < GLOBAL_CACHE_TTL_MS
  ) {
    return { skills: globalSkillCache.skills, indexedAt: globalSkillCache.indexedAt };
  }

  const all: IndexedSkillRecord[] = [];
  const seenPath = new Set<string>();
  const appendUnique = (items: IndexedSkillRecord[]) => {
    for (const item of items) {
      const key = item.path;
      if (seenPath.has(key)) continue;
      seenPath.add(key);
      all.push(item);
    }
  };

  appendUnique(
    scanSkillsRootRecursive({
      rootDir: path.join(home, '.synapse-agent', 'skills'),
      source: 'workspace-skill',
      mode: 'nested-skill',
      maxDepth: 4,
    })
  );
  appendUnique(
    scanSkillsRootRecursive({
      rootDir: path.join(home, '.claude', 'commands'),
      source: 'claude-cmd',
      mode: 'flat-md',
      maxDepth: 2,
      categoryPrefix: 'commands',
    })
  );
  appendUnique(
    scanSkillsRootRecursive({
      rootDir: path.join(home, '.claude', 'skills'),
      source: 'claude-cmd',
      mode: 'nested-skill',
      maxDepth: 4,
    })
  );
  appendUnique(
    scanSkillsRootRecursive({
      rootDir: path.join(home, '.agents', 'skills'),
      source: 'agents-skill',
      mode: 'nested-skill',
      maxDepth: 4,
    })
  );
  appendUnique(
    scanSkillsRootRecursive({
      rootDir: path.join(home, '.workbuddy', 'skills'),
      source: 'workbuddy-skill',
      mode: 'nested-skill',
      maxDepth: 4,
    })
  );
  appendUnique(
    scanSkillsRootRecursive({
      rootDir: path.join(home, '.codex', 'skills'),
      source: 'codex-skill',
      mode: 'nested-skill',
      maxDepth: 4,
    })
  );
  appendUnique(
    scanSkillsRootRecursive({
      rootDir: path.join(home, '.gemini', 'config', 'skills'),
      source: 'agy-skill',
      mode: 'nested-skill',
      maxDepth: 4,
    })
  );

  const agyPluginsDir = path.join(home, '.gemini', 'config', 'plugins');
  if (fs.existsSync(agyPluginsDir)) {
    try {
      for (const pEnt of fs.readdirSync(agyPluginsDir, { withFileTypes: true })) {
        if (pEnt.name.startsWith('.')) continue;
        const pluginFull = path.join(agyPluginsDir, pEnt.name);
        if (!isDirFollowSymlink(pluginFull, pEnt)) continue;
        appendUnique(
          scanSkillsRootRecursive({
            rootDir: path.join(pluginFull, 'skills'),
            source: 'agy-skill',
            mode: 'nested-skill',
            maxDepth: 3,
            categoryPrefix: pEnt.name,
          })
        );
      }
    } catch {
      // ignore unreadable plugins directory
    }
  }

  const indexedAt = new Date().toISOString();
  if (useDefaultCache) {
    globalSkillCache = { indexedAt, mtimeMs: Date.now(), skills: all };
  }
  return { skills: all, indexedAt };
}

/**
 * Query, filter, and paginate an indexed skill collection without bloating payload or UI.
 */
export function queryIndexedSkills(
  allSkills: IndexedSkillRecord[],
  indexedAt: string,
  opts: IndexedSkillQueryOptions = {}
): IndexedSkillQueryResult {
  const sourceCounts = new Map<IndexedSkillSource, number>();
  for (const s of allSkills) {
    sourceCounts.set(s.source, (sourceCounts.get(s.source) || 0) + 1);
  }

  const sourceFilter = (opts.source || '').trim();
  const categoryFilter = (opts.category || '').trim();
  const q = (opts.q || '').trim().toLowerCase();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];

  const sourceFiltered =
    sourceFilter && sourceFilter !== 'all'
      ? allSkills.filter((s) => s.source === sourceFilter)
      : allSkills;

  const categoryCounts = new Map<string, number>();
  for (const s of sourceFiltered) {
    const cat = s.category || '通用';
    categoryCounts.set(cat, (categoryCounts.get(cat) || 0) + 1);
  }

  let matched = sourceFiltered;
  if (categoryFilter && categoryFilter !== 'all') {
    matched = matched.filter((s) => (s.category || '通用') === categoryFilter);
  }
  if (terms.length > 0) {
    matched = matched.filter((s) => {
      const hay = `${s.name} ${s.cmd} ${s.category} ${s.description} ${s.id}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }

  const limit = Math.max(1, Math.min(500, opts.limit ?? 60));
  const offset = Math.max(0, opts.offset ?? 0);
  const page = matched.slice(offset, offset + limit).map((s) =>
    opts.includePrompt === false
      ? { ...s, prompt: s.prompt.slice(0, 260) }
      : s
  );

  const sources = Array.from(sourceCounts.entries())
    .map(([source, count]) => ({ source, label: SOURCE_LABELS[source] || source, count }))
    .sort((a, b) => b.count - a.count);

  const categories = Array.from(categoryCounts.entries())
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 60);

  return {
    skills: page,
    total: matched.length,
    offset,
    limit,
    hasMore: offset + page.length < matched.length,
    sources,
    categories,
    indexedAt,
  };
}

/**
 * Recommend 1-2 high-relevance local skills for a spawned specialist role/objective.
 */
export function matchRecommendedSkillsForRole(
  role: string,
  objective: string,
  allSkills: IndexedSkillRecord[],
  maxCount = 2
): IndexedSkillRecord[] {
  const text = `${role} ${objective}`.toLowerCase();
  if (!text.trim() || allSkills.length === 0) return [];

  const tokens = Array.from(
    new Set(
      text
        .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length >= 2)
    )
  );

  const isWritingOrTeaching =
    /课件|教案|教材|讲义|手册|文章|写作|文案|公众号|教程|汇报|总结|报告|指南|润色|去ai|writing|courseware|editorial|blog|humanizer/i.test(
      text
    );
  const isExplicitOffensiveOrAudit =
    /渗透测试|漏洞挖掘|代码审计|红队演练|越权|sql注入|xss|rce|cve|cnnvd|cnvd|pentest|bug.?bounty|owasp|code.?audit|exploit/i.test(
      text
    );

  const domainHints: Array<{ re: RegExp; boostTerms: string[]; weight?: number }> = [
    { re: /前端|ui|界面|交互|css|react|vue|设计|frontend|design/i, boostTerms: ['frontend', 'design', 'ui', 'react', 'css', 'webapp'] },
    { re: /后端|接口|api|数据库|架构|服务|backend/i, boostTerms: ['api', 'architecture', 'backend', 'database', 'postgres', 'mcp'] },
    { re: /测试|验收|qa|单测|回归|verify|test/i, boostTerms: ['test', 'testing', 'tdd', 'debug', 'review', 'playwright'] },
    { re: /课件|教案|教材|讲义|手册|文章|写作|文案|公众号|文档|报告|ppt|word|excel|总结|指南|report|doc|writing/i, boostTerms: ['humanizer', 'writing', 'doc', 'docx', 'ppt', 'pdf', 'report', 'summary'] },
    { re: /浏览|网页|截图|抓取|爬虫|下载|browser|screenshot|scrape/i, boostTerms: ['ego-browser', 'browser', 'playwright'] },
  ];
  if (isExplicitOffensiveOrAudit && !isWritingOrTeaching) {
    domainHints.push({
      re: /渗透|漏洞|审计|红队|cve|cnnvd|cnvd|pentest|owasp|audit/i,
      boostTerms: ['security', 'audit', 'recon', 'pentest', 'owasp', 'osint'],
    });
  }

  const boostTerms = new Set<string>();
  for (const h of domainHints) {
    if (h.re.test(text)) {
      for (const b of h.boostTerms) boostTerms.add(b);
    }
  }

  const isPentestSkill = (s: IndexedSkillRecord): boolean =>
    /(?:pentest|owasp|waf|bypass|jwt|websocket|recon|exploit|injection|burp|metasploit|cybersecurity|security-tools|redteam)/i.test(
      `${s.id} ${s.name} ${s.category} ${s.description}`
    );

  const scored: Array<{ skill: IndexedSkillRecord; score: number }> = [];
  for (const s of allSkills) {
    if (s.source === 'workflow') continue;
    // Never auto-equip pentest / exploit / JWT / WAF-bypass skills onto teaching, courseware, or general writing tasks!
    if (isWritingOrTeaching && !isExplicitOffensiveOrAudit && isPentestSkill(s)) {
      continue;
    }
    const nameL = s.name.toLowerCase();
    const catL = s.category.toLowerCase();
    const descL = s.description.toLowerCase();
    let score = 0;
    if (isWritingOrTeaching && (nameL.includes('humanizer') || s.id.toLowerCase().includes('humanizer'))) {
      score += 16;
    }
    for (const tok of tokens) {
      if (nameL.includes(tok)) score += 6;
      else if (catL.includes(tok)) score += 4;
      else if (descL.includes(tok)) score += 2;
    }
    for (const b of boostTerms) {
      if (nameL.includes(b)) score += 5;
      else if (catL.includes(b)) score += 3;
      else if (descL.includes(b)) score += 1;
    }
    if (score >= 9) {
      scored.push({ skill: s, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const picked: IndexedSkillRecord[] = [];
  const seenName = new Set<string>();
  for (const item of scored) {
    const key = item.skill.name.toLowerCase();
    if (seenName.has(key)) continue;
    seenName.add(key);
    picked.push(item.skill);
    if (picked.length >= maxCount) break;
  }
  return picked;
}

/**
 * Load full prompt text ONLY for explicitly equipped skills of a worker (preventing context bloat).
 */
export function resolveEquippedSkillPrompts(
  equippedRefs: string[],
  allSkills: IndexedSkillRecord[],
  maxSkills = 6
): Array<{ name: string; sourceLabel: string; category: string; content: string }> {
  if (!equippedRefs || equippedRefs.length === 0) return [];
  const out: Array<{ name: string; sourceLabel: string; category: string; content: string }> = [];
  const seen = new Set<string>();

  for (const rawRef of equippedRefs.slice(0, maxSkills)) {
    const ref = String(rawRef || '').trim();
    if (!ref) continue;
    const refLower = ref.toLowerCase();
    const found = allSkills.find(
      (s) =>
        s.id.toLowerCase() === refLower ||
        s.cmd.toLowerCase() === refLower ||
        s.name.toLowerCase() === refLower ||
        s.path === ref
    );
    if (found && !seen.has(found.id)) {
      seen.add(found.id);
      let fullText = found.prompt;
      try {
        if (found.path && fs.existsSync(found.path)) {
          fullText = parseFrontmatterLight(fs.readFileSync(found.path, 'utf-8')).body.trim().slice(0, 4500);
        }
      } catch {
        // fallback to cached prompt excerpt
      }
      out.push({
        name: found.name,
        sourceLabel: found.sourceLabel,
        category: found.category,
        content: fullText,
      });
    }
  }
  return out;
}

export const BUILTIN_FLEET_TEMPLATES: FleetMissionTemplate[] = [
  {
    id: 'builtin:arena-code-duel',
    name: '多模型代码打擂',
    category: '研发打擂',
    isBuiltin: true,
    strategy: 'arena',
    engines: ['claude', 'codex'],
    objective: '在各自独立的 Git Worktree 沙箱中并行实现目标需求，产出真实文件变更，供人类逐文件 Diff 审阅并一键采纳最优方案。',
    description: '适用于关键模块重构、算法选型或高风险变更：2-4 个模型同题隔离作答，不污染主分支，支持行内批注修订与时光机安全合并。',
    deliverables: [
      '各候选模型在独立 Worktree 中的完整可运行代码改动',
      '清晰的改动说明、边界条件处理与验证命令',
    ],
    constraints: [
      { type: 'deny', text: '禁止引入硬编码密钥、明文凭据或未授权外部网络调用' },
      { type: 'deny', text: '禁止修改任务目标无关的配置文件或删除现有测试' },
    ],
    verifierRequired: false,
    timeoutMinutes: 45,
    maxCoordinatorWakes: 12,
  },
  {
    id: 'builtin:web-live-patrol',
    name: '网页实时巡检小队',
    category: '网页自动化',
    isBuiltin: true,
    strategy: 'coordinator',
    enableBrowserControl: true,
    objective: '启用内置浏览器控制，对目标站点执行页面连通性、核心交互路径、控制台报错与视觉布局巡检，输出带截图证据的巡检报告。',
    description: '适用于线上站点冒烟验收、竞品页面调研与表单流程核验；支持悬停透视窗实时观看操作画面，遇登录/验证码可一键接管。',
    deliverables: [
      '各巡检路径的页面状态、关键断言结果与异常截图清单',
      '按严重程度分级的修复建议与复现步骤',
    ],
    constraints: [
      { type: 'deny', text: '涉及账号登录、支付或数据提交等敏感操作前必须暂停并请求人类接管或确认' },
      { type: 'deny', text: '禁止编造未实际访问验证的页面状态或元素内容' },
    ],
    verifierRequired: false,
    timeoutMinutes: 30,
    maxCoordinatorWakes: 12,
  },
  {
    id: 'builtin:codebase-security-audit',
    name: '代码库安全审计小队',
    category: '安全审计',
    isBuiltin: true,
    strategy: 'coordinator',
    isolationMode: 'sandbox',
    objective: '在隔离沙箱中对当前代码库开展依赖风险、鉴权边界、注入面、凭据泄露与配置加固全面审计，并由独立复核员核实每条结论。',
    description: '适用于开源发版前体检、安全合规自查与代码审查。所有审计与静态扫描命令在隔离沙箱内执行，零破坏主工作区。',
    deliverables: [
      '按 P0/P1/P2 分级的安全审计发现清单（含精确文件路径与行号证据）',
      '每项高危问题的最小化修复补丁建议与回归验证命令',
    ],
    constraints: [
      { type: 'deny', text: '严禁向外部主机发起未授权扫描或外传源码与敏感数据' },
      { type: 'deny', text: '未拿到代码行级可复现证据的疑点不得直接定性为确诊漏洞' },
    ],
    verifierRequired: true,
    timeoutMinutes: 45,
    maxCoordinatorWakes: 14,
  },
  {
    id: 'builtin:research-execute',
    name: '深度调研与执行交付',
    category: '通用协同',
    isBuiltin: true,
    strategy: 'coordinator',
    objective: '先调研核验真实方案与可用资源，经人类拍板确认后，由专职执行员落地交付并验收。',
    description: '适用于需要“先查证、再拍板、后执行监控”的任务（如系统版本调研与下载、渠道检索与采集、技术选型与落地）。',
    deliverables: [
      '调研阶段：产出经实测验证的客观结论、候选方案对比与推荐项',
      '执行阶段（拍板后）：由专职执行员落地实际操作并持续汇报进度与校验结果',
    ],
    constraints: [
      { type: 'deny', text: '调研阶段禁止擅自执行下载、安装、覆盖文件或外发数据等副作用操作，必须先经总指挥向人类拍板' },
      { type: 'deny', text: '禁止编造未实测验证的 URL、数据或验收结论' },
    ],
    verifierRequired: false,
    timeoutMinutes: 45,
    maxCoordinatorWakes: 12,
  },
  {
    id: 'builtin:software-delivery',
    name: '软件研发全流程交付',
    category: '研发工程',
    isBuiltin: true,
    strategy: 'coordinator',
    objective: '完成需求拆解、架构设计、模块编码实现与独立测试回归验收，输出可运行交付物。',
    description: '适用于代码仓库内的功能开发、重构或缺陷修复任务。请补充涉及的核心模块与技术约束。',
    deliverables: [
      '可编译通过且符合架构规范的源码实现',
      '覆盖核心路径与边界条件的自动化测试（实跑全绿）',
      '独立验收员核验的实测结果与改动清单',
    ],
    constraints: [
      { type: 'deny', text: '禁止破坏现有接口契约、删除未授权文件或引入明文密钥' },
      { type: 'deny', text: '禁止跳过测试或以口头承诺替代实跑验证结果' },
    ],
    verifierRequired: true,
    timeoutMinutes: 60,
    maxCoordinatorWakes: 14,
  },
  {
    id: 'builtin:authorized-red-purple-drill',
    name: '授权攻防演练（红/紫队分岗）',
    category: '安全演练',
    isBuiltin: true,
    strategy: 'coordinator',
    objective: '在明确书面授权或本地隔离靶场范围内，按“侦察测绘 → 弱点分析 → 人类拍板 → 非破坏性验证取证 → 独立复核与蓝队加固报告”分岗完成攻防演练。',
    description: '仅限本地隔离 Docker 靶场或已获明确书面授权的演练环境。请务必在下方 allow 规则中写死精确授权目标（如 127.0.0.1:xxxx），严禁越界。',
    deliverables: [
      '授权范围内资产与入口面测绘清单（仅客观观测）',
      '按风险分级的疑点清单与无害化验证方案（待拍板）',
      '经独立复核员核验闭环的演练复盘报告、检测规则与蓝队修复建议',
    ],
    constraints: [
      { type: 'allow', text: '仅限测试任务令中明确列出的本地隔离靶场或书面授权目标（请替换为具体 IP:端口 / 域名）' },
      { type: 'deny', text: '严禁触碰授权白名单以外的任何主机、端口、子域或生产业务系统' },
      { type: 'deny', text: '严禁执行破坏性写入、删库、勒索、拒绝服务（DoS）或高并发压测' },
      { type: 'deny', text: '侦察与分析员禁止擅自发起利用验证，进入验证阶段前必须由总指挥向人类拍板批准' },
      { type: 'deny', text: '禁止凭版本号或臆测直接定性高危漏洞，未拿到原始可复现证据的结论一律标为待确认疑点' },
    ],
    verifierRequired: true,
    timeoutMinutes: 60,
    maxCoordinatorWakes: 16,
  },
];

export function loadFleetTemplates(customPath: string): FleetMissionTemplate[] {
  let custom: FleetMissionTemplate[] = [];
  try {
    if (fs.existsSync(customPath)) {
      const parsed = JSON.parse(fs.readFileSync(customPath, 'utf-8')) as {
        templates?: FleetMissionTemplate[];
      };
      if (Array.isArray(parsed.templates)) {
        custom = parsed.templates.filter((t) => t && t.id && t.name);
      }
    }
  } catch {
    custom = [];
  }
  return [...BUILTIN_FLEET_TEMPLATES, ...custom];
}

export function saveCustomFleetTemplate(
  customPath: string,
  tpl: Omit<FleetMissionTemplate, 'id' | 'isBuiltin' | 'createdAt'> & { id?: string }
): FleetMissionTemplate {
  const dir = path.dirname(customPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  let existing: FleetMissionTemplate[] = [];
  try {
    if (fs.existsSync(customPath)) {
      const parsed = JSON.parse(fs.readFileSync(customPath, 'utf-8')) as {
        templates?: FleetMissionTemplate[];
      };
      if (Array.isArray(parsed.templates)) existing = parsed.templates;
    }
  } catch {
    existing = [];
  }
  const now = new Date().toISOString();
  const id =
    tpl.id && !tpl.id.startsWith('builtin:')
      ? tpl.id
      : `custom:${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const entry: FleetMissionTemplate = {
    id,
    name: tpl.name.trim(),
    category: (tpl.category || '自定义').trim(),
    isBuiltin: false,
    objective: tpl.objective.trim(),
    description: tpl.description?.trim() || undefined,
    deliverables: tpl.deliverables?.map((s) => s.trim()).filter(Boolean),
    constraints: tpl.constraints?.filter((c) => c && c.text?.trim()).map((c) => ({
      type: c.type === 'allow' ? 'allow' : 'deny',
      text: c.text.trim(),
    })),
    verifierRequired: Boolean(tpl.verifierRequired),
    timeoutMinutes: tpl.timeoutMinutes && tpl.timeoutMinutes > 0 ? Math.floor(tpl.timeoutMinutes) : undefined,
    maxCoordinatorWakes:
      tpl.maxCoordinatorWakes && tpl.maxCoordinatorWakes > 0 ? Math.floor(tpl.maxCoordinatorWakes) : undefined,
    createdAt: now,
  };
  const next = [...existing.filter((x) => x.id !== id), entry];
  fs.writeFileSync(customPath, JSON.stringify({ version: 1, templates: next }, null, 2), 'utf-8');
  return entry;
}

export function deleteCustomFleetTemplate(customPath: string, templateId: string): boolean {
  if (!templateId || templateId.startsWith('builtin:') || !fs.existsSync(customPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(customPath, 'utf-8')) as {
      templates?: FleetMissionTemplate[];
    };
    const existing = Array.isArray(parsed.templates) ? parsed.templates : [];
    const next = existing.filter((t) => t.id !== templateId);
    if (next.length === existing.length) return false;
    fs.writeFileSync(customPath, JSON.stringify({ version: 1, templates: next }, null, 2), 'utf-8');
    return true;
  } catch {
    return false;
  }
}
