import { Modal, Notice, setIcon, type App } from 'obsidian';
import { formatClock, formatRelativeTime } from '@synapse/agent-core';
import type SynapseBridgePlugin from '../main';

export class TimeMachineModal extends Modal {
  constructor(app: App, private readonly plugin: SynapseBridgePlugin) {
    super(app);
  }

  onOpen(): void {
    this.render();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('ag-tm-modal');

    const head = contentEl.createDiv({ cls: 'ag-diff-header' });
    const titleWrap = head.createDiv({ cls: 'ag-section-title' });
    setIcon(titleWrap.createSpan(), 'history');
    titleWrap.createSpan({ text: this.plugin.t('tm_title') });

    const snapshots = this.plugin.timeMachine.listSnapshots();
    if (snapshots.length > 0) {
      const clearBtn = head.createEl('button', {
        cls: 'ag-pill-btn',
        text: this.plugin.t('tm_clear'),
      });
      clearBtn.addEventListener('click', () => {
        this.plugin.timeMachine.clearAll();
        this.render();
      });
    }

    contentEl.createEl('p', { cls: 'ag-section-desc', text: this.plugin.t('tm_desc') });

    const listEl = contentEl.createDiv({ cls: 'ag-tm-list' });
    if (snapshots.length === 0) {
      listEl.createDiv({ cls: 'ag-empty-hint', text: this.plugin.t('tm_empty') });
      return;
    }

    const lang = this.plugin.getResolvedLang();
    for (const snap of snapshots) {
      const card = listEl.createDiv({ cls: 'ag-tm-card' });
      const top = card.createDiv({ cls: 'ag-tm-card-head' });

      const meta = top.createDiv({ cls: 'ag-tm-meta' });
      meta.createDiv({ cls: 'ag-tm-label', text: snap.label });
      meta.createDiv({
        cls: 'ag-tm-time',
        text: `${formatClock(snap.timestamp)} (${formatRelativeTime(snap.timestamp, lang)})`,
      });

      const restoreBtn = top.createEl('button', { cls: 'ag-pill-btn is-primary' });
      setIcon(restoreBtn.createSpan(), 'rotate-ccw');
      restoreBtn.createSpan({ text: this.plugin.t('tm_restore') });
      restoreBtn.addEventListener('click', () => {
        const res = this.plugin.timeMachine.restoreSnapshot(snap.id);
        new Notice(
          this.plugin.t('tm_restored', {
            label: snap.label,
            n: res.restoredCount,
          })
        );
        this.close();
      });

      const filesWrap = card.createDiv({ cls: 'ag-tm-files' });
      for (const f of snap.files) {
        const prefix = f.status === 'created' ? '+' : f.status === 'deleted' ? '-' : '~';
        const tagCls =
          f.status === 'created' ? 'is-add' : f.status === 'deleted' ? 'is-del' : 'is-mod';
        filesWrap.createSpan({
          cls: `ag-tm-file-tag ${tagCls}`,
          text: `${prefix} ${f.path}`,
        });
      }
    }
  }
}
