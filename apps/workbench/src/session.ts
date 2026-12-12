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
  let frameListener: ((time: number) => void) | null = null;
  let stateListener: ((state: RenderBackendState) => void) | null = null;
  let active = true;
  const engine = mount(host, {
    scene: prepared.snapshot,
    ...prepared.options,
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
        observeFrame(engine);
        frameListener?.(submittedAt);
        hud.frame();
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

  function resetView(mode: Settings['mode']) {
    if (!prepared.options.summaryRegions) {
      fitScene(engine, prepared.snapshot);
      return;
    }
    // Center the root on the ground and cap the initial cell pitch at five CSS pixels.
    const { u, v, spanU, spanV, bounds } = prepared.snapshot.fragments[0]!;
    const iso = mode === 'isometric';
    const width = iso ? spanU + spanV : spanU;
    const height = iso ? width / 2 + 2 * Math.sqrt(1.5) * bounds.maxHeightZ : spanV;
    const scale = Math.min(
      iso ? 5 / Math.sqrt(1.25) : 5,
      Math.max(1, surface.clientWidth) / width,
      Math.max(1, surface.clientHeight) / height,
    );
    engine.flyTo(
      { centerU: u + spanU / 2, centerV: v + spanV / 2, zoom: iso ? 2 * scale : scale },
      0,
    );
  }

  window.__observeWorkbench?.({ type: 'mount', readStats: () => engine.getStats() });
  hud.attach(engine, host);
  onState(engine.getStats().state);
  observeScene(initial.scene, prepared.placed);
  resetView(initial.mode);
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
      }
      if (changed || restoreScene) {
        engine.setScene(prepared.snapshot, prepared.options);
        observeScene(settings.scene, prepared.placed);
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
        resetView(settings.mode);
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
