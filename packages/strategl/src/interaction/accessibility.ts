import { isPlainObject } from '../guards.js';
import { acceptsSurfaceKey } from '../viewport/surface-events.js';
import type { InteractionController } from './controller.js';
import { buildFocusTraversal, type FocusCamera, type FocusTargetInfo } from './focus-traversal.js';

export type { FocusTargetInfo } from './focus-traversal.js';

// Resolve the browser type in the consumer's environment, including ES-only imports.
type Surface = typeof globalThis extends { HTMLElement: { prototype: infer E } } ? E : never;

export type FocusAnnouncementEvent =
  | { readonly type: 'focus'; readonly target: FocusTargetInfo }
  | {
      readonly type: 'select';
      readonly target: FocusTargetInfo;
      readonly selected: boolean;
      readonly selectionCount: number;
    }
  | { readonly type: 'selection-updated'; readonly selectionCount: number }
  | { readonly type: 'focus-cleared' }
  | { readonly type: 'selection-cleared' }
  | { readonly type: 'empty' };

export interface AccessibilityOptions {
  readonly controller: InteractionController;
  readonly camera: FocusCamera;
  /** Name used for the inner tree and an unlabelled surface. Defaults to "Spatial graph". */
  readonly label?: string;
  readonly describeTarget?: (target: FocusTargetInfo) => string;
  /** Return an empty string to suppress the live announcement. */
  readonly formatAnnouncement?: (event: FocusAnnouncementEvent) => string;
}

export interface AccessibilityHandle {
  dispose(): void;
}

type KeySelection =
  | { readonly kind: 'replace' | 'toggle-off'; readonly targetId: string }
  | { readonly kind: 'clear' };

const activeSurfaces = new WeakSet<HTMLElement>();
const surfaceAttributes = [
  'role',
  'tabindex',
  'aria-label',
  'aria-roledescription',
  'aria-activedescendant',
] as const;
const entryAttributes = [
  'aria-label',
  'aria-selected',
  'aria-level',
  'aria-posinset',
  'aria-setsize',
] as const;
const defaultName = 'Spatial graph';
let nextTreeId = 0;

function validateOptions(options: AccessibilityOptions): void {
  if (!isPlainObject(options)) {
    throw new RangeError('Expected accessibility options');
  }
  const { controller, camera, label, describeTarget, formatAnnouncement } = options;
  if (
    !controller ||
    typeof controller.subscribe !== 'function' ||
    typeof controller.setFocus !== 'function' ||
    typeof controller.select !== 'function' ||
    typeof controller.clearSelection !== 'function'
  ) {
    throw new RangeError('Expected an interaction controller');
  }
  if (
    !camera ||
    (camera.mode !== 'isometric' && camera.mode !== 'plan') ||
    !Number.isFinite(camera.centerU) ||
    !Number.isFinite(camera.centerV)
  ) {
    throw new RangeError('Expected a valid focus camera');
  }
  if (label !== undefined && (typeof label !== 'string' || label.trim().length === 0)) {
    throw new RangeError('Expected a nonempty accessibility label');
  }
  if (
    (describeTarget !== undefined && typeof describeTarget !== 'function') ||
    (formatAnnouncement !== undefined && typeof formatAnnouncement !== 'function')
  ) {
    throw new RangeError('Expected accessibility callbacks to be functions');
  }
}

function defaultDescription(target: FocusTargetInfo): string {
  switch (target.kind) {
    case 'node':
      return `Node ${target.id}, in ${target.containerId}`;
    case 'landmark':
      return `Landmark ${target.id} (${target.landmarkKind}), in ${target.containerId}`;
    case 'container':
      return `Container ${target.id}, ${itemCount(target.childCount)}`;
  }
}

function itemCount(count: number): string {
  return `${count} ${count === 1 ? 'item' : 'items'}`;
}

function defaultAnnouncement(
  event: FocusAnnouncementEvent,
  name: (target: FocusTargetInfo) => string,
): string {
  switch (event.type) {
    case 'focus':
      return '';
    case 'select':
      return `${event.selected ? 'Selected' : 'Deselected'} ${name(event.target)}. ${itemCount(event.selectionCount)} selected.`;
    case 'selection-updated':
      return `${itemCount(event.selectionCount)} selected.`;
    case 'focus-cleared':
      return 'Graph focus cleared.';
    case 'selection-cleared':
      return 'Selection cleared.';
    case 'empty':
      return 'No graph items.';
  }
}

function setAttribute(element: HTMLElement, name: string, value: string): void {
  if (element.getAttribute(name) !== value) {
    element.setAttribute(name, value);
  }
}

function hideEntry(entry: HTMLElement): void {
  setAttribute(entry, 'aria-hidden', 'true');
  for (const attr of entryAttributes) {
    entry.removeAttribute(attr);
  }
}

function createTreeId(surface: HTMLElement, view: NonNullable<Document['defaultView']>): string {
  const root = surface.getRootNode();
  const scope =
    root instanceof view.Document || root instanceof view.DocumentFragment ? root : null;
  let id: string;
  do {
    id = `strategl-a11y-${++nextTreeId}`;
  } while (scope && (scope.getElementById(id + '-0') || scope.getElementById(id + '-1')));
  return id;
}

function classifySelection(
  previous: ReadonlySet<string>,
  next: ReadonlySet<string>,
  intent: KeySelection | null,
  info: (id: string, selected: boolean) => FocusTargetInfo | null,
): FocusAnnouncementEvent {
  if (next.size === 0) {
    if (intent?.kind === 'toggle-off' && previous.size === 1 && previous.has(intent.targetId)) {
      const target = info(intent.targetId, false);
      if (target) {
        return { type: 'select', target, selected: false, selectionCount: 0 };
      }
    }
    return { type: 'selection-cleared' };
  }

  if (intent?.kind === 'replace' && next.size === 1 && next.has(intent.targetId)) {
    const target = info(intent.targetId, true);
    if (target) {
      return { type: 'select', target, selected: true, selectionCount: 1 };
    }
  }

  const added = [...next].filter((id) => !previous.has(id));
  const removed = [...previous].filter((id) => !next.has(id));
  const selected = added.length === 1 && (removed.length === 0 || next.size === 1);
  const deselected = removed.length === 1 && added.length === 0;
  if (selected || deselected) {
    const target = info((selected ? added : removed)[0]!, selected);
    if (target) {
      return { type: 'select', target, selected, selectionCount: next.size };
    }
  }
  return { type: 'selection-updated', selectionCount: next.size };
}

export function attachAccessibility(
  surface: Surface,
  options: AccessibilityOptions,
): AccessibilityHandle {
  validateOptions(options);
  const doc = surface.ownerDocument;
  const hostWindow = doc.defaultView;
  if (!hostWindow) {
    throw new Error('Accessibility requires a document with a window');
  }
  const view = hostWindow;
  if (activeSurfaces.has(surface)) {
    throw new RangeError('Accessibility is already attached to this surface');
  }

  const { controller, camera, formatAnnouncement } = options;
  const displayName = (target: FocusTargetInfo): string => {
    const label = options.describeTarget?.(target);
    return label?.trim() ? label : defaultDescription(target);
  };
  const hostLabel = surface.getAttribute('aria-label')?.trim();
  const hostLabelledBy = surface.getAttribute('aria-labelledby');
  const label = options.label?.trim();

  const root = doc.createElement('div');
  root.setAttribute('data-strategl-a11y', 'root');
  root.style.cssText =
    'position:absolute;top:0;left:0;width:1px;height:1px;padding:0;margin:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0;pointer-events:none';
  const tree = root.appendChild(doc.createElement('div'));
  tree.setAttribute('role', 'tree');
  tree.setAttribute('aria-multiselectable', 'true');
  tree.setAttribute('aria-hidden', 'true');
  if (hostLabelledBy?.trim() && label === undefined) {
    tree.setAttribute('aria-labelledby', hostLabelledBy);
  } else {
    tree.setAttribute('aria-label', label ?? (hostLabel || defaultName));
  }

  const id = createTreeId(surface, view);
  const entries = [createEntry(0), createEntry(1)] as const;
  const lives = [createLiveSlot(), createLiveSlot()] as const;
  let activeSlot: 0 | 1 = 1;
  let nextLiveSlot: 0 | 1 = 0;
  let pending: KeySelection | null = null;
  let disposed = false;
  let unsubscribe: () => void = () => {};
  const abort = new view.AbortController();
  const listenerOptions = { signal: abort.signal };
  const original = surfaceAttributes.map((attr) => surface.getAttribute(attr));

  let snapshot = controller.snapshot;
  let selection = controller.selection;
  let selectedIds = new Set(selection);
  let focusedId: string | null = null;
  let traversal: ReturnType<typeof buildFocusTraversal> | undefined;
  let refreshing = false;
  let refreshPending = false;

  activeSurfaces.add(surface);
  try {
    surface.setAttribute('role', 'application');
    if (!surface.hasAttribute('tabindex')) {
      surface.setAttribute('tabindex', '0');
    }
    if (!surface.hasAttribute('aria-roledescription')) {
      surface.setAttribute('aria-roledescription', 'spatial graph');
    }
    if (!hostLabel && !hostLabelledBy?.trim()) {
      surface.setAttribute('aria-label', label ?? defaultName);
    }
    surface.append(root);
    unsubscribe = controller.subscribe(() => refresh(true));
    refresh(false);
    surface.addEventListener('keydown', keydown, listenerOptions);
    surface.addEventListener('blur', resetIntent, listenerOptions);
    surface.addEventListener('pointerdown', resetIntent, { ...listenerOptions, capture: true });
  } catch (error) {
    dispose();
    throw error;
  }

  return { dispose };

  function createEntry(slot: number): HTMLElement {
    const entry = tree.appendChild(doc.createElement('div'));
    entry.id = id + '-' + slot;
    entry.setAttribute('role', 'treeitem');
    entry.setAttribute('aria-hidden', 'true');
    return entry;
  }

  function createLiveSlot(): HTMLElement {
    const region = root.appendChild(doc.createElement('div'));
    region.setAttribute('role', 'status');
    region.setAttribute('aria-live', 'polite');
    region.setAttribute('aria-atomic', 'true');
    return region;
  }

  function table(): ReturnType<typeof buildFocusTraversal> {
    return (traversal ??= buildFocusTraversal(snapshot));
  }

  function announce(event: FocusAnnouncementEvent): void {
    if (disposed || !surface.matches(':focus')) {
      return;
    }
    const message = formatAnnouncement
      ? formatAnnouncement(event)
      : defaultAnnouncement(event, displayName);
    if (message.length > 0 && !disposed && surface.matches(':focus')) {
      lives[1 - nextLiveSlot]!.textContent = '';
      lives[nextLiveSlot].textContent = message;
      nextLiveSlot = nextLiveSlot === 0 ? 1 : 0;
    }
  }

  function renderActive(target: FocusTargetInfo | null, changed: boolean): void {
    if (!target) {
      surface.removeAttribute('aria-activedescendant');
      setAttribute(tree, 'aria-hidden', 'true');
      hideEntry(entries[0]);
      hideEntry(entries[1]);
      return;
    }
    const name = displayName(target);
    if (disposed) {
      return;
    }
    // Publish the next ID while both slots are available to the browser.
    const slot = changed ? (activeSlot === 0 ? 1 : 0) : activeSlot;
    const entry = entries[slot];
    setAttribute(entry, 'aria-label', name);
    setAttribute(entry, 'aria-selected', String(target.selected));
    setAttribute(entry, 'aria-level', String(target.level));
    setAttribute(entry, 'aria-posinset', String(target.posInSet));
    setAttribute(entry, 'aria-setsize', String(target.setSize));
    if (changed) {
      entry.removeAttribute('aria-hidden');
      tree.removeAttribute('aria-hidden');
      surface.setAttribute('aria-activedescendant', entry.id);
      hideEntry(entries[activeSlot]);
      activeSlot = slot;
    }
  }

  function refresh(notify: boolean): void {
    // A description can synchronously change focus while the first render is
    // still in progress. Reconcile again after it completes.
    if (refreshing) {
      refreshPending = true;
      return;
    }
    refreshing = true;
    try {
      syncDom(notify);
      while (refreshPending && !disposed) {
        refreshPending = false;
        syncDom(true);
      }
    } finally {
      refreshing = false;
      refreshPending = false;
    }
  }

  function syncDom(notify: boolean): void {
    const nextSnapshot = controller.snapshot;
    const nextFocus = controller.focusedId;
    const nextSelection = controller.selection;
    const focusChanged = nextFocus !== focusedId;
    const selectionChanged = nextSelection !== selection;
    const sceneChanged = nextSnapshot !== snapshot;
    if (notify && !sceneChanged && !focusChanged && !selectionChanged) {
      return;
    }
    if (sceneChanged) {
      snapshot = nextSnapshot;
      traversal = undefined;
    }
    if (sceneChanged || focusChanged) {
      resetIntent();
    }
    const previousIds = selectedIds;
    const intent = pending;
    if (selectionChanged) {
      selectedIds = new Set(nextSelection);
      selection = nextSelection;
      resetIntent();
    }
    const target = nextFocus === null ? null : table().info(nextFocus, selectedIds.has(nextFocus));
    renderActive(target, focusChanged);
    focusedId = nextFocus;
    if (!notify || !surface.matches(':focus')) {
      return;
    }
    if (focusChanged) {
      announce(target ? { type: 'focus', target } : { type: 'focus-cleared' });
    }
    if (selectionChanged) {
      announce(
        classifySelection(previousIds, selectedIds, intent, (id, selected) =>
          table().info(id, selected),
        ),
      );
    }
  }

  function resetIntent(): void {
    pending = null;
  }

  function handleKey(event: KeyboardEvent): void {
    resetIntent();
    event.preventDefault();
  }

  function moveFocus(next: string | null): void {
    if (next === null) {
      announce({ type: 'empty' });
    } else {
      controller.setFocus(next, 'keyboard');
    }
  }

  function keydown(event: KeyboardEvent): void {
    if (!acceptsSurfaceKey(event, surface, view)) {
      return;
    }
    const { key, shiftKey, ctrlKey, altKey, metaKey, repeat } = event;
    const unmodified = !shiftKey && !ctrlKey && !altKey && !metaKey;
    switch (key) {
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'ArrowUp':
      case 'ArrowDown':
        if (shiftKey && !ctrlKey && !altKey && !metaKey) {
          handleKey(event);
          moveFocus(table().byDirection(focusedId, key, camera));
        }
        break;
      case '[':
      case ']':
        if (!metaKey && (!ctrlKey || altKey)) {
          handleKey(event);
          moveFocus(table().byOrder(focusedId, key));
        }
        break;
      case 'Home':
      case 'End':
        if (unmodified) {
          handleKey(event);
          moveFocus(table().byOrder(focusedId, key));
        }
        break;
      case 'Enter':
      case ' ':
        if (!altKey && !metaKey && focusedId !== null) {
          handleKey(event);
          if (!repeat) {
            const toggle = ctrlKey || shiftKey;
            if (!toggle) {
              pending = { kind: 'replace', targetId: focusedId };
            } else if (selectedIds.has(focusedId)) {
              pending = { kind: 'toggle-off', targetId: focusedId };
            }
            controller.select(focusedId, toggle ? 'toggle' : 'replace', 'keyboard');
          }
        }
        break;
      case 'Escape':
        if (unmodified && (focusedId !== null || selection.length > 0)) {
          handleKey(event);
          if (!repeat) {
            if (focusedId !== null) {
              controller.setFocus(null, 'keyboard');
            } else {
              pending = { kind: 'clear' };
              controller.clearSelection('keyboard');
            }
          }
        }
        break;
    }
  }

  function dispose(): void {
    if (disposed) {
      return;
    }
    disposed = true;
    abort.abort();
    unsubscribe();
    surface.removeAttribute('aria-activedescendant');
    root.remove();
    for (let i = 0; i < surfaceAttributes.length; i++) {
      const attr = surfaceAttributes[i]!;
      const value = original[i]!;
      if (value === null) {
        surface.removeAttribute(attr);
      } else {
        surface.setAttribute(attr, value);
      }
    }
    activeSurfaces.delete(surface);
  }
}
