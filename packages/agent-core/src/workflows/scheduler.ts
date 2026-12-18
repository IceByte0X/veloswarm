import type {
  SynapseSettings,
  WorkflowRunRecord,
  WorkflowTemplate,
  WorkspaceAdapter,
  WorkspaceFile,
} from '@synapse/shared-protocol';
import type { PrivacyGuard } from '../core/privacy';
import type { LocalSearchIndex } from '../core/search-index';
import type { TimeMachine } from '../core/snapshot';
import {
  buildFrontmatterMessage,
  ensureWorkspaceFolder,
  sanitizeFilename,
} from '../core/utils';
import type { LicenseManager } from '../licensing/license-manager';
import {
  BUILTIN_WORKFLOWS,
  loadCustomWorkflowTemplates,
} from './templates';

export interface WorkflowSchedulerDeps {
  workspace: WorkspaceAdapter;
  getSettings: () => SynapseSettings;
  saveSettings: () => Promise<void>;
  privacy: PrivacyGuard;
  timeMachine: TimeMachine;
  searchIndex: LocalSearchIndex;
  licenseManager: LicenseManager;
  runPrompt?: (prompt: string, contextBlock: string) => Promise<string>;
  runFleetWorkflow?: (
    tpl: WorkflowTemplate,
    topic?: string
  ) => Promise<{ fleetRunId: string; summary: string }>;
  onRunCompleted?: (record: WorkflowRunRecord) => void;
}

const MAX_HISTORY = 25;

export class WorkflowScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private isExecuting = false;
  private history: WorkflowRunRecord[] = [];
  private cachedCustomTemplates: WorkflowTemplate[] = [];

  constructor(private readonly deps: WorkflowSchedulerDeps) {}

  getHistory(): WorkflowRunRecord[] {
    return [...this.history];
  }

  async refreshCustomTemplates(): Promise<WorkflowTemplate[]> {
    const folder = this.deps.getSettings().workflowsFolder || 'Synapse/Workflows';
    this.cachedCustomTemplates = await loadCustomWorkflowTemplates(this.deps.workspace, folder);
    return this.listTemplates();
  }

  listTemplates(): WorkflowTemplate[] {
    return [...BUILTIN_WORKFLOWS, ...this.cachedCustomTemplates];
  }

  start(pollIntervalMs = 60_000): void {
    this.stop();
    this.timer = setInterval(() => {
      void this.tickDueWorkflows();
    }, pollIntervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  getDueWorkflowIds(nowMs = Date.now()): string[] {
    const schedules = this.deps.getSettings().workflowSchedules || {};
    const due: string[] = [];
    for (const tpl of this.listTemplates()) {
      const cfg = schedules[tpl.id];
      if (!cfg || !cfg.enabled || cfg.intervalMinutes <= 0) continue;
      if (!cfg.lastRunAt) {
        due.push(tpl.id);
        continue;
      }
      const lastMs = Date.parse(cfg.lastRunAt);
      if (Number.isNaN(lastMs) || nowMs - lastMs >= cfg.intervalMinutes * 60_000) {
        due.push(tpl.id);
      }
    }
    return due;
  }

  async tickDueWorkflows(
    nowMs = Date.now(),
    options?: { useAi?: boolean }
  ): Promise<WorkflowRunRecord[]> {
    if (this.isExecuting) return [];
    if (!this.deps.licenseManager.hasFeature('workflows')) return [];

    await this.refreshCustomTemplates();
    const dueIds = this.getDueWorkflowIds(nowMs);
    const records: WorkflowRunRecord[] = [];
    for (const id of dueIds) {
      try {
        const rec = await this.runWorkflowNow(id, { nowMs, useAi: options?.useAi });
        records.push(rec);
      } catch (err) {
        records.push({
          workflowId: id,
          outputPath: '',
          status: 'error',
          summary: (err as Error).message,
          executedAt: new Date(nowMs).toISOString(),
        });
      }
    }
    return records;
  }

  private async getAllowedVaultMarkdownFiles(): Promise<WorkspaceFile[]> {
    const settings = this.deps.getSettings();
    const wfRoot = (settings.workflowsFolder || 'Synapse/Workflows').replace(/^\/+|\/+$/g, '');
    const bridgeDir = (settings.bridgeDir || '_synapse_bridge').replace(/^\/+|\/+$/g, '');
    const files = await this.deps.workspace.listMarkdownFiles();
    return files.filter((f) => {
      const norm = f.path.replace(/\\/g, '/');
      if (norm.startsWith('.')) return false;
      if (bridgeDir && (norm === bridgeDir || norm.startsWith(`${bridgeDir}/`))) return false;
      if (norm.startsWith('_antigravity_bridge/')) return false;
      if (wfRoot && norm.startsWith(`${wfRoot}/`)) return false;
      if (this.deps.privacy.isFileBlocked(f)) return false;
      return true;
    });
  }

  private async tryAiSynthesis(prompt: string, contextBlock: string): Promise<string | null> {
    if (!this.deps.runPrompt) return null;
    try {
      const raw = await this.deps.runPrompt(prompt, contextBlock);
      const clean = (raw || '').trim();
      return clean ? this.deps.privacy.sanitizeText(clean) : null;
    } catch {
      return null;
    }
  }

  async runWorkflowNow(
    workflowId: string,
    options?: { topic?: string; nowMs?: number; bypassLicenseCheck?: boolean; useAi?: boolean }
  ): Promise<WorkflowRunRecord> {
    if (!options?.bypassLicenseCheck && !this.deps.licenseManager.hasFeature('workflows')) {
      throw new Error('Pro license or active 14-day trial is required to run Vault Workflows.');
    }
    if (this.isExecuting) {
      throw new Error('Another workflow is currently running.');
    }

    this.isExecuting = true;
    try {
      await this.refreshCustomTemplates();
      const tpl = this.listTemplates().find((t) => t.id === workflowId);
      if (!tpl) {
        throw new Error(`Unknown workflow template: ${workflowId}`);
      }

      const nowMs = options?.nowMs ?? Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const dateStr = nowIso.slice(0, 10);
      const settings = this.deps.getSettings();
      const wfFolder = (settings.workflowsFolder || 'Synapse/Workflows').replace(/^\/+|\/+$/g, '');
      await ensureWorkspaceFolder(this.deps.workspace, wfFolder);

      // Multi-Agent Fleet Workflow execution path (launches live FleetRun on the Freeform Canvas!)
      if (tpl.kind === 'fleet' && this.deps.runFleetWorkflow) {
        const fleetResult = await this.deps.runFleetWorkflow(tpl, options?.topic);
        const safeName = sanitizeFilename(tpl.id || 'fleet-workflow');
        const outputPath = `${wfFolder}/${dateStr}-${safeName}.md`;
        const logContent = [
          '---',
          `workflow_id: ${tpl.id}`,
          `fleet_run_id: ${fleetResult.fleetRunId}`,
          `executed_at: ${nowIso}`,
          '---',
          '',
          `# ${tpl.nameZh || tpl.name} (${dateStr})`,
          '',
          `- **协同战役 ID**: \`${fleetResult.fleetRunId}\``,
          `- **编排策略**: \`${tpl.fleetConfig?.strategy || 'bots'}\``,
          `- **画布布局**: \`${tpl.fleetConfig?.canvasLayout || 'constellation'}\``,
          '',
          fleetResult.summary,
          '',
        ].join('\n');

        const snap = this.deps.timeMachine.captureSingleFileBeforeWrite(
          outputPath,
          `Fleet Workflow: ${tpl.id}`
        );
        await ensureWorkspaceFolder(this.deps.workspace, outputPath.split('/').slice(0, -1).join('/'));
        await this.deps.workspace.writeText(outputPath, logContent);
        snap.commit([outputPath]);

        if (!settings.workflowSchedules) settings.workflowSchedules = {};
        const prevCfg = settings.workflowSchedules[tpl.id];
        settings.workflowSchedules[tpl.id] = {
          enabled: prevCfg?.enabled ?? false,
          intervalMinutes: prevCfg?.intervalMinutes ?? tpl.defaultIntervalMinutes,
          lastRunAt: nowIso,
        };
        await this.deps.saveSettings();

        const record: WorkflowRunRecord = {
          workflowId: tpl.id,
          outputPath,
          status: 'ok',
          summary: fleetResult.summary,
          executedAt: nowIso,
          fleetRunId: fleetResult.fleetRunId,
        };
        this.history = [record, ...this.history].slice(0, MAX_HISTORY);
        if (this.deps.onRunCompleted) this.deps.onRunCompleted(record);
        return record;
      }

      const allowedFiles = await this.getAllowedVaultMarkdownFiles();
      const { outputPath, content, summary } = await this.buildWorkflowReport(
        tpl,
        allowedFiles,
        wfFolder,
        dateStr,
        nowMs,
        options?.topic,
        options?.useAi !== false
      );

      // Always create a TimeMachine snapshot prior to writing workflow artifacts
      const snap = this.deps.timeMachine.captureSingleFileBeforeWrite(
        outputPath,
        `Workflow: ${tpl.id}`
      );
      await ensureWorkspaceFolder(this.deps.workspace, outputPath.split('/').slice(0, -1).join('/'));
      await this.deps.workspace.writeText(outputPath, content);
      snap.commit([outputPath]);

      const writtenFile = await this.deps.workspace.getFileByPath(outputPath);
      if (writtenFile) {
        await this.deps.searchIndex.indexFile(writtenFile, true);
        this.deps.searchIndex.save();
      }

      if (!settings.workflowSchedules) settings.workflowSchedules = {};
      const prevCfg = settings.workflowSchedules[tpl.id];
      settings.workflowSchedules[tpl.id] = {
        enabled: prevCfg?.enabled ?? false,
        intervalMinutes: prevCfg?.intervalMinutes ?? tpl.defaultIntervalMinutes,
        lastRunAt: nowIso,
      };
      await this.deps.saveSettings();

      const record: WorkflowRunRecord = {
        workflowId: tpl.id,
        outputPath,
        status: 'ok',
        summary,
        executedAt: nowIso,
      };
      this.history = [record, ...this.history].slice(0, MAX_HISTORY);
      if (this.deps.onRunCompleted) this.deps.onRunCompleted(record);
      return record;
    } finally {
      this.isExecuting = false;
    }
  }

  private async buildWorkflowReport(
    tpl: WorkflowTemplate,
    files: WorkspaceFile[],
    wfFolder: string,
    dateStr: string,
    nowMs: number,
    topic?: string,
    useAi = true
  ): Promise<{ outputPath: string; content: string; summary: string }> {
    const maybeAi = async (prompt: string, contextBlock: string): Promise<string | null> =>
      useAi ? this.tryAiSynthesis(prompt, contextBlock) : null;

    if (tpl.kind === 'daily-review') {
      const cutoff = nowMs - 24 * 3600_000;
      const recent = files
        .filter((f) => (f.mtimeMs ?? 0) >= cutoff)
        .sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0))
        .slice(0, 20);
      const excerpts: string[] = [];
      const todos: string[] = [];
      for (const f of recent) {
        const raw = this.deps.privacy.sanitizeText(await this.deps.workspace.readText(f.path));
        excerpts.push(`### [[${f.basename}]] (${f.path})\n${raw.slice(0, 500)}`);
        for (const m of raw.matchAll(/^[-*]\s+\[\s\]\s+(.+)$/gm)) {
          todos.push(`- [ ] ${m[1].trim()} (from [[${f.basename}]])`);
        }
      }

      const aiText =
        recent.length > 0
          ? await maybeAi(
              'Synthesize today’s knowledge work from these recently modified notes. Highlight key insights, open todos, and recommended [[wikilinks]].',
              excerpts.join('\n\n')
            )
          : null;

      const bodyParts = [
        `# Daily Knowledge Review (${dateStr})`,
        '',
        `Scanned **${recent.length}** non-private notes modified within 24 hours.`,
        '',
        ...(aiText
          ? ['## AI Synthesis', '', aiText, '']
          : [
              '## Modified Notes',
              '',
              ...(recent.length
                ? recent.map((f) => `- [[${f.basename}]] (\`${f.path}\`)`)
                : ['- No non-private notes modified in the last 24 hours.']),
              '',
            ]),
        '## Open Action Items',
        '',
        ...(todos.length ? todos.slice(0, 25) : ['- No open checklists found in recent edits.']),
      ];

      const outputPath = `${wfFolder}/${dateStr} Daily Review.md`;
      const content = buildFrontmatterMessage(
        { workflow: tpl.id, date: dateStr, notes_scanned: recent.length },
        bodyParts.join('\n')
      );
      return {
        outputPath,
        content,
        summary: `Scanned ${recent.length} recent notes -> ${outputPath}`,
      };
    }

    if (tpl.kind === 'orphan-linker') {
      const inboundCount = new Map<string, number>();

      for (const f of files) {
        try {
          const raw = await this.deps.workspace.readText(f.path);
          const matches = Array.from(raw.matchAll(/\[\[([^\]|#]+)/g));
          for (const m of matches) {
            const targetName = m[1].trim().toLowerCase();
            const matched = files.find(
              (cand) =>
                cand.path !== f.path &&
                (cand.basename.toLowerCase() === targetName ||
                  cand.path.toLowerCase() === targetName ||
                  cand.path.toLowerCase() === `${targetName}.md`)
            );
            if (matched) {
              inboundCount.set(matched.path, (inboundCount.get(matched.path) || 0) + 1);
            }
          }
        } catch {
          // skip unreadable file
        }
      }

      const orphans = files
        .filter((f) => (inboundCount.get(f.path) || 0) === 0)
        .slice(0, 25);

      const suggestions: string[] = [];
      for (const orphan of orphans) {
        const raw = this.deps.privacy.sanitizeText(await this.deps.workspace.readText(orphan.path));
        const query = `${orphan.basename} ${raw.slice(0, 240)}`;
        const hits = (await this.deps.searchIndex.search(query, 5)).filter(
          (h) => h.path !== orphan.path && !this.deps.privacy.isPathBlocked(h.path)
        );
        const linkList = hits.slice(0, 3).map((h) => `[[${h.title || h.path}]]`);
        suggestions.push(
          `- **[[${orphan.basename}]]** (\`${orphan.path}\`) -> Suggested links: ${
            linkList.length ? linkList.join(', ') : '_no close match yet_'
          }`
        );
      }

      const body = [
        `# Orphan Note Connection Report (${dateStr})`,
        '',
        `Found **${orphans.length}** orphan note(s) without incoming wikilinks (privacy folders excluded).`,
        '',
        '## Candidate Connections',
        '',
        ...(suggestions.length ? suggestions : ['- Great graph hygiene: zero orphan notes detected.']),
      ].join('\n');

      const outputPath = `${wfFolder}/${dateStr} Orphan Linker.md`;
      const content = buildFrontmatterMessage(
        { workflow: tpl.id, date: dateStr, orphans_found: orphans.length },
        body
      );
      return {
        outputPath,
        content,
        summary: `Identified ${orphans.length} orphan note(s) -> ${outputPath}`,
      };
    }

    if (tpl.kind === 'weekly-digest') {
      const cutoff = nowMs - 7 * 86400_000;
      const weeklyFiles = files
        .filter((f) => (f.mtimeMs ?? 0) >= cutoff)
        .sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0))
        .slice(0, 35);

      const readingNotes = weeklyFiles.filter((f) => /Reading\/(WeRead|Flomo)\//i.test(f.path));
      const cloudNotes = weeklyFiles.filter((f) => /(Notion|Feishu|Evernote)\//i.test(f.path));
      const coreNotes = weeklyFiles.filter(
        (f) => !readingNotes.includes(f) && !cloudNotes.includes(f)
      );

      const contextLines: string[] = [];
      for (const f of weeklyFiles.slice(0, 12)) {
        const snippet = this.deps.privacy.sanitizeText(await this.deps.workspace.readText(f.path)).slice(0, 350);
        contextLines.push(`### [[${f.basename}]]\n${snippet}`);
      }

      const aiDigest =
        weeklyFiles.length > 0
          ? await maybeAi(
              'Create a crisp Weekly Knowledge Asset Digest grouped by Themes, Key Takeaways, and Next Week Focus.',
              contextLines.join('\n\n')
            )
          : null;

      const body = [
        `# Weekly Knowledge Asset Digest (${dateStr})`,
        '',
        `- Core Vault Edits (7d): **${coreNotes.length}**`,
        `- Reading Highlights (WeRead / Flomo): **${readingNotes.length}**`,
        `- External Syncs (Feishu / Notion / Evernote): **${cloudNotes.length}**`,
        '',
        ...(aiDigest ? ['## AI Executive Brief', '', aiDigest, ''] : []),
        '## Touched Knowledge Assets',
        '',
        ...(weeklyFiles.length
          ? weeklyFiles.map((f) => `- [[${f.basename}]] (\`${f.path}\`)`)
          : ['- No non-private notes modified over the past 7 days.']),
      ].join('\n');

      const outputPath = `${wfFolder}/${dateStr} Weekly Digest.md`;
      const content = buildFrontmatterMessage(
        { workflow: tpl.id, date: dateStr, assets_count: weeklyFiles.length },
        body
      );
      return {
        outputPath,
        content,
        summary: `Compiled weekly digest from ${weeklyFiles.length} assets -> ${outputPath}`,
      };
    }

    if (tpl.kind === 'writing-draft') {
      const targetTopic = (topic || '').trim() || 'Knowledge System Synthesis';
      const hits = (await this.deps.searchIndex.search(targetTopic, 6)).filter(
        (h) => !this.deps.privacy.isPathBlocked(h.path)
      );
      const sourceNotes = hits.length
        ? hits.map((h) => `### [[${h.title || h.path}]]\n${this.deps.privacy.sanitizeText(h.snippet)}`)
        : files.slice(0, 4).map((f) => `- [[${f.basename}]] (\`${f.path}\`)`);

      const aiDraft = await maybeAi(
        `Draft a structured long-form article outline and opening sections on "${targetTopic}" using the retrieved vault notes and citing them with [[wikilinks]].`,
        sourceNotes.join('\n\n')
      );

      const safeTopic = sanitizeFilename(targetTopic) || 'Article Draft';
      const body = [
        `# Draft: ${targetTopic}`,
        '',
        `## Retrieved Vault Sources (${hits.length})`,
        '',
        ...(hits.length
          ? hits.map((h) => `- [[${h.title || h.path}]] (score: ${h.score.toFixed(2)})`)
          : ['- No indexed hits matched directly; seeded from recent vault notes.']),
        '',
        ...(aiDraft
          ? ['## Generated Outline & Draft', '', aiDraft]
          : [
              '## Structured Outline',
              '',
              `1. Core Problem & Context around **${targetTopic}**`,
              '2. Evidence from Vault Assets',
              '3. Synthesis & Actionable Takeaways',
            ]),
      ].join('\n');

      const outputPath = `${wfFolder}/Drafts/${dateStr} ${safeTopic}.md`;
      const content = buildFrontmatterMessage(
        { workflow: tpl.id, topic: targetTopic, date: dateStr },
        body
      );
      return {
        outputPath,
        content,
        summary: `Prepared draft for "${targetTopic}" -> ${outputPath}`,
      };
    }

    // Custom Markdown workflow template
    const targetTopic = (topic || '').trim() || 'Vault Review';
    const recent = files
      .slice()
      .sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0))
      .slice(0, 8);
    const contextChunks: string[] = [];
    for (const f of recent) {
      const raw = this.deps.privacy.sanitizeText(await this.deps.workspace.readText(f.path));
      contextChunks.push(`### [[${f.basename}]]\n${raw.slice(0, 600)}`);
    }

    const renderedPrompt = (tpl.customPrompt || '')
      .replace(/\{\{topic\}\}/g, targetTopic)
      .replace(/\{\{date\}\}/g, dateStr);
    const aiOut = await maybeAi(renderedPrompt, contextChunks.join('\n\n'));

    const safeName = sanitizeFilename(tpl.name || tpl.id);
    const outputPath = `${wfFolder}/${dateStr} ${safeName}.md`;
    const body = [
      `# ${tpl.name} (${dateStr})`,
      '',
      `> Prompt: ${renderedPrompt}`,
      '',
      aiOut ||
        `Reviewed **${recent.length}** vault notes:\n\n${recent
          .map((f) => `- [[${f.basename}]]`)
          .join('\n')}`,
    ].join('\n');

    const content = buildFrontmatterMessage(
      { workflow: tpl.id, custom: true, date: dateStr },
      body
    );
    return {
      outputPath,
      content,
      summary: `Executed custom workflow "${tpl.id}" -> ${outputPath}`,
    };
  }
}
