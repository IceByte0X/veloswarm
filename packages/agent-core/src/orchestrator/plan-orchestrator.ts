import type {
  PlanApprovalDecision,
  PlanProposal,
  PlanStep,
  WorkspaceAdapter,
  WorkspaceFile,
} from '@synapse/shared-protocol';
import { collectNoteContext } from '../core/graph-context';
import type { McpProposalStore } from '../core/mcp-proposals';
import type { PrivacyGuard } from '../core/privacy';
import type { LocalSearchIndex } from '../core/search-index';
import type { TimeMachine } from '../core/snapshot';

export class PlanReadOnlyViolationError extends Error {
  constructor(operation: string) {
    super(`Read-only planning phase forbids workspace mutation: ${operation}`);
    this.name = 'PlanReadOnlyViolationError';
  }
}

export class PlanStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanStateError';
  }
}

export type PlanLlmRunner = (input: {
  runId: string;
  goal: string;
  contextBlock: string;
  feedback?: string;
  previousProposal?: PlanProposal;
  signal?: AbortSignal;
}) => Promise<string | Partial<PlanProposal>>;

export interface PlanExecutionContext {
  runId: string;
  proposal: PlanProposal;
  workspace: WorkspaceAdapter;
  timeMachine?: TimeMachine;
  proposalStore?: McpProposalStore;
  signal?: AbortSignal;
}

export interface PlanExecutionResult {
  summary: string;
  modifiedFiles?: string[];
  output?: string;
}

export type PlanExecutionRunner = (ctx: PlanExecutionContext) => Promise<PlanExecutionResult>;

export interface PlanOrchestratorDeps {
  workspace: WorkspaceAdapter;
  privacy: PrivacyGuard;
  searchIndex?: LocalSearchIndex;
  timeMachine?: TimeMachine;
  proposalStore?: McpProposalStore;
  planRunner?: PlanLlmRunner;
  executionRunner?: PlanExecutionRunner;
  onPlanReady?: (proposal: PlanProposal) => void | Promise<void>;
  onStatusChange?: (proposal: PlanProposal) => void | Promise<void>;
}

export interface StartPlanOptions {
  runId?: string;
  goal: string;
  activeFile?: WorkspaceFile | string | null;
  extraFiles?: Array<WorkspaceFile | string>;
  includeOneHopGraph?: boolean;
  maxChars?: number;
  autoRagTopK?: number;
  scopeFolders?: string[];
  signal?: AbortSignal;
}

export interface PlanApprovalOutcome {
  proposal: PlanProposal;
  executed: boolean;
  summary?: string;
  modifiedFiles: string[];
  output?: string;
}

interface InternalPlanRun {
  proposal: PlanProposal;
  contextBlock: string;
  waiters: Array<(outcome: PlanApprovalOutcome) => void>;
}

function createReadOnlyWorkspaceGuard(workspace: WorkspaceAdapter): WorkspaceAdapter {
  return {
    getBasePath: () => workspace.getBasePath(),
    getWorkspaceId: () => workspace.getWorkspaceId(),
    listMarkdownFiles: () => workspace.listMarkdownFiles(),
    getFileByPath: (relPath: string) => workspace.getFileByPath(relPath),
    readText: (relPath: string) => workspace.readText(relPath),
    resolveOneHopLinks: (relPath: string, maxLinks?: number) =>
      workspace.resolveOneHopLinks(relPath, maxLinks),
    readBinary: workspace.readBinary ? (relPath: string) => workspace.readBinary!(relPath) : undefined,
    exists: workspace.exists ? (relPath: string) => workspace.exists!(relPath) : undefined,
    writeText: async () => {
      throw new PlanReadOnlyViolationError('writeText');
    },
    writeBinary: async () => {
      throw new PlanReadOnlyViolationError('writeBinary');
    },
    ensureDir: async () => {
      throw new PlanReadOnlyViolationError('ensureDir');
    },
    updateFrontmatter: async () => {
      throw new PlanReadOnlyViolationError('updateFrontmatter');
    },
    deleteFile: async () => {
      throw new PlanReadOnlyViolationError('deleteFile');
    },
  };
}

function normalizeStep(raw: Partial<PlanStep>, index: number): PlanStep {
  const validOps: PlanStep['operation'][] = ['read', 'create', 'modify', 'delete', 'verify'];
  const validRisks: PlanStep['estimatedRisk'][] = ['low', 'medium', 'high'];
  const op = validOps.includes(raw.operation as PlanStep['operation'])
    ? (raw.operation as PlanStep['operation'])
    : 'modify';
  const risk = validRisks.includes(raw.estimatedRisk as PlanStep['estimatedRisk'])
    ? (raw.estimatedRisk as PlanStep['estimatedRisk'])
    : 'low';
  const targetFiles = Array.isArray(raw.targetFiles)
    ? Array.from(new Set(raw.targetFiles.map((f) => String(f || '').trim()).filter(Boolean)))
    : [];
  return {
    id: String(raw.id || `step-${index + 1}`),
    title: String(raw.title || `Step ${index + 1}`).trim(),
    description: String(raw.description || raw.title || '').trim(),
    targetFiles,
    operation: op,
    estimatedRisk: risk,
  };
}

function extractAffectedFiles(steps: PlanStep[], explicit?: string[]): string[] {
  const set = new Set<string>();
  for (const f of explicit || []) {
    const clean = String(f || '').trim();
    if (clean) set.add(clean);
  }
  for (const step of steps) {
    for (const f of step.targetFiles || []) {
      const clean = String(f || '').trim();
      if (clean) set.add(clean);
    }
  }
  return Array.from(set);
}

export function renderPlanProposalMarkdown(proposal: {
  goal: string;
  summary: string;
  steps: PlanStep[];
  affectedFiles: string[];
  risks: string[];
  userFeedback?: string;
}): string {
  const lines: string[] = [
    `# Execution Plan: ${proposal.goal}`,
    '',
    '## Summary',
    proposal.summary || proposal.goal,
    '',
    '## Planned Steps',
  ];

  proposal.steps.forEach((step, idx) => {
    const filesLabel = step.targetFiles.length > 0 ? ` [${step.targetFiles.join(', ')}]` : '';
    lines.push(
      `${idx + 1}. **${step.title}** (\`${step.operation}\`, risk: \`${step.estimatedRisk}\`)${filesLabel}`
    );
    if (step.description && step.description !== step.title) {
      lines.push(`   - ${step.description}`);
    }
  });

  if (proposal.affectedFiles.length > 0) {
    lines.push('', '## Affected Files');
    for (const file of proposal.affectedFiles) {
      lines.push(`- \`${file}\``);
    }
  }

  if (proposal.risks.length > 0) {
    lines.push('', '## Risks & Safeguards');
    for (const risk of proposal.risks) {
      lines.push(`- ${risk}`);
    }
  }

  if (proposal.userFeedback?.trim()) {
    lines.push('', '## User Feedback', `> ${proposal.userFeedback.trim()}`);
  }

  return lines.join('\n').trim() + '\n';
}

function parsePlanRunnerOutput(
  raw: string | Partial<PlanProposal>,
  goal: string
): {
  summary: string;
  steps: PlanStep[];
  affectedFiles: string[];
  risks: string[];
} {
  if (raw && typeof raw === 'object') {
    const steps = Array.isArray(raw.steps)
      ? raw.steps.map((s, idx) => normalizeStep(s, idx))
      : [];
    const finalSteps =
      steps.length > 0
        ? steps
        : [
            normalizeStep(
              {
                id: 'step-1',
                title: 'Inspect context and apply goal',
                description: goal,
                operation: 'modify',
                estimatedRisk: 'low',
              },
              0
            ),
          ];
    const affectedFiles = extractAffectedFiles(finalSteps, raw.affectedFiles);
    const risks = Array.isArray(raw.risks)
      ? raw.risks.map((r) => String(r).trim()).filter(Boolean)
      : [];
    return {
      summary: String(raw.summary || goal).trim(),
      steps: finalSteps,
      affectedFiles,
      risks,
    };
  }

  const text = String(raw || '').trim();
  if (text) {
    // Try fenced JSON block or raw JSON object
    const fenceMatch = text.match(/```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i);
    const jsonCandidate = fenceMatch ? fenceMatch[1].trim() : text;
    if (jsonCandidate.startsWith('{') && jsonCandidate.endsWith('}')) {
      try {
        const parsed = JSON.parse(jsonCandidate) as Partial<PlanProposal>;
        if (parsed && typeof parsed === 'object') {
          return parsePlanRunnerOutput(parsed, goal);
        }
      } catch {
        // fall back to markdown parser
      }
    }

    // Parse markdown steps (numbered or bulleted lines)
    const lines = text.split(/\r?\n/);
    const steps: PlanStep[] = [];
    const risks: string[] = [];
    let summary = '';
    let inRisksSection = false;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^#{1,3}\s+risk/i.test(line)) {
        inRisksSection = true;
        continue;
      }
      if (/^#{1,3}\s+/.test(line)) {
        inRisksSection = false;
        continue;
      }

      const listMatch = line.match(/^(?:\d+[.)]|[-*])\s+(.+)$/);
      if (listMatch) {
        const itemText = listMatch[1].trim();
        if (inRisksSection) {
          risks.push(itemText);
        } else {
          const fileMatches = Array.from(itemText.matchAll(/`([^`\s]+\.[a-zA-Z0-9]+)`/g)).map(
            (m) => m[1]
          );
          const lower = itemText.toLowerCase();
          const operation: PlanStep['operation'] = /\b(delete|remove)\b/.test(lower)
            ? 'delete'
            : /\b(create|add new|generate)\b/.test(lower)
            ? 'create'
            : /\b(verify|test|check|audit)\b/.test(lower)
            ? 'verify'
            : /\b(read|inspect|analyze|review)\b/.test(lower)
            ? 'read'
            : 'modify';
          steps.push(
            normalizeStep(
              {
                id: `step-${steps.length + 1}`,
                title: itemText.replace(/\*\*/g, '').slice(0, 90),
                description: itemText,
                targetFiles: fileMatches,
                operation,
                estimatedRisk: operation === 'delete' ? 'high' : operation === 'modify' ? 'medium' : 'low',
              },
              steps.length
            )
          );
        }
      } else if (!summary && !line.startsWith('>')) {
        summary = line;
      }
    }

    if (steps.length > 0) {
      return {
        summary: summary || goal,
        steps,
        affectedFiles: extractAffectedFiles(steps),
        risks,
      };
    }
  }

  const fallbackSteps: PlanStep[] = [
    normalizeStep(
      {
        id: 'step-1',
        title: 'Analyze workspace context',
        description: `Gather relevant notes and verify boundaries for: ${goal}`,
        operation: 'read',
        estimatedRisk: 'low',
      },
      0
    ),
    normalizeStep(
      {
        id: 'step-2',
        title: 'Execute planned changes',
        description: goal,
        operation: 'modify',
        estimatedRisk: 'medium',
      },
      1
    ),
  ];

  return {
    summary: text || goal,
    steps: fallbackSteps,
    affectedFiles: [],
    risks: ['No explicit file list returned; confirm affected files before execution.'],
  };
}

export class PlanOrchestrator {
  private readonly runs = new Map<string, InternalPlanRun>();

  constructor(private readonly deps: PlanOrchestratorDeps) {}

  getPlan(runId: string): PlanProposal | undefined {
    return this.runs.get(runId)?.proposal;
  }

  listPlans(): PlanProposal[] {
    return Array.from(this.runs.values()).map((r) => r.proposal);
  }

  waitForResolution(runId: string): Promise<PlanApprovalOutcome> {
    const run = this.runs.get(runId);
    if (!run) {
      return Promise.reject(new PlanStateError(`Unknown plan runId: ${runId}`));
    }
    if (run.proposal.status === 'rejected') {
      return Promise.resolve({ proposal: run.proposal, executed: false, modifiedFiles: [] });
    }
    if (run.proposal.status === 'completed') {
      return Promise.resolve({ proposal: run.proposal, executed: true, modifiedFiles: [] });
    }
    return new Promise<PlanApprovalOutcome>((resolve) => {
      run.waiters.push(resolve);
    });
  }

  /**
   * Phase 1 (Strict Read-Only Planning): gathers workspace context without writing any files,
   * creates a PlanProposal in `pending_approval` status, emits `onPlanReady`, and suspends.
   */
  async startPlan(options: StartPlanOptions): Promise<PlanProposal> {
    const runId =
      options.runId ||
      `plan_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const goal = String(options.goal || '').trim();
    if (!goal) {
      throw new PlanStateError('Plan goal must not be empty.');
    }

    const readOnlyWs = createReadOnlyWorkspaceGuard(this.deps.workspace);
    const noteCtx = await collectNoteContext(readOnlyWs, this.deps.privacy, {
      activeFile: options.activeFile,
      includeActive: Boolean(options.activeFile),
      extraFiles: options.extraFiles || [],
      includeOneHopGraph: options.includeOneHopGraph !== false,
      maxChars: options.maxChars || 12000,
      searchIndex: this.deps.searchIndex,
      autoRagQuery: this.deps.searchIndex ? goal : undefined,
      autoRagTopK: options.autoRagTopK || 4,
      scopeFolders: options.scopeFolders,
    });

    let runnerOutput: string | Partial<PlanProposal> = '';
    if (this.deps.planRunner) {
      runnerOutput = await this.deps.planRunner({
        runId,
        goal,
        contextBlock: noteCtx.contextBlock,
        signal: options.signal,
      });
    }

    const parsed = parsePlanRunnerOutput(runnerOutput, goal);
    const nowIso = new Date().toISOString();
    const proposal: PlanProposal = {
      runId,
      workspaceId: this.deps.workspace.getWorkspaceId(),
      goal,
      summary: parsed.summary,
      steps: parsed.steps,
      affectedFiles: parsed.affectedFiles,
      risks: parsed.risks,
      markdown: renderPlanProposalMarkdown({
        goal,
        summary: parsed.summary,
        steps: parsed.steps,
        affectedFiles: parsed.affectedFiles,
        risks: parsed.risks,
      }),
      status: 'pending_approval',
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.runs.set(runId, {
      proposal,
      contextBlock: noteCtx.contextBlock,
      waiters: [],
    });

    if (this.deps.onPlanReady) await this.deps.onPlanReady(proposal);
    if (this.deps.onStatusChange) await this.deps.onStatusChange(proposal);
    return proposal;
  }

  /**
   * Phase 2 (Approval Gate): processes approve / modify / reject decisions.
   * Reject and modify are guaranteed to execute zero workspace writes.
   */
  async resolveApproval(
    runId: string,
    decision: PlanApprovalDecision,
    executionRunnerOverride?: PlanExecutionRunner,
    signal?: AbortSignal
  ): Promise<PlanApprovalOutcome> {
    const run = this.runs.get(runId);
    if (!run) {
      throw new PlanStateError(`Unknown plan runId: ${runId}`);
    }

    const currentStatus = run.proposal.status;
    if (
      currentStatus === 'rejected' ||
      currentStatus === 'completed' ||
      currentStatus === 'executing'
    ) {
      throw new PlanStateError(
        `Plan ${runId} cannot accept decision "${decision.action}" in status "${currentStatus}".`
      );
    }

    if (decision.action === 'reject') {
      run.proposal = {
        ...run.proposal,
        status: 'rejected',
        userFeedback: decision.feedback ?? run.proposal.userFeedback,
        updatedAt: new Date().toISOString(),
      };
      if (this.deps.onStatusChange) await this.deps.onStatusChange(run.proposal);
      const outcome: PlanApprovalOutcome = {
        proposal: run.proposal,
        executed: false,
        modifiedFiles: [],
      };
      this.flushWaiters(run, outcome);
      return outcome;
    }

    if (decision.action === 'modify') {
      const feedback = decision.feedback?.trim() || run.proposal.userFeedback;
      let nextSteps = run.proposal.steps;
      let nextSummary = run.proposal.summary;
      let nextAffected = run.proposal.affectedFiles;
      let nextRisks = run.proposal.risks;

      if (Array.isArray(decision.modifiedSteps) && decision.modifiedSteps.length > 0) {
        nextSteps = decision.modifiedSteps.map((s, idx) => normalizeStep(s, idx));
        nextAffected = extractAffectedFiles(nextSteps);
      } else if (this.deps.planRunner && feedback) {
        const replanned = await this.deps.planRunner({
          runId,
          goal: run.proposal.goal,
          contextBlock: run.contextBlock,
          feedback,
          previousProposal: run.proposal,
          signal,
        });
        const parsed = parsePlanRunnerOutput(replanned, run.proposal.goal);
        nextSteps = parsed.steps;
        nextSummary = parsed.summary;
        nextAffected = parsed.affectedFiles;
        nextRisks = parsed.risks;
      }

      const modifiedProposal: PlanProposal = {
        ...run.proposal,
        summary: nextSummary,
        steps: nextSteps,
        affectedFiles: nextAffected,
        risks: nextRisks,
        userFeedback: feedback,
        status: 'modified',
        updatedAt: new Date().toISOString(),
      };
      modifiedProposal.markdown = renderPlanProposalMarkdown(modifiedProposal);
      run.proposal = modifiedProposal;
      if (this.deps.onStatusChange) await this.deps.onStatusChange(run.proposal);

      // Re-enter pending_approval gate so user explicitly approves revised plan before any writes
      run.proposal = {
        ...run.proposal,
        status: 'pending_approval',
        updatedAt: new Date().toISOString(),
      };
      if (this.deps.onPlanReady) await this.deps.onPlanReady(run.proposal);
      if (this.deps.onStatusChange) await this.deps.onStatusChange(run.proposal);

      return {
        proposal: run.proposal,
        executed: false,
        modifiedFiles: [],
      };
    }

    // action === 'approve'
    const runner = executionRunnerOverride || this.deps.executionRunner;
    run.proposal = {
      ...run.proposal,
      status: 'approved',
      userFeedback: decision.feedback ?? run.proposal.userFeedback,
      updatedAt: new Date().toISOString(),
    };
    if (this.deps.onStatusChange) await this.deps.onStatusChange(run.proposal);

    run.proposal = {
      ...run.proposal,
      status: 'executing',
      updatedAt: new Date().toISOString(),
    };
    if (this.deps.onStatusChange) await this.deps.onStatusChange(run.proposal);

    try {
      const execResult: PlanExecutionResult = runner
        ? await runner({
            runId,
            proposal: run.proposal,
            workspace: this.deps.workspace,
            timeMachine: this.deps.timeMachine,
            proposalStore: this.deps.proposalStore,
            signal,
          })
        : {
            summary: `Plan ${runId} approved with no execution runner configured.`,
            modifiedFiles: [],
          };

      run.proposal = {
        ...run.proposal,
        status: 'completed',
        updatedAt: new Date().toISOString(),
      };
      if (this.deps.onStatusChange) await this.deps.onStatusChange(run.proposal);

      const outcome: PlanApprovalOutcome = {
        proposal: run.proposal,
        executed: true,
        summary: execResult.summary,
        modifiedFiles: execResult.modifiedFiles || [],
        output: execResult.output,
      };
      this.flushWaiters(run, outcome);
      return outcome;
    } catch (err) {
      run.proposal = {
        ...run.proposal,
        status: 'failed',
        updatedAt: new Date().toISOString(),
      };
      if (this.deps.onStatusChange) await this.deps.onStatusChange(run.proposal);
      throw err;
    }
  }

  private flushWaiters(run: InternalPlanRun, outcome: PlanApprovalOutcome): void {
    const waiters = run.waiters.splice(0, run.waiters.length);
    for (const resolve of waiters) {
      resolve(outcome);
    }
  }
}
