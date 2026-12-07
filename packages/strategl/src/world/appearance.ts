import type { SrgbColor } from '../render/backend.js';
import { check } from './atlas.js';
import type { AssemblyTint, WorldFieldStyle, WorldPack, WorldPalette, WorldView } from './types.js';

function linear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function gray([r, g, b, a]: SrgbColor): SrgbColor {
  const l = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  const c = l <= 0.0031308 ? 12.92 * l : 1.055 * l ** (1 / 2.4) - 0.055;
  const unit = Math.min(1, Math.max(0, c));
  return [unit, unit, unit, a];
}

export function accentColor(value: unknown): SrgbColor | undefined {
  if (typeof value !== 'string' || value.length !== 7 || !/^#[\da-f]{6}$/i.test(value)) {
    return undefined;
  }
  const rgb = Number.parseInt(value.slice(1), 16);
  return [(rgb >> 16) / 255, ((rgb >> 8) & 255) / 255, (rgb & 255) / 255, 1];
}

export function tintColor(color: SrgbColor, monochrome: boolean | undefined): AssemblyTint {
  const [r, g, b] = monochrome ? gray(color) : color;
  return [r, g, b];
}

const PALETTE_KEYS = ['background', 'field', 'outline', 'hairline', 'contact', 'accent'] as const;

interface CompiledAppearance {
  palette(view: WorldView): WorldPalette;
  fieldStyle: (view: WorldView) => WorldFieldStyle;
}

export function compileAppearance(pack: WorldPack): CompiledAppearance {
  function copyPalette(theme: 'dark' | 'light'): WorldPalette {
    const source = pack.palettes[theme];
    const palette = {} as Record<(typeof PALETTE_KEYS)[number], SrgbColor>;
    for (const key of PALETTE_KEYS) {
      const color = source[key];
      check(
        Array.isArray(color) &&
          color.length === 4 &&
          color[3] === 1 &&
          [color[0], color[1], color[2]].every((c) => Number.isFinite(c) && c >= 0 && c <= 1),
        `Invalid ${theme} ${key} in pack "${pack.id}"`,
      );
      palette[key] = [color[0], color[1], color[2], 1];
    }
    return palette;
  }
  const palettes = { dark: copyPalette('dark'), light: copyPalette('light') };
  const { outlineWidthCss, hairline, contact } = pack.field;
  const { widthCss: hairlineWidth, minCellPitchCss } = hairline;
  const { widthCss: contactWidth, radius } = contact;
  const modes = new Set(hairline.modes);

  for (const value of [outlineWidthCss, hairlineWidth, contactWidth, radius]) {
    check(
      Number.isFinite(value) && Number.isFinite(Math.fround(value)) && Math.fround(value) > 0,
      `Invalid field stroke or contact radius in pack "${pack.id}"`,
    );
  }
  check(
    Number.isFinite(minCellPitchCss) &&
      minCellPitchCss >= 0 &&
      [...modes].every((mode) => mode === 'isometric' || mode === 'plan'),
    `Invalid hairline visibility in pack "${pack.id}"`,
  );

  return {
    palette: (view: WorldView) => palettes[view.theme ?? 'dark'],
    fieldStyle: (view: WorldView): WorldFieldStyle => {
      const palette = palettes[view.theme ?? 'dark'];
      const color = (key: keyof WorldPalette): SrgbColor => {
        const [r, g, b, a] = palette[key];
        return view.monochrome ? gray(palette[key]) : [r, g, b, a];
      };
      return {
        background: color('background'),
        field: color('field'),
        outline: { color: color('outline'), widthCss: outlineWidthCss },
        hairline:
          modes.has(view.mode) && (view.cellPitchCss ?? 0) >= minCellPitchCss
            ? { color: color('hairline'), widthCss: hairlineWidth }
            : null,
        contact: { color: color('contact'), widthCss: contactWidth, radius },
      };
    },
  };
}
