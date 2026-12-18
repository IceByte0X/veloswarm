import * as fs from 'fs';
import * as path from 'path';
import type {
  VaultArchivedSession,
  VaultMemoryFact,
  VaultOutputNote,
  WorkspaceAdapter,
} from '@synapse/shared-protocol';
import type { PrivacyGuard } from './privacy';
import { normalizeVaultRoot } from './utils';

interface VaultMemoryDiskFile {
  version: number;
  vaultPath: string;
  facts: VaultMemoryFact[];
}

interface VaultHistoryDiskFile {
  version: number;
  vaultPath: string;
  sessions: VaultArchivedSession[];
}

/**
 * Stores per-workspace memory facts, conversation archives, and output note listings strictly inside
 * each workspace's bridge folder so memories, histories, and artifacts never mix across workspaces.
 */
export class VaultIsolationStore {
  constructor(
    private readonly workspace: WorkspaceAdapter,
    private readonly getBridgeAbsDir: () => string,
    private readonly getArchiveFolder: () => string,
    private readonly privacy: PrivacyGuard
  ) {}

  private getVaultBasePath(): string {
    return this.workspace.getBasePath();
  }

  private getMemoryFilePath(): string {
    return path.join(this.getBridgeAbsDir(), 'vault_memory.json');
  }

  private getHistoryFilePath(): string {
    return path.join(this.getBridgeAbsDir(), 'vault_history.json');
  }

  private isMatchingVault(storedPath?: string | null): boolean {
    const cur = normalizeVaultRoot(this.getVaultBasePath());
    const stored = normalizeVaultRoot(storedPath);
    if (!cur || !stored) return true;
    return cur === stored;
  }

  /* ---------- Per-Workspace Custom Memory Facts ---------- */

  listMemoryFacts(): VaultMemoryFact[] {
    const fp = this.getMemoryFilePath();
    if (!fs.existsSync(fp)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf-8')) as Partial<VaultMemoryDiskFile>;
      if (!this.isMatchingVault(parsed.vaultPath)) return [];
      return Array.isArray(parsed.facts) ? parsed.facts.filter((f) => Boolean(f?.id && f?.content)) : [];
    } catch {
      return [];
    }
  }

  private writeMemoryFacts(facts: VaultMemoryFact[]): void {
    const dir = this.getBridgeAbsDir();
    fs.mkdirSync(dir, { recursive: true });
    const payload: VaultMemoryDiskFile = {
      version: 1,
      vaultPath: this.getVaultBasePath(),
      facts: facts.slice(0, 80),
    };
    fs.writeFileSync(this.getMemoryFilePath(), JSON.stringify(payload, null, 2), 'utf-8');
  }

  addMemoryFact(content: string): VaultMemoryFact {
    const clean = this.privacy.sanitizeText(String(content || '').trim());
    const now = new Date().toISOString();
    const fact: VaultMemoryFact = {
      id: `mem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      content: clean,
      createdAt: now,
      updatedAt: now,
    };
    const next = [fact, ...this.listMemoryFacts()];
    this.writeMemoryFacts(next);
    return fact;
  }

  removeMemoryFact(id: string): void {
    const next = this.listMemoryFacts().filter((f) => f.id !== id);
    this.writeMemoryFacts(next);
  }

  /* ---------- Per-Workspace Conversation History Archive ---------- */

  listArchivedSessions(): VaultArchivedSession[] {
    const fp = this.getHistoryFilePath();
    if (!fs.existsSync(fp)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf-8')) as Partial<VaultHistoryDiskFile>;
      if (!this.isMatchingVault(parsed.vaultPath)) return [];
      const curRoot = normalizeVaultRoot(this.getVaultBasePath());
      const list = Array.isArray(parsed.sessions) ? parsed.sessions : [];
      return list
        .filter((s) => s && s.localId && Array.isArray(s.messages) && s.messages.length > 0)
        .filter((s) => !s.vaultPath || !curRoot || normalizeVaultRoot(s.vaultPath) === curRoot)
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    } catch {
      return [];
    }
  }

  saveArchivedSession(entry: Omit<VaultArchivedSession, 'vaultPath'>): void {
    if (!entry.localId || !Array.isArray(entry.messages) || entry.messages.length === 0) return;
    const vaultPath = this.getVaultBasePath();
    const record: VaultArchivedSession = {
      ...entry,
      vaultPath,
      messages: entry.messages.slice(-120),
    };
    const existing = this.listArchivedSessions().filter((s) => s.localId !== entry.localId);
    const next = [record, ...existing].slice(0, 120);
    const dir = this.getBridgeAbsDir();
    fs.mkdirSync(dir, { recursive: true });
    const payload: VaultHistoryDiskFile = {
      version: 1,
      vaultPath,
      sessions: next,
    };
    fs.writeFileSync(this.getHistoryFilePath(), JSON.stringify(payload, null, 2), 'utf-8');
  }

  deleteArchivedSession(localId: string): void {
    const next = this.listArchivedSessions().filter((s) => s.localId !== localId);
    const dir = this.getBridgeAbsDir();
    fs.mkdirSync(dir, { recursive: true });
    const payload: VaultHistoryDiskFile = {
      version: 1,
      vaultPath: this.getVaultBasePath(),
      sessions: next,
    };
    fs.writeFileSync(this.getHistoryFilePath(), JSON.stringify(payload, null, 2), 'utf-8');
  }

  /* ---------- Per-Workspace Archived Artifacts & Session Outputs ---------- */

  async listVaultOutputNotes(): Promise<VaultOutputNote[]> {
    const archiveRoot = (this.getArchiveFolder() || 'Synapse')
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '');
    if (!archiveRoot) return [];
    const artifactsPrefix = `${archiveRoot}/Artifacts/`.toLowerCase();
    const sessionsPrefix = `${archiveRoot}/Sessions/`.toLowerCase();

    const files = await this.workspace.listMarkdownFiles();
    const notes: VaultOutputNote[] = [];
    for (const f of files) {
      if (this.privacy.isFileBlocked(f)) continue;
      const lower = f.path.toLowerCase();
      if (lower.startsWith(artifactsPrefix)) {
        notes.push({
          path: f.path,
          name: f.basename,
          kind: 'artifact',
          mtimeMs: f.mtimeMs || 0,
          size: f.size || 0,
        });
      } else if (lower.startsWith(sessionsPrefix)) {
        notes.push({
          path: f.path,
          name: f.basename,
          kind: 'session',
          mtimeMs: f.mtimeMs || 0,
          size: f.size || 0,
        });
      }
    }
    return notes.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }
}
