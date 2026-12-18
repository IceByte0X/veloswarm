import * as cp from 'child_process';
import crypto from 'node:crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface ManagedBackgroundJob {
  jobId: string;
  runId: string;
  workerId: string;
  pid: number;
  command: string;
  summary: string;
  cwd: string;
  stdoutPath: string;
  stderrPath: string;
  startedAtMs: number;
  finishedAtMs?: number;
  exited: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stoppedByUser?: boolean;
  child: cp.ChildProcess;
  exitPromise: Promise<void>;
}

export interface BackgroundJobSnapshot {
  jobId: string;
  runId: string;
  workerId: string;
  pid: number;
  command: string;
  summary: string;
  running: boolean;
  exitCode: number | null;
  elapsedSec: number;
  stdoutPath: string;
  stderrPath: string;
}

const activeJobs = new Map<string, ManagedBackgroundJob>();

function getBgLogDir(): string {
  const dir = path.join(os.tmpdir(), 'veloswarm-bg-jobs');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

/**
 * Terminate an entire process group cleanly (SIGTERM -> SIGKILL escalation).
 */
export function killProcessGroup(pid: number, graceMs = 1500): void {
  if (!Number.isFinite(pid) || pid <= 0) return;

  if (process.platform === 'win32') {
    try {
      cp.execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => {});
    } catch {
      // ignore
    }
    return;
  }

  const sendSignal = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
      return;
    } catch {
      // Fall back to direct PID if process is not a group leader
    }
    try {
      process.kill(pid, sig);
    } catch {
      // Process already exited
    }
  };

  sendSignal('SIGTERM');
  if (graceMs > 0) {
    const timer = setTimeout(() => {
      if (isProcessAlive(pid)) {
        sendSignal('SIGKILL');
      }
    }, graceMs);
    timer.unref?.();
  }
}

function readTailLines(filePath: string, tailLines: number, maxChars: number): string {
  try {
    if (!fs.existsSync(filePath)) return '';
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return '';
    // Read up to last 256 KB so huge log files never blow memory
    const readBytes = Math.min(stat.size, 262_144);
    const fd = fs.openSync(filePath, 'r');
    let text = '';
    try {
      const buf = Buffer.alloc(readBytes);
      fs.readSync(fd, buf, 0, readBytes, stat.size - readBytes);
      text = buf.toString('utf-8');
    } finally {
      fs.closeSync(fd);
    }
    const lines = text.split(/\r?\n/);
    const sliced = lines.slice(-Math.max(1, tailLines)).join('\n');
    if (sliced.length <= maxChars) return sliced;
    return `...(truncated)\n${sliced.slice(-maxChars)}`;
  } catch {
    return '';
  }
}

export function startBackgroundCommand(opts: {
  command: string;
  summary?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  runId: string;
  workerId: string;
}): {
  ok: true;
  jobId: string;
  pid: number;
  stdoutPath: string;
  stderrPath: string;
} {
  const jobId = `bg_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const logDir = getBgLogDir();
  const stdoutPath = path.join(logDir, `${jobId}.out.log`);
  const stderrPath = path.join(logDir, `${jobId}.err.log`);
  const outFd = fs.openSync(stdoutPath, 'w');
  const errFd = fs.openSync(stderrPath, 'w');

  let child: cp.ChildProcess;
  try {
    if (process.platform === 'win32') {
      child = cp.spawn('cmd.exe', ['/d', '/s', '/c', opts.command], {
        cwd: opts.cwd,
        env: opts.env,
        detached: false,
        stdio: ['ignore', outFd, errFd],
      });
    } else {
      child = cp.spawn('/bin/sh', ['-c', opts.command], {
        cwd: opts.cwd,
        env: opts.env,
        detached: true,
        stdio: ['ignore', outFd, errFd],
      });
    }
  } catch (err) {
    try {
      fs.closeSync(outFd);
      fs.closeSync(errFd);
    } catch {
      // ignore
    }
    throw err;
  }

  // Parent no longer needs the FDs after spawn duplicates them into the child
  try {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  } catch {
    // ignore
  }

  const pid = child.pid || 0;
  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((res) => {
    resolveExit = res;
  });

  const job: ManagedBackgroundJob = {
    jobId,
    runId: opts.runId || 'default',
    workerId: opts.workerId || 'default',
    pid,
    command: opts.command,
    summary: opts.summary || opts.command.slice(0, 60),
    cwd: opts.cwd,
    stdoutPath,
    stderrPath,
    startedAtMs: Date.now(),
    exited: false,
    exitCode: null,
    signal: null,
    child,
    exitPromise,
  };

  const markExited = (code: number | null, signal: NodeJS.Signals | null) => {
    if (job.exited) return;
    job.exited = true;
    job.exitCode = code;
    job.signal = signal;
    job.finishedAtMs = Date.now();
    resolveExit();
  };

  child.once('exit', (code, signal) => markExited(code, signal));
  child.once('error', () => markExited(1, null));
  child.unref?.();

  activeJobs.set(jobId, job);
  return { ok: true, jobId, pid, stdoutPath, stderrPath };
}

export async function checkBackgroundCommand(opts: {
  jobId: string;
  waitSec?: number;
  tailLines?: number;
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  error?: string;
  jobId: string;
  pid?: number;
  running?: boolean;
  exitCode?: number | null;
  elapsedSec?: number;
  tailStdout?: string;
  tailStderr?: string;
}> {
  const job = activeJobs.get(opts.jobId);
  if (!job) {
    return { ok: false, error: `Unknown background jobId: ${opts.jobId}`, jobId: opts.jobId };
  }

  const waitSec = Math.max(0, Math.min(60, Number.isFinite(opts.waitSec) ? Number(opts.waitSec) : 15));
  const tailLines = Math.max(5, Math.min(200, Number.isFinite(opts.tailLines) ? Number(opts.tailLines) : 40));

  if (!job.exited && waitSec > 0 && !opts.signal?.aborted) {
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, waitSec * 1000);
      timer.unref?.();
      opts.signal?.addEventListener('abort', finish, { once: true });
      void job.exitPromise.then(finish);
    });
  }

  const endMs = job.finishedAtMs || Date.now();
  const elapsedSec = Number(((endMs - job.startedAtMs) / 1000).toFixed(1));
  const running = !job.exited && isProcessAlive(job.pid);
  if (!running && !job.exited) {
    job.exited = true;
    job.finishedAtMs = Date.now();
  }

  return {
    ok: true,
    jobId: job.jobId,
    pid: job.pid,
    running,
    exitCode: job.exitCode,
    elapsedSec,
    tailStdout: readTailLines(job.stdoutPath, tailLines, 9000),
    tailStderr: readTailLines(job.stderrPath, tailLines, 3000),
  };
}

export async function stopBackgroundCommand(jobId: string): Promise<{
  ok: boolean;
  error?: string;
  jobId: string;
  pid?: number;
  stopped?: boolean;
  exitCode?: number | null;
}> {
  const job = activeJobs.get(jobId);
  if (!job) {
    return { ok: false, error: `Unknown background jobId: ${jobId}`, jobId };
  }

  job.stoppedByUser = true;
  if (!job.exited && job.pid > 0) {
    killProcessGroup(job.pid, 1200);
    await Promise.race([
      job.exitPromise,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 1600);
        t.unref?.();
      }),
    ]);
    if (!job.exited && isProcessAlive(job.pid)) {
      try {
        process.kill(-job.pid, 'SIGKILL');
      } catch {
        try {
          process.kill(job.pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
    if (!job.exited) {
      job.exited = true;
      job.finishedAtMs = Date.now();
    }
  }

  return {
    ok: true,
    jobId: job.jobId,
    pid: job.pid,
    stopped: true,
    exitCode: job.exitCode,
  };
}

export function cleanupWorkerBackgroundJobs(workerId: string): number {
  if (!workerId) return 0;
  let cleaned = 0;
  for (const job of activeJobs.values()) {
    if (job.workerId !== workerId) continue;
    if (!job.exited && job.pid > 0) {
      killProcessGroup(job.pid, 1000);
      job.exited = true;
      job.finishedAtMs = Date.now();
      cleaned += 1;
    }
  }
  return cleaned;
}

export function cleanupRunBackgroundJobs(runId: string): number {
  if (!runId) return 0;
  let cleaned = 0;
  for (const [id, job] of Array.from(activeJobs.entries())) {
    if (job.runId !== runId) continue;
    if (!job.exited && job.pid > 0) {
      killProcessGroup(job.pid, 1000);
      job.exited = true;
      job.finishedAtMs = Date.now();
      cleaned += 1;
    }
    // Prune completed/stopped entries for finished runs to avoid memory leaks
    if (job.exited) {
      activeJobs.delete(id);
    }
  }
  return cleaned;
}

export function cleanupAllBackgroundJobs(): number {
  let cleaned = 0;
  for (const [id, job] of Array.from(activeJobs.entries())) {
    if (!job.exited && job.pid > 0) {
      killProcessGroup(job.pid, 800);
      job.exited = true;
      job.finishedAtMs = Date.now();
      cleaned += 1;
    }
    activeJobs.delete(id);
  }
  return cleaned;
}

export function listRunBackgroundJobs(runId: string): BackgroundJobSnapshot[] {
  const out: BackgroundJobSnapshot[] = [];
  for (const job of activeJobs.values()) {
    if (runId && job.runId !== runId) continue;
    const running = !job.exited && isProcessAlive(job.pid);
    const endMs = job.finishedAtMs || Date.now();
    out.push({
      jobId: job.jobId,
      runId: job.runId,
      workerId: job.workerId,
      pid: job.pid,
      command: job.command,
      summary: job.summary,
      running,
      exitCode: job.exitCode,
      elapsedSec: Number(((endMs - job.startedAtMs) / 1000).toFixed(1)),
      stdoutPath: job.stdoutPath,
      stderrPath: job.stderrPath,
    });
  }
  return out;
}
