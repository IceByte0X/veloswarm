#!/usr/bin/env node
/**
 * Extract local macOS app icons (.icns) into crisp 128x128 RGBA PNGs with genuine
 * alpha transparency for VeloSwarm / Synapse Agent Dual-Layer Engine×Role Avatars.
 *
 * Zero external npm/pip dependencies — uses macOS native `plutil` + `sips` and a
 * self-contained pure-Node PNG codec (node:zlib).
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const outDir = path.join(repoRoot, 'packages', 'agent-app', 'src', 'web', 'assets', 'agent-logos');

const TARGET_APPS = [
  { id: 'agy', appName: 'Antigravity.app' },
  { id: 'claude', appName: 'Claude.app' },
  { id: 'gpt', appName: 'ChatGPT.app' },
  { id: 'qwen', appName: 'Qianwen.app' },
  { id: 'teleagent', appName: 'TeleAgent.app' },
  { id: 'workbuddy', appName: 'WorkBuddy.app' },
  { id: 'zcode', appName: 'ZCode.app' },
];

const OUT_SIZE = 128;
const WORK_SIZE = 256;

// ---------------------------------------------------------------------------
// Minimal Pure-Node PNG Decoder & Encoder (RGBA 8-bit)
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buffer) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature');
  }

  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const idatChunks = [];

  let offset = 8;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buffer.length) break;
    const chunkData = buffer.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (type === 'IHDR') {
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8];
      colorType = chunkData[9];
      interlace = chunkData[12];
    } else if (type === 'PLTE') {
      palette = chunkData;
    } else if (type === 'tRNS') {
      trns = chunkData;
    } else if (type === 'IDAT') {
      idatChunks.push(chunkData);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (interlace !== 0) {
    throw new Error('Interlaced PNG is not supported');
  }
  if (bitDepth !== 8 && bitDepth !== 16) {
    throw new Error(`Unsupported PNG bit depth: ${bitDepth}`);
  }

  const channelsByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsByType[colorType];
  if (!channels) {
    throw new Error(`Unsupported PNG color type: ${colorType}`);
  }

  const bytesPerSample = bitDepth === 16 ? 2 : 1;
  const bpp = channels * bytesPerSample;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;

    for (let x = 0; x < stride; x++) {
      const val = raw[rowIn + x];
      const a = x >= bpp ? recon[rowOut + x - bpp] : 0;
      const b = y > 0 ? recon[rowOut - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[rowOut - stride + x - bpp] : 0;

      let out;
      if (filter === 0) out = val;
      else if (filter === 1) out = (val + a) & 0xff;
      else if (filter === 2) out = (val + b) & 0xff;
      else if (filter === 3) out = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out = (val + paethPredictor(a, b, c)) & 0xff;
      else throw new Error(`Unsupported PNG filter type: ${filter}`);

      recon[rowOut + x] = out;
    }
  }

  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const srcIdx = y * stride + x * bpp;
      const dstIdx = (y * width + x) * 4;
      if (colorType === 6) {
        rgba[dstIdx] = recon[srcIdx];
        rgba[dstIdx + 1] = recon[srcIdx + bytesPerSample];
        rgba[dstIdx + 2] = recon[srcIdx + 2 * bytesPerSample];
        rgba[dstIdx + 3] = recon[srcIdx + 3 * bytesPerSample];
      } else if (colorType === 2) {
        rgba[dstIdx] = recon[srcIdx];
        rgba[dstIdx + 1] = recon[srcIdx + bytesPerSample];
        rgba[dstIdx + 2] = recon[srcIdx + 2 * bytesPerSample];
        rgba[dstIdx + 3] = 255;
      } else if (colorType === 4) {
        const g = recon[srcIdx];
        rgba[dstIdx] = g;
        rgba[dstIdx + 1] = g;
        rgba[dstIdx + 2] = g;
        rgba[dstIdx + 3] = recon[srcIdx + bytesPerSample];
      } else if (colorType === 0) {
        const g = recon[srcIdx];
        rgba[dstIdx] = g;
        rgba[dstIdx + 1] = g;
        rgba[dstIdx + 2] = g;
        rgba[dstIdx + 3] = 255;
      } else if (colorType === 3 && palette) {
        const pIdx = recon[srcIdx];
        rgba[dstIdx] = palette[pIdx * 3] ?? 0;
        rgba[dstIdx + 1] = palette[pIdx * 3 + 1] ?? 0;
        rgba[dstIdx + 2] = palette[pIdx * 3 + 2] ?? 0;
        rgba[dstIdx + 3] = trns && pIdx < trns.length ? trns[pIdx] : 255;
      }
    }
  }

  return { width, height, bitDepth, colorType, rgba };
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePngRgba(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // non-interlaced

  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // Filter type 0 (None)
    const srcStart = y * stride;
    for (let i = 0; i < stride; i++) {
      raw[rowStart + 1 + i] = rgba[srcStart + i];
    }
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Smart Alpha Matting, Padding Trim & Premultiplied Downsampling
// ---------------------------------------------------------------------------

function colorDist(r1, g1, b1, r2, g2, b2) {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

function inspectCornerTransparency(width, height, rgba) {
  const samples = [
    [0, 0],
    [width - 1, 0],
    [0, height - 1],
    [width - 1, height - 1],
    [2, 2],
    [width - 3, 2],
    [2, height - 3],
    [width - 3, height - 3],
  ];
  let transparentCount = 0;
  let opaqueCount = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  for (const [x, y] of samples) {
    const idx = (y * width + x) * 4;
    const a = rgba[idx + 3];
    if (a <= 24) {
      transparentCount++;
    } else if (a >= 240) {
      opaqueCount++;
      sumR += rgba[idx];
      sumG += rgba[idx + 1];
      sumB += rgba[idx + 2];
    }
  }
  const bg = opaqueCount > 0
    ? [Math.round(sumR / opaqueCount), Math.round(sumG / opaqueCount), Math.round(sumB / opaqueCount)]
    : [255, 255, 255];
  return {
    alreadyTransparentCorners: transparentCount >= 6,
    opaqueCorners: opaqueCount >= 4,
    bgColor: bg,
  };
}

function removeOpaqueCornerBackground(width, height, rgba, bgColor, tolerance = 26) {
  const [bgR, bgG, bgB] = bgColor;
  const total = width * height;
  const visited = new Uint8Array(total);
  const cleared = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const trySeed = (x, y) => {
    const p = y * width + x;
    if (visited[p]) return;
    const idx = p * 4;
    if (rgba[idx + 3] === 0) {
      visited[p] = 1;
      cleared[p] = 1;
      queue[tail++] = p;
      return;
    }
    const dist = colorDist(rgba[idx], rgba[idx + 1], rgba[idx + 2], bgR, bgG, bgB);
    if (dist <= tolerance) {
      visited[p] = 1;
      cleared[p] = 1;
      queue[tail++] = p;
    }
  };

  for (let x = 0; x < width; x++) {
    trySeed(x, 0);
    trySeed(x, height - 1);
  }
  for (let y = 0; y < height; y++) {
    trySeed(0, y);
    trySeed(width - 1, y);
  }

  const dirs = [-1, 1, -width, width];
  while (head < tail) {
    const p = queue[head++];
    const x = p % width;
    const y = (p - x) / width;

    for (let d = 0; d < 4; d++) {
      if (d === 0 && x === 0) continue;
      if (d === 1 && x === width - 1) continue;
      if (d === 2 && y === 0) continue;
      if (d === 3 && y === height - 1) continue;
      const np = p + dirs[d];
      if (visited[np]) continue;
      const nIdx = np * 4;
      const a = rgba[nIdx + 3];
      if (a === 0) {
        visited[np] = 1;
        cleared[np] = 1;
        queue[tail++] = np;
        continue;
      }
      const dist = colorDist(rgba[nIdx], rgba[nIdx + 1], rgba[nIdx + 2], bgR, bgG, bgB);
      if (dist <= tolerance) {
        visited[np] = 1;
        cleared[np] = 1;
        queue[tail++] = np;
      }
    }
  }

  // Apply cleared background pixels to alpha = 0
  for (let p = 0; p < total; p++) {
    if (cleared[p]) {
      rgba[p * 4 + 3] = 0;
    }
  }

  // 2-pass anti-aliased edge feathering along newly exposed boundary
  const softBand = 24;
  for (let pass = 0; pass < 2; pass++) {
    const nextAlpha = new Uint8ClampedArray(total);
    for (let p = 0; p < total; p++) {
      nextAlpha[p] = rgba[p * 4 + 3];
    }

    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const p = y * width + x;
        const curA = rgba[p * 4 + 3];
        if (curA === 0) continue;

        let transparentNeighbors = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const np = (y + dy) * width + (x + dx);
            if (rgba[np * 4 + 3] < 16) transparentNeighbors++;
          }
        }

        if (transparentNeighbors > 0) {
          const idx = p * 4;
          const dist = colorDist(rgba[idx], rgba[idx + 1], rgba[idx + 2], bgR, bgG, bgB);
          if (dist < tolerance + softBand) {
            const factor = Math.max(0, Math.min(1, (dist - tolerance * 0.6) / softBand));
            const feathered = Math.round(curA * factor * (pass === 0 ? 0.85 : 0.92));
            nextAlpha[p] = Math.min(curA, feathered);
          } else if (pass === 0 && transparentNeighbors >= 4) {
            // Subtle edge smoothing on sharp corners
            nextAlpha[p] = Math.round(curA * 0.82);
          }
        }
      }
    }

    for (let p = 0; p < total; p++) {
      rgba[p * 4 + 3] = nextAlpha[p];
    }
  }
}

function trimAndResizeRgba(width, height, rgba, targetSize, marginRatio = 0.08) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const a = rgba[(y * width + x) * 4 + 3];
      if (a > 10) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    minX = 0;
    minY = 0;
    maxX = width - 1;
    maxY = height - 1;
  }

  const contentW = maxX - minX + 1;
  const contentH = maxY - minY + 1;
  const side = Math.max(contentW, contentH);
  const innerSpan = targetSize * (1 - 2 * marginRatio);
  const scale = side / innerSpan; // source pixels per target pixel
  const centerX = minX + contentW / 2;
  const centerY = minY + contentH / 2;

  const out = new Uint8ClampedArray(targetSize * targetSize * 4);
  const halfKernel = Math.max(0.75, scale * 0.65);

  for (let ty = 0; ty < targetSize; ty++) {
    const syCenter = centerY + (ty + 0.5 - targetSize / 2) * scale;
    const sy0 = Math.max(0, Math.floor(syCenter - halfKernel));
    const sy1 = Math.min(height - 1, Math.ceil(syCenter + halfKernel));

    for (let tx = 0; tx < targetSize; tx++) {
      const sxCenter = centerX + (tx + 0.5 - targetSize / 2) * scale;
      const sx0 = Math.max(0, Math.floor(sxCenter - halfKernel));
      const sx1 = Math.min(width - 1, Math.ceil(sxCenter + halfKernel));

      let sumW = 0;
      let sumA = 0;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;

      for (let sy = sy0; sy <= sy1; sy++) {
        const wy = Math.max(0, 1 - Math.abs(sy + 0.5 - syCenter) / (halfKernel + 0.5));
        if (wy <= 0) continue;
        for (let sx = sx0; sx <= sx1; sx++) {
          const wx = Math.max(0, 1 - Math.abs(sx + 0.5 - sxCenter) / (halfKernel + 0.5));
          const w = wx * wy;
          if (w <= 0) continue;

          const idx = (sy * width + sx) * 4;
          const a = rgba[idx + 3] / 255;
          sumW += w;
          sumA += a * w;
          // Premultiplied alpha blending eliminates dark edge fringes
          sumR += rgba[idx] * a * w;
          sumG += rgba[idx + 1] * a * w;
          sumB += rgba[idx + 2] * a * w;
        }
      }

      const dstIdx = (ty * targetSize + tx) * 4;
      if (sumW > 0 && sumA > 1e-4) {
        const outA = Math.max(0, Math.min(1, sumA / sumW));
        out[dstIdx] = Math.round(Math.max(0, Math.min(255, sumR / sumA)));
        out[dstIdx + 1] = Math.round(Math.max(0, Math.min(255, sumG / sumA)));
        out[dstIdx + 2] = Math.round(Math.max(0, Math.min(255, sumB / sumA)));
        out[dstIdx + 3] = Math.round(outA * 255);
      }
    }
  }

  return out;
}

/**
 * Create a crisp emerald-squircle / white-glyph Codex variant from the extracted
 * ChatGPT icon (dark blossom on white squircle) with smooth anti-aliased mapping.
 */
function buildCodexEmeraldVariant(rgba) {
  const out = new Uint8ClampedArray(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (a === 0) {
      out[i + 3] = 0;
      continue;
    }
    // Smooth luminance mapping: dark glyph (0) -> white (255,255,255), light tile (1) -> emerald (#10a37f)
    const lum = Math.max(0, Math.min(1, (0.299 * r + 0.587 * g + 0.114 * b) / 255));
    const t = Math.pow(lum, 1.15);
    out[i] = Math.round(255 * (1 - t) + 16 * t);
    out[i + 1] = Math.round(255 * (1 - t) + 163 * t);
    out[i + 2] = Math.round(255 * (1 - t) + 127 * t);
    out[i + 3] = a;
  }
  return out;
}

// ---------------------------------------------------------------------------
// macOS App Bundle Icon Resolution
// ---------------------------------------------------------------------------

function resolveAppIcns(appPath) {
  const contentsDir = path.join(appPath, 'Contents');
  const resourcesDir = path.join(contentsDir, 'Resources');
  const plistPath = path.join(contentsDir, 'Info.plist');
  if (!fs.existsSync(resourcesDir)) return null;

  if (fs.existsSync(plistPath)) {
    try {
      const jsonText = execFileSync('plutil', ['-convert', 'json', '-o', '-', plistPath], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const plist = JSON.parse(jsonText);
      const rawIcon = typeof plist.CFBundleIconFile === 'string' ? plist.CFBundleIconFile.trim() : '';
      if (rawIcon) {
        const fileName = rawIcon.toLowerCase().endsWith('.icns') ? rawIcon : `${rawIcon}.icns`;
        const candidate = path.join(resourcesDir, fileName);
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    } catch {
      // Fallback to directory scan below
    }
  }

  const icnsFiles = fs
    .readdirSync(resourcesDir)
    .filter((name) => name.toLowerCase().endsWith('.icns'))
    .sort((a, b) => a.localeCompare(b));

  if (icnsFiles.length === 0) return null;
  const preferred = icnsFiles.find((f) => /^(icon|app|electron)\.icns$/i.test(f));
  return path.join(resourcesDir, preferred || icnsFiles[0]);
}

function countTransparentBorderPixels(width, height, rgba) {
  let borderTotal = 0;
  let borderTransparent = 0;
  for (let x = 0; x < width; x++) {
    for (const y of [0, height - 1]) {
      borderTotal++;
      if (rgba[(y * width + x) * 4 + 3] < 16) borderTransparent++;
    }
  }
  for (let y = 1; y < height - 1; y++) {
    for (const x of [0, width - 1]) {
      borderTotal++;
      if (rgba[(y * width + x) * 4 + 3] < 16) borderTransparent++;
    }
  }
  return { borderTotal, borderTransparent };
}

function main() {
  if (process.platform !== 'darwin') {
    console.error('[extract-agent-logos] This script requires macOS (`sips` + `/Applications`).');
    process.exit(1);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-logos-'));

  let extractedCount = 0;
  let gptRgba128 = null;

  try {
    for (const target of TARGET_APPS) {
      const appPath = path.join('/Applications', target.appName);
      if (!fs.existsSync(appPath)) {
        console.warn(`[skip] ${target.appName} not installed in /Applications`);
        continue;
      }

      const icnsPath = resolveAppIcns(appPath);
      if (!icnsPath) {
        console.warn(`[skip] ${target.appName} has no .icns resource`);
        continue;
      }

      const tmpPng = path.join(tmpDir, `${target.id}-raw.png`);
      execFileSync('sips', ['-s', 'format', 'png', '-z', String(WORK_SIZE), String(WORK_SIZE), icnsPath, '--out', tmpPng], {
        stdio: 'pipe',
      });

      const rawPng = fs.readFileSync(tmpPng);
      const decoded = decodePng(rawPng);
      const corners = inspectCornerTransparency(decoded.width, decoded.height, decoded.rgba);

      let mode = 'preserved-native-alpha';
      if (!corners.alreadyTransparentCorners && corners.opaqueCorners) {
        removeOpaqueCornerBackground(decoded.width, decoded.height, decoded.rgba, corners.bgColor, 26);
        mode = `flood-matted(bg=${corners.bgColor.join(',')})`;
      }

      const finalRgba = trimAndResizeRgba(decoded.width, decoded.height, decoded.rgba, OUT_SIZE, 0.08);
      const outPng = encodePngRgba(OUT_SIZE, OUT_SIZE, finalRgba);
      const outPath = path.join(outDir, `${target.id}.png`);
      fs.writeFileSync(outPath, outPng);

      const borderStats = countTransparentBorderPixels(OUT_SIZE, OUT_SIZE, finalRgba);
      console.log(
        `[ok] ${target.id}.png <- ${target.appName} (${path.basename(icnsPath)}) | ${OUT_SIZE}x${OUT_SIZE} RGBA | ${mode} | transparent border ${borderStats.borderTransparent}/${borderStats.borderTotal} (${Math.round(
          (borderStats.borderTransparent / borderStats.borderTotal) * 100
        )}%) | ${outPng.byteLength} B`
      );
      extractedCount++;

      if (target.id === 'gpt') {
        gptRgba128 = finalRgba;
      }
    }

    if (gptRgba128) {
      const codexRgba = buildCodexEmeraldVariant(gptRgba128);
      const codexPng = encodePngRgba(OUT_SIZE, OUT_SIZE, codexRgba);
      const codexPath = path.join(outDir, 'codex.png');
      fs.writeFileSync(codexPath, codexPng);
      const borderStats = countTransparentBorderPixels(OUT_SIZE, OUT_SIZE, codexRgba);
      console.log(
        `[ok] codex.png <- emerald variant of gpt.png | ${OUT_SIZE}x${OUT_SIZE} RGBA | transparent border ${borderStats.borderTransparent}/${borderStats.borderTotal} (${Math.round(
          (borderStats.borderTransparent / borderStats.borderTotal) * 100
        )}%) | ${codexPng.byteLength} B`
      );
      extractedCount++;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nExtracted ${extractedCount} agent logos into ${path.relative(repoRoot, outDir)}`);
}

main();
