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
import { packScene } from '../src/layout/pack.js';
import { compileWorldPack, Prisms } from '../src/index.js';
import { buildLayoutPyramid, openPyramidPart } from '../src/layout.js';
import { createPyramidView } from '../src/runtime/pyramid-view.js';
import { prepareAccessibilitySettings } from '../src/runtime/interaction-slot.js';
import { sampleScene } from './scene-fixture.js';

const camera = { mode: 'plan', centerU: 0, centerV: 0 } as const;

class Element extends EventTarget {
  readonly style = {};
  readonly attributes = new Map<string, string>();
  readonly children: Element[] = [];
  readonly ownerDocument = doc;
  textContent = '';
  id = '';
  getRootNode() {
    return this;
  }
  matches(query: string) {
    return query === ':focus';
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  append(child: Element) {
    this.children.push(child);
  }
  appendChild(child: Element) {
    this.append(child);
    return child;
  }
  remove() {
    this.children.length = 0;
  }
  key(key: string) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), {
      key,
      shiftKey: key.startsWith('Arrow'),
      composedPath: () => [this],
    });
    this.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  }
}

const doc = {
  defaultView: {
    Document: class {},
    DocumentFragment: class {},
    HTMLElement: Element,
    Element,
    HTMLDetailsElement: class {},
    HTMLLabelElement: class {},
    AbortController,
  },
  createElement: () => new Element(),
};

function fixture(interaction: Omit<InteractionControllerOptions, 'snapshot' | 'invalidate'> = {}) {
  const snapshot = packScene(sampleScene());
  const { controller, presentation } = createInteractionControllerWithLifetime(
    { interaction, snapshot },
    () => true,
  );
  const element = new Element();
  const surface = element as unknown as HTMLElement;
  return { snapshot, controller, presentation, element, surface };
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
        installation: { reveal: vi.fn(), retry: vi.fn() },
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
  onRead(snapshot.landmarks[0]!, 'id', () => presentation.clear(null));
  controller.setFocus('a');
  expect(controller.getTarget('a')).toBeNull();
  expect(formatAnnouncement).not.toHaveBeenCalled();
  expect(surface.getAttribute('aria-activedescendant')).toBeNull();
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
