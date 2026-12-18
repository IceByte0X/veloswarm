import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type ProactiveProposalPriority = 'high' | 'medium' | 'low';
export type ProactiveProposalStatus = 'pending' | 'approved' | 'dismissed' | 'launched';

export interface ProactiveProposal {
  id: string;
  workspaceId: string;
  workspaceName: string;
  title: string;
  category: string;
  priority: ProactiveProposalPriority;
  rationale: string;
  evidence: string[];
  suggestedTitle: string;
  suggestedObjective: string;
  status: ProactiveProposalStatus;
  createdAt: string;
  updatedAt: string;
  launchedRunId?: string;
}

export interface ProactiveStoreFile {
  version: 1;
  lastScannedAt?: string;
  proposals: ProactiveProposal[];
}

export interface WorkspaceProactiveDigest {
  workspaceId: string;
  workspaceName: string;
  workspaceKind: string;
  summaryText: string;
  recentFiles: string[];
  detectedStyle: 'content-creator' | 'software-project' | 'knowledge-base';
}

export function loadProactiveStore(filePath: string): ProactiveStoreFile {
  if (!fs.existsSync(filePath)) {
    return { version: 1, proposals: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<ProactiveStoreFile>;
    return {
      version: 1,
      lastScannedAt: typeof parsed.lastScannedAt === 'string' ? parsed.lastScannedAt : undefined,
      proposals: Array.isArray(parsed.proposals) ? parsed.proposals : [],
    };
  } catch {
    return { version: 1, proposals: [] };
  }
}

export function saveProactiveStore(filePath: string, data: ProactiveStoreFile): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function readSmallText(absPath: string, maxChars = 700): string {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > 256 * 1024) return '';
    return fs.readFileSync(absPath, 'utf8').trim().slice(0, maxChars);
  } catch {
    return '';
  }
}

function collectRecentMarkdownFiles(
  rootDir: string,
  maxDepth = 3,
  maxFiles = 24
): Array<{ rel: string; mtimeMs: number }> {
  const found: Array<{ rel: string; mtimeMs: number }> = [];
  const skipDirs = new Set([
    '.git',
    'node_modules',
    '_synapse_bridge',
    'dist',
    'build',
    '.next',
    '.obsidian',
  ]);
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || found.length > 200) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || skipDirs.has(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(abs, depth + 1);
      } else if (ent.isFile() && /\.(?:md|mdx|txt)$/i.test(ent.name)) {
        try {
          const st = fs.statSync(abs);
          found.push({
            rel: path.relative(rootDir, abs).replace(/\\/g, '/'),
            mtimeMs: st.mtimeMs,
          });
        } catch {
          // skip
        }
      }
    }
  };
  walk(rootDir, 0);
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, maxFiles);
}

/**
 * Builds a concise, grounded local workspace digest (historical articles/topics for
 * creator vaults, or package/git/TODO pulse for code repos) for proactive scouting.
 */
export function collectWorkspaceProactiveDigest(
  workspaceId: string,
  workspaceName: string,
  workspaceKind: string,
  basePath: string
): WorkspaceProactiveDigest {
  const recentMd = collectRecentMarkdownFiles(basePath);
  const recentFiles = recentMd.map((f) => f.rel);

  const hasContentSignals = recentFiles.some((f) =>
    /已发布|未发布|选题库|复盘与数据|公众号|文章|草稿/i.test(f)
  );
  const hasPkgJson = fs.existsSync(path.join(basePath, 'package.json'));
  const hasPyProj = fs.existsSync(path.join(basePath, 'pyproject.toml'));
  const hasCargo = fs.existsSync(path.join(basePath, 'Cargo.toml'));
  const detectedStyle: WorkspaceProactiveDigest['detectedStyle'] = hasContentSignals
    ? 'content-creator'
    : hasPkgJson || hasPyProj || hasCargo
      ? 'software-project'
      : 'knowledge-base';

  const parts: string[] = [
    `工作区名称：${workspaceName}（类型：${workspaceKind}，识别场景：${detectedStyle}）`,
  ];

  // Include README excerpt if found
  const readmeCand =
    recentMd.find((f) => /(?:^|\/)README\.md$/i.test(f.rel))?.rel ||
    (fs.existsSync(path.join(basePath, 'README.md')) ? 'README.md' : '');
  if (readmeCand) {
    const excerpt = readSmallText(path.join(basePath, readmeCand), 700);
    if (excerpt) {
      parts.push(`\n### README 摘要 (${readmeCand})\n${excerpt}`);
    }
  }

  if (recentFiles.length > 0) {
    parts.push(`\n### 最近活跃文档 (${recentFiles.length} 份)\n${recentFiles.slice(0, 18).map((f) => `- ${f}`).join('\n')}`);
  }

  // Extract a couple of recent titles/excerpts from top 3 recent markdown files
  const sampleDocs = recentMd
    .filter((f) => !/(?:^|\/)README\.md$/i.test(f.rel))
    .slice(0, 3);
  for (const doc of sampleDocs) {
    const body = readSmallText(path.join(basePath, doc.rel), 360);
    if (body) {
      parts.push(`\n#### 样本片段：${doc.rel}\n${body}`);
    }
  }

  // If software project, capture recent git commits cleanly
  if (detectedStyle === 'software-project' && fs.existsSync(path.join(basePath, '.git'))) {
    try {
      const logOut = execFileSync('git', ['log', '-n', '8', '--pretty=format:%h %ad %s', '--date=short'], {
        cwd: basePath,
        encoding: 'utf8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (logOut) {
        parts.push(`\n### 最近 Git 提交\n${logOut}`);
      }
    } catch {
      // non-fatal
    }
  }

  return {
    workspaceId,
    workspaceName,
    workspaceKind,
    summaryText: parts.join('\n').slice(0, 3800),
    recentFiles,
    detectedStyle,
  };
}

export function buildProactiveScoutPrompt(digest: WorkspaceProactiveDigest): string {
  const roleHint =
    digest.detectedStyle === 'content-creator'
      ? '你是用户的「主动内容主理人」。请结合历史已发布/未发布/选题库风格与当前行业热点，主动提出 2~3 个立即可拍板执行的高潜选题或复盘推进提案。'
      : digest.detectedStyle === 'software-project'
        ? '你是用户的「主动研发技术总监」。请结合项目最近提交与文档现状，主动提出 2~3 个最高价值、可直接派多 Agent 舰队落地的优化/补测/发布提案。'
        : '你是用户的「主动个人参谋长」。请结合工作区最近文档脉络，主动提出 2~3 个最有价值的整理、研究或交付提案。';

  return [
    roleHint,
    '',
    '严格输出一个 JSON 数组（不要包裹多余解释文字），包含 2 到 3 个提案对象，字段如下：',
    '[',
    '  {',
    '    "title": "简短吸睛的提案标题（<=28字）",',
    '    "category": "热点选题 | 质量加固 | 效率提速 | 知识复盘",',
    '    "priority": "high | medium | low",',
    '    "rationale": "为什么现在最值得干这件事（1~2句，直接给理由与收益）",',
    '    "evidence": ["引用本工作区真实文件名或提交记录作为依据"],',
    '    "suggestedTitle": "拍板后创建的舰队战役标题",',
    '    "suggestedObjective": "拍板后直接发给多 Agent 总指挥的完整可执行任务书（含明确交付文件路径与验收标准）"',
    '  }',
    ']',
    '',
    '=== 当前工作区真实快照 ===',
    digest.summaryText,
  ].join('\n');
}

function normalizePriority(raw: unknown): ProactiveProposalPriority {
  const v = String(raw || '').toLowerCase();
  if (v === 'high' || v === 'p0' || v === 'urgent') return 'high';
  if (v === 'low' || v === 'p2') return 'low';
  return 'medium';
}

export function parseProactiveProposalsFromLlm(
  rawText: string,
  digest: WorkspaceProactiveDigest
): ProactiveProposal[] {
  const now = new Date().toISOString();
  const makeId = () => `prop_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

  const tryExtractArray = (text: string): unknown[] | null => {
    const trimmed = String(text || '').trim();
    if (!trimmed) return null;
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced ? fenced[1].trim() : trimmed;
    const start = candidate.indexOf('[');
    const end = candidate.lastIndexOf(']');
    if (start < 0 || end <= start) return null;
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1));
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  const arr = tryExtractArray(rawText);
  if (arr && arr.length > 0) {
    const out: ProactiveProposal[] = [];
    for (const item of arr.slice(0, 4)) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const title = String(obj.title || '').trim();
      const suggestedObjective = String(obj.suggestedObjective || '').trim();
      if (!title || !suggestedObjective) continue;
      const evidence = Array.isArray(obj.evidence)
        ? obj.evidence.map((e) => String(e || '').trim()).filter(Boolean).slice(0, 4)
        : [];
      out.push({
        id: makeId(),
        workspaceId: digest.workspaceId,
        workspaceName: digest.workspaceName,
        title: title.slice(0, 60),
        category: String(obj.category || '主动建议').trim().slice(0, 20),
        priority: normalizePriority(obj.priority),
        rationale: String(obj.rationale || '基于当前工作区活跃进展自动识别的高价值推进项。')
          .trim()
          .slice(0, 260),
        evidence,
        suggestedTitle: String(obj.suggestedTitle || title).trim().slice(0, 64),
        suggestedObjective: suggestedObjective.slice(0, 1200),
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      });
    }
    if (out.length > 0) return out;
  }

  // Deterministic local fallback if LLM output was unparseable (still grounded in real local files!)
  const sampleEvidence = digest.recentFiles.slice(0, 3);
  if (digest.detectedStyle === 'content-creator') {
    return [
      {
        id: makeId(),
        workspaceId: digest.workspaceId,
        workspaceName: digest.workspaceName,
        title: '结合历史爆款风格生成本周高潜选题提案',
        category: '热点选题',
        priority: 'high',
        rationale: '已检测到内容发布与选题目录，可直接分析历史风格并联动联网侦察，产出待你拍板的本周选题库。',
        evidence: sampleEvidence,
        suggestedTitle: `${digest.workspaceName} · 本周主动选题与热点提案`,
        suggestedObjective: `先梳理本工作区已有历史文章与选题库风格（参考：${sampleEvidence.join('、') || '工作区目录'}），再联网抓取近 7 天行业高热事件并去重，最终生成一份包含 3 个可执行选题、拟定标题、切入点和大纲的提案文档，等待我审核拍板后再动笔。`,
        status: 'pending',
        createdAt: now,
        updatedAt: now,
      },
    ];
  }

  return [
    {
      id: makeId(),
      workspaceId: digest.workspaceId,
      workspaceName: digest.workspaceName,
      title: `梳理「${digest.workspaceName}」近期改动并输出下一步行动清单`,
      category: '效率提速',
      priority: 'medium',
      rationale: '基于工作区最近活跃文件与提交脉络，自动汇总未闭环事项并给出可执行落地计划。',
      evidence: sampleEvidence,
      suggestedTitle: `${digest.workspaceName} · 进展复盘与优先行动计划`,
      suggestedObjective: `全面检视当前工作区近期活跃文件（${sampleEvidence.join('、') || '根目录'}）与未完成事项，整理出按 ROI 排序的 Top 3 优先推进项并给出具体实施方案与风险提示。`,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    },
  ];
}
