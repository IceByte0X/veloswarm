import type { NoticeLevel, PrivacyVaultStatus, SynapseSettings, WorkspaceRecord } from '@synapse/shared-protocol';
import type { BootstrapResponse } from './api-client';
import {
  applyPaletteAndTheme,
  CURATED_PALETTES,
  resolveEffectiveMode,
  type AppearanceMode,
  type PaletteId,
} from './themes';

/** Dark-capable sibling used when the user explicitly leaves a light-only palette. */
const FORCED_PALETTE_FALLBACK: Partial<Record<PaletteId, PaletteId>> = {
  'swiss-light': 'swiss-minimal',
};

export type ExtensionId =
  | 'today'
  | 'proposals'
  | 'skills'
  | 'gateways'
  | 'memory'
  | 'hub'
  | 'workflows'
  | 'motion-lab';

export const ALL_EXTENSION_IDS: readonly ExtensionId[] = [
  'today',
  'proposals',
  'skills',
  'gateways',
  'memory',
  'hub',
  'workflows',
  'motion-lab',
] as const;

export type NavTabId =
  | 'today'
  | 'chat'
  | 'fleet'
  | 'skills'
  | 'memory'
  | 'history'
  | 'hub'
  | 'gateways'
  | 'model-gateway'
  | 'workflows'
  | 'proposals'
  | 'workspaces'
  | 'settings'
  | 'vault';

export type ThemePreference = AppearanceMode;

export interface ToastItem {
  id: string;
  level: NoticeLevel;
  title: string;
  message: string;
}

export interface AppStateSnapshot {
  bootstrap: BootstrapResponse | null;
  wsConnected: boolean;
  workspaces: WorkspaceRecord[];
  privacyVault: PrivacyVaultStatus;
  activeWorkspaceId: string;
  activeTab: NavTabId;
  enabledExtensions: ExtensionId[];
  theme: ThemePreference;
  palette: PaletteId;
  sidebarOpen: boolean;
  inspectorFilePath: string;
  pinnedCount: number;
  pendingProposalCount: number;
  fleetAttentionCount: number;
  fleetActiveCount: number;
  vaultPendingApprovalCount: number;
  attachedFiles: string[];
  workspaceSettings: Partial<SynapseSettings> | null;
  toasts: ToastItem[];
}

type StateListener = (state: AppStateSnapshot) => void;

const THEME_STORAGE_KEY = 'synapse_agent_theme_pref';
const PALETTE_STORAGE_KEY = 'synapse_agent_palette_pref';
const PALETTE_GRAIN_DEFAULT_MIGRATION_KEY = 'veloswarm_palette_grain_default_v1';
const WORKSPACE_STORAGE_KEY = 'synapse_agent_active_workspace';
const EXTENSIONS_STORAGE_KEY = 'veloswarm_enabled_extensions';

function loadStoredExtensions(): ExtensionId[] {
  try {
    const raw = localStorage.getItem(EXTENSIONS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const validSet = new Set<string>(ALL_EXTENSION_IDS);
    const seen = new Set<ExtensionId>();
    const out: ExtensionId[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && validSet.has(item) && !seen.has(item as ExtensionId)) {
        seen.add(item as ExtensionId);
        out.push(item as ExtensionId);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function loadStoredTheme(): ThemePreference {
  try {
    const val = localStorage.getItem(THEME_STORAGE_KEY);
    if (val === 'dark' || val === 'light' || val === 'system') return val;
  } catch {
    // ignore
  }
  return 'system';
}

function loadStoredPalette(): PaletteId {
  try {
    const val = localStorage.getItem(PALETTE_STORAGE_KEY);
    // One-time upgrade: migrate legacy default ('liquid-glass' or unset) to flagship 'obsidian-grain'
    if (!localStorage.getItem(PALETTE_GRAIN_DEFAULT_MIGRATION_KEY)) {
      localStorage.setItem(PALETTE_GRAIN_DEFAULT_MIGRATION_KEY, '1');
      if (!val || val === 'liquid-glass') {
        localStorage.setItem(PALETTE_STORAGE_KEY, 'obsidian-grain');
        return 'obsidian-grain';
      }
    }
    if (
      val === 'obsidian-grain' ||
      val === 'liquid-glass' ||
      val === 'deep-ocean' ||
      val === 'matcha-zen' ||
      val === 'warm-paper' ||
      val === 'rose-quartz' ||
      val === 'swiss-minimal' ||
      val === 'swiss-light'
    ) {
      return val;
    }
  } catch {
    // ignore
  }
  return 'obsidian-grain';
}

function loadStoredWorkspaceId(): string {
  try {
    return localStorage.getItem(WORKSPACE_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export class AppStore {
  private state: AppStateSnapshot;
  private readonly listeners = new Set<StateListener>();

  constructor() {
    this.state = {
      bootstrap: null,
      wsConnected: false,
      workspaces: [],
      privacyVault: { configured: false, locked: false, privateCount: 0 },
      activeWorkspaceId: loadStoredWorkspaceId(),
      activeTab: 'fleet',
      enabledExtensions: loadStoredExtensions(),
      theme: loadStoredTheme(),
      palette: loadStoredPalette(),
      sidebarOpen: true,
      inspectorFilePath: '',
      pinnedCount: 0,
      pendingProposalCount: 0,
      fleetAttentionCount: 0,
      fleetActiveCount: 0,
      vaultPendingApprovalCount: 0,
      attachedFiles: [],
      workspaceSettings: null,
      toasts: [],
    };
    applyPaletteAndTheme(this.state.palette, this.state.theme);
  }

  getState(): AppStateSnapshot {
    return this.state;
  }

  getActiveWorkspace(): WorkspaceRecord | null {
    return this.state.workspaces.find((w) => w.id === this.state.activeWorkspaceId) || null;
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  setBootstrap(bootstrap: BootstrapResponse): void {
    this.state = { ...this.state, bootstrap };
    this.emit();
  }

  setWsConnected(wsConnected: boolean): void {
    if (this.state.wsConnected === wsConnected) return;
    this.state = { ...this.state, wsConnected };
    this.emit();
  }

  setWorkspaces(workspaces: WorkspaceRecord[]): void {
    let activeWorkspaceId = this.state.activeWorkspaceId;
    if (!workspaces.some((w) => w.id === activeWorkspaceId)) {
      activeWorkspaceId = workspaces[0]?.id || '';
      try {
        if (activeWorkspaceId) {
          localStorage.setItem(WORKSPACE_STORAGE_KEY, activeWorkspaceId);
        }
      } catch {
        // ignore
      }
    }
    this.state = { ...this.state, workspaces, activeWorkspaceId };
    this.emit();
  }

  setPrivacyVault(privacyVault: PrivacyVaultStatus): void {
    this.state = { ...this.state, privacyVault };
    this.emit();
  }

  setActiveWorkspace(workspaceId: string): void {
    if (this.state.activeWorkspaceId === workspaceId) return;
    this.state = {
      ...this.state,
      activeWorkspaceId: workspaceId,
      inspectorFilePath: '',
      attachedFiles: [],
      workspaceSettings: null,
    };
    try {
      localStorage.setItem(WORKSPACE_STORAGE_KEY, workspaceId);
    } catch {
      // ignore
    }
    this.emit();
  }

  setActiveTab(activeTab: NavTabId): void {
    if (this.state.activeTab === activeTab) return;
    this.state = { ...this.state, activeTab };
    this.emit();
  }

  getEnabledExtensions(): ExtensionId[] {
    return this.state.enabledExtensions;
  }

  isExtensionEnabled(id: ExtensionId): boolean {
    return this.state.enabledExtensions.includes(id);
  }

  setExtensionEnabled(id: ExtensionId, enabled: boolean): void {
    const has = this.state.enabledExtensions.includes(id);
    if (has === enabled) return;
    const next = enabled
      ? [...this.state.enabledExtensions, id]
      : this.state.enabledExtensions.filter((x) => x !== id);
    this.state = { ...this.state, enabledExtensions: next };
    try {
      localStorage.setItem(EXTENSIONS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
    this.emit();
  }

  toggleExtension(id: ExtensionId): void {
    this.setExtensionEnabled(id, !this.isExtensionEnabled(id));
  }

  toggleSidebar(force?: boolean): void {
    const next = typeof force === 'boolean' ? force : !this.state.sidebarOpen;
    if (next === this.state.sidebarOpen) return;
    this.state = { ...this.state, sidebarOpen: next };
    this.emit();
  }

  setInspectorFilePath(filePath: string): void {
    if (this.state.inspectorFilePath === filePath) return;
    this.state = { ...this.state, inspectorFilePath: filePath };
    this.emit();
  }

  setPinnedCount(pinnedCount: number): void {
    if (this.state.pinnedCount === pinnedCount) return;
    this.state = { ...this.state, pinnedCount };
    this.emit();
  }

  setPendingProposalCount(count: number): void {
    if (this.state.pendingProposalCount === count) return;
    this.state = { ...this.state, pendingProposalCount: count };
    this.emit();
  }

  setFleetCounts(attentionCount: number, activeCount: number): void {
    if (
      this.state.fleetAttentionCount === attentionCount &&
      this.state.fleetActiveCount === activeCount
    ) {
      return;
    }
    this.state = {
      ...this.state,
      fleetAttentionCount: attentionCount,
      fleetActiveCount: activeCount,
    };
    this.emit();
  }

  setVaultPendingApprovalCount(count: number): void {
    const next = Math.max(0, count);
    if (this.state.vaultPendingApprovalCount === next) return;
    this.state = { ...this.state, vaultPendingApprovalCount: next };
    this.emit();
  }

  attachFile(relPath: string): void {
    if (!relPath || this.state.attachedFiles.includes(relPath)) return;
    this.state = { ...this.state, attachedFiles: [...this.state.attachedFiles, relPath] };
    this.emit();
  }

  detachFile(relPath: string): void {
    const next = this.state.attachedFiles.filter((p) => p !== relPath);
    if (next.length === this.state.attachedFiles.length) return;
    this.state = { ...this.state, attachedFiles: next };
    this.emit();
  }

  setWorkspaceSettings(settings: Partial<SynapseSettings> | null): void {
    this.state = { ...this.state, workspaceSettings: settings };
    this.emit();
  }

  setTheme(theme: ThemePreference): void {
    // If the active palette is locked to one mode (e.g. swiss-light) and the user explicitly
    // asks for the other mode, hop to its dark-capable sibling instead of silently ignoring them.
    let palette = this.state.palette;
    const spec = CURATED_PALETTES.find((p) => p.id === palette);
    if (spec?.forcedMode && resolveEffectiveMode(theme) !== spec.forcedMode) {
      palette = FORCED_PALETTE_FALLBACK[palette] || 'obsidian-grain';
    }
    this.state = { ...this.state, theme, palette };
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
      localStorage.setItem(PALETTE_STORAGE_KEY, palette);
    } catch {
      // ignore
    }
    applyPaletteAndTheme(palette, theme);
    this.emit();
  }

  cycleTheme(): void {
    const order: ThemePreference[] = ['system', 'dark', 'light'];
    const next = order[(order.indexOf(this.state.theme) + 1) % order.length];
    this.setTheme(next);
  }

  setPalette(palette: PaletteId): void {
    if (this.state.palette === palette) return;
    // Never mutate the user's appearance preference here: light-only palettes (forcedMode) are
    // rendered light by applyPaletteAndTheme, and switching away restores the user's chosen mode.
    this.state = { ...this.state, palette };
    try {
      localStorage.setItem(PALETTE_STORAGE_KEY, palette);
    } catch {
      // ignore
    }
    applyPaletteAndTheme(palette, this.state.theme);
    this.emit();
  }

  pushToast(level: NoticeLevel, title: string, message: string, durationMs = 4200): void {
    const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const nextToasts = [...this.state.toasts.slice(-4), { id, level, title, message }];
    this.state = { ...this.state, toasts: nextToasts };
    this.emit();
    window.setTimeout(() => {
      this.dismissToast(id);
    }, durationMs);
  }

  dismissToast(id: string): void {
    const filtered = this.state.toasts.filter((t) => t.id !== id);
    if (filtered.length === this.state.toasts.length) return;
    this.state = { ...this.state, toasts: filtered };
    this.emit();
  }
}
