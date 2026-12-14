import { useState, useSyncExternalStore, type Ref } from 'react';
import type { EdgeEnd } from 'strategl';
import type { PerfMonitor } from './perf-monitor.js';
import type { WorkbenchSession } from './session.js';
import { sceneLabels, type Settings, type ScenePreset } from './settings.js';

function endpoint({ entityId, portId }: EdgeEnd) {
  return portId ? entityId + '.' + portId : entityId;
}

function EdgeControls({ session, monitor }: { session: WorkbenchSession; monitor: PerfMonitor }) {
  const reading = useSyncExternalStore(monitor.subscribe, monitor.snapshot);
  const [, setRevision] = useState(0);
  const unavailable = reading.activity === 'failed' || reading.activity === 'disposed';
  const selectedId = session.engine.highlightedEdgeId;
  const currentFrame =
    reading.frame && reading.frame.frameId > session.sceneFrameId ? reading.frame : null;
  const highlight = currentFrame?.edgeHighlight;
  const edges = session.scene.edges;
  const current = edges.find((edge) => edge.id === highlight?.edgeId);
  function select(edgeId: string | null) {
    session.engine.setEdgeHighlight(edgeId);
    setRevision((value) => value + 1);
  }
  return (
    <fieldset>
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
        {edges.map(({ id }) => (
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

export function Controls({
  settings,
  session,
  monitor,
  onChange,
  onRun,
  download,
  status,
  runButton,
  ready,
}: {
  settings: Settings;
  session: WorkbenchSession | null;
  monitor: PerfMonitor;
  onChange: (patch: Partial<Settings>) => void;
  runButton: Ref<HTMLButtonElement>;
  ready: boolean;
  onRun: () => void;
  download: string | null;
  status: string | null;
}) {
  const color = settings.mono ? 'Monochrome' : settings.night ? 'Dark' : 'Light';
  return (
    <div className="controls">
      <section>
        <h2>Scene</h2>
        <label>
          Scene preset
          <select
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
        {session?.routing && <EdgeControls session={session} monitor={monitor} />}
        <dl className="pack-name">
          <dt>World pack</dt>
          <dd>Prisms</dd>
        </dl>
      </section>
      <section>
        <h2>Viewport</h2>
        <fieldset>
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
        <fieldset>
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
        <button className="primary" ref={runButton} disabled={!ready} onClick={onRun}>
          Run benchmark
        </button>
        {status && <p role="status">{status}</p>}
        {download && (
          <a download="strategl-benchmark.json" href={download}>
            Download report
          </a>
        )}
      </section>
    </div>
  );
}
