import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  mount,
  type Engine,
  type LayoutTransaction,
  type PlacementEditor,
  type PlacementOptions,
  type RenderBackendState,
  type SceneSnapshot,
} from 'strategl';
import { PerfMonitor } from './perf-monitor.js';
import type { PlacementControls } from './placement.js';
import { openSession, type SourceState } from './session.js';
import { defaultSettings } from './settings.js';

vi.mock(import('strategl'), async (original) => ({
  ...(await original()),
  mount: vi.fn<typeof mount>(),
}));

const STORAGE_KEY = 'strategl.workbench.placement';

const SAVED_HARBOR_MOVE = {
  state: {
    baseKey: 'harbor-65',
    revision: 1,
    patch: {
      nodePins: [{ nodeId: 'A', explicitContainerId: 'Harbor', localU: 1, localV: 17 }],
    },
    automaticSlots: [],
    undoOf: [
      {
        nodeId: 'A',
        from: {
          slot: { explicitContainerId: 'Harbor', localU: 1, localV: 1 },
          pinned: false,
        },
      },
    ],
  },
  transaction: {
    baseKey: 'harbor-65',
    revision: 1,
    forward: [
      {
        nodeId: 'A',
        from: {
          slot: { explicitContainerId: 'Harbor', localU: 1, localV: 1 },
          pinned: false,
        },
        to: {
          slot: { explicitContainerId: 'Harbor', localU: 1, localV: 17 },
          pinned: true,
        },
      },
    ],
    inverse: [
      {
        nodeId: 'A',
        from: {
          slot: { explicitContainerId: 'Harbor', localU: 1, localV: 17 },
          pinned: true,
        },
        to: {
          slot: { explicitContainerId: 'Harbor', localU: 1, localV: 1 },
          pinned: false,
        },
      },
    ],
  },
};

afterEach(() => {
  vi.mocked(mount).mockReset();
  localStorage.clear();
  delete window.__observeWorkbench;
});

function createHarness(options?: {
  onSceneSet?: (snapshot: SceneSnapshot | null, placement?: PlacementOptions) => void;
  onStats?: (call: number) => void;
  onSource?: (state: SourceState, engine: Engine) => void;
  editQueue?: Parameters<typeof openSession>[6];
}) {
  const sources: SourceState[] = [];
  const editorCalls = new Map<PlacementEditor, { begin: number; cancel: number; undo: number }>();
  let mounted: Engine | undefined;
  let currentSnapshot: SceneSnapshot | null = null;
  let currentEditor: PlacementEditor | null = null;
  let onUndoCanMove: (() => void) | undefined;
  let activeDrag: string | null = null;
  let statsCalls = 0;
  let selection: string[] = [];
  const listeners = new Set<() => void>();

  function installEditor(snapshot: SceneSnapshot, placement?: PlacementOptions) {
    currentSnapshot = snapshot;
    activeDrag = null;
    if (!placement) {
      currentEditor = null;
      return;
    }
    const baseState = placement.initial ?? {
      baseKey: placement.baseKey,
      revision: 0,
      patch: { nodePins: [] },
      automaticSlots: [],
      undoOf: null,
    };
    const counts = { begin: 0, cancel: 0, undo: 0 };
    const editor = {
      get active() {
        return activeDrag !== null && currentEditor === editor;
      },
      get state() {
        return baseState;
      },
      save: () => baseState,
      get: (id: string) =>
        id === 'A'
          ? { slot: { explicitContainerId: 'Harbor', localU: 1, localV: 1 }, pinned: true }
          : null,
      begin(id: string) {
        counts.begin++;
        if (currentEditor !== editor) {
          return { ok: false, reason: 'stale' } as const;
        }
        activeDrag = id;
        placement.onPreview?.({
          nodeId: id,
          from: { slot: { explicitContainerId: 'Harbor', localU: 1, localV: 1 }, pinned: false },
          target: { explicitContainerId: 'Harbor', localU: 1, localV: 17 },
          reason: null,
          swap: null,
        });
        if (currentEditor !== editor) {
          return { ok: false, reason: 'stale' } as const;
        }
        return { ok: true } as const;
      },
      cancel() {
        counts.cancel++;
        if (currentEditor !== editor || activeDrag === null) {
          return false;
        }
        activeDrag = null;
        placement.onPreview?.(null);
        return true;
      },
      undo(tx: LayoutTransaction) {
        counts.undo++;
        if (currentEditor !== editor) {
          return { ok: false, reason: 'stale' } as const;
        }
        onUndoCanMove?.();
        placement.canMove?.(tx.forward[0].nodeId);
        if (currentEditor !== editor) {
          return { ok: false, reason: 'stale' } as const;
        }
        return { ok: false, reason: 'denied' } as const;
      },
    } as unknown as PlacementEditor;
    editorCalls.set(editor, counts);
    currentEditor = editor;
    placement.onInstall?.(editor);
  }

  vi.mocked(mount).mockImplementation((host, mountOptions) => {
    host.append(document.createElement('canvas'));
    const state: RenderBackendState = 'ready';
    const interaction = {
      installation: null,
      get selection() {
        return selection;
      },
      focusedId: null as string | null,
      hoveredId: null as string | null,
      clearSelection() {
        selection = [];
      },
      setFocus() {},
      setHover() {},
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getTarget(id: string) {
        if (!currentSnapshot) {
          return null;
        }
        const fragment = currentSnapshot.fragments.at(-1)!;
        if (fragment.logicalContainerId === id) {
          return {
            kind: 'container' as const,
            storage: 'snapshot' as const,
            geometryRevision: currentSnapshot.geometryRevision,
            fragmentIds: [fragment.fragmentId],
          };
        }
        return currentSnapshot.nodes.some((node) => node.id === id)
          ? {
              kind: 'node' as const,
              storage: 'snapshot' as const,
              geometryRevision: currentSnapshot.geometryRevision,
              fragmentIds: [fragment.fragmentId],
            }
          : null;
      },
    };
    const engine = {
      getStats() {
        statsCalls++;
        options?.onStats?.(statsCalls);
        return { state, frameId: 1 };
      },
      get placement() {
        return currentEditor;
      },
      get highlightedEdgeId() {
        return null;
      },
      get highlightedTargetIds() {
        return [];
      },
      interaction,
      pyramid: null,
      graph: null,
      setScene(next: SceneSnapshot | null, sceneOpts?: { placement?: PlacementOptions }) {
        options?.onSceneSet?.(next, sceneOpts?.placement);
        if (!next) {
          currentSnapshot = null;
          currentEditor = null;
          for (const listener of listeners) {
            listener();
          }
          return;
        }
        installEditor(next, sceneOpts?.placement);
        for (const listener of listeners) {
          listener();
        }
      },
      setLabels() {},
      setLabelsVisible() {},
      setTheme() {},
      setReducedMotion() {},
      setWorldPack() {},
      setViewMode() {},
      setEdgeHighlight() {},
      setTargetHighlights() {},
      fitBounds() {},
      resetView() {},
      project: () => ({ x: 0, y: 0 }),
      dispose() {},
    } as unknown as Engine;
    mounted = engine;
    if (mountOptions.scene && 'fragments' in mountOptions.scene) {
      installEditor(mountOptions.scene, mountOptions.placement);
    }
    return engine;
  });

  const host = document.createElement('div');
  const session = openSession(
    host,
    { ...defaultSettings, scene: 'placement', edit: true },
    new PerfMonitor(),
    () => {},
    (source) => {
      sources.push(source);
      if (mounted) {
        options?.onSource?.(source, mounted);
      }
    },
    () => {},
    options?.editQueue,
  );
  return {
    session,
    engine: mounted!,
    sources,
    currentEditor: () => currentEditor,
    callsFor: (editor: PlacementEditor) => ({ ...editorCalls.get(editor)! }),
    latestSource: () => sources.at(-1) ?? null,
    latestControls: (): PlacementControls => {
      const last = sources.at(-1);
      if (!last || last.kind !== 'placed' || !last.placement) {
        throw new Error('Expected active placement controls');
      }
      return last.placement;
    },
    triggerCanMoveOnUndo: (fn: () => void) => {
      onUndoCanMove = fn;
    },
  };
}

describe('placement update ownership and stale control guards', () => {
  it('marks session unavailable when onSource replaces the scene on failure, catch, or throw paths', () => {
    for (const mode of ['failed', 'catch', 'throw'] as const) {
      localStorage.clear();
      let armed = false;
      let cleared = false;
      const harness = createHarness({
        onSceneSet(next) {
          if (mode === 'failed' && armed && next) {
            throw new Error('rejected update');
          }
        },
        onStats() {
          if (mode === 'catch' && armed) {
            armed = false;
            throw new Error('synthetic getStats failure');
          }
        },
        onSource(source, engine) {
          if (
            !cleared &&
            source?.kind === 'placed' &&
            ((mode === 'throw' && armed && source.placement?.version === 'harbor-free') ||
              (mode !== 'throw' && source.error?.startsWith('Update failed.')))
          ) {
            cleared = true;
            engine.setScene(null);
            if (mode === 'throw') {
              throw new Error('observer threw after clearing scene');
            }
          }
        },
      });
      const controls = harness.latestControls();
      armed = true;
      if (mode === 'throw') {
        expect(() => harness.session.updatePlacement(controls, 'harbor-free')).toThrow(
          'observer threw after clearing scene',
        );
      } else {
        expect(harness.session.updatePlacement(controls, 'harbor-free')).toBe(false);
      }
      expect(harness.latestSource()).toEqual({
        kind: 'unavailable',
        error: 'Scene unavailable. The grid was replaced.',
      });
      harness.session.dispose();
    }
  });

  it('propagates onSource throw from failed update once and skips observeScene after dispose', () => {
    let failNextScene = false;
    let errorPublications = 0;
    const harness = createHarness({
      onSceneSet(next) {
        if (failNextScene && next) {
          throw new Error('rejected update');
        }
      },
      onSource(source) {
        if (source?.kind === 'placed' && source.error?.startsWith('Update failed.')) {
          errorPublications++;
          throw new Error('observer threw on failure');
        }
      },
    });
    failNextScene = true;
    expect(() => harness.session.updatePlacement(harness.latestControls(), 'harbor-free')).toThrow(
      'observer threw on failure',
    );
    expect(errorPublications).toBe(1);
    expect(harness.latestSource()).toMatchObject({
      kind: 'placed',
      error: 'Update failed. rejected update',
    });
    harness.session.dispose();

    const observed: string[] = [];
    window.__observeWorkbench = (event) => {
      observed.push(event.type);
    };
    const harness2 = createHarness({
      onSource(source) {
        if (source?.kind === 'placed' && source.placement?.version === 'harbor-free') {
          harness2.session.dispose();
        }
      },
    });
    observed.length = 0;
    expect(harness2.session.updatePlacement(harness2.latestControls(), 'harbor-free')).toBe(false);
    expect(observed).toEqual([]);
  });

  it('does not overwrite new update feedback on re-entrant begin/undo, keeps stale controls silent, and preserves detached feedback', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(SAVED_HARBOR_MOVE));
    let reenterOnPreview = false;
    let sourcesAfterBeginReentry = 0;
    const harness = createHarness({
      onSource(source) {
        if (reenterOnPreview && source?.kind === 'placed' && source.placement?.active) {
          reenterOnPreview = false;
          source.placement.cancel();
          harness.session.updatePlacement(harness.latestControls(), 'harbor-free');
          sourcesAfterBeginReentry = harness.sources.length;
        }
      },
    });
    const stale = harness.latestControls();
    const retiredEditor = harness.currentEditor()!;
    expect(stale.canUndo).toBe(true);
    reenterOnPreview = true;
    expect(stale.begin('A')).toBe(false);
    expect(harness.sources.length).toBe(sourcesAfterBeginReentry);
    const updated = harness.latestControls();
    expect(updated.version).toBe('harbor-free');
    expect(updated.canUndo).toBe(true);
    expect(updated.message).toContain('Added E and Arrival.');
    expect(updated.message).not.toContain('saved layout');

    // Stale controls from the previous editor must never invoke the retired editor or republish.
    const retiredCallsBefore = harness.callsFor(retiredEditor);
    const savedBefore = localStorage.getItem(STORAGE_KEY);
    const sourceCountBefore = harness.sources.length;
    expect(stale.begin('A')).toBe(false);
    expect(stale.cancel()).toBe(false);
    expect(stale.undo()).toBe(false);
    expect(stale.reset()).toBe(false);
    expect(harness.callsFor(retiredEditor)).toEqual(retiredCallsBefore);
    expect(harness.sources.length).toBe(sourceCountBefore);
    expect(localStorage.getItem(STORAGE_KEY)).toBe(savedBefore);

    // Detached current controls (for example while a benchmark holds the canvas) must not
    // invoke the editor, alter storage, or corrupt live feedback across restoration.
    const releaseFrame = harness.session.subscribeFrame(() => {});
    const activeEditor = harness.currentEditor()!;
    const activeCallsBefore = harness.callsFor(activeEditor);
    const reportBefore = updated.message;
    const revisionBefore = updated.feedbackRevision;
    harness.engine.setScene(null);
    expect(updated.begin('A')).toBe(false);
    expect(updated.cancel()).toBe(false);
    expect(updated.undo()).toBe(false);
    expect(updated.reset()).toBe(false);
    expect(harness.callsFor(activeEditor)).toEqual(activeCallsBefore);
    expect(localStorage.getItem(STORAGE_KEY)).toBe(savedBefore);
    releaseFrame();
    harness.session.apply({ ...defaultSettings, scene: 'placement', edit: true }, 'restore');
    const restored = harness.latestControls();
    expect(restored.message).toBe(reportBefore);
    expect(restored.feedbackRevision).toBe(revisionBefore);
    harness.session.dispose();

    // Same re-entrancy guard for updatePlacement inside undo().
    localStorage.setItem(STORAGE_KEY, JSON.stringify(SAVED_HARBOR_MOVE));
    let sourcesAfterUndoReentry = 0;
    const harness2 = createHarness();
    const undoControls = harness2.latestControls();
    expect(undoControls.canUndo).toBe(true);
    harness2.triggerCanMoveOnUndo(() => {
      harness2.session.updatePlacement(undoControls, 'harbor-occupied');
      sourcesAfterUndoReentry = harness2.sources.length;
    });
    expect(undoControls.undo()).toBe(false);
    expect(harness2.sources.length).toBe(sourcesAfterUndoReentry);
    const afterUndoReentry = harness2.latestControls();
    expect(afterUndoReentry.version).toBe('harbor-occupied');
    expect(afterUndoReentry.message).toContain('Added E and Arrival.');
    expect(afterUndoReentry.message).not.toContain('saved layout');
    harness2.session.dispose();

    // Reject a superseded PlacementControls handle on the same baseKey, and preserve feedback
    // when begin() or undo() loses engine ownership during its own callback.
    localStorage.setItem(STORAGE_KEY, JSON.stringify(SAVED_HARBOR_MOVE));
    let detachOnPreview = false;
    let releasePreviewFrame: (() => void) | undefined;
    let previewRevision = 0;
    let previewMessage = '';
    const harness3 = createHarness({
      onSource(source, engine) {
        if (detachOnPreview && source?.kind === 'placed' && source.placement?.active) {
          detachOnPreview = false;
          previewRevision = source.placement.feedbackRevision;
          previewMessage = source.placement.message;
          releasePreviewFrame = harness3.session.subscribeFrame(() => {});
          engine.setScene(null);
        }
      },
    });
    const firstControls = harness3.latestControls();
    expect(firstControls.begin('A')).toBe(true);
    expect(harness3.latestControls().cancel()).toBe(true);
    expect(harness3.session.updatePlacement(firstControls, 'harbor-free')).toBe(false);

    detachOnPreview = true;
    expect(harness3.latestControls().begin('A')).toBe(false);
    releasePreviewFrame!();
    harness3.session.apply({ ...defaultSettings, scene: 'placement', edit: true }, 'restore');
    const afterPreviewDetach = harness3.latestControls();
    expect(afterPreviewDetach.message).toBe(previewMessage);
    expect(afterPreviewDetach.feedbackRevision).toBe(previewRevision);

    let releaseUndoFrame: (() => void) | undefined;
    const undoDetachControls = harness3.latestControls();
    const messageBeforeUndoDetach = undoDetachControls.message;
    const revisionBeforeUndoDetach = undoDetachControls.feedbackRevision;
    harness3.triggerCanMoveOnUndo(() => {
      releaseUndoFrame = harness3.session.subscribeFrame(() => {});
      harness3.engine.setScene(null);
    });
    expect(undoDetachControls.undo()).toBe(false);
    releaseUndoFrame!();
    harness3.session.apply({ ...defaultSettings, scene: 'placement', edit: true }, 'restore');
    const afterUndoDetach = harness3.latestControls();
    expect(afterUndoDetach.message).toBe(messageBeforeUndoDetach);
    expect(afterUndoDetach.feedbackRevision).toBe(revisionBeforeUndoDetach);
    harness3.session.dispose();
  });
});
