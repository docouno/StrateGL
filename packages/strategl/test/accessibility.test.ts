import { expect, it, vi } from 'vitest';
import {
  attachAccessibility,
  attachRuntimeAccessibility,
  type FocusAnnouncementEvent,
  type FocusTargetInfo,
} from '../src/interaction/accessibility.js';
import {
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
  } finally {
    handle.dispose();
  }
});
