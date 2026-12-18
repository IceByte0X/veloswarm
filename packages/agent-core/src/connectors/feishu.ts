import type {
  FeishuSyncResult,
  FeishuTargetItem,
  HttpAdapter,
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

export interface FeishuClientConfig {
  appId: string;
  appSecret: string;
  apiBaseUrl?: string;
  httpAdapter?: HttpAdapter;
}

interface FeishuTextStyle {
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  inline_code?: boolean;
  link?: { url?: string };
}

interface FeishuTextElement {
  text_run?: {
    content?: string;
    text_element_style?: FeishuTextStyle;
  };
  mention_user?: { user_id?: string };
  mention_doc?: { title?: string; url?: string };
  equation?: { content?: string };
}

export interface FeishuDocxBlock {
  block_id?: string;
  parent_id?: string;
  block_type: number;
  children?: string[];
  [key: string]: unknown;
}

export interface FeishuDocMeta {
  documentId: string;
  revisionId: number;
  title: string;
}

interface FeishuEnvelope<T = Record<string, unknown>> {
  code?: number;
  msg?: string;
  tenant_access_token?: string;
  expire?: number;
  data?: T;
}

const FEISHU_LANG_TO_NAME: Record<number, string> = {
  1: 'plaintext',
  7: 'bash',
  22: 'go',
  29: 'java',
  30: 'javascript',
  33: 'json',
  39: 'markdown',
  49: 'python',
  53: 'rust',
  56: 'sql',
  60: 'typescript',
  63: 'yaml',
};

const NAME_TO_FEISHU_LANG: Record<string, number> = Object.fromEntries(
  Object.entries(FEISHU_LANG_TO_NAME).map(([k, v]) => [v, Number(k)])
);

/**
 * Parse a pasted Feishu Docx or Wiki URL or raw token into type + token.
 */
export function parseFeishuReference(input: string): {
  kind: 'docx' | 'wiki';
  token: string;
} | null {
  const raw = (input || '').trim();
  if (!raw) return null;
  const wikiMatch = raw.match(/\/wiki\/([A-Za-z0-9_-]+)/i);
  if (wikiMatch) return { kind: 'wiki', token: wikiMatch[1] };
  const docxMatch = raw.match(/\/docx\/([A-Za-z0-9_-]+)/i);
  if (docxMatch) return { kind: 'docx', token: docxMatch[1] };
  const tokenOnly = raw.match(/^[A-Za-z0-9_-]{8,}$/);
  if (tokenOnly) return { kind: 'docx', token: raw };
  return null;
}

export class FeishuBridgeClient {
  private readonly appId: string;
  private readonly appSecret: string;
  private readonly baseUrl: string;
  private readonly httpAdapter?: HttpAdapter;
  private cachedToken = '';
  private tokenExpiresAtMs = 0;
  private inflightTokenPromise: Promise<string> | null = null;

  constructor(cfg: FeishuClientConfig) {
    this.appId = (cfg.appId || '').trim();
    this.appSecret = (cfg.appSecret || '').trim();
    this.baseUrl = (cfg.apiBaseUrl || 'https://open.feishu.cn')
      .replace(/\/+$/, '')
      .replace(/\/open-apis$/i, '');
    this.httpAdapter = cfg.httpAdapter;
  }

  private async doHttp(opts: Parameters<typeof performHttp>[0]) {
    return this.httpAdapter ? this.httpAdapter.request(opts) : performHttp(opts);
  }

  /**
   * Fetch and cache tenant_access_token using App ID and App Secret (single-flight safe).
   */
  async getTenantAccessToken(forceRefresh = false): Promise<string> {
    if (!this.appId || !this.appSecret) {
      throw new Error('Feishu App ID and App Secret are required.');
    }
    if (!forceRefresh && this.cachedToken && Date.now() < this.tokenExpiresAtMs) {
      return this.cachedToken;
    }
    if (!forceRefresh && this.inflightTokenPromise) {
      return this.inflightTokenPromise;
    }

    const fetchPromise = (async () => {
      const resp = await this.doHttp({
        url: `${this.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          app_id: this.appId,
          app_secret: this.appSecret,
        }),
      });

      const json = (resp.json || {}) as FeishuEnvelope;
      if (resp.status < 200 || resp.status >= 300 || (json.code ?? -1) !== 0 || !json.tenant_access_token) {
        throw new Error(
          `Feishu Auth failed (${resp.status}, code=${json.code ?? 'n/a'}): ${json.msg || resp.text.slice(0, 200)}`
        );
      }

      const ttlSec = Math.max(120, Number(json.expire || 7200) - 120);
      this.cachedToken = json.tenant_access_token;
      this.tokenExpiresAtMs = Date.now() + ttlSec * 1000;
      return this.cachedToken;
    })();

    this.inflightTokenPromise = fetchPromise;
    try {
      return await fetchPromise;
    } finally {
      if (this.inflightTokenPromise === fetchPromise) {
        this.inflightTokenPromise = null;
      }
    }
  }

  private async request<T = Record<string, unknown>>(
    endpoint: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE' = 'GET',
    bodyObj?: unknown,
    retryAuth = true
  ): Promise<T> {
    const token = await this.getTenantAccessToken();
    const resp = await this.doHttp({
      url: `${this.baseUrl}${endpoint}`,
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
    });

    const json = (resp.json || {}) as FeishuEnvelope<T>;
    if (retryAuth && (json.code === 99991663 || json.code === 99991661)) {
      await this.getTenantAccessToken(true);
      return this.request<T>(endpoint, method, bodyObj, false);
    }

    if (resp.status < 200 || resp.status >= 300 || (json.code ?? 0) !== 0) {
      throw new Error(
        `Feishu API error (${resp.status}, code=${json.code ?? 'n/a'}): ${json.msg || resp.text.slice(0, 240)}`
      );
    }

    return (json.data ?? (json as unknown)) as T;
  }

  async listWikiSpaces(maxSpaces = 20): Promise<Array<{ spaceId: string; name: string; description: string }>> {
    const spaces: Array<{ spaceId: string; name: string; description: string }> = [];
    let pageToken = '';
    do {
      const qs = new URLSearchParams({ page_size: '20' });
      if (pageToken) qs.set('page_token', pageToken);
      const data = await this.request<{
        items?: Array<{ space_id?: string; name?: string; description?: string }>;
        has_more?: boolean;
        page_token?: string;
      }>(`/open-apis/wiki/v2/spaces?${qs.toString()}`, 'GET');

      for (const item of data.items || []) {
        if (item.space_id) {
          spaces.push({
            spaceId: item.space_id,
            name: item.name || item.space_id,
            description: item.description || '',
          });
        }
        if (spaces.length >= maxSpaces) break;
      }
      pageToken = data.has_more && data.page_token && spaces.length < maxSpaces ? data.page_token : '';
    } while (pageToken);

    return spaces;
  }

  async resolveWikiNode(nodeToken: string): Promise<FeishuTargetItem> {
    const data = await this.request<{
      node?: {
        node_token?: string;
        obj_token?: string;
        obj_type?: string;
        title?: string;
        space_id?: string;
      };
    }>(`/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(nodeToken)}`, 'GET');
    const n = data.node;
    if (!n || !n.obj_token) {
      throw new Error(`Wiki node not found: ${nodeToken}`);
    }
    return {
      token: n.obj_token,
      nodeToken: n.node_token || nodeToken,
      objectType: 'wiki',
      title: n.title || n.obj_token,
      url: `${this.baseUrl.replace('open.', '')}/wiki/${n.node_token || nodeToken}`,
    };
  }

  async listWikiNodes(spaceId: string, maxNodes = 40): Promise<FeishuTargetItem[]> {
    const results: FeishuTargetItem[] = [];
    const host = this.baseUrl.replace('open.', '');

    const walk = async (parentToken: string, depth: number) => {
      if (depth > 3 || results.length >= maxNodes) return;
      let pageToken = '';
      do {
        const qs = new URLSearchParams({ page_size: '50' });
        if (parentToken) qs.set('parent_node_token', parentToken);
        if (pageToken) qs.set('page_token', pageToken);
        const data = await this.request<{
          items?: Array<{
            node_token?: string;
            obj_token?: string;
            obj_type?: string;
            title?: string;
            has_child?: boolean;
          }>;
          has_more?: boolean;
          page_token?: string;
        }>(`/open-apis/wiki/v2/spaces/${encodeURIComponent(spaceId)}/nodes?${qs.toString()}`, 'GET');

        for (const item of data.items || []) {
          if (results.length >= maxNodes) break;
          if (item.obj_token && (item.obj_type === 'docx' || item.obj_type === 'doc')) {
            results.push({
              token: item.obj_token,
              nodeToken: item.node_token,
              objectType: 'wiki',
              title: item.title || item.obj_token,
              url: `${host}/wiki/${item.node_token || item.obj_token}`,
            });
          }
          if (item.has_child && item.node_token && results.length < maxNodes) {
            await walk(item.node_token, depth + 1);
          }
        }
        pageToken = data.has_more && data.page_token && results.length < maxNodes ? data.page_token : '';
      } while (pageToken);
    };

    await walk('', 0);
    return results;
  }

  async getDocumentMeta(documentId: string): Promise<FeishuDocMeta> {
    const data = await this.request<{
      document?: { document_id?: string; revision_id?: number; title?: string };
    }>(`/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}`, 'GET');

    const doc = data.document || {};
    return {
      documentId: doc.document_id || documentId,
      revisionId: Number(doc.revision_id ?? 1),
      title: doc.title || `Feishu-${documentId.slice(0, 8)}`,
    };
  }

  async listAllDocumentBlocks(documentId: string): Promise<FeishuDocxBlock[]> {
    const items: FeishuDocxBlock[] = [];
    let pageToken = '';
    do {
      const qs = new URLSearchParams({ page_size: '200' });
      if (pageToken) qs.set('page_token', pageToken);
      const data = await this.request<{
        items?: FeishuDocxBlock[];
        has_more?: boolean;
        page_token?: string;
      }>(`/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/blocks?${qs.toString()}`, 'GET');

      if (Array.isArray(data.items)) {
        items.push(...data.items);
      }
      pageToken = data.has_more && data.page_token ? data.page_token : '';
    } while (pageToken);
    return items;
  }

  async fetchDocumentMarkdown(documentId: string): Promise<{ meta: FeishuDocMeta; markdown: string }> {
    const [meta, blocks] = await Promise.all([
      this.getDocumentMeta(documentId),
      this.listAllDocumentBlocks(documentId),
    ]);
    const body = feishuBlocksToMarkdown(blocks, documentId);
    return { meta, markdown: body };
  }

  /**
   * Replace document body blocks cleanly while keeping root page block intact.
   */
  async overwriteDocxBlocks(
    documentId: string,
    markdownBody: string
  ): Promise<{ documentId: string; revisionId: number; blockCount: number }> {
    const currentBlocks = await this.listAllDocumentBlocks(documentId);
    const rootBlock =
      currentBlocks.find((b) => b.block_id === documentId || b.block_type === 1) || null;
    const existingChildCount =
      rootBlock?.children?.length ??
      currentBlocks.filter((b) => b.block_type !== 1 && b.parent_id === documentId).length;

    if (existingChildCount > 0) {
      await this.request(
        `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(documentId)}/children/batch_delete`,
        'DELETE',
        { start_index: 0, end_index: existingChildCount }
      );
    }

    const newBlocks = markdownToFeishuBlocks(markdownBody);
    const chunkSize = 40;
    for (let i = 0; i < newBlocks.length; i += chunkSize) {
      const chunk = newBlocks.slice(i, i + chunkSize);
      await this.request(
        `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(documentId)}/children`,
        'POST',
        { children: chunk, index: -1 }
      );
    }

    const updatedMeta = await this.getDocumentMeta(documentId);
    return {
      documentId,
      revisionId: updatedMeta.revisionId,
      blockCount: newBlocks.length,
    };
  }
}

function elementsToMarkdown(elements: FeishuTextElement[] | undefined): string {
  if (!Array.isArray(elements)) return '';
  return elements
    .map((el) => {
      if (el.text_run) {
        let content = el.text_run.content ?? '';
        if (!content) return '';
        const st = el.text_run.text_element_style;
        if (st?.inline_code) content = `\`${content}\``;
        if (st?.bold) content = `**${content}**`;
        if (st?.italic) content = `*${content}*`;
        if (st?.strikethrough) content = `~~${content}~~`;
        if (st?.link?.url) {
          let href = st.link.url;
          try {
            href = decodeURIComponent(href);
          } catch {
            // keep original URL
          }
          content = `[${content}](${href})`;
        }
        return content;
      }
      if (el.equation?.content) {
        return `$${el.equation.content}$`;
      }
      if (el.mention_doc?.title) {
        return el.mention_doc.url
          ? `[${el.mention_doc.title}](${el.mention_doc.url})`
          : el.mention_doc.title;
      }
      if (el.mention_user?.user_id) {
        return `@${el.mention_user.user_id}`;
      }
      return '';
    })
    .join('');
}

function getBlockPayload(block: FeishuDocxBlock): Record<string, unknown> | undefined {
  const candidates = [
    'page',
    'text',
    'heading1',
    'heading2',
    'heading3',
    'heading4',
    'heading5',
    'heading6',
    'heading7',
    'heading8',
    'heading9',
    'bullet',
    'ordered',
    'code',
    'quote',
    'todo',
    'callout',
  ];
  for (const key of candidates) {
    if (key in block && typeof block[key] === 'object' && block[key] !== null) {
      return block[key] as Record<string, unknown>;
    }
  }
  return undefined;
}

/**
 * Render flat or tree-structured Feishu Docx blocks into clean Markdown.
 */
export function feishuBlocksToMarkdown(blocks: FeishuDocxBlock[], rootDocId?: string): string {
  if (!Array.isArray(blocks) || blocks.length === 0) return '';

  const byId = new Map<string, FeishuDocxBlock>();
  for (const b of blocks) {
    if (b.block_id) byId.set(b.block_id, b);
  }

  const root =
    (rootDocId ? byId.get(rootDocId) : undefined) ||
    blocks.find((b) => b.block_type === 1) ||
    null;

  const lines: string[] = [];
  const visited = new Set<string>();

  const renderBlock = (block: FeishuDocxBlock, indentLevel: number, quoteDepth: number): void => {
    if (block.block_id) {
      if (visited.has(block.block_id)) return;
      visited.add(block.block_id);
    }

    const prefixIndent = '  '.repeat(indentLevel);
    const quotePrefix = quoteDepth > 0 ? '> '.repeat(quoteDepth) : '';
    const payload = getBlockPayload(block);
    const elements = (payload?.elements as FeishuTextElement[] | undefined) || undefined;
    const text = elementsToMarkdown(elements);

    switch (block.block_type) {
      case 1: {
        for (const cid of block.children || []) {
          const child = byId.get(cid);
          if (child) renderBlock(child, 0, 0);
        }
        return;
      }
      case 2:
        if (text.trim()) lines.push(`${quotePrefix}${text}`, '');
        break;
      case 3:
      case 4:
      case 5:
      case 6:
      case 7:
      case 8:
      case 9:
      case 10:
      case 11: {
        const level = Math.min(6, block.block_type - 2);
        if (text.trim()) lines.push(`${'#'.repeat(level)} ${text}`, '');
        break;
      }
      case 12:
        lines.push(`${quotePrefix}${prefixIndent}- ${text}`);
        for (const cid of block.children || []) {
          const child = byId.get(cid);
          if (child) renderBlock(child, indentLevel + 1, quoteDepth);
        }
        if (indentLevel === 0) lines.push('');
        return;
      case 13:
        lines.push(`${quotePrefix}${prefixIndent}1. ${text}`);
        for (const cid of block.children || []) {
          const child = byId.get(cid);
          if (child) renderBlock(child, indentLevel + 1, quoteDepth);
        }
        if (indentLevel === 0) lines.push('');
        return;
      case 14: {
        const style = payload?.style as { language?: number } | undefined;
        const lang = style?.language ? FEISHU_LANG_TO_NAME[style.language] || '' : '';
        lines.push(`\`\`\`${lang}`, text, '```', '');
        break;
      }
      case 15:
        lines.push(`> ${text}`, '');
        break;
      case 17: {
        const style = payload?.style as { done?: boolean } | undefined;
        const mark = style?.done ? 'x' : ' ';
        lines.push(`${quotePrefix}${prefixIndent}- [${mark}] ${text}`);
        return;
      }
      case 19:
        lines.push('> [!NOTE]');
        if (text.trim()) lines.push(`> ${text}`);
        for (const cid of block.children || []) {
          const child = byId.get(cid);
          if (child) renderBlock(child, 0, 1);
        }
        lines.push('');
        return;
      case 22:
        lines.push('---', '');
        break;
      case 27: {
        const img = block.image as { token?: string } | undefined;
        lines.push(`![feishu-image](feishu://image/${img?.token || 'media'})`, '');
        break;
      }
      case 34:
        for (const cid of block.children || []) {
          const child = byId.get(cid);
          if (child) renderBlock(child, indentLevel, quoteDepth + 1);
        }
        lines.push('');
        return;
      default:
        if (text.trim()) lines.push(`${quotePrefix}${text}`, '');
        break;
    }

    if (block.children?.length) {
      for (const cid of block.children) {
        const child = byId.get(cid);
        if (child) renderBlock(child, indentLevel, quoteDepth);
      }
    }
  };

  if (root && root.children && root.children.length > 0) {
    renderBlock(root, 0, 0);
  } else {
    for (const block of blocks) {
      if (block.block_type === 1) continue;
      renderBlock(block, 0, 0);
    }
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function inlineMdToFeishuElements(line: string): Array<Record<string, unknown>> {
  const elements: Array<Record<string, unknown>> = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|\*[^*]+\*)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(line)) !== null) {
    if (match.index > lastIdx) {
      elements.push({
        text_run: { content: line.slice(lastIdx, match.index), text_element_style: {} },
      });
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      elements.push({
        text_run: { content: token.slice(2, -2), text_element_style: { bold: true } },
      });
    } else if (token.startsWith('`') && token.endsWith('`')) {
      elements.push({
        text_run: { content: token.slice(1, -1), text_element_style: { inline_code: true } },
      });
    } else if (token.startsWith('[')) {
      const linkMatch = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (linkMatch) {
        elements.push({
          text_run: {
            content: linkMatch[1],
            text_element_style: { link: { url: encodeURI(linkMatch[2]) } },
          },
        });
      }
    } else if (token.startsWith('*') && token.endsWith('*')) {
      elements.push({
        text_run: { content: token.slice(1, -1), text_element_style: { italic: true } },
      });
    }
    lastIdx = match.index + token.length;
  }

  if (lastIdx < line.length) {
    elements.push({
      text_run: { content: line.slice(lastIdx), text_element_style: {} },
    });
  }
  if (elements.length === 0) {
    elements.push({ text_run: { content: line, text_element_style: {} } });
  }
  return elements;
}

/**
 * Convert Markdown into Feishu Docx block create payloads.
 */
export function markdownToFeishuBlocks(markdown: string): Array<Record<string, unknown>> {
  const { body } = parseFrontmatterMessage(markdown);
  const lines = body.split(/\r?\n/);
  const blocks: Array<Record<string, unknown>> = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith('```')) {
      const langName = trimmed.slice(3).trim().toLowerCase();
      const langCode = NAME_TO_FEISHU_LANG[langName] ?? 1;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push({
        block_type: 14,
        code: {
          style: { language: langCode },
          elements: [{ text_run: { content: codeLines.join('\n'), text_element_style: {} } }],
        },
      });
      continue;
    }

    if (/^---+$/.test(trimmed)) {
      blocks.push({ block_type: 22, divider: {} });
      i += 1;
      continue;
    }

    const hMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (hMatch) {
      const level = hMatch[1].length;
      const blockType = 2 + level;
      blocks.push({
        block_type: blockType,
        [`heading${level}`]: { elements: inlineMdToFeishuElements(hMatch[2]) },
      });
      i += 1;
      continue;
    }

    const todoMatch = trimmed.match(/^-\s+\[([ xX])\]\s+(.+)$/);
    if (todoMatch) {
      blocks.push({
        block_type: 17,
        todo: {
          style: { done: todoMatch[1].toLowerCase() === 'x' },
          elements: inlineMdToFeishuElements(todoMatch[2]),
        },
      });
      i += 1;
      continue;
    }

    const bulletMatch = trimmed.match(/^[-*]\s+(.+)$/);
    if (bulletMatch) {
      blocks.push({
        block_type: 12,
        bullet: { elements: inlineMdToFeishuElements(bulletMatch[1]) },
      });
      i += 1;
      continue;
    }

    const orderMatch = trimmed.match(/^\d+\.\s+(.+)$/);
    if (orderMatch) {
      blocks.push({
        block_type: 13,
        ordered: { elements: inlineMdToFeishuElements(orderMatch[1]) },
      });
      i += 1;
      continue;
    }

    const quoteMatch = trimmed.match(/^>\s?(.*)$/);
    if (quoteMatch) {
      blocks.push({
        block_type: 15,
        quote: { elements: inlineMdToFeishuElements(quoteMatch[1]) },
      });
      i += 1;
      continue;
    }

    const paraLines: string[] = [trimmed];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,6}\s|[-*]\s|\d+\.\s|>\s|```|---+$)/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    blocks.push({
      block_type: 2,
      text: { elements: inlineMdToFeishuElements(paraLines.join(' ')) },
    });
  }

  return blocks;
}

export async function syncFeishuTargetsToVault(
  workspace: WorkspaceAdapter,
  client: FeishuBridgeClient,
  targets: FeishuTargetItem[],
  targetFolder: string,
  options?: {
    timeMachine?: TimeMachine;
    onBeforeModify?: (file: WorkspaceFile) => Promise<void> | void;
    onImportedFile?: (file: WorkspaceFile) => Promise<void> | void;
  }
): Promise<FeishuSyncResult> {
  const result: FeishuSyncResult = {
    pulled: 0,
    skippedUnchanged: 0,
    updatedPaths: [],
    errors: [],
  };

  const folder = (targetFolder || 'Synapse/Feishu').replace(/^\/+|\/+$/g, '');
  await ensureWorkspaceFolder(workspace, folder);

  // Build map of existing feishu_doc_id -> WorkspaceFile + revision for incremental skip
  const existingByDocId = new Map<string, { file: WorkspaceFile; revision: string }>();
  const mdFiles = await workspace.listMarkdownFiles();
  for (const f of mdFiles) {
    if (!f.path.startsWith(`${folder}/`)) continue;
    try {
      const raw = await workspace.readText(f.path);
      const parsed = parseFrontmatterMessage(raw);
      const docId = parsed.meta.feishu_doc_id || '';
      const rev = parsed.meta.feishu_revision || '';
      if (docId) {
        existingByDocId.set(docId, { file: f, revision: rev });
      }
    } catch {
      // ignore read issue
    }
  }

  for (const target of targets) {
    try {
      const { meta, markdown } = await client.fetchDocumentMarkdown(target.token);
      const revStr = String(meta.revisionId);
      const existing = existingByDocId.get(meta.documentId);
      if (existing && existing.revision === revStr) {
        result.skippedUnchanged += 1;
        continue;
      }

      const title = target.title || meta.title || `Feishu-${meta.documentId.slice(0, 8)}`;
      const fmLines = [
        '---',
        `title: "${title.replace(/"/g, '\\"')}"`,
        `feishu_doc_id: ${meta.documentId}`,
        `feishu_revision: ${meta.revisionId}`,
      ];
      if (target.nodeToken) {
        fmLines.push(`feishu_wiki_node: ${target.nodeToken}`);
      }
      if (target.url) {
        fmLines.push(`feishu_url: "${target.url}"`);
      }
      fmLines.push(`feishu_synced_at: ${new Date().toISOString()}`, '---');

      const content = `${fmLines.join('\n')}\n\n# ${title}\n\n${markdown}\n`;

      let destPath: string;
      if (existing) {
        destPath = existing.file.path;
        if (options?.onBeforeModify) await options.onBeforeModify(existing.file);
      } else {
        const safeName = sanitizeFilename(title) || `Feishu-${meta.documentId.slice(0, 8)}`;
        destPath = `${folder}/${safeName}.md`;
        let suffix = 2;
        while (await workspace.getFileByPath(destPath)) {
          destPath = `${folder}/${safeName}-${suffix}.md`;
          suffix += 1;
        }
      }

      const snap = options?.timeMachine?.captureSingleFileBeforeWrite(
        destPath,
        `Feishu sync: ${title}`
      );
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
      if (options?.onImportedFile) await options.onImportedFile(written);
    } catch (err) {
      result.errors.push(`${target.title || target.token}: ${(err as Error).message}`);
    }
  }

  return result;
}
