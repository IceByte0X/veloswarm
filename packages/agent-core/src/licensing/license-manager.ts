import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { LicenseCheckResult, LicensePayload, ProFeatureId, SynapseSettings } from '@synapse/shared-protocol';
import { performHttp } from '../connectors/http';

// Immutable compiled-in Ed25519 SPKI public key (offline signature verification; never ships any private key
// and NEVER allows runtime environment-variable override such as SYNAPSE_PRO_PUBLIC_KEY).
export const DEFAULT_SYNAPSE_PRO_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEA4aoS0lGS1gA92K2SJ03cEVmls4AnV3tjbuNPUSSbS+E=',
  '-----END PUBLIC KEY-----',
].join('\n');

const TRIAL_DURATION_DAYS = 14;
const CLOCK_ROLLBACK_TOLERANCE_MS = 60 * 1000;

export const DEFAULT_TRUSTED_ACTIVATION_ENDPOINT = 'https://license.veloswarm.dev/v1/activate';

const TRUSTED_ACTIVATION_ORIGINS = new Set<string>([
  'https://license.veloswarm.dev',
  'https://api.synapsebridge.dev',
]);

interface TrialAnchorRecord {
  trialStartedMs: number;
  lastSeenMs: number;
  mac: string;
}

export interface LicenseManagerOptions {
  /** Test-only Ed25519 SPKI public key injection (ignored in production callers) */
  publicKeyOverridePem?: string;
  /** Test-only trusted activation endpoint injection (production locks to TRUSTED_ACTIVATION_ORIGINS) */
  trustedActivationEndpoint?: string;
  /** Test-only hardware fingerprint override */
  deviceFingerprintOverride?: string;
  /** Test-only local tamper-evident trial anchor path */
  trialAnchorPath?: string;
}

function base64UrlDecode(str: string): Buffer {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const mod = padded.length % 4;
  const full = mod === 0 ? padded : padded + '='.repeat(4 - mod);
  return Buffer.from(full, 'base64');
}

/**
 * Computes a stable, privacy-preserving local hardware fingerprint (24-char uppercase hex).
 * Used to bind issued Pro licenses to authorized devices and seal local trial anchors.
 */
export function computeLocalDeviceFingerprint(): string {
  const parts: string[] = [
    process.platform,
    process.arch,
    os.hostname(),
    os.homedir(),
  ];
  try {
    const ifaces = os.networkInterfaces();
    const macs: string[] = [];
    for (const entries of Object.values(ifaces)) {
      if (!entries) continue;
      for (const info of entries) {
        if (!info.internal && info.mac && info.mac !== '00:00:00:00:00:00') {
          macs.push(info.mac.toLowerCase());
        }
      }
    }
    if (macs.length > 0) {
      parts.push(...Array.from(new Set(macs)).sort());
    }
  } catch {
    // fallback to OS identity fields above
  }
  return crypto
    .createHash('sha256')
    .update(`veloswarm-device-v1:${parts.join('|')}`)
    .digest('hex')
    .slice(0, 24)
    .toUpperCase();
}

function defaultTrialAnchorPath(): string {
  return path.join(os.homedir(), '.veloswarm', '.license-anchor.json');
}

export class LicenseManager {
  private readonly publicKeyOverridePem?: string;
  private readonly trustedActivationEndpointOverride?: string;
  private readonly deviceFingerprintOverride?: string;
  private readonly trialAnchorPath: string;
  private cachedDeviceId: string | null = null;

  constructor(
    private readonly getSettings: () => SynapseSettings,
    publicKeyOrOptions?: string | LicenseManagerOptions
  ) {
    if (typeof publicKeyOrOptions === 'string') {
      this.publicKeyOverridePem = publicKeyOrOptions;
      this.trialAnchorPath = defaultTrialAnchorPath();
    } else {
      this.publicKeyOverridePem = publicKeyOrOptions?.publicKeyOverridePem;
      this.trustedActivationEndpointOverride = publicKeyOrOptions?.trustedActivationEndpoint;
      this.deviceFingerprintOverride = publicKeyOrOptions?.deviceFingerprintOverride;
      this.trialAnchorPath = publicKeyOrOptions?.trialAnchorPath || defaultTrialAnchorPath();
    }
  }

  private getPublicKeyPem(): string {
    // Strictly ignore process.env.SYNAPSE_PRO_PUBLIC_KEY to prevent self-signed key bypass
    return (this.publicKeyOverridePem || DEFAULT_SYNAPSE_PRO_PUBLIC_KEY_PEM).trim();
  }

  public getDeviceFingerprint(): string {
    if (this.deviceFingerprintOverride) return this.deviceFingerprintOverride.trim().toUpperCase();
    if (!this.cachedDeviceId) {
      this.cachedDeviceId = computeLocalDeviceFingerprint();
    }
    return this.cachedDeviceId;
  }

  private computeAnchorMac(trialStartedMs: number, lastSeenMs: number): string {
    const keyMaterial = crypto
      .createHash('sha256')
      .update(`vs-anchor-key:${this.getDeviceFingerprint()}:${this.getPublicKeyPem()}`)
      .digest();
    return crypto
      .createHmac('sha256', keyMaterial)
      .update(`${trialStartedMs}:${lastSeenMs}`)
      .digest('hex');
  }

  private readTrialAnchor(): { record: TrialAnchorRecord | null; tampered: boolean } {
    try {
      if (!fs.existsSync(this.trialAnchorPath)) {
        return { record: null, tampered: false };
      }
      const raw = JSON.parse(fs.readFileSync(this.trialAnchorPath, 'utf-8')) as Partial<TrialAnchorRecord>;
      if (
        typeof raw?.trialStartedMs !== 'number' ||
        typeof raw?.lastSeenMs !== 'number' ||
        typeof raw?.mac !== 'string' ||
        !Number.isFinite(raw.trialStartedMs) ||
        !Number.isFinite(raw.lastSeenMs)
      ) {
        return { record: null, tampered: true };
      }
      const expectedMac = this.computeAnchorMac(raw.trialStartedMs, raw.lastSeenMs);
      const a = Buffer.from(raw.mac, 'utf-8');
      const b = Buffer.from(expectedMac, 'utf-8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return { record: null, tampered: true };
      }
      return {
        record: {
          trialStartedMs: raw.trialStartedMs,
          lastSeenMs: raw.lastSeenMs,
          mac: raw.mac,
        },
        tampered: false,
      };
    } catch {
      return { record: null, tampered: true };
    }
  }

  private writeTrialAnchor(trialStartedMs: number, lastSeenMs: number): void {
    try {
      const dir = path.dirname(this.trialAnchorPath);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const rec: TrialAnchorRecord = {
        trialStartedMs,
        lastSeenMs,
        mac: this.computeAnchorMac(trialStartedMs, lastSeenMs),
      };
      fs.writeFileSync(this.trialAnchorPath, JSON.stringify(rec), { encoding: 'utf-8', mode: 0o600 });
    } catch {
      // ignore read-only home dirs
    }
  }

  public startTrial(nowMs = Date.now()): { startedAtIso: string; alreadyUsed: boolean; status: LicenseCheckResult } {
    const anchorState = this.readTrialAnchor();
    if (anchorState.tampered) {
      return {
        startedAtIso: '',
        alreadyUsed: true,
        status: {
          status: 'expired',
          valid: false,
          isPro: false,
          tier: 'trial',
          reason: 'Trial integrity check failed',
        },
      };
    }
    if (anchorState.record) {
      const existingIso = new Date(anchorState.record.trialStartedMs).toISOString();
      return {
        startedAtIso: existingIso,
        alreadyUsed: true,
        status: this.getStatus(nowMs),
      };
    }
    this.writeTrialAnchor(nowMs, nowMs);
    const iso = new Date(nowMs).toISOString();
    return {
      startedAtIso: iso,
      alreadyUsed: false,
      status: {
        status: 'trial',
        valid: true,
        isPro: true,
        trialDaysRemaining: TRIAL_DURATION_DAYS,
        tier: 'trial',
        expiresAt: new Date(nowMs + TRIAL_DURATION_DAYS * 86400 * 1000).toISOString(),
        features: ['*'],
      },
    };
  }

  private resolveTrustedActivationUrl(): string | null {
    if (this.trustedActivationEndpointOverride) {
      return this.trustedActivationEndpointOverride.trim();
    }
    const configured = (this.getSettings().proActivationEndpoint || '').trim();
    if (configured) {
      try {
        const parsed = new URL(configured);
        if (parsed.protocol === 'https:' && TRUSTED_ACTIVATION_ORIGINS.has(parsed.origin)) {
          return parsed.toString();
        }
      } catch {
        // reject malformed or untrusted endpoint
      }
      return null;
    }
    return DEFAULT_TRUSTED_ACTIVATION_ENDPOINT;
  }

  verifyKey(rawKey: string, nowMs = Date.now()): LicenseCheckResult {
    const trimmed = String(rawKey || '').trim();
    if (!trimmed) {
      return { status: 'free', valid: false, isPro: false, reason: 'Empty key' };
    }

    const clean = trimmed.startsWith('SYNAPSE-PRO-')
      ? trimmed.slice('SYNAPSE-PRO-'.length)
      : trimmed;
    const dotIdx = clean.indexOf('.');
    if (dotIdx <= 0 || dotIdx >= clean.length - 1) {
      return { status: 'invalid', valid: false, isPro: false, reason: 'Malformed key format' };
    }

    const payloadB64 = clean.slice(0, dotIdx);
    const sigB64 = clean.slice(dotIdx + 1);

    let payload: LicensePayload;
    let sigBuf: Buffer;
    try {
      payload = JSON.parse(base64UrlDecode(payloadB64).toString('utf-8')) as LicensePayload;
      sigBuf = base64UrlDecode(sigB64);
    } catch {
      return { status: 'invalid', valid: false, isPro: false, reason: 'Invalid key encoding' };
    }

    if (!payload || payload.plan !== 'pro' || !payload.holder) {
      return { status: 'invalid', valid: false, isPro: false, reason: 'Invalid payload schema' };
    }

    try {
      const pubKey = crypto.createPublicKey(this.getPublicKeyPem());
      const ok = crypto.verify(null, Buffer.from(payloadB64, 'utf-8'), pubKey, sigBuf);
      if (!ok) {
        return {
          status: 'invalid',
          valid: false,
          isPro: false,
          reason: 'Ed25519 signature verification failed',
        };
      }
    } catch (err) {
      return {
        status: 'invalid',
        valid: false,
        isPro: false,
        reason: `Verifier error: ${(err as Error).message}`,
      };
    }

    // Enforce device fingerprint binding when bound by issuer / activation server
    if (payload.deviceId) {
      const expectedDevice = String(payload.deviceId).trim().toUpperCase();
      const localDevice = this.getDeviceFingerprint();
      if (expectedDevice !== localDevice) {
        return {
          status: 'invalid',
          valid: false,
          isPro: false,
          holder: payload.holder,
          tier: payload.tier,
          deviceId: expectedDevice,
          reason: 'License is bound to another device',
        };
      }
    }

    if (payload.expiresAt) {
      const expMs = new Date(payload.expiresAt).getTime();
      if (Number.isNaN(expMs) || nowMs > expMs) {
        return {
          status: 'expired',
          valid: false,
          isPro: false,
          holder: payload.holder,
          tier: payload.tier,
          expiresAt: payload.expiresAt,
          reason: 'License expired',
        };
      }
    }

    const features = Array.isArray(payload.features)
      ? payload.features.filter((f): f is string => typeof f === 'string' && f.length > 0)
      : ['*'];

    return {
      status: 'active',
      valid: true,
      isPro: true,
      holder: payload.holder,
      tier: payload.tier,
      expiresAt: payload.expiresAt || null,
      signedKey: trimmed,
      deviceId: payload.deviceId || undefined,
      features,
    };
  }

  getStatus(nowMs = Date.now()): LicenseCheckResult {
    const s = this.getSettings();
    if (s.proLicenseKey && s.proLicenseKey.trim()) {
      const keyRes = this.verifyKey(s.proLicenseKey, nowMs);
      if (keyRes.status !== 'free') return keyRes;
    }

    // Tamper-resistant trial check combining settings + device-HMAC local anchor + clock rollback guard
    const anchorState = this.readTrialAnchor();
    if (anchorState.tampered) {
      return {
        status: 'expired',
        valid: false,
        isPro: false,
        tier: 'trial',
        reason: 'Trial integrity check failed',
      };
    }

    let settingsStartMs = Number.NaN;
    if (s.proTrialStartedAt) {
      settingsStartMs = new Date(s.proTrialStartedAt).getTime();
    }
    const anchorRec = anchorState.record;

    if (anchorRec || !Number.isNaN(settingsStartMs)) {
      if (anchorRec && nowMs < anchorRec.lastSeenMs - CLOCK_ROLLBACK_TOLERANCE_MS) {
        return {
          status: 'expired',
          valid: false,
          isPro: false,
          tier: 'trial',
          reason: 'Clock rollback detected',
        };
      }

      // Earliest recorded trial start always wins so editing/deleting settings cannot extend trial
      let effectiveStartMs: number;
      if (anchorRec && !Number.isNaN(settingsStartMs)) {
        effectiveStartMs = Math.min(anchorRec.trialStartedMs, settingsStartMs);
      } else if (anchorRec) {
        effectiveStartMs = anchorRec.trialStartedMs;
      } else {
        effectiveStartMs = settingsStartMs;
      }

      // Reject future-dated start timestamps forged into settings
      if (effectiveStartMs > nowMs + CLOCK_ROLLBACK_TOLERANCE_MS) {
        return {
          status: 'expired',
          valid: false,
          isPro: false,
          tier: 'trial',
          reason: 'Invalid trial timestamp',
        };
      }

      const nextLastSeen = anchorRec ? Math.max(anchorRec.lastSeenMs, nowMs) : nowMs;
      if (!anchorRec || nextLastSeen > anchorRec.lastSeenMs + 1000 || effectiveStartMs < anchorRec.trialStartedMs) {
        this.writeTrialAnchor(effectiveStartMs, nextLastSeen);
      }

      const endMs = effectiveStartMs + TRIAL_DURATION_DAYS * 86400 * 1000;
      if (nowMs <= endMs) {
        const daysLeft = Math.max(1, Math.ceil((endMs - nowMs) / (86400 * 1000)));
        return {
          status: 'trial',
          valid: true,
          isPro: true,
          trialDaysRemaining: daysLeft,
          tier: 'trial',
          expiresAt: new Date(endMs).toISOString(),
          features: ['*'],
        };
      }
      return {
        status: 'expired',
        valid: false,
        isPro: false,
        tier: 'trial',
        expiresAt: new Date(endMs).toISOString(),
        reason: 'Trial period expired',
      };
    }

    return { status: 'free', valid: false, isPro: false };
  }

  /**
   * Independent multi-point feature entitlement check (verifies signed payload claims + active/trial status).
   */
  verifyFeatureEntitlement(feature: ProFeatureId, nowMs = Date.now()): { allowed: boolean; claimDigest: string } {
    const st = this.getStatus(nowMs);
    if (!st.valid || !st.isPro || (st.status !== 'active' && st.status !== 'trial')) {
      return { allowed: false, claimDigest: '' };
    }
    const claims = st.features || [];
    const hasClaim = claims.includes('*') || claims.includes(feature);
    if (!hasClaim) {
      return { allowed: false, claimDigest: '' };
    }
    // Re-check signed key directly for active licenses so single-boolean tampering cannot spoof claims
    if (st.status === 'active') {
      const rawKey = (this.getSettings().proLicenseKey || '').trim();
      const recheck = this.verifyKey(rawKey, nowMs);
      if (!recheck.valid || recheck.status !== 'active') {
        return { allowed: false, claimDigest: '' };
      }
    }
    const claimDigest = crypto
      .createHash('sha256')
      .update(`${feature}:${st.status}:${st.holder || 'trial'}:${this.getDeviceFingerprint()}`)
      .digest('hex')
      .slice(0, 16);
    return { allowed: claimDigest.length === 16, claimDigest };
  }

  hasFeature(feature: ProFeatureId, nowMs = Date.now()): boolean {
    const check = this.verifyFeatureEntitlement(feature, nowMs);
    return check.allowed && check.claimDigest.length === 16;
  }

  async activateOnline(rawKey: string): Promise<LicenseCheckResult> {
    const offline = this.verifyKey(rawKey);
    if (offline.valid) return offline;

    const endpoint = this.resolveTrustedActivationUrl();
    if (!endpoint) {
      return {
        status: 'invalid',
        valid: false,
        isPro: false,
        reason: 'Untrusted activation endpoint rejected',
      };
    }

    try {
      const resp = await performHttp({
        url: endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          licenseKey: rawKey.trim(),
          deviceId: this.getDeviceFingerprint(),
          platform: process.platform,
          arch: process.arch,
        }),
      });
      if (resp.status >= 200 && resp.status < 300 && resp.json && typeof resp.json === 'object') {
        const data = resp.json as { signedKey?: string; error?: string };
        // Strictly require a cryptographically signed Ed25519 token (NEVER trust unsigned { valid: true }!)
        if (typeof data.signedKey === 'string' && data.signedKey.trim()) {
          const verified = this.verifyKey(data.signedKey);
          if (verified.valid) return verified;
          return verified;
        }
        return {
          status: 'invalid',
          valid: false,
          isPro: false,
          reason: data.error || 'Activation server did not return a signed Ed25519 license',
        };
      }
    } catch {
      // ignore network error and return offline failure
    }
    return offline;
  }
}
