import type { RenderPalette, SrgbColor } from '../render/backend.js';
import type { ViewMode } from '../viewport/geometry.js';
import { paletteAccent, paletteFieldStyle } from '../world/compile.js';
import type { CompiledWorldPack, WorldFieldStyle, WorldTheme } from '../world/types.js';

interface WorldPaint {
  readonly style: WorldFieldStyle;
  readonly background: SrgbColor;
  readonly palette: RenderPalette;
}

const paints = new WeakMap<WorldFieldStyle, WorldPaint>();

export function worldPalette(
  world: CompiledWorldPack,
  mode: ViewMode,
  theme: WorldTheme,
  monochrome: boolean,
  cellPitchCss = 0,
): WorldPaint {
  const style = paletteFieldStyle(world, mode, theme, monochrome, cellPitchCss);
  const existing = paints.get(style);
  if (existing) {
    return existing;
  }
  const palette: RenderPalette = {
    field: style.field,
    outline: style.outline.color,
    hairline: style.hairline?.color ?? null,
    contact: style.contact.color,
    accent: [...paletteAccent(world, theme, monochrome), 1],
    monochrome,
  };
  const paint = { style, background: style.background, palette };
  paints.set(style, paint);
  return paint;
}
