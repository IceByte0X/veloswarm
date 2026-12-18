import { copyToClipboard, el } from './dom';
import { svgIcon } from './icons';
import { isNativeMacApp, nativeCopyText, nativeOpenExternal } from './native-bridge';

export interface RenderMarkdownOptions {
  workspaceId?: string;
  docRelPath?: string;
}

function isSafeHref(rawHref: string): boolean {
  const trimmed = rawHref.trim().toLowerCase();
  return (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('mailto:')
  );
}

function resolveRelativeWorkspacePath(docRelPath: string, rawSrc: string): string | null {
  const cleanSrc = decodeURIComponent(rawSrc.trim().split('#')[0].split('?')[0]).replace(/\\/g, '/');
  if (!cleanSrc) return null;
  if (/^[a-zA-Z]:\//.test(cleanSrc) || cleanSrc.startsWith('/')) {
    return null;
  }
  const baseParts = String(docRelPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .filter(Boolean);
  if (baseParts.length > 0) baseParts.pop(); // drop filename -> directory segments
  const combined = [...baseParts, ...cleanSrc.split('/')];
  const resolved: string[] = [];
  for (const part of combined) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (resolved.length === 0) return null;
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  return resolved.length > 0 ? resolved.join('/') : null;
}

function resolveMarkdownImageSrc(rawSrc: string, opts?: RenderMarkdownOptions): string | null {
  const trimmed = rawSrc.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    lower.startsWith('data:image/') ||
    lower.startsWith('/api/v1/')
  ) {
    return trimmed;
  }
  if (opts?.workspaceId) {
    const rel = resolveRelativeWorkspacePath(opts.docRelPath || '', trimmed);
    if (rel) {
      return `/api/v1/workspaces/${encodeURIComponent(opts.workspaceId)}/files/raw?path=${encodeURIComponent(rel)}`;
    }
  }
  return null;
}

function buildMarkdownImageNode(alt: string, rawSrc: string, opts?: RenderMarkdownOptions, block = false): HTMLElement {
  const resolvedSrc = resolveMarkdownImageSrc(rawSrc, opts);
  if (!resolvedSrc) {
    return el('span', { className: 'md-image-missing', text: `[图片: ${alt || rawSrc}]` });
  }
  const img = el('img', {
    className: block ? 'md-image' : 'md-image md-image-inline',
    attrs: {
      src: resolvedSrc,
      alt: alt || '',
      loading: 'lazy',
    },
    on: {
      error: () => {
        img.classList.add('is-broken');
      },
    },
  });
  if (!block) return img;
  return el(
    'figure',
    { className: 'md-figure' },
    img,
    alt ? el('figcaption', { className: 'md-figcaption', text: alt }) : null
  );
}

function renderInline(text: string, opts?: RenderMarkdownOptions): DocumentFragment {
  const frag = document.createDocumentFragment();
  const pattern =
    /(`[^`\n]+`|\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]|!\[([^\]\n]*)\]\(([^)\n]+)\)|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\*[^*\n]+\*|\[([^\]\n]+)\]\(([^)\s]+)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (!match[0]) {
      pattern.lastIndex += 1;
      continue;
    }
    if (match.index > lastIndex) {
      frag.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      frag.appendChild(el('code', { className: 'md-inline-code', text: token.slice(1, -1) }));
    } else if (match[2] !== undefined) {
      const target = match[2].trim();
      const display = (match[3] || target).trim();
      const wikiBtn = el(
        'button',
        {
          className: 'md-wikilink',
          attrs: { type: 'button', 'data-wikilink': target },
          title: `打开双链笔记：${target}`,
          on: {
            click: (ev) => {
              ev.stopPropagation();
              window.dispatchEvent(
                new CustomEvent('synapse:open-wikilink', { detail: { target } })
              );
            },
          },
        },
        svgIcon('fileText', 11),
        el('span', { text: display })
      );
      frag.appendChild(wikiBtn);
    } else if (match[4] !== undefined && match[5] !== undefined) {
      frag.appendChild(buildMarkdownImageNode(match[4].trim(), match[5].trim(), opts, false));
    } else if (
      (token.startsWith('**') && token.endsWith('**')) ||
      (token.startsWith('__') && token.endsWith('__'))
    ) {
      const strong = el('strong');
      strong.appendChild(renderInline(token.slice(2, -2), opts));
      frag.appendChild(strong);
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      const del = el('del');
      del.appendChild(renderInline(token.slice(2, -2), opts));
      frag.appendChild(del);
    } else if (token.startsWith('*') && token.endsWith('*')) {
      const em = el('em');
      em.appendChild(renderInline(token.slice(1, -1), opts));
      frag.appendChild(em);
    } else if (match[6] !== undefined && match[7] !== undefined) {
      const label = match[6];
      const href = match[7];
      if (isSafeHref(href)) {
        const a = el('a', {
          className: 'md-link',
          attrs: { href, target: '_blank', rel: 'noopener noreferrer' },
          on: {
            click: (ev) => {
              if (isNativeMacApp()) {
                ev.preventDefault();
                nativeOpenExternal(href);
              }
            },
          },
        });
        a.appendChild(renderInline(label, opts));
        frag.appendChild(a);
      } else {
        frag.appendChild(document.createTextNode(label));
      }
    } else {
      frag.appendChild(document.createTextNode(token));
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    frag.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
  return frag;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) return false;
  return cells.every((cell) => /^:?-{2,}:?$/.test(cell.trim()));
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((c) => c.trim());
}

function buildCodeBlock(lang: string, codeText: string): HTMLElement {
  const lineCount = codeText ? codeText.split('\n').length : 0;
  const copyBtn = el(
    'button',
    {
      className: 'md-code-copy-btn',
      attrs: { type: 'button', 'aria-label': 'Copy code' },
      title: '复制代码',
    },
    svgIcon('copy', 13),
    el('span', { text: '复制' })
  );

  copyBtn.addEventListener('click', () => {
    void (async () => {
      const ok = (await nativeCopyText(codeText)) || (await copyToClipboard(codeText));
      if (!ok) return;
      copyBtn.classList.add('is-copied');
      copyBtn.replaceChildren(svgIcon('check', 13), el('span', { text: '已复制' }));
      window.setTimeout(() => {
        copyBtn.classList.remove('is-copied');
        copyBtn.replaceChildren(svgIcon('copy', 13), el('span', { text: '复制' }));
      }, 1500);
    })();
  });

  const header = el(
    'div',
    { className: 'md-code-header' },
    el(
      'div',
      { className: 'md-code-meta' },
      el('span', { className: 'md-code-lang', text: lang || 'text' }),
      lineCount > 1 ? el('span', { className: 'md-code-lines', text: `${lineCount} 行` }) : null
    ),
    copyBtn
  );

  const pre = el('pre', { className: 'md-code-pre' }, el('code', { text: codeText }));
  return el('div', { className: 'md-code-block' }, header, pre);
}

export function renderMarkdown(rawText: string, depth = 0, opts?: RenderMarkdownOptions): DocumentFragment {
  const frag = document.createDocumentFragment();
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const startI = i;
    const line = lines[i];

    // 1. Fenced code block (accepts optional info string / spaces, e.g. ```ts title="foo")
    const fenceMatch = line.match(/^\s*```([^\n`]*)$/);
    if (fenceMatch) {
      const lang = (fenceMatch[1] || '').trim().split(/\s+/)[0] || '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      frag.appendChild(buildCodeBlock(lang, codeLines.join('\n')));
      continue;
    }

    // 2. Empty line
    if (!line.trim()) {
      i++;
      continue;
    }

    // 3. Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      frag.appendChild(el('hr', { className: 'md-hr' }));
      i++;
      continue;
    }

    // 3.5 Standalone image line: ![alt](src)
    const standaloneImgMatch = line.match(/^\s*!\[([^\]\n]*)\]\(([^)\n]+)\)\s*$/);
    if (standaloneImgMatch) {
      frag.appendChild(buildMarkdownImageNode(standaloneImgMatch[1].trim(), standaloneImgMatch[2].trim(), opts, true));
      i++;
      continue;
    }

    // 4. Heading
    const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const level = Math.min(6, Math.max(1, headingMatch[1].length)) as 1 | 2 | 3 | 4 | 5 | 6;
      const tag = `h${level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      const h = el(tag, { className: `md-h md-h${level}` });
      const titleText = headingMatch[2].replace(/\s*#+\s*$/, '').trim();
      if (titleText) h.appendChild(renderInline(titleText, opts));
      frag.appendChild(h);
      i++;
      continue;
    }

    // 5. GFM Table (wrapped in horizontally scrollable .synapse-table-wrap)
    if (line.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headerCells = splitTableRow(line);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        bodyRows.push(splitTableRow(lines[i]));
        i++;
      }

      const theadRow = el('tr');
      for (const cell of headerCells) {
        const th = el('th');
        th.appendChild(renderInline(cell, opts));
        theadRow.appendChild(th);
      }
      const tbody = el('tbody');
      for (const row of bodyRows) {
        const tr = el('tr');
        const colCount = Math.max(headerCells.length, row.length);
        for (let c = 0; c < colCount; c++) {
          const td = el('td');
          td.appendChild(renderInline(row[c] ?? '', opts));
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      const table = el('table', { className: 'md-table' }, el('thead', null, theadRow), tbody);
      frag.appendChild(el('div', { className: 'synapse-table-wrap' }, table));
      continue;
    }

    // 6. Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      const bq = el('blockquote', { className: 'md-quote' });
      if (depth < 8) {
        bq.appendChild(renderMarkdown(quoteLines.join('\n'), depth + 1, opts));
      } else {
        bq.appendChild(el('p', { className: 'md-p', text: quoteLines.join('\n') }));
      }
      frag.appendChild(bq);
      continue;
    }

    // 7. Unordered list (with task list checkbox support)
    if (/^\s*[-*+]\s+/.test(line)) {
      const ul = el('ul', { className: 'md-list' });
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*[-*+]\s+/, '');
        const taskMatch = itemText.match(/^\[([ xX])\]\s+(.*)$/);
        const li = el('li');
        if (taskMatch) {
          const checked = taskMatch[1].toLowerCase() === 'x';
          li.className = 'md-task-item';
          const box = el('input', {
            attrs: { type: 'checkbox', disabled: true, checked },
          });
          li.appendChild(box);
          li.appendChild(renderInline(taskMatch[2], opts));
        } else {
          li.appendChild(renderInline(itemText, opts));
        }
        ul.appendChild(li);
        i++;
      }
      frag.appendChild(ul);
      continue;
    }

    // 8. Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = el('ol', { className: 'md-list md-ol' });
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*\d+\.\s+/, '');
        const li = el('li');
        li.appendChild(renderInline(itemText, opts));
        ol.appendChild(li);
        i++;
      }
      frag.appendChild(ol);
      continue;
    }

    // 9. Paragraph (ALWAYS consume at least 1 line so the loop can NEVER stall!)
    const paraLines: string[] = [lines[i]];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^\s*!\[([^\]\n]*)\]\(([^)\n]+)\)\s*$/.test(lines[i]) &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    const p = el('p', { className: 'md-p' });
    paraLines.forEach((pLine, idx) => {
      if (idx > 0) p.appendChild(el('br'));
      p.appendChild(renderInline(pLine, opts));
    });
    frag.appendChild(p);
    if (i <= startI) i = startI + 1;
  }

  return frag;
}
