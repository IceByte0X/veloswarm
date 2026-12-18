import { Notice, type App } from 'obsidian';
import type {
  DesktopNotifyMode,
  NoticePayload,
  NotifierAdapter,
  SynapseSettings,
} from '@synapse/shared-protocol';
import { formatDuration, stripEmoji } from '@synapse/agent-core';

export interface TaskDoneAlertOptions {
  app: App;
  settings: Pick<SynapseSettings, 'notifyOnComplete' | 'notifyDesktop' | 'notifySound'>;
  t: (key: string, vars?: Record<string, string | number>) => string;
  title: string;
  durationMs?: number;
  isError?: boolean;
  isBackgroundSlot?: boolean;
  preview?: string;
  tag?: string;
  skipNotice?: boolean;
  onActivate?: () => void;
}

export interface TaskDoneAlertResult {
  noticeShown: boolean;
  desktopSent: boolean;
  soundPlayed: boolean;
}

let lastChimeAt = 0;

/**
 * Check whether the Obsidian window is currently hidden or lacks focus.
 */
export function isObsidianWindowUnfocused(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.hidden === true) return true;
  if (typeof document.hasFocus === 'function') {
    return !document.hasFocus();
  }
  return false;
}

/**
 * Determine whether an OS-level desktop notification should be dispatched.
 */
export function shouldSendDesktopNotification(mode: DesktopNotifyMode = 'background'): boolean {
  if (mode === 'off') return false;
  if (mode === 'always') return true;
  return isObsidianWindowUnfocused();
}

/**
 * Play a soft two-tone completion chime via Web Audio API with zero external assets.
 */
export function playCompletionChime(isError = false): boolean {
  if (typeof window === 'undefined') return false;
  const nowMs = Date.now();
  if (nowMs - lastChimeAt < 650) return false;
  lastChimeAt = nowMs;

  const winAny = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const Ctor = winAny.AudioContext || winAny.webkitAudioContext;
  if (!Ctor) return false;

  try {
    const ctx = new Ctor();
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      void ctx.resume().catch(() => undefined);
    }

    const baseTime = ctx.currentTime + 0.015;
    const notes = isError
      ? [
          { freq: 329.63, start: 0, dur: 0.14, gain: 0.045 },
          { freq: 246.94, start: 0.11, dur: 0.22, gain: 0.045 },
        ]
      : [
          { freq: 783.99, start: 0, dur: 0.13, gain: 0.05 },
          { freq: 1046.5, start: 0.085, dur: 0.24, gain: 0.05 },
        ];

    for (const note of notes) {
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(note.freq, baseTime + note.start);

      const t0 = baseTime + note.start;
      const tEnd = t0 + note.dur;
      amp.gain.setValueAtTime(0.0001, t0);
      amp.gain.exponentialRampToValueAtTime(note.gain, t0 + 0.018);
      amp.gain.exponentialRampToValueAtTime(0.0001, tEnd);

      osc.connect(amp);
      amp.connect(ctx.destination);
      osc.start(t0);
      osc.stop(tEnd + 0.02);
    }

    setTimeout(() => {
      void ctx.close?.().catch(() => undefined);
    }, 750);
    return true;
  } catch {
    return false;
  }
}

/**
 * Emit multi-channel task completion notification (in-app Obsidian Notice, sound chime, OS desktop banner).
 */
export function emitTaskDoneNotification(opts: TaskDoneAlertOptions): TaskDoneAlertResult {
  const cleanTitle =
    stripEmoji(opts.title || 'Synapse')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 48) || 'Synapse';

  const durSec =
    typeof opts.durationMs === 'number' && opts.durationMs >= 1000
      ? Math.floor(opts.durationMs / 1000)
      : 0;
  const durText = durSec > 0 ? formatDuration(durSec) : '';
  const cleanPreview = stripEmoji(opts.preview || '')
    .replace(/[`*_#>\[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 96);

  let noticeShown = false;
  if (opts.settings.notifyOnComplete !== false && !opts.skipNotice) {
    const noticeMsg = opts.isBackgroundSlot
      ? opts.isError
        ? opts.t('bg_error_notice', { title: cleanTitle })
        : durText
        ? opts.t('bg_done_notice_dur', { title: cleanTitle, t: durText })
        : opts.t('bg_done_notice', { title: cleanTitle })
      : opts.isError
      ? opts.t('task_error_notice', { title: cleanTitle })
      : durText
      ? opts.t('task_done_notice_dur', { title: cleanTitle, t: durText })
      : opts.t('task_done_notice', { title: cleanTitle });

    new Notice(noticeMsg, 6000);
    noticeShown = true;
  }

  let soundPlayed = false;
  if (opts.settings.notifySound !== false) {
    soundPlayed = playCompletionChime(Boolean(opts.isError));
  }

  let desktopSent = false;
  const desktopMode = opts.settings.notifyDesktop || 'background';
  if (shouldSendDesktopNotification(desktopMode)) {
    const winAny =
      typeof window !== 'undefined'
        ? (window as unknown as { Notification?: typeof Notification })
        : {};
    const NotifCtor =
      typeof Notification !== 'undefined' ? Notification : winAny.Notification;
    if (NotifCtor && NotifCtor.permission === 'granted') {
      try {
        const heading = `Synapse · ${
          opts.isError ? opts.t('notify_os_err_title') : opts.t('notify_os_done_title')
        }`;
        const headerLine = durText ? `${cleanTitle} (${durText})` : cleanTitle;
        const body = [headerLine, cleanPreview].filter(Boolean).join('\n');
        const notif = new NotifCtor(heading, {
          body,
          tag: opts.tag || 'synapse-bridge-done',
          silent: true,
        });
        notif.onclick = () => {
          try {
            if (typeof window !== 'undefined' && typeof window.focus === 'function') {
              window.focus();
            }
            opts.onActivate?.();
            notif.close?.();
          } catch {
            // ignore focus/activate errors
          }
        };
        desktopSent = true;
      } catch {
        // ignore unsupported OS Notification environments
      }
    }
  }

  return { noticeShown, desktopSent, soundPlayed };
}

export class ObsidianNotifierAdapter implements NotifierAdapter {
  constructor(private readonly onActivate?: () => void) {}

  notify(payload: NoticePayload): void {
    const msg = payload.message || payload.title || 'Synapse';
    new Notice(stripEmoji(msg), payload.durationMs ?? 5000);
    if (payload.sound) {
      playCompletionChime(payload.level === 'error');
    }
    if (payload.desktop && shouldSendDesktopNotification('background')) {
      const winAny =
        typeof window !== 'undefined'
          ? (window as unknown as { Notification?: typeof Notification })
          : {};
      const NotifCtor =
        typeof Notification !== 'undefined' ? Notification : winAny.Notification;
      if (NotifCtor && NotifCtor.permission === 'granted') {
        try {
          const notif = new NotifCtor(stripEmoji(payload.title || 'Synapse'), {
            body: stripEmoji(payload.message || ''),
            tag: payload.tag || 'synapse-notice',
            silent: true,
          });
          notif.onclick = () => {
            try {
              if (typeof window !== 'undefined' && typeof window.focus === 'function') {
                window.focus();
              }
              this.onActivate?.();
              notif.close?.();
            } catch {
              // ignore
            }
          };
        } catch {
          // ignore
        }
      }
    }
  }
}
