import { useLayoutEffect, useRef } from 'react';
import type { AssemblyRole, Engine, EngineInteraction, SpecimenPreview, ViewMode } from 'strategl';
import { observePreviews } from './observations.js';
import { specimenTargets, type SpecimenSource } from './scenes.js';
import type { Settings } from './settings.js';
import './assets.css';

interface AssetsProps {
  engine: Engine;
  scene: SpecimenSource | null;
  surface: HTMLElement;
  settings: Settings;
  onChange: (patch: Partial<Settings>) => void;
  onFocusEntity: (entityId: string) => void;
}

const projections: Record<Settings['preview'], readonly ViewMode[]> = {
  iso: ['isometric'],
  plan: ['plan'],
  both: ['isometric', 'plan'],
};

const roles: Record<AssemblyRole, string> = {
  node: 'Node',
  landmark: 'Landmark',
  landmarkFallback: 'Landmark fallback',
};

function title(id: string): string {
  return id.charAt(0).toUpperCase() + id.slice(1).replaceAll('-', ' ');
}

function canPreview(engine: Engine, installation: EngineInteraction['installation']) {
  // A map can cancel reads while React unmounts this strip. Revocation
  // already removed its previews and there may be no active scene yet.
  if (engine.interaction.installation !== installation) {
    return false;
  }
  const { state, pyramid } = engine.getStats();
  return state !== 'disposed' && state !== 'failed' && (!pyramid || pyramid.state === 'ready');
}

export function Assets({ engine, scene, surface, settings, onChange, onFocusEntity }: AssetsProps) {
  const list = useRef<HTMLDivElement>(null);
  const elements = useRef(new Map<string, HTMLSpanElement>());
  const catalog = engine.specimens;
  const installation = engine.interaction.installation;
  const targets = scene && specimenTargets(scene);
  const absent =
    settings.scene === 'precomputed'
      ? 'Use Map ID in Controls'
      : 'No matching instance in this scene';
  const { preview, previewTheme, lit, debug } = settings;
  const modes = projections[preview];

  useLayoutEffect(
    () => () => {
      if (canPreview(engine, installation)) {
        engine.setPreviews([]);
      }
      observePreviews([]);
    },
    [engine, installation],
  );

  useLayoutEffect(() => {
    const scrollport = list.current!;
    const windows = elements.current;
    let previous: string | undefined;
    function measure() {
      const area = surface.getBoundingClientRect();
      const scroll = scrollport.getBoundingClientRect();
      const views: SpecimenPreview[] = [];
      for (const { id } of catalog) {
        for (const mode of modes) {
          const key = id + ':' + mode;
          const rect = windows.get(key)!.getBoundingClientRect();
          const left = Math.max(rect.left, scroll.left, area.left);
          const right = Math.min(rect.right, scroll.right, area.right);
          const top = Math.max(rect.top, scroll.top, area.top);
          const bottom = Math.min(rect.bottom, scroll.bottom, area.bottom);
          if (left >= right || top >= bottom) {
            continue;
          }
          views.push({
            key,
            specimenId: id,
            mode,
            lit,
            debug,
            ...(previewTheme === 'inherit' ? {} : { theme: previewTheme }),
            rectCss: {
              x: rect.left - area.left,
              y: rect.top - area.top,
              width: rect.width,
              height: rect.height,
            },
            clipCss: {
              x: left - area.left,
              y: top - area.top,
              width: right - left,
              height: bottom - top,
            },
          });
        }
      }
      const signature = JSON.stringify(views);
      if (signature !== previous && canPreview(engine, installation)) {
        engine.setPreviews(views);
        observePreviews(views);
        previous = signature;
      }
    }

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(surface);
    observer.observe(scrollport);
    // Font and text-size changes can move a window even when the drawer keeps its size.
    for (const card of scrollport.children) {
      observer.observe(card);
    }
    scrollport.addEventListener('scroll', measure, { passive: true });
    return () => {
      observer.disconnect();
      scrollport.removeEventListener('scroll', measure);
    };
  }, [engine, installation, scene, surface, catalog, modes, previewTheme, lit, debug]);

  return (
    <section className="specimens" aria-label="Asset specimens">
      <div className="specimen-options">
        <label>
          Projection
          <select
            aria-label="Preview projection"
            value={preview}
            onChange={(event) =>
              onChange({ preview: event.currentTarget.value as Settings['preview'] })
            }
          >
            <option value="iso">Isometric</option>
            <option value="plan">Plan</option>
            <option value="both">Side-by-side</option>
          </select>
        </label>
        <label>
          Theme
          <select
            aria-label="Preview theme"
            value={previewTheme}
            onChange={(event) =>
              onChange({ previewTheme: event.currentTarget.value as Settings['previewTheme'] })
            }
          >
            <option value="inherit">Scene</option>
            <option value="dark">Dark</option>
            <option value="light">Light</option>
          </select>
        </label>
        <label>
          Lighting
          <select
            aria-label="Preview lighting"
            value={lit ? 'emissive' : 'lit'}
            onChange={(event) => onChange({ lit: event.currentTarget.value === 'emissive' })}
          >
            <option value="lit">Lit</option>
            <option value="emissive">Emissive</option>
          </select>
        </label>
        <div className="specimen-debug" role="group" aria-label="Debug overlays">
          {(['footprint', 'ports', 'origin'] as const).map((flag) => (
            <label key={flag}>
              <input
                type="checkbox"
                checked={debug[flag]}
                onChange={(event) =>
                  onChange({ debug: { ...debug, [flag]: event.currentTarget.checked } })
                }
              />
              {title(flag)}
            </label>
          ))}
        </div>
      </div>
      <div
        className="specimen-list"
        ref={list}
        role="region"
        aria-label="Specimen catalog"
        tabIndex={0}
      >
        {catalog.map((item) => {
          const target = targets?.get(item.id);
          const footprint = item.footprint.join(' × ');
          const stage = title(item.stage);
          const name = [item.assembly, item.variant, stage, footprint].join(' · ');
          return (
            <article
              key={item.id}
              aria-label={name}
              data-specimen={item.id}
              data-assembly={item.assembly}
              data-variant={item.variant}
              data-stage={item.stage}
              data-footprint={item.footprint.join('x')}
            >
              <button
                type="button"
                className="specimen-card"
                disabled={target === undefined}
                aria-label={'Focus ' + name + ' in scene'}
                aria-description={target === undefined ? absent : undefined}
                onClick={() => target !== undefined && onFocusEntity(target)}
              >
                <span className="specimen-heading">
                  <strong>{stage}</strong>
                  <span>{footprint}</span>
                </span>
                <span className="specimen-identity">
                  <span>
                    {item.assembly} / {item.variant}
                  </span>
                  <span>{item.roles.map((role) => roles[role]).join(', ')}</span>
                </span>
                <span className="specimen-views">
                  {modes.map((mode) => {
                    const key = item.id + ':' + mode;
                    return (
                      <span key={key} className="specimen-view">
                        <span className="specimen-caption">{title(mode)}</span>
                        <span
                          data-preview-mode={mode}
                          ref={(element) => {
                            if (element) {
                              elements.current.set(key, element);
                            } else {
                              elements.current.delete(key);
                            }
                          }}
                        />
                      </span>
                    );
                  })}
                </span>
                <span className="specimen-action">
                  {target === undefined ? absent : 'Focus in scene ↗'}
                </span>
              </button>
            </article>
          );
        })}
      </div>
    </section>
  );
}
