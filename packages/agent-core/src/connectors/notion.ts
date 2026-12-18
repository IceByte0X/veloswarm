import type {
  HttpAdapter,
  NotionSyncResult,
  NotionTargetItem,
  WorkspaceAdapter,
  WorkspaceFile,
} from '@synapse/shared-protocol';
import type { TimeMachine } from '../core/snapshot';
import {
  ensureWorkspaceFolder,
  parseFrontmatterMessage,
  sanitizeFilename,
} from '../core/utils';
import { performHttp } from './http';

export interface NotionClientConfig {
  token: string;
  apiBaseUrl?: string;
  httpAdapter?: HttpAdapter;
}

interface NotionRichText {
  plain_text?: string;
  text?: { content?: string; link?: { url?: string } | null };
  href?: string | null;
  annotations?: {
    bold?: boolean;
    italic?: boolean;
    strikethrough?: boolean;
    code?: boolean;
  };
}

interface NotionBlockObj {
  id?: string;
  type: string;
  has_children?: boolean;
  [key: string]: unknown;
}

export interface PullNotionOptions {
  timeMachine?: TimeMachine;
  onBeforeModify?: (file: WorkspaceFile) => Promise<void> | void;
  onImportedFile?: (file: WorkspaceFile) => Promise<void> | void;
}

export class NotionBridgeClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly httpAdapter?: HttpAdapter;

  constructor(cfg: NotionClientConfig) {
    this.token = (cfg.token || '').trim();
    this.baseUrl = (cfg.apiBaseUrl || 'https://api.notion.com').replace(/\/+$/, '');
    this.httpAdapter = cfg.httpAdapter;
  }

  private async request<T = Record<string, unknown>>(
    endpoint: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET',
    bodyObj?: unknown
  ): Promise<T> {
    if (!this.token) {
      throw new Error('Notion integration token is missing.');
    }
    const reqOpts = {
      url: `${this.baseUrl}${endpoint}`,
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Notion-Version': '2022-06-28',
        'Content-Type': 'application/json',
      },
      body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
    };
    const resp = this.httpAdapter
      ? await this.httpAdapter.request(reqOpts)
      : await performHttp(reqOpts);
    if (resp.status < 200 || resp.status >= 300) {
      const msg =
        typeof resp.json === 'object' && resp.json !== null && 'message' in resp.json
          ? String((resp.json as { message?: unknown }).message)
          : resp.text.slice(0, 300);
      throw new Error(`Notion API HTTP ${resp.status}: ${msg}`);
    }
    return (resp.json || {}) as T;
  }

  async searchTargets(query = '', pageSize = 25): Promise<NotionTargetItem[]> {
    const body: Record<string, unknown> = { page_size: pageSize };
    if (query.trim()) body.query = query.trim();

    const data = await this.request<{ results?: Array<Record<string, unknown>> }>(
      '/v1/search',
      'POST',
      body
    );
    const results = Array.isArray(data.results) ? data.results : [];
    return results.map((item) => {
      const objType = item.object === 'database' ? 'database' : 'page';
      return {
        id: String(item.id || ''),
        objectType: objType,
        title: extractNotionTitle(item) || (objType === 'database' ? 'Untitled Database' : 'Untitled Page'),
        url: String(item.url || ''),
        lastEditedTime: String(item.last_edited_time || ''),
      };
    });
  }

  async getPage(pageId: string): Promise<Record<string, unknown>> {
    return this.request(`/v1/pages/${encodeURIComponent(pageId)}`, 'GET');
  }

  async queryDatabase(databaseId: string): Promise<Array<Record<string, unknown>>> {
    const pages: Array<Record<string, unknown>> = [];
    let cursor: string | undefined;
    do {
      const res = await this.request<{
        results?: Array<Record<string, unknown>>;
        has_more?: boolean;
        next_cursor?: string | null;
      }>(`/v1/databases/${encodeURIComponent(databaseId)}/query`, 'POST', {
        page_size: 100,
        start_cursor: cursor,
      });
      if (Array.isArray(res.results)) pages.push(...res.results);
      cursor = res.has_more && res.next_cursor ? res.next_cursor : undefined;
    } while (cursor);
    return pages;
  }

  async listAllChildBlocks(blockId: string): Promise<NotionBlockObj[]> {
    const blocks: NotionBlockObj[] = [];
    let cursor: string | undefined;
    do {
      const qs = cursor
        ? `?page_size=100&start_cursor=${encodeURIComponent(cursor)}`
        : '?page_size=100';
      const res = await this.request<{
        results?: NotionBlockObj[];
        has_more?: boolean;
        next_cursor?: string | null;
      }>(`/v1/blocks/${encodeURIComponent(blockId)}/children${qs}`, 'GET');
      if (Array.isArray(res.results)) blocks.push(...res.results);
      cursor = res.has_more && res.next_cursor ? res.next_cursor : undefined;
    } while (cursor);
    return blocks;
  }

  async fetchPageMarkdown(pageId: string): Promise<{ page: Record<string, unknown>; title: string; markdown: string }> {
    const page = await this.getPage(pageId);
    const title = extractNotionTitle(page) || 'Untitled';
    const blocks = await this.listAllChildBlocks(pageId);
    const markdown = await this.blocksToMarkdown(blocks, 0);
    return { page, title, markdown };
  }

  async blocksToMarkdown(blocks: NotionBlockObj[], depth = 0): Promise<string> {
    const indent = '  '.repeat(depth);
    const lines: string[] = [];

    for (const blk of blocks) {
      const data = (blk[blk.type] || {}) as Record<string, unknown>;
      const rt = richTextArrayToMd((data.rich_text || []) as NotionRichText[]);

      switch (blk.type) {
        case 'heading_1':
          lines.push(`# ${rt}`);
          break;
        case 'heading_2':
          lines.push(`## ${rt}`);
          break;
        case 'heading_3':
          lines.push(`### ${rt}`);
          break;
        case 'bulleted_list_item':
          lines.push(`${indent}- ${rt}`);
          break;
        case 'numbered_list_item':
          lines.push(`${indent}1. ${rt}`);
          break;
        case 'to_do':
          lines.push(`${indent}- [${data.checked ? 'x' : ' '}] ${rt}`);
          break;
        case 'quote':
          lines.push(
            rt
              .split('\n')
              .map((l) => `${indent}> ${l}`)
              .join('\n')
          );
          break;
        case 'callout':
          lines.push(
            `${indent}> [!note]\n` +
              rt
                .split('\n')
                .map((l) => `${indent}> ${l}`)
                .join('\n')
          );
          break;
        case 'code': {
          const lang = String(data.language || '').replace('plain text', '');
          lines.push(`\`\`\`${lang}\n${rt}\n\`\`\``);
          break;
        }
        case 'divider':
          lines.push('---');
          break;
        case 'bookmark':
          lines.push(`[Bookmark](${String(data.url || '')})`);
          break;
        case 'image': {
          const fileObj = (data.external || data.file || {}) as { url?: string };
          const caption = richTextArrayToMd((data.caption || []) as NotionRichText[]);
          if (fileObj.url) lines.push(`![${caption}](${fileObj.url})`);
          break;
        }
        case 'table_row': {
          const cells = Array.isArray(data.cells) ? (data.cells as NotionRichText[][]) : [];
          const rendered = cells.map((c) => richTextArrayToMd(c).replace(/\|/g, '\\|') || ' ');
          lines.push(`| ${rendered.join(' | ')} |`);
          break;
        }
        default:
          if (rt) lines.push(`${indent}${rt}`);
          break;
      }

      if (blk.has_children && blk.id && depth < 3) {
        const children = await this.listAllChildBlocks(blk.id);
        if (blk.type === 'table' && children.length > 0) {
          const tableRows: string[] = [];
          for (let r = 0; r < children.length; r++) {
            const rowMd = await this.blocksToMarkdown([children[r]], 0);
            tableRows.push(rowMd);
            if (r === 0) {
              const cols = Math.max(1, rowMd.split('|').length - 2);
              tableRows.push(`| ${Array.from({ length: cols }, () => ':---').join(' | ')} |`);
            }
          }
          lines.push(tableRows.join('\n'));
        } else if (children.length > 0) {
          lines.push(await this.blocksToMarkdown(children, depth + 1));
        }
      }
    }

    return lines.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  async overwritePageBlocks(pageId: string, markdown: string, newTitle?: string): Promise<void> {
    if (newTitle && newTitle.trim()) {
      const page = await this.getPage(pageId);
      const titlePropKey = findTitlePropertyKey(page);
      if (titlePropKey) {
        await this.request(`/v1/pages/${encodeURIComponent(pageId)}`, 'PATCH', {
          properties: {
            [titlePropKey]: {
              title: [{ type: 'text', text: { content: newTitle.trim().slice(0, 200) } }],
            },
          },
        });
      }
    }

    const existing = await this.listAllChildBlocks(pageId);
    for (const blk of existing) {
      if (blk.id) {
        await this.request(`/v1/blocks/${encodeURIComponent(blk.id)}`, 'DELETE');
      }
    }

    const blocks = markdownToNotionBlocks(markdown);
    for (let i = 0; i < blocks.length; i += 100) {
      const batch = blocks.slice(i, i + 100);
      await this.request(`/v1/blocks/${encodeURIComponent(pageId)}/children`, 'PATCH', {
        children: batch,
      });
    }
  }
}

export function extractNotionTitle(obj: Record<string, unknown>): string {
  if (Array.isArray(obj.title)) {
    return richTextArrayToMd(obj.title as NotionRichText[]).trim();
  }
  const props = obj.properties as Record<string, Record<string, unknown>> | undefined;
  if (!props) return '';
  for (const prop of Object.values(props)) {
    if (prop && prop.type === 'title' && Array.isArray(prop.title)) {
      return richTextArrayToMd(prop.title as NotionRichText[]).trim();
    }
  }
  return '';
}

function findTitlePropertyKey(page: Record<string, unknown>): string | null {
  const props = page.properties as Record<string, Record<string, unknown>> | undefined;
  if (!props) return null;
  for (const [k, v] of Object.entries(props)) {
    if (v && v.type === 'title') return k;
  }
  return null;
}

export function richTextArrayToMd(arr: NotionRichText[]): string {
  if (!Array.isArray(arr)) return '';
  return arr
    .map((item) => {
      let txt = item.plain_text ?? item.text?.content ?? '';
      if (!txt) return '';
      const url = item.href || item.text?.link?.url;
      const ann = item.annotations || {};
      if (ann.code) txt = `\`${txt}\``;
      if (ann.bold) txt = `**${txt}**`;
      if (ann.italic) txt = `*${txt}*`;
      if (ann.strikethrough) txt = `~~${txt}~~`;
      if (url) txt = `[${txt}](${url})`;
      return txt;
    })
    .join('');
}

export function inlineMdToNotionRichText(text: string): NotionRichText[] {
  const out: NotionRichText[] = [];
  const tokenRe = /(\[[^\]]+\]\([^)]+\)|`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*]+\*)/g;
  let lastIdx = 0;
  let m: RegExpExecArray | null;

  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > lastIdx) {
      out.push({ text: { content: text.slice(lastIdx, m.index) } });
    }
    const tok = m[0];
    if (tok.startsWith('[')) {
      const lm = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (lm) {
        out.push({ text: { content: lm[1], link: { url: lm[2] } } });
      }
    } else if (tok.startsWith('`')) {
      out.push({ text: { content: tok.slice(1, -1) }, annotations: { code: true } });
    } else if (tok.startsWith('**')) {
      out.push({ text: { content: tok.slice(2, -2) }, annotations: { bold: true } });
    } else if (tok.startsWith('~~')) {
      out.push({ text: { content: tok.slice(2, -2) }, annotations: { strikethrough: true } });
    } else if (tok.startsWith('*')) {
      out.push({ text: { content: tok.slice(1, -1) }, annotations: { italic: true } });
    }
    lastIdx = tokenRe.lastIndex;
  }

  if (lastIdx < text.length) {
    out.push({ text: { content: text.slice(lastIdx) } });
  }
  return out.length > 0 ? out : [{ text: { content: text } }];
}

export function markdownToNotionBlocks(markdown: string): Array<Record<string, unknown>> {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  const blocks: Array<Record<string, unknown>> = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim() || 'plain text';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push({
        object: 'block',
        type: 'code',
        code: {
          language: lang,
          rich_text: [{ type: 'text', text: { content: codeLines.join('\n').slice(0, 1950) } }],
        },
      });
      continue;
    }

    if (/^---+$/.test(trimmed)) {
      blocks.push({ object: 'block', type: 'divider', divider: {} });
      i += 1;
      continue;
    }

    const h3 = trimmed.match(/^###\s+(.+)$/);
    if (h3) {
      blocks.push({
        object: 'block',
        type: 'heading_3',
        heading_3: { rich_text: inlineMdToNotionRichText(h3[1]) },
      });
      i += 1;
      continue;
    }
    const h2 = trimmed.match(/^##\s+(.+)$/);
    if (h2) {
      blocks.push({
        object: 'block',
        type: 'heading_2',
        heading_2: { rich_text: inlineMdToNotionRichText(h2[1]) },
      });
      i += 1;
      continue;
    }
    const h1 = trimmed.match(/^#\s+(.+)$/);
    if (h1) {
      blocks.push({
        object: 'block',
        type: 'heading_1',
        heading_1: { rich_text: inlineMdToNotionRichText(h1[1]) },
      });
      i += 1;
      continue;
    }

    const todo = trimmed.match(/^-\s+\[([ xX])\]\s+(.+)$/);
    if (todo) {
      blocks.push({
        object: 'block',
        type: 'to_do',
        to_do: {
          checked: todo[1].toLowerCase() === 'x',
          rich_text: inlineMdToNotionRichText(todo[2]),
        },
      });
      i += 1;
      continue;
    }

    const bullet = trimmed.match(/^[-*]\s+(.+)$/);
    if (bullet) {
      blocks.push({
        object: 'block',
        type: 'bulleted_list_item',
        bulleted_list_item: { rich_text: inlineMdToNotionRichText(bullet[1]) },
      });
      i += 1;
      continue;
    }

    const num = trimmed.match(/^\d+\.\s+(.+)$/);
    if (num) {
      blocks.push({
        object: 'block',
        type: 'numbered_list_item',
        numbered_list_item: { rich_text: inlineMdToNotionRichText(num[1]) },
      });
      i += 1;
      continue;
    }

    const quote = trimmed.match(/^>\s?(.*)$/);
    if (quote) {
      blocks.push({
        object: 'block',
        type: 'quote',
        quote: { rich_text: inlineMdToNotionRichText(quote[1]) },
      });
      i += 1;
      continue;
    }

    blocks.push({
      object: 'block',
      type: 'paragraph',
      paragraph: { rich_text: inlineMdToNotionRichText(trimmed.slice(0, 1950)) },
    });
    i += 1;
  }

  return blocks;
}

export function notionPropertiesToFrontmatter(page: Record<string, unknown>, extra: Record<string, string> = {}): string {
  const lines = ['---'];
  const title = extractNotionTitle(page) || 'Untitled';
  lines.push(`title: "${title.replace(/"/g, "'")}"`);
  lines.push('source: notion-mirror');
  lines.push(`notion_id: ${String(page.id || '')}`);
  if (page.url) lines.push(`notion_url: "${String(page.url).replace(/"/g, "'")}"`);
  if (page.last_edited_time) lines.push(`notion_last_edited: ${String(page.last_edited_time)}`);

  const props = page.properties as Record<string, Record<string, unknown>> | undefined;
  if (props) {
    for (const [key, prop] of Object.entries(props)) {
      if (!prop || prop.type === 'title') continue;
      const safeKey = key.trim().toLowerCase().replace(/[^a-z0-9_\u4e00-\u9fff]+/g, '_');
      if (!safeKey) continue;
      if (prop.type === 'select' && prop.select && typeof prop.select === 'object') {
        const name = (prop.select as { name?: string }).name;
        if (name) lines.push(`${safeKey}: "${name.replace(/"/g, "'")}"`);
      } else if (prop.type === 'status' && prop.status && typeof prop.status === 'object') {
        const name = (prop.status as { name?: string }).name;
        if (name) lines.push(`${safeKey}: "${name.replace(/"/g, "'")}"`);
      } else if (prop.type === 'multi_select' && Array.isArray(prop.multi_select)) {
        const vals = (prop.multi_select as Array<{ name?: string }>).map((x) => x.name).filter(Boolean);
        if (vals.length > 0) {
          lines.push(`${safeKey}:`);
          vals.forEach((v) => lines.push(`  - "${String(v).replace(/"/g, "'")}"`));
        }
      } else if (prop.type === 'checkbox') {
        lines.push(`${safeKey}: ${Boolean(prop.checkbox)}`);
      } else if (prop.type === 'number' && prop.number !== null && prop.number !== undefined) {
        lines.push(`${safeKey}: ${Number(prop.number)}`);
      } else if (prop.type === 'date' && prop.date && typeof prop.date === 'object') {
        const start = (prop.date as { start?: string }).start;
        if (start) lines.push(`${safeKey}: ${start}`);
      } else if ((prop.type === 'url' || prop.type === 'email') && prop[prop.type]) {
        lines.push(`${safeKey}: "${String(prop[prop.type]).replace(/"/g, "'")}"`);
      } else if (prop.type === 'rich_text' && Array.isArray(prop.rich_text)) {
        const txt = richTextArrayToMd(prop.rich_text as NotionRichText[]).trim();
        if (txt) lines.push(`${safeKey}: "${txt.replace(/"/g, "'")}"`);
      }
    }
  }

  Object.entries(extra).forEach(([k, v]) => {
    if (v) lines.push(`${k}: ${v}`);
  });
  lines.push('---', '');
  return lines.join('\n');
}

export async function pullNotionTargetToVault(
  workspace: WorkspaceAdapter,
  client: NotionBridgeClient,
  target: NotionTargetItem,
  targetFolder: string,
  optionsOrCallback?: ((file: WorkspaceFile) => Promise<void> | void) | PullNotionOptions
): Promise<NotionSyncResult> {
  const opts: PullNotionOptions =
    typeof optionsOrCallback === 'function'
      ? { onImportedFile: optionsOrCallback }
      : optionsOrCallback || {};

  const result: NotionSyncResult = {
    pulled: 0,
    skippedUnchanged: 0,
    updatedPaths: [],
    errors: [],
  };

  const folder = (targetFolder || 'Synapse/Notion').replace(/^\/+|\/+$/g, '');
  await ensureWorkspaceFolder(workspace, folder);

  // Map existing notion_id -> WorkspaceFile in target folder for incremental sync
  const existingById = new Map<string, { file: WorkspaceFile; lastEdited: string }>();
  const allMdFiles = await workspace.listMarkdownFiles();
  for (const f of allMdFiles) {
    if (!f.path.startsWith(`${folder}/`)) continue;
    try {
      const raw = await workspace.readText(f.path);
      const parsed = parseFrontmatterMessage(raw);
      const nid = parsed.meta.notion_id || '';
      const edited = parsed.meta.notion_last_edited || '';
      if (nid) {
        existingById.set(nid, { file: f, lastEdited: edited });
      }
    } catch {
      // ignore read issue
    }
  }

  const pagesToSync: Array<Record<string, unknown>> = [];
  if (target.objectType === 'database') {
    const rows = await client.queryDatabase(target.id);
    pagesToSync.push(...rows);
  } else {
    pagesToSync.push(await client.getPage(target.id));
  }

  const subDir =
    target.objectType === 'database'
      ? `${folder}/${sanitizeFilename(target.title || 'Database')}`
      : folder;
  await ensureWorkspaceFolder(workspace, subDir);

  for (const page of pagesToSync) {
    const pid = String(page.id || '');
    const pEdited = String(page.last_edited_time || '');
    const title = extractNotionTitle(page) || `Notion-${pid.slice(0, 8)}`;

    try {
      const existing = existingById.get(pid);
      if (existing && pEdited && existing.lastEdited === pEdited) {
        result.skippedUnchanged += 1;
        continue;
      }

      const blocks = await client.listAllChildBlocks(pid);
      const mdBody = await client.blocksToMarkdown(blocks, 0);
      const fm = notionPropertiesToFrontmatter(page, {
        notion_synced_at: new Date().toISOString(),
      });
      const content = `${fm}\n# ${title}\n\n${mdBody}\n`;

      let destPath: string;
      if (existing) {
        destPath = existing.file.path;
        if (opts.onBeforeModify) await opts.onBeforeModify(existing.file);
      } else {
        const safeName = sanitizeFilename(title) || `Notion-${pid.slice(0, 8)}`;
        destPath = `${subDir}/${safeName}.md`;
        let suffix = 2;
        while (await workspace.getFileByPath(destPath)) {
          destPath = `${subDir}/${safeName}-${suffix}.md`;
          suffix += 1;
        }
      }

      const snap = opts.timeMachine?.captureSingleFileBeforeWrite(destPath, `Notion sync: ${title}`);
      await workspace.writeText(destPath, content);
      snap?.commit([destPath]);

      const written = (await workspace.getFileByPath(destPath)) || {
        path: destPath,
        basename: destPath.split('/').pop()?.replace(/\.md$/i, '') || title,
        extension: 'md',
        mtimeMs: Date.now(),
        size: Buffer.byteLength(content, 'utf-8'),
      };

      result.pulled += 1;
      result.updatedPaths.push(written.path);
      if (opts.onImportedFile) await opts.onImportedFile(written);
    } catch (err) {
      result.errors.push(`${title}: ${(err as Error).message}`);
    }
  }

  return result;
}
