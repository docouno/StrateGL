import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import type { ScreenPoint } from 'strategl';
import {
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

function linkAbort(visitSignal: AbortSignal, controller: AbortController): () => void {
  if (visitSignal.aborted) {
    controller.abort();
    return () => {};
  }
  const onAbort = () => controller.abort();
  visitSignal.addEventListener('abort', onAbort, { once: true });
  return () => visitSignal.removeEventListener('abort', onAbort);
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
  lines,
  setLines,
}: ViewProps) {
  const [{ question, warning }, setRecord] = useState(() => store.read());
  const { enabled, source, fixedTargets, countMode, column, placement, orientation, size, action } =
    question;
  const [message, setMessage] = useState('');
  const [available, setAvailable] = useState<Availability>({ ready: false, add: null, mode: null });
  const [hostMeta, setHostMeta] = useState<HostMeta | null>(null);
  const [hostGroups, setHostGroups] = useState<Partial<Record<OverlayGroupId, HostGroupData>>>({});
  const [hostFixedIndex, setHostFixedIndex] = useState<HostFixedIndex | null>(null);
  const [fixedRetry, setFixedRetry] = useState(0);
  const [hostErrors, setHostErrors] = useState<HostErrors>({});
  const [focusedMatchId, setFocusedMatchId] = useState<string | null>(null);
  const [selectedMatchId, setSelectedMatchId] = useState<string>('');
  const [activeRegionId, setActiveRegionId] = useState<string | null>(null);

  const layer = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const mounted = useRef(false);
  const pointers = useRef<PointerObserver | null>(null);
  const commands = useRef<ReturnType<typeof connectQuestion> | null>(null);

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
      setRecord(store.save({ ...before, ...patch }));
      return true;
    },
    [session, store, visit],
  );

  // Scrub revoked fixedTargets on every visit whenever any fixedTargets exist or fixed mode is active,
  // even when the question toggle is off and source is a group.
  const needsFixedIndex = source.kind === 'fixed' || fixedTargets.length > 0;
  useEffect(() => {
    if (!needsFixedIndex || hostFixedIndex !== null) {
      return;
    }
    const controller = new AbortController();
    const unlink = linkAbort(visit.signal, controller);
    void visit.hostClient.loadFixedIndex(controller.signal).then(
      (index) => {
        if (
          controller.signal.aborted ||
          visit.signal.aborted ||
          visit.hostEpoch !== session.hostEpoch ||
          !visit.ownsScene()
        ) {
          return;
        }
        const scrubbed = store.scrubFixedTargets((id) => Object.hasOwn(index.entries, id));
        setHostFixedIndex(index);
        setRecord(scrubbed);
        setHostErrors((prev) => (prev.fixed !== undefined ? { ...prev, fixed: undefined } : prev));
      },
      () => {
        if (
          controller.signal.aborted ||
          visit.signal.aborted ||
          visit.hostEpoch !== session.hostEpoch ||
          !visit.ownsScene()
        ) {
          return;
        }
        setHostErrors((prev) => ({ ...prev, fixed: 'Target data unavailable.' }));
      },
    );
    return () => {
      unlink();
      controller.abort();
    };
  }, [fixedRetry, hostFixedIndex, needsFixedIndex, session, store, visit]);

  // Load host metadata when the question is enabled for this visit.
  useEffect(() => {
    if (!enabled || hostMeta !== null) {
      return;
    }
    const controller = new AbortController();
    const unlink = linkAbort(visit.signal, controller);
    void visit.hostClient.loadMeta(controller.signal).then(
      (meta) => {
        if (
          controller.signal.aborted ||
          visit.signal.aborted ||
          visit.hostEpoch !== session.hostEpoch ||
          !visit.ownsScene()
        ) {
          return;
        }
        setHostMeta(meta);
        setHostErrors((prev) => (prev.meta !== undefined ? { ...prev, meta: undefined } : prev));
      },
      () => {
        if (
          controller.signal.aborted ||
          visit.signal.aborted ||
          visit.hostEpoch !== session.hostEpoch ||
          !visit.ownsScene()
        ) {
          return;
        }
        setHostErrors((prev) => ({ ...prev, meta: 'Target metadata unavailable.' }));
      },
    );
    return () => {
      unlink();
      controller.abort();
    };
  }, [enabled, hostMeta, session, visit]);

  // Load the active host group when enabled in group mode.
  const activeGroupId = enabled && source.kind === 'group' ? source.groupId : null;
  const loadedGroup = activeGroupId ? (hostGroups[activeGroupId] ?? null) : null;
  useEffect(() => {
    if (!activeGroupId || loadedGroup !== null) {
      return;
    }
    const controller = new AbortController();
    const unlink = linkAbort(visit.signal, controller);
    void visit.hostClient.loadGroup(activeGroupId, controller.signal).then(
      (groupData) => {
        if (
          controller.signal.aborted ||
          visit.signal.aborted ||
          visit.hostEpoch !== session.hostEpoch ||
          !visit.ownsScene()
        ) {
          return;
        }
        setHostGroups((prev) => ({ ...prev, [activeGroupId]: groupData }));
        setHostErrors((prev) =>
          prev.group?.groupId === activeGroupId ? { ...prev, group: undefined } : prev,
        );
      },
      () => {
        if (
          controller.signal.aborted ||
          visit.signal.aborted ||
          visit.hostEpoch !== session.hostEpoch ||
          !visit.ownsScene()
        ) {
          return;
        }
        setHostErrors((prev) => ({
          ...prev,
          group: { groupId: activeGroupId, message: 'Group targets unavailable.' },
        }));
      },
    );
    return () => {
      unlink();
      controller.abort();
    };
  }, [activeGroupId, loadedGroup, session, visit]);

  const activeGroupError =
    activeGroupId !== null && loadedGroup === null && hostErrors.group?.groupId === activeGroupId
      ? hostErrors.group.message
      : undefined;
  const hostError =
    (enabled ? (hostErrors.meta ?? activeGroupError) : undefined) ??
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
  const hostReady =
    enabled &&
    hostMeta !== null &&
    (source.kind === 'group' ? loadedGroup !== null : hostFixedIndex !== null);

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
      return resolveContainerCounts(loadedGroup!.regionCounts, countMode);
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
  }, [authorizedIds, countMode, hostFixedIndex, hostMeta, hostReady, loadedGroup, source.kind]);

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
  ]);

  // The status bar can reduce the scrollable height of an open drawer.
  useLayoutEffect(() => {
    const active = document.activeElement;
    if ((message || warning || hostError) && active && tools?.contains(active)) {
      active.scrollIntoView({ block: 'nearest' });
    }
  }, [hostError, message, warning, tools]);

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
    if (!activeRegionId || source.kind !== 'group') {
      return authorizedIds;
    }
    return authorizedIds.filter((id) => membershipMap[id]?.containerId === activeRegionId);
  }, [activeRegionId, authorizedIds, membershipMap, source.kind]);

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
    ? 'Loading targets…'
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
            if (nextEnabled) {
              const retryFixed =
                needsFixedIndex && hostFixedIndex === null && hostErrors.fixed !== undefined;
              if (retryFixed) {
                setFixedRetry((n) => n + 1);
              }
              setHostErrors((prev) =>
                prev.meta !== undefined || prev.group !== undefined || retryFixed
                  ? {
                      meta: hostMeta === null ? undefined : prev.meta,
                      fixed: retryFixed ? undefined : prev.fixed,
                      group:
                        source.kind === 'group' && !hostGroups[source.groupId]
                          ? undefined
                          : prev.group,
                    }
                  : prev,
              );
            }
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
                if (nextSource.kind === 'fixed') {
                  if (hostFixedIndex === null && hostErrors.fixed !== undefined) {
                    setFixedRetry((n) => n + 1);
                    setHostErrors((prev) =>
                      prev.fixed !== undefined ? { ...prev, fixed: undefined } : prev,
                    );
                  }
                } else if (!hostGroups[nextSource.groupId]) {
                  setHostErrors((prev) =>
                    prev.group?.groupId === nextSource.groupId
                      ? { ...prev, group: undefined }
                      : prev,
                  );
                }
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
                    change({ fixedTargets: [] });
                  }}
                >
                  Clear
                </button>
              )}
            </div>
            {source.kind === 'group' && hostReady && hostMeta && (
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
                  {authorizedIds.map((id) => (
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
              <p>Loading targets…</p>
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
              <p>Loading targets…</p>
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
