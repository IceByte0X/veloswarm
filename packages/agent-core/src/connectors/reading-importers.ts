import type {
  ReadingImportResult,
  WorkspaceAdapter,
  WorkspaceFile,
} from '@synapse/shared-protocol';
import type { TimeMachine } from '../core/snapshot';
import {
  ensureWorkspaceFolder,
  sanitizeFilename,
  sha1Hex,
  stripEmoji,
} from '../core/utils';

export interface WeReadHighlightItem {
  chapter: string;
  quote: string;
  thought?: string;
  createdAt?: string;
  hash: string;
}

export interface ParsedWeReadBook {
  bookId: string;
  title: string;
  author: string;
  items: WeReadHighlightItem[];
}

export interface ParsedFlomoMemo {
  timestamp: string;
  monthKey: string;
  content: string;
  tags: string[];
  files: string[];
  hash: string;
}

export interface ReadingImportOptions {
  fallbackTitle?: string;
  timeMachine?: TimeMachine;
  onBeforeModify?: (file: WorkspaceFile) => Promise<void> | void;
  onImportedFile?: (file: WorkspaceFile) => Promise<void> | void;
}

function decodeHtmlEntities(input: string): string {
  return (input || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function htmlFragmentToMarkdown(html: string): string {
  let out = html || '';
  out = out.replace(/<br\s*\/?>/gi, '\n');
  out = out.replace(/<\/p>\s*<p[^>]*>/gi, '\n\n');
  out = out.replace(/<\/div>\s*<div[^>]*>/gi, '\n');
  out = out.replace(/<li[^>]*>/gi, '- ');
  out = out.replace(/<\/li>/gi, '\n');
  out = out.replace(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)');
  out = out.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**');
  out = out.replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, '*$2*');
  out = out.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`');
  out = out.replace(/<[^>]+>/g, '');
  out = decodeHtmlEntities(out);
  return out
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function makeWeReadHash(bookTitle: string, chapter: string, quote: string, thought?: string): string {
  const normalized = [bookTitle, chapter, quote, thought || '']
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .join('|');
  return sha1Hex(normalized, 12);
}

/**
 * Parse WeRead JSON or Markdown exports into normalized per-book highlight records.
 */
export function parseWeReadInput(rawText: string, fallbackBookTitle = 'WeRead Book'): ParsedWeReadBook[] {
  const trimmed = (rawText || '').trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const list = normalizeWeReadJsonArray(parsed, fallbackBookTitle);
      if (list.length > 0) return list;
    } catch {
      // fall back to Markdown parser
    }
  }

  return [parseWeReadMarkdown(trimmed, fallbackBookTitle)];
}

function normalizeWeReadJsonArray(raw: unknown, fallbackTitle: string): ParsedWeReadBook[] {
  const rawBooks: Array<Record<string, unknown>> = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === 'object') rawBooks.push(item as Record<string, unknown>);
    }
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.books)) {
      for (const b of obj.books) {
        if (b && typeof b === 'object') rawBooks.push(b as Record<string, unknown>);
      }
    } else {
      rawBooks.push(obj);
    }
  }

  const out: ParsedWeReadBook[] = [];
  for (const entry of rawBooks) {
    const bookMeta = (entry.book && typeof entry.book === 'object'
      ? (entry.book as Record<string, unknown>)
      : entry) as Record<string, unknown>;
    const title = String(bookMeta.title || entry.bookTitle || fallbackTitle).trim() || fallbackTitle;
    const author = String(bookMeta.author || entry.author || '').trim();
    const bookId = String(bookMeta.bookId || bookMeta.id || sha1Hex(title, 10));

    const chapterMap = new Map<string, string>();
    const rawChapters = Array.isArray(entry.chapters) ? entry.chapters : [];
    for (const ch of rawChapters) {
      if (ch && typeof ch === 'object') {
        const chObj = ch as Record<string, unknown>;
        if (chObj.chapterUid !== undefined && chObj.title) {
          chapterMap.set(String(chObj.chapterUid), String(chObj.title));
        }
      }
    }

    const candidates: Array<Record<string, unknown>> = [];
    for (const key of ['highlights', 'updated', 'bookmarks', 'notes', 'reviews', 'items']) {
      if (Array.isArray(entry[key])) {
        for (const row of entry[key] as Array<unknown>) {
          if (row && typeof row === 'object') candidates.push(row as Record<string, unknown>);
        }
      }
    }

    const items: WeReadHighlightItem[] = [];
    for (const row of candidates) {
      const reviewObj =
        row.review && typeof row.review === 'object' ? (row.review as Record<string, unknown>) : null;
      const quote = String(
        row.markText || row.abstract || reviewObj?.abstract || row.content || row.quote || row.text || ''
      ).trim();
      const thought = String(
        row.thought || row.note || reviewObj?.content || row.comment || ''
      ).trim();
      if (!quote && !thought) continue;

      const chUid = row.chapterUid !== undefined ? String(row.chapterUid) : '';
      const chapter = String(
        row.chapterName || row.chapterTitle || (chUid ? chapterMap.get(chUid) : '') || 'Highlights'
      ).trim();

      let createdAt = '';
      const ts = row.createTime ?? row.createdAt;
      if (typeof ts === 'number' && ts > 0) {
        const ms = ts < 1e12 ? ts * 1000 : ts;
        createdAt = new Date(ms).toISOString().slice(0, 10);
      } else if (typeof ts === 'string' && ts.trim()) {
        createdAt = ts.trim();
      }

      const finalQuote = quote || thought;
      const finalThought = quote && thought && thought !== quote ? thought : '';
      items.push({
        chapter,
        quote: finalQuote,
        thought: finalThought || undefined,
        createdAt: createdAt || undefined,
        hash: makeWeReadHash(title, chapter, finalQuote, finalThought),
      });
    }

    if (items.length > 0) {
      out.push({ bookId, title, author, items });
    }
  }
  return out;
}

function parseWeReadMarkdown(raw: string, fallbackTitle: string): ParsedWeReadBook {
  const lines = raw.split(/\r?\n/);
  let title = fallbackTitle;
  let author = '';
  let currentChapter = 'Highlights';
  const items: WeReadHighlightItem[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line) {
      i += 1;
      continue;
    }

    const h1 = line.match(/^#\s+(.+)$/);
    if (h1 && title === fallbackTitle) {
      title = stripEmoji(h1[1]).trim() || fallbackTitle;
      i += 1;
      continue;
    }

    const authorMatch = line.match(/^>?\s*(?:作者|Author)[:：]\s*(.+)$/i);
    if (authorMatch && !author) {
      author = authorMatch[1].trim();
      i += 1;
      continue;
    }

    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      currentChapter = stripEmoji(h2[1]).trim() || 'Highlights';
      i += 1;
      continue;
    }

    if (/^###\s+/.test(line)) {
      i += 1;
      continue;
    }

    if (line.startsWith('>')) {
      const quoteLines = [stripEmoji(line.replace(/^>\s*/, '')).trim()];
      i += 1;
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(stripEmoji(lines[i].trim().replace(/^>\s*/, '')).trim());
        i += 1;
      }
      const quote = quoteLines.filter(Boolean).join('\n').trim();
      if (!quote || /^(简介|分类|ISBN|豆瓣评分)/.test(quote)) continue;

      let thought = '';
      let peek = i;
      while (peek < lines.length && !lines[peek].trim()) peek += 1;
      if (peek < lines.length) {
        const nextLine = stripEmoji(lines[peek].trim());
        const thoughtMatch = nextLine.match(/^(?:[-*]\s*)?(?:【想法】|想法[:：]|Note[:：]|Thought[:：])\s*(.+)$/i);
        if (thoughtMatch) {
          thought = thoughtMatch[1].trim();
          i = peek + 1;
        }
      }

      items.push({
        chapter: currentChapter,
        quote,
        thought: thought || undefined,
        hash: makeWeReadHash(title, currentChapter, quote, thought),
      });
      continue;
    }

    const bulletMatch = line.match(/^[-*]\s+(.+)$/);
    if (bulletMatch) {
      const cleaned = stripEmoji(bulletMatch[1]).trim();
      if (!cleaned) {
        i += 1;
        continue;
      }
      const thoughtOnly = cleaned.match(/^(?:【想法】|想法[:：]|Note[:：]|Thought[:：])\s*(.+)$/i);
      if (thoughtOnly && items.length > 0 && !items[items.length - 1].thought) {
        const prev = items[items.length - 1];
        prev.thought = thoughtOnly[1].trim();
        prev.hash = makeWeReadHash(title, prev.chapter, prev.quote, prev.thought);
      } else {
        items.push({
          chapter: currentChapter,
          quote: cleaned,
          hash: makeWeReadHash(title, currentChapter, cleaned, ''),
        });
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  return {
    bookId: sha1Hex(title, 10),
    title,
    author,
    items,
  };
}

function renderWeReadItemsMarkdown(items: WeReadHighlightItem[]): string {
  const parts: string[] = [];
  let lastChapter = '';
  for (const item of items) {
    if (item.chapter && item.chapter !== lastChapter) {
      parts.push(`## ${item.chapter}`, '');
      lastChapter = item.chapter;
    }
    const quoted = item.quote
      .split(/\r?\n/)
      .map((l) => `> ${l}`)
      .join('\n');
    parts.push(quoted);
    if (item.thought) {
      parts.push('', `- **Thought**: ${item.thought}`);
    }
    if (item.createdAt) {
      parts.push(`- **Date**: ${item.createdAt}`);
    }
    parts.push(`<!-- wr:${item.hash} -->`, '');
  }
  return parts.join('\n');
}

/**
 * Import WeRead highlights incrementally per book into <targetFolder>/WeRead/.
 */
export async function importWeReadNotes(
  workspace: WorkspaceAdapter,
  rawText: string,
  targetFolder: string,
  options?: ReadingImportOptions
): Promise<ReadingImportResult> {
  const rootFolder = (targetFolder || 'Synapse/Reading').replace(/^\/+|\/+$/g, '');
  const wereadDir = `${rootFolder}/WeRead`;
  await ensureWorkspaceFolder(workspace, wereadDir);

  const books = parseWeReadInput(rawText, options?.fallbackTitle || 'WeRead Book');
  const result: ReadingImportResult = {
    source: 'weread',
    totalItems: books.reduce((sum, b) => sum + b.items.length, 0),
    notesUpdated: 0,
    itemsAdded: 0,
    itemsSkipped: 0,
    outputPaths: [],
  };

  for (const book of books) {
    if (book.items.length === 0) continue;
    const safeTitle = sanitizeFilename(book.title) || `WeRead-${book.bookId}`;
    const notePath = `${wereadDir}/${safeTitle}.md`;
    const existingFile = await workspace.getFileByPath(notePath);

    if (existingFile) {
      const currentRaw = await workspace.readText(existingFile.path);
      const seenHashes = new Set<string>();
      for (const m of currentRaw.matchAll(/<!--\s*wr:([a-f0-9]+)\s*-->/g)) {
        seenHashes.add(m[1]);
      }

      const freshItems = book.items.filter((item) => {
        if (seenHashes.has(item.hash) || currentRaw.includes(item.quote)) {
          return false;
        }
        seenHashes.add(item.hash);
        return true;
      });

      result.itemsSkipped += book.items.length - freshItems.length;
      if (freshItems.length === 0) continue;

      if (options?.onBeforeModify) await options.onBeforeModify(existingFile);
      const appended = renderWeReadItemsMarkdown(freshItems);
      const nextContent = `${currentRaw.trimEnd()}\n\n${appended}`.trimEnd() + '\n';
      const snap = options?.timeMachine?.captureSingleFileBeforeWrite(
        existingFile.path,
        `WeRead import: ${book.title}`
      );
      await workspace.writeText(existingFile.path, nextContent);
      snap?.commit([existingFile.path]);

      const updatedFile = (await workspace.getFileByPath(existingFile.path)) || existingFile;
      if (options?.onImportedFile) await options.onImportedFile(updatedFile);

      result.notesUpdated += 1;
      result.itemsAdded += freshItems.length;
      result.outputPaths.push(updatedFile.path);
    } else {
      const uniqueItems: WeReadHighlightItem[] = [];
      const seenHashes = new Set<string>();
      for (const item of book.items) {
        if (seenHashes.has(item.hash)) {
          result.itemsSkipped += 1;
          continue;
        }
        seenHashes.add(item.hash);
        uniqueItems.push(item);
      }

      const fm = [
        '---',
        'source: weread',
        `title: "${book.title.replace(/"/g, '\\"')}"`,
        `weread_book_id: ${book.bookId}`,
        book.author ? `author: "${book.author.replace(/"/g, '\\"')}"` : '',
        `weread_synced_at: ${new Date().toISOString()}`,
        '---',
      ]
        .filter(Boolean)
        .join('\n');

      const body = renderWeReadItemsMarkdown(uniqueItems);
      const fullContent = `${fm}\n\n# ${book.title}\n\n${body}`.trimEnd() + '\n';
      const snap = options?.timeMachine?.captureSingleFileBeforeWrite(
        notePath,
        `WeRead import: ${book.title}`
      );
      await workspace.writeText(notePath, fullContent);
      snap?.commit([notePath]);

      const created = (await workspace.getFileByPath(notePath)) || {
        path: notePath,
        basename: safeTitle,
        extension: 'md',
        mtimeMs: Date.now(),
        size: Buffer.byteLength(fullContent, 'utf-8'),
      };
      if (options?.onImportedFile) await options.onImportedFile(created);

      result.notesUpdated += 1;
      result.itemsAdded += uniqueItems.length;
      result.outputPaths.push(created.path);
    }
  }

  return result;
}

function extractNestedTags(text: string, explicitTags: string[] = []): string[] {
  const tags = new Set<string>();
  for (const t of explicitTags) {
    const clean = String(t || '').replace(/^#+/, '').trim();
    if (clean) tags.add(clean);
  }
  const matches = text.matchAll(/(?:^|[\s(])#([A-Za-z\u4e00-\u9fa5][A-Za-z0-9_\u4e00-\u9fa5/-]*)/g);
  for (const m of matches) {
    if (m[1]) tags.add(m[1]);
  }
  return Array.from(tags);
}

/**
 * Parse Flomo official HTML export or JSON payload into normalized memo objects.
 */
export function parseFlomoInput(rawText: string): ParsedFlomoMemo[] {
  const trimmed = (rawText || '').trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { memos?: unknown }).memos)
        ? ((parsed as { memos: unknown[] }).memos)
        : [];
      const memos: ParsedFlomoMemo[] = [];
      for (const row of arr) {
        if (!row || typeof row !== 'object') continue;
        const obj = row as Record<string, unknown>;
        const rawContent = String(obj.content || obj.text || '');
        const cleanContent = rawContent.includes('<')
          ? htmlFragmentToMarkdown(rawContent)
          : rawContent.trim();
        if (!cleanContent) continue;
        const timestamp = String(obj.created_at || obj.createdAt || obj.time || '').trim() || '0000-00-00 00:00:00';
        const monthMatch = timestamp.match(/^(\d{4}-\d{2})/);
        const monthKey = monthMatch ? monthMatch[1] : '0000-Unknown';
        const explicitTags = Array.isArray(obj.tags) ? obj.tags.map(String) : [];
        const files = Array.isArray(obj.files) ? obj.files.map(String) : [];
        memos.push({
          timestamp,
          monthKey,
          content: cleanContent,
          tags: extractNestedTags(cleanContent, explicitTags),
          files,
          hash: sha1Hex(`${timestamp}|${cleanContent.replace(/\s+/g, ' ')}`, 12),
        });
      }
      if (memos.length > 0) return memos;
    } catch {
      // fall through to HTML parser
    }
  }

  const memos: ParsedFlomoMemo[] = [];
  const memoChunks = trimmed.split(/<div\s+class=["'][^"']*\bmemo\b[^"']*["'][^>]*>/i).slice(1);
  for (const chunk of memoChunks) {
    const timeMatch = chunk.match(/<div\s+class=["'][^"']*\btime\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
    const contentMatch = chunk.match(/<div\s+class=["'][^"']*\bcontent\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
    const filesMatch = chunk.match(/<div\s+class=["'][^"']*\bfiles\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);

    const timestamp = htmlFragmentToMarkdown(timeMatch?.[1] || '') || '0000-00-00 00:00:00';
    const content = htmlFragmentToMarkdown(contentMatch?.[1] || '');
    if (!content) continue;

    const files: string[] = [];
    if (filesMatch?.[1]) {
      for (const img of filesMatch[1].matchAll(/<img[^>]+src=["']([^"']+)["'][^>]*>/gi)) {
        if (img[1]) files.push(img[1]);
      }
    }

    const monthMatch = timestamp.match(/^(\d{4}-\d{2})/);
    const monthKey = monthMatch ? monthMatch[1] : '0000-Unknown';
    memos.push({
      timestamp,
      monthKey,
      content,
      tags: extractNestedTags(content),
      files,
      hash: sha1Hex(`${timestamp}|${content.replace(/\s+/g, ' ')}`, 12),
    });
  }

  return memos;
}

function renderFlomoEntriesMarkdown(memos: ParsedFlomoMemo[]): string {
  return memos
    .map((m) => {
      const lines = [`### ${m.timestamp}`, '', m.content];
      if (m.files.length > 0) {
        lines.push('');
        for (const f of m.files) {
          lines.push(`![attachment](${f})`);
        }
      }
      lines.push(`<!-- flomo:${m.hash} -->`, '');
      return lines.join('\n');
    })
    .join('\n');
}

/**
 * Import Flomo memos grouped into monthly archive notes under <targetFolder>/Flomo/.
 */
export async function importFlomoNotes(
  workspace: WorkspaceAdapter,
  rawText: string,
  targetFolder: string,
  options?: ReadingImportOptions
): Promise<ReadingImportResult> {
  const rootFolder = (targetFolder || 'Synapse/Reading').replace(/^\/+|\/+$/g, '');
  const flomoDir = `${rootFolder}/Flomo`;
  await ensureWorkspaceFolder(workspace, flomoDir);

  const memos = parseFlomoInput(rawText);
  const byMonth = new Map<string, ParsedFlomoMemo[]>();
  for (const memo of memos) {
    const arr = byMonth.get(memo.monthKey) || [];
    arr.push(memo);
    byMonth.set(memo.monthKey, arr);
  }

  const result: ReadingImportResult = {
    source: 'flomo',
    totalItems: memos.length,
    notesUpdated: 0,
    itemsAdded: 0,
    itemsSkipped: 0,
    outputPaths: [],
  };

  for (const [monthKey, monthMemos] of byMonth.entries()) {
    const safeMonth = sanitizeFilename(monthKey);
    const notePath = `${flomoDir}/${safeMonth}.md`;
    const existingFile = await workspace.getFileByPath(notePath);
    const allTags = Array.from(new Set(monthMemos.flatMap((m) => m.tags))).slice(0, 40);

    if (existingFile) {
      const currentRaw = await workspace.readText(existingFile.path);
      const seenHashes = new Set<string>();
      for (const m of currentRaw.matchAll(/<!--\s*flomo:([a-f0-9]+)\s*-->/g)) {
        seenHashes.add(m[1]);
      }

      const fresh = monthMemos.filter((m) => {
        if (seenHashes.has(m.hash)) return false;
        seenHashes.add(m.hash);
        return true;
      });
      result.itemsSkipped += monthMemos.length - fresh.length;
      if (fresh.length === 0) continue;

      if (options?.onBeforeModify) await options.onBeforeModify(existingFile);
      const block = renderFlomoEntriesMarkdown(fresh);
      const nextContent = `${currentRaw.trimEnd()}\n\n${block}`.trimEnd() + '\n';
      const snap = options?.timeMachine?.captureSingleFileBeforeWrite(
        existingFile.path,
        `Flomo import: ${monthKey}`
      );
      await workspace.writeText(existingFile.path, nextContent);
      snap?.commit([existingFile.path]);

      const updatedFile = (await workspace.getFileByPath(existingFile.path)) || existingFile;
      if (options?.onImportedFile) await options.onImportedFile(updatedFile);

      result.notesUpdated += 1;
      result.itemsAdded += fresh.length;
      result.outputPaths.push(updatedFile.path);
    } else {
      const unique: ParsedFlomoMemo[] = [];
      const seenHashes = new Set<string>();
      for (const m of monthMemos) {
        if (seenHashes.has(m.hash)) {
          result.itemsSkipped += 1;
          continue;
        }
        seenHashes.add(m.hash);
        unique.push(m);
      }

      const tagsYaml = allTags.length
        ? `tags:\n${allTags.map((t) => `  - "${t.replace(/"/g, '\\"')}"`).join('\n')}`
        : '';

      const fm = [
        '---',
        'source: flomo',
        `month: ${monthKey}`,
        tagsYaml,
        `flomo_synced_at: ${new Date().toISOString()}`,
        '---',
      ]
        .filter(Boolean)
        .join('\n');

      const body = renderFlomoEntriesMarkdown(unique);
      const fullContent = `${fm}\n\n# Flomo Archive ${monthKey}\n\n${body}`.trimEnd() + '\n';
      const snap = options?.timeMachine?.captureSingleFileBeforeWrite(
        notePath,
        `Flomo import: ${monthKey}`
      );
      await workspace.writeText(notePath, fullContent);
      snap?.commit([notePath]);

      const created = (await workspace.getFileByPath(notePath)) || {
        path: notePath,
        basename: safeMonth,
        extension: 'md',
        mtimeMs: Date.now(),
        size: Buffer.byteLength(fullContent, 'utf-8'),
      };
      if (options?.onImportedFile) await options.onImportedFile(created);

      result.notesUpdated += 1;
      result.itemsAdded += unique.length;
      result.outputPaths.push(created.path);
    }
  }

  return result;
}
