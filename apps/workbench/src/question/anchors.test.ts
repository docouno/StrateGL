import {
  createViewportCamera,
  type PickResult,
  type PresentedContainer,
  type PresentedObject,
  type PresentedTarget,
} from 'strategl';
import { expect, it, vi } from 'vitest';
import {
  containerBadgeAnchor,
  exactObjectAnchor,
  objectsInBox,
  projectionError,
  type Area,
  type Frame,
} from './anchors.js';

const camera = createViewportCamera({
  mode: 'plan',
  centerU: 10,
  centerV: 10,
  widthCss: 1000,
  heightCss: 700,
  zoom: 20,
});

function viewport(cam = camera): Area {
  return { left: 0, top: 0, right: cam.widthCss, bottom: cam.heightCss };
}

function nodeHit(id: string): PickResult {
  return {
    kind: 'node',
    id,
    storage: 'snapshot',
    fragmentIndex: 0,
    fragmentId: 'p:orders',
    containerId: 'orders',
    address: null,
    geometryRevision: 1,
    worldPoint: { u: 0, v: 0, z: 0 },
  };
}

function presentedNode(
  id: string,
  u: number,
  v: number,
  z: number,
  representation: 'exact' | 'peak' = 'exact',
): PresentedObject {
  return {
    kind: 'node',
    id,
    containerId: 'orders',
    representation,
    anchor: { u, v, z },
    bounds: { minU: u - 0.5, minV: v - 0.5, maxU: u + 0.5, maxV: v + 0.5, minZ: 0, maxHeightZ: 1 },
  };
}

function makeFrame(
  targets: Record<string, PresentedTarget>,
  pickPresented: Frame['engine']['pickPresented'],
  cam = camera,
): Frame {
  const objects = Object.values(targets).filter(
    (t): t is PresentedObject => t.kind !== 'container',
  );
  const containers = Object.values(targets).filter(
    (t): t is PresentedContainer => t.kind === 'container',
  );
  return {
    id: 7,
    camera: cam,
    engine: {
      pickPresented,
      getPresentedTarget: (_frameId, id) => targets[id] ?? null,
      getPresentedContainers: () => containers,
      queryPresentedObjects: () => objects,
    },
  };
}

it('resolves exact object anchors using the presented physical roof and rejects peaks and containers', () => {
  const iso = createViewportCamera({
    mode: 'isometric',
    centerU: 5,
    centerV: 5,
    widthCss: 1200,
    heightCss: 800,
    zoom: 24,
  });
  const exact = presentedNode('requests', 5.5, 5.5, 0.36, 'exact');
  const peak = presentedNode('order-64', 7.5, 5.5, 3.98, 'peak');
  const container: PresentedContainer = {
    kind: 'container',
    id: 'orders',
    parentId: 'campus',
    state: 'summary',
    anchor: { u: 5, v: 5, z: 0 },
    bounds: { minU: 0, minV: 0, maxU: 10, maxV: 10, minZ: 0, maxHeightZ: 4 },
  };
  const pickPresented = vi.fn(() => nodeHit('requests'));
  const frame = makeFrame(
    { requests: exact, 'order-64': peak, orders: container },
    pickPresented,
    iso,
  );

  const expected = iso.project(5.5, 5.5, 0.36, { x: 0, y: 0 });
  expect(exactObjectAnchor(frame, 'requests')).toEqual(expected);
  expect(pickPresented).toHaveBeenCalledExactlyOnceWith(7, expected.x, expected.y);
  expect(exactObjectAnchor(frame, 'order-64')).toBeNull();
  expect(exactObjectAnchor(frame, 'orders')).toBeNull();
  expect(exactObjectAnchor(frame, 'missing')).toBeNull();

  // Occlusion by another entity must return null rather than substituting a neighbor.
  pickPresented.mockReturnValue(nodeHit('other'));
  expect(exactObjectAnchor(frame, 'requests')).toBeNull();
});

it('projects container badge anchors inside the visible area only', () => {
  const container: PresentedContainer = {
    kind: 'container',
    id: 'warehouse',
    parentId: 'campus',
    state: 'summary',
    anchor: { u: 12, v: 9, z: 0 },
    bounds: { minU: 8, minV: 5, maxU: 16, maxV: 13, minZ: 0, maxHeightZ: 4 },
  };
  const frame = makeFrame(
    { warehouse: container },
    vi.fn(() => null),
  );
  const projected = camera.project(12, 9, 0, { x: 0, y: 0 });
  expect(containerBadgeAnchor(frame, container, viewport())).toEqual(projected);
  expect(
    containerBadgeAnchor(frame, container, {
      left: 0,
      top: 0,
      right: projected.x - 1,
      bottom: 700,
    }),
  ).toBeNull();
});

it('queries exact presented objects inside a box, excludes peaks and occluded hits, and handles pan roundoff', () => {
  const aNode = presentedNode('delivery', 8, 10, 0, 'exact');
  const bNode = presentedNode('requests', 12, 10, 0, 'exact');
  const peakNode = presentedNode('order-64', 10, 10, 0, 'peak');
  const pA = camera.project(8, 10, 0, { x: 0, y: 0 });
  const pB = camera.project(12, 10, 0, { x: 0, y: 0 });
  const pickPresented = vi.fn((_frameId: number, x: number) =>
    Math.abs(x - pA.x) < 1 ? nodeHit('delivery') : nodeHit('requests'),
  );
  const frame = makeFrame(
    { delivery: aNode, requests: bNode, 'order-64': peakNode },
    pickPresented,
  );
  const area = viewport();

  // Degenerate or NaN boxes must return [] without picking.
  expect(objectsInBox(frame, pA, pB, area)).toEqual([]);
  expect(objectsInBox(frame, { x: Number.NaN, y: 0 }, pB, area)).toEqual([]);
  expect(pickPresented).not.toHaveBeenCalled();

  const topLeft = { x: pA.x, y: pA.y - 4 };
  const bottomRight = { x: pB.x, y: pB.y + 4 };
  expect(objectsInBox(frame, topLeft, bottomRight, area)).toEqual(['delivery', 'requests']);
  expect(objectsInBox(frame, bottomRight, topLeft, area)).toEqual(['delivery', 'requests']);

  // Clipped visible area excludes out-of-area anchors before picking.
  const clipped: Area = {
    left: pB.x - 1,
    top: 0,
    right: camera.widthCss,
    bottom: camera.heightCss,
  };
  pickPresented.mockClear();
  expect(objectsInBox(frame, topLeft, bottomRight, clipped)).toEqual(['requests']);
  expect(pickPresented).toHaveBeenCalledTimes(1);

  // Verify projectionError padding is passed to queryPresentedObjects and accepts a closed-edge
  // anchor within projectionError(camera, 128) while rejecting one beyond projectionError(camera, 256),
  // without redundantly calling getPresentedTarget per candidate.
  const err = projectionError(camera, 256);
  const nearEdgeU = 8 - projectionError(camera, 128) / camera.zoom;
  const farEdgeU = 8 - (err * 2) / camera.zoom;
  const nearNode = presentedNode('near-edge', nearEdgeU, 10, 0, 'exact');
  const farNode = presentedNode('far-edge', farEdgeU, 10, 0, 'exact');
  const getTargetSpy = vi.fn(() => null);
  const querySpy = vi.fn(() => [farNode, nearNode]);
  const pickEdge = vi.fn((_frameId: number, x: number) =>
    Math.abs(x - camera.project(nearEdgeU, 10, 0, { x: 0, y: 0 }).x) < 0.001
      ? nodeHit('near-edge')
      : nodeHit('far-edge'),
  );
  const edgeFrame: Frame = {
    id: 7,
    camera,
    engine: {
      pickPresented: pickEdge,
      getPresentedTarget: getTargetSpy,
      getPresentedContainers: () => [],
      queryPresentedObjects: querySpy,
    },
  };
  expect(objectsInBox(edgeFrame, topLeft, bottomRight, area)).toEqual(['near-edge']);
  expect(getTargetSpy).not.toHaveBeenCalled();
  expect(querySpy).toHaveBeenCalledWith(7, {
    x: topLeft.x - err,
    y: topLeft.y - err,
    width: bottomRight.x - topLeft.x + 2 * err,
    height: bottomRight.y - topLeft.y + 2 * err,
  });

  // If pickPresented resolves a different owner, the target is excluded.
  pickPresented.mockReturnValue(nodeHit('requests'));
  expect(objectsInBox(frame, topLeft, bottomRight, area)).toEqual(['requests']);
});
