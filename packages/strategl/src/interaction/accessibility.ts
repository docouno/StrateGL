import { check } from '../guards.js';
import type { CameraView } from '../viewport/camera.js';
import {
  acceptsSurfaceKey,
  pathHasControl,
  type Surface,
  type SurfaceKeys,
} from '../viewport/surface-events.js';
import {
  acceptsKeyboardInput,
  awaitingFocus,
  awaitingScene,
  dispatchInput,
  isControllerSelected,
  subscribeAccessibility,
  type BaseController,
  type InteractionController,
  type InteractionTarget,
} from './controller.js';
import {
  buildFocusTraversal,
  focusTargetInfo,
  type FocusTargetInfo,
  type FocusTraversal,
} from './focus-traversal.js';
import {
  buildTargetIndex,
  findSingleSelectionDelta,
  getControllerTargetIndex,
  idAtSlot,
  isPresented,
  sameArray,
  targetFor,
  type SelectionDelta,
  type TargetIndex,
  type TargetSnapshot,
} from './target-index.js';

export type { FocusTargetInfo } from './focus-traversal.js';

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
  readonly camera: Pick<CameraView, 'mode' | 'centerU' | 'centerV'>;
  /** Name used for the inner tree and an unlabelled surface. Defaults to "Spatial graph". */
  readonly label?: string;
  readonly describeTarget?: (target: FocusTargetInfo) => string;
  /** Return an empty string to suppress the live announcement. */
  readonly formatAnnouncement?: (event: FocusAnnouncementEvent) => string;
}

export interface AccessibilityHandle {
  dispose(): void;
}

interface KeySelection {
  readonly kind: 'replace' | 'toggle-off';
  readonly targetId: string;
}

const activeSurfaces = /* @__PURE__ */ new WeakSet<HTMLElement>();
const EMPTY_SELECTION: readonly string[] = /* @__PURE__ */ Object.freeze([]);
const noop = (): void => {};
const entryAttributes = [
  'aria-label',
  'aria-selected',
  'aria-level',
  'aria-posinset',
  'aria-setsize',
] as const;
const defaultName = 'Spatial graph';
const LAZY_SCAN_ENTITY_LIMIT = 1024;
const LAZY_SCAN_CHUNK_OVERHEAD = 16;
const LAZY_SCAN_BUILD_FACTOR = 4;
const MAX_FORMAT_PASSES = 8;
let nextTreeId = 0;

export interface RuntimeAccessibilityHandle extends AccessibilityHandle {
  detach(): HTMLElement | undefined;
}

function createAccessibilityHandle(
  binding: { clear(): void; root: HTMLElement } | undefined,
): RuntimeAccessibilityHandle {
  function detach(): HTMLElement | undefined {
    const current = binding;
    binding = undefined;
    try {
      current?.clear();
    } catch (error) {
      current?.root.remove();
      throw error;
    }
    return current?.root;
  }
  return {
    detach,
    dispose() {
      detach()?.remove();
    },
  };
}

function estimateFallbackScanWork(
  targetIndex: TargetIndex,
  target: InteractionTarget,
  budget: number,
): number {
  let work = targetIndex.containerCount;
  if (
    target.kind === 'container' ||
    work >= budget ||
    target.storage !== 'snapshot' ||
    targetIndex.storage !== 'snapshot'
  ) {
    return work;
  }
  const fi = target.fragmentIndex;
  const fragEntities = targetIndex.fragmentEntityCounts[fi]!;
  if (work + fragEntities >= budget) {
    return work + fragEntities;
  }
  const minChunk = targetIndex.fragmentMinChunk[fi]!;
  const maxChunk = targetIndex.fragmentMaxChunk[fi]!;
  for (let ci = minChunk; ci <= maxChunk; ci++) {
    work +=
      LAZY_SCAN_CHUNK_OVERHEAD +
      targetIndex.chunkNodeCounts[ci]! +
      targetIndex.chunkLandmarkCounts[ci]!;
    if (work >= budget) {
      return work;
    }
  }
  return work;
}

export interface PreparedAccessibilityOptions {
  readonly label?: string;
  readonly describeTarget?: (target: FocusTargetInfo) => string;
  readonly formatAnnouncement?: (event: FocusAnnouncementEvent) => string;
  readonly receiver?: object;
}

type RuntimeAccessibilityOptions = Omit<AccessibilityOptions, 'controller'> & {
  readonly controller: BaseController;
  readonly deferDescription?: () => boolean;
};

export function validateAccessibilityOptions(
  options: Omit<AccessibilityOptions, 'controller' | 'camera'>,
): PreparedAccessibilityOptions {
  check(
    options !== null && typeof options === 'object' && !Array.isArray(options),
    'Expected accessibility options',
  );
  const { label, describeTarget, formatAnnouncement } = options;
  check(
    label === undefined || (typeof label === 'string' && label.trim().length > 0),
    'Expected a nonempty accessibility label',
  );
  check(
    (describeTarget === undefined || typeof describeTarget === 'function') &&
      (formatAnnouncement === undefined || typeof formatAnnouncement === 'function'),
    'Expected accessibility callbacks to be functions',
  );
  return {
    ...(label !== undefined && { label: label.trim() }),
    ...(describeTarget !== undefined && { describeTarget }),
    ...(formatAnnouncement !== undefined && { formatAnnouncement }),
    ...((describeTarget !== undefined || formatAnnouncement !== undefined) && {
      receiver: options,
    }),
  };
}

function validateOptions(options: RuntimeAccessibilityOptions, receiver?: object) {
  const fields = validateAccessibilityOptions(options);
  const { controller, camera } = options;
  check(
    Boolean(controller) &&
      typeof controller.getTarget === 'function' &&
      typeof controller.subscribe === 'function' &&
      typeof controller.setFocus === 'function' &&
      typeof controller.select === 'function' &&
      typeof controller.clearSelection === 'function',
    'Expected an interaction controller',
  );
  check(
    Boolean(camera) &&
      (camera.mode === 'isometric' || camera.mode === 'plan') &&
      Number.isFinite(camera.centerU) &&
      Number.isFinite(camera.centerV),
    'Expected a valid focus camera',
  );
  return {
    controller,
    camera,
    label: fields.label,
    describeTarget: fields.describeTarget,
    formatAnnouncement: fields.formatAnnouncement,
    receiver: fields.receiver !== undefined ? (receiver ?? fields.receiver) : undefined,
  };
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

// A hidden delivery can renumber every slot. Compare only the presented
// IDs, their displayed parents and their carriers within the same map.
function samePyramidTargets(before: TargetIndex | null, after: TargetIndex | null): boolean {
  if (
    before === after ||
    before?.storage !== 'pyramid' ||
    after?.storage !== 'pyramid' ||
    before.snapshot.part !== after.snapshot.part
  ) {
    return false;
  }
  const a = before.view;
  const b = after.view;
  if (!a || !b || a.unsupported !== b.unsupported || a.slots.length !== b.slots.length) {
    return false;
  }
  for (let i = 0; i < a.slots.length; i++) {
    const slot = a.slots[i]!;
    const id = idAtSlot(before.snapshot, slot);
    if (!b.visible(id)) {
      return false;
    }
    const next = after.slots.get(id)!;
    const parent = a.parent(slot);
    const nextParent = b.parent(next);
    const owner = parent < 0 ? null : idAtSlot(before.snapshot, parent);
    const nextOwner = nextParent < 0 ? null : idAtSlot(after.snapshot, nextParent);
    if (owner !== nextOwner) {
      return false;
    }
    if (slot >= before.containerCount) {
      const old = a.address?.(slot - before.containerCount);
      const current = b.address?.(next - after.containerCount);
      if (
        old?.partId !== current?.partId ||
        old?.source !== current?.source ||
        old?.row !== current?.row
      ) {
        return false;
      }
    }
  }
  return true;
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
  prev: ReadonlySet<string>,
  next: ReadonlySet<string>,
  delta: SelectionDelta | undefined,
  selection: readonly string[],
  intent: KeySelection | null,
  info: (id: string, selected: boolean) => FocusTargetInfo | null,
): FocusAnnouncementEvent | null {
  if (selection.length === 0) {
    if (prev.size === 0) {
      return null;
    }
    if (delta !== undefined) {
      const target = info(delta.id, false);
      if (target) {
        return { type: 'select', target, selected: false, selectionCount: 0 };
      }
    }
    return { type: 'selection-cleared' };
  }

  if (intent?.kind === 'replace' && selection.length === 1 && selection[0] === intent.targetId) {
    const target = info(intent.targetId, true);
    if (target) {
      return { type: 'select', target, selected: true, selectionCount: 1 };
    }
  }

  if (delta !== undefined) {
    const target = info(delta.id, delta.added);
    return target
      ? { type: 'select', target, selected: delta.added, selectionCount: selection.length }
      : { type: 'selection-updated', selectionCount: selection.length };
  }

  if (Math.abs(next.size - prev.size) > 1 && next.size !== 1) {
    return { type: 'selection-updated', selectionCount: next.size };
  }

  let addedCount = 0;
  let addedId = '';
  for (const id of next) {
    if (!prev.has(id)) {
      addedId = id;
      if (++addedCount > 1) {
        return { type: 'selection-updated', selectionCount: next.size };
      }
    }
  }
  if (addedCount === 1 && next.size === 1) {
    const target = info(addedId, true);
    return target
      ? { type: 'select', target, selected: true, selectionCount: 1 }
      : { type: 'selection-updated', selectionCount: 1 };
  }

  let removedCount = 0;
  let removedId = '';
  for (const id of prev) {
    if (!next.has(id)) {
      removedId = id;
      if (++removedCount > 1) {
        return { type: 'selection-updated', selectionCount: next.size };
      }
    }
  }

  if (addedCount === 0 && removedCount === 0) {
    return null;
  }
  if (addedCount === 1 && removedCount === 0) {
    const target = info(addedId, true);
    if (target) {
      return { type: 'select', target, selected: true, selectionCount: next.size };
    }
  } else if (removedCount === 1 && addedCount === 0) {
    const target = info(removedId, false);
    if (target) {
      return { type: 'select', target, selected: false, selectionCount: next.size };
    }
  }
  return { type: 'selection-updated', selectionCount: next.size };
}

function placementVersion(index: TargetIndex | null): number | undefined {
  return index?.storage === 'snapshot' ? index.placementRevision : undefined;
}

function installedTraversal(index: TargetIndex | null): FocusTraversal | undefined {
  return index?.storage === 'snapshot' && index.base && index.view === undefined
    ? buildFocusTraversal(index)
    : undefined;
}

export function attachAccessibility(
  surface: Surface,
  options: AccessibilityOptions,
): AccessibilityHandle {
  const handle = createAccessibility(surface, options, false);
  return { dispose: () => handle.dispose() };
}

export function attachRuntimeAccessibility(
  surface: Surface,
  options: RuntimeAccessibilityOptions,
  keys?: SurfaceKeys,
  explicitReceiver?: object,
  onAttach?: (handle: RuntimeAccessibilityHandle) => void,
  nodeName?: (id: string) => string | undefined,
  cancelPlacement?: () => boolean,
): RuntimeAccessibilityHandle {
  return createAccessibility(
    surface,
    options,
    true,
    keys,
    explicitReceiver,
    onAttach,
    nodeName,
    cancelPlacement,
  );
}

function createAccessibility(
  surface: Surface,
  options: RuntimeAccessibilityOptions,
  runtime: boolean,
  keys?: SurfaceKeys,
  explicitReceiver?: object,
  onAttach?: (handle: RuntimeAccessibilityHandle) => void,
  nodeName?: (id: string) => string | undefined,
  cancelPlacement?: () => boolean,
): RuntimeAccessibilityHandle {
  const { controller, camera, label, describeTarget, formatAnnouncement, receiver } =
    validateOptions(options, explicitReceiver);
  check(
    surface !== null &&
      typeof surface === 'object' &&
      'ownerDocument' in surface &&
      surface.ownerDocument !== null &&
      typeof surface.ownerDocument === 'object',
    'Expected an HTML element surface',
  );
  const doc = surface.ownerDocument;
  const hostWindow = doc.defaultView;
  if (!hostWindow) {
    throw new Error('Accessibility requires a document with a window');
  }
  const view = hostWindow;
  check(surface instanceof view.HTMLElement, 'Expected an HTML element surface');
  check(!activeSurfaces.has(surface), 'Accessibility is already attached to this surface');

  const hasCustomFormatter = describeTarget !== undefined || formatAnnouncement !== undefined;
  const deferDescription = runtime ? options.deferDescription : undefined;
  const fallbackName = (target: FocusTargetInfo) =>
    (target.kind === 'node' ? nodeName?.(target.id) : undefined) ?? defaultDescription(target);
  const displayName = (target: FocusTargetInfo): string => {
    const name = describeTarget && Reflect.apply(describeTarget, receiver, [target]);
    return name?.trim() ? name : fallbackName(target);
  };
  const hostLabel = surface.getAttribute('aria-label')?.trim();
  const hostLabelledBy = surface.getAttribute('aria-labelledby');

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
  let activeId: string | null = null;
  let activeSelected = false;
  let activeDomDirty = false;
  let activeViewDirty = false;
  let pendingFocus = false;
  let nextLiveSlot: 0 | 1 = 0;
  let pending: KeySelection | null = null;
  let disposed = false;
  let unsubscribe: () => void = noop;
  const abort = new view.AbortController();
  const listenerOptions = { signal: abort.signal };
  const escapeShadowRoots: WeakRef<ShadowRoot>[] = [];
  const borrowed: Array<readonly [string, string | null]> = [];

  let index = getControllerTargetIndex(controller);
  let snapshot: TargetSnapshot | null | undefined = index?.snapshot ?? controller.snapshot;
  let revision = 0;
  let announcementRevision = 0;
  let targets = index?.view;
  let selection: readonly string[] = controller.selection;
  let selectedIds = new Set(selection);
  let focusedId: string | null = null;
  let focusedTarget: FocusTargetInfo | null = null;
  let placement = placementVersion(index);
  let traversal = installedTraversal(index);
  let cancelledWithEscape = false;
  let handledEscape: WeakSet<KeyboardEvent> | undefined;
  let fallbackIndex: TargetIndex | undefined;
  let fallbackScanWork = 0;
  let refreshing = false;
  let refreshPending = false;

  const handle = createAccessibilityHandle({ clear, root });
  activeSurfaces.add(surface);
  let owned = false;
  try {
    borrowed.push(['aria-activedescendant', surface.getAttribute('aria-activedescendant')]);
    borrowAttribute('role', 'application');
    if (!surface.hasAttribute('tabindex')) {
      borrowAttribute('tabindex', '0');
    }
    if (!surface.hasAttribute('aria-roledescription')) {
      borrowAttribute('aria-roledescription', 'spatial graph');
    }
    if (!hostLabel && !hostLabelledBy?.trim()) {
      borrowAttribute('aria-label', label ?? defaultName);
    }
    surface.append(root);
    const unsub = subscribeAccessibility(controller, (clear) =>
      clear ? resetGraph() : refresh(true),
    );
    check(typeof unsub === 'function', 'Expected an interaction controller');
    unsubscribe = unsub;
    surface.addEventListener('keydown', resetKeyIntent, { ...listenerOptions, capture: true });
    surface.addEventListener('keydown', keydown, listenerOptions);
    if (cancelPlacement) {
      view.addEventListener('keydown', captureEscape, { ...listenerOptions, capture: true });
      doc.addEventListener('keydown', captureEscape, { ...listenerOptions, capture: true });
      surface.addEventListener('focus', syncEscapeShadowRoots, listenerOptions);
      syncEscapeShadowRoots();
    }
    surface.addEventListener('blur', resetIntent, listenerOptions);
    surface.addEventListener('pointerdown', resetIntent, { ...listenerOptions, capture: true });
    // Finish attaching input before the first description. A nested scene
    // can keep the controller even if the old description then throws.
    if (onAttach) {
      onAttach(handle);
      owned = true;
    }
    refresh(false);
  } catch (error) {
    if (!owned) {
      handle.dispose();
    }
    throw error;
  }

  return handle;

  function borrowAttribute(name: string, value: string): void {
    const prior = surface.getAttribute(name);
    surface.setAttribute(name, value);
    borrowed.push([name, prior]);
  }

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

  function targetIndexFor(live: TargetIndex | null): TargetIndex {
    if (live !== null) {
      return live;
    }
    const source = controller.snapshot;
    check(source !== null, 'Expected a snapshot for an external controller');
    if (fallbackIndex?.storage === 'snapshot' && fallbackIndex.source === source) {
      return fallbackIndex;
    }
    const next = buildTargetIndex(source);
    if (!disposed && source === snapshot) {
      fallbackIndex = next;
    }
    return next;
  }

  function ownsView(
    owner: TargetIndex | null,
    source: TargetSnapshot | null | undefined,
    shown: TargetIndex['view'],
  ): boolean {
    return (
      !disposed &&
      getControllerTargetIndex(controller) === owner &&
      owner?.view === shown &&
      (owner !== index || placementVersion(owner) === placement) &&
      (owner?.snapshot ?? controller.snapshot) === source
    );
  }

  function table(owner: TargetIndex | null): FocusTraversal | undefined {
    const shown = owner?.view;
    const current = targetIndexFor(owner);
    if (current === index && placementVersion(current) !== placement) {
      return undefined;
    }
    if (traversal && current === (index ?? fallbackIndex) && shown === targets) {
      return traversal;
    }
    const next = buildFocusTraversal(current);
    const source = !owner && current.storage === 'snapshot' ? current.source : current.snapshot;
    if (!ownsView(owner, source, shown)) {
      return undefined;
    }
    if (current === (index ?? fallbackIndex) && shown === targets) {
      traversal = next;
    }
    return next;
  }

  function readTarget(targetId: string): InteractionTarget | null {
    return dispatchInput(controller, (input) => input.getTarget(targetId));
  }

  function resolveTargetInfo(
    targetId: string,
    selected: boolean,
    resolvedTarget?: InteractionTarget,
  ): FocusTargetInfo | null {
    const currentIndex = getControllerTargetIndex(controller);
    const currentSnapshot = currentIndex?.snapshot ?? controller.snapshot;
    const currentView = currentIndex?.view;
    if (
      !isPresented(currentView, targetId) ||
      (currentIndex === index && placementVersion(currentIndex) !== placement)
    ) {
      return null;
    }
    if (currentSnapshot === snapshot && currentIndex === index && currentView === targets) {
      if (focusedTarget !== null && focusedTarget.id === targetId) {
        return focusedTarget.selected === selected
          ? focusedTarget
          : Object.freeze({ ...focusedTarget, selected });
      }
      const cached = traversal;
      if (cached) {
        return cached.info(targetId, selected);
      }
    }
    const resolved = resolvedTarget ?? readTarget(targetId);
    if (resolved === null || !ownsView(currentIndex, currentSnapshot, currentView)) {
      return null;
    }
    const targetIndex = targetIndexFor(currentIndex);
    // Row addresses belong to one installation. For an external controller
    // resolve the ID in the same snapshot used for traversal and labels.
    const target = currentIndex ? resolved : targetFor(targetIndex, targetId);
    if (target === null) {
      return null;
    }
    if (currentSnapshot !== null && currentSnapshot === snapshot && currentView === undefined) {
      const totalTargets = targetIndex.slots.size;
      const remainingBudget =
        Math.max(LAZY_SCAN_ENTITY_LIMIT, totalTargets * LAZY_SCAN_BUILD_FACTOR) - fallbackScanWork;
      const callWork = estimateFallbackScanWork(targetIndex, target, remainingBudget);
      if (callWork >= remainingBudget) {
        return table(currentIndex)?.info(targetId, selected) ?? null;
      }
      fallbackScanWork += callWork;
    }
    return focusTargetInfo(targetIndex, target, selected);
  }

  function resolveAnnouncementInfo(targetId: string, selected: boolean): FocusTargetInfo | null {
    const currentView = getControllerTargetIndex(controller)?.view;
    if (!isPresented(currentView, targetId)) {
      return null;
    }
    // Default node/landmark select announcements never read hierarchy counts or sibling positions,
    // so skip focusTargetInfo() scanning on pointer-only clicks when no custom formatter is supplied.
    if (!hasCustomFormatter && currentView === undefined) {
      const target = readTarget(targetId);
      if (target === null) {
        return null;
      }
      if (target.kind === 'node') {
        return {
          kind: 'node',
          id: target.id,
          containerId: target.containerId,
          fragmentId: target.fragmentId,
          selected,
          level: 0,
          posInSet: 0,
          setSize: 0,
          childCount: 0,
        };
      }
      if (target.kind === 'landmark') {
        return {
          kind: 'landmark',
          id: target.id,
          landmarkKind: target.landmarkKind,
          containerId: target.containerId,
          fragmentId: target.fragmentId,
          selected,
          level: 0,
          posInSet: 0,
          setSize: 0,
          childCount: 0,
        };
      }
      return resolveTargetInfo(targetId, selected, target);
    }
    return resolveTargetInfo(targetId, selected);
  }

  function formatEvent(event: FocusAnnouncementEvent): string {
    if (disposed || !surface.matches(':focus')) {
      return '';
    }
    return formatAnnouncement
      ? Reflect.apply(formatAnnouncement, receiver, [event])
      : defaultAnnouncement(event, displayName);
  }

  function publishLive(message: string): void {
    if (message.length > 0 && !disposed && surface.matches(':focus')) {
      lives[1 - nextLiveSlot]!.textContent = '';
      lives[nextLiveSlot].textContent = message;
      nextLiveSlot = nextLiveSlot === 0 ? 1 : 0;
    }
  }

  // Revocation can happen inside a description or formatter, before refresh
  // is allowed to recurse. Remove both the DOM and its source immediately.
  function hasEscapeShadowRoot(root: ShadowRoot): boolean {
    for (const ref of escapeShadowRoots) {
      if (ref.deref() === root) {
        return true;
      }
    }
    return false;
  }

  function syncEscapeShadowRoots(): void {
    if (disposed || !cancelPlacement) {
      return;
    }
    let rootNode = surface.getRootNode();
    if (!(rootNode instanceof view.ShadowRoot)) {
      if (escapeShadowRoots.length > 0) {
        for (const ref of escapeShadowRoots) {
          const root = ref.deref();
          if (root) {
            root.removeEventListener('keydown', captureEscape, true);
          }
        }
        escapeShadowRoots.length = 0;
      }
      return;
    }
    const next: ShadowRoot[] = [];
    while (rootNode instanceof view.ShadowRoot) {
      next.push(rootNode);
      rootNode = rootNode.host.getRootNode();
    }
    for (let i = escapeShadowRoots.length - 1; i >= 0; i--) {
      const root = escapeShadowRoots[i]!.deref();
      if (!root) {
        escapeShadowRoots.splice(i, 1);
      } else if (!next.includes(root)) {
        root.removeEventListener('keydown', captureEscape, true);
        escapeShadowRoots.splice(i, 1);
      }
    }
    for (const root of next) {
      if (!hasEscapeShadowRoot(root)) {
        root.addEventListener('keydown', captureEscape, true);
        escapeShadowRoots.push(new WeakRef(root));
      }
    }
  }

  function resetGraph(): void {
    syncEscapeShadowRoots();
    revision++;
    announcementRevision++;
    index = getControllerTargetIndex(controller);
    snapshot = index?.snapshot;
    targets = index?.view;
    placement = placementVersion(index);
    traversal = undefined;
    cancelledWithEscape = false;
    fallbackIndex = undefined;
    fallbackScanWork = 0;
    focusedId = null;
    focusedTarget = null;
    pendingFocus = false;
    pending = null;
    selection = disposed ? EMPTY_SELECTION : controller.selection;
    selectedIds.clear();
    activeDomDirty = false;
    activeViewDirty = false;
    activeSelected = false;
    lives[0].textContent = '';
    lives[1].textContent = '';
    renderActive(null, true, '');
  }

  function renderActive(target: FocusTargetInfo | null, newView: boolean, name: string): void {
    if (!target) {
      surface.removeAttribute('aria-activedescendant');
      setAttribute(tree, 'aria-hidden', 'true');
      hideEntry(entries[0]);
      hideEntry(entries[1]);
      activeId = null;
      activeSelected = false;
      return;
    }
    const activate = newView || target.id !== activeId;
    // Publish the next ID while both slots are available to the browser.
    const slot = activate ? (activeSlot === 0 ? 1 : 0) : activeSlot;
    const entry = entries[slot];
    setAttribute(entry, 'aria-label', name);
    setAttribute(entry, 'aria-selected', String(target.selected));
    setAttribute(entry, 'aria-level', String(target.level));
    setAttribute(entry, 'aria-posinset', String(target.posInSet));
    setAttribute(entry, 'aria-setsize', String(target.setSize));
    activeSelected = target.selected;
    if (activate) {
      entry.removeAttribute('aria-hidden');
      tree.removeAttribute('aria-hidden');
      surface.setAttribute('aria-activedescendant', entry.id);
      hideEntry(entries[activeSlot]);
      activeSlot = slot;
      activeId = target.id;
    }
  }

  function refresh(notify: boolean): void {
    if (disposed) {
      return;
    }
    // A description can synchronously change focus while the first render is
    // still in progress. Reconcile again after it completes.
    if (refreshing) {
      refreshPending = true;
      if (awaitingScene(controller)) {
        // A formatter may be installing another scene. Update its active
        // item synchronously without entering either host formatter again.
        revision++;
        syncDom(notify, true);
      }
      return;
    }
    let failure: { error: unknown } | undefined;
    refreshing = true;
    try {
      for (let pass = 0; pass <= MAX_FORMAT_PASSES; pass++) {
        refreshPending = false;
        try {
          syncDom(notify, pass === MAX_FORMAT_PASSES);
        } catch (error) {
          // Reconcile any newer focus before reporting the original error.
          failure ??= { error };
        }
        if (!refreshPending || disposed) {
          break;
        }
        notify = true;
      }
    } finally {
      refreshing = false;
    }
    if (failure) {
      throw failure.error;
    }
  }

  // Host callbacks can synchronously replace the scene or change the interaction.
  function stillCurrent(focus: string | null, selected: readonly string[]): boolean {
    return (
      ownsView(index, snapshot, targets) &&
      controller.focusedId === focus &&
      sameArray(controller.selection, selected)
    );
  }

  function syncDom(notify: boolean, fallback: boolean): void {
    syncEscapeShadowRoots();
    const owner = revision;
    const nextIndex = getControllerTargetIndex(controller);
    const nextSnapshot = nextIndex?.snapshot ?? controller.snapshot;
    const nextTargets = nextIndex?.view;
    const nextFocus = controller.focusedId;
    const nextSelection = controller.selection;
    const focusChanged = nextFocus !== focusedId;
    const viewChanged = nextTargets !== targets;
    const rebind = viewChanged || nextSnapshot !== snapshot || nextIndex !== index;
    const nextPlacement = placementVersion(nextIndex);
    const moved = nextPlacement !== placement;
    const presentationChanged = moved || (rebind && !samePyramidTargets(index, nextIndex));
    // Even when the ARIA tree is unchanged, traversal must use the new slots.
    if (rebind) {
      const nextTraversal = installedTraversal(nextIndex);
      snapshot = nextSnapshot;
      index = nextIndex;
      targets = nextTargets;
      traversal = nextTraversal;
      fallbackIndex = undefined;
      fallbackScanWork = 0;
    } else if (moved && nextIndex?.storage === 'snapshot') {
      // The visible IDs and owners can stay unchanged even when their
      // traversal order, directional neighbors and descriptions change.
      if (traversal?.move) {
        traversal.move(nextIndex.movedRanks!);
      } else {
        traversal = undefined;
      }
    }
    placement = nextPlacement;
    const awaitingNow = awaitingScene(controller);
    let selectionChecked = false;
    let selectionChanged = false;
    function isSelectionChanged(): boolean {
      if (!selectionChecked) {
        selectionChecked = true;
        selectionChanged = !sameArray(nextSelection, selection);
      }
      return selectionChanged;
    }
    const selected =
      nextFocus !== null &&
      nextSelection.length > 0 &&
      (isControllerSelected(controller, nextFocus) ??
        (!isSelectionChanged() ? selectedIds.has(nextFocus) : nextSelection.includes(nextFocus)));
    if (
      notify &&
      !activeDomDirty &&
      !presentationChanged &&
      nextFocus === activeId &&
      (nextFocus === null || selected === activeSelected) &&
      (awaitingNow || (!activeViewDirty && !pendingFocus && !focusChanged && !isSelectionChanged()))
    ) {
      return;
    }
    const intent = presentationChanged ? null : pending;
    if (presentationChanged) {
      // The lookup cache switches views before calling the host. A description
      // interrupted by sync() still owes the new view its own active slot.
      announcementRevision++;
      activeViewDirty ||= viewChanged;
      pendingFocus = false;
      resetIntent();
      lives[0].textContent = '';
      lives[1].textContent = '';
    }
    const announceOwner = announcementRevision;
    if (presentationChanged || activeId !== nextFocus) {
      focusedTarget = null;
    }
    activeDomDirty = true;
    const target = nextFocus === null ? null : resolveTargetInfo(nextFocus, selected);
    const focusUpdated = focusChanged || (activeViewDirty && target !== null);
    let name = '';
    let provisional = false;
    let failure: { error: unknown } | undefined;
    if (target) {
      if (describeTarget && (owner !== revision || !stillCurrent(nextFocus, nextSelection))) {
        return;
      }
      try {
        // Commands during an upload still need the new active item. Call the
        // host after upload so its exception reaches the application.
        provisional = Boolean(
          !fallback &&
          describeTarget &&
          awaitingScene(controller) &&
          deferDescription?.() &&
          awaitingScene(controller),
        );
        if (fallback || provisional) {
          name = fallbackName(target);
        } else if (owner === revision && stillCurrent(nextFocus, nextSelection)) {
          name = displayName(target);
        }
      } catch (error) {
        failure = { error };
      }
    }
    if (owner !== revision || !stillCurrent(nextFocus, nextSelection)) {
      // The controller can queue the next notification until we return.
      // Settle the active item before propagating a failed description.
      refreshPending ||= owner === revision;
      if (failure) {
        throw failure.error;
      }
      return;
    }
    const descriptionFailed = Boolean(failure);
    if (target && failure) {
      name = fallbackName(target);
    }
    const awaiting = awaitingScene(controller);
    renderActive(target, !awaiting && activeViewDirty, name);
    focusedTarget = target;
    if (awaiting) {
      // Only the active item is provisional. Compare the eventual catalog
      // with the last confirmed focus and selection, even across a second
      // replacement that keeps the same IDs but supplies different names.
      activeDomDirty = Boolean(fallback || provisional || failure);
      if (failure) {
        throw failure.error;
      }
      return;
    }
    activeViewDirty = false;
    const changedSelection = isSelectionChanged();
    let nextIds = selectedIds;
    let singleDelta: SelectionDelta | undefined;
    if (changedSelection) {
      if (nextSelection.length === 0) {
        if (
          intent?.kind === 'toggle-off' &&
          selectedIds.size === 1 &&
          selectedIds.has(intent.targetId)
        ) {
          singleDelta = { id: intent.targetId, added: false };
        }
      } else {
        const delta =
          selectedIds.size === selection.length
            ? findSingleSelectionDelta(selection, nextSelection)
            : undefined;
        if (delta !== undefined && delta.added !== selectedIds.has(delta.id)) {
          singleDelta = delta;
        } else {
          nextIds = new Set(nextSelection);
        }
      }
    }
    const announce =
      !failure && !fallback && notify && surface.matches(':focus') && nextTargets !== null;
    if (announce) {
      const event = changedSelection
        ? classifySelection(
            selectedIds,
            nextIds,
            singleDelta,
            nextSelection,
            intent,
            resolveAnnouncementInfo,
          )
        : null;
      const messages: string[] = [];
      const announceFocus = focusUpdated || pendingFocus;
      try {
        if (
          announceFocus &&
          owner === revision &&
          !awaitingScene(controller) &&
          stillCurrent(nextFocus, nextSelection)
        ) {
          const msg = formatEvent(target ? { type: 'focus', target } : { type: 'focus-cleared' });
          if (msg.length > 0) {
            messages.push(msg);
          }
        }
        if (
          event &&
          owner === revision &&
          !awaitingScene(controller) &&
          stillCurrent(nextFocus, nextSelection)
        ) {
          const msg = formatEvent(event);
          if (msg.length > 0) {
            messages.push(msg);
          }
        }
      } catch (error) {
        failure = { error };
      }
      if (owner !== revision || !stillCurrent(nextFocus, nextSelection)) {
        // Retry on the new catalog, resolving the target and its name there.
        if (announceOwner === announcementRevision) {
          pendingFocus = announceFocus;
        }
        if (owner === revision) {
          refreshPending = true;
        }
        if (failure) {
          throw failure.error;
        }
        return;
      }
      if (awaitingScene(controller)) {
        // A nested same-snapshot offline bindScene must keep announcements
        // pending until the new installation publishes. The active DOM item
        // was already rendered above; controller.ts re-arms dirtySubscribe.
        pendingFocus = announceFocus;
        activeDomDirty = false;
        if (failure) {
          throw failure.error;
        }
        return;
      }
      if (!failure && messages.length > 0) {
        publishLive(messages.join(' '));
      }
    }
    if (
      failure ||
      fallback ||
      (!announce && nextIndex?.storage === 'pyramid' && (focusChanged || changedSelection))
    ) {
      lives[0].textContent = '';
      lives[1].textContent = '';
    }

    // Only confirm a delta after both formatters have seen the same state.
    // In particular, keep the previous set intact through a nested setScene.
    pendingFocus = false;
    activeDomDirty = descriptionFailed;
    if (changedSelection) {
      if (nextSelection.length === 0) {
        selectedIds.clear();
      } else if (singleDelta) {
        if (singleDelta.added) {
          selectedIds.add(singleDelta.id);
        } else {
          selectedIds.delete(singleDelta.id);
        }
      } else {
        selectedIds = nextIds;
      }
      selection = nextSelection;
    }
    if (changedSelection || focusChanged) {
      resetIntent();
    }
    focusedId = nextFocus;
    if (failure) {
      throw failure.error;
    }
  }

  function resetIntent(): void {
    syncEscapeShadowRoots();
    pending = null;
    cancelledWithEscape = false;
  }

  function resetKeyIntent(event: KeyboardEvent): void {
    if (!event.repeat) {
      pending = null;
      if (!handledEscape?.has(event)) {
        cancelledWithEscape = false;
      }
    }
  }

  function acceptsEscapeTarget(event: KeyboardEvent): boolean {
    if (event.defaultPrevented || event.isComposing || !surface.matches(':focus')) {
      return false;
    }
    const path = event.composedPath();
    if (path[0] === surface) {
      return !pathHasControl(path, view) && (keys?.accepts(event) ?? true);
    }
    let node = surface.getRootNode();
    while (node instanceof view.ShadowRoot) {
      if (node.mode === 'closed' && path[0] === node.host) {
        const ancestors: EventTarget[] = [];
        let current: Node | null = surface;
        while (current) {
          ancestors.push(current);
          if (current instanceof view.Element && current.assignedSlot) {
            current = current.assignedSlot;
          } else {
            current = current instanceof view.ShadowRoot ? current.host : current.parentNode;
          }
        }
        return (
          !pathHasControl(ancestors, view) &&
          !pathHasControl(path, view) &&
          (keys?.accepts(event) ?? true)
        );
      }
      node = node.host.getRootNode();
    }
    return false;
  }

  function captureEscape(raw: Event): void {
    const event = raw as KeyboardEvent;
    if (!cancelPlacement || handledEscape?.has(event)) {
      return;
    }
    const unmodified = !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
    if (event.key !== 'Escape' || !unmodified) {
      if (!event.repeat && surface.matches(':focus')) {
        cancelledWithEscape = false;
      }
      return;
    }
    const owner = getControllerTargetIndex(controller);
    if (!acceptsEscapeTarget(event) || !acceptsKeyboardInput(controller) || owner?.view === null) {
      return;
    }
    (handledEscape ??= new WeakSet()).add(event);
    if (!event.repeat) {
      try {
        cancelledWithEscape = cancelPlacement();
      } catch (error) {
        cancelledWithEscape = true;
        event.preventDefault();
        throw error;
      }
    }
    if (cancelledWithEscape) {
      event.preventDefault();
    }
  }

  function keydown(event: KeyboardEvent): void {
    const owner = getControllerTargetIndex(controller);
    const shown = owner?.view;
    if (
      !acceptsSurfaceKey(event, surface, view, keys) ||
      !acceptsKeyboardInput(controller) ||
      shown === null
    ) {
      return;
    }
    const source = owner?.snapshot ?? controller.snapshot;
    const { key, shiftKey, ctrlKey, altKey, metaKey, repeat } = event;
    const unmodified = !shiftKey && !ctrlKey && !altKey && !metaKey;
    const currentFocus = controller.focusedId;

    function current(): boolean {
      return (
        ownsView(owner, source, shown) &&
        acceptsKeyboardInput(controller) &&
        controller.focusedId === currentFocus
      );
    }

    function moveFocus(read: (order: FocusTraversal) => string | null): void {
      if (!current()) {
        return;
      }
      dispatchInput(controller, (input) => {
        const order = table(owner);
        if (!order) {
          return;
        }
        const next = read(order);
        if (!current()) {
          return;
        }
        if (next === null) {
          if (owner?.storage === 'pyramid' && awaitingFocus(controller)) {
            input.setFocus(null, 'keyboard');
            if (!current()) {
              return;
            }
          }
          const message = formatEvent({ type: 'empty' });
          if (current()) {
            publishLive(message);
          }
        } else {
          input.setFocus(next, 'keyboard');
        }
      });
    }

    switch (key) {
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'ArrowUp':
      case 'ArrowDown':
        if (shiftKey && !ctrlKey && !altKey && !metaKey) {
          event.preventDefault();
          moveFocus((order) => order.byDirection(currentFocus, key, camera));
        }
        break;
      case '[':
      case ']':
        if (!metaKey && (!ctrlKey || altKey)) {
          event.preventDefault();
          moveFocus((order) => order.byOrder(currentFocus, key));
        }
        break;
      case 'Home':
      case 'End':
        if (unmodified) {
          event.preventDefault();
          moveFocus((order) => order.byOrder(currentFocus, key));
        }
        break;
      case 'Enter':
      case ' ':
        if (!altKey && !metaKey && currentFocus !== null) {
          event.preventDefault();
          if (!repeat) {
            const toggle = ctrlKey || shiftKey;
            const liveSelection = controller.selection;
            const isSelected =
              liveSelection === selection
                ? selectedIds.has(currentFocus)
                : liveSelection.includes(currentFocus);
            if (!current()) {
              return;
            }
            if (!toggle) {
              const soleSelected =
                isSelected &&
                (liveSelection === selection ? selectedIds.size === 1 : liveSelection.length === 1);
              if (!soleSelected) {
                pending = { kind: 'replace', targetId: currentFocus };
              }
            } else if (isSelected) {
              pending = { kind: 'toggle-off', targetId: currentFocus };
            }
            dispatchInput(controller, (input) => {
              try {
                input.select(currentFocus, toggle ? 'toggle' : 'replace', 'keyboard');
              } catch (error) {
                resetIntent();
                throw error;
              }
            });
          }
        }
        break;
      case 'Escape': {
        if (unmodified && cancelPlacement) {
          if (!repeat && !handledEscape?.has(event)) {
            try {
              cancelledWithEscape = cancelPlacement();
            } catch (error) {
              cancelledWithEscape = true;
              event.preventDefault();
              throw error;
            }
          }
          if (cancelledWithEscape) {
            event.preventDefault();
            return;
          }
        }
        const clearFocus = currentFocus !== null || awaitingFocus(controller);
        if (unmodified && (clearFocus || controller.selection.length > 0)) {
          event.preventDefault();
          if (!repeat && current()) {
            if (clearFocus) {
              dispatchInput(controller, (input) => input.setFocus(null, 'keyboard'));
            } else {
              dispatchInput(controller, (input) => input.clearSelection('keyboard'));
            }
          }
        }
        break;
      }
    }
  }

  function clear(): void {
    disposed = true;
    for (const ref of escapeShadowRoots) {
      const root = ref.deref();
      if (root) {
        root.removeEventListener('keydown', captureEscape, true);
      }
    }
    escapeShadowRoots.length = 0;
    const unsub = unsubscribe;
    unsubscribe = noop;
    try {
      abort.abort();
      unsub();
    } finally {
      resetGraph();
      snapshot = undefined;
      index = null;
      targets = undefined;
      selection = EMPTY_SELECTION;
      for (let i = borrowed.length - 1; i >= 0; i--) {
        const [attr, value] = borrowed[i]!;
        if (value === null) {
          surface.removeAttribute(attr);
        } else {
          surface.setAttribute(attr, value);
        }
      }
      borrowed.length = 0;
      // A blur handler may reattach to this surface during removal.
      activeSurfaces.delete(surface);
    }
  }
}
