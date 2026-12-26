import { expect, it, vi } from 'vitest';
import {
  createInteractionControllerWithLifetime,
  subscribeAccessibility,
  type InteractionControllerOptions,
  type SelectionChangeEvent,
  type HoverChangeEvent,
} from '../src/interaction/controller.js';
import { buildFocusTraversal, focusTargetInfo } from '../src/interaction/focus-traversal.js';
import { pickScene } from '../src/interaction/pick.js';
import {
  buildOverviewTargets,
  buildTargetIndex,
  getControllerTargetIndex,
} from '../src/interaction/target-index.js';
import { SUMMARY } from '../src/layout/detail.js';
import { encodeEdges } from '../src/layout/edges.js';
import type { LayoutGraph } from '../src/layout/model.js';
import { drain } from '../src/layout/steps.js';
import type { GraphInstallation } from '../src/progressive/source.js';
import { buildTargetDataFromSnapshot } from '../src/progressive/validate-delivery.js';
import { prepareGraphScene } from '../src/runtime/graph-scene.js';
import { createHighlights } from '../src/runtime/highlights.js';
import { createRegionView } from '../src/runtime/region-view.js';
import { createViewportCamera } from '../src/viewport/camera.js';
import { compileWorldPack } from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { produceGraph } from './produce-graph.js';
import { summaryGraph } from './summary-fixture.js';

function token(): GraphInstallation {
  return Object.freeze({}) as GraphInstallation;
}

function fixture(
  options: Omit<InteractionControllerOptions, 'snapshot' | 'invalidate'> = {},
  landmark = true,
) {
  const graph: LayoutGraph = {
    ...summaryGraph(),
    landmarks: landmark
      ? [{ id: 'tower', kind: 'marker', containerId: 'A2', footprint: [3, 2], heightEnvelope: 9 }]
      : [],
  };
  const flow = produceGraph({ ...graph, edges: encodeEdges(graph) }, {});
  const world = compileWorldPack(Prisms);
  const camera = createViewportCamera({ mode: 'plan', widthCss: 800, heightCss: 600, zoom: 4 });
  const { controller, presentation } = createInteractionControllerWithLifetime(
    { interaction: options, snapshot: null },
    () => true,
  );
  const installation = token();
  presentation.clear(installation);
  function stage() {
    let next = flow.next();
    while (!next.done && !next.value) {
      next = flow.next();
    }
    const delivery = next.value;
    if (!delivery) {
      throw new Error('Missing delivery');
    }
    const binding = drain(
      prepareGraphScene(
        delivery,
        world,
        delivery.phase,
        undefined,
        { maxInstances: 10_000 },
        { state: 'ready', installSceneChunk() {}, batchSceneChunks: (fn) => fn(), setChunk() {} },
        undefined,
        'isometric',
        delivery.phase === 'complete'
          ? drain(buildTargetDataFromSnapshot(delivery.snapshot, false))
          : undefined,
      ),
    );
    const targets =
      delivery.phase === 'overview'
        ? buildOverviewTargets(delivery)
        : buildTargetIndex(delivery.snapshot);
    const overview = binding.overview;
    const peak = overview.model.regions[0]!.peak!;
    const levels = new Uint8Array(overview.model.regions.length);
    levels[0] = SUMMARY;
    const views = createRegionView(targets, overview);
    const view = views.prepare(camera, { level: levels, active: [0], requiredInstances: null });
    presentation.stage(targets);
    presentation.prepare(view.targets);
    function draw() {
      presentation.commit();
      presentation.flush();
    }
    function hit(u: number, v: number, z = 0) {
      const { x, y } = camera.project(u, v, z, { x: 0, y: 0 });
      return pickScene(binding, camera, x, y, 'coarse', undefined, view)!;
    }
    return { delivery, targets, view, peak, draw, hit };
  }
  return { camera, world, controller, presentation, installation, stage };
}

it.each([true, false])(
  'keeps the physical peak and adopts its address only on a successful frame, landmark=%s',
  (landmark) => {
    const onSelectionChange = vi.fn();
    const onFocusChange = vi.fn();
    const { camera, controller, presentation, stage, world } = fixture(
      { onSelectionChange, onFocusChange },
      landmark,
    );
    const first = stage();
    const { id, u, v, spanU, spanV, height, fragmentIndex, containerId } = first.peak;
    expect(controller.getTarget(id)).toBeNull();
    expect(() => controller.select(id)).toThrow();
    first.draw();
    expect(first.targets.slots.size).toBe(2);
    expect(first.targets.snapshot.chunks).toHaveLength(0);
    expect(controller.getTarget('A2')).toBeNull();
    expect(controller.getTarget('n1')).toBeNull();
    expect(() => controller.setHover('n1')).toThrow();
    expect(() => controller.select('n1')).toThrow();
    const info = controller.getTarget(id)!;
    expect(info).toMatchObject({
      geometryRevision: first.targets.snapshot.geometryRevision,
      kind: landmark ? 'landmark' : 'node',
      containerId,
      fragmentIndex,
      address: null,
    });
    const traversal = buildFocusTraversal(first.targets);
    expect(traversal.byOrder(null, 'Home')).toBe('R');
    expect(traversal.byOrder('R', ']')).toBe(id);
    expect(traversal.byDirection(null, 'ArrowRight', camera)).toBe(id);
    expect(traversal.info(id, false)).toEqual(focusTargetInfo(first.targets, info, false));
    expect(traversal.info(id, false)).toMatchObject({
      level: 2,
      containerId: 'R',
      posInSet: 1,
      setSize: 1,
    });
    expect(traversal.info('R', false)?.childCount).toBe(1);
    const center = () => first.hit(u + spanU / 2, v + spanV / 2, height);
    const hit = center();
    expect(hit).toMatchObject({ id, address: null, fragmentIndex, containerId });
    expect(first.hit(0.1, 0.1)).toMatchObject({ kind: 'container', id: 'R' });
    controller.applyClickHit(hit);
    controller.setFocus(id);
    controller.applyHoverHit(hit);
    expect(controller.getHighlights()).toMatchObject([
      { id, address: null, roles: ['selected', 'hovered', 'focused'] },
    ]);
    camera.setViewMode('isometric');
    expect(center()).toMatchObject({ id, face: 'top', address: null });
    const origins = new Map<string, number[]>();
    const highlights = createHighlights(
      {
        setChunk(key, chunk) {
          if (chunk) {
            origins.set(key, [chunk.originU, chunk.originV]);
          } else {
            origins.delete(key);
          }
        },
        setOverlay() {},
      },
      first.targets.snapshot,
      world,
      'test',
      { lod: true },
    );
    highlights.sync(controller.getHighlights());
    const ids: string[] = [];
    expect(highlights.appendLod(first.view, 'isometric', () => [], 'mandatory', ids, 0)).toBe(1);
    expect(origins.get(ids[0]!)).toEqual([u, v]);
    highlights.dispose();
    expect(origins.size).toBe(0);
    const second = stage();
    expect(controller.getTarget(id)).toEqual(info);
    presentation.discard();
    second.draw();
    expect(getControllerTargetIndex(controller)).toBe(first.targets);
    expect(controller.getTarget(id)).toEqual(info);
    const moved = presentation.stage(second.targets);
    expect(moved).toMatchObject([{ id, address: second.peak.address }]);
    presentation.prepare(second.view.targets);
    second.draw();
    expect(getControllerTargetIndex(controller)).toBe(second.targets);
    expect(controller.getTarget(id)).toEqual({ ...info, address: second.peak.address });
    expect(second.hit(u + spanU / 2, v + spanV / 2, height)).toMatchObject({
      id,
      address: second.peak.address,
    });
    expect(controller.selection).toEqual([id]);
    expect(controller.focusedId).toBe(id);
    expect(controller.hoveredId).toBe(id);
    expect(onSelectionChange).toHaveBeenCalledOnce();
    expect(onFocusChange).toHaveBeenCalledOnce();
    expect(() => controller.applyClickHit(hit)).toThrow();
  },
);

it('reports the previous hover with its actual address when a new frame changes the hit', () => {
  const onHoverChange = vi.fn();
  const { controller, presentation, stage } = fixture({ onHoverChange });
  stage().draw();
  controller.setHover('tower');
  const previous = controller.getTarget('tower');
  const second = stage();
  presentation.prepare(second.view.targets, second.hit(0.1, 0.1));
  second.draw();
  expect(controller.getTarget('tower')).toMatchObject({ address: second.peak.address });
  expect(onHoverChange.mock.lastCall?.[0]).toMatchObject({ previous, next: { id: 'R' } });
});

it.each([
  { clear: 'selection', selection: [], hover: 'tower', roles: ['hovered'] },
  { clear: 'hover', selection: ['tower'], hover: null, roles: ['selected'] },
  { clear: 'both', selection: [], hover: null, roles: [] },
])('cancels the local $clear default during loading', ({ clear, selection, hover, roles }) => {
  const onHoverChange = vi.fn();
  const onSelectionChange = vi.fn();
  const { controller, stage } = fixture({
    defaultSelection: ['tower'],
    defaultHover: 'tower',
    onHoverChange,
    onSelectionChange,
  });
  if (clear !== 'hover') {
    controller.clearSelection();
  }
  if (clear !== 'selection') {
    controller.setHover(null);
  }
  stage().draw();
  expect(controller.selection).toEqual(selection);
  expect(controller.hoveredId).toBe(hover);
  expect(controller.getHighlights()).toMatchObject(roles.length ? [{ id: 'tower', roles }] : []);
  expect(onHoverChange).not.toHaveBeenCalled();
  expect(onSelectionChange).not.toHaveBeenCalled();
});

it.each([
  { update: { selection: [] }, selection: [], hover: 'tower', roles: ['hovered'] },
  { update: { hover: null }, selection: ['tower'], hover: null, roles: ['selected'] },
  { update: { selection: [], hover: null }, selection: [], hover: null, roles: [] },
])('keeps the loading sync $update on the first frame', ({ update, selection, hover, roles }) => {
  const onHoverChange = vi.fn();
  const onSelectionChange = vi.fn();
  const { controller, installation, stage } = fixture({
    selection: ['tower'],
    hover: 'tower',
    onHoverChange,
    onSelectionChange,
  });
  expect(() => controller.sync({ installation, selection: [], hover: 'tower' })).toThrow();
  expect(() => controller.sync({ installation, selection: ['tower'], hover: null })).toThrow();
  controller.clearSelection();
  controller.setHover(null);
  controller.sync({ installation, ...update });
  expect(controller.getHighlights()).toEqual([]);
  stage().draw();
  expect(controller.selection).toEqual(selection);
  expect(controller.hoveredId).toBe(hover);
  expect(controller.getHighlights()).toMatchObject(roles.length ? [{ id: 'tower', roles }] : []);
  expect(onHoverChange).not.toHaveBeenCalled();
  expect(onSelectionChange).not.toHaveBeenCalled();
});

it('limits initial and controlled IDs to this installation, including after a getter replaces it', () => {
  const { controller, presentation, stage, installation } = fixture({
    selection: ['tower', 'n1'],
    hover: 'tower',
  });
  expect(controller.selection).toEqual([]);
  expect(controller.hoveredId).toBeNull();
  expect(() => controller.sync({ installation, selection: ['tower'] })).toThrow();
  stage().draw();
  expect(controller.selection).toEqual(['tower']);
  expect(controller.hoveredId).toBe('tower');
  expect(() => controller.sync({ selection: ['R'] })).toThrow();
  expect(() => controller.sync({ installation: token(), selection: ['R'] })).toThrow();
  expect(() => controller.sync({ installation, selection: ['R'], hover: 'n1' })).toThrow();
  expect(controller.selection).toEqual(['tower']);
  controller.sync({ installation, selection: ['R'], hover: null });
  expect(controller.selection).toEqual(['R']);
  const next = token();
  expect(() =>
    controller.sync({
      installation,
      get selection() {
        presentation.clear(next);
        return ['tower'];
      },
    }),
  ).toThrow();
  expect(controller.selection).toEqual([]);
  const second = stage();
  second.draw();
  expect(controller.selection).toEqual([]);
  expect(() => controller.sync({ installation, selection: ['R'] })).toThrow();
  class Confirmation {
    get installation() {
      return next;
    }
    get selection() {
      return ['R'];
    }
    get hover() {
      return 'tower';
    }
  }
  controller.sync(new Confirmation());
  expect(controller.selection).toEqual(['R']);
  expect(controller.hoveredId).toBe('tower');
  presentation.clear(null);
  presentation.reset(false);
  if (second.delivery.phase !== 'complete') {
    throw new Error('Expected resident graph');
  }
  controller.setScene(second.delivery.snapshot);
  expect(() => controller.sync({ installation: next, selection: ['R'] })).toThrow();
  expect(() => controller.sync(new Confirmation())).toThrow();
  expect(controller.selection).toEqual([]);
  expect(controller.hoveredId).toBeNull();
  controller.sync({ selection: ['tower'] });
  expect(controller.selection).toEqual(['tower']);
});

it.each([true, false])(
  'discards a scene whose target getter starts another graph, revoked=%s',
  (revoke) => {
    const { controller, presentation, stage } = fixture({ selection: [] });
    stage().draw();
    const { delivery } = stage();
    if (delivery.phase !== 'complete') {
      throw new Error('Expected resident graph');
    }
    presentation.clear(null);
    const installation = token();
    const record = delivery.snapshot.nodes[0]!;
    const { id, attributes } = record;
    Object.defineProperty(record, 'attributes', {
      configurable: true,
      get() {
        Object.defineProperty(record, 'attributes', { value: attributes });
        presentation.clear(installation);
        if (revoke) {
          presentation.clear(null);
        }
        return attributes;
      },
    });
    controller.setScene(delivery.snapshot);
    expect(controller.getTarget(id)).toBeNull();
    const state = revoke ? { selection: [id] } : { installation, selection: [id] };
    expect(() => controller.sync(state)).toThrow();
    expect(controller.selection).toEqual([]);
  },
);

it('clears a pending return, accessibility and queued events synchronously during notification', () => {
  const onSelectionChange = vi.fn();
  const { controller, presentation, stage } = fixture({ onSelectionChange });
  stage().draw();
  controller.setFocus('tower');
  controller.setHover('tower');
  const rootOnly = {
    visible: (id: string) => id === 'R',
    slots: [0],
    parent: () => -1,
    unsupported: false,
  };
  presentation.prepare(rootOnly);
  presentation.commit();
  presentation.flush();
  expect(controller.focusedId).toBe('R');
  expect(presentation.focusOrigin).toBe('tower');
  const refresh = vi.fn();
  subscribeAccessibility(controller, refresh);
  const unsubscribe = controller.subscribe(() => {
    unsubscribe();
    presentation.clear(null);
    expect(refresh).toHaveBeenLastCalledWith(true);
    expect(controller.getTarget('R')).toBeNull();
    expect(presentation.focusOrigin).toBeNull();
    expect(controller.focusedId).toBeNull();
    expect(controller.hoveredId).toBeNull();
    expect(controller.selection).toEqual([]);
    expect(controller.getHighlights()).toEqual([]);
  });
  controller.select('R');
  expect(onSelectionChange).not.toHaveBeenCalled();
});

it('exposes controller.installation and includes installation on selection and hover events', () => {
  const selectionEvents: {
    installation: SelectionChangeEvent['installation'];
    ids: readonly string[];
  }[] = [];
  const hoverEvents: { installation: HoverChangeEvent['installation']; id: string | null }[] = [];
  const { controller, presentation, installation, stage } = fixture({
    onSelectionChange(event) {
      selectionEvents.push({ installation: event.installation, ids: event.next });
    },
    onHoverChange(event) {
      hoverEvents.push({ installation: event.installation, id: event.next?.id ?? null });
    },
  });
  expect(controller.installation).toBe(installation);
  stage().draw();
  controller.select('R');
  controller.setHover('tower');
  expect(selectionEvents).toEqual([{ installation, ids: ['R'] }]);
  expect(hoverEvents).toEqual([{ installation, id: 'tower' }]);
  presentation.clear(null);
  expect(controller.installation).toBeNull();
});

it('rejects re-entrant sync() when reading state clears or replaces the installation', () => {
  // Case 1: reading selection calls clear(null) while state carries an unknown ['ghost'] target.
  const first = fixture({ selection: [] });
  first.stage().draw();
  const stateClearNull = {
    installation: first.installation,
    get selection() {
      first.presentation.clear(null);
      return ['ghost'];
    },
  };
  expect(() => first.controller.sync(stateClearNull)).toThrow(/Invalid interaction installation/);
  expect(first.controller.selection).toEqual([]);

  // Case 2: reading selection replaces with a new installation token while passing [].
  const second = fixture({ selection: [] });
  second.stage().draw();
  const replacement = token();
  const stateReplace = {
    installation: second.installation,
    get selection() {
      second.presentation.clear(replacement);
      return [];
    },
  };
  expect(() => second.controller.sync(stateReplace)).toThrow(/Invalid interaction installation/);
  expect(second.controller.installation).toBe(replacement);
});

it('marks recordHover hidden when sync() adopts a hidden controlled hover target', () => {
  const recordHover = vi.fn();
  const graph = summaryGraph();
  const flow = produceGraph({ ...graph, edges: encodeEdges(graph) }, {});
  let completeDelivery;
  for (const step of flow) {
    if (step?.phase === 'complete') {
      completeDelivery = step;
    }
  }
  if (!completeDelivery) {
    throw new Error('Expected complete delivery');
  }
  let ackInsideProposal = false;
  const { controller, presentation } = createInteractionControllerWithLifetime(
    {
      snapshot: completeDelivery.snapshot,
      interaction: {
        hover: null,
        onHoverChange() {},
        onFocusChange() {
          if (ackInsideProposal) {
            ackInsideProposal = false;
            controller.setHover('R', 'pointer');
            recordHover.mockClear();
            controller.sync({ hover: 'n1' });
          }
        },
      },
    },
    () => true,
    undefined,
    recordHover,
  );
  // Hide 'n1' under an LOD view where only 'R' is visible.
  presentation.prepare({
    slots: [0],
    unsupported: false,
    visible: (id) => id === 'R',
    parent: () => -1,
  });
  presentation.commit();
  // Sync to hidden 'n1' exercises changedHover=true ('sync', hidden=true).
  recordHover.mockClear();
  controller.sync({ hover: 'n1' });
  expect(controller.hoveredId).toBe('n1');
  expect(recordHover).toHaveBeenCalledWith('n1', 'sync', true);

  // A queued hover proposal acknowledged synchronously before delivery
  // with unchanged hover ('n1') exercises ('ack', hidden=true).
  ackInsideProposal = true;
  controller.setFocus('R');
  expect(ackInsideProposal).toBe(false);
  expect(recordHover).toHaveBeenCalledWith('n1', 'ack', true);
});
