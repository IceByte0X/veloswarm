export type ChatRunMode = 'direct' | 'plan' | 'swarm' | 'goal';

export type PlanProposalStatus =
  | 'pending_approval'
  | 'approved'
  | 'modified'
  | 'rejected'
  | 'executing'
  | 'completed'
  | 'failed';

export interface PlanStep {
  id: string;
  title: string;
  description: string;
  targetFiles: string[];
  operation: 'read' | 'create' | 'modify' | 'delete' | 'verify';
  estimatedRisk: 'low' | 'medium' | 'high';
}

export interface PlanProposal {
  runId: string;
  workspaceId: string;
  goal: string;
  summary: string;
  steps: PlanStep[];
  affectedFiles: string[];
  risks: string[];
  markdown: string;
  status: PlanProposalStatus;
  createdAt: string;
  updatedAt: string;
  userFeedback?: string;
}

export type PlanApprovalAction = 'approve' | 'modify' | 'reject';

export interface PlanApprovalDecision {
  action: PlanApprovalAction;
  feedback?: string;
  modifiedSteps?: PlanStep[];
}

export type SwarmStrategy = 'decompose' | 'fanout' | 'bots';
export type BuiltinSwarmEngineMode = 'agy' | 'claude' | 'codex' | 'api';
export type SwarmEngineMode = BuiltinSwarmEngineMode | (string & {});

export type SwarmWorkerStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'aborted'
  | 'blocked';

export interface SwarmSharedNote {
  id: string;
  workerId: string;
  role: string;
  summary: string;
  timestamp: string;
}

export interface SwarmSubtaskSpec {
  workerId: string;
  role: string;
  objective: string;
  readFiles: string[];
  writeFiles: string[];
  engineMode?: SwarmEngineMode;
  botId?: string;
  dependsOn?: string[];
}

export interface SwarmWorkerUpdate {
  runId: string;
  workspaceId: string;
  workerId: string;
  role: string;
  objective: string;
  writeFiles: string[];
  status: SwarmWorkerStatus;
  progress: string;
  engineMode?: SwarmEngineMode;
  botId?: string;
  botName?: string;
  dependsOn?: string[];
  worktreeBranch?: string;
  worktreePath?: string;
  proposalIds?: string[];
  durationMs?: number;
  outputSummary?: string;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface SwarmRunState {
  runId: string;
  workspaceId: string;
  maxConcurrency: number;
  strategy?: SwarmStrategy;
  worktreeIsolated?: boolean;
  workers: SwarmWorkerUpdate[];
  sharedNotes?: SwarmSharedNote[];
  synthesis?: string;
  status: 'planning' | 'running' | 'synthesizing' | 'completed' | 'failed' | 'aborted';
}

export interface GoalCheckCriterion {
  id: string;
  label: string;
  kind: 'file_exists' | 'contains_text' | 'regex' | 'command' | 'custom';
  targetPath?: string;
  expected?: string;
  command?: string;
}

export interface GoalCheckResult {
  criterionId: string;
  label: string;
  passed: boolean;
  detail: string;
}

export interface GoalIterationRecord {
  runId: string;
  workspaceId: string;
  iteration: number;
  maxIterations: number;
  planSummary: string;
  snapshotId?: string;
  modifiedFiles: string[];
  checks: GoalCheckResult[];
  passed: boolean;
  remainingDefects: string[];
  converged: boolean;
  rolledBack?: boolean;
  timestamp: string;
}

export interface GoalRunState {
  runId: string;
  workspaceId: string;
  goal: string;
  maxIterations: number;
  currentIteration: number;
  converged: boolean;
  iterations: GoalIterationRecord[];
  finalSummary?: string;
}

export type RunStatusValue =
  | 'queued'
  | 'running'
  | 'waiting_plan_approval'
  | 'completed'
  | 'error'
  | 'aborted';

export interface ActiveRunSummary {
  runId: string;
  workspaceId: string;
  sessionId: string;
  mode: ChatRunMode;
  status: RunStatusValue;
  botId: string;
  startedAt: string;
  updatedAt: string;
  planProposal?: PlanProposal;
  swarmState?: SwarmRunState;
  goalState?: GoalRunState;
}
