import type { Ref } from 'react';
import type { Settings, ScenePreset } from './settings.js';

export function Controls({
  settings,
  onChange,
  onRun,
  download,
  status,
  runButton,
  ready,
}: {
  settings: Settings;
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
            <option value="prisms-100">Prisms 100</option>
            <option value="prisms-10k">Prisms 10k</option>
            <option value="multi-footprint">Multi-footprint · 1×1 / 3×1 / 3×2</option>
            <option value="nested-graph">Nested graph</option>
            <option value="spatial-summaries">Spatial summaries</option>
            <option value="far-coords">Far coordinates · ±1e6</option>
          </select>
        </label>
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
