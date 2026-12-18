import * as cp from 'child_process';
import type {
  GoalCheckCriterion,
  GoalCheckResult,
  GoalIterationRecord,
  GoalRunState,
  WorkspaceAdapter,
} from '@synapse/shared-protocol';
import { getAugmentedEnv } from '../core/env';
import type { TimeMachine } from '../core/snapshot';

export type GoalCustomVerifier = (
  criterion: GoalCheckCriterion,
  ctx: {
    workspace: WorkspaceAdapter;
    iteration: number;
    runId: string;
  }
) => Promise<{ passed: boolean; detail: string }> | { passed: boolean; detail: string };

export interface GoalIterationInput {
  runId: string;
  goal: string;
  iteration: number;
  maxIterations: number;
  remainingDefects: string[];
  previousChecks: GoalCheckResult[];
  workspace: WorkspaceAdapter;
  signal?: AbortSignal;
}

export interface GoalIterationExecutionOutput {
  planSummary: string;
  modifiedFiles: string[];
  ok?: boolean;
  error?: string;
}

export type GoalIterationExecutor = (
  input: GoalIterationInput
) => Promise<GoalIterationExecutionOutput>;

export interface GoalOrchestratorDeps {
  workspace: WorkspaceAdapter;
  timeMachine: TimeMachine;
  customVerifier?: GoalCustomVerifier;
}

export interface GoalRunOptions {
  runId?: string;
  goal: string;
  criteria: GoalCheckCriterion[];
  maxIterations?: number;
  targetFiles?: string[];
  rollbackOnFailure?: boolean;
  rollbackOnRegression?: boolean;
  commandTimeoutMs?: number;
  executor: GoalIterationExecutor;
  customVerifier?: GoalCustomVerifier;
  signal?: AbortSignal;
  onIteration?: (record: GoalIterationRecord) => void | Promise<void>;
}

function runShellCheckCommand(
  command: string,
  cwd: string,
  timeoutMs: number
): Promise<{ passed: boolean; detail: string }> {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const shellBin = isWin ? process.env.ComSpec || 'cmd.exe' : '/bin/sh';
    const args = isWin ? ['/d', '/s', '/c', command] : ['-c', command];
    cp.execFile(
      shellBin,
      args,
      {
        cwd,
        env: getAugmentedEnv(),
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (!err) {
          const out = String(stdout || '').trim().slice(0, 240);
          resolve({ passed: true, detail: out || 'Command exited with code 0' });
          return;
        }
        const combined = `${String(stderr || '').trim()} ${String(stdout || '').trim()}`.trim();
        resolve({
          passed: false,
          detail: (combined || err.message || 'Command failed').slice(0, 320),
        });
      }
    );
  });
}

export async function evaluateGoalCriterion(
  criterion: GoalCheckCriterion,
  workspace: WorkspaceAdapter,
  ctx: {
    iteration: number;
    runId: string;
    customVerifier?: GoalCustomVerifier;
    commandTimeoutMs?: number;
  }
): Promise<GoalCheckResult> {
  const base: Pick<GoalCheckResult, 'criterionId' | 'label'> = {
    criterionId: criterion.id,
    label: criterion.label,
  };

  try {
    switch (criterion.kind) {
      case 'file_exists': {
        if (!criterion.targetPath) {
          return { ...base, passed: false, detail: 'Missing targetPath for file_exists criterion.' };
        }
        const hit = await workspace.getFileByPath(criterion.targetPath);
        return {
          ...base,
          passed: Boolean(hit),
          detail: hit
            ? `File exists: ${hit.path} (${hit.size} B)`
            : `File not found: ${criterion.targetPath}`,
        };
      }

      case 'contains_text': {
        if (!criterion.targetPath) {
          return { ...base, passed: false, detail: 'Missing targetPath for contains_text criterion.' };
        }
        const expected = criterion.expected ?? '';
        const exists = await workspace.getFileByPath(criterion.targetPath);
        if (!exists) {
          return { ...base, passed: false, detail: `File not found: ${criterion.targetPath}` };
        }
        const content = await workspace.readText(criterion.targetPath);
        const passed = content.includes(expected);
        return {
          ...base,
          passed,
          detail: passed
            ? `Found expected text in ${criterion.targetPath}`
            : `Missing expected text "${expected.slice(0, 80)}" in ${criterion.targetPath}`,
        };
      }

      case 'regex': {
        if (!criterion.targetPath) {
          return { ...base, passed: false, detail: 'Missing targetPath for regex criterion.' };
        }
        const pattern = criterion.expected ?? '';
        const exists = await workspace.getFileByPath(criterion.targetPath);
        if (!exists) {
          return { ...base, passed: false, detail: `File not found: ${criterion.targetPath}` };
        }
        const content = await workspace.readText(criterion.targetPath);
        const re = new RegExp(pattern, 'm');
        const passed = re.test(content);
        return {
          ...base,
          passed,
          detail: passed
            ? `Regex /${pattern}/ matched in ${criterion.targetPath}`
            : `Regex /${pattern}/ did not match in ${criterion.targetPath}`,
        };
      }

      case 'command': {
        const cmd = (criterion.command || '').trim();
        if (!cmd) {
          return { ...base, passed: false, detail: 'Missing command string for command criterion.' };
        }
        const res = await runShellCheckCommand(
          cmd,
          workspace.getBasePath(),
          ctx.commandTimeoutMs ?? 30_000
        );
        return { ...base, passed: res.passed, detail: res.detail };
      }

      case 'custom': {
        if (!ctx.customVerifier) {
          return { ...base, passed: false, detail: 'No customVerifier supplied for custom criterion.' };
        }
        const res = await ctx.customVerifier(criterion, {
          workspace,
          iteration: ctx.iteration,
          runId: ctx.runId,
        });
        return { ...base, passed: Boolean(res.passed), detail: String(res.detail || '') };
      }

      default:
        return { ...base, passed: false, detail: `Unsupported criterion kind: ${String(criterion.kind)}` };
    }
  } catch (err) {
    return {
      ...base,
      passed: false,
      detail: `Check threw error: ${(err as Error).message}`,
    };
  }
}

export class GoalOrchestrator {
  constructor(private readonly deps: GoalOrchestratorDeps) {}

  async run(options: GoalRunOptions): Promise<GoalRunState> {
    const runId =
      options.runId ||
      `goal_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const workspaceId = this.deps.workspace.getWorkspaceId();
    const maxIterations = Math.max(1, Math.min(20, Math.floor(options.maxIterations ?? 5)));
    const rollbackOnFailure = options.rollbackOnFailure !== false;
    const customVerifier = options.customVerifier || this.deps.customVerifier;

    const state: GoalRunState = {
      runId,
      workspaceId,
      goal: options.goal,
      maxIterations,
      currentIteration: 0,
      converged: false,
      iterations: [],
    };

    let remainingDefects: string[] = [];
    let previousChecks: GoalCheckResult[] = [];
    let bestPassedCount = -1;

    const evaluateAll = async (iteration: number): Promise<GoalCheckResult[]> => {
      const results: GoalCheckResult[] = [];
      for (const criterion of options.criteria) {
        results.push(
          await evaluateGoalCriterion(criterion, this.deps.workspace, {
            iteration,
            runId,
            customVerifier,
            commandTimeoutMs: options.commandTimeoutMs,
          })
        );
      }
      return results;
    };

    for (let iteration = 1; iteration <= maxIterations; iteration += 1) {
      if (options.signal?.aborted) {
        state.finalSummary = `Goal run aborted at iteration ${iteration}.`;
        break;
      }

      state.currentIteration = iteration;

      // Capture pre-write snapshot of target paths + current markdown workspace files
      const beforeFiles = await this.deps.workspace.listMarkdownFiles();
      const beforePathSet = new Set(beforeFiles.map((f) => f.path));
      const snapshotCandidates = new Set<string>();
      for (const p of options.targetFiles || []) {
        if (p && p.trim()) snapshotCandidates.add(p.trim());
      }
      for (const c of options.criteria) {
        if (c.targetPath && c.targetPath.trim()) snapshotCandidates.add(c.targetPath.trim());
      }
      for (const f of beforeFiles.slice(0, 500)) {
        snapshotCandidates.add(f.path);
      }

      const snapSession = this.deps.timeMachine.beginCapture(
        `Goal ${runId} iteration ${iteration}`
      );
      snapSession.recordBefore(Array.from(snapshotCandidates));

      let planSummary = '';
      let reportedModified: string[] = [];
      let execFailed = false;
      let execError = '';

      try {
        const out = await options.executor({
          runId,
          goal: options.goal,
          iteration,
          maxIterations,
          remainingDefects: [...remainingDefects],
          previousChecks: [...previousChecks],
          workspace: this.deps.workspace,
          signal: options.signal,
        });
        planSummary = out.planSummary || `Iteration ${iteration}`;
        reportedModified = Array.isArray(out.modifiedFiles) ? out.modifiedFiles : [];
        if (out.ok === false) {
          execFailed = true;
          execError = out.error || 'Iteration executor reported failure.';
        }
      } catch (err) {
        execFailed = true;
        execError = (err as Error).message || 'Iteration executor threw error.';
        planSummary = `Iteration ${iteration} failed: ${execError}`;
      }

      // Detect newly created markdown files in addition to explicitly reported modified files
      const afterFiles = await this.deps.workspace.listMarkdownFiles();
      const extraTouched = new Set<string>(reportedModified);
      for (const f of afterFiles) {
        if (!beforePathSet.has(f.path)) {
          extraTouched.add(f.path);
        }
      }

      const snapRecord = snapSession.commit(Array.from(extraTouched));
      let rolledBack = false;

      if (execFailed) {
        if (rollbackOnFailure && snapRecord) {
          this.deps.timeMachine.rollback(snapRecord.id);
          rolledBack = true;
        }
        const postRollbackChecks = await evaluateAll(iteration);
        const checkDefects = postRollbackChecks
          .filter((c) => !c.passed)
          .map((c) => `[${c.label}] ${c.detail}`);
        remainingDefects = [`Executor failure: ${execError}`, ...checkDefects];
        previousChecks = postRollbackChecks;

        const record: GoalIterationRecord = {
          runId,
          workspaceId,
          iteration,
          maxIterations,
          planSummary,
          snapshotId: snapRecord?.id,
          modifiedFiles: snapRecord ? snapRecord.files.map((f) => f.path) : reportedModified,
          checks: postRollbackChecks,
          passed: false,
          remainingDefects,
          converged: false,
          rolledBack,
          timestamp: new Date().toISOString(),
        };
        state.iterations.push(record);
        if (options.onIteration) await options.onIteration(record);
        continue;
      }

      const checks = await evaluateAll(iteration);
      const passedCount = checks.filter((c) => c.passed).length;
      const allPassed = checks.length === 0 ? true : passedCount === checks.length;
      let defects = checks
        .filter((c) => !c.passed)
        .map((c) => `[${c.label}] ${c.detail}`);

      if (
        !allPassed &&
        options.rollbackOnRegression &&
        bestPassedCount >= 0 &&
        passedCount < bestPassedCount &&
        snapRecord
      ) {
        this.deps.timeMachine.rollback(snapRecord.id);
        rolledBack = true;
        const revertedChecks = await evaluateAll(iteration);
        defects = [
          `Regressed checks (${passedCount} < ${bestPassedCount}); rolled back snapshot ${snapRecord.id}.`,
          ...revertedChecks.filter((c) => !c.passed).map((c) => `[${c.label}] ${c.detail}`),
        ];
      } else {
        bestPassedCount = Math.max(bestPassedCount, passedCount);
      }

      remainingDefects = defects;
      previousChecks = checks;

      const record: GoalIterationRecord = {
        runId,
        workspaceId,
        iteration,
        maxIterations,
        planSummary,
        snapshotId: snapRecord?.id,
        modifiedFiles: snapRecord ? snapRecord.files.map((f) => f.path) : reportedModified,
        checks,
        passed: allPassed,
        remainingDefects,
        converged: allPassed,
        rolledBack,
        timestamp: new Date().toISOString(),
      };

      state.iterations.push(record);
      if (options.onIteration) await options.onIteration(record);

      if (allPassed) {
        state.converged = true;
        state.finalSummary = `Goal converged in ${iteration}/${maxIterations} iteration(s): ${options.goal}`;
        break;
      }
    }

    if (!state.converged && !state.finalSummary) {
      state.finalSummary = `Goal did not converge within maxIterations (${maxIterations}). Remaining defects: ${
        remainingDefects.join('; ') || 'none'
      }`;
    }

    return state;
  }
}
