import crypto from 'node:crypto';
import type { WsTicketResponse } from '@synapse/shared-protocol';

const ALLOWED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Generate a cryptographically secure 256-bit hex Bearer token.
 */
export function generateBearerToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Constant-time token verification to prevent timing side-channels.
 */
export function verifyBearerToken(
  expectedToken: string,
  candidateToken: string | null | undefined
): boolean {
  if (!expectedToken || typeof candidateToken !== 'string' || candidateToken.length === 0) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedToken, 'utf-8');
  const candidateBuf = Buffer.from(candidateToken, 'utf-8');
  if (expectedBuf.byteLength !== candidateBuf.byteLength) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, candidateBuf);
}

/**
 * Extract the token from an HTTP Authorization: Bearer <token> header.
 */
export function extractBearerToken(
  authHeader: string | string[] | undefined
): string | null {
  const raw = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = trimmed.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  const token = match[1].trim();
  return token.length > 0 ? token : null;
}

/**
 * Strictly validate HTTP / WebSocket Origin headers against local loopback and trusted desktop origins.
 * - Missing/empty Origin is allowed (Node scripts, CLI tools, native desktop backends).
 * - Allowed origins: http(s)://127.0.0.1[:port], http(s)://localhost[:port],
 *   http(s)://[::1][:port], and app://obsidian.md.
 * - All external web origins and "null" are rejected.
 */
export function isAllowedDaemonOrigin(
  originHeader: string | string[] | undefined
): boolean {
  if (originHeader === undefined) return true;
  if (Array.isArray(originHeader)) {
    if (originHeader.length === 0) return true;
    if (originHeader.length > 1) return false;
    return isAllowedDaemonOrigin(originHeader[0]);
  }

  const trimmed = originHeader.trim();
  if (!trimmed) return true;

  const lower = trimmed.toLowerCase();
  if (lower === 'app://obsidian.md' || lower === 'synapse-app://app' || lower.startsWith('synapse-app://')) {
    return true;
  }
  if (lower === 'null') return false;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  if (parsed.username || parsed.password) {
    return false;
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return false;
  }

  return ALLOWED_LOCAL_HOSTS.has(parsed.hostname.toLowerCase());
}

/**
 * Single-use, short-TTL ticket store for browser/renderer WebSocket upgrades.
 */
export class WsTicketManager {
  private readonly tickets = new Map<string, number>();

  constructor(private readonly defaultTtlMs = 60_000) {}

  private pruneExpired(nowMs = Date.now()): void {
    for (const [ticket, expiresAtMs] of this.tickets.entries()) {
      if (expiresAtMs <= nowMs) {
        this.tickets.delete(ticket);
      }
    }
  }

  issueTicket(ttlMs = this.defaultTtlMs): WsTicketResponse {
    const nowMs = Date.now();
    this.pruneExpired(nowMs);
    const effectiveTtl = Math.max(1_000, Math.min(300_000, Math.floor(ttlMs)));
    const expiresAtMs = nowMs + effectiveTtl;
    const ticket = `wst_${crypto.randomBytes(24).toString('hex')}`;
    this.tickets.set(ticket, expiresAtMs);
    return {
      ticket,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  consumeTicket(ticket: string | null | undefined): boolean {
    if (typeof ticket !== 'string' || ticket.length === 0) return false;
    const nowMs = Date.now();
    this.pruneExpired(nowMs);
    const expiresAtMs = this.tickets.get(ticket);
    if (expiresAtMs === undefined) return false;
    this.tickets.delete(ticket);
    return expiresAtMs > nowMs;
  }

  size(): number {
    this.pruneExpired();
    return this.tickets.size;
  }

  clear(): void {
    this.tickets.clear();
  }
}

export class DaemonAuthManager {
  readonly token: string;
  readonly wsTickets: WsTicketManager;

  constructor(options?: { token?: string; wsTicketTtlMs?: number }) {
    this.token = options?.token?.trim() || generateBearerToken();
    this.wsTickets = new WsTicketManager(options?.wsTicketTtlMs ?? 60_000);
  }

  verifyHeader(authHeader: string | string[] | undefined): boolean {
    return verifyBearerToken(this.token, extractBearerToken(authHeader));
  }

  verifyToken(candidateToken: string | null | undefined): boolean {
    return verifyBearerToken(this.token, candidateToken);
  }

  issueWsTicket(ttlMs?: number): WsTicketResponse {
    return this.wsTickets.issueTicket(ttlMs);
  }

  consumeWsTicket(ticket: string | null | undefined): boolean {
    return this.wsTickets.consumeTicket(ticket);
  }
}
