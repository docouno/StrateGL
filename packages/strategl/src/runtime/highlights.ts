import { check, isBufferAttached, typedArrayBuffer, typedArrayLength } from '../guards.js';
import type {
  HighlightRole,
  HighlightTarget,
  InteractionTarget,
} from '../interaction/controller.js';
import {
  idAtSlot,
  targetFor,
  type TargetIndex,
  type TargetSnapshot,
} from '../interaction/target-index.js';
import type { StepContour } from '../layout/diagram-contour.js';
import type { RowAddress } from '../layout/handle.js';
import type { PyramidObject } from '../layout/pyramid.js';
import type { Bounds, PackedFragment } from '../layout/snapshot.js';
import { isPyramidView } from './pyramid-view.js';
import type { PolylineBatch, RenderBackend, ResourceId } from '../render/backend.js';
import { SEGMENT_STRIDE, WALL_CONTOUR } from '../render/descriptors.js';
import type { CameraView } from '../viewport/camera.js';
import type { ViewMode } from '../viewport/geometry.js';
import { resolveAssemblyOutline } from '../world/compile.js';
import type {
  AssemblyDetail,
  AssemblySilhouette,
  AssemblySource,
  CompiledWorldPack,
  WorldFieldStyle,
} from '../world/types.js';
import type { DockedSides } from './boundaries.js';
import { appendFragmentPerimeter, groundBounds } from './ground.js';
import {
  addPolyline,
  appendObjectDecor,
  footprintPath,
  gridDebugRows,
  type DebugFlags,
} from './lines.js';
import type { RegionView } from './region-view.js';
import { traceSilhouette } from './silhouette.js';
import { intersects, visibleGround as intersectsGround } from './visibility.js';

const PAGE_SIZE = 32;
// Container targets span chunks and are addressed through visible ground.
const FIELD = -1;
// Grid footprints have positive, integer sides.
const PLAN_EDGES = 4;
const LAYERS = ['debugOutline', 'debugContact', 'hovered', 'selected', 'focused'] as const;

type Layer = (typeof LAYERS)[number];
type Variant = 'container' | 'plan' | 'full' | 'coarse' | 'isometric';
type LodLayer = 'mandatory' | 'hover' | 'debug';
type LodView = Pick<RegionView, 'targets' | 'detailAt'>;

export interface GroundContour {
  readonly originU: number;
  readonly originV: number;
  readonly perimeter: Float64Array | undefined;
}

type VisibleGround = (fragment: number) => readonly GroundContour[];

interface GroundPiece {
  readonly chunk: number;
  readonly row: number;
  segments?: number[];
}

interface GroundTile {
  readonly edges: readonly (Bounds | undefined)[];
  frame: number;
  visible: number;
  piece: Piece | undefined;
}

interface RetainedContour {
  readonly id: ResourceId;
  owners: number;
}

interface GroundOverlay extends RetainedContour {
  frame?: number;
}

// The installation owns page IDs. Each projection indexes only the entries
// it has acquired and checks their immutable source before reusing them.
interface PyramidContours {
  readonly ids: { readonly namespace: string; next: number };
  readonly entries: ReadonlyMap<string, Entry>;
  debug: DebugFlags;
}

interface Page extends RetainedContour {
  readonly chunk: number;
  readonly origin: ArrayLike<number>;
  readonly slots: Map<number, Piece>;
  readonly siblings: Map<string, Page> | undefined;
  readonly group: string;
  readonly key: string;
  readonly layer: Layer;
  readonly variant: Variant;
  readonly docked: boolean;
  revision: number;
}

interface Piece {
  readonly id: string;
  readonly page: Page;
  readonly row: number;
  segments: ArrayLike<number>;
}

interface Entry {
  target: HighlightTarget;
  frame?: number;
  debugFrame?: number;
  readonly source: PyramidObject | PackedFragment | undefined;
  patchRevision: number;
  readonly contours: Piece[];
  ground?: Map<GroundContour, GroundOverlay>;
  tiles?: Map<number, GroundTile>;
  sheetChunks?: Set<number>;
  readonly decorations: Piece[];
  debugRows: number | undefined;
  readonly isoShapes: Map<AssemblyDetail, IsoShape>;
}

interface IsoShape {
  readonly stage: string;
  readonly height: number;
  readonly flat: boolean;
  readonly piece: Piece;
}

export interface RuntimeHighlights {
  readonly retained: PyramidContours | undefined;
  readonly docked?: DockedSides;
  sync(targets: readonly HighlightTarget[] | ReadonlyMap<string, HighlightTarget>): void;
  apply(changes: readonly (HighlightTarget | string)[]): void;
  patch(id: string, displayed?: AssemblyDetail): void;
  setDebug(flags: DebugFlags): void;
  prepareDirect(
    chunks: readonly number[],
    camera: CameraView,
    marginCss: number,
    portTop: (address: RowAddress) => number,
  ): void;
  prepareSheet(chunks: readonly number[]): void;
  append(
    chunk: number,
    mode: ViewMode,
    detail: AssemblyDetail,
    out: ResourceId[],
    offset: number,
    includeContainer: boolean,
  ): number;
  objectCost(id: string, detail: AssemblyDetail, mode: ViewMode, index: TargetIndex): number;
  appendLod(
    view: LodView,
    mode: ViewMode,
    visibleGround: VisibleGround,
    layer: LodLayer,
    out: ResourceId[],
    offset: number,
    remaining?: number,
  ): number;
  dispose(): void;
}

function stroke(
  field: WorldFieldStyle,
  layer: Layer,
  diagram = false,
): Omit<PolylineBatch, 'segments'> {
  if (layer === 'debugContact') {
    return { color: 'contact', widthUnit: 'css', width: field.contact.widthCss };
  }
  if (layer === 'debugOutline') {
    return { color: 'outline', widthUnit: 'css', width: field.outline.widthCss };
  }
  return {
    color: diagram ? 'accent' : 'outline',
    widthUnit: 'css',
    width: !diagram && layer === 'hovered' ? 1.5 : 3,
    ...(layer === 'focused' ? { dash: { onCss: 4, offCss: 2 } } : {}),
  };
}

function dominantRole(target: HighlightTarget): HighlightRole {
  return target.roles.includes('focused')
    ? 'focused'
    : target.roles.includes('selected')
      ? 'selected'
      : 'hovered';
}

function moved(a: HighlightTarget, b: HighlightTarget): boolean {
  return (
    a.storage === 'snapshot' &&
    b.storage === 'snapshot' &&
    a.kind !== 'container' &&
    b.kind !== 'container' &&
    (a.address?.chunk !== b.address?.chunk ||
      a.bounds.minU !== b.bounds.minU ||
      a.bounds.minV !== b.bounds.minV)
  );
}

// Only the four outer edges own strokes. A chunk can enter the frustum
// because of its contents while none of those ground edges are visible.
function groundTile(bounds: Bounds, fragment: PackedFragment): GroundTile {
  const { minU, minV, maxU, maxV } = bounds;
  return {
    edges: [
      minV === fragment.v ? { ...bounds, maxV: minV } : undefined,
      maxU === fragment.u + fragment.spanU ? { ...bounds, minU: maxU } : undefined,
      maxV === fragment.v + fragment.spanV ? { ...bounds, minV: maxV } : undefined,
      minU === fragment.u ? { ...bounds, maxU: minU } : undefined,
    ],
    frame: 0,
    visible: 0,
    piece: undefined,
  };
}

function retainPieces(from: readonly Piece[], into: Piece[]): void {
  for (const piece of from) {
    if (piece.page.revision) {
      piece.page.owners++;
      into.push(piece);
    }
  }
}

interface HighlightOptions {
  readonly debug?: DebugFlags;
  readonly lod?: boolean;
  readonly previous?: PyramidContours | undefined;
  readonly editable?: boolean;
  readonly stepContours?: readonly StepContour[] | undefined;
  readonly docked?: DockedSides | undefined;
}

function isHighlightMap<T>(
  value: readonly T[] | ReadonlyMap<string, HighlightTarget>,
): value is ReadonlyMap<string, HighlightTarget> {
  return value instanceof Map;
}

export function createHighlights(
  backend: Pick<RenderBackend, 'setChunk' | 'setOverlay'>,
  snapshot: TargetSnapshot,
  world: CompiledWorldPack,
  namespace: string,
  {
    debug = {},
    lod = false,
    previous,
    editable = false,
    stepContours,
    docked,
  }: HighlightOptions = {},
): RuntimeHighlights {
  let nextPageId = 0;
  let revision = 0;
  let debugRevision = 0;
  let disposed = false;
  const field = world.fieldStyle({ mode: 'isometric' });
  const entries = new Map<string, Entry>();
  const liveEntry = (id: string, entry: Entry, target: HighlightTarget): boolean =>
    !disposed && entries.get(id) === entry && entry.target === target;
  // Hidden selections need no GPU resources until they first enter a view.
  const targets = lod || editable ? new Map<string, HighlightTarget>() : undefined;
  const estimates = { coarse: new Map<string, number>(), full: new Map<string, number>() };
  const chunkPages = new Map<number, Map<string, Map<string, Page>>>();
  const dirty = new Set<Page>();
  const pyramid = isPyramidView(snapshot) ? snapshot : undefined;
  const retained: PyramidContours | undefined = pyramid
    ? { ids: previous?.ids ?? { namespace, next: 0 }, entries, debug }
    : undefined;
  const primary = pyramid && new Map(pyramid.fragments.map((f, i) => [f.logicalContainerId, i]));
  const direct = !lod && !isPyramidView(snapshot) ? snapshot : undefined;
  const byChunk = direct && editable ? new Map<number, Set<string>>() : undefined;
  let spareChunkSet: Set<string> | undefined = byChunk ? new Set<string>() : undefined;
  let pass = 0;
  let debugPass = 0;
  const sheet = stepContours && direct ? direct.fragments[0] : undefined;
  const fragmentRows =
    direct &&
    !editable &&
    !sheet &&
    Array.from({ length: direct.fragments.length }, (): GroundPiece[] => []);
  if (direct && fragmentRows) {
    for (let ci = 0; ci < direct.chunks.length; ci++) {
      const fragments = direct.chunks[ci]!.ground.fragmentIndex;
      for (let row = 0; row < typedArrayLength(fragments); row++) {
        fragmentRows[fragments[row]!]!.push({ chunk: ci, row });
      }
    }
  }

  function perimeter(piece: GroundPiece, fragmentIndex: number): number[] {
    if (!piece.segments) {
      const segments: number[] = [];
      appendFragmentPerimeter(
        segments,
        direct!.origin,
        direct!.chunks[piece.chunk]!,
        direct!.fragments[fragmentIndex]!,
      );
      piece.segments = segments;
    }
    return piece.segments;
  }

  function pageId(): ResourceId {
    return retained ? retained.ids.namespace + retained.ids.next++ : namespace + nextPageId++;
  }

  function pageGroup(chunk: number, group: string) {
    let groups = chunkPages.get(chunk);
    if (!groups) {
      groups = new Map();
      chunkPages.set(chunk, groups);
    }
    let siblings = groups.get(group);
    if (!siblings) {
      siblings = new Map();
      groups.set(group, siblings);
    }
    return siblings;
  }

  function write(
    id: string,
    chunk: number,
    kind: string,
    row: number,
    variant: Variant,
    layer: Layer,
    segments: ArrayLike<number>,
    origin: ArrayLike<number>,
  ): Piece {
    check(origin[0] !== undefined && origin[1] !== undefined, 'Invalid or detached snapshot chunk');
    const group = variant + layer;
    const siblings = retained ? undefined : pageGroup(chunk, group);
    // A single LOD target can leave a chunk or become its only promoted object.
    // Keep its contour addressable without repacking adjacent selections on pan.
    // Port counts are unbounded. Editing another object must never copy
    // an entire neighbor's diagnostic crosses into the replacement page.
    const separate = lod || (editable && layer === 'debugContact');
    const key = kind + (separate ? row : Math.floor(row / PAGE_SIZE));
    let page = siblings?.get(key);
    if (!page) {
      page = {
        id: pageId(),
        owners: 1,
        chunk,
        origin,
        key,
        group,
        layer,
        variant,
        docked: kind === 'wall',
        siblings,
        slots: new Map(),
        revision: 0,
      };
      siblings?.set(key, page);
    }
    const piece = { id, page, row, segments };
    page.slots.set(row, piece);
    dirty.add(page);
    return piece;
  }

  function removePiece({ page, row }: Piece): void {
    if (retained && --page.owners > 0) {
      return;
    }
    page.slots.delete(row);
    dirty.add(page);
  }

  function remove(pieces: Piece[]): void {
    for (const piece of pieces) {
      removePiece(piece);
    }
    pieces.length = 0;
  }

  function removeShape(entry: Entry, detail: AssemblyDetail): void {
    const shape = entry.isoShapes.get(detail);
    if (shape) {
      const { piece } = shape;
      piece.page.slots.delete(piece.row);
      dirty.add(piece.page);
      entry.contours.splice(entry.contours.indexOf(piece), 1);
      entry.isoShapes.delete(detail);
    }
  }

  // The backend can synchronously replace a selection or dispose the scene.
  // Nested edits enqueue their pages in the same set. Only the outer call drains it.
  let flushing = false;
  function flush(): void {
    if (flushing) {
      return;
    }
    flushing = true;
    let failed = false;
    let failure: unknown;
    try {
      for (const page of dirty) {
        dirty.delete(page);
        try {
          if (!page.slots.size) {
            page.siblings?.delete(page.key);
            if (page.siblings && !page.siblings.size) {
              const groups = chunkPages.get(page.chunk)!;
              groups.delete(page.group);
              if (!groups.size) {
                chunkPages.delete(page.chunk);
              }
            }
            if (page.revision) {
              backend.setChunk(page.id, null);
            }
            continue;
          }
          if (!page.revision) {
            backend.setChunk(page.id, {
              originU: page.origin[0]!,
              originV: page.origin[1]!,
              geometryRevision: 0,
            });
            page.revision = 1;
            if (dirty.has(page)) {
              continue;
            }
          }
          let length = 0;
          for (const { segments } of page.slots.values()) {
            length += segments.length;
          }
          const segments = new Float64Array(length);
          let offset = 0;
          for (const slot of page.slots.values()) {
            segments.set(slot.segments, offset);
            offset += slot.segments.length;
          }
          backend.setOverlay(page.id, {
            revision: page.revision++,
            dynamic: true,
            polylines: [
              {
                ...stroke(field, page.layer, !!stepContours),
                segments,
                ...(page.docked ? { [WALL_CONTOUR]: true as const } : {}),
              },
            ],
          });
        } catch (error) {
          if (!failed) {
            failed = true;
            failure = error;
          }
          // Discard all variants of an incomplete contour. Keep lazy targets so
          // a later visible frame can reconstruct them without another selection.
          for (const { id } of page.slots.values()) {
            const entry = entries.get(id);
            if (entry) {
              evict(id, entry);
            }
          }
        }
      }
    } finally {
      flushing = false;
    }
    if (failed) {
      throw failure;
    }
  }

  type HighlightObject = Exclude<HighlightTarget | InteractionTarget, { kind: 'container' }>;

  function localRow(target: HighlightObject): RowAddress | null {
    if (target.storage === 'snapshot') {
      return target.address;
    }
    return {
      chunk: pyramid!.ranks.get(target.id)!,
      kind: target.kind === 'node' ? 'nodes' : 'landmarks',
      row: 0,
    };
  }

  function placement(target: HighlightObject) {
    // A promoted object has its own local overlay page, anchored at its
    // physical corner. It never needs a row or a chunk from the final scene.
    const { bounds } = target;
    const address = localRow(target);
    const kind = target.kind === 'node' ? 'nodes' : 'landmarks';
    const owner = address ? snapshot.chunks[address.chunk]! : null;
    const columns = owner?.[kind];
    const row = address?.row ?? 0;
    const entityIndex = columns ? columns.entityIndex[row] : 0;
    check(
      entityIndex !== undefined &&
        (!owner || (owner.origin[0] !== undefined && owner.origin[1] !== undefined)),
      'Invalid or detached snapshot chunk',
    );
    const entity = snapshot[kind][entityIndex]!;
    const footprint = columns
      ? ([columns.spanU[row]!, columns.spanV[row]!] as const)
      : ([bounds.maxU - bounds.minU, bounds.maxV - bounds.minV] as const);
    const heightEnvelope = columns ? columns.heightEnvelope[row]! : bounds.maxHeightZ;
    const source: AssemblySource =
      target.kind === 'node'
        ? { type: 'node', footprint, heightEnvelope }
        : { type: 'landmark', kind: target.landmarkKind, footprint, heightEnvelope };
    return {
      source,
      contour: stepContours?.[entityIndex],
      attributes: entity.attributes,
      footprint,
      ports: entity.ports,
      chunk: address?.chunk ?? -1,
      anchor: owner?.origin ?? [bounds.minU, bounds.minV],
      kind,
      // Repacking can shift the column row of a stationary neighbor. Use
      // its stable index for the page slot and its current row for reads.
      row: editable ? entityIndex : row,
      u: columns?.u[row] ?? 0,
      v: columns?.v[row] ?? 0,
      z: columns?.baseZ[row] ?? 0,
    };
  }

  function isoSegments(
    object: ReturnType<typeof placement>,
    silhouette: AssemblySilhouette,
    dashed: boolean,
  ): number[] {
    const { u, v, z, footprint } = object;
    const dashView = dashed ? 'isometric' : undefined;
    const segments: number[] = [];
    if (silhouette.type === 'rectangle') {
      addPolyline(segments, footprintPath(u, v, z, footprint[0], footprint[1]), true, dashView);
    } else {
      for (const contour of traceSilhouette(silhouette.boxes, u, v, z)) {
        addPolyline(segments, contour.points, contour.closed, dashView);
      }
    }
    return segments;
  }

  function resolveIso(object: ReturnType<typeof placement>, detail: AssemblyDetail) {
    return resolveAssemblyOutline(world, {
      source: object.source,
      attributes: object.attributes,
      view: { mode: 'isometric' },
      detail,
    });
  }

  function updateObject(
    entry: Entry,
    target: Exclude<HighlightTarget, { kind: 'container' }>,
    requested?: 'plan' | AssemblyDetail,
  ): void {
    const before = revision;
    if (disposed) {
      return;
    }
    const object = placement(target);
    // Direct contours have no lazy retry when an unrelated target changes.
    if (
      !liveEntry(target.id, entry, target) ||
      (lod ? revision !== before : entry.patchRevision > before)
    ) {
      return;
    }
    const { chunk, kind, row, anchor: origin, u, v, footprint } = object;
    const role = dominantRole(target);
    if (!entry.contours.length) {
      const segments: number[] = [];
      addPolyline(
        segments,
        object.contour?.vertices ?? footprintPath(u, v, 0, footprint[0], footprint[1]),
        true,
        role === 'focused' ? 'plan' : undefined,
      );
      entry.contours.push(write(target.id, chunk, kind, row, 'plan', role, segments, origin));
    }
    if (stepContours) {
      return;
    }
    for (const detail of ['full', 'coarse'] as const) {
      if (disposed) {
        return;
      }
      if ((pyramid && detail === 'full') || (requested && requested !== detail)) {
        continue;
      }
      const { stage, height, flat, silhouette } = resolveIso(object, detail);
      if (
        !liveEntry(target.id, entry, target) ||
        (lod ? revision !== before : entry.patchRevision > before)
      ) {
        return;
      }
      const previous = entry.isoShapes.get(detail);
      if (previous?.stage === stage && previous.height === height && previous.flat === flat) {
        continue;
      }
      const segments = isoSegments(object, silhouette, role === 'focused');
      let piece: Piece;
      if (previous) {
        piece = previous.piece;
        piece.segments = segments;
        dirty.add(piece.page);
      } else {
        piece = write(target.id, chunk, kind, row, detail, role, segments, origin);
        entry.contours.push(piece);
      }
      entry.isoShapes.set(detail, { stage, height, flat, piece });
    }
  }

  function hasDebugMode(entry: Entry, mode: ViewMode): boolean {
    for (const { page } of entry.decorations) {
      if (page.variant === mode) {
        return true;
      }
    }
    return false;
  }

  function writeDebug(entry: Entry, mode: ViewMode): void {
    if (disposed) {
      return;
    }
    const target = entry.target;
    if (target.kind === 'container' || hasDebugMode(entry, mode)) {
      return;
    }
    const activeDebug = debug;
    const beforeDebug = debugRevision;
    const object = placement(target);
    if (
      !liveEntry(target.id, entry, target) ||
      debugRevision !== beforeDebug ||
      hasDebugMode(entry, mode)
    ) {
      return;
    }
    const { chunk, kind, row, anchor: origin } = object;
    const segments = { outline: [] as number[], contact: [] as number[] };
    appendObjectDecor(segments, object, mode, field.contact.radiusWorld, false, activeDebug);
    if (
      !liveEntry(target.id, entry, target) ||
      debugRevision !== beforeDebug ||
      hasDebugMode(entry, mode)
    ) {
      return;
    }
    if (segments.outline.length > 0) {
      entry.decorations.push(
        write(target.id, chunk, kind, row, mode, 'debugOutline', segments.outline, origin),
      );
    }
    if (segments.contact.length > 0) {
      entry.decorations.push(
        write(target.id, chunk, kind, row, mode, 'debugContact', segments.contact, origin),
      );
    }
  }

  function prepareDebug(entry: Entry): void {
    if (!lod && (debug.footprint || debug.ports || debug.origin)) {
      const { target } = entry;
      const beforeDebug = debugRevision;
      writeDebug(entry, 'plan');
      if (debugRevision === beforeDebug && liveEntry(target.id, entry, target)) {
        writeDebug(entry, 'isometric');
      }
    }
  }

  // A move can expose the whole owning field to a stationary pointer.
  // Visit ground rows from the frustum, never all rows of that field.
  function prepareDirect(
    chunks: readonly number[],
    camera: CameraView,
    marginCss: number,
    portTop: (address: RowAddress) => number,
  ): void {
    if (!direct || !byChunk || !targets?.size || disposed) {
      return;
    }
    const before = revision;
    pass++;
    const fields = byChunk.has(FIELD);
    for (const index of chunks) {
      const ids = byChunk.get(index);
      if (ids) {
        for (const id of ids) {
          const target = targets.get(id)!;
          // A tall neighbor can bring the chunk into view while this entire
          // row stays hidden. A port can exceed the rounded column height.
          const { bounds } = target;
          let top = bounds.maxHeightZ;
          if (
            debug.ports &&
            camera.mode === 'isometric' &&
            target.storage === 'snapshot' &&
            target.kind !== 'container'
          ) {
            top = Math.max(top, portTop(target.address!));
          }
          if (!intersects(camera, bounds, marginCss, top)) {
            continue;
          }
          const entry = entries.get(id) ?? upsert(target);
          entry.frame = pass;
          if (!entry.contours.length) {
            build(entry, target);
            if (disposed || before !== revision) {
              return;
            }
          }
        }
      }
      if (!fields) {
        continue;
      }
      const chunk = direct.chunks[index]!;
      const fragments = chunk.ground.fragmentIndex;
      check(
        chunk.origin[0] !== undefined && isBufferAttached(typedArrayBuffer(fragments)),
        'Invalid or detached snapshot chunk',
      );
      for (let row = 0, count = typedArrayLength(fragments); row < count; row++) {
        const fragment = direct.fragments[fragments[row]!]!;
        const target = targets.get(fragment.logicalContainerId);
        if (!target) {
          continue;
        }
        const entry = entries.get(target.id) ?? upsert(target);
        entry.frame = pass;
        const tiles = (entry.tiles ??= new Map<number, GroundTile>());
        let tile = tiles.get(index);
        if (!tile) {
          tile = groundTile(groundBounds(direct.origin, chunk, fragment), fragment);
          tiles.set(index, tile);
        }
        tile.frame = pass;
        let visible = 0;
        for (let i = 0; i < tile.edges.length; i++) {
          const edge = tile.edges[i];
          if (edge && intersectsGround(camera, edge, marginCss)) {
            visible |= 1 << i;
          }
        }
        if (visible === tile.visible) {
          continue;
        }
        if (tile.piece) {
          removePiece(tile.piece);
          tile.piece = undefined;
        }
        if (visible) {
          const segments: number[] = [];
          appendFragmentPerimeter(segments, direct.origin, chunk, fragment, visible);
          tile.piece = write(
            entry.target.id,
            index,
            docked?.has(entry.target.id) ? 'wall' : 'ground',
            row,
            'container',
            dominantRole(entry.target),
            segments,
            chunk.origin,
          );
        }
        tile.visible = visible;
      }
    }
    retireInvisible();
    if (dirty.size) {
      flush();
    }
  }

  // Only materialized entries participate in a sweep. LOD appends mandatory,
  // hover and debug layers in separate passes.
  function retireInvisible(layer?: LodLayer): void {
    const before = revision;
    if (layer === 'debug') {
      for (const entry of entries.values()) {
        if (entry.decorations.length && entry.debugFrame !== debugPass) {
          remove(entry.decorations);
          if (!entry.contours.length && !entry.ground?.size && !entry.tiles?.size) {
            entries.delete(entry.target.id);
          }
        }
        if (disposed || before !== revision) {
          return;
        }
      }
      return;
    }
    for (const entry of entries.values()) {
      if (layer && (layer === 'hover') !== (dominantRole(entry.target) === 'hovered')) {
        continue;
      }
      if (entry.frame !== pass) {
        if (layer && entry.decorations.length) {
          releaseGround(entry);
          remove(entry.contours);
          entry.isoShapes.clear();
          entry.sheetChunks?.clear();
        } else {
          evict(entry.target.id, entry);
        }
      } else if (entry.tiles || entry.ground) {
        releaseGround(entry, pass);
      }
      if (disposed || before !== revision) {
        return;
      }
    }
  }

  function releaseGround(entry: Entry, keep?: number): void {
    if (entry.tiles) {
      for (const [index, tile] of entry.tiles) {
        if (tile.frame !== keep) {
          if (tile.piece) {
            removePiece(tile.piece);
          }
          entry.tiles.delete(index);
        }
      }
    }
    if (entry.ground) {
      for (const [piece, contour] of entry.ground) {
        if (keep === undefined || contour.frame !== keep) {
          entry.ground.delete(piece);
          if (--contour.owners === 0) {
            backend.setChunk(contour.id, null);
          }
        }
      }
    }
  }

  function sourceOf(target: HighlightTarget) {
    return target.kind === 'container'
      ? pyramid!.fragments[primary!.get(target.id)!]!
      : pyramid!.objects[pyramid!.ranks.get(target.id)!]!;
  }

  function upsert(target: HighlightTarget): Entry {
    let entry = entries.get(target.id);
    if (entry && editable && moved(entry.target, target)) {
      remove(entry.decorations);
      entry.debugRows = undefined;
      forgetEstimate(target.id);
    } else if (entry && dominantRole(entry.target) === dominantRole(target)) {
      // Keep an in-progress direct build live when only a secondary role changes.
      if (targets) {
        entry.target = target;
      }
      return entry;
    }
    if (entry) {
      remove(entry.contours);
      entry.sheetChunks?.clear();
      entry.isoShapes.clear();
      releaseGround(entry);
      entry.target = target;
    } else {
      entry = {
        target,
        source: pyramid && sourceOf(target),
        patchRevision: 0,
        contours: [],
        decorations: [],
        debugRows: undefined,
        isoShapes: new Map(),
      };
      entries.set(target.id, entry);
    }
    return entry;
  }

  // Transfer all ready variants at selection sync, including the ones outside
  // the new cut. Each side can still add, drop or roll back its own pieces.
  function inherit(target: HighlightTarget, prior: PyramidContours): void {
    const old = prior.entries.get(target.id);
    if (
      !old ||
      old.source !== sourceOf(target) ||
      dominantRole(old.target) !== dominantRole(target)
    ) {
      return;
    }
    const entry = upsert(target);
    retainPieces(old.contours, entry.contours);
    for (const [detail, shape] of old.isoShapes) {
      if (shape.piece.page.revision) {
        entry.isoShapes.set(detail, shape);
      }
    }
    if (old.ground?.size) {
      entry.ground = new Map(old.ground);
      for (const contour of entry.ground.values()) {
        contour.owners++;
      }
    }
    if (
      debug.footprint === prior.debug.footprint &&
      debug.ports === prior.debug.ports &&
      debug.origin === prior.debug.origin
    ) {
      entry.debugRows = old.debugRows;
      retainPieces(old.decorations, entry.decorations);
    }
  }

  function build(entry: Entry, target: HighlightTarget): void {
    if (!stepContours) {
      prepareDebug(entry);
    }
    if (!liveEntry(target.id, entry, target)) {
      return;
    }
    const role = dominantRole(target);
    if (target.kind === 'container') {
      if (target.storage !== 'snapshot' || !fragmentRows) {
        return;
      }
      for (const fragmentIndex of target.fragmentIndices) {
        for (const piece of fragmentRows[fragmentIndex]!) {
          const segments = perimeter(piece, fragmentIndex);
          const origin = snapshot.chunks[piece.chunk]!.origin;
          if (!liveEntry(target.id, entry, target)) {
            return;
          }
          if (segments.length > 0) {
            entry.contours.push(
              write(
                target.id,
                piece.chunk,
                docked?.has(target.id) ? 'wall' : 'ground',
                piece.row,
                'container',
                role,
                segments,
                origin,
              ),
            );
          }
        }
      }
    } else {
      updateObject(entry, target);
    }
  }

  function owner(target: HighlightTarget): number {
    return target.storage === 'snapshot' && target.kind !== 'container'
      ? target.address!.chunk
      : FIELD;
  }

  // Keep descriptors indexed by their current chunk. Return whether this
  // target belongs in the current batch of materialized contours.
  function setTarget(id: string, next?: HighlightTarget): boolean {
    if (!targets) {
      return true;
    }
    const entry = entries.get(id);
    let active = !!entry;
    if (byChunk) {
      const old = targets.get(id);
      const from = old && owner(old);
      const to = next && owner(next);
      if (from !== to) {
        if (from !== undefined) {
          const ids = byChunk.get(from)!;
          ids.delete(id);
          if (!ids.size) {
            byChunk.delete(from);
            spareChunkSet ??= ids;
          }
        }
        if (to !== undefined) {
          let ids = byChunk.get(to);
          if (!ids) {
            if (spareChunkSet) {
              ids = spareChunkSet;
              spareChunkSet = undefined;
            } else {
              ids = new Set();
            }
            byChunk.set(to, ids);
          }
          ids.add(id);
          // Admission belongs to the next row visibility check. Another
          // selection may already own pages in this chunk.
          active = false;
          if (entry) {
            evict(id, entry);
          }
        }
      }
      // Keep one reusable Set in reserve whenever a persistent role newly occupies or
      // moves chunks, so hover transitions and post-pan hover restores allocate zero Sets.
      const wasPersistent = Boolean(old && (old.roles.length > 1 || old.roles[0] !== 'hovered'));
      const isPersistent = Boolean(next && (next.roles.length > 1 || next.roles[0] !== 'hovered'));
      if (!spareChunkSet && isPersistent && (!wasPersistent || from !== to)) {
        spareChunkSet = new Set();
      }
    }
    if (next) {
      targets.set(id, next);
    } else {
      targets.delete(id);
    }
    return active;
  }

  // Distinct wrapper IDs may all be selected. Draw their coincident
  // perimeter once, retaining focus dashes and hidden selection state.
  const wrappers = new Map<string, HighlightTarget>();
  const groups = new Set<readonly string[]>();
  function coalesce(
    changes: readonly (HighlightTarget | string)[] | ReadonlyMap<string, HighlightTarget>,
  ): readonly (HighlightTarget | string)[] | ReadonlyMap<string, HighlightTarget> {
    if (!docked?.size) {
      return changes;
    }
    groups.clear();
    let result: (HighlightTarget | string)[] | undefined;
    let prefix = 0;
    for (const change of isHighlightMap(changes) ? changes.values() : changes) {
      const id = typeof change === 'string' ? change : change.id;
      const group = docked.get(id);
      if (group) {
        if (!result) {
          result = [];
          if (prefix > 0) {
            let copied = 0;
            for (const prior of isHighlightMap(changes) ? changes.values() : changes) {
              if (copied >= prefix) {
                break;
              }
              result.push(prior);
              copied++;
            }
          }
        }
        groups.add(group);
        if (typeof change === 'string') {
          wrappers.delete(id);
        } else {
          wrappers.set(id, change);
        }
      } else if (result) {
        result.push(change);
      } else {
        prefix++;
      }
    }
    if (!result) {
      return changes;
    }
    for (const group of groups) {
      let chosen: HighlightTarget | undefined;
      for (const id of group) {
        const target = wrappers.get(id);
        if (target?.roles.includes('selected') && (!chosen || target.roles.includes('focused'))) {
          chosen = target;
        }
      }
      for (const id of group) {
        const target = wrappers.get(id);
        if (target && (target === chosen || !target.roles.includes('selected'))) {
          result.push(target);
        } else if ((targets ?? entries).has(id)) {
          result.push(id);
        }
      }
    }
    groups.clear();
    return result;
  }

  function apply(
    input: readonly (HighlightTarget | string)[] | ReadonlyMap<string, HighlightTarget>,
  ): void {
    const changes = coalesce(input);
    revision++;
    const prior = previous;
    previous = undefined;
    // Drop removed targets first so emptied hover Sets are immediately reusable
    // by additions in the same batch before a geometry getter can mutate selection.
    if (!isHighlightMap(changes)) {
      for (const change of changes) {
        if (disposed) {
          return;
        }
        if (typeof change === 'string') {
          drop(change);
        }
      }
    }
    // Register the whole batch before a geometry getter can change the selection.
    for (const change of isHighlightMap(changes) ? changes.values() : changes) {
      if (disposed) {
        return;
      }
      if (typeof change === 'string') {
        continue;
      }
      if (setTarget(change.id, change)) {
        upsert(change);
      } else if (retained && prior?.entries.size) {
        inherit(change, prior);
      } else if (editable && lod) {
        // Pricing can precede materialization, even for an offscreen row.
        forgetEstimate(change.id);
      }
    }
    if (!lod && entries.size) {
      for (const target of isHighlightMap(changes) ? changes.values() : changes) {
        if (typeof target === 'string') {
          continue;
        }
        const entry = entries.get(target.id);
        if (entry && !entry.contours.length && liveEntry(target.id, entry, target)) {
          build(entry, target);
        }
      }
    }
    flush();
  }

  function forgetEstimate(id: string): void {
    estimates.coarse.delete(id);
    estimates.full.delete(id);
  }

  function drop(id: string): void {
    setTarget(id);
    forgetEstimate(id);
    const entry = entries.get(id);
    if (entry) {
      evict(id, entry);
    }
  }

  function evict(id: string, entry: Entry): void {
    entries.delete(id);
    releaseGround(entry);
    remove(entry.contours);
    remove(entry.decorations);
  }

  function contourCost(id: string, detail: 'plan' | AssemblyDetail, index?: TargetIndex): number {
    if (disposed) {
      return 0;
    }
    if (detail === 'plan') {
      return PLAN_EDGES;
    }
    const piece = entries.get(id)?.isoShapes.get(detail)?.piece;
    if (piece) {
      return piece.segments.length / SEGMENT_STRIDE;
    }
    const costs = estimates[detail];
    let count = costs.get(id);
    if (count === undefined) {
      const target = targets?.get(id) ?? (index && targetFor(index, id));
      if (!target || target.kind === 'container') {
        throw new Error('Expected an object highlight');
      }
      const before = revision;
      const object = placement(target);
      if (disposed || revision !== before) {
        return 0;
      }
      const { silhouette } = resolveIso(object, detail);
      count = isoSegments(object, silhouette, false).length / SEGMENT_STRIDE;
      if (!disposed && revision === before) {
        costs.set(id, count);
      }
    }
    return count;
  }

  function visitTarget(
    target: HighlightTarget,
    view: LodView,
    mode: ViewMode,
    visibleGround: VisibleGround,
    layer: LodLayer,
    out: ResourceId[] | undefined,
    offset: number,
    remaining: number,
  ): number {
    if (disposed) {
      return offset;
    }
    if (!out) {
      if (target.kind === 'container') {
        return offset;
      }
      const entry = entries.get(target.id);
      if (entry?.debugRows !== undefined) {
        return offset + entry.debugRows;
      }
      const activeDebug = debug;
      const beforeDebug = debugRevision;
      const rows = gridDebugRows(placement(target), field.contact.radiusWorld, activeDebug);
      if (entry && liveEntry(target.id, entry, target) && debugRevision === beforeDebug) {
        entry.debugRows = rows;
      }
      return offset + rows;
    }
    if (layer !== 'debug' && (layer === 'hover') !== (dominantRole(target) === 'hovered')) {
      return offset;
    }
    if (target.kind === 'container') {
      if (layer === 'debug') {
        return offset;
      }
      // Ground pages have their own anchors, even in a package that has
      // no object rows. Retain the contour by the resident page identity.
      const before = revision;
      const fragment =
        target.storage === 'snapshot' ? target.fragmentIndices[0]! : primary!.get(target.id)!;
      const visible = visibleGround(fragment);
      if (disposed || revision !== before || (targets && targets.get(target.id) !== target)) {
        return offset;
      }
      if (layer === 'hover') {
        for (const { perimeter } of visible) {
          remaining -= (perimeter?.length ?? 0) / SEGMENT_STRIDE;
          if (remaining < 0) {
            return offset;
          }
        }
      }
      const entry = entries.get(target.id) ?? upsert(target);
      if (editable) {
        entry.frame = pass;
      }
      const pages = (entry.ground ??= new Map<GroundContour, GroundOverlay>());
      for (const piece of visible) {
        const { originU, originV, perimeter } = piece;
        if (!perimeter) {
          continue;
        }
        let contour = pages.get(piece);
        if (!contour) {
          const role = dominantRole(target);
          const id = pageId();
          backend.setChunk(id, { originU, originV, geometryRevision: 0 });
          if (!liveEntry(target.id, entry, target)) {
            backend.setChunk(id, null);
            return offset;
          }
          try {
            backend.setOverlay(id, {
              revision: 1,
              polylines: [
                {
                  ...stroke(field, role),
                  segments: perimeter,
                  ...(docked?.has(target.id) ? { [WALL_CONTOUR]: true as const } : {}),
                },
              ],
            });
          } catch (error) {
            backend.setChunk(id, null);
            throw error;
          }
          if (!liveEntry(target.id, entry, target)) {
            backend.setChunk(id, null);
            return offset;
          }
          contour = { id, owners: 1 };
          pages.set(piece, contour);
        }
        if (editable) {
          contour.frame = pass;
        }
        out[offset++] = contour.id;
      }
      return offset;
    }
    let variant: Variant = mode;
    let entry: Entry;
    if (layer === 'debug') {
      const existing = entries.get(target.id);
      if (existing?.debugRows === 0) {
        return offset;
      }
      let rows: number | undefined;
      if (!existing) {
        const activeDebug = debug;
        const beforeDebug = debugRevision;
        const before = revision;
        rows = gridDebugRows(placement(target), field.contact.radiusWorld, activeDebug);
        if (
          rows === 0 ||
          disposed ||
          revision !== before ||
          debugRevision !== beforeDebug ||
          (targets && targets.get(target.id) !== target)
        ) {
          return offset;
        }
      }
      entry = existing ?? entries.get(target.id) ?? upsert(target);
      if (rows !== undefined) {
        entry.debugRows = rows;
      }
      if (editable) {
        entry.debugFrame = debugPass;
      }
      writeDebug(entry, mode);
    } else {
      if (mode === 'plan') {
        variant = 'plan';
      } else if (target.storage === 'pyramid') {
        variant = view.detailAt(pyramid!.ranks.get(target.id)!)!;
      } else if (target.address) {
        const { chunk, kind, row } = target.address;
        const entityIndex = snapshot.chunks[chunk]![kind].entityIndex[row];
        check(entityIndex !== undefined, 'Invalid or detached snapshot chunk');
        const rank = entityIndex + (kind === 'landmarks' ? snapshot.nodes.length : 0);
        variant = view.detailAt(rank)!;
      } else {
        variant = 'coarse';
      }
      const costBefore = revision;
      if (
        layer === 'hover' &&
        (contourCost(target.id, variant) > remaining ||
          disposed ||
          revision !== costBefore ||
          (targets && targets.get(target.id) !== target))
      ) {
        return offset;
      }
      entry = entries.get(target.id) ?? upsert(target);
      if (editable) {
        entry.frame = pass;
      }
      if (!entry.contours.length || (variant !== 'plan' && !entry.isoShapes.has(variant))) {
        updateObject(entry, target, variant);
      }
    }
    if (!liveEntry(target.id, entry, target)) {
      return offset;
    }
    for (const { page } of layer === 'debug' ? entry.decorations : entry.contours) {
      if (page.variant === variant) {
        out[offset++] = page.id;
      }
    }
    return offset;
  }

  function visitLod(
    view: LodView,
    mode: ViewMode,
    visibleGround: VisibleGround,
    layer: LodLayer,
    out: ResourceId[] | undefined,
    offset: number,
    remaining = Infinity,
  ): number {
    if (!targets?.size) {
      return offset;
    }
    // Iterate the smaller set. A collapsed region can hide a large selection.
    const before = revision;
    const beforeDebug = debugRevision;
    const { slots } = view.targets;
    if (slots.length < targets.size) {
      for (let i = 0; i < slots.length; i++) {
        const target = targets.get(idAtSlot(snapshot, slots[i]!));
        if (target) {
          offset = visitTarget(target, view, mode, visibleGround, layer, out, offset, remaining);
          if (
            disposed ||
            revision !== before ||
            (layer === 'debug' && debugRevision !== beforeDebug)
          ) {
            break;
          }
        }
      }
    } else {
      for (const target of targets.values()) {
        if (view.targets.visible(target.id)) {
          offset = visitTarget(target, view, mode, visibleGround, layer, out, offset, remaining);
          if (
            disposed ||
            revision !== before ||
            (layer === 'debug' && debugRevision !== beforeDebug)
          ) {
            break;
          }
        }
      }
    }
    return offset;
  }

  return {
    retained,
    ...(docked ? { docked } : {}),
    sync(incoming: readonly HighlightTarget[] | ReadonlyMap<string, HighlightTarget>): void {
      if (disposed) {
        return;
      }
      const active = targets ?? entries;
      if (active.size) {
        const next = isHighlightMap(incoming)
          ? incoming
          : new Set(incoming.map((target) => target.id));
        for (const id of active.keys()) {
          if (!next.has(id)) {
            drop(id);
          }
        }
      }
      wrappers.clear();
      apply(incoming);
    },
    apply,
    patch(id, displayed): void {
      if (disposed) {
        return;
      }
      revision++;
      forgetEstimate(id);
      const entry = entries.get(id);
      if (entry && entry.target.kind !== 'container') {
        entry.patchRevision = revision;
        if (!lod) {
          const target = entry.target;
          const before = revision;
          if (!entry.contours.length) {
            prepareDebug(entry);
          }
          if (liveEntry(id, entry, target) && entry.patchRevision === before) {
            updateObject(entry, target);
          }
        } else {
          const keep =
            displayed && dominantRole(entry.target) !== 'hovered' && entry.isoShapes.has(displayed)
              ? displayed
              : undefined;
          for (const detail of entry.isoShapes.keys()) {
            if (detail !== keep) {
              removeShape(entry, detail);
            }
          }
          if (keep) {
            const target = entry.target;
            const before = revision;
            updateObject(entry, target, keep);
            if (
              !disposed &&
              entries.get(id) === entry &&
              entry.patchRevision === before &&
              (entry.target !== target || revision !== before)
            ) {
              removeShape(entry, keep);
            }
          }
        }
        flush();
      }
    },
    setDebug(flags: DebugFlags): void {
      if (disposed || stepContours) {
        return;
      }
      debug = flags;
      if (retained) {
        retained.debug = flags;
      }
      const current = ++debugRevision;
      for (const entry of entries.values()) {
        if (disposed || debugRevision !== current) {
          return;
        }
        if (entries.get(entry.target.id) !== entry) {
          continue;
        }
        remove(entry.decorations);
        entry.debugRows = undefined;
        prepareDebug(entry);
      }
      flush();
    },
    prepareDirect,
    prepareSheet(chunks) {
      // A diagram has one fragment. Build its outline on first sight
      // of each cell while the sheet has an interaction role.
      const entry = sheet && entries.get(sheet.logicalContainerId);
      if (!entry || !direct) {
        return;
      }
      const seen = (entry.sheetChunks ??= new Set());
      const role = dominantRole(entry.target);
      for (const index of chunks) {
        if (seen.has(index)) {
          continue;
        }
        seen.add(index);
        const chunk = direct.chunks[index]!;
        const segments: number[] = [];
        appendFragmentPerimeter(segments, direct.origin, chunk, sheet);
        if (segments.length) {
          entry.contours.push(
            write(entry.target.id, index, 'ground', 0, 'container', role, segments, chunk.origin),
          );
        }
      }
      if (dirty.size) {
        flush();
      }
    },
    append(chunk, mode, detail, out, offset, includeContainer) {
      if (disposed) {
        return offset;
      }
      const groups = chunkPages.get(chunk);
      if (!groups) {
        return offset;
      }
      const variantGroups = mode === 'plan' ? PLAN_GROUPS : ISO_GROUPS;
      for (const group of variantGroups) {
        const pages = groups.get(group);
        if (pages) {
          for (const page of pages.values()) {
            if (page.variant === 'container' && !includeContainer) {
              continue;
            }
            if ((page.variant === 'full' || page.variant === 'coarse') && page.variant !== detail) {
              continue;
            }
            out[offset++] = page.id;
          }
        }
      }
      return offset;
    },
    objectCost(id, detail, mode, index) {
      return contourCost(id, mode === 'plan' ? 'plan' : detail, index);
    },
    appendLod(view, mode, visibleGround, layer, out, offset, remaining = Infinity) {
      const start = offset;
      const before = revision;
      const beforeDebug = debugRevision;
      if (editable) {
        if (layer === 'debug') {
          debugPass++;
        } else {
          pass++;
        }
      }
      let visited = false;
      if (!disposed && remaining > 0) {
        let fits = true;
        if (layer === 'debug') {
          const needed =
            debug.ports || debug.footprint || debug.origin
              ? visitLod(view, mode, visibleGround, layer, undefined, 0)
              : 0;
          fits = needed > 0 && needed <= remaining;
        }
        if (
          fits &&
          !disposed &&
          before === revision &&
          (layer !== 'debug' || beforeDebug === debugRevision)
        ) {
          offset = visitLod(view, mode, visibleGround, layer, out, offset, remaining);
          visited = true;
        }
      }
      if (
        editable &&
        !disposed &&
        before === revision &&
        (layer !== 'debug' || beforeDebug === debugRevision)
      ) {
        retireInvisible(layer);
      }
      if (
        (visited || editable) &&
        !disposed &&
        revision === before &&
        (layer !== 'debug' || debugRevision === beforeDebug) &&
        dirty.size
      ) {
        flush();
      }
      // A later getter can also release pages already appended for earlier targets.
      if (disposed || before !== revision || (layer === 'debug' && beforeDebug !== debugRevision)) {
        if (out.length > start) {
          out.length = start;
        }
        return start;
      }
      return offset;
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      previous = undefined;
      for (const id of entries.keys()) {
        drop(id);
      }
      targets?.clear();
      byChunk?.clear();
      spareChunkSet = undefined;
      wrappers.clear();
      estimates.coarse.clear();
      estimates.full.clear();
      flush();
    },
  };
}

// Diagnostics in isometric stay the same when only the Assembly detail changes.
const PLAN_GROUPS = /* @__PURE__ */ LAYERS.flatMap((layer) => [
  'container' + layer,
  'plan' + layer,
]);
const ISO_GROUPS = /* @__PURE__ */ LAYERS.flatMap((layer) => [
  'container' + layer,
  'full' + layer,
  'coarse' + layer,
  'isometric' + layer,
]);
