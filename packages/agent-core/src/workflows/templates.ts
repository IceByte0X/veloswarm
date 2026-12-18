import type {
  WorkflowFleetConfig,
  WorkflowTemplate,
  WorkspaceAdapter,
  WorkspaceFile,
} from '@synapse/shared-protocol';
import { ensureWorkspaceFolder, parseFrontmatterMessage, sanitizeFilename } from '../core/utils';

export const BUILTIN_WORKFLOWS: WorkflowTemplate[] = [
  {
    id: 'fleet-daily-council',
    name: 'Multi-Agent Knowledge Council',
    nameZh: '多 Agent 专职助手联合巡检',
    description:
      'Dispatch multiple Specialist Bots and heterogeneous AI Agents into the Freeform Canvas to review recent vault notes, spot gaps, and propose structured upgrades.',
    descriptionZh: '自动调动多个专职助手与异构 Agent 进入自由画布，并行巡检近期笔记、交叉挑刺并汇总可执行改进建议。',
    kind: 'fleet',
    defaultIntervalMinutes: 1440,
    customPrompt:
      '请各位专职助手与协同 Agent 结合当前工作区近期笔记与知识结构，各自从擅长视角提炼 3 条关键洞察与待办建议，并在画布上完成协同汇总。',
    fleetConfig: {
      strategy: 'bots',
      canvasLayout: 'constellation',
      worktreeIsolation: false,
    },
  },
  {
    id: 'daily-review',
    name: 'Daily Knowledge Review',
    nameZh: '每日知识复盘',
    description:
      'Summarize notes edited in the past 24 hours, extract action items, and suggest [[wikilinks]].',
    descriptionZh: '汇总近 24 小时修改的笔记，提炼待办事项并建议关联 [[双链]]。',
    kind: 'daily-review',
    defaultIntervalMinutes: 1440,
  },
  {
    id: 'orphan-linker',
    name: 'Orphan Note Linker',
    nameZh: '孤岛笔记串联扫描',
    description:
      'Detect unlinked orphan notes and match semantic link candidates from LocalSearchIndex.',
    descriptionZh: '扫描零入链孤岛笔记，并结合本地混合索引推荐高相关候选双链。',
    kind: 'orphan-linker',
    defaultIntervalMinutes: 1440,
  },
  {
    id: 'weekly-digest',
    name: 'Weekly Asset Digest',
    nameZh: '每周资产简报',
    description:
      'Compile a weekly brief from recent vault edits, WeRead/Flomo highlights, and cloud syncs.',
    descriptionZh: '聚合一周笔记产出、微信读书/Flomo 摘录与云端同步内容生成周报。',
    kind: 'weekly-digest',
    defaultIntervalMinutes: 10080,
  },
  {
    id: 'writing-draft',
    name: 'Long-Form Writing Draft',
    nameZh: '长文选题与草稿生成',
    description:
      'Synthesize related vault research into a structured article outline and starter draft.',
    descriptionZh: '按指定主题检索库内素材，自动生成结构化长文大纲与初稿。',
    kind: 'writing-draft',
    defaultIntervalMinutes: 0,
  },
];

export const CUSTOM_TEMPLATE_STARTER = `---
id: custom-topic-brief
name: Topic Research Brief
name_zh: 主题研报生成
description: Generate a focused research summary for {{topic}} from recent vault notes.
description_zh: 基于库内近期笔记，为 {{topic}} 生成专项研报摘要。
interval_minutes: 0
---

Analyze the provided vault context for "{{topic}}" on {{date}}.
Synthesize key findings, cite concrete note titles with [[wikilinks]], list conflicting assumptions or open questions, and recommend 3 actionable next steps.
`;

/**
 * Discover custom Markdown workflow templates inside <workflowsFolder>/_templates/.
 */
export async function loadCustomWorkflowTemplates(
  workspace: WorkspaceAdapter,
  workflowsFolder: string
): Promise<WorkflowTemplate[]> {
  const root = (workflowsFolder || 'Synapse/Workflows').replace(/^\/+|\/+$/g, '');
  const templatesPrefix = `${root}/_templates/`;
  const files: WorkspaceFile[] = (await workspace.listMarkdownFiles())
    .filter((f) => f.path.startsWith(templatesPrefix))
    .sort((a, b) => a.path.localeCompare(b.path));

  const customList: WorkflowTemplate[] = [];
  for (const file of files) {
    try {
      const raw = await workspace.readText(file.path);
      const { meta, body } = parseFrontmatterMessage(raw);
      if (!body.trim()) continue;
      const fallbackId = sanitizeFilename(file.basename)
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '');
      const id = (meta.id || fallbackId || `custom-${customList.length + 1}`).trim();
      const interval = Math.max(0, Number(meta.interval_minutes || meta.intervalMinutes || 0) || 0);
      let fleetConfig: WorkflowFleetConfig | undefined;
      let cleanPrompt = body.trim();

      const rawFleetJson = meta.fleet_config_json || meta.fleetConfigJson;
      if (rawFleetJson) {
        try {
          fleetConfig = JSON.parse(rawFleetJson) as WorkflowFleetConfig;
        } catch {
          // ignore invalid json
        }
      }
      if (!fleetConfig) {
        const blockMatch = cleanPrompt.match(/```fleet-config\s*([\s\S]*?)```/i);
        if (blockMatch) {
          try {
            fleetConfig = JSON.parse(blockMatch[1].trim()) as WorkflowFleetConfig;
            cleanPrompt = cleanPrompt.replace(blockMatch[0], '').trim();
          } catch {
            // ignore invalid fenced config
          }
        }
      }

      customList.push({
        id,
        name: meta.name || file.basename,
        nameZh: meta.name_zh || meta.nameZh || meta.name || file.basename,
        description: meta.description || `Custom workflow from ${file.path}`,
        descriptionZh: meta.description_zh || meta.descriptionZh || meta.description || `自定义工作流 (${file.path})`,
        kind: fleetConfig ? 'fleet' : 'custom',
        defaultIntervalMinutes: interval,
        isCustom: true,
        customPrompt: cleanPrompt || body.trim(),
        sourcePath: file.path,
        fleetConfig,
      });
    } catch {
      // skip unreadable custom template
    }
  }

  return customList;
}

export async function saveCustomWorkflowTemplate(
  workspace: WorkspaceAdapter,
  workflowsFolder: string,
  spec: {
    id?: string;
    name: string;
    description?: string;
    prompt: string;
    intervalMinutes?: number;
    fleetConfig?: WorkflowFleetConfig;
  }
): Promise<{ id: string; path: string }> {
  const root = (workflowsFolder || 'Synapse/Workflows').replace(/^\/+|\/+$/g, '');
  const templatesDir = `${root}/_templates`;
  await ensureWorkspaceFolder(workspace, templatesDir);

  const cleanId =
    sanitizeFilename(spec.id || spec.name || `workflow-${Date.now().toString(36)}`)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || `wf-${Date.now().toString(36)}`;
  const targetPath = `${templatesDir}/${cleanId}.md`;
  const esc = (s: string) => s.replace(/\r?\n/g, ' ').replace(/"/g, '\\"').trim();
  const interval = Math.max(0, Number(spec.intervalMinutes || 0) || 0);

  const lines = [
    '---',
    `id: ${cleanId}`,
    `name: "${esc(spec.name)}"`,
    `name_zh: "${esc(spec.name)}"`,
    `description: "${esc(spec.description || (spec.fleetConfig ? 'Multi-Agent collaborative workflow' : 'Custom workflow'))}"`,
    `description_zh: "${esc(spec.description || (spec.fleetConfig ? '多 Agent 协同自动化工作流' : '自定义自动化工作流'))}"`,
    `interval_minutes: ${interval}`,
    '---',
    '',
    spec.prompt.trim(),
  ];

  if (spec.fleetConfig) {
    lines.push('', '```fleet-config', JSON.stringify(spec.fleetConfig, null, 2), '```');
  }
  lines.push('');

  await workspace.writeText(targetPath, lines.join('\n'));
  return { id: cleanId, path: targetPath };
}

export async function deleteCustomWorkflowTemplate(
  workspace: WorkspaceAdapter,
  workflowsFolder: string,
  workflowId: string
): Promise<boolean> {
  const root = (workflowsFolder || 'Synapse/Workflows').replace(/^\/+|\/+$/g, '');
  const candidate = `${root}/_templates/${sanitizeFilename(workflowId)}.md`;
  if (workspace.exists && workspace.deleteFile && (await workspace.exists(candidate))) {
    await workspace.deleteFile(candidate);
    return true;
  }
  const templates = await loadCustomWorkflowTemplates(workspace, workflowsFolder);
  const hit = templates.find((t) => t.id === workflowId && t.sourcePath);
  if (hit?.sourcePath && workspace.exists && workspace.deleteFile && (await workspace.exists(hit.sourcePath))) {
    await workspace.deleteFile(hit.sourcePath);
    return true;
  }
  return false;
}
