import crypto from 'node:crypto';
import type http from 'node:http';
import type net from 'node:net';
import type {
  ClientWsMessage,
  DaemonWsEvent,
  EditorContextPayload,
} from '@synapse/shared-protocol';
import { isAllowedDaemonOrigin, type DaemonAuthManager } from './auth';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;

const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_BINARY = 0x2;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

/**
 * Encode an unmasked RFC 6455 server-to-client WebSocket frame supporting
 * 7-bit, 16-bit, and 64-bit payload lengths.
 */
export function encodeWsFrame(
  opcode: number,
  payload: Buffer,
  fin = true
): Buffer {
  const len = payload.byteLength;
  const firstByte = (fin ? 0x80 : 0x00) | (opcode & 0x0f);

  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = firstByte;
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = firstByte;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = firstByte;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

function encodeCloseFrame(statusCode = 1000, reason = ''): Buffer {
  const reasonBuf = reason ? Buffer.from(reason, 'utf-8').subarray(0, 123) : Buffer.alloc(0);
  const payload = Buffer.allocUnsafe(2 + reasonBuf.byteLength);
  payload.writeUInt16BE(statusCode, 0);
  if (reasonBuf.byteLength > 0) {
    reasonBuf.copy(payload, 2);
  }
  return encodeWsFrame(OPCODE_CLOSE, payload, true);
}

interface WsClientConn {
  id: string;
  socket: net.Socket;
  workspaceId: string | null;
  recvBuffer: Buffer;
  fragOpcode: number | null;
  fragChunks: Buffer[];
  fragTotalBytes: number;
  closed: boolean;
  connectedAt: number;
}

export interface SimpleWsServerOptions {
  auth: DaemonAuthManager;
  path?: string;
  onEditorContextSync?: (workspaceId: string, context: EditorContextPayload) => void;
  onClientCountChange?: () => void;
  /** Fired for client-originated messages not handled internally (e.g. fleet.preview.*) */
  onClientMessage?: (clientId: string, workspaceId: string | null, message: ClientWsMessage) => void;
  /** Fired when a client disconnects (after removal from the registry) */
  onClientDisconnect?: (clientId: string) => void;
}

function rejectUpgrade(socket: net.Socket, statusCode: number, reasonText: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${reasonText}\r\n` +
        'Connection: close\r\n' +
        'Content-Type: text/plain; charset=utf-8\r\n' +
        `Content-Length: ${Buffer.byteLength(reasonText)}\r\n` +
        '\r\n' +
        reasonText
    );
  } catch {
    // Ignore write failure on closing socket
  }
  socket.destroy();
}

/**
 * Pure-Node zero-dependency RFC 6455 WebSocket server attached to http.Server 'upgrade'.
 */
export class SimpleWsServer {
  private readonly auth: DaemonAuthManager;
  private readonly wsPath: string;
  private readonly onEditorContextSync?: (
    workspaceId: string,
    context: EditorContextPayload
  ) => void;
  private readonly onClientCountChange?: () => void;
  private readonly onClientMessage?: (
    clientId: string,
    workspaceId: string | null,
    message: ClientWsMessage
  ) => void;
  private readonly onClientDisconnect?: (clientId: string) => void;
  private readonly clients = new Map<string, WsClientConn>();
  private clientSeq = 0;

  constructor(options: SimpleWsServerOptions) {
    this.auth = options.auth;
    this.wsPath = options.path || '/v1/events';
    this.onEditorContextSync = options.onEditorContextSync;
    this.onClientCountChange = options.onClientCountChange;
    this.onClientMessage = options.onClientMessage;
    this.onClientDisconnect = options.onClientDisconnect;
  }

  attach(server: http.Server): void {
    server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket as net.Socket, head);
    });
  }

  handleUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer): void {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    if (parsedUrl.pathname !== this.wsPath) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    if (!isAllowedDaemonOrigin(req.headers.origin)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    const ticket = parsedUrl.searchParams.get('ticket');
    const ticketValid = ticket ? this.auth.consumeWsTicket(ticket) : false;
    const bearerValid = !ticketValid && this.auth.verifyHeader(req.headers.authorization);
    if (!ticketValid && !bearerValid) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
    const wsKey = typeof req.headers['sec-websocket-key'] === 'string'
      ? req.headers['sec-websocket-key'].trim()
      : '';
    if (upgradeHeader !== 'websocket' || !wsKey) {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    const acceptKey = crypto
      .createHash('sha1')
      .update(`${wsKey}${WS_MAGIC_GUID}`, 'utf-8')
      .digest('base64');

    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey}`,
      '',
      '',
    ].join('\r\n');

    socket.setNoDelay(true);
    socket.setTimeout(0);
    socket.write(responseHeaders);

    const workspaceIdParam = parsedUrl.searchParams.get('workspaceId')?.trim() || null;
    const client: WsClientConn = {
      id: `ws_${++this.clientSeq}`,
      socket,
      workspaceId: workspaceIdParam,
      recvBuffer: head && head.byteLength > 0 ? Buffer.from(head) : Buffer.alloc(0),
      fragOpcode: null,
      fragChunks: [],
      fragTotalBytes: 0,
      closed: false,
      connectedAt: Date.now(),
    };

    this.clients.set(client.id, client);
    this.onClientCountChange?.();

    const cleanup = () => {
      this.cleanupClient(client);
    };

    socket.on('data', (chunk: Buffer) => {
      if (client.closed) return;
      client.recvBuffer =
        client.recvBuffer.byteLength > 0
          ? Buffer.concat([client.recvBuffer, chunk])
          : Buffer.from(chunk);
      this.drainClientFrames(client);
    });

    socket.on('close', cleanup);
    socket.on('end', cleanup);
    socket.on('error', () => {
      cleanup();
      try {
        socket.destroy();
      } catch {
        // Ignore
      }
    });

    if (client.recvBuffer.byteLength > 0) {
      this.drainClientFrames(client);
    }
  }

  private sendRawFrame(client: WsClientConn, frame: Buffer): void {
    if (client.closed || client.socket.destroyed || !client.socket.writable) return;
    try {
      client.socket.write(frame);
    } catch {
      this.terminateClient(client);
    }
  }

  private sendJson(client: WsClientConn, event: DaemonWsEvent): void {
    const payload = Buffer.from(JSON.stringify(event), 'utf-8');
    this.sendRawFrame(client, encodeWsFrame(OPCODE_TEXT, payload, true));
  }

  private closeClient(client: WsClientConn, code = 1000, reason = ''): void {
    if (client.closed) return;
    this.sendRawFrame(client, encodeCloseFrame(code, reason));
    this.cleanupClient(client);
    try {
      client.socket.end();
      client.socket.destroy();
    } catch {
      // Ignore
    }
  }

  /**
   * Single teardown funnel: marks the client closed, removes it from the
   * registry and fires onClientDisconnect exactly once (close frame, socket
   * close, error and terminate paths all funnel through here).
   */
  private cleanupClient(client: WsClientConn): void {
    if (client.closed) return;
    client.closed = true;
    this.clients.delete(client.id);
    this.onClientCountChange?.();
    this.onClientDisconnect?.(client.id);
  }

  private terminateClient(client: WsClientConn): void {
    this.cleanupClient(client);
    try {
      client.socket.end();
      client.socket.destroy();
    } catch {
      // Ignore
    }
  }

  private drainClientFrames(client: WsClientConn): void {
    while (!client.closed && client.recvBuffer.byteLength >= 2) {
      const buf = client.recvBuffer;
      const b0 = buf[0];
      const b1 = buf[1];

      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const len7 = b1 & 0x7f;

      if (rsv !== 0) {
        this.closeClient(client, 1002, 'Unsupported RSV bits');
        return;
      }

      // Per RFC 6455 section 5.1, all client-to-server frames MUST be masked
      if (!masked) {
        this.closeClient(client, 1002, 'Unmasked client frame');
        return;
      }

      let offset = 2;
      let payloadLen = len7;
      if (len7 === 126) {
        if (buf.byteLength < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (len7 === 127) {
        if (buf.byteLength < 10) return;
        const bigLen = buf.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_PAYLOAD_BYTES)) {
          this.closeClient(client, 1009, 'Payload too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
        this.closeClient(client, 1009, 'Payload too large');
        return;
      }

      const maskLen = masked ? 4 : 0;
      const frameEnd = offset + maskLen + payloadLen;
      if (buf.byteLength < frameEnd) {
        return;
      }

      const maskKey = buf.subarray(offset, offset + 4);
      const maskedPayload = buf.subarray(offset + 4, frameEnd);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i += 1) {
        payload[i] = maskedPayload[i] ^ maskKey[i & 3];
      }

      client.recvBuffer = buf.subarray(frameEnd);

      // Control frames (0x8..0xF) must not be fragmented and have payload <= 125 bytes
      if (opcode >= 0x8) {
        if (!fin || payloadLen > 125) {
          this.closeClient(client, 1002, 'Invalid control frame');
          return;
        }
        if (opcode === OPCODE_CLOSE) {
          const closeCode = payload.byteLength >= 2 ? payload.readUInt16BE(0) : 1000;
          this.closeClient(client, closeCode);
          return;
        }
        if (opcode === OPCODE_PING) {
          this.sendRawFrame(client, encodeWsFrame(OPCODE_PONG, payload, true));
          continue;
        }
        if (opcode === OPCODE_PONG) {
          continue;
        }
        this.closeClient(client, 1002, 'Unknown control opcode');
        return;
      }

      // Data frames (text, binary, continuation)
      if (opcode === OPCODE_TEXT || opcode === OPCODE_BINARY) {
        if (client.fragOpcode !== null) {
          this.closeClient(client, 1002, 'Unexpected new data frame during fragmentation');
          return;
        }
        if (fin) {
          if (opcode === OPCODE_TEXT) {
            this.handleClientTextMessage(client, payload.toString('utf-8'));
          }
        } else {
          client.fragOpcode = opcode;
          client.fragChunks = [payload];
          client.fragTotalBytes = payload.byteLength;
        }
      } else if (opcode === OPCODE_CONTINUATION) {
        if (client.fragOpcode === null) {
          this.closeClient(client, 1002, 'Unexpected continuation frame');
          return;
        }
        client.fragTotalBytes += payload.byteLength;
        if (client.fragTotalBytes > MAX_WS_PAYLOAD_BYTES) {
          this.closeClient(client, 1009, 'Fragmented message too large');
          return;
        }
        client.fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(client.fragChunks, client.fragTotalBytes);
          const originalOpcode = client.fragOpcode;
          client.fragOpcode = null;
          client.fragChunks = [];
          client.fragTotalBytes = 0;
          if (originalOpcode === OPCODE_TEXT) {
            this.handleClientTextMessage(client, full.toString('utf-8'));
          }
        }
      } else {
        this.closeClient(client, 1002, 'Unknown data opcode');
        return;
      }
    }
  }

  private handleClientTextMessage(client: WsClientConn, rawText: string): void {
    let parsed: ClientWsMessage;
    try {
      parsed = JSON.parse(rawText) as ClientWsMessage;
    } catch {
      return;
    }
    if (!parsed || typeof parsed.type !== 'string') return;

    if (parsed.type === 'ping') {
      this.sendJson(client, {
        type: 'pong',
        workspaceId: client.workspaceId || undefined,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    if (parsed.type === 'subscribe') {
      const nextWsId = typeof parsed.workspaceId === 'string' ? parsed.workspaceId.trim() : '';
      client.workspaceId = nextWsId || null;
      this.onClientCountChange?.();
      return;
    }

    if (
      parsed.type === 'fleet.preview.subscribe' ||
      parsed.type === 'fleet.preview.unsubscribe' ||
      parsed.type === 'fleet.takeover.input' ||
      parsed.type === 'fleet.takeover.pause' ||
      parsed.type === 'fleet.takeover.resume'
    ) {
      this.onClientMessage?.(client.id, client.workspaceId, parsed);
      return;
    }

    if (parsed.type === 'editor.context_sync') {
      const wsId =
        (typeof parsed.workspaceId === 'string' ? parsed.workspaceId.trim() : '') ||
        client.workspaceId ||
        '';
      if (wsId && parsed.context && typeof parsed.context === 'object') {
        const normalized: EditorContextPayload = {
          clientId: parsed.context.clientId,
          clientType: parsed.context.clientType,
          activeFilePath: parsed.context.activeFilePath ?? null,
          selectionText: parsed.context.selectionText,
          selectionMeta: parsed.context.selectionMeta ?? null,
          oneHopLinks: Array.isArray(parsed.context.oneHopLinks)
            ? parsed.context.oneHopLinks.map(String)
            : undefined,
          updatedAt: parsed.context.updatedAt || new Date().toISOString(),
        };
        this.onEditorContextSync?.(wsId, normalized);
      }
    }
  }

  /**
   * Broadcast a DaemonWsEvent frame scoped to `event.workspaceId`
   * (or to all authenticated clients when `event.workspaceId` is unset).
   */
  broadcast(event: DaemonWsEvent): void {
    if (this.clients.size === 0) return;
    const frame = encodeWsFrame(
      OPCODE_TEXT,
      Buffer.from(JSON.stringify(event), 'utf-8'),
      true
    );
    const targetWsId = event.workspaceId?.trim() || '';

    for (const client of this.clients.values()) {
      if (client.closed) continue;
      if (!targetWsId) {
        this.sendRawFrame(client, frame);
      } else if (
        client.workspaceId === targetWsId ||
        client.workspaceId === null ||
        client.workspaceId === '*'
      ) {
        this.sendRawFrame(client, frame);
      }
    }
  }

  /**
   * Push an event to one specific client (used for per-worker preview frames
   * that must not be broadcast to every workspace viewer).
   */
  sendToClient(clientId: string, event: DaemonWsEvent): boolean {
    const client = this.clients.get(clientId);
    if (!client || client.closed) return false;
    this.sendJson(client, event);
    return true;
  }

  countClientsForWorkspace(workspaceId: string): number {
    let count = 0;
    for (const client of this.clients.values()) {
      if (!client.closed && client.workspaceId === workspaceId) {
        count += 1;
      }
    }
    return count;
  }

  getClientCount(): number {
    return this.clients.size;
  }

  closeAll(): void {
    for (const client of Array.from(this.clients.values())) {
      this.closeClient(client, 1001, 'Daemon shutting down');
    }
    this.clients.clear();
  }}
