import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CliSyncApplyResponse,
  CliSyncDiffLine,
  CliSyncPreviewResponse,
  CliSyncRestoreResponse,
  CliSyncTargetId,
  CliSyncTargetStatus,
} from '@synapse/shared-protocol';
import { computeLineDiff } from './diff';

const TOML_MANAGED_BEGIN = '# BEGIN VELOSWARM MANAGED GATEWAY';
const TOML_MANAGED_END = '# END VELOSWARM MANAGED GATEWAY';
const TOML_MANAGED_COMMENT = '# veloswarm-managed';

export const CLI_SYNC_TARGET_IDS: readonly CliSyncTargetId[] = [
  'claude',
  'codex',
  'opencode',
  'gemini',
  'workbuddy',
];

export interface CliSyncCommonOptions {
  homeDir?: string;
  backupDir?: string;
  gatewayBaseUrl?: string;
  authToken?: string;
  poolId?: string;
  model?: string;
}

export interface CliSyncRestoreOptions {
  homeDir?: string;
  backupDir?: string;
  backupPath?: string;
}

interface BackupManifestEntry {
  target: CliSyncTargetId;
  configPath: string;
  backupPath: string;
  existed: boolean;
  createdAt: string;
  restored?: boolean;
}

/* ==========================================================================
 * Byte-Exact Comment-Preserving JSONC Splicer (Dependency-Free)
 * ========================================================================== */

interface JsoncObjectEntry {
  key: string;
  keyStart: number;
  keyEnd: number;
  valueStart: number;
  valueEnd: number;
  valueNode: JsoncNode;
}

type JsoncNode =
  | {
      kind: 'object';
      start: number;
      end: number;
      entries: JsoncObjectEntry[];
    }
  | {
      kind: 'array' | 'string' | 'primitive';
      start: number;
      end: number;
    };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * Replace `//` line comments and `/* ... *\/` block comments with spaces while preserving
 * exact character offsets and all `\r` / `\n` line breaks.
 */
function blankJsoncCommentsPreserveLength(raw: string): string {
  const chars = Array.from(raw);
  const len = chars.length;
  let i = 0;
  let inString = false;

  while (i < len) {
    const ch = chars[i];
    if (inString) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      i++;
      continue;
    }

    if (ch === '/' && i + 1 < len && chars[i + 1] === '/') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      while (i < len && chars[i] !== '\n' && chars[i] !== '\r') {
        chars[i] = ' ';
        i++;
      }
      continue;
    }

    if (ch === '/' && i + 1 < len && chars[i + 1] === '*') {
      chars[i] = ' ';
      chars[i + 1] = ' ';
      i += 2;
      while (i < len) {
        if (chars[i] === '*' && i + 1 < len && chars[i + 1] === '/') {
          chars[i] = ' ';
          chars[i + 1] = ' ';
          i += 2;
          break;
        }
        if (chars[i] !== '\n' && chars[i] !== '\r') {
          chars[i] = ' ';
        }
        i++;
      }
      continue;
    }

    i++;
  }

  return chars.join('');
}

function stripTrailingCommasForStrictParse(shadow: string): string {
  const chars = Array.from(shadow);
  const len = chars.length;
  let i = 0;
  let inString = false;

  while (i < len) {
    const ch = chars[i];
    if (inString) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      i++;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < len && /\s/.test(chars[j])) j++;
      if (j < len && (chars[j] === '}' || chars[j] === ']')) {
        chars[i] = ' ';
      }
    }
    i++;
  }

  return chars.join('');
}

export function parseJsoncObject(rawText: string): Record<string, unknown> | null {
  if (!rawText || !rawText.trim()) return null;
  try {
    const shadow = blankJsoncCommentsPreserveLength(rawText);
    const strict = stripTrailingCommasForStrictParse(shadow);
    const parsed = JSON.parse(strict) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function skipWs(s: string, pos: number): number {
  let i = pos;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      i++;
    } else {
      break;
    }
  }
  return i;
}

function scanJsoncString(s: string, pos: number): { start: number; end: number; value: string } | null {
  if (s[pos] !== '"') return null;
  let i = pos + 1;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"') {
      const end = i + 1;
      try {
        const value = JSON.parse(s.slice(pos, end)) as string;
        return { start: pos, end, value };
      } catch {
        return null;
      }
    }
    i++;
  }
  return null;
}

function scanJsoncValue(s: string, startPos: number): JsoncNode | null {
  const pos = skipWs(s, startPos);
  if (pos >= s.length) return null;
  const ch = s[pos];

  if (ch === '{') {
    return scanJsoncObject(s, pos);
  }
  if (ch === '[') {
    let i = skipWs(s, pos + 1);
    if (i < s.length && s[i] === ']') {
      return { kind: 'array', start: pos, end: i + 1 };
    }
    while (i < s.length) {
      const elem = scanJsoncValue(s, i);
      if (!elem) return null;
      i = skipWs(s, elem.end);
      if (s[i] === ',') {
        i = skipWs(s, i + 1);
        if (s[i] === ']') {
          return { kind: 'array', start: pos, end: i + 1 };
        }
        continue;
      }
      if (s[i] === ']') {
        return { kind: 'array', start: pos, end: i + 1 };
      }
      return null;
    }
    return null;
  }
  if (ch === '"') {
    const str = scanJsoncString(s, pos);
    return str ? { kind: 'string', start: str.start, end: str.end } : null;
  }

  // Primitive: true, false, null, number
  let i = pos;
  while (i < s.length && !/[\s,}\]]/.test(s[i])) {
    i++;
  }
  if (i === pos) return null;
  const token = s.slice(pos, i);
  if (token === 'true' || token === 'false' || token === 'null' || /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(token)) {
    return { kind: 'primitive', start: pos, end: i };
  }
  return null;
}

function scanJsoncObject(
  s: string,
  startPos: number
): Extract<JsoncNode, { kind: 'object' }> | null {
  const pos = skipWs(s, startPos);
  if (s[pos] !== '{') return null;

  const entries: JsoncObjectEntry[] = [];
  let i = skipWs(s, pos + 1);

  if (i < s.length && s[i] === '}') {
    return { kind: 'object', start: pos, end: i + 1, entries };
  }

  while (i < s.length) {
    const keyToken = scanJsoncString(s, i);
    if (!keyToken) return null;
    i = skipWs(s, keyToken.end);
    if (s[i] !== ':') return null;
    i = skipWs(s, i + 1);
    const valNode = scanJsoncValue(s, i);
    if (!valNode) return null;

    entries.push({
      key: keyToken.value,
      keyStart: keyToken.start,
      keyEnd: keyToken.end,
      valueStart: valNode.start,
      valueEnd: valNode.end,
      valueNode: valNode,
    });

    i = skipWs(s, valNode.end);
    if (s[i] === ',') {
      i = skipWs(s, i + 1);
      if (s[i] === '}') {
        return { kind: 'object', start: pos, end: i + 1, entries };
      }
      continue;
    }
    if (s[i] === '}') {
      return { kind: 'object', start: pos, end: i + 1, entries };
    }
    return null;
  }

  return null;
}

function getLineIndentAt(text: string, offset: number): string {
  const lastNl = text.lastIndexOf('\n', Math.max(0, offset - 1));
  const lineStart = lastNl === -1 ? 0 : lastNl + 1;
  let end = lineStart;
  while (end < offset && (text[end] === ' ' || text[end] === '\t')) {
    end++;
  }
  return text.slice(lineStart, end);
}

function detectIndentUnit(text: string, root: Extract<JsoncNode, { kind: 'object' }>): string {
  if (root.entries.length > 0) {
    const parentIndent = getLineIndentAt(text, root.start);
    const firstIndent = getLineIndentAt(text, root.entries[0].keyStart);
    if (firstIndent.length > parentIndent.length && firstIndent.startsWith(parentIndent)) {
      return firstIndent.slice(parentIndent.length);
    }
  }
  return '  ';
}

function formatJsonValueForIndent(
  value: unknown,
  indentUnit: string,
  baseIndent: string,
  eol: string
): string {
  const raw = JSON.stringify(value, null, indentUnit);
  if (!raw.includes('\n')) return raw;
  return raw
    .split('\n')
    .map((line, idx) => (idx === 0 ? line : `${baseIndent}${line}`))
    .join(eol);
}

function findLineEndAfter(text: string, offset: number): number {
  const lf = text.indexOf('\n', offset);
  if (lf === -1) return text.length;
  if (lf > offset && text[lf - 1] === '\r') {
    return lf - 1;
  }
  return lf;
}

function resolveObjectAtPath(
  text: string,
  keyPath: string[]
): { shadow: string; obj: Extract<JsoncNode, { kind: 'object' }> } | null {
  const shadow = blankJsoncCommentsPreserveLength(text);
  const root = scanJsoncValue(shadow, 0);
  if (!root || root.kind !== 'object') return null;

  let cur: Extract<JsoncNode, { kind: 'object' }> = root;
  for (const segment of keyPath) {
    const found = cur.entries.find((e) => e.key === segment);
    if (!found || found.valueNode.kind !== 'object') return null;
    cur = found.valueNode;
  }
  return { shadow, obj: cur };
}

/**
 * Surgically splice key/value updates into a JSON/JSONC document while preserving
 * all `//` and `/* ... *\/` comments, indentation, line endings, and unrelated keys byte-for-byte.
 * Nested plain-object updates merge recursively in-place.
 * Falls back cleanly to formatted JSON only if the input is empty or unparseable.
 */
export function spliceJsoncKeys(
  rawText: string,
  updates: Record<string, unknown>
): string {
  if (!rawText || !rawText.trim()) {
    return `${JSON.stringify(updates, null, 2)}\n`;
  }

  const initialShadow = blankJsoncCommentsPreserveLength(rawText);
  const initialRoot = scanJsoncValue(initialShadow, 0);
  if (!initialRoot || initialRoot.kind !== 'object' || skipWs(initialShadow, initialRoot.end) !== initialShadow.length) {
    return `${JSON.stringify(updates, null, 2)}\n`;
  }

  const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
  const indentUnit = detectIndentUnit(rawText, initialRoot);
  let current = rawText;

  const applyAtPath = (keyPath: string[], patch: Record<string, unknown>): void => {
    for (const [key, newVal] of Object.entries(patch)) {
      if (newVal === undefined) continue;
      const located = resolveObjectAtPath(current, keyPath);
      if (!located) continue;
      const { shadow, obj } = located;
      const existing = obj.entries.find((e) => e.key === key);

      if (existing) {
        if (existing.valueNode.kind === 'object' && isPlainObject(newVal)) {
          applyAtPath([...keyPath, key], newVal);
          continue;
        }
        const entryIndent = getLineIndentAt(current, existing.keyStart);
        const formatted = formatJsonValueForIndent(newVal, indentUnit, entryIndent, eol);
        const prevSlice = current.slice(existing.valueStart, existing.valueEnd);
        if (prevSlice !== formatted) {
          current = current.slice(0, existing.valueStart) + formatted + current.slice(existing.valueEnd);
        }
        continue;
      }

      // Insert new property into `obj`
      const parentIndent = getLineIndentAt(current, obj.start);
      const childIndent =
        obj.entries.length > 0
          ? getLineIndentAt(current, obj.entries[0].keyStart)
          : `${parentIndent}${indentUnit}`;
      const formattedVal = formatJsonValueForIndent(newVal, indentUnit, childIndent, eol);
      const propText = `${JSON.stringify(key)}: ${formattedVal}`;
      const objInner = current.slice(obj.start + 1, obj.end - 1);
      const isMultiline = objInner.includes('\n');

      if (obj.entries.length === 0) {
        if (!isMultiline) {
          const replacement = `{${eol}${childIndent}${propText}${eol}${parentIndent}}`;
          current = current.slice(0, obj.start) + replacement + current.slice(obj.end);
        } else {
          // Preserve any comments inside the empty multiline object
          const closeLineStart = current.lastIndexOf('\n', obj.end - 1) + 1;
          current =
            current.slice(0, closeLineStart) +
            `${childIndent}${propText}${eol}` +
            current.slice(closeLineStart);
        }
        continue;
      }

      const lastEntry = obj.entries[obj.entries.length - 1];
      const afterLastShadow = shadow.slice(lastEntry.valueEnd, obj.end - 1);
      const commaRelIdx = afterLastShadow.indexOf(',');
      const hasTrailingComma = commaRelIdx !== -1;

      if (!isMultiline) {
        if (hasTrailingComma) {
          const insertPos = lastEntry.valueEnd + commaRelIdx + 1;
          current = current.slice(0, insertPos) + ` ${propText}` + current.slice(insertPos);
        } else {
          const insertPos = lastEntry.valueEnd;
          current = current.slice(0, insertPos) + `, ${propText}` + current.slice(insertPos);
        }
        continue;
      }

      // Multiline object with >= 1 existing entries:
      // 1. Ensure comma exists immediately after lastEntry.valueEnd (before any inline comment).
      // 2. Insert new property on the line immediately following lastEntry's line (or comma's line).
      if (hasTrailingComma) {
        const commaAbs = lastEntry.valueEnd + commaRelIdx;
        const insertLineEnd = findLineEndAfter(current, commaAbs);
        current =
          current.slice(0, insertLineEnd) +
          `${eol}${childIndent}${propText}` +
          current.slice(insertLineEnd);
      } else {
        const commaPos = lastEntry.valueEnd;
        const lineEnd = findLineEndAfter(current, commaPos);
        if (lineEnd >= obj.end - 1) {
          // Closing brace is on the same line as lastEntry
          current =
            current.slice(0, commaPos) +
            `,${eol}${childIndent}${propText}${eol}${parentIndent}` +
            current.slice(obj.end - 1);
        } else {
          // Preserve any trailing inline comment between commaPos and lineEnd
          current =
            current.slice(0, commaPos) +
            ',' +
            current.slice(commaPos, lineEnd) +
            `${eol}${childIndent}${propText}` +
            current.slice(lineEnd);
        }
      }
    }
  };

  applyAtPath([], updates);
  return current;
}

/* ==========================================================================
 * Path, Backup & Target Metadata Helpers
 * ========================================================================== */

function resolveHomeDir(homeDir?: string): string {
  return path.resolve(homeDir?.trim() || os.homedir());
}

function resolveBackupDir(opts?: { homeDir?: string; backupDir?: string }): string {
  if (opts?.backupDir?.trim()) {
    return path.resolve(opts.backupDir.trim());
  }
  return path.join(resolveHomeDir(opts?.homeDir), '.synapse-agent', 'cli-sync-backups');
}

function resolveTargetMeta(target: CliSyncTargetId, homeDir: string): {
  label: string;
  configPath: string;
  managedKeys: string[];
} {
  switch (target) {
    case 'claude':
      return {
        label: 'Claude Code',
        configPath: path.join(homeDir, '.claude', 'settings.json'),
        managedKeys: ['env.ANTHROPIC_BASE_URL', 'env.ANTHROPIC_AUTH_TOKEN'],
      };
    case 'codex':
      return {
        label: 'Codex CLI',
        configPath: path.join(homeDir, '.codex', 'config.toml'),
        managedKeys: ['model_provider', '[model_providers.veloswarm]'],
      };
    case 'opencode':
      return {
        label: 'OpenCode',
        configPath: path.join(homeDir, '.config', 'opencode', 'opencode.json'),
        managedKeys: ['provider.veloswarm', 'model'],
      };
    case 'gemini':
      return {
        label: 'Gemini CLI',
        configPath: path.join(homeDir, '.gemini', 'settings.json'),
        managedKeys: ['env.GOOGLE_GEMINI_BASE_URL', 'env.GEMINI_API_KEY'],
      };
    case 'workbuddy':
      return {
        label: 'WorkBuddy / CodeBuddy',
        configPath: path.join(homeDir, '.codebuddy', 'settings.json'),
        managedKeys: ['env.OPENAI_BASE_URL', 'env.OPENAI_API_KEY', 'model'],
      };
  }
}

function normalizeGatewayBaseUrl(url?: string): string {
  const clean = (url || 'http://127.0.0.1:43118/v1/gateway').trim().replace(/\/+$/, '');
  return clean;
}

function normalizeOpenAiGatewayUrl(url?: string): string {
  const base = normalizeGatewayBaseUrl(url);
  return base.endsWith('/v1') ? base : `${base}/v1`;
}

function ensureSecureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Ignore on non-POSIX filesystems
  }
}

function writeSecureFile(filePath: string, data: string | Buffer): void {
  ensureSecureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, data, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on non-POSIX filesystems
  }
}

function getManifestPath(backupDir: string, target: CliSyncTargetId): string {
  return path.join(backupDir, `${target}-backups.json`);
}

function readBackupManifest(backupDir: string, target: CliSyncTargetId): BackupManifestEntry[] {
  const manifestPath = getManifestPath(backupDir, target);
  if (!fs.existsSync(manifestPath)) return [];
  try {
    const raw = fs.readFileSync(manifestPath, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as BackupManifestEntry[]) : [];
  } catch {
    return [];
  }
}

function writeBackupManifest(
  backupDir: string,
  target: CliSyncTargetId,
  entries: BackupManifestEntry[]
): void {
  writeSecureFile(getManifestPath(backupDir, target), `${JSON.stringify(entries, null, 2)}\n`);
}

function findLatestBackup(backupDir: string, target: CliSyncTargetId): BackupManifestEntry | null {
  const entries = readBackupManifest(backupDir, target).filter((e) => fs.existsSync(e.backupPath));
  if (entries.length > 0) {
    return entries[entries.length - 1];
  }
  // Fallback: scan directory for <target>-*.bak files
  if (!fs.existsSync(backupDir)) return null;
  try {
    const prefix = `${target}-`;
    const files = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith(prefix) && f.endsWith('.bak'))
      .sort();
    if (files.length === 0) return null;
    const latest = path.join(backupDir, files[files.length - 1]);
    const st = fs.statSync(latest);
    return {
      target,
      configPath: '',
      backupPath: latest,
      existed: true,
      createdAt: st.mtime.toISOString(),
    };
  } catch {
    return null;
  }
}

function escapeTomlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/* ==========================================================================
 * Per-CLI Surgical Config Builders
 * ========================================================================== */

/**
 * Surgically splice Claude Code ~/.claude/settings.json preserving JSONC comments & unrelated keys.
 */
function buildClaudeNextContent(before: string, opts: CliSyncCommonOptions): string {
  const gatewayBase = normalizeGatewayBaseUrl(opts.gatewayBaseUrl);
  const authToken = (opts.authToken || '').trim();
  const envPatch: Record<string, unknown> = {
    ANTHROPIC_BASE_URL: gatewayBase,
    ANTHROPIC_AUTH_TOKEN: authToken,
  };
  if (opts.model?.trim()) {
    const m = opts.model.trim();
    envPatch.ANTHROPIC_MODEL = opts.poolId?.trim() ? `${opts.poolId.trim()}/${m}` : m;
  }
  return spliceJsoncKeys(before, { env: envPatch });
}

/**
 * Surgically splice OpenCode ~/.config/opencode/opencode.json preserving JSONC comments & other providers.
 */
function buildOpenCodeNextContent(before: string, opts: CliSyncCommonOptions): string {
  const openaiBaseUrl = normalizeOpenAiGatewayUrl(opts.gatewayBaseUrl);
  const authToken = (opts.authToken || '').trim();
  const baseModel = opts.model?.trim() || 'default';
  const routedModel = opts.poolId?.trim() ? `${opts.poolId.trim()}/${baseModel}` : baseModel;

  const providerOptions: Record<string, unknown> = {
    baseURL: openaiBaseUrl,
  };
  if (authToken) {
    providerOptions.apiKey = authToken;
  }

  const updates: Record<string, unknown> = {
    provider: {
      veloswarm: {
        npm: '@ai-sdk/openai-compatible',
        name: 'VeloSwarm Local Gateway',
        options: providerOptions,
        models: {
          [routedModel]: { name: routedModel },
        },
      },
    },
  };
  if (opts.model?.trim()) {
    updates.model = `veloswarm/${routedModel}`;
  }
  return spliceJsoncKeys(before, updates);
}

/**
 * Surgically splice Gemini CLI ~/.gemini/settings.json preserving JSONC comments & unrelated keys.
 */
function buildGeminiNextContent(before: string, opts: CliSyncCommonOptions): string {
  const openaiBaseUrl = normalizeOpenAiGatewayUrl(opts.gatewayBaseUrl);
  const authToken = (opts.authToken || '').trim();
  const updates: Record<string, unknown> = {
    env: {
      GOOGLE_GEMINI_BASE_URL: openaiBaseUrl,
      GEMINI_API_KEY: authToken,
    },
  };
  if (opts.model?.trim()) {
    const m = opts.model.trim();
    const routedModel = opts.poolId?.trim() ? `${opts.poolId.trim()}/${m}` : m;
    updates.model = { name: routedModel };
  }
  return spliceJsoncKeys(before, updates);
}

/**
 * Surgically splice WorkBuddy / CodeBuddy ~/.codebuddy/settings.json with custom OpenAI-compatible gateway URL/model.
 */
function buildWorkBuddyNextContent(before: string, opts: CliSyncCommonOptions): string {
  const openaiBaseUrl = normalizeOpenAiGatewayUrl(opts.gatewayBaseUrl);
  const authToken = (opts.authToken || '').trim();
  const envPatch: Record<string, unknown> = {
    OPENAI_BASE_URL: openaiBaseUrl,
    OPENAI_API_KEY: authToken,
  };
  const updates: Record<string, unknown> = { env: envPatch };

  if (opts.model?.trim()) {
    const m = opts.model.trim();
    const routedModel = opts.poolId?.trim() ? `${opts.poolId.trim()}/${m}` : m;
    envPatch.OPENAI_MODEL = routedModel;
    updates.model = routedModel;
  }

  return spliceJsoncKeys(before, updates);
}

/**
 * Surgically edit Codex ~/.codex/config.toml at the line/section level.
 * Uses native `wire_api = "responses"` and places `# veloswarm-managed` on its own line above
 * written keys while preserving ALL `# comments`, blank lines, indentation, and unrelated sections verbatim.
 */
function buildCodexNextContent(before: string, opts: CliSyncCommonOptions): string {
  const eol = before.includes('\r\n') ? '\r\n' : '\n';
  const openaiBaseUrl = normalizeOpenAiGatewayUrl(opts.gatewayBaseUrl);
  const authToken = (opts.authToken || '').trim();
  const poolId = opts.poolId?.trim() || '';

  const headerPairs: string[] = [];
  if (authToken) {
    headerPairs.push(`Authorization = "Bearer ${escapeTomlString(authToken)}"`);
  }
  if (poolId) {
    headerPairs.push(`"x-veloswarm-pool" = "${escapeTomlString(poolId)}"`);
  }

  const managedBlockLines: string[] = [
    TOML_MANAGED_BEGIN,
    TOML_MANAGED_COMMENT,
    '[model_providers.veloswarm]',
    'name = "VeloSwarm Local Gateway"',
    `base_url = "${escapeTomlString(openaiBaseUrl)}"`,
    'wire_api = "responses"',
  ];
  if (headerPairs.length > 0) {
    managedBlockLines.push(`http_headers = { ${headerPairs.join(', ')} }`);
  }
  managedBlockLines.push(TOML_MANAGED_END);

  if (!before.trim()) {
    const freshLines = [
      TOML_MANAGED_COMMENT,
      'model_provider = "veloswarm"',
      ...(opts.model?.trim()
        ? [TOML_MANAGED_COMMENT, `model = "${escapeTomlString(opts.model.trim())}"`]
        : []),
      '',
      ...managedBlockLines,
    ];
    return `${freshLines.join(eol)}${eol}`;
  }

  const hasTrailingNewline = before.endsWith('\n');
  const rawWithoutTrailingEol = hasTrailingNewline
    ? before.replace(/\r?\n$/, '')
    : before;
  const lines = rawWithoutTrailingEol.split(/\r?\n/);

  // 1. Locate first TOML [section] header (outside comments)
  const isSectionHeader = (line: string): boolean => /^\s*\[[^\]]+\]\s*(#.*)?$/.test(line);
  let firstSectionIdx = lines.findIndex(isSectionHeader);
  if (firstSectionIdx === -1) firstSectionIdx = lines.length;

  // 2. Surgically update or insert top-level `model_provider = "veloswarm"` with `# veloswarm-managed` above it
  let modelProviderIdx = -1;
  for (let i = 0; i < firstSectionIdx; i++) {
    if (/^\s*model_provider\s*=/.test(lines[i])) {
      modelProviderIdx = i;
      break;
    }
  }

  if (modelProviderIdx !== -1) {
    const indentMatch = lines[modelProviderIdx].match(/^(\s*)/);
    const indent = indentMatch ? indentMatch[1] : '';
    lines[modelProviderIdx] = `${indent}model_provider = "veloswarm"`;
    if (modelProviderIdx === 0 || lines[modelProviderIdx - 1].trim() !== TOML_MANAGED_COMMENT) {
      lines.splice(modelProviderIdx, 0, `${indent}${TOML_MANAGED_COMMENT}`);
      firstSectionIdx++;
    }
  } else {
    // Insert right after the last non-blank line before firstSectionIdx (keeps comments & blank separators intact)
    let insertAt = firstSectionIdx;
    while (insertAt > 0 && lines[insertAt - 1].trim() === '') {
      insertAt--;
    }
    if (insertAt > 0 && lines[insertAt - 1].trim() === TOML_MANAGED_COMMENT) {
      lines.splice(insertAt, 0, 'model_provider = "veloswarm"');
      firstSectionIdx++;
    } else {
      lines.splice(insertAt, 0, TOML_MANAGED_COMMENT, 'model_provider = "veloswarm"');
      firstSectionIdx += 2;
    }
  }

  // Optional explicit model override (only when caller explicitly specifies opts.model)
  if (opts.model?.trim()) {
    const targetModel = escapeTomlString(opts.model.trim());
    let modelIdx = -1;
    for (let i = 0; i < firstSectionIdx; i++) {
      if (/^\s*model\s*=/.test(lines[i])) {
        modelIdx = i;
        break;
      }
    }
    if (modelIdx !== -1) {
      const indentMatch = lines[modelIdx].match(/^(\s*)/);
      const indent = indentMatch ? indentMatch[1] : '';
      lines[modelIdx] = `${indent}model = "${targetModel}"`;
      if (modelIdx === 0 || lines[modelIdx - 1].trim() !== TOML_MANAGED_COMMENT) {
        lines.splice(modelIdx, 0, `${indent}${TOML_MANAGED_COMMENT}`);
      }
    } else {
      let insertAt = firstSectionIdx;
      while (insertAt > 0 && lines[insertAt - 1].trim() === '') {
        insertAt--;
      }
      if (insertAt > 0 && lines[insertAt - 1].trim() === TOML_MANAGED_COMMENT) {
        lines.splice(insertAt, 0, `model = "${targetModel}"`);
      } else {
        lines.splice(insertAt, 0, TOML_MANAGED_COMMENT, `model = "${targetModel}"`);
      }
    }
  }

  // 3. Surgically update or append the managed [model_providers.veloswarm] block
  const beginIdx = lines.findIndex((l) => l.trim() === TOML_MANAGED_BEGIN);
  const endIdx =
    beginIdx !== -1
      ? lines.findIndex((l, idx) => idx >= beginIdx && l.trim() === TOML_MANAGED_END)
      : -1;

  if (beginIdx !== -1 && endIdx !== -1) {
    lines.splice(beginIdx, endIdx - beginIdx + 1, ...managedBlockLines);
  } else {
    // Check for an unmanaged [model_providers.veloswarm] section
    const sectionIdx = lines.findIndex((l) => /^\s*\[model_providers\.veloswarm\]\s*(#.*)?$/.test(l));
    if (sectionIdx !== -1) {
      let nextSection = lines.length;
      for (let i = sectionIdx + 1; i < lines.length; i++) {
        if (isSectionHeader(lines[i])) {
          nextSection = i;
          break;
        }
      }
      // Preserve blank lines immediately preceding the next section
      let replaceEnd = nextSection;
      while (replaceEnd > sectionIdx + 1 && lines[replaceEnd - 1].trim() === '') {
        replaceEnd--;
      }
      lines.splice(sectionIdx, replaceEnd - sectionIdx, ...managedBlockLines);
    } else {
      if (lines.length > 0 && lines[lines.length - 1].trim() !== '') {
        lines.push('');
      }
      lines.push(...managedBlockLines);
    }
  }

  return `${lines.join(eol)}${eol}`;
}

function buildNextContentForTarget(
  target: CliSyncTargetId,
  before: string,
  opts: CliSyncCommonOptions
): string {
  switch (target) {
    case 'claude':
      return buildClaudeNextContent(before, opts);
    case 'codex':
      return buildCodexNextContent(before, opts);
    case 'opencode':
      return buildOpenCodeNextContent(before, opts);
    case 'gemini':
      return buildGeminiNextContent(before, opts);
    case 'workbuddy':
      return buildWorkBuddyNextContent(before, opts);
  }
}

function formatUnifiedDiff(configPath: string, diffLines: CliSyncDiffLine[]): string {
  const out: string[] = [`--- a/${path.basename(configPath)}`, `+++ b/${path.basename(configPath)}`];
  for (const line of diffLines) {
    const prefix = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
    out.push(`${prefix}${line.text}`);
  }
  return out.join('\n');
}

/* ==========================================================================
 * Status Inspection (with Drift Detection) & Public API
 * ========================================================================== */

function inspectTargetStatus(
  target: CliSyncTargetId,
  homeDir: string,
  backupDir: string
): CliSyncTargetStatus {
  const meta = resolveTargetMeta(target, homeDir);
  const exists = fs.existsSync(meta.configPath);
  let synced = false;
  let currentBaseUrl: string | undefined;

  if (exists) {
    try {
      const content = fs.readFileSync(meta.configPath, 'utf-8');
      if (target === 'codex') {
        const providerMatch = content.match(/^\s*model_provider\s*=\s*"([^"]+)"/m);
        const urlMatch = content.match(/\[model_providers\.veloswarm\][\s\S]*?^\s*base_url\s*=\s*"([^"]+)"/m);
        currentBaseUrl = urlMatch?.[1];
        synced = Boolean(
          providerMatch?.[1] === 'veloswarm' &&
            currentBaseUrl &&
            currentBaseUrl.includes('/v1/gateway')
        );
      } else {
        const parsed = parseJsoncObject(content);
        if (parsed) {
          const env = isPlainObject(parsed.env) ? parsed.env : undefined;
          if (target === 'claude') {
            const base = typeof env?.ANTHROPIC_BASE_URL === 'string' ? env.ANTHROPIC_BASE_URL : undefined;
            currentBaseUrl = base;
            synced = Boolean(base && base.includes('/v1/gateway'));
          } else if (target === 'opencode') {
            const providers = isPlainObject(parsed.provider) ? parsed.provider : undefined;
            const vs = providers && isPlainObject(providers.veloswarm) ? providers.veloswarm : undefined;
            const optsObj = vs && isPlainObject(vs.options) ? vs.options : undefined;
            const base = typeof optsObj?.baseURL === 'string' ? optsObj.baseURL : undefined;
            currentBaseUrl = base;
            synced = Boolean(base && base.includes('/v1/gateway'));
          } else if (target === 'gemini') {
            const base =
              typeof env?.GOOGLE_GEMINI_BASE_URL === 'string'
                ? env.GOOGLE_GEMINI_BASE_URL
                : typeof env?.OPENAI_BASE_URL === 'string'
                  ? env.OPENAI_BASE_URL
                  : undefined;
            currentBaseUrl = base;
            synced = Boolean(base && base.includes('/v1/gateway'));
          } else if (target === 'workbuddy') {
            const base =
              typeof env?.OPENAI_BASE_URL === 'string'
                ? env.OPENAI_BASE_URL
                : typeof parsed.apiBaseUrl === 'string'
                  ? parsed.apiBaseUrl
                  : undefined;
            currentBaseUrl = base;
            synced = Boolean(base && base.includes('/v1/gateway'));
          }
        }
      }
    } catch {
      synced = false;
    }
  }

  const manifestEntries = readBackupManifest(backupDir, target);
  const latestBackup = findLatestBackup(backupDir, target);
  const latestManifestEntry =
    manifestEntries.length > 0 ? manifestEntries[manifestEntries.length - 1] : null;
  const wasSyncedInManifest = Boolean(latestManifestEntry && !latestManifestEntry.restored);

  const drifted = wasSyncedInManifest && !synced;
  const driftNote = drifted
    ? exists
      ? '配置文件已被外部修改，当前未指向 VeloSwarm 网关'
      : '配置文件已被外部删除，当前未接入 VeloSwarm 网关'
    : undefined;

  return {
    target,
    label: meta.label,
    configPath: meta.configPath,
    exists,
    synced,
    hasBackup: Boolean(latestBackup),
    latestBackupPath: latestBackup?.backupPath,
    latestBackupAt: latestBackup?.createdAt,
    currentBaseUrl,
    managedKeys: meta.managedKeys,
    ...(drifted ? { drifted: true, driftNote } : { drifted: false }),
  };
}

/**
 * List sync statuses for all 5 supported CLI targets (Claude Code, Codex, OpenCode, Gemini CLI, WorkBuddy).
 */
export function listCliSyncTargets(opts: CliSyncCommonOptions = {}): CliSyncTargetStatus[] {
  const homeDir = resolveHomeDir(opts.homeDir);
  const backupDir = resolveBackupDir(opts);
  return CLI_SYNC_TARGET_IDS.map((t) => inspectTargetStatus(t, homeDir, backupDir));
}

/**
 * Compute an exact before/after & unified diff preview for a CLI target WITHOUT touching disk.
 */
export function previewCliSync(
  target: CliSyncTargetId,
  opts: CliSyncCommonOptions
): CliSyncPreviewResponse {
  const homeDir = resolveHomeDir(opts.homeDir);
  const meta = resolveTargetMeta(target, homeDir);
  const exists = fs.existsSync(meta.configPath);
  const before = exists ? fs.readFileSync(meta.configPath, 'utf-8') : '';
  const after = buildNextContentForTarget(target, before, opts);

  const changed = before !== after;
  const diffLines: CliSyncDiffLine[] = computeLineDiff(before, after).map((d) => ({
    type: d.type,
    text: d.text,
    oldLine: d.oldLine,
    newLine: d.newLine,
  }));
  const unifiedDiff = formatUnifiedDiff(meta.configPath, diffLines);

  return {
    target,
    configPath: meta.configPath,
    exists,
    changed,
    before,
    after,
    unifiedDiff,
    diffLines,
  };
}

/**
 * Create a timestamped 0600 backup and apply the surgical CLI config edit.
 */
export function applyCliSync(
  target: CliSyncTargetId,
  opts: CliSyncCommonOptions
): CliSyncApplyResponse {
  const homeDir = resolveHomeDir(opts.homeDir);
  const backupDir = resolveBackupDir(opts);
  const preview = previewCliSync(target, opts);
  const existed = fs.existsSync(preview.configPath);
  const originalBytes = existed ? fs.readFileSync(preview.configPath) : Buffer.alloc(0);

  // Always write a timestamped backup with mode 0600 before applying
  ensureSecureDir(backupDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = crypto.randomBytes(3).toString('hex');
  const backupPath = path.join(backupDir, `${target}-${stamp}-${suffix}.bak`);
  writeSecureFile(backupPath, originalBytes);

  const manifest = readBackupManifest(backupDir, target);
  manifest.push({
    target,
    configPath: preview.configPath,
    backupPath,
    existed,
    createdAt: new Date().toISOString(),
    restored: false,
  });
  writeBackupManifest(backupDir, target, manifest);

  // Write surgically edited config file atomically
  fs.mkdirSync(path.dirname(preview.configPath), { recursive: true });
  const tmpPath = `${preview.configPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, preview.after, { encoding: 'utf-8', mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Ignore on non-POSIX filesystems
  }
  fs.renameSync(tmpPath, preview.configPath);

  return {
    ok: true,
    target,
    configPath: preview.configPath,
    backupPath,
    changed: preview.changed,
    status: inspectTargetStatus(target, homeDir, backupDir),
  };
}

/**
 * Restore a CLI config file byte-for-byte from its backup.
 */
export function restoreCliSync(
  target: CliSyncTargetId,
  opts: CliSyncRestoreOptions = {}
): CliSyncRestoreResponse {
  const homeDir = resolveHomeDir(opts.homeDir);
  const backupDir = resolveBackupDir(opts);
  const meta = resolveTargetMeta(target, homeDir);
  const manifest = readBackupManifest(backupDir, target);

  let selected: BackupManifestEntry | null = null;
  if (opts.backupPath?.trim()) {
    const resolvedReq = path.resolve(opts.backupPath.trim());
    selected =
      manifest.find((e) => path.resolve(e.backupPath) === resolvedReq) ||
      (fs.existsSync(resolvedReq)
        ? {
            target,
            configPath: meta.configPath,
            backupPath: resolvedReq,
            existed: true,
            createdAt: fs.statSync(resolvedReq).mtime.toISOString(),
          }
        : null);
  } else {
    selected = findLatestBackup(backupDir, target);
  }

  if (!selected || !fs.existsSync(selected.backupPath)) {
    throw new Error(`No backup found to restore for CLI target "${target}".`);
  }

  if (selected.existed) {
    const rawBytes = fs.readFileSync(selected.backupPath);
    fs.mkdirSync(path.dirname(meta.configPath), { recursive: true });
    fs.writeFileSync(meta.configPath, rawBytes);
  } else if (fs.existsSync(meta.configPath)) {
    fs.unlinkSync(meta.configPath);
  }

  // Mark manifest entries restored so intentional restore is not flagged as drift
  if (manifest.length > 0) {
    const updatedManifest = manifest.map((entry) => ({ ...entry, restored: true }));
    writeBackupManifest(backupDir, target, updatedManifest);
  }

  return {
    ok: true,
    target,
    configPath: meta.configPath,
    restoredFrom: selected.backupPath,
    status: inspectTargetStatus(target, homeDir, backupDir),
  };
}
