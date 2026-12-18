import type { DiffLine } from '@synapse/shared-protocol';

export function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const a = String(oldText || '').split(/\r?\n/);
  const b = String(newText || '').split(/\r?\n/);
  const n = a.length;
  const m = b.length;

  if (n * m > 400000) {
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

export function unwrapOuterMarkdownFence(proposed: string, originalText: string): string {
  const trimmed = String(proposed || '').trim();
  const origTrimmed = String(originalText || '').trim();
  if (origTrimmed.startsWith('```')) return proposed;
  const m = trimmed.match(/^```(?:markdown|md)?\r?\n([\s\S]*?)\r?\n```$/i);
  return m ? m[1] : proposed;
}
