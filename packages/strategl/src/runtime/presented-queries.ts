import { check, typedArrayLength } from '../guards.js';
import {
  assertChunkAttached,
  assertSlotAttached,
  type SnapshotTargets,
  type TargetIndex,
} from '../interaction/target-index.js';
import { objectTop } from '../labels/owners.js';
import { COARSE, FULL, SUMMARY } from '../layout/detail.js';
import type { Bounds, PackedFragment, PackedLandmark } from '../layout/snapshot.js';
import type { SummaryRegion } from '../layout/summary.js';
import type { CameraView } from '../viewport/camera.js';
import { queryFrustumChunks } from '../viewport/frustum.js';
import { ISO_HEIGHT, upper, type ScreenPoint, type WorldPoint } from '../viewport/geometry.js';
import { getHeightSpec } from '../world/compile.js';
import { resolveSpecHeight } from '../world/heights.js';
import type { AssemblyDetail } from '../world/types.js';
import type { CssRect } from './previews.js';
import { assertPyramidAttached } from './pyramid-view.js';
import type { RegionView } from './region-view.js';
import type { ExplicitSceneBinding, ProgressiveSceneBinding, SceneBinding } from './scene.js';
import type { RuntimeSummaryRegion } from './selector.js';
import { intersects, visibleGround, visibleRank } from './visibility.js';

export interface PresentedContainer {
  readonly kind: 'container';
  readonly id: string;
  readonly parentId: string | null;
  readonly state: 'summary' | 'open';
  readonly bounds: Bounds;
  readonly anchor: Readonly<WorldPoint>;
}

export interface PresentedObject {
  readonly kind: 'node' | 'landmark';
  readonly id: string;
  readonly containerId: string;
  readonly representation: 'exact' | 'peak';
  readonly bounds: Bounds;
  readonly anchor: Readonly<WorldPoint>;
}

export type PresentedTarget = PresentedContainer | PresentedObject;

const EMPTY_PRESENTED_CONTAINERS: readonly PresentedContainer[] = /* @__PURE__ */ Object.freeze([]);
const EMPTY_PRESENTED_OBJECTS: readonly PresentedObject[] = /* @__PURE__ */ Object.freeze([]);

export function readScreenRect(rectCss: CssRect): CssRect {
  check(rectCss !== null && typeof rectCss === 'object', 'Invalid screen rect');
  const { x, y, width, height } = rectCss;
  check(
    Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(width) &&
      Number.isFinite(height) &&
      width >= 0 &&
      height >= 0 &&
      Number.isFinite(x + width) &&
      Number.isFinite(y + height),
    'Invalid screen rect',
  );
  return { x, y, width, height };
}

function containerBounds(f: PackedFragment): Bounds {
  return Object.freeze({
    minU: f.u,
    minV: f.v,
    minZ: 0,
    maxU: f.u + f.spanU,
    maxV: f.v + f.spanV,
    maxHeightZ: 0,
  });
}

function containerState(
  regions: RegionView,
  part: number,
  region: SummaryRegion,
): 'summary' | 'open' {
  if (regions.level[part] !== SUMMARY) {
    return 'open';
  }
  const unloaded = 'unloaded' in region && (region as RuntimeSummaryRegion).unloaded;
  return unloaded || region.children.length > 0 || region.count > 0 ? 'summary' : 'open';
}

function makePresentedContainer(
  id: string,
  parentId: string | null,
  state: 'summary' | 'open',
  fragment: PackedFragment,
  bounds = containerBounds(fragment),
): PresentedContainer {
  return Object.freeze({
    kind: 'container',
    id,
    parentId,
    state,
    bounds,
    anchor: Object.freeze({
      u: fragment.u + fragment.spanU / 2,
      v: fragment.v + fragment.spanV / 2,
      z: 0,
    }),
  });
}

function projectScreenX(camera: CameraView, u: number, v: number): number {
  const iso = camera.mode === 'isometric';
  const scale = iso ? camera.zoom / 2 : camera.zoom;
  const a = u - camera.centerU;
  return camera.widthCss / 2 + scale * (iso ? a - (v - camera.centerV) : a);
}

function projectPlanY(camera: CameraView, v: number): number {
  return camera.heightCss / 2 + camera.zoom * (v - camera.centerV);
}

function projectPresented(
  camera: CameraView,
  u: number,
  v: number,
  z: number,
  out: ScreenPoint,
): void {
  const iso = camera.mode === 'isometric';
  const scale = iso ? camera.zoom / 2 : camera.zoom;
  const a = u - camera.centerU;
  const b = v - camera.centerV;
  out.x = camera.widthCss / 2 + scale * (iso ? a - b : a);
  out.y = camera.heightCss / 2 + scale * (iso ? a / 2 + b / 2 - ISO_HEIGHT * z : b);
}

interface ResolvedObjectGeometry {
  readonly kind: 'node' | 'landmark';
  readonly id: string;
  readonly containerId: string;
  readonly representation: 'exact' | 'peak';
  readonly minU: number;
  readonly minV: number;
  readonly minZ: number;
  readonly maxU: number;
  readonly maxV: number;
  readonly maxHeightZ: number;
  readonly anchorU: number;
  readonly anchorV: number;
  readonly anchorZ: number;
}

function freezeObject(g: ResolvedObjectGeometry): PresentedObject {
  return Object.freeze({
    kind: g.kind,
    id: g.id,
    containerId: g.containerId,
    representation: g.representation,
    bounds: Object.freeze({
      minU: g.minU,
      minV: g.minV,
      minZ: g.minZ,
      maxU: g.maxU,
      maxV: g.maxV,
      maxHeightZ: g.maxHeightZ,
    }),
    anchor: Object.freeze({
      u: g.anchorU,
      v: g.anchorV,
      z: g.anchorZ,
    }),
  });
}

function readSnapshotObjectRow(
  binding: ExplicitSceneBinding | ProgressiveSceneBinding,
  index: SnapshotTargets,
  regions: RegionView | undefined,
  camera: CameraView,
  directDetail: AssemblyDetail,
  ci: number,
  row: number,
  isLandmark: boolean,
  part: number,
  representation: 'exact' | 'peak',
): ResolvedObjectGeometry {
  const origin = index.chunkOrigins[ci]!;
  const columns = (isLandmark ? index.chunkLandmarks : index.chunkNodes)[ci]!;
  const originU = origin[0];
  const originV = origin[1];
  const u = columns.u[row];
  const v = columns.v[row];
  const baseZ = columns.baseZ[row];
  const spanU = columns.spanU[row];
  const spanV = columns.spanV[row];
  const heightEnvelope = columns.heightEnvelope[row];
  const entityIndex = columns.entityIndex[row];
  const fragmentIndex = columns.fragmentIndex[row];
  check(
    originU !== undefined &&
      originV !== undefined &&
      u !== undefined &&
      v !== undefined &&
      baseZ !== undefined &&
      spanU !== undefined &&
      spanV !== undefined &&
      heightEnvelope !== undefined &&
      entityIndex !== undefined &&
      fragmentIndex !== undefined,
    'Interaction snapshot has detached geometry',
  );
  const entity = isLandmark
    ? index.snapshot.landmarks[entityIndex]!
    : index.snapshot.nodes[entityIndex]!;
  const containerId = index.snapshot.fragments[fragmentIndex]!.logicalContainerId;
  let anchorZ: number;
  if (camera.mode === 'plan') {
    anchorZ = 0;
  } else if (regions && regions.level[part] === SUMMARY) {
    anchorZ = baseZ + regions.model.regions[part]!.peak!.height;
  } else if (binding.kind === 'explicit') {
    const entry = binding.objectById(entity.id);
    const full = regions ? regions.level[part] === FULL : directDetail === 'full';
    anchorZ = entry ? objectTop(entry, full) : baseZ;
  } else {
    anchorZ =
      baseZ +
      resolveSpecHeight(
        getHeightSpec(binding.world),
        isLandmark ? (entity as PackedLandmark).kind : undefined,
        heightEnvelope,
        entity.attributes,
      );
  }
  return {
    kind: isLandmark ? 'landmark' : 'node',
    id: entity.id,
    containerId,
    representation,
    minU: originU + u,
    minV: originV + v,
    minZ: baseZ,
    maxU: originU + (u + spanU),
    maxV: originV + (v + spanV),
    maxHeightZ: baseZ + heightEnvelope,
    anchorU: originU + (u + spanU / 2),
    anchorV: originV + (v + spanV / 2),
    anchorZ,
  };
}

function resolveObjectAtSlot(
  binding: SceneBinding,
  index: TargetIndex,
  regions: RegionView | undefined,
  camera: CameraView,
  directDetail: AssemblyDetail,
  slot: number,
  checkDirectVisible: boolean,
): ResolvedObjectGeometry | null {
  if (index.storage === 'snapshot' && index.peak) {
    const peak = index.peak;
    if (!regions || regions.ownerAt(peak.rank) < 0) {
      return null;
    }
    return {
      kind: peak.landmarkKind === undefined ? 'node' : 'landmark',
      id: peak.id,
      containerId: peak.containerId,
      representation: 'peak',
      minU: peak.u,
      minV: peak.v,
      minZ: 0,
      maxU: peak.u + peak.spanU,
      maxV: peak.v + peak.spanV,
      maxHeightZ: peak.heightEnvelope,
      anchorU: peak.u + peak.spanU / 2,
      anchorV: peak.v + peak.spanV / 2,
      anchorZ: camera.mode === 'plan' ? 0 : peak.height,
    };
  }
  if (index.storage === 'pyramid') {
    assertPyramidAttached(index.snapshot);
    if (!regions) {
      return null;
    }
    const rank = slot - index.containerCount;
    const part = regions.ownerAt(rank);
    if (part < 0) {
      return null;
    }
    const level = regions.level[part]!;
    const object = index.snapshot.objects[rank]!;
    return {
      kind: object.landmarkKind === undefined ? 'node' : 'landmark',
      id: object.id,
      containerId: object.containerId,
      representation: level === COARSE || level === FULL ? 'exact' : 'peak',
      minU: object.u,
      minV: object.v,
      minZ: 0,
      maxU: object.u + object.spanU,
      maxV: object.v + object.spanV,
      maxHeightZ: object.heightEnvelope,
      anchorU: object.u + object.spanU / 2,
      anchorV: object.v + object.spanV / 2,
      anchorZ: camera.mode === 'plan' ? 0 : object.height,
    };
  }
  if (binding.kind !== 'explicit' && binding.kind !== 'graph') {
    return null;
  }
  assertSlotAttached(index, slot);
  const rank = slot - index.containerCount;
  let part = -1;
  let representation: 'exact' | 'peak' = 'exact';
  if (regions) {
    part = regions.ownerAt(rank);
    if (part < 0) {
      return null;
    }
    const level = regions.level[part]!;
    representation = level === COARSE || level === FULL ? 'exact' : 'peak';
  } else if (checkDirectVisible && !visibleRank(index, camera, rank, 0)) {
    return null;
  }
  return readSnapshotObjectRow(
    binding,
    index,
    regions,
    camera,
    directDetail,
    index.entityChunks[rank]!,
    index.entityRows[rank]!,
    slot >= index.containerCount + index.nodeCount,
    part,
    representation,
  );
}

export function resolvePresentedTarget(
  binding: SceneBinding,
  index: TargetIndex,
  regions: RegionView | undefined,
  camera: CameraView,
  directDetail: AssemblyDetail,
  id: string,
): PresentedTarget | null {
  const slot = index.slots.get(id);
  if (slot === undefined) {
    return null;
  }
  if (slot < index.containerCount) {
    if (index.storage === 'pyramid') {
      assertPyramidAttached(index.snapshot);
    }
    const container = index.snapshot.containers[slot]!;
    const fi = index.primaryFragments[slot]!;
    if (regions) {
      if (!regions.targets.visible(id)) {
        return null;
      }
      const part = regions.model.regionByFragment[fi]!;
      const region = regions.model.regions[part]!;
      return makePresentedContainer(
        container.id,
        container.parentId,
        containerState(regions, part, region),
        region.fragment,
      );
    }
    const fragment = index.snapshot.fragments[fi]!;
    const bounds = containerBounds(fragment);
    if (!visibleGround(camera, bounds, 0)) {
      return null;
    }
    return makePresentedContainer(container.id, container.parentId, 'open', fragment, bounds);
  }
  const resolved = resolveObjectAtSlot(binding, index, regions, camera, directDetail, slot, true);
  return resolved ? freezeObject(resolved) : null;
}

export function collectPresentedContainers(
  index: TargetIndex,
  regions: RegionView | undefined,
  camera: CameraView,
): readonly PresentedContainer[] {
  if (index.storage === 'pyramid') {
    assertPyramidAttached(index.snapshot);
  }
  const result: PresentedContainer[] = [];
  if (regions) {
    const { active, model } = regions;
    for (let i = 0; i < active.length; i++) {
      const part = active[i]!;
      const region = model.regions[part]!;
      if (region.kind !== 'primary') {
        continue;
      }
      const slot = index.slots.get(region.id);
      if (slot === undefined) {
        continue;
      }
      const container = index.snapshot.containers[slot]!;
      result.push(
        makePresentedContainer(
          container.id,
          container.parentId,
          containerState(regions, part, region),
          region.fragment,
        ),
      );
    }
  } else {
    const scratchBounds = { minU: 0, minV: 0, minZ: 0, maxU: 0, maxV: 0, maxHeightZ: 0 };
    for (let slot = 0; slot < index.containerCount; slot++) {
      const container = index.snapshot.containers[slot]!;
      const fragment = index.snapshot.fragments[index.primaryFragments[slot]!]!;
      scratchBounds.minU = fragment.u;
      scratchBounds.minV = fragment.v;
      scratchBounds.maxU = fragment.u + fragment.spanU;
      scratchBounds.maxV = fragment.v + fragment.spanV;
      if (!visibleGround(camera, scratchBounds, 0)) {
        continue;
      }
      result.push(makePresentedContainer(container.id, container.parentId, 'open', fragment));
    }
  }
  return result.length ? Object.freeze(result) : EMPTY_PRESENTED_CONTAINERS;
}

export function queryPresentedObjectsInRect(
  binding: SceneBinding,
  index: TargetIndex,
  regions: RegionView | undefined,
  camera: CameraView,
  directDetail: AssemblyDetail,
  rect: CssRect,
  previewContains: (x: number, y: number) => boolean,
): readonly PresentedObject[] {
  const left = Math.max(0, rect.x);
  const top = Math.max(0, rect.y);
  const right = Math.min(camera.widthCss, rect.x + rect.width);
  const bottom = Math.min(camera.heightCss, rect.y + rect.height);
  if (left >= right || top >= bottom) {
    return EMPTY_PRESENTED_OBJECTS;
  }
  const iso = camera.mode === 'isometric';
  const scale = iso ? camera.zoom / 2 : camera.zoom;
  const dx = ((left + right) / 2 - camera.widthCss / 2) / scale;
  const dy = ((top + bottom) / 2 - camera.heightCss / 2) / scale;
  const expectedU = iso ? dy + dx / 2 : dx;
  const expectedV = iso ? dy - dx / 2 : dy;
  const subCenterU = camera.centerU + expectedU;
  const subCenterV = camera.centerV + expectedV;
  const errU = Math.abs(subCenterU - camera.centerU - expectedU);
  const errV = Math.abs(subCenterV - camera.centerV - expectedV);
  const padCss = 1 + (iso ? errU + errV : Math.max(errU, errV)) * scale;
  const useSub =
    Number.isFinite(subCenterU) && Number.isFinite(subCenterV) && Number.isFinite(padCss);
  const queryCamera: CameraView = useSub
    ? {
        mode: camera.mode,
        centerU: subCenterU,
        centerV: subCenterV,
        zoom: camera.zoom,
        widthCss: right - left,
        heightCss: bottom - top,
      }
    : camera;
  const queryMarginCss = useSub ? padCss : 1;
  const scratch: ScreenPoint = { x: 0, y: 0 };
  const matches: PresentedObject[] = [];
  const inRectX = (anchorU: number, anchorV: number): boolean => {
    const x = projectScreenX(camera, anchorU, anchorV);
    if (x < left || x > right || x >= camera.widthCss) {
      return false;
    }
    if (!iso) {
      const y = projectPlanY(camera, anchorV);
      if (y < top || y > bottom || y >= camera.heightCss) {
        return false;
      }
    }
    return true;
  };
  const accept = (resolved: ResolvedObjectGeometry | null): void => {
    if (!resolved) {
      return;
    }
    projectPresented(camera, resolved.anchorU, resolved.anchorV, resolved.anchorZ, scratch);
    const { x, y } = scratch;
    if (
      x >= left &&
      x <= right &&
      y >= top &&
      y <= bottom &&
      x < camera.widthCss &&
      y < camera.heightCss &&
      !previewContains(x, y)
    ) {
      matches.push(freezeObject(resolved));
    }
  };
  const trySnapshotRow = (
    snapBinding: ExplicitSceneBinding | ProgressiveSceneBinding,
    snapIndex: SnapshotTargets,
    ci: number,
    row: number,
    isLandmark: boolean,
    part: number,
    representation: 'exact' | 'peak',
  ): void => {
    const origin = snapIndex.chunkOrigins[ci]!;
    const columns = (isLandmark ? snapIndex.chunkLandmarks : snapIndex.chunkNodes)[ci]!;
    const originU = origin[0];
    const originV = origin[1];
    const u = columns.u[row];
    const v = columns.v[row];
    const baseZ = columns.baseZ[row];
    const spanU = columns.spanU[row];
    const spanV = columns.spanV[row];
    const heightEnvelope = columns.heightEnvelope[row];
    check(
      originU !== undefined &&
        originV !== undefined &&
        u !== undefined &&
        v !== undefined &&
        baseZ !== undefined &&
        spanU !== undefined &&
        spanV !== undefined &&
        heightEnvelope !== undefined,
      'Interaction snapshot has detached geometry',
    );
    const anchorU = originU + (u + spanU / 2);
    const anchorV = originV + (v + spanV / 2);
    if (!inRectX(anchorU, anchorV)) {
      return;
    }
    if (iso && heightEnvelope >= 0) {
      const halfSum = (anchorU - camera.centerU) / 2 + (anchorV - camera.centerV) / 2;
      const yGround = camera.heightCss / 2 + scale * (halfSum - ISO_HEIGHT * baseZ);
      const yEnvTop =
        camera.heightCss / 2 + scale * (halfSum - ISO_HEIGHT * upper(baseZ + heightEnvelope));
      if (yGround < top || yEnvTop > bottom || yEnvTop >= camera.heightCss) {
        return;
      }
    }
    accept(
      readSnapshotObjectRow(
        snapBinding,
        snapIndex,
        regions,
        camera,
        directDetail,
        ci,
        row,
        isLandmark,
        part,
        representation,
      ),
    );
  };
  const tryRegionRank = (rank: number, part: number, representation: 'exact' | 'peak'): void => {
    if (index.storage === 'pyramid') {
      const object = index.snapshot.objects[rank]!;
      const anchorU = object.u + object.spanU / 2;
      const anchorV = object.v + object.spanV / 2;
      if (!inRectX(anchorU, anchorV)) {
        return;
      }
      const anchorZ = iso ? object.height : 0;
      projectPresented(camera, anchorU, anchorV, anchorZ, scratch);
      const { x, y } = scratch;
      if (
        x >= left &&
        x <= right &&
        y >= top &&
        y <= bottom &&
        x < camera.widthCss &&
        y < camera.heightCss &&
        !previewContains(x, y)
      ) {
        matches.push(
          Object.freeze({
            kind: object.landmarkKind === undefined ? 'node' : 'landmark',
            id: object.id,
            containerId: object.containerId,
            representation,
            bounds: Object.freeze({
              minU: object.u,
              minV: object.v,
              minZ: 0,
              maxU: object.u + object.spanU,
              maxV: object.v + object.spanV,
              maxHeightZ: object.heightEnvelope,
            }),
            anchor: Object.freeze({ u: anchorU, v: anchorV, z: anchorZ }),
          }),
        );
      }
      return;
    }
    if (binding.kind !== 'explicit' && binding.kind !== 'graph') {
      return;
    }
    const slot = index.containerCount + rank;
    assertSlotAttached(index, slot);
    trySnapshotRow(
      binding,
      index,
      index.entityChunks[rank]!,
      index.entityRows[rank]!,
      rank >= index.nodeCount,
      part,
      representation,
    );
  };

  if (regions) {
    if (index.storage === 'snapshot' && index.peak) {
      accept(
        resolveObjectAtSlot(
          binding,
          index,
          regions,
          camera,
          directDetail,
          index.containerCount,
          false,
        ),
      );
    } else {
      if (index.storage === 'pyramid') {
        assertPyramidAttached(index.snapshot);
      }
      const { active, model, level } = regions;
      for (let i = 0; i < active.length; i++) {
        const part = active[i]!;
        const region = model.regions[part]!;
        if (!intersects(queryCamera, region.bounds, queryMarginCss)) {
          continue;
        }
        const partLevel = level[part]!;
        if (partLevel === SUMMARY) {
          const rank = region.peak?.rank;
          if (rank !== undefined && regions.ownerAt(rank) === part) {
            tryRegionRank(rank, part, 'peak');
          }
        } else if (partLevel === COARSE || partLevel === FULL) {
          const rows = region.rows;
          for (let j = 0; j < rows.length; j++) {
            const rank = rows[j]!;
            if (regions.ownerAt(rank) === part) {
              tryRegionRank(rank, part, 'exact');
            }
          }
        }
      }
    }
  } else if (binding.kind === 'explicit' && index.storage === 'snapshot') {
    const queryChunks: number[] = [];
    queryFrustumChunks(binding.index, queryCamera, { out: queryChunks, marginCss: queryMarginCss });
    for (let i = 0; i < queryChunks.length; i++) {
      const ci = queryChunks[i]!;
      assertChunkAttached(index, ci);
      const chunk = index.snapshot.chunks[ci]!;
      for (let row = 0, n = typedArrayLength(chunk.nodes.entityIndex); row < n; row++) {
        trySnapshotRow(binding, index, ci, row, false, -1, 'exact');
      }
      for (let row = 0, n = typedArrayLength(chunk.landmarks.entityIndex); row < n; row++) {
        trySnapshotRow(binding, index, ci, row, true, -1, 'exact');
      }
    }
  }
  if (!matches.length) {
    return EMPTY_PRESENTED_OBJECTS;
  }
  matches.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return Object.freeze(matches);
}
