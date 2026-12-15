import { useId, type Ref } from 'react';
import type { GraphState, RenderBackendState } from 'strategl';
import { sceneLabels, type Settings, type ScenePreset } from './settings.js';

export function Controls({
  settings,
  onChange,
  onRun,
  download,
  status,
  runButton,
  backend,
  available = true,
  mapLoading = false,
  isGraph,
  graph,
  onRevoke,
  onReopen,
}: {
  settings: Settings;
  onChange: (patch: Partial<Settings>) => void;
  runButton: Ref<HTMLButtonElement>;
  backend: RenderBackendState;
  available?: boolean;
  mapLoading?: boolean;
  isGraph?: boolean;
  graph: GraphState | null;
  onRevoke: () => void;
  onReopen: () => void;
  onRun: () => void;
  download: string | null;
  status: string | null;
}) {
  const statusId = useId();
  const color = settings.mono ? 'Monochrome' : settings.night ? 'Dark' : 'Light';
  const failed = backend === 'failed';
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
        {settings.scene.startsWith('labels-') && (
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
        <dl className="pack-name">
          <dt>World pack</dt>
          <dd>Prisms</dd>
        </dl>
        {(graph || isGraph) && (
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
        <fieldset disabled={failed}>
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
