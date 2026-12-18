import type {
  NoteContextResult,
  SearchHit,
  WorkspaceAdapter,
  WorkspaceFile,
} from '@synapse/shared-protocol';
import type { PrivacyGuard } from './privacy';
import type { LocalSearchIndex } from './search-index';
import { isAttachableTextFile } from './utils';

export async function resolveOneHopLinks(
  workspace: WorkspaceAdapter,
  file: WorkspaceFile | string,
  privacy: PrivacyGuard,
  limit = 5
): Promise<WorkspaceFile[]> {
  const relPath = typeof file === 'string' ? file : file.path;
  if (!relPath) return [];

  const linked = await workspace.resolveOneHopLinks(relPath, Math.max(limit * 2, limit));
  const found: WorkspaceFile[] = [];
  for (const dest of linked) {
    if (
      dest &&
      dest.extension === 'md' &&
      dest.path !== relPath &&
      !privacy.isFileBlocked(dest) &&
      !found.some((x) => x.path === dest.path)
    ) {
      found.push(dest);
      if (found.length >= limit) break;
    }
  }
  return found;
}

export function isPathInScope(filePath: string, scopeFolders?: string[]): boolean {
  if (!scopeFolders || scopeFolders.length === 0) return true;
  const cleaned = scopeFolders
    .map((f) => f.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase())
    .filter(Boolean);
  if (cleaned.length === 0) return true;
  const norm = (filePath || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  return cleaned.some((dir) => norm === dir || norm.startsWith(`${dir}/`));
}

export interface CollectNoteContextOptions {
  activeFile?: WorkspaceFile | string | null;
  includeActive: boolean;
  extraFiles: Array<WorkspaceFile | string>;
  includeOneHopGraph: boolean;
  maxChars: number;
  searchIndex?: LocalSearchIndex;
  autoRagQuery?: string;
  autoRagTopK?: number;
  scopeFolders?: string[];
}

async function resolveWorkspaceFileRef(
  workspace: WorkspaceAdapter,
  ref: WorkspaceFile | string | null | undefined
): Promise<WorkspaceFile | null> {
  if (!ref) return null;
  if (typeof ref === 'string') {
    try {
      return await workspace.getFileByPath(ref);
    } catch {
      return null;
    }
  }
  return ref;
}

export async function collectNoteContext(
  workspace: WorkspaceAdapter,
  privacy: PrivacyGuard,
  options: CollectNoteContextOptions
): Promise<NoteContextResult> {
  const primaryFiles: WorkspaceFile[] = [];
  const blockedPaths: string[] = [];
  const activeFile = await resolveWorkspaceFileRef(workspace, options.activeFile);
  const activeInScope = activeFile ? isPathInScope(activeFile.path, options.scopeFolders) : false;
  const activeFilePath =
    activeFile &&
    activeInScope &&
    isAttachableTextFile(activeFile) &&
    !privacy.isFileBlocked(activeFile)
      ? activeFile.path
      : '';

  if (options.includeActive && activeFile && activeInScope && isAttachableTextFile(activeFile)) {
    if (privacy.isFileBlocked(activeFile)) {
      blockedPaths.push(activeFile.path);
    } else {
      primaryFiles.push(activeFile);
    }
  }

  for (const rawRef of options.extraFiles || []) {
    const f = await resolveWorkspaceFileRef(workspace, rawRef);
    if (!f) continue;
    if (privacy.isFileBlocked(f)) {
      if (!blockedPaths.includes(f.path)) blockedPaths.push(f.path);
      continue;
    }
    if (!primaryFiles.some((x) => x.path === f.path)) {
      primaryFiles.push(f);
    }
  }

  const graphFiles: WorkspaceFile[] = [];
  if (
    options.includeActive &&
    options.includeOneHopGraph &&
    activeFile &&
    activeInScope &&
    activeFile.extension === 'md' &&
    !privacy.isFileBlocked(activeFile)
  ) {
    const linked = await resolveOneHopLinks(workspace, activeFile, privacy, 4);
    for (const gf of linked) {
      if (!isPathInScope(gf.path, options.scopeFolders)) continue;
      if (!primaryFiles.some((x) => x.path === gf.path)) {
        graphFiles.push(gf);
      }
    }
  }

  const totalBudget = Math.max(1500, Number(options.maxChars) || 14000);
  const primaryBudget = graphFiles.length > 0 ? Math.floor(totalBudget * 0.65) : totalBudget;
  const graphBudget = totalBudget - primaryBudget;

  const blocks: string[] = [];
  const perPrimary = Math.floor(primaryBudget / Math.max(1, primaryFiles.length));
  for (const file of primaryFiles) {
    try {
      let content = privacy.sanitizeText(await workspace.readText(file.path));
      let truncated = false;
      if (content.length > perPrimary) {
        content = content.slice(0, perPrimary);
        truncated = true;
      }
      const langFence = file.extension === 'md' ? 'markdown' : file.extension || 'text';
      blocks.push(
        `### Note: ${file.path}${truncated ? ' (truncated)' : ''}\n\`\`\`${langFence}\n${content}\n\`\`\``
      );
    } catch {
      // skip unreadable file
    }
  }

  if (graphFiles.length > 0) {
    const perGraph = Math.floor(graphBudget / graphFiles.length);
    for (const gf of graphFiles) {
      try {
        let content = privacy.sanitizeText(await workspace.readText(gf.path));
        let truncated = false;
        if (content.length > perGraph) {
          content = content.slice(0, perGraph);
          truncated = true;
        }
        blocks.push(
          `### Linked Wikilink Note ([[${gf.basename}]]): ${gf.path}${truncated ? ' (excerpt)' : ''}\n\`\`\`markdown\n${content}\n\`\`\``
        );
      } catch {
        // skip unreadable file
      }
    }
  }

  const ragHits: SearchHit[] = [];
  if (options.searchIndex && options.autoRagQuery && options.autoRagQuery.trim().length >= 2) {
    const alreadyAttached = new Set([...primaryFiles, ...graphFiles].map((f) => f.path));
    const desired = Math.max(1, Math.min(8, options.autoRagTopK || 4));
    const candidates = await options.searchIndex.search(options.autoRagQuery, desired + 8);
    for (const hit of candidates) {
      if (
        alreadyAttached.has(hit.path) ||
        privacy.isPathBlocked(hit.path) ||
        !isPathInScope(hit.path, options.scopeFolders)
      ) {
        continue;
      }
      ragHits.push(hit);
      if (ragHits.length >= desired) break;
    }
    if (ragHits.length > 0) {
      const ragLines = ragHits.map(
        (h) => `- **[[${h.title}]]** (\`${h.path}\`): ${h.snippet}`
      );
      blocks.push(`### Vault Hybrid Search Recall (Auto-RAG)\n${ragLines.join('\n')}`);
    }
  }

  return {
    activeFilePath,
    attachedPaths: [...primaryFiles, ...graphFiles].map((f) => f.path),
    blockedPaths,
    contextBlock: blocks.join('\n\n'),
    ragHits,
  };
}
