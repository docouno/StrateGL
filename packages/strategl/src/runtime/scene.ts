import { check } from '../guards.js';
import { checkAttribute, readAttribute } from '../layout/attributes.js';
import { openSnapshot, type AttributePatch } from '../layout/handle.js';
import type { Scalar } from '../layout/model.js';
import type { Bounds, SceneSnapshot } from '../layout/snapshot.js';
import { buildSpatialIndex, type SpatialIndex } from '../layout/spatial-index.js';
import type { RenderBackend, RenderChunk, RenderOverlay } from '../render/backend.js';
import {
  checkRevision,
  prepareAtlas,
  prepareTemplate,
  validateChunk,
  type ChunkData,
} from '../render/descriptors.js';
import type { OwnedWebGL2Backend } from '../render/webgl2.js';
import type { CameraView } from '../viewport/camera.js';
import { intersectsFrustum, upper } from '../viewport/geometry.js';
import type { AssemblyDetail, CompiledWorldPack } from '../world/types.js';
import { createDecorationBuilder, createGroundBuilder } from './ground.js';
import { unitBoxTemplate } from '../world/geometry.js';
import {
  INSTANCE_PAGE_SIZE,
  SCENE_BOX,
  prepareInstances,
  prepareInstanceEdits,
  publishInstanceEdits,
  type ObjectEntry,
  type Representation,
} from './instances.js';

const OBJECT_KINDS = ['nodes', 'landmarks'] as const;
const SHOW_VOLUME = 1;
const SHOW_DECOR = 2;

function readAccents(snapshot: SceneSnapshot, input?: ReadonlyMap<string, string>) {
  const result = new Map<string, string>();
  if (input !== undefined) {
    const ids = new Set(snapshot.containers.map(({ id }) => id));
    for (const [id, color] of input) {
      check(ids.has(id) && typeof color === 'string', 'Invalid container accent');
      result.set(id, color);
    }
  }
  return result;
}

function sceneBounds(snapshot: SceneSnapshot): Bounds | null {
  let minU = Infinity;
  let minV = Infinity;
  let minZ = Infinity;
  let maxU = -Infinity;
  let maxV = -Infinity;
  let maxHeightZ = -Infinity;
  for (const { bounds } of snapshot.chunks) {
    minU = Math.min(minU, bounds.minU);
    minV = Math.min(minV, bounds.minV);
    minZ = Math.min(minZ, bounds.minZ);
    maxU = Math.max(maxU, bounds.maxU);
    maxV = Math.max(maxV, bounds.maxV);
    maxHeightZ = Math.max(maxHeightZ, bounds.maxHeightZ);
  }
  return snapshot.chunks.length ? { minU, minV, minZ, maxU, maxV, maxHeightZ } : null;
}

export function chooseDetail(
  previous: AssemblyDetail,
  visible: number,
  pitch: number,
): AssemblyDetail {
  if (previous === 'full') {
    return visible > 2_500 || pitch < 8 ? 'coarse' : 'full';
  }
  return visible <= 2_000 && pitch >= 10 ? 'full' : 'coarse';
}

interface ScenePatch {
  readonly patch: AttributePatch | null;
  readonly reshaped: readonly Representation[];
  readonly visualChanged: boolean;
}

export interface SceneBinding {
  readonly snapshot: SceneSnapshot;
  readonly world: CompiledWorldPack;
  readonly index: SpatialIndex;
  readonly bounds: Bounds | null;
  readonly accents: ReadonlyMap<string, string>;
  install(backend: Pick<OwnedWebGL2Backend, 'installSceneChunk'>): void;
  release(backend: RenderBackend): void;
  patch(backend: RenderBackend, id: string, key: string, value: Scalar): ScenePatch;
  countVisible(camera: CameraView, chunks: readonly number[], marginCss: number): number;
  append(
    chunkIndex: number,
    mode: CameraView['mode'],
    detail: AssemblyDetail,
    out: string[],
    offset: number,
  ): number;
}

export function prepareScene(
  snapshot: SceneSnapshot,
  world: CompiledWorldPack,
  namespace: string,
  containerAccents?: ReadonlyMap<string, string>,
): SceneBinding {
  const index = buildSpatialIndex(snapshot);
  const handle = openSnapshot(snapshot);
  const bounds = sceneBounds(snapshot);
  const accents = readAccents(snapshot, containerAccents);
  const objectsById = new Map<string, ObjectEntry>();
  const registrations: Array<{ id: string; chunk: ChunkData; overlay?: RenderOverlay }> = [];
  const templates = new Map(
    Array.from(world.templates, ([id, template]) => [id, prepareTemplate(template)]),
  );
  templates.set(SCENE_BOX, prepareTemplate(unitBoxTemplate()));
  const atlas = prepareAtlas(world.atlas);
  function register(id: string, chunk: RenderChunk, overlay?: RenderOverlay): void {
    // Runtime pages and their arrays are private to this binding and its owned backend.
    checkRevision(chunk.geometryRevision);
    const data = { source: chunk, bounds: validateChunk(chunk, templates, atlas) };
    if (overlay) {
      checkRevision(overlay.revision);
      registrations.push({ id, chunk: data, overlay });
    } else {
      registrations.push({ id, chunk: data });
    }
  }

  const prepareGround = createGroundBuilder(world);
  const prepareDecorations = createDecorationBuilder(world);
  const draw = snapshot.chunks.map((chunk, chunkIndex) => {
    const prefix = namespace + ':' + chunkIndex;
    const ground = prefix + ':ground';
    register(ground, prepareGround(snapshot, chunk));
    const pages = prepareInstances(snapshot, chunk, world, accents, prefix, objectsById, register);
    const portTops = new Float64Array(
      chunk.nodes.entityIndex.length + chunk.landmarks.entityIndex.length,
    );
    const decor = pages.full.map((_, page) => {
      const first = page * INSTANCE_PAGE_SIZE;
      const overlay = prepareDecorations(
        snapshot,
        chunk,
        first,
        first + INSTANCE_PAGE_SIZE,
        portTops,
      );
      const id = prefix + ':decor:' + page;
      register(
        id,
        {
          originU: chunk.origin[0]!,
          originV: chunk.origin[1]!,
          geometryRevision: 0,
        },
        overlay,
      );
      return id;
    });
    return { ground, pages, decor, portTops, visiblePages: new Uint8Array(pages.full.length) };
  });

  return {
    snapshot,
    world,
    index,
    bounds,
    accents,
    install(backend) {
      for (const { id, chunk, overlay } of registrations) {
        backend.installSceneChunk(id, chunk, overlay);
      }
    },
    release(backend: RenderBackend) {
      for (const { id } of registrations) {
        backend.setChunk(id, null);
      }
    },
    patch(backend: RenderBackend, id: string, key: string, value: Scalar) {
      const target = objectsById.get(id);
      check(target !== undefined, 'Unknown patch target: ' + id);
      checkAttribute(key, value);
      if (readAttribute(target.record.attributes, key) === value) {
        return { patch: null, reshaped: [], visualChanged: false };
      }
      const updates = prepareInstanceEdits(world, target, key, value);
      const patch = handle.patchAttribute(id, key, value);
      publishInstanceEdits(backend, updates);
      return {
        patch,
        reshaped: updates
          .filter(({ update }) => update.geometry !== undefined)
          .map(({ representation }) => representation),
        visualChanged: updates.length > 0,
      };
    },
    countVisible(camera, chunks, marginCss) {
      const { mode, centerU, centerV } = camera;
      const planZoom = mode === 'plan' ? camera.zoom : camera.zoom * 0.5;
      const halfX = upper(camera.widthCss / 2 / planZoom);
      const halfY = upper(camera.heightCss / 2 / planZoom);
      const diagonal = mode === 'isometric' ? halfY + halfX / 2 : 0;
      const decorX = upper((camera.widthCss / 2 + marginCss) / planZoom);
      const decorY = upper((camera.heightCss / 2 + marginCss) / planZoom);
      const decorDiagonal = mode === 'isometric' ? decorY + decorX / 2 : 0;
      let count = 0;
      for (const index of chunks) {
        const chunk = snapshot.chunks[index]!;
        const { origin } = chunk;
        const { portTops, visiblePages } = draw[index]!;
        visiblePages.fill(0);
        let first = 0;
        for (const kind of OBJECT_KINDS) {
          const columns = chunk[kind];
          for (let row = 0; row < columns.entityIndex.length; row++) {
            const u = columns.u[row]!;
            const v = columns.v[row]!;
            const z = columns.baseZ[row]!;
            const minU = origin[0]! + u;
            const minV = origin[1]! + v;
            const maxU = origin[0]! + (u + columns.spanU[row]!);
            const maxV = origin[1]! + (v + columns.spanV[row]!);
            const ordinal = first + row;
            const page = Math.floor(ordinal / INSTANCE_PAGE_SIZE);
            let shown = visiblePages[page]!;
            if (
              intersectsFrustum(
                mode,
                centerU,
                centerV,
                halfX,
                halfY,
                diagonal,
                minU,
                minV,
                z,
                maxU,
                maxV,
                z + columns.heightEnvelope[row]!,
              )
            ) {
              count++;
              shown |= SHOW_VOLUME;
            }
            if (
              !(shown & SHOW_DECOR) &&
              intersectsFrustum(
                mode,
                centerU,
                centerV,
                decorX,
                decorY,
                decorDiagonal,
                minU,
                minV,
                z,
                maxU,
                maxV,
                portTops[ordinal]!,
              )
            ) {
              shown |= SHOW_DECOR;
            }
            visiblePages[page] = shown;
          }
          first += columns.entityIndex.length;
        }
      }
      return count;
    },
    append(chunkIndex, mode, detail, out, offset) {
      const chunk = draw[chunkIndex]!;
      out[offset++] = chunk.ground;
      const pages = chunk.pages[mode === 'plan' ? 'plan' : detail];
      for (let i = 0; i < pages.length; i++) {
        if (chunk.visiblePages[i]! & SHOW_VOLUME) {
          out[offset++] = pages[i]!;
        }
      }
      if (detail === 'full') {
        for (let i = 0; i < chunk.decor.length; i++) {
          if (chunk.visiblePages[i]! & SHOW_DECOR) {
            out[offset++] = chunk.decor[i]!;
          }
        }
      }
      return offset;
    },
  };
}
