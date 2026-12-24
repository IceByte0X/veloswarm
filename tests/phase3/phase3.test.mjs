import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { execFileSync } from 'node:child_process';
import esbuild from 'esbuild';

/* ==========================================================================
   Obsidian + DOM Harness for Phase 3 Verification (main.js v5.0.0)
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
  get parentElement() { return this.parentNode; }
  focus() {}
  scrollTo(opts) { if (opts && typeof opts.top === 'number') this.scrollTop = opts.top; }
  get isConnected() {
    let cur = this;
    while (cur) { if (cur._root) return true; cur = cur.parentNode; }
    return false;
  }
  createEl(t, o = {}) { return this.appendChild(new FakeElement(t, o)); }
  createDiv(o = {}) { return this.createEl('div', o); }
  createSpan(o = {}) { return this.createEl('span', o); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { if (!this.listeners[type]) this.listeners[type] = []; this.listeners[type].push(fn); }
  async dispatchEvent(type, evt = {}) {
    const e = Object.assign({ preventDefault() {}, stopPropagation() {}, isComposing: false }, evt);
    for (const fn of this.listeners[type] || []) await fn(e);
  }
  click() { return this.dispatchEvent('click'); }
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
      this.stat = { mtime: st ? st.mtimeMs : Date.now(), size: st ? st.size : 0 };
    } catch {
      this.stat = { mtime: Date.now(), size: 0 };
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
  addToggle(cb) { const t = { setValue() { return t; }, onChange() { return t; } }; cb(t); return this; }
  addDropdown(cb) { const d = { addOption() { return d; }, setValue() { return d; }, onChange() { return d; } }; cb(d); return this; }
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
    return { frontmatter: fm, tags: [], links: [] };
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
      resolvedLinks: {},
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
      openLinkText: async () => {},
      trigger() {},
      onLayoutReady(cb) { cb(); },
      on: (ev, fn) => on('workspace', ev, fn),
    },
  };
  return app;
}

async function withTempVault(savedSettings, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-p3-'));
  const prevHome = process.env.HOME;
  const fakeHome = path.join(dir, '_home');
  fs.mkdirSync(fakeHome, { recursive: true });
  process.env.HOME = fakeHome;
  const app = createFakeApp(dir);
  const plugin = new SynapseBridgePlugin(app, manifest);
  app._plugin = plugin;
  if (savedSettings) await plugin.saveData(savedSettings);
  await plugin.onload();
  try {
    return await fn({ dir, app, plugin });
  } finally {
    plugin.onunload();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function loadLicenseModule(tmpDir) {
  const outfile = path.join(tmpDir, 'license-manager.cjs');
  await esbuild.build({
    entryPoints: ['packages/agent-core/src/licensing/license-manager.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['obsidian', 'crypto'],
    outfile,
    logLevel: 'silent',
  });
  return cjsRequire(outfile);
}

/* ==========================================================================
   Phase 3 Tests
   ========================================================================== */

test('P3-1: Ed25519 Pro License hardening — immutable pubkey, device binding, signed online activation & tamper-resistant trial', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-lic-'));
  // Generate ephemeral test keypair using our keygen CLI stdout
  const kpOut = execFileSync('node', ['scripts/keygen-pro.mjs', 'gen-keypair'], {
    encoding: 'utf-8',
  });
  const pubMatch = kpOut.match(/-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/);
  const privMatch = kpOut.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/);
  assert.ok(pubMatch && privMatch, 'Failed to extract PEM blocks from keygen-pro.mjs');
  const pubPem = `${pubMatch[0]}\n`;
  const privPem = `${privMatch[0]}\n`;
  const privOut = path.join(tmpDir, 'test-priv.pem');
  fs.writeFileSync(privOut, privPem, 'utf-8');

  const signPayload = (obj) => {
    const payloadB64 = Buffer.from(JSON.stringify(obj), 'utf-8').toString('base64url');
    const sigB64 = crypto
      .sign(null, Buffer.from(payloadB64, 'utf-8'), crypto.createPrivateKey(privPem))
      .toString('base64url');
    return `SYNAPSE-PRO-${payloadB64}.${sigB64}`;
  };

  const deviceA = 'AABBCCDDEEFF001122334455';
  const deviceB = '99887766554433221100AABB';

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (String(body.licenseKey || '') === 'UNSIGNED-SPOOF-KEY') {
        // Malicious spoof server returning unsigned { valid: true } — MUST BE REJECTED!
        res.end(JSON.stringify({ valid: true, tier: 'lifetime', holder: 'Attacker', expiresAt: null }));
        return;
      }
      if (String(body.licenseKey || '') === 'ONLINE-ORDER-2026') {
        const signedKey = signPayload({
          plan: 'pro',
          tier: 'lifetime',
          holder: 'Online Buyer',
          keyId: 'ord_2026',
          issuedAt: '2026-12-01T00:00:00Z',
          expiresAt: null,
          deviceId: body.deviceId || null,
          maxDevices: 2,
          features: ['*'],
        });
        res.end(JSON.stringify({ signedKey }));
        return;
      }
      res.end(JSON.stringify({ error: 'Unknown order key' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const activateUrl = `http://127.0.0.1:${addr.port}/activate`;

  try {
    const signEnv = { ...process.env, SYNAPSE_PRO_PRIVATE_KEY_FILE: privOut };
    const signedValid = execFileSync(
      'node',
      ['scripts/keygen-pro.mjs', 'sign', 'Alice', 'lifetime', '0', '--device', deviceA, '--seats', '1'],
      { encoding: 'utf-8', env: signEnv }
    ).trim();
    const signedExpired = signPayload({
      plan: 'pro',
      tier: 'annual',
      holder: 'Bob',
      issuedAt: '2019-01-01T00:00:00Z',
      expiresAt: '2020-01-01T00:00:00Z',
      features: ['*'],
    });

    const { LicenseManager } = await loadLicenseModule(tmpDir);
    const anchorPath = path.join(tmpDir, 'trial-anchor.json');
    const settings = {
      proLicenseKey: '',
      proTrialStartedAt: '',
      proActivationEndpoint: '',
    };
    const mgr = new LicenseManager(() => settings, {
      publicKeyOverridePem: pubPem,
      trustedActivationEndpoint: activateUrl,
      deviceFingerprintOverride: deviceA,
      trialAnchorPath: anchorPath,
    });

    // 0. Env override attack (SYNAPSE_PRO_PUBLIC_KEY) MUST be completely ignored in default prod manager
    const prevEnvPub = process.env.SYNAPSE_PRO_PUBLIC_KEY;
    process.env.SYNAPSE_PRO_PUBLIC_KEY = pubPem;
    try {
      const prodMgr = new LicenseManager(() => settings, {
        deviceFingerprintOverride: deviceA,
        trialAnchorPath: path.join(tmpDir, 'prod-anchor.json'),
      });
      assert.equal(prodMgr.verifyKey(signedValid).valid, false);
    } finally {
      if (prevEnvPub === undefined) delete process.env.SYNAPSE_PRO_PUBLIC_KEY;
      else process.env.SYNAPSE_PRO_PUBLIC_KEY = prevEnvPub;
    }

    // 1. Free state
    assert.equal(mgr.getStatus().status, 'free');
    assert.equal(mgr.hasFeature('workflows'), false);

    // 2. Tamper-resistant trial: start on Dec 8, active on Day 3, deleting settings CANNOT reset, clock rollback rejected, expired Day 15
    const dec8 = Date.parse('2026-12-08T00:00:00Z');
    const dec10 = Date.parse('2026-12-10T00:00:00Z');
    const dec25 = Date.parse('2026-12-25T00:00:00Z');
    const started = mgr.startTrial(dec8);
    assert.equal(started.alreadyUsed, false);
    settings.proTrialStartedAt = started.startedAtIso;

    const trialOk = mgr.getStatus(dec10);
    assert.equal(trialOk.status, 'trial');
    assert.equal(trialOk.isPro, true);
    assert.equal(trialOk.trialDaysRemaining, 12);
    assert.equal(mgr.hasFeature('workflows', dec10), true);

    // Clearing proTrialStartedAt in data.json still remembers original trial anchor!
    settings.proTrialStartedAt = '';
    assert.equal(mgr.getStatus(dec10).trialDaysRemaining, 12);

    // Setting system clock backwards past lastSeenMs -> rejected as clock rollback!
    const rollbackRes = mgr.getStatus(Date.parse('2026-12-09T00:00:00Z'));
    assert.equal(rollbackRes.status, 'expired');
    assert.equal(rollbackRes.isPro, false);
    assert.match(rollbackRes.reason || '', /Clock rollback/i);

    // Trial naturally expires after 14 days
    assert.equal(mgr.getStatus(dec25).status, 'expired');
    assert.equal(mgr.getStatus(dec25).isPro, false);

    // 3. Valid device-bound Ed25519 key wins over expired trial on matching deviceA
    settings.proLicenseKey = signedValid;
    const activeRes = mgr.getStatus(dec25);
    assert.equal(activeRes.status, 'active');
    assert.equal(activeRes.isPro, true);
    assert.equal(activeRes.holder, 'Alice');
    assert.equal(mgr.hasFeature('workflows', dec25), true);

    // 3b. Same key copied onto another machine (deviceB) MUST BE REJECTED!
    const otherDeviceMgr = new LicenseManager(() => settings, {
      publicKeyOverridePem: pubPem,
      deviceFingerprintOverride: deviceB,
      trialAnchorPath: path.join(tmpDir, 'other-anchor.json'),
    });
    const wrongDev = otherDeviceMgr.verifyKey(signedValid, dec25);
    assert.equal(wrongDev.valid, false);
    assert.match(wrongDev.reason || '', /another device/i);

    // 4. Tamper signature -> must fail cryptographically
    const dotPos = signedValid.indexOf('.');
    const sigPart = signedValid.slice(dotPos + 1);
    const flipped = (sigPart[0] === 'A' ? 'B' : 'A') + sigPart.slice(1);
    const tamperedKey = `${signedValid.slice(0, dotPos)}.${flipped}`;
    assert.equal(mgr.verifyKey(tamperedKey, dec25).status, 'invalid');
    assert.equal(mgr.verifyKey(tamperedKey, dec25).isPro, false);

    // 5. Expired key -> expired
    const expRes = mgr.verifyKey(signedExpired, dec25);
    assert.equal(expRes.status, 'expired');
    assert.equal(expRes.isPro, false);

    // 6a. Unsigned { valid: true } spoof server response MUST BE REJECTED!
    const spoofRes = await mgr.activateOnline('UNSIGNED-SPOOF-KEY');
    assert.equal(spoofRes.valid, false);
    assert.equal(spoofRes.isPro, false);

    // 6b. Untrusted user-supplied proActivationEndpoint MUST BE REJECTED when no trusted override
    settings.proActivationEndpoint = activateUrl;
    const untrustedMgr = new LicenseManager(() => settings, {
      publicKeyOverridePem: pubPem,
      deviceFingerprintOverride: deviceA,
      trialAnchorPath: path.join(tmpDir, 'untrusted-anchor.json'),
    });
    const untrustedRes = await untrustedMgr.activateOnline('ONLINE-ORDER-2026');
    assert.equal(untrustedRes.valid, false);

    // 6c. Trusted online activation returning Ed25519 device-bound signedKey succeeds!
    const online = await mgr.activateOnline('ONLINE-ORDER-2026');
    assert.equal(online.valid, true);
    assert.equal(online.holder, 'Online Buyer');
    assert.equal(online.deviceId, deviceA);
    assert.ok(online.signedKey && online.signedKey.startsWith('SYNAPSE-PRO-'));
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P3-2: Feishu Mock REST Server -> Auth Cache, Wiki Pull, Incremental Skip & Diff Publish Back', async () => {
  let authHits = 0;
  let docRevision = 3;
  let remoteBlocks = [
    { block_id: 'doc_fs_1', parent_id: '', block_type: 1, children: ['blk_h', 'blk_p', 'blk_todo', 'blk_code'] },
    {
      block_id: 'blk_h',
      parent_id: 'doc_fs_1',
      block_type: 4, // heading2
      heading2: { elements: [{ text_run: { content: 'Architecture Notes' } }] },
    },
    {
      block_id: 'blk_p',
      parent_id: 'doc_fs_1',
      block_type: 2,
      text: { elements: [{ text_run: { content: 'Feishu remote body ', text_element_style: {} } }, { text_run: { content: 'bolded', text_element_style: { bold: true } } }] },
    },
    {
      block_id: 'blk_todo',
      parent_id: 'doc_fs_1',
      block_type: 17,
      todo: { style: { done: true }, elements: [{ text_run: { content: 'Review contract' } }] },
    },
    {
      block_id: 'blk_code',
      parent_id: 'doc_fs_1',
      block_type: 14,
      code: { style: { language: 60 }, elements: [{ text_run: { content: 'const ready = true;' } }] },
    },
  ];
  let uploadedChildren = [];

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = req.url || '/';
      const respond = (obj) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(obj));
      };

      if (url === '/open-apis/auth/v3/tenant_access_token/internal') {
        authHits += 1;
        return respond({ code: 0, msg: 'ok', tenant_access_token: 't-feishu-mock', expire: 7200 });
      }
      if (url.startsWith('/open-apis/wiki/v2/spaces?')) {
        return respond({
          code: 0,
          data: { items: [{ space_id: 'sp_1', name: 'Engineering Wiki' }], has_more: false },
        });
      }
      if (url.startsWith('/open-apis/wiki/v2/spaces/sp_1/nodes')) {
        return respond({
          code: 0,
          data: {
            items: [
              {
                node_token: 'wk_1',
                obj_token: 'doc_fs_1',
                obj_type: 'docx',
                title: 'Feishu Sync Spec',
                has_child: false,
              },
            ],
            has_more: false,
          },
        });
      }
      if (url === '/open-apis/docx/v1/documents/doc_fs_1') {
        return respond({
          code: 0,
          data: { document: { document_id: 'doc_fs_1', revision_id: docRevision, title: 'Feishu Sync Spec' } },
        });
      }
      if (url.startsWith('/open-apis/docx/v1/documents/doc_fs_1/blocks?')) {
        return respond({ code: 0, data: { items: remoteBlocks, has_more: false } });
      }
      if (url.endsWith('/children/batch_delete')) {
        remoteBlocks = [remoteBlocks[0]];
        remoteBlocks[0].children = [];
        return respond({ code: 0, data: { document_revision_id: docRevision } });
      }
      if (url.endsWith('/children')) {
        const body = JSON.parse(raw || '{}');
        uploadedChildren.push(...(body.children || []));
        docRevision += 1;
        return respond({ code: 0, data: { document_revision_id: docRevision } });
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    await withTempVault(
      {
        onboardingCompleted: true,
        feishuAppId: 'cli_mock',
        feishuAppSecret: 'sec_mock',
        // Also verifies trailing /open-apis is normalized safely without double-prefixing
        feishuApiBaseUrl: `http://127.0.0.1:${port}/open-apis`,
        proTrialStartedAt: new Date().toISOString(),
      },
      async ({ dir, app, plugin }) => {
        const client = plugin.createFeishuClient();
        const spaces = await client.listWikiSpaces();
        assert.equal(spaces.length, 1);
        const nodes = await client.listWikiNodes(spaces[0].spaceId);
        assert.equal(nodes.length, 1);

        // First pull creates note in Synapse/Feishu/
        const pull1 = await plugin.pullFeishuTargets(nodes);
        assert.equal(pull1.pulled, 1);
        const pulledRel = pull1.updatedPaths[0];
        const pulledMd = fs.readFileSync(path.join(dir, pulledRel), 'utf-8');
        assert.match(pulledMd, /feishu_doc_id:\s*doc_fs_1/);
        assert.match(pulledMd, /## Architecture Notes/);
        assert.match(pulledMd, /\[x\] Review contract/);
        assert.match(pulledMd, /```typescript/);

        // Second pull at same revision skips cleanly
        const pull2 = await plugin.pullFeishuTargets(nodes);
        assert.equal(pull2.pulled, 0);
        assert.equal(pull2.skippedUnchanged, 1);
        // Tenant access token cached across all calls
        assert.equal(authHits, 1);

        // Edit locally and publish back via Visual Diff confirmation
        const fileObj = app.vault.getAbstractFileByPath(pulledRel);
        app._setActive(fileObj);
        fs.writeFileSync(
          path.join(dir, pulledRel),
          `---\ntitle: "Feishu Sync Spec"\nfeishu_doc_id: doc_fs_1\nfeishu_revision: 3\n---\n\n# Feishu Sync Spec\n\nUpdated paragraph synced from Obsidian.\n`,
          'utf-8'
        );

        openedModals.length = 0;
        await plugin.publishActiveNoteToFeishuWithDiff();
        const modal = openedModals[openedModals.length - 1];
        assert.ok(modal, 'Expected DiffReviewModal to open');
        const applyBtn = modal.contentEl.querySelector('button.mod-cta');
        assert.ok(applyBtn && !applyBtn.disabled);
        await applyBtn.click();

        assert.ok(uploadedChildren.length >= 2);
        const updatedRaw = fs.readFileSync(path.join(dir, pulledRel), 'utf-8');
        assert.match(updatedRaw, /feishu_revision:\s*4/);
        assert.ok(plugin.timeMachine.listSnapshots().length >= 1);
      }
    );
  } finally {
    server.close();
  }
});

test('P3-3 & P3-4: WeRead (MD + JSON) & Flomo (HTML + JSON) Importers with Dedup & LocalSearchIndex', async () => {
  await withTempVault(
    {
      onboardingCompleted: true,
      proTrialStartedAt: new Date().toISOString(),
    },
    async ({ dir, plugin }) => {
      // WeRead Markdown export
      const wereadMd = [
        '# The Pragmatic Programmer',
        '> 作者：Andy Hunt',
        '## Chapter 1: Philosophy',
        '> Care about your craft and think about your work.',
        '- 【想法】Apply deliberate craftsmanship in PKM tools.',
        '- Tracer bullets help iterate fast across layers.',
      ].join('\n');

      const wr1 = await plugin.importReadingContent('weread', wereadMd);
      assert.equal(wr1.notesUpdated, 1);
      assert.equal(wr1.itemsAdded, 2);
      const bookPath = path.join(dir, 'Synapse/Reading/WeRead/The Pragmatic Programmer.md');
      assert.ok(fs.existsSync(bookPath));
      assert.match(fs.readFileSync(bookPath, 'utf-8'), /Tracer bullets help iterate fast/);

      // Re-importing identical WeRead export must skip duplicates
      const wr2 = await plugin.importReadingContent('weread', wereadMd);
      assert.equal(wr2.itemsAdded, 0);
      assert.equal(wr2.itemsSkipped, 2);

      // Incremental WeRead JSON highlight adds 1 new entry without wiping old ones
      const wereadJson = JSON.stringify({
        book: { title: 'The Pragmatic Programmer', author: 'Andy Hunt' },
        highlights: [
          { chapterName: 'Chapter 1: Philosophy', markText: 'Care about your craft and think about your work.' },
          { chapterName: 'Chapter 2: Duplication', markText: 'DRY: Every piece of knowledge has one single representation.', note: 'Core modularity rule' },
        ],
      });
      const wr3 = await plugin.importReadingContent('weread', wereadJson);
      assert.equal(wr3.itemsAdded, 1);
      assert.equal(wr3.itemsSkipped, 1);
      assert.match(fs.readFileSync(bookPath, 'utf-8'), /DRY: Every piece of knowledge/);

      // Flomo HTML export preserving nested #tag/subtag & monthly grouping
      const flomoHtml = `
        <div class="memo">
          <div class="time">2026-11-18 09:15:00</div>
          <div class="content"><p>#reading/pkm #arch/local Always run Time Machine snapshots before automated mutations.</p></div>
        </div>
        <div class="memo">
          <div class="time">2026-11-29 21:40:00</div>
          <div class="content"><p>#thinking/workflow Weekly synthesis prevents orphan notes.</p></div>
        </div>
      `;
      const fl1 = await plugin.importReadingContent('flomo', flomoHtml);
      assert.equal(fl1.notesUpdated, 1);
      assert.equal(fl1.itemsAdded, 2);
      const flomoPath = path.join(dir, 'Synapse/Reading/Flomo/2026-11.md');
      assert.ok(fs.existsSync(flomoPath));
      const flomoRaw = fs.readFileSync(flomoPath, 'utf-8');
      assert.match(flomoRaw, /#reading\/pkm/);
      assert.match(flomoRaw, /#thinking\/workflow/);

      // Re-importing Flomo JSON overlap adds only net new memo
      const flomoJson = JSON.stringify({
        memos: [
          { created_at: '2026-11-18 09:15:00', content: '#reading/pkm #arch/local Always run Time Machine snapshots before automated mutations.' },
          { created_at: '2026-12-01 10:00:00', content: '#inbox December reflection seed' },
        ],
      });
      const fl2 = await plugin.importReadingContent('flomo', flomoJson);
      assert.equal(fl2.itemsAdded, 1);
      assert.equal(fl2.itemsSkipped, 1);
      assert.ok(fs.existsSync(path.join(dir, 'Synapse/Reading/Flomo/2026-12.md')));

      // Immediately searchable via LocalSearchIndex
      const searchHits = await plugin.searchIndex.search('Tracer bullets craftsmanship', 5);
      assert.ok(searchHits.some((h) => h.path.includes('The Pragmatic Programmer')));
    }
  );
});

test('P3-5: Workflows & Scheduler enforce Pro Gate, Privacy Firewall, TimeMachine Rollback & Custom Templates', async () => {
  await withTempVault({ onboardingCompleted: true }, async ({ dir, plugin }) => {
    // Prepare recent public note, orphan note, custom template & secret blocked note
    fs.writeFileSync(path.join(dir, 'SprintPlan.md'), '# Sprint Plan\n- [ ] Ship v5.0 workflows\nRelated to [[ArchitectureSpec]].\n', 'utf-8');
    fs.writeFileSync(path.join(dir, 'ArchitectureSpec.md'), '# Architecture Spec\nModular TypeScript pipeline.\n', 'utf-8');
    fs.writeFileSync(path.join(dir, 'LonelyIdea.md'), '# Lonely Idea\nMentions ArchitectureSpec modularity.\n', 'utf-8');
    fs.mkdirSync(path.join(dir, 'Private'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Private/VaultSecrets.md'), 'ULTRA_SECRET_DO_NOT_LEAK_XYZ', 'utf-8');
    fs.mkdirSync(path.join(dir, 'Synapse/Workflows/_templates'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'Synapse/Workflows/_templates/research.md'),
      '---\nid: custom-research\nname: Custom Research\ninterval_minutes: 60\n---\nResearch topic {{topic}} on {{date}}',
      'utf-8'
    );

    // Pro gate rejects free runs cleanly
    await assert.rejects(() => plugin.workflowScheduler.runWorkflowNow('daily-review'), /Pro/i);

    // Enable 14-day Pro trial
    plugin.settings.proTrialStartedAt = new Date().toISOString();
    await plugin.searchIndex.rebuildOrSync(true);

    // Run Daily Review, Orphan Linker, Weekly Digest & Custom Template
    const dailyRec = await plugin.workflowScheduler.runWorkflowNow('daily-review', { useAi: false });
    assert.equal(dailyRec.status, 'ok');
    const dailyContent = fs.readFileSync(path.join(dir, dailyRec.outputPath), 'utf-8');
    assert.match(dailyContent, /Ship v5\.0 workflows/);
    assert.ok(!dailyContent.includes('ULTRA_SECRET_DO_NOT_LEAK_XYZ'), 'Private folder leaked into workflow!');

    const orphanRec = await plugin.workflowScheduler.runWorkflowNow('orphan-linker', { useAi: false });
    assert.equal(orphanRec.status, 'ok');
    const orphanContent = fs.readFileSync(path.join(dir, orphanRec.outputPath), 'utf-8');
    assert.match(orphanContent, /LonelyIdea/);

    const customRec = await plugin.workflowScheduler.runWorkflowNow('custom-research', {
      topic: 'Edge RAG',
      useAi: false,
    });
    assert.equal(customRec.status, 'ok');
    assert.match(fs.readFileSync(path.join(dir, customRec.outputPath), 'utf-8'), /Edge RAG/);

    // Verify Time Machine captured snapshots and can undo created workflow artifact
    const snaps = plugin.timeMachine.listSnapshots();
    const customSnap = snaps.find((s) => s.label.includes('custom-research'));
    assert.ok(customSnap);
    plugin.timeMachine.restoreSnapshot(customSnap.id);
    assert.equal(fs.existsSync(path.join(dir, customRec.outputPath)), false);

    // Test scheduled tick execution when due
    plugin.settings.workflowSchedules['weekly-digest'] = {
      enabled: true,
      intervalMinutes: 60,
      lastRunAt: new Date(Date.now() - 120 * 60_000).toISOString(),
    };
    const ticked = await plugin.workflowScheduler.tickDueWorkflows(Date.now(), { useAi: false });
    assert.equal(ticked.length, 1);
    assert.equal(ticked[0].workflowId, 'weekly-digest');
    assert.equal(ticked[0].status, 'ok');
  });
});

test('P3-6: Product Website (site/) Integrity, Offline Assets & Bilingual/Interactive Hooks', () => {
  const siteDir = path.resolve('site');
  const html = fs.readFileSync(path.join(siteDir, 'index.html'), 'utf-8');
  const css = fs.readFileSync(path.join(siteDir, 'styles.css'), 'utf-8');
  const js = fs.readFileSync(path.join(siteDir, 'app.js'), 'utf-8');

  assert.ok(html.length > 3000 && css.length > 2000 && js.length > 1500);
  // Zero external CDN script/style dependencies (ignore inline SVG xmlns in data URIs)
  assert.equal(/<(?:script|link)[^>]+(?:src|href)=["']https?:\/\//i.test(html), false, 'Unexpected remote script/stylesheet CDN');

  // Every relative src="..." and href="./..." asset must exist on disk
  for (const m of html.matchAll(/(?:src|href)=["'](\.[^"']+)["']/g)) {
    const assetRel = m[1].split('#')[0].split('?')[0];
    const targetAbs = path.resolve(siteDir, assetRel);
    assert.ok(fs.existsSync(targetAbs), `Broken site asset reference: ${m[1]}`);
  }

  // Bilingual & interactive DOM hooks present
  assert.ok(html.includes('id="langToggle"') && html.includes('id="themeToggle"'));
  assert.ok(html.includes('data-pillar="0"') && html.includes('data-pillar="3"'));
  const unsafeProp = ['inner', 'HTML'].join('');
  assert.ok(js.includes('PILLARS') && !js.includes(unsafeProp));
});

test('P3-7: agy ACP streams agent_thought_chunk & tool_call live and auto-expands ChatView thinking panel; OpenAI <think> SSE extracts thinking', async () => {
  const sseServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    res.write('data: {"choices":[{"delta":{"content":"<think>Step 1: check context."}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":"</think>FINAL_THINK_SPLIT_OK"}}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((r) => sseServer.listen(0, '127.0.0.1', r));
  const ssePort = sseServer.address().port;

  try {
    await withTempVault({ onboardingCompleted: true, writebackMode: 'off' }, async ({ dir, plugin }) => {
      const mockAcpAgy = path.join(dir, 'mock_acp_agy.mjs');
      fs.writeFileSync(
        mockAcpAgy,
        `#!/usr/bin/env node
import readline from 'node:readline';
if (!process.argv.includes('acp')) process.exit(2);
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: 'oauth-personal' }] } }) + '\\n');
  } else if (msg.method === 'authenticate') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-sess-1' } }) + '\\n');
  } else if (msg.method === 'session/load') {
    // Spec behavior: session/load replays prior turns via session/update before returning result
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sess-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'OLD_THOUGHT_LEAK\\n' } } } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD_ANSWER_1_PLUS_1_DO_NOT_LEAK' } } } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-sess-1' } }) + '\\n');
  } else if (msg.method === 'session/set_config_option') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    const promptText = JSON.stringify(msg.params?.prompt || []);
    if (promptText.includes('TURN_TWO_CHECK')) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sess-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Fresh turn 2 reasoning...\\n' } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sess-1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc2', name: 'mcp_agy-fast_fast_batch_search', args: { cwd: '/Volumes/fake/repo', queries: [{ path: '小红书文章待发送', pattern: '*' }] } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sess-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc2', name: 'mcp_agy-fast_fast_batch_search', status: 'completed' } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TURN_2_CLEAN_REPLY' } } } }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sess-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Analyzing user identity query...\\n' } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sess-1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', name: 'read_file', args: { Path: 'README.md' } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sess-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', name: 'read_file', status: 'completed' } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP_LIVE_THINKING_OK' } } } }) + '\\n');
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
  }
});
`,
        { mode: 0o755 }
      );

      plugin.settings.agyBinaryPath = mockAcpAgy;
      plugin.settings.engineMode = 'agy';
      plugin.settings.language = 'en';
      const view = await plugin.activateChatView();
      await view.sendMessage('Who are you?');

      const lastAgy = view.messages[view.messages.length - 1];
      assert.equal(lastAgy.text, 'ACP_LIVE_THINKING_OK');
      assert.match(lastAgy.thinking, /Analyzing user identity query/);
      assert.match(lastAgy.thinking, /\[tool\] read_file/);
      assert.match(lastAgy.thinking, /\[done\] read_file/);

      // Second turn triggers session/load: replayed history chunks must NOT bleed into turn 2
      plugin.settings.language = 'zh';
      await view.sendMessage('TURN_TWO_CHECK');
      const turn2 = view.messages[view.messages.length - 1];
      assert.equal(turn2.text, 'TURN_2_CLEAN_REPLY');
      assert.ok(!turn2.text.includes('OLD_ANSWER_1_PLUS_1_DO_NOT_LEAK'));
      assert.ok(!turn2.thinking.includes('OLD_THOUGHT_LEAK'));
      assert.ok(turn2.thinking.includes('小红书文章待发送'));
      assert.ok(!turn2.thinking.includes('"cwd"'));

      // Ensure <details class="ag-thinking-details"> stays collapsed by default (click to expand)
      const thinkingDetails = view.messagesEl.querySelectorAll('details.ag-thinking-details');
      assert.ok(thinkingDetails.length >= 2);
      for (const det of thinkingDetails) {
        assert.equal(det.open, false);
        assert.equal(det.getAttribute('open'), null);
      }

      // Re-rendering active slot preserves collapsed state by default
      await view.renderActiveSlotView();
      const rerenderedDetails = view.messagesEl.querySelectorAll('details.ag-thinking-details');
      assert.ok(rerenderedDetails.length >= 2);
      assert.equal(rerenderedDetails[rerenderedDetails.length - 1].open, false);
      assert.equal(rerenderedDetails[rerenderedDetails.length - 1].getAttribute('open'), null);

      // Opt-in showThinkingByDefault + autoCollapseThinking opens during stream & auto-collapses after reply
      plugin.settings.showThinkingByDefault = true;
      plugin.settings.autoCollapseThinking = true;
      await view.sendMessage('Reason step by step');
      const autoCollapsedDetail = view.messagesEl.querySelectorAll('details.ag-thinking-details').at(-1);
      assert.equal(autoCollapsedDetail.open, false);
      assert.equal(autoCollapsedDetail.getAttribute('open'), null);

      // Test OpenAI <think>...</think> tag extraction via SSE + opt-in persistent expansion when autoCollapseThinking = false
      plugin.settings.showThinkingByDefault = true;
      plugin.settings.autoCollapseThinking = false;
      plugin.settings.engineMode = 'api';
      plugin.settings.apiBaseUrl = `http://127.0.0.1:${ssePort}/v1`;
      plugin.settings.apiModel = 'deepseek-r1';
      await view.sendMessage('Reason step by step');

      const lastApi = view.messages[view.messages.length - 1];
      assert.equal(lastApi.text, 'FINAL_THINK_SPLIT_OK');
      assert.equal(lastApi.thinking, 'Step 1: check context.');
      const optInOpenDetail = view.messagesEl.querySelectorAll('details.ag-thinking-details').at(-1);
      assert.equal(optInOpenDetail.open, true);
      assert.equal(optInOpenDetail.getAttribute('open'), '');
      // Verify mountLiveSlotCard streaming state respects showThinkingByDefault
      plugin.settings.showThinkingByDefault = false;
      const liveSlot = view.getActiveSlot();
      liveSlot.isBusy = true;
      liveSlot.liveThinking = 'Streaming live thought step...';
      liveSlot.liveReply = '';
      const streamCollapsedUi = await view.mountLiveSlotCard(liveSlot);
      assert.equal(streamCollapsedUi.thinkingUI?.details.open, false);
      assert.equal(streamCollapsedUi.thinkingUI?.details.getAttribute('open'), null);
      assert.ok(streamCollapsedUi.thinkingUI?.details.hasClass('is-streaming'));

      plugin.settings.showThinkingByDefault = true;
      const streamExpandedUi = await view.mountLiveSlotCard(liveSlot);
      assert.equal(streamExpandedUi.thinkingUI?.details.open, true);
      assert.equal(streamExpandedUi.thinkingUI?.details.getAttribute('open'), '');
      liveSlot.isBusy = false;
      liveSlot.liveThinking = '';
    });
  } finally {
    sseServer.close();
  }
});

test('P3-8: Voice Input WAV encoder, Whisper API multipart, Local whisper-cli & Composer mic UI', async () => {
  const sttServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('latin1');
      assert.match(req.url, /\/audio\/transcriptions$/);
      assert.ok(bodyStr.includes('filename="voice.wav"'));
      assert.ok(bodyStr.includes('RIFF'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: 'MOCK_WHISPER_API_TRANSCRIPT' }));
    });
  });
  await new Promise((r) => sttServer.listen(0, '127.0.0.1', r));
  const sttPort = sttServer.address().port;

  try {
    await withTempVault({ onboardingCompleted: true, writebackMode: 'off' }, async ({ dir, plugin }) => {
      const tmpCjs = path.join(dir, 'voice-stt.cjs');
      esbuild.buildSync({
        entryPoints: [path.resolve('packages/agent-core/src/core/voice-stt.ts')],
        outfile: tmpCjs,
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['obsidian'],
      });
      const voiceStt = cjsRequire(tmpCjs);

      // 1. Validate 16kHz PCM16 WAV header & payload size
      const wav = voiceStt.encodePcm16Wav(new Float32Array([0, 0.5, -0.5, 1]), 16000);
      assert.equal(wav.byteLength, 52);
      assert.equal(Buffer.from(wav.slice(0, 4)).toString('ascii'), 'RIFF');
      assert.equal(Buffer.from(wav.slice(8, 12)).toString('ascii'), 'WAVE');

      // 2. Whisper HTTP API transcription
      const apiRes = await voiceStt.transcribeAudioBuffer(wav, {
        sttMode: 'api',
        sttBaseUrl: `http://127.0.0.1:${sttPort}/v1`,
        sttApiKey: 'sk-voice-test',
        sttModel: 'whisper-1',
        sttLanguage: 'zh',
      });
      assert.equal(apiRes.text, 'MOCK_WHISPER_API_TRANSCRIPT');
      assert.equal(apiRes.provider, 'Whisper API');

      // 3. Local whisper-cli execution
      const mockModel = path.join(dir, 'ggml-mock.bin');
      fs.writeFileSync(mockModel, 'mock');
      const mockWhisper = path.join(dir, 'whisper-cli');
      fs.writeFileSync(
        mockWhisper,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
const idx = args.indexOf('-f');
const mIdx = args.indexOf('-m');
if (idx === -1 || !require('fs').existsSync(args[idx + 1])) process.exit(2);
if (mIdx === -1 || !require('fs').existsSync(args[mIdx + 1])) process.exit(3);
console.log('[00:00:00.000 --> 00:00:01.500] LOCAL_WHISPER_CLI_OK');
`,
        { mode: 0o755 }
      );
      const cliRes = await voiceStt.transcribeAudioBuffer(wav, {
        sttMode: 'local',
        sttCommandPath: mockWhisper,
        sttModelPath: mockModel,
        sttLanguage: 'zh',
      });
      assert.equal(cliRes.text, 'LOCAL_WHISPER_CLI_OK');
      assert.equal(cliRes.provider, 'whisper-cli');

      // 3b. Silence gate skips Whisper & prevents hallucinations on dead air
      const silenceWav = voiceStt.encodePcm16Wav(new Float32Array(320), 16000);
      const silenceRes = await voiceStt.transcribeAudioBuffer(silenceWav, {
        sttMode: 'local',
        sttCommandPath: mockWhisper,
        sttModelPath: mockModel,
      });
      assert.equal(silenceRes.text, '');
      assert.equal(silenceRes.provider, 'silence-gate');
      assert.equal(voiceStt.filterSttHallucinations('你不想要我吗?'), '');
      assert.equal(voiceStt.filterSttHallucinations('以下是简体中文普通话。查看笔记'), '查看笔记');

      // 4. Composer UI includes Microphone button, Voice Bar, Scroll-to-Bottom Pill & Consolidated Tool Steps
      const view = await plugin.activateChatView();
      const micBtns = view.chatPaneEl.querySelectorAll('.ag-mic-btn');
      const voiceBars = view.chatPaneEl.querySelectorAll('.ag-voice-bar');
      const scrollBtns = view.chatPaneEl.querySelectorAll('.ag-scroll-bottom-btn');
      assert.equal(micBtns.length, 1);
      assert.equal(voiceBars.length, 1);
      assert.equal(scrollBtns.length, 1);

      await view.renderMessageCard({
        role: 'assistant',
        text: 'Done reading.',
        thinking: 'Checking workspace...\n[工具] 读取文件（read_file） · README.md\n[完成] 读取文件（read_file）\nAll checked.',
        author: 'Synapse',
      });
      const stepPills = view.messagesEl.querySelectorAll('.ag-think-step');
      assert.equal(stepPills.length, 1);
      assert.ok(stepPills[0].className.includes('is-done'));

      // 5. Drag-drop supports non-MD plain-text workspace files (e.g. .json / .canvas)
      const jsonNotePath = path.join(dir, 'sample-data.json');
      fs.writeFileSync(jsonNotePath, '{"status":"ready"}', 'utf-8');
      const composerBox = view.chatPaneEl.querySelector('.ag-composer');
      await composerBox.dispatchEvent('drop', {
        dataTransfer: { getData: (t) => (t === 'text/plain' ? 'sample-data.json' : ''), files: [] },
      });
      assert.equal(view.extraContextFiles.some((f) => f.path === 'sample-data.json'), true);
    });
  } finally {
    sttServer.close();
  }
});

test('P3-9: Multi-Vault Sync discovers vaults, enables community-plugins safely & preserves existing config', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-multivault-'));
  try {
    const tmpCjs = path.join(tmpRoot, 'vault-sync.cjs');
    esbuild.buildSync({
      entryPoints: [path.resolve('packages/agent-core/src/core/vault-sync.ts')],
      outfile: tmpCjs,
      bundle: true,
      platform: 'node',
      format: 'cjs',
    });
    const vaultSync = cjsRequire(tmpCjs);

    const srcVault = path.join(tmpRoot, 'vault-src');
    const dstVaultA = path.join(tmpRoot, 'vault-a');
    const dstVaultB = path.join(tmpRoot, 'vault-b');
    const pid = 'agent-task-bridge';
    const srcPluginDir = path.join(srcVault, '.obsidian', 'plugins', pid);
    fs.mkdirSync(srcPluginDir, { recursive: true });
    fs.writeFileSync(path.join(srcPluginDir, 'manifest.json'), JSON.stringify({ id: pid, name: 'Synapse Bridge', version: '5.0.0' }));
    fs.writeFileSync(path.join(srcPluginDir, 'main.js'), '/* src main */');
    fs.writeFileSync(path.join(srcPluginDir, 'styles.css'), '/* src css */');
    fs.writeFileSync(
      path.join(srcPluginDir, 'data.json'),
      JSON.stringify({
        sttAutoStopOnSilence: true,
        sttCommandPath: '/opt/homebrew/bin/whisper-cli',
        proLicenseKey: 'SYNAPSE-PRO-SECRET-SHOULD-NOT-LEAK',
        apiKey: 'sk-secret-do-not-sync',
        sttApiKey: 'sk-stt-secret-do-not-sync',
      })
    );

    // Existing vault-a already has other community plugins enabled & no synapse yet
    fs.mkdirSync(path.join(dstVaultA, '.obsidian'), { recursive: true });
    fs.writeFileSync(path.join(dstVaultA, '.obsidian', 'community-plugins.json'), JSON.stringify(['dataview', 'templater-obsidian']));

    // Existing vault-b already has a custom data.json that must NOT be overwritten
    const dstBPluginDir = path.join(dstVaultB, '.obsidian', 'plugins', pid);
    fs.mkdirSync(dstBPluginDir, { recursive: true });
    fs.writeFileSync(path.join(dstBPluginDir, 'data.json'), JSON.stringify({ customMarker: 'KEEP_ME', sttCommandPath: '' }));

    const cfgPath = path.join(tmpRoot, 'obsidian.json');
    fs.writeFileSync(cfgPath, JSON.stringify({
      vaults: {
        v1: { path: srcVault, open: true, ts: 300 },
        v2: { path: dstVaultA, open: false, ts: 200 },
        v3: { path: dstVaultB, open: false, ts: 100 },
        missing: { path: path.join(tmpRoot, 'non-existent'), ts: 50 },
      },
    }));

    const discovered = vaultSync.discoverObsidianVaults(cfgPath);
    assert.equal(discovered.length, 4);
    assert.equal(discovered[0].path, path.resolve(srcVault));

    const results = vaultSync.syncPluginToRegisteredVaults({
      sourcePluginDir: srcPluginDir,
      pluginId: pid,
      copySettingsIfMissing: true,
      mergeMissingFields: true,
      skipVaultPath: srcVault,
      customConfigPath: cfgPath,
    });
    assert.equal(results.length, 2);
    assert.ok(results.every((r) => r.installed));

    const pluginsA = JSON.parse(fs.readFileSync(path.join(dstVaultA, '.obsidian', 'community-plugins.json'), 'utf-8'));
    assert.deepEqual(pluginsA, ['dataview', 'templater-obsidian', pid]);
    const vaultACfg = JSON.parse(fs.readFileSync(path.join(dstVaultA, '.obsidian', 'plugins', pid, 'data.json'), 'utf-8'));
    assert.equal(vaultACfg.sttAutoStopOnSilence, true);
    assert.equal(vaultACfg.proLicenseKey, '');
    assert.equal(vaultACfg.apiKey, '');
    assert.equal(vaultACfg.sttApiKey, '');

    // vault-b kept its existing custom fields while backfilling empty global STT path — and NEVER received secrets!
    const vaultBCfg = JSON.parse(fs.readFileSync(path.join(dstBPluginDir, 'data.json'), 'utf-8'));
    assert.equal(vaultBCfg.customMarker, 'KEEP_ME');
    assert.equal(vaultBCfg.sttCommandPath, '/opt/homebrew/bin/whisper-cli');
    assert.equal(vaultBCfg.proLicenseKey, undefined);
    assert.equal(vaultBCfg.apiKey, undefined);
    assert.equal(vaultBCfg.sttApiKey, undefined);
    const stA = vaultSync.inspectVaultPluginState(dstVaultA, pid);
    assert.equal(stA.installed, true);
    assert.equal(stA.enabled, true);
    assert.equal(stA.version, '5.0.0');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('P3-10: Composer Follow-Up Queue enqueues while busy, drains FIFO on finish & pauses on manual Stop', async () => {
  const receivedPrompts = [];
  let releaseTurn1 = null;
  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      const lastUser = (body.messages || []).filter((m) => m.role === 'user').pop()?.content || '';
      receivedPrompts.push(lastUser);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (lastUser.includes('FIRST_TURN_HOLD')) {
        releaseTurn1 = () => {
          res.end(JSON.stringify({ choices: [{ message: { content: 'REPLY_FIRST_TURN' } }] }));
        };
      } else if (lastUser.includes('SECOND_QUEUED')) {
        res.end(JSON.stringify({ choices: [{ message: { content: 'REPLY_SECOND_QUEUED' } }] }));
      } else {
        res.end(JSON.stringify({ choices: [{ message: { content: 'REPLY_THIRD_QUEUED' } }] }));
      }
    });
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const port = mockServer.address().port;

  try {
    await withTempVault({ onboardingCompleted: true, writebackMode: 'off', language: 'zh' }, async ({ plugin }) => {
      plugin.settings.engineMode = 'api';
      plugin.settings.apiBaseUrl = `http://127.0.0.1:${port}/v1`;
      const view = await plugin.activateChatView();

      // Queue button must stay visible even while idle so users can pre-stage tasks
      const idleQueueBtn = view.chatPaneEl.querySelector('.ag-queue-btn');
      assert.ok(idleQueueBtn);
      assert.equal(idleQueueBtn.hasClass('is-hidden'), false);
      view.inputEl.value = 'IDLE_STAGED_TASK';
      await idleQueueBtn.click();
      assert.equal(view.inputEl.value, '');
      assert.equal(view.getQueuedPrompts().length, 1);
      assert.ok(idleQueueBtn.textContent.includes('(1)'));
      assert.ok(view.chatPaneEl.querySelector('.ag-queue-tray.is-visible'));
      // Clear staged idle task before testing live busy auto-drain
      const headBtns = view.chatPaneEl.querySelector('.ag-queue-head-actions')?.querySelectorAll('button') || [];
      await headBtns[headBtns.length - 1]?.click();
      assert.equal(view.getQueuedPrompts().length, 0);

      const firstPromise = view.sendMessage('FIRST_TURN_HOLD');
      for (let i = 0; i < 40 && !releaseTurn1; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(view.isBusy, true);
      assert.ok(view.chatPaneEl.querySelector('.ag-queue-btn'));

      // Enqueue via composer Enter while turn 1 is still active
      view.inputEl.value = 'SECOND_QUEUED follow up';
      await view.inputEl.dispatchEvent('keydown', { key: 'Enter', shiftKey: false, isComposing: false });
      view.enqueuePrompt('THIRD_QUEUED follow up');

      assert.equal(view.inputEl.value, '');
      assert.equal(view.getQueuedPrompts().length, 2);
      assert.equal(view.chatPaneEl.querySelectorAll('.ag-queue-item').length, 2);

      // Finish turn 1 -> queue drains automatically FIFO
      releaseTurn1();
      await firstPromise;
      for (let i = 0; i < 60 && (view.isBusy || view.getQueuedPrompts().length > 0); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }

      assert.equal(view.isBusy, false);
      assert.equal(view.getQueuedPrompts().length, 0);
      assert.ok(view.messages.some((m) => m.text === 'REPLY_FIRST_TURN'));
      assert.ok(view.messages.some((m) => m.text === 'REPLY_SECOND_QUEUED'));
      assert.ok(view.messages.some((m) => m.text === 'REPLY_THIRD_QUEUED'));
      assert.equal(receivedPrompts.length, 3);
    });
  } finally {
    mockServer.close();
  }
});

test('P3-11: New Chat preserves running background conversation & surfaces switcher in Banner and History', async () => {
  let releaseBgTurn = null;
  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      const lastUser = (body.messages || []).filter((m) => m.role === 'user').pop()?.content || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (lastUser.includes('BG_SLOW_TASK')) {
        releaseBgTurn = () => {
          res.end(JSON.stringify({ choices: [{ message: { content: 'BG_TASK_DONE_OK' } }] }));
        };
      } else {
        res.end(JSON.stringify({ choices: [{ message: { content: 'FG_FAST_REPLY_OK' } }] }));
      }
    });
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const port = mockServer.address().port;

  try {
    await withTempVault({ onboardingCompleted: true, writebackMode: 'off', language: 'zh' }, async ({ plugin }) => {
      plugin.settings.engineMode = 'api';
      plugin.settings.apiBaseUrl = `http://127.0.0.1:${port}/v1`;
      const view = await plugin.activateChatView();

      // Start slow task in Conv 1
      const bgPromise = view.sendMessage('BG_SLOW_TASK inspect repo');
      for (let i = 0; i < 40 && !releaseBgTurn; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(view.isBusy, true);
      const conv1Id = view.getConversationSummaries()[0].localId;

      // Open a New Chat while Conv 1 is still executing
      view.resetConversation();
      assert.equal(view.messages.length, 0);
      assert.equal(view.isBusy, false);

      // Conv 1 must STILL be busy & visible in background strip + conversation summaries + History runtime list
      const summariesMid = view.getConversationSummaries();
      assert.equal(summariesMid.length, 2);
      const conv1Summary = summariesMid.find((s) => s.localId === conv1Id);
      assert.ok(conv1Summary && conv1Summary.isBusy === true);
      assert.equal(view.chatPaneEl.querySelectorAll('.ag-bg-card.is-running').length, 1);

      view.renderHistoryList();
      assert.equal(view.historyListEl.querySelectorAll('.ag-runtime-item.is-running').length, 1);

      // Run a second conversation in parallel on Conv 2
      await view.sendMessage('FG_FAST_QUESTION');
      assert.equal(view.messages[view.messages.length - 1].text, 'FG_FAST_REPLY_OK');

      // Conv 1 finishes while user is still on Conv 2 -> marks unread done
      releaseBgTurn();
      await bgPromise;
      const doneSummaries = view.getConversationSummaries();
      const conv1Done = doneSummaries.find((s) => s.localId === conv1Id);
      assert.equal(conv1Done.isBusy, false);
      assert.equal(conv1Done.hasUnreadDone, true);
      assert.equal(view.chatPaneEl.querySelectorAll('.ag-bg-card.is-done').length, 1);

      // Switch back to Conv 1 -> restores full reply & clears unread badge
      await view.switchToConversation(conv1Id);
      assert.equal(view.messages[view.messages.length - 1].text, 'BG_TASK_DONE_OK');
      assert.equal(view.getConversationSummaries().find((s) => s.localId === conv1Id).hasUnreadDone, false);
    });
  } finally {
    mockServer.close();
  }
});

test('P3-12: Domestic LLM presets, URL normalization, alternating-role merge, reasoning tags & /models discovery', async () => {
  const bundled = await esbuild.build({
    entryPoints: ['packages/agent-core/src/engines/api-providers.ts', 'packages/agent-core/src/engines/openai-api.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['obsidian'],
    write: false,
    outdir: 'out',
  });
  const loadOut = (suffix) => {
    const out = bundled.outputFiles.find((f) => f.path.endsWith(suffix));
    const mod = { exports: {} };
    new Function('exports', 'require', 'module', out.text)(mod.exports, cjsRequire, mod);
    return mod.exports;
  };
  const providersMod = loadOut('api-providers.js');
  const openaiMod = loadOut('openai-api.js');

  // 1. Verify domestic provider coverage & URL normalization
  const ids = providersMod.API_PROVIDER_PRESETS.map((p) => p.id);
  for (const expected of [
    'deepseek',
    'dashscope',
    'zhipu',
    'moonshot',
    'volcengine',
    'siliconflow',
    'minimax',
    'hunyuan',
    'qianfan',
    'stepfun',
    'ollama',
  ]) {
    assert.ok(ids.includes(expected), `missing provider ${expected}`);
  }

  assert.equal(
    providersMod.resolveChatCompletionsUrl('https://api.deepseek.com'),
    'https://api.deepseek.com/v1/chat/completions'
  );
  assert.equal(
    providersMod.resolveChatCompletionsUrl('https://open.bigmodel.cn/api/paas/v4'),
    'https://open.bigmodel.cn/api/paas/v4/chat/completions'
  );
  assert.equal(
    providersMod.resolveChatCompletionsUrl('https://ark.cn-beijing.volces.com/api/v3/chat/completions'),
    'https://ark.cn-beijing.volces.com/api/v3/chat/completions'
  );
  assert.equal(
    providersMod.resolveChatCompletionsUrl('https://dashscope.aliyuncs.com/compatible-mode/v1'),
    'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
  );
  assert.equal(
    providersMod.resolveModelsUrl('https://qianfan.baidubce.com/v2/chat/completions'),
    'https://qianfan.baidubce.com/v2/models'
  );
  assert.equal(
    providersMod.resolveEmbeddingsUrl('https://open.bigmodel.cn/api/paas/v4'),
    'https://open.bigmodel.cn/api/paas/v4/embeddings'
  );

  // 2. Per-provider config memory when switching between domestic presets
  const cfg = {
    apiProvider: 'ollama',
    apiBaseUrl: 'http://localhost:11434/v1',
    apiKey: '',
    apiModel: 'qwen2.5:7b',
    apiProviderConfigs: {},
  };
  providersMod.switchApiProviderInSettings(cfg, 'deepseek');
  assert.equal(cfg.apiBaseUrl, 'https://api.deepseek.com/v1');
  assert.equal(cfg.apiModel, 'deepseek-chat');
  cfg.apiKey = 'sk-ds-demo';
  cfg.apiModel = 'deepseek-reasoner';
  providersMod.saveCurrentApiProviderConfig(cfg);

  providersMod.switchApiProviderInSettings(cfg, 'dashscope');
  assert.equal(cfg.apiBaseUrl, 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  assert.equal(cfg.apiKey, '');
  assert.equal(cfg.apiModel, 'qwen-plus');
  cfg.apiKey = 'sk-qwen-demo';
  providersMod.saveCurrentApiProviderConfig(cfg);

  providersMod.switchApiProviderInSettings(cfg, 'deepseek');
  assert.equal(cfg.apiKey, 'sk-ds-demo');
  assert.equal(cfg.apiModel, 'deepseek-reasoner');

  // 3. Alternating-role merge (for deepseek-reasoner / Kimi / Qianfan) & orphan </think>
  const normalized = openaiMod.normalizeApiMessages(
    'sys',
    [
      { role: 'assistant', text: 'stale leading assistant' },
      { role: 'user', text: 'first question' },
      { role: 'user', text: 'second consecutive question' },
      { role: 'assistant', text: 'answer 1' },
    ],
    'follow up'
  );
  assert.deepEqual(
    normalized.map((m) => m.role),
    ['system', 'user', 'assistant', 'user']
  );
  assert.ok(normalized[1].content.includes('first question'));
  assert.ok(normalized[1].content.includes('second consecutive question'));

  const orphanSplit = openaiMod.splitInlineThinkTags('先分析需求\n再核对细节</think>\n\n最终结论如下');
  assert.equal(orphanSplit.thinking, '先分析需求\n再核对细节');
  assert.equal(orphanSplit.reply, '最终结论如下');

  // 4. End-to-end mock domestic endpoint: /models discovery + SSE reasoning_content + full URL path
  let seenMessages = null;
  let seenAuth = '';
  const server = http.createServer((req, res) => {
    seenAuth = req.headers.authorization || '';
    if (req.url === '/api/v3/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-reasoner' }, { id: 'qwen-plus' }] }));
      return;
    }
    if (req.url === '/api/v3/chat/completions') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
        seenMessages = body.messages;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"reasoning_content":"国内推理步骤1"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"content":"国产模型回复成功"}}]}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const modelsRes = await providersMod.fetchApiProviderModels(
      `http://127.0.0.1:${port}/api/v3`,
      'sk-domestic-test'
    );
    assert.equal(modelsRes.ok, true);
    assert.deepEqual(modelsRes.models, ['deepseek-reasoner', 'qwen-plus']);
    assert.equal(seenAuth, 'Bearer sk-domestic-test');

    const exec = openaiMod.runOpenAiApiEngine({
      prompt: '测试国产模型',
      contextBlock: '',
      history: [{ role: 'user', text: '之前失败的问题' }],
      cwd: process.cwd(),
      settings: {
        apiProvider: 'volcengine',
        apiBaseUrl: `http://127.0.0.1:${port}/api/v3/chat/completions`,
        apiKey: 'sk-domestic-test',
        apiModel: 'deepseek-reasoner',
      },
    });
    const out = await exec.promise;
    assert.equal(out.thinking, '国内推理步骤1');
    assert.equal(out.reply, '国产模型回复成功');
    assert.deepEqual(
      seenMessages.map((m) => m.role),
      ['system', 'user']
    );
  } finally {
    server.close();
  }
});

test('P3-13: Task completion emits Notice toast, StatusBar badge, card pill, tab dot, chime & OS Notification', async () => {
  let releaseHold = null;
  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      const lastUser = (body.messages || []).filter((m) => m.role === 'user').pop()?.content || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const sendReply = () =>
        res.end(JSON.stringify({ choices: [{ message: { content: `DONE_REPLY: ${lastUser}` } }] }));
      if (lastUser.includes('HOLD_WHILE_ON_TAB')) {
        releaseHold = sendReply;
      } else {
        sendReply();
      }
    });
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const port = mockServer.address().port;

  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origNotification = globalThis.Notification;

  const playedNotes = [];
  class FakeAudioContext {
    constructor() {
      this.currentTime = 0;
      this.state = 'running';
      this.destination = {};
    }
    createOscillator() {
      const osc = {
        type: 'sine',
        frequency: { setValueAtTime(f) { osc._freq = f; } },
        connect() {},
        start() { playedNotes.push(osc._freq); },
        stop() {},
      };
      return osc;
    }
    createGain() {
      return {
        gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {},
      };
    }
    async close() {}
  }

  let focusCalls = 0;
  let docFocused = true;
  const sentNotifications = [];
  class FakeNotification {
    constructor(title, opts) {
      this.title = title;
      this.opts = opts;
      this.onclick = null;
      sentNotifications.push(this);
    }
    close() {}
  }
  FakeNotification.permission = 'granted';

  globalThis.window = {
    AudioContext: FakeAudioContext,
    Notification: FakeNotification,
    focus() { focusCalls += 1; },
  };
  globalThis.document = {
    hidden: false,
    hasFocus: () => docFocused,
  };
  globalThis.Notification = FakeNotification;

  try {
    await withTempVault({ onboardingCompleted: true, writebackMode: 'off', language: 'zh' }, async ({ plugin }) => {
      plugin.settings.engineMode = 'api';
      plugin.settings.apiBaseUrl = `http://127.0.0.1:${port}/v1`;
      plugin.settings.notifyOnComplete = true;
      plugin.settings.notifyDesktop = 'background';
      plugin.settings.notifySound = true;

      // Render settings tab cleanly with new notification controls
      plugin._settingTab.display();

      const view = await plugin.activateChatView();

      // 1. Focused foreground completion: shows Obsidian Notice, StatusBar .is-done, card pill, plays chime; suppresses OS Notification in 'background' mode
      const nStart = notices.length;
      docFocused = true;
      await view.sendMessage('FOREGROUND_TASK_CHECK');

      const step1Notices = notices.slice(nStart);
      assert.ok(step1Notices.some((m) => m.includes('任务已完成')));
      assert.ok(plugin.statusBarEl.hasClass('is-done'));
      assert.ok(plugin.statusBarEl.textContent.includes('已完成'));
      assert.ok(view.messagesEl.querySelector('.ag-msg-done-pill.is-done'));
      assert.ok(playedNotes.length >= 2);
      assert.equal(sentNotifications.length, 0);

      // 2. Unfocused window + user switched to Memory tab while running: marks Chat tab dot & fires OS Notification
      const slowPromise = view.sendMessage('HOLD_WHILE_ON_TAB');
      for (let i = 0; i < 40 && !releaseHold; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      view.switchTab('memory');
      docFocused = false;
      const nTab = notices.length;
      await new Promise((r) => setTimeout(r, 700)); // clear chime debounce window
      releaseHold();
      await slowPromise;

      assert.ok(notices.slice(nTab).some((m) => m.includes('任务已完成')));
      assert.ok(view.chatPaneEl.parentNode.querySelector('.ag-tab-btn.has-done-dot'));
      assert.equal(sentNotifications.length, 1);
      assert.ok(sentNotifications[0].title.includes('任务已完成'));

      // Clicking notification focuses window; switching to Chat clears unread dot
      sentNotifications[0].onclick();
      assert.equal(focusCalls, 1);
      view.switchTab('chat');
      assert.equal(view.chatPaneEl.parentNode.querySelector('.ag-tab-btn.has-done-dot'), null);

      // 3. Respect opt-out flags
      plugin.settings.notifyOnComplete = false;
      plugin.settings.notifySound = false;
      plugin.settings.notifyDesktop = 'off';
      const nOff = notices.length;
      const playedBeforeOff = playedNotes.length;
      await view.sendMessage('MUTED_TASK_CHECK');
      assert.equal(notices.length, nOff);
      assert.equal(playedNotes.length, playedBeforeOff);
      assert.equal(sentNotifications.length, 1);
    });
  } finally {
    globalThis.window = origWindow;
    globalThis.document = origDocument;
    globalThis.Notification = origNotification;
    mockServer.close();
  }
});

test('P3-14: Copy buttons appear on user messages, assistant replies, error cards & full conversation bar', async () => {
  const copiedValues = [];
  const origClipboard = globalThis.navigator.clipboard;
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: {
      async writeText(val) {
        copiedValues.push(String(val));
      },
    },
  });

  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      const lastUser = (body.messages || []).filter((m) => m.role === 'user').pop()?.content || '';
      if (lastUser.includes('TRIGGER_ERR')) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'INVALID_KEY_401' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ASSISTANT_COPY_TARGET' } }] }));
    });
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const port = mockServer.address().port;

  try {
    await withTempVault({ onboardingCompleted: true, writebackMode: 'off', language: 'zh' }, async ({ plugin }) => {
      plugin.settings.engineMode = 'api';
      plugin.settings.apiBaseUrl = `http://127.0.0.1:${port}/v1`;
      const view = await plugin.activateChatView();

      await view.sendMessage('USER_PROMPT_COPY_TARGET');
      const userCard = view.messagesEl.querySelector('.ag-msg.is-user');
      const userCopyBtn = userCard?.querySelector('.ag-msg-head-copy');
      assert.ok(userCopyBtn);
      await userCopyBtn.click();
      assert.equal(copiedValues[copiedValues.length - 1], 'USER_PROMPT_COPY_TARGET');

      const assistantCard = view.messagesEl.querySelector('.ag-msg.is-assistant');
      const assistantHeadCopy = assistantCard?.querySelector('.ag-msg-head-copy');
      const assistantFootBtns =
        assistantCard?.querySelector('.ag-msg-foot')?.querySelectorAll('.ag-msg-btn') || [];
      assert.ok(assistantHeadCopy);
      assert.ok(assistantFootBtns.length >= 2);
      await assistantHeadCopy.click();
      assert.equal(copiedValues[copiedValues.length - 1], 'ASSISTANT_COPY_TARGET');

      await view.sendMessage('TRIGGER_ERR');
      const errCard = view.messagesEl.querySelector('.ag-msg.is-error');
      assert.ok(errCard?.querySelector('.ag-msg-head-copy'));
      assert.ok((errCard?.querySelector('.ag-msg-foot')?.querySelectorAll('.ag-msg-btn') || []).length >= 2);
      await errCard.querySelector('.ag-msg-head-copy').click();
      assert.ok(copiedValues[copiedValues.length - 1].length > 0);

      const copyChatBtn = view.chatPaneEl.querySelector('.ag-copy-chat-btn');
      assert.ok(copyChatBtn);
      await copyChatBtn.click();
      const fullCopy = copiedValues[copiedValues.length - 1];
      assert.ok(fullCopy.includes('USER_PROMPT_COPY_TARGET'));
      assert.ok(fullCopy.includes('ASSISTANT_COPY_TARGET'));
    });
  } finally {
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: origClipboard,
    });
    mockServer.close();
  }
});

test('P3-15: Reload/unload preserves in-flight task, queued follow-ups, partial thinking & composer draft', async () => {
  let releaseHold = null;
  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      const lastUser = (body.messages || []).filter((m) => m.role === 'user').pop()?.content || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const reply = () =>
        res.end(JSON.stringify({ choices: [{ message: { content: `RESUMED_OK: ${lastUser}` } }] }));
      if (lastUser.includes('RUNNING_BEFORE_RELOAD')) {
        releaseHold = () => {
          setTimeout(reply, 20);
        };
      } else {
        reply();
      }
    });
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const port = mockServer.address().port;

  const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-p3-reload-'));
  let plugin1 = null;
  let plugin2 = null;
  try {
    const app1 = createFakeApp(vaultDir);
    plugin1 = new SynapseBridgePlugin(app1, manifest);
    app1._plugin = plugin1;
    await plugin1.saveData({ onboardingCompleted: true, writebackMode: 'off', language: 'zh', persistSession: true });
    await plugin1.onload();
    plugin1.settings.engineMode = 'api';
    plugin1.settings.apiBaseUrl = `http://127.0.0.1:${port}/v1`;
    await plugin1.saveSettings();

    const view1 = await plugin1.activateChatView();
    const inflightPromise = view1.sendMessage('RUNNING_BEFORE_RELOAD implement feature');
    for (let i = 0; i < 40 && !releaseHold; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(view1.isBusy, true);
    view1.enqueuePrompt('QUEUED_FOLLOWUP_1');
    view1.enqueuePrompt('QUEUED_FOLLOWUP_2');
    view1.inputEl.value = 'UNSENT_DRAFT_TEXT';

    // Simulate Obsidian plugin:reload / window teardown while task & queue are active
    plugin1.onunload();
    await view1.onClose();
    releaseHold?.();
    await inflightPromise.catch(() => undefined);

    // Mount fresh plugin & view on the same vault -> interrupted task + queue + draft restored
    const app2 = createFakeApp(vaultDir);
    plugin2 = new SynapseBridgePlugin(app2, manifest);
    app2._plugin = plugin2;
    await plugin2.saveData(plugin1._data);
    await plugin2.onload();
    const view2 = await plugin2.activateChatView();

    assert.equal(view2.inputEl.value, 'UNSENT_DRAFT_TEXT');
    const restoredQ = view2.getQueuedPrompts();
    assert.equal(restoredQ.length, 3);
    assert.equal(restoredQ[0].text, 'RUNNING_BEFORE_RELOAD implement feature');
    assert.equal(restoredQ[0].resumedFromInterrupt, true);
    assert.equal(restoredQ[1].text, 'QUEUED_FOLLOWUP_1');
    assert.equal(restoredQ[2].text, 'QUEUED_FOLLOWUP_2');
    assert.ok(view2.chatPaneEl.querySelector('.ag-queue-tray.is-visible'));
    assert.ok(view2.chatPaneEl.querySelector('.ag-mini-tag.is-resumed'));
  } finally {
    plugin1?.onunload();
    plugin2?.onunload();
    mockServer.closeAllConnections?.();
    mockServer.close();
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
});

test('P3-16: Curated dual-mode Obsidian theme catalog builds & syncs cleanly without clobbering active config', async () => {
  const expectedThemes = [
    'Synapse Liquid Glass',
    'Synapse Matcha Zen',
    'Synapse Warm Paper',
    'Synapse Rose Quartz',
    'Synapse Swiss Minimal',
  ];
  for (const name of expectedThemes) {
    const themeDir = path.resolve('assets', 'obsidian-theme', name);
    const manPath = path.join(themeDir, 'manifest.json');
    const cssPath = path.join(themeDir, 'theme.css');
    assert.ok(fs.existsSync(manPath), `missing manifest for ${name}`);
    assert.ok(fs.existsSync(cssPath), `missing theme.css for ${name}`);
    const man = JSON.parse(fs.readFileSync(manPath, 'utf-8'));
    assert.equal(man.name, name);
    const css = fs.readFileSync(cssPath, 'utf-8');
    assert.ok(css.includes('.theme-light'), `${name} missing .theme-light`);
    assert.ok(css.includes('.theme-dark'), `${name} missing .theme-dark`);
    assert.ok(css.includes('--synapse-panel-bg'), `${name} missing panel tokens`);
  }

  const tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-p3-themes-'));
  try {
    fs.mkdirSync(path.join(tmpVault, '.obsidian'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpVault, '.obsidian', 'appearance.json'),
      JSON.stringify({ theme: 'moonstone', cssTheme: 'Synapse Liquid Glass' }),
      'utf-8'
    );
    execFileSync(process.execPath, [path.resolve('scripts', 'sync-live.mjs'), '--with-theme', '--vault', tmpVault], {
      cwd: path.resolve('.'),
      stdio: 'pipe',
    });
    for (const name of expectedThemes) {
      assert.ok(
        fs.existsSync(path.join(tmpVault, '.obsidian', 'themes', name, 'theme.css')),
        `sync-live did not copy ${name}`
      );
    }
    const appCfg = JSON.parse(fs.readFileSync(path.join(tmpVault, '.obsidian', 'appearance.json'), 'utf-8'));
    assert.equal(appCfg.cssTheme, 'Synapse Liquid Glass');
  } finally {
    fs.rmSync(tmpVault, { recursive: true, force: true });
  }
});

async function loadBotsTestModules(tmpDir) {
  const entry = path.join(tmpDir, 'bots-entry.ts');
  fs.writeFileSync(
    entry,
    `
    export * from ${JSON.stringify(path.resolve('packages/agent-core/src/bots/bot-profiles.ts'))};
    export * from ${JSON.stringify(path.resolve('packages/agent-core/src/bots/feishu-proto.ts'))};
    export * from ${JSON.stringify(path.resolve('packages/agent-core/src/bots/wecom-crypto.ts'))};
    export * from ${JSON.stringify(path.resolve('packages/agent-core/src/bots/im-gateway.ts'))};
    export * from ${JSON.stringify(path.resolve('packages/agent-core/src/core/privacy.ts'))};
    `,
    'utf-8'
  );
  const outfile = path.join(tmpDir, 'bots-bundle.cjs');
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['obsidian', 'crypto', 'http'],
    outfile,
    logLevel: 'silent',
  });
  return cjsRequire(outfile);
}

function attachWsUpgradeServer(server, onConnection) {
  const sockets = new Set();
  const buildFrame = (opcode, payloadBuf) => {
    const len = payloadBuf.length;
    const header = len < 126 ? Buffer.alloc(2) : Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    if (len < 126) {
      header[1] = len;
    } else {
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    }
    return Buffer.concat([header, payloadBuf]);
  };

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n')
    );
    sockets.add(socket);

    const conn = {
      url: req.url || '/',
      received: [],
      sendText(str) {
        if (!socket.destroyed) socket.write(buildFrame(0x1, Buffer.from(str, 'utf-8')));
      },
      sendBinary(u8) {
        if (!socket.destroyed) socket.write(buildFrame(0x2, Buffer.from(u8)));
      },
      close() {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      },
    };

    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) break;
          len = buf.readUInt16BE(2);
          off = 4;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < off + maskLen + len) break;
        const mask = masked ? buf.subarray(off, off + 4) : null;
        off += maskLen;
        const payload = Buffer.from(buf.subarray(off, off + len));
        if (mask) {
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
        }
        buf = buf.subarray(off + len);
        if (opcode === 0x8) {
          socket.destroy();
          break;
        }
        if (opcode === 0x1 || opcode === 0x2) {
          conn.received.push({ opcode, payload });
        }
      }
    });
    socket.on('close', () => sockets.delete(socket));
    onConnection(conn);
  });

  return () => {
    for (const s of sockets) s.destroy();
    sockets.clear();
  };
}

test('P3-17: Specialist Bots — single built-in default out of box, CRUD modal, @alias routing, read-only sandbox & folder isolation', async () => {
  const capturedPayloads = [];
  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      capturedPayloads.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'BOT_MOCK_REPLY_OK' } }],
        })
      );
    });
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const port = mockServer.address().port;

  const tmpBundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-p3-botsmod-'));
  try {
    const botMod = await loadBotsTestModules(tmpBundleDir);

    await withTempVault(
      { onboardingCompleted: true, writebackMode: 'active', language: 'zh', autoRagEnabled: true },
      async ({ dir, app, plugin }) => {
        fs.mkdirSync(path.join(dir, '10_Research'), { recursive: true });
        fs.mkdirSync(path.join(dir, '99_Personal'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, '10_Research', 'PaperNotes.md'),
          '# Paper Summary\nContains SCOPE_TOKEN_RESEARCH methodology details.\n',
          'utf-8'
        );
        fs.writeFileSync(
          path.join(dir, '99_Personal', 'RandomNote.md'),
          '# Random Diary\nContains SCOPE_TOKEN_PERSONAL private scratchpad.\n',
          'utf-8'
        );
        const personalFile = app.vault.getAbstractFileByPath('99_Personal/RandomNote.md');
        app._setActive(personalFile);
        await plugin.searchIndex.rebuildOrSync(true);

        // Out of the box: zero custom bots initially, only built-in 'default' exists
        assert.deepEqual(plugin.settings.bots, []);
        plugin.settings.engineMode = 'api';
        plugin.settings.apiBaseUrl = `http://127.0.0.1:${port}/v1`;
        await plugin.saveSettings();

        const view = await plugin.activateChatView();
        const botChipInit = view.chatPaneEl.querySelector('.ag-bot-chip');
        assert.ok(botChipInit);
        assert.ok(botChipInit.textContent.includes('默认助手'));

        // Open BotManagerModal and create specialist bot '科研阅读官' via BotEditorModal
        openedModals.length = 0;
        plugin.openBotManagerModal();
        const mgrModal = openedModals[openedModals.length - 1];
        const newBotBtn = mgrModal.contentEl.querySelector('.ag-ob-head')?.querySelector('button.ag-msg-btn.is-accent');
        assert.ok(newBotBtn);
        await newBotBtn.click();

        const editorModal = openedModals[openedModals.length - 1];
        const inputs = editorModal.contentEl.querySelectorAll('input');
        const selects = editorModal.contentEl.querySelectorAll('select');
        const textarea = editorModal.contentEl.querySelector('textarea');
        // Input order: name, desc, checkboxes (5 tools), scopeFolders, triggerAliases, modelOverride
        const textInputs = inputs.filter((el) => el.attrs.type !== 'checkbox');
        textInputs[0].value = '科研阅读官';
        await textInputs[0].dispatchEvent('input');
        textInputs[1].value = '专注论文目录的只读分析助手';
        await textInputs[1].dispatchEvent('input');
        textarea.value = 'Strictly cite paper sections only.';
        await textarea.dispatchEvent('input');

        // AccessMode select = 'read-only'
        selects[0].value = 'read-only';
        await selects[0].dispatchEvent('change');
        // Advanced scopeFolders + triggerAliases
        textInputs[2].value = '10_Research';
        await textInputs[2].dispatchEvent('input');
        textInputs[3].value = 'paper, read';
        await textInputs[3].dispatchEvent('input');

        const saveBtn = editorModal.contentEl.querySelector('.ag-diff-foot')?.querySelector('button.ag-msg-btn.is-accent');
        await saveBtn.click();

        assert.equal(plugin.settings.bots.length, 1);
        const createdBot = plugin.settings.bots[0];
        assert.equal(createdBot.name, '科研阅读官');
        assert.equal(createdBot.accessMode, 'read-only');
        assert.deepEqual(createdBot.scopeFolders, ['10_Research']);
        assert.deepEqual(createdBot.triggerAliases, ['paper', 'read']);

        // Verify read-only CLI sandboxing at execution plan level
        const roCodexPlan = botMod.resolveBotExecutionPlan(
          plugin.settings,
          { ...createdBot, engineOverride: 'codex', modelOverride: 'gpt-5-mini' },
          {},
          {},
          'zh'
        );
        assert.equal(roCodexPlan.effectiveMode, 'codex');
        assert.equal(roCodexPlan.effectiveSettings.codexModel, 'gpt-5-mini');
        assert.equal(roCodexPlan.effectiveSettings.codexSandboxMode, 'read-only');
        assert.equal(roCodexPlan.effectiveSettings.agyPermissionMode, 'plan');
        assert.equal(roCodexPlan.effectiveSettings.agySkipPermissions, false);
        assert.equal(roCodexPlan.effectiveSettings.claudePermissionMode, 'plan');
        assert.equal(roCodexPlan.allowAutoWriteback, false);

        // Add a second diff-only bot to test @alias routing and UI popover switching
        plugin.settings.bots.push({
          id: 'bot_diff',
          name: 'Diff Review Bot',
          icon: 'pen-tool',
          description: 'Review only',
          systemPrompt: 'Propose diffs.',
          accessMode: 'diff-only',
          tools: { autoRag: true, graphLinks: false, activeNote: true, mcpTools: false, workflows: false },
          scopeFolders: [],
          engineOverride: '',
          modelOverride: '',
          triggerAliases: ['rev'],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        await plugin.saveSettings();
        view.refreshModeSelect();

        // Click .ag-bot-chip -> open popover and switch active slot bot to 科研阅读官
        await view.chatPaneEl.querySelector('.ag-bot-chip').click();
        const popover = view.chatPaneEl.querySelector('.ag-bot-popover.is-open');
        assert.ok(popover, 'bot popover should open on chip click');
        const items = popover.querySelectorAll('button.ag-bot-pop-item');
        assert.equal(items.length, 3);
        const researchItem = items.find((b) => b.textContent.includes('科研阅读官'));
        assert.ok(researchItem);
        await researchItem.click();

        const updatedChip = view.chatPaneEl.querySelector('.ag-bot-chip.is-custom');
        assert.ok(updatedChip && updatedChip.textContent.includes('科研阅读官'));

        // Send query using scoped read-only bot -> personal folder active note must NOT leak
        await view.sendMessage('Summarize SCOPE_TOKEN_RESEARCH details');
        assert.equal(capturedPayloads.length, 1);
        const firstPayloadStr = JSON.stringify(capturedPayloads[0]);
        assert.ok(firstPayloadStr.includes('科研阅读官'));
        assert.ok(firstPayloadStr.includes('STRICT READ-ONLY') || firstPayloadStr.includes('严格只读分析模式'));
        assert.ok(firstPayloadStr.includes('SCOPE_TOKEN_RESEARCH'));
        assert.ok(!firstPayloadStr.includes('SCOPE_TOKEN_PERSONAL'));
        assert.ok(view.messagesEl.querySelector('.ag-msg-bot-tag'));

        // Send @rev prompt while global writebackMode is 'active' -> routes to Diff Review Bot & blocks auto-writeback
        const beforePersonal = fs.readFileSync(path.join(dir, '99_Personal', 'RandomNote.md'), 'utf-8');
        await view.sendMessage('@rev Check RandomNote structure');
        assert.equal(capturedPayloads.length, 2);
        const secondPayloadStr = JSON.stringify(capturedPayloads[1]);
        assert.ok(secondPayloadStr.includes('Diff Review Bot'));
        assert.ok(secondPayloadStr.includes('Check RandomNote structure'));
        assert.ok(!secondPayloadStr.includes('>>> @rev'));
        const afterPersonal = fs.readFileSync(path.join(dir, '99_Personal', 'RandomNote.md'), 'utf-8');
        assert.equal(afterPersonal, beforePersonal, 'diff-only bot must not auto-writeback to active note');
      }
    );
  } finally {
    mockServer.closeAllConnections?.();
    mockServer.close();
    fs.rmSync(tmpBundleDir, { recursive: true, force: true });
  }
});

test('P3-18: Remote IM Bot Gateway — Feishu protobuf WS, Slack Socket Mode WS & WeCom AES-256-CBC callback + PrivacyGuard redaction', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-p3-gateway-'));
  const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-p3-gwvault-'));
  const feishuReplies = [];
  const slackReplies = [];
  const wecomReplies = [];
  let feishuConn = null;
  let slackConn = null;

  const feishuServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url?.includes('tenant_access_token')) {
        res.end(JSON.stringify({ code: 0, tenant_access_token: 't_feishu_1', expire: 7200 }));
        return;
      }
      if (req.url?.includes('/callback/ws/endpoint')) {
        const port = feishuServer.address().port;
        res.end(
          JSON.stringify({
            code: 0,
            data: { URL: `ws://127.0.0.1:${port}/ws?service_id=42`, ClientConfig: { PingInterval: 60 } },
          })
        );
        return;
      }
      if (req.url?.includes('/im/v1/messages')) {
        feishuReplies.push(JSON.parse(raw || '{}'));
        res.end(JSON.stringify({ code: 0, data: { message_id: 'om_reply_1' } }));
        return;
      }
      res.end('{}');
    });
  });
  const closeFeishuSockets = attachWsUpgradeServer(feishuServer, (conn) => {
    feishuConn = conn;
  });

  const slackServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url?.includes('apps.connections.open')) {
        const port = slackServer.address().port;
        res.end(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${port}/slack-ws` }));
        return;
      }
      if (req.url?.includes('chat.postMessage')) {
        slackReplies.push(JSON.parse(raw || '{}'));
        res.end(JSON.stringify({ ok: true, ts: '1700.1' }));
        return;
      }
      if (req.url?.includes('/cgi-bin/gettoken')) {
        res.end(JSON.stringify({ errcode: 0, access_token: 'wc_tok_1', expires_in: 7200 }));
        return;
      }
      if (req.url?.includes('/cgi-bin/message/send')) {
        wecomReplies.push(JSON.parse(raw || '{}'));
        res.end(JSON.stringify({ errcode: 0, errmsg: 'ok' }));
        return;
      }
      res.end('{}');
    });
  });
  const closeSlackSockets = attachWsUpgradeServer(slackServer, (conn) => {
    slackConn = conn;
  });

  await new Promise((r) => feishuServer.listen(0, '127.0.0.1', r));
  await new Promise((r) => slackServer.listen(0, '127.0.0.1', r));
  const feishuPort = feishuServer.address().port;
  const slackPort = slackServer.address().port;

  let gateway = null;
  try {
    const mod = await loadBotsTestModules(tmpDir);

    // 1. Test Feishu pbbp2 frame codec roundtrip
    const encoded = mod.encodeFeishuFrame({
      seqId: 123n,
      logId: 456n,
      service: 42,
      method: 1,
      headers: [
        { key: 'type', value: 'event' },
        { key: 'message_id', value: 'mid_99' },
      ],
      payloadEncoding: 'utf8',
      payloadType: 'json',
      payload: new TextEncoder().encode('{"ok":true}'),
    });
    const decoded = mod.decodeFeishuFrame(encoded);
    assert.equal(decoded.seqId, 123n);
    assert.equal(decoded.logId, 456n);
    assert.equal(decoded.service, 42);
    assert.equal(decoded.method, 1);
    assert.equal(mod.getFeishuHeader(decoded, 'type'), 'event');
    assert.equal(mod.getFeishuHeader(decoded, 'message_id'), 'mid_99');
    assert.equal(new TextDecoder().decode(decoded.payload), '{"ok":true}');

    // 2. Test WeCom SHA1 signature + AES-256-CBC roundtrip
    const encodingAESKey = Buffer.from(crypto.randomBytes(32)).toString('base64').replace(/=+$/, '');
    const wecomToken = 'synapse_wc_token';
    const wecomCorpId = 'ww_test_corp';
    const cipherB64 = mod.encryptWeComMessage(encodingAESKey, 'ECHO_VERIFY_OK', wecomCorpId);
    const sig = mod.computeWeComSignature(wecomToken, '1700000', 'nonce1', cipherB64);
    assert.equal(mod.verifyWeComSignature(wecomToken, '1700000', 'nonce1', cipherB64, sig), true);
    assert.equal(mod.verifyWeComSignature(wecomToken, '1700000', 'nonce1', cipherB64, 'bad_sig'), false);
    const dec = mod.decryptWeComMessage(encodingAESKey, cipherB64, wecomCorpId);
    assert.equal(dec.message, 'ECHO_VERIFY_OK');

    // 3. Spin up unified RemoteBotGateway against all 3 transports
    const settings = {
      language: 'zh',
      feishuAppId: 'cli_gw_test',
      feishuAppSecret: 'sec_gw_test',
      feishuApiBaseUrl: `http://127.0.0.1:${feishuPort}`,
      bots: [
        {
          id: 'sec_bot',
          name: 'SecOps',
          icon: 'shield',
          description: 'Security Auditor',
          systemPrompt: 'Audit carefully',
          accessMode: 'read-only',
          tools: { autoRag: true, graphLinks: false, activeNote: false, mcpTools: false, workflows: false },
          scopeFolders: [],
          engineOverride: '',
          modelOverride: '',
          triggerAliases: ['sec'],
          createdAt: '',
          updatedAt: '',
        },
      ],
      activeBotId: 'default',
      botGateway: {
        defaultBotId: 'default',
        allowedUsers: ['ou_allowed', 'U_SLACK_OK', 'wc_user_1'],
        feishuEnabled: true,
        feishuUseGlobalCreds: true,
        feishuBotAppId: '',
        feishuBotAppSecret: '',
        feishuBotApiBaseUrl: `http://127.0.0.1:${feishuPort}`,
        slackEnabled: true,
        slackAppToken: 'xapp-test-1',
        slackBotToken: 'xoxb-test-1',
        wecomEnabled: true,
        wecomPort: 0,
        wecomCorpId,
        wecomAgentId: '1000002',
        wecomSecret: 'wc_secret_1',
        wecomToken,
        wecomEncodingAESKey: encodingAESKey,
        wecomWebhookUrl: '',
      },
    };
    const privacy = new mod.PrivacyGuard(
      () => vaultDir,
      () => ({ enabled: true, blockedFolders: ['Private'], redactSecrets: true })
    );
    const executedTasks = [];
    gateway = new mod.RemoteBotGateway({
      getSettings: () => settings,
      getLang: () => 'zh',
      privacy,
      slackApiBaseUrl: `http://127.0.0.1:${slackPort}`,
      wecomApiBaseUrl: `http://127.0.0.1:${slackPort}`,
      executeTask: async (task) => {
        executedTasks.push(task);
        return `ACK(${task.bot.name}): ${task.cleanPrompt} | leak=sk-testsecretkey1234567890abcd`;
      },
    });

    await gateway.start();
    const status = gateway.getStatus();
    assert.equal(status.running, true);
    assert.equal(status.feishuConnected, true);
    assert.equal(status.slackConnected, true);
    assert.equal(status.wecomListening, true);
    assert.ok(status.wecomPort > 0);

    // 3a. Feishu WS: authorized @sec prompt -> binary ACK + HTTP reply with redacted secret + dedup + unauthorized block
    const sendFeishuEvent = (eventId, openId, text) => {
      const payloadJson = JSON.stringify({
        header: { event_id: eventId, event_type: 'im.message.receive_v1' },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: openId } },
          message: {
            message_id: eventId,
            chat_id: 'oc_chat_1',
            chat_type: 'group',
            message_type: 'text',
            content: JSON.stringify({ text }),
          },
        },
      });
      feishuConn.sendBinary(
        mod.encodeFeishuFrame({
          seqId: 77n,
          logId: 88n,
          service: 42,
          method: 1,
          headers: [
            { key: 'type', value: 'event' },
            { key: 'message_id', value: eventId },
          ],
          payload: new TextEncoder().encode(payloadJson),
        })
      );
    };

    sendFeishuEvent('evt_unauth', 'ou_stranger', 'hack prompt');
    sendFeishuEvent('evt_fs_1', 'ou_allowed', '@sec audit repo');
    sendFeishuEvent('evt_fs_1', 'ou_allowed', '@sec duplicate ignored');

    for (let i = 0; i < 40 && feishuReplies.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(feishuReplies.length, 1);
    const fsAckFrame = feishuConn.received.find((r) => r.opcode === 0x2);
    assert.ok(fsAckFrame, 'Feishu event must receive protobuf ACK');
    const replyContent = JSON.parse(feishuReplies[0].content).text;
    assert.ok(replyContent.includes('[SecOps]'));
    assert.ok(replyContent.includes('audit repo'));
    assert.ok(!replyContent.includes('sk-testsecretkey1234567890abcd'), 'PrivacyGuard must redact sk- token');

    // 3b. Slack Socket Mode: send events_api frame -> ACK envelope_id + chat.postMessage
    slackConn.sendText(
      JSON.stringify({
        envelope_id: 'env_sl_1',
        type: 'events_api',
        payload: {
          event_id: 'Ev_1',
          event: {
            type: 'app_mention',
            user: 'U_SLACK_OK',
            channel: 'C_ENG',
            ts: '1700.0',
            text: '<@U_BOT> summarize vault',
          },
        },
      })
    );
    for (let i = 0; i < 40 && slackReplies.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(slackReplies.length, 1);
    assert.ok(
      slackConn.received.some((m) => m.opcode === 0x1 && m.payload.toString('utf-8').includes('env_sl_1'))
    );
    assert.equal(slackReplies[0].channel, 'C_ENG');
    assert.ok(slackReplies[0].text.includes('summarize vault'));
    assert.ok(!slackReplies[0].text.includes('sk-testsecretkey1234567890abcd'));

    // 3c. WeCom HTTP Callback: GET echostr verification + POST encrypted XML event -> cgi-bin/message/send
    const echoUrl = `http://127.0.0.1:${status.wecomPort}/wecom?msg_signature=${encodeURIComponent(sig)}&timestamp=1700000&nonce=nonce1&echostr=${encodeURIComponent(cipherB64)}`;
    const echoRes = await fetch(echoUrl);
    assert.equal(echoRes.status, 200);
    assert.equal(await echoRes.text(), 'ECHO_VERIFY_OK');

    const innerXml = `<xml><ToUserName><![CDATA[${wecomCorpId}]]></ToUserName><FromUserName><![CDATA[wc_user_1]]></FromUserName><CreateTime>1700001</CreateTime><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[@sec check compliance]]></Content><MsgId>wc_m_1</MsgId></xml>`;
    const postEnc = mod.encryptWeComMessage(encodingAESKey, innerXml, wecomCorpId);
    const postSig = mod.computeWeComSignature(wecomToken, '1700001', 'nonce2', postEnc);
    const postRes = await fetch(
      `http://127.0.0.1:${status.wecomPort}/wecom?msg_signature=${encodeURIComponent(postSig)}&timestamp=1700001&nonce=nonce2`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/xml' },
        body: `<xml><Encrypt><![CDATA[${postEnc}]]></Encrypt></xml>`,
      }
    );
    assert.equal(postRes.status, 200);
    assert.equal(await postRes.text(), 'success');

    for (let i = 0; i < 40 && wecomReplies.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(wecomReplies.length, 1);
    assert.equal(wecomReplies[0].touser, 'wc_user_1');
    assert.ok(wecomReplies[0].text.content.includes('[SecOps]'));
    assert.ok(wecomReplies[0].text.content.includes('check compliance'));
    assert.ok(!wecomReplies[0].text.content.includes('sk-testsecretkey1234567890abcd'));

    // Unauthorized sender logged as 'blocked', valid executions logged as 'ok'
    const logs = gateway.getRecentLogs();
    assert.ok(logs.some((l) => l.status === 'blocked' && l.platform === 'feishu'));
    assert.equal(executedTasks.length, 3);
  } finally {
    gateway?.stop();
    closeFeishuSockets();
    closeSlackSockets();
    feishuServer.closeAllConnections?.();
    slackServer.closeAllConnections?.();
    feishuServer.close();
    slackServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
});

test('P3-19: Screenshot clipboard paste saves attachment, renders composer & bubble preview, and forwards image_url / CLI -i payloads', async () => {
  const capturedBodies = [];
  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
      capturedBodies.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'VISION_ANALYSIS_OK' } }],
        })
      );
    });
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const port = mockServer.address().port;

  // Minimal valid 1x1 PNG bytes
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0uQAAAAASUVORK5CYII=',
    'base64'
  );

  try {
    await withTempVault({ onboardingCompleted: true, writebackMode: 'off', language: 'zh' }, async ({ dir, plugin }) => {
      plugin.settings.engineMode = 'api';
      plugin.settings.apiBaseUrl = `http://127.0.0.1:${port}/v1`;
      await plugin.saveSettings();

      const view = await plugin.activateChatView();
      let prevented = false;
      const fakeFile = {
        name: 'screenshot-test.png',
        type: 'image/png',
        arrayBuffer: async () => pngBytes.buffer.slice(pngBytes.byteOffset, pngBytes.byteOffset + pngBytes.byteLength),
      };
      // Simulate real DOM paste bubbling (inputEl -> .ag-composer box) AND duplicate clipboard item representation
      const sharedPasteEvt = {
        target: view.inputEl,
        defaultPrevented: false,
        preventDefault() {
          prevented = true;
          sharedPasteEvt.defaultPrevented = true;
        },
        stopPropagation() {},
        clipboardData: {
          items: [
            { kind: 'file', type: 'image/png', getAsFile: () => fakeFile },
            { kind: 'file', type: 'image/png', getAsFile: () => fakeFile },
          ],
          files: [fakeFile],
        },
      };
      await view.inputEl.dispatchEvent('paste', sharedPasteEvt);
      const composerBox = view.chatPaneEl.querySelector('.ag-composer');
      await composerBox?.dispatchEvent('paste', sharedPasteEvt);
      // wait microtasks for async file write & UI strip render
      for (let i = 0; i < 30 && !view.chatPaneEl.querySelector('.ag-image-strip.is-visible'); i++) {
        await new Promise((r) => setTimeout(r, 15));
      }

      assert.equal(prevented, true);
      const strip = view.chatPaneEl.querySelector('.ag-image-strip.is-visible');
      assert.ok(strip, 'composer image preview strip should appear after paste');
      assert.equal(strip.querySelectorAll('.ag-image-chip').length, 1, 'single paste must attach only 1 image');
      assert.ok(strip.querySelector('.ag-image-thumb'));

      const attDir = path.join(plugin.getBridgePaths().absDir, 'attachments');
      const savedImgs = fs.existsSync(attDir) ? fs.readdirSync(attDir).filter((n) => n.endsWith('.png')) : [];
      assert.equal(savedImgs.length, 1);

      // Send image-only prompt (empty textarea!) via composer Send button
      view.inputEl.value = '';
      view.handleSendClick();
      for (let i = 0; i < 60 && capturedBodies.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      for (let i = 0; i < 60 && view.isBusy; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }

      assert.equal(capturedBodies.length, 1);
      const lastMsg = capturedBodies[0].messages[capturedBodies[0].messages.length - 1];
      assert.equal(lastMsg.role, 'user');
      assert.ok(Array.isArray(lastMsg.content), 'OpenAI payload should become multimodal array');
      assert.equal(lastMsg.content[0].type, 'text');
      assert.equal(lastMsg.content[1].type, 'image_url');
      assert.ok(lastMsg.content[1].image_url.url.startsWith('data:image/png;base64,'));
      assert.ok(view.messagesEl.querySelector('.ag-msg-images')?.querySelector('.ag-msg-img-preview'));

      // Also verify Codex CLI engine attaches `-i <absPath>` when executing with image
      const fakeBinDir = path.join(dir, 'fakebin');
      fs.mkdirSync(fakeBinDir, { recursive: true });
      const argsLog = path.join(dir, 'codex-args.json');
      const fakeCodex = path.join(fakeBinDir, 'codex');
      fs.writeFileSync(
        fakeCodex,
        `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'CODEX_IMG_OK' } }));
`,
        { mode: 0o755 }
      );
      plugin.settings.codexBinaryPath = fakeCodex;
      plugin.settings.engineMode = 'codex';
      await plugin.saveSettings();
      await view.inputEl.dispatchEvent('paste', {
        preventDefault() {},
        clipboardData: {
          items: [{ kind: 'file', type: 'image/png', getAsFile: () => fakeFile }],
          files: [fakeFile],
        },
      });
      for (let i = 0; i < 30 && !view.chatPaneEl.querySelector('.ag-image-strip.is-visible'); i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      view.inputEl.value = 'Describe this image';
      view.handleSendClick();
      for (let i = 0; i < 60 && (!fs.existsSync(argsLog) || view.isBusy); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const codexArgs = JSON.parse(fs.readFileSync(argsLog, 'utf-8'));
      const iFlag = codexArgs.indexOf('-i');
      assert.ok(iFlag !== -1 && codexArgs[iFlag + 1]?.endsWith('.png'));
    });
  } finally {
    mockServer.close();
  }
});

test('P3-20: Strict Per-Vault Isolation scopes memories, chat archives, history tabs, radar & artifacts to the active vault', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-p3-iso-'));
  const vaultADir = path.join(tmpRoot, 'vault-alpha');
  const vaultBDir = path.join(tmpRoot, 'vault-beta');
  const sharedAgentDir = path.join(tmpRoot, 'shared-ag-data');
  fs.mkdirSync(vaultADir, { recursive: true });
  fs.mkdirSync(vaultBDir, { recursive: true });
  fs.mkdirSync(path.join(sharedAgentDir, 'brain'), { recursive: true });

  const capturedPayloads = [];
  const mockServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      capturedPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ISOLATED_REPLY_OK' } }] }));
    });
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const port = mockServer.address().port;

  let pluginA = null;
  let pluginB = null;
  try {
    // Seed shared ~/.gemini/antigravity data dir containing Vault A, Vault B & unscoped FS/CLI sessions + artifacts
    const seedSession = (id, title, artName, fileVisited) => {
      const cDir = path.join(sharedAgentDir, 'brain', id);
      fs.mkdirSync(path.join(cDir, '.system_generated', 'logs'), { recursive: true });
      fs.writeFileSync(path.join(cDir, artName), `# ${artName}\nBody from ${title}`, 'utf-8');
      fs.writeFileSync(
        path.join(cDir, '.system_generated', 'logs', 'transcript.jsonl'),
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: `<USER_REQUEST>${title}</USER_REQUEST>`, created_at: '2026-12-04T09:00:00Z' }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            content: 'done',
            tool_calls: [{ name: 'read_file', args: { Path: fileVisited } }],
            created_at: '2026-12-04T09:00:05Z',
          }),
        ].join('\n'),
        'utf-8'
      );
    };
    seedSession('sess-vault-a', 'Alpha Vault Task', 'alpha-artifact.md', path.join(vaultADir, 'AlphaNote.md'));
    seedSession('sess-vault-b', 'Beta Vault Task', 'beta-artifact.md', path.join(vaultBDir, 'BetaNote.md'));
    seedSession('sess-fs-unscoped', 'Foreign Unscoped Task', 'foreign-artifact.md', path.join(vaultBDir, 'SecretBeta.md'));

    const dbPath = path.join(sharedAgentDir, 'conversation_summaries.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, last_modified_time TEXT, workspace_uris TEXT)');
    const uriA = 'file://' + encodeURI(vaultADir.replace(/\\/g, '/'));
    const uriB = 'file://' + encodeURI(vaultBDir.replace(/\\/g, '/'));
    const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)');
    ins.run('sess-vault-a', 'Alpha Vault Task', 'alpha', '2026-12-04 09:00:05+00:00', JSON.stringify([uriA]));
    ins.run('sess-vault-b', 'Beta Vault Task', 'beta', '2026-12-04 09:01:05+00:00', JSON.stringify([uriB]));
    db.close();

    // Open Vault A
    const appA = createFakeApp(vaultADir);
    pluginA = new SynapseBridgePlugin(appA, manifest);
    appA._plugin = pluginA;
    await pluginA.saveData({
      onboardingCompleted: true,
      writebackMode: 'off',
      language: 'zh',
      antigravityDataDir: sharedAgentDir,
      memoryTargets: { antigravity: true, claude: false, cursor: false, codex: false },
    });
    await pluginA.onload();
    pluginA.settings.engineMode = 'api';
    pluginA.settings.apiBaseUrl = `http://127.0.0.1:${port}/v1`;
    await pluginA.saveSettings();
    const viewA = await pluginA.activateChatView();

    // 1. Memory isolation: Vault A custom facts + compiled rules stay strictly inside Vault A & inject into prompts
    pluginA.vaultIsolation.addMemoryFact('ALPHA_EXCLUSIVE_STYLE_RULE');
    await pluginA.compilePinnedMemoryRule(false);
    const compiledRuleA = fs.readFileSync(path.join(vaultADir, '.agents', 'rules', 'synapse-memory.md'), 'utf-8');
    assert.ok(compiledRuleA.includes('Vault: vault-alpha'));
    assert.ok(compiledRuleA.includes('ALPHA_EXCLUSIVE_STYLE_RULE'));

    await viewA.sendMessage('VAULT_A_LOCAL_QUESTION');
    assert.equal(capturedPayloads.length, 1);
    assert.ok(JSON.stringify(capturedPayloads[0]).includes('ALPHA_EXCLUSIVE_STYLE_RULE'));

    // Reset archives Vault A chat into vaultA/_synapse_bridge/vault_history.json
    viewA.resetConversation();
    assert.equal(pluginA.vaultIsolation.listArchivedSessions().length, 1);

    // 2. History & Outputs isolation in Tab 3: defaults to 'current', zero Beta / unscoped FS leaks!
    assert.equal(viewA.historyFilter, 'current');
    await viewA.loadHistorySessions(false);
    const histTextA = viewA.historyListEl.textContent;
    assert.ok(histTextA.includes('VAULT_A_LOCAL_QUESTION'), 'Vault A archived chat must appear');
    assert.ok(histTextA.includes('Alpha Vault Task'), 'Vault A matched external session must appear');
    assert.ok(!histTextA.includes('Beta Vault Task'), 'Vault B session must NOT leak into Vault A');
    assert.ok(!histTextA.includes('Foreign Unscoped Task'), 'Unscoped FS session must NOT leak into Vault A');

    // Switching to IDE filter under strict isolation must still exclude Beta
    await viewA.historyFilterButtons.ide.click();
    assert.ok(viewA.historyListEl.textContent.includes('Alpha Vault Task'));
    assert.ok(!viewA.historyListEl.textContent.includes('Beta Vault Task'));

    // 3. Radar live activity & batchSyncVaultArtifacts in Vault A must ONLY touch Vault A
    const radarA = await pluginA.sessionStore.getWorkspaceLiveActivity(10);
    assert.ok(radarA.every((r) => !r.summary.includes('Beta')));
    await pluginA.batchSyncVaultArtifacts();
    const artsDirA = path.join(vaultADir, 'Synapse', 'Artifacts');
    const importedFilesA = fs.existsSync(artsDirA) ? fs.readdirSync(artsDirA) : [];
    assert.ok(importedFilesA.some((f) => f.includes('alpha-artifact')));
    assert.ok(!importedFilesA.some((f) => f.includes('beta-artifact')));
    assert.ok(!importedFilesA.some((f) => f.includes('foreign-artifact')));

    // Tab 3 Outputs section reflects Vault A output note
    viewA.renderHistoryList();
    assert.ok(viewA.historyListEl.textContent.includes('alpha-artifact'));

    // 4. Open Vault B: ZERO memories, ZERO local archives & ZERO sessions from Vault A leak into Vault B
    const appB = createFakeApp(vaultBDir);
    pluginB = new SynapseBridgePlugin(appB, manifest);
    appB._plugin = pluginB;
    await pluginB.saveData({
      onboardingCompleted: true,
      writebackMode: 'off',
      language: 'zh',
      antigravityDataDir: sharedAgentDir,
    });
    await pluginB.onload();
    const viewB = await pluginB.activateChatView();
    assert.equal(pluginB.vaultIsolation.listMemoryFacts().length, 0);
    assert.equal(pluginB.vaultIsolation.listArchivedSessions().length, 0);
    await viewB.loadHistorySessions(false);
    const histTextB = viewB.historyListEl.textContent;
    assert.ok(histTextB.includes('Beta Vault Task'));
    assert.ok(!histTextB.includes('Alpha Vault Task'));
    assert.ok(!histTextB.includes('VAULT_A_LOCAL_QUESTION'));
    assert.ok(!histTextB.includes('ALPHA_EXCLUSIVE_STYLE_RULE'));

    // 5. Cross-vault copied sessions_state.json guard: foreign vaultPath must NOT hydrate into Vault B
    const bStatePath = path.join(pluginB.getBridgePaths().absDir, 'sessions_state.json');
    fs.mkdirSync(path.dirname(bStatePath), { recursive: true });
    fs.writeFileSync(
      bStatePath,
      JSON.stringify({
        vaultPath: vaultADir,
        activeLocalId: 'stolen_conv',
        composerDraft: 'STOLEN_DRAFT',
        slots: [{ localId: 'stolen_conv', title: 'STOLEN_FROM_A', messages: [{ role: 'user', text: 'STOLEN' }] }],
      }),
      'utf-8'
    );
    const restoredB = await viewB.restorePersistedSession();
    assert.equal(restoredB, false);
    assert.equal(viewB.inputEl.value, '');
  } finally {
    pluginA?.onunload();
    pluginB?.onunload();
    mockServer.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('P3-21: legacy saved thinking defaults migrate cleanly to collapsed mode while preserving v2 user choice', async () => {
  await withTempVault(
    {
      onboardingCompleted: true,
      writebackMode: 'off',
      showThinkingByDefault: true,
      autoCollapseThinking: false,
    },
    async ({ plugin }) => {
      assert.equal(plugin.settings.settingsSchemaVersion, 2);
      assert.equal(plugin.settings.showThinkingByDefault, false);
      assert.equal(plugin.settings.autoCollapseThinking, true);

      // Explicit v2 user preference is preserved across subsequent loadSettings()
      plugin.settings.showThinkingByDefault = true;
      plugin.settings.autoCollapseThinking = false;
      await plugin.saveSettings();
      await plugin.loadSettings();
      assert.equal(plugin.settings.showThinkingByDefault, true);
      assert.equal(plugin.settings.autoCollapseThinking, false);
    }
  );
});

test('P3-22: smart sticky scroll, lazy collapsed thinking render during stream, table wrap & Escape popover close', async () => {
  await withTempVault({ onboardingCompleted: true, writebackMode: 'off' }, async ({ plugin }) => {
    const view = await plugin.activateChatView();

    // 1. Smart sticky scroll: scrolling up disengages auto-scroll and shows jump button
    view.messages = [{ role: 'user', text: 'hi' }];
    view.messagesEl.scrollHeight = 1200;
    view.messagesEl.clientHeight = 400;
    view.messagesEl.scrollTop = 100;
    await view.messagesEl.dispatchEvent('scroll');
    assert.equal(view.scrollBottomBtnEl.hasClass('is-visible'), true);

    view.scrollToBottom();
    assert.equal(view.messagesEl.scrollTop, 100);

    // Clicking jump button re-pins to bottom and hides jump button
    await view.scrollBottomBtnEl.click();
    assert.equal(view.messagesEl.scrollTop, 1200);
    assert.equal(view.scrollBottomBtnEl.hasClass('is-visible'), false);

    // 2. Lazy thinking render while collapsed during live stream, hydrates immediately on toggle open
    const slot = view.getActiveSlot();
    slot.isBusy = true;
    slot.liveThinking = 'Step A: Inspecting vault files...\n[工具] read_file · README.md';
    const liveUi = await view.mountLiveSlotCard(slot);
    assert.ok(liveUi.thinkingUI);
    assert.equal(liveUi.thinkingUI.details.open, false);
    assert.equal(liveUi.thinkingUI.body.children.length, 0);

    liveUi.thinkingUI.details.open = true;
    await liveUi.thinkingUI.details.dispatchEvent('toggle');
    assert.ok(liveUi.thinkingUI.body.querySelectorAll('.ag-think-prose').length >= 1);
    assert.ok(liveUi.thinkingUI.body.querySelectorAll('.ag-think-step').length >= 1);
    slot.isBusy = false;
    slot.liveThinking = '';

    // 3. Rendered markdown table wrapping is idempotent
    const mdBox = view.messagesEl.createDiv({ cls: 'ag-msg-body' });
    const table = mdBox.createEl('table');
    view.wrapRenderedTables(mdBox);
    view.wrapRenderedTables(mdBox);
    const wraps = mdBox.querySelectorAll('div.ag-table-wrap');
    assert.equal(wraps.length, 1);
    assert.equal(wraps[0].children[0], table);

    // 4. Escape closes bot popover cleanly when busy
    view.botPopoverOpen = true;
    view.isBusy = true;
    let aborted = false;
    slot.abortFn = () => { aborted = true; };
    await view.inputEl.dispatchEvent('keydown', { key: 'Escape' });
    assert.equal(view.botPopoverOpen, false);
    assert.equal(aborted, false);
    view.isBusy = false;
  });
});

test('P3-23: long replies expose header quick actions & image thumbnails open lightbox preview modal', async () => {
  await withTempVault({ onboardingCompleted: true, writebackMode: 'off' }, async ({ dir, plugin }) => {
    const view = await plugin.activateChatView();

    // 1. Short assistant message has copy only; long message (>= 600 chars) exposes Diff & New Note quick actions
    await view.renderMessageCard({ role: 'assistant', text: 'Short summary.', author: 'Synapse' }, false);
    const shortCard = view.messagesEl.querySelectorAll('.ag-msg.is-assistant').at(-1);
    assert.equal(shortCard.querySelectorAll('.ag-msg-head-action').length, 0);
    assert.ok(shortCard.querySelector('.ag-msg-head-copy'));

    const longBody = 'Long detailed analysis line. '.repeat(30);
    await view.renderMessageCard({ role: 'assistant', text: longBody, author: 'Synapse' }, true);
    const longCard = view.messagesEl.querySelectorAll('.ag-msg.is-assistant').at(-1);
    assert.equal(longCard.querySelectorAll('.ag-msg-head-action').length, 2);

    // 2. Clicking composer image chip or sent image card opens ImagePreviewModal; remove button still prevents lightbox
    const sampleImgPath = path.join(dir, 'demo-shot.png');
    fs.writeFileSync(sampleImgPath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64'));
    const sampleImg = {
      name: 'demo-shot.png',
      mimeType: 'image/png',
      absPath: sampleImgPath,
      relPath: 'demo-shot.png',
    };
    view.pendingImages = [sampleImg];
    view.renderImageStrip();
    openedModals.length = 0;
    const chip = view.imageStripEl.querySelector('.ag-image-chip');
    assert.ok(chip);
    await chip.click();
    assert.equal(openedModals.length, 1);
    const lightboxImg = openedModals[0].contentEl.querySelector('img.ag-img-lightbox-img');
    assert.ok(lightboxImg);
    assert.ok(lightboxImg.getAttribute('src').startsWith('data:image/png;base64,'));

    // Removing chip via .ag-image-remove does not open preview modal
    openedModals.length = 0;
    const rmBtn = chip.querySelector('.ag-image-remove');
    await rmBtn.click();
    assert.equal(openedModals.length, 0);
    assert.equal(view.pendingImages.length, 0);

    await view.renderMessageCard(
      { role: 'user', text: 'Check screenshot', images: [sampleImg], author: 'Me' },
      false
    );
    openedModals.length = 0;
    const sentImgCard = view.messagesEl.querySelector('.ag-msg-img-card');
    assert.ok(sentImgCard);
    await sentImgCard.click();
    assert.equal(openedModals.length, 1);
    assert.ok(openedModals[0].contentEl.querySelector('.ag-img-lightbox-path').textContent.includes('demo-shot.png'));
  });
});

test('P3-24: delete conversation button removes active/archived session from view, persistence & vault history', async () => {
  await withTempVault({ onboardingCompleted: true, writebackMode: 'off', language: 'zh' }, async ({ plugin }) => {
    const view = await plugin.activateChatView();

    // Initially empty conversation hides delete button
    assert.equal(view.subbarEl.querySelector('.ag-delete-chat-btn'), null);

    // Populate two conversations and archive both into vaultIsolation
    const slot1 = view.getActiveSlot();
    const slot1Id = slot1.localId;
    slot1.title = 'First Target Chat';
    slot1.messages = [{ role: 'user', text: 'First chat prompt', time: new Date().toISOString() }];
    view.updateSubbar();
    view.savePersistedSession();
    plugin.vaultIsolation.saveArchivedSession({
      localId: slot1Id,
      title: slot1.title,
      botId: 'default',
      engineMode: 'agy',
      sessionId: null,
      sessionSource: null,
      brainDir: null,
      artifacts: [],
      messages: slot1.messages,
      updatedAt: new Date().toISOString(),
    });

    const delBtn1 = view.subbarEl.querySelector('.ag-delete-chat-btn');
    assert.ok(delBtn1);

    // Start second conversation so deleting second switches cleanly back to first
    view.resetConversation();
    const slot2 = view.getActiveSlot();
    const slot2Id = slot2.localId;
    slot2.title = 'Unwanted Second Chat';
    slot2.messages = [{ role: 'user', text: 'Delete me now', time: new Date().toISOString() }];
    view.updateSubbar();
    view.savePersistedSession();
    assert.equal(view.conversations.size, 2);

    const delBtn2 = view.subbarEl.querySelector('.ag-delete-chat-btn');
    assert.ok(delBtn2);
    await delBtn2.click();

    // Second conversation is gone from conversations map, archive & active switches to first
    assert.equal(view.conversations.has(slot2Id), false);
    assert.equal(view.activeConvId, slot1Id);
    assert.equal(plugin.vaultIsolation.listArchivedSessions().some((s) => s.localId === slot2Id), false);

    // Deleting the remaining first conversation resets to a clean fresh empty conversation & clears vault_history
    const delBtnRemaining = view.subbarEl.querySelector('.ag-delete-chat-btn');
    assert.ok(delBtnRemaining);
    await delBtnRemaining.click();

    assert.equal(view.conversations.has(slot1Id), false);
    assert.equal(plugin.vaultIsolation.listArchivedSessions().some((s) => s.localId === slot1Id), false);
    assert.equal(view.messages.length, 0);
    assert.equal(view.subbarEl.querySelector('.ag-delete-chat-btn'), null);

    // Persisted last_session.json no longer retains deleted messages
    const persisted = JSON.parse(fs.readFileSync(path.join(plugin.getBridgePaths().absDir, 'last_session.json'), 'utf-8'));
    assert.equal(persisted.messages.length, 0);
  });
});

test('P3-25: per-message delete button in bubble header removes individual user/assistant messages and syncs archive', async () => {
  await withTempVault({ onboardingCompleted: true, writebackMode: 'off', language: 'zh' }, async ({ plugin }) => {
    const view = await plugin.activateChatView();
    await view.appendMessage({ role: 'user', text: 'MSG_ONE_USER', time: new Date().toISOString() }, true);
    await view.appendMessage({ role: 'assistant', text: 'MSG_TWO_ASSISTANT', time: new Date().toISOString() }, true);

    const userCard = view.messagesEl.querySelector('.ag-msg.is-user');
    const assistantCard = view.messagesEl.querySelector('.ag-msg.is-assistant');
    const userDel = userCard?.querySelector('.ag-msg-head-delete');
    const asstDel = assistantCard?.querySelector('.ag-msg-head-delete');
    assert.ok(userDel);
    assert.ok(asstDel);

    // Deleting user bubble keeps assistant reply cleanly in DOM & persistence
    await userDel.click();
    assert.equal(view.messages.length, 1);
    assert.equal(view.messages[0].text, 'MSG_TWO_ASSISTANT');
    assert.equal(view.messagesEl.querySelectorAll('.ag-msg').length, 1);

    // Deleting the remaining assistant bubble clears session & restores welcome state
    await asstDel.click();
    assert.equal(view.messages.length, 0);
    assert.ok(view.messagesEl.querySelector('.ag-welcome'));
    assert.equal(plugin.vaultIsolation.listArchivedSessions().length, 0);
  });
});
