import type { DebugFlags, ViewMode, WorldTheme } from 'strategl';
import type { PlacementMode } from 'strategl/layout';
import type { OverlayAccess, OverlayCache, OverlayEdition } from './overlay-regions/host.js';

export const sceneLabels = {
  'prisms-100': 'Prisms 100',
  'prisms-10k': 'Prisms 10k',
  'multi-footprint': 'Multi-footprint · 1×1 / 3×1 / 3×2',
  'labels-sparse': 'Labels · Sparse map',
  'labels-dense': 'Labels · Dense map',
  'labels-regions': 'Labels · Region detail',
  'nested-graph': 'Nested graph',
  'placement-modes': 'Placement modes',
  'shared-corridors': 'Shared corridors',
  placement: 'Move or swap nodes',
  'mermaid-flowchart': 'Mermaid · Flowchart',
  'routed-plan': 'Routed plan · Decision and merge',
  drakon: 'DRAKON · Review an algorithm',
  'progressive-mixed': 'Progressive · Mixed tree',
  'progressive-100k': 'Progressive · Flat 100k',
  precomputed: 'Precomputed map · Load regions',
  'overlay-regions': 'Overlay regions · Reveal targets',
  'spatial-summaries': 'Spatial summaries',
  'lod-regions': 'LOD · Neighboring regions',
  'lod-uneven': 'LOD · Uneven branches',
  'lod-deep': 'LOD · 64 levels',
  'lod-flat-100k': 'LOD · Flat 100k',
  'far-coords': 'Far coordinates · ±1e6',
};
export const placements = ['separated', 'continuous', 'docked'] as const;
export const overlayEditions: readonly OverlayEdition[] = ['v1', 'v2'];
export const overlayAccessLevels: readonly OverlayAccess[] = ['all', 'restricted'];
export const overlayCaches: readonly OverlayCache[] = ['default', 'tight'];
export type ScenePreset = keyof typeof sceneLabels;
type PlanPreset = 'routed-plan' | 'mermaid-flowchart' | 'drakon';
type PrecomputedPreset = 'precomputed' | 'overlay-regions';

export function isPlan(scene: ScenePreset): scene is PlanPreset {
  return scene === 'routed-plan' || scene === 'mermaid-flowchart' || scene === 'drakon';
}

export function isPrecomputed(scene: ScenePreset): scene is PrecomputedPreset {
  return scene === 'precomputed' || scene === 'overlay-regions';
}

export type PlacedPreset = Exclude<
  ScenePreset,
  PlanPreset | PrecomputedPreset | `progressive-${string}`
>;
const scenes = Object.keys(sceneLabels) as ScenePreset[];
const debugKeys = ['footprint', 'ports', 'origin'] as const;

export interface Settings {
  readonly scene: ScenePreset;
  readonly placement: PlacementMode;
  readonly edition: OverlayEdition;
  readonly access: OverlayAccess;
  readonly cache: OverlayCache;
  readonly mode: ViewMode;
  readonly pack: 'prisms';
  readonly drawer: 'closed' | 'assets' | 'controls';
  readonly night: boolean;
  readonly mono: boolean;
  readonly labels: boolean;
  readonly edit: boolean;
  readonly lod: boolean;
  readonly names: 'base' | 'multilingual';
  readonly motion: 'system' | 'reduce' | 'allow';
  readonly preview: 'iso' | 'plan' | 'both';
  readonly previewTheme: 'inherit' | WorldTheme;
  readonly lit: boolean;
  readonly debug: Required<DebugFlags>;
}

export const defaultSettings: Settings = {
  scene: 'prisms-10k',
  placement: 'separated',
  edition: 'v1',
  access: 'all',
  cache: 'default',
  mode: 'isometric',
  pack: 'prisms',
  drawer: 'closed',
  night: true,
  mono: false,
  labels: true,
  edit: true,
  lod: true,
  names: 'base',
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
  function flag(key: 'night' | 'mono' | 'lit' | 'labels' | 'edit' | 'lod') {
    const value = single(key);
    return value === '1' ? true : value === '0' ? false : defaultSettings[key];
  }
  const scene = choice('scene', scenes, defaultSettings.scene);
  return {
    scene,
    placement:
      scene === 'placement-modes'
        ? choice('placement', placements, defaultSettings.placement)
        : defaultSettings.placement,
    edition:
      scene === 'overlay-regions'
        ? choice('edition', overlayEditions, defaultSettings.edition)
        : defaultSettings.edition,
    access:
      scene === 'overlay-regions'
        ? choice('access', overlayAccessLevels, defaultSettings.access)
        : defaultSettings.access,
    cache:
      scene === 'overlay-regions'
        ? choice('cache', overlayCaches, defaultSettings.cache)
        : defaultSettings.cache,
    mode: isPlan(scene) ? 'plan' : choice('mode', ['isometric', 'plan'], defaultSettings.mode),
    pack: 'prisms',
    drawer: choice('drawer', ['closed', 'assets', 'controls'], defaultSettings.drawer),
    night: flag('night'),
    mono: flag('mono'),
    labels: flag('labels'),
    edit: scene === 'placement' ? flag('edit') : defaultSettings.edit,
    lod: scene === 'placement' ? flag('lod') : defaultSettings.lod,
    names: choice('names', ['base', 'multilingual'], defaultSettings.names),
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
    if (
      (key === 'placement' && settings.scene !== 'placement-modes') ||
      ((key === 'edit' || key === 'lod') && settings.scene !== 'placement')
    ) {
      continue;
    }
    if (
      (key === 'edition' || key === 'access' || key === 'cache') &&
      settings.scene !== 'overlay-regions'
    ) {
      continue;
    }
    const value = encode(key === 'mode' && isPlan(settings.scene) ? 'plan' : settings[key]);
    if (value !== encode(defaultSettings[key])) {
      params.set(key, value);
    }
  }
  return params.size ? '?' + params.toString() : '';
}
