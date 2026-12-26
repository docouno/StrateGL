import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ScreenPoint } from 'strategl';
import { observePointers, type PointerObserver } from '../pointers.js';
import type { QuestionVisit, WorkbenchSession } from '../session.js';
import { connectQuestion, type Availability } from './interaction.js';
import type { Question, QuestionStore } from './state.js';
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

const documentation = 'https://github.com/docouno/StrateGL/blob/main/docs/workbench.md';
const title = 'Check deadlines';

export function MapQuestion({ visit, ...props }: Props & { visit: QuestionVisit | undefined }) {
  // An attempted scene change withdraws commands before it can be rejected.
  // Remember only the visit number so its lines can return on rollback.
  const [linesFor, setLinesFor] = useState<number | null>(null);
  return visit ? (
    <QuestionView
      {...props}
      key={visit.id}
      visit={visit}
      lines={linesFor === visit.id}
      setLines={(show) => setLinesFor(show ? visit.id : null)}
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
  const [{ question, warning }, setRecord] = useState(() => store.read(visit.anchors.has));
  const { enabled, targets, column, placement, orientation, size, action } = question;
  const [message, setMessage] = useState('');
  const [available, setAvailable] = useState<Availability>({ ready: false, add: null, mode: null });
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
        store.read(visit.anchors.has).question !== before ||
        (!before.enabled && !patch.enabled)
      ) {
        return false;
      }
      setRecord(store.save({ ...before, ...patch }));
      return true;
    },
    [session, store, visit],
  );

  // Scope pointer arbitration to this Shared corridors visit so other
  // Workbench presets carry no global window click/pointer listeners.
  useLayoutEffect(() => {
    const observer = observePointers();
    pointers.current = observer;
    return () => {
      pointers.current = null;
      observer.dispose();
    };
  }, [visit]);

  useLayoutEffect(() => {
    const connection = enabled
      ? connectQuestion(
          session,
          visit,
          layer.current!,
          pointers.current!,
          { read: () => store.read(visit.anchors.has).question, save },
          revealMap,
          setAvailable,
          setMessage,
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
    const run = () => commands.current?.display(question, lines, drawer === 'assets');
    if (onLayout) {
      onLayout(run);
    } else {
      run();
    }
  }, [
    question,
    lines,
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

  // The status bar can reduce the scrollable height of an open drawer.
  useLayoutEffect(() => {
    const active = document.activeElement;
    if ((message || warning) && active && tools?.contains(active)) {
      active.scrollIntoView({ block: 'nearest' });
    }
  }, [message, warning, tools]);

  function change(patch: Partial<Question>) {
    const before = store.read(visit.anchors.has).question;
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

  const card = size === 'card';
  const content = (
    <>
      <span className="question-symbol" aria-hidden="true">
        ?
      </span>
      {card && (
        <span>
          <strong>{title}</strong>
          <small>
            {targets.length} {targets.length === 1 ? 'target' : 'targets'} ·{' '}
            {action === 'external' ? 'Open docs ↗' : 'Details'}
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
            setLines(false);
            change({ enabled: event.target.checked });
          }}
        />
        Show question
      </label>
      {enabled && (
        <>
          <fieldset>
            <legend>Targets · {targets.length}</legend>
            <div className="choices">
              <button
                key={available.add}
                disabled={!available.add}
                onClick={() => commands.current?.add(available.add)}
              >
                + {available.add ?? 'Selected'}
              </button>
              <button
                disabled={!available.ready}
                aria-pressed={available.mode === 'box'}
                onClick={() => commands.current?.arm('box')}
              >
                Box select
              </button>
              <button disabled={!targets.length} onClick={() => change({ targets: [] })}>
                Clear
              </button>
            </div>
            {targets.length > 0 ? (
              <div className="question-targets">
                {targets.map((id) => (
                  <button
                    key={id}
                    disabled={!available.ready}
                    aria-label={'Focus ' + id}
                    onClick={() => commands.current?.focus(id)}
                  >
                    {id} ↗
                  </button>
                ))}
              </div>
            ) : (
              <p>Select a node, then press +. A box replaces the target list.</p>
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
                aria-pressed={!column && placement.kind === 'auto'}
                onClick={() => change({ placement: { kind: 'auto' }, column: false })}
              >
                Auto
              </button>
              <button
                aria-pressed={available.mode === 'place'}
                disabled={!available.ready || column}
                onClick={() => commands.current?.arm('place')}
              >
                Place
              </button>
              <button
                disabled={!available.ready || column}
                onClick={() => commands.current?.center()}
              >
                Center
              </button>
              <button data-active={column || undefined} onClick={() => change({ column: !column })}>
                {column ? 'Return' : 'Column'}
              </button>
            </div>
          </fieldset>
          <div className="question-style">
            <fieldset>
              <legend>Orientation</legend>
              <div className="choices">
                <button
                  aria-pressed={orientation === 'upright'}
                  onClick={() => change({ orientation: 'upright' })}
                >
                  Upright
                </button>
                <button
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
                <button aria-pressed={!card} onClick={() => change({ size: 'icon' })}>
                  Icon
                </button>
                <button aria-pressed={card} onClick={() => change({ size: 'card' })}>
                  Card
                </button>
              </div>
            </fieldset>
          </div>
          <fieldset>
            <legend>Action</legend>
            <div className="choices">
              <button
                aria-pressed={action === 'details'}
                onClick={() => change({ action: 'details' })}
              >
                Details
              </button>
              <button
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
      {(enabled || (tools && warning)) && (footer ? createPortal(status, footer) : status)}
      {enabled && (
        <>
          {createPortal(
            <div className="question-layer" ref={layer}>
              <svg aria-hidden="true" className="question-lines" preserveAspectRatio="none" />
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
            <p>{targets.length ? targets.join(', ') : 'No targets yet.'}</p>
            <form method="dialog">
              <button>Close</button>
            </form>
          </dialog>
        </>
      )}
    </>
  );
}
