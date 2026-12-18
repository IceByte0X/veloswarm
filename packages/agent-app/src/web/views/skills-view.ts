import type { AgentRolePreset, SkillsHubItem } from '@synapse/shared-protocol';
import type { AgentApiClient } from '../api-client';
import { copyToClipboard, el, replaceContent } from '../dom';
import { svgIcon } from '../icons';
import { renderMarkdown } from '../markdown';
import {
  isNativeMacApp,
  nativeCopyText,
  nativeDeleteSkill,
  nativeImportSkill,
  nativeListSkills,
  nativeOpenExternal,
  nativeOpenSkillsFolder,
  nativeRevealInFinder,
  nativeSaveSkill,
  nativeToggleSkill,
  type NativeSkillItem,
} from '../native-bridge';
import type { AppStore } from '../state';

type SkillSourceFilter =
  | 'all'
  | 'app-builtin'
  | 'app-custom'
  | 'workspace-skill'
  | 'claude-cmd'
  | 'agents-skill'
  | 'workbuddy-skill'
  | 'codex-skill'
  | 'agy-skill'
  | 'hub';

const SOURCE_TABS: Array<{ id: SkillSourceFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'hub', label: 'Skills Hub 广场' },
  { id: 'claude-cmd', label: 'Claude Code' },
  { id: 'agents-skill', label: 'Agents 通用' },
  { id: 'workbuddy-skill', label: 'WorkBuddy' },
  { id: 'codex-skill', label: 'Codex' },
  { id: 'agy-skill', label: 'Antigravity' },
  { id: 'workspace-skill', label: '工作区' },
  { id: 'app-custom', label: 'App 自定义' },
  { id: 'app-builtin', label: 'App 内置' },
];

const HUB_ROLE_FILTERS: Array<{ id: AgentRolePreset | ''; label: string }> = [
  { id: '', label: '全部岗位' },
  { id: 'commander', label: '总指挥' },
  { id: 'frontend', label: '前端开发' },
  { id: 'backend', label: '后端开发' },
  { id: 'qa', label: '独立测试 QA' },
  { id: 'reviewer', label: '验收合规' },
  { id: 'ops', label: '运营与内容' },
  { id: 'architect', label: '架构师' },
];

function formatStars(stars: number): string {
  if (!Number.isFinite(stars) || stars <= 0) return 'NEW';
  if (stars >= 1000) return `${(stars / 1000).toFixed(1)}k`;
  return String(stars);
}

function sourceBadgeLabel(source: NativeSkillItem['source']): string {
  switch (source) {
    case 'app-builtin':
      return 'App 内置';
    case 'app-custom':
      return 'App 自定义';
    case 'workspace-skill':
      return '工作区';
    case 'claude-cmd':
      return 'Claude Code';
    case 'agents-skill':
      return 'Agents 通用';
    case 'workbuddy-skill':
      return 'WorkBuddy';
    case 'codex-skill':
      return 'Codex';
    case 'agy-skill':
      return 'Antigravity';
    case 'workflow':
      return '工作流';
    default:
      return '技能';
  }
}

export class SkillsView {
  readonly root: HTMLElement;
  private workspaceId = '';
  private skills: NativeSkillItem[] = [];
  private nativeOnlySkills: NativeSkillItem[] = [];
  private skillsDir = '';
  private filterSource: SkillSourceFilter = 'all';
  private filterCategory = 'all';
  private searchQuery = '';
  private daemonTotal = 0;
  private daemonPageOffset = 0;
  private readonly daemonPageLimit = 80;
  private daemonHasMore = false;
  private daemonSources: Array<{ source: string; label: string; count: number }> = [];
  private daemonCategories: Array<{ category: string; count: number }> = [];
  private searchDebounceTimer: number | null = null;
  private selectedId = '';
  private editingMode: 'view' | 'create' | 'edit' = 'view';
  private loading = false;
  private saving = false;

  // Skills Hub state
  private hubItems: SkillsHubItem[] = [];
  private hubLoading = false;
  private hubLoadedOnce = false;
  private hubRoleFilter: AgentRolePreset | '' = '';
  private hubQuery = '';
  private hubSourceSummary = '';
  private installingHubSlug = '';

  // Draft form state
  private draftName = '';
  private draftSlug = '';
  private draftDesc = '';
  private draftArgHint = '';
  private draftPrompt = '';
  private draftOriginalPath = '';

  constructor(
    private readonly api: AgentApiClient,
    private readonly store: AppStore,
    private readonly onUseSkillInChat: (cmd: string) => void,
    private readonly onSkillsChanged: (skills: NativeSkillItem[]) => void
  ) {
    this.root = el('div', { className: 'view-page skills-page' });
    this.render();
  }

  async setWorkspace(workspaceId: string): Promise<void> {
    this.workspaceId = workspaceId;
    await this.refresh();
  }

  async refresh(forceRefresh = false): Promise<void> {
    this.loading = true;
    this.render();
    try {
      const wsBase = this.store.getActiveWorkspace()?.basePath || '';
      const merged: NativeSkillItem[] = [];
      const seenPath = new Set<string>();
      const seenId = new Set<string>();

      if (isNativeMacApp()) {
        const res = await nativeListSkills(wsBase);
        if (res) {
          this.skillsDir = res.skillsDir || '';
          this.nativeOnlySkills = res.skills.filter(
            (s) => s.source === 'app-builtin' || s.source === 'app-custom'
          );
        }
      }

      const wantNative =
        this.filterSource === 'all' ||
        this.filterSource === 'app-builtin' ||
        this.filterSource === 'app-custom';
      if (wantNative) {
        const q = this.searchQuery.trim().toLowerCase();
        for (const s of this.nativeOnlySkills) {
          if (this.filterSource !== 'all' && s.source !== this.filterSource) continue;
          if (q && !`${s.name} ${s.cmd} ${s.description}`.toLowerCase().includes(q)) continue;
          seenId.add(s.id);
          if (s.path) seenPath.add(s.path);
          merged.push(s);
        }
      }

      if (
        this.workspaceId &&
        this.filterSource !== 'app-builtin' &&
        this.filterSource !== 'app-custom' &&
        this.filterSource !== 'hub'
      ) {
        const res = await this.api.listSkills(this.workspaceId, {
          q: this.searchQuery.trim() || undefined,
          source: this.filterSource !== 'all' ? this.filterSource : undefined,
          category: this.filterCategory !== 'all' ? this.filterCategory : undefined,
          limit: this.daemonPageLimit,
          offset: this.daemonPageOffset,
          refresh: forceRefresh,
        });
        this.daemonTotal = res.total ?? (res.skills?.length || 0);
        this.daemonHasMore = Boolean(res.hasMore);
        this.daemonSources = res.sources || [];
        this.daemonCategories = res.categories || [];
        for (const s of res.skills || []) {
          if ((s.path && seenPath.has(s.path)) || seenId.has(s.id)) continue;
          seenId.add(s.id);
          if (s.path) seenPath.add(s.path);
          merged.push({
            ...s,
            enabled: true,
            editable: s.source === 'claude-cmd' || s.source === 'workspace-skill',
            deletable: false,
          });
        }
      }

      this.skills = merged;
      if (!this.selectedId && this.skills.length > 0) {
        this.selectedId = this.skills[0].id;
      } else if (this.selectedId && !this.skills.some((s) => s.id === this.selectedId)) {
        this.selectedId = this.skills[0]?.id || '';
      }
      this.onSkillsChanged(this.skills);
    } catch (err) {
      this.store.pushToast('warn', '加载技能库失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private async loadHubSkills(refresh = false): Promise<void> {
    if (!this.workspaceId) return;
    this.hubLoading = true;
    this.render();
    try {
      const res = await this.api.recommendSkillsHub(this.workspaceId, {
        rolePreset: this.hubRoleFilter || undefined,
        query: this.hubQuery.trim() || undefined,
        limit: 18,
        refresh,
      });
      this.hubItems = res.items || [];
      this.hubSourceSummary = res.sourceSummary || 'skills.sh + GitHub 高星技能仓库';
      this.hubLoadedOnce = true;
    } catch (err) {
      this.store.pushToast(
        'warn',
        '加载 Skills Hub 失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.hubLoading = false;
      this.render();
    }
  }

  private async handleInstallHubSkill(item: SkillsHubItem): Promise<void> {
    if (!this.workspaceId || this.installingHubSlug) return;
    this.installingHubSlug = item.slug;
    this.render();
    try {
      const res = await this.api.installSkillFromHub(this.workspaceId, {
        itemId: item.id,
        slug: item.slug,
        name: item.name,
        repo: item.repo,
        repoUrl: item.repoUrl,
        rawSkillUrl: item.rawSkillUrl,
        description: item.description,
      });
      item.installed = true;
      this.store.pushToast(
        'success',
        `已安装高星技能 ${res.skillCommand}`,
        `已写入 ${res.path}，可在对话 / 菜单与多 Agent 角色中直接调用`
      );
      await this.refresh();
    } catch (err) {
      this.store.pushToast(
        'error',
        '安装技能失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.installingHubSlug = '';
      this.render();
    }
  }

  private renderHubStage(): HTMLElement {
    const rolePills = el(
      'div',
      { className: 'skills-hub-role-row' },
      ...HUB_ROLE_FILTERS.map((r) =>
        el('button', {
          className: `glass-chip${this.hubRoleFilter === r.id ? ' is-active' : ''}`,
          text: r.label,
          attrs: { type: 'button' },
          on: {
            click: () => {
              this.hubRoleFilter = r.id;
              void this.loadHubSkills(false);
            },
          },
        })
      ),
      el(
        'button',
        {
          className: 'btn btn-ghost btn-xs',
          attrs: { type: 'button', disabled: this.hubLoading },
          title: '实时刷新 GitHub / skills.sh 在线高星榜单',
          on: { click: () => void this.loadHubSkills(true) },
        },
        svgIcon('refresh', 12),
        el('span', { text: this.hubLoading ? '同步高星中...' : '刷新在线 Star' })
      )
    );

    const hubSearch = el('input', {
      className: 'text-input input-sm skills-search-input',
      attrs: {
        type: 'search',
        value: this.hubQuery,
        placeholder: '按任务或领域搜高星技能（如 React / 安全 / 文档 / 自动化）...',
      },
      on: {
        keydown: (ev) => {
          if (ev.key === 'Enter') {
            ev.preventDefault();
            this.hubQuery = (ev.target as HTMLInputElement).value;
            void this.loadHubSkills(true);
          }
        },
        input: (ev) => {
          this.hubQuery = (ev.target as HTMLInputElement).value;
        },
      },
    });

    const cards =
      this.hubLoading && this.hubItems.length === 0
        ? [el('div', { className: 'empty-hint', text: '正在连接 skills.sh 与 GitHub 聚合高星技能仓库...' })]
        : this.hubItems.length === 0
        ? [el('div', { className: 'empty-hint', text: '暂无匹配的开源技能，试试换个关键词或点击「刷新在线 Star」。' })]
        : this.hubItems.map((item) => {
            const installing = this.installingHubSlug === item.slug;
            return el(
              'div',
              { className: 'glass-card skills-hub-card' },
              el(
                'div',
                { className: 'skills-hub-card-head' },
                el(
                  'div',
                  { className: 'inline-row' },
                  el('strong', { className: 'skills-hub-name', text: item.name }),
                  el('code', { className: 'skills-cmd-code', text: `/${item.slug}` })
                ),
                el(
                  'div',
                  { className: 'inline-row' },
                  el('span', { className: 'pill skills-star-pill', text: `Star ${formatStars(item.stars)}` }),
                  el('span', { className: 'pill pill-subtle', text: item.source })
                )
              ),
              el('div', { className: 'skills-hub-desc', text: item.description }),
              item.matchReason
                ? el('div', { className: 'skills-hub-reason', text: item.matchReason })
                : null,
              el(
                'div',
                { className: 'skills-hub-repo-line' },
                el('span', { className: 'muted-xs', text: `仓库：${item.repo}` }),
                el(
                  'div',
                  { className: 'inline-row' },
                  el(
                    'button',
                    {
                      className: 'btn btn-ghost btn-xs',
                      attrs: { type: 'button' },
                      title: `在浏览器打开 ${item.repoUrl}`,
                      on: { click: () => nativeOpenExternal(item.hubUrl || item.repoUrl) },
                    },
                    svgIcon('externalLink', 12),
                    el('span', { text: '查看原仓库详情' })
                  ),
                  el(
                    'button',
                    {
                      className: `btn ${item.installed ? 'btn-secondary' : 'btn-primary'} btn-xs`,
                      attrs: { type: 'button', disabled: installing || item.installed },
                      on: { click: () => void this.handleInstallHubSkill(item) },
                    },
                    svgIcon(item.installed ? 'check' : 'download', 12),
                    el('span', { text: item.installed ? '已安装' : installing ? '安装中...' : '一键安装' })
                  )
                )
              )
            );
          });

    return el(
      'div',
      { className: 'skills-hub-stage' },
      el(
        'div',
        { className: 'skills-hub-toolbar' },
        rolePills,
        el(
          'div',
          { className: 'inline-row' },
          hubSearch,
          el(
            'button',
            {
              className: 'btn btn-secondary btn-sm',
              attrs: { type: 'button' },
              on: { click: () => void this.loadHubSkills(true) },
            },
            svgIcon('search', 13),
            el('span', { text: '全网搜高星' })
          )
        )
      ),
      this.hubSourceSummary
        ? el('div', { className: 'muted-xs', text: `数据来源：${this.hubSourceSummary}（点击「查看原仓库详情」可直达 GitHub / skills.sh 原地址查看效果）` })
        : null,
      el('div', { className: 'skills-hub-grid' }, ...cards)
    );
  }

  private getSelectedSkill(): NativeSkillItem | null {
    return this.skills.find((s) => s.id === this.selectedId) || null;
  }

  private beginCreate(cloneFrom?: NativeSkillItem): void {
    this.editingMode = 'create';
    this.draftOriginalPath = '';
    if (cloneFrom) {
      this.draftName = `${cloneFrom.name}（自定义）`;
      this.draftSlug = `${cloneFrom.cmd.replace(/^\/+/, '')}-custom`;
      this.draftDesc = cloneFrom.description;
      this.draftArgHint = cloneFrom.argumentHint || '[参数]';
      this.draftPrompt = cloneFrom.prompt;
    } else {
      this.draftName = '';
      this.draftSlug = '';
      this.draftDesc = '';
      this.draftArgHint = '[补充要求或主题]';
      this.draftPrompt =
        '请围绕以下输入执行专项分析，按结构化 Markdown 输出结论与可执行行动项：\n\n$ARGUMENTS';
    }
    this.render();
  }

  private beginEdit(skill: NativeSkillItem): void {
    this.editingMode = 'edit';
    this.draftName = skill.name;
    this.draftSlug = skill.cmd.replace(/^\/+/, '');
    this.draftDesc = skill.description;
    this.draftArgHint = skill.argumentHint || '';
    this.draftPrompt = skill.prompt;
    this.draftOriginalPath = skill.path;
    this.render();
  }

  private async handleSave(): Promise<void> {
    const cleanName = this.draftName.trim();
    if (!cleanName) {
      this.store.pushToast('warn', '请填写技能名称', '例如：周报生成器、架构评审');
      return;
    }
    this.saving = true;
    this.render();
    try {
      const wsBase = this.store.getActiveWorkspace()?.basePath || '';
      if (isNativeMacApp()) {
        const res = await nativeSaveSkill({
          name: cleanName,
          slug: this.draftSlug.trim() || undefined,
          description: this.draftDesc.trim() || undefined,
          argumentHint: this.draftArgHint.trim() || undefined,
          prompt: this.draftPrompt.trim() || undefined,
          originalPath: this.editingMode === 'edit' ? this.draftOriginalPath : undefined,
          workspaceBasePath: wsBase,
        });
        if (!res || !res.ok) {
          throw new Error(res?.error || '保存技能失败');
        }
        if (Array.isArray(res.skills)) {
          this.skills = res.skills;
          this.onSkillsChanged(this.skills);
        }
        if (res.skill?.id) {
          this.selectedId = res.skill.id;
        }
        this.editingMode = 'view';
        this.store.pushToast('success', `技能 ${res.cmd || ''} 已保存到 App 本地`, res.path || '');
      } else if (this.workspaceId) {
        const res = await this.api.createSkill(this.workspaceId, {
          name: cleanName,
          description: this.draftDesc.trim() || undefined,
          argumentHint: this.draftArgHint.trim() || undefined,
          prompt: this.draftPrompt.trim() || undefined,
        });
        this.editingMode = 'view';
        this.store.pushToast('success', `技能 ${res.cmd} 已创建`, res.path);
        await this.refresh();
      }
    } catch (err) {
      this.store.pushToast('error', '保存失败', err instanceof Error ? err.message : String(err));
    } finally {
      this.saving = false;
      this.render();
    }
  }

  private async handleDelete(skill: NativeSkillItem): Promise<void> {
    if (!skill.deletable || !isNativeMacApp()) return;
    const wsBase = this.store.getActiveWorkspace()?.basePath || '';
    const res = await nativeDeleteSkill(skill.path, skill.id, wsBase);
    if (!res || !res.ok) {
      this.store.pushToast('error', '删除失败', res?.error || '无法删除该技能');
      return;
    }
    this.skills = res.skills || this.skills.filter((s) => s.id !== skill.id);
    if (this.selectedId === skill.id) {
      this.selectedId = this.skills[0]?.id || '';
    }
    this.editingMode = 'view';
    this.onSkillsChanged(this.skills);
    this.store.pushToast('info', '已删除自定义技能', skill.cmd);
    this.render();
  }

  private async handleToggle(skill: NativeSkillItem): Promise<void> {
    const nextEnabled = !skill.enabled;
    skill.enabled = nextEnabled;
    if (isNativeMacApp()) {
      await nativeToggleSkill(skill.id, nextEnabled);
    }
    this.onSkillsChanged(this.skills);
    this.store.pushToast('info', nextEnabled ? `已启用 ${skill.cmd}` : `已停用 ${skill.cmd}`, skill.name, 1800);
    this.render();
  }

  private async handleImport(): Promise<void> {
    if (!isNativeMacApp()) {
      this.store.pushToast('info', '仅原生 macOS App 支持访达导入', '请使用 VeloSwarm.app');
      return;
    }
    const wsBase = this.store.getActiveWorkspace()?.basePath || '';
    const res = await nativeImportSkill(wsBase);
    if (!res || res.cancelled) return;
    if (!res.ok) {
      this.store.pushToast('error', '导入技能失败', res.error || '未知错误');
      return;
    }
    if (Array.isArray(res.skills)) {
      this.skills = res.skills;
      this.onSkillsChanged(this.skills);
    }
    if (res.skill?.id) {
      this.selectedId = res.skill.id;
    }
    this.editingMode = 'view';
    this.store.pushToast('success', `已导入技能 ${res.cmd || ''}`, '已复制到 App 本地技能库，不依赖 127.0.0.1');
    this.render();
  }

  private getFilteredSkills(): NativeSkillItem[] {
    const q = this.searchQuery.trim().toLowerCase();
    return this.skills.filter((s) => {
      if (this.filterSource !== 'all' && s.source !== this.filterSource) return false;
      if (!q) return true;
      return (
        s.cmd.toLowerCase().includes(q) ||
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q)
      );
    });
  }

  private renderDetailPane(): HTMLElement {
    if (this.editingMode === 'create' || this.editingMode === 'edit') {
      const nameInput = el('input', {
        className: 'text-input',
        attrs: { type: 'text', value: this.draftName, placeholder: '例如：架构评审 / 周报生成' },
        on: {
          input: (ev) => {
            this.draftName = (ev.target as HTMLInputElement).value;
          },
        },
      });
      const slugInput = el('input', {
        className: 'text-input',
        attrs: {
          type: 'text',
          value: this.draftSlug,
          placeholder: '自动生成，例如 weekly-report（调用时为 /weekly-report）',
        },
        on: {
          input: (ev) => {
            this.draftSlug = (ev.target as HTMLInputElement).value;
          },
        },
      });
      const descInput = el('input', {
        className: 'text-input',
        attrs: { type: 'text', value: this.draftDesc, placeholder: '一句话说明该技能做什么' },
        on: {
          input: (ev) => {
            this.draftDesc = (ev.target as HTMLInputElement).value;
          },
        },
      });
      const argInput = el('input', {
        className: 'text-input',
        attrs: { type: 'text', value: this.draftArgHint, placeholder: '例如：<主题或文件路径>' },
        on: {
          input: (ev) => {
            this.draftArgHint = (ev.target as HTMLInputElement).value;
          },
        },
      });
      const promptInput = el('textarea', {
        className: 'text-input skills-prompt-textarea',
        attrs: { rows: 12, placeholder: '编写技能 Markdown 指令正文，使用 $ARGUMENTS 接收用户输入参数...' },
        on: {
          input: (ev) => {
            this.draftPrompt = (ev.target as HTMLTextAreaElement).value;
          },
        },
      });
      promptInput.value = this.draftPrompt;

      return el(
        'div',
        { className: 'glass-card skills-detail-card' },
        el(
          'div',
          { className: 'card-head' },
          el('h3', { text: this.editingMode === 'create' ? '新建 App 本地技能' : '编辑本地技能' }),
          el(
            'button',
            {
              className: 'btn btn-ghost btn-sm',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.editingMode = 'view';
                  this.render();
                },
              },
            },
            el('span', { text: '取消' })
          )
        ),
        el('p', {
          className: 'muted-xs',
          text: '直接保存在 macOS App 本地 Application Support 技能目录，离线与零 127.0.0.1 环境下均可立即呼出。',
        }),
        el(
          'div',
          { className: 'skills-form-grid' },
          el('label', { className: 'form-field' }, el('span', { text: '技能名称' }), nameInput),
          el('label', { className: 'form-field' }, el('span', { text: '斜杠标识 (cmd)' }), slugInput),
          el('label', { className: 'form-field' }, el('span', { text: '简介说明' }), descInput),
          el('label', { className: 'form-field' }, el('span', { text: '参数提示 (argument-hint)' }), argInput)
        ),
        el(
          'label',
          { className: 'form-field' },
          el('span', { text: '技能提示词指令（支持 $ARGUMENTS 自动替换参数）' }),
          promptInput
        ),
        el(
          'div',
          { className: 'card-actions' },
          el(
            'button',
            {
              className: 'btn btn-primary btn-sm',
              attrs: { type: 'button', disabled: this.saving },
              on: { click: () => void this.handleSave() },
            },
            svgIcon('check', 13),
            el('span', { text: this.saving ? '保存中...' : '保存到 App 技能库' })
          )
        )
      );
    }

    const skill = this.getSelectedSkill();
    if (!skill) {
      return el(
        'div',
        { className: 'glass-card skills-detail-card skills-empty-detail' },
        svgIcon('spark', 28),
        el('h3', { text: '选择一个技能查看详情' }),
        el('p', {
          className: 'muted-xs',
          text: '所有内置与自定义技能均直接打包并运行在 VeloSwarm.app 内部，完全不依赖 127.0.0.1。',
        })
      );
    }

    return el(
      'div',
      { className: 'glass-card skills-detail-card' },
      el(
        'div',
        { className: 'skills-detail-head' },
        el(
          'div',
          { className: 'skills-detail-title-col' },
          el(
            'div',
            { className: 'inline-row' },
            el('span', { className: `assist-badge badge-${skill.source === 'app-builtin' ? 'mode' : 'skill'}`, text: sourceBadgeLabel(skill.source) }),
            el('code', { className: 'skills-cmd-code', text: skill.cmd }),
            skill.argumentHint ? el('span', { className: 'assist-arg-hint', text: skill.argumentHint }) : null
          ),
          el('h3', { className: 'skills-detail-name', text: skill.name }),
          el('p', { className: 'muted-xs', text: skill.description })
        ),
        el(
          'label',
          { className: 'checkbox-pill', title: '控制该技能是否在 / 斜杠菜单中显示' },
          el('input', {
            attrs: { type: 'checkbox', checked: skill.enabled },
            on: { change: () => void this.handleToggle(skill) },
          }),
          el('span', { text: skill.enabled ? '已启用' : '已停用' })
        )
      ),
      el(
        'div',
        { className: 'skills-detail-actions' },
        el(
          'button',
          {
            className: 'btn btn-primary btn-sm',
            attrs: { type: 'button' },
            on: { click: () => this.onUseSkillInChat(skill.cmd) },
          },
          svgIcon('slash', 13),
          el('span', { text: `在对话中调用 ${skill.cmd}` })
        ),
        skill.editable
          ? el(
              'button',
              {
                className: 'btn btn-secondary btn-sm',
                attrs: { type: 'button' },
                on: { click: () => this.beginEdit(skill) },
              },
              svgIcon('edit', 13),
              el('span', { text: '编辑提示词' })
            )
          : el(
              'button',
              {
                className: 'btn btn-secondary btn-sm',
                attrs: { type: 'button' },
                on: { click: () => this.beginCreate(skill) },
              },
              svgIcon('copy', 13),
              el('span', { text: '复制为 App 自定义技能' })
            ),
        isNativeMacApp() && skill.path
          ? el(
              'button',
              {
                className: 'btn btn-ghost btn-sm',
                attrs: { type: 'button' },
                on: { click: () => nativeRevealInFinder(skill.path) },
              },
              svgIcon('externalLink', 13),
              el('span', { text: '在访达中显示' })
            )
          : null,
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button' },
            on: {
              click: async () => {
                const ok = (await nativeCopyText(skill.prompt)) || (await copyToClipboard(skill.prompt));
                if (ok) this.store.pushToast('success', '已复制技能指令正文', skill.cmd);
              },
            },
          },
          svgIcon('copy', 13),
          el('span', { text: '复制原文' })
        ),
        skill.deletable
          ? el(
              'button',
              {
                className: 'btn btn-ghost btn-sm is-danger-text',
                attrs: { type: 'button' },
                on: { click: () => void this.handleDelete(skill) },
              },
              svgIcon('trash', 13),
              el('span', { text: '删除' })
            )
          : null
      ),
      el('div', { className: 'skills-path-pill', title: skill.path, text: `本地文件：${skill.path}` }),
      el('div', { className: 'skills-prompt-preview md-content' }, renderMarkdown(skill.prompt))
    );
  }

  private render(): void {
    const filtered = this.getFilteredSkills();
    const enabledCount = this.skills.filter((s) => s.enabled).length;

    const searchInput = el('input', {
      className: 'text-input input-sm skills-search-input',
      attrs: { type: 'search', value: this.searchQuery, placeholder: '搜索本机 2,000+ 技能名称、分类、/命令或描述...' },
      on: {
        input: (ev) => {
          this.searchQuery = (ev.target as HTMLInputElement).value;
          this.daemonPageOffset = 0;
          if (this.searchDebounceTimer !== null) window.clearTimeout(this.searchDebounceTimer);
          this.searchDebounceTimer = window.setTimeout(() => {
            this.searchDebounceTimer = null;
            void this.refresh(false);
          }, 220);
        },
      },
    });

    const totalIndexed =
      this.nativeOnlySkills.length +
      this.daemonSources.reduce((acc, item) => acc + item.count, 0);

    const header = el(
      'div',
      { className: 'page-header skills-page-header' },
      el(
        'div',
        {},
        el(
          'div',
          { className: 'inline-row' },
          el('h2', { text: '本机全量技能中心' }),
          el('span', { className: 'mini-badge is-accent', text: `已索引 ${Math.max(totalIndexed, this.skills.length)} 项` }),
          el('span', { className: 'mini-badge', text: `当前页 ${enabledCount} / ${this.skills.length}` })
        ),
        el('p', {
          className: 'page-subtitle',
          text: '已自动递归索引 Claude Code (~/.claude/skills)、Agents 通用、WorkBuddy、Codex、Antigravity 与工作区全部技能；支持分页毫秒检索与画布右键热装备。',
        })
      ),
      el(
        'div',
        { className: 'inline-row' },
        el(
          'button',
          {
            className: 'btn btn-primary btn-sm',
            attrs: { type: 'button' },
            on: { click: () => this.beginCreate() },
          },
          svgIcon('plus', 13),
          el('span', { text: '新建技能' })
        ),
        isNativeMacApp()
          ? el(
              'button',
              {
                className: 'btn btn-secondary btn-sm',
                attrs: { type: 'button' },
                on: { click: () => void this.handleImport() },
              },
              svgIcon('download', 13),
              el('span', { text: '从访达导入' })
            )
          : null,
        isNativeMacApp()
          ? el(
              'button',
              {
                className: 'btn btn-ghost btn-sm',
                attrs: { type: 'button', title: '在访达中打开 App 本地技能目录' },
                on: { click: () => nativeOpenSkillsFolder() },
              },
              svgIcon('folder', 13),
              el('span', { text: '技能目录' })
            )
          : null,
        el(
          'button',
          {
            className: 'btn btn-ghost btn-icon-xs',
            attrs: { type: 'button', title: '重新扫描本地技能' },
            on: { click: () => void this.refresh(true) },
          },
          svgIcon('refresh', 14)
        )
      )
    );

    const sourceCountMap = new Map<string, number>();
    for (const sc of this.daemonSources) sourceCountMap.set(sc.source, sc.count);
    sourceCountMap.set(
      'app-builtin',
      this.nativeOnlySkills.filter((s) => s.source === 'app-builtin').length
    );
    sourceCountMap.set(
      'app-custom',
      this.nativeOnlySkills.filter((s) => s.source === 'app-custom').length
    );

    const catSelect =
      this.filterSource !== 'hub' && this.daemonCategories.length > 1
        ? el(
            'select',
            {
              className: 'select-input input-xs',
              on: {
                change: (ev) => {
                  this.filterCategory = (ev.target as HTMLSelectElement).value;
                  this.daemonPageOffset = 0;
                  void this.refresh(false);
                },
              },
            },
            el('option', {
              text: `全部分类 (${this.daemonCategories.length})`,
              attrs: { value: 'all', selected: this.filterCategory === 'all' },
            }),
            ...this.daemonCategories.map((c) =>
              el('option', {
                text: `${c.category} (${c.count})`,
                attrs: { value: c.category, selected: this.filterCategory === c.category },
              })
            )
          )
        : null;

    const filterRow = el(
      'div',
      { className: 'skills-filter-bar' },
      el(
        'div',
        { className: 'assist-cat-tabs' },
        ...SOURCE_TABS.map((t) => {
          const count =
            t.id === 'all'
              ? Math.max(totalIndexed, this.skills.length)
              : t.id === 'hub'
              ? this.hubItems.length
              : sourceCountMap.get(t.id) ?? 0;
          return el(
            'button',
            {
              className: `assist-cat-tab${this.filterSource === t.id ? ' is-active' : ''}`,
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.filterSource = t.id;
                  this.filterCategory = 'all';
                  this.daemonPageOffset = 0;
                  if (t.id === 'hub' && !this.hubLoadedOnce) {
                    void this.loadHubSkills(false);
                  } else if (t.id === 'hub') {
                    this.render();
                  } else {
                    void this.refresh(false);
                  }
                },
              },
            },
            el('span', { text: t.id === 'hub' && count === 0 ? t.label : `${t.label} (${count})` })
          );
        })
      ),
      this.filterSource === 'hub'
        ? null
        : el('div', { className: 'inline-row' }, catSelect, searchInput)
    );

    const pagerBar =
      this.filterSource !== 'hub' &&
      (this.daemonPageOffset > 0 || this.daemonHasMore)
        ? el(
            'div',
            { className: 'skills-pager-bar' },
            el('span', {
              className: 'muted-xs',
              text: `显示第 ${this.daemonPageOffset + 1} - ${Math.min(
                this.daemonTotal,
                this.daemonPageOffset + this.daemonPageLimit
              )} 项（共匹配 ${this.daemonTotal} 项）`,
            }),
            el(
              'div',
              { className: 'inline-row' },
              el('button', {
                className: 'btn btn-ghost btn-xs',
                text: '上一页',
                attrs: { type: 'button', disabled: this.daemonPageOffset <= 0 },
                on: {
                  click: () => {
                    this.daemonPageOffset = Math.max(0, this.daemonPageOffset - this.daemonPageLimit);
                    void this.refresh(false);
                  },
                },
              }),
              el('button', {
                className: 'btn btn-ghost btn-xs',
                text: '下一页',
                attrs: { type: 'button', disabled: !this.daemonHasMore },
                on: {
                  click: () => {
                    this.daemonPageOffset += this.daemonPageLimit;
                    void this.refresh(false);
                  },
                },
              })
            )
          )
        : null;

    if (this.filterSource === 'hub') {
      replaceContent(this.root, header, filterRow, this.renderHubStage());
      return;
    }

    const listEl = el(
      'div',
      { className: 'skills-list-col' },
      ...(this.loading && this.skills.length === 0
        ? [el('div', { className: 'empty-hint', text: '正在直接读取 App 本地技能库...' })]
        : filtered.length === 0
        ? [el('div', { className: 'empty-hint', text: '没有匹配的本地技能，点击右上角「新建技能」或「从访达导入」。' })]
        : filtered.map((s) =>
            el(
              'button',
              {
                className: `skill-list-card${s.id === this.selectedId && this.editingMode === 'view' ? ' is-active' : ''}${!s.enabled ? ' is-disabled' : ''}`,
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    this.selectedId = s.id;
                    this.editingMode = 'view';
                    this.render();
                  },
                },
              },
              el(
                'div',
                { className: 'skill-card-top' },
                el('strong', { text: s.cmd }),
                el('span', { className: `assist-badge badge-${s.source === 'app-builtin' ? 'mode' : 'skill'}`, text: sourceBadgeLabel(s.source) })
              ),
              el('div', { className: 'skill-card-name', text: s.name }),
              el('div', { className: 'skill-card-desc', text: s.description })
            )
          ))
    );

    replaceContent(
      this.root,
      header,
      filterRow,
      pagerBar,
      el('div', { className: 'skills-split-layout' }, listEl, this.renderDetailPane())
    );
  }
}
