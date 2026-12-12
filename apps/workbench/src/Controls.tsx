import type { Ref } from 'react';
import type { GraphState } from 'strategl';
import { sceneLabels, type Settings, type ScenePreset } from './settings.js';

export function Controls({
  settings,
  onChange,
  onRun,
  download,
  status,
  runButton,
  ready,
  graph,
  onRevoke,
  onReopen,
}: {
  settings: Settings;
  onChange: (patch: Partial<Settings>) => void;
  runButton: Ref<HTMLButtonElement>;
  ready: boolean;
  graph: GraphState | null;
  onRevoke: () => void;
  onReopen: () => void;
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
        <dl className="pack-name">
          <dt>World pack</dt>
          <dd>Prisms</dd>
        </dl>
        {graph && (
          <div className="choices graph-actions">
            <button disabled={graph.stage === 'revoked'} onClick={onRevoke}>
              Revoke access
            </button>
            <button disabled={!ready} onClick={onReopen}>
              Reopen graph
            </button>
          </div>
        )}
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
        <button
          className="primary"
          ref={runButton}
          disabled={!ready || (graph !== null && graph.stage !== 'ready')}
          onClick={onRun}
        >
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
