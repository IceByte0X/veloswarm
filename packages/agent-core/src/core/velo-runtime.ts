import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { FleetIsolationMode, RuntimeCapabilities } from '@synapse/shared-protocol';

export interface ExecRunnerResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  error?: string;
}

export interface ExecRunner {
  exec(
    command: string,
    opts?: { timeoutMs?: number; cwd?: string; env?: Record<string, string> }
  ): Promise<ExecRunnerResult>;
}

export interface VeloRuntimeOptions {
  execRunner?: ExecRunner;
  bundledRuntimeDir?: string;
  cacheTtlMs?: number;
  detectionTimeoutMs?: number;
  driverBin?: string | null;
  cuaBin?: string | null;
  cuaDriverBin?: string | null;
}

const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_DETECTION_TIMEOUT_MS = 3000;

interface CachedCapabilities {
  capabilities: RuntimeCapabilities;
  cachedAtMs: number;
}

let capabilitiesCache: CachedCapabilities | null = null;

function defaultExecRunner(): ExecRunner {
  return {
    exec: async (command, opts) => {
      return new Promise((resolve) => {
        const timeoutMs = opts?.timeoutMs ?? 3000;
        let child: cp.ChildProcess;
        try {
          if (process.platform === 'win32') {
            child = cp.spawn('cmd.exe', ['/d', '/s', '/c', command], {
              cwd: opts?.cwd,
              env: { ...process.env, ...(opts?.env || {}) },
              stdio: ['ignore', 'pipe', 'pipe'],
            });
          } else {
            child = cp.spawn('/bin/sh', ['-c', command], {
              cwd: opts?.cwd,
              env: { ...process.env, ...(opts?.env || {}) },
              stdio: ['ignore', 'pipe', 'pipe'],
            });
          }
        } catch (err) {
          resolve({
            ok: false,
            stdout: '',
            stderr: '',
            exitCode: null,
            error: (err as Error).message,
          });
          return;
        }

        let stdout = '';
        let stderr = '';
        let settled = false;
        const finish = (exitCode: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({
            ok: exitCode === 0,
            stdout,
            stderr,
            exitCode,
          });
        };

        const timer = setTimeout(() => {
          try {
            if (child.pid) process.kill(-child.pid, 'SIGTERM');
          } catch {
            try { child.kill('SIGTERM'); } catch { /* ignore */ }
          }
          finish(124);
        }, timeoutMs);
        timer.unref?.();

        child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf-8'); });
        child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf-8'); });
        child.once('close', (code) => finish(code ?? null));
        child.once('error', () => finish(1));
      });
    },
  };
}

function resolveRuntimeBinDir(bundledDir?: string): string | null {
  if (bundledDir && fs.existsSync(bundledDir) && fs.statSync(bundledDir).isDirectory()) {
    return bundledDir;
  }
  const appDir = path.join(
    process.execPath,
    '..',
    '..',
    'Resources',
    'runtime',
    'bin'
  );
  if (fs.existsSync(appDir) && fs.statSync(appDir).isDirectory()) {
    return appDir;
  }
  return null;
}

function findBinary(name: string, runtimeDir: string | null): string | null {
  if (runtimeDir) {
    const candidate = path.join(runtimeDir, name);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  const which = process.platform === 'win32' ? 'where' : 'which';
  try {
    const result = cp.spawnSync(which, [name], { encoding: 'utf-8', timeout: 2000 });
    if (result.status === 0 && result.stdout) {
      const resolved = result.stdout.trim().split(/\r?\n/)[0].trim();
      if (resolved && fs.existsSync(resolved)) return resolved;
    }
  } catch {
    // ignore
  }
  const localBin = path.join(os.homedir(), '.local', 'bin', name);
  if (fs.existsSync(localBin) && fs.statSync(localBin).isFile()) {
    return localBin;
  }
  return null;
}

export async function detectRuntimeCapabilities(
  options: VeloRuntimeOptions = {}
): Promise<RuntimeCapabilities> {
  const cacheTtl = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  if (capabilitiesCache && Date.now() - capabilitiesCache.cachedAtMs < cacheTtl) {
    return capabilitiesCache.capabilities;
  }

  const exec = options.execRunner ?? defaultExecRunner();
  const runtimeDir = resolveRuntimeBinDir(options.bundledRuntimeDir);

  const cuaBin = options.cuaBin !== undefined ? options.cuaBin : findBinary('cua', runtimeDir);
  const cuaDriverBin = options.cuaDriverBin !== undefined ? options.cuaDriverBin : findBinary('cua-driver', runtimeDir);

  let cuaCli = false;
  let cuaDriver = false;
  let desktopDriver = false;
  let desktopDriverVersion: string | null = null;
  let egoBrowser = false;
  let egoBrowserVersion: string | null = null;
  let permissionMode: RuntimeCapabilities['permissionMode'] = 'none';

  if (cuaBin) {
    cuaCli = true;
  }

  if (cuaDriverBin) {
    cuaDriver = true;
    desktopDriver = true;
    permissionMode = 'bounded';
    try {
      const verResult = await exec.exec(`"${cuaDriverBin}" --version`, { timeoutMs: 2000 });
      if (verResult.ok && verResult.stdout.trim()) {
        desktopDriverVersion = verResult.stdout.trim().split('\n')[0].slice(0, 64);
      }
    } catch {
      // version detection is non-fatal
    }
  }

  // Detect ego-browser (PATH + ~/.local/bin/ego-browser)
  const egoBin = findBinary('ego-browser', runtimeDir);
  if (egoBin) {
    egoBrowser = true;
    try {
      const verResult = await exec.exec(`"${egoBin}" --version`, { timeoutMs: 2000 });
      if (verResult.ok && verResult.stdout.trim()) {
        egoBrowserVersion = verResult.stdout.trim().split('\n')[0].slice(0, 64);
      }
    } catch {
      // version detection is non-fatal
    }
  }

  const capabilities: RuntimeCapabilities = {
    desktopDriver,
    desktopDriverVersion,
    sandbox: cuaCli,
    sandboxImage: null,
    cuaCli,
    cuaDriver,
    egoBrowser,
    egoBrowserVersion,
    permissionMode,
    detectedAt: new Date().toISOString(),
  };

  capabilitiesCache = { capabilities, cachedAtMs: Date.now() };
  return capabilities;
}

export function clearRuntimeCapabilitiesCache(): void {
  capabilitiesCache = null;
}

export interface SandboxRecord {
  sandboxId: string;
  runId: string;
  workerId: string;
  image?: string;
  createdAtMs: number;
  terminalTail: string[];
}

const MAX_TERMINAL_TAIL_LINES = 80;
const MAX_TERMINAL_LINE_CHARS = 400;

function formatTerminalTimestamp(): string {
  return new Date().toISOString().slice(11, 19);
}

function appendSandboxTerminalLines(record: SandboxRecord, rawLines: string[]): void {
  if (rawLines.length === 0) return;
  if (!Array.isArray(record.terminalTail)) {
    record.terminalTail = [];
  }
  for (const line of rawLines) {
    record.terminalTail.push(line.length > MAX_TERMINAL_LINE_CHARS ? `${line.slice(0, MAX_TERMINAL_LINE_CHARS)}…` : line);
  }
  if (record.terminalTail.length > MAX_TERMINAL_TAIL_LINES) {
    record.terminalTail.splice(0, record.terminalTail.length - MAX_TERMINAL_TAIL_LINES);
  }
}

function sanitizeShortId(raw: string, maxLen: number): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!cleaned) return 'x';
  // Use the trailing random suffix so parallel workers spawned in the same
  // second (e.g. wrk_mxhibe40_a1aa62 vs wrk_mxhibe50_837b29) never collide.
  return cleaned.length > maxLen ? cleaned.slice(-maxLen) : cleaned;
}

export class VeloSandboxManager {
  private readonly sandboxes = new Map<string, SandboxRecord>();
  private readonly exec: ExecRunner;
  private readonly cuaBin: string | null;

  constructor(options?: VeloRuntimeOptions) {
    this.exec = options?.execRunner ?? defaultExecRunner();
    const runtimeDir = resolveRuntimeBinDir(options?.bundledRuntimeDir);
    this.cuaBin = options?.cuaBin !== undefined ? options.cuaBin : findBinary('cua', runtimeDir);
  }

  get isAvailable(): boolean {
    return this.cuaBin !== null;
  }

  async createWorkerSandbox(opts: {
    runId: string;
    workerId: string;
    image?: string;
  }): Promise<{ ok: boolean; sandboxId?: string; error?: string }> {
    const { runId, workerId, image } = opts;
    if (!runId || !workerId) {
      return { ok: false, error: 'runId and workerId are required' };
    }

    if (!this.cuaBin) {
      return { ok: false, error: 'sandbox runtime unavailable' };
    }

    const runShort = sanitizeShortId(runId, 8);
    const workerShort = sanitizeShortId(workerId, 8);
    const sandboxId = `vs-${runShort}-${workerShort}`;
    const imageArg = image || 'alpine:latest';

    const cmd = `"${this.cuaBin}" sb create "${imageArg}" --name "${sandboxId}" --runtime runc`;

    try {
      const result = await this.exec.exec(cmd, { timeoutMs: 60000 });
      if (!result.ok) {
        return { ok: false, error: result.stderr || result.stdout || 'sandbox create failed' };
      }
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }

    const record: SandboxRecord = {
      sandboxId,
      runId,
      workerId,
      image,
      createdAtMs: Date.now(),
      terminalTail: [],
    };
    this.sandboxes.set(sandboxId, record);

    return { ok: true, sandboxId };
  }

  getSandboxTerminalTail(sandboxId: string): string[] {
    const record = this.sandboxes.get(sandboxId);
    return record && Array.isArray(record.terminalTail) ? [...record.terminalTail] : [];
  }

  restoreTerminalTail(sandboxId: string, lines: string[]): void {
    const record = this.sandboxes.get(sandboxId);
    if (!record || !Array.isArray(lines) || lines.length === 0) return;
    record.terminalTail = lines.slice(-MAX_TERMINAL_TAIL_LINES);
  }

  getSandboxRecord(sandboxId: string): SandboxRecord | null {
    const record = this.sandboxes.get(sandboxId);
    return record
      ? { ...record, terminalTail: Array.isArray(record.terminalTail) ? [...record.terminalTail] : [] }
      : null;
  }

  getWorkerSandbox(workerId: string): SandboxRecord | null {
    for (const record of this.sandboxes.values()) {
      if (record.workerId === workerId) {
        return {
          ...record,
          terminalTail: Array.isArray(record.terminalTail) ? [...record.terminalTail] : [],
        };
      }
    }
    return null;
  }

  async execInSandbox(opts: {
    sandboxId: string;
    command: string;
    timeoutSec?: number;
  }): Promise<{ ok: boolean; stdout?: string; stderr?: string; exitCode?: number | null; error?: string }> {
    const record = this.sandboxes.get(opts.sandboxId);
    if (!record) {
      return { ok: false, error: `Unknown sandboxId: ${opts.sandboxId}` };
    }

    if (!this.cuaBin) {
      return { ok: false, error: 'sandbox runtime unavailable' };
    }

    const timeoutSec = Math.max(5, Math.min(300, opts.timeoutSec ?? 120));
    const escapedCmd = opts.command.replace(/"/g, '\\"');
    const cmd = `"${this.cuaBin}" sb exec "${opts.sandboxId}" -- sh -lc "${escapedCmd}"`;
    const startTs = formatTerminalTimestamp();
    appendSandboxTerminalLines(record, [`[${startTs}] $ ${opts.command.trim()}`]);

    try {
      const result = await this.exec.exec(cmd, { timeoutMs: timeoutSec * 1000 });
      const endTs = formatTerminalTimestamp();
      const outLines: string[] = [];
      if (result.stdout) {
        for (const l of String(result.stdout).split(/\r?\n/)) {
          if (l.trim()) outLines.push(`[${endTs}] ${l}`);
        }
      }
      if (result.stderr) {
        for (const l of String(result.stderr).split(/\r?\n/)) {
          if (l.trim()) outLines.push(`[${endTs}] [err] ${l}`);
        }
      }
      if (!result.ok && result.exitCode === 124) {
        outLines.push(`[${endTs}] [err] Command timed out (${timeoutSec}s)`);
        appendSandboxTerminalLines(record, outLines);
        return { ok: false, exitCode: 124, stderr: result.stderr || 'Command timed out', error: 'Command timed out' };
      }
      appendSandboxTerminalLines(record, outLines);
      return {
        ok: result.ok,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
      };
    } catch (err) {
      const msg = (err as Error).message;
      appendSandboxTerminalLines(record, [`[${formatTerminalTimestamp()}] [err] ${msg}`]);
      return { ok: false, error: msg };
    }
  }

  async screenshotSandbox(opts: {
    sandboxId: string;
  }): Promise<{ ok: boolean; dataUrl?: string; error?: string }> {
    const record = this.sandboxes.get(opts.sandboxId);
    if (!record) {
      return { ok: false, error: `Unknown sandboxId: ${opts.sandboxId}` };
    }

    if (!this.cuaBin) {
      return { ok: false, error: 'sandbox runtime unavailable' };
    }

    const tmpPng = path.join(os.tmpdir(), `velo-sb-${opts.sandboxId}-${Date.now()}.png`);
    const cmd = `"${this.cuaBin}" sb screenshot "${opts.sandboxId}" -o "${tmpPng}"`;

    try {
      const result = await this.exec.exec(cmd, { timeoutMs: 15000 });
      if (!result.ok || !fs.existsSync(tmpPng)) {
        return { ok: false, error: result.stderr || 'Screenshot failed' };
      }
      const raw = fs.readFileSync(tmpPng);
      const dataUrl = `data:image/png;base64,${raw.toString('base64')}`;
      return { ok: true, dataUrl };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    } finally {
      try { if (fs.existsSync(tmpPng)) fs.unlinkSync(tmpPng); } catch { /* ignore */ }
    }
  }

  /**
   * Sync local files into the sandbox. Tries `cua sb cp` first; falls back
   * to a tar-pipe approach (`tar cf - | cua sb exec ... tar xf -`) for
   * lossless bulk sync when cp is unavailable.
   */
  async syncToSandbox(
    sandboxId: string,
    localDir: string
  ): Promise<{ ok: boolean; copied?: number; error?: string }> {
    const record = this.sandboxes.get(sandboxId);
    if (!record) return { ok: false, error: `Unknown sandboxId: ${sandboxId}` };
    if (!this.cuaBin) return { ok: false, error: 'sandbox runtime unavailable' };
    if (!fs.existsSync(localDir)) return { ok: false, error: `Local dir not found: ${localDir}` };

    // Try cua sb cp first (if the subcommand exists)
    try {
      const helpResult = await this.exec.exec(`"${this.cuaBin}" sb --help`, { timeoutMs: 5000 });
      if (helpResult.ok && /cp|copy/i.test(helpResult.stdout)) {
        const result = await this.exec.exec(
          `"${this.cuaBin}" sb cp "${localDir}" "${sandboxId}:/workspace/"`,
          { timeoutMs: 30000 }
        );
        if (result.ok) return { ok: true, copied: 1 };
      }
    } catch { /* fall through to tar approach */ }

    // Fallback: tar-pipe sync (lossless, preserves permissions)
    try {
      const result = await this.exec.exec(
        `tar cf - -C "${localDir}" . | "${this.cuaBin}" sb exec "${sandboxId}" -- sh -lc "tar xf - -C /workspace/"`,
        { timeoutMs: 60000 }
      );
      if (result.ok) return { ok: true, copied: 1 };
      return { ok: false, error: result.stderr || 'tar sync failed' };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /**
   * Sync files from the sandbox back to a local directory. Uses the same
   * cp-or-tar strategy as syncToSandbox.
   */
  async syncOutFromSandbox(
    sandboxId: string,
    remotePath: string,
    localDir: string
  ): Promise<{ ok: boolean; copied?: number; error?: string }> {
    const record = this.sandboxes.get(sandboxId);
    if (!record) return { ok: false, error: `Unknown sandboxId: ${sandboxId}` };
    if (!this.cuaBin) return { ok: false, error: 'sandbox runtime unavailable' };

    // Try cua sb cp first
    try {
      const helpResult = await this.exec.exec(`"${this.cuaBin}" sb --help`, { timeoutMs: 5000 });
      if (helpResult.ok && /cp|copy/i.test(helpResult.stdout)) {
        const result = await this.exec.exec(
          `"${this.cuaBin}" sb cp "${sandboxId}:${remotePath}" "${localDir}"`,
          { timeoutMs: 30000 }
        );
        if (result.ok) return { ok: true, copied: 1 };
      }
    } catch { /* fall through to tar approach */ }

    // Fallback: tar-pipe from sandbox to local
    try {
      fs.mkdirSync(localDir, { recursive: true });
      const result = await this.exec.exec(
        `"${this.cuaBin}" sb exec "${sandboxId}" -- sh -lc "tar cf - -C ${remotePath} ." | tar xf - -C "${localDir}"`,
        { timeoutMs: 60000 }
      );
      if (result.ok) return { ok: true, copied: 1 };
      return { ok: false, error: result.stderr || 'tar sync out failed' };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /**
   * Collect /workspace/out artifacts from the sandbox before destruction.
   * Returns the list of collected file paths (relative to localDir).
   */
  async collectSandboxOutputs(
    sandboxId: string,
    localDir: string
  ): Promise<{ ok: boolean; files: string[]; error?: string }> {
    const record = this.sandboxes.get(sandboxId);
    if (!record) return { ok: false, files: [], error: `Unknown sandboxId: ${sandboxId}` };
    if (!this.cuaBin) return { ok: false, files: [], error: 'sandbox runtime unavailable' };

    // List files in /workspace/out
    const listResult = await this.exec.exec(
      `"${this.cuaBin}" sb exec "${sandboxId}" -- sh -lc "find /workspace/out -type f 2>/dev/null | head -200"`,
      { timeoutMs: 15000 }
    );
    if (!listResult.ok) return { ok: false, files: [], error: listResult.stderr || 'list failed' };

    const files = String(listResult.stdout || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    if (files.length === 0) return { ok: true, files: [] };

    // Sync out the entire /workspace/out directory
    const outDir = path.join(localDir, 'sandbox-out');
    fs.mkdirSync(outDir, { recursive: true });
    const syncResult = await this.syncOutFromSandbox(sandboxId, '/workspace/out', outDir);
    if (!syncResult.ok) return { ok: false, files, error: syncResult.error };

    // List collected files locally
    const collected: string[] = [];
    const walk = (dir: string) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else collected.push(path.relative(localDir, full));
      }
    };
    try { walk(outDir); } catch { /* ignore */ }

    return { ok: true, files: collected };
  }

  private async destroySandbox(sandboxId: string): Promise<void> {
    this.sandboxes.delete(sandboxId);
    if (!this.cuaBin) return;
    try {
      await this.exec.exec(`"${this.cuaBin}" sb rm -f "${sandboxId}"`, { timeoutMs: 10000 });
    } catch {
      // best-effort cleanup
    }
  }

  async destroyWorkerSandboxes(workerId: string): Promise<number> {
    if (!workerId) return 0;
    let destroyed = 0;
    for (const [id, record] of Array.from(this.sandboxes.entries())) {
      if (record.workerId !== workerId) continue;
      await this.destroySandbox(id);
      destroyed += 1;
    }
    return destroyed;
  }

  async destroyRunSandboxes(runId: string): Promise<number> {
    if (!runId) return 0;
    let destroyed = 0;
    for (const [id, record] of Array.from(this.sandboxes.entries())) {
      if (record.runId !== runId) continue;
      await this.destroySandbox(id);
      destroyed += 1;
    }
    return destroyed;
  }

  async destroyAllSandboxes(): Promise<number> {
    const count = this.sandboxes.size;
    for (const id of Array.from(this.sandboxes.keys())) {
      await this.destroySandbox(id);
    }
    return count;
  }

  listSandboxes(): SandboxRecord[] {
    return Array.from(this.sandboxes.values());
  }
}

export interface DesktopDriverCallResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  error?: string;
  /** Structured error code when the driver blocks an action (e.g. foreground_required). */
  code?: string;
  /** Human-readable hint for the blocked action. */
  hint?: string;
}

const FOREGROUND_BLOCK_MARKERS = [
  'background_unavailable',
  'ax_window_unresolved',
  'foreground_required',
];

export class VeloDesktopDriverClient {
  private readonly exec: ExecRunner;
  private readonly driverBin: string | null;
  private readonly runtimeDir: string | null;

  constructor(options?: VeloRuntimeOptions) {
    this.exec = options?.execRunner ?? defaultExecRunner();
    this.runtimeDir = resolveRuntimeBinDir(options?.bundledRuntimeDir);
    this.driverBin = options?.driverBin !== undefined ? options.driverBin : findBinary('cua-driver', this.runtimeDir);
  }

  get isAvailable(): boolean {
    return this.driverBin !== null;
  }

  get permissionMode(): 'bounded' | 'unrestricted' | 'none' {
    return this.driverBin ? 'bounded' : 'none';
  }

  async call(
    action: string,
    params?: Record<string, unknown>,
    allowForeground = false
  ): Promise<DesktopDriverCallResult> {
    if (!this.driverBin) {
      return {
        ok: false,
        stdout: '',
        stderr: '',
        exitCode: null,
        error: 'Velo desktop driver is not available on this system',
      };
    }

    // Default to background delivery mode (never steal the user's mouse/focus)
    const mergedParams = { ...(params || {}) };
    if (!mergedParams.delivery_mode) {
      mergedParams.delivery_mode = 'background';
    }

    const paramsStr = ` ${JSON.stringify(mergedParams)}`;
    const cmd = `"${this.driverBin}" call ${action}${paramsStr}`;

    try {
      const result = await this.exec.exec(cmd, {
        timeoutMs: 15000,
        env: { CUA_DRIVER_PERMISSION_MODE: 'bounded' },
      });
      // Guardrail: detect foreground_required / background_unavailable / ax_window_unresolved
      const combinedOutput = `${result.stdout} ${result.stderr}`;
      const isForegroundBlocked = FOREGROUND_BLOCK_MARKERS.some((m) =>
        combinedOutput.toLowerCase().includes(m)
      );
      if (isForegroundBlocked && !allowForeground) {
        return {
          ok: false,
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
          code: 'foreground_blocked',
          hint: '该应用不支持后台操控，请改用独立沙箱或经用户确认后开启前台授权',
        };
      }
      return {
        ok: result.ok,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        error: result.error,
      };
    } catch (err) {
      return {
        ok: false,
        stdout: '',
        stderr: '',
        exitCode: null,
        error: (err as Error).message,
      };
    }
  }

  /**
   * Batch multiple desktop steps in a single cua-driver call.
   * Each step is { action: string, params?: Record<string, unknown> }.
   * The foreground guardrail applies to the entire batch.
   */
  async runSteps(
    steps: Array<{ action: string; params?: Record<string, unknown> }>,
    allowForeground = false
  ): Promise<DesktopDriverCallResult> {
    if (!this.driverBin) {
      return {
        ok: false,
        stdout: '',
        stderr: '',
        exitCode: null,
        error: 'Velo desktop driver is not available on this system',
      };
    }
    const normalizedSteps = steps.map((s) => ({
      action: s.action,
      params: {
        delivery_mode: 'background',
        ...(s.params || {}),
      },
    }));
    const stepsStr = JSON.stringify(normalizedSteps);
    const cmd = `"${this.driverBin}" call run_steps ${stepsStr}`;
    try {
      const result = await this.exec.exec(cmd, {
        timeoutMs: 30000,
        env: { CUA_DRIVER_PERMISSION_MODE: 'bounded' },
      });
      const combinedOutput = `${result.stdout} ${result.stderr}`;
      const isForegroundBlocked = FOREGROUND_BLOCK_MARKERS.some((m) =>
        combinedOutput.toLowerCase().includes(m)
      );
      if (isForegroundBlocked && !allowForeground) {
        return {
          ok: false,
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.exitCode,
          code: 'foreground_blocked',
          hint: '该应用不支持后台操控，请改用独立沙箱或经用户确认后开启前台授权',
        };
      }
      return {
        ok: result.ok,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        error: result.error,
      };
    } catch (err) {
      return {
        ok: false,
        stdout: '',
        stderr: '',
        exitCode: null,
        error: (err as Error).message,
      };
    }
  }

  async mcpStdioInitialize(): Promise<DesktopDriverCallResult> {
    if (!this.driverBin) {
      return {
        ok: false,
        stdout: '',
        stderr: '',
        exitCode: null,
        error: 'Velo desktop driver is not available on this system',
      };
    }

    const cmd = `"${this.driverBin}" mcp`;
    try {
      const result = await this.exec.exec(cmd, {
        timeoutMs: 5000,
        env: { CUA_DRIVER_PERMISSION_MODE: 'bounded' },
      });
      return {
        ok: result.ok,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        error: result.error,
      };
    } catch (err) {
      return {
        ok: false,
        stdout: '',
        stderr: '',
        exitCode: null,
        error: (err as Error).message,
      };
    }
  }
}

/**
 * Offline macOS Vision OCR helper shared by both API engines and the unified
 * VeloSwarm MCP Server (`desktop_ocr_region`).
 */
export async function runVisionOcr(
  imagePath: string,
  cropRatio?: number
): Promise<{ ok: boolean; texts?: Array<{ text: string; bbox: number[] }>; error?: string; code?: string; hint?: string }> {
  if (process.platform !== 'darwin') {
    return {
      ok: false,
      error: 'unsupported',
      code: 'PLATFORM_NOT_SUPPORTED',
      hint: 'desktop_ocr_region requires macOS (Vision framework)',
    };
  }
  if (!fs.existsSync(imagePath)) {
    return { ok: false, error: `Image not found: ${imagePath}` };
  }

  const tmpSwift = path.join(os.tmpdir(), `velo-ocr-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.swift`);
  const safeCrop = cropRatio !== undefined && Number.isFinite(cropRatio) && cropRatio > 0 && cropRatio < 1 ? cropRatio : undefined;
  const cropLine = safeCrop !== undefined
    ? `let cropRect = CGRect(x: 0, y: Int(img.size.height * (1.0 - ${safeCrop})), width: Int(img.size.width), height: Int(img.size.height * ${safeCrop})); let activeCgImg = cgImg.cropping(to: cropRect) ?? cgImg`
    : 'let activeCgImg = cgImg';

  const swiftSource = `#!/usr/bin/swift
import Vision
import AppKit

let path = "${imagePath.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"
guard let img = NSImage(contentsOfFile: path), let cgImg = img.cgImage(forProposedRect: nil, context: nil) else {
    print("ERROR:cannot_load_image")
    exit(1)
}
${cropLine}
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
let handler = VNImageRequestHandler(cgImage: activeCgImg, options: [:])
do {
    try handler.perform([request])
    guard let results = request.results else {
        print("ERROR:no_results")
        exit(0)
    }
    var output: [[String]] = []
    for obs in results {
        for top in obs.topCandidates(1) {
            let bbox = obs.boundingBox
            output.append(["\\(top.string)", "\\(bbox.origin.x)", "\\(bbox.origin.y)", "\\(bbox.size.width)", "\\(bbox.size.height)"])
        }
    }
    print(output.description)
} catch {
    print("ERROR:\\(error.localizedDescription)")
    exit(1)
}
`;

  try {
    fs.writeFileSync(tmpSwift, swiftSource, 'utf-8');
    const result = cp.spawnSync('swift', [tmpSwift], { encoding: 'utf-8', timeout: 15000 });
    const stdout = String(result.stdout || '');
    const stderr = String(result.stderr || '');

    if (result.status !== 0 || stdout.startsWith('ERROR:')) {
      return { ok: false, error: stdout.startsWith('ERROR:') ? stdout.slice(6) : stderr || `OCR failed (exit ${result.status})` };
    }

    try {
      const parsed = JSON.parse(stdout.trim());
      if (!Array.isArray(parsed)) return { ok: false, error: 'OCR returned non-array' };
      const texts = parsed.map((item: unknown) => {
        const arr = item as string[];
        return {
          text: arr[0] || '',
          bbox: arr.slice(1).map((s) => parseFloat(s) || 0),
        };
      });
      return { ok: true, texts };
    } catch {
      return { ok: false, error: 'OCR returned invalid JSON' };
    }
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  } finally {
    try { if (fs.existsSync(tmpSwift)) fs.unlinkSync(tmpSwift); } catch { /* ignore */ }
  }
}

export function createVeloRuntime(options?: VeloRuntimeOptions): {
  sandboxManager: VeloSandboxManager;
  desktopDriver: VeloDesktopDriverClient;
  detectCapabilities: () => Promise<RuntimeCapabilities>;
} {
  return {
    sandboxManager: new VeloSandboxManager(options),
    desktopDriver: new VeloDesktopDriverClient(options),
    detectCapabilities: () => detectRuntimeCapabilities(options),
  };
}

export type { FleetIsolationMode };
