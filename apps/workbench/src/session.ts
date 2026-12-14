import { mount, type GraphState, type RenderBackendState } from 'strategl';
import { observeFrame, observeScene } from './observations.js';
import { fitScene, prepareSource, type SpecimenSource } from './scenes.js';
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
  onGraph: (state: GraphState | null) => void,
) {
  let grant = 1;
  let prepared: ReturnType<typeof prepareSource> | null = prepareSource(initial.scene, grant);
  let graphStage: GraphState['stage'] | null = null;
  let frameListener: ((time: number) => void) | null = null;
  let stateListener: ((state: RenderBackendState) => void) | null = null;
  let active = true;
  const engine = mount(host, {
    ...('graph' in prepared
      ? { graph: prepared.graph, ...prepared.options }
      : { scene: prepared.snapshot, ...prepared.options }),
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
        hud.frame(prepared?.options.lod?.maxInstances ?? null);
      }
    },
    onGraphState(state) {
      if (!active) {
        return;
      }
      if (state.stage === 'loading' || state.stage === 'revoked') {
        hud.clearFrame();
      }
      graphStage = state.stage;
      window.__observeWorkbench?.({
        type: 'graph',
        stage: state.stage,
        execution: state.stage === 'revoked' ? null : state.execution,
      });
      onGraph(state);
    },
    onStateChange(state) {
      if (active) {
        if (state === 'failed') {
          prepared = null;
          // A benchmark replaces the graph with an explicit scene. Only a
          // still mounted graph can report its own terminal failure.
          if (graphStage && graphStage !== 'failed') {
            graphStage = null;
            onGraph(null);
          }
        }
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
    if (!prepared || 'graph' in prepared) {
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

  window.__observeWorkbench?.({
    type: 'mount',
    readStats: () => engine.getStats(),
    readTarget: (id) => engine.interaction.getTarget(id),
  });
  hud.attach(engine, host);
  onState(engine.getStats().state);
  if ('placed' in prepared) {
    observeScene(initial.scene, prepared);
  }
  resetView(initial);
  let applied = initial;
  return {
    engine,
    canvas,
    surface,
    get specimenSource(): SpecimenSource | null {
      return prepared?.specimenSource ?? null;
    },
    get isGraph(): boolean {
      return prepared !== null && 'graph' in prepared;
    },
    revoke() {
      if (prepared && 'graph' in prepared) {
        prepared = null;
        engine.revokeGraph();
      }
    },
    apply(settings: Settings, action: 'change' | 'navigate' | 'restore' | 'reopen' = 'change') {
      // History and benchmark cleanup can bypass the disabled controls.
      if (!active || engine.getStats().state === 'failed') {
        return;
      }
      const restoreScene = action === 'restore';
      const changed = applied.scene !== settings.scene;
      if (changed || action === 'reopen') {
        const next = prepareSource(settings.scene, ++grant);
        if (prepared && 'placed' in prepared && 'placed' in next) {
          // Explicit scenes can share IDs. These presets have independent ID spaces.
          engine.interaction.clearSelection();
          engine.interaction.setFocus(null);
          engine.interaction.setHover(null);
        }
        prepared = next;
      }
      if (prepared && (changed || restoreScene || action === 'reopen')) {
        if ('graph' in prepared) {
          graphStage = null;
          onGraph(null);
          hud.clearFrame();
          engine.setGraph(prepared.graph, prepared.options);
        } else {
          graphStage = null;
          onGraph(null);
          try {
            engine.setScene(prepared.snapshot, prepared.options);
          } catch (error) {
            if (engine.getStats().state !== 'failed') {
              throw error;
            }
            return;
          }
          if (!prepared) {
            return;
          }
          observeScene(settings.scene, prepared);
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
      if (action === 'navigate' && !changed && prepared && 'graph' in prepared) {
        // A pending first frame still owns its automatic fit. After that,
        // combine the ground footprint and peak envelope without reopening.
        const root = engine.interaction.getTarget(prepared.rootId);
        const peak = engine.interaction.getTarget(prepared.peakId);
        if (root && peak) {
          engine.fitBounds(
            { ...root.bounds, maxHeightZ: peak.bounds.maxHeightZ },
            { paddingCss: 8, durationMs: 0 },
          );
        }
      } else if (changed || action !== 'change') {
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
