import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const WORKSPACE_ROOT = process.cwd();
const AGENT_CORE_ENTRY = path.resolve(WORKSPACE_ROOT, 'packages/agent-core/src/index.ts');
const AGENT_CORE_TSCONFIG = path.resolve(WORKSPACE_ROOT, 'packages/agent-core/tsconfig.json');

const bundleTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-agent-core-bundle-'));
const bundleOutFile = path.join(bundleTmpDir, 'agent-core.mjs');

await esbuild.build({
  entryPoints: [AGENT_CORE_ENTRY],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  tsconfig: AGENT_CORE_TSCONFIG,
  outfile: bundleOutFile,
  banner: {
    js: "import { createRequire as __synapseCreateRequire } from 'module'; const require = __synapseCreateRequire(import.meta.url);",
  },
});

const core = await import(pathToFileURL(bundleOutFile).href);

test.after(() => {
  try {
    fs.rmSync(bundleTmpDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup errors
  }
});

function makeTempWorkspace(prefix = 'synapse-ws-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function defaultPrivacyConfig() {
  return {
    enabled: true,
    blockedFolders: ['Private', 'Secrets', 'Diary'],
    redactSecrets: true,
  };
}

/* ==========================================================================
   1. NodeFsWorkspaceAdapter Tests
   ========================================================================== */

test('NodeFsWorkspaceAdapter: workspaceId, markdown listing, binary/text IO, traversal guard', async () => {
  const ws = makeTempWorkspace();
  try {
    const adapter = new core.NodeFsWorkspaceAdapter(ws.dir);
    const adapter2 = new core.NodeFsWorkspaceAdapter(`${ws.dir}${path.sep}`);

    assert.equal(adapter.getWorkspaceId().length, 12);
    assert.equal(adapter.getWorkspaceId(), adapter2.getWorkspaceId());
    assert.equal(adapter.getBasePath(), path.resolve(ws.dir));

    // Create markdown files and skipped system directories
    await adapter.writeText('Notes/Alpha.md', '# Alpha\nHello world');
    await adapter.writeText('Root.md', '# Root');
    fs.mkdirSync(path.join(ws.dir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(ws.dir, '.git', 'ignored.md'), 'skip');
    fs.mkdirSync(path.join(ws.dir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(ws.dir, 'node_modules', 'pkg', 'README.md'), 'skip');
    fs.mkdirSync(path.join(ws.dir, '.obsidian'), { recursive: true });
    fs.writeFileSync(path.join(ws.dir, '.obsidian', 'internal.md'), 'skip');
    fs.mkdirSync(path.join(ws.dir, '.trash'), { recursive: true });
    fs.writeFileSync(path.join(ws.dir, '.trash', 'deleted.md'), 'skip');

    const listed = await adapter.listMarkdownFiles();
    assert.deepEqual(
      listed.map((f) => f.path),
      ['Notes/Alpha.md', 'Root.md']
    );
    assert.equal(listed[0].basename, 'Alpha');
    assert.equal(listed[0].extension, 'md');
    assert.ok(listed[0].size > 0);

    // Binary write & read
    const bytes = new Uint8Array([1, 2, 3, 255]);
    await adapter.writeBinary('Assets/bin/sample.bin', bytes);
    assert.equal(await adapter.exists('Assets/bin/sample.bin'), true);
    const readBack = await adapter.readBinary('Assets/bin/sample.bin');
    assert.deepEqual(Array.from(readBack), [1, 2, 3, 255]);

    await adapter.deleteFile('Assets/bin/sample.bin');
    assert.equal(await adapter.exists('Assets/bin/sample.bin'), false);

    // Non-existent in-bounds file returns null
    assert.equal(await adapter.getFileByPath('Notes/Missing.md'), null);

    // Strict path-traversal guard
    for (const malicious of ['../outside.md', 'Notes/../../outside.md', '/etc/passwd', 'bad\0file.md']) {
      await assert.rejects(() => adapter.getFileByPath(malicious), /denied|rejected|null byte/i);
      await assert.rejects(() => adapter.readText(malicious), /denied|rejected|null byte/i);
      await assert.rejects(() => adapter.writeText(malicious, 'nope'), /denied|rejected|null byte/i);
      await assert.rejects(() => adapter.deleteFile(malicious), /denied|rejected|null byte/i);
    }
  } finally {
    ws.cleanup();
  }
});

test('NodeFsWorkspaceAdapter: 1-hop wikilink & frontmatter resolution + frontmatter mutation', async () => {
  const ws = makeTempWorkspace();
  try {
    const adapter = new core.NodeFsWorkspaceAdapter(ws.dir);

    await adapter.writeText(
      'Hub.md',
      [
        '---',
        'title: Hub Note',
        'related:',
        '  - "[[FrontmatterTarget]]"',
        '  - Sub/ExactTarget.md',
        'count: 2',
        'active: true',
        '---',
        '',
        '# Hub',
        'Links: [[Hub]] [[Alpha|Custom Alias]] [[Beta#Section 2]] [[alpha]] [[MissingNote]]',
        '',
        'Preserved body line.',
      ].join('\n')
    );
    await adapter.writeText('Notes/Alpha.md', '# Alpha');
    await adapter.writeText('Notes/Beta.md', '# Beta');
    await adapter.writeText('Notes/FrontmatterTarget.md', '# FM Target');
    await adapter.writeText('Sub/ExactTarget.md', '# Exact Target');

    const links = await adapter.resolveOneHopLinks('Hub.md', 6);
    const paths = links.map((f) => f.path);
    // Excludes self (Hub.md), deduplicates case-insensitive [[alpha]], resolves alias/heading/frontmatter
    assert.ok(!paths.includes('Hub.md'));
    assert.deepEqual(
      paths.sort(),
      ['Notes/Alpha.md', 'Notes/Beta.md', 'Notes/FrontmatterTarget.md', 'Sub/ExactTarget.md'].sort()
    );

    // Max links cap respected
    const capped = await adapter.resolveOneHopLinks('Hub.md', 2);
    assert.equal(capped.length, 2);

    // updateFrontmatter preserves body and updates scalar/boolean/number/array cleanly
    await adapter.updateFrontmatter('Hub.md', (fm) => {
      assert.equal(fm.title, 'Hub Note');
      assert.equal(fm.count, 2);
      assert.equal(fm.active, true);
      fm.synapse = 'pin';
      fm.count = 42;
      fm.active = false;
      fm.tags = ['architecture', 'core'];
    });

    const updated = await adapter.readText('Hub.md');
    assert.ok(updated.includes('synapse: pin'));
    assert.ok(updated.includes('count: 42'));
    assert.ok(updated.includes('active: false'));
    assert.ok(updated.includes('  - architecture'));
    assert.ok(updated.includes('  - core'));
    assert.ok(updated.includes('Preserved body line.'));
  } finally {
    ws.cleanup();
  }
});

/* ==========================================================================
   2. NodeHttpAdapter, Notifier, PrivacyGuard, MemoryCompiler, LocalSearchIndex
   ========================================================================== */

test('NodeHttpAdapter & NotifierAdapter & PrivacyGuard + MemoryCompiler + LocalSearchIndex', async () => {
  const ws = makeTempWorkspace();
  const server = http.createServer((req, res) => {
    if (req.url === '/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }, 400);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ method: req.method, path: req.url }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const httpAdapter = new core.NodeHttpAdapter();
    const okResp = await httpAdapter.request({
      url: `http://127.0.0.1:${port}/ping`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
      timeoutMs: 2000,
    });
    assert.equal(okResp.status, 200);
    assert.equal(okResp.json.method, 'POST');

    await assert.rejects(() =>
      httpAdapter.request({
        url: `http://127.0.0.1:${port}/slow`,
        timeoutMs: 60,
      })
    );

    const receivedNotices = [];
    const notifier = new core.CallbackNotifierAdapter((p) => {
      receivedNotices.push(p);
    });
    const notifyRes = await core.dispatchTaskDoneNotification({
      notifier,
      workspaceId: 'ws-test',
      settings: { notifyOnComplete: true, notifyDesktop: 'off', notifySound: false },
      t: (k, v) => `${k}:${v?.title || ''}`,
      title: 'Build Plan',
      durationMs: 3200,
      preview: 'All checks passed',
    });
    assert.equal(notifyRes.noticeShown, true);
    assert.equal(receivedNotices.length, 1);
    assert.equal(receivedNotices[0].level, 'success');

    // Privacy + MemoryCompiler + LocalSearchIndex
    const adapter = new core.NodeFsWorkspaceAdapter(ws.dir);
    const privacy = new core.PrivacyGuard(adapter, defaultPrivacyConfig);

    await adapter.writeText('Public/Architecture.md', '# Architecture\nHybrid BM25 search engine design');
    await adapter.writeText('Private/Secret.md', '# Secret\nsuper-confidential-xyz');
    await adapter.writeText('TaggedPrivate.md', '---\nsynapse: pin\ntags:\n  - private\n---\nclassified-pinned-omega');
    await adapter.writeText('CLAUDE.md', '# User Custom Rules\nKeep my manual instructions intact.\n');

    assert.equal(privacy.isPathBlocked('Private/Secret.md'), true);
    assert.equal(privacy.isPathBlocked('Public/Architecture.md'), false);
    const taggedFile = await adapter.getFileByPath('TaggedPrivate.md');
    assert.equal(privacy.isFileBlocked(taggedFile), true);
    assert.equal(
      privacy.sanitizeText('Token: sk-proj-abcdefghijklmnopqrstuvwxyz123456'),
      'Token: [REDACTED_SECRET]'
    );

    const compiler = new core.MemoryCompiler(
      adapter,
      () => ({ antigravity: true, claude: true, cursor: true, codex: true }),
      privacy
    );
    await compiler.setNotePinned('Public/Architecture.md', true);
    const compiled = await compiler.compile();
    assert.equal(compiled.included, 1);
    assert.equal(compiled.skippedPrivate, 1);
    assert.ok(compiled.totalBytes <= core.ANTIGRAVITY_RULE_BYTE_LIMIT);
    assert.ok(fs.existsSync(path.join(ws.dir, '.agents/rules/synapse-memory.md')));
    assert.ok(fs.existsSync(path.join(ws.dir, '.cursor/rules/synapse-memory.mdc')));
    const claudeMd = fs.readFileSync(path.join(ws.dir, 'CLAUDE.md'), 'utf-8');
    assert.ok(claudeMd.includes('Keep my manual instructions intact.'));
    assert.ok(claudeMd.includes('SYNAPSE_MEMORY_START'));
    assert.ok(!claudeMd.includes('classified-pinned-omega'));

    const searchIndex = new core.LocalSearchIndex(
      adapter,
      () => path.join(ws.dir, '_synapse_bridge', 'search_index.json'),
      privacy,
      () => ({ ...core.DEFAULT_SETTINGS, embeddingEnabled: false })
    );
    const syncStats = await searchIndex.rebuildOrSync(true);
    // Indexed Public/Architecture.md + generated CLAUDE.md & AGENTS.md; excluded Private/Secret.md, TaggedPrivate.md, and dot-dirs
    assert.equal(syncStats.total, 3);
    const hits = await searchIndex.search('BM25 search engine', 5);
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].path, 'Public/Architecture.md');
    assert.equal((await searchIndex.search('super-confidential-xyz', 5)).length, 0);
    assert.equal((await searchIndex.search('classified-pinned-omega', 5)).length, 0);
  } finally {
    server.close();
    ws.cleanup();
  }
});

/* ==========================================================================
   3. PlanOrchestrator Tests (Read-Only Gate, Reject = 0 Writes, Approve Runs)
   ========================================================================== */

test('PlanOrchestrator: pauses awaiting approval, reject writes 0 files, modify re-plans, approve executes', async () => {
  const ws = makeTempWorkspace();
  try {
    const adapter = new core.NodeFsWorkspaceAdapter(ws.dir);
    const privacy = new core.PrivacyGuard(adapter, defaultPrivacyConfig);
    const timeMachine = new core.TimeMachine(
      adapter,
      () => path.join(ws.dir, '_synapse_bridge', 'snapshots'),
      () => 30
    );

    await adapter.writeText('Spec.md', '# Original Spec\nDraft v1');

    const readyProposals = [];
    const statusHistory = [];
    let execCalled = 0;

    const orchestrator = new core.PlanOrchestrator({
      workspace: adapter,
      privacy,
      timeMachine,
      planRunner: async ({ goal, feedback }) => ({
        summary: feedback ? `Revised plan (${feedback}) for ${goal}` : `Initial plan for ${goal}`,
        steps: [
          {
            id: 's1',
            title: 'Update Spec.md',
            description: feedback ? `Apply revision: ${feedback}` : 'Finalize Spec v2',
            targetFiles: ['Spec.md'],
            operation: 'modify',
            estimatedRisk: 'low',
          },
        ],
        risks: ['Overwrites Spec.md'],
      }),
      executionRunner: async ({ workspace, proposal }) => {
        execCalled += 1;
        await workspace.writeText('Spec.md', `# Approved Spec\n${proposal.summary}`);
        return { summary: 'Applied Spec.md', modifiedFiles: ['Spec.md'] };
      },
      onPlanReady: (p) => {
        readyProposals.push(p);
      },
      onStatusChange: (p) => {
        statusHistory.push(p.status);
      },
    });

    // Reject path: must execute 0 file writes
    const planToReject = await orchestrator.startPlan({
      goal: 'Rewrite Spec.md',
      activeFile: 'Spec.md',
    });
    assert.equal(planToReject.status, 'pending_approval');
    assert.equal(readyProposals.length, 1);
    assert.equal(execCalled, 0);

    const rejectOutcome = await orchestrator.resolveApproval(planToReject.runId, {
      action: 'reject',
      feedback: 'Not ready yet',
    });
    assert.equal(rejectOutcome.executed, false);
    assert.equal(rejectOutcome.proposal.status, 'rejected');
    assert.equal(execCalled, 0);
    assert.equal(await adapter.readText('Spec.md'), '# Original Spec\nDraft v1');

    // Modify -> Approve path
    const planToApprove = await orchestrator.startPlan({
      goal: 'Upgrade Spec.md to v2',
      activeFile: 'Spec.md',
    });
    assert.equal(planToApprove.status, 'pending_approval');

    const modOutcome = await orchestrator.resolveApproval(planToApprove.runId, {
      action: 'modify',
      feedback: 'Include rollback note',
    });
    assert.equal(modOutcome.executed, false);
    assert.equal(modOutcome.proposal.status, 'pending_approval');
    assert.ok(modOutcome.proposal.summary.includes('Include rollback note'));
    assert.equal(execCalled, 0);
    assert.equal(await adapter.readText('Spec.md'), '# Original Spec\nDraft v1');

    const approveOutcome = await orchestrator.resolveApproval(planToApprove.runId, {
      action: 'approve',
    });
    assert.equal(approveOutcome.executed, true);
    assert.equal(approveOutcome.proposal.status, 'completed');
    assert.deepEqual(approveOutcome.modifiedFiles, ['Spec.md']);
    assert.equal(execCalled, 1);
    assert.ok((await adapter.readText('Spec.md')).includes('Approved Spec'));
    assert.ok(statusHistory.includes('approved'));
    assert.ok(statusHistory.includes('executing'));
    assert.ok(statusHistory.includes('completed'));
  } finally {
    ws.cleanup();
  }
});

/* ==========================================================================
   4. SwarmOrchestrator Tests (Concurrency <= 4, Write-File Mutex, Synthesis)
   ========================================================================== */

test('SwarmOrchestrator: write-file mutex rejects overlapping write scopes before starting workers', async () => {
  const ws = makeTempWorkspace();
  try {
    const adapter = new core.NodeFsWorkspaceAdapter(ws.dir);
    const swarm = new core.SwarmOrchestrator({ workspace: adapter });
    let workerStarted = 0;

    await assert.rejects(
      () =>
        swarm.run({
          prompt: 'Conflicting edits',
          subtasks: [
            {
              workerId: 'w1',
              role: 'Author A',
              objective: 'Edit shared doc',
              readFiles: [],
              writeFiles: ['Docs/Guide.md'],
            },
            {
              workerId: 'w2',
              role: 'Author B',
              objective: 'Also edit shared doc',
              readFiles: [],
              writeFiles: ['./docs/guide.md'],
            },
          ],
          workerRunner: async () => {
            workerStarted += 1;
            return { outputSummary: 'should not run' };
          },
        }),
      (err) => {
        assert.ok(err instanceof core.SwarmWriteConflictError);
        assert.equal(err.conflicts.length, 1);
        assert.deepEqual(err.conflicts[0].workers.sort(), ['w1', 'w2']);
        return true;
      }
    );
    assert.equal(workerStarted, 0);
  } finally {
    ws.cleanup();
  }
});

test('SwarmOrchestrator: enforces concurrency cap <= 4, emits worker updates, and synthesizes results', async () => {
  const ws = makeTempWorkspace();
  try {
    const adapter = new core.NodeFsWorkspaceAdapter(ws.dir);
    const swarm = new core.SwarmOrchestrator({ workspace: adapter });

    let activeCount = 0;
    let peakActive = 0;
    const transitions = new Map();

    const subtasks = Array.from({ length: 7 }, (_, i) => ({
      workerId: `worker-${i + 1}`,
      role: `Specialist ${i + 1}`,
      objective: `Write file ${i + 1}`,
      readFiles: [],
      writeFiles: [`Out/file-${i + 1}.md`],
    }));

    const state = await swarm.run({
      prompt: 'Generate 7 isolated files in parallel',
      maxConcurrency: 10, // must be clamped to 4
      subtasks,
      onWorkerUpdate: (u) => {
        const list = transitions.get(u.workerId) || [];
        list.push(u.status);
        transitions.set(u.workerId, list);
      },
      workerRunner: async ({ subtask, workspace, reportProgress }) => {
        activeCount += 1;
        peakActive = Math.max(peakActive, activeCount);
        reportProgress('Writing output');
        await new Promise((r) => setTimeout(r, 25));
        await workspace.writeText(subtask.writeFiles[0], `# ${subtask.workerId}`);
        activeCount -= 1;
        return { outputSummary: `Wrote ${subtask.writeFiles[0]}` };
      },
    });

    assert.equal(state.maxConcurrency, 4);
    assert.equal(state.status, 'completed');
    assert.ok(peakActive > 1 && peakActive <= 4, `Expected 1 < peakActive <= 4, got ${peakActive}`);
    assert.equal(state.workers.length, 7);
    assert.ok(state.workers.every((w) => w.status === 'completed'));
    assert.ok(state.synthesis && state.synthesis.includes('7/7 completed'));

    for (const task of subtasks) {
      const seq = transitions.get(task.workerId) || [];
      assert.equal(seq[0], 'queued');
      assert.ok(seq.includes('running'));
      assert.equal(seq[seq.length - 1], 'completed');
      assert.equal(await adapter.readText(task.writeFiles[0]), `# ${task.workerId}`);
    }

    // AbortSignal cancellation cleanly aborts remaining workers
    const abortCtrl = new AbortController();
    const abortedState = await swarm.run({
      prompt: 'Cancellable swarm',
      maxConcurrency: 1,
      signal: abortCtrl.signal,
      subtasks: [
        { workerId: 'a1', role: 'R1', objective: 'First', readFiles: [], writeFiles: ['Cancel/1.md'] },
        { workerId: 'a2', role: 'R2', objective: 'Second', readFiles: [], writeFiles: ['Cancel/2.md'] },
      ],
      workerRunner: async ({ subtask }) => {
        if (subtask.workerId === 'a1') {
          abortCtrl.abort();
        }
        return { outputSummary: 'done' };
      },
    });
    assert.equal(abortedState.status, 'aborted');
    assert.equal(abortedState.workers[1].status, 'aborted');
  } finally {
    ws.cleanup();
  }
});

/* ==========================================================================
   5. GoalOrchestrator Tests (Convergence, TimeMachine Rollback, Circuit-Breaker)
   ========================================================================== */

test('GoalOrchestrator: pre-write TimeMachine snapshot & rollback on failure, then converges', async () => {
  const ws = makeTempWorkspace();
  try {
    const adapter = new core.NodeFsWorkspaceAdapter(ws.dir);
    const timeMachine = new core.TimeMachine(
      adapter,
      () => path.join(ws.dir, '_synapse_bridge', 'snapshots'),
      () => 30
    );
    const goalOrch = new core.GoalOrchestrator({ workspace: adapter, timeMachine });

    await adapter.writeText('Report.md', '# Initial Safe Content');

    const observedRecords = [];
    const state = await goalOrch.run({
      goal: 'Produce verified Report.md with Ready status',
      maxIterations: 5,
      targetFiles: ['Report.md'],
      criteria: [
        { id: 'c1', label: 'Report exists', kind: 'file_exists', targetPath: 'Report.md' },
        { id: 'c2', label: 'Has FINAL badge', kind: 'contains_text', targetPath: 'Report.md', expected: 'STATUS: FINAL' },
        { id: 'c3', label: 'Has semver tag', kind: 'regex', targetPath: 'Report.md', expected: '^Version:\\s+\\d+\\.\\d+\\.\\d+$' },
        { id: 'c4', label: 'Shell check passes', kind: 'command', command: 'test -f Report.md' },
      ],
      onIteration: (rec) => {
        observedRecords.push(rec);
      },
      executor: async ({ iteration, remainingDefects, workspace }) => {
        if (iteration === 1) {
          // Corrupt Report.md AND create junk file, then throw -> must trigger TimeMachine rollback!
          await workspace.writeText('Report.md', '# CORRUPTED BROKEN WRITE');
          await workspace.writeText('Junk.md', 'should be rolled back');
          throw new Error('Simulated crash mid-write');
        }
        if (iteration === 2) {
          // Verify previous crash was cleanly rolled back!
          const restored = await workspace.readText('Report.md');
          assert.equal(restored, '# Initial Safe Content');
          assert.equal(await workspace.exists('Junk.md'), false);
          assert.ok(remainingDefects.some((d) => d.includes('Simulated crash mid-write')));

          // Partial progress: add STATUS: FINAL but miss semver
          await workspace.writeText('Report.md', '# Report\nSTATUS: FINAL\n');
          return { planSummary: 'Added STATUS: FINAL', modifiedFiles: ['Report.md'] };
        }
        // Iteration 3: address remaining defect and converge
        assert.ok(remainingDefects.some((d) => d.includes('Has semver tag')));
        await workspace.writeText('Report.md', '# Report\nSTATUS: FINAL\nVersion: 6.0.0\n');
        return { planSummary: 'Added Version 6.0.0', modifiedFiles: ['Report.md'] };
      },
    });

    assert.equal(state.converged, true);
    assert.equal(state.currentIteration, 3);
    assert.equal(observedRecords.length, 3);
    assert.equal(observedRecords[0].rolledBack, true);
    assert.equal(observedRecords[0].passed, false);
    assert.equal(observedRecords[1].passed, false);
    assert.equal(observedRecords[2].passed, true);
    assert.equal(observedRecords[2].converged, true);
    assert.ok((await adapter.readText('Report.md')).includes('Version: 6.0.0'));
  } finally {
    ws.cleanup();
  }
});

test('GoalOrchestrator: enforces strict maxIterations budget circuit-breaker', async () => {
  const ws = makeTempWorkspace();
  try {
    const adapter = new core.NodeFsWorkspaceAdapter(ws.dir);
    const timeMachine = new core.TimeMachine(
      adapter,
      () => path.join(ws.dir, '_synapse_bridge', 'snapshots'),
      () => 30
    );
    const goalOrch = new core.GoalOrchestrator({ workspace: adapter, timeMachine });

    let runs = 0;
    const state = await goalOrch.run({
      goal: 'Impossible criterion test',
      maxIterations: 3,
      criteria: [
        {
          id: 'never',
          label: 'Always fails',
          kind: 'custom',
        },
      ],
      customVerifier: async () => ({ passed: false, detail: 'Still unsatisfied' }),
      executor: async ({ iteration }) => {
        runs += 1;
        return { planSummary: `Attempt ${iteration}`, modifiedFiles: [] };
      },
    });

    assert.equal(runs, 3);
    assert.equal(state.converged, false);
    assert.equal(state.currentIteration, 3);
    assert.equal(state.iterations.length, 3);
    assert.ok(state.finalSummary && state.finalSummary.includes('maxIterations (3)'));
  } finally {
    ws.cleanup();
  }
});

/* ==========================================================================
   Swarm v2: DAG Dependencies, Shared Blackboard, Cycle Guard & Git Worktree
   ========================================================================== */

test('SwarmOrchestrator v2: DAG topological scheduling, upstream handoff & shared blackboard', async () => {
  const ws = makeTempWorkspace('synapse-swarm-dag-');
  try {
    const adapter = new core.NodeFsWorkspaceAdapter(ws.dir);
    const orch = new core.SwarmOrchestrator({ workspace: adapter });
    const startOrder = [];
    const seenDeps = {};
    const seenBoardCounts = {};

    const state = await orch.run({
      prompt: 'Build and verify feature',
      strategy: 'decompose',
      maxConcurrency: 3,
      subtasks: [
        {
          workerId: 'w_research',
          role: 'Researcher',
          objective: 'Analyze architecture',
          readFiles: [],
          writeFiles: ['docs/research.md'],
          engineMode: 'agy',
        },
        {
          workerId: 'w_impl',
          role: 'Implementer',
          objective: 'Implement changes',
          readFiles: ['docs/research.md'],
          writeFiles: ['src/feature.ts'],
          dependsOn: ['w_research'],
          engineMode: 'claude',
        },
        {
          workerId: 'w_review',
          role: 'Reviewer',
          objective: 'Review implementation',
          readFiles: ['src/feature.ts'],
          writeFiles: ['docs/review.md'],
          dependsOn: ['w_impl'],
          engineMode: 'codex',
        },
      ],
      workerRunner: async ({ subtask, dependencyOutputs, sharedNotes }) => {
        startOrder.push(subtask.workerId);
        seenDeps[subtask.workerId] = { ...dependencyOutputs };
        seenBoardCounts[subtask.workerId] = sharedNotes.length;
        return {
          outputSummary: `Done ${subtask.workerId}`,
          rawOutput: `OUTPUT_${subtask.workerId}`,
          sharedNote: `NOTE_${subtask.workerId}`,
        };
      },
    });

    assert.equal(state.status, 'completed');
    assert.equal(state.strategy, 'decompose');
    assert.deepEqual(startOrder, ['w_research', 'w_impl', 'w_review']);
    assert.equal(seenDeps.w_impl.w_research, 'OUTPUT_w_research');
    assert.equal(seenDeps.w_review.w_impl, 'OUTPUT_w_impl');
    assert.equal(seenBoardCounts.w_research, 0);
    assert.equal(seenBoardCounts.w_impl, 1);
    assert.equal(seenBoardCounts.w_review, 2);
    assert.equal(state.sharedNotes?.length, 3);
    assert.ok(state.workers.every((w) => typeof w.durationMs === 'number'));
  } finally {
    ws.cleanup();
  }
});

test('SwarmOrchestrator v2: rejects DAG cycles and marks downstream blocked on upstream failure', async () => {
  const ws = makeTempWorkspace('synapse-swarm-cycle-');
  try {
    const adapter = new core.NodeFsWorkspaceAdapter(ws.dir);
    const orch = new core.SwarmOrchestrator({ workspace: adapter });

    await assert.rejects(
      () =>
        orch.run({
          prompt: 'Cyclic swarm',
          subtasks: [
            { workerId: 'a', role: 'A', objective: 'A', readFiles: [], writeFiles: [], dependsOn: ['b'] },
            { workerId: 'b', role: 'B', objective: 'B', readFiles: [], writeFiles: [], dependsOn: ['a'] },
          ],
          workerRunner: async () => ({ outputSummary: 'never' }),
        }),
      (err) => err.name === 'SwarmDagCycleError'
    );

    const ran = [];
    const state = await orch.run({
      prompt: 'Upstream fail propagation',
      subtasks: [
        { workerId: 'up', role: 'Upstream', objective: 'Fail', readFiles: [], writeFiles: [] },
        {
          workerId: 'down',
          role: 'Downstream',
          objective: 'Should be blocked',
          readFiles: [],
          writeFiles: [],
          dependsOn: ['up'],
        },
      ],
      workerRunner: async ({ subtask }) => {
        ran.push(subtask.workerId);
        if (subtask.workerId === 'up') throw new Error('Simulated upstream failure');
        return { outputSummary: 'ok' };
      },
    });

    assert.deepEqual(ran, ['up']);
    assert.equal(state.status, 'failed');
    const down = state.workers.find((w) => w.workerId === 'down');
    assert.equal(down?.status, 'blocked');
    assert.ok(down?.error?.includes('up'));
  } finally {
    ws.cleanup();
  }
});

test('GitWorktreeManager: creates isolated worktree, collects edits with privacy filter, and cleans up', async () => {
  const { execFileSync } = await import('node:child_process');
  const ws = makeTempWorkspace('synapse-git-wt-');
  try {
    execFileSync('git', ['init'], { cwd: ws.dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@synapse.local'], { cwd: ws.dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Synapse Test'], { cwd: ws.dir, stdio: 'ignore' });
    fs.writeFileSync(path.join(ws.dir, 'README.md'), '# Original\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: ws.dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: ws.dir, stdio: 'ignore' });

    assert.equal(await core.isGitRepoWithHead(ws.dir), true);
    const handle = await core.createWorkerWorktree({
      repoRoot: ws.dir,
      runId: 'run_wt_test',
      workerId: 'worker_1',
    });

    assert.ok(fs.existsSync(handle.worktreePath));
    // Modify tracked file, add a new file, and add a blocked private file inside the isolated worktree
    fs.writeFileSync(path.join(handle.worktreePath, 'README.md'), '# Modified in worktree\n', 'utf8');
    fs.mkdirSync(path.join(handle.worktreePath, 'Private'), { recursive: true });
    fs.writeFileSync(path.join(handle.worktreePath, 'Private', 'secret.md'), 'top secret', 'utf8');
    fs.writeFileSync(path.join(handle.worktreePath, 'new-note.md'), '# Created\n', 'utf8');

    const edits = await core.collectWorktreeEdits({
      worktreePath: handle.worktreePath,
      isPathBlocked: (rel) => rel.startsWith('Private/'),
    });

    const editPaths = edits.map((e) => e.path).sort();
    assert.deepEqual(editPaths, ['README.md', 'new-note.md']);
    assert.equal(
      edits.find((e) => e.path === 'README.md')?.content,
      '# Modified in worktree\n'
    );
    // Main repo working tree remains completely untouched
    assert.equal(fs.readFileSync(path.join(ws.dir, 'README.md'), 'utf8'), '# Original\n');

    await core.removeWorkerWorktree(handle.repoRoot, handle.worktreePath);
    assert.equal(fs.existsSync(handle.worktreePath), false);
  } finally {
    ws.cleanup();
  }
});

test('discoverLocalAgents: probes local AI agents and merges custom CLI/API specs', async () => {
  const result = await core.discoverLocalAgents({
    settings: {
      ...core.DEFAULT_SETTINGS,
      apiKey: 'sk-test-openai-123456',
      apiProviderConfigs: {
        custom: {
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-test-openai-123456',
          model: 'gpt-4.1',
        },
        deepseek: {
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'sk-ds-123456',
          model: 'deepseek-reasoner',
        },
      },
    },
    customAgents: [
      {
        id: 'my-node-agent',
        name: 'Custom Node Agent',
        vendor: 'Local',
        accentColor: '#10b981',
        driver: 'generic-cli',
        binaryPath: process.execPath,
        cliArgsTemplate: ['-e', 'console.log("{prompt}")'],
        specialtyTags: ['测试', '自定义'],
      },
    ],
  });

  assert.ok(result.scannedAt);
  assert.ok(Array.isArray(result.agents));
  assert.ok(result.readyCount >= 1);

  const custom = result.agents.find((a) => a.id === 'my-node-agent');
  assert.ok(custom, 'custom agent should be included');
  assert.equal(custom.tier, 'cli-ready');
  assert.equal(custom.runnable, true);
  assert.equal(custom.isCustom, true);

  const gpt = result.agents.find((a) => a.id === 'gpt');
  assert.ok(gpt, 'GPT agent should be discovered via OpenAI API provider');
  assert.equal(gpt.runnable, true);

  const deepseek = result.agents.find((a) => a.id === 'deepseek');
  assert.ok(deepseek, 'DeepSeek agent should be discovered');
  assert.equal(deepseek.runnable, true);
});

/* ==========================================================================
   9. OpenAI API Tool Loop: max_tokens/finish_reason, EmptyModelResponseError,
      Short Transition Auto-Nudge, and Managed Background Process Reclamation
   ========================================================================== */

test('openai-api: sends explicit max_tokens, handles finish_reason=length, retries empty summary and throws EmptyModelResponseError', async () => {
  const ws = makeTempWorkspace();
  const capturedPayloads = [];
  let mode = 'always_empty';

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      capturedPayloads.push(parsed);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (mode === 'always_empty') {
        if (capturedPayloads.length === 1) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: { role: 'assistant', reasoning_content: 'deep thought...', content: '' },
                  finish_reason: 'length',
                },
              ],
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { role: 'assistant', content: '' },
                finish_reason: 'stop',
              },
            ],
          })
        );
        return;
      }
      // mode === 'recover_on_summary_retry'
      if (capturedPayloads.length === 1) {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { role: 'assistant', content: '' },
                finish_reason: 'stop',
              },
            ],
          })
        );
        return;
      }
      res.end(
        JSON.stringify({
          choices: [
            {
              message: { role: 'assistant', content: '### 核心结论\n- 强制总结重试成功恢复正文输出。' },
              finish_reason: 'stop',
            },
          ],
        })
      );
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const baseSettings = {
      ...core.DEFAULT_SETTINGS,
      apiProvider: 'custom',
      apiBaseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-unit-test-key',
      apiModel: 'xing4.1-preview',
    };

    // Case A: length truncation + empty retry still empty => MUST throw EmptyModelResponseError (never '(Empty response)')
    await assert.rejects(
      () =>
        core.runOpenAiApiEngine({
          prompt: '执行采集并总结',
          contextBlock: 'Worker preamble',
          history: [],
          cwd: ws.dir,
          settings: baseSettings,
          allowTools: true,
          extraEnv: {
            VELOSWARM_RUN_ID: 'run_empty_test',
            VELOSWARM_WORKER_ID: 'wrk_empty_1',
            VELOSWARM_ROLE_KIND: 'execute_ops',
          },
        }).promise,
      (err) => err instanceof core.EmptyModelResponseError || err?.name === 'EmptyModelResponseError'
    );

    assert.ok(capturedPayloads.length >= 3, 'Should do initial + length continuation + forced summary retry');
    assert.ok(
      capturedPayloads.every((p) => typeof p.max_tokens === 'number' && p.max_tokens >= 8192),
      'Every request payload must explicitly specify max_tokens'
    );
    const lastRetryPayload = capturedPayloads[capturedPayloads.length - 1];
    assert.equal(lastRetryPayload.tools, undefined, 'Forced summary retry must omit tools');
    assert.equal(lastRetryPayload.tool_choice, undefined, 'Forced summary retry must omit tool_choice');

    // Case B: empty initial reply recovers cleanly on forced summary retry
    capturedPayloads.length = 0;
    mode = 'recover_on_summary_retry';
    const okRes = await core.runOpenAiApiEngine({
      prompt: '总结工具执行状态',
      contextBlock: 'Worker preamble',
      history: [],
      cwd: ws.dir,
      settings: baseSettings,
      allowTools: true,
      extraEnv: {
        VELOSWARM_RUN_ID: 'run_recover_test',
        VELOSWARM_WORKER_ID: 'wrk_recover_1',
        VELOSWARM_ROLE_KIND: 'execute_ops',
      },
    }).promise;
    assert.ok(okRes.reply.includes('强制总结重试成功恢复正文输出'));
    assert.equal(capturedPayloads.length, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    ws.cleanup();
  }
});

test('openai-api: auto-nudges execute_ops worker when outputting short transition plan text after tool failure/timeout', async () => {
  const ws = makeTempWorkspace();
  let reqIdx = 0;

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      reqIdx += 1;
      const parsed = JSON.parse(body || '{}');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (reqIdx === 1) {
        // Round 1: invoke a failing command (non-zero exit)
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'tc_fail_1',
                      type: 'function',
                      function: {
                        name: 'run_command',
                        arguments: JSON.stringify({ command: 'exit 1', summary: 'simulate failing cmd' }),
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })
        );
        return;
      }
      if (reqIdx === 2) {
        // Round 2: worker outputs only a short transitional plan without calling a tool (Worker-4 bug!)
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '工具超时 45 秒而脚本需长时间运行，改为后台执行后轮询。',
                },
                finish_reason: 'stop',
              },
            ],
          })
        );
        return;
      }
      if (reqIdx === 3) {
        // Round 3: verify nudge message was injected, now worker actually calls write_file!
        const hasNudge = (parsed.messages || []).some(
          (m) => m.role === 'user' && String(m.content || '').includes('系统自动续推')
        );
        assert.ok(hasNudge, 'Expected automatic nudge message after short transition text');
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'tc_write_2',
                      type: 'function',
                      function: {
                        name: 'write_file',
                        arguments: JSON.stringify({
                          path: 'output/result.jsonl',
                          content: '{"id":"CVE-2026-0001","ok":true}\n',
                        }),
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })
        );
        return;
      }
      // Round 4: complete real report
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '### 核心结论\n- 已按续推提示完成实际采集与落盘，生成 `output/result.jsonl`。',
              },
              finish_reason: 'stop',
            },
          ],
        })
      );
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const res = await core.runOpenAiApiEngine({
      prompt: '运行采集并落盘 output/result.jsonl',
      contextBlock: 'Worker preamble',
      history: [],
      cwd: ws.dir,
      settings: {
        ...core.DEFAULT_SETTINGS,
        apiProvider: 'custom',
        apiBaseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-unit-test-key',
        apiModel: 'xing4.1-preview',
      },
      allowTools: true,
      extraEnv: {
        VELOSWARM_RUN_ID: 'run_nudge_test',
        VELOSWARM_WORKER_ID: 'wrk_nudge_1',
        VELOSWARM_ROLE_KIND: 'execute_ops',
      },
    }).promise;

    assert.equal(reqIdx, 4, 'Should complete 4 rounds including auto-nudge recovery');
    assert.ok(res.reply.includes('output/result.jsonl'));
    assert.equal(fs.existsSync(path.join(ws.dir, 'output/result.jsonl')), true);
    assert.ok(res.runtimeReceipt, 'Should attach objective runtimeReceipt');
    assert.equal(res.runtimeReceipt.toolCalls, 2);
    assert.equal(res.runtimeReceipt.failedCmds, 1);
    assert.ok(
      res.runtimeReceipt.writtenFiles.some((f) => f.path === 'output/result.jsonl' && f.bytes > 10 && f.exists),
      'runtimeReceipt should report real written file bytes on disk'
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    ws.cleanup();
  }
});

test('bg-process-manager: start/check/stop managed background jobs and cleanupRunBackgroundJobs kills grandchild process group with zero orphans', async () => {
  const ws = makeTempWorkspace();
  const runId = 'fleet_bg_cleanup_unit_01';
  const pidFile = path.join(ws.dir, 'grandchild.pid');

  try {
    // 1. Short-lived background job completes cleanly via checkBackgroundCommand
    const shortJob = core.startBackgroundCommand({
      command: 'echo "bg-hello"; sleep 0.2; echo "bg-done"',
      summary: 'short bg job',
      cwd: ws.dir,
      env: process.env,
      runId,
      workerId: 'wrk_bg_1',
    });
    assert.equal(shortJob.ok, true);
    assert.ok(shortJob.pid > 0);
    const checked = await core.checkBackgroundCommand({ jobId: shortJob.jobId, waitSec: 5, tailLines: 20 });
    assert.equal(checked.ok, true);
    assert.equal(checked.running, false);
    assert.equal(checked.exitCode, 0);
    assert.ok(String(checked.tailStdout || '').includes('bg-done'));

    // 2. Long-running background job spawning a grandchild process; verify cleanupRunBackgroundJobs kills ENTIRE process group
    const longJob = core.startBackgroundCommand({
      command: `sleep 60 & echo $! > "${pidFile}"; wait`,
      summary: 'long bg job with grandchild',
      cwd: ws.dir,
      env: process.env,
      runId,
      workerId: 'wrk_bg_2',
    });
    assert.ok(longJob.pid > 0);

    // Wait briefly until grandchild PID file is written
    for (let i = 0; i < 30; i += 1) {
      if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim()) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(grandchildPid > 0, 'Grandchild PID should be recorded');
    assert.equal(core.isProcessAlive(grandchildPid), true, 'Grandchild should be alive before cleanup');

    // Run cleanup for the Fleet Run
    const cleanedCount = core.cleanupRunBackgroundJobs(runId);
    assert.ok(cleanedCount >= 1, 'Should clean up running background job for the run');

    // Poll briefly for OS to reap SIGTERM'd process group
    let aliveAfter = true;
    for (let i = 0; i < 30; i += 1) {
      aliveAfter = core.isProcessAlive(grandchildPid) || core.isProcessAlive(longJob.pid);
      if (!aliveAfter) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.equal(aliveAfter, false, 'Both background shell and grandchild process must be terminated (zero orphans)');
    assert.equal(core.listRunBackgroundJobs(runId).filter((j) => j.running).length, 0);
  } finally {
    core.cleanupRunBackgroundJobs(runId);
    ws.cleanup();
  }
});

/* ==========================================================================
   Velo Runtime: Capability Detection, Sandbox Manager, Desktop Driver
   ========================================================================== */

test('velo-runtime: detectRuntimeCapabilities gracefully degrades when no cua/cua-driver found', async () => {
  const capabilities = await core.detectRuntimeCapabilities({
    execRunner: {
      exec: async () => ({ ok: false, stdout: '', stderr: 'not found', exitCode: 1 }),
    },
    bundledRuntimeDir: '/nonexistent/path',
    cacheTtlMs: 0,
    cuaBin: null,
    cuaDriverBin: null,
  });

  assert.equal(capabilities.desktopDriver, false);
  assert.equal(capabilities.cuaCli, false);
  assert.equal(capabilities.cuaDriver, false);
  assert.equal(capabilities.sandbox, false);
  assert.equal(capabilities.permissionMode, 'none');
  assert.ok(capabilities.detectedAt);
});

test('velo-runtime: detectRuntimeCapabilities detects available cua and cua-driver', async () => {
  core.clearRuntimeCapabilitiesCache();
  const capabilities = await core.detectRuntimeCapabilities({
    execRunner: {
      exec: async (command) => {
        if (command.includes('--version')) {
          return { ok: true, stdout: 'cua-driver v0.73.7\n', stderr: '', exitCode: 0 };
        }
        return { ok: true, stdout: '', stderr: '', exitCode: 0 };
      },
    },
    bundledRuntimeDir: '/tmp/fake-runtime',
    cacheTtlMs: 0,
    cuaBin: '/fake/cua',
    cuaDriverBin: '/fake/cua-driver',
  });

  assert.equal(capabilities.desktopDriver, true);
  assert.equal(capabilities.cuaDriver, true);
  assert.equal(capabilities.cuaCli, true);
  assert.equal(capabilities.sandbox, true);
  assert.equal(capabilities.permissionMode, 'bounded');
  assert.ok(capabilities.desktopDriverVersion?.includes('0.73.7'));
});

test('velo-runtime: VeloSandboxManager create/exec/timeout/idempotent cleanup with real CLI commands', async () => {
  const execCalls = [];
  const mockExec = {
    exec: async (command, opts) => {
      execCalls.push({ command, timeoutMs: opts?.timeoutMs });
      if (command.includes('timeout_test')) {
        return { ok: false, stdout: '', stderr: 'timed out', exitCode: 124 };
      }
      return { ok: true, stdout: 'hello from sandbox', stderr: '', exitCode: 0 };
    },
  };

  const manager = new core.VeloSandboxManager({ execRunner: mockExec, cuaBin: '/fake/cua' });

  const created = await manager.createWorkerSandbox({ runId: 'run_1', workerId: 'wrk_1' });
  assert.equal(created.ok, true);
  assert.ok(created.sandboxId);
  // Assert real CLI command: cua sb create <image> --name <id> --runtime runc
  const createCall = execCalls.find((c) => c.command.includes('sb create'));
  assert.ok(createCall, 'Should call sb create');
  assert.ok(createCall.command.includes('--name'), 'sb create must include --name');
  assert.ok(createCall.command.includes('--runtime runc'), 'sb create must include --runtime runc');
  assert.ok(createCall.command.includes('alpine:latest'), 'sb create should default to alpine:latest');

  const execResult = await manager.execInSandbox({
    sandboxId: created.sandboxId,
    command: 'echo hello',
    timeoutSec: 10,
  });
  assert.equal(execResult.ok, true);
  assert.equal(execResult.stdout, 'hello from sandbox');
  // Assert real CLI command: cua sb exec <id> -- sh -lc "<cmd>"
  const execCall = execCalls.find((c) => c.command.includes('sb exec'));
  assert.ok(execCall, 'Should call sb exec');
  assert.ok(execCall.command.includes('-- sh -lc'), 'sb exec must use -- sh -lc');
  assert.ok(execCall.command.includes('echo hello'), 'sb exec must contain the command');

  const timeoutResult = await manager.execInSandbox({
    sandboxId: created.sandboxId,
    command: 'timeout_test',
    timeoutSec: 5,
  });
  assert.equal(timeoutResult.exitCode, 124);

  const destroyed = await manager.destroyWorkerSandboxes('wrk_1');
  assert.ok(destroyed >= 1);
  // Assert real CLI command: cua sb rm -f <id>
  const rmCall = execCalls.find((c) => c.command.includes('sb rm -f'));
  assert.ok(rmCall, 'Should call sb rm -f');
  assert.ok(rmCall.command.includes(created.sandboxId), 'sb rm -f must include sandboxId');

  const destroyedAgain = await manager.destroyWorkerSandboxes('wrk_1');
  assert.equal(destroyedAgain, 0);

  const listAfter = manager.listSandboxes();
  assert.equal(listAfter.length, 0);
});

test('velo-runtime: VeloSandboxManager destroyRunSandboxes and destroyAllSandboxes with real rm -f', async () => {
  const execCalls = [];
  const manager = new core.VeloSandboxManager({
    execRunner: {
      exec: async (command) => {
        execCalls.push(command);
        return { ok: true, stdout: '', stderr: '', exitCode: 0 };
      },
    },
    cuaBin: '/fake/cua',
  });

  await manager.createWorkerSandbox({ runId: 'run_a', workerId: 'wrk_a1' });
  await manager.createWorkerSandbox({ runId: 'run_a', workerId: 'wrk_a2' });
  await manager.createWorkerSandbox({ runId: 'run_b', workerId: 'wrk_b1' });

  assert.equal(manager.listSandboxes().length, 3);

  const destroyedRun = await manager.destroyRunSandboxes('run_a');
  assert.equal(destroyedRun, 2);
  assert.equal(manager.listSandboxes().length, 1);
  // Assert sb rm -f was called for each destroyed sandbox
  const rmCalls = execCalls.filter((c) => c.includes('sb rm -f'));
  assert.equal(rmCalls.length, 2, 'Should call sb rm -f twice for run_a');

  const destroyedAll = await manager.destroyAllSandboxes();
  assert.equal(destroyedAll, 1);
  assert.equal(manager.listSandboxes().length, 0);
  assert.equal(execCalls.filter((c) => c.includes('sb rm -f')).length, 3, 'Should call sb rm -f three times total');
});

test('velo-runtime: VeloDesktopDriverClient enforces bounded permission mode', async () => {
  const driver = new core.VeloDesktopDriverClient({
    execRunner: {
      exec: async (command, opts) => {
        assert.equal(opts?.env?.CUA_DRIVER_PERMISSION_MODE, 'bounded');
        return { ok: true, stdout: '{"ok":true}', stderr: '', exitCode: 0 };
      },
    },
    bundledRuntimeDir: '/tmp/fake-runtime',
  });

  assert.equal(driver.permissionMode, 'bounded');

  const result = await driver.call('screenshot', {});
  assert.equal(result.ok, true);
  assert.equal(result.stdout, '{"ok":true}');
});

test('velo-runtime: VeloDesktopDriverClient degrades when driver not available', async () => {
  const driver = new core.VeloDesktopDriverClient({
    execRunner: { exec: async () => ({ ok: true, stdout: '', stderr: '', exitCode: 0 }) },
    bundledRuntimeDir: '/nonexistent/path',
    driverBin: null,
  });

  assert.equal(driver.isAvailable, false);
  assert.equal(driver.permissionMode, 'none');

  const result = await driver.call('click', { x: 100, y: 200 });
  assert.equal(result.ok, false);
  assert.ok(result.error?.includes('not available'));
});

test('openai-api: injects sandbox_exec/sandbox_screenshot/desktop_action tools when extraEnv flags set', async () => {
  const ws = makeTempWorkspace();
  const capturedPayloads = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk.toString('utf8'); });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      capturedPayloads.push(parsed);
      const toolNames = (parsed.tools || []).map((t) => t.function?.name || t.name);
      const hasSandboxExec = toolNames.includes('sandbox_exec');
      const hasSandboxScreenshot = toolNames.includes('sandbox_screenshot');
      const hasDesktopAction = toolNames.includes('desktop_action');

      if (capturedPayloads.length === 1) {
        assert.ok(hasSandboxExec, 'sandbox_exec tool should be registered when isolationMode=sandbox');
        assert.ok(hasSandboxScreenshot, 'sandbox_screenshot tool should be registered');
        assert.ok(hasDesktopAction, 'desktop_action tool should be registered when enableDesktopDriver=1');

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 'tc_sandbox_1',
                type: 'function',
                function: { name: 'sandbox_exec', arguments: JSON.stringify({ command: 'echo test', summary: 'test exec' }) },
              }],
            },
            finish_reason: 'tool_calls',
          }],
        }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          message: { role: 'assistant', content: '### 核心结论\n- 沙箱执行完成' },
          finish_reason: 'stop',
        }],
      }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const res = await core.runOpenAiApiEngine({
      prompt: '在沙箱中执行测试',
      contextBlock: 'Worker preamble',
      history: [],
      cwd: ws.dir,
      settings: {
        ...core.DEFAULT_SETTINGS,
        apiProvider: 'custom',
        apiBaseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test-key',
        apiModel: 'test-model',
      },
      allowTools: true,
      extraEnv: {
        VELOSWARM_RUN_ID: 'run_sandbox_test',
        VELOSWARM_WORKER_ID: 'wrk_sandbox_1',
        VELOSWARM_ROLE_KIND: 'execute_ops',
        VELOSWARM_ISOLATION_MODE: 'sandbox',
        VELOSWARM_SANDBOX_ID: 'sb_test_123',
        VELOSWARM_ENABLE_DESKTOP_DRIVER: '1',
      },
    }).promise;

    assert.ok(res.reply.includes('沙箱执行完成'));
    assert.ok(res.runtimeReceipt, 'Should attach runtimeReceipt');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    ws.cleanup();
  }
});

test('openai-api: does not inject sandbox tools when isolationMode is not sandbox', async () => {
  const ws = makeTempWorkspace();
  const capturedPayloads = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk.toString('utf8'); });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      capturedPayloads.push(parsed);
      const toolNames = (parsed.tools || []).map((t) => t.function?.name || t.name);
      assert.ok(!toolNames.includes('sandbox_exec'), 'sandbox_exec should NOT be registered without isolationMode=sandbox');
      assert.ok(!toolNames.includes('desktop_action'), 'desktop_action should NOT be registered without enableDesktopDriver');

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          message: { role: 'assistant', content: 'no sandbox tools available' },
          finish_reason: 'stop',
        }],
      }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    await core.runOpenAiApiEngine({
      prompt: 'test',
      contextBlock: 'Worker preamble',
      history: [],
      cwd: ws.dir,
      settings: {
        ...core.DEFAULT_SETTINGS,
        apiProvider: 'custom',
        apiBaseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test-key',
        apiModel: 'test-model',
      },
      allowTools: true,
      extraEnv: {
        VELOSWARM_RUN_ID: 'run_no_sandbox',
        VELOSWARM_WORKER_ID: 'wrk_no_sandbox',
        VELOSWARM_ROLE_KIND: 'execute_ops',
        VELOSWARM_ISOLATION_MODE: 'none',
      },
    }).promise;
  } finally {
    await new Promise((resolve) => server.close(resolve));
    ws.cleanup();
  }
});

/* ==========================================================================
   10. VeloBrowserManager (CDP Browser Runtime) Tests with Mock CDP
   ========================================================================== */

function createMockBrowserHarness() {
  const browserSession = new core.MockCdpSession();
  const pageSession = new core.MockCdpSession();
  const pageTargetId = 't_page_mock_1';
  browserSession.setResponder((method, params) => {
    if (method === 'Target.createTarget') return { targetId: pageTargetId };
    if (method === 'Target.attachToTarget') return { sessionId: 'mock-page-session' };
    if (method === 'Runtime.evaluate') {
      const expr = String(params.expression || '');
      if (expr.includes('elements: out')) {
        return {
          result: {
            result: {
              type: 'string',
              value: JSON.stringify({
                url: 'https://example.com',
                title: 'Example Domain',
                elements: [{ ref: 'e1', tag: 'a', label: 'Click me', x: 10, y: 20, w: 80, h: 24 }],
              }),
            },
          },
        };
      }
      if (expr.includes('r.width / 2')) {
        return {
          result: {
            result: {
              type: 'string',
              value: JSON.stringify({ x: 50, y: 60, label: 'Click me' }),
            },
          },
        };
      }
      if (expr.includes('innerWidth')) {
        return { result: { result: { type: 'string', value: '{"w":800,"h":600}' } } };
      }
      return { result: { result: { type: 'string', value: 'OK' } } };
    }
    if (method === 'Page.captureScreenshot') {
      return { data: Buffer.from('mock-thumbnail').toString('base64') };
    }
    return {};
  });
  pageSession.setResponder((method, params) => {
    if (method === 'Runtime.evaluate') {
      const expr = String(params.expression || '');
      if (expr.includes('elements: out')) {
        return {
          result: {
            result: {
              type: 'string',
              value: JSON.stringify({
                url: 'https://example.com',
                title: 'Example Domain',
                elements: [{ ref: 'e1', tag: 'a', label: 'Click me', x: 10, y: 20, w: 80, h: 24 }],
              }),
            },
          },
        };
      }
      if (expr.includes('r.width / 2')) {
        return {
          result: {
            result: {
              type: 'string',
              value: JSON.stringify({ x: 50, y: 60, label: 'Click me' }),
            },
          },
        };
      }
      if (expr.includes('innerWidth')) {
        return { result: { result: { type: 'string', value: '{"w":800,"h":600}' } } };
      }
      return { result: { result: { type: 'string', value: 'OK' } } };
    }
    if (method === 'Page.captureScreenshot') {
      return { data: Buffer.from('mock-frame-bytes').toString('base64') };
    }
    return {};
  });
  const launcher = new core.MockBrowserLauncher();
  const manager = new core.VeloBrowserManager({
    launcher,
    sessionFactory: () => browserSession,
  });
  return { manager, browserSession, pageSession: browserSession, launcher, pageTargetId };
}

test('browser-runtime: attachOrLaunchSession allocates an isolated page target per worker', async () => {
  const { manager, browserSession, pageSession, launcher } = createMockBrowserHarness();
  try {
    const res = await manager.attachOrLaunchSession({
      runId: 'run_browser_1',
      workerId: 'wrk_browser_1',
      profileMode: 'isolated',
    });
    assert.equal(res.ok, true);
    assert.equal(res.profileMode, 'isolated');
    assert.equal(launcher.launches.length, 1);
    assert.ok(browserSession.calls.some((c) => c.method === 'Target.createTarget'));
    assert.ok(browserSession.calls.some((c) => c.method === 'Target.attachToTarget'));
    assert.ok(pageSession.calls.some((c) => c.method === 'Page.enable'));
    assert.ok(pageSession.calls.some((c) => c.method === 'Runtime.enable'));

    // Idempotent reuse: second attach reuses the same session without relaunching
    const again = await manager.attachOrLaunchSession({
      runId: 'run_browser_1',
      workerId: 'wrk_browser_1',
      profileMode: 'isolated',
    });
    assert.equal(again.ok, true);
    assert.equal(again.reused, true);
    assert.equal(launcher.launches.length, 1);
  } finally {
    await manager.closeAllBrowsers();
  }
});

test('browser-runtime: DOM atomic actions (navigate/snapshot/click/type/press/screenshot)', async () => {
  const { manager, pageSession } = createMockBrowserHarness();
  try {
    await manager.attachOrLaunchSession({ runId: 'run_dom', workerId: 'wrk_dom', profileMode: 'isolated' });

    const nav = await manager.browserNavigate('wrk_dom', 'https://example.com/docs');
    assert.equal(nav.ok, true);
    assert.ok(pageSession.calls.some((c) => c.method === 'Page.navigate' && c.params.url === 'https://example.com/docs'));

    const snap = await manager.browserSnapshot('wrk_dom');
    assert.equal(snap.ok, true);
    assert.equal(snap.url, 'https://example.com');
    assert.equal(snap.title, 'Example Domain');
    assert.equal(snap.elements.length, 1);
    assert.equal(snap.elements[0].ref, 'e1');

    const click = await manager.browserClick('wrk_dom', 'e1');
    assert.equal(click.ok, true);
    assert.equal(click.x, 50);
    assert.equal(click.y, 60);
    const mouseEvents = pageSession.calls.filter((c) => c.method === 'Input.dispatchMouseEvent');
    assert.equal(mouseEvents.length, 2);
    assert.equal(mouseEvents[0].params.type, 'mousePressed');
    assert.equal(mouseEvents[0].params.x, 50);

    const typed = await manager.browserType('wrk_dom', 'e1', 'hello world');
    assert.equal(typed.ok, true);
    const pressed = await manager.browserPress('wrk_dom', 'Enter');
    assert.equal(pressed.ok, true);
    assert.ok(pageSession.calls.some((c) => c.method === 'Input.dispatchKeyEvent'));

    const shot = await manager.browserScreenshot('wrk_dom');
    assert.equal(shot.ok, true);
    assert.ok(shot.dataUrl.startsWith('data:image/png;base64,'));
  } finally {
    await manager.closeAllBrowsers();
  }
});

test('browser-runtime: action telemetry records structured click/type/navigate events with coordinates', async () => {
  const { manager } = createMockBrowserHarness();
  try {
    await manager.attachOrLaunchSession({ runId: 'run_tel', workerId: 'wrk_tel', profileMode: 'isolated' });
    await manager.browserNavigate('wrk_tel', 'https://example.com');
    await manager.browserClick('wrk_tel', 'e1');
    await manager.browserType('wrk_tel', 'e1', 'abc');

    const state = manager.getPreviewState('wrk_tel');
    assert.equal(state.telemetry.length, 3);
    assert.deepEqual(
      state.telemetry.map((t) => t.action),
      ['navigate', 'click', 'type']
    );
    assert.equal(state.telemetry[0].surface, 'browser');
    assert.equal(state.telemetry[0].url, 'https://example.com');
    assert.equal(state.telemetry[1].x, 50);
    assert.equal(state.telemetry[1].y, 60);
    assert.equal(typeof state.telemetry[1].timestamp, 'string');
    // last 5 only
    for (let i = 0; i < 7; i += 1) {
      await manager.browserClick('wrk_tel', 'e1');
    }
    assert.equal(manager.getPreviewState('wrk_tel').telemetry.length, 5);
  } finally {
    await manager.closeAllBrowsers();
  }
});

test('browser-runtime: captureThumbnail throttles to >= 1500ms and preserves full viewport aspect ratio at <= 960px', async () => {
  const { manager, pageSession } = createMockBrowserHarness();
  try {
    await manager.attachOrLaunchSession({ runId: 'run_thumb', workerId: 'wrk_thumb', profileMode: 'isolated' });
    const first = await manager.captureThumbnail('wrk_thumb');
    assert.equal(first.thumbnail.dataUrl.startsWith('data:image/jpeg;base64,'), true);
    const captureCalls = pageSession.calls.filter((c) => c.method === 'Page.captureScreenshot').length;
    assert.ok(captureCalls >= 1);
    const clipCall = pageSession.calls.find((c) => c.method === 'Page.captureScreenshot' && c.params.clip);
    assert.ok(clipCall, 'thumbnail capture must use a clip');
    assert.equal(clipCall.params.clip.width, 800);
    assert.equal(clipCall.params.clip.height, 600); // full CSS viewport height, never double-scaled
    assert.equal(clipCall.params.clip.scale, 1); // min(1, 960 / 800)
    assert.equal(clipCall.params.format, 'jpeg');

    // Immediate second call is throttled: no new captureScreenshot, cached frame returned
    const second = await manager.captureThumbnail('wrk_thumb');
    assert.equal(second.thumbnail.dataUrl, first.thumbnail.dataUrl);
    assert.equal(
      pageSession.calls.filter((c) => c.method === 'Page.captureScreenshot').length,
      captureCalls
    );
  } finally {
    await manager.closeAllBrowsers();
  }
});

test('browser-runtime: screencast auto starts/stops with subscribers and never idles', async () => {
  const { manager, pageSession } = createMockBrowserHarness();
  try {
    await manager.attachOrLaunchSession({ runId: 'run_sc', workerId: 'wrk_sc', profileMode: 'isolated' });

    // No subscribers: nothing must ever start
    manager.stopScreencast('wrk_sc');
    assert.equal(pageSession.calls.some((c) => c.method === 'Page.startScreencast'), false);
    assert.equal(pageSession.calls.some((c) => c.method === 'Page.stopScreencast'), false);

    const frames = [];
    const unsubscribe = manager.subscribeScreencast('wrk_sc', (dataUrl) => frames.push(dataUrl));
    assert.ok(pageSession.calls.some((c) => c.method === 'Page.startScreencast'));

    // Simulate real Chrome CDP pushing a frame with a numeric sessionId
    pageSession.emit('Page.screencastFrame', { data: Buffer.from('live-frame').toString('base64'), sessionId: 42 }, 'mock-page-session');
    assert.equal(frames.length, 1);
    assert.equal(frames[0], 'data:image/jpeg;base64,' + Buffer.from('live-frame').toString('base64'));
    // Numeric sessionId Ack is sent back to CDP (prevents screencast freeze after frame 1)
    assert.ok(
      pageSession.calls.some((c) => c.method === 'Page.screencastFrameAck' && c.params.sessionId === 42)
    );

    // Second subscriber keeps the stream alive after the first leaves
    const frames2 = [];
    const unsubscribe2 = manager.subscribeScreencast('wrk_sc', (dataUrl) => frames2.push(dataUrl));
    unsubscribe();
    assert.equal(pageSession.calls.some((c) => c.method === 'Page.stopScreencast'), false);
    pageSession.emit('Page.screencastFrame', { data: Buffer.from('frame-2').toString('base64'), sessionId: 43 }, 'mock-page-session');
    assert.equal(frames2.length, 1);

    // Last subscriber leaves -> stream force-stopped immediately (<= 300ms)
    unsubscribe2();
    assert.ok(pageSession.calls.some((c) => c.method === 'Page.stopScreencast'));
    pageSession.emit('Page.screencastFrame', { data: Buffer.from('frame-3').toString('base64'), sessionId: 44 }, 'mock-page-session');
    assert.equal(frames2.length, 1); // no more frames after stop

    // HD takeover mode starts screencast at full desktop resolution (maxWidth >= 1280, quality >= 85)
    const unsubHd = manager.subscribeScreencast('wrk_sc', () => undefined, { highRes: true });
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(
      pageSession.calls.some((c) => c.method === 'Page.startScreencast' && c.params.maxWidth === 1280 && c.params.quality >= 85)
    );
    unsubHd();
  } finally {
    await manager.closeAllBrowsers();
  }
});

test('browser-runtime: closeWorkerBrowser leaves zero residue (page closed, target closed, process killed)', async () => {
  const { manager, browserSession, pageSession, launcher } = createMockBrowserHarness();
  await manager.attachOrLaunchSession({ runId: 'run_close', workerId: 'wrk_close', profileMode: 'isolated' });
  assert.equal(launcher.killedProcesses, 0);

  const res = await manager.closeWorkerBrowser('wrk_close');
  assert.equal(res.closed, true);
  assert.equal(pageSession.isClosed, true);
  assert.ok(browserSession.calls.some((c) => c.method === 'Target.closeTarget'));
  assert.equal(launcher.killedProcesses, 1); // managed browser process reaped
  assert.equal(manager.workerCount, 0);

  // Unknown worker is a no-op
  const noop = await manager.closeWorkerBrowser('wrk_missing');
  assert.equal(noop.closed, false);
});

test('browser-runtime: closeRunBrowsers and closeAllBrowsers release every worker page', async () => {
  const { manager, pageSession, browserSession } = createMockBrowserHarness();
  await manager.attachOrLaunchSession({ runId: 'run_multi', workerId: 'wrk_a', profileMode: 'isolated' });
  await manager.attachOrLaunchSession({ runId: 'run_multi', workerId: 'wrk_b', profileMode: 'isolated' });
  await manager.attachOrLaunchSession({ runId: 'run_other', workerId: 'wrk_c', profileMode: 'isolated' });
  assert.equal(manager.workerCount, 3);

  const closed = await manager.closeRunBrowsers('run_multi');
  assert.equal(closed.closedWorkers, 2);
  assert.equal(manager.workerCount, 1);

  await manager.closeAllBrowsers();
  assert.equal(manager.workerCount, 0);
  assert.equal(pageSession.isClosed, true);
  assert.equal(browserSession.isClosed, true);
});

test('browser-runtime: shared-cdp profileMode requires cdpUrl and reuses it', async () => {
  const { manager, browserSession } = createMockBrowserHarness();
  try {
    const missing = await manager.attachOrLaunchSession({
      runId: 'run_shared',
      workerId: 'wrk_shared',
      profileMode: 'shared-cdp',
    });
    assert.equal(missing.ok, false);
    assert.ok(/cdpUrl/.test(missing.error));

    const ok = await manager.attachOrLaunchSession({
      runId: 'run_shared',
      workerId: 'wrk_shared',
      profileMode: 'shared-cdp',
      cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/abc',
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.profileMode, 'shared-cdp');
    assert.ok(browserSession.calls.some((c) => c.method === 'Target.createTarget'));
  } finally {
    await manager.closeAllBrowsers();
  }
});

test('browser-runtime: buildAgentToolSchemas injects browser_* tools only when VELOSWARM_ENABLE_BROWSER_CONTROL=1', () => {
  const withBrowser = core.buildAgentToolSchemas(false, 'implement', {
    VELOSWARM_ENABLE_BROWSER_CONTROL: '1',
  });
  const names = withBrowser.map((t) => t.function.name);
  for (const expected of [
    'browser_navigate',
    'browser_snapshot',
    'browser_click',
    'browser_type',
    'browser_press',
    'browser_screenshot',
  ]) {
    assert.ok(names.includes(expected), `missing ${expected}`);
  }

  const withoutBrowser = core.buildAgentToolSchemas(false, 'implement', {});
  const namesWithout = withoutBrowser.map((t) => t.function.name);
  for (const expected of [
    'browser_navigate',
    'browser_snapshot',
    'browser_click',
    'browser_type',
    'browser_press',
    'browser_screenshot',
  ]) {
    assert.equal(namesWithout.includes(expected), false, `${expected} must be absent without the flag`);
  }
});

test('browser-runtime: engine browser_* tool loop executes against the global manager', async () => {
  const harness = createMockBrowserHarness();
  core.setGlobalBrowserManager(harness.manager);
  const httpServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const payload = JSON.parse(body || '{}');
      const toolCalls = Array.isArray(payload.tools) ? payload.tools : [];
      if (payload.messages?.[payload.messages.length - 1]?.role === 'user' && toolCalls.length > 0) {
        // Round 1: browser_navigate tool call
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'browser_navigate', arguments: JSON.stringify({ url: 'https://example.com' }) },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })
        );
        return;
      }
      // Round 2: user-driven follow-up after tool result -> final reply
      const lastAssistant = payload.messages.filter((m) => m.role === 'assistant').pop();
      if (lastAssistant && Array.isArray(lastAssistant.tool_calls) && lastAssistant.tool_calls.length > 0) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: { role: 'assistant', content: 'Navigated to example.com successfully.' },
                finish_reason: 'stop',
              },
            ],
          })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            { message: { role: 'assistant', content: 'plain reply' }, finish_reason: 'stop' },
          ],
        })
      );
    });
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();

  try {
    const result = await core.runOpenAiApiEngine({
      prompt: 'open the docs page',
      contextBlock: '',
      history: [],
      cwd: process.cwd(),
      settings: {
        ...core.DEFAULT_SETTINGS,
        apiProvider: 'custom',
        apiBaseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test-key',
        apiModel: 'test-model',
      },
      allowTools: true,
      extraEnv: {
        VELOSWARM_RUN_ID: 'run_engine_browser',
        VELOSWARM_WORKER_ID: 'wrk_engine_browser',
        VELOSWARM_ENABLE_BROWSER_CONTROL: '1',
        VELOSWARM_ROLE_KIND: 'implement',
        VELOSWARM_ISOLATION_MODE: 'none',
      },
    }).promise;

    assert.ok(result.reply.includes('Navigated to example.com'));
    assert.ok(
      harness.pageSession.calls.some((c) => c.method === 'Page.navigate' && c.params.url === 'https://example.com'),
      'engine must have driven browser_navigate through the global manager'
    );
    assert.ok(result.runtimeReceipt?.extras?.includes('browserActions=1'));
  } finally {
    core.setGlobalBrowserManager(null);
    await harness.manager.closeAllBrowsers();
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

/* ==========================================================================
   VeloVault: zero-knowledge local credential vault (stage 3)
   ========================================================================== */

function makeVaultFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-vault-'));
  const vault = new core.VeloVault({ filePath: path.join(dir, 'velo-vault.enc') });
  return { dir, vault, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('velo-vault: scrypt + AES-256-GCM roundtrip, wrong master password rejected, lock clears key', async () => {
  const { dir, vault, cleanup } = makeVaultFixture();
  try {
    vault.init('correct-horse-master');
    assert.equal(vault.isUnlocked, true);

    const entry = vault.addEntry({
      title: 'GitHub',
      category: 'web',
      domains: ['github.com'],
      username: 'octocat',
      password: 's3cret-p4ssword',
      totpSecret: 'JBSWY3DPEHPK3PXP',
      riskLevel: 'normal',
    });
    assert.equal(vault.status().entryCount, 1);

    // Reload from disk with a fresh instance (proves at-rest encryption)
    const vault2 = new core.VeloVault({ filePath: path.join(dir, 'velo-vault.enc') });
    assert.equal(vault2.isUnlocked, false);
    const ok = vault2.unlock('correct-horse-master');
    assert.equal(ok, true);
    const revealed = vault2.revealEntry(entry.id);
    assert.equal(revealed?.password, 's3cret-p4ssword');
    assert.equal(revealed?.totpSecret, 'JBSWY3DPEHPK3PXP');

    // Wrong master password must be rejected
    vault2.lock();
    const wrong = vault2.unlock('wrong-password');
    assert.equal(wrong, false);
    assert.equal(vault2.isUnlocked, false);

    // Locked vault refuses plaintext access (fails closed, never leaks)
    assert.throws(() => vault2.revealEntry(entry.id), /未解锁/);
    assert.throws(() => vault2.listEntries(), /未解锁/);

    // Updated entry persists encrypted
    vault2.unlock('correct-horse-master');
    vault2.updateEntry(entry.id, { password: 'rotated-password' });
    vault2.lock();
    vault2.unlock('correct-horse-master');
    assert.equal(vault2.revealEntry(entry.id)?.password, 'rotated-password');
    assert.equal(vault2.deleteEntry(entry.id), true);
    assert.equal(vault2.status().entryCount, 0);
  } finally {
    cleanup();
  }
});

test('velo-vault: TOTP RFC 6238 standard test vectors (SHA-1, raw secret)', () => {
  // RFC 6238 Appendix B reference values for the ASCII secret "12345678901234567890"
  const secret = Buffer.from('12345678901234567890');
  const vectors = [
    { time: 59, code: '94287082' },
    { time: 1111111109, code: '07081804' },
    { time: 1111111111, code: '14050471' },
    { time: 1234567890, code: '89005924' },
    { time: 2000000000, code: '69279037' },
    { time: 20000000000, code: '65353130' },
  ];
  for (const v of vectors) {
    const code = core.computeTotp(secret, v.time * 1000, 30, 8);
    assert.equal(code, v.code, `RFC 6238 vector at T=${v.time}`);
  }
  // Standard 6-digit Google-Authenticator style output
  const six = core.computeTotp(secret, 59 * 1000, 30, 6);
  assert.equal(six, '287082');
});

test('velo-vault: base32 TOTP codes, window math, and secret redaction', () => {
  const code = core.computeTotp('JBSWY3DPEHPK3PXP');
  assert.match(code, /^\d{6}$/);
  assert.ok(core.totpSecondsRemaining(30) > 0 && core.totpSecondsRemaining(30) <= 30);

  const redacted = core.redactKnownSecrets(
    'token=abcdefghijklmnopqrstuvwxyz0123456789 and short and JBSWY3DPEHPK3PXP',
    ['abcdefghijklmnopqrstuvwxyz0123456789', 'JBSWY3DPEHPK3PXP']
  );
  assert.ok(!redacted.includes('abcdefghijklmnopqrstuvwxyz0123456789'));
  assert.ok(!redacted.includes('JBSWY3DPEHPK3PXP'));
  assert.ok(redacted.includes('[REDACTED_SECRET]'));
  // Short secrets (< 4 chars) are not redacted to avoid mangling text
  assert.equal(core.redactKnownSecrets('abcd xy ab', ['ab']), 'abcd xy ab');
  // Base64 and URL-encoded variants of secrets are also scrubbed
  const secretVal = 'MyS3cret+Pass/2026!';
  const b64 = Buffer.from(secretVal, 'utf-8').toString('base64');
  const urlEnc = encodeURIComponent(secretVal);
  const scrubbedVariants = core.redactKnownSecrets(`raw=${secretVal} b64=${b64} enc=${urlEnc}`, [secretVal]);
  assert.ok(!scrubbedVariants.includes(secretVal));
  assert.ok(!scrubbedVariants.includes(b64));
  assert.ok(!scrubbedVariants.includes(urlEnc));
});

test('velo-vault: master password verification, dual-format export, health checkup, agentAccess & audit log', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'velo-vault-sec-'));
  try {
    const vault = new core.VeloVault({ filePath: path.join(dir, 'velo-vault.enc') });
    vault.init('SuperMaster#2026!');
    assert.equal(vault.verifyMasterPassword('SuperMaster#2026!'), true);
    assert.equal(vault.verifyMasterPassword('WrongMaster#0000'), false);

    const dupPass = 'SamePass#2026!';
    vault.addEntry({
      title: 'Site A',
      category: 'web',
      domains: ['mp.weixin.qq.com'],
      username: 'a@example.com',
      password: dupPass,
      riskLevel: 'normal',
      agentAccess: 'allow',
    });
    vault.addEntry({
      title: 'Site B 网银',
      category: 'web',
      domains: ['bank.example.com'],
      username: 'b@example.com',
      password: dupPass,
      riskLevel: 'high',
      agentAccess: 'deny',
    });
    vault.addEntry({
      title: 'Weak Account',
      category: 'web',
      domains: ['weak.example.com'],
      username: 'c@example.com',
      password: '123456',
      riskLevel: 'normal',
    });

    const health = vault.analyzeHealth();
    assert.equal(health.totalEntries, 3);
    assert.equal(health.weakCount, 1);
    assert.equal(health.reusedCount, 2);
    assert.equal(health.missingTotpCount, 1);
    assert.equal(health.agentBlockedCount, 1);
    assert.ok(health.score < 100);
    assert.ok(!JSON.stringify(health).includes(dupPass), 'health report must never leak plaintext');

    assert.throws(() => vault.exportBitwardenJson('WrongMaster#0000'), /主密码验证失败/);
    const exported = vault.exportBitwardenJson('SuperMaster#2026!');
    assert.equal(exported.entryCount, 3);
    const reParsed = core.parseBitwardenExport(exported.json);
    assert.equal(reParsed.importable, 3);

    const encBackup = vault.exportEncryptedBackup('SuperMaster#2026!');
    assert.equal(encBackup.entryCount, 3);
    assert.ok(!encBackup.raw.includes(dupPass), 'encrypted backup must not contain plaintext');

    const csvOut = vault.exportCsv('SuperMaster#2026!');
    assert.equal(csvOut.entryCount, 3);
    assert.ok(csvOut.csv.startsWith('\uFEFFname,url,username,password,totp,category,agent_access,notes'));
    assert.ok(csvOut.csv.includes('https://mp.weixin.qq.com'));

    // Cross-vault encrypted restore: rejects wrong password, merges cleanly with right password
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'velo-vault-restore-'));
    try {
      const vault2 = new core.VeloVault({ filePath: path.join(dir2, 'velo-vault.enc') });
      vault2.init('NewDeviceMaster#999!');
      assert.throws(() => vault2.restoreEncryptedBackup(encBackup.raw, 'WrongPass#000'), /主密码不正确/);
      const restored = vault2.restoreEncryptedBackup(encBackup.raw, 'SuperMaster#2026!');
      assert.equal(restored.imported, 3);
      assert.equal(restored.skipped, 0);
      const restoredAgain = vault2.restoreEncryptedBackup(encBackup.raw, 'SuperMaster#2026!');
      assert.equal(restoredAgain.imported, 0);
      assert.equal(restoredAgain.skipped, 3);
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }

    vault.recordAudit({
      actor: 'agent',
      action: 'autofill_blocked_policy',
      entryTitle: 'Site B 网银',
      detail: 'blocked human-only credential',
    });
    const logs = vault.listAudit(10);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].action, 'autofill_blocked_policy');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('velo-vault: Bitwarden JSON import parser maps login items and skips non-login items', () => {
  const exportJson = JSON.stringify({
    encrypted: false,
    items: [
      {
        id: 'bw-1',
        name: 'GitHub',
        type: 1,
        login: {
          username: 'octocat',
          password: 'p@ssw0rd!',
          totp: 'JBSWY3DPEHPK3PXP',
          uris: [{ uri: 'https://github.com/login' }, { uri: 'https://www.github.com' }],
        },
        notes: 'work account',
      },
      {
        id: 'bw-2',
        name: 'Alipay 网银',
        type: 1,
        login: { username: 'user', password: 'bank-pass', uris: [{ uri: 'https://render.alipay.com' }] },
      },
      { id: 'bw-3', name: 'Secure note', type: 2, notes: 'no login data here' },
      { id: 'bw-4', name: '', type: 1, login: { username: '', password: '' } },
    ],
    folders: [],
  });
  const parsed = core.parseBitwardenExport(exportJson);
  assert.equal(parsed.entries.length, 2);
  assert.equal(parsed.skipped, 2);

  const github = parsed.entries[0];
  assert.equal(github.title, 'GitHub');
  assert.equal(github.category, 'web');
  assert.deepEqual(github.domains, ['github.com']);
  assert.equal(github.username, 'octocat');
  assert.equal(github.password, 'p@ssw0rd!');
  assert.equal(github.totpSecret, 'JBSWY3DPEHPK3PXP');
  assert.equal(github.riskLevel, 'normal');

  const alipay = parsed.entries[1];
  assert.equal(alipay.riskLevel, 'high', 'bank/payment titles must be flagged high-risk');

  // Invalid JSON throws a descriptive error
  assert.throws(() => core.parseBitwardenExport('{not json'), /JSON/);
});

test('velo-vault: importBitwarden dedupes and persists through the encrypted vault', async () => {
  const { dir, vault, cleanup } = makeVaultFixture();
  try {
    vault.init('master-pass-123');
    const exportJson = JSON.stringify({
      items: [
        { name: 'GitHub', login: { username: 'a', password: 'b', uris: [{ uri: 'https://github.com' }] } },
        { name: 'GitHub', login: { username: 'a', password: 'b2', uris: [{ uri: 'https://github.com' }] } },
        { name: 'GitLab', login: { username: 'c', password: 'd', uris: [{ uri: 'https://gitlab.com' }] } },
      ],
    });
    const res = vault.importBitwarden(exportJson);
    assert.equal(res.imported, 2);
    assert.equal(res.skipped, 1);
    assert.equal(vault.status().entryCount, 2);
    assert.equal(vault.lookup('github').length, 1);
  } finally {
    cleanup();
  }
});

test('velo-vault: hostnameMatchesDomain blocks phishing lookalikes and allows subdomains', () => {
  assert.equal(core.hostnameMatchesDomain('github.com', ['github.com']), true);
  assert.equal(core.hostnameMatchesDomain('www.github.com', ['github.com']), true);
  assert.equal(core.hostnameMatchesDomain('api.github.com', ['github.com', 'gitlab.com']), true);
  assert.equal(core.hostnameMatchesDomain('github.com.evil-phishing.net', ['github.com']), false);
  assert.equal(core.hostnameMatchesDomain('evilgithub.com', ['github.com']), false);
  assert.equal(core.hostnameMatchesDomain('notgithub.com', ['github.com']), false);
  assert.equal(core.hostnameMatchesDomain('EXAMPLE.COM', ['github.com', 'example.com']), true);
  assert.equal(core.hostnameMatchesDomain('github.com', []), false, 'empty whitelist must never match');
  assert.equal(core.hostnameMatchesDomain('', ['github.com']), false);
  assert.equal(core.urlHostname('https://user:pw@github.com:8448/some/path?q=1'), 'github.com');
});

/* ==========================================================================
   Engine tools: vault_lookup / browser_autofill_credential / secret_refs
   ========================================================================== */

function startMockToolServer(toolScript) {
  let round = 0;
  const httpServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const payload = JSON.parse(body || '{}');
      const requested = (payload.tools || []).map((t) => t.function.name);
      const expectedTool = toolScript[round];
      if (expectedTool && requested.length > 0) {
        const toolName = expectedTool.name;
        const args = expectedTool.args || {};
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    { id: `call_${round}`, type: 'function', function: { name: toolName, arguments: JSON.stringify(args) } },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          })
        );
        round += 1;
        return;
      }
      // Final round: echo the last tool result so security assertions can
      // inspect exactly what the engine produced for the model.
      const lastTool = [...payload.messages].reverse().find((m) => m.role === 'tool');
      const finalContent = lastTool ? String(lastTool.content || 'done') : 'done';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: finalContent }, finish_reason: 'stop' }],
        })
      );
    });
  });
  return new Promise((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve(httpServer)));
}

test('openai-api: vault tools injected only when VELOSWARM_ENABLE_VAULT_AUTOFILL=1', () => {
  const withVault = core.buildAgentToolSchemas(false, 'implement', {
    VELOSWARM_ENABLE_VAULT_AUTOFILL: '1',
  });
  const names = withVault.map((t) => t.function.name);
  assert.ok(names.includes('vault_lookup'), 'vault_lookup must be injected');
  assert.ok(names.includes('browser_autofill_credential'), 'browser_autofill_credential must be injected');

  const withoutVault = core.buildAgentToolSchemas(false, 'implement', {});
  const namesWithout = withoutVault.map((t) => t.function.name);
  assert.equal(namesWithout.includes('vault_lookup'), false, 'vault_lookup must be absent without the flag');
  assert.equal(
    namesWithout.includes('browser_autofill_credential'),
    false,
    'browser_autofill_credential must be absent without the flag'
  );

  // run_command schema exposes the optional secret_refs array
  const runTool = withVault.find((t) => t.function.name === 'run_command');
  assert.ok(runTool.function.parameters.properties.secret_refs, 'secret_refs must be exposed');
  assert.equal(runTool.function.parameters.properties.secret_refs.type, 'array');
});

test('openai-api: vault_lookup returns metadata only and NEVER exposes plaintext (security reverse test)', async () => {
  const { dir, vault, cleanup } = makeVaultFixture();
  const httpServer = await startMockToolServer([
    { name: 'vault_lookup', args: { query_or_domain: 'github.com' } },
  ]);
  const { port } = httpServer.address();
  core.setGlobalVaultAccessor(() => vault);
  try {
    vault.init('master-pass-123');
    vault.addEntry({
      title: 'GitHub',
      category: 'web',
      domains: ['github.com'],
      username: 'octocat',
      password: 'ultra-secret-password-value',
      totpSecret: 'JBSWY3DPEHPK3PXP',
      riskLevel: 'normal',
    });

    const result = await core.runOpenAiApiEngine({
      prompt: 'find the github credential',
      contextBlock: '',
      history: [],
      cwd: process.cwd(),
      settings: {
        ...core.DEFAULT_SETTINGS,
        apiProvider: 'custom',
        apiBaseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test-key',
        apiModel: 'test-model',
      },
      allowTools: true,
      extraEnv: {
        VELOSWARM_RUN_ID: 'run_vault_lookup',
        VELOSWARM_WORKER_ID: 'wrk_vault_lookup',
        VELOSWARM_ENABLE_VAULT_AUTOFILL: '1',
        VELOSWARM_ROLE_KIND: 'implement',
        VELOSWARM_ISOLATION_MODE: 'none',
      },
    }).promise;

    // The reply AND runtime receipt must never contain the plaintext secrets
    assert.ok(!result.reply.includes('ultra-secret-password-value'), 'password must never reach the model');
    assert.ok(!result.reply.includes('JBSWY3DPEHPK3PXP'), 'totp secret must never reach the model');
    assert.ok(result.reply.includes('octocat'), 'username metadata is allowed');
    assert.ok(result.reply.includes('GitHub'), 'title metadata is allowed');
    assert.ok(result.reply.includes('"hasPassword":true'), 'hasPassword flag is allowed');
    assert.ok(result.reply.includes('"riskLevel"'), 'riskLevel metadata is allowed');
  } finally {
    core.setGlobalVaultAccessor(null);
    vault.lock();
    cleanup();
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test('openai-api: vault_lookup fails closed when the vault is locked or missing', async () => {
  const httpServer = await startMockToolServer([
    { name: 'vault_lookup', args: { query_or_domain: 'github.com' } },
  ]);
  const { port } = httpServer.address();
  core.setGlobalVaultAccessor(() => null);
  try {
    const result = await core.runOpenAiApiEngine({
      prompt: 'find a credential',
      contextBlock: '',
      history: [],
      cwd: process.cwd(),
      settings: {
        ...core.DEFAULT_SETTINGS,
        apiProvider: 'custom',
        apiBaseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test-key',
        apiModel: 'test-model',
      },
      allowTools: true,
      extraEnv: {
        VELOSWARM_RUN_ID: 'run_vault_locked',
        VELOSWARM_WORKER_ID: 'wrk_vault_locked',
        VELOSWARM_ENABLE_VAULT_AUTOFILL: '1',
        VELOSWARM_ROLE_KIND: 'implement',
        VELOSWARM_ISOLATION_MODE: 'none',
      },
    }).promise;
    assert.ok(result.reply.includes('密码库未解锁') || result.reply.includes('不可用'), 'locked vault must fail closed');
  } finally {
    core.setGlobalVaultAccessor(null);
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test('openai-api: browser_autofill_credential is blocked on phishing domains (security reverse test)', async () => {
  const executorCalls = [];
  // The daemon-side executor rejects the fill because the current page
  // hostname is not inside the entry's domain whitelist (anti-phishing).
  const executorResult = {
    ok: false,
    error: '域名强校验失败：当前页面 github.com.evil-phishing.net 不在凭据绑定的域白名单内，已拦截（疑似钓鱼站点）',
  };
  core.setGlobalVaultAutofillExecutor(async (req) => {
    executorCalls.push(req);
    return executorResult;
  });
  const httpServer = await startMockToolServer([
    { name: 'browser_autofill_credential', args: { entryId: 'vault_x' } },
  ]);
  const { port } = httpServer.address();
  try {
    const result = await core.runOpenAiApiEngine({
      prompt: 'log in with the stored credential',
      contextBlock: '',
      history: [],
      cwd: process.cwd(),
      settings: {
        ...core.DEFAULT_SETTINGS,
        apiProvider: 'custom',
        apiBaseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test-key',
        apiModel: 'test-model',
      },
      allowTools: true,
      extraEnv: {
        VELOSWARM_RUN_ID: 'run_phishing',
        VELOSWARM_WORKER_ID: 'wrk_phishing',
        VELOSWARM_ENABLE_VAULT_AUTOFILL: '1',
        VELOSWARM_ROLE_KIND: 'implement',
        VELOSWARM_ISOLATION_MODE: 'none',
      },
    }).promise;
    assert.equal(executorCalls.length, 1, 'executor must be invoked');
    assert.ok(result.reply.includes('域名强校验失败'), 'phishing page must be rejected with a clear error');
    assert.ok(!result.reply.includes('injected'), 'no injection may be reported on domain mismatch');
  } finally {
    core.setGlobalVaultAutofillExecutor(null);
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test('openai-api: high-risk autofill returns pendingApproval and never injects without human approval', async () => {
  const executorCalls = [];
  let executorResult = {
    ok: false,
    pendingApproval: true,
    requestId: 'vaf_pending_1',
    riskLevel: 'high',
    error: '高危凭据盲填已提交人工审批，等待人类「本次放行」',
  };
  core.setGlobalVaultAutofillExecutor(async (req) => {
    executorCalls.push(req);
    return executorResult;
  });
  const httpServer = await startMockToolServer([
    { name: 'browser_autofill_credential', args: { entryId: 'vault_high' } },
  ]);
  const { port } = httpServer.address();
  try {
    const result = await core.runOpenAiApiEngine({
      prompt: 'fill the banking credential',
      contextBlock: '',
      history: [],
      cwd: process.cwd(),
      settings: {
        ...core.DEFAULT_SETTINGS,
        apiProvider: 'custom',
        apiBaseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test-key',
        apiModel: 'test-model',
      },
      allowTools: true,
      extraEnv: {
        VELOSWARM_RUN_ID: 'run_high_risk',
        VELOSWARM_WORKER_ID: 'wrk_high_risk',
        VELOSWARM_ENABLE_VAULT_AUTOFILL: '1',
        VELOSWARM_ROLE_KIND: 'implement',
        VELOSWARM_ISOLATION_MODE: 'none',
      },
    }).promise;
    assert.ok(result.reply.includes('pendingApproval'), 'pending approval must surface to the agent');
    assert.ok(result.reply.includes('vaf_pending_1'), 'requestId must surface for the approval card');
    assert.ok(result.reply.includes('high'), 'riskLevel must surface');
    assert.ok(!result.reply.includes('"injected"'), 'must not claim injection happened');
    assert.equal(executorCalls[0].entryId, 'vault_high');
  } finally {
    core.setGlobalVaultAutofillExecutor(null);
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test('openai-api: run_command secret_refs injects api_key env and auto-redacts stdout/stderr (security reverse test)', async () => {
  const { dir, vault, cleanup } = makeVaultFixture();
  core.setGlobalVaultAccessor(() => vault);
  vault.init('master-pass-123');
  const entry = vault.addEntry({
    title: 'OpenAI Key',
    category: 'api_key',
    domains: [],
    username: '',
    password: 'sk-proj-abcdefghijklmnopqrstuvwxyz012345',
    riskLevel: 'normal',
  });
  vault.lock();
  vault.unlock('master-pass-123');

  const httpServer = await startMockToolServer([
    {
      name: 'run_command',
      args: {
        command: 'printf "leak=%s\\n" "$VAULT_SECRET_OPENAI_KEY"; printf "err=%s\\n" "$VAULT_SECRET_OPENAI_KEY" 1>&2; printf "set=%s\\n" "$([ -n "$VAULT_SECRET_OPENAI_KEY" ] && echo yes || echo no)"',
        summary: 'print injected secret',
        secret_refs: [entry.id],
      },
    },
  ]);
  const { port } = httpServer.address();
  try {
    const result = await core.runOpenAiApiEngine({
      prompt: 'run the probe command',
      contextBlock: '',
      history: [],
      cwd: process.cwd(),
      settings: {
        ...core.DEFAULT_SETTINGS,
        apiProvider: 'custom',
        apiBaseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test-key',
        apiModel: 'test-model',
      },
      allowTools: true,
      extraEnv: {
        VELOSWARM_RUN_ID: 'run_secret_refs',
        VELOSWARM_WORKER_ID: 'wrk_secret_refs',
        VELOSWARM_ENABLE_VAULT_AUTOFILL: '1',
        VELOSWARM_ROLE_KIND: 'implement',
        VELOSWARM_ISOLATION_MODE: 'none',
      },
    }).promise;

    // Hard red-line: the plaintext secret must never appear in tool output
    assert.ok(
      !result.reply.includes('sk-proj-abcdefghijklmnopqrstuvwxyz012345'),
      'plaintext secret must be redacted from stdout'
    );
    assert.ok(result.reply.includes('[REDACTED_SECRET]'), 'stdout must contain the redaction marker');
    assert.ok(result.reply.includes('set=yes'), 'subprocess env must receive the injected secret');
    assert.ok(result.reply.includes('VAULT_SECRET_OPENAI_KEY'), 'env var name is exposed, value is not');
  } finally {
    core.setGlobalVaultAccessor(null);
    vault.lock();
    cleanup();
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

test('openai-api: run_command secret_refs rejects non-api_key entries and unknown refs', async () => {
  const { dir, vault, cleanup } = makeVaultFixture();
  core.setGlobalVaultAccessor(() => vault);
  vault.init('master-pass-123');
  const webEntry = vault.addEntry({
    title: 'GitHub',
    category: 'web',
    domains: ['github.com'],
    username: 'octocat',
    password: 'web-password',
    riskLevel: 'normal',
  });

  const httpServer = await startMockToolServer([
    {
      name: 'run_command',
      args: { command: 'echo hi', secret_refs: [webEntry.id] },
    },
  ]);
  const { port } = httpServer.address();
  try {
    const result = await core.runOpenAiApiEngine({
      prompt: 'run with a web credential ref',
      contextBlock: '',
      history: [],
      cwd: process.cwd(),
      settings: {
        ...core.DEFAULT_SETTINGS,
        apiProvider: 'custom',
        apiBaseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-test-key',
        apiModel: 'test-model',
      },
      allowTools: true,
      extraEnv: {
        VELOSWARM_RUN_ID: 'run_secret_refs_invalid',
        VELOSWARM_WORKER_ID: 'wrk_secret_refs_invalid',
        VELOSWARM_ENABLE_VAULT_AUTOFILL: '1',
        VELOSWARM_ROLE_KIND: 'implement',
        VELOSWARM_ISOLATION_MODE: 'none',
      },
    }).promise;
    assert.ok(result.reply.includes('api_key'), 'non-api_key refs must be rejected with a clear reason');
    assert.ok(!result.reply.includes('web-password'), 'web password must never be injected');
  } finally {
    core.setGlobalVaultAccessor(null);
    vault.lock();
    cleanup();
    await new Promise((resolve) => httpServer.close(resolve));
  }
});

/* ==========================================================================
   15. Stage-5: browser_batch_actions + Shadow DOM @eN snapshot + ego-space
   ========================================================================== */

test('browser-runtime: Shadow DOM snapshot assigns @eN handles and penetrates shadow roots', async () => {
  const browserSession = new core.MockCdpSession();
  const pageTargetId = 't_shadow_1';
  browserSession.setResponder((method, params) => {
    if (method === 'Target.createTarget') return { targetId: pageTargetId };
    if (method === 'Target.attachToTarget') return { sessionId: 'mock-page-shadow' };
    if (method === 'Runtime.evaluate') {
      const expr = String(params.expression || '');
      if (expr.includes('collect(root, depth)')) {
        return {
          result: {
            result: {
              type: 'string',
              value: JSON.stringify({
                url: 'https://shadow.example.com',
                title: 'Shadow DOM Page',
                elements: [
                  { ref: '@e1', tag: 'a', label: 'Light Link', x: 10, y: 20, w: 80, h: 24 },
                  { ref: '@e2', tag: 'button', label: 'Shadow Button', x: 100, y: 150, w: 60, h: 30 },
                ],
              }),
            },
          },
        };
      }
      if (expr.includes('r.width / 2')) {
        return {
          result: {
            result: {
              type: 'string',
              value: JSON.stringify({ x: 50, y: 60, label: 'Light Link' }),
            },
          },
        };
      }
      if (expr.includes('innerWidth')) {
        return { result: { result: { type: 'string', value: '{"w":800,"h":600}' } } };
      }
      return { result: { result: { type: 'string', value: 'OK' } } };
    }
    if (method === 'Page.captureScreenshot') return { data: Buffer.from('mock').toString('base64') };
    return {};
  });
  const launcher = new core.MockBrowserLauncher();
  const manager = new core.VeloBrowserManager({
    launcher,
    sessionFactory: () => browserSession,
  });
  try {
    await manager.attachOrLaunchSession({ runId: 'run_shadow', workerId: 'wrk_shadow', profileMode: 'isolated' });
    const snap = await manager.browserSnapshot('wrk_shadow');
    assert.equal(snap.ok, true);
    assert.equal(snap.elements[0].ref, '@e1');
    assert.equal(snap.elements[1].ref, '@e2');
    // Click by @eN handle resolves via registry
    const click = await manager.browserClick('wrk_shadow', '@e1');
    assert.equal(click.ok, true);
    assert.equal(click.x, 50);
  } finally {
    await manager.closeAllBrowsers();
  }
});

test('browser-runtime: browser_batch_actions executes steps in sequence and stops on error', async () => {
  const { manager } = createMockBrowserHarness();
  try {
    await manager.attachOrLaunchSession({ runId: 'run_batch', workerId: 'wrk_batch', profileMode: 'isolated' });
    const result = await manager.browserBatchActions('wrk_batch', [
      { action: 'navigate', url: 'https://example.com/step1' },
      { action: 'snapshot' },
      { action: 'click', target: '@e1' },
      { action: 'type', target: '@e1', text: 'hello' },
      { action: 'press', key: 'Enter' },
    ], 10);
    assert.equal(result.ok, true);
    assert.equal(result.steps.length, 5);
    assert.equal(result.steps[0].action, 'navigate');
    assert.equal(result.steps[0].ok, true);
    assert.equal(result.steps[1].action, 'snapshot');
    assert.equal(result.steps[2].action, 'click');
    assert.ok(result.snapshot);
    assert.equal(result.snapshot.elementCount, 1);
  } finally {
    await manager.closeAllBrowsers();
  }
});

test('browser-runtime: browser_batch_actions stops on first error', async () => {
  const { manager } = createMockBrowserHarness();
  try {
    await manager.attachOrLaunchSession({ runId: 'run_batch_err', workerId: 'wrk_batch_err', profileMode: 'isolated' });
    const result = await manager.browserBatchActions('wrk_batch_err', [
      { action: 'navigate', url: 'https://example.com' },
      { action: 'unknown_action' },
      { action: 'snapshot' },
    ], 10);
    assert.equal(result.ok, false);
    assert.equal(result.steps.length, 2);
    assert.equal(result.steps[1].ok, false);
  } finally {
    await manager.closeAllBrowsers();
  }
});

test('browser-runtime: browser_wait_for polls until selector appears', async () => {
  const browserSession = new core.MockCdpSession();
  browserSession.setResponder((method, params) => {
    if (method === 'Target.createTarget') return { targetId: 't_wait_1' };
    if (method === 'Target.attachToTarget') return { sessionId: 'mock-page-wait' };
    if (method === 'Runtime.evaluate') {
      const expr = String(params.expression || '');
      if (expr.includes('found: true')) {
        return { result: { result: { type: 'string', value: '{"found":true,"tag":"div"}' } } };
      }
      return { result: { result: { type: 'string', value: 'null' } } };
    }
    return {};
  });
  const manager = new core.VeloBrowserManager({
    launcher: new core.MockBrowserLauncher(),
    sessionFactory: () => browserSession,
  });
  try {
    await manager.attachOrLaunchSession({ runId: 'run_wait', workerId: 'wrk_wait', profileMode: 'isolated' });
    const result = await manager.browserWaitFor('wrk_wait', '#loaded', 5000);
    assert.equal(result.ok, true);
    assert.equal(result.found, true);
    assert.equal(result.tag, 'div');
  } finally {
    await manager.closeAllBrowsers();
  }
});

test('browser-runtime: browser_select_option selects by value or label', async () => {
  const browserSession = new core.MockCdpSession();
  browserSession.setResponder((method, params) => {
    if (method === 'Target.createTarget') return { targetId: 't_sel_1' };
    if (method === 'Target.attachToTarget') return { sessionId: 'mock-page-sel' };
    if (method === 'Runtime.evaluate') {
      const expr = String(params.expression || '');
      if (expr.includes("tagName.toLowerCase() !== 'select'")) {
        return { result: { result: { type: 'string', value: 'OK:opt-42' } } };
      }
      return { result: { result: { type: 'string', value: 'NOT_FOUND' } } };
    }
    return {};
  });
  const manager = new core.VeloBrowserManager({
    launcher: new core.MockBrowserLauncher(),
    sessionFactory: () => browserSession,
  });
  try {
    await manager.attachOrLaunchSession({ runId: 'run_sel', workerId: 'wrk_sel', profileMode: 'isolated' });
    const result = await manager.browserSelectOption('wrk_sel', 'select#country', 'opt-42');
    assert.equal(result.ok, true);
    assert.equal(result.value, 'opt-42');
  } finally {
    await manager.closeAllBrowsers();
  }
});

test('browser-runtime: ego-space profileMode creates task space via mock adapter', async () => {
  const mockEgo = new core.MockEgoSpaceAdapter();
  const manager = new core.VeloBrowserManager({
    launcher: new core.MockBrowserLauncher(),
    sessionFactory: () => new core.MockCdpSession(),
    egoSpaceAdapter: mockEgo,
  });
  try {
    const res = await manager.attachOrLaunchSession({
      runId: 'run_ego',
      workerId: 'wrk_ego',
      profileMode: 'ego-space',
    });
    assert.equal(res.ok, true);
    assert.equal(res.profileMode, 'ego-space');
    assert.ok(mockEgo.calls.some((c) => c.method === 'createTaskSpace'));
    // Actions delegate to ego-space adapter
    const snap = await manager.browserSnapshot('wrk_ego');
    assert.equal(snap.ok, true);
    assert.equal(snap.url, 'https://ego.example.com');
    assert.equal(snap.elements[0].ref, '@e1');
    // Close cleans up the task space
    await manager.closeWorkerBrowser('wrk_ego');
    assert.ok(mockEgo.calls.some((c) => c.method === 'finishTaskSpace'));
  } finally {
    await manager.closeAllBrowsers();
  }
});

test('browser-runtime: ego-space falls back to CDP isolated when adapter unavailable', async () => {
  const mockEgo = new core.MockEgoSpaceAdapter();
  mockEgo.setAvailable(false);
  const manager = new core.VeloBrowserManager({
    launcher: new core.MockBrowserLauncher(),
    sessionFactory: () => new core.MockCdpSession(),
    egoSpaceAdapter: mockEgo,
  });
  try {
    const res = await manager.attachOrLaunchSession({
      runId: 'run_ego_fb',
      workerId: 'wrk_ego_fb',
      profileMode: 'ego-space',
    });
    assert.equal(res.ok, true);
    assert.equal(res.profileMode, 'isolated');
  } finally {
    await manager.closeAllBrowsers();
  }
});

/* ==========================================================================
   16. Stage-5: cua-driver foreground guardrail + run_steps
   ========================================================================== */

test('velo-runtime: desktop driver call defaults to background and blocks foreground', async () => {
  let capturedEnv = null;
  const fakeExec = {
    exec: async (cmd, opts) => {
      capturedEnv = opts?.env;
      return { ok: false, stdout: '', stderr: 'foreground_required: app does not support background', exitCode: 1, error: 'foreground_required' };
    },
  };
  const driver = new core.VeloDesktopDriverClient({
    execRunner: fakeExec,
    driverBin: '/fake/cua-driver',
  });
  const res = await driver.call('click', { x: 100, y: 200 });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'foreground_blocked');
  assert.ok(res.hint);
  assert.equal(capturedEnv?.CUA_DRIVER_PERMISSION_MODE, 'bounded');
});

test('velo-runtime: desktop driver call allows foreground when explicitly permitted', async () => {
  const fakeExec = {
    exec: async (cmd, opts) => {
      return { ok: true, stdout: 'done', stderr: '', exitCode: 0 };
    },
  };
  const driver = new core.VeloDesktopDriverClient({
    execRunner: fakeExec,
    driverBin: '/fake/cua-driver',
  });
  const res = await driver.call('click', { x: 100, y: 200, delivery_mode: 'foreground' }, true);
  assert.equal(res.ok, true);
});

test('velo-runtime: desktop driver runSteps wraps run_steps call', async () => {
  let capturedCmd = null;
  const fakeExec = {
    exec: async (cmd) => {
      capturedCmd = cmd;
      return { ok: true, stdout: '[{"action":"click","ok":true}]', stderr: '', exitCode: 0 };
    },
  };
  const driver = new core.VeloDesktopDriverClient({
    execRunner: fakeExec,
    driverBin: '/fake/cua-driver',
  });
  const res = await driver.runSteps([
    { action: 'click', params: { x: 100, y: 200 } },
    { action: 'type', params: { text: 'hello' } },
  ]);
  assert.equal(res.ok, true);
  assert.ok(capturedCmd.includes('run_steps'));
  assert.ok(capturedCmd.includes('click'));
});

test('velo-runtime: detectRuntimeCapabilities includes egoBrowser field', async () => {
  core.clearRuntimeCapabilitiesCache();
  const caps = await core.detectRuntimeCapabilities({
    cuaBin: null,
    cuaDriverBin: null,
  });
  assert.equal('egoBrowser' in caps, true);
  assert.equal(typeof caps.egoBrowser, 'boolean');
  core.clearRuntimeCapabilitiesCache();
});

/* ==========================================================================
   17. Stage-5: sandbox file sync methods
   ========================================================================== */

test('velo-runtime: VeloSandboxManager syncToSandbox and syncOutFromSandbox exist', async () => {
  const sb = new core.VeloSandboxManager({
    execRunner: {
      exec: async (cmd) => {
        if (cmd.includes('sb --help')) return { ok: true, stdout: 'cp copy exec screenshot rm\n', stderr: '', exitCode: 0 };
        if (cmd.includes('sb cp')) return { ok: true, stdout: '', stderr: '', exitCode: 0 };
        return { ok: false, stdout: '', stderr: 'unknown', exitCode: 1 };
      },
    },
    cuaBin: '/fake/cua',
  });
  assert.equal(typeof sb.syncToSandbox, 'function');
  assert.equal(typeof sb.syncOutFromSandbox, 'function');
  assert.equal(typeof sb.collectSandboxOutputs, 'function');
  const res = await sb.syncToSandbox('vs-test-001', '/tmp/nonexistent-dir-xyz');
  assert.equal(res.ok, false);
});

/* ==========================================================================
   18. Wave B: Sandbox terminalTail ring buffer, real ego-browser CLI adapter,
       CLI MCP env/config helper, and VeloTombstoneManager full lifecycle
   ========================================================================== */

test('velo-runtime: VeloSandboxManager maintains 80-line rolling terminalTail ring buffer', async () => {
  const sb = new core.VeloSandboxManager({
    execRunner: {
      exec: async (cmd) => {
        if (cmd.includes('sb create')) return { ok: true, stdout: '', stderr: '', exitCode: 0 };
        if (cmd.includes('sb exec')) {
          const lines = Array.from({ length: 50 }, (_, i) => `out-line-${i}`).join('\n');
          return { ok: true, stdout: lines, stderr: 'warn-line', exitCode: 0 };
        }
        return { ok: true, stdout: '', stderr: '', exitCode: 0 };
      },
    },
    cuaBin: '/fake/cua',
  });

  const created = await sb.createWorkerSandbox({ runId: 'run_tail', workerId: 'wrk_tail', image: 'alpine:latest' });
  assert.equal(created.ok, true);
  await sb.execInSandbox({ sandboxId: created.sandboxId, command: 'echo first' });
  const tail1 = sb.getSandboxTerminalTail(created.sandboxId);
  assert.ok(tail1.some((l) => l.includes('$ echo first')));
  assert.ok(tail1.some((l) => l.includes('out-line-0')));
  assert.ok(tail1.some((l) => l.includes('[err] warn-line')));

  // Second run pushes total past 80 lines -> must cap cleanly at 80 lines
  await sb.execInSandbox({ sandboxId: created.sandboxId, command: 'echo second' });
  const tail2 = sb.getSandboxTerminalTail(created.sandboxId);
  assert.equal(tail2.length, 80);
  assert.ok(tail2.some((l) => l.includes('$ echo second')));
  assert.ok(tail2[tail2.length - 1].includes('[err] warn-line'));
  await sb.destroyAllSandboxes();
});

test('browser-runtime: EgoSpaceAdapter aligns with real ego-browser v2.2.1 nodejs stdin CLI', async () => {
  const calls = [];
  const adapter = new core.EgoSpaceAdapter('/fake/ego-browser', async (cmd, _timeout, stdin) => {
    calls.push({ cmd, stdin: String(stdin || '') });
    if (String(stdin).includes('taskSpace("vs-test")')) {
      return { ok: true, stdout: '__VELO_EGO_JSON__{"spaceId":42,"name":"vs-test"}\n', stderr: '', exitCode: 0 };
    }
    if (String(stdin).includes('page.goto')) {
      return { ok: true, stdout: '__VELO_EGO_JSON__{"url":"https://example.org"}\n', stderr: '', exitCode: 0 };
    }
    if (String(stdin).includes('page.evaluate')) {
      return { ok: true, stdout: '__VELO_EGO_JSON__{"value":"hello-from-page"}\n', stderr: '', exitCode: 0 };
    }
    if (String(stdin).includes('task.finish')) {
      return { ok: true, stdout: '', stderr: '', exitCode: 0 };
    }
    return { ok: true, stdout: '', stderr: '', exitCode: 0 };
  });

  const created = await adapter.createTaskSpace('vs-test');
  assert.equal(created.ok, true);
  assert.equal(created.taskSpaceId, '42');
  assert.ok(calls[0].cmd.includes('nodejs'));
  assert.ok(!calls[0].cmd.includes('taskSpace create'), 'must not invoke nonexistent taskSpace CLI subcommand');

  const nav = await adapter.navigate('42', 'https://example.org');
  assert.equal(nav.ok, true);
  assert.equal(nav.url, 'https://example.org');
  assert.ok(calls[1].stdin.includes('await taskSpace(42)'));
  assert.ok(calls[1].stdin.includes('await page.goto("https://example.org")'));

  const evalRes = await adapter.executeScript('42', 'document.title');
  assert.equal(evalRes.ok, true);
  assert.equal(evalRes.result, 'hello-from-page');
  assert.ok(calls[2].stdin.includes('await page.evaluate("document.title")'));

  await adapter.finishTaskSpace('42');
  assert.ok(calls[3].stdin.includes('await task.finish({ keep: [] })'));
});

test('cli-claude: buildClaudeMcpConfigFile writes valid scoped SSE config and normalizeVeloMcpEnv fills MCP URL/token', () => {
  const env = core.normalizeVeloMcpEnv({
    VELOSWARM_DAEMON_URL: 'http://127.0.0.1:47831',
    VELOSWARM_DAEMON_TOKEN: 'tok_secret_test',
    VELOSWARM_WORKSPACE_ID: 'ws_1',
    VELOSWARM_RUN_ID: 'run_1',
    VELOSWARM_WORKER_ID: 'wrk_1',
  });
  assert.ok(env.VELOSWARM_MCP_URL.includes('/v1/mcp/sse?'));
  assert.ok(env.VELOSWARM_MCP_URL.includes('workerId=wrk_1'));
  assert.equal(env.VELOSWARM_MCP_TOKEN, 'tok_secret_test');

  const cfgPath = core.buildClaudeMcpConfigFile(env);
  assert.ok(cfgPath && fs.existsSync(cfgPath));
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
    assert.equal(parsed.mcpServers.veloswarm.type, 'sse');
    assert.equal(parsed.mcpServers.veloswarm.url, env.VELOSWARM_MCP_URL);
    assert.equal(parsed.mcpServers.veloswarm.headers.Authorization, 'Bearer tok_secret_test');
    assert.equal(parsed.mcpServers.veloswarm.headers['x-veloswarm-worker-id'], 'wrk_1');
  } finally {
    fs.unlinkSync(cfgPath);
  }
});

test('tombstone-manager: pool cap -> tombstone closes real browser releasing slot -> thaw restores URL + cookies -> reap zero residue', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'velo-tombstone-test-'));
  const sessions = [];
  const launcher = new core.MockBrowserLauncher();
  const browserManager = new core.VeloBrowserManager({
    launcher,
    sessionFactory: () => {
      const s = new core.MockCdpSession((method, params) => {
        if (method === 'Target.createTarget') return { targetId: `t_${Math.random().toString(36).slice(2, 8)}` };
        if (method === 'Target.attachToTarget') return { sessionId: 'sess_mock' };
        if (method === 'Network.getCookies') {
          return {
            cookies: [{ name: 'sid', value: 'cookie_abc_123', domain: 'app.example.com', path: '/' }],
          };
        }
        if (method === 'Network.setCookies') return {};
        if (method === 'Runtime.evaluate') {
          const expr = String(params?.expression || '');
          if (expr.includes('window.localStorage.length')) {
            return { result: { value: JSON.stringify({ theme: 'dark', draftId: '42' }) } };
          }
          if (expr.includes('window.innerWidth')) {
            return { result: { value: JSON.stringify({ w: 1024, h: 768 }) } };
          }
          return { result: { value: 'OK' } };
        }
        if (method === 'Page.captureScreenshot') {
          return { data: Buffer.from('frozen-frame-jpeg').toString('base64') };
        }
        return {};
      });
      sessions.push(s);
      return s;
    },
  });

  const tombstone = new core.VeloTombstoneManager({
    browserManager,
    stateDir: tmpState,
    maxActiveBrowsers: 2,
    maxActiveSandboxes: 2,
  });

  try {
    // 1. Launch workers w1 and w2 (filling pool cap = 2)
    await tombstone.acquireBrowserSlot('wrk_1', 'run_pool');
    await browserManager.attachOrLaunchSession({ runId: 'run_pool', workerId: 'wrk_1' });
    await browserManager.browserNavigate('wrk_1', 'https://app.example.com/dashboard');
    await browserManager.captureThumbnail('wrk_1', true);

    await new Promise((r) => setTimeout(r, 10));
    await tombstone.acquireBrowserSlot('wrk_2', 'run_pool');
    await browserManager.attachOrLaunchSession({ runId: 'run_pool', workerId: 'wrk_2' });
    await browserManager.browserNavigate('wrk_2', 'https://app.example.com/settings');

    assert.equal(browserManager.workerCount, 2);

    // 2. Acquiring slot for w3 must auto-evict & tombstone LRU worker w1, closing its real browser page
    const acq3 = await tombstone.acquireBrowserSlot('wrk_3', 'run_pool');
    assert.deepEqual(acq3.evictedWorkerIds, ['wrk_1']);
    assert.equal(tombstone.getState('wrk_1'), 'tombstoned');
    assert.equal(browserManager.getPreviewState('wrk_1').exists, false, 'real browser page for w1 must be closed');
    assert.equal(browserManager.workerCount, 1, 'slot released before w3 attaches');

    // Snapshot file must exist on disk with URL, cookies, localStorage, and frozen thumbnail
    const snapPath = tombstone.getSnapshotPath('run_pool', 'wrk_1');
    assert.ok(snapPath && fs.existsSync(snapPath), 'tombstone snapshot must be persisted to disk');
    const savedSnap = JSON.parse(fs.readFileSync(snapPath, 'utf-8'));
    assert.equal(savedSnap.browser.url, 'https://app.example.com/dashboard');
    assert.equal(savedSnap.browser.cookies[0].name, 'sid');
    assert.equal(savedSnap.browser.cookies[0].value, 'cookie_abc_123');
    assert.equal(savedSnap.browser.localStorage.theme, 'dark');
    assert.ok(savedSnap.browser.lastThumbDataUrl.startsWith('data:image/jpeg;base64,'));

    // Attach w3 -> active pool stays <= 2
    await browserManager.attachOrLaunchSession({ runId: 'run_pool', workerId: 'wrk_3' });
    assert.equal(browserManager.workerCount, 2);

    // 3. Thaw w1 -> evicts w2, relaunches w1, restores cookies via Network.setCookies & navigates to saved URL
    const thawed = await tombstone.thawWorker('wrk_1', { runId: 'run_pool' });
    assert.equal(thawed.ok, true);
    assert.equal(thawed.browserRestored, true);
    assert.equal(tombstone.getState('wrk_1'), 'active');
    assert.equal(tombstone.getState('wrk_2'), 'tombstoned');
    assert.equal(fs.existsSync(snapPath), false, 'thawed snapshot file must be removed');

    const restoredSession = sessions[sessions.length - 1];
    const setCookiesCall = restoredSession.calls.find((c) => c.method === 'Network.setCookies');
    assert.ok(setCookiesCall, 'thaw must call CDP Network.setCookies');
    assert.equal(setCookiesCall.params.cookies[0].value, 'cookie_abc_123');
    const navCall = restoredSession.calls.find(
      (c) => c.method === 'Page.navigate' && c.params.url === 'https://app.example.com/dashboard'
    );
    assert.ok(navCall, 'thaw must navigate back to saved URL');

    // 4. Reap run -> deletes all remaining tombstones on disk with zero residue
    const reaped = await tombstone.reapRun('run_pool');
    assert.ok(reaped >= 1);
    const runTombstoneDir = path.join(tmpState, 'tombstones', 'run_pool');
    assert.equal(fs.existsSync(runTombstoneDir), false, 'reapRun must remove tombstone directory cleanly');
    assert.equal(tombstone.getActiveCounts().tombstoned, 0);
    assert.equal(tombstone.getActiveCounts().browsers, 0);
  } finally {
    await browserManager.closeAllBrowsers();
    await tombstone.reapAll();
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('Wave C: ModelGateway bidirectional protocol translation preserves thinking & tool calls (JSON + SSE)', () => {
  const thinkingText = 'Step 1: inspect tool schema.\nStep 2: call read_file.';

  // 1. Anthropic Request -> OpenAI Request (system + thinking + tool_use + tool_result)
  const anthReq = {
    model: 'claude-sonnet-4-20250514',
    system: 'You are a careful engineer.',
    max_tokens: 1024,
    tools: [
      {
        name: 'read_file',
        description: 'Read a file',
        input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    ],
    messages: [
      { role: 'user', content: 'Open README.md' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: thinkingText },
          { type: 'text', text: 'Checking file.' },
          { type: 'tool_use', id: 'toolu_01', name: 'read_file', input: { path: 'README.md' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_01', content: '# Hello' }],
      },
    ],
  };

  const oaReq = core.anthropicRequestToOpenAi(anthReq, 'deepseek-reasoner');
  assert.equal(oaReq.model, 'deepseek-reasoner');
  assert.equal(oaReq.messages[0].role, 'system');
  assert.equal(oaReq.messages[0].content, 'You are a careful engineer.');
  assert.equal(oaReq.messages[2].reasoning_content, thinkingText);
  assert.equal(oaReq.messages[2].tool_calls[0].id, 'toolu_01');
  assert.equal(oaReq.messages[2].tool_calls[0].function.name, 'read_file');
  assert.equal(oaReq.messages[3].role, 'tool');
  assert.equal(oaReq.messages[3].tool_call_id, 'toolu_01');
  assert.equal(oaReq.tools[0].function.name, 'read_file');

  // 2. OpenAI JSON Response -> Anthropic JSON Response (reasoning_content -> thinking verbatim)
  const oaResp = {
    id: 'chatcmpl-test123',
    model: 'deepseek-reasoner',
    choices: [
      {
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          reasoning_content: thinkingText,
          content: 'Running tool now.',
          tool_calls: [
            {
              id: 'call_abc',
              type: 'function',
              function: { name: 'read_file', arguments: '{"path":"README.md"}' },
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 42, completion_tokens: 18 },
  };
  const anthResp = core.openAiResponseToAnthropic(oaResp, 'deepseek-reasoner');
  assert.equal(anthResp.type, 'message');
  assert.equal(anthResp.stop_reason, 'tool_use');
  assert.deepEqual(anthResp.content[0], { type: 'thinking', thinking: thinkingText });
  assert.deepEqual(anthResp.content[1], { type: 'text', text: 'Running tool now.' });
  assert.deepEqual(anthResp.content[2], {
    type: 'tool_use',
    id: 'call_abc',
    name: 'read_file',
    input: { path: 'README.md' },
  });
  assert.deepEqual(anthResp.usage, { input_tokens: 42, output_tokens: 18 });

  // 3. OpenAI Request -> Anthropic Request -> OpenAI JSON Response
  const roundTripAnthReq = core.openAiRequestToAnthropic(oaReq, 'claude-sonnet-4-20250514');
  assert.equal(roundTripAnthReq.system, 'You are a careful engineer.');
  assert.equal(roundTripAnthReq.messages[1].content[0].type, 'thinking');
  assert.equal(roundTripAnthReq.messages[1].content[0].thinking, thinkingText);
  assert.equal(roundTripAnthReq.messages[2].content[0].type, 'tool_result');
  assert.equal(roundTripAnthReq.tools[0].name, 'read_file');

  const roundTripOaResp = core.anthropicResponseToOpenAi(anthResp, 'claude-sonnet-4-20250514');
  assert.equal(roundTripOaResp.choices[0].message.reasoning_content, thinkingText);
  assert.equal(roundTripOaResp.choices[0].message.content, 'Running tool now.');
  assert.equal(roundTripOaResp.choices[0].message.tool_calls[0].function.name, 'read_file');
  assert.equal(roundTripOaResp.choices[0].finish_reason, 'tool_calls');

  // 4. OpenAI SSE -> Anthropic SSE (split chunks with reasoning_content + text + tool_calls)
  const oaToAnth = core.createOpenAiToAnthropicSseTransformer('deepseek-reasoner');
  const oaStreamPayload = [
    'data: {"id":"chatcmpl-s1","model":"deepseek-reasoner","choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"Think A "}}]}\n\n',
    'data: {"id":"chatcmpl-s1","model":"deepseek-reasoner","choices":[{"index":0,"delta":{"reasoning_content":"Think B"}}]}\n\n',
    'data: {"id":"chatcmpl-s1","model":"deepseek-reasoner","choices":[{"index":0,"delta":{"content":"Answer"}}]}\n\n',
    'data: {"id":"chatcmpl-s1","model":"deepseek-reasoner","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n',
    'data: {"id":"chatcmpl-s1","model":"deepseek-reasoner","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.md\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
    'data: [DONE]\n\n',
  ].join('');
  // Feed in odd-sized byte slices to verify buffer reassembly across arbitrary boundaries
  let anthSse = '';
  for (let i = 0; i < oaStreamPayload.length; i += 29) {
    anthSse += oaToAnth.push(oaStreamPayload.slice(i, i + 29));
  }
  anthSse += oaToAnth.finish();
  assert.ok(anthSse.includes('event: message_start'));
  assert.ok(anthSse.includes('"type":"thinking_delta","thinking":"Think A "'));
  assert.ok(anthSse.includes('"type":"thinking_delta","thinking":"Think B"'));
  assert.ok(anthSse.includes('"type":"text_delta","text":"Answer"'));
  assert.ok(anthSse.includes('"type":"tool_use","id":"call_1","name":"read_file"'));
  assert.ok(anthSse.includes('"type":"input_json_delta"'));
  assert.ok(anthSse.includes('"stop_reason":"tool_use"'));
  assert.ok(anthSse.includes('event: message_stop'));

  // 5. Anthropic SSE -> OpenAI SSE (thinking_delta -> reasoning_content + tool_use -> tool_calls)
  const anthToOa = core.createAnthropicToOpenAiSseTransformer('claude-sonnet-4-20250514');
  let oaSse = '';
  for (let i = 0; i < anthSse.length; i += 31) {
    oaSse += anthToOa.push(anthSse.slice(i, i + 31));
  }
  oaSse += anthToOa.finish();
  assert.ok(oaSse.includes('"reasoning_content":"Think A "'));
  assert.ok(oaSse.includes('"reasoning_content":"Think B"'));
  assert.ok(oaSse.includes('"content":"Answer"'));
  assert.ok(oaSse.includes('"name":"read_file"'));
  assert.ok(oaSse.includes('"finish_reason":"tool_calls"'));
  assert.ok(oaSse.includes('data: [DONE]'));
});

test('Wave C: ModelGateway masks API keys on read, writes 0600, and preserves blank keys on update', () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-gw-state-'));
  try {
    const gw = new core.ModelGateway({ stateDir: tmpState });
    const secretKey = 'sk-test-secret-key-9876543210';

    const saved = gw.savePools([
      {
        id: 'main',
        name: 'Primary Pool',
        isDefault: true,
        channels: [
          {
            id: 'ch-1',
            name: 'Channel One',
            protocol: 'openai',
            baseUrl: 'http://127.0.0.1:9999/v1',
            apiKey: secretKey,
            priority: 1,
            enabled: true,
          },
        ],
      },
    ]);

    assert.equal(saved[0].channels[0].hasApiKey, true);
    assert.equal(saved[0].channels[0].apiKeyPreview, 'sk-t••••3210');
    assert.equal('apiKey' in saved[0].channels[0], false);
    assert.ok(!JSON.stringify(saved).includes(secretKey), 'public pools must NEVER contain plaintext apiKey');

    const stat = fs.statSync(gw.poolsFilePath);
    if (process.platform !== 'win32') {
      assert.equal(stat.mode & 0o777, 0o600, 'gateway-pools.json must be mode 0600');
    }

    // Re-save with blank apiKey -> must preserve existing stored key
    const updated = gw.savePools([
      {
        id: 'main',
        name: 'Primary Pool Renamed',
        isDefault: true,
        channels: [
          {
            id: 'ch-1',
            name: 'Channel One Updated',
            protocol: 'openai',
            baseUrl: 'http://127.0.0.1:9999/v1',
            apiKey: '',
            priority: 1,
            enabled: true,
          },
        ],
      },
    ]);
    assert.equal(updated[0].channels[0].hasApiKey, true);
    assert.equal(updated[0].channels[0].apiKeyPreview, 'sk-t••••3210');

    // Reload from disk and verify stored secret is preserved
    const diskJson = JSON.parse(fs.readFileSync(gw.poolsFilePath, 'utf-8'));
    assert.equal(diskJson.pools[0].channels[0].apiKey, secretKey);
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('Wave C: cli-config-sync surgical TOML & JSON edit preserves comments/keys and restores byte-for-byte', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-cli-home-'));
  const tmpBackup = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-cli-bak-'));
  try {
    // Prepare Claude settings.json with unrelated keys
    const claudeDir = path.join(tmpHome, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    const claudePath = path.join(claudeDir, 'settings.json');
    const claudeOrig =
      JSON.stringify(
        {
          theme: 'dark',
          permissions: { allow: ['Bash(git status)'] },
          env: {
            EXISTING_VAR: 'keep-me-123',
          },
        },
        null,
        2
      ) + '\n';
    fs.writeFileSync(claudePath, claudeOrig, 'utf-8');

    // Prepare Codex config.toml with comments, blank lines, and unrelated sections
    const codexDir = path.join(tmpHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexPath = path.join(codexDir, 'config.toml');
    const codexOrig = [
      '# Top-level user comment MUST survive verbatim',
      'model = "o3"',
      '# Inline commentary between keys',
      'approval_policy = "on-request"',
      '',
      '[profiles.fast]',
      '# Fast profile comment MUST survive',
      'model = "gpt-4.1-mini"',
      '',
      '[mcp_servers.local]',
      'command = "node"',
      '',
    ].join('\n');
    fs.writeFileSync(codexPath, codexOrig, 'utf-8');

    const syncOpts = {
      homeDir: tmpHome,
      backupDir: tmpBackup,
      gatewayBaseUrl: 'http://127.0.0.1:47831/v1/gateway',
      authToken: 'local-daemon-token-xyz',
    };

    // 1. Preview MUST NOT touch disk
    const claudePreview = core.previewCliSync('claude', syncOpts);
    assert.equal(claudePreview.changed, true);
    assert.ok(claudePreview.unifiedDiff.includes('ANTHROPIC_BASE_URL'));
    assert.equal(fs.readFileSync(claudePath, 'utf-8'), claudeOrig, 'preview must not mutate disk');

    const codexPreview = core.previewCliSync('codex', syncOpts);
    assert.equal(codexPreview.changed, true);
    assert.ok(codexPreview.after.includes('# Top-level user comment MUST survive verbatim'));
    assert.ok(codexPreview.after.includes('# Fast profile comment MUST survive'));
    assert.equal(fs.readFileSync(codexPath, 'utf-8'), codexOrig, 'preview must not mutate disk');

    // 2. Apply Claude sync -> preserves unrelated keys + writes 0600 backup
    const claudeApplied = core.applyCliSync('claude', syncOpts);
    assert.equal(claudeApplied.ok, true);
    assert.equal(claudeApplied.status.synced, true);
    assert.ok(fs.existsSync(claudeApplied.backupPath));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(claudeApplied.backupPath).mode & 0o777, 0o600);
    }
    const claudeAfter = JSON.parse(fs.readFileSync(claudePath, 'utf-8'));
    assert.equal(claudeAfter.theme, 'dark');
    assert.deepEqual(claudeAfter.permissions, { allow: ['Bash(git status)'] });
    assert.equal(claudeAfter.env.EXISTING_VAR, 'keep-me-123');
    assert.equal(claudeAfter.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:47831/v1/gateway');
    assert.equal(claudeAfter.env.ANTHROPIC_AUTH_TOKEN, 'local-daemon-token-xyz');

    // 3. Apply Codex sync -> preserves ALL # comments, blank lines, and unrelated sections verbatim
    const codexApplied = core.applyCliSync('codex', syncOpts);
    assert.equal(codexApplied.ok, true);
    assert.equal(codexApplied.status.synced, true);
    assert.ok(fs.existsSync(codexApplied.backupPath));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(codexApplied.backupPath).mode & 0o777, 0o600);
    }
    const codexAfter = fs.readFileSync(codexPath, 'utf-8');
    assert.ok(codexAfter.includes('# Top-level user comment MUST survive verbatim'));
    assert.ok(codexAfter.includes('# Inline commentary between keys'));
    assert.ok(codexAfter.includes('approval_policy = "on-request"'));
    assert.ok(codexAfter.includes('[profiles.fast]\n# Fast profile comment MUST survive\nmodel = "gpt-4.1-mini"'));
    assert.ok(codexAfter.includes('[mcp_servers.local]\ncommand = "node"'));
    assert.ok(codexAfter.includes('model_provider = "veloswarm"'));
    assert.ok(codexAfter.includes('[model_providers.veloswarm]'));
    assert.ok(codexAfter.includes('base_url = "http://127.0.0.1:47831/v1/gateway/v1"'));

    // 4. Restore byte-for-byte for both Claude and Codex
    const claudeRestored = core.restoreCliSync('claude', { homeDir: tmpHome, backupDir: tmpBackup });
    assert.equal(claudeRestored.ok, true);
    assert.equal(fs.readFileSync(claudePath, 'utf-8'), claudeOrig, 'Claude settings.json must restore byte-for-byte');

    const codexRestored = core.restoreCliSync('codex', { homeDir: tmpHome, backupDir: tmpBackup });
    assert.equal(codexRestored.ok, true);
    assert.equal(fs.readFileSync(codexPath, 'utf-8'), codexOrig, 'Codex config.toml must restore byte-for-byte');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpBackup, { recursive: true, force: true });
  }
});

/* ==========================================================================
   Zero-VM Live Artifact Visual Workbench Extractor Tests
   ========================================================================== */

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function packZipArchive(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const useDeflate = entry.deflate !== false;
    const compBuf = useDeflate ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawBuf);

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0, 6);
    localHdr.writeUInt16LE(method, 8);
    localHdr.writeUInt16LE(0, 10);
    localHdr.writeUInt16LE(0, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(compBuf.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    localParts.push(localHdr, nameBuf, compBuf);

    const cdHdr = Buffer.alloc(46);
    cdHdr.writeUInt32LE(0x02014b50, 0);
    cdHdr.writeUInt16LE(20, 4);
    cdHdr.writeUInt16LE(20, 6);
    cdHdr.writeUInt16LE(0, 8);
    cdHdr.writeUInt16LE(method, 10);
    cdHdr.writeUInt16LE(0, 12);
    cdHdr.writeUInt16LE(0, 14);
    cdHdr.writeUInt32LE(crc, 16);
    cdHdr.writeUInt32LE(compBuf.length, 20);
    cdHdr.writeUInt32LE(rawBuf.length, 24);
    cdHdr.writeUInt16LE(nameBuf.length, 28);
    cdHdr.writeUInt16LE(0, 30);
    cdHdr.writeUInt16LE(0, 32);
    cdHdr.writeUInt16LE(0, 34);
    cdHdr.writeUInt16LE(0, 36);
    cdHdr.writeUInt32LE(0, 38);
    cdHdr.writeUInt32LE(offset, 42);

    cdParts.push(cdHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('artifact-preview: pure-Node PPTX, DOCX, XLSX, CSV, Slide-MD, HTML & SVG extraction + LRU cache', () => {
  const ws = makeTempWorkspace('synapse-artifact-preview-');
  try {
    core.clearArtifactPreviewCache();

    // Extension detection
    assert.equal(core.isPreviewableArtifactPath('reports/deck.pptx'), true);
    assert.equal(core.isPreviewableArtifactPath('docs/brief.docx'), true);
    assert.equal(core.isPreviewableArtifactPath('data/metrics.xlsx'), true);
    assert.equal(core.isPreviewableArtifactPath('data/sales.csv'), true);
    assert.equal(core.isPreviewableArtifactPath('notes/plan.md'), true);
    assert.equal(core.isPreviewableArtifactPath('demo/app.html'), true);
    assert.equal(core.isPreviewableArtifactPath('assets/logo.svg'), true);
    assert.equal(core.isPreviewableArtifactPath('src/index.ts'), false);

    // 1. Real 2-slide PPTX (mixing Deflate and Stored entries + speaker notes + XML entities)
    const pptxBuf = packZipArchive([
      {
        name: 'ppt/slides/slide1.xml',
        deflate: true,
        data: `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>Q4 Growth &amp; Strategy</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:txBody>
        <a:p><a:r><a:t>Revenue grew </a:t></a:r><a:r><a:t>42% YoY</a:t></a:r></a:p>
        <a:p><a:r><a:t>Launched Zero-VM Workbench</a:t></a:r></a:p>
      </p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`,
      },
      {
        name: 'ppt/slides/slide2.xml',
        deflate: false,
        data: `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:txBody>
        <a:p><a:r><a:t>Next Quarter Roadmap</a:t></a:r></a:p>
        <a:p><a:r><a:t>Expand enterprise connectors</a:t></a:r></a:p>
        <a:p><a:r><a:t>Reduce latency &lt; 100ms</a:t></a:r></a:p>
      </p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`,
      },
      {
        name: 'ppt/notesSlides/notesSlide1.xml',
        deflate: true,
        data: `<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>Emphasize enterprise retention rate.</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:notes>`,
      },
    ]);
    const pptxPath = path.join(ws.dir, 'deck.pptx');
    fs.writeFileSync(pptxPath, pptxBuf);
    const pptxPreview = core.extractArtifactPreview(pptxPath, 'deck.pptx');
    assert.ok(pptxPreview);
    assert.equal(pptxPreview.kind, 'slides');
    assert.equal(pptxPreview.metaBadge, '2 页 PPT');
    assert.equal(pptxPreview.slides.length, 2);
    assert.equal(pptxPreview.slides[0].title, 'Q4 Growth & Strategy');
    assert.deepEqual(pptxPreview.slides[0].bullets, [
      'Revenue grew 42% YoY',
      'Launched Zero-VM Workbench',
    ]);
    assert.equal(pptxPreview.slides[0].notes, 'Emphasize enterprise retention rate.');
    assert.equal(pptxPreview.slides[1].title, 'Next Quarter Roadmap');
    assert.deepEqual(pptxPreview.slides[1].bullets, [
      'Expand enterprise connectors',
      'Reduce latency < 100ms',
    ]);

    // 2. Real DOCX (Heading1 + paragraph + table)
    const docxBuf = packZipArchive([
      {
        name: 'word/document.xml',
        deflate: true,
        data: `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Architecture Brief</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Zero-VM preview runs in pure Node &amp; stays fast.</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Format</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Status</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>PPTX</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Supported</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`,
      },
    ]);
    const docxPath = path.join(ws.dir, 'brief.docx');
    fs.writeFileSync(docxPath, docxBuf);
    const docxPreview = core.extractArtifactPreview(docxPath, 'brief.docx');
    assert.ok(docxPreview);
    assert.equal(docxPreview.kind, 'document');
    assert.ok(docxPreview.markdown.includes('# Architecture Brief'));
    assert.ok(docxPreview.markdown.includes('Zero-VM preview runs in pure Node & stays fast.'));
    assert.ok(docxPreview.markdown.includes('| Format | Status |'));
    assert.ok(docxPreview.markdown.includes('| PPTX | Supported |'));
    assert.ok(docxPreview.metaBadge.startsWith('Word · '));

    // 3. Real XLSX (sharedStrings + inlineStr + numeric + sparse column ref C2)
    const xlsxBuf = packZipArchive([
      {
        name: 'xl/sharedStrings.xml',
        deflate: true,
        data: `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <si><t>Product</t></si>
  <si><t>Region</t></si>
  <si><t>ARR</t></si>
  <si><t>VeloSwarm</t></si>
  <si><t>APAC</t></si>
</sst>`,
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        deflate: true,
        data: `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="s"><v>2</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>3</v></c>
      <c r="B2" t="s"><v>4</v></c>
      <c r="C2"><v>125000</v></c>
    </row>
    <row r="3">
      <c r="A3" t="inlineStr"><is><t>Synapse &amp; Co</t></is></c>
      <c r="C3"><v>98000</v></c>
    </row>
  </sheetData>
</worksheet>`,
      },
    ]);
    const xlsxPath = path.join(ws.dir, 'revenue.xlsx');
    fs.writeFileSync(xlsxPath, xlsxBuf);
    const xlsxPreview = core.extractArtifactPreview(xlsxPath, 'revenue.xlsx');
    assert.ok(xlsxPreview);
    assert.equal(xlsxPreview.kind, 'table');
    assert.deepEqual(xlsxPreview.headers, ['Product', 'Region', 'ARR']);
    assert.deepEqual(xlsxPreview.rows, [
      ['VeloSwarm', 'APAC', '125000'],
      ['Synapse & Co', '', '98000'],
    ]);
    assert.equal(xlsxPreview.metaBadge, 'Excel · 2 行 × 3 列');

    // 4. CSV with quoted commas, escaped quotes, and embedded newline
    const csvPath = path.join(ws.dir, 'customers.csv');
    fs.writeFileSync(
      csvPath,
      [
        'Name,Location,Note',
        '"Acme, Inc.","San Francisco, CA","Says ""hello"""',
        '"Beta Corp","Tokyo, JP","Line1',
        'Line2"',
      ].join('\n'),
      'utf8'
    );
    const csvPreview = core.extractArtifactPreview(csvPath, 'customers.csv');
    assert.ok(csvPreview);
    assert.equal(csvPreview.kind, 'table');
    assert.deepEqual(csvPreview.headers, ['Name', 'Location', 'Note']);
    assert.deepEqual(csvPreview.rows[0], ['Acme, Inc.', 'San Francisco, CA', 'Says "hello"']);
    assert.deepEqual(csvPreview.rows[1], ['Beta Corp', 'Tokyo, JP', 'Line1\nLine2']);
    assert.equal(csvPreview.metaBadge, '表格 · 2 行 × 3 列');

    // 5. Multi-slide Markdown with `---`
    const slideMdPath = path.join(ws.dir, 'pitch-deck.md');
    fs.writeFileSync(
      slideMdPath,
      [
        '---',
        'marp: true',
        '---',
        '# Vision',
        '- Instant Zero-VM previews',
        '- Multi-agent visual workbench',
        '',
        '---',
        '## Architecture',
        '- Pure Node stdlib ZIP/XML parser',
        '- 64-entry mtime LRU cache',
        '<!-- Speaker note for architecture slide -->',
      ].join('\n'),
      'utf8'
    );
    const slideMdPreview = core.extractArtifactPreview(slideMdPath, 'pitch-deck.md');
    assert.ok(slideMdPreview);
    assert.equal(slideMdPreview.kind, 'slides');
    assert.equal(slideMdPreview.metaBadge, '2 页幻灯片');
    assert.equal(slideMdPreview.slides.length, 2);
    assert.equal(slideMdPreview.slides[0].title, 'Vision');
    assert.deepEqual(slideMdPreview.slides[0].bullets, [
      'Instant Zero-VM previews',
      'Multi-agent visual workbench',
    ]);
    assert.equal(slideMdPreview.slides[1].title, 'Architecture');
    assert.equal(slideMdPreview.slides[1].notes, 'Speaker note for architecture slide');

    // 6. Normal Markdown, HTML, SVG & mtime cache hit
    const htmlPath = path.join(ws.dir, 'demo.html');
    fs.writeFileSync(htmlPath, '<!doctype html><html><body><h1>Hi</h1></body></html>', 'utf8');
    const htmlPreview = core.extractArtifactPreview(htmlPath, 'demo.html');
    assert.ok(htmlPreview);
    assert.equal(htmlPreview.kind, 'html');
    assert.equal(htmlPreview.metaBadge, '交互式网页');
    // Cached repeat call returns same object reference
    const htmlPreviewCached = core.extractArtifactPreview(htmlPath, 'demo.html');
    assert.equal(htmlPreviewCached, htmlPreview);

    const svgPath = path.join(ws.dir, 'chart.svg');
    fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>', 'utf8');
    const svgPreview = core.extractArtifactPreview(svgPath, 'chart.svg');
    assert.ok(svgPreview);
    assert.equal(svgPreview.kind, 'image');
    assert.ok(svgPreview.imageDataUrl.startsWith('data:image/svg+xml;base64,'));
    assert.equal(svgPreview.metaBadge, 'SVG 图像');
  } finally {
    core.clearArtifactPreviewCache();
    ws.cleanup();
  }
});

test('work-scanner: discovers real dirty git repos, sibling projects, and recent working docs', async () => {
  const { execFileSync } = await import('node:child_process');
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'work-scan-test-'));
  try {
    const managedRepo = path.join(parent, 'alpha-app');
    const siblingRepo = path.join(parent, 'beta-service');
    fs.mkdirSync(managedRepo, { recursive: true });
    fs.mkdirSync(siblingRepo, { recursive: true });
    fs.writeFileSync(path.join(managedRepo, 'package.json'), '{"name":"alpha-app"}', 'utf8');
    fs.writeFileSync(path.join(managedRepo, 'launch_plan.md'), '# Launch Plan\n\nReal content.', 'utf8');
    fs.writeFileSync(path.join(siblingRepo, 'package.json'), '{"name":"beta-service"}', 'utf8');
    execFileSync('git', ['init', '-b', 'main'], { cwd: siblingRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(siblingRepo, 'dirty.ts'), 'export const x = 1;\n', 'utf8');

    const report = core.scanLocalActiveWork({
      registeredWorkspaces: [{ id: 'ws_alpha', name: 'alpha-app', basePath: managedRepo, kind: 'vscode' }],
      homeDir: path.join(parent, 'fake-home'),
      extraRoots: [parent],
    });
    const beta = report.projects.find((p) => p.name === 'beta-service');
    const alpha = report.projects.find((p) => p.name === 'alpha-app');
    assert.ok(beta, 'sibling dirty git repo must be discovered');
    assert.equal(beta.kind, 'git');
    assert.equal(beta.alreadyManaged, false);
    assert.ok(beta.dirtyCount >= 1);
    assert.ok(alpha && alpha.alreadyManaged);
    assert.ok(report.documents.some((d) => d.name === 'launch_plan.md'));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('browser-runtime: browserHumanWheel uses synchronous DOM scroll instead of mouseWheel overscroll', async () => {
  const { manager, pageSession } = createMockBrowserHarness();
  try {
    await manager.attachOrLaunchSession({ runId: 'run_wh', workerId: 'wrk_wh', profileMode: 'isolated' });
    const res = await manager.browserHumanWheel('wrk_wh', 400, 300, 0, 240);
    assert.equal(res.ok, true);
    assert.equal(
      pageSession.calls.some((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseWheel'),
      false,
      'must not dispatch buggy headless mouseWheel event'
    );
    assert.ok(
      pageSession.calls.some(
        (c) => c.method === 'Runtime.evaluate' && String(c.params.expression || '').includes('scrollTo')
      )
    );
  } finally {
    await manager.closeAllBrowsers();
  }
});

test('work-scanner: scanDshOfflineSessions & scanQClawOfflineSessions recover uninstalled residual history', () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-offline-agents-'));
  try {
    const projectDir = path.join(fakeHome, 'demo-project');
    fs.mkdirSync(projectDir, { recursive: true });

    const dshDir = path.join(fakeHome, '.dsh', 'storages', 'session_projcache', 'sessions');
    fs.mkdirSync(dshDir, { recursive: true });
    fs.writeFileSync(
      path.join(dshDir, 'session-abc123.json'),
      JSON.stringify({
        version: 1,
        record: {
          identity: { createdAt: Date.now() - 3600_000, cwd: projectDir },
          rows: {
            title: { val: '渗透复测报告汇总' },
            titleInput: { val: { first: { text: '请整理全部复测项' }, count: 3 } },
          },
        },
      }),
      'utf8'
    );
    // Empty session should be ignored
    fs.writeFileSync(
      path.join(dshDir, 'session-empty.json'),
      JSON.stringify({ version: 1, record: { identity: { createdAt: Date.now() }, rows: { title: { val: null } } } }),
      'utf8'
    );

    const qclawDir = path.join(fakeHome, '.qclaw', 'agents', 'main', 'sessions');
    fs.mkdirSync(qclawDir, { recursive: true });
    fs.writeFileSync(
      path.join(qclawDir, 'sessions.json'),
      JSON.stringify({
        'agent:main:main:heartbeat': { sessionId: 'hb', updatedAt: Date.now(), label: 'heartbeat' },
        'agent:main:main': { sessionId: 'qc1', updatedAt: Date.now() - 60_000, label: 'OSINT 工具清单 [n:main]' },
      }),
      'utf8'
    );

    const dshTasks = core.scanDshOfflineSessions(fakeHome, 10);
    assert.equal(dshTasks.length, 1);
    assert.equal(dshTasks[0].agentId, 'dsh');
    assert.equal(dshTasks[0].title, '渗透复测报告汇总');
    assert.equal(dshTasks[0].projectExists, true);

    const qclawTasks = core.scanQClawOfflineSessions(fakeHome, 10);
    assert.equal(qclawTasks.length, 1);
    assert.equal(qclawTasks[0].agentId, 'qclaw');
    assert.equal(qclawTasks[0].title, 'OSINT 工具清单');

    const combined = core.scanAdditionalOfflineAgentSessions(fakeHome);
    assert.equal(combined.length, 2);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('agent-health: classifyAgentProbeError maps auth, dead proxy, and timeout accurately', () => {
  const wb = core.classifyAgentProbeError('workbuddy', 'Authentication required. Please use /login command');
  assert.equal(wb.status, 'needs-auth');
  assert.equal(wb.fixCommand, 'CODEBUDDY_FORCE_LITE_WB_BUNDLE=1 workbuddy /login');

  const copilot = core.classifyAgentProbeError('copilot', 'Error: No authentication information found');
  assert.equal(copilot.status, 'needs-auth');
  assert.equal(copilot.fixCommand, 'copilot');

  const gem = core.classifyAgentProbeError('gemini', 'HTTP 401: The bound service account is deleted or disabled');
  assert.equal(gem.status, 'needs-auth');
  assert.equal(gem.fixCommand, 'gemini');

  const grok = core.classifyAgentProbeError('grok', 'error sending request for url (http://127.0.0.1:8000/v1/responses)');
  assert.equal(grok.status, 'unreachable');
  assert.ok(grok.summary.includes('127.0.0.1:8000'));

  const to = core.classifyAgentProbeError('claude', 'timeout after 25s');
  assert.equal(to.status, 'unreachable');
});

test('agent-health: detectLocalPreflightHealth detects closed loopback port and probeDiscoveredAgentHealth tests API', async () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-health-preflight-'));
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if (auth === 'Bearer valid-key') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
    } else {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  // Pick a closed ephemeral port
  const closedSrv = http.createServer();
  await new Promise((resolve) => closedSrv.listen(0, '127.0.0.1', resolve));
  const closedPort = closedSrv.address().port;
  await new Promise((resolve) => closedSrv.close(resolve));

  try {
    const grokDir = path.join(fakeHome, '.grok');
    fs.mkdirSync(grokDir, { recursive: true });
    fs.writeFileSync(path.join(grokDir, 'config.toml'), `base_url = "http://127.0.0.1:${closedPort}/v1"\n`, 'utf8');

    const preflight = await core.detectLocalPreflightHealth(
      { id: 'grok', driver: 'generic-cli', runnable: true },
      fakeHome
    );
    assert.ok(preflight);
    assert.equal(preflight.status, 'unreachable');
    assert.ok(preflight.summary.includes(String(closedPort)));

    const okProbe = await core.probeDiscoveredAgentHealth({
      id: 'mock-api',
      name: 'Mock API',
      vendor: 'Mock',
      accentColor: '#000',
      driver: 'api-provider',
      tier: 'api-ready',
      runnable: true,
      healthNote: 'ok',
      specialtyTags: [],
      apiProviderId: 'custom',
      apiBaseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'valid-key',
      defaultModel: 'mock-model',
    });
    assert.equal(okProbe.status, 'verified');
    assert.ok(typeof okProbe.latencyMs === 'number' && okProbe.latencyMs >= 1);

    const badProbe = await core.probeDiscoveredAgentHealth({
      id: 'mock-api-bad',
      name: 'Mock API Bad',
      vendor: 'Mock',
      accentColor: '#000',
      driver: 'api-provider',
      tier: 'api-ready',
      runnable: true,
      healthNote: 'ok',
      specialtyTags: [],
      apiProviderId: 'custom',
      apiBaseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'wrong-key',
      defaultModel: 'mock-model',
    });
    assert.equal(badProbe.status, 'needs-auth');
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test('orca-agent pillar 1: context-compactor disk spill, soft-landing checkpoints, and immutable message 0 compaction', () => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-spill-test-'));
  try {
    const bigText = 'HEAD_MARKER\n' + 'x'.repeat(12000) + '\nTAIL_MARKER';
    const spilled = core.spillOversizedToolOutput('run_command', 'call_1', bigText, { spillDir });
    assert.equal(spilled.spilled, true);
    assert.ok(spilled.spillPath && fs.existsSync(spilled.spillPath));
    assert.ok(spilled.content.includes('HEAD_MARKER') && spilled.content.includes('TAIL_MARKER'));
    assert.ok(spilled.content.includes(spilled.spillPath));

    assert.ok(core.buildSoftLandingReminder(12));
    assert.ok(core.buildSoftLandingReminder(6));
    assert.ok(core.buildSoftLandingReminder(3));
    assert.equal(core.buildSoftLandingReminder(10), null);

    const msgs = [
      { role: 'system', content: 'IMMUTABLE_PREFIX' },
      { role: 'user', content: 'Build feature X' },
      ...Array.from({ length: 20 }, (_, idx) => ({
        role: idx % 2 === 0 ? 'assistant' : 'tool',
        content: idx % 2 === 0 ? `Step ${idx} thinking` : `Output ${idx} ${'y'.repeat(4000)}`,
        ...(idx % 2 === 0 ? { tool_calls: [{ id: `tc_${idx}`, type: 'function', function: { name: 'read_file', arguments: '{}' } }] } : { tool_call_id: `tc_${idx - 1}` }),
      })),
    ];
    const compacted = core.compactToolLoopMessages(msgs, { force: true, targetTailTokens: 4000 });
    assert.equal(compacted.compacted, true);
    assert.equal(compacted.messages[0].content, 'IMMUTABLE_PREFIX');
    assert.ok(compacted.messages.length < msgs.length);
  } finally {
    fs.rmSync(spillDir, { recursive: true, force: true });
  }
});

test('magpie pillar 2: OpenAI Responses translator, comment-preserving JSONC splice, and 5-CLI sync targets', () => {
  const chatReq = core.responsesRequestToOpenAiChat({
    model: 'codex-alias',
    instructions: 'Be brief',
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'Ping' }] }],
    max_output_tokens: 64,
  });
  assert.equal(chatReq.model, 'codex-alias');
  assert.equal(chatReq.messages[0].role, 'system');
  assert.equal(chatReq.messages[1].content, 'Ping');

  const respJson = core.openAiChatToResponsesJson(
    { id: 'cmpl_1', model: 'upstream-real', choices: [{ message: { role: 'assistant', content: 'Pong' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
    'codex-alias'
  );
  assert.equal(respJson.model, 'codex-alias');
  assert.equal(respJson.output_text, 'Pong');

  const jsoncInput = '{\n  // user comment must survive\n  "keep": true,\n  "env": {\n    "EXISTING": "1"\n  }\n}\n';
  const spliced = core.spliceJsoncKeys(jsoncInput, { env: { EXISTING: '1', ANTHROPIC_BASE_URL: 'http://127.0.0.1:47831/v1/gateway' } });
  assert.ok(spliced.includes('// user comment must survive'), 'JSONC comment must be preserved verbatim');
  assert.ok(spliced.includes('"keep": true'));
  assert.ok(spliced.includes('ANTHROPIC_BASE_URL'));

  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-cli5-'));
  try {
    const targets = core.listCliSyncTargets({ homeDir: fakeHome, backupDir: path.join(fakeHome, 'backups') });
    assert.deepEqual(targets.map((t) => t.target), ['claude', 'codex', 'opencode', 'gemini', 'workbuddy']);
    const codexPreview = core.previewCliSync('codex', {
      homeDir: fakeHome,
      backupDir: path.join(fakeHome, 'backups'),
      gatewayBaseUrl: 'http://127.0.0.1:47831/v1/gateway',
      authToken: 'test-token',
    });
    assert.ok(codexPreview.after.includes('wire_api = "responses"'));
    assert.ok(codexPreview.after.includes('# veloswarm-managed'));
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('orca desktop & proactive pillar 3+4: worktree deletion capture, Design Mode inspectElementAt, and proactive digest/parser', async () => {
  const fakeWs = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-proactive-'));
  try {
    fs.mkdirSync(path.join(fakeWs, '已发布'), { recursive: true });
    fs.writeFileSync(path.join(fakeWs, 'README.md'), '# Acme Tech Blog\nFocus on engineering architecture and security.', 'utf8');
    fs.writeFileSync(path.join(fakeWs, '已发布', '2026-12-01-mcp-risk.md'), '# MCP Supply Chain Risk Analysis', 'utf8');

    const digest = core.collectWorkspaceProactiveDigest('ws_demo', 'TechBlog', 'obsidian-vault', fakeWs);
    assert.equal(digest.detectedStyle, 'content-creator');
    assert.ok(digest.summaryText.includes('Acme Tech Blog'));

    const parsed = core.parseProactiveProposalsFromLlm(
      '[{"title":"紧急解析新漏洞","category":"热点选题","priority":"high","rationale":"高关注度","evidence":["README.md"],"suggestedTitle":"新漏洞选题","suggestedObjective":"产出三篇选题大纲"}]',
      digest
    );
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].priority, 'high');
    assert.equal(parsed[0].status, 'pending');

    // Design Mode inspectElementAt with mock browser session + URL query token stripping
    const mockSession = new core.MockCdpSession();
    mockSession.setResponder((method) => {
      if (method === 'Target.createTarget') return { targetId: 't_design_1' };
      if (method === 'Target.attachToTarget') return { sessionId: 'sess_design_1' };
      if (method === 'Runtime.evaluate') {
        return {
          result: {
            result: {
              type: 'string',
              value: JSON.stringify({
                selector: 'button[data-testid="submit-btn"]',
                domPath: 'form > button[data-testid="submit-btn"]',
                tag: 'button',
                text: '立即提交 Bearer secret_token_1234567890',
                componentName: 'SubmitFooter',
                url: 'https://app.example.com/edit?token=should_be_stripped#hash',
                rect: { x: 100, y: 200, width: 120, height: 36 },
                styles: { display: 'inline-flex', color: 'rgb(255, 255, 255)' },
              }),
            },
          },
        };
      }
      return {};
    });
    const bm = new core.VeloBrowserManager({
      launcher: new core.MockBrowserLauncher(),
      sessionFactory: () => mockSession,
    });
    try {
      await bm.attachOrLaunchSession({ runId: 'run_d', workerId: 'wrk_d', profileMode: 'isolated' });
      const res = await bm.inspectElementAt('wrk_d', 120, 210);
      assert.equal(res.ok, true);
      assert.equal(res.element.selector, 'button[data-testid="submit-btn"]');
      assert.equal(res.element.componentName, 'SubmitFooter');
      assert.equal(res.element.url, 'https://app.example.com/edit');
      assert.ok(!res.element.text.includes('secret_token_1234567890'));
    } finally {
      await bm.closeAllBrowsers();
    }
  } finally {
    fs.rmSync(fakeWs, { recursive: true, force: true });
  }
});

test('openai-api stability: immediate abort never crashes process and transient HTTP 429 auto-retries', async () => {
  const http = await import('node:http');
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (hits === 1) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'rate limit burst' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Recovered OK' }, finish_reason: 'stop' }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openai-stab-'));
  try {
    const settings = {
      ...core.DEFAULT_SETTINGS,
      apiProvider: 'custom',
      apiBaseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'test-key',
      apiModel: 'test-model',
    };
    // 1. Immediate abort must reject cleanly with EngineAbortedError and ZERO unhandled ClientRequest 'error'
    const execAbort = core.runOpenAiApiEngine({
      prompt: 'hello',
      contextBlock: '',
      history: [],
      cwd: tmpDir,
      settings,
      extraEnv: { VELOSWARM_RUN_ID: 'run_stab', VELOSWARM_WORKER_ID: 'wrk_stab' },
    });
    execAbort.abort();
    await assert.rejects(() => execAbort.promise, /Abort|中止/i);

    // 2. Transient HTTP 429 on first attempt automatically retries and succeeds
    hits = 0;
    const execRetry = core.runOpenAiApiEngine({
      prompt: 'say ok',
      contextBlock: '',
      history: [],
      cwd: tmpDir,
      settings,
      extraEnv: { VELOSWARM_RUN_ID: 'run_stab2', VELOSWARM_WORKER_ID: 'wrk_stab2' },
    });
    const out = await execRetry.promise;
    assert.equal(hits, 2, 'must retry once after transient HTTP 429');
    assert.ok(out.reply.includes('Recovered OK'));
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
