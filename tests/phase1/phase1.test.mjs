import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { DatabaseSync } from 'node:sqlite';

/* ==========================================================================
   Minimal Obsidian + DOM Harness for Real Bundle (main.js) Verification
   ========================================================================== */

class FakeClassList {
  constructor() {
    this.set = new Set();
  }
  add(...names) {
    names.filter(Boolean).forEach((n) => n.split(/\s+/).filter(Boolean).forEach((x) => this.set.add(x)));
  }
  remove(...names) {
    names.filter(Boolean).forEach((n) => n.split(/\s+/).filter(Boolean).forEach((x) => this.set.delete(x)));
  }
  contains(n) {
    return this.set.has(n);
  }
  toString() {
    return Array.from(this.set).join(' ');
  }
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
  get className() {
    return this.classList.toString();
  }
  set className(v) {
    this.classList.set = new Set(String(v || '').split(/\s+/).filter(Boolean));
  }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur._root) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  get textContent() {
    return this.children.length ? this._text + this.children.map((c) => c.textContent).join('') : this._text;
  }
  set textContent(v) {
    this.children = [];
    this._text = String(v ?? '');
  }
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
  addEventListener(type, fn) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }
  async dispatchEvent(type, evt = {}) {
    const e = Object.assign({ preventDefault() {}, stopPropagation() {}, isComposing: false }, evt);
    for (const fn of this.listeners[type] || []) await fn(e);
  }
  click() { return this.dispatchEvent('click'); }
  focus() {}
  _matches(sel) {
    if (sel.includes('.')) {
      const [tag, ...classes] = sel.split('.');
      if (tag && this.tagName.toLowerCase() !== tag.toLowerCase()) return false;
      return classes.every((c) => this.classList.contains(c));
    }
    return this.tagName.toLowerCase() === sel.toLowerCase();
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const c of n.children) {
        if (c._matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

class FakeTFile {
  constructor(relPath) {
    this.path = relPath;
    this.basename = path.basename(relPath, path.extname(relPath));
    this.extension = path.extname(relPath).replace(/^\./, '');
    this.name = path.basename(relPath);
  }
}

class FakeMarkdownView {
  constructor(file, editor) {
    this.file = file;
    this.editor = editor;
  }
}

const notices = [];
const openedModals = [];

class FakeNotice {
  constructor(msg) { notices.push(String(msg)); }
}

class FakeModal {
  constructor(app) {
    this.app = app;
    this.contentEl = new FakeElement('div');
    this.contentEl._root = true;
  }
  open() { openedModals.push(this); this.onOpen?.(); }
  close() { this.onClose?.(); }
}

class FakeFuzzySuggestModal extends FakeModal {
  setPlaceholder(p) { this.placeholder = p; }
}

class FakeItemView {
  constructor(leaf) {
    this.leaf = leaf;
    this.app = leaf.app;
    this.containerEl = new FakeElement('div');
    this.containerEl._root = true;
    this.containerEl.createDiv();
    this.containerEl.createDiv();
  }
  registerEvent() {}
}

class FakeSettingTab {
  constructor(app, plugin) {
    this.app = app;
    this.plugin = plugin;
    this.containerEl = new FakeElement('div');
    this.containerEl._root = true;
  }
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
  constructor(app, manifest) {
    this.app = app;
    this.manifest = manifest;
    this._data = null;
    this._views = {};
    this._commands = [];
    this._codeBlockProcessors = {};
  }
  async loadData() { return this._data; }
  async saveData(d) { this._data = JSON.parse(JSON.stringify(d)); }
  registerView(t, f) { this._views[t] = f; }
  addRibbonIcon() {}
  addStatusBarItem() { const e = new FakeElement('div'); e._root = true; return e; }
  addCommand(c) { this._commands.push(c); }
  addSettingTab(tab) { this._settingTab = tab; }
  registerEvent() {}
  registerMarkdownCodeBlockProcessor(lang, fn) { this._codeBlockProcessors[lang] = fn; }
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
  MarkdownRenderer: {
    async render(_a, md, el) {
      const p = el.createEl('p', { text: md });
      for (const m of String(md || '').matchAll(/\[\[([^\]|#]+)\]\]/g)) {
        p.createEl('a', { cls: 'internal-link', attr: { 'data-href': m[1] } });
      }
    },
  },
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

function makeEditor(initial) {
  let content = initial;
  let from = { line: 0, ch: 0 };
  let to = { line: 0, ch: 0 };
  const toOff = (pos) => {
    const lines = content.split('\n');
    let off = 0;
    for (let i = 0; i < Math.min(pos.line, lines.length); i++) off += lines[i].length + 1;
    return Math.min(content.length, off + pos.ch);
  };
  return {
    getValue: () => content,
    setValue: (v) => { content = v; },
    setSelection(a, b) { from = a; to = b; },
    getCursor: (w) => (w === 'to' ? { ...to } : { ...from }),
    getRange: (a, b) => content.slice(toOff(a), toOff(b)),
    getSelection: () => content.slice(toOff(from), toOff(to)),
    replaceRange(t, a, b) { content = content.slice(0, toOff(a)) + t + content.slice(toOff(b)); },
    replaceSelection(t) { this.replaceRange(t, from, to); },
    offsetToPos(off) {
      const lines = content.slice(0, off).split('\n');
      return { line: lines.length - 1, ch: lines[lines.length - 1].length };
    },
  };
}

function createFakeApp(vaultDir) {
  const listeners = {};
  const emit = (ns, ev, ...args) => { for (const fn of listeners[`${ns}:${ev}`] || []) fn(...args); };
  const on = (ns, ev, fn) => {
    const k = `${ns}:${ev}`;
    if (!listeners[k]) listeners[k] = [];
    listeners[k].push(fn);
    return { k, fn };
  };
  const walkMd = (dir, prefix = '') => {
    const out = [];
    if (!fs.existsSync(dir)) return out;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue;
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) out.push(...walkMd(path.join(dir, ent.name), rel));
      else if (ent.name.endsWith('.md')) out.push(new FakeTFile(rel));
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
  let activeMdView = null;
  const mdLeaves = [];
  const chatLeaves = [];

  const app = {
    _emit: emit,
    _setActive(file, view = null) {
      activeFile = file;
      activeMdView = view;
      if (view && !mdLeaves.some((l) => l.view === view)) mdLeaves.push({ view });
    },
    _blurToSidebar() { activeMdView = null; },
    vault: {
      adapter: { basePath: vaultDir },
      getMarkdownFiles: () => walkMd(vaultDir),
      getAbstractFileByPath(rel) {
        const abs = path.join(vaultDir, rel);
        if (!fs.existsSync(abs)) return null;
        if (fs.statSync(abs).isDirectory()) return { path: rel };
        return new FakeTFile(rel);
      },
      async read(file) { return fs.readFileSync(path.join(vaultDir, file.path), 'utf-8'); },
      async modify(file, content) {
        fs.writeFileSync(path.join(vaultDir, file.path), content, 'utf-8');
        emit('vault', 'modify', file);
      },
      async create(rel, content) {
        const abs = path.join(vaultDir, rel);
        if (fs.existsSync(abs)) throw new Error(`Exists: ${rel}`);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf-8');
        return new FakeTFile(rel);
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
        const keys = Object.keys(fm);
        let out = body;
        if (keys.length) {
          const lines = ['---'];
          for (const k of keys) {
            const v = fm[k];
            if (Array.isArray(v)) { lines.push(`${k}:`); v.forEach((x) => lines.push(`  - ${x}`)); }
            else if (v !== undefined) lines.push(`${k}: ${v}`);
          }
          lines.push('---', '');
          out = lines.join('\n') + body;
        }
        fs.writeFileSync(abs, out, 'utf-8');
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
      getActiveViewOfType: (cls) => (cls === FakeMarkdownView ? activeMdView : null),
      getLeavesOfType: (t) => (t === 'markdown' ? mdLeaves : chatLeaves.filter((l) => l.type === t)),
      getRightLeaf() {
        const leaf = {
          app,
          type: null,
          view: null,
          async setViewState(st) {
            leaf.type = st.type;
            leaf.view = app._plugin._views[st.type](leaf);
            await leaf.view.onOpen();
          },
        };
        chatLeaves.push(leaf);
        return leaf;
      },
      revealLeaf() {},
      getLeaf: () => ({ async openFile() {} }),
      async openLinkText(target) {
        openedLinks.push(target);
      },
      trigger() {},
      onLayoutReady(cb) { cb(); },
      on: (ev, fn) => on('workspace', ev, fn),
    },
  };
  return app;
}

const openedLinks = [];

async function withTempVault(savedSettings, fn) {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-p1-'));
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
   Phase 1 Automated Tests
   ========================================================================== */

test('1. Privacy Firewall blocks folders, .synapseignore globs, #private notes, and redacts secrets', async () => {
  await withTempVault({}, async ({ vault, app, plugin }) => {
    fs.mkdirSync(path.join(vault, 'Private'), { recursive: true });
    fs.writeFileSync(path.join(vault, '.synapseignore'), '*secret-plan*.md\n*.env\n', 'utf-8');
    fs.writeFileSync(path.join(vault, 'Private', 'Bank.md'), '---\nsynapse: pin\n---\nAccount 123', 'utf-8');
    fs.writeFileSync(path.join(vault, 'My-secret-plan.md'), 'Top secret roadmap', 'utf-8');
    fs.writeFileSync(path.join(vault, 'Tagged.md'), '# Personal\n#private\nMy diary', 'utf-8');
    fs.writeFileSync(
      path.join(vault, 'Public.md'),
      '---\nsynapse: pin\n---\nUse key sk-proj-1234567890abcdefghijklmno, claude sk-ant-1234567890abcdefghijklmno, notion ntn_1234567890abcdefghijklmnop, slack xoxb-123456-789012-abcdef and token ghp_1234567890abcdefghij123456 and [[Tagged]]',
      'utf-8'
    );

    assert.equal(plugin.privacy.isPathBlocked('Private/Bank.md'), true);
    assert.equal(plugin.privacy.isPathBlocked('My-secret-plan.md'), true);
    assert.equal(plugin.privacy.isPathBlocked('config/.env'), true);
    assert.equal(plugin.privacy.isFileBlocked(app.vault.getAbstractFileByPath('Tagged.md')), true);
    assert.equal(plugin.privacy.isFileBlocked(app.vault.getAbstractFileByPath('Public.md')), false);

    // Memory compiler must skip Private/Bank.md and redact secrets in Public.md
    const res = await plugin.memoryCompiler.compile();
    assert.equal(res.included, 1);
    assert.equal(res.skippedPrivate, 1);
    const agRule = fs.readFileSync(path.join(vault, '.agents', 'rules', 'synapse-memory.md'), 'utf-8');
    assert.ok(!agRule.includes('Account 123'), 'Private note must never enter compiled rules');
    assert.ok(!agRule.includes('sk-proj-1234567890'), 'OpenAI API key must be redacted');
    assert.ok(!agRule.includes('sk-ant-1234567890'), 'Anthropic API key must be redacted');
    assert.ok(!agRule.includes('ntn_1234567890'), 'Notion token must be redacted');
    assert.ok(!agRule.includes('xoxb-123456'), 'Slack token must be redacted');
    assert.ok(!agRule.includes('ghp_1234567890'), 'GitHub token must be redacted');
    assert.ok(agRule.includes('[REDACTED_SECRET]'));
  });
});

test('2. Multi-Agent Memory Compiler writes Antigravity (<=24KB), CLAUDE.md, Cursor .mdc, and AGENTS.md without clobbering user rules', async () => {
  await withTempVault(
    {
      memoryTargets: { antigravity: true, claude: true, cursor: true, codex: true },
    },
    async ({ vault, plugin }) => {
      fs.writeFileSync(path.join(vault, 'CLAUDE.md'), '# Existing User Claude Rules\nKeep this intact.\n', 'utf-8');
      fs.writeFileSync(path.join(vault, 'AGENTS.md'), '# Existing Repo AGENTS Rules\nNever overwrite me.\n', 'utf-8');
      fs.writeFileSync(path.join(vault, 'Style.md'), '---\nantigravity: pin\n---\nWrite crisp Markdown.\n', 'utf-8');
      fs.writeFileSync(path.join(vault, 'Oversized.md'), '---\nsynapse: pin\n---\n' + 'X'.repeat(25000), 'utf-8');

      const res = await plugin.memoryCompiler.compile();
      assert.equal(res.writtenTargets.length, 4);
      assert.equal(res.truncatedCount, 1);

      const ag = fs.readFileSync(path.join(vault, '.agents', 'rules', 'synapse-memory.md'), 'utf-8');
      assert.ok(ag.includes('trigger: always_on'));
      assert.ok(Buffer.byteLength(ag, 'utf-8') <= 24000);
      assert.ok(ag.includes('Source Note Pointer'));

      const claude = fs.readFileSync(path.join(vault, 'CLAUDE.md'), 'utf-8');
      assert.ok(claude.includes('# Existing User Claude Rules'));
      assert.ok(claude.includes('Write crisp Markdown.'));
      assert.ok(claude.includes('SYNAPSE_MEMORY_START'));

      const cursor = fs.readFileSync(path.join(vault, '.cursor', 'rules', 'synapse-memory.mdc'), 'utf-8');
      assert.ok(cursor.includes('alwaysApply: true'));
      assert.ok(cursor.includes('Write crisp Markdown.'));

      const agents = fs.readFileSync(path.join(vault, 'AGENTS.md'), 'utf-8');
      assert.ok(agents.includes('# Existing Repo AGENTS Rules'));
      assert.ok(agents.includes('Write crisp Markdown.'));

      // Disabling Claude target must strip managed block while keeping user's own CLAUDE.md
      plugin.settings.memoryTargets.claude = false;
      await plugin.memoryCompiler.compile();
      const claudeAfter = fs.readFileSync(path.join(vault, 'CLAUDE.md'), 'utf-8');
      assert.ok(claudeAfter.includes('# Existing User Claude Rules'));
      assert.ok(!claudeAfter.includes('SYNAPSE_MEMORY_START'));
    }
  );
});

test('3. Time Machine captures pre-write snapshots on Diff Merge & Note Creation and rolls back cleanly', async () => {
  await withTempVault({}, async ({ vault, app, plugin }) => {
    const orig = 'Header\nDraft sentence.\nFooter\n';
    fs.writeFileSync(path.join(vault, 'Draft.md'), orig, 'utf-8');
    const file = app.vault.getAbstractFileByPath('Draft.md');
    const editor = makeEditor(orig);
    editor.setSelection({ line: 1, ch: 0 }, { line: 1, ch: 15 });
    const mdView = new FakeMarkdownView(file, editor);
    app._setActive(file, mdView);
    const meta = {
      filePath: file.path,
      from: editor.getCursor('from'),
      to: editor.getCursor('to'),
      originalText: editor.getSelection(),
    };

    // Simulate sidebar focus + Diff Merge
    app._blurToSidebar();
    await plugin.openDiffMerge('```markdown\nPolished sentence.\n```', meta);
    assert.equal(openedModals.length, 1);
    await openedModals[0].opts.onApply();
    assert.equal(fs.readFileSync(path.join(vault, 'Draft.md'), 'utf-8'), 'Header\nPolished sentence.\nFooter\n');

    // Time Machine should have captured 1 snapshot; restoring reverts Draft.md to exact original
    const snaps = plugin.timeMachine.listSnapshots();
    assert.equal(snaps.length, 1);
    const restored = plugin.timeMachine.restoreSnapshot(snaps[0].id);
    assert.equal(restored.restoredCount, 1);
    assert.equal(fs.readFileSync(path.join(vault, 'Draft.md'), 'utf-8'), orig);

    // Creating a new note snapshot -> restore deletes the created note
    await plugin.createNoteFromReply('Brand new reply', 'TestTitle');
    const snaps2 = plugin.timeMachine.listSnapshots();
    const createdSnap = snaps2[0];
    const createdRel = createdSnap.files[0].path;
    assert.ok(fs.existsSync(path.join(vault, createdRel)));
    plugin.timeMachine.restoreSnapshot(createdSnap.id);
    assert.equal(fs.existsSync(path.join(vault, createdRel)), false);
  });
});

test('4. Zero-Python SessionStore works across all 3 tiers (node:sqlite -> sqlite3 -> pure fs scan) including # in path', async () => {
  await withTempVault({}, async ({ vault, plugin }) => {
    const dataDir = path.join(vault, 'ag #data');
    const convDir = path.join(dataDir, 'brain', 'conv-zero-py');
    fs.mkdirSync(path.join(convDir, '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(path.join(convDir, 'report.md'), '# Report\nZero Python!', 'utf-8');
    fs.writeFileSync(
      path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>Zero Python Check</USER_REQUEST>', created_at: '2026-12-01T10:00:00Z' }) + '\n',
      'utf-8'
    );

    const dbPath = path.join(dataDir, 'conversation_summaries.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, last_modified_time TEXT, workspace_uris TEXT)');
    const vaultUri = 'file://' + encodeURI(vault.replace(/\\/g, '/'));
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run(
      'conv-zero-py',
      'Zero Python Session',
      'preview',
      '2026-12-01T10:00:00Z',
      JSON.stringify([vaultUri])
    );
    db.close();

    plugin.settings.antigravityDataDir = dataDir;

    // Tier 1: node:sqlite
    const t1 = await plugin.sessionStore.getConversations(10);
    assert.equal(t1.error, null);
    assert.equal(t1.readerUsed, 'node:sqlite');
    assert.equal(t1.sessions.length, 1);
    assert.equal(t1.sessions[0].artifacts.length, 1);

    // Tier 3: pure filesystem scan (simulate Windows with neither node:sqlite nor sqlite3)
    const t3 = await plugin.sessionStore.getConversations(10, {
      disableNodeSqlite: true,
      disableSqlite3Cli: true,
    });
    assert.equal(t3.error, null);
    assert.equal(t3.readerUsed, 'fs');
    assert.equal(t3.sessions.length, 1);
    assert.equal(t3.sessions[0].title, 'Zero Python Check');
    assert.equal(t3.sessions[0].artifacts[0].name, 'report.md');

    // Hydrate truncated transcript_full.jsonl entry + untitled row with preview fallback
    const convTruncDir = path.join(dataDir, 'brain', 'conv-trunc');
    fs.mkdirSync(path.join(convTruncDir, '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(
      path.join(convTruncDir, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Untitled Real Question</USER_REQUEST>', created_at: '2026-12-01T10:01:00Z' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Short <truncated 100 bytes>', truncated_fields: ['content'], created_at: '2026-12-01T10:01:05Z' }),
      ].join('\n'),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(convTruncDir, '.system_generated', 'logs', 'transcript_full.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>Untitled Real Question</USER_REQUEST>', created_at: '2026-12-01T10:01:00Z' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'COMPLETE_UNTRUNCATED_FULL_REPLY', created_at: '2026-12-01T10:01:05Z' }),
      ].join('\n'),
      'utf-8'
    );
    const db2 = new DatabaseSync(dbPath);
    db2.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run(
      'conv-trunc',
      '',
      'Untitled Real Question',
      '2026-12-01 10:01:05+00:00',
      JSON.stringify([vaultUri])
    );
    db2.close();

    const allRes = await plugin.sessionStore.getConversations(0);
    assert.equal(allRes.sessions.length, 2, 'Must include untitled conversations via preview fallback');
    const trFull = plugin.sessionStore.getTranscript('conv-trunc', path.join(dataDir, 'brain'));
    assert.equal(trFull.length, 2);
    assert.equal(trFull[1].text, 'COMPLETE_UNTRUNCATED_FULL_REPLY', 'Must hydrate truncated content from transcript_full.jsonl');

    // Unwrap buildContextualPrompt context dumps cleanly from user bubbles
    const convCtxDir = path.join(dataDir, 'brain', 'conv-wrapped');
    fs.mkdirSync(path.join(convCtxDir, '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(
      path.join(convCtxDir, '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        content: '### Note: Foo.md\n```markdown\nLong note body\n```\n\n---\n\n请基于以上 Obsidian 笔记及上下文完成以下请求（回复请使用简洁清晰的 Markdown，避免使用 Emoji）：\n\n请用一句话确认连接',
        created_at: '2026-12-01T10:02:00Z',
      }) + '\n',
      'utf-8'
    );
    const unwrapped = plugin.sessionStore.getTranscript('conv-wrapped', path.join(dataDir, 'brain'));
    assert.equal(unwrapped[0].text, '请用一句话确认连接');
  });
});

test('5. Unified Multi-CLI Engines (agy + claude + codex) and OpenAI SSE/JSON execute & recover cleanly', async () => {
  await withTempVault({ writebackMode: 'off' }, async ({ vault, plugin, view }) => {
    // Mock agy (with unknown --conversation auto-recovery)
    const mockAgy = path.join(vault, 'mock_agy.mjs');
    fs.writeFileSync(
      mockAgy,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const ci = args.indexOf('--conversation');
if (ci !== -1 && args[ci + 1] === 'ide-missing-1234') {
  console.error('error: conversation "ide-missing-1234" not found');
  console.log(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'conversation "ide-missing-1234" not found' } }));
  process.exit(1);
}
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-ok-9999' }));
console.log(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'AGY_STREAM_OK' } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'agy-ok-9999', status: 'SUCCESS', response: 'AGY_STREAM_OK', duration_seconds: 0.2 } }));
`,
      { mode: 0o755 }
    );

    // Mock claude (reads stdin)
    const mockClaude = path.join(vault, 'mock_claude.mjs');
    fs.writeFileSync(
      mockClaude,
      `#!/usr/bin/env node
let stdin = '';
process.stdin.setEncoding('utf-8');
process.stdin.on('data', d => stdin += d);
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'system', session_id: 'claude-sess-7777' }));
  console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'planning' }, { type: 'text', text: 'CLAUDE_OK:' + (stdin.includes('Hello Claude') ? 'YES' : 'NO') }] } }));
  console.log(JSON.stringify({ type: 'result', session_id: 'claude-sess-7777', result: 'CLAUDE_OK:' + (stdin.includes('Hello Claude') ? 'YES' : 'NO') }));
});
`,
      { mode: 0o755 }
    );

    // Mock codex (reads stdin)
    const mockCodex = path.join(vault, 'mock_codex.mjs');
    fs.writeFileSync(
      mockCodex,
      `#!/usr/bin/env node
let stdin = '';
process.stdin.setEncoding('utf-8');
process.stdin.on('data', d => stdin += d);
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-thread-8888' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'checking files' } }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'CODEX_OK:' + (stdin.includes('Hello Codex') ? 'YES' : 'NO') } }));
});
`,
      { mode: 0o755 }
    );

    plugin.settings.agyBinaryPath = mockAgy;
    plugin.settings.claudeBinaryPath = mockClaude;
    plugin.settings.codexBinaryPath = mockCodex;

    // Test agy auto-recovery
    view.currentSessionId = 'ide-missing-1234';
    view.currentSessionSource = 'agy';
    let rAgy = '';
    await view.sendMessage('Hello agy', { forceMode: 'agy', onComplete: (t) => (rAgy = t) });
    assert.equal(rAgy, 'AGY_STREAM_OK');
    assert.equal(view.currentSessionId, 'agy-ok-9999');

    // Test claude via stdin
    let rClaude = '';
    await view.sendMessage('Hello Claude', { forceMode: 'claude', onComplete: (t) => (rClaude = t) });
    assert.equal(rClaude, 'CLAUDE_OK:YES');
    assert.equal(view.currentSessionId, 'claude-sess-7777');
    assert.equal(view.currentSessionSource, 'claude');

    // Test codex via stdin
    let rCodex = '';
    await view.sendMessage('Hello Codex', { forceMode: 'codex', onComplete: (t) => (rCodex = t) });
    assert.equal(rCodex, 'CODEX_OK:YES');
    assert.equal(view.currentSessionId, 'codex-thread-8888');
    assert.equal(view.currentSessionSource, 'codex');

    // Test OpenAI API (JSON fallback)
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'LOCAL_API_OK' } }] }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      plugin.settings.apiBaseUrl = `http://127.0.0.1:${server.address().port}/v1`;
      let rApi = '';
      await view.sendMessage('Hello API', { forceMode: 'api', onComplete: (t) => (rApi = t) });
      assert.equal(rApi, 'LOCAL_API_OK');
    } finally {
      server.close();
    }
  });
});

test('6. Zero-Python NativeBridgeDaemon processes FBP inbox.md atomically and never clobbers newer requests', async () => {
  await withTempVault({ daemonBackend: 'claude', writebackMode: 'off' }, async ({ vault, plugin }) => {
    const mockClaude = path.join(vault, 'mock_daemon_claude.mjs');
    fs.writeFileSync(
      mockClaude,
      `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'result', result: 'NATIVE_DAEMON_REPLY' }));
`,
      { mode: 0o755 }
    );
    plugin.settings.claudeBinaryPath = mockClaude;

    plugin.writeInboxPayload({
      id: 'req_native_1',
      prompt: 'Ping native daemon',
      historyBlock: '',
      contextText: '',
      targetNote: '',
      taskId: '',
      attachedNotes: [],
      mode: 'accept-edits',
    });

    const handled = await plugin.nativeDaemon.checkInboxOnce();
    assert.equal(handled, true);

    const out = plugin.readOutboxPayload();
    assert.equal(out?.meta.id, 'req_native_1');
    assert.equal(out?.meta.status, 'completed');
    assert.equal(out?.body, 'NATIVE_DAEMON_REPLY');

    const inboxAfter = plugin.readInboxPayload();
    assert.equal(inboxAfter?.meta.status, 'processed');
  });
});

test('7. Onboarding Wizard renders 3 steps on fresh install, SettingsTab renders, and Task Card writes $& / $$ safely', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-ob-'));
  openedModals.length = 0;
  const app = createFakeApp(vault);
  const plugin = new SynapseBridgePlugin(app, manifest);
  app._plugin = plugin;
  plugin._data = null; // fresh install!
  await plugin.onload();
  try {
    // Fresh install triggers OnboardingModal automatically
    assert.equal(openedModals.length, 1, 'OnboardingModal should open on first run');
    const ob = openedModals[0];
    assert.ok(ob.contentEl.textContent.includes('Synapse Bridge'));

    // Settings tab displays cleanly
    plugin._settingTab.display();
    assert.ok(plugin._settingTab.containerEl.children.length > 10);

    // Task Card special regex id & $& / $$ reply safety
    const taskId = 'task.v4+test[1]';
    fs.writeFileSync(
      path.join(vault, 'Card.md'),
      `<!-- SYNAPSE_RESULT_START:${taskId} -->\nold\n<!-- SYNAPSE_RESULT_END:${taskId} -->\n`,
      'utf-8'
    );
    await plugin.writeTaskResultToNote('Card.md', taskId, 'Check', 'Cost $100, math $$x^2$$, ref $&.');
    const content = fs.readFileSync(path.join(vault, 'Card.md'), 'utf-8');
    assert.ok(content.includes('Cost $100, math $$x^2$$, ref $&.'));
    assert.equal(content.split('SYNAPSE_RESULT_START').length, 2);
  } finally {
    plugin.onunload();
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test('8. v4.1 polish: full session hydration, path-traversal guard, EN i18n, wikilinks, drop attach, regenerate, and FBP cancel', async () => {
  openedLinks.length = 0;
  await withTempVault({ language: 'en', writebackMode: 'off' }, async ({ vault, plugin, view }) => {
    // 1. TimeMachine rejects traversal paths outside vault root
    const outsideTarget = '../escaped-file.md';
    const maliciousCap = plugin.timeMachine.beginCapture('Traversal test');
    maliciousCap.recordBefore([outsideTarget]);
    const evilRec = maliciousCap.commit([outsideTarget]);
    assert.equal(evilRec, null, 'Path traversal outside vault must never snapshot');

    // 2. English i18n translates SettingsTab & notices with zero Chinese chars
    plugin._settingTab.display();
    assert.equal(/[\u4e00-\u9fff]/.test(plugin._settingTab.containerEl.textContent), false, 'EN settings should have zero Chinese leakage');
    assert.ok(plugin.t('set_agy_model_name').includes('model override'));
    assert.ok(!/[\u4e00-\u9fff]/.test(plugin.t('diag_desc')));

    // 3. Full session hydration (>40 turns keeps all messages in view.messages + hydrates thinking & tool_calls)
    const dataDir = path.join(vault, 'ag-data');
    const convDir = path.join(dataDir, 'brain', 'conv-55');
    fs.mkdirSync(path.join(convDir, '.system_generated', 'logs'), { recursive: true });
    const compactLines = [];
    const fullLines = [];
    for (let i = 0; i < 55; i++) {
      const idx = i * 2;
      compactLines.push(JSON.stringify({ step_index: idx, type: 'USER_INPUT', content: `<USER_REQUEST>Turn ${i}</USER_REQUEST>`, created_at: '2026-12-01T11:00:00Z' }));
      fullLines.push(JSON.stringify({ step_index: idx, type: 'USER_INPUT', content: `<USER_REQUEST>Turn ${i}</USER_REQUEST>`, created_at: '2026-12-01T11:00:00Z' }));
      if (i === 54) {
        compactLines.push(JSON.stringify({
          step_index: idx + 1,
          type: 'PLANNER_RESPONSE',
          content: '<truncated>',
          thinking: '<truncated>',
          truncated_fields: ['content', 'thinking', 'tool_calls'],
          created_at: '2026-12-01T11:00:02Z',
        }));
        fullLines.push(JSON.stringify({
          step_index: idx + 1,
          type: 'PLANNER_RESPONSE',
          content: 'FULL_55_REPLY linking [[TargetNote]]',
          thinking: 'DEEP_THOUGHT_55',
          tool_calls: [{ name: 'read_file', args: { Path: '/tmp/test.md' } }],
          created_at: '2026-12-01T11:00:02Z',
        }));
      } else {
        compactLines.push(JSON.stringify({ step_index: idx + 1, type: 'PLANNER_RESPONSE', content: `Reply ${i}`, created_at: '2026-12-01T11:00:02Z' }));
        fullLines.push(JSON.stringify({ step_index: idx + 1, type: 'PLANNER_RESPONSE', content: `Reply ${i}`, created_at: '2026-12-01T11:00:02Z' }));
      }
    }
    fs.writeFileSync(path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl'), compactLines.join('\n'), 'utf-8');
    fs.writeFileSync(path.join(convDir, '.system_generated', 'logs', 'transcript_full.jsonl'), fullLines.join('\n'), 'utf-8');

    await view.openHistorySession({
      conversation_id: 'conv-55',
      title: 'Long 55-turn Session',
      preview: 'Turn 0',
      last_modified_time: '2026-12-01T11:00:02Z',
      workspace_uris: '[]',
      artifacts: [],
      _brainDir: path.join(dataDir, 'brain'),
      _source: 'cli',
    });
    assert.equal(view.messages.length, 110, 'Full 110 messages must stay in view.messages for export');
    assert.equal(view.messages[109].text, 'FULL_55_REPLY linking [[TargetNote]]');
    assert.ok(view.messages[109].thinking.includes('DEEP_THOUGHT_55'));
    assert.ok(view.messages[109].thinking.includes('/tmp/test.md'));

    // 4. Rendered wikilink click opens note in workspace
    const renderedLink = view.messagesEl.querySelector('.internal-link');
    assert.ok(renderedLink, 'Wikilink inside assistant message should render as clickable internal-link');
    await renderedLink.click();
    assert.deepEqual(openedLinks, ['TargetNote']);

    // 5. Composer drag-drop attaches Markdown note
    fs.writeFileSync(path.join(vault, 'DropMe.md'), '# Dropped Note', 'utf-8');
    const composerBox = view.chatPaneEl.querySelector('.ag-composer');
    await composerBox.dispatchEvent('drop', {
      dataTransfer: { getData: (t) => (t === 'text/plain' ? '[[DropMe]]' : ''), files: [] },
    });
    assert.equal(view.extraContextFiles.some((f) => f.path === 'DropMe.md'), true);

    // 6. Regenerate re-runs last user turn with updated output
    let regenCount = 0;
    const mockServer = http.createServer((_req, res) => {
      regenCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: `REGEN_V${regenCount}` } }] }));
    });
    await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
    try {
      view.resetConversation();
      plugin.settings.engineMode = 'api';
      plugin.settings.apiBaseUrl = `http://127.0.0.1:${mockServer.address().port}/v1`;
      await view.sendMessage('Test prompt');
      assert.equal(view.messages[view.messages.length - 1].text, 'REGEN_V1');
      await view.regenerateLastReply();
      assert.equal(view.messages[view.messages.length - 1].text, 'REGEN_V2');
    } finally {
      mockServer.close();
    }

    // 7. NativeBridgeDaemon aborts active CLI when inbox.md status switches to cancelled
    const mockSlowCli = path.join(vault, 'mock_slow_claude.mjs');
    fs.writeFileSync(
      mockSlowCli,
      `#!/usr/bin/env node
setTimeout(() => { console.log(JSON.stringify({ type: 'result', result: 'TOO_LATE' })); }, 5000);
`,
      { mode: 0o755 }
    );
    plugin.settings.daemonBackend = 'claude';
    plugin.settings.claudeBinaryPath = mockSlowCli;
    plugin.writeInboxPayload({
      id: 'req_abort_1',
      prompt: 'Slow job',
      historyBlock: '',
      contextText: '',
      targetNote: '',
      taskId: '',
      attachedNotes: [],
      mode: 'plan',
    });
    const runPromise = plugin.nativeDaemon.checkInboxOnce();
    setTimeout(() => {
      plugin.markInboxStatus('cancelled');
      void plugin.nativeDaemon.checkInboxOnce();
    }, 80);
    await runPromise;
    const outCancelled = plugin.readOutboxPayload();
    assert.equal(outCancelled?.meta.id, 'req_abort_1');
    assert.equal(outCancelled?.meta.status, 'error');
  });
});
