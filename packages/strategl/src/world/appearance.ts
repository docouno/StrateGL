import { srgbToGray } from '../color.js';
import type { SrgbColor } from '../render/backend.js';
import type { ViewMode } from '../viewport/geometry.js';
import type {
  AssemblyTint,
  WorldFieldStyle,
  WorldFieldView,
  WorldPalette,
  WorldTheme,
} from './types.js';
import {
  check,
  checkObject,
  deepFreeze,
  forEachDense,
  formatValue,
  isPlainObject,
  normZero,
  own,
} from './validate.js';

export function accentColor(value: unknown): SrgbColor | undefined {
  if (typeof value !== 'string' || value.length !== 7 || !/^#[\da-f]{6}$/i.test(value)) {
    return undefined;
  }
  const rgb = Number.parseInt(value.slice(1), 16);
  return [(rgb >> 16) / 255, ((rgb >> 8) & 255) / 255, (rgb & 255) / 255, 1];
}

export function tintColor(color: SrgbColor, monochrome: boolean): AssemblyTint {
  const [r, g, b] = monochrome ? srgbToGray(color) : color;
  return [r, g, b];
}

export interface CheckedView {
  readonly mode: ViewMode;
  readonly theme: WorldTheme;
  readonly monochrome: boolean;
  readonly cellPitchCss: number;
}

export function checkedView(raw: unknown, withPitch: boolean): CheckedView {
  if (!isPlainObject(raw)) {
    throw new RangeError('Expected an object for view');
  }
  const mode = own(raw, 'mode');
  if (mode !== 'isometric' && mode !== 'plan') {
    throw new RangeError(`Invalid view mode "${formatValue(mode)}"`);
  }
  const theme = own(raw, 'theme');
  if (theme !== undefined && theme !== 'dark' && theme !== 'light') {
    throw new RangeError(`Invalid view theme "${formatValue(theme)}"`);
  }
  const monochrome = own(raw, 'monochrome');
  if (monochrome !== undefined && typeof monochrome !== 'boolean') {
    throw new RangeError(`Invalid view monochrome flag "${formatValue(monochrome)}"`);
  }
  let cellPitchCss = 0;
  if (withPitch) {
    const pitch = own(raw, 'cellPitchCss');
    if (
      pitch !== undefined &&
      (typeof pitch !== 'number' || !Number.isFinite(pitch) || pitch < 0)
    ) {
      throw new RangeError(`Invalid view cellPitchCss "${formatValue(pitch)}"`);
    }
    cellPitchCss = pitch ?? 0;
  }
  return {
    mode,
    theme: theme ?? 'dark',
    monochrome: monochrome ?? false,
    cellPitchCss,
  };
}

export interface CompiledAppearance {
  readonly outlineTint: (theme: WorldTheme, monochrome: boolean) => AssemblyTint;
  readonly defaultAccentTint: (theme: WorldTheme, monochrome: boolean) => AssemblyTint;
  readonly fieldStyle: (view: WorldFieldView) => WorldFieldStyle;
  readonly fieldStyleFor: (
    mode: ViewMode,
    theme: WorldTheme,
    monochrome: boolean,
    cellPitchCss: number,
  ) => WorldFieldStyle;
}

function positiveFloat32(value: unknown, message: string): number {
  check(
    typeof value === 'number' &&
      Number.isFinite(value) &&
      Number.isFinite(Math.fround(value)) &&
      Math.fround(value) > 0,
    message,
  );
  return value;
}

export function compileAppearance(
  pack: Record<string, unknown>,
  packId: string,
): CompiledAppearance {
  const palettesSource = checkObject(own(pack, 'palettes'), `palettes in pack "${packId}"`);

  function copyColor(source: Record<string, unknown>, theme: WorldTheme, key: string): SrgbColor {
    const color = own(source, key);
    check(
      Array.isArray(color) &&
        color.length === 4 &&
        Object.hasOwn(color, 0) &&
        Object.hasOwn(color, 1) &&
        Object.hasOwn(color, 2) &&
        Object.hasOwn(color, 3) &&
        typeof color[0] === 'number' &&
        typeof color[1] === 'number' &&
        typeof color[2] === 'number' &&
        Number.isFinite(color[0]) &&
        Number.isFinite(color[1]) &&
        Number.isFinite(color[2]) &&
        color[0] >= 0 &&
        color[0] <= 1 &&
        color[1] >= 0 &&
        color[1] <= 1 &&
        color[2] >= 0 &&
        color[2] <= 1 &&
        color[3] === 1,
      `Invalid opaque sRGB color (alpha must be 1) for ${theme}.${key} in pack "${packId}"`,
    );
    return [normZero(color[0]), normZero(color[1]), normZero(color[2]), 1];
  }

  function copyPalette(theme: WorldTheme): WorldPalette {
    const source = checkObject(own(palettesSource, theme), `${theme} palette in pack "${packId}"`);
    return {
      background: copyColor(source, theme, 'background'),
      field: copyColor(source, theme, 'field'),
      outline: copyColor(source, theme, 'outline'),
      hairline: copyColor(source, theme, 'hairline'),
      contact: copyColor(source, theme, 'contact'),
      accent: copyColor(source, theme, 'accent'),
    };
  }

  const palettes: Record<WorldTheme, WorldPalette> = {
    dark: copyPalette('dark'),
    light: copyPalette('light'),
  };

  const field = checkObject(own(pack, 'field'), `field in pack "${packId}"`);
  const strokeError = `Invalid field stroke or contact radiusWorld in pack "${packId}"`;
  const outlineWidthCss = positiveFloat32(own(field, 'outlineWidthCss'), strokeError);
  const hairline = checkObject(own(field, 'hairline'), `field.hairline in pack "${packId}"`);
  const contact = checkObject(own(field, 'contact'), `field.contact in pack "${packId}"`);
  const hairlineWidth = positiveFloat32(own(hairline, 'widthCss'), strokeError);
  const contactWidth = positiveFloat32(own(contact, 'widthCss'), strokeError);
  const radiusWorld = positiveFloat32(own(contact, 'radiusWorld'), strokeError);
  const rawMinPitch = own(hairline, 'minCellPitchCss');
  check(
    typeof rawMinPitch === 'number' && Number.isFinite(rawMinPitch) && rawMinPitch >= 0,
    `Invalid hairline minCellPitchCss in pack "${packId}"`,
  );
  const minCellPitchCss = rawMinPitch;
  const modes = new Set<ViewMode>();
  forEachDense(own(hairline, 'modes'), `field.hairline.modes in pack "${packId}"`, (mode) => {
    check(
      mode === 'isometric' || mode === 'plan',
      `Invalid hairline mode "${formatValue(mode)}" in pack "${packId}"`,
    );
    modes.add(mode);
  });

  // Precompute all 8 view combinations (theme x monochrome x hairlineVisible) for zero-allocation lookup.
  const styles: Record<
    WorldTheme,
    readonly [WorldFieldStyle, WorldFieldStyle, WorldFieldStyle, WorldFieldStyle]
  > = {
    dark: buildStyles(palettes.dark),
    light: buildStyles(palettes.light),
  };
  const outlineTints: Record<WorldTheme, readonly [AssemblyTint, AssemblyTint]> = {
    dark: [
      Object.freeze(tintColor(palettes.dark.outline, false)),
      Object.freeze(tintColor(palettes.dark.outline, true)),
    ],
    light: [
      Object.freeze(tintColor(palettes.light.outline, false)),
      Object.freeze(tintColor(palettes.light.outline, true)),
    ],
  };
  const defaultAccentTints: Record<WorldTheme, readonly [AssemblyTint, AssemblyTint]> = {
    dark: [
      Object.freeze(tintColor(palettes.dark.accent, false)),
      Object.freeze(tintColor(palettes.dark.accent, true)),
    ],
    light: [
      Object.freeze(tintColor(palettes.light.accent, false)),
      Object.freeze(tintColor(palettes.light.accent, true)),
    ],
  };

  function buildStyles(
    palette: WorldPalette,
  ): readonly [WorldFieldStyle, WorldFieldStyle, WorldFieldStyle, WorldFieldStyle] {
    const make = (monochrome: boolean, showHairline: boolean): WorldFieldStyle => {
      const pick = (key: keyof WorldPalette): SrgbColor =>
        monochrome ? srgbToGray(palette[key]) : [...palette[key]];
      return deepFreeze({
        background: pick('background'),
        field: pick('field'),
        outline: { color: pick('outline'), widthCss: outlineWidthCss },
        hairline: showHairline ? { color: pick('hairline'), widthCss: hairlineWidth } : null,
        contact: {
          color: pick('contact'),
          widthCss: contactWidth,
          radiusWorld,
        },
      });
    };
    return [make(false, false), make(false, true), make(true, false), make(true, true)];
  }

  function fieldStyleFor(
    mode: ViewMode,
    theme: WorldTheme,
    monochrome: boolean,
    cellPitchCss: number,
  ): WorldFieldStyle {
    const showHairline = modes.has(mode) && cellPitchCss >= minCellPitchCss;
    return styles[theme][(monochrome ? 2 : 0) + (showHairline ? 1 : 0)]!;
  }

  return {
    outlineTint: (theme: WorldTheme, monochrome: boolean) =>
      outlineTints[theme][monochrome ? 1 : 0],
    defaultAccentTint: (theme: WorldTheme, monochrome: boolean) =>
      defaultAccentTints[theme][monochrome ? 1 : 0],
    fieldStyle: (view: WorldFieldView): WorldFieldStyle => {
      const checked = checkedView(view, true);
      return fieldStyleFor(checked.mode, checked.theme, checked.monochrome, checked.cellPitchCss);
    },
    fieldStyleFor,
  };
}
