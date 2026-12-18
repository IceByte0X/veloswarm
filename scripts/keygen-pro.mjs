#!/usr/bin/env node
/**
 * Developer utility for generating Ed25519 Pro vendor keypairs and signing offline Synapse Pro licenses.
 * Usage:
 *   node scripts/keygen-pro.mjs gen-keypair
 *   SYNAPSE_PRO_PRIVATE_KEY_FILE=vendor-priv.pem node scripts/keygen-pro.mjs sign "Alice" lifetime
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import process from 'node:process';

function toBase64Url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const cmd = process.argv[2] || 'help';

if (cmd === 'gen-keypair') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  console.log('=== PUBLIC KEY (safe to embed in src/licensing/license-manager.ts) ===');
  console.log(publicKey.export({ type: 'spki', format: 'pem' }));
  console.log('=== PRIVATE KEY (KEEP SECRET — NEVER COMMIT) ===');
  console.log(privateKey.export({ type: 'pkcs8', format: 'pem' }));
} else if (cmd === 'sign') {
  const privFile = process.env.SYNAPSE_PRO_PRIVATE_KEY_FILE;
  if (!privFile || !fs.existsSync(privFile)) {
    console.error('Set SYNAPSE_PRO_PRIVATE_KEY_FILE pointing to your PKCS8 Ed25519 private key.');
    process.exit(1);
  }
  const holder = process.argv[3] || 'Pro User';
  const tier = process.argv[4] === 'annual' ? 'annual' : 'lifetime';
  const days = Number(process.argv[5] || 0);
  const payload = {
    plan: 'pro',
    tier,
    holder,
    issuedAt: new Date().toISOString(),
    expiresAt: days > 0 ? new Date(Date.now() + days * 86400 * 1000).toISOString() : null,
    features: ['*'],
  };
  const payloadB64 = toBase64Url(Buffer.from(JSON.stringify(payload), 'utf-8'));
  const priv = crypto.createPrivateKey(fs.readFileSync(privFile, 'utf-8'));
  const sig = crypto.sign(null, Buffer.from(payloadB64, 'utf-8'), priv);
  console.log(`SYNAPSE-PRO-${payloadB64}.${toBase64Url(sig)}`);
} else {
  console.log('Commands: gen-keypair | sign <holder> [lifetime|annual] [expireDays]');
}
