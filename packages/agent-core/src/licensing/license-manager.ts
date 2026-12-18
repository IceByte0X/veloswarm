import * as crypto from 'crypto';
import type { LicenseCheckResult, LicensePayload, ProFeatureId, SynapseSettings } from '@synapse/shared-protocol';
import { performHttp } from '../connectors/http';

// Ed25519 SPKI public key (offline signature verification; never ships any private key)
export const DEFAULT_SYNAPSE_PRO_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEA4aoS0lGS1gA92K2SJ03cEVmls4AnV3tjbuNPUSSbS+E=',
  '-----END PUBLIC KEY-----',
].join('\n');

const TRIAL_DURATION_DAYS = 14;

function base64UrlDecode(str: string): Buffer {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const mod = padded.length % 4;
  const full = mod === 0 ? padded : padded + '='.repeat(4 - mod);
  return Buffer.from(full, 'base64');
}

export class LicenseManager {
  constructor(
    private readonly getSettings: () => SynapseSettings,
    private readonly publicKeyOverridePem?: string
  ) {}

  private getPublicKeyPem(): string {
    return (
      this.publicKeyOverridePem ||
      (typeof process !== 'undefined' ? process.env?.SYNAPSE_PRO_PUBLIC_KEY : '') ||
      DEFAULT_SYNAPSE_PRO_PUBLIC_KEY_PEM
    ).trim();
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

    return {
      status: 'active',
      valid: true,
      isPro: true,
      holder: payload.holder,
      tier: payload.tier,
      expiresAt: payload.expiresAt || null,
    };
  }

  getStatus(nowMs = Date.now()): LicenseCheckResult {
    const s = this.getSettings();
    if (s.proLicenseKey && s.proLicenseKey.trim()) {
      const keyRes = this.verifyKey(s.proLicenseKey, nowMs);
      if (keyRes.status !== 'free') return keyRes;
    }

    if (s.proTrialStartedAt) {
      const startMs = new Date(s.proTrialStartedAt).getTime();
      if (!Number.isNaN(startMs)) {
        const endMs = startMs + TRIAL_DURATION_DAYS * 86400 * 1000;
        if (nowMs <= endMs) {
          const daysLeft = Math.max(1, Math.ceil((endMs - nowMs) / (86400 * 1000)));
          return {
            status: 'trial',
            valid: true,
            isPro: true,
            trialDaysRemaining: daysLeft,
            tier: 'trial',
            expiresAt: new Date(endMs).toISOString(),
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
    }

    return { status: 'free', valid: false, isPro: false };
  }

  hasFeature(_feature: ProFeatureId): boolean {
    return this.getStatus().isPro;
  }

  async activateOnline(rawKey: string): Promise<LicenseCheckResult> {
    const offline = this.verifyKey(rawKey);
    if (offline.valid) return offline;

    const endpoint = (this.getSettings().proActivationEndpoint || '').trim();
    if (!endpoint) return offline;

    try {
      const resp = await performHttp({
        url: endpoint,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ licenseKey: rawKey.trim() }),
      });
      if (resp.status >= 200 && resp.status < 300 && resp.json && typeof resp.json === 'object') {
        const data = resp.json as { valid?: boolean; signedKey?: string; holder?: string; tier?: string; expiresAt?: string | null };
        if (data.signedKey) {
          const verified = this.verifyKey(data.signedKey);
          if (verified.valid) return verified;
        }
        if (data.valid === true) {
          return {
            status: 'active',
            valid: true,
            isPro: true,
            holder: data.holder || 'Online Pro User',
            tier: data.tier || 'annual',
            expiresAt: data.expiresAt || null,
          };
        }
      }
    } catch {
      // ignore network error and return offline failure
    }
    return offline;
  }
}
