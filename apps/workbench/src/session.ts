import { mount, type RenderBackendState } from 'strategl';
import { observeFrame, observeScene } from './observations.js';
import { fitScene, preparePreset } from './scenes.js';
import type { Settings } from './settings.js';
import type { PerfMonitor } from './perf-monitor.js';

function reducedMotion({ motion }: Settings) {
  return motion === 'system' ? 'system' : motion === 'reduce';
}

export function openSession(
  host: HTMLElement,
  initial: Settings,
  hud: PerfMonitor,
  onState: (state: RenderBackendState) => void,
) {
  let prepared = preparePreset(initial.scene);
  function sceneOptions({ labels }: Settings) {
    return !labels && prepared.options.labels
      ? { ...prepared.options, labels: [] }
      : prepared.options;
  }
  let frameListener: ((time: number) => void) | null = null;
  let stateListener: ((state: RenderBackendState) => void) | null = null;
  let active = true;
  const engine = mount(host, {
    scene: prepared.snapshot,
    ...sceneOptions(initial),
    ...(window.__observeWorkbench && {
      interaction: {
        onSelectionChange(event) {
          window.__observeWorkbench?.({ type: 'selection', event });
        },
      },
    }),
    theme: initial.night ? 'dark' : 'light',
    monochrome: initial.mono,
    viewMode: initial.mode,
    reducedMotion: reducedMotion(initial),
    onFrame() {
      const submittedAt = performance.now();
      if (active) {
        observeFrame(engine, submittedAt);
        frameListener?.(submittedAt);
        hud.frame(prepared.options.lod?.maxInstances ?? null);
      }
    },
    onStateChange(state) {
      if (active) {
        window.__observeWorkbench?.({ type: 'state', state });
        stateListener?.(state);
        hud.state(state);
        onState(state);
      }
    },
  });
  const canvas = host.querySelector('canvas')!;
  const surface = canvas.parentElement!;

  function resetView({ mode, scene }: Settings) {
    if (scene === 'labels-sparse' || scene === 'labels-dense') {
      engine.flyTo({ centerU: 16, centerV: 8, zoom: mode === 'plan' ? 24 : 48 }, 0);
      return;
    }
    if (scene !== 'lod-regions' && scene !== 'labels-regions') {
      fitScene(engine, prepared.snapshot);
      return;
    }
    // Begin with two summaries, before either neighbor has earned priority.
    const { u, v, spanU, spanV } = prepared.snapshot.fragments[0]!;
    const zoom = mode === 'plan' ? 2 : 4 / Math.sqrt(1.25);
    engine.flyTo({ centerU: u + spanU / 2, centerV: v + spanV / 2, zoom }, 0);
  }

  window.__observeWorkbench?.({ type: 'mount', readStats: () => engine.getStats() });
  hud.attach(engine, host);
  onState(engine.getStats().state);
  observeScene(initial.scene, prepared);
  resetView(initial);
  let applied = initial;
  return {
    engine,
    canvas,
    surface,
    get scene() {
      return prepared.placed;
    },
    apply(settings: Settings, action: 'change' | 'navigate' | 'restore' = 'change') {
      const restoreScene = action === 'restore';
      const changed = applied.scene !== settings.scene;
      if (changed) {
        prepared = preparePreset(settings.scene);
        // Presets have independent ID spaces, even when they reuse an ID.
        engine.interaction.clearSelection();
        engine.interaction.setFocus(null);
        engine.interaction.setHover(null);
      }
      if (changed || restoreScene) {
        engine.setScene(prepared.snapshot, sceneOptions(settings));
        observeScene(settings.scene, prepared);
      } else if (applied.labels !== settings.labels && prepared.options.labels) {
        engine.setLabels(settings.labels ? prepared.options.labels : []);
      }
      if (applied.mode !== settings.mode || restoreScene) {
        engine.setViewMode(settings.mode);
      }
      if (applied.night !== settings.night || applied.mono !== settings.mono || restoreScene) {
        engine.setTheme(settings.night ? 'dark' : 'light', settings.mono);
      }
      if (applied.motion !== settings.motion || restoreScene) {
        engine.setReducedMotion(reducedMotion(settings));
      }
      if (changed || action !== 'change') {
        resetView(settings);
      }
      applied = settings;
    },
    subscribeFrame(listener: (time: number) => void) {
      frameListener = listener;
      return () => {
        frameListener = null;
      };
    },
    subscribeState(listener: (state: RenderBackendState) => void) {
      stateListener = listener;
      return () => {
        stateListener = null;
      };
    },
    dispose() {
      active = false;
      frameListener = null;
      stateListener = null;
      hud.detach();
      engine.dispose();
    },
  };
}

export type WorkbenchSession = ReturnType<typeof openSession>;
