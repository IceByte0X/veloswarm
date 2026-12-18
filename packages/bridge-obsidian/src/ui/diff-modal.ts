import { Modal, type App } from 'obsidian';
import { computeLineDiff } from '@synapse/agent-core';
import type { DiffLine } from '@synapse/shared-protocol';
import type SynapseBridgePlugin from '../main';

export interface DiffReviewModalOptions {
  targetLabel: string;
  oldText: string;
  newText: string;
  onApply: () => Promise<void> | void;
}

export class DiffReviewModal extends Modal {
  constructor(
    app: App,
    private readonly plugin: SynapseBridgePlugin,
    public readonly opts: DiffReviewModalOptions
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass('ag-diff-modal');

    const diff = computeLineDiff(this.opts.oldText, this.opts.newText);
    const added = diff.filter((d) => d.type === 'add').length;
    const removed = diff.filter((d) => d.type === 'del').length;

    const head = contentEl.createDiv({ cls: 'ag-diff-header' });
    head.createEl('h3', { cls: 'ag-diff-title', text: this.plugin.t('diff_modal_title') });
    const stats = head.createDiv({ cls: 'ag-diff-stats' });
    stats.createSpan({ cls: 'ag-diff-add-stat', text: `+${added}` });
    stats.createSpan({ cls: 'ag-diff-del-stat', text: `-${removed}` });

    contentEl.createDiv({ cls: 'ag-diff-target', text: this.opts.targetLabel || 'Active Note' });

    const viewer = contentEl.createDiv({ cls: 'ag-diff-viewer' });
    if (added === 0 && removed === 0) {
      viewer.createDiv({ cls: 'ag-empty-hint', text: this.plugin.t('diff_no_change') });
    } else {
      let ctxRun: DiffLine[] = [];
      const flushCtx = () => {
        if (ctxRun.length <= 6) {
          ctxRun.forEach((line) => this.renderDiffLine(viewer, line));
        } else {
          ctxRun.slice(0, 2).forEach((line) => this.renderDiffLine(viewer, line));
          const sep = viewer.createDiv({ cls: 'ag-diff-line is-ctx is-sep' });
          sep.createSpan({ cls: 'ag-diff-ln', text: '' });
          sep.createSpan({ cls: 'ag-diff-ln', text: '' });
          sep.createSpan({ cls: 'ag-diff-sign', text: ' ' });
          sep.createSpan({
            cls: 'ag-diff-text',
            text: this.plugin.t('diff_unchanged_sep', { n: ctxRun.length - 4 }),
          });
          ctxRun.slice(-2).forEach((line) => this.renderDiffLine(viewer, line));
        }
        ctxRun = [];
      };

      for (const item of diff) {
        if (item.type === 'ctx') {
          ctxRun.push(item);
        } else {
          flushCtx();
          this.renderDiffLine(viewer, item);
        }
      }
      flushCtx();
    }

    const footer = contentEl.createDiv({ cls: 'ag-diff-footer' });
    const cancelBtn = footer.createEl('button', { text: this.plugin.t('diff_cancel') });
    cancelBtn.addEventListener('click', () => this.close());

    const applyBtn = footer.createEl('button', {
      cls: 'mod-cta',
      text: this.plugin.t('diff_confirm'),
    });
    applyBtn.disabled = added === 0 && removed === 0;
    applyBtn.addEventListener('click', async () => {
      await this.opts.onApply();
      this.close();
    });
  }

  private renderDiffLine(parent: HTMLElement, item: DiffLine): void {
    const row = parent.createDiv({ cls: `ag-diff-line is-${item.type}` });
    row.createSpan({
      cls: 'ag-diff-ln',
      text: item.oldLine ? String(item.oldLine) : '',
    });
    row.createSpan({
      cls: 'ag-diff-ln',
      text: item.newLine ? String(item.newLine) : '',
    });
    const sign = item.type === 'add' ? '+' : item.type === 'del' ? '-' : ' ';
    row.createSpan({ cls: 'ag-diff-sign', text: sign });
    row.createSpan({ cls: 'ag-diff-text', text: item.text || ' ' });
  }
}
