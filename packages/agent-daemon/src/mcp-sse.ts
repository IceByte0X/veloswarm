import crypto from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { runVisionOcr } from '@synapse/agent-core';
import type { DaemonWsEvent, FleetRunStrategy, SwarmEngineMode } from '@synapse/shared-protocol';
import type { FleetManager } from './fleet-manager';
import type { WorkspaceRegistry, WorkspaceRuntime } from './workspace-registry';
import { DAEMON_VERSION } from './daemon-state';

interface McpSessionScope {
  workspaceId: string | null;
  runId: string | null;
  workerId: string | null;
}

interface McpSseSession extends McpSessionScope {
  sessionId: string;
  res: http.ServerResponse;
  heartbeat: ReturnType<typeof setInterval>;
}

function readHeaderString(headers: http.IncomingHttpHeaders | undefined, key: string): string {
  if (!headers) return '';
  const raw = headers[key] ?? headers[key.toLowerCase()];
  if (Array.isArray(raw)) return String(raw[0] || '').trim();
  return typeof raw === 'string' ? raw.trim() : '';
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const MCP_TOOLS = [
  {
    name: 'search_notes',
    description:
      'Search notes in a registered Synapse workspace using bilingual BM25/hybrid index while respecting PrivacyGuard.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: 'Target workspace ID (optional if bound to SSE session)' },
        query: { type: 'string', description: 'Search query (Chinese, English, tags, or titles)' },
        topK: { type: 'number', description: 'Maximum hits to return (default 6, max 20)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'read_note',
    description:
      'Read a Markdown note from the workspace by relative path or title, enforcing PrivacyGuard and secret redaction.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: 'Target workspace ID' },
        path: { type: 'string', description: 'Workspace-relative path or note title' },
      },
      required: ['path'],
    },
  },
  {
    name: 'propose_edit',
    description:
      'Create a non-destructive Markdown edit proposal in the workspace Diff review queue.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: 'Target workspace ID' },
        targetPath: { type: 'string', description: 'Workspace-relative target note path' },
        proposedContent: { type: 'string', description: 'Full proposed Markdown content' },
        reason: { type: 'string', description: 'Short summary explaining the proposed edit' },
        agentName: { type: 'string', description: 'Calling agent name' },
      },
      required: ['targetPath', 'proposedContent'],
    },
  },
  {
    name: 'list_notes',
    description:
      'List non-private Markdown notes inside the workspace (optionally filtered by folder prefix).',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: 'Target workspace ID' },
        folder: { type: 'string', description: 'Optional relative folder prefix filter' },
        limit: { type: 'number', description: 'Maximum files to return (default 100, max 500)' },
      },
    },
  },
  {
    name: 'get_memory',
    description:
      'Get workspace-isolated long-term memory facts and pinned memory note paths.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: 'Target workspace ID' },
      },
    },
  },
  {
    name: 'add_memory',
    description:
      'Add a new workspace-isolated long-term memory fact (secrets are automatically redacted).',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: 'Target workspace ID' },
        content: { type: 'string', description: 'Concise memory fact to persist for this workspace' },
      },
      required: ['content'],
    },
  },
  {
    name: 'fleet_list_runs',
    description:
      'List active and recent Multi-Agent Fleet runs, worker statuses, and Needs-You attention counts.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: 'Target workspace ID' },
      },
    },
  },
  {
    name: 'fleet_create_run',
    description:
      'Launch a new Multi-Agent Fleet collaboration run (coordinator auto-wakeup, multi-engine fanout, multi-bot squad, or manual).',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: 'Target workspace ID' },
        objective: { type: 'string', description: 'Main goal for the multi-agent fleet' },
        strategy: { type: 'string', description: 'coordinator | fanout | bots | manual' },
        engines: { type: 'array', items: { type: 'string' }, description: 'Engines for fanout (agy, claude, codex, api)' },
        worktreeIsolation: { type: 'boolean', description: 'Isolate each worker in its own Git worktree' },
      },
      required: ['objective'],
    },
  },
  {
    name: 'fleet_spawn_worker',
    description:
      'Spawn a new parallel or DAG-dependent worker agent (any engine: agy, claude, codex, api) inside an existing Fleet run.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        role: { type: 'string' },
        objective: { type: 'string' },
        engineMode: { type: 'string', description: 'agy | claude | codex | api' },
        parentWorkerId: { type: 'string' },
        dependsOn: { type: 'array', items: { type: 'string' } },
        worktreeIsolation: { type: 'boolean' },
      },
      required: ['runId', 'role', 'objective'],
    },
  },
  {
    name: 'fleet_send_message',
    description:
      'Send an Agent-to-Agent peer message (steer, question, status, handoff) to another worker, coordinator, or @group, automatically waking the recipient.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        fromWorkerId: { type: 'string' },
        toWorkerId: { type: 'string', description: 'Target workerId, title, "coordinator", "user", or "@all"' },
        kind: { type: 'string', description: 'steer | question | status | worker_done | decision_gate' },
        message: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
        interrupt: { type: 'boolean' },
      },
      required: ['runId', 'toWorkerId', 'message'],
    },
  },
  {
    name: 'fleet_reply',
    description:
      'Reply to a pending question or decision gate in the Fleet mailbox, automatically waking the asking agent.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        messageId: { type: 'string' },
        answer: { type: 'string' },
        fromWorkerId: { type: 'string' },
      },
      required: ['runId', 'messageId', 'answer'],
    },
  },
  {
    name: 'fleet_get_status',
    description:
      'Inspect a specific Multi-Agent Fleet run including all worker states, latest outputs, and mailbox messages.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
      },
      required: ['runId'],
    },
  },
  // ---- Unified VeloSwarm Browser Runtime Tools ----
  {
    name: 'browser_navigate',
    description: 'Navigate this worker\'s scoped browser page to a URL.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target HTTP(S) URL' },
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        workerId: { type: 'string' },
      },
      required: ['url'],
    },
  },
  {
    name: 'browser_snapshot',
    description: 'Capture a structured interactive DOM snapshot (@eN handles) of this worker\'s browser page.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        workerId: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_click',
    description: 'Click an element by @eN ref or CSS selector on this worker\'s browser page.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Element @eN ref or CSS selector' },
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        workerId: { type: 'string' },
      },
      required: ['target'],
    },
  },
  {
    name: 'browser_type',
    description: 'Type text into an input/editable element on this worker\'s browser page.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Element @eN ref or CSS selector' },
        text: { type: 'string', description: 'Text to type' },
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        workerId: { type: 'string' },
      },
      required: ['target', 'text'],
    },
  },
  {
    name: 'browser_press',
    description: 'Send a keyboard key press (Enter, Tab, Escape, etc.) to this worker\'s browser page.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Key name (e.g. Enter, Tab, Escape)' },
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        workerId: { type: 'string' },
      },
      required: ['key'],
    },
  },
  {
    name: 'browser_batch_actions',
    description: 'Execute a batch of atomic browser actions (navigate, wait_selector, click, type, press, select_option, accept_dialog, snapshot) in one call.',
    inputSchema: {
      type: 'object',
      properties: {
        steps: { type: 'array', items: { type: 'object' }, description: 'Ordered browser action steps' },
        stepDelayMs: { type: 'number', description: 'Optional delay between steps in ms (default 80)' },
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        workerId: { type: 'string' },
      },
      required: ['steps'],
    },
  },
  {
    name: 'browser_wait_for',
    description: 'Wait for a CSS selector to appear on this worker\'s browser page.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS selector to wait for' },
        timeoutMs: { type: 'number', description: 'Timeout in ms (default 10000)' },
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        workerId: { type: 'string' },
      },
      required: ['selector'],
    },
  },
  {
    name: 'browser_select_option',
    description: 'Select an option in a <select> element by value or visible label.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Select element @eN ref or CSS selector' },
        value: { type: 'string', description: 'Option value' },
        label: { type: 'string', description: 'Option visible text label' },
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        workerId: { type: 'string' },
      },
      required: ['target'],
    },
  },
  {
    name: 'browser_handle_dialog',
    description: 'Arm a handler to accept or dismiss the next JS alert/confirm/prompt dialog.',
    inputSchema: {
      type: 'object',
      properties: {
        accept: { type: 'boolean', description: 'Whether to accept (true) or dismiss (false)' },
        promptText: { type: 'string', description: 'Optional prompt input text when accepting' },
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        workerId: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_screenshot',
    description:
      'Capture a PNG screenshot of this worker\'s browser page. Pass optional save_path (relative to workspace, e.g. "培训/images/step01.png") to save the PNG directly to disk.',
    inputSchema: {
      type: 'object',
      properties: {
        save_path: {
          type: 'string',
          description: 'Optional workspace-relative PNG path to save the screenshot directly to disk.',
        },
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        workerId: { type: 'string' },
      },
    },
  },
  // ---- Unified VeloSwarm Sandbox Runtime Tools ----
  {
    name: 'sandbox_exec',
    description: 'Execute a shell command inside this worker\'s isolated container sandbox.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run inside the sandbox' },
        timeoutSec: { type: 'number', description: 'Timeout in seconds (5..300, default 120)' },
        sandboxId: { type: 'string' },
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        workerId: { type: 'string' },
      },
      required: ['command'],
    },
  },
  {
    name: 'sandbox_screenshot',
    description: 'Capture a GUI screenshot of this worker\'s sandbox (or return terminal tail metadata if CLI-only).',
    inputSchema: {
      type: 'object',
      properties: {
        sandboxId: { type: 'string' },
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        workerId: { type: 'string' },
      },
    },
  },
  {
    name: 'sandbox_sync_out',
    description: 'Sync output artifacts from this worker\'s sandbox (/workspace/out) into the local workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        remotePath: { type: 'string', description: 'Sandbox path to sync out (default /workspace/out)' },
        localSubdir: { type: 'string', description: 'Optional workspace-relative output subdirectory (default sandbox-out)' },
        sandboxId: { type: 'string' },
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        workerId: { type: 'string' },
      },
    },
  },
  // ---- Unified VeloSwarm Desktop Driver Tools (bounded + background default) ----
  {
    name: 'desktop_action',
    description: 'Invoke a bounded background macOS desktop driver action (enforces foreground_blocked guardrail).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'Driver action name' },
        params: { type: 'object', description: 'Optional action parameters (defaults delivery_mode=background)' },
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        workerId: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'desktop_run_steps',
    description: 'Execute a batch of bounded background desktop driver steps (enforces foreground_blocked guardrail).',
    inputSchema: {
      type: 'object',
      properties: {
        steps: { type: 'array', items: { type: 'object' }, description: 'Ordered desktop driver steps' },
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        workerId: { type: 'string' },
      },
      required: ['steps'],
    },
  },
  {
    name: 'desktop_ocr_region',
    description: 'Run offline macOS Vision OCR on a local screenshot image path.',
    inputSchema: {
      type: 'object',
      properties: {
        imagePath: { type: 'string', description: 'Absolute path to screenshot image' },
        cropRatio: { type: 'number', description: 'Optional top-crop ratio (0..1)' },
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        workerId: { type: 'string' },
      },
      required: ['imagePath'],
    },
  },
  // ---- Unified VeloVault Zero-Plaintext Credential Tools ----
  {
    name: 'vault_lookup',
    description: 'Search VeloVault credential metadata by domain or text. NEVER returns plaintext secrets.',
    inputSchema: {
      type: 'object',
      properties: {
        query_or_domain: { type: 'string', description: 'Domain or search keyword' },
        workspaceId: { type: 'string' },
      },
      required: ['query_or_domain'],
    },
  },
  {
    name: 'browser_autofill_credential',
    description: 'Blind-fill a VeloVault credential directly into this worker\'s browser page (zero plaintext in tool results, strict domain anti-phishing verification, high-risk approval gate).',
    inputSchema: {
      type: 'object',
      properties: {
        entryId: { type: 'string', description: 'entryId returned by vault_lookup' },
        passwordSelector: { type: 'string', description: 'Optional CSS selector for password field' },
        totpSelector: { type: 'string', description: 'Optional CSS selector for TOTP/2FA field' },
        workspaceId: { type: 'string' },
        runId: { type: 'string' },
        workerId: { type: 'string' },
      },
      required: ['entryId'],
    },
  },
];

export interface McpSseBridgeOptions {
  registry: WorkspaceRegistry;
  fleetManager?: FleetManager;
  broadcast: (event: DaemonWsEvent) => void;
}

/**
 * Bearer-protected MCP HTTP+SSE JSON-RPC 2.0 transport (`/v1/mcp/sse` + `/v1/mcp/messages`).
 */
export class McpSseBridge {
  private readonly sessions = new Map<string, McpSseSession>();

  constructor(private readonly options: McpSseBridgeOptions) {}

  handleSse(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    parsedUrl: URL,
    corsOrigin?: string
  ): void {
    const sessionId = `mcp_${crypto.randomBytes(12).toString('hex')}`;
    const workspaceId =
      parsedUrl.searchParams.get('workspaceId')?.trim() ||
      readHeaderString(req.headers, 'x-veloswarm-workspace-id') ||
      null;
    const runId =
      parsedUrl.searchParams.get('runId')?.trim() ||
      readHeaderString(req.headers, 'x-veloswarm-run-id') ||
      null;
    const workerId =
      parsedUrl.searchParams.get('workerId')?.trim() ||
      readHeaderString(req.headers, 'x-veloswarm-worker-id') ||
      null;

    const headers: Record<string, string> = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    };
    if (corsOrigin) {
      headers['Access-Control-Allow-Origin'] = corsOrigin;
    }

    res.writeHead(200, headers);

    const qs = new URLSearchParams({ sessionId });
    if (workspaceId) qs.set('workspaceId', workspaceId);
    if (runId) qs.set('runId', runId);
    if (workerId) qs.set('workerId', workerId);
    res.write(`event: endpoint\ndata: /v1/mcp/messages?${qs.toString()}\n\n`);

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(': keepalive\n\n');
      } catch {
        // Ignore
      }
    }, 25_000);
    heartbeat.unref?.();

    const session: McpSseSession = { sessionId, res, workspaceId, runId, workerId, heartbeat };
    this.sessions.set(sessionId, session);

    const cleanup = () => {
      clearInterval(heartbeat);
      this.sessions.delete(sessionId);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  async handleMessage(
    parsedUrl: URL,
    rawBody: string,
    reqHeaders?: http.IncomingHttpHeaders
  ): Promise<{ statusCode: number; body: Record<string, unknown> | null }> {
    const sessionId = parsedUrl.searchParams.get('sessionId')?.trim() || '';
    const queryWorkspaceId = parsedUrl.searchParams.get('workspaceId')?.trim() || '';
    const queryRunId = parsedUrl.searchParams.get('runId')?.trim() || '';
    const queryWorkerId = parsedUrl.searchParams.get('workerId')?.trim() || '';
    const headerWorkspaceId = readHeaderString(reqHeaders, 'x-veloswarm-workspace-id');
    const headerRunId = readHeaderString(reqHeaders, 'x-veloswarm-run-id');
    const headerWorkerId = readHeaderString(reqHeaders, 'x-veloswarm-worker-id');
    const session = sessionId ? this.sessions.get(sessionId) : undefined;

    const boundScope: McpSessionScope = {
      workspaceId: session?.workspaceId || headerWorkspaceId || queryWorkspaceId || null,
      runId: session?.runId || headerRunId || queryRunId || null,
      workerId: session?.workerId || headerWorkerId || queryWorkerId || null,
    };

    let req: JsonRpcRequest;
    try {
      req = JSON.parse(rawBody) as JsonRpcRequest;
    } catch {
      const errResp = {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      };
      this.pushToSse(session, errResp);
      return { statusCode: 400, body: errResp };
    }

    const hasId =
      Object.prototype.hasOwnProperty.call(req, 'id') &&
      req.id !== undefined &&
      req.id !== null;
    const method = String(req.method || '');

    // JSON-RPC notifications (no id) require no response
    if (!hasId) {
      return { statusCode: 202, body: null };
    }

    let response: Record<string, unknown>;
    if (method === 'initialize') {
      response = {
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: 'synapse-agent-daemon',
            version: DAEMON_VERSION,
          },
        },
      };
    } else if (method === 'ping') {
      response = { jsonrpc: '2.0', id: req.id, result: {} };
    } else if (method === 'tools/list') {
      response = {
        jsonrpc: '2.0',
        id: req.id,
        result: { tools: MCP_TOOLS },
      };
    } else if (method === 'tools/call') {
      const params = req.params && typeof req.params === 'object' ? req.params : {};
      const toolName = String(params.name || '');
      const toolArgs =
        params.arguments && typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : {};
      const argWsId = typeof toolArgs.workspaceId === 'string' ? toolArgs.workspaceId.trim() : '';
      const targetWsId = boundScope.workspaceId || argWsId || '';
      try {
        if (boundScope.workspaceId && argWsId && argWsId !== boundScope.workspaceId) {
          throw new Error(
            `Permission denied: MCP session is scoped to workspace "${boundScope.workspaceId}" and cannot access workspace "${argWsId}".`
          );
        }
        const result = await this.executeTool(toolName, toolArgs, targetWsId, boundScope);
        response = { jsonrpc: '2.0', id: req.id, result };
      } catch (err) {
        response = {
          jsonrpc: '2.0',
          id: req.id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: err instanceof Error ? err.message : String(err),
              },
            ],
          },
        };
      }
    } else {
      response = {
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    }

    this.pushToSse(session, response);
    return { statusCode: 200, body: response };
  }

  private extractBoundScope(
    parsedUrl: URL,
    reqHeaders?: http.IncomingHttpHeaders
  ): McpSessionScope {
    const queryWorkspaceId = parsedUrl.searchParams.get('workspaceId')?.trim() || '';
    const queryRunId = parsedUrl.searchParams.get('runId')?.trim() || '';
    const queryWorkerId = parsedUrl.searchParams.get('workerId')?.trim() || '';
    const headerWorkspaceId = readHeaderString(reqHeaders, 'x-veloswarm-workspace-id');
    const headerRunId = readHeaderString(reqHeaders, 'x-veloswarm-run-id');
    const headerWorkerId = readHeaderString(reqHeaders, 'x-veloswarm-worker-id');
    return {
      workspaceId: headerWorkspaceId || queryWorkspaceId || null,
      runId: headerRunId || queryRunId || null,
      workerId: headerWorkerId || queryWorkerId || null,
    };
  }

  /**
   * Scoped HTTP tool listing (`GET /v1/mcp/tools`) for universal CLI agents (`velo-tool list`).
   */
  listScopedTools(
    parsedUrl: URL,
    reqHeaders?: http.IncomingHttpHeaders
  ): {
    ok: true;
    scope: McpSessionScope;
    count: number;
    tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
  } {
    const boundScope = this.extractBoundScope(parsedUrl, reqHeaders);
    let allowBrowser = true;
    let allowSandbox = true;
    let allowDesktop = true;
    let allowVaultAutofill = true;

    if (boundScope.workspaceId && boundScope.runId && boundScope.workerId && this.options.fleetManager) {
      try {
        const rt = this.resolveWorkspace(boundScope.workspaceId);
        const ctx = this.options.fleetManager.findWorkerContext(rt, boundScope.runId, boundScope.workerId);
        const vaultExists = Boolean(this.options.fleetManager.vault?.exists);
        const vaultAuto =
          ctx.run.enableVaultAutofill !== false &&
          Boolean(ctx.run.enableVaultAutofill || ctx.worker.enableVaultAutofill || vaultExists);
        allowBrowser =
          ctx.run.enableBrowserControl !== false &&
          Boolean(ctx.run.enableBrowserControl || ctx.worker.enableBrowserControl || vaultAuto);
        allowSandbox =
          (ctx.worker.isolationMode || ctx.run.isolationMode) === 'sandbox' ||
          Boolean(ctx.worker.sandboxId);
        allowDesktop = Boolean(ctx.run.enableDesktopDriver || ctx.worker.enableDesktopDriver);
        allowVaultAutofill = Boolean(vaultAuto || allowBrowser);
      } catch {
        // Fallback to full catalog if worker is not found or already reaped
      }
    }

    const tools = MCP_TOOLS.filter((t) => {
      if (t.name === 'browser_autofill_credential') return allowVaultAutofill;
      if (t.name.startsWith('browser_')) return allowBrowser;
      if (t.name.startsWith('sandbox_')) return allowSandbox;
      if (t.name.startsWith('desktop_')) return allowDesktop;
      return true;
    }).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as Record<string, unknown>,
    }));

    return {
      ok: true,
      scope: boundScope,
      count: tools.length,
      tools,
    };
  }

  /**
   * Direct Bearer-protected HTTP tool-call endpoint (`POST /v1/mcp/tool-call`)
   * strictly reusing the exact same `executeTool` handler, scope isolation,
   * VeloVault zero-plaintext boundary, anti-phishing check, and `foreground_blocked` guard.
   */
  async handleHttpToolCall(
    parsedUrl: URL,
    rawBody: string,
    reqHeaders?: http.IncomingHttpHeaders
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> {
    const boundScope = this.extractBoundScope(parsedUrl, reqHeaders);

    let payload: Record<string, unknown>;
    try {
      const parsed = rawBody.trim() ? JSON.parse(rawBody) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {
          statusCode: 400,
          body: { ok: false, isError: true, error: 'Request body must be a JSON object' },
        };
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      return {
        statusCode: 400,
        body: { ok: false, isError: true, error: 'Invalid JSON request body' },
      };
    }

    const toolName = String(payload.tool ?? payload.name ?? '').trim();
    if (!toolName) {
      return {
        statusCode: 400,
        body: { ok: false, isError: true, error: 'Missing required field: tool' },
      };
    }

    const rawArgs = payload.arguments ?? payload.args;
    if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
      return {
        statusCode: 400,
        body: { ok: false, isError: true, error: 'Field "arguments" must be a JSON object' },
      };
    }
    const toolArgs = (rawArgs ? { ...(rawArgs as Record<string, unknown>) } : {}) as Record<string, unknown>;

    const argWsId = typeof toolArgs.workspaceId === 'string' ? toolArgs.workspaceId.trim() : '';
    const targetWsId = boundScope.workspaceId || argWsId || '';
    if (boundScope.workspaceId && argWsId && argWsId !== boundScope.workspaceId) {
      return {
        statusCode: 403,
        body: {
          ok: false,
          isError: true,
          tool: toolName,
          error: `Permission denied: MCP session is scoped to workspace "${boundScope.workspaceId}" and cannot access workspace "${argWsId}".`,
        },
      };
    }

    try {
      const result = await this.executeTool(toolName, toolArgs, targetWsId, boundScope);
      const firstText = result.content.map((c) => c.text).join('\n');
      let parsedData: unknown = firstText;
      try {
        parsedData = JSON.parse(firstText);
      } catch {
        // Keep plain text result when tool did not return JSON
      }

      if (result.isError) {
        const errMessage =
          typeof parsedData === 'object' &&
          parsedData !== null &&
          'error' in parsedData &&
          typeof (parsedData as Record<string, unknown>).error === 'string'
            ? String((parsedData as Record<string, unknown>).error)
            : firstText;
        const statusCode = /^Permission denied:/i.test(errMessage)
          ? 403
          : /^Unknown tool:/i.test(errMessage)
            ? 404
            : 200;
        return {
          statusCode,
          body: {
            ok: false,
            isError: true,
            tool: toolName,
            error: errMessage,
            result: parsedData,
            content: result.content,
          },
        };
      }

      return {
        statusCode: 200,
        body: {
          ok: true,
          isError: false,
          tool: toolName,
          result: parsedData,
          content: result.content,
        },
      };
    } catch (err) {
      const errMessage = err instanceof Error ? err.message : String(err);
      const statusCode = /^Permission denied:/i.test(errMessage) ? 403 : 400;
      return {
        statusCode,
        body: {
          ok: false,
          isError: true,
          tool: toolName,
          error: errMessage,
        },
      };
    }
  }

  private pushToSse(session: McpSseSession | undefined, payload: Record<string, unknown>): void {
    if (!session || session.res.writableEnded || session.res.destroyed) return;
    try {
      session.res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {
      // Ignore broken SSE pipe
    }
  }

  private resolveWorkspace(workspaceId: string): WorkspaceRuntime {
    const rt = workspaceId
      ? this.options.registry.getRuntime(workspaceId)
      : this.options.registry.resolveRuntime();
    if (!rt) {
      throw new Error(
        workspaceId
          ? `Workspace not found: ${workspaceId}`
          : 'No registered workspace available for MCP tool call.'
      );
    }
    return rt;
  }

  private resolveScopedWorker(
    rt: WorkspaceRuntime,
    args: Record<string, unknown>,
    boundScope: McpSessionScope
  ): { runId: string; workerId: string; run: ReturnType<FleetManager['findWorkerContext']>['run']; worker: ReturnType<FleetManager['findWorkerContext']>['worker'] } {
    if (!this.options.fleetManager) {
      throw new Error('FleetManager unavailable.');
    }
    const argRunId = typeof args.runId === 'string' ? args.runId.trim() : '';
    const argWorkerId = typeof args.workerId === 'string' ? args.workerId.trim() : '';

    if (boundScope.runId && argRunId && argRunId !== boundScope.runId) {
      throw new Error(
        `Permission denied: MCP session is scoped to run "${boundScope.runId}" and cannot operate on run "${argRunId}".`
      );
    }
    if (boundScope.workerId && argWorkerId && argWorkerId !== boundScope.workerId) {
      throw new Error(
        `Permission denied: MCP session is scoped to worker "${boundScope.workerId}" and cannot operate on worker "${argWorkerId}".`
      );
    }

    const runId = boundScope.runId || argRunId;
    const workerId = boundScope.workerId || argWorkerId;
    if (!runId || !workerId) {
      throw new Error(
        'Missing worker scope: bind (runId, workerId) via MCP SSE query params/headers or pass runId and workerId.'
      );
    }

    const ctx = this.options.fleetManager.findWorkerContext(rt, runId, workerId);
    if (ctx.worker.workspaceId !== rt.id || ctx.worker.runId !== runId) {
      throw new Error(
        `Permission denied: worker "${workerId}" does not belong to workspace "${rt.id}" / run "${runId}".`
      );
    }
    return { runId, workerId, run: ctx.run, worker: ctx.worker };
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
    workspaceId: string,
    boundScope: McpSessionScope
  ): Promise<McpToolResult> {
    const rt = this.resolveWorkspace(workspaceId);

    if (name === 'search_notes') {
      const query = String(args.query || '').trim();
      const topK = Math.max(1, Math.min(20, Number(args.topK) || 6));
      const hits = query ? await rt.searchIndex.search(query, topK) : [];
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                workspaceId: rt.id,
                query,
                hits,
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (name === 'read_note') {
      const reqPath = String(args.path || '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+/, '');
      if (!reqPath) {
        return { isError: true, content: [{ type: 'text', text: 'Missing required argument: path' }] };
      }

      const candidates = [reqPath, reqPath.endsWith('.md') ? reqPath : `${reqPath}.md`];
      let resolvedPath: string | null = null;
      for (const cand of candidates) {
        try {
          const hit = await rt.workspace.getFileByPath(cand);
          if (hit) {
            resolvedPath = hit.path;
            break;
          }
        } catch {
          return {
            isError: true,
            content: [{ type: 'text', text: `Invalid path outside workspace: ${reqPath}` }],
          };
        }
      }

      if (!resolvedPath) {
        const bare = path.posix.basename(reqPath, '.md').toLowerCase();
        const all = await rt.workspace.listMarkdownFiles();
        const byTitle = all.find((f) => f.basename.toLowerCase() === bare);
        if (byTitle) resolvedPath = byTitle.path;
      }

      if (!resolvedPath) {
        return { isError: true, content: [{ type: 'text', text: `Note not found: ${reqPath}` }] };
      }

      if (rt.privacy.isPathBlocked(resolvedPath)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Access denied by PrivacyGuard: ${resolvedPath}` }],
        };
      }

      const raw = await rt.workspace.readText(resolvedPath);
      if (rt.privacy.isContentBlocked(raw)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Access denied by PrivacyGuard: ${resolvedPath}` }],
        };
      }

      return {
        content: [
          {
            type: 'text',
            text: rt.privacy.sanitizeText(raw),
          },
        ],
      };
    }

    if (name === 'propose_edit') {
      const rawRel = String(args.targetPath || '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+/, '');
      const proposedContent = String(args.proposedContent ?? '');
      if (!rawRel || !proposedContent) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'targetPath and proposedContent are required.' }],
        };
      }

      let safeRel: string;
      try {
        safeRel = rt.workspace.resolveSafePath(rawRel).relPosix;
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : 'Invalid targetPath' }],
        };
      }

      if (rt.privacy.isPathBlocked(safeRel)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `PrivacyGuard blocks edits to: ${safeRel}` }],
        };
      }

      const proposal = rt.proposalStore.createProposal({
        targetPath: safeRel,
        proposedContent,
        reason: String(args.reason || 'Proposed via MCP SSE').slice(0, 200),
        agentName: String(args.agentName || 'MCP Client').slice(0, 60),
      });

      this.options.broadcast({
        type: 'proposal.created',
        workspaceId: rt.id,
        timestamp: new Date().toISOString(),
        proposal,
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true, workspaceId: rt.id, proposal }, null, 2),
          },
        ],
      };
    }

    if (name === 'list_notes') {
      const folderFilter = String(args.folder || '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '')
        .toLowerCase();
      const limit = Math.max(1, Math.min(500, Number(args.limit) || 100));
      const bridgeDir = rt.getBridgeDirName().toLowerCase();
      const all = await rt.workspace.listMarkdownFiles();
      const notes = all
        .filter((f) => {
          const lower = f.path.toLowerCase();
          if (lower.startsWith(`${bridgeDir}/`) || lower.startsWith('_antigravity_bridge/')) {
            return false;
          }
          if (rt.privacy.isFileBlocked(f)) return false;
          if (folderFilter && !lower.startsWith(`${folderFilter}/`) && lower !== folderFilter) {
            return false;
          }
          return true;
        })
        .slice(0, limit)
        .map((f) => ({
          path: f.path,
          title: f.basename,
          size: f.size,
          mtimeMs: f.mtimeMs,
        }));

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ workspaceId: rt.id, count: notes.length, notes }, null, 2),
          },
        ],
      };
    }

    if (name === 'get_memory') {
      const facts = rt.isolationStore.listMemoryFacts();
      const { allowed: pinnedNotes } = await rt.memoryCompiler.getPinnedMemoryFiles();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                workspaceId: rt.id,
                facts,
                pinnedNotes: pinnedNotes.map((f) => f.path),
              },
              null,
              2
            ),
          },
        ],
      };
    }

    if (name === 'add_memory') {
      const content = String(args.content || '').trim();
      if (!content) {
        return { isError: true, content: [{ type: 'text', text: 'content is required.' }] };
      }
      const fact = rt.isolationStore.addMemoryFact(content);
      if (rt.settings.autoCompileMemory) {
        try {
          await rt.memoryCompiler.compile();
        } catch {
          // Best-effort compile
        }
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true, workspaceId: rt.id, fact }, null, 2),
          },
        ],
      };
    }

    if (name === 'fleet_list_runs') {
      if (!this.options.fleetManager) {
        return { isError: true, content: [{ type: 'text', text: 'FleetManager unavailable.' }] };
      }
      const data = this.options.fleetManager.listRuns(rt);
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    }

    if (name === 'fleet_create_run') {
      if (!this.options.fleetManager) {
        return { isError: true, content: [{ type: 'text', text: 'FleetManager unavailable.' }] };
      }
      const run = await this.options.fleetManager.createRun(rt, {
        objective: String(args.objective || ''),
        strategy: (args.strategy as FleetRunStrategy) || 'coordinator',
        engines: Array.isArray(args.engines) ? (args.engines as SwarmEngineMode[]) : undefined,
        worktreeIsolation: Boolean(args.worktreeIsolation),
      });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, run }, null, 2) }] };
    }

    if (name === 'fleet_spawn_worker') {
      if (!this.options.fleetManager) {
        return { isError: true, content: [{ type: 'text', text: 'FleetManager unavailable.' }] };
      }
      const res = await this.options.fleetManager.spawnWorker(rt, String(args.runId || ''), {
        role: String(args.role || 'Specialist Worker'),
        objective: String(args.objective || ''),
        engineMode: args.engineMode ? (String(args.engineMode) as SwarmEngineMode) : undefined,
        parentWorkerId: args.parentWorkerId ? String(args.parentWorkerId) : undefined,
        dependsOn: Array.isArray(args.dependsOn) ? args.dependsOn.map(String) : undefined,
        worktreeIsolation: Boolean(args.worktreeIsolation),
      });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, worker: res.worker }, null, 2) }] };
    }

    if (name === 'fleet_send_message') {
      if (!this.options.fleetManager) {
        return { isError: true, content: [{ type: 'text', text: 'FleetManager unavailable.' }] };
      }
      const res = await this.options.fleetManager.sendPeerMessage(rt, String(args.runId || ''), {
        fromWorkerId: String(args.fromWorkerId || 'mcp-agent'),
        toWorkerId: String(args.toWorkerId || ''),
        kind: args.kind ? (String(args.kind) as 'steer' | 'question' | 'status' | 'worker_done' | 'decision_gate') : 'steer',
        message: String(args.message || ''),
        options: Array.isArray(args.options) ? args.options.map(String) : undefined,
        interrupt: Boolean(args.interrupt),
      });
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, mail: res.mail, wokeTargetId: res.wokeTargetId }, null, 2) }],
      };
    }

    if (name === 'fleet_reply') {
      if (!this.options.fleetManager) {
        return { isError: true, content: [{ type: 'text', text: 'FleetManager unavailable.' }] };
      }
      const run = await this.options.fleetManager.replyMailbox(
        rt,
        String(args.runId || ''),
        String(args.messageId || ''),
        String(args.answer || ''),
        args.fromWorkerId ? String(args.fromWorkerId) : undefined
      );
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, runId: run.id, status: run.status }, null, 2) }] };
    }

    if (name === 'fleet_get_status') {
      if (!this.options.fleetManager) {
        return { isError: true, content: [{ type: 'text', text: 'FleetManager unavailable.' }] };
      }
      const run = this.options.fleetManager.getRun(rt, String(args.runId || ''));
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, run }, null, 2) }] };
    }

    // ---- Unified Browser Runtime Tools ----
    if (
      name === 'browser_navigate' ||
      name === 'browser_snapshot' ||
      name === 'browser_click' ||
      name === 'browser_type' ||
      name === 'browser_press' ||
      name === 'browser_batch_actions' ||
      name === 'browser_wait_for' ||
      name === 'browser_select_option' ||
      name === 'browser_handle_dialog' ||
      name === 'browser_screenshot'
    ) {
      const fm = this.options.fleetManager;
      if (!fm) {
        return { isError: true, content: [{ type: 'text', text: 'FleetManager unavailable.' }] };
      }
      const { workerId, run, worker } = this.resolveScopedWorker(rt, args, boundScope);
      if (!run.enableBrowserControl && !worker.enableBrowserControl) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Permission denied: browser control is not enabled for this run/worker.' }],
        };
      }
      const attached = await fm.ensureWorkerBrowser(rt, run, worker);
      if (!attached.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: attached.error || 'Failed to attach browser session' }) }],
        };
      }

      let output: Record<string, unknown>;
      switch (name) {
        case 'browser_navigate': {
          const url = String(args.url || '').trim();
          if (!url) return { isError: true, content: [{ type: 'text', text: 'Missing required argument: url' }] };
          output = await fm.browserManager.browserNavigate(workerId, url);
          break;
        }
        case 'browser_snapshot':
          output = await fm.browserManager.browserSnapshot(workerId);
          break;
        case 'browser_click': {
          const target = String(args.target || '').trim();
          if (!target) return { isError: true, content: [{ type: 'text', text: 'Missing required argument: target' }] };
          output = await fm.browserManager.browserClick(workerId, target);
          break;
        }
        case 'browser_type': {
          const target = String(args.target || '').trim();
          if (!target) return { isError: true, content: [{ type: 'text', text: 'Missing required argument: target' }] };
          output = await fm.browserManager.browserType(workerId, target, String(args.text ?? ''));
          break;
        }
        case 'browser_press': {
          const key = String(args.key || '').trim();
          if (!key) return { isError: true, content: [{ type: 'text', text: 'Missing required argument: key' }] };
          output = await fm.browserManager.browserPress(workerId, key);
          break;
        }
        case 'browser_batch_actions': {
          const steps = Array.isArray(args.steps) ? (args.steps as Array<Record<string, unknown>>) : [];
          if (steps.length === 0) return { isError: true, content: [{ type: 'text', text: 'Missing required argument: steps' }] };
          const stepDelay = Number(args.stepDelayMs) || 80;
          output = await fm.browserManager.browserBatchActions(workerId, steps, stepDelay);
          break;
        }
        case 'browser_wait_for': {
          const selector = String(args.selector || '').trim();
          if (!selector) return { isError: true, content: [{ type: 'text', text: 'Missing required argument: selector' }] };
          const timeoutMs = Number(args.timeoutMs) || 10000;
          output = await fm.browserManager.browserWaitFor(workerId, selector, timeoutMs);
          break;
        }
        case 'browser_select_option': {
          const target = String(args.target || '').trim();
          if (!target) return { isError: true, content: [{ type: 'text', text: 'Missing required argument: target' }] };
          const val = String(args.value ?? args.label ?? '');
          output = await fm.browserManager.browserSelectOption(workerId, target, val);
          break;
        }
        case 'browser_handle_dialog': {
          const accept = args.accept !== false;
          const promptText = args.promptText !== undefined ? String(args.promptText) : undefined;
          output = await fm.browserManager.browserHandleDialog(workerId, accept, promptText);
          break;
        }
        case 'browser_screenshot': {
          const savePathRaw = String(args.save_path || args.savePath || '').trim();
          output = await fm.browserManager.browserScreenshot(workerId);
          if (output.ok !== false && typeof output.dataUrl === 'string') {
            fm.recordWorkerPreviewKeyframe(worker, output.dataUrl, {
              url: typeof output.url === 'string' ? output.url : undefined,
              surface: 'browser',
              runtime: rt,
              persist: true,
            });
            if (savePathRaw) {
              const b64Match = output.dataUrl.match(/^data:image\/[^;]+;base64,(.+)$/);
              if (b64Match) {
                const safeRel = savePathRaw.replace(/\\/g, '/').replace(/^\/+/, '');
                const absTarget = path.resolve(rt.record.basePath, safeRel);
                const relCheck = path.relative(rt.record.basePath, absTarget);
                if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
                  output = { ok: false, error: `save_path must stay inside workspace: ${savePathRaw}` };
                } else {
                  const pngBuf = Buffer.from(b64Match[1], 'base64');
                  fs.mkdirSync(path.dirname(absTarget), { recursive: true });
                  fs.writeFileSync(absTarget, pngBuf);
                  const normalizedRel = relCheck.replace(/\\/g, '/');
                  output = {
                    ok: true,
                    savedPath: normalizedRel,
                    bytes: pngBuf.length,
                    url: output.url,
                  };
                }
              }
            }
          }
          break;
        }
      }

      return {
        isError: output.ok === false,
        content: [{ type: 'text', text: JSON.stringify(output) }],
      };
    }

    // ---- Unified Sandbox Runtime Tools ----
    if (name === 'sandbox_exec' || name === 'sandbox_screenshot' || name === 'sandbox_sync_out') {
      const fm = this.options.fleetManager;
      if (!fm) {
        return { isError: true, content: [{ type: 'text', text: 'FleetManager unavailable.' }] };
      }
      const { workerId, run, worker } = this.resolveScopedWorker(rt, args, boundScope);
      await fm.ensureWorkerThawed(rt, run, worker);
      const requestedSandboxId = typeof args.sandboxId === 'string' ? args.sandboxId.trim() : '';
      const ownedSandboxId = worker.sandboxId || fm.sandboxManager.getWorkerSandbox(workerId)?.sandboxId || '';
      if (requestedSandboxId && ownedSandboxId && requestedSandboxId !== ownedSandboxId) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Permission denied: worker "${workerId}" owns sandbox "${ownedSandboxId}" and cannot access sandbox "${requestedSandboxId}".`,
            },
          ],
        };
      }
      const targetSandboxId = ownedSandboxId || requestedSandboxId;
      if (!targetSandboxId) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'No active sandbox bound to this worker.' }) }],
        };
      }
      const sbRecord = fm.sandboxManager.getSandboxRecord(targetSandboxId);
      if (sbRecord && sbRecord.workerId !== workerId) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Permission denied: sandbox "${targetSandboxId}" belongs to another worker.`,
            },
          ],
        };
      }

      if (name === 'sandbox_exec') {
        const command = String(args.command || '').trim();
        if (!command) return { isError: true, content: [{ type: 'text', text: 'Missing required argument: command' }] };
        const timeoutSec = args.timeoutSec !== undefined ? Number(args.timeoutSec) : undefined;
        const res = await fm.sandboxManager.execInSandbox({ sandboxId: targetSandboxId, command, timeoutSec });
        return { isError: !res.ok, content: [{ type: 'text', text: JSON.stringify(res) }] };
      }

      if (name === 'sandbox_screenshot') {
        const res = await fm.sandboxManager.screenshotSandbox({ sandboxId: targetSandboxId });
        if (!res.ok) {
          const terminalTail = fm.sandboxManager.getSandboxTerminalTail(targetSandboxId);
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  surface: 'terminal',
                  sandboxId: targetSandboxId,
                  terminalTail,
                  error: res.error || 'No GUI display in sandbox',
                }),
              },
            ],
          };
        }
        if (res.ok && res.dataUrl) {
          fm.recordWorkerPreviewKeyframe(worker, res.dataUrl, {
            url: `sandbox://${targetSandboxId}`,
            surface: 'sandbox',
            runtime: rt,
            persist: true,
          });
        }
        return { content: [{ type: 'text', text: JSON.stringify(res) }] };
      }

      // sandbox_sync_out
      const remotePath = String(args.remotePath || '/workspace/out').trim() || '/workspace/out';
      const localSubdir = String(args.localSubdir || 'sandbox-out')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+/, '');
      let safeLocalDir: string;
      try {
        safeLocalDir = rt.workspace.resolveSafePath(localSubdir || 'sandbox-out').absPath;
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : 'Invalid localSubdir' }],
        };
      }
      const res =
        remotePath === '/workspace/out' && localSubdir === 'sandbox-out'
          ? await fm.sandboxManager.collectSandboxOutputs(targetSandboxId, rt.record.basePath)
          : await fm.sandboxManager.syncOutFromSandbox(targetSandboxId, remotePath, safeLocalDir);
      return { isError: !res.ok, content: [{ type: 'text', text: JSON.stringify(res) }] };
    }

    // ---- Unified Desktop Driver Tools (bounded + background default + foreground_blocked guard) ----
    if (name === 'desktop_action' || name === 'desktop_run_steps' || name === 'desktop_ocr_region') {
      const fm = this.options.fleetManager;
      if (!fm) {
        return { isError: true, content: [{ type: 'text', text: 'FleetManager unavailable.' }] };
      }
      if (boundScope.workerId || boundScope.runId || args.workerId || args.runId) {
        const { run, worker } = this.resolveScopedWorker(rt, args, boundScope);
        if (!run.enableDesktopDriver && !worker.enableDesktopDriver) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'Permission denied: desktop driver is not enabled for this run/worker.' }],
          };
        }
      }

      if (name === 'desktop_action') {
        const action = String(args.action || '').trim();
        if (!action) return { isError: true, content: [{ type: 'text', text: 'Missing required argument: action' }] };
        let params: Record<string, unknown> | undefined;
        if (args.params && typeof args.params === 'object' && !Array.isArray(args.params)) {
          params = { ...(args.params as Record<string, unknown>) };
        } else if (typeof args.params === 'string') {
          try { params = JSON.parse(args.params) as Record<string, unknown>; } catch { params = undefined; }
        }
        // Always enforce bounded + background default (allowForeground = false).
        const res = await fm.desktopDriver.call(action, params, false);
        return { isError: !res.ok, content: [{ type: 'text', text: JSON.stringify(res) }] };
      }

      if (name === 'desktop_run_steps') {
        const steps = Array.isArray(args.steps)
          ? (args.steps as Array<{ action: string; params?: Record<string, unknown> }>)
          : [];
        if (steps.length === 0) {
          return { isError: true, content: [{ type: 'text', text: 'Missing required argument: steps' }] };
        }
        const res = await fm.desktopDriver.runSteps(steps, false);
        return { isError: !res.ok, content: [{ type: 'text', text: JSON.stringify(res) }] };
      }

      // desktop_ocr_region
      const imagePath = String(args.imagePath || '').trim();
      if (!imagePath) return { isError: true, content: [{ type: 'text', text: 'Missing required argument: imagePath' }] };
      const cropRatio = args.cropRatio !== undefined ? Number(args.cropRatio) : undefined;
      const res = await runVisionOcr(imagePath, cropRatio);
      return { isError: !res.ok, content: [{ type: 'text', text: JSON.stringify(res) }] };
    }

    // ---- Unified VeloVault Zero-Plaintext Credential Tools ----
    if (name === 'vault_lookup') {
      const fm = this.options.fleetManager;
      if (!fm) {
        return { isError: true, content: [{ type: 'text', text: 'FleetManager unavailable.' }] };
      }
      const query = String(args.query_or_domain || '').trim();
      if (!query) {
        return { isError: true, content: [{ type: 'text', text: 'Missing required argument: query_or_domain' }] };
      }
      if (!fm.vault.isUnlocked) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'VeloVault 密码库已锁定，请先在桌面端解锁' }) }],
        };
      }
      // STRICT zero-plaintext boundary: return metadata ONLY and hide human-only entries.
      const entries = fm.vault
        .lookup(query)
        .filter((meta) => meta.agentAccess !== 'deny')
        .map((meta) => ({
          entryId: meta.entryId,
          title: meta.title,
          username: meta.username,
          domains: meta.domains,
          hasPassword: meta.hasPassword,
          hasTotp: meta.hasTotp,
          riskLevel: meta.riskLevel,
          agentAccess: meta.agentAccess,
        }));
      fm.vault.recordAudit({
        actor: 'agent',
        action: 'lookup',
        workerId: boundScope?.workerId || undefined,
        detail: `MCP 检索凭据 "${query.slice(0, 60)}" → 返回 ${entries.length} 条元数据（无明文）`,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, count: entries.length, entries }) }],
      };
    }

    if (name === 'browser_autofill_credential') {
      const fm = this.options.fleetManager;
      if (!fm) {
        return { isError: true, content: [{ type: 'text', text: 'FleetManager unavailable.' }] };
      }
      const { runId, workerId, run, worker } = this.resolveScopedWorker(rt, args, boundScope);
      const entryId = String(args.entryId || '').trim();
      if (!entryId) {
        return { isError: true, content: [{ type: 'text', text: 'Missing required argument: entryId (use vault_lookup first)' }] };
      }
      await fm.ensureWorkerThawed(rt, run, worker);
      const result = await fm.requestVaultAutofill(
        {
          runId,
          workerId,
          entryId,
          passwordSelector: args.passwordSelector ? String(args.passwordSelector) : undefined,
          totpSelector: args.totpSelector ? String(args.totpSelector) : undefined,
        },
        rt
      );
      // STRICT zero-plaintext boundary: only return status, injected field types, riskLevel, or approval gate metadata.
      const safePayload = result.ok
        ? { ok: true, injected: result.injected || [], riskLevel: result.riskLevel }
        : {
            ok: false,
            error: result.error,
            ...(result.pendingApproval ? { pendingApproval: true } : {}),
            ...(result.requestId ? { requestId: result.requestId } : {}),
            ...(result.riskLevel ? { riskLevel: result.riskLevel } : {}),
          };
      return {
        isError: !result.ok,
        content: [{ type: 'text', text: JSON.stringify(safePayload) }],
      };
    }

    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown tool: ${name}` }],
    };
  }

  closeAll(): void {
    for (const session of this.sessions.values()) {
      clearInterval(session.heartbeat);
      try {
        session.res.end();
      } catch {
        // Ignore
      }
    }
    this.sessions.clear();
  }
}
