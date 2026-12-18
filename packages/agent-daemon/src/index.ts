export {
  buildExternalSessionDigest,
  scanExternalAgentHistory,
} from './agent-history';
export {
  DaemonAuthManager,
  WsTicketManager,
  extractBearerToken,
  generateBearerToken,
  isAllowedDaemonOrigin,
  verifyBearerToken,
} from './auth';
export {
  DAEMON_VERSION,
  WORKSPACES_STATE_FILE_NAME,
  ensureSecureStateDir,
  getDaemonInfoFilePath,
  getWorkspacesStateFilePath,
  readDaemonConnectionInfo,
  removeDaemonConnectionInfoIfOwned,
  resolveDaemonStateDir,
  writeDaemonConnectionInfo,
  writeSecureJsonFile,
} from './daemon-state';
export {
  FleetManager,
  parseFleetActionsFromReply,
  type FleetManagerOptions,
} from './fleet-manager';
export {
  evaluateDeliverableQualityGate,
  formatQualityGateReceipt,
  type EvaluateQualityGateInput,
  type QualityGateExecFn,
  type QualityGateExecResult,
} from './fleet-quality-gate';
export { McpSseBridge, type McpSseBridgeOptions } from './mcp-sse';
export {
  DEFAULT_MOBILE_REMOTE_PORT,
  MobileRemoteBridge,
  type MobileLanUrlEntry,
  type MobilePendingApproval,
  type MobileRemoteHostAdapter,
  type MobileRemoteStatus,
} from './mobile-remote';
export { encodeQrMatrix } from './qr-svg';
export { DaemonNotifierAdapter, type DaemonNotifierOptions } from './notifier';
export {
  WorkerTerminalBridge,
  parseAnsiSegments,
  type WorkerTerminalBridgeOptions,
  type WorkerTerminalSnapshot,
} from './pty-bridge';
export {
  RunManager,
  extractFileEditsFromReply,
  type EngineExecutorFn,
  type ExtractedFileEdit,
  type RunManagerOptions,
} from './run-manager';
export {
  AgentDaemonServer,
  startAgentDaemon,
  type AgentDaemonHandle,
  type StartAgentDaemonOptions,
} from './server';
export {
  DaemonHttpError,
  WorkspaceRegistry,
  WorkspaceRuntime,
  type WorkspaceRuntimeHooks,
} from './workspace-registry';
export {
  SimpleWsServer,
  encodeWsFrame,
  type SimpleWsServerOptions,
} from './ws-server';
export {
  EgoSpaceAdapter,
  MockBrowserLauncher,
  MockCdpSession,
  MockEgoSpaceAdapter,
  ModelGateway,
  VeloBrowserManager,
  VeloDesktopDriverClient,
  VeloSandboxManager,
  VeloTombstoneManager,
  applyCliSync,
  buildCodexMcpConfigArgs,
  clearAgentDiscoveryModelCaches,
  discoverLocalAgents,
  ensureDefaultModelIncluded,
  listCliSyncTargets,
  mergeDiscoveredModels,
  parseAgyModelsOutput,
  parseCodexModelsCache,
  parseCodexTomlNuxModels,
  previewCliSync,
  probeClaudeProxyModels,
  probeOpenAiCompatibleModels,
  restoreCliSync,
  runOpenAiApiEngine,
} from '@synapse/agent-core';
