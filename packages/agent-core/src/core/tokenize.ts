/**
 * Zero-dependency bilingual (CJK bigram/unigram + stemmed ASCII) tokenizer and BM25 + Cosine RRF scorer.
 * Shared cleanly between the Obsidian plugin's SearchIndex and the standalone stdio MCP server.
 */

const EN_STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'with',
  'by', 'from', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'it', 'this', 'that',
  'as', 'not', 'can', 'will', 'has', 'have', 'had', 'do', 'does', 'did',
]);

function stemEnglishToken(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (/(?:ss|x|z|ch|sh)es$/.test(word) && word.length > 4) return word.slice(0, -2);
  if (word.endsWith('ment') && word.length > 6) return word.slice(0, -4);
  if (word.endsWith('ing') && word.length > 5) return word.slice(0, -3);
  if (word.endsWith('ed') && word.length > 4) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss') && word.length > 3) return word.slice(0, -1);
  return word;
}

export function tokenizeSearchText(raw: string): string[] {
  const input = String(raw || '').toLowerCase();
  if (!input.trim()) return [];
  const tokens: string[] = [];

  // CJK contiguous runs -> overlapping bigrams + unigrams
  const cjkRuns = input.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g) || [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length; i++) {
      tokens.push(run[i]);
      if (i + 1 < run.length) {
        tokens.push(run.slice(i, i + 2));
      }
    }
  }

  // ASCII words / identifiers -> exact, sub-parts (deploy-ops -> deploy, ops), & lightweight stem
  const asciiWords = input.match(/[a-z0-9][a-z0-9_.-]*/g) || [];
  for (const w of asciiWords) {
    if (w.length < 2 || EN_STOP_WORDS.has(w)) continue;
    tokens.push(w);
    const parts = w.split(/[-_.]+/).filter((p) => p.length >= 2 && !EN_STOP_WORDS.has(p));
    for (const part of parts) {
      if (part !== w) tokens.push(part);
      const stemmed = stemEnglishToken(part);
      if (stemmed !== part && stemmed.length >= 2) {
        tokens.push(stemmed);
      }
    }
  }

  return tokens;
}

export function extractNoteMetaFromMarkdown(rawMarkdown: string): {
  tags: string[];
  headings: string[];
  bodyWithoutFrontmatter: string;
} {
  let body = String(rawMarkdown || '');
  const tagSet = new Set<string>();
  const headings: string[] = [];

  const fmMatch = body.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/);
  if (fmMatch) {
    const fmBlock = fmMatch[1];
    body = fmMatch[2];
    const inlineTags = fmBlock.match(/^tags\s*:\s*(.+)$/im);
    if (inlineTags) {
      inlineTags[1]
        .replace(/[\[\]"']/g, ' ')
        .split(/[\s,，]+/)
        .map((s) => s.replace(/^#/, '').trim())
        .filter(Boolean)
        .forEach((t) => tagSet.add(t));
    }
    const listTags = fmBlock.match(/^tags\s*:\s*\r?\n((?:\s*-\s*.+\r?\n?)+)/im);
    if (listTags) {
      listTags[1].split(/\r?\n/).forEach((line) => {
        const m = line.match(/^\s*-\s*(.+)$/);
        if (m) tagSet.add(m[1].trim().replace(/^["'#]|["']$/g, ''));
      });
    }
  }

  for (const m of body.matchAll(/(?:^|\s)#([\p{L}\p{N}_/-]+)/gu)) {
    tagSet.add(m[1]);
  }
  for (const m of body.matchAll(/^#{1,6}\s+(.+)$/gm)) {
    headings.push(m[1].trim());
  }

  return {
    tags: Array.from(tagSet).slice(0, 30),
    headings: headings.slice(0, 40),
    bodyWithoutFrontmatter: body,
  };
}

export function computeWeightedTermFreq(
  title: string,
  tags: string[],
  headings: string[],
  body: string
): { tf: Record<string, number>; docLen: number } {
  const tf: Record<string, number> = Object.create(null);
  let docLen = 0;

  const add = (toks: string[], weight: number) => {
    for (const tok of toks) {
      tf[tok] = (tf[tok] || 0) + weight;
      docLen += weight;
    }
  };

  add(tokenizeSearchText(title), 3.5);
  add(tokenizeSearchText(`${tags.join(' ')} ${headings.join(' ')}`), 2.2);
  // Cap extremely huge notes at 32 KB for indexing latency hygiene while preserving title/headings
  add(tokenizeSearchText(body.slice(0, 32768)), 1.0);

  return { tf, docLen };
}

export function extractBestSnippet(text: string, query: string, maxLen = 280): string {
  const clean = String(text || '').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;

  const qTerms = Array.from(new Set(tokenizeSearchText(query))).filter((t) => t.length >= 2);
  const lower = clean.toLowerCase();

  let bestPos = -1;
  const rawTrim = query.trim().toLowerCase();
  if (rawTrim.length >= 2) {
    bestPos = lower.indexOf(rawTrim);
  }
  if (bestPos === -1) {
    for (const term of qTerms) {
      const idx = lower.indexOf(term);
      if (idx !== -1) {
        bestPos = idx;
        break;
      }
    }
  }

  if (bestPos === -1) {
    return `${clean.slice(0, maxLen).trim()}...`;
  }

  const start = Math.max(0, bestPos - Math.floor(maxLen * 0.3));
  const end = Math.min(clean.length, start + maxLen);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < clean.length ? '...' : '';
  return `${prefix}${clean.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`;
}

export function cosineSimilarity(a: number[] | undefined, b: number[] | undefined): number {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export interface Bm25ScorableDoc {
  path: string;
  title: string;
  docLen: number;
  tf: Record<string, number>;
  vector?: number[];
}

export function rankBm25AndVector<T extends Bm25ScorableDoc>(
  docs: T[],
  query: string,
  topK = 8,
  queryVector?: number[]
): Array<{ doc: T; score: number; bm25Score: number; vectorScore?: number }> {
  const qTokens = Array.from(new Set(tokenizeSearchText(query)));
  if (docs.length === 0 || (qTokens.length === 0 && !queryVector)) return [];

  const totalDocs = docs.length;
  const avgDocLen =
    docs.reduce((acc, d) => acc + Math.max(1, d.docLen), 0) / Math.max(1, totalDocs);

  // Document frequencies
  const df: Record<string, number> = Object.create(null);
  for (const tok of qTokens) {
    let count = 0;
    for (const d of docs) {
      if (d.tf[tok]) count += 1;
    }
    df[tok] = count;
  }

  const k1 = 1.4;
  const b = 0.72;
  const lowerQuery = query.trim().toLowerCase();

  const bm25Scored = docs
    .map((doc) => {
      let score = 0;
      const dl = Math.max(1, doc.docLen);
      for (const tok of qTokens) {
        const tf = doc.tf[tok] || 0;
        if (!tf) continue;
        const nqi = df[tok] || 0;
        const idf = Math.log(1 + (totalDocs - nqi + 0.5) / (nqi + 0.5));
        const denom = tf + k1 * (1 - b + (b * dl) / avgDocLen);
        score += idf * ((tf * (k1 + 1)) / Math.max(0.0001, denom));
      }
      if (lowerQuery.length >= 2 && doc.title.toLowerCase().includes(lowerQuery)) {
        score += 3.0;
      }
      return { doc, bm25Score: score };
    })
    .filter((x) => x.bm25Score > 0 || (queryVector && x.doc.vector && x.doc.vector.length === queryVector.length));

  const bm25Sorted = bm25Scored
    .slice()
    .filter((x) => x.bm25Score > 0)
    .sort((a, z) => z.bm25Score - a.bm25Score);

  if (!queryVector || queryVector.length === 0) {
    return bm25Sorted
      .slice(0, topK)
      .map((x) => ({ doc: x.doc, score: x.bm25Score, bm25Score: x.bm25Score }));
  }

  // Reciprocal Rank Fusion (RRF) between BM25 and Cosine Embedding ranks
  const bm25Rank = new Map<string, { rank: number; score: number }>();
  bm25Sorted.forEach((item, idx) => bm25Rank.set(item.doc.path, { rank: idx + 1, score: item.bm25Score }));

  const vecScored = docs
    .filter((d) => Array.isArray(d.vector) && d.vector.length === queryVector.length)
    .map((d) => ({ doc: d, vecScore: cosineSimilarity(queryVector, d.vector) }))
    .filter((x) => x.vecScore > 0.05)
    .sort((a, z) => z.vecScore - a.vecScore);

  const vecRank = new Map<string, { rank: number; score: number }>();
  vecScored.forEach((item, idx) => vecRank.set(item.doc.path, { rank: idx + 1, score: item.vecScore }));

  const candidates = new Set<T>();
  bm25Sorted.slice(0, Math.max(topK * 3, 20)).forEach((x) => candidates.add(x.doc));
  vecScored.slice(0, Math.max(topK * 3, 20)).forEach((x) => candidates.add(x.doc));

  const RRF_K = 60;
  return Array.from(candidates)
    .map((doc) => {
      const bm = bm25Rank.get(doc.path);
      const vr = vecRank.get(doc.path);
      const rrfScore = (bm ? 1 / (RRF_K + bm.rank) : 0) + (vr ? 1 / (RRF_K + vr.rank) : 0);
      return {
        doc,
        score: rrfScore,
        bm25Score: bm?.score || 0,
        vectorScore: vr?.score,
      };
    })
    .sort((a, z) => z.score - a.score)
    .slice(0, topK);
}
