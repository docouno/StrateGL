import { srgbToGray } from '../color.js';
import type { SrgbColor } from '../render/backend.js';
import type { ViewMode } from '../viewport/geometry.js';
import type {
  AssemblyTint,
  WorldFieldConfig,
  WorldFieldStyle,
  WorldFieldView,
  WorldPack,
  WorldPalette,
  WorldTheme,
  WorldView,
} from './types.js';
import { check, checkObject, deepFreeze, forEachDense, normZero, own } from './validate.js';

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

const PALETTE_KEYS = ['background', 'field', 'outline', 'hairline', 'contact', 'accent'] as const;

export interface CheckedView {
  readonly mode: ViewMode;
  readonly theme: WorldTheme;
  readonly monochrome: boolean;
  readonly cellPitchCss: number;
}

export function checkedView(raw: WorldView | WorldFieldView, withPitch: boolean): CheckedView {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RangeError('Expected an object for view');
  }
  const mode = own(raw, 'mode');
  if (mode !== 'isometric' && mode !== 'plan') {
    throw new RangeError(`Invalid view mode "${String(mode)}"`);
  }
  const theme = own(raw, 'theme');
  if (theme !== undefined && theme !== 'dark' && theme !== 'light') {
    throw new RangeError(`Invalid view theme "${String(theme)}"`);
  }
  const monochrome = own(raw, 'monochrome');
  if (monochrome !== undefined && typeof monochrome !== 'boolean') {
    throw new RangeError(`Invalid view monochrome flag "${String(monochrome)}"`);
  }
  let cellPitchCss = 0;
  if (withPitch) {
    const pitch = own(raw as WorldFieldView, 'cellPitchCss');
    if (
      pitch !== undefined &&
      (typeof pitch !== 'number' || !Number.isFinite(pitch) || pitch < 0)
    ) {
      throw new RangeError(`Invalid view cellPitchCss "${String(pitch)}"`);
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
  readonly palette: (theme: WorldTheme) => WorldPalette;
  readonly outlineTint: (theme: WorldTheme, monochrome: boolean) => AssemblyTint;
  readonly defaultAccentTint: (theme: WorldTheme, monochrome: boolean) => AssemblyTint;
  readonly fieldStyle: (view: WorldFieldView) => WorldFieldStyle;
}

export function compileAppearance(pack: WorldPack): CompiledAppearance {
  const palettesSource = checkObject(
    own(pack, 'palettes'),
    `palettes in pack "${pack.id}"`,
  ) as unknown as WorldPack['palettes'];

  function copyPalette(theme: WorldTheme): WorldPalette {
    const source = checkObject(
      own(palettesSource, theme),
      `${theme} palette in pack "${pack.id}"`,
    ) as unknown as WorldPalette;
    const palette = {} as Record<(typeof PALETTE_KEYS)[number], SrgbColor>;
    for (const key of PALETTE_KEYS) {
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
        `Invalid opaque sRGB color (alpha must be 1) for ${theme}.${key} in pack "${pack.id}"`,
      );
      palette[key] = [normZero(color[0]), normZero(color[1]), normZero(color[2]), 1];
    }
    return palette;
  }

  const palettes: Record<WorldTheme, WorldPalette> = {
    dark: copyPalette('dark'),
    light: copyPalette('light'),
  };

  const field = checkObject(
    own(pack, 'field'),
    `field in pack "${pack.id}"`,
  ) as unknown as WorldFieldConfig;
  const outlineWidthCss = own(field, 'outlineWidthCss');
  const hairline = checkObject(
    own(field, 'hairline'),
    `field.hairline in pack "${pack.id}"`,
  ) as unknown as WorldFieldConfig['hairline'];
  const contact = checkObject(
    own(field, 'contact'),
    `field.contact in pack "${pack.id}"`,
  ) as unknown as WorldFieldConfig['contact'];
  const hairlineWidth = own(hairline, 'widthCss');
  const minCellPitchCss = own(hairline, 'minCellPitchCss');
  const rawModes = own(hairline, 'modes');
  const contactWidth = own(contact, 'widthCss');
  const radiusWorld = own(contact, 'radiusWorld');

  for (const value of [outlineWidthCss, hairlineWidth, contactWidth, radiusWorld]) {
    check(
      typeof value === 'number' &&
        Number.isFinite(value) &&
        Number.isFinite(Math.fround(value)) &&
        Math.fround(value) > 0,
      `Invalid field stroke or contact radiusWorld in pack "${pack.id}"`,
    );
  }
  const modes = new Set<ViewMode>();
  check(
    typeof minCellPitchCss === 'number' && Number.isFinite(minCellPitchCss) && minCellPitchCss >= 0,
    `Invalid hairline minCellPitchCss in pack "${pack.id}"`,
  );
  forEachDense(
    rawModes as readonly ViewMode[],
    `field.hairline.modes in pack "${pack.id}"`,
    (mode) => {
      check(
        mode === 'isometric' || mode === 'plan',
        `Invalid hairline mode "${String(mode)}" in pack "${pack.id}"`,
      );
      modes.add(mode);
    },
  );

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
        outline: { color: pick('outline'), widthCss: outlineWidthCss as number },
        hairline: showHairline
          ? { color: pick('hairline'), widthCss: hairlineWidth as number }
          : null,
        contact: {
          color: pick('contact'),
          widthCss: contactWidth as number,
          radiusWorld: radiusWorld as number,
        },
      });
    };
    return [make(false, false), make(false, true), make(true, false), make(true, true)];
  }

  return {
    palette: (theme: WorldTheme) => palettes[theme],
    outlineTint: (theme: WorldTheme, monochrome: boolean) =>
      outlineTints[theme][monochrome ? 1 : 0],
    defaultAccentTint: (theme: WorldTheme, monochrome: boolean) =>
      defaultAccentTints[theme][monochrome ? 1 : 0],
    fieldStyle: (view: WorldFieldView): WorldFieldStyle => {
      const checked = checkedView(view, true);
      const showHairline = modes.has(checked.mode) && checked.cellPitchCss >= minCellPitchCss;
      const index = (checked.monochrome ? 2 : 0) + (showHairline ? 1 : 0);
      return styles[checked.theme][index]!;
    },
  };
}
