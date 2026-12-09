import type { RenderPalette } from '../render/backend.js';
import type { ViewMode } from '../viewport/geometry.js';
import { paletteAccent } from '../world/compile.js';
import type { CompiledWorldPack, WorldTheme } from '../world/types.js';

export function worldPalette(
  world: CompiledWorldPack,
  mode: ViewMode,
  theme: WorldTheme,
  monochrome: boolean,
  cellPitchCss = 0,
) {
  const style = world.fieldStyle({ mode, theme, monochrome, cellPitchCss });
  const palette: RenderPalette = {
    field: style.field,
    outline: style.outline.color,
    hairline: style.hairline?.color ?? null,
    contact: style.contact.color,
    accent: [...paletteAccent(world, theme, monochrome), 1],
    monochrome,
  };
  return { background: style.background, palette };
}
