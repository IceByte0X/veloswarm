import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type {
  FleetArtifactPreview,
  FleetArtifactSlide,
} from '@synapse/shared-protocol';

const MAX_ZIP_FILE_BYTES = 15 * 1024 * 1024; // 15 MB
const MAX_ZIP_ENTRIES = 400;
const MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_TEXT_FILE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_IMAGE_BYTES = 180 * 1024; // 180 KB
const MAX_SLIDES = 40;
const MAX_TABLE_ROWS = 40;
const MAX_TABLE_COLS = 64;
const MAX_MARKDOWN_CHARS = 24_000;
const MAX_HTML_CHARS = 120_000;
const CACHE_MAX_ENTRIES = 64;

const PREVIEWABLE_EXTENSIONS = new Set([
  '.pptx',
  '.docx',
  '.xlsx',
  '.csv',
  '.tsv',
  '.md',
  '.html',
  '.htm',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.svg',
]);

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

interface CachedArtifactEntry {
  mtimeMs: number;
  size: number;
  relPath: string;
  preview: FleetArtifactPreview | null;
}

const previewCache = new Map<string, CachedArtifactEntry>();

/**
 * Pure-Node ZIP central-directory reader supporting Stored (0) and Deflate (8).
 * Enforces strict safety caps: archive <= 15 MB, <= 400 entries, per-entry uncompressed <= 2 MB.
 */
export function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  if (!Buffer.isBuffer(buf) || buf.length < 22 || buf.length > MAX_ZIP_FILE_BYTES) {
    return entries;
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from tail
  const minEocdPos = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minEocdPos; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen <= buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    return entries;
  }

  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const cdEnd = cdOffset + cdSize;
  if (cdOffset > buf.length || cdEnd > buf.length || cdEnd < cdOffset) {
    return entries;
  }

  let pos = cdOffset;
  while (pos + 46 <= cdEnd && entries.size < MAX_ZIP_ENTRIES) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) {
      break;
    }

    const compression = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > cdEnd) {
      break;
    }
    const name = buf.subarray(nameStart, nameEnd).toString('utf8');
    pos = nameEnd + extraLen + commentLen;

    if (!name || name.endsWith('/')) {
      continue;
    }
    if (
      uncompressedSize > MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES ||
      compressedSize > MAX_ZIP_FILE_BYTES
    ) {
      continue;
    }
    if (compression !== 0 && compression !== 8) {
      continue;
    }
    if (localHeaderOffset + 30 > buf.length) {
      continue;
    }
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      continue;
    }

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataStart < localHeaderOffset || dataEnd > buf.length) {
      continue;
    }

    const rawSlice = buf.subarray(dataStart, dataEnd);
    if (compression === 0) {
      if (rawSlice.length <= MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES) {
        entries.set(name, Buffer.from(rawSlice));
      }
    } else {
      try {
        const inflated = zlib.inflateRawSync(rawSlice, {
          maxOutputLength: MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES,
        });
        if (inflated.length <= MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES) {
          entries.set(name, inflated);
        }
      } catch {
        // Skip corrupt or zip-bomb entries safely
      }
    }
  }

  return entries;
}

/** Decode standard XML named and numeric (decimal/hex) entities in a single pass. */
export function decodeXmlEntities(text: string): string {
  if (!text || text.indexOf('&') === -1) return text;
  return text.replace(
    /&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(amp|lt|gt|quot|apos|nbsp));/g,
    (match, hex?: string, dec?: string, named?: string) => {
      if (hex !== undefined) {
        const cp = parseInt(hex, 16);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : match;
      }
      if (dec !== undefined) {
        const cp = parseInt(dec, 10);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : match;
      }
      switch (named) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        case 'nbsp':
          return ' ';
        default:
          return match;
      }
    }
  );
}

/** Strip XML tags and decode entities. */
export function stripXmlTags(xml: string): string {
  if (!xml) return '';
  return decodeXmlEntities(xml.replace(/<[^>]+>/g, ''));
}

function getZipEntryCaseInsensitive(
  entries: Map<string, Buffer>,
  targetPath: string
): Buffer | undefined {
  const direct = entries.get(targetPath);
  if (direct) return direct;
  const lower = targetPath.toLowerCase();
  for (const [k, v] of entries.entries()) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function extractDrawingParagraphs(xml: string): string[] {
  const paragraphs: string[] = [];
  const pRe = /<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/g;
  let pMatch: RegExpExecArray | null;
  while ((pMatch = pRe.exec(xml)) !== null) {
    const inner = pMatch[1];
    const runs: string[] = [];
    const tRe = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>|<a:br(?:\s[^>]*)?\/>/g;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRe.exec(inner)) !== null) {
      if (tMatch[1] !== undefined) {
        runs.push(decodeXmlEntities(tMatch[1]));
      } else {
        runs.push(' ');
      }
    }
    const text = runs.join('').replace(/\s+/g, ' ').trim();
    if (text) {
      paragraphs.push(text);
    }
  }
  return paragraphs;
}

function resolveSlideNotesPath(
  entries: Map<string, Buffer>,
  slideNum: number
): string | null {
  const relsBuf = getZipEntryCaseInsensitive(
    entries,
    `ppt/slides/_rels/slide${slideNum}.xml.rels`
  );
  if (relsBuf) {
    const relsXml = relsBuf.toString('utf8');
    const relRe = /<Relationship\b[^>]*>/gi;
    let m: RegExpExecArray | null;
    while ((m = relRe.exec(relsXml)) !== null) {
      const tag = m[0];
      if (!/notesSlide/i.test(tag)) continue;
      const targetMatch = /\bTarget="([^"]+)"/i.exec(tag);
      if (targetMatch) {
        const rawTarget = targetMatch[1].replace(/\\/g, '/');
        const resolved = path.posix
          .normalize(
            rawTarget.startsWith('/')
              ? rawTarget.slice(1)
              : path.posix.join('ppt/slides', rawTarget)
          )
          .replace(/^\/+/, '');
        if (getZipEntryCaseInsensitive(entries, resolved)) {
          return resolved;
        }
      }
    }
  }
  const defaultPath = `ppt/notesSlides/notesSlide${slideNum}.xml`;
  return getZipEntryCaseInsensitive(entries, defaultPath) ? defaultPath : null;
}

function extractPptxPreview(
  buf: Buffer,
  relPath: string,
  fileName: string,
  updatedAt: string
): FleetArtifactPreview | null {
  const entries = readZipEntries(buf);
  const slideItems: Array<{ num: number; buf: Buffer }> = [];

  for (const [name, content] of entries.entries()) {
    const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name);
    if (m) {
      slideItems.push({ num: parseInt(m[1], 10), buf: content });
    }
  }
  if (slideItems.length === 0) return null;

  slideItems.sort((a, b) => a.num - b.num);
  const capped = slideItems.slice(0, MAX_SLIDES);
  const slides: FleetArtifactSlide[] = [];

  for (let i = 0; i < capped.length; i += 1) {
    const { num, buf: slideBuf } = capped[i];
    const xml = slideBuf.toString('utf8');
    const titleLines: string[] = [];
    const bodyLines: string[] = [];

    const spRe = /<p:sp(?:\s[^>]*)?>([\s\S]*?)<\/p:sp>/g;
    let spMatch: RegExpExecArray | null;
    let foundSp = false;
    while ((spMatch = spRe.exec(xml)) !== null) {
      foundSp = true;
      const spXml = spMatch[1];
      const phMatch = /<p:ph\b[^>]*\btype="([^"]+)"/i.exec(spXml);
      const phType = phMatch ? phMatch[1].toLowerCase() : '';
      if (phType === 'sldnum' || phType === 'dt' || phType === 'ftr' || phType === 'hdr') {
        continue;
      }
      const paras = extractDrawingParagraphs(spXml);
      if (paras.length === 0) continue;
      if (phType === 'title' || phType === 'ctrtitle') {
        titleLines.push(...paras);
      } else {
        bodyLines.push(...paras);
      }
    }

    // Also capture text inside PowerPoint tables (<a:tbl>)
    const tblRe = /<a:tbl(?:\s[^>]*)?>([\s\S]*?)<\/a:tbl>/g;
    let tblMatch: RegExpExecArray | null;
    while ((tblMatch = tblRe.exec(xml)) !== null) {
      const trRe = /<a:tr(?:\s[^>]*)?>([\s\S]*?)<\/a:tr>/g;
      let trMatch: RegExpExecArray | null;
      while ((trMatch = trRe.exec(tblMatch[1])) !== null) {
        const cellTexts: string[] = [];
        const tcRe = /<a:tc(?:\s[^>]*)?>([\s\S]*?)<\/a:tc>/g;
        let tcMatch: RegExpExecArray | null;
        while ((tcMatch = tcRe.exec(trMatch[1])) !== null) {
          const cellText = extractDrawingParagraphs(tcMatch[1]).join(' ').trim();
          if (cellText) cellTexts.push(cellText);
        }
        if (cellTexts.length > 0) {
          bodyLines.push(cellTexts.join(' · '));
        }
      }
    }

    if (!foundSp && bodyLines.length === 0) {
      bodyLines.push(...extractDrawingParagraphs(xml));
    }

    let title = '';
    let bullets: string[] = [];
    if (titleLines.length > 0) {
      title = titleLines.join(' ');
      bullets = bodyLines;
    } else if (bodyLines.length > 0) {
      title = bodyLines[0];
      bullets = bodyLines.slice(1);
    } else {
      title = `Slide ${num}`;
    }

    let notes: string | undefined;
    const notesPath = resolveSlideNotesPath(entries, num);
    if (notesPath) {
      const notesBuf = getZipEntryCaseInsensitive(entries, notesPath);
      if (notesBuf) {
        const notesXml = notesBuf.toString('utf8');
        const noteLines: string[] = [];
        const notesSpRe = /<p:sp(?:\s[^>]*)?>([\s\S]*?)<\/p:sp>/g;
        let nSpMatch: RegExpExecArray | null;
        let foundNotesSp = false;
        while ((nSpMatch = notesSpRe.exec(notesXml)) !== null) {
          foundNotesSp = true;
          const spXml = nSpMatch[1];
          const phMatch = /<p:ph\b[^>]*\btype="([^"]+)"/i.exec(spXml);
          const phType = phMatch ? phMatch[1].toLowerCase() : '';
          if (
            phType === 'sldnum' ||
            phType === 'sldimg' ||
            phType === 'dt' ||
            phType === 'ftr' ||
            phType === 'hdr'
          ) {
            continue;
          }
          noteLines.push(...extractDrawingParagraphs(spXml));
        }
        if (!foundNotesSp) {
          noteLines.push(...extractDrawingParagraphs(notesXml));
        }
        const joinedNotes = noteLines.join('\n').trim();
        if (joinedNotes) {
          notes = joinedNotes;
        }
      }
    }

    slides.push({
      index: i + 1,
      title,
      bullets,
      ...(notes ? { notes } : {}),
    });
  }

  return {
    kind: 'slides',
    filePath: relPath,
    fileName,
    updatedAt,
    slides,
    metaBadge: `${slides.length} 页 PPT`,
  };
}

function extractWordParagraphText(pXml: string): string {
  const parts: string[] = [];
  const tokenRe =
    /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab(?:\s[^>]*)?\/>|<w:br(?:\s[^>]*)?\/>|<w:cr(?:\s[^>]*)?\/>/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(pXml)) !== null) {
    if (m[1] !== undefined) {
      parts.push(decodeXmlEntities(m[1]));
    } else if (m[0].startsWith('<w:tab')) {
      parts.push(' ');
    } else {
      parts.push('\n');
    }
  }
  return parts.join('').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').trim();
}

function formatWordParagraphToMarkdown(pXml: string): string {
  const text = extractWordParagraphText(pXml);
  if (!text) return '';

  const styleMatch = /<w:pStyle\b[^>]*\bw:val="([^"]+)"/i.exec(pXml);
  const styleVal = styleMatch ? styleMatch[1].trim() : '';
  const headingMatch = /^(?:heading|标题)\s*([1-4])$/i.exec(styleVal);
  if (headingMatch) {
    const level = parseInt(headingMatch[1], 10);
    return `${'#'.repeat(level)} ${text.replace(/\s+/g, ' ')}`;
  }
  if (/^title$/i.test(styleVal)) {
    return `# ${text.replace(/\s+/g, ' ')}`;
  }
  if (/^subtitle$/i.test(styleVal)) {
    return `## ${text.replace(/\s+/g, ' ')}`;
  }
  if (/<w:numPr\b/i.test(pXml)) {
    return `- ${text.replace(/\n+/g, ' ')}`;
  }
  return text;
}

function formatWordTableToMarkdown(tblXml: string): string {
  const rows: string[][] = [];
  const trRe = /<w:tr(?:\s[^>]*)?>([\s\S]*?)<\/w:tr>/g;
  let trMatch: RegExpExecArray | null;
  while ((trMatch = trRe.exec(tblXml)) !== null) {
    const cells: string[] = [];
    const tcRe = /<w:tc(?:\s[^>]*)?>([\s\S]*?)<\/w:tc>/g;
    let tcMatch: RegExpExecArray | null;
    while ((tcMatch = tcRe.exec(trMatch[1])) !== null) {
      const cellParas: string[] = [];
      const pRe = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g;
      let pMatch: RegExpExecArray | null;
      while ((pMatch = pRe.exec(tcMatch[1])) !== null) {
        const pt = extractWordParagraphText(pMatch[1]);
        if (pt) cellParas.push(pt);
      }
      const cellText = cellParas
        .join(' ')
        .replace(/\s+/g, ' ')
        .replace(/\|/g, '\\|')
        .trim();
      cells.push(cellText);
    }
    if (cells.length > 0) {
      rows.push(cells);
    }
  }
  if (rows.length === 0) return '';

  const colCount = Math.max(...rows.map((r) => r.length));
  const normalize = (row: string[]) => {
    const out = row.slice(0, colCount);
    while (out.length < colCount) out.push('');
    return `| ${out.join(' | ')} |`;
  };

  const lines: string[] = [
    normalize(rows[0]),
    `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`,
  ];
  for (let i = 1; i < rows.length; i += 1) {
    lines.push(normalize(rows[i]));
  }
  return lines.join('\n');
}

function findMatchingCloseTag(
  xml: string,
  tagName: string,
  openEndIdx: number
): { closeStart: number; closeEnd: number } | null {
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  let depth = 1;
  let cursor = openEndIdx;

  while (cursor < xml.length) {
    const nextOpen = xml.indexOf(openToken, cursor);
    const nextClose = xml.indexOf(closeToken, cursor);
    if (nextClose === -1) return null;

    if (nextOpen !== -1 && nextOpen < nextClose) {
      const charAfter = xml[nextOpen + openToken.length];
      if (charAfter === '>' || charAfter === ' ' || charAfter === '\t' || charAfter === '\r' || charAfter === '\n' || charAfter === '/') {
        const gt = xml.indexOf('>', nextOpen + openToken.length);
        if (gt === -1) return null;
        if (xml[gt - 1] !== '/') {
          depth += 1;
        }
        cursor = gt + 1;
        continue;
      }
      cursor = nextOpen + openToken.length;
      continue;
    }

    depth -= 1;
    if (depth === 0) {
      return { closeStart: nextClose, closeEnd: nextClose + closeToken.length };
    }
    cursor = nextClose + closeToken.length;
  }
  return null;
}

function extractDocxPreview(
  buf: Buffer,
  relPath: string,
  fileName: string,
  updatedAt: string
): FleetArtifactPreview | null {
  const entries = readZipEntries(buf);
  const docBuf = getZipEntryCaseInsensitive(entries, 'word/document.xml');
  if (!docBuf) return null;

  const xml = docBuf.toString('utf8');
  const bodyMatch = /<w:body(?:\s[^>]*)?>([\s\S]*?)<\/w:body>/i.exec(xml);
  const body = bodyMatch ? bodyMatch[1] : xml;

  const blocks: string[] = [];
  let cursor = 0;
  const tagStartRe = /<w:(tbl|p)(?=[\s/>])/g;

  while (cursor < body.length) {
    tagStartRe.lastIndex = cursor;
    const match = tagStartRe.exec(body);
    if (!match) break;

    const kind = match[1];
    const tagStart = match.index;
    const openGt = body.indexOf('>', tagStart);
    if (openGt === -1) break;

    // Self-closing <w:p/> or <w:tbl/>
    if (body[openGt - 1] === '/') {
      cursor = openGt + 1;
      continue;
    }

    const closed = findMatchingCloseTag(body, `w:${kind}`, openGt + 1);
    if (!closed) {
      cursor = openGt + 1;
      continue;
    }

    const inner = body.slice(openGt + 1, closed.closeStart);
    cursor = closed.closeEnd;

    if (kind === 'tbl') {
      const tblMd = formatWordTableToMarkdown(inner);
      if (tblMd) blocks.push(tblMd);
    } else {
      const pMd = formatWordParagraphToMarkdown(inner);
      if (pMd) blocks.push(pMd);
    }
  }

  const fullMarkdown = blocks.join('\n\n').trim();
  const charCount = fullMarkdown.replace(/\s+/g, '').length;
  const markdown =
    fullMarkdown.length > MAX_MARKDOWN_CHARS
      ? fullMarkdown.slice(0, MAX_MARKDOWN_CHARS)
      : fullMarkdown;

  return {
    kind: 'document',
    filePath: relPath,
    fileName,
    updatedAt,
    markdown,
    metaBadge: `Word · ${charCount} 字`,
  };
}

function excelColLettersToIndex(letters: string): number {
  let idx = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    const code = upper.charCodeAt(i) - 64; // 'A' = 1
    if (code < 1 || code > 26) return -1;
    idx = idx * 26 + code;
  }
  return idx - 1;
}

function parseSharedStrings(xml: string): string[] {
  const list: string[] = [];
  const siRe = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRe.exec(xml)) !== null) {
    const parts: string[] = [];
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRe.exec(siMatch[1])) !== null) {
      parts.push(decodeXmlEntities(tMatch[1]));
    }
    list.push(parts.join(''));
  }
  return list;
}

function extractXlsxPreview(
  buf: Buffer,
  relPath: string,
  fileName: string,
  updatedAt: string
): FleetArtifactPreview | null {
  const entries = readZipEntries(buf);
  const sharedBuf = getZipEntryCaseInsensitive(entries, 'xl/sharedStrings.xml');
  const sharedStrings = sharedBuf ? parseSharedStrings(sharedBuf.toString('utf8')) : [];

  let sheetBuf = getZipEntryCaseInsensitive(entries, 'xl/worksheets/sheet1.xml');
  if (!sheetBuf) {
    const sheets: Array<{ num: number; buf: Buffer }> = [];
    for (const [name, content] of entries.entries()) {
      const m = /^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(name);
      if (m) sheets.push({ num: parseInt(m[1], 10), buf: content });
    }
    sheets.sort((a, b) => a.num - b.num);
    sheetBuf = sheets[0]?.buf;
  }
  if (!sheetBuf) return null;

  const xml = sheetBuf.toString('utf8');
  const allRows: string[][] = [];
  const rowRe = /<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/g;
  let rowMatch: RegExpExecArray | null;

  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const rowCells: string[] = [];
    let fallbackCol = 0;
    const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cellMatch: RegExpExecArray | null;

    while ((cellMatch = cellRe.exec(rowMatch[1])) !== null) {
      const attrs = cellMatch[1] || '';
      const inner = cellMatch[2] || '';

      const refMatch = /\br="([A-Za-z]+)\d+"/i.exec(attrs);
      const colIdx = refMatch ? excelColLettersToIndex(refMatch[1]) : fallbackCol;
      fallbackCol = colIdx >= 0 ? colIdx + 1 : fallbackCol + 1;
      if (colIdx < 0 || colIdx >= MAX_TABLE_COLS) continue;

      const typeMatch = /\bt="([^"]+)"/i.exec(attrs);
      const cellType = typeMatch ? typeMatch[1] : '';

      let value = '';
      if (cellType === 's') {
        const vMatch = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(inner);
        if (vMatch) {
          const sIdx = parseInt(vMatch[1].trim(), 10);
          value = Number.isFinite(sIdx) && sharedStrings[sIdx] !== undefined ? sharedStrings[sIdx] : '';
        }
      } else if (cellType === 'inlineStr') {
        const parts: string[] = [];
        const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
        let tMatch: RegExpExecArray | null;
        while ((tMatch = tRe.exec(inner)) !== null) {
          parts.push(decodeXmlEntities(tMatch[1]));
        }
        value = parts.join('');
      } else if (cellType === 'b') {
        const vMatch = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(inner);
        value = vMatch && vMatch[1].trim() === '1' ? 'TRUE' : 'FALSE';
      } else {
        const vMatch = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(inner);
        if (vMatch) {
          value = decodeXmlEntities(vMatch[1]);
        }
      }

      rowCells[colIdx] = value.trim();
    }

    // Fill sparse gaps & trim trailing empty cells
    for (let i = 0; i < rowCells.length; i += 1) {
      if (rowCells[i] === undefined) rowCells[i] = '';
    }
    while (rowCells.length > 0 && rowCells[rowCells.length - 1] === '') {
      rowCells.pop();
    }
    if (rowCells.some((c) => c !== '')) {
      allRows.push(rowCells);
    }
  }

  if (allRows.length === 0) return null;

  const rawHeaders = allRows[0];
  const dataRows = allRows.slice(1);
  const totalRows = dataRows.length;
  const slicedRows = dataRows.slice(0, MAX_TABLE_ROWS);
  const colCount = Math.max(
    rawHeaders.length,
    ...slicedRows.map((r) => r.length)
  );

  const padRow = (r: string[]) => {
    const out = r.slice(0, colCount);
    while (out.length < colCount) out.push('');
    return out;
  };

  const headers = padRow(rawHeaders);
  const rows = slicedRows.map(padRow);

  return {
    kind: 'table',
    filePath: relPath,
    fileName,
    updatedAt,
    headers,
    rows,
    metaBadge: `Excel · ${totalRows} 行 × ${headers.length} 列`,
  };
}

/** RFC-4180 compliant delimited table parser supporting quoted delimiters & newlines. */
export function parseDelimitedTable(text: string, delimiter: string): string[][] {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') i += 1;
      row.push(field.trim());
      if (row.some((c) => c !== '')) {
        rows.push(row);
      }
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((c) => c !== '')) {
        rows.push(row);
      }
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((c) => c !== '')) {
      rows.push(row);
    }
  }

  return rows;
}

function extractDelimitedPreview(
  text: string,
  delimiter: string,
  relPath: string,
  fileName: string,
  updatedAt: string
): FleetArtifactPreview | null {
  const allRows = parseDelimitedTable(text, delimiter);
  if (allRows.length === 0) return null;

  const rawHeaders = allRows[0];
  const dataRows = allRows.slice(1);
  const totalRows = dataRows.length;
  const slicedRows = dataRows.slice(0, MAX_TABLE_ROWS);
  const colCount = Math.min(
    MAX_TABLE_COLS,
    Math.max(rawHeaders.length, ...slicedRows.map((r) => r.length))
  );

  const padRow = (r: string[]) => {
    const out = r.slice(0, colCount);
    while (out.length < colCount) out.push('');
    return out;
  };

  const headers = padRow(rawHeaders);
  const rows = slicedRows.map(padRow);

  return {
    kind: 'table',
    filePath: relPath,
    fileName,
    updatedAt,
    headers,
    rows,
    metaBadge: `表格 · ${totalRows} 行 × ${headers.length} 列`,
  };
}

function parseMarkdownSlideSection(section: string, index: number): FleetArtifactSlide {
  let working = section.trim();
  let notes: string | undefined;

  // Extract trailing or embedded HTML comment notes (e.g. Marp speaker notes)
  const noteMatches: string[] = [];
  working = working
    .replace(/<!--([\s\S]*?)-->/g, (_m, inner: string) => {
      const cleaned = inner.trim();
      if (cleaned && !/^(?:_class|paginate|header|footer|backgroundColor|color)\s*:/i.test(cleaned)) {
        noteMatches.push(cleaned);
      }
      return '';
    })
    .trim();
  if (noteMatches.length > 0) {
    notes = noteMatches.join('\n');
  }

  const lines = working
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  let title = `Slide ${index}`;
  let startIdx = 0;
  if (lines.length > 0) {
    const headingMatch = /^#{1,6}\s+(.*)$/.exec(lines[0]);
    title = headingMatch ? headingMatch[1].trim() : lines[0];
    startIdx = 1;
  }

  const bullets: string[] = [];
  const bodyLines: string[] = [];
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i];
    const bulletMatch = /^(?:[-*+]|\d+\.)\s+(.*)$/.exec(line);
    if (bulletMatch) {
      bullets.push(bulletMatch[1].trim());
    } else {
      bodyLines.push(line);
    }
  }

  const body = bodyLines.length > 0 ? bodyLines.join('\n') : undefined;
  return {
    index,
    title,
    bullets,
    ...(body ? { body } : {}),
    ...(notes ? { notes } : {}),
  };
}

function extractMarkdownPreview(
  rawText: string,
  relPath: string,
  fileName: string,
  updatedAt: string
): FleetArtifactPreview {
  const clean = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;

  let isMarp = false;
  let body = clean;
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(clean);
  if (fmMatch) {
    if (/^\s*marp\s*:\s*true\b/im.test(fmMatch[1])) {
      isMarp = true;
    }
    body = clean.slice(fmMatch[0].length);
  }

  const rawSections = body
    .split(/\r?\n[ \t]*---[ \t]*\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const slideLikeFileName = /(?:slide|slides|deck|ppt|pitch|presentation|keynote|演示|幻灯片|路演)/i.test(
    fileName
  );
  const allStartWithHeading =
    rawSections.length >= 2 &&
    rawSections.every((sec) => /^\s*#{1,2}\s+/.test(sec));

  if (
    rawSections.length >= 2 &&
    rawSections.length <= MAX_SLIDES &&
    (isMarp || slideLikeFileName || allStartWithHeading)
  ) {
    const slides = rawSections.map((sec, idx) =>
      parseMarkdownSlideSection(sec, idx + 1)
    );
    return {
      kind: 'slides',
      filePath: relPath,
      fileName,
      updatedAt,
      slides,
      metaBadge: `${slides.length} 页幻灯片`,
    };
  }

  const charCount = clean.replace(/\s+/g, '').length;
  const markdown =
    clean.length > MAX_MARKDOWN_CHARS ? clean.slice(0, MAX_MARKDOWN_CHARS) : clean;
  return {
    kind: 'document',
    filePath: relPath,
    fileName,
    updatedAt,
    markdown,
    metaBadge: `文档 · ${charCount} 字`,
  };
}

/** Check whether a file path has a supported visual artifact preview extension. */
export function isPreviewableArtifactPath(filePath: string): boolean {
  if (typeof filePath !== 'string') return false;
  const cleaned = filePath.trim().split(/[?#]/)[0];
  if (!cleaned || cleaned.endsWith('/') || cleaned.endsWith('\\')) return false;
  const ext = path.extname(cleaned).toLowerCase();
  return PREVIEWABLE_EXTENSIONS.has(ext);
}

/** Clear the internal mtime-keyed artifact preview LRU cache. */
export function clearArtifactPreviewCache(): void {
  previewCache.clear();
}

function setCacheEntry(key: string, entry: CachedArtifactEntry): void {
  if (previewCache.has(key)) {
    previewCache.delete(key);
  }
  previewCache.set(key, entry);
  if (previewCache.size > CACHE_MAX_ENTRIES) {
    const oldestKey = previewCache.keys().next().value;
    if (oldestKey !== undefined) {
      previewCache.delete(oldestKey);
    }
  }
}

/**
 * Extract a structured visual preview for supported office, table, markdown, HTML,
 * and image files on disk using pure Node stdlib with an mtime-validated 64-entry LRU cache.
 */
export function extractArtifactPreview(
  absPath: string,
  relPath: string
): FleetArtifactPreview | null {
  if (!absPath || !isPreviewableArtifactPath(absPath)) {
    return null;
  }

  const resolvedAbs = path.resolve(absPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedAbs);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }

  const cached = previewCache.get(resolvedAbs);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.relPath === relPath
  ) {
    // Refresh LRU recency
    previewCache.delete(resolvedAbs);
    previewCache.set(resolvedAbs, cached);
    return cached.preview;
  }

  const ext = path.extname(resolvedAbs).toLowerCase();
  const fileName = path.basename(resolvedAbs);
  const updatedAt = stat.mtime.toISOString();
  let preview: FleetArtifactPreview | null = null;

  try {
    if (ext === '.pptx' || ext === '.docx' || ext === '.xlsx') {
      if (stat.size <= MAX_ZIP_FILE_BYTES) {
        const buf = fs.readFileSync(resolvedAbs);
        if (ext === '.pptx') {
          preview = extractPptxPreview(buf, relPath, fileName, updatedAt);
        } else if (ext === '.docx') {
          preview = extractDocxPreview(buf, relPath, fileName, updatedAt);
        } else {
          preview = extractXlsxPreview(buf, relPath, fileName, updatedAt);
        }
      }
    } else if (ext === '.csv' || ext === '.tsv') {
      if (stat.size <= MAX_TEXT_FILE_BYTES) {
        const text = fs.readFileSync(resolvedAbs, 'utf8');
        preview = extractDelimitedPreview(
          text,
          ext === '.tsv' ? '\t' : ',',
          relPath,
          fileName,
          updatedAt
        );
      }
    } else if (ext === '.md') {
      if (stat.size <= MAX_TEXT_FILE_BYTES) {
        const text = fs.readFileSync(resolvedAbs, 'utf8');
        preview = extractMarkdownPreview(text, relPath, fileName, updatedAt);
      }
    } else if (ext === '.html' || ext === '.htm') {
      if (stat.size <= MAX_TEXT_FILE_BYTES) {
        const rawHtml = fs.readFileSync(resolvedAbs, 'utf8');
        const html =
          rawHtml.length > MAX_HTML_CHARS
            ? rawHtml.slice(0, MAX_HTML_CHARS)
            : rawHtml;
        preview = {
          kind: 'html',
          filePath: relPath,
          fileName,
          updatedAt,
          html,
          metaBadge: '交互式网页',
        };
      }
    } else if (IMAGE_MIME_BY_EXT[ext]) {
      if (stat.size <= MAX_IMAGE_BYTES) {
        const buf = fs.readFileSync(resolvedAbs);
        const mime = IMAGE_MIME_BY_EXT[ext];
        preview = {
          kind: 'image',
          filePath: relPath,
          fileName,
          updatedAt,
          imageDataUrl: `data:${mime};base64,${buf.toString('base64')}`,
          metaBadge: `${ext.toUpperCase().slice(1)} 图像`,
        };
      }
    }
  } catch {
    preview = null;
  }

  setCacheEntry(resolvedAbs, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    relPath,
    preview,
  });

  return preview;
}
