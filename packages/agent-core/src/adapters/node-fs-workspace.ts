import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type {
  FrontmatterMutator,
  WorkspaceAdapter,
  WorkspaceFile,
} from '@synapse/shared-protocol';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.obsidian', '.trash']);

export class WorkspacePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspacePathError';
  }
}

export function computeWorkspaceId(basePath: string): string {
  const normalized = path
    .resolve(basePath)
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 12);
}

function parseYamlScalar(rawValue: string): unknown {
  const trimmed = rawValue.trim();
  if (trimmed === '') return '';
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null' || trimmed === '~') return null;

  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    const inner = trimmed.slice(1, -1);
    if (trimmed.startsWith('"')) {
      return inner
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    }
    return inner.replace(/''/g, "'");
  }

  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    const items: unknown[] = [];
    let current = '';
    let inQuote: '"' | "'" | null = null;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (inQuote) {
        if (ch === inQuote && inner[i - 1] !== '\\') {
          inQuote = null;
        }
        current += ch;
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
        current += ch;
      } else if (ch === ',') {
        items.push(parseYamlScalar(current));
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim().length > 0) {
      items.push(parseYamlScalar(current));
    }
    return items;
  }

  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }

  return trimmed;
}

export function parseYamlFrontmatterBlock(yamlBlock: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const lines = yamlBlock.split(/\r?\n/);
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith('#')) {
      i += 1;
      continue;
    }

    const keyMatch = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!keyMatch) {
      i += 1;
      continue;
    }

    const key = keyMatch[1];
    const rest = keyMatch[2].trim();

    if (rest.length > 0) {
      result[key] = parseYamlScalar(rest);
      i += 1;
      continue;
    }

    // Check following indented list items (`- value`)
    const listItems: unknown[] = [];
    let j = i + 1;
    while (j < lines.length) {
      const nextLine = lines[j];
      if (!nextLine.trim()) {
        j += 1;
        continue;
      }
      const itemMatch = nextLine.match(/^\s*-\s+(.*)$/);
      if (itemMatch) {
        listItems.push(parseYamlScalar(itemMatch[1]));
        j += 1;
        continue;
      }
      break;
    }

    if (listItems.length > 0) {
      result[key] = listItems;
      i = j;
    } else {
      result[key] = '';
      i += 1;
    }
  }

  return result;
}

function formatYamlScalar(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '0';

  const str = String(value);
  if (str === '') return '""';
  const needsQuote =
    /^\s|\s$/.test(str) ||
    /^(?:true|false|null|~|-?(?:0|[1-9]\d*)(?:\.\d+)?)$/i.test(str) ||
    /[:#\[\]{}&*!|>'"%@`\r\n]/.test(str) ||
    str.startsWith('- ') ||
    str.startsWith('? ');

  if (needsQuote) {
    const escaped = str
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n');
    return `"${escaped}"`;
  }
  return str;
}

export function serializeYamlFrontmatter(data: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${key}: []`);
      } else {
        lines.push(`${key}:`);
        for (const item of value) {
          if (item === undefined) continue;
          lines.push(`  - ${formatYamlScalar(item)}`);
        }
      }
    } else if (value !== null && typeof value === 'object') {
      lines.push(`${key}: ${formatYamlScalar(JSON.stringify(value))}`);
    } else {
      lines.push(`${key}: ${formatYamlScalar(value)}`);
    }
  }
  return lines.join('\n');
}

export function splitFrontmatterAndBody(raw: string): {
  hasFrontmatter: boolean;
  frontmatter: Record<string, unknown>;
  body: string;
  eol: string;
} {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const match = raw.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/);
  if (!match) {
    const emptyFm = raw.match(/^---[ \t]*\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/);
    if (emptyFm) {
      return { hasFrontmatter: true, frontmatter: {}, body: emptyFm[1], eol };
    }
    return { hasFrontmatter: false, frontmatter: {}, body: raw, eol };
  }
  return {
    hasFrontmatter: true,
    frontmatter: parseYamlFrontmatterBlock(match[1]),
    body: match[2],
    eol,
  };
}

export class NodeFsWorkspaceAdapter implements WorkspaceAdapter {
  private readonly basePath: string;
  private readonly workspaceId: string;

  constructor(basePath: string, options?: { workspaceId?: string }) {
    if (!basePath || !String(basePath).trim()) {
      throw new WorkspacePathError('Workspace basePath must be a non-empty directory path.');
    }
    this.basePath = path.resolve(basePath);
    this.workspaceId = options?.workspaceId?.trim() || computeWorkspaceId(this.basePath);
  }

  getBasePath(): string {
    return this.basePath;
  }

  getWorkspaceId(): string {
    return this.workspaceId;
  }

  resolveSafePath(relPath: string, allowEmpty = false): { absPath: string; relPosix: string } {
    const raw = String(relPath ?? '');
    if (raw.includes('\0')) {
      throw new WorkspacePathError(`Invalid null byte in workspace path: ${raw}`);
    }

    const normalizedInput = raw.replace(/\\/g, '/').trim();
    if (!normalizedInput || normalizedInput === '.' || normalizedInput === './') {
      if (allowEmpty) {
        return { absPath: this.basePath, relPosix: '' };
      }
      throw new WorkspacePathError('Workspace relative path must not be empty.');
    }

    if (
      normalizedInput.startsWith('/') ||
      /^[a-zA-Z]:(?:\/|$)/.test(normalizedInput) ||
      path.isAbsolute(raw)
    ) {
      throw new WorkspacePathError(`Absolute path rejected by workspace guard: ${relPath}`);
    }

    const resolved = path.resolve(this.basePath, normalizedInput);
    const relative = path.relative(this.basePath, resolved);

    if (
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      relative.startsWith('../') ||
      path.isAbsolute(relative)
    ) {
      throw new WorkspacePathError(`Path traversal denied outside workspace root: ${relPath}`);
    }

    const relPosix = relative.split(path.sep).join('/');
    if (!allowEmpty && !relPosix) {
      throw new WorkspacePathError(`Workspace relative path must reference a child entry: ${relPath}`);
    }
    return { absPath: resolved, relPosix };
  }

  private toWorkspaceFile(relPosix: string, stat: fs.Stats): WorkspaceFile {
    const extWithDot = path.posix.extname(relPosix);
    const extension = extWithDot.startsWith('.') ? extWithDot.slice(1).toLowerCase() : '';
    const basename = path.posix.basename(relPosix, extWithDot);
    return {
      path: relPosix,
      basename,
      extension,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
    };
  }

  async listMarkdownFiles(): Promise<WorkspaceFile[]> {
    const results: WorkspaceFile[] = [];
    if (!fs.existsSync(this.basePath)) return results;

    const walk = async (dirAbs: string, relDirPosix: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (SKIP_DIRS.has(entry.name)) continue;
        const entryAbs = path.join(dirAbs, entry.name);
        const entryRel = relDirPosix ? `${relDirPosix}/${entry.name}` : entry.name;

        if (entry.isSymbolicLink()) {
          try {
            const real = await fs.promises.realpath(entryAbs);
            const realRoot = await fs.promises.realpath(this.basePath);
            const relCheck = path.relative(realRoot, real);
            if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
              continue;
            }
            const st = await fs.promises.stat(real);
            if (st.isDirectory()) {
              await walk(entryAbs, entryRel);
            } else if (st.isFile() && entry.name.toLowerCase().endsWith('.md')) {
              results.push(this.toWorkspaceFile(entryRel, st));
            }
          } catch {
            // ignore broken symlinks
          }
          continue;
        }

        if (entry.isDirectory()) {
          await walk(entryAbs, entryRel);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          try {
            const st = await fs.promises.stat(entryAbs);
            results.push(this.toWorkspaceFile(entryRel, st));
          } catch {
            // ignore vanishing file
          }
        }
      }
    };

    await walk(this.basePath, '');
    return results.sort((a, b) => a.path.localeCompare(b.path));
  }

  async getFileByPath(relPath: string): Promise<WorkspaceFile | null> {
    const { absPath, relPosix } = this.resolveSafePath(relPath);
    try {
      const st = await fs.promises.stat(absPath);
      if (!st.isFile()) return null;
      return this.toWorkspaceFile(relPosix, st);
    } catch {
      return null;
    }
  }

  async readText(relPath: string): Promise<string> {
    const { absPath } = this.resolveSafePath(relPath);
    return fs.promises.readFile(absPath, 'utf-8');
  }

  async writeText(relPath: string, content: string): Promise<void> {
    const { absPath } = this.resolveSafePath(relPath);
    await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
    await fs.promises.writeFile(absPath, content, 'utf-8');
  }

  async readBinary(relPath: string): Promise<Uint8Array> {
    const { absPath } = this.resolveSafePath(relPath);
    const buf = await fs.promises.readFile(absPath);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  async writeBinary(relPath: string, data: Uint8Array): Promise<void> {
    const { absPath } = this.resolveSafePath(relPath);
    await fs.promises.mkdir(path.dirname(absPath), { recursive: true });
    await fs.promises.writeFile(absPath, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  }

  async ensureDir(relDir: string): Promise<void> {
    const { absPath } = this.resolveSafePath(relDir, true);
    await fs.promises.mkdir(absPath, { recursive: true });
  }

  async exists(relPath: string): Promise<boolean> {
    const { absPath } = this.resolveSafePath(relPath);
    return fs.existsSync(absPath);
  }

  async deleteFile(relPath: string): Promise<void> {
    const { absPath } = this.resolveSafePath(relPath);
    if (fs.existsSync(absPath)) {
      await fs.promises.unlink(absPath);
    }
  }

  async resolveOneHopLinks(relPath: string, maxLinks = 6): Promise<WorkspaceFile[]> {
    const { relPosix } = this.resolveSafePath(relPath);
    let raw = '';
    try {
      raw = await this.readText(relPosix);
    } catch {
      return [];
    }

    const cap = Math.max(0, Math.floor(maxLinks));
    if (cap === 0) return [];

    const rawTargets: string[] = [];

    // Extract [[wikilink]], [[target|alias]], [[target#heading]], [[target#heading|alias]]
    // across both YAML frontmatter and markdown body
    const wikiRe = /\[\[([^\]\r\n]+)\]\]/g;
    let match: RegExpExecArray | null;
    while ((match = wikiRe.exec(raw)) !== null) {
      const inner = match[1].trim();
      const beforeAlias = inner.split('|')[0].trim();
      const target = beforeAlias.split('#')[0].trim();
      if (target) rawTargets.push(target);
    }

    // Also inspect YAML frontmatter link fields for bare note references (e.g. related: [Notes/Target.md])
    const { hasFrontmatter, frontmatter } = splitFrontmatterAndBody(raw);
    if (hasFrontmatter) {
      const linkKeys = new Set(['link', 'links', 'related', 'parent', 'children', 'references', 'see_also']);
      const collectFmTarget = (val: unknown) => {
        if (typeof val === 'string') {
          const clean = val.trim();
          if (!clean) return;
          const bracket = clean.match(/^\[\[([^\]\r\n]+)\]\]$/);
          if (bracket) {
            const target = bracket[1].split('|')[0].split('#')[0].trim();
            if (target) rawTargets.push(target);
          } else if (clean.endsWith('.md') || !clean.includes('://')) {
            rawTargets.push(clean.split('#')[0].trim());
          }
        } else if (Array.isArray(val)) {
          for (const item of val) collectFmTarget(item);
        }
      };
      for (const [k, v] of Object.entries(frontmatter)) {
        if (linkKeys.has(k.toLowerCase())) {
          collectFmTarget(v);
        }
      }
    }

    if (rawTargets.length === 0) return [];

    const allFiles = await this.listMarkdownFiles();
    const byExactPath = new Map<string, WorkspaceFile>();
    const byLowerPath = new Map<string, WorkspaceFile>();
    const byLowerPathNoExt = new Map<string, WorkspaceFile>();
    const byLowerBasename = new Map<string, WorkspaceFile>();

    for (const file of allFiles) {
      byExactPath.set(file.path, file);
      const lowerPath = file.path.toLowerCase();
      if (!byLowerPath.has(lowerPath)) byLowerPath.set(lowerPath, file);
      const noExt = lowerPath.endsWith('.md') ? lowerPath.slice(0, -3) : lowerPath;
      if (!byLowerPathNoExt.has(noExt)) byLowerPathNoExt.set(noExt, file);
      const lowerBase = file.basename.toLowerCase();
      if (!byLowerBasename.has(lowerBase)) byLowerBasename.set(lowerBase, file);
    }

    const sourceDir = path.posix.dirname(relPosix);
    const resolved: WorkspaceFile[] = [];
    const seenPaths = new Set<string>([relPosix]);

    for (const rawTarget of rawTargets) {
      if (resolved.length >= cap) break;
      const cleaned = rawTarget.replace(/\\/g, '/').replace(/^\/+/, '').trim();
      if (!cleaned) continue;

      const withMd = cleaned.toLowerCase().endsWith('.md') ? cleaned : `${cleaned}.md`;
      const lowerWithMd = withMd.toLowerCase();
      const lowerNoExt = cleaned.toLowerCase().replace(/\.md$/i, '');

      let hit: WorkspaceFile | undefined =
        byExactPath.get(withMd) ||
        byExactPath.get(cleaned) ||
        byLowerPath.get(lowerWithMd) ||
        byLowerPathNoExt.get(lowerNoExt);

      if (!hit && sourceDir && sourceDir !== '.') {
        const siblingPath = path.posix.normalize(`${sourceDir}/${withMd}`).toLowerCase();
        hit = byLowerPath.get(siblingPath);
      }

      if (!hit) {
        const baseCandidate = path.posix.basename(lowerNoExt);
        hit = byLowerBasename.get(baseCandidate);
      }

      if (hit && !seenPaths.has(hit.path)) {
        seenPaths.add(hit.path);
        resolved.push(hit);
      }
    }

    return resolved;
  }

  async updateFrontmatter(relPath: string, mutator: FrontmatterMutator): Promise<void> {
    const { relPosix } = this.resolveSafePath(relPath);
    let raw = '';
    if (await this.exists(relPosix)) {
      raw = await this.readText(relPosix);
    }

    const { frontmatter, body, eol } = splitFrontmatterAndBody(raw);
    const draft: Record<string, unknown> = { ...frontmatter };
    mutator(draft);

    const remainingEntries = Object.entries(draft).filter(([, v]) => v !== undefined);
    if (remainingEntries.length === 0) {
      await this.writeText(relPosix, body);
      return;
    }

    const yamlText = serializeYamlFrontmatter(Object.fromEntries(remainingEntries));
    const trimmedLeadingBody = body.replace(/^\r?\n/, '');
    const nextContent = trimmedLeadingBody
      ? `---${eol}${yamlText}${eol}---${eol}${trimmedLeadingBody}`
      : `---${eol}${yamlText}${eol}---${eol}`;

    await this.writeText(relPosix, nextContent);
  }
}
