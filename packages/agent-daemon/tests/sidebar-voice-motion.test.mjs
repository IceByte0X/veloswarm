import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';
import { startAgentDaemon } from '../dist/daemon.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const WEB_DIR = path.join(REPO_ROOT, 'packages', 'agent-app', 'src', 'web');

async function importTsModule(tsFilePath) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veloswarm-web-test-'));
  const outFile = path.join(outDir, 'mod.mjs');
  await esbuild.build({
    entryPoints: [tsFilePath],
    bundle: true,
    platform: 'neutral',
    format: 'esm',
    target: 'es2022',
    outfile: outFile,
  });
  return import(`file://${outFile}?t=${Date.now()}`);
}

test('Daemon files API: POST /files/mkdir creates folders safely and GET /files returns folders list', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'veloswarm-explorer-mkdir-'));
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'README.md'), '# Demo\n', 'utf8');

  const daemon = await startAgentDaemon({
    port: 0,
    stateDir: path.join(tmpDir, 'state'),
    disableOsNotify: true,
  });

  try {
    const authHeaders = {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
    };

    const reg = await (
      await fetch(`${daemon.url}/v1/workspaces`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ basePath: wsDir, name: 'ExplorerWS' }),
      })
    ).json();
    const wsId = reg.workspace.id;

    // 1. Create a nested folder via POST /files/mkdir
    const mkRes = await fetch(`${daemon.url}/v1/workspaces/${wsId}/files/mkdir`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ path: 'Notes/Architecture' }),
    });
    assert.equal(mkRes.status, 200);
    const mkJson = await mkRes.json();
    assert.equal(mkJson.ok, true);
    assert.equal(mkJson.path, 'Notes/Architecture');
    assert.equal(fs.existsSync(path.join(wsDir, 'Notes', 'Architecture')), true);

    // 2. Path traversal outside workspace MUST be rejected (403)
    const badRes = await fetch(`${daemon.url}/v1/workspaces/${wsId}/files/mkdir`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ path: '../../escape-dir' }),
    });
    assert.equal(badRes.status, 403);

    // 3. GET /files exposes both files and newly created empty folders
    const listJson = await (
      await fetch(`${daemon.url}/v1/workspaces/${wsId}/files`, { headers: authHeaders })
    ).json();
    assert.ok(Array.isArray(listJson.files));
    assert.ok(Array.isArray(listJson.folders));
    assert.ok(listJson.folders.includes('Notes'));
    assert.ok(listJson.folders.includes('Notes/Architecture'));
  } finally {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Crisp Sidebar Explorer: tree builder, drag-reorder persistence, split clamping & sort modes', async () => {
  const mod = await importTsModule(path.join(WEB_DIR, 'sidebar-explorer.ts'));

  // Mock browser localStorage for workspace-scoped preference persistence
  const storeMap = new Map();
  globalThis.localStorage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => {
      storeMap.set(k, String(v));
    },
    removeItem: (k) => {
      storeMap.delete(k);
    },
    clear: () => storeMap.clear(),
    key: (i) => Array.from(storeMap.keys())[i] ?? null,
    get length() {
      return storeMap.size;
    },
  };

  const files = [
    { path: 'zeta.md', basename: 'zeta', extension: 'md', mtimeMs: 1000, size: 10, pinned: false },
    { path: 'alpha.md', basename: 'alpha', extension: 'md', mtimeMs: 3000, size: 12, pinned: true },
    { path: 'docs/spec.md', basename: 'spec', extension: 'md', mtimeMs: 2000, size: 22, pinned: false },
    { path: 'docs/api/v1.md', basename: 'v1', extension: 'md', mtimeMs: 4000, size: 30, pinned: false },
  ];

  const tree = mod.buildWorkspaceFolderTree(files, ['empty-folder', 'docs/drafts']);
  assert.equal(tree.totalFiles, 4);
  assert.ok(mod.findFolderNode(tree, 'empty-folder'));
  assert.ok(mod.findFolderNode(tree, 'docs/drafts'));
  assert.equal(mod.findFolderNode(tree, 'docs')?.totalFiles, 2);

  const allFolders = mod.collectAllFolderPaths(tree);
  assert.ok(allFolders.includes('docs'));
  assert.ok(allFolders.includes('docs/api'));
  assert.ok(allFolders.includes('empty-folder'));

  // Sibling drag reorder
  const initialKeys = [
    mod.makeSiblingKey('file', 'alpha.md'),
    mod.makeSiblingKey('file', 'zeta.md'),
  ];
  const reordered = mod.reorderSiblingEntries(
    initialKeys,
    mod.makeSiblingKey('file', 'zeta.md'),
    mod.makeSiblingKey('file', 'alpha.md'),
    'before'
  );
  assert.deepEqual(reordered, [
    mod.makeSiblingKey('file', 'zeta.md'),
    mod.makeSiblingKey('file', 'alpha.md'),
  ]);

  const customSorted = mod.sortFileChildren(tree.files, '', 'custom', { '': reordered });
  assert.deepEqual(
    customSorted.map((f) => f.basename),
    ['zeta', 'alpha']
  );

  const mtimeDesc = mod.sortFileChildren(tree.files, '', 'mtime-desc', {});
  assert.deepEqual(
    mtimeDesc.map((f) => f.basename),
    ['alpha', 'zeta']
  );

  // Split clamping & workspace localStorage roundtrip
  assert.equal(mod.clampSplitRatio(0.1), 0.28);
  assert.equal(mod.clampSplitRatio(0.95), 0.72);
  mod.saveWorkspaceExplorerPrefs('ws-demo', {
    mode: 'dual',
    sortBy: 'custom',
    dualSplitRatio: 0.52,
    dualSelectedFolder: 'docs',
    customOrder: { '': reordered },
    collapsedFolders: ['docs/api'],
  });
  const loaded = mod.loadWorkspaceExplorerPrefs('ws-demo');
  assert.equal(loaded.mode, 'dual');
  assert.equal(loaded.sortBy, 'custom');
  assert.equal(loaded.dualSplitRatio, 0.52);
  assert.equal(loaded.dualSelectedFolder, 'docs');
  assert.deepEqual(loaded.collapsedFolders, ['docs/api']);
  assert.deepEqual(loaded.customOrder[''], reordered);
  assert.equal(mod.HOVER_AUTO_EXPAND_MS, 350);
});

test('Optical Voice UI: symmetric warm-gold spectrum envelope & transcribing scanline bars', async () => {
  const mod = await importTsModule(path.join(WEB_DIR, 'voice-mic.ts'));

  // 1. Recording spectrum: center prominence + edge taper + responds to live audio energy
  const quiet = mod.computeSymmetricSpectrumBars(27, 1.2, 0.02);
  const loud = mod.computeSymmetricSpectrumBars(27, 1.2, 0.85);
  assert.equal(quiet.length, 27);
  assert.equal(loud.length, 27);
  const mid = 13;
  assert.ok(loud[mid] > quiet[mid], `expected loud center (${loud[mid]}) > quiet center (${quiet[mid]})`);
  assert.ok(loud[mid] > loud[0], `expected center (${loud[mid]}) > edge dot (${loud[0]})`);
  assert.ok(loud[mid] > loud[26], `expected center (${loud[mid]}) > right edge (${loud[26]})`);
  for (const v of loud) {
    assert.ok(v >= 0.05 && v <= 1, `spectrum amplitude out of bounds: ${v}`);
  }

  // 2. Transcribing optical transformation: 3 staggered glowing bars grow left -> right over cycle
  const early = mod.computeTranscribingTextBars(0.15);
  const midCycle = mod.computeTranscribingTextBars(1.1);
  assert.equal(early.length, 3);
  assert.equal(midCycle.length, 3);
  assert.ok(midCycle[0].fillRatio > early[0].fillRatio, 'row 0 should crystallize wider over time');
  assert.ok(midCycle[1].fillRatio > early[1].fillRatio, 'row 1 should crystallize wider over time');
  assert.notEqual(midCycle[0].fillRatio, midCycle[1].fillRatio, 'text lines should be staggered');
  for (const b of midCycle) {
    assert.ok(b.fillRatio > 0 && b.fillRatio <= 1);
    assert.ok(b.glow > 0 && b.glow <= 1);
  }
});

test('Security & SVG Craft compliance across upgraded explorer and voice UI source files', () => {
  const filesToCheck = [
    path.join(WEB_DIR, 'sidebar-explorer.ts'),
    path.join(WEB_DIR, 'voice-mic.ts'),
    path.join(WEB_DIR, 'icons.ts'),
    path.join(WEB_DIR, 'main.ts'),
    path.join(WEB_DIR, 'styles.css'),
  ];
  const forbidden = [
    ['inner', 'HTML'].join(''),
    ['outer', 'HTML'].join(''),
    ['insertAdjacent', 'HTML'].join(''),
    ['ev', 'al('].join(''),
  ];
  for (const f of filesToCheck) {
    const content = fs.readFileSync(f, 'utf8');
    for (const kw of forbidden) {
      assert.ok(!content.includes(kw), `forbidden construct ${kw} found in ${path.basename(f)}`);
    }
  }

  // Verify 16x16 duotone SVG contract in icons.ts
  const iconsSrc = fs.readFileSync(path.join(WEB_DIR, 'icons.ts'), 'utf8');
  assert.ok(iconsSrc.includes("viewBox', '0 0 16 16'"));
  assert.ok(iconsSrc.includes("var(--icon-tone-opacity, 0.38)"));
  assert.ok(iconsSrc.includes("document.createElementNS(SVG_NS, 'mask')"));
});

test('Wave 2 regressions: avatar blank-canvas hardening, hover tool filtering & matte charcoal grain sidebar', () => {
  const avatarSrc = fs.readFileSync(path.join(WEB_DIR, 'agent-avatar.ts'), 'utf8');
  assert.ok(avatarSrc.includes("t.tool !== 'agent.status'"), 'hover peek must filter internal agent.status heartbeat');

  const stageSrc = fs.readFileSync(path.join(WEB_DIR, 'bot-stage.ts'), 'utf8');
  assert.ok(stageSrc.includes('pruneDetached('), 'bot-stage must dispose detached canvases to prevent WebKit VRAM starvation');
  assert.ok(stageSrc.includes('reviveSubtree('), 'bot-stage must revive cached view canvases when re-attached into DOM');
  assert.ok(stageSrc.includes('MutationObserver'), 'bot-stage must auto-revive re-attached avatar canvases via MutationObserver');
  assert.ok(stageSrc.includes('onCutoutReadyHook'), 'bot-stage must trigger repaint once cutout images finish decoding');
  assert.ok(stageSrc.includes('getBoundingClientRect()'), 'bot-stage must cross-check viewport bounds under CSS transforms');

  const mainSrc = fs.readFileSync(path.join(WEB_DIR, 'main.ts'), 'utf8');
  assert.ok(mainSrc.includes('botStageDirector.reviveSubtree('), 'mountActiveView must revive cached view avatars on tab switch');
  assert.ok(mainSrc.includes('sb-explorer-grain'), 'sidebar explorer must mount static SVG film-grain overlay');
  assert.ok(mainSrc.includes('feTurbulence'), 'film-grain overlay must use pure createElementNS feTurbulence filter');

  const cssSrc = fs.readFileSync(path.join(WEB_DIR, 'styles.css'), 'utf8');
  assert.ok(cssSrc.includes('.sb-explorer-grain {'), 'matte charcoal film-grain CSS rule must exist');
  assert.ok(cssSrc.includes('.agent-avatar.is-dual-layer .mood-dot.mood-done'), 'dual-layer mood-dot status fill must exist');
  const stageBlockIdx = cssSrc.indexOf('.fleet-living-stage .agent-avatar-canvas {');
  assert.ok(stageBlockIdx >= 0);
  const stageBlock = cssSrc.slice(stageBlockIdx, cssSrc.indexOf('}', stageBlockIdx) + 1);
  const stageBlockNoComments = stageBlock.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(stageBlockNoComments.includes('filter: none;'), 'scaled fleet canvas avatar must explicitly set filter: none');
  assert.ok(!stageBlockNoComments.includes('drop-shadow'), 'scaled fleet canvas avatar must avoid double WebKit drop-shadow filter');

  // Verify open collaboration philosophy in fleet-manager.ts (zero uninvited role handcuffs / style policing)
  const fleetMgrSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'packages', 'agent-daemon', 'src', 'fleet-manager.ts'),
    'utf8'
  );
  assert.ok(!fleetMgrSrc.includes('本岗职责边界锁'), 'fleet-manager must not inject rigid role-lock handcuffs');
  assert.ok(!fleetMgrSrc.includes('【分工铁律】'), 'fleet-manager must not impose dogmatic role-split mandates');
  assert.ok(!fleetMgrSrc.includes('【目录读写边界锁】'), 'fleet-manager must not handcuff agent directory thinking');
  assert.ok(
    fleetMgrSrc.includes('if (isDeliverableProducer && runManifest)'),
    'quality gate must only run when user explicitly sets deliverableManifest'
  );

  // Verify flagship default Obsidian Grain theme + full-window monochrome film-grain veil
  const themesSrc = fs.readFileSync(path.join(WEB_DIR, 'themes.ts'), 'utf8');
  assert.ok(themesSrc.includes("id: 'obsidian-grain'"), 'themes.ts must define obsidian-grain palette');
  assert.ok(themesSrc.includes('--vs-grain-image'), 'themes.ts must generate static canvas film-grain tile');

  const stateSrc = fs.readFileSync(path.join(WEB_DIR, 'state.ts'), 'utf8');
  assert.ok(stateSrc.includes("return 'obsidian-grain';"), 'state.ts must default to obsidian-grain palette');
  assert.ok(
    stateSrc.includes('veloswarm_palette_grain_default_v1'),
    'state.ts must perform one-time default migration for legacy liquid-glass users'
  );

  assert.ok(
    cssSrc.includes(':root[data-palette="obsidian-grain"] body::after'),
    'styles.css must render full-window matte monochrome film-grain veil on obsidian-grain theme'
  );

  // Verify compact collapsible chat welcome dock (default collapsed so ASCII background breathes)
  const chatViewSrc = fs.readFileSync(path.join(WEB_DIR, 'views', 'chat-view.ts'), 'utf8');
  assert.ok(chatViewSrc.includes('veloswarm_chat_welcome_expanded'), 'chat welcome must persist expand/collapse state');
  assert.ok(chatViewSrc.includes('welcome-compact-bar'), 'chat welcome must render compact pill header');
  assert.ok(cssSrc.includes('.welcome-glass.is-collapsed'), 'styles.css must style collapsed mini welcome pill');

  // Verify single-source sidebar task list (no duplicate nested fleet subtree under top nav)
  assert.ok(!mainSrc.includes('sb-fleet-nav-sub'), 'sidebar must not render duplicate fleet run tree under nav');
});
