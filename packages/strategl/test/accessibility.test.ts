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
  type InteractionController,
  type InteractionControllerOptions,
} from '../src/interaction/controller.js';
import {
  buildPyramidTargetIndex,
  buildTargetIndex,
  getControllerTargetIndex,
} from '../src/interaction/target-index.js';
import { packScene } from '../src/layout/pack.js';
import { compileWorldPack, Prisms } from '../src/index.js';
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
    //    an immediate re-pass that clobbers the custom aria-label or re-calls describeTarget.
    const el7 = new Element();
    const surf7 = el7 as unknown as HTMLElement;
    let describeCalls7 = 0;
    let bindAndThrow7 = false;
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
        return 'Announced7';
      },
    });
    try {
      controller.setFocus('n0');
      describeCalls7 = 0;
      bindAndThrow7 = true;
      expect(() => controller.setFocus('n4')).toThrow('format boom 7');
      expect(describeCalls7).toBe(1);
      const [tree7, liveA7, liveB7] = el7.children[0]!.children;
      const activeId7 = surf7.getAttribute('aria-activedescendant');
      const label7 = tree7!.children
        .find((entry) => entry.id === activeId7)
        ?.getAttribute('aria-label');
      expect(label7).toBe('Custom7 n4');
      presentation.publishScene();
      expect(liveA7!.textContent + liveB7!.textContent).toContain('Announced7');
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
    let mode8: 'none' | 'publish-throw' | 'reject-throw' | 'nested-depth' | 'dispose-sibling' =
      'none';
    let publishingAfterNestedWait = false;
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
        if (mode8 === 'nested-depth' && target.id === 'n2') {
          mode8 = 'none';
          pres8.bindScene(buildTargetIndex(snapB));
          ctrl8.setFocus('n4');
          publishingAfterNestedWait = pres8.publishing;
        }
        if (mode8 === 'dispose-sibling' && target.id === 'n0') {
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
    try {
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

      // Recovery with invalidate() advancing revision to 'n2' must refresh ARIA DOM to 'n2'.
      ctrl8.setFocus('n4');
      describeCalls8 = 0;
      mode8 = 'publish-throw';
      mutateOnInvalidate8 = true;
      pres8.bindScene(buildTargetIndex(snapB));
      expect(() => ctrl8.setFocus('n0')).toThrow('offline primary 8a');
      expect(ctrl8.focusedId).toBe('n2');
      const [tree8] = el8.children[0]!.children;
      const activeId8 = surf8.getAttribute('aria-activedescendant');
      const label8 = tree8!.children
        .find((entry) => entry.id === activeId8)
        ?.getAttribute('aria-label');
      expect(label8).toBe('Name8 n2');
      expect(pres8.publishing).toBe(false);

      // Sibling listener disposed by first listener must not be invoked.
      const el8b = new Element();
      const surf8b = el8b as unknown as HTMLElement;
      let siblingCalls8b = 0;
      const handle8b = attachRuntimeAccessibility(surf8b, {
        controller: ctrl8,
        camera,
        describeTarget(target) {
          siblingCalls8b++;
          return `Sib ${target.id}`;
        },
      });
      disposeSibling = () => handle8b.dispose();
      siblingCalls8b = 0;
      mode8 = 'dispose-sibling';
      ctrl8.setFocus('n0');
      expect(siblingCalls8b).toBe(0);

      // Nested depth >= 2: inner waiting refresh must not clear outer presentation.publishing.
      publishingAfterNestedWait = false;
      mode8 = 'nested-depth';
      ctrl8.setFocus('n2');
      expect(publishingAfterNestedWait).toBe(true);
      pres8.publishScene();
      expect(pres8.publishing).toBe(false);

      ctrl8.setFocus('n0');
      mode8 = 'reject-throw';
      pres8.bindScene(buildTargetIndex(snapA), () => {
        throw new Error('secondary reject 8b');
      });
      expect(() => pres8.publishScene()).toThrow('online primary 8b');
      expect(pres8.publishing).toBe(false);
    } finally {
      stop8();
      handle8.dispose();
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
