import {
  mount,
  type GraphState,
  type PyramidState,
  type RenderBackendState,
  type SceneSnapshot,
} from 'strategl';
import { observeFrame, observeScene } from './observations.js';
import { fitScene, prepareSource, type preparePreset, type SpecimenSource } from './scenes.js';
import type { Settings } from './settings.js';
import type { PerfMonitor } from './perf-monitor.js';

function sceneOptions({ options, labels }: ReturnType<typeof preparePreset>, settings: Settings) {
  return labels ? { ...options, labels: labels[settings.names] } : options;
}

function reducedMotion({ motion }: Settings) {
  return motion === 'system' ? 'system' : motion === 'reduce';
}

// Commands belong to the installed source. A prepared replacement may still
// be waiting for the old source's requests to be cancelled.
export type SourceState =
  | { kind: 'graph'; state: GraphState | null }
  | { kind: 'precomputed'; state: PyramidState['state'] }
  | { kind: 'placed'; routes: SceneSnapshot['edges'] | null }
  | { kind: 'unavailable' }
  | null;

export type SettingsAction = 'change' | 'navigate' | 'restore' | 'reopen';

export function openSession(
  host: HTMLElement,
  initial: Settings,
  hud: PerfMonitor,
  onState: (state: RenderBackendState) => void,
  onSource: (source: SourceState) => void,
) {
  let revision = 1;
  let prepared: ReturnType<typeof prepareSource> | null = prepareSource(
    initial,
    revision,
    onMapAbort,
  );
  let source: SourceState = null;
  function publish(next: SourceState) {
    if (
      next?.kind === 'precomputed' &&
      source?.kind === 'precomputed' &&
      source.state === next.state
    ) {
      return;
    }
    source = next;
    onSource(next);
  }
  function publishInstalled() {
    if (prepared?.kind === 'placed') {
      publish({
        kind: 'placed',
        routes: prepared.options.routing ? prepared.snapshot.edges : null,
      });
    } else if (prepared?.kind === 'graph') {
      publish({ kind: 'graph', state: null });
    }
  }
  let frameListener: ((time: number) => void) | null = null;
  let stateListener: ((state: RenderBackendState) => void) | null = null;
  let active = true;
  // The engine aborts pending reads before notifying us of terminal failure.
  // Ordinary cancellations on a live map must leave its controls alone.
  function onMapAbort() {
    if (active && !engine.pyramid) {
      publish(null);
    }
  }
  const engine = mount(host, {
    ...(prepared.kind === 'graph'
      ? { graph: prepared.graph, ...prepared.options }
      : prepared.kind === 'precomputed'
        ? { scene: prepared.scene, ...prepared.options }
        : { scene: prepared.snapshot, ...sceneOptions(prepared, initial) }),
    ...(window.__observeWorkbench && {
      interaction: {
        onSelectionChange(event) {
          window.__observeWorkbench?.({ type: 'selection', event });
        },
      },
    }),
    theme: initial.night ? 'dark' : 'light',
    monochrome: initial.mono,
    labelsVisible: initial.labels,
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
      if (state.stage !== 'revoked' || source?.kind === 'graph') {
        publish({ kind: 'graph', state });
      }
      window.__observeWorkbench?.({
        type: 'graph',
        stage: state.stage,
        execution: state.stage === 'revoked' ? null : state.execution,
      });
    },
    onPyramidStateChange(map) {
      if (active) {
        publish({ kind: 'precomputed', state: map.state });
        if (map.state === 'ready') {
          hud.refreshFrame();
        } else {
          hud.clearFrame();
        }
      }
    },
    onStateChange(state) {
      if (active) {
        // Leaving the source can synchronously render its disabled controls.
        hud.state(
          state === 'ready' && !prepared && source?.kind === 'precomputed' ? 'unavailable' : state,
        );
        if (state === 'failed') {
          prepared = null;
          // A benchmark replaces the graph with an explicit scene. Only a
          // still mounted graph can report its own terminal failure.
          if (
            source?.kind === 'precomputed' ||
            (source?.kind === 'graph' && source.state?.stage !== 'failed')
          ) {
            publish(null);
          }
        }
        onState(state);
        window.__observeWorkbench?.({ type: 'state', state });
        stateListener?.(state);
      }
    },
  });
  const canvas = host.querySelector('canvas')!;
  const surface = canvas.parentElement!;

  function resetView({ mode, scene }: Settings) {
    // Live graphs and precomputed sources fit themselves after validation.
    if (prepared?.kind !== 'placed') {
      return;
    }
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

  window.__observeWorkbench?.({ type: 'mount', engine });
  hud.attach(engine, host);
  onState(engine.getStats().state);
  publishInstalled();
  if (prepared.kind === 'placed') {
    observeScene(initial, prepared);
  }
  resetView(initial);
  let applied = initial;
  let sceneFrameId = engine.getStats().frameId;

  function installSource(settings: Settings, replace: boolean) {
    if (settings.scene === 'precomputed') {
      publish({ kind: 'precomputed', state: 'loading' });
    }
    const next = replace ? prepareSource(settings, ++revision, onMapAbort) : prepared;
    if (!next) {
      return;
    }
    if (next.kind === 'precomputed') {
      prepared = next;
      sceneFrameId = engine.getStats().frameId;
      engine.setScene(next.scene, next.options);
      return;
    }
    const localChange = replace && prepared?.kind === 'placed' && next.kind === 'placed';
    const sameGraph = localChange && applied.scene === settings.scene;
    const leavingMap = source?.kind === 'precomputed';
    // The map owns a page, a selection and pending reads. Its abort handler
    // withdraws them before the supplier sees cancellation. A rejected
    // replacement must leave them mounted on the current map.
    if (!sameGraph && !leavingMap) {
      publish(null);
    }
    const edgeId = sameGraph ? engine.highlightedEdgeId : null;
    if (next.kind === 'placed') {
      engine.setScene(next.snapshot, sceneOptions(next, settings));
    } else {
      engine.setGraph(next.graph, next.options);
    }
    if (!active || engine.getStats().state === 'failed') {
      return;
    }
    if (leavingMap && source?.kind === 'precomputed') {
      // A map without pending reads has no abort callback.
      publish(null);
    }
    if (localChange) {
      // setScene cancels gestures and retains known IDs across placements.
      if (!sameGraph) {
        engine.interaction.clearSelection();
        engine.interaction.setFocus(null);
      }
      engine.interaction.setHover(null);
      if (edgeId !== null) {
        engine.setEdgeHighlight(edgeId);
      }
    }
    if (leavingMap || next.kind === 'graph') {
      hud.clearFrame();
    }
    prepared = next;
    if (next.kind === 'placed') {
      sceneFrameId = engine.getStats().frameId;
    }
    publishInstalled();
    if (next.kind === 'placed') {
      observeScene(settings, next);
    }
  }

  function apply(settings: Settings, action: SettingsAction = 'change') {
    // History and benchmark cleanup can bypass the disabled controls.
    if (!active || engine.getStats().state === 'failed') {
      return;
    }
    const restoreScene = action === 'restore' || source?.kind === 'unavailable';
    const changed = applied.scene !== settings.scene;
    const replace =
      changed ||
      action === 'reopen' ||
      (settings.scene === 'placement-modes' && applied.placement !== settings.placement);
    const dictionary = prepared?.kind === 'placed' && prepared.labels;
    const renamed = dictionary && applied.names !== settings.names;
    const toggled = applied.labels !== settings.labels;
    if (replace || (restoreScene && prepared)) {
      const previous = source;
      try {
        installSource(settings, replace);
      } catch (error) {
        if (!active || engine.getStats().state === 'failed') {
          return;
        }
        if (settings.scene !== 'precomputed') {
          if (restoreScene) {
            // The benchmark replaced the live source. Keep its saved
            // settings for a retry, but expose no commands for that scene.
            publish({ kind: 'unavailable' });
            engine.setScene(null);
            hud.clearFrame();
          } else if (source !== previous) {
            publish(previous);
          }
          throw error;
        }
        // A bad descriptor or budget can fail before the engine withdraws
        // the previous scene. Leave only the option to reopen the map.
        prepared = null;
        engine.setScene(null);
        if (!active || engine.getStats().state === 'failed') {
          return;
        }
        hud.state('unavailable');
        publish({ kind: 'precomputed', state: 'error' });
      }
    } else if (renamed && prepared?.kind === 'placed') {
      engine.setLabels(dictionary[settings.names]);
      observeScene(settings, prepared);
    }
    if (toggled || restoreScene) {
      engine.setLabelsVisible(settings.labels);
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
    if (
      action === 'navigate' &&
      !changed &&
      applied.mode !== settings.mode &&
      (prepared?.kind === 'graph' || prepared?.kind === 'precomputed')
    ) {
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
    } else if (
      replace ||
      restoreScene ||
      (action === 'navigate' && (!(renamed || toggled) || applied.mode !== settings.mode))
    ) {
      resetView(settings);
    }
    applied = settings;
  }

  return {
    engine,
    canvas,
    surface,
    get specimenSource(): SpecimenSource | null {
      return prepared?.specimenSource ?? null;
    },
    get sceneFrameId() {
      return sceneFrameId;
    },
    revoke() {
      if (prepared?.kind === 'graph') {
        prepared = null;
        engine.revokeGraph();
      }
    },
    apply,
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
