import * as cp from 'child_process';
import * as fs from 'fs';
import Module from 'module';
import * as os from 'os';
import * as path from 'path';
import type {
  AntigravitySession,
  LiveActivityItem,
  SessionArtifact,
  WorkspaceAdapter,
} from '@synapse/shared-protocol';
import { getAugmentedEnv } from './env';
import { formatToolDisplayName, stripEmoji, workspaceUrisMatchVault } from './utils';

export interface TranscriptEntry {
  role: 'user' | 'assistant';
  text: string;
  thinking?: string;
  time?: string;
}

interface SqliteSummaryRow {
  conversation_id: string;
  title?: string | null;
  preview?: string | null;
  last_modified_time?: string | null;
  workspace_uris?: string | null;
}

function normalizeTimestamp(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = String(raw).trim();
  if (!trimmed) return '';
  return trimmed.includes(' ') && !trimmed.includes('T') ? trimmed.replace(' ', 'T') : trimmed;
}

function unwrapSynapseUserPrompt(raw: string): string {
  let text = String(raw || '').trim();
  if (!text) return '';

  const reqMatch = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
  if (reqMatch) {
    text = reqMatch[1].trim();
  } else {
    text = text
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
      .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g, '')
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
      .trim();
  }

  const ctxSplit = text.match(
    /\r?\n---\r?\n+请基于以上 Obsidian 笔记及上下文完成以下请求[^\n]*[:：]\s*\r?\n+([\s\S]+)$/
  );
  if (ctxSplit && ctxSplit[1]) {
    return ctxSplit[1].trim();
  }

  return text
    .replace(/^##\s*Recent Conversation[\s\S]*?(?=\r?\n---\r?\n|$)/i, '')
    .replace(/^###\s*(?:Active Specialist Bot|当前专职小助手角色)[:：]?[\s\S]*?(?=\r?\n---\r?\n|$)/i, '')
    .replace(/^##\s*Vault-Isolated Long-Term Memory[\s\S]*?(?=\r?\n---\r?\n|$)/i, '')
    .replace(/\r?\n*---\r?\n*/g, '\n')
    .replace(/\n*（请使用简洁清晰的 Markdown 回复，避免使用 Emoji。）\s*$/u, '')
    .trim();
}

function cleanSnippetTitle(raw: string | null | undefined): string {
  if (!raw) return '';
  let text = unwrapSynapseUserPrompt(String(raw));
  text = text
    .replace(/<[^>]+>/g, ' ')
    .replace(/^\/plan\s+/i, '')
    .replace(/^##\s*User Instruction\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, 72);
}

function peekTranscriptSummary(
  convDir: string
): { title: string; preview: string; lastTime: string; hasUserInput: boolean } {
  const tp = path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(tp)) {
    return { title: '', preview: '', lastTime: '', hasUserInput: false };
  }
  try {
    const raw = fs.readFileSync(tp, 'utf-8');
    const lines = raw.split(/\r?\n/).filter(Boolean);
    let title = '';
    let preview = '';
    let lastTime = '';
    let hasUserInput = false;

    for (const line of lines.slice(0, 20)) {
      try {
        const step = JSON.parse(line) as {
          type?: string;
          source?: string;
          content?: string;
          created_at?: string;
        };
        if (step.type === 'USER_INPUT' && step.content) {
          hasUserInput = true;
          const cleaned = cleanSnippetTitle(step.content);
          if (cleaned) {
            title = cleaned;
            preview = cleaned;
            break;
          }
        }
      } catch {
        // skip malformed line
      }
    }

    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 5); i--) {
      try {
        const step = JSON.parse(lines[i]) as { created_at?: string };
        if (step.created_at) {
          lastTime = normalizeTimestamp(step.created_at);
          break;
        }
      } catch {
        // ignore
      }
    }

    return { title, preview, lastTime, hasUserInput };
  } catch {
    return { title: '', preview: '', lastTime: '', hasUserInput: false };
  }
}

function loadNodeSqliteModule(): {
  DatabaseSync?: new (loc: string, opts?: { readOnly?: boolean }) => {
    prepare: (sql: string) => { all: (...args: unknown[]) => SqliteSummaryRow[] };
    close: () => void;
  };
} | null {
  try {
    if (typeof require === 'function') {
      return require('node:sqlite') as {
        DatabaseSync?: new (loc: string, opts?: { readOnly?: boolean }) => {
          prepare: (sql: string) => { all: (...args: unknown[]) => SqliteSummaryRow[] };
          close: () => void;
        };
      };
    }
  } catch {
    // try createRequire fallback
  }
  try {
    const req = Module.createRequire(path.join(process.cwd(), 'package.json'));
    return req('node:sqlite') as {
      DatabaseSync?: new (loc: string, opts?: { readOnly?: boolean }) => {
        prepare: (sql: string) => { all: (...args: unknown[]) => SqliteSummaryRow[] };
        close: () => void;
      };
    };
  } catch {
    return null;
  }
}

export class SessionStore {
  private readonly workspace?: WorkspaceAdapter;
  private readonly getVaultBasePath: () => string;

  constructor(
    private readonly getExplicitDataDir: () => string,
    workspaceOrBasePath: WorkspaceAdapter | (() => string)
  ) {
    if (typeof workspaceOrBasePath === 'function') {
      this.getVaultBasePath = workspaceOrBasePath;
    } else {
      this.workspace = workspaceOrBasePath;
      this.getVaultBasePath = () => workspaceOrBasePath.getBasePath();
    }
  }

  getCandidateDataDirs(): string[] {
    const explicit = (this.getExplicitDataDir() || '').trim();
    if (explicit) {
      const resolved = explicit.replace(/^~/, os.homedir());
      const list = [resolved];
      if (path.basename(path.normalize(resolved)) === 'antigravity') {
        const siblingCli = path.join(path.dirname(path.normalize(resolved)), 'antigravity-cli');
        if (
          fs.existsSync(path.join(siblingCli, 'conversation_summaries.db')) ||
          fs.existsSync(path.join(siblingCli, 'brain'))
        ) {
          list.push(siblingCli);
        }
      }
      return list;
    }
    const home = os.homedir();
    const candidates = [
      path.join(home, '.gemini', 'antigravity'),
      path.join(home, '.gemini', 'antigravity-cli'),
    ];
    return candidates.filter(
      (d) => fs.existsSync(path.join(d, 'conversation_summaries.db')) || fs.existsSync(path.join(d, 'brain'))
    );
  }

  sessionBelongsToVault(item: AntigravitySession, vaultBasePath?: string): boolean {
    const targetVault = vaultBasePath || this.getVaultBasePath();
    return workspaceUrisMatchVault(item.workspace_uris, targetVault);
  }

  listArtifactsSync(dirPath: string): SessionArtifact[] {
    if (!fs.existsSync(dirPath)) return [];
    try {
      return fs
        .readdirSync(dirPath)
        .filter((f) => f.endsWith('.md'))
        .sort()
        .map((name) => ({ name, path: path.join(dirPath, name) }));
    } catch {
      return [];
    }
  }

  private tryReadViaNodeSqlite(dbPath: string, limit: number): SqliteSummaryRow[] | null {
    try {
      const sqliteMod = loadNodeSqliteModule();
      if (!sqliteMod || typeof sqliteMod.DatabaseSync !== 'function') return null;
      const db = new sqliteMod.DatabaseSync(dbPath, { readOnly: true });
      try {
        if (limit > 0) {
          const stmt = db.prepare(
            'SELECT conversation_id, title, preview, last_modified_time, workspace_uris FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT ?'
          );
          return stmt.all(limit);
        }
        const stmt = db.prepare(
          'SELECT conversation_id, title, preview, last_modified_time, workspace_uris FROM conversation_summaries ORDER BY last_modified_time DESC'
        );
        return stmt.all();
      } finally {
        db.close();
      }
    } catch {
      return null;
    }
  }

  private tryReadViaSqlite3Cli(dbPath: string, limit: number): Promise<SqliteSummaryRow[] | null> {
    return new Promise((resolve) => {
      const limitClause = limit > 0 ? ` LIMIT ${limit}` : '';
      const sql = `SELECT conversation_id, title, preview, last_modified_time, workspace_uris FROM conversation_summaries ORDER BY last_modified_time DESC${limitClause};`;
      cp.execFile(
        'sqlite3',
        ['-readonly', '-json', dbPath, sql],
        { env: getAugmentedEnv(), maxBuffer: 20 * 1024 * 1024, timeout: 8000 },
        (err, stdout) => {
          if (err) {
            cp.execFile(
              'sqlite3',
              ['-json', dbPath, sql],
              { env: getAugmentedEnv(), maxBuffer: 20 * 1024 * 1024, timeout: 8000 },
              (err2, stdout2) => {
                if (err2) {
                  resolve(null);
                  return;
                }
                const trimmed2 = (stdout2 || '').trim();
                if (!trimmed2) {
                  resolve([]);
                  return;
                }
                try {
                  const parsed2 = JSON.parse(trimmed2) as SqliteSummaryRow[];
                  resolve(Array.isArray(parsed2) ? parsed2 : null);
                } catch {
                  resolve(null);
                }
              }
            );
            return;
          }
          const trimmed = (stdout || '').trim();
          if (!trimmed) {
            resolve([]);
            return;
          }
          try {
            const parsed = JSON.parse(trimmed) as SqliteSummaryRow[];
            resolve(Array.isArray(parsed) ? parsed : null);
          } catch {
            resolve(null);
          }
        }
      );
    });
  }

  private scanBrainDirectory(
    dataDir: string,
    source: 'cli' | 'ide' | 'fs',
    skipIds: Set<string>,
    limit: number
  ): AntigravitySession[] {
    const brainDir = path.join(dataDir, 'brain');
    if (!fs.existsSync(brainDir)) return [];

    const out: AntigravitySession[] = [];
    try {
      const entries = fs
        .readdirSync(brainDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !skipIds.has(e.name));

      const withMtime = entries
        .map((e) => {
          const full = path.join(brainDir, e.name);
          let mtimeMs = 0;
          try {
            const tp = path.join(full, '.system_generated', 'logs', 'transcript.jsonl');
            mtimeMs = fs.existsSync(tp) ? fs.statSync(tp).mtimeMs : fs.statSync(full).mtimeMs;
          } catch {
            mtimeMs = 0;
          }
          return { id: e.name, full, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      const slice = limit > 0 ? withMtime.slice(0, limit) : withMtime;
      for (const item of slice) {
        const artifacts = this.listArtifactsSync(item.full);
        const peeked = peekTranscriptSummary(item.full);
        if (!peeked.hasUserInput && artifacts.length === 0) continue;

        const title =
          peeked.title ||
          (artifacts.length > 0 ? artifacts[0].name.replace(/\.md$/i, '') : `Session ${item.id.slice(0, 8)}`);

        out.push({
          conversation_id: item.id,
          title,
          preview: peeked.preview,
          last_modified_time: peeked.lastTime || new Date(item.mtimeMs || Date.now()).toISOString(),
          workspace_uris: '[]',
          artifacts,
          _brainDir: brainDir,
          _source: source === 'cli' ? 'cli' : 'fs',
        });
      }
    } catch {
      return [];
    }
    return out;
  }

  /**
   * Reads ALL local Antigravity (IDE/App + CLI) conversations with zero Python dependency.
   * Pass limit = 0 to return every conversation without truncation.
   */
  async getConversations(
    limit = 0,
    options?: { disableNodeSqlite?: boolean; disableSqlite3Cli?: boolean }
  ): Promise<{ error: string | null; sessions: AntigravitySession[]; readerUsed: string }> {
    const safeLimit = limit > 0 ? Math.min(5000, Math.floor(limit)) : 0;
    const dirs = this.getCandidateDataDirs();
    if (dirs.length === 0) {
      return {
        error: `未找到本地智能体数据目录（${path.join(os.homedir(), '.gemini', 'antigravity')}）`,
        sessions: [],
        readerUsed: 'none',
      };
    }

    const seen = new Map<string, AntigravitySession>();
    let readerUsed = 'fs';

    const brainRoots = dirs.map((d) => ({
      brainDir: path.join(d, 'brain'),
      source: (path.basename(path.normalize(d)) === 'antigravity-cli' ? 'cli' : 'ide') as 'cli' | 'ide',
    }));

    const resolvePhysicalBrain = (
      cid: string,
      fallbackBrainDir: string,
      fallbackSource: 'cli' | 'ide'
    ): { brainDir: string; source: 'cli' | 'ide' } => {
      for (const root of brainRoots) {
        const tp = path.join(root.brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
        if (fs.existsSync(tp)) {
          return { brainDir: root.brainDir, source: root.source };
        }
      }
      for (const root of brainRoots) {
        if (fs.existsSync(path.join(root.brainDir, cid))) {
          return { brainDir: root.brainDir, source: root.source };
        }
      }
      return { brainDir: fallbackBrainDir, source: fallbackSource };
    };

    for (const d of dirs) {
      const dbPath = path.join(d, 'conversation_summaries.db');
      const brainDir = path.join(d, 'brain');
      const source: 'cli' | 'ide' =
        path.basename(path.normalize(d)) === 'antigravity-cli' ? 'cli' : 'ide';

      let rows: SqliteSummaryRow[] | null = null;
      if (fs.existsSync(dbPath)) {
        if (!options?.disableNodeSqlite) {
          rows = this.tryReadViaNodeSqlite(dbPath, safeLimit);
          if (rows) readerUsed = 'node:sqlite';
        }
        if (!rows && !options?.disableSqlite3Cli) {
          rows = await this.tryReadViaSqlite3Cli(dbPath, safeLimit);
          if (rows) readerUsed = 'sqlite3';
        }
      }

      if (rows) {
        for (const r of rows) {
          if (!r.conversation_id || seen.has(r.conversation_id)) continue;
          const physical = resolvePhysicalBrain(r.conversation_id, brainDir, source);
          const convDir = path.join(physical.brainDir, r.conversation_id);
          const artifacts = this.listArtifactsSync(convDir);
          const rawTitle = (r.title || '').trim();
          const rawPreview = (r.preview || '').trim();
          const previewIsWrapper =
            /^#{1,3}\s*(Note:|Recent Conversation|Vault-Isolated|Active Specialist|Attached Screenshots)/i.test(
              rawPreview
            );

          let resolvedTitle = rawTitle || (previewIsWrapper ? '' : cleanSnippetTitle(rawPreview));
          let resolvedPreview = rawPreview;
          let resolvedTime = normalizeTimestamp(r.last_modified_time);

          if (!resolvedTitle) {
            const peeked = peekTranscriptSummary(convDir);
            if (!peeked.hasUserInput && artifacts.length === 0) continue;
            resolvedTitle =
              peeked.title ||
              (artifacts.length > 0 ? artifacts[0].name.replace(/\.md$/i, '') : `Session ${r.conversation_id.slice(0, 8)}`);
            if (!resolvedPreview) resolvedPreview = peeked.preview;
            if (!resolvedTime) resolvedTime = peeked.lastTime;
          }

          seen.set(r.conversation_id, {
            conversation_id: r.conversation_id,
            title: resolvedTitle,
            preview: resolvedPreview,
            last_modified_time: resolvedTime,
            workspace_uris: r.workspace_uris || '[]',
            artifacts,
            _brainDir: physical.brainDir,
            _source: physical.source,
          });
        }
      }

      const existingIds = new Set(seen.keys());
      const extraFromFs = this.scanBrainDirectory(
        d,
        rows ? source : source === 'cli' ? 'cli' : 'fs',
        existingIds,
        safeLimit
      );
      for (const item of extraFromFs) {
        if (!seen.has(item.conversation_id)) {
          seen.set(item.conversation_id, item);
        }
      }
    }

    const merged = Array.from(seen.values()).sort((a, b) =>
      (b.last_modified_time || '').localeCompare(a.last_modified_time || '')
    );

    return {
      error: null,
      sessions: safeLimit > 0 ? merged.slice(0, safeLimit) : merged,
      readerUsed,
    };
  }

  getTranscript(conversationId: string, explicitBrainDir?: string): TranscriptEntry[] {
    const allBrains = this.getCandidateDataDirs().map((d) => path.join(d, 'brain'));
    const candidateBrains = explicitBrainDir
      ? [explicitBrainDir, ...allBrains.filter((b) => b !== explicitBrainDir)]
      : allBrains;

    let transcriptPath: string | null = null;
    for (const b of candidateBrains) {
      const p = path.join(b, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
      if (fs.existsSync(p)) {
        transcriptPath = p;
        break;
      }
    }
    if (!transcriptPath) return [];

    const fullPath = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
    let fullLinesCache: string[] | null = null;

    const getFullStep = (lineIdx: number, stepIndex?: number): Record<string, unknown> | null => {
      if (!fs.existsSync(fullPath)) return null;
      if (fullLinesCache === null) {
        try {
          fullLinesCache = fs.readFileSync(fullPath, 'utf-8').split(/\r?\n/).filter(Boolean);
        } catch {
          fullLinesCache = [];
        }
      }
      const direct = fullLinesCache[lineIdx];
      if (direct) {
        try {
          const parsed = JSON.parse(direct) as Record<string, unknown>;
          if (stepIndex === undefined || parsed.step_index === stepIndex) return parsed;
        } catch {
          // fall through
        }
      }
      if (stepIndex !== undefined) {
        for (const l of fullLinesCache) {
          try {
            const parsed = JSON.parse(l) as Record<string, unknown>;
            if (parsed.step_index === stepIndex) return parsed;
          } catch {
            // skip
          }
        }
      }
      return null;
    };

    try {
      const lines = fs.readFileSync(transcriptPath, 'utf-8').split(/\r?\n/).filter(Boolean);
      const messages: TranscriptEntry[] = [];
      let pendingThought = '';

      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        try {
          let step = JSON.parse(lines[lineIdx]) as {
            step_index?: number;
            type?: string;
            content?: string;
            thinking?: string;
            tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
            created_at?: string;
            truncated_fields?: string[];
          };

          if (
            (step.type === 'USER_INPUT' || step.type === 'PLANNER_RESPONSE') &&
            Array.isArray(step.truncated_fields) &&
            step.truncated_fields.length > 0
          ) {
            const hydrated = getFullStep(lineIdx, step.step_index);
            if (hydrated) {
              const patched: typeof step = { ...step };
              if (step.truncated_fields.includes('content') && typeof hydrated.content === 'string') {
                patched.content = hydrated.content;
              }
              if (step.truncated_fields.includes('thinking') && typeof hydrated.thinking === 'string') {
                patched.thinking = hydrated.thinking;
              }
              if (step.truncated_fields.includes('tool_calls') && Array.isArray(hydrated.tool_calls)) {
                patched.tool_calls = hydrated.tool_calls as Array<{
                  name?: string;
                  args?: Record<string, unknown>;
                }>;
              }
              step = patched;
            }
          }

          if (step.type === 'USER_INPUT' && step.content) {
            const text = unwrapSynapseUserPrompt(step.content);
            if (!text) continue;
            messages.push({ role: 'user', text: stripEmoji(text), time: step.created_at });
            pendingThought = '';
          } else if (step.type === 'PLANNER_RESPONSE') {
            if (step.thinking) pendingThought += `${step.thinking.trim()}\n`;
            if (Array.isArray(step.tool_calls) && step.tool_calls.length > 0) {
              const summaryLines = step.tool_calls.map((t) => {
                const { displayName } = formatToolDisplayName(String(t.name || 'tool'), 'zh');
                const args = t.args || {};
                const detail = String(
                  args.toolSummary || args.CommandLine || args.Path || args.path || args.query || ''
                )
                  .replace(/^"|"$/g, '')
                  .replace(/\s+/g, ' ')
                  .trim()
                  .slice(0, 72);
                return detail ? `[工具] ${displayName} · ${detail}` : `[工具] ${displayName}`;
              });
              pendingThought += `${summaryLines.join('\n')}\n`;
            }
            if (step.content && step.content.trim()) {
              messages.push({
                role: 'assistant',
                text: stripEmoji(step.content),
                thinking: pendingThought.trim(),
                time: step.created_at,
              });
              pendingThought = '';
            }
          }
        } catch {
          // ignore corrupt JSONL line
        }
      }
      return messages;
    } catch {
      return [];
    }
  }

  async getWorkspaceLiveActivity(maxItems = 10): Promise<LiveActivityItem[]> {
    const { error, sessions } = await this.getConversations(60);
    if (error || !sessions) return [];

    const vaultPath = this.getVaultBasePath().replace(/\\/g, '/').replace(/\/+$/, '');
    const vaultLower = vaultPath.toLowerCase();
    const wsSessions = sessions.filter((item) => this.sessionBelongsToVault(item, vaultPath));

    const events: LiveActivityItem[] = [];
    for (const s of wsSessions.slice(0, 5)) {
      const brainDir = s._brainDir || path.join(this.getCandidateDataDirs()[0] || '', 'brain');
      const tp = path.join(brainDir, s.conversation_id, '.system_generated', 'logs', 'transcript.jsonl');
      if (!fs.existsSync(tp)) continue;
      try {
        const raw = fs.readFileSync(tp, 'utf-8');
        const lines = raw.split(/\r?\n/).filter(Boolean).slice(-60).reverse();
        for (const line of lines) {
          if (events.length >= maxItems) break;
          try {
            const step = JSON.parse(line) as {
              type?: string;
              created_at?: string;
              tool_calls?: Array<{ name?: string; args?: Record<string, unknown> }>;
            };
            if (step.type === 'PLANNER_RESPONSE' && Array.isArray(step.tool_calls)) {
              for (const tc of step.tool_calls) {
                if (events.length >= maxItems) break;
                const args = tc.args || {};
                const rawPath = String(args.Path || args.path || '').replace(/^"|"$/g, '');
                let vaultFilePath: string | null = null;
                if (rawPath) {
                  const norm = rawPath.replace(/\\/g, '/');
                  if (norm.startsWith('/') || /^[a-zA-Z]:\//.test(norm)) {
                    if (!norm.toLowerCase().startsWith(`${vaultLower}/`)) continue;
                  }
                  if (norm.toLowerCase().startsWith(`${vaultLower}/`)) {
                    const rel = norm.slice(vaultPath.length + 1);
                    if (this.workspace) {
                      try {
                        const hit = await this.workspace.getFileByPath(rel);
                        if (hit) vaultFilePath = hit.path;
                      } catch {
                        vaultFilePath = null;
                      }
                    } else if (fs.existsSync(path.join(vaultPath, rel))) {
                      vaultFilePath = rel;
                    }
                  }
                }
                const summary = String(args.toolSummary || args.CommandLine || rawPath || s.title || '')
                  .replace(/^"|"$/g, '')
                  .slice(0, 80);
                events.push({
                  tool: formatToolDisplayName(tc.name || 'tool', 'zh').displayName,
                  summary,
                  time: step.created_at,
                  vaultFilePath,
                });
              }
            }
          } catch {
            // skip
          }
        }
      } catch {
        // skip
      }
      if (events.length >= maxItems) break;
    }
    return events;
  }
}
