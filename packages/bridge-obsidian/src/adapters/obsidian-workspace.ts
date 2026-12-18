import * as fs from 'fs';
import * as path from 'path';
import { TFile, type App } from 'obsidian';
import type {
  FrontmatterMutator,
  WorkspaceAdapter,
  WorkspaceFile,
} from '@synapse/shared-protocol';
import {
  computeWorkspaceId,
  isInsideRoot,
  isMarkdownContentPinned,
  normalizeRelPath,
  serializeYamlFrontmatter,
  splitFrontmatterAndBody,
  type PrivacyGuard,
} from '@synapse/agent-core';

const PIN_TAGS = new Set([
  'synapse-memory',
  'synapse-pin',
  'antigravity-memory',
  'antigravity-pin',
]);

function isPinTagName(raw: string): boolean {
  const norm = String(raw || '').replace(/^#/, '').trim().toLowerCase();
  return PIN_TAGS.has(norm);
}

/**
 * Convert an Obsidian TFile into a host-agnostic WorkspaceFile descriptor.
 */
export function toWorkspaceFile(file: TFile): WorkspaceFile {
  const stat = (file as unknown as { stat?: { mtime?: number; size?: number } }).stat;
  return {
    path: file.path,
    basename: file.basename,
    extension: (file.extension || '').toLowerCase(),
    mtimeMs: typeof stat?.mtime === 'number' ? stat.mtime : 0,
    size: typeof stat?.size === 'number' ? stat.size : 0,
  };
}

/**
 * Resolve a workspace-relative POSIX path back to an Obsidian TFile if present in vault.
 */
export function findTFile(app: App, relPath: string): TFile | null {
  const norm = normalizeRelPath(relPath);
  if (!norm) return null;
  const af = app.vault.getAbstractFileByPath(norm);
  if (af instanceof TFile) return af;
  if (af && typeof (af as { extension?: unknown }).extension === 'string') {
    return af as TFile;
  }
  return null;
}

/**
 * Synchronous pinned-note check backed by Obsidian metadataCache (with disk fallback when uncached).
 */
export function isNotePinnedSync(app: App, file: TFile): boolean {
  if (!file || file.extension !== 'md') return false;
  const cache = app.metadataCache?.getFileCache?.(file);
  if (cache) {
    const fm = cache.frontmatter as Record<string, unknown> | undefined;
    if (fm) {
      if (
        fm.synapse === 'pin' ||
        fm.synapse === true ||
        fm.antigravity === 'pin' ||
        fm.antigravity === true ||
        fm.antigravity_pin === true
      ) {
        return true;
      }
      if (Array.isArray(fm.tags) && fm.tags.some((t) => isPinTagName(String(t)))) {
        return true;
      }
      if (
        typeof fm.tags === 'string' &&
        fm.tags.split(/[\s,]+/).filter(Boolean).some(isPinTagName)
      ) {
        return true;
      }
    }
    if (Array.isArray(cache.tags) && cache.tags.some((t) => isPinTagName(t.tag))) {
      return true;
    }
    return false;
  }

  const adapter = app.vault.adapter as unknown as { basePath?: string };
  if (adapter?.basePath) {
    try {
      const abs = path.resolve(adapter.basePath, file.path);
      if (isInsideRoot(adapter.basePath, abs) && fs.existsSync(abs)) {
        return isMarkdownContentPinned(fs.readFileSync(abs, 'utf-8'));
      }
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Synchronous count of non-private pinned Markdown notes for badge updates.
 */
export function countPinnedNotesSync(app: App, privacy: PrivacyGuard): number {
  let count = 0;
  for (const file of app.vault.getMarkdownFiles()) {
    if (!isNotePinnedSync(app, file)) continue;
    if (!privacy.isFileBlocked(file)) count += 1;
  }
  return count;
}

export class ObsidianWorkspaceAdapter implements WorkspaceAdapter {
  private readonly customWorkspaceId?: string;

  constructor(
    private readonly app: App,
    options?: { workspaceId?: string }
  ) {
    this.customWorkspaceId = options?.workspaceId?.trim() || undefined;
  }

  getBasePath(): string {
    const adapter = this.app.vault.adapter as unknown as { basePath?: string };
    return adapter?.basePath || '';
  }

  getWorkspaceId(): string {
    if (this.customWorkspaceId) return this.customWorkspaceId;
    const base = this.getBasePath();
    return computeWorkspaceId(base || 'obsidian-vault');
  }

  private resolveSafeAbs(relPath: string): { absPath: string; normRel: string } | null {
    const base = this.getBasePath();
    const normRel = normalizeRelPath(relPath);
    if (!base || !normRel) return null;
    if (normRel.includes('\0')) return null;
    const absPath = path.resolve(base, normRel);
    if (!isInsideRoot(base, absPath)) {
      throw new Error(`Path traversal denied outside vault root: ${relPath}`);
    }
    return { absPath, normRel };
  }

  listMarkdownFilesSync(): WorkspaceFile[] {
    return this.app.vault
      .getMarkdownFiles()
      .map(toWorkspaceFile)
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  async listMarkdownFiles(): Promise<WorkspaceFile[]> {
    return this.listMarkdownFilesSync();
  }

  async getFileByPath(relPath: string): Promise<WorkspaceFile | null> {
    const norm = normalizeRelPath(relPath);
    if (!norm) return null;

    const tf = findTFile(this.app, norm);
    if (tf) return toWorkspaceFile(tf);

    const safe = this.resolveSafeAbs(norm);
    if (!safe) return null;
    try {
      const st = await fs.promises.stat(safe.absPath);
      if (!st.isFile()) return null;
      const extWithDot = path.posix.extname(safe.normRel);
      const extension = extWithDot.startsWith('.') ? extWithDot.slice(1).toLowerCase() : '';
      const basename = path.posix.basename(safe.normRel, extWithDot);
      return {
        path: safe.normRel,
        basename,
        extension,
        mtimeMs: st.mtimeMs,
        size: st.size,
      };
    } catch {
      return null;
    }
  }

  async readText(relPath: string): Promise<string> {
    const norm = normalizeRelPath(relPath);
    const tf = findTFile(this.app, norm);
    if (tf) {
      return this.app.vault.read(tf);
    }
    const safe = this.resolveSafeAbs(norm);
    if (!safe) throw new Error(`File not found: ${relPath}`);
    return fs.promises.readFile(safe.absPath, 'utf-8');
  }

  async writeText(relPath: string, content: string): Promise<void> {
    const norm = normalizeRelPath(relPath);
    const parentDir = path.posix.dirname(norm);
    if (parentDir && parentDir !== '.') {
      await this.ensureDir(parentDir);
    }

    const existing = findTFile(this.app, norm);
    if (existing) {
      await this.app.vault.modify(existing, content);
      return;
    }

    try {
      await this.app.vault.create(norm, content);
      return;
    } catch {
      const safe = this.resolveSafeAbs(norm);
      if (!safe) throw new Error(`Failed to write file: ${relPath}`);
      await fs.promises.mkdir(path.dirname(safe.absPath), { recursive: true });
      await fs.promises.writeFile(safe.absPath, content, 'utf-8');
    }
  }

  async readBinary(relPath: string): Promise<Uint8Array> {
    const norm = normalizeRelPath(relPath);
    const tf = findTFile(this.app, norm);
    if (tf && typeof this.app.vault.readBinary === 'function') {
      const ab = await this.app.vault.readBinary(tf);
      return new Uint8Array(ab);
    }
    const safe = this.resolveSafeAbs(norm);
    if (!safe) throw new Error(`Binary file not found: ${relPath}`);
    const buf = await fs.promises.readFile(safe.absPath);
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  async writeBinary(relPath: string, data: Uint8Array): Promise<void> {
    const norm = normalizeRelPath(relPath);
    const parentDir = path.posix.dirname(norm);
    if (parentDir && parentDir !== '.') {
      await this.ensureDir(parentDir);
    }

    const safe = this.resolveSafeAbs(norm);
    if (safe) {
      await fs.promises.mkdir(path.dirname(safe.absPath), { recursive: true });
      await fs.promises.writeFile(
        safe.absPath,
        Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      );
      return;
    }

    const adapterAny = this.app.vault.adapter as unknown as {
      writeBinary?: (p: string, buf: ArrayBuffer) => Promise<void>;
    };
    if (typeof adapterAny?.writeBinary === 'function') {
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      await adapterAny.writeBinary(norm, copy.buffer);
      return;
    }
    throw new Error(`Cannot write binary file without vault basePath: ${relPath}`);
  }

  async ensureDir(relDir: string): Promise<void> {
    const clean = normalizeRelPath(relDir);
    if (!clean) return;
    const parts = clean.split('/').filter(Boolean);
    let acc = '';
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(acc)) {
        try {
          await this.app.vault.createFolder(acc);
        } catch {
          // ignore if concurrently created
        }
      }
    }
    const safe = this.resolveSafeAbs(clean);
    if (safe) {
      await fs.promises.mkdir(safe.absPath, { recursive: true });
    }
  }

  async exists(relPath: string): Promise<boolean> {
    const norm = normalizeRelPath(relPath);
    if (!norm) return false;
    if (this.app.vault.getAbstractFileByPath(norm)) return true;
    const safe = this.resolveSafeAbs(norm);
    return Boolean(safe && fs.existsSync(safe.absPath));
  }

  async deleteFile(relPath: string): Promise<void> {
    const norm = normalizeRelPath(relPath);
    const tf = findTFile(this.app, norm);
    if (tf && typeof this.app.vault.delete === 'function') {
      await this.app.vault.delete(tf);
      return;
    }
    const safe = this.resolveSafeAbs(norm);
    if (safe && fs.existsSync(safe.absPath)) {
      await fs.promises.unlink(safe.absPath);
    }
  }

  /**
   * Synchronous 1-hop wikilink resolution using Obsidian metadataCache (resolvedLinks + links)
   * with a pure regex fallback for unindexed files.
   */
  resolveOneHopLinksSync(relPath: string, maxLinks = 6): WorkspaceFile[] {
    const norm = normalizeRelPath(relPath);
    const cap = Math.max(0, Math.floor(maxLinks));
    if (!norm || cap === 0) return [];

    const results: WorkspaceFile[] = [];
    const seen = new Set<string>([norm]);

    const pushIfValid = (dest: TFile | null) => {
      if (!dest || dest.extension !== 'md' || seen.has(dest.path)) return;
      seen.add(dest.path);
      results.push(toWorkspaceFile(dest));
    };

    // 1. Obsidian metadataCache.resolvedLinks
    const resolvedMap = this.app.metadataCache?.resolvedLinks?.[norm];
    if (resolvedMap && typeof resolvedMap === 'object') {
      for (const destPath of Object.keys(resolvedMap)) {
        if (results.length >= cap) return results;
        pushIfValid(findTFile(this.app, destPath));
      }
    }

    // 2. Obsidian metadataCache.getFileCache().links -> getFirstLinkpathDest
    const sourceFile = findTFile(this.app, norm);
    if (sourceFile && results.length < cap) {
      const cache = this.app.metadataCache?.getFileCache?.(sourceFile);
      const links = cache?.links || [];
      for (const item of links) {
        if (results.length >= cap) return results;
        const target = String(item.link || '').split('#')[0].split('|')[0].trim();
        if (!target) continue;
        const dest = this.app.metadataCache.getFirstLinkpathDest(target, sourceFile.path);
        pushIfValid(dest);
      }
    }

    // 3. Regex fallback from disk content (handles freshly written or uncached files)
    if (results.length < cap) {
      const safe = this.resolveSafeAbs(norm);
      if (safe && fs.existsSync(safe.absPath)) {
        try {
          const raw = fs.readFileSync(safe.absPath, 'utf-8');
          const wikiRe = /\[\[([^\]\r\n]+)\]\]/g;
          let m: RegExpExecArray | null;
          while ((m = wikiRe.exec(raw)) !== null && results.length < cap) {
            const target = m[1].split('|')[0].split('#')[0].trim();
            if (!target) continue;
            const dest = this.app.metadataCache?.getFirstLinkpathDest?.(target, norm) || null;
            pushIfValid(dest);
          }
        } catch {
          // ignore read error
        }
      }
    }

    return results;
  }

  async resolveOneHopLinks(relPath: string, maxLinks = 6): Promise<WorkspaceFile[]> {
    return this.resolveOneHopLinksSync(relPath, maxLinks);
  }

  async updateFrontmatter(relPath: string, mutator: FrontmatterMutator): Promise<void> {
    const norm = normalizeRelPath(relPath);
    const tf = findTFile(this.app, norm);
    if (tf && typeof this.app.fileManager?.processFrontMatter === 'function') {
      await this.app.fileManager.processFrontMatter(tf, (fm: Record<string, unknown>) => {
        mutator(fm);
      });
      return;
    }

    let raw = '';
    if (await this.exists(norm)) {
      raw = await this.readText(norm);
    }
    const { frontmatter, body, eol } = splitFrontmatterAndBody(raw);
    const draft: Record<string, unknown> = { ...frontmatter };
    mutator(draft);

    const remainingEntries = Object.entries(draft).filter(([, v]) => v !== undefined);
    if (remainingEntries.length === 0) {
      await this.writeText(norm, body);
      return;
    }

    const yamlText = serializeYamlFrontmatter(Object.fromEntries(remainingEntries));
    const trimmedLeadingBody = body.replace(/^\r?\n/, '');
    const nextContent = trimmedLeadingBody
      ? `---${eol}${yamlText}${eol}---${eol}${trimmedLeadingBody}`
      : `---${eol}${yamlText}${eol}---${eol}`;
    await this.writeText(norm, nextContent);
  }
}
