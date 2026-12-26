import { check, typedArrayLength } from '../guards.js';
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
import { COARSE, FULL } from '../layout/detail.js';
import type { RowAddress } from '../layout/handle.js';
import type { PyramidObject } from '../layout/pyramid.js';
import type { PackedFragment } from '../layout/snapshot.js';
import { isPyramidView } from './pyramid-view.js';
import type { PolylineBatch, RenderBackend, ResourceId } from '../render/backend.js';
import { SEGMENT_STRIDE, wallContours } from '../render/descriptors.js';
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
import { appendFragmentPerimeter } from './ground.js';
import {
  addPolyline,
  appendObjectDecor,
  footprintPath,
  gridDebugRows,
  type DebugFlags,
} from './lines.js';
import type { ExplicitSceneBinding } from './scene.js';
import type { RegionView } from './region-view.js';
import { traceSilhouette } from './silhouette.js';

const PAGE_SIZE = 32;
// Grid footprints have positive, integer sides.
const PLAN_EDGES = 4;
const MAX_COLD_ISO_REJECTS = 4;
const TARGET_RETENTION_MIN = 512;
const EMPTY_TARGET_IDS: ReadonlySet<string> = /* @__PURE__ */ new Set();
const LAYERS = [
  'target',
  'debugOutline',
  'debugContact',
  'hovered',
  'selected',
  'focused',
] as const;

type Layer = (typeof LAYERS)[number];
type Variant = 'container' | 'plan' | 'full' | 'coarse' | 'isometric';
type LodLayer = 'mandatory' | 'hover' | 'target' | 'debug';
type LodView = Pick<RegionView, 'targets' | 'detailAt' | 'ownerAt' | 'level'>;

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

interface RetainedContour {
  readonly id: ResourceId;
  owners: number;
}

// The installation owns page IDs. Each projection indexes only the entries
// it has acquired and checks their immutable source before reusing them.
interface PyramidContours {
  readonly ids: { readonly namespace: string; next: number };
  targetVisitPass: number;
  readonly entries: ReadonlyMap<string, Entry>;
  readonly targetEntries: ReadonlyMap<string, Entry>;
  debug: DebugFlags;
}

interface Page extends RetainedContour {
  readonly chunk: number;
  readonly origin: ArrayLike<number>;
  readonly slots: Map<number, ArrayLike<number>>;
  readonly siblings: Map<string, Page> | undefined;
  readonly group: string;
  readonly key: string;
  readonly layer: Layer;
  readonly variant: Variant;
  readonly docked: boolean;
  revision: number;
}

interface Piece {
  readonly page: Page;
  readonly row: number;
}

interface Entry {
  target: HighlightTarget | InteractionTarget;
  readonly isTargetLayer: boolean;
  readonly source: PyramidObject | PackedFragment | undefined;
  patchRevision: number;
  lastSeenPass: number;
  readonly contours: Piece[];
  sheetChunks?: Set<number>;
  ground?: Map<GroundContour, RetainedContour>;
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
  sync(targets: readonly HighlightTarget[]): void;
  apply(changes: readonly (HighlightTarget | string)[]): void;
  syncTargetHighlights(ids: readonly string[]): void;
  patch(id: string, displayed?: AssemblyDetail): void;
  setDebug(flags: DebugFlags): void;
  prepareSheet(chunks: readonly number[]): void;
  appendChunks(
    chunks: readonly number[],
    mode: ViewMode,
    detail: AssemblyDetail,
    out: ResourceId[],
    offset: number,
    cells?: readonly number[],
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
  if (layer === 'target') {
    return { color: 'accent', widthUnit: 'css', width: 2.5 };
  }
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

function entryRole(entry: Entry): Layer {
  return entry.isTargetLayer ? 'target' : dominantRole(entry.target as HighlightTarget);
}

function retainPieces(from: readonly Piece[], into: Piece[]): void {
  for (const piece of from) {
    if (piece.page.revision) {
      piece.page.owners++;
      into.push(piece);
    }
  }
}

export function createHighlights(
  backend: Pick<RenderBackend, 'setChunk' | 'setOverlay'>,
  snapshot: TargetSnapshot,
  world: CompiledWorldPack,
  namespace: string,
  initialDebug: DebugFlags,
  lod = false,
  previous?: PyramidContours,
  scene?: Pick<ExplicitSceneBinding, 'docked' | 'drawing'>,
  index?: TargetIndex,
): RuntimeHighlights {
  const docked = scene?.docked;
  const stepContours = scene?.drawing?.contours;
  let debug = initialDebug;
  let nextPageId = 0;
  let revision = 0;
  let debugRevision = 0;
  let targetVisitPass = previous?.targetVisitPass ?? 0;
  let targetBudgetLeft = 0;
  let visibleTargetCount = 0;
  let coldIsoRejects = 0;
  let disposed = false;
  let priorEntries = previous;
  let priorTargets = previous;
  const field = world.fieldStyle({ mode: 'isometric' });
  const entries = new Map<string, Entry>();
  let targetIds: ReadonlySet<string> = EMPTY_TARGET_IDS;
  const targetEntries = new Map<string, Entry>();
  const liveEntry = (id: string, entry: Entry, target: Entry['target']): boolean =>
    !disposed &&
    (entry.isTargetLayer ? targetEntries.get(id) : entries.get(id)) === entry &&
    entry.target === target;
  // Hidden selections need no GPU resources until they first enter a view.
  const targets = lod ? new Map<string, HighlightTarget>() : undefined;
  const estimates = { coarse: new Map<string, number>(), full: new Map<string, number>() };
  const chunkPages = new Map<number, Map<string, Map<string, Page>>>();
  const activeChunkGroups: Map<string, Map<string, Page>>[] = [];
  const activeChunkInside: boolean[] = [];
  const dirty = new Set<Page>();
  const pyramid = isPyramidView(snapshot) ? snapshot : undefined;
  const retained: PyramidContours | undefined = pyramid
    ? {
        ids: previous?.ids ?? { namespace, next: 0 },
        targetVisitPass,
        entries,
        targetEntries,
        debug,
      }
    : undefined;
  const primary = pyramid && new Map(pyramid.fragments.map((f, i) => [f.logicalContainerId, i]));
  const direct = !lod && !isPyramidView(snapshot) ? snapshot : undefined;
  const sheet = stepContours && direct ? direct.fragments[0] : undefined;
  const fragmentRows =
    direct && !sheet && Array.from({ length: direct.fragments.length }, (): GroundPiece[] => []);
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
    const key = kind + (lod ? row : Math.floor(row / PAGE_SIZE));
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
    page.slots.set(row, segments);
    dirty.add(page);
    return { page, row };
  }

  function remove(pieces: Piece[]): void {
    for (const { page, row } of pieces) {
      if (retained && --page.owners > 0) {
        continue;
      }
      page.slots.delete(row);
      dirty.add(page);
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
          for (const slot of page.slots.values()) {
            length += slot.length;
          }
          const segments = new Float64Array(length);
          let offset = 0;
          for (const slot of page.slots.values()) {
            segments.set(slot, offset);
            offset += slot.length;
          }
          if (page.docked) {
            wallContours.add(segments);
          }
          backend.setOverlay(page.id, {
            revision: page.revision++,
            dynamic: true,
            polylines: [{ ...stroke(field, page.layer, !!stepContours), segments }],
          });
        } catch (error) {
          if (!failed) {
            failed = true;
            failure = error;
          }
          // Discard all variants of an incomplete contour. Keep LOD targets so
          // a later visible frame can reconstruct them without another selection.
          for (const [id, entry] of entries) {
            if (
              entry.contours.some((p) => p.page === page) ||
              entry.decorations.some((p) => p.page === page)
            ) {
              evict(id, entry);
            }
          }
          for (const [id, entry] of targetEntries) {
            if (
              entry.contours.some((p) => p.page === page) ||
              entry.decorations.some((p) => p.page === page)
            ) {
              evictTarget(id, entry);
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
      row,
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
    target: HighlightObject,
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
    const role = entryRole(entry);
    if (
      (!requested || requested === 'plan' || !entry.isTargetLayer) &&
      !hasContourVariant(entry, 'plan')
    ) {
      const segments: number[] = [];
      addPolyline(
        segments,
        object.contour?.vertices ?? footprintPath(u, v, 0, footprint[0], footprint[1]),
        true,
        role === 'focused' ? 'plan' : undefined,
      );
      entry.contours.push(write(chunk, kind, row, 'plan', role, segments, origin));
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
        piece.page.slots.set(piece.row, segments);
        dirty.add(piece.page);
      } else {
        piece = write(chunk, kind, row, detail, role, segments, origin);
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
        write(chunk, kind, row, mode, 'debugOutline', segments.outline, origin),
      );
    }
    if (segments.contact.length > 0) {
      entry.decorations.push(
        write(chunk, kind, row, mode, 'debugContact', segments.contact, origin),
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

  function releaseGround(entry: Entry): void {
    if (!entry.ground) {
      return;
    }
    for (const contour of entry.ground.values()) {
      if (--contour.owners === 0) {
        backend.setChunk(contour.id, null);
      }
    }
    entry.ground.clear();
  }

  function sourceOf(target: Entry['target']) {
    return target.kind === 'container'
      ? pyramid!.fragments[primary!.get(target.id)!]!
      : pyramid!.objects[pyramid!.ranks.get(target.id)!]!;
  }

  function upsert(target: HighlightTarget): Entry {
    let entry = entries.get(target.id);
    if (entry && dominantRole(entry.target as HighlightTarget) === dominantRole(target)) {
      // Keep an in-progress direct build live when only a secondary role changes.
      if (lod) {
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
        isTargetLayer: false,
        source: pyramid && sourceOf(target),
        patchRevision: 0,
        lastSeenPass: 0,
        contours: [],
        decorations: [],
        debugRows: undefined,
        isoShapes: new Map(),
      };
      entries.set(target.id, entry);
      forgetEstimate(target.id);
    }
    return entry;
  }

  function upsertTarget(target: Entry['target']): Entry {
    let entry = targetEntries.get(target.id);
    if (entry) {
      entry.target = target;
      return entry;
    }
    entry = {
      target,
      isTargetLayer: true,
      source: pyramid && sourceOf(target),
      patchRevision: 0,
      lastSeenPass: targetVisitPass,
      contours: [],
      decorations: [],
      debugRows: undefined,
      isoShapes: new Map(),
    };
    targetEntries.set(target.id, entry);
    return entry;
  }

  // Coincident wrappers share one perimeter. Resolve the chain once per
  // interaction revision or LOD pass, even if every wrapper is a target.
  const representatives = new Map<
    readonly string[],
    { revision: number; pass: number; id: string | undefined }
  >();
  function isDockedTargetRepresentative(id: string, view?: LodView): boolean {
    const group = docked?.get(id);
    if (!group) {
      return true;
    }
    let representative = representatives.get(group);
    if (representative?.revision === revision && representative.pass === targetVisitPass) {
      return representative.id === id;
    }
    if (!representative) {
      representative = { revision, pass: targetVisitPass, id: undefined };
      representatives.set(group, representative);
    }
    representative.revision = revision;
    representative.pass = targetVisitPass;
    representative.id = undefined;
    for (let i = 0; i < group.length; i++) {
      const member = group[i]!;
      if (view && !view.targets.visible(member)) {
        continue;
      }
      if (entries.has(member) || targets?.has(member)) {
        representative.id = undefined;
        break;
      }
      if (representative.id === undefined && targetIds.has(member)) {
        representative.id = member;
      }
    }
    return representative.id === id;
  }

  function hasContourVariant(entry: Entry, variant: Variant): boolean {
    for (let i = 0; i < entry.contours.length; i++) {
      if (entry.contours[i]!.page.variant === variant) {
        return true;
      }
    }
    return false;
  }

  // Transfer all ready variants at selection sync, including the ones outside
  // the new cut. Each side can still add, drop or roll back its own pieces.
  function inherit(target: HighlightTarget, prior: PyramidContours): void {
    const old = prior.entries.get(target.id);
    if (
      !old ||
      old.source !== sourceOf(target) ||
      dominantRole(old.target as HighlightTarget) !== dominantRole(target)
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

  function inheritTarget(id: string, prior: PyramidContours): void {
    const old = prior.targetEntries.get(id);
    if (!old || !index || !pyramid) {
      return;
    }
    const slot = index.slots.get(id);
    if (slot === undefined) {
      return;
    }
    const currentSource =
      slot < index.containerCount
        ? pyramid.fragments[index.primaryFragments[slot]!]
        : pyramid.objects[slot - index.containerCount];
    if (!currentSource || old.source !== currentSource) {
      return;
    }
    const target = targetFor(index, id);
    if (!target) {
      return;
    }
    const entry = upsertTarget(target);
    // Installing a new leaf is not a visit to every retained contour.
    entry.lastSeenPass = old.lastSeenPass;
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
  }

  function build(entry: Entry, target: Entry['target']): void {
    if (!entry.isTargetLayer && !stepContours) {
      prepareDebug(entry);
    }
    if (!liveEntry(target.id, entry, target)) {
      return;
    }
    const role = entryRole(entry);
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

  // Distinct wrapper IDs may all be selected. Draw their coincident
  // perimeter once, retaining focus dashes and hidden selection state.
  const wrappers = new Map<string, HighlightTarget>();
  function coalesce(changes: readonly (HighlightTarget | string)[]) {
    if (!docked?.size) {
      return changes;
    }
    const groups = new Set<readonly string[]>();
    const result: (HighlightTarget | string)[] = [];
    for (const change of changes) {
      const id = typeof change === 'string' ? change : change.id;
      const group = docked.get(id);
      if (group) {
        groups.add(group);
        if (typeof change === 'string') {
          wrappers.delete(id);
        } else {
          wrappers.set(id, change);
        }
      } else {
        result.push(change);
      }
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
    return result;
  }

  function applyInternal(
    input: readonly (HighlightTarget | string)[],
    preRestored?: string[],
  ): void {
    const changes = coalesce(input);
    revision++;
    const prior = priorEntries;
    priorEntries = undefined;
    const restored = preRestored ?? [];
    // Phase 1: register the whole batch before a geometry getter can change the selection.
    for (const change of changes) {
      if (disposed) {
        return;
      }
      if (typeof change === 'string') {
        drop(change);
        if (!lod) {
          if (targetIds.has(change)) {
            restored.push(change);
          }
          const group = docked?.get(change);
          if (group) {
            for (let i = 0; i < group.length; i++) {
              const member = group[i]!;
              if (member !== change && targetIds.has(member)) {
                restored.push(member);
              }
            }
          }
        }
      } else {
        const existingTarget = targetEntries.get(change.id);
        if (existingTarget) {
          evictTarget(change.id, existingTarget);
        }
        const group = docked?.get(change.id);
        if (group) {
          for (let i = 0; i < group.length; i++) {
            const member = group[i]!;
            const siblingTarget = targetEntries.get(member);
            if (siblingTarget) {
              evictTarget(member, siblingTarget);
            }
          }
        }
        targets?.set(change.id, change);
        if (!lod || entries.has(change.id)) {
          upsert(change);
        } else if (retained && prior?.entries.size) {
          inherit(change, prior);
        }
      }
    }
    // Phase 2: build direct interaction contours, then restore any released target contours.
    if (!lod) {
      for (const target of changes) {
        if (typeof target === 'string') {
          continue;
        }
        const entry = entries.get(target.id);
        if (entry && !entry.contours.length && liveEntry(target.id, entry, target)) {
          build(entry, target);
        }
      }
      if (index && restored.length) {
        const toRestore: { id: string; entry: Entry; target: InteractionTarget }[] = [];
        for (let i = 0; i < restored.length; i++) {
          if (disposed) {
            return;
          }
          const id = restored[i]!;
          if (
            entries.has(id) ||
            targetEntries.has(id) ||
            !targetIds.has(id) ||
            !isDockedTargetRepresentative(id)
          ) {
            continue;
          }
          const target = targetFor(index, id);
          if (!target) {
            continue;
          }
          toRestore.push({ id, entry: upsertTarget(target), target });
        }
        for (let i = 0; i < toRestore.length; i++) {
          if (disposed) {
            return;
          }
          const { id, entry, target } = toRestore[i]!;
          if (!entry.contours.length && liveEntry(id, entry, target)) {
            build(entry, target);
          }
        }
      }
    }
    flush();
  }

  function apply(input: readonly (HighlightTarget | string)[]): void {
    applyInternal(input);
  }

  function syncTargetHighlights(ids: readonly string[]): void {
    if (disposed) {
      return;
    }
    check(index !== undefined || ids.length === 0, 'Target highlights require a target index');
    revision++;
    const prior = priorTargets;
    priorTargets = undefined;
    const prevIds = targetIds;
    const nextIds: ReadonlySet<string> = ids.length ? new Set<string>(ids) : EMPTY_TARGET_IDS;
    targetIds = nextIds;
    for (const [id, entry] of targetEntries) {
      if (
        !nextIds.has(id) ||
        entries.has(id) ||
        targets?.has(id) ||
        !isDockedTargetRepresentative(id)
      ) {
        evictTarget(id, entry);
        if (!entries.has(id) && !targets?.has(id)) {
          forgetEstimate(id);
        }
      }
    }
    for (const id of prevIds) {
      if (!nextIds.has(id) && !entries.has(id) && !targets?.has(id)) {
        forgetEstimate(id);
      }
    }
    if (!index || !nextIds.size) {
      flush();
      return;
    }
    if (!lod) {
      const toBuild: { id: string; entry: Entry; target: InteractionTarget }[] = [];
      for (const id of nextIds) {
        if (disposed) {
          return;
        }
        if (entries.has(id) || targetEntries.has(id) || !isDockedTargetRepresentative(id)) {
          continue;
        }
        const target = targetFor(index, id);
        if (!target) {
          continue;
        }
        toBuild.push({ id, entry: upsertTarget(target), target });
      }
      for (let i = 0; i < toBuild.length; i++) {
        if (disposed) {
          return;
        }
        const { id, entry, target } = toBuild[i]!;
        if (!entry.contours.length && liveEntry(id, entry, target)) {
          build(entry, target);
        }
      }
    } else if (retained && prior?.targetEntries.size) {
      if (prior.targetEntries.size < nextIds.size) {
        for (const id of prior.targetEntries.keys()) {
          if (disposed) {
            return;
          }
          if (
            !nextIds.has(id) ||
            entries.has(id) ||
            targets?.has(id) ||
            targetEntries.has(id) ||
            !isDockedTargetRepresentative(id)
          ) {
            continue;
          }
          inheritTarget(id, prior);
        }
      } else {
        for (const id of nextIds) {
          if (disposed) {
            return;
          }
          if (
            entries.has(id) ||
            targets?.has(id) ||
            targetEntries.has(id) ||
            !isDockedTargetRepresentative(id)
          ) {
            continue;
          }
          inheritTarget(id, prior);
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
    targets?.delete(id);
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

  function evictTarget(id: string, entry: Entry): void {
    targetEntries.delete(id);
    if (!entries.has(id) && !targets?.has(id)) {
      forgetEstimate(id);
    }
    releaseGround(entry);
    remove(entry.contours);
    remove(entry.decorations);
  }

  function contourCost(id: string, detail: 'plan' | AssemblyDetail, idx?: TargetIndex): number {
    if (disposed) {
      return 0;
    }
    if (detail === 'plan') {
      return PLAN_EDGES;
    }
    const piece = (entries.get(id) ?? targetEntries.get(id))?.isoShapes.get(detail)?.piece;
    if (piece) {
      return piece.page.slots.get(piece.row)!.length / SEGMENT_STRIDE;
    }
    const costs = estimates[detail];
    let count = costs.get(id);
    if (count === undefined) {
      const lookup = idx ?? index;
      const target =
        targets?.get(id) ?? targetEntries.get(id)?.target ?? (lookup && targetFor(lookup, id));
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
    const entry = entries.get(target.id) ?? upsert(target);
    if (target.kind === 'container') {
      if (layer === 'debug') {
        return offset;
      }
      // Ground pages have their own anchors, even in a package that has
      // no object rows. Retain the contour by the resident page identity.
      const fragment =
        target.storage === 'snapshot' ? target.fragmentIndices[0]! : primary!.get(target.id)!;
      const visible = visibleGround(fragment);
      if (!liveEntry(target.id, entry, target)) {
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
      const pages = (entry.ground ??= new Map<GroundContour, RetainedContour>());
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
            if (docked?.has(target.id)) {
              wallContours.add(perimeter);
            }
            backend.setOverlay(id, {
              revision: 1,
              polylines: [{ ...stroke(field, role), segments: perimeter }],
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
        out[offset++] = contour.id;
      }
      return offset;
    }
    let variant: Variant = mode;
    if (layer === 'debug') {
      if (entry.debugRows === 0) {
        return offset;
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
          revision !== costBefore ||
          !liveEntry(target.id, entry, target))
      ) {
        return offset;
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

  function visitTargetHighlightId(
    id: string,
    slot: number,
    view: LodView,
    mode: ViewMode,
    visibleGround: VisibleGround,
    out: ResourceId[],
    offset: number,
  ): number {
    if (disposed || !index) {
      return offset;
    }
    if (targets?.has(id) || entries.has(id) || !isDockedTargetRepresentative(id, view)) {
      return offset;
    }
    const isContainer = slot < index.containerCount;
    if (isContainer) {
      const fragment =
        index.storage === 'snapshot' ? index.primaryFragments[slot]! : primary!.get(id)!;
      const before = revision;
      const visible = visibleGround(fragment);
      if (disposed || revision !== before) {
        return offset;
      }
      let itemCost = 0;
      for (let i = 0; i < visible.length; i++) {
        itemCost += (visible[i]!.perimeter?.length ?? 0) / SEGMENT_STRIDE;
      }
      if (itemCost > targetBudgetLeft) {
        return offset;
      }
      let entry = targetEntries.get(id);
      const target = entry?.target ?? targetFor(index, id, view.targets);
      if (!target) {
        return offset;
      }
      entry ??= upsertTarget(target);
      const pages = (entry.ground ??= new Map<GroundContour, RetainedContour>());
      for (let i = 0; i < visible.length; i++) {
        const piece = visible[i]!;
        const { originU, originV, perimeter } = piece;
        if (!perimeter) {
          continue;
        }
        let contour = pages.get(piece);
        if (!contour) {
          const pageResourceId = pageId();
          backend.setChunk(pageResourceId, { originU, originV, geometryRevision: 0 });
          if (!liveEntry(target.id, entry, target)) {
            backend.setChunk(pageResourceId, null);
            return offset;
          }
          try {
            if (docked?.has(target.id)) {
              wallContours.add(perimeter);
            }
            backend.setOverlay(pageResourceId, {
              revision: 1,
              polylines: [{ ...stroke(field, 'target'), segments: perimeter }],
            });
          } catch (error) {
            backend.setChunk(pageResourceId, null);
            throw error;
          }
          if (!liveEntry(target.id, entry, target)) {
            backend.setChunk(pageResourceId, null);
            return offset;
          }
          contour = { id: pageResourceId, owners: 1 };
          pages.set(piece, contour);
        }
        out[offset++] = contour.id;
      }
      entry.lastSeenPass = targetVisitPass;
      visibleTargetCount++;
      targetBudgetLeft -= itemCost;
      return offset;
    }
    // Never highlight promoted peaks of collapsed summaries (including OverviewBinding).
    if (index.storage === 'snapshot' && index.peak) {
      return offset;
    }
    if (targetBudgetLeft < PLAN_EDGES) {
      return offset;
    }
    const rank = slot - index.containerCount;
    const part = view.ownerAt(rank);
    if (part < 0) {
      return offset;
    }
    const level = view.level[part]!;
    if (level !== COARSE && level !== FULL) {
      return offset;
    }
    const variant: 'plan' | AssemblyDetail =
      mode === 'plan' ? 'plan' : level === FULL ? 'full' : 'coarse';
    let entry = targetEntries.get(id);
    if (variant === 'plan') {
      const target = entry?.target ?? targetFor(index, id, view.targets);
      if (!target || target.kind === 'container') {
        return offset;
      }
      entry ??= upsertTarget(target);
      if (!hasContourVariant(entry, 'plan')) {
        updateObject(entry, target, 'plan');
      }
      if (!liveEntry(target.id, entry, target)) {
        return offset;
      }
      for (let i = 0; i < entry.contours.length; i++) {
        const page = entry.contours[i]!.page;
        if (page.variant === 'plan') {
          out[offset++] = page.id;
        }
      }
      entry.lastSeenPass = targetVisitPass;
      visibleTargetCount++;
      targetBudgetLeft -= PLAN_EDGES;
      return offset;
    }
    // Warm resident isometric contour: exact segment count with zero allocations.
    const warmPiece = entry?.isoShapes.get(variant)?.piece;
    if (warmPiece) {
      const itemCost = warmPiece.page.slots.get(warmPiece.row)!.length / SEGMENT_STRIDE;
      if (itemCost > targetBudgetLeft) {
        return offset;
      }
      out[offset++] = warmPiece.page.id;
      entry!.lastSeenPass = targetVisitPass;
      visibleTargetCount++;
      targetBudgetLeft -= itemCost;
      return offset;
    }
    // Cold isometric target: bound rejected silhouette probes under tight budgets and
    // build/upload the silhouette once on admission without growing `estimates`.
    if (coldIsoRejects >= MAX_COLD_ISO_REJECTS) {
      return offset;
    }
    const cachedCost = estimates[variant].get(id);
    if (cachedCost !== undefined && cachedCost > targetBudgetLeft) {
      return offset;
    }
    const before = revision;
    const target = entry?.target ?? targetFor(index, id, view.targets);
    if (!target || target.kind === 'container') {
      return offset;
    }
    const object = placement(target);
    if (disposed || revision !== before) {
      return offset;
    }
    const { stage, height, flat, silhouette } = resolveIso(object, variant);
    if (disposed || revision !== before) {
      return offset;
    }
    const segments = isoSegments(object, silhouette, false);
    const itemCost = segments.length / SEGMENT_STRIDE;
    if (itemCost > targetBudgetLeft) {
      coldIsoRejects++;
      return offset;
    }
    entry ??= upsertTarget(target);
    if (!liveEntry(target.id, entry, target)) {
      return offset;
    }
    const piece = write(
      object.chunk,
      object.kind,
      object.row,
      variant,
      'target',
      segments,
      object.anchor,
    );
    entry.contours.push(piece);
    entry.isoShapes.set(variant, { stage, height, flat, piece });
    out[offset++] = piece.page.id;
    entry.lastSeenPass = targetVisitPass;
    visibleTargetCount++;
    targetBudgetLeft -= itemCost;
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
    if (layer === 'target') {
      if (!targetIds.size || !index || !out) {
        return offset;
      }
      const before = revision;
      targetVisitPass++;
      if (retained) {
        retained.targetVisitPass = targetVisitPass;
      }
      visibleTargetCount = 0;
      coldIsoRejects = 0;
      targetBudgetLeft = remaining;
      const { slots } = view.targets;
      if (slots.length < targetIds.size) {
        for (let i = 0; i < slots.length; i++) {
          const slot = slots[i]!;
          const id = idAtSlot(snapshot, slot);
          if (targetIds.has(id)) {
            offset = visitTargetHighlightId(id, slot, view, mode, visibleGround, out, offset);
            if (disposed || revision !== before || targetBudgetLeft <= 0) {
              break;
            }
          }
        }
      } else {
        for (const id of targetIds) {
          const slot = index.slots.get(id);
          if (slot === undefined || !view.targets.visible(id)) {
            continue;
          }
          offset = visitTargetHighlightId(id, slot, view, mode, visibleGround, out, offset);
          if (disposed || revision !== before || targetBudgetLeft <= 0) {
            break;
          }
        }
      }
      if (!disposed && revision === before) {
        const retentionCap = Math.max(TARGET_RETENTION_MIN, visibleTargetCount * 2);
        if (targetEntries.size > retentionCap) {
          for (const [id, entry] of targetEntries) {
            if (targetVisitPass - entry.lastSeenPass > 2) {
              evictTarget(id, entry);
              if (targetEntries.size <= retentionCap) {
                break;
              }
            }
          }
        }
      }
      return offset;
    }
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
    sync(incoming: readonly HighlightTarget[]): void {
      if (disposed) {
        return;
      }
      const restored: string[] = [];
      const active = targets ?? entries;
      if (active.size) {
        const next = new Set(incoming.map((target) => target.id));
        for (const id of active.keys()) {
          if (!next.has(id)) {
            drop(id);
            if (!lod) {
              if (targetIds.has(id)) {
                restored.push(id);
              }
              const group = docked?.get(id);
              if (group) {
                for (let i = 0; i < group.length; i++) {
                  const member = group[i]!;
                  if (member !== id && targetIds.has(member)) {
                    restored.push(member);
                  }
                }
              }
            }
          }
        }
      }
      wrappers.clear();
      applyInternal(incoming, restored);
    },
    apply,
    syncTargetHighlights,
    patch(id, displayed): void {
      if (disposed) {
        return;
      }
      revision++;
      forgetEstimate(id);
      const entry = entries.get(id) ?? targetEntries.get(id);
      if (entry && entry.target.kind !== 'container') {
        entry.patchRevision = revision;
        if (!lod) {
          const target = entry.target;
          const before = revision;
          if (!entry.isTargetLayer && !entry.contours.length) {
            prepareDebug(entry);
          }
          if (liveEntry(id, entry, target) && entry.patchRevision === before) {
            updateObject(entry, target);
          }
        } else {
          const keep =
            displayed &&
            !entry.isTargetLayer &&
            dominantRole(entry.target as HighlightTarget) !== 'hovered' &&
            entry.isoShapes.has(displayed)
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
    prepareSheet(chunks) {
      // A diagram has one fragment. Build its outline on first sight
      // of each cell while the sheet has an interaction role.
      const entry = sheet && entries.get(sheet.logicalContainerId);
      if (!entry || !direct) {
        return;
      }
      const seen = (entry.sheetChunks ??= new Set());
      const role = dominantRole(entry.target as HighlightTarget);
      for (const index of chunks) {
        if (seen.has(index)) {
          continue;
        }
        seen.add(index);
        const chunk = direct.chunks[index]!;
        const segments: number[] = [];
        appendFragmentPerimeter(segments, direct.origin, chunk, sheet);
        if (segments.length) {
          entry.contours.push(write(index, 'ground', 0, 'container', role, segments, chunk.origin));
        }
      }
      if (dirty.size) {
        flush();
      }
    },
    appendChunks(chunks, mode, detail, out, offset, cells) {
      if (disposed || !chunks.length || !chunkPages.size) {
        return offset;
      }
      let activeCount = 0;
      let cell = 0;
      for (let c = 0; c < chunks.length; c++) {
        const chunk = chunks[c]!;
        const inside = !cells || cells[cell] === chunk;
        if (cells && inside) {
          cell++;
        }
        const groups = chunkPages.get(chunk);
        if (groups) {
          activeChunkGroups[activeCount] = groups;
          activeChunkInside[activeCount] = inside;
          activeCount++;
        }
      }
      if (!activeCount) {
        return offset;
      }
      const variantGroups =
        mode === 'plan' ? PLAN_GROUPS : detail === 'full' ? ISO_FULL_GROUPS : ISO_COARSE_GROUPS;
      for (let g = 0; g < variantGroups.length; g++) {
        const group = variantGroups[g]!;
        for (let i = 0; i < activeCount; i++) {
          const pages = activeChunkGroups[i]!.get(group);
          if (!pages) {
            continue;
          }
          const inside = activeChunkInside[i]!;
          for (const page of pages.values()) {
            if (page.variant === 'container' && !inside) {
              continue;
            }
            out[offset++] = page.id;
          }
        }
      }
      activeChunkGroups.length = 0;
      return offset;
    },
    objectCost(id, detail, mode, index) {
      return contourCost(id, mode === 'plan' ? 'plan' : detail, index);
    },
    appendLod(view, mode, visibleGround, layer, out, offset, remaining = Infinity) {
      const start = offset;
      const before = revision;
      const beforeDebug = debugRevision;
      if (!disposed && remaining > 0) {
        const fits =
          layer !== 'debug' ||
          ((debug.ports || debug.footprint || debug.origin) &&
            visitLod(view, mode, visibleGround, layer, undefined, 0) <= remaining);
        if (
          fits &&
          !disposed &&
          before === revision &&
          (layer !== 'debug' || beforeDebug === debugRevision)
        ) {
          offset = visitLod(view, mode, visibleGround, layer, out, offset, remaining);
          if (
            !disposed &&
            revision === before &&
            (layer !== 'debug' || debugRevision === beforeDebug) &&
            dirty.size
          ) {
            flush();
          }
        }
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
      priorEntries = priorTargets = undefined;
      targetIds = EMPTY_TARGET_IDS;
      for (const [id, entry] of targetEntries) {
        evictTarget(id, entry);
      }
      for (const id of entries.keys()) {
        drop(id);
      }
      targets?.clear();
      wrappers.clear();
      representatives.clear();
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
const ISO_FULL_GROUPS = /* @__PURE__ */ LAYERS.flatMap((layer) => [
  'container' + layer,
  'full' + layer,
  'isometric' + layer,
]);
const ISO_COARSE_GROUPS = /* @__PURE__ */ LAYERS.flatMap((layer) => [
  'container' + layer,
  'coarse' + layer,
  'isometric' + layer,
]);
