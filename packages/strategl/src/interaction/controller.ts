import { check, isPlainObject } from '../guards.js';
import type { RowAddress } from '../layout/handle.js';
import type { PyramidAddress, PyramidVersion } from '../layout/pyramid.js';
import type { PyramidNavigation } from '../runtime/pyramid-source.js';
import { isPyramidView, type SceneData } from '../runtime/pyramid-view.js';
import type { Bounds, SceneSnapshot } from '../layout/snapshot.js';
import type { ValidatedTargetData } from '../layout/validate-snapshot.js';
import type { WorldPoint } from '../viewport/geometry.js';
import type { PickResult } from './pick.js';
import {
  applyHighlightPatch,
  assertAttached,
  buildHighlights,
  buildOverviewTargets,
  buildPyramidTargetIndex,
  buildTargetIndex,
  findSingleSelectionDelta,
  isPresented,
  isResident,
  logicalParentId,
  patchHighlights,
  PlacementHighlights,
  registerControllerIndex,
  requireTarget,
  resolveVisibleFocus,
  restagePyramidHighlights,
  sameArray,
  sameHighlightState,
  sourceAddress,
  targetFor,
  type HighlightPatch,
  type HighlightState,
  type InteractionMove,
  type SelectionDelta,
  type TargetIndex,
  type TargetView,
  validateHit,
} from './target-index.js';

declare const installationIdentity: unique symbol;

/** Compare by reference. Never persist an installation with a snapshot. */
export type GraphInstallation = { readonly [installationIdentity]: true };

export type SelectionMode = 'replace' | 'toggle' | 'add' | 'remove';
export type HighlightRole = 'selected' | 'hovered' | 'focused';
export type InteractionSource = 'pointer' | 'keyboard' | 'programmatic' | 'scene';

type TargetBounds = {
  readonly id: string;
  /** Static height envelope for objects, ground at z = 0 for containers. */
  readonly bounds: Bounds;
};

type PyramidCarrier = {
  readonly storage: 'pyramid';
  readonly version: PyramidVersion;
  readonly partId: number;
};

type ObjectLocation = (
  { readonly kind: 'node' } | { readonly kind: 'landmark'; readonly landmarkKind: string }
) &
  (
    | {
        readonly storage: 'snapshot';
        readonly fragmentIndex: number;
        /** Null while only the promoted object is available. */
        readonly address: RowAddress | null;
      }
    | (PyramidCarrier & { readonly fragmentId: string; readonly address: PyramidAddress })
  );

type ContainerLocation = { readonly kind: 'container' } & (
  | { readonly storage: 'snapshot'; readonly fragmentIndices: readonly number[] }
  | (PyramidCarrier & { readonly fragmentIds: readonly string[] })
);

export type InteractionTarget = TargetBounds &
  ({ readonly storage: 'snapshot'; readonly geometryRevision: number } | PyramidCarrier) &
  (
    | (ObjectLocation & { readonly containerId: string; readonly fragmentId: string })
    | (ContainerLocation & {
        readonly parentId: string | null;
        readonly fragmentIds: readonly string[];
      })
  );

export interface HoverChangeEvent {
  /** Capture the current graph or pyramid installation with the proposal. */
  readonly installation?: GraphInstallation | PyramidNavigation;
  /** Previous hovered ID; remains set even when a controlled ID is absent from the scene. */
  readonly previousId: string | null;
  readonly previous: InteractionTarget | null;
  readonly next: InteractionTarget | null;
  readonly hit: PickResult | null;
  readonly source: InteractionSource;
}

export interface SelectionChangeEvent {
  /** Capture the current graph or pyramid installation with the proposal. */
  readonly installation?: GraphInstallation | PyramidNavigation;
  readonly previous: readonly string[];
  readonly next: readonly string[];
  readonly target: InteractionTarget | null;
  readonly hit: PickResult | null;
  readonly mode: SelectionMode;
  readonly source: InteractionSource;
}

export interface BackgroundClickEvent {
  readonly worldPoint: Readonly<WorldPoint>;
  readonly previousSelection: readonly string[];
  /** True when the click requested clearing a nonempty selection. */
  readonly clearRequested: boolean;
  readonly source: InteractionSource;
}

export interface FocusChangeEvent {
  readonly previous: InteractionTarget | null;
  readonly next: InteractionTarget | null;
  readonly source: InteractionSource;
}

export type HighlightTarget = TargetBounds &
  (ObjectLocation | ContainerLocation) & {
    /** A nonempty subset in selected, hovered, focused order. */
    readonly roles: readonly HighlightRole[];
  };

export interface ControlledInteractionState {
  /** Required for a graph or pyramid. Use the token from the proposal. */
  readonly installation?: GraphInstallation | PyramidNavigation;
  readonly selection?: readonly string[];
  readonly hover?: string | null;
}

export interface InteractionControllerOptions {
  readonly snapshot: SceneSnapshot;
  /** When defined, the host owns selection and updates it with sync(). */
  readonly selection?: readonly string[];
  readonly defaultSelection?: readonly string[];
  /** When defined (including null), the host owns hover and updates it with sync(). */
  readonly hover?: string | null;
  readonly defaultHover?: string | null;
  readonly invalidate?: () => void;
  readonly onHoverChange?: (event: HoverChangeEvent) => void;
  readonly onSelectionChange?: (event: SelectionChangeEvent) => void;
  readonly onBackgroundClick?: (event: BackgroundClickEvent) => void;
  readonly onFocusChange?: (event: FocusChangeEvent) => void;
}

type SnapshotPickResult = Extract<PickResult, { storage: 'snapshot' }>;

type StandaloneInteractionState = Omit<ControlledInteractionState, 'installation'> & {
  readonly installation?: never;
};

export interface BaseController {
  readonly snapshot: SceneSnapshot | null;
  readonly selection: readonly string[];
  readonly hoveredId: string | null;
  readonly focusedId: string | null;
  readonly selectionControlled: boolean;
  readonly hoverControlled: boolean;
  /** Monotonic revision of this controller's highlights. */
  readonly highlightRevision: number;
  getTarget(this: void, id: string): InteractionTarget | null;
  getHighlights(this: void): readonly HighlightTarget[];
  select(id: string, mode?: SelectionMode, source?: InteractionSource): void;
  clearSelection(source?: InteractionSource): void;
  setHover(id: string | null, source?: InteractionSource): void;
  setFocus(id: string | null, source?: InteractionSource): void;
  sync(state: StandaloneInteractionState): void;
  setScene(snapshot: SceneSnapshot): void;
  subscribe(this: void, listener: () => void): () => void;
}

export interface InteractionController {
  readonly snapshot: SceneSnapshot;
  readonly selection: readonly string[];
  readonly hoveredId: string | null;
  readonly focusedId: string | null;
  readonly selectionControlled: boolean;
  readonly hoverControlled: boolean;
  /** Monotonic revision of this controller's highlights. */
  readonly highlightRevision: number;
  getTarget(this: void, id: string): Extract<InteractionTarget, { storage: 'snapshot' }> | null;
  getHighlights(this: void): readonly Extract<HighlightTarget, { storage: 'snapshot' }>[];
  applyHoverHit(hit: SnapshotPickResult, source?: InteractionSource): void;
  applyClickHit(hit: SnapshotPickResult, mode?: SelectionMode, source?: InteractionSource): void;
  select(id: string, mode?: SelectionMode, source?: InteractionSource): void;
  clearSelection(source?: InteractionSource): void;
  setHover(id: string | null, source?: InteractionSource): void;
  setFocus(id: string | null, source?: InteractionSource): void;
  sync(state: StandaloneInteractionState): void;
  setScene(snapshot: SceneSnapshot): void;
  subscribe(this: void, listener: () => void): () => void;
}

export interface ActiveController extends BaseController {
  readonly focusRevision: number;
  /** A snapshot has no installation token. */
  readonly installation: GraphInstallation | PyramidNavigation | null;
  sync(state: ControlledInteractionState): void;
  applyHoverHit(hit: PickResult, source?: InteractionSource): void;
  applyClickHit(hit: PickResult, mode?: SelectionMode, source?: InteractionSource): void;
}

// A string removes that target. Null requests a rebuild after a wholesale change.
type HighlightUpdate = readonly (HighlightTarget | string)[] | null;
type HighlightListener = (changes: HighlightUpdate) => void;
type InputCommands = Pick<
  ActiveController,
  | 'getTarget'
  | 'applyHoverHit'
  | 'applyClickHit'
  | 'select'
  | 'clearSelection'
  | 'setHover'
  | 'setFocus'
>;
interface HoverInput {
  revision: number;
  pending: boolean;
}
interface ControllerObservers {
  readonly input: InputCommands;
  readonly hover: HoverInput;
  readonly highlights: Set<HighlightListener>;
  readonly accessibility: Set<AccessibilityListener>;
  displayedHover(): string | null;
  highlightTargets(): readonly HighlightTarget[] | ReadonlyMap<string, HighlightTarget>;
  hasPresentation(): boolean;
  awaitingFocus(): boolean;
  awaitingScene(): boolean;
  isSelected(id: string): boolean;
}
const observers = /* @__PURE__ */ new WeakMap<BaseController, ControllerObservers>();

export function getHighlightTargets(
  controller: BaseController,
): readonly HighlightTarget[] | ReadonlyMap<string, HighlightTarget> {
  return observers.get(controller)!.highlightTargets();
}

export function getNativeInput(
  controller: BaseController,
): Pick<ControllerObservers, 'hover' | 'displayedHover'> {
  return observers.get(controller)!;
}

export function subscribeHighlightChanges(
  controller: BaseController,
  listener: HighlightListener,
): () => void {
  const listeners = observers.get(controller)!.highlights;
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function acceptsKeyboardInput(controller: BaseController): boolean {
  return observers.get(controller)?.hasPresentation() ?? true;
}

export function awaitingFocus(controller: BaseController): boolean {
  return observers.get(controller)?.awaitingFocus() ?? false;
}

export function awaitingScene(controller: BaseController): boolean {
  return observers.get(controller)?.awaitingScene() ?? false;
}

export function isControllerSelected(controller: BaseController, id: string): boolean | undefined {
  return observers.get(controller)?.isSelected(id);
}

type AccessibilityListener = (clear?: boolean) => void;

export function dispatchInput<T>(
  controller: BaseController,
  command: (input: InputCommands) => T,
): T {
  const native = observers.get(controller);
  return command(native?.input ?? (controller as ActiveController));
}

export function subscribeAccessibility(
  controller: BaseController,
  refresh: AccessibilityListener,
): () => void {
  const listeners = observers.get(controller)?.accessibility;
  if (!listeners) {
    return controller.subscribe(() => refresh());
  }
  listeners.add(refresh);
  return () => listeners.delete(refresh);
}

const mintedSelections = /* @__PURE__ */ new WeakSet<readonly string[]>();
const EMPTY_SELECTION: readonly string[] = /* @__PURE__ */ Object.freeze([]);
const EMPTY_SELECTION_SET = /* @__PURE__ */ new Set<string>();
const EMPTY_PARSED_SELECTION = /* @__PURE__ */ Object.freeze({
  ids: EMPTY_SELECTION,
  set: EMPTY_SELECTION_SET,
});

function mintSelection(ids: string[]): readonly string[] {
  if (ids.length === 0) {
    return EMPTY_SELECTION;
  }
  const frozen = Object.freeze(ids);
  mintedSelections.add(frozen);
  return frozen;
}

function readSelection(
  input: unknown,
  previous = EMPTY_SELECTION,
): {
  readonly ids: readonly string[];
  readonly set?: Set<string>;
} {
  check(Array.isArray(input), 'Expected an array for selection');
  const items: readonly unknown[] = input;
  if (mintedSelections.has(input)) {
    return { ids: input };
  }
  const { length } = items;
  if (length === 0) {
    return EMPTY_PARSED_SELECTION;
  }
  let set: Set<string> | undefined;
  for (let i = 0; i < length; i++) {
    const id = items[i];
    if (!set && i < previous.length && id === previous[i]) {
      continue;
    }
    set ??= new Set(previous.slice(0, i));
    check(typeof id === 'string' && id.length > 0, 'Invalid selection ID');
    set.add(id);
  }
  if (!set && length === previous.length) {
    return { ids: previous };
  }
  set ??= new Set(previous.slice(0, length));
  return { ids: mintSelection([...set]), set };
}

function validateHover(id: unknown): asserts id is string | null {
  check(id === null || (typeof id === 'string' && id.length > 0), 'Invalid hover ID');
}

// Scene transitions can reset a hidden hover even without a pointer.
// Both sources supersede any proposal still waiting for delivery.
function replacesHoverProposal(source: InteractionSource): boolean {
  return source === 'pointer' || source === 'scene';
}

function validateSource(source: InteractionSource): void {
  check(
    source === 'pointer' ||
      source === 'keyboard' ||
      source === 'programmatic' ||
      source === 'scene',
    'Invalid interaction source',
  );
}

function validateMode(mode: SelectionMode): void {
  check(
    mode === 'replace' || mode === 'toggle' || mode === 'add' || mode === 'remove',
    'Invalid selection mode',
  );
}

function selectId(
  selection: readonly string[],
  selectedSet: ReadonlySet<string>,
  id: string,
  mode: SelectionMode,
): readonly string[] {
  if (mode === 'replace') {
    return selection.length === 1 && selection[0] === id ? selection : mintSelection([id]);
  }
  const contains = selectedSet.has(id);
  if (contains) {
    if (mode === 'add') {
      return selection;
    }
    if (selection.length === 1) {
      return EMPTY_SELECTION;
    }
    const next = [...selection];
    next.splice(selection.indexOf(id), 1);
    return mintSelection(next);
  }
  if (mode === 'remove') {
    return selection;
  }
  const next = [...selection];
  next.push(id);
  return mintSelection(next);
}

// A superseded scene can carry commands into the next one. Only an ordered
// subset of the previous selection can be explained by removals alone.
function sceneSelectionMode(previous: readonly string[], next: readonly string[]): SelectionMode {
  if (next.length >= previous.length) {
    return 'replace';
  }
  let start = 0;
  for (const id of next) {
    const at = previous.indexOf(id, start);
    if (at === -1) {
      return 'replace';
    }
    start = at + 1;
  }
  return 'remove';
}

function knownId(index: TargetIndex, id: string | null): string | null {
  return id !== null && index.slots.has(id) ? id : null;
}

interface ListenerEntry {
  listener: (() => void) | undefined;
}

function createUnsubscribe(listeners: Set<ListenerEntry>, entry: ListenerEntry): () => void {
  let activeListeners: Set<ListenerEntry> | null = listeners;
  let activeEntry: ListenerEntry | null = entry;
  return () => {
    if (activeListeners !== null && activeEntry !== null) {
      activeListeners.delete(activeEntry);
      activeListeners = null;
      activeEntry = null;
    }
  };
}

export function createInteractionController(
  options: InteractionControllerOptions,
): InteractionController {
  const snapshot = options?.snapshot;
  check(
    typeof snapshot === 'object' && snapshot !== null && isResident(snapshot),
    'Expected a scene snapshot',
  );
  const { controller } = createInteractionControllerWithLifetime(
    { interaction: options, snapshot },
    () => true,
  );
  check(controller.snapshot !== null, 'Expected a scene snapshot');
  return controller as unknown as InteractionController;
}

interface StagedTargets {
  readonly revision: number;
  readonly index: TargetIndex;
  readonly selection: readonly string[];
  readonly selected: Set<string>;
  readonly hover: string | null;
  readonly displayedHover: string | null;
  readonly highlights: HighlightState;
}

interface PreparedInteraction {
  readonly owner: number;
  readonly revision: number;
  readonly view: TargetView | undefined;
  readonly focus: string | null;
  readonly focusedReveal: boolean;
  readonly restore: string | null;
  readonly hover: string | null;
  readonly displayedHover: string | null;
  readonly proposal: string | null;
  readonly previousHover: InteractionTarget | null;
  readonly hoverTarget: InteractionTarget | null;
  readonly proposalTarget: InteractionTarget | null;
  readonly focusTarget: InteractionTarget | null;
  readonly hit: PickResult | null | undefined;
  readonly patch: HighlightPatch | null;
}

interface PyramidInteraction {
  readonly installation: PyramidNavigation;
  onIntent(activation?: string | null): void;
  onSelection(selected: ReadonlySet<string>): void;
}

interface PyramidFocus {
  readonly focusId: string | null;
  readonly focusedReveal: boolean;
}

export interface InteractionPresentation {
  /** Includes controlled ID changes that leave the current highlights unchanged. */
  readonly revision: number;
  /** A repeated command on the same target must choose its path again. */
  readonly intent: { readonly id: string | null; readonly revision: number };
  /** A fallback can carry a focus contour without claiming expansion priority. */
  readonly focusOrigin: string | null;
  readonly focusAncestors: readonly string[];
  readonly reveal: string | null;
  /** Membership determines cost. The public order can change and the set can mutate in place. */
  readonly selectionRevision: number;
  readonly selected: ReadonlySet<string>;
  beginReveal(): void;
  setReveal(id: string | null): void;
  reset(waitForFrame: boolean, restoreHover?: boolean): void;
  /** Invalidate an installation synchronously, including any queued user events. */
  clear(installation: GraphInstallation | null, notifySceneRemoval?: boolean): void;
  /** Bind the new index now, or keep it when only visibility changes. */
  bindScene(targets: TargetIndex | undefined, rejectInitial?: () => void): void;
  /** A replacement can reuse both the current catalog and its upload. */
  supersedeScene(): void;
  /** Stage the bound catalog's contours without calling host formatters. */
  flushHighlights(): void;
  /** Notify observers once the renderer accepts the replacement. */
  publishScene(this: void): void;
  /** Rebind the current IDs to a candidate without publishing their new addresses. */
  stage(targets: TargetIndex): readonly HighlightTarget[];
  /** Stage address changes before publishing the replacement object rows. */
  prepareMove(edit: InteractionMove): () => HighlightUpdate;
  /** Recover just the roles touched in an abandoned frame of an editable scene. */
  restoreHighlights(changes: readonly (HighlightTarget | string)[]): HighlightUpdate;
  discard(): void;
  prepare(
    view: TargetView | undefined,
    hover?: PickResult | null,
    pyramidFocus?: PyramidFocus,
  ): readonly (HighlightTarget | string)[] | null | false;
  isPrepared(): boolean;
  commit(): void;
  readonly publishing: boolean;
  readonly draining: boolean;
  /** Run even on teardown or a failed observer, after publishing any pending ARIA changes. */
  afterAccessibility(release: () => void): void;
  releasePublished(this: void): void;
  flush(): void;
}

export interface ValidatedInteractionOptions {
  readonly invalidate: (() => void) | undefined;
  readonly onHoverChange: ((event: HoverChangeEvent) => void) | undefined;
  readonly onSelectionChange: ((event: SelectionChangeEvent) => void) | undefined;
  readonly onBackgroundClick: ((event: BackgroundClickEvent) => void) | undefined;
  readonly onFocusChange: ((event: FocusChangeEvent) => void) | undefined;
  readonly selectionControlled: boolean;
  readonly hoverControlled: boolean;
  readonly selection: readonly string[];
  readonly selectionSet: Set<string> | undefined;
  readonly hoveredId: string | null;
}

export function validateInteractionOptions(
  options: unknown,
  readInvalidate = true,
): ValidatedInteractionOptions {
  check(isPlainObject(options), 'Expected interaction controller options');
  const {
    onHoverChange,
    onSelectionChange,
    onBackgroundClick,
    onFocusChange,
    selection: ownedSelection,
    defaultSelection,
    hover: ownedHover,
    defaultHover,
  } = options;
  const invalidate = readInvalidate ? options.invalidate : undefined;
  for (const callback of [
    invalidate,
    onHoverChange,
    onSelectionChange,
    onBackgroundClick,
    onFocusChange,
  ]) {
    check(callback === undefined || typeof callback === 'function', 'Invalid interaction callback');
  }

  const selectionControlled = ownedSelection !== undefined;
  const hoverControlled = ownedHover !== undefined;
  check(!selectionControlled || defaultSelection === undefined, 'Conflicting selection options');
  check(!hoverControlled || defaultHover === undefined, 'Conflicting hover options');

  const initialSelection = ownedSelection !== undefined ? ownedSelection : defaultSelection;
  const initialHover = ownedHover !== undefined ? ownedHover : defaultHover;
  const parsedSelection =
    initialSelection === undefined ? EMPTY_PARSED_SELECTION : readSelection(initialSelection);
  const hoveredId = initialHover === undefined ? null : initialHover;
  validateHover(hoveredId);
  return {
    invalidate: invalidate as (() => void) | undefined,
    onHoverChange: onHoverChange as ((event: HoverChangeEvent) => void) | undefined,
    onSelectionChange: onSelectionChange as ((event: SelectionChangeEvent) => void) | undefined,
    onBackgroundClick: onBackgroundClick as ((event: BackgroundClickEvent) => void) | undefined,
    onFocusChange: onFocusChange as ((event: FocusChangeEvent) => void) | undefined,
    selectionControlled,
    hoverControlled,
    selection: parsedSelection.ids,
    selectionSet: parsedSelection.set,
    hoveredId,
  };
}

export type HoverSettle = 'always' | 'sync' | 'propose' | 'ack' | 'frame' | 'frame-propose';

export function createInteractionControllerWithLifetime(
  {
    interaction: options = {},
    snapshot,
    validatedTargets,
    invalidate: invalidateOverride,
    pyramid,
  }: {
    readonly interaction: Omit<InteractionControllerOptions, 'snapshot' | 'invalidate'> | undefined;
    readonly snapshot: SceneData | null;
    readonly validatedTargets?: ValidatedTargetData | undefined;
    readonly invalidate?: (() => void) | undefined;
    readonly pyramid?: PyramidInteraction | undefined;
  },
  isLive: () => boolean,
  isHitCurrent = () => true,
  recordHover?: (id: string | null | undefined, settle?: HoverSettle, hidden?: boolean) => void,
  hasPresentation = () => true,
  onDrainEnd?: () => void,
): {
  controller: ActiveController;
  presentation: InteractionPresentation;
  clearListeners: () => void;
} {
  const parsed = validateInteractionOptions(options, invalidateOverride === undefined);
  const invalidate = invalidateOverride !== undefined ? invalidateOverride : parsed.invalidate;
  check(
    invalidate === undefined || typeof invalidate === 'function',
    'Invalid interaction callback',
  );
  const {
    onHoverChange,
    onSelectionChange,
    onBackgroundClick,
    onFocusChange,
    selectionControlled,
    hoverControlled,
  } = parsed;
  let selection = parsed.selection;
  let selectionRevision = 0;
  let selectionSet = parsed.selectionSet ?? new Set(selection);
  let hoveredId = parsed.hoveredId;
  let focusedId: string | null = null;
  let focusRevision = 0;

  let generation = 0;
  let revision = 0;
  // A move or blur can supersede a hit without changing any ID. Count it
  // in hover and frame reads, independently of selection and focus commands.
  const hoverInput = { revision: 0, pending: false };
  function readRevision(includeHover = true): number {
    return includeHover ? revision + hoverInput.revision : revision;
  }
  function isCurrent(owner: number, before?: number, includeHover = true): boolean {
    return (
      isLive() &&
      owner === generation &&
      (before === undefined || before === readRevision(includeHover))
    );
  }

  let index: TargetIndex =
    snapshot === null
      ? buildOverviewTargets()
      : isPyramidView(snapshot)
        ? buildPyramidTargetIndex(snapshot)
        : buildTargetIndex(snapshot, validatedTargets);
  if (index.storage === 'pyramid') {
    check(pyramid !== undefined, 'Missing pyramid installation');
    check(
      selection.length === 0 && hoveredId === null,
      'Expected empty initial pyramid interaction',
    );
  }
  let installation: GraphInstallation | PyramidNavigation | null = pyramid?.installation ?? null;
  let staged: StagedTargets | undefined;
  let initial = snapshot === null ? { selection, hover: hoveredId } : undefined;
  if (initial) {
    selection = EMPTY_SELECTION;
    selectionSet = EMPTY_SELECTION_SET;
    hoveredId = null;
  }
  let restoreId: string | null = null;
  let focusAncestors: readonly string[] = EMPTY_SELECTION;
  let pendingReveal = false;
  let reveal: string | null = null;
  let intent = { id: null as string | null, revision: 0 };
  let prepared: PreparedInteraction | undefined;
  let preparedOwner = -1;
  let preparedRevision = -1;
  // A controlled host can retain a hidden ID. Only a fresh hit can revive its stale overlay.
  let displayedHover = hoveredId;
  if (!selectionControlled) {
    for (const id of selection) {
      check(index.slots.has(id), 'Unknown interaction target');
    }
  }
  if (!hoverControlled && hoveredId !== null) {
    check(index.slots.has(hoveredId), 'Unknown interaction target');
  }
  let hoveredTarget = onHoverChange === undefined ? null : hostTarget(index, hoveredId);
  let focusedTarget: InteractionTarget | null = null;
  // Events follow accepted geometry. Accessibility follows the displayed revision.
  let placementRevision = 0;
  let highlightState: HighlightState = buildHighlights(index, selection, hoveredId, focusedId);
  let highlightRevision = 0;

  const listeners = new Set<ListenerEntry>();
  const overlayListeners = new Set<HighlightListener>();
  const accessibilityListeners = new Set<AccessibilityListener>();
  const pendingReleases: Array<() => void> = [];
  const eventQueue: Array<() => void> = [];
  let eventHead = 0;
  // Synchronous commands see the current catalog. Keep the last published
  // state through upload and formatting, up to the first host notification.
  let pendingScene:
    | {
        notify: () => void;
        waiting: boolean;
        rejectInitial: (() => void) | undefined;
      }
    | undefined;
  let hoverProposal: HoverChangeEvent | undefined;
  let draining = false;
  let dirtyInvalidate = false;
  let dirtySubscribe = false;
  let refreshingAccessibilityDepth = 0;
  let skippedAccessibility: Map<AccessibilityListener, number> | undefined;
  let highlightChanges: HighlightUpdate | undefined;
  let drainFailed = false;
  let drainError: unknown;
  const bgPoint: WorldPoint = { u: 0, v: 0, z: 0 };

  // Keep the deepest known path, without retaining its slots or packet.
  // A higher peak can remain visible after the terminal has been evicted.
  function rememberFocus(id: string | null, sameOrigin = false): void {
    if (!sameOrigin) {
      focusAncestors = EMPTY_SELECTION;
    }
    if (index.storage !== 'pyramid' || id === null) {
      return;
    }
    const parents: string[] = [];
    let slot = index.slots.get(id);
    while (slot !== undefined) {
      const parent = logicalParentId(index, slot);
      if (parent === null) {
        break;
      }
      check(parents.length < index.containerCount, 'Cyclic container parent chain');
      parents.push(parent);
      slot = index.slots.get(parent);
    }
    if (parents.length > focusAncestors.length) {
      focusAncestors = parents;
    }
  }

  function awaitingPlacement(): boolean {
    return index.storage === 'snapshot' && index.previousPlacement !== undefined;
  }

  function hostTarget(
    next: TargetIndex,
    id: string | null,
    view = next.view,
  ): InteractionTarget | null {
    return sourceAddress(next, targetFor(next, id, view));
  }

  function hoverTargetFor(
    next: TargetIndex,
    id: string | null,
    view = next.view,
  ): InteractionTarget | null {
    return onHoverChange && (next !== index || id !== hoveredId || (pyramid && view !== index.view))
      ? hostTarget(next, id, view)
      : hoveredTarget;
  }

  function focusTargetFor(
    next: TargetIndex,
    id: string | null,
    view = next.view,
  ): InteractionTarget | null {
    return onFocusChange && (next !== index || id !== focusedId || (pyramid && view !== index.view))
      ? hostTarget(next, id, view)
      : focusedTarget;
  }

  type UserEvent =
    SelectionChangeEvent | HoverChangeEvent | FocusChangeEvent | BackgroundClickEvent;

  function resetEvents(): void {
    generation++;
    // Each event borrows its target index. Drop obsolete catalogs now,
    // even inside a listener or while waiting for WebGL to recover.
    eventQueue.length = 0;
    eventHead = 0;
    if (hoverProposal) {
      hoverProposal = undefined;
      recordHover?.(undefined);
    }
  }

  // A subscriber can move a node between queuing a change and delivering it.
  // Keep the original transition and resolve only the destination in the new rows.
  function afterPlacement<Event extends UserEvent>(event: Event): Event {
    if ('target' in event) {
      return event.target?.kind === 'node'
        ? { ...event, target: hostTarget(index, event.target.id) }
        : event;
    }
    return 'next' in event && event.next?.kind === 'node'
      ? { ...event, next: hostTarget(index, event.next.id) }
      : event;
  }

  function enqueue<Event extends UserEvent>(
    callback: (event: Event) => void,
    event: Event,
    requiresPresentation = false,
    onStale?: (event: Event, moved: boolean) => void,
  ): void {
    const targetIndex = index;
    const placement = placementRevision;
    eventQueue.push(() => {
      // A context query can replace the scene after this event has left
      // the queue. Only the original installation can deliver or recover it.
      const owner = generation;
      const current = !requiresPresentation || (targetIndex === index && isHitCurrent());
      if (targetIndex !== index || !isCurrent(owner)) {
        return;
      }
      const moved = placement !== placementRevision;
      if (requiresPresentation && (!current || moved)) {
        onStale?.(event, moved);
      } else {
        callback(moved ? afterPlacement(event) : event);
      }
    });
  }

  function rejectScene(): void {
    pendingScene?.rejectInitial?.();
  }

  function runDrained(fn: () => void, onError?: () => void): void {
    if (pendingScene?.waiting || !isLive()) {
      return;
    }
    try {
      fn();
    } catch (error) {
      if (!drainFailed) {
        drainFailed = true;
        drainError = error;
        try {
          onError?.();
        } catch {
          // Keep the original description error.
        }
      }
    }
  }

  function releasePublished(): void {
    // Aborting a request can itself move focus. Publish that move before
    // another abort listener or subscriber is allowed to see the new state.
    while (
      pendingReleases.length &&
      ((!dirtySubscribe &&
        !dirtyInvalidate &&
        highlightChanges === undefined &&
        !pendingScene?.waiting) ||
        !isLive())
    ) {
      const release = pendingReleases.shift()!;
      if (draining) {
        try {
          release();
        } catch (error) {
          if (!drainFailed) {
            drainFailed = true;
            drainError = error;
          }
        }
      } else {
        release();
      }
    }
  }

  function flushHighlights(): void {
    if (highlightChanges !== undefined) {
      const changes = highlightChanges;
      highlightChanges = undefined;
      for (const listener of overlayListeners) {
        listener(changes);
      }
    }
  }

  function isWaitingScene(): boolean {
    return Boolean(pendingScene?.waiting);
  }

  function skippedInWaiting(refresh: AccessibilityListener): boolean {
    return skippedAccessibility?.get(refresh) === revision;
  }

  function drain(): void {
    let waitingFailed = false;
    let waitingError: unknown;
    if (pendingScene?.waiting) {
      // Include contours in the upload that owns this catalog. Commands
      // can also arrive from the upload itself, before the final GL check.
      if (!isLive()) {
        return;
      }
      flushHighlights();
      if (!isLive()) {
        return;
      }
      if (isWaitingScene()) {
        if (!dirtySubscribe || !accessibilityListeners.size) {
          return;
        }
        const wasDraining = draining;
        draining = true;
        refreshingAccessibilityDepth++;
        const runWaiting = (refresh: AccessibilityListener): void => {
          try {
            refresh();
          } catch (error) {
            if (!isWaitingScene()) {
              (skippedAccessibility ??= new Map()).set(refresh, revision);
            }
            if (!waitingFailed) {
              waitingFailed = true;
              waitingError = error;
              try {
                rejectScene();
              } catch {
                // Keep the original description error.
              }
            }
          }
        };
        try {
          if (accessibilityListeners.size === 1) {
            runWaiting(accessibilityListeners.values().next().value!);
          } else if (accessibilityListeners.size > 1) {
            for (const refresh of [...accessibilityListeners]) {
              if (!isLive() || !isWaitingScene()) {
                break;
              }
              if (accessibilityListeners.has(refresh)) {
                runWaiting(refresh);
              }
            }
          }
        } finally {
          refreshingAccessibilityDepth--;
          draining = wasDraining;
        }
        if (wasDraining || pendingScene?.waiting || !isLive()) {
          if (!wasDraining) {
            skippedAccessibility = undefined;
            onDrainEnd?.();
          }
          if (waitingFailed) {
            throw waitingError;
          }
          return;
        }
      }
    }
    if (draining) {
      return;
    }
    draining = true;
    drainFailed = waitingFailed;
    drainError = waitingError;
    let recoveryPasses = 0;
    try {
      // System observers see reentrant commits before the next queued user event.
      // After an exception, drop remaining user callbacks but flush committed state to
      // invalidate and subscribers (bounded against oscillating throwing listeners).
      while (
        !pendingScene?.waiting &&
        isLive() &&
        ((!drainFailed && eventHead < eventQueue.length) ||
          ((dirtyInvalidate ||
            dirtySubscribe ||
            highlightChanges !== undefined ||
            pendingReleases.length > 0) &&
            (!drainFailed || recoveryPasses++ < 8)))
      ) {
        if (highlightChanges !== undefined) {
          runDrained(flushHighlights);
        } else if (dirtyInvalidate) {
          dirtyInvalidate = false;
          if (invalidate !== undefined) {
            runDrained(invalidate);
          }
        } else if (dirtySubscribe) {
          dirtySubscribe = false;
          const skipped = skippedAccessibility;
          skippedAccessibility = undefined;
          refreshingAccessibilityDepth++;
          try {
            if (accessibilityListeners.size === 1) {
              const refresh = accessibilityListeners.values().next().value!;
              if (skipped?.get(refresh) !== revision) {
                runDrained(refresh, rejectScene);
              }
            } else if (accessibilityListeners.size > 1) {
              for (const refresh of [...accessibilityListeners]) {
                if (
                  !accessibilityListeners.has(refresh) ||
                  skipped?.get(refresh) === revision ||
                  skippedInWaiting(refresh)
                ) {
                  continue;
                }
                runDrained(refresh, rejectScene);
              }
            }
          } finally {
            refreshingAccessibilityDepth--;
          }
          if (dirtySubscribe || pendingScene?.waiting) {
            dirtySubscribe = true;
            continue;
          }
          let restart = false;
          while (
            isLive() &&
            (pendingReleases.length > 0 || highlightChanges !== undefined || dirtyInvalidate) &&
            (!drainFailed || recoveryPasses++ < 8)
          ) {
            releasePublished();
            // A description, announcement, or deferred release can commit a newer state.
            // Finish publishing its highlights and ARIA tree before notifying the host.
            if (dirtySubscribe || pendingScene?.waiting) {
              dirtySubscribe = true;
              restart = true;
              break;
            }
            if (highlightChanges !== undefined) {
              runDrained(flushHighlights);
            }
            if (dirtyInvalidate) {
              dirtyInvalidate = false;
              if (invalidate !== undefined) {
                runDrained(invalidate);
              }
            }
            if (dirtySubscribe || pendingScene?.waiting) {
              dirtySubscribe = true;
              restart = true;
              break;
            }
          }
          if (restart) {
            continue;
          }
          // Subscriber exceptions cannot undo an accepted installation.
          pendingScene = undefined;
          if (listeners.size === 1) {
            runDrained(listeners.values().next().value!.listener!);
          } else if (listeners.size > 1) {
            for (const entry of [...listeners]) {
              if (isWaitingScene()) {
                dirtySubscribe = true;
                break;
              }
              if (listeners.has(entry)) {
                runDrained(entry.listener!);
                // A host listener can also change the active descendant.
                // Refresh the tree before the next listener reads the new state.
                if (dirtySubscribe && accessibilityListeners.size > 0) {
                  break;
                }
              }
            }
          }
        } else if (pendingReleases.length > 0) {
          releasePublished();
        } else {
          pendingScene = undefined;
          runDrained(eventQueue[eventHead++]!);
        }
      }
      if (drainFailed) {
        if (hoverProposal) {
          recordHover?.(undefined);
        }
        throw drainError;
      }
    } finally {
      const hadFailure = drainFailed;
      // A subscriber can replace the scene inside a draw or upload. Resume
      // undelivered changes when the renderer releases those bindings.
      if (pendingScene?.waiting && !drainFailed) {
        eventQueue.splice(0, eventHead);
      } else {
        eventQueue.length = 0;
        hoverProposal = undefined;
      }
      eventHead = 0;
      if (!pendingScene?.waiting) {
        pendingScene = undefined;
        dirtyInvalidate = false;
        dirtySubscribe = false;
        highlightChanges = undefined;
      }
      skippedAccessibility = undefined;
      drainFailed = false;
      drainError = undefined;
      draining = false;
      try {
        if (hadFailure) {
          while (pendingReleases.length && (!pendingScene?.waiting || !isLive())) {
            try {
              pendingReleases.shift()!();
            } catch {
              // Keep the original drain error.
            }
          }
        } else {
          releasePublished();
        }
      } finally {
        onDrainEnd?.();
      }
    }
  }

  function commit(
    nextIndex: TargetIndex,
    nextSelection: readonly string[],
    nextHover: string | null,
    nextFocus: string | null,
    {
      nextSelectionSet,
      knownDelta,
      frame,
      native = false,
      hit,
      refreshHover,
      checkHover = false,
    }: {
      nextSelectionSet?: Set<string> | undefined;
      knownDelta?: SelectionDelta | undefined;
      frame?: PreparedInteraction;
      native?: boolean;
      hit?: PickResult | null;
      refreshHover?: boolean;
      checkHover?: boolean;
    } = {},
  ): boolean {
    const owner = generation;
    const before = readRevision(checkHover);
    if (native && hit && (!isHitCurrent() || !isCurrent(owner, before, checkHover))) {
      return false;
    }
    const sceneChanged = nextIndex !== index;
    const selectionChanged = knownDelta !== undefined || !sameArray(selection, nextSelection);
    const hoverChanged = hoveredId !== nextHover;
    const focusChanged = focusedId !== nextFocus;
    let nextDisplayedHover = displayedHover;
    if (frame) {
      nextDisplayedHover = frame.displayedHover;
    } else if (hoverChanged || sceneChanged || refreshHover) {
      nextDisplayedHover =
        nextHover !== null && nextIndex.view && !nextIndex.view.visible(nextHover)
          ? null
          : nextHover;
    }
    if (
      !sceneChanged &&
      !selectionChanged &&
      !hoverChanged &&
      !focusChanged &&
      !frame?.patch &&
      displayedHover === nextDisplayedHover
    ) {
      if (pyramid && frame) {
        hoveredTarget = frame.hoverTarget;
        focusedTarget = frame.focusTarget;
      }
      return true;
    }

    const membershipChanged =
      selectionChanged &&
      (!pyramid ||
        nextSelection.length !== selection.length ||
        nextSelection.some((id) => !selectionSet.has(id)));
    const selectionDelta =
      !sceneChanged && membershipChanged
        ? (knownDelta ?? findSingleSelectionDelta(selection, nextSelection))
        : undefined;

    let nextHighlightState: HighlightState | null = null;
    let highlightPatch: HighlightPatch | null = null;
    let highlightsChanged: boolean;
    if (frame && staged) {
      nextHighlightState = frame.patch
        ? applyHighlightPatch(staged.highlights, frame.patch)
        : staged.highlights;
      highlightsChanged = !sameHighlightState(highlightState, nextHighlightState);
    } else if (frame) {
      highlightPatch = frame.patch;
      highlightsChanged = highlightPatch !== null;
    } else if (!sceneChanged && (!membershipChanged || selectionDelta !== undefined)) {
      highlightPatch = patchHighlights(
        index,
        highlightState,
        selectionSet,
        displayedHover,
        nextDisplayedHover,
        focusedId,
        nextFocus,
        selectionDelta,
      );
      highlightsChanged = highlightPatch !== null;
    } else {
      nextHighlightState = buildHighlights(nextIndex, nextSelection, nextDisplayedHover, nextFocus);
      highlightsChanged = !sameHighlightState(highlightState, nextHighlightState);
    }

    const nextHoveredTarget = frame ? frame.hoverTarget : hoverTargetFor(nextIndex, nextHover);
    const nextFocusedTarget = frame ? frame.focusTarget : focusTargetFor(nextIndex, nextFocus);
    if (!isCurrent(owner, before, checkHover)) {
      return false;
    }
    check(
      !highlightsChanged || highlightRevision < Number.MAX_SAFE_INTEGER,
      'Interaction highlight revision exhausted',
    );
    check(
      !focusChanged || focusRevision < Number.MAX_SAFE_INTEGER,
      'Interaction focus revision exhausted',
    );

    revision++;
    index = nextIndex;
    if (sceneChanged) {
      placementRevision = 0;
      // Even identical descriptors can refer to a different set of borrowed buffers.
      if (
        nextHighlightState instanceof PlacementHighlights ||
        highlightState instanceof PlacementHighlights
      ) {
        highlightState = nextHighlightState!;
      }
    }
    if (selectionChanged) {
      selection = nextSelection;
    }
    if (membershipChanged) {
      selectionRevision = revision;
      if (nextSelectionSet !== undefined) {
        selectionSet = nextSelectionSet;
      } else if (nextSelection.length === 0) {
        selectionSet = EMPTY_SELECTION_SET;
      } else if (selectionDelta !== undefined) {
        if (selectionSet === EMPTY_SELECTION_SET) {
          selectionSet = new Set([selectionDelta.id]);
        } else if (selectionDelta.added) {
          selectionSet.add(selectionDelta.id);
        } else {
          selectionSet.delete(selectionDelta.id);
        }
      } else {
        selectionSet = new Set(nextSelection);
      }
    }
    hoveredId = nextHover;
    displayedHover = nextDisplayedHover;
    focusedId = nextFocus;
    if (focusChanged) {
      focusRevision++;
    }
    hoveredTarget = nextHoveredTarget;
    focusedTarget = nextFocusedTarget;
    if (highlightsChanged) {
      highlightState =
        highlightPatch !== null
          ? applyHighlightPatch(highlightState, highlightPatch)
          : nextHighlightState!;
      highlightRevision++;
      if (!frame) {
        dirtyInvalidate = true;
      }
    }
    if (!frame && overlayListeners.size && (highlightsChanged || sceneChanged)) {
      const changes = highlightPatch?.changes ?? null;
      if (highlightChanges === undefined) {
        highlightChanges = changes;
      } else {
        highlightChanges =
          highlightChanges && changes && highlightState instanceof PlacementHighlights
            ? highlightState.restore(highlightChanges.concat(changes))
            : null;
      }
    }
    dirtySubscribe = true;
    if (membershipChanged) {
      pyramid?.onSelection(selectionSet);
    }
    return true;
  }

  function activate(id: string | null): void {
    // During a reveal, the old focus may still be represented by an ancestor.
    // Activating either destination only supersedes the other one.
    const cancelReturn = restoreId !== null && id !== restoreId;
    const cancelIntent = intent.id !== null && id !== intent.id;
    if (cancelReturn) {
      restoreId = null;
      rememberFocus(focusedId);
    }
    if (cancelIntent) {
      intent = { id: null, revision: intent.revision + 1 };
    }
    if (cancelReturn || cancelIntent) {
      revision++;
      dirtyInvalidate = true;
    }
    pyramid?.onIntent(id);
  }

  function changeSelection(
    native: boolean,
    id: string | null,
    mode: SelectionMode,
    source: InteractionSource,
    hit: PickResult | null,
  ): boolean {
    const owner = generation;
    const before = readRevision(false);
    if (native && hit && (!isHitCurrent() || !isCurrent(owner, before, false))) {
      return false;
    }
    const previous = selection;
    const next = id === null ? EMPTY_SELECTION : selectId(selection, selectionSet, id, mode);
    const notify = next !== previous && onSelectionChange;
    const target = notify ? hostTarget(index, id) : null;
    if (!isCurrent(owner, before, false)) {
      return false;
    }
    if (next !== previous && !selectionControlled) {
      let knownDelta: SelectionDelta | undefined;
      if (id !== null && mode !== 'replace') {
        knownDelta = { id, added: next.length > previous.length };
      } else if (id !== null && previous.length === 0) {
        knownDelta = { id, added: true };
      } else if (id === null && previous.length === 1) {
        knownDelta = { id: previous[0]!, added: false };
      }
      if (!commit(index, next, hoveredId, focusedId, { knownDelta, native, hit })) {
        return false;
      }
    }
    if (notify) {
      enqueue(
        notify,
        {
          ...(installation ? { installation } : {}),
          previous,
          next,
          target,
          hit: sourceAddress(index, hit),
          mode,
          source,
        },
        hit !== null,
        recoverSelection,
      );
    }
    if (id !== null) {
      activate(id);
    }
    return true;
  }

  function recoverSelection(event: SelectionChangeEvent, moved: boolean): void {
    if (!selectionControlled && selection === event.next) {
      onSelectionChange?.({
        ...(moved ? afterPlacement(event) : event),
        hit: null,
        source: 'scene',
      });
    }
  }

  function recoverHover(event: HoverChangeEvent, moved: boolean): void {
    if (hoverControlled) {
      if (hoverProposal === event) {
        hoverProposal = undefined;
        recordHover?.(undefined);
      }
    } else if (
      hoveredTarget === event.next ||
      // Placement updates the bounds while retaining this exact address object.
      // Leaving and returning to the same ID creates a different address.
      (moved &&
        hoveredTarget?.kind === 'node' &&
        event.next?.kind === 'node' &&
        hoveredTarget.address === event.next.address)
    ) {
      onHoverChange?.({ ...event, next: hoveredTarget, hit: null, source: 'scene' });
    }
  }

  function enqueueHover(event: HoverChangeEvent, recorded = false): void {
    let deliver = onHoverChange!;
    if (hoverControlled) {
      const replaces = replacesHoverProposal(event.source);
      if (replaces || recorded) {
        hoverProposal = event;
        deliver = (current) => {
          if (hoverProposal === event) {
            hoverProposal = undefined;
            onHoverChange?.(current);
          } else if (!replaces) {
            onHoverChange?.(current);
          }
        };
      }
    }
    enqueue(deliver, event, event.hit !== null, recoverHover);
  }

  function retryNativeHover(native: boolean, owner: number, intentRevision: number): void {
    if (native && isLive() && owner === generation && intentRevision === hoverInput.revision) {
      invalidate?.();
    }
  }

  function changeHover(
    native: boolean,
    nextId: string | null,
    hit: PickResult | null,
    source: InteractionSource,
  ): void {
    const owner = generation;
    const before = readRevision();
    const intent = hoverInput.revision;
    const previousId = hoveredId;
    const previous = hoveredTarget;
    const changed = nextId !== previousId;
    const suppressed = !changed && nextId !== displayedHover;
    const refreshHover = suppressed && hit !== null;
    let next: InteractionTarget | null = null;
    let applied = true;
    if (changed && hoverControlled && onHoverChange) {
      if (native && hit && (!isHitCurrent() || !isCurrent(owner, before))) {
        applied = false;
      } else {
        next = hostTarget(index, nextId);
        if (!isCurrent(owner, before)) {
          applied = false;
        }
      }
    } else if ((changed && !hoverControlled) || refreshHover) {
      applied = commit(index, selection, nextId, focusedId, {
        refreshHover,
        native,
        hit,
        checkHover: true,
      });
      next = hoveredTarget;
    }
    if (!applied) {
      retryNativeHover(native, owner, intent);
      return;
    }
    if (!native) {
      hoverInput.revision++;
    }
    const shouldRecord = hoverInput.pending || hoverProposal || replacesHoverProposal(source);
    let recordedEvent = false;
    if (shouldRecord) {
      hoverProposal = undefined;
      const recorded = suppressed && !hit ? undefined : nextId;
      recordedEvent = recorded !== undefined;
      if (!native && recorded !== undefined) {
        recordHover?.(recorded, 'always');
      } else if (
        native &&
        changed &&
        hoverControlled &&
        onHoverChange !== undefined &&
        recorded !== undefined
      ) {
        recordHover?.(recorded, 'propose');
      } else {
        recordHover?.(recorded);
      }
    }
    if (changed && onHoverChange !== undefined) {
      enqueueHover(
        {
          ...(installation ? { installation } : {}),
          previousId,
          previous,
          next,
          hit: sourceAddress(index, hit),
          source,
        },
        recordedEvent,
      );
    }
    if (changed || refreshHover) {
      drain();
    }
  }

  function requirePresented(id: string | null): void {
    check(
      id === null || (isPresented(index.view, id) && (!index.view || hasPresentation())),
      'Interaction target is not visible',
    );
  }

  function requireVisibleTarget(id: string): void {
    requireTarget(index, id);
    requirePresented(id);
  }

  function hitTarget(hit: PickResult, point?: WorldPoint): string | null {
    const owner = index;
    const id = validateHit(owner, hit, point);
    if (!isLive()) {
      return null;
    }
    check(index === owner, 'Scene changed during pick validation');
    requirePresented(id);
    return id;
  }

  // Compare only after the new catalog is committed. A failed placed scene
  // removes its targets too, but a graph withdrawal must drop old IDs silently.
  function sceneChanges(): () => void {
    const currentInstallation = installation;
    const previousSelection = selection;
    const previousHoverId = hoveredId;
    const previousHover = hoveredTarget;
    const previousFocusId = focusedId;
    const previousFocus = focusedTarget;
    return () => {
      if (!hoverControlled && previousHoverId !== hoveredId && onHoverChange !== undefined) {
        enqueue(onHoverChange, {
          ...(currentInstallation ? { installation: currentInstallation } : {}),
          previousId: previousHoverId,
          previous: previousHover,
          next: hoveredTarget,
          hit: null,
          source: 'scene',
        });
      }
      if (
        !selectionControlled &&
        onSelectionChange !== undefined &&
        !sameArray(previousSelection, selection)
      ) {
        enqueue(onSelectionChange, {
          ...(currentInstallation ? { installation: currentInstallation } : {}),
          previous: previousSelection,
          next: selection,
          target: null,
          hit: null,
          mode: sceneSelectionMode(previousSelection, selection),
          source: 'scene',
        });
      }
      if (previousFocusId !== focusedId && onFocusChange !== undefined) {
        enqueue(onFocusChange, {
          previous: previousFocus,
          next: focusedTarget,
          source: 'scene',
        });
      }
    };
  }

  // Keep the focus return, controlled hover suppression and overlay delta speculative
  // until the renderer accepts the frame. The next prepare supersedes a failed draw.
  const presentation: InteractionPresentation = {
    get revision() {
      return readRevision();
    },
    get intent() {
      return intent;
    },
    get focusOrigin() {
      return restoreId ?? focusedId;
    },
    get focusAncestors() {
      return focusAncestors;
    },
    get reveal() {
      return reveal;
    },
    beginReveal() {
      pendingReveal = true;
      reveal = null;
      restoreId = null;
      rememberFocus(focusedId);
      intent = { id: null, revision: intent.revision + 1 };
      revision++;
    },
    setReveal(id) {
      if (!pendingReveal && id === null) {
        return;
      }
      pendingReveal = id !== null;
      reveal = id;
      intent = { id, revision: intent.revision + 1 };
      revision++;
    },
    get selectionRevision() {
      return selectionRevision;
    },
    get selected() {
      return staged?.selected ?? selectionSet;
    },
    clear(token, notifySceneRemoval = false) {
      const notify = notifySceneRemoval ? (pendingScene?.notify ?? sceneChanges()) : undefined;
      pendingScene = undefined;
      if (installation !== null || token === null) {
        initial = undefined;
      }
      installation = token;
      presentation.reset(true);
      commit(buildOverviewTargets(), EMPTY_SELECTION, null, null);
      notify?.();
      // A graph boundary drops the old overlay with its binding. No former
      // address or name may survive until drain(), even inside a formatter.
      highlightChanges = undefined;
      dirtyInvalidate = false;
      for (const refresh of accessibilityListeners) {
        refresh(true);
      }
    },
    supersedeScene() {
      if (pendingScene) {
        pendingScene.rejectInitial = undefined;
        resetEvents();
        pendingScene.notify();
      }
    },
    bindScene(nextIndex = index, rejectInitial) {
      skippedAccessibility = undefined;
      if (nextIndex.snapshot === index.snapshot) {
        assertAttached(index);
        if (pendingScene) {
          presentation.supersedeScene();
          pendingScene.waiting = true;
        } else {
          pendingScene = { notify: sceneChanges(), waiting: true, rejectInitial };
        }
        return;
      }

      const owner = generation;
      if (index.view === null) {
        nextIndex.view = null;
      }
      for (let attempt = 0; attempt < 8; attempt++) {
        const notify = pendingScene?.notify ?? sceneChanges();
        const nextSelection = selectionControlled
          ? selection
          : selection.every((id) => nextIndex.slots.has(id))
            ? selection
            : mintSelection(selection.filter((id) => nextIndex.slots.has(id)));
        const nextHover = hoverControlled ? hoveredId : knownId(nextIndex, hoveredId);
        const nextFocus = knownId(nextIndex, focusedId);

        if (commit(nextIndex, nextSelection, nextHover, nextFocus)) {
          // A controller created while empty is no longer waiting for its first graph.
          initial = undefined;
          resetEvents();
          prepared = undefined;
          preparedOwner = -1;
          restoreId = null;
          intent = { id: null, revision: intent.revision + 1 };
          pendingScene = { notify, waiting: true, rejectInitial };
          notify();
          return;
        }
        if (!isCurrent(owner)) {
          return;
        }
      }
      throw new RangeError('Scene changed during preparation');
    },
    publishScene() {
      if (pendingScene?.waiting) {
        pendingScene.waiting = false;
        drain();
      }
    },
    flushHighlights,
    stage(next) {
      check(installation !== null, 'No active installation');
      const before = revision;
      const ids = initial
        ? mintSelection(initial.selection.filter((id) => next.slots.has(id)))
        : selection;
      const selected = initial ? new Set(ids) : selectionSet;
      const hover = initial ? knownId(next, initial.hover) : hoveredId;
      const display = initial ? hover : displayedHover;
      const highlights =
        next.storage === 'pyramid'
          ? restagePyramidHighlights(next, highlightState, selected, display, focusedId)
          : buildHighlights(next, ids, display, focusedId);
      staged = {
        revision: before,
        index: next,
        selection: ids,
        selected,
        hover,
        displayedHover: display,
        highlights,
      };
      return highlights.targets;
    },
    prepareMove(edit) {
      check(
        index.storage === 'snapshot' && highlightState instanceof PlacementHighlights,
        'Expected editable interaction',
      );
      const current = highlightState;
      const update = current.prepareMove(edit);
      check(
        !update.changes.length || highlightRevision < Number.MAX_SAFE_INTEGER,
        'Interaction highlight revision exhausted',
      );
      const relocate = (target: InteractionTarget | null) => {
        const bounds = target && update.bounds.get(target.id);
        return target && bounds ? Object.freeze({ ...target, bounds }) : target;
      };
      const nextHover = relocate(hoveredTarget);
      const nextFocus = relocate(focusedTarget);
      return () => {
        update.commit();
        hoveredTarget = nextHover;
        focusedTarget = nextFocus;
        placementRevision++;
        revision++;
        if (update.changes.length) {
          highlightRevision++;
        }
        // A subscriber may have changed roles in this same drain. Publish their
        // final rows and removals once, before an obsolete delta can replay.
        if (highlightChanges !== undefined) {
          const pending = highlightChanges;
          highlightChanges = undefined;
          return pending === null ? null : current.restore(pending.concat(update.changes));
        }
        return update.changes;
      };
    },
    restoreHighlights(changes) {
      return highlightState instanceof PlacementHighlights ? highlightState.restore(changes) : null;
    },
    discard() {
      prepared = undefined;
      preparedOwner = -1;
      staged = undefined;
    },
    reset(wait, restoreHover = !wait) {
      intent = { id: null, revision: intent.revision + 1 };
      resetEvents();
      revision++;
      restoreId = null;
      focusAncestors = EMPTY_SELECTION;
      pendingReveal = false;
      reveal = null;
      presentation.discard();
      index.view = wait ? null : undefined;
      // Changing LOD invalidates queued input, but the same catalog still
      // owes removals from the previous scene to the host.
      pendingScene?.notify();
      if (restoreHover && displayedHover !== hoveredId) {
        commit(index, selection, hoveredId, focusedId, { refreshHover: true });
      }
      dirtySubscribe = true;
    },
    prepare(view, hit, pyramidFocus) {
      prepared = undefined;
      preparedOwner = -1;
      if (staged && staged.revision !== revision) {
        return false;
      }
      const owner = generation;
      const before = readRevision();
      if (
        !staged &&
        !awaitingPlacement() &&
        view === index.view &&
        hit === undefined &&
        (!pyramidFocus || (!pyramidFocus.focusedReveal && pyramidFocus.focusId === focusedId))
      ) {
        preparedOwner = owner;
        preparedRevision = before;
        return null;
      }

      const next = staged?.index ?? index;
      const currentHover = staged ? staged.hover : hoveredId;
      const currentDisplay = staged ? staged.displayedHover : displayedHover;
      const focusedReveal = pyramidFocus?.focusedReveal ?? false;
      const origin = focusedReveal ? reveal : (restoreId ?? focusedId);
      const focus = pyramidFocus
        ? pyramidFocus.focusId
        : resolveVisibleFocus(next, view, origin, focusAncestors);
      if (pyramidFocus) {
        check(
          (focus === null || view?.visible(focus) === true) &&
            (!focusedReveal || (reveal !== null && focus === reveal)),
          'Invalid presented pyramid focus',
        );
      }
      const restore = focus === origin ? null : origin;

      const hidden =
        currentHover !== null &&
        (next.storage === 'pyramid' || next.slots.has(currentHover)) &&
        !isPresented(view, currentHover);
      const hitId = hit && hit.kind !== 'background' ? hit.id : null;
      let proposal = currentHover;
      if (hit !== undefined) {
        proposal = hitId;
      } else if (hidden && currentDisplay !== null) {
        proposal = null;
      }
      const hover = hoverControlled
        ? pyramid
          ? knownId(next, currentHover)
          : currentHover
        : proposal;
      const verified = hitId !== null && hitId === hover;
      const suppressed = hoverControlled && (hidden || (currentDisplay === null && !verified));
      const display = suppressed ? null : hover;
      const patch =
        focus === focusedId && display === currentDisplay && (!pyramid || view === next.view)
          ? null
          : patchHighlights(
              next,
              staged?.highlights ?? highlightState,
              staged?.selected ?? selectionSet,
              currentDisplay,
              display,
              focusedId,
              focus,
              undefined,
              view,
              staged !== undefined,
            );
      const hoverTarget = hoverTargetFor(next, hover, view);
      const focusTarget = focusTargetFor(next, focus, view);
      const notifyHover = onHoverChange && currentHover !== proposal;
      const previousHover =
        notifyHover && initial && staged ? hostTarget(next, currentHover) : hoveredTarget;
      const proposalTarget =
        notifyHover && hoverControlled ? hostTarget(next, proposal, view) : hoverTarget;
      if (!isCurrent(owner, before)) {
        return false;
      }
      prepared = {
        owner,
        revision: before,
        view,
        focus,
        focusedReveal,
        restore,
        hover,
        displayedHover: display,
        proposal,
        previousHover,
        hoverTarget,
        proposalTarget,
        focusTarget,
        hit,
        patch,
      };
      preparedOwner = owner;
      preparedRevision = before;
      return patch?.changes ?? null;
    },
    isPrepared() {
      return preparedOwner >= 0 && isCurrent(preparedOwner, preparedRevision);
    },
    commit() {
      const frame = prepared;
      if (!frame || !isCurrent(frame.owner, frame.revision)) {
        if (frame && isLive() && frame.owner === generation) {
          dirtyInvalidate = true;
        }
        presentation.discard();
        return;
      }
      prepared = undefined;
      preparedOwner = -1;
      const previousFocus = focusedTarget;
      const previousFocusId = focusedId;
      const changedIndex = staged !== undefined && staged.index !== index;
      const next = staged?.index ?? index;
      const previousHoverId = staged ? staged.hover : hoveredId;
      if (next.view !== frame.view) {
        next.view = frame.view;
        dirtySubscribe = true;
      }
      restoreId = frame.restore;
      if (
        !commit(next, staged?.selection ?? selection, frame.hover, frame.focus, {
          frame,
          nextSelectionSet: staged?.selected,
        })
      ) {
        presentation.discard();
        return;
      }
      staged = undefined;
      initial = undefined;
      if (next.storage === 'snapshot' && next.previousPlacement) {
        next.movedRanks = [...next.previousPlacement.keys()];
        next.placementRevision = placementRevision;
        next.previousPlacement = undefined;
        dirtySubscribe = true;
      }
      if (frame.focusedReveal) {
        rememberFocus(focusedId);
        pendingReveal = false;
        reveal = null;
      } else if (pyramid && changedIndex) {
        rememberFocus(restoreId ?? focusedId, true);
      }
      if (frame.hit !== undefined || previousHoverId !== frame.proposal) {
        hoverProposal = undefined;
        recordHover?.(
          frame.proposal,
          hoverControlled && previousHoverId !== frame.proposal && onHoverChange !== undefined
            ? 'frame-propose'
            : 'frame',
        );
      } else if (changedIndex && hoverProposal) {
        hoverProposal = undefined;
        recordHover?.(undefined);
      }
      if (previousFocusId !== focusedId && onFocusChange !== undefined) {
        enqueue(onFocusChange, {
          previous: previousFocus,
          next: focusedTarget,
          source: frame.focusedReveal ? 'programmatic' : 'scene',
        });
      }
      if (previousHoverId !== frame.proposal && onHoverChange !== undefined) {
        enqueueHover({
          ...(installation ? { installation } : {}),
          previousId: previousHoverId,
          previous: frame.previousHover,
          next: frame.proposalTarget,
          hit: sourceAddress(next, frame.hit ?? null),
          source: frame.hit === undefined ? 'scene' : 'pointer',
        });
      }
    },
    get publishing() {
      return dirtySubscribe || refreshingAccessibilityDepth > 0;
    },
    get draining() {
      return draining;
    },
    afterAccessibility(release) {
      if (presentation.publishing) {
        pendingReleases.push(release);
      } else {
        release();
      }
    },
    releasePublished,
    flush: drain,
  };

  function commands(native: boolean): InputCommands {
    return {
      getTarget(id) {
        return native ? targetFor(index, id) : hostTarget(index, id);
      },
      applyHoverHit(hit, source = 'pointer') {
        validateSource(source);
        const owner = generation;
        const before = readRevision();
        const intentRevision = hoverInput.revision;
        if (native && !isHitCurrent()) {
          return;
        }
        if (!isCurrent(owner, before)) {
          retryNativeHover(native, owner, intentRevision);
          return;
        }
        const id = hitTarget(hit);
        if (isCurrent(owner, before)) {
          changeHover(native, id, hit, source);
        } else {
          retryNativeHover(native, owner, intentRevision);
        }
      },
      applyClickHit(hit, mode = 'replace', source = 'pointer') {
        validateMode(mode);
        validateSource(source);
        const owner = generation;
        const before = readRevision(false);
        if (native && (!isHitCurrent() || !isCurrent(owner, before, false))) {
          return;
        }
        const point = onBackgroundClick !== undefined ? bgPoint : undefined;
        const targetId = hitTarget(hit, point);
        if (!isCurrent(owner, before, false)) {
          return;
        }
        if (targetId === null) {
          const previousSelection = selection;
          const clearRequested = mode === 'replace' && previousSelection.length > 0;
          const worldPoint =
            onBackgroundClick === undefined
              ? null
              : Object.freeze({ u: bgPoint.u, v: bgPoint.v, z: bgPoint.z });
          if (mode === 'replace' && !changeSelection(native, null, mode, source, hit)) {
            return;
          }
          if (onBackgroundClick !== undefined && worldPoint !== null) {
            enqueue(
              onBackgroundClick,
              { worldPoint, previousSelection, clearRequested, source },
              true,
            );
          }
          if (pyramid || mode === 'replace') {
            activate(null);
          }
        } else {
          changeSelection(native, targetId, mode, source, hit);
        }
        drain();
      },
      select(id, mode = 'replace', source = 'programmatic') {
        validateMode(mode);
        validateSource(source);
        const owner = generation;
        const before = readRevision(false);
        requireTarget(index, id);
        if (!isCurrent(owner, before, false)) {
          return;
        }
        changeSelection(native, id, mode, source, null);
        drain();
      },
      clearSelection(source = 'programmatic') {
        validateSource(source);
        if (initial && !selectionControlled && initial.selection.length) {
          initial.selection = EMPTY_SELECTION;
          revision++;
        }
        changeSelection(native, null, 'replace', source, null);
        drain();
      },
      setHover(id, source = 'programmatic') {
        validateSource(source);
        const owner = generation;
        const before = readRevision();
        if (id !== null) {
          requireVisibleTarget(id);
        }
        if (isCurrent(owner, before)) {
          if (id === null && initial && !hoverControlled && initial.hover !== null) {
            initial.hover = null;
            revision++;
          }
          changeHover(native, id, null, source);
        }
      },
      setFocus(id, source = 'programmatic') {
        validateSource(source);
        const owner = generation;
        const before = readRevision(false);
        if (id !== null) {
          requireVisibleTarget(id);
        }
        if (!isCurrent(owner, before, false)) {
          return;
        }
        const changed = id !== focusedId;
        const explicit =
          pendingReveal ||
          (index.view && (id !== null || restoreId !== null || intent.id !== null));
        if (!changed && !explicit) {
          // A retained ID can now name a different item in the new scene.
          if (pendingScene?.waiting) {
            drain();
          }
          return;
        }
        if (changed) {
          const previous = focusedTarget;
          if (!commit(index, selection, hoveredId, id, { native })) {
            return;
          }
          if (onFocusChange !== undefined) {
            enqueue(onFocusChange, { previous, next: focusedTarget, source });
          }
        }
        restoreId = null;
        rememberFocus(id);
        pendingReveal = false;
        reveal = null;
        if (explicit) {
          intent = { id, revision: intent.revision + 1 };
          revision++;
          dirtyInvalidate = true;
        }
        pyramid?.onIntent();
        drain();
      },
    };
  }

  // Spreading commands before a getter can keep its closed-over scene in
  // V8's cached allocation site after the controller has been released.
  const properties: Omit<ActiveController, keyof InputCommands> = {
    get snapshot() {
      const { snapshot } = index;
      return index.storage === 'snapshot' && isResident(snapshot)
        ? (index.source ?? snapshot)
        : null;
    },
    get installation() {
      return installation;
    },
    get selection() {
      return selection;
    },
    get hoveredId() {
      return hoveredId;
    },
    get focusedId() {
      return focusedId;
    },
    get focusRevision() {
      return focusRevision;
    },
    selectionControlled,
    hoverControlled,
    get highlightRevision() {
      return highlightRevision;
    },
    getHighlights() {
      return highlightState.targets;
    },
    sync(state) {
      const owner = generation;
      check(isPlainObject(state), 'Expected controlled interaction state');
      const token = state.installation;
      check(
        installation
          ? token === installation
          : token === undefined && index.storage === 'snapshot' && isResident(index.snapshot),
        'Invalid interaction installation',
      );
      const { selection: syncedSelection, hover: syncedHover } = state;
      check(syncedSelection === undefined || selectionControlled, 'Selection is uncontrolled');
      check(syncedHover === undefined || hoverControlled, 'Hover is uncontrolled');
      const nextSel =
        syncedSelection === undefined ? null : readSelection(syncedSelection, selection);
      const nextHover = syncedHover === undefined ? hoveredId : syncedHover;
      validateHover(nextHover);
      check(isCurrent(owner), 'Invalid interaction installation');
      if (index.storage === 'pyramid') {
        if (nextSel) {
          for (const id of nextSel.ids) {
            requireTarget(index, id);
          }
        }
        if (syncedHover !== undefined && nextHover !== null) {
          requireTarget(index, nextHover);
          requirePresented(nextHover);
        }
      } else if (installation) {
        if (nextSel) {
          for (const id of nextSel.ids) {
            requireTarget(index, id);
          }
        }
        if (nextHover !== null) {
          requireTarget(index, nextHover);
        }
      }
      if (!isCurrent(owner)) {
        return;
      }
      // Initial IDs can change while the public state is still empty.
      if (initial) {
        const ids = nextSel?.ids ?? initial.selection;
        const hover = syncedHover === undefined ? initial.hover : nextHover;
        if (ids !== initial.selection || hover !== initial.hover) {
          initial.selection = ids;
          initial.hover = hover;
          revision++;
        }
      }
      // A resident ID may have lost its highlight while off screen.
      // Only a new, validated confirmation can restore it without a hit.
      const refreshHover =
        index.storage === 'pyramid' && syncedHover !== undefined && nextHover !== displayedHover;
      const changedHover = nextHover !== hoveredId || refreshHover;
      if (
        !commit(index, nextSel?.ids ?? selection, nextHover, focusedId, {
          nextSelectionSet: nextSel?.set,
          refreshHover,
        })
      ) {
        return;
      }
      if (syncedHover !== undefined) {
        hoverInput.revision++;
        if (changedHover || hoverInput.pending || hoverProposal) {
          hoverProposal = undefined;
          recordHover?.(nextHover, changedHover ? 'sync' : 'ack', displayedHover !== nextHover);
        } else {
          recordHover?.(undefined, 'ack');
        }
        if (hoverInput.pending) {
          dirtyInvalidate = true;
        }
      }
      drain();
    },
    setScene(snapshot) {
      check(index.storage === 'snapshot', 'Cannot replace a pyramid controller snapshot');
      const owner = generation;
      const next =
        snapshot === (index.source ?? index.snapshot) ? index : buildTargetIndex(snapshot);
      if (isCurrent(owner)) {
        presentation.bindScene(next);
        presentation.publishScene();
      }
    },
    subscribe(listener) {
      check(typeof listener === 'function', 'Invalid interaction listener');
      const entry: ListenerEntry = { listener };
      listeners.add(entry);
      return createUnsubscribe(listeners, entry);
    },
  };
  const controller: ActiveController = Object.assign(properties, commands(false));
  registerControllerIndex(controller, () => index);
  observers.set(controller, {
    input: commands(true),
    hover: hoverInput,
    highlights: overlayListeners,
    accessibility: accessibilityListeners,
    displayedHover: () => (staged ? staged.displayedHover : displayedHover),
    highlightTargets: () =>
      highlightState instanceof PlacementHighlights ? highlightState.map : highlightState.targets,
    hasPresentation: () => hasPresentation() && !awaitingPlacement(),
    awaitingFocus: () => restoreId !== null || pendingReveal,
    awaitingScene: () => pendingScene?.waiting ?? false,
    isSelected: (id) => selectionSet.has(id),
  });
  return {
    controller,
    presentation,
    clearListeners() {
      resetEvents();
      pendingScene = undefined;
      restoreId = null;
      focusAncestors = EMPTY_SELECTION;
      reveal = null;
      pendingReveal = false;
      initial = undefined;
      presentation.discard();
      for (const entry of listeners) {
        entry.listener = undefined;
      }
      skippedAccessibility = undefined;
      listeners.clear();
      overlayListeners.clear();
      accessibilityListeners.clear();
    },
  };
}
