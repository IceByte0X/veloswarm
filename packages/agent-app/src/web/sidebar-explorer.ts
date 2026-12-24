import type { WorkspaceFileEntry } from './api-client';
import { el, replaceContent } from './dom';

export type FileBrowserMode = 'tree' | 'dual' | 'flat';
export type FileSortMode = 'custom' | 'name-asc' | 'name-desc' | 'mtime-desc' | 'mtime-asc';

export interface WorkspaceExplorerPrefs {
  mode: FileBrowserMode;
  sortBy: FileSortMode;
  dualSplitRatio: number;
  dualSelectedFolder: string;
  customOrder: Record<string, string[]>;
  collapsedFolders: string[] | null;
}

export interface ExplorerFolderNode {
  name: string;
  fullPath: string;
  folders: Map<string, ExplorerFolderNode>;
  files: WorkspaceFileEntry[];
  totalFiles: number;
  latestMtimeMs: number;
}

export interface RailItemEntry {
  el: HTMLElement;
  path: string;
  label: string;
  kind: 'folder' | 'file';
  depth: number;
  isActive: boolean;
  isCollapsedFolder: boolean;
}

export const HOVER_AUTO_EXPAND_MS = 350;
export const EXPLORER_STORAGE_PREFIX = 'veloswarm_sidebar_explorer_v1:';
const MAX_RAIL_TICKS = 72;

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.44;
  return Math.max(0.28, Math.min(0.72, Math.round(ratio * 1000) / 1000));
}

export function createDefaultExplorerPrefs(): WorkspaceExplorerPrefs {
  return {
    mode: 'tree',
    sortBy: 'name-asc',
    dualSplitRatio: 0.44,
    dualSelectedFolder: '',
    customOrder: {},
    collapsedFolders: null,
  };
}

export function loadWorkspaceExplorerPrefs(workspaceId: string): WorkspaceExplorerPrefs {
  const defaults = createDefaultExplorerPrefs();
  if (!workspaceId) return defaults;
  try {
    if (typeof localStorage === 'undefined') return defaults;
    const raw = localStorage.getItem(`${EXPLORER_STORAGE_PREFIX}${workspaceId}`);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<WorkspaceExplorerPrefs>;
    const mode: FileBrowserMode =
      parsed.mode === 'dual' || parsed.mode === 'flat' || parsed.mode === 'tree'
        ? parsed.mode
        : defaults.mode;
    const sortBy: FileSortMode =
      parsed.sortBy === 'custom' ||
      parsed.sortBy === 'name-asc' ||
      parsed.sortBy === 'name-desc' ||
      parsed.sortBy === 'mtime-desc' ||
      parsed.sortBy === 'mtime-asc'
        ? parsed.sortBy
        : defaults.sortBy;
    const customOrder: Record<string, string[]> = {};
    if (parsed.customOrder && typeof parsed.customOrder === 'object') {
      for (const [k, v] of Object.entries(parsed.customOrder)) {
        if (Array.isArray(v)) {
          customOrder[k] = v.filter((x): x is string => typeof x === 'string' && x.length > 0);
        }
      }
    }
    const collapsedFolders = Array.isArray(parsed.collapsedFolders)
      ? parsed.collapsedFolders.filter((x): x is string => typeof x === 'string')
      : null;
    return {
      mode,
      sortBy,
      dualSplitRatio: clampSplitRatio(typeof parsed.dualSplitRatio === 'number' ? parsed.dualSplitRatio : 0.44),
      dualSelectedFolder: typeof parsed.dualSelectedFolder === 'string' ? parsed.dualSelectedFolder : '',
      customOrder,
      collapsedFolders,
    };
  } catch {
    return defaults;
  }
}

export function saveWorkspaceExplorerPrefs(workspaceId: string, prefs: WorkspaceExplorerPrefs): void {
  if (!workspaceId) return;
  try {
    if (typeof localStorage === 'undefined') return;
    const safe: WorkspaceExplorerPrefs = {
      mode: prefs.mode,
      sortBy: prefs.sortBy,
      dualSplitRatio: clampSplitRatio(prefs.dualSplitRatio),
      dualSelectedFolder: prefs.dualSelectedFolder,
      customOrder: prefs.customOrder,
      collapsedFolders: prefs.collapsedFolders,
    };
    localStorage.setItem(`${EXPLORER_STORAGE_PREFIX}${workspaceId}`, JSON.stringify(safe));
  } catch {
    // ignore storage quota errors
  }
}

export function makeSiblingKey(kind: 'folder' | 'file', fullPath: string): string {
  return `${kind === 'folder' ? 'd' : 'f'}:${fullPath}`;
}

export function parentPathOf(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  return idx > 0 ? relPath.slice(0, idx) : '';
}

export function reorderSiblingEntries(
  currentKeys: string[],
  draggedKey: string,
  targetKey: string,
  position: 'before' | 'after'
): string[] {
  if (!draggedKey || !targetKey || draggedKey === targetKey) {
    return currentKeys.slice();
  }
  const filtered = currentKeys.filter((k) => k !== draggedKey);
  const targetIdx = filtered.indexOf(targetKey);
  if (targetIdx < 0) {
    return [...filtered, draggedKey];
  }
  const insertIdx = position === 'before' ? targetIdx : targetIdx + 1;
  filtered.splice(insertIdx, 0, draggedKey);
  return filtered;
}

export function buildWorkspaceFolderTree(
  files: WorkspaceFileEntry[],
  extraFolders: string[] = []
): ExplorerFolderNode {
  const root: ExplorerFolderNode = {
    name: '',
    fullPath: '',
    folders: new Map(),
    files: [],
    totalFiles: 0,
    latestMtimeMs: 0,
  };

  const ensureFolderPath = (relFolder: string): ExplorerFolderNode => {
    const parts = relFolder.split('/').filter(Boolean);
    let cursor = root;
    for (const seg of parts) {
      const nextPath = cursor.fullPath ? `${cursor.fullPath}/${seg}` : seg;
      let child = cursor.folders.get(seg);
      if (!child) {
        child = {
          name: seg,
          fullPath: nextPath,
          folders: new Map(),
          files: [],
          totalFiles: 0,
          latestMtimeMs: 0,
        };
        cursor.folders.set(seg, child);
      }
      cursor = child;
    }
    return cursor;
  };

  for (const dir of extraFolders) {
    if (dir && dir.trim()) {
      ensureFolderPath(dir.trim());
    }
  }

  for (const f of files) {
    const parts = f.path.split('/').filter(Boolean);
    let cursor = root;
    cursor.totalFiles += 1;
    if (f.mtimeMs > cursor.latestMtimeMs) cursor.latestMtimeMs = f.mtimeMs;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      const nextPath = cursor.fullPath ? `${cursor.fullPath}/${seg}` : seg;
      let child = cursor.folders.get(seg);
      if (!child) {
        child = {
          name: seg,
          fullPath: nextPath,
          folders: new Map(),
          files: [],
          totalFiles: 0,
          latestMtimeMs: 0,
        };
        cursor.folders.set(seg, child);
      }
      cursor = child;
      cursor.totalFiles += 1;
      if (f.mtimeMs > cursor.latestMtimeMs) cursor.latestMtimeMs = f.mtimeMs;
    }
    cursor.files.push(f);
  }

  return root;
}

export function findFolderNode(root: ExplorerFolderNode, folderPath: string): ExplorerFolderNode | null {
  if (!folderPath) return root;
  const parts = folderPath.split('/').filter(Boolean);
  let cursor: ExplorerFolderNode | undefined = root;
  for (const seg of parts) {
    cursor = cursor.folders.get(seg);
    if (!cursor) return null;
  }
  return cursor;
}

export function collectAllFolderPaths(root: ExplorerFolderNode): string[] {
  const out: string[] = [];
  const walk = (node: ExplorerFolderNode) => {
    for (const child of node.folders.values()) {
      out.push(child.fullPath);
      walk(child);
    }
  };
  walk(root);
  return out;
}

export function sortFolderChildren(
  folders: ExplorerFolderNode[],
  parentPath: string,
  sortBy: FileSortMode,
  customOrder: Record<string, string[]>
): ExplorerFolderNode[] {
  const arr = folders.slice();
  if (sortBy === 'custom') {
    const order = customOrder[parentPath] || [];
    const rank = new Map<string, number>();
    order.forEach((k, idx) => rank.set(k, idx));
    arr.sort((a, b) => {
      const ra = rank.get(makeSiblingKey('folder', a.fullPath));
      const rb = rank.get(makeSiblingKey('folder', b.fullPath));
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });
    return arr;
  }
  if (sortBy === 'name-desc') {
    return arr.sort((a, b) => b.name.localeCompare(a.name, 'zh-CN'));
  }
  if (sortBy === 'mtime-desc') {
    return arr.sort((a, b) => (b.latestMtimeMs - a.latestMtimeMs) || a.name.localeCompare(b.name, 'zh-CN'));
  }
  if (sortBy === 'mtime-asc') {
    return arr.sort((a, b) => (a.latestMtimeMs - b.latestMtimeMs) || a.name.localeCompare(b.name, 'zh-CN'));
  }
  return arr.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

export function sortFileChildren(
  files: WorkspaceFileEntry[],
  parentPath: string,
  sortBy: FileSortMode,
  customOrder: Record<string, string[]>
): WorkspaceFileEntry[] {
  const arr = files.slice();
  if (sortBy === 'custom') {
    const order = customOrder[parentPath] || [];
    const rank = new Map<string, number>();
    order.forEach((k, idx) => rank.set(k, idx));
    arr.sort((a, b) => {
      const ra = rank.get(makeSiblingKey('file', a.path));
      const rb = rank.get(makeSiblingKey('file', b.path));
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return (a.basename || a.path).localeCompare(b.basename || b.path, 'zh-CN');
    });
    return arr;
  }
  if (sortBy === 'name-desc') {
    return arr.sort((a, b) => (b.basename || b.path).localeCompare(a.basename || a.path, 'zh-CN'));
  }
  if (sortBy === 'mtime-desc') {
    return arr.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.basename || a.path).localeCompare(b.basename || b.path, 'zh-CN'));
  }
  if (sortBy === 'mtime-asc') {
    return arr.sort((a, b) => (a.mtimeMs - b.mtimeMs) || (a.basename || a.path).localeCompare(b.basename || b.path, 'zh-CN'));
  }
  return arr.sort((a, b) => (a.basename || a.path).localeCompare(b.basename || b.path, 'zh-CN'));
}

export interface SpringScrubberCallbacks {
  onDwellCollapsedFolder?: (folderPath: string) => void;
}

/**
 * Tactile vertical tick-mark scrubber rail with spring-damped orb (Crisp File Explorer feel).
 * - Physics spring (stiffness 420, damping 28, mass 0.9) on GPU-composited translate3d
 * - 0% idle CPU: stops requestAnimationFrame immediately once settled or document hidden
 * - Respects prefers-reduced-motion: reduce
 */
export class SpringScrubberRail {
  public readonly rootEl: HTMLElement;
  private readonly ticksHostEl: HTMLElement;
  private readonly orbEl: HTMLElement;
  private readonly previewPillEl: HTMLElement;
  private scrollContainerEl: HTMLElement | null = null;
  private callbacks: SpringScrubberCallbacks;

  private items: RailItemEntry[] = [];
  private tickNodes: Array<{ el: HTMLElement; itemIndex: number; ratio: number }> = [];
  private activeIndex = -1;
  private hoverIndex = -1;
  private scrubIndex = -1;
  private isScrubbing = false;

  // Spring physics state (px along track)
  private currentY = 8;
  private targetY = 8;
  private velocity = 0;
  private rafId: number | null = null;
  private lastTs = 0;

  // Dwell auto-expand timer while scrubbing rail over a collapsed folder
  private dwellFolderPath = '';
  private dwellTimerId: number | null = null;
  private lastScrubHighlightEl: HTMLElement | null = null;

  private readonly onVisibilityChange = () => {
    if (document.hidden) {
      this.stopSpringLoop();
    } else if (Math.abs(this.targetY - this.currentY) > 0.2) {
      this.ensureSpringLoop();
    }
  };

  constructor(callbacks: SpringScrubberCallbacks = {}) {
    this.callbacks = callbacks;
    this.ticksHostEl = el('div', { className: 'sb-rail-ticks' });
    this.orbEl = el('div', { className: 'sb-rail-orb' });
    this.previewPillEl = el('div', { className: 'sb-rail-preview hidden' });
    this.rootEl = el(
      'div',
      {
        className: 'sb-rail-track',
        attrs: { role: 'slider', 'aria-label': '文件树刻度导航轨道', 'aria-orientation': 'vertical' },
      },
      this.ticksHostEl,
      this.orbEl,
      this.previewPillEl
    );

    this.bindPointerEvents();
    document.addEventListener('visibilitychange', this.onVisibilityChange);
  }

  public attachScrollContainer(containerEl: HTMLElement | null): void {
    this.scrollContainerEl = containerEl;
  }

  public updateItems(items: RailItemEntry[]): void {
    this.items = items;
    this.clearScrubHighlight();
    this.clearDwellTimer();

    if (items.length === 0) {
      this.rootEl.classList.add('is-empty');
      replaceContent(this.ticksHostEl);
      this.tickNodes = [];
      this.activeIndex = -1;
      this.stopSpringLoop();
      return;
    }

    this.rootEl.classList.remove('is-empty');
    this.activeIndex = items.findIndex((it) => it.isActive);

    const total = items.length;
    const sampledIndices: number[] = [];
    if (total <= MAX_RAIL_TICKS) {
      for (let i = 0; i < total; i += 1) sampledIndices.push(i);
    } else {
      const step = (total - 1) / (MAX_RAIL_TICKS - 1);
      const seen = new Set<number>();
      for (let k = 0; k < MAX_RAIL_TICKS; k += 1) {
        const idx = Math.min(total - 1, Math.round(k * step));
        if (!seen.has(idx)) {
          seen.add(idx);
          sampledIndices.push(idx);
        }
      }
      if (this.activeIndex >= 0 && !seen.has(this.activeIndex)) {
        sampledIndices.push(this.activeIndex);
        sampledIndices.sort((a, b) => a - b);
      }
    }

    const nodes: HTMLElement[] = [];
    this.tickNodes = [];
    for (const idx of sampledIndices) {
      const item = items[idx];
      const ratio = total === 1 ? 0.5 : idx / (total - 1);
      const tickEl = el('span', {
        className: `sb-rail-tick${item.kind === 'folder' ? ' is-folder' : ''}${item.isActive ? ' is-active' : ''}${
          item.depth > 0 ? ' is-nested' : ''
        }`,
      });
      tickEl.style.top = `${(6 + ratio * 88).toFixed(2)}%`;
      nodes.push(tickEl);
      this.tickNodes.push({ el: tickEl, itemIndex: idx, ratio });
    }
    replaceContent(this.ticksHostEl, ...nodes);

    const focusIdx = this.isScrubbing
      ? Math.min(this.scrubIndex, total - 1)
      : this.hoverIndex >= 0 && this.hoverIndex < total
        ? this.hoverIndex
        : this.activeIndex >= 0
          ? this.activeIndex
          : 0;
    this.setTargetByIndex(focusIdx, !this.isScrubbing);
  }

  public trackRowHover(index: number): void {
    if (this.isScrubbing) return;
    if (index < 0 || index >= this.items.length) return;
    this.hoverIndex = index;
    this.setTargetByIndex(index, false);
  }

  public clearRowHover(): void {
    if (this.isScrubbing) return;
    this.hoverIndex = -1;
    const fallback = this.activeIndex >= 0 ? this.activeIndex : 0;
    if (this.items.length > 0) {
      this.setTargetByIndex(fallback, false);
    }
  }

  public snapToIndex(index: number): void {
    if (index < 0 || index >= this.items.length) return;
    this.activeIndex = index;
    this.setTargetByIndex(index, false);
  }

  public dispose(): void {
    this.stopSpringLoop();
    this.clearDwellTimer();
    this.clearScrubHighlight();
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
  }

  private prefersReducedMotion(): boolean {
    return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  }

  private indexToTrackY(index: number): number {
    const h = this.rootEl.clientHeight || 160;
    const pad = 10;
    const usable = Math.max(12, h - pad * 2);
    const total = this.items.length;
    const ratio = total <= 1 ? 0.5 : Math.max(0, Math.min(1, index / (total - 1)));
    return pad + ratio * usable;
  }

  private setTargetByIndex(index: number, instantIfFirst: boolean): void {
    const nextY = this.indexToTrackY(index);
    this.targetY = nextY;
    if (this.prefersReducedMotion() || (instantIfFirst && this.rafId === null && this.velocity === 0 && Math.abs(this.currentY - 8) < 0.01)) {
      this.currentY = nextY;
      this.velocity = 0;
      this.applyVisualFrame();
      return;
    }
    this.ensureSpringLoop();
  }

  private ensureSpringLoop(): void {
    if (this.rafId !== null || document.hidden) return;
    if (this.prefersReducedMotion()) {
      this.currentY = this.targetY;
      this.velocity = 0;
      this.applyVisualFrame();
      return;
    }
    this.lastTs = performance.now();
    const step = (ts: number) => {
      if (document.hidden) {
        this.rafId = null;
        return;
      }
      const dt = Math.min(0.032, Math.max(0.004, (ts - this.lastTs) / 1000));
      this.lastTs = ts;

      // Tactile spring constants: stiffness 420, damping 28, mass 0.9
      const stiffness = 420;
      const damping = 28;
      const mass = 0.9;
      const force = -stiffness * (this.currentY - this.targetY) - damping * this.velocity;
      const accel = force / mass;
      this.velocity += accel * dt;
      this.currentY += this.velocity * dt;

      const settled = Math.abs(this.targetY - this.currentY) < 0.14 && Math.abs(this.velocity) < 0.35;
      if (settled) {
        this.currentY = this.targetY;
        this.velocity = 0;
        this.applyVisualFrame();
        this.rafId = null;
        return;
      }

      this.applyVisualFrame();
      this.rafId = requestAnimationFrame(step);
    };
    this.rafId = requestAnimationFrame(step);
  }

  private stopSpringLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private applyVisualFrame(): void {
    this.orbEl.style.transform = `translate3d(0, ${this.currentY.toFixed(2)}px, 0)`;
    if (this.isScrubbing) {
      this.previewPillEl.style.transform = `translate3d(0, ${Math.max(4, this.currentY - 11).toFixed(2)}px, 0)`;
    }
    const h = this.rootEl.clientHeight || 160;
    const pad = 10;
    const usable = Math.max(12, h - pad * 2);
    const orbRatio = Math.max(0, Math.min(1, (this.currentY - pad) / usable));
    for (const t of this.tickNodes) {
      const dist = Math.abs(t.ratio - orbRatio);
      if (dist < 0.12) {
        const boost = 1 + (1 - dist / 0.12) * 0.55;
        t.el.style.transform = `scaleX(${boost.toFixed(2)})`;
        t.el.classList.add('is-near');
      } else if (t.el.classList.contains('is-near')) {
        t.el.style.transform = '';
        t.el.classList.remove('is-near');
      }
    }
  }

  private clearScrubHighlight(): void {
    if (this.lastScrubHighlightEl) {
      this.lastScrubHighlightEl.classList.remove('is-scrub-target');
      this.lastScrubHighlightEl = null;
    }
  }

  private clearDwellTimer(): void {
    if (this.dwellTimerId !== null) {
      window.clearTimeout(this.dwellTimerId);
      this.dwellTimerId = null;
    }
    this.dwellFolderPath = '';
  }

  private scrubToClientY(clientY: number): void {
    if (this.items.length === 0) return;
    const rect = this.rootEl.getBoundingClientRect();
    const pad = 10;
    const usable = Math.max(12, rect.height - pad * 2);
    const ratio = Math.max(0, Math.min(1, (clientY - rect.top - pad) / usable));
    const idx = Math.max(0, Math.min(this.items.length - 1, Math.round(ratio * (this.items.length - 1))));
    this.scrubIndex = idx;
    this.targetY = pad + ratio * usable;
    this.ensureSpringLoop();

    const item = this.items[idx];
    if (!item) return;

    this.previewPillEl.textContent = item.label;
    this.previewPillEl.classList.remove('hidden');

    if (this.lastScrubHighlightEl !== item.el) {
      this.clearScrubHighlight();
      item.el.classList.add('is-scrub-target');
      this.lastScrubHighlightEl = item.el;
    }

    // Smoothly keep scrubbed row inside scroll container without jank
    if (this.scrollContainerEl) {
      const cRect = this.scrollContainerEl.getBoundingClientRect();
      const rRect = item.el.getBoundingClientRect();
      const targetScroll =
        this.scrollContainerEl.scrollTop + (rRect.top - cRect.top) - (cRect.height - rRect.height) * 0.45;
      this.scrollContainerEl.scrollTop = Math.max(0, targetScroll);
    }

    // Auto-expand collapsed folder after ~350ms dwell on rail
    if (item.isCollapsedFolder) {
      if (this.dwellFolderPath !== item.path) {
        this.clearDwellTimer();
        this.dwellFolderPath = item.path;
        const targetFolder = item.path;
        this.dwellTimerId = window.setTimeout(() => {
          this.dwellTimerId = null;
          if (this.isScrubbing && this.dwellFolderPath === targetFolder) {
            this.callbacks.onDwellCollapsedFolder?.(targetFolder);
          }
        }, HOVER_AUTO_EXPAND_MS);
      }
    } else {
      this.clearDwellTimer();
    }
  }

  private bindPointerEvents(): void {
    this.rootEl.addEventListener('pointerdown', (ev: PointerEvent) => {
      if (this.items.length === 0) return;
      ev.preventDefault();
      this.isScrubbing = true;
      this.rootEl.classList.add('is-scrubbing');
      try {
        this.rootEl.setPointerCapture(ev.pointerId);
      } catch {
        // ignore if unsupported
      }
      this.scrubToClientY(ev.clientY);
    });

    this.rootEl.addEventListener('pointermove', (ev: PointerEvent) => {
      if (!this.isScrubbing) return;
      ev.preventDefault();
      this.scrubToClientY(ev.clientY);
    });

    const endScrub = (ev: PointerEvent) => {
      if (!this.isScrubbing) return;
      this.isScrubbing = false;
      this.rootEl.classList.remove('is-scrubbing');
      this.previewPillEl.classList.add('hidden');
      this.clearDwellTimer();
      try {
        if (this.rootEl.hasPointerCapture(ev.pointerId)) {
          this.rootEl.releasePointerCapture(ev.pointerId);
        }
      } catch {
        // ignore
      }
      window.setTimeout(() => {
        if (!this.isScrubbing) this.clearScrubHighlight();
      }, 240);
      const settleIdx = this.activeIndex >= 0 ? this.activeIndex : this.scrubIndex;
      if (settleIdx >= 0 && settleIdx < this.items.length) {
        this.setTargetByIndex(settleIdx, false);
      }
    };

    this.rootEl.addEventListener('pointerup', endScrub);
    this.rootEl.addEventListener('pointercancel', endScrub);
  }
}
