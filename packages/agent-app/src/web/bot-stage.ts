import type { FleetWorkerStatus, SwarmEngineMode } from '@synapse/shared-protocol';
import type { AgentMood } from './agent-avatar';

type BotShapeKind =
  | 'pixel-critter'
  | 'antigravity-octopus'
  | 'tele-delta'
  | 'qwen-prism'
  | 'whale'
  | 'cat'
  | 'cursor-prism'
  | 'bloom'
  | 'star-bloom'
  | 'orbital'
  | 'zcode-bolt'
  | 'opencode-frame'
  | 'trae-pixel'
  | 'qoder-pod'
  | 'kimi-star'
  | 'minimax-wave'
  | 'doubao-buddy'
  | 'yuanbao-spark'
  | 'saturn'
  | 'goggles'
  | 'pi-arch'
  | 'feelers'
  | 'cloud-wing'
  | 'pill';

type BotSignKind =
  | 'exclamation'
  | 'question'
  | 'cross'
  | 'hourglass'
  | 'ellipsis'
  | 'z';

type MicroActKind =
  | 'glance'
  | 'double-blink'
  | 'squint'
  | 'widen'
  | 'smile'
  | 'tilt'
  | 'stretch'
  | 'wiggle'
  | 'wave'
  | 'hop'
  | 'scuttle';

interface BotSpeciesSpec {
  shape: BotShapeKind;
  bodyColor: string;
  bodyColor2?: string;
  secondaryColor?: string;
  eyeColor?: string;
  radius: number;
  eyeSpread: number;
  eyeWidth: number;
  eyeHeight: number;
  eyeRound: number;
  faceOffsetY: number;
  spinSpeed?: number;
  limbed?: boolean;
  finned?: boolean;
  crossesEyes?: boolean;
}

const PIXEL_SIGNS: Record<BotSignKind, readonly string[]> = {
  exclamation: ['..#..', '..#..', '..#..', '..#..', '..#..', '.....', '..#..'],
  question: ['.###.', '#...#', '....#', '..##.', '..#..', '.....', '..#..'],
  cross: ['.....', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '.....'],
  hourglass: ['.....', '#####', '.#.#.', '..#..', '.###.', '#####', '.....'],
  ellipsis: ['.....', '.....', '.....', '.....', '.....', '.....', '#.#.#'],
  z: ['.....', '.....', '#####', '...#.', '..#..', '.#...', '#####'],
};

function easeInOut(x: number): number {
  const t = Math.max(0, Math.min(1, x));
  return t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
}

function easeOutBack(x: number): number {
  const t = Math.max(0, Math.min(1, x));
  return 1 + 2.70158 * (t - 1) ** 3 + 1.70158 * (t - 1) ** 2;
}

function isDocumentLight(): boolean {
  if (typeof document === 'undefined') return false;
  const theme = document.documentElement.getAttribute('data-theme');
  if (theme === 'light') return true;
  if (theme === 'dark') return false;
  return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
}

function resolveSpecies(engineMode: SwarmEngineMode, accentOverride?: string): BotSpeciesSpec {
  const key = String(engineMode || 'api').toLowerCase();
  const light = isDocumentLight();
  const darkEye = '#0f1219';
  const lightEye = '#f8fafc';

  switch (key) {
    case 'claude':
      return {
        shape: 'pixel-critter',
        bodyColor: accentOverride || '#d97757',
        eyeColor: darkEye,
        radius: 0.24,
        eyeSpread: 0.56,
        eyeWidth: 0.28,
        eyeHeight: 0.58,
        eyeRound: 0.08,
        faceOffsetY: -0.18,
        limbed: true,
        crossesEyes: true,
      };
    case 'deepseek':
      return {
        shape: 'whale',
        bodyColor: accentOverride || '#3b5be8',
        secondaryColor: '#c9d6ff',
        eyeColor: darkEye,
        radius: 0.34,
        eyeSpread: 0.36,
        eyeWidth: 0.24,
        eyeHeight: 0.58,
        eyeRound: 1,
        faceOffsetY: -0.12,
        finned: true,
        crossesEyes: true,
      };
    case 'workbuddy':
    case 'codebuddy':
      return {
        shape: 'cat',
        bodyColor: light ? '#1d2b26' : '#e6f7f1',
        bodyColor2: key === 'codebuddy' ? '#4f74db' : '#00cd8c',
        secondaryColor: key === 'codebuddy' ? '#36a0ad' : '#7dd76d',
        eyeColor: lightEye,
        radius: 0.34,
        eyeSpread: 0.34,
        eyeWidth: 0.3,
        eyeHeight: 0.72,
        eyeRound: 1,
        faceOffsetY: 0.14,
        crossesEyes: true,
      };
    case 'cursor':
      return {
        shape: 'cursor-prism',
        bodyColor: light ? '#1f2937' : '#e5e7eb',
        secondaryColor: light ? '#475569' : '#94a3b8',
        eyeColor: light ? lightEye : darkEye,
        radius: 0.37,
        eyeSpread: 0.32,
        eyeWidth: 0.24,
        eyeHeight: 0.52,
        eyeRound: 1,
        faceOffsetY: 0.08,
        crossesEyes: true,
      };
    case 'codex':
      return {
        shape: 'bloom',
        bodyColor: accentOverride || '#10a37f',
        eyeColor: lightEye,
        radius: 0.35,
        eyeSpread: 0.33,
        eyeWidth: 0.24,
        eyeHeight: 0.56,
        eyeRound: 1,
        faceOffsetY: 0.0,
        spinSpeed: 10,
        crossesEyes: true,
      };
    case 'gpt':
    case 'chatgpt':
    case 'openai':
      return {
        shape: 'bloom',
        bodyColor: light ? '#18181b' : '#f1f5f9',
        eyeColor: light ? lightEye : darkEye,
        radius: 0.35,
        eyeSpread: 0.33,
        eyeWidth: 0.24,
        eyeHeight: 0.56,
        eyeRound: 1,
        faceOffsetY: 0.0,
        spinSpeed: 8,
        crossesEyes: true,
      };
    case 'qwen':
    case 'qianwen':
      return {
        shape: 'qwen-prism',
        bodyColor: '#4f46e5',
        bodyColor2: '#7c3aed',
        secondaryColor: '#38bdf8',
        eyeColor: lightEye,
        radius: 0.36,
        eyeSpread: 0.3,
        eyeWidth: 0.23,
        eyeHeight: 0.52,
        eyeRound: 1,
        faceOffsetY: 0.0,
        spinSpeed: 11,
        crossesEyes: true,
      };
    case 'agy':
    case 'antigravity':
      return {
        shape: 'antigravity-octopus',
        bodyColor: '#4285f4',
        bodyColor2: '#ea4335',
        secondaryColor: '#34a853',
        eyeColor: lightEye,
        radius: 0.35,
        eyeSpread: 0.32,
        eyeWidth: 0.23,
        eyeHeight: 0.54,
        eyeRound: 1,
        faceOffsetY: -0.18,
        crossesEyes: true,
      };
    case 'zcode':
      return {
        shape: 'zcode-bolt',
        bodyColor: light ? '#0f172a' : '#f8fafc',
        secondaryColor: '#38bdf8',
        eyeColor: light ? lightEye : darkEye,
        radius: 0.35,
        eyeSpread: 0.33,
        eyeWidth: 0.22,
        eyeHeight: 0.48,
        eyeRound: 0.65,
        faceOffsetY: -0.02,
        crossesEyes: true,
      };
    case 'opencode':
      return {
        shape: 'opencode-frame',
        bodyColor: light ? '#1c1917' : '#f1ecec',
        secondaryColor: light ? '#a8a29e' : '#57534e',
        eyeColor: light ? '#0f172a' : '#f8fafc',
        radius: 0.35,
        eyeSpread: 0.32,
        eyeWidth: 0.22,
        eyeHeight: 0.42,
        eyeRound: 0.15,
        faceOffsetY: 0.04,
        crossesEyes: true,
      };
    case 'kimi':
      return {
        shape: 'kimi-star',
        bodyColor: light ? '#0f172a' : '#f1f5f9',
        secondaryColor: '#38bdf8',
        eyeColor: light ? lightEye : darkEye,
        radius: 0.34,
        eyeSpread: 0.32,
        eyeWidth: 0.23,
        eyeHeight: 0.52,
        eyeRound: 1,
        faceOffsetY: 0.06,
        crossesEyes: true,
      };
    case 'gemini':
      return {
        shape: 'saturn',
        bodyColor: accentOverride || '#3b82f6',
        secondaryColor: '#93c5fd',
        eyeColor: lightEye,
        radius: 0.31,
        eyeSpread: 0.34,
        eyeWidth: 0.24,
        eyeHeight: 0.56,
        eyeRound: 1,
        faceOffsetY: -0.12,
        crossesEyes: true,
      };
    case 'teleagent':
      return {
        shape: 'tele-delta',
        bodyColor: '#06b6d4',
        bodyColor2: '#4f46e5',
        secondaryColor: '#7c3aed',
        eyeColor: lightEye,
        radius: 0.36,
        eyeSpread: 0.3,
        eyeWidth: 0.23,
        eyeHeight: 0.52,
        eyeRound: 1,
        faceOffsetY: -0.08,
        crossesEyes: true,
      };
    case 'grok':
      return {
        shape: 'saturn',
        bodyColor: light ? '#111827' : '#f1f5f9',
        secondaryColor: light ? '#334155' : '#94a3b8',
        eyeColor: light ? lightEye : darkEye,
        radius: 0.31,
        eyeSpread: 0.34,
        eyeWidth: 0.25,
        eyeHeight: 0.58,
        eyeRound: 1,
        faceOffsetY: -0.14,
        crossesEyes: true,
      };
    case 'copilot':
      return {
        shape: 'goggles',
        bodyColor: accentOverride || '#2563eb',
        secondaryColor: light ? '#dbeafe' : '#1e293b',
        eyeColor: '#38bdf8',
        radius: 0.34,
        eyeSpread: 0.38,
        eyeWidth: 0.24,
        eyeHeight: 0.54,
        eyeRound: 1,
        faceOffsetY: 0.02,
        crossesEyes: true,
      };
    case 'pi':
      return {
        shape: 'pi-arch',
        bodyColor: accentOverride || (light ? '#1e1b4b' : '#e0e7ff'),
        eyeColor: light ? lightEye : darkEye,
        radius: 0.33,
        eyeSpread: 0.42,
        eyeWidth: 0.24,
        eyeHeight: 0.38,
        eyeRound: 0.2,
        faceOffsetY: -0.24,
        crossesEyes: true,
      };
    case 'kilocode':
      return {
        shape: 'opencode-frame',
        bodyColor: accentOverride || '#eab308',
        secondaryColor: '#ca8a04',
        eyeColor: darkEye,
        radius: 0.34,
        eyeSpread: 0.34,
        eyeWidth: 0.24,
        eyeHeight: 0.46,
        eyeRound: 0.2,
        faceOffsetY: 0.02,
        crossesEyes: true,
      };
    case 'trae':
    case 'trae-cn':
      return {
        shape: 'trae-pixel',
        bodyColor: light ? '#0f172a' : '#f8fafc',
        secondaryColor: '#10b981',
        eyeColor: light ? '#0f172a' : '#f8fafc',
        radius: 0.35,
        eyeSpread: 0.36,
        eyeWidth: 0.26,
        eyeHeight: 0.46,
        eyeRound: 0.0,
        faceOffsetY: 0.0,
        crossesEyes: true,
      };
    case 'qoder':
      return {
        shape: 'qoder-pod',
        bodyColor: light ? '#111827' : '#f1f5f9',
        bodyColor2: '#22c55e',
        secondaryColor: '#4ade80',
        eyeColor: darkEye,
        radius: 0.35,
        eyeSpread: 0.34,
        eyeWidth: 0.24,
        eyeHeight: 0.54,
        eyeRound: 1,
        faceOffsetY: 0.02,
        crossesEyes: true,
      };
    case 'openclaw':
      return {
        shape: 'feelers',
        bodyColor: accentOverride || '#ef4444',
        bodyColor2: '#dc2626',
        secondaryColor: '#f87171',
        eyeColor: '#22d3ee',
        radius: 0.33,
        eyeSpread: 0.4,
        eyeWidth: 0.28,
        eyeHeight: 0.46,
        eyeRound: 1,
        faceOffsetY: 0.06,
        crossesEyes: true,
      };
    case 'minimax':
      return {
        shape: 'minimax-wave',
        bodyColor: '#ec4899',
        bodyColor2: '#f97316',
        eyeColor: lightEye,
        radius: 0.36,
        eyeSpread: 0.32,
        eyeWidth: 0.22,
        eyeHeight: 0.48,
        eyeRound: 1,
        faceOffsetY: 0.0,
        crossesEyes: true,
      };
    case 'doubao':
      return {
        shape: 'doubao-buddy',
        bodyColor: '#3b82f6',
        bodyColor2: '#38bdf8',
        secondaryColor: '#fed7aa',
        eyeColor: darkEye,
        radius: 0.35,
        eyeSpread: 0.36,
        eyeWidth: 0.24,
        eyeHeight: 0.56,
        eyeRound: 1,
        faceOffsetY: 0.06,
        crossesEyes: true,
      };
    case 'yuanbao':
      return {
        shape: 'yuanbao-spark',
        bodyColor: '#10b981',
        bodyColor2: '#06b6d4',
        secondaryColor: '#a7f3d0',
        eyeColor: lightEye,
        radius: 0.35,
        eyeSpread: 0.34,
        eyeWidth: 0.24,
        eyeHeight: 0.54,
        eyeRound: 1,
        faceOffsetY: 0.02,
        crossesEyes: true,
      };
    case 'hermes':
      return {
        shape: 'cloud-wing',
        bodyColor: light ? '#334155' : '#f1f5f9',
        secondaryColor: '#94a3b8',
        eyeColor: light ? lightEye : darkEye,
        radius: 0.34,
        eyeSpread: 0.38,
        eyeWidth: 0.24,
        eyeHeight: 0.58,
        eyeRound: 1,
        faceOffsetY: 0.14,
        crossesEyes: true,
      };
    case 'muse':
      return {
        shape: 'star-bloom',
        bodyColor: accentOverride || '#8b5cf6',
        bodyColor2: '#c084fc',
        eyeColor: lightEye,
        radius: 0.34,
        eyeSpread: 0.33,
        eyeWidth: 0.24,
        eyeHeight: 0.58,
        eyeRound: 1,
        faceOffsetY: 0.0,
        spinSpeed: 6,
        crossesEyes: true,
      };
    case 'goose':
      return {
        shape: 'kimi-star',
        bodyColor: accentOverride || '#14b8a6',
        secondaryColor: '#f59e0b',
        eyeColor: lightEye,
        radius: 0.33,
        eyeSpread: 0.34,
        eyeWidth: 0.24,
        eyeHeight: 0.56,
        eyeRound: 1,
        faceOffsetY: 0.04,
        crossesEyes: true,
      };
    default:
      return {
        shape: 'pill',
        bodyColor: accentOverride || '#64748b',
        eyeColor: lightEye,
        radius: 0.34,
        eyeSpread: 0.34,
        eyeWidth: 0.24,
        eyeHeight: 0.56,
        eyeRound: 1,
        faceOffsetY: 0.0,
        crossesEyes: true,
      };
  }
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, rad);
  } else {
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }
}

function createPolygonPath(
  cx: number,
  cy: number,
  radius: number,
  sides: number,
  rotDeg: number,
  cornerRound: number
): Path2D {
  const pts: Array<[number, number]> = [];
  const rot = (rotDeg * Math.PI) / 180;
  for (let i = 0; i < sides; i++) {
    const a = rot + (i * Math.PI * 2) / sides;
    pts.push([cx + Math.cos(a) * radius, cy + Math.sin(a) * radius]);
  }
  const p = new Path2D();
  for (let i = 0; i < sides; i++) {
    const prev = pts[(i - 1 + sides) % sides];
    const curr = pts[i];
    const next = pts[(i + 1) % sides];
    const v1x = prev[0] - curr[0];
    const v1y = prev[1] - curr[1];
    const v2x = next[0] - curr[0];
    const v2y = next[1] - curr[1];
    const l1 = Math.hypot(v1x, v1y) || 1;
    const l2 = Math.hypot(v2x, v2y) || 1;
    const d = Math.min(cornerRound * radius, l1 * 0.35, l2 * 0.35);
    const p1x = curr[0] + (v1x / l1) * d;
    const p1y = curr[1] + (v1y / l1) * d;
    const p2x = curr[0] + (v2x / l2) * d;
    const p2y = curr[1] + (v2y / l2) * d;
    if (i === 0) p.moveTo(p1x, p1y);
    else p.lineTo(p1x, p1y);
    p.quadraticCurveTo(curr[0], curr[1], p2x, p2y);
  }
  p.closePath();
  return p;
}

function createBloomPath(
  cx: number,
  cy: number,
  radius: number,
  lobes: number,
  amplitude: number,
  turnDeg: number
): Path2D {
  const p = new Path2D();
  const steps = 64;
  const rot = (turnDeg * Math.PI) / 180;
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    const r = radius * (1 + amplitude * Math.cos(lobes * (a - rot)));
    const x = cx + Math.cos(a) * r;
    const y = cy + Math.sin(a) * r;
    if (i === 0) p.moveTo(x, y);
    else p.lineTo(x, y);
  }
  p.closePath();
  return p;
}

function createCatPath(cx: number, cy: number, r: number): Path2D {
  const p = new Path2D();
  // Smooth rounded cat head with two crisp ears
  p.moveTo(cx - r * 0.86, cy + r * 0.05);
  p.quadraticCurveTo(cx - r * 0.92, cy - r * 0.55, cx - r * 0.72, cy - r * 1.04);
  p.quadraticCurveTo(cx - r * 0.45, cy - r * 0.96, cx - r * 0.28, cy - r * 0.74);
  p.quadraticCurveTo(cx, cy - r * 0.84, cx + r * 0.28, cy - r * 0.74);
  p.quadraticCurveTo(cx + r * 0.45, cy - r * 0.96, cx + r * 0.72, cy - r * 1.04);
  p.quadraticCurveTo(cx + r * 0.92, cy - r * 0.55, cx + r * 0.86, cy + r * 0.05);
  p.quadraticCurveTo(cx + r * 0.9, cy + r * 0.96, cx, cy + r * 0.96);
  p.quadraticCurveTo(cx - r * 0.9, cy + r * 0.96, cx - r * 0.86, cy + r * 0.05);
  p.closePath();
  return p;
}

function drawWhaleFin(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  rootX: number,
  rootY: number,
  angleDeg: number,
  length: number,
  baseR: number,
  tipR: number,
  color: string
): void {
  const a = (angleDeg * Math.PI) / 180;
  const ax = cx + rootX * r;
  const ay = cy + rootY * r;
  const bx = ax + Math.cos(a) * length * r;
  const by = ay + Math.sin(a) * length * r;
  const nx = -Math.sin(a);
  const ny = Math.cos(a);
  const br = baseR * r;
  const tr = tipR * r;

  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(ax + nx * br, ay + ny * br);
  ctx.quadraticCurveTo(
    (ax + bx) * 0.5 + nx * (br + tr) * 0.55,
    (ay + by) * 0.5 + ny * (br + tr) * 0.55,
    bx + nx * tr,
    by + ny * tr
  );
  ctx.arc(bx, by, tr, a + Math.PI / 2, a - Math.PI / 2, true);
  ctx.quadraticCurveTo(
    (ax + bx) * 0.5 - nx * (br + tr) * 0.55,
    (ay + by) * 0.5 - ny * (br + tr) * 0.55,
    ax - nx * br,
    ay - ny * br
  );
  ctx.closePath();
  ctx.fill();
}

function drawPixelSign(
  ctx: CanvasRenderingContext2D,
  sign: BotSignKind,
  side: number,
  light: boolean,
  litIndex: number,
  alpha = 1
): void {
  const rows = PIXEL_SIGNS[sign];
  const cell = Math.max(1.5, Math.round(side * 0.048));
  const w = 5 * cell;
  const left = Math.round(side * 0.67 - w * 0.25);
  const top = Math.max(1, Math.round(side * 0.03));

  ctx.save();
  ctx.globalAlpha = alpha;

  const paintSet = (isLit: boolean, grow: number, fill: string) => {
    ctx.fillStyle = fill;
    for (let y = 0; y < rows.length; y++) {
      const row = rows[y];
      for (let x = 0; x < row.length; x++) {
        if (row[x] !== '#') continue;
        const active = sign !== 'ellipsis' || x === litIndex * 2;
        if (active !== isLit) continue;
        ctx.fillRect(
          Math.round(left + x * cell - grow),
          Math.round(top + y * cell - grow),
          Math.round(cell + grow * 2),
          Math.round(cell + grow * 2)
        );
      }
    }
  };

  const halo = light ? 'rgba(255,255,255,0.88)' : 'rgba(13,13,18,0.78)';
  const fg =
    sign === 'exclamation' || sign === 'question'
      ? '#f59e0b'
      : sign === 'cross'
      ? '#f43f5e'
      : light
      ? '#111827'
      : '#f8fafc';

  paintSet(false, 1, halo);
  paintSet(true, 1, halo);
  ctx.globalAlpha = alpha * 0.35;
  paintSet(false, 0, fg);
  ctx.globalAlpha = alpha;
  paintSet(true, 0, fg);

  ctx.restore();
}

function drawStarSpinner(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  frame: number,
  color: string
): void {
  const shapes: Array<[number, number]> = [
    [0, 0.34],
    [4, 0.72],
    [4, 1.0],
    [6, 1.0],
    [8, 1.0],
    [8, 1.1],
  ];
  const idx = Math.max(0, Math.min(shapes.length - 1, frame));
  const [spokes, scale] = shapes[idx];
  ctx.save();
  ctx.translate(cx, cy);
  ctx.fillStyle = color;
  ctx.strokeStyle = color;
  if (spokes === 0) {
    const s = size * scale;
    ctx.fillRect(-s / 2, -s / 2, s, s);
  } else {
    ctx.lineWidth = Math.max(1.2, size * 0.24);
    ctx.lineCap = 'round';
    const len = size * 0.55 * scale;
    for (let i = 0; i < spokes; i++) {
      const a = -Math.PI / 2 + (i * Math.PI * 2) / spokes;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(Math.cos(a) * len, Math.sin(a) * len);
      ctx.stroke();
    }
  }
  ctx.restore();
}

export interface BotActorConfig {
  engineMode: SwarmEngineMode;
  status: FleetWorkerStatus;
  mood: AgentMood;
  accentColor?: string;
  isCoordinator?: boolean;
  hasSubagents?: boolean;
  sizePx: number;
  lookTarget?: { dx: number; dy: number } | null;
  transientMood?: AgentMood | null;
  transientUntilMs?: number;
}

type CutoutMotionKind =
  | 'tentacle-wave'
  | 'orbit-part'
  | 'ratchet-spin'
  | 'spin'
  | 'swim'
  | 'bounce';

interface CutoutSpriteMeta {
  id: string;
  motion: CutoutMotionKind;
  drawEyes: boolean;
  eyeY?: number;
  eyeSpread?: number;
  eyeColor?: string;
  eyeStyle?: 'pixar-dark' | 'pixar-gloss' | 'visor';
  scale?: number;
  monochromeDark?: boolean;
  partId?: string;
  partMotion?: 'orbit-star' | 'comet-dot';
}

const CUTOUT_SPRITE_META: Record<string, CutoutSpriteMeta> = {
  // Core & Flagship (asymmetric propulsion, detached star, ratchet-spin, swim)
  agy: { id: 'agy', motion: 'tentacle-wave', drawEyes: true, eyeY: -0.1, eyeSpread: 0.29, eyeStyle: 'pixar-dark', scale: 0.74 },
  antigravity: { id: 'agy', motion: 'tentacle-wave', drawEyes: true, eyeY: -0.1, eyeSpread: 0.29, eyeStyle: 'pixar-dark', scale: 0.74 },
  teleagent: {
    id: 'teleagent_body',
    partId: 'teleagent_star',
    partMotion: 'orbit-star',
    motion: 'orbit-part',
    drawEyes: true,
    eyeY: 0.02,
    eyeSpread: 0.28,
    eyeStyle: 'pixar-gloss',
    scale: 0.74,
  },
  'tele-agent': {
    id: 'teleagent_body',
    partId: 'teleagent_star',
    partMotion: 'orbit-star',
    motion: 'orbit-part',
    drawEyes: true,
    eyeY: 0.02,
    eyeSpread: 0.28,
    eyeStyle: 'pixar-gloss',
    scale: 0.74,
  },
  qwen: { id: 'qwen', motion: 'ratchet-spin', drawEyes: false, scale: 0.72 },
  qianwen: { id: 'qwen', motion: 'ratchet-spin', drawEyes: false, scale: 0.72 },
  tongyi: { id: 'qwen', motion: 'ratchet-spin', drawEyes: false, scale: 0.72 },
  qianfan: { id: 'qianfan', motion: 'ratchet-spin', drawEyes: false, scale: 0.72 },
  wenxin: { id: 'qianfan', motion: 'ratchet-spin', drawEyes: false, scale: 0.72 },
  bailian: { id: 'bailian', motion: 'ratchet-spin', drawEyes: false, scale: 0.72 },
  devin: { id: 'devin', motion: 'ratchet-spin', drawEyes: false, scale: 0.7 },
  gpt: { id: 'gpt', motion: 'spin', drawEyes: false, scale: 0.72, monochromeDark: true },
  chatgpt: { id: 'gpt', motion: 'spin', drawEyes: false, scale: 0.72, monochromeDark: true },
  openai: { id: 'gpt', motion: 'spin', drawEyes: false, scale: 0.72, monochromeDark: true },
  codex: { id: 'codex', motion: 'spin', drawEyes: false, scale: 0.72 },
  grok: { id: 'grok', motion: 'spin', drawEyes: false, scale: 0.72, monochromeDark: true },
  deepseek: { id: 'deepseek', motion: 'swim', drawEyes: false, scale: 0.74 },
  windsurf: { id: 'windsurf', motion: 'swim', drawEyes: false, scale: 0.72, monochromeDark: true },
  langchain: { id: 'langchain', motion: 'swim', drawEyes: false, scale: 0.72 },
  langgraph: { id: 'langchain', motion: 'swim', drawEyes: false, scale: 0.72 },
  coze: { id: 'coze', motion: 'tentacle-wave', drawEyes: false, scale: 0.74, monochromeDark: true },

  // Detached comet-dot Kimi
  kimi: {
    id: 'kimi_body',
    partId: 'kimi_star',
    partMotion: 'comet-dot',
    motion: 'orbit-part',
    drawEyes: false,
    scale: 0.72,
    monochromeDark: true,
  },

  // Smooth gradient / screen-window logos with blended unfolded Pixar eyes (0 eyes in idle!)
  gemini: { id: 'gemini', motion: 'bounce', drawEyes: true, eyeY: -0.02, eyeSpread: 0.21, eyeStyle: 'pixar-gloss', scale: 0.74 },
  'gemini-cli': { id: 'gemini', motion: 'bounce', drawEyes: true, eyeY: -0.02, eyeSpread: 0.21, eyeStyle: 'pixar-gloss', scale: 0.74 },
  lovable: { id: 'lovable', motion: 'bounce', drawEyes: true, eyeY: 0.03, eyeSpread: 0.22, eyeStyle: 'pixar-gloss', scale: 0.74 },
  opencode: { id: 'opencode', motion: 'bounce', drawEyes: true, eyeY: 0.02, eyeSpread: 0.19, eyeStyle: 'visor', eyeColor: '#38bdf8', scale: 0.72, monochromeDark: true },

  // Native-faced & crisp geometric logos (expressive Squash & Stretch + FX, ZERO duplicate eyes!)
  workbuddy: { id: 'workbuddy', motion: 'bounce', drawEyes: false, scale: 0.75 },
  'work-buddy': { id: 'workbuddy', motion: 'bounce', drawEyes: false, scale: 0.75 },
  codebuddy: { id: 'codebuddy', motion: 'bounce', drawEyes: false, scale: 0.75 },
  'code-buddy': { id: 'codebuddy', motion: 'bounce', drawEyes: false, scale: 0.75 },
  trae: { id: 'trae', motion: 'bounce', drawEyes: false, scale: 0.72 },
  'trae-cn': { id: 'trae', motion: 'bounce', drawEyes: false, scale: 0.72 },
  'trae-solo': { id: 'trae', motion: 'bounce', drawEyes: false, scale: 0.72 },
  doubao: { id: 'doubao', motion: 'bounce', drawEyes: false, scale: 0.75 },
  yuanbao: { id: 'yuanbao', motion: 'bounce', drawEyes: false, scale: 0.75 },
  copilot: { id: 'copilot', motion: 'bounce', drawEyes: false, scale: 0.75 },
  cursor: { id: 'cursor', motion: 'bounce', drawEyes: false, scale: 0.72, monochromeDark: true },
  qoder: { id: 'qoder', motion: 'bounce', drawEyes: false, scale: 0.72 },
  zcode: { id: 'zcode', motion: 'bounce', drawEyes: false, scale: 0.7 },
  'z-code': { id: 'zcode', motion: 'bounce', drawEyes: false, scale: 0.7 },
  minimax: { id: 'minimax', motion: 'bounce', drawEyes: false, scale: 0.74 },
  openclaw: { id: 'openclaw', motion: 'bounce', drawEyes: false, scale: 0.75 },
  aionclaw: { id: 'openclaw', motion: 'bounce', drawEyes: false, scale: 0.75 },
  goose: { id: 'goose', motion: 'bounce', drawEyes: false, scale: 0.72 },
  cline: { id: 'cline', motion: 'bounce', drawEyes: false, scale: 0.72 },
  'cline-cli': { id: 'cline', motion: 'bounce', drawEyes: false, scale: 0.72 },
  hermes: { id: 'hermes', motion: 'bounce', drawEyes: false, scale: 0.75, monochromeDark: true },
  pi: { id: 'pi', motion: 'bounce', drawEyes: false, scale: 0.7 },
  kilocode: { id: 'kilocode', motion: 'bounce', drawEyes: false, scale: 0.7, monochromeDark: true },
  'kilo-code': { id: 'kilocode', motion: 'bounce', drawEyes: false, scale: 0.7, monochromeDark: true },
  glm: { id: 'glm', motion: 'bounce', drawEyes: false, scale: 0.7 },
  zhipu: { id: 'glm', motion: 'bounce', drawEyes: false, scale: 0.7 },
  'roo-code': { id: 'roo-code', motion: 'bounce', drawEyes: false, scale: 0.74, monochromeDark: true },
  roocode: { id: 'roo-code', motion: 'bounce', drawEyes: false, scale: 0.74, monochromeDark: true },
  ollama: { id: 'ollama', motion: 'bounce', drawEyes: false, scale: 0.75, monochromeDark: true },
  aider: { id: 'aider', motion: 'bounce', drawEyes: false, scale: 0.72 },
  muse: { id: 'muse', motion: 'bounce', drawEyes: false, scale: 0.72, monochromeDark: true },
  manus: { id: 'manus', motion: 'bounce', drawEyes: false, scale: 0.75, monochromeDark: true },
  dify: { id: 'dify', motion: 'bounce', drawEyes: false, scale: 0.7 },
  n8n: { id: 'n8n', motion: 'bounce', drawEyes: false, scale: 0.74 },
  v0: { id: 'v0', motion: 'bounce', drawEyes: false, scale: 0.7, monochromeDark: true },
  bolt: { id: 'bolt', motion: 'bounce', drawEyes: false, scale: 0.72 },
  'bolt.new': { id: 'bolt', motion: 'bounce', drawEyes: false, scale: 0.72 },
  replit: { id: 'replit', motion: 'bounce', drawEyes: false, scale: 0.7 },
  crewai: { id: 'crewai', motion: 'bounce', drawEyes: false, scale: 0.72 },
};

interface CutoutCacheEntry {
  img: HTMLImageElement;
  ready: boolean;
  failed: boolean;
  lightTintCanvas?: HTMLCanvasElement | null;
}

const cutoutImageCache = new Map<string, CutoutCacheEntry>();

function buildDarkModeTintedCanvas(img: HTMLImageElement): HTMLCanvasElement | null {
  if (typeof document === 'undefined' || !img.naturalWidth || !img.naturalHeight) return null;
  const c = document.createElement('canvas');
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const g = c.getContext('2d');
  if (!g) return null;
  g.drawImage(img, 0, 0);
  g.globalCompositeOperation = 'source-in';
  g.fillStyle = '#f1f5f9';
  g.fillRect(0, 0, c.width, c.height);
  g.globalCompositeOperation = 'source-over';
  return c;
}

let onCutoutReadyHook: (() => void) | null = null;

function getCutoutDrawable(
  id: string,
  invertForDark = false
): HTMLImageElement | HTMLCanvasElement | null {
  if (typeof Image === 'undefined') return null;
  let entry = cutoutImageCache.get(id);
  if (!entry) {
    const img = new Image();
    img.decoding = 'async';
    entry = { img, ready: false, failed: false, lightTintCanvas: undefined };
    img.onload = () => {
      if (entry) entry.ready = img.naturalWidth > 0;
      onCutoutReadyHook?.();
    };
    img.onerror = () => {
      if (entry) entry.failed = true;
    };
    img.src = `./assets/agent-logos/${id}.png`;
    cutoutImageCache.set(id, entry);
  }
  if (!entry.ready || entry.failed) return null;
  if (invertForDark) {
    if (entry.lightTintCanvas === undefined) {
      entry.lightTintCanvas = buildDarkModeTintedCanvas(entry.img);
    }
    return entry.lightTintCanvas || entry.img;
  }
  return entry.img;
}

function drawableDims(src: HTMLImageElement | HTMLCanvasElement): { w: number; h: number } {
  if (src instanceof HTMLImageElement) {
    return { w: src.naturalWidth, h: src.naturalHeight };
  }
  return { w: src.width, h: src.height };
}

/**
 * Pixar-grade asymmetric propulsion-glide deformation (28 horizontal slices):
 * Fast 0.28s inward thrust kick -> slow 0.96s graceful zero-G glide with trailing leg wave.
 */
function drawSlicedWaveSprite(
  ctx: CanvasRenderingContext2D,
  src: HTMLImageElement | HTMLCanvasElement,
  cx: number,
  cy: number,
  drawSize: number,
  now: number,
  seed: number,
  mood: AgentMood,
  reducedMotion: boolean,
  inBurst: boolean
): void {
  const slices = drawSize >= 56 ? 20 : drawSize >= 36 ? 12 : 8;
  const { w: sw, h: sh } = drawableDims(src);
  const srcStep = sh / slices;
  const dstStep = drawSize / slices;
  const topY = cy - drawSize / 2;
  const leftX = cx - drawSize / 2;

  // Asymmetric cycle: fast 0.24 propulsion contraction -> slow 0.76 float spread
  const cyclePeriod =
    mood === 'working'
      ? inBurst
        ? 0.92
        : 1.55
      : mood === 'sending' || mood === 'critiquing'
      ? 0.85
      : mood === 'needs_you'
      ? 1.05
      : mood === 'dozing'
      ? 3.2
      : mood === 'thinking'
      ? 2.1
      : 1.85;
  const cycleU = ((now + seed * 5.3) % cyclePeriod) / cyclePeriod;
  // Propulsion pulse: rapid contraction in [0..0.24], gentle spring expansion in [0.24..1.0]
  const propulsion =
    cycleU < 0.24
      ? -Math.sin((cycleU / 0.24) * Math.PI)
      : Math.sin(((cycleU - 0.24) / 0.76) * Math.PI) * 0.58;

  const freq =
    mood === 'working'
      ? inBurst
        ? 8.8
        : 4.4
      : mood === 'needs_you'
      ? 6.6
      : mood === 'critiquing'
      ? 9.2
      : mood === 'thinking'
      ? 3.6
      : mood === 'dozing'
      ? 1.8
      : mood === 'failed'
      ? 14.5
      : 2.8;
  const baseAmp = reducedMotion
    ? 0
    : mood === 'working'
    ? drawSize * (inBurst ? 0.19 : 0.095)
    : mood === 'done' || mood === 'synthesizing'
    ? drawSize * 0.14
    : mood === 'needs_you' || mood === 'sending' || mood === 'critiquing'
    ? drawSize * 0.16
    : mood === 'dozing'
    ? drawSize * 0.035
    : mood === 'failed'
    ? drawSize * 0.075
    : drawSize * 0.085;

  for (let i = 0; i < slices; i += 1) {
    const yNorm = i / (slices - 1);
    const flex = yNorm < 0.26 ? 0 : Math.pow((yNorm - 0.26) / 0.74, 1.35);
    // Delayed trailing phase wave down the tentacles (clearly visible living whip!)
    const waveX = Math.sin(now * freq + seed * 6.2 - yNorm * 5.2) * baseAmp * flex;
    const thrustScale = reducedMotion
      ? 1
      : mood === 'working' || mood === 'sending'
      ? 1 + (inBurst ? 0.28 : 0.12) * propulsion * flex
      : mood === 'done' || mood === 'synthesizing'
      ? 1 + 0.22 * flex
      : mood === 'failed'
      ? 1 - 0.2 * flex
      : mood === 'dozing'
      ? 1 + 0.06 * propulsion * flex
      : 1 + 0.12 * propulsion * flex;

    const sliceW = drawSize * thrustScale;
    const dx = leftX + (drawSize - sliceW) / 2 + waveX;
    const dy = topY + i * dstStep;
    ctx.drawImage(
      src,
      0,
      i * srcStep,
      sw,
      srcStep + 1.0,
      dx,
      dy,
      sliceW,
      dstStep + 1.0
    );
  }
}

function drawSlicedSwimSprite(
  ctx: CanvasRenderingContext2D,
  src: HTMLImageElement | HTMLCanvasElement,
  cx: number,
  cy: number,
  drawSize: number,
  now: number,
  seed: number,
  mood: AgentMood,
  reducedMotion: boolean,
  inBurst: boolean
): void {
  const slices = drawSize >= 56 ? 16 : drawSize >= 36 ? 10 : 6;
  const { w: sw, h: sh } = drawableDims(src);
  const srcStep = sw / slices;
  const dstStep = drawSize / slices;
  const leftX = cx - drawSize / 2;
  const topY = cy - drawSize / 2;
  const freq =
    mood === 'working'
      ? inBurst
        ? 9.8
        : 4.8
      : mood === 'dozing'
      ? 2.0
      : mood === 'critiquing' || mood === 'sending'
      ? 8.8
      : 3.6;
  const amp = reducedMotion
    ? 0
    : mood === 'working'
    ? drawSize * (inBurst ? 0.13 : 0.065)
    : mood === 'done'
    ? drawSize * 0.1
    : mood === 'dozing'
    ? drawSize * 0.025
    : drawSize * 0.055;

  for (let i = 0; i < slices; i += 1) {
    const xNorm = i / (slices - 1);
    const tailFlex = Math.pow(xNorm, 1.35);
    const dy = Math.sin(now * freq + seed * 5 - xNorm * 4.8) * amp * tailFlex;
    ctx.drawImage(
      src,
      i * srcStep,
      0,
      srcStep + 0.6,
      sh,
      leftX + i * dstStep,
      topY + dy,
      dstStep + 0.7,
      drawSize
    );
  }
}

/**
 * 60-degree stepped elastic ratchet rotation (snappy easeOutBack 60° turn -> crisp settle hold).
 */
function computeRatchetAngleRad(now: number, seed: number, mood: AgentMood, reducedMotion: boolean): number {
  if (reducedMotion || mood === 'dozing') return 0;
  const stepPeriod =
    mood === 'working' || mood === 'critiquing' || mood === 'synthesizing'
      ? 0.85
      : mood === 'done'
      ? 0.62
      : mood === 'thinking'
      ? 1.45
      : 2.4;
  const t = (now + seed * 9.1) / stepPeriod;
  const stepIdx = Math.floor(t);
  const frac = t - stepIdx;
  const turnFrac = frac < 0.56 ? easeOutBack(frac / 0.56) : 1;
  return ((stepIdx + turnFrac) * Math.PI) / 3;
}

/**
 * Ground Contact Shadow dynamically coupled to sprite altitude (offY) & horizontal squash (scaleX).
 */
function drawContactShadow(
  ctx: CanvasRenderingContext2D,
  cx: number,
  baseY: number,
  sizePx: number,
  offY: number,
  scaleX: number,
  light: boolean
): void {
  // Zero-allocation 2-layer soft contact shadow (no per-frame createRadialGradient!)
  const altitude = Math.max(-0.08, Math.min(0.28, -offY));
  const rx = Math.max(4, sizePx * 0.27 * scaleX * (1 - altitude * 1.45));
  const ry = Math.max(1.8, sizePx * 0.068 * (1 - altitude * 1.25));
  const alpha = Math.max(0.04, (light ? 0.14 : 0.3) * (1 - altitude * 2.1));

  ctx.save();
  ctx.fillStyle = light ? '#0f172a' : '#020617';
  ctx.globalAlpha = alpha * 0.42;
  ctx.beginPath();
  ctx.ellipse(cx, baseY, rx, ry, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = alpha * 0.72;
  ctx.beginPath();
  ctx.ellipse(cx, baseY, rx * 0.62, ry * 0.62, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

class BotActor {
  readonly canvas: HTMLCanvasElement;
  readonly ctx: CanvasRenderingContext2D | null;
  config: BotActorConfig;

  hovered = false;
  inViewport = true;
  observed = false;
  mountedAt = 0;
  detachedAt = 0;
  lastRenderAt = 0;
  private bleedPx = 0;
  private stagePx = 0;
  private screenCenterX = 0;
  private screenCenterY = 0;
  private rectMeasuredAt = -10;
  private cachedSpecies: BotSpeciesSpec | null = null;
  private cachedSpeciesLight: boolean | null = null;
  private readonly seed: number;
  private moodSince = 0;
  private greetAt = -10;
  private pokeAt = -10;
  private pokeSpin = false;
  private lastPokeClickAt = -10;
  private nextBlink = 0;
  private blinkStarts: number[] = [];
  private nextAct = 0;
  private act: {
    kind: MicroActKind;
    start: number;
    length: number;
    side: number;
    gazeX: number;
    gazeY: number;
  } | null = null;

  // Smoothed face state
  private lookX = 0;
  private lookY = 0;
  private eyeOpen = 1;
  private eyeWide = 1;
  private eyeHappy = 0;
  private eyeCrossed = 0;
  private eyeLean = 0;
  private eyePresence = 0;
  private turnDeg = 0;
  private lastTime = 0;

  constructor(canvas: HTMLCanvasElement, config: BotActorConfig) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.config = config;

    // Deterministic-ish phase offset per bot so a whole fleet doesn't blink in eerie unison
    let h = 2166136261;
    const key = `${config.engineMode}:${Math.random().toString(36).slice(2, 7)}`;
    for (let i = 0; i < key.length; i++) {
      h ^= key.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    this.seed = Math.abs(h % 10000) / 10000;
    const now = performance.now() / 1000;
    this.mountedAt = performance.now();
    this.moodSince = now;
    this.nextBlink = now + 1.4 + this.seed * 3.2;
    this.nextAct = now + 1.1 + this.seed * 2.4;

    this.resizeCanvas(config.sizePx);
  }

  resizeCanvas(sizePx: number): void {
    // Balanced transparent bleed zone: plenty of room for jumps/confetti while keeping WKWebView IOSurface VRAM slim!
    const bleed = sizePx >= 36 ? Math.min(22, Math.round(sizePx * 0.3)) : 5;
    const stagePx = sizePx + bleed * 2;
    const maxDpr = sizePx >= 72 ? 1.5 : sizePx <= 34 ? 1.5 : 2;
    const dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
    const px = Math.round(stagePx * dpr);
    this.bleedPx = bleed;
    this.stagePx = stagePx;
    if (this.canvas.width !== px || this.canvas.height !== px) {
      this.canvas.width = px;
      this.canvas.height = px;
    }
    this.canvas.style.width = `${stagePx}px`;
    this.canvas.style.height = `${stagePx}px`;
    this.canvas.style.left = `${-bleed}px`;
    this.canvas.style.top = `${-bleed}px`;
  }

  dispose(): void {
    // Release WebKit IOSurface VRAM immediately when detached from DOM
    if (this.canvas.width !== 0 || this.canvas.height !== 0) {
      this.canvas.width = 0;
      this.canvas.height = 0;
    }
  }

  updateConfig(next: BotActorConfig): void {
    if (next.mood !== this.config.mood) {
      this.moodSince = performance.now() / 1000;
      this.act = null;
    }
    if (
      next.engineMode !== this.config.engineMode ||
      next.accentColor !== this.config.accentColor
    ) {
      this.cachedSpecies = null;
    }
    this.config = next;
    this.resizeCanvas(next.sizePx);
  }

  private getSpecies(light: boolean): BotSpeciesSpec {
    if (!this.cachedSpecies || this.cachedSpeciesLight !== light) {
      this.cachedSpecies = resolveSpecies(this.config.engineMode, this.config.accentColor);
      this.cachedSpeciesLight = light;
    }
    return this.cachedSpecies;
  }

  getTargetIntervalSec(visibleCount: number): number {
    if (this.hovered || performance.now() / 1000 - this.pokeAt < 0.85) return 0.024;
    if (this.config.sizePx <= 32) {
      if (visibleCount > 16) {
        return this.config.mood === 'working' || this.config.mood === 'needs_you' ? 0.12 : 0.45;
      }
      return this.config.mood === 'working' || this.config.mood === 'needs_you' ? 0.055 : 0.09;
    }
    if (visibleCount > 18) {
      return this.config.mood === 'working' || this.config.mood === 'thinking' || this.config.mood === 'needs_you'
        ? 0.066
        : 0.4;
    }
    if (visibleCount > 10) return 0.042;
    if (this.config.mood === 'idle' || this.config.mood === 'dozing' || this.config.mood === 'queued') {
      return 0.032;
    }
    return 0.016;
  }

  setHovered(h: boolean): void {
    if (h && !this.hovered) {
      this.greetAt = performance.now() / 1000;
    }
    this.hovered = h;
  }

  poke(forceSpin = false): void {
    const now = performance.now() / 1000;
    const rapidDouble = now - this.lastPokeClickAt < 0.55;
    this.lastPokeClickAt = now;
    this.pokeAt = now;
    this.pokeSpin = forceSpin || rapidDouble;
  }

  private pickAct(now: number, species: BotSpeciesSpec): void {
    const mood = this.config.mood;
    const pool: MicroActKind[] = species.limbed
      ? this.hovered
        ? ['wave', 'hop', 'smile', 'widen', 'scuttle']
        : mood === 'working'
        ? ['scuttle', 'hop', 'glance', 'squint', 'widen']
        : ['glance', 'double-blink', 'stretch', 'hop', 'wave']
      : this.hovered
      ? ['smile', 'widen', 'tilt', 'hop', 'wiggle']
      : ['glance', 'double-blink', 'squint', 'widen', 'tilt', 'stretch', 'wiggle', 'smile'];

    const kind = pool[Math.floor(Math.random() * pool.length)];
    const lengths: Record<MicroActKind, number> = {
      glance: 1.3,
      'double-blink': 0.5,
      squint: 1.1,
      widen: 0.9,
      smile: 1.1,
      tilt: 1.1,
      stretch: 0.65,
      wiggle: 0.65,
      wave: 1.25,
      hop: 0.72,
      scuttle: 1.05,
    };
    const angle = Math.random() * Math.PI * 2;
    this.act = {
      kind,
      start: now,
      length: lengths[kind],
      side: Math.random() < 0.5 ? -1 : 1,
      gazeX: Math.cos(angle) * 0.75,
      gazeY: Math.sin(angle) * 0.5,
    };
    if (kind === 'double-blink') {
      this.blinkStarts = [now, now + 0.22];
    }
    this.nextAct = now + lengths[kind] + 1.4 + Math.random() * 2.6;
  }

  render(
    now: number,
    nowMs: number,
    cursorX: number | null,
    cursorY: number | null,
    cursorMovedAt: number,
    light: boolean,
    reducedMotion: boolean
  ): void {
    const ctx = this.ctx;
    if (!ctx) return;

    const dt = this.lastTime > 0 ? Math.min(0.08, Math.max(0.001, now - this.lastTime)) : 0.016;
    this.lastTime = now;
    this.lastRenderAt = now;

    const sizePx = this.config.sizePx;
    if (this.canvas.width === 0 || this.canvas.height === 0) {
      this.resizeCanvas(sizePx);
    }
    const stagePx = this.stagePx || sizePx;
    const bleedPx = this.bleedPx || 0;
    const dpr = Math.max(1, this.canvas.width / Math.max(1, stagePx));
    const species = this.getSpecies(light);
    const mood: AgentMood =
      this.config.transientMood &&
      this.config.transientUntilMs &&
      nowMs < this.config.transientUntilMs
        ? this.config.transientMood
        : this.config.mood;
    const age = Math.max(0, now - this.moodSince);

    // Compute normalized cursor aim [-1..1] using cached screen rect (NEVER forces 60fps layout reflow!)
    let aimX = 0;
    let aimY = 0;
    if (cursorX !== null && cursorY !== null && sizePx >= 36) {
      if (this.rectMeasuredAt < 0 || (cursorMovedAt > this.rectMeasuredAt && now - this.rectMeasuredAt > 0.4)) {
        const rect = this.canvas.getBoundingClientRect();
        this.screenCenterX = rect.left + rect.width / 2;
        this.screenCenterY = rect.top + rect.height / 2;
        this.rectMeasuredAt = now;
      }
      if (this.screenCenterX > 0 || this.screenCenterY > 0) {
        const dx = cursorX - this.screenCenterX;
        const dy = cursorY - this.screenCenterY;
        const dist = Math.hypot(dx, dy);
        if (dist < 420) {
          const weight = 1 - Math.max(0, (dist - 120) / 300);
          aimX = Math.max(-1, Math.min(1, dx / 130)) * weight;
          aimY = Math.max(-1, Math.min(1, dy / 130)) * weight;
        }
      }
    }

    // Expire or pick random micro-act
    if (this.act && now - this.act.start >= this.act.length) {
      this.act = null;
    }
    const allowsActs =
      !reducedMotion &&
      (mood === 'working' || mood === 'monitoring' || mood === 'idle' || mood === 'queued' || this.hovered);
    if (allowsActs && !this.act && now >= this.nextAct) {
      this.pickAct(now, species);
    }

    const actProgress = this.act ? (now - this.act.start) / this.act.length : 0;
    const actSwell = this.act
      ? easeInOut(Math.min(1, Math.min(actProgress / 0.24, (1 - actProgress) / 0.24)))
      : 0;

    // 1. Target Facial Expressions (Full 12-State Life Machine + Peer Gaze + Poke)
    let tLookX = aimX;
    let tLookY = aimY;
    const peerTarget = this.config.lookTarget;
    if (peerTarget && !this.hovered && Math.hypot(aimX, aimY) < 0.25) {
      tLookX = Math.max(-1, Math.min(1, peerTarget.dx));
      tLookY = Math.max(-1, Math.min(1, peerTarget.dy));
    }

    let tOpen = 1;
    let tWide = 1;
    let tHappy = 0;
    let tCrossed = 0;
    let tLean = tLookX * 0.25;
    let blinkRange: [number, number] | null = [2.6, 5.6];

    const pokeElapsed = now - this.pokeAt;
    const pokeActive = pokeElapsed >= 0 && pokeElapsed < (this.pokeSpin ? 0.72 : 0.48);
    const dozing = !this.hovered && !pokeActive && (mood === 'dozing' || (mood === 'idle' && age > 28));

    // Minimalist in idle/dozing/queued: eyes stay hidden (0) until hover, poke, or active state!
    const eyesWanted =
      this.hovered ||
      pokeActive ||
      (mood !== 'idle' && mood !== 'dozing' && mood !== 'queued');
    const tEyePresence = eyesWanted ? 1 : 0;

    if (pokeActive) {
      tHappy = 1;
      tWide = 1.18;
      blinkRange = null;
    } else if (mood === 'needs_you') {
      tWide = 1.26;
      blinkRange = [3.6, 6.2];
    } else if (mood === 'done') {
      // Always stay joyfully smiling (^ ^) in done state!
      tHappy = 1;
      blinkRange = null;
    } else if (mood === 'failed') {
      if (species.crossesEyes) tCrossed = 1;
      else tOpen = 0.42;
      tLookY = 0.35;
      blinkRange = null;
    } else if (mood === 'thinking' && !this.hovered) {
      const ponderSide = Math.floor((now + this.seed * 5) / 2.5) % 2 === 0 ? 1 : -1;
      tLookX = 0.45 * ponderSide;
      tLookY = -0.68;
      blinkRange = [2.2, 4.4];
    } else if (mood === 'blocked') {
      tOpen = 0.48;
      if (!peerTarget) {
        tLookX = Math.sin(now * 1.9 + this.seed * 4) * 0.55;
        tLookY = 0.14;
      }
      blinkRange = [3.4, 6.4];
    } else if (mood === 'monitoring' && !this.hovered) {
      // Calm radar sweep gaze left <-> right
      tLookX = Math.sin(now * 1.45 + this.seed * 5) * 0.72;
      tLookY = -0.08;
      blinkRange = [3.6, 6.8];
    } else if (mood === 'critiquing') {
      // Narrowed razor-sharp focus gaze
      tOpen = 0.68;
      if (!peerTarget && !this.hovered) {
        tLookX = Math.sin(now * 2.8 + this.seed * 4) * 0.48;
      }
      blinkRange = [3.2, 5.5];
    } else if (mood === 'sending') {
      if (!peerTarget && !this.hovered) {
        tLookX = 0.65;
        tLookY = -0.18;
      }
      tWide = 1.1;
    } else if (mood === 'receiving') {
      tWide = 1.16;
      if (age < 0.7) tHappy = 0.65;
    } else if (mood === 'synthesizing') {
      tWide = 1.12;
      tLookY = -0.32;
      blinkRange = [3.4, 6.2];
    } else if (dozing) {
      tOpen = 0.08;
      blinkRange = null;
    } else if (this.act) {
      if (this.act.kind === 'glance') {
        tLookX += (this.act.gazeX - tLookX) * actSwell;
        tLookY += (this.act.gazeY - tLookY) * actSwell;
      } else if (this.act.kind === 'squint') {
        tOpen = 1 - 0.55 * actSwell;
      } else if (this.act.kind === 'widen' || this.act.kind === 'hop') {
        tWide = 1 + 0.22 * actSwell;
      } else if (this.act.kind === 'smile') {
        tHappy = actSwell > 0.35 ? 1 : 0;
      }
    }

    // Natural blinking
    if (blinkRange && !reducedMotion) {
      if (now >= this.nextBlink) {
        this.blinkStarts = [now];
        this.nextBlink = now + blinkRange[0] + Math.random() * (blinkRange[1] - blinkRange[0]);
      }
    }
    let lid = tOpen;
    for (const bStart of this.blinkStarts) {
      const u = (now - bStart) / 0.16;
      if (u >= 0 && u < 1) {
        lid *= 1 - Math.sin(Math.PI * u);
      }
    }

    // Smooth interpolation (frame-rate independent exponential damping)
    const headEase = 1 - Math.exp(-dt * 11);
    const eyeEase = 1 - Math.exp(-dt * 18);
    const lidEase = 1 - Math.exp(-dt * 48);
    // 0.18s smooth unfold fade-in (rate ~15), 0.24s gentle fold-out (rate ~11)
    const presenceEase = 1 - Math.exp(-dt * (tEyePresence > this.eyePresence ? 15 : 11));
    this.lookX += (tLookX - this.lookX) * headEase;
    this.lookY += (tLookY - this.lookY) * headEase;
    this.eyeWide += (tWide - this.eyeWide) * eyeEase;
    this.eyeHappy += (tHappy - this.eyeHappy) * eyeEase;
    this.eyeCrossed += (tCrossed - this.eyeCrossed) * eyeEase;
    this.eyeLean += (tLean - this.eyeLean) * eyeEase;
    this.eyeOpen += (lid - this.eyeOpen) * lidEase;
    this.eyePresence += (tEyePresence - this.eyePresence) * presenceEase;

    // 2. Body Pose Choreography (Full 12-State Disney Squash & Stretch + Asymmetric Rhythm)
    let offX = 0;
    let offY = 0;
    let rotDeg = 0;
    let scaleX = 1;
    let scaleY = 1;

    // 3-beat working burst: 2.2s focused sprint + 0.65s crisp micro-check pause
    const burstCycle = (now + this.seed * 4.7) % 2.85;
    const inWorkBurst = burstCycle < 2.2;
    const beatTick = Math.floor((now + this.seed * 4) / 0.125);

    if (!reducedMotion) {
      if (mood === 'needs_you') {
        // Eager continuous bounce-and-wave asking for attention!
        const cyc = (now + this.seed * 3.1) % 1.45;
        if (cyc < 0.56) {
          const u = cyc / 0.56;
          const arc = Math.sin(Math.PI * u);
          offY -= 0.16 * arc;
          scaleY *= 1 + 0.14 * arc;
          scaleX *= 1 - 0.1 * arc;
          rotDeg += 14 * Math.sin(u * Math.PI * 2);
        } else if (cyc < 0.8) {
          const u = (cyc - 0.56) / 0.24;
          const sq = Math.sin(Math.PI * u);
          scaleX *= 1 + 0.13 * sq;
          scaleY *= 1 - 0.11 * sq;
          offY += 0.03 * sq;
        }
      } else if (mood === 'done') {
        // Lively recurring Disney victory hop every 2.0s!
        const loopAge = (now + this.seed * 4.3) % 2.0;
        if (loopAge < 0.16) {
          const u = loopAge / 0.16;
          scaleX *= 1 + 0.16 * u;
          scaleY *= 1 - 0.15 * u;
          offY += 0.045 * u;
        } else if (loopAge < 0.54) {
          const u = (loopAge - 0.16) / 0.38;
          const arc = Math.sin(Math.PI * u);
          offY -= 0.19 * arc;
          scaleY *= 1 + 0.16 * arc;
          scaleX *= 1 - 0.09 * arc;
          rotDeg += 8 * Math.sin(u * Math.PI * 2);
        } else if (loopAge < 0.78) {
          const u = (loopAge - 0.54) / 0.24;
          const sq = Math.sin(Math.PI * u);
          scaleX *= 1 + 0.14 * sq;
          scaleY *= 1 - 0.12 * sq;
          offY += 0.035 * sq;
        } else {
          const breath = Math.sin(((now + this.seed * 3) * Math.PI * 2) / 2.2);
          scaleX *= 1 + 0.05 * breath;
          scaleY *= 1 - 0.05 * breath;
        }
      } else if (mood === 'failed') {
        // Dramatic shock jitter -> 16° dizzy slant!
        const shockPhase = (now + this.seed * 2.7) % 2.4;
        if (shockPhase < 0.34) {
          offX += 0.075 * Math.sin(Math.PI * 16 * shockPhase) * (1 - shockPhase / 0.34);
        }
        rotDeg += 16 + Math.sin(now * 3.1) * 3.5;
        offY += 0.05;
        scaleY *= 0.92;
        scaleX *= 1.08;
      } else if (mood === 'thinking') {
        // Ponderous lean-back & contemplative float
        const breath = Math.sin(((now + this.seed * 3) * Math.PI * 2) / 2.4);
        scaleX *= 1 + 0.055 * breath;
        scaleY *= 1 - 0.055 * breath;
        offY -= 0.045 + 0.025 * Math.sin(now * 2.3 + this.seed * 4);
        rotDeg += -11 + 7 * Math.max(-1, Math.min(1, this.lookX / 0.45));
      } else if (mood === 'working') {
        // Unmistakable high-energy 3-beat working squash-stretch & propulsion!
        const breath = Math.sin(((now + this.seed * 3) * Math.PI * 2) / (inWorkBurst ? 0.95 : 2.0));
        scaleX *= 1 + (inWorkBurst ? 0.095 : 0.045) * breath;
        scaleY *= 1 - (inWorkBurst ? 0.095 : 0.045) * breath;
        if (inWorkBurst) {
          const kickU = ((now + this.seed * 5.3) % 0.92) / 0.92;
          const lift = kickU < 0.34 ? Math.sin((kickU / 0.34) * Math.PI) : 0;
          offY -= 0.11 * lift + 0.03;
          rotDeg += Math.sin(now * 6.5 + this.seed * 4) * 7.5;
        } else {
          offY -= 0.025;
          rotDeg += Math.sin(now * 3.8) * 6;
        }
      } else if (mood === 'blocked') {
        // Anxious left-right shuffle & tense squash
        offX += Math.sin(now * 3.6 + this.seed * 5) * 0.065;
        const breath = Math.sin(now * 4.2);
        scaleX *= 1 + 0.055 * breath;
        scaleY *= 1 - 0.055 * breath;
        rotDeg += Math.sin(now * 3.6 + this.seed * 5) * 5;
      } else if (mood === 'sending') {
        // Expressive wind-up -> forward lunge throw!
        const cyc = (now + this.seed * 2) % 1.35;
        if (cyc < 0.28) {
          const u = cyc / 0.28;
          rotDeg -= 16 * u;
          offX -= 0.065 * u;
          scaleX *= 1 - 0.08 * u;
          scaleY *= 1 + 0.09 * u;
        } else if (cyc < 0.64) {
          const u = (cyc - 0.28) / 0.36;
          const surge = Math.sin(Math.PI * u);
          rotDeg += 18 * surge;
          offX += 0.12 * surge;
          offY -= 0.065 * surge;
          scaleX *= 1 + 0.13 * surge;
          scaleY *= 1 - 0.08 * surge;
        }
      } else if (mood === 'receiving') {
        // Juicy catch impact squash -> joyful rebound nod!
        const cyc = (now + this.seed * 2) % 1.35;
        if (cyc < 0.26) {
          const u = cyc / 0.26;
          const sq = Math.sin(Math.PI * u);
          scaleX *= 1 + 0.18 * sq;
          scaleY *= 1 - 0.17 * sq;
          offY += 0.065 * sq;
          rotDeg -= 9 * sq;
        } else if (cyc < 0.64) {
          const u = (cyc - 0.26) / 0.38;
          const reb = Math.sin(Math.PI * u);
          offY -= 0.11 * reb;
          scaleY *= 1 + 0.12 * reb;
          scaleX *= 1 - 0.06 * reb;
          rotDeg += 8 * reb;
        }
      } else if (mood === 'critiquing') {
        // Sharp analytical forward-lean double jab
        const jab = Math.max(0, Math.sin(now * 7.2 + this.seed * 3));
        rotDeg += 11 + jab * 7;
        offX += 0.055 * jab;
        offY -= 0.045 * jab;
        scaleX *= 1 + 0.07 * jab;
        scaleY *= 1 - 0.04 * jab;
      } else if (mood === 'monitoring') {
        // Calm elevated orbital hover + radar body pan
        offY -= 0.065 + Math.sin(now * 2.1 + this.seed * 5) * 0.04;
        rotDeg += Math.sin(now * 1.6 + this.seed * 5) * 8;
      } else if (mood === 'synthesizing') {
        // Majestic high levitation with harmonic radiant pulse
        offY -= 0.12 + Math.sin(now * 3.4 + this.seed * 4) * 0.035;
        const pulse = 1 + 0.075 * Math.sin(now * 5.2);
        scaleX *= pulse;
        scaleY *= pulse;
      } else if (dozing) {
        // Heavy slumped sleepy slow breath
        const breath = Math.sin(((now + this.seed * 3) * Math.PI * 2) / 4.2);
        scaleX *= 1.06 + 0.065 * breath;
        scaleY *= 0.88 - 0.065 * breath;
        offY += 0.075 + 0.02 * breath;
        rotDeg -= 11;
      } else {
        // Minimalist idle / queued: graceful zero-G living breath
        const breath = Math.sin(((now + this.seed * 3) * Math.PI * 2) / 2.8);
        scaleX *= 1 + 0.048 * breath;
        scaleY *= 1 - 0.048 * breath;
        offY -= 0.035 * Math.sin(now * 2.0 + this.seed * 5);
      }

      // Hover friendly greeting hop (also instant startled wake-up hop if dozing!)
      const greetElapsed = now - this.greetAt;
      if (greetElapsed >= 0 && greetElapsed < 0.34) {
        const u = greetElapsed / 0.34;
        offY -= 0.09 * 4 * u * (1 - u);
        scaleY *= 1 + 0.08 * Math.sin(Math.PI * u);
        scaleX *= 1 - 0.04 * Math.sin(Math.PI * u);
      }

      // Interactive Poke Easter Egg (playful giggle hop or joyful 360° barrel-spin!)
      if (pokeActive) {
        if (this.pokeSpin) {
          const u = pokeElapsed / 0.72;
          rotDeg += easeInOut(u) * 360;
          const arc = Math.sin(Math.PI * u);
          offY -= 0.14 * arc;
          scaleX *= 1 + 0.1 * arc;
          scaleY *= 1 + 0.1 * arc;
        } else {
          const u = pokeElapsed / 0.48;
          const arc = Math.sin(Math.PI * u);
          offY -= 0.095 * arc;
          rotDeg += 12 * Math.sin(u * Math.PI * 3) * (1 - u);
          scaleX *= 1 + 0.09 * (1 - arc) * Math.sin(u * Math.PI * 2);
          scaleY *= 1 + 0.09 * arc;
        }
      }

      // Micro-act body poses
      if (this.act && !dozing) {
        if (this.act.kind === 'tilt') rotDeg += this.act.side * 9 * actSwell;
        if (this.act.kind === 'stretch') {
          const arc = Math.sin(Math.PI * actProgress);
          scaleY *= 1 + 0.07 * arc;
          scaleX *= 1 - 0.045 * arc;
        }
        if (this.act.kind === 'wiggle') {
          rotDeg += 8 * Math.sin(2 * Math.PI * 3 * actProgress) * (1 - actProgress);
        }
        if (this.act.kind === 'hop') {
          const arc = Math.sin(Math.PI * actProgress);
          offY -= 0.075 * arc;
        }
        if (this.act.kind === 'scuttle') {
          offX += Math.sin(Math.PI * 2 * actProgress) * 0.055 * this.act.side;
        }
      }

      // Continuous spin for bloom / star-bloom species
      if (species.spinSpeed) {
        const mult = mood === 'working' || mood === 'thinking' ? 1.8 : 0.45;
        this.turnDeg = (this.turnDeg + species.spinSpeed * mult * dt) % 360;
      }
    }

    // 3. Draw on Canvas2D (logical 0..sizePx space centered inside oversized bleed stage!)
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, stagePx, stagePx);
    ctx.translate(bleedPx, bleedPx);

    const cx = sizePx * 0.5;
    const cy = sizePx * 0.54;
    const r = sizePx * species.radius;

    // Ground Contact Shadow (dynamically shrinks & fades as sprite levitates/jumps!)
    if (sizePx >= 28) {
      drawContactShadow(ctx, cx + offX * sizePx * 0.45, sizePx * 0.91, sizePx, offY, scaleX, light);
    }

    // Background 12-state stage auras (sonar radar wedge / converging synthesis streams / catch rings)
    if (!reducedMotion) {
      if (mood === 'monitoring') {
        // Sweeping radar beam wedge + expanding sonar rings!
        const sweepA = (now * 2.1 + this.seed * 6) % (Math.PI * 2);
        ctx.save();
        ctx.translate(cx, cy);
        ctx.fillStyle = `${species.bodyColor}26`;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.arc(0, 0, sizePx * 0.45, sweepA, sweepA + 0.85);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
        for (let k = 0; k < 2; k += 1) {
          const p = (now * 0.62 + k * 0.5) % 1;
          ctx.save();
          ctx.strokeStyle = species.bodyColor;
          ctx.globalAlpha = (1 - p) * 0.52;
          ctx.lineWidth = Math.max(1.3, sizePx * 0.028);
          ctx.beginPath();
          ctx.arc(cx, cy, sizePx * (0.2 + p * 0.28), 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }
      } else if (mood === 'synthesizing') {
        // Radiant golden-brand synthesis halo + 6 converging luminous energy streams!
        const auraR = sizePx * (0.36 + 0.05 * Math.sin(now * 4.5));
        ctx.save();
        const aura = ctx.createRadialGradient(cx, cy, auraR * 0.1, cx, cy, auraR * 1.35);
        aura.addColorStop(0, `${species.bodyColor}48`);
        aura.addColorStop(0.6, 'rgba(250, 204, 21, 0.16)');
        aura.addColorStop(1, 'rgba(99, 102, 241, 0)');
        ctx.fillStyle = aura;
        ctx.beginPath();
        ctx.arc(cx, cy, auraR * 1.35, 0, Math.PI * 2);
        ctx.fill();
        const cols = ['#38bdf8', '#818cf8', '#f59e0b', '#34d399', '#ec4899', '#60a5fa'];
        for (let k = 0; k < 6; k += 1) {
          const prog = (now * 1.05 + k / 6) % 1;
          const ang = k * ((Math.PI * 2) / 6) + now * 1.25;
          const dist = sizePx * (0.48 * (1 - prog) + 0.06);
          ctx.globalAlpha = Math.sin(Math.PI * prog) * 0.95;
          ctx.fillStyle = cols[k];
          ctx.beginPath();
          ctx.arc(cx + Math.cos(ang) * dist, cy + Math.sin(ang) * dist, Math.max(1.8, sizePx * 0.044 * (1 - prog * 0.35)), 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      } else if (mood === 'receiving') {
        const cyc = (now + this.seed * 2) % 1.35;
        if (cyc < 0.78) {
          const p = cyc / 0.78;
          ctx.save();
          ctx.strokeStyle = '#10b981';
          ctx.globalAlpha = (1 - p) * 0.72;
          ctx.lineWidth = Math.max(1.6, sizePx * 0.036);
          ctx.beginPath();
          ctx.arc(cx, cy, sizePx * (0.2 + p * 0.28), 0, Math.PI * 2);
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    ctx.save();
    ctx.translate(cx + offX * sizePx, cy + offY * sizePx);
    ctx.rotate((rotDeg * Math.PI) / 180);
    ctx.scale(scaleX, scaleY);
    ctx.translate(-cx, -cy);

    // Optional Coordinator mini crown crest
    if (this.config.isCoordinator) {
      ctx.save();
      ctx.strokeStyle = species.bodyColor;
      ctx.lineWidth = Math.max(1.5, sizePx * 0.048);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      const crownY = cy - r * 1.12;
      const cw = r * 0.48;
      ctx.beginPath();
      ctx.moveTo(cx - cw, crownY + r * 0.16);
      ctx.lineTo(cx - cw * 0.55, crownY - r * 0.14);
      ctx.lineTo(cx, crownY + r * 0.04);
      ctx.lineTo(cx + cw * 0.55, crownY - r * 0.14);
      ctx.lineTo(cx + cw, crownY + r * 0.16);
      ctx.stroke();
      ctx.restore();
    }

    // Resolve TRUE foreground cutout PNG BEFORE procedural appendages so real cutouts never get stray procedural fins/rings!
    const engineKey = String(this.config.engineMode || '').toLowerCase();
    const cutoutMeta = CUTOUT_SPRITE_META[engineKey];
    const invertDark = Boolean(cutoutMeta?.monochromeDark && !light);
    const cutoutImg = cutoutMeta ? getCutoutDrawable(cutoutMeta.id, invertDark) : null;
    const partImg = cutoutMeta?.partId ? getCutoutDrawable(cutoutMeta.partId, false) : null;
    const hasRealCutout = Boolean(cutoutMeta && cutoutImg);

    // Back Saturn ring (procedural fallback ONLY)
    if (!hasRealCutout && species.shape === 'saturn') {
      ctx.save();
      ctx.translate(cx, cy + r * 0.16);
      ctx.rotate((-20 * Math.PI) / 180);
      ctx.strokeStyle = species.secondaryColor || '#93c5fd';
      ctx.lineWidth = Math.max(1.6, r * 0.18);
      ctx.beginPath();
      ctx.ellipse(0, 0, r * 1.42, r * 0.34, 0, Math.PI, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // Whale articulated fins (procedural fallback ONLY — never overlap real DeepSeek cutout!)
    if (!hasRealCutout && species.shape === 'whale') {
      let flapL = 0;
      let flapR = 0;
      if (!reducedMotion) {
        const g = now - this.greetAt;
        if (g >= 0 && g < 0.9) {
          const wave = Math.sin((Math.PI * g) / 0.9) * (28 + 10 * Math.sin(g * 22));
          flapR = wave;
        } else if (mood === 'working' && inWorkBurst) {
          flapL = flapR = beatTick % 2 === 1 ? 15 : 0;
        } else if (mood === 'done' && age < 1.6) {
          flapL = flapR = 26 * Math.abs(Math.sin((Math.PI * age) / 0.42));
        } else if (mood === 'needs_you') {
          flapR = 24 + 8 * Math.sin(now * 9);
        }
      }
      drawWhaleFin(ctx, cx, cy, r, -0.52, 0.34, 144 + flapL, 0.72, 0.25, 0.07, species.bodyColor);
      drawWhaleFin(ctx, cx, cy, r, 0.52, 0.34, 36 - flapR, 0.72, 0.25, 0.07, species.bodyColor);
      drawWhaleFin(ctx, cx, cy, r, -0.1, -0.72, -100, 0.62, 0.3, 0.12, species.bodyColor);
    }

    // Build & fill species body silhouette — prefer TRUE foreground cutout PNG animated at 60fps!
    let skipProceduralEyes = false;
    let usingRealCutout = false;
    let bodyPath: Path2D;

    if (cutoutMeta && cutoutImg) {
      usingRealCutout = true;
      bodyPath = new Path2D();
      bodyPath.arc(cx, cy, r, 0, Math.PI * 2);
      // With bleed-overflow canvas, characters stand taller & bolder without ever clipping!
      const drawSize = sizePx * Math.min(0.92, (cutoutMeta.scale || 0.74) * 1.15) * (this.hovered ? 1.05 : 1);
      skipProceduralEyes = !cutoutMeta.drawEyes;

      // Error dark ink cloud behind octopus/arch cutouts when failed
      if (
        mood === 'failed' &&
        (cutoutMeta.motion === 'tentacle-wave' || cutoutMeta.motion === 'orbit-part') &&
        !reducedMotion
      ) {
        const inkPulse = 0.5 + 0.5 * Math.sin(now * 5.2);
        ctx.save();
        ctx.fillStyle = light ? 'rgba(30, 41, 59, 0.24)' : 'rgba(15, 23, 42, 0.62)';
        ctx.beginPath();
        ctx.arc(cx - r * 0.54, cy + r * 0.42, r * (0.28 + 0.06 * inkPulse), 0, Math.PI * 2);
        ctx.arc(cx + r * 0.54, cy + r * 0.4, r * (0.25 + 0.06 * (1 - inkPulse)), 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // Soft cyan plasma thruster glow ONLY under TeleAgent arch when working
      if ((mood === 'working' || mood === 'sending') && cutoutMeta.id === 'teleagent_body' && !reducedMotion) {
        const glowAlpha = 0.24 + 0.14 * Math.sin(now * 9);
        ctx.save();
        ctx.fillStyle = '#06b6d4';
        ctx.globalAlpha = glowAlpha;
        ctx.beginPath();
        ctx.ellipse(cx, cy + drawSize * 0.36, drawSize * 0.26, drawSize * 0.08, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      if (cutoutMeta.motion === 'tentacle-wave') {
        // Pixar-grade 28-slice asymmetric propulsion-glide deformation on REAL cutout!
        drawSlicedWaveSprite(ctx, cutoutImg, cx, cy, drawSize, now, this.seed, mood, reducedMotion, inWorkBurst);
      } else if (cutoutMeta.motion === 'orbit-part') {
        // Separated multi-layer cutout (TeleAgent body + orbiting star, or Kimi body + comet dot!)
        if (cutoutMeta.partMotion === 'orbit-star') {
          drawSlicedWaveSprite(ctx, cutoutImg, cx, cy, drawSize, now, this.seed, mood, reducedMotion, inWorkBurst);
        } else {
          const leanDeg = reducedMotion ? 0 : this.lookX * 8;
          ctx.save();
          ctx.translate(cx, cy);
          ctx.rotate((leanDeg * Math.PI) / 180);
          ctx.drawImage(cutoutImg, -drawSize / 2, -drawSize / 2, drawSize, drawSize);
          ctx.restore();
        }
        // Independent separated star / comet layer!
        if (partImg) {
          ctx.save();
          if (cutoutMeta.partMotion === 'orbit-star') {
            // Wide energetic star orbit + violet comet glow around TeleAgent arch!
            const starBaseX = cx + drawSize * 0.33;
            const starBaseY = cy - drawSize * 0.3;
            const orbSpeed =
              mood === 'working' || mood === 'critiquing'
                ? 5.4
                : mood === 'needs_you' || mood === 'sending'
                ? 6.6
                : mood === 'dozing'
                ? 0.6
                : 2.2;
            const orbAmp = reducedMotion
              ? 0
              : mood === 'working' || mood === 'sending' || mood === 'done'
              ? drawSize * 0.16
              : drawSize * 0.07;
            const ox = Math.cos(now * orbSpeed + this.seed * 6) * orbAmp;
            const oy = Math.sin(now * orbSpeed + this.seed * 6) * orbAmp * 0.85;
            if ((mood === 'working' || mood === 'sending' || mood === 'done') && !reducedMotion) {
              ctx.save();
              ctx.fillStyle = 'rgba(124, 58, 237, 0.32)';
              ctx.beginPath();
              ctx.arc(starBaseX + ox, starBaseY + oy, drawSize * 0.13, 0, Math.PI * 2);
              ctx.fill();
              ctx.restore();
            }
            const starScale =
              mood === 'done' || pokeActive
                ? 1.55
                : mood === 'working' || mood === 'synthesizing'
                ? 1.2 + 0.22 * Math.sin(now * 9)
                : mood === 'failed'
                ? 0.85
                : 1.05;
            const selfSpin = reducedMotion
              ? 0
              : now * (mood === 'working' ? 5.2 : mood === 'done' ? 6.5 : 1.2);
            ctx.translate(starBaseX + ox, starBaseY + oy);
            ctx.rotate(selfSpin);
            ctx.scale(starScale, starScale);
            ctx.translate(-starBaseX, -starBaseY);
            if (mood === 'failed' && Math.floor(now * 10) % 2 === 0) {
              ctx.globalAlpha = 0.4;
            }
            ctx.drawImage(partImg, cx - drawSize / 2, cy - drawSize / 2, drawSize, drawSize);
          } else {
            // Kimi detached cyan shooting star dot with vivid diagonal comet trail!
            const dotBaseX = cx + drawSize * 0.36;
            const dotBaseY = cy - drawSize * 0.38;
            const streak =
              reducedMotion
                ? 0
                : mood === 'working' || mood === 'sending'
                ? Math.sin(now * 6.8 + this.seed * 4) * drawSize * 0.14
                : mood === 'done' || pokeActive
                ? -Math.abs(Math.sin(now * 6.5)) * drawSize * 0.18
                : Math.sin(now * 2.5) * drawSize * 0.05;
            if ((mood === 'working' || mood === 'sending' || mood === 'done') && !reducedMotion) {
              ctx.save();
              const tg = ctx.createLinearGradient(
                dotBaseX + streak,
                dotBaseY - streak * 0.65,
                dotBaseX + streak - drawSize * 0.28,
                dotBaseY - streak * 0.65 + drawSize * 0.18
              );
              tg.addColorStop(0, 'rgba(56, 189, 248, 0.88)');
              tg.addColorStop(1, 'rgba(56, 189, 248, 0)');
              ctx.strokeStyle = tg;
              ctx.lineWidth = Math.max(2, drawSize * 0.075);
              ctx.lineCap = 'round';
              ctx.beginPath();
              ctx.moveTo(dotBaseX + streak, dotBaseY - streak * 0.65);
              ctx.lineTo(dotBaseX + streak - drawSize * 0.28, dotBaseY - streak * 0.65 + drawSize * 0.18);
              ctx.stroke();
              ctx.restore();
            }
            ctx.translate(streak, -streak * 0.65);
            ctx.drawImage(partImg, cx - drawSize / 2, cy - drawSize / 2, drawSize, drawSize);
          }
          ctx.restore();
        }
      } else if (cutoutMeta.motion === 'ratchet-spin') {
        // 60°-stepped elastic ratchet turn + energy click pulse ring!
        const spinRad = computeRatchetAngleRad(now, this.seed, mood, reducedMotion);
        if ((mood === 'working' || mood === 'synthesizing' || mood === 'done') && !reducedMotion) {
          const stepP = ((now + this.seed * 9.1) % 0.85) / 0.85;
          if (stepP < 0.55) {
            ctx.save();
            ctx.strokeStyle = species.bodyColor;
            ctx.globalAlpha = (1 - stepP / 0.55) * 0.55;
            ctx.lineWidth = Math.max(1.4, sizePx * 0.03);
            ctx.beginPath();
            ctx.arc(cx, cy, drawSize * (0.48 + stepP * 0.34), 0, Math.PI * 2);
            ctx.stroke();
            ctx.restore();
          }
        }
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(spinRad);
        ctx.drawImage(cutoutImg, -drawSize / 2, -drawSize / 2, drawSize, drawSize);
        ctx.restore();
      } else if (cutoutMeta.motion === 'swim') {
        // Fluid 24-slice whale/wave tail swimming + nose dive pitch!
        const pitchRad = reducedMotion
          ? 0
          : ((Math.sin(now * (mood === 'working' ? 5.6 : 2.6) + this.seed * 4) * (mood === 'working' ? 10 : 5)) * Math.PI) / 180;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(pitchRad);
        drawSlicedSwimSprite(ctx, cutoutImg, 0, 0, drawSize, now, this.seed, mood, reducedMotion, inWorkBurst);
        ctx.restore();
        if (cutoutMeta.id === 'deepseek' && (mood === 'working' || mood === 'done' || pokeActive) && !reducedMotion) {
          // Sparkling 5-droplet high ballistic cyan water fountain!
          for (let d = 0; d < 5; d += 1) {
            const sp = (now * 2.1 + d * 0.2) % 1;
            const side = (d % 2 === 0 ? 1 : -1) * (0.35 + (d % 3) * 0.25);
            const dx = cx + side * drawSize * (0.1 + sp * 0.44);
            const dy = cy - drawSize * 0.36 - Math.sin(Math.PI * sp) * drawSize * 0.38;
            ctx.save();
            ctx.fillStyle = d % 2 === 0 ? '#38bdf8' : '#60a5fa';
            ctx.globalAlpha = (1 - sp * 0.72) * 0.95;
            ctx.beginPath();
            ctx.arc(dx, dy, Math.max(1.6, drawSize * (0.068 - sp * 0.03)), 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        }
      } else if (cutoutMeta.motion === 'spin') {
        const spinSpd =
          mood === 'working'
            ? inWorkBurst
              ? 76
              : 24
            : mood === 'done' || mood === 'synthesizing'
            ? 56
            : mood === 'dozing'
            ? 4
            : 16;
        const spinRad = reducedMotion
          ? 0
          : (((now * spinSpd + this.seed * 180) % 360) * Math.PI) / 180;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(spinRad);
        ctx.drawImage(cutoutImg, -drawSize / 2, -drawSize / 2, drawSize, drawSize);
        ctx.restore();
      } else {
        // Expressive bounce + parallax micro-tilt + brand-specific working/failed micro-FX!
        const leanDeg = reducedMotion ? 0 : this.lookX * 8;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate((leanDeg * Math.PI) / 180);
        ctx.drawImage(cutoutImg, -drawSize / 2, -drawSize / 2, drawSize, drawSize);
        ctx.restore();

        if ((mood === 'working' || mood === 'sending') && !reducedMotion) {
          if (cutoutMeta.id === 'cursor') {
            const rip = (now * 1.9) % 1;
            ctx.save();
            ctx.strokeStyle = '#38bdf8';
            ctx.globalAlpha = 1 - rip;
            ctx.lineWidth = Math.max(1.2, r * 0.08);
            ctx.beginPath();
            ctx.arc(cx + drawSize * 0.24, cy - drawSize * 0.22, r * (0.14 + rip * 0.44), 0, Math.PI * 2);
            ctx.stroke();
            ctx.restore();
          } else if (cutoutMeta.id === 'opencode' || cutoutMeta.id === 'aider') {
            const scanY = cy - drawSize * 0.2 + ((now * 28) % (drawSize * 0.4));
            ctx.fillStyle = cutoutMeta.id === 'aider' ? '#22c55e' : '#38bdf8';
            ctx.fillRect(cx - drawSize * 0.16, scanY, drawSize * 0.32, Math.max(1.4, sizePx * 0.035));
          } else if (cutoutMeta.id === 'zcode' || cutoutMeta.id === 'bolt') {
            ctx.save();
            ctx.strokeStyle = '#38bdf8';
            ctx.lineWidth = Math.max(1.3, r * 0.1);
            ctx.lineCap = 'round';
            const j = Math.sin(now * 26) * r * 0.1;
            ctx.beginPath();
            ctx.moveTo(cx + drawSize * 0.32, cy - drawSize * 0.38);
            ctx.lineTo(cx + drawSize * 0.46 + j, cy - drawSize * 0.2);
            ctx.lineTo(cx + drawSize * 0.34, cy - drawSize * 0.1);
            ctx.stroke();
            ctx.restore();
          }
        } else if (mood === 'failed' && (cutoutMeta.id === 'opencode' || cutoutMeta.id === 'aider') && !reducedMotion) {
          // Crimson glitch noise bars on terminal-frame logos when failed
          ctx.save();
          ctx.fillStyle = 'rgba(244, 63, 94, 0.72)';
          const gy1 = cy - drawSize * 0.16 + ((now * 44) % (drawSize * 0.28));
          ctx.fillRect(cx - drawSize * 0.2, gy1, drawSize * 0.4, Math.max(1.5, sizePx * 0.04));
          ctx.restore();
        }
      }

      // Universal 12-State Vivid Accent FX (Thruster bubbles, Thinking clouds, Sending chevrons, Critiquing sparks, Dizzy stars, Victory confetti!)
      if (!reducedMotion) {
        if (mood === 'working' && (cutoutMeta.id === 'agy' || cutoutMeta.id === 'gemini')) {
          // Google 4-color floating thruster bubbles + spinning starburst!
          const gCols = ['#ea4335', '#fbbc05', '#34a853', '#4285f4'];
          for (let g = 0; g < 4; g += 1) {
            const gp = (now * 1.65 + g * 0.25) % 1;
            const gx = cx + (g - 1.5) * drawSize * 0.22;
            const gy = cy + drawSize * (0.38 + gp * 0.24);
            ctx.save();
            ctx.globalAlpha = (1 - gp) * 0.85;
            ctx.fillStyle = gCols[g];
            ctx.beginPath();
            ctx.arc(gx, gy, Math.max(1.5, drawSize * (0.055 - gp * 0.025)), 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
          const frame = Math.floor(now * 9) % 10;
          const f = frame < 6 ? frame : 10 - frame;
          drawStarSpinner(ctx, cx + drawSize * 0.44, cy - drawSize * 0.44, r * 0.34, f, '#4285f4');
        } else if (mood === 'thinking') {
          const cols =
            cutoutMeta.id === 'agy' || cutoutMeta.id === 'gemini'
              ? ['#ea4335', '#fbbc05', '#34a853', '#4285f4']
              : [species.bodyColor, '#38bdf8', '#a78bfa'];
          for (let b = 0; b < 3; b += 1) {
            const prog = (now * 0.85 + b * 0.33) % 1;
            ctx.save();
            ctx.globalAlpha = (1 - prog) * 0.95;
            ctx.fillStyle = cols[b % cols.length];
            ctx.beginPath();
            ctx.arc(
              cx + (b - 1) * drawSize * 0.22,
              cy - drawSize * (0.46 + prog * 0.28),
              Math.max(1.8, drawSize * (0.045 + b * 0.015) * (1 - prog * 0.25)),
              0,
              Math.PI * 2
            );
            ctx.fill();
            ctx.restore();
          }
        } else if (mood === 'sending') {
          // 3 glowing flying telemetry packets arcing outward!
          for (let k = 0; k < 3; k += 1) {
            const p = ((now * 1.45 + this.seed * 2 + k * 0.22) % 1);
            const px = cx + drawSize * (0.15 + p * 0.58);
            const py = cy - drawSize * (0.08 + Math.sin(Math.PI * p) * 0.38);
            ctx.save();
            ctx.fillStyle = k === 0 ? '#38bdf8' : '#818cf8';
            ctx.globalAlpha = Math.sin(Math.PI * p);
            ctx.beginPath();
            ctx.arc(px, py, Math.max(2, drawSize * (0.068 - k * 0.012)), 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        } else if (mood === 'critiquing') {
          // Bright twin cyan/amber crossed spark clash!
          const cl = Math.sin(now * 15);
          for (const side of [-1, 1]) {
            ctx.save();
            ctx.fillStyle = (side > 0 ? cl > 0 : cl <= 0) ? '#f59e0b' : '#38bdf8';
            const sx = cx + side * drawSize * 0.42;
            const sy = cy - drawSize * 0.32 + side * cl * drawSize * 0.05;
            const spR = drawSize * (0.1 + 0.05 * Math.abs(cl));
            ctx.beginPath();
            ctx.moveTo(sx, sy - spR);
            ctx.lineTo(sx + spR * 0.32, sy - spR * 0.32);
            ctx.lineTo(sx + spR, sy);
            ctx.lineTo(sx + spR * 0.32, sy + spR * 0.32);
            ctx.lineTo(sx, sy + spR);
            ctx.lineTo(sx - spR * 0.32, sy + spR * 0.32);
            ctx.lineTo(sx - spR, sy);
            ctx.lineTo(sx - spR * 0.32, sy - spR * 0.32);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
          }
        } else if (mood === 'failed') {
          // Orbiting dizzy yellow stars spinning above head!
          for (let k = 0; k < 3; k += 1) {
            const ang = now * 4.2 + k * ((Math.PI * 2) / 3);
            const dx = cx + Math.cos(ang) * drawSize * 0.38;
            const dy = cy - drawSize * 0.52 + Math.sin(ang) * drawSize * 0.1;
            ctx.save();
            ctx.fillStyle = '#f59e0b';
            ctx.beginPath();
            ctx.arc(dx, dy, Math.max(1.8, drawSize * 0.055), 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        } else if (mood === 'done' || pokeActive) {
          const cols =
            cutoutMeta.id === 'agy' || cutoutMeta.id === 'gemini'
              ? ['#ea4335', '#fbbc05', '#34a853', '#4285f4']
              : [species.bodyColor, '#10b981', '#38bdf8', '#f59e0b'];
          const tBurst = pokeActive ? pokeElapsed / 0.65 : ((now + this.seed * 4.3) % 2.0) / 1.1;
          if (tBurst >= 0 && tBurst < 1) {
            const burst = Math.sin(Math.PI * tBurst);
            for (let k = 0; k < 6; k += 1) {
              const ang = -Math.PI * 0.9 + k * (Math.PI * 0.36) + (pokeActive ? now * 2.4 : 0);
              const dist = drawSize * (0.48 + 0.22 * burst);
              ctx.save();
              ctx.globalAlpha = burst;
              ctx.fillStyle = cols[k % cols.length];
              ctx.beginPath();
              ctx.arc(cx + Math.cos(ang) * dist, cy + Math.sin(ang) * dist, Math.max(1.8, drawSize * 0.062), 0, Math.PI * 2);
              ctx.fill();
              ctx.restore();
            }
          }
        }
      }
    } else if (species.shape === 'pixel-critter') {
      const bw = r * 2.5;
      const bh = r * 1.72;
      bodyPath = new Path2D();
      bodyPath.roundRect(cx - bw / 2, cy - bh / 2, bw, bh, Math.max(1.5, r * 0.14));
      ctx.fillStyle = species.bodyColor;
      ctx.fill(bodyPath);

      // Pixel arms & 4 pixel legs (animated!)
      const p = r * 0.46;
      let leftArm = 0;
      let rightArm = 0;
      let liftedLegs = 0;
      if (!reducedMotion) {
        if (mood === 'working' && inWorkBurst) {
          leftArm = beatTick % 2;
          rightArm = 1 - leftArm;
        } else if (mood === 'needs_you') {
          leftArm = 1 + (beatTick % 2);
          rightArm = 3 - leftArm;
          liftedLegs = beatTick % 2 === 0 ? 3 : 0;
        } else if (mood === 'done' && age < 1.8) {
          const s = Math.floor(age / 0.25);
          leftArm = s % 2 === 0 ? 2 : 0;
          rightArm = 2 - leftArm;
          liftedLegs = s % 2 === 1 ? 3 : 0;
        } else if (this.act?.kind === 'wave' || (now - this.greetAt >= 0 && now - this.greetAt < 0.9)) {
          rightArm = 1 + (Math.floor(now * 6) % 2);
        } else if (this.act?.kind === 'scuttle') {
          liftedLegs = 1 + (beatTick % 2);
        }
      }

      ctx.fillStyle = species.bodyColor;
      // Left arm
      const laY = cy - (leftArm > 0 ? p * 0.9 : 0);
      ctx.fillRect(cx - bw / 2 - p * 0.85, laY, p * 0.85, p * 0.9);
      if (leftArm > 1) {
        ctx.fillRect(cx - bw / 2 - p * 1.45, laY - p * 0.85, p * 0.8, p * 0.85);
      }
      // Right arm
      const raY = cy - (rightArm > 0 ? p * 0.9 : 0);
      ctx.fillRect(cx + bw / 2, raY, p * 0.85, p * 0.9);
      if (rightArm > 1) {
        ctx.fillRect(cx + bw / 2 + p * 0.65, raY - p * 0.85, p * 0.8, p * 0.85);
      }
      // 4 pixel legs
      const legOffsets = [-0.88, -0.44, 0.22, 0.66];
      legOffsets.forEach((lx, i) => {
        const up = liftedLegs === 3 || (liftedLegs > 0 && i % 2 === liftedLegs - 1);
        ctx.fillRect(cx + lx * r, cy + bh / 2 - (up ? p * 0.35 : 0), p * 0.56, p * 0.85);
      });

      // Working/thinking micro starburst spinner above right corner
      if ((mood === 'working' || mood === 'thinking') && !reducedMotion) {
        const frame = Math.floor(now * 8) % 10;
        const f = frame < 6 ? frame : 10 - frame;
        drawStarSpinner(ctx, cx + bw * 0.44, cy - bh * 0.86, p * 1.15, f, species.bodyColor);
      }
    } else if (species.shape === 'cat') {
      bodyPath = createCatPath(cx, cy, r * 1.04);
      ctx.fillStyle = species.bodyColor;
      ctx.fill(bodyPath);
      // Inner gradient face patch
      ctx.save();
      ctx.clip(bodyPath);
      const pw = r * 1.56;
      const ph = r * 1.45;
      const grad = ctx.createLinearGradient(cx, cy - r * 0.35, cx, cy + r);
      grad.addColorStop(0, species.bodyColor2 || '#00cd8c');
      grad.addColorStop(1, species.secondaryColor || '#7dd76d');
      ctx.fillStyle = grad;
      drawRoundedRect(ctx, cx - pw / 2, cy - r * 0.35, pw, ph, r * 0.56);
      ctx.fill();
      ctx.restore();
    } else if (species.shape === 'antigravity-octopus') {
      // Google 4-color Anti-Gravity Floating Octopus crafted from Antigravity's sweeping arch silhouette!
      const swimFreq = mood === 'working' ? 8.2 : mood === 'needs_you' ? 6.4 : mood === 'thinking' ? 3.8 : 2.6;
      const swimAmp = reducedMotion ? 0 : mood === 'working' ? 0.22 : mood === 'failed' ? 0.06 : 0.14;
      const tPhase = now * swimFreq + this.seed * 6;

      // Error ink cloud puff behind octopus when failed
      if (mood === 'failed' && !reducedMotion) {
        const inkPulse = 0.5 + 0.5 * Math.sin(now * 5.2);
        ctx.save();
        ctx.fillStyle = light ? 'rgba(30, 41, 59, 0.28)' : 'rgba(15, 23, 42, 0.65)';
        ctx.beginPath();
        ctx.arc(cx - r * 0.58, cy + r * 0.52, r * (0.28 + 0.06 * inkPulse), 0, Math.PI * 2);
        ctx.arc(cx + r * 0.62, cy + r * 0.44, r * (0.24 + 0.06 * (1 - inkPulse)), 0, Math.PI * 2);
        ctx.arc(cx, cy + r * 0.72, r * 0.26, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // Google 4-color gradient along the octopus crown & flowing legs
      const gGrad = ctx.createLinearGradient(cx - r * 0.85, cy - r * 0.95, cx + r * 0.95, cy + r * 0.95);
      gGrad.addColorStop(0.0, '#ea4335'); // Google Red
      gGrad.addColorStop(0.28, '#fbbc05'); // Google Yellow
      gGrad.addColorStop(0.56, '#34a853'); // Google Green
      gGrad.addColorStop(0.84, '#4285f4'); // Google Blue
      gGrad.addColorStop(1.0, '#38bdf8'); // Sky Cyan tip

      // 4 articulated undulating tentacles (outer pair sweeps like Antigravity's A-arch!)
      const tentDefs: Array<{ bx: number; spread: number; len: number; phase: number; outer: boolean }> = [
        { bx: -0.58, spread: -0.92, len: 1.08, phase: 0, outer: true },
        { bx: -0.22, spread: -0.32, len: 0.92, phase: 1.4, outer: false },
        { bx: 0.22, spread: 0.32, len: 0.92, phase: 2.8, outer: false },
        { bx: 0.58, spread: 0.92, len: 1.08, phase: 4.2, outer: true },
      ];
      ctx.save();
      ctx.strokeStyle = gGrad;
      ctx.lineCap = 'round';
      for (const td of tentDefs) {
        const wave = Math.sin(tPhase + td.phase) * swimAmp;
        const flare =
          mood === 'done'
            ? 0.24
            : mood === 'needs_you' && td.outer
            ? 0.32
            : mood === 'failed'
            ? -0.28
            : mood === 'thinking'
            ? -0.14
            : 0;
        const tipLift =
          mood === 'needs_you' && td.outer
            ? -0.55 - 0.18 * Math.sin(now * 10 + td.phase)
            : mood === 'failed'
            ? -0.32
            : mood === 'done'
            ? -0.22
            : 0;
        const sx = cx + td.bx * r;
        const sy = cy + r * 0.16;
        const cpx = cx + (td.spread * 0.72 + wave * 1.1) * r;
        const cpy = cy + (0.58 + tipLift * 0.45) * r;
        const ex = cx + (td.spread + (td.spread < 0 ? -flare : flare) + wave * 1.4) * r;
        const ey = cy + (td.len + tipLift) * r;
        ctx.lineWidth = Math.max(2.2, r * (td.outer ? 0.36 : 0.26));
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.quadraticCurveTo(cpx, cpy, ex, ey);
        ctx.stroke();
      }
      ctx.restore();

      // Smooth arched octopus dome head (Antigravity's unmistakable sweeping crown)
      bodyPath = new Path2D();
      bodyPath.moveTo(cx - r * 0.86, cy + r * 0.24);
      bodyPath.bezierCurveTo(
        cx - r * 0.92,
        cy - r * 0.54,
        cx - r * 0.46,
        cy - r * 1.02,
        cx,
        cy - r * 1.02
      );
      bodyPath.bezierCurveTo(
        cx + r * 0.46,
        cy - r * 1.02,
        cx + r * 0.92,
        cy - r * 0.54,
        cx + r * 0.86,
        cy + r * 0.24
      );
      bodyPath.quadraticCurveTo(cx, cy + r * 0.02, cx - r * 0.86, cy + r * 0.24);
      bodyPath.closePath();
      ctx.fillStyle = gGrad;
      ctx.fill(bodyPath);

      // Working 4-color starburst halo / Thinking floating bubbles / Done confetti dots
      if (!reducedMotion) {
        if (mood === 'working') {
          const frame = Math.floor(now * 9) % 10;
          const f = frame < 6 ? frame : 10 - frame;
          drawStarSpinner(ctx, cx + r * 0.88, cy - r * 0.92, r * 0.34, f, '#4285f4');
        } else if (mood === 'thinking') {
          const cols = ['#ea4335', '#fbbc05', '#34a853', '#4285f4'];
          for (let b = 0; b < 3; b += 1) {
            const prog = ((now * 0.9 + b * 0.33) % 1);
            ctx.save();
            ctx.globalAlpha = 1 - prog;
            ctx.fillStyle = cols[b % cols.length];
            ctx.beginPath();
            ctx.arc(cx + (b - 1) * r * 0.38, cy - r * (1.02 + prog * 0.42), r * (0.11 - prog * 0.04), 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
          }
        } else if (mood === 'done' && age < 2.2) {
          const cols = ['#ea4335', '#fbbc05', '#34a853', '#4285f4'];
          const burst = Math.sin((Math.PI * Math.min(1, age / 1.1)));
          for (let k = 0; k < 4; k += 1) {
            const ang = -Math.PI * 0.85 + k * (Math.PI * 0.55);
            const dist = r * (1.05 + 0.32 * burst);
            ctx.fillStyle = cols[k];
            ctx.beginPath();
            ctx.arc(cx + Math.cos(ang) * dist, cy + Math.sin(ang) * dist, r * 0.12, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
    } else if (species.shape === 'tele-delta') {
      // Stripped TeleAgent glossy cyan-to-violet arched delta + orbiting 4-point star!
      const tGrad = ctx.createLinearGradient(cx - r * 0.9, cy + r * 0.8, cx + r * 0.85, cy - r * 0.95);
      tGrad.addColorStop(0.0, '#06b6d4');
      tGrad.addColorStop(0.52, '#3b82f6');
      tGrad.addColorStop(1.0, '#6366f1');

      // Working plasma thruster glow beneath the arch
      if ((mood === 'working' || mood === 'thinking') && !reducedMotion) {
        const pulse = 0.65 + 0.35 * Math.sin(now * 12);
        ctx.save();
        ctx.fillStyle = 'rgba(6, 182, 212, 0.35)';
        ctx.beginPath();
        ctx.ellipse(cx, cy + r * 0.92, r * 0.42 * pulse, r * 0.22 * pulse, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      bodyPath = new Path2D();
      bodyPath.moveTo(cx, cy - r * 1.02);
      bodyPath.bezierCurveTo(cx + r * 0.36, cy - r * 1.02, cx + r * 0.96, cy + r * 0.36, cx + r * 0.84, cy + r * 0.78);
      bodyPath.bezierCurveTo(cx + r * 0.72, cy + r * 1.06, cx + r * 0.32, cy + r * 0.92, cx + r * 0.08, cy + r * 0.62);
      bodyPath.quadraticCurveTo(cx, cy + r * 0.48, cx - r * 0.08, cy + r * 0.62);
      bodyPath.bezierCurveTo(cx - r * 0.32, cy + r * 0.92, cx - r * 0.72, cy + r * 1.06, cx - r * 0.84, cy + r * 0.78);
      bodyPath.bezierCurveTo(cx - r * 0.96, cy + r * 0.36, cx - r * 0.36, cy - r * 1.02, cx, cy - r * 1.02);
      bodyPath.closePath();
      ctx.fillStyle = tGrad;
      ctx.fill(bodyPath);

      // Orbiting 4-point companion star (signature TeleAgent star!)
      const orbitSpd = mood === 'working' ? 4.4 : mood === 'needs_you' ? 6.0 : 1.5;
      const sx = cx + r * 0.82 + (reducedMotion ? 0 : Math.cos(now * orbitSpd) * r * 0.14);
      const sy = cy - r * 0.72 + (reducedMotion ? 0 : Math.sin(now * orbitSpd) * r * 0.14);
      const starR = r * (mood === 'done' ? 0.36 : mood === 'working' ? 0.3 : 0.24);
      ctx.save();
      ctx.translate(sx, sy);
      ctx.rotate(reducedMotion ? 0 : now * (mood === 'working' ? 3.2 : 0.8));
      ctx.fillStyle = mood === 'failed' ? '#ef4444' : '#7c3aed';
      ctx.beginPath();
      for (let i = 0; i < 8; i += 1) {
        const rr = i % 2 === 0 ? starR : starR * 0.32;
        const a = (i * Math.PI) / 4;
        if (i === 0) ctx.moveTo(Math.cos(a) * rr, Math.sin(a) * rr);
        else ctx.lineTo(Math.cos(a) * rr, Math.sin(a) * rr);
      }
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    } else if (species.shape === 'qwen-prism') {
      // Stripped Qianwen 6-blade geometric interlocking hex-pinwheel sprite!
      const spinAngle = (this.turnDeg * Math.PI) / 180;
      const qGrad = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
      qGrad.addColorStop(0, '#6366f1');
      qGrad.addColorStop(0.5, '#7c3aed');
      qGrad.addColorStop(1, '#2563eb');

      if (mood === 'working' && !reducedMotion) {
        ctx.save();
        ctx.strokeStyle = 'rgba(124, 58, 237, 0.32)';
        ctx.lineWidth = Math.max(1.4, r * 0.1);
        ctx.beginPath();
        ctx.arc(cx, cy, r * (1.08 + 0.06 * Math.sin(now * 7)), 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(spinAngle);
      ctx.fillStyle = qGrad;
      for (let i = 0; i < 6; i += 1) {
        ctx.save();
        ctx.rotate((i * Math.PI) / 3);
        ctx.beginPath();
        ctx.roundRect(-r * 0.24, -r * 1.02, r * 0.68, r * 0.42, r * 0.14);
        ctx.fill();
        ctx.restore();
      }
      // Solid inner hex face so eyes read razor-sharp
      ctx.beginPath();
      ctx.arc(0, 0, r * 0.68, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      bodyPath = new Path2D();
      bodyPath.arc(cx, cy, r * 0.96, 0, Math.PI * 2);
    } else if (species.shape === 'cursor-prism') {
      // Stripped 3D isometric faceted hex cube with crisp cursor arrow glint!
      bodyPath = createPolygonPath(cx, cy, r * 1.04, 6, -90, 0.14);
      ctx.fillStyle = species.bodyColor;
      ctx.fill(bodyPath);
      // Isometric facet shading
      ctx.save();
      ctx.clip(bodyPath);
      ctx.fillStyle = light ? 'rgba(255,255,255,0.16)' : 'rgba(15,23,42,0.18)';
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx, cy - r * 1.1);
      ctx.lineTo(cx + r * 1.1, cy - r * 0.4);
      ctx.lineTo(cx + r * 1.1, cy + r * 0.6);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
      // Signature sharp cursor notch glint
      ctx.save();
      ctx.fillStyle = mood === 'working' ? '#38bdf8' : species.secondaryColor || '#64748b';
      ctx.beginPath();
      ctx.moveTo(cx + r * 0.22, cy - r * 0.94);
      ctx.lineTo(cx + r * 0.88, cy - r * 0.56);
      ctx.lineTo(cx + r * 0.26, cy - r * 0.26);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
      if (mood === 'working' && !reducedMotion) {
        const rip = (now * 1.8) % 1;
        ctx.save();
        ctx.strokeStyle = '#38bdf8';
        ctx.globalAlpha = 1 - rip;
        ctx.lineWidth = Math.max(1.2, r * 0.08);
        ctx.beginPath();
        ctx.arc(cx + r * 0.58, cy - r * 0.62, r * (0.12 + rip * 0.45), 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    } else if (species.shape === 'opencode-frame') {
      // Stripped OpenCode bold architectural [ ] frame with live inner terminal face!
      const w = r * 1.66;
      const h = r * 1.92;
      bodyPath = new Path2D();
      bodyPath.roundRect(cx - w / 2, cy - h / 2, w, h, r * 0.14);
      ctx.fillStyle = species.bodyColor;
      ctx.fill(bodyPath);
      // Inner screen window
      const iw = w * 0.54;
      const ih = h * 0.62;
      ctx.fillStyle =
        mood === 'failed'
          ? 'rgba(239, 68, 68, 0.28)'
          : mood === 'done'
          ? 'rgba(16, 185, 129, 0.28)'
          : light
          ? '#e7e5e4'
          : '#292524';
      drawRoundedRect(ctx, cx - iw / 2, cy - ih / 2, iw, ih, r * 0.08);
      ctx.fill();
      // Scrolling code scanlines when working
      if (mood === 'working' && !reducedMotion) {
        const scanY = cy - ih / 2 + ((now * 40) % ih);
        ctx.fillStyle = '#38bdf8';
        ctx.fillRect(cx - iw * 0.36, scanY, iw * 0.72, Math.max(1.5, r * 0.1));
      }
    } else if (species.shape === 'trae-pixel') {
      // Stripped Trae bold pixel robot frame with bottom-left pixel notch!
      const w = r * 1.96;
      const h = r * 1.48;
      bodyPath = new Path2D();
      bodyPath.roundRect(cx - w / 2, cy - h / 2, w, h, r * 0.1);
      ctx.fillStyle = species.bodyColor;
      ctx.fill(bodyPath);
      // Inner recessed visor screen
      const pad = r * 0.26;
      ctx.fillStyle = light ? '#f8fafc' : '#0f172a';
      ctx.fillRect(cx - w / 2 + pad, cy - h / 2 + pad, w - pad * 2, h - pad * 2);
      // Signature Trae pixel notch accent at bottom-left
      ctx.fillStyle = mood === 'working' ? '#10b981' : species.secondaryColor || '#10b981';
      ctx.fillRect(cx - w / 2, cy + h / 2 - pad, pad, pad);
    } else if (species.shape === 'qoder-pod') {
      // Stripped Qoder 3D obsidian + emerald-green speech-pod helmet!
      bodyPath = new Path2D();
      bodyPath.roundRect(cx - r * 0.96, cy - r * 0.88, r * 1.92, r * 1.76, r * 0.72);
      ctx.fillStyle = species.bodyColor;
      ctx.fill(bodyPath);
      // Vivid emerald front dome offset right (3D extrusion feel!)
      ctx.fillStyle = species.bodyColor2 || '#22c55e';
      drawRoundedRect(ctx, cx - r * 0.56, cy - r * 0.72, r * 1.42, r * 1.48, r * 0.58);
      ctx.fill();
    } else if (species.shape === 'zcode-bolt') {
      // Stripped ZCode sharp geometric Z lightning silhouette!
      ctx.save();
      ctx.translate(cx, cy);
      ctx.transform(1, 0, -0.22, 1, 0, 0);
      bodyPath = new Path2D();
      bodyPath.roundRect(-r * 0.9, -r * 0.86, r * 1.8, r * 1.72, r * 0.24);
      ctx.fillStyle = species.bodyColor;
      ctx.fill(bodyPath);
      // Sharp lightning accent bars
      ctx.fillStyle = species.secondaryColor || '#38bdf8';
      ctx.fillRect(-r * 0.72, -r * 0.78, r * 1.44, r * 0.16);
      ctx.fillRect(-r * 0.72, r * 0.62, r * 1.44, r * 0.16);
      ctx.restore();
      bodyPath = new Path2D();
      bodyPath.arc(cx, cy, r, 0, Math.PI * 2);
      if (mood === 'working' && !reducedMotion) {
        ctx.save();
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = Math.max(1.4, r * 0.11);
        ctx.lineCap = 'round';
        const j = Math.sin(now * 24) * r * 0.12;
        ctx.beginPath();
        ctx.moveTo(cx + r * 0.72, cy - r * 0.85);
        ctx.lineTo(cx + r * 1.02 + j, cy - r * 0.52);
        ctx.lineTo(cx + r * 0.82, cy - r * 0.34);
        ctx.stroke();
        ctx.restore();
      }
    } else if (species.shape === 'kimi-star') {
      // Stripped Kimi sleek rounded body + bright cyan shooting star!
      bodyPath = new Path2D();
      bodyPath.arc(cx - r * 0.08, cy + r * 0.06, r * 0.94, 0, Math.PI * 2);
      ctx.fillStyle = species.bodyColor;
      ctx.fill(bodyPath);
      const orbitA = reducedMotion ? 0 : mood === 'working' ? now * 5.2 : 0;
      const sx = cx + r * 0.86 + Math.cos(orbitA) * r * (mood === 'working' ? 0.18 : 0);
      const sy =
        cy -
        r * 0.76 +
        (mood === 'working'
          ? Math.sin(orbitA) * r * 0.18
          : mood === 'done' && age < 0.8
          ? -Math.sin((Math.PI * age) / 0.8) * r * 0.28
          : 0);
      ctx.fillStyle = species.secondaryColor || '#38bdf8';
      ctx.beginPath();
      ctx.arc(sx, sy, r * (mood === 'needs_you' ? 0.3 : 0.25), 0, Math.PI * 2);
      ctx.fill();
    } else if (species.shape === 'minimax-wave') {
      // Stripped MiniMax 5-bar jumping magenta-coral soundwave!
      const mGrad = ctx.createLinearGradient(cx - r, cy, cx + r, cy);
      mGrad.addColorStop(0, '#ec4899');
      mGrad.addColorStop(1, '#f97316');
      ctx.fillStyle = mGrad;
      const heights = [0.52, 0.86, 1.0, 0.86, 0.52];
      const barW = r * 0.28;
      for (let i = 0; i < 5; i += 1) {
        const bx = cx + (i - 2) * r * 0.38 - barW / 2;
        const amp = reducedMotion
          ? 1
          : mood === 'working'
          ? 0.75 + 0.35 * Math.sin(now * 10 + i * 1.1)
          : 0.9 + 0.1 * Math.sin(now * 3.2 + i * 0.8);
        const bh = r * 1.65 * heights[i] * amp;
        drawRoundedRect(ctx, bx, cy - bh / 2, barW, bh, barW / 2);
        ctx.fill();
      }
      bodyPath = new Path2D();
      bodyPath.arc(cx, cy, r * 0.92, 0, Math.PI * 2);
    } else if (species.shape === 'doubao-buddy') {
      // Stripped ByteDance Doubao friendly rounded character!
      bodyPath = new Path2D();
      bodyPath.arc(cx, cy, r * 0.98, 0, Math.PI * 2);
      const dGrad = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
      dGrad.addColorStop(0, species.bodyColor);
      dGrad.addColorStop(1, species.bodyColor2 || '#38bdf8');
      ctx.fillStyle = dGrad;
      ctx.fill(bodyPath);
      ctx.save();
      ctx.clip(bodyPath);
      ctx.fillStyle = species.secondaryColor || '#fed7aa';
      ctx.beginPath();
      ctx.arc(cx, cy + r * 0.28, r * 0.72, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    } else if (species.shape === 'yuanbao-spark') {
      // Stripped Tencent Yuanbao emerald-cyan rounded ingot sprite!
      bodyPath = new Path2D();
      bodyPath.moveTo(cx - r * 0.98, cy - r * 0.1);
      bodyPath.quadraticCurveTo(cx - r * 0.5, cy - r * 0.95, cx, cy - r * 0.86);
      bodyPath.quadraticCurveTo(cx + r * 0.5, cy - r * 0.95, cx + r * 0.98, cy - r * 0.1);
      bodyPath.quadraticCurveTo(cx + r * 0.88, cy + r * 0.88, cx, cy + r * 0.9);
      bodyPath.quadraticCurveTo(cx - r * 0.88, cy + r * 0.88, cx - r * 0.98, cy - r * 0.1);
      bodyPath.closePath();
      const yGrad = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
      yGrad.addColorStop(0, species.bodyColor);
      yGrad.addColorStop(1, species.bodyColor2 || '#06b6d4');
      ctx.fillStyle = yGrad;
      ctx.fill(bodyPath);
    } else if (species.shape === 'bloom') {
      bodyPath = createBloomPath(cx, cy, r * 0.98, 6, 0.16, this.turnDeg);
      ctx.fillStyle = species.bodyColor;
      ctx.fill(bodyPath);
      // Subtle inner petal knot ring
      ctx.save();
      ctx.strokeStyle = light ? 'rgba(255,255,255,0.22)' : 'rgba(15,23,42,0.22)';
      ctx.lineWidth = Math.max(1.2, r * 0.08);
      ctx.beginPath();
      ctx.arc(cx, cy, r * 0.52, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    } else if (species.shape === 'star-bloom') {
      bodyPath = createBloomPath(cx, cy, r * 0.96, 4, 0.18, this.turnDeg + 45);
      const grad = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
      grad.addColorStop(0, species.bodyColor);
      grad.addColorStop(1, species.bodyColor2 || species.bodyColor);
      ctx.fillStyle = grad;
      ctx.fill(bodyPath);
    } else if (species.shape === 'orbital') {
      bodyPath = createBloomPath(cx, cy, r * 0.98, 3, 0.08, -30);
      const grad = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
      grad.addColorStop(0, species.bodyColor);
      grad.addColorStop(1, species.bodyColor2 || species.bodyColor);
      ctx.fillStyle = grad;
      ctx.fill(bodyPath);
    } else if (species.shape === 'goggles') {
      // Aviator helmet with dual goggles visor (Copilot)
      bodyPath = new Path2D();
      bodyPath.arc(cx, cy, r * 0.98, 0, Math.PI * 2);
      ctx.fillStyle = species.bodyColor;
      ctx.fill(bodyPath);
      ctx.fillStyle = species.secondaryColor || '#1e293b';
      drawRoundedRect(ctx, cx - r * 0.92, cy - r * 0.34, r * 1.84, r * 0.76, r * 0.36);
      ctx.fill();
    } else if (species.shape === 'pi-arch') {
      // Geometric Greek Pi twin-pillar silhouette
      bodyPath = new Path2D();
      bodyPath.roundRect(cx - r * 1.04, cy - r * 0.78, r * 2.08, r * 0.72, r * 0.16);
      bodyPath.roundRect(cx - r * 0.72, cy - r * 0.16, r * 0.46, r * 1.12, r * 0.14);
      bodyPath.roundRect(cx + r * 0.26, cy - r * 0.16, r * 0.46, r * 1.12, r * 0.14);
      ctx.fillStyle = species.bodyColor;
      ctx.fill(bodyPath);
    } else if (species.shape === 'feelers') {
      // Crimson lobster/feeler bot (OpenClaw)
      const sway = reducedMotion ? 0 : Math.sin(now * 4.5) * r * 0.1;
      ctx.save();
      ctx.strokeStyle = species.secondaryColor || species.bodyColor;
      ctx.lineWidth = Math.max(1.5, r * 0.14);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(cx - r * 0.28, cy - r * 0.8);
      ctx.quadraticCurveTo(cx - r * 0.5, cy - r * 1.18, cx - r * 0.72 + sway, cy - r * 1.24);
      ctx.moveTo(cx + r * 0.28, cy - r * 0.8);
      ctx.quadraticCurveTo(cx + r * 0.5, cy - r * 1.18, cx + r * 0.72 - sway, cy - r * 1.24);
      ctx.stroke();
      ctx.restore();
      bodyPath = new Path2D();
      bodyPath.arc(cx, cy + r * 0.04, r * 0.96, 0, Math.PI * 2);
      const grad = ctx.createLinearGradient(cx - r, cy - r, cx + r, cy + r);
      grad.addColorStop(0, species.bodyColor);
      grad.addColorStop(1, species.bodyColor2 || species.bodyColor);
      ctx.fillStyle = grad;
      ctx.fill(bodyPath);
    } else if (species.shape === 'cloud-wing') {
      // Fluffy cloud crest (Hermes)
      ctx.fillStyle = species.secondaryColor || '#94a3b8';
      ctx.beginPath();
      ctx.arc(cx - r * 0.52, cy - r * 0.62, r * 0.44, 0, Math.PI * 2);
      ctx.arc(cx, cy - r * 0.76, r * 0.5, 0, Math.PI * 2);
      ctx.arc(cx + r * 0.52, cy - r * 0.62, r * 0.44, 0, Math.PI * 2);
      ctx.fill();
      bodyPath = new Path2D();
      bodyPath.arc(cx, cy + r * 0.08, r * 0.94, 0, Math.PI * 2);
      ctx.fillStyle = species.bodyColor;
      ctx.fill(bodyPath);
    } else if (species.shape === 'whale') {
      bodyPath = new Path2D();
      bodyPath.arc(cx, cy, r * 0.98, 0, Math.PI * 2);
      ctx.fillStyle = species.bodyColor;
      ctx.fill(bodyPath);
      // Soft light-blue whale belly
      ctx.save();
      ctx.clip(bodyPath);
      ctx.fillStyle = species.secondaryColor || '#c9d6ff';
      ctx.beginPath();
      ctx.ellipse(cx, cy + r * 0.95, r * 0.88, r * 0.62, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      // Animated water-spout fountain on working / done!
      if ((mood === 'working' || mood === 'done') && !reducedMotion) {
        const sp = ((now * 2.4) % 1);
        ctx.save();
        ctx.strokeStyle = '#60a5fa';
        ctx.lineWidth = Math.max(1.4, r * 0.1);
        ctx.lineCap = 'round';
        ctx.globalAlpha = 1 - sp * 0.7;
        ctx.beginPath();
        ctx.moveTo(cx, cy - r * 0.95);
        ctx.quadraticCurveTo(cx - r * 0.26, cy - r * (1.28 + sp * 0.25), cx - r * 0.44, cy - r * (1.05 + sp * 0.1));
        ctx.moveTo(cx, cy - r * 0.95);
        ctx.quadraticCurveTo(cx + r * 0.26, cy - r * (1.28 + sp * 0.25), cx + r * 0.44, cy - r * (1.05 + sp * 0.1));
        ctx.stroke();
        ctx.restore();
      }
    } else {
      bodyPath = new Path2D();
      bodyPath.arc(cx, cy, r * 0.98, 0, Math.PI * 2);
      ctx.fillStyle = species.bodyColor;
      ctx.fill(bodyPath);
    }

    // Front Saturn ring clipped over lower front hemisphere (procedural fallback ONLY!)
    if (!hasRealCutout && species.shape === 'saturn') {
      ctx.save();
      ctx.translate(cx, cy + r * 0.16);
      ctx.rotate((-20 * Math.PI) / 180);
      ctx.strokeStyle = species.secondaryColor || '#93c5fd';
      ctx.lineWidth = Math.max(1.6, r * 0.18);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.ellipse(0, 0, r * 1.42, r * 0.34, 0, 0, Math.PI);
      ctx.stroke();
      ctx.restore();
    }

    // 4. Soulful High-Contrast Pixar Expressive Eyes
    // For real cutout logos: 0 eyes in idle/dozing; smoothly unfold in ~0.18s on hover/active!
    // - 'pixar-dark' (Antigravity rainbow dome): rich obsidian-navy glossy capsule eyes + crisp white twin catchlights (12:1 contrast!)
    // - 'pixar-gloss' (TeleAgent / Gemini / Lovable): crisp white sclera + tracking dark pupil + specular sparkle!
    // - 'visor' (OpenCode terminal window): glowing cyan visor eyes
    const yaw = Math.max(-1.05, Math.min(1.05, this.lookX)) * 0.68;
    const pitch = Math.max(-1.05, Math.min(1.05, this.lookY)) * 0.56;
    const eyeStyle = cutoutMeta?.eyeStyle || 'pixar-gloss';
    const eyePaint =
      usingRealCutout && eyeStyle === 'pixar-dark'
        ? '#0f172a'
        : cutoutMeta?.eyeColor || species.eyeColor || '#ffffff';
    const effFaceY = cutoutMeta?.eyeY ?? species.faceOffsetY;
    const effSpread = cutoutMeta?.eyeSpread ?? species.eyeSpread;
    const effPresence = usingRealCutout ? easeInOut(this.eyePresence) : 1;

    if (!skipProceduralEyes && effPresence > 0.03) {
      for (const side of [-1, 1]) {
        const angle = species.limbed ? 0 : yaw + side * effSpread;
        const ex =
          cx +
          (species.limbed
            ? side * effSpread * r + Math.sin(yaw) * r * 0.48
            : Math.sin(angle) * r * 0.62);
        const ey = cy + effFaceY * r + Math.sin(pitch) * r * 0.36;
        const narrow = species.limbed ? 1 : Math.max(0.36, Math.cos(angle)) ** 1.25;
        const tall = species.limbed ? 1 : (0.78 + 0.22 * Math.cos(angle)) * Math.sqrt(Math.max(0.25, Math.cos(pitch)));
        const cutoutScale = usingRealCutout ? 0.72 : 0.86;
        const big = (1 + 0.14 * side * this.eyeLean) * this.eyeWide * cutoutScale;
        const ew = Math.max(2.1, species.eyeWidth * r * big * narrow);
        const eh = Math.max(
          1.4,
          species.eyeHeight * r * big * tall * Math.max(0.1, this.eyeOpen * (0.2 + 0.8 * effPresence))
        );

        ctx.save();
        ctx.translate(ex, ey);

        // Normal expressive eye (ZERO shadowBlur — 100% WebKit GPU fast-path!)
        if (this.eyeHappy < 0.96 && this.eyeCrossed < 0.96) {
          ctx.globalAlpha = (1 - this.eyeHappy) * (1 - this.eyeCrossed) * effPresence;
          if (usingRealCutout && eyeStyle === 'pixar-dark') {
            // Deep obsidian-navy glossy Pixar eye with crisp luminous soft rim + dual catchlight sparkles!
            ctx.fillStyle = '#0f172a';
            drawRoundedRect(ctx, -ew / 2, -eh / 2, ew, Math.max(eh, ew * 0.22), Math.min(ew, eh) / 2);
            ctx.fill();
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.5)';
            ctx.lineWidth = Math.max(0.8, sizePx * 0.014);
            ctx.stroke();
            if (eh > 2.6 && this.eyeOpen > 0.45) {
              ctx.fillStyle = '#ffffff';
              ctx.beginPath();
              ctx.arc(-ew * 0.16, -eh * 0.22, Math.max(0.85, ew * 0.24), 0, Math.PI * 2);
              ctx.fill();
              if (sizePx >= 46) {
                ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
                ctx.beginPath();
                ctx.arc(ew * 0.16, eh * 0.2, Math.max(0.55, ew * 0.13), 0, Math.PI * 2);
                ctx.fill();
              }
            }
          } else if (usingRealCutout && eyeStyle === 'pixar-gloss') {
            // Luminous pearlescent sclera + crisp rim + tracking dark pupil + specular glint!
            ctx.fillStyle = '#ffffff';
            drawRoundedRect(ctx, -ew / 2, -eh / 2, ew, Math.max(eh, ew * 0.22), Math.min(ew, eh) / 2);
            ctx.fill();
            ctx.strokeStyle = 'rgba(15, 23, 42, 0.24)';
            ctx.lineWidth = Math.max(0.8, sizePx * 0.014);
            ctx.stroke();
            if (eh > 3.2 && this.eyeOpen > 0.45) {
              const pxOff = this.lookX * ew * 0.18;
              const pyOff = this.lookY * eh * 0.16;
              ctx.fillStyle = '#0f172a';
              ctx.beginPath();
              ctx.ellipse(pxOff, pyOff, ew * 0.3, Math.min(eh * 0.32, ew * 0.38), 0, 0, Math.PI * 2);
              ctx.fill();
              ctx.fillStyle = '#ffffff';
              ctx.beginPath();
              ctx.arc(pxOff - ew * 0.1, pyOff - eh * 0.12, Math.max(0.7, ew * 0.15), 0, Math.PI * 2);
              ctx.fill();
            }
          } else if (species.shape === 'trae-pixel') {
            ctx.fillStyle = eyePaint;
            const ds = Math.max(2, Math.min(ew, eh) * 0.72);
            ctx.beginPath();
            ctx.moveTo(0, -ds);
            ctx.lineTo(ds, 0);
            ctx.lineTo(0, ds);
            ctx.lineTo(-ds, 0);
            ctx.closePath();
            ctx.fill();
          } else {
            ctx.fillStyle = eyePaint;
            drawRoundedRect(ctx, -ew / 2, -eh / 2, ew, Math.max(eh, ew * 0.18), (Math.min(ew, eh) / 2) * species.eyeRound);
            ctx.fill();
          }
        }

        // Crossed X eyes (failed) — crisp spacing so left & right X never overlap!
        if (this.eyeCrossed > 0.04) {
          const reach = Math.max(1.8, r * (usingRealCutout ? 0.105 : 0.17));
          ctx.globalAlpha = this.eyeCrossed * effPresence;
          ctx.strokeStyle = eyePaint;
          ctx.lineWidth = Math.max(1.5, r * 0.09);
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(-reach, -reach);
          ctx.lineTo(reach, reach);
          ctx.moveTo(-reach, reach);
          ctx.lineTo(reach, -reach);
          ctx.stroke();
        }

        // Happy smile arc eyes (^ ^) — crisp separated arches!
        if (this.eyeHappy > 0.04) {
          const half = Math.max(1.8, r * (usingRealCutout ? 0.115 : 0.19) * Math.max(0.65, narrow));
          const rise = half * 0.92;
          ctx.globalAlpha = this.eyeHappy * effPresence;
          ctx.strokeStyle = eyePaint;
          ctx.lineWidth = Math.max(1.5, r * 0.09);
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(-half, rise * 0.42);
          ctx.quadraticCurveTo(0, -rise * 1.05, half, rise * 0.42);
          ctx.stroke();
        }

        ctx.restore();
      }
    }

    // Mini helper sidekick beside Coordinator when subagents are actively working!
    if (this.config.hasSubagents && sizePx >= 34) {
      const hr = r * 0.36;
      const hx = cx + r * 1.02;
      const hy = cy + r * 0.56 + (reducedMotion ? 0 : Math.sin(now * 5.2) * 1.5);
      ctx.save();
      ctx.fillStyle = light ? '#f8fafc' : '#111622';
      ctx.beginPath();
      ctx.arc(hx, hy, hr + 1.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = species.bodyColor;
      ctx.beginPath();
      ctx.arc(hx, hy, hr, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = eyePaint;
      ctx.beginPath();
      ctx.arc(hx - hr * 0.32, hy, Math.max(0.9, hr * 0.2), 0, Math.PI * 2);
      ctx.arc(hx + hr * 0.32, hy, Math.max(0.9, hr * 0.2), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    ctx.restore(); // end body pose transform

    // 5. Crisp 5x7 Pixel-Art Floating Overhead Sign (!, ?, ..., x, hourglass, Z)
    let sign: BotSignKind | null = null;
    if (mood === 'needs_you') sign = 'exclamation';
    else if (mood === 'failed') sign = 'cross';
    else if (mood === 'thinking' && !species.limbed) sign = 'ellipsis';
    else if (mood === 'blocked') sign = 'hourglass';
    else if (dozing) sign = 'z';
    else if (mood === 'critiquing') sign = 'question';

    if (sign && sizePx >= 24) {
      const lit = sign === 'ellipsis' ? Math.floor(now * 3.2) % 3 : 0;
      const signAlpha =
        sign === 'z' ? 0.55 + 0.45 * Math.sin(now * 2.4) : 1;
      drawPixelSign(ctx, sign, sizePx, light, lit, signAlpha);
    }

    ctx.restore();
  }
}

class BotStageDirector {
  private readonly actors = new Set<BotActor>();
  private readonly canvasToActor = new WeakMap<Element, BotActor>();
  private observer: IntersectionObserver | null = null;
  private mutationObserver: MutationObserver | null = null;
  private rafId: number | null = null;
  private cursorX: number | null = null;
  private cursorY: number | null = null;
  private cursorMovedAt = 0;
  private cachedLight = false;
  private cachedReduced = false;
  private envCheckedAt = -10;
  private listenersBound = false;
  private hasEverDisposed = false;

  private ensureListeners(): void {
    if (this.listenersBound || typeof window === 'undefined') return;
    this.listenersBound = true;
    window.addEventListener(
      'mousemove',
      (ev) => {
        this.cursorX = ev.clientX;
        this.cursorY = ev.clientY;
        this.cursorMovedAt = performance.now() / 1000;
      },
      { passive: true }
    );
    window.addEventListener(
      'mouseleave',
      () => {
        this.cursorX = null;
        this.cursorY = null;
      },
      { passive: true }
    );
    document.addEventListener('visibilitychange', () => {
      this.envCheckedAt = -10;
      if (!document.hidden) {
        if (this.hasEverDisposed && document.body) {
          this.reviveSubtree(document.body);
        }
        if (this.actors.size > 0 && this.rafId === null) {
          this.schedule();
        }
      }
    });
    if (typeof MutationObserver !== 'undefined' && document.body) {
      this.mutationObserver = new MutationObserver((mutations) => {
        if (!this.hasEverDisposed) return;
        for (const m of mutations) {
          for (let i = 0; i < m.addedNodes.length; i += 1) {
            const node = m.addedNodes[i];
            if (node.nodeType !== 1) continue;
            const el = node as Element;
            if (el.tagName === 'CANVAS' && el.classList.contains('agent-avatar-canvas')) {
              this.reviveCanvas(el as HTMLCanvasElement);
            } else {
              this.reviveSubtree(el);
            }
          }
        }
      });
      this.mutationObserver.observe(document.body, { childList: true, subtree: true });
    }
    if (typeof IntersectionObserver !== 'undefined') {
      this.observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const actor = this.canvasToActor.get(entry.target);
            if (!actor) continue;
            if (entry.isIntersecting) {
              actor.inViewport = true;
            } else {
              // WebKit IntersectionObserver frequently misreports false inside CSS-scaled canvas worlds
              // or animated inspector drawers; verify against actual screen bounding rect before pausing.
              const rect = entry.target.getBoundingClientRect();
              const vw = window.innerWidth || 1440;
              const vh = window.innerHeight || 900;
              const inScreen =
                rect.width > 0 &&
                rect.height > 0 &&
                rect.right >= -180 &&
                rect.left <= vw + 180 &&
                rect.bottom >= -180 &&
                rect.top <= vh + 180;
              actor.inViewport = inScreen;
            }
          }
        },
        { rootMargin: '140px' }
      );
    }
    onCutoutReadyHook = () => {
      for (const actor of this.actors) {
        actor.lastRenderAt = 0;
      }
      if (!document.hidden && this.actors.size > 0 && this.rafId === null) {
        this.schedule();
      }
    };
  }

  private pruneDetached(nowPerfMs: number): void {
    for (const actor of [...this.actors]) {
      if (actor.canvas.isConnected) {
        actor.detachedAt = 0;
        continue;
      }
      if (actor.detachedAt === 0) {
        actor.detachedAt = nowPerfMs;
      }
      const detachedFor = nowPerfMs - actor.detachedAt;
      const shouldDispose = actor.observed
        ? detachedFor > 250
        : nowPerfMs - actor.mountedAt > 1200;
      if (shouldDispose) {
        this.observer?.unobserve(actor.canvas);
        actor.dispose();
        actor.observed = false;
        this.actors.delete(actor);
        this.hasEverDisposed = true;
      }
    }
  }

  /**
   * Revives a previously disposed canvas actor when a cached view subtree
   * (e.g. FleetView.root / GatewaysView.root) is re-attached back into the DOM.
   */
  reviveCanvas(canvas: HTMLCanvasElement): boolean {
    if (!canvas.isConnected) return false;
    const actor = this.canvasToActor.get(canvas);
    if (!actor) return false;
    const needsRevive = !this.actors.has(actor) || canvas.width === 0 || canvas.height === 0;
    if (!needsRevive) return false;
    actor.detachedAt = 0;
    actor.inViewport = true;
    actor.lastRenderAt = 0;
    actor.resizeCanvas(actor.config.sizePx);
    this.actors.add(actor);
    if (!actor.observed) {
      actor.observed = true;
      this.observer?.observe(canvas);
    }
    try {
      actor.render(
        performance.now() / 1000,
        Date.now(),
        this.cursorX,
        this.cursorY,
        this.cursorMovedAt,
        this.cachedLight,
        this.cachedReduced
      );
    } catch {
      // ignore layout race
    }
    if (this.rafId === null) {
      this.schedule();
    }
    return true;
  }

  reviveSubtree(root: ParentNode | null | undefined): number {
    if (!root) return 0;
    let revived = 0;
    if (
      typeof HTMLCanvasElement !== 'undefined' &&
      root instanceof HTMLCanvasElement &&
      root.classList.contains('agent-avatar-canvas')
    ) {
      if (this.reviveCanvas(root)) revived += 1;
      return revived;
    }
    const list =
      'getElementsByClassName' in root && typeof root.getElementsByClassName === 'function'
        ? root.getElementsByClassName('agent-avatar-canvas')
        : root.querySelectorAll('canvas.agent-avatar-canvas');
    for (let i = 0; i < list.length; i += 1) {
      const node = list[i];
      if (node && node.tagName === 'CANVAS') {
        if (this.reviveCanvas(node as HTMLCanvasElement)) revived += 1;
      }
    }
    return revived;
  }

  mount(canvas: HTMLCanvasElement, config: BotActorConfig): BotActor {
    this.ensureListeners();
    this.pruneDetached(performance.now());
    const actor = new BotActor(canvas, config);
    this.actors.add(actor);
    this.canvasToActor.set(canvas, actor);
    // Synchronously paint frame 0 so newly mounted canvas avatars never flash blank!
    try {
      actor.render(
        performance.now() / 1000,
        Date.now(),
        this.cursorX,
        this.cursorY,
        this.cursorMovedAt,
        this.cachedLight,
        this.cachedReduced
      );
    } catch {
      // ignore initial layout race
    }
    if (canvas.isConnected) {
      this.observer?.observe(canvas);
      actor.observed = true;
    }
    if (this.rafId === null) {
      this.schedule();
    }
    return actor;
  }

  private schedule(): void {
    if (this.rafId !== null) return;
    this.rafId = window.requestAnimationFrame(this.tick);
  }

  private readonly tick = (ts: number): void => {
    this.rafId = null;
    if (document.hidden) return;

    const now = ts / 1000;
    const nowMs = Date.now();
    // Poll theme & reduced-motion at most once per 1.5s (NEVER 3,600 times/sec!)
    if (now - this.envCheckedAt > 1.5) {
      this.cachedLight = isDocumentLight();
      this.cachedReduced = Boolean(
        window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      );
      this.envCheckedAt = now;
    }

    this.pruneDetached(ts);

    let visibleCount = 0;
    for (const actor of this.actors) {
      if (actor.canvas.isConnected && !actor.observed) {
        actor.observed = true;
        actor.inViewport = true;
        this.observer?.observe(actor.canvas);
      }
      if (actor.inViewport && actor.canvas.isConnected) visibleCount += 1;
    }

    for (const actor of [...this.actors]) {
      if (!actor.canvas.isConnected) continue;
      if (!actor.inViewport) continue;
      const minInterval = actor.getTargetIntervalSec(visibleCount);
      if (actor.lastRenderAt > 0 && now - actor.lastRenderAt < minInterval) {
        continue;
      }
      try {
        actor.render(
          now,
          nowMs,
          this.cursorX,
          this.cursorY,
          this.cursorMovedAt,
          this.cachedLight,
          this.cachedReduced
        );
      } catch {
        // Isolate actor render error so the shared rAF stage loop never stalls
      }
    }

    if (this.actors.size > 0) {
      this.schedule();
    }
  };
}

export const botStageDirector = new BotStageDirector();
