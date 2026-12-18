/**
 * Local Active Work Scanner & Takeover Adoption DTOs.
 */

export type ScannedProjectKind = 'git' | 'obsidian' | 'folder';

export interface ScannedProjectItem {
  id: string;
  name: string;
  path: string;
  kind: ScannedProjectKind;
  /** Git current branch name if kind === 'git' */
  branch?: string;
  /** Number of uncommitted modified/untracked files from git status --porcelain */
  dirtyCount: number;
  /** Sample of up to 4 dirty relative file paths */
  dirtySamples?: string[];
  /** Latest git commit subject */
  lastCommitSubject?: string;
  /** ISO timestamp of latest detected activity (commit or recent file mtime) */
  lastActivityAt: string;
  /** Whether this path is already registered as a VeloSwarm workspace */
  alreadyManaged: boolean;
  /** Registered workspace ID if alreadyManaged */
  workspaceId?: string;
  /** Source hint explaining where this project was discovered */
  discoveredFrom: 'registered' | 'sibling' | 'obsidian' | 'ai-history' | 'user-dir';
}

export interface ScannedDocumentItem {
  path: string;
  name: string;
  ext: string;
  parentDir: string;
  parentName: string;
  modifiedAt: string;
  sizeBytes: number;
  workspaceId?: string;
}

export interface ScannedPendingFleetItem {
  workspaceId: string;
  workspaceName: string;
  runId: string;
  title: string;
  status: string;
  doneCount: number;
  totalCount: number;
  updatedAt: string;
}

export interface WorkScanAiSummary {
  cliReady: number;
  apiReady: number;
  totalModels: number;
  topNames: string[];
}

export type HostAgentPresence = 'running' | 'installed' | 'residual';

export interface ScannedHostAgent {
  agentId: string;
  agentName: string;
  installed: boolean;
  runningNow: boolean;
  /** Distinguish live process vs closed installed app vs uninstalled residual disk history (e.g. DSH) */
  presence?: HostAgentPresence;
  taskCount: number;
  /** Number of distinct projects/workspaces discovered inside this Agent */
  projectCount?: number;
  latestRunAt?: string;
  modelCount?: number;
}

export interface ScannedAgentTaskItem {
  id: string;
  agentId: string;
  agentName: string;
  title: string;
  projectName: string;
  projectPath: string;
  projectExists: boolean;
  /** ISO timestamp of when this agent task last ran */
  lastRunAt: string;
  summary?: string;
  kind: 'external-session' | 'fleet-run';
  workspaceId?: string;
  runId?: string;
  groupId?: string;
  groupName?: string;
  adopted: boolean;
}

export interface WorkTaskGroupEntry {
  id: string;
  agentId: string;
  agentName: string;
  title: string;
  projectName: string;
  projectPath: string;
  lastRunAt: string;
  kind: 'external-session' | 'fleet-run';
  workspaceId?: string;
  runId?: string;
}

export interface WorkTaskGroup {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  items: WorkTaskGroupEntry[];
}

export interface WorkScanReport {
  scannedAt: string;
  durationMs: number;
  /** Step 1: Installed & alive local Agents discovered on this computer (even when closed) */
  hostAgents: ScannedHostAgent[];
  /** Step 2: Real tasks/sessions scanned inside each discovered Agent, with source Agent + lastRunAt */
  agentTasks: ScannedAgentTaskItem[];
  /** User-created folder groups (e.g. Frontend Refactor, Security Audit, Release Prep) */
  groups: WorkTaskGroup[];
  projects: ScannedProjectItem[];
  documents: ScannedDocumentItem[];
  pendingFleets: ScannedPendingFleetItem[];
  aiSummary: WorkScanAiSummary;
  suggestedNewParentDir: string;
}

export interface WorkAdoptRequest {
  /** Existing folder paths selected by the user for VeloSwarm takeover */
  paths?: string[];
  /** Selected cross-agent tasks to adopt and optionally place into a folder group */
  tasks?: WorkTaskGroupEntry[];
  /** Optional existing groupId to assign selected tasks into */
  groupId?: string;
  /** Optional new folder group name to create immediately while adopting selected tasks */
  newGroupName?: string;
  /** Optional new blank project folder to create & adopt */
  createNew?: {
    name: string;
    parentDir?: string;
  };
}

export interface WorkAdoptResponse {
  ok: boolean;
  adopted: Array<{ workspaceId: string; name: string; path: string; createdNew?: boolean }>;
  skipped: Array<{ path: string; reason: string }>;
  group?: WorkTaskGroup;
  groups: WorkTaskGroup[];
}
