import type { ChatImageAttachment } from '@synapse/shared-protocol';

interface WebkitNativeBridge {
  messageHandlers?: {
    synapseNative?: {
      postMessage: (msg: unknown) => void;
    };
  };
}

declare global {
  interface Window {
    webkit?: WebkitNativeBridge;
    __synapseNativeResolve?: (id: string, payload: unknown) => void;
  }
}

const pendingCalls = new Map<string, (payload: unknown) => void>();
let seq = 0;

if (typeof window !== 'undefined') {
  window.__synapseNativeResolve = (id: string, payload: unknown) => {
    const resolver = pendingCalls.get(id);
    if (resolver) {
      pendingCalls.delete(id);
      resolver(payload);
    }
  };
}

export function isNativeMacApp(): boolean {
  return Boolean(typeof window !== 'undefined' && window.webkit?.messageHandlers?.synapseNative);
}

export function isLocalDesktopHost(): boolean {
  if (typeof window === 'undefined') return false;
  const host = (window.location?.hostname || '').toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

export function supportsLocalDesktopActions(): boolean {
  return isNativeMacApp() || isLocalDesktopHost();
}

export function getPlatformFileManagerLabel(locale: 'zh-CN' | 'en-US' = 'zh-CN'): string {
  const nav = typeof navigator !== 'undefined' ? `${navigator.platform || ''} ${navigator.userAgent || ''}` : '';
  const isMac = /mac/i.test(nav) || isNativeMacApp();
  const isWin = /win/i.test(nav);
  if (locale === 'en-US') {
    if (isMac) return 'Finder';
    if (isWin) return 'File Explorer';
    return 'Files';
  }
  if (isMac) return '访达';
  if (isWin) return '资源管理器';
  return '文件管理器';
}

function invokeNative<T>(action: string, payload: Record<string, unknown> = {}): Promise<T | null> {
  if (!isNativeMacApp()) {
    return Promise.resolve(null);
  }
  const id = `nc_${Date.now().toString(36)}_${++seq}`;
  return new Promise<T | null>((resolve) => {
    const timer = window.setTimeout(() => {
      pendingCalls.delete(id);
      resolve(null);
    }, 60_000);
    pendingCalls.set(id, (res) => {
      window.clearTimeout(timer);
      resolve((res as T) ?? null);
    });
    try {
      window.webkit?.messageHandlers?.synapseNative?.postMessage({ id, action, payload });
    } catch {
      window.clearTimeout(timer);
      pendingCalls.delete(id);
      resolve(null);
    }
  });
}

export async function nativePickFolder(): Promise<string | null> {
  if (isNativeMacApp()) {
    const res = await invokeNative<{ path?: string | null }>('pickFolder');
    return res && typeof res.path === 'string' && res.path ? res.path : null;
  }
  if (isLocalDesktopHost()) {
    try {
      const resp = await fetch('/api/local/pick-folder', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (!resp.ok) return null;
      const data = (await resp.json()) as { path?: string | null };
      return data && typeof data.path === 'string' && data.path ? data.path : null;
    } catch {
      return null;
    }
  }
  return null;
}

export async function nativePickFile(
  extensions?: string[]
): Promise<{ path: string; name: string; content: string } | null> {
  const res = await invokeNative<{ path?: string | null; name?: string; content?: string }>(
    'pickFile',
    { extensions: extensions || [] }
  );
  if (!res || typeof res.path !== 'string' || !res.path) return null;
  return {
    path: res.path,
    name: res.name || res.path.split('/').pop() || 'file',
    content: res.content || '',
  };
}

export interface NativeBiometricAuthResult {
  ok: boolean;
  method?: 'touchid' | 'faceid' | 'opticid' | 'passcode';
  cancelled?: boolean;
  unavailable?: boolean;
  error?: string;
}

export async function nativeAuthenticateBiometrics(
  reason: string
): Promise<NativeBiometricAuthResult | null> {
  return invokeNative<NativeBiometricAuthResult>('authenticateBiometrics', { reason });
}

export async function nativeSaveFile(opts: {
  defaultName: string;
  content: string;
  extensions?: string[];
}): Promise<{ ok: boolean; cancelled?: boolean; path?: string; name?: string; error?: string } | null> {
  return invokeNative('saveFile', opts);
}

export function nativeRevealInFinder(targetPath: string): void {
  if (isNativeMacApp()) {
    void invokeNative('revealInFinder', { path: targetPath });
    return;
  }
  if (isLocalDesktopHost() && targetPath) {
    void fetch('/api/local/reveal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: targetPath }),
    }).catch(() => {});
  }
}

export function nativeOpenExternal(url: string): void {
  if (isNativeMacApp()) {
    void invokeNative('openExternal', { url });
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export function nativeSetAppearance(mode: 'light' | 'dark' | 'system'): void {
  void invokeNative('setAppearance', { mode });
}

export function nativeStartWindowDrag(): void {
  if (!isNativeMacApp()) return;
  try {
    window.webkit?.messageHandlers?.synapseNative?.postMessage({
      id: '',
      action: 'startWindowDrag',
      payload: {},
    });
  } catch {
    // ignore
  }
}

export function nativeToggleWindowZoom(): void {
  if (!isNativeMacApp()) return;
  try {
    window.webkit?.messageHandlers?.synapseNative?.postMessage({
      id: '',
      action: 'toggleWindowZoom',
      payload: {},
    });
  } catch {
    // ignore
  }
}

export async function nativeCopyText(text: string): Promise<boolean> {
  if (!isNativeMacApp()) return false;
  const res = await invokeNative<{ ok?: boolean }>('copyText', { text });
  return Boolean(res?.ok);
}

export async function nativeSaveClipboardImage(opts: {
  workspaceBasePath: string;
  name: string;
  mimeType: string;
  dataBase64: string;
}): Promise<ChatImageAttachment | null> {
  const res = await invokeNative<ChatImageAttachment & { error?: string }>(
    'saveClipboardImage',
    opts
  );
  if (!res || res.error || !res.id) return null;
  return res;
}

export async function nativeRestartDaemon(): Promise<boolean> {
  const res = await invokeNative<{ ok?: boolean }>('restartDaemon');
  return Boolean(res?.ok);
}

export function nativeNotify(title: string, message: string): void {
  void invokeNative('notify', { title, message });
}

export function nativeSetDockBadge(count: number): void {
  void invokeNative('setDockBadge', { count });
}

export interface NativeSkillItem {
  id: string;
  cmd: string;
  name: string;
  description: string;
  argumentHint?: string;
  source:
    | 'app-builtin'
    | 'app-custom'
    | 'workflow'
    | 'workspace-skill'
    | 'claude-cmd'
    | 'agents-skill'
    | 'workbuddy-skill'
    | 'codex-skill'
    | 'agy-skill';
  sourceLabel?: string;
  category?: string;
  path: string;
  prompt: string;
  enabled: boolean;
  editable: boolean;
  deletable: boolean;
  workflowId?: string;
}

export interface NativeSkillsListResult {
  ok: boolean;
  skillsDir: string;
  bundleSkillsDir: string;
  skills: NativeSkillItem[];
}

export async function nativeListSkills(workspaceBasePath = ''): Promise<NativeSkillsListResult | null> {
  const res = await invokeNative<NativeSkillsListResult>('listSkills', { workspaceBasePath });
  if (!res || !Array.isArray(res.skills)) return null;
  return res;
}

export async function nativeSaveSkill(opts: {
  name: string;
  slug?: string;
  description?: string;
  argumentHint?: string;
  prompt?: string;
  originalPath?: string;
  workspaceBasePath?: string;
}): Promise<{ ok: boolean; error?: string; cmd?: string; path?: string; skill?: NativeSkillItem; skills?: NativeSkillItem[] } | null> {
  return invokeNative('saveSkill', opts);
}

export async function nativeDeleteSkill(
  path: string,
  id: string,
  workspaceBasePath = ''
): Promise<{ ok: boolean; error?: string; skills?: NativeSkillItem[] } | null> {
  return invokeNative('deleteSkill', { path, id, workspaceBasePath });
}

export async function nativeToggleSkill(
  id: string,
  enabled: boolean
): Promise<{ ok: boolean; id: string; enabled: boolean } | null> {
  return invokeNative('toggleSkill', { id, enabled });
}

export async function nativeImportSkill(
  workspaceBasePath = ''
): Promise<{ ok: boolean; cancelled?: boolean; error?: string; cmd?: string; path?: string; skill?: NativeSkillItem; skills?: NativeSkillItem[] } | null> {
  return invokeNative('importSkillFile', { workspaceBasePath });
}

export function nativeOpenSkillsFolder(): void {
  void invokeNative('openSkillsFolder');
}

export type ProjectTemplateKind = 'code-repo' | 'knowledge-vault' | 'empty';

export async function nativeCreateProject(opts: {
  parentDir: string;
  name: string;
  template: ProjectTemplateKind;
  initGit: boolean;
  description?: string;
}): Promise<{
  ok: boolean;
  error?: string;
  path?: string;
  name?: string;
  kind?: 'vscode' | 'folder';
  gitInitialized?: boolean;
} | null> {
  return invokeNative('createProjectFolder', opts);
}

export async function nativeGetLaunchAtLogin(): Promise<boolean> {
  const res = await invokeNative<{ enabled?: boolean }>('getLaunchAtLogin');
  return Boolean(res?.enabled);
}

export async function nativeSetLaunchAtLogin(enabled: boolean): Promise<boolean> {
  const res = await invokeNative<{ ok?: boolean; enabled?: boolean }>('setLaunchAtLogin', { enabled });
  return Boolean(res?.enabled);
}

export interface NativeVoiceStartResult {
  ok: boolean;
  error?: string;
  permissionDenied?: boolean;
}

export interface NativeVoiceStopResult {
  ok: boolean;
  audioBase64?: string;
  durationMs?: number;
  byteLength?: number;
  error?: string;
}

export interface NativeVoiceTranscribeResult {
  ok: boolean;
  text?: string;
  provider?: string;
  error?: string;
}

export interface NativeVoiceSnapshotResult {
  ok: boolean;
  empty?: boolean;
  audioBase64?: string;
  byteLength?: number;
}

export async function nativeStartVoiceRecording(): Promise<NativeVoiceStartResult | null> {
  return invokeNative<NativeVoiceStartResult>('startVoiceRecording');
}

export async function nativeStopVoiceRecording(): Promise<NativeVoiceStopResult | null> {
  return invokeNative<NativeVoiceStopResult>('stopVoiceRecording');
}

export async function nativeSnapshotVoiceRecording(): Promise<NativeVoiceSnapshotResult | null> {
  return invokeNative<NativeVoiceSnapshotResult>('snapshotVoiceRecording');
}

export async function nativeCancelVoiceRecording(): Promise<boolean> {
  const res = await invokeNative<{ ok?: boolean }>('cancelVoiceRecording');
  return Boolean(res?.ok);
}

export async function nativeTranscribeWavLocal(
  audioBase64: string,
  language = 'zh'
): Promise<NativeVoiceTranscribeResult | null> {
  return invokeNative<NativeVoiceTranscribeResult>('transcribeWavLocal', { audioBase64, language });
}

export function nativeOpenMicPrivacySettings(): void {
  void invokeNative('openMicPrivacySettings');
}
