import type {
  DesktopNotifyMode,
  NoticePayload,
  NotifierAdapter,
  SynapseSettings,
} from '@synapse/shared-protocol';
import { formatDuration, stripEmoji } from '../core/utils';

export class ConsoleNotifierAdapter implements NotifierAdapter {
  constructor(private readonly prefix = '[Synapse]') {}

  notify(payload: NoticePayload): void {
    const tag = payload.level.toUpperCase();
    const line = `${this.prefix} [${tag}] ${payload.title}: ${payload.message}`;
    if (payload.level === 'error') {
      console.error(line);
    } else if (payload.level === 'warn') {
      console.warn(line);
    } else {
      console.log(line);
    }
  }
}

export class CallbackNotifierAdapter implements NotifierAdapter {
  constructor(
    private readonly handler: (payload: NoticePayload) => void | Promise<void>
  ) {}

  notify(payload: NoticePayload): void | Promise<void> {
    return this.handler(payload);
  }
}

export interface TaskDoneNotificationOptions {
  notifier?: NotifierAdapter;
  workspaceId?: string;
  settings: Pick<SynapseSettings, 'notifyOnComplete' | 'notifyDesktop' | 'notifySound'>;
  t: (key: string, vars?: Record<string, string | number>) => string;
  title: string;
  durationMs?: number;
  isError?: boolean;
  isBackgroundSlot?: boolean;
  preview?: string;
  tag?: string;
  skipNotice?: boolean;
  isWindowUnfocused?: boolean;
}

export interface TaskDoneNotificationResult {
  noticeShown: boolean;
  desktopRequested: boolean;
  soundRequested: boolean;
  payload: NoticePayload | null;
}

export function shouldRequestDesktopNotification(
  mode: DesktopNotifyMode = 'background',
  isWindowUnfocused = false
): boolean {
  if (mode === 'off') return false;
  if (mode === 'always') return true;
  return isWindowUnfocused;
}

export async function dispatchTaskDoneNotification(
  opts: TaskDoneNotificationOptions
): Promise<TaskDoneNotificationResult> {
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

  const shouldNotify = opts.settings.notifyOnComplete !== false && !opts.skipNotice;
  const desktopMode = opts.settings.notifyDesktop || 'background';
  const desktopRequested = shouldRequestDesktopNotification(
    desktopMode,
    Boolean(opts.isWindowUnfocused)
  );
  const soundRequested = opts.settings.notifySound !== false;

  if (!shouldNotify && !desktopRequested) {
    return {
      noticeShown: false,
      desktopRequested,
      soundRequested,
      payload: null,
    };
  }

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

  const message = cleanPreview ? `${noticeMsg}\n${cleanPreview}` : noticeMsg;
  const payload: NoticePayload = {
    id: `notice_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    workspaceId: opts.workspaceId,
    level: opts.isError ? 'error' : 'success',
    title: cleanTitle,
    message,
    durationMs: 6000,
    desktop: desktopRequested,
    sound: soundRequested,
    tag: opts.tag || 'synapse-bridge-done',
    createdAt: new Date().toISOString(),
  };

  let noticeShown = false;
  if (opts.notifier && shouldNotify) {
    await opts.notifier.notify(payload);
    noticeShown = true;
  }

  return {
    noticeShown,
    desktopRequested,
    soundRequested,
    payload,
  };
}
