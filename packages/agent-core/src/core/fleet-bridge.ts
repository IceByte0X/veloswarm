import type { CreateFleetRunRequest } from '@synapse/shared-protocol';

export interface GlobalFleetLaunchContext {
  workspaceId: string;
  chatRunId?: string;
}

export interface GlobalFleetLaunchResult {
  ok: boolean;
  runId?: string;
  title?: string;
  strategy?: string;
  workerCount?: number;
  lockedEngineMode?: string;
  lockedEngineLabel?: string;
  requireBlueprintConfirm?: boolean;
  error?: string;
}

export type GlobalFleetLaunchHandler = (
  ctx: GlobalFleetLaunchContext,
  req: CreateFleetRunRequest
) => Promise<GlobalFleetLaunchResult>;

let globalFleetLaunchHandler: GlobalFleetLaunchHandler | null = null;

export function setGlobalFleetLaunchHandler(fn: GlobalFleetLaunchHandler | null): void {
  globalFleetLaunchHandler = fn;
}

export function getGlobalFleetLaunchHandler(): GlobalFleetLaunchHandler | null {
  return globalFleetLaunchHandler;
}
