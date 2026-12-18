import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';

/* ==========================================================================
   Minimal Obsidian + DOM + RFC 6455 WS Harness for @synapse/bridge-obsidian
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

const notices = [];
const openedModals = [];

class FakeNotice {
  constructor(msg) {
    notices.push(String(msg));
  }
}

class FakeModal {
  constructor(app) {
    this.app = app;
    this.contentEl = new FakeElement('div');
    this.contentEl._root = true;
  }
  open() {
    openedModals.push(this);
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

Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { language: 'en-US', clipboard: { async writeText() {} } },
});

const bundlePath = path.resolve('packages/bridge-obsidian/dist/main.js');
const loadedMod = cjsRequire(bundlePath);
const SynapseBridgePlugin = loadedMod.default || loadedMod;
const manifest = JSON.parse(fs.readFileSync(path.resolve('manifest.json'), 'utf-8'));

function createFakeApp(vaultDir) {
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
      if (ent.name.startsWith('.') || ent.name.startsWith('_synapse_bridge') || ent.name.startsWith('_antigravity_bridge')) {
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

/* Minimal RFC 6455 WebSocket Server helper for mock agent-daemon */
function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf-8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function decodeWsFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let pos = offset + 2;
    if (payloadLen === 126) {
      if (pos + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (payloadLen === 127) {
      if (pos + 8 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(pos));
      pos += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + payloadLen > buffer.length) break;
    const mask = masked ? buffer.subarray(pos, pos + 4) : null;
    pos += maskLen;
    const data = Buffer.from(buffer.subarray(pos, pos + payloadLen));
    if (mask) {
      for (let i = 0; i < data.length; i += 1) {
        data[i] ^= mask[i % 4];
      }
    }
    frames.push({ opcode, text: data.toString('utf-8') });
    offset = pos + payloadLen;
  }
  return { frames, remaining: buffer.subarray(offset) };
}

function createMockDaemonServer(expectedToken = 'tok_test_bridge_obsidian_123') {
  const registeredWorkspaces = [];
  const wsClientMessages = [];
  const chatRequests = [];
  const planApprovals = [];
  const proposalResolutions = [];
  const activeSockets = new Set();

  const broadcast = (eventObj) => {
    const frame = encodeWsTextFrame(JSON.stringify(eventObj));
    for (const sock of activeSockets) {
      if (!sock.destroyed) sock.write(frame);
    }
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8');
      const body = raw ? JSON.parse(raw) : {};
      const url = req.url || '/';

      if (url === '/v1/health' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            version: '6.0.0',
            protocolVersion: '1.0',
            pid: process.pid,
            uptimeMs: 1234,
            workspaceCount: registeredWorkspaces.length,
          })
        );
        return;
      }

      if (expectedToken && req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized', code: 'UNAUTHORIZED' }));
        return;
      }

      if (url === '/v1/workspaces/register' && req.method === 'POST') {
        const ws = {
          id: 'ws_obsidian_1',
          name: body.name || 'Vault',
          basePath: body.basePath,
          kind: body.kind || 'obsidian-vault',
          bridgeDir: body.bridgeDir || '_synapse_bridge',
          createdAt: new Date().toISOString(),
          lastActiveAt: new Date().toISOString(),
        };
        registeredWorkspaces.push(ws);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ workspace: ws }));
        return;
      }

      if (url === '/v1/auth/ws-ticket' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ticket: 'wst_once_123',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          })
        );
        return;
      }

      if (url === '/v1/workspaces/ws_obsidian_1/settings' && req.method === 'PUT') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ workspaceId: 'ws_obsidian_1', settings: body.settings || {} }));
        return;
      }

      if (url === '/v1/workspaces/ws_obsidian_1/chat/run' && req.method === 'POST') {
        chatRequests.push(body);
        const runId = `run_${chatRequests.length}`;
        const sessionId = body.sessionId || 'sess_1';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            runId,
            workspaceId: 'ws_obsidian_1',
            sessionId,
            mode: body.mode || 'direct',
            status: body.mode === 'plan' ? 'waiting_plan_approval' : 'running',
          })
        );

        // Emit live WS events shortly after HTTP response
        setTimeout(() => {
          broadcast({
            type: 'run.thinking',
            workspaceId: 'ws_obsidian_1',
            timestamp: new Date().toISOString(),
            runId,
            sessionId,
            thinking: 'Analyzing workspace context...',
          });
          broadcast({
            type: 'run.tool_call',
            workspaceId: 'ws_obsidian_1',
            timestamp: new Date().toISOString(),
            runId,
            sessionId,
            tool: 'read_file',
            summary: 'Architecture.md',
          });

          if (body.mode === 'plan') {
            broadcast({
              type: 'plan.ready',
              workspaceId: 'ws_obsidian_1',
              timestamp: new Date().toISOString(),
              runId,
              sessionId,
              proposal: {
                runId,
                workspaceId: 'ws_obsidian_1',
                goal: body.prompt,
                summary: '2-step safe refactor plan',
                steps: [
                  {
                    id: 'step_1',
                    title: 'Update Architecture.md',
                    description: 'Refine overview section',
                    targetFiles: ['Architecture.md'],
                    operation: 'modify',
                    estimatedRisk: 'low',
                  },
                ],
                affectedFiles: ['Architecture.md'],
                risks: [],
                markdown: '# Plan',
                status: 'pending_approval',
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            });
          } else {
            broadcast({
              type: 'run.delta',
              workspaceId: 'ws_obsidian_1',
              timestamp: new Date().toISOString(),
              runId,
              sessionId,
              delta: 'DAEMON_DIRECT_OK',
              accumulated: 'DAEMON_DIRECT_OK',
            });
            broadcast({
              type: 'run.completed',
              workspaceId: 'ws_obsidian_1',
              timestamp: new Date().toISOString(),
              runId,
              sessionId,
              durationMs: 42,
              message: {
                role: 'assistant',
                text: 'DAEMON_DIRECT_OK',
                thinking: 'Analyzing workspace context...',
                time: new Date().toISOString(),
              },
            });
          }
        }, 25);
        return;
      }

      const approveMatch = url.match(/^\/v1\/workspaces\/ws_obsidian_1\/chat\/runs\/([^/]+)\/approve-plan$/);
      if (approveMatch && req.method === 'POST') {
        const runId = approveMatch[1];
        planApprovals.push({ runId, decision: body.decision });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ runId, status: 'running' }));
        setTimeout(() => {
          broadcast({
            type: 'run.delta',
            workspaceId: 'ws_obsidian_1',
            timestamp: new Date().toISOString(),
            runId,
            sessionId: 'sess_1',
            delta: 'PLAN_APPROVED_AND_EXECUTED',
            accumulated: 'PLAN_APPROVED_AND_EXECUTED',
          });
          broadcast({
            type: 'run.completed',
            workspaceId: 'ws_obsidian_1',
            timestamp: new Date().toISOString(),
            runId,
            sessionId: 'sess_1',
            durationMs: 85,
            message: {
              role: 'assistant',
              text: 'PLAN_APPROVED_AND_EXECUTED',
              time: new Date().toISOString(),
            },
          });
        }, 20);
        return;
      }

      const propMatch = url.match(/^\/v1\/workspaces\/ws_obsidian_1\/proposals\/([^/]+)\/resolve$/);
      if (propMatch && req.method === 'POST') {
        const proposalId = propMatch[1];
        proposalResolutions.push({ proposalId, ...body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            workspaceId: 'ws_obsidian_1',
            proposal: {
              id: proposalId,
              targetPath: 'Architecture.md',
              proposedContent: body.editedContent || '',
              reason: 'Daemon edit',
              agentName: 'Synapse Daemon',
              createdAt: new Date().toISOString(),
              status: body.action === 'apply' ? 'applied' : 'dismissed',
            },
            snapshotId: 'snap_daemon_1',
          })
        );
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found', code: 'NOT_FOUND' }));
    });
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    activeSockets.add(socket);
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const { frames, remaining } = decodeWsFrames(buf);
      buf = remaining;
      for (const f of frames) {
        if (f.opcode === 0x1) {
          try {
            const parsed = JSON.parse(f.text);
            wsClientMessages.push(parsed);
            if (parsed.type === 'ping') {
              socket.write(
                encodeWsTextFrame(
                  JSON.stringify({ type: 'pong', timestamp: new Date().toISOString() })
                )
              );
            }
          } catch {
            // ignore
          }
        }
      }
    });
    socket.on('close', () => activeSockets.delete(socket));
  });

  return {
    server,
    registeredWorkspaces,
    wsClientMessages,
    chatRequests,
    planApprovals,
    proposalResolutions,
    broadcast,
    closeAll() {
      for (const s of activeSockets) s.destroy();
      activeSockets.clear();
      server.closeAllConnections?.();
      server.close();
    },
  };
}

/* ==========================================================================
   Verification Tests
   ========================================================================== */

test('B1: dist/main.js contains synapse-bridge-view, loads cleanly, and passes ObsidianWorkspaceAdapter checks', async () => {
  const bundleCode = fs.readFileSync(bundlePath, 'utf-8');
  assert.ok(
    bundleCode.includes("'synapse-bridge-view'") || bundleCode.includes('"synapse-bridge-view"'),
    'Compiled bundle must retain synapse-bridge-view view type for sync-live.mjs compatibility'
  );

  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-bo-1-'));
  const app = createFakeApp(vault);
  const plugin = new SynapseBridgePlugin(app, manifest);
  app._plugin = plugin;
  plugin._data = { onboardingCompleted: true, language: 'en', writebackMode: 'off' };
  await plugin.onload();

  try {
    assert.ok(plugin.workspaceAdapter, 'ObsidianWorkspaceAdapter initialized');
    assert.ok(plugin.daemonClient, 'SynapseDaemonClient initialized');
    assert.equal(plugin.daemonClient.isConnected(), false);

    // WorkspaceAdapter CRUD + 1-hop links + frontmatter + traversal guard
    await plugin.workspaceAdapter.writeText('Notes/Target.md', '# Target\nLinked destination.');
    await plugin.workspaceAdapter.writeText('Notes/Source.md', '# Source\nSee [[Target]].');
    const links = await plugin.workspaceAdapter.resolveOneHopLinks('Notes/Source.md', 5);
    assert.equal(links.length, 1);
    assert.equal(links[0].path, 'Notes/Target.md');

    await plugin.workspaceAdapter.updateFrontmatter('Notes/Source.md', (fm) => {
      fm.synapse = 'pin';
    });
    assert.equal(await plugin.memoryCompiler.isNotePinned('Notes/Source.md'), true);

    await plugin.workspaceAdapter.writeBinary('Assets/bin.dat', new Uint8Array([1, 2, 3, 4]));
    const readBin = await plugin.workspaceAdapter.readBinary('Assets/bin.dat');
    assert.deepEqual(Array.from(readBin), [1, 2, 3, 4]);

    await assert.rejects(
      () => plugin.workspaceAdapter.readText('../outside.md'),
      /Path traversal denied/
    );

    // EN SettingsTab has zero Chinese character leakage
    plugin._settingTab.display();
    assert.equal(
      /[\u4e00-\u9fff]/.test(plugin._settingTab.containerEl.textContent),
      false,
      'English settings tab must not contain Chinese characters'
    );
  } finally {
    plugin.onunload();
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test('B2: Legacy _antigravity_bridge migration preserves existing _synapse_bridge files without clobbering', async () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-bo-mig-'));
  const legacyDir = path.join(vault, '_antigravity_bridge');
  const currentDir = path.join(vault, '_synapse_bridge');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.mkdirSync(currentDir, { recursive: true });

  // Existing current vault_memory.json must NOT be overwritten
  fs.writeFileSync(
    path.join(currentDir, 'vault_memory.json'),
    JSON.stringify({
      version: 1,
      vaultPath: vault,
      facts: [{ id: 'keep_1', content: 'KEEP_EXISTING_FACT', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' }],
    }),
    'utf-8'
  );
  fs.writeFileSync(
    path.join(legacyDir, 'vault_memory.json'),
    JSON.stringify({
      version: 1,
      vaultPath: vault,
      facts: [{ id: 'old_1', content: 'OLD_FACT_DO_NOT_CLOBBER', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z' }],
    }),
    'utf-8'
  );
  // Missing vault_history.json in _synapse_bridge SHOULD migrate cleanly from _antigravity_bridge
  fs.writeFileSync(
    path.join(legacyDir, 'vault_history.json'),
    JSON.stringify({
      version: 1,
      vaultPath: vault,
      sessions: [
        {
          localId: 'legacy_sess_1',
          vaultPath: vault,
          title: 'Legacy Migrated Chat',
          botId: 'default',
          engineMode: 'agy',
          sessionId: null,
          sessionSource: null,
          brainDir: null,
          artifacts: [],
          messages: [{ role: 'user', text: 'Hello legacy vault' }],
          updatedAt: '2026-11-15T10:00:00Z',
        },
      ],
    }),
    'utf-8'
  );

  const app = createFakeApp(vault);
  const plugin = new SynapseBridgePlugin(app, manifest);
  app._plugin = plugin;
  plugin._data = { onboardingCompleted: true, writebackMode: 'off', apiKey: 'sk-keep-my-secret' };
  await plugin.onload();

  try {
    assert.equal(plugin.settings.apiKey, 'sk-keep-my-secret');
    const facts = plugin.vaultIsolation.listMemoryFacts();
    assert.equal(facts.length, 1);
    assert.equal(facts[0].content, 'KEEP_EXISTING_FACT');

    const history = plugin.vaultIsolation.listArchivedSessions();
    assert.equal(history.length, 1);
    assert.equal(history[0].localId, 'legacy_sess_1');
  } finally {
    plugin.onunload();
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test('B3: Offline fallback executes locally via @synapse/agent-core without losing composer draft or queue', async () => {
  const localApiServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'OFFLINE_CORE_FALLBACK_OK' } }] }));
  });
  await new Promise((r) => localApiServer.listen(0, '127.0.0.1', r));

  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-bo-off-'));
  const app = createFakeApp(vault);
  const plugin = new SynapseBridgePlugin(app, manifest);
  app._plugin = plugin;
  plugin._data = {
    onboardingCompleted: true,
    writebackMode: 'off',
    engineMode: 'api',
    apiBaseUrl: `http://127.0.0.1:${localApiServer.address().port}/v1`,
    daemonUrl: 'http://127.0.0.1:1', // Unreachable daemon port
    daemonAutoLaunch: false,
    preferDaemonTransport: true,
  };
  await plugin.onload();
  const view = await plugin.activateChatView();

  try {
    // Wait briefly for unreachable probe to finish cleanly
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(plugin.daemonClient.isConnected(), false);

    view.inputEl.value = 'Keep my draft intact';
    let reply = '';
    await view.sendMessage('Offline check', { onComplete: (txt) => (reply = txt) });
    assert.equal(reply, 'OFFLINE_CORE_FALLBACK_OK');
    assert.equal(view.inputEl.value, 'Keep my draft intact');
  } finally {
    plugin.onunload();
    localApiServer.close();
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test('B4: Live mock agent-daemon HTTP + WS integration (register, editor.context_sync, Plan approval, proposal.created -> DiffModal)', async () => {
  const token = 'tok_mock_daemon_secret_987';
  const mockDaemon = createMockDaemonServer(token);
  await new Promise((r) => mockDaemon.server.listen(0, '127.0.0.1', r));
  const port = mockDaemon.server.address().port;

  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-bo-ws-'));
  const prevTokenEnv = process.env.SYNAPSE_DAEMON_TOKEN;
  process.env.SYNAPSE_DAEMON_TOKEN = token;

  fs.writeFileSync(
    path.join(vault, 'Architecture.md'),
    '# Architecture\nSee [[SubDesign]]. Key sk-proj-1234567890abcdefghijklmno\n',
    'utf-8'
  );
  fs.writeFileSync(path.join(vault, 'SubDesign.md'), '# SubDesign\nDetails.\n', 'utf-8');

  const app = createFakeApp(vault);
  const archFile = app.vault.getAbstractFileByPath('Architecture.md');
  const fakeEditor = {
    getSelection: () => 'Check key sk-proj-1234567890abcdefghijklmno',
    getCursor: () => ({ line: 1, ch: 0 }),
    getValue: () => fs.readFileSync(path.join(vault, 'Architecture.md'), 'utf-8'),
  };
  app._setActive(archFile, new FakeMarkdownView(archFile, fakeEditor));

  const plugin = new SynapseBridgePlugin(app, manifest);
  app._plugin = plugin;
  plugin._data = {
    onboardingCompleted: true,
    language: 'en',
    writebackMode: 'off',
    engineMode: 'agy',
    daemonUrl: `http://127.0.0.1:${port}`,
    daemonAutoLaunch: false,
    preferDaemonTransport: true,
  };
  await plugin.onload();
  const view = await plugin.activateChatView();

  try {
    // Wait for non-blocking daemon connection from onload()
    for (let i = 0; i < 40 && !plugin.daemonClient.isConnected(); i += 1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(plugin.daemonClient.isConnected(), true);
    assert.equal(mockDaemon.registeredWorkspaces.length >= 1, true);
    assert.equal(mockDaemon.registeredWorkspaces[0].kind, 'obsidian-vault');

    // Verify UI status pill & run mode selector reflect connected state
    const pill = view.containerEl.querySelector('.ag-daemon-pill');
    assert.ok(pill && pill.hasClass('is-connected'));

    // Verify editor.context_sync pushed sanitized selection & 1-hop wikilink
    plugin.syncActiveEditorContext();
    for (let i = 0; i < 30 && !mockDaemon.wsClientMessages.some((m) => m.type === 'editor.context_sync'); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const ctxFrames = mockDaemon.wsClientMessages.filter((m) => m.type === 'editor.context_sync');
    assert.ok(ctxFrames.length >= 1, 'Expected editor.context_sync frame over WS');
    const latestCtx = ctxFrames[ctxFrames.length - 1].context;
    assert.equal(latestCtx.activeFilePath, 'Architecture.md');
    assert.ok(latestCtx.oneHopLinks.includes('SubDesign.md'));
    assert.ok(!String(latestCtx.selectionText || '').includes('sk-proj-1234567890'));
    assert.ok(String(latestCtx.selectionText || '').includes('[REDACTED_SECRET]'));

    // Verify Plan mode -> plan.ready renders inline approval card -> clicking Approve completes run
    const sendPromise = view.sendMessage('/plan Refactor architecture overview');
    for (let i = 0; i < 50 && !view.messagesEl.querySelector('.ag-plan-approve-btn'); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const approveBtn = view.messagesEl.querySelector('.ag-plan-approve-btn');
    assert.ok(approveBtn, 'Inline plan approval button should appear on plan.ready');
    await approveBtn.click();
    await sendPromise;

    assert.equal(mockDaemon.chatRequests[0].mode, 'plan');
    assert.equal(mockDaemon.planApprovals.length, 1);
    assert.equal(mockDaemon.planApprovals[0].decision.action, 'approve');
    assert.equal(view.messages[view.messages.length - 1].text, 'PLAN_APPROVED_AND_EXECUTED');

    // Verify WS proposal.created -> opens Obsidian DiffReviewModal -> Apply calls resolveProposal
    openedModals.length = 0;
    mockDaemon.broadcast({
      type: 'proposal.created',
      workspaceId: 'ws_obsidian_1',
      timestamp: new Date().toISOString(),
      proposal: {
        id: 'prop_daemon_42',
        targetPath: 'Architecture.md',
        proposedContent: '# Architecture v2\nUpdated by Daemon.\n',
        reason: 'Apply refactored structure',
        agentName: 'Synapse Daemon',
        createdAt: new Date().toISOString(),
        status: 'pending',
      },
    });
    for (let i = 0; i < 40 && openedModals.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(openedModals.length, 1, 'proposal.created must open Obsidian DiffReviewModal');
    await openedModals[0].opts.onApply();
    assert.equal(mockDaemon.proposalResolutions.length, 1);
    assert.equal(mockDaemon.proposalResolutions[0].proposalId, 'prop_daemon_42');
    assert.equal(mockDaemon.proposalResolutions[0].action, 'apply');
  } finally {
    if (prevTokenEnv === undefined) delete process.env.SYNAPSE_DAEMON_TOKEN;
    else process.env.SYNAPSE_DAEMON_TOKEN = prevTokenEnv;
    plugin.onunload();
    mockDaemon.closeAll();
    fs.rmSync(vault, { recursive: true, force: true });
  }
});

test('B5: Swarm/Goal WS updates render live panels and WS drop triggers reconnect without losing drafts or queue', async () => {
  const token = 'tok_mock_daemon_b5';
  const mockDaemon = createMockDaemonServer(token);
  await new Promise((r) => mockDaemon.server.listen(0, '127.0.0.1', r));
  const port = mockDaemon.server.address().port;

  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-bo-b5-'));
  const prevTokenEnv = process.env.SYNAPSE_DAEMON_TOKEN;
  process.env.SYNAPSE_DAEMON_TOKEN = token;

  const app = createFakeApp(vault);
  const plugin = new SynapseBridgePlugin(app, manifest);
  app._plugin = plugin;
  plugin._data = {
    onboardingCompleted: true,
    language: 'en',
    writebackMode: 'off',
    engineMode: 'agy',
    daemonUrl: `http://127.0.0.1:${port}`,
    daemonAutoLaunch: false,
    preferDaemonTransport: true,
  };
  await plugin.onload();
  const view = await plugin.activateChatView();

  try {
    for (let i = 0; i < 40 && !plugin.daemonClient.isConnected(); i += 1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(plugin.daemonClient.isConnected(), true);

    // Trigger a Plan run so live card stays open while we stream swarm & goal events
    const runPromise = view.sendMessage('/plan Multi-mode orchestration test');
    for (let i = 0; i < 40 && !view.messagesEl.querySelector('.ag-plan-approve-btn'); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }

    mockDaemon.broadcast({
      type: 'swarm.worker_update',
      workspaceId: 'ws_obsidian_1',
      timestamp: new Date().toISOString(),
      runId: 'run_1',
      sessionId: 'sess_1',
      update: {
        runId: 'run_1',
        workspaceId: 'ws_obsidian_1',
        workerId: 'worker_a',
        role: 'Docs Reviewer',
        objective: 'Inspect README',
        writeFiles: ['README.md'],
        status: 'running',
        progress: 'Scanning headings',
      },
    });
    mockDaemon.broadcast({
      type: 'goal.iteration',
      workspaceId: 'ws_obsidian_1',
      timestamp: new Date().toISOString(),
      runId: 'run_1',
      sessionId: 'sess_1',
      record: {
        runId: 'run_1',
        workspaceId: 'ws_obsidian_1',
        iteration: 1,
        maxIterations: 3,
        planSummary: 'Verify documentation links',
        modifiedFiles: ['README.md'],
        checks: [{ criterionId: 'c1', label: 'Links valid', passed: true, detail: 'ok' }],
        passed: true,
        remainingDefects: [],
        converged: true,
        timestamp: new Date().toISOString(),
      },
    });

    for (let i = 0; i < 40 && !view.messagesEl.querySelector('.ag-goal-panel'); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(view.messagesEl.querySelector('.ag-swarm-panel'), 'Swarm worker panel rendered');
    assert.ok(view.messagesEl.querySelector('.ag-goal-panel'), 'Goal loop panel rendered');

    // Approve to complete cleanly
    await view.messagesEl.querySelector('.ag-plan-approve-btn').click();
    await runPromise;

    // Preserve draft & queue across unexpected daemon socket drop
    view.inputEl.value = 'Unsent important draft';
    view.enqueuePrompt('Queued follow-up item');
    assert.equal(view.getQueuedPrompts().length, 1);

    mockDaemon.closeAll();
    for (let i = 0; i < 40 && plugin.daemonClient.getState() === 'connected'; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(
      plugin.daemonClient.getState() === 'reconnecting' ||
        plugin.daemonClient.getState() === 'disconnected'
    );
    assert.equal(view.inputEl.value, 'Unsent important draft');
    assert.equal(view.getQueuedPrompts().length, 1);
  } finally {
    if (prevTokenEnv === undefined) delete process.env.SYNAPSE_DAEMON_TOKEN;
    else process.env.SYNAPSE_DAEMON_TOKEN = prevTokenEnv;
    plugin.onunload();
    mockDaemon.closeAll();
    fs.rmSync(vault, { recursive: true, force: true });
  }
});
