import { useId, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from 'react';
import { flushSync } from 'react-dom';
import type { EdgeEnd, RenderBackendState } from 'strategl';
import type { PerfMonitor } from './perf-monitor.js';
import type { SourceState, WorkbenchSession } from './session.js';
import { ReviewControls } from './ReviewControls.js';
import { planStatus, type ForkView } from './plan-view.js';
import {
  isPlan,
  isPrecomputed,
  overlayAccessLevels,
  overlayCaches,
  overlayEditions,
  placements,
  sceneLabels,
  type Settings,
  type ScenePreset,
} from './settings.js';

function endpoint({ entityId, portId }: EdgeEnd) {
  return portId ? entityId + '.' + portId : entityId;
}

function EdgeControls({
  session,
  monitor,
  source,
}: {
  session: WorkbenchSession;
  monitor: PerfMonitor;
  source: Extract<SourceState, { kind: 'placed' }>;
}) {
  const { routes } = source;
  const reading = useSyncExternalStore(monitor.subscribe, monitor.snapshot);
  const [, setRevision] = useState(0);
  const unavailable = reading.activity === 'failed' || reading.activity === 'disposed';
  const selectedId = session.engine.highlightedEdgeId;
  const currentFrame =
    reading.frame && reading.frame.frameId > session.sceneFrameId ? reading.frame : null;
  const highlight = currentFrame?.edgeHighlight;
  const current = routes?.find((edge) => edge.id === highlight?.edgeId);
  function select(edgeId: string | null) {
    session.highlightEdge(source, edgeId);
    setRevision((value) => value + 1);
  }
  return (
    <fieldset className="edge-actions">
      <legend>Highlight edge</legend>
      <div className="choices">
        <button
          type="button"
          disabled={unavailable}
          aria-pressed={selectedId === null}
          onClick={() => select(null)}
        >
          Off
        </button>
        {routes?.map(({ id }) => (
          <button
            key={id}
            type="button"
            disabled={unavailable}
            aria-pressed={selectedId === id}
            onClick={() => select(id)}
          >
            {id}
          </button>
        ))}
      </div>
      <p role="status">
        {unavailable
          ? 'Renderer unavailable.'
          : highlight === undefined
            ? 'Waiting for a frame.'
            : current && highlight
              ? `${current.id} · ${endpoint(current.source)} → ${endpoint(current.target)} · ${highlight.status}`
              : 'Choose an edge to trace its route.'}
      </p>
    </fieldset>
  );
}

function PlanControls({
  session,
  source,
  backend,
}: {
  session: WorkbenchSession;
  backend: RenderBackendState;
  source: ForkView;
}) {
  const { plan, draft, editError, error } = source;
  const editable = plan.preset === 'mermaid-flowchart';
  // A new sheet cancels held presses, including the switch itself.
  // Restore focus only if the button kept it through the edit.
  const [restoreFocus, setRestoreFocus] = useState(false);
  const errorId = useId();
  const editor = useRef<HTMLTextAreaElement>(null);
  function apply() {
    // A withdrawn sheet replaces the editor with a read-only copy. Commit
    // that change before deciding whether the old field can regain focus.
    const accepted = flushSync(() => session.editPlan(plan));
    if (!accepted) {
      // Native focus alone can scroll just the caret into view.
      editor.current?.scrollIntoView({ block: 'nearest' });
      editor.current?.focus();
    }
  }
  return (
    <div className="plan-actions">
      {editable && (
        <label>
          Mermaid source
          <textarea
            ref={editor}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            aria-invalid={draft !== null && !!editError}
            aria-describedby={editError ? errorId : undefined}
            rows={7}
            value={draft ?? plan.text}
            onChange={(event) => session.updateDraft(event.target.value)}
          />
        </label>
      )}
      {editError && (
        <p id={errorId} role="alert">
          {editError}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {editable && <p className="draft-hint">Edits last until you leave this example or reload.</p>}
      <div key={plan.diagram.containerId}>
        <fieldset disabled={backend !== 'ready'}>
          <legend>{editable ? planStatus(source, backend) : 'Revision ' + plan.revision}</legend>
          <div className="choices">
            {editable ? (
              <button disabled={draft === null} onClick={apply}>
                Apply
              </button>
            ) : (
              <button
                autoFocus={restoreFocus}
                onClick={(event) => {
                  session.editPlan(plan);
                  setRestoreFocus(event.currentTarget.matches(':focus'));
                }}
              >
                Switch to {plan.revision === 'A' ? 'B' : 'A'}
              </button>
            )}
            <button onClick={() => session.readPlan(plan)}>Read plan</button>
          </div>
        </fieldset>
        <fieldset disabled={backend !== 'ready'}>
          <legend>Trace path</legend>
          <div className="choices plan-choices">
            {([0, 1] as const).map((index) => (
              <button
                key={index}
                aria-pressed={source.branch === index}
                onClick={() => session.tracePlan(plan, index)}
              >
                {plan.branches[index].exit}
                {editable && ' → ' + plan.branches[index].step}
              </button>
            ))}
            <button
              aria-pressed={source.branch === null}
              onClick={() => session.tracePlan(plan, null)}
            >
              Clear
            </button>
          </div>
        </fieldset>
        <fieldset disabled={backend !== 'ready'}>
          <legend>Go to step</legend>
          <div className="choices plan-choices">
            {plan.diagram.steps.map(({ id, text }) => (
              <button key={id} onClick={() => session.readPlan(plan, id)}>
                {text}
                {editable && ' · ' + id}
              </button>
            ))}
          </div>
        </fieldset>
      </div>
    </div>
  );
}

export function Controls({
  settings,
  session,
  monitor,
  onChange,
  onRun,
  download,
  status,
  runButton,
  backend,
  available = true,
  mapLoading = false,
  mapActions,
  placementActions,
  questionTools,
  source,
  onRevoke,
  onReopen,
}: {
  settings: Settings;
  session: WorkbenchSession | null;
  monitor: PerfMonitor;
  onChange: (patch: Partial<Settings>) => void;
  runButton: Ref<HTMLButtonElement>;
  backend: RenderBackendState;
  available?: boolean;
  mapLoading?: boolean;
  mapActions?: ReactNode;
  placementActions?: ReactNode;
  questionTools?: Ref<HTMLDivElement>;
  source: SourceState;
  onRevoke: () => void;
  onReopen: () => void;
  onRun: () => void;
  download: string | null;
  status: string | null;
}) {
  const statusId = useId();
  const isGraph = source?.kind === 'graph';
  const graph = isGraph ? source.state : null;
  const question = source?.kind === 'precomputed' ? source.question : undefined;
  const color = settings.mono ? 'Monochrome' : settings.night ? 'Dark' : 'Light';
  const failed = backend === 'failed' || backend === 'disposed';
  const saved = source?.kind === 'restore-failed' ? source.saved : null;
  const recoveryText =
    saved && 'draft' in saved && saved.plan.preset === 'mermaid-flowchart'
      ? (saved.draft ?? saved.plan.text)
      : source?.kind === 'unavailable' && 'text' in source
        ? source.text
        : null;
  const preparing =
    backend === 'ready' &&
    (mapLoading ||
      (isGraph && !graph) ||
      graph?.stage === 'loading' ||
      graph?.stage === 'overview');
  const canRun =
    backend === 'ready' && available && !preparing && (!graph || graph.stage === 'ready');
  return (
    <div className="controls">
      <section>
        <h2>Scene</h2>
        <label>
          Scene preset
          <select
            disabled={failed}
            value={settings.scene}
            onChange={(e) => onChange({ scene: e.target.value as ScenePreset })}
          >
            {Object.entries(sceneLabels).map(([scene, label]) => (
              <option value={scene} key={scene}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {settings.scene === 'placement-modes' && (
          <fieldset disabled={failed}>
            <legend>Placement</legend>
            <div className="choices">
              {placements.map((placement) => (
                <button
                  key={placement}
                  type="button"
                  aria-pressed={settings.placement === placement}
                  onClick={() => onChange({ placement })}
                >
                  {placement.charAt(0).toUpperCase() + placement.slice(1)}
                </button>
              ))}
            </div>
          </fieldset>
        )}
        {(settings.scene.startsWith('labels-') ||
          isPrecomputed(settings.scene) ||
          settings.scene === 'placement') && (
          <label className="label-toggle">
            <input
              type="checkbox"
              disabled={failed}
              checked={settings.labels}
              onChange={(e) => onChange({ labels: e.target.checked })}
            />
            Labels
          </label>
        )}
        {settings.scene === 'overlay-regions' && (
          <>
            <fieldset disabled={failed}>
              <legend>Edition</legend>
              <div className="choices">
                {overlayEditions.map((edition) => (
                  <button
                    key={edition}
                    type="button"
                    aria-pressed={settings.edition === edition}
                    onClick={() => onChange({ edition })}
                  >
                    {edition.toUpperCase()}
                  </button>
                ))}
              </div>
            </fieldset>
            <fieldset disabled={failed}>
              <legend>Access</legend>
              <div className="choices">
                {overlayAccessLevels.map((access) => (
                  <button
                    key={access}
                    type="button"
                    aria-pressed={
                      source?.kind === 'precomputed' &&
                      source.state !== 'revoked' &&
                      settings.access === access
                    }
                    onClick={() => {
                      if (
                        source?.kind === 'precomputed' &&
                        source.state === 'revoked' &&
                        settings.access === access
                      ) {
                        onReopen();
                      } else {
                        onChange({ access });
                      }
                    }}
                  >
                    {access === 'all' ? 'All' : 'Restricted'}
                  </button>
                ))}
              </div>
            </fieldset>
            <div className="choices graph-actions">
              <button
                type="button"
                disabled={failed || (source?.kind === 'precomputed' && source.state === 'revoked')}
                onClick={onRevoke}
              >
                Revoke access
              </button>
              <button type="button" disabled={backend !== 'ready'} onClick={onReopen}>
                Restore access
              </button>
            </div>
            <fieldset disabled={failed}>
              <legend>Cache</legend>
              <div className="choices">
                {overlayCaches.map((cache) => (
                  <button
                    key={cache}
                    type="button"
                    aria-pressed={settings.cache === cache}
                    onClick={() => onChange({ cache })}
                  >
                    {cache === 'default' ? 'Default' : 'Tight'}
                  </button>
                ))}
              </div>
            </fieldset>
          </>
        )}
        {placementActions}
        {isPlan(settings.scene) &&
          (session && source?.kind === 'diagram' && !failed ? (
            'trace' in source ? (
              <ReviewControls session={session} source={source} disabled={backend !== 'ready'} />
            ) : (
              <PlanControls session={session} source={source} backend={backend} />
            )
          ) : recoveryText !== null ? (
            <div className="plan-actions">
              {!saved && (
                <p role="alert">
                  {failed
                    ? 'Rendering failed. Copy the source before reloading.'
                    : 'Diagram unavailable.'}
                </p>
              )}
              <label>
                Mermaid source
                <textarea rows={7} readOnly value={recoveryText} />
              </label>
            </div>
          ) : (
            <p role="status">Diagram unavailable.</p>
          ))}
        {session && source?.kind === 'placed' && source.routes && (
          <EdgeControls session={session} monitor={monitor} source={source} />
        )}
        {question && <div ref={questionTools} />}
        <dl className="pack-name">
          <dt>World pack</dt>
          <dd>Prisms</dd>
        </dl>
        {mapActions}
        {isGraph && (
          <div className="choices graph-actions">
            <button disabled={failed || graph?.stage === 'revoked'} onClick={onRevoke}>
              Revoke access
            </button>
            <button disabled={backend !== 'ready'} onClick={onReopen}>
              Reopen graph
            </button>
          </div>
        )}
      </section>
      <section>
        <h2>Viewport</h2>
        <fieldset disabled={failed || isPlan(settings.scene)}>
          <legend>Projection</legend>
          <div className="choices">
            {(['isometric', 'plan'] as const).map((mode) => (
              <button
                key={mode}
                aria-pressed={settings.mode === mode}
                onClick={() => onChange({ mode })}
              >
                {mode === 'isometric' ? 'Isometric' : 'Plan'}
              </button>
            ))}
          </div>
        </fieldset>
        <fieldset disabled={failed}>
          <legend>Color</legend>
          <div className="choices">
            {(['Dark', 'Light', 'Monochrome'] as const).map((option) => (
              <button
                key={option}
                aria-pressed={color === option}
                onClick={() =>
                  onChange(
                    option === 'Monochrome'
                      ? { mono: true }
                      : { mono: false, night: option === 'Dark' },
                  )
                }
              >
                {option}
              </button>
            ))}
          </div>
        </fieldset>
        <label>
          Reduced motion
          <select
            disabled={failed}
            value={settings.motion}
            onChange={(e) => onChange({ motion: e.target.value as Settings['motion'] })}
          >
            <option value="system">System preference</option>
            <option value="reduce">Reduce</option>
            <option value="allow">Allow motion</option>
          </select>
        </label>
      </section>
      <section>
        <h2>Benchmark</h2>
        <p>Measure warm initialization and five camera trajectories on Prisms 10k.</p>
        {/* Keep the return target focusable while the previous graph opens again. */}
        <button
          className="primary"
          ref={runButton}
          disabled={!canRun && !preparing}
          aria-disabled={preparing || undefined}
          aria-describedby={status ? statusId : undefined}
          onClick={canRun ? onRun : undefined}
        >
          Run benchmark
        </button>
        {status && (
          <p id={statusId} role="status">
            {status}
          </p>
        )}
        {download && (
          <a download="strategl-benchmark.json" href={download}>
            Download report
          </a>
        )}
      </section>
    </div>
  );
}
