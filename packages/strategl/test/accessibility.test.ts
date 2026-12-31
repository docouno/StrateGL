import { expect, it, vi } from 'vitest';
import {
  attachAccessibility,
  attachRuntimeAccessibility,
  type FocusAnnouncementEvent,
  type FocusTargetInfo,
} from '../src/interaction/accessibility.js';
import {
  awaitingScene,
  createInteractionControllerWithLifetime,
  subscribeAccessibility,
  subscribeHighlightChanges,
  type InteractionController,
  type InteractionControllerOptions,
} from '../src/interaction/controller.js';
import {
  buildPyramidTargetIndex,
  buildTargetIndex,
  getControllerTargetIndex,
} from '../src/interaction/target-index.js';
import { createPlacement } from '../src/layout/placement.js';
import { createPlacementGeometry } from '../src/layout/placement-geometry.js';
import { validateSceneSnapshot } from '../src/layout/validate-snapshot.js';
import { packScene } from '../src/layout/pack.js';
import { compileWorldPack, createInteractionController, Prisms } from '../src/index.js';
import {
  buildLayoutPyramid,
  layoutGraph,
  openPyramidPart,
  type PyramidPart,
} from '../src/layout.js';
import { COARSE, OPEN, SUMMARY } from '../src/layout/detail.js';
import { createPyramidView } from '../src/runtime/pyramid-view.js';
import { createRegionView } from '../src/runtime/region-view.js';
import { prepareAccessibilitySettings } from '../src/runtime/interaction-slot.js';
import { Element } from './accessibility-fixture.js';
import { sampleScene } from './scene-fixture.js';
import { summaryGraph } from './summary-fixture.js';

const camera = { mode: 'plan', centerU: 0, centerV: 0 } as const;

function fixture(interaction: Omit<InteractionControllerOptions, 'snapshot' | 'invalidate'> = {}) {
  const snapshot = packScene(sampleScene());
  const { controller, presentation } = createInteractionControllerWithLifetime(
    { interaction, snapshot },
    () => true,
  );
  const element = new Element();
  const surface = element as unknown as HTMLElement;
  // Trigger reentry on the installed catalog, independent of host row access.
  const catalog = getControllerTargetIndex(controller)!.snapshot;
  return { snapshot: catalog, controller, presentation, element, surface };
}

function onRead<T>(record: T, key: keyof T, callback: () => void) {
  const value = record[key];
  Object.defineProperty(record, key, {
    configurable: true,
    get() {
      Object.defineProperty(record, key, { value });
      callback();
      return value;
    },
  });
}

it('cancels a pending navigation from an empty view and drops stale text while blurred', () => {
  const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
  const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
  let root!: ArrayBuffer;
  const ref = buildLayoutPyramid(
    { containers: [{ id: 'r', parentId: null }], nodes: [], edges: [], landmarks: [] },
    { version, limits },
    (_, buffer) => {
      root = buffer;
    },
  );
  const part = openPyramidPart(root, { kind: 'root', ref }, limits);
  const onIntent = vi.fn();
  const { controller, presentation } = createInteractionControllerWithLifetime(
    {
      interaction: {},
      pyramid: {
        installation: {
          reveal: vi.fn(),
          retry: vi.fn(),
          loadEntityEdges: vi.fn(),
          setEdgeHighlight: vi.fn(),
        },
        onIntent,
        onSelection: vi.fn(),
      },
      snapshot: createPyramidView(part, compileWorldPack(Prisms)),
    },
    () => true,
  );
  function show(visible: boolean) {
    presentation.prepare({
      slots: visible ? [0] : [],
      visible: (id) => visible && id === 'r',
      parent: () => -1,
      unsupported: false,
    });
    presentation.commit();
    presentation.flush();
  }
  const element = new Element();
  const handle = attachRuntimeAccessibility(element as unknown as HTMLElement, {
    controller,
    camera,
  });
  show(false);
  for (const key of ['Escape', 'Home']) {
    presentation.beginReveal();
    onIntent.mockClear();
    element.key(key);
    expect(onIntent).toHaveBeenCalledExactlyOnceWith();
  }
  show(true);
  element.key('Home');
  element.key('Enter');
  const [tree, a, b] = element.children[0]!.children;
  expect(a!.textContent + b!.textContent).toContain('Container r');
  vi.spyOn(element, 'matches').mockReturnValue(false);
  element.dispatchEvent(new Event('blur'));
  expect(controller.focusedId).toBe('r');
  controller.setFocus(null);
  expect(a!.textContent + b!.textContent).toBe('');
  expect(element.getAttribute('aria-activedescendant')).toBeNull();
  expect(tree!.children.every((entry) => !entry.hasAttribute('aria-label'))).toBe(true);
  handle.dispose();
});

it.each([
  ['attach', true],
  ['attach', false],
  ['update', true],
  ['update', false],
] as const)(
  'bounds a description that keeps moving focus during %s, throws=%s',
  (phase, throws) => {
    const { controller, surface, element } = fixture();
    let attempts = 0;
    let moving = true;
    let dispose: () => void;
    function attach() {
      attachRuntimeAccessibility(
        surface,
        {
          controller,
          camera,
          describeTarget(target) {
            if (moving && ++attempts <= 32) {
              controller.setFocus(target.id === 'a' ? 'b' : 'a');
              if (throws) {
                throw new Error('Interrupted ' + attempts);
              }
            }
            return 'Item ' + target.id;
          },
        },
        undefined,
        undefined,
        (handle) => {
          dispose = () => handle.dispose();
        },
      );
    }
    if (phase === 'attach') {
      controller.setFocus('a');
    } else {
      attach();
    }
    const start = phase === 'attach' ? attach : () => controller.setFocus('a');
    if (throws) {
      expect(start).toThrow('Interrupted 1');
    } else {
      start();
    }
    expect(attempts).toBeLessThan(32);
    const [tree, first, second] = element.children[0]!.children;
    const name = () =>
      tree!.children
        .find((item) => item.id === surface.getAttribute('aria-activedescendant'))
        ?.getAttribute('aria-label');
    expect(name()).toContain(' ' + controller.focusedId);
    expect(first!.textContent + second!.textContent).toBe('');
    moving = false;
    controller.setFocus('root');
    expect(name()).toBe('Item root');
    dispose!();
  },
);

it('rebinds hidden pyramid deliveries without repeating the focused name', () => {
  const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
  const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };
  const graph = summaryGraph();
  const nodes = graph.nodes.filter(({ id }) => id === 'n0' || id === 'n12');
  const buffers = new Map<number, ArrayBuffer>();
  const ref = buildLayoutPyramid({ ...graph, nodes }, { version, limits }, (entry, buffer) => {
    buffers.set(entry.partId, buffer);
  });
  const root = openPyramidPart(buffers.get(ref.partId)!, { kind: 'root', ref }, limits);
  const parts = new Map<number, PyramidPart>();
  const world = compileWorldPack(Prisms);
  const { controller, presentation } = createInteractionControllerWithLifetime(
    {
      interaction: {},
      pyramid: {
        installation: {
          reveal: vi.fn(),
          retry: vi.fn(),
          loadEntityEdges: vi.fn(),
          setEdgeHighlight: vi.fn(),
        },
        onIntent: vi.fn(),
        onSelection: vi.fn(),
      },
      snapshot: createPyramidView(root, world),
    },
    () => true,
  );
  const element = new Element();
  const formatAnnouncement = vi.fn((event: FocusAnnouncementEvent) =>
    event.type === 'focus' ? event.target.id : '',
  );
  const handle = attachRuntimeAccessibility(element as unknown as HTMLElement, {
    controller,
    camera,
    formatAnnouncement,
  });
  function show(visible: Record<string, number>) {
    const snapshot = createPyramidView(root, world, parts);
    const index = buildPyramidTargetIndex(snapshot);
    presentation.stage(index);
    const { model, silhouettes } = snapshot;
    const level = Uint8Array.from(model.regions, (region) => visible[region.id] ?? 0);
    const active = model.regions.map((_, i) => i).filter((i) => level[i]);
    const view = createRegionView(index, {
      model,
      index: snapshot.part.index,
      silhouettes,
    }).prepare(
      { ...camera, zoom: 1, widthCss: 1280, heightCss: 720 },
      { level, active, requiredInstances: null },
    );
    presentation.prepare(view.targets);
    presentation.commit();
    presentation.flush();
  }
  const active = () => element.getAttribute('aria-activedescendant');
  show({ R: SUMMARY });
  element.key('Home');
  const first = active();
  const notified = vi.fn();
  const unsubscribe = controller.subscribe(notified);
  let parent = root;
  for (const id of ['A', 'A1']) {
    const entry = parent.children.find((child) => child.summary.id === id)!;
    parent = openPyramidPart(buffers.get(entry.ref.partId)!, { kind: 'child', entry }, limits);
    parts.set(entry.ref.partId, parent);
    show({ R: SUMMARY });
    expect(active()).toBe(first);
  }
  expect(notified).toHaveBeenCalledTimes(2);
  expect(formatAnnouncement).toHaveBeenCalledOnce();
  const [tree, a, b] = element.children[0]!.children;
  expect(a!.textContent + b!.textContent).toBe('R');
  element.key('End');
  expect(controller.focusedId).toBe('n0');
  show({ R: OPEN, A: OPEN, A1: SUMMARY });
  const peak = active();
  expect(tree!.children.find((item) => item.id === peak)?.getAttribute('aria-label')).toBe(
    'Node n0, in A1',
  );
  // Same IDs and parent, now at the terminal address.
  show({ R: OPEN, A: OPEN, A1: COARSE });
  expect(active()).not.toBe(peak);
  expect(formatAnnouncement).toHaveBeenCalledTimes(4);
  // Equal target counts can contain entirely different branches.
  controller.setFocus('R');
  show({ R: OPEN, A: SUMMARY });
  const branch = active();
  show({ R: OPEN, B: SUMMARY });
  expect(active()).not.toBe(branch);
  element.key('End');
  expect(controller.focusedId).toBe('n12');
  unsubscribe();
  handle.dispose();
});

it.each(['End', 'ArrowDown'])(
  'drops %s when a target getter replaces the scene with matching IDs',
  (key) => {
    const { controller, element, surface, snapshot } = fixture();
    const handle = attachRuntimeAccessibility(surface, { controller, camera });
    const next = packScene(sampleScene());
    const target = key === 'End' ? snapshot.landmarks[0]! : snapshot.nodes[0]!;
    onRead(target, 'id', () => controller.setScene(next));
    element.key(key);
    expect(controller.snapshot).toBe(next);
    expect(controller.focusedId).toBeNull();
    expect(surface.getAttribute('aria-activedescendant')).toBeNull();
    element.key(key);
    expect(controller.focusedId).toBe(key === 'End' ? 'b' : 'a');
    handle.dispose();
  },
);

it('does not cache a traversal interrupted while reading its hierarchy', () => {
  const { controller, element, surface, snapshot } = fixture();
  const handle = attachRuntimeAccessibility(surface, { controller, camera });
  const scene = sampleScene();
  const next = packScene({
    ...scene,
    placements: scene.placements.map((row) => (row.entityId === 'a' ? { ...row, v: 20 } : row)),
  });
  onRead(snapshot.nodes[0]!, 'containerId', () => controller.setScene(next));
  element.key('End');
  expect(controller.snapshot).toBe(next);
  expect(controller.focusedId).toBeNull();
  element.key('End');
  expect(controller.focusedId).toBe('a');
  handle.dispose();
});

it.each(['id', 'fragmentId'] as const)(
  'drops descriptions and announcements when reading %s clears the graph',
  (field) => {
    const { controller, presentation, surface, snapshot } = fixture();
    const describeTarget = vi.fn(() => 'Old label');
    const formatAnnouncement = vi.fn(() => 'Old announcement');
    const handle = attachRuntimeAccessibility(surface, {
      controller,
      camera,
      describeTarget,
      formatAnnouncement,
    });
    const clear = () => presentation.clear(null);
    if (field === 'id') {
      onRead(snapshot.nodes[0]!, field, clear);
    } else {
      onRead(snapshot.fragments[0]!, field, clear);
    }
    controller.setFocus('a');
    expect(controller.getTarget('a')).toBeNull();
    expect(describeTarget).not.toHaveBeenCalled();
    expect(formatAnnouncement).not.toHaveBeenCalled();
    expect(surface.getAttribute('aria-activedescendant')).toBeNull();
    handle.dispose();
  },
);

it('drops a focus announcement when the concurrent selection lookup clears the graph', () => {
  const snapshot = packScene(sampleScene());
  const { controller, presentation } = createInteractionControllerWithLifetime(
    {
      snapshot,
      interaction: {},
      invalidate() {
        if (controller.focusedId === 'a' && !controller.selection.length) {
          controller.select('b');
        }
      },
    },
    () => true,
  );
  const surface = new Element() as unknown as HTMLElement;
  const formatAnnouncement = vi.fn(() => 'Old announcement');
  const handle = attachRuntimeAccessibility(surface, { controller, camera, formatAnnouncement });
  const catalog = getControllerTargetIndex(controller)!.snapshot;
  onRead(catalog.landmarks[0]!, 'id', () => presentation.clear(null));
  controller.setFocus('a');
  expect(controller.getTarget('a')).toBeNull();
  expect(formatAnnouncement).not.toHaveBeenCalled();
  expect(surface.getAttribute('aria-activedescendant')).toBeNull();
  handle.dispose();
});

it('announces a clear after the formatter failed on the accepted selection', () => {
  const { controller, surface, element } = fixture();
  const handle = attachRuntimeAccessibility(surface, {
    controller,
    camera,
    formatAnnouncement(event) {
      if (event.type === 'select') {
        throw new Error('Cannot format the selection');
      }
      return event.type;
    },
  });
  expect(() => controller.select('a')).toThrow('Cannot format the selection');
  expect(controller.selection).toEqual(['a']);
  controller.clearSelection();
  const [, first, second] = element.children[0]!.children;
  expect(first!.textContent + second!.textContent).toBe('selection-cleared');
  handle.dispose();
});

it('reads inherited accessibility options once and preserves the formatter receiver', () => {
  const { controller, element, surface } = fixture();
  const readLabel = vi.fn(() => 'Graph');
  class Labels {
    #prefix = 'Item';
    get label() {
      return readLabel();
    }
    describeTarget(target: FocusTargetInfo) {
      return this.#prefix + ' ' + target.id;
    }
    formatAnnouncement(event: FocusAnnouncementEvent) {
      return this.#prefix + ' ' + event.type;
    }
  }
  const indirect = vi.fn(() => {
    throw new Error('Unexpected read from a host function');
  });
  for (const key of ['describeTarget', 'formatAnnouncement'] as const) {
    Object.defineProperty(Reflect.get(Labels.prototype, key), 'call', { get: indirect });
  }
  const prepared = prepareAccessibilitySettings(new Labels());
  const handle = attachRuntimeAccessibility(
    surface,
    {
      ...(prepared.label !== undefined && { label: prepared.label }),
      ...(prepared.describeTarget !== undefined && { describeTarget: prepared.describeTarget }),
      ...(prepared.formatAnnouncement !== undefined && {
        formatAnnouncement: prepared.formatAnnouncement,
      }),
      controller,
      camera,
    },
    undefined,
    prepared.receiver,
  );
  element.key('End');
  element.key('Enter');
  const [tree, first, second] = element.children[0]!.children;
  expect(readLabel).toHaveBeenCalledOnce();
  expect(indirect).not.toHaveBeenCalled();
  expect(surface.getAttribute('aria-label')).toBe('Graph');
  expect(
    tree!.children
      .find((item) => item.id === surface.getAttribute('aria-activedescendant'))
      ?.getAttribute('aria-label'),
  ).toBe('Item b');
  expect([first!.textContent, second!.textContent]).toContain('Item select');
  handle.dispose();
});

it('ignores unrelated receiver properties on public attachAccessibility options', () => {
  const { controller, element, surface } = fixture();
  class PublicLabels {
    #prefix = 'Own';
    readonly receiver = { unrelated: true };
    readonly controller = controller as unknown as InteractionController;
    readonly camera = camera;
    describeTarget(target: FocusTargetInfo) {
      return this.#prefix + ' ' + target.id;
    }
    formatAnnouncement(event: FocusAnnouncementEvent) {
      return this.#prefix + ' ' + event.type;
    }
  }
  const handle = attachAccessibility(surface, new PublicLabels());
  element.key('End');
  element.key('Enter');
  const [tree, first, second] = element.children[0]!.children;
  expect(
    tree!.children
      .find((item) => item.id === surface.getAttribute('aria-activedescendant'))
      ?.getAttribute('aria-label'),
  ).toBe('Own b');
  expect([first!.textContent, second!.textContent]).toContain('Own select');
  handle.dispose();
});

it('ignores deferDescription on public attachAccessibility and honors it on attachRuntimeAccessibility without onAttach', () => {
  const { controller, element, surface } = fixture();
  const snapB = packScene(sampleScene());
  let publicGetterRead = false;
  const hostile = {
    controller: controller as unknown as InteractionController,
    camera,
    get deferDescription() {
      publicGetterRead = true;
      throw new Error('public attachAccessibility must not read deferDescription');
    },
  };
  const publicHandle = attachAccessibility(surface, hostile);
  try {
    expect(publicGetterRead).toBe(false);
    element.key('End');
    expect(publicGetterRead).toBe(false);
  } finally {
    publicHandle.dispose();
  }

  const runtimeFixture = fixture();
  let describeCalls = 0;
  let deferCalls = 0;
  const runtimeHandle = attachRuntimeAccessibility(runtimeFixture.surface, {
    controller: runtimeFixture.controller,
    camera,
    deferDescription: () => {
      deferCalls++;
      return awaitingScene(runtimeFixture.controller);
    },
    describeTarget(target) {
      describeCalls++;
      return `Deferred ${target.id}`;
    },
  });
  try {
    runtimeFixture.controller.setFocus('a');
    // Steady-state online focus changes must never invoke deferDescription (avoids WebGL isContextLost).
    expect(deferCalls).toBe(0);
    describeCalls = 0;
    runtimeFixture.presentation.bindScene(buildTargetIndex(snapB));
    runtimeFixture.controller.setFocus('b');
    // Offline update must consult deferDescription once, defer describeTarget, and render fallback.
    expect(deferCalls).toBe(1);
    expect(describeCalls).toBe(0);
    const [tree] = runtimeFixture.element.children[0]!.children;
    const readActive = () =>
      tree!.children
        .find((item) => item.id === runtimeFixture.surface.getAttribute('aria-activedescendant'))
        ?.getAttribute('aria-label');
    expect(readActive()).not.toBe('Deferred b');
    runtimeFixture.presentation.publishScene();
    expect(deferCalls).toBe(1);
    expect(describeCalls).toBe(1);
    expect(readActive()).toBe('Deferred b');
  } finally {
    runtimeHandle.dispose();
  }
});

it('keeps offline ARIA updates O(1) without Set allocations and skips redundant describeTarget on unchanged restore', () => {
  const layout = layoutGraph({
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: 64 }, (_, i) => ({ id: 'n' + i, containerId: 'root' })),
    landmarks: [],
    edges: [],
  });
  const snapA = packScene(layout, { geometryRevision: 1 });
  const snapB = packScene(layout, { geometryRevision: 2 });
  const described: string[] = [];
  const { controller, presentation } = createInteractionControllerWithLifetime(
    {
      snapshot: snapA,
      interaction: { selection: [] },
    },
    () => true,
  );
  const element = new Element();
  const surface = element as unknown as HTMLElement;
  const handle = attachRuntimeAccessibility(surface, {
    controller,
    camera,
    describeTarget(target) {
      described.push(target.id);
      return `Item ${target.id}`;
    },
  });
  try {
    controller.setFocus('n0');
    expect(described).toEqual(['n0']);

    // 1. Offline replacement with unchanged focus/selection/view describes once offline,
    //    and online publishScene() does not spuriously re-invoke describeTarget.
    described.length = 0;
    presentation.bindScene(buildTargetIndex(snapB));
    presentation.flush();
    expect(described).toEqual(['n0']);
    presentation.publishScene();
    expect(described).toEqual(['n0']);

    // 2. Offline selection change + repeated offline hover updates must not allocate Set
    //    or re-invoke describeTarget when active focus/selected state is unchanged.
    described.length = 0;
    presentation.bindScene(buildTargetIndex(snapA));
    presentation.flush();
    expect(described).toEqual(['n0']);
    controller.sync({ selection: Array.from({ length: 50 }, (_, i) => 'n' + (i + 1)) });
    let setAllocations = 0;
    const RealSet = globalThis.Set;
    globalThis.Set = new Proxy(RealSet, {
      construct(target, args, newTarget) {
        setAllocations++;
        return Reflect.construct(target, args, newTarget) as Set<unknown>;
      },
    });
    try {
      for (let i = 1; i <= 25; i++) {
        controller.setHover('n' + i);
      }
    } finally {
      globalThis.Set = RealSet;
    }
    expect(setAllocations).toBe(0);
    expect(described).toEqual(['n0']);
    // Online restore confirms the pending selection change cleanly.
    presentation.publishScene();
    expect(controller.selection).toHaveLength(50);

    // 3. Offline same-snapshot bindScene() inside describeTarget during drain() must keep
    //    dirtySubscribe armed so online publishScene() refreshes ARIA and notifies subscribers.
    let reenterOffline = true;
    let subs = 0;
    const stop = controller.subscribe(() => {
      subs++;
    });
    const sameIndex = getControllerTargetIndex(controller)!;
    handle.dispose();
    const liveHandle = attachRuntimeAccessibility(surface, {
      controller,
      camera,
      describeTarget(target) {
        described.push('live:' + target.id);
        if (reenterOffline && target.id === 'n1') {
          reenterOffline = false;
          presentation.bindScene(sameIndex);
        }
        return `Live ${target.id}`;
      },
    });
    try {
      described.length = 0;
      controller.setFocus('n1');
      expect(reenterOffline).toBe(false);
      // Waiting offline bind suspended host subscribers.
      expect(subs).toBe(0);
      expect(described).toEqual(['live:n1']);
      // Publishing the pending scene online must deliver both ARIA confirmation and subscriber.
      presentation.publishScene();
      expect(subs).toBe(1);
      expect(described).toEqual(['live:n1', 'live:n1']);
    } finally {
      stop();
      liveHandle.dispose();
    }

    // 4. Multi-subscriber drain(): if sub1 installs an offline waiting scene on the same snapshot,
    //    sub2 must NOT fire until publishScene() runs.
    const sameIdx4 = getControllerTargetIndex(controller)!;
    const subOrder: string[] = [];
    let bindInSub1 = true;
    const stop1 = controller.subscribe(() => {
      subOrder.push('sub1');
      if (bindInSub1) {
        bindInSub1 = false;
        presentation.bindScene(sameIdx4);
      }
    });
    const stop2 = controller.subscribe(() => {
      subOrder.push('sub2');
    });
    try {
      controller.setFocus('n2');
      expect(subOrder).toEqual(['sub1']);
      presentation.publishScene();
      expect(subOrder).toEqual(['sub1', 'sub1', 'sub2']);
    } finally {
      stop1();
      stop2();
    }

    // 5. Same-snapshot offline bindScene() inside formatAnnouncement must suppress publishLive
    //    and keep focus/selection announcements pending until publishScene() runs.
    const sameIdx5 = getControllerTargetIndex(controller)!;
    const el5 = new Element();
    const surf5 = el5 as unknown as HTMLElement;
    let bindInFormat = true;
    const formatted5: string[] = [];
    const handle5 = attachRuntimeAccessibility(surf5, {
      controller,
      camera,
      formatAnnouncement(event) {
        formatted5.push(event.type);
        if (bindInFormat && event.type === 'focus') {
          bindInFormat = false;
          presentation.bindScene(sameIdx5);
        }
        return `Announced ${event.type}`;
      },
    });
    try {
      const [, liveA5, liveB5] = el5.children[0]!.children;
      controller.setFocus('n3');
      expect(bindInFormat).toBe(false);
      // Offline bind suppressed live-region publication and kept focus pending.
      expect(liveA5!.textContent + liveB5!.textContent).toBe('');
      presentation.publishScene();
      expect(liveA5!.textContent + liveB5!.textContent).toContain('Announced focus');
    } finally {
      handle5.dispose();
    }

    // 6. Reentrant publishScene() inside offline describeTarget must not notify host subscribers
    //    until accessibilityListeners finishes updating ARIA DOM attributes.
    const el6 = new Element();
    const surf6 = el6 as unknown as HTMLElement;
    const log6: string[] = [];
    let publishInDescribe = false;
    const handle6 = attachRuntimeAccessibility(surf6, {
      controller,
      camera,
      describeTarget(target) {
        log6.push('describe:' + target.id);
        if (publishInDescribe && target.id === 'n4') {
          publishInDescribe = false;
          presentation.publishScene();
        }
        return `Fresh ${target.id}`;
      },
    });
    const stop6 = controller.subscribe(() => {
      const [tree6] = el6.children[0]!.children;
      const activeId = surf6.getAttribute('aria-activedescendant');
      const label = tree6!.children
        .find((entry) => entry.id === activeId)
        ?.getAttribute('aria-label');
      log6.push('sub:' + (label ?? 'none'));
    });
    try {
      controller.setFocus('n4');
      log6.length = 0;
      publishInDescribe = true;
      presentation.bindScene(buildTargetIndex(snapB));
      presentation.flush();
      expect(publishInDescribe).toBe(false);
      // describeTarget completed and wrote Fresh n4 BEFORE the subscriber observed the state.
      expect(log6).toEqual(['describe:n4', 'sub:Fresh n4']);
    } finally {
      stop6();
      handle6.dispose();
    }

    // 7. Same-snapshot offline bindScene inside a throwing formatAnnouncement must not trigger
    //    an immediate re-pass that clobbers the custom aria-label or re-calls describeTarget,
    //    even across an offline presentation.flush() before publishScene(); online
    //    formatAnnouncement failure after a clean describeTarget leaves activeDomDirty false.
    const el7 = new Element();
    const surf7 = el7 as unknown as HTMLElement;
    let describeCalls7 = 0;
    let bindAndThrow7 = false;
    let throwOnlineFormat7 = false;
    const handle7 = attachRuntimeAccessibility(surf7, {
      controller,
      camera,
      deferDescription: () => awaitingScene(controller),
      describeTarget(target) {
        describeCalls7++;
        return `Custom7 ${target.id}`;
      },
      formatAnnouncement() {
        if (bindAndThrow7) {
          bindAndThrow7 = false;
          presentation.bindScene(getControllerTargetIndex(controller)!);
          throw new Error('format boom 7');
        }
        if (throwOnlineFormat7) {
          throwOnlineFormat7 = false;
          throw new Error('online format boom 7');
        }
        return 'Announced7';
      },
    });
    try {
      controller.setFocus('n0');
      describeCalls7 = 0;
      bindAndThrow7 = true;
      expect(() => controller.setFocus('n4')).toThrow('format boom 7');
      // Offline flush while still awaitingScene must NOT overwrite Custom7 n4 with provisional fallback.
      presentation.flush();
      expect(describeCalls7).toBe(1);
      const [tree7, liveA7, liveB7] = el7.children[0]!.children;
      const activeId7 = surf7.getAttribute('aria-activedescendant');
      const label7 = tree7!.children
        .find((entry) => entry.id === activeId7)
        ?.getAttribute('aria-label');
      expect(label7).toBe('Custom7 n4');
      presentation.publishScene();
      expect(liveA7!.textContent + liveB7!.textContent).toContain('Announced7');

      // Online formatAnnouncement throw after clean describeTarget must not mark activeDomDirty.
      describeCalls7 = 0;
      throwOnlineFormat7 = true;
      expect(() => controller.setFocus('n2')).toThrow('online format boom 7');
      expect(describeCalls7).toBe(1);
      controller.setHover('n0');
      expect(describeCalls7).toBe(1);
    } finally {
      handle7.dispose();
    }

    // 8. (a) Offline describeTarget that publishes the scene and then throws must not re-run
    //        accessibilityListeners or deliver eventQueue, while still flushing subscribers.
    //    (b) Throwing rejectInitial inside runDrained must preserve the primary description error
    //        and leave presentation.publishing === false.
    //    (c) If invalidate() commits a newer state during recovery, accessibilityListeners MUST
    //        still refresh for the newer revision; unsubscribed sibling listeners are skipped,
    //        surviving sibling listeners still run, and nested depth>=2 preserves publishing=true.
    const el8 = new Element();
    const surf8 = el8 as unknown as HTMLElement;
    let focusEvents8 = 0;
    let mutateOnInvalidate8 = false;
    const { controller: ctrl8, presentation: pres8 } = createInteractionControllerWithLifetime(
      {
        snapshot: snapA,
        validatedTargets: buildTargetIndex(snapA),
        interaction: {
          onFocusChange() {
            focusEvents8++;
          },
        },
        invalidate() {
          if (mutateOnInvalidate8) {
            mutateOnInvalidate8 = false;
            ctrl8.setFocus('n2');
          }
        },
      },
      () => true,
    );
    let describeCalls8 = 0;
    let mode8: 'none' | 'publish-throw' | 'reject-throw' | 'online-publishing' | 'dispose-sibling' =
      'none';
    let publishingDuringOnlineDescribe = false;
    let disposeSibling: (() => void) | undefined;
    const handle8 = attachRuntimeAccessibility(surf8, {
      controller: ctrl8,
      camera,
      describeTarget(target) {
        describeCalls8++;
        if (mode8 === 'publish-throw' && target.id === 'n0') {
          mode8 = 'none';
          pres8.publishScene();
          throw new Error('offline primary 8a');
        }
        if (mode8 === 'reject-throw' && target.id === 'n0') {
          mode8 = 'none';
          throw new Error('online primary 8b');
        }
        if (mode8 === 'online-publishing' && target.id === 'n2') {
          mode8 = 'none';
          publishingDuringOnlineDescribe = pres8.publishing;
        }
        if (mode8 === 'dispose-sibling') {
          mode8 = 'none';
          disposeSibling?.();
        }
        return `Name8 ${target.id}`;
      },
    });
    let subCalls8 = 0;
    const stop8 = ctrl8.subscribe(() => {
      subCalls8++;
    });
    let handle8s: ReturnType<typeof attachRuntimeAccessibility> | undefined;
    try {
      // Single-listener (size === 1) fast path: waiting publish-throw must skip handle8 on recovery.
      ctrl8.setFocus('n4');
      describeCalls8 = 0;
      subCalls8 = 0;
      focusEvents8 = 0;
      mode8 = 'publish-throw';
      pres8.bindScene(buildTargetIndex(snapB));
      expect(() => ctrl8.setFocus('n0')).toThrow('offline primary 8a');
      expect(describeCalls8).toBe(1);
      expect(focusEvents8).toBe(0);
      expect(subCalls8).toBe(1);
      expect(pres8.publishing).toBe(false);

      // Attach surviving sibling (size === 2): waiting publish-throw breaks out of waiting loop
      // before running handle8s, skips handle8 on recovery, and runs handle8s online.
      const el8s = new Element();
      const surf8s = el8s as unknown as HTMLElement;
      let sibCalls8s = 0;
      handle8s = attachRuntimeAccessibility(surf8s, {
        controller: ctrl8,
        camera,
        describeTarget(target) {
          sibCalls8s++;
          return `Sib8 ${target.id}`;
        },
      });

      // With mutateOnInvalidate8 advancing revision from 'n0' to 'n2', waiting loop break ensures
      // handle8s never ran prematurely for 'n0' and refreshes once online for 'n2' (sibCalls8s === 1).
      ctrl8.setFocus('n4');
      describeCalls8 = 0;
      sibCalls8s = 0;
      mode8 = 'publish-throw';
      mutateOnInvalidate8 = true;
      pres8.bindScene(buildTargetIndex(snapB));
      expect(() => ctrl8.setFocus('n0')).toThrow('offline primary 8a');
      expect(ctrl8.focusedId).toBe('n2');
      expect(sibCalls8s).toBe(1);
      const [tree8] = el8.children[0]!.children;
      const activeId8 = surf8.getAttribute('aria-activedescendant');
      const label8 = tree8!.children
        .find((entry) => entry.id === activeId8)
        ?.getAttribute('aria-label');
      expect(label8).toBe('Name8 n2');
      const [tree8s] = el8s.children[0]!.children;
      const activeId8s = surf8s.getAttribute('aria-activedescendant');
      expect(
        tree8s!.children.find((entry) => entry.id === activeId8s)?.getAttribute('aria-label'),
      ).toBe('Sib8 n2');
      expect(pres8.publishing).toBe(false);

      // Raw subscribeAccessibility sibling unsubscribed by first listener must be skipped in BOTH
      // online drain (controller.ts online loop) and waiting drain (controller.ts waiting loop).
      let rawOnlineCalls = 0;
      const stopRawOnline = subscribeAccessibility(ctrl8, () => {
        rawOnlineCalls++;
      });
      disposeSibling = stopRawOnline;
      mode8 = 'dispose-sibling';
      ctrl8.setFocus('n0');
      expect(mode8).toBe('none');
      expect(rawOnlineCalls).toBe(0);

      let rawWaitingCalls = 0;
      const stopRawWaiting = subscribeAccessibility(ctrl8, () => {
        rawWaitingCalls++;
      });
      disposeSibling = stopRawWaiting;
      mode8 = 'dispose-sibling';
      pres8.bindScene(buildTargetIndex(snapB));
      ctrl8.setFocus('n4');
      expect(mode8).toBe('none');
      expect(rawWaitingCalls).toBe(0);
      pres8.publishScene();

      // Online describeTarget runs after dirtySubscribe=false, so publishing===true proves
      // refreshingAccessibilityDepth > 0 is active during online refreshes and cleared after.
      publishingDuringOnlineDescribe = false;
      mode8 = 'online-publishing';
      ctrl8.setFocus('n2');
      expect(publishingDuringOnlineDescribe).toBe(true);
      expect(pres8.publishing).toBe(false);

      // Throwing rejectInitial inside runDrained runs rejectInitial once and preserves primary error.
      let rejectCalls8b = 0;
      ctrl8.setFocus('n0');
      mode8 = 'reject-throw';
      pres8.bindScene(buildTargetIndex(snapA), () => {
        rejectCalls8b++;
        throw new Error('secondary reject 8b');
      });
      expect(() => pres8.publishScene()).toThrow('online primary 8b');
      expect(rejectCalls8b).toBe(1);
      expect(pres8.publishing).toBe(false);
    } finally {
      stop8();
      handle8s?.dispose();
      handle8.dispose();
    }

    // 10. Multi-listener offline failures, nested wasDraining skip preservation, and
    //     waiting-scene flushHighlights exit guards.
    const readLabel = (el: Element, surf: HTMLElement): string | null | undefined => {
      const [tree] = el.children[0]!.children;
      const active = surf.getAttribute('aria-activedescendant');
      return tree!.children.find((entry) => entry.id === active)?.getAttribute('aria-label');
    };
    const readLive = (el: Element): string => {
      const [, liveA, liveB] = el.children[0]!.children;
      return `${liveA!.textContent}${liveB!.textContent}`;
    };

    // 10(a) L1 throws offline at R0, L2 publishes at same R0 -> L1 still reconciles online at R0
    //       and does NOT leak a stale live announcement on a later unrelated hover.
    // 10(b) L1 throws offline at R0, L2 publishes + advances focus to 'n2' (R1) + throws ->
    //       L1 updates online to 'n2' while L2 is skipped on recovery at R1.
    // 10(c) Nested wasDraining === true waiting publish-throw skips L1 once in outer recovery
    //       while surviving L2 still runs online.
    const el10a = new Element();
    const surf10a = el10a as unknown as HTMLElement;
    const el10b = new Element();
    const surf10b = el10b as unknown as HTMLElement;
    const { controller: ctrl10, presentation: pres10 } = createInteractionControllerWithLifetime(
      { snapshot: snapA, validatedTargets: buildTargetIndex(snapA), interaction: undefined },
      () => true,
    );
    let mode10:
      | 'none'
      | 'a-same-rev'
      | 'b-advance-throw'
      | 'b-throw-n2'
      | 'c-nested-publish-throw'
      | 'e-online-l1-nested' = 'none';
    let calls10a = 0;
    let calls10b = 0;
    const handle10a = attachRuntimeAccessibility(surf10a, {
      controller: ctrl10,
      camera,
      describeTarget(target) {
        calls10a++;
        if (
          (mode10 === 'a-same-rev' || mode10 === 'b-advance-throw') &&
          awaitingScene(ctrl10) &&
          target.id === 'n0'
        ) {
          throw new Error('offline L1 boom');
        }
        if (mode10 === 'c-nested-publish-throw' && target.id === 'n0') {
          mode10 = 'none';
          pres10.publishScene();
          throw new Error('nested L1 publish-throw');
        }
        if (mode10 === 'e-online-l1-nested' && target.id === 'n0') {
          pres10.bindScene(buildTargetIndex(snapB));
          ctrl10.setFocus('n2');
        }
        return `A1 ${target.id}`;
      },
      formatAnnouncement(event) {
        return event.type === 'focus' ? `Ann10 ${event.target.id}` : event.type;
      },
    });
    const handle10b = attachRuntimeAccessibility(surf10b, {
      controller: ctrl10,
      camera,
      describeTarget(target) {
        calls10b++;
        if (mode10 === 'a-same-rev' && awaitingScene(ctrl10) && target.id === 'n0') {
          mode10 = 'none';
          pres10.publishScene();
        } else if (mode10 === 'b-advance-throw' && awaitingScene(ctrl10) && target.id === 'n0') {
          mode10 = 'b-throw-n2';
          pres10.publishScene();
          ctrl10.setFocus('n2');
          throw new Error('online L2 boom');
        } else if (mode10 === 'b-throw-n2' && target.id === 'n2') {
          // Leave activeDomDirty=true so an unskipped online recovery call would re-invoke L2.
          mode10 = 'none';
          throw new Error('online L2 n2 boom');
        } else if (mode10 === 'e-online-l1-nested' && target.id === 'n2') {
          mode10 = 'none';
          pres10.publishScene();
          throw new Error('nested L2 online boom');
        }
        return `A2 ${target.id}`;
      },
    });
    let nestInSub10 = false;
    const stopSub10 = ctrl10.subscribe(() => {
      if (nestInSub10) {
        nestInSub10 = false;
        mode10 = 'c-nested-publish-throw';
        pres10.bindScene(buildTargetIndex(snapB));
        ctrl10.setFocus('n0');
      }
    });
    try {
      // 10(a): same-revision offline throw in L1 + publish in L2
      ctrl10.setFocus('n4');
      calls10a = 0;
      calls10b = 0;
      mode10 = 'a-same-rev';
      pres10.bindScene(buildTargetIndex(snapB));
      expect(() => ctrl10.setFocus('n0')).toThrow('offline L1 boom');
      expect(calls10a).toBe(2);
      expect(readLabel(el10a, surf10a)).toBe('A1 n0');
      expect(readLabel(el10b, surf10b)).toBe('A2 n0');
      // Clear live regions and trigger unrelated hover: L1 already reconciled online, so no stale announcement.
      const [, live10a0, live10a1] = el10a.children[0]!.children;
      live10a0!.textContent = '';
      live10a1!.textContent = '';
      ctrl10.setHover('n2');
      expect(readLive(el10a)).toBe('');

      // 10(b): offline throw in L1 at R0 + publish + setFocus('n2') + throw in L2 (which also
      // throws on 'n2', keeping activeDomDirty=true so unskipped recovery would bump calls10b to 3).
      ctrl10.setFocus('n4');
      calls10a = 0;
      calls10b = 0;
      mode10 = 'b-advance-throw';
      pres10.bindScene(buildTargetIndex(snapB));
      expect(() => ctrl10.setFocus('n0')).toThrow('offline L1 boom');
      expect(ctrl10.focusedId).toBe('n2');
      expect(readLabel(el10a, surf10a)).toBe('A1 n2');
      expect(calls10b).toBe(2);

      // 10(c): nested wasDraining === true waiting publish-throw in L1
      ctrl10.setFocus('n4');
      calls10a = 0;
      calls10b = 0;
      nestInSub10 = true;
      expect(() => ctrl10.setFocus('n2')).toThrow('nested L1 publish-throw');
      expect(ctrl10.focusedId).toBe('n0');
      // L1 ran for outer 'n2' + once for nested 'n0' (skipped on outer recovery); surviving L2 updated to 'n0'.
      expect(calls10a).toBe(2);
      expect(readLabel(el10b, surf10b)).toBe('A2 n0');

      // 10(e): L1 inside online size > 1 loop starts a nested waiting drain where L2 publishes and
      // throws; outer loop must skip L2 via skippedInWaiting(L2) (calls10b === 1, not 2).
      ctrl10.setFocus('n4');
      calls10a = 0;
      calls10b = 0;
      mode10 = 'e-online-l1-nested';
      expect(() => ctrl10.setFocus('n0')).toThrow('nested L2 online boom');
      expect(ctrl10.focusedId).toBe('n2');
      expect(readLabel(el10a, surf10a)).toBe('A1 n2');
      expect(calls10b).toBe(1);
    } finally {
      stopSub10();
      handle10b.dispose();
      handle10a.dispose();
    }

    // 10(d): waiting-scene flushHighlights exit guards (publish top-level, publish while
    // draining=true so dirtySubscribe remains true, and dispose during flushHighlights).
    for (const action of ['publish', 'publish-draining', 'dispose'] as const) {
      let live10d = true;
      const { controller: ctrl10d, presentation: pres10d } =
        createInteractionControllerWithLifetime(
          { snapshot: snapA, validatedTargets: buildTargetIndex(snapA), interaction: undefined },
          () => live10d,
        );
      let accOnline = 0;
      let accOffline = 0;
      const stopAcc = subscribeAccessibility(ctrl10d, () => {
        if (awaitingScene(ctrl10d)) {
          accOffline++;
        } else {
          accOnline++;
        }
      });
      let triggered = false;
      const stopHl = subscribeHighlightChanges(ctrl10d, () => {
        if (!triggered && awaitingScene(ctrl10d)) {
          triggered = true;
          if (action === 'dispose') {
            live10d = false;
          } else {
            pres10d.publishScene();
          }
        }
      });
      let nest10d = action === 'publish-draining';
      const stopSub10d = ctrl10d.subscribe(() => {
        if (nest10d) {
          nest10d = false;
          pres10d.bindScene(buildTargetIndex(snapB));
          ctrl10d.setFocus('n2');
        }
      });
      try {
        if (action === 'publish-draining') {
          ctrl10d.setFocus('n0');
          expect(triggered).toBe(true);
          expect(accOffline).toBe(0);
          // 1 for outer 'n0' + 1 for nested 'n2' (deleting isWaitingScene() guard would give 3).
          expect(accOnline).toBe(2);
        } else {
          pres10d.bindScene(buildTargetIndex(snapB));
          ctrl10d.setFocus('n0');
          expect(triggered).toBe(true);
          expect(accOffline).toBe(0);
          expect(accOnline).toBe(action === 'publish' ? 1 : 0);
        }
      } finally {
        stopSub10d();
        stopHl();
        stopAcc();
      }
    }

    // 9. Nested same-view offline fallback syncDom (revision++) during formatAnnouncement on a
    //    view change must preserve pendingFocus so publishScene() still announces focus.
    const limits9 = { maxBytes: 2_097_152, maxRecords: 32_768 };
    const version9 = { source: 's9', view: 'v9', data: 'd9', access: 'a9', layout: 'l9' };
    const graph9 = summaryGraph();
    const nodes9 = graph9.nodes.filter(({ id }) => id === 'n0' || id === 'n12');
    const buffers9 = new Map<number, ArrayBuffer>();
    const ref9 = buildLayoutPyramid(
      { ...graph9, nodes: nodes9 },
      { version: version9, limits: limits9 },
      (entry, buffer) => {
        buffers9.set(entry.partId, buffer);
      },
    );
    const root9 = openPyramidPart(buffers9.get(ref9.partId)!, { kind: 'root', ref: ref9 }, limits9);
    const world9 = compileWorldPack(Prisms);
    const pySnap9 = createPyramidView(root9, world9);
    const pyIdx9 = buildPyramidTargetIndex(pySnap9);
    const el9 = new Element();
    const surf9 = el9 as unknown as HTMLElement;
    const { controller: ctrl9, presentation: pres9 } = createInteractionControllerWithLifetime(
      {
        snapshot: pySnap9,
        interaction: undefined,
        pyramid: {
          installation: {
            reveal: vi.fn(),
            retry: vi.fn(),
            loadEntityEdges: vi.fn(),
            setEdgeHighlight: vi.fn(),
          },
          onIntent: vi.fn(),
          onSelection: vi.fn(),
        },
      },
      () => true,
    );
    let nestOnFormat9 = false;
    const handle9 = attachRuntimeAccessibility(surf9, {
      controller: ctrl9,
      camera,
      formatAnnouncement(event) {
        if (nestOnFormat9 && event.type === 'focus') {
          nestOnFormat9 = false;
          pres9.bindScene(getControllerTargetIndex(ctrl9)!);
          ctrl9.select('R');
        }
        return event.type === 'focus' ? `Focus9 ${event.target.id}` : event.type;
      },
    });
    const show9 = (visible: Record<string, number>) => {
      const { model, silhouettes } = pySnap9;
      const level = Uint8Array.from(model.regions, (region) => visible[region.id] ?? 0);
      const active = model.regions.map((_, i) => i).filter((i) => level[i]);
      const view = createRegionView(pyIdx9, {
        model,
        index: pySnap9.part.index,
        silhouettes,
      }).prepare(
        { ...camera, zoom: 1, widthCss: 1280, heightCss: 720 },
        { level, active, requiredInstances: null },
      );
      pres9.prepare(view.targets);
      pres9.commit();
      pres9.flush();
    };
    try {
      show9({ R: SUMMARY });
      ctrl9.setFocus('R');
      const [, liveA9, liveB9] = el9.children[0]!.children;
      liveA9!.textContent = '';
      liveB9!.textContent = '';
      nestOnFormat9 = true;
      // Same focus 'R', new view ({ R: OPEN, A: SUMMARY, B: SUMMARY }) -> viewChanged triggers
      // focus announcement, inside which bindScene(sameIndex) + select('R') runs fallback syncDom.
      show9({ R: OPEN, A: SUMMARY, B: SUMMARY });
      expect(nestOnFormat9).toBe(false);
      expect(liveA9!.textContent + liveB9!.textContent).toBe('');
      // Bringing the nested offline bind online must still announce deferred Focus9 R.
      pres9.publishScene();
      expect(liveA9!.textContent + liveB9!.textContent).toContain('Focus9 R');
    } finally {
      handle9.dispose();
    }
  } finally {
    handle.dispose();
  }
});

it('keeps rebind atomic when installedTraversal throws on detached editable geometry', () => {
  const buildEditable = (ids: readonly string[], key: string) => {
    const snap = packScene(
      layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ids.map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots: 2 },
      ),
    );
    const validated = validateSceneSnapshot(snap, { collectTargets: true, buildRouting: true });
    const placement = createPlacement(validated, key);
    const geometry = createPlacementGeometry(validated, placement);
    return {
      snap,
      geometry,
      index: buildTargetIndex(geometry.snapshot, geometry.targets),
    };
  };
  const a = buildEditable(['a0', 'a1'], 'rebind-a');
  const b = buildEditable(['b0', 'b1', 'b2', 'b3'], 'rebind-b');
  const { controller, presentation } = createInteractionControllerWithLifetime(
    {
      snapshot: a.geometry.snapshot,
      validatedTargets: a.geometry.targets,
      interaction: {},
    },
    () => true,
  );
  const element = new Element();
  let keydown: ((event: Event) => void) | undefined;
  const origListen = element.addEventListener.bind(element);
  element.addEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (type === 'keydown' && typeof listener === 'function') {
      keydown = listener;
    }
    return origListen(type, listener, options);
  };
  const surface = element as unknown as HTMLElement;
  const handle = attachRuntimeAccessibility(surface, { controller, camera });
  try {
    controller.setFocus('root');
    const detached = b.geometry.targets.chunkNodeBuffers[0]!;
    structuredClone(detached, { transfer: [detached] });
    // Binding snapB with detached geometry fails inside installedTraversal(nextIndex) on publish.
    presentation.bindScene(b.index);
    expect(() => presentation.publishScene()).toThrow(/detached/);
    // Rebind must stay atomic: keyboard navigation and subsequent syncDom must still reject
    // snapB's detached geometry rather than reusing snapA's cached traversal or childCount.
    const keyEvent = Object.assign(new Event('keydown', { cancelable: true }), {
      key: ']',
      shiftKey: false,
      composedPath: () => [element],
    });
    expect(() => keydown!(keyEvent)).toThrow(/detached/);
    expect(() => controller.select('root')).toThrow(/detached/);
  } finally {
    handle.dispose();
  }
});

it('supports external delegating InteractionController wrappers with focus and selection on public attachAccessibility', () => {
  const backing = createInteractionController({
    snapshot: packScene(sampleScene()),
    defaultSelection: ['a'],
  });
  backing.setFocus('a');
  // External wrapper absent from internal observers WeakMap.
  const proxyController: InteractionController = {
    get snapshot() {
      return backing.snapshot;
    },
    get highlightRevision() {
      return backing.highlightRevision;
    },
    get selection() {
      return backing.selection;
    },
    get hoveredId() {
      return backing.hoveredId;
    },
    get focusedId() {
      return backing.focusedId;
    },
    get selectionControlled() {
      return backing.selectionControlled;
    },
    get hoverControlled() {
      return backing.hoverControlled;
    },
    subscribe: (listener) => backing.subscribe(listener),
    getHighlights: () => backing.getHighlights(),
    getTarget: (id) => backing.getTarget(id),
    applyHoverHit: (hit) => backing.applyHoverHit(hit),
    applyClickHit: (hit, mode) => backing.applyClickHit(hit, mode),
    select: (id, mode) => backing.select(id, mode),
    clearSelection: (source) => backing.clearSelection(source),
    setHover: (id, source) => backing.setHover(id, source),
    setFocus: (id, source) => backing.setFocus(id, source),
    sync: (state) => backing.sync(state),
    setScene: (snapshot) => backing.setScene(snapshot),
  };
  const element = new Element();
  const surface = element as unknown as HTMLElement;
  const handle = attachAccessibility(surface, { controller: proxyController, camera });
  try {
    const [tree] = element.children[0]!.children;
    const activeItem = () =>
      tree!.children.find((item) => item.id === surface.getAttribute('aria-activedescendant'));
    // Initial attach with non-null focus and non-empty selection must not crash on observers lookup.
    expect(activeItem()?.getAttribute('aria-selected')).toBe('true');
    // Changing selection while focused on 'a' exercises the changed-selection fallback.
    backing.select('b');
    expect(activeItem()?.getAttribute('aria-selected')).toBe('false');
    // Moving focus onto selected 'b' with unchanged selection exercises the selectedIds fallback.
    backing.setFocus('b');
    expect(activeItem()?.getAttribute('aria-selected')).toBe('true');
  } finally {
    handle.dispose();
  }
});

it('syncs shadow-root Escape capture when an unfocused surface is reparented into a ShadowRoot and focused', () => {
  const { controller } = fixture();
  class MockShadowRoot extends EventTarget {
    readonly mode = 'closed';
    readonly host: Element;
    activeElement: Element | null = null;
    constructor(host: Element) {
      super();
      this.host = host;
    }
  }
  const view = Object.assign(new EventTarget(), {
    Document: class {},
    DocumentFragment: class {},
    ShadowRoot: MockShadowRoot,
    HTMLElement: Element,
    Element,
    HTMLDetailsElement: class {},
    HTMLLabelElement: class {},
    AbortController,
  });
  const doc = Object.assign(new EventTarget(), {
    defaultView: view,
    createElement: () => new Element(),
  });
  const element = new Element();
  Object.defineProperty(element, 'ownerDocument', { value: doc, configurable: true });
  let rootNode: unknown = doc;
  element.getRootNode = () => rootNode as Element;
  const surface = element as unknown as HTMLElement;
  const cancelPlacement = vi.fn(() => true);
  const handle = attachRuntimeAccessibility(
    surface,
    { controller, camera },
    undefined,
    undefined,
    undefined,
    undefined,
    cancelPlacement,
  );
  try {
    const shadowHost = new Element();
    Object.defineProperty(shadowHost, 'ownerDocument', { value: doc, configurable: true });
    shadowHost.getRootNode = () => doc as unknown as Element;
    const shadowRoot = new MockShadowRoot(shadowHost);
    // Reparent while unfocused, then focus surface so syncEscapeShadowRoots attaches on shadowRoot.
    rootNode = shadowRoot;
    shadowRoot.activeElement = element;
    element.dispatchEvent(new Event('focus'));

    const escapeEv = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
      key: 'Escape',
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      repeat: false,
      composedPath: () => [element, shadowRoot],
    });
    Object.defineProperty(escapeEv, 'target', { value: element, configurable: true });
    shadowRoot.dispatchEvent(escapeEv);
    expect(cancelPlacement).toHaveBeenCalledTimes(1);
    expect(escapeEv.defaultPrevented).toBe(true);

    const makeOuterEscape = () => {
      const ev = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
        key: 'Escape',
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        repeat: false,
        composedPath: () => [shadowHost, doc, view],
      });
      Object.defineProperty(ev, 'target', { value: shadowHost, configurable: true });
      return ev;
    };

    // Non-editable surface inside a closed shadow root whose host is inside contenteditable="true"
    // must still accept retargeted outer Escape on doc (origin is surface, not shadowHost).
    Object.defineProperty(shadowHost, 'isContentEditable', { value: true, configurable: true });
    Object.defineProperty(element, 'isContentEditable', { value: false, configurable: true });
    Object.defineProperty(element, 'parentNode', { value: shadowRoot, configurable: true });
    const editableHostEscape = makeOuterEscape();
    doc.dispatchEvent(editableHostEscape);
    expect(cancelPlacement).toHaveBeenCalledTimes(2);
    expect(editableHostEscape.defaultPrevented).toBe(true);

    // An editable surface itself inside the closed shadow root must reject retargeted Escape.
    Object.defineProperty(element, 'isContentEditable', { value: true, configurable: true });
    const editableSurfaceEscape = makeOuterEscape();
    doc.dispatchEvent(editableSurfaceEscape);
    expect(cancelPlacement).toHaveBeenCalledTimes(2);
    expect(editableSurfaceEscape.defaultPrevented).toBe(false);

    // Control ancestor inside closed shadow root must block retargeted outer Escape on doc/view.
    Object.defineProperty(element, 'isContentEditable', { value: false, configurable: true });
    const innerControl = new Element();
    Object.defineProperty(innerControl, 'matches', {
      value: (query: string) => query.includes('button'),
      configurable: true,
    });
    Object.defineProperty(element, 'parentNode', { value: innerControl, configurable: true });
    Object.defineProperty(innerControl, 'parentNode', { value: shadowRoot, configurable: true });
    const outerEscape = makeOuterEscape();
    doc.dispatchEvent(outerEscape);
    expect(cancelPlacement).toHaveBeenCalledTimes(2);
    expect(outerEscape.defaultPrevented).toBe(false);

    // Control ancestor outside the closed shadow host in composedPath must also reject Escape.
    Object.defineProperty(element, 'parentNode', { value: shadowRoot, configurable: true });
    const outerControl = new Element();
    Object.defineProperty(outerControl, 'matches', {
      value: (query: string) => query.includes('button'),
      configurable: true,
    });
    const outerControlEscape = Object.assign(
      new Event('keydown', { bubbles: true, cancelable: true }),
      {
        key: 'Escape',
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        repeat: false,
        composedPath: () => [shadowHost, outerControl, doc, view],
      },
    );
    Object.defineProperty(outerControlEscape, 'target', { value: shadowHost, configurable: true });
    doc.dispatchEvent(outerControlEscape);
    expect(cancelPlacement).toHaveBeenCalledTimes(2);
    expect(outerControlEscape.defaultPrevented).toBe(false);
  } finally {
    handle.dispose();
  }
});
