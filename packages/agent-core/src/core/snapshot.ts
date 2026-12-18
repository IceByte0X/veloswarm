import * as fs from 'fs';
import * as path from 'path';
import type {
  SnapshotFileEntry,
  SnapshotRecord,
  WorkspaceAdapter,
} from '@synapse/shared-protocol';
import { isInsideRoot } from './utils';

export interface SnapshotCaptureSession {
  id: string;
  label: string;
  recordBefore: (relPaths: string[]) => void;
  commit: (extraTouchedRelPaths?: string[]) => SnapshotRecord | null;
}

export interface SnapshotRestoreResult {
  restoredCount: number;
  restoredFiles: string[];
  record: SnapshotRecord | null;
}

export class TimeMachine {
  private readonly getVaultBasePath: () => string;

  constructor(
    workspaceOrBasePath: WorkspaceAdapter | Pick<WorkspaceAdapter, 'getBasePath'> | (() => string),
    private readonly getSnapshotsDir: () => string,
    private readonly getMaxSnapshots: () => number
  ) {
    this.getVaultBasePath =
      typeof workspaceOrBasePath === 'function'
        ? workspaceOrBasePath
        : () => workspaceOrBasePath.getBasePath();
  }

  private ensureRoot(): string {
    const dir = this.getSnapshotsDir();
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  beginCapture(label: string): SnapshotCaptureSession {
    const id = `snap_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const vaultRoot = this.getVaultBasePath();
    const beforeMap = new Map<string, { existed: boolean; content?: Buffer }>();

    const recordBefore = (relPaths: string[]): void => {
      for (const raw of relPaths) {
        const rel = raw.replace(/\\/g, '/').replace(/^\/+/, '');
        if (!rel || beforeMap.has(rel)) continue;
        const abs = path.join(vaultRoot, rel);
        if (!isInsideRoot(vaultRoot, abs)) continue;
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          beforeMap.set(rel, { existed: true, content: fs.readFileSync(abs) });
        } else {
          beforeMap.set(rel, { existed: false });
        }
      }
    };

    const commit = (extraTouchedRelPaths: string[] = []): SnapshotRecord | null => {
      for (const raw of extraTouchedRelPaths) {
        const rel = raw.replace(/\\/g, '/').replace(/^\/+/, '');
        if (rel && !beforeMap.has(rel) && isInsideRoot(vaultRoot, path.join(vaultRoot, rel))) {
          beforeMap.set(rel, { existed: false });
        }
      }

      const entries: SnapshotFileEntry[] = [];
      const snapRoot = path.join(this.ensureRoot(), id);
      const filesDir = path.join(snapRoot, 'files');

      for (const [rel, prev] of beforeMap.entries()) {
        const abs = path.join(vaultRoot, rel);
        if (!isInsideRoot(vaultRoot, abs)) continue;
        const existsNow = fs.existsSync(abs) && fs.statSync(abs).isFile();
        if (prev.existed && existsNow) {
          const curBuf = fs.readFileSync(abs);
          if (prev.content && curBuf.equals(prev.content)) {
            continue;
          }
          const backupRel = path.join('files', rel);
          const backupAbs = path.join(snapRoot, backupRel);
          fs.mkdirSync(path.dirname(backupAbs), { recursive: true });
          fs.writeFileSync(backupAbs, prev.content || Buffer.alloc(0));
          entries.push({
            path: rel,
            existed: true,
            afterExisted: true,
            backupRel: backupRel.replace(/\\/g, '/'),
            status: 'modified',
          });
        } else if (prev.existed && !existsNow) {
          const backupRel = path.join('files', rel);
          const backupAbs = path.join(snapRoot, backupRel);
          fs.mkdirSync(path.dirname(backupAbs), { recursive: true });
          fs.writeFileSync(backupAbs, prev.content || Buffer.alloc(0));
          entries.push({
            path: rel,
            existed: true,
            afterExisted: false,
            backupRel: backupRel.replace(/\\/g, '/'),
            status: 'deleted',
          });
        } else if (!prev.existed && existsNow) {
          entries.push({
            path: rel,
            existed: false,
            afterExisted: true,
            status: 'created',
          });
        }
      }

      if (entries.length === 0) {
        return null;
      }

      fs.mkdirSync(filesDir, { recursive: true });
      const record: SnapshotRecord = {
        id,
        timestamp: new Date().toISOString(),
        label: label || 'Workspace edit',
        files: entries,
      };
      fs.writeFileSync(path.join(snapRoot, 'meta.json'), JSON.stringify(record, null, 2), 'utf-8');
      this.pruneOldSnapshots();
      return record;
    };

    return { id, label, recordBefore, commit };
  }

  captureSingleFileBeforeWrite(relPath: string, label: string): SnapshotCaptureSession {
    const cap = this.beginCapture(label);
    cap.recordBefore([relPath]);
    return cap;
  }

  listSnapshots(): SnapshotRecord[] {
    const root = this.getSnapshotsDir();
    if (!fs.existsSync(root)) return [];
    const out: SnapshotRecord[] = [];
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const metaPath = path.join(root, ent.name, 'meta.json');
      if (!fs.existsSync(metaPath)) continue;
      try {
        const rec = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as SnapshotRecord;
        if (rec && rec.id && Array.isArray(rec.files)) out.push(rec);
      } catch {
        // skip corrupt snapshot metadata
      }
    }
    return out.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }

  restoreSnapshot(snapshotId: string): SnapshotRestoreResult {
    const snapRoot = path.join(this.getSnapshotsDir(), snapshotId);
    const metaPath = path.join(snapRoot, 'meta.json');
    if (!fs.existsSync(metaPath)) {
      return { restoredCount: 0, restoredFiles: [], record: null };
    }
    const record = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as SnapshotRecord;
    const vaultRoot = this.getVaultBasePath();
    let restoredCount = 0;
    const restoredFiles: string[] = [];

    for (const entry of record.files) {
      const targetAbs = path.join(vaultRoot, entry.path);
      if (!isInsideRoot(vaultRoot, targetAbs)) continue;
      if (entry.existed && entry.backupRel) {
        const backupAbs = path.join(snapRoot, entry.backupRel);
        if (isInsideRoot(snapRoot, backupAbs) && fs.existsSync(backupAbs)) {
          fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
          fs.copyFileSync(backupAbs, targetAbs);
          restoredCount += 1;
          restoredFiles.push(entry.path);
        }
      } else if (!entry.existed) {
        if (fs.existsSync(targetAbs)) {
          fs.unlinkSync(targetAbs);
          restoredCount += 1;
          restoredFiles.push(entry.path);
        }
      }
    }

    return { restoredCount, restoredFiles, record };
  }

  rollback(snapshotId: string): SnapshotRestoreResult {
    return this.restoreSnapshot(snapshotId);
  }

  clearAll(): void {
    const root = this.getSnapshotsDir();
    if (!fs.existsSync(root)) return;
    for (const ent of fs.readdirSync(root)) {
      try {
        fs.rmSync(path.join(root, ent), { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  private pruneOldSnapshots(): void {
    const max = Math.max(5, Math.min(200, this.getMaxSnapshots() || 30));
    const list = this.listSnapshots();
    if (list.length <= max) return;
    for (const old of list.slice(max)) {
      try {
        fs.rmSync(path.join(this.getSnapshotsDir(), old.id), { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}
