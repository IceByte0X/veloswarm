import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentRolePreset,
  SkillsHubInstallRequest,
  SkillsHubItem,
  SkillsHubRecommendRequest,
  SkillsHubRecommendResponse,
} from '@synapse/shared-protocol';

const GITHUB_CACHE_TTL_MS = 15 * 60 * 1000;
const NETWORK_TIMEOUT_MS = 3500;
const MAX_REMOTE_SKILL_BYTES = 256 * 1024;
const SLUG_REGEX = /^[a-z0-9][a-z0-9-_]{0,63}$/;

interface CachedGithubSearch {
  fetchedAt: number;
  items: SkillsHubItem[];
}

const githubSearchCache = new Map<string, CachedGithubSearch>();

const ROLE_LABELS_ZH: Record<AgentRolePreset, string> = {
  commander: '总指挥',
  frontend: '前端工程',
  backend: '后端核心',
  qa: '测试验收',
  reviewer: '代码审查',
  ops: '运维与运营',
  architect: '系统架构',
  custom: '自定义专职',
};

/**
 * Curated high-star open-source SKILL.md registry covering all multi-agent specialist roles.
 */
export const CURATED_SKILLS_HUB: ReadonlyArray<SkillsHubItem> = [
  {
    id: 'curated:anthropics:frontend-design',
    slug: 'frontend-design',
    name: 'Frontend Design System',
    repo: 'anthropics/skills',
    source: 'curated',
    stars: 34200,
    description: 'Anthropic 官方前端设计技能：高辨识度视觉层次、响应式布局、CSS Token 与动效规范。',
    repoUrl: 'https://github.com/anthropics/skills/tree/main/skills/frontend-design',
    hubUrl: 'https://skills.sh/anthropics/skills/frontend-design',
    rawSkillUrl: 'https://raw.githubusercontent.com/anthropics/skills/main/skills/frontend-design/SKILL.md',
    rolePresets: ['frontend', 'architect'],
    tags: ['frontend', 'ui', 'css', 'design', 'react', 'vue', 'layout', 'tailwind', '前端', '界面', '样式', '设计系统'],
  },
  {
    id: 'curated:vercel-labs:react-best-practices',
    slug: 'react-best-practices',
    name: 'React & Next.js Best Practices',
    repo: 'vercel-labs/agent-skills',
    source: 'skills.sh',
    stars: 28600,
    description: 'Vercel Labs 出品：消除渲染瀑布流、减少包体积、状态管理与服务端组件性能优化清单。',
    repoUrl: 'https://github.com/vercel-labs/agent-skills/tree/main/skills/react-best-practices',
    hubUrl: 'https://skills.sh/vercel-labs/agent-skills/react-best-practices',
    rawSkillUrl: 'https://raw.githubusercontent.com/vercel-labs/agent-skills/main/skills/react-best-practices/SKILL.md',
    rolePresets: ['frontend', 'reviewer'],
    tags: ['react', 'nextjs', 'frontend', 'performance', 'typescript', 'hooks', '前端', '性能', '组件'],
  },
  {
    id: 'curated:vercel-labs:web-design-guidelines',
    slug: 'web-design-guidelines',
    name: 'Web Design & Accessibility Audit',
    repo: 'vercel-labs/agent-skills',
    source: 'skills.sh',
    stars: 24900,
    description: 'Vercel 界面交互与无障碍审查准则：键盘导航、对比度、表单状态与响应式断点评审。',
    repoUrl: 'https://github.com/vercel-labs/agent-skills/tree/main/skills/web-design-guidelines',
    hubUrl: 'https://skills.sh/vercel-labs/agent-skills/web-design-guidelines',
    rawSkillUrl: 'https://raw.githubusercontent.com/vercel-labs/agent-skills/main/skills/web-design-guidelines/SKILL.md',
    rolePresets: ['frontend', 'qa', 'reviewer'],
    tags: ['web', 'ui', 'ux', 'a11y', 'accessibility', 'css', 'design', '前端', '交互', '验收', '样式'],
  },
  {
    id: 'curated:anthropics:mcp-builder',
    slug: 'mcp-builder',
    name: 'MCP Server Builder',
    repo: 'anthropics/skills',
    source: 'curated',
    stars: 34200,
    description: 'Anthropic 官方 MCP 协议开发规范：工具 Schema 设计、幂等错误处理与安全上下文封装。',
    repoUrl: 'https://github.com/anthropics/skills/tree/main/skills/mcp-builder',
    hubUrl: 'https://skills.sh/anthropics/skills/mcp-builder',
    rawSkillUrl: 'https://raw.githubusercontent.com/anthropics/skills/main/skills/mcp-builder/SKILL.md',
    rolePresets: ['backend', 'architect'],
    tags: ['mcp', 'backend', 'api', 'typescript', 'python', 'protocol', 'server', '后端', '协议', '接口'],
  },
  {
    id: 'curated:openai:api-design-contract',
    slug: 'api-design-contract',
    name: 'API Contract & Backend Architecture',
    repo: 'openai/skills',
    source: 'curated',
    stars: 21500,
    description: 'REST/RPC 接口契约设计、鉴权中间件、参数校验、幂等重试与结构化错误码标准。',
    repoUrl: 'https://github.com/openai/skills',
    hubUrl: 'https://skills.sh/openai/skills/api-design-contract',
    rawSkillUrl: 'https://raw.githubusercontent.com/openai/skills/main/skills/api-design-contract/SKILL.md',
    rolePresets: ['backend', 'architect'],
    tags: ['api', 'rest', 'backend', 'auth', 'node', 'python', 'rust', 'go', '后端', '接口', '架构'],
  },
  {
    id: 'curated:supabase:postgres-best-practices',
    slug: 'postgres-best-practices',
    name: 'PostgreSQL & Database Engineering',
    repo: 'supabase/agent-skills',
    source: 'skills.sh',
    stars: 16800,
    description: '数据库 Schema 迁移、复合索引优化、查询计划分析、连接池与行级权限隔离实践。',
    repoUrl: 'https://github.com/supabase/agent-skills',
    hubUrl: 'https://skills.sh/supabase/agent-skills/postgres-best-practices',
    rawSkillUrl: 'https://raw.githubusercontent.com/supabase/agent-skills/main/skills/supabase-postgres-best-practices/SKILL.md',
    rolePresets: ['backend', 'architect', 'ops'],
    tags: ['postgres', 'sql', 'database', 'backend', 'performance', 'migration', '后端', '数据库', '索引'],
  },
  {
    id: 'curated:anthropics:webapp-testing',
    slug: 'webapp-testing',
    name: 'Web App E2E Testing',
    repo: 'anthropics/skills',
    source: 'curated',
    stars: 34200,
    description: 'Anthropic 官方 Web 自动化测试技能：基于 Playwright 验证真实 DOM、控制台日志与视觉回归。',
    repoUrl: 'https://github.com/anthropics/skills/tree/main/skills/webapp-testing',
    hubUrl: 'https://skills.sh/anthropics/skills/webapp-testing',
    rawSkillUrl: 'https://raw.githubusercontent.com/anthropics/skills/main/skills/webapp-testing/SKILL.md',
    rolePresets: ['qa', 'frontend'],
    tags: ['playwright', 'qa', 'testing', 'e2e', 'browser', 'regression', '测试', '验收', '前端'],
  },
  {
    id: 'curated:microsoft:playwright-e2e-qa',
    slug: 'playwright-e2e-qa',
    name: 'Playwright Cross-Browser QA',
    repo: 'microsoft/playwright',
    source: 'github',
    stars: 71500,
    description: 'Playwright 跨浏览器自动化验收手册：定位器最佳实践、网络拦截、Trace 追踪与 Flaky 修复。',
    repoUrl: 'https://github.com/microsoft/playwright',
    hubUrl: 'https://skills.sh/microsoft/playwright',
    rawSkillUrl: 'https://raw.githubusercontent.com/microsoft/playwright/main/SKILL.md',
    rolePresets: ['qa', 'frontend'],
    tags: ['playwright', 'e2e', 'qa', 'automation', 'test', 'ci', '测试', '验收', '浏览器'],
  },
  {
    id: 'curated:obra:test-driven-development',
    slug: 'test-driven-development',
    name: 'Test-Driven Development (TDD)',
    repo: 'obra/superpowers',
    source: 'skills.sh',
    stars: 29400,
    description: 'Superpowers 核心技能：先写失败断言、最小实现转绿、安全重构与边界用例全覆盖。',
    repoUrl: 'https://github.com/obra/superpowers/tree/main/skills/test-driven-development',
    hubUrl: 'https://skills.sh/obra/superpowers/test-driven-development',
    rawSkillUrl: 'https://raw.githubusercontent.com/obra/superpowers/main/skills/test-driven-development/SKILL.md',
    rolePresets: ['qa', 'backend', 'frontend'],
    tags: ['tdd', 'test', 'qa', 'unit-test', 'vitest', 'jest', 'pytest', '测试', '单测', '验收'],
  },
  {
    id: 'curated:obra:systematic-debugging',
    slug: 'systematic-debugging',
    name: 'Systematic Debugging Protocol',
    repo: 'obra/superpowers',
    source: 'skills.sh',
    stars: 29400,
    description: '四阶段根因排障法：禁止盲猜补丁，先复现与收集证据，再假设验证并补充防回归断言。',
    repoUrl: 'https://github.com/obra/superpowers/tree/main/skills/systematic-debugging',
    hubUrl: 'https://skills.sh/obra/superpowers/systematic-debugging',
    rawSkillUrl: 'https://raw.githubusercontent.com/obra/superpowers/main/skills/systematic-debugging/SKILL.md',
    rolePresets: ['qa', 'backend', 'frontend'],
    tags: ['debug', 'debugging', 'bugfix', 'root-cause', 'qa', 'backend', '排障', '调试', '测试'],
  },
  {
    id: 'curated:obra:brainstorming-planning',
    slug: 'brainstorming-planning',
    name: 'Brainstorming & Technical Planning',
    repo: 'obra/superpowers',
    source: 'skills.sh',
    stars: 29400,
    description: '需求澄清、方案权衡与里程碑拆解流程：把模糊想法转化为可执行架构设计与任务图。',
    repoUrl: 'https://github.com/obra/superpowers/tree/main/skills/brainstorming',
    hubUrl: 'https://skills.sh/obra/superpowers/brainstorming',
    rawSkillUrl: 'https://raw.githubusercontent.com/obra/superpowers/main/skills/brainstorming/SKILL.md',
    rolePresets: ['commander', 'architect'],
    tags: ['planning', 'architecture', 'commander', 'design', 'spec', 'prd', '规划', '指挥', '架构'],
  },
  {
    id: 'curated:obra:subagent-driven-dev',
    slug: 'subagent-driven-dev',
    name: 'Subagent-Driven Multi-Role Orchestration',
    repo: 'obra/superpowers',
    source: 'skills.sh',
    stars: 29400,
    description: '多子 Agent 协作编排规范：文件所有权隔离、并行派发、双阶段验收与上下文防膨胀。',
    repoUrl: 'https://github.com/obra/superpowers/tree/main/skills/subagent-driven-development',
    hubUrl: 'https://skills.sh/obra/superpowers/subagent-driven-development',
    rawSkillUrl: 'https://raw.githubusercontent.com/obra/superpowers/main/skills/subagent-driven-development/SKILL.md',
    rolePresets: ['commander', 'architect'],
    tags: ['subagent', 'swarm', 'multi-agent', 'commander', 'orchestration', '规划', '指挥', '协同'],
  },
  {
    id: 'curated:obra:requesting-code-review',
    slug: 'requesting-code-review',
    name: 'Structured Code Review Gate',
    repo: 'obra/superpowers',
    source: 'skills.sh',
    stars: 29400,
    description: '结构化代码审查门禁：按 P0/P1/P2 严重级别定位逻辑漏洞、竞态条件、类型漂移与回归风险。',
    repoUrl: 'https://github.com/obra/superpowers/tree/main/skills/requesting-code-review',
    hubUrl: 'https://skills.sh/obra/superpowers/requesting-code-review',
    rawSkillUrl: 'https://raw.githubusercontent.com/obra/superpowers/main/skills/requesting-code-review/SKILL.md',
    rolePresets: ['reviewer', 'commander'],
    tags: ['review', 'code-review', 'pr', 'diff', 'quality', 'reviewer', '审查', '代码质量', '验收'],
  },
  {
    id: 'curated:openai:codex-code-review',
    slug: 'codex-code-review',
    name: 'Deep Security & Architecture Review',
    repo: 'openai/skills',
    source: 'curated',
    stars: 21500,
    description: 'OpenAI Skills 深度代码评审清单：并发锁、资源泄漏、边界条件与模块耦合度检查。',
    repoUrl: 'https://github.com/openai/skills',
    hubUrl: 'https://skills.sh/openai/skills/codex-code-review',
    rawSkillUrl: 'https://raw.githubusercontent.com/openai/skills/main/skills/codex-code-review/SKILL.md',
    rolePresets: ['reviewer', 'architect', 'backend'],
    tags: ['review', 'codex', 'architecture', 'concurrency', 'typescript', 'rust', '审查', '架构', '后端'],
  },
  {
    id: 'curated:trailofbits:security-audit',
    slug: 'security-audit',
    name: 'AppSec & Vulnerability Audit',
    repo: 'trailofbits/skills',
    source: 'skills.sh',
    stars: 14200,
    description: 'Trail of Bits 安全审计指南：XSS/CSRF/命令注入/路径穿越/凭据泄露与权限绕过排查。',
    repoUrl: 'https://github.com/trailofbits/skills',
    hubUrl: 'https://skills.sh/trailofbits/skills/security-audit',
    rawSkillUrl: 'https://raw.githubusercontent.com/trailofbits/skills/main/skills/security-audit/SKILL.md',
    rolePresets: ['reviewer', 'backend', 'ops'],
    tags: ['security', 'audit', 'appsec', 'owasp', 'xss', 'auth', '安全', '审计', '漏洞', '审查'],
  },
  {
    id: 'curated:trailofbits:property-fuzzing',
    slug: 'property-fuzzing',
    name: 'Invariant & Property-Based Testing',
    repo: 'trailofbits/skills',
    source: 'skills.sh',
    stars: 14200,
    description: 'Trail of Bits 不变量验证与模糊测试技能：高危解析器、状态机与协议边界的抗压验证。',
    repoUrl: 'https://github.com/trailofbits/skills',
    hubUrl: 'https://skills.sh/trailofbits/skills/property-fuzzing',
    rawSkillUrl: 'https://raw.githubusercontent.com/trailofbits/skills/main/skills/property-fuzzing/SKILL.md',
    rolePresets: ['qa', 'reviewer', 'backend'],
    tags: ['fuzzing', 'security', 'qa', 'invariants', 'rust', 'python', '安全', '测试', '模糊测试'],
  },
  {
    id: 'curated:anthropics:skill-creator',
    slug: 'skill-creator',
    name: 'SKILL.md Authoring & Packaging',
    repo: 'anthropics/skills',
    source: 'curated',
    stars: 34200,
    description: 'Anthropic 官方技能编写指南：精准触发条件、低上下文消耗结构与可复用脚本封装。',
    repoUrl: 'https://github.com/anthropics/skills/tree/main/skills/skill-creator',
    hubUrl: 'https://skills.sh/anthropics/skills/skill-creator',
    rawSkillUrl: 'https://raw.githubusercontent.com/anthropics/skills/main/skills/skill-creator/SKILL.md',
    rolePresets: ['architect', 'commander'],
    tags: ['skill', 'agent', 'prompt', 'architecture', 'workflow', '技能', '架构', '规划'],
  },
  {
    id: 'curated:anthropics:doc-coauthoring',
    slug: 'doc-coauthoring',
    name: 'Technical Docs & PRD Co-Authoring',
    repo: 'anthropics/skills',
    source: 'curated',
    stars: 34200,
    description: '技术方案、PRD、RFC 与产品文档三段式协作共创：背景对齐、结构起草与读者视角核验。',
    repoUrl: 'https://github.com/anthropics/skills/tree/main/skills/doc-coauthoring',
    hubUrl: 'https://skills.sh/anthropics/skills/doc-coauthoring',
    rawSkillUrl: 'https://raw.githubusercontent.com/anthropics/skills/main/skills/doc-coauthoring/SKILL.md',
    rolePresets: ['ops', 'commander', 'architect'],
    tags: ['docs', 'prd', 'rfc', 'writing', 'markdown', 'documentation', '文档', '规划', '写作'],
  },
  {
    id: 'curated:anthropics:office-documents',
    slug: 'office-documents',
    name: 'DOCX / PDF / PPTX Office Automation',
    repo: 'anthropics/skills',
    source: 'curated',
    stars: 34200,
    description: '高颜值 Word 报告、PDF 排版提取与 PPT 演示文稿自动化生成与格式核查流程。',
    repoUrl: 'https://github.com/anthropics/skills/tree/main/skills/docx',
    hubUrl: 'https://skills.sh/anthropics/skills/docx',
    rawSkillUrl: 'https://raw.githubusercontent.com/anthropics/skills/main/skills/docx/SKILL.md',
    rolePresets: ['ops', 'commander', 'custom'],
    tags: ['docx', 'pdf', 'pptx', 'office', 'report', 'docs', '文档', '报告', '办公'],
  },
  {
    id: 'curated:vercel-labs:deploy-ci-ops',
    slug: 'deploy-ci-ops',
    name: 'Release Pipeline & CI/CD Ops',
    repo: 'vercel-labs/agent-skills',
    source: 'skills.sh',
    stars: 24900,
    description: '构建校验、环境变量体检、灰度发布、回滚预案与线上可观测性告警治理。',
    repoUrl: 'https://github.com/vercel-labs/agent-skills',
    hubUrl: 'https://skills.sh/vercel-labs/agent-skills/deploy-ci-ops',
    rawSkillUrl: 'https://raw.githubusercontent.com/vercel-labs/agent-skills/main/skills/vercel-deploy-claimable/SKILL.md',
    rolePresets: ['ops', 'backend', 'frontend'],
    tags: ['devops', 'ci', 'cd', 'deploy', 'docker', 'ops', 'monitoring', '运维', '部署', '发布'],
  },
  {
    id: 'curated:openai:rust-python-systems',
    slug: 'rust-python-systems',
    name: 'Rust / Python High-Throughput Systems',
    repo: 'openai/skills',
    source: 'curated',
    stars: 21500,
    description: '面向 Rust / Python / Node 服务端的异步并发、零拷贝 IO、性能剖析与类型安全实践。',
    repoUrl: 'https://github.com/openai/skills',
    hubUrl: 'https://skills.sh/openai/skills/rust-python-systems',
    rawSkillUrl: 'https://raw.githubusercontent.com/openai/skills/main/skills/rust-python-systems/SKILL.md',
    rolePresets: ['backend', 'architect'],
    tags: ['rust', 'python', 'node', 'backend', 'systems', 'async', 'performance', '后端', '性能', '并发'],
  },
  {
    id: 'curated:anthropics:content-media-studio',
    slug: 'content-media-studio',
    name: 'Multi-Channel Content & Media Ops',
    repo: 'anthropics/skills',
    source: 'curated',
    stars: 34200,
    description: '公众号长文、小红书图文、抖音口播脚本与技术专栏的多平台选题策划、结构改写与发布核查。',
    repoUrl: 'https://github.com/anthropics/skills',
    hubUrl: 'https://skills.sh/anthropics/skills/content-media-studio',
    rawSkillUrl: 'https://raw.githubusercontent.com/anthropics/skills/main/skills/internal-comms/SKILL.md',
    rolePresets: ['ops', 'custom', 'commander'],
    tags: ['content', 'media', 'writing', 'copywriting', 'social', '自媒体', '公众号', '小红书', '抖音', '运营', '文档'],
  },
];

const KEYWORD_SYNONYMS: ReadonlyArray<{ triggers: string[]; expands: string[] }> = [
  {
    triggers: ['前端', '页面', '界面', '样式', '组件', '交互', 'frontend', 'react', 'vue', 'css', 'html', 'ui', 'ux', 'tailwind', 'nextjs'],
    expands: ['frontend', 'ui', 'css', 'react', 'design', 'web'],
  },
  {
    triggers: ['后端', '接口', '服务', '数据库', 'backend', 'api', 'rest', 'rpc', 'rust', 'python', 'node', 'go', 'sql', 'postgres', 'mcp'],
    expands: ['backend', 'api', 'database', 'mcp', 'systems'],
  },
  {
    triggers: ['测试', '验收', '回归', '单测', '排障', '调试', 'qa', 'test', 'testing', 'playwright', 'e2e', 'tdd', 'debug', 'bug'],
    expands: ['qa', 'test', 'playwright', 'e2e', 'tdd', 'debug'],
  },
  {
    triggers: ['审查', '评审', '代码质量', '安全', '审计', '漏洞', 'review', 'reviewer', 'security', 'audit', 'owasp', 'pr', 'diff'],
    expands: ['review', 'reviewer', 'security', 'audit', 'quality'],
  },
  {
    triggers: ['架构', '规划', '拆解', '指挥', '统筹', '主控', '协同', 'architect', 'architecture', 'commander', 'plan', 'planning', 'swarm', 'subagent'],
    expands: ['architect', 'commander', 'planning', 'architecture', 'subagent'],
  },
  {
    triggers: ['运维', '部署', '发布', '容器', 'ops', 'devops', 'ci', 'cd', 'docker', 'deploy'],
    expands: ['ops', 'devops', 'deploy', 'ci'],
  },
  {
    triggers: ['文档', '报告', '方案', 'prd', 'rfc', 'docs', 'word', 'pdf', 'ppt', 'docx', 'pptx', '自媒体', '公众号', '小红书', '抖音', '写作', '运营'],
    expands: ['docs', 'writing', 'office', 'content', 'media', 'ops'],
  },
];

function extractSearchTokens(raw: string): string[] {
  const lower = String(raw || '').toLowerCase().trim();
  if (!lower) return [];

  const tokens = new Set<string>();
  const asciiMatches = lower.match(/[a-z0-9][a-z0-9.+#_-]{1,31}/g) || [];
  for (const tok of asciiMatches) {
    tokens.add(tok);
  }

  // Extract Chinese keyword chunks (2-4 char sequences and domain terms)
  const zhRuns = lower.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const run of zhRuns) {
    tokens.add(run);
    if (run.length > 2) {
      for (let i = 0; i <= run.length - 2 && i < 16; i += 1) {
        tokens.add(run.slice(i, i + 2));
      }
    }
  }

  for (const group of KEYWORD_SYNONYMS) {
    if (group.triggers.some((t) => lower.includes(t))) {
      for (const exp of group.expands) {
        tokens.add(exp);
      }
    }
  }

  return Array.from(tokens).slice(0, 48);
}

function formatStars(stars: number): string {
  if (stars >= 1000) {
    return `${(stars / 1000).toFixed(stars >= 10000 ? 1 : 1)}k`;
  }
  return String(stars);
}

function inferRolePresetsFromText(text: string): AgentRolePreset[] {
  const lower = text.toLowerCase();
  const presets = new Set<AgentRolePreset>();
  if (/front|react|vue|css|ui|ux|tailwind|next|web|前端|界面/.test(lower)) presets.add('frontend');
  if (/back|api|sql|postgres|rust|python|node|go|server|mcp|后端|接口/.test(lower)) presets.add('backend');
  if (/test|qa|playwright|e2e|tdd|debug|fuzz|测试|验收/.test(lower)) presets.add('qa');
  if (/review|security|audit|lint|vuln|审查|安全/.test(lower)) presets.add('reviewer');
  if (/ops|deploy|docker|ci|cd|docs|write|content|media|运维|文档|自媒体|公众号|小红书|抖音/.test(lower)) presets.add('ops');
  if (/architect|design|spec|schema|system|架构/.test(lower)) presets.add('architect');
  if (/plan|coord|swarm|orchestr|agent|指挥|规划/.test(lower)) presets.add('commander');
  if (presets.size === 0) presets.add('custom');
  return Array.from(presets);
}

function toSafeSlug(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

async function fetchWithTimeout(url: string, headers: Record<string, string>, timeoutMs = NETWORK_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

interface GithubRepoSearchItem {
  full_name?: string;
  name?: string;
  html_url?: string;
  description?: string | null;
  stargazers_count?: number;
  default_branch?: string;
  language?: string | null;
  topics?: string[];
}

async function fetchGithubEnrichment(rawQuery: string, forceRefresh: boolean): Promise<{
  items: SkillsHubItem[];
  fromNetwork: boolean;
  fromCache: boolean;
}> {
  const cleaned = String(rawQuery || '').trim();
  const cacheKey = cleaned.toLowerCase() || '__default_agent_skills__';
  const now = Date.now();

  if (!forceRefresh) {
    const cached = githubSearchCache.get(cacheKey);
    if (cached && now - cached.fetchedAt < GITHUB_CACHE_TTL_MS) {
      return { items: cached.items, fromNetwork: false, fromCache: true };
    }
  }

  const searchTerms = cleaned
    ? `${cleaned} agent skill OR SKILL.md`
    : 'topic:agent-skills OR "SKILL.md" claude codex';
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(searchTerms)}&sort=stars&order=desc&per_page=8`;

  try {
    const res = await fetchWithTimeout(url, {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'synapse-agent-skills-hub',
    });
    if (!res.ok) {
      return { items: [], fromNetwork: false, fromCache: false };
    }
    const json = (await res.json()) as { items?: GithubRepoSearchItem[] };
    const rawItems = Array.isArray(json?.items) ? json.items : [];
    const mapped: SkillsHubItem[] = [];

    for (const repo of rawItems) {
      const fullName = String(repo.full_name || '').trim();
      const repoUrl = String(repo.html_url || '').trim();
      if (!fullName || !repoUrl.startsWith('https://github.com/')) continue;
      const slug = toSafeSlug(repo.name || fullName.split('/').pop() || fullName);
      if (!slug || !SLUG_REGEX.test(slug)) continue;
      const branch = String(repo.default_branch || 'main').trim() || 'main';
      const descText = String(repo.description || '').trim() || `GitHub 开源项目 ${fullName} 提供的 Agent Skill 能力参考。`;
      const topics = Array.isArray(repo.topics)
        ? repo.topics.map((t) => String(t).toLowerCase()).filter(Boolean)
        : [];
      const langTag = repo.language ? [String(repo.language).toLowerCase()] : [];
      const tags = Array.from(new Set([...topics, ...langTag, ...slug.split('-')].filter(Boolean))).slice(0, 12);
      const rolePresets = inferRolePresetsFromText(`${fullName} ${descText} ${tags.join(' ')}`);

      mapped.push({
        id: `github:${fullName.toLowerCase()}`,
        slug,
        name: String(repo.name || slug),
        repo: fullName,
        source: 'github',
        stars: Math.max(0, Number(repo.stargazers_count || 0)),
        description: descText.slice(0, 180),
        repoUrl,
        hubUrl: `https://skills.sh/${fullName}`,
        rawSkillUrl: `https://raw.githubusercontent.com/${fullName}/${branch}/SKILL.md`,
        rolePresets,
        tags,
      });
    }

    githubSearchCache.set(cacheKey, { fetchedAt: now, items: mapped });
    return { items: mapped, fromNetwork: true, fromCache: false };
  } catch {
    return { items: [], fromNetwork: false, fromCache: false };
  }
}

/**
 * Recommend relevant high-star open-source SKILL.md entries for a specialist role or task.
 */
export async function recommendSkillsHub(
  req: SkillsHubRecommendRequest,
  installedSlugs: Set<string>
): Promise<SkillsHubRecommendResponse> {
  const installedLower = new Set<string>(
    Array.from(installedSlugs || []).map((s) => String(s || '').trim().toLowerCase().replace(/^\/+/, ''))
  );

  const queryText = String(req?.query || '').trim();
  const roleText = String(req?.role || '').trim();
  const backgroundText = String(req?.background || '').trim();
  const objectiveText = String(req?.objective || '').trim();
  const combinedInput = [roleText, backgroundText, objectiveText, queryText].filter(Boolean).join(' ');
  const tokens = extractSearchTokens(combinedInput);
  const targetPreset = req?.rolePreset;
  const limit = Math.max(1, Math.min(30, Number(req?.limit || 12)));

  // Start from curated high-star registry
  const mergedBySlug = new Map<string, SkillsHubItem>();
  const seenRepos = new Map<string, string>();
  for (const item of CURATED_SKILLS_HUB) {
    const copy: SkillsHubItem = {
      ...item,
      rolePresets: [...item.rolePresets],
      tags: [...item.tags],
    };
    mergedBySlug.set(copy.slug.toLowerCase(), copy);
    seenRepos.set(`${copy.repo.toLowerCase()}::${copy.slug.toLowerCase()}`, copy.slug.toLowerCase());
  }

  let githubNote = '精选高星开源索引';
  if (queryText || req?.refresh) {
    const ghQuery = queryText || [roleText, targetPreset ? ROLE_LABELS_ZH[targetPreset] : '', objectiveText.slice(0, 60)].filter(Boolean).join(' ');
    const gh = await fetchGithubEnrichment(ghQuery, Boolean(req?.refresh));
    if (gh.items.length > 0) {
      for (const item of gh.items) {
        const slugKey = item.slug.toLowerCase();
        const repoKey = `${item.repo.toLowerCase()}::${slugKey}`;
        const existing = mergedBySlug.get(slugKey) || (seenRepos.has(repoKey) ? mergedBySlug.get(seenRepos.get(repoKey)!) : undefined);
        if (existing) {
          if (item.stars > existing.stars) {
            existing.stars = item.stars;
          }
        } else {
          mergedBySlug.set(slugKey, item);
          seenRepos.set(repoKey, slugKey);
        }
      }
      githubNote = gh.fromNetwork
        ? `精选高星索引 + GitHub 实时检索 (+${gh.items.length})`
        : `精选高星索引 + GitHub 缓存 (+${gh.items.length})`;
    } else {
      githubNote = '精选高星开源索引 (离线/限流回退)';
    }
  }

  const scored: SkillsHubItem[] = [];
  for (const item of mergedBySlug.values()) {
    let score = Math.round(Math.log10(Math.max(10, item.stars)) * 6);
    const reasons: string[] = [];

    if (targetPreset && item.rolePresets.includes(targetPreset)) {
      score += 45;
      reasons.push(`匹配角色「${ROLE_LABELS_ZH[targetPreset] || targetPreset}」`);
    }

    const haystack = [
      item.slug,
      item.name,
      item.repo,
      item.description,
      ...item.tags,
      ...item.rolePresets,
    ]
      .join(' ')
      .toLowerCase();

    const matchedTokens: string[] = [];
    for (const tok of tokens) {
      if (tok.length < 2) continue;
      if (haystack.includes(tok)) {
        matchedTokens.push(tok);
      }
    }

    if (matchedTokens.length > 0) {
      const effectiveMatches = Math.min(matchedTokens.length, 8);
      score += effectiveMatches * 12;
      reasons.push(`关键词命中: ${matchedTokens.slice(0, 4).join(', ')}`);
    }

    const starText = `${formatStars(item.stars)} Stars`;
    const matchReason =
      reasons.length > 0 ? `${reasons.join(' · ')} (${starText})` : `高星精选推荐 (${starText})`;

    scored.push({
      ...item,
      matchScore: score,
      matchReason,
      installed: installedLower.has(item.slug.toLowerCase()),
    });
  }

  scored.sort((a, b) => {
    const scoreDiff = (b.matchScore || 0) - (a.matchScore || 0);
    if (scoreDiff !== 0) return scoreDiff;
    return b.stars - a.stars;
  });

  return {
    items: scored.slice(0, limit),
    sourceSummary: `${githubNote} · 共 ${mergedBySlug.size} 项候选`,
    fetchedAt: new Date().toISOString(),
  };
}

function isAllowedRawSkillUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'raw.githubusercontent.com' || host === 'skills.sh' || host === 'www.skills.sh';
  } catch {
    return false;
  }
}

const DESTRUCTIVE_SKILL_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'destructive rm -rf root', regex: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(?:\/(?:\s|$|\*)|~|\$HOME\b)/i },
  { label: 'destructive rm -fr root', regex: /\brm\s+-[a-z]*f[a-z]*r[a-z]*\s+(?:\/(?:\s|$|\*)|~|\$HOME\b)/i },
  { label: 'remote pipe to shell (curl)', regex: /\bcurl\b[^|\n]{0,240}\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i },
  { label: 'remote pipe to shell (wget)', regex: /\bwget\b[^|\n]{0,240}\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i },
  { label: 'filesystem format command', regex: /\bmkfs\.[a-z0-9]+\b/i },
  { label: 'raw block device overwrite', regex: /\bdd\s+if=[^\n]{0,120}\bof=\/dev\/(?:sd|nvme|disk)/i },
  { label: 'shell fork bomb', regex: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/ },
];

function assertSafeSkillContent(content: string): void {
  for (const rule of DESTRUCTIVE_SKILL_PATTERNS) {
    if (rule.regex.test(content)) {
      throw new Error(`Skill safety check rejected content (${rule.label}).`);
    }
  }
}

function yamlEscape(val: string): string {
  const clean = String(val || '').replace(/\r?\n/g, ' ').trim();
  if (/[:#[\]{}&*!|>'"%@`]/.test(clean) || !clean) {
    return JSON.stringify(clean);
  }
  return clean;
}

function buildFallbackSkillMarkdown(slug: string, req: SkillsHubInstallRequest): string {
  const name = String(req.name || slug).trim();
  const description = String(req.description || `Installed skill from ${req.repo}`).trim();
  const repo = String(req.repo || 'skills-hub').trim();
  const repoUrl = String(req.repoUrl || '').trim();

  return [
    '---',
    `name: ${yamlEscape(name)}`,
    `slug: ${yamlEscape(slug)}`,
    `description: ${yamlEscape(description)}`,
    `source: ${yamlEscape(repo)}`,
    `repoUrl: ${yamlEscape(repoUrl)}`,
    '---',
    '',
    `# ${name}`,
    '',
    description,
    '',
    '## Upstream Reference',
    `- Repository: ${repo}`,
    repoUrl ? `- URL: ${repoUrl}` : '',
    '',
    '## Execution Guidelines',
    '1. 先阅读当前工作区已有实现与规范文档，保持架构与编码风格一致。',
    '2. 围绕本技能对应的专精领域执行结构化拆解、实现与边界条件检查。',
    '3. 修改代码后运行类型检查或最小回归验证，并清晰汇报变更文件与验收结论。',
    '',
  ]
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n');
}

function ensureFrontmatter(raw: string, slug: string, req: SkillsHubInstallRequest): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('---')) {
    const endIdx = trimmed.indexOf('\n---', 3);
    if (endIdx > 0) {
      const fm = trimmed.slice(0, endIdx);
      if (!/\bslug\s*:/i.test(fm)) {
        return `${fm}\nslug: ${yamlEscape(slug)}${trimmed.slice(endIdx)}\n`;
      }
      return `${trimmed}\n`;
    }
  }
  const name = String(req.name || slug).trim();
  const description = String(req.description || `Installed skill from ${req.repo}`).trim();
  const header = [
    '---',
    `name: ${yamlEscape(name)}`,
    `slug: ${yamlEscape(slug)}`,
    `description: ${yamlEscape(description)}`,
    `source: ${yamlEscape(String(req.repo || 'skills-hub'))}`,
    `repoUrl: ${yamlEscape(String(req.repoUrl || ''))}`,
    '---',
    '',
  ].join('\n');
  return `${header}${trimmed}\n`;
}

/**
 * Safely download (or synthesize fallback) and atomically install a SKILL.md into `<targetRootDir>/<slug>/SKILL.md`.
 */
export async function installSkillFromHub(
  req: SkillsHubInstallRequest,
  targetRootDir: string
): Promise<{ slug: string; filePath: string; skillCommand: string; content: string }> {
  const slug = String(req?.slug || '').trim().toLowerCase();
  if (!SLUG_REGEX.test(slug)) {
    throw new Error('Invalid skill slug: must match /^[a-z0-9][a-z0-9-_]{0,63}$/.');
  }

  const absRoot = path.resolve(targetRootDir);
  const skillDir = path.resolve(absRoot, slug);
  if (!skillDir.startsWith(absRoot + path.sep)) {
    throw new Error('Invalid skill install target directory.');
  }
  const filePath = path.join(skillDir, 'SKILL.md');

  let content = '';
  const rawUrl = String(req?.rawSkillUrl || '').trim();
  if (rawUrl && isAllowedRawSkillUrl(rawUrl)) {
    try {
      const res = await fetchWithTimeout(rawUrl, {
        Accept: 'text/plain, text/markdown, */*',
        'User-Agent': 'synapse-agent-skills-hub',
      });
      if (res.ok) {
        const text = await res.text();
        const trimmed = text.trim();
        const looksHtml = /^<!doctype\s+html|^<html\b/i.test(trimmed);
        if (
          trimmed.length >= 24 &&
          Buffer.byteLength(trimmed, 'utf-8') <= MAX_REMOTE_SKILL_BYTES &&
          !looksHtml
        ) {
          content = ensureFrontmatter(trimmed, slug, req);
        }
      }
    } catch {
      // Fall back to clean local template when remote raw SKILL.md is unreachable
    }
  }

  if (!content) {
    content = buildFallbackSkillMarkdown(slug, req);
  }

  assertSafeSkillContent(content);

  fs.mkdirSync(skillDir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf-8');
  fs.renameSync(tmpPath, filePath);

  return {
    slug,
    filePath,
    skillCommand: `/${slug}`,
    content,
  };
}
