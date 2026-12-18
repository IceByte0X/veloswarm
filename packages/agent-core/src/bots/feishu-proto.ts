/**
 * Zero-dependency protobuf codec for Feishu/Lark WebSocket pbbp2 Frame.
 *
 * Schema:
 *   message Header { string key = 1; string value = 2; }
 *   message Frame {
 *     uint64 SeqID = 1;
 *     uint64 LogID = 2;
 *     int32 service = 3;
 *     int32 method = 4;
 *     repeated Header headers = 5;
 *     string payload_encoding = 6;
 *     string payload_type = 7;
 *     bytes payload = 8;
 *     string LogIDNew = 9;
 *   }
 */

export interface FeishuPbHeader {
  key: string;
  value: string;
}

export interface FeishuPbFrame {
  seqId: bigint;
  logId: bigint;
  service: number;
  method: number;
  headers: FeishuPbHeader[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
  logIdNew?: string;
}

function encodeVarintBigInt(value: bigint): number[] {
  let v = value < 0n ? BigInt.asUintN(64, value) : value;
  const out: number[] = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

function encodeVarintNum(value: number): number[] {
  return encodeVarintBigInt(BigInt(value));
}

function decodeVarintBigInt(buf: Uint8Array, offset: number): { value: bigint; next: number } {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, next: pos };
    }
    shift += 7n;
    if (shift > 70n) throw new Error('Malformed protobuf varint');
  }
  throw new Error('Unexpected EOF while decoding protobuf varint');
}

function encodeLengthDelimited(fieldNum: number, data: Uint8Array): Uint8Array {
  const tag = encodeVarintNum((fieldNum << 3) | 2);
  const len = encodeVarintNum(data.length);
  const out = new Uint8Array(tag.length + len.length + data.length);
  out.set(tag, 0);
  out.set(len, tag.length);
  out.set(data, tag.length + len.length);
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function encodeHeader(h: FeishuPbHeader): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  if (h.key) parts.push(encodeLengthDelimited(1, enc.encode(h.key)));
  if (h.value) parts.push(encodeLengthDelimited(2, enc.encode(h.value)));
  return concatBytes(parts);
}

function decodeHeader(buf: Uint8Array): FeishuPbHeader {
  const dec = new TextDecoder('utf-8');
  let key = '';
  let value = '';
  let pos = 0;
  while (pos < buf.length) {
    const { value: tagBig, next } = decodeVarintBigInt(buf, pos);
    pos = next;
    const tag = Number(tagBig);
    const fieldNum = tag >>> 3;
    const wireType = tag & 7;
    if (wireType === 2) {
      const lenRes = decodeVarintBigInt(buf, pos);
      const len = Number(lenRes.value);
      pos = lenRes.next;
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      if (fieldNum === 1) key = dec.decode(slice);
      else if (fieldNum === 2) value = dec.decode(slice);
    } else if (wireType === 0) {
      pos = decodeVarintBigInt(buf, pos).next;
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      break;
    }
  }
  return { key, value };
}

export function encodeFeishuFrame(frame: FeishuPbFrame): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];

  if (frame.seqId !== undefined) {
    parts.push(Uint8Array.from([...encodeVarintNum((1 << 3) | 0), ...encodeVarintBigInt(frame.seqId)]));
  }
  if (frame.logId !== undefined) {
    parts.push(Uint8Array.from([...encodeVarintNum((2 << 3) | 0), ...encodeVarintBigInt(frame.logId)]));
  }
  if (frame.service !== undefined) {
    parts.push(Uint8Array.from([...encodeVarintNum((3 << 3) | 0), ...encodeVarintNum(frame.service)]));
  }
  if (frame.method !== undefined) {
    parts.push(Uint8Array.from([...encodeVarintNum((4 << 3) | 0), ...encodeVarintNum(frame.method)]));
  }
  for (const h of frame.headers || []) {
    parts.push(encodeLengthDelimited(5, encodeHeader(h)));
  }
  if (frame.payloadEncoding) {
    parts.push(encodeLengthDelimited(6, enc.encode(frame.payloadEncoding)));
  }
  if (frame.payloadType) {
    parts.push(encodeLengthDelimited(7, enc.encode(frame.payloadType)));
  }
  if (frame.payload && frame.payload.length > 0) {
    parts.push(encodeLengthDelimited(8, frame.payload));
  }
  if (frame.logIdNew) {
    parts.push(encodeLengthDelimited(9, enc.encode(frame.logIdNew)));
  }

  return concatBytes(parts);
}

export function decodeFeishuFrame(buf: Uint8Array): FeishuPbFrame {
  const dec = new TextDecoder('utf-8');
  const frame: FeishuPbFrame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
  };

  let pos = 0;
  while (pos < buf.length) {
    const tagRes = decodeVarintBigInt(buf, pos);
    pos = tagRes.next;
    const tag = Number(tagRes.value);
    const fieldNum = tag >>> 3;
    const wireType = tag & 7;

    if (wireType === 0) {
      const valRes = decodeVarintBigInt(buf, pos);
      pos = valRes.next;
      if (fieldNum === 1) frame.seqId = valRes.value;
      else if (fieldNum === 2) frame.logId = valRes.value;
      else if (fieldNum === 3) frame.service = Number(BigInt.asIntN(32, valRes.value));
      else if (fieldNum === 4) frame.method = Number(BigInt.asIntN(32, valRes.value));
    } else if (wireType === 2) {
      const lenRes = decodeVarintBigInt(buf, pos);
      const len = Number(lenRes.value);
      pos = lenRes.next;
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      if (fieldNum === 5) frame.headers.push(decodeHeader(slice));
      else if (fieldNum === 6) frame.payloadEncoding = dec.decode(slice);
      else if (fieldNum === 7) frame.payloadType = dec.decode(slice);
      else if (fieldNum === 8) frame.payload = new Uint8Array(slice);
      else if (fieldNum === 9) frame.logIdNew = dec.decode(slice);
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      break;
    }
  }

  return frame;
}

export function getFeishuHeader(frame: FeishuPbFrame, key: string): string {
  const found = frame.headers.find((h) => h.key === key);
  return found ? found.value : '';
}
