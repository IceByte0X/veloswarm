import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  DAEMON_STATE_DIR_NAME,
  DAEMON_STATE_FILE_NAME,
  type DaemonConnectionInfo,
} from '@synapse/shared-protocol';

export const DAEMON_VERSION = '6.0.0';
export const WORKSPACES_STATE_FILE_NAME = 'workspaces.json';

/**
 * Resolve the state directory used for daemon.json and workspaces.json.
 * Precedence: explicit options.stateDir > SYNAPSE_AGENT_HOME env > ~/.synapse-agent
 */
export function resolveDaemonStateDir(explicitStateDir?: string): string {
  const fromOpt = explicitStateDir?.trim();
  if (fromOpt) return path.resolve(fromOpt);
  const fromEnv = process.env.SYNAPSE_AGENT_HOME?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), DAEMON_STATE_DIR_NAME);
}

export function getDaemonInfoFilePath(stateDir: string): string {
  return path.join(stateDir, DAEMON_STATE_FILE_NAME);
}

export function getWorkspacesStateFilePath(stateDir: string): string {
  return path.join(stateDir, WORKSPACES_STATE_FILE_NAME);
}

export function ensureSecureStateDir(stateDir: string): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(stateDir, 0o700);
  } catch {
    // Windows filesystems may ignore POSIX chmod
  }
}

/**
 * Atomically write a JSON state file with strict owner-only permissions (0600).
 */
export function writeSecureJsonFile(filePath: string, payload: unknown): void {
  ensureSecureStateDir(path.dirname(filePath));
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, serialized, { encoding: 'utf-8', mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Ignore on non-POSIX platforms
  }
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on non-POSIX platforms
  }
}

export function writeDaemonConnectionInfo(
  stateDir: string,
  info: DaemonConnectionInfo
): string {
  const target = getDaemonInfoFilePath(stateDir);
  writeSecureJsonFile(target, info);
  return target;
}

export function readDaemonConnectionInfo(stateDir: string): DaemonConnectionInfo | null {
  const target = getDaemonInfoFilePath(stateDir);
  if (!fs.existsSync(target)) return null;
  try {
    const raw = fs.readFileSync(target, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<DaemonConnectionInfo>;
    if (
      typeof parsed.pid !== 'number' ||
      typeof parsed.port !== 'number' ||
      typeof parsed.token !== 'string' ||
      !parsed.token
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      host: parsed.host || '127.0.0.1',
      port: parsed.port,
      token: parsed.token,
      version: parsed.version || DAEMON_VERSION,
      protocolVersion: parsed.protocolVersion || '1.0',
      startedAt: parsed.startedAt || '',
    };
  } catch {
    return null;
  }
}

/**
 * Remove daemon.json only when owned by the given process ID (and matching token if provided).
 */
export function removeDaemonConnectionInfoIfOwned(
  stateDir: string,
  expectedPid = process.pid,
  expectedToken?: string
): boolean {
  const target = getDaemonInfoFilePath(stateDir);
  if (!fs.existsSync(target)) return false;
  try {
    const current = readDaemonConnectionInfo(stateDir);
    if (!current || current.pid !== expectedPid) {
      return false;
    }
    if (expectedToken && current.token !== expectedToken) {
      return false;
    }
    fs.unlinkSync(target);
    return true;
  } catch {
    return false;
  }
}
