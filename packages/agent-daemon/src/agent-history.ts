import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ExternalAgentHistoryResponse,
  ExternalAgentProjectGroup,
  ExternalAgentSessionDigest,
  ExternalAgentSessionItem,
  ExternalHistoryAgentId,
} from '@synapse/shared-protocol';

const AGENT_LABELS: Record<ExternalHistoryAgentId, string> = {
  agy: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
  workbuddy: 'WorkBuddy',
};

const SECRET_TOKEN_RE = /\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{25,})\b/g;
const BEARER_RE = /(Bearer\s+)[A-Za-z0-9._-]{16,}/gi;

function stripXmlNoise(raw: string): string {
  const s = String(raw || '');
  // If wrapped in <USER_REQUEST>...</USER_REQUEST>, extract inner user intent directly
  const reqMatch = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (reqMatch && reqMatch[1]?.trim()) {
    return reqMatch[1].trim();
  }
  return s
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, ' ')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, ' ')
    .replace(/<\/?(USER_REQUEST|ADDITIONAL_METADATA|SYSTEM_MESSAGE|CONTEXT_SUMMARY)>/gi, ' ');
}

function sanitizeText(raw: string, maxLen = 400): string {
  const clean = stripXmlNoise(raw)
    .replace(SECRET_TOKEN_RE, '[REDACTED_KEY]')
    .replace(BEARER_RE, '$1[REDACTED]')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function sanitizeMultiline(raw: string, maxLen = 1200): string {
  const clean = stripXmlNoise(raw)
    .replace(SECRET_TOKEN_RE, '[REDACTED_KEY]')
    .replace(BEARER_RE, '$1[REDACTED]')
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        if (typeof rec.text === 'string') parts.push(rec.text);
        else if (typeof rec.content === 'string') parts.push(rec.content);
      }
    }
    return parts.join('\n');
  }
  if (content && typeof content === 'object') {
    const rec = content as Record<string, unknown>;
    if (typeof rec.text === 'string') return rec.text;
  }
  return '';
}

function isMeaningfulUserText(text: string): boolean {
  const t = text.trim();
  if (!t || t.length < 2) return false;
  if (/^<command-name>|^<local-command|^<system-reminder>|^<environment_context>|^\[COORDINATOR WAKEUP|^AGENTS\.md instructions/i.test(t)) {
    return false;
  }
  return true;
}

function deriveProjectName(projectPath: string): string {
  if (!projectPath) return '未绑定目录';
  const base = path.basename(projectPath.replace(/\/+$/, ''));
  return base || projectPath;
}

function readHeadAndTailLines(filePath: string, maxBytes = 64 * 1024): string[] {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return [];
    if (stat.size <= maxBytes * 2) {
      return fs.readFileSync(filePath, 'utf-8').split(/\r?\n/).filter(Boolean);
    }
    const fd = fs.openSync(filePath, 'r');
    try {
      const headBuf = Buffer.alloc(maxBytes);
      const tailBuf = Buffer.alloc(maxBytes);
      const headRead = fs.readSync(fd, headBuf, 0, maxBytes, 0);
      const tailPos = Math.max(0, stat.size - maxBytes);
      const tailRead = fs.readSync(fd, tailBuf, 0, maxBytes, tailPos);
      const headLines = headBuf.subarray(0, headRead).toString('utf-8').split(/\r?\n/).slice(0, -1);
      const tailLines = tailBuf.subarray(0, tailRead).toString('utf-8').split(/\r?\n/).slice(1);
      return [...headLines, ...tailLines].filter(Boolean);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

function listRecentFilesRecursive(
  rootDir: string,
  matchFile: (name: string) => boolean,
  maxDepth: number,
  maxFiles: number
): Array<{ filePath: string; mtimeMs: number }> {
  const found: Array<{ filePath: string; mtimeMs: number }> = [];
  if (!fs.existsSync(rootDir)) return found;

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === 'node_modules' || ent.name === '.git') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && matchFile(ent.name)) {
        try {
          const stat = fs.statSync(full);
          if (stat.size > 0) found.push({ filePath: full, mtimeMs: stat.mtimeMs });
        } catch {
          // skip
        }
      }
    }
  };
  walk(rootDir, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, maxFiles);
}

function scanClaudeSessions(home: string, maxItems = 45): ExternalAgentSessionItem[] {
  const projectsDir = path.join(home, '.claude', 'projects');
  const files = listRecentFilesRecursive(projectsDir, (n) => n.endsWith('.jsonl'), 2, maxItems);
  const out: ExternalAgentSessionItem[] = [];

  for (const { filePath, mtimeMs } of files) {
    const lines = readHeadAndTailLines(filePath);
    let cwd = '';
    let firstUser = '';
    let lastUser = '';
    let lastAssistant = '';
    let msgCount = 0;

    for (const line of lines) {
      try {
        const j = JSON.parse(line) as {
          type?: string;
          cwd?: string;
          message?: { role?: string; content?: unknown };
        };
        if (!cwd && typeof j.cwd === 'string' && j.cwd.trim()) cwd = j.cwd.trim();
        const role = j.message?.role || (j.type === 'user' || j.type === 'assistant' ? j.type : '');
        if (role === 'user' || role === 'assistant') {
          const txt = extractTextFromContent(j.message?.content);
          if (role === 'user' && isMeaningfulUserText(txt)) {
            msgCount += 1;
            if (!firstUser) firstUser = txt;
            lastUser = txt;
          } else if (role === 'assistant' && txt.trim()) {
            msgCount += 1;
            lastAssistant = txt;
          }
        }
      } catch {
        // ignore malformed jsonl line
      }
    }

    if (!firstUser && !lastUser) continue;
    const sessionId = path.basename(filePath, '.jsonl');
    const title = sanitizeText(firstUser || lastUser, 46);
    out.push({
      id: `claude:${sessionId}`,
      agentId: 'claude',
      agentName: AGENT_LABELS.claude,
      sessionId,
      title,
      projectPath: cwd,
      projectName: deriveProjectName(cwd),
      projectExists: Boolean(cwd && fs.existsSync(cwd)),
      updatedAt: new Date(mtimeMs).toISOString(),
      messageCount: msgCount,
      lastUserPrompt: sanitizeText(lastUser, 140),
      lastAssistantSummary: lastAssistant ? sanitizeText(lastAssistant, 160) : undefined,
      sourcePath: filePath,
    });
  }
  return out;
}

function querySqliteTsv(dbPath: string, sql: string, timeoutMs = 2400): string[] {
  if (!fs.existsSync(dbPath)) return [];
  const uri = `file:${dbPath.replace(/\?/g, '%3F').replace(/#/g, '%23')}?immutable=1`;
  try {
    const out = execFileSync(
      'sqlite3',
      ['-batch', '-list', '-noheader', '-separator', '\t', uri, sql],
      {
        encoding: 'utf-8',
        timeout: timeoutMs,
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
    return out.split(/\r?\n/).filter((l) => l.trim().length > 0);
  } catch {
    return [];
  }
}

function decodeWorkspaceUriToPath(rawJson: string): string {
  const s = String(rawJson || '').trim();
  if (!s) return '';
  let uris: string[] = [];
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) uris = arr.map((x) => String(x || ''));
    } catch {
      // ignore
    }
  } else {
    uris = [s];
  }
  for (const u of uris) {
    if (!u) continue;
    let p = u.trim();
    if (p.startsWith('file://')) {
      p = p.slice('file://'.length);
      try {
        p = decodeURIComponent(p);
      } catch {
        // keep raw
      }
    }
    if (p.startsWith('/') && !p.includes('/var/folders/') && !p.includes('/private/var/folders/')) {
      return p;
    }
  }
  return '';
}

function normalizeAnyTimestamp(raw: string | number | undefined, fallbackMs = Date.now()): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw > 1e14) return new Date(Math.floor(raw / 1e6)).toISOString();
    if (raw > 1e11) return new Date(raw).toISOString();
    if (raw > 1e8) return new Date(raw * 1000).toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 1e8) {
      return normalizeAnyTimestamp(num, fallbackMs);
    }
    const isoCandidate = raw.includes(' ') && !raw.includes('T') ? raw.replace(' ', 'T') : raw;
    const parsed = Date.parse(isoCandidate);
    if (Number.isFinite(parsed) && parsed > 0) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

function scanCodexSessions(home: string, maxItems = 350): ExternalAgentSessionItem[] {
  const out: ExternalAgentSessionItem[] = [];
  const seenIds = new Set<string>();

  // Primary source: ~/.codex/state_*.sqlite (contains full thread history with exact cwd & title)
  try {
    const codexDir = path.join(home, '.codex');
    if (fs.existsSync(codexDir)) {
      const stateDbs = fs
        .readdirSync(codexDir)
        .filter((f) => /^state_\d+\.sqlite$/i.test(f))
        .map((f) => {
          const full = path.join(codexDir, f);
          try {
            return { full, mtimeMs: fs.statSync(full).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter((x): x is { full: string; mtimeMs: number } => Boolean(x))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      if (stateDbs.length > 0) {
        const sql = `SELECT id, REPLACE(REPLACE(COALESCE(NULLIF(title,''), NULLIF(name,''), first_user_message, preview, ''), char(10), ' '), char(9), ' '), COALESCE(cwd, ''), COALESCE(updated_at_ms, updated_at, created_at, 0), COALESCE(rollout_path, '') FROM threads WHERE COALESCE(archived, 0) = 0 ORDER BY COALESCE(updated_at_ms, updated_at, created_at, 0) DESC LIMIT ${Math.max(1, maxItems)};`;
        for (const line of querySqliteTsv(stateDbs[0].full, sql, 2400)) {
          const [sid, rawTitle, rawCwd, tsRaw, rolloutPath] = line.split('\t');
          if (!sid || seenIds.has(sid)) continue;
          const cleanTitle = sanitizeText(rawTitle || '', 96);
          if (!cleanTitle || !isMeaningfulUserText(cleanTitle)) continue;
          seenIds.add(sid);
          const cwd = String(rawCwd || '').trim();
          out.push({
            id: `codex:${sid}`,
            agentId: 'codex',
            agentName: AGENT_LABELS.codex,
            sessionId: sid,
            title: cleanTitle,
            projectPath: cwd,
            projectName: deriveProjectName(cwd),
            projectExists: Boolean(cwd && fs.existsSync(cwd)),
            updatedAt: normalizeAnyTimestamp(tsRaw),
            messageCount: 1,
            lastUserPrompt: cleanTitle,
            sourcePath: rolloutPath || stateDbs[0].full,
          });
        }
      }
    }
  } catch {
    // fallback to jsonl below
  }

  const titleById = new Map<string, string>();
  const indexPath = path.join(home, '.codex', 'session_index.jsonl');
  if (fs.existsSync(indexPath)) {
    try {
      const lines = fs.readFileSync(indexPath, 'utf-8').split(/\r?\n/).filter(Boolean);
      for (const l of lines) {
        try {
          const j = JSON.parse(l) as { id?: string; thread_name?: string };
          if (j.id && j.thread_name) titleById.set(j.id, j.thread_name);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  const sessionsDir = path.join(home, '.codex', 'sessions');
  const files = listRecentFilesRecursive(sessionsDir, (n) => n.endsWith('.jsonl'), 4, 80);

  for (const { filePath, mtimeMs } of files) {
    if (out.length >= maxItems) break;
    const lines = readHeadAndTailLines(filePath, 16 * 1024);
    let sessionId = path.basename(filePath, '.jsonl');
    let cwd = '';
    let firstUser = '';
    let lastUser = '';
    let lastAssistant = '';
    let msgCount = 0;

    for (const line of lines) {
      try {
        const j = JSON.parse(line) as {
          type?: string;
          payload?: {
            id?: string;
            session_id?: string;
            cwd?: string;
            role?: string;
            content?: unknown;
          };
        };
        if (j.type === 'session_meta' && j.payload) {
          if (j.payload.id) sessionId = j.payload.id;
          else if (j.payload.session_id) sessionId = j.payload.session_id;
          if (j.payload.cwd) cwd = j.payload.cwd.trim();
        } else if (j.type === 'response_item' && j.payload) {
          const role = j.payload.role;
          const txt = extractTextFromContent(j.payload.content);
          if (role === 'user' && isMeaningfulUserText(txt)) {
            msgCount += 1;
            if (!firstUser) firstUser = txt;
            lastUser = txt;
          } else if (role === 'assistant' && txt.trim()) {
            msgCount += 1;
            lastAssistant = txt;
          }
        }
      } catch {
        // ignore
      }
    }

    if (seenIds.has(sessionId)) continue;
    const mappedTitle = titleById.get(sessionId);
    if (!mappedTitle && !firstUser && !lastUser) continue;
    seenIds.add(sessionId);
    const title = sanitizeText(mappedTitle || firstUser || lastUser, 96);
    out.push({
      id: `codex:${sessionId}`,
      agentId: 'codex',
      agentName: AGENT_LABELS.codex,
      sessionId,
      title,
      projectPath: cwd,
      projectName: deriveProjectName(cwd),
      projectExists: Boolean(cwd && fs.existsSync(cwd)),
      updatedAt: new Date(mtimeMs).toISOString(),
      messageCount: msgCount,
      lastUserPrompt: sanitizeText(lastUser || mappedTitle || '', 140),
      lastAssistantSummary: lastAssistant ? sanitizeText(lastAssistant, 160) : undefined,
      sourcePath: filePath,
    });
  }
  return out;
}

function scanWorkBuddySessions(home: string, maxItems = 45): ExternalAgentSessionItem[] {
  const wbDir = path.join(home, '.workbuddy');
  if (!fs.existsSync(wbDir)) return [];

  const sidebarMeta = new Map<string, { title?: string; projectPath?: string; updatedAt?: number }>();
  try {
    const settingsPath = path.join(wbDir, 'settings.json');
    if (fs.existsSync(settingsPath)) {
      const st = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as {
        claw?: { legacyOwnerUid?: string };
      };
      const uid = st.claw?.legacyOwnerUid;
      if (uid) {
        const snapPath = path.join(wbDir, uid, 'sidebar-list-snapshot.json');
        if (fs.existsSync(snapPath)) {
          const snap = JSON.parse(fs.readFileSync(snapPath, 'utf-8')) as {
            items?: Array<{
              id?: string;
              title?: string;
              updatedAt?: number;
              lastActivityAt?: number;
              space?: { name?: string };
            }>;
          };
          for (const it of snap.items || []) {
            if (!it.id) continue;
            sidebarMeta.set(it.id, {
              title: it.title,
              projectPath: it.space?.name,
              updatedAt: it.lastActivityAt || it.updatedAt,
            });
          }
        }
      }
    }
  } catch {
    // ignore snapshot parse issues
  }

  const projectsDir = path.join(wbDir, 'projects');
  const files = listRecentFilesRecursive(projectsDir, (n) => n.endsWith('.jsonl'), 2, maxItems);
  const out: ExternalAgentSessionItem[] = [];

  for (const { filePath, mtimeMs } of files) {
    const sessionId = path.basename(filePath, '.jsonl');
    const meta = sidebarMeta.get(sessionId);
    const lines = readHeadAndTailLines(filePath, 16 * 1024);
    let cwd = meta?.projectPath || '';
    let aiTitle = meta?.title || '';
    let firstUser = '';
    let lastUser = '';
    let lastAssistant = '';
    let msgCount = 0;

    for (const line of lines) {
      try {
        const j = JSON.parse(line) as {
          type?: string;
          cwd?: string;
          role?: string;
          title?: string;
          content?: unknown;
          message?: { role?: string; content?: unknown };
        };
        if (!cwd && typeof j.cwd === 'string' && j.cwd.trim()) cwd = j.cwd.trim();
        if (j.type === 'ai-title' && typeof j.title === 'string' && j.title.trim()) {
          aiTitle = j.title.trim();
        }
        const role = j.role || j.message?.role;
        if (j.type === 'message' || role === 'user' || role === 'assistant') {
          const txt = extractTextFromContent(j.content ?? j.message?.content);
          if (role === 'user' && isMeaningfulUserText(txt)) {
            msgCount += 1;
            if (!firstUser) firstUser = txt;
            lastUser = txt;
          } else if (role === 'assistant' && txt.trim()) {
            msgCount += 1;
            lastAssistant = txt;
          }
        }
      } catch {
        // ignore
      }
    }

    if (!aiTitle && !firstUser && !lastUser) continue;
    const title = sanitizeText(aiTitle || firstUser || lastUser, 46);
    out.push({
      id: `workbuddy:${sessionId}`,
      agentId: 'workbuddy',
      agentName: AGENT_LABELS.workbuddy,
      sessionId,
      title,
      projectPath: cwd,
      projectName: deriveProjectName(cwd),
      projectExists: Boolean(cwd && fs.existsSync(cwd)),
      updatedAt: new Date(meta?.updatedAt || mtimeMs).toISOString(),
      messageCount: msgCount,
      lastUserPrompt: sanitizeText(lastUser || aiTitle, 140),
      lastAssistantSummary: lastAssistant ? sanitizeText(lastAssistant, 160) : undefined,
      sourcePath: filePath,
    });
  }
  return out;
}

function scanAntigravitySessions(home: string, maxItems = 350): ExternalAgentSessionItem[] {
  const out: ExternalAgentSessionItem[] = [];
  const seenSid = new Set<string>();

  // Primary source: official Antigravity conversation_summaries.db (contains ALL top-level conversations & project URIs,
  // cleanly separating user conversations from nested subagents & ephemeral CLI worker invocations).
  const agyBaseDirs = [
    path.join(home, '.gemini', 'antigravity'),
    path.join(home, '.gemini', 'antigravity-cli'),
  ];
  for (const baseDir of agyBaseDirs) {
    const dbPath = path.join(baseDir, 'conversation_summaries.db');
    if (!fs.existsSync(dbPath)) continue;
    const sql = `SELECT cs.conversation_id, REPLACE(REPLACE(COALESCE(NULLIF(cs.title,''), NULLIF(fts.title,''), cs.preview, ''), char(10), ' '), char(9), ' '), COALESCE(cs.workspace_uris, ''), COALESCE(NULLIF(fts.project,''), NULLIF(fts.workspace,''), ''), COALESCE(cs.last_modified_time, ''), COALESCE(cs.step_count, 0) FROM conversation_summaries cs LEFT JOIN conversations_fts fts ON fts.conversation_id = cs.conversation_id AND fts.chunk_index = -1 WHERE COALESCE(cs.nesting_depth, 0) = 0 AND COALESCE(cs.parent_conversation_id, '') = '' AND COALESCE(cs.source, '') != 'CORTEX_TRAJECTORY_SOURCE_CLI' ORDER BY cs.last_modified_time DESC LIMIT ${Math.max(1, maxItems)};`;
    for (const line of querySqliteTsv(dbPath, sql, 2600)) {
      if (out.length >= maxItems) break;
      const [cid, rawTitle, wsUrisRaw, ftsProj, modTime, stepCountRaw] = line.split('\t');
      if (!cid || seenSid.has(cid)) continue;
      const cleanTitle = sanitizeText(rawTitle || '', 96);
      if (!cleanTitle || !isMeaningfulUserText(cleanTitle)) continue;
      seenSid.add(cid);
      const cwd = decodeWorkspaceUriToPath(wsUrisRaw || '');
      const projectName = cwd ? deriveProjectName(cwd) : String(ftsProj || '').trim() || '未绑定目录';
      const transcriptPath = path.join(baseDir, 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
      out.push({
        id: `agy:${cid}`,
        agentId: 'agy',
        agentName: AGENT_LABELS.agy,
        sessionId: cid,
        title: cleanTitle,
        projectPath: cwd,
        projectName,
        projectExists: Boolean(cwd && fs.existsSync(cwd)),
        updatedAt: normalizeAnyTimestamp(modTime),
        messageCount: Number(stepCountRaw) || 1,
        lastUserPrompt: cleanTitle,
        sourcePath: fs.existsSync(transcriptPath) ? transcriptPath : dbPath,
      });
    }
  }

  // Fallback for environments without conversation_summaries.db (e.g. older installs or synthetic tests)
  if (out.length > 0) return out;

  const roots = [
    path.join(home, '.gemini', 'antigravity', 'brain'),
    path.join(home, '.gemini', 'antigravity-cli', 'brain'),
  ];
  const candidateLogs: Array<{ filePath: string; sessionId: string; mtimeMs: number }> = [];

  for (const brainDir of roots) {
    if (!fs.existsSync(brainDir)) continue;
    try {
      const dirs = fs.readdirSync(brainDir, { withFileTypes: true });
      for (const d of dirs) {
        if (!d.isDirectory() || d.name.startsWith('.')) continue;
        const logPath = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
        if (fs.existsSync(logPath)) {
          try {
            const st = fs.statSync(logPath);
            if (st.size > 0) {
              candidateLogs.push({ filePath: logPath, sessionId: d.name, mtimeMs: st.mtimeMs });
            }
          } catch {
            // skip
          }
        }
      }
    } catch {
      // skip
    }
  }

  candidateLogs.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const item of candidateLogs.slice(0, maxItems)) {
    if (seenSid.has(item.sessionId)) continue;
    seenSid.add(item.sessionId);
    const lines = readHeadAndTailLines(item.filePath);
    let cwd = '';
    let firstUser = '';
    let lastUser = '';
    let lastAssistant = '';
    let msgCount = 0;

    for (const line of lines) {
      try {
        const j = JSON.parse(line) as {
          type?: string;
          content?: string;
          tool_calls?: Array<{ arguments?: Record<string, unknown> }>;
        };
        if (!cwd && Array.isArray(j.tool_calls)) {
          for (const tc of j.tool_calls) {
            const args = tc?.arguments || {};
            const p = String(args.cwd || args.Path || args.path || '').trim();
            if (p.startsWith('/') && !p.includes('/.gemini/')) {
              const dir = fs.existsSync(p) && fs.statSync(p).isFile() ? path.dirname(p) : p;
              if (fs.existsSync(dir)) {
                cwd = dir;
                break;
              }
            }
          }
        }
        if (j.type === 'USER_INPUT' && typeof j.content === 'string' && isMeaningfulUserText(j.content)) {
          msgCount += 1;
          if (!firstUser) firstUser = j.content;
          lastUser = j.content;
        } else if (j.type === 'PLANNER_RESPONSE' && typeof j.content === 'string' && j.content.trim()) {
          msgCount += 1;
          lastAssistant = j.content;
        }
      } catch {
        // ignore
      }
    }

    if (!firstUser && !lastUser) continue;
    const title = sanitizeText(firstUser || lastUser, 96);
    out.push({
      id: `agy:${item.sessionId}`,
      agentId: 'agy',
      agentName: AGENT_LABELS.agy,
      sessionId: item.sessionId,
      title,
      projectPath: cwd,
      projectName: deriveProjectName(cwd),
      projectExists: Boolean(cwd && fs.existsSync(cwd)),
      updatedAt: new Date(item.mtimeMs).toISOString(),
      messageCount: msgCount,
      lastUserPrompt: sanitizeText(lastUser, 140),
      lastAssistantSummary: lastAssistant ? sanitizeText(lastAssistant, 160) : undefined,
      sourcePath: item.filePath,
    });
  }

  return out;
}

interface HistoryCacheEntry {
  scannedAt: string;
  mtimeMs: number;
  sessions: ExternalAgentSessionItem[];
}

let historyCache: HistoryCacheEntry | null = null;
const HISTORY_CACHE_TTL_MS = 60_000;

export function scanExternalAgentHistory(options: {
  homeDir?: string;
  refresh?: boolean;
  agentFilter?: string;
  projectFilter?: string;
  q?: string;
  limit?: number;
  isPathHidden?: (absPath: string) => boolean;
  registeredWorkspaces?: Array<{ id: string; basePath: string }>;
} = {}): ExternalAgentHistoryResponse {
  const home = options.homeDir || os.homedir();
  const useCache = !options.homeDir;
  let allSessions: ExternalAgentSessionItem[];
  let scannedAt: string;

  if (
    useCache &&
    !options.refresh &&
    historyCache &&
    Date.now() - historyCache.mtimeMs < HISTORY_CACHE_TTL_MS
  ) {
    allSessions = historyCache.sessions;
    scannedAt = historyCache.scannedAt;
  } else {
    allSessions = [
      ...scanAntigravitySessions(home, 350),
      ...scanClaudeSessions(home, 200),
      ...scanCodexSessions(home, 350),
      ...scanWorkBuddySessions(home, 250),
    ].sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
    scannedAt = new Date().toISOString();
    if (useCache) {
      historyCache = { scannedAt, mtimeMs: Date.now(), sessions: allSessions };
    }
  }

  // Respect Privacy Vault: exclude sessions belonging to hidden/locked private workspaces
  const visibleSessions = allSessions.filter((s) => {
    if (s.projectPath && options.isPathHidden?.(s.projectPath)) return false;
    return true;
  });

  // Compute agent counts
  const agentCounts = new Map<ExternalHistoryAgentId, number>();
  for (const s of visibleSessions) {
    agentCounts.set(s.agentId, (agentCounts.get(s.agentId) || 0) + 1);
  }
  const agents: Array<{ agentId: ExternalHistoryAgentId; agentName: string; count: number }> = (
    ['agy', 'claude', 'codex', 'workbuddy'] as ExternalHistoryAgentId[]
  )
    .map((id) => ({ agentId: id, agentName: AGENT_LABELS[id], count: agentCounts.get(id) || 0 }))
    .filter((a) => a.count > 0);

  // Build project groups from agent-filtered list
  const agentFilter = (options.agentFilter || '').trim().toLowerCase();
  const byAgent =
    agentFilter && agentFilter !== 'all'
      ? visibleSessions.filter((s) => s.agentId === agentFilter)
      : visibleSessions;

  const wsByPath = new Map<string, string>();
  for (const ws of options.registeredWorkspaces || []) {
    if (ws.basePath) wsByPath.set(path.resolve(ws.basePath), ws.id);
  }

  const projectMap = new Map<string, ExternalAgentProjectGroup>();
  for (const s of byAgent) {
    if (!s.projectPath) continue;
    const norm = path.resolve(s.projectPath);
    const cur = projectMap.get(norm);
    if (!cur) {
      projectMap.set(norm, {
        projectPath: norm,
        projectName: s.projectName,
        projectExists: s.projectExists,
        agentIds: [s.agentId],
        sessionCount: 1,
        latestUpdatedAt: s.updatedAt,
        registeredWorkspaceId: wsByPath.get(norm),
      });
    } else {
      cur.sessionCount += 1;
      if (!cur.agentIds.includes(s.agentId)) cur.agentIds.push(s.agentId);
      if (new Date(s.updatedAt).getTime() > new Date(cur.latestUpdatedAt).getTime()) {
        cur.latestUpdatedAt = s.updatedAt;
      }
    }
  }
  const projects = Array.from(projectMap.values())
    .sort((a, b) => new Date(b.latestUpdatedAt).getTime() - new Date(a.latestUpdatedAt).getTime())
    .slice(0, 60);

  let matched = byAgent;
  const projectFilter = (options.projectFilter || '').trim();
  if (projectFilter && projectFilter !== 'all') {
    const normFilter = path.resolve(projectFilter);
    matched = matched.filter((s) => s.projectPath && path.resolve(s.projectPath) === normFilter);
  }
  const q = (options.q || '').trim().toLowerCase();
  if (q) {
    const terms = q.split(/\s+/).filter(Boolean);
    matched = matched.filter((s) => {
      const hay = `${s.title} ${s.projectName} ${s.projectPath} ${s.lastUserPrompt || ''} ${s.agentName}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }

  const limit = Math.max(1, Math.min(2000, options.limit ?? 60));
  return {
    scannedAt,
    totalSessions: matched.length,
    agents,
    projects,
    sessions: matched.slice(0, limit),
  };
}

/**
 * Extract a clean, secret-redacted handoff digest from a selected external agent session
 * so a newly assembled VeloSwarm Multi-Agent Fleet can continue seamlessly.
 */
export function buildExternalSessionDigest(item: ExternalAgentSessionItem): ExternalAgentSessionDigest {
  const turns: Array<{ role: 'user' | 'assistant'; text: string; timestamp?: string }> = [];
  if (item.sourcePath && fs.existsSync(item.sourcePath)) {
    const lines = readHeadAndTailLines(item.sourcePath, 96 * 1024);
    for (const line of lines) {
      try {
        const j = JSON.parse(line) as Record<string, unknown>;
        if (item.agentId === 'agy') {
          if (j.type === 'USER_INPUT' && typeof j.content === 'string' && isMeaningfulUserText(j.content)) {
            turns.push({ role: 'user', text: sanitizeMultiline(j.content, 500), timestamp: String(j.created_at || '') || undefined });
          } else if (j.type === 'PLANNER_RESPONSE' && typeof j.content === 'string' && j.content.trim()) {
            turns.push({ role: 'assistant', text: sanitizeMultiline(j.content, 700), timestamp: String(j.created_at || '') || undefined });
          }
        } else if (item.agentId === 'codex') {
          const payload = j.payload as { role?: string; content?: unknown } | undefined;
          if (j.type === 'response_item' && payload && (payload.role === 'user' || payload.role === 'assistant')) {
            const txt = extractTextFromContent(payload.content);
            if (payload.role === 'user' && isMeaningfulUserText(txt)) {
              turns.push({ role: 'user', text: sanitizeMultiline(txt, 500) });
            } else if (payload.role === 'assistant' && txt.trim()) {
              turns.push({ role: 'assistant', text: sanitizeMultiline(txt, 700) });
            }
          }
        } else {
          // Claude Code & WorkBuddy JSONL
          const msg = j.message as { role?: string; content?: unknown } | undefined;
          const role = String(j.role || msg?.role || (j.type === 'user' || j.type === 'assistant' ? j.type : ''));
          if (role === 'user' || role === 'assistant') {
            const txt = extractTextFromContent(j.content ?? msg?.content);
            if (role === 'user' && isMeaningfulUserText(txt)) {
              turns.push({ role: 'user', text: sanitizeMultiline(txt, 500) });
            } else if (role === 'assistant' && txt.trim()) {
              turns.push({ role: 'assistant', text: sanitizeMultiline(txt, 700) });
            }
          }
        }
      } catch {
        // ignore malformed line
      }
    }
  }

  const recentTurns = turns.slice(-6);
  const firstUser = turns.find((t) => t.role === 'user')?.text || item.title;
  const latestUser = [...recentTurns].reverse().find((t) => t.role === 'user')?.text || item.lastUserPrompt || item.title;
  const latestAssistant =
    [...recentTurns].reverse().find((t) => t.role === 'assistant')?.text || item.lastAssistantSummary || '';

  const handoffLines = [
    `【跨 Agent 历史任务交接摘要】`,
    `- 来源引擎：${item.agentName}（会话 ${item.sessionId.slice(0, 12)}）`,
    `- 项目目录：${item.projectPath || '未指定'}`,
    `- 原始诉求：${sanitizeText(firstUser, 220)}`,
    latestUser !== firstUser ? `- 最近指令：${sanitizeText(latestUser, 220)}` : '',
    latestAssistant ? `- 上一轮已达成进展/结论：\n${sanitizeMultiline(latestAssistant, 700)}` : '',
    recentTurns.length > 2
      ? `- 最近对话轨迹摘录：\n${recentTurns
          .slice(-4)
          .map((t) => `  [${t.role === 'user' ? '用户' : item.agentName}] ${sanitizeText(t.text, 180)}`)
          .join('\n')}`
      : '',
  ].filter(Boolean);

  const cleanTitle = sanitizeText(item.title, 18);
  return {
    item,
    recentTurns,
    handoffSummary: handoffLines.join('\n'),
    suggestedTitle: `续跑 · ${cleanTitle}`,
    suggestedObjective: `接续 ${item.agentName} 在「${item.projectName}」中的历史进度继续推进并完成最终交付：${sanitizeText(
      latestUser,
      160
    )}`,
  };
}
