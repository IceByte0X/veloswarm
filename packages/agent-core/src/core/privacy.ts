import * as fs from 'fs';
import * as path from 'path';
import type {
  PrivacyConfig,
  WorkspaceAdapter,
  WorkspaceFile,
} from '@synapse/shared-protocol';
import { splitFrontmatterAndBody } from '../adapters/node-fs-workspace';
import { isInsideRoot } from './utils';

export type PrivacyWorkspaceSource =
  | WorkspaceAdapter
  | Pick<WorkspaceAdapter, 'getBasePath'>
  | (() => string)
  | string;

const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'openai_key', re: /\bsk-(?:proj-|ant-|or-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: 'github_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: 'notion_token', re: /\b(?:ntn_|secret_)[A-Za-z0-9]{20,}\b/g },
  { name: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g },
  { name: 'huggingface_token', re: /\bhf_[A-Za-z0-9]{20,}\b/g },
  { name: 'groq_key', re: /\bgsk_[A-Za-z0-9]{20,}\b/g },
  { name: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'bearer_token', re: /(Authorization:\s*Bearer\s+)[A-Za-z0-9._-]{16,}/gi },
  { name: 'private_key_block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
];

function globToRegExp(pattern: string): RegExp {
  const clean = pattern.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const isDirPattern = clean.endsWith('/');
  const core = isDirPattern ? clean.slice(0, -1) : clean;

  let regexStr = '';
  let i = 0;
  while (i < core.length) {
    if (core[i] === '*' && core[i + 1] === '*') {
      if (core[i + 2] === '/') {
        regexStr += '(?:.*/)?';
        i += 3;
      } else {
        regexStr += '.*';
        i += 2;
      }
    } else if (core[i] === '*') {
      regexStr += '[^/]*';
      i += 1;
    } else if (core[i] === '?') {
      regexStr += '[^/]';
      i += 1;
    } else {
      regexStr += core[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }

  if (isDirPattern) {
    return new RegExp(`^(?:.*/)?${regexStr}(?:/.*)?$`, 'i');
  }
  if (!core.includes('/')) {
    return new RegExp(`^(?:.*/)?${regexStr}(?:/.*)?$`, 'i');
  }
  return new RegExp(`^${regexStr}(?:/.*)?$`, 'i');
}

function isPrivateTagName(raw: string): boolean {
  const norm = String(raw || '').replace(/^#/, '').trim().toLowerCase();
  return norm === 'private' || norm === 'synapse-ignore';
}

export class PrivacyGuard {
  private cachedIgnoreMtime = 0;
  private cachedPatterns: RegExp[] = [];
  private fileTagCache = new Map<string, { mtimeMs: number; blocked: boolean }>();
  private readonly getBasePathFn: () => string;

  constructor(
    workspaceOrBasePath: PrivacyWorkspaceSource,
    private readonly getConfig: () => PrivacyConfig
  ) {
    if (typeof workspaceOrBasePath === 'string') {
      const fixed = workspaceOrBasePath;
      this.getBasePathFn = () => fixed;
    } else if (typeof workspaceOrBasePath === 'function') {
      this.getBasePathFn = workspaceOrBasePath;
    } else {
      this.getBasePathFn = () => workspaceOrBasePath.getBasePath();
    }
  }

  private getVaultBasePath(): string {
    return this.getBasePathFn();
  }

  private loadIgnorePatterns(): RegExp[] {
    const base = this.getVaultBasePath();
    if (!base) return [];

    const candidates = [path.join(base, '.synapseignore'), path.join(base, '.agignore')];
    let latestMtime = 0;
    const existing: string[] = [];

    for (const fp of candidates) {
      try {
        if (fs.existsSync(fp)) {
          const st = fs.statSync(fp);
          latestMtime = Math.max(latestMtime, st.mtimeMs);
          existing.push(fp);
        }
      } catch {
        // ignore stat errors
      }
    }

    if (existing.length === 0) {
      this.cachedIgnoreMtime = 0;
      this.cachedPatterns = [];
      return [];
    }

    if (latestMtime === this.cachedIgnoreMtime && this.cachedPatterns.length > 0) {
      return this.cachedPatterns;
    }

    const compiled: RegExp[] = [];
    for (const fp of existing) {
      try {
        const lines = fs.readFileSync(fp, 'utf-8').split(/\r?\n/);
        for (const raw of lines) {
          const line = raw.trim();
          if (!line || line.startsWith('#')) continue;
          compiled.push(globToRegExp(line));
        }
      } catch {
        // ignore read error
      }
    }
    this.cachedIgnoreMtime = latestMtime;
    this.cachedPatterns = compiled;
    return compiled;
  }

  isPathBlocked(relPath: string): boolean {
    const cfg = this.getConfig();
    if (!cfg || !cfg.enabled) return false;

    const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!norm) return false;

    const folders = Array.isArray(cfg.blockedFolders) ? cfg.blockedFolders : [];
    for (const rawFolder of folders) {
      const folder = String(rawFolder || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      if (!folder) continue;
      if (
        norm.toLowerCase() === folder.toLowerCase() ||
        norm.toLowerCase().startsWith(`${folder.toLowerCase()}/`) ||
        norm.toLowerCase().includes(`/${folder.toLowerCase()}/`)
      ) {
        return true;
      }
    }

    const patterns = this.loadIgnorePatterns();
    return patterns.some((re) => re.test(norm));
  }

  isContentBlocked(rawMarkdown: string): boolean {
    const cfg = this.getConfig();
    if (!cfg || !cfg.enabled) return false;
    if (!rawMarkdown) return false;

    const { hasFrontmatter, frontmatter, body } = splitFrontmatterAndBody(rawMarkdown);
    if (hasFrontmatter) {
      if (
        frontmatter.private === true ||
        frontmatter.synapse_private === true ||
        frontmatter.synapse === 'ignore'
      ) {
        return true;
      }
      if (Array.isArray(frontmatter.tags)) {
        if (frontmatter.tags.some((t) => isPrivateTagName(String(t)))) {
          return true;
        }
      } else if (typeof frontmatter.tags === 'string') {
        const fmTags = frontmatter.tags.split(/[\s,]+/).filter(Boolean);
        if (fmTags.some((t) => isPrivateTagName(t))) {
          return true;
        }
      }
    }

    const bodyWithoutCode = body
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`[^`\r\n]*`/g, ' ');
    return /(?:^|[\s,(])#(?:private|synapse-ignore)(?![\w-])/i.test(bodyWithoutCode);
  }

  isFileBlocked(
    file: Pick<WorkspaceFile, 'path'> & { mtimeMs?: number; stat?: { mtime?: number } },
    content?: string
  ): boolean {
    const cfg = this.getConfig();
    if (!cfg || !cfg.enabled) return false;
    if (!file || !file.path) return false;
    if (this.isPathBlocked(file.path)) return true;

    if (typeof content === 'string') {
      return this.isContentBlocked(content);
    }

    const base = this.getVaultBasePath();
    if (!base) return false;
    const normRel = file.path.replace(/\\/g, '/').replace(/^\/+/, '');
    const absPath = path.resolve(base, normRel);
    if (!isInsideRoot(base, absPath)) return true;

    try {
      const st = fs.statSync(absPath);
      if (!st.isFile()) return false;
      const mtimeMs = st.mtimeMs;
      const cached = this.fileTagCache.get(normRel);
      if (cached && cached.mtimeMs === mtimeMs) {
        return cached.blocked;
      }
      // Avoid scanning huge binary files
      if (st.size > 2 * 1024 * 1024) {
        this.fileTagCache.set(normRel, { mtimeMs, blocked: false });
        return false;
      }
      const raw = fs.readFileSync(absPath, 'utf-8');
      const blocked = this.isContentBlocked(raw);
      this.fileTagCache.set(normRel, { mtimeMs, blocked });
      return blocked;
    } catch {
      return false;
    }
  }

  filterPaths(relPaths: string[]): string[] {
    return (relPaths || []).filter((p) => !this.isPathBlocked(p));
  }

  sanitizeText(text: string): string {
    const cfg = this.getConfig();
    if (!cfg || !cfg.enabled || !cfg.redactSecrets) return text;
    let out = text;
    for (const { name, re } of SECRET_PATTERNS) {
      if (name === 'bearer_token') {
        out = out.replace(re, '$1[REDACTED]');
      } else {
        out = out.replace(re, '[REDACTED_SECRET]');
      }
    }
    return out;
  }

  ensureIgnoreFile(): string {
    const base = this.getVaultBasePath();
    const fp = path.join(base, '.synapseignore');
    if (!fs.existsSync(fp)) {
      const template = [
        '# Synapse Bridge Privacy Firewall',
        '# Matching files and folders are never sent to AI agents, indexed, or compiled into rules.',
        'Private/',
        'Secrets/',
        'Diary/',
        '*.env',
        '*password*.md',
        '',
      ].join('\n');
      fs.writeFileSync(fp, template, 'utf-8');
    }
    this.cachedIgnoreMtime = 0;
    return fp;
  }
}
