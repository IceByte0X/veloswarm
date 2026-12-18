import process from 'node:process';

function readStdinText(): Promise<string> {
  return new Promise((resolve, reject) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    const chunks: Buffer[] = [];
    process.stdin.on('data', (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf-8'));
    });
    process.stdin.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf-8').trim());
    });
    process.stdin.on('error', reject);
  });
}

function buildScopedHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
  };
  const wsId = String(process.env.VELOSWARM_WORKSPACE_ID || '').trim();
  const runId = String(process.env.VELOSWARM_RUN_ID || '').trim();
  const workerId = String(process.env.VELOSWARM_WORKER_ID || '').trim();
  if (wsId) headers['x-veloswarm-workspace-id'] = wsId;
  if (runId) headers['x-veloswarm-run-id'] = runId;
  if (workerId) headers['x-veloswarm-worker-id'] = workerId;
  return headers;
}

function printUsage(): void {
  const usage = [
    'Usage:',
    '  velo-tool list',
    "  velo-tool <tool_name> ['<json_args>']",
    "  echo '<json_args>' | velo-tool <tool_name>",
    '',
    'Environment:',
    '  VELOSWARM_DAEMON_URL       Local VeloSwarm daemon base URL',
    '  VELOSWARM_DAEMON_TOKEN     Bearer token (or VELOSWARM_MCP_TOKEN)',
    '  VELOSWARM_WORKSPACE_ID     Optional workspace scope header',
    '  VELOSWARM_RUN_ID           Optional fleet run scope header',
    '  VELOSWARM_WORKER_ID        Optional worker scope header',
  ].join('\n');
  process.stdout.write(`${usage}\n`);
}

function failJson(message: string, extra?: Record<string, unknown>): never {
  process.stderr.write(`${JSON.stringify({ ok: false, error: message, ...(extra || {}) }, null, 2)}\n`);
  process.exit(1);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    printUsage();
    process.exit(1);
  }
  const command = String(args[0] || '').trim();
  if (command === '-h' || command === '--help' || command === 'help') {
    printUsage();
    process.exit(0);
  }

  const daemonUrl = String(process.env.VELOSWARM_DAEMON_URL || '')
    .trim()
    .replace(/\/+$/, '');
  const token = String(
    process.env.VELOSWARM_DAEMON_TOKEN || process.env.VELOSWARM_MCP_TOKEN || ''
  ).trim();

  if (!daemonUrl) {
    failJson('Missing VELOSWARM_DAEMON_URL environment variable.');
  }
  if (!token) {
    failJson('Missing VELOSWARM_DAEMON_TOKEN (or VELOSWARM_MCP_TOKEN) environment variable.');
  }

  const headers = buildScopedHeaders(token);

  if (command === 'list' || command === '--list' || command === 'tools') {
    let resp: Response;
    try {
      resp = await fetch(`${daemonUrl}/v1/mcp/tools`, {
        method: 'GET',
        headers,
      });
    } catch (err) {
      failJson(`Failed to reach daemon at ${daemonUrl}: ${(err as Error).message}`);
    }
    const rawText = await resp.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
    if (!resp.ok || !parsed || parsed.ok === false) {
      const errMsg =
        (parsed && typeof parsed.error === 'string' && parsed.error) ||
        `HTTP ${resp.status}: ${rawText.slice(0, 300)}`;
      failJson(errMsg, { status: resp.status });
    }
    process.stdout.write(`${JSON.stringify(parsed, null, 2)}\n`);
    return;
  }

  // Tool invocation: velo-tool <tool_name> ['<json_args>']
  let rawJsonArg = args.length > 1 ? args.slice(1).join(' ').trim() : '';
  if (!rawJsonArg) {
    rawJsonArg = await readStdinText();
  }

  let toolArgs: Record<string, unknown> = {};
  if (rawJsonArg) {
    let parsedArgs: unknown;
    try {
      parsedArgs = JSON.parse(rawJsonArg);
    } catch (err) {
      failJson(`Invalid JSON arguments for "${command}": ${(err as Error).message}`);
    }
    if (!parsedArgs || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
      failJson(`Tool arguments for "${command}" must be a JSON object.`);
    }
    toolArgs = parsedArgs as Record<string, unknown>;
  }

  let resp: Response;
  try {
    resp = await fetch(`${daemonUrl}/v1/mcp/tool-call`, {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        tool: command,
        arguments: toolArgs,
      }),
    });
  } catch (err) {
    failJson(`Failed to reach daemon at ${daemonUrl}: ${(err as Error).message}`);
  }

  const rawText = await resp.text();
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    parsed = null;
  }

  if (!resp.ok || !parsed || parsed.ok === false || parsed.isError === true) {
    const errMsg =
      (parsed && typeof parsed.error === 'string' && parsed.error) ||
      `HTTP ${resp.status}: ${rawText.slice(0, 300)}`;
    const extra: Record<string, unknown> = { status: resp.status, tool: command };
    if (parsed && parsed.result !== undefined) {
      extra.result = parsed.result;
    }
    failJson(errMsg, extra);
  }

  const outputPayload =
    parsed.result !== undefined && typeof parsed.result === 'object' && parsed.result !== null
      ? parsed.result
      : { ok: true, tool: command, result: parsed.result ?? null };
  process.stdout.write(`${JSON.stringify(outputPayload, null, 2)}\n`);
}

main().catch((err) => {
  failJson(err instanceof Error ? err.message : String(err));
});
