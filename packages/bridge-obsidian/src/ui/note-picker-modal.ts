import { FuzzySuggestModal, type App, type TFile } from 'obsidian';
import { isAttachableTextFile, type PrivacyGuard } from '@synapse/agent-core';

export class NotePickerModal extends FuzzySuggestModal<TFile> {
  constructor(
    app: App,
    placeholder: string,
    private readonly privacy: PrivacyGuard,
    private readonly onChoose: (file: TFile) => void
  ) {
    super(app);
    this.setPlaceholder(placeholder || 'Select a Markdown note...');
  }

  getItems(): TFile[] {
    const all =
      typeof this.app.vault.getFiles === 'function'
        ? this.app.vault.getFiles()
        : this.app.vault.getMarkdownFiles();
    return all.filter((f) => isAttachableTextFile(f) && !this.privacy.isFileBlocked(f));
  }

  getItemText(file: TFile): string {
    return file.path;
  }

  onChooseItem(file: TFile): void {
    this.onChoose(file);
  }
}
