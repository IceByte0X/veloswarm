import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type {
  SearchHit,
  SearchIndexDocument,
  SynapseSettings,
  WorkspaceAdapter,
  WorkspaceFile,
} from '@synapse/shared-protocol';
import { performHttp } from '../adapters/node-http';
import { resolveEmbeddingsUrl } from '../engines/api-providers';
import type { PrivacyGuard } from './privacy';
import {
  computeWeightedTermFreq,
  extractBestSnippet,
  extractNoteMetaFromMarkdown,
  rankBm25AndVector,
} from './tokenize';

interface PersistedIndexFile {
  version: number;
  updatedAt: string;
  embeddingModel?: string;
  docs: Record<string, SearchIndexDocument>;
}

const IGNORED_SYSTEM_SEGMENTS = [
  'node_modules/',
  '/.git/',
  '_synapse_bridge/',
  '_antigravity_bridge/',
];

function isSystemNoisePath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  if (!norm) return true;
  if (norm.startsWith('.')) return true;
  if (norm.startsWith('_synapse_bridge/') || norm.startsWith('_antigravity_bridge/')) return true;
  return (
    norm.startsWith('node_modules/') ||
    norm.includes('/node_modules/') ||
    norm.includes('/.git/') ||
    IGNORED_SYSTEM_SEGMENTS.some((seg) => norm.includes(seg))
  );
}

export class LocalSearchIndex {
  private docs = new Map<string, SearchIndexDocument>();
  private dirty = false;
  private loaded = false;

  constructor(
    private readonly workspace: WorkspaceAdapter,
    private readonly getIndexFilePath: () => string,
    private readonly privacy: PrivacyGuard,
    private readonly getSettings: () => SynapseSettings
  ) {}

  getDocumentCount(): number {
    this.ensureLoaded();
    return this.docs.size;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    const fp = this.getIndexFilePath();
    if (!fp || !fs.existsSync(fp)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf-8')) as PersistedIndexFile;
      if (parsed && parsed.docs && typeof parsed.docs === 'object') {
        Object.entries(parsed.docs).forEach(([k, doc]) => {
          if (doc && doc.path && !this.privacy.isPathBlocked(doc.path)) {
            this.docs.set(k, doc);
          }
        });
      }
    } catch {
      this.docs.clear();
    }
  }

  save(): void {
    if (!this.dirty && fs.existsSync(this.getIndexFilePath())) return;
    const fp = this.getIndexFilePath();
    if (!fp) return;
    try {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      const payload: PersistedIndexFile = {
        version: 2,
        updatedAt: new Date().toISOString(),
        embeddingModel: this.getSettings().embeddingEnabled ? this.getSettings().embeddingModel : undefined,
        docs: Object.fromEntries(this.docs.entries()),
      };
      const tmp = `${fp}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf-8');
      fs.renameSync(tmp, fp);
      this.dirty = false;
    } catch {
      // ignore disk write errors
    }
  }

  removePath(relPath: string): void {
    this.ensureLoaded();
    if (this.docs.delete(relPath)) {
      this.dirty = true;
    }
  }

  async indexFile(fileOrPath: WorkspaceFile | string, force = false): Promise<boolean> {
    this.ensureLoaded();
    const file =
      typeof fileOrPath === 'string'
        ? await this.workspace.getFileByPath(fileOrPath)
        : fileOrPath;
    if (!file || file.extension !== 'md') return false;

    if (isSystemNoisePath(file.path) || this.privacy.isFileBlocked(file)) {
      this.removePath(file.path);
      return false;
    }

    const mtimeMs = file.mtimeMs || 0;
    const existing = this.docs.get(file.path);
    if (!force && existing && mtimeMs > 0 && existing.mtimeMs === mtimeMs) {
      return false;
    }

    let raw = '';
    try {
      raw = await this.workspace.readText(file.path);
    } catch {
      return false;
    }

    if (this.privacy.isFileBlocked(file, raw)) {
      this.removePath(file.path);
      return false;
    }

    const sanitized = this.privacy.sanitizeText(raw);
    const contentHash = crypto.createHash('sha1').update(sanitized).digest('hex');
    if (!force && existing && existing.contentHash === contentHash) {
      if (existing.mtimeMs !== mtimeMs) {
        existing.mtimeMs = mtimeMs;
        this.dirty = true;
      }
      return false;
    }

    const { tags, headings, bodyWithoutFrontmatter } = extractNoteMetaFromMarkdown(sanitized);
    const { tf, docLen } = computeWeightedTermFreq(file.basename, tags, headings, bodyWithoutFrontmatter);
    const cleanBody = bodyWithoutFrontmatter.replace(/\s+/g, ' ').trim();

    let vector = existing && existing.contentHash === contentHash ? existing.vector : undefined;
    if (!vector && this.getSettings().embeddingEnabled) {
      vector = await this.fetchEmbedding(`${file.basename}\n${cleanBody.slice(0, 3500)}`);
    }

    this.docs.set(file.path, {
      path: file.path,
      title: file.basename,
      mtimeMs,
      contentHash,
      tags,
      headings,
      excerpt: cleanBody.slice(0, 320),
      snippetText: cleanBody.slice(0, 6000),
      docLen,
      tf,
      vector,
    });
    this.dirty = true;
    return true;
  }

  async rebuildOrSync(force = false): Promise<{ indexed: number; removed: number; total: number }> {
    this.ensureLoaded();
    const mdFiles = await this.workspace.listMarkdownFiles();
    const liveSet = new Set(mdFiles.map((f) => f.path));

    let removed = 0;
    for (const existingPath of Array.from(this.docs.keys())) {
      if (!liveSet.has(existingPath) || isSystemNoisePath(existingPath) || this.privacy.isPathBlocked(existingPath)) {
        this.docs.delete(existingPath);
        removed += 1;
        this.dirty = true;
      }
    }

    if (force) {
      this.docs.clear();
      this.dirty = true;
    }

    let indexed = 0;
    for (const file of mdFiles) {
      const updated = await this.indexFile(file, force);
      if (updated) indexed += 1;
    }

    this.save();
    return { indexed, removed, total: this.docs.size };
  }

  private async fetchEmbedding(text: string): Promise<number[] | undefined> {
    const s = this.getSettings();
    if (!s.embeddingEnabled) return undefined;
    const base = (s.embeddingBaseUrl || s.apiBaseUrl || 'http://localhost:11434/v1').replace(/\/+$/, '');
    const apiKey = (s.embeddingApiKey || s.apiKey || '').trim();
    const model = s.embeddingModel || 'nomic-embed-text';
    const endpoint = resolveEmbeddingsUrl(base);

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const resp = await performHttp({
        url: endpoint,
        method: 'POST',
        headers,
        body: JSON.stringify({ model, input: text.slice(0, 4000) }),
        timeoutMs: 5000,
      });
      if (resp.status < 200 || resp.status >= 300) return undefined;
      const json = resp.json as { data?: Array<{ embedding?: number[] }> } | null;
      const vec = json?.data?.[0]?.embedding;
      return Array.isArray(vec) && vec.length > 0 ? vec : undefined;
    } catch {
      return undefined;
    }
  }

  async search(query: string, topK = 5): Promise<SearchHit[]> {
    this.ensureLoaded();
    if (this.docs.size === 0) {
      await this.rebuildOrSync(false);
    } else {
      const files = await this.workspace.listMarkdownFiles();
      for (const f of files) {
        const existing = this.docs.get(f.path);
        const blocked = isSystemNoisePath(f.path) || this.privacy.isFileBlocked(f);
        if (blocked && existing) {
          this.removePath(f.path);
        } else if (!blocked && (!existing || (f.mtimeMs && f.mtimeMs !== existing.mtimeMs))) {
          await this.indexFile(f, false);
        }
      }
      if (this.dirty) this.save();
    }

    const q = String(query || '').trim();
    if (!q) return [];

    let queryVector: number[] | undefined;
    if (this.getSettings().embeddingEnabled) {
      queryVector = await this.fetchEmbedding(q);
    }

    const allDocs = Array.from(this.docs.values()).filter((d) => !this.privacy.isPathBlocked(d.path));
    const ranked = rankBm25AndVector(allDocs, q, topK, queryVector);

    return ranked.map((r) => ({
      path: r.doc.path,
      title: r.doc.title,
      score: r.score,
      bm25Score: r.bm25Score,
      vectorScore: r.vectorScore,
      snippet: extractBestSnippet(r.doc.snippetText || r.doc.excerpt, q, 280),
      tags: r.doc.tags,
    }));
  }
}
