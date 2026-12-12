import type { DebugFlags, ViewMode, WorldTheme } from 'strategl';

const scenes = [
  'prisms-100',
  'prisms-10k',
  'multi-footprint',
  'nested-graph',
  'spatial-summaries',
  'far-coords',
] as const;
const debugKeys = ['footprint', 'ports', 'origin'] as const;
export type ScenePreset = (typeof scenes)[number];

export interface Settings {
  readonly scene: ScenePreset;
  readonly mode: ViewMode;
  readonly pack: 'prisms';
  readonly drawer: 'closed' | 'assets' | 'controls';
  readonly night: boolean;
  readonly mono: boolean;
  readonly motion: 'system' | 'reduce' | 'allow';
  readonly preview: 'iso' | 'plan' | 'both';
  readonly previewTheme: 'inherit' | WorldTheme;
  readonly lit: boolean;
  readonly debug: Required<DebugFlags>;
}

export const defaultSettings: Settings = {
  scene: 'prisms-10k',
  mode: 'isometric',
  pack: 'prisms',
  drawer: 'closed',
  night: true,
  mono: false,
  motion: 'system',
  preview: 'both',
  previewTheme: 'inherit',
  lit: false,
  debug: { footprint: false, ports: true, origin: false },
};

function decodeDebug(value: string | undefined): Required<DebugFlags> {
  const keys = value === 'none' ? [] : value?.split(',');
  if (
    !keys ||
    new Set(keys).size !== keys.length ||
    keys.some((key) => !debugKeys.some((name) => name === key))
  ) {
    return defaultSettings.debug;
  }
  return {
    footprint: keys.includes('footprint'),
    ports: keys.includes('ports'),
    origin: keys.includes('origin'),
  };
}

export function parseSettings(search: string): Settings {
  const params = new URLSearchParams(search);
  function single(key: keyof Settings) {
    const values = params.getAll(key);
    return values.length === 1 ? values[0] : undefined;
  }
  function choice<T extends string>(key: keyof Settings, options: readonly T[], fallback: T): T {
    const value = single(key);
    return options.find((option) => option === value) ?? fallback;
  }
  function flag(key: 'night' | 'mono' | 'lit') {
    const value = single(key);
    return value === '1' ? true : value === '0' ? false : defaultSettings[key];
  }
  return {
    scene: choice('scene', scenes, defaultSettings.scene),
    mode: choice('mode', ['isometric', 'plan'], defaultSettings.mode),
    pack: 'prisms',
    drawer: choice('drawer', ['closed', 'assets', 'controls'], defaultSettings.drawer),
    night: flag('night'),
    mono: flag('mono'),
    motion: choice('motion', ['system', 'reduce', 'allow'], defaultSettings.motion),
    preview: choice('preview', ['iso', 'plan', 'both'], defaultSettings.preview),
    previewTheme: choice(
      'previewTheme',
      ['inherit', 'dark', 'light'],
      defaultSettings.previewTheme,
    ),
    lit: flag('lit'),
    debug: decodeDebug(single('debug')),
  };
}

function encode(value: Settings[keyof Settings]): string {
  if (typeof value === 'boolean') {
    return value ? '1' : '0';
  }
  if (typeof value === 'string') {
    return value;
  }
  return debugKeys.filter((key) => value[key]).join(',') || 'none';
}

/** Return a canonical location.search; the default view has a clean URL. */
export function serializeSettings(settings: Settings): string {
  const params = new URLSearchParams();
  for (const key of Object.keys(defaultSettings) as (keyof Settings)[]) {
    const value = encode(settings[key]);
    if (value !== encode(defaultSettings[key])) {
      params.set(key, value);
    }
  }
  return params.size ? '?' + params.toString() : '';
}
