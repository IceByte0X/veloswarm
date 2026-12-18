import * as fs from 'fs';
import * as path from 'path';
import type {
  MemoryTargetsConfig,
  VaultMemoryFact,
  WorkspaceAdapter,
  WorkspaceFile,
} from '@synapse/shared-protocol';
import { splitFrontmatterAndBody } from '../adapters/node-fs-workspace';
import type { PrivacyGuard } from './privacy';
import { ANTIGRAVITY_RULE_BYTE_LIMIT } from './utils';

const MANAGED_START = '<!-- SYNAPSE_MEMORY_START -->';
const MANAGED_END = '<!-- SYNAPSE_MEMORY_END -->';

export interface CompileResult {
  included: number;
  truncatedCount: number;
  skippedPrivate: number;
  totalBytes: number;
  writtenTargets: string[];
}

function isPinTag(rawTag: string): boolean {
  const norm = String(rawTag || '').replace(/^#/, '').trim().toLowerCase();
  return (
    norm === 'synapse-memory' ||
    norm === 'synapse-pin' ||
    norm === 'antigravity-memory' ||
    norm === 'antigravity-pin'
  );
}

export function isMarkdownContentPinned(raw: string): boolean {
  if (!raw) return false;
  const { hasFrontmatter, frontmatter, body } = splitFrontmatterAndBody(raw);

  if (hasFrontmatter) {
    if (
      frontmatter.synapse === 'pin' ||
      frontmatter.synapse === true ||
      frontmatter.antigravity === 'pin' ||
      frontmatter.antigravity === true ||
      frontmatter.antigravity_pin === true
    ) {
      return true;
    }
    if (Array.isArray(frontmatter.tags)) {
      if (frontmatter.tags.some((t) => isPinTag(String(t)))) return true;
    } else if (typeof frontmatter.tags === 'string') {
      if (frontmatter.tags.split(/[\s,]+/).filter(Boolean).some(isPinTag)) return true;
    }
  }

  const bodyNoCode = body.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\r\n]*`/g, ' ');
  return /(?:^|[\s,(])#(?:synapse-memory|synapse-pin|antigravity-memory|antigravity-pin)(?![\w-])/i.test(
    bodyNoCode
  );
}

export class MemoryCompiler {
  constructor(
    private readonly workspace: WorkspaceAdapter,
    private readonly getTargets: () => MemoryTargetsConfig,
    private readonly privacy: PrivacyGuard,
    private readonly getMemoryFacts?: () => VaultMemoryFact[]
  ) {}

  async isNotePinned(file: WorkspaceFile | string): Promise<boolean> {
    const relPath = typeof file === 'string' ? file : file.path;
    try {
      const raw = await this.workspace.readText(relPath);
      return isMarkdownContentPinned(raw);
    } catch {
      return false;
    }
  }

  async getPinnedMemoryFiles(): Promise<{ allowed: WorkspaceFile[]; blockedPrivate: WorkspaceFile[] }> {
    const allFiles = (await this.workspace.listMarkdownFiles()).sort((a, b) =>
      a.path.localeCompare(b.path)
    );

    const allowed: WorkspaceFile[] = [];
    const blockedPrivate: WorkspaceFile[] = [];

    for (const f of allFiles) {
      let raw = '';
      try {
        raw = await this.workspace.readText(f.path);
      } catch {
        continue;
      }
      if (!isMarkdownContentPinned(raw)) continue;
      if (this.privacy.isFileBlocked(f, raw)) blockedPrivate.push(f);
      else allowed.push(f);
    }

    return { allowed, blockedPrivate };
  }

  async measurePinnedMemoryBytes(
    files: WorkspaceFile[]
  ): Promise<{ totalBytes: number; fileSizes: Record<string, number> }> {
    let totalBytes = 420;
    const fileSizes: Record<string, number> = {};
    for (const f of files) {
      try {
        const text = await this.workspace.readText(f.path);
        const stripped = this.privacy.sanitizeText(
          text.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?/, '').trim()
        );
        const bytes = Buffer.byteLength(stripped, 'utf-8') + 80;
        fileSizes[f.path] = bytes;
        totalBytes += bytes;
      } catch {
        fileSizes[f.path] = 0;
      }
    }
    return { totalBytes, fileSizes };
  }

  async setNotePinned(file: WorkspaceFile | string, pinned: boolean): Promise<void> {
    const relPath = typeof file === 'string' ? file : file.path;
    await this.workspace.updateFrontmatter(relPath, (fm: Record<string, unknown>) => {
      if (pinned) {
        fm.synapse = 'pin';
      } else {
        delete fm.synapse;
        delete fm.antigravity;
        delete fm.antigravity_pin;
        if (Array.isArray(fm.tags)) {
          fm.tags = fm.tags.filter((t) => !isPinTag(String(t)));
          if ((fm.tags as unknown[]).length === 0) delete fm.tags;
        } else if (typeof fm.tags === 'string') {
          const kept = fm.tags
            .split(/[\s,]+/)
            .filter((t) => t && !isPinTag(t));
          if (kept.length === 0) delete fm.tags;
          else fm.tags = kept.join(', ');
        }
      }
    });
  }

  async compile(): Promise<CompileResult> {
    const base = this.workspace.getBasePath();
    const vaultName = path.basename(base) || 'SynapseWorkspace';
    const targets = this.getTargets();
    const { allowed, blockedPrivate } = await this.getPinnedMemoryFiles();
    const facts = (this.getMemoryFacts ? this.getMemoryFacts() : []).filter((f) => f.content?.trim());

    const agRulePath = path.join(base, '.agents', 'rules', 'synapse-memory.md');
    const legacyAgRulePath = path.join(base, '.agents', 'rules', 'obsidian-memory.md');
    const cursorRulePath = path.join(base, '.cursor', 'rules', 'synapse-memory.mdc');
    const claudePath = path.join(base, 'CLAUDE.md');
    const agentsPath = path.join(base, 'AGENTS.md');

    if (allowed.length === 0 && facts.length === 0) {
      this.removeIfExists(agRulePath);
      this.removeIfExists(legacyAgRulePath);
      this.removeIfExists(cursorRulePath);
      this.stripManagedBlock(claudePath);
      this.stripManagedBlock(agentsPath);
      return {
        included: 0,
        truncatedCount: 0,
        skippedPrivate: blockedPrivate.length,
        totalBytes: 0,
        writtenTargets: [],
      };
    }

    const bodyHeader = [
      `# Second Brain Long-Term Memory (Vault: ${vaultName})`,
      '',
      `> Vault Isolation Scope: \`${base}\` · Auto-compiled by Synapse Bridge (${new Date().toISOString()}). Edit source notes or Vault Memory rather than editing this compiled section directly.`,
      '',
    ].join('\n');

    const agFrontmatter = [
      '---',
      'trigger: always_on',
      `description: Vault-isolated long-term memory compiled for workspace "${vaultName}".`,
      '---',
      '',
    ].join('\n');

    let bodyAcc = bodyHeader;
    let included = 0;
    let truncatedCount = 0;

    if (facts.length > 0) {
      const factsLines = facts.map((f) => `- ${this.privacy.sanitizeText(f.content)}`);
      const factsSection = `## Vault-Specific Memory Notes (${vaultName})\n\n${factsLines.join('\n')}\n\n---\n\n`;
      if (
        Buffer.byteLength(agFrontmatter + bodyAcc + factsSection, 'utf-8') <=
        ANTIGRAVITY_RULE_BYTE_LIMIT - 220
      ) {
        bodyAcc += factsSection;
        included += facts.length;
      }
    }

    for (const file of allowed) {
      const raw = await this.workspace.readText(file.path);
      const cleanBody = this.privacy.sanitizeText(
        raw.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?/, '').trim()
      );
      const section = `## Source Note: ${file.path}\n\n${cleanBody}\n\n---\n\n`;
      if (
        Buffer.byteLength(agFrontmatter + bodyAcc + section, 'utf-8') >
        ANTIGRAVITY_RULE_BYTE_LIMIT - 220
      ) {
        truncatedCount += 1;
        bodyAcc += `## Source Note Pointer (Over 24KB Inline Budget): ${file.path}\nRead this file on demand when relevant.\n\n`;
      } else {
        bodyAcc += section;
        included += 1;
      }
    }

    const writtenTargets: string[] = [];

    if (targets.antigravity) {
      fs.mkdirSync(path.dirname(agRulePath), { recursive: true });
      fs.writeFileSync(agRulePath, agFrontmatter + bodyAcc, 'utf-8');
      this.removeIfExists(legacyAgRulePath);
      writtenTargets.push('.agents/rules/synapse-memory.md');
    } else {
      this.removeIfExists(agRulePath);
    }

    if (targets.cursor) {
      const cursorHeader = [
        '---',
        'description: Long-term workspace memory compiled automatically from pinned notes.',
        'alwaysApply: true',
        '---',
        '',
      ].join('\n');
      fs.mkdirSync(path.dirname(cursorRulePath), { recursive: true });
      fs.writeFileSync(cursorRulePath, cursorHeader + bodyAcc, 'utf-8');
      writtenTargets.push('.cursor/rules/synapse-memory.mdc');
    } else {
      this.removeIfExists(cursorRulePath);
    }

    if (targets.claude) {
      this.upsertManagedBlock(claudePath, bodyAcc);
      writtenTargets.push('CLAUDE.md');
    } else {
      this.stripManagedBlock(claudePath);
    }

    if (targets.codex) {
      this.upsertManagedBlock(agentsPath, bodyAcc);
      writtenTargets.push('AGENTS.md');
    } else {
      this.stripManagedBlock(agentsPath);
    }

    return {
      included,
      truncatedCount,
      skippedPrivate: blockedPrivate.length,
      totalBytes: Buffer.byteLength(agFrontmatter + bodyAcc, 'utf-8'),
      writtenTargets,
    };
  }

  /**
   * Build a bounded vault-isolated memory context block for prompt injection across all engines (including API/FBP).
   */
  async buildPromptMemoryContext(maxChars = 4200): Promise<string> {
    const base = this.workspace.getBasePath();
    const vaultName = path.basename(base) || 'SynapseWorkspace';
    const { allowed } = await this.getPinnedMemoryFiles();
    const facts = (this.getMemoryFacts ? this.getMemoryFacts() : []).filter((f) => f.content?.trim());
    if (allowed.length === 0 && facts.length === 0) return '';

    const parts: string[] = [`## Vault-Isolated Long-Term Memory (${vaultName})`];
    let used = parts[0].length;

    if (facts.length > 0) {
      const factBlock = facts.map((f) => `- ${this.privacy.sanitizeText(f.content)}`).join('\n');
      parts.push(factBlock);
      used += factBlock.length + 2;
    }

    for (const file of allowed) {
      if (used >= maxChars) break;
      try {
        const raw = await this.workspace.readText(file.path);
        const cleanBody = this.privacy.sanitizeText(
          raw.replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?/, '').trim()
        );
        if (!cleanBody) continue;
        const budget = Math.max(200, maxChars - used - file.path.length - 32);
        const snippet = cleanBody.length > budget ? `${cleanBody.slice(0, budget)}...` : cleanBody;
        const block = `### Pinned Memory (${file.path})\n${snippet}`;
        parts.push(block);
        used += block.length + 2;
      } catch {
        // ignore unreadable pinned note
      }
    }

    return parts.length > 1 ? parts.join('\n\n') : '';
  }

  private removeIfExists(fp: string): void {
    try {
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {
      // ignore
    }
  }

  private upsertManagedBlock(filePath: string, innerMarkdown: string): void {
    const block = `${MANAGED_START}\n${innerMarkdown.trim()}\n${MANAGED_END}`;
    const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : '';
    const re = new RegExp(`${MANAGED_START}[\\s\\S]*?${MANAGED_END}`, 'g');
    let next: string;
    if (re.test(existing)) {
      next = existing.replace(re, () => block);
    } else if (existing.trim()) {
      next = `${existing.trimEnd()}\n\n${block}\n`;
    } else {
      next = `${block}\n`;
    }
    fs.writeFileSync(filePath, next, 'utf-8');
  }

  private stripManagedBlock(filePath: string): void {
    if (!fs.existsSync(filePath)) return;
    const existing = fs.readFileSync(filePath, 'utf-8');
    const re = new RegExp(`\\n*${MANAGED_START}[\\s\\S]*?${MANAGED_END}\\n*`, 'g');
    if (!re.test(existing)) return;
    const cleaned = existing.replace(re, '\n').trim();
    if (!cleaned) {
      this.removeIfExists(filePath);
    } else {
      fs.writeFileSync(filePath, `${cleaned}\n`, 'utf-8');
    }
  }
}
