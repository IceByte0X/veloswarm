import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import crypto from 'node:crypto';
import {
  computeWeightedTermFreq,
  extractBestSnippet,
  extractNoteMetaFromMarkdown,
  rankBm25AndVector,
  type Bm25ScorableDoc,
} from '../../packages/agent-core/src/core/tokenize';

interface RuntimePrivacyConfig {
  enabled: boolean;
  blockedFolders: string[];
  redactSecrets: boolean;
}

interface DiskDoc extends Bm25ScorableDoc {
  snippetText: string;
  tags: string[];
  headings: string[];
  excerpt: string;
  rawText: string;
}

const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'openai_key', re: /\bsk-(?:proj-|ant-|or-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: 'github_token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { name: 'notion_token', re: /\b(?:ntn_|secret_)[A-Za-z0-9]{20,}\b/g },
  { name: 'slack_token', re: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g },
  { name: 'huggingface_token', re: /\bhf_[A-Za-z0-9]{20,}\b/g },
  { name: 'groq_key', re: /\bgsk_[A-Za-z0-9]{20,}\b/g },
  { name: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'bearer_token', re: /(Authorization:\s*Bearer\s+)[A-Za-z0-9._-]{16,}/gi },
  { name: 'private_key_block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
];

function parseCliVaultPath(): string {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if ((argv[i] === '--vault' || argv[i] === '-v') && argv[i + 1]) {
      return path.resolve(argv[i + 1]);
    }
    if (argv[i].startsWith('--vault=')) {
      return path.resolve(argv[i].slice('--vault='.length));
    }
  }
  if (process.env.SYNAPSE_VAULT_PATH) {
    return path.resolve(process.env.SYNAPSE_VAULT_PATH);
  }
  return process.cwd();
}

const VAULT_ROOT = parseCliVaultPath();

function isInsideVault(targetAbs: string): boolean {
  const root = path.resolve(VAULT_ROOT);
  const resolved = path.resolve(targetAbs);
  return resolved === root || resolved.startsWith(`${root}${path.sep}`);
}

function globToRegExp(pattern: string): RegExp {
  const clean = pattern.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const isDirPattern = clean.endsWith('/');
  const core = isDirPattern ? clean.slice(0, -1) : clean;
  let regexStr = '';
  let i = 0;
  while (i < core.length) {
    if (core[i] === '*' && core[i + 1] === '*') {
      if (core[i + 2] === '/') {
        regexStr += '(?:.*/)?';
        i += 3;
      } else {
        regexStr += '.*';
        i += 2;
      }
    } else if (core[i] === '*') {
      regexStr += '[^/]*';
      i += 1;
    } else if (core[i] === '?') {
      regexStr += '[^/]';
      i += 1;
    } else {
      regexStr += core[i].replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  if (isDirPattern || !core.includes('/')) {
    return new RegExp(`^(?:.*/)?${regexStr}(?:/.*)?$`, 'i');
  }
  return new RegExp(`^${regexStr}(?:/.*)?$`, 'i');
}

function loadPluginConfig(): { privacy: RuntimePrivacyConfig; bridgeDir: string } {
  const defaultPrivacy: RuntimePrivacyConfig = {
    enabled: true,
    blockedFolders: ['Private', 'Secrets', 'Diary'],
    redactSecrets: true,
  };
  let bridgeDir = '_synapse_bridge';

  const candidates = [
    path.join(VAULT_ROOT, '.obsidian', 'plugins', 'synapse-bridge', 'data.json'),
    path.join(VAULT_ROOT, '.obsidian', 'plugins', 'agent-task-bridge', 'data.json'),
  ];
  for (const cfgPath of candidates) {
    if (fs.existsSync(cfgPath)) {
      try {
        const data = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as {
          privacy?: Partial<RuntimePrivacyConfig>;
          bridgeDir?: string;
        };
        if (data.bridgeDir) bridgeDir = data.bridgeDir;
        if (data.privacy) {
          return {
            bridgeDir,
            privacy: {
              enabled: data.privacy.enabled ?? true,
              blockedFolders: Array.isArray(data.privacy.blockedFolders)
                ? data.privacy.blockedFolders
                : defaultPrivacy.blockedFolders,
              redactSecrets: data.privacy.redactSecrets ?? true,
            },
          };
        }
      } catch {
        // use defaults
      }
    }
  }
  return { privacy: defaultPrivacy, bridgeDir };
}

function loadIgnoreRegexes(): RegExp[] {
  const out: RegExp[] = [];
  for (const name of ['.synapseignore', '.agignore']) {
    const fp = path.join(VAULT_ROOT, name);
    if (!fs.existsSync(fp)) continue;
    try {
      fs.readFileSync(fp, 'utf-8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
        .forEach((p) => out.push(globToRegExp(p)));
    } catch {
      // ignore
    }
  }
  return out;
}

function isMarkdownBlocked(relPath: string, rawContent: string, cfg: RuntimePrivacyConfig, ignoreRegexes: RegExp[]): boolean {
  if (!cfg.enabled) return false;
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const lower = norm.toLowerCase();

  for (const f of cfg.blockedFolders) {
    const clean = String(f || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
    if (!clean) continue;
    if (lower === clean || lower.startsWith(`${clean}/`) || lower.includes(`/${clean}/`)) {
      return true;
    }
  }
  if (ignoreRegexes.some((re) => re.test(norm))) return true;

  const fmMatch = rawContent.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (fmMatch) {
    const fm = fmMatch[1];
    if (/^(?:private|synapse_private)\s*:\s*true\b/im.test(fm)) return true;
    if (/^synapse\s*:\s*ignore\b/im.test(fm)) return true;
  }
  if (/(?:^|\s)#(?:private|synapse-ignore)(?:\s|$)/im.test(rawContent)) return true;
  return false;
}

function sanitizeSecrets(text: string, cfg: RuntimePrivacyConfig): string {
  if (!cfg.enabled || !cfg.redactSecrets) return text;
  let out = text;
  for (const { name, re } of SECRET_PATTERNS) {
    out = name === 'bearer_token' ? out.replace(re, '$1[REDACTED]') : out.replace(re, '[REDACTED_SECRET]');
  }
  return out;
}

function walkVaultMarkdownFiles(): Array<{ relPath: string; absPath: string; title: string }> {
  const out: Array<{ relPath: string; absPath: string; title: string }> = [];
  const skipHidden = (name: string) =>
    name.startsWith('.') || name === 'node_modules' || name.startsWith('_synapse_bridge') || name.startsWith('_antigravity_bridge');

  const walk = (dir: string, relDir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (skipHidden(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(abs, rel);
      } else if (ent.isFile() && ent.name.endsWith('.md')) {
        out.push({
          relPath: rel,
          absPath: abs,
          title: path.basename(ent.name, '.md'),
        });
      }
    }
  };
  walk(VAULT_ROOT, '');
  return out;
}

function loadSearchableDocs(): { docs: DiskDoc[]; cfg: RuntimePrivacyConfig; bridgeDir: string } {
  const { privacy, bridgeDir } = loadPluginConfig();
  const ignoreRes = loadIgnoreRegexes();
  const files = walkVaultMarkdownFiles();
  const docs: DiskDoc[] = [];

  for (const f of files) {
    let raw = '';
    try {
      raw = fs.readFileSync(f.absPath, 'utf-8');
    } catch {
      continue;
    }
    if (isMarkdownBlocked(f.relPath, raw, privacy, ignoreRes)) continue;
    const safe = sanitizeSecrets(raw, privacy);
    const { tags, headings, bodyWithoutFrontmatter } = extractNoteMetaFromMarkdown(safe);
    const { tf, docLen } = computeWeightedTermFreq(f.title, tags, headings, bodyWithoutFrontmatter);
    const cleanBody = bodyWithoutFrontmatter.replace(/\s+/g, ' ').trim();
    docs.push({
      path: f.relPath,
      title: f.title,
      docLen,
      tf,
      tags,
      headings,
      excerpt: cleanBody.slice(0, 320),
      snippetText: cleanBody.slice(0, 6000),
      rawText: safe,
    });
  }
  return { docs, cfg: privacy, bridgeDir };
}

function isDocPinned(raw: string): boolean {
  const fmMatch = raw.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (fmMatch) {
    const fm = fmMatch[1];
    if (/^(?:synapse|antigravity)\s*:\s*(?:pin|true)\b/im.test(fm)) return true;
    if (/^antigravity_pin\s*:\s*true\b/im.test(fm)) return true;
  }
  return /(?:^|\s)#(?:synapse-memory|synapse-pin|antigravity-memory|antigravity-pin)(?:\s|$)/im.test(raw);
}

const TOOLS = [
  {
    name: 'search_vault',
    description: 'Search the local Obsidian vault (including mirrored Notion and Evernote notes) using hybrid CJK/English BM25 while respecting the Synapse Privacy Firewall.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (Chinese, English, tags, or note titles)' },
        topK: { type: 'number', description: 'Maximum results to return (default 6, max 20)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'read_note',
    description: 'Read a Markdown note from the vault by relative path or note title. Automatically blocks private notes and redacts secrets.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Vault-relative path (e.g. "Synapse/Notion/Roadmap.md") or note title' },
      },
      required: ['path'],
    },
  },
  {
    name: 'get_note_graph',
    description: 'Get outgoing [[wikilinks]] and incoming backlinks for a vault note (privacy-filtered).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Vault-relative path or basename of the target note' },
      },
      required: ['path'],
    },
  },
  {
    name: 'list_pinned_memory',
    description: 'List and return long-term memory notes pinned with synapse: pin / antigravity: pin / #synapse-memory.',
    inputSchema: {
      type: 'object',
      properties: {
        includeContent: { type: 'boolean', description: 'Whether to include sanitized note bodies (default true)' },
      },
    },
  },
  {
    name: 'propose_note_edit',
    description: 'Submit a proposed Markdown edit to the Obsidian Diff Review queue without blindly overwriting the user note.',
    inputSchema: {
      type: 'object',
      properties: {
        targetPath: { type: 'string', description: 'Vault-relative path of the note to edit or create' },
        proposedContent: { type: 'string', description: 'Full proposed Markdown content for Diff review' },
        reason: { type: 'string', description: 'Short summary explaining why this edit is proposed' },
        agentName: { type: 'string', description: 'Caller agent name (e.g. Antigravity, Claude Code, Cursor)' },
      },
      required: ['targetPath', 'proposedContent'],
    },
  },
  {
    name: 'get_bridge_status',
    description: 'Inspect Synapse Bridge vault status: indexed notes, privacy firewall settings, pinned rules, pending MCP proposals, and mirrored folders.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

function handleToolCall(name: string, args: Record<string, unknown>): { content: Array<{ type: 'text'; text: string }>; isError?: boolean } {
  const { docs, cfg, bridgeDir } = loadSearchableDocs();

  if (name === 'search_vault') {
    const query = String(args.query || '').trim();
    const topK = Math.max(1, Math.min(20, Number(args.topK) || 6));
    if (!query) {
      return { content: [{ type: 'text', text: JSON.stringify({ query, hits: [] }, null, 2) }] };
    }
    const ranked = rankBm25AndVector(docs, query, topK);
    const hits = ranked.map((r) => ({
      path: r.doc.path,
      title: r.doc.title,
      score: Number(r.bm25Score.toFixed(4)),
      tags: r.doc.tags,
      snippet: extractBestSnippet(r.doc.snippetText || r.doc.excerpt, query, 300),
    }));
    return { content: [{ type: 'text', text: JSON.stringify({ query, totalIndexed: docs.length, hits }, null, 2) }] };
  }

  if (name === 'read_note') {
    const reqPath = String(args.path || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!reqPath) {
      return { isError: true, content: [{ type: 'text', text: 'Missing required argument: path' }] };
    }

    const candidates = [
      reqPath,
      reqPath.endsWith('.md') ? reqPath : `${reqPath}.md`,
    ];
    let resolvedDoc = docs.find((d) => candidates.includes(d.path));
    if (!resolvedDoc) {
      const bare = path.basename(reqPath, '.md').toLowerCase();
      resolvedDoc = docs.find((d) => d.title.toLowerCase() === bare);
    }

    if (!resolvedDoc) {
      // Check if blocked on disk so we return clear privacy error
      const ignoreRes = loadIgnoreRegexes();
      for (const c of candidates) {
        const abs = path.join(VAULT_ROOT, c);
        if (isInsideVault(abs) && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          const raw = fs.readFileSync(abs, 'utf-8');
          if (isMarkdownBlocked(c, raw, cfg, ignoreRes)) {
            return {
              isError: true,
              content: [{ type: 'text', text: `Access denied by Synapse Privacy Firewall: ${c}` }],
            };
          }
        }
      }
      return { isError: true, content: [{ type: 'text', text: `Note not found: ${reqPath}` }] };
    }

    return {
      content: [
        {
          type: 'text',
          text: `# ${resolvedDoc.title}\nPath: ${resolvedDoc.path}\nTags: ${resolvedDoc.tags.join(', ') || 'none'}\n\n${resolvedDoc.rawText}`,
        },
      ],
    };
  }

  if (name === 'get_note_graph') {
    const reqPath = String(args.path || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    const targetDoc =
      docs.find((d) => d.path === reqPath || d.path === `${reqPath}.md`) ||
      docs.find((d) => d.title.toLowerCase() === path.basename(reqPath, '.md').toLowerCase());

    if (!targetDoc) {
      return { isError: true, content: [{ type: 'text', text: `Note not found or blocked: ${reqPath}` }] };
    }

    const outgoingNames = Array.from(
      new Set(Array.from(targetDoc.rawText.matchAll(/\[\[([^\]|#]+)/g)).map((m) => m[1].trim()))
    );
    const outgoing = outgoingNames
      .map((name) => {
        const matched = docs.find(
          (d) => d.title.toLowerCase() === path.basename(name, '.md').toLowerCase() || d.path === name || d.path === `${name}.md`
        );
        return matched ? { link: name, path: matched.path, title: matched.title } : { link: name, path: null, title: name };
      });

    const targetStem = targetDoc.title.toLowerCase();
    const backlinks = docs
      .filter((d) => {
        if (d.path === targetDoc.path) return false;
        for (const m of d.rawText.matchAll(/\[\[([^\]|#]+)/g)) {
          const dest = m[1].trim().toLowerCase();
          if (dest === targetStem || dest === targetDoc.path.replace(/\.md$/i, '').toLowerCase()) {
            return true;
          }
        }
        return false;
      })
      .map((d) => ({ path: d.path, title: d.title }));

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ note: targetDoc.path, outgoing, backlinks }, null, 2),
        },
      ],
    };
  }

  if (name === 'list_pinned_memory') {
    const includeContent = args.includeContent !== false;
    const pinned = docs
      .filter((d) => isDocPinned(d.rawText))
      .map((d) => ({
        path: d.path,
        title: d.title,
        tags: d.tags,
        content: includeContent ? d.rawText : undefined,
      }));
    return {
      content: [{ type: 'text', text: JSON.stringify({ count: pinned.length, pinned }, null, 2) }],
    };
  }

  if (name === 'propose_note_edit') {
    const rawRel = String(args.targetPath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    const proposedContent = String(args.proposedContent || '');
    if (!rawRel || !proposedContent) {
      return { isError: true, content: [{ type: 'text', text: 'targetPath and proposedContent are required.' }] };
    }
    const targetAbs = path.join(VAULT_ROOT, rawRel);
    if (!isInsideVault(targetAbs)) {
      return { isError: true, content: [{ type: 'text', text: `Invalid targetPath outside vault: ${rawRel}` }] };
    }
    const ignoreRes = loadIgnoreRegexes();
    const currentRaw = fs.existsSync(targetAbs) ? fs.readFileSync(targetAbs, 'utf-8') : '';
    if (isMarkdownBlocked(rawRel, currentRaw, cfg, ignoreRes)) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Cannot propose edits to a Privacy Firewall protected note: ${rawRel}` }],
      };
    }

    const cleanRelDir = bridgeDir.replace(/^\/+|\/+$/g, '') || '_synapse_bridge';
    const proposalsDir = path.join(VAULT_ROOT, cleanRelDir, 'proposals');
    fs.mkdirSync(proposalsDir, { recursive: true });
    const id = `prop_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const proposal = {
      id,
      targetPath: rawRel,
      proposedContent,
      reason: String(args.reason || 'Suggested via MCP').slice(0, 200),
      agentName: String(args.agentName || 'MCP Client').slice(0, 60),
      createdAt: new Date().toISOString(),
      status: 'pending',
    };
    fs.writeFileSync(path.join(proposalsDir, `${id}.json`), JSON.stringify(proposal, null, 2), 'utf-8');
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: true,
            proposalId: id,
            targetPath: rawRel,
            message: 'Edit proposal queued in Obsidian for visual Diff review.',
          }, null, 2),
        },
      ],
    };
  }

  if (name === 'get_bridge_status') {
    const cleanRelDir = bridgeDir.replace(/^\/+|\/+$/g, '') || '_synapse_bridge';
    const proposalsDir = path.join(VAULT_ROOT, cleanRelDir, 'proposals');
    let pendingProposals = 0;
    if (fs.existsSync(proposalsDir)) {
      for (const f of fs.readdirSync(proposalsDir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const item = JSON.parse(fs.readFileSync(path.join(proposalsDir, f), 'utf-8')) as { status?: string };
          if (item.status === 'pending') pendingProposals += 1;
        } catch {
          // skip
        }
      }
    }
    const notionCount = docs.filter((d) => d.rawText.includes('source: notion-mirror')).length;
    const evernoteCount = docs.filter((d) => d.rawText.includes('source: evernote-enex')).length;
    const feishuCount = docs.filter((d) => d.rawText.includes('feishu_doc_id:')).length;
    const readingCount = docs.filter(
      (d) => d.rawText.includes('source: weread') || d.rawText.includes('source: flomo')
    ).length;
    const pinnedCount = docs.filter((d) => isDocPinned(d.rawText)).length;

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            server: 'synapse-bridge-mcp',
            version: '5.0.0',
            vaultRoot: VAULT_ROOT,
            searchableNotes: docs.length,
            pinnedMemoryNotes: pinnedCount,
            notionMirroredNotes: notionCount,
            evernoteMigratedNotes: evernoteCount,
            feishuSyncedNotes: feishuCount,
            readingArchiveNotes: readingCount,
            pendingProposals,
            privacyEnabled: cfg.enabled,
            blockedFolders: cfg.blockedFolders,
          }, null, 2),
        },
      ],
    };
  }

  return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
}

function sendJsonRpc(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function handleRpcLine(line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
  try {
    req = JSON.parse(trimmed) as typeof req;
  } catch {
    sendJsonRpc({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    });
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(req, 'id') && req.id !== undefined && req.id !== null;
  const method = String(req.method || '');

  // JSON-RPC notifications (e.g. notifications/initialized) receive no response
  if (!hasId) return;

  if (method === 'initialize') {
    sendJsonRpc({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: 'synapse-bridge',
          version: '5.0.0',
        },
      },
    });
    return;
  }

  if (method === 'ping') {
    sendJsonRpc({ jsonrpc: '2.0', id: req.id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    sendJsonRpc({
      jsonrpc: '2.0',
      id: req.id,
      result: { tools: TOOLS },
    });
    return;
  }

  if (method === 'tools/call') {
    const params = req.params || {};
    const toolName = String(params.name || '');
    const toolArgs = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
    try {
      const toolResult = handleToolCall(toolName, toolArgs);
      sendJsonRpc({
        jsonrpc: '2.0',
        id: req.id,
        result: toolResult,
      });
    } catch (err) {
      sendJsonRpc({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: (err as Error).message || 'Tool execution error' }],
        },
      });
    }
    return;
  }

  sendJsonRpc({
    jsonrpc: '2.0',
    id: req.id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', handleRpcLine);
