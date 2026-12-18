import * as fs from 'fs';
import * as path from 'path';
import type { EngineMode, SynapseSettings } from '@synapse/shared-protocol';
import { buildFrontmatterMessage, parseFrontmatterMessage } from '../core/utils';
import { dispatchEngine, type EngineExecution } from './index';

function atomicWrite(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

export class NativeBridgeDaemon {
  private running = false;
  private processing = false;
  private currentReqId = '';
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private watcher: fs.FSWatcher | null = null;
  private currentExec: EngineExecution | null = null;

  constructor(
    private readonly getVaultBasePath: () => string,
    private readonly getBridgeDir: () => string,
    private readonly getSettings: () => SynapseSettings,
    private readonly onStateChange?: (running: boolean) => void
  ) {}

  isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;

    const absBridge = this.getAbsBridgeDir();
    fs.mkdirSync(absBridge, { recursive: true });

    try {
      this.watcher = fs.watch(absBridge, (_event, filename) => {
        if (!filename || filename === 'inbox.md') {
          void this.checkInboxOnce();
        }
      });
      this.watcher.on('error', () => {
        // fallback interval still handles polling cleanly
      });
    } catch {
      this.watcher = null;
    }

    this.pollTimer = setInterval(() => {
      void this.checkInboxOnce();
    }, 600);

    void this.checkInboxOnce();
    this.onStateChange?.(true);
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = null;
    }
    if (this.currentExec) {
      try {
        this.currentExec.abort();
      } catch {
        // ignore
      }
      this.currentExec = null;
    }
    this.onStateChange?.(false);
  }

  private getAbsBridgeDir(): string {
    const rel = (this.getBridgeDir() || '_synapse_bridge').replace(/^\/+|\/+$/g, '');
    return path.join(this.getVaultBasePath(), rel);
  }

  private updateInboxStatusIfMatch(inboxPath: string, expectedId: string, nextStatus: string): void {
    if (!fs.existsSync(inboxPath)) return;
    try {
      const parsed = parseFrontmatterMessage(fs.readFileSync(inboxPath, 'utf-8'));
      if (parsed.meta.id !== expectedId) return;
      if (parsed.meta.status === 'cancelled') return;
      parsed.meta.status = nextStatus;
      parsed.meta.updated_at = new Date().toISOString();
      atomicWrite(inboxPath, buildFrontmatterMessage(parsed.meta, parsed.body));
    } catch {
      // ignore race
    }
  }

  async checkInboxOnce(): Promise<boolean> {
    const absBridge = this.getAbsBridgeDir();
    const inboxPath = path.join(absBridge, 'inbox.md');
    const outboxPath = path.join(absBridge, 'outbox.md');
    if (!fs.existsSync(inboxPath)) return false;

    let raw = '';
    try {
      raw = fs.readFileSync(inboxPath, 'utf-8');
    } catch {
      return false;
    }

    const { meta, body } = parseFrontmatterMessage(raw);
    if (this.processing) {
      if (this.currentExec && meta.status === 'cancelled' && (!meta.id || meta.id === this.currentReqId)) {
        try {
          this.currentExec.abort();
        } catch {
          // ignore
        }
        this.currentExec = null;
      }
      return false;
    }
    if (meta.status !== 'pending' || !body) return false;

    this.processing = true;
    const reqId = meta.id || `req_${Date.now()}`;
    this.currentReqId = reqId;
    const targetNote = meta.target_note || '';
    const taskId = meta.task_id || '';
    const settings = this.getSettings();
    const backend: Exclude<EngineMode, 'fbp'> = settings.daemonBackend || 'agy';

    this.updateInboxStatusIfMatch(inboxPath, reqId, 'processing');

    let lastFlush = 0;
    let latestStreamBody = '';
    let latestStatusText = '';
    const flushStream = (force = false) => {
      const now = Date.now();
      if (!force && now - lastFlush < 300) return;
      lastFlush = now;
      atomicWrite(
        outboxPath,
        buildFrontmatterMessage(
          {
            id: reqId,
            status: 'streaming',
            timestamp: new Date().toISOString(),
            backend,
            status_text: latestStatusText || undefined,
            target_note: targetNote,
            task_id: taskId,
          },
          latestStreamBody || ' '
        )
      );
    };

    const t0 = Date.now();
    try {
      const exec = dispatchEngine(
        backend,
        {
          prompt: body,
          contextBlock: '',
          history: [],
          cwd: this.getVaultBasePath(),
          settings,
        },
        {
          onStatus: (s) => {
            latestStatusText = s;
            flushStream(false);
          },
          onTextDelta: (partialText) => {
            latestStreamBody = partialText;
            flushStream(false);
          },
        }
      );
      this.currentExec = exec;
      const result = await exec.promise;
      const elapsedMs = Date.now() - t0;

      atomicWrite(
        outboxPath,
        buildFrontmatterMessage(
          {
            id: reqId,
            status: 'completed',
            timestamp: new Date().toISOString(),
            backend,
            duration_ms: elapsedMs,
            target_note: targetNote,
            task_id: taskId,
          },
          result.reply
        )
      );
      this.updateInboxStatusIfMatch(inboxPath, reqId, 'processed');
      return true;
    } catch (err) {
      const elapsedMs = Date.now() - t0;
      atomicWrite(
        outboxPath,
        buildFrontmatterMessage(
          {
            id: reqId,
            status: 'error',
            timestamp: new Date().toISOString(),
            backend,
            duration_ms: elapsedMs,
            target_note: targetNote,
            task_id: taskId,
          },
          (err as Error).message || 'Daemon execution failed'
        )
      );
      this.updateInboxStatusIfMatch(inboxPath, reqId, 'error');
      return true;
    } finally {
      this.currentExec = null;
      this.currentReqId = '';
      this.processing = false;
    }
  }
}
