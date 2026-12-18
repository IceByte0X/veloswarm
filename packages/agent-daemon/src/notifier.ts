import cp from 'node:child_process';
import process from 'node:process';
import type {
  DaemonWsEvent,
  NoticePayload,
  NotifierAdapter,
} from '@synapse/shared-protocol';

export interface DaemonNotifierOptions {
  broadcast: (event: DaemonWsEvent) => void;
  disableOsNotify?: boolean;
}

function escapeAppleScriptString(input: string): string {
  return String(input || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, ' ')
    .slice(0, 240);
}

function escapePowerShellSingleQuoted(input: string): string {
  return String(input || '')
    .replace(/'/g, "''")
    .replace(/\r?\n/g, ' ')
    .slice(0, 240);
}

/**
 * Host-agnostic daemon notifier: broadcasts WS `notice` frames to connected clients
 * and optionally triggers native macOS/Windows desktop notifications when `desktop: true`.
 */
export class DaemonNotifierAdapter implements NotifierAdapter {
  private readonly broadcast: (event: DaemonWsEvent) => void;
  private readonly disableOsNotify: boolean;

  constructor(options: DaemonNotifierOptions) {
    this.broadcast = options.broadcast;
    this.disableOsNotify = Boolean(options.disableOsNotify);
  }

  notify(payload: NoticePayload): void {
    const nowIso = new Date().toISOString();
    const normalized: NoticePayload = {
      ...payload,
      id:
        payload.id ||
        `notice_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      createdAt: payload.createdAt || nowIso,
    };

    this.broadcast({
      type: 'notice',
      workspaceId: normalized.workspaceId,
      timestamp: nowIso,
      notice: normalized,
    });

    if (normalized.desktop && !this.disableOsNotify) {
      this.dispatchOsNotification(normalized);
    }
  }

  private dispatchOsNotification(payload: NoticePayload): void {
    const title = (payload.title || 'Synapse Agent').trim();
    const message = (payload.message || '').trim();
    if (!message) return;

    try {
      if (process.platform === 'darwin') {
        const safeTitle = escapeAppleScriptString(title);
        const safeMsg = escapeAppleScriptString(message);
        const soundClause = payload.sound ? ' sound name "Glass"' : '';
        const script = `display notification "${safeMsg}" with title "${safeTitle}"${soundClause}`;
        cp.execFile('osascript', ['-e', script], { timeout: 3000 }, () => {
          // Best-effort OS notification
        });
      } else if (process.platform === 'win32') {
        const safeTitle = escapePowerShellSingleQuoted(title);
        const safeMsg = escapePowerShellSingleQuoted(message);
        const psScript = [
          'Add-Type -AssemblyName System.Windows.Forms',
          '$n = New-Object System.Windows.Forms.NotifyIcon',
          '$n.Icon = [System.Drawing.SystemIcons]::Information',
          '$n.Visible = $true',
          `$n.ShowBalloonTip(4000, '${safeTitle}', '${safeMsg}', [System.Windows.Forms.ToolTipIcon]::Info)`,
        ].join('; ');
        cp.execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
          { timeout: 4000 },
          () => {
            // Best-effort OS notification
          }
        );
      }
    } catch {
      // Never fail daemon execution because of OS notification errors
    }
  }
}
