import { expect, it, vi } from 'vitest';
import {
  compileWorldPack,
  createInteractionController,
  createViewportCamera,
  pick,
  Prisms,
  type BackgroundClickEvent,
  type FocusChangeEvent,
  type HoverChangeEvent,
  type InteractionController,
  type InteractionControllerOptions,
  type PickResult,
  type SelectionChangeEvent,
} from '../src/index.js';
import {
  buildFlatScene,
  buildSpatialIndex,
  getTransferList,
  packScene,
  type PlacedScene,
  type SceneSnapshot,
} from '../src/layout.js';
import {
  createInteractionControllerWithLifetime,
  dispatchInput,
  type GraphInstallation,
} from '../src/interaction/controller.js';
import { buildTargetIndex } from '../src/interaction/target-index.js';
import { sampleScene } from './scene-fixture.js';

const worldPoint = Object.freeze({ u: 0.5, v: 0.5, z: 0 });

it.each([
  { command: 'clearSelection', interaction: { defaultSelection: ['a'] } },
  { command: 'sync', interaction: { selection: ['a'] } },
  { command: 'setHover', interaction: { defaultHover: 'a' } },
])(
  'discards the first prepared frame when $command clears an initial ID',
  ({ command, interaction }) => {
    const { controller, presentation } = createInteractionControllerWithLifetime(
      { snapshot: null, interaction },
      () => true,
    );
    const installation = Object.freeze({}) as GraphInstallation;
    const targets = buildTargetIndex(packScene(sampleScene()));
    presentation.clear(installation);
    expect(presentation.stage(targets)).toMatchObject([{ id: 'a' }]);
    presentation.prepare(undefined);
    expect(presentation.isPrepared()).toBe(true);
    if (command === 'sync') {
      controller.sync({ installation, selection: [] });
    } else if (command === 'setHover') {
      controller.setHover(null);
    } else {
      controller.clearSelection();
    }
    expect(presentation.isPrepared()).toBe(false);
    presentation.commit();
    expect(controller.selection).toEqual([]);
    expect(controller.hoveredId).toBeNull();
    expect(presentation.stage(targets)).toEqual([]);
    presentation.prepare(undefined);
    presentation.commit();
    expect(controller.getTarget('a')).not.toBeNull();
    expect(controller.getHighlights()).toEqual([]);
  },
);

it('rejects a staged selection cleared before preparation', () => {
  const { controller, presentation } = createInteractionControllerWithLifetime(
    { snapshot: null, interaction: { defaultSelection: ['a'] } },
    () => true,
  );
  presentation.clear(Object.freeze({}) as GraphInstallation);
  presentation.stage(buildTargetIndex(packScene(sampleScene())));
  controller.clearSelection();
  expect(presentation.prepare(undefined)).toBe(false);
  expect(presentation.isPrepared()).toBe(false);
});

type SnapshotPickResult = Extract<PickResult, { storage: 'snapshot' }>;

function backgroundFor(snapshot: SceneSnapshot): SnapshotPickResult {
  return {
    storage: 'snapshot',
    kind: 'background',
    geometryRevision: snapshot.geometryRevision,
    worldPoint,
  };
}

function hitFor(controller: InteractionController, id: string): SnapshotPickResult {
  const target = controller.getTarget(id);
  if (target === null) {
    throw new Error(`Fixture is missing ${id}`);
  }
  const geometryRevision = controller.snapshot.geometryRevision;
  if (target.kind === 'container') {
    return {
      storage: 'snapshot',
      kind: 'container',
      id,
      geometryRevision,
      fragmentIndex: target.fragmentIndices[0]!,
      fragmentId: target.fragmentIds[0]!,
      worldPoint,
    };
  }
  if (target.kind === 'landmark') {
    return {
      storage: 'snapshot',
      kind: 'landmark',
      id,
      geometryRevision,
      landmarkKind: target.landmarkKind,
      containerId: target.containerId,
      fragmentId: target.fragmentId,
      fragmentIndex: target.fragmentIndex,
      address: target.address,
      face: 'top',
      worldPoint,
    };
  }
  return {
    storage: 'snapshot',
    kind: 'node',
    id,
    geometryRevision,
    containerId: target.containerId,
    fragmentId: target.fragmentId,
    fragmentIndex: target.fragmentIndex,
    address: target.address,
    worldPoint,
  };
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

it('rejects stale hits (including clones) after scene replacement with a new geometryRevision', () => {
  const scene = sampleScene();
  const before = packScene(scene, { geometryRevision: 0 });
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
  const oldHitClone = structuredClone(oldHit);
  const oldBackground = clickAt(before, -1, -1);
  const replacement = clickAt(moved, 2, 0.5);
  expect(oldHit).toMatchObject({ kind: 'node', id: 'a', geometryRevision: 0, address: { row: 0 } });
  expect(replacement).toMatchObject({
    kind: 'node',
    id: 'a',
    geometryRevision: 1,
    address: { row: 0 },
  });
  expect(clickAt(moved, 0.5, 0.5).kind).toBe('container');
  expect(oldBackground).toMatchObject({ kind: 'background', geometryRevision: 0 });

  const onBackgroundClick = vi.fn();
  const controller = createInteractionController({ snapshot: before, onBackgroundClick });
  controller.setScene(moved);
  expect(() => controller.applyHoverHit(oldHit)).toThrow(RangeError);
  expect(() => controller.applyClickHit(oldHit)).toThrow(RangeError);
  expect(() => controller.applyHoverHit(oldHitClone)).toThrow(RangeError);
  expect(() => controller.applyClickHit(oldHitClone)).toThrow(RangeError);
  expect(() => controller.applyClickHit({ ...oldHit })).toThrow(RangeError);
  expect(controller.hoveredId).toBeNull();
  expect(controller.selection).toEqual([]);
  controller.applyClickHit(replacement);
  expect(controller.selection).toEqual(['a']);
  expect(() => controller.applyClickHit(oldBackground)).toThrow(RangeError);
  expect(controller.selection).toEqual(['a']);
  expect(onBackgroundClick).not.toHaveBeenCalled();
});

it('applies uncontrolled hover, selection modes, container hits, clearSelection and background clicks in order', () => {
  const order: string[] = [];
  const onHoverChange = vi.fn<(event: HoverChangeEvent) => void>();
  const onSelectionChange = vi.fn((event: SelectionChangeEvent) => {
    order.push(`selection:${event.mode}`);
  });
  const onBackgroundClick = vi.fn((event: BackgroundClickEvent) => {
    order.push(`background:${event.clearRequested}:${event.source}`);
  });
  const onFocusChange = vi.fn<(event: FocusChangeEvent) => void>();
  const invalidate = vi.fn();
  const snapshot = packScene(sampleScene());
  const background = backgroundFor(snapshot);
  const controller = createInteractionController({
    snapshot,
    onHoverChange,
    onSelectionChange,
    onBackgroundClick,
    onFocusChange,
    invalidate,
  });
  const a = hitFor(controller, 'a');
  const b = hitFor(controller, 'b');
  const rootHit = hitFor(controller, 'root');
  controller.applyHoverHit(a);
  const once = controller.getHighlights();
  controller.applyHoverHit(a);
  expect(controller.getHighlights()).toBe(once);
  expect(controller.highlightRevision).toBe(1);
  expect(invalidate).toHaveBeenCalledTimes(1);

  controller.applyHoverHit(rootHit);
  expect(controller.hoveredId).toBe('root');
  expect(onHoverChange.mock.lastCall?.[0]).toMatchObject({
    previousId: 'a',
    previous: { kind: 'node', id: 'a' },
    next: { kind: 'container', id: 'root', fragmentIds: ['ground'] },
    hit: rootHit,
    source: 'pointer',
  });
  controller.applyClickHit(rootHit);
  expect(controller.selection).toEqual(['root']);
  expect(onSelectionChange.mock.lastCall?.[0].hit).toBe(rootHit);
  controller.setHover(null);
  expect(controller.hoveredId).toBeNull();
  expect(onHoverChange.mock.lastCall?.[0]).toMatchObject({
    previousId: 'root',
    next: null,
    hit: null,
    source: 'programmatic',
  });

  controller.applyHoverHit(a);
  controller.applyHoverHit(background);
  expect(controller.hoveredId).toBeNull();
  expect(onHoverChange.mock.lastCall?.[0]).toMatchObject({
    previousId: 'a',
    next: null,
    source: 'pointer',
  });
  expect(onHoverChange.mock.lastCall?.[0].hit).toBe(background);

  controller.applyClickHit(a);
  expect(controller.getHighlights().map(({ id, roles }) => [id, roles])).toEqual([
    ['a', ['selected']],
  ]);
  expect(onSelectionChange.mock.lastCall?.[0]).toMatchObject({
    target: { kind: 'node', id: 'a' },
    hit: a,
  });
  controller.applyClickHit(b, 'toggle');
  expect(controller.selection).toEqual(['a', 'b']);
  controller.applyClickHit(b, 'toggle');
  expect(controller.selection).toEqual(['a']);
  controller.applyClickHit(b, 'add');
  expect(controller.selection).toEqual(['a', 'b']);
  controller.applyClickHit(b, 'add');
  expect(controller.selection).toEqual(['a', 'b']);
  controller.select('a', 'remove');
  expect(controller.selection).toEqual(['b']);
  // Removing an unselected ID is a no-op (must not add).
  controller.select('a', 'remove');
  expect(controller.selection).toEqual(['b']);
  expect(onSelectionChange.mock.lastCall?.[0].hit).toBeNull();
  controller.clearSelection();
  expect(controller.selection).toEqual([]);
  expect(onSelectionChange.mock.lastCall?.[0]).toEqual({
    previous: ['b'],
    next: [],
    target: null,
    hit: null,
    mode: 'replace',
    source: 'programmatic',
  });
  // No-op clearSelection when already empty.
  const callsBeforeEmptyClear = onSelectionChange.mock.calls.length;
  controller.clearSelection();
  expect(onSelectionChange.mock.calls.length).toBe(callsBeforeEmptyClear);

  controller.applyClickHit(a);
  expect(controller.selection).toEqual(['a']);
  controller.applyClickHit(background, 'toggle');
  expect(controller.selection).toEqual(['a']);
  controller.applyClickHit(background);
  expect(controller.selection).toEqual([]);
  controller.applyClickHit(background, 'replace', 'keyboard');
  expect(order).toEqual([
    'selection:replace',
    'selection:replace',
    'selection:toggle',
    'selection:toggle',
    'selection:add',
    'selection:remove',
    'selection:replace',
    'selection:replace',
    'background:false:pointer',
    'selection:replace',
    'background:true:pointer',
    'background:false:keyboard',
  ]);
  expect(onBackgroundClick.mock.calls[1]?.[0]).toEqual({
    previousSelection: ['a'],
    clearRequested: true,
    worldPoint,
    source: 'pointer',
  });
  expect(Object.isFrozen(onBackgroundClick.mock.calls[1]?.[0].worldPoint)).toBe(true);

  controller.setFocus('a');
  controller.setFocus('a');
  expect(onFocusChange).toHaveBeenCalledTimes(1);
  expect(onFocusChange.mock.lastCall?.[0]).toMatchObject({
    previous: null,
    next: { kind: 'node', id: 'a' },
    source: 'programmatic',
  });
  controller.setFocus(null);
  expect(onFocusChange).toHaveBeenCalledTimes(2);
  expect(onFocusChange.mock.lastCall?.[0]).toMatchObject({
    previous: { kind: 'node', id: 'a' },
    next: null,
    source: 'programmatic',
  });
});

it.each(['prototype', 'own'])('reads %s interaction options once by name', (kind) => {
  const snapshot = packScene(sampleScene());
  const fields = {
    snapshot,
    defaultSelection: ['a'],
    defaultHover: 'b',
    invalidate: vi.fn(),
    onSelectionChange: vi.fn(),
    onHoverChange: vi.fn(),
    onFocusChange: vi.fn(),
    onBackgroundClick: vi.fn(),
  };
  class Options {
    declare readonly snapshot: SceneSnapshot;
  }
  const options = new Options();
  const source = kind === 'prototype' ? Options.prototype : options;
  const reads: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(source, key, {
      get() {
        reads.push(key);
        return value;
      },
    });
  }
  const controller = createInteractionController(options);
  expect(controller.selection).toEqual(['a']);
  expect(controller.hoveredId).toBe('b');
  controller.setFocus('a');
  controller.setHover(null);
  controller.applyClickHit(backgroundFor(snapshot));
  expect(fields.invalidate).toHaveBeenCalledTimes(3);
  expect(fields.onSelectionChange).toHaveBeenCalledOnce();
  expect(fields.onHoverChange).toHaveBeenCalledOnce();
  expect(fields.onFocusChange).toHaveBeenCalledOnce();
  expect(fields.onBackgroundClick).toHaveBeenCalledOnce();
  expect(reads.sort()).toEqual(Object.keys(fields).sort());
});

it('treats controlled changes as requests and observes invisible changes without invalidating', () => {
  const onSelectionChange = vi.fn<(event: SelectionChangeEvent) => void>();
  const onHoverChange = vi.fn<(event: HoverChangeEvent) => void>();
  const invalidate = vi.fn();
  const subscribe = vi.fn();
  const snapshot = packScene(sampleScene());
  const background = backgroundFor(snapshot);
  const providedSelection = ['a', 'a'];
  const controller = createInteractionController({
    snapshot,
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

  const bHit = hitFor(controller, 'b');
  controller.applyClickHit(bHit);
  expect(onSelectionChange.mock.lastCall?.[0]).toMatchObject({
    previous: ['a'],
    next: ['b'],
    hit: bHit,
    mode: 'replace',
    source: 'pointer',
  });
  controller.clearSelection('keyboard');
  expect(onSelectionChange.mock.lastCall?.[0]).toEqual({
    previous: ['a'],
    next: [],
    target: null,
    hit: null,
    mode: 'replace',
    source: 'keyboard',
  });
  controller.applyHoverHit(background);
  expect(onHoverChange).toHaveBeenCalledExactlyOnceWith({
    previousId: 'missing',
    previous: null,
    next: null,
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
  controller.sync({ selection: syncedSelection, hover: null });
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
  expect(onSelectionChange).toHaveBeenCalledTimes(2);
  expect(onHoverChange).toHaveBeenCalledTimes(1);
});

it('commits one controlled selection and hover after all host fields are read', () => {
  const controller = createInteractionController({
    snapshot: packScene(sampleScene()),
    selection: ['a'],
    hover: null,
  });
  const selection = ['a'];
  let reads = 0;
  Object.defineProperty(selection, 0, {
    get() {
      reads++;
      controller.sync({ selection: ['b'], hover: 'b' });
      return 'a';
    },
  });
  controller.sync({ selection, hover: 'a' });
  expect(reads).toBe(1);
  expect(controller.selection).toEqual(['a']);
  expect(controller.hoveredId).toBe('a');
  expect(controller.getHighlights()).toMatchObject([{ id: 'a', roles: ['selected', 'hovered'] }]);
});

it('services synchronous controlled commits before a background callback that throws', () => {
  const order: string[] = [];
  const snapshot = packScene(sampleScene());
  const background = backgroundFor(snapshot);
  const controller = createInteractionController({
    snapshot,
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
      expect(event.source).toBe('pointer');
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

  // 1. Reentrant commit inside a throwing user callback still flushes invalidate and subscribers
  //    while cancelling remaining queued user callbacks and rethrowing the original error.
  const syncThrowOrder: string[] = [];
  const syncThrowCtrl = createInteractionController({
    snapshot,
    selection: ['a'],
    invalidate: () => syncThrowOrder.push(`invalidate:${syncThrowCtrl.selection.join()}`),
    onSelectionChange(event) {
      syncThrowOrder.push('selection');
      syncThrowCtrl.sync({ selection: event.next });
      throw new Error('post-sync failure');
    },
    onBackgroundClick() {
      syncThrowOrder.push('background');
    },
  });
  syncThrowCtrl.subscribe(() => syncThrowOrder.push(`subscribe:${syncThrowCtrl.selection.join()}`));
  expect(() => syncThrowCtrl.applyClickHit(background)).toThrow('post-sync failure');
  expect(syncThrowCtrl.selection).toEqual([]);
  expect(syncThrowOrder).toEqual(['selection', 'invalidate:', 'subscribe:']);

  // 2. Throwing invalidate still notifies subscribers, cancels queued user callbacks, and rethrows.
  const invThrowOrder: string[] = [];
  const invThrowCtrl = createInteractionController({
    snapshot,
    invalidate() {
      invThrowOrder.push('invalidate');
      throw new Error('invalidate failure');
    },
    onSelectionChange() {
      invThrowOrder.push('selection');
    },
  });
  invThrowCtrl.subscribe(() => invThrowOrder.push(`subscribe:${invThrowCtrl.selection.join()}`));
  expect(() => invThrowCtrl.select('a')).toThrow('invalidate failure');
  expect(invThrowOrder).toEqual(['invalidate', 'subscribe:a']);

  // 3. First subscriber committing and throwing still notifies sibling subscribers and invalidates.
  const subThrowOrder: string[] = [];
  const subThrowCtrl = createInteractionController({
    snapshot,
    invalidate: () => subThrowOrder.push(`invalidate:${subThrowCtrl.selection.join()}`),
  });
  subThrowCtrl.subscribe(() => {
    subThrowOrder.push(`sub1:${subThrowCtrl.selection.join()}`);
    if (subThrowCtrl.selection[0] === 'a') {
      subThrowCtrl.select('b');
      throw new Error('subscriber failure');
    }
  });
  subThrowCtrl.subscribe(() => subThrowOrder.push(`sub2:${subThrowCtrl.selection.join()}`));
  expect(() => subThrowCtrl.select('a')).toThrow('subscriber failure');
  expect(subThrowCtrl.selection).toEqual(['b']);
  expect(subThrowOrder).toEqual([
    'invalidate:a',
    'sub1:a',
    'sub2:b',
    'invalidate:b',
    'sub1:b',
    'sub2:b',
  ]);

  // 4. An oscillating subscriber that always mutates and throws terminates cleanly with the first error.
  let oscCalls = 0;
  const oscCtrl = createInteractionController({ snapshot });
  const unsubOsc = oscCtrl.subscribe(() => {
    oscCalls++;
    oscCtrl.select(oscCtrl.selection[0] === 'a' ? 'b' : 'a');
    throw new Error(`osc-${oscCalls}`);
  });
  expect(() => oscCtrl.select('a')).toThrow('osc-1');
  expect(oscCalls).toBeGreaterThan(1);
  expect(oscCalls).toBeLessThanOrEqual(10);
  unsubOsc();
  oscCtrl.select('a');
  expect(oscCtrl.selection).toEqual(['a']);

  // 5. applyClickHit reads hit.worldPoint once before commit (immune to TOCTOU getters).
  let wpReads = 0;
  const singleReadHit: PickResult = {
    storage: 'snapshot',
    kind: 'background',
    geometryRevision: snapshot.geometryRevision,
    get worldPoint() {
      if (++wpReads > 1) {
        throw new Error('worldPoint read twice');
      }
      return { u: 4, v: 5, z: 0 };
    },
  };
  const onBg = vi.fn();
  const singleReadCtrl = createInteractionController({
    snapshot,
    defaultSelection: ['a'],
    onBackgroundClick: onBg,
  });
  singleReadCtrl.applyClickHit(singleReadHit);
  expect(wpReads).toBe(1);
  expect(singleReadCtrl.selection).toEqual([]);
  expect(onBg).toHaveBeenCalledWith({
    worldPoint: { u: 4, v: 5, z: 0 },
    previousSelection: ['a'],
    clearRequested: true,
    source: 'pointer',
  });

  // 6. applyHoverHit reads entity hit.worldPoint, hit.address, and hit.face once.
  const baseNodeHit = hitFor(singleReadCtrl, 'a');
  if (baseNodeHit.kind !== 'node') {
    throw new Error('Missing fixture node hit');
  }
  let nodeWpReads = 0;
  let addressReads = 0;
  let faceReads = 0;
  const singleReadNodeHit: PickResult = {
    storage: 'snapshot',
    kind: 'node',
    id: baseNodeHit.id,
    geometryRevision: baseNodeHit.geometryRevision,
    containerId: baseNodeHit.containerId,
    fragmentId: baseNodeHit.fragmentId,
    fragmentIndex: baseNodeHit.fragmentIndex,
    get address() {
      addressReads++;
      return baseNodeHit.address;
    },
    get worldPoint() {
      nodeWpReads++;
      return baseNodeHit.worldPoint;
    },
    get face() {
      faceReads++;
      return 'top' as const;
    },
  };
  singleReadCtrl.applyHoverHit(singleReadNodeHit);
  expect({ nodeWpReads, addressReads, faceReads }).toEqual({
    nodeWpReads: 1,
    addressReads: 1,
    faceReads: 1,
  });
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

  // Per-subscription tokens: unsubscribing is idempotent and removes only its own registration
  // even when the same function is subscribed multiple times or re-subscribed later.
  const subCtrl = createInteractionController({ snapshot: packScene(sampleScene()) });
  const sharedFn = vi.fn();
  const u1 = subCtrl.subscribe(sharedFn);
  u1();
  u1();
  subCtrl.select('a');
  expect(sharedFn).toHaveBeenCalledTimes(0);

  const u2 = subCtrl.subscribe(sharedFn);
  u1();
  subCtrl.select('b');
  expect(sharedFn).toHaveBeenCalledTimes(1);
  u2();

  const c1 = subCtrl.subscribe(sharedFn);
  const c2 = subCtrl.subscribe(sharedFn);
  c1();
  subCtrl.select('a');
  expect(sharedFn).toHaveBeenCalledTimes(2);
  c2();
  subCtrl.select('b');
  expect(sharedFn).toHaveBeenCalledTimes(2);

  const r1 = subCtrl.subscribe(sharedFn);
  const r2 = subCtrl.subscribe(sharedFn);
  r2();
  const r3 = subCtrl.subscribe(sharedFn);
  r1();
  subCtrl.select('a');
  expect(sharedFn).toHaveBeenCalledTimes(3);
  r3();
  subCtrl.select('b');
  expect(sharedFn).toHaveBeenCalledTimes(3);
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
  expect(onHoverChange.mock.lastCall?.[0].next?.id).toBe('b');
});

it('refreshes subscribers when scene metadata changes with stable highlights and invalidates when highlighted geometry moves', () => {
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

  // Moving a highlighted target must advance highlightRevision and invalidate.
  controller.setScene(
    packScene(
      {
        ...scene,
        placements: scene.placements.map((p) => (p.entityId === 'a' ? { ...p, u: 1.5 } : p)),
      },
      { geometryRevision: 8 },
    ),
  );
  expect(controller.highlightRevision).toBe(revision + 1);
  expect(invalidate).toHaveBeenCalledTimes(1);
  expect(controller.getHighlights()[0]?.bounds.minU).toBe(1.5);

  // Changing landmarkKind on a highlighted landmark must also invalidate.
  controller.setFocus('b');
  invalidate.mockClear();
  const landmarkRev = controller.highlightRevision;
  controller.setScene(
    packScene(
      {
        ...scene,
        landmarks: scene.landmarks.map((l) => ({ ...l, kind: 'beacon' })),
      },
      { geometryRevision: 9 },
    ),
  );
  expect(controller.highlightRevision).toBe(landmarkRev + 1);
  expect(invalidate).toHaveBeenCalledTimes(1);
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
    hit: null,
  });
  expect(onFocusChange.mock.lastCall?.[0]).toMatchObject({
    previous: { kind: 'node', id: 'a' },
    next: null,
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
    next: { kind: 'landmark', id: 'b' },
  });
});

it('merges roles in deterministic render order and exposes exact Float64 bounds on targets and highlights', () => {
  const base = sampleScene();
  const snapshot = packScene({
    ...base,
    origin: { u: 1e6, v: 1e6 },
    containers: [
      { id: 'root', parentId: null },
      { id: 'sub', parentId: 'root' },
    ],
    fragments: [
      { ...base.fragments[0]!, u: 1e6, v: 1e6 },
      {
        fragmentId: 'ground-sub',
        role: 'primary',
        logicalContainerId: 'sub',
        spatialHostId: 'root',
        u: 1e6 + 0.5,
        v: 1e6 + 0.5,
        spanU: 1,
        spanV: 1,
      },
    ],
    nodes: [
      { id: 'a', containerId: 'root', footprint: [2 ** 24 + 3, 1] },
      { id: 'a2', containerId: 'root', footprint: [1, 1] },
    ],
    landmarks: [
      ...base.landmarks,
      { id: 'b2', containerId: 'root', kind: 'marker', footprint: [1, 1] },
    ],
    placements: [
      ...base.placements.map((placement) => ({
        ...placement,
        u: 1e6 + placement.u,
        v: 1e6 + placement.v,
        heightEnvelope: placement.entityId === 'a' ? 6 : placement.heightEnvelope,
      })),
      { entityId: 'a2', fragmentId: 'ground', u: 1e6 + 1, v: 1e6, baseZ: 0, heightEnvelope: 1 },
      { entityId: 'b2', fragmentId: 'ground', u: 1e6 + 2, v: 1e6, baseZ: 0, heightEnvelope: 1 },
    ],
    edges: [],
    routes: [],
  });
  const invalidate = vi.fn();
  const controller = createInteractionController({
    snapshot,
    selection: ['sub', 'root', 'b2', 'b', 'a2', 'a'],
    defaultHover: 'a',
    invalidate,
  });
  controller.setFocus('a');
  const highlights = controller.getHighlights();
  // Deterministic order: chunk ascending, nodes before landmarks within a chunk, row ascending, then containers.
  expect(highlights.map((h) => h.id)).toEqual(['b', 'a', 'a2', 'b2', 'root', 'sub']);
  const expectedABounds = {
    minU: 1e6,
    minV: 1e6,
    minZ: 0,
    maxU: 1e6 + (2 ** 24 + 3),
    maxV: 1e6 + 1,
    maxHeightZ: 6,
  };
  const expectedRootBounds = {
    minU: 1e6,
    minV: 1e6,
    minZ: 0,
    maxU: 1e6 + 2,
    maxV: 1e6 + 2,
    maxHeightZ: 0,
  };
  expect(highlights[1]).toMatchObject({
    storage: 'snapshot',
    kind: 'node',
    id: 'a',
    roles: ['selected', 'hovered', 'focused'],
    bounds: expectedABounds,
  });
  expect(highlights[4]).toMatchObject({
    storage: 'snapshot',
    kind: 'container',
    id: 'root',
    fragmentIndices: [0],
    bounds: expectedRootBounds,
  });
  expect(controller.getTarget('a')?.bounds).toEqual(expectedABounds);
  expect(controller.getTarget('root')?.bounds).toEqual(expectedRootBounds);
  expect(Object.isFrozen(controller.getTarget('a')?.bounds)).toBe(true);
  expect(Object.isFrozen(highlights)).toBe(true);
  for (const target of highlights) {
    expect(Object.isFrozen(target)).toBe(true);
    expect(Object.isFrozen(target.roles)).toBe(true);
    expect(Object.isFrozen(target.bounds)).toBe(true);
  }
  const revision = controller.highlightRevision;
  controller.sync({ selection: ['b', 'a', 'a2', 'b2', 'root', 'sub'] });
  expect(controller.highlightRevision).toBe(revision);
  expect(controller.getHighlights()).toBe(highlights);
  expect(invalidate).toHaveBeenCalledTimes(1);

  // Incremental binary-search patching must preserve exact order for landmarks after nodes in the
  // same chunk (b2 after a2) and between multiple containers (root before sub).
  controller.sync({ selection: ['b', 'a', 'a2', 'sub'] });
  controller.setHover('b2');
  expect(controller.getHighlights().map((h) => h.id)).toEqual(['b', 'a', 'a2', 'b2', 'sub']);
  controller.sync({ selection: ['b', 'a', 'a2', 'b2', 'sub'] });
  controller.setHover('root');
  expect(controller.getHighlights().map((h) => h.id)).toEqual([
    'b',
    'a',
    'a2',
    'b2',
    'root',
    'sub',
  ]);
  controller.setHover(null);
  expect(controller.getHighlights().map((h) => h.id)).toEqual(['b', 'a', 'a2', 'b2', 'sub']);

  // Length-diff-1 replacements that change > 1 ID (e.g. ['a', 'b'] -> ['root'] and ['a'] -> ['b', 'root'])
  // must reject single-delta patching and rebuild both highlights and selectionSet accurately.
  const replaceCtrl = createInteractionController({ snapshot, defaultSelection: ['a', 'b'] });
  replaceCtrl.select('root', 'replace');
  expect(replaceCtrl.getHighlights().map((h) => h.id)).toEqual(['root']);
  replaceCtrl.select('a', 'toggle');
  expect(replaceCtrl.selection).toEqual(['root', 'a']);
  expect(replaceCtrl.getHighlights().map((h) => h.id)).toEqual(['a', 'root']);

  controller.setFocus(null);
  controller.sync({ selection: ['a', 'b'] });
  controller.sync({ selection: ['root'] });
  expect(controller.getHighlights().map((h) => h.id)).toEqual(['root']);
  controller.sync({ selection: ['b', 'a2'] });
  expect(controller.getHighlights().map((h) => h.id)).toEqual(['b', 'a2']);
});

it('patches hover and focus highlights incrementally with large selections', () => {
  const snapshot = packScene(buildFlatScene({ nodeCount: 5_000 }));
  const landmarkId = snapshot.landmarks[0]!.id;
  const allNodes = snapshot.nodes.map((n) => n.id);
  const controller = createInteractionController({ snapshot, defaultSelection: allNodes });
  const initialHighlights = controller.getHighlights();
  const initialOrder = initialHighlights.map((h) => h.id);
  expect(initialHighlights).toHaveLength(5_000);
  const untouchedBefore = initialHighlights[2_500]!;

  // Warmup + measure 200 hover transitions across a 5,000-node selection (including wraparound 99 -> 0).
  for (let i = 0; i < 40; i++) {
    controller.setHover(allNodes[i]!);
  }
  const before = performance.now();
  for (let i = 0; i < 200; i++) {
    controller.setHover(allNodes[i % 100]!);
  }
  const elapsed = performance.now() - before;
  const afterHighlights = controller.getHighlights();
  expect(afterHighlights).toHaveLength(5_000);
  // Full deterministic order must survive multi-target highlight patches.
  expect(afterHighlights.map((h) => h.id)).toEqual(initialOrder);
  // Unchanged selected targets reuse their exact frozen object instances.
  expect(afterHighlights[2_500]).toBe(untouchedBefore);
  expect(afterHighlights.find((h) => h.id === allNodes[99])?.roles).toEqual([
    'selected',
    'hovered',
  ]);
  expect(elapsed).toBeLessThan(100);

  // Backward focus jump across selected targets preserves full order and roles.
  controller.setFocus(allNodes[99]!);
  controller.setFocus(allNodes[0]!);
  const afterFocus = controller.getHighlights();
  expect(afterFocus.map((h) => h.id)).toEqual(initialOrder);
  expect(afterFocus.find((h) => h.id === allNodes[0])?.roles).toEqual(['selected', 'focused']);
  expect(afterFocus.find((h) => h.id === allNodes[99])?.roles).toEqual(['selected', 'hovered']);

  // Inserting and removing unselected landmark and container targets preserves render order.
  controller.setHover(landmarkId);
  controller.setFocus('root');
  const withUnselected = controller.getHighlights();
  expect(withUnselected).toHaveLength(5_002);
  expect(withUnselected.at(-1)).toMatchObject({
    kind: 'container',
    id: 'root',
    roles: ['focused'],
  });
  expect(withUnselected.find((h) => h.id === landmarkId)).toMatchObject({
    kind: 'landmark',
    id: landmarkId,
    roles: ['hovered'],
  });
  controller.setHover(null);
  controller.setFocus(null);
  expect(controller.getHighlights().map((h) => h.id)).toEqual(initialOrder);

  // Controlled ghost-to-ghost hover no-op returns null from patchHighlights without bumping revision,
  // and syncing back event.next preserves selection array identity for O(1) hover fast-path.
  let proposed: readonly string[] | null = null;
  const controlled = createInteractionController({
    snapshot,
    selection: [],
    hover: 'ghost-1',
    onSelectionChange: (event) => {
      proposed = event.next;
    },
  });
  const ghostRev = controlled.highlightRevision;
  const ghostHighlights = controlled.getHighlights();
  controlled.sync({ hover: 'ghost-2' });
  expect(controlled.highlightRevision).toBe(ghostRev);
  expect(controlled.getHighlights()).toBe(ghostHighlights);

  controlled.select(allNodes[0]!);
  expect(proposed).not.toBeNull();
  controlled.sync({ selection: proposed!, hover: allNodes[1]! });
  expect(controlled.selection).toBe(proposed);
  controlled.sync({ selection: proposed!, hover: allNodes[2]! });
  expect(controlled.selection).toBe(proposed);
  expect(controlled.hoveredId).toBe(allNodes[2]);

  // Host-owned equal selection arrays (e.g. React state) must reuse the internal frozen selection
  // and incremental highlight patching without aliasing caller memory or bypassing validation.
  const hostCopy = [allNodes[0]!];
  controlled.sync({ selection: hostCopy, hover: allNodes[3]! });
  expect(controlled.selection).toBe(proposed);
  hostCopy[0] = allNodes[4]!;
  expect(controlled.selection).toEqual([allNodes[0]!]);
  expect(() => controlled.sync({ selection: Array<string>(1), hover: allNodes[4]! })).toThrow(
    RangeError,
  );
  expect(() => controlled.sync({ selection: null as never, hover: allNodes[4]! })).toThrow(
    RangeError,
  );
  expect(() =>
    controlled.sync({ selection: { 0: allNodes[0]!, length: 1 } as never, hover: allNodes[4]! }),
  ).toThrow(RangeError);

  const largeHostSelection = [...allNodes];
  controlled.sync({ selection: largeHostSelection, hover: null });
  const largeSelectionRef = controlled.selection;
  const largeUntouched = controlled.getHighlights()[2_500]!;
  const syncBefore = performance.now();
  for (let i = 0; i < 200; i++) {
    controlled.sync({ selection: largeHostSelection, hover: allNodes[i % 100]! });
  }
  expect(performance.now() - syncBefore).toBeLessThan(100);
  expect(controlled.selection).toBe(largeSelectionRef);
  expect(controlled.getHighlights()[2_500]).toBe(largeUntouched);

  // Single-ID selection add/remove/toggle incrementally patches highlights without O(K log K) rebuilds
  // or cloning the selection chunk-count Map.
  const uncontrolledLarge = createInteractionController({
    snapshot,
    defaultSelection: allNodes,
  });
  const untouchedBeforeDelta = uncontrolledLarge.getHighlights()[2_500]!;
  const OriginalMap = globalThis.Map;
  let mapConstructs = 0;
  globalThis.Map = new Proxy(OriginalMap, {
    construct(target, args, newTarget) {
      mapConstructs++;
      return Reflect.construct(target, args, newTarget) as Map<unknown, unknown>;
    },
  });
  const deltaBefore = performance.now();
  try {
    for (let i = 0; i < 40; i++) {
      const id = allNodes[i]!;
      uncontrolledLarge.select(id, 'remove');
      uncontrolledLarge.select(id, 'add');
      uncontrolledLarge.select(id, 'toggle');
      uncontrolledLarge.select(id, 'toggle');
    }
  } finally {
    globalThis.Map = OriginalMap;
  }
  expect(mapConstructs).toBe(0);
  expect(performance.now() - deltaBefore).toBeLessThan(150);
  expect(uncontrolledLarge.selection.length).toBe(allNodes.length);
  expect(uncontrolledLarge.getHighlights()[2_500]).toBe(untouchedBeforeDelta);
  expect(uncontrolledLarge.getHighlights().map((h) => h.id)).toEqual(initialOrder);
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
  const root = hitFor(controller, 'root');
  const badHits: unknown[] = [
    null,
    { ...a, storage: undefined },
    { ...a, storage: 'pyramid' },
    { ...a, worldPoint: null },
    { ...a, address: null },
    { ...a, containerId: 'wrong' },
    { ...a, face: 'left' },
    { ...a, geometryRevision: 99 },
    { ...b, kind: 'node' },
    { ...b, landmarkKind: 'wrong' },
    { ...root, fragmentIndex: -1 },
    { ...root, fragmentId: 'wrong' },
    {
      storage: 'snapshot',
      kind: 'background',
      geometryRevision: 0,
      worldPoint: { ...worldPoint, z: -1 },
    },
    { storage: 'snapshot', kind: 'background', geometryRevision: 1, worldPoint },
  ];
  for (const hit of badHits) {
    expect(() => controller.applyHoverHit(hit as SnapshotPickResult)).toThrow(RangeError);
    expect(() => controller.applyClickHit(hit as SnapshotPickResult)).toThrow(RangeError);
  }
  const invalidScenes: SceneSnapshot[] = [
    { ...snapshot, fragments: [] },
    { ...snapshot, containers: [{ id: 'root', parentId: 'root' }] },
    { ...snapshot, nodes: [{ ...snapshot.nodes[0]!, id: 'root' }] },
    { ...snapshot, chunks: null as unknown as SceneSnapshot['chunks'] },
    { ...snapshot, chunks: undefined as unknown as SceneSnapshot['chunks'] },
    { ...snapshot, chunks: { length: 1e8 } as unknown as SceneSnapshot['chunks'] },
    { ...snapshot, chunks: Object.assign({ length: snapshot.chunks.length }, snapshot.chunks) },
  ];
  for (const invalid of invalidScenes) {
    expect(() => createInteractionController({ snapshot: invalid })).toThrow(RangeError);
    expect(() => controller.setScene(invalid)).toThrow(RangeError);
  }
  // Sparse chunk arrays must fail before allocating per-chunk Uint32Arrays.
  const sparseChunksScene: SceneSnapshot = {
    ...snapshot,
    chunks: Array<SceneSnapshot['chunks'][number]>(1e8),
  };
  const OriginalUint32Array = globalThis.Uint32Array;
  const allocatedLengths: number[] = [];
  globalThis.Uint32Array = new Proxy(OriginalUint32Array, {
    construct(target, args: [number], newTarget) {
      allocatedLengths.push(args[0]);
      return Reflect.construct(target, args, newTarget) as Uint32Array<ArrayBuffer>;
    },
  });
  try {
    expect(() => createInteractionController({ snapshot: sparseChunksScene })).toThrow(RangeError);
    expect(() => controller.setScene(sparseChunksScene)).toThrow(RangeError);
  } finally {
    globalThis.Uint32Array = OriginalUint32Array;
  }
  expect(allocatedLengths.every((len) => len < 1e8)).toBe(true);
  const before = controller.selection;
  const highlights = controller.getHighlights();
  expect(() => controller.sync({ selection: ['a'], hover: 123 } as never)).toThrow(RangeError);
  expect(() => controller.select('a', 'invalid' as never)).toThrow(RangeError);
  expect(() => controller.clearSelection('invalid' as never)).toThrow(RangeError);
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
  if (b?.kind !== 'landmark' || !b.address) {
    throw new Error('Missing fixture landmark');
  }
  const previous = controller.selection;
  const highlights = controller.getHighlights();
  const allBuffers = getTransferList(snapshot);
  const buffer = snapshot.chunks[b.address.chunk]!.landmarks.entityIndex.buffer;
  structuredClone(buffer, { transfer: [buffer] });
  expect(() => getTransferList(snapshot)).toThrow(RangeError);
  expect(() => controller.setScene(snapshot)).toThrow(RangeError);
  expect(() => controller.getTarget('b')).toThrow(RangeError);
  expect(() => controller.setHover('a')).toThrow(RangeError);
  expect(() => controller.select('a', 'add')).toThrow(RangeError);

  const remainingBuffers = allBuffers.filter((value) => value !== buffer);
  structuredClone(remainingBuffers, { transfer: remainingBuffers });
  expect(() => controller.applyHoverHit(a)).toThrow(RangeError);
  expect(() => controller.select('a')).toThrow(RangeError);
  expect(controller.selection).toBe(previous);
  expect(controller.hoveredId).toBeNull();
  expect(controller.getHighlights()).toBe(highlights);

  // Incremental add/remove refcounts per (chunk, table) must match full buildHighlights parity:
  // - incrementally adding a second node in the same chunk increments refcount so removing one still throws;
  // - incrementally adding the sole entity from [] tracks its table so subsequent hover throws;
  // - detaching only landmarks in a mixed chunk must not fail patches when only nodes remain selected.
  const sameChunkSnap = packScene(withNeighbor(sampleScene(), 'x'));
  const sameChunkCtrl = createInteractionController({
    snapshot: sameChunkSnap,
    selection: ['a'],
  });
  sameChunkCtrl.sync({ selection: ['a', 'x'] });
  const aTarget = sameChunkCtrl.getTarget('a');
  const xTarget = sameChunkCtrl.getTarget('x');
  if (
    aTarget?.kind !== 'node' ||
    !aTarget.address ||
    xTarget?.kind !== 'node' ||
    !xTarget.address
  ) {
    throw new Error('Missing fixture nodes');
  }
  expect(aTarget.address.chunk).toBe(xTarget.address.chunk);
  const aBuf = sameChunkSnap.chunks[aTarget.address.chunk]!.nodes.entityIndex.buffer;
  structuredClone(aBuf, { transfer: [aBuf] });
  expect(() => sameChunkCtrl.sync({ selection: ['a'] })).toThrow(RangeError);
  expect(sameChunkCtrl.selection).toEqual(['a', 'x']);

  const addedSoleSnap = packScene(sampleScene());
  const addedSoleCtrl = createInteractionController({ snapshot: addedSoleSnap });
  addedSoleCtrl.select('b', 'add');
  const bAdded = addedSoleCtrl.getTarget('b');
  if (bAdded?.kind !== 'landmark' || !bAdded.address) {
    throw new Error('Missing fixture landmark');
  }
  const bAddedBuf = addedSoleSnap.chunks[bAdded.address.chunk]!.landmarks.entityIndex.buffer;
  structuredClone(bAddedBuf, { transfer: [bAddedBuf] });
  expect(() => addedSoleCtrl.setHover('a')).toThrow(RangeError);

  const mixedBase = sampleScene();
  const mixedSnap = packScene({
    ...mixedBase,
    landmarks: [
      ...mixedBase.landmarks,
      { id: 'lm-same', containerId: 'root', kind: 'marker', footprint: [1, 1] },
    ],
    placements: [
      ...mixedBase.placements,
      { entityId: 'lm-same', fragmentId: 'ground', u: 2, v: 2, baseZ: 0, heightEnvelope: 1 },
    ],
  });
  const mixedCtrl = createInteractionController({
    snapshot: mixedSnap,
    selection: ['a', 'lm-same'],
  });
  const mixedNode = mixedCtrl.getTarget('a');
  const mixedLm = mixedCtrl.getTarget('lm-same');
  if (
    mixedNode?.kind !== 'node' ||
    !mixedNode.address ||
    mixedLm?.kind !== 'landmark' ||
    !mixedLm.address
  ) {
    throw new Error('Missing mixed-chunk entities');
  }
  expect(mixedNode.address.chunk).toBe(mixedLm.address.chunk);
  const mixedLmBuf = mixedSnap.chunks[mixedLm.address.chunk]!.landmarks.entityIndex.buffer;
  structuredClone(mixedLmBuf, { transfer: [mixedLmBuf] });
  mixedCtrl.sync({ selection: ['a'] });
  mixedCtrl.setHover('root');
  expect(mixedCtrl.selection).toEqual(['a']);
  expect(mixedCtrl.getHighlights().map((h) => h.id)).toEqual(['a', 'root']);

  const crossChunkSnap = packScene(sampleScene());
  const crossChunkCtrl = createInteractionController({
    snapshot: crossChunkSnap,
    selection: ['a', 'b'],
  });
  const bTarget = crossChunkCtrl.getTarget('b');
  if (bTarget?.kind !== 'landmark' || !bTarget.address) {
    throw new Error('Missing fixture landmark');
  }
  const bBuf = crossChunkSnap.chunks[bTarget.address.chunk]!.landmarks.entityIndex.buffer;
  structuredClone(bBuf, { transfer: [bBuf] });
  crossChunkCtrl.sync({ selection: ['a'] });
  expect(crossChunkCtrl.selection).toEqual(['a']);
  expect(crossChunkCtrl.getHighlights().map((h) => h.id)).toEqual(['a']);

  const detachedSingleSnap = packScene(sampleScene());
  const detachedSingleCtrl = createInteractionController({
    snapshot: detachedSingleSnap,
    selection: ['b'],
  });
  const bSingle = detachedSingleCtrl.getTarget('b');
  if (bSingle?.kind !== 'landmark' || !bSingle.address) {
    throw new Error('Missing fixture landmark');
  }
  const bSingleBuf = detachedSingleSnap.chunks[bSingle.address.chunk]!.landmarks.entityIndex.buffer;
  structuredClone(bSingleBuf, { transfer: [bSingleBuf] });
  detachedSingleCtrl.sync({ selection: [] });
  expect(detachedSingleCtrl.selection).toEqual([]);
  expect(detachedSingleCtrl.getHighlights()).toEqual([]);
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
  expect(Object.isFrozen(container.bounds)).toBe(true);
  expect(controller.getTarget('toString')).toBeNull();
});

it('drops stale commits when snapshot or hit getters reenter setScene during commands', () => {
  function trapChunks(snapshot: SceneSnapshot, onRead: () => void): SceneSnapshot {
    let armed = false;
    const realChunks = snapshot.chunks;
    const wrapped = { ...snapshot };
    Object.defineProperty(wrapped, 'chunks', {
      enumerable: true,
      get() {
        if (armed) {
          armed = false;
          onRead();
        }
        return realChunks;
      },
    });
    return Object.assign(wrapped, {
      arm() {
        armed = true;
      },
    });
  }

  // 1. setFocus reentering setScene via snapshot getter must keep the newer scene.
  const sB = packScene(withNeighbor(sampleScene(), 'onlyB'));
  const focusEvents: FocusChangeEvent[] = [];
  const sA1 = trapChunks(packScene(sampleScene()), () => ctrl1.setScene(sB)) as SceneSnapshot & {
    arm(): void;
  };
  const ctrl1 = createInteractionController({
    snapshot: sA1,
    onFocusChange: (e) => focusEvents.push(e),
  });
  sA1.arm();
  ctrl1.setFocus('a');
  expect(ctrl1.snapshot).toBe(sB);
  expect(ctrl1.focusedId).toBeNull();
  expect(focusEvents).toEqual([]);

  // 2. setScene(sB) reentering setScene(sC) inside commit must keep sC.
  const sC = packScene(withNeighbor(sampleScene(), 'onlyC'));
  const sB2 = { ...packScene(sampleScene()) };
  const ctrl2 = createInteractionController({
    snapshot: packScene(sampleScene()),
    defaultSelection: ['a'],
  });
  // buildTargetIndex reads chunks once; commit's buildHighlights reads chunks again.
  const realChunksB2 = sB2.chunks;
  let chunkReads = 0;
  let reenteredB2 = false;
  Object.defineProperty(sB2, 'chunks', {
    enumerable: true,
    get() {
      if (++chunkReads === 2) {
        reenteredB2 = true;
        ctrl2.setScene(sC);
      }
      return realChunksB2;
    },
  });
  ctrl2.setScene(sB2);
  expect(reenteredB2).toBe(true);
  expect(ctrl2.snapshot).toBe(sC);

  // 3. select reentering setScene during targetFor must keep the newer scene and emit no stale event.
  const selEvents: SelectionChangeEvent[] = [];
  const sA3 = trapChunks(packScene(sampleScene()), () => ctrl3.setScene(sB)) as SceneSnapshot & {
    arm(): void;
  };
  const ctrl3 = createInteractionController({
    snapshot: sA3,
    onSelectionChange: (e) => selEvents.push(e),
  });
  sA3.arm();
  ctrl3.select('a');
  expect(ctrl3.snapshot).toBe(sB);
  expect(ctrl3.selection).toEqual([]);
  expect(selEvents).toEqual([]);

  // 4. setHover (uncontrolled and controlled) reentering setScene must keep the newer scene.
  for (const controlled of [false, true]) {
    const hoverEvents: HoverChangeEvent[] = [];
    const sA4 = trapChunks(packScene(sampleScene()), () => ctrl4.setScene(sB)) as SceneSnapshot & {
      arm(): void;
    };
    const ctrl4 = createInteractionController({
      snapshot: sA4,
      ...(controlled ? { hover: null } : {}),
      onHoverChange: (e) => hoverEvents.push(e),
    });
    sA4.arm();
    ctrl4.setHover('a');
    expect(ctrl4.snapshot).toBe(sB);
    expect(ctrl4.hoveredId).toBeNull();
    expect(hoverEvents).toEqual([]);
  }

  // 5. applyClickHit and applyHoverHit when a hit getter reenters setScene must abort cleanly.
  const clickEvents: SelectionChangeEvent[] = [];
  const bgEvents: BackgroundClickEvent[] = [];
  const hoverHitEvents: HoverChangeEvent[] = [];
  const s5 = packScene(sampleScene());
  const ctrl5 = createInteractionController({
    snapshot: s5,
    onSelectionChange: (e) => clickEvents.push(e),
    onBackgroundClick: (e) => bgEvents.push(e),
    onHoverChange: (e) => hoverHitEvents.push(e),
  });
  const trappedHit = {
    storage: 'snapshot',
    geometryRevision: s5.geometryRevision,
    kind: 'background',
    worldPoint: {
      get u() {
        ctrl5.setScene(sB);
        return 0.5;
      },
      v: 0.5,
      z: 0,
    },
  } as unknown as SnapshotPickResult;
  ctrl5.applyClickHit(trappedHit);
  expect(ctrl5.snapshot).toBe(sB);
  expect(clickEvents).toEqual([]);
  expect(bgEvents).toEqual([]);

  const ctrl6 = createInteractionController({
    snapshot: s5,
    onHoverChange: (e) => hoverHitEvents.push(e),
  });
  const trappedHoverHit = {
    storage: 'snapshot',
    geometryRevision: s5.geometryRevision,
    kind: 'background',
    worldPoint: {
      get u() {
        ctrl6.setScene(sB);
        return 0.5;
      },
      v: 0.5,
      z: 0,
    },
  } as unknown as SnapshotPickResult;
  ctrl6.applyHoverHit(trappedHoverHit);
  expect(ctrl6.snapshot).toBe(sB);
  expect(hoverHitEvents).toEqual([]);
});

it('reads options.invalidate once when standalone and skips it when overridden', () => {
  const snapshot = packScene(sampleScene());
  let standaloneReads = 0;
  const standaloneInvalidate = vi.fn();
  const standaloneOptions = {
    snapshot,
    get invalidate() {
      standaloneReads++;
      return standaloneInvalidate;
    },
  };
  const standalone = createInteractionController(standaloneOptions);
  standalone.select('a');
  expect(standaloneReads).toBe(1);
  expect(standaloneInvalidate).toHaveBeenCalledTimes(1);

  let overrideReads = 0;
  const overrideInvalidate = vi.fn();
  const runtimeInteraction = {
    get invalidate() {
      overrideReads++;
      return standaloneInvalidate;
    },
  } as Omit<InteractionControllerOptions, 'snapshot' | 'invalidate'>;
  const { controller } = createInteractionControllerWithLifetime(
    { interaction: runtimeInteraction, snapshot, invalidate: overrideInvalidate },
    () => true,
  );
  controller.select('a');
  expect(overrideReads).toBe(0);
  expect(overrideInvalidate).toHaveBeenCalledTimes(1);
});

it('commits setScene across reentrant interaction mutations, distinguishes prepare abort from empty patch, and retries native applyHoverHit', () => {
  // 1. Reentrant revision++ (ctrl.select) inside s2.chunks getter must retry and commit s2.
  const s1 = packScene(sampleScene());
  const s2 = { ...packScene(withNeighbor(sampleScene(), 'only2')) };
  const realChunks2 = s2.chunks;
  let reads2 = 0;
  let mutatedOnce = false;
  const ctrl = createInteractionController({ snapshot: s1, defaultSelection: ['a'] });
  Object.defineProperty(s2, 'chunks', {
    enumerable: true,
    get() {
      if (++reads2 === 2 && !mutatedOnce) {
        mutatedOnce = true;
        ctrl.select('b');
      }
      return realChunks2;
    },
  });
  ctrl.setScene(s2);
  expect(mutatedOnce).toBe(true);
  expect(ctrl.snapshot).toBe(s2);
  expect(ctrl.selection).toEqual(['b']);

  // Oscillating getter that mutates revision on every commit attempt must fail explicitly rather than silently dropping s2.
  const sOsc = { ...packScene(sampleScene()) };
  const realOsc = sOsc.chunks;
  let oscReads = 0;
  const ctrlOsc = createInteractionController({ snapshot: s1, defaultSelection: ['a'] });
  Object.defineProperty(sOsc, 'chunks', {
    enumerable: true,
    get() {
      if (++oscReads >= 2) {
        ctrlOsc.select(oscReads % 2 === 0 ? 'b' : 'a');
      }
      return realOsc;
    },
  });
  expect(() => ctrlOsc.setScene(sOsc)).toThrow(/Scene changed during preparation/);

  // 2. presentation.prepare returns false (not null) on highlight-neutral reentrant abort, and commit ignores stale frames without mutating view.
  const sPrep = { ...packScene(sampleScene()) };
  const realPrep = sPrep.chunks;
  let armPrep = false;
  let prepSyncCount = 0;
  const invalidatePrep = vi.fn();
  const { controller: prepCtrl, presentation: prepPres } = createInteractionControllerWithLifetime(
    {
      interaction: { selection: [], hover: 'a', onHoverChange: () => {} },
      snapshot: sPrep,
      invalidate: invalidatePrep,
    },
    () => true,
  );
  Object.defineProperty(sPrep, 'chunks', {
    enumerable: true,
    get() {
      if (armPrep) {
        armPrep = false;
        prepSyncCount++;
        prepCtrl.sync({ selection: ['ghost'] });
      }
      return realPrep;
    },
  });
  const hitB = hitFor(ctrl, 'b');
  armPrep = true;
  const visibleA = vi.fn((id: string) => id === 'a');
  const viewA = {
    slots: [0],
    unsupported: false,
    visible: visibleA,
    parent: () => -1,
  };
  const aborted = prepPres.prepare(viewA, hitB);
  expect(prepSyncCount).toBe(1);
  expect(aborted).toBe(false);
  expect(visibleA).toHaveBeenCalledTimes(1);
  // Stale commit after an aborted prepare must not mutate index.view.
  prepPres.commit();
  expect(prepPres.prepare(viewA)).toBeNull();
  expect(visibleA).toHaveBeenCalledTimes(2);
  // After a non-aborted prepare, mutating revision before commit must discard without writing view.
  prepCtrl.sync({ selection: ['ghost2'] });
  prepPres.commit();
  expect(prepPres.prepare(viewA)).toBeNull();
  expect(visibleA).toHaveBeenCalledTimes(3);
  // Clean commit binds index.view so subsequent prepare(viewA) short-circuits without re-checking visibility.
  prepPres.commit();
  expect(prepPres.prepare(viewA)).toBeNull();
  expect(visibleA).toHaveBeenCalledTimes(3);

  // 3. Native applyHoverHit retries via invalidate when hitTarget aborts on highlight-neutral reentrancy.
  const sHover = { ...packScene(sampleScene()) };
  const realHover = sHover.chunks;
  let armHover = false;
  const invalidateHover = vi.fn();
  const { controller: hoverCtrl } = createInteractionControllerWithLifetime(
    {
      interaction: { selection: [] },
      snapshot: sHover,
      invalidate: invalidateHover,
    },
    () => true,
  );
  Object.defineProperty(sHover, 'chunks', {
    enumerable: true,
    get() {
      if (armHover) {
        armHover = false;
        hoverCtrl.sync({ selection: ['ghost'] });
      }
      return realHover;
    },
  });
  const hitA = hitFor(ctrl, 'a');
  armHover = true;
  dispatchInput(hoverCtrl, (input) => input.applyHoverHit(hitA));
  expect(invalidateHover).toHaveBeenCalledTimes(1);
});
