import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_DAEMON_PORT } from '@synapse/shared-protocol';
import { readDaemonConnectionInfo, resolveDaemonStateDir } from './daemon-state';
import { startAgentDaemon } from './server';

export * from './index';

interface CliOptions {
  port?: number;
  stateDir?: string;
  disableOsNotify: boolean;
  help: boolean;
  subcommand?: string;
  restArgs: string[];
}

function parseCliArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    disableOsNotify: false,
    help: false,
    restArgs: [],
  };

  if (argv[0] && !argv[0].startsWith('-')) {
    opts.subcommand = argv[0];
    opts.restArgs = argv.slice(1);
    return opts;
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--disable-os-notify') {
      opts.disableOsNotify = true;
    } else if (arg === '--port' && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed >= 0) opts.port = parsed;
      i += 1;
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isFinite(parsed) && parsed >= 0) opts.port = parsed;
    } else if (arg === '--state-dir' && argv[i + 1]) {
      opts.stateDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--state-dir=')) {
      opts.stateDir = arg.slice('--state-dir='.length);
    }
  }

  return opts;
}

function getFlag(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === name && args[i + 1]) return args[i + 1];
    if (args[i].startsWith(`${name}=`)) return args[i].slice(name.length + 1);
  }
  return undefined;
}

async function runControlSubcommand(subcommand: string, args: string[]): Promise<void> {
  const stateDir = resolveDaemonStateDir(getFlag(args, '--state-dir'));
  const info = readDaemonConnectionInfo(stateDir);
  if (!info) {
    console.error('error: DAEMON_OFFLINE: daemon.json not found. Start VeloSwarm / daemon first.');
    process.exit(1);
  }
  const baseUrl = `http://${info.host}:${info.port}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${info.token}`,
    'Content-Type': 'application/json',
  };

  const apiCall = async (urlPath: string, method = 'GET', body?: unknown) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    if (!res.ok) {
      console.error(`error: ${data.code || res.status}: ${data.error || text}`);
      process.exit(1);
    }
    return data;
  };

  const resolveWsId = async (): Promise<string> => {
    const explicit = getFlag(args, '--workspace');
    if (explicit) return explicit;
    const list = (await apiCall('/v1/workspaces')) as { workspaces?: Array<{ id: string }> };
    const first = list.workspaces?.[0]?.id;
    if (!first) {
      console.error('error: NO_WORKSPACE: No workspace registered in daemon.');
      process.exit(1);
    }
    return first;
  };

  if (subcommand === 'status') {
    const health = await apiCall('/v1/health');
    const wsList = await apiCall('/v1/workspaces');
    console.log(JSON.stringify({ ok: true, daemon: health, workspaces: wsList.workspaces || [] }, null, 2));
    return;
  }

  if (subcommand === 'fleet') {
    const action = args[0] || 'list';
    const wsId = await resolveWsId();
    if (action === 'list') {
      const data = await apiCall(`/v1/workspaces/${encodeURIComponent(wsId)}/fleet/runs`);
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (action === 'create') {
      const objective = getFlag(args, '--objective') || args.slice(1).filter((a) => !a.startsWith('-')).join(' ');
      const strategy = getFlag(args, '--strategy') || 'coordinator';
      const enginesRaw = getFlag(args, '--engines');
      const data = await apiCall(`/v1/workspaces/${encodeURIComponent(wsId)}/fleet/runs`, 'POST', {
        objective,
        strategy,
        engines: enginesRaw ? enginesRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
        worktreeIsolation: args.includes('--worktree'),
      });
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (action === 'spawn') {
      const runId = getFlag(args, '--run');
      const role = getFlag(args, '--role') || 'Specialist Worker';
      const objective = getFlag(args, '--objective') || '';
      const engineMode = getFlag(args, '--agent') || getFlag(args, '--engine');
      if (!runId) {
        console.error('error: MISSING_RUN: --run <runId> is required.');
        process.exit(1);
      }
      const data = await apiCall(
        `/v1/workspaces/${encodeURIComponent(wsId)}/fleet/runs/${encodeURIComponent(runId)}/workers`,
        'POST',
        { role, objective, engineMode, worktreeIsolation: args.includes('--worktree') }
      );
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (action === 'status') {
      const runId = getFlag(args, '--run');
      if (!runId) {
        const data = await apiCall(`/v1/workspaces/${encodeURIComponent(wsId)}/fleet/runs`);
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      const data = await apiCall(
        `/v1/workspaces/${encodeURIComponent(wsId)}/fleet/runs/${encodeURIComponent(runId)}`
      );
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (action === 'ask') {
      const runId = getFlag(args, '--run');
      const fromWorkerId = getFlag(args, '--from') || 'worker';
      const toWorkerId = getFlag(args, '--to') || 'coordinator';
      const question = getFlag(args, '--question') || '';
      const optsRaw = getFlag(args, '--options');
      if (!runId || !question) {
        console.error('error: MISSING_ARGS: --run <id> --question "<text>" required.');
        process.exit(1);
      }
      const data = await apiCall(
        `/v1/workspaces/${encodeURIComponent(wsId)}/fleet/runs/${encodeURIComponent(runId)}/peer-message`,
        'POST',
        {
          fromWorkerId,
          toWorkerId,
          kind: 'question',
          message: question,
          options: optsRaw ? optsRaw.split('|').map((s) => s.trim()).filter(Boolean) : undefined,
        }
      );
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (action === 'reply') {
      const runId = getFlag(args, '--run');
      const msgId = getFlag(args, '--msg') || getFlag(args, '--id');
      const answer = getFlag(args, '--answer') || getFlag(args, '--body') || '';
      const fromWorkerId = getFlag(args, '--from') || process.env.VELOSWARM_WORKER_ID || undefined;
      if (!runId || !msgId || !answer) {
        console.error('error: MISSING_ARGS: --run <id> --msg <msgId> --answer "<text>" required.');
        process.exit(1);
      }
      const data = await apiCall(
        `/v1/workspaces/${encodeURIComponent(wsId)}/fleet/runs/${encodeURIComponent(runId)}/mailbox/${encodeURIComponent(msgId)}/reply`,
        'POST',
        { answer, fromWorkerId }
      );
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (action === 'send') {
      const runId = getFlag(args, '--run');
      const fromWorkerId = getFlag(args, '--from') || process.env.VELOSWARM_WORKER_ID || undefined;
      const toWorkerId = getFlag(args, '--to') || getFlag(args, '--worker');
      const message = getFlag(args, '--message') || getFlag(args, '--body') || '';
      const kind = getFlag(args, '--type') || 'steer';
      if (!runId || !toWorkerId) {
        console.error('error: MISSING_ARGS: --run <runId> --to <workerId|coordinator|@all> --message "<text>" required.');
        process.exit(1);
      }
      if (fromWorkerId) {
        const data = await apiCall(
          `/v1/workspaces/${encodeURIComponent(wsId)}/fleet/runs/${encodeURIComponent(runId)}/peer-message`,
          'POST',
          { fromWorkerId, toWorkerId, kind, message, interrupt: args.includes('--interrupt') }
        );
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      const data = await apiCall(
        `/v1/workspaces/${encodeURIComponent(wsId)}/fleet/runs/${encodeURIComponent(runId)}/workers/${encodeURIComponent(toWorkerId)}/send`,
        'POST',
        { message, interrupt: args.includes('--interrupt') }
      );
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (action === 'broadcast') {
      const runId = getFlag(args, '--run');
      const target = getFlag(args, '--to') || '@all';
      const message = getFlag(args, '--message') || '';
      if (!runId) {
        console.error('error: MISSING_RUN: --run <runId> is required.');
        process.exit(1);
      }
      const data = await apiCall(
        `/v1/workspaces/${encodeURIComponent(wsId)}/fleet/runs/${encodeURIComponent(runId)}/broadcast`,
        'POST',
        { target, message, interrupt: args.includes('--interrupt') }
      );
      console.log(JSON.stringify(data, null, 2));
      return;
    }
  }

  console.error(`error: UNKNOWN_COMMAND: Unsupported subcommand "${subcommand}". Use --help.`);
  process.exit(1);
}

function isDirectExecution(): boolean {
  try {
    if (!process.argv[1]) return false;
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync(path.resolve(process.argv[1]));
    return selfPath === entryPath;
  } catch {
    return false;
  }
}

async function runCli(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.subcommand) {
    await runControlSubcommand(opts.subcommand, opts.restArgs);
    return;
  }
  if (opts.help) {
    console.log(
      [
        'Synapse Agent Daemon & Fleet Control CLI (synapse-agent-daemon)',
        '',
        'Usage:',
        '  synapse-agent-daemon [options]                  Start background daemon',
        '  synapse-agent-daemon status                     Print daemon & workspace JSON status',
        '  synapse-agent-daemon fleet list [--workspace]   List multi-agent fleet runs',
        '  synapse-agent-daemon fleet create --objective "<goal>" [--strategy coordinator|fanout|bots|manual] [--engines claude,codex] [--worktree]',
        '  synapse-agent-daemon fleet spawn --run <id> --role "<role>" --objective "<task>" [--agent claude|codex|agy|api] [--worktree]',
        '  synapse-agent-daemon fleet send --run <id> --worker <wid> --message "<text>" [--interrupt]',
        '  synapse-agent-daemon fleet broadcast --run <id> --to @all|@claude|@codex|@idle --message "<text>"',
        '',
        'Daemon Options:',
        `  --port <port>          Loopback port on 127.0.0.1 (default: ${DEFAULT_DAEMON_PORT}, 0 for ephemeral)`,
        '  --state-dir <dir>      State directory for daemon.json & workspaces.json (or SYNAPSE_AGENT_HOME)',
        '  --disable-os-notify    Suppress native OS desktop notifications',
        '  -h, --help             Show this help message',
      ].join('\n')
    );
    return;
  }

  // Global stability guards: prevent a single stray socket/Chromium/child async
  // error from crashing the 24x7 daemon and wiping out other running workers.
  process.on('unhandledRejection', (reason) => {
    console.error(
      '[synapse-agent-daemon] Caught unhandledRejection (daemon kept alive):',
      reason instanceof Error ? reason.stack || reason.message : reason
    );
  });
  process.on('uncaughtException', (err) => {
    console.error(
      '[synapse-agent-daemon] Caught uncaughtException (daemon kept alive):',
      err instanceof Error ? err.stack || err.message : err
    );
  });

  // Single-instance guard: when starting on the default/fixed port (port !== 0),
  // refuse to spawn a duplicate daemon if an existing healthy daemon is already
  // serving this stateDir — otherwise the second daemon binds 47832 and overwrites
  // daemon.json, stranding active workers on the first process!
  if (opts.port !== 0) {
    const stateDir = resolveDaemonStateDir(opts.stateDir);
    const existing = readDaemonConnectionInfo(stateDir);
    if (existing && existing.pid && existing.pid !== process.pid && existing.port && existing.token) {
      let alive = false;
      try {
        process.kill(existing.pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
      if (alive) {
        try {
          const resp = await fetch(`http://${existing.host || '127.0.0.1'}:${existing.port}/v1/health`, {
            headers: { Authorization: `Bearer ${existing.token}` },
            signal: AbortSignal.timeout(2000),
          });
          if (resp.ok) {
            console.log(
              `[synapse-agent-daemon] Healthy daemon already running on http://${existing.host || '127.0.0.1'}:${existing.port} (pid=${existing.pid}); exiting duplicate instance.`
            );
            process.exit(0);
          }
        } catch {
          // Existing process unresponsive; proceed to start fresh daemon
        }
      }
    }
  }

  const handle = await startAgentDaemon({
    port: opts.port,
    stateDir: opts.stateDir,
    disableOsNotify: opts.disableOsNotify,
  });

  console.log(
    `[synapse-agent-daemon] Listening on ${handle.url} (pid=${process.pid}, state=${handle.stateFilePath})`
  );

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await handle.close();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => {
    void shutdown();
  });
  process.on('SIGTERM', () => {
    void shutdown();
  });
}

if (isDirectExecution()) {
  runCli().catch((err) => {
    console.error(
      '[synapse-agent-daemon] Fatal startup error:',
      err instanceof Error ? err.message : err
    );
    process.exit(1);
  });
}
