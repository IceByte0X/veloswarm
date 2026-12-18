import * as crypto from 'crypto';
import * as path from 'path';
import type { ResolvedLang, WorkspaceAdapter } from '@synapse/shared-protocol';

export const SYNAPSE_VIEW_TYPE = 'synapse-bridge-view';
export const ANTIGRAVITY_RULE_BYTE_LIMIT = 24000;

export const ATTACHABLE_TEXT_EXTENSIONS = new Set([
  'md',
  'canvas',
  'txt',
  'json',
  'csv',
  'yaml',
  'yml',
  'ts',
  'tsx',
  'js',
  'jsx',
  'py',
  'sh',
  'sql',
  'css',
  'html',
  'xml',
]);

export function isAttachableTextFile(file: { extension?: string } | null | undefined): boolean {
  if (!file || typeof file.extension !== 'string') return false;
  return ATTACHABLE_TEXT_EXTENSIONS.has(file.extension.toLowerCase());
}

export const BRAND_LOGO_B64 =
  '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';

export const BRAND_LOGO_SVG = `<svg viewBox="0 0 96 96" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg"><image href="data:image/png;base64,${BRAND_LOGO_B64}" width="96" height="96"/></svg>`;

export const BUILTIN_SKILL_MD = `---
name: synapse-bridge
description: Process incoming instructions and task cards sent from Synapse Agent via the local File-Based Protocol (_synapse_bridge/inbox.md -> _synapse_bridge/outbox.md) and write structured results back to target notes.
---

# Synapse Bridge Protocol Skill

When the user asks you to check or process a Synapse Bridge request (or mentions \`_synapse_bridge/inbox.md\` or \`_antigravity_bridge/inbox.md\`):

1. Read \`inbox.md\` inside the bridge folder in the workspace root. Check YAML frontmatter for \`id\`, \`status: pending\`, \`target_note\`, and \`task_id\`.
2. Update \`status: pending\` to \`status: processing\` in \`inbox.md\` so the sidebar reflects active progress immediately.
3. Fulfill the request using full workspace tools (respecting \`.synapseignore\` / \`.agignore\` privacy rules and Markdown conventions, avoiding unnecessary emojis).
4. Write the final response to \`outbox.md\` in the same folder with the **exact same \`id\`** and \`status: completed\`:

\`\`\`markdown
---
id: <exact id from inbox.md>
status: completed
timestamp: <ISO-8601 timestamp>
target_note: <target_note>
task_id: <task_id if present>
---

<Structured Markdown response>
\`\`\`

5. Update \`status\` in \`inbox.md\` to \`processed\` (only if its \`id\` still matches).
`;

export function getWorkspaceBasePath(
  adapter: Pick<WorkspaceAdapter, 'getBasePath'> | string
): string {
  if (typeof adapter === 'string') return path.resolve(adapter);
  return adapter.getBasePath();
}

export function normalizeRelPath(relPath: string | null | undefined): string {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

export function isInsideRoot(rootAbs: string, targetAbs: string): boolean {
  const resolvedRoot = path.resolve(rootAbs);
  const resolvedTarget = path.resolve(targetAbs);
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`);
}

export function stripEmoji(str: string | null | undefined): string {
  if (!str) return '';
  return String(str)
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/gu, '')
    .replace(/[ \t]{2,}/g, ' ');
}

export function escapeRegExp(str: string): string {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeFileUri(uri: string): string {
  let raw = String(uri || '').trim();
  if (!raw) return '';
  raw = raw.replace(/^file:\/\//i, '');
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // keep raw if malformed percent encoding
  }
  if (/^\/[a-zA-Z]:\//.test(raw)) raw = raw.slice(1);
  return raw.replace(/\\/g, '/').replace(/\/+$/, '');
}

export function normalizeVaultRoot(rawPath: string | null | undefined): string {
  return String(rawPath || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function workspaceUrisMatchVault(
  workspaceUrisRaw: string | null | undefined,
  vaultBasePath: string
): boolean {
  const normVault = normalizeVaultRoot(vaultBasePath);
  if (!normVault) return false;
  try {
    const uris: unknown = JSON.parse(workspaceUrisRaw || '[]');
    if (!Array.isArray(uris)) return false;
    return uris.some((u) => {
      const normUri = normalizeFileUri(String(u)).toLowerCase();
      if (!normUri) return false;
      return normUri === normVault || normUri.startsWith(`${normVault}/`);
    });
  } catch {
    return false;
  }
}

export function extractWorkspaceName(workspaceUrisRaw: string | null | undefined): string {
  try {
    const uris: unknown = JSON.parse(workspaceUrisRaw || '[]');
    if (!Array.isArray(uris) || uris.length === 0) return '';
    const decoded = normalizeFileUri(String(uris[0]));
    return path.basename(decoded) || decoded;
  } catch {
    return '';
  }
}

export function formatClock(isoStr?: string): string {
  const d = isoStr ? new Date(isoStr) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatRelativeTime(isoStr: string | undefined, lang: ResolvedLang): string {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '';
  const diffSec = Math.floor((Date.now() - d.getTime()) / 1000);
  if (lang === 'en') {
    if (diffSec < 60) return 'just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)}d ago`;
    return formatClock(isoStr);
  }
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)}天前`;
  return formatClock(isoStr);
}

export function formatDuration(sec: number): string {
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

export function sanitizeFilename(name: string): string {
  return (name || 'Untitled')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

export const sanitizeFileName = sanitizeFilename;

export interface ParsedFrontmatterMsg {
  meta: Record<string, string>;
  body: string;
}

export function parseFrontmatterMessage(raw: string): ParsedFrontmatterMsg {
  if (!raw) return { meta: {}, body: '' };
  const match = raw.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: raw.trim() };
  const meta: Record<string, string> = {};
  match[1].split(/\r?\n/).forEach((line) => {
    const idx = line.indexOf(':');
    if (idx > 0) {
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
      meta[k] = v;
    }
  });
  return { meta, body: match[2].trim() };
}

export function buildFrontmatterMessage(
  meta: Record<string, string | number | boolean | undefined>,
  body: string
): string {
  const lines = ['---'];
  Object.entries(meta).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') {
      lines.push(`${k}: ${String(v).replace(/\r?\n/g, ' ')}`);
    }
  });
  lines.push('---', '', body.trim(), '');
  return lines.join('\n');
}

/**
 * Recursively ensure a workspace-relative folder path exists via WorkspaceAdapter.
 */
export async function ensureWorkspaceFolder(
  workspace: WorkspaceAdapter,
  folder: string
): Promise<void> {
  const clean = normalizeRelPath(folder);
  if (!clean) return;
  await workspace.ensureDir(clean);
}

/**
 * Compute deterministic SHA-1 hex digest (truncated optionally).
 */
export function sha1Hex(text: string, sliceLen = 12): string {
  const hex = crypto.createHash('sha1').update(text, 'utf8').digest('hex');
  return sliceLen > 0 ? hex.slice(0, sliceLen) : hex;
}

const TOOL_ZH_LABELS: Record<string, string> = {
  batch_search: '检索工作区',
  fast_batch_search: '检索工作区',
  quick_outline: '分析文件结构',
  fast_quick_outline: '分析文件结构',
  read_slices: '读取文件片段',
  fast_read_slices: '读取文件片段',
  apply_edits: '批量修改文件',
  fast_apply_edits: '批量修改文件',
  run_checks: '运行检查命令',
  fast_run_checks: '运行检查命令',
  read_file: '读取文件',
  view_file: '查看文件',
  write_file: '写入文件',
  write_to_file: '写入文件',
  edit_file: '编辑文件',
  replace_file_content: '更新文件内容',
  multi_replace_file_content: '批量更新文件',
  run_command: '执行终端命令',
  command_status: '检查命令状态',
  list_dir: '列出目录内容',
  find_by_name: '按文件名查找',
  grep_search: '检索文件内容',
  search_web: '网页搜索',
  read_url_content: '抓取网页内容',
  search_sessions: '检索历史会话',
  read_session: '读取会话记录',
  board_read: '读取项目记忆板',
  board_post: '更新项目记忆板',
  search_vault: '检索知识库',
  read_note: '读取笔记',
  get_note_graph: '分析双链图谱',
  list_pinned_memory: '查看置顶记忆',
  propose_note_edit: '提交笔记修改建议',
  get_bridge_status: '检查桥接状态',
};

export function normalizeToolSlug(rawTitle: string): string {
  return String(rawTitle || 'tool')
    .trim()
    .replace(/^mcp_[a-z0-9-]+_fast_/i, '')
    .replace(/^mcp_[a-z0-9-]+_/i, '');
}

export function formatToolDisplayName(
  rawTitle: string,
  langPref = 'zh'
): { slug: string; displayName: string } {
  const slug = normalizeToolSlug(rawTitle);
  const zhHint = TOOL_ZH_LABELS[slug] || TOOL_ZH_LABELS[slug.toLowerCase()];
  if (langPref !== 'en' && zhHint) {
    return { slug, displayName: `${zhHint}（${slug}）` };
  }
  return { slug, displayName: slug };
}
