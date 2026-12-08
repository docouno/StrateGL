import { expect, it, vi } from 'vitest';
import {
  compileWorldPack,
  createInteractionController,
  createViewportCamera,
  pick,
  Prisms,
  type BackgroundClickEvent,
  type ControlledInteractionState,
  type FocusChangeEvent,
  type HoverChangeEvent,
  type InteractionController,
  type InteractionControllerOptions,
  type PickResult,
  type SelectionChangeEvent,
} from '../src/index.js';
import {
  buildSpatialIndex,
  getTransferList,
  packScene,
  type PlacedScene,
  type SceneSnapshot,
} from '../src/layout.js';
import { sampleScene } from './scene-fixture.js';

const worldPoint = { u: 0.5, v: 0.5, z: 0 };
const background: PickResult = { kind: 'background', worldPoint };

function hitFor(controller: InteractionController, id: string): PickResult {
  const target = controller.getTarget(id);
  if (target === null) {
    throw new Error(`Fixture is missing ${id}`);
  }
  if (target.kind === 'container') {
    return {
      kind: 'container',
      id,
      fragmentIndex: target.fragmentIndices[0]!,
      fragmentId: target.fragmentIds[0]!,
      worldPoint,
    };
  }
  return { ...target, face: 'top', worldPoint };
}

function withNeighbor(scene: PlacedScene, id = 'x'): PlacedScene {
  return {
    ...scene,
    nodes: [...scene.nodes, { id, containerId: 'root' }],
    placements: [
      ...scene.placements,
      { entityId: id, fragmentId: 'ground', u: 1, v: 1, baseZ: 0, heightEnvelope: 6 },
    ],
  };
}

function withoutNode(scene: PlacedScene, id: string): PlacedScene {
  return {
    ...scene,
    nodes: scene.nodes.filter((node) => node.id !== id),
    placements: scene.placements.filter((placement) => placement.entityId !== id),
  };
}

it('rejects original hits after scene replacement even when the row address still matches', () => {
  const scene = sampleScene();
  const before = packScene(scene);
  const moved = packScene(
    {
      ...scene,
      placements: scene.placements.map((placement) =>
        placement.entityId === 'a' ? { ...placement, u: 1.5 } : placement,
      ),
    },
    { geometryRevision: 1 },
  );
  const world = compileWorldPack(Prisms);
  const camera = createViewportCamera({ mode: 'plan', widthCss: 160, heightCss: 160, zoom: 16 });
  const clickAt = (snapshot: SceneSnapshot, u: number, v: number) => {
    const { x, y } = camera.project(u, v, 0, { x: 0, y: 0 });
    return pick({ snapshot, index: buildSpatialIndex(snapshot), world, camera, xCss: x, yCss: y });
  };
  const oldHit = clickAt(before, 0.5, 0.5);
  const oldBackground = clickAt(before, -1, -1);
  const replacement = clickAt(moved, 2, 0.5);
  expect(oldHit).toMatchObject({ kind: 'node', id: 'a', address: { row: 0 } });
  expect(replacement).toMatchObject({ kind: 'node', id: 'a', address: { row: 0 } });
  expect(clickAt(moved, 0.5, 0.5).kind).toBe('container');
  expect(oldBackground.kind).toBe('background');

  const onBackgroundClick = vi.fn();
  const controller = createInteractionController({ snapshot: before, onBackgroundClick });
  controller.setScene(moved);
  expect(() => controller.applyHoverHit(oldHit)).toThrow(RangeError);
  expect(() => controller.applyClickHit(oldHit)).toThrow(RangeError);
  expect(controller.hoveredId).toBeNull();
  expect(controller.selection).toEqual([]);
  controller.applyClickHit(replacement);
  expect(controller.selection).toEqual(['a']);
  expect(() => controller.applyClickHit(oldBackground)).toThrow(RangeError);
  expect(controller.selection).toEqual(['a']);
  expect(onBackgroundClick).not.toHaveBeenCalled();
});

it('applies uncontrolled hover, selection modes, and background clicks in order', () => {
  const order: string[] = [];
  const onHoverChange = vi.fn<(event: HoverChangeEvent) => void>();
  const onSelectionChange = vi.fn((event: SelectionChangeEvent) => {
    order.push(`selection:${event.mode}`);
  });
  const onBackgroundClick = vi.fn((event: BackgroundClickEvent) => {
    order.push(`background:${event.clearRequested}`);
  });
  const invalidate = vi.fn();
  const controller = createInteractionController({
    snapshot: packScene(sampleScene()),
    onHoverChange,
    onSelectionChange,
    onBackgroundClick,
    invalidate,
  });
  const a = hitFor(controller, 'a');
  const b = hitFor(controller, 'b');
  controller.applyHoverHit(a);
  const once = controller.getHighlights();
  controller.applyHoverHit(a);
  expect(controller.getHighlights()).toBe(once);
  expect(controller.highlightRevision).toBe(1);
  expect(invalidate).toHaveBeenCalledTimes(1);

  controller.applyHoverHit(background);
  expect(controller.hoveredId).toBeNull();
  expect(onHoverChange.mock.lastCall?.[0]).toMatchObject({
    previousId: 'a',
    current: null,
    source: 'pointer',
  });
  expect(onHoverChange.mock.lastCall?.[0].hit).toBe(background);

  controller.applyClickHit(a);
  expect(controller.getHighlights().map(({ id, roles }) => [id, roles])).toEqual([
    ['a', ['selected']],
  ]);
  expect(onSelectionChange.mock.lastCall?.[0].target).toMatchObject({ kind: 'node', id: 'a' });
  controller.applyClickHit(b, 'toggle');
  expect(controller.selection).toEqual(['a', 'b']);
  controller.applyClickHit(b, 'add');
  expect(controller.selection).toEqual(['a', 'b']);
  controller.select('a', 'remove');
  expect(controller.selection).toEqual(['b']);
  controller.applyClickHit(a);
  expect(controller.selection).toEqual(['a']);
  controller.applyClickHit(background, 'toggle');
  expect(controller.selection).toEqual(['a']);
  controller.applyClickHit(background);
  expect(controller.selection).toEqual([]);
  controller.applyClickHit(background);
  expect(order).toEqual([
    'selection:replace',
    'selection:toggle',
    'selection:remove',
    'selection:replace',
    'background:false',
    'selection:replace',
    'background:true',
    'background:false',
  ]);
  expect(onBackgroundClick.mock.calls[1]?.[0]).toEqual({
    previousSelection: ['a'],
    clearRequested: true,
    worldPoint,
  });
});

it('treats controlled changes as requests and observes invisible changes without invalidating', () => {
  const onSelectionChange = vi.fn<(event: SelectionChangeEvent) => void>();
  const onHoverChange = vi.fn<(event: HoverChangeEvent) => void>();
  const invalidate = vi.fn();
  const subscribe = vi.fn();
  const providedSelection = ['a', 'a'];
  const controller = createInteractionController({
    snapshot: packScene(sampleScene()),
    selection: providedSelection,
    hover: 'missing',
    onSelectionChange,
    onHoverChange,
    invalidate,
  });
  controller.subscribe(subscribe);
  const initialSelection = controller.selection;
  const initialHighlights = controller.getHighlights();
  providedSelection[0] = 'b';
  expect(initialSelection).toEqual(['a']);
  expect(Object.isFrozen(initialSelection)).toBe(true);
  expect(controller.selectionControlled).toBe(true);
  expect(controller.hoverControlled).toBe(true);

  controller.applyClickHit(hitFor(controller, 'b'));
  expect(onSelectionChange.mock.lastCall?.[0]).toMatchObject({
    previous: ['a'],
    next: ['b'],
    mode: 'replace',
    source: 'pointer',
  });
  controller.applyHoverHit(background);
  expect(onHoverChange).toHaveBeenCalledExactlyOnceWith({
    previousId: 'missing',
    currentId: null,
    previous: null,
    current: null,
    hit: background,
    source: 'pointer',
  });
  expect(controller.hoveredId).toBe('missing');
  expect(controller.selection).toBe(initialSelection);
  expect(controller.getHighlights()).toBe(initialHighlights);
  expect(invalidate).not.toHaveBeenCalled();
  expect(subscribe).not.toHaveBeenCalled();

  controller.sync({ selection: ['b'], hover: null });
  const syncedSelection = controller.selection;
  const syncedHighlights = controller.getHighlights();
  controller.sync({ selection: ['b', 'b'], hover: null });
  expect(controller.selection).toBe(syncedSelection);
  expect(controller.getHighlights()).toBe(syncedHighlights);
  expect(invalidate).toHaveBeenCalledTimes(1);
  expect(subscribe).toHaveBeenCalledTimes(1);

  controller.sync({ selection: ['ghost1'] });
  const invisible = controller.getHighlights();
  expect(invisible).toEqual([]);
  const invisibleRevision = controller.highlightRevision;
  controller.sync({ selection: ['ghost2'] });
  expect(controller.selection).toEqual(['ghost2']);
  expect(controller.getHighlights()).toBe(invisible);
  expect(controller.highlightRevision).toBe(invisibleRevision);
  expect(invalidate).toHaveBeenCalledTimes(2);
  expect(subscribe).toHaveBeenCalledTimes(3);
  expect(onSelectionChange).toHaveBeenCalledTimes(1);
  expect(onHoverChange).toHaveBeenCalledTimes(1);
});

it('services synchronous controlled commits before a background callback that throws', () => {
  const order: string[] = [];
  const controller = createInteractionController({
    snapshot: packScene(sampleScene()),
    selection: ['a'],
    invalidate: () => order.push('invalidate'),
    onSelectionChange(event) {
      order.push('selection');
      controller.sync({ selection: event.next });
    },
    onBackgroundClick(event) {
      order.push('background');
      expect(controller.selection).toEqual([]);
      expect(event.previousSelection).toEqual(['a']);
      expect(event.clearRequested).toBe(true);
      throw new Error('host failure');
    },
  });
  controller.subscribe(() => order.push('subscribe'));
  expect(() => controller.applyClickHit(background)).toThrow('host failure');
  expect(order).toEqual(['selection', 'invalidate', 'subscribe', 'background']);
  order.length = 0;
  controller.select('b');
  expect(order).toEqual(['selection', 'invalidate', 'subscribe']);
  expect(controller.selection).toEqual(['b']);
});

it('keeps reentrant subscriber changes behind the already queued user event', () => {
  const order: string[] = [];
  const secondListener = vi.fn();
  const addedListener = vi.fn();
  const controller = createInteractionController({
    snapshot: packScene(sampleScene()),
    invalidate: () => order.push(`invalidate:${controller.selection.join()}`),
    onSelectionChange({ previous, next }) {
      order.push(`selection:${previous.join()}->${next.join()}`);
    },
  });
  controller.subscribe(() => {
    order.push(`subscribe:${controller.selection.join()}`);
    if (controller.selection[0] === 'a') {
      unsubscribe();
      controller.subscribe(addedListener);
      controller.select('b');
    }
  });
  const unsubscribe = controller.subscribe(secondListener);
  controller.select('a');
  expect(order).toEqual([
    'invalidate:a',
    'subscribe:a',
    'invalidate:b',
    'subscribe:b',
    'selection:->a',
    'selection:a->b',
  ]);
  expect(secondListener).not.toHaveBeenCalled();
  expect(addedListener).toHaveBeenCalledTimes(1);
});

it('supports independent ownership for selection and hover at pointer rates', () => {
  const onHoverChange = vi.fn<(event: HoverChangeEvent) => void>();
  const onSelectionChange = vi.fn<(event: SelectionChangeEvent) => void>();
  const controller = createInteractionController({
    snapshot: packScene(sampleScene()),
    selection: ['a'],
    onHoverChange,
    onSelectionChange,
  });
  const b = hitFor(controller, 'b');
  controller.applyClickHit(b, 'toggle');
  for (let i = 0; i < 1000; i++) {
    controller.applyHoverHit(b);
  }
  expect(controller.selectionControlled).toBe(true);
  expect(controller.hoverControlled).toBe(false);
  expect(controller.selection).toEqual(['a']);
  expect(controller.hoveredId).toBe('b');
  expect(controller.highlightRevision).toBe(1);
  expect(onHoverChange).toHaveBeenCalledTimes(1);
  expect(onSelectionChange.mock.lastCall?.[0].next).toEqual(['a', 'b']);
  expect(() => controller.sync({ selection: ['b'], hover: 'a' })).toThrow(RangeError);
  expect(controller.selection).toEqual(['a']);

  const reverse = createInteractionController({
    snapshot: controller.snapshot,
    hover: null,
    onHoverChange,
  });
  reverse.applyHoverHit(b);
  reverse.applyClickHit(b);
  expect(reverse.hoveredId).toBeNull();
  expect(reverse.selection).toEqual(['b']);
  expect(onHoverChange.mock.lastCall?.[0].currentId).toBe('b');
});

it('refreshes subscribers when scene metadata changes with stable highlights', () => {
  const scene = sampleScene();
  const invalidate = vi.fn();
  const listener = vi.fn();
  const controller = createInteractionController({ snapshot: packScene(scene), invalidate });
  controller.setFocus('a');
  controller.subscribe(listener);
  invalidate.mockClear();
  const highlights = controller.getHighlights();
  const revision = controller.highlightRevision;
  controller.setScene(packScene(withNeighbor(scene), { geometryRevision: 7 }));
  expect(controller.snapshot.geometryRevision).toBe(7);
  expect(controller.getTarget('x')).toMatchObject({ kind: 'node', id: 'x' });
  expect(controller.getHighlights()).toBe(highlights);
  expect(controller.highlightRevision).toBe(revision);
  expect(listener).toHaveBeenCalledTimes(1);
  expect(invalidate).not.toHaveBeenCalled();
  controller.setScene(controller.snapshot);
  expect(listener).toHaveBeenCalledTimes(1);
});

it('sanitizes removed targets and emits captured previous targets after snapshot transfer', () => {
  const scene = sampleScene();
  const snapshot = packScene(scene);
  const order: string[] = [];
  const onHoverChange = vi.fn((event: HoverChangeEvent) => {
    order.push('hover');
    expect(event.previous).toMatchObject({ kind: 'node', id: 'a' });
    controller.select('x');
  });
  const onSelectionChange = vi.fn((event: SelectionChangeEvent) => {
    order.push(`selection:${event.source}`);
  });
  const onFocusChange = vi.fn<(event: FocusChangeEvent) => void>();
  const controller = createInteractionController({
    snapshot,
    defaultSelection: ['a'],
    defaultHover: 'a',
    onHoverChange,
    onSelectionChange,
    onFocusChange(event) {
      onFocusChange(event);
      order.push('focus');
    },
  });
  controller.setFocus('a');
  order.length = 0;
  structuredClone(snapshot, { transfer: getTransferList(snapshot) });
  expect(() => controller.setScene(snapshot)).toThrow(RangeError);
  controller.setScene(packScene(withNeighbor(withoutNode(scene, 'a'))));
  expect(order).toEqual(['hover', 'selection:scene', 'focus', 'selection:programmatic']);
  expect(controller.hoveredId).toBeNull();
  expect(controller.focusedId).toBeNull();
  expect(controller.selection).toEqual(['x']);
  expect(onSelectionChange.mock.calls[0]?.[0]).toEqual({
    previous: ['a'],
    next: [],
    source: 'scene',
    mode: 'remove',
    target: null,
  });
  expect(onFocusChange.mock.lastCall?.[0]).toMatchObject({
    previous: { kind: 'node', id: 'a' },
    current: null,
    source: 'scene',
  });
});

it('retains controlled IDs across scene replacement and refreshes resolved targets', () => {
  const scene = sampleScene();
  const onSelectionChange = vi.fn<(event: SelectionChangeEvent) => void>();
  const onHoverChange = vi.fn<(event: HoverChangeEvent) => void>();
  const controller = createInteractionController({
    snapshot: packScene(scene),
    selection: ['a'],
    hover: 'a',
    onSelectionChange,
    onHoverChange,
  });
  const active = controller.selection;
  controller.setScene(packScene(withoutNode(scene, 'a')));
  expect(controller.selection).toBe(active);
  expect(controller.hoveredId).toBe('a');
  expect(controller.getHighlights()).toEqual([]);
  expect(onSelectionChange).not.toHaveBeenCalled();
  expect(onHoverChange).not.toHaveBeenCalled();

  controller.setScene(packScene(scene));
  expect(controller.getHighlights()).toMatchObject([{ id: 'a', roles: ['selected', 'hovered'] }]);
  controller.setHover('b');
  expect(onHoverChange.mock.lastCall?.[0]).toMatchObject({
    previous: { kind: 'node', id: 'a' },
    current: { kind: 'landmark', id: 'b' },
  });
});

it('merges roles in render order and uses exact world and ground bounds', () => {
  const scene = sampleScene();
  const snapshot = packScene({
    ...scene,
    origin: { u: 1e6, v: 1e6 },
    nodes: [{ id: 'a', containerId: 'root', footprint: [2 ** 24 + 3, 1] }],
    placements: scene.placements.map((placement) => ({
      ...placement,
      u: 1e6 + placement.u,
      v: 1e6 + placement.v,
      heightEnvelope: placement.entityId === 'a' ? 6 : placement.heightEnvelope,
    })),
    fragments: scene.fragments.map((fragment) => ({ ...fragment, u: 1e6, v: 1e6 })),
    edges: [],
    routes: [],
  });
  const invalidate = vi.fn();
  const controller = createInteractionController({
    snapshot,
    selection: ['root', 'b', 'a'],
    defaultHover: 'a',
    invalidate,
  });
  controller.setFocus('a');
  const highlights = controller.getHighlights();
  const a = highlights.find(({ id }) => id === 'a')!;
  expect(a).toMatchObject({
    kind: 'node',
    roles: ['selected', 'hovered', 'focused'],
    bounds: {
      minU: 1e6,
      minV: 1e6,
      minZ: 0,
      maxU: 1e6 + (2 ** 24 + 3),
      maxV: 1e6 + 1,
      maxHeightZ: 6,
    },
  });
  expect(highlights.at(-1)).toMatchObject({
    kind: 'container',
    id: 'root',
    fragmentIndices: [0],
    bounds: { minU: 1e6, minV: 1e6, minZ: 0, maxU: 1e6 + 2, maxV: 1e6 + 2, maxHeightZ: 0 },
  });
  expect(Object.isFrozen(highlights)).toBe(true);
  for (const target of highlights) {
    expect(Object.isFrozen(target)).toBe(true);
    expect(Object.isFrozen(target.roles)).toBe(true);
    expect(Object.isFrozen(target.bounds)).toBe(true);
  }
  const revision = controller.highlightRevision;
  controller.sync({ selection: ['b', 'a', 'root'] });
  expect(controller.highlightRevision).toBe(revision);
  expect(controller.getHighlights()).toBe(highlights);
  expect(invalidate).toHaveBeenCalledTimes(1);
});

it('validates runtime arguments and scene geometry without a partial commit', () => {
  const snapshot = packScene(sampleScene());
  const options = { snapshot };
  expect(() =>
    createInteractionController({ ...options, selection: [], defaultSelection: [] }),
  ).toThrow(RangeError);
  expect(() =>
    createInteractionController({ ...options, hover: null, defaultHover: null }),
  ).toThrow(RangeError);
  expect(() => createInteractionController({ ...options, defaultSelection: ['unknown'] })).toThrow(
    RangeError,
  );
  expect(() => createInteractionController({ ...options, defaultHover: 'unknown' })).toThrow(
    RangeError,
  );
  expect(() => createInteractionController({ ...options, selection: Array<string>(2) })).toThrow(
    RangeError,
  );
  expect(() =>
    createInteractionController({
      ...options,
      onFocusChange: 1,
    } as unknown as InteractionControllerOptions),
  ).toThrow(RangeError);

  const invalidate = vi.fn();
  const listener = vi.fn();
  const controller = createInteractionController({
    snapshot,
    selection: ['b'],
    hover: null,
    invalidate,
  });
  controller.subscribe(listener);
  const a = hitFor(controller, 'a');
  const b = hitFor(controller, 'b');
  const badHits: unknown[] = [
    null,
    { ...a, worldPoint: null },
    { ...a, address: null },
    { ...a, containerId: 'wrong' },
    { ...a, face: 'left' },
    { ...b, kind: 'node' },
    { ...b, landmarkKind: 'wrong' },
    { ...hitFor(controller, 'root'), fragmentIndex: -1 },
    { kind: 'background', worldPoint: { ...worldPoint, z: -1 } },
  ];
  for (const hit of badHits) {
    expect(() => controller.applyHoverHit(hit as PickResult)).toThrow(RangeError);
    expect(() => controller.applyClickHit(hit as PickResult)).toThrow(RangeError);
  }
  const invalidScenes: SceneSnapshot[] = [
    { ...snapshot, fragments: [] },
    { ...snapshot, containers: [{ id: 'root', parentId: 'root' }] },
    { ...snapshot, nodes: [{ ...snapshot.nodes[0]!, id: 'root' }] },
  ];
  for (const invalid of invalidScenes) {
    expect(() => controller.setScene(invalid)).toThrow(RangeError);
  }
  const before = controller.selection;
  const highlights = controller.getHighlights();
  expect(() =>
    controller.sync({ selection: ['a'], hover: 123 } as unknown as ControlledInteractionState),
  ).toThrow(RangeError);
  expect(() => controller.select('a', 'invalid' as never)).toThrow(RangeError);
  expect(() => controller.setFocus('unknown')).toThrow(RangeError);
  expect(() => controller.setHover(null, 'invalid' as never)).toThrow(RangeError);
  expect(controller.selection).toBe(before);
  expect(controller.getHighlights()).toBe(highlights);
  expect(controller.snapshot).toBe(snapshot);
  expect(listener).not.toHaveBeenCalled();
  expect(invalidate).not.toHaveBeenCalled();
});

it('rejects detached target reads and commits while preserving the previous state', () => {
  const snapshot = packScene(sampleScene());
  const controller = createInteractionController({ snapshot, defaultSelection: ['b'] });
  const a = hitFor(controller, 'a');
  const b = controller.getTarget('b');
  if (b?.kind !== 'landmark') {
    throw new Error('Missing fixture landmark');
  }
  const previous = controller.selection;
  const highlights = controller.getHighlights();
  const buffer = snapshot.chunks[b.address.chunk]!.landmarks.entityIndex.buffer;
  structuredClone(buffer, { transfer: [buffer] });
  expect(() => controller.setScene(snapshot)).toThrow(RangeError);
  expect(() => controller.getTarget('b')).toThrow(RangeError);
  expect(() => controller.setHover('a')).toThrow(RangeError);
  expect(() => controller.select('a', 'add')).toThrow(RangeError);

  const remainingBuffers = getTransferList(snapshot).filter((value) => value !== buffer);
  structuredClone(remainingBuffers, { transfer: remainingBuffers });
  expect(() => controller.applyHoverHit(a)).toThrow(RangeError);
  expect(() => controller.select('a')).toThrow(RangeError);
  expect(controller.selection).toBe(previous);
  expect(controller.hoveredId).toBeNull();
  expect(controller.getHighlights()).toBe(highlights);
});

it('accepts prototype-like IDs and exposes frozen target descriptors', () => {
  const scene = withNeighbor(withNeighbor(sampleScene(), '__proto__'), 'constructor');
  const controller = createInteractionController({
    snapshot: packScene(scene),
    defaultSelection: ['__proto__', 'constructor'],
  });
  expect(controller.selection).toEqual(['__proto__', 'constructor']);
  expect(controller.getTarget('__proto__')).toMatchObject({ id: '__proto__', kind: 'node' });
  expect(controller.getTarget('constructor')).toMatchObject({ id: 'constructor', kind: 'node' });
  const container = controller.getTarget('root');
  expect(container).toMatchObject({ id: 'root', kind: 'container', fragmentIds: ['ground'] });
  expect(Object.isFrozen(container)).toBe(true);
  if (container?.kind !== 'container') {
    throw new Error('Missing fixture container');
  }
  expect(Object.isFrozen(container.fragmentIds)).toBe(true);
  expect(Object.isFrozen(container.fragmentIndices)).toBe(true);
  expect(controller.getTarget('toString')).toBeNull();
});
