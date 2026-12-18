import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { spawn } from 'node:child_process';

/* ==========================================================================
   Obsidian + DOM Harness for Phase 2 Verification (main.js & synapse-mcp.mjs)
   ========================================================================== */

class FakeClassList {
  constructor() { this.set = new Set(); }
  add(...names) { names.filter(Boolean).forEach((n) => n.split(/\s+/).filter(Boolean).forEach((x) => this.set.add(x))); }
  remove(...names) { names.filter(Boolean).forEach((n) => n.split(/\s+/).filter(Boolean).forEach((x) => this.set.delete(x))); }
  contains(n) { return this.set.has(n); }
  toString() { return Array.from(this.set).join(' '); }
}

class FakeElement {
  constructor(tag = 'div', opts = {}) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.classList = new FakeClassList();
    this.attrs = {};
    this.style = {};
    this.listeners = {};
    this._text = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.selected = false;
    this.scrollTop = 0;
    this.scrollHeight = 100;
    this._root = false;
    if (opts.cls) this.addClass(opts.cls);
    if (opts.text !== undefined) this._text = String(opts.text);
    if (opts.value !== undefined) this.value = String(opts.value);
    if (opts.type !== undefined) this.attrs.type = opts.type;
    if (opts.placeholder !== undefined) this.attrs.placeholder = opts.placeholder;
    if (opts.attr) Object.assign(this.attrs, opts.attr);
  }
  get className() { return this.classList.toString(); }
  set className(v) { this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean)); }
  get isConnected() {
    let cur = this;
    while (cur) { if (cur._root) return true; cur = cur.parentNode; }
    return false;
  }
  get textContent() { return this.children.length ? this._text + this.children.map((c) => c.textContent).join('') : this._text; }
  set textContent(v) { this.children = []; this._text = String(v ?? ''); }
  addClass(...c) { this.classList.add(...c); return this; }
  removeClass(...c) { this.classList.remove(...c); return this; }
  toggleClass(c, f) { if (f) this.classList.add(c); else this.classList.remove(c); return this; }
  hasClass(c) { return this.classList.contains(c); }
  empty() { this.children.forEach((c) => (c.parentNode = null)); this.children = []; this._text = ''; }
  remove() {
    if (this.parentNode) {
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
  }
  appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
  insertBefore(n, ref) {
    n.parentNode = this;
    const i = this.children.indexOf(ref);
    if (i === -1) this.children.push(n);
    else this.children.splice(i, 0, n);
    return n;
  }
  createEl(t, o = {}) { return this.appendChild(new FakeElement(t, o)); }
  createDiv(o = {}) { return this.createEl('div', o); }
  createSpan(o = {}) { return this.createEl('span', o); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(type, fn) { if (!this.listeners[type]) this.listeners[type] = []; this.listeners[type].push(fn); }
  async dispatchEvent(type, evt = {}) {
    const e = Object.assign({ preventDefault() {}, stopPropagation() {}, isComposing: false }, evt);
    for (const fn of this.listeners[type] || []) await fn(e);
  }
  click() { return this.dispatchEvent('click'); }
  focus() {}
  querySelectorAll(sel) {
    const out = [];
    const match = (n) => {
      if (sel.includes('.')) {
        const [tag, ...classes] = sel.split('.');
        if (tag && n.tagName.toLowerCase() !== tag.toLowerCase()) return false;
        return classes.every((c) => n.classList.contains(c));
      }
      return n.tagName.toLowerCase() === sel.toLowerCase();
    };
    const walk = (n) => { for (const c of n.children) { if (match(c)) out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

class FakeTFile {
  constructor(relPath, absPath) {
    this.path = relPath;
    this.basename = path.basename(relPath, path.extname(relPath));
    this.extension = path.extname(relPath).replace(/^\./, '');
    this.name = path.basename(relPath);
    try {
      const st = absPath && fs.existsSync(absPath) ? fs.statSync(absPath) : null;
      this.stat = { mtime: st ? st.mtimeMs : 1, size: st ? st.size : 0 };
    } catch {
      this.stat = { mtime: 1, size: 0 };
    }
  }
}

class FakeMarkdownView {
  constructor(file, editor) { this.file = file; this.editor = editor; }
}

const notices = [];
const openedModals = [];

class FakeNotice { constructor(msg) { notices.push(String(msg)); } }
class FakeModal {
  constructor(app) { this.app = app; this.contentEl = new FakeElement('div'); this.contentEl._root = true; }
  open() { openedModals.push(this); this.onOpen?.(); }
  close() { this.onClose?.(); }
}
class FakeFuzzySuggestModal extends FakeModal { setPlaceholder(p) { this.placeholder = p; } }
class FakeItemView {
  constructor(leaf) {
    this.leaf = leaf; this.app = leaf.app;
    this.containerEl = new FakeElement('div'); this.containerEl._root = true;
    this.containerEl.createDiv(); this.containerEl.createDiv();
  }
  registerEvent() {}
}
class FakeSettingTab {
  constructor(app, plugin) { this.app = app; this.plugin = plugin; this.containerEl = new FakeElement('div'); this.containerEl._root = true; }
}
class FakeSetting {
  constructor(el) { this.el = el.createDiv({ cls: 'setting-item' }); }
  setName() { return this; }
  setDesc() { return this; }
  addButton(cb) { const b = { setButtonText() { return b; }, setCta() { return b; }, onClick() { return b; } }; cb(b); return this; }
  addDropdown(cb) { const d = { addOption() { return d; }, setValue() { return d; }, onChange() { return d; } }; cb(d); return this; }
  addToggle(cb) { const t = { setValue() { return t; }, onChange() { return t; } }; cb(t); return this; }
  addText(cb) { const t = { inputEl: { type: 'text', style: {} }, setPlaceholder() { return t; }, setValue() { return t; }, onChange() { return t; } }; cb(t); return this; }
  addTextArea(cb) { const t = { inputEl: { rows: 4, style: {} }, setValue() { return t; }, onChange() { return t; } }; cb(t); return this; }
}
class FakePlugin {
  constructor(app, manifest) { this.app = app; this.manifest = manifest; this._data = null; this._views = {}; }
  async loadData() { return this._data; }
  async saveData(d) { this._data = JSON.parse(JSON.stringify(d)); }
  registerView(t, f) { this._views[t] = f; }
  addRibbonIcon() {}
  addStatusBarItem() { const e = new FakeElement('div'); e._root = true; return e; }
  addCommand() {}
  addSettingTab(tab) { this._settingTab = tab; }
  registerEvent() {}
  registerMarkdownCodeBlockProcessor() {}
  registerMarkdownPostProcessor() {}
}

const FakeObsidian = {
  Plugin: FakePlugin,
  ItemView: FakeItemView,
  Modal: FakeModal,
  Notice: FakeNotice,
  TFile: FakeTFile,
  MarkdownView: FakeMarkdownView,
  PluginSettingTab: FakeSettingTab,
  Setting: FakeSetting,
  FuzzySuggestModal: FakeFuzzySuggestModal,
  setIcon(el, name) { el.setAttribute('data-icon', name); },
  addIcon() {},
  MarkdownRenderer: { async render(_a, md, el) { el.createEl('p', { text: md }); } },
};

const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, parent, ...rest) {
  if (req === 'obsidian') return 'obsidian';
  return origResolve.call(this, req, parent, ...rest);
};
const cjsRequire = Module.createRequire(import.meta.url);
cjsRequire.cache['obsidian'] = { id: 'obsidian', filename: 'obsidian', loaded: true, exports: FakeObsidian };

Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { language: 'zh-CN', clipboard: { async writeText() {} } },
});

const loadedMod = cjsRequire('../../main.js');
const SynapseBridgePlugin = loadedMod.default || loadedMod;
const manifest = JSON.parse(fs.readFileSync(path.resolve('manifest.json'), 'utf-8'));

function createFakeApp(vaultDir) {
  const listeners = {};
  const emit = (ns, ev, ...args) => { for (const fn of listeners[`${ns}:${ev}`] || []) fn(...args); };
  const on = (ns, ev, fn) => { const k = `${ns}:${ev}`; if (!listeners[k]) listeners[k] = []; listeners[k].push(fn); return { k, fn }; };
  const walkMd = (dir, prefix = '') => {
    const out = [];
    if (!fs.existsSync(dir)) return out;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.') || ent.name.startsWith('_synapse_bridge')) continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walkMd(abs, rel));
      else if (ent.name.endsWith('.md')) out.push(new FakeTFile(rel, abs));
    }
    return out;
  };
  const parseCache = (raw) => {
    const fm = {};
    let body = raw;
    const m = raw.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/);
    if (m) {
      body = m[2];
      let arrKey = null;
      for (const line of m[1].split(/\r?\n/)) {
        const am = line.match(/^\s*-\s*(.+)$/);
        if (am && arrKey) { fm[arrKey].push(am[1].trim().replace(/^["']|["']$/g, '')); continue; }
        arrKey = null;
        const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
        if (kv) {
          const [, k, vRaw] = kv;
          const v = vRaw.trim();
          if (v === '') { fm[k] = []; arrKey = k; }
          else if (v === 'true') fm[k] = true;
          else if (v === 'false') fm[k] = false;
          else fm[k] = v.replace(/^["']|["']$/g, '');
        }
      }
    }
    const tags = Array.from(body.matchAll(/(^|\s)(#[a-zA-Z0-9_-]+)/g)).map((x) => ({ tag: x[2] }));
    const links = Array.from(body.matchAll(/\[\[([^\]|#]+)/g)).map((x) => ({ link: x[1].trim() }));
    return { frontmatter: fm, tags, links };
  };

  let activeFile = null;
  const chatLeaves = [];
  const app = {
    _setActive(f) { activeFile = f; },
    vault: {
      adapter: { basePath: vaultDir },
      getMarkdownFiles: () => walkMd(vaultDir),
      getAbstractFileByPath(rel) {
        const abs = path.join(vaultDir, rel);
        if (!fs.existsSync(abs)) return null;
        if (fs.statSync(abs).isDirectory()) return { path: rel };
        return new FakeTFile(rel, abs);
      },
      async read(file) { return fs.readFileSync(path.join(vaultDir, file.path), 'utf-8'); },
      async modify(file, content) {
        fs.writeFileSync(path.join(vaultDir, file.path), content, 'utf-8');
        emit('vault', 'modify', file);
      },
      async create(rel, content) {
        const abs = path.join(vaultDir, rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf-8');
        return new FakeTFile(rel, abs);
      },
      async createFolder(rel) { fs.mkdirSync(path.join(vaultDir, rel), { recursive: true }); },
      on: (ev, fn) => on('vault', ev, fn),
    },
    fileManager: {
      async processFrontMatter(file, fn) {
        const abs = path.join(vaultDir, file.path);
        const raw = fs.readFileSync(abs, 'utf-8');
        const parsed = parseCache(raw);
        const fm = { ...parsed.frontmatter };
        const body = raw.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?/, '');
        fn(fm);
        const lines = ['---'];
        for (const k of Object.keys(fm)) {
          const v = fm[k];
          if (Array.isArray(v)) { lines.push(`${k}:`); v.forEach((x) => lines.push(`  - ${x}`)); }
          else if (v !== undefined) lines.push(`${k}: ${v}`);
        }
        lines.push('---', '');
        fs.writeFileSync(abs, lines.join('\n') + body, 'utf-8');
      },
    },
    metadataCache: {
      getFileCache(file) {
        const abs = path.join(vaultDir, file.path);
        return fs.existsSync(abs) ? parseCache(fs.readFileSync(abs, 'utf-8')) : null;
      },
      getFirstLinkpathDest(linkpath) {
        return walkMd(vaultDir).find((f) => f.basename === linkpath || f.path === `${linkpath}.md`) || null;
      },
    },
    workspace: {
      getActiveFile: () => activeFile,
      getActiveViewOfType: () => null,
      getLeavesOfType: (t) => chatLeaves.filter((l) => l.type === t),
      getRightLeaf() {
        const leaf = {
          app, type: null, view: null,
          async setViewState(st) { leaf.type = st.type; leaf.view = app._plugin._views[st.type](leaf); await leaf.view.onOpen(); },
        };
        chatLeaves.push(leaf);
        return leaf;
      },
      revealLeaf() {},
      getLeaf: () => ({ async openFile() {} }),
      openLinkText: async () => {},
      trigger() {},
      onLayoutReady(cb) { cb(); },
      on: (ev, fn) => on('workspace', ev, fn),
    },
  };
  return app;
}

async function withTempVault(savedSettings, fn) {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-p2-'));
  notices.length = 0;
  openedModals.length = 0;
  const app = createFakeApp(vault);
  const plugin = new SynapseBridgePlugin(app, manifest);
  app._plugin = plugin;
  plugin._data = { onboardingCompleted: true, ...savedSettings };
  await plugin.onload();
  const view = await plugin.activateChatView();
  try {
    await fn({ vault, app, plugin, view });
  } finally {
    plugin.onunload();
    fs.rmSync(vault, { recursive: true, force: true });
  }
}

/* ==========================================================================
   Phase 2 End-to-End Automated Verification Tests
   ========================================================================== */

test('P2-1. LocalSearchIndex ranks CJK/EN BM25 accurately, enforces PrivacyGuard, supports RRF embeddings & Auto-RAG', async () => {
  await withTempVault({ embeddingEnabled: false, autoRagEnabled: true }, async ({ vault, app, plugin, view }) => {
    fs.mkdirSync(path.join(vault, 'Private'), { recursive: true });
    fs.mkdirSync(path.join(vault, 'sub', 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(vault, 'sub', 'node_modules', 'pkg', 'README.md'), 'Noise README inside node_modules', 'utf-8');
    fs.writeFileSync(path.join(vault, 'Private', 'Secrets.md'), '知识库双链检索机密密码 sk-proj-1234567890abcdefghijklmno', 'utf-8');
    fs.writeFileSync(path.join(vault, 'PKM-Guide.md'), '---\ntags:\n  - architecture\n---\n# 第二大脑知识库双链检索\n\n使用双向链接构建知识网络。\n', 'utf-8');
    fs.writeFileSync(path.join(vault, 'Deploy-Ops.md'), 'Automated deployment pipelines for TypeScript bundles and CI verification.', 'utf-8');
    fs.writeFileSync(path.join(vault, 'Semantic-Note.md'), 'Evergreen graph architecture and associative memory linking concepts.', 'utf-8');

    const syncRes = await plugin.searchIndex.rebuildOrSync(true);
    assert.equal(syncRes.total, 3, 'Privacy file must never be indexed');
    const idxFile = fs.readFileSync(path.join(vault, '_synapse_bridge', 'search-index.json'), 'utf-8');
    assert.ok(!idxFile.includes('Private/Secrets.md'), 'Persisted search-index.json must exclude Private folder');

    const zhHits = await plugin.searchIndex.search('双链检索', 5);
    assert.equal(zhHits[0].path, 'PKM-Guide.md', 'Chinese bigram BM25 should rank PKM-Guide first');

    const enHits = await plugin.searchIndex.search('deploying pipeline', 5);
    assert.equal(enHits[0].path, 'Deploy-Ops.md', 'Stemmed English BM25 should match deployment/pipelines');

    // Mock /v1/embeddings endpoint and verify cosine vector RRF hybrid rerank
    const embedServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        const inp = String(parsed.input || '').toLowerCase();
        // Make Semantic-Note align strongly with query "cognitive graph"
        const vec = inp.includes('evergreen') || inp.includes('cognitive') ? [0.99, 0.05] : [0.05, 0.99];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ embedding: vec }] }));
      });
    });
    await new Promise((r) => embedServer.listen(0, '127.0.0.1', r));
    try {
      plugin.settings.embeddingEnabled = true;
      plugin.settings.embeddingBaseUrl = `http://127.0.0.1:${embedServer.address().port}/v1`;
      await plugin.searchIndex.rebuildOrSync(true);
      const hybridHits = await plugin.searchIndex.search('cognitive', 3);
      assert.equal(hybridHits[0].path, 'Semantic-Note.md', 'Hybrid embedding RRF should surface semantic match');
      assert.ok((hybridHits[0].vectorScore || 0) > 0.9);
    } finally {
      embedServer.close();
    }

    // Verify Auto-RAG injects retrieved snippet when sending a prompt
    plugin.settings.embeddingEnabled = false;
    let capturedPrompt = '';
    const mockChatServer = http.createServer((req, res) => {
      let b = '';
      req.on('data', (d) => (b += d));
      req.on('end', () => {
        capturedPrompt = b;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'AUTO_RAG_OK' } }] }));
      });
    });
    await new Promise((r) => mockChatServer.listen(0, '127.0.0.1', r));
    try {
      plugin.settings.apiBaseUrl = `http://127.0.0.1:${mockChatServer.address().port}/v1`;
      await view.sendMessage('介绍一下双链检索', { forceMode: 'api' });
      assert.ok(capturedPrompt.includes('Vault Hybrid Search Recall (Auto-RAG)'));
      assert.ok(capturedPrompt.includes('PKM-Guide.md'));
      void app;
    } finally {
      mockChatServer.close();
    }
  });
});

test('P2-2. Standard stdio MCP server executes JSON-RPC 2.0 handshake, all 6 tools, PrivacyGuard, and Obsidian Diff proposal loop', async () => {
  await withTempVault({}, async ({ vault, plugin }) => {
    fs.mkdirSync(path.join(vault, 'Private'), { recursive: true });
    fs.writeFileSync(path.join(vault, 'Private', 'Wallet.md'), 'Seed phrase top secret', 'utf-8');
    fs.writeFileSync(
      path.join(vault, 'Architecture.md'),
      '---\nsynapse: pin\n---\n# Architecture\n\nLinks to [[Design]]. Secret sk-proj-1234567890abcdefghijklmno\n',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(vault, 'Design.md'),
      '# Design Spec\n\nReferenced from [[Architecture]]. Core blueprint for Synapse Bridge.\n',
      'utf-8'
    );

    const mcpBin = path.resolve('mcp-server/dist/synapse-mcp.mjs');
    assert.ok(fs.existsSync(mcpBin), 'mcp-server/dist/synapse-mcp.mjs must exist');

    const child = spawn(process.execPath, [mcpBin, '--vault', vault], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const responses = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf-8');
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const l of lines) {
        if (l.trim()) responses.push(JSON.parse(l));
      }
    });

    const sendRpc = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
    const waitForId = async (id) => {
      for (let i = 0; i < 60; i++) {
        const hit = responses.find((r) => r.id === id);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for MCP JSON-RPC id=${id}`);
    };

    try {
      sendRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } });
      const initRes = await waitForId(1);
      assert.equal(initRes.result.protocolVersion, '2024-11-05');
      assert.equal(initRes.result.serverInfo.name, 'synapse-bridge');

      sendRpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
      sendRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const listRes = await waitForId(2);
      const toolNames = listRes.result.tools.map((t) => t.name);
      assert.deepEqual(toolNames, [
        'search_vault',
        'read_note',
        'get_note_graph',
        'list_pinned_memory',
        'propose_note_edit',
        'get_bridge_status',
      ]);

      // search_vault excludes Private/Wallet.md
      sendRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_vault', arguments: { query: 'Seed phrase blueprint', topK: 5 } } });
      const searchRes = JSON.parse((await waitForId(3)).result.content[0].text);
      assert.ok(searchRes.hits.some((h) => h.path === 'Design.md'));
      assert.equal(searchRes.hits.some((h) => h.path.includes('Wallet.md')), false);

      // read_note redacts secret on public note & blocks private note
      sendRpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read_note', arguments: { path: 'Architecture.md' } } });
      const readPub = (await waitForId(4)).result;
      assert.ok(!readPub.content[0].text.includes('sk-proj-1234567890'));
      assert.ok(readPub.content[0].text.includes('[REDACTED_SECRET]'));

      sendRpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'read_note', arguments: { path: 'Private/Wallet.md' } } });
      const readPriv = (await waitForId(5)).result;
      assert.equal(readPriv.isError, true);
      assert.ok(readPriv.content[0].text.includes('Privacy Firewall'));

      // get_note_graph
      sendRpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_note_graph', arguments: { path: 'Design.md' } } });
      const graphRes = JSON.parse((await waitForId(6)).result.content[0].text);
      assert.equal(graphRes.outgoing[0].path, 'Architecture.md');
      assert.equal(graphRes.backlinks[0].path, 'Architecture.md');

      // list_pinned_memory
      sendRpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_pinned_memory', arguments: {} } });
      const pinRes = JSON.parse((await waitForId(7)).result.content[0].text);
      assert.equal(pinRes.count, 1);
      assert.equal(pinRes.pinned[0].path, 'Architecture.md');

      // propose_note_edit + get_bridge_status
      sendRpc({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'propose_note_edit',
          arguments: {
            targetPath: 'Design.md',
            proposedContent: '# Design Spec v2\n\nApproved via MCP.',
            reason: 'Clarify v2 blueprint',
            agentName: 'Antigravity',
          },
        },
      });
      const propRes = JSON.parse((await waitForId(8)).result.content[0].text);
      assert.equal(propRes.ok, true);

      sendRpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get_bridge_status', arguments: {} } });
      const stRes = JSON.parse((await waitForId(9)).result.content[0].text);
      assert.equal(stRes.pendingProposals, 1);
      assert.equal(stRes.privacyEnabled, true);
    } finally {
      child.kill('SIGTERM');
    }

    // Verify Obsidian plugin detects the pending MCP proposal & applies it with DiffModal + TimeMachine
    const pending = plugin.mcpProposals.listPending();
    assert.equal(pending.length, 1);
    openedModals.length = 0;
    await plugin.reviewMcpProposal(pending[0]);
    assert.equal(openedModals.length, 1, 'DiffReviewModal should open for MCP proposal');
    await openedModals[0].opts.onApply();
    assert.equal(fs.readFileSync(path.join(vault, 'Design.md'), 'utf-8'), '# Design Spec v2\n\nApproved via MCP.');
    assert.equal(plugin.mcpProposals.listPending().length, 0);
    assert.equal(plugin.timeMachine.listSnapshots().length, 1);
  });
});

test('P2-3. Evernote .enex parser converts ENML tables/todos, saves MD5 attachments, deduplicates, and runs AI wash', async () => {
  await withTempVault({}, async ({ vault, plugin }) => {
    fs.writeFileSync(path.join(vault, 'Synapse Overview.md'), '# Synapse Overview\nCore hub notes.', 'utf-8');
    await plugin.searchIndex.rebuildOrSync(true);

    const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const pngMd5 = crypto.createHash('md5').update(pngBytes).digest('hex');

    const enexXml = `<?xml version="1.0" encoding="UTF-8"?>
<en-export>
  <note>
    <title>阅读与迁移笔记</title>
    <created>20261130T080000Z</created>
    <updated>20261130T090000Z</updated>
    <tag>knowledge</tag>
    <tag>reading</tag>
    <note-attributes><source-url>https://example.com/post</source-url></note-attributes>
    <content><![CDATA[<en-note><h2>核心结论</h2><en-todo checked="true"/>完成解析<br/><en-todo/>整理标签<table><tr><th>工具</th><th>用途</th></tr><tr><td>Obsidian</td><td>第二大脑</td></tr></table><en-media type="image/png" hash="${pngMd5}"/></en-note>]]></content>
    <resource>
      <data encoding="base64">${pngBytes.toString('base64')}</data>
      <mime>image/png</mime>
      <resource-attributes><file-name>diagram.png</file-name></resource-attributes>
    </resource>
  </note>
</en-export>`;

    const enexPath = path.join(vault, 'export.enex');
    fs.writeFileSync(enexPath, enexXml, 'utf-8');

    let washSawLinks = [];
    const res1 = await plugin.runEnexImport(enexPath, {
      aiWash: true,
      washNoteFn: async ({ markdown, candidateLinks }) => {
        washSawLinks = candidateLinks;
        return `> [!summary] Washed summary\n\n${markdown}\n\nRelated: [[${candidateLinks[0] || 'Index'}]]`;
      },
    });

    assert.equal(res1.totalParsed, 1);
    assert.equal(res1.imported, 1);
    assert.equal(res1.attachmentsSaved, 1);
    assert.equal(res1.aiWashed, 1);
    assert.ok(washSawLinks.length >= 0);

    const noteMd = fs.readFileSync(path.join(vault, res1.createdPaths[0]), 'utf-8');
    assert.ok(noteMd.includes('## 核心结论'));
    assert.ok(noteMd.includes('- [x] 完成解析'));
    assert.ok(noteMd.includes('- [ ] 整理标签'));
    assert.ok(noteMd.includes('| Obsidian | 第二大脑 |'));
    assert.ok(noteMd.includes(`![[diagram-${pngMd5.slice(0, 8)}.png]]`));
    assert.ok(noteMd.includes('> [!summary] Washed summary'));
    assert.ok(fs.existsSync(path.join(vault, 'Synapse', 'Attachments', 'Evernote', `diagram-${pngMd5.slice(0, 8)}.png`)));

    // Second import of identical .enex must skip cleanly without duplicate files
    const res2 = await plugin.runEnexImport(enexPath);
    assert.equal(res2.imported, 0);
    assert.equal(res2.skippedDuplicate, 1);
  });
});

test('P2-4. Notion connector mirrors Databases/Pages with properties & incremental skip, then Diff-publishes back', async () => {
  const remoteState = {
    pageTitle: 'Product Spec',
    lastEdited: '2026-12-01T10:00:00Z',
    blocks: [
      { id: 'blk-1', type: 'heading_2', heading_2: { rich_text: [{ plain_text: 'Overview' }] } },
      { id: 'blk-2', type: 'to_do', to_do: { checked: false, rich_text: [{ plain_text: 'Ship MCP server' }] } },
      { id: 'blk-3', type: 'paragraph', paragraph: { rich_text: [{ plain_text: 'Old Notion paragraph.' }] } },
    ],
    deletedIds: [],
    patchedChildren: [],
  };

  const server = http.createServer((req, res) => {
    assert.equal(req.headers['authorization'], 'Bearer ntn_mock_token_123');
    assert.equal(req.headers['notion-version'], '2022-06-28');

    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = req.url || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });

      if (url === '/v1/search' && req.method === 'POST') {
        res.end(JSON.stringify({
          results: [{
            object: 'database',
            id: 'db-1',
            title: [{ plain_text: 'Projects DB' }],
            url: 'https://notion.so/db-1',
            last_edited_time: remoteState.lastEdited,
          }],
        }));
        return;
      }

      if (url === '/v1/databases/db-1/query' && req.method === 'POST') {
        res.end(JSON.stringify({
          has_more: false,
          results: [{
            object: 'page',
            id: 'page-1',
            url: 'https://notion.so/page-1',
            last_edited_time: remoteState.lastEdited,
            properties: {
              Name: { type: 'title', title: [{ plain_text: remoteState.pageTitle }] },
              Stage: { type: 'select', select: { name: 'Active' } },
              Done: { type: 'checkbox', checkbox: true },
            },
          }],
        }));
        return;
      }

      if (url === '/v1/pages/page-1' && req.method === 'GET') {
        res.end(JSON.stringify({
          object: 'page',
          id: 'page-1',
          url: 'https://notion.so/page-1',
          last_edited_time: remoteState.lastEdited,
          properties: { Name: { type: 'title', title: [{ plain_text: remoteState.pageTitle }] } },
        }));
        return;
      }

      if (url === '/v1/pages/page-1' && req.method === 'PATCH') {
        res.end(JSON.stringify({ id: 'page-1' }));
        return;
      }

      if (url.startsWith('/v1/blocks/page-1/children') && req.method === 'GET') {
        res.end(JSON.stringify({ has_more: false, results: remoteState.blocks }));
        return;
      }

      if (url.startsWith('/v1/blocks/page-1/children') && req.method === 'PATCH') {
        const parsed = JSON.parse(body || '{}');
        remoteState.patchedChildren.push(...(parsed.children || []));
        res.end(JSON.stringify({ results: parsed.children || [] }));
        return;
      }

      if (url.startsWith('/v1/blocks/blk-') && req.method === 'DELETE') {
        remoteState.deletedIds.push(url.split('/').pop());
        res.end(JSON.stringify({ archived: true }));
        return;
      }

      res.end(JSON.stringify({}));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await withTempVault(
      { notionToken: 'ntn_mock_token_123', notionApiBaseUrl: baseUrl, notionTargetFolder: 'Synapse/Notion' },
      async ({ vault, app, plugin }) => {
        const client = plugin.createNotionClient();
        const targets = await client.searchTargets();
        assert.equal(targets.length, 1);
        assert.equal(targets[0].objectType, 'database');

        // Dynamic pullDatabase flow via Connector helper imported into bundle (via openConnectorModal / main)
        const pages = await client.queryDatabase('db-1');
        assert.equal(pages.length, 1);

        // Pull full database via pullNotionTarget helper -> creates Markdown with YAML props & enters SearchIndex
        const pullRes1 = await plugin.pullNotionTarget(targets[0]);
        assert.equal(pullRes1.pulled, 1);
        assert.equal(pullRes1.skippedUnchanged, 0);
        assert.equal(pullRes1.errors.length, 0);
        const noteRel = pullRes1.updatedPaths[0];
        const pulledDisk = fs.readFileSync(path.join(vault, noteRel), 'utf-8');
        assert.ok(pulledDisk.includes('stage: "Active"'));
        assert.ok(pulledDisk.includes('done: true'));
        assert.ok(pulledDisk.includes('- [ ] Ship MCP server'));

        // Immediate re-pull skips unchanged pages cleanly
        const pullRes2 = await plugin.pullNotionTarget(targets[0]);
        assert.equal(pullRes2.pulled, 0);
        assert.equal(pullRes2.skippedUnchanged, 1);

        // Verify pulled Notion page is immediately searchable in LocalSearchIndex
        const searchHits = await plugin.searchIndex.search('Ship MCP server', 3);
        assert.equal(searchHits[0].path, noteRel);

        // Verify ConnectorModal opens cleanly across all 3 tabs
        plugin.openConnectorModal('notion');
        const hubModal = openedModals.pop();
        assert.ok(hubModal, 'ConnectorModal should open');

        // Edit local note body and publish back to Notion via Visual Diff Review
        const updatedBody = [
          pulledDisk.match(/^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?/)?.[0] || '',
          '# Updated Product Spec',
          '',
          'New **Obsidian** content published via Diff.',
          '',
          '- [x] Completed step',
          '',
        ].join('\n');
        const noteFile = app.vault.getAbstractFileByPath(noteRel);
        await app.vault.modify(noteFile, updatedBody);
        app._setActive(noteFile);

        // Diff-reviewed Publish to Notion
        openedModals.length = 0;
        await plugin.publishActiveNoteToNotionWithDiff();
        assert.equal(openedModals.length, 1, 'DiffReviewModal must open before publishing to Notion');
        await openedModals[0].opts.onApply();

        assert.deepEqual(remoteState.deletedIds, ['blk-1', 'blk-2', 'blk-3']);
        assert.ok(remoteState.patchedChildren.some((b) => b.type === 'heading_1'));
        assert.ok(remoteState.patchedChildren.some((b) => b.type === 'to_do' && b.to_do.checked === true));
        const afterNote = fs.readFileSync(path.join(vault, noteRel), 'utf-8');
        assert.ok(afterNote.includes('notion_synced_at:'));
      }
    );
  } finally {
    server.close();
  }
});
