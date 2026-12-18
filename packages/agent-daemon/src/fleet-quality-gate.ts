import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  FleetDeliverableManifest,
  FleetQualityGateCommandResult,
  FleetQualityGateIssue,
  FleetQualityGateReport,
} from '@synapse/shared-protocol';

export interface QualityGateExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export type QualityGateExecFn = (
  command: string,
  cwd: string,
  timeoutMs: number
) => Promise<QualityGateExecResult>;

export interface EvaluateQualityGateInput {
  workspaceRoot: string;
  /** Optional worktree or scoped execution directory for verify commands */
  execCwd?: string;
  manifest?: FleetDeliverableManifest;
  /** Relative paths touched by the worker (or run) */
  touchedFiles?: string[];
  /** When true, runs verifyCommands as well (default true) */
  runVerifyCommands?: boolean;
  /** Injectable command runner for tests */
  execCommand?: QualityGateExecFn;
  /** Optional command timeout in ms (default 45000) */
  commandTimeoutMs?: number;
}

const IGNORED_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  '.synapse_bridge',
  '_synapse_bridge',
  'archive',
  '_assets',
  '.obsidian',
  'dist',
]);

const DEFAULT_TEMP_FILENAME_RE =
  /(?:^|[_\-\s.])(?:v\d+|draft\d*|temp|tmp|backup|bak|copy\d*|old)(?:\.[^.]+)?$/i;

const DEFAULT_TEMP_EXT_RE = /\.(?:tmp|bak|swp|orig|rej)$/i;

const DEFAULT_AI_PHRASES = [
  '综上所述',
  '值得注意的是',
  '不仅如此',
  '总而言之',
  '显而易见',
  '降维打击',
  '赋能',
  '抓手',
  '闭环',
  '底层逻辑',
  '手术刀级',
  'delve into',
  'testament to',
  'pivotal role',
  'tapestry of',
  'game-changer',
];

const NOT_X_BUT_Y_RE = /不是[^，。；\n]{2,20}[，,]\s*而是[^，。；\n]{2,24}/g;

const BOLD_LABEL_BULLET_RE = /^\s*(?:[-*+]|\d+\.)\s+\*\*[^*\n]{1,36}\*\*\s*[:：]/;
const ANY_BULLET_RE = /^\s*(?:[-*+]|\d+\.)\s+\S/;

function normalizeRelPath(relPath: string): string {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .trim();
}

function isIgnoredRelPath(relPath: string): boolean {
  const norm = normalizeRelPath(relPath);
  if (!norm) return true;
  const parts = norm.split('/');
  return parts.some((part) => IGNORED_SCAN_DIRS.has(part));
}

function globToRegExp(pattern: string): RegExp {
  const norm = normalizeRelPath(pattern);
  let out = '^';
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out, 'i');
}

function matchesAnyPattern(relPath: string, patterns: string[]): boolean {
  const norm = normalizeRelPath(relPath);
  return patterns.some((p) => {
    const clean = normalizeRelPath(p);
    if (!clean) return false;
    if (clean === norm) return true;
    return globToRegExp(clean).test(norm);
  });
}

function collectFilesInDir(workspaceRoot: string, relDir: string, maxFiles = 400): string[] {
  const rootAbs = path.resolve(workspaceRoot);
  const startAbs = relDir ? path.resolve(rootAbs, normalizeRelPath(relDir)) : rootAbs;
  if (!startAbs.startsWith(rootAbs) || !fs.existsSync(startAbs)) return [];
  const results: string[] = [];
  const stack = [startAbs];
  while (stack.length > 0 && results.length < maxFiles) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (IGNORED_SCAN_DIRS.has(ent.name)) continue;
      if (ent.name.startsWith('.') && ent.name !== '.env.example') continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        const rel = normalizeRelPath(path.relative(rootAbs, full));
        if (rel && !isIgnoredRelPath(rel)) {
          results.push(rel);
          if (results.length >= maxFiles) break;
        }
      }
    }
  }
  return results.sort();
}

function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out.join('\n');
}

function stripQueryAndFragment(target: string): string {
  let clean = target.trim();
  if (clean.startsWith('<') && clean.endsWith('>')) {
    clean = clean.slice(1, -1).trim();
  }
  const spaceTitle = clean.match(/^(\S+)\s+["'(]/);
  if (spaceTitle) clean = spaceTitle[1];
  clean = clean.split('#')[0].split('?')[0].trim();
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // Keep raw target if percent-encoding is malformed
  }
  return clean;
}

function isExternalHref(href: string): boolean {
  const s = href.trim().toLowerCase();
  return (
    !s ||
    s.startsWith('#') ||
    s.startsWith('http://') ||
    s.startsWith('https://') ||
    s.startsWith('mailto:') ||
    s.startsWith('tel:') ||
    s.startsWith('data:') ||
    s.startsWith('sidecar://') ||
    s.startsWith('obsidian://')
  );
}

function resolveLocalReference(
  workspaceRoot: string,
  docRelPath: string,
  rawHref: string
): string | null {
  const rootAbs = path.resolve(workspaceRoot);
  const cleaned = stripQueryAndFragment(rawHref);
  if (!cleaned) return null;

  const docDirAbs = path.dirname(path.resolve(rootAbs, normalizeRelPath(docRelPath)));
  const candidates: string[] = [];
  if (path.isAbsolute(cleaned)) {
    candidates.push(path.resolve(cleaned));
  } else {
    candidates.push(path.resolve(docDirAbs, cleaned));
    candidates.push(path.resolve(rootAbs, cleaned));
  }

  for (const cand of candidates) {
    if ((cand === rootAbs || cand.startsWith(rootAbs + path.sep)) && fs.existsSync(cand)) {
      return cand;
    }
  }
  return null;
}

function inspectImageFile(absPath: string): { valid: boolean; reason?: string } {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return { valid: false, reason: '文件不可读' };
  }
  if (!stat.isFile()) return { valid: false, reason: '目标不是普通文件' };
  if (stat.size === 0) return { valid: false, reason: '文件为 0 字节' };

  const ext = path.extname(absPath).toLowerCase();
  let buf: Buffer;
  try {
    const fd = fs.openSync(absPath, 'r');
    const readLen = Math.min(stat.size, 4096);
    buf = Buffer.alloc(readLen);
    fs.readSync(fd, buf, 0, readLen, 0);
    fs.closeSync(fd);
  } catch {
    return { valid: false, reason: '无法读取图片内容' };
  }

  if (ext === '.svg') {
    const text = buf.toString('utf8');
    if (stat.size < 64 || !/<svg\b/i.test(text)) {
      return { valid: false, reason: `SVG 内容异常或过小 (${stat.size}B)` };
    }
    return { valid: true };
  }

  if (ext === '.png') {
    const isPng =
      buf.length >= 24 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a;
    if (!isPng) return { valid: false, reason: 'PNG 文件头损坏' };
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width < 16 || height < 16 || stat.size < 100) {
      return { valid: false, reason: `疑似占位图 (${width}x${height}, ${stat.size}B)` };
    }
    return { valid: true };
  }

  if (ext === '.jpg' || ext === '.jpeg') {
    const isJpeg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    if (!isJpeg) return { valid: false, reason: 'JPEG 文件头损坏' };
    if (stat.size < 256) return { valid: false, reason: `JPEG 体积过小 (${stat.size}B)` };
    return { valid: true };
  }

  if (ext === '.webp') {
    const isWebp =
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP';
    if (!isWebp) return { valid: false, reason: 'WebP 文件头损坏' };
    if (stat.size < 128) return { valid: false, reason: `WebP 体积过小 (${stat.size}B)` };
    return { valid: true };
  }

  if (ext === '.gif') {
    const hdr = buf.subarray(0, 6).toString('ascii');
    if (hdr !== 'GIF87a' && hdr !== 'GIF89a') return { valid: false, reason: 'GIF 文件头损坏' };
    if (stat.size < 128) return { valid: false, reason: `GIF 体积过小 (${stat.size}B)` };
    return { valid: true };
  }

  if (stat.size < 64) {
    return { valid: false, reason: `图片体积异常过小 (${stat.size}B)` };
  }
  return { valid: true };
}

function defaultExecCommand(
  command: string,
  cwd: string,
  timeoutMs: number
): Promise<QualityGateExecResult> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = cp.spawn('/bin/sh', ['-c', command], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
      });
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      stderr += `\n[timeout after ${timeoutMs}ms]`;
      finish(124);
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 16_000) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 16_000) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      stderr += err.message;
      finish(1);
    });
    child.on('close', (code) => {
      finish(typeof code === 'number' ? code : 1);
    });
  });
}

export async function evaluateDeliverableQualityGate(
  input: EvaluateQualityGateInput
): Promise<FleetQualityGateReport> {
  const rootAbs = path.resolve(input.workspaceRoot);
  const execCwd = input.execCwd ? path.resolve(input.execCwd) : rootAbs;
  const manifest = input.manifest;
  const issues: FleetQualityGateIssue[] = [];
  const checkedSet = new Set<string>();

  const touchedList = Array.from(
    new Set(
      (input.touchedFiles || [])
        .map(normalizeRelPath)
        .filter((rel) => rel && !isIgnoredRelPath(rel))
    )
  );

  const candidateFiles = new Set<string>(touchedList);
  if (manifest?.outputDir) {
    for (const rel of collectFilesInDir(rootAbs, manifest.outputDir)) {
      candidateFiles.add(rel);
    }
  } else if (manifest?.allowedFiles?.length || manifest?.forbiddenTempPatterns?.length) {
    for (const rel of collectFilesInDir(rootAbs, '', 200)) {
      candidateFiles.add(rel);
    }
  }

  const existingCandidates = Array.from(candidateFiles)
    .filter((rel) => {
      const abs = path.resolve(rootAbs, rel);
      return (abs === rootAbs || abs.startsWith(rootAbs + path.sep)) && fs.existsSync(abs) && fs.statSync(abs).isFile();
    })
    .sort();

  for (const rel of existingCandidates) checkedSet.add(rel);

  // 1. Directory whitelist & temporary/conflict artifact check
  const allowedPatterns = (manifest?.allowedFiles || []).map(normalizeRelPath).filter(Boolean);
  const requiredAssets = (manifest?.requiredAssets || []).map(normalizeRelPath).filter(Boolean);
  const extraTempPatterns = (manifest?.forbiddenTempPatterns || []).map(normalizeRelPath).filter(Boolean);

  for (const rel of existingCandidates) {
    const baseName = path.basename(rel);
    const matchesCustomTemp = extraTempPatterns.length > 0 && matchesAnyPattern(rel, extraTempPatterns);
    const explicitlyAllowed =
      (allowedPatterns.length > 0 && matchesAnyPattern(rel, allowedPatterns)) ||
      (requiredAssets.length > 0 && matchesAnyPattern(rel, requiredAssets));
    const matchesBuiltinTemp =
      !explicitlyAllowed &&
      (DEFAULT_TEMP_EXT_RE.test(baseName) || DEFAULT_TEMP_FILENAME_RE.test(baseName));

    if (matchesCustomTemp || (matchesBuiltinTemp && (manifest || touchedList.includes(rel)))) {
      issues.push({
        code: 'TEMP_ARTIFACT',
        severity: 'error',
        filePath: rel,
        detail: `检测到多余的临时或版本碎片文件：${rel}`,
        suggestion: '请将最终内容合入权威主文件，并删除该临时/多版本文件（或移入 archive/ 目录）。',
      });
    } else if (allowedPatterns.length > 0 && !explicitlyAllowed) {
      issues.push({
        code: 'UNDECLARED_FILE',
        severity: 'error',
        filePath: rel,
        detail: `文件 ${rel} 未在交付白名单（allowedFiles）中声明`,
        suggestion: '请合并到白名单权威文件内，或移除多余产出文件。',
      });
    }
  }

  // Required assets presence check
  for (const assetRel of requiredAssets) {
    checkedSet.add(assetRel);
    const abs = path.resolve(rootAbs, assetRel);
    if (!abs.startsWith(rootAbs + path.sep) || !fs.existsSync(abs)) {
      issues.push({
        code: 'MISSING_REQUIRED_ASSET',
        severity: 'error',
        filePath: assetRel,
        detail: `缺少交付契约要求的必需资源文件：${assetRel}`,
        suggestion: '请使用真实工具（如 browser_screenshot(save_path)）生成并落盘该资源。',
      });
      continue;
    }
    const ext = path.extname(assetRel).toLowerCase();
    if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'].includes(ext)) {
      const imgCheck = inspectImageFile(abs);
      if (!imgCheck.valid) {
        issues.push({
          code: 'EMPTY_OR_PLACEHOLDER_IMAGE',
          severity: 'error',
          filePath: assetRel,
          detail: `必需图片资源 ${assetRel} 校验未通过：${imgCheck.reason}`,
          suggestion: '请重新截取真实页面或生成有效图片，禁止留存 0 字节或占位图。',
        });
      }
    } else if (fs.statSync(abs).size === 0) {
      issues.push({
        code: 'MISSING_REQUIRED_ASSET',
        severity: 'error',
        filePath: assetRel,
        detail: `必需资源文件 ${assetRel} 为空（0 字节）`,
        suggestion: '请写入完整有效内容。',
      });
    }
  }

  // 2. Markdown embedded images & local links + 3. Writing style anti-AI check
  const mdFiles = existingCandidates.filter((rel) => /\.(?:md|markdown)$/i.test(rel));
  const styleRule = manifest?.writingStyle;
  const checkAntiAi = styleRule ? styleRule.antiAiTone !== false : Boolean(manifest);
  const customForbiddenPhrases = (styleRule?.forbiddenPhrases || []).map((s) => s.trim()).filter(Boolean);
  const phraseBank = Array.from(new Set([...DEFAULT_AI_PHRASES, ...customForbiddenPhrases]));
  const maxBoldRatio =
    typeof styleRule?.maxBoldLabelListRatio === 'number' && styleRule.maxBoldLabelListRatio > 0
      ? styleRule.maxBoldLabelListRatio
      : 0.65;
  const minDocLines =
    typeof styleRule?.minDocLines === 'number' && styleRule.minDocLines > 0
      ? Math.floor(styleRule.minDocLines)
      : 0;

  for (const rel of mdFiles) {
    const abs = path.resolve(rootAbs, rel);
    let rawText = '';
    try {
      rawText = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const stripped = stripFencedCodeBlocks(rawText);

    // 2a. Markdown images: ![alt](src)
    const imgRe = /!\[([^\]]*)\]\(([^)\n]+)\)/g;
    let match: RegExpExecArray | null;
    while ((match = imgRe.exec(stripped)) !== null) {
      const rawSrc = match[2].trim();
      if (isExternalHref(rawSrc)) continue;
      const resolved = resolveLocalReference(rootAbs, rel, rawSrc);
      if (!resolved) {
        issues.push({
          code: 'BROKEN_IMAGE',
          severity: 'error',
          filePath: rel,
          detail: `文档 ${rel} 引用的图片不存在：${rawSrc}`,
          suggestion: '请核对相对路径，并通过 browser_screenshot(save_path) 或真实素材落盘后再引用。',
        });
        continue;
      }
      const imgCheck = inspectImageFile(resolved);
      if (!imgCheck.valid) {
        issues.push({
          code: 'EMPTY_OR_PLACEHOLDER_IMAGE',
          severity: 'error',
          filePath: rel,
          detail: `文档 ${rel} 引用的图片 ${rawSrc} 异常：${imgCheck.reason}`,
          suggestion: '请替换为真实清晰的截图或素材文件。',
        });
      }
    }

    // 2b. Markdown local links: [label](href)
    const linkRe = /(?<!!)\[([^\]]+)\]\(([^)\n]+)\)/g;
    while ((match = linkRe.exec(stripped)) !== null) {
      const rawHref = match[2].trim();
      if (isExternalHref(rawHref)) continue;
      const resolved = resolveLocalReference(rootAbs, rel, rawHref);
      if (!resolved) {
        issues.push({
          code: 'BROKEN_LINK',
          severity: 'error',
          filePath: rel,
          detail: `文档 ${rel} 中的本地链接目标不存在：${rawHref}`,
          suggestion: '请修正链接路径或移除失效引用。',
        });
      }
    }

    // 3. Anti-AI prose check
    if (checkAntiAi) {
      const lower = stripped.toLowerCase();
      const hitPhrases: string[] = [];
      for (const phrase of phraseBank) {
        if (lower.includes(phrase.toLowerCase())) {
          hitPhrases.push(phrase);
        }
      }
      const contrastHits = stripped.match(NOT_X_BUT_Y_RE) || [];
      const totalAiSignals = hitPhrases.length + contrastHits.length;
      if (totalAiSignals >= 2 || customForbiddenPhrases.some((p) => lower.includes(p.toLowerCase()))) {
        const samples = [
          ...hitPhrases.slice(0, 5),
          ...contrastHits.slice(0, 2).map((s) => `「${s}」`),
        ].join('、');
        issues.push({
          code: 'AI_CLICHE',
          severity: 'error',
          filePath: rel,
          detail: `文档 ${rel} 检测到过多高频 AI 套话或排比句式（${samples}）`,
          suggestion: '请用一线工程师/讲师的平实口吻重写，直接陈述事实、步骤与案例，删去空洞套词。',
        });
      }

      const bodyLines = stripped.split(/\r?\n/);
      let totalBullets = 0;
      let boldLabelBullets = 0;
      for (const line of bodyLines) {
        if (ANY_BULLET_RE.test(line)) {
          totalBullets += 1;
          if (BOLD_LABEL_BULLET_RE.test(line)) {
            boldLabelBullets += 1;
          }
        }
      }
      if (totalBullets >= 5 && boldLabelBullets / totalBullets >= maxBoldRatio) {
        issues.push({
          code: 'BOLD_LIST_OVERUSE',
          severity: 'error',
          filePath: rel,
          detail: `文档 ${rel} 列表项中「**加粗标签**：解释」占比过高（${boldLabelBullets}/${totalBullets}，${Math.round(
            (boldLabelBullets / totalBullets) * 100
          )}%）`,
          suggestion: '请改为自然段落叙述或普通清单，避免每条列表机械加粗开头。',
        });
      }

      if (minDocLines > 0) {
        const nonEmptyLines = bodyLines.filter((l) => l.trim().length > 0).length;
        if (nonEmptyLines < minDocLines) {
          issues.push({
            code: 'SHALLOW_OUTLINE',
            severity: 'error',
            filePath: rel,
            detail: `文档 ${rel} 有效内容仅 ${nonEmptyLines} 行，低于最低深度要求（${minDocLines} 行）`,
            suggestion: '请补充完整操作细节、具体示例与可执行步骤，避免空洞大纲充数。',
          });
        }
      }
    }
  }

  // 4. Code verification commands
  const verifyCommandResults: FleetQualityGateCommandResult[] = [];
  if (input.runVerifyCommands !== false && manifest?.verifyCommands?.length) {
    const runner = input.execCommand ?? defaultExecCommand;
    const timeoutMs = input.commandTimeoutMs ?? 45_000;
    for (const rawCmd of manifest.verifyCommands.slice(0, 6)) {
      const cmd = String(rawCmd || '').trim();
      if (!cmd) continue;
      const res = await runner(cmd, execCwd, timeoutMs);
      const combined = `${res.stdout}\n${res.stderr}`.trim();
      const excerpt = combined.slice(-800);
      verifyCommandResults.push({
        command: cmd,
        exitCode: res.exitCode,
        outputExcerpt: excerpt,
        durationMs: res.durationMs,
      });
      if (res.exitCode !== 0) {
        issues.push({
          code: 'VERIFY_CMD_FAILED',
          severity: 'error',
          detail: `校验命令执行失败（exit=${res.exitCode}）：${cmd}`,
          suggestion: excerpt ? `命令输出摘要：\n${excerpt.slice(-400)}` : '请根据报错修复代码后重新提交。',
        });
      }
    }
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warnCount = issues.filter((i) => i.severity === 'warn').length;
  const passed = errorCount === 0;
  const checkedFiles = Array.from(checkedSet).sort();
  const summary = passed
    ? `确定性质量门禁通过（核验 ${checkedFiles.length} 个文件${
        verifyCommandResults.length > 0 ? `，${verifyCommandResults.length} 条校验命令全绿` : ''
      }${warnCount > 0 ? `，${warnCount} 条提示` : ''}）`
    : `确定性质量门禁拦截：发现 ${errorCount} 项阻断问题${warnCount > 0 ? `、${warnCount} 项提示` : ''}`;

  return {
    passed,
    checkedAt: new Date().toISOString(),
    checkedFiles,
    issues,
    verifyCommandResults: verifyCommandResults.length > 0 ? verifyCommandResults : undefined,
    summary,
  };
}

export function formatQualityGateReceipt(report: FleetQualityGateReport): string {
  const lines: string[] = [
    `[QUALITY GATE RECEIPT] status=${report.passed ? 'PASS' : 'FAIL'} · checkedFiles=${report.checkedFiles.length}`,
    report.summary,
  ];
  if (report.issues.length > 0) {
    lines.push('问题明细：');
    report.issues.slice(0, 12).forEach((issue, idx) => {
      lines.push(
        `${idx + 1}. [${issue.severity.toUpperCase()} · ${issue.code}]${issue.filePath ? ` (${issue.filePath})` : ''} ${issue.detail}${
          issue.suggestion ? `\n   修复建议：${issue.suggestion}` : ''
        }`
      );
    });
  }
  if (report.verifyCommandResults?.length) {
    lines.push('校验命令结果：');
    for (const cmd of report.verifyCommandResults) {
      lines.push(`- \`${cmd.command}\` -> exit=${cmd.exitCode} (${cmd.durationMs}ms)`);
    }
  }
  return lines.join('\n');
}
