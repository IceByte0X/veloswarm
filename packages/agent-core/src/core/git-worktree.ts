import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { normalizeRelPath } from './utils';

const execFileAsync = promisify(execFile);

export interface WorkerWorktreeHandle {
  repoRoot: string;
  worktreePath: string;
  branchLabel: string;
  relDisplayPath: string;
}

export interface WorktreeCollectedEdit {
  path: string;
  content: string;
  status: 'modified' | 'added' | 'deleted';
  reason: string;
}

export interface CreateWorkerWorktreeOptions {
  repoRoot: string;
  bridgeDir?: string;
  runId: string;
  workerId: string;
  /** Default 'detached'; pass 'branch' to keep a named feature branch (`velo/<slug>`). */
  branchMode?: 'detached' | 'branch';
  branchName?: string;
}

export interface CollectWorktreeEditsOptions {
  worktreePath: string;
  bridgeDir?: string;
  maxFileBytes?: number;
  maxFiles?: number;
  isPathBlocked?: (relPath: string) => boolean;
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 48);
  return cleaned || fallback;
}

async function runGit(cwd: string, args: string[], timeoutMs = 20000): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

function looksBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Check whether `cwd` is inside a Git working tree with a valid `HEAD` commit
 * (required for detached `git worktree add`).
 */
export async function isGitRepoWithHead(cwd: string): Promise<boolean> {
  try {
    const inside = (await runGit(cwd, ['rev-parse', '--is-inside-work-tree'], 5000)).trim();
    if (inside !== 'true') return false;
    await runGit(cwd, ['rev-parse', '--verify', 'HEAD'], 5000);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the canonical top-level Git repository root for `cwd`.
 */
export async function resolveGitRepoRoot(cwd: string): Promise<string | null> {
  try {
    const top = (await runGit(cwd, ['rev-parse', '--show-toplevel'], 5000)).trim();
    return top ? path.resolve(top) : null;
  } catch {
    return null;
  }
}

/**
 * Create an isolated detached Git worktree for a single Swarm worker under
 * `<repoRoot>/<bridgeDir>/worktrees/<runId>/<workerId>`.
 */
export async function createWorkerWorktree(
  options: CreateWorkerWorktreeOptions
): Promise<WorkerWorktreeHandle> {
  const repoRoot = path.resolve(options.repoRoot);
  const bridgeDir = (options.bridgeDir || '_synapse_bridge').replace(/^\/+|\/+$/g, '');
  const safeRunId = sanitizeSegment(options.runId, 'run');
  const safeWorkerId = sanitizeSegment(options.workerId, 'worker');

  const worktreeBase = path.join(repoRoot, bridgeDir, 'worktrees', safeRunId);
  fs.mkdirSync(worktreeBase, { recursive: true });

  const worktreePath = path.join(worktreeBase, safeWorkerId);
  if (fs.existsSync(worktreePath)) {
    await removeWorkerWorktree(repoRoot, worktreePath);
  }

  let shortHead = 'HEAD';
  try {
    shortHead = (await runGit(repoRoot, ['rev-parse', '--short', 'HEAD'], 5000)).trim() || 'HEAD';
  } catch {
    // Fallback to literal HEAD
  }

  let branchLabel = `worktree@${shortHead}`;
  if (options.branchMode === 'branch') {
    const rawBranch = options.branchName || `velo/${safeRunId.slice(0, 16)}-${safeWorkerId.slice(0, 16)}`;
    const safeBranch = rawBranch
      .replace(/[^a-zA-Z0-9._/-]+/g, '-')
      .replace(/\/+/g, '/')
      .replace(/^\/|\/$/g, '')
      .slice(0, 80);
    try {
      await runGit(repoRoot, ['worktree', 'add', '-b', safeBranch, worktreePath, 'HEAD'], 30000);
      branchLabel = safeBranch;
    } catch {
      await runGit(repoRoot, ['worktree', 'add', '--detach', worktreePath, 'HEAD'], 30000);
    }
  } else {
    await runGit(repoRoot, ['worktree', 'add', '--detach', worktreePath, 'HEAD'], 30000);
  }

  const relDisplayPath = normalizeRelPath(path.relative(repoRoot, worktreePath));
  return {
    repoRoot,
    worktreePath,
    branchLabel,
    relDisplayPath,
  };
}

/**
 * Collect modified and untracked text files from a worker's isolated Git worktree
 * so they can be funneled safely into the workspace Diff Proposal review queue.
 */
export async function collectWorktreeEdits(
  options: CollectWorktreeEditsOptions
): Promise<WorktreeCollectedEdit[]> {
  const worktreePath = path.resolve(options.worktreePath);
  const bridgePrefix = `${(options.bridgeDir || '_synapse_bridge').replace(/^\/+|\/+$/g, '').toLowerCase()}/`;
  const maxFileBytes = options.maxFileBytes ?? 512 * 1024;
  const maxFiles = options.maxFiles ?? 40;

  let rawStatus = '';
  try {
    rawStatus = await runGit(worktreePath, ['status', '--porcelain=v1', '-z', '-uall'], 15000);
  } catch {
    return [];
  }

  if (!rawStatus) return [];

  const tokens = rawStatus.split('\0');
  const edits: WorktreeCollectedEdit[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    let relPath = entry.slice(3);

    // Rename/copy entries in `-z` output consume an extra NUL-terminated original path token
    if (xy.includes('R') || xy.includes('C')) {
      i += 1;
    }

    relPath = normalizeRelPath(relPath);
    if (!relPath) continue;

    const lower = relPath.toLowerCase();
    if (seen.has(lower)) continue;
    if (lower.startsWith('.git/') || lower === '.git' || lower.startsWith(bridgePrefix)) {
      continue;
    }
    if (options.isPathBlocked && options.isPathBlocked(relPath)) {
      continue;
    }

    // Properly capture file deletions instead of silently dropping them
    if (xy.includes('D')) {
      seen.add(lower);
      edits.push({
        path: relPath,
        content: '',
        status: 'deleted',
        reason: 'Deleted in isolated Swarm Git worktree',
      });
      if (edits.length >= maxFiles) break;
      continue;
    }

    const absPath = path.resolve(worktreePath, relPath);
    if (!absPath.startsWith(worktreePath + path.sep) && absPath !== worktreePath) {
      continue;
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(absPath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > maxFileBytes) continue;

    let buf: Buffer;
    try {
      buf = fs.readFileSync(absPath);
    } catch {
      continue;
    }
    if (looksBinary(buf)) continue;

    seen.add(lower);
    const isAdded = xy === '??' || xy.includes('A');
    edits.push({
      path: relPath,
      content: buf.toString('utf8'),
      status: isAdded ? 'added' : 'modified',
      reason: isAdded ? 'Created in isolated Swarm Git worktree' : 'Modified in isolated Swarm Git worktree',
    });

    if (edits.length >= maxFiles) break;
  }

  return edits;
}

/**
 * Cleanly remove a worker's Git worktree and prune stale git worktree metadata.
 */
export async function removeWorkerWorktree(repoRoot: string, worktreePath: string): Promise<void> {
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedWt = path.resolve(worktreePath);

  try {
    await runGit(resolvedRoot, ['worktree', 'remove', '--force', resolvedWt], 20000);
  } catch {
    try {
      fs.rmSync(resolvedWt, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failure
    }
    try {
      await runGit(resolvedRoot, ['worktree', 'prune'], 10000);
    } catch {
      // Ignore prune failure
    }
  }

  // Clean up empty parent run directory if no sibling worker worktrees remain
  try {
    const parentDir = path.dirname(resolvedWt);
    if (fs.existsSync(parentDir) && fs.readdirSync(parentDir).length === 0) {
      fs.rmdirSync(parentDir);
    }
  } catch {
    // Non-fatal
  }
}
