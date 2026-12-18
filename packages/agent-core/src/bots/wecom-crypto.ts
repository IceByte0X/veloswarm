import * as crypto from 'crypto';

/**
 * Official WeCom (Enterprise WeChat) callback signature and AES-256-CBC crypto helpers.
 * Zero external dependencies — uses Node's built-in crypto module.
 */

export function computeWeComSignature(
  token: string,
  timestamp: string,
  nonce: string,
  encrypted: string
): string {
  const sorted = [token, timestamp, nonce, encrypted].map((s) => String(s || '')).sort();
  return crypto.createHash('sha1').update(sorted.join(''), 'utf-8').digest('hex');
}

export function verifyWeComSignature(
  token: string,
  timestamp: string,
  nonce: string,
  encrypted: string,
  expectedSignature: string
): boolean {
  if (!token || !expectedSignature) return false;
  const computed = computeWeComSignature(token, timestamp, nonce, encrypted);
  const a = Buffer.from(computed, 'utf-8');
  const b = Buffer.from(String(expectedSignature).trim(), 'utf-8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function decodeAesKey(encodingAESKey: string): Buffer {
  const trimmed = String(encodingAESKey || '').trim();
  const keyBuf = Buffer.from(`${trimmed}=`, 'base64');
  if (keyBuf.length !== 32) {
    throw new Error('Invalid WeCom EncodingAESKey (expected 43 base64 characters -> 32 bytes)');
  }
  return keyBuf;
}

function pkcs7Pad32(buf: Buffer): Buffer {
  const blockSize = 32;
  let pad = blockSize - (buf.length % blockSize);
  if (pad === 0) pad = blockSize;
  return Buffer.concat([buf, Buffer.alloc(pad, pad)]);
}

function pkcs7Unpad32(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  const pad = buf[buf.length - 1];
  if (pad < 1 || pad > 32 || pad > buf.length) return buf;
  return buf.subarray(0, buf.length - pad);
}

export function encryptWeComMessage(
  encodingAESKey: string,
  plainText: string,
  receiveId = ''
): string {
  const key = decodeAesKey(encodingAESKey);
  const iv = key.subarray(0, 16);
  const random16 = crypto.randomBytes(16);
  const msgBuf = Buffer.from(plainText, 'utf-8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const idBuf = Buffer.from(receiveId, 'utf-8');
  const padded = pkcs7Pad32(Buffer.concat([random16, lenBuf, msgBuf, idBuf]));

  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
}

export function decryptWeComMessage(
  encodingAESKey: string,
  cipherBase64: string,
  expectedReceiveId?: string
): { message: string; receiveId: string } {
  const key = decodeAesKey(encodingAESKey);
  const iv = key.subarray(0, 16);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  decipher.setAutoPadding(false);

  const raw = Buffer.concat([
    decipher.update(Buffer.from(String(cipherBase64 || '').trim(), 'base64')),
    decipher.final(),
  ]);
  const unpadded = pkcs7Unpad32(raw);
  if (unpadded.length < 20) {
    throw new Error('Decrypted WeCom payload too short');
  }
  const msgLen = unpadded.readUInt32BE(16);
  const msgStart = 20;
  const msgEnd = msgStart + msgLen;
  if (msgEnd > unpadded.length) {
    throw new Error('Corrupted WeCom message length header');
  }
  const message = unpadded.subarray(msgStart, msgEnd).toString('utf-8');
  const receiveId = unpadded.subarray(msgEnd).toString('utf-8');
  if (expectedReceiveId && receiveId && receiveId !== expectedReceiveId) {
    throw new Error(`WeCom CorpID mismatch (got "${receiveId}")`);
  }
  return { message, receiveId };
}

export function extractXmlTag(xml: string, tagName: string): string {
  const cdataRe = new RegExp(`<${tagName}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tagName}>`, 'i');
  const m1 = xml.match(cdataRe);
  if (m1) return m1[1];
  const plainRe = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, 'i');
  const m2 = xml.match(plainRe);
  return m2 ? m2[1].trim() : '';
}
