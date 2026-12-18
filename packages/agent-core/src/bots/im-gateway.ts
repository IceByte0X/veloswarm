import * as http from 'http';
import { performHttp } from '../connectors/http';
import { FeishuBridgeClient } from '../connectors/feishu';
import type { PrivacyGuard } from '../core/privacy';
import type {
  BotGatewayConfig,
  GatewayStatusSnapshot as ProtocolGatewayStatusSnapshot,
  ResolvedLang,
  SynapseBotProfile,
  SynapseSettings,
} from '@synapse/shared-protocol';
import { routePromptToBot } from './bot-profiles';
import { decodeFeishuFrame, encodeFeishuFrame, getFeishuHeader, type FeishuPbFrame } from './feishu-proto';
import { decryptWeComMessage, extractXmlTag, verifyWeComSignature } from './wecom-crypto';

export type RemotePlatformId = 'feishu' | 'slack' | 'wecom';

export interface IncomingRemoteTask {
  platform: RemotePlatformId;
  senderId: string;
  replyTarget: string;
  threadId?: string;
  rawText: string;
  cleanPrompt: string;
  bot: SynapseBotProfile;
}

export interface RemoteGatewayLogEntry {
  id: string;
  platform: RemotePlatformId;
  botName: string;
  senderId: string;
  promptPreview: string;
  status: 'ok' | 'error' | 'blocked';
  summary: string;
  at: string;
}

export type GatewayLogEntry = RemoteGatewayLogEntry;

export interface RemoteGatewayStatusSnapshot {
  running: boolean;
  feishuConnected: boolean;
  slackConnected: boolean;
  wecomListening: boolean;
  wecomPort: number;
  lastError: string;
}

export type GatewayStatusSnapshot = RemoteGatewayStatusSnapshot;

export interface RemoteBotGatewayDeps {
  getSettings: () => SynapseSettings;
  getLang: () => ResolvedLang;
  privacy: PrivacyGuard;
  executeTask: (task: IncomingRemoteTask) => Promise<string>;
  onTaskFinished?: (entry: GatewayLogEntry, replyText: string) => void;
  slackApiBaseUrl?: string;
  wecomApiBaseUrl?: string;
}

/**
 * Unified zero-dependency remote task gateway connecting Feishu WebSocket,
 * Slack Socket Mode, and Enterprise WeChat (WeCom) callbacks/webhooks to Obsidian Specialist Bots.
 */
export class RemoteBotGateway {
  private running = false;
  private feishuWs: WebSocket | null = null;
  private feishuPingTimer: ReturnType<typeof setInterval> | null = null;
  private feishuReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private feishuClient: FeishuBridgeClient | null = null;
  private feishuServiceId = 0;

  private slackWs: WebSocket | null = null;
  private slackReconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private wecomServer: http.Server | null = null;
  private wecomTokenCache = { token: '', expiresAt: 0 };

  private feishuConnected = false;
  private slackConnected = false;
  private wecomListening = false;
  private boundWeComPort = 0;
  private lastError = '';

  private seenMsgIds: string[] = [];
  private seenMsgSet = new Set<string>();
  private logs: GatewayLogEntry[] = [];
  private feishuChunks = new Map<string, { total: number; parts: Map<number, Uint8Array>; createdAt: number }>();

  constructor(private readonly deps: RemoteBotGatewayDeps) {}

  getStatus(): GatewayStatusSnapshot {
    return {
      running: this.running,
      feishuConnected: this.feishuConnected,
      slackConnected: this.slackConnected,
      wecomListening: this.wecomListening,
      wecomPort: this.boundWeComPort,
      lastError: this.lastError,
    };
  }

  toProtocolStatus(workspaceId?: string): ProtocolGatewayStatusSnapshot {
    const cfg = this.deps.getSettings().botGateway;
    return {
      running: this.running,
      workspaceId,
      channels: [
        {
          channel: 'feishu',
          enabled: Boolean(cfg?.feishuEnabled),
          connected: this.feishuConnected,
          detail: this.feishuConnected ? 'connected' : this.lastError || 'disconnected',
        },
        {
          channel: 'slack',
          enabled: Boolean(cfg?.slackEnabled),
          connected: this.slackConnected,
          detail: this.slackConnected ? 'connected' : this.lastError || 'disconnected',
        },
        {
          channel: 'wecom',
          enabled: Boolean(cfg?.wecomEnabled),
          connected: this.wecomListening,
          detail: this.wecomListening ? `listening:${this.boundWeComPort}` : this.lastError || 'stopped',
        },
      ],
      logs: this.logs.map((entry) => ({
        id: entry.id,
        channel: entry.platform,
        direction: entry.status === 'error' ? 'error' : 'in',
        workspaceId,
        botId: entry.botName,
        summary: entry.summary,
        timestamp: entry.at,
      })),
    };
  }

  getRecentLogs(): GatewayLogEntry[] {
    return [...this.logs];
  }

  private pushLog(entry: GatewayLogEntry): void {
    this.logs = [entry, ...this.logs].slice(0, 40);
  }

  private isDuplicateMessage(msgId: string): boolean {
    const clean = (msgId || '').trim();
    if (!clean) return false;
    if (this.seenMsgSet.has(clean)) return true;
    this.seenMsgSet.add(clean);
    this.seenMsgIds.push(clean);
    if (this.seenMsgIds.length > 300) {
      const oldest = this.seenMsgIds.shift();
      if (oldest) this.seenMsgSet.delete(oldest);
    }
    return false;
  }

  private isSenderAllowed(cfg: BotGatewayConfig, ids: Array<string | undefined>): boolean {
    const allow = (cfg.allowedUsers || []).map((x) => x.trim()).filter(Boolean);
    if (allow.length === 0) return true;
    return ids.some((id) => Boolean(id && allow.includes(id.trim())));
  }

  async start(): Promise<void> {
    this.stop();
    this.running = true;
    this.lastError = '';
    const settings = this.deps.getSettings();
    const cfg = settings.botGateway;

    const tasks: Array<Promise<void>> = [];
    if (cfg.feishuEnabled) {
      tasks.push(
        this.startFeishu().catch((err) => {
          this.lastError = `Feishu: ${(err as Error).message}`;
        })
      );
    }
    if (cfg.slackEnabled) {
      tasks.push(
        this.startSlack().catch((err) => {
          this.lastError = `Slack: ${(err as Error).message}`;
        })
      );
    }
    if (cfg.wecomEnabled) {
      tasks.push(
        this.startWeComServer().catch((err) => {
          this.lastError = `WeCom: ${(err as Error).message}`;
        })
      );
    }
    await Promise.all(tasks);
  }

  stop(): void {
    this.running = false;
    if (this.feishuPingTimer) {
      clearInterval(this.feishuPingTimer);
      this.feishuPingTimer = null;
    }
    if (this.feishuReconnectTimer) {
      clearTimeout(this.feishuReconnectTimer);
      this.feishuReconnectTimer = null;
    }
    if (this.feishuWs) {
      try {
        this.feishuWs.close();
      } catch {
        // ignore close error
      }
      this.feishuWs = null;
    }
    if (this.slackReconnectTimer) {
      clearTimeout(this.slackReconnectTimer);
      this.slackReconnectTimer = null;
    }
    if (this.slackWs) {
      try {
        this.slackWs.close();
      } catch {
        // ignore close error
      }
      this.slackWs = null;
    }
    if (this.wecomServer) {
      try {
        this.wecomServer.closeAllConnections?.();
        this.wecomServer.close();
      } catch {
        // ignore close error
      }
      this.wecomServer = null;
    }
    this.feishuConnected = false;
    this.slackConnected = false;
    this.wecomListening = false;
    this.boundWeComPort = 0;
  }

  private resolveFeishuCreds(): { appId: string; appSecret: string; baseUrl: string } {
    const s = this.deps.getSettings();
    const cfg = s.botGateway;
    const useGlobal = cfg.feishuUseGlobalCreds !== false;
    const appId = (useGlobal ? s.feishuAppId : cfg.feishuBotAppId) || s.feishuAppId || '';
    const appSecret = (useGlobal ? s.feishuAppSecret : cfg.feishuBotAppSecret) || s.feishuAppSecret || '';
    const baseUrl = (
      (useGlobal ? s.feishuApiBaseUrl : cfg.feishuBotApiBaseUrl) ||
      s.feishuApiBaseUrl ||
      'https://open.feishu.cn'
    )
      .replace(/\/+$/, '')
      .replace(/\/open-apis$/i, '');
    return { appId: appId.trim(), appSecret: appSecret.trim(), baseUrl };
  }

  private async dispatchIncomingPrompt(
    platform: RemotePlatformId,
    senderId: string,
    replyTarget: string,
    rawText: string,
    replyFn: (safeText: string) => Promise<void>,
    threadId?: string
  ): Promise<void> {
    const settings = this.deps.getSettings();
    const lang = this.deps.getLang();
    const cleanRaw = rawText.trim();
    if (!cleanRaw) return;

    const { bot, cleanPrompt } = routePromptToBot(
      settings,
      cleanRaw,
      settings.botGateway.defaultBotId,
      lang
    );

    const task: IncomingRemoteTask = {
      platform,
      senderId,
      replyTarget,
      threadId,
      rawText: cleanRaw,
      cleanPrompt,
      bot,
    };

    try {
      const rawReply = await this.deps.executeTask(task);
      const safeReply = this.deps.privacy.sanitizeText(rawReply || '').trim() || '(Empty response)';
      const header = bot.id !== 'default' ? `[${bot.name}]\n` : '';
      const formatted = `${header}${safeReply}`.slice(0, 3800);
      await replyFn(formatted);

      const log: GatewayLogEntry = {
        id: `gw_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        platform,
        botName: bot.name,
        senderId,
        promptPreview: cleanPrompt.slice(0, 64),
        status: 'ok',
        summary: safeReply.slice(0, 96),
        at: new Date().toISOString(),
      };
      this.pushLog(log);
      this.deps.onTaskFinished?.(log, safeReply);
    } catch (err) {
      const errMsg = this.deps.privacy.sanitizeText((err as Error).message || 'Execution failed');
      try {
        await replyFn(`Error (${bot.name}): ${errMsg}`);
      } catch {
        // ignore reply send failure
      }
      const log: GatewayLogEntry = {
        id: `gw_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        platform,
        botName: bot.name,
        senderId,
        promptPreview: cleanPrompt.slice(0, 64),
        status: 'error',
        summary: errMsg.slice(0, 96),
        at: new Date().toISOString(),
      };
      this.pushLog(log);
      this.deps.onTaskFinished?.(log, errMsg);
    }
  }

  /* ---------- 1. Feishu WebSocket Long Connection (Zero Public Server) ---------- */

  private async startFeishu(): Promise<void> {
    const creds = this.resolveFeishuCreds();
    if (!creds.appId || !creds.appSecret) {
      throw new Error('Feishu App ID & App Secret are required.');
    }
    this.feishuClient = new FeishuBridgeClient({
      appId: creds.appId,
      appSecret: creds.appSecret,
      apiBaseUrl: creds.baseUrl,
    });

    const resp = await performHttp({
      url: `${creds.baseUrl}/callback/ws/endpoint`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        locale: this.deps.getLang() === 'en' ? 'en' : 'zh',
      },
      body: JSON.stringify({
        AppID: creds.appId,
        AppSecret: creds.appSecret,
      }),
    });

    const json = (resp.json || {}) as {
      code?: number;
      msg?: string;
      data?: { URL?: string; ClientConfig?: { PingInterval?: number } };
    };
    const wsUrl = json.data?.URL || '';
    if (!wsUrl) {
      throw new Error(json.msg || `Failed to obtain Feishu WebSocket URL (HTTP ${resp.status})`);
    }

    try {
      const parsedUrl = new URL(wsUrl);
      this.feishuServiceId = Number(parsedUrl.searchParams.get('service_id') || '0') || 0;
    } catch {
      this.feishuServiceId = 0;
    }

    const pingMs = Math.max(15_000, (json.data?.ClientConfig?.PingInterval || 90) * 1000);
    await this.openFeishuWebSocket(wsUrl, creds.baseUrl, pingMs);
  }

  private openFeishuWebSocket(wsUrl: string, baseUrl: string, pingMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (typeof WebSocket === 'undefined') {
        reject(new Error('WebSocket API unavailable in current runtime'));
        return;
      }
      const ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
      this.feishuWs = ws;
      let opened = false;

      ws.addEventListener('open', () => {
        opened = true;
        this.feishuConnected = true;
        if (this.feishuPingTimer) clearInterval(this.feishuPingTimer);
        this.feishuPingTimer = setInterval(() => {
          if (ws.readyState !== 1) return;
          const pingFrame: FeishuPbFrame = {
            seqId: BigInt(Date.now()),
            logId: 0n,
            service: this.feishuServiceId,
            method: 0,
            headers: [{ key: 'type', value: 'ping' }],
          };
          ws.send(encodeFeishuFrame(pingFrame));
        }, pingMs);
        resolve();
      });

      ws.addEventListener('message', (evt) => {
        void this.handleFeishuWsMessage(ws, evt.data, baseUrl);
      });

      ws.addEventListener('error', () => {
        if (!opened) reject(new Error('Feishu WebSocket handshake error'));
      });

      ws.addEventListener('close', () => {
        this.feishuConnected = false;
        if (this.feishuPingTimer) {
          clearInterval(this.feishuPingTimer);
          this.feishuPingTimer = null;
        }
        if (this.running && this.deps.getSettings().botGateway.feishuEnabled) {
          this.feishuReconnectTimer = setTimeout(() => {
            if (this.running) void this.startFeishu().catch(() => undefined);
          }, 5000);
        }
      });
    });
  }

  private async toUint8Array(data: unknown): Promise<Uint8Array | null> {
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      return new Uint8Array(await data.arrayBuffer());
    }
    return null;
  }

  private async handleFeishuWsMessage(
    ws: WebSocket,
    rawData: unknown,
    baseUrl: string
  ): Promise<void> {
    const bytes = await this.toUint8Array(rawData);
    if (!bytes) return;
    let frame: FeishuPbFrame;
    try {
      frame = decodeFeishuFrame(bytes);
    } catch {
      return;
    }

    const msgType = getFeishuHeader(frame, 'type');
    if (frame.method === 0) {
      if (msgType === 'ping') {
        ws.send(
          encodeFeishuFrame({
            seqId: frame.seqId,
            logId: frame.logId,
            service: frame.service,
            method: 0,
            headers: [{ key: 'type', value: 'pong' }],
          })
        );
      }
      return;
    }

    if (frame.method !== 1 || msgType !== 'event') return;

    // Immediately ACK event frame within 3s window required by Feishu
    const ackPayload = new TextEncoder().encode(JSON.stringify({ code: 200 }));
    if (ws.readyState === 1) {
      ws.send(
        encodeFeishuFrame({
          seqId: frame.seqId,
          logId: frame.logId,
          service: frame.service,
          method: 1,
          headers: frame.headers,
          payload: ackPayload,
        })
      );
    }

    let payloadBytes = frame.payload;
    const messageId = getFeishuHeader(frame, 'message_id');
    const sum = Number(getFeishuHeader(frame, 'sum') || '1') || 1;
    const seq = Number(getFeishuHeader(frame, 'seq') || '0') || 0;
    if (sum > 1 && messageId && payloadBytes) {
      let bucket = this.feishuChunks.get(messageId);
      if (!bucket) {
        bucket = { total: sum, parts: new Map(), createdAt: Date.now() };
        this.feishuChunks.set(messageId, bucket);
      }
      bucket.parts.set(seq, payloadBytes);
      if (bucket.parts.size < sum) return;
      const ordered: Uint8Array[] = [];
      let totalLen = 0;
      for (let i = 0; i < sum; i += 1) {
        const part = bucket.parts.get(i);
        if (!part) return;
        ordered.push(part);
        totalLen += part.length;
      }
      this.feishuChunks.delete(messageId);
      const merged = new Uint8Array(totalLen);
      let off = 0;
      for (const p of ordered) {
        merged.set(p, off);
        off += p.length;
      }
      payloadBytes = merged;
    }

    if (!payloadBytes || payloadBytes.length === 0) return;

    let evt: {
      header?: { event_id?: string; event_type?: string };
      event?: {
        sender?: { sender_type?: string; sender_id?: { open_id?: string; user_id?: string } };
        message?: {
          message_id?: string;
          chat_id?: string;
          chat_type?: string;
          message_type?: string;
          content?: string;
        };
      };
    };
    try {
      evt = JSON.parse(new TextDecoder('utf-8').decode(payloadBytes));
    } catch {
      return;
    }

    if (evt.header?.event_type !== 'im.message.receive_v1') return;
    const msg = evt.event?.message;
    const sender = evt.event?.sender;
    if (!msg || sender?.sender_type === 'app') return;

    const dedupKey = `fs:${evt.header?.event_id || msg.message_id || ''}`;
    if (this.isDuplicateMessage(dedupKey)) return;

    const openId = sender?.sender_id?.open_id || '';
    const userId = sender?.sender_id?.user_id || '';
    const chatId = msg.chat_id || '';
    const cfg = this.deps.getSettings().botGateway;

    if (!this.isSenderAllowed(cfg, [openId, userId, chatId])) {
      this.pushLog({
        id: `gw_${Date.now()}`,
        platform: 'feishu',
        botName: 'Blocked',
        senderId: openId || userId || chatId,
        promptPreview: '(unauthorized sender)',
        status: 'blocked',
        summary: 'Rejected by allowedUsers whitelist',
        at: new Date().toISOString(),
      });
      return;
    }

    let textContent = '';
    if (msg.message_type === 'text' && msg.content) {
      try {
        const parsed = JSON.parse(msg.content) as { text?: string };
        textContent = (parsed.text || '').replace(/@_user_\d+\s*/g, '').trim();
      } catch {
        textContent = '';
      }
    }
    if (!textContent) return;

    const receiveId = chatId || openId;
    const receiveType = chatId ? 'chat_id' : 'open_id';
    await this.dispatchIncomingPrompt(
      'feishu',
      openId || userId || chatId,
      receiveId,
      textContent,
      async (replyText) => {
        if (!this.feishuClient || !receiveId) return;
        const token = await this.feishuClient.getTenantAccessToken();
        await performHttp({
          url: `${baseUrl}/open-apis/im/v1/messages?receive_id_type=${receiveType}`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            receive_id: receiveId,
            msg_type: 'text',
            content: JSON.stringify({ text: replyText }),
          }),
        });
      },
      msg.message_id
    );
  }

  /* ---------- 2. Slack Socket Mode WebSocket (Zero Public Server) ---------- */

  private async startSlack(): Promise<void> {
    const cfg = this.deps.getSettings().botGateway;
    const appToken = (cfg.slackAppToken || '').trim();
    const botToken = (cfg.slackBotToken || '').trim();
    if (!appToken || !botToken) {
      throw new Error('Slack App Token (xapp-) and Bot Token (xoxb-) are required.');
    }

    const slackBase = (this.deps.slackApiBaseUrl || 'https://slack.com/api').replace(/\/+$/, '');
    const resp = await performHttp({
      url: `${slackBase}/apps.connections.open`,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${appToken}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: '',
    });
    const json = (resp.json || {}) as { ok?: boolean; url?: string; error?: string };
    if (!json.ok || !json.url) {
      throw new Error(json.error || `Slack apps.connections.open failed (${resp.status})`);
    }

    await new Promise<void>((resolve, reject) => {
      if (typeof WebSocket === 'undefined') {
        reject(new Error('WebSocket API unavailable'));
        return;
      }
      const ws = new WebSocket(json.url!);
      this.slackWs = ws;
      let opened = false;

      ws.addEventListener('open', () => {
        opened = true;
        this.slackConnected = true;
        resolve();
      });

      ws.addEventListener('message', (evt) => {
        if (typeof evt.data !== 'string') return;
        let envelope: {
          envelope_id?: string;
          type?: string;
          payload?: {
            event_id?: string;
            event?: {
              type?: string;
              user?: string;
              bot_id?: string;
              subtype?: string;
              channel?: string;
              text?: string;
              ts?: string;
              thread_ts?: string;
            };
          };
        };
        try {
          envelope = JSON.parse(evt.data);
        } catch {
          return;
        }

        if (envelope.envelope_id && ws.readyState === 1) {
          ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
        }
        if (envelope.type !== 'events_api') return;
        const inner = envelope.payload?.event;
        if (!inner || inner.bot_id || inner.subtype) return;
        if (inner.type !== 'app_mention' && inner.type !== 'message') return;

        const dedup = `sl:${envelope.payload?.event_id || inner.ts || ''}`;
        if (this.isDuplicateMessage(dedup)) return;

        const senderId = inner.user || '';
        const channelId = inner.channel || '';
        if (!this.isSenderAllowed(this.deps.getSettings().botGateway, [senderId, channelId])) {
          return;
        }

        const cleanText = (inner.text || '').replace(/<@[A-Z0-9]+>\s*/g, '').trim();
        if (!cleanText || !channelId) return;

        void this.dispatchIncomingPrompt(
          'slack',
          senderId || channelId,
          channelId,
          cleanText,
          async (replyText) => {
            await performHttp({
              url: `${slackBase}/chat.postMessage`,
              method: 'POST',
              headers: {
                Authorization: `Bearer ${botToken}`,
                'Content-Type': 'application/json; charset=utf-8',
              },
              body: JSON.stringify({
                channel: channelId,
                thread_ts: inner.thread_ts || inner.ts,
                text: replyText,
              }),
            });
          },
          inner.thread_ts || inner.ts
        );
      });

      ws.addEventListener('error', () => {
        if (!opened) reject(new Error('Slack Socket Mode handshake failed'));
      });

      ws.addEventListener('close', () => {
        this.slackConnected = false;
        if (this.running && this.deps.getSettings().botGateway.slackEnabled) {
          this.slackReconnectTimer = setTimeout(() => {
            if (this.running) void this.startSlack().catch(() => undefined);
          }, 5000);
        }
      });
    });
  }

  /* ---------- 3. Enterprise WeChat (WeCom) Local Callback Server + Outbound Webhook ---------- */

  private async getWeComAccessToken(): Promise<string> {
    const cfg = this.deps.getSettings().botGateway;
    if (!cfg.wecomCorpId || !cfg.wecomSecret) {
      throw new Error('WeCom CorpID and Secret are required to send app messages.');
    }
    if (this.wecomTokenCache.token && Date.now() < this.wecomTokenCache.expiresAt) {
      return this.wecomTokenCache.token;
    }
    const base = (this.deps.wecomApiBaseUrl || 'https://qyapi.weixin.qq.com').replace(/\/+$/, '');
    const resp = await performHttp({
      url: `${base}/cgi-bin/gettoken?corpid=${encodeURIComponent(cfg.wecomCorpId)}&corpsecret=${encodeURIComponent(cfg.wecomSecret)}`,
      method: 'GET',
    });
    const json = (resp.json || {}) as { access_token?: string; expires_in?: number; errmsg?: string };
    if (!json.access_token) {
      throw new Error(json.errmsg || `WeCom gettoken failed (${resp.status})`);
    }
    this.wecomTokenCache = {
      token: json.access_token,
      expiresAt: Date.now() + Math.max(60, (json.expires_in || 7200) - 120) * 1000,
    };
    return json.access_token;
  }

  async sendWeComWebhook(markdownOrText: string): Promise<boolean> {
    const cfg = this.deps.getSettings().botGateway;
    const url = (cfg.wecomWebhookUrl || '').trim();
    if (!url) return false;
    const safe = this.deps.privacy.sanitizeText(markdownOrText).slice(0, 3800);
    const resp = await performHttp({
      url,
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: { content: safe },
      }),
    });
    return resp.status >= 200 && resp.status < 300;
  }

  private async startWeComServer(): Promise<void> {
    const cfg = this.deps.getSettings().botGateway;
    const rawPort = Number(cfg.wecomPort);
    const port =
      Number.isFinite(rawPort) && rawPort >= 0 && rawPort <= 65535 ? Math.floor(rawPort) : 18910;
    const server = http.createServer((req, res) => {
      void this.handleWeComHttpRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        const addr = server.address();
        this.boundWeComPort = typeof addr === 'object' && addr ? addr.port : port;
        this.wecomListening = true;
        this.wecomServer = server;
        resolve();
      });
    });
  }

  private async handleWeComHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const cfg = this.deps.getSettings().botGateway;
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const msgSig = urlObj.searchParams.get('msg_signature') || '';
    const ts = urlObj.searchParams.get('timestamp') || '';
    const nonce = urlObj.searchParams.get('nonce') || '';
    const echostr = urlObj.searchParams.get('echostr') || '';

    if (req.method === 'GET' && echostr) {
      if (!verifyWeComSignature(cfg.wecomToken, ts, nonce, echostr, msgSig)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('invalid signature');
        return;
      }
      try {
        const dec = decryptWeComMessage(cfg.wecomEncodingAESKey, echostr, cfg.wecomCorpId || undefined);
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(dec.message);
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end((err as Error).message);
      }
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    await new Promise<void>((resolve) => req.on('end', resolve));
    const rawXml = Buffer.concat(chunks).toString('utf-8');
    const encrypted = extractXmlTag(rawXml, 'Encrypt');
    if (!encrypted || !verifyWeComSignature(cfg.wecomToken, ts, nonce, encrypted, msgSig)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('invalid signature');
      return;
    }

    let innerXml = '';
    try {
      innerXml = decryptWeComMessage(cfg.wecomEncodingAESKey, encrypted, cfg.wecomCorpId || undefined).message;
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end((err as Error).message);
      return;
    }

    // Acknowledge immediately to WeCom server before running long AI tasks
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('success');

    const msgId = extractXmlTag(innerXml, 'MsgId');
    const fromUser = extractXmlTag(innerXml, 'FromUserName');
    const msgType = extractXmlTag(innerXml, 'MsgType');
    const content = extractXmlTag(innerXml, 'Content').trim();
    if (msgType !== 'text' || !content) return;
    if (this.isDuplicateMessage(`wc:${msgId || `${fromUser}:${ts}:${content.slice(0, 16)}`}`)) return;
    if (!this.isSenderAllowed(cfg, [fromUser])) return;

    const wecomBase = (this.deps.wecomApiBaseUrl || 'https://qyapi.weixin.qq.com').replace(/\/+$/, '');
    await this.dispatchIncomingPrompt(
      'wecom',
      fromUser,
      fromUser,
      content,
      async (replyText) => {
        if (cfg.wecomCorpId && cfg.wecomSecret && cfg.wecomAgentId) {
          const token = await this.getWeComAccessToken();
          await performHttp({
            url: `${wecomBase}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`,
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({
              touser: fromUser,
              msgtype: 'text',
              agentid: Number(cfg.wecomAgentId) || cfg.wecomAgentId,
              text: { content: replyText },
            }),
          });
          return;
        }
        await this.sendWeComWebhook(`**@ ${fromUser}**\n${replyText}`);
      },
      msgId
    );
  }
}
