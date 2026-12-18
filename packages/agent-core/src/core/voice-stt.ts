import * as cp from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import type { ResolvedLang, SttMode, SynapseSettings } from '@synapse/shared-protocol';
import { getAugmentedEnv } from './env';

export type VoiceSttErrorCode =
  | 'STT_NOT_CONFIGURED'
  | 'STT_API_ERROR'
  | 'STT_CLI_ERROR'
  | 'WEBSPEECH_UNAVAILABLE'
  | 'ABORTED';

export class VoiceSttError extends Error {
  constructor(
    public readonly code: VoiceSttErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'VoiceSttError';
  }
}

export interface LocalWhisperCliInfo {
  bin: string;
  flavor: 'whisper-cli' | 'mlx_whisper' | 'whisper' | 'custom';
}

export interface SttEndpointConfig {
  url: string;
  apiKey: string;
  model: string;
  style: 'openai' | 'whispercpp';
}

export interface VoiceTranscriptionResult {
  text: string;
  provider: string;
}

export interface WavEnergyReport {
  isPcm16: boolean;
  peak: number;
  rms: number;
  hasSpeech: boolean;
}

/**
 * Measure 16-bit PCM WAV amplitude before invoking Whisper so dead air never triggers hallucinations.
 */
export function analyzeWavSpeechEnergy(wavBytes: Uint8Array): WavEnergyReport {
  if (!wavBytes || wavBytes.byteLength < 44) {
    return { isPcm16: false, peak: 0, rms: 0, hasSpeech: true };
  }
  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
  const riff = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  const wave = String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11));
  if (riff !== 'RIFF' || wave !== 'WAVE') {
    return { isPcm16: false, peak: 0, rms: 0, hasSpeech: true };
  }

  let audioFormat = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;
  let offset = 12;
  while (offset + 8 <= wavBytes.byteLength) {
    const id = String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3)
    );
    const size = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;
    if (id === 'fmt ' && size >= 16 && bodyStart + 16 <= wavBytes.byteLength) {
      audioFormat = view.getUint16(bodyStart, true);
      bitsPerSample = view.getUint16(bodyStart + 14, true);
    } else if (id === 'data') {
      dataStart = bodyStart;
      dataSize = Math.min(size, wavBytes.byteLength - bodyStart);
      break;
    }
    offset = bodyStart + size + (size % 2);
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || dataStart < 0 || dataSize < 2) {
    return { isPcm16: false, peak: 0, rms: 0, hasSpeech: true };
  }

  const sampleCount = Math.floor(dataSize / 2);
  let peak = 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const norm = view.getInt16(dataStart + i * 2, true) / 32768;
    const abs = Math.abs(norm);
    if (abs > peak) peak = abs;
    sumSq += norm * norm;
  }
  const rms = sampleCount > 0 ? Math.sqrt(sumSq / sampleCount) : 0;
  return {
    isPcm16: true,
    peak,
    rms,
    hasSpeech: peak >= 0.008 && rms >= 0.0012,
  };
}

export function filterSttHallucinations(raw: string): string {
  const cleaned = String(raw || '')
    .replace(/\[\d{2}:\d{2}:\d{2}\.\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}\.\d{3}\]\s*/g, '')
    .replace(/\[(?:BLANK_AUDIO|speaking in foreign language|foreign language|inaudible|音乐|掌声|静音|沉默)\]/gi, '')
    .replace(
      /[(（](?:music|applause|laughter|silence|inaudible|blank audio|speaking(?:\s+in)?\s+foreign\s+language|foreign\s+language|音乐|掌声|静音)[)）]/gi,
      ''
    )
    .replace(/^以下是简体中文普通话(?:，包含[^。]+)?[。.:：]?\s*/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!cleaned) return '';
  const exactNoise = [
    /^你不想要我吗[？?。!！]*$/,
    /^(?:谢谢大家|谢谢观看|感谢观看|感谢收看|请不吝点赞)[。!！.]*$/,
    /^(?:字幕由|By\s+)[A-Za-z0-9_\u4e00-\u9fa5\s]{1,24}(?:提供|制作)?[。!！.]*$/i,
    /^(?:Thank you for watching|Thanks for watching|Bye\.?)[.!！]*$/i,
  ];
  if (exactNoise.some((re) => re.test(cleaned))) return '';
  return cleaned;
}

export function encodePcm16Wav(samples: Float32Array, sampleRate = 16000): Uint8Array {
  const numSamples = samples.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // Linear PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample
  writeAscii(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] || 0));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

export function resampleMonoFloat32(
  channels: Float32Array[],
  sourceRate: number,
  targetRate = 16000
): Float32Array {
  if (!channels.length || channels[0].length === 0) return new Float32Array(0);
  const len = channels[0].length;
  const mono = new Float32Array(len);
  const count = channels.length;
  for (let i = 0; i < len; i += 1) {
    let sum = 0;
    for (let c = 0; c < count; c += 1) {
      sum += channels[c][i] || 0;
    }
    mono[i] = sum / count;
  }

  if (sourceRate === targetRate || sourceRate <= 0) return mono;

  const outLen = Math.max(1, Math.round((len * targetRate) / sourceRate));
  const out = new Float32Array(outLen);
  const ratio = sourceRate / targetRate;
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = mono[idx] ?? 0;
    const s1 = mono[Math.min(len - 1, idx + 1)] ?? s0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

export async function audioBlobToWav16k(blob: Blob): Promise<Uint8Array> {
  const arrBuf = await blob.arrayBuffer();
  const winAny = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const Ctor = winAny.AudioContext || winAny.webkitAudioContext;
  if (!Ctor) {
    throw new VoiceSttError('STT_CLI_ERROR', 'AudioContext is unavailable in this environment.');
  }
  const ctx = new Ctor();
  try {
    const decoded = await ctx.decodeAudioData(arrBuf.slice(0));
    const channels: Float32Array[] = [];
    for (let c = 0; c < decoded.numberOfChannels; c += 1) {
      channels.push(decoded.getChannelData(c));
    }
    const mono16k = resampleMonoFloat32(channels, decoded.sampleRate, 16000);
    return encodePcm16Wav(mono16k, 16000);
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

export function buildMultipartAudioBody(
  wavBytes: Uint8Array,
  fields: Record<string, string>,
  fileField: { name?: string; filename?: string; contentType?: string } = {}
): { contentType: string; body: Uint8Array } {
  const boundary = `----SynapseVoice${Date.now().toString(16)}${Math.random().toString(16).slice(2, 10)}`;
  const chunks: Uint8Array[] = [];
  const pushStr = (s: string) => chunks.push(Buffer.from(s, 'utf-8'));

  for (const [k, v] of Object.entries(fields)) {
    if (!v) continue;
    pushStr(`--${boundary}\r\n`);
    pushStr(`Content-Disposition: form-data; name="${k}"\r\n\r\n`);
    pushStr(`${v}\r\n`);
  }

  const fName = fileField.name || 'file';
  const fFilename = fileField.filename || 'voice.wav';
  const fType = fileField.contentType || 'audio/wav';
  pushStr(`--${boundary}\r\n`);
  pushStr(`Content-Disposition: form-data; name="${fName}"; filename="${fFilename}"\r\n`);
  pushStr(`Content-Type: ${fType}\r\n\r\n`);
  chunks.push(wavBytes);
  pushStr(`\r\n--${boundary}--\r\n`);

  const body = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
  };
}

export function resolveLocalWhisperCli(explicitCommandPath?: string): LocalWhisperCliInfo | null {
  const home = os.homedir();
  const explicit = (explicitCommandPath || '').trim();
  if (explicit) {
    const firstToken = explicit.split(/\s+/)[0].replace(/^~/, home);
    if (fs.existsSync(firstToken)) {
      const base = path.basename(firstToken).toLowerCase();
      const flavor = base.includes('whisper-cli') || base.includes('whisper-cpp')
        ? 'whisper-cli'
        : base.includes('mlx')
          ? 'mlx_whisper'
          : base === 'whisper'
            ? 'whisper'
            : 'custom';
      return { bin: firstToken, flavor };
    }
  }

  const env = getAugmentedEnv();
  const sep = process.platform === 'win32' ? ';' : ':';
  const extraDirs = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.pyenv', 'shims'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  const dirs = [...extraDirs, ...(env.PATH || '').split(sep)].filter(Boolean);
  const specs: Array<{ names: string[]; flavor: LocalWhisperCliInfo['flavor'] }> = [
    {
      names: process.platform === 'win32' ? ['whisper-cli.exe', 'whisper-cli', 'whisper-cpp.exe'] : ['whisper-cli', 'whisper-cpp'],
      flavor: 'whisper-cli',
    },
    { names: ['mlx_whisper'], flavor: 'mlx_whisper' },
    { names: process.platform === 'win32' ? ['whisper.exe', 'whisper'] : ['whisper'], flavor: 'whisper' },
  ];

  for (const spec of specs) {
    for (const dir of dirs) {
      for (const name of spec.names) {
        const candidate = path.join(dir, name);
        if (fs.existsSync(candidate)) {
          return { bin: candidate, flavor: spec.flavor };
        }
      }
    }
  }
  return null;
}

export function resolveLocalWhisperModel(explicitModelPath?: string): string | null {
  const home = os.homedir();
  const explicit = (explicitModelPath || '').trim().replace(/^~/, home);
  if (explicit && fs.existsSync(explicit)) return explicit;

  const modelDirs = [
    path.join(home, '.synapse-bridge', 'models'),
    path.join(home, '.cache', 'whisper'),
    path.join(home, '.local', 'share', 'whisper-cpp'),
    '/opt/homebrew/share/whisper-cpp',
    '/usr/local/share/whisper-cpp',
  ];
  const preferredNames = [
    'ggml-large-v3-turbo-q5_0.bin',
    'ggml-large-v3-turbo.bin',
    'ggml-medium-q5_0.bin',
    'ggml-medium.bin',
    'ggml-small.bin',
    'ggml-small-q5_1.bin',
    'ggml-base.bin',
    'ggml-base-q5_1.bin',
    'ggml-tiny.bin',
  ];

  for (const dir of modelDirs) {
    for (const fileName of preferredNames) {
      const fp = path.join(dir, fileName);
      if (fs.existsSync(fp)) return fp;
    }
    if (fs.existsSync(dir)) {
      try {
        const files = fs.readdirSync(dir).filter((f) => /^ggml-.*\.bin$/i.test(f));
        const multi = files.find((f) => !/\.en(?:-q\d_\d)?\.bin$/i.test(f));
        const anyBin = multi || files[0];
        if (anyBin) return path.join(dir, anyBin);
      } catch {
        // ignore unreadable model dirs
      }
    }
  }
  return null;
}

export function resolveSttEndpointConfig(settings: Partial<SynapseSettings>): SttEndpointConfig | null {
  const explicitUrl = (settings.sttBaseUrl || '').trim().replace(/\/+$/, '');
  const sttKey = (settings.sttApiKey || '').trim();
  const chatBase = (settings.apiBaseUrl || '').trim().replace(/\/+$/, '');
  const chatKey = (settings.apiKey || '').trim();
  const model = (settings.sttModel || '').trim() || 'whisper-1';

  const normalizeEndpoint = (raw: string): { url: string; style: 'openai' | 'whispercpp' } => {
    if (/\/inference$/i.test(raw)) {
      return { url: raw, style: 'whispercpp' };
    }
    if (/\/audio\/transcriptions$/i.test(raw)) {
      return { url: raw, style: 'openai' };
    }
    return { url: `${raw}/audio/transcriptions`, style: 'openai' };
  };

  if (explicitUrl) {
    const norm = normalizeEndpoint(explicitUrl);
    return { url: norm.url, apiKey: sttKey || chatKey, model, style: norm.style };
  }
  if (sttKey) {
    return {
      url: 'https://api.openai.com/v1/audio/transcriptions',
      apiKey: sttKey,
      model,
      style: 'openai',
    };
  }
  if (chatKey && chatBase && !/:11434(\/|$)/i.test(chatBase)) {
    const norm = normalizeEndpoint(chatBase);
    return { url: norm.url, apiKey: chatKey, model, style: norm.style };
  }
  return null;
}

async function postMultipartAudio(
  endpoint: SttEndpointConfig,
  wavBytes: Uint8Array,
  language: string,
  signal?: AbortSignal
): Promise<string> {
  const fields: Record<string, string> =
    endpoint.style === 'whispercpp'
      ? {
          response_format: 'json',
          ...(language && language !== 'auto' ? { language } : {}),
        }
      : {
          model: endpoint.model || 'whisper-1',
          response_format: 'json',
          ...(language && language !== 'auto' ? { language } : {}),
        };

  const { contentType, body } = buildMultipartAudioBody(wavBytes, fields, {
    name: 'file',
    filename: 'voice.wav',
    contentType: 'audio/wav',
  });

  const parsedUrl = new URL(endpoint.url);
  const transport = parsedUrl.protocol === 'http:' ? http : https;

  const rawText = await new Promise<string>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new VoiceSttError('ABORTED', 'Voice transcription aborted.'));
      return;
    }

    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'Content-Length': String(body.byteLength),
    };
    if (endpoint.apiKey) {
      headers.Authorization = `Bearer ${endpoint.apiKey}`;
    }

    const req = transport.request(
      parsedUrl,
      { method: 'POST', headers, timeout: 45000 },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          const status = res.statusCode || 0;
          if (status < 200 || status >= 300) {
            reject(
              new VoiceSttError(
                'STT_API_ERROR',
                `HTTP ${status}: ${text.slice(0, 280)}`
              )
            );
            return;
          }
          resolve(text);
        });
      }
    );

    const onAbort = () => {
      req.destroy();
      reject(new VoiceSttError('ABORTED', 'Voice transcription aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    req.on('error', (err) => {
      signal?.removeEventListener('abort', onAbort);
      reject(new VoiceSttError('STT_API_ERROR', err.message));
    });
    req.on('timeout', () => {
      req.destroy();
      reject(new VoiceSttError('STT_API_ERROR', 'STT API request timed out.'));
    });

    req.write(Buffer.from(body));
    req.end();
  });

  try {
    const json = JSON.parse(rawText) as { text?: string; error?: { message?: string } };
    if (typeof json.text === 'string') return json.text.trim();
    if (json.error?.message) {
      throw new VoiceSttError('STT_API_ERROR', json.error.message);
    }
  } catch (err) {
    if (err instanceof VoiceSttError) throw err;
  }
  return rawText.trim();
}

async function runLocalWhisperCli(
  cli: LocalWhisperCliInfo,
  wavBytes: Uint8Array,
  settings: Partial<SynapseSettings>,
  signal?: AbortSignal
): Promise<string> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'synapse-stt-'));
  const wavPath = path.join(tmpDir, 'recording.wav');
  fs.writeFileSync(wavPath, wavBytes);

  const lang = settings.sttLanguage && settings.sttLanguage !== 'auto' ? settings.sttLanguage : '';
  const modelPath = resolveLocalWhisperModel(settings.sttModelPath);
  const modelName = (settings.sttModel || '').trim();

  let args: string[] = [];
  if (cli.flavor === 'whisper-cli') {
    if (!modelPath) {
      throw new VoiceSttError(
        'STT_NOT_CONFIGURED',
        'Local whisper-cli found, but no ggml-*.bin model file was located.'
      );
    }
    args = ['-f', wavPath, '-m', modelPath, '-nt', '-np', '-nth', '0.65', '-et', '2.4'];
    // Never trust Node 21+ globalThis.navigator.language (always 'en-US' under LaunchServices).
    // Detect real OS locale cleanly so Chinese Macs default to '-l zh' instead of forcing '-l en'!
    let effectiveLang = lang;
    if (!effectiveLang) {
      if (settings.language === 'en') {
        effectiveLang = 'en';
      } else if (settings.language === 'zh') {
        effectiveLang = 'zh';
      } else {
        let osLocale = String(process.env.LC_ALL || process.env.LANG || '');
        if (process.platform === 'darwin' && !osLocale.toLowerCase().startsWith('zh')) {
          try {
            osLocale = cp.execFileSync('defaults', ['read', '-g', 'AppleLocale'], {
              timeout: 800,
              stdio: ['ignore', 'pipe', 'ignore'],
            })
              .toString('utf8')
              .trim();
          } catch {
            // fallback to auto
          }
        }
        if (/^zh/i.test(osLocale)) {
          effectiveLang = 'zh';
        } else {
          effectiveLang = 'auto';
        }
      }
    }
    args.push('-l', effectiveLang);
    if (effectiveLang === 'zh') {
      args.push(
        '--prompt',
        '以下是简体中文普通话，包含 VeloSwarm、Obsidian、AI、Agent、MCP、GitHub 等常见术语。'
      );
    }
  } else if (cli.flavor === 'mlx_whisper') {
    args = [wavPath, '--output-format', 'txt', '--output-dir', tmpDir];
    if (modelName && modelName !== 'whisper-1') args.push('--model', modelName);
    if (lang) args.push('--language', lang);
  } else if (cli.flavor === 'whisper') {
    args = [wavPath, '--output_format', 'txt', '--output_dir', tmpDir];
    if (modelName && modelName !== 'whisper-1') args.push('--model', modelName);
    if (lang) args.push('--language', lang);
  } else {
    const rawTokens = (settings.sttCommandPath || '').trim().split(/\s+/).slice(1);
    const hasPlaceholder = rawTokens.some((t) => t.includes('{wav}'));
    args = rawTokens.map((t) => t.replace('{wav}', wavPath));
    if (!hasPlaceholder) args.push(wavPath);
  }

  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new VoiceSttError('ABORTED', 'Voice transcription aborted.'));
        return;
      }
      const env = getAugmentedEnv(settings.proxyUrl || '');
      const child = cp.spawn(cli.bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let outAcc = '';
      let errAcc = '';

      const onAbort = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        reject(new VoiceSttError('ABORTED', 'Voice transcription aborted.'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout?.on('data', (d: Buffer) => {
        outAcc += d.toString('utf-8');
      });
      child.stderr?.on('data', (d: Buffer) => {
        errAcc += d.toString('utf-8');
      });
      child.on('error', (err) => {
        signal?.removeEventListener('abort', onAbort);
        reject(new VoiceSttError('STT_CLI_ERROR', err.message));
      });
      child.on('close', (code) => {
        signal?.removeEventListener('abort', onAbort);
        if (code !== 0) {
          reject(new VoiceSttError('STT_CLI_ERROR', (errAcc || outAcc || `exit ${code}`).trim().slice(0, 320)));
          return;
        }
        resolve(outAcc);
      });
    });

    const txtPath = path.join(tmpDir, 'recording.txt');
    const fileText = fs.existsSync(txtPath) ? fs.readFileSync(txtPath, 'utf-8') : '';
    return filterSttHallucinations(fileText || stdout);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
}

export async function transcribeAudioBuffer(
  wavBytes: Uint8Array,
  settings: Partial<SynapseSettings>,
  options: { signal?: AbortSignal } = {}
): Promise<VoiceTranscriptionResult> {
  const mode: SttMode = settings.sttMode || 'auto';
  const lang = settings.sttLanguage || 'auto';
  const endpoint = resolveSttEndpointConfig(settings);
  const localCli = resolveLocalWhisperCli(settings.sttCommandPath);

  const energy = analyzeWavSpeechEnergy(wavBytes);
  if (energy.isPcm16 && !energy.hasSpeech) {
    return { text: '', provider: 'silence-gate' };
  }

  if (mode === 'api') {
    if (!endpoint) {
      throw new VoiceSttError('STT_NOT_CONFIGURED', 'Whisper API endpoint or API key is not configured.');
    }
    const text = filterSttHallucinations(await postMultipartAudio(endpoint, wavBytes, lang, options.signal));
    return { text, provider: endpoint.style === 'whispercpp' ? 'Whisper Server' : 'Whisper API' };
  }

  if (mode === 'local') {
    if (!localCli) {
      throw new VoiceSttError('STT_NOT_CONFIGURED', 'No local whisper CLI detected.');
    }
    const text = await runLocalWhisperCli(localCli, wavBytes, settings, options.signal);
    return { text, provider: localCli.flavor };
  }

  if (endpoint) {
    try {
      const text = filterSttHallucinations(await postMultipartAudio(endpoint, wavBytes, lang, options.signal));
      return { text, provider: endpoint.style === 'whispercpp' ? 'Whisper Server' : 'Whisper API' };
    } catch (apiErr) {
      if (apiErr instanceof VoiceSttError && apiErr.code === 'ABORTED') {
        throw apiErr;
      }
      if (localCli && (localCli.flavor !== 'whisper-cli' || resolveLocalWhisperModel(settings.sttModelPath))) {
        const text = await runLocalWhisperCli(localCli, wavBytes, settings, options.signal);
        return { text, provider: localCli.flavor };
      }
      throw apiErr;
    }
  }

  if (localCli) {
    const text = await runLocalWhisperCli(localCli, wavBytes, settings, options.signal);
    return { text, provider: localCli.flavor };
  }

  throw new VoiceSttError(
    'STT_NOT_CONFIGURED',
    'No Whisper API endpoint or local whisper CLI configured.'
  );
}

export function getVoiceBackendHint(settings: Partial<SynapseSettings>, lang: ResolvedLang): string {
  const endpoint = resolveSttEndpointConfig(settings);
  const localCli = resolveLocalWhisperCli(settings.sttCommandPath);
  const localModel = resolveLocalWhisperModel(settings.sttModelPath);
  if (endpoint) {
    return lang === 'zh'
      ? `语音输入就绪（API：${endpoint.model}），点击开始录音`
      : `Voice ready (API: ${endpoint.model}), click to record`;
  }
  if (localCli && (localCli.flavor !== 'whisper-cli' || localModel)) {
    return lang === 'zh'
      ? `本地离线语音已就绪（${path.basename(localCli.bin)}），点击开始说话`
      : `Offline voice ready (${path.basename(localCli.bin)}), click to speak`;
  }
  return lang === 'zh'
    ? '点击录音（支持 Whisper API / 本地 whisper-cli；未配置可试录保存音频）'
    : 'Click to record voice (Whisper API / local whisper-cli; or save .wav clip)';
}
