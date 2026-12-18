import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type {
  ScannedAgentTaskItem,
  ScannedDocumentItem,
  ScannedHostAgent,
  ScannedPendingFleetItem,
  ScannedProjectItem,
  ScannedProjectKind,
  WorkScanAiSummary,
  WorkScanReport,
  WorkTaskGroup,
} from '@synapse/shared-protocol';

export interface ScanLocalActiveWorkOptions {
  /** Already registered VeloSwarm workspaces */
  registeredWorkspaces: Array<{ id: string; name: string; basePath: string; kind?: string }>;
  /** Step 1: Installed & alive local Agents */
  hostAgents?: ScannedHostAgent[];
  /** Step 2: Real tasks scanned inside local Agents */
  agentTasks?: ScannedAgentTaskItem[];
  /** Saved user folder groups */
  groups?: WorkTaskGroup[];
  /** Pending / unfinished fleet runs across registered workspaces */
  pendingFleets?: ScannedPendingFleetItem[];
  /** AI discovery summary */
  aiSummary?: WorkScanAiSummary;
  /** Optional override for home dir (used by tests) */
  homeDir?: string;
  /** Optional extra scan root directories (used by tests) */
  extraRoots?: string[];
  /** Max projects returned (default 24) */
  maxProjects?: number;
  /** Max recent documents returned (default 20) */
  maxDocuments?: number;
  /** Document recency window in days (default 14) */
  recentDays?: number;
}

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.obsidian',
  '.vscode',
  '.idea',
  '.next',
  '.nuxt',
  'dist',
  'build',
  'out',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  'Library',
  'Applications',
  '.Trash',
  '.cache',
  '.npm',
  '.pnpm-store',
  'work',
  '_synapse_bridge',
]);

const DOC_EXTENSIONS = new Set(['.md', '.docx', '.pptx', '.xlsx', '.pdf', '.csv']);

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function stableProjectId(absPath: string): string {
  return `proj_${crypto.createHash('sha1').update(absPath).digest('hex').slice(0, 10)}`;
}

function isDirSafe(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFileSafe(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function readObsidianVaultPaths(homeDir: string): string[] {
  const candidates = [
    path.join(homeDir, 'Library', 'Application Support', 'obsidian', 'obsidian.json'),
    path.join(homeDir, '.config', 'obsidian', 'obsidian.json'),
  ];
  const out: string[] = [];
  for (const cfg of candidates) {
    if (!isFileSafe(cfg)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(cfg, 'utf-8')) as {
        vaults?: Record<string, { path?: string }>;
      };
      for (const v of Object.values(raw.vaults || {})) {
        if (v?.path && isDirSafe(v.path)) {
          out.push(v.path);
        }
      }
    } catch {
      // ignore malformed obsidian.json
    }
  }
  return out;
}

function readLocalAiRecentCwds(homeDir: string): string[] {
  const out: string[] = [];
  // Read recent project cwds from local Codex sqlite (read-only) if sqlite3 CLI exists
  const codexDb = path.join(homeDir, '.codex', 'state_5.sqlite');
  if (isFileSafe(codexDb)) {
    try {
      const stdout = execFileSync(
        'sqlite3',
        ['-readonly', codexDb, 'SELECT DISTINCT cwd FROM threads WHERE cwd IS NOT NULL ORDER BY updated_at DESC LIMIT 20;'],
        { encoding: 'utf-8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }
      );
      for (const line of stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed && isDirSafe(trimmed)) {
          out.push(trimmed);
        }
      }
    } catch {
      // sqlite3 unavailable or locked — non-fatal
    }
  }
  return out;
}

function inspectGitRepo(dirPath: string): {
  branch?: string;
  dirtyCount: number;
  dirtySamples: string[];
  lastCommitSubject?: string;
  lastCommitMs?: number;
} {
  let branch: string | undefined;
  let dirtyCount = 0;
  const dirtySamples: string[] = [];
  let lastCommitSubject: string | undefined;
  let lastCommitMs: number | undefined;

  try {
    const out = execFileSync('git', ['-C', dirPath, 'status', '--porcelain=v1', '-b'], {
      encoding: 'utf-8',
      timeout: 1200,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = out.split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      if (line.startsWith('## ')) {
        const b = line.slice(3).split('...')[0].trim();
        if (b && !b.startsWith('No commits')) branch = b;
      } else {
        dirtyCount += 1;
        if (dirtySamples.length < 4) {
          dirtySamples.push(line.slice(3).trim());
        }
      }
    }
  } catch {
    // non-fatal
  }

  try {
    const logOut = execFileSync('git', ['-C', dirPath, 'log', '-1', '--format=%ct\t%s'], {
      encoding: 'utf-8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (logOut) {
      const [tsStr, ...rest] = logOut.split('\t');
      const sec = Number(tsStr);
      if (Number.isFinite(sec) && sec > 0) {
        lastCommitMs = sec * 1000;
      }
      const subj = rest.join('\t').trim();
      if (subj) lastCommitSubject = subj.slice(0, 96);
    }
  } catch {
    // repo may have no commits yet
  }

  return { branch, dirtyCount, dirtySamples, lastCommitSubject, lastCommitMs };
}

function latestDirMtimeMs(dirPath: string): number {
  let latest = 0;
  try {
    const st = fs.statSync(dirPath);
    latest = Math.max(latest, st.mtimeMs);
    const entries = fs.readdirSync(dirPath, { withFileTypes: true }).slice(0, 40);
    for (const entry of entries) {
      if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) continue;
      try {
        const est = fs.statSync(path.join(dirPath, entry.name));
        if (est.mtimeMs > latest) latest = est.mtimeMs;
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return latest || Date.now();
}

function scanRecentDocsInDir(
  rootDir: string,
  cutoffMs: number,
  workspaceId: string | undefined,
  out: ScannedDocumentItem[],
  maxDepth = 2,
  maxFilesPerRoot = 12
): void {
  let foundHere = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || foundHere >= maxFilesPerRoot) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (foundHere >= maxFilesPerRoot) break;
      if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!DOC_EXTENSIONS.has(ext)) continue;
      if (entry.name.toLowerCase() === 'readme.md' || entry.name.toLowerCase() === 'license.md') continue;
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs < cutoffMs || st.size === 0 || st.size > 80 * 1024 * 1024) continue;
        const parentDir = path.dirname(full);
        out.push({
          path: full,
          name: entry.name,
          ext: ext.slice(1),
          parentDir,
          parentName: path.basename(parentDir),
          modifiedAt: new Date(st.mtimeMs).toISOString(),
          sizeBytes: st.size,
          workspaceId,
        });
        foundHere += 1;
      } catch {
        // ignore unreadable file
      }
    }
  };
  walk(rootDir, 0);
}

/**
 * Scan the local host for genuinely active work in progress:
 * - Git repositories (with live branch, dirty file count, latest commit)
 * - Obsidian vaults & registered workspaces + sibling project directories
 * - Recently modified working documents (.md/.docx/.pptx/.xlsx/.pdf/.csv)
 * - Unfinished VeloSwarm fleet campaigns & local AI agent summary
 *
 * Strictly local read-only, zero hardcoded personal paths, bounded I/O.
 */
export function scanLocalActiveWork(options: ScanLocalActiveWorkOptions): WorkScanReport {
  const startedAt = Date.now();
  const homeDir = options.homeDir || os.homedir();
  const maxProjects = options.maxProjects ?? 24;
  const maxDocuments = options.maxDocuments ?? 20;
  const recentDays = options.recentDays ?? 14;
  const cutoffMs = Date.now() - recentDays * 24 * 60 * 60 * 1000;

  const registeredByReal = new Map<string, { id: string; name: string; basePath: string; kind?: string }>();
  for (const w of options.registeredWorkspaces || []) {
    if (!w.basePath || !isDirSafe(w.basePath)) continue;
    registeredByReal.set(safeRealpath(w.basePath), w);
  }

  interface CandidateProject {
    absPath: string;
    realPath: string;
    discoveredFrom: ScannedProjectItem['discoveredFrom'];
    preferredKind?: ScannedProjectKind;
  }

  const candidateMap = new Map<string, CandidateProject>();
  const addCandidate = (
    p: string,
    discoveredFrom: ScannedProjectItem['discoveredFrom'],
    preferredKind?: ScannedProjectKind
  ) => {
    if (!p || !isDirSafe(p)) return;
    const realPath = safeRealpath(p);
    // Skip home root or filesystem root
    if (realPath === '/' || realPath === safeRealpath(homeDir)) return;
    if (!candidateMap.has(realPath)) {
      candidateMap.set(realPath, { absPath: p, realPath, discoveredFrom, preferredKind });
    }
  };

  // 1. Registered workspaces + their sibling project directories (discovers real dev folders with zero hardcoded paths!)
  const siblingRoots = new Set<string>();
  for (const w of options.registeredWorkspaces || []) {
    if (!w.basePath || !isDirSafe(w.basePath)) continue;
    addCandidate(w.basePath, 'registered', w.kind === 'obsidian-vault' ? 'obsidian' : undefined);
    const parent = path.dirname(w.basePath);
    if (parent && parent !== '/' && parent !== homeDir && isDirSafe(parent)) {
      siblingRoots.add(parent);
    }
  }

  for (const root of siblingRoots) {
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true }).slice(0, 40);
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.') || IGNORED_DIRS.has(e.name)) continue;
        const full = path.join(root, e.name);
        if (
          isDirSafe(path.join(full, '.git')) ||
          isFileSafe(path.join(full, '.git')) ||
          isDirSafe(path.join(full, '.obsidian')) ||
          isFileSafe(path.join(full, 'package.json')) ||
          isFileSafe(path.join(full, 'pyproject.toml')) ||
          isFileSafe(path.join(full, 'Cargo.toml')) ||
          isFileSafe(path.join(full, 'go.mod'))
        ) {
          addCandidate(full, 'sibling');
        }
      }
    } catch {
      // ignore permission errors
    }
  }

  // 2. Obsidian vaults from official obsidian.json
  for (const vp of readObsidianVaultPaths(homeDir)) {
    addCandidate(vp, 'obsidian', 'obsidian');
  }

  // 3. Recent cwds from local AI CLI history (Codex sqlite, read-only)
  for (const cwd of readLocalAiRecentCwds(homeDir)) {
    addCandidate(cwd, 'ai-history');
  }

  // 4. Standard user code/project directories + optional extraRoots
  const stdRoots = [
    ...(options.extraRoots || []),
    path.join(homeDir, 'Projects'),
    path.join(homeDir, 'Developer'),
    path.join(homeDir, 'Code'),
    path.join(homeDir, 'Workspace'),
    path.join(homeDir, 'Desktop'),
  ];
  for (const root of stdRoots) {
    if (!isDirSafe(root)) continue;
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true }).slice(0, 35);
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.') || IGNORED_DIRS.has(e.name)) continue;
        const full = path.join(root, e.name);
        if (
          isDirSafe(path.join(full, '.git')) ||
          isFileSafe(path.join(full, '.git')) ||
          isDirSafe(path.join(full, '.obsidian')) ||
          isFileSafe(path.join(full, 'package.json')) ||
          isFileSafe(path.join(full, 'Cargo.toml')) ||
          isFileSafe(path.join(full, 'pyproject.toml'))
        ) {
          addCandidate(full, 'user-dir');
        }
      }
    } catch {
      // ignore
    }
  }

  // Inspect each candidate project (real Git status / commit / mtime)
  const projects: ScannedProjectItem[] = [];
  for (const cand of candidateMap.values()) {
    const reg = registeredByReal.get(cand.realPath);
    const hasGit = isDirSafe(path.join(cand.absPath, '.git')) || isFileSafe(path.join(cand.absPath, '.git'));
    const hasObsidian = isDirSafe(path.join(cand.absPath, '.obsidian'));
    const kind: ScannedProjectKind = hasGit
      ? 'git'
      : hasObsidian || cand.preferredKind === 'obsidian'
        ? 'obsidian'
        : 'folder';

    let branch: string | undefined;
    let dirtyCount = 0;
    let dirtySamples: string[] | undefined;
    let lastCommitSubject: string | undefined;
    let activityMs = latestDirMtimeMs(cand.absPath);

    if (hasGit) {
      const git = inspectGitRepo(cand.absPath);
      branch = git.branch;
      dirtyCount = git.dirtyCount;
      if (git.dirtySamples.length > 0) dirtySamples = git.dirtySamples;
      lastCommitSubject = git.lastCommitSubject;
      if (git.lastCommitMs && git.lastCommitMs > activityMs) {
        activityMs = git.lastCommitMs;
      }
    }

    projects.push({
      id: stableProjectId(cand.realPath),
      name: reg?.name || path.basename(cand.absPath),
      path: cand.absPath,
      kind,
      branch,
      dirtyCount,
      dirtySamples,
      lastCommitSubject,
      lastActivityAt: new Date(activityMs).toISOString(),
      alreadyManaged: Boolean(reg),
      workspaceId: reg?.id,
      discoveredFrom: cand.discoveredFrom,
    });
  }

  // Sort projects: dirty Git repos first, then most recently active
  projects.sort((a, b) => {
    const dirtyDiff = (b.dirtyCount > 0 ? 1 : 0) - (a.dirtyCount > 0 ? 1 : 0);
    if (dirtyDiff !== 0) return dirtyDiff;
    return Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt);
  });

  // Scan recent working documents across registered workspaces + Desktop + Documents
  const docResults: ScannedDocumentItem[] = [];
  const docRootsSeen = new Set<string>();
  const addDocRoot = (dir: string, wsId?: string, maxDepth = 2) => {
    if (!dir || !isDirSafe(dir)) return;
    const real = safeRealpath(dir);
    if (docRootsSeen.has(real)) return;
    docRootsSeen.add(real);
    scanRecentDocsInDir(dir, cutoffMs, wsId, docResults, maxDepth, 10);
  };

  for (const w of options.registeredWorkspaces || []) {
    addDocRoot(w.basePath, w.id, 2);
  }
  addDocRoot(path.join(homeDir, 'Desktop'), undefined, 2);
  addDocRoot(path.join(homeDir, 'Documents'), undefined, 1);

  const uniqueDocs = new Map<string, ScannedDocumentItem>();
  for (const d of docResults) {
    const key = safeRealpath(d.path);
    if (!uniqueDocs.has(key)) uniqueDocs.set(key, d);
  }
  const documents = Array.from(uniqueDocs.values())
    .sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt))
    .slice(0, maxDocuments);

  const suggestedNewParentDir =
    Array.from(siblingRoots)[0] ||
    (isDirSafe(path.join(homeDir, 'Projects'))
      ? path.join(homeDir, 'Projects')
      : path.join(homeDir, 'Desktop'));

  return {
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    hostAgents: options.hostAgents || [],
    agentTasks: options.agentTasks || [],
    groups: options.groups || [],
    projects: projects.slice(0, maxProjects),
    documents,
    pendingFleets: (options.pendingFleets || []).sort(
      (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    ),
    aiSummary: options.aiSummary || { cliReady: 0, apiReady: 0, totalModels: 0, topNames: [] },
    suggestedNewParentDir,
  };
}

/**
 * Detect which local Agent apps/processes are currently running on this host.
 * Works safely without special permissions; offline agents are still scanned from disk.
 */
export function detectRunningHostAgents(): Set<string> {
  const running = new Set<string>(['veloswarm']);
  if (process.platform === 'win32') return running;
  try {
    const out = execFileSync('ps', ['-Ao', 'comm'], {
      encoding: 'utf-8',
      timeout: 1200,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const rawLine of out.split(/\r?\n/)) {
      const line = rawLine.trim().toLowerCase();
      if (!line) continue;
      const base = path.basename(line);
      if (line.includes('/antigravity.app/') || base === 'agy') running.add('agy');
      if (line.includes('/claude.app/') || base === 'claude') running.add('claude');
      if (line.includes('/codex.app/') || base === 'codex') running.add('codex');
      if (line.includes('/workbuddy.app/') || base === 'workbuddy') running.add('workbuddy');
      if (line.includes('/codebuddy.app/') || base === 'codebuddy') running.add('codebuddy');
      if (line.includes('/opencode.app/') || base === 'opencode') running.add('opencode');
      if (line.includes('/cursor.app/')) running.add('cursor');
      if (line.includes('/windsurf.app/')) running.add('windsurf');
      if (line.includes('/teleagent.app/') || line.includes('/teleagent desktop.app/') || base === 'teleagent') {
        running.add('teleagent');
      }
      if (line.includes('/zcode.app/') || base === 'zcode') running.add('zcode');
      if (line.includes('/qclaw.app/') || base === 'qclaw') running.add('qclaw');
      if (line.includes('/dsh.app/') || base === 'dsh') running.add('dsh');
      if (line.includes('/doubao.app/')) running.add('doubao');
    }
  } catch {
    // non-fatal
  }
  return running;
}

/**
 * Check standard application install directories & PATH for known desktop/CLI agents
 * so we can accurately tell installed-but-closed apps apart from uninstalled residual history (e.g. DSH).
 */
export function detectInstalledExtraHostAgents(homeDir = os.homedir()): Set<string> {
  const installed = new Set<string>();
  const appDirs = ['/Applications', path.join(homeDir, 'Applications')];
  const appChecks: Array<[string, string[]]> = [
    ['agy', ['Antigravity.app']],
    ['workbuddy', ['WorkBuddy.app']],
    ['codebuddy', ['CodeBuddy.app']],
    ['teleagent', ['TeleAgent.app', 'TeleAgent Desktop.app']],
    ['zcode', ['ZCode.app', 'Zcode.app']],
    ['qclaw', ['QClaw.app']],
    ['dsh', ['DSH.app', 'Dsh.app']],
    ['cursor', ['Cursor.app']],
    ['windsurf', ['Windsurf.app']],
    ['trae', ['Trae.app']],
    ['opencode', ['OpenCode.app']],
    ['doubao', ['Doubao.app', '豆包.app']],
  ];
  for (const [id, names] of appChecks) {
    for (const dir of appDirs) {
      if (names.some((n) => isDirSafe(path.join(dir, n)))) {
        installed.add(id);
        break;
      }
    }
  }
  const binDirs = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, '.opencode', 'bin'),
    path.join(homeDir, '.zcode', 'bin'),
  ];
  const binChecks: Array<[string, string]> = [
    ['dsh', 'dsh'],
    ['zcode', 'zcode'],
    ['teleagent', 'teleagent'],
    ['qclaw', 'qclaw'],
    ['codebuddy', 'codebuddy'],
    ['opencode', 'opencode'],
  ];
  for (const [id, bin] of binChecks) {
    if (binDirs.some((d) => isFileSafe(path.join(d, bin)))) {
      installed.add(id);
    }
  }
  return installed;
}

function normalizeEpochToIso(raw: unknown, fallbackMs: number): string {
  const num = Number(raw);
  if (Number.isFinite(num) && num > 1e11) return new Date(num).toISOString();
  if (Number.isFinite(num) && num > 1e8) return new Date(num * 1000).toISOString();
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

function querySqliteImmutableTsv(dbPath: string, sql: string, timeoutMs = 1800): string[] {
  if (!isFileSafe(dbPath)) return [];
  const uri = `file:${dbPath.replace(/\?/g, '%3F').replace(/#/g, '%23')}?immutable=1`;
  try {
    const stdout = execFileSync(
      'sqlite3',
      ['-batch', '-list', '-noheader', '-separator', '\t', uri, sql],
      {
        encoding: 'utf-8',
        timeout: timeoutMs,
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
    return stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
  } catch {
    return [];
  }
}

/**
 * Read OpenCode offline sessions from ~/.local/share/opencode/opencode.db (read-only),
 * even when OpenCode is not currently running.
 */
export function scanOpenCodeOfflineSessions(homeDir = os.homedir(), maxItems = 25): ScannedAgentTaskItem[] {
  const dbPath = path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db');
  const sql = `SELECT id, REPLACE(REPLACE(COALESCE(title,''), char(10), ' '), char(9), ' '), COALESCE(directory,''), COALESCE(time_updated,0) FROM session WHERE COALESCE(title,'') != '' ORDER BY time_updated DESC LIMIT ${Math.max(1, maxItems)};`;
  const lines = querySqliteImmutableTsv(dbPath, sql, 1500);
  const out: ScannedAgentTaskItem[] = [];
  for (const line of lines) {
    const [sid, rawTitle, rawDir, tsRaw] = line.split('\t');
    if (!sid) continue;
    const title = String(rawTitle || '').trim();
    if (!title || /^New session - \d{4}-\d{2}-\d{2}T/i.test(title)) continue;
    const projectPath = String(rawDir || '').trim();
    const projectExists = Boolean(projectPath && projectPath !== '/' && isDirSafe(projectPath));
    out.push({
      id: `ext:opencode:${sid}`,
      agentId: 'opencode',
      agentName: 'OpenCode',
      title: title.slice(0, 120),
      projectName: projectExists ? path.basename(projectPath) : '未绑定目录',
      projectPath: projectExists ? projectPath : '',
      projectExists,
      lastRunAt: normalizeEpochToIso(tsRaw, Date.now()),
      kind: 'external-session',
      adopted: false,
    });
  }
  return out;
}

/**
 * Read DSH offline/residual sessions from ~/.dsh/storages/session_projcache/sessions/*.json
 * (works even after DSH is uninstalled while residual task history remains on disk).
 */
export function scanDshOfflineSessions(homeDir = os.homedir(), maxItems = 40): ScannedAgentTaskItem[] {
  const sessionsDir = path.join(homeDir, '.dsh', 'storages', 'session_projcache', 'sessions');
  if (!isDirSafe(sessionsDir)) return [];
  try {
    const files = fs
      .readdirSync(sessionsDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        const full = path.join(sessionsDir, f);
        try {
          return { f, full, mtimeMs: fs.statSync(full).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((x): x is { f: string; full: string; mtimeMs: number } => Boolean(x))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, Math.max(1, maxItems * 2));

    const out: ScannedAgentTaskItem[] = [];
    for (const item of files) {
      if (out.length >= maxItems) break;
      try {
        const raw = JSON.parse(fs.readFileSync(item.full, 'utf-8')) as {
          record?: {
            identity?: { createdAt?: number; cwd?: string };
            rows?: {
              title?: { val?: string | null };
              titleInput?: { val?: { first?: { text?: string | null } | null; count?: number } | null };
            };
          };
        };
        const identity = raw.record?.identity;
        const rows = raw.record?.rows;
        const primaryTitle = String(rows?.title?.val || '').trim();
        const firstInput = String(rows?.titleInput?.val?.first?.text || '')
          .replace(/\s+/g, ' ')
          .trim();
        const title = primaryTitle || firstInput;
        if (!title) continue;
        const sid = item.f.replace(/\.json$/i, '');
        const projectPath = String(identity?.cwd || '').trim();
        const projectExists = Boolean(projectPath && projectPath !== '/' && isDirSafe(projectPath));
        const tsMs =
          typeof identity?.createdAt === 'number' && identity.createdAt > 1e11
            ? Math.max(identity.createdAt, item.mtimeMs)
            : item.mtimeMs;
        out.push({
          id: `ext:dsh:${sid}`,
          agentId: 'dsh',
          agentName: 'DSH',
          title: title.slice(0, 120),
          projectName: projectPath ? path.basename(projectPath) : '未绑定目录',
          projectPath: projectExists ? projectPath : '',
          projectExists,
          lastRunAt: new Date(tsMs).toISOString(),
          summary: firstInput && firstInput !== primaryTitle ? firstInput.slice(0, 140) : undefined,
          kind: 'external-session',
          adopted: false,
        });
      } catch {
        // skip unreadable cache json
      }
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Read ZCode offline sessions from ~/.zcode/cli/db/db.sqlite using SQLite immutable read mode.
 */
export function scanZCodeOfflineSessions(homeDir = os.homedir(), maxItems = 45): ScannedAgentTaskItem[] {
  const dbPath = path.join(homeDir, '.zcode', 'cli', 'db', 'db.sqlite');
  const sql = `SELECT id, REPLACE(REPLACE(COALESCE(title,''), char(10), ' '), char(9), ' '), COALESCE(directory, path, ''), COALESCE(time_updated, time_created, 0) FROM session WHERE time_deleted IS NULL AND COALESCE(title,'') != '' ORDER BY COALESCE(time_updated, time_created, 0) DESC LIMIT ${Math.max(1, maxItems)};`;
  const lines = querySqliteImmutableTsv(dbPath, sql, 2200);
  const out: ScannedAgentTaskItem[] = [];
  for (const line of lines) {
    const [sid, rawTitle, rawDir, tsRaw] = line.split('\t');
    if (!sid) continue;
    const title = String(rawTitle || '').trim();
    if (!title) continue;
    const projectPath = String(rawDir || '').trim();
    const projectExists = Boolean(projectPath && projectPath !== '/' && isDirSafe(projectPath));
    out.push({
      id: `ext:zcode:${sid}`,
      agentId: 'zcode',
      agentName: 'ZCode',
      title: title.slice(0, 120),
      projectName: projectPath ? path.basename(projectPath) : '未绑定目录',
      projectPath: projectExists ? projectPath : '',
      projectExists,
      lastRunAt: normalizeEpochToIso(tsRaw, Date.now()),
      kind: 'external-session',
      adopted: false,
    });
  }
  return out;
}

/**
 * Read TeleAgent Desktop offline sessions from ~/.local/share/TeleAgent/users/STAR/teleagent.db.
 */
export function scanTeleAgentOfflineSessions(homeDir = os.homedir(), maxItems = 45): ScannedAgentTaskItem[] {
  const usersDir = path.join(homeDir, '.local', 'share', 'TeleAgent', 'users');
  if (!isDirSafe(usersDir)) return [];
  const collected: ScannedAgentTaskItem[] = [];
  const seen = new Set<string>();
  try {
    const userDirs = fs.readdirSync(usersDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    for (const u of userDirs) {
      const dbPath = path.join(usersDir, u.name, 'teleagent.db');
      if (!isFileSafe(dbPath)) continue;
      const sql = `SELECT id, REPLACE(REPLACE(COALESCE(title,''), char(10), ' '), char(9), ' '), COALESCE(directory,''), COALESCE(time_updated, 0) FROM session WHERE COALESCE(title,'') != '' AND title NOT LIKE '_SYS_MEMORY_%' ORDER BY time_updated DESC LIMIT ${Math.max(1, maxItems)};`;
      const lines = querySqliteImmutableTsv(dbPath, sql, 1800);
      for (const line of lines) {
        const [sid, rawTitle, rawDir, tsRaw] = line.split('\t');
        if (!sid) continue;
        const id = `ext:teleagent:${sid}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const title = String(rawTitle || '').trim();
        if (!title) continue;
        const projectPath = String(rawDir || '').trim();
        const projectExists = Boolean(projectPath && projectPath !== '/' && isDirSafe(projectPath));
        collected.push({
          id,
          agentId: 'teleagent',
          agentName: 'TeleAgent',
          title: title.slice(0, 120),
          projectName: projectPath ? path.basename(projectPath) : '未绑定目录',
          projectPath: projectExists ? projectPath : '',
          projectExists,
          lastRunAt: normalizeEpochToIso(tsRaw, Date.now()),
          kind: 'external-session',
          adopted: false,
        });
      }
    }
  } catch {
    // non-fatal
  }
  collected.sort((a, b) => Date.parse(b.lastRunAt) - Date.parse(a.lastRunAt));
  return collected.slice(0, maxItems);
}

/**
 * Read QClaw offline sessions from ~/.qclaw/agents/STAR/sessions/sessions.json.
 */
export function scanQClawOfflineSessions(homeDir = os.homedir(), maxItems = 25): ScannedAgentTaskItem[] {
  const agentsDir = path.join(homeDir, '.qclaw', 'agents');
  if (!isDirSafe(agentsDir)) return [];
  const out: ScannedAgentTaskItem[] = [];
  try {
    for (const entry of fs.readdirSync(agentsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const idxPath = path.join(agentsDir, entry.name, 'sessions', 'sessions.json');
      if (!isFileSafe(idxPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(idxPath, 'utf-8')) as Record<
        string,
        {
          sessionId?: string;
          updatedAt?: number;
          startedAt?: number;
          label?: string | null;
          title?: string | null;
          sessionFile?: string;
        }
      >;
      for (const [key, rec] of Object.entries(parsed || {})) {
        if (!rec || key.endsWith(':heartbeat')) continue;
        const rawLabel = String(rec.title || rec.label || '')
          .replace(/\s*\[n:[^\]]+\]\s*$/i, '')
          .trim();
        if (!rawLabel) continue;
        let projectPath = '';
        if (rec.sessionFile && isFileSafe(rec.sessionFile)) {
          try {
            const firstLine = fs.readFileSync(rec.sessionFile, 'utf-8').split('\n')[0] || '';
            const meta = JSON.parse(firstLine) as { cwd?: string };
            if (meta.cwd) projectPath = String(meta.cwd);
          } catch {
            // ignore
          }
        }
        const projectExists = Boolean(projectPath && projectPath !== '/' && isDirSafe(projectPath));
        out.push({
          id: `ext:qclaw:${rec.sessionId || key}`,
          agentId: 'qclaw',
          agentName: 'QClaw',
          title: rawLabel.slice(0, 120),
          projectName: projectPath ? path.basename(projectPath) : '未绑定目录',
          projectPath: projectExists ? projectPath : '',
          projectExists,
          lastRunAt: normalizeEpochToIso(rec.updatedAt || rec.startedAt, Date.now()),
          kind: 'external-session',
          adopted: false,
        });
      }
    }
  } catch {
    // non-fatal
  }
  out.sort((a, b) => Date.parse(b.lastRunAt) - Date.parse(a.lastRunAt));
  return out.slice(0, maxItems);
}

/**
 * Read CodeBuddy CLI offline sessions from ~/.codebuddy/projects/STAR/STAR.jsonl.
 */
export function scanCodeBuddyOfflineSessions(homeDir = os.homedir(), maxItems = 25): ScannedAgentTaskItem[] {
  const projectsDir = path.join(homeDir, '.codebuddy', 'projects');
  if (!isDirSafe(projectsDir)) return [];
  const out: ScannedAgentTaskItem[] = [];
  try {
    for (const dirEntry of fs.readdirSync(projectsDir, { withFileTypes: true }).slice(0, 40)) {
      if (!dirEntry.isDirectory()) continue;
      const projFolder = path.join(projectsDir, dirEntry.name);
      const jsonls = fs
        .readdirSync(projFolder)
        .filter((f) => f.endsWith('.jsonl'))
        .slice(0, 10);
      for (const jf of jsonls) {
        const full = path.join(projFolder, jf);
        try {
          const st = fs.statSync(full);
          const head = fs.readFileSync(full, 'utf-8').slice(0, 16_000);
          let title = '';
          let ts: number = st.mtimeMs;
          for (const line of head.split(/\r?\n/)) {
            if (!line.trim()) continue;
            try {
              const obj = JSON.parse(line) as {
                type?: string;
                role?: string;
                summary?: string;
                timestamp?: number;
                content?: Array<{ type?: string; text?: string }>;
              };
              if (typeof obj.timestamp === 'number' && obj.timestamp > 1e11) {
                ts = Math.max(ts, obj.timestamp);
              }
              if (obj.type === 'summary' && obj.summary) {
                title = String(obj.summary).trim();
              } else if (!title && obj.type === 'message' && obj.role === 'user' && Array.isArray(obj.content)) {
                const txt = obj.content.find((c) => c.text)?.text;
                if (txt) title = String(txt).replace(/\s+/g, ' ').trim();
              }
            } catch {
              // ignore bad jsonl line
            }
          }
          if (!title) continue;
          const sid = jf.replace(/\.jsonl$/i, '');
          const projLabel = dirEntry.name.split('-').filter(Boolean).slice(-1)[0] || dirEntry.name;
          out.push({
            id: `ext:codebuddy:${sid}`,
            agentId: 'codebuddy',
            agentName: 'CodeBuddy CLI',
            title: title.slice(0, 120),
            projectName: projLabel,
            projectPath: '',
            projectExists: false,
            lastRunAt: new Date(ts).toISOString(),
            kind: 'external-session',
            adopted: false,
          });
        } catch {
          // ignore unreadable jsonl
        }
      }
    }
  } catch {
    // non-fatal
  }
  out.sort((a, b) => Date.parse(b.lastRunAt) - Date.parse(a.lastRunAt));
  return out.slice(0, maxItems);
}

/**
 * Aggregate offline & uninstalled-residual local Agent session histories across the host.
 * Zero hardcoded personal paths; strictly read-only.
 */
export function scanAdditionalOfflineAgentSessions(homeDir = os.homedir()): ScannedAgentTaskItem[] {
  const merged = [
    ...scanOpenCodeOfflineSessions(homeDir, 100),
    ...scanDshOfflineSessions(homeDir, 200),
    ...scanZCodeOfflineSessions(homeDir, 250),
    ...scanTeleAgentOfflineSessions(homeDir, 250),
    ...scanQClawOfflineSessions(homeDir, 100),
    ...scanCodeBuddyOfflineSessions(homeDir, 100),
  ];
  const dedup = new Map<string, ScannedAgentTaskItem>();
  for (const item of merged) {
    if (!dedup.has(item.id)) dedup.set(item.id, item);
  }
  return Array.from(dedup.values()).sort((a, b) => Date.parse(b.lastRunAt) - Date.parse(a.lastRunAt));
}
