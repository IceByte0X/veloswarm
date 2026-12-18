import type { TerminalAnsiSegment, TerminalOutputLine } from '@synapse/shared-protocol';

const ANSI_STD_FG: Record<number, string> = {
  30: 'black',
  31: 'red',
  32: 'green',
  33: 'yellow',
  34: 'blue',
  35: 'magenta',
  36: 'cyan',
  37: 'white',
  90: 'bright-black',
  91: 'bright-red',
  92: 'bright-green',
  93: 'bright-yellow',
  94: 'bright-blue',
  95: 'bright-magenta',
  96: 'bright-cyan',
  97: 'bright-white',
};

function ansi256ToHex(n: number): string {
  const idx = Math.max(0, Math.min(255, Math.floor(n)));
  const base16 = [
    '#1e1e1e', '#cd3131', '#0dbc79', '#e5e510', '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5',
    '#666666', '#f14c4c', '#23d18b', '#f5f543', '#3b8eea', '#d670d6', '#29b8db', '#ffffff',
  ];
  if (idx < 16) return base16[idx];
  if (idx < 232) {
    const v = idx - 16;
    const r = Math.floor(v / 36);
    const g = Math.floor((v % 36) / 6);
    const b = v % 6;
    const scale = (c: number) => (c === 0 ? 0 : 55 + c * 40);
    return `#${[scale(r), scale(g), scale(b)].map((c) => c.toString(16).padStart(2, '0')).join('')}`;
  }
  const gray = 8 + (idx - 232) * 10;
  const h = gray.toString(16).padStart(2, '0');
  return `#${h}${h}${h}`;
}

/**
 * Pure parser converting a single terminal line containing ANSI SGR escape
 * sequences into safe styled segments for DOM `<span>` rendering (zero HTML).
 */
export function parseAnsiSegments(line: string): TerminalAnsiSegment[] {
  // Strip OSC sequences (e.g. window title) first
  const withoutOsc = String(line ?? '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  // Match either SGR (`\x1b[...m`) or non-SGR CSI control sequences (`\x1b[...<letter>`)
  const tokenRe = /\x1b\[([0-9;?]*)([A-Za-z])/g;

  const segments: TerminalAnsiSegment[] = [];
  let fg: string | undefined;
  let bold = false;
  let dim = false;
  let lastIndex = 0;

  const pushText = (text: string): void => {
    if (!text) return;
    const prev = segments[segments.length - 1];
    if (
      prev &&
      prev.fg === fg &&
      Boolean(prev.bold) === bold &&
      Boolean(prev.dim) === dim
    ) {
      prev.text += text;
      return;
    }
    const seg: TerminalAnsiSegment = { text };
    if (fg) seg.fg = fg;
    if (bold) seg.bold = true;
    if (dim) seg.dim = true;
    segments.push(seg);
  };

  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(withoutOsc)) !== null) {
    if (match.index > lastIndex) {
      pushText(withoutOsc.slice(lastIndex, match.index));
    }
    lastIndex = match.index + match[0].length;
    const paramsRaw = match[1];
    const cmd = match[2];
    if (cmd !== 'm') {
      // Ignore non-SGR CSI cursor/erase commands
      continue;
    }
    const codes = paramsRaw === '' ? [0] : paramsRaw.split(';').map((p) => Number.parseInt(p || '0', 10));
    for (let i = 0; i < codes.length; i += 1) {
      const code = Number.isNaN(codes[i]) ? 0 : codes[i];
      if (code === 0) {
        fg = undefined;
        bold = false;
        dim = false;
      } else if (code === 1) {
        bold = true;
      } else if (code === 2) {
        dim = true;
      } else if (code === 22) {
        bold = false;
        dim = false;
      } else if (code === 39) {
        fg = undefined;
      } else if (ANSI_STD_FG[code]) {
        fg = ANSI_STD_FG[code];
      } else if (code === 38 && codes[i + 1] === 5 && i + 2 < codes.length) {
        fg = ansi256ToHex(codes[i + 2]);
        i += 2;
      } else if (code === 38 && codes[i + 1] === 2 && i + 4 < codes.length) {
        const r = Math.max(0, Math.min(255, codes[i + 2] || 0));
        const g = Math.max(0, Math.min(255, codes[i + 3] || 0));
        const b = Math.max(0, Math.min(255, codes[i + 4] || 0));
        fg = `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('')}`;
        i += 4;
      }
    }
  }

  if (lastIndex < withoutOsc.length) {
    pushText(withoutOsc.slice(lastIndex));
  }

  if (segments.length === 0) {
    return [{ text: '' }];
  }
  return segments;
}

interface WorkerTerminalBuffer {
  lines: string[];
  totalBytes: number;
  partialLine: string;
  stdinWriter: ((data: string) => boolean) | null;
}

export interface WorkerTerminalSnapshot {
  workerId: string;
  interactive: boolean;
  lines: TerminalOutputLine[];
}

export interface WorkerTerminalBridgeOptions {
  maxLines?: number;
  maxBytes?: number;
}

/**
 * Rolling terminal output ring buffer + live stdin bridge for CLI workers.
 * Works cleanly with standard piped stdin/stdout/stderr (zero native node-pty build).
 */
export class WorkerTerminalBridge {
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private readonly buffers = new Map<string, WorkerTerminalBuffer>();

  constructor(options: WorkerTerminalBridgeOptions = {}) {
    this.maxLines = Math.max(1, options.maxLines ?? 400);
    this.maxBytes = Math.max(256, options.maxBytes ?? 128 * 1024);
  }

  private getOrCreate(workerId: string): WorkerTerminalBuffer {
    let buf = this.buffers.get(workerId);
    if (!buf) {
      buf = { lines: [], totalBytes: 0, partialLine: '', stdinWriter: null };
      this.buffers.set(workerId, buf);
    }
    return buf;
  }

  private pushLine(buf: WorkerTerminalBuffer, line: string): void {
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    buf.lines.push(line);
    buf.totalBytes += lineBytes;
    while (buf.lines.length > this.maxLines || (buf.totalBytes > this.maxBytes && buf.lines.length > 1)) {
      const removed = buf.lines.shift();
      if (removed !== undefined) {
        buf.totalBytes = Math.max(0, buf.totalBytes - (Buffer.byteLength(removed, 'utf8') + 1));
      }
    }
  }

  appendOutput(workerId: string, chunk: string): void {
    if (!workerId || !chunk) return;
    const buf = this.getOrCreate(workerId);
    const normalized = String(chunk).replace(/\r\n/g, '\n');
    const parts = normalized.split('\n');
    for (let i = 0; i < parts.length; i += 1) {
      const piece = parts[i];
      const combined = i === 0 ? buf.partialLine + piece : piece;
      // Handle bare carriage return overwrite within a line (e.g. progress bars)
      const crIdx = combined.lastIndexOf('\r');
      const finalPiece = crIdx >= 0 ? combined.slice(crIdx + 1) : combined;
      if (i < parts.length - 1) {
        this.pushLine(buf, finalPiece);
        buf.partialLine = '';
      } else {
        buf.partialLine = finalPiece.slice(-4096);
      }
    }
  }

  attachStdin(workerId: string, writer: (data: string) => boolean): void {
    if (!workerId) return;
    const buf = this.getOrCreate(workerId);
    buf.stdinWriter = writer;
  }

  detachStdin(workerId: string): void {
    const buf = this.buffers.get(workerId);
    if (buf) {
      buf.stdinWriter = null;
    }
  }

  writeStdin(workerId: string, data: string): boolean {
    const buf = this.buffers.get(workerId);
    if (!buf || !buf.stdinWriter) return false;
    try {
      const ok = Boolean(buf.stdinWriter(data));
      if (ok) {
        const display = data.endsWith('\n') ? data : `${data}\n`;
        this.appendOutput(workerId, `\x1b[2m> ${display.trimEnd()}\x1b[0m\n`);
      }
      return ok;
    } catch {
      return false;
    }
  }

  isInteractive(workerId: string): boolean {
    return Boolean(this.buffers.get(workerId)?.stdinWriter);
  }

  getSnapshot(workerId: string): WorkerTerminalSnapshot {
    const buf = this.buffers.get(workerId);
    if (!buf) {
      return { workerId, interactive: false, lines: [] };
    }
    const rawLines = buf.partialLine ? [...buf.lines, buf.partialLine] : [...buf.lines];
    return {
      workerId,
      interactive: Boolean(buf.stdinWriter),
      lines: rawLines.map((raw) => ({
        raw,
        segments: parseAnsiSegments(raw),
      })),
    };
  }

  clearWorker(workerId: string): void {
    this.buffers.delete(workerId);
  }

  clearAll(): void {
    this.buffers.clear();
  }
}
