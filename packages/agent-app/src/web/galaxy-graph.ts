import type { WorkspaceGraphEdge, WorkspaceGraphNode, WorkspaceGraphResponse } from '@synapse/shared-protocol';
import { el, replaceContent } from './dom';
import { svgIcon } from './icons';

interface SimNode extends WorkspaceGraphNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  neighbors: Set<string>;
}

export interface RenderKnowledgeGalaxyOptions {
  graph: WorkspaceGraphResponse;
  onOpenFile: (relPath: string) => void;
  onLaunchFleetForCluster: (clusterTitle: string, prompt: string) => void;
  onSaveClusterWorkflow?: (clusterTitle: string, prompt: string) => void;
  onRefresh: () => void;
}

function isLightMode(): boolean {
  const t = document.documentElement.getAttribute('data-theme');
  if (t === 'light') return true;
  if (t === 'dark') return false;
  return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
}

export function renderKnowledgeGalaxy(opts: RenderKnowledgeGalaxyOptions): HTMLElement {
  const { graph } = opts;

  if (!graph.nodes || graph.nodes.length === 0) {
    return el(
      'div',
      { className: 'galaxy-empty' },
      svgIcon('brain', 24),
      el('div', { text: '当前工作区暂无可用于构建球形图谱的 Markdown 笔记。' })
    );
  }

  const nodeCount = graph.nodes.length;
  const isSmallVault = nodeCount <= 80;
  const isMediumVault = nodeCount > 80 && nodeCount <= 260;

  const galaxyRadius = isSmallVault ? 215 : isMediumVault ? 265 : Math.min(370, Math.sqrt(nodeCount) * 14.5);

  const groupList = Array.from(new Set(graph.nodes.map((n) => n.group)));
  const groupAnchor = new Map<string, { x: number; y: number }>();
  const golden = Math.PI * (3 - Math.sqrt(5));

  groupList.forEach((g, idx) => {
    const t = groupList.length <= 1 ? 0 : Math.sqrt((idx + 0.5) / groupList.length);
    const angle = idx * golden;
    const rad = t * galaxyRadius * 0.72;
    groupAnchor.set(g, { x: Math.cos(angle) * rad, y: Math.sin(angle) * rad });
  });

  const groupMemberCounter = new Map<string, number>();
  const simNodes: SimNode[] = graph.nodes.map((n) => {
    const anchor = groupAnchor.get(n.group) || { x: 0, y: 0 };
    const seq = groupMemberCounter.get(n.group) || 0;
    groupMemberCounter.set(n.group, seq + 1);

    let x = anchor.x;
    let y = anchor.y;
    if (n.kind !== 'folder') {
      const localAngle = seq * golden;
      const spread = isSmallVault ? 26 : isMediumVault ? 17 : 10;
      const localR = (isSmallVault ? 28 : 16) + Math.sqrt(seq + 1) * spread;
      x = anchor.x + Math.cos(localAngle) * localR;
      y = anchor.y + Math.sin(localAngle) * localR;
    }

    const r =
      n.kind === 'folder'
        ? Math.min(7.2, 4.2 + Math.sqrt(Math.max(1, n.degree)) * 0.55)
        : n.kind === 'tag'
        ? Math.min(5.6, 3.4 + Math.sqrt(Math.max(1, n.degree)) * 0.4)
        : Math.min(5.0, (isSmallVault ? 3.2 : 2.1) + Math.sqrt(Math.max(0, n.degree)) * 0.35);

    return {
      ...n,
      x,
      y,
      vx: 0,
      vy: 0,
      r,
      neighbors: new Set<string>(),
    };
  });

  const nodeById = new Map<string, SimNode>(simNodes.map((n) => [n.id, n]));
  const simEdges: Array<{ a: SimNode; b: SimNode; kind: WorkspaceGraphEdge['kind'] }> = [];
  for (const e of graph.edges) {
    const a = nodeById.get(e.source);
    const b = nodeById.get(e.target);
    if (!a || !b || a === b) continue;
    a.neighbors.add(b.id);
    b.neighbors.add(a.id);
    simEdges.push({ a, b, kind: e.kind });
  }

  let panX = 0;
  let panY = 0;
  let zoom = 1;
  let userMovedViewport = false;
  let hoveredNode: SimNode | null = null;
  let selectedNode: SimNode | null = null;
  let draggedNode: SimNode | null = null;
  let activeClusterFilter = '';
  let searchQuery = '';
  let showFolders = true;
  let showTags = true;
  let expandedFull = false;
  let alpha = 1.0;
  let rafId: number | null = null;

  const isNodeVisible = (n: SimNode): boolean => {
    if (n.kind === 'folder' && !showFolders) return false;
    if (n.kind === 'tag' && !showTags) return false;
    return true;
  };

  const canvas = document.createElement('canvas');
  canvas.className = 'galaxy-canvas';
  const ctx = canvas.getContext('2d');

  const hoverPillEl = el('div', { className: 'galaxy-hover-pill hidden' });
  const detailPanelEl = el('div', { className: 'galaxy-detail-card hidden' });
  const legendEl = el(
    'div',
    { className: 'galaxy-legend' },
    el('span', { className: 'galaxy-legend-item' }, el('span', { className: 'galaxy-dot is-hub' }), el('span', { text: '星团枢纽' })),
    el('span', { className: 'galaxy-legend-item' }, el('span', { className: 'galaxy-dot is-note' }), el('span', { text: '关联笔记' })),
    el('span', { className: 'galaxy-legend-item' }, el('span', { className: 'galaxy-dot is-tag' }), el('span', { text: '标签桥接' }))
  );

  const stageEl = el('div', { className: 'galaxy-stage' }, canvas, legendEl, hoverPillEl, detailPanelEl);

  const getSize = () => ({
    w: Math.max(320, stageEl.clientWidth || canvas.clientWidth || 780),
    h: Math.max(260, stageEl.clientHeight || canvas.clientHeight || 460),
  });

  const fitViewport = () => {
    const { w, h } = getSize();
    const minDim = Math.min(w, h);
    zoom = Math.max(0.55, Math.min(1.5, (minDim * 0.42) / Math.max(120, galaxyRadius)));
    panX = 0;
    panY = 0;
  };

  const screenToWorld = (sx: number, sy: number) => {
    const { w, h } = getSize();
    return {
      x: (sx - w / 2 - panX) / zoom,
      y: (sy - h / 2 - panY) / zoom,
    };
  };

  const worldToScreen = (wx: number, wy: number, w: number, h: number) => ({
    sx: w / 2 + panX + wx * zoom,
    sy: h / 2 + panY + wy * zoom,
  });

  const findNodeAt = (sx: number, sy: number): SimNode | null => {
    const { w, h } = getSize();
    let best: SimNode | null = null;
    let bestDist = Infinity;
    for (const n of simNodes) {
      if (!isNodeVisible(n)) continue;
      const pt = worldToScreen(n.x, n.y, w, h);
      const visR = n.r * Math.pow(zoom, 0.35);
      const d = Math.hypot(pt.sx - sx, pt.sy - sy);
      const thr = Math.max(10, visR + 7);
      if (d <= thr && d < bestDist) {
        best = n;
        bestDist = d;
      }
    }
    return best;
  };

  const updateHoverPill = (sx?: number, sy?: number) => {
    if (!hoveredNode || draggedNode) {
      hoverPillEl.classList.add('hidden');
      return;
    }
    const kindTag =
      hoveredNode.kind === 'folder' ? '目录星团' : hoveredNode.kind === 'tag' ? '标签桥接' : hoveredNode.group;
    replaceContent(
      hoverPillEl,
      el('span', { className: 'galaxy-hover-tag', text: kindTag }),
      el('strong', { text: hoveredNode.label }),
      el('span', { className: 'muted-xs', text: `· ${hoveredNode.neighbors.size} 关联（点击展开操作）` })
    );
    hoverPillEl.classList.remove('hidden');
    if (typeof sx === 'number' && typeof sy === 'number') {
      const { w, h } = getSize();
      const left = Math.max(10, Math.min(w - 260, sx + 14));
      const top = Math.max(10, Math.min(h - 38, sy - 16));
      hoverPillEl.style.left = `${Math.round(left)}px`;
      hoverPillEl.style.top = `${Math.round(top)}px`;
    }
  };

  const renderDetailCard = () => {
    const focus = selectedNode;
    if (!focus) {
      detailPanelEl.classList.add('hidden');
      return;
    }
    detailPanelEl.classList.remove('hidden');

    const neighborNodes = [...focus.neighbors]
      .map((id) => nodeById.get(id))
      .filter((x): x is SimNode => Boolean(x));
    const relatedNotePaths = neighborNodes
      .filter((x) => x.path)
      .slice(0, 12)
      .map((x) => x.path!);
    if (focus.path && !relatedNotePaths.includes(focus.path)) {
      relatedNotePaths.unshift(focus.path);
    }

    const clusterLabel =
      focus.kind === 'folder'
        ? `知识星团「${focus.label}」`
        : focus.kind === 'tag'
        ? `主题标签 ${focus.label}`
        : `笔记「${focus.label}」及其邻域`;
    const launchPrompt = [
      `请围绕工作区中的 ${clusterLabel} 展开多 Agent 并行协同分析：`,
      relatedNotePaths.length > 0
        ? `核心关联笔记（${relatedNotePaths.length} 篇）：${relatedNotePaths
            .slice(0, 10)
            .map((p) => `[[${p}]]`)
            .join('、')}`
        : `所属分组：${focus.group}`,
      '请不同角色的 Agent 分别完成：1) 知识脉络提炼与盲点识别；2) 关键结论与双链补全建议；3) 可直接落地的行动清单。',
    ].join('\n');

    replaceContent(
      detailPanelEl,
      el(
        'div',
        { className: 'galaxy-detail-head' },
        el(
          'div',
          { className: 'inline-row' },
          el('span', {
            className: `pill ${focus.kind === 'folder' || focus.kind === 'tag' ? 'fleet-coord-badge' : 'pill-subtle'}`,
            text: focus.kind === 'folder' ? '星团枢纽' : focus.kind === 'tag' ? '标签桥接' : focus.group,
          }),
          el('strong', { className: 'galaxy-detail-title', text: focus.label })
        ),
        el('button', {
          className: 'btn btn-ghost btn-xs',
          text: '关闭',
          attrs: { type: 'button' },
          on: {
            click: () => {
              selectedNode = null;
              renderDetailCard();
              requestDraw();
            },
          },
        })
      ),
      focus.snippet ? el('div', { className: 'galaxy-detail-snippet', text: focus.snippet }) : null,
      el(
        'div',
        { className: 'galaxy-detail-meta' },
        el('span', { className: 'muted-xs', text: `一阶关联: ${focus.neighbors.size} 个节点` }),
        focus.tags && focus.tags.length > 0
          ? el('span', { className: 'muted-xs', text: focus.tags.map((t) => `#${t}`).join(' ') })
          : null
      ),
      el(
        'div',
        { className: 'galaxy-detail-actions' },
        focus.path
          ? el(
              'button',
              {
                className: 'btn btn-secondary btn-xs',
                attrs: { type: 'button' },
                on: { click: () => opts.onOpenFile(focus.path!) },
              },
              svgIcon('fileText', 12),
              el('span', { text: '打开笔记' })
            )
          : null,
        el(
          'button',
          {
            className: 'btn btn-primary btn-xs',
            attrs: { type: 'button' },
            on: { click: () => opts.onLaunchFleetForCluster(clusterLabel, launchPrompt) },
          },
          svgIcon('layers', 12),
          el('span', { text: '派给多 Agent 协同' })
        ),
        opts.onSaveClusterWorkflow
          ? el(
              'button',
              {
                className: 'btn btn-ghost btn-xs',
                title: '把该知识星团存为定时多 Agent 巡检工作流',
                attrs: { type: 'button' },
                on: { click: () => opts.onSaveClusterWorkflow?.(clusterLabel, launchPrompt) },
              },
              svgIcon('workflow', 12),
              el('span', { text: '存为巡检工作流' })
            )
          : null
      )
    );
  };

  const stepPhysics = () => {
    if (alpha < 0.005) return;
    const cellSize = isSmallVault ? 88 : 48;
    const grid = new Map<string, SimNode[]>();
    for (const n of simNodes) {
      if (!isNodeVisible(n)) continue;
      const gx = Math.floor(n.x / cellSize);
      const gy = Math.floor(n.y / cellSize);
      const k = `${gx},${gy}`;
      const arr = grid.get(k);
      if (arr) arr.push(n);
      else grid.set(k, [n]);
    }

    for (const n of simNodes) {
      if (!isNodeVisible(n)) continue;
      const gx = Math.floor(n.x / cellSize);
      const gy = Math.floor(n.y / cellSize);
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          const bucket = grid.get(`${gx + ox},${gy + oy}`);
          if (!bucket) continue;
          for (const other of bucket) {
            if (other === n) continue;
            let dx = n.x - other.x;
            let dy = n.y - other.y;
            let d2 = dx * dx + dy * dy;
            if (d2 < 0.01) {
              dx = (Math.random() - 0.5) * 2;
              dy = (Math.random() - 0.5) * 2;
              d2 = dx * dx + dy * dy;
            }
            const minSep =
              n.kind === 'folder' && other.kind === 'folder'
                ? isSmallVault
                  ? 112
                  : 76
                : isSmallVault
                ? 54
                : 26;
            if (d2 < minSep * minSep) {
              const d = Math.sqrt(d2);
              const push = ((minSep - d) / minSep) * (isSmallVault ? 2.1 : 1.5) * alpha;
              n.vx += (dx / d) * push;
              n.vy += (dy / d) * push;
            }
          }
        }
      }
    }

    for (const e of simEdges) {
      if (!isNodeVisible(e.a) || !isNodeVisible(e.b)) continue;
      const dx = e.b.x - e.a.x;
      const dy = e.b.y - e.a.y;
      const d = Math.hypot(dx, dy) || 1;
      const targetLen =
        e.kind === 'folder' ? (isSmallVault ? 62 : 34) : e.kind === 'tag' ? 76 : isSmallVault ? 92 : 56;
      const k = (e.kind === 'folder' ? 0.032 : 0.018) * alpha;
      const f = (d - targetLen) * k;
      const fx = (dx / d) * f;
      const fy = (dy / d) * f;
      if (e.a !== draggedNode) {
        e.a.vx += fx;
        e.a.vy += fy;
      }
      if (e.b !== draggedNode) {
        e.b.vx -= fx;
        e.b.vy -= fy;
      }
    }

    const maxR = galaxyRadius * 1.02;
    const gravity = isSmallVault ? 0.0065 : 0.0095;
    for (const n of simNodes) {
      if (!isNodeVisible(n)) continue;
      if (n === draggedNode) {
        n.vx = 0;
        n.vy = 0;
        continue;
      }
      n.vx -= n.x * gravity * alpha;
      n.vy -= n.y * gravity * alpha;
      n.vx *= 0.82;
      n.vy *= 0.82;
      n.x += n.vx;
      n.y += n.vy;

      const dist = Math.hypot(n.x, n.y);
      if (dist > maxR) {
        const clamp = maxR / dist;
        n.x *= clamp;
        n.y *= clamp;
      }
    }

    alpha *= 0.972;
  };

  const draw = () => {
    if (!ctx) return;
    const { w, h } = getSize();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pw = Math.round(w * dpr);
    const ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }

    const light = isLightMode();
    const hubBlue = light ? '#1d7ec4' : '#38bdf8';
    const satGold = light ? '#d99b26' : '#f5b942';
    const satCyan = light ? '#3b9cd9' : '#60a5fa';
    const tagEmerald = light ? '#059669' : '#34d399';
    const edgeBase = light ? 'rgba(100,116,139,0.20)' : 'rgba(148,163,184,0.17)';
    const edgeLit = light ? 'rgba(29,126,196,0.78)' : 'rgba(96,165,250,0.85)';
    const labelColor = light ? '#1e293b' : '#e2e8f0';
    const labelHalo = light ? 'rgba(248,250,252,0.88)' : 'rgba(15,23,42,0.84)';

    const focus = hoveredNode || selectedNode;
    const q = searchQuery.trim().toLowerCase();
    const isHighlighted = (n: SimNode): boolean => {
      if (focus) return n.id === focus.id || focus.neighbors.has(n.id);
      if (activeClusterFilter) return n.group === activeClusterFilter;
      if (q) return n.label.toLowerCase().includes(q) || n.group.toLowerCase().includes(q);
      return true;
    };
    const hasFilter = Boolean(focus || activeClusterFilter || q);

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const cx = w / 2 + panX;
    const cy = h / 2 + panY;
    const sphereR = galaxyRadius * 1.05 * zoom;

    // Soft spherical ambient radial gradient inside the horizon
    const bgGrad = ctx.createRadialGradient(cx, cy, sphereR * 0.08, cx, cy, sphereR);
    bgGrad.addColorStop(0, light ? 'rgba(56,189,248,0.055)' : 'rgba(56,189,248,0.075)');
    bgGrad.addColorStop(0.75, light ? 'rgba(217,155,38,0.025)' : 'rgba(99,102,241,0.025)');
    bgGrad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = bgGrad;
    ctx.beginPath();
    ctx.arc(cx, cy, sphereR, 0, Math.PI * 2);
    ctx.fill();

    // Crisp spherical horizon ring
    ctx.save();
    ctx.strokeStyle = light ? 'rgba(100,116,139,0.12)' : 'rgba(148,163,184,0.11)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, sphereR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    // 1. Edges in screen space
    for (const e of simEdges) {
      if (!isNodeVisible(e.a) || !isNodeVisible(e.b)) continue;
      const lit =
        focus
          ? e.a.id === focus.id || e.b.id === focus.id
          : isHighlighted(e.a) && isHighlighted(e.b);
      ctx.lineWidth = focus && lit ? 1.35 : 0.8;
      if (hasFilter && !lit) {
        ctx.strokeStyle = light ? 'rgba(100,116,139,0.045)' : 'rgba(148,163,184,0.045)';
      } else {
        ctx.strokeStyle = focus && lit ? (e.kind === 'tag' ? tagEmerald : edgeLit) : edgeBase;
      }
      ctx.beginPath();
      ctx.moveTo(cx + e.a.x * zoom, cy + e.a.y * zoom);
      ctx.lineTo(cx + e.b.x * zoom, cy + e.b.y * zoom);
      ctx.stroke();
    }

    // 2. Nodes in screen space
    const dotScale = Math.pow(zoom, 0.35);
    for (const n of simNodes) {
      if (!isNodeVisible(n)) continue;
      const lit = isHighlighted(n);
      const isFocus = focus?.id === n.id;
      const isHub = n.kind === 'folder' || (n.kind === 'note' && n.degree >= 6);
      const sx = cx + n.x * zoom;
      const sy = cy + n.y * zoom;
      const visR = Math.max(2.2, Math.min(10.5, n.r * dotScale * (isFocus ? 1.28 : 1)));

      ctx.globalAlpha = hasFilter ? (lit ? 1 : 0.14) : 0.92;
      ctx.fillStyle =
        n.kind === 'tag' ? tagEmerald : isHub ? hubBlue : n.degree >= 2 ? satGold : satCyan;

      if (isFocus || (isHub && lit)) {
        ctx.save();
        ctx.globalAlpha = isFocus ? 0.28 : 0.12;
        ctx.beginPath();
        ctx.arc(sx, sy, visR + (isFocus ? 6 : 3.5), 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      ctx.beginPath();
      if (n.kind === 'tag') {
        // Diamond silhouette for #tag semantic bridge nodes
        ctx.moveTo(sx, sy - visR * 1.15);
        ctx.lineTo(sx + visR * 1.15, sy);
        ctx.lineTo(sx, sy + visR * 1.15);
        ctx.lineTo(sx - visR * 1.15, sy);
        ctx.closePath();
      } else {
        ctx.arc(sx, sy, visR, 0, Math.PI * 2);
      }
      ctx.fill();
    }

    // 3. Crisp Constant-Size 11px Screen-Space Labels with Anti-Overlap!
    ctx.globalAlpha = 1;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.font = '500 11px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif';

    const placedBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    const collides = (x1: number, y1: number, x2: number, y2: number) =>
      placedBoxes.some((b) => !(x2 < b.x1 || x1 > b.x2 || y2 < b.y1 || y1 > b.y2));

    const labelCandidates = simNodes
      .filter((n) => isNodeVisible(n))
      .sort((a, b) => {
        if (focus?.id === a.id) return -1;
        if (focus?.id === b.id) return 1;
        if (a.kind === 'folder' && b.kind !== 'folder') return -1;
        if (b.kind === 'folder' && a.kind !== 'folder') return 1;
        return b.degree - a.degree;
      });

    for (const n of labelCandidates) {
      const lit = isHighlighted(n);
      const isFocus = focus?.id === n.id;
      const showLabel =
        isFocus ||
        (focus && lit && (n.kind !== 'note' || focus.neighbors.size <= 12)) ||
        (!focus && n.kind === 'folder' && (!hasFilter || lit)) ||
        (!focus && (isSmallVault || zoom >= 1.25) && lit && n.degree >= 2) ||
        (!focus && zoom >= 1.85 && lit);
      if (!showLabel) continue;

      const sx = cx + n.x * zoom;
      const sy = cy + n.y * zoom;
      const visR = Math.max(2.2, Math.min(10.5, n.r * dotScale * (isFocus ? 1.28 : 1)));
      const text = n.label.length > 16 ? `${n.label.slice(0, 15)}…` : n.label;
      const tw = ctx.measureText(text).width + 8;
      const th = 16;
      const x1 = sx - tw / 2;
      const y1 = sy + visR + 4;
      const x2 = x1 + tw;
      const y2 = y1 + th;

      if (!isFocus && collides(x1, y1, x2, y2)) continue;
      placedBoxes.push({ x1, y1, x2, y2 });

      ctx.fillStyle = labelHalo;
      ctx.globalAlpha = isFocus ? 0.94 : 0.72;
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function') {
        ctx.roundRect(x1, y1 - 1, tw, th, 4);
      } else {
        ctx.rect(x1, y1 - 1, tw, th);
      }
      ctx.fill();

      ctx.fillStyle = labelColor;
      ctx.globalAlpha = isFocus ? 1 : 0.88;
      ctx.fillText(text, sx, y1 + 1);
    }

    ctx.restore();
  };

  const tick = () => {
    rafId = null;
    if (!canvas.isConnected) return;
    stepPhysics();
    draw();
    if (alpha >= 0.005 || draggedNode) {
      rafId = window.requestAnimationFrame(tick);
    }
  };

  const requestDraw = () => {
    if (rafId === null) {
      rafId = window.requestAnimationFrame(tick);
    }
  };

  for (let i = 0; i < 36; i++) stepPhysics();
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (!stageEl.isConnected) {
        ro.disconnect();
        return;
      }
      if (!userMovedViewport) fitViewport();
      requestDraw();
    });
    ro.observe(stageEl);
  }
  window.requestAnimationFrame(() => {
    if (!userMovedViewport) fitViewport();
    requestDraw();
  });

  canvas.addEventListener('mousemove', (ev) => {
    const rect = canvas.getBoundingClientRect();
    const sx = ev.clientX - rect.left;
    const sy = ev.clientY - rect.top;
    if (draggedNode) {
      const wp = screenToWorld(sx, sy);
      draggedNode.x = wp.x;
      draggedNode.y = wp.y;
      alpha = Math.max(alpha, 0.25);
      requestDraw();
      return;
    }
    const hit = findNodeAt(sx, sy);
    if (hit !== hoveredNode) {
      hoveredNode = hit;
      canvas.style.cursor = hit ? 'pointer' : 'grab';
      requestDraw();
    }
    updateHoverPill(sx, sy);
  });

  canvas.addEventListener('mouseleave', () => {
    if (hoveredNode && !draggedNode) {
      hoveredNode = null;
      updateHoverPill();
      requestDraw();
    }
  });

  canvas.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0) return;
    const rect = canvas.getBoundingClientRect();
    const startX = ev.clientX;
    const startY = ev.clientY;
    const hit = findNodeAt(startX - rect.left, startY - rect.top);

    if (hit) {
      draggedNode = hit;
      updateHoverPill();
      let moved = false;
      const onMove = (mEv: MouseEvent) => {
        if (Math.hypot(mEv.clientX - startX, mEv.clientY - startY) > 4) moved = true;
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        draggedNode = null;
        if (!moved) {
          selectedNode = selectedNode?.id === hit.id ? null : hit;
          renderDetailCard();
          requestDraw();
        }
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      return;
    }

    userMovedViewport = true;
    const origPanX = panX;
    const origPanY = panY;
    canvas.style.cursor = 'grabbing';
    const onMove = (mEv: MouseEvent) => {
      panX = origPanX + (mEv.clientX - startX);
      panY = origPanY + (mEv.clientY - startY);
      requestDraw();
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      canvas.style.cursor = 'grab';
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  // Cursor-centered smooth wheel zoom!
  canvas.addEventListener(
    'wheel',
    (ev) => {
      ev.preventDefault();
      userMovedViewport = true;
      const rect = canvas.getBoundingClientRect();
      const sx = ev.clientX - rect.left;
      const sy = ev.clientY - rect.top;
      const before = screenToWorld(sx, sy);
      const factor = ev.deltaY > 0 ? 0.91 : 1.1;
      zoom = Math.max(0.4, Math.min(3.2, zoom * factor));
      const { w, h } = getSize();
      panX = sx - w / 2 - before.x * zoom;
      panY = sy - h / 2 - before.y * zoom;
      requestDraw();
    },
    { passive: false }
  );

  const searchInput = el('input', {
    className: 'text-input input-xs galaxy-search',
    attrs: { type: 'text', placeholder: '搜索知识星团、标签或笔记...' },
  });
  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value;
    requestDraw();
  });

  const folderToggleBtn = el('button', {
    className: 'glass-chip is-active',
    text: '目录枢纽',
    attrs: { type: 'button' },
    on: {
      click: () => {
        showFolders = !showFolders;
        folderToggleBtn.classList.toggle('is-active', showFolders);
        alpha = Math.max(alpha, 0.35);
        requestDraw();
      },
    },
  });

  const tagToggleBtn = el('button', {
    className: 'glass-chip is-active',
    text: '标签桥接',
    attrs: { type: 'button' },
    on: {
      click: () => {
        showTags = !showTags;
        tagToggleBtn.classList.toggle('is-active', showTags);
        alpha = Math.max(alpha, 0.35);
        requestDraw();
      },
    },
  });

  const expandBtn = el('button', {
    className: 'btn btn-ghost btn-xs',
    text: '展开大图',
    attrs: { type: 'button' },
    on: {
      click: () => {
        expandedFull = !expandedFull;
        stageEl.classList.toggle('is-expanded', expandedFull);
        expandBtn.textContent = expandedFull ? '还原高度' : '展开大图';
        userMovedViewport = false;
        window.requestAnimationFrame(() => {
          fitViewport();
          requestDraw();
        });
      },
    },
  });

  const clusterChips = graph.clusters.slice(0, 8).map((c) => {
    const btn = el('button', {
      className: 'glass-chip',
      text: `${c.name} (${c.count})`,
      attrs: { type: 'button' },
      on: {
        click: () => {
          activeClusterFilter = activeClusterFilter === c.name ? '' : c.name;
          for (const sibling of clusterChips) {
            sibling.classList.toggle('is-active', sibling.dataset.cluster === activeClusterFilter);
          }
          const hub = nodeById.get(`folder:${c.name}`);
          if (activeClusterFilter && hub) {
            userMovedViewport = true;
            selectedNode = hub;
            panX = -hub.x * zoom;
            panY = -hub.y * zoom;
          } else {
            selectedNode = null;
            userMovedViewport = false;
            fitViewport();
          }
          renderDetailCard();
          requestDraw();
        },
      },
    });
    btn.dataset.cluster = c.name;
    return btn;
  });

  const toolbar = el(
    'div',
    { className: 'galaxy-toolbar' },
    el(
      'div',
      { className: 'inline-row' },
      searchInput,
      el('span', {
        className: 'muted-xs',
        text: `${graph.nodes.length} 节点 · ${graph.edges.length} 关联（共 ${graph.totalFiles} 篇）`,
      })
    ),
    el(
      'div',
      { className: 'inline-row' },
      folderToggleBtn,
      tagToggleBtn,
      expandBtn,
      el('button', {
        className: 'btn btn-ghost btn-xs',
        text: '重置视角',
        attrs: { type: 'button' },
        on: {
          click: () => {
            userMovedViewport = false;
            activeClusterFilter = '';
            selectedNode = null;
            fitViewport();
            for (const b of clusterChips) b.classList.remove('is-active');
            renderDetailCard();
            requestDraw();
          },
        },
      }),
      el('button', {
        className: 'btn btn-ghost btn-xs',
        text: '重算星团',
        attrs: { type: 'button' },
        on: { click: () => opts.onRefresh() },
      })
    )
  );

  const clusterRow =
    clusterChips.length > 0 ? el('div', { className: 'galaxy-cluster-row' }, ...clusterChips) : null;

  return el('div', { className: 'galaxy-shell' }, toolbar, clusterRow, stageEl);
}
