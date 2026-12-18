import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  VaultAgentAccessPolicy,
  VaultApiKeyCheckResult,
  VaultApiProtocol,
  VaultAuditEvent,
  VaultAutofillRequest,
  VaultCredentialCategory,
  VaultEntryMeta,
  VaultEntryUpsertRequest,
  VaultHealthIssue,
  VaultHealthReportResponse,
  VaultRiskLevel,
} from '@synapse/shared-protocol';

/**
 * VeloVault — zero-knowledge local credential vault.
 *
 * Security model (red lines):
 *  1. Strong at-rest encryption: scryptSync KDF (N=2^17) + AES-256-GCM authenticated
 *     encryption. The derived key lives in a single Buffer that is zeroed on lock.
 *  2. Zero plaintext into LLM context: `lookup` / `listEntries` only ever return
 *     metadata (`VaultEntryMeta`). Plaintext only leaves the vault through the
 *     explicit `revealEntry` API (human "view" action) or inside the daemon-side
 *     blind-fill executor.
 *  3. Domain binding: `hostnameMatchesDomain` enforces eTLD+1 / hostname whitelist
 *     matching before any blind fill.
 */

const VAULT_FILE_VERSION = 1;
const SCRYPT_N = 1 << 17;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;
const SALT_LEN = 16;
const GCM_IV_LEN = 12;

export interface VaultCredential {
  id: string;
  title: string;
  category: VaultCredentialCategory;
  domains: string[];
  username: string;
  password: string;
  totpSecret?: string;
  riskLevel: VaultRiskLevel;
  agentAccess?: VaultAgentAccessPolicy;
  apiProvider?: string;
  apiBaseUrl?: string;
  apiProtocol?: VaultApiProtocol;
  apiModel?: string;
  apiKeyCheck?: VaultApiKeyCheckResult;
  notes?: string;
  updatedAt: string;
}

export interface VeloVaultOptions {
  /** Absolute path of the encrypted vault file. */
  filePath: string;
}

interface PersistedVaultFile {
  version: number;
  kdf: {
    algorithm: 'scrypt';
    N: number;
    r: number;
    p: number;
    salt: string;
  };
  verifier: string;
  cipher: {
    iv: string;
    tag: string;
    data: string;
  };
}

const CATEGORY_VALUES: VaultCredentialCategory[] = ['web', 'app', 'api_key', 'note'];
const RISK_VALUES: VaultRiskLevel[] = ['low', 'normal', 'high'];
const AGENT_ACCESS_VALUES: VaultAgentAccessPolicy[] = ['allow', 'ask', 'deny'];

function normalizeCategory(raw: unknown): VaultCredentialCategory {
  const v = String(raw || 'web').trim() as VaultCredentialCategory;
  return CATEGORY_VALUES.includes(v) ? v : 'web';
}

function normalizeRiskLevel(raw: unknown): VaultRiskLevel {
  const v = String(raw || 'normal').trim() as VaultRiskLevel;
  return RISK_VALUES.includes(v) ? v : 'normal';
}

export function resolveAgentAccess(
  entry: Pick<VaultCredential, 'agentAccess' | 'riskLevel'>
): VaultAgentAccessPolicy {
  if (entry.agentAccess && AGENT_ACCESS_VALUES.includes(entry.agentAccess)) {
    return entry.agentAccess;
  }
  return entry.riskLevel === 'high' ? 'ask' : 'allow';
}

function normalizeAgentAccess(
  raw: unknown,
  riskLevel: VaultRiskLevel
): VaultAgentAccessPolicy {
  const v = String(raw || '').trim() as VaultAgentAccessPolicy;
  if (AGENT_ACCESS_VALUES.includes(v)) return v;
  return riskLevel === 'high' ? 'ask' : 'allow';
}

function normalizeDomains(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const item of raw) {
    const clean = String(item || '').trim().toLowerCase();
    if (!clean) continue;
    out.add(clean);
  }
  return Array.from(out);
}

function makeId(prefix = 'vault'): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

/* -------------------------------------------------------------------------- */
/*  RFC 4648 base32 (TOTP secrets)                                             */
/* -------------------------------------------------------------------------- */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function decodeBase32(input: string): Buffer {
  const cleaned = String(input || '')
    .toUpperCase()
    .replace(/[\s=]+/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue; // skip stray characters (some exports add spaces)
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/* -------------------------------------------------------------------------- */
/*  RFC 6238 TOTP (pure Node crypto, zero external deps)                       */
/* -------------------------------------------------------------------------- */

/**
 * Compute an RFC 6238 TOTP code.
 * `secret` may be raw bytes (Buffer) or a base32 string.
 * RFC 6238 test vectors use the raw ASCII secret "12345678901234567890".
 */
export function computeTotp(
  secret: string | Buffer,
  timeMs: number = Date.now(),
  stepSec: number = 30,
  digits: number = 6
): string {
  const key = Buffer.isBuffer(secret) ? secret : decodeBase32(secret);
  const counter = Math.floor(timeMs / 1000 / stepSec);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    (hmac[offset + 1] << 16) |
    (hmac[offset + 2] << 8) |
    hmac[offset + 3];
  const modulus = 10 ** digits;
  return String(binary % modulus).padStart(digits, '0');
}

/** Seconds until the current TOTP window rolls over. */
export function totpSecondsRemaining(stepSec = 30, timeMs = Date.now()): number {
  const elapsed = Math.floor(timeMs / 1000);
  return stepSec - (elapsed % stepSec);
}

/* -------------------------------------------------------------------------- */
/*  Domain binding helpers (anti-phishing)                                     */
/* -------------------------------------------------------------------------- */

/** Extract a lowercased hostname from an absolute URL (returns '' when invalid). */
export function urlHostname(rawUrl: string): string {
  const clean = String(rawUrl || '').trim();
  if (!clean) return '';
  try {
    const u = new URL(clean.startsWith('http://') || clean.startsWith('https://') ? clean : `https://${clean}`);
    return u.hostname.toLowerCase();
  } catch {
    // bare hostname fallback
    const hostOnly = clean.replace(/^[a-z]+:\/\//i, '').split('/')[0].split('?')[0].split('#')[0];
    return hostOnly.split(':')[0].toLowerCase();
  }
}

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'com.cn',
  'gov.cn',
  'edu.cn',
  'org.cn',
  'net.cn',
  'ac.cn',
  'mil.cn',
  'co.uk',
  'org.uk',
  'gov.uk',
  'ac.uk',
  'co.jp',
  'ne.jp',
  'or.jp',
  'go.jp',
  'com.hk',
  'edu.hk',
  'gov.hk',
  'com.tw',
  'edu.tw',
  'gov.tw',
  'com.au',
  'com.sg',
  'co.kr',
  'com.br',
  'co.in',
]);

/**
 * Practical eTLD+1 extraction supporting common two-label country-code suffixes
 * such as `.gov.cn`, `.com.cn`, `.edu.cn`, `.co.uk`, `.co.jp`, etc.
 */
export function registrableDomain(hostname: string): string {
  const clean = String(hostname || '').toLowerCase().replace(/^\./, '');
  if (!clean) return '';
  const labels = clean.split('.');
  if (labels.length <= 2) return clean;
  const lastTwo = labels.slice(-2).join('.');
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo) && labels.length >= 3) {
    return labels.slice(-3).join('.');
  }
  return lastTwo;
}

/**
 * Strict whitelist match used before any blind fill:
 *  - exact hostname equality, or
 *  - the page hostname is a subdomain of a bound domain (suffix match on label
 *    boundaries, so "github.com.evil.net" never matches "github.com").
 */
export function hostnameMatchesDomain(pageHostname: string, domains: string[]): boolean {
  const page = String(pageHostname || '').toLowerCase().replace(/^\./, '');
  if (!page) return false;
  const list = normalizeDomains(domains);
  if (list.length === 0) return false;
  for (const raw of list) {
    const bound = raw.replace(/^https?:\/\//i, '').replace(/^www\./, '').split('/')[0].split(':')[0].toLowerCase().replace(/^\./, '');
    if (!bound) continue;
    if (page === bound) return true;
    if (page.endsWith(`.${bound}`)) return true;
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/*  Bitwarden JSON export parser                                               */
/* -------------------------------------------------------------------------- */

export interface BitwardenImportResult {
  imported: number;
  skipped: number;
}

const HIGH_RISK_PATTERNS =
  /网银|银行|bank|paypal|alipay|微信支付|支付宝|云[\s_]?root|root[\s_]?云|控制台|后台管理|core[\s_]?admin/i;

function detectRiskFromTitle(title: string, notes?: string): VaultRiskLevel {
  const text = `${title || ''} ${notes || ''}`;
  if (HIGH_RISK_PATTERNS.test(text)) return 'high';
  return 'normal';
}

/**
 * Parse a Bitwarden "vault.json" export (encrypted: false) into vault entries.
 * Only login items are imported; passwords are stored as-is into the encrypted
 * vault — nothing touches disk or LLM context in plaintext.
 */
export function parseBitwardenExport(
  exportJson: string
): { entries: VaultCredential[]; importable: number; skipped: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(exportJson || ''));
  } catch {
    throw new Error('Bitwarden 导出文件不是有效的 JSON');
  }
  const root = (parsed && typeof parsed === 'object' ? parsed : {}) as Record<string, unknown>;
  const items = Array.isArray(root.items) ? root.items : [];
  const entries: VaultCredential[] = [];
  let skipped = 0;
  for (const item of items) {
    if (!item || typeof item !== 'object') {
      skipped += 1;
      continue;
    }
    const rec = item as Record<string, unknown>;
    const login = rec.login && typeof rec.login === 'object' ? (rec.login as Record<string, unknown>) : null;
    if (!login) {
      skipped += 1;
      continue;
    }
    const title = String(rec.name || '').trim();
    if (!title) {
      skipped += 1;
      continue;
    }
    const uris = Array.isArray(login.uris) ? (login.uris as Array<Record<string, unknown>>) : [];
    const domainSet = new Set<string>();
    for (const u of uris) {
      const host = urlHostname(String(u.uri || ''));
      if (!host || host === 'about:blank' || host.startsWith('index.html')) continue;
      const reg = registrableDomain(host);
      if (reg) domainSet.add(reg);
    }
    const domains = Array.from(domainSet);
    const hasUsername = String(login.username || '').trim().length > 0;
    const hasSecret = String(login.password || '').trim().length > 0;
    // Skip completely empty items (no username AND no password AND no totp)
    if (!hasUsername && !hasSecret && !String(login.totp || '').trim()) {
      skipped += 1;
      continue;
    }
    entries.push({
      id: makeId('bw'),
      title,
      category: domains.length > 0 ? 'web' : 'app',
      domains,
      username: String(login.username || '').trim(),
      password: String(login.password || ''),
      totpSecret: String(login.totp || '').trim() || undefined,
      riskLevel: detectRiskFromTitle(title, typeof rec.notes === 'string' ? rec.notes : undefined),
      notes: typeof rec.notes === 'string' ? rec.notes : undefined,
      updatedAt: new Date().toISOString(),
    });
  }
  return { entries, importable: entries.length, skipped };
}

/* -------------------------------------------------------------------------- */
/*  Output redaction (PrivacyGuard-style live replacement)                     */
/* -------------------------------------------------------------------------- */

/**
 * Replace every occurrence of the given secret values with `[REDACTED_SECRET]`.
 * Used by run_command stdout/stderr sanitization before tool output reaches
 * the LLM. Longest-first ordering prevents partial overlaps.
 */
export function redactKnownSecrets(text: string, secrets: string[]): string {
  const clean = String(text ?? '');
  const expanded = new Set<string>();
  for (const raw of secrets) {
    if (typeof raw !== 'string' || raw.length < 4) continue;
    expanded.add(raw);
    if (raw.length >= 6) {
      const encoded = encodeURIComponent(raw);
      if (encoded !== raw) expanded.add(encoded);
      const b64 = Buffer.from(raw, 'utf-8').toString('base64');
      if (b64.length >= 6 && b64 !== raw) expanded.add(b64);
    }
  }
  const values = Array.from(expanded).sort((a, b) => b.length - a.length);
  if (values.length === 0) return clean;
  let out = clean;
  for (const value of values) {
    if (!value) continue;
    out = out.split(value).join('[REDACTED_SECRET]');
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/*  VeloVault                                                                  */
/* -------------------------------------------------------------------------- */

export class VeloVault {
  private readonly filePath: string;
  private key: Buffer | null = null;
  private salt: Buffer | null = null;
  private entries: VaultCredential[] = [];
  private dirty = false;

  constructor(options: VeloVaultOptions) {
    this.filePath = options.filePath;
  }

  /* ---------- lifecycle ---------- */

  get isUnlocked(): boolean {
    return this.key !== null;
  }

  get exists(): boolean {
    return fs.existsSync(this.filePath);
  }

  status(): { exists: boolean; unlocked: boolean; entryCount: number } {
    // Never decrypt on status polling: count is only exposed while unlocked.
    return {
      exists: this.exists,
      unlocked: this.isUnlocked,
      entryCount: this.isUnlocked ? this.entries.length : 0,
    };
  }

  /**
   * Create a brand-new vault protected by `masterPassword`.
   * Refuses to silently overwrite an existing vault file.
   */
  init(masterPassword: string): void {
    if (this.exists) {
      throw new Error('密码库文件已存在，请使用 unlock 解锁');
    }
    if (!masterPassword || masterPassword.length < 8) {
      throw new Error('主密码至少需要 8 个字符');
    }
    const salt = crypto.randomBytes(SALT_LEN);
    this.salt = salt;
    const key = crypto.scryptSync(masterPassword, salt, KEY_LEN, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: 512 * 1024 * 1024,
    });
    this.key = key;
    this.entries = [];
    this.dirty = true;
    this.persist();
  }

  /**
   * Unlock with the master password. Returns false on wrong password
   * (constant-time verifier comparison, no plaintext leak).
   */
  unlock(masterPassword: string): boolean {
    if (!this.exists) {
      throw new Error('密码库尚未初始化，请先设置主密码');
    }
    let file: PersistedVaultFile;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf-8');
      file = JSON.parse(raw) as PersistedVaultFile;
    } catch {
      throw new Error('密码库文件已损坏');
    }
    if (!file?.kdf?.salt || !file.verifier || !file.cipher?.data) {
      throw new Error('密码库文件格式不正确');
    }
    const salt = Buffer.from(file.kdf.salt, 'hex');
    const key = crypto.scryptSync(masterPassword, salt, KEY_LEN, {
      N: file.kdf.N || SCRYPT_N,
      r: file.kdf.r || SCRYPT_R,
      p: file.kdf.p || SCRYPT_P,
      maxmem: 512 * 1024 * 1024,
    });
    this.salt = salt;
    const verifier = crypto.createHash('sha256').update(key).digest('hex');
    const a = Buffer.from(verifier, 'hex');
    const b = Buffer.from(file.verifier, 'hex');
    const ok =
      a.length === b.length &&
      a.length > 0 &&
      crypto.timingSafeEqual(a, b);
    if (!ok) {
      key.fill(0);
      return false;
    }
    try {
      const iv = Buffer.from(file.cipher.iv, 'hex');
      const tag = Buffer.from(file.cipher.tag, 'hex');
      const data = Buffer.from(file.cipher.data, 'hex');
      const plain = crypto.createDecipheriv('aes-256-gcm', key, iv);
      plain.setAuthTag(tag);
      const entriesJson = Buffer.concat([plain.update(data), plain.final()]).toString('utf-8');
      this.entries = JSON.parse(entriesJson) as VaultCredential[];
    } catch {
      key.fill(0);
      throw new Error('密码库解密失败（主密码错误或文件已损坏）');
    }
    this.key = key;
    return true;
  }

  /**
   * Constant-time master password verification against the on-disk verifier
   * without mutating live vault state. Required before sensitive operations
   * such as full-vault export.
   */
  verifyMasterPassword(masterPassword: string): boolean {
    if (!this.exists || !masterPassword) return false;
    let file: PersistedVaultFile;
    try {
      file = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as PersistedVaultFile;
    } catch {
      return false;
    }
    if (!file?.kdf?.salt || !file.verifier) return false;
    const salt = Buffer.from(file.kdf.salt, 'hex');
    const key = crypto.scryptSync(masterPassword, salt, KEY_LEN, {
      N: file.kdf.N || SCRYPT_N,
      r: file.kdf.r || SCRYPT_R,
      p: file.kdf.p || SCRYPT_P,
      maxmem: 512 * 1024 * 1024,
    });
    const verifier = crypto.createHash('sha256').update(key).digest('hex');
    key.fill(0);
    const a = Buffer.from(verifier, 'hex');
    const b = Buffer.from(file.verifier, 'hex');
    return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
  }

  /** Lock the vault and zero the derived key buffer in memory. */
  lock(): void {
    if (this.key) {
      this.key.fill(0);
      this.key = null;
    }
    this.entries = [];
  }

  /* ---------- persistence ---------- */

  private persist(): void {
    if (!this.key) {
      throw new Error('密码库未解锁，无法写入');
    }
    const payload = JSON.stringify(this.entries || []);
    const iv = crypto.randomBytes(GCM_IV_LEN);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([cipher.update(payload, 'utf-8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const verifier = crypto.createHash('sha256').update(this.key).digest('hex');
    const file: PersistedVaultFile = {
      version: VAULT_FILE_VERSION,
      kdf: {
        algorithm: 'scrypt',
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P,
        salt: '',
      },
      verifier,
      cipher: {
        iv: iv.toString('hex'),
        tag: tag.toString('hex'),
        data: data.toString('hex'),
      },
    };
    // Salt must stay stable across unlocks: keep the on-disk salt when the
    // vault was unlocked from an existing file, otherwise use the salt
    // generated at init time (or read the previous file's salt).
    if (this.salt) {
      file.kdf.salt = this.salt.toString('hex');
    } else if (this.exists) {
      try {
        const prev = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as PersistedVaultFile;
        if (prev?.kdf?.salt) file.kdf.salt = prev.kdf.salt;
      } catch {
        // first write
      }
    }
    if (!file.kdf.salt) {
      file.kdf.salt = crypto.randomBytes(SALT_LEN).toString('hex');
    }
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(file), { mode: 0o600 });
    fs.renameSync(tmpPath, this.filePath);
    this.dirty = false;
  }

  private ensureUnlocked(): void {
    if (!this.key) {
      throw new Error('密码库未解锁，请先在桌面端解锁 VeloVault');
    }
  }

  /* ---------- CRUD ---------- */

  private toMeta(entry: VaultCredential): VaultEntryMeta {
    return {
      entryId: entry.id,
      title: entry.title,
      category: entry.category,
      domains: entry.domains,
      username: entry.username,
      hasPassword: entry.password.length > 0,
      hasTotp: Boolean(entry.totpSecret),
      riskLevel: entry.riskLevel,
      agentAccess: resolveAgentAccess(entry),
      apiProvider: entry.apiProvider,
      apiBaseUrl: entry.apiBaseUrl,
      apiProtocol: entry.apiProtocol,
      apiModel: entry.apiModel,
      apiKeyCheck: entry.apiKeyCheck,
      notes: entry.notes,
      updatedAt: entry.updatedAt,
    };
  }

  /** Metadata-only listing (safe for LLM-facing surfaces). */
  listEntries(): VaultEntryMeta[] {
    this.ensureUnlocked();
    return [...this.entries]
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
      .map((e) => this.toMeta(e));
  }

  /** Search by domain or free text — metadata only, never plaintext. */
  lookup(queryOrDomain: string): VaultEntryMeta[] {
    this.ensureUnlocked();
    const q = String(queryOrDomain || '').trim().toLowerCase();
    if (!q) return this.listEntries();
    const hostOnly = urlHostname(q) || q;
    return this.entries
      .filter((e) => {
        if (e.title.toLowerCase().includes(q)) return true;
        if (e.username.toLowerCase().includes(q)) return true;
        if ((e.domains || []).some((d) => d.includes(q) || d.includes(hostOnly))) return true;
        if ((e.apiProvider || '').toLowerCase().includes(q)) return true;
        if ((e.apiBaseUrl || '').toLowerCase().includes(q)) return true;
        if ((e.apiModel || '').toLowerCase().includes(q)) return true;
        if ((e.notes || '').toLowerCase().includes(q)) return true;
        return false;
      })
      .map((e) => this.toMeta(e));
  }

  getEntry(id: string): VaultCredential | null {
    this.ensureUnlocked();
    return this.entries.find((e) => e.id === id) || null;
  }

  /** Explicit human "view" action — the only metadata-free path to plaintext. */
  revealEntry(id: string): VaultCredential | null {
    return this.getEntry(id);
  }

  addEntry(input: VaultEntryUpsertRequest): VaultCredential {
    this.ensureUnlocked();
    const title = String(input.title || '').trim();
    if (!title) throw new Error('title is required');
    const riskLevel = normalizeRiskLevel(input.riskLevel);
    const category = normalizeCategory(input.category);
    const apiBaseUrl = input.apiBaseUrl ? String(input.apiBaseUrl).trim() : undefined;
    const rawDomains = normalizeDomains(input.domains);
    if (rawDomains.length === 0 && apiBaseUrl) {
      const host = urlHostname(apiBaseUrl);
      if (host) rawDomains.push(host);
    }
    const entry: VaultCredential = {
      id: makeId(),
      title: title.slice(0, 120),
      category,
      domains: rawDomains,
      username: String(input.username || '').trim(),
      password: String(input.password || ''),
      totpSecret: input.totpSecret ? String(input.totpSecret).trim() : undefined,
      riskLevel,
      agentAccess: normalizeAgentAccess(input.agentAccess, riskLevel),
      apiProvider: input.apiProvider ? String(input.apiProvider).trim().toLowerCase() : undefined,
      apiBaseUrl,
      apiProtocol:
        input.apiProtocol === 'anthropic' || input.apiProtocol === 'gemini' || input.apiProtocol === 'openai'
          ? input.apiProtocol
          : undefined,
      apiModel: input.apiModel ? String(input.apiModel).trim() : undefined,
      notes: input.notes ? String(input.notes) : undefined,
      updatedAt: new Date().toISOString(),
    };
    this.entries.push(entry);
    this.persist();
    return entry;
  }

  updateEntry(id: string, patch: Partial<VaultEntryUpsertRequest>): VaultCredential {
    this.ensureUnlocked();
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) throw new Error(`未找到凭据条目: ${id}`);
    if (patch.title !== undefined) {
      const t = String(patch.title).trim();
      if (!t) throw new Error('title cannot be empty');
      entry.title = t.slice(0, 120);
    }
    if (patch.category !== undefined) entry.category = normalizeCategory(patch.category);
    if (patch.domains !== undefined) entry.domains = normalizeDomains(patch.domains);
    if (patch.username !== undefined) entry.username = String(patch.username).trim();
    if (patch.password !== undefined) entry.password = String(patch.password);
    if (patch.totpSecret !== undefined) {
      entry.totpSecret = patch.totpSecret ? String(patch.totpSecret).trim() : undefined;
    }
    if (patch.riskLevel !== undefined) entry.riskLevel = normalizeRiskLevel(patch.riskLevel);
    if (patch.agentAccess !== undefined) {
      entry.agentAccess = normalizeAgentAccess(patch.agentAccess, entry.riskLevel);
    }
    if (patch.apiProvider !== undefined) {
      entry.apiProvider = patch.apiProvider ? String(patch.apiProvider).trim().toLowerCase() : undefined;
    }
    if (patch.apiBaseUrl !== undefined) {
      entry.apiBaseUrl = patch.apiBaseUrl ? String(patch.apiBaseUrl).trim() : undefined;
      if (entry.domains.length === 0 && entry.apiBaseUrl) {
        const host = urlHostname(entry.apiBaseUrl);
        if (host) entry.domains = [host];
      }
    }
    if (patch.apiProtocol !== undefined) {
      entry.apiProtocol =
        patch.apiProtocol === 'anthropic' || patch.apiProtocol === 'gemini' || patch.apiProtocol === 'openai'
          ? patch.apiProtocol
          : undefined;
    }
    if (patch.apiModel !== undefined) {
      entry.apiModel = patch.apiModel ? String(patch.apiModel).trim() : undefined;
    }
    if (patch.notes !== undefined) entry.notes = patch.notes ? String(patch.notes) : undefined;
    entry.updatedAt = new Date().toISOString();
    this.persist();
    return entry;
  }

  /** Persist the latest live API key verification result (metadata only, zero secrets). */
  recordApiKeyCheck(id: string, check: VaultApiKeyCheckResult): VaultEntryMeta | null {
    this.ensureUnlocked();
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) return null;
    entry.apiKeyCheck = check;
    this.persist();
    return this.toMeta(entry);
  }

  deleteEntry(id: string): boolean {
    this.ensureUnlocked();
    const idx = this.entries.findIndex((e) => e.id === id);
    if (idx < 0) return false;
    this.entries.splice(idx, 1);
    this.persist();
    return true;
  }

  /** Current 6-digit TOTP code for an entry (daemon/app surface only). */
  totpFor(id: string): { code: string; expiresAtMs: number } | null {
    const entry = this.getEntry(id);
    if (!entry?.totpSecret) return null;
    const now = Date.now();
    const code = computeTotp(entry.totpSecret, now);
    const stepSec = totpSecondsRemaining(30, now);
    return { code, expiresAtMs: now + stepSec * 1000 };
  }

  /** Import Bitwarden entries; returns imported/skipped counts. */
  importBitwarden(exportJson: string): BitwardenImportResult {
    this.ensureUnlocked();
    const { entries, skipped } = parseBitwardenExport(exportJson);
    const existing = new Set(this.entries.map((e) => `${e.title}|${e.username}`));
    let imported = 0;
    let dedupeSkipped = 0;
    for (const entry of entries) {
      const dedupeKey = `${entry.title}|${entry.username}`;
      if (existing.has(dedupeKey)) {
        dedupeSkipped += 1;
        continue;
      }
      existing.add(dedupeKey);
      this.entries.push(entry);
      imported += 1;
    }
    if (imported > 0) this.persist();
    return { imported, skipped: skipped + dedupeSkipped };
  }

  /**
   * Export full vault as standard Bitwarden-compatible JSON (encrypted: false).
   * Always re-verifies the master password before releasing plaintext.
   */
  exportBitwardenJson(masterPassword: string): { json: string; entryCount: number } {
    this.ensureUnlocked();
    if (!this.verifyMasterPassword(masterPassword)) {
      throw new Error('主密码验证失败，已拒绝导出');
    }
    const items = this.entries.map((entry) => {
      if (entry.category === 'note') {
        return {
          id: entry.id,
          type: 2,
          name: entry.title,
          notes: entry.notes || entry.password || '',
          secureNote: { type: 0 },
        };
      }
      const uris = (entry.domains || []).map((d) => ({
        match: null,
        uri: /^https?:\/\//i.test(d) ? d : `https://${d}`,
      }));
      return {
        id: entry.id,
        type: 1,
        name: entry.title,
        notes: entry.notes || null,
        login: {
          uris,
          username: entry.username || null,
          password: entry.password || null,
          totp: entry.totpSecret || null,
        },
      };
    });
    const payload = {
      encrypted: false,
      folders: [],
      items,
    };
    return {
      json: JSON.stringify(payload, null, 2),
      entryCount: items.length,
    };
  }

  /**
   * Export the raw AES-256-GCM encrypted vault file after verifying the master password.
   */
  exportEncryptedBackup(masterPassword: string): { raw: string; entryCount: number } {
    this.ensureUnlocked();
    if (!this.verifyMasterPassword(masterPassword)) {
      throw new Error('主密码验证失败，已拒绝导出');
    }
    const raw = fs.readFileSync(this.filePath, 'utf-8');
    return { raw, entryCount: this.entries.length };
  }

  /**
   * Export full vault as UTF-8 BOM CSV compatible with Excel, Numbers, Chrome,
   * Apple Passwords, and Bitwarden. Always re-verifies the master password first.
   */
  exportCsv(masterPassword: string): { csv: string; entryCount: number } {
    this.ensureUnlocked();
    if (!this.verifyMasterPassword(masterPassword)) {
      throw new Error('主密码验证失败，已拒绝导出');
    }
    const esc = (raw: string): string => {
      const s = String(raw ?? '');
      if (/[",\r\n]/.test(s)) {
        return `"${s.replace(/"/g, '""')}"`;
      }
      return s;
    };
    const header = ['name', 'url', 'username', 'password', 'totp', 'category', 'agent_access', 'notes'];
    const rows: string[] = [header.join(',')];
    for (const entry of this.entries) {
      const firstDomain = (entry.domains || [])[0] || '';
      const url = firstDomain
        ? /^https?:\/\//i.test(firstDomain)
          ? firstDomain
          : `https://${firstDomain}`
        : '';
      rows.push(
        [
          esc(entry.title),
          esc(url),
          esc(entry.username),
          esc(entry.password),
          esc(entry.totpSecret || ''),
          esc(entry.category),
          esc(resolveAgentAccess(entry)),
          esc(entry.notes || ''),
        ].join(',')
      );
    }
    // UTF-8 BOM ensures Excel on macOS/Windows renders Chinese characters cleanly.
    return {
      csv: `\uFEFF${rows.join('\r\n')}\r\n`,
      entryCount: this.entries.length,
    };
  }

  /**
   * Decrypt a VeloVault `.enc` backup file using its own master password and
   * merge non-duplicate entries into the currently unlocked vault.
   */
  restoreEncryptedBackup(backupContent: string, backupPassword: string): BitwardenImportResult {
    this.ensureUnlocked();
    if (!backupPassword) {
      throw new Error('请输入该加密备份对应的主密码');
    }
    let file: PersistedVaultFile;
    try {
      file = JSON.parse(String(backupContent || '').trim()) as PersistedVaultFile;
    } catch {
      throw new Error('备份文件不是有效的 VeloVault 加密格式');
    }
    if (!file?.kdf?.salt || !file.verifier || !file.cipher?.iv || !file.cipher?.tag || !file.cipher?.data) {
      throw new Error('备份文件结构不完整或已损坏');
    }
    const salt = Buffer.from(file.kdf.salt, 'hex');
    const key = crypto.scryptSync(backupPassword, salt, KEY_LEN, {
      N: file.kdf.N || SCRYPT_N,
      r: file.kdf.r || SCRYPT_R,
      p: file.kdf.p || SCRYPT_P,
      maxmem: 512 * 1024 * 1024,
    });
    const verifier = crypto.createHash('sha256').update(key).digest('hex');
    const a = Buffer.from(verifier, 'hex');
    const b = Buffer.from(file.verifier, 'hex');
    const ok = a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
    if (!ok) {
      key.fill(0);
      throw new Error('加密备份的主密码不正确，无法解密');
    }
    let restored: VaultCredential[];
    try {
      const iv = Buffer.from(file.cipher.iv, 'hex');
      const tag = Buffer.from(file.cipher.tag, 'hex');
      const data = Buffer.from(file.cipher.data, 'hex');
      const plain = crypto.createDecipheriv('aes-256-gcm', key, iv);
      plain.setAuthTag(tag);
      const entriesJson = Buffer.concat([plain.update(data), plain.final()]).toString('utf-8');
      const parsed = JSON.parse(entriesJson);
      if (!Array.isArray(parsed)) throw new Error('invalid payload');
      restored = parsed as VaultCredential[];
    } catch {
      throw new Error('加密备份解密失败（密码错误或密文已损坏）');
    } finally {
      key.fill(0);
    }

    const existing = new Set(this.entries.map((e) => `${e.title}|${e.username}`));
    let imported = 0;
    let skipped = 0;
    for (const raw of restored) {
      if (!raw || typeof raw !== 'object') {
        skipped += 1;
        continue;
      }
      const title = String(raw.title || '').trim();
      if (!title) {
        skipped += 1;
        continue;
      }
      const username = String(raw.username || '').trim();
      const dedupeKey = `${title}|${username}`;
      if (existing.has(dedupeKey)) {
        skipped += 1;
        continue;
      }
      existing.add(dedupeKey);
      const riskLevel = normalizeRiskLevel(raw.riskLevel);
      this.entries.push({
        id: makeId('rst'),
        title: title.slice(0, 120),
        category: normalizeCategory(raw.category),
        domains: normalizeDomains(raw.domains),
        username,
        password: String(raw.password || ''),
        totpSecret: raw.totpSecret ? String(raw.totpSecret).trim() : undefined,
        riskLevel,
        agentAccess: normalizeAgentAccess(raw.agentAccess, riskLevel),
        notes: raw.notes ? String(raw.notes) : undefined,
        updatedAt: raw.updatedAt || new Date().toISOString(),
      });
      imported += 1;
    }
    if (imported > 0) this.persist();
    return { imported, skipped };
  }

  /**
   * Purely local, zero-network password security health checkup.
   * Detects weak passwords, duplicate/reused passwords (via SHA-256 hash only),
   * and high-risk web/app logins missing 2FA TOTP. Never returns plaintext.
   */
  analyzeHealth(): VaultHealthReportResponse {
    this.ensureUnlocked();
    const issues: VaultHealthIssue[] = [];
    const commonWeak = new Set([
      '123456',
      '12345678',
      '123456789',
      '1234567890',
      'password',
      'qwerty',
      'qwerty123',
      '111111',
      '000000',
      'abc123',
      'admin123',
      'root123',
      'letmein',
    ]);

    const hashBuckets = new Map<string, VaultCredential[]>();
    let weakCount = 0;
    let missingTotpCount = 0;
    let agentBlockedCount = 0;

    for (const entry of this.entries) {
      if (resolveAgentAccess(entry) === 'deny') {
        agentBlockedCount += 1;
      }
      if (entry.category === 'note') continue;

      const pwd = entry.password || '';
      if (!pwd) {
        issues.push({
          entryId: entry.id,
          title: entry.title,
          username: entry.username,
          category: entry.category,
          severity: 'low',
          kind: 'empty_password',
          detail: '尚未保存密码或密钥',
        });
      } else {
        const digest = crypto.createHash('sha256').update(pwd).digest('hex');
        const bucket = hashBuckets.get(digest) || [];
        bucket.push(entry);
        hashBuckets.set(digest, bucket);

        const classes =
          (/[a-z]/.test(pwd) ? 1 : 0) +
          (/[A-Z]/.test(pwd) ? 1 : 0) +
          (/[0-9]/.test(pwd) ? 1 : 0) +
          (/[^a-zA-Z0-9]/.test(pwd) ? 1 : 0);
        const isCommon = commonWeak.has(pwd.toLowerCase());
        if (isCommon || pwd.length < 10 || classes < 2) {
          weakCount += 1;
          const reason = isCommon
            ? '命中高危弱口令字典'
            : pwd.length < 10
              ? `密码长度仅 ${pwd.length} 位（建议至少 12 位）`
              : '字符组合过于单一（建议混合大小写、数字与符号）';
          issues.push({
            entryId: entry.id,
            title: entry.title,
            username: entry.username,
            category: entry.category,
            severity: 'high',
            kind: 'weak_password',
            detail: reason,
          });
        }
      }

      if (
        (entry.category === 'web' || entry.category === 'app') &&
        !entry.totpSecret &&
        (entry.riskLevel === 'high' || HIGH_RISK_PATTERNS.test(`${entry.title} ${entry.notes || ''}`))
      ) {
        missingTotpCount += 1;
        issues.push({
          entryId: entry.id,
          title: entry.title,
          username: entry.username,
          category: entry.category,
          severity: 'medium',
          kind: 'missing_totp',
          detail: '高危账号未配置二步验证（TOTP）',
        });
      }
    }

    let reusedCount = 0;
    for (const bucket of hashBuckets.values()) {
      if (bucket.length < 2) continue;
      reusedCount += bucket.length;
      for (const entry of bucket) {
        const others = bucket
          .filter((o) => o.id !== entry.id)
          .slice(0, 2)
          .map((o) => o.title)
          .join('、');
        issues.push({
          entryId: entry.id,
          title: entry.title,
          username: entry.username,
          category: entry.category,
          severity: 'high',
          kind: 'reused_password',
          detail: `与「${others}」等 ${bucket.length - 1} 个条目共用相同密码`,
        });
      }
    }

    const penalty =
      Math.min(45, weakCount * 15) +
      Math.min(35, reusedCount * 10) +
      Math.min(15, missingTotpCount * 8) +
      Math.min(5, issues.filter((i) => i.kind === 'empty_password').length * 3);
    const score = this.entries.length === 0 ? 100 : Math.max(0, Math.min(100, 100 - penalty));

    const severityOrder = { high: 0, medium: 1, low: 2 };
    issues.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);

    return {
      score,
      totalEntries: this.entries.length,
      weakCount,
      reusedCount,
      missingTotpCount,
      agentBlockedCount,
      issues,
    };
  }

  /* ---------- Zero-plaintext security audit log ---------- */

  private get auditLogPath(): string {
    return path.join(path.dirname(this.filePath), 'vault-audit.jsonl');
  }

  recordAudit(event: Omit<VaultAuditEvent, 'id' | 'ts'>): VaultAuditEvent {
    const rec: VaultAuditEvent = {
      id: makeId('aud'),
      ts: new Date().toISOString(),
      ...event,
    };
    try {
      const dir = path.dirname(this.auditLogPath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.appendFileSync(this.auditLogPath, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
      // Keep audit file bounded (~400 newest entries)
      const stat = fs.statSync(this.auditLogPath);
      if (stat.size > 160 * 1024) {
        const lines = fs
          .readFileSync(this.auditLogPath, 'utf-8')
          .split('\n')
          .filter(Boolean)
          .slice(-400);
        fs.writeFileSync(this.auditLogPath, `${lines.join('\n')}\n`, { mode: 0o600 });
      }
    } catch {
      // Never block vault operations on audit I/O
    }
    return rec;
  }

  listAudit(limit = 100): VaultAuditEvent[] {
    try {
      if (!fs.existsSync(this.auditLogPath)) return [];
      const lines = fs
        .readFileSync(this.auditLogPath, 'utf-8')
        .split('\n')
        .filter(Boolean);
      const parsed: VaultAuditEvent[] = [];
      for (let i = lines.length - 1; i >= 0 && parsed.length < limit; i -= 1) {
        try {
          parsed.push(JSON.parse(lines[i]) as VaultAuditEvent);
        } catch {
          // skip malformed line
        }
      }
      return parsed;
    } catch {
      return [];
    }
  }
}

/* -------------------------------------------------------------------------- */
/*  Process-wide accessors (engine tools resolve the vault without plaintext)  */
/* -------------------------------------------------------------------------- */

export type VaultAccessor = () => VeloVault | null;

let globalVaultAccessor: VaultAccessor | null = null;

/** Register the daemon-owned vault handle (engine tools run in-process). */
export function setGlobalVaultAccessor(fn: VaultAccessor): void {
  globalVaultAccessor = fn;
}

export function getGlobalVault(): VeloVault | null {
  try {
    return globalVaultAccessor ? globalVaultAccessor() : null;
  } catch {
    return null;
  }
}

export interface VaultAutofillResult {
  ok: boolean;
  error?: string;
  code?: string;
  pendingApproval?: boolean;
  requestId?: string;
  riskLevel?: VaultRiskLevel;
  injected?: string[];
}

export type VaultAutofillExecutor = (
  req: VaultAutofillRequest
) => Promise<VaultAutofillResult>;

let globalAutofillExecutor: VaultAutofillExecutor | null = null;

/** Register the daemon-side blind-fill executor (never returns plaintext). */
export function setGlobalVaultAutofillExecutor(fn: VaultAutofillExecutor): void {
  globalAutofillExecutor = fn;
}

export function getGlobalVaultAutofillExecutor(): VaultAutofillExecutor | null {
  return globalAutofillExecutor;
}
