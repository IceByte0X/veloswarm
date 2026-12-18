import { nativeSetAppearance } from './native-bridge';

export type PaletteId =
  | 'liquid-glass'
  | 'deep-ocean'
  | 'matcha-zen'
  | 'warm-paper'
  | 'rose-quartz'
  | 'swiss-minimal'
  | 'swiss-light';

export type AppearanceMode = 'system' | 'light' | 'dark';

export interface CuratedPaletteSpec {
  id: PaletteId;
  name: string;
  nameZh: string;
  subtitle: string;
  swatches: [string, string, string];
  forcedMode?: 'light' | 'dark';
  light: Record<string, string>;
  dark: Record<string, string>;
}

export const CURATED_PALETTES: CuratedPaletteSpec[] = [
  {
    id: 'liquid-glass',
    name: 'VeloSwarm Liquid Glass',
    nameZh: '液态玻璃极光',
    subtitle: 'Porcelain Aurora + Midnight Indigo',
    swatches: ['#6366f1', '#38bdf8', '#c084fc'],
    light: {
      '--syn-bg-canvas': 'linear-gradient(155deg, #d7e3fc 0%, #e7eefc 46%, #d3e3fc 100%)',
      '--syn-ambient':
        'radial-gradient(circle at 18% 14%, rgba(99, 102, 241, 0.34) 0%, rgba(129, 140, 248, 0.14) 26%, transparent 50%), radial-gradient(circle at 86% 24%, rgba(192, 132, 252, 0.34) 0%, rgba(244, 114, 182, 0.12) 24%, transparent 48%), radial-gradient(circle at 16% 60%, rgba(56, 189, 248, 0.34) 0%, rgba(96, 165, 250, 0.12) 24%, transparent 46%), radial-gradient(circle at 82% 84%, rgba(14, 165, 233, 0.36) 0%, rgba(99, 102, 241, 0.18) 28%, transparent 54%)',
      '--accent': '#4f46e5',
      '--accent-hover': '#4338ca',
      '--accent-soft': 'rgba(79, 70, 229, 0.13)',
      '--text-accent': '#4338ca',
      '--ag-glass-user-bg': 'rgba(99, 102, 241, 0.14)',
    },
    dark: {
      '--syn-bg-canvas': 'linear-gradient(158deg, #0a0f1f 0%, #111831 52%, #080d1c 100%)',
      '--syn-ambient':
        'radial-gradient(circle at 18% 14%, rgba(99, 102, 241, 0.34) 0%, rgba(79, 70, 229, 0.14) 24%, transparent 50%), radial-gradient(circle at 86% 26%, rgba(192, 132, 252, 0.28) 0%, rgba(168, 85, 247, 0.10) 24%, transparent 48%), radial-gradient(circle at 16% 58%, rgba(56, 189, 248, 0.24) 0%, rgba(59, 130, 246, 0.09) 24%, transparent 46%), radial-gradient(circle at 82% 84%, rgba(34, 211, 238, 0.30) 0%, rgba(99, 102, 241, 0.14) 28%, transparent 54%)',
      '--accent': '#6366f1',
      '--accent-hover': '#818cf8',
      '--accent-soft': 'rgba(99, 102, 241, 0.20)',
      '--text-accent': '#a5b4fc',
      '--ag-glass-user-bg': 'rgba(79, 70, 229, 0.26)',
    },
  },
  {
    id: 'deep-ocean',
    name: 'VeloSwarm Deep Ocean',
    nameZh: '深水海洋声纳',
    subtitle: 'Tidal Paper + Abyssal Sonar Teal',
    swatches: ['#0891b2', '#38bdf8', '#0a1f2e'],
    light: {
      '--syn-bg-canvas': 'linear-gradient(160deg, #eff4f2 0%, #f6f7f2 48%, #e6f0f2 100%)',
      '--syn-ambient':
        'radial-gradient(circle at 18% 16%, rgba(14, 116, 144, 0.16) 0%, rgba(67, 123, 136, 0.07) 26%, transparent 50%), radial-gradient(circle at 84% 24%, rgba(56, 189, 248, 0.14) 0%, transparent 46%), radial-gradient(circle at 52% 94%, rgba(67, 123, 136, 0.22) 0%, rgba(100, 113, 59, 0.10) 34%, transparent 62%)',
      '--accent': '#0e7490',
      '--accent-hover': '#155e75',
      '--accent-soft': 'rgba(14, 116, 144, 0.11)',
      '--text-accent': '#155e75',
      '--ag-glass-user-bg': 'rgba(14, 116, 144, 0.11)',
    },
    dark: {
      '--syn-bg-canvas': 'linear-gradient(164deg, #040b12 0%, #071926 50%, #040d13 100%)',
      '--syn-ambient':
        'radial-gradient(48% 48% at 50% 108%, rgba(67, 123, 136, 0.42) 0%, rgba(52, 98, 107, 0.22) 44%, transparent 78%), radial-gradient(58% 54% at 46% 112%, rgba(100, 113, 59, 0.20) 0%, rgba(55, 72, 30, 0.10) 48%, transparent 76%), radial-gradient(circle at 16% 18%, rgba(14, 165, 233, 0.22) 0%, transparent 48%), radial-gradient(circle at 86% 24%, rgba(45, 212, 191, 0.18) 0%, transparent 46%)',
      '--bg-canvas': '#050e17',
      '--bg-surface': 'rgba(8, 22, 34, 0.80)',
      '--bg-surface-strong': 'rgba(10, 27, 41, 0.92)',
      '--bg-elevated': 'rgba(12, 32, 48, 0.88)',
      '--bg-inset': 'rgba(4, 13, 21, 0.72)',
      '--border-subtle': 'rgba(125, 211, 252, 0.13)',
      '--border-strong': 'rgba(125, 211, 252, 0.26)',
      '--accent': '#06b6d4',
      '--accent-hover': '#22d3ee',
      '--accent-soft': 'rgba(6, 182, 212, 0.18)',
      '--text-accent': '#67e8f9',
      '--ag-glass-bg': 'rgba(7, 22, 34, 0.68)',
      '--ag-glass-bg-strong': 'rgba(9, 27, 42, 0.88)',
      '--ag-glass-chrome': 'rgba(5, 16, 26, 0.82)',
      '--ag-glass-border': 'rgba(103, 232, 249, 0.15)',
      '--ag-glass-user-bg': 'rgba(14, 116, 144, 0.28)',
    },
  },
  {
    id: 'matcha-zen',
    name: 'VeloSwarm Matcha Zen',
    nameZh: '抹茶松烟禅意',
    subtitle: 'Mist Sage Paper + Deep Pine Night',
    swatches: ['#15803d', '#14b8a6', '#86efac'],
    light: {
      '--syn-bg-canvas': 'linear-gradient(155deg, #dcece2 0%, #eaf3ec 48%, #d7eae1 100%)',
      '--syn-ambient':
        'radial-gradient(circle at 18% 16%, rgba(34, 197, 94, 0.24) 0%, transparent 48%), radial-gradient(circle at 84% 26%, rgba(20, 184, 166, 0.24) 0%, transparent 46%), radial-gradient(circle at 78% 84%, rgba(16, 185, 129, 0.26) 0%, transparent 52%)',
      '--accent': '#15803d',
      '--accent-hover': '#166534',
      '--accent-soft': 'rgba(21, 128, 61, 0.12)',
      '--text-accent': '#166534',
      '--ag-glass-user-bg': 'rgba(21, 128, 61, 0.13)',
    },
    dark: {
      '--syn-bg-canvas': 'linear-gradient(158deg, #07130e 0%, #0d2018 52%, #06110c 100%)',
      '--syn-ambient':
        'radial-gradient(circle at 18% 16%, rgba(16, 185, 129, 0.26) 0%, transparent 48%), radial-gradient(circle at 84% 24%, rgba(20, 184, 166, 0.22) 0%, transparent 46%), radial-gradient(circle at 78% 84%, rgba(52, 211, 153, 0.22) 0%, transparent 52%)',
      '--accent': '#10b981',
      '--accent-hover': '#34d399',
      '--accent-soft': 'rgba(16, 185, 129, 0.20)',
      '--text-accent': '#6ee7b7',
      '--ag-glass-user-bg': 'rgba(16, 185, 129, 0.22)',
    },
  },
  {
    id: 'warm-paper',
    name: 'VeloSwarm Warm Paper',
    nameZh: '暖纸书卷琉璃',
    subtitle: 'Alabaster Editorial + Espresso Ink',
    swatches: ['#c2410c', '#f59e0b', '#fb923c'],
    light: {
      '--syn-bg-canvas': 'linear-gradient(155deg, #f3e8d8 0%, #faf4ea 48%, #f1e3cf 100%)',
      '--syn-ambient':
        'radial-gradient(circle at 18% 16%, rgba(245, 158, 11, 0.24) 0%, transparent 48%), radial-gradient(circle at 84% 24%, rgba(249, 115, 22, 0.20) 0%, transparent 46%), radial-gradient(circle at 80% 84%, rgba(217, 119, 6, 0.22) 0%, transparent 52%)',
      '--accent': '#c2410c',
      '--accent-hover': '#9a3412',
      '--accent-soft': 'rgba(194, 65, 12, 0.12)',
      '--text-accent': '#9a3412',
      '--ag-glass-user-bg': 'rgba(217, 119, 6, 0.14)',
    },
    dark: {
      '--syn-bg-canvas': 'linear-gradient(158deg, #16100b 0%, #231911 52%, #130e0a 100%)',
      '--syn-ambient':
        'radial-gradient(circle at 18% 16%, rgba(245, 158, 11, 0.22) 0%, transparent 48%), radial-gradient(circle at 84% 24%, rgba(234, 88, 12, 0.18) 0%, transparent 46%), radial-gradient(circle at 78% 84%, rgba(251, 146, 60, 0.18) 0%, transparent 52%)',
      '--accent': '#f59e0b',
      '--accent-hover': '#fbbf24',
      '--accent-soft': 'rgba(245, 158, 11, 0.20)',
      '--text-accent': '#fcd34d',
      '--ag-glass-user-bg': 'rgba(217, 119, 6, 0.24)',
    },
  },
  {
    id: 'rose-quartz',
    name: 'VeloSwarm Rose Quartz',
    nameZh: '蔷薇晶石流光',
    subtitle: 'Blush Silk + Velvet Plum Night',
    swatches: ['#db2777', '#a855f7', '#fb7185'],
    light: {
      '--syn-bg-canvas': 'linear-gradient(155deg, #f6e1ec 0%, #fcf0f6 48%, #efe0f6 100%)',
      '--syn-ambient':
        'radial-gradient(circle at 18% 16%, rgba(236, 72, 153, 0.25) 0%, transparent 48%), radial-gradient(circle at 84% 24%, rgba(168, 85, 247, 0.25) 0%, transparent 46%), radial-gradient(circle at 80% 84%, rgba(244, 63, 94, 0.22) 0%, transparent 52%)',
      '--accent': '#db2777',
      '--accent-hover': '#be185d',
      '--accent-soft': 'rgba(219, 39, 119, 0.12)',
      '--text-accent': '#be185d',
      '--ag-glass-user-bg': 'rgba(219, 39, 119, 0.12)',
    },
    dark: {
      '--syn-bg-canvas': 'linear-gradient(158deg, #170b16 0%, #241126 52%, #130914 100%)',
      '--syn-ambient':
        'radial-gradient(circle at 18% 16%, rgba(236, 72, 153, 0.26) 0%, transparent 48%), radial-gradient(circle at 84% 24%, rgba(192, 132, 252, 0.24) 0%, transparent 46%), radial-gradient(circle at 78% 84%, rgba(244, 114, 182, 0.22) 0%, transparent 52%)',
      '--accent': '#ec4899',
      '--accent-hover': '#f472b6',
      '--accent-soft': 'rgba(236, 72, 153, 0.20)',
      '--text-accent': '#f9a8d4',
      '--ag-glass-user-bg': 'rgba(219, 39, 119, 0.24)',
    },
  },
  {
    id: 'swiss-minimal',
    name: 'VeloSwarm Swiss Minimal',
    nameZh: '瑞士极简银灰',
    subtitle: 'Studio Silver + Carbon Graphite',
    swatches: ['#18181b', '#52525b', '#a1a1aa'],
    light: {
      '--syn-bg-canvas': 'linear-gradient(158deg, #eceef2 0%, #f5f6f8 48%, #e8ebf0 100%)',
      '--syn-ambient':
        'radial-gradient(circle at 18% 14%, rgba(113, 113, 122, 0.12) 0%, transparent 48%), radial-gradient(circle at 84% 84%, rgba(82, 82, 91, 0.10) 0%, transparent 52%)',
      '--accent': '#18181b',
      '--accent-hover': '#3f3f46',
      '--accent-soft': 'rgba(24, 24, 27, 0.08)',
      '--text-accent': '#18181b',
      '--ag-glass-user-bg': 'rgba(24, 24, 27, 0.07)',
    },
    dark: {
      '--syn-bg-canvas': 'linear-gradient(158deg, #0d0e12 0%, #16181f 52%, #0b0c10 100%)',
      '--syn-ambient':
        'radial-gradient(circle at 18% 16%, rgba(148, 163, 184, 0.16) 0%, transparent 48%), radial-gradient(circle at 84% 84%, rgba(100, 116, 139, 0.14) 0%, transparent 52%)',
      '--accent': '#52525b',
      '--accent-hover': '#71717a',
      '--accent-soft': 'rgba(228, 228, 231, 0.14)',
      '--text-accent': '#f4f4f5',
      '--ag-glass-user-bg': 'rgba(161, 161, 170, 0.18)',
    },
  },
  {
    id: 'swiss-light',
    name: 'VeloSwarm Swiss Light',
    nameZh: '瑞士极简素白',
    subtitle: 'Gallery Silver White · Dedicated Light',
    swatches: ['#f8f9fa', '#d4d4d8', '#27272a'],
    forcedMode: 'light',
    light: {
      '--syn-bg-canvas': 'linear-gradient(160deg, #f3f4f6 0%, #fafbfc 46%, #eceef1 100%)',
      '--syn-ambient':
        'radial-gradient(circle at 14% 12%, rgba(255, 255, 255, 0.90) 0%, transparent 46%), radial-gradient(circle at 86% 86%, rgba(161, 161, 170, 0.14) 0%, transparent 50%)',
      '--bg-canvas': '#f4f5f7',
      '--bg-surface': 'rgba(255, 255, 255, 0.92)',
      '--bg-surface-strong': 'rgba(255, 255, 255, 0.98)',
      '--bg-elevated': 'rgba(244, 245, 247, 0.94)',
      '--bg-inset': 'rgba(236, 238, 242, 0.78)',
      '--bg-hover': 'rgba(24, 24, 27, 0.05)',
      '--bg-user-bubble': 'rgba(24, 24, 27, 0.06)',
      '--border-subtle': 'rgba(24, 24, 27, 0.09)',
      '--border-strong': 'rgba(24, 24, 27, 0.18)',
      '--text-primary': '#111215',
      '--text-secondary': '#3f424a',
      '--text-muted': '#6c707a',
      '--accent': '#18181b',
      '--accent-hover': '#27272a',
      '--accent-soft': 'rgba(24, 24, 27, 0.075)',
      '--text-accent': '#18181b',
      '--ag-glass-bg': 'rgba(255, 255, 255, 0.78)',
      '--ag-glass-bg-strong': 'rgba(255, 255, 255, 0.94)',
      '--ag-glass-chrome': 'rgba(248, 249, 250, 0.88)',
      '--ag-glass-dock': 'rgba(255, 255, 255, 0.94)',
      '--ag-glass-sheen':
        'linear-gradient(144deg, rgba(255, 255, 255, 0.92) 0%, rgba(255, 255, 255, 0.48) 52%, rgba(244, 244, 246, 0.62) 100%)',
      '--ag-glass-border': 'rgba(24, 24, 27, 0.09)',
      '--ag-glass-specular':
        'inset 0 1px 0 rgba(255, 255, 255, 0.96), inset 0 -1px 0 rgba(24, 24, 27, 0.05)',
      '--ag-glass-shadow': '0 8px 24px rgba(24, 24, 27, 0.06)',
      '--ag-glass-user-bg': 'rgba(24, 24, 27, 0.065)',
      '--shadow-card': '0 6px 20px rgba(24, 24, 27, 0.055)',
    },
    dark: {
      '--syn-bg-canvas': 'linear-gradient(160deg, #f3f4f6 0%, #fafbfc 46%, #eceef1 100%)',
      '--syn-ambient':
        'radial-gradient(circle at 14% 12%, rgba(255, 255, 255, 0.90) 0%, transparent 46%), radial-gradient(circle at 86% 86%, rgba(161, 161, 170, 0.14) 0%, transparent 50%)',
      '--accent': '#18181b',
      '--accent-hover': '#27272a',
      '--accent-soft': 'rgba(24, 24, 27, 0.075)',
      '--text-accent': '#18181b',
      '--ag-glass-user-bg': 'rgba(24, 24, 27, 0.065)',
    },
  },
];

const appliedInlineKeys = new Set<string>();

export function resolveEffectiveMode(pref: AppearanceMode): 'light' | 'dark' {
  if (pref === 'light' || pref === 'dark') return pref;
  if (typeof window !== 'undefined' && window.matchMedia) {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'dark';
}

export function applyPaletteAndTheme(paletteId: PaletteId, pref: AppearanceMode): void {
  const spec = CURATED_PALETTES.find((p) => p.id === paletteId) || CURATED_PALETTES[0];
  const effectivePref: AppearanceMode = spec.forcedMode || pref;
  const mode = resolveEffectiveMode(effectivePref);
  const root = document.documentElement;
  root.dataset.theme = mode;
  root.dataset.palette = spec.id;
  document.body?.classList.toggle('theme-dark', mode === 'dark');
  document.body?.classList.toggle('theme-light', mode === 'light');

  // Clear previously injected palette variables so switching back never leaks stale surface tokens
  for (const prevKey of appliedInlineKeys) {
    root.style.removeProperty(prevKey);
  }
  appliedInlineKeys.clear();

  const vars = mode === 'dark' ? spec.dark : spec.light;
  for (const [key, val] of Object.entries(vars)) {
    root.style.setProperty(key, val);
    appliedInlineKeys.add(key);
  }
  nativeSetAppearance(effectivePref);
}
