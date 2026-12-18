#!/usr/bin/env node
/**
 * Generates Obsidian dual-mode (Light + Dark) theme bundles under assets/obsidian-theme/
 * from a single declarative palette catalog so workspace notes and Synapse Bridge
 * Liquid Glass / Paper UI chrome harmonize automatically without duplicated CSS.
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const outBase = path.join(root, 'assets', 'obsidian-theme');

/**
 * Helper to convert hex (#rrggbb) into "r, g, b" tuple for rgba() compositions.
 */
function hexToRgb(hex) {
  const clean = hex.replace('#', '').trim();
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean;
  const n = parseInt(full, 16);
  return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`;
}

function rgba(hex, alpha) {
  return `rgba(${hexToRgb(hex)}, ${alpha})`;
}

const THEMES = [
  {
    name: 'Synapse Liquid Glass',
    subtitle: 'Porcelain Light Aurora + Midnight Indigo Dark',
    version: '1.1.0',
    accentHsl: [243, 75, 59],
    light: {
      bgPrimary: '#f8faff',
      bgPrimaryAlt: '#eef2fc',
      bgSecondary: '#ebf0fc',
      bgSecondaryAlt: '#e3ebfb',
      titlebarBg: '#e7eefc',
      titlebarFocus: '#ecf2fd',
      textNormal: '#0f172a',
      textMuted: '#475569',
      textFaint: '#64748b',
      textOnAccent: '#ffffff',
      accent: '#4f46e5',
      accentHover: '#4338ca',
      accent2: '#8b5cf6',
      textAccent: '#4338ca',
      textAccentHover: '#3730a3',
      h3Color: '#312e81',
      linkExternal: '#0284c7',
      codeBg: 'rgba(235, 240, 252, 0.90)',
      codeNormal: '#1e293b',
      sidebarGrad: 'linear-gradient(168deg, #edf2fd 0%, #f3f6ff 55%, #e8effc 100%)',
      ambientBg: [
        'radial-gradient(circle at 10% 8%, rgba(99, 102, 241, 0.10) 0%, transparent 40%)',
        'radial-gradient(circle at 88% 18%, rgba(192, 132, 252, 0.085) 0%, transparent 38%)',
        'radial-gradient(circle at 84% 88%, rgba(56, 189, 248, 0.10) 0%, transparent 44%)',
      ].join(', '),
      panelBg: 'linear-gradient(155deg, #d7e3fc 0%, #e7eefc 46%, #d3e3fc 100%)',
      panelAmbient: [
        'radial-gradient(circle at 18% 14%, rgba(99, 102, 241, 0.36) 0%, rgba(129, 140, 248, 0.16) 26%, transparent 50%)',
        'radial-gradient(circle at 86% 24%, rgba(192, 132, 252, 0.38) 0%, rgba(244, 114, 182, 0.14) 24%, transparent 48%)',
        'radial-gradient(circle at 16% 60%, rgba(56, 189, 248, 0.38) 0%, rgba(96, 165, 250, 0.14) 24%, transparent 46%)',
        'radial-gradient(circle at 82% 84%, rgba(14, 165, 233, 0.40) 0%, rgba(99, 102, 241, 0.20) 28%, transparent 54%)',
        'linear-gradient(120deg, transparent 22%, rgba(99, 102, 241, 0.14) 44%, rgba(56, 189, 248, 0.14) 56%, transparent 76%)',
      ].join(', '),
      panelPrimary: 'rgba(255, 255, 255, 0.78)',
      panelSecondary: 'rgba(244, 247, 255, 0.72)',
      panelInset: 'rgba(241, 246, 255, 0.52)',
      panelUserBg: 'rgba(99, 102, 241, 0.14)',
      panelSheen: 'linear-gradient(144deg, rgba(255, 255, 255, 0.84) 0%, rgba(255, 255, 255, 0.34) 48%, rgba(232, 242, 255, 0.54) 100%)',
    },
    dark: {
      bgPrimary: '#0b1020',
      bgPrimaryAlt: '#111830',
      bgSecondary: '#080c18',
      bgSecondaryAlt: '#0f162b',
      titlebarBg: '#070b16',
      titlebarFocus: '#080c18',
      textNormal: '#e8eeff',
      textMuted: '#a2b2d8',
      textFaint: '#67779e',
      textOnAccent: '#ffffff',
      accent: '#6366f1',
      accentHover: '#818cf8',
      accent2: '#8b5cf6',
      textAccent: '#a5b4fc',
      textAccentHover: '#c7d2fe',
      h2Color: '#e0e7ff',
      h3Color: '#c7d2fe',
      linkColor: '#93c5fd',
      linkHover: '#bfdbfe',
      linkExternal: '#67e8f9',
      codeBg: 'rgba(15, 23, 46, 0.86)',
      codeNormal: '#e2e8f0',
      sidebarGrad: 'linear-gradient(168deg, #080c18 0%, #0b1022 60%, #070b16 100%)',
      ambientBg: [
        'radial-gradient(circle at 12% 10%, rgba(99, 102, 241, 0.14) 0%, transparent 42%)',
        'radial-gradient(circle at 86% 85%, rgba(56, 189, 248, 0.10) 0%, transparent 46%)',
      ].join(', '),
      panelBg: 'linear-gradient(158deg, #0a0f1f 0%, #111831 52%, #080d1c 100%)',
      panelAmbient: [
        'radial-gradient(circle at 18% 14%, rgba(99, 102, 241, 0.34) 0%, rgba(79, 70, 229, 0.14) 24%, transparent 50%)',
        'radial-gradient(circle at 86% 26%, rgba(192, 132, 252, 0.28) 0%, rgba(168, 85, 247, 0.10) 24%, transparent 48%)',
        'radial-gradient(circle at 16% 58%, rgba(56, 189, 248, 0.24) 0%, rgba(59, 130, 246, 0.09) 24%, transparent 46%)',
        'radial-gradient(circle at 82% 84%, rgba(34, 211, 238, 0.30) 0%, rgba(99, 102, 241, 0.14) 28%, transparent 54%)',
      ].join(', '),
      panelPrimary: 'rgba(17, 22, 42, 0.72)',
      panelSecondary: 'rgba(22, 28, 52, 0.62)',
      panelInset: 'rgba(10, 14, 26, 0.44)',
      panelUserBg: 'rgba(79, 70, 229, 0.24)',
      panelSheen: 'linear-gradient(144deg, rgba(255, 255, 255, 0.16) 0%, rgba(255, 255, 255, 0.04) 42%, rgba(165, 180, 252, 0.09) 100%)',
      userAuthorColor: '#eef2ff',
    },
  },
  {
    name: 'Synapse Matcha Zen',
    subtitle: 'Mist Sage Paper Light + Deep Pine Night Dark',
    version: '1.0.0',
    accentHsl: [142, 71, 29],
    light: {
      bgPrimary: '#f7faf6',
      bgPrimaryAlt: '#eef4ed',
      bgSecondary: '#ebf2ea',
      bgSecondaryAlt: '#e2ece1',
      titlebarBg: '#e5efe4',
      titlebarFocus: '#ecf4eb',
      textNormal: '#122119',
      textMuted: '#3f594a',
      textFaint: '#627c6d',
      textOnAccent: '#ffffff',
      accent: '#15803d',
      accentHover: '#166534',
      accent2: '#0d9488',
      textAccent: '#166534',
      textAccentHover: '#14532d',
      h3Color: '#14532d',
      linkExternal: '#0369a1',
      codeBg: 'rgba(232, 242, 233, 0.90)',
      codeNormal: '#172a20',
      sidebarGrad: 'linear-gradient(168deg, #e8efe7 0%, #f3f7f2 55%, #e3ede3 100%)',
      ambientBg: [
        'radial-gradient(circle at 12% 10%, rgba(16, 185, 129, 0.09) 0%, transparent 42%)',
        'radial-gradient(circle at 86% 20%, rgba(20, 184, 166, 0.08) 0%, transparent 40%)',
        'radial-gradient(circle at 80% 88%, rgba(132, 204, 22, 0.07) 0%, transparent 44%)',
      ].join(', '),
      panelBg: 'linear-gradient(155deg, #d7e8dc 0%, #eaf3ec 48%, #d4e8e1 100%)',
      panelAmbient: [
        'radial-gradient(circle at 18% 14%, rgba(16, 185, 129, 0.28) 0%, rgba(5, 150, 105, 0.10) 26%, transparent 50%)',
        'radial-gradient(circle at 86% 24%, rgba(20, 184, 166, 0.26) 0%, transparent 48%)',
        'radial-gradient(circle at 16% 62%, rgba(132, 204, 22, 0.18) 0%, transparent 46%)',
        'radial-gradient(circle at 82% 84%, rgba(6, 182, 212, 0.22) 0%, transparent 52%)',
      ].join(', '),
      panelPrimary: 'rgba(255, 255, 255, 0.80)',
      panelSecondary: 'rgba(241, 248, 243, 0.74)',
      panelInset: 'rgba(236, 246, 239, 0.62)',
      panelUserBg: 'rgba(21, 128, 61, 0.13)',
      panelSheen: 'linear-gradient(144deg, rgba(255, 255, 255, 0.86) 0%, rgba(255, 255, 255, 0.36) 48%, rgba(226, 246, 234, 0.54) 100%)',
    },
    dark: {
      bgPrimary: '#09130f',
      bgPrimaryAlt: '#101f19',
      bgSecondary: '#070f0c',
      bgSecondaryAlt: '#0e1b16',
      titlebarBg: '#060c09',
      titlebarFocus: '#08100d',
      textNormal: '#e6f4ec',
      textMuted: '#9bbfae',
      textFaint: '#5e806f',
      textOnAccent: '#ffffff',
      accent: '#10b981',
      accentHover: '#34d399',
      accent2: '#14b8a6',
      textAccent: '#6ee7b7',
      textAccentHover: '#a7f3d0',
      h2Color: '#d1fae5',
      h3Color: '#a7f3d0',
      linkColor: '#5eead4',
      linkHover: '#99f6e4',
      linkExternal: '#38bdf8',
      codeBg: 'rgba(13, 28, 22, 0.88)',
      codeNormal: '#dcfce7',
      sidebarGrad: 'linear-gradient(168deg, #070f0c 0%, #0a1611 60%, #060c09 100%)',
      ambientBg: [
        'radial-gradient(circle at 12% 10%, rgba(16, 185, 129, 0.13) 0%, transparent 44%)',
        'radial-gradient(circle at 86% 85%, rgba(20, 184, 166, 0.09) 0%, transparent 46%)',
      ].join(', '),
      panelBg: 'linear-gradient(158deg, #07110d 0%, #0d1d16 52%, #060e0b 100%)',
      panelAmbient: [
        'radial-gradient(circle at 18% 14%, rgba(16, 185, 129, 0.28) 0%, transparent 50%)',
        'radial-gradient(circle at 86% 26%, rgba(20, 184, 166, 0.22) 0%, transparent 48%)',
        'radial-gradient(circle at 80% 82%, rgba(5, 150, 105, 0.24) 0%, transparent 54%)',
      ].join(', '),
      panelPrimary: 'rgba(12, 26, 20, 0.74)',
      panelSecondary: 'rgba(15, 32, 25, 0.64)',
      panelInset: 'rgba(7, 16, 12, 0.50)',
      panelUserBg: 'rgba(16, 185, 129, 0.20)',
      panelSheen: 'linear-gradient(144deg, rgba(255, 255, 255, 0.14) 0%, rgba(255, 255, 255, 0.03) 42%, rgba(110, 231, 183, 0.08) 100%)',
      userAuthorColor: '#ecfdf5',
    },
  },
  {
    name: 'Synapse Warm Paper',
    subtitle: 'Cream Parchment Editorial Light + Roasted Espresso Dark',
    version: '1.0.0',
    accentHsl: [21, 88, 40],
    light: {
      bgPrimary: '#fcf8f2',
      bgPrimaryAlt: '#f5ede1',
      bgSecondary: '#f3eadc',
      bgSecondaryAlt: '#ebe0ce',
      titlebarBg: '#eee4d4',
      titlebarFocus: '#f5ece0',
      textNormal: '#241c15',
      textMuted: '#625244',
      textFaint: '#8a7866',
      textOnAccent: '#ffffff',
      accent: '#c2410c',
      accentHover: '#9a3412',
      accent2: '#d97706',
      textAccent: '#9a3412',
      textAccentHover: '#7c2d12',
      h3Color: '#7c2d12',
      linkExternal: '#0369a1',
      codeBg: 'rgba(241, 232, 218, 0.92)',
      codeNormal: '#2d2219',
      sidebarGrad: 'linear-gradient(168deg, #f1e8da 0%, #f9f2e7 55%, #ece0cf 100%)',
      ambientBg: [
        'radial-gradient(circle at 12% 10%, rgba(245, 158, 11, 0.09) 0%, transparent 42%)',
        'radial-gradient(circle at 86% 20%, rgba(234, 88, 12, 0.07) 0%, transparent 40%)',
        'radial-gradient(circle at 80% 88%, rgba(217, 119, 6, 0.07) 0%, transparent 44%)',
      ].join(', '),
      panelBg: 'linear-gradient(155deg, #efe1cd 0%, #f8f0e4 50%, #ecd9c0 100%)',
      panelAmbient: [
        'radial-gradient(circle at 18% 14%, rgba(245, 158, 11, 0.28) 0%, rgba(217, 119, 6, 0.09) 26%, transparent 50%)',
        'radial-gradient(circle at 86% 24%, rgba(234, 88, 12, 0.22) 0%, transparent 48%)',
        'radial-gradient(circle at 82% 84%, rgba(251, 191, 36, 0.26) 0%, transparent 52%)',
      ].join(', '),
      panelPrimary: 'rgba(255, 252, 247, 0.82)',
      panelSecondary: 'rgba(250, 243, 232, 0.76)',
      panelInset: 'rgba(246, 237, 223, 0.65)',
      panelUserBg: 'rgba(194, 65, 12, 0.12)',
      panelSheen: 'linear-gradient(144deg, rgba(255, 253, 249, 0.88) 0%, rgba(255, 250, 240, 0.38) 48%, rgba(250, 236, 214, 0.56) 100%)',
    },
    dark: {
      bgPrimary: '#130f0c',
      bgPrimaryAlt: '#1c1612',
      bgSecondary: '#0f0b09',
      bgSecondaryAlt: '#19130f',
      titlebarBg: '#0c0907',
      titlebarFocus: '#100c09',
      textNormal: '#f6ede4',
      textMuted: '#bda896',
      textFaint: '#7f6c5c',
      textOnAccent: '#ffffff',
      accent: '#d97706',
      accentHover: '#f59e0b',
      accent2: '#ea580c',
      textAccent: '#fbbf24',
      textAccentHover: '#fde68a',
      h2Color: '#fef3c7',
      h3Color: '#fde68a',
      linkColor: '#fcd34d',
      linkHover: '#fef08a',
      linkExternal: '#38bdf8',
      codeBg: 'rgba(28, 21, 16, 0.90)',
      codeNormal: '#f5ebe0',
      sidebarGrad: 'linear-gradient(168deg, #0f0b09 0%, #16110e 60%, #0b0807 100%)',
      ambientBg: [
        'radial-gradient(circle at 12% 10%, rgba(217, 119, 6, 0.13) 0%, transparent 44%)',
        'radial-gradient(circle at 86% 85%, rgba(234, 88, 12, 0.09) 0%, transparent 46%)',
      ].join(', '),
      panelBg: 'linear-gradient(158deg, #110d0a 0%, #1c1510 52%, #0d0a08 100%)',
      panelAmbient: [
        'radial-gradient(circle at 18% 14%, rgba(217, 119, 6, 0.28) 0%, transparent 50%)',
        'radial-gradient(circle at 86% 26%, rgba(234, 88, 12, 0.22) 0%, transparent 48%)',
        'radial-gradient(circle at 80% 82%, rgba(245, 158, 11, 0.20) 0%, transparent 54%)',
      ].join(', '),
      panelPrimary: 'rgba(28, 21, 16, 0.76)',
      panelSecondary: 'rgba(34, 26, 20, 0.66)',
      panelInset: 'rgba(16, 12, 9, 0.52)',
      panelUserBg: 'rgba(217, 119, 6, 0.22)',
      panelSheen: 'linear-gradient(144deg, rgba(255, 248, 235, 0.14) 0%, rgba(255, 248, 235, 0.03) 42%, rgba(251, 191, 36, 0.08) 100%)',
      userAuthorColor: '#fffbeb',
    },
  },
  {
    name: 'Synapse Rose Quartz',
    subtitle: 'Sakura Frost Glass Light + Velvet Plum Dark',
    version: '1.0.0',
    accentHsl: [330, 81, 45],
    light: {
      bgPrimary: '#fdf8fb',
      bgPrimaryAlt: '#f7edf4',
      bgSecondary: '#f4e8f1',
      bgSecondaryAlt: '#eedded',
      titlebarBg: '#f0e2ee',
      titlebarFocus: '#f6ecf4',
      textNormal: '#241322',
      textMuted: '#64455d',
      textFaint: '#8b6883',
      textOnAccent: '#ffffff',
      accent: '#be185d',
      accentHover: '#9d174d',
      accent2: '#9333ea',
      textAccent: '#be185d',
      textAccentHover: '#831843',
      h3Color: '#701a75',
      linkExternal: '#7c3aed',
      codeBg: 'rgba(246, 234, 243, 0.90)',
      codeNormal: '#2e162b',
      sidebarGrad: 'linear-gradient(168deg, #f3e6f1 0%, #fbf3f9 55%, #eee0ee 100%)',
      ambientBg: [
        'radial-gradient(circle at 12% 10%, rgba(236, 72, 153, 0.09) 0%, transparent 42%)',
        'radial-gradient(circle at 88% 20%, rgba(168, 85, 247, 0.08) 0%, transparent 40%)',
        'radial-gradient(circle at 80% 88%, rgba(244, 114, 182, 0.08) 0%, transparent 44%)',
      ].join(', '),
      panelBg: 'linear-gradient(155deg, #f4dce9 0%, #faeef6 50%, #eadbf6 100%)',
      panelAmbient: [
        'radial-gradient(circle at 18% 14%, rgba(236, 72, 153, 0.28) 0%, rgba(219, 39, 119, 0.10) 26%, transparent 50%)',
        'radial-gradient(circle at 86% 24%, rgba(168, 85, 247, 0.26) 0%, transparent 48%)',
        'radial-gradient(circle at 82% 84%, rgba(244, 114, 182, 0.28) 0%, transparent 52%)',
      ].join(', '),
      panelPrimary: 'rgba(255, 255, 255, 0.80)',
      panelSecondary: 'rgba(253, 244, 250, 0.74)',
      panelInset: 'rgba(249, 237, 246, 0.62)',
      panelUserBg: 'rgba(219, 39, 119, 0.12)',
      panelSheen: 'linear-gradient(144deg, rgba(255, 255, 255, 0.86) 0%, rgba(255, 255, 255, 0.36) 48%, rgba(248, 232, 246, 0.56) 100%)',
    },
    dark: {
      bgPrimary: '#140b16',
      bgPrimaryAlt: '#1e1122',
      bgSecondary: '#0f0811',
      bgSecondaryAlt: '#190e1c',
      titlebarBg: '#0b060d',
      titlebarFocus: '#100913',
      textNormal: '#faecf7',
      textMuted: '#caa4c4',
      textFaint: '#856280',
      textOnAccent: '#ffffff',
      accent: '#db2777',
      accentHover: '#ec4899',
      accent2: '#a855f7',
      textAccent: '#f9a8d4',
      textAccentHover: '#fbcfe8',
      h2Color: '#fce7f3',
      h3Color: '#f5d0fe',
      linkColor: '#f472b6',
      linkHover: '#f9a8d4',
      linkExternal: '#c084fc',
      codeBg: 'rgba(30, 15, 34, 0.88)',
      codeNormal: '#fdf2f8',
      sidebarGrad: 'linear-gradient(168deg, #0f0811 0%, #170d1a 60%, #0b060d 100%)',
      ambientBg: [
        'radial-gradient(circle at 12% 10%, rgba(236, 72, 153, 0.14) 0%, transparent 44%)',
        'radial-gradient(circle at 86% 85%, rgba(168, 85, 247, 0.11) 0%, transparent 46%)',
      ].join(', '),
      panelBg: 'linear-gradient(158deg, #120914 0%, #1d1021 52%, #0e0710 100%)',
      panelAmbient: [
        'radial-gradient(circle at 18% 14%, rgba(236, 72, 153, 0.28) 0%, transparent 50%)',
        'radial-gradient(circle at 86% 26%, rgba(168, 85, 247, 0.24) 0%, transparent 48%)',
        'radial-gradient(circle at 80% 82%, rgba(219, 39, 119, 0.24) 0%, transparent 54%)',
      ].join(', '),
      panelPrimary: 'rgba(28, 15, 32, 0.74)',
      panelSecondary: 'rgba(35, 19, 40, 0.64)',
      panelInset: 'rgba(16, 8, 19, 0.50)',
      panelUserBg: 'rgba(219, 39, 119, 0.22)',
      panelSheen: 'linear-gradient(144deg, rgba(255, 242, 252, 0.15) 0%, rgba(255, 242, 252, 0.03) 42%, rgba(244, 114, 182, 0.09) 100%)',
      userAuthorColor: '#fdf2f8',
    },
  },
  {
    name: 'Synapse Swiss Minimal',
    subtitle: 'Editorial White Gallery Light + Obsidian Carbon Dark',
    version: '1.0.0',
    accentHsl: [220, 14, 24],
    light: {
      bgPrimary: '#ffffff',
      bgPrimaryAlt: '#f4f4f5',
      bgSecondary: '#f4f4f6',
      bgSecondaryAlt: '#e4e4e7',
      titlebarBg: '#efefef',
      titlebarFocus: '#f5f5f5',
      textNormal: '#09090b',
      textMuted: '#52525b',
      textFaint: '#71717a',
      textOnAccent: '#ffffff',
      accent: '#18181b',
      accentHover: '#27272a',
      accent2: '#475569',
      textAccent: '#18181b',
      textAccentHover: '#000000',
      h3Color: '#27272a',
      linkExternal: '#0369a1',
      codeBg: 'rgba(244, 244, 245, 0.94)',
      codeNormal: '#18181b',
      sidebarGrad: 'linear-gradient(180deg, #f4f4f6 0%, #f8f8fa 60%, #ededf0 100%)',
      ambientBg: 'none',
      panelBg: 'linear-gradient(160deg, #e7e8ec 0%, #f4f5f7 52%, #e4e6eb 100%)',
      panelAmbient: [
        'radial-gradient(circle at 20% 14%, rgba(148, 163, 184, 0.20) 0%, transparent 48%)',
        'radial-gradient(circle at 82% 84%, rgba(100, 116, 139, 0.16) 0%, transparent 50%)',
      ].join(', '),
      panelPrimary: 'rgba(255, 255, 255, 0.86)',
      panelSecondary: 'rgba(248, 248, 250, 0.78)',
      panelInset: 'rgba(244, 244, 247, 0.70)',
      panelUserBg: 'rgba(24, 24, 27, 0.08)',
      panelSheen: 'linear-gradient(144deg, rgba(255, 255, 255, 0.90) 0%, rgba(255, 255, 255, 0.45) 50%, rgba(241, 245, 249, 0.56) 100%)',
    },
    dark: {
      bgPrimary: '#09090b',
      bgPrimaryAlt: '#141418',
      bgSecondary: '#050507',
      bgSecondaryAlt: '#111115',
      titlebarBg: '#040406',
      titlebarFocus: '#08080b',
      textNormal: '#fafafa',
      textMuted: '#a1a1aa',
      textFaint: '#63636e',
      textOnAccent: '#ffffff',
      accent: '#475569',
      accentHover: '#64748b',
      accent2: '#334155',
      textAccent: '#e2e8f0',
      textAccentHover: '#ffffff',
      h2Color: '#f4f4f5',
      h3Color: '#e4e4e7',
      linkColor: '#cbd5e1',
      linkHover: '#f8fafc',
      linkExternal: '#38bdf8',
      codeBg: 'rgba(20, 20, 25, 0.92)',
      codeNormal: '#f4f4f5',
      sidebarGrad: 'linear-gradient(180deg, #050507 0%, #0a0a0e 60%, #040406 100%)',
      ambientBg: 'none',
      panelBg: 'linear-gradient(160deg, #070709 0%, #101014 55%, #050507 100%)',
      panelAmbient: [
        'radial-gradient(circle at 20% 14%, rgba(148, 163, 184, 0.14) 0%, transparent 48%)',
        'radial-gradient(circle at 82% 84%, rgba(100, 116, 139, 0.12) 0%, transparent 50%)',
      ].join(', '),
      panelPrimary: 'rgba(18, 18, 22, 0.78)',
      panelSecondary: 'rgba(24, 24, 30, 0.68)',
      panelInset: 'rgba(10, 10, 13, 0.56)',
      panelUserBg: 'rgba(71, 85, 105, 0.28)',
      panelSheen: 'linear-gradient(144deg, rgba(255, 255, 255, 0.12) 0%, rgba(255, 255, 255, 0.03) 45%, rgba(148, 163, 184, 0.06) 100%)',
      userAuthorColor: '#fafafa',
    },
  },
  {
    name: 'Synapse Swiss Light',
    subtitle: 'Alpine Silver White Gallery Light + Soft Slate Neutral',
    version: '1.0.0',
    accentHsl: [220, 8, 16],
    light: {
      bgPrimary: '#ffffff',
      bgPrimaryAlt: '#f6f7f9',
      bgSecondary: '#f3f4f6',
      bgSecondaryAlt: '#e5e7eb',
      titlebarBg: '#f4f5f7',
      titlebarFocus: '#fafbfc',
      textNormal: '#111215',
      textMuted: '#4b5059',
      textFaint: '#717682',
      textOnAccent: '#ffffff',
      accent: '#18181b',
      accentHover: '#27272a',
      accent2: '#52525b',
      textAccent: '#18181b',
      textAccentHover: '#09090b',
      h3Color: '#27272a',
      linkExternal: '#0369a1',
      codeBg: 'rgba(244, 245, 247, 0.96)',
      codeNormal: '#18181b',
      sidebarGrad: 'linear-gradient(180deg, #f5f6f8 0%, #f9fafb 60%, #eff1f4 100%)',
      ambientBg: 'none',
      panelBg: 'linear-gradient(160deg, #f3f4f6 0%, #fafbfc 50%, #eceef1 100%)',
      panelAmbient: [
        'radial-gradient(circle at 16% 12%, rgba(255, 255, 255, 0.92) 0%, transparent 48%)',
        'radial-gradient(circle at 84% 84%, rgba(161, 161, 170, 0.14) 0%, transparent 50%)',
      ].join(', '),
      panelPrimary: 'rgba(255, 255, 255, 0.92)',
      panelSecondary: 'rgba(246, 247, 249, 0.88)',
      panelInset: 'rgba(238, 240, 244, 0.78)',
      panelUserBg: 'rgba(24, 24, 27, 0.065)',
      panelSheen: 'linear-gradient(144deg, rgba(255, 255, 255, 0.94) 0%, rgba(255, 255, 255, 0.52) 50%, rgba(244, 245, 247, 0.60) 100%)',
    },
    dark: {
      bgPrimary: '#141519',
      bgPrimaryAlt: '#1b1d22',
      bgSecondary: '#101114',
      bgSecondaryAlt: '#181a1f',
      titlebarBg: '#0e0f12',
      titlebarFocus: '#141519',
      textNormal: '#f4f4f5',
      textMuted: '#a1a1aa',
      textFaint: '#71717a',
      textOnAccent: '#ffffff',
      accent: '#52525b',
      accentHover: '#71717a',
      accent2: '#3f3f46',
      textAccent: '#e4e4e7',
      textAccentHover: '#ffffff',
      h2Color: '#f4f4f5',
      h3Color: '#e4e4e7',
      linkColor: '#d4d4d8',
      linkHover: '#fafafa',
      linkExternal: '#38bdf8',
      codeBg: 'rgba(24, 26, 31, 0.94)',
      codeNormal: '#f4f4f5',
      sidebarGrad: 'linear-gradient(180deg, #101114 0%, #16181d 60%, #0e0f12 100%)',
      ambientBg: 'none',
      panelBg: 'linear-gradient(160deg, #111216 0%, #191b20 55%, #0f1014 100%)',
      panelAmbient: [
        'radial-gradient(circle at 18% 14%, rgba(161, 161, 170, 0.12) 0%, transparent 48%)',
        'radial-gradient(circle at 84% 84%, rgba(113, 113, 122, 0.10) 0%, transparent 50%)',
      ].join(', '),
      panelPrimary: 'rgba(24, 26, 31, 0.84)',
      panelSecondary: 'rgba(30, 32, 38, 0.74)',
      panelInset: 'rgba(15, 16, 20, 0.62)',
      panelUserBg: 'rgba(82, 82, 91, 0.30)',
      panelSheen: 'linear-gradient(144deg, rgba(255, 255, 255, 0.10) 0%, rgba(255, 255, 255, 0.02) 45%, rgba(161, 161, 170, 0.06) 100%)',
      userAuthorColor: '#fafafa',
    },
  },
];

function renderThemeCss(t) {
  const L = t.light;
  const D = t.dark;
  const [h, s, l] = t.accentHsl;

  return `/* ==========================================================================
   ${t.name} — Obsidian Vault Theme (${t.subtitle})
   Tailored to harmonize seamlessly with Synapse Bridge v5 UI
   ========================================================================== */

body {
  --font-interface-theme: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", sans-serif;
  --font-text-theme: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", sans-serif;
  --font-monospace-theme: "SF Mono", "JetBrains Mono", Menlo, Monaco, Consolas, monospace;

  --accent-h: ${h};
  --accent-s: ${s}%;
  --accent-l: ${l}%;

  --radius-s: 8px;
  --radius-m: 12px;
  --radius-l: 16px;
  --radius-xl: 20px;

  --input-radius: 10px;
  --button-radius: 999px;
  --tab-radius: 10px;
  --tab-radius-active: 10px;
  --pill-radius: 999px;

  --h1-size: 1.62em;
  --h2-size: 1.32em;
  --h3-size: 1.14em;
  --h1-weight: 700;
  --h2-weight: 650;
  --h3-weight: 600;
  --line-height-normal: 1.68;

  --tab-outline-width: 1px;
  --divider-width: 1px;
  --border-width: 1px;
}

.theme-light {
  --background-primary: ${L.bgPrimary};
  --background-primary-alt: ${L.bgPrimaryAlt};
  --background-secondary: ${L.bgSecondary};
  --background-secondary-alt: ${L.bgSecondaryAlt};

  --background-modifier-hover: ${rgba(L.accent, 0.08)};
  --background-modifier-active-hover: ${rgba(L.accent, 0.14)};
  --background-modifier-border: ${rgba(L.textNormal, 0.09)};
  --background-modifier-border-hover: ${rgba(L.accent, 0.32)};
  --background-modifier-border-focus: ${L.accent};
  --background-modifier-form-field: rgba(255, 255, 255, 0.86);
  --background-modifier-cover: ${rgba(L.bgSecondaryAlt, 0.58)};

  --text-normal: ${L.textNormal};
  --text-muted: ${L.textMuted};
  --text-faint: ${L.textFaint};
  --text-on-accent: ${L.textOnAccent};
  --text-accent: ${L.textAccent};
  --text-accent-hover: ${L.textAccentHover};

  --interactive-normal: rgba(255, 255, 255, 0.88);
  --interactive-hover: rgba(255, 255, 255, 0.98);
  --interactive-accent: ${L.accent};
  --interactive-accent-hover: ${L.accentHover};

  --h1-color: ${L.textNormal};
  --h2-color: ${L.textNormal};
  --h3-color: ${L.h3Color};
  --link-color: ${L.textAccent};
  --link-color-hover: ${L.textAccentHover};
  --link-external-color: ${L.linkExternal};
  --list-marker-color: ${L.accent};

  --code-background: ${L.codeBg};
  --code-normal: ${L.codeNormal};
  --blockquote-background-color: ${rgba(L.accent, 0.055)};
  --blockquote-border-color: ${L.accent};

  --tag-background: ${rgba(L.accent, 0.09)};
  --tag-background-hover: ${rgba(L.accent, 0.17)};
  --tag-color: ${L.textAccentHover};
  --tag-border-color: ${rgba(L.accent, 0.22)};
  --tag-border-width: 1px;

  --titlebar-background: ${L.titlebarBg};
  --titlebar-background-focused: ${L.titlebarFocus};
  --ribbon-background: ${L.titlebarBg};
  --ribbon-background-collapsed: ${L.titlebarBg};
  --tab-container-background: ${L.bgSecondary};
  --tab-background-active: rgba(255, 255, 255, 0.94);
  --divider-color: ${rgba(L.accent, 0.12)};
  --divider-color-hover: ${rgba(L.accent, 0.45)};

  --scrollbar-bg: transparent;
  --scrollbar-thumb-bg: ${rgba(L.accent, 0.18)};
  --scrollbar-active-thumb-bg: ${rgba(L.accent, 0.34)};

  --synapse-surface-glass: rgba(255, 255, 255, 0.78);
  --synapse-surface-glass-strong: rgba(255, 255, 255, 0.92);
  --synapse-surface-border: rgba(255, 255, 255, 0.96);
  --synapse-outline-subtle: ${rgba(L.textNormal, 0.08)};
  --synapse-specular:
    inset 0 1.5px 0 rgba(255, 255, 255, 1),
    inset 1px 0 0 rgba(255, 255, 255, 0.82),
    0 8px 24px ${rgba(L.textNormal, 0.055)};
  --synapse-ambient: ${L.ambientBg};
  --synapse-sidebar-bg: ${L.sidebarGrad};
  --synapse-nav-active-bg: rgba(255, 255, 255, 0.90);
  --synapse-nav-active-border: ${rgba(L.accent, 0.24)};
  --synapse-nav-active-color: ${L.textAccentHover};
  --synapse-table-head-bg: ${rgba(L.accent, 0.075)};
  --synapse-table-row-hover: ${rgba(L.accent, 0.035)};

  --synapse-panel-bg: ${L.panelBg};
  --synapse-panel-ambient: ${L.panelAmbient};
  --synapse-panel-accent: ${L.accent};
  --synapse-panel-accent-2: ${L.accent2};
  --synapse-panel-text-accent: ${L.textAccent};
  --synapse-panel-text: ${L.textNormal};
  --synapse-panel-muted: ${L.textMuted};
  --synapse-panel-faint: ${L.textFaint};
  --synapse-panel-primary: ${L.panelPrimary};
  --synapse-panel-secondary: ${L.panelSecondary};
  --synapse-panel-inset: ${L.panelInset};
  --synapse-panel-user-bg: ${L.panelUserBg};
  --synapse-panel-sheen: ${L.panelSheen};
}

.theme-dark {
  --background-primary: ${D.bgPrimary};
  --background-primary-alt: ${D.bgPrimaryAlt};
  --background-secondary: ${D.bgSecondary};
  --background-secondary-alt: ${D.bgSecondaryAlt};

  --background-modifier-hover: ${rgba(D.accent, 0.14)};
  --background-modifier-active-hover: ${rgba(D.accent, 0.22)};
  --background-modifier-border: rgba(148, 163, 184, 0.16);
  --background-modifier-border-hover: ${rgba(D.textAccent, 0.34)};
  --background-modifier-border-focus: ${D.accent};
  --background-modifier-form-field: ${rgba(D.bgSecondaryAlt, 0.78)};
  --background-modifier-cover: ${rgba(D.bgSecondary, 0.72)};

  --text-normal: ${D.textNormal};
  --text-muted: ${D.textMuted};
  --text-faint: ${D.textFaint};
  --text-on-accent: ${D.textOnAccent};
  --text-accent: ${D.textAccent};
  --text-accent-hover: ${D.textAccentHover};

  --interactive-normal: ${rgba(D.bgPrimaryAlt, 0.80)};
  --interactive-hover: ${rgba(D.bgSecondaryAlt, 0.92)};
  --interactive-accent: ${D.accent};
  --interactive-accent-hover: ${D.accentHover};

  --h1-color: ${D.textNormal};
  --h2-color: ${D.h2Color};
  --h3-color: ${D.h3Color};
  --link-color: ${D.linkColor};
  --link-color-hover: ${D.linkHover};
  --link-external-color: ${D.linkExternal};
  --list-marker-color: ${D.accentHover};

  --code-background: ${D.codeBg};
  --code-normal: ${D.codeNormal};
  --blockquote-background-color: ${rgba(D.accent, 0.08)};
  --blockquote-border-color: ${D.accent};

  --tag-background: ${rgba(D.accent, 0.16)};
  --tag-background-hover: ${rgba(D.accent, 0.26)};
  --tag-color: ${D.textAccentHover};
  --tag-border-color: ${rgba(D.textAccent, 0.28)};
  --tag-border-width: 1px;

  --titlebar-background: ${D.titlebarBg};
  --titlebar-background-focused: ${D.titlebarFocus};
  --ribbon-background: ${D.titlebarBg};
  --ribbon-background-collapsed: ${D.titlebarBg};
  --tab-container-background: ${D.bgSecondary};
  --tab-background-active: ${rgba(D.bgPrimaryAlt, 0.78)};
  --divider-color: rgba(148, 163, 184, 0.16);
  --divider-color-hover: ${rgba(D.accentHover, 0.56)};

  --scrollbar-bg: transparent;
  --scrollbar-thumb-bg: ${rgba(D.textAccent, 0.20)};
  --scrollbar-active-thumb-bg: ${rgba(D.textAccent, 0.36)};

  --synapse-surface-glass: ${rgba(D.bgPrimaryAlt, 0.68)};
  --synapse-surface-glass-strong: ${rgba(D.bgPrimaryAlt, 0.88)};
  --synapse-surface-border: rgba(255, 255, 255, 0.14);
  --synapse-outline-subtle: rgba(255, 255, 255, 0.14);
  --synapse-specular: inset 0 1px 0 rgba(255, 255, 255, 0.18), 0 10px 28px rgba(0, 0, 0, 0.28);
  --synapse-ambient: ${D.ambientBg};
  --synapse-sidebar-bg: ${D.sidebarGrad};
  --synapse-nav-active-bg: color-mix(in srgb, var(--interactive-accent) 22%, transparent);
  --synapse-nav-active-border: ${rgba(D.textAccent, 0.26)};
  --synapse-nav-active-color: ${D.textNormal};
  --synapse-table-head-bg: ${rgba(D.accent, 0.14)};
  --synapse-table-row-hover: ${rgba(D.accent, 0.08)};

  --synapse-panel-bg: ${D.panelBg};
  --synapse-panel-ambient: ${D.panelAmbient};
  --synapse-panel-accent: ${D.accent};
  --synapse-panel-accent-2: ${D.accent2};
  --synapse-panel-text-accent: ${D.textAccent};
  --synapse-panel-text: ${D.textNormal};
  --synapse-panel-muted: ${D.textMuted};
  --synapse-panel-faint: ${D.textFaint};
  --synapse-panel-primary: ${D.panelPrimary};
  --synapse-panel-secondary: ${D.panelSecondary};
  --synapse-panel-inset: ${D.panelInset};
  --synapse-panel-user-bg: ${D.panelUserBg};
  --synapse-panel-sheen: ${D.panelSheen};
  --synapse-panel-user-author: ${D.userAuthorColor};
}

/* ---------- Workspace Canvas & Translucent Chrome ---------- */
.workspace-split.mod-root .view-content {
  background-color: var(--background-primary);
  background-image: var(--synapse-ambient);
}

.workspace-split.mod-left-split,
.workspace-split.mod-left-split .workspace-leaf-content {
  background: var(--synapse-sidebar-bg);
}

.workspace-ribbon.mod-left {
  border-right: 1px solid var(--divider-color);
}

.workspace-tab-header.is-active {
  background: var(--tab-background-active);
  border: 1px solid var(--synapse-outline-subtle);
  box-shadow: var(--synapse-specular);
  border-radius: 10px 10px 0 0;
}

.workspace-tab-header-inner-icon {
  color: var(--text-accent);
}

::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}

::-webkit-scrollbar-track {
  background: transparent;
}

::-webkit-scrollbar-thumb {
  background: var(--scrollbar-thumb-bg);
  border-radius: 999px;
}

::-webkit-scrollbar-thumb:hover {
  background: var(--scrollbar-active-thumb-bg);
}

.nav-file-title,
.nav-folder-title {
  border-radius: 9px;
  margin: 1px 4px;
  padding-top: 4px;
  padding-bottom: 4px;
  transition: background-color 0.14s ease, color 0.14s ease, box-shadow 0.14s ease;
}

.nav-file-title.is-active {
  background: var(--synapse-nav-active-bg);
  color: var(--synapse-nav-active-color);
  font-weight: 560;
  border: 1px solid var(--synapse-nav-active-border);
  box-shadow: inset 2.5px 0 0 var(--interactive-accent), 0 2px 8px color-mix(in srgb, var(--interactive-accent) 12%, transparent);
}

/* ---------- Floating Glass Status Bar ---------- */
.status-bar {
  background: var(--synapse-surface-glass);
  border-top: 1px solid var(--synapse-surface-border);
  border-left: 1px solid var(--synapse-surface-border);
  color: var(--text-muted);
  font-size: 11.5px;
  -webkit-backdrop-filter: blur(18px) saturate(190%);
  backdrop-filter: blur(18px) saturate(190%);
  box-shadow: var(--synapse-specular);
  border-top-left-radius: 12px;
  padding: 1px 10px;
}

/* ---------- Frosted Modals, Menus & Popovers ---------- */
.menu,
.suggestion-container,
.popover {
  background: var(--synapse-surface-glass-strong);
  border: 1px solid var(--synapse-outline-subtle);
  -webkit-backdrop-filter: blur(22px) saturate(190%);
  backdrop-filter: blur(22px) saturate(190%);
  box-shadow: var(--synapse-specular);
  border-radius: 14px;
}

.modal {
  background: var(--synapse-surface-glass-strong);
  border: 1px solid var(--synapse-outline-subtle);
  box-shadow: var(--synapse-specular);
  border-radius: 18px;
}

.vertical-tab-nav-item {
  border-radius: 8px;
}

.vertical-tab-nav-item.is-active {
  background: color-mix(in srgb, var(--interactive-accent) 12%, transparent);
  color: var(--text-accent);
  font-weight: 560;
}

/* ---------- Markdown Page & Editor Polish ---------- */
.markdown-source-view.mod-cm6 .cm-scroller,
.markdown-preview-view {
  font-feature-settings: "cv02", "cv03", "cv04", "cv11";
}

.metadata-container {
  background: var(--synapse-surface-glass);
  border: 1px solid var(--synapse-outline-subtle);
  -webkit-backdrop-filter: blur(16px) saturate(175%);
  backdrop-filter: blur(16px) saturate(175%);
  box-shadow: var(--synapse-specular);
  border-radius: 14px;
  padding: 10px 14px;
  margin-bottom: 14px;
}

.multi-select-pill {
  background: var(--tag-background);
  color: var(--tag-color);
  border: 1px solid var(--tag-border-color);
  border-radius: 999px;
}

.HyperMD-header-1,
.markdown-rendered h1 {
  padding-bottom: 0.28em;
  border-bottom: 1px solid var(--background-modifier-border);
  letter-spacing: -0.015em;
}

.HyperMD-header-2,
.markdown-rendered h2 {
  padding-left: 10px;
  border-left: 3px solid var(--interactive-accent);
}

a.internal-link,
.cm-hmd-internal-link {
  text-decoration: none;
  padding: 1px 6px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--interactive-accent) 10%, transparent);
  transition: background-color 0.14s ease;
}

a.internal-link:hover,
.cm-hmd-internal-link:hover {
  background: color-mix(in srgb, var(--interactive-accent) 20%, transparent);
  text-decoration: none;
}

.markdown-rendered blockquote,
.HyperMD-quote {
  border-left: 3px solid var(--interactive-accent);
  background: var(--blockquote-background-color);
  border-radius: 0 10px 10px 0;
  padding-top: 6px;
  padding-bottom: 6px;
}

.callout {
  border-radius: 14px;
  border: 1px solid var(--synapse-outline-subtle);
  background: var(--synapse-surface-glass);
  box-shadow: var(--synapse-specular);
}

.markdown-rendered pre,
.HyperMD-codeblock {
  border-radius: 12px;
  border: 1px solid var(--synapse-outline-subtle);
}

.markdown-rendered table {
  border-collapse: separate;
  border-spacing: 0;
  width: 100%;
  border: 1px solid var(--synapse-outline-subtle);
  border-radius: 12px;
  overflow: hidden;
  background: var(--synapse-surface-glass);
}

.markdown-rendered th {
  background: var(--synapse-table-head-bg);
  color: var(--text-normal);
  font-weight: 600;
  border-bottom: 1px solid var(--background-modifier-border);
}

.markdown-rendered tr:hover td {
  background: var(--synapse-table-row-hover);
}

.markdown-rendered th,
.markdown-rendered td {
  border-color: var(--background-modifier-border);
  padding: 7px 11px;
}

/* ---------- Inline Synapse Task Cards ---------- */
.ag-task-card {
  border-radius: 16px;
  border: 1px solid var(--synapse-outline-subtle);
  background: var(--synapse-surface-glass);
  -webkit-backdrop-filter: blur(18px) saturate(190%);
  backdrop-filter: blur(18px) saturate(190%);
  box-shadow: var(--synapse-specular);
  padding: 14px 16px;
}

.ag-task-prompt {
  border-radius: 10px;
  background: var(--background-modifier-form-field);
  border: 1px solid var(--background-modifier-border);
}

body button.ag-task-run-btn,
.ag-task-run-btn {
  border-radius: 999px;
  background: linear-gradient(135deg, var(--interactive-accent), color-mix(in srgb, var(--interactive-accent) 78%, var(--synapse-panel-accent-2, #8b5cf6)));
  background-color: var(--interactive-accent);
  color: var(--text-on-accent, #ffffff);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.24), 0 4px 14px color-mix(in srgb, var(--interactive-accent) 28%, transparent);
}
`;
}

for (const theme of THEMES) {
  const dir = path.join(outBase, theme.name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify(
      {
        name: theme.name,
        version: theme.version,
        minAppVersion: '1.4.0',
        author: 'Synapse Bridge',
      },
      null,
      2
    ) + '\n',
    'utf-8'
  );
  fs.writeFileSync(path.join(dir, 'theme.css'), renderThemeCss(theme), 'utf-8');
  console.log(`Generated theme bundle: ${theme.name}`);
}
