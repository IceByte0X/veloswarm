import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type {
  EnexImportResult,
  EnexNoteRecord,
  WorkspaceAdapter,
} from '@synapse/shared-protocol';
import type { TimeMachine } from '../core/snapshot';
import { ensureWorkspaceFolder, parseFrontmatterMessage, sanitizeFilename } from '../core/utils';

export interface EnexImportOptions {
  targetFolder: string;
  attachmentsFolder?: string;
  aiWash?: boolean;
  timeMachine?: TimeMachine;
  suggestCandidateLinks?: (title: string, body: string) => Promise<string[]>;
  washNoteFn?: (draft: {
    title: string;
    markdown: string;
    tags: string[];
    candidateLinks: string[];
  }) => Promise<string>;
  onProgress?: (info: { done: number; title: string; stage: string }) => void;
}

function decodeXmlEntities(str: string): string {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)));
}

function formatEvernoteIso(raw?: string): string {
  const s = (raw || '').trim();
  const m = s.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/);
  if (!m) return s || new Date().toISOString();
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`;
}

function extensionFromMime(mime: string, fallbackName?: string): string {
  if (fallbackName && path.extname(fallbackName)) {
    return path.extname(fallbackName);
  }
  const map: Record<string, string> = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/svg+xml': '.svg',
    'application/pdf': '.pdf',
    'audio/mpeg': '.mp3',
    'audio/mp4': '.m4a',
  };
  return map[mime.toLowerCase()] || '.bin';
}

function extractTagText(xml: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = xml.match(re);
  return m ? decodeXmlEntities(m[1]).trim() : '';
}

function extractAllTagText(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'gi');
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    const val = decodeXmlEntities(m[1]).trim();
    if (val) out.push(val);
  }
  return out;
}

export function parseEnexNoteXml(noteXml: string): EnexNoteRecord {
  const title = extractTagText(noteXml, 'title') || 'Untitled Evernote';
  const created = formatEvernoteIso(extractTagText(noteXml, 'created'));
  const updated = formatEvernoteIso(extractTagText(noteXml, 'updated'));
  const tags = extractAllTagText(noteXml, 'tag');
  const sourceUrl = extractTagText(noteXml, 'source-url') || undefined;

  const contentMatch = noteXml.match(/<content(?:\s[^>]*)?>([\s\S]*?)<\/content>/i);
  let rawContent = contentMatch ? contentMatch[1] : '';
  const cdata = rawContent.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  if (cdata) rawContent = cdata[1];

  const resources: EnexNoteRecord['resources'] = [];
  const resRe = /<resource(?:\s[^>]*)?>([\s\S]*?)<\/resource>/gi;
  let rMatch: RegExpExecArray | null;
  while ((rMatch = resRe.exec(noteXml)) !== null) {
    const resXml = rMatch[1];
    const dataB64 = extractTagText(resXml, 'data').replace(/\s+/g, '');
    if (!dataB64) continue;
    const mime = extractTagText(resXml, 'mime') || 'application/octet-stream';
    const attrsXml = resXml.match(/<resource-attributes>([\s\S]*?)<\/resource-attributes>/i)?.[1] || resXml;
    const fileName = extractTagText(attrsXml, 'file-name') || undefined;
    let md5 = '';
    try {
      const buf = Buffer.from(dataB64, 'base64');
      md5 = crypto.createHash('md5').update(buf).digest('hex').toLowerCase();
    } catch {
      md5 = '';
    }
    resources.push({ dataB64, mime, fileName, md5 });
  }

  return { title, created, updated, tags, sourceUrl, rawContent, resources };
}

export async function streamEnexNotes(
  filePath: string,
  onNote: (note: EnexNoteRecord) => Promise<void> | void
): Promise<number> {
  let count = 0;
  let buffer = '';
  const rs = fs.createReadStream(filePath, { encoding: 'utf-8', highWaterMark: 256 * 1024 });

  for await (const chunk of rs) {
    buffer += chunk;
    while (true) {
      const start = buffer.indexOf('<note');
      if (start === -1) {
        if (buffer.length > 1024) buffer = buffer.slice(-16);
        break;
      }
      const end = buffer.indexOf('</note>', start);
      if (end === -1) {
        if (start > 0) buffer = buffer.slice(start);
        break;
      }
      const noteXml = buffer.slice(start, end + '</note>'.length);
      buffer = buffer.slice(end + '</note>'.length);
      count += 1;
      await onNote(parseEnexNoteXml(noteXml));
    }
  }

  return count;
}

export function convertEnmlTableToMarkdown(tableHtml: string): string {
  const rows: string[][] = [];
  const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let rm: RegExpExecArray | null;
  while ((rm = rowRe.exec(tableHtml)) !== null) {
    const cells: string[] = [];
    const cellRe = /<(t[hd])\b[^>]*>([\s\S]*?)<\/\1>/gi;
    let cm: RegExpExecArray | null;
    while ((cm = cellRe.exec(rm[1])) !== null) {
      const cellTxt = decodeXmlEntities(
        cm[2]
          .replace(/<br\s*\/?>/gi, ' ')
          .replace(/<[^>]+>/g, '')
          .replace(/\s+/g, ' ')
      )
        .replace(/\|/g, '\\|')
        .trim();
      cells.push(cellTxt || ' ');
    }
    if (cells.length > 0) rows.push(cells);
  }
  if (rows.length === 0) return '';
  const cols = Math.max(...rows.map((r) => r.length));
  const normalize = (r: string[]) => Array.from({ length: cols }, (_, i) => r[i] || ' ');
  const header = `| ${normalize(rows[0]).join(' | ')} |`;
  const sep = `| ${Array.from({ length: cols }, () => ':---').join(' | ')} |`;
  const rest = rows.slice(1).map((r) => `| ${normalize(r).join(' | ')} |`);
  return `\n\n${[header, sep, ...rest].join('\n')}\n\n`;
}

export function enmlToMarkdown(
  rawEnml: string,
  mediaResolver?: (hash: string, mime: string) => string
): string {
  let s = String(rawEnml || '');
  const inner = s.match(/<en-note\b[^>]*>([\s\S]*?)<\/en-note>/i);
  if (inner) s = inner[1];

  const codeBlocks: string[] = [];
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, codeHtml) => {
    const text = decodeXmlEntities(String(codeHtml).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''));
    const token = `__SYNAPSE_PRE_${codeBlocks.length}__`;
    codeBlocks.push(`\n\`\`\`\n${text.trimEnd()}\n\`\`\`\n`);
    return token;
  });

  s = s.replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, (tbl) => convertEnmlTableToMarkdown(tbl));

  s = s.replace(/<en-todo\b([^>]*?)\/?>(?:<\/en-todo>)?/gi, (_m, attrs) =>
    /checked\s*=\s*["']?true["']?/i.test(attrs) ? '- [x] ' : '- [ ] '
  );
  s = s.replace(/<en-media\b([^>]*?)\/?>(?:<\/en-media>)?/gi, (_m, attrs) => {
    const hashMatch = String(attrs).match(/hash\s*=\s*["']?([a-f0-9]+)["']?/i);
    const mimeMatch = String(attrs).match(/type\s*=\s*["']?([^"'\s>]+)["']?/i);
    const hash = hashMatch ? hashMatch[1].toLowerCase() : '';
    const mime = mimeMatch ? mimeMatch[1] : '';
    if (mediaResolver && hash) return mediaResolver(hash, mime);
    return hash ? `![[evernote-${hash.slice(0, 8)}]]` : '';
  });

  for (let h = 1; h <= 6; h++) {
    const hashes = '#'.repeat(h);
    s = s.replace(
      new RegExp(`<h${h}\\b[^>]*>([\\s\\S]*?)<\\/h${h}>`, 'gi'),
      (_m, innerTxt) => `\n\n${hashes} ${String(innerTxt).replace(/<[^>]+>/g, '').trim()}\n\n`
    );
  }

  s = s.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, innerTxt) => {
    const clean = String(innerTxt)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .trim()
      .split(/\r?\n/)
      .map((l) => `> ${l}`)
      .join('\n');
    return `\n\n${clean}\n\n`;
  });
  s = s.replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)');
  s = s.replace(/<(?:b|strong)\b[^>]*>([\s\S]*?)<\/(?:b|strong)>/gi, '**$1**');
  s = s.replace(/<(?:i|em)\b[^>]*>([\s\S]*?)<\/(?:i|em)>/gi, '*$1*');
  s = s.replace(/<(?:s|del|strike)\b[^>]*>([\s\S]*?)<\/(?:s|del|strike)>/gi, '~~$1~~');
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, '`$1`');
  s = s.replace(/<span\b[^>]*background(?:-color)?\s*:[^>]*>([\s\S]*?)<\/span>/gi, '==$1==');

  s = s.replace(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi, (_m, listHtml) => {
    let idx = 0;
    const out = String(listHtml).replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_lm, itemHtml) => {
      idx += 1;
      return `\n${idx}. ${String(itemHtml).replace(/<[^>]+>/g, '').trim()}`;
    });
    return `\n${out}\n`;
  });
  s = s.replace(/<ul\b[^>]*>([\s\S]*?)<\/ul>/gi, (_m, listHtml) => {
    const out = String(listHtml).replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_lm, itemHtml) => {
      const cleaned = String(itemHtml).replace(/<[^>]+>/g, '').trim();
      if (/^- \[[ x]\] /i.test(cleaned)) return `\n${cleaned}`;
      return `\n- ${cleaned}`;
    });
    return `\n${out}\n`;
  });
  s = s.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, itemHtml) => {
    const cleaned = String(itemHtml).replace(/<[^>]+>/g, '').trim();
    if (/^- \[[ x]\] /i.test(cleaned)) return `\n${cleaned}`;
    return `\n- ${cleaned}`;
  });

  s = s
    .replace(/<hr\b[^>]*\/?>/gi, '\n\n---\n\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:div|p)>/gi, '\n')
    .replace(/<(?:div|p)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '');

  s = decodeXmlEntities(s);

  codeBlocks.forEach((blk, idx) => {
    s = s.replace(`__SYNAPSE_PRE_${idx}__`, blk);
  });

  return s
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function importEnexToVault(
  workspace: WorkspaceAdapter,
  enexFilePath: string,
  options: EnexImportOptions
): Promise<EnexImportResult> {
  const result: EnexImportResult = {
    totalParsed: 0,
    imported: 0,
    skippedDuplicate: 0,
    attachmentsSaved: 0,
    aiWashed: 0,
    createdPaths: [],
    errors: [],
  };

  const vaultBasePath = workspace.getBasePath();
  const targetFolder = (options.targetFolder || 'Synapse/Evernote').replace(/^\/+|\/+$/g, '');
  const attFolder = (options.attachmentsFolder || 'Attachments/Evernote').replace(/^\/+|\/+$/g, '');

  await ensureWorkspaceFolder(workspace, targetFolder);

  // Collect existing evernote_hash fingerprints in target folder for idempotent deduplication
  const existingHashes = new Set<string>();
  const allMdFiles = await workspace.listMarkdownFiles();
  for (const f of allMdFiles) {
    if (!f.path.startsWith(`${targetFolder}/`)) continue;
    try {
      const raw = await workspace.readText(f.path);
      const parsed = parseFrontmatterMessage(raw);
      if (parsed.meta.evernote_hash) {
        existingHashes.add(parsed.meta.evernote_hash);
      } else {
        const hm = raw.match(/^evernote_hash:\s*([a-f0-9]+)/m);
        if (hm) existingHashes.add(hm[1]);
      }
    } catch {
      // ignore read error
    }
  }

  await streamEnexNotes(enexFilePath, async (note) => {
    result.totalParsed += 1;
    const noteHash = crypto
      .createHash('sha256')
      .update(`${note.title}\n${note.rawContent}`)
      .digest('hex')
      .slice(0, 24);

    if (existingHashes.has(noteHash)) {
      result.skippedDuplicate += 1;
      options.onProgress?.({ done: result.totalParsed, title: note.title, stage: 'duplicate' });
      return;
    }

    try {
      const resourceNameByMd5 = new Map<string, { fileName: string; isImage: boolean }>();
      if (note.resources.length > 0) {
        await ensureWorkspaceFolder(workspace, attFolder);
        for (const res of note.resources) {
          if (!res.md5) continue;
          const ext = extensionFromMime(res.mime, res.fileName);
          const baseStem = res.fileName
            ? sanitizeFilename(path.basename(res.fileName, path.extname(res.fileName))).slice(0, 40)
            : 'attachment';
          const outName = `${baseStem}-${res.md5.slice(0, 8)}${ext}`;
          const outRel = `${attFolder}/${outName}`;
          const outAbs = path.join(vaultBasePath, attFolder, outName);
          const alreadyExists = workspace.exists
            ? await workspace.exists(outRel)
            : fs.existsSync(outAbs);
          if (!alreadyExists) {
            const bytes = Buffer.from(res.dataB64, 'base64');
            if (workspace.writeBinary) {
              await workspace.writeBinary(outRel, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
            } else {
              fs.mkdirSync(path.dirname(outAbs), { recursive: true });
              fs.writeFileSync(outAbs, bytes);
            }
            result.attachmentsSaved += 1;
          }
          resourceNameByMd5.set(res.md5, {
            fileName: outName,
            isImage: res.mime.toLowerCase().startsWith('image/') || res.mime.toLowerCase() === 'application/pdf',
          });
        }
      }

      let mdBody = enmlToMarkdown(note.rawContent, (hash) => {
        const hit = resourceNameByMd5.get(hash.toLowerCase());
        if (!hit) return '';
        return hit.isImage ? `![[${hit.fileName}]]` : `[[${hit.fileName}]]`;
      });

      if (options.aiWash && options.washNoteFn) {
        options.onProgress?.({ done: result.totalParsed, title: note.title, stage: 'washing' });
        const candidates = options.suggestCandidateLinks
          ? await options.suggestCandidateLinks(note.title, mdBody)
          : [];
        const washed = await options.washNoteFn({
          title: note.title,
          markdown: mdBody,
          tags: note.tags,
          candidateLinks: candidates,
        });
        if (washed && washed.trim()) {
          mdBody = washed.trim();
          result.aiWashed += 1;
        }
      }

      const safeTitle = sanitizeFilename(note.title || 'Untitled-Evernote') || 'Untitled-Evernote';
      let destPath = `${targetFolder}/${safeTitle}.md`;
      let suffix = 2;
      while (await workspace.getFileByPath(destPath)) {
        destPath = `${targetFolder}/${safeTitle}-${suffix}.md`;
        suffix += 1;
      }

      const fmLines = [
        '---',
        `title: "${(note.title || '').replace(/"/g, "'")}"`,
        'source: evernote-enex',
        `evernote_hash: ${noteHash}`,
        `created: ${note.created || new Date().toISOString()}`,
        `updated: ${note.updated || new Date().toISOString()}`,
      ];
      if (note.sourceUrl) fmLines.push(`source_url: "${note.sourceUrl.replace(/"/g, "'")}"`);
      if (note.tags.length > 0) {
        fmLines.push('tags:');
        note.tags.forEach((t) => fmLines.push(`  - "${t.replace(/"/g, "'")}"`));
      }
      fmLines.push('---', '');

      const fullNote = `${fmLines.join('\n')}\n# ${note.title}\n\n${mdBody}\n`;
      const snap = options.timeMachine?.captureSingleFileBeforeWrite(
        destPath,
        `Evernote import: ${note.title}`
      );
      await workspace.writeText(destPath, fullNote);
      snap?.commit([destPath]);

      existingHashes.add(noteHash);
      result.imported += 1;
      result.createdPaths.push(destPath);
      options.onProgress?.({ done: result.totalParsed, title: note.title, stage: 'imported' });
    } catch (err) {
      result.errors.push(`${note.title}: ${(err as Error).message}`);
    }
  });

  return result;
}
