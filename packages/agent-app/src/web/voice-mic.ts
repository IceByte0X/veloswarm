import type { AgentApiClient } from './api-client';
import { el, replaceContent } from './dom';
import { svgIcon } from './icons';
import {
  isNativeMacApp,
  nativeCancelVoiceRecording,
  nativeOpenMicPrivacySettings,
  nativeStartVoiceRecording,
  nativeStopVoiceRecording,
} from './native-bridge';
import type { AppStore } from './state';

export type VoiceMicState = 'idle' | 'recording' | 'transcribing';

let activeCancelFn: (() => void) | null = null;

function encodeFloat32ToPcm16Wav(
  chunks: Float32Array[],
  inputSampleRate: number,
  targetSampleRate = 16000
): Uint8Array {
  const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
  const merged = new Float32Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }

  const ratio = inputSampleRate / targetSampleRate;
  const outLen = Math.max(1, Math.round(totalLen / ratio));
  const pcm = new Int16Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const srcIdx = Math.min(totalLen - 1, Math.floor(i * ratio));
    const s = Math.max(-1, Math.min(1, merged[srcIdx] || 0));
    pcm[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }

  const byteRate = targetSampleRate * 2;
  const dataBytes = pcm.byteLength;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (pos: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) view.setUint8(pos + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetSampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  new Uint8Array(buf, 44).set(new Uint8Array(pcm.buffer));
  return new Uint8Array(buf);
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

function formatSec(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function drawRoundedPill(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

/**
 * Pure deterministic helper for symmetric fine spectrum bars (warm gold -> amber orange).
 * Used by VoiceOpticalStage during `recording` and verified directly in unit tests.
 */
export function computeSymmetricSpectrumBars(
  barCount: number,
  timeSec: number,
  energy: number,
  bandSamples?: ReadonlyArray<number>
): number[] {
  const safeCount = Math.max(3, barCount);
  const mid = (safeCount - 1) / 2;
  const clampedEnergy = Math.max(0, Math.min(1, energy));
  const out: number[] = new Array(safeCount);
  for (let i = 0; i < safeCount; i += 1) {
    const distNorm = mid > 0 ? Math.abs(i - mid) / mid : 0;
    // Hanning-like center emphasis tapering down to glowing micro-dots at edges
    const windowWeight = Math.pow(Math.cos(distNorm * Math.PI * 0.5), 1.45);
    const bandIdx =
      bandSamples && bandSamples.length > 0
        ? Math.min(bandSamples.length - 1, Math.floor(distNorm * bandSamples.length))
        : -1;
    const bandEnergy = bandIdx >= 0 && bandSamples ? bandSamples[bandIdx] : clampedEnergy;
    const blended = Math.max(clampedEnergy * 0.85, bandEnergy);
    // Gentle organic breathing wave when quiet / native fallback
    const breath =
      0.16 +
      0.12 * Math.sin(timeSec * 2.8 - distNorm * 4.2) +
      0.07 * Math.cos(timeSec * 4.9 + distNorm * 6.5);
    const dynamic =
      blended * (0.65 + 0.35 * Math.sin(timeSec * 11.5 - distNorm * 5.6 + (i % 3) * 0.7));
    out[i] = Math.max(0.06, Math.min(1, (breath + dynamic * 0.92) * (0.14 + 0.86 * windowWeight)));
  }
  return out;
}

export interface TranscribingBarMetric {
  fillRatio: number;
  glow: number;
}

/**
 * Pure deterministic helper for the right-side crystallizing text bars in `transcribing` state.
 */
export function computeTranscribingTextBars(timeSec: number): TranscribingBarMetric[] {
  const maxRatios = [0.92, 0.68, 0.82];
  const cycle = 2.4;
  const t = ((timeSec % cycle) + cycle) % cycle;
  return maxRatios.map((maxR, rowIdx) => {
    const start = rowIdx * 0.44;
    const growDur = 0.72;
    const local = t - start;
    if (local <= 0) {
      return { fillRatio: 0.14 * maxR, glow: 0.28 };
    }
    if (local < growDur) {
      const p = local / growDur;
      // Cubic ease-out growth as audio crosses scanline
      const eased = 1 - Math.pow(1 - p, 3);
      return { fillRatio: (0.14 + 0.86 * eased) * maxR, glow: 0.55 + 0.45 * eased };
    }
    // Gentle shimmer hold before soft reset at cycle end
    const tail = t > cycle - 0.34 ? Math.max(0, (cycle - t) / 0.34) : 1;
    const shimmer = 0.82 + 0.18 * Math.sin(timeSec * 6.5 + rowIdx * 1.3);
    return {
      fillRatio: Math.max(0.14 * maxR, maxR * (0.2 + 0.8 * tail)),
      glow: shimmer * (0.35 + 0.65 * tail),
    };
  });
}

/**
 * Optical-grade Canvas 2D renderer inspired by GPT 6.3 Astra Voice UI.
 * - `recording`: Warm gold -> amber symmetric fine spectrum bars with white-hot core & glowing edge dots
 * - `transcribing`: Dot-matrix audio pulses flowing left -> right through a glowing vertical amber laser
 *   scanline and crystallizing into staggered glowing rounded golden text bars on the right
 * - Strictly 0% idle CPU: requestAnimationFrame only runs while active and visible.
 */
export class VoiceOpticalStage {
  public readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly cssWidth: number;
  private readonly cssHeight: number;
  private mode: VoiceMicState = 'idle';
  private rafId: number | null = null;
  private startedAt = 0;
  private modeSwitchedAt = 0;
  private prevMode: VoiceMicState = 'idle';
  private smoothedLevel = 0.08;
  private externalLevel = 0;
  private externalLevelAt = 0;
  private analyser: AnalyserNode | null = null;
  private freqBuf: Uint8Array | null = null;
  private timeBuf: Uint8Array | null = null;

  private readonly onVisibilityChange = () => {
    if (document.hidden) {
      this.stopLoop();
    } else if (this.mode !== 'idle') {
      this.startLoop();
    }
  };

  constructor(width = 148, height = 34, className = 'voice-optical-canvas') {
    this.cssWidth = width;
    this.cssHeight = height;
    this.canvas = document.createElement('canvas');
    this.canvas.className = className;
    this.canvas.setAttribute('aria-hidden', 'true');
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    this.ctx = this.canvas.getContext('2d');
    this.syncBackingStore();
    document.addEventListener('visibilitychange', this.onVisibilityChange);
  }

  public isRunning(): boolean {
    return this.rafId !== null;
  }

  public attachAnalyser(analyser: AnalyserNode | null): void {
    this.analyser = analyser;
    if (analyser) {
      this.freqBuf = new Uint8Array(analyser.frequencyBinCount);
      this.timeBuf = new Uint8Array(analyser.fftSize);
    } else {
      this.freqBuf = null;
      this.timeBuf = null;
    }
  }

  public pushExternalLevel(level: number): void {
    const clamped = Math.max(0, Math.min(1, level));
    this.externalLevel = clamped;
    this.externalLevelAt = performance.now();
  }

  public setMode(next: VoiceMicState): void {
    if (this.mode === next) return;
    this.prevMode = this.mode;
    this.mode = next;
    const now = performance.now();
    this.modeSwitchedAt = now;
    if (next === 'idle') {
      this.stopLoop();
      this.smoothedLevel = 0.08;
      this.externalLevel = 0;
      this.clearCanvas();
      return;
    }
    if (this.startedAt === 0) this.startedAt = now;
    this.syncBackingStore();
    if (prefersReducedMotion()) {
      this.stopLoop();
      this.renderFrame(now);
      return;
    }
    this.startLoop();
  }

  public dispose(): void {
    this.stopLoop();
    this.analyser = null;
    this.freqBuf = null;
    this.timeBuf = null;
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
  }

  private syncBackingStore(): void {
    const dpr = Math.max(1, Math.min(2.5, window.devicePixelRatio || 1));
    const targetW = Math.round(this.cssWidth * dpr);
    const targetH = Math.round(this.cssHeight * dpr);
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
    if (this.ctx) {
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  private startLoop(): void {
    if (this.rafId !== null || document.hidden || this.mode === 'idle') return;
    const tick = (now: number) => {
      if (this.mode === 'idle' || document.hidden || !this.canvas.isConnected) {
        this.rafId = null;
        return;
      }
      this.renderFrame(now);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private clearCanvas(): void {
    if (!this.ctx) return;
    this.ctx.clearRect(0, 0, this.cssWidth, this.cssHeight);
  }

  private sampleLiveAudio(now: number): { energy: number; bands?: number[] } {
    if (this.analyser && this.freqBuf && this.timeBuf) {
      this.analyser.getByteTimeDomainData(this.timeBuf as Uint8Array<ArrayBuffer>);
      let sumSq = 0;
      for (let i = 0; i < this.timeBuf.length; i += 1) {
        const v = (this.timeBuf[i] - 128) / 128;
        sumSq += v * v;
      }
      const rms = Math.sqrt(sumSq / this.timeBuf.length);
      const instant = Math.min(1, rms * 3.8);
      this.smoothedLevel = this.smoothedLevel * 0.72 + instant * 0.28;

      this.analyser.getByteFrequencyData(this.freqBuf as Uint8Array<ArrayBuffer>);
      const bands: number[] = [];
      const usableBins = Math.min(48, this.freqBuf.length);
      const bucketCount = 12;
      const step = Math.max(1, Math.floor(usableBins / bucketCount));
      for (let b = 0; b < bucketCount; b += 1) {
        let peak = 0;
        const start = b * step;
        for (let k = start; k < Math.min(usableBins, start + step); k += 1) {
          const norm = this.freqBuf[k] / 255;
          if (norm > peak) peak = norm;
        }
        bands.push(Math.min(1, peak * 1.15));
      }
      return { energy: this.smoothedLevel, bands };
    }

    // Native macOS AVAudioEngine event feed (falls back smoothly to gentle breathing when silent)
    const freshExternal = now - this.externalLevelAt < 420 ? this.externalLevel : 0;
    this.smoothedLevel = this.smoothedLevel * 0.78 + freshExternal * 0.22;
    return { energy: this.smoothedLevel };
  }

  private renderFrame(now: number): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const w = this.cssWidth;
    const h = this.cssHeight;
    const timeSec = prefersReducedMotion() ? 0.95 : (now - this.startedAt) / 1000;
    const blendProgress = prefersReducedMotion()
      ? 1
      : Math.min(1, (now - this.modeSwitchedAt) / 240);

    ctx.clearRect(0, 0, w, h);

    if (this.mode === 'recording') {
      const live = this.sampleLiveAudio(now);
      this.drawRecordingSpectrum(ctx, w, h, timeSec, live.energy, live.bands, blendProgress);
    } else if (this.mode === 'transcribing') {
      if (this.prevMode === 'recording' && blendProgress < 1) {
        this.drawRecordingSpectrum(ctx, w, h, timeSec, this.smoothedLevel * (1 - blendProgress), undefined, 1 - blendProgress);
      }
      this.drawTranscribingOpticalScan(ctx, w, h, timeSec, blendProgress);
    }
  }

  private drawRecordingSpectrum(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    timeSec: number,
    energy: number,
    bands: number[] | undefined,
    alpha: number
  ): void {
    const barCount = 27;
    const heights = computeSymmetricSpectrumBars(barCount, timeSec, energy, bands);
    const padX = 8;
    const usableW = w - padX * 2;
    const stepX = usableW / (barCount - 1);
    const centerY = h * 0.5;
    const maxBarH = h - 7;

    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
    ctx.globalCompositeOperation = 'lighter';

    // Subtle warm-amber core radial bloom behind spectrum
    const ambientGrad = ctx.createRadialGradient(w * 0.5, centerY, 2, w * 0.5, centerY, w * 0.42);
    ambientGrad.addColorStop(0, `rgba(251, 191, 36, ${(0.18 + energy * 0.22).toFixed(3)})`);
    ambientGrad.addColorStop(0.6, `rgba(245, 158, 11, ${(0.08 + energy * 0.1).toFixed(3)})`);
    ambientGrad.addColorStop(1, 'rgba(245, 158, 11, 0)');
    ctx.fillStyle = ambientGrad;
    ctx.fillRect(0, 0, w, h);

    for (let i = 0; i < barCount; i += 1) {
      const norm = heights[i];
      const x = padX + i * stepX;
      const distFromMid = Math.abs(i - (barCount - 1) / 2) / ((barCount - 1) / 2);

      // Edge elements taper cleanly into glowing micro-dots
      if (distFromMid > 0.82 && norm < 0.22) {
        const dotR = 1.05 + norm * 1.1;
        ctx.fillStyle = `rgba(251, 191, 36, ${(0.36 + norm * 0.6).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(x, centerY, dotR, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }

      const barH = Math.max(2.4, norm * maxBarH);
      const barW = distFromMid < 0.35 ? 2.2 : 1.85;
      const y = centerY - barH * 0.5;

      // Soft outer amber glow halo
      ctx.fillStyle = `rgba(245, 158, 11, ${(0.18 + norm * 0.28).toFixed(3)})`;
      drawRoundedPill(ctx, x - barW * 0.95, y - 1, barW * 1.9, barH + 2, barW);
      ctx.fill();

      // Main warm gold -> amber vertical gradient bar
      const grad = ctx.createLinearGradient(0, y, 0, y + barH);
      grad.addColorStop(0, 'rgba(245, 158, 11, 0.72)');
      grad.addColorStop(0.5, 'rgba(254, 243, 199, 0.98)');
      grad.addColorStop(1, 'rgba(245, 158, 11, 0.72)');
      ctx.fillStyle = grad;
      drawRoundedPill(ctx, x - barW * 0.5, y, barW, barH, barW * 0.5);
      ctx.fill();
    }

    ctx.restore();
  }

  private drawTranscribingOpticalScan(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    timeSec: number,
    alpha: number
  ): void {
    const scanX = w * 0.5;
    const centerY = h * 0.5;

    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
    ctx.globalCompositeOperation = 'lighter';

    // 1. Left half: Warm gold dot-matrix acoustic wave columns flowing left -> right into the laser
    const cols = 10;
    const rows = 5;
    const leftStart = 8;
    const leftEnd = scanX - 8;
    const colSpacing = (leftEnd - leftStart) / Math.max(1, cols - 1);
    const rowSpacing = (h - 12) / Math.max(1, rows - 1);
    const flowPhase = timeSec * 4.4;

    for (let c = 0; c < cols; c += 1) {
      const colFrac = c / Math.max(1, cols - 1);
      // Shift columns smoothly toward the scanline
      const shift = (flowPhase * 0.35) % 1;
      const x = leftStart + ((c + shift) / cols) * (leftEnd - leftStart);
      const proximity = Math.max(0, Math.min(1, (x - leftStart) / Math.max(1, leftEnd - leftStart)));
      // Traveling wave envelope
      const waveAmp =
        0.38 +
        0.52 * Math.abs(Math.sin(flowPhase - colFrac * 3.8)) * (0.45 + 0.55 * Math.sin(proximity * Math.PI));

      for (let r = 0; r < rows; r += 1) {
        const y = 6 + r * rowSpacing;
        const rowDist = Math.abs(r - (rows - 1) / 2) / ((rows - 1) / 2);
        const active = 1 - rowDist <= waveAmp + 0.14;
        const dotAlpha = active
          ? (0.28 + 0.72 * (0.35 + 0.65 * proximity)) * (1 - rowDist * 0.32)
          : 0.08 * (0.4 + 0.6 * proximity);
        const dotR = active ? 1.25 + 0.45 * proximity : 0.75;

        if (active && proximity > 0.65) {
          ctx.fillStyle = `rgba(254, 243, 199, ${(dotAlpha * 0.45).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(x, y, dotR * 2.0, 0, Math.PI * 2);
          ctx.fill();
        }

        ctx.fillStyle = active
          ? `rgba(253, 224, 71, ${Math.min(1, dotAlpha).toFixed(3)})`
          : `rgba(245, 158, 11, ${dotAlpha.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(x, y, dotR, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 2. Center: Vertical glowing amber-gold optical scanline with bloom + travelling spark
    const beamBloom = ctx.createRadialGradient(scanX, centerY, 1, scanX, centerY, 18);
    beamBloom.addColorStop(0, 'rgba(254, 243, 199, 0.52)');
    beamBloom.addColorStop(0.45, 'rgba(245, 158, 11, 0.24)');
    beamBloom.addColorStop(1, 'rgba(245, 158, 11, 0)');
    ctx.fillStyle = beamBloom;
    ctx.fillRect(scanX - 18, 0, 36, h);

    const beamGrad = ctx.createLinearGradient(0, 2, 0, h - 2);
    beamGrad.addColorStop(0, 'rgba(245, 158, 11, 0)');
    beamGrad.addColorStop(0.22, 'rgba(251, 191, 36, 0.85)');
    beamGrad.addColorStop(0.5, 'rgba(255, 251, 235, 1)');
    beamGrad.addColorStop(0.78, 'rgba(251, 191, 36, 0.85)');
    beamGrad.addColorStop(1, 'rgba(245, 158, 11, 0)');
    ctx.fillStyle = beamGrad;
    drawRoundedPill(ctx, scanX - 1, 2, 2, h - 4, 1);
    ctx.fill();

    // Travelling laser spark bead oscillating gently along the vertical scanline
    const sparkY = centerY + Math.sin(timeSec * 5.2) * (h * 0.28);
    const sparkGrad = ctx.createRadialGradient(scanX, sparkY, 0.4, scanX, sparkY, 5.5);
    sparkGrad.addColorStop(0, 'rgba(255, 255, 255, 0.96)');
    sparkGrad.addColorStop(0.5, 'rgba(253, 224, 71, 0.58)');
    sparkGrad.addColorStop(1, 'rgba(245, 158, 11, 0)');
    ctx.fillStyle = sparkGrad;
    ctx.beginPath();
    ctx.arc(scanX, sparkY, 5.5, 0, Math.PI * 2);
    ctx.fill();

    // 3. Right half: Staggered glowing rounded golden text bars crystallizing left -> right
    const textBars = computeTranscribingTextBars(timeSec);
    const rightStart = scanX + 9;
    const rightMaxW = Math.max(24, w - rightStart - 8);
    const pillH = 3.8;
    const pillGap = 4.6;
    const totalBarsH = textBars.length * pillH + (textBars.length - 1) * pillGap;
    const topY = (h - totalBarsH) * 0.5;

    textBars.forEach((bar, idx) => {
      const y = topY + idx * (pillH + pillGap);
      const barW = Math.max(7, rightMaxW * bar.fillRatio);

      // Subtle guide track
      ctx.fillStyle = 'rgba(251, 191, 36, 0.08)';
      drawRoundedPill(ctx, rightStart, y, rightMaxW * (idx === 1 ? 0.68 : idx === 2 ? 0.82 : 0.92), pillH, pillH * 0.5);
      ctx.fill();

      // Soft outer optical bloom
      ctx.fillStyle = `rgba(245, 158, 11, ${(0.18 * bar.glow).toFixed(3)})`;
      drawRoundedPill(ctx, rightStart - 1, y - 1.2, barW + 2, pillH + 2.4, pillH);
      ctx.fill();

      // Luminous golden text pill with hot leading edge
      const pillGrad = ctx.createLinearGradient(rightStart, y, rightStart + barW, y);
      pillGrad.addColorStop(0, `rgba(245, 158, 11, ${(0.55 * bar.glow).toFixed(3)})`);
      pillGrad.addColorStop(0.75, `rgba(253, 224, 71, ${(0.92 * bar.glow).toFixed(3)})`);
      pillGrad.addColorStop(1, `rgba(255, 251, 235, ${Math.min(1, 0.98 * bar.glow).toFixed(3)})`);
      ctx.fillStyle = pillGrad;
      drawRoundedPill(ctx, rightStart, y, barW, pillH, pillH * 0.5);
      ctx.fill();
    });

    ctx.restore();
  }
}

export interface InlineVoiceMicOptions {
  api: AgentApiClient;
  store: AppStore;
  getWorkspaceId: () => string;
  inputEl: HTMLInputElement | HTMLTextAreaElement;
  onValueChange?: (nextValue: string) => void;
  title?: string;
}

/**
 * Reusable compact Voice-to-Text microphone button with an Astra-style dark optical
 * floating glass capsule for `recording` (warm-gold live spectrum) and `transcribing`
 * (dot-matrix wave -> vertical amber laser scanline -> glowing rounded text bars).
 */
export function createInlineVoiceMicButton(opts: InlineVoiceMicOptions): HTMLButtonElement {
  let state: VoiceMicState = 'idle';
  let cancelRequested = false;
  let elapsedSec = 0;
  let timerId: number | null = null;
  let stream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  let pcmChunks: Float32Array[] = [];
  let sampleRate = 48000;

  let capsulePortalEl: HTMLElement | null = null;
  let capsuleStage: VoiceOpticalStage | null = null;
  let capsuleTimerEl: HTMLElement | null = null;
  let capsuleStatusEl: HTMLElement | null = null;
  let capsuleHintEl: HTMLElement | null = null;
  let capsuleActionBtnEl: HTMLButtonElement | null = null;
  let capsuleCloseTimerId: number | null = null;

  const btn = el(
    'button',
    {
      className: 'btn btn-ghost btn-xs fleet-voice-mic-btn',
      title: opts.title || '语音输入转文字（点击开始录音，再次点击结束转写）',
      attrs: { type: 'button', 'aria-label': '语音输入转文字' },
    },
    svgIcon('mic', 13)
  );

  const onNativeVoiceLevel = (ev: Event) => {
    if (state !== 'recording' || !capsuleStage) return;
    const detail = (ev as CustomEvent<{ level?: number }>).detail;
    if (typeof detail?.level === 'number') {
      capsuleStage.pushExternalLevel(detail.level);
    }
  };

  const positionCapsule = () => {
    if (!capsulePortalEl || !btn.isConnected) return;
    const btnRect = btn.getBoundingClientRect();
    const capW = capsulePortalEl.offsetWidth || 268;
    const capH = capsulePortalEl.offsetHeight || 48;
    const vw = window.innerWidth || 1200;
    const vh = window.innerHeight || 800;

    let left = btnRect.right - capW;
    if (left < 10) left = Math.min(vw - capW - 10, btnRect.left);
    if (left + capW > vw - 10) left = Math.max(10, vw - capW - 10);

    let top = btnRect.top - capH - 10;
    if (top < 10) {
      top = Math.min(vh - capH - 10, btnRect.bottom + 10);
    }

    capsulePortalEl.style.left = `${Math.round(left)}px`;
    capsulePortalEl.style.top = `${Math.round(top)}px`;
  };

  const onViewportReflow = () => {
    if (state !== 'idle') positionCapsule();
  };

  const destroyCapsuleImmediate = () => {
    if (capsuleCloseTimerId !== null) {
      window.clearTimeout(capsuleCloseTimerId);
      capsuleCloseTimerId = null;
    }
    window.removeEventListener('resize', onViewportReflow);
    window.removeEventListener('scroll', onViewportReflow, true);
    window.removeEventListener('synapse:voice-level', onNativeVoiceLevel);
    if (capsuleStage) {
      capsuleStage.setMode('idle');
      capsuleStage.dispose();
      capsuleStage = null;
    }
    if (capsulePortalEl) {
      capsulePortalEl.remove();
      capsulePortalEl = null;
    }
    capsuleTimerEl = null;
    capsuleStatusEl = null;
    capsuleHintEl = null;
    capsuleActionBtnEl = null;
  };

  const hideCapsuleSmooth = () => {
    if (!capsulePortalEl) return;
    if (capsuleStage) {
      capsuleStage.setMode('idle');
    }
    capsulePortalEl.classList.remove('is-open');
    capsulePortalEl.classList.add('is-closing');
    if (capsuleCloseTimerId !== null) window.clearTimeout(capsuleCloseTimerId);
    capsuleCloseTimerId = window.setTimeout(() => {
      capsuleCloseTimerId = null;
      if (state === 'idle') {
        destroyCapsuleImmediate();
      }
    }, 180);
  };

  const ensureCapsuleMounted = () => {
    if (capsuleCloseTimerId !== null) {
      window.clearTimeout(capsuleCloseTimerId);
      capsuleCloseTimerId = null;
    }
    if (capsulePortalEl && capsulePortalEl.isConnected) {
      capsulePortalEl.classList.remove('is-closing');
      capsulePortalEl.classList.add('is-open');
      positionCapsule();
      return;
    }

    capsuleStage = new VoiceOpticalStage(136, 32, 'voice-optical-canvas');
    capsuleStatusEl = el('span', { className: 'voice-capsule-status', text: '正在聆听' });
    capsuleTimerEl = el('span', { className: 'voice-capsule-timer', text: formatSec(elapsedSec) });
    capsuleHintEl = el('span', { className: 'voice-capsule-hint', text: '点击停止 · Esc 取消' });

    capsuleActionBtnEl = el(
      'button',
      {
        className: 'voice-capsule-stop-btn',
        attrs: { type: 'button', title: '停止录音并转写文字' },
        on: {
          click: (ev) => {
            ev.stopPropagation();
            if (state === 'recording') {
              void stopAndTranscribe();
            } else if (state === 'transcribing') {
              cancel();
            }
          },
        },
      },
      svgIcon('stop', 11)
    );

    const inner = el(
      'div',
      { className: 'voice-optical-capsule-inner' },
      capsuleStage.canvas,
      el(
        'div',
        { className: 'voice-capsule-meta' },
        el('div', { className: 'voice-capsule-top-row' }, capsuleStatusEl, capsuleTimerEl),
        capsuleHintEl
      ),
      capsuleActionBtnEl
    );

    capsulePortalEl = el(
      'div',
      {
        className: 'voice-optical-capsule',
        attrs: { role: 'status', 'aria-live': 'polite' },
      },
      inner
    );
    document.body.appendChild(capsulePortalEl);
    window.addEventListener('resize', onViewportReflow);
    window.addEventListener('scroll', onViewportReflow, true);
    window.addEventListener('synapse:voice-level', onNativeVoiceLevel);
    positionCapsule();
    window.requestAnimationFrame(() => {
      if (capsulePortalEl && state !== 'idle') {
        capsulePortalEl.classList.add('is-open');
        positionCapsule();
      }
    });
  };

  const syncCapsuleState = () => {
    if (state === 'idle') {
      hideCapsuleSmooth();
      return;
    }
    ensureCapsuleMounted();
    if (!capsulePortalEl || !capsuleStage || !capsuleStatusEl || !capsuleTimerEl || !capsuleHintEl || !capsuleActionBtnEl) {
      return;
    }
    capsulePortalEl.dataset.voiceState = state;
    capsuleStage.attachAnalyser(state === 'recording' ? analyser : null);
    capsuleStage.setMode(state);

    if (state === 'recording') {
      capsuleStatusEl.textContent = '正在聆听';
      capsuleTimerEl.textContent = formatSec(elapsedSec);
      capsuleTimerEl.classList.remove('hidden');
      capsuleHintEl.textContent = '点击停止 · Esc 取消';
      capsuleActionBtnEl.title = '停止录音并转写文字';
      replaceContent(capsuleActionBtnEl, svgIcon('stop', 11));
    } else {
      capsuleStatusEl.textContent = '语音转文字';
      capsuleTimerEl.classList.add('hidden');
      capsuleHintEl.textContent = '声波扫描转写中 · Esc';
      capsuleActionBtnEl.title = '取消本次转写';
      replaceContent(capsuleActionBtnEl, svgIcon('close', 11));
    }
    positionCapsule();
  };

  const cleanupBrowser = () => {
    if (processor) {
      try {
        processor.disconnect();
      } catch {
        // ignore
      }
      processor = null;
    }
    if (analyser) {
      try {
        analyser.disconnect();
      } catch {
        // ignore
      }
      analyser = null;
    }
    if (audioCtx) {
      void audioCtx.close().catch(() => {});
      audioCtx = null;
    }
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
  };

  const stopTimer = () => {
    if (timerId !== null) {
      window.clearInterval(timerId);
      timerId = null;
    }
  };

  const renderBtn = () => {
    btn.classList.remove('is-recording', 'is-transcribing');
    if (state === 'recording') {
      btn.classList.add('is-recording');
      btn.title = '点击停止录音并转写文字（Esc 取消）';
      replaceContent(
        btn,
        svgIcon('stop', 12),
        el('span', { className: 'fleet-voice-timer', text: formatSec(elapsedSec) })
      );
    } else if (state === 'transcribing') {
      btn.classList.add('is-transcribing');
      btn.title = '正在光学转写中（点击可取消）';
      replaceContent(btn, svgIcon('activity', 12));
    } else {
      btn.title = opts.title || '语音输入转文字（点击开始录音，再次点击结束转写）';
      replaceContent(btn, svgIcon('mic', 13));
    }
    syncCapsuleState();
  };

  const cancel = () => {
    cancelRequested = true;
    stopTimer();
    cleanupBrowser();
    if (isNativeMacApp() && state === 'recording') {
      void nativeCancelVoiceRecording();
    }
    pcmChunks = [];
    state = 'idle';
    elapsedSec = 0;
    if (activeCancelFn === cancel) activeCancelFn = null;
    window.removeEventListener('keydown', onEscCancel);
    renderBtn();
  };

  const onEscCancel = (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && (state === 'recording' || state === 'transcribing')) {
      ev.preventDefault();
      cancel();
    }
  };

  const insertRecognizedText = (recognized: string) => {
    const clean = recognized.trim();
    if (!clean) return;
    const cur = opts.inputEl.value || '';
    const sep = cur.trim().length > 0 && !/\s$/.test(cur) ? ' ' : '';
    const next = `${cur}${sep}${clean}`;
    opts.inputEl.value = next;
    opts.onValueChange?.(next);
    opts.inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    opts.inputEl.focus();
    try {
      opts.inputEl.setSelectionRange(next.length, next.length);
    } catch {
      // ignore if input type doesn't support selectionRange
    }
  };

  const startRecording = async () => {
    if (activeCancelFn && activeCancelFn !== cancel) {
      activeCancelFn();
    }
    cancelRequested = false;
    elapsedSec = 0;
    pcmChunks = [];

    if (isNativeMacApp()) {
      const res = await nativeStartVoiceRecording();
      if (!res?.ok) {
        opts.store.pushToast(
          'warn',
          res?.permissionDenied ? '需要 macOS 麦克风权限' : '无法启动录音',
          res?.error || '请检查系统麦克风设备与隐私设置'
        );
        if (res?.permissionDenied) nativeOpenMicPrivacySettings();
        return;
      }
      state = 'recording';
      activeCancelFn = cancel;
      window.addEventListener('keydown', onEscCancel);
      renderBtn();
      timerId = window.setInterval(() => {
        if (!btn.isConnected) {
          cancel();
          return;
        }
        elapsedSec += 1;
        if (capsuleTimerEl) capsuleTimerEl.textContent = formatSec(elapsedSec);
        const btnTimer = btn.querySelector('.fleet-voice-timer');
        if (btnTimer) btnTimer.textContent = formatSec(elapsedSec);
      }, 1000);
      return;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      opts.store.pushToast('warn', '无法访问麦克风', '当前运行环境不支持音频采集');
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
      const AudioCtxCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtxCtor) {
        cleanupBrowser();
        opts.store.pushToast('warn', '音频引擎不可用', '当前环境不支持 AudioContext');
        return;
      }
      audioCtx = new AudioCtxCtor();
      sampleRate = audioCtx.sampleRate || 48000;
      const src = audioCtx.createMediaStreamSource(stream);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.72;
      processor = audioCtx.createScriptProcessor(4096, 1, 1);
      processor.onaudioprocess = (ev) => {
        if (state !== 'recording') return;
        pcmChunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
      };
      src.connect(analyser);
      analyser.connect(processor);
      processor.connect(audioCtx.destination);

      state = 'recording';
      activeCancelFn = cancel;
      window.addEventListener('keydown', onEscCancel);
      renderBtn();
      timerId = window.setInterval(() => {
        if (!btn.isConnected) {
          cancel();
          return;
        }
        elapsedSec += 1;
        if (capsuleTimerEl) capsuleTimerEl.textContent = formatSec(elapsedSec);
        const btnTimer = btn.querySelector('.fleet-voice-timer');
        if (btnTimer) btnTimer.textContent = formatSec(elapsedSec);
      }, 1000);
    } catch (err) {
      cleanupBrowser();
      opts.store.pushToast('warn', '麦克风权限受限', err instanceof Error ? err.message : String(err));
    }
  };

  const stopAndTranscribe = async () => {
    if (state !== 'recording') return;
    stopTimer();
    let audioBase64 = '';

    if (isNativeMacApp()) {
      state = 'transcribing';
      renderBtn();
      const stopped = await nativeStopVoiceRecording();
      if (!stopped?.ok || !stopped.audioBase64) {
        cancel();
        opts.store.pushToast('warn', '录音结束异常', stopped?.error || '未采集到有效音频');
        return;
      }
      audioBase64 = stopped.audioBase64;
    } else {
      const chunks = pcmChunks.slice();
      const sr = sampleRate;
      cleanupBrowser();
      pcmChunks = [];
      if (chunks.length === 0) {
        cancel();
        return;
      }
      state = 'transcribing';
      renderBtn();
      audioBase64 = bytesToBase64(encodeFloat32ToPcm16Wav(chunks, sr, 16000));
    }

    if (cancelRequested) {
      cancel();
      return;
    }

    try {
      const wsId = opts.getWorkspaceId();
      if (!wsId) {
        throw new Error('请先选择工作区后再使用语音转写');
      }
      const tr = await opts.api.transcribeVoice(wsId, audioBase64);
      if (cancelRequested) return;
      const text = String(tr?.text || '').trim();
      if (text) {
        insertRecognizedText(text);
        opts.store.pushToast('success', '语音转写完成', `${tr?.provider || 'Whisper'} · ${text.slice(0, 36)}`);
      } else {
        opts.store.pushToast('info', '未识别到清晰人声', '请靠近麦克风重试或检查语音设置');
      }
    } catch (err) {
      if (!cancelRequested) {
        opts.store.pushToast('warn', '语音转写失败', err instanceof Error ? err.message : String(err));
      }
    } finally {
      state = 'idle';
      elapsedSec = 0;
      if (activeCancelFn === cancel) activeCancelFn = null;
      window.removeEventListener('keydown', onEscCancel);
      renderBtn();
    }
  };

  btn.addEventListener('click', () => {
    if (state === 'recording') {
      void stopAndTranscribe();
    } else if (state === 'transcribing') {
      cancel();
    } else {
      void startRecording();
    }
  });

  return btn;
}
