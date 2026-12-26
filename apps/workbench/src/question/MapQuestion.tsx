import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal } from 'react-dom';
import type { ScreenPoint } from 'strategl';
import {
  consistentHostData,
  resolveContainerCounts,
  type ContainerCount,
  type HostFixedIndex,
  type HostGroupData,
  type HostMembership,
  type HostMeta,
  type OverlayGroupId,
} from '../overlay-regions/host.js';
import { observePointers, type PointerObserver } from '../pointers.js';
import type { QuestionVisit, WorkbenchSession } from '../session.js';
import { connectQuestion, type Availability } from './interaction.js';
import type { Question, QuestionStore, TargetSource } from './state.js';
import './question.css';

interface Props {
  session: WorkbenchSession;
  store: QuestionStore;
  tools: HTMLDivElement | null;
  footer: HTMLDivElement | null;
  drawer: 'assets' | 'controls' | 'closed';
  metricsOpen: boolean;
  mapError: boolean;
  revealMap: (point?: ScreenPoint) => void;
  onLayout?: (run: () => void) => void;
}

const EXACT_LINE_THRESHOLD = 6;
const EMPTY_IDS: readonly string[] = [];
const EMPTY_COUNTS: ReadonlyMap<string, ContainerCount> = new Map();
const EMPTY_LABELS: Readonly<Record<string, string>> = {};
const EMPTY_MEMBERSHIP: Readonly<Record<string, HostMembership>> = {};
const documentation = 'https://github.com/docouno/StrateGL/blob/main/docs/workbench.md';
const title = 'Check deadlines';

interface HostErrors {
  readonly fixed?: string | undefined;
  readonly meta?: string | undefined;
  readonly group?: { readonly groupId: OverlayGroupId; readonly message: string } | undefined;
}

function encodeSource(source: TargetSource): string {
  return source.kind === 'fixed' ? 'fixed' : 'group:' + source.groupId;
}

function decodeSource(value: string): TargetSource {
  if (value === 'fixed') {
    return { kind: 'fixed' };
  }
  const groupId = value.slice('group:'.length) as OverlayGroupId;
  return { kind: 'group', groupId };
}

function formatMembership(
  entry: HostMembership | undefined,
  groupLabels: Readonly<Record<string, string>>,
): string {
  if (!entry) {
    return '';
  }
  const sets = entry.groups.map((id) => groupLabels[id] ?? id).join(', ');
  return `container: ${entry.containerId}` + (sets ? ` · sets: ${sets}` : '');
}

function loadForVisit<T>(
  visit: QuestionVisit,
  load: (signal: AbortSignal) => Promise<T>,
  accept: (data: T) => void,
  fail: () => void,
) {
  const controller = new AbortController();
  const signal = AbortSignal.any([visit.signal, controller.signal]);
  // The host may ignore cancellation. Scene ownership also checks the visit epoch.
  void load(signal).then(
    (data) => {
      if (!signal.aborted && visit.ownsScene()) {
        accept(data);
      }
    },
    () => {
      if (!signal.aborted && visit.ownsScene()) {
        fail();
      }
    },
  );
  return () => controller.abort();
}

export function MapQuestion({ visit, ...props }: Props & { visit: QuestionVisit | undefined }) {
  // An attempted scene change withdraws commands before it can be rejected.
  // Remember only the visit number so its lines can return on rollback.
  const [linesFor, setLinesFor] = useState<number | null>(null);
  const visitId = visit?.id ?? null;
  const setLines = useCallback((show: boolean) => setLinesFor(show ? visitId : null), [visitId]);
  return visit ? (
    <QuestionView
      {...props}
      key={visit.id}
      visit={visit}
      lines={linesFor === visit.id}
      setLines={setLines}
    />
  ) : null;
}

interface ViewProps extends Props {
  visit: QuestionVisit;
  lines: boolean;
  setLines: (show: boolean) => void;
}

function QuestionView({
  session,
  visit,
  store,
  tools,
  footer,
  drawer,
  metricsOpen,
  mapError,
  revealMap,
  onLayout,
  lines,
  setLines,
}: ViewProps) {
  const { question, warning } = useSyncExternalStore(store.subscribe, store.read);
  const { enabled, source, fixedTargets, countMode, column, placement, orientation, size, action } =
    question;
  const [message, setMessage] = useState('');
  const [available, setAvailable] = useState<Availability>({ ready: false, add: null, mode: null });
  const [hostMeta, setHostMeta] = useState<HostMeta | null>(null);
  const [hostGroups, setHostGroups] = useState<Partial<Record<OverlayGroupId, HostGroupData>>>({});
  const [hostFixedIndex, setHostFixedIndex] = useState<HostFixedIndex | null>(null);
  const [hostErrors, setHostErrors] = useState<HostErrors>({});
  const [focusedMatchId, setFocusedMatchId] = useState<string | null>(null);
  const [selectedMatchId, setSelectedMatchId] = useState<string>('');
  const [activeRegionId, setActiveRegionId] = useState<string | null>(null);

  const layer = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const mounted = useRef(false);
  const pointers = useRef<PointerObserver | null>(null);
  const commands = useRef<ReturnType<typeof connectQuestion> | null>(null);

  const activeGroupId = enabled && source.kind === 'group' ? source.groupId : null;
  const loadedGroup = activeGroupId ? (hostGroups[activeGroupId] ?? null) : null;
  const inconsistent = useMemo(
    () => !!hostMeta && !consistentHostData(hostMeta, loadedGroup, hostFixedIndex),
    [hostMeta, loadedGroup, hostFixedIndex],
  );

  const save = useCallback(
    (before: Question, patch: Partial<Question>, confirm?: () => boolean) => {
      if (!visit.ownsScene()) {
        queueMicrotask(() => session.verifyVisit(visit));
        return false;
      }
      if (
        !mounted.current ||
        (confirm && !confirm()) ||
        store.read().question !== before ||
        (!before.enabled && !patch.enabled)
      ) {
        return false;
      }
      store.save({ ...before, ...patch });
      // A source edit can also come from + or Box select. Retry only failed reads.
      if (patch.enabled || patch.source) {
        setHostErrors({});
      }
      if (inconsistent && (patch.enabled !== undefined || patch.source)) {
        setHostMeta(null);
        setHostFixedIndex(null);
        setHostGroups({});
      }
      return true;
    },
    [inconsistent, session, store, visit],
  );

  // Scrub revoked fixedTargets on every visit whenever any fixedTargets exist or fixed mode is active,
  // even when the question toggle is off and source is a group.
  const needsFixedIndex = source.kind === 'fixed' || fixedTargets.length > 0;
  useEffect(() => {
    if (!needsFixedIndex || hostFixedIndex !== null || hostErrors.fixed) {
      return;
    }
    return loadForVisit(
      visit,
      (signal) => visit.hostClient.loadFixedIndex(signal),
      setHostFixedIndex,
      () => setHostErrors((prev) => ({ ...prev, fixed: 'Target data unavailable.' })),
    );
  }, [hostErrors.fixed, hostFixedIndex, needsFixedIndex, visit]);

  useEffect(() => {
    if ((!enabled && !needsFixedIndex) || hostMeta !== null || hostErrors.meta) {
      return;
    }
    return loadForVisit(
      visit,
      (signal) => visit.hostClient.loadMeta(signal),
      setHostMeta,
      () => setHostErrors((prev) => ({ ...prev, meta: 'Target metadata unavailable.' })),
    );
  }, [enabled, hostErrors.meta, hostMeta, needsFixedIndex, visit]);

  useEffect(() => {
    if (!activeGroupId || loadedGroup !== null) {
      return;
    }
    return loadForVisit(
      visit,
      (signal) => visit.hostClient.loadGroup(activeGroupId, signal),
      (data) => setHostGroups((prev) => ({ ...prev, [activeGroupId]: data })),
      () =>
        setHostErrors((prev) => ({
          ...prev,
          group: { groupId: activeGroupId, message: 'Group targets unavailable.' },
        })),
    );
  }, [activeGroupId, loadedGroup, visit]);

  // A late group can still contradict the index. Keep candidates until all
  // required replies agree, regardless of the order in which they arrive.
  const hostVerified =
    hostMeta !== null && !inconsistent && (activeGroupId === null || loadedGroup !== null);
  useLayoutEffect(() => {
    if (hostVerified && hostFixedIndex && visit.ownsScene()) {
      store.scrubFixedTargets((id) => Object.hasOwn(hostFixedIndex.entries, id));
    }
  }, [hostVerified, hostFixedIndex, store, visit]);

  const activeGroupError =
    activeGroupId !== null && loadedGroup === null && hostErrors.group?.groupId === activeGroupId
      ? hostErrors.group.message
      : undefined;
  const hostError =
    (inconsistent ? 'Inconsistent target data.' : undefined) ??
    (enabled || needsFixedIndex ? hostErrors.meta : undefined) ??
    activeGroupError ??
    (needsFixedIndex ? hostErrors.fixed : undefined) ??
    null;

  const groupLabels = useMemo<Readonly<Record<string, string>>>(() => {
    if (!hostMeta) {
      return EMPTY_LABELS;
    }
    const map: Record<string, string> = {};
    for (const group of hostMeta.groups) {
      map[group.id] = group.label;
    }
    return map;
  }, [hostMeta]);

  // Fail-closed authorization: never display raw fixedTargets before host verification completes.
  const hostReady = enabled && hostVerified && (!needsFixedIndex || hostFixedIndex !== null);

  const authorizedIds = useMemo(() => {
    if (!hostReady) {
      return EMPTY_IDS;
    }
    if (source.kind === 'group') {
      return loadedGroup!.ids;
    }
    const entries = hostFixedIndex!.entries;
    return fixedTargets.filter((id) => Object.hasOwn(entries, id));
  }, [fixedTargets, hostFixedIndex, hostReady, loadedGroup, source.kind]);

  const containerCounts = useMemo<ReadonlyMap<string, ContainerCount>>(() => {
    if (!hostReady || !hostMeta) {
      return EMPTY_COUNTS;
    }
    if (source.kind === 'group') {
      return resolveContainerCounts(loadedGroup!.regionCounts, countMode, activeRegionId);
    }
    const counts = new Map<string, number>();
    for (const cid of hostMeta.containerOrder) {
      counts.set(cid, 0);
    }
    const entries = hostFixedIndex!.entries;
    for (const id of authorizedIds) {
      const cid = entries[id]?.containerId;
      if (cid !== undefined) {
        counts.set(cid, (counts.get(cid) ?? 0) + 1);
      }
    }
    const result = new Map<string, ContainerCount>();
    for (const [containerId, count] of counts) {
      result.set(containerId, { containerId, count, completeness: 'complete' });
    }
    return result;
  }, [
    activeRegionId,
    authorizedIds,
    countMode,
    hostFixedIndex,
    hostMeta,
    hostReady,
    loadedGroup,
    source.kind,
  ]);

  const membershipMap = useMemo<Readonly<Record<string, HostMembership>>>(
    () =>
      source.kind === 'group'
        ? (loadedGroup?.membership ?? EMPTY_MEMBERSHIP)
        : (hostFixedIndex?.entries ?? EMPTY_MEMBERSHIP),
    [hostFixedIndex, loadedGroup, source.kind],
  );

  const containerLabels = hostMeta?.containerLabels ?? EMPTY_LABELS;
  const overviewMode = authorizedIds.length > EXACT_LINE_THRESHOLD;
  const validFocusedMatch =
    focusedMatchId !== null && authorizedIds.includes(focusedMatchId) ? focusedMatchId : null;

  // Synchronize non-selecting engine target highlights.
  useLayoutEffect(() => {
    if (!visit.ownsScene()) {
      return;
    }
    session.engine.setTargetHighlights(enabled && hostReady ? authorizedIds : []);
  }, [authorizedIds, enabled, hostReady, session.engine, visit]);

  useLayoutEffect(
    () => () => {
      if (visit.ownsScene()) {
        session.engine.setTargetHighlights([]);
      }
    },
    [session.engine, visit],
  );

  // Scope pointer arbitration to this visit so other Workbench presets carry no window listeners.
  useLayoutEffect(() => {
    const observer = observePointers();
    pointers.current = observer;
    return () => {
      pointers.current = null;
      observer.dispose();
    };
  }, [visit]);

  const handleFocusMatch = useEffectEvent((id: string) => {
    setFocusedMatchId(id);
    setSelectedMatchId(id);
    if (overviewMode) {
      setLines(true);
    }
  });

  const handleClearFocusedMatch = useEffectEvent(() => {
    setFocusedMatchId(null);
    setActiveRegionId(null);
  });

  const handleContainerOpened = useEffectEvent((containerId: string) => {
    setActiveRegionId(containerId);
  });

  useLayoutEffect(() => {
    const connection = enabled
      ? connectQuestion(
          session,
          visit,
          layer.current!,
          pointers.current!,
          { read: () => store.read().question, save },
          {
            revealMap,
            setAvailable,
            notify: setMessage,
            onFocusMatch: (id) => handleFocusMatch(id),
            onClearFocusedMatch: () => handleClearFocusedMatch(),
            onContainerOpened: (containerId) => handleContainerOpened(containerId),
          },
        )
      : null;
    const stop = connection?.dispose ?? session.watchPresentation(visit);
    mounted.current = true;
    commands.current = connection;
    return () => {
      mounted.current = false;
      commands.current = null;
      stop();
    };
  }, [enabled, revealMap, save, session, store, visit]);

  useLayoutEffect(() => {
    const run = () =>
      commands.current?.display({
        question,
        showLines: lines,
        authorizedIds,
        focusedMatchId: validFocusedMatch,
        containerCounts,
        containerLabels,
        overviewMode,
        assetsOpen: drawer === 'assets',
      });
    if (onLayout) {
      onLayout(run);
    } else {
      run();
    }
  }, [
    question,
    lines,
    authorizedIds,
    validFocusedMatch,
    containerCounts,
    containerLabels,
    overviewMode,
    drawer,
    metricsOpen,
    mapError,
    enabled,
    revealMap,
    save,
    session,
    store,
    visit,
    onLayout,
  ]);

  useLayoutEffect(() => {
    if (!footer && enabled) {
      // A camera frame can itself change the floating message. Measure
      // its new bounds after that frame's writes, never during the draw.
      const id = requestAnimationFrame(() => commands.current?.refresh());
      return () => cancelAnimationFrame(id);
    }
    // A longer status bar can reduce the scrollable height of the drawer.
    const active = document.activeElement;
    // Cancelling a reveal on pointerdown can change the message before
    // focus moves. Scrolling to the previous button would displace the click.
    if (
      !pointers.current?.count &&
      (message || warning || hostError) &&
      active &&
      tools?.contains(active)
    ) {
      active.scrollIntoView({ block: 'nearest' });
    }
  }, [enabled, footer, hostError, message, warning, tools]);

  function change(patch: Partial<Question>) {
    const before = store.read().question;
    commands.current?.cancel();
    if (!visit.ownsScene()) {
      queueMicrotask(() => session.verifyVisit(visit));
      return;
    }
    if (save(before, patch)) {
      setMessage('');
    }
  }

  function guardCardClick(event: { preventDefault(): void; stopPropagation(): void }) {
    if (!visit.ownsScene()) {
      event.preventDefault();
      event.stopPropagation();
      queueMicrotask(() => session.verifyVisit(visit));
    }
  }

  const filteredMatches = useMemo(() => {
    if (!activeRegionId) {
      return authorizedIds;
    }
    return authorizedIds.filter((id) => membershipMap[id]?.containerId === activeRegionId);
  }, [activeRegionId, authorizedIds, membershipMap]);

  const effectiveMatchId = filteredMatches.includes(selectedMatchId)
    ? selectedMatchId
    : (filteredMatches[0] ?? '');

  const nonZeroRegions = useMemo(() => {
    let count = 0;
    for (const rc of containerCounts.values()) {
      if (rc.count > 0) {
        count++;
      }
    }
    return count;
  }, [containerCounts]);

  const hasPartialCounts = useMemo(() => {
    for (const rc of containerCounts.values()) {
      if (rc.completeness === 'partial') {
        return true;
      }
    }
    return false;
  }, [containerCounts]);

  const card = size === 'card';
  const countSubtitle = !hostReady
    ? hostError
      ? 'Targets unavailable'
      : 'Loading targets…'
    : `${authorizedIds.length} ${authorizedIds.length === 1 ? 'target' : 'targets'}`;
  const content = (
    <>
      <span className="question-symbol" aria-hidden="true">
        ?
      </span>
      {card && (
        <span>
          <strong>{title}</strong>
          <small>
            {countSubtitle} · {action === 'external' ? 'Open docs ↗' : 'Details'}
          </small>
        </span>
      )}
    </>
  );

  const toolsView = (
    <div className="question-tools">
      <label className="label-toggle">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => {
            const nextEnabled = event.target.checked;
            setLines(false);
            setFocusedMatchId(null);
            setActiveRegionId(null);
            change({ enabled: nextEnabled });
          }}
        />
        Show question
      </label>
      {enabled && (
        <>
          <label>
            Target set
            <select
              value={encodeSource(source)}
              onChange={(event) => {
                const nextSource = decodeSource(event.target.value);
                setFocusedMatchId(null);
                setActiveRegionId(null);
                change({ source: nextSource });
              }}
            >
              {hostMeta ? (
                hostMeta.groups.map((group) => (
                  <option key={group.id} value={'group:' + group.id}>
                    Group: {group.label}
                  </option>
                ))
              ) : source.kind === 'group' ? (
                <option value={encodeSource(source)}>Loading groups…</option>
              ) : null}
              <option value="fixed">Fixed selection</option>
            </select>
          </label>
          <fieldset>
            <legend>Targets · {hostReady ? authorizedIds.length : '…'}</legend>
            <div className="choices">
              <button
                key={available.add}
                type="button"
                disabled={!available.add}
                onClick={() => commands.current?.add(available.add)}
              >
                + {available.add ?? 'Selected'}
              </button>
              <button
                type="button"
                disabled={!available.ready}
                aria-pressed={available.mode === 'box'}
                onClick={() => commands.current?.arm('box')}
              >
                Box select
              </button>
              {source.kind === 'fixed' && (
                <button
                  type="button"
                  disabled={!hostReady || !authorizedIds.length}
                  onClick={() => {
                    setFocusedMatchId(null);
                    setActiveRegionId(null);
                    change({ fixedTargets: [] });
                  }}
                >
                  Clear
                </button>
              )}
            </div>
            {hostReady && hostMeta && (source.kind === 'group' || overviewMode) && (
              <>
                {source.kind === 'group' && (
                  <>
                    <p className="question-summary">
                      {authorizedIds.length} {authorizedIds.length === 1 ? 'match' : 'matches'} ·{' '}
                      {nonZeroRegions} {nonZeroRegions === 1 ? 'region' : 'regions'}
                      {hasPartialCounts ? ' · partial' : ''}
                    </p>
                    <label className="label-toggle">
                      <input
                        type="checkbox"
                        checked={countMode === 'complete'}
                        onChange={(event) =>
                          change({ countMode: event.target.checked ? 'complete' : 'mixed' })
                        }
                      />
                      Complete totals
                    </label>
                  </>
                )}
                <div className="question-targets" role="group" aria-label="Target regions">
                  {hostMeta.containerOrder.map((cid) => {
                    const label = containerLabels[cid] ?? cid;
                    const rc = containerCounts.get(cid);
                    const countText = !rc
                      ? '0'
                      : rc.completeness === 'partial'
                        ? `${rc.count}+`
                        : String(rc.count);
                    return (
                      <button
                        key={cid}
                        type="button"
                        disabled={!available.ready}
                        data-container-id={cid}
                        data-completeness={rc?.completeness ?? 'complete'}
                        aria-pressed={activeRegionId === cid}
                        aria-label={
                          rc?.completeness === 'partial'
                            ? `${label}: at least ${rc.count} matches (partial count), open region`
                            : `${label}: ${rc?.count ?? 0} ${rc?.count === 1 ? 'match' : 'matches'}, open region`
                        }
                        onClick={() => commands.current?.openRegion(cid)}
                      >
                        {label} · {countText}
                      </button>
                    );
                  })}
                  {activeRegionId && (
                    <button type="button" onClick={() => setActiveRegionId(null)}>
                      All regions
                    </button>
                  )}
                </div>
              </>
            )}
            {hostReady && authorizedIds.length > 0 ? (
              authorizedIds.length <= EXACT_LINE_THRESHOLD ? (
                <div className="question-targets">
                  {filteredMatches.length === 0 && <p>No matches in this region.</p>}
                  {filteredMatches.map((id) => (
                    <button
                      key={id}
                      type="button"
                      disabled={!available.ready}
                      aria-label={'Focus ' + id}
                      onClick={() => commands.current?.focus(id)}
                    >
                      {id} ↗
                    </button>
                  ))}
                </div>
              ) : (
                <div className="question-match-picker">
                  <label>
                    Match
                    <select
                      aria-label="Match to focus"
                      value={effectiveMatchId}
                      disabled={!filteredMatches.length}
                      onChange={(event) => setSelectedMatchId(event.target.value)}
                    >
                      {filteredMatches.map((id) => (
                        <option key={id} value={id}>
                          {id}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    disabled={!available.ready || !effectiveMatchId}
                    onClick={() => effectiveMatchId && commands.current?.focus(effectiveMatchId)}
                  >
                    Focus match ↗
                  </button>
                </div>
              )
            ) : hostReady ? (
              <p>Select a node, then press +. A box replaces the target list.</p>
            ) : (
              <p>
                {hostError
                  ? 'Targets unavailable. Reopen the question to retry.'
                  : 'Loading targets…'}
              </p>
            )}
            <label className="label-toggle">
              <input
                type="checkbox"
                checked={lines}
                onChange={(event) => setLines(event.target.checked)}
              />
              Show lines
            </label>
          </fieldset>
          <fieldset>
            <legend>Placement</legend>
            <div className="choices">
              <button
                type="button"
                aria-pressed={!column && placement.kind === 'auto'}
                onClick={() => change({ placement: { kind: 'auto' }, column: false })}
              >
                Auto
              </button>
              <button
                type="button"
                aria-pressed={available.mode === 'place'}
                disabled={!available.ready || column}
                onClick={() => commands.current?.arm('place')}
              >
                Place
              </button>
              <button
                type="button"
                disabled={!available.ready || column}
                onClick={() => commands.current?.center()}
              >
                Center
              </button>
              <button
                type="button"
                data-active={column || undefined}
                onClick={() => change({ column: !column })}
              >
                {column ? 'Return' : 'Column'}
              </button>
            </div>
          </fieldset>
          <div className="question-style">
            <fieldset>
              <legend>Orientation</legend>
              <div className="choices">
                <button
                  type="button"
                  aria-pressed={orientation === 'upright'}
                  onClick={() => change({ orientation: 'upright' })}
                >
                  Upright
                </button>
                <button
                  type="button"
                  aria-pressed={orientation === 'isometric'}
                  onClick={() => change({ orientation: 'isometric' })}
                >
                  Isometric
                </button>
              </div>
            </fieldset>
            <fieldset>
              <legend>Size</legend>
              <div className="choices">
                <button type="button" aria-pressed={!card} onClick={() => change({ size: 'icon' })}>
                  Icon
                </button>
                <button type="button" aria-pressed={card} onClick={() => change({ size: 'card' })}>
                  Card
                </button>
              </div>
            </fieldset>
          </div>
          <fieldset>
            <legend>Action</legend>
            <div className="choices">
              <button
                type="button"
                aria-pressed={action === 'details'}
                onClick={() => change({ action: 'details' })}
              >
                Details
              </button>
              <button
                type="button"
                aria-pressed={action === 'external'}
                onClick={() => change({ action: 'external' })}
              >
                External link ↗
              </button>
            </div>
          </fieldset>
        </>
      )}
    </div>
  );

  const status = (
    <div className="question-message">
      {message && <span>{message}</span>}
      {hostError && <div role="alert">{hostError}</div>}
      {warning === 'invalid' && <div role="alert">Invalid saved question. Edit to replace it.</div>}
      {warning === 'unavailable' && (
        <div role="alert">Storage unavailable. Edits may be lost on reload.</div>
      )}
    </div>
  );

  return (
    <>
      {tools && createPortal(toolsView, tools)}
      {enabled && (
        <div className="question-live" role="status" aria-live="polite" aria-atomic="true">
          {message}
        </div>
      )}
      {(enabled || (tools && (warning || hostError))) &&
        (footer ? createPortal(status, footer) : status)}
      {enabled && (
        <>
          {createPortal(
            <div className="question-layer" ref={layer}>
              <svg aria-hidden="true" className="question-lines" preserveAspectRatio="none" />
              <div className="question-regions" hidden />
              <div className="question-column" hidden={!column}>
                Questions
              </div>
              <div className="question-pin" data-orientation={orientation}>
                <div
                  className="question-card"
                  dir="ltr"
                  onClickCapture={guardCardClick}
                  onAuxClickCapture={guardCardClick}
                >
                  <span
                    className="question-marker"
                    aria-hidden="true"
                    title={column ? 'Question' : 'Drag to move'}
                  >
                    {column ? '•' : '⠿'}
                  </span>
                  {action === 'external' ? (
                    <a
                      href={documentation}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={title + ' · Open documentation in a new tab'}
                    >
                      {content}
                    </a>
                  ) : (
                    <button
                      type="button"
                      aria-label={title + ' · Details'}
                      onClick={() => dialog.current?.showModal()}
                    >
                      {content}
                    </button>
                  )}
                </div>
              </div>
              <div className="question-field" aria-hidden="true" hidden>
                <div className="question-box" hidden />
              </div>
            </div>,
            session.host,
          )}
          <dialog
            ref={dialog}
            className="question-details"
            aria-label={title}
            onKeyDown={(event) => event.stopPropagation()}
          >
            <h2>{title}</h2>
            <p>Can we confirm the handover date for each of these locations?</p>
            {!hostReady ? (
              <p>
                {hostError
                  ? 'Targets unavailable. Reopen the question to retry.'
                  : 'Loading targets…'}
              </p>
            ) : authorizedIds.length > 0 ? (
              <ul className="question-details-list">
                {authorizedIds.map((id) => (
                  <li key={id} data-target-id={id}>
                    <strong>{id}</strong>
                    {membershipMap[id] && (
                      <span> — {formatMembership(membershipMap[id], groupLabels)}</span>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p>No targets yet.</p>
            )}
            <form method="dialog">
              <button>Close</button>
            </form>
          </dialog>
        </>
      )}
    </>
  );
}
