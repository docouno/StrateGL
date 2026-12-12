import { check } from '../guards.js';
import type { PressGeometry } from '../interaction/pick.js';
import { checkAttribute, readAttribute } from '../layout/attributes.js';
import { openSnapshot, type AttributePatch } from '../layout/handle.js';
import type { Scalar } from '../layout/model.js';
import type { Bounds, Chunk, SceneSnapshot } from '../layout/snapshot.js';
import { buildSummaries, forEachSummaryRegion } from '../layout/summary.js';
import { buildSpatialIndex, type SpatialIndex } from '../layout/spatial-index.js';
import type { RenderBackend, RenderChunk, RenderOverlay } from '../render/backend.js';
import {
  checkRevision,
  prepareAtlas,
  prepareTemplate,
  validateChunk,
  validateInstancePatches,
  type ChunkData,
} from '../render/descriptors.js';
import type { OwnedWebGL2Backend } from '../render/webgl2.js';
import type { CameraView } from '../viewport/camera.js';
import { sortIndices } from '../viewport/frustum.js';
import { intersectsFrustum, upper } from '../viewport/geometry.js';
import { resolveAssemblyRender } from '../world/compile.js';
import type { AssemblyDetail, CompiledWorldPack } from '../world/types.js';
import { createDecorationBuilder, createGroundBuilder, groundRanges } from './ground.js';
import { unitBoxTemplate } from '../world/geometry.js';
import {
  groupRegionRows,
  prepareRows,
  type PlanRun,
  SCENE_BOX,
  prepareInstances,
  prepareInstanceEdits,
  publishInstanceEdits,
  type ObjectEntry,
  type Representation,
} from './instances.js';
import { orderedPlanChunks } from './plan-order.js';
import { prepareSummaryPages, type Overview } from './summary-pages.js';

const SHOW_VOLUME = 1;
const SHOW_DECOR = 2;
const SHOW_PEAK = 4;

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
  readonly changedRegion: number;
  readonly leaderChange?: readonly [string, string];
}

export interface SceneBinding {
  readonly snapshot: SceneSnapshot;
  readonly world: CompiledWorldPack;
  readonly index: SpatialIndex;
  readonly summaryRegions: readonly string[];
  readonly overview: Overview | undefined;
  readonly bounds: Bounds | null;
  readonly accents: ReadonlyMap<string, string>;
  install(backend: Pick<OwnedWebGL2Backend, 'installSceneChunk'>): void;
  release(backend: RenderBackend): void;
  patch(
    backend: Pick<RenderBackend, 'patchInstances'>,
    id: string,
    key: string,
    value: Scalar,
    press?: PressGeometry,
  ): ScenePatch;
  countVisible(
    camera: CameraView,
    chunks: readonly number[],
    marginCss: number,
    expanded: Uint8Array,
  ): number;
  append(
    chunks: readonly number[],
    mode: CameraView['mode'],
    detail: AssemblyDetail,
    out: string[],
    expanded: Uint8Array,
  ): number;
}

export function prepareScene(
  snapshot: SceneSnapshot,
  world: CompiledWorldPack,
  namespace: string,
  containerAccents?: ReadonlyMap<string, string>,
  summaryRegions: readonly string[] = [],
): SceneBinding {
  // Host getters and iterators can patch or transfer the candidate snapshot.
  // Finish reading them before validation and recipe resolution.
  const regions: string[] = [];
  forEachSummaryRegion(summaryRegions, (id) => regions.push(id));
  check(containerAccents !== null, 'Invalid container accents');
  const accents = new Map(containerAccents);
  const index = buildSpatialIndex(snapshot);
  const handle = openSnapshot(snapshot);
  const bounds = sceneBounds(snapshot);
  if (accents.size) {
    const ids = new Set(snapshot.containers.map(({ id }) => id));
    for (const [id, color] of accents) {
      check(ids.has(id) && typeof color === 'string', 'Invalid container accent');
    }
  }
  const objectsById = new Map<string, ObjectEntry>();
  const registrations = new Map<string, { chunk: ChunkData; overlay?: RenderOverlay }>();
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
      registrations.set(id, { chunk: data, overlay });
    } else {
      registrations.set(id, { chunk: data });
    }
  }

  const resolveRows = (chunk: Chunk) => prepareRows(snapshot, chunk, world, accents);
  const rows = regions.length ? snapshot.chunks.map(resolveRows) : undefined;
  const model =
    rows &&
    buildSummaries(snapshot, regions, ({ chunk, kind, row }) => {
      const first = kind === 'nodes' ? 0 : snapshot.chunks[chunk]!.nodes.entityIndex.length;
      return rows[chunk]![first + row]!.recipe.actualHeight;
    });
  const conflicts = orderedPlanChunks(snapshot, index);
  const ordered: PlanRun[] = [];
  const visibleOrder: number[] = [];
  const prepareGround = createGroundBuilder(world);
  const prepareDecorations = createDecorationBuilder(world);
  const draw = snapshot.chunks.map((chunk, chunkIndex) => {
    const prefix = namespace + ':' + chunkIndex;
    const ground = groundRanges(chunk, model).map(({ region, rows }) => {
      const id = prefix + ':ground:' + region;
      register(id, prepareGround(snapshot, chunk, rows));
      return { id, region };
    });
    const source = rows?.[chunkIndex] ?? resolveRows(chunk);
    const keys = conflicts.get(chunkIndex);
    const ordinals = model && groupRegionRows(source, model.regionByFragment);
    const pages = prepareInstances(
      ordinals ? Array.from(ordinals, (i) => source[i]!) : source,
      chunk,
      world.atlas.materials[0]!.id,
      prefix,
      objectsById,
      register,
      model?.regionByFragment,
      ordinals && keys?.length ? ordinals.map((i) => keys[i]!) : keys,
      ordered,
    );
    const portTops = new Float64Array(
      chunk.nodes.entityIndex.length + chunk.landmarks.entityIndex.length,
    );
    const decor = pages.map(({ first, end }, page) => {
      const overlay = prepareDecorations(snapshot, chunk, first, end, portTops, ordinals);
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
    return { ground, pages, decor, portTops, ordinals };
  });
  // Stable sorting also preserves the original order of pages sharing a key.
  ordered.sort((a, b) => a.order - b.order);
  ordered.forEach((page, i) => {
    page.order = i;
  });
  const summary =
    model &&
    prepareSummaryPages(model, world, snapshot.geometryRevision, namespace, objectsById, register);

  return {
    snapshot,
    world,
    index,
    summaryRegions: model?.regions.map((region) => region.id) ?? [],
    overview: summary?.overview,
    bounds,
    accents,
    install(backend) {
      for (const [id, { chunk, overlay }] of registrations) {
        backend.installSceneChunk(id, chunk, overlay);
      }
    },
    release(backend: RenderBackend) {
      for (const id of registrations.keys()) {
        backend.setChunk(id, null);
      }
    },
    patch(
      backend: Pick<RenderBackend, 'patchInstances'>,
      id: string,
      key: string,
      value: Scalar,
      press?: PressGeometry,
    ) {
      const target = objectsById.get(id);
      check(target !== undefined, 'Unknown patch target: ' + id);
      checkAttribute(key, value);
      if (readAttribute(target.record.attributes, key) === value) {
        return { patch: null, reshaped: [], visualChanged: false, changedRegion: -1 };
      }
      const resolved = target.mappedAttributes.has(key)
        ? resolveAssemblyRender(world, target.request, { key, value })
        : null;
      const updates = resolved ? prepareInstanceEdits(world, target, resolved) : [];
      const reshaped = updates
        .filter(({ update }) => update.geometry !== undefined)
        .map(({ representation }) => representation);
      const edit = resolved ? summary?.prepareEdit(target, resolved, updates) : undefined;
      // A stage change can introduce new geometry. Validate every destination
      // before advancing the snapshot revision or publishing the reduction.
      for (const { page, update } of updates) {
        validateInstancePatches(
          registrations.get(page.id)!.chunk.source,
          [update],
          templates,
          atlas,
        );
      }
      // Only a shape change can affect the current ray. A replacement pack
      // may map different attributes from the pack that is still on screen.
      if (press && (reshaped.length || press.world !== world) && !press.attributes.has(id)) {
        press.attributes.set(id, { ...target.record.attributes });
      }
      const patch = handle.patchAttribute(id, key, value);
      edit?.commit(edit.changed ? press : undefined);
      publishInstanceEdits(backend, updates);
      return {
        patch,
        reshaped,
        visualChanged: updates.length > 0 || !!edit?.leaderChange,
        changedRegion: edit?.changed ? target.region : -1,
        ...(edit?.leaderChange && { leaderChange: edit.leaderChange }),
      };
    },
    countVisible(camera, chunks, marginCss, expanded) {
      summary?.cull(camera, expanded);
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
        const { portTops, pages, ordinals } = draw[index]!;
        const nodeCount = chunk.nodes.entityIndex.length;
        for (const page of pages) {
          page.visible = 0;
          const collapsed = page.region >= 0 && !expanded[page.region];
          let first = page.first;
          let end = page.end;
          if (collapsed) {
            // Each page contains a single region in ascending source order.
            // Its first and last ordinals suffice to locate that region's peak.
            const address = model!.regions[page.region]!.peak!.address;
            if (address.chunk !== index) {
              continue;
            }
            const ordinal = address.row + (address.kind === 'nodes' ? 0 : nodeCount);
            if (
              ordinal < (ordinals?.[first] ?? first) ||
              ordinal > (ordinals?.[end - 1] ?? end - 1)
            ) {
              continue;
            }
            first = ordinal;
            end = first + 1;
          }
          let shown = 0;
          for (let position = first; position < end; position++) {
            const ordinal = ordinals && !collapsed ? ordinals[position]! : position;
            const columns = ordinal < nodeCount ? chunk.nodes : chunk.landmarks;
            const row = ordinal < nodeCount ? ordinal : ordinal - nodeCount;
            const u = columns.u[row]!;
            const v = columns.v[row]!;
            const z = columns.baseZ[row]!;
            const minU = origin[0]! + u;
            const minV = origin[1]! + v;
            const maxU = origin[0]! + (u + columns.spanU[row]!);
            const maxV = origin[1]! + (v + columns.spanV[row]!);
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
              shown |= collapsed ? SHOW_PEAK : SHOW_VOLUME;
            }
            if (
              !collapsed &&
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
          }
          page.visible = shown;
        }
      }
      return count;
    },
    append(chunks, mode, detail, out, expanded) {
      let offset = 0;
      let orderCount = 0;
      for (const index of chunks) {
        const { ground, pages, decor } = draw[index]!;
        for (const entry of ground) {
          if (entry.region < 0 || expanded[entry.region]) {
            out[offset++] = entry.id;
          }
        }
        for (let i = 0; i < pages.length; i++) {
          const page = pages[i]!;
          if (page.visible & (SHOW_VOLUME | SHOW_PEAK)) {
            const peak =
              page.visible & SHOW_PEAK ? summary!.peakPage(page.region, mode) : undefined;
            if (mode === 'isometric') {
              out[offset++] = peak ?? page[detail];
            } else if (typeof page.plan === 'string') {
              out[offset++] = peak ?? page.plan;
            } else {
              const rank = peak ? model!.regions[page.region]!.peak!.rank : undefined;
              for (const run of page.plan) {
                if (rank === undefined || (rank >= run.minRank && rank <= run.maxRank)) {
                  run.drawId = peak ?? run.id;
                  visibleOrder[orderCount++] = run.order;
                }
              }
            }
          }
          if (detail === 'full' && page.visible & SHOW_DECOR) {
            out[offset++] = decor[i]!;
          }
        }
      }
      if (orderCount) {
        visibleOrder.length = orderCount;
        sortIndices(visibleOrder, ordered.length);
        for (const order of visibleOrder) {
          out[offset++] = ordered[order]!.drawId;
        }
      }
      return summary ? summary.appendBlocks(mode, expanded, out, offset) : offset;
    },
  };
}
