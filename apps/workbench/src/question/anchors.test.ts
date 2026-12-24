import {
  compileWorldPack,
  createViewportCamera,
  Prisms,
  type PickResult,
  type ScreenPoint,
} from 'strategl';
import { buildFlatScene, packScene } from 'strategl/layout';
import { expect, it, vi } from 'vitest';
import { preparePreset } from '../scenes.js';
import { prepareAnchors, type Frame } from './anchors.js';

const world = compileWorldPack(Prisms);
const camera = createViewportCamera({
  mode: 'plan',
  centerU: 7.5,
  centerV: 15,
  widthCss: 1000,
  heightCss: 700,
  zoom: 20,
});

function hit(id: string): PickResult {
  return {
    kind: 'node',
    id,
    storage: 'snapshot',
    fragmentIndex: 0,
    fragmentId: 'f',
    containerId: 'r',
    address: null,
    geometryRevision: 1,
    worldPoint: { u: 0, v: 0, z: 0 },
  };
}

it('uses the physical roof shared by both prism details, including height below the envelope', () => {
  const { placed, anchors } = preparePreset('shared-corridors');
  const iso = createViewportCamera({ mode: 'isometric', widthCss: 1200, heightCss: 800, zoom: 16 });
  for (const node of placed.nodes) {
    const p = placed.placements.find((row) => row.entityId === node.id)!;
    const footprint = node.footprint!;
    const heights = (['coarse', 'full'] as const).map((detail) => {
      const { silhouette } = world.resolve({
        source: { type: 'node', footprint, heightEnvelope: p.heightEnvelope },
        ...(node.attributes && { attributes: node.attributes }),
        view: { mode: 'isometric' },
        detail,
      });
      if (silhouette.type !== 'boxes') {
        throw new Error('Expected physical boxes');
      }
      return Math.max(...silhouette.boxes.map((box) => box.max[2]));
    });
    expect(heights[0]).toBe(heights[1]);
    expect(heights[0]).toBeLessThan(p.heightEnvelope);
    const expected = iso.project(
      p.u + footprint[0] / 2,
      p.v + footprint[1] / 2,
      p.baseZ + heights[0]!,
      { x: 0, y: 0 },
    );
    const pickPresented = vi.fn(() => hit(node.id));
    expect(anchors!.exact({ camera: iso, engine: { pickPresented }, id: 8 }, node.id)).toEqual(
      expected,
    );
    expect(pickPresented).toHaveBeenCalledExactlyOnceWith(8, expected.x, expected.y);
  }
});

it('includes exact boundary centers in either direction and rejects a different owner', () => {
  const { anchors } = preparePreset('shared-corridors');
  const project = (u: number, v: number) => camera.project(u, v, 0, { x: 0, y: 0 });
  const hall = project(4, 26),
    depot = project(7, 26);
  const a = { x: hall.x, y: hall.y - 4 },
    b = depot;
  const pickPresented = vi.fn((_frame: number, x: number) => hit(x === hall.x ? 'hall' : 'depot'));
  const f: Frame = { engine: { pickPresented }, id: 4, camera };
  expect(anchors!.inBox(f, hall, depot)).toEqual([]);
  expect(anchors!.inBox(f, project(3, 25), project(3.9, 25.9))).toEqual([]);
  expect(pickPresented).not.toHaveBeenCalled();
  expect(anchors!.inBox(f, a, b)).toEqual(['depot', 'hall']);
  expect(anchors!.inBox(f, b, a)).toEqual(['depot', 'hall']);
  pickPresented.mockImplementation(() => hit('depot'));
  expect(anchors!.inBox(f, b, a)).toEqual(['depot']);
  expect(anchors!.exact(f, 'hall')).toBeNull();
});

it.each([1, 3, 4])('includes an edge center after panning (event count %i)', (steps) => {
  const { anchors } = preparePreset('shared-corridors');
  const view = createViewportCamera({
    mode: 'plan',
    centerU: 7.5,
    centerV: 15,
    widthCss: 1280,
    heightCss: 720,
    zoom: 22.4,
  });
  for (let i = 0; i < steps; i++) {
    view.panBy(0, 94 / steps);
  }
  const pickPresented = vi.fn(() => hit('court'));
  const frame = { engine: { pickPresented }, id: 2, camera: view };
  const point = view.project(5, 10, 0, { x: 0, y: 0 });
  const corner = { x: 584, y: 342 };
  for (const sign of [-1, 1]) {
    const far = { x: corner.x + sign * 20, y: corner.y + sign * 20 };
    expect(anchors!.inBox(frame, corner, far)).toEqual(['court']);
    expect(anchors!.inBox(frame, far, corner)).toEqual(['court']);
    expect(pickPresented).toHaveBeenLastCalledWith(2, point.x, point.y);
    const outside = { ...corner, y: corner.y + sign * 1e-9 };
    expect(anchors!.inBox(frame, outside, far)).toEqual([]);
  }
  expect(pickPresented).toHaveBeenCalledTimes(4);
});

for (const mode of ['plan', 'isometric'] as const) {
  it('keeps the same local box as unrelated ' + mode + ' data grows', () => {
    for (const nodeCount of [100, 10000]) {
      const scene = buildFlatScene({ nodeCount, seed: 0 });
      const snapshot = packScene(scene);
      const resolve = vi.fn(() => world);
      const anchors = prepareAnchors(scene, snapshot, resolve);
      const view = createViewportCamera({
        centerU: 6.5,
        centerV: 1.5,
        widthCss: 384,
        heightCss: 144,
        mode,
        zoom: mode === 'plan' ? 32 : 64,
      });
      const points = new Map<string, ScreenPoint>();
      for (const node of scene.nodes.slice(1, 3)) {
        const frame = { engine: { pickPresented: () => hit(node.id) }, camera: view, id: 1 };
        points.set(node.id, anchors.exact(frame, node.id)!);
      }
      const pickPresented = vi.fn((_id: number, x: number, y: number) => {
        for (const [id, p] of points) {
          if (p.x === x && p.y === y) {
            return hit(id);
          }
        }
        return null;
      });
      const f = { id: 1, camera: view, engine: { pickPresented } };
      const a = { x: 187, y: 10 },
        b = { x: 357, y: 78 };
      expect(anchors.inBox(f, a, b)).toEqual(['node-1', 'node-2']);
      expect(pickPresented).toHaveBeenCalledTimes(2);
      expect(resolve).toHaveBeenCalledTimes(mode === 'plan' ? 0 : 12);
      expect(anchors.inBox(f, b, a)).toEqual(['node-1', 'node-2']);
      expect(resolve).toHaveBeenCalledTimes(mode === 'plan' ? 0 : 12);
    }
  });
}
