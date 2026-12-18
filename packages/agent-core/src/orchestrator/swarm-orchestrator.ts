import type {
  SwarmRunState,
  SwarmSharedNote,
  SwarmStrategy,
  SwarmSubtaskSpec,
  SwarmWorkerUpdate,
  WorkspaceAdapter,
} from '@synapse/shared-protocol';
import type { PrivacyGuard } from '../core/privacy';
import { normalizeRelPath } from '../core/utils';

export interface SwarmWriteConflict {
  file: string;
  workers: string[];
}

export class SwarmWriteConflictError extends Error {
  constructor(public readonly conflicts: SwarmWriteConflict[]) {
    const details = conflicts
      .map((c) => `"${c.file}" claimed by [${c.workers.join(', ')}]`)
      .join('; ');
    super(`Swarm write-file mutex violation: ${details}`);
    this.name = 'SwarmWriteConflictError';
  }
}

export class SwarmDagCycleError extends Error {
  constructor(public readonly cycle: string[]) {
    super(`Swarm DAG cycle detected: ${cycle.join(' -> ')}`);
    this.name = 'SwarmDagCycleError';
  }
}

export class SwarmDagInvalidDependencyError extends Error {
  constructor(public readonly workerId: string, public readonly missingDependency: string) {
    super(`Swarm worker "${workerId}" depends on unknown worker "${missingDependency}"`);
    this.name = 'SwarmDagInvalidDependencyError';
  }
}

export class SwarmAbortedError extends Error {
  constructor(message = 'Swarm run aborted') {
    super(message);
    this.name = 'SwarmAbortedError';
  }
}

export type SwarmDecomposer = (input: {
  runId: string;
  prompt: string;
  maxConcurrency: number;
  signal?: AbortSignal;
}) => Promise<SwarmSubtaskSpec[]>;

export type SwarmWorkerRunner = (input: {
  runId: string;
  workspaceId: string;
  subtask: SwarmSubtaskSpec;
  workspace: WorkspaceAdapter;
  privacy?: PrivacyGuard;
  signal?: AbortSignal;
  dependencyOutputs: Record<string, string>;
  sharedNotes: SwarmSharedNote[];
  reportProgress: (progress: string) => void;
  reportMeta: (
    patch: Partial<
      Pick<
        SwarmWorkerUpdate,
        'engineMode' | 'botId' | 'botName' | 'worktreeBranch' | 'worktreePath' | 'proposalIds'
      >
    >
  ) => void;
}) => Promise<{
  outputSummary: string;
  rawOutput?: string;
  sharedNote?: string;
  proposalIds?: string[];
}>;

export type SwarmSynthesizer = (input: {
  runId: string;
  prompt: string;
  workers: SwarmWorkerUpdate[];
  outputs: Record<string, string>;
  sharedNotes: SwarmSharedNote[];
  signal?: AbortSignal;
}) => Promise<string>;

export interface SwarmOrchestratorDeps {
  workspace: WorkspaceAdapter;
  privacy?: PrivacyGuard;
}

export interface SwarmRunOptions {
  runId?: string;
  prompt: string;
  strategy?: SwarmStrategy;
  worktreeIsolated?: boolean;
  allowOverlappingWrites?: boolean;
  subtasks?: SwarmSubtaskSpec[];
  decomposer?: SwarmDecomposer;
  workerRunner: SwarmWorkerRunner;
  synthesizer?: SwarmSynthesizer;
  maxConcurrency?: number;
  signal?: AbortSignal;
  onWorkerUpdate?: (update: SwarmWorkerUpdate) => void | Promise<void>;
  onStateChange?: (state: SwarmRunState) => void | Promise<void>;
}

/**
 * Validate worker dependency DAG: rejects unknown worker references, self-dependencies,
 * and directed cycles before launching any workers.
 */
export function validateSwarmDag(subtasks: SwarmSubtaskSpec[]): void {
  const byId = new Map<string, SwarmSubtaskSpec>();
  for (const task of subtasks) {
    byId.set(task.workerId, task);
  }

  for (const task of subtasks) {
    for (const dep of task.dependsOn || []) {
      if (dep === task.workerId) {
        throw new SwarmDagCycleError([task.workerId, task.workerId]);
      }
      if (!byId.has(dep)) {
        throw new SwarmDagInvalidDependencyError(task.workerId, dep);
      }
    }
  }

  // 0 = unvisited, 1 = visiting, 2 = visited
  const color = new Map<string, number>();
  const stack: string[] = [];

  const dfs = (id: string): void => {
    color.set(id, 1);
    stack.push(id);
    const task = byId.get(id);
    for (const dep of task?.dependsOn || []) {
      const state = color.get(dep) || 0;
      if (state === 1) {
        const cycleStart = stack.indexOf(dep);
        throw new SwarmDagCycleError([...stack.slice(cycleStart), dep]);
      }
      if (state === 0) {
        dfs(dep);
      }
    }
    stack.pop();
    color.set(id, 2);
  };

  for (const task of subtasks) {
    if ((color.get(task.workerId) || 0) === 0) {
      dfs(task.workerId);
    }
  }
}

/**
 * Enforce strict write-file mutual exclusion across all swarm subtasks before any worker launches.
 * Rejects exact path duplicates as well as overlapping parent/child directory write scopes.
 */
export function validateSwarmWriteMutex(subtasks: SwarmSubtaskSpec[]): void {
  const claims: Array<{ workerId: string; normPath: string; rawPath: string }> = [];

  for (const task of subtasks) {
    const seenForWorker = new Set<string>();
    for (const rawFile of task.writeFiles || []) {
      const norm = normalizeRelPath(rawFile).toLowerCase();
      if (!norm || seenForWorker.has(norm)) continue;
      seenForWorker.add(norm);
      claims.push({ workerId: task.workerId, normPath: norm, rawPath: rawFile });
    }
  }

  const conflictMap = new Map<string, Set<string>>();
  for (let i = 0; i < claims.length; i += 1) {
    for (let j = i + 1; j < claims.length; j += 1) {
      const a = claims[i];
      const b = claims[j];
      if (a.workerId === b.workerId) continue;
      const overlaps =
        a.normPath === b.normPath ||
        a.normPath.startsWith(`${b.normPath}/`) ||
        b.normPath.startsWith(`${a.normPath}/`);
      if (overlaps) {
        const key = a.normPath.length <= b.normPath.length ? a.normPath : b.normPath;
        const set = conflictMap.get(key) || new Set<string>();
        set.add(a.workerId);
        set.add(b.workerId);
        conflictMap.set(key, set);
      }
    }
  }

  if (conflictMap.size > 0) {
    const conflicts: SwarmWriteConflict[] = Array.from(conflictMap.entries()).map(
      ([file, workerSet]) => ({
        file,
        workers: Array.from(workerSet),
      })
    );
    throw new SwarmWriteConflictError(conflicts);
  }
}

function buildDefaultSynthesis(
  prompt: string,
  workers: SwarmWorkerUpdate[],
  outputs: Record<string, string>
): string {
  const completedCount = workers.filter((w) => w.status === 'completed').length;
  const failedCount = workers.filter((w) => w.status === 'failed').length;
  const lines: string[] = [
    `# Swarm Synthesis`,
    '',
    `> Task: ${prompt}`,
    `> Workers: ${completedCount}/${workers.length} completed${failedCount > 0 ? `, ${failedCount} failed` : ''}`,
    '',
  ];

  for (const worker of workers) {
    lines.push(`## ${worker.role} (\`${worker.workerId}\`) - ${worker.status}`);
    if (worker.writeFiles.length > 0) {
      lines.push(`- Write scope: ${worker.writeFiles.map((f) => `\`${f}\``).join(', ')}`);
    }
    const detail = outputs[worker.workerId] || worker.outputSummary || worker.error || worker.progress;
    if (detail) {
      lines.push('', detail.trim());
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}

export class SwarmOrchestrator {
  constructor(private readonly deps: SwarmOrchestratorDeps) {}

  async run(options: SwarmRunOptions): Promise<SwarmRunState> {
    const runId =
      options.runId ||
      `swarm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const workspaceId = this.deps.workspace.getWorkspaceId();
    const maxConcurrency = Math.max(1, Math.min(4, Math.floor(options.maxConcurrency ?? 4)));
    const strategy: SwarmStrategy = options.strategy || 'decompose';
    const worktreeIsolated = Boolean(options.worktreeIsolated);
    const allowOverlappingWrites =
      options.allowOverlappingWrites === true || worktreeIsolated || strategy === 'fanout';

    const state: SwarmRunState = {
      runId,
      workspaceId,
      maxConcurrency,
      strategy,
      worktreeIsolated,
      workers: [],
      sharedNotes: [],
      status: 'planning',
    };

    const emitState = async () => {
      if (options.onStateChange) {
        await options.onStateChange({
          ...state,
          workers: state.workers.map((w) => ({ ...w })),
          sharedNotes: (state.sharedNotes || []).map((n) => ({ ...n })),
        });
      }
    };

    const emitWorker = async (update: SwarmWorkerUpdate) => {
      if (options.onWorkerUpdate) {
        await options.onWorkerUpdate({ ...update });
      }
    };

    await emitState();

    if (options.signal?.aborted) {
      state.status = 'aborted';
      await emitState();
      return state;
    }

    let subtasks: SwarmSubtaskSpec[];
    if (Array.isArray(options.subtasks)) {
      subtasks = options.subtasks;
    } else if (options.decomposer) {
      subtasks = await options.decomposer({
        runId,
        prompt: options.prompt,
        maxConcurrency,
        signal: options.signal,
      });
    } else {
      throw new Error('SwarmOrchestrator requires either explicit subtasks or a decomposer callback.');
    }

    if (subtasks.length === 0) {
      state.status = 'completed';
      state.synthesis = 'No subtasks scheduled.';
      await emitState();
      return state;
    }

    // Validate DAG dependencies and (when not isolated/fanout) write-file mutual exclusion
    validateSwarmDag(subtasks);
    if (!allowOverlappingWrites) {
      validateSwarmWriteMutex(subtasks);
    }

    // Initialize queued state for all workers
    const workerMap = new Map<string, SwarmWorkerUpdate>();
    const taskMap = new Map<string, SwarmSubtaskSpec>();
    for (const task of subtasks) {
      const deps = Array.isArray(task.dependsOn) ? task.dependsOn.filter(Boolean) : [];
      const entry: SwarmWorkerUpdate = {
        runId,
        workspaceId,
        workerId: task.workerId,
        role: task.role,
        objective: task.objective,
        writeFiles: [...(task.writeFiles || [])],
        engineMode: task.engineMode,
        botId: task.botId,
        dependsOn: deps.length > 0 ? deps : undefined,
        status: 'queued',
        progress: deps.length > 0 ? `Waiting on ${deps.join(', ')}` : 'Queued',
      };
      state.workers.push(entry);
      workerMap.set(task.workerId, entry);
      taskMap.set(task.workerId, task);
      await emitWorker(entry);
    }

    state.status = 'running';
    await emitState();

    const outputs: Record<string, string> = {};
    const pendingIds = new Set<string>(subtasks.map((t) => t.workerId));
    const runningPromises = new Set<Promise<void>>();

    const markBlocked = async (workerId: string, failedDeps: string[]) => {
      pendingIds.delete(workerId);
      const entry = workerMap.get(workerId)!;
      entry.status = 'blocked';
      entry.progress = `Blocked by upstream: ${failedDeps.join(', ')}`;
      entry.error = `Skipped because dependency worker(s) did not succeed: ${failedDeps.join(', ')}`;
      entry.finishedAt = new Date().toISOString();
      await emitWorker(entry);
    };

    const launchWorker = (workerId: string): Promise<void> => {
      const task = taskMap.get(workerId)!;
      const entry = workerMap.get(workerId)!;

      const p = (async () => {
        if (options.signal?.aborted) {
          entry.status = 'aborted';
          entry.progress = 'Aborted before start';
          entry.finishedAt = new Date().toISOString();
          await emitWorker(entry);
          return;
        }

        const startedMs = Date.now();
        entry.status = 'running';
        entry.progress = 'Running';
        entry.startedAt = new Date(startedMs).toISOString();
        await emitWorker(entry);

        const dependencyOutputs: Record<string, string> = {};
        for (const depId of task.dependsOn || []) {
          if (outputs[depId]) {
            dependencyOutputs[depId] = outputs[depId];
          }
        }

        try {
          const res = await options.workerRunner({
            runId,
            workspaceId,
            subtask: task,
            workspace: this.deps.workspace,
            privacy: this.deps.privacy,
            signal: options.signal,
            dependencyOutputs,
            sharedNotes: (state.sharedNotes || []).map((n) => ({ ...n })),
            reportProgress: (progress: string) => {
              if (entry.status === 'running') {
                entry.progress = progress;
                void emitWorker(entry);
              }
            },
            reportMeta: (patch) => {
              Object.assign(entry, patch);
              void emitWorker(entry);
            },
          });

          const finishedMs = Date.now();
          entry.durationMs = Math.max(0, finishedMs - startedMs);
          entry.finishedAt = new Date(finishedMs).toISOString();

          if (options.signal?.aborted) {
            entry.status = 'aborted';
            entry.progress = 'Aborted';
          } else {
            entry.status = 'completed';
            entry.progress = 'Completed';
            entry.outputSummary = res.outputSummary;
            if (res.proposalIds && res.proposalIds.length > 0) {
              entry.proposalIds = [...res.proposalIds];
            }
            outputs[task.workerId] = res.rawOutput || res.outputSummary;

            const noteText = (res.sharedNote || res.outputSummary || '').trim();
            if (noteText) {
              state.sharedNotes = [
                ...(state.sharedNotes || []),
                {
                  id: `note_${task.workerId}_${finishedMs.toString(36)}`,
                  workerId: task.workerId,
                  role: task.role,
                  summary: noteText.slice(0, 400),
                  timestamp: entry.finishedAt,
                },
              ];
            }
          }
          await emitWorker(entry);
        } catch (err) {
          const finishedMs = Date.now();
          entry.durationMs = Math.max(0, finishedMs - startedMs);
          const isAbort =
            options.signal?.aborted ||
            err instanceof SwarmAbortedError ||
            (err instanceof Error && err.name === 'AbortError');
          entry.status = isAbort ? 'aborted' : 'failed';
          entry.error = (err as Error).message;
          entry.progress = isAbort ? 'Aborted' : 'Failed';
          entry.finishedAt = new Date(finishedMs).toISOString();
          await emitWorker(entry);
        }
      })();

      runningPromises.add(p);
      void p.finally(() => {
        runningPromises.delete(p);
      });
      return p;
    };

    // DAG scheduler loop respecting maxConcurrency and upstream dependencies
    while (pendingIds.size > 0 || runningPromises.size > 0) {
      if (options.signal?.aborted && pendingIds.size > 0) {
        for (const wid of Array.from(pendingIds)) {
          pendingIds.delete(wid);
          const entry = workerMap.get(wid)!;
          entry.status = 'aborted';
          entry.progress = 'Aborted before start';
          entry.finishedAt = new Date().toISOString();
          await emitWorker(entry);
        }
      }

      // Propagate upstream failures to blocked downstream workers
      let blockedAny = true;
      while (blockedAny) {
        blockedAny = false;
        for (const wid of Array.from(pendingIds)) {
          const deps = taskMap.get(wid)?.dependsOn || [];
          const failedDeps = deps.filter((depId) => {
            const st = workerMap.get(depId)?.status;
            return st === 'failed' || st === 'aborted' || st === 'blocked';
          });
          if (failedDeps.length > 0) {
            await markBlocked(wid, failedDeps);
            blockedAny = true;
          }
        }
      }

      // Launch ready workers up to maxConcurrency
      for (const wid of Array.from(pendingIds)) {
        if (runningPromises.size >= maxConcurrency) break;
        const deps = taskMap.get(wid)?.dependsOn || [];
        const allReady = deps.every((depId) => workerMap.get(depId)?.status === 'completed');
        if (allReady) {
          pendingIds.delete(wid);
          launchWorker(wid);
        }
      }

      if (runningPromises.size > 0) {
        await Promise.race(Array.from(runningPromises));
      } else if (pendingIds.size > 0) {
        // Safety guard against unexpected deadlock
        for (const wid of Array.from(pendingIds)) {
          await markBlocked(wid, ['unresolved_dependency']);
        }
      }
    }

    if (options.signal?.aborted) {
      state.status = 'aborted';
      await emitState();
      return state;
    }

    state.status = 'synthesizing';
    await emitState();

    const synthesis = options.synthesizer
      ? await options.synthesizer({
          runId,
          prompt: options.prompt,
          workers: state.workers.map((w) => ({ ...w })),
          outputs: { ...outputs },
          sharedNotes: (state.sharedNotes || []).map((n) => ({ ...n })),
          signal: options.signal,
        })
      : buildDefaultSynthesis(options.prompt, state.workers, outputs);

    const anyFailed = state.workers.some((w) => w.status === 'failed' || w.status === 'blocked');
    state.synthesis = synthesis;
    state.status = anyFailed ? 'failed' : 'completed';
    await emitState();
    return state;
  }
}
