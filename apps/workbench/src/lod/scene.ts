import {
  compileWorldPack,
  Prisms,
  type ExperimentalLodBackend,
  type MaterialRegion,
  type RenderBackend,
  type ViewMode,
  type ViewportCamera,
  type WorldTheme,
} from 'strategl';
import { damage, type Building, type City, type Cut, type Format } from './city.js';

export type Method = 'bbox' | 'full' | 'bayer' | 'swap';
export type Skin = 'prisms' | 'roofs';
export interface Appearance {
  mode: ViewMode;
  theme: WorldTheme;
  skin: Skin;
  format: Format;
}
const world = compileWorldPack(Prisms);

// Retain the real Prisms tiles, then append a mock roof and a density map per district.
function atlas(city: City, theme: WorldTheme) {
  const size = 32;
  const width = 1024,
    height = size * (1 + Math.ceil(city.all.length / 32));
  const albedo = new Uint8Array(width * height * 4),
    masks = new Uint8Array(width * height * 2);
  const a = world.atlas;
  for (let y = 0; y < a.height; y++) {
    albedo.set(a.albedo.subarray(y * a.width * 4, (y + 1) * a.width * 4), y * width * 4);
    masks.set(a.masks.subarray(y * a.width * 2, (y + 1) * a.width * 2), y * width * 2);
  }
  const materials: MaterialRegion[] = [...a.materials];
  function tile(id: string, x: number, y: number, value: (u: number, v: number) => number) {
    materials.push({ id, x, y, width: size, height: size });
    for (let v = 0; v < size; v++) {
      for (let u = 0; u < size; u++) {
        const i = (y + v) * width + x + u;
        const shade = value(u, v);
        if (id === 'roof') {
          albedo.set([shade, shade, shade, 255], 4 * i);
          masks[2 * i] = 255;
        } else {
          const { field, outline } = Prisms.palettes[theme];
          for (let c = 0; c < 3; c++) {
            albedo[4 * i + c] = Math.round(field[c]! * (255 - shade) + outline[c]! * shade);
          }
          albedo[4 * i + 3] = 255;
        }
      }
    }
  }
  tile('roof', size, 0, (x, y) => {
    if (Math.min(x, y, 31 - x, 31 - y) < 3) {
      return 85;
    }
    if (x >= 7 && x <= 15 && y > 6 && y < 23) {
      return y % 5 === 0 ? 240 : 103;
    }
    return x < 18 ? 212 : 248;
  });
  city.all.forEach((n, i) => {
    tile(n.id, (i % 32) * size, (1 + Math.floor(i / 32)) * size, (x, y) => {
      if (x === 15 || y === 15) {
        return 46;
      }
      const index =
        Math.floor((x * n.columns) / size) + Math.floor((y * n.rows) / size) * n.columns;
      return 40 + 205 * n.density[index]!;
    });
  });
  return { width, height, albedo, masks, materials };
}

export function register(backend: RenderBackend, city: City) {
  let atlasTheme: WorldTheme | undefined;
  for (const [id, t] of world.templates) {
    backend.setTemplate(id, t);
  }
  let geometryRevision = 0;
  let installed = '';
  return (look: Appearance) => {
    const { mode, theme, format, skin } = look;
    const key = [mode, theme, format, skin].join('/');
    if (installed === key) {
      return;
    }
    installed = key;
    if (theme !== atlasTheme) {
      backend.setMaterialAtlas(atlas(city, theme));
      atlasTheme = theme;
    }
    geometryRevision++;
    const recipe = world.resolve({
      view: { mode, theme },
      detail: 'coarse',
      source: { type: 'node', footprint: [1, 1], heightEnvelope: 1 },
    });
    const part = recipe.parts[0]!;
    const scale = recipe.silhouette.type === 'boxes' ? recipe.silhouette.boxes[0]!.max[2] : 1;
    const palette = Prisms.palettes[theme];
    function batch(id: string, rows: Building[], map?: string) {
      const geometry = new Float64Array(rows.length * 6);
      const attributes = new Float32Array(rows.length * 4);
      const material = skin === 'roofs' ? 'roof' : part.material;
      rows.forEach((r, i) => {
        const plane = map && i === 0;
        geometry.set(
          [
            r.u,
            r.v,
            mode === 'plan' && !plane ? 0.1 : 0,
            r.w,
            r.d,
            mode === 'plan' ? 1 : r.h / scale,
          ],
          i * 6,
        );
        const color = r.tone === 1 ? palette.accent : palette.outline;
        const t = r.tone === 1 || plane ? 1 : r.tone;
        for (let c = 0; c < 3; c++) {
          attributes[i * 4 + c] = palette.field[c]! * (1 - t) + color[c]! * t;
        }
      });
      backend.setChunk(id, {
        originU: 0,
        originV: 0,
        geometryRevision,
        volumes: [
          {
            geometry,
            attributes,
            template: part.template,
            material: map ? rows.map((_, i) => (i === 0 ? map : material)) : material,
          },
        ],
      });
    }
    for (const node of city.all) {
      const { id, bounds: b, peaks, blocks } = node;
      const plate = {
        u: b.minU,
        v: b.minV,
        w: b.maxU - b.minU,
        d: b.maxV - b.minV,
        h: 0.02,
        tone: 0,
      };
      if (format === 'blocks') {
        batch(id, [...peaks, ...blocks]);
      } else {
        batch(id, [plate, ...peaks], id);
      }
      if (!node.children.length) {
        batch(id + '/detail', node.leaves);
      }
    }
  };
}

export function paint(
  backend: ExperimentalLodBackend,
  camera: ViewportCamera,
  canvas: HTMLCanvasElement,
  theme: WorldTheme,
  method: Method,
  a: Cut,
  b: Cut,
  t: number,
) {
  const clip = damage(camera, a, b);
  const frame = {
    camera,
    widthPx: canvas.width,
    heightPx: canvas.height,
    background: Prisms.palettes[theme].background,
    chunks: [...a.chunks.keys()],
  };
  const next = [...b.chunks.keys()];
  const submitted =
    !clip || t <= 0 || t >= 1 || method === 'swap'
      ? backend.draw(t < 0.5 ? frame : { ...frame, chunks: next })
      : backend.drawTransition(frame, {
          method: method === 'bayer' ? 'bayer' : 'composite',
          progress: t,
          next,
          ...(method === 'bbox' ? { clipCss: clip } : {}),
        });
  if (!submitted) {
    throw backend.error ?? new Error('Frame missed');
  }
  return clip;
}
