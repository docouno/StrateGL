import { expect, test } from 'vitest';
import {
  createInteractionController,
  createInteractionControllerWithLifetime,
  type HighlightTarget,
} from '../src/interaction/controller.js';
import { getControllerTargetIndex, type TargetIndex } from '../src/interaction/target-index.js';
import {
  buildSpatialIndex,
  layoutGraph,
  openSnapshot,
  packScene,
  type SceneSnapshot,
} from '../src/layout.js';
import { COARSE, FULL } from '../src/layout/detail.js';
import { createPlacement } from '../src/layout/placement.js';
import { createPlacementGeometry } from '../src/layout/placement-geometry.js';
import { validateSceneSnapshot } from '../src/layout/validate-snapshot.js';
import type { RenderBackend, RenderChunk, RenderOverlay } from '../src/render/backend.js';
import { SEGMENT_STRIDE } from '../src/render/descriptors.js';
import { createHighlights } from '../src/runtime/highlights.js';
import type { CameraView } from '../src/viewport/camera.js';
import { queryFrustumChunks } from '../src/viewport/frustum.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';

const world = compileWorldPack(Prisms);
const portTop = () => 0.5;

function grid(count: number) {
  return layoutGraph(
    {
      containers: [{ id: 'root', parentId: null }],
      nodes: Array.from({ length: count }, (_, rank) => ({
        id: 'n' + rank,
        containerId: 'root',
        ports: Array.from({ length: rank < 2 ? rank + 1 : 0 }, (_, i) => ({
          id: 'port' + i,
          side: 'uMin' as const,
          u: 0,
          v: 0.5,
          z: portTop(),
        })),
      })),
      landmarks: [],
      edges: [],
    },
    { minFreeSlots: 300, origin: { u: 2 ** 40, v: -(2 ** 40) } },
  );
}

function record(snapshot: SceneSnapshot, lod = false, editable = true, index?: TargetIndex) {
  const chunks = new Map<string, RenderChunk>();
  const overlays = new Map<string, RenderOverlay>();
  const writes: string[] = [];
  const calls = { created: 0, released: 0, uploads: 0 };
  const backend: Pick<RenderBackend, 'setChunk' | 'setOverlay'> = {
    setChunk(id, chunk) {
      if (chunk) {
        chunks.set(id, chunk);
        calls.created++;
      } else {
        expect(chunks.delete(id)).toBe(true);
        overlays.delete(id);
        calls.released++;
      }
    },
    setOverlay(id, overlay) {
      expect(chunks.has(id)).toBe(true);
      overlays.set(id, overlay!);
      writes.push(id);
      calls.uploads++;
    },
  };
  const highlights = createHighlights(backend, snapshot, world, 'page/', { lod, editable, index });
  return { highlights, calls, chunks, overlays, backend, writes };
}

test.each([100, 10_000, 100_000])(
  'limits direct field hover to visible perimeter pieces with %i objects',
  { timeout: 30_000 },
  (count) => {
    const source = packScene(grid(count));
    const { u, v } = source.origin;
    const index = buildSpatialIndex(source);
    const controller = createInteractionController({ snapshot: source, defaultHover: 'root' });
    const [field] = controller.getHighlights();
    const reads = { chunks: 0, ground: 0 };
    const snapshot = {
      ...source,
      chunks: new Proxy(
        source.chunks.map((chunk) => ({
          ...chunk,
          get ground() {
            reads.ground++;
            return chunk.ground;
          },
        })),
        {
          get(rows, key): unknown {
            if (typeof key === 'string' && key !== 'length') {
              reads.chunks++;
            }
            return Reflect.get(rows, key);
          },
        },
      ),
    };
    const { highlights, chunks, overlays, calls } = record(snapshot);

    function show(centerU: number, centerV: number, highlighted = true) {
      const camera: CameraView = {
        centerU: u + centerU,
        centerV: v + centerV,
        widthCss: 128,
        heightCss: 128,
        mode: 'plan',
        zoom: 64,
      };
      const visible = queryFrustumChunks(index, camera, { marginCss: 12 });
      highlights.prepareDirect(visible, camera, 12, portTop);
      const pages: string[] = [];
      highlights.appendChunks(visible, 'plan', 'full', pages, 0);
      expect(chunks.size).toBe(pages.length);
      expect(reads.chunks).toBe(highlighted ? visible.length : 0);
      expect(reads.ground).toBe(highlighted ? visible.length : 0);
      reads.chunks = reads.ground = 0;
      return pages.map((page) => overlays.get(page)!.polylines[0]!);
    }

    expect(reads).toEqual({ chunks: 0, ground: 0 });
    for (let visit = 0; visit < 2; visit++) {
      highlights.apply([field!]);
      expect(reads).toEqual({ chunks: 0, ground: 0 });
      const before = calls.uploads;
      expect(show(8, 8)).toEqual([]);
      expect(show(0, 8)).toHaveLength(1);
      // The AA margin keeps this stroke alive just outside the viewport.
      expect(show(1.1, 8)).toHaveLength(1);
      expect(calls.uploads - before).toBe(1);
      expect(show(2, 8)).toEqual([]);
      expect(show(0, 8)).toHaveLength(1);
      const adjacent = show(0, 16);
      expect(adjacent).toHaveLength(2);
      expect(adjacent[0]!.segments).toHaveLength(SEGMENT_STRIDE);
      expect(adjacent[0]!.segments[13]).toBe(adjacent[1]!.segments[14]);
      expect(adjacent[0]!.width).toBe(1.5);
      expect(calls.uploads - before).toBe(3);
      expect(show(0, 24)).toHaveLength(1);
      expect(calls.uploads - before).toBe(3);
      highlights.apply(['root']);
      expect(reads).toEqual({ chunks: 0, ground: 0 });
      expect(show(0, 8, false)).toEqual([]);
      expect(chunks.size).toBe(0);
      expect(calls.created).toBe(calls.released);
    }

    highlights.apply([{ ...field!, roles: ['selected', 'hovered', 'focused'] }]);
    const { spanU, spanV } = source.fragments[0]!;
    const [near] = show(0, 0);
    expect(near!.segments).toHaveLength(2 * SEGMENT_STRIDE);
    expect(near!.segments[12]).toBe(0);
    expect(near!.segments[SEGMENT_STRIDE + 12]).toBe(2 * spanU + spanV);
    const [far] = show(spanU, spanV);
    expect(far!.segments).toHaveLength(2 * SEGMENT_STRIDE);
    expect(far!.segments[12]).toBe(spanU);
    expect(far!.segments[SEGMENT_STRIDE + 12]).toBe(spanU + spanV);
    for (let centerV = 8; centerV < spanV; centerV += 16) {
      const [stroke] = show(0, centerV);
      expect(stroke!.dash).toBeDefined();
      // The final viewport can include the bottom edge before the left edge.
      const { segments } = stroke!;
      expect(segments[segments.length - SEGMENT_STRIDE + 12]).toBe(2 * spanU + spanV);
      expect(chunks.size).toBe(1);
    }
    highlights.dispose();
    expect(chunks.size).toBe(0);

    // Negative control. Eagerly enumerating a field would fail the read bound
    // even if a later append happened to draw only one page.
    const eager = record(snapshot, false, false);
    reads.chunks = 0;
    eager.highlights.apply([field!]);
    expect(reads.chunks).toBeGreaterThanOrEqual(source.chunks.length);
    eager.highlights.dispose();
  },
);

test('materializes visible selected rows on pan with current role, debug and attributes', () => {
  const snapshot = packScene(grid(100));
  const spatial = buildSpatialIndex(snapshot);
  const occupied = snapshot.chunks.filter((chunk) => chunk.nodes.entityIndex.length > 0);
  const first = occupied[0]!;
  const other = occupied[1]!;
  const selected = [first, other].map((chunk) => snapshot.nodes[chunk.nodes.entityIndex[0]!]!.id);
  const controller = createInteractionController({ snapshot, defaultSelection: selected });
  const { highlights, calls, chunks, overlays } = record(snapshot);
  function show(chunk: typeof first) {
    const camera: CameraView = {
      centerU: chunk.origin[0]! + chunk.nodes.u[0]! + 0.5,
      centerV: chunk.origin[1]! + chunk.nodes.v[0]! + 0.5,
      widthCss: 128,
      heightCss: 128,
      mode: 'isometric',
      zoom: 256,
    };
    const visible = queryFrustumChunks(spatial, camera);
    expect(visible).toEqual([snapshot.chunks.indexOf(chunk)]);
    highlights.prepareDirect(visible, camera, 0, portTop);
    const pages: string[] = [];
    highlights.appendChunks([visible[0]!], camera.mode, 'full', pages, 0);
    return pages.map((id) => overlays.get(id)!.polylines[0]!);
  }
  highlights.sync(controller.getHighlights());
  expect(calls.created).toBe(0);
  const [before] = show(first);
  expect(show(first)).toEqual([before]);
  expect(calls.uploads).toBe(3);
  expect(show(other)).toHaveLength(1);
  expect(calls).toEqual({ created: 6, released: 3, uploads: 6 });
  highlights.setDebug({ footprint: true });
  controller.setFocus(selected[0]!);
  highlights.sync(controller.getHighlights());
  openSnapshot(snapshot).patchAttribute(selected[0]!, 'metric', 1);
  highlights.patch(selected[0]!);
  expect(calls.uploads).toBe(8);
  const [debug, focus] = show(first);
  expect(chunks.size).toBe(5);
  expect(debug!.dash).toBeUndefined();
  expect(focus!.dash).toBeDefined();
  // The taller patched prism projects farther along the negative u axis.
  const minU = (segments: Float64Array) =>
    Math.min(...segments.filter((_, i) => i % SEGMENT_STRIDE === 0));
  expect(minU(focus!.segments)).toBeLessThan(minU(before!.segments));
  expect(calls).toEqual({ created: 13, released: 8, uploads: 13 });
  highlights.apply(selected);
  expect(chunks.size).toBe(0);
  expect(show(first)).toEqual([]);
  expect(calls.created).toBe(calls.released);
  highlights.dispose();
});

test('admits a new selection in a live chunk only within its own stroke margin', () => {
  const snapshot = packScene(grid(100));
  const chunk = snapshot.chunks[0]!;
  const [first, second] = [...chunk.nodes.entityIndex].map((rank) => snapshot.nodes[rank]!.id);
  const controller = createInteractionController({ snapshot, defaultSelection: [first!] });
  const { calls, highlights, chunks } = record(snapshot);
  const camera: CameraView = {
    mode: 'plan',
    centerU: chunk.origin[0]! + chunk.nodes.u[0]! + 0.5,
    centerV: chunk.origin[1]! + chunk.nodes.v[0]! + 0.5,
    widthCss: 64,
    heightCss: 64,
    zoom: 64,
  };
  highlights.sync(controller.getHighlights());
  highlights.prepareDirect([0], camera, 1, portTop);
  const before = calls.uploads;
  expect(before).toBeGreaterThan(0);
  controller.select(second!, 'add');
  highlights.sync(controller.getHighlights());
  highlights.prepareDirect([0], camera, 1, portTop);
  expect(calls.uploads).toBe(before);
  const outside: CameraView = {
    ...camera,
    centerU: chunk.origin[0]! + chunk.nodes.u[1]! + 1.5 + 1 / 64,
    centerV: chunk.origin[1]! + chunk.nodes.v[1]! + 0.5,
  };
  highlights.prepareDirect([0], outside, 0, portTop);
  expect(chunks.size).toBe(0);
  highlights.prepareDirect([0], outside, 2, portTop);
  expect(chunks.size).toBeGreaterThan(0);
  highlights.dispose();
});

test('bounds adaptive object and debug pages by the current view across a large selection', () => {
  const snapshot = packScene(grid(100));
  const controller = createInteractionController({
    snapshot,
    defaultSelection: snapshot.nodes.map(({ id }) => id),
  });
  const { highlights, calls, chunks } = record(snapshot, true);
  highlights.setDebug({ footprint: true });
  highlights.sync(controller.getHighlights());
  function show(rank?: number) {
    const view = {
      targets: {
        slots: rank === undefined ? [] : [rank + 1],
        unsupported: false,
        visible: () => true,
        parent: () => -1,
      },
      detailAt: () => 'full' as const,
      ownerAt: () => 0,
      level: Uint8Array.of(FULL),
    };
    const ids: string[] = [];
    for (const layer of ['mandatory', 'hover', 'debug'] as const) {
      highlights.appendLod(view, 'isometric', () => [], layer, ids, ids.length);
    }
    return ids;
  }
  for (const rank of snapshot.nodes.keys()) {
    const ids = show(rank);
    expect(ids).toHaveLength(2);
    expect(show(rank)).toEqual(ids);
    expect(chunks.size).toBe(3);
    expect(calls.uploads).toBe((rank + 1) * 3);
  }
  expect(show()).toEqual([]);
  expect(calls.created).toBe(calls.released);
  highlights.dispose();
});

test.each(['hover', 'target'] as const)(
  'retires unvisited and over-budget adaptive %s pages',
  (layer) => {
    const snapshot = packScene(grid(100));
    const controller = createInteractionController({ snapshot });
    const { highlights, calls, chunks } = record(
      snapshot,
      true,
      true,
      getControllerTargetIndex(controller)!,
    );
    const pieces = snapshot.chunks.map(({ origin }) => ({
      originU: origin[0]!,
      originV: origin[1]!,
      perimeter: new Float64Array(SEGMENT_STRIDE),
    }));
    const view = {
      targets: { slots: [0], unsupported: false, visible: () => true, parent: () => -1 },
      detailAt: () => undefined,
      ownerAt: () => -1,
      level: new Uint8Array(),
    };
    function show(from: number, budget = 2) {
      const visible = () => pieces.slice(from, from + 2);
      const ids: string[] = [];
      highlights.appendLod(view, 'plan', visible, 'mandatory', ids, 0);
      highlights.appendLod(view, 'plan', visible, layer, ids, ids.length, budget);
      expect([...chunks.keys()]).toEqual(ids);
      return ids;
    }
    if (layer === 'hover') {
      controller.setHover('root');
      highlights.sync(controller.getHighlights());
    } else {
      highlights.syncTargetHighlights(['root']);
    }
    const first = show(0);
    expect(first).toHaveLength(2);
    expect(show(1)[0]).toBe(first[1]);
    expect(calls.uploads).toBe(3);
    expect(show(2, 1)).toEqual([]);
    expect(show(1)).toHaveLength(2);
    expect(show(1, 0)).toEqual([]);
    controller.select('root');
    highlights.sync(controller.getHighlights());
    expect(show(2, 0)).toHaveLength(2);
    expect(show(pieces.length)).toEqual([]);
    expect(calls.created).toBe(calls.released);
    highlights.dispose();
  },
);

test('stops materializing selected rows on reentrant disposal', () => {
  const snapshot = packScene(grid(100));
  const first = snapshot.chunks[0]!;
  const selected = [...first.nodes.entityIndex].map((rank) => snapshot.nodes[rank]!.id);
  const controller = createInteractionController({ snapshot, defaultSelection: selected });
  const { calls, highlights } = record(snapshot);
  highlights.sync(controller.getHighlights());
  const node = snapshot.nodes[first.nodes.entityIndex[0]!]!;
  const attributes = node.attributes;
  Object.defineProperty(node, 'attributes', {
    get() {
      highlights.dispose();
      return attributes;
    },
  });
  highlights.prepareDirect(
    [0],
    {
      mode: 'plan',
      centerU: first.origin[0]! + first.nodes.u[0]! + 0.5,
      centerV: first.origin[1]! + first.nodes.v[0]! + 0.5,
      widthCss: 128,
      heightCss: 128,
      zoom: 64,
    },
    0,
    portTop,
  );
  expect(calls.created).toBe(0);
});

test('rejects detached visible ground even after caching the perimeter', () => {
  const snapshot = packScene(grid(100));
  const controller = createInteractionController({ snapshot, defaultHover: 'root' });
  const { calls, highlights } = record(snapshot);
  const camera: CameraView = {
    centerU: snapshot.origin.u,
    centerV: snapshot.origin.v + 8,
    widthCss: 128,
    heightCss: 128,
    mode: 'plan',
    zoom: 64,
  };
  highlights.sync(controller.getHighlights());
  highlights.prepareDirect([0], camera, 0, portTop);
  expect(calls.created).toBe(1);
  const buffer = snapshot.chunks[0]!.ground.fragmentIndex.buffer;
  structuredClone(buffer, { transfer: [buffer] });
  expect(() => highlights.prepareDirect([0], camera, 0, portTop)).toThrow('Invalid or detached');
  highlights.dispose();
  expect(calls.released).toBe(1);
});

test.each(['selected', 'target'] as const)(
  'retires every affected %s contour after a failed upload or reentrant disposal',
  (layer) => {
    const snapshot = packScene(grid(100));
    const controller = createInteractionController({ snapshot });
    const { backend, calls, chunks, highlights, overlays } = record(
      snapshot,
      false,
      true,
      getControllerTargetIndex(controller)!,
    );
    const camera: CameraView = {
      centerU: snapshot.origin.u,
      centerV: snapshot.origin.v + 16,
      widthCss: 128,
      heightCss: 128,
      mode: 'isometric',
      zoom: 64,
    };
    const visible = queryFrustumChunks(buildSpatialIndex(snapshot), camera);
    const upload = backend.setOverlay.bind(backend);
    backend.setOverlay = (id, overlay) => {
      if (calls.uploads === 1) {
        throw new Error('Second upload failed');
      }
      upload(id, overlay);
    };
    if (layer === 'selected') {
      controller.select('root');
      highlights.sync(controller.getHighlights());
    } else {
      highlights.syncTargetHighlights(['root']);
    }
    expect(() => highlights.prepareDirect(visible, camera, 0, portTop)).toThrow(
      'Second upload failed',
    );
    expect(chunks.size).toBe(0);
    backend.setOverlay = upload;
    highlights.prepareDirect(visible, camera, 0, portTop);
    expect(chunks.size).toBe(2);
    expect([...overlays.keys()]).toEqual([...chunks.keys()]);
    highlights.prepareDirect([], camera, 0, portTop);
    backend.setOverlay = (id, overlay) => {
      upload(id, overlay);
      highlights.dispose();
    };
    highlights.prepareDirect(visible, camera, 0, portTop);
    expect(calls.uploads).toBe(4);
    expect(calls.created).toBe(calls.released);
    expect(chunks.size).toBe(0);
  },
);

function draw(snapshot: SceneSnapshot, targets: readonly HighlightTarget[], lod: boolean) {
  const { highlights, chunks, overlays, writes } = record(snapshot, lod);
  highlights.setDebug({ footprint: true, ports: true });
  highlights.sync(targets);
  function strokes() {
    const result: string[] = [];
    for (const [mode, detail] of [
      ['plan', 'full'],
      ['isometric', 'full'],
      ['isometric', 'coarse'],
    ] as const) {
      const ids: string[] = [];
      if (lod) {
        const view = {
          detailAt: () => detail,
          ownerAt: () => 0,
          level: Uint8Array.of(detail === 'full' ? FULL : COARSE),
          targets: {
            visible: () => true,
            slots: snapshot.nodes.map((_, i) => i + 1),
            unsupported: false,
            parent: () => -1,
          },
        };
        for (const layer of ['mandatory', 'hover', 'debug'] as const) {
          highlights.appendLod(view, mode, () => [], layer, ids, ids.length);
        }
      } else {
        highlights.prepareDirect(
          [...snapshot.chunks.keys()],
          {
            mode,
            centerU: snapshot.origin.u + 20,
            centerV: snapshot.origin.v + 20,
            widthCss: 100,
            heightCss: 100,
            zoom: 1,
          },
          0,
          portTop,
        );
        highlights.appendChunks([...snapshot.chunks.keys()], mode, detail, ids, 0);
      }
      for (const id of ids) {
        const { originU, originV } = chunks.get(id)!;
        for (const { segments, ...style } of overlays.get(id)!.polylines) {
          for (let i = 0; i < segments.length; i += SEGMENT_STRIDE) {
            result.push(
              JSON.stringify([
                mode,
                detail,
                originU,
                originV,
                style,
                ...segments.subarray(i, i + SEGMENT_STRIDE),
              ]),
            );
          }
        }
      }
    }
    return result.sort();
  }
  return { highlights, strokes, chunks, writes, overlays };
}

test.each([
  { lod: false, focused: false },
  { lod: false, focused: true },
  { lod: true, focused: true },
])(
  'matches fresh selection, focus and debug contours after row shifts and undo (lod=$lod, focused=$focused)',
  ({ lod, focused }) => {
    const layout = grid(100);
    const validated = validateSceneSnapshot(packScene(layout), {
      collectTargets: true,
      buildRouting: true,
      captureAttributes: true,
    });
    const placement = createPlacement(validated, 'grid');
    const geometry = createPlacementGeometry(validated, placement);
    const { snapshot, targets } = geometry;
    const interaction = {
      defaultSelection: ['n0', 'n1', 'n2', 'n8', 'n9', 'n12', 'n16', 'n19', 'n40', 'n90'],
      defaultHover: 'n7',
    };
    const { controller, presentation } = createInteractionControllerWithLifetime(
      { snapshot, interaction, validatedTargets: targets },
      () => true,
    );
    if (focused) {
      controller.setFocus('n0');
    }
    const current = draw(snapshot, controller.getHighlights(), lod);
    const baseline = current.strokes();
    expect(baseline.length).toBeGreaterThan(0);
    // n1 has two ports. Its markers must survive both a shared chunk and a
    // shift in the packed row when n0 (one port) leaves that chunk.
    const neighbors = () =>
      [...current.overlays].filter(([, overlay]) => {
        const line = overlay.polylines[0]!;
        return line.color === 'contact' && line.segments.length > 2 * SEGMENT_STRIDE;
      });
    expect(neighbors()).toHaveLength(2);

    function accept(step: ReturnType<typeof placement.move>) {
      if (typeof step === 'string') {
        throw new Error(step);
      }
      const edit = geometry.prepare(step.positions);
      const publish = presentation.prepareMove(edit);
      edit.commit();
      step.commit();
      current.highlights.apply(publish()!);
      return step.transaction;
    }

    const swap = accept(placement.swap('n0', 'n1', placement.revision));
    const { scene } = layout;
    const exchanged = packScene({
      ...layout,
      scene: {
        ...scene,
        placements: scene.placements.map((row, i) => {
          if (i > 1) {
            return row;
          }
          const { u, v } = scene.placements[1 - i]!;
          return { ...row, u, v };
        }),
      },
    });
    const fresh = createInteractionController({ snapshot: exchanged, ...interaction });
    if (focused) {
      fresh.setFocus('n0');
    }
    const swapped = draw(exchanged, fresh.getHighlights(), lod);
    expect(current.strokes()).toEqual(swapped.strokes());
    swapped.highlights.dispose();
    accept(placement.undo(swap));
    expect(current.strokes()).toEqual(baseline);

    const neighbor = neighbors();
    // Same row, a new row among other selected neighbors, then an empty chunk.
    for (const [localU, localV] of [
      [1, 11],
      [17, 11],
      [39, 39],
    ] as const) {
      current.writes.length = 0;
      const transaction = accept(
        placement.move('n0', { explicitContainerId: 'root', localU, localV }),
      );
      const { scene } = layout;
      const rebuilt = packScene({
        ...layout,
        scene: {
          ...scene,
          placements: scene.placements.map((row) =>
            row.entityId === 'n0'
              ? { ...row, u: scene.origin.u + localU, v: scene.origin.v + localV }
              : row,
          ),
        },
      });
      const reference = createInteractionController({ snapshot: rebuilt, ...interaction });
      if (focused) {
        reference.setFocus('n0');
      }
      const oracle = draw(rebuilt, reference.getHighlights(), lod);
      const moved = current.strokes();
      expect(moved).not.toEqual(baseline);
      expect(moved).toEqual(oracle.strokes());
      expect(neighbor.every(([id, page]) => current.overlays.get(id) === page)).toBe(true);
      expect(new Set(current.writes).size).toBe(current.writes.length);
      oracle.highlights.dispose();
      current.writes.length = 0;
      accept(placement.undo(transaction));
      expect(current.strokes()).toEqual(baseline);
      expect(neighbor.every(([id, page]) => current.overlays.get(id) === page)).toBe(true);
      expect(new Set(current.writes).size).toBe(current.writes.length);
    }
    current.highlights.dispose();
    expect(current.chunks.size).toBe(0);
  },
);

test('retains debug markers and hover cost estimates when editable LOD hover exceeds remaining budget', () => {
  const layout = grid(12);
  const source = packScene(layout);
  let attributeReads = 0;
  const instrumented: SceneSnapshot = {
    ...source,
    nodes: source.nodes.map((node, index) =>
      index === 7
        ? {
            ...node,
            get attributes() {
              attributeReads++;
              return node.attributes;
            },
          }
        : node,
    ),
  };
  const controller = createInteractionController({ snapshot: instrumented, defaultHover: 'n7' });
  const recorded = record(instrumented, true, true);
  const { highlights, calls, chunks, writes } = recorded;
  highlights.setDebug({ footprint: false, ports: false, origin: true });
  highlights.sync(controller.getHighlights());
  const view = {
    detailAt: () => 'full' as const,
    ownerAt: () => 0,
    level: Uint8Array.of(FULL),
    targets: {
      visible: () => true,
      slots: instrumented.nodes.map((_, i) => i + 1),
      unsupported: false,
      parent: () => -1,
    },
  };
  const visibleGround = () => [];

  // Frame 1: remaining=3 rejects isometric hover contour while fitting 2-row origin debug.
  const out1: string[] = [];
  expect(highlights.appendLod(view, 'isometric', visibleGround, 'hover', out1, 0, 3)).toBe(0);
  expect(highlights.appendLod(view, 'isometric', visibleGround, 'debug', out1, 0, 3)).toBe(1);
  expect(chunks.size).toBe(1);
  const uploadsAfterFirst = calls.uploads;
  const releasesAfterFirst = calls.released;
  const readsAfterFirst = attributeReads;

  // Frame 2: hover hits the retained estimate cache (zero attribute reads) and debug stays resident.
  writes.length = 0;
  const out2: string[] = [];
  expect(highlights.appendLod(view, 'isometric', visibleGround, 'hover', out2, 0, 3)).toBe(0);
  expect(highlights.appendLod(view, 'isometric', visibleGround, 'debug', out2, 0, 3)).toBe(1);
  expect(attributeReads).toBe(readsAfterFirst);
  expect(writes).toEqual([]);
  expect(calls.uploads).toBe(uploadsAfterFirst);
  expect(calls.released).toBe(releasesAfterFirst);

  // Frame 3+: zero attribute reads and zero GPU churn.
  const out3: string[] = [];
  expect(highlights.appendLod(view, 'isometric', visibleGround, 'hover', out3, 0, 3)).toBe(0);
  expect(highlights.appendLod(view, 'isometric', visibleGround, 'debug', out3, 0, 3)).toBe(1);
  expect(attributeReads).toBe(readsAfterFirst);
  expect(calls.uploads).toBe(uploadsAfterFirst);
  expect(calls.released).toBe(releasesAfterFirst);

  // When debug budget drops to 0, the debug pass cleanly retires the retained decoration page.
  const out4: string[] = [];
  expect(highlights.appendLod(view, 'isometric', visibleGround, 'hover', out4, 0, 0)).toBe(0);
  expect(highlights.appendLod(view, 'isometric', visibleGround, 'debug', out4, 0, 0)).toBe(0);
  expect(chunks.size).toBe(0);

  highlights.dispose();
});

test('skips empty debug entries and retains hover estimates for portless nodes under tight editable LOD budget', () => {
  const layout = layoutGraph(
    {
      containers: [{ id: 'root', parentId: null }],
      nodes: Array.from({ length: 12 }, (_, index) => ({
        id: 'n' + index,
        containerId: 'root',
        ...(index === 0
          ? { ports: [{ id: 'out', u: 1, v: 0.5, z: 0.5, side: 'uMax' as const }] }
          : {}),
      })),
      landmarks: [],
      edges: [],
    },
    { minFreeSlots: 1 },
  );
  const source = packScene(layout);
  let reads7 = 0;
  const instrumented: SceneSnapshot = {
    ...source,
    nodes: source.nodes.map((node, index) =>
      index === 7
        ? {
            ...node,
            get attributes() {
              reads7++;
              return node.attributes;
            },
          }
        : node,
    ),
  };
  const view = {
    detailAt: () => 'full' as const,
    ownerAt: () => 0,
    level: Uint8Array.of(FULL),
    targets: {
      visible: () => true,
      slots: instrumented.nodes.map((_, i) => i + 1),
      unsupported: false,
      parent: () => -1,
    },
  };
  const visibleGround = () => [];

  // Part A: all visible highlighted targets are portless (needed === 0) with debug.ports=true.
  const onlyPortless = createInteractionController({
    snapshot: instrumented,
    defaultHover: 'n7',
  });
  const recA = record(instrumented, true, true);
  recA.highlights.setDebug({ footprint: false, ports: true, origin: false });
  recA.highlights.sync(onlyPortless.getHighlights());
  reads7 = 0;
  const outA1: string[] = [];
  expect(recA.highlights.appendLod(view, 'isometric', visibleGround, 'hover', outA1, 0, 3)).toBe(0);
  expect(recA.highlights.appendLod(view, 'isometric', visibleGround, 'debug', outA1, 0, 3)).toBe(0);
  expect(recA.chunks.size).toBe(0);
  // 1 hover estimate read + 1 debug sizing read; the draw pass is skipped when needed === 0.
  expect(reads7).toBe(2);
  const outA2: string[] = [];
  expect(recA.highlights.appendLod(view, 'isometric', visibleGround, 'hover', outA2, 0, 3)).toBe(0);
  // Frame 2 hover hits the cached isometric estimate without recomputing placement/silhouette.
  expect(reads7).toBe(2);
  expect(recA.highlights.appendLod(view, 'isometric', visibleGround, 'debug', outA2, 0, 3)).toBe(0);
  // Sizing reads once and skips draw again (no empty entry upserted).
  expect(reads7).toBe(3);
  expect(recA.chunks.size).toBe(0);
  expect(recA.calls.uploads).toBe(0);
  expect(recA.calls.released).toBe(0);
  recA.highlights.dispose();

  // Part B: n0 has a port (needed > 0) while hovered n7 is portless and exceeds hover budget.
  reads7 = 0;
  const mixed = createInteractionController({
    snapshot: instrumented,
    defaultSelection: ['n0'],
    defaultHover: 'n7',
  });
  const recB = record(instrumented, true, true);
  recB.highlights.setDebug({ footprint: false, ports: true, origin: false });
  recB.highlights.sync(mixed.getHighlights());
  reads7 = 0;
  const outB1: string[] = [];
  expect(recB.highlights.appendLod(view, 'isometric', visibleGround, 'hover', outB1, 0, 3)).toBe(0);
  expect(recB.highlights.appendLod(view, 'isometric', visibleGround, 'debug', outB1, 0, 3)).toBe(1);
  const uploadsAfterB1 = recB.calls.uploads;
  const releasesAfterB1 = recB.calls.released;
  // 1 hover estimate + 1 debug sizing + 1 rows===0 guard check (no upsert/writeDebug read).
  expect(reads7).toBe(3);
  // Run debug before hover on Frame 2 so an empty upserted Entry (debugRows === 0) would not be
  // hidden by retireInvisible('hover') and would fail by skipping the 2 debug reads.
  const outB2: string[] = [];
  expect(recB.highlights.appendLod(view, 'isometric', visibleGround, 'debug', outB2, 0, 3)).toBe(1);
  expect(reads7).toBe(5);
  expect(recB.highlights.appendLod(view, 'isometric', visibleGround, 'hover', outB2, 0, 3)).toBe(0);
  expect(reads7).toBe(5);
  expect(recB.calls.uploads).toBe(uploadsAfterB1);
  expect(recB.calls.released).toBe(releasesAfterB1);
  recB.highlights.dispose();
});

test('tracks passive target highlights across a cross-chunk swap and undo', () => {
  const layout = grid(100);
  const validated = validateSceneSnapshot(packScene(layout), {
    collectTargets: true,
    buildRouting: true,
    captureAttributes: true,
  });
  const placement = createPlacement(validated, 'grid-swap-targets');
  const geometry = createPlacementGeometry(validated, placement);
  const { snapshot, targets } = geometry;
  const { controller, presentation } = createInteractionControllerWithLifetime(
    { snapshot, interaction: undefined, validatedTargets: targets },
    () => true,
  );
  const targetIndex = getControllerTargetIndex(controller)!;
  const camera: CameraView = {
    mode: 'plan',
    centerU: snapshot.origin.u + 10,
    centerV: snapshot.origin.v + 10,
    widthCss: 800,
    heightCss: 800,
    zoom: 16,
  };
  const rec = record(snapshot, false, true, targetIndex);
  const renderAll = () => {
    const visible = snapshot.chunks.map((_, i) => i);
    rec.highlights.prepareDirect(visible, camera, 12, portTop);
    const pages: string[] = [];
    rec.highlights.appendChunks(visible, 'plan', 'full', pages, 0);
    return pages.map((id) => {
      const chunk = rec.chunks.get(id)!;
      const line = rec.overlays.get(id)!.polylines[0]!;
      return [
        chunk.originU,
        chunk.originV,
        line.color,
        ...Array.from(line.segments, (n) => Math.round(n * 1e4)),
      ];
    });
  };
  function accept(step: ReturnType<typeof placement.move>) {
    if (typeof step === 'string') {
      throw new Error(step);
    }
    const edit = geometry.prepare(step.positions);
    const oldChunks = [...step.positions.keys()].map(
      (id) => [id, targets.entityChunks[targets.slots.get(id)! - targets.containerCount]!] as const,
    );
    const publish = presentation.prepareMove(edit);
    edit.commit();
    step.commit();
    const changes = publish();
    for (const [id, oldChunk] of oldChunks) {
      rec.highlights.moveTarget(id, oldChunk);
    }
    if (changes === null) {
      rec.highlights.sync(controller.getHighlights());
    } else if (changes.length) {
      rec.highlights.apply(changes);
    }
    return step.transaction;
  }

  // Move n1 to a distinct chunk so n0 and n1 live in different chunks before swapping.
  accept(placement.move('n1', { explicitContainerId: 'root', localU: 1, localV: 19 }));
  const chunk0 = targets.entityChunks[targets.slots.get('n0')! - targets.containerCount]!;
  const chunk1 = targets.entityChunks[targets.slots.get('n1')! - targets.containerCount]!;
  expect(chunk0).not.toBe(chunk1);

  rec.highlights.syncTargetHighlights(['n0', 'n1']);
  const before = renderAll();
  expect(before).toHaveLength(2);

  const swap = accept(placement.swap('n0', 'n1', placement.revision));
  const afterSwap = renderAll();
  expect(afterSwap).toHaveLength(2);
  // Swapping two identical target-highlighted nodes preserves the exact pair of screen boxes,
  // and removing n0 clears only n0's new chunk (chunk1) while leaving n1 at chunk0.
  rec.highlights.syncTargetHighlights(['n1']);
  const onlyN1 = renderAll();
  expect(onlyN1).toHaveLength(1);
  expect(onlyN1[0]![0]).toBe(snapshot.chunks[chunk0]!.origin[0]);
  expect(onlyN1[0]![1]).toBe(snapshot.chunks[chunk0]!.origin[1]);
  rec.highlights.syncTargetHighlights(['n0']);
  const onlyN0 = renderAll();
  expect(onlyN0).toHaveLength(1);
  expect(onlyN0[0]![0]).toBe(snapshot.chunks[chunk1]!.origin[0]);
  expect(onlyN0[0]![1]).toBe(snapshot.chunks[chunk1]!.origin[1]);

  // Also cover swapping when one target-highlighted node is actively selected
  // while the other remains passive, then clearing selection to restore the passive layer.
  rec.highlights.syncTargetHighlights(['n0', 'n1']);
  expect(renderAll()).toEqual(afterSwap);
  controller.select('n0');
  rec.highlights.sync(controller.getHighlights());
  const mixedBeforeUndo = renderAll();
  expect(mixedBeforeUndo).toHaveLength(2);
  expect(mixedBeforeUndo.map((entry) => entry[2])).toEqual(['accent', 'outline']);

  accept(placement.undo(swap));
  const mixedAfterUndo = renderAll();
  expect(mixedAfterUndo).toHaveLength(2);
  expect(mixedAfterUndo.map((entry) => entry[2])).toEqual(['accent', 'outline']);
  expect(mixedAfterUndo[0]![0]).toBe(snapshot.chunks[chunk1]!.origin[0]);
  expect(mixedAfterUndo[0]![1]).toBe(snapshot.chunks[chunk1]!.origin[1]);
  expect(mixedAfterUndo[1]![0]).toBe(snapshot.chunks[chunk0]!.origin[0]);
  expect(mixedAfterUndo[1]![1]).toBe(snapshot.chunks[chunk0]!.origin[1]);

  controller.clearSelection();
  rec.highlights.sync(controller.getHighlights());
  rec.highlights.syncTargetHighlights(['n0']);
  const restoredN0 = renderAll();
  expect(restoredN0).toHaveLength(1);
  expect(restoredN0[0]![0]).toBe(snapshot.chunks[chunk0]!.origin[0]);
  expect(restoredN0[0]![1]).toBe(snapshot.chunks[chunk0]!.origin[1]);

  // Passive target highlights and cross-chunk moves must preserve the reserve Set
  // so subsequent cross-chunk hover transitions allocate zero Sets.
  const n0Hover = (() => {
    controller.setHover('n0');
    return controller.getHighlights()[0]!;
  })();
  const n1Hover = (() => {
    controller.setHover('n1');
    return controller.getHighlights()[0]!;
  })();
  const rootHover = (() => {
    controller.setHover('root');
    return controller.getHighlights()[0]!;
  })();
  controller.setHover(null);
  rec.highlights.sync(controller.getHighlights());

  const OriginalSet = globalThis.Set;
  let sets = 0;
  class CountingSet<T> extends OriginalSet<T> {
    constructor(values?: readonly T[] | Iterable<T> | null) {
      super(values);
      sets++;
    }
  }
  const measureSets = (fn: () => void) => {
    sets = 0;
    globalThis.Set = CountingSet;
    try {
      fn();
    } finally {
      globalThis.Set = OriginalSet;
    }
    return sets;
  };

  // Scenario 1: passive target in chunk0, then hover moves into empty chunk1.
  rec.highlights.syncTargetHighlights([]);
  rec.highlights.syncTargetHighlights(['n0']);
  expect(
    measureSets(() => {
      rec.highlights.apply([n1Hover]);
      rec.highlights.apply(['n1']);
    }),
  ).toBe(0);

  // Scenario 2: promote a currently hovered node to a passive target, then hover another chunk.
  rec.highlights.syncTargetHighlights([]);
  rec.highlights.apply([n0Hover]);
  rec.highlights.syncTargetHighlights(['n0']);
  expect(
    measureSets(() => {
      rec.highlights.apply(['n0', n1Hover]);
      rec.highlights.apply(['n1']);
    }),
  ).toBe(0);

  // Scenario 3: cross-chunk moveTarget when another passive target keeps the source chunk occupied,
  // then hover enters an unoccupied bucket (FIELD via 'root').
  const sameChunkPeer = snapshot.nodes.find((node) => {
    if (node.id === 'n0' || node.id === 'n1') {
      return false;
    }
    return targets.entityChunks[targets.slots.get(node.id)! - targets.containerCount] === chunk0;
  })!.id;
  rec.highlights.syncTargetHighlights(['n0', sameChunkPeer]);
  const splitSwap = accept(placement.swap('n0', 'n1', placement.revision));
  expect(
    measureSets(() => {
      rec.highlights.apply([rootHover]);
      rec.highlights.apply(['root']);
    }),
  ).toBe(0);
  accept(placement.undo(splitSwap));

  rec.highlights.dispose();
  expect(rec.chunks.size).toBe(0);
});
