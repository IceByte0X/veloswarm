import type { NoticePayload } from './adapters';
import type { FleetMailboxMessage, FleetRun, FleetWorker } from './fleet';
import type {
  GoalIterationRecord,
  PlanProposal,
  RunStatusValue,
  SwarmWorkerUpdate,
} from './orchestrator';
import type {
  ChatMessage,
  EditorContextPayload,
  GatewayStatusSnapshot,
  McpEditProposal,
} from './types';

export const DEFAULT_DAEMON_HOST = '127.0.0.1';
export const DEFAULT_DAEMON_PORT = 47831;
export const DAEMON_PROTOCOL_VERSION = '1.0';
export const DAEMON_STATE_DIR_NAME = '.synapse-agent';
export const DAEMON_STATE_FILE_NAME = 'daemon.json';

export interface BaseWsFrame {
  type: string;
  workspaceId?: string;
  timestamp: string;
}

export interface RunStatusEvent extends BaseWsFrame {
  type: 'run.status';
  runId: string;
  sessionId: string;
  status: RunStatusValue;
  detail?: string;
}

export interface RunThinkingEvent extends BaseWsFrame {
  type: 'run.thinking';
  runId: string;
  sessionId: string;
  thinking: string;
}

export interface RunToolCallEvent extends BaseWsFrame {
  type: 'run.tool_call';
  runId: string;
  sessionId: string;
  tool: string;
  summary: string;
  targetPath?: string | null;
}

export interface RunDeltaEvent extends BaseWsFrame {
  type: 'run.delta';
  runId: string;
  sessionId: string;
  delta: string;
  accumulated: string;
}

export interface RunCompletedEvent extends BaseWsFrame {
  type: 'run.completed';
  runId: string;
  sessionId: string;
  message: ChatMessage;
  durationMs: number;
}

export interface RunErrorEvent extends BaseWsFrame {
  type: 'run.error';
  runId: string;
  sessionId: string;
  error: string;
}

export interface RunAbortedEvent extends BaseWsFrame {
  type: 'run.aborted';
  runId: string;
  sessionId: string;
  partialReply?: string;
  partialThinking?: string;
}

export interface PlanReadyEvent extends BaseWsFrame {
  type: 'plan.ready';
  runId: string;
  sessionId: string;
  proposal: PlanProposal;
}

export interface SwarmWorkerUpdateEvent extends BaseWsFrame {
  type: 'swarm.worker_update';
  runId: string;
  sessionId: string;
  update: SwarmWorkerUpdate;
}

export interface GoalIterationEvent extends BaseWsFrame {
  type: 'goal.iteration';
  runId: string;
  sessionId: string;
  record: GoalIterationRecord;
}

export interface ProposalCreatedEvent extends BaseWsFrame {
  type: 'proposal.created';
  proposal: McpEditProposal;
}

export interface ProposalResolvedEvent extends BaseWsFrame {
  type: 'proposal.resolved';
  proposalId: string;
  status: McpEditProposal['status'];
}

export interface NoticeEvent extends BaseWsFrame {
  type: 'notice';
  notice: NoticePayload;
}

export interface GatewayStatusEvent extends BaseWsFrame {
  type: 'gateway.status';
  status: GatewayStatusSnapshot;
}

export interface FleetRunUpdatedEvent extends BaseWsFrame {
  type: 'fleet.run_updated';
  run: FleetRun;
}

export interface FleetWorkerUpdatedEvent extends BaseWsFrame {
  type: 'fleet.worker_updated';
  runId: string;
  worker: FleetWorker;
}

export interface FleetWorkerDeltaEvent extends BaseWsFrame {
  type: 'fleet.worker_delta';
  runId: string;
  workerId: string;
  delta: string;
  accumulated: string;
}

export interface FleetWorkerThinkingEvent extends BaseWsFrame {
  type: 'fleet.worker_thinking';
  runId: string;
  workerId: string;
  thinking: string;
}

export interface FleetWorkerToolCallEvent extends BaseWsFrame {
  type: 'fleet.worker_tool_call';
  runId: string;
  workerId: string;
  tool: string;
  summary: string;
  targetPath?: string | null;
}

export interface FleetMailboxEvent extends BaseWsFrame {
  type: 'fleet.mailbox_message';
  runId: string;
  message: FleetMailboxMessage;
}

export interface FleetPreviewFrameEvent extends BaseWsFrame {
  type: 'fleet.preview.frame';
  runId: string;
  workerId: string;
  dataUrl: string;
}

export interface FleetPreviewSubscribedEvent extends BaseWsFrame {
  type: 'fleet.preview.subscribed';
  runId: string;
  workerId: string;
  workerTitle?: string;
}

export interface PongEvent extends BaseWsFrame {
  type: 'pong';
}

export type DaemonWsEvent =
  | RunStatusEvent
  | RunThinkingEvent
  | RunToolCallEvent
  | RunDeltaEvent
  | RunCompletedEvent
  | RunErrorEvent
  | RunAbortedEvent
  | PlanReadyEvent
  | SwarmWorkerUpdateEvent
  | GoalIterationEvent
  | ProposalCreatedEvent
  | ProposalResolvedEvent
  | NoticeEvent
  | GatewayStatusEvent
  | FleetRunUpdatedEvent
  | FleetWorkerUpdatedEvent
  | FleetWorkerDeltaEvent
  | FleetWorkerThinkingEvent
  |   FleetWorkerToolCallEvent
  | FleetMailboxEvent
  | FleetPreviewFrameEvent
  | FleetPreviewSubscribedEvent
  | PongEvent;

export interface EditorContextSyncMessage {
  type: 'editor.context_sync';
  workspaceId: string;
  context: EditorContextPayload;
}

export interface SubscribeWorkspaceMessage {
  type: 'subscribe';
  workspaceId: string;
}

export interface PingClientMessage {
  type: 'ping';
}

/**
 * Client subscribes to the live low-latency screencast of a single fleet worker.
 * The daemon opens exactly one Page.startScreencast stream per subscribed workerId
 * and pushes `fleet.preview.frame` events only to the subscribing client.
 */
export interface FleetPreviewSubscribeMessage {
  type: 'fleet.preview.subscribe';
  runId: string;
  workerId: string;
  /** 'preview' (default hover card) or 'hd' (full-resolution silky-smooth human takeover) */
  quality?: 'preview' | 'hd';
}

export interface FleetPreviewUnsubscribeMessage {
  type: 'fleet.preview.unsubscribe';
  runId: string;
  workerId: string;
}

/**
 * Human takeover input forwarded from the live-peek viewer to the worker's
 * browser session. Pointer events carry viewport coordinates, key events
 * carry a DOM key name. The daemon pauses the worker's next LLM auto turn
 * while a takeover is active (fleet.takeover.pause / fleet.takeover.resume).
 */
export interface FleetTakeoverInputMessage {
  type: 'fleet.takeover.input';
  runId: string;
  workerId: string;
  kind: 'pointer' | 'key' | 'wheel';
  /** pointer / wheel: viewport CSS coordinates */
  x?: number;
  y?: number;
  /** pointer: mouseMoved | mousePressed | mouseReleased | mouseDoubleClicked */
  event?: string;
  /** wheel: scroll deltas in CSS pixels */
  deltaX?: number;
  deltaY?: number;
  /** key: DOM key name (e.g. 'Enter', 'a') */
  key?: string;
}

export interface FleetTakeoverPauseMessage {
  type: 'fleet.takeover.pause';
  runId: string;
  workerId: string;
}

export interface FleetTakeoverResumeMessage {
  type: 'fleet.takeover.resume';
  runId: string;
  workerId: string;
}

export type ClientWsMessage =
  | EditorContextSyncMessage
  | SubscribeWorkspaceMessage
  | PingClientMessage
  | FleetPreviewSubscribeMessage
  | FleetPreviewUnsubscribeMessage
  | FleetTakeoverInputMessage
  | FleetTakeoverPauseMessage
  | FleetTakeoverResumeMessage;
