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

type VoiceMicState = 'idle' | 'recording' | 'transcribing';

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

export interface InlineVoiceMicOptions {
  api: AgentApiClient;
  store: AppStore;
  getWorkspaceId: () => string;
  inputEl: HTMLInputElement | HTMLTextAreaElement;
  onValueChange?: (nextValue: string) => void;
  title?: string;
}

/**
 * Reusable compact Voice-to-Text microphone button for any Fleet input/textarea.
 * Supports macOS native AVAudioEngine capture and browser WebAudio WAV fallback,
 * posting 16kHz PCM WAV to `/v1/workspaces/:id/voice/transcribe` (Chinese-first Whisper STT).
 */
export function createInlineVoiceMicButton(opts: InlineVoiceMicOptions): HTMLButtonElement {
  let state: VoiceMicState = 'idle';
  let cancelRequested = false;
  let elapsedSec = 0;
  let timerId: number | null = null;
  let stream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let processor: ScriptProcessorNode | null = null;
  let pcmChunks: Float32Array[] = [];
  let sampleRate = 48000;

  const btn = el(
    'button',
    {
      className: 'btn btn-ghost btn-xs fleet-voice-mic-btn',
      title: opts.title || '语音输入转文字（点击开始录音，再次点击结束转写）',
      attrs: { type: 'button', 'aria-label': '语音输入转文字' },
    },
    svgIcon('mic', 13)
  );

  const cleanupBrowser = () => {
    if (processor) {
      try {
        processor.disconnect();
      } catch {
        // ignore
      }
      processor = null;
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
      btn.title = '正在语音转写中（点击可取消）';
      replaceContent(btn, svgIcon('activity', 12), el('span', { text: '转写...' }));
    } else {
      btn.title = opts.title || '语音输入转文字（点击开始录音，再次点击结束转写）';
      replaceContent(btn, svgIcon('mic', 13));
    }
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
        renderBtn();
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
      processor = audioCtx.createScriptProcessor(4096, 1, 1);
      processor.onaudioprocess = (ev) => {
        if (state !== 'recording') return;
        pcmChunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
      };
      src.connect(processor);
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
        renderBtn();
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
