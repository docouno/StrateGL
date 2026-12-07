import { accentColor } from './appearance.js';
import type {
  AssemblyBox,
  AssemblyStage,
  WorldMaterialTile,
  WorldPack,
  WorldPalette,
} from './types.js';

const TINT = 255;
const SIZE = 8;

function tile(
  id: string,
  tint: NonNullable<WorldMaterialTile['tint']>,
  sample: (x: number, y: number) => [gray: number, tintMask: number, emissive: number],
): WorldMaterialTile {
  const albedo = new Uint8Array(SIZE * SIZE * 4);
  const masks = new Uint8Array(SIZE * SIZE * 2);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const i = y * SIZE + x;
      const [gray, tintMask, emissive] = sample(x, y);
      albedo.set([gray, gray, gray, 255], i * 4);
      masks.set([tintMask, emissive], i * 2);
    }
  }
  return { id, tint, albedo, masks };
}

function signal(x: number, y: number): boolean {
  return x >= 3 && x <= 4 && y >= 3 && y <= 4;
}

function palette(hex: Record<keyof WorldPalette, string>): WorldPalette {
  return {
    background: accentColor(hex.background)!,
    field: accentColor(hex.field)!,
    outline: accentColor(hex.outline)!,
    hairline: accentColor(hex.hairline)!,
    contact: accentColor(hex.contact)!,
    accent: accentColor(hex.accent)!,
  };
}

function insetPanel(outer: AssemblyBox, panel: AssemblyBox): AssemblyBox[] {
  const [u0, v0, z0] = outer.min;
  const [u1, v1, z1] = outer.max;
  const [innerU0, innerV0] = panel.min;
  const [innerU1, innerV1] = panel.max;
  return [
    { min: [u0, v0, z0], max: [innerU0, v1, z1], material: outer.material },
    { min: [innerU1, v0, z0], max: [u1, v1, z1], material: outer.material },
    { min: [innerU0, v0, z0], max: [innerU1, innerV0, z1], material: outer.material },
    { min: [innerU0, innerV1, z0], max: [innerU1, v1, z1], material: outer.material },
    panel,
  ];
}

const stages: readonly AssemblyStage[] = Array.from({ length: 6 }, (_, index) => {
  const top = 0.31 + index * 0.127;
  return {
    id: `stage-${index + 1}`,
    threshold: index / 6,
    boxes: [
      { min: [0, 0, 0], max: [1, 1, 0.18], material: 'structure' },
      { min: [0.12, 0.12, 0.18], max: [0.88, 0.88, top], material: 'structure' },
      ...insetPanel(
        { min: [0.12, 0.12, top], max: [0.88, 0.88, top + 0.05], material: 'structure' },
        { min: [0.27, 0.24, top], max: [0.73, 0.76, top + 0.05], material: 'accent' },
      ),
    ],
  };
});

/** The built-in, asset-free Tier 1 theme. Compile it like any other WorldPack. */
export const Prisms: WorldPack = {
  id: 'prisms',
  materials: {
    tileWidth: SIZE,
    tileHeight: SIZE,
    tiles: [
      tile('structure', 'outline', () => [255, TINT, 0]),
      tile('accent', 'accent', (x, y) => (signal(x, y) ? [144, 0, 255] : [255, TINT, 0])),
      tile('indicator', 'outline', (x, y) => (signal(x, y) ? [144, 0, 255] : [255, TINT, 0])),
    ],
  },
  palettes: {
    dark: palette({
      background: '#0B1018',
      field: '#151E2A',
      outline: '#E1E9F0',
      hairline: '#8799AC',
      contact: '#83BBDE',
      accent: '#51CCC3',
    }),
    light: palette({
      background: '#FAFBFD',
      field: '#E8EDF2',
      outline: '#35465A',
      hairline: '#52647A',
      contact: '#815036',
      accent: '#126B78',
    }),
  },
  field: {
    outlineWidthCss: 1.25,
    hairline: { widthCss: 1, minCellPitchCss: 12, modes: ['isometric'] },
    contact: { widthCss: 1.25, radius: 0.075 },
  },
  assemblies: [
    {
      id: 'prism',
      variants: [
        {
          id: 'node',
          sizes: [1, 3].map((span) => ({
            footprint: [span, 1],
            heightEnvelope: 1,
            ports: [{ id: 'entry', side: 'vMin', u: 0.5, v: 0, z: 0 }],
          })),
          stages,
          channels: [
            { attribute: 'metric', channel: 'stage' },
            { attribute: 'lit', channel: 'indicator' },
          ],
          coarseMaterial: 'indicator',
          planMaterial: 'accent',
        },
        {
          id: 'landmark',
          sizes: [{ footprint: [3, 2], heightEnvelope: 1 }],
          stages: [
            {
              id: 'marker',
              threshold: 0,
              boxes: [
                { min: [0, 0, 0], max: [1, 1, 0.26], material: 'structure' },
                { min: [0.16, 0.14, 0.26], max: [0.84, 0.86, 0.56], material: 'structure' },
                ...insetPanel(
                  { min: [0.16, 0.14, 0.56], max: [0.84, 0.86, 0.61], material: 'structure' },
                  { min: [0.22, 0.19, 0.56], max: [0.78, 0.81, 0.61], material: 'accent' },
                ),
              ],
            },
          ],
          channels: [{ attribute: 'lit', channel: 'indicator' }],
          coarseMaterial: 'indicator',
          planMaterial: 'accent',
        },
      ],
    },
  ],
  node: { assembly: 'prism', variant: 'node' },
  landmarkFallback: { assembly: 'prism', variant: 'landmark' },
};
