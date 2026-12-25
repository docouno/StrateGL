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
  const published: SourceState[] = [];
  let installed: PlanDiagram | null;
  let state: RenderBackendState = 'ready';
  const setScene = vi.fn((next: PlanDiagram | null) => {
    installed = next;
  });
  const highlight = vi.fn();
  let zoom = 48;
  const flyTo = vi.fn((pose: { zoom: number }) => {
    zoom = pose.zoom;
  });
  const setTheme = vi.fn();
  let selection = ['retryAddr'];
  let focusedId: string | null = 'retryAddr';
  const select = vi.fn((id: string) => {
    selection = [id];
  });
  const focus = vi.fn((id: string | null) => {
    focusedId = id;
  });
  const unsubscribe = vi.fn();
  const clearSelection = vi.fn(() => {
    selection = [];
  });
  const settings = parseSettings('?scene=drakon');
  const getTarget = vi.fn((id: string) =>
    installed?.containerId === id || installed?.steps.some((s) => s.id === id)
      ? {
          kind: installed?.containerId === id ? 'container' : 'node',
          storage: 'snapshot',
          bounds: { minU: 0, minV: 0, maxU: 3, maxV: 1 },
        }
      : null,
  );
  vi.mocked(mount).mockImplementation((host, options) => {
    installed = options.scene as PlanDiagram;
    host.append(document.createElement('canvas'));
    return {
      getStats: () => ({ state, frameId: 0 }),
      interaction: {
        getTarget,
        get selection() {
          return selection;
        },
        get focusedId() {
          return focusedId;
        },
        hoveredId: null,
        select,
        setFocus: focus,
        clearSelection,
        subscribe: () => unsubscribe,
        setHover() {},
      },
      flyTo,
      project: (u: number) => ({ x: zoom * u, y: 0 }),
      setDiagramHighlight: highlight,
      setLabelsVisible() {},
      setReducedMotion() {},
      setTheme,
      setViewMode() {},
      setScene,
      dispose() {},
    } as unknown as Engine;
  });
  const reveal = vi.fn<(rightEdge: number) => void>();
  const commands = openSession(
    document.createElement('div'),
    settings,
    new PerfMonitor(),
    () => {},
    (s) => {
      latest = s;
      published.push(s);
    },
    reveal,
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
    reveal,
    published,
    settings,
    view,
    clearSelection,
    setTheme,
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
    expect(commands.editPlan(original.plan, 'Guarded', probe)).toBe(false);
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
  const { commands, reveal, view, setScene, highlight, select, focus } = session();
  commands.editPlan(view().plan, 'Guarded');
  const old = view().plan;
  const install = setScene.getMockImplementation()!;
  setScene.mockImplementationOnce((next) => {
    install(next);
    throw new Error('observer');
  });
  expect(commands.editPlan(old, 'Inverted')).toBe(true);
  const current = view();
  expect(current.plan.revision).toBe('Inverted');
  expect(current.error).toMatch(/Notification failed.*observer/);
  expect(current.trace!.visits.find((v) => v.id === 'guard')?.answer).toBe('No');
  expect(highlight).toHaveBeenLastCalledWith(current.trace!.highlight);
  commands.follow(old, 'retryAddr');
  commands.readPlan(old, 'request');
  commands.fitPlan(old);
  expect(reveal).not.toHaveBeenCalled();
  expect(commands.editPlan(old, 'Before')).toBe(false);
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

it.each(['navigate', 'dispose'] as const)(
  'does not republish a stale trace on %s during highlight cleanup',
  (action) => {
    const { commands, settings, highlight, view, published, source } = session();
    published.length = 0;
    highlight
      .mockImplementationOnce(() => {
        throw new Error('overlay');
      })
      .mockImplementationOnce(() => {
        if (action === 'dispose') {
          commands.dispose();
        } else {
          commands.apply({ ...settings, scene: 'mermaid-flowchart' }, 'navigate');
        }
      });
    commands.review(view().plan, 'Retry');
    expect(highlight).toHaveBeenLastCalledWith([]);
    if (action === 'dispose') {
      expect(published).toHaveLength(0);
    } else {
      expect(source()).toMatchObject({ plan: { preset: 'mermaid-flowchart' }, error: null });
      commands.dispose();
    }
  },
);

it.each(['request', 'cleanup'] as const)(
  'withdraws a sheet revoked during a highlight %s before publishing its commands',
  (stage) => {
    const { commands, highlight, setScene, view, published, source } = session();
    published.length = 0;
    if (stage === 'cleanup') {
      highlight.mockImplementationOnce(() => {
        throw new Error('overlay');
      });
    }
    highlight.mockImplementationOnce(() => setScene(null));
    commands.review(view().plan, 'Current');
    expect(source()).toBeNull();
    expect(published.some((entry) => entry?.kind === 'diagram')).toBe(false);
    commands.dispose();
  },
);

it.each(['request', 'failure', 'cleanup'] as const)(
  'keeps the newer trace on the same sheet during a highlight %s',
  (stage) => {
    const { commands, view, highlight, published } = session();
    const { plan } = view();
    published.length = 0;
    if (stage === 'cleanup') {
      highlight.mockImplementationOnce(() => {
        throw new Error('overlay');
      });
    }
    highlight.mockImplementationOnce(() => {
      commands.review(plan, 'Retry');
      if (stage === 'failure') {
        throw new Error('previous request');
      }
    });
    commands.review(plan, 'Current');
    expect(view().trace?.scenario).toBe('Retry');
    expect(view().error).toBeNull();
    expect(highlight).toHaveBeenLastCalledWith(view().trace!.highlight);
    expect(published).toHaveLength(1);
    commands.dispose();
  },
);

it.each(['Late', 'Retry', null] as const)(
  'recomputes the requested case (%s) if the source changes while setting its path',
  (scenario) => {
    const { commands, highlight, view, published } = session();
    const { plan } = view();
    commands.review(plan, 'Current');
    published.length = 0;
    highlight.mockImplementationOnce(() => commands.editPlan(plan, 'Inverted'));
    commands.review(plan, scenario);
    const next = view();
    expect(next.plan.revision).toBe('Inverted');
    expect(next.trace).toEqual(scenario && review.traceCase(next.plan, scenario));
    expect(highlight).toHaveBeenLastCalledWith(next.trace?.highlight ?? []);
    expect(published).toEqual([next]);
    commands.dispose();
  },
);

it.each(['neither', 'both', 'failed', 'clear'] as const)(
  'withdraws commands on uncertain publication (%s)',
  (failure) => {
    const { commands, reveal, view, source, getTarget, setScene, highlight, fail } = session();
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
            failure === 'both'
              ? {
                  kind: 'container',
                  storage: 'snapshot',
                  bounds: { minU: 0, minV: 0, maxU: 3, maxV: 1 },
                }
              : null,
          );
        }
      });
    }
    commands.editPlan(old, 'Guarded');
    expect(source()).toBeNull();
    if (failure !== 'failed') {
      expect(setScene).toHaveBeenLastCalledWith(null);
    }
    commands.follow(old, 'retryAddr');
    expect(reveal).not.toHaveBeenCalled();
    commands.dispose();
  },
);

it.each(['navigate', 'dispose'] as const)(
  'does not republish a sheet after nested %s',
  (action) => {
    const { commands, reveal, view, source, setScene, highlight, settings } = session();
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
    commands.follow(old, 'retryAddr');
    expect(reveal).not.toHaveBeenCalled();
  },
);

it('publishes the address selected while the new trace was being installed', () => {
  const { commands, view, highlight, select } = session();
  expect(view().address).toBe('retryAddr');
  highlight.mockImplementationOnce(() => select('processAddr'));
  commands.editPlan(view().plan, 'Guarded');
  expect(view().address).toBe('processAddr');
  commands.dispose();
});

it('resolves the selected address in the renamed source using the session subscription', () => {
  const { commands, reveal, view, select, focus, unsubscribe } = session();
  const host = vi.mocked(mount).mock.calls[0]![0];
  Object.defineProperty(host, 'clientWidth', { value: 800 });
  const old = view().plan;
  const button = () => <FollowAddress session={commands} source={view()} />;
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
  expect(reveal).not.toHaveBeenCalled();
  rerender(button());
  expect(screen.queryByRole('button', { name: 'Follow to Request' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Follow to Fetch' }));
  expect(select).toHaveBeenCalledWith('request');
  expect(focus).toHaveBeenCalledWith('request');
  expect(reveal).toHaveBeenCalledOnce();
  expect(reveal).toHaveBeenCalledWith(476); // View center + half of 3 units at 48 px + focus.
  unmount();
  expect(unsubscribe).not.toHaveBeenCalled();
  commands.dispose();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it('leaves the camera and focus alone if a subscriber selects another address', () => {
  const { commands, reveal, select, focus, flyTo, view } = session();
  const replace = select.getMockImplementation()!;
  select.mockImplementationOnce(() => replace('processAddr'));
  flyTo.mockClear();
  commands.follow(view().plan, 'retryAddr');
  expect(reveal).not.toHaveBeenCalled();
  expect(focus).not.toHaveBeenCalled();
  expect(flyTo).not.toHaveBeenCalled();
  commands.dispose();
});

it('stops Follow on navigation even when the previous listener throws', () => {
  const { commands, reveal, settings, select, focus, source, flyTo, view } = session();
  select.mockImplementationOnce(() => {
    commands.apply({ ...settings, scene: 'routed-plan' }, 'navigate');
    throw new Error('previous document');
  });
  flyTo.mockClear();
  commands.follow(view().plan, 'retryAddr');
  expect(reveal).not.toHaveBeenCalled();
  expect(source()).toMatchObject({ plan: { preset: 'routed-plan' }, error: null });
  expect(focus).not.toHaveBeenCalledWith('request');
  expect(flyTo).toHaveBeenCalledOnce();
  commands.dispose();
});

it.each(['fitPlan', 'readPlan'] as const)(
  'leaves the new drawer alone when %s triggers navigation',
  (action) => {
    const { commands, reveal, settings, source, flyTo, view } = session();
    flyTo.mockImplementationOnce(() => {
      commands.apply({ ...settings, scene: 'mermaid-flowchart' }, 'navigate');
    });
    commands[action](view().plan);
    expect(source()).toMatchObject({ plan: { preset: 'mermaid-flowchart' } });
    expect(reveal).not.toHaveBeenCalled();
    commands.dispose();
  },
);

it('reveals only the newer camera position on the same sheet', () => {
  const { commands, reveal, flyTo, view } = session();
  const { plan } = view();
  commands.fitPlan(plan);
  const fitted = reveal.mock.calls[0]![0];
  reveal.mockClear();
  flyTo.mockImplementationOnce(() => commands.fitPlan(plan));
  commands.readPlan(plan);
  expect(reveal.mock.calls).toEqual([[fitted]]);
  commands.dispose();
});

it.each(['selection', 'focus'] as const)(
  'respects Fit during %s before the step command moves the camera',
  (stage) => {
    const { commands, reveal, view, select, focus, flyTo } = session();
    const { plan } = view();
    const fitted = flyTo.mock.lastCall![0];
    flyTo.mockClear();
    const change = stage === 'selection' ? select : focus;
    const commit = change.getMockImplementation()!;
    change.mockImplementationOnce((id: string) => {
      commit(id);
      commands.fitPlan(plan);
    });
    commands.follow(plan, 'retryAddr');
    expect(flyTo.mock.calls).toEqual([[fitted, 0]]);
    expect(reveal).toHaveBeenCalledOnce();
    commands.dispose();
  },
);

it('reads the new focus if Read runs between selection and focus', () => {
  const { commands, select, view, getTarget, flyTo, reveal } = session();
  const { plan } = view();
  const target = getTarget.getMockImplementation()!;
  getTarget.mockImplementation((id) => {
    const item = target(id);
    if (item && id === 'request') {
      item.bounds.minU = 10;
      item.bounds.maxU = 14;
    }
    return item;
  });
  const commit = select.getMockImplementation()!;
  select.mockImplementationOnce((id) => {
    commit(id);
    commands.readPlan(plan);
  });
  flyTo.mockClear();
  commands.follow(plan, 'retryAddr');
  expect(flyTo).toHaveBeenCalledOnce();
  expect(flyTo.mock.lastCall![0]).toMatchObject({ centerU: 12, zoom: 48 });
  expect(reveal).toHaveBeenCalledOnce();
  commands.dispose();
});

it.each(['a theme change', 'a rejected edit'])(
  'still positions the destination of Follow after %s',
  (change) => {
    const { commands, settings, view, reveal, select, flyTo } = session();
    const commit = select.getMockImplementation()!;
    const { plan } = view();
    select.mockImplementationOnce((id) => {
      commit(id);
      if (change === 'a theme change') {
        commands.apply({ ...settings, night: false });
      } else {
        commands.editPlan(plan, plan.revision, 'Missing address');
      }
    });
    flyTo.mockClear();
    commands.follow(plan, 'retryAddr');
    expect(view().plan).toBe(plan);
    expect(flyTo).toHaveBeenCalledOnce();
    expect(flyTo.mock.lastCall![0].zoom).toBe(48);
    expect(reveal).toHaveBeenCalledOnce();
    commands.dispose();
  },
);

it('lets a newer Follow replace the pending fit during history navigation', () => {
  const { commands, settings, setTheme, view, reveal, flyTo } = session();
  setTheme.mockImplementationOnce(() => commands.follow(view().plan, 'retryAddr'));
  flyTo.mockClear();
  commands.apply({ ...settings, night: false }, 'navigate');
  expect(flyTo).toHaveBeenCalledOnce();
  expect(flyTo.mock.lastCall![0].zoom).toBe(48);
  expect(reveal).toHaveBeenCalledOnce();
  commands.dispose();
});

it('keeps the incoming view when a step selection navigates within the current sheet', () => {
  const { commands, settings, view, reveal, select, flyTo } = session();
  const commit = select.getMockImplementation()!;
  select.mockImplementationOnce((id) => {
    commit(id);
    commands.apply({ ...settings, night: false, drawer: 'controls' }, 'navigate');
  });
  flyTo.mockClear();
  commands.readPlan(view().plan, 'finish');
  expect(flyTo).toHaveBeenCalledOnce();
  expect(reveal).not.toHaveBeenCalled();
  commands.dispose();
});

it('reports a rejected step change without moving to the requested target', () => {
  const { commands, reveal, view, flyTo, focus } = session();
  focus.mockImplementationOnce(() => {
    throw new Error('focus rejected');
  });
  flyTo.mockClear();
  commands.follow(view().plan, 'retryAddr');
  expect(reveal).not.toHaveBeenCalled();
  expect(view().error).toMatch(/Could not focus.*focus rejected/);
  expect(flyTo).not.toHaveBeenCalled();
  commands.dispose();
});

it('restores a fresh copy of the active edition with no pending commands after a benchmark', () => {
  const { commands, reveal, view, settings, select, clearSelection } = session();
  commands.editPlan(view().plan, 'Inverted');
  const previous = view().plan;
  const stop = commands.subscribeFrame(() => {});
  commands.follow(previous, 'retryAddr');
  expect(reveal).not.toHaveBeenCalled();
  stop();
  commands.apply(settings, 'restore');
  expect(view()).toMatchObject({ plan: { revision: 'Inverted' }, trace: null, error: null });
  expect(view().plan).not.toBe(previous);
  expect(view().plan.diagram.containerId).not.toBe(previous.diagram.containerId);
  expect(clearSelection).toHaveBeenCalledOnce();
  commands.follow(previous, 'retryAddr');
  expect(reveal).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  commands.dispose();
});

it('uses the live camera for an edit before the next animation frame', () => {
  const { commands, view, flyTo } = session();
  const fitted = flyTo.mock.lastCall![0].zoom;
  expect(fitted).toBeLessThan(48);
  commands.readPlan(view().plan, 'retryAddr');
  commands.editPlan(view().plan, 'Guarded');
  expect(flyTo.mock.lastCall![0].zoom).toBe(48);
  expect(view().overview).toBe(false);
  commands.fitPlan(view().plan);
  commands.editPlan(view().plan, 'Inverted');
  expect(flyTo.mock.lastCall![0].zoom).toBe(fitted);
  expect(view().overview).toBe(true);
  commands.dispose();
});

it('applies a nested history change to the live revision before the next theme change', () => {
  const { commands, view, setScene, setTheme, settings } = session();
  const install = setScene.getMockImplementation()!;
  setScene.mockImplementationOnce((next) => {
    install(next);
    commands.apply({ ...settings, night: false }, 'navigate');
  });
  commands.editPlan(view().plan, 'Guarded');
  expect(view().error).toBeNull();
  expect(view().trace!.visible).toBe('B');
  expect(setTheme).toHaveBeenLastCalledWith('light', false);
  commands.apply(settings);
  expect(setTheme).toHaveBeenLastCalledWith('dark', false);
  commands.dispose();
});

it.each(['change', 'navigate'] as const)(
  'allows an edit while updating display settings during %s',
  (action) => {
    const { commands, settings, view, setTheme, flyTo } = session();
    setTheme.mockImplementationOnce(() => commands.editPlan(view().plan, 'Guarded'));
    flyTo.mockClear();
    commands.apply({ ...settings, night: false }, action);
    expect(view().plan.revision).toBe('Guarded');
    expect(view().trace?.visible).toBe('B');
    expect(flyTo).toHaveBeenCalledOnce();
    commands.dispose();
  },
);

it.each(['change', 'navigate'] as const)(
  'withdraws a sheet revoked by a theme update during %s before fitting it',
  (action) => {
    const { commands, setTheme, setScene, settings, source, flyTo } = session();
    setTheme.mockImplementationOnce(() => setScene(null));
    flyTo.mockClear();
    commands.apply({ ...settings, night: false }, action);
    expect(source()).toBeNull();
    expect(flyTo).not.toHaveBeenCalled();
    commands.dispose();
  },
);

it('stops applying history settings if the session closes during a theme change', () => {
  const { commands, setTheme, settings, flyTo } = session();
  setTheme.mockImplementationOnce(() => commands.dispose());
  flyTo.mockClear();
  commands.apply({ ...settings, night: false }, 'navigate');
  expect(flyTo).not.toHaveBeenCalled();
});

it('checks the sheet again after positioning it for history navigation', () => {
  const { commands, setScene, settings, source, flyTo } = session();
  flyTo.mockImplementationOnce(() => setScene(null));
  commands.apply({ ...settings, night: false }, 'navigate');
  expect(source()).toBeNull();
  commands.dispose();
});

it('still reconciles a committed change when the thrown value cannot be formatted', () => {
  const { commands, view, setScene } = session();
  const install = setScene.getMockImplementation()!;
  setScene.mockImplementationOnce((next) => {
    install(next);
    throw Object.create(null);
  });
  commands.editPlan(view().plan, 'Guarded');
  expect(view()).toMatchObject({
    plan: { revision: 'Guarded' },
    trace: { visible: 'B' },
    error: 'Notification failed. No details available.',
  });
  commands.dispose();
});

it.each(['restore', 'navigate'] as const)(
  'keeps a committed sheet usable on %s after an observer failure',
  (action) => {
    const { commands, view, setScene, source, settings, highlight } = session();
    commands.editPlan(view().plan, 'Guarded');
    const install = setScene.getMockImplementation()!;
    setScene.mockImplementation((next) => {
      install(next);
      if (next) {
        throw new Error('observer');
      }
    });
    const scene = action === 'restore' ? 'drakon' : 'routed-plan';
    commands.apply({ ...settings, scene }, action);
    const state = source();
    expect(state).toMatchObject({
      plan: { preset: scene },
      error: 'Notification failed. observer',
    });
    if (state?.kind !== 'diagram') {
      throw new Error('Missing installed sheet');
    }
    highlight.mockClear();
    if ('trace' in state) {
      expect(state.trace).toBeNull();
      expect(state.plan.revision).toBe('Guarded');
      commands.review(state.plan, 'Late');
    } else {
      expect(state.branch).toBeNull();
      commands.tracePlan(state.plan, 0);
    }
    expect(highlight).toHaveBeenCalledOnce();
    commands.dispose();
  },
);

it('stops restoring on disposal before publishing or touching the camera', () => {
  const { commands, setScene, source, settings, flyTo, setTheme } = session();
  const install = setScene.getMockImplementation()!;
  setScene.mockImplementationOnce((next) => {
    install(next);
    commands.dispose();
  });
  flyTo.mockClear();
  commands.apply(settings, 'restore');
  expect(source()).toBeNull();
  expect(flyTo).not.toHaveBeenCalled();
  expect(setTheme).not.toHaveBeenCalled();
});

it('does not publish a restoration superseded by navigation inside setScene', () => {
  const { commands, settings, published, setScene } = session();
  const install = setScene.getMockImplementation()!;
  setScene.mockImplementationOnce((next) => {
    install(next);
    commands.apply({ ...settings, scene: 'routed-plan' }, 'navigate');
  });
  published.length = 0;
  commands.apply(settings, 'restore');
  expect(published.flatMap((s) => (s?.kind === 'diagram' ? [s.plan.preset] : []))).toEqual([
    'routed-plan',
  ]);
  commands.dispose();
});

it('checks controller identity in ownsActiveScene and preserves foreign previews after diagram swap', async () => {
  // 1. Non-question placed preset whose controller was replaced externally fails ownsActiveScene().
  let mountedSnap: {
    readonly geometryRevision: number;
    readonly fragments: readonly {
      readonly logicalContainerId: string;
      readonly fragmentId: string;
    }[];
  } | null = null;
  const makePlacedInteraction = () => ({
    getTarget(id: string) {
      const fragment = mountedSnap?.fragments.at(-1);
      return fragment && fragment.logicalContainerId === id
        ? {
            kind: 'container',
            storage: 'snapshot',
            geometryRevision: mountedSnap!.geometryRevision,
            fragmentIds: [fragment.fragmentId],
          }
        : null;
    },
    subscribe: () => () => {},
  });
  let interaction1: Record<string, unknown> = makePlacedInteraction();
  vi.mocked(mount).mockImplementation((host, options) => {
    mountedSnap = options.scene as typeof mountedSnap;
    host.append(document.createElement('canvas'));
    return {
      getStats: () => ({ state: 'ready', frameId: 0 }),
      get interaction() {
        return interaction1;
      },
      specimens: [],
      flyTo() {},
      fitBounds() {},
      project: () => ({ x: 0, y: 0 }),
      setLabelsVisible() {},
      setReducedMotion() {},
      setTheme() {},
      setViewMode() {},
      setEdgeHighlight() {},
      setPreviews() {},
      setDebug() {},
      setScene(next: unknown) {
        mountedSnap = next as typeof mountedSnap;
      },
      dispose() {},
    } as unknown as Engine;
  });
  let latest1: SourceState = null;
  const readLatest1 = () => latest1;
  const placedSession = openSession(
    document.createElement('div'),
    parseSettings('?scene=prisms-100'),
    new PerfMonitor(),
    () => {},
    (s) => {
      latest1 = s;
    },
    () => {},
  );
  expect(placedSession.ownsActiveScene()).toBe(true);
  // External detach/re-mount replaces controller object while keeping the same snapshot.
  interaction1 = makePlacedInteraction();
  expect(placedSession.ownsActiveScene()).toBe(false);
  expect(readLatest1()?.kind).toBe('unavailable');
  placedSession.dispose();

  // 2. Unmounting Assets (setPreviews([])) clears specimen windows after a same-controller
  //    diagram replacement, while skipping cleanup when a foreign controller took over.
  vi.mocked(mount).mockReset();
  const previewCalls: unknown[][] = [];
  let diagramScene: PlanDiagram | null = null;
  const makeDiagramInteraction = () => ({
    getTarget(id: string) {
      return diagramScene?.containerId === id || diagramScene?.steps.some((s) => s.id === id)
        ? {
            kind: diagramScene?.containerId === id ? 'container' : 'node',
            storage: 'snapshot',
            bounds: { minU: 0, minV: 0, maxU: 3, maxV: 1 },
          }
        : null;
    },
    subscribe: () => () => {},
    selection: [] as string[],
    focusedId: null as string | null,
    hoveredId: null as string | null,
    select() {},
    setFocus() {},
    clearSelection() {},
    setHover() {},
  });
  let activeInteraction = makeDiagramInteraction();
  vi.mocked(mount).mockImplementation((host, options) => {
    diagramScene = options.scene as PlanDiagram;
    host.append(document.createElement('canvas'));
    return {
      getStats: () => ({ state: 'ready', frameId: 0 }),
      get interaction() {
        return activeInteraction;
      },
      flyTo() {},
      project: () => ({ x: 0, y: 0 }),
      setDiagramHighlight() {},
      setLabelsVisible() {},
      setReducedMotion() {},
      setTheme() {},
      setViewMode() {},
      setPreviews(views: unknown[]) {
        previewCalls.push(views);
      },
      setScene(next: PlanDiagram | null) {
        diagramScene = next;
      },
      dispose() {},
    } as unknown as Engine;
  });
  const diagramSession = openSession(
    document.createElement('div'),
    parseSettings('?scene=drakon'),
    new PerfMonitor(),
    () => {},
    () => {},
    () => {},
  );
  // (a) Same-controller replacement: closing Assets clears the session's own specimen windows.
  const initialDiagram = diagramScene!;
  diagramSession.setPreviews([
    { key: 'p', specimenId: 'prism', mode: 'plan', rectCss: { x: 0, y: 0, width: 32, height: 32 } },
  ]);
  expect(previewCalls.length).toBe(1);
  diagramScene = { ...initialDiagram, containerId: 'other-sheet' };
  diagramSession.setPreviews([]);
  await Promise.resolve();
  expect(previewCalls).toHaveLength(2);
  expect(previewCalls[1]).toEqual([]);
  diagramSession.dispose();

  // (b) Controller swap: closing Assets does not wipe previews on the new foreign controller.
  const diagramSession2 = openSession(
    document.createElement('div'),
    parseSettings('?scene=drakon'),
    new PerfMonitor(),
    () => {},
    () => {},
    () => {},
  );
  diagramSession2.setPreviews([
    { key: 'p', specimenId: 'prism', mode: 'plan', rectCss: { x: 0, y: 0, width: 32, height: 32 } },
  ]);
  expect(previewCalls).toHaveLength(3);
  activeInteraction = makeDiagramInteraction();
  diagramSession2.setPreviews([]);
  await Promise.resolve();
  expect(previewCalls).toHaveLength(3);
  diagramSession2.dispose();
});
