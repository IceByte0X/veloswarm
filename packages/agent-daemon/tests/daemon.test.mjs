import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it, test } from 'node:test';
import { promisify } from 'node:util';
import {
  buildCodexMcpConfigArgs,
  buildExternalSessionDigest,
  clearAgentDiscoveryModelCaches,
  discoverLocalAgents,
  ensureDefaultModelIncluded,
  mergeDiscoveredModels,
  parseAgyModelsOutput,
  parseAnsiSegments,
  parseCodexModelsCache,
  parseCodexTomlNuxModels,
  parseFleetActionsFromReply,
  probeClaudeProxyModels,
  probeOpenAiCompatibleModels,
  runOpenAiApiEngine,
  scanExternalAgentHistory,
  startAgentDaemon,
  MockBrowserLauncher,
  MockCdpSession,
  VeloBrowserManager,
  VeloDesktopDriverClient,
  VeloSandboxManager,
  WorkerTerminalBridge,
} from '../dist/daemon.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function authHeaders(token, extra = {}) {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    ...extra,
  };
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

function rawUpgradeRequest(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        ...headers,
      },
    });
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          upgraded: false,
          statusCode: res.statusCode,
          body: Buffer.concat(chunks).toString('utf-8'),
        });
      });
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve({ upgraded: true, statusCode: 101, body: '' });
    });
    req.on('error', reject);
    req.end();
  });
}

async function openWsClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const events = [];
  const waiters = [];

  ws.addEventListener('message', (ev) => {
    if (typeof ev.data !== 'string') return;
    let parsed;
    try {
      parsed = JSON.parse(ev.data);
    } catch {
      return;
    }
    events.push(parsed);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      if (w.predicate(parsed)) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(parsed);
      }
    }
  });

  await new Promise((resolve, reject) => {
    const onOpen = () => {
      ws.removeEventListener('error', onErr);
      resolve();
    };
    const onErr = (err) => {
      ws.removeEventListener('open', onOpen);
      reject(err instanceof Error ? err : new Error('WebSocket connection failed'));
    };
    ws.addEventListener('open', onOpen, { once: true });
    ws.addEventListener('error', onErr, { once: true });
  });

  function waitForEvent(predicate, timeoutMs = 6000) {
    const existing = events.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(
          new Error(
            `Timed out waiting for WS event after ${timeoutMs}ms. Captured types: [${events
              .map((e) => e.type)
              .join(', ')}]`
          )
        );
      }, timeoutMs);
      waiters.push({ predicate, resolve, reject, timer });
    });
  }

  async function close() {
    if (ws.readyState === WebSocket.CLOSED) return;
    await new Promise((resolve) => {
      ws.addEventListener('close', () => resolve(), { once: true });
      ws.close();
    });
  }

  return { ws, events, waitForEvent, close };
}

/**
 * Deterministic mock engine executor supporting direct streaming, cancellation,
 * plan mode (planning + execution), swarm mode (decompose + workers + synthesis),
 * and multi-round goal convergence.
 */
function createMockEngineExecutor() {
  const seenRequests = [];
  let goalAttempt = 0;

  const executor = (_mode, req, callbacks = {}) => {
    seenRequests.push({
      prompt: req.prompt,
      contextBlock: req.contextBlock,
      cwd: req.cwd,
    });

    let aborted = false;
    let rejectFn = null;
    let timer = null;

    const abort = () => {
      aborted = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (rejectFn) {
        const err = new Error('Engine execution aborted');
        err.name = 'EngineAbortedError';
        rejectFn(err);
      }
    };

    const promise = new Promise((resolve, reject) => {
      rejectFn = reject;

      // Slow cancellable prompt for abort testing
      if (req.prompt.includes('__SLOW_CANCEL_TEST__')) {
        callbacks.onStatus?.('Running slow cancellable task');
        timer = setTimeout(() => {
          resolve({
            reply: 'Should have been cancelled',
            thinking: '',
            durationSec: 1,
            engineTag: 'mock',
          });
        }, 5000);
        return;
      }

      // 1. Plan mode: read-only planning phase
      if (req.prompt.includes('strict READ-ONLY planning mode')) {
        const planJson = JSON.stringify({
          summary: 'Update Target.md with structured release checklist.',
          steps: [
            {
              id: 'step-1',
              title: 'Inspect Target.md',
              description: 'Review current content before proposing edits.',
              targetFiles: ['Notes/Target.md'],
              operation: 'read',
              estimatedRisk: 'low',
            },
            {
              id: 'step-2',
              title: 'Propose update to Target.md',
              description: 'Add release checklist section to Notes/Target.md.',
              targetFiles: ['Notes/Target.md'],
              operation: 'modify',
              estimatedRisk: 'medium',
            },
          ],
          affectedFiles: ['Notes/Target.md'],
          risks: ['Confirm checklist items before applying.'],
        });
        resolve({ reply: planJson, thinking: 'Planning steps', durationSec: 0.05, engineTag: 'mock' });
        return;
      }

      // 2. Plan mode: approved execution phase
      if (req.prompt.includes('Execute the approved plan for goal:')) {
        const execJson = JSON.stringify({
          summary: 'Prepared release checklist edit for Notes/Target.md.',
          edits: [
            {
              path: 'Notes/Target.md',
              content: '# Target Note\n\n## Release Checklist\n- [x] Verified by Plan Mode\n',
              reason: 'Apply approved release checklist plan',
            },
          ],
        });
        resolve({ reply: execJson, thinking: '', durationSec: 0.05, engineTag: 'mock' });
        return;
      }

      // 3. Swarm mode: decomposer
      if (req.prompt.includes('Decompose the following task into up to')) {
        const subtasks = [
          {
            workerId: 'worker_alpha',
            role: 'Docs Researcher',
            objective: 'Inspect architecture notes',
            readFiles: ['Notes/Target.md'],
            writeFiles: ['Notes/SwarmA.md'],
          },
          {
            workerId: 'worker_beta',
            role: 'QA Auditor',
            objective: 'Verify test coverage notes',
            readFiles: ['Notes/Target.md'],
            writeFiles: ['Notes/SwarmB.md'],
          },
        ];
        resolve({ reply: JSON.stringify(subtasks), thinking: '', durationSec: 0.02, engineTag: 'mock' });
        return;
      }

      // 4. Swarm mode: worker execution
      if (req.prompt.startsWith('Swarm Worker Role:')) {
        const roleLine = req.prompt.split('\n')[0];
        resolve({
          reply: `Completed analysis for ${roleLine}`,
          thinking: '',
          durationSec: 0.03,
          engineTag: 'mock',
        });
        return;
      }

      // 5. Swarm mode: synthesizer
      if (req.prompt.startsWith('Synthesize all swarm worker results')) {
        resolve({
          reply: 'Swarm Synthesis Complete: Docs Researcher and QA Auditor reports merged.',
          thinking: '',
          durationSec: 0.03,
          engineTag: 'mock',
        });
        return;
      }

      // 6. Goal mode: iterative convergence (fails round 1, converges round 2)
      if (req.prompt.startsWith('Goal Iteration ')) {
        goalAttempt += 1;
        if (goalAttempt === 1) {
          resolve({
            reply: JSON.stringify({
              planSummary: 'Round 1: create initial GoalOut.md draft',
              edits: [
                {
                  path: 'Notes/GoalOut.md',
                  content: '# Goal Output\nDraft without final marker.\n',
                },
              ],
              ok: true,
            }),
            thinking: '',
            durationSec: 0.02,
            engineTag: 'mock',
          });
          return;
        }
        resolve({
          reply: JSON.stringify({
            planSummary: 'Round 2: add required CONVERGED_OK marker',
            edits: [
              {
                path: 'Notes/GoalOut.md',
                content: '# Goal Output\nAll checks satisfied.\nCONVERGED_OK\n',
              },
            ],
            ok: true,
          }),
          thinking: '',
          durationSec: 0.02,
          engineTag: 'mock',
        });
        return;
      }

      // 7. Direct streaming mode
      timer = setTimeout(() => {
        if (aborted) return;
        callbacks.onStatus?.('Thinking...');
        callbacks.onThinking?.('Checking active workspace context.');
        callbacks.onTextDelta?.('Hello ');
        callbacks.onTextDelta?.('Hello from Synapse Daemon!');
        const hasSyncedCtx = req.contextBlock.includes('SYNCED_SELECTION_TOKEN_42');
        const reply = hasSyncedCtx
          ? 'Hello from Synapse Daemon! [CTX_OK]'
          : 'Hello from Synapse Daemon!';
        resolve({
          reply,
          thinking: 'Checking active workspace context.',
          durationSec: 0.04,
          engineTag: 'mock',
        });
      }, 15);
    });

    return { promise, abort };
  };

  return { executor, seenRequests };
}

describe('Synapse Agent Daemon Integration Suite', () => {
  it('1. boots standalone on 127.0.0.1, writes daemon.json with 0600 mode, serves /v1/health, and cleans up on shutdown', async () => {
    const stateDir = makeTempDir('synapse-daemon-state-');
    try {
      const handle = await startAgentDaemon({
        port: 0,
        stateDir,
        disableOsNotify: true,
        disableAutoServices: true,
      });

      assert.equal(handle.host, '127.0.0.1');
      assert.ok(handle.port > 0);
      assert.equal(handle.token.length, 64);
      assert.ok(fs.existsSync(handle.stateFilePath));

      if (process.platform !== 'win32') {
        const fileMode = fs.statSync(handle.stateFilePath).mode & 0o777;
        const dirMode = fs.statSync(stateDir).mode & 0o777;
        assert.equal(fileMode, 0o600, `daemon.json mode must be 0600, got ${fileMode.toString(8)}`);
        assert.equal(dirMode, 0o700, `stateDir mode must be 0700, got ${dirMode.toString(8)}`);
      }

      const persisted = JSON.parse(fs.readFileSync(handle.stateFilePath, 'utf-8'));
      assert.equal(persisted.host, '127.0.0.1');
      assert.equal(persisted.port, handle.port);
      assert.equal(persisted.token, handle.token);
      assert.equal(persisted.pid, process.pid);
      assert.equal(persisted.version, '6.0.0');
      assert.equal(persisted.protocolVersion, '1.0');

      const healthRes = await fetchJson(`${handle.url}/v1/health`);
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.json.ok, true);
      assert.equal(healthRes.json.version, '6.0.0');
      assert.equal(healthRes.json.protocolVersion, '1.0');
      assert.equal(healthRes.json.pid, process.pid);
      assert.equal(healthRes.json.workspaceCount, 0);
      assert.equal(healthRes.text.includes(handle.token), false, '/v1/health must never expose token');

      await handle.close();
      assert.equal(
        fs.existsSync(handle.stateFilePath),
        false,
        'daemon.json should be cleaned up on graceful shutdown'
      );
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('2. enforces strict Bearer auth, Origin firewall (403), app://obsidian.md allowlist, and one-time WS tickets', async () => {
    const stateDir = makeTempDir('synapse-daemon-sec-');
    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
    });

    try {
      // Missing Bearer -> 401
      for (const [method, route] of [
        ['GET', '/v1/workspaces'],
        ['POST', '/v1/auth/ws-ticket'],
        ['GET', '/v1/gateways/status'],
        ['GET', '/v1/mcp/sse'],
      ]) {
        const res = await fetchJson(`${handle.url}${route}`, { method });
        assert.equal(res.status, 401, `${method} ${route} without token must return 401`);
      }

      // Wrong Bearer -> 401
      const wrongRes = await fetchJson(`${handle.url}/v1/workspaces`, {
        headers: authHeaders('0'.repeat(64)),
      });
      assert.equal(wrongRes.status, 401);

      // External Origin -> 403 even with valid Bearer or on /v1/health
      const evilHealth = await fetchJson(`${handle.url}/v1/health`, {
        headers: { Origin: 'https://evil.example' },
      });
      assert.equal(evilHealth.status, 403);
      assert.equal(evilHealth.json.code, 'ORIGIN_FORBIDDEN');

      const evilWsList = await fetchJson(`${handle.url}/v1/workspaces`, {
        headers: authHeaders(handle.token, { Origin: 'https://evil.example' }),
      });
      assert.equal(evilWsList.status, 403);

      // Trusted Obsidian renderer Origin -> 200
      const obsidianRes = await fetchJson(`${handle.url}/v1/workspaces`, {
        headers: authHeaders(handle.token, { Origin: 'app://obsidian.md' }),
      });
      assert.equal(obsidianRes.status, 200);
      assert.equal(obsidianRes.headers.get('access-control-allow-origin'), 'app://obsidian.md');

      // Local loopback origins allowed
      for (const localOrigin of [
        'http://127.0.0.1:47832',
        'http://localhost:3000',
        'http://[::1]:8080',
      ]) {
        const okRes = await fetchJson(`${handle.url}/v1/health`, {
          headers: { Origin: localOrigin },
        });
        assert.equal(okRes.status, 200, `Origin ${localOrigin} should be allowed`);
      }

      // Unauthenticated WS upgrade -> 401
      const unauthWs = await rawUpgradeRequest(handle.port, '/v1/events');
      assert.equal(unauthWs.upgraded, false);
      assert.equal(unauthWs.statusCode, 401);

      // Evil Origin WS upgrade even with valid Bearer -> 403
      const evilWs = await rawUpgradeRequest(handle.port, '/v1/events', {
        Origin: 'https://evil.example',
        Authorization: `Bearer ${handle.token}`,
      });
      assert.equal(evilWs.upgraded, false);
      assert.equal(evilWs.statusCode, 403);

      // One-time WS ticket succeeds once and fails on replay
      const ticketRes = await fetchJson(`${handle.url}/v1/auth/ws-ticket`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: '{}',
      });
      assert.equal(ticketRes.status, 200);
      assert.ok(ticketRes.json.ticket);

      const client = await openWsClient(
        `${handle.wsUrl}?ticket=${encodeURIComponent(ticketRes.json.ticket)}`
      );
      client.ws.send(JSON.stringify({ type: 'ping' }));
      const pong = await client.waitForEvent((e) => e.type === 'pong');
      assert.equal(pong.type, 'pong');
      await client.close();

      // Replaying the same ticket MUST be rejected with 401
      const replayWs = await rawUpgradeRequest(
        handle.port,
        `/v1/events?ticket=${encodeURIComponent(ticketRes.json.ticket)}`
      );
      assert.equal(replayWs.upgraded, false);
      assert.equal(replayWs.statusCode, 401);
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('3. enforces strict multi-workspace isolation (memory, sessions, per-message delete, proposals, snapshots, legacy import)', async () => {
    const stateDir = makeTempDir('synapse-daemon-iso-state-');
    const wsADir = makeTempDir('synapse-daemon-wsA-');
    const wsBDir = makeTempDir('synapse-daemon-wsB-');

    // Seed Workspace A with notes + legacy plugin settings & legacy memory (non-destructive import test)
    fs.mkdirSync(path.join(wsADir, 'Notes'), { recursive: true });
    fs.writeFileSync(path.join(wsADir, 'Notes', 'Alpha.md'), '# Alpha Note\nInitial A\n', 'utf-8');
    fs.mkdirSync(path.join(wsADir, '.obsidian', 'plugins', 'agent-task-bridge'), { recursive: true });
    fs.writeFileSync(
      path.join(wsADir, '.obsidian', 'plugins', 'agent-task-bridge', 'data.json'),
      JSON.stringify({ agentName: 'Legacy Imported Agent', autoCompileMemory: false }),
      'utf-8'
    );
    fs.mkdirSync(path.join(wsADir, '_antigravity_bridge'), { recursive: true });
    fs.writeFileSync(
      path.join(wsADir, '_antigravity_bridge', 'vault_memory.json'),
      JSON.stringify({
        version: 1,
        vaultPath: wsADir,
        facts: [
          {
            id: 'legacy_mem_1',
            content: 'Legacy Workspace A Fact',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      }),
      'utf-8'
    );

    fs.mkdirSync(path.join(wsBDir, 'Notes'), { recursive: true });
    fs.writeFileSync(path.join(wsBDir, 'Notes', 'Beta.md'), '# Beta Note\nInitial B\n', 'utf-8');

    const mock = createMockEngineExecutor();
    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
      engineExecutor: mock.executor,
    });

    try {
      const regA = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsADir, name: 'Workspace A', kind: 'obsidian-vault' }),
      });
      const regB = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsBDir, name: 'Workspace B', kind: 'folder' }),
      });
      assert.equal(regA.status, 200);
      assert.equal(regB.status, 200);
      const wsAId = regA.json.workspace.id;
      const wsBId = regB.json.workspace.id;
      assert.notEqual(wsAId, wsBId);

      // Verify legacy settings imported non-destructively in Workspace A only
      const settingsA = await fetchJson(`${handle.url}/v1/workspaces/${wsAId}/settings`, {
        headers: authHeaders(handle.token),
      });
      assert.equal(settingsA.json.settings.agentName, 'Legacy Imported Agent');
      assert.ok(
        fs.existsSync(path.join(wsADir, '.obsidian', 'plugins', 'agent-task-bridge', 'data.json')),
        'Legacy plugin data.json must remain untouched'
      );

      // Disable autoCompileMemory on B too for clean test isolation
      await fetchJson(`${handle.url}/v1/workspaces/${wsBId}/settings`, {
        method: 'PUT',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ settings: { autoCompileMemory: false } }),
      });

      // Memory isolation: A has legacy + new fact; B only has its own fact
      const addMemA = await fetchJson(`${handle.url}/v1/workspaces/${wsAId}/memory`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ content: 'Secret Fact Only In A' }),
      });
      const addMemB = await fetchJson(`${handle.url}/v1/workspaces/${wsBId}/memory`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ content: 'Secret Fact Only In B' }),
      });
      assert.equal(addMemA.status, 200);
      assert.equal(addMemB.status, 200);

      const memA = await fetchJson(`${handle.url}/v1/workspaces/${wsAId}/memory`, {
        headers: authHeaders(handle.token),
      });
      const memB = await fetchJson(`${handle.url}/v1/workspaces/${wsBId}/memory`, {
        headers: authHeaders(handle.token),
      });
      assert.ok(memA.json.facts.some((f) => f.content === 'Legacy Workspace A Fact'));
      assert.ok(memA.json.facts.some((f) => f.content === 'Secret Fact Only In A'));
      assert.equal(memA.json.facts.some((f) => f.content.includes('Only In B')), false);
      assert.equal(memB.json.facts.length, 1);
      assert.equal(memB.json.facts[0].content, 'Secret Fact Only In B');

      // Delete memory fact in A and verify B untouched
      const delMemA = await fetchJson(
        `${handle.url}/v1/workspaces/${wsAId}/memory/${addMemA.json.fact.id}`,
        { method: 'DELETE', headers: authHeaders(handle.token) }
      );
      assert.equal(delMemA.status, 200);
      const memBAfter = await fetchJson(`${handle.url}/v1/workspaces/${wsBId}/memory`, {
        headers: authHeaders(handle.token),
      });
      assert.equal(memBAfter.json.facts.length, 1);

      // Session & per-message delete isolation
      const createSessA = await fetchJson(`${handle.url}/v1/workspaces/${wsAId}/sessions`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ title: 'Session A' }),
      });
      const createSessB = await fetchJson(`${handle.url}/v1/workspaces/${wsBId}/sessions`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ title: 'Session B' }),
      });
      const sidA = createSessA.json.session.localId;
      const sidB = createSessB.json.session.localId;

      // Run direct chat in A to populate 2 messages (user + assistant)
      const ticketRes = await fetchJson(`${handle.url}/v1/auth/ws-ticket`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: '{}',
      });
      const wsClientA = await openWsClient(
        `${handle.wsUrl}?ticket=${encodeURIComponent(ticketRes.json.ticket)}&workspaceId=${wsAId}`
      );
      await fetchJson(`${handle.url}/v1/workspaces/${wsAId}/chat`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ prompt: 'Message for A', sessionId: sidA, mode: 'direct' }),
      });
      await wsClientA.waitForEvent((e) => e.type === 'run.completed');
      await wsClientA.close();

      // Verify sessions list isolation
      const listA = await fetchJson(`${handle.url}/v1/workspaces/${wsAId}/sessions`, {
        headers: authHeaders(handle.token),
      });
      const listB = await fetchJson(`${handle.url}/v1/workspaces/${wsBId}/sessions`, {
        headers: authHeaders(handle.token),
      });
      assert.equal(listA.json.sessions.length, 1);
      assert.equal(listA.json.sessions[0].messages.length, 2);
      assert.equal(listB.json.sessions.length, 1);
      assert.equal(listB.json.sessions[0].messages.length, 0);

      // Per-message delete in A
      const msgToDelete = listA.json.sessions[0].messages[0].id;
      assert.ok(msgToDelete);
      const delMsg = await fetchJson(
        `${handle.url}/v1/workspaces/${wsAId}/sessions/${sidA}/messages/${msgToDelete}`,
        { method: 'DELETE', headers: authHeaders(handle.token) }
      );
      assert.equal(delMsg.status, 200);
      const afterDelMsg = await fetchJson(
        `${handle.url}/v1/workspaces/${wsAId}/sessions/${sidA}`,
        { headers: authHeaders(handle.token) }
      );
      assert.equal(afterDelMsg.json.session.messages.length, 1);
      assert.equal(
        afterDelMsg.json.session.messages.some((m) => m.id === msgToDelete),
        false
      );

      // Proposals & Snapshots strict isolation
      const rtA = handle.registry.getRuntimeOrThrow(wsAId);
      const propA = rtA.proposalStore.createProposal({
        targetPath: 'Notes/Alpha.md',
        proposedContent: '# Alpha Note\nUpdated A\n',
        reason: 'Isolation test edit A',
      });
      const propsA = await fetchJson(`${handle.url}/v1/workspaces/${wsAId}/proposals`, {
        headers: authHeaders(handle.token),
      });
      const propsB = await fetchJson(`${handle.url}/v1/workspaces/${wsBId}/proposals`, {
        headers: authHeaders(handle.token),
      });
      assert.equal(propsA.json.proposals.length, 1);
      assert.equal(propsB.json.proposals.length, 0);

      const applyA = await fetchJson(
        `${handle.url}/v1/workspaces/${wsAId}/proposals/${propA.id}/resolve`,
        {
          method: 'POST',
          headers: authHeaders(handle.token),
          body: JSON.stringify({ action: 'apply' }),
        }
      );
      assert.equal(applyA.status, 200);
      assert.ok(applyA.json.snapshotId);

      const snapsA = await fetchJson(`${handle.url}/v1/workspaces/${wsAId}/snapshots`, {
        headers: authHeaders(handle.token),
      });
      const snapsB = await fetchJson(`${handle.url}/v1/workspaces/${wsBId}/snapshots`, {
        headers: authHeaders(handle.token),
      });
      assert.equal(snapsA.json.snapshots.length, 1);
      assert.equal(snapsB.json.snapshots.length, 0);
      assert.equal(
        fs.readFileSync(path.join(wsBDir, 'Notes', 'Beta.md'), 'utf-8'),
        '# Beta Note\nInitial B\n'
      );

      // Delete session B cleanly
      const delSessB = await fetchJson(`${handle.url}/v1/workspaces/${wsBId}/sessions/${sidB}`, {
        method: 'DELETE',
        headers: authHeaders(handle.token),
      });
      assert.equal(delSessB.status, 200);
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsADir, { recursive: true, force: true });
      fs.rmSync(wsBDir, { recursive: true, force: true });
    }
  });

  it('4. executes full WS + Orchestrator E2E (editor.context_sync, direct, cancel, plan->proposal->apply->rollback, swarm, goal)', async () => {
    const stateDir = makeTempDir('synapse-daemon-e2e-state-');
    const wsDir = makeTempDir('synapse-daemon-e2e-ws-');
    fs.mkdirSync(path.join(wsDir, 'Notes'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'Notes', 'Target.md'), '# Target Note\nOriginal Body\n', 'utf-8');

    const mock = createMockEngineExecutor();
    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
      engineExecutor: mock.executor,
    });

    let wsClient = null;
    try {
      const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsDir, name: 'E2E Workspace', kind: 'folder' }),
      });
      const wsId = reg.json.workspace.id;

      // Connect WS via one-time ticket
      const ticketRes = await fetchJson(`${handle.url}/v1/auth/ws-ticket`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: '{}',
      });
      wsClient = await openWsClient(
        `${handle.wsUrl}?ticket=${encodeURIComponent(ticketRes.json.ticket)}&workspaceId=${wsId}`
      );

      // A. editor.context_sync client -> server WS frame
      wsClient.ws.send(
        JSON.stringify({
          type: 'editor.context_sync',
          workspaceId: wsId,
          context: {
            clientId: 'test-client-1',
            clientType: 'vscode',
            activeFilePath: 'Notes/Target.md',
            selectionText: 'SYNCED_SELECTION_TOKEN_42',
            updatedAt: new Date().toISOString(),
          },
        })
      );
      // Confirm via ping roundtrip so editor.context_sync is guaranteed processed in order
      wsClient.ws.send(JSON.stringify({ type: 'ping' }));
      await wsClient.waitForEvent((e) => e.type === 'pong');
      const rt = handle.registry.getRuntimeOrThrow(wsId);
      assert.equal(rt.editorContext?.activeFilePath, 'Notes/Target.md');
      assert.equal(rt.editorContext?.selectionText, 'SYNCED_SELECTION_TOKEN_42');

      // B. Direct streaming chat (run.delta + run.completed + synced context used)
      const directRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/chat`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ prompt: 'Say hello with context', mode: 'direct' }),
      });
      assert.equal(directRes.status, 200);
      assert.equal(directRes.json.mode, 'direct');
      const directRunId = directRes.json.runId;

      const deltaEv = await wsClient.waitForEvent(
        (e) => e.type === 'run.delta' && e.runId === directRunId
      );
      assert.ok(deltaEv.accumulated.length > 0);
      const completedDirect = await wsClient.waitForEvent(
        (e) => e.type === 'run.completed' && e.runId === directRunId
      );
      assert.ok(completedDirect.message.text.includes('[CTX_OK]'));

      // C. Run cancellation -> run.aborted
      const slowRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/chat`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ prompt: '__SLOW_CANCEL_TEST__', mode: 'direct' }),
      });
      const slowRunId = slowRes.json.runId;
      await wsClient.waitForEvent((e) => e.type === 'run.status' && e.runId === slowRunId);
      const cancelRes = await fetchJson(
        `${handle.url}/v1/workspaces/${wsId}/runs/${slowRunId}/cancel`,
        { method: 'POST', headers: authHeaders(handle.token), body: '{}' }
      );
      assert.equal(cancelRes.status, 200);
      assert.equal(cancelRes.json.cancelled, true);
      const abortedEv = await wsClient.waitForEvent(
        (e) => e.type === 'run.aborted' && e.runId === slowRunId
      );
      assert.equal(abortedEv.runId, slowRunId);

      // D. Plan mode -> plan.ready -> approve-plan -> proposal.created -> resolve(apply) -> rollback
      const planRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/chat`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          prompt: 'Add release checklist to Target.md',
          mode: 'plan',
          writeProposalMode: true,
        }),
      });
      assert.equal(planRes.status, 200);
      assert.equal(planRes.json.status, 'waiting_plan_approval');
      assert.ok(planRes.json.planProposal);
      const planRunId = planRes.json.runId;

      const planReadyEv = await wsClient.waitForEvent(
        (e) => e.type === 'plan.ready' && e.runId === planRunId
      );
      assert.equal(planReadyEv.proposal.status, 'pending_approval');

      // Guarantee zero writes occurred before approval
      assert.equal(
        fs.readFileSync(path.join(wsDir, 'Notes', 'Target.md'), 'utf-8'),
        '# Target Note\nOriginal Body\n'
      );

      const approveRes = await fetchJson(
        `${handle.url}/v1/workspaces/${wsId}/runs/${planRunId}/approve-plan`,
        {
          method: 'POST',
          headers: authHeaders(handle.token),
          body: JSON.stringify({ decision: { action: 'approve', feedback: 'Proceed cleanly' } }),
        }
      );
      assert.equal(approveRes.status, 200);

      const propCreatedEv = await wsClient.waitForEvent((e) => e.type === 'proposal.created');
      assert.equal(propCreatedEv.proposal.targetPath, 'Notes/Target.md');
      assert.equal(propCreatedEv.proposal.status, 'pending');

      await wsClient.waitForEvent((e) => e.type === 'run.completed' && e.runId === planRunId);

      // Target file must STILL be untouched until user applies proposal
      assert.equal(
        fs.readFileSync(path.join(wsDir, 'Notes', 'Target.md'), 'utf-8'),
        '# Target Note\nOriginal Body\n'
      );

      // Apply proposal -> writes file + creates TimeMachine snapshot + emits proposal.resolved
      const resolveRes = await fetchJson(
        `${handle.url}/v1/workspaces/${wsId}/proposals/${propCreatedEv.proposal.id}/resolve`,
        {
          method: 'POST',
          headers: authHeaders(handle.token),
          body: JSON.stringify({ action: 'apply' }),
        }
      );
      assert.equal(resolveRes.status, 200);
      assert.equal(resolveRes.json.proposal.status, 'applied');
      assert.ok(resolveRes.json.snapshotId);
      assert.ok(
        fs.readFileSync(path.join(wsDir, 'Notes', 'Target.md'), 'utf-8').includes('Release Checklist')
      );

      const propResolvedEv = await wsClient.waitForEvent(
        (e) => e.type === 'proposal.resolved' && e.proposalId === propCreatedEv.proposal.id
      );
      assert.equal(propResolvedEv.status, 'applied');

      // Rollback TimeMachine snapshot -> restores original content
      const rollbackRes = await fetchJson(
        `${handle.url}/v1/workspaces/${wsId}/snapshots/${resolveRes.json.snapshotId}/rollback`,
        { method: 'POST', headers: authHeaders(handle.token), body: '{}' }
      );
      assert.equal(rollbackRes.status, 200);
      assert.deepEqual(rollbackRes.json.restoredFiles, ['Notes/Target.md']);
      assert.equal(
        fs.readFileSync(path.join(wsDir, 'Notes', 'Target.md'), 'utf-8'),
        '# Target Note\nOriginal Body\n'
      );

      // E. Swarm mode -> swarm.worker_update + synthesis
      const swarmRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/chat`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          prompt: 'Audit architecture and QA in parallel',
          mode: 'swarm',
          maxSwarmConcurrency: 2,
        }),
      });
      assert.equal(swarmRes.status, 200);
      const swarmRunId = swarmRes.json.runId;

      const swarmCompleted = await wsClient.waitForEvent(
        (e) => e.type === 'run.completed' && e.runId === swarmRunId
      );
      const workerUpdates = wsClient.events.filter(
        (e) => e.type === 'swarm.worker_update' && e.runId === swarmRunId
      );
      assert.ok(workerUpdates.length >= 4, 'Expected multiple swarm.worker_update frames');
      assert.equal(swarmCompleted.message.swarmState.status, 'completed');
      assert.ok(swarmCompleted.message.text.includes('Swarm Synthesis Complete'));

      // F. Goal mode -> goal.iteration events + convergence on iteration 2
      const goalRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/chat`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          prompt: 'Create verified GoalOut.md with CONVERGED_OK marker',
          mode: 'goal',
          maxIterations: 4,
          goalCriteria: [
            {
              id: 'c1',
              label: 'File exists',
              kind: 'file_exists',
              targetPath: 'Notes/GoalOut.md',
            },
            {
              id: 'c2',
              label: 'Contains marker',
              kind: 'contains_text',
              targetPath: 'Notes/GoalOut.md',
              expected: 'CONVERGED_OK',
            },
          ],
        }),
      });
      assert.equal(goalRes.status, 200);
      const goalRunId = goalRes.json.runId;

      const goalCompleted = await wsClient.waitForEvent(
        (e) => e.type === 'run.completed' && e.runId === goalRunId
      );
      const goalIters = wsClient.events.filter(
        (e) => e.type === 'goal.iteration' && e.runId === goalRunId
      );
      assert.equal(goalIters.length, 2, 'Expected 2 goal.iteration events');
      assert.equal(goalIters[0].record.passed, false);
      assert.equal(goalIters[1].record.passed, true);
      assert.equal(goalIters[1].record.converged, true);
      assert.equal(goalCompleted.message.goalState.converged, true);
      assert.ok(
        fs.readFileSync(path.join(wsDir, 'Notes', 'GoalOut.md'), 'utf-8').includes('CONVERGED_OK')
      );

      // G. Gateways, Workflows, Bots, Connectors quick checks
      const gwStatus = await fetchJson(`${handle.url}/v1/gateways/status?workspaceId=${wsId}`, {
        headers: authHeaders(handle.token),
      });
      assert.equal(gwStatus.status, 200);
      assert.equal(gwStatus.json.status.running, false);

      const wfList = await fetchJson(`${handle.url}/v1/workflows?workspaceId=${wsId}`, {
        headers: authHeaders(handle.token),
      });
      assert.equal(wfList.status, 200);
      assert.ok(wfList.json.workflows.length >= 4);

      const botsRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/bots`, {
        headers: authHeaders(handle.token),
      });
      assert.equal(botsRes.status, 200);
      assert.ok(botsRes.json.bots.some((b) => b.id === 'default'));
    } finally {
      if (wsClient) await wsClient.close();
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('5. serves Bearer-protected MCP SSE JSON-RPC (initialize, tools/list, tools/call with PrivacyGuard)', async () => {
    const stateDir = makeTempDir('synapse-daemon-mcp-state-');
    const wsDir = makeTempDir('synapse-daemon-mcp-ws-');
    fs.mkdirSync(path.join(wsDir, 'Notes'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'Private'), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, 'Notes', 'Architecture.md'),
      '# Synapse Architecture\nDaemon binds 127.0.0.1 cleanly.\nToken sample: sk-1234567890abcdefghijklmnop\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(wsDir, 'Private', 'Secret.md'),
      '# Top Secret\nNever expose this private note.\n',
      'utf-8'
    );

    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
    });

    const sseAbort = new AbortController();
    try {
      const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsDir, name: 'MCP Workspace', kind: 'folder' }),
      });
      const wsId = reg.json.workspace.id;

      // Open authenticated SSE stream and parse the `endpoint` event
      const sseRes = await fetch(`${handle.url}/v1/mcp/sse?workspaceId=${wsId}`, {
        headers: { Authorization: `Bearer ${handle.token}` },
        signal: sseAbort.signal,
      });
      assert.equal(sseRes.status, 200);
      assert.ok(sseRes.headers.get('content-type')?.includes('text/event-stream'));

      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = '';

      async function readUntil(predicate) {
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          if (predicate(sseBuffer)) return sseBuffer;
          const { value, done } = await reader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });
        }
        return sseBuffer;
      }

      await readUntil((buf) => buf.includes('event: endpoint') && buf.includes('\n\n'));
      const endpointMatch = sseBuffer.match(/event: endpoint\ndata: ([^\n]+)/);
      assert.ok(endpointMatch, `Expected SSE endpoint event, got: ${sseBuffer}`);
      const msgEndpoint = `${handle.url}${endpointMatch[1].trim()}`;

      // 1. initialize
      const initRes = await fetchJson(msgEndpoint, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      assert.equal(initRes.status, 200);
      assert.equal(initRes.json.result.protocolVersion, '2024-11-05');
      assert.equal(initRes.json.result.serverInfo.name, 'synapse-agent-daemon');

      // Confirm SSE stream also delivered JSON-RPC message event
      await readUntil((buf) => buf.includes('"id":1') && buf.includes('event: message'));

      // 2. tools/list
      const listRes = await fetchJson(msgEndpoint, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      });
      assert.equal(listRes.status, 200);
      const toolNames = listRes.json.result.tools.map((t) => t.name);
      for (const expected of [
        'search_notes',
        'read_note',
        'propose_edit',
        'list_notes',
        'get_memory',
        'add_memory',
      ]) {
        assert.ok(toolNames.includes(expected), `Missing MCP tool: ${expected}`);
      }

      // 3. tools/call: list_notes (excludes Private/Secret.md)
      const listNotesRes = await fetchJson(msgEndpoint, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'list_notes', arguments: {} },
        }),
      });
      const listed = JSON.parse(listNotesRes.json.result.content[0].text);
      assert.equal(listed.notes.length, 1);
      assert.equal(listed.notes[0].path, 'Notes/Architecture.md');

      // 4. tools/call: search_notes
      const searchRes = await fetchJson(msgEndpoint, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'search_notes', arguments: { query: 'Synapse Architecture' } },
        }),
      });
      const searchPayload = JSON.parse(searchRes.json.result.content[0].text);
      assert.ok(searchPayload.hits.some((h) => h.path === 'Notes/Architecture.md'));

      // 5. tools/call: read_note (sanitizes secret + blocks Private/)
      const readOk = await fetchJson(msgEndpoint, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'read_note', arguments: { path: 'Notes/Architecture.md' } },
        }),
      });
      const noteText = readOk.json.result.content[0].text;
      assert.ok(noteText.includes('[REDACTED_SECRET]'));
      assert.equal(noteText.includes('sk-1234567890'), false);

      const readBlocked = await fetchJson(msgEndpoint, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'read_note', arguments: { path: 'Private/Secret.md' } },
        }),
      });
      assert.equal(readBlocked.json.result.isError, true);

      // 6. tools/call: add_memory + get_memory + propose_edit
      const addMem = await fetchJson(msgEndpoint, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: { name: 'add_memory', arguments: { content: 'MCP added workspace rule' } },
        }),
      });
      assert.equal(addMem.json.result.isError, undefined);

      const getMem = await fetchJson(msgEndpoint, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 8,
          method: 'tools/call',
          params: { name: 'get_memory', arguments: {} },
        }),
      });
      const memData = JSON.parse(getMem.json.result.content[0].text);
      assert.ok(memData.facts.some((f) => f.content === 'MCP added workspace rule'));

      const propEdit = await fetchJson(msgEndpoint, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: {
            name: 'propose_edit',
            arguments: {
              targetPath: 'Notes/Architecture.md',
              proposedContent: '# Synapse Architecture\nUpdated via MCP SSE.\n',
              reason: 'MCP E2E test proposal',
            },
          },
        }),
      });
      assert.equal(propEdit.json.result.isError, undefined);
      const props = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/proposals`, {
        headers: authHeaders(handle.token),
      });
      assert.equal(props.json.proposals.length, 1);

      reader.cancel().catch(() => {});
    } finally {
      sseAbort.abort();
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('supports Swarm v2 multi-engine fan-out, multi-bot collaboration, and proposal inline comment revision', async () => {
    const stateDir = makeTempDir('synapse-daemon-swarmv2-state-');
    const wsDir = makeTempDir('synapse-daemon-swarmv2-ws-');
    fs.writeFileSync(path.join(wsDir, 'Spec.md'), '# Spec\nLine 1\nLine 2\n', 'utf8');

    const seenEngines = [];
    const seenPrompts = [];

    const mockEngineExecutor = (mode, req) => {
      seenEngines.push(mode);
      seenPrompts.push(req.prompt);
      const promise = (async () => {
        if (req.prompt.includes('Revise the proposed file edit')) {
          return {
            reply: JSON.stringify({
              summary: 'Applied line #2 reviewer comment',
              content: '# Spec\nLine 1\nLine 2 (Revised with clarity)\n',
            }),
            thinking: '',
            durationMs: 12,
          };
        }
        return {
          reply: `Engine ${mode} answer for: ${req.prompt.slice(0, 60)}`,
          thinking: '',
          durationMs: 10,
        };
      })();
      return { promise, abort: () => {} };
    };

    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
      engineExecutor: mockEngineExecutor,
    });

    try {
      const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsDir, name: 'SwarmV2 Test', kind: 'folder' }),
      });
      assert.equal(reg.status, 200);
      const wsId = reg.json.workspace.id;

      // Register two specialist bots with distinct engines
      await fetchJson(`${handle.url}/v1/workspaces/${wsId}/bots`, {
        method: 'PUT',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          bot: {
            id: 'architect',
            name: 'Architect Bot',
            icon: 'layers',
            description: 'System design specialist',
            systemPrompt: 'Focus on architecture',
            accessMode: 'diff-only',
            tools: { autoRag: false, graphLinks: false, activeNote: false, mcpTools: false, workflows: false },
            scopeFolders: [],
            engineOverride: 'claude',
            modelOverride: '',
            triggerAliases: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        }),
      });
      await fetchJson(`${handle.url}/v1/workspaces/${wsId}/bots`, {
        method: 'PUT',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          bot: {
            id: 'reviewer',
            name: 'Reviewer Bot',
            icon: 'shield',
            description: 'Security and edge-case reviewer',
            systemPrompt: 'Focus on risks',
            accessMode: 'read-only',
            tools: { autoRag: false, graphLinks: false, activeNote: false, mcpTools: false, workflows: false },
            scopeFolders: [],
            engineOverride: 'codex',
            modelOverride: '',
            triggerAliases: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        }),
      });

      const ticketRes = await fetchJson(`${handle.url}/v1/auth/ws-ticket`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: '{}',
      });
      const ws = await openWsClient(
        `${handle.wsUrl}?ticket=${encodeURIComponent(ticketRes.json.ticket)}&workspaceId=${encodeURIComponent(wsId)}`
      );

      try {
        // 1) Multi-engine Fan-out PK
        const fanoutRun = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/chat/run`, {
          method: 'POST',
          headers: authHeaders(handle.token),
          body: JSON.stringify({
            prompt: 'Compare caching strategies',
            mode: 'swarm',
            swarmStrategy: 'fanout',
            swarmEngines: ['claude', 'codex'],
          }),
        });
        assert.equal(fanoutRun.status, 200);
        const fanoutDone = await ws.waitForEvent(
          (ev) => ev.type === 'run.completed' && ev.runId === fanoutRun.json.runId,
          8000
        );
        assert.equal(fanoutDone.message.swarmState.strategy, 'fanout');
        assert.equal(fanoutDone.message.swarmState.workers.length, 2);
        assert.ok(seenEngines.includes('claude'));
        assert.ok(seenEngines.includes('codex'));

        // 2) Multi-bot specialist collaboration
        seenEngines.length = 0;
        const botsRun = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/chat/run`, {
          method: 'POST',
          headers: authHeaders(handle.token),
          body: JSON.stringify({
            prompt: 'Audit the authentication flow',
            mode: 'swarm',
            swarmStrategy: 'bots',
            swarmBotIds: ['architect', 'reviewer'],
          }),
        });
        assert.equal(botsRun.status, 200);
        const botsDone = await ws.waitForEvent(
          (ev) => ev.type === 'run.completed' && ev.runId === botsRun.json.runId,
          8000
        );
        assert.equal(botsDone.message.swarmState.strategy, 'bots');
        const workerBotNames = botsDone.message.swarmState.workers.map((w) => w.botName).sort();
        assert.deepEqual(workerBotNames, ['Architect Bot', 'Reviewer Bot']);

        // 3) Proposal inline comment revision loop
        const runtime = handle.registry.getRuntimeOrThrow(wsId);
        const origProp = runtime.proposalStore.createProposal({
          targetPath: 'Spec.md',
          proposedContent: '# Spec\nLine 1\nLine 2 draft\n',
          reason: 'Initial draft',
          agentName: 'Architect Bot',
        });

        const reviseRes = await fetchJson(
          `${handle.url}/v1/workspaces/${wsId}/proposals/${origProp.id}/revise`,
          {
            method: 'POST',
            headers: authHeaders(handle.token),
            body: JSON.stringify({
              feedback: 'Make line 2 clearer',
              lineComments: [
                { line: 3, side: 'new', snippet: 'Line 2 draft', comment: 'Expand with clarity' },
              ],
            }),
          }
        );
        assert.equal(reviseRes.status, 200);
        assert.equal(reviseRes.json.originalProposalId, origProp.id);
        assert.ok(reviseRes.json.proposal.proposedContent.includes('Revised with clarity'));
        assert.equal(runtime.proposalStore.getProposal(origProp.id)?.status, 'dismissed');
        assert.equal(reviseRes.json.proposal.status, 'pending');
        assert.ok(
          seenPrompts.some((p) => p.includes('Expand with clarity') && p.includes('Make line 2 clearer'))
        );
      } finally {
        await ws.close();
      }
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('executes Orca-inspired Fleet Command Center E2E (fanout, Needs-You wakeup, handoff, @all broadcast, synthesize, proposal dispatch)', async () => {
    const stateDir = makeTempDir('synapse-daemon-fleet-state-');
    const wsDir = makeTempDir('synapse-daemon-fleet-ws-');
    fs.writeFileSync(path.join(wsDir, 'Auth.md'), '# Auth\nToken flow\n', 'utf8');

    let claudeTurns = 0;
    const mockEngineExecutor = (mode, req, callbacks = {}) => {
      const promise = (async () => {
        callbacks.onStatus?.(`Running ${mode} step`);
        callbacks.onTextDelta?.(`[streaming ${mode}] `);

        if (req.prompt.includes('Synthesize all worker results')) {
          return {
            reply: '# Fleet Executive Summary\nAll workers synthesized.',
            thinking: '',
            durationSec: 0.01,
            engineTag: mode,
          };
        }

        if (mode === 'claude' && claudeTurns === 0) {
          claudeTurns += 1;
          return {
            reply: '[NEEDS_YOU] Should we use JWT or opaque session tokens?\nOptions: JWT | Opaque Session',
            thinking: 'Evaluating auth trade-offs',
            durationSec: 0.01,
            engineTag: mode,
          };
        }

        return {
          reply: `${mode} completed turn for: ${req.prompt.slice(0, 80)}`,
          thinking: '',
          durationSec: 0.01,
          engineTag: mode,
        };
      })();
      return { promise, abort: () => {} };
    };

    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
      engineExecutor: mockEngineExecutor,
    });

    try {
      const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsDir, name: 'Fleet E2E', kind: 'folder' }),
      });
      const wsId = reg.json.workspace.id;

      const ticketRes = await fetchJson(`${handle.url}/v1/auth/ws-ticket`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: '{}',
      });
      const ws = await openWsClient(
        `${handle.wsUrl}?ticket=${encodeURIComponent(ticketRes.json.ticket)}&workspaceId=${encodeURIComponent(wsId)}`
      );

      try {
        // 1. Launch fanout Fleet run with claude + codex
        const createRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
          method: 'POST',
          headers: authHeaders(handle.token),
          body: JSON.stringify({
            objective: 'Design authentication layer',
            strategy: 'fanout',
            engines: ['claude', 'codex'],
          }),
        });
        assert.equal(createRes.status, 200);
        const runId = createRes.json.run.id;
        assert.equal(createRes.json.run.workers.length, 2);

        // 2. Wait for claude worker to hit Needs You
        const nyEv = await ws.waitForEvent(
          (ev) => ev.type === 'fleet.worker_updated' && ev.runId === runId && ev.worker.status === 'needs_you',
          8000
        );
        const claudeWorkerId = nyEv.worker.id;
        assert.deepEqual(nyEv.worker.askOptions, ['JWT', 'Opaque Session']);

        const listDuringNy = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
          headers: authHeaders(handle.token),
        });
        assert.equal(listDuringNy.json.attentionCount, 1);

        // 3. Reply via Needs You mailbox -> automatically wakes claude worker to completion
        const askMsgId = nyEv.worker.askMessageId;
        assert.ok(askMsgId);
        const replyRes = await fetchJson(
          `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/mailbox/${askMsgId}/reply`,
          {
            method: 'POST',
            headers: authHeaders(handle.token),
            body: JSON.stringify({ answer: 'JWT' }),
          }
        );
        assert.equal(replyRes.status, 200);

        const doneEv = await ws.waitForEvent(
          (ev) =>
            ev.type === 'fleet.worker_updated' &&
            ev.runId === runId &&
            ev.worker.id === claudeWorkerId &&
            ev.worker.status === 'done',
          8000
        );
        assert.equal(doneEv.worker.status, 'done');

        // 4. Cross-engine handoff: claude -> agy
        const handoffRes = await fetchJson(
          `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/workers/${claudeWorkerId}/handoff`,
          {
            method: 'POST',
            headers: authHeaders(handle.token),
            body: JSON.stringify({
              targetEngineMode: 'agy',
              role: 'AGY Security Auditor',
              instruction: 'Audit the JWT design',
            }),
          }
        );
        assert.equal(handoffRes.status, 200);
        assert.equal(handoffRes.json.worker.parentWorkerId, claudeWorkerId);
        assert.equal(handoffRes.json.worker.engineMode, 'agy');

        await ws.waitForEvent(
          (ev) =>
            ev.type === 'fleet.worker_updated' &&
            ev.runId === runId &&
            ev.worker.id === handoffRes.json.worker.id &&
            ev.worker.status === 'done',
          8000
        );

        // 5. Broadcast @all
        const bcRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/broadcast`, {
          method: 'POST',
          headers: authHeaders(handle.token),
          body: JSON.stringify({ target: '@all', message: 'Wrap up with final checklist' }),
        });
        assert.equal(bcRes.status, 200);
        assert.equal(bcRes.json.targetedWorkerIds.length, 3);

        // 6. Synthesize run
        const synthRes = await fetchJson(
          `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/synthesize`,
          {
            method: 'POST',
            headers: authHeaders(handle.token),
            body: '{}',
          }
        );
        assert.equal(synthRes.status, 200);
        assert.ok(synthRes.json.run.coordinatorSummary.includes('Fleet Executive Summary'));

        // 7. Dispatch Diff proposal inline comments directly to a Fleet Worker
        const runtime = handle.registry.getRuntimeOrThrow(wsId);
        const prop = runtime.proposalStore.createProposal({
          targetPath: 'Auth.md',
          proposedContent: '# Auth\nJWT token flow\n',
          reason: 'Auth update',
          agentName: 'Claude Code',
        });
        const dispatchRes = await fetchJson(
          `${handle.url}/v1/workspaces/${wsId}/proposals/${prop.id}/revise`,
          {
            method: 'POST',
            headers: authHeaders(handle.token),
            body: JSON.stringify({
              feedback: 'Add refresh token rotation',
              lineComments: [{ line: 2, side: 'new', comment: 'Specify expiry' }],
              fleetRunId: runId,
              fleetWorkerId: claudeWorkerId,
            }),
          }
        );
        assert.equal(dispatchRes.status, 200);
        assert.equal(dispatchRes.json.dispatchedWorkerId, claudeWorkerId);
      } finally {
        await ws.close();
      }
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('runs full autonomous Agent-to-Agent collaboration loop (Coordinator spawn -> Worker asks Coordinator -> auto-wakeup reply -> Peer message -> Coordinator auto-complete + MCP Fleet tools)', async () => {
    const stateDir = makeTempDir('synapse-daemon-a2a-state-');
    const wsDir = makeTempDir('synapse-daemon-a2a-ws-');
    fs.writeFileSync(path.join(wsDir, 'Arch.md'), '# Architecture\n', 'utf8');

    let implTurns = 0;
    let coordTurns = 0;
    const peerEvents = [];

    const mockEngineExecutor = (mode, req) => {
      const promise = (async () => {
        const isCoord = req.contextBlock.includes('Fleet Coordinator Agent');

        // Coordinator autonomous turns
        if (isCoord) {
          coordTurns += 1;
          if (coordTurns === 1) {
            // Turn 1: Spawn 2 heterogeneous workers (Claude Implementer + Codex Reviewer) and enter monitoring
            return {
              reply: [
                'Splitting work across Claude (Implementer) and Codex (Reviewer).',
                '```fleet-actions',
                JSON.stringify([
                  {
                    action: 'spawn',
                    role: 'Implementer',
                    title: 'Claude 实现',
                    engineMode: 'claude',
                    objective: 'Implement token rotation logic',
                  },
                  {
                    action: 'spawn',
                    role: 'Reviewer',
                    title: 'Codex 审查',
                    engineMode: 'codex',
                    dependsOn: ['Implementer'],
                    objective: 'Review the token rotation implementation',
                  },
                ]),
                '```',
              ].join('\n'),
              thinking: '',
              durationSec: 0.01,
              engineTag: mode,
            };
          }

          if (req.prompt.includes('Should refresh tokens rotate')) {
            // Turn 2: Woken up by Implementer's question -> autonomously answer via `reply` action!
            return {
              reply: [
                'Answering Implementer directly without bothering the human.',
                '```fleet-actions',
                JSON.stringify([
                  {
                    action: 'reply',
                    answer: 'Yes, always rotate refresh tokens with reuse detection.',
                  },
                ]),
                '```',
              ].join('\n'),
              thinking: '',
              durationSec: 0.01,
              engineTag: mode,
            };
          }

          // Turn 3: Woken up after all child workers finished -> autonomously complete the run!
          return {
            reply: [
              'All workers verified. Producing final report.',
              '```fleet-actions',
              JSON.stringify([
                {
                  action: 'complete',
                  summary: '# Autonomous Convergence Complete\nClaude implemented + Codex verified refresh token rotation.',
                },
              ]),
              '```',
            ].join('\n'),
            thinking: '',
            durationSec: 0.01,
            engineTag: mode,
          };
        }

        // Claude Implementer turns
        if (mode === 'claude') {
          implTurns += 1;
          if (implTurns === 1) {
            // Ask Coordinator a question and wait to be woken up
            return {
              reply: [
                'Checking policy with Coordinator before finalizing.',
                '```fleet-actions',
                JSON.stringify([
                  {
                    action: 'ask',
                    target: 'coordinator',
                    question: 'Should refresh tokens rotate on every use?',
                    options: ['Yes', 'No'],
                  },
                ]),
                '```',
              ].join('\n'),
              thinking: '',
              durationSec: 0.01,
              engineTag: mode,
            };
          }
          // Turn 2: Woken up by Coordinator's answer -> finish & send peer message to Codex Reviewer
          peerEvents.push('claude_received_coord_answer');
          return {
            reply: 'Implemented rotating refresh tokens with reuse detection per Coordinator guidance.',
            thinking: '',
            durationSec: 0.01,
            engineTag: mode,
          };
        }

        // Codex Reviewer turn (automatically unlocked by DAG after Claude finishes)
        if (mode === 'codex') {
          peerEvents.push('codex_reviewed');
          return {
            reply: 'Reviewed Claude implementation: reuse detection and expiry checks pass.',
            thinking: '',
            durationSec: 0.01,
            engineTag: mode,
          };
        }

        return { reply: 'ok', thinking: '', durationSec: 0.01, engineTag: mode };
      })();
      return { promise, abort: () => {} };
    };

    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
      engineExecutor: mockEngineExecutor,
    });

    try {
      const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsDir, name: 'A2A Autonomous', kind: 'folder' }),
      });
      const wsId = reg.json.workspace.id;

      const ticketRes = await fetchJson(`${handle.url}/v1/auth/ws-ticket`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: '{}',
      });
      const ws = await openWsClient(
        `${handle.wsUrl}?ticket=${encodeURIComponent(ticketRes.json.ticket)}&workspaceId=${encodeURIComponent(wsId)}`
      );

      try {
        // Launch autonomous Coordinator run — ZERO human clicks after this point!
        const createRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
          method: 'POST',
          headers: authHeaders(handle.token),
          body: JSON.stringify({
            objective: 'Design, implement, and security-review refresh token rotation',
            strategy: 'coordinator',
          }),
        });
        assert.equal(createRes.status, 200);
        const runId = createRes.json.run.id;
        assert.ok(createRes.json.run.coordinatorWorkerId);

        // Wait until Coordinator autonomously settles the entire run to `completed`
        const completedEv = await ws.waitForEvent(
          (ev) => ev.type === 'fleet.run_updated' && ev.run.id === runId && ev.run.status === 'completed',
          10000
        );

        assert.equal(completedEv.run.status, 'completed');
        assert.ok(
          completedEv.run.coordinatorSummary.includes('Autonomous Convergence Complete')
        );
        assert.ok(completedEv.run.coordinatorWakeCount >= 2);
        assert.equal(completedEv.run.workers.length, 3);
        assert.ok(peerEvents.includes('claude_received_coord_answer'));
        assert.ok(peerEvents.includes('codex_reviewed'));

        // Verify peer-to-peer REST message wakes target worker directly
        const implW = completedEv.run.workers.find((w) => w.engineMode === 'claude');
        const revW = completedEv.run.workers.find((w) => w.engineMode === 'codex');
        assert.ok(implW && revW);

        const peerRes = await fetchJson(
          `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/peer-message`,
          {
            method: 'POST',
            headers: authHeaders(handle.token),
            body: JSON.stringify({
              fromWorkerId: implW.id,
              toWorkerId: revW.id,
              kind: 'steer',
              subject: 'Double-check replay attack edge case',
              message: 'Please also verify clock skew tolerance.',
            }),
          }
        );
        assert.equal(peerRes.status, 200);
        assert.equal(peerRes.json.wokeTargetId, revW.id);

        // Verify Cross-Critique bidirectional peer review + Agent Hook Server ingestion
        const critiqueRes = await fetchJson(
          `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/cross-critique`,
          {
            method: 'POST',
            headers: authHeaders(handle.token),
            body: JSON.stringify({ focusPrompt: 'Focus on token replay safety' }),
          }
        );
        assert.equal(critiqueRes.status, 200);
        assert.equal(critiqueRes.json.pairedCount, 2);

        const targetW = critiqueRes.json.targetedWorkerIds[0];
        const hookToolRes = await fetchJson(`${handle.url}/v1/internal/hooks/agent-event`, {
          method: 'POST',
          headers: authHeaders(handle.token),
          body: JSON.stringify({
            workspaceId: wsId,
            runId,
            workerId: targetW,
            event: 'tool_start',
            tool: 'bash',
            summary: 'Running security unit tests',
          }),
        });
        assert.equal(hookToolRes.status, 200);
        assert.ok(hookToolRes.json.worker.toolCallCount >= 1);

        const hookPermRes = await fetchJson(`${handle.url}/v1/internal/hooks/agent-event`, {
          method: 'POST',
          headers: authHeaders(handle.token),
          body: JSON.stringify({
            workspaceId: wsId,
            runId,
            workerId: targetW,
            event: 'permission_needed',
            question: 'Allow running database migration script?',
            options: ['Allow', 'Deny'],
          }),
        });
        assert.equal(hookPermRes.status, 200);
        assert.equal(hookPermRes.json.worker.status, 'needs_you');
        assert.deepEqual(hookPermRes.json.worker.askOptions, ['Allow', 'Deny']);
      } finally {
        await ws.close();
      }

      // Verify MCP SSE exposes Fleet orchestration tools + telemetry
      const sseAbort = new AbortController();
      try {
        const sseRes = await fetch(`${handle.url}/v1/mcp/sse?workspaceId=${wsId}`, {
          headers: { Authorization: `Bearer ${handle.token}`, Connection: 'close' },
          signal: sseAbort.signal,
        });
        const reader = sseRes.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let msgEndpoint = '';
        while (!msgEndpoint) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const m = buf.match(/data:\s*(\/v1\/mcp\/messages\?[^\n]+)/);
          if (m) msgEndpoint = `${handle.url}${m[1].trim()}`;
        }
        const listTools = await fetchJson(msgEndpoint, {
          method: 'POST',
          headers: authHeaders(handle.token),
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        const toolNames = listTools.json.result.tools.map((t) => t.name);
        assert.ok(toolNames.includes('fleet_create_run'));
        assert.ok(toolNames.includes('fleet_spawn_worker'));
        assert.ok(toolNames.includes('fleet_send_message'));
        assert.ok(toolNames.includes('fleet_reply'));

        const callFleetList = await fetchJson(msgEndpoint, {
          method: 'POST',
          headers: authHeaders(handle.token),
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'fleet_list_runs', arguments: {} },
          }),
        });
        const listed = JSON.parse(callFleetList.json.result.content[0].text);
        assert.equal(listed.runs.length, 1);
        assert.ok(listed.telemetry && listed.telemetry.totalTurns >= 3);
        assert.ok(listed.telemetry.totalEstTokens > 0);
        assert.ok(listed.telemetry.byEngine.length >= 2);
        reader.cancel().catch(() => {});
      } finally {
        sseAbort.abort();
      }
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('supports Local Agent Auto-Discovery Radar, custom agent registry, and Freeform Canvas persistence', async () => {
    const stateDir = makeTempDir('synapse-daemon-discovery-state-');
    const wsDir = makeTempDir('synapse-daemon-discovery-ws-');
    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
      engineExecutor: createMockEngineExecutor(),
    });

    try {
      const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsDir, name: 'DiscoveryCanvasWS', kind: 'folder' }),
      });
      assert.equal(reg.status, 200);
      const wsId = reg.json.workspace.id;

      // 1. Auto-discovery scan endpoint
      const disc = await fetchJson(`${handle.url}/v1/agents/discovered?workspaceId=${wsId}&refresh=1`, {
        headers: authHeaders(handle.token),
      });
      assert.equal(disc.status, 200);
      assert.ok(Array.isArray(disc.json.agents));
      assert.equal(typeof disc.json.readyCount, 'number');

      // 2. Register custom CLI agent & verify it appears
      const addCustom = await fetchJson(`${handle.url}/v1/agents/custom`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          id: 'test-local-cli',
          name: 'Test Local CLI',
          driver: 'generic-cli',
          binaryPath: process.execPath,
          cliArgsTemplate: ['-e', 'console.log("{prompt}")'],
          specialtyTags: ['自动化测试'],
        }),
      });
      assert.equal(addCustom.status, 200);
      assert.equal(addCustom.json.ok, true);
      assert.ok(
        addCustom.json.discovery.agents.some((a) => a.id === 'test-local-cli' && a.runnable === true),
        'registered custom CLI should be runnable in discovery result'
      );

      // 3. Delete custom CLI agent & verify removal
      const delCustom = await fetchJson(`${handle.url}/v1/agents/custom/test-local-cli`, {
        method: 'DELETE',
        headers: authHeaders(handle.token),
      });
      assert.equal(delCustom.status, 200);
      assert.equal(
        delCustom.json.discovery.agents.some((a) => a.id === 'test-local-cli'),
        false
      );

      // 4. Create a manual Fleet run, spawn a worker, and persist Freeform Canvas layout & node positions
      const created = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          title: 'Freeform Canvas Test',
          objective: 'Test freeform canvas layout persistence',
          strategy: 'manual',
        }),
      });
      assert.equal(created.status, 200);
      const runId = created.json.run.id;

      const spawned = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/workers`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          role: 'DeepSeek Planner',
          objective: 'Design architecture',
          engineMode: 'claude',
        }),
      });
      assert.equal(spawned.status, 200);
      const workerId = spawned.json.worker.id;

      const patched = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/canvas`, {
        method: 'PATCH',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          canvasLayout: 'pipeline',
          canvasLayoutReason: '多阶段依赖任务适合流水线排布',
          nodePositions: {
            [workerId]: { x: 420, y: 185 },
          },
        }),
      });
      assert.equal(patched.status, 200);
      assert.equal(patched.json.run.canvasLayout, 'pipeline');
      assert.equal(patched.json.run.canvasLayoutReason, '多阶段依赖任务适合流水线排布');
      const updatedWorker = patched.json.run.workers.find((w) => w.id === workerId);
      assert.deepEqual(updatedWorker.canvasPos, { x: 420, y: 185 });
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('serves Privacy-filtered Spherical Knowledge Graph (/graph) and runs Multi-Agent Fleet Workflows bound to Specialist Bots', async () => {
    const stateDir = makeTempDir('synapse-daemon-galaxy-wf-state-');
    const wsDir = makeTempDir('synapse-daemon-galaxy-wf-ws-');
    fs.mkdirSync(path.join(wsDir, 'AI'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'Private'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'AI', 'Hub.md'), '# AI Hub\nLinks to [[Agents]] #ai #fleet\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'AI', 'Agents.md'), '# Agents\nBacklink [[Hub]]\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'Private', 'Secret.md'), '# Secret\nConfidential\n', 'utf8');

    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
      engineExecutor: createMockEngineExecutor(),
    });

    try {
      const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsDir, name: 'GalaxyWfWS', kind: 'folder' }),
      });
      assert.equal(reg.status, 200);
      const wsId = reg.json.workspace.id;

      // 1. Spherical Knowledge Graph endpoint respects PrivacyGuard & extracts folder hubs + wikilinks
      const graphRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/graph`, {
        headers: authHeaders(handle.token),
      });
      assert.equal(graphRes.status, 200);
      assert.ok(graphRes.json.nodes.some((n) => n.id === 'folder:AI' && n.kind === 'folder'));
      assert.ok(graphRes.json.nodes.some((n) => n.path === 'AI/Hub.md'));
      assert.ok(!graphRes.json.nodes.some((n) => (n.path || '').includes('Private/')));
      assert.ok(graphRes.json.edges.some((e) => e.kind === 'wikilink'));

      // 2. Create a Specialist Bot bound to a custom agent ID
      const botRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/bots`, {
        method: 'PUT',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          bot: {
            id: 'bot_sec_arch',
            name: '安全架构专职助手',
            icon: 'bot',
            description: '专注安全审计与架构审查',
            systemPrompt: '你是安全架构专家',
            accessMode: 'read-only',
            tools: { autoRag: true, graphLinks: true, activeNote: true, mcpTools: true, workflows: true },
            scopeFolders: ['AI'],
            engineOverride: 'claude',
            preferredAgentId: 'teleagent',
            modelOverride: '',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        }),
      });
      assert.equal(botRes.status, 200);

      // 3. Save a Multi-Agent Fleet Workflow bound to that Specialist Bot & Constellation layout
      const wfSave = await fetchJson(`${handle.url}/v1/workflows/custom`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          workspaceId: wsId,
          id: 'wf-constellation-audit',
          name: '星团自动安全巡检',
          prompt: '请专职助手联合巡检 AI 知识星团并产出结论',
          intervalMinutes: 60,
          scheduleEnabled: true,
          fleetConfig: {
            strategy: 'bots',
            botIds: ['bot_sec_arch'],
            canvasLayout: 'constellation',
          },
        }),
      });
      assert.equal(wfSave.status, 200);
      assert.equal(wfSave.json.workflow.kind, 'fleet');
      assert.equal(wfSave.json.workflow.fleetConfig.canvasLayout, 'constellation');

      // 4. Execute the Fleet Workflow and verify it launches a live FleetRun on the Freeform Canvas!
      const wfRun = await fetchJson(`${handle.url}/v1/workflows/wf-constellation-audit/run`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ workspaceId: wsId }),
      });
      assert.equal(wfRun.status, 200);
      assert.ok(wfRun.json.fleetRunId, 'Fleet workflow run should return spawned fleetRunId');

      const fleetRuns = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
        headers: authHeaders(handle.token),
      });
      const spawnedRun = fleetRuns.json.runs.find((r) => r.id === wfRun.json.fleetRunId);
      assert.ok(spawnedRun, 'Spawned FleetRun should exist in workspace fleet');
      assert.equal(spawnedRun.canvasLayout, 'constellation');
      assert.ok(spawnedRun.workers.some((w) => w.botId === 'bot_sec_arch' && w.engineMode === 'teleagent'));
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('11. enforces Privacy Vault password lock/unlock, Skills Hub role recommendations/install, and Same-Engine Role Squads', async () => {
    const stateDir = makeTempDir('synapse-daemon-v51-state-');
    const pubDir = makeTempDir('synapse-daemon-v51-pub-');
    const privDir = makeTempDir('synapse-daemon-v51-priv-');
    fs.writeFileSync(path.join(pubDir, 'ENGINEERING_LOG.md'), '# Log\nPhase M3 ready.\n', 'utf-8');

    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
      engineExecutor: createMockEngineExecutor(),
    });

    try {
      // 1. Register 1 public and 1 private workspace
      const regPub = await fetchJson(`${handle.url}/v1/workspaces`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: pubDir, name: 'PublicProject' }),
      });
      assert.equal(regPub.status, 200);
      const pubId = regPub.json.workspace.id;

      const regPriv = await fetchJson(`${handle.url}/v1/workspaces`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: privDir, name: 'SecretVault', isPrivate: true }),
      });
      assert.equal(regPriv.status, 200);
      assert.equal(regPriv.json.workspace.isPrivate, true);
      const privId = regPriv.json.workspace.id;

      // 2. Setup Privacy Vault password -> lock -> private workspace must disappear from /v1/workspaces
      const setupRes = await fetchJson(`${handle.url}/v1/privacy-vault/setup`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ password: 'test-pin-9527' }),
      });
      assert.equal(setupRes.status, 200);
      assert.equal(setupRes.json.configured, true);

      const lockRes = await fetchJson(`${handle.url}/v1/privacy-vault/lock`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: '{}',
      });
      assert.equal(lockRes.status, 200);
      assert.equal(lockRes.json.locked, true);

      const lockedList = await fetchJson(`${handle.url}/v1/workspaces`, {
        headers: authHeaders(handle.token),
      });
      assert.equal(lockedList.status, 200);
      assert.ok(lockedList.json.workspaces.some((w) => w.id === pubId));
      assert.ok(!lockedList.json.workspaces.some((w) => w.id === privId), 'Private workspace must be hidden when locked');

      // Wrong password must fail with 401
      const badUnlock = await fetchJson(`${handle.url}/v1/privacy-vault/unlock`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ password: 'wrong-password' }),
      });
      assert.equal(badUnlock.status, 401);

      // Correct password unlocks and restores private workspace
      const okUnlock = await fetchJson(`${handle.url}/v1/privacy-vault/unlock`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ password: 'test-pin-9527' }),
      });
      assert.equal(okUnlock.status, 200);
      assert.equal(okUnlock.json.privacyVault.locked, false);
      assert.ok(okUnlock.json.workspaces.some((w) => w.id === privId));

      // 3. Skills Hub role recommendation (frontend role should return high-star skills with repoUrl)
      const hubRec = await fetchJson(`${handle.url}/v1/workspaces/${pubId}/skills/hub/recommend`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          role: '前端架构师',
          rolePreset: 'frontend',
          background: 'React Next.js UI',
          limit: 5,
        }),
      });
      assert.equal(hubRec.status, 200);
      assert.ok(Array.isArray(hubRec.json.items) && hubRec.json.items.length >= 3);
      assert.ok(hubRec.json.items[0].stars > 0);
      assert.ok(String(hubRec.json.items[0].repoUrl).startsWith('https://'));

      // 4. Same-Engine Multi-Role Squad with scopeFolders + context inheritance + QA loop
      const squadRes = await fetchJson(`${handle.url}/v1/workspaces/${pubId}/fleet/runs`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          title: '同引擎 3 人战班',
          objective: '推进 M3 验收',
          strategy: 'role-squad',
          engines: ['agy'],
          qaLoopEnabled: true,
          inheritWorkspaceContext: true,
          workers: [
            { role: '总指挥', rolePreset: 'commander', objective: '统筹进度', engineMode: 'agy' },
            { role: '前端开发', rolePreset: 'frontend', scopeFolders: ['web'], objective: '优化界面', engineMode: 'agy' },
            { role: '独立 QA', rolePreset: 'qa', scopeFolders: ['tests'], objective: '执行回归', engineMode: 'agy' },
          ],
        }),
      });
      assert.equal(squadRes.status, 200);
      assert.equal(squadRes.json.run.strategy, 'role-squad');
      assert.equal(squadRes.json.run.qaLoopEnabled, true);
      assert.equal(squadRes.json.run.workers.length, 3);
      assert.ok(squadRes.json.run.workers.some((w) => w.rolePreset === 'frontend' && w.scopeFolders?.includes('web')));
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(pubDir, { recursive: true, force: true });
      fs.rmSync(privDir, { recursive: true, force: true });
    }
  });

  it('enforces Mission Charter redlines, failover chain, single command chain, decision->spawn specialist, recursive skills & hot-equip', async () => {
    const stateDir = makeTempDir('synapse-daemon-mission-state-');
    const wsDir = makeTempDir('synapse-daemon-mission-ws-');

    const nestedDir = path.join(wsDir, '.claude', 'skills', 'sec-pack', 'ad-audit');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(
      path.join(nestedDir, 'SKILL.md'),
      '---\nname: ad-audit-nested\ndescription: Nested AD security checklist for testing\n---\nAlways check ACLs first.\n',
      'utf8'
    );
    const symlinkTarget = path.join(wsDir, '_external_skill_target');
    fs.mkdirSync(symlinkTarget, { recursive: true });
    fs.writeFileSync(
      path.join(symlinkTarget, 'SKILL.md'),
      '---\nname: linked-download-guard\ndescription: Symlinked download verification skill\n---\nVerify SHA256 after download.\n',
      'utf8'
    );
    fs.mkdirSync(path.join(wsDir, '.agents', 'skills'), { recursive: true });
    fs.symlinkSync(symlinkTarget, path.join(wsDir, '.agents', 'skills', 'linked-download-guard'));

    const capturedPrompts = [];
    let agyFailOnce = true;

    const customExecutor = (engineMode, req, callbacks) => {
      capturedPrompts.push({ engineMode, contextBlock: req.contextBlock || '', prompt: req.prompt || '' });
      const promise = (async () => {
        callbacks?.onStatus?.('执行工具: web_search · 核验官方源');
        callbacks?.onThinking?.('正在比对兼容矩阵...');
        callbacks?.onTextDelta?.('### 核心结论\n正在整理结果...');

        if (engineMode === 'agy' && agyFailOnce) {
          agyFailOnce = false;
          return {
            reply: 'Verification Required',
            thinking: '',
            durationSec: 0.1,
            engineTag: 'agy · 0.1s',
          };
        }

        const isCoord = (req.contextBlock || '').includes('Autonomous Fleet Coordinator Agent');
        if (isCoord) {
          if ((req.prompt || '').includes('[HUMAN DECISION APPROVED]')) {
            return {
              reply: [
                '### 核心结论',
                '- 已收到人类拍板确认下载，保持调研员归档，现新派专职下载与监控员执行下载。',
                '```fleet-actions',
                JSON.stringify([
                  {
                    action: 'spawn',
                    role: '镜像下载与进度监控员',
                    roleKind: 'execute_ops',
                    title: '镜像下载与进度监控员',
                    engineMode: 'claude',
                    dependsOn: ['19款MacBook兼容调研员'],
                    objective: '按人类批准下载 macOS 15.x 官方镜像并校验 SHA256',
                  },
                ]),
                '```',
              ].join('\n'),
              thinking: '',
              durationSec: 0.1,
              engineTag: `${engineMode} · 0.1s`,
            };
          }
          if ((req.prompt || '').includes('19款MacBook兼容调研员') && !(req.prompt || '').includes('镜像下载与进度监控员')) {
            return {
              reply: [
                '### 核心结论',
                '- 调研员已完成兼容性核验，现请人类拍板是否开始下载镜像。',
                '```fleet-actions',
                JSON.stringify([
                  {
                    action: 'escalate_human',
                    question: '已核验 19 款 MacBook 支持 macOS Sequoia 15.x，是否派专职下载员开始下载？',
                    options: ['确认下载 macOS 15.x', '暂不下载'],
                  },
                ]),
                '```',
              ].join('\n'),
              thinking: '',
              durationSec: 0.1,
              engineTag: `${engineMode} · 0.1s`,
            };
          }
          if ((req.prompt || '').includes('镜像下载与进度监控员')) {
            return {
              reply: [
                '### 核心结论',
                '- 专职下载监控员已完成下载与校验，任务闭环。',
                '```fleet-actions',
                JSON.stringify([{ action: 'complete', summary: '调研、拍板、专职下载与校验全链路闭环完成。' }]),
                '```',
              ].join('\n'),
              thinking: '',
              durationSec: 0.1,
              engineTag: `${engineMode} · 0.1s`,
            };
          }
          return {
            reply: [
              '### 核心结论',
              '- 先派 1 名只读调研员查清兼容版本，不擅自下载。',
              '```fleet-actions',
              JSON.stringify([
                { action: 'layout', layout: 'pipeline', reason: 'Staged research -> approval -> execute' },
                {
                  action: 'spawn',
                  role: '系统兼容调研员',
                  roleKind: 'research',
                  title: '19款MacBook兼容调研员',
                  engineMode: 'claude',
                  objective: '只读核验 19 款 MacBook 支持的 macOS 版本并向总指挥汇报',
                },
              ]),
              '```',
            ].join('\n'),
            thinking: '',
            durationSec: 0.1,
            engineTag: `${engineMode} · 0.1s`,
          };
        }

        if ((req.contextBlock || '').includes('roleKind="research"')) {
          return {
            reply: '### 核心结论\n- 支持 macOS 15.x。\nNEEDS_YOU: 是否立即下载 macOS 15.x？ | 确认下载 | 取消',
            thinking: '',
            durationSec: 0.1,
            engineTag: `${engineMode} · 0.1s`,
          };
        }

        return {
          reply: '### 核心结论\n- 已完成 macOS 15.x 官方镜像下载与 SHA256 校验通过。',
          thinking: '',
          durationSec: 0.1,
          engineTag: `${engineMode} · 0.1s`,
        };
      })();
      return { promise, abort: () => {} };
    };

    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
      engineExecutor: customExecutor,
    });

    try {
      const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsDir, name: 'MissionCharterWS', kind: 'folder' }),
      });
      assert.equal(reg.status, 200);
      const wsId = reg.json.workspace.id;

      const tpls = await fetchJson(`${handle.url}/v1/fleet/templates`, {
        headers: authHeaders(handle.token),
      });
      assert.equal(tpls.status, 200);
      assert.ok(tpls.json.templates.some((t) => t.id === 'builtin:authorized-red-purple-drill'));

      const savedTpl = await fetchJson(`${handle.url}/v1/fleet/templates`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          name: '测试自定义模板',
          objective: '调研并交付验证报告',
          constraints: [{ type: 'deny', text: '禁止未经确认下载' }],
        }),
      });
      assert.equal(savedTpl.status, 200);
      assert.ok(savedTpl.json.template.id.startsWith('custom:'));

      const delTpl = await fetchJson(
        `${handle.url}/v1/fleet/templates/${encodeURIComponent(savedTpl.json.template.id)}`,
        { method: 'DELETE', headers: authHeaders(handle.token) }
      );
      assert.equal(delTpl.status, 200);
      assert.equal(delTpl.json.deleted, true);

      const skNested = await fetchJson(
        `${handle.url}/v1/workspaces/${wsId}/skills?q=ad-audit-nested&refresh=1&limit=10`,
        { headers: authHeaders(handle.token) }
      );
      assert.equal(skNested.status, 200);
      assert.ok(skNested.json.skills.some((s) => s.name === 'ad-audit-nested'));
      assert.ok(typeof skNested.json.total === 'number' && skNested.json.total >= 1);

      const skLinked = await fetchJson(
        `${handle.url}/v1/workspaces/${wsId}/skills?q=linked-download-guard&limit=10`,
        { headers: authHeaders(handle.token) }
      );
      assert.equal(skLinked.status, 200);
      assert.ok(skLinked.json.skills.some((s) => s.name === 'linked-download-guard'));

      const created = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          title: 'MacBook 系统调研与专职下载',
          objective: '调研 19 款 MacBook 支持的系统并在确认后下载',
          strategy: 'coordinator',
          engines: ['agy'],
          mission: {
            description: '仅测试本机授权工作目录',
            deliverables: ['兼容系统报告', '下载镜像并通过 SHA256 校验'],
            constraints: [
              { type: 'allow', text: '仅限当前测试工作区目录' },
              { type: 'deny', text: '调研员严禁擅自下载大文件，必须先向总指挥请示拍板' },
            ],
            fallbackEngines: ['claude'],
            timeoutMinutes: 30,
          },
        }),
      });
      assert.equal(created.status, 200);
      const runId = created.json.run.id;

      let runDetail = null;
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 80));
        const res = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}`, {
          headers: authHeaders(handle.token),
        });
        runDetail = res.json.run;
        const coordGate = runDetail.mailbox.find((m) => m.kind === 'decision_gate' && !m.resolved);
        if (coordGate) break;
      }
      assert.ok(runDetail, 'run should be loaded');
      const coord = runDetail.workers.find((w) => w.isCoordinator);
      const researcher = runDetail.workers.find((w) => !w.isCoordinator && w.roleKind === 'research');
      assert.ok(coord, 'coordinator exists');
      assert.equal(coord.engineMode, 'claude', 'coordinator should have failed over from agy to claude');
      assert.equal(coord.activeFallbackEngine, 'claude');
      assert.ok(researcher, 'stage-1 research worker spawned');
      assert.equal(researcher.status, 'done', 'researcher should be done & archived after routing question to Coordinator');
      assert.equal(
        runDetail.mailbox.some((m) => m.fromId === researcher.id && m.toId === 'user'),
        false,
        'sub-agent must NEVER bypass Coordinator directly to user'
      );

      assert.ok(
        capturedPrompts.some(
          (p) =>
            p.contextBlock.includes('最高优先级操作约束') &&
            p.contextBlock.includes('调研员严禁擅自下载大文件') &&
            p.contextBlock.includes('仅限当前测试工作区目录')
        )
      );

      const patchSkill = await fetchJson(
        `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/workers/${researcher.id}/skills`,
        {
          method: 'PATCH',
          headers: authHeaders(handle.token),
          body: JSON.stringify({ equippedSkills: ['ad-audit-nested', 'linked-download-guard'] }),
        }
      );
      assert.equal(patchSkill.status, 200);
      assert.deepEqual(patchSkill.json.worker.equippedSkills, ['ad-audit-nested', 'linked-download-guard']);

      const gateMail = runDetail.mailbox.find((m) => m.kind === 'decision_gate' && !m.resolved);
      assert.ok(gateMail, 'Coordinator decision_gate should be pending');
      const replyRes = await fetchJson(
        `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/mailbox/${gateMail.id}/reply`,
        {
          method: 'POST',
          headers: authHeaders(handle.token),
          body: JSON.stringify({ answer: '确认下载 macOS 15.x' }),
        }
      );
      assert.equal(replyRes.status, 200);

      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 80));
        const res = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}`, {
          headers: authHeaders(handle.token),
        });
        runDetail = res.json.run;
        if (runDetail.status === 'completed') break;
      }
      assert.equal(runDetail.status, 'completed');
      const executorWorker = runDetail.workers.find((w) => w.roleKind === 'execute_ops');
      assert.ok(executorWorker, 'Coordinator should spawn a NEW dedicated execute_ops worker after human approval');
      assert.equal(executorWorker.status, 'done');
      assert.ok(
        executorWorker.dependsOn?.includes(researcher.id),
        'New execute_ops worker should depend on archived researcher'
      );
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('scans cross-agent local project history with secret redaction, privacy guard, digest extraction & HTTP routes', async () => {
    const fakeHome = makeTempDir('synapse-history-home-');
    const projA = makeTempDir('synapse-history-proja-');
    const projPrivate = makeTempDir('synapse-history-private-');
    const stateDir = makeTempDir('synapse-history-state-');

    try {
      // 1. Seed synthetic Claude Code session with a synthetic token to verify redaction
      const claudeDir = path.join(fakeHome, '.claude', 'projects', 'demo-proja');
      fs.mkdirSync(claudeDir, { recursive: true });
      const fakeSecret = ['sk', 'TestSecretToken1234567890abcd'].join('-');
      fs.writeFileSync(
        path.join(claudeDir, 'sess-claude-001.jsonl'),
        [
          JSON.stringify({
            type: 'user',
            cwd: projA,
            timestamp: '2026-12-09T06:00:00.000Z',
            message: { role: 'user', content: `帮我继续完善支付对账脚本，临时测试 key=${fakeSecret}` },
          }),
          JSON.stringify({
            type: 'assistant',
            cwd: projA,
            timestamp: '2026-12-09T06:01:00.000Z',
            message: { role: 'assistant', content: '已完成对账 SQL 与异常重试队列，下一步补齐单测。' },
          }),
        ].join('\n'),
        'utf8'
      );

      // 2. Seed synthetic Codex session
      const codexDir = path.join(fakeHome, '.codex', 'sessions', '2026', '12', '09');
      fs.mkdirSync(codexDir, { recursive: true });
      fs.writeFileSync(
        path.join(fakeHome, '.codex', 'session_index.jsonl'),
        `${JSON.stringify({ id: 'codex-abc-123', thread_name: '重构队列调度器', updated_at: '2026-12-09T06:05:00.000Z' })}\n`,
        'utf8'
      );
      fs.writeFileSync(
        path.join(codexDir, 'rollout-2026-12-09T06-05-00-codex-abc-123.jsonl'),
        [
          JSON.stringify({ type: 'session_meta', payload: { id: 'codex-abc-123', cwd: projA } }),
          JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: '把任务调度改成优先队列并支持退避重试' }] } }),
          JSON.stringify({ type: 'response_item', payload: { role: 'assistant', content: [{ type: 'output_text', text: '已实现 PriorityQueue 并通过边界测试。' }] } }),
        ].join('\n'),
        'utf8'
      );

      // 3. Seed synthetic WorkBuddy session in private project to verify Privacy Vault filtering
      const wbProjDir = path.join(fakeHome, '.workbuddy', 'projects', 'private-proj');
      fs.mkdirSync(wbProjDir, { recursive: true });
      fs.writeFileSync(
        path.join(wbProjDir, 'wb-priv-001.jsonl'),
        [
          JSON.stringify({ type: 'message', cwd: projPrivate, role: 'user', content: '机密财务报表整理' }),
          JSON.stringify({ type: 'message', cwd: projPrivate, role: 'assistant', content: '已完成整理。' }),
        ].join('\n'),
        'utf8'
      );

      // 4. Scan with Privacy Vault guard hiding projPrivate
      const scanned = scanExternalAgentHistory({
        homeDir: fakeHome,
        registeredWorkspaces: [{ id: 'ws_proja', basePath: projA }],
        isPathHidden: (p) => path.resolve(p) === path.resolve(projPrivate),
      });

      assert.equal(scanned.sessions.length, 2, 'Private WorkBuddy session should be hidden');
      assert.equal(scanned.projects.length, 1);
      assert.equal(scanned.projects[0].registeredWorkspaceId, 'ws_proja');
      assert.deepEqual(scanned.projects[0].agentIds.sort(), ['claude', 'codex']);

      const claudeItem = scanned.sessions.find((s) => s.agentId === 'claude');
      assert.ok(claudeItem, 'Claude session should be discovered');
      assert.ok(!claudeItem.title.includes(fakeSecret), 'Secret must be redacted from title');
      assert.ok(!String(claudeItem.lastUserPrompt || '').includes(fakeSecret), 'Secret must be redacted from prompt');
      assert.ok(String(claudeItem.lastUserPrompt || '').includes('[REDACTED_KEY]'));

      // 5. Digest extraction
      const digest = buildExternalSessionDigest(claudeItem);
      assert.ok(digest.suggestedTitle.startsWith('续跑 · '));
      assert.ok(digest.handoffSummary.includes('Claude Code'));
      assert.ok(!digest.handoffSummary.includes(fakeSecret), 'Secret must be redacted from handoff digest');
      assert.ok(digest.recentTurns.length >= 2);

      // 6. Verify HTTP routes on live daemon
      const handle = await startAgentDaemon({ port: 0, stateDir, disableNativeNotifications: true });
      try {
        const listRes = await fetchJson(`${handle.url}/v1/agents/history?limit=10`, {
          headers: authHeaders(handle.token),
        });
        assert.equal(listRes.status, 200);
        assert.ok(Array.isArray(listRes.json.agents));
        assert.ok(Array.isArray(listRes.json.projects));
        assert.ok(Array.isArray(listRes.json.sessions));

        const badDigest = await fetchJson(`${handle.url}/v1/agents/history/digest`, {
          method: 'POST',
          headers: authHeaders(handle.token),
          body: JSON.stringify({ id: 'nonexistent-history-id' }),
        });
        assert.equal(badDigest.status, 404);
      } finally {
        await handle.close();
      }
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
      fs.rmSync(projA, { recursive: true, force: true });
      fs.rmSync(projPrivate, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('13. parses XML <tool_call> fleet-actions, self-heals unparsed protocol blocks, and enforces true final verifierRequired', async () => {
    // 13a. Direct parser assertions for XML <tool_call> variant and cleanText stripping
    const xmlSample = [
      '### 核心结论',
      '- 准备派发 Wave 2 数据收敛专员。',
      '<tool_call>fleet-actions<param_key>[{"action": "layout", "layout": "pipeline", "reason": "Wave 2"}, {"action": "spawn", "role": "数据收敛与打分工程师", "roleKind": "implement", "title": "Wave2 收敛员", "objective": "收敛 JSONL"}]</param_value></tool_call>',
    ].join('\n');
    const parsedXml = parseFleetActionsFromReply(xmlSample);
    assert.equal(parsedXml.actions.length, 2, 'Should parse both layout & spawn actions from XML <tool_call>');
    assert.equal(parsedXml.actions[1].action, 'spawn');
    assert.equal(parsedXml.actions[1].role, '数据收敛与打分工程师');
    assert.equal(parsedXml.suspectedUnparsedAction, false);
    assert.ok(!parsedXml.cleanText.includes('<tool_call>'), 'Dirty XML tag must be stripped from cleanText');

    // Malformed XML must flag suspectedUnparsedAction = true
    const brokenXml = '尝试派发下一波：<tool_call>fleet-actions<param_key>[{"action": "spawn", BROKEN</param_value></tool_call>';
    const parsedBroken = parseFleetActionsFromReply(brokenXml);
    assert.equal(parsedBroken.actions.length, 0);
    assert.equal(parsedBroken.suspectedUnparsedAction, true);

    // 13b. End-to-end daemon test:
    //  - Coordinator turn 1 outputs malformed <tool_call> -> MUST NOT mark completed, MUST re-wake!
    //  - Coordinator turn 2 spawns early verify worker + later implement worker via XML <tool_call>
    //  - After early verify finishes and implement finishes AFTER it, Coordinator tries to emit `complete` ->
    //    MUST BE BLOCKED because no final verifier finished AFTER implement!
    //  - Coordinator spawns final verify worker -> passes -> Coordinator completes cleanly!
    const stateDir = makeTempDir('synapse-fix1-state-');
    const wsDir = makeTempDir('synapse-fix1-ws-');
    let coordTurn = 0;
    const coordPrompts = [];

    const mockExecutor = (_mode, req) => {
      const role = req.extraEnv?.VELOSWARM_AGENT_ROLE || '';
      const isCoord = req.extraEnv?.VELOSWARM_IS_COORDINATOR === '1';
      return {
        abort: () => {},
        promise: (async () => {
          await new Promise((r) => setTimeout(r, 15));
          if (isCoord) {
            coordTurn += 1;
            coordPrompts.push(req.prompt);
            if (coordTurn === 1) {
              // Emit malformed XML protocol -> triggers unparsed-action self-healing!
              return {
                reply: '准备派发阶段零复验：<tool_call>fleet-actions<param_key>[{"action":"spawn", INVALID_JSON</param_value></tool_call>',
                thinking: '',
                durationSec: 0.02,
                engineTag: 'mock',
              };
            }
            if (coordTurn === 2) {
              assert.ok(req.prompt.includes('动作块格式解析失败'), 'Coordinator should receive protocol retry guard');
              // Use valid XML <tool_call> to spawn early Wave 0 verify worker
              return {
                reply:
                  '### 核心结论\n- 先派发 Wave 0 早期复验员。\n' +
                  '<tool_call>fleet-actions<param_key>[{"action":"spawn","role":"Wave0早期复验","roleKind":"verify","title":"Wave0早期复验","objective":"核验初始目录"}]</param_value></tool_call>',
                thinking: '',
                durationSec: 0.02,
                engineTag: 'mock',
              };
            }
            if (coordTurn === 3) {
              // Now spawn Wave 1 implement worker AFTER early verify already finished
              return {
                reply:
                  '### 核心结论\n- 派发 Wave 1 实现专员。\n' +
                  '```fleet-actions\n[{"action":"spawn","role":"Wave1实现员","roleKind":"implement","title":"Wave1实现员","objective":"生成真实产出文件"}]\n```',
                thinking: '',
                durationSec: 0.02,
                engineTag: 'mock',
              };
            }
            if (coordTurn === 4) {
              // Attempt premature `complete` without a post-impl final verifier!
              return {
                reply:
                  '### 核心结论\n- 试图跳过最终复核直接结项。\n' +
                  '```fleet-actions\n[{"action":"complete","summary":"premature"}]\n```',
                thinking: '',
                durationSec: 0.02,
                engineTag: 'mock',
              };
            }
            if (coordTurn === 5) {
              assert.ok(
                req.prompt.includes('拦截提前结项') || req.prompt.includes('最终复核门禁'),
                'Coordinator premature complete must be intercepted by true final verifier guard'
              );
              return {
                reply:
                  '### 核心结论\n- 派发真正的最终独立复核专员。\n' +
                  '```fleet-actions\n[{"action":"spawn","role":"最终独立复核官","roleKind":"verify","title":"最终独立复核官","objective":"在Wave1之后执行最终验收"}]\n```',
                thinking: '',
                durationSec: 0.02,
                engineTag: 'mock',
              };
            }
            return {
              reply:
                '### 核心结论\n- 最终复核已真正通过，正式结项。\n' +
                '```fleet-actions\n[{"action":"complete","summary":"全部阶段及最终独立复核已通过"}]\n```',
              thinking: '',
              durationSec: 0.02,
              engineTag: 'mock',
            };
          }
          if (role.includes('实现员')) {
            return {
              reply: '### 核心结论\n- 已产出真实文件 data/out.jsonl。',
              thinking: '',
              durationSec: 0.02,
              engineTag: 'mock',
              runtimeReceipt: {
                toolCalls: 3,
                writtenFiles: [{ path: 'data/out.jsonl', bytes: 2048, exists: true }],
                failedCmds: 0,
                timedOutCmds: 0,
                backgroundJobsStarted: 0,
              },
            };
          }
          return {
            reply: '### 核心结论\n- 验收结论: PASS',
            thinking: '',
            durationSec: 0.02,
            engineTag: 'mock',
          };
        })(),
      };
    };

    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableNativeNotifications: true,
      engineExecutor: mockExecutor,
    });
    try {
      const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsDir, name: 'Fix1Test' }),
      });
      const wsId = reg.json.workspace.id;
      const created = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          title: 'XML与最终复核测试',
          objective: '验证 XML 容错、未解析重唤与最终复核守卫',
          strategy: 'coordinator',
          engines: ['teleagent'],
          mission: { verifierRequired: true, maxCoordinatorWakes: 12 },
        }),
      });
      const runId = created.json.run.id;

      let runDetail = null;
      for (let i = 0; i < 60; i += 1) {
        await new Promise((r) => setTimeout(r, 60));
        const res = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}`, {
          headers: authHeaders(handle.token),
        });
        runDetail = res.json.run;
        if (runDetail.status === 'completed' || runDetail.status === 'failed') break;
      }
      assert.equal(runDetail.status, 'completed');
      assert.ok(coordTurn >= 6, `Coordinator should complete all 6 turns (actual=${coordTurn})`);
      const finalVerifier = runDetail.workers.find((w) => w.title === '最终独立复核官');
      const implWorker = runDetail.workers.find((w) => w.title === 'Wave1实现员');
      assert.ok(finalVerifier && finalVerifier.status === 'done');
      assert.ok(implWorker && implWorker.status === 'done');
      assert.ok(finalVerifier.completedSeq > implWorker.completedSeq, 'Final verifier must finish AFTER implement worker');
      const implDoneMail = runDetail.mailbox.find(
        (m) => m.kind === 'worker_done' && m.fromId === implWorker.id
      );
      assert.ok(
        implDoneMail && implDoneMail.body.includes('[RUNTIME RECEIPT]') && implDoneMail.body.includes('data/out.jsonl (2.0KB)'),
        'worker_done mail must include objective [RUNTIME RECEIPT]'
      );
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('14. rejects empty worker reply with failover to fallbackEngines, heals 0-working question deadlock, and blocks downstream on QA steer rejection', async () => {
    const stateDir = makeTempDir('synapse-fix345-state-');
    const wsDir = makeTempDir('synapse-fix345-ws-');
    const timeline = [];
    let wave0Turns = 0;
    let qaTurns = 0;
    let coordTurns = 0;
    let wave1PrimaryEmptyTriggered = false;

    const mockExecutor = (engineMode, req) => {
      const role = req.extraEnv?.VELOSWARM_AGENT_ROLE || '';
      const isCoord = req.extraEnv?.VELOSWARM_IS_COORDINATOR === '1';
      return {
        abort: () => {},
        promise: (async () => {
          await new Promise((r) => setTimeout(r, 20));
          if (isCoord) {
            coordTurns += 1;
            if (coordTurns === 1) {
              // Spawn Wave 0 builder + QA gatekeeper depending on Wave 0 + Wave 1 downstream depending on QA gatekeeper
              return {
                reply:
                  '### 核心结论\n- 派发 Wave0、QA门禁与 Wave1 下游。\n' +
                  '```fleet-actions\n[\n' +
                  '  {"action":"spawn","role":"Wave0构建员","roleKind":"implement","title":"Wave0构建员","objective":"生成配置"},\n' +
                  '  {"action":"spawn","role":"Wave0门禁QA","roleKind":"verify","title":"Wave0门禁QA","objective":"核验配置","dependsOn":["Wave0构建员"]},\n' +
                  '  {"action":"spawn","role":"Wave1采集员","roleKind":"execute_ops","title":"Wave1采集员","objective":"采集数据","dependsOn":["Wave0门禁QA"]}\n' +
                  ']\n```',
                thinking: '',
                durationSec: 0.02,
                engineTag: engineMode,
              };
            }
            if (coordTurns === 2) {
              // QA asked Coordinator a question! Deliberately FORGET to emit `reply` action to trigger 0-working deadlock guard!
              return {
                reply: '### 核心结论\n- 收到提问但本轮故意漏掉 reply 动作（模拟死锁场景）。',
                thinking: '',
                durationSec: 0.02,
                engineTag: engineMode,
              };
            }
            if (coordTurns === 3) {
              assert.ok(
                req.prompt.includes('SYSTEM DEADLOCK GUARD'),
                'Deadlock guard must automatically re-wake Coordinator when working===0 with unresolved question'
              );
              return {
                reply:
                  '### 核心结论\n- 立即回复 QA 提问解除死锁。\n' +
                  '```fleet-actions\n[{"action":"reply","answer":"允许继续按严格门禁复验"}]\n```',
                thinking: '',
                durationSec: 0.02,
                engineTag: engineMode,
              };
            }
            return {
              reply:
                '### 核心结论\n- 全部验收完毕。\n' +
                '```fleet-actions\n[{"action":"complete","summary":"全链路通过"}]\n```',
              thinking: '',
              durationSec: 0.02,
              engineTag: engineMode,
            };
          }

          if (role === 'Wave0构建员') {
            wave0Turns += 1;
            timeline.push(`wave0_turn_${wave0Turns}`);
            return {
              reply: wave0Turns === 1 ? '初版配置已写（含故意语法错误）' : '已根据 QA 打回意见修复配置语法错误！',
              thinking: '',
              durationSec: 0.02,
              engineTag: engineMode,
            };
          }

          if (role === 'Wave0门禁QA') {
            qaTurns += 1;
            timeline.push(`qa_turn_${qaTurns}`);
            if (qaTurns === 1) {
              // Turn 1: ask Coordinator a question (tests Fix 3 deadlock self-healing + Fix 6 replyMailbox sender attribution!)
              return {
                reply:
                  '请确认是否执行严格门禁。\n```fleet-actions\n[{"action":"ask","target":"coordinator","question":"配置存在语法错，是否打回 Wave0 修复？"}]\n```',
                thinking: '',
                durationSec: 0.02,
                engineTag: engineMode,
              };
            }
            if (qaTurns === 2) {
              // Turn 2 (after Coordinator replied): steer Wave0 to fix! Must NOT become `done`, must block Wave1!
              return {
                reply:
                  '发现配置语法错误，打回 Wave0 修复。\n```fleet-actions\n[{"action":"message","to":"Wave0构建员","subject":"打回修复","message":"请修复配置语法错误"}]\n```',
                thinking: '',
                durationSec: 0.02,
                engineTag: engineMode,
              };
            }
            // Turn 3 (after Wave0 fixed & automatically re-woke QA): PASS! Now Wave1 may start!
            return {
              reply: '### 核心结论\n- 验收结论: PASS，二次复验通过，放行下游。',
              thinking: '',
              durationSec: 0.02,
              engineTag: engineMode,
            };
          }

          if (role === 'Wave1采集员') {
            timeline.push(`wave1_run_${engineMode}`);
            // First attempt on primary engine returns '(Empty response)' -> MUST NOT be marked done, MUST failover to claude!
            if (engineMode === 'teleagent' && !wave1PrimaryEmptyTriggered) {
              wave1PrimaryEmptyTriggered = true;
              return {
                reply: '(Empty response)',
                thinking: '',
                durationSec: 0.02,
                engineTag: engineMode,
              };
            }
            return {
              reply: '### 核心结论\n- 故障转移到备用引擎后成功完成采集。',
              thinking: '',
              durationSec: 0.02,
              engineTag: engineMode,
            };
          }

          return { reply: 'ok', thinking: '', durationSec: 0.01, engineTag: engineMode };
        })(),
      };
    };

    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableNativeNotifications: true,
      engineExecutor: mockExecutor,
    });
    try {
      const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsDir, name: 'Fix345Test' }),
      });
      const wsId = reg.json.workspace.id;
      const created = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          title: '死锁自愈+QA打回+空响应转移',
          objective: '全链路验证 Fix 2/3/4/6',
          strategy: 'coordinator',
          engines: ['teleagent'],
          mission: {
            fallbackEngines: ['claude'],
            maxCoordinatorWakes: 14,
          },
        }),
      });
      const runId = created.json.run.id;

      let runDetail = null;
      for (let i = 0; i < 80; i += 1) {
        await new Promise((r) => setTimeout(r, 60));
        const res = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}`, {
          headers: authHeaders(handle.token),
        });
        runDetail = res.json.run;
        if (runDetail.status === 'completed' || runDetail.status === 'failed') break;
      }

      assert.equal(runDetail.status, 'completed', `Expected completed, got ${runDetail.status}`);

      // Verify exact strict ordering: Wave1 MUST NOT start until AFTER wave0_turn_2 AND qa_turn_3!
      const idxWave0Fix = timeline.indexOf('wave0_turn_2');
      const idxQaReverify = timeline.indexOf('qa_turn_3');
      const idxWave1First = timeline.findIndex((t) => t.startsWith('wave1_run_'));
      assert.ok(idxWave0Fix >= 0, 'Wave0 must run 2nd turn after QA steer');
      assert.ok(idxQaReverify > idxWave0Fix, 'QA must re-verify AFTER Wave0 finishes fixing');
      assert.ok(
        idxWave1First > idxQaReverify,
        `Wave1 must NOT jump the gun before QA re-verification passes! timeline=${JSON.stringify(timeline)}`
      );

      // Verify Wave1 rejected '(Empty response)' on teleagent and failed over to claude
      assert.equal(wave1PrimaryEmptyTriggered, true, 'Wave1 must have hit empty response on primary teleagent first');
      const wave1 = runDetail.workers.find((w) => w.title === 'Wave1采集员');
      assert.equal(wave1.status, 'done');
      assert.equal(wave1.engineMode, 'claude', 'Wave1 must have failed over from teleagent to claude after empty response');

      // Verify replyMailbox sender attribution is Coordinator (NOT 'user' / 'You')
      const coord = runDetail.workers.find((w) => w.isCoordinator);
      const coordReplyMail = runDetail.mailbox.find(
        (m) => m.kind === 'reply' && m.body.includes('允许继续按严格门禁复验')
      );
      assert.ok(coordReplyMail, 'Coordinator reply mail should exist');
      assert.equal(coordReplyMail.fromId, coord.id, 'replyMailbox must attribute reply to Coordinator ID, not user');
      assert.equal(coordReplyMail.fromLabel, coord.title, 'replyMailbox must attribute reply to Coordinator title, not You');
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('15. serves Bearer-protected GET /v1/runtime/capabilities with graceful degradation', async () => {
    const stateDir = makeTempDir('synapse-runtime-cap-state-');
    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
    });

    try {
      // Without Bearer token -> 401
      const unauth = await fetchJson(`${handle.url}/v1/runtime/capabilities`);
      assert.equal(unauth.status, 401);

      // With Bearer token -> 200 with capabilities
      const capRes = await fetchJson(`${handle.url}/v1/runtime/capabilities`, {
        headers: authHeaders(handle.token),
      });
      assert.equal(capRes.status, 200);
      assert.ok(capRes.json.capabilities, 'Response must contain capabilities object');
      assert.equal(typeof capRes.json.capabilities.desktopDriver, 'boolean');
      assert.equal(typeof capRes.json.capabilities.cuaCli, 'boolean');
      assert.equal(typeof capRes.json.capabilities.cuaDriver, 'boolean');
      assert.equal(typeof capRes.json.capabilities.sandbox, 'boolean');
      assert.ok(['bounded', 'unrestricted', 'none'].includes(capRes.json.capabilities.permissionMode));
      assert.ok(capRes.json.capabilities.detectedAt, 'detectedAt must be present');
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe('VeloSwarm CDP Browser Runtime (preview + WS screencast subscribe/unsubscribe)', () => {
  it('serves worker preview thumbnails/telemetry and auto-starts/stops screencast on WS subscribe', async () => {
    const stateDir = makeTempDir('synapse-daemon-browser-state-');
    const wsDir = makeTempDir('synapse-daemon-browser-ws-');

    // Deterministic mock CDP sessions shared with the injected browser manager
    const browserSession = new MockCdpSession();
    const pageSession = new MockCdpSession();
    const pageTargetId = 't_page_daemon_1';
    browserSession.setResponder((method, params) => {
      if (method === 'Target.createTarget') return { targetId: pageTargetId };
      if (method === 'Target.attachToTarget') return { sessionId: 'mock-daemon-page-session' };
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression || '');
        if (expr.includes('r.width / 2')) {
          return {
            result: {
              result: { type: 'string', value: JSON.stringify({ x: 42, y: 24, label: 'Search button' }) },
            },
          };
        }
        if (expr.includes('innerWidth')) {
          return { result: { result: { type: 'string', value: '{"w":800,"h":600}' } } };
        }
        return { result: { result: { type: 'string', value: '{"url":"https://example.com","title":"Example","elements":[]}' } } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from('daemon-thumbnail').toString('base64') };
      }
      return {};
    });

    const browserManager = new VeloBrowserManager({
      launcher: new MockBrowserLauncher(),
      sessionFactory: () => browserSession,
    });

    // Delayed mock engine so we can attach the browser session mid-flight
    const engineExecutor = (mode, req, callbacks = {}) => {
      const promise = (async () => {
        callbacks.onStatus?.(`Running ${mode} browser task`);
        await new Promise((resolve) => setTimeout(resolve, 900));
        return { reply: 'Browser task done.', thinking: '', durationSec: 0.9, engineTag: mode };
      })();
      return {
        promise,
        abort: () => promise.catch(() => undefined),
      };
    };

    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
      engineExecutor,
      browserManager,
    });

    try {
      const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsDir, name: 'Browser Preview Test', kind: 'folder' }),
      });
      assert.equal(reg.status, 200);
      const wsId = reg.json.workspace.id;

      // Create a fleet run with browser control enabled (manual strategy, one worker)
      const runRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          objective: 'Open the docs page in the lightweight browser channel',
          strategy: 'manual',
          enableBrowserControl: true,
          workers: [{ role: 'Web Task Worker', title: 'Browser Worker', objective: 'Browse docs' }],
        }),
      });
      assert.equal(runRes.status, 200);
      const run = runRes.json.run;
      assert.equal(run.enableBrowserControl, true);
      const workerId = run.workers[0].id;

      // Attach the browser session while the worker is still running
      const attached = await handle.fleetManager.browserManager.attachOrLaunchSession({
        runId: run.id,
        workerId,
        profileMode: 'isolated',
      });
      assert.equal(attached.ok, true);

      // Seed real DOM actions so telemetry shows up in preview
      await handle.fleetManager.browserManager.browserNavigate(workerId, 'https://example.com/docs');
      await handle.fleetManager.browserManager.browserClick(workerId, 'e1');

      // GET preview endpoint: Base64 JPEG thumbnail + last 5 action telemetry
      const previewRes = await fetchJson(
        `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${run.id}/workers/${workerId}/preview`,
        { headers: authHeaders(handle.token) }
      );
      assert.equal(previewRes.status, 200);
      assert.equal(previewRes.json.workerId, workerId);
      assert.ok(previewRes.json.thumbnail.dataUrl.startsWith('data:image/jpeg;base64,'));
      assert.equal(previewRes.json.telemetry.length, 2);
      assert.deepEqual(
        previewRes.json.telemetry.map((t) => t.action),
        ['navigate', 'click']
      );
      assert.equal(previewRes.json.telemetry[1].x, 42);
      assert.equal(previewRes.json.telemetry[1].y, 24);

      // WS subscribe -> screencast auto-starts; frames pushed only to subscriber
      const ticketRes = await fetchJson(`${handle.url}/v1/auth/ws-ticket`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: '{}',
      });
      const client = await openWsClient(
        `${handle.wsUrl}?ticket=${encodeURIComponent(ticketRes.json.ticket)}&workspaceId=${encodeURIComponent(wsId)}`
      );

      try {
        client.ws.send(JSON.stringify({ type: 'fleet.preview.subscribe', runId: run.id, workerId }));
        const subscribed = await client.waitForEvent(
          (ev) => ev.type === 'fleet.preview.subscribed' && ev.workerId === workerId,
          5000
        );
        assert.equal(subscribed.workerTitle, 'Browser Worker');
        assert.ok(browserSession.calls.some((c) => c.method === 'Page.startScreencast'), 'screencast must auto-start on subscribe');

        // Immediate first frame: the daemon pushes a captured thumbnail right
        // after subscribe (a static page would otherwise never repaint).
        const firstFrame = await client.waitForEvent(
          (ev) => ev.type === 'fleet.preview.frame' && ev.workerId === workerId,
          5000
        );
        assert.ok(
          firstFrame.dataUrl.startsWith('data:image/jpeg;base64,'),
          'subscribe must push an immediate first frame'
        );

        browserSession.emit('Page.screencastFrame', {
          data: Buffer.from('live-frame-1').toString('base64'),
          sessionId: 'sc-1',
        }, 'mock-daemon-page-session');
        const frameEv = await client.waitForEvent(
          (ev) => ev.type === 'fleet.preview.frame' && ev.workerId === workerId && ev.dataUrl !== firstFrame.dataUrl,
          5000
        );
        assert.equal(
          frameEv.dataUrl,
          'data:image/jpeg;base64,' + Buffer.from('live-frame-1').toString('base64')
        );

        // Unsubscribe -> screencast force-stopped (within 300ms by design)
        client.ws.send(JSON.stringify({ type: 'fleet.preview.unsubscribe', runId: run.id, workerId }));
        await sleep(200);
        assert.ok(
          browserSession.calls.some((c) => c.method === 'Page.stopScreencast'),
          'screencast must stop after unsubscribe'
        );
      } finally {
        await client.close();
      }

      // Disconnect path also force-stops (subscribe on a fresh client, then drop it)
      const ticketRes2 = await fetchJson(`${handle.url}/v1/auth/ws-ticket`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: '{}',
      });
      const client2 = await openWsClient(
        `${handle.wsUrl}?ticket=${encodeURIComponent(ticketRes2.json.ticket)}&workspaceId=${encodeURIComponent(wsId)}`
      );
      client2.ws.send(JSON.stringify({ type: 'fleet.preview.subscribe', runId: run.id, workerId }));
      await client2.waitForEvent(
        (ev) => ev.type === 'fleet.preview.subscribed' && ev.workerId === workerId,
        5000
      );
      const stopCallsBefore = browserSession.calls.filter((c) => c.method === 'Page.stopScreencast').length;
      await client2.close();
      await sleep(300);
      const stopCallsAfter = browserSession.calls.filter((c) => c.method === 'Page.stopScreencast').length;
      assert.ok(stopCallsAfter > stopCallsBefore, 'disconnect must force-stop the screencast');

      // Wait for the worker turn to finish -> fleet hook closes the browser session (zero residue)
      await sleep(2500);
      const runAfter = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${run.id}`, {
        headers: authHeaders(handle.token),
      });
      assert.equal(runAfter.json.run.workers[0].status, 'done');
      assert.equal(browserSession.isClosed, true, 'worker finish must close its browser session');
      assert.equal(browserSession.isClosed, true, 'last worker must close the run browser');
      assert.equal(handle.fleetManager.browserManager.workerCount, 0);

      // Deleting the run also guarantees zero residue for any leftover sessions
      const delRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${run.id}`, {
        method: 'DELETE',
        headers: authHeaders(handle.token),
      });
      assert.equal(delRes.status, 200);
      assert.equal(handle.fleetManager.browserManager.workerCount, 0);
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('enforces single-stream mutex, human takeover input, and takeover pause/resume', async () => {
    const stateDir = makeTempDir('synapse-daemon-takeover-state-');
    const wsDir = makeTempDir('synapse-daemon-takeover-ws-');

    const browserSession = new MockCdpSession();
    browserSession.setResponder((method, params) => {
      if (method === 'Target.createTarget') return { targetId: 't_takeover_1' };
      if (method === 'Target.attachToTarget') return { sessionId: 'mock-takeover-page-session' };
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression || '');
        if (expr.includes('innerWidth')) {
          return { result: { result: { type: 'string', value: '{"w":800,"h":600}' } } };
        }
        return { result: { result: { type: 'string', value: '{"url":"https://example.com","title":"Example","elements":[]}' } } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from('takeover-thumb').toString('base64') };
      }
      return {};
    });

    const browserManager = new VeloBrowserManager({
      launcher: new MockBrowserLauncher(),
      sessionFactory: () => browserSession,
    });

    const engineExecutor = (mode, req, callbacks = {}) => {
      const promise = (async () => {
        callbacks.onStatus?.(`Running ${mode} takeover task`);
        await new Promise((resolve) => setTimeout(resolve, 4000));
        return { reply: 'Takeover task done.', thinking: '', durationSec: 0.5, engineTag: mode };
      })();
      return { promise, abort: () => promise.catch(() => undefined) };
    };

    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
      engineExecutor,
      browserManager,
    });

    try {
      const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsDir, name: 'Takeover Test', kind: 'folder' }),
      });
      const wsId = reg.json.workspace.id;

      const runRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          objective: 'Takeover flow test',
          strategy: 'manual',
          enableBrowserControl: true,
          workers: [{ role: 'Web Worker', title: 'Takeover Worker', objective: 'Browse' }],
        }),
      });
      assert.equal(runRes.status, 200);
      const run = runRes.json.run;
      const workerId = run.workers[0].id;

      await handle.fleetManager.browserManager.attachOrLaunchSession({
        runId: run.id,
        workerId,
        profileMode: 'isolated',
      });

      const ticketRes = await fetchJson(`${handle.url}/v1/auth/ws-ticket`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: '{}',
      });
      const client = await openWsClient(
        `${handle.wsUrl}?ticket=${encodeURIComponent(ticketRes.json.ticket)}&workspaceId=${encodeURIComponent(wsId)}`
      );

      try {
        client.ws.send(JSON.stringify({ type: 'fleet.preview.subscribe', runId: run.id, workerId }));
        await client.waitForEvent(
          (ev) => ev.type === 'fleet.preview.subscribed' && ev.workerId === workerId,
          5000
        );

        // --- Single-stream mutex: subscribing the SAME client to another worker
        // must stop the previous stream (at most one active screencast app-wide).
        const run2Res = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
          method: 'POST',
          headers: authHeaders(handle.token),
          body: JSON.stringify({
            objective: 'Second worker for mutex test',
            strategy: 'manual',
            enableBrowserControl: true,
            workers: [{ role: 'Web Worker 2', title: 'Mutex Worker', objective: 'Browse' }],
          }),
        });
        const run2 = run2Res.json.run;
        const workerId2 = run2.workers[0].id;
        await handle.fleetManager.browserManager.attachOrLaunchSession({
          runId: run2.id,
          workerId: workerId2,
          profileMode: 'isolated',
        });

        client.ws.send(JSON.stringify({ type: 'fleet.preview.subscribe', runId: run2.id, workerId: workerId2 }));
        await client.waitForEvent(
          (ev) => ev.type === 'fleet.preview.subscribed' && ev.workerId === workerId2,
          5000
        );
        await sleep(150);
        const startCalls = browserSession.calls.filter((c) => c.method === 'Page.startScreencast').length;
        assert.ok(startCalls >= 2, 'both workers may start their own stream while subscribed');
        client.ws.send(JSON.stringify({ type: 'fleet.preview.unsubscribe', runId: run2.id, workerId: workerId2 }));
        await sleep(250);
        const stopAfterMutex = browserSession.calls.filter((c) => c.method === 'Page.stopScreencast').length;
        assert.ok(
          stopAfterMutex >= 1,
          're-subscribing the same client must release the previous stream (single-stream mutex)'
        );

        // --- Human takeover input: raw pointer events at exact coordinates ---
        client.ws.send(JSON.stringify({
          type: 'fleet.takeover.input',
          runId: run.id,
          workerId,
          kind: 'pointer',
          x: 100,
          y: 50,
          event: 'mousePressed',
        }));
        await sleep(200);
        const pointerCalls = browserSession.calls.filter(
          (c) => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mousePressed'
        );
        assert.ok(
          pointerCalls.some((c) => c.params?.x === 100 && c.params?.y === 50),
          'takeover pointer must dispatch at exact viewport coordinates'
        );

        const takeoverPreview = await fetchJson(
          `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${run.id}/workers/${workerId}/preview`,
          { headers: authHeaders(handle.token) }
        );
        const humanTelemetry = takeoverPreview.json.telemetry.find((t) => t.originator === 'human');
        assert.ok(humanTelemetry, 'takeover actions must record human-originated telemetry');
        assert.equal(humanTelemetry.action, 'click');

        // --- Takeover pause/resume ---
        client.ws.send(JSON.stringify({ type: 'fleet.takeover.pause', runId: run.id, workerId }));
        await sleep(150);
        assert.ok(
          handle.fleetManager.isTakeoverPaused(workerId),
          'pause must flag the worker as takeover-paused'
        );
        const pausedRun = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${run.id}`, {
          headers: authHeaders(handle.token),
        });
        assert.ok(
          pausedRun.json.run.workers[0].progress.includes('人类接管中'),
          'paused worker must show takeover banner progress'
        );

        // Simulate a needs_you gate (captcha / 2FA) and hand back -> auto-resume
        const rt = handle.registry.getRuntime(wsId);
        const liveRun = handle.fleetManager.getRun(rt, run.id);
        liveRun.workers[0].status = 'needs_you';
        liveRun.workers[0].askQuestion = '图形验证码需要人工输入';
        client.ws.send(JSON.stringify({ type: 'fleet.takeover.resume', runId: run.id, workerId }));
        await sleep(150);
        assert.equal(
          handle.fleetManager.isTakeoverPaused(workerId),
          false,
          'resume must clear the takeover pause flag'
        );
        const resumedRun = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${run.id}`, {
          headers: authHeaders(handle.token),
        });
        assert.equal(
          resumedRun.json.run.workers[0].status,
          'working',
          'resume on a needs_you worker must auto-restart execution'
        );
        assert.equal(resumedRun.json.run.workers[0].askQuestion, undefined);

        // Give the auto-resumed turn time to finish, then verify zero residue
        await sleep(4600);
      } finally {
        await client.close();
      }

      const finalRun = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${run.id}`, {
        headers: authHeaders(handle.token),
      });
      assert.ok(
        ['done', 'working', 'idle'].includes(finalRun.json.run.workers[0].status),
        'worker must settle after takeover handback'
      );
      assert.equal(handle.fleetManager.browserManager.workerCount, 0);
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('takeover pause mid-turn keeps worker alive (never aborted), browser + sandbox survive, resume re-wakes with hint', async () => {
    const stateDir = makeTempDir('synapse-daemon-takeover-alive-state-');
    const wsDir = makeTempDir('synapse-daemon-takeover-alive-ws-');

    const browserSession = new MockCdpSession();
    browserSession.setResponder((method, params) => {
      if (method === 'Target.createTarget') return { targetId: 't_takeover_alive_1' };
      if (method === 'Target.attachToTarget') return { sessionId: 'mock-takeover-alive-page' };
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression || '');
        if (expr.includes('innerWidth')) {
          return { result: { result: { type: 'string', value: '{"w":800,"h":600}' } } };
        }
        return { result: { result: { type: 'string', value: '{"url":"https://example.com","title":"Example","elements":[]}' } } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from('takeover-alive-thumb').toString('base64') };
      }
      return {};
    });

    const browserManager = new VeloBrowserManager({
      launcher: new MockBrowserLauncher(),
      sessionFactory: () => browserSession,
    });

    const enginePrompts = [];
    const engineExecutor = (mode, req) => {
      enginePrompts.push(String(req.prompt || ''));
      let rejectFn = null;
      const promise = new Promise((resolve, reject) => {
        rejectFn = reject;
        setTimeout(() => {
          resolve({ reply: 'Takeover alive task done.', thinking: '', durationSec: 0.5, engineTag: mode });
        }, 4000);
      });
      return {
        promise,
        abort: () => {
          const err = new Error('engine aborted by takeover');
          err.name = 'AbortError';
          rejectFn(err);
          promise.catch(() => undefined);
        },
      };
    };

    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
      engineExecutor,
      browserManager,
    });

    try {
      // Stub sandbox CLI exec so the test stays deterministic even when `cua` is installed locally.
      let destroyedDuringTakeover = false;
      handle.fleetManager.sandboxManager.createWorkerSandbox = async ({ runId: sbRunId, workerId: sbWorkerId }) => {
        const sandboxId = 'vs-takeover-alive-sb';
        handle.fleetManager.sandboxManager.sandboxes.set(sandboxId, {
          sandboxId,
          runId: sbRunId,
          workerId: sbWorkerId,
          createdAtMs: Date.now(),
        });
        return { ok: true, sandboxId };
      };
      handle.fleetManager.sandboxManager.destroyWorkerSandboxes = async (wid) => {
        if (handle.fleetManager.isTakeoverPaused(wid)) destroyedDuringTakeover = true;
        let destroyed = 0;
        for (const [id, rec] of Array.from(handle.fleetManager.sandboxManager.sandboxes.entries())) {
          if (rec.workerId === wid) {
            handle.fleetManager.sandboxManager.sandboxes.delete(id);
            destroyed += 1;
          }
        }
        return { destroyed };
      };

      const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsDir, name: 'Takeover Alive Test', kind: 'folder' }),
      });
      const wsId = reg.json.workspace.id;

      const runRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          objective: 'Takeover mid-turn survival test',
          strategy: 'manual',
          enableBrowserControl: true,
          isolationMode: 'sandbox',
          workers: [{ role: 'Web Worker', title: 'Alive Worker', objective: 'Browse' }],
        }),
      });
      assert.equal(runRes.status, 200);
      const run = runRes.json.run;
      const workerId = run.workers[0].id;

      // Attach the browser session for live takeover.
      await handle.fleetManager.browserManager.attachOrLaunchSession({
        runId: run.id,
        workerId,
        profileMode: 'isolated',
      });
      const rt = handle.registry.getRuntime(wsId);

      // Wait until the first turn is truly in-flight (engine executing),
      // then pause for human takeover — the abort must NOT kill the worker.
      for (let i = 0; i < 20 && enginePrompts.length < 1; i++) {
        await sleep(500);
      }
      assert.equal(enginePrompts.length, 1, 'first turn must reach the engine before pause');
      handle.fleetManager.pauseWorkerForTakeover(rt, run.id, workerId);
      await sleep(300);

      // Worker must NOT become aborted/failed — it stays working with the banner.
      const pausedRun = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${run.id}`, {
        headers: authHeaders(handle.token),
      });
      const pausedWorker = pausedRun.json.run.workers[0];
      assert.equal(
        pausedWorker.status,
        'working',
        `takeover pause must keep the worker working, got ${pausedWorker.status}`
      );
      assert.ok(
        pausedWorker.progress.includes('人类接管中'),
        'paused worker must show takeover banner progress'
      );
      assert.equal(pausedWorker.error, undefined, 'no error may be recorded during takeover');

      // Browser session + sandboxId must stay 100% alive during takeover.
      assert.equal(
        handle.fleetManager.browserManager.getPreviewState(workerId).exists,
        true,
        'browser session must survive takeover pause'
      );
      const aliveWorker = handle.fleetManager
        .getRun(rt, run.id)
        .workers.find((w) => w.id === workerId);
      assert.equal(
        aliveWorker.sandboxId,
        'vs-takeover-alive-sb',
        'sandbox must survive takeover pause'
      );
      assert.equal(destroyedDuringTakeover, false, 'sandbox must not be destroyed during takeover pause');
      assert.equal(
        handle.fleetManager.sandboxManager.sandboxes.has('vs-takeover-alive-sb'),
        true,
        'sandbox record must remain active during takeover pause'
      );

      // Hand back -> the resumed turn must be re-woken with the hint prompt.
      handle.fleetManager.resumeWorkerAfterTakeover(rt, run.id, workerId);
      assert.equal(
        handle.fleetManager.isTakeoverPaused(workerId),
        false,
        'resume must clear the takeover pause flag'
      );
      const resumedWorker = handle.fleetManager
        .getRun(rt, run.id)
        .workers.find((w) => w.id === workerId);
      assert.equal(resumedWorker.status, 'working', 'resume must re-wake the worker');
      for (let i = 0; i < 20 && enginePrompts.length < 2; i++) {
        await sleep(500);
      }
      assert.equal(enginePrompts.length, 2, 'resume must start a new engine turn');
      const resumedPrompt = enginePrompts[enginePrompts.length - 1] || '';
      assert.ok(
        resumedPrompt.includes('\u3010\u4EBA\u7C7B\u63A5\u7BA1\u5DF2\u5B8C\u6210\u3011'),
        'resume must inject the takeover-completion hint'
      );
      assert.ok(
        resumedPrompt.includes('browser_snapshot'),
        'resume hint must ask the agent to re-read the page state'
      );

      // The re-woken turn finishes; worker settles done and browser is released.
      for (let i = 0; i < 30; i++) {
        await sleep(500);
        const st = handle.fleetManager.getRun(rt, run.id).workers.find((w) => w.id === workerId);
        if (st.status === 'done' && handle.fleetManager.browserManager.workerCount === 0) break;
      }
      const finalRun = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${run.id}`, {
        headers: authHeaders(handle.token),
      });
      assert.equal(finalRun.json.run.workers[0].status, 'done');
      assert.equal(handle.fleetManager.browserManager.workerCount, 0);
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('run-level preview returns real thumbnails and WS subscribe pushes an immediate first frame', async () => {
    const stateDir = makeTempDir('synapse-daemon-run-preview-state-');
    const wsDir = makeTempDir('synapse-daemon-run-preview-ws-');

    const browserSession = new MockCdpSession();
    browserSession.setResponder((method, params) => {
      if (method === 'Target.createTarget') return { targetId: 't_run_prev_1' };
      if (method === 'Target.attachToTarget') return { sessionId: 'mock-run-prev-page' };
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression || '');
        if (expr.includes('innerWidth')) {
          return { result: { result: { type: 'string', value: '{"w":800,"h":600}' } } };
        }
        return { result: { result: { type: 'string', value: '{"url":"https://example.com","title":"Example","elements":[]}' } } };
      }
      if (method === 'Page.captureScreenshot') {
        return { data: Buffer.from('run-prev-thumb').toString('base64') };
      }
      return {};
    });

    const browserManager = new VeloBrowserManager({
      launcher: new MockBrowserLauncher(),
      sessionFactory: () => browserSession,
    });

    const engineExecutor = (mode, req, callbacks = {}) => {
      const promise = (async () => {
        callbacks.onStatus?.(`Running ${mode} preview task`);
        await new Promise((resolve) => setTimeout(resolve, 9000));
        return { reply: 'Preview task done.', thinking: '', durationSec: 0.9, engineTag: mode };
      })();
      return { promise, abort: () => promise.catch(() => undefined) };
    };

    const handle = await startAgentDaemon({
      port: 0,
      stateDir,
      disableOsNotify: true,
      disableAutoServices: true,
      engineExecutor,
      browserManager,
    });

    try {
      const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsDir, name: 'Run Preview Test', kind: 'folder' }),
      });
      const wsId = reg.json.workspace.id;

      const runRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          objective: 'Run-level preview test',
          strategy: 'manual',
          enableBrowserControl: true,
          workers: [{ role: 'Web Worker', title: 'Run Preview Worker', objective: 'Browse' }],
        }),
      });
      assert.equal(runRes.status, 200);
      const run = runRes.json.run;
      const workerId = run.workers[0].id;

      await handle.fleetManager.browserManager.attachOrLaunchSession({
        runId: run.id,
        workerId,
        profileMode: 'isolated',
      });

      // GET run-level preview: must return a REAL non-empty thumbnail.
      const runPrevRes = await fetchJson(
        `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${run.id}/preview`,
        { headers: authHeaders(handle.token) }
      );
      assert.equal(runPrevRes.status, 200);
      assert.equal(runPrevRes.json.runId, run.id);
      assert.equal(runPrevRes.json.workers.length, 1);
      assert.ok(
        runPrevRes.json.workers[0].thumbnail?.dataUrl.startsWith('data:image/jpeg;base64,'),
        'run-level preview must return a real non-empty thumbnail'
      );

      // Verify needs_you takeover pause/resume clears askQuestion/askOptions and re-wakes cleanly.
      const rt = handle.registry.getRuntime(wsId);
      const internalWorker = handle.fleetManager.getRun(rt, run.id).workers.find((w) => w.id === workerId);
      internalWorker.status = 'needs_you';
      internalWorker.askQuestion = '请完成人工验证码校验';
      internalWorker.askOptions = ['已完成'];
      handle.fleetManager.pauseWorkerForTakeover(rt, run.id, workerId);
      // Calling pause idempotently must not lose the original needs_you flag.
      handle.fleetManager.pauseWorkerForTakeover(rt, run.id, workerId);
      assert.equal(internalWorker.status, 'working');
      handle.fleetManager.resumeWorkerAfterTakeover(rt, run.id, workerId);
      assert.equal(internalWorker.status, 'working');
      assert.equal(internalWorker.askQuestion, undefined, 'resume from needs_you takeover must clear askQuestion');
      assert.equal(internalWorker.askOptions, undefined, 'resume from needs_you takeover must clear askOptions');

      // WS subscribe: the immediate first frame must arrive WITHOUT any
      // screencast repaint (this mock never emits Page.screencastFrame).
      const ticketRes = await fetchJson(`${handle.url}/v1/auth/ws-ticket`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: '{}',
      });
      const client = await openWsClient(
        `${handle.wsUrl}?ticket=${encodeURIComponent(ticketRes.json.ticket)}&workspaceId=${encodeURIComponent(wsId)}`
      );
      try {
        client.ws.send(JSON.stringify({ type: 'fleet.preview.subscribe', runId: run.id, workerId }));
        const firstFrame = await client.waitForEvent(
          (ev) => ev.type === 'fleet.preview.frame' && ev.workerId === workerId,
          5000
        );
        assert.ok(
          firstFrame.dataUrl.startsWith('data:image/jpeg;base64,'),
          'subscribe must push an immediate first frame'
        );
      } finally {
        await client.close();
      }
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });
});

/* ==========================================================================
   VeloVault: REST API + blind-fill executor security gates (stage 3)
   ========================================================================== */

function makeMockBrowserManager() {
  return new VeloBrowserManager({
    launcher: new MockBrowserLauncher(),
    sessionFactory: () => new MockCdpSession(),
  });
}

async function startVaultDaemon(stateDir, extra = {}) {
  const mockEngineExecutor = async (agentId, req) => {
    const reply = `mock turn for: ${String(req.prompt || '').slice(0, 60)}`;
    return {
      promise: Promise.resolve({ reply, thinking: '', durationSec: 0.01, engineTag: agentId }),
      abort: () => {},
    };
  };
  const handle = await startAgentDaemon({
    port: 0,
    stateDir,
    disableOsNotify: true,
    disableAutoServices: true,
    engineExecutor: mockEngineExecutor,
    ...extra,
  });
  return handle;
}

async function registerWorkspace(handle, wsDir, name) {
  const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
    method: 'POST',
    headers: authHeaders(handle.token),
    body: JSON.stringify({ basePath: wsDir, name, kind: 'folder' }),
  });
  return reg.json.workspace.id;
}

test('vault REST: init/unlock/lock lifecycle, wrong password 401, list never exposes plaintext', async () => {
  const stateDir = makeTempDir('synapse-vault-rest-');
  const handle = await startVaultDaemon(stateDir);
  try {
    // Locked by default: writes must fail
    const early = await fetchJson(`${handle.url}/v1/vault/entries`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ title: 'X' }),
    });
    assert.equal(early.status, 500);

    const initRes = await fetchJson(`${handle.url}/v1/vault/init`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ password: 'master-pass-123' }),
    });
    assert.equal(initRes.status, 200);
    assert.equal(initRes.json.vault.unlocked, true);

    const created = await fetchJson(`${handle.url}/v1/vault/entries`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        title: 'GitHub',
        category: 'web',
        domains: ['github.com'],
        username: 'octocat',
        password: 'ultra-secret-password-value',
        totpSecret: 'JBSWY3DPEHPK3PXP',
        riskLevel: 'normal',
      }),
    });
    assert.equal(created.status, 200);
    const entryId = created.json.entry.entryId;

    // List is metadata-only: no plaintext anywhere in the response
    const listRes = await fetchJson(`${handle.url}/v1/vault/entries`, {
      headers: authHeaders(handle.token),
    });
    const listBody = JSON.stringify(listRes.json);
    assert.ok(!listBody.includes('ultra-secret-password-value'), 'list must never carry the password');
    assert.ok(!listBody.includes('JBSWY3DPEHPK3PXP'), 'list must never carry the totp secret');
    assert.equal(listRes.json.entries.length, 1);
    assert.equal(listRes.json.entries[0].hasPassword, true);
    assert.equal(listRes.json.entries[0].riskLevel, 'normal');

    // Lock then wrong password
    await fetchJson(`${handle.url}/v1/vault/lock`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: '{}',
    });
    const wrong = await fetchJson(`${handle.url}/v1/vault/unlock`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.json.code, 'INVALID_VAULT_PASSWORD');

    const okUnlock = await fetchJson(`${handle.url}/v1/vault/unlock`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ password: 'master-pass-123' }),
    });
    assert.equal(okUnlock.status, 200);
    assert.equal(okUnlock.json.vault.unlocked, true);

    // Explicit reveal is the only plaintext path (human "view" action)
    const reveal = await fetchJson(`${handle.url}/v1/vault/entries/${entryId}/reveal`, {
      headers: authHeaders(handle.token),
    });
    assert.equal(reveal.status, 200);
    assert.equal(reveal.json.password, 'ultra-secret-password-value');
    assert.equal(reveal.json.totpSecret, 'JBSWY3DPEHPK3PXP');

    // TOTP endpoint returns a 6-digit code, not the secret
    const totp = await fetchJson(`${handle.url}/v1/vault/entries/${entryId}/totp`, {
      headers: authHeaders(handle.token),
    });
    assert.equal(totp.status, 200);
    assert.match(totp.json.code, /^\d{6}$/);
    assert.ok(!JSON.stringify(totp.json).includes('JBSWY3DPEHPK3PXP'));

    // Update + delete
    const updated = await fetchJson(`${handle.url}/v1/vault/entries/${entryId}`, {
      method: 'PUT',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ title: 'GitHub2', riskLevel: 'high' }),
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.entry.riskLevel, 'high');

    const deleted = await fetchJson(`${handle.url}/v1/vault/entries/${entryId}`, {
      method: 'DELETE',
      headers: authHeaders(handle.token),
    });
    assert.equal(deleted.status, 200);
    const afterDelete = await fetchJson(`${handle.url}/v1/vault/entries`, {
      headers: authHeaders(handle.token),
    });
    assert.equal(afterDelete.json.entries.length, 0);
  } finally {
    await handle.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('vault REST: Bitwarden import via HTTP dedupes and persists', async () => {
  const stateDir = makeTempDir('synapse-vault-import-');
  const handle = await startVaultDaemon(stateDir);
  try {
    await fetchJson(`${handle.url}/v1/vault/init`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ password: 'master-pass-123' }),
    });
    const exportJson = JSON.stringify({
      encrypted: false,
      items: [
        { name: 'GitHub', login: { username: 'a', password: 'b', uris: [{ uri: 'https://github.com' }] } },
        { name: 'GitHub', login: { username: 'a', password: 'b2', uris: [{ uri: 'https://github.com' }] } },
        { name: 'GitLab', login: { username: 'c', password: 'd', uris: [{ uri: 'https://gitlab.com' }] } },
        { name: 'Note', type: 2, notes: 'skipped' },
      ],
    });
    const importRes = await fetchJson(`${handle.url}/v1/vault/import/bitwarden`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: exportJson,
    });
    assert.equal(importRes.status, 200);
    assert.equal(importRes.json.imported, 2);
    assert.equal(importRes.json.skipped, 2);
    assert.equal(importRes.json.vault.entryCount, 2);
  } finally {
    await handle.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('vault autofill REST: phishing domain is hard-blocked before any injection', async () => {
  const stateDir = makeTempDir('synapse-vault-phish-');
  const browserManager = makeMockBrowserManager();
  const handle = await startVaultDaemon(stateDir, { browserManager });
  try {
    await fetchJson(`${handle.url}/v1/vault/init`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ password: 'master-pass-123' }),
    });
    const created = await fetchJson(`${handle.url}/v1/vault/entries`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        title: 'GitHub',
        category: 'web',
        domains: ['github.com'],
        username: 'octocat',
        password: 'phishing-test-password',
        riskLevel: 'normal',
      }),
    });
    const entryId = created.json.entry.entryId;

    const wsDir = makeTempDir('synapse-vault-ws-');
    const wsId = await registerWorkspace(handle, wsDir, 'Vault WS');
    const runRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        objective: 'login test',
        strategy: 'manual',
        workers: [{ role: 'Worker', title: 'Fill Tester', objective: 'fill credentials' }],
        enableBrowserControl: true,
        enableVaultAutofill: true,
      }),
    });
    const runId = runRes.json.run.id;
    const workerId = runRes.json.run.workers[0].id;

    // Point the worker browser at a phishing lookalike page
    await browserManager.attachOrLaunchSession({ runId, workerId });
    await browserManager.browserNavigate(workerId, 'https://github.com.evil-phishing.net');

    const autofill = await fetchJson(`${handle.url}/v1/vault/autofill`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ workspaceId: wsId, runId, workerId, entryId }),
    });
    assert.equal(autofill.status, 200);
    assert.equal(autofill.json.ok, false);
    assert.ok(/域名强校验失败|钓鱼/.test(autofill.json.error), 'phishing page must be rejected');
    const body = JSON.stringify(autofill.json);
    assert.ok(!body.includes('phishing-test-password'), 'no plaintext may leak on rejection');

    // The page URL is validated from the browser manager, not caller input:
    // navigating to the legit domain now must be allowed
    await browserManager.browserNavigate(workerId, 'https://github.com');
    const ok = await fetchJson(`${handle.url}/v1/vault/autofill`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ workspaceId: wsId, runId, workerId, entryId }),
    });
    assert.equal(ok.json.ok, true);
    assert.deepEqual(ok.json.injected, ['password']);
    assert.ok(!JSON.stringify(ok.json).includes('phishing-test-password'));

    await browserManager.closeRunBrowsers(runId);
    fs.rmSync(wsDir, { recursive: true, force: true });
  } finally {
    await handle.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('vault autofill REST: high-risk entry parks worker as needs_you until human approval', async () => {
  const stateDir = makeTempDir('synapse-vault-approve-');
  const browserManager = makeMockBrowserManager();
  const handle = await startVaultDaemon(stateDir, { browserManager });
  try {
    await fetchJson(`${handle.url}/v1/vault/init`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ password: 'master-pass-123' }),
    });
    const high = await fetchJson(`${handle.url}/v1/vault/entries`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        title: 'Alipay 网银',
        category: 'web',
        domains: ['alipay.com'],
        username: 'bank-user',
        password: 'bank-secret-password',
        riskLevel: 'high',
      }),
    });
    const highEntryId = high.json.entry.entryId;

    const wsDir = makeTempDir('synapse-vault-ws2-');
    const wsId = await registerWorkspace(handle, wsDir, 'Vault WS 2');
    const runRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        objective: 'bank login test',
        strategy: 'manual',
        workers: [{ role: 'Worker', title: 'Bank Tester', objective: 'fill bank credential' }],
        enableBrowserControl: true,
        enableVaultAutofill: true,
      }),
    });
    const runId = runRes.json.run.id;
    const workerId = runRes.json.run.workers[0].id;
    await browserManager.attachOrLaunchSession({ runId, workerId });
    await browserManager.browserNavigate(workerId, 'https://www.alipay.com');

    // 1. High-risk request must NOT inject — it parks the worker as needs_you
    const pending = await fetchJson(`${handle.url}/v1/vault/autofill`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ workspaceId: wsId, runId, workerId, entryId: highEntryId }),
    });
    assert.equal(pending.json.ok, false);
    assert.equal(pending.json.pendingApproval, true);
    assert.ok(pending.json.requestId, 'approval request id must be returned');
    const requestId = pending.json.requestId;
    assert.ok(!JSON.stringify(pending.json).includes('bank-secret-password'));

    const runAfter = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}`, {
      headers: authHeaders(handle.token),
    });
    const workerAfter = runAfter.json.run.workers.find((w) => w.id === workerId);
    assert.equal(workerAfter.status, 'needs_you', 'worker must be blocked on human approval');
    assert.equal(workerAfter.askVaultRequestId, requestId, 'worker must expose askVaultRequestId for direct approval');
    assert.ok(/高危凭据盲填审批/.test(workerAfter.askQuestion || ''), 'approval card must be queued');
    const pendingListRes = await fetchJson(`${handle.url}/v1/vault/autofill/pending`, {
      headers: authHeaders(handle.token),
    });
    assert.equal(pendingListRes.status, 200);
    assert.equal(pendingListRes.json.pending.length, 1, 'vault pending approval queue must list the request');
    assert.equal(pendingListRes.json.pending[0].requestId, requestId);
    assert.equal(pendingListRes.json.pending[0].workerTitle, 'Bank Tester');
    assert.equal(pendingListRes.json.pending[0].entryTitle, 'Alipay 网银');
    assert.equal(pendingListRes.json.pending[0].hostname, 'www.alipay.com');
    const approvalMail = runAfter.json.run.mailbox.find(
      (m) => m.kind === 'decision_gate' && m.toId === 'user'
    );
    assert.ok(approvalMail, 'human approval card must be in the mailbox');

    // 2. Human clicks deny -> rejected, worker released, pending queue cleared
    const deny = await fetchJson(`${handle.url}/v1/vault/autofill/approve`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ requestId, decision: 'deny' }),
    });
    assert.equal(deny.json.ok, false);
    assert.ok(/拒绝/.test(deny.json.error));
    const pendingAfterDeny = await fetchJson(`${handle.url}/v1/vault/autofill/pending`, {
      headers: authHeaders(handle.token),
    });
    assert.equal(pendingAfterDeny.json.pending.length, 0, 'pending queue must clear after deny');

    // 3. Second high-risk request + allow -> injects after human approval
    const pending2 = await fetchJson(`${handle.url}/v1/vault/autofill`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ workspaceId: wsId, runId, workerId, entryId: highEntryId }),
    });
    const requestId2 = pending2.json.requestId;
    const allow = await fetchJson(`${handle.url}/v1/vault/autofill/approve`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ requestId: requestId2, decision: 'allow' }),
    });
    assert.equal(allow.json.ok, true, 'human approval must release the blind fill');
    assert.deepEqual(allow.json.injected, ['password']);
    assert.ok(!JSON.stringify(allow.json).includes('bank-secret-password'));

    const runFinal = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}`, {
      headers: authHeaders(handle.token),
    });
    const workerFinal = runFinal.json.run.workers.find((w) => w.id === workerId);
    assert.notEqual(workerFinal.status, 'needs_you', 'worker must resume after approval');
    assert.equal(workerFinal.askVaultRequestId, undefined, 'askVaultRequestId must clear after approval');

    // 4. Explicit agentAccess: 'allow' bypasses confirmation even on riskLevel: 'high'
    await fetchJson(`${handle.url}/v1/vault/entries/${highEntryId}`, {
      method: 'PUT',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        title: 'Alipay 网银',
        category: 'web',
        domains: ['alipay.com'],
        username: 'bank-user',
        riskLevel: 'high',
        agentAccess: 'allow',
      }),
    });
    const directFill = await fetchJson(`${handle.url}/v1/vault/autofill`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ workspaceId: wsId, runId, workerId, entryId: highEntryId }),
    });
    assert.equal(directFill.json.ok, true, 'agentAccess=allow must blind-fill directly without approval');
    assert.equal(directFill.json.pendingApproval, undefined);
    assert.deepEqual(directFill.json.injected, ['password']);

    await browserManager.closeRunBrowsers(runId);
    fs.rmSync(wsDir, { recursive: true, force: true });
  } finally {
    await handle.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

/* ==========================================================================
   Stage-5: runtime capabilities egoBrowser + sandbox preview fallback
   ========================================================================== */

test('daemon: runtime capabilities endpoint includes egoBrowser field', async () => {
  const stateDir = makeTempDir('synapse-stage5-caps-');
  const handle = await startAgentDaemon({
    port: 0,
    stateDir,
    disableOsNotify: true,
    disableAutoServices: true,
  });
  try {
    const capsRes = await fetchJson(`${handle.url}/v1/runtime/capabilities`, {
      headers: authHeaders(handle.token),
    });
    assert.equal(capsRes.status, 200);
    assert.equal('egoBrowser' in capsRes.json.capabilities, true);
    assert.equal(typeof capsRes.json.capabilities.egoBrowser, 'boolean');
    assert.equal('egoBrowserVersion' in capsRes.json.capabilities, true);
  } finally {
    await handle.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('daemon: fleet capabilities endpoint includes egoBrowser readiness', async () => {
  const stateDir = makeTempDir('synapse-stage5-fleet-caps-');
  const handle = await startAgentDaemon({
    port: 0,
    stateDir,
    disableOsNotify: true,
    disableAutoServices: true,
  });
  try {
    const capsRes = await fetchJson(`${handle.url}/v1/fleet/capabilities`, {
      headers: authHeaders(handle.token),
    });
    assert.equal(capsRes.status, 200);
    assert.equal('egoBrowser' in capsRes.json.capabilities, true);
    assert.equal(typeof capsRes.json.capabilities.egoBrowser.ready, 'boolean');
    assert.equal(typeof capsRes.json.capabilities.egoBrowser.detail, 'string');
  } finally {
    await handle.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('daemon: getWorkerPreview returns sandbox state for sandbox-only worker', async () => {
  const stateDir = makeTempDir('synapse-stage5-sandbox-prev-');
  const browserSession = new MockCdpSession();
  browserSession.setResponder((method, params) => {
    if (method === 'Target.createTarget') return { targetId: 't_sb_prev' };
    if (method === 'Target.attachToTarget') return { sessionId: 'mock-page-sb' };
    if (method === 'Runtime.evaluate') {
      return { result: { result: { type: 'string', value: '{"w":800,"h":600}' } } };
    }
    if (method === 'Page.captureScreenshot') return { data: Buffer.from('sb-thumb').toString('base64') };
    return {};
  });
  const browserManager = new VeloBrowserManager({
    launcher: new MockBrowserLauncher(),
    sessionFactory: () => browserSession,
  });

  const handle = await startAgentDaemon({
    port: 0,
    stateDir,
    disableOsNotify: true,
    disableAutoServices: true,
    browserManager,
  });

  try {
    const wsDir = makeTempDir('synapse-stage5-sb-ws-');
    const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ basePath: wsDir, name: 'Sandbox Preview Test', kind: 'folder' }),
    });
    const wsId = reg.json.workspace.id;

    const runRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        objective: 'sandbox task',
        strategy: 'manual',
        isolationMode: 'sandbox',
        workers: [{ role: 'Sandbox Worker', title: 'SB Worker', objective: 'Run in sandbox' }],
      }),
    });
    assert.equal(runRes.status, 200);
    const run = runRes.json.run;
    const workerId = run.workers[0].id;

    // Simulate a sandbox being attached to the worker
    handle.fleetManager.sandboxManager.sandboxes.set('vs-test-sb', {
      sandboxId: 'vs-test-sb',
      runId: run.id,
      workerId,
      createdAtMs: Date.now(),
    });
    // Set sandboxId on the actual worker record held by the fleet manager
    const internalRun = handle.fleetManager.getRun(
      { id: wsId, record: { basePath: wsDir, bridgeDir: '.synapse' } },
      run.id
    );
    const internalWorker = internalRun.workers.find((w) => w.id === workerId);
    internalWorker.sandboxId = 'vs-test-sb';

    // getWorkerPreview should return a state (exists=true) even without browser session
    const preview = await handle.fleetManager.getWorkerPreview(
      { id: wsId, record: { basePath: wsDir, bridgeDir: '.synapse' } },
      run.id,
      workerId
    );
    assert.equal(preview.exists, true);
    assert.equal('thumbnail' in preview, true);
  } finally {
    await handle.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

/* ==========================================================================
   Wave B: Unified MCP Tool Bus + Scope Isolation + CLI Terminal Preview
           + Tombstone Integration
   ========================================================================== */

test('Wave B MCP bus: browser_*, sandbox_*, desktop_action, vault_lookup (zero plaintext), phishing block & worker scope isolation', async () => {
  const stateDir = makeTempDir('synapse-waveb-mcp-state-');
  const wsDir = makeTempDir('synapse-waveb-mcp-ws-');
  const secretPw = 'UltraSecret_WaveB_9988!';
  const secretTotp = 'JBSWY3DPEHPK3PXP';

  const browserManager = new VeloBrowserManager({
    launcher: new MockBrowserLauncher(),
    sessionFactory: () =>
      new MockCdpSession((method, params) => {
        if (method === 'Target.createTarget') return { targetId: `t_${Math.random().toString(36).slice(2, 8)}` };
        if (method === 'Target.attachToTarget') return { sessionId: 'sess_waveb' };
        if (method === 'Network.getCookies') {
          return { cookies: [{ name: 'auth', value: 'tok_wb', domain: 'github.com', path: '/' }] };
        }
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression || '');
          if (expr.includes('window.innerWidth')) return { result: { value: '{"w":960,"h":640}' } };
          if (expr.includes('window.localStorage.length')) return { result: { value: '{"k":"v"}' } };
          if (expr.includes('elements: out')) {
            return {
              result: {
                value: JSON.stringify({
                  url: 'https://github.com/login',
                  title: 'Sign in',
                  elements: [{ ref: '@e1', tag: 'button', label: 'Sign in', x: 100, y: 120, w: 80, h: 30 }],
                }),
              },
            };
          }
          if (expr.includes('r.width / 2')) {
            return { result: { value: JSON.stringify({ x: 100, y: 120, label: 'Password' }) } };
          }
          return { result: { value: 'OK' } };
        }
        if (method === 'Page.captureScreenshot') return { data: Buffer.from('waveb-frame').toString('base64') };
        return {};
      }),
  });

  const sandboxManager = new VeloSandboxManager({
    cuaBin: '/fake/cua',
    execRunner: {
      exec: async (cmd) => {
        if (cmd.includes('sb create')) return { ok: true, stdout: '', stderr: '', exitCode: 0 };
        if (cmd.includes('sb exec')) {
          return { ok: true, stdout: 'alpine-hello\nline-two\n', stderr: '', exitCode: 0 };
        }
        if (cmd.includes('sb screenshot')) {
          return { ok: false, stdout: '', stderr: 'no display in alpine container', exitCode: 1 };
        }
        return { ok: true, stdout: '', stderr: '', exitCode: 0 };
      },
    },
  });

  let capturedDriverEnv = null;
  let capturedDriverCmd = '';
  const desktopDriver = new VeloDesktopDriverClient({
    driverBin: '/fake/cua-driver',
    execRunner: {
      exec: async (cmd, opts) => {
        capturedDriverCmd = cmd;
        capturedDriverEnv = opts?.env || null;
        return {
          ok: false,
          stdout: '',
          stderr: 'foreground_required: target app does not support background delivery',
          exitCode: 1,
        };
      },
    },
  });

  const handle = await startVaultDaemon(stateDir, {
    browserManager,
    sandboxManager,
    desktopDriver,
  });

  const sseAbort = new AbortController();
  try {
    const wsId = await registerWorkspace(handle, wsDir, 'Wave B MCP Workspace');

    // Unlock VeloVault & store low-risk + high-risk credentials
    const initVault = await fetchJson(`${handle.url}/v1/vault/init`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ password: 'MasterPassword_WaveB_2026!' }),
    });
    assert.equal(initVault.status, 200);

    const lowEntryRes = await fetchJson(`${handle.url}/v1/vault/entries`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        title: 'GitHub Account',
        category: 'web',
        domains: ['github.com'],
        username: 'octocat',
        password: secretPw,
        totpSecret: secretTotp,
        riskLevel: 'low',
      }),
    });
    assert.equal(lowEntryRes.status, 200);
    const lowEntryId = lowEntryRes.json.entry.entryId;

    const highEntryRes = await fetchJson(`${handle.url}/v1/vault/entries`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        title: 'Bank Portal',
        category: 'web',
        domains: ['bank.example.com'],
        username: 'vip-user',
        password: secretPw,
        riskLevel: 'high',
      }),
    });
    assert.equal(highEntryRes.status, 200);
    const highEntryId = highEntryRes.json.entry.entryId;

    // Create a run with 2 workers (w1 and w2)
    const runRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        objective: 'Wave B MCP unified bus test',
        strategy: 'manual',
        enableBrowserControl: true,
        enableDesktopDriver: true,
        isolationMode: 'sandbox',
        sandboxImage: 'alpine:latest',
        workers: [
          { role: 'Browser Worker 1', title: 'W1', objective: 'Work 1' },
          { role: 'Browser Worker 2', title: 'W2', objective: 'Work 2' },
        ],
      }),
    });
    assert.equal(runRes.status, 200);
    const run = runRes.json.run;
    const w1 = run.workers[0];
    const w2 = run.workers[1];

    // Attach isolated sandboxes for w1 and w2
    const rt = handle.registry.getRuntime(wsId);
    const liveRun = handle.fleetManager.getRun(rt, run.id);
    const sb1 = await sandboxManager.createWorkerSandbox({ runId: run.id, workerId: w1.id, image: 'alpine:latest' });
    const sb2 = await sandboxManager.createWorkerSandbox({ runId: run.id, workerId: w2.id, image: 'alpine:latest' });
    liveRun.workers[0].sandboxId = sb1.sandboxId;
    liveRun.workers[1].sandboxId = sb2.sandboxId;

    // Open an MCP SSE session strictly scoped to w1
    const sseRes = await fetch(
      `${handle.url}/v1/mcp/sse?workspaceId=${encodeURIComponent(wsId)}&runId=${encodeURIComponent(run.id)}&workerId=${encodeURIComponent(w1.id)}`,
      { headers: { Authorization: `Bearer ${handle.token}` }, signal: sseAbort.signal }
    );
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    let endpointPath = '';
    while (!endpointPath) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
      const m = sseBuf.match(/data:\s*(\/v1\/mcp\/messages\?[^\n]+)/);
      if (m) endpointPath = m[1].trim();
    }
    assert.ok(endpointPath.includes(`workerId=${encodeURIComponent(w1.id)}`), 'SSE endpoint must propagate scoped workerId');

    const callMcp = async (id, method, params = {}) => {
      const resp = await fetchJson(`${handle.url}${endpointPath}`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      assert.equal(resp.status, 200);
      return resp.json;
    };

    // 1. tools/list includes all unified runtime tools
    const listResp = await callMcp(1, 'tools/list');
    const toolNames = new Set(listResp.result.tools.map((t) => t.name));
    for (const expected of [
      'browser_navigate',
      'browser_snapshot',
      'browser_click',
      'browser_type',
      'browser_press',
      'browser_batch_actions',
      'browser_wait_for',
      'browser_select_option',
      'browser_handle_dialog',
      'browser_screenshot',
      'sandbox_exec',
      'sandbox_screenshot',
      'sandbox_sync_out',
      'desktop_action',
      'desktop_run_steps',
      'desktop_ocr_region',
      'vault_lookup',
      'browser_autofill_credential',
    ]) {
      assert.ok(toolNames.has(expected), `MCP tools/list must register ${expected}`);
    }

    // 2. Scoped worker w1 operates its own browser cleanly
    const navOk = await callMcp(2, 'tools/call', {
      name: 'browser_navigate',
      arguments: { url: 'https://evil-phish.example/login' },
    });
    assert.equal(navOk.result.isError, false);
    assert.equal(JSON.parse(navOk.result.content[0].text).url, 'https://evil-phish.example/login');

    // 3. Cross-worker scope isolation: w1 session MUST be rejected when trying to operate w2
    const crossWorkerBrowser = await callMcp(3, 'tools/call', {
      name: 'browser_navigate',
      arguments: { workerId: w2.id, url: 'https://example.com' },
    });
    assert.equal(crossWorkerBrowser.result.isError, true);
    assert.match(crossWorkerBrowser.result.content[0].text, /Permission denied/i);

    const crossWorkerSandbox = await callMcp(4, 'tools/call', {
      name: 'sandbox_exec',
      arguments: { sandboxId: sb2.sandboxId, command: 'whoami' },
    });
    assert.equal(crossWorkerSandbox.result.isError, true);
    assert.match(crossWorkerSandbox.result.content[0].text, /Permission denied/i);

    // 4. Own sandbox_exec works and populates terminalTail -> preview returns surface: 'terminal'
    const sbExecOk = await callMcp(5, 'tools/call', {
      name: 'sandbox_exec',
      arguments: { command: 'echo hello-alpine' },
    });
    assert.equal(sbExecOk.result.isError, false);
    assert.ok(JSON.parse(sbExecOk.result.content[0].text).stdout.includes('alpine-hello'));

    // Check sandbox-only preview on w2 (no browser session, CLI-only container)
    await sandboxManager.execInSandbox({ sandboxId: sb2.sandboxId, command: 'uname -a' });
    const termPreviewRes = await fetchJson(
      `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${run.id}/preview`,
      { headers: authHeaders(handle.token) }
    );
    assert.equal(termPreviewRes.status, 200);
    const w2Prev = termPreviewRes.json.workers.find((x) => x.workerId === w2.id);
    assert.equal(w2Prev.exists, true);
    assert.equal(w2Prev.surface, 'terminal');
    assert.equal(w2Prev.thumbnail, null);
    assert.equal(w2Prev.sandboxId, sb2.sandboxId);
    assert.ok(Array.isArray(w2Prev.terminalTail) && w2Prev.terminalTail.some((l) => l.includes('uname -a')));
    assert.ok(w2Prev.terminalTail.some((l) => l.includes('alpine-hello')));

    // 5. vault_lookup returns metadata ONLY — strictly zero plaintext
    const lookupResp = await callMcp(6, 'tools/call', {
      name: 'vault_lookup',
      arguments: { query_or_domain: 'github.com' },
    });
    assert.equal(lookupResp.result.isError, undefined);
    const lookupRaw = lookupResp.result.content[0].text;
    assert.ok(!lookupRaw.includes(secretPw), 'vault_lookup must NEVER leak plaintext password');
    assert.ok(!lookupRaw.includes(secretTotp), 'vault_lookup must NEVER leak plaintext TOTP secret');
    const lookupJson = JSON.parse(lookupRaw);
    assert.equal(lookupJson.entries[0].entryId, lowEntryId);
    assert.equal(lookupJson.entries[0].hasPassword, true);

    // 6. browser_autofill_credential anti-phishing block on mismatched domain
    const phishResp = await callMcp(7, 'tools/call', {
      name: 'browser_autofill_credential',
      arguments: { entryId: lowEntryId },
    });
    assert.equal(phishResp.result.isError, true);
    const phishText = phishResp.result.content[0].text;
    assert.ok(phishText.includes('域名强校验失败') || phishText.includes('钓鱼'));
    assert.ok(!phishText.includes(secretPw), 'blocked autofill must NEVER leak plaintext');

    // 7. Navigate w1 to legit github.com -> low-risk blind-fill succeeds with zero plaintext
    await callMcp(8, 'tools/call', {
      name: 'browser_navigate',
      arguments: { url: 'https://github.com/login' },
    });
    const fillOk = await callMcp(9, 'tools/call', {
      name: 'browser_autofill_credential',
      arguments: { entryId: lowEntryId },
    });
    assert.equal(fillOk.result.isError, false);
    const fillOkText = fillOk.result.content[0].text;
    assert.ok(!fillOkText.includes(secretPw), 'autofill response must NEVER contain plaintext password');
    assert.ok(!fillOkText.includes(secretTotp), 'autofill response must NEVER contain plaintext TOTP');
    assert.equal(JSON.parse(fillOkText).ok, true);

    // 8. High-risk credential on matching domain -> blocked behind needs_you approval gate
    await callMcp(10, 'tools/call', {
      name: 'browser_navigate',
      arguments: { url: 'https://bank.example.com/signin' },
    });
    const highFill = await callMcp(11, 'tools/call', {
      name: 'browser_autofill_credential',
      arguments: { entryId: highEntryId },
    });
    assert.equal(highFill.result.isError, true);
    const highParsed = JSON.parse(highFill.result.content[0].text);
    assert.equal(highParsed.pendingApproval, true);
    assert.equal(highParsed.riskLevel, 'high');
    assert.ok(!highFill.result.content[0].text.includes(secretPw));

    // 9. desktop_action enforces bounded + background default + foreground_blocked guardrail
    const deskResp = await callMcp(12, 'tools/call', {
      name: 'desktop_action',
      arguments: { action: 'click', params: { x: 10, y: 20 } },
    });
    assert.equal(deskResp.result.isError, true);
    assert.equal(capturedDriverEnv?.CUA_DRIVER_PERMISSION_MODE, 'bounded');
    assert.ok(capturedDriverCmd.includes('"delivery_mode":"background"'));
    assert.equal(JSON.parse(deskResp.result.content[0].text).code, 'foreground_blocked');

    // 10. Tombstone w1 -> real browser closes, frozen frame stays in preview, next MCP call auto-thaws, deleteRun reaps
    await handle.fleetManager.tombstoneManager.tombstoneWorker(w1.id, { runId: run.id });
    assert.equal(browserManager.getPreviewState(w1.id).exists, false, 'tombstone must close live browser');
    const frozenPrev = await handle.fleetManager.getWorkerPreview(rt, run.id, w1.id);
    assert.equal(frozenPrev.exists, true);
    assert.equal(frozenPrev.tombstoned, true);
    assert.ok(frozenPrev.thumbnail?.dataUrl.startsWith('data:image/jpeg;base64,'));

    // Auto-thaw on MCP browser_snapshot
    const thawedSnap = await callMcp(13, 'tools/call', {
      name: 'browser_snapshot',
      arguments: {},
    });
    assert.equal(thawedSnap.result.isError, false);
    assert.equal(browserManager.getPreviewState(w1.id).exists, true, 'MCP call must auto-thaw tombstoned browser');

    // Delete run -> reaps tombstone dir cleanly
    await handle.fleetManager.tombstoneManager.tombstoneWorker(w1.id, { runId: run.id });
    const tombPath = handle.fleetManager.tombstoneManager.getSnapshotPath(run.id, w1.id);
    assert.ok(tombPath && fs.existsSync(tombPath));
    handle.fleetManager.deleteRun(rt, run.id);
    await sleep(60);
    assert.equal(fs.existsSync(tombPath), false, 'deleteRun must reap tombstone files with zero residue');
  } finally {
    sseAbort.abort();
    await handle.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Wave C: Daemon Model Gateway bidirectional JSON/SSE translation, pooled 429/503 failover, secret masking, probe, and CLI sync API', async () => {
  const stateDir = makeTempDir('synapse-gw-daemon-state-');
  const cliHome = makeTempDir('synapse-gw-cli-home-');
  const cliBackup = makeTempDir('synapse-gw-cli-bak-');

  const openaiUpstreamHits = [];
  const anthropicUpstreamHits = [];
  let failingPrimaryStatus = 429;
  let failingPrimaryHits = 0;

  const startMockServer = (handler) =>
    new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf-8');
          let json = {};
          try {
            json = raw ? JSON.parse(raw) : {};
          } catch {
            json = {};
          }
          handler(req, res, json);
        });
      });
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        resolve({ server: srv, url: `http://127.0.0.1:${addr.port}` });
      });
    });

  const closeMockServer = (srv) =>
    new Promise((resolve) => {
      srv.close(() => resolve());
    });

  // 1. Failing primary upstream (returns 429 or 503)
  const failingMock = await startMockServer((_req, res) => {
    failingPrimaryHits++;
    res.writeHead(failingPrimaryStatus, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: {
          type: failingPrimaryStatus === 429 ? 'rate_limit_error' : 'server_error',
          message: `Simulated upstream ${failingPrimaryStatus}`,
        },
      })
    );
  });

  // 2. Healthy OpenAI-compatible upstream (JSON + SSE with reasoning_content + tool_calls)
  const openaiMock = await startMockServer((req, res, body) => {
    openaiUpstreamHits.push({
      url: req.url,
      auth: req.headers.authorization,
      body,
    });
    if (body.stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      const events = [
        {
          id: 'chatcmpl-stream-oa',
          model: body.model || 'deepseek-reasoner',
          choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'Deep thought 1. ' } }],
        },
        {
          id: 'chatcmpl-stream-oa',
          model: body.model || 'deepseek-reasoner',
          choices: [{ index: 0, delta: { reasoning_content: 'Deep thought 2.' } }],
        },
        {
          id: 'chatcmpl-stream-oa',
          model: body.model || 'deepseek-reasoner',
          choices: [{ index: 0, delta: { content: 'Checking weather.' } }],
        },
        {
          id: 'chatcmpl-stream-oa',
          model: body.model || 'deepseek-reasoner',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_wx_1',
                    type: 'function',
                    function: { name: 'get_weather', arguments: '{"city":' },
                  },
                ],
              },
            },
          ],
        },
        {
          id: 'chatcmpl-stream-oa',
          model: body.model || 'deepseek-reasoner',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    function: { arguments: '"Tokyo"}' },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 15 },
        },
      ];
      for (const ev of events) {
        res.write(`data: ${JSON.stringify(ev)}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-json-oa',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: body.model || 'deepseek-reasoner',
        choices: [
          {
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              reasoning_content: 'Need weather lookup first.',
              content: 'Calling weather tool.',
              tool_calls: [
                {
                  id: 'call_wx_json',
                  type: 'function',
                  function: { name: 'get_weather', arguments: '{"city":"Osaka"}' },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 },
      })
    );
  });

  // 3. Healthy Anthropic upstream (JSON + SSE with thinking + tool_use)
  const anthropicMock = await startMockServer((req, res, body) => {
    anthropicUpstreamHits.push({
      url: req.url,
      apiKey: req.headers['x-api-key'],
      version: req.headers['anthropic-version'],
      body,
    });
    if (body.stream) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      const emit = (event, data) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      emit('message_start', {
        type: 'message_start',
        message: {
          id: 'msg_stream_anth',
          type: 'message',
          role: 'assistant',
          model: body.model || 'claude-sonnet-4-20250514',
          content: [],
          stop_reason: null,
          usage: { input_tokens: 30, output_tokens: 0 },
        },
      });
      emit('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: '' },
      });
      emit('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'Anthropic reasoning trace.' },
      });
      emit('content_block_stop', { type: 'content_block_stop', index: 0 });
      emit('content_block_start', {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'text', text: '' },
      });
      emit('content_block_delta', {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: 'Here is the tool call.' },
      });
      emit('content_block_stop', { type: 'content_block_stop', index: 1 });
      emit('content_block_start', {
        type: 'content_block_start',
        index: 2,
        content_block: { type: 'tool_use', id: 'toolu_calc_1', name: 'calc', input: {} },
      });
      emit('content_block_delta', {
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'input_json_delta', partial_json: '{"expr":"2+2"}' },
      });
      emit('content_block_stop', { type: 'content_block_stop', index: 2 });
      emit('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: 22 },
      });
      emit('message_stop', { type: 'message_stop' });
      res.end();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'msg_json_anth',
        type: 'message',
        role: 'assistant',
        model: body.model || 'claude-sonnet-4-20250514',
        content: [
          { type: 'thinking', thinking: 'Careful Claude reasoning.' },
          { type: 'text', text: 'Running calc.' },
          { type: 'tool_use', id: 'toolu_calc_json', name: 'calc', input: { expr: '6*7' } },
        ],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: { input_tokens: 15, output_tokens: 11 },
      })
    );
  });

  const handle = await startAgentDaemon({
    port: 0,
    stateDir,
    disableOsNotify: true,
    disableAutoServices: true,
    cliSyncHomeDir: cliHome,
    cliSyncBackupDir: cliBackup,
  });

  const primarySecret = 'sk-primary-top-secret-1111';
  const openaiSecret = 'sk-openai-backup-secret-2222';
  const anthropicSecret = 'sk-ant-upstream-secret-3333';

  try {
    // A. Public health endpoint (no auth required, zero secrets)
    const health0 = await fetchJson(`${handle.url}/v1/gateway/health`);
    assert.equal(health0.status, 200);
    assert.equal(health0.json.ok, true);
    assert.equal(health0.json.poolCount, 0);

    // B. Configure two pools via PUT /v1/gateway/pools
    const putPools = await fetchJson(`${handle.url}/v1/gateway/pools`, {
      method: 'PUT',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        pools: [
          {
            id: 'openai-pool',
            name: 'OpenAI Failover Pool',
            isDefault: true,
            channels: [
              {
                id: 'ch-primary-fail',
                name: 'Primary Rate-Limited',
                protocol: 'openai',
                baseUrl: `${failingMock.url}/v1`,
                apiKey: primarySecret,
                priority: 1,
                enabled: true,
              },
              {
                id: 'ch-openai-backup',
                name: 'Backup OpenAI Healthy',
                protocol: 'openai',
                baseUrl: `${openaiMock.url}/v1`,
                apiKey: openaiSecret,
                priority: 2,
                enabled: true,
                defaultModel: 'deepseek-reasoner',
              },
            ],
          },
          {
            id: 'anth-pool',
            name: 'Anthropic Pool',
            isDefault: false,
            channels: [
              {
                id: 'ch-anth-main',
                name: 'Anthropic Direct',
                protocol: 'anthropic',
                baseUrl: anthropicMock.url,
                apiKey: anthropicSecret,
                priority: 1,
                enabled: true,
                defaultModel: 'claude-sonnet-4-20250514',
              },
            ],
          },
        ],
      }),
    });
    assert.equal(putPools.status, 200);
    assert.equal(putPools.json.ok, true);

    // Verify GET /v1/gateway/pools NEVER leaks any plaintext apiKey
    const getPools = await fetchJson(`${handle.url}/v1/gateway/pools`, {
      headers: authHeaders(handle.token),
    });
    assert.equal(getPools.status, 200);
    assert.ok(!getPools.text.includes(primarySecret), 'GET pools must NEVER leak primarySecret');
    assert.ok(!getPools.text.includes(openaiSecret), 'GET pools must NEVER leak openaiSecret');
    assert.ok(!getPools.text.includes(anthropicSecret), 'GET pools must NEVER leak anthropicSecret');
    assert.equal(getPools.json.pools[0].channels[1].hasApiKey, true);
    assert.equal(getPools.json.pools[0].channels[1].apiKeyPreview, 'sk-o••••2222');

    // Re-PUT with blank apiKey -> must preserve stored secrets
    const rePut = await fetchJson(`${handle.url}/v1/gateway/pools`, {
      method: 'PUT',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        pools: getPools.json.pools.map((p) => ({
          ...p,
          channels: p.channels.map((c) => ({ ...c, apiKey: '' })),
        })),
      }),
    });
    assert.equal(rePut.status, 200);
    assert.equal(rePut.json.pools[0].channels[1].hasApiKey, true);

    // C. Anthropic Messages -> Gateway -> OpenAI upstream (JSON) + 429 Failover inside single request!
    const anthToOaJson = await fetchJson(`${handle.url}/v1/gateway/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': handle.token,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 256,
        system: 'Be concise.',
        tools: [
          {
            name: 'get_weather',
            description: 'Get weather',
            input_schema: { type: 'object', properties: { city: { type: 'string' } } },
          },
        ],
        messages: [{ role: 'user', content: 'Weather in Osaka?' }],
        stream: false,
      }),
    });
    assert.equal(anthToOaJson.status, 200);
    assert.equal(anthToOaJson.headers.get('x-veloswarm-channel'), 'ch-openai-backup');
    assert.equal(anthToOaJson.headers.get('x-veloswarm-failovers'), '1');
    assert.equal(failingPrimaryHits, 1, 'primary channel should have been attempted first');
    assert.equal(openaiUpstreamHits[0].auth, `Bearer ${openaiSecret}`, 'preserved secret key must reach upstream');
    assert.equal(anthToOaJson.json.type, 'message');
    assert.equal(anthToOaJson.json.stop_reason, 'tool_use');
    assert.deepEqual(anthToOaJson.json.content[0], {
      type: 'thinking',
      thinking: 'Need weather lookup first.',
    });
    assert.deepEqual(anthToOaJson.json.content[2], {
      type: 'tool_use',
      id: 'call_wx_json',
      name: 'get_weather',
      input: { city: 'Osaka' },
    });

    // Verify stats recorded cooldown + failover on primary channel
    const statsAfter429 = await fetchJson(`${handle.url}/v1/gateway/stats`, {
      headers: authHeaders(handle.token),
    });
    assert.equal(statsAfter429.status, 200);
    const primaryStat = statsAfter429.json.channels.find((c) => c.channelId === 'ch-primary-fail');
    assert.equal(primaryStat.failovers, 1);
    assert.equal(primaryStat.inCooldown, true);
    assert.ok(primaryStat.cooldownUntil > Date.now());

    // D. Anthropic Messages -> Gateway -> OpenAI upstream (SSE Streaming with thinking + tool_use)
    // Primary is in cooldown so it must be skipped automatically!
    const anthStreamRes = await fetch(`${handle.url}/v1/gateway/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': handle.token,
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 256,
        messages: [{ role: 'user', content: 'Weather in Tokyo?' }],
        stream: true,
      }),
    });
    assert.equal(anthStreamRes.status, 200);
    assert.equal(failingPrimaryHits, 1, 'cooling primary must be skipped');
    const anthStreamText = await anthStreamRes.text();
    assert.ok(anthStreamText.includes('event: message_start'));
    assert.ok(anthStreamText.includes('"type":"thinking_delta","thinking":"Deep thought 1. "'));
    assert.ok(anthStreamText.includes('"type":"thinking_delta","thinking":"Deep thought 2."'));
    assert.ok(anthStreamText.includes('"type":"text_delta","text":"Checking weather."'));
    assert.ok(anthStreamText.includes('"type":"tool_use","id":"call_wx_1","name":"get_weather"'));
    assert.ok(anthStreamText.includes('"type":"input_json_delta"'));
    assert.ok(anthStreamText.includes('event: message_stop'));

    // E. OpenAI Chat -> Gateway -> Anthropic upstream via <pool>/<model> prefix (JSON)
    const oaToAnthJson = await fetchJson(`${handle.url}/v1/gateway/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        model: 'anth-pool/claude-sonnet-4-20250514',
        messages: [
          { role: 'system', content: 'Math assistant' },
          { role: 'user', content: 'What is 6*7?' },
        ],
        tools: [
          {
            type: 'function',
            function: {
              name: 'calc',
              parameters: { type: 'object', properties: { expr: { type: 'string' } } },
            },
          },
        ],
        stream: false,
      }),
    });
    assert.equal(oaToAnthJson.status, 200);
    assert.equal(oaToAnthJson.headers.get('x-veloswarm-pool'), 'anth-pool');
    assert.equal(anthropicUpstreamHits[0].apiKey, anthropicSecret);
    assert.equal(anthropicUpstreamHits[0].body.model, 'claude-sonnet-4-20250514');
    assert.equal(oaToAnthJson.json.choices[0].message.reasoning_content, 'Careful Claude reasoning.');
    assert.equal(oaToAnthJson.json.choices[0].message.content, 'Running calc.');
    assert.equal(oaToAnthJson.json.choices[0].message.tool_calls[0].function.name, 'calc');
    assert.equal(oaToAnthJson.json.choices[0].finish_reason, 'tool_calls');

    // F. OpenAI Chat -> Gateway -> Anthropic upstream via header x-veloswarm-pool (SSE Streaming)
    const oaStreamRes = await fetch(`${handle.url}/v1/gateway/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(handle.token, { 'x-veloswarm-pool': 'anth-pool' }),
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        messages: [{ role: 'user', content: 'Compute 2+2' }],
        stream: true,
      }),
    });
    assert.equal(oaStreamRes.status, 200);
    const oaStreamText = await oaStreamRes.text();
    assert.ok(oaStreamText.includes('"reasoning_content":"Anthropic reasoning trace."'));
    assert.ok(oaStreamText.includes('"content":"Here is the tool call."'));
    assert.ok(oaStreamText.includes('"name":"calc"'));
    assert.ok(oaStreamText.includes('\\"expr\\":\\"2+2\\"'));
    assert.ok(oaStreamText.includes('"finish_reason":"tool_calls"'));
    assert.ok(oaStreamText.includes('data: [DONE]'));

    // G. Probe endpoint (POST /v1/gateway/probe)
    const probeOk = await fetchJson(`${handle.url}/v1/gateway/probe`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ poolId: 'openai-pool', channelId: 'ch-openai-backup' }),
    });
    assert.equal(probeOk.status, 200);
    assert.equal(probeOk.json.ok, true);
    assert.equal(probeOk.json.status, 200);
    assert.ok(probeOk.json.ttftMs >= 1);

    // H. Streaming 503 failover on fresh pool (verify headers not prematurely committed on 503)
    failingPrimaryStatus = 503;
    const putFail503Pool = await fetchJson(`${handle.url}/v1/gateway/pools`, {
      method: 'PUT',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        pools: [
          {
            id: 'stream-503-pool',
            name: 'Stream 503 Pool',
            isDefault: true,
            channels: [
              {
                id: 'ch-503-primary',
                name: 'Primary 503',
                protocol: 'openai',
                baseUrl: `${failingMock.url}/v1`,
                apiKey: primarySecret,
                priority: 1,
                enabled: true,
              },
              {
                id: 'ch-503-backup',
                name: 'Backup Healthy',
                protocol: 'openai',
                baseUrl: `${openaiMock.url}/v1`,
                apiKey: openaiSecret,
                priority: 2,
                enabled: true,
              },
            ],
          },
        ],
      }),
    });
    assert.equal(putFail503Pool.status, 200);
    const streamFailoverRes = await fetch(`${handle.url}/v1/gateway/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        model: 'deepseek-reasoner',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      }),
    });
    assert.equal(streamFailoverRes.status, 200);
    assert.equal(streamFailoverRes.headers.get('x-veloswarm-channel'), 'ch-503-backup');
    assert.equal(streamFailoverRes.headers.get('x-veloswarm-failovers'), '1');
    const streamFailoverBody = await streamFailoverRes.text();
    assert.ok(streamFailoverBody.includes('Deep thought 1. '));

    // I. CLI Config Sync HTTP endpoints (isolated cliHome)
    const codexDir = path.join(cliHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexFile = path.join(codexDir, 'config.toml');
    const originalToml = '# Preserve this comment\nmodel = "o3"\n\n[profiles.custom]\n# Nested comment\nmodel = "gpt-4.1"\n';
    fs.writeFileSync(codexFile, originalToml, 'utf-8');

    const cliList = await fetchJson(`${handle.url}/v1/gateway/cli-sync`, {
      headers: authHeaders(handle.token),
    });
    assert.equal(cliList.status, 200);
    assert.equal(cliList.json.targets.length, 5);

    const cliPrev = await fetchJson(`${handle.url}/v1/gateway/cli-sync/preview`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ target: 'codex' }),
    });
    assert.equal(cliPrev.status, 200);
    assert.equal(cliPrev.json.changed, true);
    assert.equal(fs.readFileSync(codexFile, 'utf-8'), originalToml, 'preview must not touch file');

    const cliApply = await fetchJson(`${handle.url}/v1/gateway/cli-sync/apply`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ target: 'codex' }),
    });
    assert.equal(cliApply.status, 200);
    assert.equal(cliApply.json.ok, true);
    const editedToml = fs.readFileSync(codexFile, 'utf-8');
    assert.ok(editedToml.includes('# Preserve this comment'));
    assert.ok(editedToml.includes('# Nested comment'));
    assert.ok(editedToml.includes('[model_providers.veloswarm]'));

    const cliRestore = await fetchJson(`${handle.url}/v1/gateway/cli-sync/restore`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ target: 'codex' }),
    });
    assert.equal(cliRestore.status, 200);
    assert.equal(cliRestore.json.ok, true);
    assert.equal(fs.readFileSync(codexFile, 'utf-8'), originalToml, 'restore must be byte-for-byte identical');
  } finally {
    await handle.close();
    await Promise.all([
      closeMockServer(failingMock.server),
      closeMockServer(openaiMock.server),
      closeMockServer(anthropicMock.server),
    ]);
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(cliHome, { recursive: true, force: true });
    fs.rmSync(cliBackup, { recursive: true, force: true });
  }
});

test('Wave D.1: Orca Arena creates isolated candidate worktrees, computes real diffs, handles inline review wakeup, merges winner with TimeMachine snapshot, and cleans all worktrees', async () => {
  const stateDir = makeTempDir('synapse-arena-state-');
  const repoDir = makeTempDir('synapse-arena-repo-');

  const runGitSync = (args) =>
    execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  // Set up a real temporary git repo with HEAD commit
  runGitSync(['init']);
  runGitSync(['config', 'user.email', 'arena-test@example.com']);
  runGitSync(['config', 'user.name', 'Arena Tester']);
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  const initialCalc = 'export function add(a: number, b: number): number {\n  return a + b;\n}\n';
  fs.writeFileSync(path.join(repoDir, 'src', 'calc.ts'), initialCalc, 'utf8');
  runGitSync(['add', '.']);
  runGitSync(['commit', '-m', 'initial commit']);

  const candidateCalls = [];
  const arenaEngineExecutor = (mode, req, callbacks) => {
    candidateCalls.push({ mode, cwd: req.cwd, prompt: req.prompt });
    const promise = (async () => {
      await sleep(15);
      const calcPath = path.join(req.cwd, 'src', 'calc.ts');
      if (req.prompt.includes('Arena Diff 行内审阅意见')) {
        fs.writeFileSync(
          calcPath,
          'export function add(a: number, b: number): number {\n  // validated by arena review\n  return Number(a) + Number(b);\n}\n',
          'utf8'
        );
        return {
          reply: `Revised calc.ts in worktree for ${mode}.`,
          thinking: '',
          durationSec: 0.05,
          engineTag: `${mode} · 0.05s`,
        };
      }
      if (mode === 'claude') {
        fs.writeFileSync(
          calcPath,
          'export function add(a: number, b: number): number {\n  return a + b;\n}\nexport function mul(a: number, b: number): number {\n  return a * b;\n}\n',
          'utf8'
        );
        fs.writeFileSync(
          path.join(req.cwd, 'src', 'claude-helper.ts'),
          'export const ARENA_TAG = "claude";\n',
          'utf8'
        );
      } else {
        fs.writeFileSync(
          calcPath,
          'export function add(a: number, b: number): number {\n  const sum = a + b;\n  return sum;\n}\n',
          'utf8'
        );
      }
      callbacks?.onStatus?.(`Applied candidate edits for ${mode}`);
      return {
        reply: `Candidate ${mode} completed edits in ${req.cwd}`,
        thinking: '',
        durationSec: 0.06,
        engineTag: `${mode} · 0.06s`,
      };
    })();
    return { promise, abort: () => {} };
  };

  const handle = await startAgentDaemon({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    engineExecutor: arenaEngineExecutor,
  });

  try {
    const regRes = await fetchJson(`${handle.url}/v1/workspaces/register`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ basePath: repoDir, name: 'ArenaRepo' }),
    });
    assert.equal(regRes.status, 200);
    const wsId = regRes.json.workspace.id;

    // 1. Launch Arena run with 2 candidates
    const createRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        title: 'Calc Arena Duel',
        objective: 'Enhance src/calc.ts safely',
        strategy: 'arena',
        engines: ['claude', 'codex'],
      }),
    });
    assert.equal(createRes.status, 200);
    const runId = createRes.json.run.id;
    assert.equal(createRes.json.run.strategy, 'arena');
    assert.equal(createRes.json.run.worktreeIsolated, true);
    assert.equal(createRes.json.run.workers.length, 2);

    // Wait for both candidates to finish
    let runState = createRes.json.run;
    for (let i = 0; i < 60; i += 1) {
      const poll = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}`, {
        headers: authHeaders(handle.token),
      });
      runState = poll.json.run;
      if (runState.workers.every((w) => w.status === 'done')) break;
      await sleep(35);
    }
    assert.ok(runState.workers.every((w) => w.status === 'done'), 'both arena candidates must finish');

    const claudeWorker = runState.workers.find((w) => w.engineMode === 'claude');
    const codexWorker = runState.workers.find((w) => w.engineMode === 'codex');
    assert.ok(claudeWorker?.arenaWorktreePath && fs.existsSync(claudeWorker.arenaWorktreePath));
    assert.ok(codexWorker?.arenaWorktreePath && fs.existsSync(codexWorker.arenaWorktreePath));
    assert.notEqual(claudeWorker.arenaWorktreePath, codexWorker.arenaWorktreePath);

    // Main workspace root must remain untouched before merge
    assert.equal(fs.readFileSync(path.join(repoDir, 'src', 'calc.ts'), 'utf8'), initialCalc);

    // 2. GET arena-diff returns real file diffs for each candidate
    const diffRes = await fetchJson(
      `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/arena-diff`,
      { headers: authHeaders(handle.token) }
    );
    assert.equal(diffRes.status, 200);
    assert.equal(diffRes.json.candidates.length, 2);
    const claudeDiff = diffRes.json.candidates.find((c) => c.workerId === claudeWorker.id);
    const codexDiff = diffRes.json.candidates.find((c) => c.workerId === codexWorker.id);
    assert.ok(claudeDiff.stats.filesChanged >= 2);
    assert.ok(claudeDiff.stats.insertions >= 3);
    assert.ok(claudeDiff.files.some((f) => f.path === 'src/calc.ts' && f.unifiedDiff.includes('+export function mul')));
    assert.ok(codexDiff.files.some((f) => f.path === 'src/calc.ts' && f.unifiedDiff.includes('+  const sum = a + b;')));

    // 3. POST arena-comment wakes ONLY claude candidate in its retained worktree
    const callsBeforeComment = candidateCalls.length;
    const commentRes = await fetchJson(
      `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/workers/${claudeWorker.id}/arena-comment`,
      {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          filePath: 'src/calc.ts',
          line: 2,
          comment: 'Please coerce inputs with Number() and add a review comment.',
        }),
      }
    );
    assert.equal(commentRes.status, 200);

    for (let i = 0; i < 60; i += 1) {
      const poll = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}`, {
        headers: authHeaders(handle.token),
      });
      const updatedClaude = poll.json.run.workers.find((w) => w.id === claudeWorker.id);
      if (candidateCalls.length > callsBeforeComment && updatedClaude?.status === 'done') break;
      await sleep(35);
    }
    assert.equal(candidateCalls.length, callsBeforeComment + 1, 'inline comment must wake only the targeted candidate');
    assert.equal(candidateCalls[candidateCalls.length - 1].cwd, claudeWorker.arenaWorktreePath);

    const revisedDiffRes = await fetchJson(
      `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/arena-diff`,
      { headers: authHeaders(handle.token) }
    );
    const revisedClaude = revisedDiffRes.json.candidates.find((c) => c.workerId === claudeWorker.id);
    assert.ok(
      revisedClaude.files.some((f) => f.path === 'src/calc.ts' && f.unifiedDiff.includes('validated by arena review')),
      'revised diff must reflect inline comment edits'
    );

    // 4. POST merge-winner takes TimeMachine snapshot, merges winning edits, and removes ALL arena worktrees
    const claudeWtPath = claudeWorker.arenaWorktreePath;
    const codexWtPath = codexWorker.arenaWorktreePath;
    const mergeRes = await fetchJson(
      `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/workers/${claudeWorker.id}/merge-winner`,
      {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({}),
      }
    );
    assert.equal(mergeRes.status, 200);
    assert.equal(mergeRes.json.winnerWorkerId, claudeWorker.id);
    assert.ok(mergeRes.json.snapshotId, 'merge-winner must capture a TimeMachine snapshot');
    assert.ok(mergeRes.json.mergedFiles.includes('src/calc.ts'));
    assert.ok(mergeRes.json.mergedFiles.includes('src/claude-helper.ts'));
    assert.equal(mergeRes.json.cleanedWorktrees, 2);
    assert.equal(mergeRes.json.run.status, 'completed');
    assert.equal(
      mergeRes.json.run.workers.find((w) => w.id === claudeWorker.id)?.arenaWinner,
      true
    );

    // Verify workspace root received the winning revised edits
    const mergedCalc = fs.readFileSync(path.join(repoDir, 'src', 'calc.ts'), 'utf8');
    assert.ok(mergedCalc.includes('validated by arena review'));
    assert.equal(
      fs.readFileSync(path.join(repoDir, 'src', 'claude-helper.ts'), 'utf8'),
      'export const ARENA_TAG = "claude";\n'
    );

    // Verify ZERO leaked worktrees on disk and in git worktree list
    assert.equal(fs.existsSync(claudeWtPath), false, 'winner worktree must be removed after merge');
    assert.equal(fs.existsSync(codexWtPath), false, 'non-winner worktree must be removed after merge');
    const wtList = runGitSync(['worktree', 'list', '--porcelain']);
    const wtCount = wtList.split('\n').filter((line) => line.startsWith('worktree ')).length;
    assert.equal(wtCount, 1, 'only the main repository worktree may remain (zero leaked worktrees)');

    // Verify 1-click TimeMachine rollback restores pre-merge state cleanly
    const rbRes = await fetchJson(
      `${handle.url}/v1/workspaces/${wsId}/snapshots/${mergeRes.json.snapshotId}/rollback`,
      { method: 'POST', headers: authHeaders(handle.token) }
    );
    assert.equal(rbRes.status, 200);
    assert.equal(fs.readFileSync(path.join(repoDir, 'src', 'calc.ts'), 'utf8'), initialCalc);
    assert.equal(fs.existsSync(path.join(repoDir, 'src', 'claude-helper.ts')), false);
  } finally {
    await handle.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Wave D.2: WorkerTerminalBridge ANSI parser, ring buffer, and interactive stdin forwarding over daemon HTTP', async () => {
  // 1. Unit test parseAnsiSegments (bold, dim, standard/bright colors, 256/RGB, reset, non-SGR CSI stripping)
  const segs = parseAnsiSegments('\x1b[1;32mPASS\x1b[0m \x1b[2m(12ms)\x1b[0m \x1b[38;2;255;128;0mWARN\x1b[2K\x1b[0m');
  assert.equal(segs[0].text, 'PASS');
  assert.equal(segs[0].bold, true);
  assert.equal(segs[0].fg, 'green');
  assert.equal(segs[1].text, ' ');
  assert.equal(segs[1].fg, undefined);
  assert.equal(segs[2].text, '(12ms)');
  assert.equal(segs[2].dim, true);
  assert.equal(segs[4].text, 'WARN');
  assert.equal(segs[4].fg, '#ff8000');

  // 2. Unit test ring buffer cap & carriage return overwrite
  const bridge = new WorkerTerminalBridge({ maxLines: 5, maxBytes: 4096 });
  for (let i = 1; i <= 8; i += 1) {
    bridge.appendOutput('w-ring', `line-${i}\n`);
  }
  bridge.appendOutput('w-ring', 'progress 10%\rprogress 100%\n');
  const ringSnap = bridge.getSnapshot('w-ring');
  assert.equal(ringSnap.lines.length, 5);
  assert.equal(ringSnap.lines[0].raw, 'line-5');
  assert.equal(ringSnap.lines[4].raw, 'progress 100%');

  // 3. Integration test: live interactive worker handle + GET .../terminal + POST .../terminal/input
  const stateDir = makeTempDir('synapse-term-state-');
  const wsDir = makeTempDir('synapse-term-ws-');
  const receivedInputs = [];
  let releaseWorker = null;

  const interactiveExecutor = (_mode, _req, callbacks) => {
    let resolved = false;
    const promise = new Promise((resolve) => {
      callbacks?.onTerminalData?.('\x1b[1;36m[cli]\x1b[0m Ready for confirmation.\n', 'stdout');
      callbacks?.onTerminalData?.('\x1b[33mProceed with deployment? [y/N]\x1b[0m ', 'stdout');
      releaseWorker = (answer) => {
        if (resolved) return;
        resolved = true;
        callbacks?.onTerminalData?.(`\x1b[32mConfirmed: ${answer.trim()}\x1b[0m\n`, 'stdout');
        resolve({
          reply: `Deployment confirmed via stdin: ${answer.trim()}`,
          thinking: '',
          durationSec: 0.1,
          engineTag: 'claude · 0.1s',
        });
      };
    });
    return {
      promise,
      abort: () => {
        releaseWorker?.('aborted');
      },
      sendInput: (text) => {
        receivedInputs.push(text);
        if (text.trim().toLowerCase() === 'y') {
          setTimeout(() => releaseWorker?.(text), 10);
        }
        return true;
      },
    };
  };

  const handle = await startAgentDaemon({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    engineExecutor: interactiveExecutor,
  });

  try {
    const regRes = await fetchJson(`${handle.url}/v1/workspaces/register`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ basePath: wsDir, name: 'TermWS' }),
    });
    const wsId = regRes.json.workspace.id;

    const createRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        objective: 'Run interactive CLI command',
        strategy: 'manual',
      }),
    });
    const runId = createRes.json.run.id;

    const spawnRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/workers`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        role: 'Deploy CLI',
        objective: 'Wait for interactive confirmation',
        engineMode: 'claude',
      }),
    });
    const workerId = spawnRes.json.worker.id;

    // Wait for worker terminal to become interactive
    let termSnap = null;
    for (let i = 0; i < 40; i += 1) {
      const res = await fetchJson(
        `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/workers/${workerId}/terminal`,
        { headers: authHeaders(handle.token) }
      );
      termSnap = res.json;
      if (termSnap.interactive && termSnap.lines.length >= 2) break;
      await sleep(25);
    }
    assert.equal(termSnap.interactive, true, 'running CLI worker must expose interactive stdin');
    assert.equal(termSnap.lines[0].segments[0].text, '[cli]');
    assert.equal(termSnap.lines[0].segments[0].bold, true);
    assert.equal(termSnap.lines[0].segments[0].fg, 'cyan');
    assert.ok(termSnap.lines[1].raw.includes('Proceed with deployment?'));

    // Send live stdin input over HTTP
    const inputRes = await fetchJson(
      `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/workers/${workerId}/terminal/input`,
      {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ input: 'y\n' }),
      }
    );
    assert.equal(inputRes.status, 200);
    assert.equal(inputRes.json.ok, true);
    assert.equal(inputRes.json.sent, true);
    assert.deepEqual(receivedInputs, ['y\n']);

    // Wait for worker completion & confirm stdin is detached while logs remain readable
    for (let i = 0; i < 40; i += 1) {
      const poll = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}`, {
        headers: authHeaders(handle.token),
      });
      const w = poll.json.run.workers.find((x) => x.id === workerId);
      if (w?.status === 'done') break;
      await sleep(25);
    }
    const finalTerm = await fetchJson(
      `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/workers/${workerId}/terminal`,
      { headers: authHeaders(handle.token) }
    );
    assert.equal(finalTerm.json.interactive, false, 'finished worker must detach stdin');
    assert.ok(
      finalTerm.json.lines.some((l) => l.raw.includes('Confirmed: y')),
      'terminal output buffer must persist after worker completion'
    );
  } finally {
    await handle.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Universal Agent Tools: HTTP /v1/mcp/tools + /v1/mcp/tool-call scope isolation, zero-plaintext vault_lookup, velo-tool CLI & Codex MCP args', async () => {
  const stateDir = makeTempDir('synapse-velotool-state-');
  const wsDirA = makeTempDir('synapse-velotool-wsa-');
  const wsDirB = makeTempDir('synapse-velotool-wsb-');
  const browserManager = makeMockBrowserManager();

  const capturedWorkerReqs = new Map();
  const captureExecutor = (_mode, req) => {
    const wid = req.extraEnv?.VELOSWARM_WORKER_ID || 'unknown';
    capturedWorkerReqs.set(wid, req);
    return {
      promise: Promise.resolve({
        reply: `Captured env for ${wid}`,
        thinking: '',
        durationSec: 0.02,
        engineTag: 'mock-cli',
      }),
      abort: () => {},
    };
  };

  const handle = await startAgentDaemon({
    host: '127.0.0.1',
    port: 0,
    stateDir,
    disableOsNotify: true,
    browserManager,
    engineExecutor: captureExecutor,
  });

  try {
    const regA = await fetchJson(`${handle.url}/v1/workspaces/register`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ basePath: wsDirA, name: 'VeloToolWS-A' }),
    });
    const regB = await fetchJson(`${handle.url}/v1/workspaces/register`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ basePath: wsDirB, name: 'VeloToolWS-B' }),
    });
    const wsIdA = regA.json.workspace.id;
    const wsIdB = regB.json.workspace.id;

    // Initialize & unlock VeloVault with a secret credential
    const secretPassword = 'SuperSecretPassword-VeloTool-9988!';
    const initVault = await fetchJson(`${handle.url}/v1/vault/init`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ password: 'test-master-password-123' }),
    });
    assert.equal(initVault.status, 200);
    const addEntry = await fetchJson(`${handle.url}/v1/vault/entries`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        title: 'GitHub CI',
        category: 'web',
        username: 'dev@example.com',
        password: secretPassword,
        domains: ['github.com'],
        riskLevel: 'normal',
      }),
    });
    assert.equal(addEntry.status, 200);

    // Create Fleet run with browser + vault capabilities enabled and spawn 2 CLI workers
    const createRun = await fetchJson(`${handle.url}/v1/workspaces/${wsIdA}/fleet/runs`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        objective: 'Verify universal CLI tools',
        strategy: 'manual',
        enableBrowserControl: true,
        enableVaultAutofill: true,
      }),
    });
    const runId = createRun.json.run.id;

    const spawnA = await fetchJson(`${handle.url}/v1/workspaces/${wsIdA}/fleet/runs/${runId}/workers`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        role: 'Codex Researcher',
        objective: 'Check tools',
        engineMode: 'codex',
      }),
    });
    const spawnB = await fetchJson(`${handle.url}/v1/workspaces/${wsIdA}/fleet/runs/${runId}/workers`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        role: 'Claude Peer',
        objective: 'Check isolation',
        engineMode: 'claude',
      }),
    });
    const workerA = spawnA.json.worker.id;
    const workerB = spawnB.json.worker.id;

    // Wait for both workers to execute and capture extraEnv + contextBlock
    for (let i = 0; i < 40; i += 1) {
      if (capturedWorkerReqs.has(workerA) && capturedWorkerReqs.has(workerB)) break;
      await sleep(25);
    }
    const reqA = capturedWorkerReqs.get(workerA);
    assert.ok(reqA, 'workerA execution request must be captured');

    // Verify <stateDir>/bin/velo-tool wrapper exists, is executable, and is prepended to PATH
    const shimBinDir = path.join(stateDir, 'bin');
    const shimPath = path.join(shimBinDir, 'velo-tool');
    assert.equal(fs.existsSync(shimPath), true, '<stateDir>/bin/velo-tool shim must exist');
    assert.ok(
      String(reqA.extraEnv?.PATH || '').startsWith(`${shimBinDir}${path.delimiter}`),
      'worker extraEnv.PATH must prepend <stateDir>/bin'
    );
    assert.ok(
      reqA.contextBlock.includes('velo-tool <tool_name>') && reqA.contextBlock.includes('velo-tool list'),
      'CLI worker with runtime capabilities must receive concise velo-tool availability note'
    );

    // Verify native Codex MCP config args helper
    const codexMcpArgs = buildCodexMcpConfigArgs(reqA.extraEnv || {});
    assert.equal(codexMcpArgs[0], '-c');
    assert.ok(codexMcpArgs[1].startsWith('mcp_servers.veloswarm.url="http://127.0.0.1:'));
    assert.equal(codexMcpArgs[2], '-c');
    assert.equal(codexMcpArgs[3], 'mcp_servers.veloswarm.bearer_token_env_var="VELOSWARM_MCP_TOKEN"');

    // Verify Bearer auth enforcement on GET /v1/mcp/tools and POST /v1/mcp/tool-call
    const unauthTools = await fetchJson(`${handle.url}/v1/mcp/tools`);
    assert.equal(unauthTools.status, 401);
    const unauthCall = await fetchJson(`${handle.url}/v1/mcp/tool-call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool: 'vault_lookup', arguments: { query_or_domain: 'github.com' } }),
    });
    assert.equal(unauthCall.status, 401);

    const scopedHeadersA = authHeaders(handle.token, {
      'x-veloswarm-workspace-id': wsIdA,
      'x-veloswarm-run-id': runId,
      'x-veloswarm-worker-id': workerA,
    });

    // GET /v1/mcp/tools returns scoped runtime tools
    const listRes = await fetchJson(`${handle.url}/v1/mcp/tools`, { headers: scopedHeadersA });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.ok, true);
    const listedNames = listRes.json.tools.map((t) => t.name);
    assert.ok(listedNames.includes('browser_navigate'));
    assert.ok(listedNames.includes('vault_lookup'));
    assert.ok(listedNames.includes('browser_autofill_credential'));
    assert.equal(listedNames.includes('desktop_action'), false, 'disabled desktop_action should be filtered for scoped worker');

    // Cross-workspace scope escape MUST be denied (403)
    const crossWsRes = await fetchJson(`${handle.url}/v1/mcp/tool-call`, {
      method: 'POST',
      headers: scopedHeadersA,
      body: JSON.stringify({
        tool: 'list_notes',
        arguments: { workspaceId: wsIdB },
      }),
    });
    assert.equal(crossWsRes.status, 403);
    assert.match(String(crossWsRes.json.error || ''), /Permission denied/i);

    // Cross-worker scope escape MUST be denied (403)
    const crossWorkerRes = await fetchJson(`${handle.url}/v1/mcp/tool-call`, {
      method: 'POST',
      headers: scopedHeadersA,
      body: JSON.stringify({
        tool: 'browser_navigate',
        arguments: { workerId: workerB, url: 'https://example.com' },
      }),
    });
    assert.equal(crossWorkerRes.status, 403);
    assert.match(String(crossWorkerRes.json.error || ''), /Permission denied/i);

    // Scoped vault_lookup MUST succeed with ZERO plaintext secret leakage
    const vaultRes = await fetchJson(`${handle.url}/v1/mcp/tool-call`, {
      method: 'POST',
      headers: scopedHeadersA,
      body: JSON.stringify({
        tool: 'vault_lookup',
        arguments: { query_or_domain: 'github.com' },
      }),
    });
    assert.equal(vaultRes.status, 200);
    assert.equal(vaultRes.json.ok, true);
    assert.equal(vaultRes.json.result.count, 1);
    assert.equal(vaultRes.json.result.entries[0].username, 'dev@example.com');
    assert.equal(vaultRes.json.result.entries[0].hasPassword, true);
    assert.equal(vaultRes.text.includes(secretPassword), false, 'plaintext secret must NEVER appear in tool-call output');

    // Real velo-tool CLI invocation via <stateDir>/bin/velo-tool against live daemon (async so daemon event loop stays free)
    const execFileAsync = promisify(execFile);
    const cliEnv = {
      ...process.env,
      ...reqA.extraEnv,
    };
    const { stdout: cliListOut } = await execFileAsync(shimPath, ['list'], {
      env: cliEnv,
      encoding: 'utf-8',
      timeout: 5000,
    });
    const cliListJson = JSON.parse(cliListOut);
    assert.equal(cliListJson.ok, true);
    assert.ok(cliListJson.tools.some((t) => t.name === 'vault_lookup'));

    const { stdout: cliVaultOut } = await execFileAsync(
      shimPath,
      ['vault_lookup', JSON.stringify({ query_or_domain: 'github.com' })],
      { env: cliEnv, encoding: 'utf-8', timeout: 5000 }
    );
    const cliVaultJson = JSON.parse(cliVaultOut);
    assert.equal(cliVaultJson.ok, true);
    assert.equal(cliVaultJson.count, 1);
    assert.equal(cliVaultJson.entries[0].username, 'dev@example.com');
    assert.equal(cliVaultOut.includes(secretPassword), false, 'velo-tool CLI stdout must NEVER leak plaintext secret');

    // Stdin JSON argument mode against live daemon
    const cliNavOut = await new Promise((resolve, reject) => {
      const child = execFile(
        shimPath,
        ['browser_navigate'],
        { env: cliEnv, encoding: 'utf-8', timeout: 5000 },
        (err, stdout, stderr) => {
          if (err) reject(new Error(`${err.message}\n${stderr || stdout}`));
          else resolve(stdout);
        }
      );
      child.stdin?.end(JSON.stringify({ url: 'https://example.org/docs' }), 'utf-8');
    });
    const cliNavJson = JSON.parse(String(cliNavOut));
    assert.equal(cliNavJson.ok, true);
  } finally {
    await handle.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(wsDirA, { recursive: true, force: true });
    fs.rmSync(wsDirB, { recursive: true, force: true });
  }
});

test('Chronological Interleaved Timeline: openai-api multi-round recording & FleetManager live/persisted timeline', async () => {
  // Part A: Real runOpenAiApiEngine multi-round loop against local mock OpenAI HTTP server
  const workDir = makeTempDir('synapse-timeline-cwd-');
  fs.writeFileSync(path.join(workDir, 'notes.txt'), 'hello chronological timeline\n', 'utf-8');

  let mockRound = 0;
  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      mockRound += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (mockRound === 1) {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  reasoning_content: 'First, check directory contents and read notes.txt.',
                  content: 'Inspecting the workspace files now.',
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'list_dir', arguments: JSON.stringify({ path: '.' }) },
                    },
                    {
                      id: 'call_2',
                      type: 'function',
                      function: { name: 'read_file', arguments: JSON.stringify({ path: 'notes.txt' }) },
                    },
                  ],
                },
              },
            ],
          })
        );
      } else {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: '<think>All files verified cleanly.</think>Verified notes.txt successfully.',
                },
              },
            ],
          })
        );
      }
    });
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const mockPort = mockServer.address().port;

  const stateDir = makeTempDir('synapse-timeline-state-');
  const wsDir = makeTempDir('synapse-timeline-ws-');

  try {
    const streamedBlocks = [];
    const exec = runOpenAiApiEngine(
      {
        prompt: 'Inspect notes.txt and summarize.',
        contextBlock: 'Test worker context.',
        history: [],
        cwd: workDir,
        allowTools: true,
        settings: {
          apiProvider: 'custom',
          apiBaseUrl: `http://127.0.0.1:${mockPort}/v1`,
          apiKey: 'test-key-local',
          apiModel: 'mock-reasoner-1',
        },
        extraEnv: {
          VELOSWARM_RUN_ID: 'run_tl_test',
          VELOSWARM_WORKER_ID: 'wrk_tl_test',
        },
      },
      {
        onTimelineEvent: (block) => {
          streamedBlocks.push(block);
        },
      }
    );
    const res = await exec.promise;
    assert.ok(Array.isArray(res.timeline), 'openai-api result must include chronological timeline');
    assert.deepEqual(
      res.timeline.map((b) => b.kind),
      ['thinking', 'text', 'tool_batch', 'thinking', 'text']
    );
    assert.equal(res.timeline[0].text, 'First, check directory contents and read notes.txt.');
    assert.equal(typeof res.timeline[0].durationMs, 'number');
    assert.equal(res.timeline[1].text, 'Inspecting the workspace files now.');
    assert.equal(res.timeline[2].tools.length, 2);
    assert.equal(res.timeline[2].tools[0].tool, 'list_dir');
    assert.equal(res.timeline[2].tools[1].tool, 'read_file');
    assert.equal(res.timeline[3].text, 'All files verified cleanly.');
    assert.equal(res.timeline[4].text, 'Verified notes.txt successfully.');
    assert.ok(streamedBlocks.length >= 5, 'onTimelineEvent must fire in real time for each chronological block');

    // Part B: FleetManager liveTimeline + FleetWorkerMessage.timeline persistence for CLI callback engines
    const cliTimelineExecutor = (_mode, _req, callbacks) => {
      const promise = (async () => {
        callbacks?.onThinking?.('Thinking part 1. ');
        await sleep(15);
        callbacks?.onThinking?.('Thinking part 1. Thinking part 2.');
        callbacks?.onTextDelta?.('Running two checks now.');
        callbacks?.onStatus?.('Read · src/index.ts');
        callbacks?.onThinking?.('Thinking part 1. Thinking part 2.\n[tool] Read src/index.ts\n');
        callbacks?.onStatus?.('Bash · npm test');
        callbacks?.onThinking?.('Thinking part 1. Thinking part 2.\n[tool] Read src/index.ts\n[tool] Bash npm test\n');
        await sleep(15);
        callbacks?.onThinking?.('Thinking part 1. Thinking part 2.\n[tool] Read src/index.ts\n[tool] Bash npm test\nFinal synthesis thought.');
        callbacks?.onTextDelta?.('All checks passed.');
        return {
          reply: 'All checks passed.',
          thinking: 'Thinking part 1. Thinking part 2.\nFinal synthesis thought.',
          durationSec: 0.05,
          engineTag: 'claude · 0.1s',
        };
      })();
      return { promise, abort: () => {} };
    };

    const handle = await startAgentDaemon({
      host: '127.0.0.1',
      port: 0,
      stateDir,
      engineExecutor: cliTimelineExecutor,
    });
    try {
      const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsDir, name: 'TimelineWS' }),
      });
      const wsId = reg.json.workspace.id;
      const runRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ objective: 'Verify timeline persistence', strategy: 'manual' }),
      });
      const runId = runRes.json.run.id;
      const spawnRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/workers`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ role: 'Verifier', objective: 'Run checks', engineMode: 'claude' }),
      });
      const workerId = spawnRes.json.worker.id;

      let finishedWorker = null;
      for (let i = 0; i < 40; i += 1) {
        const poll = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}`, {
          headers: authHeaders(handle.token),
        });
        const w = poll.json.run.workers.find((x) => x.id === workerId);
        if (w?.status === 'done') {
          finishedWorker = w;
          break;
        }
        await sleep(25);
      }
      assert.ok(finishedWorker, 'worker must complete cleanly');
      assert.equal(finishedWorker.liveTimeline, undefined, 'liveTimeline must be cleared after committing to messages');
      const assistantMsg = finishedWorker.messages.find((m) => m.role === 'assistant');
      assert.ok(assistantMsg && Array.isArray(assistantMsg.timeline), 'saved assistant message must persist timeline');
      assert.deepEqual(
        assistantMsg.timeline.map((b) => b.kind),
        ['thinking', 'text', 'tool_batch', 'thinking', 'text']
      );
      assert.equal(assistantMsg.timeline[0].text, 'Thinking part 1. Thinking part 2.');
      assert.equal(assistantMsg.timeline[1].text, 'Running two checks now.');
      assert.equal(assistantMsg.timeline[2].tools.length, 2, 'consecutive CLI tools must merge into one tool_batch');
      assert.equal(assistantMsg.timeline[3].text, 'Final synthesis thought.');
      assert.equal(assistantMsg.timeline[4].text, 'All checks passed.');
    } finally {
      await handle.close();
    }
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Complete Local Agent Model Discovery: parsers, dedup & forceRefresh cache bypass', async () => {
  const agyParsed = parseAgyModelsOutput(
    [
      'Fetching available models...',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
      'gemini-4-neon-high\tGemini 4 Neon (High)',
    ].join('\n')
  );
  assert.equal(agyParsed.length, 2);
  assert.equal(agyParsed[0].id, 'gemini-4-neon-high');
  assert.equal(agyParsed[0].name, 'Gemini 4 Neon (High)');

  const tomlNux = parseCodexTomlNuxModels(`
model = "gpt-5.4"
[tui.model_availability_nux]
"gpt-5.4" = 1
"gpt-5.3-codex" = 1
o3 = 2
[other]
"ignored-key" = 1
`);
  assert.deepEqual(tomlNux, ['gpt-5.4', 'gpt-5.3-codex', 'o3']);

  const cacheParsed = parseCodexModelsCache(
    JSON.stringify({
      models: [
        { slug: 'gpt-5.4', display_name: 'GPT-5.4' },
        { slug: 'gpt-5.3-codex', display_name: 'GPT-5.3 Codex' },
      ],
    })
  );
  const merged = mergeDiscoveredModels(
    [
      [{ id: 'gpt-5.4', name: 'gpt-5.4', tags: ['当前默认'], isDefault: true }],
      cacheParsed,
      tomlNux.map((id) => ({ id, name: id })),
    ],
    'gpt-5.4'
  );
  assert.deepEqual(
    merged.map((m) => m.id),
    ['gpt-5.4', 'gpt-5.3-codex', 'o3']
  );
  assert.equal(merged[0].isDefault, true);
  assert.ok(merged[0].tags.includes('当前默认'));
  assert.equal(merged[0].name, 'GPT-5.4');

  // Verify probeOpenAiCompatibleModels caching + forceRefresh bypass
  clearAgentDiscoveryModelCaches();
  let modelHits = 0;
  const modelsServer = http.createServer((_req, res) => {
    modelHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const data =
      modelHits === 1
        ? [{ id: 'model-alpha', owned_by: 'test' }]
        : [
            { id: 'model-alpha', owned_by: 'test' },
            { id: 'model-beta', owned_by: 'test' },
          ];
    res.end(JSON.stringify({ data }));
  });
  await new Promise((resolve) => modelsServer.listen(0, '127.0.0.1', resolve));
  const mPort = modelsServer.address().port;
  try {
    const baseUrl = `http://127.0.0.1:${mPort}/v1`;
    const first = await probeOpenAiCompatibleModels(baseUrl, 'sk-test-token', false);
    assert.deepEqual(first.map((m) => m.id), ['model-alpha']);
    const cached = await probeOpenAiCompatibleModels(baseUrl, 'sk-test-token', false);
    assert.deepEqual(cached.map((m) => m.id), ['model-alpha']);
    assert.equal(modelHits, 1, 'second non-refresh call should hit cache');

    const refreshed = await probeOpenAiCompatibleModels(baseUrl, 'sk-test-token', true);
    assert.deepEqual(refreshed.map((m) => m.id), ['model-alpha', 'model-beta']);
    assert.equal(modelHits, 2, 'forceRefresh=true must bypass model discovery cache');
  } finally {
    await new Promise((resolve) => modelsServer.close(resolve));
  }
});

test('ModelGateway auto-seeds from custom-agents.json on startup & sync-from-agents merges without leaking plaintext keys', async () => {
  const stateDir = makeTempDir('synapse-gw-autoseed-');
  const keyTele1 = 'sk-tele-primary-secret-001122';
  const keyTele2 = 'sk-tele-backup-secret-334455';
  const keyApi = 'sk-api-gateway-secret-667788';
  const keyAnth = 'sk-ant-proxy-secret-990011';
  const keyExtra = 'sk-extra-merged-secret-223344';

  const initialAgents = [
    {
      id: 'api',
      name: 'Main OpenAI API',
      driver: 'api-provider',
      apiBaseUrl: 'https://api.example-a.test/v1',
      apiKey: keyApi,
      defaultModel: 'gpt-4.1',
    },
    {
      id: 'teleagent',
      name: 'TeleAgent Key1',
      driver: 'api-provider',
      apiBaseUrl: 'https://tele.example.test/v1',
      apiKey: keyTele1,
      defaultModel: 'tele-pro-1',
    },
    {
      id: 'teleagent-dup',
      name: 'TeleAgent Exact Dup',
      driver: 'api-provider',
      apiBaseUrl: 'https://tele.example.test/v1/',
      apiKey: keyTele1,
      defaultModel: 'tele-pro-1',
    },
    {
      id: 'teleagent-key2',
      name: 'TeleAgent Key2',
      driver: 'api-provider',
      apiBaseUrl: 'https://tele.example.test/v1',
      apiKey: keyTele2,
      defaultModel: 'tele-pro-1',
    },
    {
      id: 'claude-proxy',
      name: 'Claude Custom Proxy',
      driver: 'api-provider',
      apiProtocol: 'anthropic',
      baseUrl: 'https://anthropic-proxy.example.test',
      apiKey: keyAnth,
      model: 'claude-sonnet-4-5',
    },
    {
      id: 'disabled-agent',
      name: 'Disabled Channel',
      driver: 'api-provider',
      apiBaseUrl: 'https://disabled.example.test/v1',
      apiKey: 'sk-disabled-should-not-import',
      enabled: false,
    },
    {
      id: 'cli-only',
      name: 'CLI Only Agent',
      driver: 'generic-cli',
      binaryPath: '/usr/bin/true',
    },
  ];
  fs.writeFileSync(
    path.join(stateDir, 'custom-agents.json'),
    JSON.stringify({ version: 1, agents: initialAgents }, null, 2),
    'utf8'
  );

  const handle = await startAgentDaemon({
    port: 0,
    stateDir,
    disableOsNotify: true,
    disableAutoServices: true,
  });

  try {
    const health = await fetchJson(`${handle.url}/v1/gateway/health`);
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.poolCount, 1, 'startup auto-seed should create default-auto pool');
    assert.equal(health.json.enabledChannels, 4, 'exact dup, disabled, and CLI-only entries must be filtered');
    assert.equal(health.json.healthyChannels, 4);

    const poolsRes = await fetchJson(`${handle.url}/v1/gateway/pools`, {
      headers: authHeaders(handle.token),
    });
    assert.equal(poolsRes.status, 200);
    const serializedPools = JSON.stringify(poolsRes.json);
    for (const secret of [keyTele1, keyTele2, keyApi, keyAnth]) {
      assert.equal(serializedPools.includes(secret), false, 'public pools response must never leak plaintext apiKey');
    }
    const pool = poolsRes.json.pools[0];
    assert.equal(pool.id, 'default-auto');
    assert.equal(pool.isDefault, true);
    assert.equal(pool.channels[0].id, 'auto-teleagent');
    assert.equal(pool.channels[0].priority, 1);
    assert.equal(pool.channels[1].id, 'auto-api');
    assert.equal(pool.channels[1].priority, 2);
    const anthChannel = pool.channels.find((c) => c.id === 'auto-claude-proxy');
    assert.ok(anthChannel, 'anthropic channel must be imported');
    assert.equal(anthChannel.protocol, 'anthropic');
    assert.equal(anthChannel.defaultModel, 'claude-sonnet-4-5');
    assert.equal(anthChannel.hasApiKey, true);

    // Append a brand-new channel and trigger POST /v1/gateway/sync-from-agents
    const updatedAgents = [
      ...initialAgents,
      {
        id: 'extra-failover',
        name: 'Extra Failover',
        driver: 'api-provider',
        apiBaseUrl: 'https://extra.example.test/v1',
        apiKey: keyExtra,
        defaultModel: 'extra-model-1',
      },
    ];
    fs.writeFileSync(
      path.join(stateDir, 'custom-agents.json'),
      JSON.stringify({ version: 1, agents: updatedAgents }, null, 2),
      'utf8'
    );

    const syncRes = await fetchJson(`${handle.url}/v1/gateway/sync-from-agents`, {
      method: 'POST',
      headers: authHeaders(handle.token),
    });
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.json.ok, true);
    assert.equal(syncRes.json.imported, 1);
    assert.equal(syncRes.json.poolId, 'default-auto');
    assert.equal(syncRes.json.pools[0].channels.length, 5);
    assert.equal(JSON.stringify(syncRes.json).includes(keyExtra), false, 'sync response must never leak plaintext key');

    // Second sync must be idempotent (0 newly imported)
    const syncAgain = await fetchJson(`${handle.url}/v1/gateway/sync-from-agents`, {
      method: 'POST',
      headers: authHeaders(handle.token),
    });
    assert.equal(syncAgain.status, 200);
    assert.equal(syncAgain.json.imported, 0);

    // Disk persistence must retain all 5 real keys cleanly
    const onDisk = JSON.parse(fs.readFileSync(path.join(stateDir, 'gateway-pools.json'), 'utf8'));
    const diskKeys = onDisk.pools[0].channels.map((c) => c.apiKey);
    for (const secret of [keyTele1, keyTele2, keyApi, keyAnth, keyExtra]) {
      assert.ok(diskKeys.includes(secret), 'existing and newly synced disk keys must all be preserved');
    }
  } finally {
    await handle.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('FleetWorker.lastPreviewDataUrl persists captured browser keyframe, enforces 68KB cap, and survives completion', async () => {
  const stateDir = makeTempDir('synapse-preview-keyframe-state-');
  const wsDir = makeTempDir('synapse-preview-keyframe-ws-');
  const sampleBase64 = Buffer.from('fake-jpeg-keyframe-bytes').toString('base64');

  const browserManager = new VeloBrowserManager({
    launcher: new MockBrowserLauncher(),
    sessionFactory: () =>
      new MockCdpSession((method, params) => {
        if (method === 'Target.createTarget') return { targetId: 't_keyframe_1' };
        if (method === 'Target.attachToTarget') return { sessionId: 'sess_keyframe_1' };
        if (method === 'Page.navigate') return { frameId: 'frame_1' };
        if (method === 'Network.getCookies') return { cookies: [] };
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression || '');
          if (expr.includes('window.innerWidth')) return { result: { value: '{"w":960,"h":640}' } };
          if (expr.includes('window.localStorage.length')) return { result: { value: '{}' } };
          return { result: { value: 'https://example.test/dashboard' } };
        }
        if (method === 'Page.captureScreenshot') return { data: sampleBase64 };
        return {};
      }),
  });

  let releaseWorker = () => {};
  const workerGate = new Promise((resolve) => {
    releaseWorker = resolve;
  });

  const handle = await startAgentDaemon({
    port: 0,
    stateDir,
    disableOsNotify: true,
    disableAutoServices: true,
    browserManager,
    engineExecutor: () => ({
      promise: (async () => {
        await workerGate;
        return {
          reply: 'Browser verification complete.',
          thinking: '',
          durationSec: 0.05,
          engineTag: 'claude · 0.1s',
        };
      })(),
      abort: () => {},
    }),
  });

  try {
    const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ basePath: wsDir, name: 'KeyframeWS', kind: 'folder' }),
    });
    const wsId = reg.json.workspace.id;

    const runRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        objective: 'Capture and retain preview keyframe',
        strategy: 'manual',
        enableBrowserControl: true,
      }),
    });
    const runId = runRes.json.run.id;
    const spawnRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/workers`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({
        role: 'Browser QA',
        objective: 'Inspect dashboard',
        engineMode: 'claude',
        enableBrowserControl: true,
      }),
    });
    const workerId = spawnRes.json.worker.id;

    // Wait briefly so worker is active, then open its browser session and navigate
    const rt = handle.registry.getRuntime(wsId);
    const { run, worker } = handle.fleetManager.findWorkerContext(rt, runId, workerId);
    await handle.fleetManager.ensureWorkerBrowser(rt, run, worker);
    await handle.fleetManager.browserManager.browserNavigate(workerId, 'https://example.test/dashboard');

    // Verify size cap and format validation directly
    const oversized = `data:image/jpeg;base64,${'A'.repeat(69_000)}`;
    assert.equal(
      handle.fleetManager.recordWorkerPreviewKeyframe(worker, oversized, { surface: 'browser' }),
      false,
      'payloads exceeding 68,000 bytes must be rejected'
    );
    assert.equal(
      handle.fleetManager.recordWorkerPreviewKeyframe(worker, 'https://not-a-data-url', { surface: 'browser' }),
      false,
      'non-data:image/ strings must be rejected'
    );

    // Let worker finish and get tombstoned; its last frame must be captured & persisted
    releaseWorker();
    let doneWorker = null;
    for (let i = 0; i < 40; i += 1) {
      const poll = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}`, {
        headers: authHeaders(handle.token),
      });
      const w = poll.json.run.workers.find((x) => x.id === workerId);
      if (w?.status === 'done' && w?.lastPreviewDataUrl) {
        doneWorker = w;
        break;
      }
      await sleep(25);
    }

    assert.ok(doneWorker, 'completed worker must persist lastPreviewDataUrl');
    assert.ok(doneWorker.lastPreviewDataUrl.startsWith('data:image/'), 'persisted keyframe must be a data:image/ URL');
    assert.ok(doneWorker.lastPreviewDataUrl.length <= 68_000);
    assert.equal(doneWorker.lastPreviewSurface, 'browser');
    assert.equal(doneWorker.lastPreviewUrl, 'https://example.test/dashboard');
    assert.ok(doneWorker.lastPreviewAt, 'lastPreviewAt ISO timestamp must be recorded');

    // Verify persisted JSON on disk also retains lastPreviewDataUrl
    const persistedPath = path.join(rt.record.basePath, rt.record.bridgeDir, 'fleet-runs.json');
    const persisted = JSON.parse(fs.readFileSync(persistedPath, 'utf8'));
    const diskWorker = persisted.runs.find((r) => r.id === runId)?.workers.find((w) => w.id === workerId);
    assert.equal(diskWorker?.lastPreviewDataUrl, doneWorker.lastPreviewDataUrl);
  } finally {
    await handle.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Chronological Interleaved Timeline: non-OpenAI CLI engine records real thinking durationMs & filters noisy status heartbeats', async () => {
  const stateDir = makeTempDir('synapse-cli-timeline-state-');
  const wsDir = makeTempDir('synapse-cli-timeline-ws-');

  const cliExecutor = (_mode, _req, callbacks) => ({
    promise: (async () => {
      callbacks?.onStatus?.('Starting Antigravity CLI...');
      callbacks?.onThinking?.('Initial plan analysis.');
      await sleep(115);
      callbacks?.onTextDelta?.('Step 1 summary.');
      callbacks?.onStatus?.('Agent is thinking');
      callbacks?.onToolEvent?.({
        tool: 'agent.status',
        summary: 'Continuing reasoning',
        targetPath: null,
        timestamp: new Date().toISOString(),
      });
      callbacks?.onToolEvent?.({
        tool: 'Bash',
        summary: 'npm run typecheck',
        targetPath: null,
        timestamp: new Date().toISOString(),
      });
      callbacks?.onThinking?.('Initial plan analysis.\nSecond reasoning pass after Bash.');
      await sleep(15);
      callbacks?.onToolEvent?.({
        tool: 'Read',
        summary: 'packages/agent-daemon/src/server.ts',
        targetPath: 'packages/agent-daemon/src/server.ts',
        timestamp: new Date().toISOString(),
      });
      callbacks?.onTextDelta?.('All verifications green.');
      return {
        reply: 'All verifications green.',
        thinking: 'Initial plan analysis.\nSecond reasoning pass after Bash.',
        durationSec: 0.15,
        engineTag: 'codex · 0.2s',
      };
    })(),
    abort: () => {},
  });

  const handle = await startAgentDaemon({
    port: 0,
    stateDir,
    disableOsNotify: true,
    disableAutoServices: true,
    engineExecutor: cliExecutor,
  });

  try {
    const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ basePath: wsDir, name: 'CliTimelineWS', kind: 'folder' }),
    });
    const wsId = reg.json.workspace.id;
    const runRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ objective: 'Verify CLI timeline interleaving', strategy: 'manual' }),
    });
    const runId = runRes.json.run.id;
    const spawnRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/workers`, {
      method: 'POST',
      headers: authHeaders(handle.token),
      body: JSON.stringify({ role: 'Codex Worker', objective: 'Run checks', engineMode: 'codex' }),
    });
    const workerId = spawnRes.json.worker.id;

    let finishedWorker = null;
    for (let i = 0; i < 40; i += 1) {
      const poll = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}`, {
        headers: authHeaders(handle.token),
      });
      const w = poll.json.run.workers.find((x) => x.id === workerId);
      if (w?.status === 'done') {
        finishedWorker = w;
        break;
      }
      await sleep(25);
    }

    assert.ok(finishedWorker, 'codex worker must complete');
    const assistantMsg = finishedWorker.messages.find((m) => m.role === 'assistant');
    assert.ok(assistantMsg && Array.isArray(assistantMsg.timeline));
    assert.deepEqual(
      assistantMsg.timeline.map((b) => b.kind),
      ['thinking', 'text', 'tool_batch', 'thinking', 'tool_batch', 'text']
    );
    assert.ok(
      typeof assistantMsg.timeline[0].durationMs === 'number' && assistantMsg.timeline[0].durationMs >= 100,
      `first thinking block must record real durationMs >= 100, got ${assistantMsg.timeline[0].durationMs}`
    );
    assert.ok(
      typeof assistantMsg.timeline[3].durationMs === 'number' && assistantMsg.timeline[3].durationMs >= 100,
      `second thinking block must record durationMs >= 100, got ${assistantMsg.timeline[3].durationMs}`
    );
    assert.equal(assistantMsg.timeline[2].tools.length, 1, 'noisy agent.status heartbeats must be excluded');
    assert.equal(assistantMsg.timeline[2].tools[0].tool, 'Bash');
    assert.equal(assistantMsg.timeline[4].tools.length, 1);
    assert.equal(assistantMsg.timeline[4].tools[0].tool, 'Read');
    assert.equal(assistantMsg.timeline[5].text, 'All verifications green.');
  } finally {
    await handle.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('Model discovery integrity: defaultModel is always included (case-insensitive dedup) & Claude custom proxy /v1/models probe works', async () => {
  // 1. Prepend missing defaultModel
  const withMissing = ensureDefaultModelIncluded(
    [{ id: 'glm-4.5', name: 'GLM 4.5' }],
    'GLM-5.3-Flash'
  );
  assert.deepEqual(
    withMissing.map((m) => m.id),
    ['GLM-5.3-Flash', 'glm-4.5']
  );
  assert.equal(withMissing[0].isDefault, true);
  assert.ok(withMissing[0].tags.includes('当前默认'));

  // 2. Case-insensitive dedup when defaultModel already present
  const deduped = ensureDefaultModelIncluded(
    [
      { id: 'glm-4.5', name: 'GLM 4.5' },
      { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash' },
    ],
    'GLM-5.3-Flash'
  );
  assert.equal(deduped.length, 2, 'case-insensitive matching defaultModel must not be duplicated');
  const matched = deduped.find((m) => m.id === 'glm-5.3-flash');
  assert.equal(matched?.isDefault, true);
  assert.ok(matched?.tags?.includes('当前默认'));

  // 3. End-to-end discoverLocalAgents custom agent + Claude custom proxy /v1/models probe
  clearAgentDiscoveryModelCaches();
  let proxyHits = 0;
  const proxyServer = http.createServer((req, res) => {
    proxyHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/v1/models') {
      res.end(
        JSON.stringify({
          data:
            proxyHits === 1
              ? [{ id: 'glm-4.5', owned_by: 'zhipu' }]
              : [
                  { id: 'glm-4.5', owned_by: 'zhipu' },
                  { id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' },
                ],
        })
      );
      return;
    }
    res.end(JSON.stringify({ data: [] }));
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const proxyPort = proxyServer.address().port;

  try {
    const baseUrl = `http://127.0.0.1:${proxyPort}`;
    const discovery = await discoverLocalAgents({
      forceRefresh: true,
      customAgents: [
        {
          id: 'zcode-test',
          name: 'ZCode Test',
          driver: 'api-provider',
          apiBaseUrl: `${baseUrl}/v1`,
          apiKey: 'sk-zcode-local-test',
          defaultModel: 'GLM-5.3-Flash',
        },
      ],
    });
    const zcode = discovery.agents.find((a) => a.id === 'zcode-test');
    assert.ok(zcode, 'custom agent must appear in discovery results');
    assert.ok(Array.isArray(zcode.availableModels), 'availableModels must be populated');
    assert.equal(
      zcode.availableModels[0].id,
      'GLM-5.3-Flash',
      'defaultModel must be prepended when upstream /models omits it'
    );
    assert.ok(zcode.availableModels.some((m) => m.id === 'glm-4.5'));

    // Official anthropic.com URL must be skipped by proxy prober
    const officialSkipped = await probeClaudeProxyModels('https://api.anthropic.com', 'sk-ant-test', true);
    assert.deepEqual(officialSkipped, []);

    // Custom proxy URL must probe /v1/models, cache, and bust on forceRefresh
    const firstProbe = await probeClaudeProxyModels(baseUrl, 'sk-proxy-token', true);
    assert.ok(firstProbe.some((m) => m.id === 'claude-sonnet-4-5'));
    const hitsAfterFirst = proxyHits;
    const cachedProbe = await probeClaudeProxyModels(baseUrl, 'sk-proxy-token', false);
    assert.equal(proxyHits, hitsAfterFirst, 'second non-refresh call must hit cache');
    assert.equal(cachedProbe.length, firstProbe.length);
    await probeClaudeProxyModels(baseUrl, 'sk-proxy-token', true);
    assert.ok(proxyHits > hitsAfterFirst, 'forceRefresh=true must bypass Claude proxy model cache');
  } finally {
    proxyServer.closeAllConnections?.();
    await new Promise((resolve) => proxyServer.close(resolve));
  }
});
