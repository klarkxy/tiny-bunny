import type { ColorPalette } from '@tiny-bunny/shared-contract';
import type { CSSProperties } from 'react';

export const palettes = {
  slate: { label: '石墨', accent: '#508bdc', background: '#808080' },
  ocean: { label: '海蓝', accent: '#028ac4', background: '#427acf' },
  forest: { label: '松绿', accent: '#159276', background: '#41936c' },
  plum: { label: '藤紫', accent: '#8960d1', background: '#8a59ce' },
  sand: { label: '暖砂', accent: '#bc731f', background: '#c28d46' },
} as const;

export const defaultPalette: ColorPalette = {
  preset: 'slate',
  accent: '#417fda',
  background: '#547798',
};

export function paletteStyle(palette: ColorPalette = defaultPalette) {
  const colors =
    palette.preset === 'custom' ? palette : palettes[palette.preset];
  if (!colors || palette.preset === 'slate') return undefined;
  return {
    '--tint': colors.background,
    '--highlight': colors.accent,
  } as CSSProperties;
}
