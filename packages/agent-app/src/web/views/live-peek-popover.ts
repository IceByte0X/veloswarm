import type {
  ClientWsMessage,
  DaemonWsEvent,
  FleetArtifactKind,
  FleetArtifactPreview,
  FleetArtifactSlide,
  FleetPreviewSurface,
  FleetTimelineBlock,
  FleetToolTrace,
  FleetWorkerStatus,
} from '@synapse/shared-protocol';
import { el, replaceContent } from '../dom';
import { svgIcon, type IconName } from '../icons';
import { renderMarkdown } from '../markdown';

/**
 * VeloSwarm v7.1 统一 Hover 富媒体观战与原生思考浮窗 + 居中接管 Sheet 窗口。
 *
 * 红线约束：
 *  - 全应用同一时刻最多 1 路活跃 Screencast：浮窗单例订阅，移开 280ms 断流；
 *  - 凭据盲填期间画面叠加毛玻璃遮罩，绝不泄露密码框内容；
 *  - 全部 DOM 使用 createElement/textContent，图标纯 SVG，无 Emoji；
 *  - 画布节点唯一 Hover 浮窗（顶部可选浏览器/沙箱/终端实时窗口，下方可滚动原生时间轴与快捷操作）。
 */

export interface LivePeekContext {
  runId: string;
  workerId: string;
  workerTitle: string;
  workspaceId: string;
  hasSession: boolean;
  sessionKind?: 'browser' | 'sandbox' | 'none';
  surface?: FleetPreviewSurface;
  artifact?: FleetArtifactPreview;
  terminalTail?: string[];
  tombstoned?: boolean;
  sandboxLabel?: string;
  currentUrl?: string;
  fallbackPreviewDataUrl?: string;
  fallbackPreviewUrl?: string;
  fallbackPreviewSurface?: FleetPreviewSurface;
  status: FleetWorkerStatus;
  statusText: string;
  engineLabel: string;
  roleLabel?: string;
  progress: string;
  thinkingExcerpt: string;
  toolCount: number;
  recentTools: string[];
  askQuestion?: string;
  error?: string;
  elapsedText?: string;
  tokensText?: string;
  timeline?: FleetTimelineBlock[];
  fallbackText?: string;
  fallbackTools?: FleetToolTrace[];
  promptMessages?: Array<{
    role: string;
    senderLabel: string;
    text: string;
    timestamp?: string;
  }>;
  onPinInspector?: () => void;
  onRetryWorker?: () => void;
  hint?: string;
}

export interface LivePeekPreviewSnapshot {
  exists: boolean;
  thumbnail: { dataUrl: string; capturedAt: string } | null;
  telemetry: TelemetryDot[];
  viewport?: { w: number; h: number };
  privacyMasked?: boolean;
  surface?: FleetPreviewSurface;
  terminalTail?: string[];
  tombstoned?: boolean;
  artifact?: FleetArtifactPreview;
}

interface TelemetryDot {
  action: 'navigate' | 'click' | 'type' | 'press';
  targetLabel: string;
  x: number | null;
  y: number | null;
  originator?: 'agent' | 'human';
}

const HOVER_SHOW_MS = 180;
const HOVER_CLOSE_MS = 280;
const POPOVER_W_MEDIA = 492;
const POPOVER_W_INFO = 468;

function actionCaption(dot: TelemetryDot): string {
  const verb =
    dot.action === 'navigate'
      ? '打开页面'
      : dot.action === 'click'
        ? '点击'
        : dot.action === 'type'
          ? '输入'
          : '按键';
  const who = dot.originator === 'human' ? '你（接管）' : 'Agent';
  const where = dot.x != null && dot.y != null ? ` (${Math.round(dot.x)}, ${Math.round(dot.y)})` : '';
  return `${who} ${verb}：${dot.targetLabel}${where}`;
}

function artifactIconName(kind: FleetArtifactKind): IconName {
  switch (kind) {
    case 'slides':
      return 'presentation';
    case 'document':
      return 'fileText';
    case 'table':
      return 'table';
    case 'html':
      return 'globe';
    case 'image':
      return 'image';
    default:
      return 'fileText';
  }
}

function artifactTypeLabel(artifact: FleetArtifactPreview): string {
  switch (artifact.kind) {
    case 'slides':
      return 'PPT 演示文稿';
    case 'document': {
      const lower = (artifact.fileName || '').toLowerCase();
      return lower.endsWith('.docx') || lower.endsWith('.doc') ? 'Word 文档' : 'Markdown 文档';
    }
    case 'table':
      return '数据表格';
    case 'html':
      return '网页产物';
    case 'image':
      return '图像产物';
    default:
      return '文档产物';
  }
}

function formatAddressLabel(
  ctx: LivePeekContext,
  latestUrl?: string,
  surface?: FleetPreviewSurface,
  artifact?: FleetArtifactPreview
): string {
  const isPersistedSnapshot = !ctx.hasSession && Boolean(ctx.fallbackPreviewDataUrl);
  const effSurface = surface || ctx.surface || (isPersistedSnapshot ? ctx.fallbackPreviewSurface : undefined);
  if ((effSurface === 'artifact' || (!ctx.hasSession && !ctx.fallbackPreviewDataUrl)) && artifact) {
    return artifact.fileName || artifact.filePath || '本地产物';
  }
  if (effSurface === 'terminal') {
    return 'sandbox · terminal';
  }
  const url = (latestUrl || ctx.currentUrl || (isPersistedSnapshot ? ctx.fallbackPreviewUrl : '') || '').trim();
  if (url) {
    return url.replace(/^https?:\/\//i, '');
  }
  if (isPersistedSnapshot) {
    return '最近操作画面';
  }
  if (ctx.sessionKind === 'sandbox' || ctx.sandboxLabel) {
    return `sandbox · ${ctx.sandboxLabel || 'isolated'}`;
  }
  return '实时画面已连接';
}

function statusToneClass(status: FleetWorkerStatus): string {
  if (status === 'working') return 'is-working';
  if (status === 'needs_you' || status === 'monitoring') return 'is-warn';
  if (status === 'done') return 'is-done';
  if (status === 'failed' || status === 'aborted') return 'is-danger';
  return 'is-muted';
}

function formatThinkingHeader(durationMs?: number, isLiveActive?: boolean): string {
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    const secs = durationMs >= 1000 ? `${Math.max(1, Math.round(durationMs / 1000))}s` : `${Math.round(durationMs)}ms`;
    return isLiveActive ? `思考 ${secs}（进行中）` : `思考 ${secs}`;
  }
  return isLiveActive ? '思考中...' : '原生思考过程';
}

function resolveTimelineBlocks(ctx: LivePeekContext): FleetTimelineBlock[] {
  if (Array.isArray(ctx.timeline) && ctx.timeline.length > 0) {
    const filtered = ctx.timeline.filter((b) => {
      if (b.kind === 'thinking' || b.kind === 'text') return Boolean(b.text && b.text.trim());
      return Array.isArray(b.tools) && b.tools.length > 0;
    });
    if (filtered.length > 0) return filtered;
  }
  const fallback: FleetTimelineBlock[] = [];
  if (ctx.thinkingExcerpt && ctx.thinkingExcerpt.trim()) {
    fallback.push({ kind: 'thinking', text: ctx.thinkingExcerpt.trim() });
  }
  const normalizedTools = (ctx.fallbackTools || [])
    .filter((t) => t && (t.tool !== 'agent.status' || Boolean(t.summary?.trim())))
    .map((t) => ({
      ...t,
      tool: t.tool || 'tool',
      summary: (t.summary || '').trim() || t.targetPath || t.tool || '执行工具',
      timestamp: t.timestamp || '',
    }));
  if (normalizedTools.length > 0) {
    fallback.push({ kind: 'tool_batch', tools: normalizedTools });
  } else if (ctx.recentTools && ctx.recentTools.length > 0) {
    const cleanedRecent = ctx.recentTools.map((s) => s.trim()).filter(Boolean);
    if (cleanedRecent.length > 0) {
      fallback.push({
        kind: 'tool_batch',
        tools: cleanedRecent.map((summary) => ({
          tool: 'tool',
          summary,
          timestamp: '',
        })),
      });
    }
  }
  const cleanedText = (ctx.fallbackText || '').replace(/```fleet-actions[\s\S]*?```/gi, '').trim();
  if (cleanedText) {
    fallback.push({ kind: 'text', text: cleanedText });
  }
  return fallback;
}

export interface DesignGrabElement {
  selector: string;
  domPath: string;
  tag: string;
  text: string;
  componentName?: string;
  url: string;
  rect: { x: number; y: number; width: number; height: number };
  styles: Record<string, string>;
}

export interface LivePeekDesignHooks {
  inspectElement?: (
    workspaceId: string,
    runId: string,
    workerId: string,
    x: number,
    y: number
  ) => Promise<{ ok: boolean; element?: DesignGrabElement; error?: string }>;
  sendDesignNotes?: (
    workspaceId: string,
    runId: string,
    workerId: string,
    markdownPrompt: string
  ) => Promise<void>;
  notify?: (kind: 'success' | 'warn' | 'error' | 'info', title: string, detail?: string) => void;
}

interface DesignAnnotationItem {
  id: string;
  element: DesignGrabElement;
  intent: '修改样式' | '修复交互' | '调整文案';
  note: string;
  cropDataUrl?: string;
}

export class LivePeekManager {
  private readonly sendFn: (msg: ClientWsMessage) => void;
  private readonly designHooks: LivePeekDesignHooks;
  private designModeActive = false;
  private designAnnotations: DesignAnnotationItem[] = [];
  private designSending = false;
  private designTrayEl: HTMLElement | null = null;
  private designToggleBtnEl: HTMLButtonElement | null = null;
  private cardEl: HTMLElement | null = null;
  private ctx: LivePeekContext | null = null;
  private getCtxFn: (() => LivePeekContext | null) | null = null;

  private popoverEl: HTMLElement | null = null;
  private chromeLeadEl: HTMLElement | null = null;
  private artifactMetaBadgeEl: HTMLElement | null = null;
  private stageEl: HTMLElement | null = null;
  private canvasEl: HTMLCanvasElement | null = null;
  private terminalEl: HTMLElement | null = null;
  private artifactStageEl: HTMLElement | null = null;
  private expandBtnEl: HTMLElement | null = null;
  private lightboxBtnEl: HTMLElement | null = null;
  private cursorEl: HTMLElement | null = null;
  private captionEl: HTMLElement | null = null;
  private maskEl: HTMLElement | null = null;
  private addressEl: HTMLElement | null = null;
  private statusBadgeEl: HTMLElement | null = null;
  private progressEl: HTMLElement | null = null;
  private metaLineEl: HTMLElement | null = null;
  private scrollBodyEl: HTMLElement | null = null;
  private timelineHostEl: HTMLElement | null = null;
  private askEl: HTMLElement | null = null;
  private errorEl: HTMLElement | null = null;
  private retryBtnEl: HTMLElement | null = null;

  private takeoverEl: HTMLElement | null = null;
  private takeoverViewportEl: HTMLElement | null = null;
  private takeoverCanvasEl: HTMLCanvasElement | null = null;
  private takeoverUrlEl: HTMLElement | null = null;

  private lightboxActive = false;
  private lightboxEl: HTMLElement | null = null;
  private lightboxBodyEl: HTMLElement | null = null;
  private lightboxFileEl: HTMLElement | null = null;
  private lightboxBadgeEl: HTMLElement | null = null;
  private lightboxTypePillEl: HTMLElement | null = null;
  private lightboxHintEl: HTMLElement | null = null;
  private lightboxKeyHandler: ((ev: KeyboardEvent) => void) | null = null;
  private lightboxWorkerId: string | null = null;
  private lightboxWorkerTitle = '';
  private lightboxArtifact: FleetArtifactPreview | null = null;
  private lightboxRenderedSig = '';

  private subscribed = false;
  private showTimer: number | null = null;
  private closeTimer: number | null = null;
  private pollTimer: number | null = null;
  private rafId: number | null = null;

  private frameImg: HTMLImageElement | null = null;
  private frameReady = false;
  private hasDrawnFrame = false;
  private takeoverFrameImg: HTMLImageElement | null = null;
  private takeoverFrameReady = false;
  private latestFrameSeq = 0;
  private appliedFrameSeq = 0;

  /** Preserve user-toggled <details> open states across live updates. */
  private readonly expandedState = new Map<string, boolean>();
  private lastTimelineSig = '';

  /** workerId -> last known thumbnail dataUrl (0ms fallback paint before live stream). */
  private readonly cachedThumbs = new Map<string, string>();
  /** workerId -> latest navigated URL from telemetry for the mini window address pill. */
  private readonly cachedUrls = new Map<string, string>();
  /** workerId -> latest preview surface kind ('browser' | 'sandbox' | 'terminal' | 'artifact'). */
  private readonly cachedSurfaces = new Map<string, FleetPreviewSurface>();
  /** workerId -> latest zero-VM artifact preview payload. */
  private readonly cachedArtifacts = new Map<string, FleetArtifactPreview>();
  /** workerId -> last seen artifact filePath (reset slide index only when file changes). */
  private readonly artifactFileByWorker = new Map<string, string>();
  /** workerId -> active slide index (preserved across live updates to the same file). */
  private readonly artifactSlideIndex = new Map<string, number>();
  /** Signature of last rendered artifact stage inside popover (prevents redundant DOM rebuilds). */
  private renderedArtifactSig = '';
  /** workerId -> latest CLI sandbox terminal tail lines. */
  private readonly cachedTerminalTails = new Map<string, string[]>();
  /** workerId -> whether latest preview reflects a frozen tombstone snapshot. */
  private readonly cachedTombstoned = new Map<string, boolean>();

  private telemetry: TelemetryDot[] = [];
  private viewport: { w: number; h: number } | null = null;
  private privacyMasked = false;

  private cursorTarget = { x: 0.5, y: 0.5 };
  private cursorCurrent = { x: 0.5, y: 0.5 };
  private lastTelemetryAtMs = 0;

  private takeoverActive = false;

  constructor(sendFn: (msg: ClientWsMessage) => void, designHooks: LivePeekDesignHooks = {}) {
    this.sendFn = sendFn;
    this.designHooks = designHooks;
  }

  /* ------------------------------------------------------------------ */
  /*  Hover wiring (unified entry for all fleet-canvas nodes)            */
  /* ------------------------------------------------------------------ */

  attachHover(cardEl: HTMLElement, getCtx: () => LivePeekContext | null): void {
    cardEl.addEventListener('mouseenter', () => {
      if (this.takeoverActive || this.lightboxActive) return;
      const ctx = getCtx();
      if (!ctx) return;
      this.cancelClose();
      if (this.popoverEl?.isConnected && this.ctx?.workerId === ctx.workerId) {
        this.ctx = ctx;
        this.getCtxFn = getCtx;
        this.syncMetaElements();
        return;
      }
      this.cardEl = cardEl;
      this.ctx = ctx;
      this.getCtxFn = getCtx;
      if (this.showTimer !== null) window.clearTimeout(this.showTimer);
      this.showTimer = window.setTimeout(() => {
        this.showTimer = null;
        if (this.takeoverActive || this.lightboxActive) return;
        const fresh = this.getCtxFn?.() || this.ctx;
        if (!fresh || fresh.workerId !== ctx.workerId) return;
        this.ctx = fresh;
        if (this.popoverEl?.isConnected) {
          this.teardownPopoverDom();
        }
        this.openPopover(cardEl);
      }, HOVER_SHOW_MS);
    });
    cardEl.addEventListener('mouseleave', () => {
      if (this.showTimer !== null) {
        window.clearTimeout(this.showTimer);
        this.showTimer = null;
      }
      if (this.ctx?.workerId) this.scheduleClose();
    });
  }

  /** Preview snapshot arrived from the run-level poll (micro-strip + popover + artifact workbench). */
  updatePreviewSnapshot(workerId: string, state: LivePeekPreviewSnapshot): void {
    if (state.thumbnail?.dataUrl) {
      this.cachedThumbs.set(workerId, state.thumbnail.dataUrl);
    }
    if (state.surface) {
      this.cachedSurfaces.set(workerId, state.surface);
    }
    if (state.artifact) {
      const prevPath = this.artifactFileByWorker.get(workerId);
      if (prevPath !== state.artifact.filePath) {
        this.artifactFileByWorker.set(workerId, state.artifact.filePath);
        this.artifactSlideIndex.set(workerId, 0);
      }
      this.cachedArtifacts.set(workerId, state.artifact);
    }
    if (Array.isArray(state.terminalTail)) {
      this.cachedTerminalTails.set(workerId, state.terminalTail);
    }
    if (state.tombstoned !== undefined) {
      this.cachedTombstoned.set(workerId, Boolean(state.tombstoned));
    }
    const navDot = [...(state.telemetry || [])].reverse().find((d) => d.action === 'navigate' && d.targetLabel);
    if (navDot?.targetLabel) {
      this.cachedUrls.set(workerId, navDot.targetLabel);
    }

    if (this.lightboxActive && this.lightboxWorkerId === workerId && state.artifact) {
      const prevArt = this.lightboxArtifact;
      const changed =
        !prevArt ||
        prevArt.filePath !== state.artifact.filePath ||
        prevArt.updatedAt !== state.artifact.updatedAt;
      this.lightboxArtifact = state.artifact;
      if (changed) {
        this.syncLightboxChromeAndBody();
      }
    }

    if (this.ctx?.workerId !== workerId) return;

    if (state.artifact || state.surface) {
      this.ctx = {
        ...this.ctx,
        surface: state.surface ?? this.ctx.surface,
        artifact: state.artifact ?? this.ctx.artifact,
      };
    }

    this.telemetry = state.telemetry || [];
    this.viewport = state.viewport || null;
    this.privacyMasked = Boolean(state.privacyMasked);
    const effArtifact = this.resolveEffectiveArtifact(this.ctx);
    const effSurface = this.resolveEffectiveSurface(this.ctx, effArtifact);
    const isArtifactMode = this.isArtifactMode(this.ctx, effSurface, effArtifact);

    if (isArtifactMode && effArtifact) {
      if (this.popoverEl?.isConnected && !this.stageEl && this.cardEl?.isConnected) {
        const anchor = this.cardEl;
        this.teardownPopoverDom();
        this.openPopover(anchor);
        return;
      }
      this.syncArtifactStage(workerId, effArtifact);
      return;
    }

    if (effSurface === 'terminal') {
      this.stageEl?.classList.remove('is-artifact');
      if (this.lightboxBtnEl) this.lightboxBtnEl.classList.add('hidden');
      if (this.artifactMetaBadgeEl) this.artifactMetaBadgeEl.classList.add('hidden');
      this.syncTerminalStage(workerId);
    } else if (state.thumbnail?.dataUrl) {
      this.stageEl?.classList.remove('is-terminal', 'is-artifact');
      if (this.lightboxBtnEl) this.lightboxBtnEl.classList.add('hidden');
      if (this.artifactMetaBadgeEl) this.artifactMetaBadgeEl.classList.add('hidden');
      if (this.expandBtnEl) this.expandBtnEl.classList.remove('hidden');
      this.refreshCachedFrame(workerId);
    }
    if (this.addressEl) {
      const addr = formatAddressLabel(this.ctx, this.cachedUrls.get(workerId), effSurface, effArtifact);
      this.addressEl.textContent = addr;
      this.addressEl.title = addr;
      this.addressEl.classList.remove('is-artifact');
    }
    if (this.takeoverUrlEl) {
      this.takeoverUrlEl.textContent = formatAddressLabel(this.ctx, this.cachedUrls.get(workerId), effSurface, effArtifact);
    }
    if (this.maskEl) {
      this.maskEl.classList.toggle('is-visible', this.privacyMasked);
    }
    const last = this.telemetry[this.telemetry.length - 1];
    if (last) {
      const vpW = Math.max(1, this.viewport?.w || 800);
      const vpH = Math.max(1, this.viewport?.h || 600);
      const nx = last.x != null ? last.x / vpW : 0.5;
      const ny = last.y != null ? last.y / vpH : 0.5;
      this.cursorTarget = { x: nx, y: ny };
      this.lastTelemetryAtMs = Date.now();
      if (this.captionEl && effSurface !== 'terminal') this.captionEl.textContent = actionCaption(last);
      if (last.action === 'click' && last.x != null && this.popoverEl?.isConnected && !this.takeoverActive) {
        this.spawnRipple(nx, ny);
      }
    }
  }

  /** Alias preserved for legacy callers. */
  handlePreviewState(workerId: string, state: LivePeekPreviewSnapshot): void {
    this.updatePreviewSnapshot(workerId, state);
  }

  private resolveEffectiveArtifact(ctx: LivePeekContext): FleetArtifactPreview | undefined {
    return this.cachedArtifacts.get(ctx.workerId) || ctx.artifact;
  }

  private resolveEffectiveSurface(
    ctx: LivePeekContext,
    artifact?: FleetArtifactPreview
  ): FleetPreviewSurface | undefined {
    const isPersistedSnapshot = !ctx.hasSession && Boolean(ctx.fallbackPreviewDataUrl);
    return (
      this.cachedSurfaces.get(ctx.workerId) ||
      ctx.surface ||
      (isPersistedSnapshot ? ctx.fallbackPreviewSurface : undefined) ||
      (artifact ? 'artifact' : undefined)
    );
  }

  private isArtifactMode(
    ctx: LivePeekContext,
    effSurface?: FleetPreviewSurface,
    artifact?: FleetArtifactPreview
  ): boolean {
    if (!artifact) return false;
    return effSurface === 'artifact' || (!ctx.hasSession && !ctx.fallbackPreviewDataUrl);
  }

  private getClampedSlideIndex(workerId: string, artifact: FleetArtifactPreview): number {
    const slides = artifact.slides || [];
    if (slides.length === 0) return 0;
    const prevPath = this.artifactFileByWorker.get(workerId);
    if (prevPath !== artifact.filePath) {
      this.artifactFileByWorker.set(workerId, artifact.filePath);
      this.artifactSlideIndex.set(workerId, 0);
      return 0;
    }
    const raw = this.artifactSlideIndex.get(workerId) ?? 0;
    const clamped = Math.max(0, Math.min(slides.length - 1, raw));
    if (clamped !== raw) this.artifactSlideIndex.set(workerId, clamped);
    return clamped;
  }

  private setSlideIndex(workerId: string, artifact: FleetArtifactPreview, nextIndex: number): void {
    const slides = artifact.slides || [];
    if (slides.length === 0) return;
    const clamped = Math.max(0, Math.min(slides.length - 1, nextIndex));
    this.artifactFileByWorker.set(workerId, artifact.filePath);
    this.artifactSlideIndex.set(workerId, clamped);
  }

  private syncArtifactStage(workerId: string, artifact: FleetArtifactPreview): void {
    if (!this.stageEl || !this.artifactStageEl) return;
    this.stageEl.classList.remove('is-terminal');
    this.stageEl.classList.add('is-artifact');
    if (this.expandBtnEl) this.expandBtnEl.classList.add('hidden');
    if (this.lightboxBtnEl) this.lightboxBtnEl.classList.remove('hidden');

    if (this.chromeLeadEl) {
      this.chromeLeadEl.className = 'live-peek-artifact-icon';
      replaceContent(this.chromeLeadEl, svgIcon(artifactIconName(artifact.kind), 13));
    }
    if (this.addressEl) {
      this.addressEl.textContent = artifact.fileName || artifact.filePath || '本地产物';
      this.addressEl.title = artifact.filePath || artifact.fileName || '';
      this.addressEl.classList.add('is-artifact');
    }
    if (this.artifactMetaBadgeEl) {
      const badgeText = (artifact.metaBadge || '').trim();
      this.artifactMetaBadgeEl.textContent = badgeText;
      this.artifactMetaBadgeEl.classList.toggle('hidden', !badgeText);
    }
    if (this.captionEl) {
      this.captionEl.textContent = `${artifactTypeLabel(artifact)} · ${artifact.filePath || artifact.fileName}`;
      this.captionEl.title = artifact.filePath || artifact.fileName || '';
    }

    const slideIdx = artifact.kind === 'slides' ? this.getClampedSlideIndex(workerId, artifact) : 0;
    const sig = `${artifact.kind}|${artifact.filePath}|${artifact.updatedAt}|${slideIdx}`;
    if (sig === this.renderedArtifactSig && this.artifactStageEl.childElementCount > 0) {
      return;
    }
    this.renderedArtifactSig = sig;
    this.renderPopoverArtifactContent(this.artifactStageEl, workerId, artifact, slideIdx);
  }

  private renderPopoverArtifactContent(
    host: HTMLElement,
    workerId: string,
    artifact: FleetArtifactPreview,
    slideIdx: number
  ): void {
    if (artifact.kind === 'slides') {
      const slides = artifact.slides || [];
      if (slides.length === 0) {
        replaceContent(
          host,
          el('div', { className: 'live-peek-artifact-empty', text: '正在解析幻灯片内容...' })
        );
        return;
      }
      const slide = slides[slideIdx] || slides[0];
      const slideCanvas = this.buildSlideCanvasEl(slide, slideIdx, slides.length, false);
      const prevBtn = el(
        'button',
        {
          className: 'live-peek-artifact-nav-btn',
          title: '上一页',
          attrs: { type: 'button', disabled: slideIdx <= 0 },
          on: {
            click: (ev) => {
              ev.stopPropagation();
              this.setSlideIndex(workerId, artifact, slideIdx - 1);
              this.syncArtifactStage(workerId, artifact);
            },
          },
        },
        svgIcon('chevronLeft', 12)
      );
      const nextBtn = el(
        'button',
        {
          className: 'live-peek-artifact-nav-btn',
          title: '下一页',
          attrs: { type: 'button', disabled: slideIdx >= slides.length - 1 },
          on: {
            click: (ev) => {
              ev.stopPropagation();
              this.setSlideIndex(workerId, artifact, slideIdx + 1);
              this.syncArtifactStage(workerId, artifact);
            },
          },
        },
        svgIcon('chevronRight', 12)
      );
      const navBar = el(
        'div',
        { className: 'live-peek-artifact-slide-nav' },
        prevBtn,
        el('span', {
          className: 'live-peek-artifact-slide-counter',
          text: `${slideIdx + 1} / ${slides.length}`,
        }),
        nextBtn
      );
      replaceContent(
        host,
        el('div', { className: 'live-peek-artifact-slides-wrap' }, slideCanvas, navBar)
      );
      return;
    }

    if (artifact.kind === 'document') {
      const docEl = el('div', { className: 'live-peek-artifact-doc md-content' });
      const md = (artifact.markdown || '').trim();
      if (md) {
        docEl.appendChild(
          renderMarkdown(md, 0, {
            workspaceId: this.ctx?.workspaceId,
            docRelPath: artifact.filePath || artifact.fileName,
          })
        );
      } else {
        docEl.appendChild(el('div', { className: 'live-peek-artifact-empty', text: '文档内容为空' }));
      }
      replaceContent(host, docEl);
      return;
    }

    if (artifact.kind === 'table') {
      replaceContent(host, this.buildTableEl(artifact, 120));
      return;
    }

    if (artifact.kind === 'html') {
      const iframe = el('iframe', {
        className: 'live-peek-artifact-iframe',
        attrs: {
          sandbox: '',
          title: artifact.fileName || '网页产物预览',
        },
      }) as HTMLIFrameElement;
      iframe.setAttribute('sandbox', '');
      iframe.srcdoc = artifact.html || '';
      replaceContent(host, el('div', { className: 'live-peek-artifact-iframe-wrap' }, iframe));
      return;
    }

    if (artifact.kind === 'image') {
      if (!artifact.imageDataUrl) {
        replaceContent(host, el('div', { className: 'live-peek-artifact-empty', text: '暂无图像预览数据' }));
        return;
      }
      const img = el('img', {
        className: 'live-peek-artifact-img',
        attrs: {
          src: artifact.imageDataUrl,
          alt: artifact.fileName || '图像产物',
        },
      });
      replaceContent(host, el('div', { className: 'live-peek-artifact-img-wrap' }, img));
      return;
    }

    replaceContent(host, el('div', { className: 'live-peek-artifact-empty', text: '暂不支持此产物类型预览' }));
  }

  private buildSlideCanvasEl(
    slide: FleetArtifactSlide,
    slideIdx: number,
    totalSlides: number,
    isLightbox: boolean
  ): HTMLElement {
    const numStr = String(slide.index || slideIdx + 1).padStart(2, '0');
    const bullets = Array.isArray(slide.bullets) ? slide.bullets.filter((b) => b && b.trim()) : [];
    const bodyText = (slide.body || '').trim();
    const bodyNodes: HTMLElement[] = [];

    if (bullets.length > 0) {
      const list = el(
        'ul',
        { className: isLightbox ? 'live-peek-lightbox-slide-bullets' : 'live-peek-artifact-slide-bullets' },
        ...bullets.map((b) => el('li', { text: b.trim() }))
      );
      bodyNodes.push(list);
    }
    if (bodyText) {
      bodyNodes.push(
        el('p', {
          className: isLightbox ? 'live-peek-lightbox-slide-body' : 'live-peek-artifact-slide-body',
          text: bodyText,
        })
      );
    }
    if (bodyNodes.length === 0) {
      bodyNodes.push(
        el('p', {
          className: isLightbox ? 'live-peek-lightbox-slide-empty' : 'live-peek-artifact-slide-empty',
          text: '封面 / 过渡页',
        })
      );
    }

    return el(
      'div',
      { className: isLightbox ? 'live-peek-lightbox-slide-canvas' : 'live-peek-artifact-slide-canvas' },
      el('div', { className: 'live-peek-artifact-slide-accent' }),
      el(
        'div',
        { className: isLightbox ? 'live-peek-lightbox-slide-head' : 'live-peek-artifact-slide-head' },
        el('span', {
          className: 'live-peek-artifact-slide-num',
          text: isLightbox ? `SLIDE ${numStr} / ${String(totalSlides).padStart(2, '0')}` : numStr,
        }),
        el('h4', {
          className: isLightbox ? 'live-peek-lightbox-slide-title' : 'live-peek-artifact-slide-title',
          text: (slide.title || '').trim() || `第 ${slideIdx + 1} 页`,
        })
      ),
      el(
        'div',
        { className: isLightbox ? 'live-peek-lightbox-slide-content' : 'live-peek-artifact-slide-content' },
        ...bodyNodes
      )
    );
  }

  private buildTableEl(artifact: FleetArtifactPreview, maxRows?: number): HTMLElement {
    const rawHeaders = Array.isArray(artifact.headers) ? artifact.headers : [];
    const rawRows = Array.isArray(artifact.rows) ? artifact.rows : [];
    const colCount = Math.max(
      rawHeaders.length,
      rawRows.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0)
    );
    if (colCount === 0 && rawRows.length === 0) {
      return el('div', { className: 'live-peek-artifact-empty', text: '表格数据为空' });
    }
    const headers =
      rawHeaders.length > 0
        ? rawHeaders
        : Array.from({ length: colCount }, (_, idx) => `列 ${idx + 1}`);
    const displayRows = typeof maxRows === 'number' && rawRows.length > maxRows ? rawRows.slice(0, maxRows) : rawRows;
    const isLightbox = maxRows === undefined;

    const theadRow = el(
      'tr',
      null,
      isLightbox ? el('th', { className: 'is-row-num', text: '#' }) : null,
      ...headers.map((h) => el('th', { text: h || '' }))
    );
    const bodyRows = displayRows.map((row, rowIdx) =>
      el(
        'tr',
        null,
        isLightbox ? el('td', { className: 'is-row-num', text: String(rowIdx + 1) }) : null,
        ...Array.from({ length: headers.length }, (_, colIdx) =>
          el('td', { text: row && row[colIdx] !== undefined && row[colIdx] !== null ? String(row[colIdx]) : '' })
        )
      )
    );
    const table = el(
      'table',
      { className: `live-peek-artifact-table${isLightbox ? ' is-lightbox' : ''}` },
      el('thead', null, theadRow),
      el('tbody', null, ...bodyRows)
    );
    const truncatedNote =
      typeof maxRows === 'number' && rawRows.length > maxRows
        ? el('div', {
            className: 'live-peek-artifact-table-more',
            text: `仅展示前 ${maxRows} / ${rawRows.length} 行 · 点击「全屏审阅」查看完整表格`,
          })
        : null;
    return el(
      'div',
      { className: isLightbox ? 'live-peek-lightbox-table-wrap' : 'live-peek-artifact-table-wrap' },
      table,
      truncatedNote
    );
  }

  private syncTerminalStage(workerId: string): void {
    if (!this.stageEl || !this.terminalEl || !this.ctx) return;
    const effSurface = this.cachedSurfaces.get(workerId) || this.ctx.surface;
    const isTerminal = effSurface === 'terminal';
    this.stageEl.classList.toggle('is-terminal', isTerminal);
    if (!isTerminal) {
      if (this.expandBtnEl) this.expandBtnEl.classList.remove('hidden');
      return;
    }
    if (this.expandBtnEl) this.expandBtnEl.classList.add('hidden');
    const lines = this.cachedTerminalTails.get(workerId) || this.ctx.terminalTail || [];
    const tombstoned = this.cachedTombstoned.get(workerId) || Boolean(this.ctx.tombstoned);
    this.terminalEl.textContent =
      lines.length > 0 ? lines.join('\n') : '$ 沙箱终端已就绪，等待命令输出...';
    this.terminalEl.scrollTop = this.terminalEl.scrollHeight;
    if (this.addressEl) {
      this.addressEl.textContent = 'sandbox · terminal';
      this.addressEl.title = 'sandbox · terminal';
    }
    if (this.captionEl) {
      this.captionEl.textContent = tombstoned
        ? `休眠快照 · 终端日志 (${lines.length} 行)`
        : lines.length > 0
          ? `沙箱终端 · 最近 ${lines.length} 行`
          : '沙箱终端运行中';
    }
  }

  /** Refresh live text & chronological timeline metadata while popover is visible. */
  refreshWorkerMeta(workerId: string, patch: Partial<LivePeekContext>): void {
    if (!this.ctx || this.ctx.workerId !== workerId || !this.popoverEl?.isConnected) return;
    this.ctx = { ...this.ctx, ...patch };
    this.syncMetaElements();
  }

  /** WS frames forwarded from fleet-view. */
  handleWsEvent(ev: DaemonWsEvent): void {
    if (!this.ctx) return;
    if (ev.type === 'fleet.preview.frame' && ev.workerId === this.ctx.workerId && ev.dataUrl) {
      this.cachedThumbs.set(ev.workerId, ev.dataUrl);
      const seq = ++this.latestFrameSeq;
      const img = new Image();
      img.onload = () => {
        // Strictly ignore stale frames that finished decoding after a newer frame (stops scroll/typing jitter!)
        if (seq < this.appliedFrameSeq) return;
        this.appliedFrameSeq = seq;
        if (this.takeoverActive) {
          this.takeoverFrameImg = img;
          this.takeoverFrameReady = true;
          this.takeoverViewportEl?.classList.add('has-frame');
        } else {
          this.frameImg = img;
          this.frameReady = true;
          this.hasDrawnFrame = true;
          this.stageEl?.classList.add('has-frame');
        }
      };
      img.src = ev.dataUrl;
    }
  }

  isTakeoverActive(): boolean {
    return this.takeoverActive || this.lightboxActive;
  }

  /** True while this manager is showing a hover popover, takeover sheet, or artifact lightbox for the given worker. */
  isShowingWorker(workerId: string): boolean {
    if (this.lightboxActive && this.lightboxWorkerId === workerId) return true;
    if (!this.ctx || this.ctx.workerId !== workerId) return false;
    if (this.takeoverActive) return true;
    return Boolean(this.popoverEl?.isConnected);
  }

  private refreshCachedFrame(workerId: string): void {
    const dataUrl = this.cachedThumbs.get(workerId);
    if (!dataUrl) return;
    const img = new Image();
    img.onload = () => {
      this.frameImg = img;
      this.frameReady = true;
      this.hasDrawnFrame = true;
      this.stageEl?.classList.add('has-frame');
      // Never let the 2s low-res preview poller overwrite an active HD takeover stream!
      if (!this.takeoverActive) {
        this.takeoverFrameImg = img;
        this.takeoverFrameReady = true;
      }
    };
    img.src = dataUrl;
  }

  private paintCachedFirstFrame(workerId: string): void {
    const dataUrl = this.cachedThumbs.get(workerId);
    if (!dataUrl) return;
    this.paintDataUrlFrame(dataUrl);
  }

  private paintDataUrlFrame(dataUrl: string): void {
    if (!dataUrl) return;
    const img = new Image();
    img.onload = () => {
      if (this.takeoverActive) {
        this.takeoverFrameImg = img;
        this.takeoverFrameReady = true;
        this.takeoverViewportEl?.classList.add('has-frame');
      } else {
        this.frameImg = img;
        this.frameReady = true;
        this.hasDrawnFrame = true;
        this.stageEl?.classList.add('has-frame');
      }
    };
    img.src = dataUrl;
  }

  private formatMetaSummary(ctx: LivePeekContext): string {
    const parts: string[] = [];
    if (ctx.elapsedText) parts.push(ctx.elapsedText);
    if (ctx.tokensText) parts.push(ctx.tokensText);
    parts.push(ctx.toolCount > 0 ? `${ctx.toolCount} 步工具` : '0 工具');
    return parts.join(' · ');
  }

  private renderTimelineInto(host: HTMLElement, ctx: LivePeekContext): void {
    const blocks = resolveTimelineBlocks(ctx);
    const promptMsgs = ctx.promptMessages || [];
    const promptSig = promptMsgs
      .map((p) => `${p.senderLabel}:${p.text.length}:${p.text.slice(-24)}`)
      .join('|');
    const sig =
      `p=${promptSig}||` +
      blocks
        .map((b) => {
          if (b.kind === 'tool_batch') {
            const lastT = b.tools[b.tools.length - 1];
            return `tb:${b.tools.length}:${lastT?.tool || ''}:${lastT?.summary?.slice(-24) || ''}`;
          }
          return `${b.kind}:${b.text.length}:${b.text.slice(-32)}:${b.kind === 'thinking' ? b.durationMs || 0 : ''}`;
        })
        .join('|');
    if (sig === this.lastTimelineSig && host.childElementCount > 0) return;
    this.lastTimelineSig = sig;

    const scroller = this.scrollBodyEl;
    const wasNearBottom = scroller
      ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 36
      : false;
    const prevScrollTop = scroller?.scrollTop ?? 0;

    if (blocks.length === 0 && promptMsgs.length === 0) {
      replaceContent(
        host,
        el('div', {
          className: 'live-peek-tl-empty',
          text: ctx.status === 'working' ? '正在启动推理与工具链...' : '暂无详细输出记录',
        })
      );
      return;
    }

    const promptNodes: HTMLElement[] = promptMsgs.map((pm) =>
      el(
        'div',
        { className: `live-peek-prompt-card role-${pm.role}` },
        el('div', { className: 'live-peek-prompt-head', text: pm.senderLabel }),
        el('div', {
          className: 'live-peek-prompt-body',
          text: pm.text.length > 420 ? `${pm.text.slice(0, 420)}…` : pm.text,
        })
      )
    );

    const isWorking = ctx.status === 'working' || ctx.status === 'monitoring';
    const hasAnyTextBlock = blocks.some((b) => b.kind === 'text');
    const nodes: HTMLElement[] = [];

    blocks.forEach((block, idx) => {
      const isLast = idx === blocks.length - 1;
      const stateKey = `${ctx.workerId}:${idx}:${block.kind}`;

      if (block.kind === 'thinking') {
        const defaultOpen = (isWorking && isLast) || (!hasAnyTextBlock && isLast && blocks.length <= 2);
        const savedOpen = this.expandedState.has(stateKey) ? this.expandedState.get(stateKey)! : defaultOpen;
        const headerText = formatThinkingHeader(block.durationMs, isWorking && isLast);
        const detailsEl = el(
          'details',
          {
            className: `live-peek-tl-thinking${isWorking && isLast ? ' is-live' : ''}`,
            attrs: { open: savedOpen },
          },
          el(
            'summary',
            { className: 'live-peek-tl-thinking-sum' },
            svgIcon('brain', 12),
            el('span', { text: headerText })
          ),
          el('div', { className: 'live-peek-tl-thinking-body', text: block.text.trim() })
        ) as HTMLDetailsElement;
        detailsEl.addEventListener('toggle', () => {
          this.expandedState.set(stateKey, detailsEl.open);
        });
        nodes.push(detailsEl);
        return;
      }

      if (block.kind === 'tool_batch') {
        const validTools = block.tools.filter((t) => t.tool !== 'agent.status' || t.summary.trim());
        if (validTools.length === 0) return;
        const savedOpen = this.expandedState.get(stateKey) ?? false;
        const rows = validTools.map((t) => {
          const clk = t.timestamp
            ? new Date(t.timestamp).toLocaleTimeString('zh-CN', { hour12: false })
            : '';
          const label = t.tool === 'agent.status' || t.tool === 'tool' ? t.summary : `${t.tool} · ${t.summary}`;
          return el(
            'div',
            { className: 'live-peek-tl-tool-row' },
            clk ? el('span', { className: 'live-peek-tl-tool-time', text: clk }) : null,
            el('span', { className: 'live-peek-tl-tool-text', text: label, title: t.targetPath || label })
          );
        });
        const detailsEl = el(
          'details',
          {
            className: 'live-peek-tl-tools',
            attrs: { open: savedOpen },
          },
          el(
            'summary',
            { className: 'live-peek-tl-tools-sum' },
            svgIcon('terminal', 11),
            el('span', { text: `已执行 ${validTools.length} 步工具 · 点击展开` })
          ),
          el('div', { className: 'live-peek-tl-tools-list' }, ...rows)
        ) as HTMLDetailsElement;
        detailsEl.addEventListener('toggle', () => {
          this.expandedState.set(stateKey, detailsEl.open);
        });
        nodes.push(detailsEl);
        return;
      }

      // block.kind === 'text'
      const textWrap = el('div', { className: 'md-content live-peek-tl-text' });
      textWrap.appendChild(renderMarkdown(block.text.trim()));
      nodes.push(textWrap);
    });

    replaceContent(host, ...promptNodes, ...nodes);

    if (scroller) {
      if (wasNearBottom) {
        scroller.scrollTop = scroller.scrollHeight;
      } else {
        scroller.scrollTop = prevScrollTop;
      }
    }
  }

  private syncMetaElements(): void {
    if (!this.ctx) return;
    if (this.statusBadgeEl) {
      this.statusBadgeEl.textContent = this.ctx.statusText;
      this.statusBadgeEl.className = `live-peek-status-pill ${statusToneClass(this.ctx.status)}`;
    }
    if (this.progressEl) {
      const prog = (this.ctx.progress || '').trim();
      this.progressEl.textContent = prog || this.ctx.statusText;
      this.progressEl.classList.toggle('hidden', !prog);
    }
    if (this.metaLineEl) {
      this.metaLineEl.textContent = this.formatMetaSummary(this.ctx);
    }
    if (this.askEl) {
      const ask = (this.ctx.askQuestion || '').trim();
      this.askEl.textContent = ask ? `待你拍板：${ask}` : '';
      this.askEl.classList.toggle('hidden', !ask);
    }
    if (this.errorEl) {
      const err = (this.ctx.error || '').trim();
      this.errorEl.textContent = err;
      this.errorEl.classList.toggle('hidden', !err);
    }
    if (this.retryBtnEl) {
      const showRetry =
        Boolean(this.ctx.onRetryWorker) && (this.ctx.status === 'failed' || this.ctx.status === 'aborted');
      this.retryBtnEl.classList.toggle('hidden', !showRetry);
    }
    if (this.timelineHostEl) {
      this.renderTimelineInto(this.timelineHostEl, this.ctx);
    }
    if (this.addressEl && (this.ctx.hasSession || this.ctx.fallbackPreviewDataUrl || this.resolveEffectiveArtifact(this.ctx))) {
      const effArtifact = this.resolveEffectiveArtifact(this.ctx);
      const effSurface = this.resolveEffectiveSurface(this.ctx, effArtifact);
      if (this.isArtifactMode(this.ctx, effSurface, effArtifact) && effArtifact) {
        this.syncArtifactStage(this.ctx.workerId, effArtifact);
      } else {
        this.addressEl.textContent = formatAddressLabel(
          this.ctx,
          this.cachedUrls.get(this.ctx.workerId),
          effSurface,
          effArtifact
        );
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Unified Popover lifecycle                                          */
  /* ------------------------------------------------------------------ */

  private openPopover(anchor: HTMLElement): void {
    if (!this.ctx) return;
    const ctx = this.ctx;
    const rect = anchor.getBoundingClientRect();
    const effArtifact = this.resolveEffectiveArtifact(ctx);
    const hasMedia = ctx.hasSession || Boolean(ctx.fallbackPreviewDataUrl) || Boolean(effArtifact);
    const isPersistedSnapshot = !ctx.hasSession && Boolean(ctx.fallbackPreviewDataUrl);
    const popoverW = hasMedia ? POPOVER_W_MEDIA : POPOVER_W_INFO;

    const popover = el('div', {
      className: `live-peek-popover${hasMedia ? ' has-media' : ' is-info-only'}`,
    });

    this.chromeLeadEl = null;
    this.artifactMetaBadgeEl = null;
    this.stageEl = null;
    this.canvasEl = null;
    this.terminalEl = null;
    this.artifactStageEl = null;
    this.expandBtnEl = null;
    this.lightboxBtnEl = null;
    this.cursorEl = null;
    this.captionEl = null;
    this.maskEl = null;
    this.addressEl = null;
    this.hasDrawnFrame = false;
    this.lastTimelineSig = '';
    this.renderedArtifactSig = '';

    if (hasMedia) {
      const effSurface = this.resolveEffectiveSurface(ctx, effArtifact);
      const isArtifact = this.isArtifactMode(ctx, effSurface, effArtifact);
      const isTerminal = !isArtifact && !isPersistedSnapshot && effSurface === 'terminal';
      const initialAddr = formatAddressLabel(
        ctx,
        isPersistedSnapshot ? ctx.fallbackPreviewUrl : this.cachedUrls.get(ctx.workerId),
        effSurface,
        effArtifact
      );
      // Top pane: macOS / Arc-style mini window chrome (28px) + live canvas, persisted snapshot, terminal, or zero-VM artifact stage
      const chromeLead = isArtifact && effArtifact
        ? el('span', { className: 'live-peek-artifact-icon' }, svgIcon(artifactIconName(effArtifact.kind), 13))
        : el('span', { className: `live-peek-live-dot${isPersistedSnapshot ? ' is-snapshot' : ''}` });
      const addressPill = el('span', {
        className: `live-peek-address-pill${isArtifact ? ' is-artifact' : ''}`,
        text: initialAddr,
        title: isArtifact && effArtifact ? effArtifact.filePath || initialAddr : initialAddr,
      });
      const artifactMetaText = isArtifact && effArtifact?.metaBadge ? effArtifact.metaBadge.trim() : '';
      const artifactMetaBadge = el('span', {
        className: `live-peek-artifact-meta-pill${artifactMetaText ? '' : ' hidden'}`,
        text: artifactMetaText,
      });
      const canWakeTakeover =
        !isArtifact &&
        !isTerminal &&
        (ctx.hasSession ||
          Boolean(ctx.fallbackPreviewUrl) ||
          Boolean(ctx.currentUrl) ||
          Boolean(ctx.fallbackPreviewDataUrl));
      const expandBtn = el(
        'button',
        {
          className: `live-peek-expand-btn${!canWakeTakeover ? ' hidden' : ''}`,
          title: isPersistedSnapshot
            ? '一键从休眠/结束状态唤醒浏览器，恢复 1280×800 高清交互接管'
            : '放大接管：切换到 1280×800 高清桌面浏览器并把鼠标、滚轮与键盘交给你',
          attrs: { type: 'button' },
          on: {
            click: (ev) => {
              ev.stopPropagation();
              void this.openTakeover();
            },
          },
        },
        svgIcon('monitor', 11),
        el('span', { text: isPersistedSnapshot ? '唤醒接管' : '放大接管' })
      );
      const lightboxBtn = el(
        'button',
        {
          className: `live-peek-expand-btn is-artifact-btn${isArtifact ? '' : ' hidden'}`,
          title: '全屏审阅：打开 1240×820 零 VM 沉浸审阅窗口',
          attrs: { type: 'button' },
          on: {
            click: (ev) => {
              ev.stopPropagation();
              this.openArtifactLightbox();
            },
          },
        },
        svgIcon('maximize', 11),
        el('span', { text: '全屏审阅' })
      );
      const chrome = el(
        'div',
        { className: 'live-peek-chrome' },
        chromeLead,
        addressPill,
        artifactMetaBadge,
        expandBtn,
        lightboxBtn
      );

      const skeleton = el(
        'div',
        { className: 'live-peek-skeleton' },
        el('div', { className: 'live-peek-skeleton-shimmer' }),
        el('span', {
          className: 'live-peek-skeleton-label',
          text: isPersistedSnapshot ? '正在加载最近关键帧...' : '正在连接实时画面...',
        })
      );
      const canvas = el('canvas', { className: 'live-peek-canvas' }) as HTMLCanvasElement;
      const terminalPre = el('pre', { className: 'live-peek-terminal' });
      const artifactStage = el('div', { className: 'live-peek-artifact-stage' });
      artifactStage.addEventListener('wheel', (ev) => {
        ev.stopPropagation();
      });
      const cursor = el(
        'div',
        { className: `live-peek-cursor${isPersistedSnapshot ? ' hidden' : ''}` },
        buildCursorSvg()
      );
      const mask = el(
        'div',
        { className: `live-peek-mask${!isPersistedSnapshot && this.privacyMasked ? ' is-visible' : ''}` },
        el(
          'div',
          { className: 'live-peek-mask-card' },
          svgIcon('lock', 16),
          el('span', { text: '正在通过 VeloVault 安全注入凭据...' })
        )
      );
      const stage = el(
        'div',
        {
          className: `live-peek-stage${isTerminal ? ' is-terminal' : ''}${isArtifact ? ' is-artifact' : ''}`,
        },
        skeleton,
        canvas,
        terminalPre,
        artifactStage,
        cursor,
        mask
      );
      const caption = el('div', {
        className: 'live-peek-caption',
        text: isArtifact && effArtifact
          ? `${artifactTypeLabel(effArtifact)} · ${effArtifact.filePath || effArtifact.fileName}`
          : isPersistedSnapshot
            ? '最近捕获画面（任务结束后保留的最后关键帧）'
            : isTerminal
              ? '沙箱终端运行中'
              : this.cachedThumbs.has(ctx.workerId)
                ? ctx.tombstoned
                  ? '休眠省内存 · 最后一帧快照'
                  : '实时画面已连接'
                : '等待首帧画面...',
      });

      const windowCard = el('div', { className: 'live-peek-window' }, chrome, stage, caption);
      popover.appendChild(windowCard);

      this.chromeLeadEl = chromeLead;
      this.artifactMetaBadgeEl = artifactMetaBadge;
      this.stageEl = stage;
      this.canvasEl = canvas;
      this.terminalEl = terminalPre;
      this.artifactStageEl = artifactStage;
      this.expandBtnEl = expandBtn;
      this.lightboxBtnEl = lightboxBtn;
      this.cursorEl = cursor;
      this.captionEl = caption;
      this.maskEl = mask;
      this.addressEl = addressPill;
    }

    // Header + Quick Actions
    const statusBadge = el('span', {
      className: `live-peek-status-pill ${statusToneClass(ctx.status)}`,
      text: ctx.statusText,
    });

    const summaryHead = el(
      'div',
      { className: 'live-peek-summary-head' },
      el(
        'div',
        { className: 'live-peek-title-wrap' },
        el('span', { className: 'live-peek-title', text: ctx.workerTitle }),
        el('span', { className: 'live-peek-engine-chip', text: ctx.engineLabel }),
        ctx.roleLabel ? el('span', { className: 'live-peek-role-chip', text: ctx.roleLabel }) : null
      ),
      statusBadge
    );

    const metaLine = el('span', {
      className: 'live-peek-meta-chip',
      text: this.formatMetaSummary(ctx),
    });

    const showRetry = Boolean(ctx.onRetryWorker) && (ctx.status === 'failed' || ctx.status === 'aborted');
    const retryBtn = el(
      'button',
      {
        className: `live-peek-action-btn is-danger${showRetry ? '' : ' hidden'}`,
        title: '立即重试此 Agent',
        attrs: { type: 'button' },
        on: {
          click: (ev) => {
            ev.stopPropagation();
            const fn = this.ctx?.onRetryWorker;
            this.forceClose();
            fn?.();
          },
        },
      },
      svgIcon('refresh', 11),
      el('span', { text: '重试' })
    );

    const pinBtn = ctx.onPinInspector
      ? el(
          'button',
          {
            className: 'live-peek-action-btn',
            title: '在右侧固定打开完整 Agent 详情与对话栏',
            attrs: { type: 'button' },
            on: {
              click: (ev) => {
                ev.stopPropagation();
                const fn = this.ctx?.onPinInspector;
                this.forceClose();
                fn?.();
              },
            },
          },
          svgIcon('pin', 11),
          el('span', { text: '固定右侧栏' })
        )
      : null;

    const actionRow = el(
      'div',
      { className: 'live-peek-action-row' },
      metaLine,
      el('div', { className: 'live-peek-actions-right' }, retryBtn, pinBtn)
    );

    const progressLine = el('div', {
      className: `live-peek-progress${ctx.progress ? '' : ' hidden'}`,
      text: ctx.progress || ctx.statusText,
    });

    const askBox = el('div', {
      className: `live-peek-ask${ctx.askQuestion ? '' : ' hidden'}`,
      text: ctx.askQuestion ? `待你拍板：${ctx.askQuestion}` : '',
    });

    const errorBox = el('div', {
      className: `live-peek-error${ctx.error ? '' : ' hidden'}`,
      text: ctx.error || '',
    });

    const timelineHost = el('div', { className: 'live-peek-timeline' });
    const scrollBody = el('div', { className: 'live-peek-scroll' }, progressLine, askBox, errorBox, timelineHost);

    // Prevent wheel inside popover from zooming/panning the underlying canvas
    scrollBody.addEventListener('wheel', (ev) => {
      ev.stopPropagation();
    });

    const metaFooter = el(
      'div',
      { className: 'live-peek-foot' },
      el('span', {
        className: 'live-peek-hint',
        text: ctx.hint || '移入浮窗可自由滚动阅读 · 左键固定右侧栏 · 右键快捷操作',
      })
    );

    const summaryEl = el(
      'div',
      { className: 'live-peek-summary' },
      summaryHead,
      actionRow,
      scrollBody,
      metaFooter
    );
    popover.appendChild(summaryEl);

    popover.addEventListener('mouseenter', () => this.cancelClose());
    popover.addEventListener('mouseleave', () => this.scheduleClose());

    document.body.appendChild(popover);
    this.popoverEl = popover;
    this.statusBadgeEl = statusBadge;
    this.progressEl = progressLine;
    this.metaLineEl = metaLine;
    this.scrollBodyEl = scrollBody;
    this.timelineHostEl = timelineHost;
    this.askEl = askBox;
    this.errorEl = errorBox;
    this.retryBtnEl = retryBtn;

    this.renderTimelineInto(timelineHost, ctx);

    // Smart placement using real measured height (bounded by 76vh) so popover never clips viewport.
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const measuredH = Math.min(Math.round(vh * 0.76), Math.max(220, popover.getBoundingClientRect().height));
    let left = rect.right + 12;
    let top = rect.top + Math.max(-24, (rect.height - measuredH) / 2);
    if (left + popoverW > vw - 12) left = Math.max(12, rect.left - popoverW - 12);
    if (left < 12) left = 12;
    if (top + measuredH > vh - 12) top = Math.max(12, vh - measuredH - 12);
    if (top < 12) top = 12;
    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;

    if (hasMedia) {
      const effSurface = this.resolveEffectiveSurface(ctx, effArtifact);
      if (this.isArtifactMode(ctx, effSurface, effArtifact) && effArtifact) {
        this.syncArtifactStage(ctx.workerId, effArtifact);
      } else if (isPersistedSnapshot && ctx.fallbackPreviewDataUrl) {
        this.paintDataUrlFrame(ctx.fallbackPreviewDataUrl);
        this.startLoop();
      } else {
        if (effSurface === 'terminal') {
          this.syncTerminalStage(ctx.workerId);
        } else {
          if (!ctx.tombstoned) {
            this.send({ type: 'fleet.preview.subscribe', runId: ctx.runId, workerId: ctx.workerId });
            this.subscribed = true;
          }
          this.lastTelemetryAtMs = Date.now();
          this.paintCachedFirstFrame(ctx.workerId);
          this.startLoop();
        }
      }
    }
  }

  private teardownPopoverDom(): void {
    if (this.subscribed && this.ctx) {
      this.send({ type: 'fleet.preview.unsubscribe', runId: this.ctx.runId, workerId: this.ctx.workerId });
    }
    this.subscribed = false;
    this.frameImg = null;
    this.frameReady = false;
    this.hasDrawnFrame = false;
    this.telemetry = [];
    this.lastTimelineSig = '';
    this.renderedArtifactSig = '';
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.popoverEl?.isConnected) this.popoverEl.remove();
    this.popoverEl = null;
    this.chromeLeadEl = null;
    this.artifactMetaBadgeEl = null;
    this.stageEl = null;
    this.canvasEl = null;
    this.terminalEl = null;
    this.artifactStageEl = null;
    this.expandBtnEl = null;
    this.lightboxBtnEl = null;
    this.cursorEl = null;
    this.captionEl = null;
    this.maskEl = null;
    this.addressEl = null;
    this.statusBadgeEl = null;
    this.progressEl = null;
    this.metaLineEl = null;
    this.scrollBodyEl = null;
    this.timelineHostEl = null;
    this.askEl = null;
    this.errorEl = null;
    this.retryBtnEl = null;
  }

  private scheduleClose(): void {
    if (this.takeoverActive || this.lightboxActive) return;
    if (this.closeTimer !== null) return;
    this.closeTimer = window.setTimeout(() => {
      this.closeTimer = null;
      if (!this.takeoverActive && !this.lightboxActive) this.forceClose();
    }, HOVER_CLOSE_MS);
  }

  private cancelClose(): void {
    if (this.closeTimer !== null) {
      window.clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }
  }

  forceClose(): void {
    this.cancelClose();
    if (this.showTimer !== null) {
      window.clearTimeout(this.showTimer);
      this.showTimer = null;
    }
    if (this.takeoverActive || this.lightboxActive) return;
    this.teardownPopoverDom();
    this.ctx = null;
    this.cardEl = null;
    this.getCtxFn = null;
  }

  private send(msg: ClientWsMessage): void {
    this.sendFn(msg);
  }

  /* ------------------------------------------------------------------ */
  /*  Render loop: frames + smooth virtual cursor + ripples              */
  /* ------------------------------------------------------------------ */

  private startLoop(): void {
    const step = () => {
      this.rafId = null;
      if (!this.popoverEl?.isConnected || this.takeoverActive) return;
      const img = this.frameImg;
      const canvas = this.canvasEl;
      if (img && canvas && this.frameReady) {
        const ctx2d = canvas.getContext('2d');
        if (ctx2d) {
          const dpr = Math.min(2, window.devicePixelRatio || 1);
          const cssW = canvas.clientWidth || canvas.getBoundingClientRect().width || 460;
          const cssH = canvas.clientHeight || canvas.getBoundingClientRect().height || 210;
          const targetW = Math.max(1, Math.round(cssW * dpr));
          const targetH = Math.max(1, Math.round(cssH * dpr));
          if (canvas.width !== targetW || canvas.height !== targetH) {
            canvas.width = targetW;
            canvas.height = targetH;
          }
          ctx2d.clearRect(0, 0, canvas.width, canvas.height);
          ctx2d.drawImage(img, 0, 0, canvas.width, canvas.height);
          this.hasDrawnFrame = true;
          this.stageEl?.classList.add('has-frame');
        }
        this.frameReady = false;
      }
      const k = 0.16;
      this.cursorCurrent.x += (this.cursorTarget.x - this.cursorCurrent.x) * k;
      this.cursorCurrent.y += (this.cursorTarget.y - this.cursorCurrent.y) * k;
      if (this.cursorEl && this.canvasEl) {
        const rect = this.canvasEl.getBoundingClientRect();
        const px = this.cursorCurrent.x * rect.width;
        const py = this.cursorCurrent.y * rect.height;
        this.cursorEl.style.transform = `translate(${Math.round(px)}px, ${Math.round(py)}px)`;
      }
      if (
        this.ctx?.hasSession &&
        !this.ctx?.tombstoned &&
        this.hasDrawnFrame &&
        Date.now() - this.lastTelemetryAtMs > 9000 &&
        this.captionEl
      ) {
        this.captionEl.textContent = '画面静止 · Agent 暂无新动作';
      }
      this.rafId = window.requestAnimationFrame(step);
    };
    this.rafId = window.requestAnimationFrame(step);
  }

  private spawnRipple(nx: number, ny: number): void {
    if (!this.canvasEl || !this.popoverEl) return;
    const stage = this.canvasEl.parentElement;
    if (!stage) return;
    const rect = this.canvasEl.getBoundingClientRect();
    const ripple = el('div', { className: 'live-peek-ripple' });
    ripple.style.left = `${Math.round(nx * rect.width)}px`;
    ripple.style.top = `${Math.round(ny * rect.height)}px`;
    stage.appendChild(ripple);
    window.setTimeout(() => ripple.remove(), 680);
  }

  /* ------------------------------------------------------------------ */
  /*  Takeover window: macOS Sheet-style centered interactive modal      */
  /* ------------------------------------------------------------------ */

  private async openTakeover(): Promise<void> {
    if (!this.ctx || this.takeoverActive) return;
    const activeCtx = this.ctx;
    this.takeoverActive = true;
    this.cancelClose();
    if (this.popoverEl) this.popoverEl.classList.add('is-under-takeover');

    const overlay = el('div', { className: 'live-peek-takeover' });
    const urlLabel = el('span', {
      className: 'live-peek-takeover-url',
      text: formatAddressLabel(activeCtx, this.cachedUrls.get(activeCtx.workerId)),
    });
    const designToggleBtn = el(
      'button',
      {
        className: 'btn btn-secondary btn-xs',
        title: '开启 Orca 风格元素拾取模式：点击页面任意元素即可采集 CSS 选择器、样式、组件名与裁切图，批量发给 Worker 修改',
        attrs: { type: 'button' },
        on: {
          click: () => {
            this.designModeActive = !this.designModeActive;
            designToggleBtn.classList.toggle('is-design-active', this.designModeActive);
            canvas.classList.toggle('is-design-picker', this.designModeActive);
            hint.textContent = this.designModeActive
              ? 'Design Mode 已开启：点击画面任意元素即可拾取选择器/样式/组件名到右下角批注托盘 · 再次点击按钮切回正常操控'
              : '鼠标点击、滚轮滑动与键盘输入将实时透传给该 Worker 的 1280×800 桌面浏览器 · 按 Esc 或点击背景区域交还';
            this.renderDesignTray(activeCtx);
          },
        },
      },
      svgIcon('spark', 12),
      el('span', { text: '元素拾取 (Design Mode)' })
    ) as HTMLButtonElement;
    this.designToggleBtnEl = designToggleBtn;
    this.designModeActive = false;

    const banner = el(
      'div',
      { className: 'live-peek-takeover-banner' },
      el(
        'span',
        { className: 'live-peek-takeover-pill' },
        el('span', { className: 'live-peek-live-dot' }),
        el('span', { text: '你正在接管此画面' })
      ),
      el(
        'div',
        { className: 'live-peek-takeover-meta' },
        el('strong', { className: 'live-peek-takeover-worker', text: activeCtx.workerTitle }),
        urlLabel
      ),
      el(
        'div',
        { className: 'inline-row' },
        this.designHooks.inspectElement ? designToggleBtn : null,
        el(
          'button',
          {
            className: 'btn btn-primary btn-xs',
            title: '交还给 Agent 继续（Worker 处于 needs_you 时自动恢复执行）',
            attrs: { type: 'button' },
            on: {
              click: () => this.handback(),
            },
          },
          svgIcon('bot', 12),
          el('span', { text: '交还给 Agent 继续' })
        )
      )
    );

    const skeleton = el(
      'div',
      { className: 'live-peek-skeleton' },
      el('div', { className: 'live-peek-skeleton-shimmer' }),
      el('span', { className: 'live-peek-skeleton-label', text: '正在唤醒并同步 1280×800 高清接管画面...' })
    );
    const canvas = el('canvas', { className: 'live-peek-takeover-canvas' }) as HTMLCanvasElement;
    const designTray = el('div', { className: 'live-peek-design-tray hidden' });
    this.designTrayEl = designTray;
    const viewportEl = el('div', { className: 'live-peek-takeover-viewport' }, skeleton, canvas, designTray);
    const hint = el('div', {
      className: 'live-peek-takeover-hint',
      text: '鼠标点击、滚轮滑动与键盘输入将实时透传给该 Worker 的 1280×800 桌面浏览器 · 按 Esc 或点击背景区域交还',
    });

    const sheet = el('div', { className: 'live-peek-takeover-sheet' }, banner, viewportEl, hint);
    overlay.appendChild(sheet);
    document.body.appendChild(overlay);

    this.takeoverEl = overlay;
    this.takeoverViewportEl = viewportEl;
    this.takeoverCanvasEl = canvas;
    this.takeoverUrlEl = urlLabel;
    this.takeoverFrameImg = null;
    this.takeoverFrameReady = false;

    // Upgrade / wake screencast stream directly to crisp 1280x800 HD (do not stretch stale low-res cache)
    this.subscribed = true;
    this.send({
      type: 'fleet.preview.subscribe',
      runId: activeCtx.runId,
      workerId: activeCtx.workerId,
      quality: 'hd',
    });

    // Pause the worker's next LLM auto turn for the takeover duration.
    this.send({ type: 'fleet.takeover.pause', runId: activeCtx.runId, workerId: activeCtx.workerId });

    const onKey = (ev: KeyboardEvent) => {
      const targetEl = ev.target as HTMLElement | null;
      if (targetEl && (targetEl.tagName === 'INPUT' || targetEl.tagName === 'TEXTAREA' || targetEl.tagName === 'SELECT')) {
        if (ev.key === 'Escape') {
          targetEl.blur();
        }
        return;
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        this.handback();
        return;
      }
      if (ev.key === 'Shift' || ev.key === 'Control' || ev.key === 'Alt' || ev.key === 'Meta') {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      this.send({
        type: 'fleet.takeover.input',
        runId: activeCtx.runId,
        workerId: activeCtx.workerId,
        kind: 'key',
        key: ev.key,
      });
    };
    let lastMoveSentAt = 0;
    let lastMoveX = -999;
    let lastMoveY = -999;
    const toViewportCoords = (clientX: number, clientY: number): { x: number; y: number } | null => {
      const vp = this.viewport || { w: 1280, h: 800 };
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const pageX = ((clientX - rect.left) / rect.width) * vp.w;
      const pageY = ((clientY - rect.top) / rect.height) * vp.h;
      if (pageX < 0 || pageY < 0 || pageX > vp.w || pageY > vp.h) return null;
      return { x: Math.round(pageX), y: Math.round(pageY) };
    };
    const onPointer = (ev: MouseEvent) => {
      const pt = toViewportCoords(ev.clientX, ev.clientY);
      if (!pt) return;
      if (this.designModeActive) {
        if (ev.type === 'mousedown') {
          ev.preventDefault();
          ev.stopPropagation();
          void this.handleDesignElementPick(activeCtx, pt.x, pt.y);
        }
        return;
      }
      if (ev.type === 'mousemove') {
        const now = Date.now();
        if (now - lastMoveSentAt < 60) return;
        if (Math.hypot(pt.x - lastMoveX, pt.y - lastMoveY) < 4) return;
        lastMoveSentAt = now;
        lastMoveX = pt.x;
        lastMoveY = pt.y;
      }
      this.send({
        type: 'fleet.takeover.input',
        runId: activeCtx.runId,
        workerId: activeCtx.workerId,
        kind: 'pointer',
        x: pt.x,
        y: pt.y,
        event: ev.type === 'mousedown' ? 'mousePressed' : 'mouseMoved',
      });
    };
    let wheelTimer: number | null = null;
    let accDx = 0;
    let accDy = 0;
    let lastWheelPt = { x: 640, y: 400 };
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      const pt = toViewportCoords(ev.clientX, ev.clientY);
      if (pt) lastWheelPt = pt;
      accDx += ev.deltaX;
      accDy += ev.deltaY;
      if (wheelTimer !== null) return;
      wheelTimer = window.setTimeout(() => {
        wheelTimer = null;
        const dx = Math.round(accDx);
        const dy = Math.round(accDy);
        accDx = 0;
        accDy = 0;
        if (dx === 0 && dy === 0) return;
        this.send({
          type: 'fleet.takeover.input',
          runId: activeCtx.runId,
          workerId: activeCtx.workerId,
          kind: 'wheel',
          x: lastWheelPt.x,
          y: lastWheelPt.y,
          deltaX: dx,
          deltaY: dy,
        });
      }, 40);
    };

    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) {
        this.handback();
      }
    });
    overlay.addEventListener('keydown', onKey);
    canvas.addEventListener('mousedown', onPointer);
    canvas.addEventListener('mousemove', onPointer);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.tabIndex = 0;
    canvas.focus();

    const step = () => {
      if (!this.takeoverEl?.isConnected) return;
      const img = this.takeoverFrameImg;
      if (img && canvas && viewportEl && (this.takeoverFrameReady || canvas.width === 0)) {
        const ctx2d = canvas.getContext('2d');
        if (ctx2d) {
          const pad = 24;
          const cw = Math.max(240, viewportEl.clientWidth - pad);
          const ch = Math.max(180, viewportEl.clientHeight - pad);
          const scale = Math.min(cw / img.width, ch / img.height);
          const cssW = Math.max(1, Math.round(img.width * scale));
          const cssH = Math.max(1, Math.round(img.height * scale));
          const dpr = Math.min(2, window.devicePixelRatio || 1);
          const bmpW = Math.round(cssW * dpr);
          const bmpH = Math.round(cssH * dpr);
          if (canvas.width !== bmpW || canvas.height !== bmpH) {
            canvas.width = bmpW;
            canvas.height = bmpH;
          }
          canvas.style.width = `${cssW}px`;
          canvas.style.height = `${cssH}px`;
          ctx2d.imageSmoothingEnabled = true;
          ctx2d.imageSmoothingQuality = 'high';
          ctx2d.clearRect(0, 0, canvas.width, canvas.height);
          ctx2d.drawImage(img, 0, 0, canvas.width, canvas.height);
          viewportEl.classList.add('has-frame');
        }
        this.takeoverFrameReady = false;
      }
      window.requestAnimationFrame(step);
    };
    window.requestAnimationFrame(step);
  }

  private cropElementPreview(rect: { x: number; y: number; width: number; height: number }): string | undefined {
    const img = this.takeoverFrameImg;
    const vp = this.viewport || { w: 1280, h: 800 };
    if (!img || !img.width || !img.height || rect.width < 4 || rect.height < 4) return undefined;
    try {
      const sxRatio = img.width / vp.w;
      const syRatio = img.height / vp.h;
      const pad = 12;
      const sx = Math.max(0, Math.round((rect.x - pad) * sxRatio));
      const sy = Math.max(0, Math.round((rect.y - pad) * syRatio));
      const sw = Math.min(img.width - sx, Math.max(24, Math.round((rect.width + pad * 2) * sxRatio)));
      const sh = Math.min(img.height - sy, Math.max(20, Math.round((rect.height + pad * 2) * syRatio)));
      const out = document.createElement('canvas');
      const scale = Math.min(1, 220 / sw, 110 / sh);
      out.width = Math.max(1, Math.round(sw * scale));
      out.height = Math.max(1, Math.round(sh * scale));
      const c = out.getContext('2d');
      if (!c) return undefined;
      c.drawImage(img, sx, sy, sw, sh, 0, 0, out.width, out.height);
      return out.toDataURL('image/jpeg', 0.82);
    } catch {
      return undefined;
    }
  }

  private async handleDesignElementPick(activeCtx: LivePeekContext, x: number, y: number): Promise<void> {
    if (!this.designHooks.inspectElement) return;
    try {
      const res = await this.designHooks.inspectElement(
        activeCtx.workspaceId,
        activeCtx.runId,
        activeCtx.workerId,
        x,
        y
      );
      if (!res.ok || !res.element) {
        this.designHooks.notify?.('warn', '未拾取到 DOM 元素', res.error || '请点击页面内的可见元素');
        return;
      }
      const cropDataUrl = this.cropElementPreview(res.element.rect);
      this.designAnnotations.push({
        id: `ann_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        element: res.element,
        intent: '修改样式',
        note: '',
        cropDataUrl,
      });
      this.renderDesignTray(activeCtx);
      this.designHooks.notify?.(
        'success',
        `已拾取 <${res.element.tag}> 元素`,
        res.element.componentName
          ? `${res.element.componentName} · ${res.element.selector}`
          : res.element.selector
      );
    } catch (err) {
      this.designHooks.notify?.('error', '元素拾取失败', err instanceof Error ? err.message : String(err));
    }
  }

  private formatDesignAnnotationsMarkdown(): string {
    const lines: string[] = [
      '## 浏览器 Design Mode 视觉修订批注',
      '',
      `共拾取 ${this.designAnnotations.length} 个页面元素，请按以下选择器与上下文精准修改并验证：`,
      '',
    ];
    this.designAnnotations.forEach((item, idx) => {
      const e = item.element;
      const keyStyles = Object.entries(e.styles || {})
        .filter(([, v]) => v && v !== 'none' && v !== 'normal' && v !== 'rgba(0, 0, 0, 0)')
        .slice(0, 8)
        .map(([k, v]) => `${k}: ${v}`)
        .join('; ');
      lines.push(`### ${idx + 1}. [${item.intent}] \`${e.selector}\``);
      if (e.componentName) lines.push(`- 组件：\`${e.componentName}\``);
      lines.push(`- 路径：\`${e.domPath}\``);
      if (e.url) lines.push(`- 页面：${e.url}`);
      if (e.text) lines.push(`- 当前文案：${e.text}`);
      lines.push(`- 尺寸位置：${e.rect.width}×${e.rect.height} @ (${e.rect.x}, ${e.rect.y})`);
      if (keyStyles) lines.push(`- 关键样式：\`${keyStyles}\``);
      lines.push(`- 用户修改指令：${item.note.trim() || '请优化该元素的视觉呈现与交互体验'}`);
      lines.push('');
    });
    return lines.join('\n');
  }

  private renderDesignTray(activeCtx: LivePeekContext): void {
    const tray = this.designTrayEl;
    if (!tray) return;
    if (!this.designModeActive && this.designAnnotations.length === 0) {
      tray.classList.add('hidden');
      return;
    }
    tray.classList.remove('hidden');

    const intents: Array<DesignAnnotationItem['intent']> = ['修改样式', '修复交互', '调整文案'];
    const listEl = el(
      'div',
      { className: 'live-peek-design-list' },
      ...(this.designAnnotations.length > 0
        ? this.designAnnotations.map((item, idx) =>
            el(
              'div',
              { className: 'live-peek-design-item' },
              el(
                'div',
                { className: 'live-peek-design-item-head' },
                el('span', {
                  className: 'live-peek-design-idx',
                  text: `#${idx + 1}`,
                }),
                el('code', {
                  className: 'live-peek-design-sel',
                  text: item.element.componentName
                    ? `${item.element.componentName} · ${item.element.selector}`
                    : item.element.selector,
                  title: item.element.domPath,
                }),
                el('button', {
                  className: 'btn btn-ghost btn-xs',
                  text: '删',
                  attrs: { type: 'button' },
                  on: {
                    click: () => {
                      this.designAnnotations = this.designAnnotations.filter((x) => x.id !== item.id);
                      this.renderDesignTray(activeCtx);
                    },
                  },
                })
              ),
              item.cropDataUrl
                ? el('img', {
                    className: 'live-peek-design-crop',
                    attrs: { src: item.cropDataUrl, alt: item.element.selector },
                  })
                : null,
              el(
                'div',
                { className: 'live-peek-design-intents' },
                ...intents.map((intent) =>
                  el('button', {
                    className: `glass-chip${item.intent === intent ? ' is-active' : ''}`,
                    text: intent,
                    attrs: { type: 'button' },
                    on: {
                      click: () => {
                        item.intent = intent;
                        this.renderDesignTray(activeCtx);
                      },
                    },
                  })
                )
              ),
              (() => {
                const input = el('input', {
                  className: 'text-input live-peek-design-note',
                  attrs: { type: 'text', placeholder: '写下希望 Worker 怎么改这个元素...' },
                }) as HTMLInputElement;
                input.value = item.note;
                input.addEventListener('input', () => {
                  item.note = input.value;
                });
                return input;
              })()
            )
          )
        : [
            el('div', {
              className: 'live-peek-design-empty',
              text: '直接点击左侧浏览器画面中的任意按钮、卡片或文本即可拾取元素上下文。',
            }),
          ])
    );

    replaceContent(
      tray,
      el(
        'div',
        { className: 'live-peek-design-head' },
        el('strong', { text: `Design Mode 批注 (${this.designAnnotations.length})` }),
        this.designAnnotations.length > 0
          ? el('button', {
              className: 'btn btn-ghost btn-xs',
              text: '清空',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  this.designAnnotations = [];
                  this.renderDesignTray(activeCtx);
                },
              },
            })
          : null
      ),
      listEl,
      this.designAnnotations.length > 0
        ? el(
            'div',
            { className: 'live-peek-design-footer' },
            el('button', {
              className: 'btn btn-ghost btn-xs',
              text: '复制 Markdown',
              attrs: { type: 'button' },
              on: {
                click: () => {
                  const md = this.formatDesignAnnotationsMarkdown();
                  void navigator.clipboard?.writeText(md).then(() => {
                    this.designHooks.notify?.('success', '已复制 Design Mode 批注', '可直接粘贴到任意对话或 Worker');
                  });
                },
              },
            }),
            this.designHooks.sendDesignNotes
              ? el('button', {
                  className: 'btn btn-primary btn-xs',
                  text: this.designSending ? '发送中...' : '发送给 Worker 修订',
                  attrs: { type: 'button', disabled: this.designSending },
                  on: {
                    click: () => {
                      if (this.designSending || !this.designHooks.sendDesignNotes) return;
                      const md = this.formatDesignAnnotationsMarkdown();
                      this.designSending = true;
                      this.renderDesignTray(activeCtx);
                      void this.designHooks
                        .sendDesignNotes(activeCtx.workspaceId, activeCtx.runId, activeCtx.workerId, md)
                        .then(() => {
                          this.designAnnotations = [];
                          this.designModeActive = false;
                          this.designSending = false;
                          this.designHooks.notify?.('success', '已派发视觉修订指令', `已交还给 ${activeCtx.workerTitle} 执行`);
                          this.handback();
                        })
                        .catch((err) => {
                          this.designSending = false;
                          this.renderDesignTray(activeCtx);
                          this.designHooks.notify?.('error', '派发批注失败', err instanceof Error ? err.message : String(err));
                        });
                    },
                  },
                })
              : null
          )
        : null
    );
  }

  private handback(): void {
    if (!this.ctx || !this.takeoverActive) return;
    this.takeoverActive = false;
    this.designModeActive = false;
    this.designTrayEl = null;
    this.designToggleBtnEl = null;
    this.send({ type: 'fleet.takeover.resume', runId: this.ctx.runId, workerId: this.ctx.workerId });
    if (this.takeoverEl?.isConnected) this.takeoverEl.remove();
    this.takeoverEl = null;
    this.takeoverViewportEl = null;
    this.takeoverCanvasEl = null;
    this.takeoverUrlEl = null;
    this.takeoverFrameImg = null;
    this.takeoverFrameReady = false;
    if (this.popoverEl?.isConnected) {
      this.popoverEl.classList.remove('is-under-takeover');
      this.startLoop();
      this.scheduleClose();
    } else {
      this.forceClose();
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Full-Screen Artifact Lightbox (macOS Sheet Modal, 1240×820)        */
  /* ------------------------------------------------------------------ */

  private openArtifactLightbox(): void {
    if (!this.ctx || this.takeoverActive || this.lightboxActive) return;
    const artifact = this.resolveEffectiveArtifact(this.ctx);
    if (!artifact) return;

    this.lightboxActive = true;
    this.lightboxWorkerId = this.ctx.workerId;
    this.lightboxWorkerTitle = this.ctx.workerTitle;
    this.lightboxArtifact = artifact;
    this.lightboxRenderedSig = '';
    this.cancelClose();
    if (this.popoverEl) this.popoverEl.classList.add('is-under-takeover');

    const overlay = el('div', { className: 'live-peek-lightbox' });
    const typePill = el(
      'span',
      { className: 'live-peek-lightbox-type-pill' },
      svgIcon(artifactIconName(artifact.kind), 13),
      el('span', { text: artifactTypeLabel(artifact) })
    );
    const fileLabel = el('span', {
      className: 'live-peek-lightbox-filename',
      text: artifact.fileName || artifact.filePath,
      title: artifact.filePath || artifact.fileName,
    });
    const badgeLabel = el('span', {
      className: `live-peek-lightbox-badge${artifact.metaBadge ? '' : ' hidden'}`,
      text: artifact.metaBadge || '',
    });
    const closeBtn = el(
      'button',
      {
        className: 'live-peek-lightbox-close',
        title: '关闭全屏审阅 (Esc)',
        attrs: { type: 'button' },
        on: {
          click: () => this.closeArtifactLightbox(),
        },
      },
      svgIcon('close', 13),
      el('span', { text: '关闭' })
    );

    const header = el(
      'div',
      { className: 'live-peek-lightbox-header' },
      typePill,
      el(
        'div',
        { className: 'live-peek-lightbox-meta' },
        el('strong', { className: 'live-peek-lightbox-worker', text: this.lightboxWorkerTitle }),
        fileLabel,
        badgeLabel
      ),
      closeBtn
    );

    const body = el('div', { className: 'live-peek-lightbox-body' });
    const hint = el('div', {
      className: 'live-peek-lightbox-hint',
      text: this.formatLightboxHint(artifact),
    });

    const sheet = el('div', { className: 'live-peek-lightbox-sheet' }, header, body, hint);
    overlay.appendChild(sheet);
    document.body.appendChild(overlay);

    this.lightboxEl = overlay;
    this.lightboxBodyEl = body;
    this.lightboxFileEl = fileLabel;
    this.lightboxBadgeEl = badgeLabel;
    this.lightboxTypePillEl = typePill;
    this.lightboxHintEl = hint;

    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay) {
        this.closeArtifactLightbox();
      }
    });

    const onKey = (ev: KeyboardEvent) => {
      if (!this.lightboxActive) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        this.closeArtifactLightbox();
        return;
      }
      const art = this.lightboxArtifact;
      const wid = this.lightboxWorkerId;
      if (art?.kind === 'slides' && wid) {
        const slides = art.slides || [];
        if (slides.length > 0) {
          if (ev.key === 'ArrowLeft' || ev.key === 'PageUp') {
            ev.preventDefault();
            ev.stopPropagation();
            const cur = this.getClampedSlideIndex(wid, art);
            if (cur > 0) {
              this.setSlideIndex(wid, art, cur - 1);
              this.syncLightboxChromeAndBody();
            }
          } else if (ev.key === 'ArrowRight' || ev.key === 'PageDown') {
            ev.preventDefault();
            ev.stopPropagation();
            const cur = this.getClampedSlideIndex(wid, art);
            if (cur < slides.length - 1) {
              this.setSlideIndex(wid, art, cur + 1);
              this.syncLightboxChromeAndBody();
            }
          }
        }
      }
    };
    this.lightboxKeyHandler = onKey;
    window.addEventListener('keydown', onKey, true);

    this.syncLightboxChromeAndBody();
  }

  private formatLightboxHint(artifact: FleetArtifactPreview): string {
    if (artifact.kind === 'slides') {
      return '使用 ← / → 方向键或底部页码条切换幻灯片 · 零 VM 即时渲染 · 按 Esc 或点击背景区域关闭';
    }
    if (artifact.kind === 'table') {
      return '支持自由滚动浏览完整数据网格 · 零 VM 即时渲染 · 按 Esc 或点击背景区域关闭';
    }
    if (artifact.kind === 'html') {
      return '网页产物已在严格隔离沙箱中渲染（禁用脚本与同源访问） · 按 Esc 或点击背景区域关闭';
    }
    return '零 VM 即时审阅模式 · 文件更新时自动同步 · 按 Esc 或点击背景区域关闭';
  }

  private syncLightboxChromeAndBody(): void {
    const artifact = this.lightboxArtifact;
    const workerId = this.lightboxWorkerId;
    if (!artifact || !workerId || !this.lightboxBodyEl) return;

    if (this.lightboxTypePillEl) {
      replaceContent(
        this.lightboxTypePillEl,
        svgIcon(artifactIconName(artifact.kind), 13),
        el('span', { text: artifactTypeLabel(artifact) })
      );
    }
    if (this.lightboxFileEl) {
      this.lightboxFileEl.textContent = artifact.fileName || artifact.filePath;
      this.lightboxFileEl.title = artifact.filePath || artifact.fileName;
    }
    if (this.lightboxBadgeEl) {
      const badge = (artifact.metaBadge || '').trim();
      this.lightboxBadgeEl.textContent = badge;
      this.lightboxBadgeEl.classList.toggle('hidden', !badge);
    }
    if (this.lightboxHintEl) {
      this.lightboxHintEl.textContent = this.formatLightboxHint(artifact);
    }

    const slideIdx = artifact.kind === 'slides' ? this.getClampedSlideIndex(workerId, artifact) : 0;
    const sig = `${artifact.kind}|${artifact.filePath}|${artifact.updatedAt}|${slideIdx}`;
    if (sig === this.lightboxRenderedSig && this.lightboxBodyEl.childElementCount > 0) {
      return;
    }
    this.lightboxRenderedSig = sig;
    this.renderLightboxBodyContent(this.lightboxBodyEl, workerId, artifact, slideIdx);
  }

  private renderLightboxBodyContent(
    host: HTMLElement,
    workerId: string,
    artifact: FleetArtifactPreview,
    slideIdx: number
  ): void {
    if (artifact.kind === 'slides') {
      const slides = artifact.slides || [];
      if (slides.length === 0) {
        replaceContent(
          host,
          el('div', { className: 'live-peek-artifact-empty', text: '当前演示文稿暂无幻灯片内容' })
        );
        return;
      }
      const slide = slides[slideIdx] || slides[0];
      const slideCanvas = this.buildSlideCanvasEl(slide, slideIdx, slides.length, true);
      const prevBtn = el(
        'button',
        {
          className: 'live-peek-lightbox-arrow is-prev',
          title: '上一页 (←)',
          attrs: { type: 'button', disabled: slideIdx <= 0 },
          on: {
            click: () => {
              this.setSlideIndex(workerId, artifact, slideIdx - 1);
              this.syncLightboxChromeAndBody();
            },
          },
        },
        svgIcon('chevronLeft', 20)
      );
      const nextBtn = el(
        'button',
        {
          className: 'live-peek-lightbox-arrow is-next',
          title: '下一页 (→)',
          attrs: { type: 'button', disabled: slideIdx >= slides.length - 1 },
          on: {
            click: () => {
              this.setSlideIndex(workerId, artifact, slideIdx + 1);
              this.syncLightboxChromeAndBody();
            },
          },
        },
        svgIcon('chevronRight', 20)
      );

      const stageRow = el(
        'div',
        { className: 'live-peek-lightbox-slides-main' },
        prevBtn,
        slideCanvas,
        nextBtn
      );

      const notesText = (slide.notes || '').trim();
      const notesEl = notesText
        ? el(
            'details',
            { className: 'live-peek-lightbox-notes' },
            el('summary', { className: 'live-peek-lightbox-notes-sum', text: '演讲者备注（点击展开）' }),
            el('div', { className: 'live-peek-lightbox-notes-body', text: notesText })
          )
        : null;

      let activePillEl: HTMLElement | null = null;
      const stripPills = slides.map((s, i) => {
        const isActive = i === slideIdx;
        const num = String(s.index || i + 1).padStart(2, '0');
        const pillTitle = (s.title || '').trim() || `第 ${i + 1} 页`;
        const pill = el(
          'button',
          {
            className: `live-peek-lightbox-slide-pill${isActive ? ' is-active' : ''}`,
            title: `${num} · ${pillTitle}`,
            attrs: { type: 'button' },
            on: {
              click: () => {
                this.setSlideIndex(workerId, artifact, i);
                this.syncLightboxChromeAndBody();
              },
            },
          },
          el('span', { className: 'live-peek-lightbox-slide-pill-num', text: num }),
          el('span', { className: 'live-peek-lightbox-slide-pill-label', text: pillTitle })
        );
        if (isActive) activePillEl = pill;
        return pill;
      });
      const stripEl = el('div', { className: 'live-peek-lightbox-strip' }, ...stripPills);

      replaceContent(
        host,
        el('div', { className: 'live-peek-lightbox-slides-shell' }, stageRow, notesEl, stripEl)
      );
      if (activePillEl) {
        (activePillEl as HTMLElement).scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      return;
    }

    if (artifact.kind === 'document') {
      const content = el('div', { className: 'live-peek-lightbox-doc-content md-content' });
      const md = (artifact.markdown || '').trim();
      if (md) {
        content.appendChild(
          renderMarkdown(md, 0, {
            workspaceId: this.ctx?.workspaceId,
            docRelPath: artifact.filePath || artifact.fileName,
          })
        );
      } else {
        content.appendChild(el('div', { className: 'live-peek-artifact-empty', text: '文档内容为空' }));
      }
      const page = el(
        'article',
        { className: 'live-peek-lightbox-doc-page' },
        el(
          'div',
          { className: 'live-peek-lightbox-doc-head' },
          el('span', { className: 'live-peek-lightbox-doc-path', text: artifact.filePath || artifact.fileName }),
          artifact.metaBadge
            ? el('span', { className: 'live-peek-lightbox-doc-badge', text: artifact.metaBadge })
            : null
        ),
        content
      );
      replaceContent(host, el('div', { className: 'live-peek-lightbox-doc-scroll' }, page));
      return;
    }

    if (artifact.kind === 'table') {
      replaceContent(host, el('div', { className: 'live-peek-lightbox-table-shell' }, this.buildTableEl(artifact)));
      return;
    }

    if (artifact.kind === 'html') {
      const iframe = el('iframe', {
        className: 'live-peek-lightbox-iframe',
        attrs: {
          sandbox: '',
          title: artifact.fileName || '网页产物全屏审阅',
        },
      }) as HTMLIFrameElement;
      iframe.setAttribute('sandbox', '');
      iframe.srcdoc = artifact.html || '';
      replaceContent(host, el('div', { className: 'live-peek-lightbox-html-shell' }, iframe));
      return;
    }

    if (artifact.kind === 'image') {
      if (!artifact.imageDataUrl) {
        replaceContent(host, el('div', { className: 'live-peek-artifact-empty', text: '暂无图像预览数据' }));
        return;
      }
      const img = el('img', {
        className: 'live-peek-lightbox-img',
        attrs: {
          src: artifact.imageDataUrl,
          alt: artifact.fileName || '图像产物',
        },
      });
      replaceContent(host, el('div', { className: 'live-peek-lightbox-img-shell' }, img));
      return;
    }

    replaceContent(host, el('div', { className: 'live-peek-artifact-empty', text: '暂不支持此产物类型全屏审阅' }));
  }

  private closeArtifactLightbox(): void {
    if (!this.lightboxActive) return;
    const prevWorkerId = this.lightboxWorkerId;
    const prevArtifact = this.lightboxArtifact;
    this.lightboxActive = false;
    if (this.lightboxKeyHandler) {
      window.removeEventListener('keydown', this.lightboxKeyHandler, true);
      this.lightboxKeyHandler = null;
    }
    if (this.lightboxEl?.isConnected) this.lightboxEl.remove();
    this.lightboxEl = null;
    this.lightboxBodyEl = null;
    this.lightboxFileEl = null;
    this.lightboxBadgeEl = null;
    this.lightboxTypePillEl = null;
    this.lightboxHintEl = null;
    this.lightboxWorkerId = null;
    this.lightboxWorkerTitle = '';
    this.lightboxArtifact = null;
    this.lightboxRenderedSig = '';

    if (this.popoverEl?.isConnected) {
      this.popoverEl.classList.remove('is-under-takeover');
      if (prevWorkerId && prevArtifact && this.ctx?.workerId === prevWorkerId) {
        this.syncArtifactStage(prevWorkerId, prevArtifact);
      }
      this.scheduleClose();
    } else {
      this.forceClose();
    }
  }

  destroy(): void {
    if (this.lightboxActive) {
      this.closeArtifactLightbox();
    }
    if (this.takeoverActive) {
      this.handback();
    }
    this.forceClose();
    if (this.pollTimer !== null) window.clearInterval(this.pollTimer);
  }
}

function buildCursorSvg(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.setAttribute('class', 'live-peek-cursor-svg');
  const shadow = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  shadow.setAttribute('d', 'M2 2 L2 18 L6.5 13.8 L9.5 20.5 L12 19.5 L9 13.2 L15 12.5 Z');
  shadow.setAttribute('fill', 'rgba(15,23,42,0.38)');
  shadow.setAttribute('transform', 'translate(1.2 1.2)');
  const body = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  body.setAttribute('d', 'M2 2 L2 18 L6.5 13.8 L9.5 20.5 L12 19.5 L9 13.2 L15 12.5 Z');
  body.setAttribute('fill', '#ffffff');
  body.setAttribute('stroke', '#4f46e5');
  body.setAttribute('stroke-width', '1.4');
  body.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(shadow);
  svg.appendChild(body);
  return svg;
}
