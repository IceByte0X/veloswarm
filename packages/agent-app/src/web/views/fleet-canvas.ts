import type {
  DiscoveredAgentInfo,
  FleetArtifactPreview,
  FleetCanvasLayoutMode,
  FleetCanvasPoint,
  FleetPreviewSurface,
  FleetRun,
  FleetWorker,
} from '@synapse/shared-protocol';
import {
  agentHoverPeek,
  getAgentBrand,
  getRolePresetVisual,
  inferRolePreset,
  moodLabel,
  renderAgentMoodAvatar,
  resolveAgentMood,
  type AgentMood,
} from '../agent-avatar';
import { el } from '../dom';
import { getLocale } from '../i18n';
import { svgIcon } from '../icons';
import type { LivePeekManager } from './live-peek-popover';

function formatSkillCapsuleLabel(skillName: string): string {
  return getLocale() === 'en-US' ? `Skill: ${skillName}` : `技能: ${skillName}`;
}

function smartHibernationLabel(): string {
  return getLocale() === 'en-US' ? 'Smart Hibernation' : '智能休眠';
}

function smartHibernationSnapshotLabel(): string {
  return getLocale() === 'en-US' ? 'Smart Hibernation · Snapshot' : '智能休眠 · 快照';
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const CARD_W = 256;
const CARD_H = 216;
const LIVING_W = 140;
const LIVING_H = 120;
const flownMailIds = new Set<string>();

/** Latest preview snapshot per worker (fed by fleet-view run-level poll). */
export interface WorkerPreviewInfo {
  workerId: string;
  exists: boolean;
  actionLabel: string;
  thumbDataUrl: string | null;
  privacyMasked: boolean;
  currentUrl?: string;
  surface?: FleetPreviewSurface;
  terminalTail?: string[];
  sandboxId?: string;
  tombstoned?: boolean;
  artifact?: FleetArtifactPreview;
}

function artifactActivityBadgeLabel(artifact: FleetArtifactPreview): string {
  switch (artifact.kind) {
    case 'slides':
      return 'PPT';
    case 'document': {
      const lower = (artifact.fileName || '').toLowerCase();
      return lower.endsWith('.docx') || lower.endsWith('.doc') ? 'Word' : '文档';
    }
    case 'table':
      return '表格';
    case 'html':
      return '网页';
    case 'image':
      return '图像';
    default:
      return '文档';
  }
}

const microStripEls = new Map<string, { strip: HTMLElement; label: HTMLElement; thumb: HTMLImageElement }>();
const livingPreviewBadgeEls = new Map<string, HTMLElement>();

/** Property-only micro-strip & living-badge refresh (no node rebuild, no re-render flicker). */
export function updateFleetMicroStrip(workerId: string, info: WorkerPreviewInfo | null): void {
  const livingBadge = livingPreviewBadgeEls.get(workerId);
  const isArtifact = Boolean(info && info.surface === 'artifact' && info.artifact);
  if (livingBadge) {
    if (info && (info.exists || isArtifact)) {
      livingBadge.classList.remove('hidden', 'is-warn', 'is-diff', 'is-coord');
      livingBadge.classList.toggle('is-artifact', isArtifact);
      livingBadge.classList.toggle('is-tombstoned', !isArtifact && Boolean(info.tombstoned));
      livingBadge.classList.toggle('is-live', !isArtifact && !info.tombstoned);
      livingBadge.textContent =
        isArtifact && info.artifact
          ? artifactActivityBadgeLabel(info.artifact)
          : info.tombstoned
            ? smartHibernationLabel()
            : info.surface === 'terminal'
              ? '终端'
              : info.surface === 'sandbox'
                ? '沙箱'
                : '浏览器';
    } else if (!livingBadge.dataset.staticBadge) {
      livingBadge.classList.add('hidden');
      livingBadge.classList.remove('is-artifact', 'is-live', 'is-tombstoned');
    }
  }
  const entry = microStripEls.get(workerId);
  if (!entry) return;
  if (!info || (!info.exists && !isArtifact)) {
    entry.strip.classList.remove('is-live');
    entry.label.textContent = '浏览器会话待命';
    entry.thumb.style.opacity = '0';
    return;
  }
  // The session is live even before the first frame arrives — flip to is-live
  // and show the current action label instead of dead-ending on the standby text.
  entry.strip.classList.add('is-live');
  entry.strip.classList.toggle('is-masked', info.privacyMasked);
  entry.label.textContent =
    isArtifact && info.artifact
      ? info.actionLabel || info.artifact.metaBadge || info.artifact.fileName
      : info.surface === 'terminal'
        ? info.actionLabel || (info.tombstoned ? '休眠快照 · 终端日志' : '沙箱终端运行中')
        : info.actionLabel && info.actionLabel !== '画面已连接'
          ? info.actionLabel
          : info.thumbDataUrl
            ? info.tombstoned
              ? smartHibernationSnapshotLabel()
              : '画面已连接'
            : '独立沙箱运行中';
  const thumbSrc =
    info.thumbDataUrl || (isArtifact && info.artifact?.kind === 'image' ? info.artifact.imageDataUrl || null : null);
  if (thumbSrc && entry.thumb.getAttribute('src') !== thumbSrc) {
    entry.thumb.src = thumbSrc;
  }
  entry.thumb.style.opacity = thumbSrc ? '1' : '0';
}

interface ActiveOrigamiFlight {
  id: string;
  runId: string;
  fromId: string;
  toId: string;
  startAtMs: number;
  durationMs: number;
}

const activeFlights = new Map<string, ActiveOrigamiFlight>();

export type CanvasFocusFilter = 'all' | 'active' | 'done';
export type CanvasDensityMode = 'living' | 'card' | 'auto' | 'bubble';

export interface CanvasViewportState {
  panX: number;
  panY: number;
  zoom: number;
  autoFittedRunId?: string;
  focusFilter?: CanvasFocusFilter;
  densityMode?: CanvasDensityMode;
  stageFilter?: number | null;
}

function createOrigamiPlaneEl(): HTMLDivElement {
  const wrap = el('div', { className: 'fleet-flight-plane' });
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('width', '34');
  svg.setAttribute('height', '34');
  svg.style.overflow = 'visible';

  const pts = '22.5,37.8 0,0 100,50 23.8,100 23.3,77.1 4,76.3';
  const shadow = document.createElementNS(SVG_NS, 'polygon');
  shadow.setAttribute('points', pts);
  shadow.setAttribute('fill', 'rgba(15,23,42,0.28)');
  shadow.setAttribute('transform', 'translate(0 9)');
  svg.appendChild(shadow);

  const body = document.createElementNS(SVG_NS, 'polygon');
  body.setAttribute('points', pts);
  body.setAttribute('fill', '#ffffff');
  body.setAttribute('stroke', '#38bdf8');
  body.setAttribute('stroke-width', '5.5');
  body.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(body);

  const creases = document.createElementNS(SVG_NS, 'path');
  creases.setAttribute('d', 'M22.5 37.8L100 50M22.5 37.8L23.3 77.1');
  creases.setAttribute('fill', 'none');
  creases.setAttribute('stroke', '#6366f1');
  creases.setAttribute('stroke-width', '4.8');
  creases.setAttribute('stroke-linecap', 'round');
  svg.appendChild(creases);

  wrap.appendChild(svg);
  return wrap;
}

function mountOrigamiFlight(
  worldEl: HTMLElement,
  flight: ActiveOrigamiFlight,
  from: FleetCanvasPoint,
  to: FleetCanvasPoint,
  nodeW: number,
  nodeH: number
): void {
  if (
    typeof window !== 'undefined' &&
    window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    return;
  }
  const p0 = { x: from.x + nodeW / 2, y: from.y + nodeH / 2 };
  const p3 = { x: to.x + nodeW / 2, y: to.y + nodeH / 2 };
  const midX = (p0.x + p3.x) / 2;
  const midY = (p0.y + p3.y) / 2 - Math.min(130, Math.max(54, Math.hypot(p3.x - p0.x, p3.y - p0.y) * 0.26));
  const p1 = { x: (p0.x + midX) / 2, y: midY };
  const p2 = { x: (p3.x + midX) / 2, y: midY };

  // Glowing temporary flight arc trail so the flight path is unmistakable!
  const trailSvg = document.createElementNS(SVG_NS, 'svg');
  trailSvg.setAttribute('class', 'fleet-flight-trail');
  trailSvg.setAttribute('width', '3600');
  trailSvg.setAttribute('height', '2400');
  trailSvg.setAttribute('viewBox', '0 0 3600 2400');
  const trailPath = document.createElementNS(SVG_NS, 'path');
  trailPath.setAttribute(
    'd',
    `M ${Math.round(p0.x)} ${Math.round(p0.y)} C ${Math.round(p1.x)} ${Math.round(p1.y)}, ${Math.round(p2.x)} ${Math.round(p2.y)}, ${Math.round(p3.x)} ${Math.round(p3.y)}`
  );
  trailPath.setAttribute('fill', 'none');
  trailPath.setAttribute('stroke', '#38bdf8');
  trailPath.setAttribute('stroke-width', '2.4');
  trailPath.setAttribute('stroke-dasharray', '6 6');
  trailPath.setAttribute('stroke-linecap', 'round');
  trailSvg.appendChild(trailPath);
  trailSvg.style.opacity = '0';
  worldEl.appendChild(trailSvg);

  const plane = createOrigamiPlaneEl();
  plane.style.opacity = '0';
  worldEl.appendChild(plane);

  const { startAtMs, durationMs } = flight;

  const evalCubic = (t: number) => {
    const mt = 1 - t;
    const x = mt ** 3 * p0.x + 3 * mt ** 2 * t * p1.x + 3 * mt * t ** 2 * p2.x + t ** 3 * p3.x;
    const y = mt ** 3 * p0.y + 3 * mt ** 2 * t * p1.y + 3 * mt * t ** 2 * p2.y + t ** 3 * p3.y;
    const dx =
      3 * mt ** 2 * (p1.x - p0.x) + 6 * mt * t * (p2.x - p1.x) + 3 * t ** 2 * (p3.x - p2.x);
    const dy =
      3 * mt ** 2 * (p1.y - p0.y) + 6 * mt * t * (p2.y - p1.y) + 3 * t ** 2 * (p3.y - p2.y);
    return { x, y, deg: (Math.atan2(dy, dx) * 180) / Math.PI };
  };

  const spawnLandingRipple = () => {
    if (!worldEl.isConnected) return;
    const ripple = el('div', { className: 'fleet-flight-ripple' });
    ripple.style.left = `${Math.round(p3.x)}px`;
    ripple.style.top = `${Math.round(p3.y)}px`;
    worldEl.appendChild(ripple);
    window.setTimeout(() => ripple.remove(), 650);
  };

  const step = (now: number) => {
    if (!plane.isConnected) {
      trailSvg.remove();
      return;
    }
    if (now < startAtMs) {
      window.requestAnimationFrame(step);
      return;
    }
    const raw = (now - startAtMs) / durationMs;
    if (raw >= 1) {
      plane.remove();
      trailSvg.remove();
      activeFlights.delete(flight.id);
      spawnLandingRipple();
      return;
    }
    const eased = raw < 0.5 ? 2 * raw * raw : 1 - ((-2 * raw + 2) ** 2) / 2;
    const { x, y, deg } = evalCubic(eased);
    const fade = raw < 0.1 ? raw / 0.1 : raw > 0.86 ? (1 - raw) / 0.14 : 1;
    const scale = 0.86 + 0.34 * Math.sin(Math.PI * raw);
    plane.style.opacity = String(Math.max(0, Math.min(1, fade)));
    trailSvg.style.opacity = String(Math.max(0, Math.min(0.65, fade * 0.65)));
    plane.style.transform = `translate(${Math.round(x - 17)}px, ${Math.round(y - 17)}px) rotate(${deg.toFixed(
      1
    )}deg) scale(${scale.toFixed(2)})`;
    window.requestAnimationFrame(step);
  };
  window.requestAnimationFrame(step);
}

export const CANVAS_LAYOUT_META: Array<{
  id: FleetCanvasLayoutMode;
  label: string;
  desc: string;
}> = [
  { id: 'constellation', label: '环形分布', desc: '环形向心排布，悬停高亮关联连线，成员较多时更清晰' },
  { id: 'pipeline', label: '流水线 DAG', desc: '按前置依赖从左到右分层串联，清晰展示上下游流向' },
  { id: 'hub-spoke', label: '星型调度', desc: 'Coordinator 居中统筹，各执行 Agent 弧形环绕' },
  { id: 'arena', label: 'PK 竞技场', desc: '多个并行引擎分列两侧对抗求解，支持交叉互评' },
  { id: 'war-room', label: '网格布局', desc: '多角色网格排布，适合较复杂的多 Agent 任务' },
];

export function resolveEffectiveCanvasLayout(run: FleetRun): FleetCanvasLayoutMode {
  if (run.canvasLayout) return run.canvasLayout;
  if (run.workers.length >= 6) return 'constellation';
  const hasDeps = run.workers.some((w) => Array.isArray(w.dependsOn) && w.dependsOn.length > 0);
  if (hasDeps) return 'pipeline';
  if (run.strategy === 'fanout') return 'arena';
  if (run.workers.some((w) => w.isCoordinator)) return 'hub-spoke';
  return 'constellation';
}

function computeWorkerStages(workers: FleetWorker[]): Map<string, number> {
  const byId = new Map(workers.map((w) => [w.id, w]));
  const coord = workers.find((w) => w.isCoordinator);
  const depthCache = new Map<string, number>();

  const calc = (w: FleetWorker, stack = new Set<string>()): number => {
    if (depthCache.has(w.id)) return depthCache.get(w.id)!;
    if (w.isCoordinator) {
      depthCache.set(w.id, 0);
      return 0;
    }
    if (stack.has(w.id)) return 1;
    stack.add(w.id);
    const deps = (w.dependsOn || []).filter((id) => byId.has(id));
    let d = coord ? 1 : 0;
    for (const depId of deps) {
      d = Math.max(d, calc(byId.get(depId)!, stack) + 1);
    }
    stack.delete(w.id);
    depthCache.set(w.id, d);
    return d;
  };

  for (const w of workers) calc(w);
  return depthCache;
}

export function computeAutoCanvasPositions(
  run: FleetRun,
  layout: FleetCanvasLayoutMode,
  isLiving = true
): Record<string, FleetCanvasPoint> {
  const out: Record<string, FleetCanvasPoint> = {};
  const workers = run.workers;
  if (workers.length === 0) return out;

  const nodeW = isLiving ? LIVING_W : CARD_W;
  const nodeH = isLiving ? LIVING_H : CARD_H;
  const stepX = nodeW + (isLiving ? 62 : 58);
  const stepY = nodeH + (isLiving ? 52 : 50);

  const coord = workers.find((w) => w.isCoordinator);
  const nonCoords = workers.filter((w) => !w.isCoordinator);

  if (layout === 'constellation') {
    // Organic concentric spherical galaxy layout centered around hub
    const stages = computeWorkerStages(workers);
    const hub =
      coord ||
      workers.find((w) => (stages.get(w.id) ?? 0) === 0) ||
      workers[0];
    const centerX = 760;
    const centerY = 460;
    out[hub.id] = { x: Math.round(centerX - nodeW / 2), y: Math.round(centerY - nodeH / 2) };

    const satellites = workers.filter((w) => w.id !== hub.id);
    // Group satellites by DAG stage so inner rings = early stages, outer rings = later stages!
    const byRing = new Map<number, FleetWorker[]>();
    for (const w of satellites) {
      const st = Math.max(1, stages.get(w.id) ?? 1);
      const list = byRing.get(st) || [];
      list.push(w);
      byRing.set(st, list);
    }
    const ringKeys = [...byRing.keys()].sort((a, b) => a - b);

    // If all satellites fall into a single stage and count > 8 (living) or > 6 (card), split into concentric rings
    const maxPerRing = isLiving ? 8 : 6;
    const ringLayers: FleetWorker[][] = [];
    for (const rk of ringKeys) {
      const list = byRing.get(rk) || [];
      if (list.length > maxPerRing) {
        const half = Math.ceil(list.length / 2);
        ringLayers.push(list.slice(0, half), list.slice(half));
      } else {
        ringLayers.push(list);
      }
    }

    const baseR = isLiving ? 182 : 300;
    const ringGap = isLiving ? 156 : 262;
    const ryRatio = isLiving ? 0.82 : 0.88;
    const minChord = isLiving ? nodeW + 42 : Math.hypot(nodeW, nodeH) * 0.86;
    ringLayers.forEach((layer, ringIdx) => {
      const minRForCount = (layer.length * minChord) / (Math.PI * 2);
      const rx = Math.max(baseR + ringIdx * ringGap, Math.ceil(minRForCount));
      const ry = Math.max(Math.round((baseR + ringIdx * ringGap) * ryRatio), Math.ceil(minRForCount * ryRatio));
      const phaseOffset = ringIdx % 2 === 0 ? -Math.PI / 2 : -Math.PI / 2 + Math.PI / Math.max(1, layer.length);
      layer.forEach((w, idx) => {
        const angle = phaseOffset + (idx / Math.max(1, layer.length)) * Math.PI * 2;
        out[w.id] = {
          x: Math.max(24, Math.round(centerX + Math.cos(angle) * rx - nodeW / 2)),
          y: Math.max(24, Math.round(centerY + Math.sin(angle) * ry - nodeH / 2)),
        };
      });
    });
    return out;
  }

  if (layout === 'pipeline') {
    const stages = computeWorkerStages(workers);
    const cols = new Map<number, FleetWorker[]>();
    for (const w of workers) {
      const col = stages.get(w.id) ?? 0;
      const arr = cols.get(col) || [];
      arr.push(w);
      cols.set(col, arr);
    }

    const sortedCols = [...cols.keys()].sort((a, b) => a - b);
    const maxColCount = Math.max(...sortedCols.map((c) => (cols.get(c) || []).length), 1);
    const totalH = maxColCount * stepY;

    for (const colIdx of sortedCols) {
      const list = cols.get(colIdx) || [];
      const colH = list.length * stepY;
      const startY = Math.max(36, Math.round((totalH - colH) / 2) + 36);
      list.forEach((w, idx) => {
        out[w.id] = {
          x: 48 + colIdx * (stepX + 28),
          y: startY + idx * stepY,
        };
      });
    }
    return out;
  }

  if (layout === 'arena') {
    const colGap = isLiving ? 260 : 210;
    const rightX = 68 + nodeW + colGap;
    if (coord) {
      out[coord.id] = { x: Math.round((68 + rightX) / 2), y: 36 };
    }
    const baseY = coord ? 36 + nodeH + 74 : 52;
    nonCoords.forEach((w, idx) => {
      const isRight = idx % 2 === 1;
      const row = Math.floor(idx / 2);
      out[w.id] = {
        x: isRight ? rightX : 68,
        y: baseY + row * stepY,
      };
    });
    return out;
  }

  if (layout === 'war-room') {
    const cols = workers.length <= 2 ? 2 : workers.length <= 9 ? 3 : workers.length <= 16 ? 4 : 5;
    workers.forEach((w, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      out[w.id] = {
        x: 48 + col * stepX,
        y: 44 + row * stepY,
      };
    });
    return out;
  }

  // hub-spoke
  if (coord) {
    const perRow =
      nonCoords.length <= 4
        ? Math.max(nonCoords.length, 1)
        : nonCoords.length <= 8
        ? Math.ceil(nonCoords.length / 2)
        : 5;
    const spanW = Math.max(perRow, 2) * stepX;
    const centerX = Math.max(336, Math.round(spanW / 2) - Math.round(nodeW / 2) + 44);
    out[coord.id] = { x: centerX, y: 34 };
    const firstRowY = 34 + nodeH + (isLiving ? 68 : 78);
    const totalRows = Math.ceil(nonCoords.length / perRow);
    nonCoords.forEach((w, idx) => {
      const row = Math.floor(idx / perRow);
      const col = idx % perRow;
      const rowCount = row === totalRows - 1 ? nonCoords.length - row * perRow : perRow;
      const rowWidth = rowCount * stepX - 28;
      const startX = Math.max(40, Math.round(centerX + nodeW / 2 - rowWidth / 2));
      const arcLift = rowCount >= 3 && (col === 0 || col === rowCount - 1) ? 16 : 0;
      out[w.id] = {
        x: startX + col * stepX,
        y: firstRowY + row * stepY - arcLift,
      };
    });
  } else {
    const perRow = workers.length <= 6 ? Math.min(3, Math.max(1, workers.length)) : 4;
    workers.forEach((w, idx) => {
      const col = idx % perRow;
      const row = Math.floor(idx / perRow);
      out[w.id] = {
        x: 52 + col * stepX,
        y: 48 + row * stepY,
      };
    });
  }
  return out;
}

export interface RenderFleetCanvasOptions {
  run: FleetRun;
  discoveredAgents: DiscoveredAgentInfo[];
  selectedWorkerId: string;
  viewport: CanvasViewportState;
  liveProgressEls: Map<string, HTMLElement>;
  /** Latest preview snapshots (micro-strips + hover session detection). */
  previewSnapshot: Map<string, WorkerPreviewInfo>;
  /** LivePeek hover manager (null disables hover popovers). */
  livePeek: LivePeekManager | null;
  onSelectWorker: (workerId: string) => void;
  onChangeLayout: (layout: FleetCanvasLayoutMode, resetPositions: boolean) => void;
  onSavePositions: (positions: Record<string, FleetCanvasPoint>) => void;
  onViewportChange: (next: CanvasViewportState) => void;
  renderInspectorPane: (worker: FleetWorker, onClose?: () => void) => HTMLElement;
  onQuickBroadcast?: (message: string) => void;
  onQuickCritique?: () => void;
  onQuickSpawn?: () => void;
  onRetryWorker?: (workerId: string) => void;
  onContextMenuWorker?: (workerId: string, clientX: number, clientY: number) => void;
  renderVoiceMic?: (inputEl: HTMLInputElement) => HTMLElement | null;
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>
): SVGElementTagNameMap[K] {
  const n = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    n.setAttribute(k, String(v));
  }
  return n;
}

function buildCurvePath(
  from: FleetCanvasPoint,
  to: FleetCanvasPoint,
  nodeW: number,
  nodeH: number,
  isHorizontal: boolean,
  isLiving = false
): string {
  if (isLiving) {
    // Connect smoothly between circular avatar stage centers, trimmed outside each aura ring!
    const fx = from.x + nodeW / 2;
    const fy = from.y + 42;
    const tx = to.x + nodeW / 2;
    const ty = to.y + 42;
    const dx = tx - fx;
    const dy = ty - fy;
    const dist = Math.max(1, Math.hypot(dx, dy));
    const pad = Math.min(44, dist * 0.28);
    const sx = fx + (dx / dist) * pad;
    const sy = fy + (dy / dist) * pad;
    const ex = tx - (dx / dist) * pad;
    const ey = ty - (dy / dist) * pad;
    const mx = (sx + ex) / 2;
    const my = (sy + ey) / 2;
    const curve = Math.min(42, dist * 0.14);
    const nx = (-dy / dist) * curve;
    const ny = (dx / dist) * curve;
    return `M ${Math.round(sx)} ${Math.round(sy)} Q ${Math.round(mx + nx)} ${Math.round(my + ny)}, ${Math.round(ex)} ${Math.round(ey)}`;
  }

  const fx = from.x + nodeW / 2;
  const fy = from.y + nodeH / 2;
  const tx = to.x + nodeW / 2;
  const ty = to.y + nodeH / 2;

  if (isHorizontal) {
    const sx = to.x >= from.x ? from.x + nodeW : from.x;
    const ex = to.x >= from.x ? to.x : to.x + nodeW;
    const dx = Math.max(40, Math.abs(ex - sx) * 0.45);
    const dir = ex >= sx ? 1 : -1;
    return `M ${sx} ${fy} C ${sx + dx * dir} ${fy}, ${ex - dx * dir} ${ty}, ${ex} ${ty}`;
  }

  const sy = to.y >= from.y ? from.y + nodeH : from.y;
  const ey = to.y >= from.y ? to.y : to.y + nodeH;
  const dy = Math.max(36, Math.abs(ey - sy) * 0.48);
  const dir = ey >= sy ? 1 : -1;
  return `M ${fx} ${sy} C ${fx} ${sy + dy * dir}, ${tx} ${ey - dy * dir}, ${tx} ${ey}`;
}

export function renderFleetCanvas(opts: RenderFleetCanvasOptions): HTMLElement {
  const { run: rawRun, discoveredAgents } = opts;
  // Clone viewport locally so mutating filter/density doesn't pre-mutate caller's state before diffing in onViewportChange
  const viewport: CanvasViewportState = { ...opts.viewport };
  // Micro-strips and living badges are rebuilt with the canvas; stale entries are dropped.
  microStripEls.clear();
  livingPreviewBadgeEls.clear();
  const activeWorkers = rawRun.workers.filter((w) => !w.superseded);
  const supersededCount = rawRun.workers.length - activeWorkers.length;
  const run: FleetRun =
    supersededCount > 0 && activeWorkers.length > 0 ? { ...rawRun, workers: activeWorkers } : rawRun;
  const layout = resolveEffectiveCanvasLayout(run);
  const rawDensity: CanvasDensityMode = viewport.densityMode || 'living';
  const isLiving = rawDensity !== 'card';
  const focusFilter: CanvasFocusFilter = viewport.focusFilter || 'all';
  const stageFilter: number | null = viewport.stageFilter ?? null;

  const nodeW = isLiving ? LIVING_W : CARD_W;
  const nodeH = isLiving ? LIVING_H : CARD_H;

  const autoPos = computeAutoCanvasPositions(run, layout, isLiving);
  const stagesMap = computeWorkerStages(run.workers);

  // Merge persisted manual overrides with auto-computed coordinates
  const posMap = new Map<string, FleetCanvasPoint>();
  for (const w of run.workers) {
    const saved = w.canvasPos;
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
      posMap.set(w.id, { x: saved.x, y: saved.y });
    } else {
      posMap.set(w.id, autoPos[w.id] || { x: 64, y: 64 });
    }
  }

  // Build 1-hop adjacency map (Coordinator links + DAG deps + Peer mailbox) for Obsidian Hover Spotlight!
  const adjacency = new Map<string, Set<string>>();
  const ensureAdj = (id: string) => {
    let s = adjacency.get(id);
    if (!s) {
      s = new Set<string>();
      adjacency.set(id, s);
    }
    return s;
  };
  const coord = run.workers.find((w) => w.isCoordinator);
  if (coord) {
    for (const w of run.workers) {
      if (w.id === coord.id) continue;
      if (!w.dependsOn?.length) {
        ensureAdj(coord.id).add(w.id);
        ensureAdj(w.id).add(coord.id);
      }
    }
  }
  for (const w of run.workers) {
    for (const dep of w.dependsOn || []) {
      ensureAdj(w.id).add(dep);
      ensureAdj(dep).add(w.id);
    }
  }
  for (const m of run.mailbox.slice(-24)) {
    if (posMap.has(m.fromId) && posMap.has(m.toId) && m.fromId !== m.toId) {
      ensureAdj(m.fromId).add(m.toId);
      ensureAdj(m.toId).add(m.fromId);
    }
  }

  // Executive Mission Strip stats by DAG stage
  const stageBuckets = new Map<number, FleetWorker[]>();
  for (const w of run.workers) {
    const st = stagesMap.get(w.id) ?? 0;
    const arr = stageBuckets.get(st) || [];
    arr.push(w);
    stageBuckets.set(st, arr);
  }
  const sortedStages = [...stageBuckets.keys()].sort((a, b) => a - b);
  const activeAttentionCount = run.workers.filter(
    (w) => w.status === 'working' || w.status === 'needs_you' || w.status === 'failed'
  ).length;
  const doneCount = run.workers.filter((w) => w.status === 'done').length;

  const layoutMeta = CANVAS_LAYOUT_META.find((m) => m.id === layout) || CANVAS_LAYOUT_META[0];
  const layoutReason = run.canvasLayoutReason || layoutMeta.desc;

  const zoomLabel = el('span', {
    className: 'fleet-canvas-zoom-val',
    text: `${Math.round(viewport.zoom * 100)}%`,
  });

  let updateMinimap: (() => void) | null = null;

  const applyTransform = (world: HTMLElement) => {
    world.style.transform = `translate(${Math.round(viewport.panX)}px, ${Math.round(
      viewport.panY
    )}px) scale(${viewport.zoom})`;
    zoomLabel.textContent = `${Math.round(viewport.zoom * 100)}%`;
    updateMinimap?.();
  };

  const runFitAll = () => {
    const pts = [...posMap.values()];
    if (pts.length === 0) return;
    const minX = Math.min(...pts.map((p) => p.x));
    const minY = Math.min(...pts.map((p) => p.y));
    const maxX = Math.max(...pts.map((p) => p.x + nodeW));
    const maxY = Math.max(...pts.map((p) => p.y + nodeH));
    const contentW = Math.max(320, maxX - minX + 110);
    const contentH = Math.max(220, maxY - minY + 140);
    const vw = Math.max(420, stageEl.clientWidth - 36);
    const vh = Math.max(300, stageEl.clientHeight - 110);
    const z = Math.max(0.45, Math.min(1, Number(Math.min(vw / contentW, vh / contentH).toFixed(2))));
    viewport.zoom = z;
    viewport.panX = Math.round((vw - (maxX - minX) * z) / 2 - minX * z) + 18;
    viewport.panY = Math.round((vh - (maxY - minY) * z) / 2 - minY * z) + 56;
    viewport.autoFittedRunId = run.id;
    applyTransform(worldEl);
    opts.onViewportChange({ ...viewport });
  };

  // Floating Top-Left Island: Progress + Stage Filter + Focus Filter + Density Switch
  const topLeftIsland = el(
    'div',
    { className: 'fleet-float-island is-top-left' },
    el('span', { className: 'fleet-mission-kpi', text: `进度 ${doneCount}/${run.workers.length}` }),
    ...(sortedStages.length > 1
      ? sortedStages.map((stIdx) => {
          const list = stageBuckets.get(stIdx) || [];
          const stDone = list.filter((w) => w.status === 'done').length;
          const stWarn = list.some((w) => w.status === 'needs_you' || w.status === 'failed');
          const stBusy = list.some((w) => w.status === 'working');
          const isStageActive = stageFilter === stIdx;
          return el('button', {
            className: `fleet-float-pill${isStageActive ? ' is-active' : ''}${
              stWarn ? ' is-warn' : stBusy ? ' is-busy' : stDone === list.length ? ' is-done' : ''
            }`,
            text: `阶段${stIdx} ${stDone}/${list.length}`,
            title: `点击仅聚焦阶段 ${stIdx} 的 ${list.length} 个 Agent`,
            attrs: { type: 'button' },
            on: {
              click: () => {
                viewport.stageFilter = isStageActive ? null : stIdx;
                opts.onViewportChange({ ...viewport });
              },
            },
          });
        })
      : []),
    el('span', { className: 'fleet-float-sep' }),
    ...(
      [
        { id: 'all', label: `全部 ${run.workers.length}` },
        { id: 'active', label: `进行中 ${activeAttentionCount}` },
        { id: 'done', label: `完成 ${doneCount}` },
      ] as Array<{ id: CanvasFocusFilter; label: string }>
    ).map((f) =>
      el('button', {
        className: `fleet-float-pill${focusFilter === f.id ? ' is-active' : ''}`,
        text: f.label,
        attrs: { type: 'button' },
        on: {
          click: () => {
            viewport.focusFilter = f.id;
            opts.onViewportChange({ ...viewport });
          },
        },
      })
    ),
    el('span', { className: 'fleet-float-sep' }),
    el(
      'div',
      { className: 'fleet-density-seg', title: '切换「简洁头像」画布与「详情卡片」模式' },
      el('button', {
        className: `fleet-float-pill${isLiving ? ' is-active' : ''}`,
        text: '简洁头像',
        attrs: { type: 'button' },
        on: {
          click: () => {
            if (isLiving) return;
            viewport.densityMode = 'living';
            viewport.autoFittedRunId = undefined;
            opts.onViewportChange({ ...viewport });
          },
        },
      }),
      el('button', {
        className: `fleet-float-pill${!isLiving ? ' is-active' : ''}`,
        text: '卡片',
        attrs: { type: 'button' },
        on: {
          click: () => {
            if (!isLiving) return;
            viewport.densityMode = 'card';
            viewport.autoFittedRunId = undefined;
            opts.onViewportChange({ ...viewport });
          },
        },
      })
    )
  );

  // Floating Bottom-Left Island: 5-in-1 Layout Dropdown + Auto-Arrange + Zoom + Fit + Paper-Plane Replay
  const layoutSelect = el(
    'select',
    {
      className: 'fleet-float-select',
      title: `${layoutMeta.label}：${layoutReason}`,
      on: {
        change: (ev) => {
          const nextLayout = (ev.target as HTMLSelectElement).value as FleetCanvasLayoutMode;
          viewport.autoFittedRunId = undefined;
          opts.onChangeLayout(nextLayout, true);
        },
      },
    },
    ...CANVAS_LAYOUT_META.map((m) =>
      el('option', {
        text: m.label,
        attrs: { value: m.id, selected: layout === m.id },
      })
    )
  );

  const topRightIsland = el(
    'div',
    { className: 'fleet-float-island is-top-right' },
    layoutSelect,
    el('button', {
      className: 'fleet-float-pill',
      text: '重排',
      title: '清除手动拖拽坐标并重新自动排布',
      attrs: { type: 'button' },
      on: {
        click: () => {
          viewport.autoFittedRunId = undefined;
          opts.onChangeLayout(layout, true);
        },
      },
    }),
    el('span', { className: 'fleet-float-sep' }),
    el('button', {
      className: 'fleet-float-icon-btn',
      text: '-',
      title: '缩小画布',
      attrs: { type: 'button' },
      on: {
        click: () => {
          viewport.zoom = Math.max(0.42, Number((viewport.zoom - 0.1).toFixed(2)));
          applyTransform(worldEl);
          opts.onViewportChange({ ...viewport });
        },
      },
    }),
    zoomLabel,
    el('button', {
      className: 'fleet-float-icon-btn',
      text: '+',
      title: '放大画布',
      attrs: { type: 'button' },
      on: {
        click: () => {
          viewport.zoom = Math.min(1.5, Number((viewport.zoom + 0.1).toFixed(2)));
          applyTransform(worldEl);
          opts.onViewportChange({ ...viewport });
        },
      },
    }),
    el('button', {
      className: 'fleet-float-pill',
      text: '适配',
      title: '自动缩放并居中展示画布中的全部 Agent',
      attrs: { type: 'button' },
      on: { click: () => runFitAll() },
    }),
    el(
      'button',
      {
        className: 'fleet-float-pill',
        title: '在画布上回放最近的 Agent 间协同通信折纸小飞机航线',
        attrs: { type: 'button' },
        on: { click: () => replayOrigamiFlights() },
      },
      svgIcon('send', 11),
      el('span', { text: '回放' })
    )
  );

  // SVG Edge Layer (with subtle constellation rings + spotlight-aware edges!)
  const svgLayer = svgEl('svg', {
    class: 'fleet-canvas-svg',
    width: 3600,
    height: 2400,
    viewBox: '0 0 3600 2400',
  });

  const edgeEls: SVGPathElement[] = [];

  const redrawEdges = () => {
    while (svgLayer.firstChild) svgLayer.removeChild(svgLayer.firstChild);
    edgeEls.length = 0;

    const defs = svgEl('defs', {});
    const mkArrow = (id: string, color: string) => {
      const m = svgEl('marker', {
        id,
        viewBox: '0 0 10 10',
        refX: 8,
        refY: 5,
        markerWidth: 6,
        markerHeight: 6,
        orient: 'auto-start-reverse',
      });
      m.appendChild(svgEl('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: color }));
      return m;
    };
    defs.appendChild(mkArrow('fleet-arrow-dep', 'var(--accent, #6366f1)'));
    defs.appendChild(mkArrow('fleet-arrow-peer', '#f59e0b'));
    defs.appendChild(mkArrow('fleet-arrow-coord', 'var(--text-muted, #94a3b8)'));
    svgLayer.appendChild(defs);

    // Subtle Obsidian-style spherical guide orbits + center aura in constellation layout
    if (layout === 'constellation') {
      const cx = 760;
      const cy = 460;
      const auraGrad = svgEl('radialGradient', {
        id: 'fleet-constellation-aura',
        cx: '50%',
        cy: '50%',
        r: '50%',
      });
      auraGrad.appendChild(svgEl('stop', { offset: '0%', 'stop-color': 'var(--accent, #6366f1)', 'stop-opacity': '0.16' }));
      auraGrad.appendChild(svgEl('stop', { offset: '62%', 'stop-color': 'var(--accent, #6366f1)', 'stop-opacity': '0.04' }));
      auraGrad.appendChild(svgEl('stop', { offset: '100%', 'stop-color': 'var(--accent, #6366f1)', 'stop-opacity': '0' }));
      defs.appendChild(auraGrad);
      svgLayer.appendChild(
        svgEl('circle', {
          cx,
          cy,
          r: isLiving ? 220 : 280,
          fill: 'url(#fleet-constellation-aura)',
        })
      );
      const baseR = isLiving ? 182 : 300;
      const ringGap = isLiving ? 156 : 262;
      const ryRatio = isLiving ? 0.82 : 0.88;
      const rings: Array<{ r: number; label: string }> = [
        { r: baseR, label: '核心环' },
        { r: baseR + ringGap, label: '协作环' },
        { r: baseR + ringGap * 2, label: '扩展环' },
      ];
      for (const ring of rings) {
        const ry = Math.round(ring.r * ryRatio);
        svgLayer.appendChild(
          svgEl('ellipse', {
            cx,
            cy,
            rx: ring.r,
            ry,
            class: 'fleet-constellation-orbit',
          })
        );
        const lbl = svgEl('text', {
          x: cx + 8,
          y: cy - ry - 5,
          class: 'fleet-orbit-label',
        });
        lbl.textContent = ring.label;
        svgLayer.appendChild(lbl);
      }
    }

    const horizontalPreferred = layout === 'pipeline' || layout === 'arena';

    const pushEdge = (
      fromId: string,
      toId: string,
      d: string,
      cls: string,
      marker: string,
      tooltip?: string
    ) => {
      const p = svgEl('path', {
        d,
        class: `fleet-edge ${cls}`,
        'marker-end': `url(#${marker})`,
        'data-from': fromId,
        'data-to': toId,
      });
      if (tooltip) {
        const titleNode = svgEl('title', {});
        titleNode.textContent = tooltip;
        p.appendChild(titleNode);
      }
      svgLayer.appendChild(p);
      edgeEls.push(p);
    };

    // 1. Coordinator -> direct child workers
    if (coord) {
      const cPos = posMap.get(coord.id);
      if (cPos) {
        for (const w of run.workers) {
          if (w.isCoordinator) continue;
          if (w.dependsOn && w.dependsOn.length > 0 && layout === 'pipeline') continue;
          const tPos = posMap.get(w.id);
          if (!tPos) continue;
          const isActive = w.status === 'working' || coord.status === 'working';
          pushEdge(
            coord.id,
            w.id,
            buildCurvePath(cPos, tPos, nodeW, nodeH, layout === 'pipeline', isLiving),
            `fleet-edge-coord${isActive ? ' is-flowing' : ''}`,
            'fleet-arrow-coord'
          );
        }
      }
    }

    // 2. DAG dependsOn edges
    for (const w of run.workers) {
      if (!w.dependsOn || w.dependsOn.length === 0) continue;
      const toPos = posMap.get(w.id);
      if (!toPos) continue;
      for (const depId of w.dependsOn) {
        const fromPos = posMap.get(depId);
        if (!fromPos) continue;
        const depWorker = run.workers.find((x) => x.id === depId);
        const isFlowing = depWorker?.status === 'done' || w.status === 'working';
        const depArtifacts = depWorker?.touchedArtifactPaths?.length || 0;
        const edgeTip = `${depWorker?.title || depId} -> ${w.title}${
          depArtifacts > 0 ? `（移交 ${depArtifacts} 个产物）` : '（任务交接）'
        }`;
        pushEdge(
          depId,
          w.id,
          buildCurvePath(fromPos, toPos, nodeW, nodeH, horizontalPreferred, isLiving),
          `fleet-edge-dep${isFlowing ? ' is-flowing' : ''}`,
          'fleet-arrow-dep',
          edgeTip
        );
      }
    }

    // 3. Recent Peer-to-Peer mailbox links
    const seenPairs = new Set<string>();
    const recentPeerMsgs = [...run.mailbox]
      .reverse()
      .filter((m) => posMap.has(m.fromId) && posMap.has(m.toId) && m.fromId !== m.toId)
      .slice(0, 10);
    for (const m of recentPeerMsgs) {
      const key = `${m.fromId}->${m.toId}`;
      if (seenPairs.has(key)) continue;
      seenPairs.add(key);
      const fromPos = posMap.get(m.fromId);
      const toPos = posMap.get(m.toId);
      if (!fromPos || !toPos) continue;
      pushEdge(
        m.fromId,
        m.toId,
        buildCurvePath(fromPos, toPos, nodeW, nodeH, true, isLiving),
        'fleet-edge-peer is-flowing',
        'fleet-arrow-peer',
        `${m.fromLabel} -> ${m.toLabel}: ${m.subject}`
      );
    }
  };

  const worldEl = el('div', { className: 'fleet-canvas-world' });
  worldEl.appendChild(svgLayer);
  applyTransform(worldEl);
  redrawEdges();

  const nodeElMap = new Map<string, HTMLElement>();

  // Obsidian-style Hover / Selection / Stage Spotlight Controller
  const applySpotlight = (focusWorkerId: string | null) => {
    const activeFocus = focusWorkerId || opts.selectedWorkerId || null;
    const hasFilter = Boolean(activeFocus || stageFilter !== null || focusFilter !== 'all');
    worldEl.classList.toggle('has-spotlight', hasFilter);

    const litNodes = new Set<string>();
    for (const w of run.workers) {
      let lit = true;
      if (activeFocus) {
        lit = w.id === activeFocus || Boolean(adjacency.get(activeFocus)?.has(w.id));
      } else {
        if (stageFilter !== null && (stagesMap.get(w.id) ?? 0) !== stageFilter) lit = false;
        if (focusFilter === 'active') {
          lit = lit && (w.status === 'working' || w.status === 'needs_you' || w.status === 'failed' || w.status === 'monitoring');
        } else if (focusFilter === 'done') {
          lit = lit && w.status === 'done';
        }
      }
      if (lit) litNodes.add(w.id);
      const node = nodeElMap.get(w.id);
      if (node) {
        node.classList.toggle('is-lit', lit);
        node.classList.toggle('is-dimmed', hasFilter && !lit);
      }
    }

    for (const edge of edgeEls) {
      const f = edge.getAttribute('data-from') || '';
      const t = edge.getAttribute('data-to') || '';
      const edgeLit = activeFocus
        ? f === activeFocus || t === activeFocus
        : litNodes.has(f) && litNodes.has(t);
      edge.classList.toggle('is-lit', hasFilter && edgeLit);
      edge.classList.toggle('is-dimmed', hasFilter && !edgeLit);
    }
  };

  const hasActiveSubagents = run.workers.some(
    (x) => !x.isCoordinator && (x.status === 'working' || x.status === 'queued')
  );

  // Detect very recent mailbox traffic (< 6s) for transient sending/receiving choreography & peer gaze
  const trafficNowMs = Date.now();
  const recentSendTarget = new Map<string, string>();
  const recentRecvSource = new Map<string, string>();
  for (const m of run.mailbox.slice(-8)) {
    const tsMs = Date.parse(m.timestamp || '');
    if (Number.isFinite(tsMs) && trafficNowMs - tsMs < 6000) {
      if (m.fromId && m.toId && m.toId !== '@all') {
        recentSendTarget.set(m.fromId, m.toId);
        recentRecvSource.set(m.toId, m.fromId);
      }
    }
  }

  // Render interactive draggable agent nodes (Bubble mode or Card mode)
  for (const w of run.workers) {
    const pos = posMap.get(w.id) || { x: 64, y: 64 };
    let mood = resolveAgentMood(w);
    let transientMood: AgentMood | null = null;
    let transientUntilMs: number | undefined;
    let lookTarget: { dx: number; dy: number } | null = null;

    const computeLookTo = (otherId?: string): { dx: number; dy: number } | null => {
      if (!otherId) return null;
      const other = posMap.get(otherId);
      if (!other) return null;
      const dx = other.x - pos.x;
      const dy = other.y - pos.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 1) return null;
      return { dx: dx / dist, dy: dy / dist };
    };

    if (recentSendTarget.has(w.id)) {
      transientMood = 'sending';
      transientUntilMs = trafficNowMs + 4500;
      lookTarget = computeLookTo(recentSendTarget.get(w.id));
    } else if (recentRecvSource.has(w.id)) {
      transientMood = 'receiving';
      transientUntilMs = trafficNowMs + 4500;
      lookTarget = computeLookTo(recentRecvSource.get(w.id));
    } else if (w.status === 'working' && /互评|critique|审阅|挑刺/i.test(w.progress || '')) {
      mood = 'critiquing';
    } else if (w.isCoordinator && w.status === 'working' && /汇总|综合|synth/i.test(w.progress || '')) {
      mood = 'synthesizing';
    } else if (w.status === 'blocked' && w.dependsOn && w.dependsOn.length > 0) {
      lookTarget = computeLookTo(w.dependsOn[0]);
    }

    const brand = getAgentBrand(w.engineMode, discoveredAgents);
    const failoverTrail = Array.isArray(w.failoverTrail) ? w.failoverTrail : [];
    const lastFailover = failoverTrail.length > 0 ? failoverTrail[failoverTrail.length - 1] : null;
    const failoverCompactLabel = lastFailover
      ? `${getAgentBrand(lastFailover.from, discoveredAgents).short}->${brand.short}`
      : w.activeFallbackEngine
        ? `备用:${brand.short}`
        : '';
    const failoverTooltip =
      failoverTrail.length > 0
        ? `故障转移轨迹：\n${failoverTrail
            .map(
              (f) =>
                `${getAgentBrand(f.from, discoveredAgents).label} -> ${getAgentBrand(f.to, discoveredAgents).label} (${f.reason})`
            )
            .join('\n')}`
        : w.activeFallbackEngine
          ? `已自动切换至备用引擎 ${brand.label}`
          : '';
    const artifactCount = w.touchedArtifactPaths?.length || 0;
    const gateReport = w.qualityGateReport;
    const equippedSkills = Array.isArray(w.equippedSkills) ? w.equippedSkills : [];
    const isSelected = opts.selectedWorkerId === w.id;

    const liveSnippetText =
      w.progress ||
      w.lastThinking?.slice(-80) ||
      w.lastDelta?.slice(-80) ||
      moodLabel(mood);
    const snippetEl = el('div', {
      className: 'fleet-node-snippet',
      text: liveSnippetText,
    });
    opts.liveProgressEls.set(w.id, snippetEl);

    const durStr =
      typeof w.durationMs === 'number' && Number.isFinite(w.durationMs)
        ? w.durationMs >= 1000
          ? `${(w.durationMs / 1000).toFixed(1)}s`
          : `${Math.round(w.durationMs)}ms`
        : '';
    const tokStr =
      w.estTokens && w.estTokens > 0
        ? w.estTokens >= 1000
          ? `${(w.estTokens / 1000).toFixed(1)}k tok`
          : `${w.estTokens} tok`
        : '';

    const effectiveRolePreset = w.rolePreset || inferRolePreset(w.role, w.title, w.isCoordinator);
    const roleVis = getRolePresetVisual(effectiveRolePreset);

    const avatarEl = renderAgentMoodAvatar({
      engineMode: w.engineMode,
      status: w.status,
      mood,
      unreadDone: w.unreadDone,
      isCoordinator: w.isCoordinator,
      hasSubagents: Boolean(w.isCoordinator && hasActiveSubagents),
      size: 'lg',
      sizePx: isLiving ? (w.isCoordinator ? 84 : 74) : 56,
      discovered: discoveredAgents,
      rolePreset: effectiveRolePreset,
      roleLabel: w.role || roleVis.label,
      lookTarget,
      transientMood,
      transientUntilMs,
    });

    const isTooling = w.status === 'working' && (w.activeTools?.length || 0) > 0;
    const isMonitoring = w.status === 'monitoring';
    const isTombstoned = w.resourceState === 'tombstoned';
    const snap = opts.previewSnapshot.get(w.id);
    const vitalityEl = isTooling
      ? el(
          'span',
          { className: 'fleet-node-vitality is-tooling', title: '正在执行工具' },
          el('span', { className: 'fleet-cadence-bar' }),
          el('span', { className: 'fleet-cadence-bar' }),
          el('span', { className: 'fleet-cadence-bar' })
        )
      : el('span', {
          className: `fleet-node-vitality mood-${mood}${isMonitoring ? ' is-monitoring' : ''}`,
          title: moodLabel(mood),
        });

    const nodeEl = isLiving
      ? (() => {
          // Living Avatar-Only mode: free unboxed animated sprite + soft elliptical ground glow + compact name pill
          const liveBadge = el('span', { className: 'fleet-living-badge hidden' });
          if (w.status === 'needs_you') {
            liveBadge.classList.remove('hidden');
            liveBadge.classList.add('is-warn');
            liveBadge.dataset.staticBadge = '1';
            liveBadge.textContent = '待确认';
          } else if (isTombstoned) {
            liveBadge.classList.remove('hidden');
            liveBadge.classList.add('is-tombstoned');
            liveBadge.dataset.staticBadge = '1';
            liveBadge.textContent = smartHibernationLabel();
          } else if (snap?.surface === 'artifact' && snap.artifact) {
            liveBadge.classList.remove('hidden');
            liveBadge.classList.add('is-artifact');
            liveBadge.textContent = artifactActivityBadgeLabel(snap.artifact);
          } else if (snap?.exists) {
            liveBadge.classList.remove('hidden');
            liveBadge.classList.add(snap.tombstoned ? 'is-tombstoned' : 'is-live');
            liveBadge.textContent = snap.tombstoned
              ? smartHibernationLabel()
              : snap.surface === 'terminal'
                ? '终端'
                : snap.surface === 'sandbox'
                  ? '沙箱'
                  : '浏览器';
          } else if (w.proposalIds.length > 0) {
            liveBadge.classList.remove('hidden');
            liveBadge.classList.add('is-diff');
            liveBadge.dataset.staticBadge = '1';
            liveBadge.textContent = `${w.proposalIds.length} Diff`;
          } else if (w.isCoordinator) {
            liveBadge.classList.remove('hidden');
            liveBadge.classList.add('is-coord');
            liveBadge.dataset.staticBadge = '1';
            liveBadge.textContent = '主控';
          }
          livingPreviewBadgeEls.set(w.id, liveBadge);

          const stageWrap = el(
            'div',
            { className: `fleet-living-stage mood-${mood}${w.isCoordinator ? ' is-coord' : ''}` },
            avatarEl,
            isTooling
              ? el(
                  'span',
                  { className: 'fleet-living-cadence', title: '正在执行工具' },
                  el('span', { className: 'fleet-cadence-bar' }),
                  el('span', { className: 'fleet-cadence-bar' }),
                  el('span', { className: 'fleet-cadence-bar' })
                )
              : null,
            liveBadge
          );

          const floatingPill = el(
            'div',
            { className: 'fleet-living-pill' },
            el('span', { className: `fleet-living-dot mood-${mood}` }),
            el('span', { className: 'fleet-living-name', text: w.title, title: w.title }),
            el('span', {
              className: `fleet-living-eng${failoverCompactLabel ? ' is-failover' : ''}`,
              text: failoverCompactLabel || brand.short,
              title: failoverTooltip || `当前引擎：${brand.label}`,
            })
          );

          const livingMetaRow =
            equippedSkills.length > 0 || artifactCount > 0 || gateReport
              ? el(
                  'div',
                  { className: 'fleet-living-meta' },
                  ...equippedSkills.slice(0, 1).map((sk) =>
                    el('span', {
                      className: 'fleet-living-chip is-skill',
                      text: formatSkillCapsuleLabel(sk),
                      title: `已装备技能：${equippedSkills.join(', ')}`,
                    })
                  ),
                  equippedSkills.length > 1
                    ? el('span', {
                        className: 'fleet-living-chip is-skill-more',
                        text: `+${equippedSkills.length - 1}`,
                        title: `全部 Skill：${equippedSkills.join(', ')}`,
                      })
                    : null,
                  artifactCount > 0
                    ? el('span', {
                        className: 'fleet-living-chip is-artifact',
                        text: `${artifactCount} 产物`,
                        title: `交付物：${(w.touchedArtifactPaths || []).join('\n')}`,
                      })
                    : null,
                  gateReport
                    ? el('span', {
                        className: `fleet-living-chip ${gateReport.passed ? 'is-gate-pass' : 'is-gate-fail'}`,
                        text: gateReport.passed ? '门禁通过' : `门禁 ${gateReport.issues.length}`,
                        title: gateReport.summary,
                      })
                    : null
                )
              : null;

          return el(
            'div',
            {
              className: `fleet-canvas-node is-living mood-${mood}${isSelected ? ' is-selected' : ''}${
                w.isCoordinator ? ' is-coord' : ''
              }${isTooling ? ' is-tooling' : ''}${isMonitoring ? ' is-monitoring' : ''}${
                isTombstoned ? ' is-tombstoned' : ''
              }`,
            },
            stageWrap,
            floatingPill,
            livingMetaRow
          );
        })()
      : el(
          'div',
          {
            className: `fleet-canvas-node mood-${mood}${isSelected ? ' is-selected' : ''}${
              w.isCoordinator ? ' is-coord' : ''
            }${isTooling ? ' is-tooling' : ''}${isMonitoring ? ' is-monitoring' : ''}`,
          },
          el(
            'div',
            { className: 'fleet-node-head' },
            avatarEl,
            el(
              'div',
              { className: 'fleet-node-ident' },
              el(
                'div',
                { className: 'fleet-node-title-row' },
                el('strong', { className: 'fleet-node-title', text: w.title }),
                w.isCoordinator ? el('span', { className: 'pill fleet-coord-badge', text: '主控' }) : null,
                vitalityEl
              ),
              el(
                'div',
                { className: 'fleet-node-sub-row' },
                el('span', { className: 'fleet-node-eng-pill', text: brand.label }),
                failoverCompactLabel
                  ? el('span', {
                      className: 'fleet-node-chip is-failover',
                      text: failoverCompactLabel,
                      title: failoverTooltip,
                    })
                  : null,
                el('span', { className: `fleet-node-mood-text mood-${mood}`, text: moodLabel(mood) })
              )
            )
          ),
          snippetEl,
          w.status === 'needs_you'
            ? el('div', {
                className: 'fleet-node-alert',
                text: w.askQuestion ? `待确认: ${w.askQuestion.slice(0, 42)}` : '需要你的确认 · 点击处理',
              })
            : null,
          el(
            'div',
            { className: 'fleet-node-foot' },
            w.roleKind
              ? el('span', {
                  className: `fleet-node-chip is-role-${w.roleKind}`,
                  text:
                    w.roleKind === 'research'
                      ? '调研'
                      : w.roleKind === 'execute_ops'
                      ? '执行监控'
                      : w.roleKind === 'verify'
                      ? '独立验收'
                      : '开发实现',
                })
              : null,
            ...equippedSkills.slice(0, 2).map((sk) =>
              el('span', {
                className: 'fleet-node-chip is-skill',
                title: `已装备技能：${equippedSkills.join(', ')}（右键配置）`,
                text: formatSkillCapsuleLabel(sk),
              })
            ),
            equippedSkills.length > 2
              ? el('span', {
                  className: 'fleet-node-chip is-skill',
                  title: `全部技能：${equippedSkills.join(', ')}`,
                  text: `+${equippedSkills.length - 2}`,
                })
              : null,
            artifactCount > 0
              ? el('span', {
                  className: 'fleet-node-chip is-artifact',
                  title: `产出文件：\n${(w.touchedArtifactPaths || []).join('\n')}`,
                  text: `${artifactCount} 产物`,
                })
              : null,
            gateReport
              ? el('span', {
                  className: `fleet-node-chip ${gateReport.passed ? 'is-gate-pass' : 'is-gate-fail'}`,
                  title: gateReport.summary,
                  text: gateReport.passed ? '门禁通过' : `门禁 ${gateReport.issues.length}`,
                })
              : null,
            tokStr ? el('span', { className: 'fleet-node-chip', text: tokStr }) : null,
            durStr ? el('span', { className: 'fleet-node-chip', text: durStr }) : null,
            w.proposalIds.length > 0
              ? el('span', { className: 'fleet-node-chip is-diff', text: `${w.proposalIds.length} Diff` })
              : null,
            w.worktreeBranch ? el('span', { className: 'fleet-node-chip is-wt', text: 'Worktree' }) : null,
            w.sandboxId ? el('span', { className: 'fleet-node-chip is-wt', text: `沙箱 ${w.sandboxId.slice(-6)}` }) : null,
            w.resourceState === 'tombstoned'
              ? el('span', {
                  className: 'fleet-node-chip is-tombstoned',
                  title:
                    getLocale() === 'en-US'
                      ? 'Smart Hibernation: browser and sandbox memory released; resumes automatically on wake.'
                      : '智能休眠回收：已释放浏览器与沙箱内存，唤醒或接管时自动恢复',
                  text: smartHibernationLabel(),
                })
              : null,
            w.botName ? el('span', { className: 'fleet-node-chip', text: w.botName }) : null
          ),
          // Live peek micro-strip: compact action label + throttled thumbnail.
          (() => {
            const strip = el(
              'div',
              { className: 'fleet-node-peek' },
              el('img', { className: 'fleet-node-peek-thumb', attrs: { alt: '' } }) as HTMLImageElement,
              el('span', { className: 'fleet-node-peek-label', text: '浏览器会话待命' })
            );
            const thumb = strip.querySelector('img') as HTMLImageElement;
            const label = strip.querySelector('span') as HTMLElement;
            microStripEls.set(w.id, { strip, label, thumb });
            const snap = opts.previewSnapshot.get(w.id);
            const snapIsArtifact = Boolean(snap && snap.surface === 'artifact' && snap.artifact);
            if (snap && (snap.exists || snapIsArtifact)) {
              strip.classList.add('is-live');
              strip.classList.toggle('is-masked', snap.privacyMasked);
              label.textContent =
                snapIsArtifact && snap.artifact
                  ? snap.actionLabel || snap.artifact.metaBadge || snap.artifact.fileName
                  : snap.surface === 'terminal'
                    ? snap.actionLabel || '沙箱终端运行中'
                    : snap.actionLabel || (snap.tombstoned ? smartHibernationSnapshotLabel() : '画面已连接');
              const thumbSrc =
                snap.thumbDataUrl ||
                (snapIsArtifact && snap.artifact?.kind === 'image' ? snap.artifact.imageDataUrl || null : null);
              if (thumbSrc) {
                thumb.src = thumbSrc;
                thumb.style.opacity = '1';
              }
            }
            return strip;
          })()
        );

    nodeEl.dataset.workerId = w.id;
    nodeEl.style.left = `${Math.round(pos.x)}px`;
    nodeEl.style.top = `${Math.round(pos.y)}px`;
    nodeEl.style.setProperty('--agent-accent', brand.accent);
    nodeElMap.set(w.id, nodeEl);

    // Forward card hover to bot greeting + trigger Obsidian 1-hop spotlight!
    nodeEl.addEventListener('mouseenter', () => {
      avatarEl.dispatchEvent(new MouseEvent('mouseenter'));
      applySpotlight(w.id);
      // Dismiss any legacy sidebar hover card so the unified canvas popover owns hover cleanly.
      agentHoverPeek.hideNow();
    });
    if (opts.livePeek) {
      opts.livePeek.attachHover(nodeEl, () => {
        const snapNow = opts.previewSnapshot.get(w.id);
        const hasSession = Boolean(snapNow?.exists);
        const latestAssistant = [...(w.messages || [])].reverse().find((m) => m.role === 'assistant');
        const rawThinking = (w.lastThinking || latestAssistant?.thinking || '').trim();
        const msgToolCount = (w.messages || []).reduce((acc, m) => acc + (m.tools?.length || 0), 0);
        const toolCount = Math.max(w.toolCallCount || 0, (w.activeTools?.length || 0) + msgToolCount);
        const recentTools = (w.activeTools || [])
          .filter((t) => t.tool !== 'agent.status')
          .slice(-4)
          .map((t) => `${t.tool}: ${t.summary}`.slice(0, 60));
        const roleLabel =
          w.roleKind === 'research'
            ? '调研'
            : w.roleKind === 'execute_ops'
              ? '执行监控'
              : w.roleKind === 'verify'
                ? '独立验收'
                : w.roleKind === 'implement'
                  ? '开发实现'
                  : undefined;
        const isSandboxOnly =
          Boolean(w.sandboxId) && !w.enableBrowserControl && !run.enableBrowserControl;
        const sandboxLabel = w.sandboxId
          ? run.sandboxImage
            ? `${run.sandboxImage} · ${w.sandboxId.slice(-6)}`
            : w.sandboxId.slice(-8)
          : undefined;
        const isLive = w.status === 'working' || w.status === 'monitoring';
        const timeline =
          isLive && w.liveTimeline && w.liveTimeline.length > 0
            ? w.liveTimeline
            : latestAssistant?.timeline && latestAssistant.timeline.length > 0
              ? latestAssistant.timeline
              : w.liveTimeline && w.liveTimeline.length > 0
                ? w.liveTimeline
                : undefined;
        const rawFallbackText = isLive
          ? w.lastDelta || latestAssistant?.text || ''
          : latestAssistant?.text || w.lastDelta || '';
        const cleanedFallbackText = rawFallbackText.replace(/```fleet-actions[\s\S]*?```/gi, '').trim();
        const elapsedMs =
          isLive && w.startedAt
            ? Math.max(0, Date.now() - Date.parse(w.startedAt))
            : w.durationMs;
        const elapsedText =
          typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs > 0
            ? elapsedMs >= 1000
              ? `${(elapsedMs / 1000).toFixed(1)}s`
              : `${Math.round(elapsedMs)}ms`
            : undefined;
        const promptMessages = (w.messages || [])
          .filter((m) => m.role !== 'assistant' && Boolean(m.text && m.text.trim()))
          .slice(-4)
          .map((m) => ({
            role: m.role,
            senderLabel:
              m.senderLabel ||
              (m.role === 'coordinator'
                ? '总指挥派工 → 子 Agent'
                : m.role === 'peer'
                  ? '子 Agent 回传'
                  : m.role === 'system'
                    ? '系统唤醒'
                    : w.isCoordinator
                      ? '你 → 总指挥'
                      : '你追加任务 → 子 Agent'),
            text: m.text.trim(),
            timestamp: m.timestamp,
          }));
        return {
          runId: run.id,
          workerId: w.id,
          workerTitle: w.title,
          workspaceId: w.workspaceId,
          promptMessages,
          hasSession,
          sessionKind:
            hasSession && snapNow?.surface !== 'artifact'
              ? snapNow?.surface === 'terminal' || isSandboxOnly
                ? 'sandbox'
                : 'browser'
              : 'none',
          surface: snapNow?.surface,
          artifact: snapNow?.artifact,
          terminalTail: snapNow?.terminalTail,
          tombstoned: Boolean(snapNow?.tombstoned || w.resourceState === 'tombstoned'),
          sandboxLabel,
          currentUrl: snapNow?.currentUrl,
          fallbackPreviewDataUrl: w.lastPreviewDataUrl,
          fallbackPreviewUrl: w.lastPreviewUrl,
          fallbackPreviewSurface: w.lastPreviewSurface,
          status: w.status,
          statusText: moodLabel(resolveAgentMood(w)),
          engineLabel: brand.label,
          roleLabel,
          progress: w.progress || moodLabel(resolveAgentMood(w)),
          thinkingExcerpt: rawThinking,
          toolCount,
          recentTools,
          askQuestion: w.status === 'needs_you' ? w.askQuestion : undefined,
          error: w.error,
          elapsedText,
          tokensText: tokStr || undefined,
          timeline,
          fallbackText: cleanedFallbackText,
          fallbackTools:
            w.activeTools && w.activeTools.length > 0
              ? w.activeTools
              : latestAssistant?.tools || [],
          onPinInspector: () => opts.onSelectWorker(w.id),
          onRetryWorker: opts.onRetryWorker ? () => opts.onRetryWorker?.(w.id) : undefined,
          hint: '移入浮窗可滚动阅读 · 左键固定右侧栏 · 右键快捷操作',
        };
      });
    }
    nodeEl.addEventListener('mouseleave', () => {
      avatarEl.dispatchEvent(new MouseEvent('mouseleave'));
      applySpotlight(null);
      // Unified LivePeekManager schedules its own close from the card mouseleave listener.
    });

    nodeEl.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      agentHoverPeek.hideNow();
      opts.livePeek?.forceClose();
      opts.onContextMenuWorker?.(w.id, ev.clientX, ev.clientY);
    });

    // Drag to reposition; click (< 5px) opens live inspector drawer
    nodeEl.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0) return;
      ev.stopPropagation();
      agentHoverPeek.hideNow();
      opts.livePeek?.forceClose();

      const startClientX = ev.clientX;
      const startClientY = ev.clientY;
      const orig = posMap.get(w.id) || { x: pos.x, y: pos.y };
      let moved = false;
      nodeEl.classList.add('is-dragging');

      const onMove = (mEv: MouseEvent) => {
        const dx = (mEv.clientX - startClientX) / viewport.zoom;
        const dy = (mEv.clientY - startClientY) / viewport.zoom;
        if (!moved && Math.hypot(mEv.clientX - startClientX, mEv.clientY - startClientY) > 5) {
          moved = true;
        }
        if (!moved) return;
        const nx = Math.round(orig.x + dx);
        const ny = Math.round(orig.y + dy);
        posMap.set(w.id, { x: nx, y: ny });
        nodeEl.style.left = `${nx}px`;
        nodeEl.style.top = `${ny}px`;
        redrawEdges();
        applySpotlight(w.id);
      };

      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        nodeEl.classList.remove('is-dragging');
        if (moved) {
          const updated = posMap.get(w.id);
          if (updated) {
            w.canvasPos = { ...updated };
            opts.onSavePositions({ [w.id]: { ...updated } });
          }
        } else {
          opts.onSelectWorker(w.id);
        }
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });

    worldEl.appendChild(nodeEl);
  }

  applySpotlight(null);

  // Launch & persist origami paper-plane flights so WS re-renders NEVER cut flights off mid-air!
  const perfNow = performance.now();
  const nowMs = Date.now();
  let flightDelay = 0;
  for (const m of run.mailbox.slice(-12)) {
    if (flownMailIds.has(m.id)) continue;
    const msgTime = Date.parse(m.timestamp || '');
    if (!Number.isFinite(msgTime) || nowMs - msgTime > 20000) continue;
    const fromPos = posMap.get(m.fromId);
    const toPos = posMap.get(m.toId);
    if (!fromPos || !toPos || m.fromId === m.toId) continue;
    flownMailIds.add(m.id);
    if (flownMailIds.size > 160) {
      const first = flownMailIds.values().next().value;
      if (first) flownMailIds.delete(first);
    }
    activeFlights.set(m.id, {
      id: m.id,
      runId: run.id,
      fromId: m.fromId,
      toId: m.toId,
      startAtMs: perfNow + flightDelay,
      durationMs: 1850,
    });
    flightDelay += 220;
  }

  // Mount every active flight for this run onto the current worldEl (surviving DOM rebuilds!)
  for (const [fid, flight] of [...activeFlights.entries()]) {
    if (perfNow >= flight.startAtMs + flight.durationMs) {
      activeFlights.delete(fid);
      continue;
    }
    if (flight.runId !== run.id) continue;
    const fromPos = posMap.get(flight.fromId);
    const toPos = posMap.get(flight.toId);
    if (!fromPos || !toPos) continue;
    mountOrigamiFlight(worldEl, flight, fromPos, toPos, nodeW, nodeH);
  }

  const replayOrigamiFlights = () => {
    const baseNow = performance.now();
    const pairs: Array<{ fromId: string; toId: string }> = [];
    for (const m of run.mailbox.slice(-10)) {
      if (m.fromId && m.toId && m.fromId !== m.toId && posMap.has(m.fromId) && posMap.has(m.toId)) {
        pairs.push({ fromId: m.fromId, toId: m.toId });
      }
    }
    // Fallback: relay ring across visible workers if no peer mailbox messages yet
    if (pairs.length === 0 && run.workers.length >= 2) {
      const ids = run.workers.slice(0, 8).map((w) => w.id).filter((id) => posMap.has(id));
      for (let i = 0; i < ids.length; i += 1) {
        pairs.push({ fromId: ids[i], toId: ids[(i + 1) % ids.length] });
      }
    }
    pairs.forEach((pair, idx) => {
      const f: ActiveOrigamiFlight = {
        id: `replay_${Date.now()}_${idx}`,
        runId: run.id,
        fromId: pair.fromId,
        toId: pair.toId,
        startAtMs: baseNow + idx * 240,
        durationMs: 1850,
      };
      activeFlights.set(f.id, f);
      const fp = posMap.get(f.fromId);
      const tp = posMap.get(f.toId);
      if (fp && tp) {
        mountOrigamiFlight(worldEl, f, fp, tp, nodeW, nodeH);
      }
    });
  };

  // Interactive bird's-eye minimap when >= 6 agents so large fleets never get lost
  let minimapEl: HTMLElement | null = null;
  if (run.workers.length >= 6) {
    const mmCanvas = el('canvas', { className: 'fleet-minimap-canvas' });
    const MM_W = 156;
    const MM_H = 100;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    mmCanvas.width = MM_W * dpr;
    mmCanvas.height = MM_H * dpr;
    mmCanvas.style.width = `${MM_W}px`;
    mmCanvas.style.height = `${MM_H}px`;

    let mmBounds = { minX: 0, minY: 0, scale: 0.1, offX: 8, offY: 8 };

    updateMinimap = () => {
      const ctx = mmCanvas.getContext('2d');
      if (!ctx) return;
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, MM_W, MM_H);

      const pts = [...posMap.values()];
      if (pts.length === 0) {
        ctx.restore();
        return;
      }
      const minX = Math.min(...pts.map((p) => p.x)) - 60;
      const minY = Math.min(...pts.map((p) => p.y)) - 60;
      const maxX = Math.max(...pts.map((p) => p.x + nodeW)) + 60;
      const maxY = Math.max(...pts.map((p) => p.y + nodeH)) + 60;
      const spanW = Math.max(240, maxX - minX);
      const spanH = Math.max(160, maxY - minY);
      const scale = Math.min((MM_W - 14) / spanW, (MM_H - 14) / spanH);
      const offX = (MM_W - spanW * scale) / 2;
      const offY = (MM_H - spanH * scale) / 2;
      mmBounds = { minX, minY, scale, offX, offY };

      // Draw each agent dot colored by status
      for (const w of run.workers) {
        const p = posMap.get(w.id);
        if (!p) continue;
        const dx = offX + (p.x + nodeW / 2 - minX) * scale;
        const dy = offY + (p.y + nodeH / 2 - minY) * scale;
        let fill = '#94a3b8';
        if (w.status === 'working') fill = '#3b82f6';
        else if (w.status === 'needs_you') fill = '#f59e0b';
        else if (w.status === 'done') fill = '#10b981';
        else if (w.status === 'failed') fill = '#ef4444';
        ctx.beginPath();
        ctx.arc(dx, dy, w.isCoordinator ? 4.2 : 2.8, 0, Math.PI * 2);
        ctx.fillStyle = fill;
        ctx.fill();
        if (opts.selectedWorkerId === w.id) {
          ctx.strokeStyle = '#6366f1';
          ctx.lineWidth = 1.4;
          ctx.stroke();
        }
      }

      // Draw current viewport rectangle
      const vw = stageEl.clientWidth || 720;
      const vh = stageEl.clientHeight || 480;
      const viewLeft = -viewport.panX / viewport.zoom;
      const viewTop = -viewport.panY / viewport.zoom;
      const viewW = vw / viewport.zoom;
      const viewH = vh / viewport.zoom;
      const rx = offX + (viewLeft - minX) * scale;
      const ry = offY + (viewTop - minY) * scale;
      const rw = Math.max(12, viewW * scale);
      const rh = Math.max(10, viewH * scale);
      ctx.strokeStyle = 'rgba(99, 102, 241, 0.78)';
      ctx.fillStyle = 'rgba(99, 102, 241, 0.10)';
      ctx.lineWidth = 1.1;
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.restore();
    };

    mmCanvas.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const rect = mmCanvas.getBoundingClientRect();
      const mx = ev.clientX - rect.left;
      const my = ev.clientY - rect.top;
      const worldX = mmBounds.minX + (mx - mmBounds.offX) / mmBounds.scale;
      const worldY = mmBounds.minY + (my - mmBounds.offY) / mmBounds.scale;
      const vw = stageEl.clientWidth || 720;
      const vh = stageEl.clientHeight || 480;
      viewport.panX = Math.round(vw / 2 - worldX * viewport.zoom);
      viewport.panY = Math.round(vh / 2 - worldY * viewport.zoom);
      applyTransform(worldEl);
      opts.onViewportChange({ ...viewport });
    });

    minimapEl = el(
      'div',
      { className: 'fleet-canvas-minimap', title: '鸟瞰缩略图（点击可快速跳转视角）' },
      mmCanvas
    );
  }

  // Floating Quick-Command Dock (@all broadcast + cross-critique + spawn)
  let quickDockEl: HTMLElement | null = null;
  if (opts.onQuickBroadcast || opts.onQuickCritique || opts.onQuickSpawn) {
    const quickInput = el('input', {
      className: 'fleet-dock-input',
      attrs: {
        type: 'text',
        placeholder: `向全部 ${run.workers.length} 个 Agent 群发指令 (@all)...`,
      },
    });
    const sendQuick = () => {
      const text = quickInput.value.trim();
      if (!text || !opts.onQuickBroadcast) return;
      quickInput.value = '';
      opts.onQuickBroadcast(text);
    };
    quickInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        sendQuick();
      }
    });
    const canCritique =
      Boolean(opts.onQuickCritique) &&
      run.workers.filter((w) => !w.isCoordinator && (w.status === 'done' || w.status === 'idle')).length >= 2;

    const dockMicBtn = opts.onQuickBroadcast && opts.renderVoiceMic ? opts.renderVoiceMic(quickInput) : null;
    quickDockEl = el(
      'div',
      { className: 'fleet-canvas-dock' },
      opts.onQuickBroadcast ? quickInput : null,
      dockMicBtn,
      opts.onQuickBroadcast
        ? el(
            'button',
            {
              className: 'btn btn-primary btn-xs',
              title: '向全部 Agent 群发指令',
              attrs: { type: 'button' },
              on: { click: () => sendQuick() },
            },
            svgIcon('send', 12),
            el('span', { text: '群发' })
          )
        : null,
      canCritique
        ? el(
            'button',
            {
              className: 'btn btn-secondary btn-xs',
              title: '一键触发已完成 Agent 交叉互评',
              attrs: { type: 'button' },
              on: { click: () => opts.onQuickCritique?.() },
            },
            svgIcon('sliders', 12),
            el('span', { text: '互评' })
          )
        : null,
      opts.onQuickSpawn
        ? el(
            'button',
            {
              className: 'btn btn-ghost btn-xs',
              title: '向画布追加新的 Agent Worker',
              attrs: { type: 'button' },
              on: { click: () => opts.onQuickSpawn?.() },
            },
            svgIcon('plus', 12),
            el('span', { text: '追加' })
          )
        : null
    );
  }

  const stageEl = el(
    'div',
    { className: 'fleet-canvas-viewport' },
    worldEl,
    topLeftIsland,
    topRightIsland,
    minimapEl,
    quickDockEl
  );
  const stageColEl = el('div', { className: 'fleet-canvas-stage-col' }, stageEl);

  // Auto-fit once whenever switching to a new run so both 4-node and 15-node fleets frame cleanly!
  if (run.workers.length > 0 && viewport.autoFittedRunId !== run.id) {
    window.requestAnimationFrame(() => {
      if (stageEl.isConnected && stageEl.clientWidth > 100) {
        runFitAll();
      }
    });
  } else {
    window.requestAnimationFrame(() => updateMinimap?.());
  }

  stageEl.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0) return;
    if (
      (ev.target as HTMLElement).closest(
        '.fleet-canvas-node, .fleet-float-island, .fleet-canvas-minimap, .fleet-canvas-dock'
      )
    ) {
      return;
    }
    const startX = ev.clientX;
    const startY = ev.clientY;
    const origPanX = viewport.panX;
    const origPanY = viewport.panY;
    let panned = false;
    stageEl.classList.add('is-panning');

    const onMove = (mEv: MouseEvent) => {
      if (!panned && Math.hypot(mEv.clientX - startX, mEv.clientY - startY) > 4) {
        panned = true;
      }
      viewport.panX = origPanX + (mEv.clientX - startX);
      viewport.panY = origPanY + (mEv.clientY - startY);
      applyTransform(worldEl);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      stageEl.classList.remove('is-panning');
      if (panned) {
        opts.onViewportChange({ ...viewport });
      } else {
        // Clicking blank canvas space smoothly closes the right inspector drawer back to full-width canvas.
        opts.onSelectWorker('');
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  stageEl.addEventListener(
    'wheel',
    (ev) => {
      if (ev.ctrlKey || ev.metaKey) {
        ev.preventDefault();
        const delta = ev.deltaY > 0 ? -0.06 : 0.06;
        viewport.zoom = Math.max(0.35, Math.min(1.6, Number((viewport.zoom + delta).toFixed(2))));
        applyTransform(worldEl);
        opts.onViewportChange({ ...viewport });
      } else {
        ev.preventDefault();
        viewport.panX = Math.round(viewport.panX - ev.deltaX);
        viewport.panY = Math.round(viewport.panY - ev.deltaY);
        applyTransform(worldEl);
        opts.onViewportChange({ ...viewport });
      }
    },
    { passive: false }
  );

  const selectedWorker = opts.selectedWorkerId
    ? run.workers.find((w) => w.id === opts.selectedWorkerId) || null
    : null;

  const inspectorEl = selectedWorker
    ? el(
        'div',
        { className: 'fleet-canvas-inspector' },
        opts.renderInspectorPane(selectedWorker, () => opts.onSelectWorker(''))
      )
    : null;

  return el(
    'div',
    { className: `fleet-canvas-shell${inspectorEl ? ' has-inspector' : ''}` },
    stageColEl,
    inspectorEl
  );
}
