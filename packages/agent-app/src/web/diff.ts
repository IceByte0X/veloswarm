import type { DiffLine, ProposalLineComment } from '@synapse/shared-protocol';
import { el } from './dom';

export interface DiffViewerOptions {
  interactiveComments?: boolean;
  comments?: ProposalLineComment[];
  onAddComment?: (comment: ProposalLineComment) => void;
  onRemoveComment?: (index: number) => void;
}

export function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const a = oldText ? oldText.replace(/\r\n/g, '\n').split('\n') : [];
  const b = newText ? newText.replace(/\r\n/g, '\n').split('\n') : [];
  const n = a.length;
  const m = b.length;

  if (n === 0) {
    return b.map((text, idx): DiffLine => ({ type: 'add', text, newLine: idx + 1 }));
  }
  if (m === 0) {
    return a.map((text, idx): DiffLine => ({ type: 'del', text, oldLine: idx + 1 }));
  }

  if (n * m > 360000) {
    return [
      ...a.map((text, idx): DiffLine => ({ type: 'del', text, oldLine: idx + 1 })),
      ...b.map((text, idx): DiffLine => ({ type: 'add', text, newLine: idx + 1 })),
    ];
  }

  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'ctx', text: a[i], oldLine: i + 1, newLine: j + 1 });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'del', text: a[i], oldLine: i + 1 });
      i++;
    } else {
      out.push({ type: 'add', text: b[j], newLine: j + 1 });
      j++;
    }
  }
  while (i < n) out.push({ type: 'del', text: a[i], oldLine: ++i });
  while (j < m) out.push({ type: 'add', text: b[j], newLine: ++j });
  return out;
}

export function renderDiffViewer(
  oldText: string,
  newText: string,
  options: DiffViewerOptions = {}
): HTMLElement {
  const lines = computeLineDiff(oldText, newText);
  let additions = 0;
  let deletions = 0;
  for (const l of lines) {
    if (l.type === 'add') additions++;
    else if (l.type === 'del') deletions++;
  }

  const interactive = Boolean(options.interactiveComments && options.onAddComment);
  const existingComments = options.comments || [];

  const statsBar = el(
    'div',
    { className: 'diff-stats-bar' },
    el('span', { className: 'diff-stat diff-stat-add', text: `+${additions}` }),
    el('span', { className: 'diff-stat diff-stat-del', text: `-${deletions}` }),
    el('span', { className: 'diff-stat diff-stat-total', text: `共 ${lines.length} 行` }),
    interactive
      ? el('span', {
          className: 'diff-stat diff-stat-hint',
          text:
            existingComments.length > 0
              ? `已批注 ${existingComments.length} 处 · 点击行尾 + 可继续批注`
              : '点击任意行尾 + 添加行级审阅批注',
        })
      : null
  );

  const table = el('div', { className: 'diff-lines' });
  const maxRenderLines = 800;
  const slice = lines.slice(0, maxRenderLines);

  for (const line of slice) {
    const marker = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
    const side: 'old' | 'new' | 'ctx' =
      line.type === 'del' ? 'old' : line.type === 'add' ? 'new' : 'ctx';
    const lineNum = line.newLine ?? line.oldLine ?? 1;

    const commentBtn = interactive
      ? el('button', {
          className: 'diff-line-comment-btn',
          text: '+',
          title: `在第 ${lineNum} 行添加审阅批注`,
          attrs: { type: 'button' },
        })
      : null;

    const row = el(
      'div',
      { className: `diff-row diff-row-${line.type}${interactive ? ' is-commentable' : ''}` },
      el('span', {
        className: 'diff-gutter diff-old-num',
        text: line.oldLine !== undefined ? String(line.oldLine) : '',
      }),
      el('span', {
        className: 'diff-gutter diff-new-num',
        text: line.newLine !== undefined ? String(line.newLine) : '',
      }),
      el('span', { className: 'diff-marker', text: marker }),
      el('span', { className: 'diff-code', text: line.text }),
      commentBtn
    );

    const rowGroup = el('div', { className: 'diff-row-group' }, row);

    // Render existing comments anchored to this line
    existingComments.forEach((c, idx) => {
      const cSide = c.side || 'new';
      if (c.line === lineNum && cSide === side) {
        const badge = el(
          'div',
          { className: 'diff-inline-comment' },
          el('span', {
            className: 'diff-inline-comment-tag',
            text: `批注 #${lineNum}`,
          }),
          el('span', { className: 'diff-inline-comment-text', text: c.comment }),
          options.onRemoveComment
            ? el('button', {
                className: 'diff-inline-comment-del',
                text: '移除',
                attrs: { type: 'button' },
                on: { click: () => options.onRemoveComment?.(idx) },
              })
            : null
        );
        rowGroup.appendChild(badge);
      }
    });

    if (commentBtn && options.onAddComment) {
      commentBtn.addEventListener('click', () => {
        const existingBox = rowGroup.querySelector('.diff-comment-editor');
        if (existingBox) {
          existingBox.remove();
          return;
        }
        const input = el('input', {
          className: 'text-input diff-comment-input',
          attrs: {
            type: 'text',
            placeholder: `针对第 ${lineNum} 行输入修订意见，按 Enter 添加...`,
          },
        });
        const submit = () => {
          const text = input.value.trim();
          if (!text) return;
          options.onAddComment?.({
            line: lineNum,
            side,
            snippet: line.text.slice(0, 160),
            comment: text,
          });
        };
        input.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            submit();
          } else if (ev.key === 'Escape') {
            editor.remove();
          }
        });
        const editor = el(
          'div',
          { className: 'diff-comment-editor' },
          input,
          el('button', {
            className: 'btn btn-primary btn-xs',
            text: '添加批注',
            attrs: { type: 'button' },
            on: { click: submit },
          }),
          el('button', {
            className: 'btn btn-ghost btn-xs',
            text: '取消',
            attrs: { type: 'button' },
            on: { click: () => editor.remove() },
          })
        );
        rowGroup.appendChild(editor);
        input.focus();
      });
    }

    table.appendChild(rowGroup);
  }

  if (lines.length > maxRenderLines) {
    table.appendChild(
      el('div', {
        className: 'diff-truncated',
        text: `... 其余 ${lines.length - maxRenderLines} 行已省略`,
      })
    );
  }

  return el('div', { className: 'diff-viewer' }, statsBar, table);
}
