/**
 * AmbientOceanController — Top-Down Articulated ASCII Cell-Mosaic Marine Ecosystem.
 *
 * Inspired by generative bird's-eye ASCII ocean simulations:
 *  - 360-degree free-swimming articulated spine-kinematics creatures:
 *      * Great Hammerhead Shark (wide T-shaped cephalofoil, swept pectorals, lunate tail)
 *      * Reef / Mako Shark (torpedo snout, muscular undulating torso, crescent tail)
 *      * Manta Ray (graceful flapping diamond wings + cephalic lobes + whip tail)
 *      * Cohesive Boids Fish Schools (sardine & anchovy shoals parting around predators & cursor)
 *  - Uniform monospace cell-grid rasterizer (tonal cell block + contrasting ASCII density glyph
 *    inside core body cells, delicate bare micro-glyphs for soft fin edges & fading wake trails)
 *  - Click-triggered expanding ASCII sonar ripples across the grid
 *  - Theme-aware: crisp editorial charcoal-ink mosaic in Light mode; bioluminescent abyssal teal
 *    mosaic in Dark / Deep Ocean mode
 *  - Zero external dependencies, zero UI emojis, pointer-events: none, pauses on hidden/reduced-motion
 */

export type AmbientOceanMode = 'welcome' | 'ambient';

type CreatureSpecies = 'hammerhead' | 'reef' | 'manta';

interface MosaicPalette {
  isLight: boolean;
  isDeepOcean: boolean;
  /** RGB for core cell fill blocks (darkest core -> softer midtone) */
  tileCore: [number, number, number];
  tileMid: [number, number, number];
  /** Glyph color drawn inside solid tiles */
  glyphLight: string;
  /** Bare glyph color for soft edges, fin tips, wake dots & ripples */
  edgeGlyph: [number, number, number];
  /** Accent highlight for sonar ripples */
  sonarRgb: [number, number, number];
  welcomeAlpha: number;
  ambientAlpha: number;
}

interface SpineJoint {
  x: number;
  y: number;
}

interface MarineCreature {
  species: CreatureSpecies;
  joints: SpineJoint[];
  segLen: number;
  bodyScale: number;
  heading: number;
  turnRate: number;
  speed: number;
  cruiseSpeed: number;
  maxSpeed: number;
  swimPhase: number;
  swimFreq: number;
  wanderSeed: number;
  depthBias: number;
}

interface BoidFish {
  x: number;
  y: number;
  vx: number;
  vy: number;
  schoolId: number;
  cruise: number;
  maxSpeed: number;
  minSpeed: number;
  alignWeight: number;
  cohesionWeight: number;
  phase: number;
}

interface SonarRipple {
  x: number;
  y: number;
  radius: number;
  maxRadius: number;
  age: number;
  duration: number;
}

const CELL_W = 6;
const CELL_H = 7;
const MONO_FONT = '600 6.8px "JetBrains Mono", "SF Mono", Menlo, Consolas, ui-monospace, monospace';

// Calibrated ASCII character ramps (sparse -> dense)
const CORE_GLYPHS = ['.', ':', ';', '-', '=', '+', 'x', 'X', '%', '#', '@'] as const;
const EDGE_GLYPHS = ['.', '·', ':', ';', '-', '~'] as const;
const SONAR_GLYPHS = ['.', ':', '+', 'o', '~'] as const;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function wrapAngle(a: number): number {
  let r = a % (Math.PI * 2);
  if (r > Math.PI) r -= Math.PI * 2;
  if (r < -Math.PI) r += Math.PI * 2;
  return r;
}

function cellHash(col: number, row: number, tick: number): number {
  let h = Math.imul(col | 0, 374761393) ^ Math.imul(row | 0, 668265263) ^ Math.imul(tick | 0, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

// Divergence-free 2D curl-like ocean current field
function sampleOceanCurrent(x: number, y: number, t: number): { x: number; y: number } {
  const sx = x / 280 + t * 0.065;
  const sy = y / 310 - t * 0.05;
  const sd = (x + y) / 210 + t * 0.09;
  return {
    x: (-Math.sin(sx) * Math.sin(sy) + 0.45 * Math.cos(sd)) * 12,
    y: (-Math.cos(sx) * Math.cos(sy) - 0.45 * Math.sin(sd)) * 9,
  };
}

function readPalette(): MosaicPalette {
  const isLight = document.documentElement.getAttribute('data-theme') === 'light';
  const isDeepOcean = document.documentElement.getAttribute('data-palette') === 'deep-ocean';
  if (isLight && isDeepOcean) {
    return {
      isLight: true,
      isDeepOcean: true,
      tileCore: [22, 46, 56],
      tileMid: [58, 92, 102],
      glyphLight: '#f2f7f6',
      edgeGlyph: [32, 66, 78],
      sonarRgb: [14, 116, 144],
      welcomeAlpha: 0.90,
      ambientAlpha: 0.34,
    };
  }
  if (isLight) {
    return {
      isLight: true,
      isDeepOcean: false,
      tileCore: [34, 38, 43],
      tileMid: [86, 94, 104],
      glyphLight: '#f7f6f2',
      edgeGlyph: [54, 60, 68],
      sonarRgb: [14, 116, 144],
      welcomeAlpha: 0.86,
      ambientAlpha: 0.30,
    };
  }
  if (isDeepOcean) {
    return {
      isLight: false,
      isDeepOcean: true,
      tileCore: [18, 92, 112],
      tileMid: [38, 148, 174],
      glyphLight: '#e0f9ff',
      edgeGlyph: [103, 232, 249],
      sonarRgb: [34, 211, 238],
      welcomeAlpha: 0.94,
      ambientAlpha: 0.40,
    };
  }
  return {
    isLight: false,
    isDeepOcean: false,
    tileCore: [36, 72, 106],
    tileMid: [68, 128, 172],
    glyphLight: '#e6f4ff',
    edgeGlyph: [125, 211, 252],
    sonarRgb: [56, 189, 248],
    welcomeAlpha: 0.90,
    ambientAlpha: 0.36,
  };
}

export class AmbientOceanController {
  private readonly container: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D | null;

  private enabled = true;
  private mode: AmbientOceanMode = 'welcome';
  private currentAlpha = 0.88;

  private width = 0;
  private height = 0;
  private dpr = 1;
  private cols = 0;
  private rows = 0;
  private density = new Float32Array(0);
  private wake = new Float32Array(0);
  private palette: MosaicPalette = readPalette();

  private rafId: number | null = null;
  private lastTs = 0;
  private elapsed = 0;
  private reducedMotion = false;

  private mouseX = -9999;
  private mouseY = -9999;
  private mouseActive = false;

  private creatures: MarineCreature[] = [];
  private fish: BoidFish[] = [];
  private ripples: SonarRipple[] = [];

  private readonly resizeObserver: ResizeObserver | null;
  private readonly themeObserver: MutationObserver | null;
  private readonly onVisibilityBound: () => void;
  private readonly onMouseMoveBound: (ev: MouseEvent) => void;
  private readonly onMouseLeaveBound: () => void;
  private readonly onClickBound: (ev: MouseEvent) => void;
  private readonly motionMedia: MediaQueryList | null;
  private readonly onMotionChangeBound: () => void;

  constructor(container: HTMLElement, initialEnabled = true) {
    this.container = container;
    this.enabled = initialEnabled;
    this.currentAlpha = this.palette.welcomeAlpha;

    const canvas = document.createElement('canvas');
    canvas.className = 'ambient-ocean-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    if (container.firstChild) {
      container.insertBefore(canvas, container.firstChild);
    } else {
      container.appendChild(canvas);
    }
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');

    this.motionMedia =
      typeof window !== 'undefined' && window.matchMedia
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;
    this.reducedMotion = Boolean(this.motionMedia?.matches);
    this.onMotionChangeBound = () => {
      this.reducedMotion = Boolean(this.motionMedia?.matches);
      this.syncLoop();
    };
    this.motionMedia?.addEventListener?.('change', this.onMotionChangeBound);

    this.onVisibilityBound = () => this.syncLoop();
    document.addEventListener('visibilitychange', this.onVisibilityBound);

    this.onMouseMoveBound = (ev: MouseEvent) => {
      if (!this.enabled) return;
      const rect = this.container.getBoundingClientRect();
      this.mouseX = ev.clientX - rect.left;
      this.mouseY = ev.clientY - rect.top;
      this.mouseActive = true;
    };
    this.onMouseLeaveBound = () => {
      this.mouseActive = false;
      this.mouseX = -9999;
      this.mouseY = -9999;
    };
    this.onClickBound = (ev: MouseEvent) => {
      if (!this.enabled || this.reducedMotion) return;
      const target = ev.target as HTMLElement | null;
      if (target && target.closest('button, a, input, textarea, select, pre, code, .msg-card')) {
        return;
      }
      const rect = this.container.getBoundingClientRect();
      const x = ev.clientX - rect.left;
      const y = ev.clientY - rect.top;
      if (x >= 0 && y >= 0 && x <= this.width && y <= this.height) {
        this.emitSonarRipple(x, y);
      }
    };
    this.container.addEventListener('mousemove', this.onMouseMoveBound, { passive: true });
    this.container.addEventListener('mouseleave', this.onMouseLeaveBound, { passive: true });
    this.container.addEventListener('click', this.onClickBound, { passive: true });

    this.themeObserver =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            this.palette = readPalette();
            if (this.reducedMotion && this.enabled) {
              this.currentAlpha = this.getTargetAlpha();
              this.drawFrame();
            }
          })
        : null;
    this.themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-palette'],
    });

    this.resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            this.resize();
            this.syncLoop();
          })
        : null;
    this.resizeObserver?.observe(this.container);

    this.resize();
    this.seedEntities();
    this.syncVisibilityClass();
    this.syncLoop();
  }

  private getTargetAlpha(): number {
    return this.mode === 'welcome' ? this.palette.welcomeAlpha : this.palette.ambientAlpha;
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    this.syncVisibilityClass();
    this.syncLoop();
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setMode(mode: AmbientOceanMode): void {
    this.mode = mode;
    if (this.reducedMotion && this.enabled) {
      this.currentAlpha = this.getTargetAlpha();
      this.drawFrame();
    }
  }

  emitSonarRipple(x?: number, y?: number): void {
    if (!this.enabled || this.width < 48 || this.height < 48) return;
    const rx = typeof x === 'number' ? x : this.width * 0.5;
    const ry = typeof y === 'number' ? y : this.height * 0.5;
    this.ripples.push({
      x: rx,
      y: ry,
      radius: 10,
      maxRadius: Math.min(240, Math.max(130, Math.min(this.width, this.height) * 0.30)),
      age: 0,
      duration: 1.45,
    });
    if (this.ripples.length > 5) {
      this.ripples.shift();
    }
  }

  private syncVisibilityClass(): void {
    this.canvas.classList.toggle('is-hidden', !this.enabled);
  }

  private resize(): void {
    const w = Math.max(0, Math.floor(this.container.clientWidth));
    const h = Math.max(0, Math.floor(this.container.clientHeight));
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.canvas.width = Math.max(1, Math.floor(w * this.dpr));
    this.canvas.height = Math.max(1, Math.floor(h * this.dpr));

    const nextCols = Math.max(1, Math.ceil(w / CELL_W));
    const nextRows = Math.max(1, Math.ceil(h / CELL_H));
    if (nextCols !== this.cols || nextRows !== this.rows) {
      this.cols = nextCols;
      this.rows = nextRows;
      this.density = new Float32Array(nextCols * nextRows);
      this.wake = new Float32Array(nextCols * nextRows);
    }

    if (this.creatures.length === 0 && w > 80 && h > 80) {
      this.seedEntities();
    }
    if (this.reducedMotion && this.enabled && w > 40 && h > 40) {
      this.drawFrame();
    }
  }

  private createCreature(
    species: CreatureSpecies,
    startX: number,
    startY: number,
    heading: number,
    bodyScale: number,
    wanderSeed: number
  ): MarineCreature {
    const jointCount = species === 'manta' ? 18 : species === 'hammerhead' ? 20 : 18;
    const segLen = (species === 'hammerhead' ? 11.5 : species === 'manta' ? 9.5 : 9.8) * bodyScale;
    const joints: SpineJoint[] = [];
    for (let i = 0; i < jointCount; i += 1) {
      joints.push({
        x: startX - Math.cos(heading) * i * segLen,
        y: startY - Math.sin(heading) * i * segLen,
      });
    }
    const cruiseSpeed = species === 'hammerhead' ? 42 : species === 'manta' ? 35 : 50;
    return {
      species,
      joints,
      segLen,
      bodyScale,
      heading,
      turnRate: 0,
      speed: cruiseSpeed,
      cruiseSpeed,
      maxSpeed: cruiseSpeed * 1.48,
      swimPhase: wanderSeed * 2.1,
      swimFreq: species === 'manta' ? 2.4 : species === 'hammerhead' ? 3.5 : 4.2,
      wanderSeed,
      depthBias: species === 'hammerhead' ? 1.0 : species === 'manta' ? 0.92 : 0.88,
    };
  }

  private seedEntities(): void {
    const w = Math.max(760, this.width || 1100);
    const h = Math.max(480, this.height || 680);

    // 4 signature top-down articulated creatures positioned in open visual flanks & bands
    this.creatures = [
      // Hero Great Hammerhead Shark patrolling the open right flank downward
      this.createCreature('hammerhead', w * 0.87, h * 0.36, Math.PI * 0.54, 1.12, 1.1),
      // Sleek Reef Shark gliding upward along the open left flank
      this.createCreature('reef', w * 0.13, h * 0.44, -Math.PI * 0.44, 0.98, 2.7),
      // Graceful Manta Ray banking across the open lower ocean band
      this.createCreature('manta', w * 0.46, h * 0.86, 0.10, 1.02, 4.3),
      // Second Reef Shark cruising upper-left/center toward right
      this.createCreature('reef', w * 0.28, h * 0.14, 0.18, 0.80, 5.9),
    ];

    // 2 dense cohesive Boids fish schools (36 fish total)
    this.fish = [];
    const schools = [
      { count: 20, cx: w * 0.72, cy: h * 0.14, dirX: -0.95, dirY: 0.12, cruise: 56, maxSpeed: 96, align: 1.7, coh: 1.5 },
      { count: 16, cx: w * 0.18, cy: h * 0.82, dirX: 0.92, dirY: -0.18, cruise: 52, maxSpeed: 90, align: 1.9, coh: 1.3 },
    ];
    schools.forEach((sc, schoolId) => {
      for (let i = 0; i < sc.count; i += 1) {
        const ang = (i / sc.count) * Math.PI * 2;
        const rad = 12 + (i % 5) * 9;
        this.fish.push({
          x: sc.cx + Math.cos(ang) * rad,
          y: sc.cy + Math.sin(ang) * rad * 0.7,
          vx: sc.dirX * sc.cruise,
          vy: sc.dirY * sc.cruise,
          schoolId,
          cruise: sc.cruise + (i % 3) * 4,
          maxSpeed: sc.maxSpeed,
          minSpeed: 24,
          alignWeight: sc.align,
          cohesionWeight: sc.coh,
          phase: schoolId * 2.4 + i * 0.65,
        });
      }
    });

    this.ripples = [];
  }

  private canAnimate(): boolean {
    return (
      this.enabled &&
      !document.hidden &&
      this.canvas.isConnected &&
      this.container.offsetParent !== null &&
      this.width >= 48 &&
      this.height >= 48
    );
  }

  private syncLoop(): void {
    if (!this.canAnimate()) {
      if (this.rafId !== null) {
        window.cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      return;
    }
    if (this.reducedMotion) {
      if (this.rafId !== null) {
        window.cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      this.currentAlpha = this.getTargetAlpha();
      this.drawFrame();
      return;
    }
    if (this.rafId !== null) return;
    this.lastTs = performance.now();
    const tick = (now: number) => {
      this.rafId = null;
      if (!this.canAnimate() || this.reducedMotion) return;
      const elapsedMs = now - this.lastTs;
      // Smooth ~30fps cap keeps WindowServer/GPU usage ultra-low while motion stays silky
      if (elapsedMs >= 32) {
        const dt = Math.min(0.06, Math.max(0.001, elapsedMs / 1000));
        this.lastTs = now;
        this.step(dt);
        this.drawFrame();
      }
      this.rafId = window.requestAnimationFrame(tick);
    };
    this.rafId = window.requestAnimationFrame(tick);
  }

  private step(dt: number): void {
    this.elapsed += dt;
    const targetAlpha = this.getTargetAlpha();
    this.currentAlpha += (targetAlpha - this.currentAlpha) * Math.min(1, dt * 4.5);

    const w = this.width;
    const h = this.height;
    const pace = this.mode === 'welcome' ? 1.0 : 0.72;

    // 1. Decay wake trail smoothly
    const wakeDecay = Math.pow(0.24, dt);
    for (let i = 0; i < this.wake.length; i += 1) {
      const v = this.wake[i] * wakeDecay;
      this.wake[i] = v < 0.015 ? 0 : v;
    }

    // 2. Step articulated 360-degree marine creatures
    for (const c of this.creatures) {
      const head = c.joints[0];
      const cur = sampleOceanCurrent(head.x, head.y, this.elapsed);

      // Gentle organic wandering turn
      let desiredTurn =
        Math.sin(this.elapsed * 0.42 + c.wanderSeed) * 0.36 +
        Math.cos(this.elapsed * 0.23 + c.wanderSeed * 1.7) * 0.24;

      // Softly steer back into the ocean arena when nearing borders
      const margin = 84;
      if (head.x < margin || head.x > w - margin || head.y < margin || head.y > h - margin) {
        const toCenter = Math.atan2(h * 0.5 - head.y, w * 0.5 - head.x);
        const diff = wrapAngle(toCenter - c.heading);
        desiredTurn += clamp(diff * 1.45, -1.35, 1.35);
      }

      // Sharks gently bank toward nearby fish shoals
      if (c.species !== 'manta' && this.fish.length > 0) {
        let nearest: BoidFish | null = null;
        let bestDist = 260;
        for (const f of this.fish) {
          const d = Math.hypot(f.x - head.x, f.y - head.y);
          if (d > 48 && d < bestDist) {
            bestDist = d;
            nearest = f;
          }
        }
        if (nearest) {
          const toPrey = Math.atan2(nearest.y - head.y, nearest.x - head.x);
          desiredTurn += clamp(wrapAngle(toPrey - c.heading) * 0.45, -0.55, 0.55);
        }
      }

      // Subtle avoidance of other large creatures
      for (const other of this.creatures) {
        if (other === c) continue;
        const oh = other.joints[0];
        const dx = head.x - oh.x;
        const dy = head.y - oh.y;
        const d = Math.hypot(dx, dy);
        if (d > 1 && d < 165) {
          const away = Math.atan2(dy, dx);
          desiredTurn += clamp(wrapAngle(away - c.heading) * 0.9, -0.9, 0.9);
        }
      }

      // Graceful deflection around user's mouse cursor
      if (this.mouseActive) {
        const dx = head.x - this.mouseX;
        const dy = head.y - this.mouseY;
        const d = Math.hypot(dx, dy);
        if (d > 1 && d < 155) {
          const away = Math.atan2(dy, dx);
          desiredTurn += clamp(wrapAngle(away - c.heading) * 1.2, -1.2, 1.2);
        }
      }

      c.turnRate += (desiredTurn - c.turnRate) * Math.min(1, dt * 2.8);
      c.heading = wrapAngle(c.heading + c.turnRate * dt);

      const targetSpd = c.cruiseSpeed * pace * (1 + 0.12 * Math.sin(this.elapsed * 0.7 + c.wanderSeed));
      c.speed += (targetSpd - c.speed) * Math.min(1, dt * 2.4);
      c.swimPhase += dt * c.swimFreq * pace;

      // Advance head + slight yaw sway
      const headSway = Math.sin(c.swimPhase) * (c.species === 'manta' ? 0.03 : 0.08);
      head.x += (Math.cos(c.heading + headSway) * c.speed + cur.x * 0.25) * dt;
      head.y += (Math.sin(c.heading + headSway) * c.speed + cur.y * 0.25) * dt;

      // Soft wrap if pushed way offscreen during window resize
      const pad = 220;
      if (head.x < -pad) head.x = w + pad * 0.5;
      if (head.x > w + pad) head.x = -pad * 0.5;
      if (head.y < -pad) head.y = h + pad * 0.5;
      if (head.y > h + pad) head.y = -pad * 0.5;

      // Follow-the-leader IK spine propagation + traveling S-curve swim undulation
      const total = c.joints.length;
      for (let i = 1; i < total; i += 1) {
        const prev = c.joints[i - 1];
        const curr = c.joints[i];
        const s = i / (total - 1);
        const dx = curr.x - prev.x;
        const dy = curr.y - prev.y;
        const segAngle = Math.atan2(dy, dx);
        // Subtle lateral swim bend grows toward the tail
        const bendAmp =
          c.species === 'manta'
            ? (s > 0.55 ? (s - 0.55) * 0.14 : 0.02)
            : 0.025 + Math.pow(s, 1.55) * 0.16;
        const bend = Math.sin(c.swimPhase - s * 4.4) * bendAmp;
        const targetAngle = segAngle + bend * dt * 7.5;
        curr.x = prev.x + Math.cos(targetAngle) * c.segLen;
        curr.y = prev.y + Math.sin(targetAngle) * c.segLen;
      }
    }

    // 3. Step expanding click sonar ripples
    for (let i = this.ripples.length - 1; i >= 0; i -= 1) {
      const rp = this.ripples[i];
      rp.age += dt;
      const t = Math.min(1, rp.age / rp.duration);
      rp.radius = 10 + (rp.maxRadius - 10) * (1 - Math.pow(1 - t, 2.3));
      if (rp.age >= rp.duration) {
        this.ripples.splice(i, 1);
      }
    }

    // 4. Step cohesive Boids fish schools
    for (let i = 0; i < this.fish.length; i += 1) {
      const f = this.fish[i];
      const cur = sampleOceanCurrent(f.x, f.y, this.elapsed);
      let sepX = 0;
      let sepY = 0;
      let aliX = 0;
      let aliY = 0;
      let cohX = 0;
      let cohY = 0;
      let neighbors = 0;

      for (let j = 0; j < this.fish.length; j += 1) {
        if (i === j) continue;
        const o = this.fish[j];
        if (o.schoolId !== f.schoolId) continue;
        const dx = o.x - f.x;
        const dy = o.y - f.y;
        const d = Math.hypot(dx, dy);
        if (d > 0.1 && d < 88) {
          neighbors += 1;
          aliX += o.vx;
          aliY += o.vy;
          cohX += o.x;
          cohY += o.y;
          if (d < 22) {
            const push = (1 - d / 22) * 58;
            sepX -= (dx / d) * push;
            sepY -= (dy / d) * push;
          }
        }
      }

      let ax = cur.x * 0.45;
      let ay = cur.y * 0.45;
      if (neighbors > 0) {
        aliX /= neighbors;
        aliY /= neighbors;
        cohX = cohX / neighbors - f.x;
        cohY = cohY / neighbors - f.y;
        ax += (aliX - f.vx) * 0.55 * f.alignWeight + cohX * 0.55 * f.cohesionWeight + sepX * 1.4;
        ay += (aliY - f.vy) * 0.55 * f.alignWeight + cohY * 0.55 * f.cohesionWeight + sepY * 1.4;
      }

      // Soft edge steering
      const margin = 64;
      if (f.x < margin) ax += (margin - f.x) * 2.2;
      if (f.x > w - margin) ax -= (f.x - (w - margin)) * 2.2;
      if (f.y < margin) ay += (margin - f.y) * 2.2;
      if (f.y > h - margin) ay -= (f.y - (h - margin)) * 2.2;

      // Evasion from sharks & manta rays
      for (const c of this.creatures) {
        const ch = c.joints[1] || c.joints[0];
        const dx = f.x - ch.x;
        const dy = f.y - ch.y;
        const d = Math.hypot(dx, dy);
        if (d > 1 && d < 140) {
          const panic = (1 - d / 140) * 220;
          ax += (dx / d) * panic;
          ay += (dy / d) * panic;
        }
      }

      // Evasion from mouse cursor
      if (this.mouseActive) {
        const dx = f.x - this.mouseX;
        const dy = f.y - this.mouseY;
        const d = Math.hypot(dx, dy);
        if (d > 1 && d < 130) {
          const push = (1 - d / 130) * 190;
          ax += (dx / d) * push;
          ay += (dy / d) * push;
        }
      }

      // Scatter from sonar ripples
      for (const rp of this.ripples) {
        const dx = f.x - rp.x;
        const dy = f.y - rp.y;
        const d = Math.hypot(dx, dy);
        const ringDelta = Math.abs(d - rp.radius);
        if (d > 1 && ringDelta < 34) {
          const factor = (1 - ringDelta / 34) * (1 - rp.age / rp.duration);
          ax += (dx / d) * factor * 180;
          ay += (dy / d) * factor * 180;
        }
      }

      f.vx += ax * dt;
      f.vy += ay * dt;
      const spd = Math.hypot(f.vx, f.vy);
      const maxS = f.maxSpeed * pace;
      const minS = f.minSpeed * pace;
      if (spd > maxS && spd > 0.01) {
        f.vx = (f.vx / spd) * maxS;
        f.vy = (f.vy / spd) * maxS;
      } else if (spd < minS && spd > 0.01) {
        f.vx = (f.vx / spd) * minS;
        f.vy = (f.vy / spd) * minS;
      }
      f.x += f.vx * dt;
      f.y += f.vy * dt;
    }
  }

  private stampDisc(px: number, py: number, radiusPx: number, strength: number, leaveWake = 0): void {
    const minC = Math.max(0, Math.floor((px - radiusPx - 2) / CELL_W));
    const maxC = Math.min(this.cols - 1, Math.ceil((px + radiusPx + 2) / CELL_W));
    const minR = Math.max(0, Math.floor((py - radiusPx - 2) / CELL_H));
    const maxR = Math.min(this.rows - 1, Math.ceil((py + radiusPx + 2) / CELL_H));
    const r2 = Math.max(4, radiusPx * radiusPx);

    for (let r = minR; r <= maxR; r += 1) {
      const cy = (r + 0.5) * CELL_H;
      const dy = cy - py;
      const dy2 = dy * dy;
      const rowOff = r * this.cols;
      for (let c = minC; c <= maxC; c += 1) {
        const cx = (c + 0.5) * CELL_W;
        const dx = cx - px;
        const d2 = dx * dx + dy2;
        if (d2 >= r2) continue;
        const norm = 1 - Math.sqrt(d2 / r2);
        const val = strength * (0.28 + 0.72 * Math.pow(norm, 0.75));
        const idx = rowOff + c;
        if (val > this.density[idx]) {
          this.density[idx] = val;
        }
        if (leaveWake > 0 && val * leaveWake > this.wake[idx]) {
          this.wake[idx] = Math.min(0.45, val * leaveWake);
        }
      }
    }
  }

  private stampCapsule(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    r0: number,
    r1: number,
    strength: number,
    leaveWake = 0
  ): void {
    const dist = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(2, Math.ceil(dist / 3.8));
    for (let k = 0; k <= steps; k += 1) {
      const t = k / steps;
      const x = x0 + (x1 - x0) * t;
      const y = y0 + (y1 - y0) * t;
      const rad = r0 + (r1 - r0) * t;
      this.stampDisc(x, y, rad, strength * (1 - t * 0.18), leaveWake);
    }
  }

  private rasterizeCreature(c: MarineCreature): void {
    const joints = c.joints;
    const n = joints.length;
    const sc = c.bodyScale;
    const depth = c.depthBias;

    const getFrame = (idx: number) => {
      const a = joints[Math.max(0, idx - 1)];
      const b = joints[Math.min(n - 1, idx + 1)];
      const dx = a.x - b.x;
      const dy = a.y - b.y;
      const len = Math.max(0.001, Math.hypot(dx, dy));
      // tx, ty points FORWARD toward head; nx, ny is right-hand normal
      const tx = dx / len;
      const ty = dy / len;
      return { x: joints[idx].x, y: joints[idx].y, tx, ty, nx: -ty, ny: tx };
    };

    if (c.species === 'hammerhead') {
      // 1. Wide iconic T-shaped cephalofoil hammer at joint 0..1
      const head = getFrame(0);
      const hammerHalfSpan = 30 * sc;
      const hx0 = head.x - head.nx * hammerHalfSpan;
      const hy0 = head.y - head.ny * hammerHalfSpan;
      const hx1 = head.x + head.nx * hammerHalfSpan;
      const hy1 = head.y + head.ny * hammerHalfSpan;
      this.stampCapsule(hx0, hy0, hx1, hy1, 7.5 * sc, 7.5 * sc, 0.96 * depth, 0.14);

      // 2. Muscular tapered shark body along spine
      for (let i = 0; i < n - 1; i += 1) {
        const s = i / (n - 1);
        const wFactor =
          s < 0.14
            ? 0.56 + (s / 0.14) * 0.36
            : s < 0.38
              ? 0.92 + Math.sin(((s - 0.14) / 0.24) * Math.PI) * 0.22
              : Math.max(0.18, 0.92 * Math.pow(1 - (s - 0.38) / 0.62, 1.35));
        const r = 14.5 * sc * wFactor;
        this.stampDisc(joints[i].x, joints[i].y, r, (0.98 - s * 0.22) * depth, s > 0.72 ? 0.22 : 0.08);
      }

      // 3. Long swept-back pectoral fins at ~28% body length
      const pec = getFrame(Math.round(n * 0.28));
      for (const side of [-1, 1]) {
        const tipX = pec.x + pec.nx * side * 42 * sc - pec.tx * 24 * sc;
        const tipY = pec.y + pec.ny * side * 42 * sc - pec.ty * 24 * sc;
        this.stampCapsule(pec.x, pec.y, tipX, tipY, 10.5 * sc, 3.6 * sc, 0.88 * depth, 0.16);
      }

      // 4. Pelvic fins at ~60%
      const pel = getFrame(Math.round(n * 0.60));
      for (const side of [-1, 1]) {
        const tipX = pel.x + pel.nx * side * 17 * sc - pel.tx * 11 * sc;
        const tipY = pel.y + pel.ny * side * 17 * sc - pel.ty * 11 * sc;
        this.stampCapsule(pel.x, pel.y, tipX, tipY, 5.5 * sc, 2.5 * sc, 0.76 * depth, 0.12);
      }

      // 5. Forked lunate caudal tail fin at end
      const tail = getFrame(n - 2);
      const upperX = tail.x + tail.nx * 24 * sc - tail.tx * 20 * sc;
      const upperY = tail.y + tail.ny * 24 * sc - tail.ty * 20 * sc;
      const lowerX = tail.x - tail.nx * 19 * sc - tail.tx * 16 * sc;
      const lowerY = tail.y - tail.ny * 19 * sc - tail.ty * 16 * sc;
      this.stampCapsule(tail.x, tail.y, upperX, upperY, 5.6 * sc, 2.6 * sc, 0.88 * depth, 0.34);
      this.stampCapsule(tail.x, tail.y, lowerX, lowerY, 5.0 * sc, 2.4 * sc, 0.82 * depth, 0.30);
      return;
    }

    if (c.species === 'manta') {
      // 1. Sweeping diamond wings with traveling flap wave
      const wingCenter = getFrame(4);
      const flapA = Math.sin(c.swimPhase) * 0.16;
      const flapB = Math.sin(c.swimPhase - 0.8) * 0.22;
      const wingSpan = 52 * sc;
      for (const side of [-1, 1]) {
        const steps = 10;
        for (let k = 1; k <= steps; k += 1) {
          const u = k / steps;
          const chordForward = (1 - u) * 14 * sc - u * 16 * sc + flapA * u * 10 * sc;
          const spanOut = side * u * wingSpan * (1 - Math.abs(flapB) * 0.12);
          const wx = wingCenter.x + wingCenter.nx * spanOut + wingCenter.tx * chordForward;
          const wy = wingCenter.y + wingCenter.ny * spanOut + wingCenter.ty * chordForward;
          const chordR = (1 - u * 0.76) * 18 * sc;
          this.stampDisc(wx, wy, chordR, (0.94 - u * 0.26) * depth, u > 0.65 ? 0.26 : 0.10);
        }
      }
      // 2. Cephalic horn lobes at front
      const nose = getFrame(1);
      for (const side of [-1, 1]) {
        const lx = nose.x + nose.nx * side * 11 * sc + nose.tx * 14 * sc;
        const ly = nose.y + nose.ny * side * 11 * sc + nose.ty * 14 * sc;
        this.stampCapsule(
          nose.x + nose.nx * side * 7 * sc,
          nose.y + nose.ny * side * 7 * sc,
          lx,
          ly,
          4.5 * sc,
          2.6 * sc,
          0.84 * depth,
          0.08
        );
      }
      // 3. Central diamond body & long slender whip tail
      for (let i = 0; i < n; i += 1) {
        const s = i / (n - 1);
        const r = s < 0.45 ? (12 - s * 10) * sc : Math.max(2.6 * sc, (7.5 - (s - 0.45) * 11) * sc);
        this.stampDisc(joints[i].x, joints[i].y, r, (0.95 - s * 0.32) * depth, s > 0.55 ? 0.28 : 0.08);
      }
      return;
    }

    // Default: Reef / Mako Shark (pointed snout, torpedo torso, swept pectorals, crescent tail)
    for (let i = 0; i < n - 1; i += 1) {
      const s = i / (n - 1);
      const wFactor =
        s < 0.22
          ? 0.26 + Math.pow(s / 0.22, 0.72) * 0.74
          : Math.max(0.16, Math.pow(1 - (s - 0.22) / 0.78, 1.32));
      const r = 13.5 * sc * wFactor;
      this.stampDisc(joints[i].x, joints[i].y, r, (0.96 - s * 0.22) * depth, s > 0.72 ? 0.24 : 0.08);
    }

    const pec = getFrame(Math.round(n * 0.30));
    for (const side of [-1, 1]) {
      const tipX = pec.x + pec.nx * side * 34 * sc - pec.tx * 21 * sc;
      const tipY = pec.y + pec.ny * side * 34 * sc - pec.ty * 21 * sc;
      this.stampCapsule(pec.x, pec.y, tipX, tipY, 9.2 * sc, 3.2 * sc, 0.86 * depth, 0.16);
    }

    const pel = getFrame(Math.round(n * 0.62));
    for (const side of [-1, 1]) {
      const tipX = pel.x + pel.nx * side * 14 * sc - pel.tx * 9 * sc;
      const tipY = pel.y + pel.ny * side * 14 * sc - pel.ty * 9 * sc;
      this.stampCapsule(pel.x, pel.y, tipX, tipY, 4.8 * sc, 2.2 * sc, 0.74 * depth, 0.12);
    }

    const tail = getFrame(n - 2);
    const upperX = tail.x + tail.nx * 20 * sc - tail.tx * 18 * sc;
    const upperY = tail.y + tail.ny * 20 * sc - tail.ty * 18 * sc;
    const lowerX = tail.x - tail.nx * 15 * sc - tail.tx * 13 * sc;
    const lowerY = tail.y - tail.ny * 15 * sc - tail.ty * 13 * sc;
    this.stampCapsule(tail.x, tail.y, upperX, upperY, 4.8 * sc, 2.3 * sc, 0.86 * depth, 0.32);
    this.stampCapsule(tail.x, tail.y, lowerX, lowerY, 4.2 * sc, 2.1 * sc, 0.78 * depth, 0.26);
  }

  private rasterizeFish(): void {
    for (const f of this.fish) {
      const spd = Math.max(0.01, Math.hypot(f.vx, f.vy));
      const tx = f.vx / spd;
      const ty = f.vy / spd;
      // Sleek 2-3 cell darting sardine body + delicate wake tail
      this.stampDisc(f.x, f.y, 4.6, 0.82, 0.28);
      this.stampDisc(f.x - tx * 6.5, f.y - ty * 6.5, 3.4, 0.56, 0.34);
    }
  }

  private drawFrame(): void {
    const ctx = this.ctx;
    if (!ctx || this.width < 48 || this.height < 48 || this.cols === 0 || this.rows === 0) return;
    const w = this.width;
    const h = this.height;
    const pal = this.palette;
    const master = this.currentAlpha;

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    if (master <= 0.01) {
      ctx.restore();
      return;
    }

    // Clear per-frame density grid & rasterize all creatures + Boids schools
    this.density.fill(0);
    for (const c of this.creatures) {
      this.rasterizeCreature(c);
    }
    this.rasterizeFish();

    // Render cell-grid ASCII halftone mosaic
    ctx.font = MONO_FONT;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const shimmerTick = Math.floor(this.elapsed * 3.5);
    const [cr, cg, cb] = pal.tileCore;
    const [mr, mg, mb] = pal.tileMid;
    const [er, eg, eb] = pal.edgeGlyph;

    for (let r = 0; r < this.rows; r += 1) {
      const rowOff = r * this.cols;
      const py = r * CELL_H;
      const cy = py + CELL_H * 0.5;

      for (let c = 0; c < this.cols; c += 1) {
        const idx = rowOff + c;
        const d = this.density[idx];
        const wk = this.wake[idx];
        if (d < 0.06 && wk < 0.05) continue;

        const px = c * CELL_W;
        const cx = px + CELL_W * 0.5;

        // Horizontal edge soft vignette so creatures emerge & fade gracefully
        const edgeFade = Math.min(1, Math.min(cx / 56, (w - cx) / 56));
        if (edgeFade <= 0.02) continue;

        if (d >= 0.28) {
          // Core ASCII mosaic block: solid tonal square + contrasting character centered inside
          const t = clamp((d - 0.28) / 0.72, 0, 1);
          const jitter = cellHash(c, r, shimmerTick);
          const rr = Math.round(mr + (cr - mr) * t);
          const gg = Math.round(mg + (cg - mg) * t);
          const bb = Math.round(mb + (cb - mb) * t);
          const tileAlpha = master * edgeFade * (0.54 + t * 0.44);

          ctx.fillStyle = `rgba(${rr},${gg},${bb},${tileAlpha.toFixed(3)})`;
          ctx.fillRect(px + 0.35, py + 0.35, CELL_W - 0.7, CELL_H - 0.7);

          const glyphIdx = Math.min(
            CORE_GLYPHS.length - 1,
            Math.floor(clamp(t * 0.78 + jitter * 0.34, 0, 0.999) * CORE_GLYPHS.length)
          );
          ctx.fillStyle = pal.glyphLight;
          ctx.globalAlpha = master * edgeFade * (0.68 + t * 0.30);
          ctx.fillText(CORE_GLYPHS[glyphIdx], cx, cy + 0.3);
          ctx.globalAlpha = 1;
        } else {
          // Soft silhouette rim or delicate fading wake trail (bare fine character, no solid block)
          const level = Math.max(d, wk);
          const jitter = cellHash(c, r, shimmerTick);
          const gIdx = Math.min(
            EDGE_GLYPHS.length - 1,
            Math.floor(clamp(level * 2.1 + jitter * 0.35, 0, 0.999) * EDGE_GLYPHS.length)
          );
          const a = master * edgeFade * clamp(level * 1.45, 0.06, 0.58);
          ctx.fillStyle = `rgba(${er},${eg},${eb},${a.toFixed(3)})`;
          ctx.fillText(EDGE_GLYPHS[gIdx], cx, cy + 0.3);
        }
      }
    }

    // Render click-triggered ASCII sonar ripples snapped onto the grid
    if (this.ripples.length > 0) {
      const [sr, sg, sb] = pal.sonarRgb;
      for (const rp of this.ripples) {
        const lifeFrac = Math.max(0, 1 - rp.age / rp.duration);
        const pts = Math.max(16, Math.floor((rp.radius * Math.PI * 2) / 14));
        for (let k = 0; k < pts; k += 1) {
          const ang = (k / pts) * Math.PI * 2 + rp.age * 0.6;
          const gx = Math.floor((rp.x + Math.cos(ang) * rp.radius) / CELL_W) * CELL_W + CELL_W * 0.5;
          const gy = Math.floor((rp.y + Math.sin(ang) * rp.radius) / CELL_H) * CELL_H + CELL_H * 0.5;
          const glyph = SONAR_GLYPHS[(k + shimmerTick) % SONAR_GLYPHS.length];
          ctx.fillStyle = `rgba(${sr},${sg},${sb},${(master * lifeFrac * 0.72).toFixed(3)})`;
          ctx.fillText(glyph, gx, gy + 0.3);
        }
      }
    }

    ctx.restore();
  }

  destroy(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.resizeObserver?.disconnect();
    this.themeObserver?.disconnect();
    document.removeEventListener('visibilitychange', this.onVisibilityBound);
    this.container.removeEventListener('mousemove', this.onMouseMoveBound);
    this.container.removeEventListener('mouseleave', this.onMouseLeaveBound);
    this.container.removeEventListener('click', this.onClickBound);
    this.motionMedia?.removeEventListener?.('change', this.onMotionChangeBound);
    if (this.canvas.isConnected) this.canvas.remove();
  }
}
