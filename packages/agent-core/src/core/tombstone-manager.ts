import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { FleetWorkerResourceState } from '@synapse/shared-protocol';
import type { BrowserProfileMode, VeloBrowserManager } from './browser-runtime';
import type { VeloSandboxManager } from './velo-runtime';

export interface TombstoneBrowserSnapshot {
  url: string;
  cookies: Array<Record<string, unknown>>;
  localStorage: Record<string, string>;
  lastThumbDataUrl: string | null;
  viewport?: { w: number; h: number };
  profileMode?: BrowserProfileMode;
  cdpUrl?: string;
}

export interface TombstoneSandboxSnapshot {
  sandboxId: string;
  image?: string;
  terminalTail: string[];
  lastThumbDataUrl?: string | null;
  outDir?: string;
}

export interface TombstoneWorkerSnapshot {
  runId: string;
  workerId: string;
  savedAt: string;
  browser?: TombstoneBrowserSnapshot;
  sandbox?: TombstoneSandboxSnapshot;
}

export interface VeloTombstoneManagerOptions {
  browserManager?: VeloBrowserManager;
  sandboxManager?: VeloSandboxManager;
  /** Optional directory for persisted tombstone snapshots (`<stateDir>/tombstones/<runId>/<workerId>.json`). */
  stateDir?: string;
  /** Global active browser concurrency cap (default 4). */
  maxActiveBrowsers?: number;
  /** Global active sandbox concurrency cap (default 4). */
  maxActiveSandboxes?: number;
  /** Return true if the given active worker is idle/eligible for LRU eviction. */
  isEvictable?: (workerId: string) => boolean;
  /** Notified whenever a worker resource state transitions. */
  onStateChange?: (workerId: string, runId: string, state: FleetWorkerResourceState) => void;
}

interface ActiveBrowserSlot {
  runId: string;
  workerId: string;
  lastUsedAtMs: number;
  profileMode?: BrowserProfileMode;
  cdpUrl?: string;
}

interface ActiveSandboxSlot {
  runId: string;
  workerId: string;
  sandboxId: string;
  image?: string;
  lastUsedAtMs: number;
}

function safePathSegment(raw: string): string {
  const cleaned = String(raw || '').replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned || 'default';
}

/**
 * Apple-style Tombstone Resource Scheduler for VeloSwarm.
 *
 * Enforces global concurrency caps across active browser tabs/processes and
 * container sandboxes. Idle workers are tombstoned (state serialized to disk
 * or memory, real browser/sandbox immediately terminated to reclaim RAM) and
 * seamlessly thawed when woken by QA re-verify, follow-ups, or human takeover.
 */
export class VeloTombstoneManager {
  private readonly browserManager?: VeloBrowserManager;
  private readonly sandboxManager?: VeloSandboxManager;
  private readonly stateDir: string | null;
  readonly maxActiveBrowsers: number;
  readonly maxActiveSandboxes: number;
  private readonly isEvictable?: (workerId: string) => boolean;
  private readonly onStateChange?: (workerId: string, runId: string, state: FleetWorkerResourceState) => void;

  private readonly activeBrowsers = new Map<string /* workerId */, ActiveBrowserSlot>();
  private readonly activeSandboxes = new Map<string /* workerId */, ActiveSandboxSlot>();
  private readonly snapshots = new Map<string /* workerId */, TombstoneWorkerSnapshot>();
  private readonly states = new Map<string /* workerId */, FleetWorkerResourceState>();

  constructor(options: VeloTombstoneManagerOptions = {}) {
    this.browserManager = options.browserManager;
    this.sandboxManager = options.sandboxManager;
    this.stateDir = options.stateDir ? path.resolve(options.stateDir) : null;
    // Adaptive RAM budget: keep <=18GB hosts (e.g. 16GB Macs) cool & responsive without swap thrashing
    const isConstrainedMemoryHost = os.totalmem() <= 18 * 1024 * 1024 * 1024;
    const defaultMaxBrowsers = isConstrainedMemoryHost ? 2 : 4;
    const defaultMaxSandboxes = isConstrainedMemoryHost ? 1 : 3;
    this.maxActiveBrowsers = Math.max(1, options.maxActiveBrowsers ?? defaultMaxBrowsers);
    this.maxActiveSandboxes = Math.max(1, options.maxActiveSandboxes ?? defaultMaxSandboxes);
    this.isEvictable = options.isEvictable;
    this.onStateChange = options.onStateChange;
  }

  getSnapshotPath(runId: string, workerId: string): string | null {
    if (!this.stateDir) return null;
    return path.join(
      this.stateDir,
      'tombstones',
      safePathSegment(runId),
      `${safePathSegment(workerId)}.json`
    );
  }

  getState(workerId: string): FleetWorkerResourceState | undefined {
    return this.states.get(workerId);
  }

  getSnapshot(workerId: string, runId?: string): TombstoneWorkerSnapshot | null {
    const inMem = this.snapshots.get(workerId);
    if (inMem) return inMem;
    if (runId && this.stateDir) {
      const fp = this.getSnapshotPath(runId, workerId);
      if (fp && fs.existsSync(fp)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(fp, 'utf-8')) as TombstoneWorkerSnapshot;
          this.snapshots.set(workerId, parsed);
          return parsed;
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  getActiveCounts(): { browsers: number; sandboxes: number; tombstoned: number } {
    return {
      browsers: this.activeBrowsers.size,
      sandboxes: this.activeSandboxes.size,
      tombstoned: this.snapshots.size,
    };
  }

  private setState(workerId: string, runId: string, state: FleetWorkerResourceState): void {
    this.states.set(workerId, state);
    try {
      this.onStateChange?.(workerId, runId, state);
    } catch {
      // non-fatal observer hook
    }
  }

  private persistSnapshot(snap: TombstoneWorkerSnapshot): void {
    this.snapshots.set(snap.workerId, snap);
    const fp = this.getSnapshotPath(snap.runId, snap.workerId);
    if (!fp) return;
    try {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, JSON.stringify(snap, null, 2), 'utf-8');
    } catch {
      // non-fatal disk write failure; memory snapshot remains authoritative
    }
  }

  private removeSnapshotFile(runId: string, workerId: string): void {
    const fp = this.getSnapshotPath(runId, workerId);
    if (!fp) return;
    try {
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
      const runDir = path.dirname(fp);
      if (fs.existsSync(runDir) && fs.readdirSync(runDir).length === 0) {
        fs.rmdirSync(runDir);
      }
    } catch {
      // best-effort file removal
    }
  }

  private pickEvictionVictim<T extends { workerId: string; lastUsedAtMs: number }>(
    pool: Map<string, T>,
    excludeWorkerId: string
  ): T | null {
    const candidates = Array.from(pool.values()).filter((s) => s.workerId !== excludeWorkerId);
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.lastUsedAtMs - b.lastUsedAtMs);
    if (this.isEvictable) {
      const evictable = candidates.find((c) => this.isEvictable!(c.workerId));
      if (evictable) return evictable;
    }
    return candidates[0];
  }

  /**
   * Ensure there is capacity in the global browser pool before launching a new
   * browser session. Evicts/tombstones the oldest eligible worker if full.
   */
  async acquireBrowserSlot(
    workerId: string,
    runId: string,
    opts?: { profileMode?: BrowserProfileMode; cdpUrl?: string }
  ): Promise<{ evictedWorkerIds: string[] }> {
    const evictedWorkerIds: string[] = [];
    const existing = this.activeBrowsers.get(workerId);
    if (existing) {
      existing.lastUsedAtMs = Date.now();
      return { evictedWorkerIds };
    }

    while (this.activeBrowsers.size >= this.maxActiveBrowsers) {
      const victim = this.pickEvictionVictim(this.activeBrowsers, workerId);
      if (!victim) break;
      await this.tombstoneWorker(victim.workerId, { runId: victim.runId, browserOnly: true });
      this.activeBrowsers.delete(victim.workerId);
      evictedWorkerIds.push(victim.workerId);
    }

    this.activeBrowsers.set(workerId, {
      runId,
      workerId,
      lastUsedAtMs: Date.now(),
      profileMode: opts?.profileMode,
      cdpUrl: opts?.cdpUrl,
    });
    this.setState(workerId, runId, 'active');
    return { evictedWorkerIds };
  }

  registerActiveBrowser(
    workerId: string,
    runId: string,
    opts?: { profileMode?: BrowserProfileMode; cdpUrl?: string }
  ): void {
    this.activeBrowsers.set(workerId, {
      runId,
      workerId,
      lastUsedAtMs: Date.now(),
      profileMode: opts?.profileMode,
      cdpUrl: opts?.cdpUrl,
    });
    this.setState(workerId, runId, 'active');
  }

  /**
   * Ensure there is capacity in the global sandbox pool before creating a new
   * container sandbox. Evicts/tombstones the oldest eligible worker if full.
   */
  async acquireSandboxSlot(
    workerId: string,
    runId: string,
    opts?: { sandboxId?: string; image?: string; outDir?: string }
  ): Promise<{ evictedWorkerIds: string[] }> {
    const evictedWorkerIds: string[] = [];
    const existing = this.activeSandboxes.get(workerId);
    if (existing) {
      existing.lastUsedAtMs = Date.now();
      return { evictedWorkerIds };
    }

    while (this.activeSandboxes.size >= this.maxActiveSandboxes) {
      const victim = this.pickEvictionVictim(this.activeSandboxes, workerId);
      if (!victim) break;
      await this.tombstoneWorker(victim.workerId, {
        runId: victim.runId,
        outDir: opts?.outDir,
        sandboxOnly: true,
      });
      this.activeSandboxes.delete(victim.workerId);
      evictedWorkerIds.push(victim.workerId);
    }

    this.activeSandboxes.set(workerId, {
      runId,
      workerId,
      sandboxId: opts?.sandboxId || '',
      image: opts?.image,
      lastUsedAtMs: Date.now(),
    });
    this.setState(workerId, runId, 'active');
    return { evictedWorkerIds };
  }

  registerActiveSandbox(workerId: string, runId: string, sandboxId: string, image?: string): void {
    this.activeSandboxes.set(workerId, {
      runId,
      workerId,
      sandboxId,
      image,
      lastUsedAtMs: Date.now(),
    });
    this.setState(workerId, runId, 'active');
  }

  /**
   * Tombstone a worker: snapshot browser state (URL, cookies, localStorage,
   * thumbnail) and/or sandbox state (/workspace/out sync, metadata, terminal
   * tail), then immediately close the live browser and destroy the container
   * to reclaim RAM.
   */
  async tombstoneWorker(
    workerId: string,
    opts?: {
      runId?: string;
      outDir?: string;
      lastSandboxThumbDataUrl?: string | null;
      browserOnly?: boolean;
      sandboxOnly?: boolean;
    }
  ): Promise<TombstoneWorkerSnapshot | null> {
    const prev = this.snapshots.get(workerId);
    const activeBrowser = this.activeBrowsers.get(workerId);
    const activeSandbox = this.activeSandboxes.get(workerId);
    let resolvedRunId = opts?.runId || activeBrowser?.runId || activeSandbox?.runId || prev?.runId || '';

    let browserSnap: TombstoneBrowserSnapshot | undefined = prev?.browser;
    let sandboxSnap: TombstoneSandboxSnapshot | undefined = prev?.sandbox;
    let capturedAnything = false;

    if (!opts?.sandboxOnly && this.browserManager) {
      const captured = await this.browserManager.captureBrowserState(workerId);
      if (captured) {
        resolvedRunId = resolvedRunId || captured.runId;
        browserSnap = {
          url: captured.url,
          cookies: captured.cookies,
          localStorage: captured.localStorage,
          lastThumbDataUrl: captured.lastThumbDataUrl,
          viewport: captured.viewport,
          profileMode: captured.profileMode,
          cdpUrl: activeBrowser?.cdpUrl,
        };
        await this.browserManager.closeWorkerBrowser(workerId);
        this.activeBrowsers.delete(workerId);
        capturedAnything = true;
      } else {
        this.activeBrowsers.delete(workerId);
      }
    }

    if (!opts?.browserOnly && this.sandboxManager) {
      const sbRecord = this.sandboxManager.getWorkerSandbox(workerId);
      if (sbRecord) {
        resolvedRunId = resolvedRunId || sbRecord.runId;
        if (opts?.outDir) {
          try {
            await this.sandboxManager.collectSandboxOutputs(sbRecord.sandboxId, opts.outDir);
          } catch {
            // best-effort artifact sync before destruction
          }
        }
        const terminalTail = this.sandboxManager.getSandboxTerminalTail(sbRecord.sandboxId);
        sandboxSnap = {
          sandboxId: sbRecord.sandboxId,
          image: sbRecord.image || activeSandbox?.image,
          terminalTail,
          lastThumbDataUrl: opts?.lastSandboxThumbDataUrl ?? prev?.sandbox?.lastThumbDataUrl ?? null,
          outDir: opts?.outDir,
        };
        await this.sandboxManager.destroyWorkerSandboxes(workerId);
        this.activeSandboxes.delete(workerId);
        capturedAnything = true;
      } else {
        this.activeSandboxes.delete(workerId);
      }
    }

    if (!capturedAnything && !prev) {
      return null;
    }

    const snapshot: TombstoneWorkerSnapshot = {
      runId: resolvedRunId || 'default',
      workerId,
      savedAt: new Date().toISOString(),
      ...(browserSnap ? { browser: browserSnap } : {}),
      ...(sandboxSnap ? { sandbox: sandboxSnap } : {}),
    };

    this.persistSnapshot(snapshot);
    this.setState(workerId, snapshot.runId, 'tombstoned');
    return snapshot;
  }

  /**
   * Thaw a tombstoned worker: acquire a concurrency slot, relaunch/reattach
   * browser session & restore URL/cookies/localStorage, or recreate sandbox
   * and restore terminal tail; mark worker active again.
   */
  async thawWorker(
    workerId: string,
    opts?: {
      runId?: string;
      profileMode?: BrowserProfileMode;
      cdpUrl?: string;
      syncFromDir?: string;
    }
  ): Promise<{
    ok: boolean;
    browserRestored: boolean;
    sandboxRestored: boolean;
    sandboxId?: string;
    error?: string;
  }> {
    const snap = this.getSnapshot(workerId, opts?.runId);
    if (!snap) {
      return { ok: false, browserRestored: false, sandboxRestored: false, error: `No tombstone snapshot for worker ${workerId}` };
    }

    const runId = opts?.runId || snap.runId;
    this.setState(workerId, runId, 'thawing');

    let browserRestored = false;
    let sandboxRestored = false;
    let restoredSandboxId: string | undefined;

    if (snap.browser && this.browserManager) {
      const profileMode = opts?.profileMode || snap.browser.profileMode || 'isolated';
      const cdpUrl = opts?.cdpUrl || snap.browser.cdpUrl;
      await this.acquireBrowserSlot(workerId, runId, { profileMode, cdpUrl });
      const attached = await this.browserManager.attachOrLaunchSession({
        runId,
        workerId,
        profileMode,
        cdpUrl,
      });
      if (!attached.ok) {
        this.activeBrowsers.delete(workerId);
        this.setState(workerId, runId, 'tombstoned');
        return {
          ok: false,
          browserRestored: false,
          sandboxRestored: false,
          error: attached.error || 'Failed to relaunch browser during thaw',
        };
      }
      await this.browserManager.restoreBrowserState(workerId, {
        url: snap.browser.url,
        cookies: snap.browser.cookies,
        localStorage: snap.browser.localStorage,
      });
      browserRestored = true;
    }

    if (snap.sandbox && this.sandboxManager) {
      await this.acquireSandboxSlot(workerId, runId, { image: snap.sandbox.image });
      const created = await this.sandboxManager.createWorkerSandbox({
        runId,
        workerId,
        image: snap.sandbox.image,
      });
      if (created.ok && created.sandboxId) {
        restoredSandboxId = created.sandboxId;
        this.registerActiveSandbox(workerId, runId, created.sandboxId, snap.sandbox.image);
        if (snap.sandbox.terminalTail.length > 0) {
          this.sandboxManager.restoreTerminalTail(created.sandboxId, snap.sandbox.terminalTail);
        }
        if (opts?.syncFromDir) {
          try {
            await this.sandboxManager.syncToSandbox(created.sandboxId, opts.syncFromDir);
          } catch {
            // best-effort re-sync
          }
        }
        sandboxRestored = true;
      } else {
        this.activeSandboxes.delete(workerId);
      }
    }

    this.snapshots.delete(workerId);
    this.removeSnapshotFile(snap.runId, workerId);
    this.setState(workerId, runId, 'active');

    return {
      ok: browserRestored || sandboxRestored,
      browserRestored,
      sandboxRestored,
      sandboxId: restoredSandboxId,
    };
  }

  /** Delete one worker's tombstone snapshot and release its slot bookkeeping. */
  async reapWorker(workerId: string, runId?: string): Promise<void> {
    const snap = this.snapshots.get(workerId);
    const resolvedRunId = runId || snap?.runId || this.activeBrowsers.get(workerId)?.runId || this.activeSandboxes.get(workerId)?.runId || '';
    this.snapshots.delete(workerId);
    this.activeBrowsers.delete(workerId);
    this.activeSandboxes.delete(workerId);
    if (resolvedRunId) {
      this.removeSnapshotFile(resolvedRunId, workerId);
      this.setState(workerId, resolvedRunId, 'reaped');
    } else {
      this.states.set(workerId, 'reaped');
    }
  }

  /** Delete all persisted tombstone snapshots and release all slots for a run. */
  async reapRun(runId: string): Promise<number> {
    const cleanRunId = String(runId || '').trim();
    if (!cleanRunId) return 0;
    let reaped = 0;

    for (const [workerId, snap] of Array.from(this.snapshots.entries())) {
      if (snap.runId !== cleanRunId) continue;
      this.snapshots.delete(workerId);
      this.setState(workerId, cleanRunId, 'reaped');
      reaped += 1;
    }
    for (const [workerId, slot] of Array.from(this.activeBrowsers.entries())) {
      if (slot.runId === cleanRunId) this.activeBrowsers.delete(workerId);
    }
    for (const [workerId, slot] of Array.from(this.activeSandboxes.entries())) {
      if (slot.runId === cleanRunId) this.activeSandboxes.delete(workerId);
    }

    if (this.stateDir) {
      const runDir = path.join(this.stateDir, 'tombstones', safePathSegment(cleanRunId));
      try {
        if (fs.existsSync(runDir)) {
          fs.rmSync(runDir, { recursive: true, force: true });
        }
      } catch {
        // best-effort cleanup
      }
    }

    return reaped;
  }

  /** Delete ALL tombstone snapshots and release ALL slots (zero residue). */
  async reapAll(): Promise<number> {
    const count = this.snapshots.size;
    for (const [workerId, snap] of Array.from(this.snapshots.entries())) {
      this.setState(workerId, snap.runId, 'reaped');
    }
    this.snapshots.clear();
    this.activeBrowsers.clear();
    this.activeSandboxes.clear();

    if (this.stateDir) {
      const rootDir = path.join(this.stateDir, 'tombstones');
      try {
        if (fs.existsSync(rootDir)) {
          fs.rmSync(rootDir, { recursive: true, force: true });
        }
      } catch {
        // best-effort cleanup
      }
    }

    return count;
  }
}
