import type { AgentApiClient } from './api-client';
import { el, replaceContent } from './dom';
import { svgIcon, type IconName } from './icons';
import {
  getPlatformFileManagerLabel,
  isNativeMacApp,
  nativeCreateProject,
  nativePickFolder,
  supportsLocalDesktopActions,
  type ProjectTemplateKind,
} from './native-bridge';
import type { AppStore } from './state';

interface TemplateSpec {
  id: ProjectTemplateKind;
  title: string;
  desc: string;
  icon: IconName;
  defaultGit: boolean;
}

const TEMPLATES: TemplateSpec[] = [
  {
    id: 'code-repo',
    title: '代码项目 / Git 仓库',
    desc: '生成 README.md、.gitignore、AGENTS.md，并默认初始化 Git 仓库',
    icon: 'terminal',
    defaultGit: true,
  },
  {
    id: 'knowledge-vault',
    title: '知识库 / 笔记工作区',
    desc: '生成收件箱、项目规划与置顶长期记忆模板，开箱适配双链与记忆编译',
    icon: 'brain',
    defaultGit: false,
  },
  {
    id: 'empty',
    title: '空白本地目录',
    desc: '仅创建干净文件夹，按需勾选 Git 初始化，完全自由组织结构',
    icon: 'folder',
    defaultGit: false,
  },
];

export class NewProjectModal {
  private overlayEl: HTMLElement | null = null;
  private projectName = '';
  private parentDir = '';
  private template: ProjectTemplateKind = 'code-repo';
  private initGit = true;
  private description = '';
  private creating = false;
  private errorMsg = '';

  constructor(
    private readonly api: AgentApiClient,
    private readonly store: AppStore,
    private readonly onCreated: (workspaceId: string) => Promise<void>
  ) {}

  open(): void {
    if (this.overlayEl) return;
    this.projectName = '';
    this.template = 'code-repo';
    this.initGit = true;
    this.description = '';
    this.creating = false;
    this.errorMsg = '';

    // Smartly default parent directory to the parent folder of the active workspace
    const activeBase = this.store.getActiveWorkspace()?.basePath || '';
    if (activeBase && activeBase.includes('/')) {
      const idx = activeBase.lastIndexOf('/');
      this.parentDir = idx > 0 ? activeBase.slice(0, idx) : activeBase;
    } else {
      this.parentDir = '';
    }

    this.overlayEl = el('div', {
      className: 'cmdk-overlay newproj-overlay',
      on: {
        click: (ev) => {
          if (ev.target === this.overlayEl && !this.creating) this.close();
        },
      },
    });
    document.body.appendChild(this.overlayEl);
    this.render();
    window.setTimeout(() => {
      const input = this.overlayEl?.querySelector<HTMLInputElement>('.newproj-name-input');
      input?.focus();
    }, 15);
  }

  close(): void {
    if (!this.overlayEl) return;
    this.overlayEl.remove();
    this.overlayEl = null;
  }

  private async handleCreate(): Promise<void> {
    const cleanName = this.projectName.trim();
    if (!cleanName) {
      this.errorMsg = '请输入项目或仓库名称（例如 my-agent-app 或 产品知识库）';
      this.render();
      return;
    }
    this.creating = true;
    this.errorMsg = '';
    this.render();

    try {
      let targetPath = '';
      let targetName = cleanName;
      let targetKind: 'vscode' | 'folder' = this.template === 'code-repo' || this.initGit ? 'vscode' : 'folder';
      let gitOk = false;

      if (isNativeMacApp()) {
        const created = await nativeCreateProject({
          parentDir: this.parentDir.trim(),
          name: cleanName,
          template: this.template,
          initGit: this.initGit,
          description: this.description.trim(),
        });
        if (!created || !created.ok || !created.path) {
          throw new Error(created?.error || '创建本地目录失败');
        }
        targetPath = created.path;
        targetName = created.name || cleanName;
        targetKind = created.kind || targetKind;
        gitOk = Boolean(created.gitInitialized);

        const reg = await this.api.registerWorkspace({
          basePath: targetPath,
          name: targetName,
          kind: targetKind,
        });
        this.close();
        await this.onCreated(reg.workspace.id);
        this.store.pushToast(
          'success',
          `已创建并切换至${gitOk ? ' Git 仓库' : '新工作区'}：${reg.workspace.name}`,
          reg.workspace.basePath
        );
      } else {
        const created = await this.api.createWorkspaceProject({
          parentDir: this.parentDir.trim(),
          name: cleanName,
          template: this.template,
          initGit: this.initGit,
          description: this.description.trim(),
        });
        this.close();
        await this.onCreated(created.workspace.id);
        this.store.pushToast(
          'success',
          `已创建并切换至${created.gitInitialized ? ' Git 仓库' : '新工作区'}：${created.workspace.name}`,
          created.path
        );
      }
    } catch (err) {
      this.errorMsg = err instanceof Error ? err.message : String(err);
      this.creating = false;
      this.render();
    }
  }

  private render(): void {
    if (!this.overlayEl) return;

    const previewPath = this.parentDir
      ? `${this.parentDir.replace(/\/+$/, '')}/${this.projectName.trim() || '<项目名>'}`
      : `~/Documents/${this.projectName.trim() || '<项目名>'}`;

    const nameInput = el('input', {
      className: 'text-input newproj-name-input',
      attrs: {
        type: 'text',
        value: this.projectName,
        placeholder: '例如：veloswarm-web / ai-research-vault',
        autocomplete: 'off',
      },
      on: {
        input: (ev) => {
          this.projectName = (ev.target as HTMLInputElement).value;
          const previewEl = this.overlayEl?.querySelector('.newproj-path-code');
          if (previewEl) {
            previewEl.textContent = this.parentDir
              ? `${this.parentDir.replace(/\/+$/, '')}/${this.projectName.trim() || '<项目名>'}`
              : `~/Documents/${this.projectName.trim() || '<项目名>'}`;
          }
        },
        keydown: (ev: KeyboardEvent) => {
          if (ev.key === 'Escape' && !this.creating) {
            ev.preventDefault();
            this.close();
          } else if (ev.key === 'Enter' && !ev.isComposing && !this.creating) {
            ev.preventDefault();
            void this.handleCreate();
          }
        },
      },
    });

    const parentInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        value: this.parentDir,
        placeholder: '留空默认创建到 ~/Documents',
      },
      on: {
        input: (ev) => {
          this.parentDir = (ev.target as HTMLInputElement).value;
          const previewEl = this.overlayEl?.querySelector('.newproj-path-code');
          if (previewEl) {
            previewEl.textContent = this.parentDir
              ? `${this.parentDir.replace(/\/+$/, '')}/${this.projectName.trim() || '<项目名>'}`
              : `~/Documents/${this.projectName.trim() || '<项目名>'}`;
          }
        },
      },
    });

    const descInput = el('input', {
      className: 'text-input',
      attrs: {
        type: 'text',
        value: this.description,
        placeholder: '可选：一句话描述项目目标（将写入 README.md 与 AGENTS.md）',
      },
      on: {
        input: (ev) => {
          this.description = (ev.target as HTMLInputElement).value;
        },
      },
    });

    const modal = el(
      'div',
      {
        className: 'glass-card newproj-modal',
        on: { click: (ev) => ev.stopPropagation() },
      },
      el(
        'div',
        { className: 'newproj-head' },
        el(
          'div',
          { className: 'inline-row' },
          svgIcon('workspace', 18),
          el('h3', { text: '新建本地项目 / Git 仓库' })
        ),
        el(
          'button',
          {
            className: 'btn btn-ghost btn-icon-xs',
            attrs: { type: 'button', title: '关闭 (Esc)' },
            on: { click: () => !this.creating && this.close() },
          },
          svgIcon('close', 14)
        )
      ),
      el(
        'div',
        { className: 'newproj-body' },
        el('label', { className: 'form-field' }, el('span', { text: '项目 / 仓库名称 *' }), nameInput),
        el(
          'label',
          { className: 'form-field' },
          el('span', { text: '存放位置（父目录）' }),
          el(
            'div',
            { className: 'inline-row' },
            parentInput,
            supportsLocalDesktopActions()
              ? el(
                  'button',
                  {
                    className: 'btn btn-secondary btn-sm',
                    attrs: { type: 'button' },
                    on: {
                      click: async () => {
                        const chosen = await nativePickFolder();
                        if (chosen) {
                          this.parentDir = chosen;
                          this.render();
                        }
                      },
                    },
                  },
                  svgIcon('folder', 13),
                  el('span', { text: `${getPlatformFileManagerLabel('zh-CN')}选择...` })
                )
              : null
          )
        ),
        el(
          'div',
          { className: 'newproj-path-preview' },
          el('span', { className: 'muted-xs', text: '将创建于：' }),
          el('code', { className: 'newproj-path-code', text: previewPath })
        ),
        el(
          'div',
          { className: 'form-field' },
          el('span', { text: '选择初始化模板' }),
          el(
            'div',
            { className: 'newproj-tpl-grid' },
            ...TEMPLATES.map((tpl) =>
              el(
                'button',
                {
                  className: `newproj-tpl-card${this.template === tpl.id ? ' is-selected' : ''}`,
                  attrs: { type: 'button' },
                  on: {
                    click: () => {
                      this.template = tpl.id;
                      this.initGit = tpl.defaultGit;
                      this.render();
                    },
                  },
                },
                el('div', { className: 'inline-row' }, svgIcon(tpl.icon, 15), el('strong', { text: tpl.title })),
                el('p', { className: 'muted-xs', text: tpl.desc })
              )
            )
          )
        ),
        el(
          'label',
          { className: 'checkbox-pill newproj-git-toggle' },
          el('input', {
            attrs: { type: 'checkbox', checked: this.initGit },
            on: {
              change: (ev) => {
                this.initGit = (ev.target as HTMLInputElement).checked;
              },
            },
          }),
          el('span', { text: '同时初始化 Git 仓库（git init -b main）' })
        ),
        el('label', { className: 'form-field' }, el('span', { text: '项目简介（可选）' }), descInput),
        this.errorMsg ? el('div', { className: 'newproj-error', text: this.errorMsg }) : null
      ),
      el(
        'div',
        { className: 'newproj-foot' },
        el(
          'button',
          {
            className: 'btn btn-ghost btn-sm',
            attrs: { type: 'button', disabled: this.creating },
            on: { click: () => this.close() },
          },
          el('span', { text: '取消' })
        ),
        el(
          'button',
          {
            className: 'btn btn-primary btn-sm',
            attrs: { type: 'button', disabled: this.creating },
            on: { click: () => void this.handleCreate() },
          },
          svgIcon('plus', 13),
          el('span', { text: this.creating ? '正在创建...' : '创建并切换进入' })
        )
      )
    );

    replaceContent(this.overlayEl, modal);
  }
}
