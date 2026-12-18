// Re-export frozen host-agnostic domain protocol
export * from '@synapse/shared-protocol';

// Host-agnostic adapters
export * from './adapters/index';

// Core services & utilities
export * from './core/agent-discovery';
export * from './core/agent-health';
export * from './core/api-key-verifier';
export * from './core/artifact-preview';
export * from './core/browser-runtime';
export * from './core/cli-config-sync';
export * from './core/diff';
export * from './core/env';
export * from './core/fleet-bridge';
export * from './core/git-worktree';
export * from './core/graph-context';
export * from './core/mcp-proposals';
export * from './core/memory-compiler';
export * from './core/model-gateway';
export * from './core/privacy';
export * from './core/proactive-engine';
export * from './core/search-index';
export * from './core/session-store';
export * from './core/skills-hub';
export * from './core/snapshot';
export * from './core/tokenize';
export * from './core/tombstone-manager';
export * from './core/utils';
export * from './core/velo-runtime';
export * from './core/velo-vault';
export * from './core/vault-isolation';
export * from './core/vault-sync';
export * from './core/voice-stt';
export * from './core/work-scanner';

// Execution engines
export * from './engines/index';
export * from './engines/cli-agy';
export * from './engines/cli-claude';
export * from './engines/cli-codex';
export * from './engines/openai-api';
export * from './engines/native-daemon';

// Specialist bots & remote IM gateway
export * from './bots/bot-profiles';
export * from './bots/feishu-proto';
export * from './bots/wecom-crypto';
export {
  RemoteBotGateway,
  type IncomingRemoteTask,
  type RemoteBotGatewayDeps,
  type RemoteGatewayLogEntry,
  type RemoteGatewayStatusSnapshot,
  type RemotePlatformId,
} from './bots/im-gateway';

// External knowledge connectors
export * from './connectors/types';
export * from './connectors/http';
export * from './connectors/evernote-enex';
export * from './connectors/feishu';
export * from './connectors/notion';
export * from './connectors/reading-importers';

// Workflows
export * from './workflows/templates';
export * from './workflows/scheduler';

// Licensing & i18n
export * from './licensing/license-manager';
export * from './i18n/locales';

// Native Agent Orchestrators (Plan / Swarm / Goal)
export * from './orchestrator/index';
