import { mount, type RenderBackendState } from 'strategl';
import { observeFrame, observeScene } from './observations.js';
import { precomputedScene } from './precomputed.js';
import { fitScene, preparePreset } from './scenes.js';
import type { Settings } from './settings.js';
import type { PerfMonitor } from './perf-monitor.js';

function reducedMotion({ motion }: Settings) {
  return motion === 'system' ? 'system' : motion === 'reduce';
}

function prepare(scene: Settings['scene']) {
  if (scene === 'precomputed') {
    return { placed: null, source: precomputedScene(), options: { lod: { maxInstances: 32_000 } } };
  }
  return preparePreset(scene);
}

export function openSession(
  host: HTMLElement,
  initial: Settings,
  hud: PerfMonitor,
  onState: (state: RenderBackendState) => void,
  onMapReady: (ready: boolean) => void,
) {
  let prepared = prepare(initial.scene);
  let frameListener: ((time: number) => void) | null = null;
  let stateListener: ((state: RenderBackendState) => void) | null = null;
  let active = true;
  const engine = mount(host, {
    ...(prepared.placed
      ? { scene: prepared.snapshot, ...prepared.options }
      : { scene: prepared.source, ...prepared.options }),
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
    onPyramidStateChange({ state }) {
      if (active) {
        onMapReady(state === 'ready');
      }
      if (active && state !== 'ready') {
        hud.state(state === 'loading' ? 'loading' : 'unavailable');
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
    // Source scenes fit themselves after the root has been validated.
    if (!prepared.placed) {
      return;
    }
    if (scene !== 'lod-regions') {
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
  if (prepared.placed) {
    observeScene(initial.scene, prepared);
  }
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
        const next = prepare(settings.scene);
        // Local presets have independent IDs. Switching sources already clears all interaction.
        if (prepared.placed && next.placed) {
          engine.interaction.clearSelection();
          engine.interaction.setFocus(null);
          engine.interaction.setHover(null);
        }
        prepared = next;
      }
      if (changed || restoreScene) {
        if (prepared.placed) {
          engine.setScene(prepared.snapshot, prepared.options);
          observeScene(settings.scene, prepared);
        } else {
          engine.setScene(prepared.source, prepared.options);
        }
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
