import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import type { FleetRun, WorkspaceRecord } from '@synapse/shared-protocol';
import { encodeQrMatrix } from './qr-svg';

export const DEFAULT_MOBILE_REMOTE_PORT = 47839;
const MAX_PORT_TRIES = 12;

export interface MobileLanUrlEntry {
  label: string;
  host: string;
  url: string;
  isTailscale: boolean;
}

export interface MobileRemoteStatus {
  enabled: boolean;
  port: number;
  pin: string;
  token: string;
  primaryUrl: string;
  urls: MobileLanUrlEntry[];
  connectedClients: number;
  lastCommandAt: string;
  qrMatrix: boolean[][];
}

export interface MobilePendingApproval {
  id: string;
  kind: 'blueprint' | 'mailbox' | 'vault';
  workspaceId: string;
  workspaceName: string;
  runId?: string;
  runTitle?: string;
  title: string;
  detail: string;
  options?: string[];
  createdAt: string;
}

export interface MobileRemoteHostAdapter {
  listWorkspaces(): WorkspaceRecord[];
  listFleetRuns(workspaceId: string): FleetRun[];
  getFleetRun(workspaceId: string, runId: string): FleetRun | null;
  getWorkerTerminal(
    workspaceId: string,
    runId: string,
    workerId: string
  ): { output: string; status: string } | null;
  sendWorkerSteer(
    workspaceId: string,
    runId: string,
    workerId: string,
    message: string,
    interrupt?: boolean
  ): Promise<unknown>;
  replyMailbox(
    workspaceId: string,
    runId: string,
    messageId: string,
    answer: string
  ): Promise<unknown>;
  confirmBlueprint(
    workspaceId: string,
    runId: string,
    approve: boolean
  ): Promise<unknown>;
  listPendingVaultApprovals(): Array<{
    requestId: string;
    domain: string;
    reason?: string;
    entryLabel?: string;
    createdAt?: string;
  }>;
  resolveVaultApproval(requestId: string, decision: 'allow' | 'deny'): Promise<unknown>;
  startWorkspaceChat(workspaceId: string, prompt: string): Promise<{ runId: string; sessionId: string }>;
}

function timingSafeEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function discoverLanAddresses(): Array<{ label: string; host: string; isTailscale: boolean; priority: number }> {
  const ifaces = os.networkInterfaces();
  const results: Array<{ label: string; host: string; isTailscale: boolean; priority: number }> = [];
  const seen = new Set<string>();

  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const ip = info.address;
      if (!ip || ip.startsWith('169.254.') || seen.has(ip)) continue;
      seen.add(ip);
      const isTailscale = ip.startsWith('100.') && /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip);
      const isPrivateLan =
        ip.startsWith('192.168.') ||
        ip.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
      let priority = 50;
      let label = name;
      if (isTailscale) {
        priority = 20;
        label = `Tailscale (${name})`;
      } else if (name === 'en0' && isPrivateLan) {
        priority = 10;
        label = 'Wi-Fi (en0)';
      } else if (isPrivateLan) {
        priority = 15;
        label = `LAN (${name})`;
      }
      results.push({ label, host: ip, isTailscale, priority });
    }
  }

  results.sort((a, b) => a.priority - b.priority || a.host.localeCompare(b.host));
  if (results.length === 0) {
    results.push({ label: 'Localhost', host: '127.0.0.1', isTailscale: false, priority: 99 });
  }
  return results;
}

function writeJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readJsonBody<T>(req: http.IncomingMessage, maxBytes = 1024 * 1024): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({} as T);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as T);
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function buildMobileIconSvg(): string {
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">',
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">',
    '<stop offset="0%" stop-color="#061622"/><stop offset="100%" stop-color="#0c2d42"/>',
    '</linearGradient></defs>',
    '<rect width="128" height="128" rx="28" fill="url(#g)"/>',
    '<circle cx="64" cy="64" r="40" fill="none" stroke="#22d3ee" stroke-opacity="0.32" stroke-width="2"/>',
    '<circle cx="64" cy="64" r="24" fill="none" stroke="#67e8f9" stroke-opacity="0.58" stroke-width="2"/>',
    '<path d="M36 78 C52 72, 62 48, 72 34 C72 52, 82 66, 94 74 C76 76, 56 84, 36 78 Z" fill="#22d3ee"/>',
    '</svg>',
  ].join('');
}

function buildMobileManifestJson(): string {
  return JSON.stringify({
    name: 'VeloSwarm Remote',
    short_name: 'VeloSwarm',
    description: 'Deep-Sea Mobile Remote Console for VeloSwarm Multi-Agent Workstation',
    start_url: '/mobile',
    display: 'standalone',
    background_color: '#040c14',
    theme_color: '#061522',
    icons: [
      {
        src: '/mobile/icon.svg',
        sizes: 'any',
        type: 'image/svg+xml',
        purpose: 'any maskable',
      },
    ],
  });
}

/**
 * Self-contained Mobile Remote PWA page (pure DOM API — strict safe DOM construction, zero UI Emoji).
 */
function buildMobileHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover, maximum-scale=1.0" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <meta name="theme-color" content="#061522" />
  <link rel="manifest" href="/mobile/manifest.json" />
  <link rel="icon" type="image/svg+xml" href="/mobile/icon.svg" />
  <title>VeloSwarm Remote</title>
  <style>
    :root {
      --bg: #040c14;
      --bg-card: rgba(9, 25, 38, 0.86);
      --bg-elev: rgba(13, 34, 52, 0.92);
      --border: rgba(103, 232, 249, 0.16);
      --border-strong: rgba(103, 232, 249, 0.34);
      --text: #e6f4f8;
      --muted: #8ab0c0;
      --accent: #06b6d4;
      --accent-soft: rgba(6, 182, 212, 0.18);
      --ok: #34d399;
      --warn: #fbbf24;
      --danger: #f87171;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body {
      margin: 0; padding: 0; min-height: 100%;
      background:
        radial-gradient(60% 42% at 50% 102%, rgba(67, 123, 136, 0.34), transparent 72%),
        radial-gradient(48% 36% at 12% 8%, rgba(14, 165, 233, 0.16), transparent 68%),
        linear-gradient(170deg, #040c14 0%, #071926 54%, #040b12 100%);
      color: var(--text);
      font-family: var(--sans);
      font-size: 14px;
      line-height: 1.48;
      overscroll-behavior-y: contain;
    }
    .shell {
      max-width: 640px; margin: 0 auto;
      min-height: 100dvh; display: flex; flex-direction: column;
      padding: env(safe-area-inset-top) 14px calc(76px + env(safe-area-inset-bottom)) 14px;
    }
    .topbar {
      display: flex; align-items: center; justify-content: space-between;
      padding: 14px 4px 12px; gap: 10px; position: sticky; top: 0; z-index: 20;
      backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px);
      background: rgba(4, 12, 20, 0.72);
      border-bottom: 1px solid rgba(103, 232, 249, 0.1);
      margin: 0 -14px 12px; padding-left: 16px; padding-right: 16px;
    }
    .brand { display: flex; align-items: center; gap: 9px; font-weight: 700; letter-spacing: 0.01em; font-size: 15px; }
    .sonar-dot {
      width: 9px; height: 9px; border-radius: 50%; background: var(--ok);
      box-shadow: 0 0 0 0 rgba(52, 211, 153, 0.65);
      animation: sonar 2.4s infinite ease-out;
    }
    .sonar-dot.off { background: var(--warn); animation: none; box-shadow: none; }
    @keyframes sonar {
      0% { box-shadow: 0 0 0 0 rgba(52, 211, 153, 0.58); }
      70% { box-shadow: 0 0 0 11px rgba(52, 211, 153, 0); }
      100% { box-shadow: 0 0 0 0 rgba(52, 211, 153, 0); }
    }
    .ws-select {
      background: var(--bg-elev); color: var(--text); border: 1px solid var(--border);
      border-radius: 10px; padding: 6px 10px; font-size: 12.5px; max-width: 170px;
    }
    .card {
      background: var(--bg-card); border: 1px solid var(--border);
      border-radius: 16px; padding: 14px; margin-bottom: 12px;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.28);
    }
    .card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
    .card-title { font-weight: 600; font-size: 14.5px; color: var(--text); }
    .pill {
      display: inline-flex; align-items: center; gap: 5px;
      font-size: 11px; font-weight: 600; padding: 3px 8px; border-radius: 999px;
      background: var(--accent-soft); color: #67e8f9; border: 1px solid rgba(103, 232, 249, 0.22);
    }
    .pill.ok { background: rgba(52, 211, 153, 0.16); color: #6ee7b7; border-color: rgba(52, 211, 153, 0.28); }
    .pill.warn { background: rgba(251, 191, 36, 0.16); color: #fde68a; border-color: rgba(251, 191, 36, 0.3); }
    .pill.err { background: rgba(248, 113, 113, 0.16); color: #fca5a5; border-color: rgba(248, 113, 113, 0.3); }
    .muted { color: var(--muted); font-size: 12.5px; }
    .worker-row {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      padding: 10px 11px; border-radius: 12px; margin-top: 8px;
      background: rgba(5, 16, 26, 0.65); border: 1px solid rgba(103, 232, 249, 0.1);
      cursor: pointer;
    }
    .worker-row:active { transform: scale(0.99); border-color: var(--border-strong); }
    .worker-meta { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
    .worker-name { font-weight: 600; font-size: 13.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .worker-sub { font-size: 11.5px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .btn {
      appearance: none; border: 1px solid var(--border); background: var(--bg-elev);
      color: var(--text); border-radius: 11px; padding: 9px 13px;
      font-size: 13px; font-weight: 600; cursor: pointer;
    }
    .btn.primary {
      background: linear-gradient(135deg, #0891b2, #06b6d4); border-color: rgba(165, 243, 252, 0.45);
      color: #03151e;
    }
    .btn.danger { background: rgba(248, 113, 113, 0.16); border-color: rgba(248, 113, 113, 0.38); color: #fecaca; }
    .btn.sm { padding: 6px 10px; font-size: 12px; border-radius: 9px; }
    .btn:disabled { opacity: 0.48; }
    .btn-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
    textarea, input[type="text"], input[type="password"] {
      width: 100%; background: rgba(4, 13, 21, 0.85); color: var(--text);
      border: 1px solid var(--border); border-radius: 12px; padding: 11px 12px;
      font: 14px/1.45 var(--sans); resize: vertical;
    }
    textarea:focus, input:focus { outline: none; border-color: var(--accent); }
    .term-box {
      font-family: var(--mono); font-size: 11.5px; line-height: 1.45;
      background: rgba(2, 8, 14, 0.9); border: 1px solid rgba(103, 232, 249, 0.14);
      border-radius: 12px; padding: 10px; max-height: 280px; overflow: auto;
      white-space: pre-wrap; word-break: break-word; color: #bae6fd; margin-top: 8px;
    }
    .voice-btn {
      width: 100%; padding: 13px; border-radius: 14px; font-size: 14px; font-weight: 700;
      border: 1px solid rgba(103, 232, 249, 0.36);
      background: radial-gradient(circle at 50% 0%, rgba(6, 182, 212, 0.28), rgba(7, 25, 38, 0.92));
      color: #a5f3fc; margin-top: 10px; cursor: pointer;
    }
    .voice-btn.recording {
      background: radial-gradient(circle at 50% 0%, rgba(248, 113, 113, 0.34), rgba(38, 12, 18, 0.92));
      border-color: rgba(248, 113, 113, 0.65); color: #fecaca;
    }
    .bottom-nav {
      position: fixed; left: 0; right: 0; bottom: 0; z-index: 30;
      display: flex; justify-content: center;
      padding: 8px 14px calc(10px + env(safe-area-inset-bottom));
      background: rgba(4, 12, 20, 0.88);
      backdrop-filter: blur(20px); -webkit-backdrop-filter: blur(20px);
      border-top: 1px solid rgba(103, 232, 249, 0.14);
    }
    .bottom-nav-inner { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; width: 100%; max-width: 612px; }
    .nav-btn {
      appearance: none; border: 1px solid transparent; background: transparent; color: var(--muted);
      border-radius: 12px; padding: 9px 6px; font-size: 12.5px; font-weight: 600;
      display: flex; align-items: center; justify-content: center; gap: 6px; cursor: pointer;
    }
    .nav-btn.active { background: var(--accent-soft); border-color: rgba(103, 232, 249, 0.28); color: #e0f9ff; }
    .badge {
      min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px;
      background: var(--warn); color: #1c1303; font-size: 11px; font-weight: 700;
      display: inline-flex; align-items: center; justify-content: center;
    }
    .toast {
      position: fixed; top: calc(62px + env(safe-area-inset-top)); left: 50%; transform: translateX(-50%);
      background: rgba(7, 26, 40, 0.96); border: 1px solid var(--border-strong); color: var(--text);
      padding: 8px 14px; border-radius: 999px; font-size: 12.5px; z-index: 50;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4); display: none;
    }
    .draft-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; }
  </style>
</head>
<body>
  <div id="root" class="shell"></div>
  <div id="toast" class="toast"></div>
  <script>
    (function () {
      const TOKEN_KEY = 'veloswarm_remote_token';
      const DRAFT_KEY = 'veloswarm_remote_draft_v1';
      const DRAFT_HIST_KEY = 'veloswarm_remote_draft_hist_v1';

      function readInitialToken() {
        try {
          const sp = new URLSearchParams(location.search);
          const urlTok = sp.get('token');
          if (urlTok) {
            localStorage.setItem(TOKEN_KEY, urlTok);
            history.replaceState({}, document.title, location.pathname);
            return urlTok;
          }
          return localStorage.getItem(TOKEN_KEY) || '';
        } catch (_) { return ''; }
      }

      const state = {
        token: readInitialToken(),
        authed: false,
        connected: false,
        tab: 'fleet',
        workspaces: [],
        activeWorkspaceId: '',
        runs: [],
        approvals: [],
        selectedWorker: null,
        workerDetail: null,
        draft: '',
        draftHistory: [],
        recording: false,
        targetMode: 'chat',
        pinInput: '',
      };

      try {
        state.draft = localStorage.getItem(DRAFT_KEY) || '';
        const h = JSON.parse(localStorage.getItem(DRAFT_HIST_KEY) || '[]');
        if (Array.isArray(h)) state.draftHistory = h.slice(0, 8);
      } catch (_) {}

      function saveDraft(val) {
        state.draft = val;
        try { localStorage.setItem(DRAFT_KEY, val); } catch (_) {}
      }
      function pushDraftHistory(val) {
        const t = String(val || '').trim();
        if (!t) return;
        state.draftHistory = [t, ...state.draftHistory.filter((x) => x !== t)].slice(0, 8);
        try { localStorage.setItem(DRAFT_HIST_KEY, JSON.stringify(state.draftHistory)); } catch (_) {}
      }

      let toastTimer = null;
      function showToast(msg) {
        const el = document.getElementById('toast');
        if (!el) return;
        el.textContent = msg;
        el.style.display = 'block';
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { el.style.display = 'none'; }, 2400);
      }

      function h(tag, props, ...children) {
        const node = document.createElement(tag);
        if (props) {
          for (const [k, v] of Object.entries(props)) {
            if (v === undefined || v === null) continue;
            if (k === 'className') node.className = v;
            else if (k === 'text') node.textContent = String(v);
            else if (k === 'on') {
              for (const [ev, fn] of Object.entries(v)) node.addEventListener(ev, fn);
            } else if (k === 'value') node.value = v;
            else node.setAttribute(k, String(v));
          }
        }
        for (const c of children) {
          if (c === null || c === undefined || c === false) continue;
          node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
        }
        return node;
      }

      async function api(path, opts) {
        const headers = Object.assign({ 'Content-Type': 'application/json' }, (opts && opts.headers) || {});
        if (state.token) headers['Authorization'] = 'Bearer ' + state.token;
        const res = await fetch(path, Object.assign({}, opts || {}, { headers }));
        const data = await res.json().catch(() => ({}));
        if (res.status === 401) {
          state.authed = false;
          state.connected = false;
          render();
          throw new Error('需要重新扫码或输入 6 位配对码');
        }
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
      }

      let sse = null;
      function connectEvents() {
        if (sse) { try { sse.close(); } catch (_) {} sse = null; }
        if (!state.token) return;
        try {
          sse = new EventSource('/mobile/api/events?token=' + encodeURIComponent(state.token));
          sse.onopen = () => { state.connected = true; renderTopOnly(); };
          sse.onmessage = () => { void refreshState(); };
          sse.onerror = () => { state.connected = false; renderTopOnly(); };
        } catch (_) {}
      }

      async function refreshState() {
        if (!state.token) { render(); return; }
        try {
          const qs = state.activeWorkspaceId ? ('?workspaceId=' + encodeURIComponent(state.activeWorkspaceId)) : '';
          const data = await api('/mobile/api/state' + qs);
          state.authed = true;
          state.connected = true;
          state.workspaces = data.workspaces || [];
          state.activeWorkspaceId = data.activeWorkspaceId || (state.workspaces[0] && state.workspaces[0].id) || '';
          state.runs = data.runs || [];
          state.approvals = data.approvals || [];
          if (state.selectedWorker) {
            void loadWorkerDetail(state.selectedWorker.runId, state.selectedWorker.workerId, true);
          }
          render();
        } catch (err) {
          showToast(err && err.message ? err.message : '连接失败');
        }
      }

      async function loadWorkerDetail(runId, workerId, silent) {
        try {
          const qs = new URLSearchParams({
            workspaceId: state.activeWorkspaceId,
            runId,
            workerId,
          });
          const data = await api('/mobile/api/worker?' + qs.toString());
          state.selectedWorker = { runId, workerId };
          state.workerDetail = data;
          if (!silent) render();
        } catch (err) {
          if (!silent) showToast(err.message || '加载失败');
        }
      }

      async function pairWithPin() {
        const pin = String(state.pinInput || '').trim();
        if (!pin) return;
        try {
          const res = await fetch('/mobile/api/pair', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.token) {
            showToast(data.error || '配对码错误');
            return;
          }
          state.token = data.token;
          try { localStorage.setItem(TOKEN_KEY, data.token); } catch (_) {}
          connectEvents();
          await refreshState();
          showToast('配对成功');
        } catch (_) {
          showToast('网络异常，请检查局域网连接');
        }
      }

      let recognition = null;
      function toggleVoice() {
        const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SR) {
          showToast('当前浏览器不支持原生语音识别，可直接键盘听写');
          return;
        }
        if (state.recording && recognition) {
          try { recognition.stop(); } catch (_) {}
          state.recording = false;
          render();
          return;
        }
        const rec = new SR();
        rec.lang = 'zh-CN';
        rec.interimResults = true;
        rec.continuous = false;
        const baseDraft = state.draft ? (state.draft.trimEnd() + ' ') : '';
        rec.onresult = (ev) => {
          let transcript = '';
          for (let i = 0; i < ev.results.length; i += 1) {
            transcript += ev.results[i][0].transcript;
          }
          saveDraft(baseDraft + transcript);
          const ta = document.getElementById('cmd-textarea');
          if (ta) ta.value = state.draft;
        };
        rec.onerror = () => {
          state.recording = false;
          showToast('语音转写中断，已保留现有草稿');
          render();
        };
        rec.onend = () => {
          state.recording = false;
          render();
        };
        recognition = rec;
        state.recording = true;
        render();
        try { rec.start(); } catch (_) { state.recording = false; render(); }
      }

      async function sendCommand() {
        const msg = String(state.draft || '').trim();
        if (!msg) return;
        pushDraftHistory(msg);
        try {
          const payload = {
            workspaceId: state.activeWorkspaceId,
            message: msg,
          };
          if (state.targetMode === 'worker' && state.selectedWorker) {
            payload.runId = state.selectedWorker.runId;
            payload.workerId = state.selectedWorker.workerId;
          }
          await api('/mobile/api/steer', {
            method: 'POST',
            body: JSON.stringify(payload),
          });
          saveDraft('');
          showToast('指令已下发至桌面 VeloSwarm');
          await refreshState();
        } catch (err) {
          showToast('发送失败，草稿已自动保留: ' + (err.message || ''));
        }
      }

      async function resolveApproval(item, decision, answer) {
        try {
          await api('/mobile/api/approve', {
            method: 'POST',
            body: JSON.stringify({
              kind: item.kind,
              workspaceId: item.workspaceId,
              runId: item.runId,
              id: item.id,
              decision,
              answer,
            }),
          });
          showToast('已同步处理到桌面端');
          await refreshState();
        } catch (err) {
          showToast('处理失败: ' + (err.message || ''));
        }
      }

      function statusClass(st) {
        if (st === 'completed') return 'pill ok';
        if (st === 'failed' || st === 'error') return 'pill err';
        if (st === 'awaiting_confirm' || st === 'waiting_user' || st === 'blocked') return 'pill warn';
        return 'pill';
      }

      function renderTopOnly() {
        const dot = document.getElementById('sonar-dot');
        if (dot) dot.className = 'sonar-dot' + (state.connected ? '' : ' off');
      }

      function renderAuthView(root) {
        root.appendChild(
          h('div', { className: 'card', style: 'margin-top:40px' },
            h('div', { className: 'card-head' },
              h('div', { className: 'card-title', text: 'VeloSwarm 手机遥控配对' }),
              h('span', { className: 'pill', text: '局域网直连' })
            ),
            h('p', { className: 'muted', text: '使用手机扫描桌面端 VeloSwarm 顶部「手机遥控」二维码，或在下方输入 6 位配对码。' }),
            h('input', {
              type: 'password',
              inputmode: 'numeric',
              placeholder: '输入 6 位配对码...',
              value: state.pinInput,
              on: { input: (e) => { state.pinInput = e.target.value; } },
            }),
            h('div', { className: 'btn-row' },
              h('button', { className: 'btn primary', type: 'button', text: '立即配对连接', on: { click: pairWithPin } })
            )
          )
        );
      }

      function renderFleetTab(container) {
        if (state.selectedWorker && state.workerDetail && state.workerDetail.worker) {
          const w = state.workerDetail.worker;
          const card = h('div', { className: 'card' },
            h('div', { className: 'card-head' },
              h('div', { className: 'card-title', text: w.role || w.id }),
              h('span', { className: statusClass(w.status), text: (w.effectiveEngineMode || w.engineMode || '') + ' · ' + w.status })
            ),
            h('div', { className: 'muted', text: w.objective || '' }),
            h('div', { className: 'btn-row' },
              h('button', {
                className: 'btn sm',
                type: 'button',
                text: '返回舰队列表',
                on: { click: () => { state.selectedWorker = null; state.workerDetail = null; render(); } },
              }),
              h('button', {
                className: 'btn sm primary',
                type: 'button',
                text: '向该岗位发指令',
                on: { click: () => { state.targetMode = 'worker'; state.tab = 'command'; render(); } },
              }),
              h('button', {
                className: 'btn sm',
                type: 'button',
                text: '刷新输出',
                on: { click: () => void loadWorkerDetail(state.selectedWorker.runId, state.selectedWorker.workerId, false) },
              })
            ),
            h('div', {
              className: 'term-box',
              text: (state.workerDetail.terminalOutput || state.workerDetail.latestOutput || '暂无实时输出').slice(-4000),
            })
          );
          container.appendChild(card);
          return;
        }

        if (!state.runs.length) {
          container.appendChild(
            h('div', { className: 'card' },
              h('div', { className: 'card-title', text: '当前工作区暂无舰队任务' }),
              h('p', { className: 'muted', text: '你可以切到「遥控与语音」直接向工作区发指令，或等待桌面端启动新任务。' })
            )
          );
          return;
        }

        for (const run of state.runs.slice(0, 8)) {
          const workers = Array.isArray(run.workers) ? run.workers : [];
          const runCard = h('div', { className: 'card' },
            h('div', { className: 'card-head' },
              h('div', { className: 'card-title', text: run.title || run.objective || run.id }),
              h('span', { className: statusClass(run.status), text: run.status })
            ),
            h('div', { className: 'muted', text: '共 ' + workers.length + ' 个岗位 · 策略: ' + (run.strategy || 'coordinator') })
          );
          for (const w of workers) {
            const row = h('div', {
              className: 'worker-row',
              on: { click: () => void loadWorkerDetail(run.id, w.id, false) },
            },
              h('div', { className: 'worker-meta' },
                h('div', { className: 'worker-name', text: w.role || w.id }),
                h('div', { className: 'worker-sub', text: (w.effectiveEngineMode || w.engineMode || 'auto') + ' · ' + (w.latestLine || w.objective || '') })
              ),
              h('span', { className: statusClass(w.status), text: w.status })
            );
            runCard.appendChild(row);
          }
          container.appendChild(runCard);
        }
      }

      function renderCommandTab(container) {
        const targetLabel = state.targetMode === 'worker' && state.selectedWorker && state.workerDetail && state.workerDetail.worker
          ? ('定向干预: ' + state.workerDetail.worker.role)
          : '发送到当前工作区对话';

        const card = h('div', { className: 'card' },
          h('div', { className: 'card-head' },
            h('div', { className: 'card-title', text: targetLabel }),
            state.selectedWorker
              ? h('button', {
                  className: 'btn sm',
                  type: 'button',
                  text: state.targetMode === 'worker' ? '切回工作区对话' : '切到已选岗位',
                  on: { click: () => { state.targetMode = state.targetMode === 'worker' ? 'chat' : 'worker'; render(); } },
                })
              : null
          ),
          h('textarea', {
            id: 'cmd-textarea',
            rows: '5',
            placeholder: '输入指令，或点击下方「语音听写」口述下一步任务...（草稿实时本地防丢）',
            value: state.draft,
            on: { input: (e) => saveDraft(e.target.value) },
          }),
          h('button', {
            className: 'voice-btn' + (state.recording ? ' recording' : ''),
            type: 'button',
            text: state.recording ? '正在聆听 · 点击结束转写' : '语音听写（中文 / English）',
            on: { click: toggleVoice },
          }),
          h('div', { className: 'draft-bar' },
            h('button', {
              className: 'btn sm',
              type: 'button',
              text: '清空草稿',
              on: { click: () => { if (state.draft.trim()) pushDraftHistory(state.draft); saveDraft(''); render(); } },
            }),
            h('button', {
              className: 'btn primary',
              type: 'button',
              text: '发送到桌面',
              on: { click: () => void sendCommand() },
            })
          )
        );
        container.appendChild(card);

        if (state.draftHistory.length > 0) {
          const histCard = h('div', { className: 'card' },
            h('div', { className: 'card-head' },
              h('div', { className: 'card-title', text: '草稿防丢历史（点击一键恢复）' }),
              h('span', { className: 'muted', text: state.draftHistory.length + ' 条' })
            )
          );
          for (const item of state.draftHistory.slice(0, 5)) {
            histCard.appendChild(
              h('div', {
                className: 'worker-row',
                on: { click: () => { saveDraft(item); showToast('已恢复草稿'); render(); } },
              },
                h('div', { className: 'worker-sub', text: item })
              )
            );
          }
          container.appendChild(histCard);
        }
      }

      function renderApprovalsTab(container) {
        if (!state.approvals.length) {
          container.appendChild(
            h('div', { className: 'card' },
              h('div', { className: 'card-title', text: '暂无待审批事项' }),
              h('p', { className: 'muted', text: '当桌面端出现编队确认、Agent 提问（Needs-You）或密码箱授权请求时，会第一时间出现在这里。' })
            )
          );
          return;
        }
        for (const item of state.approvals) {
          const card = h('div', { className: 'card' },
            h('div', { className: 'card-head' },
              h('div', { className: 'card-title', text: item.title }),
              h('span', { className: 'pill warn', text: item.kind === 'vault' ? '密码箱授权' : item.kind === 'blueprint' ? '编队确认' : 'Agent 提问' })
            ),
            h('p', { className: 'muted', text: item.detail })
          );
          const row = h('div', { className: 'btn-row' });
          if (item.kind === 'vault') {
            row.appendChild(h('button', { className: 'btn primary sm', type: 'button', text: '批准盲填', on: { click: () => void resolveApproval(item, 'allow') } }));
            row.appendChild(h('button', { className: 'btn danger sm', type: 'button', text: '拒绝', on: { click: () => void resolveApproval(item, 'deny') } }));
          } else if (item.kind === 'blueprint') {
            row.appendChild(h('button', { className: 'btn primary sm', type: 'button', text: '确认编队开跑', on: { click: () => void resolveApproval(item, 'allow') } }));
            row.appendChild(h('button', { className: 'btn danger sm', type: 'button', text: '取消编队', on: { click: () => void resolveApproval(item, 'deny') } }));
          } else {
            const opts = Array.isArray(item.options) && item.options.length ? item.options : ['同意，继续执行', '暂缓，等我回到电脑前'];
            for (const opt of opts) {
              row.appendChild(h('button', { className: 'btn primary sm', type: 'button', text: opt, on: { click: () => void resolveApproval(item, 'allow', opt) } }));
            }
          }
          card.appendChild(row);
          container.appendChild(card);
        }
      }

      function render() {
        const root = document.getElementById('root');
        if (!root) return;
        root.replaceChildren();

        if (!state.authed) {
          renderAuthView(root);
          return;
        }

        const wsSelect = h('select', {
          className: 'ws-select',
          on: { change: (e) => { state.activeWorkspaceId = e.target.value; state.selectedWorker = null; void refreshState(); } },
        });
        for (const ws of state.workspaces) {
          const opt = h('option', { value: ws.id, text: ws.name });
          if (ws.id === state.activeWorkspaceId) opt.selected = true;
          wsSelect.appendChild(opt);
        }

        root.appendChild(
          h('header', { className: 'topbar' },
            h('div', { className: 'brand' },
              h('span', { id: 'sonar-dot', className: 'sonar-dot' + (state.connected ? '' : ' off') }),
              h('span', { text: 'VeloSwarm' })
            ),
            wsSelect
          )
        );

        const body = h('main');
        if (state.tab === 'fleet') renderFleetTab(body);
        else if (state.tab === 'command') renderCommandTab(body);
        else renderApprovalsTab(body);
        root.appendChild(body);

        const nav = h('nav', { className: 'bottom-nav' },
          h('div', { className: 'bottom-nav-inner' },
            h('button', {
              className: 'nav-btn' + (state.tab === 'fleet' ? ' active' : ''),
              type: 'button',
              text: '舰队监控',
              on: { click: () => { state.tab = 'fleet'; render(); } },
            }),
            h('button', {
              className: 'nav-btn' + (state.tab === 'command' ? ' active' : ''),
              type: 'button',
              text: '遥控语音',
              on: { click: () => { state.tab = 'command'; render(); } },
            }),
            h('button', {
              className: 'nav-btn' + (state.tab === 'approvals' ? ' active' : ''),
              type: 'button',
              on: { click: () => { state.tab = 'approvals'; render(); } },
            },
              '审批中心',
              state.approvals.length > 0 ? h('span', { className: 'badge', text: String(state.approvals.length) }) : null
            )
          )
        );
        root.appendChild(nav);
      }

      if (state.token) {
        connectEvents();
        void refreshState();
      } else {
        render();
      }
      setInterval(() => { if (state.authed) void refreshState(); }, 15000);
    })();
  </script>
</body>
</html>`;
}

export class MobileRemoteBridge {
  private server: http.Server | null = null;
  private boundPort = 0;
  private token = crypto.randomBytes(24).toString('hex');
  private pin = String(crypto.randomInt(100000, 999999));
  private lastCommandAt = '';
  private readonly sseClients = new Set<http.ServerResponse>();
  private readonly mobileHtml = buildMobileHtml();
  private readonly manifestJson = buildMobileManifestJson();
  private readonly iconSvg = buildMobileIconSvg();

  constructor(private readonly adapter: MobileRemoteHostAdapter) {}

  isEnabled(): boolean {
    return this.server !== null && this.boundPort > 0;
  }

  getStatus(preferredHost?: string): MobileRemoteStatus {
    const enabled = this.isEnabled();
    const port = this.boundPort || DEFAULT_MOBILE_REMOTE_PORT;
    const rawHosts = discoverLanAddresses();
    const urls: MobileLanUrlEntry[] = rawHosts.map((entry) => ({
      label: entry.label,
      host: entry.host,
      isTailscale: entry.isTailscale,
      url: `http://${entry.host}:${port}/mobile?token=${this.token}`,
    }));
    const picked =
      (preferredHost ? urls.find((u) => u.host === preferredHost) : undefined) || urls[0];
    const primaryUrl = picked ? picked.url : '';
    const qrMatrix = primaryUrl ? encodeQrMatrix(primaryUrl) : [];

    return {
      enabled,
      port: enabled ? this.boundPort : 0,
      pin: this.pin,
      token: this.token,
      primaryUrl,
      urls,
      connectedClients: this.sseClients.size,
      lastCommandAt: this.lastCommandAt,
      qrMatrix,
    };
  }

  async start(preferredPort = DEFAULT_MOBILE_REMOTE_PORT): Promise<MobileRemoteStatus> {
    if (this.server && this.boundPort > 0) {
      return this.getStatus();
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    const maxAttempts = preferredPort === 0 ? 1 : MAX_PORT_TRIES;
    let bound = 0;
    let lastErr: unknown = null;

    for (let offset = 0; offset < maxAttempts; offset += 1) {
      const candidate = preferredPort === 0 ? 0 : preferredPort + offset;
      try {
        bound = await new Promise<number>((resolve, reject) => {
          const onError = (err: NodeJS.ErrnoException) => {
            server.removeListener('listening', onListening);
            reject(err);
          };
          const onListening = () => {
            server.removeListener('error', onError);
            const addr = server.address();
            resolve(addr && typeof addr === 'object' ? addr.port : candidate);
          };
          server.once('error', onError);
          server.once('listening', onListening);
          server.listen(candidate, '0.0.0.0');
        });
        break;
      } catch (err) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'EADDRINUSE' && code !== 'EACCES') {
          throw err;
        }
      }
    }

    if (!bound) {
      throw lastErr instanceof Error ? lastErr : new Error('Failed to bind Mobile Remote Bridge');
    }

    this.server = server;
    this.boundPort = bound;
    return this.getStatus();
  }

  async stop(): Promise<MobileRemoteStatus> {
    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();

    const srv = this.server;
    this.server = null;
    this.boundPort = 0;
    if (srv) {
      await new Promise<void>((resolve) => {
        try {
          srv.closeAllConnections?.();
        } catch {
          // ignore
        }
        srv.close(() => resolve());
      });
    }
    return this.getStatus();
  }

  rotateToken(): MobileRemoteStatus {
    this.token = crypto.randomBytes(24).toString('hex');
    this.pin = String(crypto.randomInt(100000, 999999));
    for (const client of this.sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    return this.getStatus();
  }

  pushEvent(eventType: string, payload?: unknown): void {
    if (!this.isEnabled() || this.sseClients.size === 0) return;
    const frame = `data: ${JSON.stringify({ type: eventType, ts: Date.now(), payload })}\n\n`;
    for (const client of Array.from(this.sseClients)) {
      try {
        client.write(frame);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  private isAuthorized(req: http.IncomingMessage, url: URL): boolean {
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    if (authHeader.startsWith('Bearer ')) {
      const candidate = authHeader.slice('Bearer '.length).trim();
      if (candidate && timingSafeEquals(candidate, this.token)) return true;
    }
    const queryTok = url.searchParams.get('token') || '';
    if (queryTok && timingSafeEquals(queryTok, this.token)) return true;
    return false;
  }

  private collectApprovals(workspaces: WorkspaceRecord[]): MobilePendingApproval[] {
    const approvals: MobilePendingApproval[] = [];
    for (const ws of workspaces) {
      const runs = this.adapter.listFleetRuns(ws.id);
      for (const run of runs) {
        if (run.teamBlueprint && run.teamBlueprint.status === 'pending') {
          approvals.push({
            id: run.id,
            kind: 'blueprint',
            workspaceId: ws.id,
            workspaceName: ws.name,
            runId: run.id,
            runTitle: run.title || run.objective,
            title: `编队待确认: ${run.title || run.objective}`,
            detail: `${run.teamBlueprint.workers.length} 个岗位等待启动确认`,
            createdAt: run.createdAt,
          });
        }
        const mailbox = Array.isArray(run.mailbox) ? run.mailbox : [];
        for (const msg of mailbox) {
          if (msg.kind === 'question' && !msg.resolved && (msg.toId === 'user' || msg.toId === 'coordinator')) {
            approvals.push({
              id: msg.id,
              kind: 'mailbox',
              workspaceId: ws.id,
              workspaceName: ws.name,
              runId: run.id,
              runTitle: run.title || run.objective,
              title: `${msg.fromLabel || 'Agent'} 请求协助`,
              detail: msg.body,
              options: msg.options,
              createdAt: msg.timestamp,
            });
          }
        }
      }
    }
    for (const v of this.adapter.listPendingVaultApprovals()) {
      approvals.push({
        id: v.requestId,
        kind: 'vault',
        workspaceId: workspaces[0]?.id || '',
        workspaceName: workspaces[0]?.name || 'VeloVault',
        title: `VeloVault 盲填授权: ${v.domain}`,
        detail: v.reason || v.entryLabel || 'Agent 请求在隔离浏览器执行域名盲填',
        createdAt: v.createdAt || new Date().toISOString(),
      });
    }
    return approvals;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    try {
      if (method === 'GET' && (pathname === '/' || pathname === '/mobile')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(this.mobileHtml);
        return;
      }
      if (method === 'GET' && pathname === '/mobile/manifest.json') {
        res.writeHead(200, {
          'Content-Type': 'application/manifest+json; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(this.manifestJson);
        return;
      }
      if (method === 'GET' && pathname === '/mobile/icon.svg') {
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=86400',
        });
        res.end(this.iconSvg);
        return;
      }

      if (method === 'POST' && pathname === '/mobile/api/pair') {
        const body = await readJsonBody<{ pin?: string }>(req);
        const pin = String(body?.pin || '').trim();
        if (!pin || !timingSafeEquals(pin, this.pin)) {
          writeJson(res, 401, { error: '6 位配对码不正确' });
          return;
        }
        writeJson(res, 200, { ok: true, token: this.token });
        return;
      }

      if (pathname.startsWith('/mobile/api/')) {
        if (!this.isAuthorized(req, url)) {
          writeJson(res, 401, { error: 'Unauthorized', code: 'REMOTE_UNAUTHORIZED' });
          return;
        }

        if (method === 'GET' && pathname === '/mobile/api/events') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          });
          res.write(`data: ${JSON.stringify({ type: 'connected', ts: Date.now() })}\n\n`);
          this.sseClients.add(res);
          const pingTimer = setInterval(() => {
            try {
              res.write(': ping\n\n');
            } catch {
              clearInterval(pingTimer);
              this.sseClients.delete(res);
            }
          }, 20000);
          req.on('close', () => {
            clearInterval(pingTimer);
            this.sseClients.delete(res);
          });
          return;
        }

        if (method === 'GET' && pathname === '/mobile/api/state') {
          const workspaces = this.adapter.listWorkspaces();
          const requestedWs = url.searchParams.get('workspaceId') || '';
          const activeWs = workspaces.find((w) => w.id === requestedWs) || workspaces[0];
          const activeWorkspaceId = activeWs ? activeWs.id : '';
          const rawRuns = activeWorkspaceId ? this.adapter.listFleetRuns(activeWorkspaceId) : [];
          const runs = rawRuns.slice(0, 12).map((r) => ({
            id: r.id,
            title: r.title,
            objective: r.objective,
            status: r.status,
            strategy: r.strategy,
            createdAt: r.createdAt,
            workers: (r.workers || []).map((w) => {
              const lastMsg = Array.isArray(w.messages) && w.messages.length > 0
                ? w.messages[w.messages.length - 1]?.text || ''
                : '';
              const latestText = w.lastDelta || lastMsg || w.progress || '';
              return {
                id: w.id,
                role: w.role,
                status: w.status,
                engineMode: w.engineMode,
                effectiveEngineMode: w.activeFallbackEngine || w.engineMode,
                objective: w.objective,
                latestLine: latestText.split('\n').filter(Boolean).slice(-1)[0] || '',
              };
            }),
          }));
          const approvals = this.collectApprovals(workspaces);
          writeJson(res, 200, {
            ok: true,
            activeWorkspaceId,
            workspaces: workspaces.map((w) => ({ id: w.id, name: w.name, kind: w.kind })),
            runs,
            approvals,
          });
          return;
        }

        if (method === 'GET' && pathname === '/mobile/api/worker') {
          const workspaceId = url.searchParams.get('workspaceId') || '';
          const runId = url.searchParams.get('runId') || '';
          const workerId = url.searchParams.get('workerId') || '';
          const run = workspaceId && runId ? this.adapter.getFleetRun(workspaceId, runId) : null;
          const worker = run?.workers?.find((w) => w.id === workerId) || null;
          if (!worker) {
            writeJson(res, 404, { error: 'Worker not found' });
            return;
          }
          const term = this.adapter.getWorkerTerminal(workspaceId, runId, workerId);
          const msgTail = Array.isArray(worker.messages)
            ? worker.messages
                .slice(-6)
                .map((m) => `[${m.role}] ${m.text}`)
                .join('\n\n')
            : '';
          const combinedOutput = [msgTail, worker.lastDelta || '', worker.progress || '']
            .filter(Boolean)
            .join('\n');
          writeJson(res, 200, {
            ok: true,
            worker: {
              id: worker.id,
              role: worker.role,
              status: worker.status,
              engineMode: worker.engineMode,
              effectiveEngineMode: worker.activeFallbackEngine || worker.engineMode,
              objective: worker.objective,
            },
            latestOutput: combinedOutput.slice(-6000),
            terminalOutput: (term?.output || '').slice(-6000),
          });
          return;
        }

        if (method === 'POST' && pathname === '/mobile/api/steer') {
          const body = await readJsonBody<{
            workspaceId?: string;
            runId?: string;
            workerId?: string;
            message?: string;
            interrupt?: boolean;
          }>(req);
          const workspaceId = String(body?.workspaceId || '').trim();
          const message = String(body?.message || '').trim();
          if (!workspaceId || !message) {
            writeJson(res, 400, { error: 'workspaceId and message are required' });
            return;
          }
          this.lastCommandAt = new Date().toISOString();
          if (body.runId && body.workerId) {
            const result = await this.adapter.sendWorkerSteer(
              workspaceId,
              body.runId,
              body.workerId,
              message,
              Boolean(body.interrupt)
            );
            this.pushEvent('remote.steer', { workspaceId, runId: body.runId, workerId: body.workerId });
            writeJson(res, 200, { ok: true, mode: 'worker', result });
            return;
          }
          const chatRes = await this.adapter.startWorkspaceChat(workspaceId, message);
          this.pushEvent('remote.chat', { workspaceId, runId: chatRes.runId });
          writeJson(res, 200, { ok: true, mode: 'chat', ...chatRes });
          return;
        }

        if (method === 'POST' && pathname === '/mobile/api/approve') {
          const body = await readJsonBody<{
            kind?: 'blueprint' | 'mailbox' | 'vault';
            workspaceId?: string;
            runId?: string;
            id?: string;
            decision?: 'allow' | 'deny';
            answer?: string;
          }>(req);
          this.lastCommandAt = new Date().toISOString();
          if (body.kind === 'vault') {
            const result = await this.adapter.resolveVaultApproval(
              String(body.id || ''),
              body.decision === 'deny' ? 'deny' : 'allow'
            );
            this.pushEvent('remote.approval', { kind: 'vault', id: body.id });
            writeJson(res, 200, { ok: true, result });
            return;
          }
          if (body.kind === 'blueprint') {
            const result = await this.adapter.confirmBlueprint(
              String(body.workspaceId || ''),
              String(body.runId || body.id || ''),
              body.decision !== 'deny'
            );
            this.pushEvent('remote.approval', { kind: 'blueprint', id: body.id });
            writeJson(res, 200, { ok: true, result });
            return;
          }
          if (body.kind === 'mailbox') {
            const result = await this.adapter.replyMailbox(
              String(body.workspaceId || ''),
              String(body.runId || ''),
              String(body.id || ''),
              String(body.answer || (body.decision === 'deny' ? '暂缓执行' : '同意继续执行'))
            );
            this.pushEvent('remote.approval', { kind: 'mailbox', id: body.id });
            writeJson(res, 200, { ok: true, result });
            return;
          }
          writeJson(res, 400, { error: 'Unsupported approval kind' });
          return;
        }
      }

      writeJson(res, 404, { error: 'Not found' });
    } catch (err) {
      writeJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }
}
