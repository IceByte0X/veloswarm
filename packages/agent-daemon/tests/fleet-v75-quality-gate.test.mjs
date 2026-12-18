import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import {
  MockBrowserLauncher,
  MockEgoSpaceAdapter,
  VeloBrowserManager,
  evaluateDeliverableQualityGate,
  formatQualityGateReceipt,
  startAgentDaemon,
} from '../dist/daemon.mjs';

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

/** Build a real valid PNG buffer of width x height (RGBA) with proper CRC32 chunks. */
function buildRealPng(width, height) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const makeChunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowSize = 1 + width * 4;
  const raw = Buffer.alloc(rowSize * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowSize;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const p = rowStart + 1 + x * 4;
      raw[p] = (x * 7 + y * 3) & 0xff;
      raw[p + 1] = (x * 5 + 80) & 0xff;
      raw[p + 2] = (y * 9 + 120) & 0xff;
      raw[p + 3] = 255;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, makeChunk('IHDR', ihdr), makeChunk('IDAT', idat), makeChunk('IEND', Buffer.alloc(0))]);
}

async function waitForRunCondition(url, token, wsId, runId, predicate, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  let lastRun = null;
  while (Date.now() < deadline) {
    const res = await fetchJson(`${url}/v1/workspaces/${wsId}/fleet/runs/${runId}`, {
      headers: authHeaders(token),
    });
    if (res.status === 200 && res.json?.run) {
      lastRun = res.json.run;
      if (predicate(lastRun)) return lastRun;
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(
    `Timed out waiting for FleetRun condition. Last status=${lastRun?.status}, workers=${JSON.stringify(
      (lastRun?.workers || []).map((w) => ({
        title: w.title,
        status: w.status,
        engine: w.engineMode,
        progress: w.progress,
        gatePassed: w.qualityGateReport?.passed,
      }))
    )}`
  );
}

describe('VeloSwarm v7.5 Quality Gate, Team Blueprint & Ego-Space Takeover', () => {
  it('catches undeclared files, v1 temp conflicts, broken/placeholder images, AI clichés, bold lists, shallow docs, and failing commands', async () => {
    const wsDir = makeTempDir('veloswarm-v75-qg-unit-');
    try {
      fs.mkdirSync(path.join(wsDir, 'docs'), { recursive: true });
      fs.mkdirSync(path.join(wsDir, 'assets'), { recursive: true });

      // 1x1 placeholder PNG
      fs.writeFileSync(path.join(wsDir, 'assets', 'tiny.png'), buildRealPng(1, 1));
      // Stray v1 temp file & undeclared file
      fs.writeFileSync(path.join(wsDir, 'docs', 'guide_v1.md'), '# draft\n', 'utf8');
      fs.writeFileSync(path.join(wsDir, 'docs', 'extra.txt'), 'stray', 'utf8');
      // Problematic markdown deliverable
      fs.writeFileSync(
        path.join(wsDir, 'docs', 'guide.md'),
        [
          '# 实战指南',
          '综上所述，值得注意的是，这不仅是一个工具，而是全新范式。',
          '![缺失截图](../assets/missing.png)',
          '![占位图](../assets/tiny.png)',
          '[断链文档](./not-found.md)',
          '- **第一步**：打开页面',
          '- **第二步**：点击按钮',
          '- **第三步**：填写表单',
          '- **第四步**：检查结果',
          '- **第五步**：导出报告',
        ].join('\n'),
        'utf8'
      );

      const badReport = await evaluateDeliverableQualityGate({
        workspaceRoot: wsDir,
        manifest: {
          outputDir: 'docs',
          allowedFiles: ['docs/guide.md'],
          requiredAssets: ['assets/step1.png'],
          writingStyle: {
            antiAiTone: true,
            minDocLines: 20,
          },
          verifyCommands: ['node -e "process.exit(1)"'],
        },
        touchedFiles: ['docs/guide.md'],
      });

      assert.equal(badReport.passed, false);
      const codes = new Set(badReport.issues.map((i) => i.code));
      assert.ok(codes.has('TEMP_ARTIFACT'), 'should catch guide_v1.md');
      assert.ok(codes.has('UNDECLARED_FILE'), 'should catch extra.txt');
      assert.ok(codes.has('MISSING_REQUIRED_ASSET'), 'should catch missing assets/step1.png');
      assert.ok(codes.has('BROKEN_IMAGE'), 'should catch missing.png');
      assert.ok(codes.has('EMPTY_OR_PLACEHOLDER_IMAGE'), 'should catch 1x1 tiny.png');
      assert.ok(codes.has('BROKEN_LINK'), 'should catch broken local link');
      assert.ok(codes.has('AI_CLICHE'), 'should catch AI cliché text');
      assert.ok(codes.has('BOLD_LIST_OVERUSE'), 'should catch mechanical bold-label list');
      assert.ok(codes.has('SHALLOW_OUTLINE'), 'should catch shallow doc line count');
      assert.ok(codes.has('VERIFY_CMD_FAILED'), 'should catch non-zero verify command');
      assert.ok(formatQualityGateReceipt(badReport).includes('[QUALITY GATE RECEIPT] status=FAIL'));

      // Now fix everything and re-run
      fs.unlinkSync(path.join(wsDir, 'docs', 'guide_v1.md'));
      fs.unlinkSync(path.join(wsDir, 'docs', 'extra.txt'));
      fs.writeFileSync(path.join(wsDir, 'assets', 'step1.png'), buildRealPng(64, 48));
      const cleanLines = [
        '# 本地环境部署与操作手册',
        '',
        '本手册按实际操作顺序整理，每一步都在本机验证通过。',
        '',
        '## 第一步：打开工作台并检查界面',
        '',
        '启动客户端后，进入右侧工作区列表并确认连接状态为绿色。',
        '![步骤一界面截图](../assets/step1.png)',
        '',
        '## 第二步：核对运行目录与权限',
        '',
        '在终端执行一次目录核查，确保配置文件位于工作区根目录。',
        '如果遇到端口冲突，可手动指定临时端口重新拉起。',
        '',
        '## 第三步：核对日志并保存结果',
        '',
        '检查控制台没有报错输出后，将最终产物归档到指定路径。',
        '普通清单示例：',
        '- 检查本地端口是否监听',
        '- 核对生成的图片可以正常打开',
        '- 确认输出文档无多余草稿',
        '- 核实命令返回码为 0',
        '- 备份配置并结束任务',
        '',
        '以上步骤完成后即可直接交付使用。',
      ];
      fs.writeFileSync(path.join(wsDir, 'docs', 'guide.md'), cleanLines.join('\n'), 'utf8');

      const goodReport = await evaluateDeliverableQualityGate({
        workspaceRoot: wsDir,
        manifest: {
          outputDir: 'docs',
          allowedFiles: ['docs/guide.md'],
          requiredAssets: ['assets/step1.png'],
          writingStyle: {
            antiAiTone: true,
            minDocLines: 15,
          },
          verifyCommands: ['node -e "process.exit(0)"'],
        },
        touchedFiles: ['docs/guide.md'],
      });

      assert.equal(goodReport.passed, true, `expected pass, got issues: ${JSON.stringify(goodReport.issues)}`);
      assert.equal(goodReport.issues.length, 0);
      assert.ok(formatQualityGateReceipt(goodReport).includes('[QUALITY GATE RECEIPT] status=PASS'));
    } finally {
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('runs full heterogeneous multi-agent E2E: humanizer skill match -> broken screenshot & AI-cliché gate bounce -> fix & screenshot save -> cross-model verify PASS -> zero orphans', async () => {
    const stateDir = makeTempDir('veloswarm-v75-e2e-state-');
    const wsDir = makeTempDir('veloswarm-v75-e2e-ws-');

    // Seed workspace local skills: humanizer (should match writing worker) + pentest-recon (must NOT match writing worker)
    fs.mkdirSync(path.join(wsDir, '.claude', 'skills', 'humanizer'), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, '.claude', 'skills', 'humanizer', 'SKILL.md'),
      [
        '---',
        'name: humanizer',
        'description: Rewrite AI-sounding Chinese and English articles, guides, and courseware into natural human writing.',
        '---',
        '# Humanizer',
        'Write clearly and plainly like an experienced engineer. Avoid clichés.',
      ].join('\n'),
      'utf8'
    );
    fs.mkdirSync(path.join(wsDir, '.claude', 'skills', 'pentest-recon'), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, '.claude', 'skills', 'pentest-recon', 'SKILL.md'),
      [
        '---',
        'name: pentest-recon',
        'description: Offensive reconnaissance and vulnerability scanning for authorized pentest exercises.',
        '---',
        '# Pentest Recon',
      ].join('\n'),
      'utf8'
    );

    let coordTurn = 0;
    let writerTurn = 0;
    let verifierTurn = 0;
    const seenWriterPrompts = [];
    const seenEnginesByRole = new Map();

    const mockEngineExecutor = (mode, req, callbacks = {}) => {
      const promise = (async () => {
        const ctx = String(req.contextBlock || '');
        const prompt = String(req.prompt || '');
        const isCoordinator = ctx.includes('Autonomous Fleet Coordinator Agent');
        const isVerifier = ctx.includes('roleKind="verify"');

        if (isCoordinator) {
          coordTurn += 1;
          if (coordTurn === 1) {
            return {
              reply: [
                '已按异构专长拆分为写作岗（teleagent）与独立验收岗（claude）。',
                '```fleet-actions',
                JSON.stringify([
                  { action: 'layout', layout: 'pipeline', reason: '写作与跨模型独立验收流水线' },
                  {
                    action: 'spawn',
                    role: '课件与实战手册写作岗',
                    roleKind: 'implement',
                    title: '实战手册写手',
                    engineMode: 'teleagent',
                    objective: '撰写 docs/courseware.md 实战操作教程并截取真实页面步骤图到 assets/step1.png',
                  },
                  {
                    action: 'spawn',
                    role: '跨模型独立验收员',
                    roleKind: 'verify',
                    title: '独立验收员',
                    engineMode: 'claude',
                    dependsOn: ['实战手册写手'],
                    objective: '独立复核 docs/courseware.md 与 assets/step1.png 是否真实完整',
                  },
                ]),
                '```',
              ].join('\n'),
              thinking: '',
              durationSec: 0.02,
              engineTag: mode,
            };
          }
          return {
            reply: [
              '所有交付物已通过确定性质量门禁与跨模型验收。',
              '```fleet-actions',
              JSON.stringify([{ action: 'complete', summary: '实战手册与真实截图已完成交付并通过验收。' }]),
              '```',
            ].join('\n'),
            thinking: '',
            durationSec: 0.02,
            engineTag: mode,
          };
        }

        if (isVerifier) {
          verifierTurn += 1;
          seenEnginesByRole.set('verify', mode);
          return {
            reply: 'PASS：已核验 docs/courseware.md 文字自然、结构完整，且 assets/step1.png 为有效真实 PNG 截图。',
            thinking: '',
            durationSec: 0.02,
            engineTag: mode,
          };
        }

        // Writing worker
        writerTurn += 1;
        seenEnginesByRole.set('writer', mode);
        seenWriterPrompts.push(`${ctx}\n${prompt}`);
        fs.mkdirSync(path.join(wsDir, 'docs'), { recursive: true });

        if (writerTurn === 1) {
          // Turn 1: intentionally broken screenshot reference, stray v1 temp file, and AI clichés
          fs.writeFileSync(path.join(wsDir, 'docs', 'courseware_v1.md'), '# draft v1', 'utf8');
          fs.writeFileSync(
            path.join(wsDir, 'docs', 'courseware.md'),
            [
              '# Day 01 实操教程',
              '综上所述，值得注意的是，这不仅是一份教程，而是降维打击的抓手。',
              '![登录步骤截图](../assets/step1.png)',
            ].join('\n'),
            'utf8'
          );
          callbacks.onToolCall?.('write_file', 'Write docs/courseware.md', 'docs/courseware.md');
          return {
            reply: '初稿已写入 docs/courseware.md。',
            thinking: '',
            durationSec: 0.02,
            engineTag: mode,
          };
        }

        // Turn 2 (after deterministic quality-gate bounce): save real PNG (as browser_screenshot save_path would), remove v1 draft, rewrite clean prose
        assert.ok(prompt.includes('SYSTEM QUALITY GATE REJECTION'), 'writer turn 2 should receive quality gate rejection');
        assert.ok(prompt.includes('BROKEN_IMAGE') || prompt.includes('MISSING_REQUIRED_ASSET'));
        if (fs.existsSync(path.join(wsDir, 'docs', 'courseware_v1.md'))) {
          fs.unlinkSync(path.join(wsDir, 'docs', 'courseware_v1.md'));
        }
        fs.mkdirSync(path.join(wsDir, 'assets'), { recursive: true });
        fs.writeFileSync(path.join(wsDir, 'assets', 'step1.png'), buildRealPng(128, 96));
        callbacks.onToolCall?.('browser_screenshot', 'Saved screenshot to assets/step1.png', 'assets/step1.png');

        fs.writeFileSync(
          path.join(wsDir, 'docs', 'courseware.md'),
          [
            '# Day 01 本地环境配置与操作步骤',
            '',
            '下面按实际操作顺序说明如何在本地启动工作台并核对运行状态。',
            '',
            '## 1. 启动应用并确认连接',
            '双击打开桌面应用，观察左上角状态指示灯变为绿色，表示本地服务已经正常就绪。',
            '![应用启动界面截图](../assets/step1.png)',
            '',
            '## 2. 创建首个练习目录',
            '在左侧点击新建工作区，选择一个空文件夹，确认文件树正常加载。',
            '',
            '## 3. 核对输出文件',
            '运行完成后打开输出目录，检查文档与图片均已落盘且没有残余草稿文件。',
            '遇到路径报错时，先确认文件名大小写与相对路径层级是否一致。',
          ].join('\n'),
          'utf8'
        );
        callbacks.onToolCall?.('write_file', 'Update docs/courseware.md', 'docs/courseware.md');

        return {
          reply: '已按质量门禁清单补齐 assets/step1.png 真实截图、清理多余草稿并完成自然表达改写。',
          thinking: '',
          durationSec: 0.02,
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
        body: JSON.stringify({ basePath: wsDir, name: 'V75 E2E', kind: 'folder' }),
      });
      const wsId = reg.json.workspace.id;

      const createRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          title: 'V75 课件质量门禁联调',
          objective: '编写 Day 01 实战课件文档并配真实截图，完成后独立验收',
          strategy: 'coordinator',
          mission: {
            verifierRequired: true,
            deliverableManifest: {
              outputDir: 'docs',
              allowedFiles: ['docs/courseware.md'],
              requiredAssets: ['assets/step1.png'],
              writingStyle: {
                antiAiTone: true,
                minDocLines: 8,
              },
              verifyCommands: ['node -e "process.exit(0)"'],
              maxAutoRetries: 2,
            },
          },
        }),
      });
      assert.equal(createRes.status, 200);
      const runId = createRes.json.run.id;

      const finalRun = await waitForRunCondition(
        handle.url,
        handle.token,
        wsId,
        runId,
        (r) => r.status === 'completed'
      );

      assert.equal(finalRun.status, 'completed');
      assert.equal(writerTurn, 2, 'writer should have been bounced once by deterministic quality gate and passed on turn 2');
      assert.equal(verifierTurn, 1, 'independent cross-model verifier should run after quality gate passes');
      assert.equal(seenEnginesByRole.get('writer'), 'teleagent');
      assert.equal(seenEnginesByRole.get('verify'), 'claude');

      const writerWorker = finalRun.workers.find((w) => w.title === '实战手册写手');
      assert.ok(writerWorker, 'writer worker should exist');
      assert.equal(writerWorker.qualityGateRetries, 1);
      assert.equal(writerWorker.qualityGateReport?.passed, true);
      assert.ok(
        (writerWorker.equippedSkills || []).some((id) => id.includes('humanizer')),
        `expected humanizer skill auto-equipped, got: ${JSON.stringify(writerWorker.equippedSkills)}`
      );
      assert.ok(
        !(writerWorker.equippedSkills || []).some((id) => id.includes('pentest')),
        `pentest skill must not be auto-equipped on writing worker: ${JSON.stringify(writerWorker.equippedSkills)}`
      );
      assert.ok(
        seenWriterPrompts[0].includes('Humanizer'),
        'humanizer SKILL.md content should be injected into writer system prompt'
      );
      assert.ok(fs.existsSync(path.join(wsDir, 'assets', 'step1.png')));
      assert.ok(!fs.existsSync(path.join(wsDir, 'docs', 'courseware_v1.md')));

      // Verify clean resource teardown (zero active browser sessions / orphans)
      const activeSessions = handle.fleetManager.browserManager.listActiveSessions?.() || [];
      assert.equal(activeSessions.length, 0);
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('supports optional Team Blueprint confirmation card with engine & skill override before spawning', async () => {
    const stateDir = makeTempDir('veloswarm-v75-bp-state-');
    const wsDir = makeTempDir('veloswarm-v75-bp-ws-');

    let coordTurns = 0;
    const executedWorkers = [];

    const mockEngineExecutor = (mode, req) => {
      const promise = (async () => {
        const ctx = String(req.contextBlock || '');
        const prompt = String(req.prompt || '');
        if (ctx.includes('Autonomous Fleet Coordinator Agent')) {
          coordTurns += 1;
          if (coordTurns === 1) {
            return {
              reply: [
                '已拟定编队方案，请确认。',
                '```fleet-actions',
                JSON.stringify([
                  {
                    action: 'propose_blueprint',
                    summary: '2 岗位研发与核验编队',
                    canvasLayout: 'pipeline',
                    workers: [
                      {
                        id: 'bp_dev',
                        role: '后端开发',
                        title: '接口实现岗',
                        roleKind: 'implement',
                        engineMode: 'deepseek',
                        engineReason: '擅长快速实现服务端模块',
                        equippedSkills: [],
                        scopeFolders: ['src/api'],
                        objective: '实现健康检查接口',
                      },
                    ],
                  },
                ]),
                '```',
              ].join('\n'),
              thinking: '',
              durationSec: 0.01,
              engineTag: mode,
            };
          }
          return {
            reply: '```fleet-actions\n[{"action":"complete","summary":"编队执行完成"}]\n```',
            thinking: '',
            durationSec: 0.01,
            engineTag: mode,
          };
        }

        executedWorkers.push({ mode, prompt });
        return {
          reply: '接口已实现并通过自测。',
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
        body: JSON.stringify({ basePath: wsDir, name: 'V75 Blueprint', kind: 'folder' }),
      });
      const wsId = reg.json.workspace.id;

      const createRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          title: '编队确认卡联调',
          objective: '实现接口并在启动前确认编队方案',
          strategy: 'coordinator',
          requireBlueprintConfirm: true,
        }),
      });
      assert.equal(createRes.status, 200);
      const runId = createRes.json.run.id;

      // Wait until blueprint is pending
      const pendingRun = await waitForRunCondition(
        handle.url,
        handle.token,
        wsId,
        runId,
        (r) => r.teamBlueprint?.status === 'pending'
      );
      assert.equal(pendingRun.workers.filter((w) => !w.isCoordinator).length, 0, 'no workers should spawn before confirmation');
      assert.equal(pendingRun.teamBlueprint.workers.length, 1);

      // User overrides engineMode -> codex & equips humanizer skill
      const confirmRes = await fetchJson(
        `${handle.url}/v1/workspaces/${wsId}/fleet/runs/${runId}/blueprint/confirm`,
        {
          method: 'POST',
          headers: authHeaders(handle.token),
          body: JSON.stringify({
            workers: [
              {
                id: 'bp_dev',
                engineMode: 'codex',
                equippedSkills: ['humanizer'],
              },
            ],
          }),
        }
      );
      assert.equal(confirmRes.status, 200);
      assert.equal(confirmRes.json.run.teamBlueprint.status, 'confirmed');

      const doneRun = await waitForRunCondition(
        handle.url,
        handle.token,
        wsId,
        runId,
        (r) => r.status === 'completed'
      );
      const devWorker = doneRun.workers.find((w) => w.title === '接口实现岗');
      assert.ok(devWorker);
      assert.equal(devWorker.engineMode, 'codex');
      assert.deepEqual(devWorker.equippedSkills, ['humanizer']);
      assert.deepEqual(devWorker.scopeFolders, ['src/api']);
      assert.equal(executedWorkers.length, 1);
      assert.equal(executedWorkers[0].mode, 'codex');
    } finally {
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });

  it('bridges ego-space native human takeover (handOff, pointer/key/wheel, waitForControl) with graceful degradation', async () => {
    const mockEgo = new MockEgoSpaceAdapter();
    const browserManager = new VeloBrowserManager({
      launcher: new MockBrowserLauncher(),
      egoSpaceAdapter: mockEgo,
    });

    try {
      const attached = await browserManager.attachOrLaunchSession({
        runId: 'run_ego_1',
        workerId: 'wrk_ego_1',
        profileMode: 'ego-space',
      });
      assert.equal(attached.ok, true);
      assert.equal(attached.profileMode, 'ego-space');

      const handoff = await browserManager.handOffEgoSpace('wrk_ego_1');
      assert.equal(handoff.ok, true);
      assert.equal(handoff.mode, 'ego-space');

      const clickRes = await browserManager.browserHumanPointer('wrk_ego_1', 320, 240, 'mousePressed');
      assert.equal(clickRes.ok, true);
      assert.equal(clickRes.mode, 'ego-space');

      const keyRes = await browserManager.browserHumanKey('wrk_ego_1', 'Enter');
      assert.equal(keyRes.ok, true);
      assert.equal(keyRes.mode, 'ego-space');

      const wheelRes = await browserManager.browserHumanWheel('wrk_ego_1', 320, 240, 0, 120);
      assert.equal(wheelRes.ok, true);
      assert.equal(wheelRes.mode, 'ego-space');

      const reclaim = await browserManager.waitForEgoSpaceControl('wrk_ego_1', 5000);
      assert.equal(reclaim.ok, true);
      assert.equal(reclaim.mode, 'ego-space');

      const methods = mockEgo.calls.map((c) => c.method);
      assert.ok(methods.includes('handOff'));
      assert.ok(methods.includes('mouseClick'));
      assert.ok(methods.includes('pressKey'));
      assert.ok(methods.includes('executeScript'));
      assert.ok(methods.includes('waitForControl'));

      // Verify clear Chinese degradation when ego-browser becomes unavailable
      mockEgo.setAvailable(false);
      const degradedHandoff = await browserManager.handOffEgoSpace('wrk_ego_1');
      assert.equal(degradedHandoff.ok, false);
      assert.equal(degradedHandoff.degraded, true);
      assert.ok(String(degradedHandoff.error || '').includes('ego-browser'));

      const degradedClick = await browserManager.browserHumanPointer('wrk_ego_1', 10, 10, 'mousePressed');
      assert.equal(degradedClick.ok, false);
      assert.equal(degradedClick.degraded, true);
    } finally {
      await browserManager.closeAllBrowsers();
    }
  });

  it('allows direct Chat mode to launch a real multi-agent Fleet locked to a custom local model and attaches fleetLaunch metadata', async () => {
    const stateDir = makeTempDir('veloswarm-v75-chat-fleet-state-');
    const wsDir = makeTempDir('veloswarm-v75-chat-fleet-ws-');

    let seenChatContext = '';
    const fleetEnginesSeen = [];

    const mockEngineExecutor = (mode, req) => {
      const promise = (async () => {
        const ctx = String(req.contextBlock || '');
        if (ctx.includes('Autonomous Fleet Coordinator Agent')) {
          fleetEnginesSeen.push(mode);
          return {
            reply: '```fleet-actions\n[{"action":"complete","summary":"平台侦察与审计舰队已就绪"}]\n```',
            thinking: '',
            durationSec: 0.01,
            engineTag: mode,
          };
        }
        // Direct Chat turn: assert Fleet capability & custom agent roster were injected
        seenChatContext = ctx;
        return {
          reply: [
            '已为你创建并启动多引擎代码审计舰队，全队已锁定使用本地自定义 Qwen 模型。',
            '```fleet-launch',
            JSON.stringify({
              title: '开源框架代码审计舰队',
              objective: '检查 http://127.0.0.1:8080/health 与 http://127.0.0.1:8081/status 并完成代码质量审查',
              strategy: 'coordinator',
              lockedEngineMode: '本地自定义Qwen',
              enableBrowserControl: true,
            }),
            '```',
          ].join('\n'),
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

    const localModelServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'qwen4' }] }));
    });
    await new Promise((resolve) => localModelServer.listen(0, '127.0.0.1', resolve));
    const localModelPort = localModelServer.address().port;

    try {
      // Register custom local Qwen4MAX agent first
      const customRes = await fetchJson(`${handle.url}/v1/agents/custom`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          id: 'local-qwen4-max',
          name: '本地自定义Qwen',
          driver: 'api-provider',
          apiBaseUrl: `http://127.0.0.1:${localModelPort}/v1`,
          apiKey: 'qwen4-local',
          defaultModel: 'qwen4',
        }),
      });
      assert.equal(customRes.status, 200);

      const reg = await fetchJson(`${handle.url}/v1/workspaces/register`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({ basePath: wsDir, name: 'Chat Fleet WS', kind: 'folder' }),
      });
      const wsId = reg.json.workspace.id;

      // Trigger direct Chat run
      const chatRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/chat/run`, {
        method: 'POST',
        headers: authHeaders(handle.token),
        body: JSON.stringify({
          mode: 'direct',
          prompt: '请编排舰队检查服务A和服务B并完成开源代码质量审查，全用本地自定义Qwen',
        }),
      });
      assert.equal(chatRes.status, 200);
      const sessionId = chatRes.json.sessionId;

      // Poll until the Fleet run is created from direct Chat
      const deadline = Date.now() + 8000;
      let launchedRun = null;
      while (Date.now() < deadline) {
        const listRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/fleet/runs`, {
          headers: authHeaders(handle.token),
        });
        if (listRes.status === 200 && listRes.json.runs.length > 0) {
          launchedRun = listRes.json.runs[0];
          if (launchedRun.status === 'completed') break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      assert.ok(seenChatContext.includes('VeloSwarm 多 Agent 舰队直连调度能力'));
      assert.ok(seenChatContext.includes('local-qwen4-max'));
      assert.ok(launchedRun, 'Direct Chat must create a real FleetRun');
      assert.equal(launchedRun.lockedEngineMode, 'local-qwen4-max', 'fuzzy Chinese model name should resolve to local-qwen4-max');
      assert.equal(launchedRun.enableBrowserControl, true);
      assert.ok(fleetEnginesSeen.includes('local-qwen4-max'), 'Coordinator must execute with locked local-qwen4-max engine');

      // Check persisted ChatMessage has fleetLaunch card metadata and stripped raw json fence
      const sessRes = await fetchJson(`${handle.url}/v1/workspaces/${wsId}/sessions/${sessionId}`, {
        headers: authHeaders(handle.token),
      });
      assert.equal(sessRes.status, 200);
      const lastAssistant = [...(sessRes.json.session?.messages || [])]
        .reverse()
        .find((m) => m.role === 'assistant');
      assert.ok(lastAssistant?.fleetLaunch, 'assistant message should carry fleetLaunch card metadata');
      assert.equal(lastAssistant.fleetLaunch.runId, launchedRun.id);
      assert.equal(lastAssistant.fleetLaunch.lockedEngineMode, 'local-qwen4-max');
      assert.ok(!lastAssistant.text.includes('```fleet-launch'), 'raw fleet-launch fence should be stripped from visible reply');
    } finally {
      localModelServer.closeAllConnections?.();
      await new Promise((resolve) => localModelServer.close(resolve));
      await handle.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(wsDir, { recursive: true, force: true });
    }
  });
});
