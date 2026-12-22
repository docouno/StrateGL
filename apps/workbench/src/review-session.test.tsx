import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { mount, type Engine, type PlanDiagram, type RenderBackendState } from 'strategl';
import { FollowAddress } from './ReviewControls.js';
import * as review from './drakon/review.js';
import { drawSheet } from './drakon/silhouette.js';
import { openSession, type SourceState } from './session.js';
import { PerfMonitor } from './perf-monitor.js';
import { parseSettings } from './settings.js';

vi.mock(import('strategl'), async (original) => ({
  ...(await original()),
  mount: vi.fn<typeof mount>(),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.mocked(mount).mockReset();
});

function session() {
  let latest: SourceState = null;
  let installed: PlanDiagram;
  let state: RenderBackendState = 'ready';
  const setScene = vi.fn((next: PlanDiagram) => {
    installed = next;
  });
  const highlight = vi.fn();
  const flyTo = vi.fn();
  const select = vi.fn();
  const focus = vi.fn();
  const unsubscribe = vi.fn();
  const clearSelection = vi.fn();
  const settings = parseSettings('?scene=drakon');
  const getTarget = vi.fn((id: string) =>
    installed.containerId === id || installed.steps.some((s) => s.id === id)
      ? { bounds: { minU: 0, minV: 0, maxU: 3, maxV: 1 } }
      : null,
  );
  vi.mocked(mount).mockImplementation((host, options) => {
    installed = options.scene as PlanDiagram;
    host.append(document.createElement('canvas'));
    return {
      getStats: () => ({ state, frameId: 0 }),
      interaction: {
        getTarget,
        selection: ['retryAddr'],
        focusedId: 'retryAddr',
        select,
        setFocus: focus,
        clearSelection,
        subscribe: () => unsubscribe,
        setHover() {},
      },
      flyTo,
      setDiagramHighlight: highlight,
      setLabelsVisible() {},
      setReducedMotion() {},
      setTheme() {},
      setViewMode() {},
      setScene,
      dispose() {},
    } as unknown as Engine;
  });
  const commands = openSession(
    document.createElement('div'),
    settings,
    new PerfMonitor(),
    () => {},
    (s) => {
      latest = s;
    },
  );
  function view() {
    if (latest?.kind !== 'diagram' || !('trace' in latest)) {
      throw new Error('Review unavailable');
    }
    return latest;
  }
  function fail() {
    state = 'failed';
    vi.mocked(mount).mock.calls[0]![1].onStateChange!(state);
  }
  commands.review(view().plan, 'Late');
  return {
    commands,
    settings,
    view,
    clearSelection,
    unsubscribe,
    fail,
    getTarget,
    setScene,
    highlight,
    flyTo,
    select,
    focus,
    source: () => latest,
  };
}

it('keeps the active source, address and exact trace through invalid edits or a rejected scene', () => {
  const { commands, view, setScene, highlight, flyTo, select } = session();
  const original = view();
  for (const probe of ['Missing address', 'Unsupported loop'] as const) {
    commands.editPlan(original.plan, 'Guarded', probe);
    expect(view().error).toMatch(/Edit rejected.*Still showing Before/);
    expect(view().trace).toBe(original.trace);
  }
  expect(setScene).not.toHaveBeenCalled();
  setScene.mockImplementationOnce(() => {
    throw new Error('invalid layout');
  });
  commands.editPlan(original.plan, 'Guarded');
  expect(view().error).toMatch(/invalid layout.*Before/);
  expect(view().plan).toBe(original.plan);
  expect(highlight).toHaveBeenCalledOnce();
  expect(flyTo).toHaveBeenCalledOnce();
  commands.follow(original.plan, 'retryAddr');
  expect(select).toHaveBeenLastCalledWith('request');
  commands.editPlan(original.plan, 'Guarded');
  expect(view().plan.diagram.geometryRevision).toBe(5);
  expect(view().error).toBeNull();
  expect(view().trace!.visible).toBe('B');
  commands.dispose();
});

it('identifies equal step sets by the live sheet after a notification throws', () => {
  const { commands, view, setScene, highlight, select, focus } = session();
  commands.editPlan(view().plan, 'Guarded');
  const old = view().plan;
  const install = setScene.getMockImplementation()!;
  setScene.mockImplementationOnce((next) => {
    install(next);
    throw new Error('observer');
  });
  commands.editPlan(old, 'Inverted');
  const current = view();
  expect(current.plan.revision).toBe('Inverted');
  expect(current.error).toMatch(/Notification failed.*observer/);
  expect(current.trace!.visits.find((v) => v.id === 'guard')?.answer).toBe('No');
  expect(highlight).toHaveBeenLastCalledWith(current.trace!.highlight);
  expect(commands.follow(old, 'retryAddr')).toBe(0);
  expect(commands.readPlan(old, 'request')).toBe(0);
  commands.editPlan(old, 'Before');
  commands.review(old, 'Retry');
  expect(view()).toBe(current);
  expect(select).not.toHaveBeenCalled();
  commands.follow(current.plan, 'retryAddr');
  expect(select).toHaveBeenCalledWith('request');
  expect(focus).toHaveBeenCalledWith('request');
  commands.dispose();
});

it('clears a failed accent on the new document without reporting success', () => {
  const { commands, view, highlight } = session();
  highlight.mockImplementationOnce(() => {
    throw new Error('overlay');
  });
  commands.editPlan(view().plan, 'Guarded');
  expect(highlight).toHaveBeenLastCalledWith([]);
  expect(view()).toMatchObject({
    plan: { revision: 'Guarded' },
    trace: null,
  });
  expect(view().error).toMatch(/Highlight failed.*overlay/);
  commands.review(view().plan, 'Retry');
  expect(view().trace!.scenario).toBe('Retry');
  commands.dispose();
});

it.each(['neither', 'both', 'failed', 'clear'] as const)(
  'withdraws commands on uncertain publication (%s)',
  (failure) => {
    const { commands, view, source, getTarget, setScene, highlight, fail } = session();
    const old = view().plan;
    if (failure === 'clear') {
      highlight.mockImplementation(() => {
        throw new Error('overlay failed');
      });
    } else {
      setScene.mockImplementationOnce(() => {
        if (failure === 'failed') {
          fail();
        } else {
          getTarget.mockReturnValue(
            failure === 'both' ? { bounds: { minU: 0, minV: 0, maxU: 3, maxV: 1 } } : null,
          );
        }
      });
    }
    commands.editPlan(old, 'Guarded');
    expect(source()).toBeNull();
    expect(commands.follow(old, 'retryAddr')).toBe(0);
    commands.dispose();
  },
);

it.each(['navigate', 'dispose'] as const)(
  'does not republish a sheet after nested %s',
  (action) => {
    const { commands, view, source, setScene, highlight, settings } = session();
    const old = view().plan;
    setScene.mockImplementationOnce(() => {
      if (action === 'navigate') {
        commands.apply({ ...settings, scene: 'routed-plan' }, 'navigate');
      } else {
        commands.dispose();
      }
      throw new Error('observer');
    });
    commands.editPlan(old, 'Guarded');
    if (action === 'navigate') {
      expect(source()).toMatchObject({ plan: { preset: 'routed-plan', revision: 'A' } });
      commands.dispose();
    } else {
      expect(view().plan).toBe(old);
    }
    expect(highlight).toHaveBeenCalledOnce();
    expect(commands.follow(old, 'retryAddr')).toBe(0);
  },
);

it('resolves the selected address in the renamed source and releases its subscription', () => {
  const { commands, view, select, focus, unsubscribe } = session();
  const old = view().plan;
  const onFocused = vi.fn();
  const button = () => (
    <FollowAddress session={commands} plan={view().plan} onFocused={onFocused} />
  );
  const { rerender, unmount } = render(button());
  const previous = screen.getByRole('button', { name: 'Follow to Request' });
  const data = review.loadMap('Guarded');
  const branches = data.branches.map((b) => (b.id === 'request' ? { ...b, text: 'Fetch' } : b));
  vi.spyOn(review, 'drakonPlan').mockImplementationOnce((revision, attempt) => ({
    kind: 'diagram',
    preset: 'drakon',
    revision,
    ...drawSheet({ ...data, branches }, attempt),
  }));
  commands.editPlan(old, 'Guarded');
  fireEvent.click(previous);
  expect(select).not.toHaveBeenCalled();
  expect(onFocused).not.toHaveBeenCalled();
  rerender(button());
  expect(screen.queryByRole('button', { name: 'Follow to Request' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Follow to Fetch' }));
  expect(select).toHaveBeenCalledWith('request');
  expect(focus).toHaveBeenCalledWith('request');
  expect(onFocused).toHaveBeenCalledOnce();
  unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
  commands.dispose();
});

it('restores a fresh copy of the active edition with no pending commands after a benchmark', () => {
  const { commands, view, settings, select, clearSelection } = session();
  commands.editPlan(view().plan, 'Inverted');
  const previous = view().plan;
  const stop = commands.subscribeFrame(() => {});
  expect(commands.follow(previous, 'retryAddr')).toBe(0);
  stop();
  commands.apply(settings, 'restore');
  expect(view()).toMatchObject({ plan: { revision: 'Inverted' }, trace: null, error: null });
  expect(view().plan).not.toBe(previous);
  expect(view().plan.diagram.containerId).not.toBe(previous.diagram.containerId);
  expect(clearSelection).toHaveBeenCalledOnce();
  expect(commands.follow(previous, 'retryAddr')).toBe(0);
  expect(select).not.toHaveBeenCalled();
  commands.dispose();
});
