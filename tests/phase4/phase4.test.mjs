import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';
import { startAgentDaemon } from '../../packages/agent-daemon/dist/daemon.mjs';
import { startAgentAppServer } from '../../packages/agent-app/dist/server.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

/* ==========================================================================
   Shared Helpers
   ========================================================================== */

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

async function fetchTextJson(url, options = {}) {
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

async function waitForCondition(predicate, timeoutMs = 6000, intervalMs = 25, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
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
      reject(err instanceof Error ? err : new Error('WebSocket open failed'));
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
            `Timed out waiting for WS event after ${timeoutMs}ms. Seen: [${events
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
 * Triggers a real proposal on a running agent-daemon via its authenticated MCP SSE bridge
 * (`propose_edit`), returning the JSON-RPC response while cleanly closing the SSE stream.
 */
async function triggerRealMcpProposal(daemonUrl, token, workspaceId, args) {
  const sseAbort = new AbortController();
  let reader = null;
  try {
    const sseRes = await fetch(
      `${daemonUrl}/v1/mcp/sse?workspaceId=${encodeURIComponent(workspaceId)}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: sseAbort.signal,
      }
    );
    assert.equal(sseRes.status, 200, 'MCP SSE stream must connect with valid Bearer token');
    reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !(buf.includes('event: endpoint') && buf.includes('\n\n'))) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
    const epMatch = buf.match(/event: endpoint\ndata: ([^\n]+)/);
    assert.ok(epMatch, `Expected SSE endpoint frame, got: ${buf}`);
    const msgUrl = `${daemonUrl}${epMatch[1].trim()}`;

    const res = await fetchTextJson(msgUrl, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'propose_edit',
          arguments: args,
        },
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.json?.result?.isError, undefined);
    return res.json;
  } finally {
    if (reader) {
      reader.cancel().catch(() => {});
    }
    sseAbort.abort();
  }
}

function createDeterministicEngineExecutor() {
  let goalAttempt = 0;
  const seenRequests = [];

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

      // 1. Plan mode: strict read-only planning phase
      if (req.prompt.includes('strict READ-ONLY planning mode')) {
        const planJson = JSON.stringify({
          summary: 'Add Phase 4 release checklist to Notes/ReleasePlan.md.',
          steps: [
            {
              id: 'step-1',
              title: 'Inspect Notes/ReleasePlan.md',
              description: 'Read current baseline before proposing edits.',
              targetFiles: ['Notes/ReleasePlan.md'],
              operation: 'read',
              estimatedRisk: 'low',
            },
            {
              id: 'step-2',
              title: 'Update Notes/ReleasePlan.md',
              description: 'Append verified Phase 4 release checklist.',
              targetFiles: ['Notes/ReleasePlan.md'],
              operation: 'modify',
              estimatedRisk: 'medium',
            },
          ],
          affectedFiles: ['Notes/ReleasePlan.md'],
          risks: ['Require user review before applying edits.'],
        });
        resolve({
          reply: planJson,
          thinking: 'Drafting read-only plan proposal',
          durationSec: 0.03,
          engineTag: 'mock',
        });
        return;
      }

      // 2. Plan mode: execution phase after explicit approval
      if (req.prompt.includes('Execute the approved plan for goal:')) {
        const execJson = JSON.stringify({
          summary: 'Generated proposal for Notes/ReleasePlan.md.',
          edits: [
            {
              path: 'Notes/ReleasePlan.md',
              content: '# Release Plan\n\n## Phase 4 Checklist\n- [x] Plan approved and applied\n',
              reason: 'Apply approved Phase 4 release checklist',
            },
          ],
        });
        resolve({
          reply: execJson,
          thinking: 'Executing approved plan into Diff proposal',
          durationSec: 0.03,
          engineTag: 'mock',
        });
        return;
      }

      // 3. Swarm mode: task decomposition
      if (req.prompt.includes('Decompose the following task into up to')) {
        resolve({
          reply: JSON.stringify([
            {
              workerId: 'worker_arch',
              role: 'Architecture Auditor',
              objective: 'Audit daemon and protocol boundaries',
              readFiles: ['Notes/ReleasePlan.md'],
              writeFiles: ['Notes/SwarmArch.md'],
            },
            {
              workerId: 'worker_sec',
              role: 'Security Verifier',
              objective: 'Audit loopback auth and origin rules',
              readFiles: ['Notes/ReleasePlan.md'],
              writeFiles: ['Notes/SwarmSec.md'],
            },
          ]),
          thinking: 'Decomposing swarm workers',
          durationSec: 0.02,
          engineTag: 'mock',
        });
        return;
      }

      // 4. Swarm mode: individual worker execution
      if (req.prompt.startsWith('Swarm Worker Role:')) {
        const roleLine = req.prompt.split('\n')[0];
        timer = setTimeout(() => {
          if (aborted) return;
          resolve({
            reply: `Worker report ready: ${roleLine}`,
            thinking: '',
            durationSec: 0.02,
            engineTag: 'mock',
          });
        }, 15);
        return;
      }

      // 5. Swarm mode: final synthesis
      if (req.prompt.startsWith('Synthesize all swarm worker results')) {
        resolve({
          reply: 'PHASE4_SWARM_SYNTHESIS_OK: Architecture and Security reports consolidated.',
          thinking: '',
          durationSec: 0.02,
          engineTag: 'mock',
        });
        return;
      }

      // 6. Goal mode: iterative convergence (round 1 incomplete, round 2 passes all criteria)
      if (req.prompt.startsWith('Goal Iteration ')) {
        goalAttempt += 1;
        if (goalAttempt === 1) {
          resolve({
            reply: JSON.stringify({
              planSummary: 'Iteration 1: write initial draft without verification marker',
              edits: [
                {
                  path: 'Notes/GoalReport.md',
                  content: '# Goal Report\nInitial draft pending convergence.\n',
                },
              ],
              ok: true,
            }),
            thinking: 'Goal iteration 1',
            durationSec: 0.02,
            engineTag: 'mock',
          });
          return;
        }
        resolve({
          reply: JSON.stringify({
            planSummary: 'Iteration 2: finalize GoalReport.md with required marker',
            edits: [
              {
                path: 'Notes/GoalReport.md',
                content: '# Goal Report\nAll acceptance criteria satisfied.\nGOAL_PHASE4_VERIFIED\n',
              },
            ],
            ok: true,
          }),
          thinking: 'Goal iteration 2',
          durationSec: 0.02,
          engineTag: 'mock',
        });
        return;
      }

      // 7. Direct streaming mode (emits thinking + deltas + synced context marker)
      timer = setTimeout(() => {
        if (aborted) return;
        callbacks.onStatus?.('Analyzing workspace context');
        callbacks.onThinking?.(
          'Step 1: Inspect synced editor context.\nStep 2: Compose concise verified answer.'
        );
        callbacks.onTextDelta?.('Real daemon reply: ');
        const hasSyncedNote = req.contextBlock.includes('ACTIVE_NOTE_B_MARKER');
        const reply = hasSyncedNote
          ? 'Real daemon reply: synced NoteB context verified.'
          : 'Real daemon reply: direct execution complete.';
        callbacks.onTextDelta?.(reply);
        resolve({
          reply,
          thinking:
            'Step 1: Inspect synced editor context.\nStep 2: Compose concise verified answer.',
          durationSec: 0.04,
          engineTag: 'mock',
        });
      }, 20);
    });

    return { promise, abort };
  };

  return { executor, seenRequests };
}

/* ==========================================================================
   Minimal Obsidian + DOM Harness for Loading ROOT main.js (P4-5)
   ========================================================================== */

class FakeClassList {
  constructor() {
    this.set = new Set();
  }
  add(...names) {
    names
      .filter(Boolean)
      .forEach((n) => n.split(/\s+/).filter(Boolean).forEach((x) => this.set.add(x)));
  }
  remove(...names) {
    names
      .filter(Boolean)
      .forEach((n) => n.split(/\s+/).filter(Boolean).forEach((x) => this.set.delete(x)));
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
    this.open = false;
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
    return this.children.length
      ? this._text + this.children.map((c) => c.textContent).join('')
      : this._text;
  }
  set textContent(v) {
    this.children = [];
    this._text = String(v ?? '');
  }
  addClass(...c) {
    this.classList.add(...c);
    return this;
  }
  removeClass(...c) {
    this.classList.remove(...c);
    return this;
  }
  toggleClass(c, f) {
    if (f) this.classList.add(c);
    else this.classList.remove(c);
    return this;
  }
  hasClass(c) {
    return this.classList.contains(c);
  }
  empty() {
    this.children.forEach((c) => (c.parentNode = null));
    this.children = [];
    this._text = '';
  }
  remove() {
    if (this.parentNode) {
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
  }
  appendChild(c) {
    c.parentNode = this;
    this.children.push(c);
    return c;
  }
  insertBefore(n, ref) {
    n.parentNode = this;
    const i = this.children.indexOf(ref);
    if (i === -1) this.children.push(n);
    else this.children.splice(i, 0, n);
    return n;
  }
  createEl(t, o = {}) {
    return this.appendChild(new FakeElement(t, o));
  }
  createDiv(o = {}) {
    return this.createEl('div', o);
  }
  createSpan(o = {}) {
    return this.createEl('span', o);
  }
  getAttribute(k) {
    return this.attrs[k] ?? null;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  removeAttribute(k) {
    delete this.attrs[k];
  }
  addEventListener(type, fn) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }
  async dispatchEvent(type, evt = {}) {
    const e = Object.assign({ preventDefault() {}, stopPropagation() {}, isComposing: false }, evt);
    for (const fn of this.listeners[type] || []) await fn(e);
  }
  click() {
    return this.dispatchEvent('click');
  }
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
    const walk = (n) => {
      for (const c of n.children) {
        if (match(c)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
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
  constructor(file, editor) {
    this.file = file;
    this.editor = editor;
  }
}

const p4Notices = [];
const p4OpenedModals = [];

class FakeNotice {
  constructor(msg) {
    p4Notices.push(String(msg));
  }
}

class FakeModal {
  constructor(app) {
    this.app = app;
    this.contentEl = new FakeElement('div');
    this.contentEl._root = true;
  }
  open() {
    p4OpenedModals.push(this);
    this.onOpen?.();
  }
  close() {
    this.onClose?.();
  }
}

class FakeFuzzySuggestModal extends FakeModal {
  setPlaceholder(p) {
    this.placeholder = p;
  }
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
  constructor(el) {
    this.el = el.createDiv({ cls: 'setting-item' });
  }
  setName(n) {
    this.el.createSpan({ cls: 'setting-item-name', text: String(n || '') });
    return this;
  }
  setDesc(d) {
    this.el.createSpan({ cls: 'setting-item-description', text: String(d || '') });
    return this;
  }
  addButton(cb) {
    const b = {
      setButtonText(txt) {
        b._txt = txt;
        return b;
      },
      setCta() {
        return b;
      },
      onClick() {
        return b;
      },
    };
    cb(b);
    this.el.createEl('button', { text: b._txt || '' });
    return this;
  }
  addDropdown(cb) {
    const d = {
      addOption() {
        return d;
      },
      setValue() {
        return d;
      },
      onChange() {
        return d;
      },
    };
    cb(d);
    return this;
  }
  addToggle(cb) {
    const t = {
      setValue() {
        return t;
      },
      onChange() {
        return t;
      },
    };
    cb(t);
    return this;
  }
  addText(cb) {
    const t = {
      inputEl: { type: 'text', style: {} },
      setPlaceholder() {
        return t;
      },
      setValue() {
        return t;
      },
      onChange() {
        return t;
      },
    };
    cb(t);
    return this;
  }
  addTextArea(cb) {
    const t = {
      inputEl: { rows: 4, style: {} },
      setValue() {
        return t;
      },
      onChange() {
        return t;
      },
    };
    cb(t);
    return this;
  }
}

class FakePlugin {
  constructor(app, manifest) {
    this.app = app;
    this.manifest = manifest;
    this._data = null;
    this._views = {};
    this._commands = [];
  }
  async loadData() {
    return this._data;
  }
  async saveData(d) {
    this._data = JSON.parse(JSON.stringify(d));
  }
  registerView(t, f) {
    this._views[t] = f;
  }
  addRibbonIcon() {}
  addStatusBarItem() {
    const e = new FakeElement('div');
    e._root = true;
    return e;
  }
  addCommand(c) {
    this._commands.push(c);
  }
  addSettingTab(tab) {
    this._settingTab = tab;
  }
  registerEvent() {}
  registerMarkdownCodeBlockProcessor() {}
  registerMarkdownPostProcessor() {}
}

let cachedRootPluginClass = null;
function loadRootMainPluginClass() {
  if (cachedRootPluginClass) return cachedRootPluginClass;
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
    setIcon(el, name) {
      el.setAttribute('data-icon', name);
    },
    addIcon() {},
    MarkdownRenderer: {
      async render(_a, md, el) {
        el.createEl('p', { text: md });
      },
    },
  };

  const origResolve = Module._resolveFilename;
  Module._resolveFilename = function (req, parent, ...rest) {
    if (req === 'obsidian') return 'obsidian';
    return origResolve.call(this, req, parent, ...rest);
  };
  const cjsRequire = Module.createRequire(import.meta.url);
  cjsRequire.cache['obsidian'] = {
    id: 'obsidian',
    filename: 'obsidian',
    loaded: true,
    exports: FakeObsidian,
  };

  if (typeof globalThis.navigator === 'undefined' || !globalThis.navigator?.clipboard) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { language: 'en-US', clipboard: { async writeText() {} } },
    });
  }

  const rootMainPath = path.join(REPO_ROOT, 'main.js');
  const loadedMod = cjsRequire(rootMainPath);
  cachedRootPluginClass = loadedMod.default || loadedMod;
  return cachedRootPluginClass;
}

function createFakeObsidianApp(vaultDir) {
  const listeners = {};
  const emit = (ns, ev, ...args) => {
    for (const fn of listeners[`${ns}:${ev}`] || []) fn(...args);
  };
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
      if (
        ent.name.startsWith('.') ||
        ent.name.startsWith('_synapse_bridge') ||
        ent.name.startsWith('_antigravity_bridge')
      ) {
        continue;
      }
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
      for (const line of m[1].split(/\r?\n/)) {
        const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
        if (kv) {
          const [, k, vRaw] = kv;
          const v = vRaw.trim();
          fm[k] = v === 'true' ? true : v === 'false' ? false : v.replace(/^["']|["']$/g, '');
        }
      }
    }
    const links = Array.from(body.matchAll(/\[\[([^\]|#]+)/g)).map((x) => ({ link: x[1].trim() }));
    const tags = Array.from(body.matchAll(/(^|\s)(#[a-zA-Z0-9_-]+)/g)).map((x) => ({ tag: x[2] }));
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
    vault: {
      adapter: { basePath: vaultDir },
      getMarkdownFiles: () => walkMd(vaultDir),
      getAbstractFileByPath(rel) {
        const abs = path.join(vaultDir, rel);
        if (!fs.existsSync(abs)) return null;
        if (fs.statSync(abs).isDirectory()) return { path: rel };
        return new FakeTFile(rel, abs);
      },
      async read(file) {
        return fs.readFileSync(path.join(vaultDir, file.path), 'utf-8');
      },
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
      async createFolder(rel) {
        fs.mkdirSync(path.join(vaultDir, rel), { recursive: true });
      },
      async delete(file) {
        fs.unlinkSync(path.join(vaultDir, file.path));
      },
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
        for (const [k, v] of Object.entries(fm)) {
          if (v !== undefined) lines.push(`${k}: ${v}`);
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
        return (
          walkMd(vaultDir).find((f) => f.basename === linkpath || f.path === `${linkpath}.md`) ||
          null
        );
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
      openLinkText: async () => {},
      trigger() {},
      onLayoutReady(cb) {
        cb();
      },
      on: (ev, fn) => on('workspace', ev, fn),
    },
  };
  return app;
}

/* ==========================================================================
   Phase 4 Full-Stack Goal Acceptance Tests
   ========================================================================== */

test('P4-1: Zero obsidian pollution gate across protocol, agent-core, agent-daemon, agent-app, and mcp-server', () => {
  const targetDirs = [
    'packages/shared-protocol/src',
    'packages/agent-core/src',
    'packages/agent-daemon/src',
    'packages/agent-app/src',
    'mcp-server/src',
  ];
  const sourceExts = new Set(['.ts', '.js', '.mjs']);
  const pollutionPatterns = [
    /\bfrom\s+['"]obsidian['"]/,
    /\bimport\s+['"]obsidian['"]/,
    /\brequire\(\s*['"]obsidian['"]\s*\)/,
  ];

  const violations = [];
  let totalFilesScanned = 0;

  function scanDir(dirAbs) {
    for (const ent of fs.readdirSync(dirAbs, { withFileTypes: true })) {
      const full = path.join(dirAbs, ent.name);
      if (ent.isDirectory()) {
        scanDir(full);
        continue;
      }
      if (!sourceExts.has(path.extname(ent.name))) continue;
      totalFilesScanned += 1;
      const content = fs.readFileSync(full, 'utf-8');
      for (const re of pollutionPatterns) {
        if (re.test(content)) {
          violations.push(`${path.relative(REPO_ROOT, full)} matched ${re}`);
        }
      }
    }
  }

  for (const relDir of targetDirs) {
    const absDir = path.join(REPO_ROOT, relDir);
    assert.ok(fs.existsSync(absDir), `Expected source directory to exist: ${relDir}`);
    const beforeCount = totalFilesScanned;
    scanDir(absDir);
    assert.ok(
      totalFilesScanned > beforeCount,
      `Expected at least one source file under ${relDir}`
    );
  }

  assert.deepEqual(
    violations,
    [],
    `Host-agnostic packages must have 0 obsidian imports:\n${violations.join('\n')}`
  );
  assert.ok(totalFilesScanned >= 50, `Expected broad source coverage, scanned ${totalFilesScanned}`);

  // Confirm all Phase 4 built deliverables exist on disk
  for (const artifact of [
    'packages/agent-daemon/dist/daemon.mjs',
    'packages/agent-app/dist/server.mjs',
    'packages/agent-app/dist/web/index.html',
    'packages/agent-app/dist/web/app.js',
    'packages/agent-app/dist/web/styles.css',
    'main.js',
    'mcp-server/dist/synapse-mcp.mjs',
    'docs/CLIENT_PROTOCOL.md',
  ]) {
    const full = path.join(REPO_ROOT, artifact);
    assert.ok(fs.existsSync(full), `Missing built artifact: ${artifact}`);
    assert.ok(fs.statSync(full).size > 0, `Built artifact must be non-empty: ${artifact}`);
  }
});

test('P4-2: Standalone agent-daemon CLI process security & strict multi-workspace isolation', async () => {
  const tmpState = makeTempDir('synapse-p4-daemon-state-');
  const alphaDir = makeTempDir('synapse-p4-alpha-');
  const betaDir = makeTempDir('synapse-p4-beta-');
  fs.mkdirSync(path.join(alphaDir, 'Notes'), { recursive: true });
  fs.writeFileSync(path.join(alphaDir, 'Notes', 'Alpha.md'), '# Alpha\nBaseline A\n', 'utf-8');
  fs.mkdirSync(path.join(betaDir, 'Notes'), { recursive: true });
  fs.writeFileSync(path.join(betaDir, 'Notes', 'Beta.md'), '# Beta\nBaseline B\n', 'utf-8');

  // Local mock OpenAI server so spawned CLI daemon can run real direct chat to populate messages
  const mockLlmServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'CLI_DAEMON_ALPHA_REPLY_OK' } }],
        })
      );
    });
  });
  await new Promise((r) => mockLlmServer.listen(0, '127.0.0.1', r));
  const llmPort = mockLlmServer.address().port;

  const daemonEntry = path.join(REPO_ROOT, 'packages/agent-daemon/dist/daemon.mjs');
  const child = spawn(
    process.execPath,
    [daemonEntry, '--port=0', `--state-dir=${tmpState}`, '--disable-os-notify'],
    {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    }
  );

  let stderrBuf = '';
  child.stderr.on('data', (d) => {
    stderrBuf += d.toString('utf-8');
  });

  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });

  const stateFile = path.join(tmpState, 'daemon.json');
  try {
    const info = await waitForCondition(
      () => {
        if (!fs.existsSync(stateFile)) return null;
        try {
          const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
          return parsed && parsed.port > 0 && parsed.token ? parsed : null;
        } catch {
          return null;
        }
      },
      8000,
      30,
      `daemon.json startup (stderr=${stderrBuf})`
    );

    // 1. Security checks on daemon.json
    if (process.platform !== 'win32') {
      const fileMode = fs.statSync(stateFile).mode & 0o777;
      const dirMode = fs.statSync(tmpState).mode & 0o777;
      assert.equal(fileMode, 0o600, `daemon.json permissions must be 0600, got ${fileMode.toString(8)}`);
      assert.equal(dirMode, 0o700, `stateDir permissions must be 0700, got ${dirMode.toString(8)}`);
    }
    assert.equal(info.host, '127.0.0.1', 'Daemon must bind strictly to 127.0.0.1');
    assert.notEqual(info.host, '0.0.0.0');
    assert.ok(info.token.length >= 64, 'Bearer token must be >= 64 chars (256-bit hex)');
    assert.match(info.token, /^[0-9a-f]{64,}$/i);
    assert.equal(info.pid, child.pid);

    const baseUrl = `http://${info.host}:${info.port}`;
    const wsUrl = `ws://${info.host}:${info.port}/v1/events`;

    // 2. Public health probe works & never leaks token
    const health = await fetchTextJson(`${baseUrl}/v1/health`);
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.text.includes(info.token), false, '/v1/health must never leak token');

    // 3. Unauthorized requests (missing Bearer AND wrong Bearer) -> 401
    const protectedEndpoints = [
      ['GET', '/v1/workspaces'],
      ['POST', '/v1/auth/ws-ticket'],
      ['GET', '/v1/gateways/status'],
      ['GET', '/v1/workflows'],
    ];
    for (const [method, endpoint] of protectedEndpoints) {
      const missingRes = await fetchTextJson(`${baseUrl}${endpoint}`, { method });
      assert.equal(missingRes.status, 401, `Missing Bearer on ${method} ${endpoint} must return 401`);

      const wrongRes = await fetchTextJson(`${baseUrl}${endpoint}`, {
        method,
        headers: authHeaders('f'.repeat(64)),
        body: method === 'POST' ? '{}' : undefined,
      });
      assert.equal(wrongRes.status, 401, `Wrong Bearer on ${method} ${endpoint} must return 401`);
    }

    // 4. Cross-origin requests -> 403
    const evilHealth = await fetchTextJson(`${baseUrl}/v1/health`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(evilHealth.status, 403);
    assert.equal(evilHealth.json.code, 'ORIGIN_FORBIDDEN');

    const evilAuth = await fetchTextJson(`${baseUrl}/v1/workspaces`, {
      headers: authHeaders(info.token, { Origin: 'https://evil.example.com' }),
    });
    assert.equal(evilAuth.status, 403);
    assert.equal(evilAuth.json.code, 'ORIGIN_FORBIDDEN');

    // 5. Register two separate local directories: Workspace Alpha & Workspace Beta
    const regAlpha = await fetchTextJson(`${baseUrl}/v1/workspaces/register`, {
      method: 'POST',
      headers: authHeaders(info.token),
      body: JSON.stringify({ basePath: alphaDir, name: 'Workspace Alpha', kind: 'folder' }),
    });
    const regBeta = await fetchTextJson(`${baseUrl}/v1/workspaces/register`, {
      method: 'POST',
      headers: authHeaders(info.token),
      body: JSON.stringify({ basePath: betaDir, name: 'Workspace Beta', kind: 'folder' }),
    });
    assert.equal(regAlpha.status, 200);
    assert.equal(regBeta.status, 200);
    const alphaId = regAlpha.json.workspace.id;
    const betaId = regBeta.json.workspace.id;
    assert.notEqual(alphaId, betaId);

    // Configure Alpha to use our local mock OpenAI endpoint and disable auto-compile noise
    await fetchTextJson(`${baseUrl}/v1/workspaces/${alphaId}/settings`, {
      method: 'PUT',
      headers: authHeaders(info.token),
      body: JSON.stringify({
        settings: {
          engineMode: 'api',
          apiBaseUrl: `http://127.0.0.1:${llmPort}/v1`,
          apiKey: 'sk-p4-mock-key',
          apiModel: 'gpt-4o-mini',
          autoCompileMemory: false,
        },
      }),
    });
    await fetchTextJson(`${baseUrl}/v1/workspaces/${betaId}/settings`, {
      method: 'PUT',
      headers: authHeaders(info.token),
      body: JSON.stringify({ settings: { autoCompileMemory: false } }),
    });

    // 6. Memory isolation
    const addMemAlpha = await fetchTextJson(`${baseUrl}/v1/workspaces/${alphaId}/memory`, {
      method: 'POST',
      headers: authHeaders(info.token),
      body: JSON.stringify({ content: 'ALPHA_ONLY_PINNED_FACT' }),
    });
    const addMemBeta = await fetchTextJson(`${baseUrl}/v1/workspaces/${betaId}/memory`, {
      method: 'POST',
      headers: authHeaders(info.token),
      body: JSON.stringify({ content: 'BETA_ONLY_PINNED_FACT' }),
    });
    assert.equal(addMemAlpha.status, 200);
    assert.equal(addMemBeta.status, 200);

    const memAlpha = await fetchTextJson(`${baseUrl}/v1/workspaces/${alphaId}/memory`, {
      headers: authHeaders(info.token),
    });
    const memBeta = await fetchTextJson(`${baseUrl}/v1/workspaces/${betaId}/memory`, {
      headers: authHeaders(info.token),
    });
    assert.ok(memAlpha.json.facts.some((f) => f.content === 'ALPHA_ONLY_PINNED_FACT'));
    assert.equal(memAlpha.json.facts.some((f) => f.content.includes('BETA_ONLY')), false);
    assert.ok(memBeta.json.facts.some((f) => f.content === 'BETA_ONLY_PINNED_FACT'));
    assert.equal(memBeta.json.facts.some((f) => f.content.includes('ALPHA_ONLY')), false);

    // 7. Sessions, per-message delete & session delete isolation
    const sessAlpha = await fetchTextJson(`${baseUrl}/v1/workspaces/${alphaId}/sessions`, {
      method: 'POST',
      headers: authHeaders(info.token),
      body: JSON.stringify({ title: 'Alpha Thread' }),
    });
    const sessBeta = await fetchTextJson(`${baseUrl}/v1/workspaces/${betaId}/sessions`, {
      method: 'POST',
      headers: authHeaders(info.token),
      body: JSON.stringify({ title: 'Beta Thread' }),
    });
    const sidAlpha = sessAlpha.json.session.localId;
    const sidBeta = sessBeta.json.session.localId;

    const ticketRes = await fetchTextJson(`${baseUrl}/v1/auth/ws-ticket`, {
      method: 'POST',
      headers: authHeaders(info.token),
      body: '{}',
    });
    const wsAlpha = await openWsClient(
      `${wsUrl}?ticket=${encodeURIComponent(ticketRes.json.ticket)}&workspaceId=${alphaId}`
    );
    try {
      const chatRes = await fetchTextJson(`${baseUrl}/v1/workspaces/${alphaId}/chat`, {
        method: 'POST',
        headers: authHeaders(info.token),
        body: JSON.stringify({
          prompt: 'Hello Alpha workspace',
          sessionId: sidAlpha,
          mode: 'direct',
          engineMode: 'api',
        }),
      });
      assert.equal(chatRes.status, 200);
      await wsAlpha.waitForEvent(
        (e) => e.type === 'run.completed' && e.runId === chatRes.json.runId
      );
    } finally {
      await wsAlpha.close();
    }

    const sessionsAlpha = await fetchTextJson(`${baseUrl}/v1/workspaces/${alphaId}/sessions`, {
      headers: authHeaders(info.token),
    });
    const sessionsBeta = await fetchTextJson(`${baseUrl}/v1/workspaces/${betaId}/sessions`, {
      headers: authHeaders(info.token),
    });
    assert.equal(sessionsAlpha.json.sessions.length, 1);
    assert.equal(sessionsAlpha.json.sessions[0].localId, sidAlpha);
    assert.equal(sessionsAlpha.json.sessions[0].messages.length, 2);
    assert.equal(sessionsBeta.json.sessions.length, 1);
    assert.equal(sessionsBeta.json.sessions[0].localId, sidBeta);
    assert.equal(sessionsBeta.json.sessions[0].messages.length, 0);

    // Delete individual message in Alpha
    const msgIdToDelete = sessionsAlpha.json.sessions[0].messages[1].id;
    assert.ok(msgIdToDelete);
    const delMsgRes = await fetchTextJson(
      `${baseUrl}/v1/workspaces/${alphaId}/sessions/${sidAlpha}/messages/${msgIdToDelete}`,
      { method: 'DELETE', headers: authHeaders(info.token) }
    );
    assert.equal(delMsgRes.status, 200);
    const alphaAfterMsgDel = await fetchTextJson(
      `${baseUrl}/v1/workspaces/${alphaId}/sessions/${sidAlpha}`,
      { headers: authHeaders(info.token) }
    );
    assert.equal(alphaAfterMsgDel.json.session.messages.length, 1);
    assert.equal(
      alphaAfterMsgDel.json.session.messages.some((m) => m.id === msgIdToDelete),
      false
    );

    // Delete full session in Beta and assert Alpha session stays intact
    const delSessBeta = await fetchTextJson(
      `${baseUrl}/v1/workspaces/${betaId}/sessions/${sidBeta}`,
      { method: 'DELETE', headers: authHeaders(info.token) }
    );
    assert.equal(delSessBeta.status, 200);
    const betaAfterSessDel = await fetchTextJson(`${baseUrl}/v1/workspaces/${betaId}/sessions`, {
      headers: authHeaders(info.token),
    });
    const alphaStillHasSess = await fetchTextJson(`${baseUrl}/v1/workspaces/${alphaId}/sessions`, {
      headers: authHeaders(info.token),
    });
    assert.equal(betaAfterSessDel.json.sessions.length, 0);
    assert.equal(alphaStillHasSess.json.sessions.length, 1);

    // 8. Proposal isolation: create proposal in Alpha only via real MCP SSE bridge
    await triggerRealMcpProposal(baseUrl, info.token, alphaId, {
      targetPath: 'Notes/Alpha.md',
      proposedContent: '# Alpha\nProposed edit only in Alpha\n',
      reason: 'Alpha isolation proposal',
    });
    const propsAlpha = await fetchTextJson(`${baseUrl}/v1/workspaces/${alphaId}/proposals`, {
      headers: authHeaders(info.token),
    });
    const propsBeta = await fetchTextJson(`${baseUrl}/v1/workspaces/${betaId}/proposals`, {
      headers: authHeaders(info.token),
    });
    assert.equal(propsAlpha.json.proposals.length, 1);
    assert.equal(propsAlpha.json.proposals[0].targetPath, 'Notes/Alpha.md');
    assert.equal(propsBeta.json.proposals.length, 0);

    // 9. Graceful SIGTERM shutdown & cleanup
    child.kill('SIGTERM');
    const exitInfo = await Promise.race([
      exitPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Daemon did not exit cleanly after SIGTERM')), 5000)
      ),
    ]);
    assert.equal(exitInfo.code, 0, `Expected exit code 0 on SIGTERM, got ${JSON.stringify(exitInfo)}`);
    assert.equal(fs.existsSync(stateFile), false, 'daemon.json must be removed on graceful shutdown');
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exitPromise;
    }
    mockLlmServer.closeAllConnections?.();
    mockLlmServer.close();
    fs.rmSync(tmpState, { recursive: true, force: true });
    fs.rmSync(alphaDir, { recursive: true, force: true });
    fs.rmSync(betaDir, { recursive: true, force: true });
  }
});

test('P4-3: Real agent-app standalone console <-> real agent-daemon full-stack E2E', async () => {
  const stateDir = makeTempDir('synapse-p4-app-state-');
  const alphaDir = makeTempDir('synapse-p4-app-alpha-');
  const betaDir = makeTempDir('synapse-p4-app-beta-');
  fs.writeFileSync(path.join(alphaDir, 'Alpha.md'), '# Alpha\n', 'utf-8');
  fs.writeFileSync(path.join(betaDir, 'Beta.md'), '# Beta\n', 'utf-8');

  const daemon = await startAgentDaemon({
    port: 0,
    stateDir,
    disableOsNotify: true,
    disableAutoServices: true,
  });

  const appServer = await startAgentAppServer({
    port: 0,
    daemonUrl: daemon.url,
    daemonToken: daemon.token,
    autoLaunch: false,
  });

  let wsClient = null;
  try {
    // 1. Static console assets served cleanly
    const htmlRes = await fetchTextJson(`${appServer.url}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.headers.get('content-type')?.includes('text/html'));
    assert.ok(htmlRes.text.includes('app.js'));
    assert.ok(htmlRes.text.includes('styles.css'));

    const jsRes = await fetchTextJson(`${appServer.url}/app.js`);
    assert.equal(jsRes.status, 200);
    assert.ok(jsRes.headers.get('content-type')?.includes('javascript'));
    assert.ok(jsRes.text.length > 500);
    // Validate JS syntax cleanly via esbuild (never using dynamic code execution)
    const parsedJs = esbuild.transformSync(jsRes.text, { loader: 'js' });
    assert.ok(parsedJs.code.length > 0);

    const cssRes = await fetchTextJson(`${appServer.url}/styles.css`);
    assert.equal(cssRes.status, 200);
    assert.ok(cssRes.headers.get('content-type')?.includes('text/css'));
    assert.ok(cssRes.text.length > 200);

    // 2. Origin firewall on agent-app
    const evilApp = await fetchTextJson(`${appServer.url}/api/bootstrap`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(evilApp.status, 403);
    assert.equal(evilApp.json.code, 'ORIGIN_FORBIDDEN');

    // 3. /api/bootstrap returns daemonConnected + one-time wsTicket and NEVER leaks long-lived Bearer token
    const bootRes = await fetchTextJson(`${appServer.url}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    assert.equal(bootRes.json.ok, true);
    assert.equal(bootRes.json.daemonConnected, true);
    assert.ok(bootRes.json.wsTicket && bootRes.json.wsTicket.length > 8);
    assert.ok(bootRes.json.wsUrl.startsWith('ws://127.0.0.1:'));
    assert.equal(
      bootRes.text.includes(daemon.token),
      false,
      '/api/bootstrap must NEVER leak the long-lived daemon Bearer token'
    );

    // 4. Mount two real local directories through agent-app proxy & verify switching/isolation
    const regA = await fetchTextJson(`${appServer.url}/api/v1/workspaces/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ basePath: alphaDir, name: 'App Alpha', kind: 'folder' }),
    });
    const regB = await fetchTextJson(`${appServer.url}/api/v1/workspaces/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ basePath: betaDir, name: 'App Beta', kind: 'folder' }),
    });
    assert.equal(regA.status, 200);
    assert.equal(regB.status, 200);
    const wsAId = regA.json.workspace.id;
    const wsBId = regB.json.workspace.id;
    assert.notEqual(wsAId, wsBId);

    const listWs = await fetchTextJson(`${appServer.url}/api/v1/workspaces`);
    assert.equal(listWs.status, 200);
    assert.ok(listWs.json.workspaces.some((w) => w.id === wsAId));
    assert.ok(listWs.json.workspaces.some((w) => w.id === wsBId));

    // Disable autoCompileMemory so temp dirs stay clean
    await fetchTextJson(`${appServer.url}/api/v1/workspaces/${wsAId}/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { autoCompileMemory: false } }),
    });
    await fetchTextJson(`${appServer.url}/api/v1/workspaces/${wsBId}/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { autoCompileMemory: false } }),
    });

    // Add & read isolated memory through proxy
    await fetchTextJson(`${appServer.url}/api/v1/workspaces/${wsAId}/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'CONSOLE_MEM_ALPHA' }),
    });
    await fetchTextJson(`${appServer.url}/api/v1/workspaces/${wsBId}/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'CONSOLE_MEM_BETA' }),
    });

    const memA = await fetchTextJson(`${appServer.url}/api/v1/workspaces/${wsAId}/memory`);
    const memB = await fetchTextJson(`${appServer.url}/api/v1/workspaces/${wsBId}/memory`);
    assert.ok(memA.json.facts.some((f) => f.content === 'CONSOLE_MEM_ALPHA'));
    assert.equal(memA.json.facts.some((f) => f.content === 'CONSOLE_MEM_BETA'), false);
    assert.ok(memB.json.facts.some((f) => f.content === 'CONSOLE_MEM_BETA'));
    assert.equal(memB.json.facts.some((f) => f.content === 'CONSOLE_MEM_ALPHA'), false);

    // Create session via proxy & verify isolation
    const createdSess = await fetchTextJson(`${appServer.url}/api/v1/workspaces/${wsAId}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Console Session Alpha' }),
    });
    assert.equal(createdSess.status, 200);
    const sessListA = await fetchTextJson(`${appServer.url}/api/v1/workspaces/${wsAId}/sessions`);
    const sessListB = await fetchTextJson(`${appServer.url}/api/v1/workspaces/${wsBId}/sessions`);
    assert.equal(sessListA.status, 200);
    assert.ok(
      sessListA.json.sessions.some((s) => s.localId === createdSess.json.session.localId)
    );
    assert.equal(sessListB.json.sessions.length, 0);

    // 5. Connect real WebSocket using wsTicket from /api/bootstrap and verify ping -> pong
    wsClient = await openWsClient(
      `${bootRes.json.wsUrl}?ticket=${encodeURIComponent(bootRes.json.wsTicket)}&workspaceId=${encodeURIComponent(wsAId)}`
    );
    wsClient.ws.send(JSON.stringify({ type: 'ping' }));
    const pong = await wsClient.waitForEvent((e) => e.type === 'pong');
    assert.equal(pong.type, 'pong');

    // 6. macOS native tray binary executable check
    if (process.platform === 'darwin') {
      const trayBin = path.join(REPO_ROOT, 'packages/agent-app/dist/SynapseAgentTray');
      assert.ok(fs.existsSync(trayBin), 'SynapseAgentTray binary must exist on macOS');
      fs.accessSync(trayBin, fs.constants.X_OK);
    }

    // 7. Third-party client protocol specification check
    const protocolDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs/CLIENT_PROTOCOL.md'), 'utf-8');
    for (const clientName of ['SiYuan', 'Logseq', 'Notion', 'VS Code']) {
      assert.ok(
        protocolDoc.includes(clientName),
        `docs/CLIENT_PROTOCOL.md must document ${clientName}`
      );
    }
  } finally {
    if (wsClient) await wsClient.close();
    await appServer.close();
    await daemon.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(alphaDir, { recursive: true, force: true });
    fs.rmSync(betaDir, { recursive: true, force: true });
  }
});

test('P4-4: Real Plan, Swarm, and Goal orchestrators E2E via real agent-daemon + TimeMachine rollback', async () => {
  const stateDir = makeTempDir('synapse-p4-orch-state-');
  const wsDir = makeTempDir('synapse-p4-orch-ws-');
  fs.mkdirSync(path.join(wsDir, 'Notes'), { recursive: true });
  const targetNoteAbs = path.join(wsDir, 'Notes', 'ReleasePlan.md');
  const originalContent = '# Release Plan\nBaseline content before Plan Mode.\n';
  fs.writeFileSync(targetNoteAbs, originalContent, 'utf-8');

  const mock = createDeterministicEngineExecutor();
  const daemon = await startAgentDaemon({
    port: 0,
    stateDir,
    disableOsNotify: true,
    disableAutoServices: true,
    engineExecutor: mock.executor,
  });

  let wsClient = null;
  try {
    const reg = await fetchTextJson(`${daemon.url}/v1/workspaces/register`, {
      method: 'POST',
      headers: authHeaders(daemon.token),
      body: JSON.stringify({ basePath: wsDir, name: 'Orchestrator Workspace', kind: 'folder' }),
    });
    assert.equal(reg.status, 200);
    const wsId = reg.json.workspace.id;

    const ticketRes = await fetchTextJson(`${daemon.url}/v1/auth/ws-ticket`, {
      method: 'POST',
      headers: authHeaders(daemon.token),
      body: '{}',
    });
    wsClient = await openWsClient(
      `${daemon.wsUrl}?ticket=${encodeURIComponent(ticketRes.json.ticket)}&workspaceId=${encodeURIComponent(wsId)}`
    );

    // 1. Plan Mode: read-only planning -> plan.ready -> approve-plan -> proposal.created -> resolve(apply) -> TimeMachine rollback
    const planRes = await fetchTextJson(`${daemon.url}/v1/workspaces/${wsId}/chat`, {
      method: 'POST',
      headers: authHeaders(daemon.token),
      body: JSON.stringify({
        prompt: 'Update ReleasePlan.md with Phase 4 checklist',
        mode: 'plan',
        writeProposalMode: true,
      }),
    });
    assert.equal(planRes.status, 200);
    assert.equal(planRes.json.status, 'waiting_plan_approval');
    const planRunId = planRes.json.runId;

    const planReadyEv = await wsClient.waitForEvent(
      (e) => e.type === 'plan.ready' && e.runId === planRunId
    );
    assert.equal(planReadyEv.proposal.status, 'pending_approval');
    assert.equal(
      fs.readFileSync(targetNoteAbs, 'utf-8'),
      originalContent,
      'Target file MUST remain untouched before plan approval'
    );

    const approveRes = await fetchTextJson(
      `${daemon.url}/v1/workspaces/${wsId}/runs/${planRunId}/approve-plan`,
      {
        method: 'POST',
        headers: authHeaders(daemon.token),
        body: JSON.stringify({ decision: { action: 'approve', feedback: 'Approved in P4-4' } }),
      }
    );
    assert.equal(approveRes.status, 200);

    const proposalEv = await wsClient.waitForEvent((e) => e.type === 'proposal.created');
    assert.equal(proposalEv.proposal.targetPath, 'Notes/ReleasePlan.md');
    assert.equal(proposalEv.proposal.status, 'pending');
    await wsClient.waitForEvent((e) => e.type === 'run.completed' && e.runId === planRunId);

    // File must STILL be untouched until user explicitly applies Diff proposal
    assert.equal(
      fs.readFileSync(targetNoteAbs, 'utf-8'),
      originalContent,
      'Target file MUST remain untouched until proposal resolve(apply)'
    );

    const applyRes = await fetchTextJson(
      `${daemon.url}/v1/workspaces/${wsId}/proposals/${proposalEv.proposal.id}/resolve`,
      {
        method: 'POST',
        headers: authHeaders(daemon.token),
        body: JSON.stringify({ action: 'apply' }),
      }
    );
    assert.equal(applyRes.status, 200);
    assert.equal(applyRes.json.proposal.status, 'applied');
    const snapId = applyRes.json.snapshotId;
    assert.ok(snapId, 'Applying proposal must create a TimeMachine snapshot');
    assert.ok(
      fs.readFileSync(targetNoteAbs, 'utf-8').includes('Phase 4 Checklist'),
      'Applying proposal must write updated content to disk'
    );

    const snapsList = await fetchTextJson(`${daemon.url}/v1/workspaces/${wsId}/snapshots`, {
      headers: authHeaders(daemon.token),
    });
    assert.ok(snapsList.json.snapshots.some((s) => s.id === snapId));

    const rollbackRes = await fetchTextJson(
      `${daemon.url}/v1/workspaces/${wsId}/snapshots/${snapId}/rollback`,
      {
        method: 'POST',
        headers: authHeaders(daemon.token),
        body: '{}',
      }
    );
    assert.equal(rollbackRes.status, 200);
    assert.deepEqual(rollbackRes.json.restoredFiles, ['Notes/ReleasePlan.md']);
    assert.equal(
      fs.readFileSync(targetNoteAbs, 'utf-8'),
      originalContent,
      'TimeMachine rollback must restore original file content cleanly'
    );

    // 2. Swarm Mode: parallel worker updates + final synthesis
    const swarmRes = await fetchTextJson(`${daemon.url}/v1/workspaces/${wsId}/chat`, {
      method: 'POST',
      headers: authHeaders(daemon.token),
      body: JSON.stringify({
        prompt: 'Run architecture and security parallel audit',
        mode: 'swarm',
        maxSwarmConcurrency: 2,
      }),
    });
    assert.equal(swarmRes.status, 200);
    const swarmRunId = swarmRes.json.runId;
    const swarmCompleted = await wsClient.waitForEvent(
      (e) => e.type === 'run.completed' && e.runId === swarmRunId
    );

    const swarmUpdates = wsClient.events.filter(
      (e) => e.type === 'swarm.worker_update' && e.runId === swarmRunId
    );
    const distinctWorkers = new Set(swarmUpdates.map((e) => e.update.workerId));
    assert.ok(swarmUpdates.length >= 4, `Expected >=4 swarm.worker_update events, got ${swarmUpdates.length}`);
    assert.ok(distinctWorkers.size >= 2, 'Expected updates from multiple distinct swarm workers');
    assert.equal(swarmCompleted.message.swarmState.status, 'completed');
    assert.ok(swarmCompleted.message.text.includes('PHASE4_SWARM_SYNTHESIS_OK'));

    // 3. Goal Mode: multi-iteration verify loop converging cleanly
    const goalRes = await fetchTextJson(`${daemon.url}/v1/workspaces/${wsId}/chat`, {
      method: 'POST',
      headers: authHeaders(daemon.token),
      body: JSON.stringify({
        prompt: 'Produce verified GoalReport.md with GOAL_PHASE4_VERIFIED marker',
        mode: 'goal',
        maxIterations: 4,
        goalCriteria: [
          {
            id: 'c_exists',
            label: 'GoalReport.md exists',
            kind: 'file_exists',
            targetPath: 'Notes/GoalReport.md',
          },
          {
            id: 'c_marker',
            label: 'Contains convergence marker',
            kind: 'contains_text',
            targetPath: 'Notes/GoalReport.md',
            expected: 'GOAL_PHASE4_VERIFIED',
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
    assert.equal(goalIters.length, 2, 'Expected 2 goal.iteration events before convergence');
    assert.equal(goalIters[0].record.passed, false);
    assert.equal(goalIters[1].record.passed, true);
    assert.equal(goalIters[1].record.converged, true);
    assert.equal(goalCompleted.message.goalState.converged, true);
    assert.ok(
      fs.readFileSync(path.join(wsDir, 'Notes', 'GoalReport.md'), 'utf-8').includes('GOAL_PHASE4_VERIFIED')
    );
  } finally {
    if (wsClient) await wsClient.close();
    await daemon.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('P4-5: Real root main.js (bridge-obsidian thin plugin) <-> real agent-daemon full-stack E2E', async () => {
  const stateDir = makeTempDir('synapse-p4-bridge-state-');
  const vaultDir = makeTempDir('synapse-p4-bridge-vault-');
  fs.writeFileSync(path.join(vaultDir, 'NoteA.md'), '# Note A\nInitial workspace note.\n', 'utf-8');
  fs.writeFileSync(
    path.join(vaultDir, 'NoteB.md'),
    '# Note B\nACTIVE_NOTE_B_MARKER\nSee [[LinkedRef]].\n',
    'utf-8'
  );
  fs.writeFileSync(path.join(vaultDir, 'LinkedRef.md'), '# Linked Reference\nSupporting context.\n', 'utf-8');

  const mock = createDeterministicEngineExecutor();
  const daemon = await startAgentDaemon({
    port: 0,
    stateDir,
    disableOsNotify: true,
    disableAutoServices: true,
    engineExecutor: mock.executor,
  });

  const prevTokenEnv = process.env.SYNAPSE_DAEMON_TOKEN;
  process.env.SYNAPSE_DAEMON_TOKEN = daemon.token;
  p4Notices.length = 0;
  p4OpenedModals.length = 0;

  const SynapseBridgePlugin = loadRootMainPluginClass();
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'manifest.json'), 'utf-8'));
  const app = createFakeObsidianApp(vaultDir);
  const noteA = app.vault.getAbstractFileByPath('NoteA.md');
  app._setActive(noteA, new FakeMarkdownView(noteA, {
    getSelection: () => '',
    getCursor: () => ({ line: 0, ch: 0 }),
    getValue: () => fs.readFileSync(path.join(vaultDir, 'NoteA.md'), 'utf-8'),
  }));

  const plugin = new SynapseBridgePlugin(app, manifest);
  app._plugin = plugin;
  plugin._data = {
    onboardingCompleted: true,
    language: 'en',
    writebackMode: 'off',
    engineMode: 'agy',
    autoCompileMemory: false,
    daemonUrl: daemon.url,
    daemonAutoLaunch: false,
    preferDaemonTransport: true,
  };

  await plugin.onload();
  const view = await plugin.activateChatView();

  try {
    // 1. Thin plugin connects to REAL agent-daemon and registers its vault
    await waitForCondition(
      () => plugin.daemonClient.isConnected(),
      5000,
      25,
      'bridge-obsidian daemonClient connection'
    );
    assert.equal(plugin.daemonClient.isConnected(), true);
    const wsId = plugin.daemonClient.getWorkspaceId();
    assert.ok(wsId, 'Registered workspaceId must be populated');

    const rt = daemon.registry.getRuntimeOrThrow(wsId);
    assert.equal(rt.record.kind, 'obsidian-vault');
    assert.equal(fs.realpathSync(rt.record.basePath), fs.realpathSync(vaultDir));

    const pill = view.containerEl.querySelector('.ag-daemon-pill');
    assert.ok(pill && pill.hasClass('is-connected'), 'ChatView daemon pill should show connected');

    // 2. Active note change sends REAL editor.context_sync to agent-daemon (with PrivacyGuard redaction + 1-hop link)
    const noteB = app.vault.getAbstractFileByPath('NoteB.md');
    app._setActive(
      noteB,
      new FakeMarkdownView(noteB, {
        getSelection: () => 'Inspect secret sk-proj-99887766554433221100abcde',
        getCursor: () => ({ line: 1, ch: 0 }),
        getValue: () => fs.readFileSync(path.join(vaultDir, 'NoteB.md'), 'utf-8'),
      })
    );
    app._emit('workspace', 'active-leaf-change');

    await waitForCondition(
      () => rt.editorContext?.activeFilePath === 'NoteB.md',
      4000,
      30,
      'real editor.context_sync after active-leaf-change'
    );
    assert.equal(rt.editorContext.activeFilePath, 'NoteB.md');
    assert.ok(rt.editorContext.oneHopLinks.includes('LinkedRef.md'));
    assert.equal(
      String(rt.editorContext.selectionText || '').includes('sk-proj-998877665544'),
      false,
      'Secrets must be redacted before editor.context_sync'
    );
    assert.ok(String(rt.editorContext.selectionText || '').includes('[REDACTED_SECRET]'));

    // 3. Send chat prompt through REAL agent-daemon -> streams reply, keeps thinking collapsed, supports per-msg & full session delete
    const activeSlotId = view.activeConvId;
    await view.sendMessage('Summarize the currently active note');

    assert.equal(view.messages.length, 2, 'Expected user + assistant messages in ChatView');
    assert.ok(
      view.messages[1].text.includes('synced NoteB context verified'),
      `Expected reply using real synced NoteB context, got: ${view.messages[1].text}`
    );
    assert.ok(view.messages[1].id, 'Assistant message must retain daemon message id');

    // Verify thinking panel exists and is COLLAPSED by default
    const thinkDetails = view.messagesEl.querySelector('.ag-thinking-details');
    assert.ok(thinkDetails, 'Thinking details panel should be rendered when thinking text streams');
    assert.equal(thinkDetails.open, false, 'Thinking panel MUST stay collapsed by default');
    assert.equal(
      thinkDetails.getAttribute('open'),
      null,
      'Thinking panel MUST NOT carry open attribute by default'
    );

    // Verify daemon persisted the session & messages
    const daemonSessionBefore = rt.getSession(activeSlotId);
    assert.ok(daemonSessionBefore, 'Real daemon must persist the session');
    assert.equal(daemonSessionBefore.messages.length, 2);

    // Per-message delete via assistant bubble delete button -> removes from ChatView AND real daemon
    const deleteBtns = view.messagesEl.querySelectorAll('.ag-msg-head-delete');
    assert.ok(deleteBtns.length >= 2, 'Expected per-message delete buttons on user & assistant cards');
    const deletedMsgId = view.messages[1].id;
    await deleteBtns[deleteBtns.length - 1].click();

    assert.equal(view.messages.length, 1, 'Per-message delete must remove message from ChatView');
    assert.equal(
      view.messages.some((m) => m.id === deletedMsgId),
      false
    );
    await waitForCondition(
      () => {
        const s = rt.getSession(activeSlotId);
        return s && s.messages.length === 1 && !s.messages.some((m) => m.id === deletedMsgId);
      },
      3000,
      25,
      'daemon sync for per-message delete'
    );

    // Full session delete -> removes from ChatView AND real daemon
    await view.deleteConversation(activeSlotId);
    assert.notEqual(view.activeConvId, activeSlotId, 'Active view must switch to a fresh session after delete');
    await waitForCondition(
      () => rt.getSession(activeSlotId) === null,
      3000,
      25,
      'daemon sync for full session delete'
    );

    // 4. Real proposal.created pushed from REAL agent-daemon opens DiffReviewModal, and clicking Apply updates note
    p4OpenedModals.length = 0;
    const proposedText = '# Note B\nUpdated cleanly from real agent-daemon proposal.\n';
    await triggerRealMcpProposal(daemon.url, daemon.token, wsId, {
      targetPath: 'NoteB.md',
      proposedContent: proposedText,
      reason: 'Phase 4 full-stack Diff apply verification',
    });

    await waitForCondition(
      () => p4OpenedModals.length === 1,
      4000,
      25,
      'DiffReviewModal opening on real proposal.created'
    );
    const diffModal = p4OpenedModals[0];
    const applyBtn = diffModal.contentEl.querySelector('button.mod-cta');
    assert.ok(applyBtn, 'DiffReviewModal must render primary Merge/Apply button (.mod-cta)');
    assert.equal(applyBtn.disabled, false);

    await applyBtn.click();

    await waitForCondition(
      () => fs.readFileSync(path.join(vaultDir, 'NoteB.md'), 'utf-8') === proposedText,
      4000,
      25,
      'NoteB.md updated on disk via real DiffReviewModal apply'
    );
    const propsAfter = await fetchTextJson(`${daemon.url}/v1/workspaces/${wsId}/proposals`, {
      headers: authHeaders(daemon.token),
    });
    assert.equal(propsAfter.json.proposals.length, 1);
    assert.equal(propsAfter.json.proposals[0].status, 'applied');

    const snapsAfter = await fetchTextJson(`${daemon.url}/v1/workspaces/${wsId}/snapshots`, {
      headers: authHeaders(daemon.token),
    });
    assert.ok(
      snapsAfter.json.snapshots.length >= 1,
      'Applying proposal via DiffReviewModal must record a TimeMachine snapshot in daemon'
    );
  } finally {
    if (prevTokenEnv === undefined) delete process.env.SYNAPSE_DAEMON_TOKEN;
    else process.env.SYNAPSE_DAEMON_TOKEN = prevTokenEnv;
    plugin.onunload();
    await daemon.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
});

test('P4-6: Slash skills discovery (/skills) & real session compaction (/sessions/:sid/compact)', async () => {
  const stateDir = makeTempDir('synapse-p4-slash-state-');
  const wsDir = makeTempDir('synapse-p4-slash-ws-');

  // Seed a Claude Code custom slash command + workspace SKILL.md
  fs.mkdirSync(path.join(wsDir, '.claude', 'commands'), { recursive: true });
  fs.writeFileSync(
    path.join(wsDir, '.claude', 'commands', 'arch-check.md'),
    '---\nname: Arch Check\ndescription: Audit architecture boundaries\nargument-hint: [module]\n---\nInspect $ARGUMENTS for architecture coupling.\n',
    'utf-8'
  );
  fs.mkdirSync(path.join(wsDir, 'Playbooks', 'release-qa'), { recursive: true });
  fs.writeFileSync(
    path.join(wsDir, 'Playbooks', 'release-qa', 'SKILL.md'),
    '---\nname: release-qa\ndescription: Pre-release quality verification checklist\n---\nVerify builds, tests, and audit cleanliness before tagging.\n',
    'utf-8'
  );

  const daemon = await startAgentDaemon({ host: '127.0.0.1', port: 0, stateDir });
  try {
    const reg = await fetchTextJson(`${daemon.url}/v1/workspaces/register`, {
      method: 'POST',
      headers: authHeaders(daemon.token),
      body: JSON.stringify({ name: 'SlashWs', basePath: wsDir }),
    });
    assert.equal(reg.status, 200);
    const wsId = reg.json.workspace.id;

    // 1. Discover dynamic skills (workflows + .claude/commands + workspace SKILL.md)
    const skillsRes = await fetchTextJson(`${daemon.url}/v1/workspaces/${wsId}/skills`, {
      headers: authHeaders(daemon.token),
    });
    assert.equal(skillsRes.status, 200);
    const cmds = skillsRes.json.skills.map((s) => s.cmd);
    assert.ok(cmds.includes('/wf:daily-review'), `Expected built-in workflow skill, got ${cmds.join(', ')}`);
    assert.ok(cmds.includes('/arch-check'), `Expected .claude/commands/arch-check.md skill, got ${cmds.join(', ')}`);
    assert.ok(cmds.includes('/release-qa'), `Expected workspace SKILL.md skill, got ${cmds.join(', ')}`);

    // 1b. Create custom slash skill via POST /skills and confirm hot-discovery + TimeMachine snapshot
    const createdSkillRes = await fetchTextJson(`${daemon.url}/v1/workspaces/${wsId}/skills`, {
      method: 'POST',
      headers: authHeaders(daemon.token),
      body: JSON.stringify({
        name: 'Weekly Brief',
        description: 'Generate executive weekly brief',
        argumentHint: '[team]',
      }),
    });
    assert.equal(createdSkillRes.status, 200);
    assert.equal(createdSkillRes.json.cmd, '/weekly-brief');
    assert.ok(fs.existsSync(path.join(wsDir, '.claude', 'commands', 'weekly-brief.md')));
    const skillsAfterCreate = await fetchTextJson(`${daemon.url}/v1/workspaces/${wsId}/skills`, {
      headers: authHeaders(daemon.token),
    });
    assert.ok(
      skillsAfterCreate.json.skills.some((s) => s.cmd === '/weekly-brief'),
      'Newly created custom slash command must be immediately discoverable'
    );

    // 2. Real session compaction via /sessions/:sid/compact
    const rt = daemon.registry.getRuntime(wsId);
    const sess = rt.createSession({ title: 'Long Session' });
    rt.saveSession({
      ...sess,
      messages: [
        { id: 'm1', role: 'user', text: 'First architecture question about daemon token security and isolation.' },
        { id: 'm2', role: 'assistant', text: 'Use 0600 token file and strict Origin allowlist.' },
        { id: 'm3', role: 'user', text: 'Second question about Liquid Glass theme palette and vibrancy.' },
        { id: 'm4', role: 'assistant', text: 'Implemented 5 curated dual-mode Liquid Glass palettes.' },
        { id: 'm5', role: 'user', text: 'Latest follow-up on slash commands.' },
        { id: 'm6', role: 'assistant', text: 'Ready to ship categorized slash command palette.' },
      ],
    });

    const compactRes = await fetchTextJson(
      `${daemon.url}/v1/workspaces/${wsId}/sessions/${sess.localId}/compact`,
      {
        method: 'POST',
        headers: authHeaders(daemon.token),
        body: JSON.stringify({ focus: 'keep token security rules', keepLast: 2 }),
      }
    );
    assert.equal(compactRes.status, 200);
    assert.equal(compactRes.json.compacted, true);
    assert.equal(compactRes.json.beforeCount, 6);
    assert.equal(compactRes.json.afterCount, 3);
    assert.ok(compactRes.json.summary.includes('keep token security rules'));
    assert.equal(compactRes.json.session.messages.length, 3);
    assert.equal(compactRes.json.session.messages[2].text, 'Ready to ship categorized slash command palette.');

    // 2b. Rename session via PATCH /sessions/:sid and verify persistence
    const renameRes = await fetchTextJson(
      `${daemon.url}/v1/workspaces/${wsId}/sessions/${sess.localId}`,
      {
        method: 'PATCH',
        headers: authHeaders(daemon.token),
        body: JSON.stringify({ title: 'Renamed Architecture Thread' }),
      }
    );
    assert.equal(renameRes.status, 200);
    assert.equal(renameRes.json.ok, true);
    assert.equal(renameRes.json.session.title, 'Renamed Architecture Thread');
    const fetchedRenamed = await fetchTextJson(
      `${daemon.url}/v1/workspaces/${wsId}/sessions/${sess.localId}`,
      { headers: authHeaders(daemon.token) }
    );
    assert.equal(fetchedRenamed.json.session.title, 'Renamed Architecture Thread');

    // 3. Create new local project / Git repository via POST /v1/workspaces/create
    const projParent = makeTempDir('synapse-p4-newproj-');
    try {
      const createProjRes = await fetchTextJson(`${daemon.url}/v1/workspaces/create`, {
        method: 'POST',
        headers: authHeaders(daemon.token),
        body: JSON.stringify({
          parentDir: projParent,
          name: 'demo-git-repo',
          template: 'code-repo',
          initGit: true,
          description: 'End-to-end created repo',
        }),
      });
      assert.equal(createProjRes.status, 200);
      assert.equal(createProjRes.json.ok, true);
      assert.equal(createProjRes.json.gitInitialized, true);
      assert.equal(createProjRes.json.workspace.name, 'demo-git-repo');
      assert.ok(fs.existsSync(path.join(projParent, 'demo-git-repo', 'README.md')));
      assert.ok(fs.existsSync(path.join(projParent, 'demo-git-repo', '.gitignore')));
      assert.ok(fs.existsSync(path.join(projParent, 'demo-git-repo', 'AGENTS.md')));
      assert.ok(fs.existsSync(path.join(projParent, 'demo-git-repo', '.git')));
    } finally {
      fs.rmSync(projParent, { recursive: true, force: true });
    }
  } finally {
    await daemon.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});
