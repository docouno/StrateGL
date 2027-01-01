import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GraphState, RenderBackendState } from 'strategl';
import type * as Benchmark from './benchmark.js';
import { Controls } from './Controls.js';
import { PerfMonitor } from './perf-monitor.js';
import type { PlacementControls } from './placement.js';
import { PlacementActions, PlacementFeedback } from './PlacementActions.js';
import type { SourceState, openSession } from './session.js';
import { defaultSettings } from './settings.js';
import { Workbench } from './Workbench.js';

const openSessionMock = vi.fn<typeof openSession>();
vi.mock(import('./session.js'), async (original) => ({
  ...(await original()),
  openSession: (...args: Parameters<typeof openSession>): ReturnType<typeof openSession> =>
    openSessionMock(...args),
}));

afterEach(() => {
  cleanup();
  openSessionMock.mockReset();
});

describe('loading the benchmark', () => {
  const original = location.href;

  afterEach(() => {
    history.replaceState(null, '', original);
  });

  async function startLoading() {
    history.replaceState(null, '', '?scene=progressive-100k&drawer=controls');
    const apply = vi.fn<ReturnType<typeof openSession>['apply']>();
    openSessionMock.mockImplementation((_host, _initial, _hud, onState, onSource) => {
      onState('ready');
      onSource({ kind: 'graph', state: { stage: 'ready', execution: 'main' } as GraphState });
      return {
        engine: { getStats: () => ({ state: 'ready' }) },
        ownsActiveScene: () => true,
        apply,
        dispose() {},
      } as unknown as ReturnType<typeof openSession>;
    });
    let resolve!: (module: typeof Benchmark) => void;
    let reject!: (error: Error) => void;
    const pending = new Promise<typeof Benchmark>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    const loadBenchmark = vi.fn(() => pending);
    render(<Workbench loadBenchmark={loadBenchmark} />);
    await screen.findByRole('button', { name: 'Revoke access' });
    const setQuiet = vi.spyOn(openSessionMock.mock.calls[0]![2], 'setQuiet');
    fireEvent.click(screen.getByRole('button', { name: 'Run benchmark' }));
    expect(loadBenchmark).toHaveBeenCalledOnce();
    const cancel = screen.getByRole('button', { name: 'Cancel benchmark' });
    return { apply, cancel, pending, resolve, reject, setQuiet };
  }

  it('cancels a pending import without silencing the HUD or restoring the graph', async () => {
    const { apply, cancel, pending, resolve, setQuiet } = await startLoading();
    fireEvent.click(cancel);
    const run = await screen.findByRole('button', { name: 'Run benchmark' });
    expect(document.activeElement).toBe(run);
    expect(screen.queryByText('Benchmark running')).toBeNull();
    expect(apply).not.toHaveBeenCalled();

    const runBenchmark = vi.fn<typeof Benchmark.runBenchmark>();
    await act(async () => {
      resolve({ runBenchmark });
      await pending;
    });
    expect(runBenchmark).not.toHaveBeenCalled();
    expect(setQuiet).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reports a failed import in Controls and leaves the current graph usable', async () => {
    const { apply, reject } = await startLoading();
    reject(new Error('Chunk unavailable'));
    const run = await screen.findByRole('button', {
      name: 'Run benchmark',
      description: 'Could not load benchmark · Chunk unavailable',
    });
    expect(document.activeElement).toBe(run);
    expect(screen.queryByText('Benchmark running')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(apply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Plan' }));
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ mode: 'plan' }), 'change');
  });

  async function startRun({ resolve, pending }: Awaited<ReturnType<typeof startLoading>>) {
    const runBenchmark = vi.fn<typeof Benchmark.runBenchmark>(
      ({ signal }) =>
        new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(new Error('Cancelled'))),
        ),
    );
    await act(async () => {
      resolve({ runBenchmark });
      await pending;
    });
    expect(runBenchmark).toHaveBeenCalledOnce();
  }

  it('lets the user restore a rejected scene without exposing stale commands', async () => {
    const loading = await startLoading();
    const { apply, cancel } = loading;
    const [, , hud, , onSource] = openSessionMock.mock.calls[0]!;
    await startRun(loading);
    apply.mockImplementationOnce(() => {
      onSource({ kind: 'restore-failed', saved: null });
      hud.state('ready');
      throw new Error('Rejected scene');
    });
    fireEvent.click(cancel);
    await screen.findByRole('button', { name: 'Restore scene' });
    expect(screen.getByRole('alert').textContent).toContain('Rejected scene');
    const status = screen.getByRole('button', { name: 'Performance and state' });
    expect(status.textContent).toBe('MAP UNAVAILABLE');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Run benchmark' }).disabled).toBe(
      true,
    );
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Assets' }).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Revoke access' })).toBeNull();
    const controls = screen.getByRole('button', { name: 'Controls' });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(controls.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(controls);
    fireEvent.keyDown(window, { key: 'd' });
    expect(controls.getAttribute('aria-expanded')).toBe('true');
    expect(apply).toHaveBeenCalledOnce();
    apply.mockImplementationOnce(() => {
      onSource({ kind: 'graph', state: { stage: 'ready', execution: 'main' } as GraphState });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Restore scene' }));
    expect(apply).toHaveBeenLastCalledWith(
      expect.objectContaining({ scene: 'progressive-100k' }),
      'reopen',
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(status.textContent).not.toBe('MAP UNAVAILABLE');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Run benchmark' }).disabled).toBe(
      false,
    );
    expect(screen.getByRole('button', { name: 'Revoke access' })).toBeTruthy();
  });

  it.each([false, true])(
    'rolls back a rejected history entry during a benchmark (started=%s)',
    async (started) => {
      const loading = await startLoading();
      const { apply } = loading;
      const previous = location.search;
      if (started) {
        await startRun(loading);
      }
      apply.mockImplementationOnce(() => {
        throw new Error('Replacement rejected');
      });
      history.replaceState(null, '', '?scene=placement-modes&placement=docked&drawer=controls');
      fireEvent.popState(window);
      expect((await screen.findByRole('alert')).textContent).toContain('Replacement rejected');
      expect(location.search).toBe(previous);
      expect(screen.getByLabelText<HTMLSelectElement>('Scene preset').value).toBe(
        'progressive-100k',
      );
      if (started) {
        expect(apply).toHaveBeenLastCalledWith(
          expect.objectContaining({ scene: 'progressive-100k' }),
          'restore',
        );
      } else {
        expect(apply).toHaveBeenCalledOnce();
      }
      fireEvent.click(screen.getByRole('button', { name: 'Light' }));
      expect(apply).toHaveBeenLastCalledWith(
        expect.objectContaining({ scene: 'progressive-100k' }),
        'change',
      );
    },
  );

  it('applies deferred history navigation once and ignores a late import failure', async () => {
    const { apply, reject } = await startLoading();
    history.replaceState(null, '', '?scene=progressive-100k&drawer=controls&mode=plan');
    fireEvent.popState(window);
    await screen.findByRole('button', { name: 'Run benchmark' });
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ mode: 'plan' }), 'navigate');
    reject(new Error('Late failure'));
    await screen.findByRole('button', { name: 'Plan', pressed: true });
    expect(screen.queryByText(/Late failure/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(apply).toHaveBeenCalledOnce();
  });
});

it('keeps the placement control, history and active session in sync across failures and presets', async () => {
  const original = location.href;
  const apply = vi.fn<ReturnType<typeof openSession>['apply']>();
  openSessionMock.mockImplementation((_host, _initial, _hud, onState, onSource) => {
    onState('ready');
    onSource({ kind: 'placed', routes: null });
    return { apply, dispose() {} } as unknown as ReturnType<typeof openSession>;
  });
  const base = '?scene=placement-modes&drawer=controls';
  const docked = '?scene=placement-modes&placement=docked&drawer=controls';
  const reject = () => {
    throw new Error('Placement failed');
  };
  try {
    history.replaceState(null, '', base);
    render(<Workbench />);
    expect(await screen.findByRole('button', { name: 'Separated', pressed: true })).toBeTruthy();
    const dock = screen.getByRole('button', { name: 'Docked' });
    apply.mockImplementationOnce(reject);
    fireEvent.click(dock);
    expect(location.search).toBe(base);
    expect(screen.getByRole('alert').textContent).toContain('Placement failed');
    expect(dock.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(dock);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(dock.getAttribute('aria-pressed')).toBe('true');
    expect(location.search).toBe(docked);
    expect(apply).toHaveBeenLastCalledWith(
      expect.objectContaining({ placement: 'docked' }),
      'change',
    );

    apply.mockImplementationOnce(reject);
    history.replaceState(null, '', base);
    fireEvent.popState(window);
    expect(location.search).toBe(docked);
    expect(dock.getAttribute('aria-pressed')).toBe('true');
    // A subscriber can trigger another control or history visit before
    // the accepted change writes its URL. Reject that second request.
    for (const navigate of [false, true]) {
      if (navigate) {
        fireEvent.click(dock);
      }
      apply
        .mockImplementationOnce(() => {
          if (navigate) {
            history.replaceState(null, '', base);
            fireEvent.popState(window);
          } else {
            fireEvent.click(screen.getByRole('button', { name: 'Separated' }));
          }
        })
        .mockImplementationOnce(reject);
      fireEvent.click(screen.getByRole('button', { name: 'Continuous' }));
      expect(screen.getByRole('alert').textContent).toContain('Placement failed');
      expect(location.search).toBe('?scene=placement-modes&placement=continuous&drawer=controls');
      expect(screen.getByRole('button', { name: 'Continuous', pressed: true })).toBeTruthy();
    }
    // Both commands arrive before the first request reports its failure.
    // Only the two explicitly changed fields should survive it.
    apply.mockImplementationOnce(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Light' }));
      fireEvent.click(screen.getByRole('button', { name: 'Plan' }));
      reject();
    });
    fireEvent.click(dock);
    expect(apply).toHaveBeenLastCalledWith(
      expect.objectContaining({ placement: 'continuous', night: false, mode: 'plan' }),
      'change',
    );
    expect(screen.getByRole('alert').textContent).toContain('Placement failed');
    expect(location.search).toBe(
      '?scene=placement-modes&placement=continuous&mode=plan&drawer=controls&night=0',
    );
    history.replaceState(null, '', base + '&placement=continuous&mode=plan');
    fireEvent.popState(window);
    expect(apply).toHaveBeenLastCalledWith(
      expect.objectContaining({ placement: 'continuous', mode: 'plan' }),
      'navigate',
    );
    expect(screen.getByRole('button', { name: 'Continuous', pressed: true })).toBeTruthy();
    const preset = screen.getByLabelText('Scene preset');
    fireEvent.change(preset, { target: { value: 'nested-graph' } });
    expect(screen.queryByRole('group', { name: 'Placement' })).toBeNull();
    expect(location.search).toBe('?scene=nested-graph&mode=plan&drawer=controls');
    fireEvent.change(preset, { target: { value: 'placement-modes' } });
    expect(screen.getByRole('button', { name: 'Separated', pressed: true })).toBeTruthy();
    expect(location.search).toBe('?scene=placement-modes&mode=plan&drawer=controls');
  } finally {
    history.replaceState(null, '', original);
  }
});

it.each([true, false])(
  'keeps queued controls independent of a rejected placement (theme first=%s)',
  async (themeFirst) => {
    const original = location.href;
    const apply = vi.fn<ReturnType<typeof openSession>['apply']>();
    openSessionMock.mockImplementation((_host, _initial, _hud, onState, onSource) => {
      onState('ready');
      onSource({ kind: 'placed', routes: null });
      return { apply, dispose() {} } as unknown as ReturnType<typeof openSession>;
    });
    try {
      history.replaceState(null, '', '?scene=placement-modes&placement=docked&drawer=controls');
      render(<Workbench />);
      await screen.findByRole('button', { name: 'Docked', pressed: true });
      const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
      apply
        .mockImplementationOnce(() => {
          click(themeFirst ? 'Light' : 'Separated');
          click(themeFirst ? 'Separated' : 'Light');
        })
        .mockImplementation((next) => {
          if (next.placement === 'separated') {
            throw new Error('Placement failed');
          }
        });
      click('Continuous');
      expect(screen.getByRole('alert').textContent).toContain('Placement failed');
      expect(screen.getByRole('button', { name: 'Light', pressed: true })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Continuous', pressed: true })).toBeTruthy();
      expect(location.search).toBe(
        '?scene=placement-modes&placement=continuous&drawer=controls&night=0',
      );
    } finally {
      history.replaceState(null, '', original);
    }
  },
);

it('keeps startup failures visible and the performance pill out of idle', async () => {
  openSessionMock.mockImplementation(() => {
    throw new Error('WebGL 2 is unavailable');
  });
  render(<Workbench />);
  expect((await screen.findByRole('alert')).textContent).toContain('WebGL 2 is unavailable');
  expect(screen.getByRole('button', { name: 'Performance and state' }).textContent).toContain(
    'FAILED',
  );
});

it('opens Controls on the first D when startup failure hides the requested Assets panel', async () => {
  openSessionMock.mockImplementation(() => {
    throw new Error('WebGL 2 is unavailable');
  });
  const original = location.href;
  try {
    history.replaceState(null, '', '?drawer=assets');
    render(<Workbench />);
    await screen.findByRole('alert');
    const controls = screen.getByRole('button', { name: 'Controls' });
    expect(controls.getAttribute('aria-expanded')).toBe('false');

    fireEvent.keyDown(document.body, { key: 'd' });
    expect(controls.getAttribute('aria-expanded')).toBe('true');
    expect(location.search).toBe('?drawer=controls');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(controls.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(controls);

    history.replaceState(null, '', '?drawer=assets');
    fireEvent.popState(window);
    expect(fireEvent.keyDown(controls, { key: 'Escape' })).toBe(true);
  } finally {
    history.replaceState(null, '', original);
  }
});

it('treats a restarting graph with graph===null as preparing in Assets and Controls', async () => {
  const original = location.href;
  try {
    history.replaceState(null, '', '?drawer=assets');
    const specimenSource = { kind: 'prisms' };
    openSessionMock.mockImplementation((_host, _initial, _hud, onState, onSource) => {
      onState('ready');
      onSource({ kind: 'graph', state: null });
      return {
        engine: { getStats: () => ({ state: 'ready' }), dispose() {} },
        canvas: document.createElement('canvas'),
        surface: document.createElement('div'),
        specimenSource,
        revoke() {},
        apply() {},
        subscribeFrame: () => () => {},
        subscribeState: () => () => {},
        dispose() {},
      } as unknown as ReturnType<typeof openSession>;
    });
    render(<Workbench />);
    expect(await screen.findByText('Specimens will appear when the graph is ready.')).toBeTruthy();

    const onRun = vi.fn();
    render(
      <Controls
        session={null}
        monitor={new PerfMonitor()}
        settings={{
          ...defaultSettings,
          scene: 'progressive-100k',
          drawer: 'controls',
        }}
        runButton={{ current: null }}
        backend="ready"
        source={{ kind: 'graph', state: null }}
        onRevoke={() => {}}
        onReopen={() => {}}
        onChange={() => {}}
        onRun={onRun}
        download={null}
        status={null}
      />,
    );
    const runBtn = screen.getByRole('button', { name: 'Run benchmark' });
    expect(runBtn.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(runBtn);
    expect(onRun).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Revoke access' })).toBeTruthy();
  } finally {
    history.replaceState(null, '', original);
  }
});

it('keeps Run benchmark focusable while precomputed overview reloads, updates on transitions, and disables on backend failure', async () => {
  const original = location.href;
  try {
    history.replaceState(null, '', '?scene=precomputed&drawer=assets');
    let emitState: ((state: RenderBackendState) => void) | undefined;
    let emitSourceState: ((state: SourceState) => void) | undefined;
    openSessionMock.mockImplementation((_host, _initial, _hud, onState, onSource) => {
      emitState = onState;
      emitSourceState = onSource;
      onState('ready');
      onSource({ kind: 'precomputed', state: 'loading' });
      return {
        engine: { getStats: () => ({ state: 'ready' }), dispose() {} },
        canvas: document.createElement('canvas'),
        surface: document.createElement('div'),
        specimenSource: null,
        revoke() {},
        apply() {},
        subscribeFrame: () => () => {},
        subscribeState: () => () => {},
        dispose() {},
      } as unknown as ReturnType<typeof openSession>;
    });
    render(<Workbench />);
    expect(
      await screen.findByText('Specimens will appear when the precomputed overview is ready.'),
    ).toBeTruthy();
    expect(emitSourceState).toBeTypeOf('function');
    expect(emitState).toBeTypeOf('function');

    // Switch to Controls tab inside <Workbench /> to verify real state transitions end-to-end.
    fireEvent.click(screen.getByRole('button', { name: 'Controls' }));
    const toggle = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Labels' });
    expect(toggle.disabled).toBe(false);
    fireEvent.click(toggle);
    expect(new URL(location.href).searchParams.get('labels')).toBe('0');
    const runBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Run benchmark' });
    expect(runBtn.disabled).toBe(false);
    expect(runBtn.getAttribute('aria-disabled')).toBe('true');
    runBtn.focus();
    expect(document.activeElement).toBe(runBtn);

    // Map error clears loading state so Run benchmark becomes truly disabled.
    act(() => {
      emitSourceState!({ kind: 'precomputed', state: 'error' });
    });
    expect(runBtn.disabled).toBe(true);
    expect(runBtn.getAttribute('aria-disabled')).toBeNull();

    expect(toggle.disabled).toBe(false);
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    // Map reset to null re-enters loading while backend is ready.
    act(() => {
      emitSourceState!(null);
    });
    expect(runBtn.disabled).toBe(false);
    expect(runBtn.getAttribute('aria-disabled')).toBe('true');

    // Terminal backend failure must clear preparing/mapLoading and truly disable Run benchmark.
    act(() => {
      emitState!('failed');
    });
    expect(runBtn.disabled).toBe(true);
    expect(runBtn.getAttribute('aria-disabled')).toBeNull();
  } finally {
    history.replaceState(null, '', original);
  }
});

function stubPlacementLayout(hooks?: {
  resize?: Array<() => void>;
  media?: Array<() => void>;
  onRect?: () => void;
  hidden?: () => boolean;
  onScroll?: (target: Element) => void;
}) {
  const rect = {
    x: 0,
    y: 0,
    width: 240,
    height: 80,
    top: 0,
    left: 0,
    right: 240,
    bottom: 80,
    toJSON: () => ({}),
  };
  const rectSpy = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(() => {
    hooks?.onRect?.();
    return (hooks?.hidden?.() ? [] : [rect]) as unknown as DOMRectList;
  });
  const scrollDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
  Object.defineProperty(Element.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(function (this: Element) {
      hooks?.onScroll?.(this);
    }),
  });
  const mediaDescriptor = Object.getOwnPropertyDescriptor(window, 'matchMedia');
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockReturnValue({
      matches: false,
      media: '',
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener(_type: string, listener: () => void) {
        hooks?.media?.push(listener);
      },
      removeEventListener(_type: string, listener: () => void) {
        const index = hooks?.media?.indexOf(listener) ?? -1;
        if (index >= 0) {
          hooks!.media!.splice(index, 1);
        }
      },
      dispatchEvent: () => false,
    }),
  });
  const originalResizeObserver = window.ResizeObserver;
  class StubResizeObserver {
    readonly #callback: () => void;
    constructor(callback: () => void) {
      this.#callback = callback;
      hooks?.resize?.push(callback);
    }
    observe() {}
    disconnect() {
      const index = hooks?.resize?.indexOf(this.#callback) ?? -1;
      if (index >= 0) {
        hooks!.resize!.splice(index, 1);
      }
    }
  }
  window.ResizeObserver = StubResizeObserver as unknown as typeof ResizeObserver;
  return () => {
    rectSpy.mockRestore();
    if (scrollDescriptor) {
      Object.defineProperty(Element.prototype, 'scrollIntoView', scrollDescriptor);
    } else {
      delete (Element.prototype as unknown as Record<string, unknown>).scrollIntoView;
    }
    if (mediaDescriptor) {
      Object.defineProperty(window, 'matchMedia', mediaDescriptor);
    } else {
      delete (window as unknown as Record<string, unknown>).matchMedia;
    }
    window.ResizeObserver = originalResizeObserver;
  };
}

it('clears remembered focus when PlacementActions disables or collapses choices', () => {
  let hidden = false;
  const scrolled: Element[] = [];
  const restoreLayout = stubPlacementLayout({
    hidden: () => hidden,
    onScroll: (target) => {
      scrolled.push(target);
    },
  });
  try {
    const makeActions = (overrides: Partial<PlacementControls> = {}): PlacementControls => ({
      id: 'n0',
      place: { slot: { explicitContainerId: 'root', localU: 1, localV: 1 }, pinned: true },
      active: false,
      message: '',
      error: '',
      blocked: false,
      feedbackRevision: 0,
      version: 'harbor-65',
      hasChanges: true,
      canUndo: true,
      begin: () => true,
      cancel: () => false,
      undo: () => true,
      reset: () => true,
      ...overrides,
    });
    const onFinish = vi.fn();
    // 1. Focus Undo, disable fieldset while activeElement drops to body WITHOUT firing blur
    // (Chromium disabled-fieldset focus fixup), re-enable, then update actions -> stale hadFocus must not steal focus.
    const stableActions = makeActions();
    const { rerender } = render(
      <div className="placement-panel">
        <button type="button">Outside</button>
        <PlacementActions
          actions={stableActions}
          editing={true}
          disabled={false}
          onEdit={() => {}}
          onBegin={() => {}}
          onReset={() => {}}
          onFinish={onFinish}
        />
      </div>,
    );
    const undo = screen.getByRole('button', { name: 'Undo' });
    undo.focus();
    expect(document.activeElement).toBe(undo);
    const activeElementSpy = vi.spyOn(document, 'activeElement', 'get');
    try {
      activeElementSpy.mockReturnValue(document.body);
      rerender(
        <div className="placement-panel">
          <button type="button">Outside</button>
          <PlacementActions
            actions={stableActions}
            editing={true}
            disabled={true}
            onEdit={() => {}}
            onBegin={() => {}}
            onReset={() => {}}
            onFinish={onFinish}
          />
        </div>,
      );
      expect(onFinish).not.toHaveBeenCalled();
      rerender(
        <div className="placement-panel">
          <button type="button">Outside</button>
          <PlacementActions
            actions={makeActions({ feedbackRevision: 1 })}
            editing={true}
            disabled={false}
            onEdit={() => {}}
            onBegin={() => {}}
            onReset={() => {}}
            onFinish={onFinish}
          />
        </div>,
      );
      expect(onFinish).not.toHaveBeenCalled();
    } finally {
      activeElementSpy.mockRestore();
    }

    // 2. Focus Undo and collapse choices via editing=false -> clears hadFocus without calling onFinish
    // (Workbench moves focus to Controls), and a later actions update with body focused does not steal focus.
    screen.getByRole('button', { name: 'Outside' }).focus();
    const undoAgain = screen.getByRole('button', { name: 'Undo' });
    undoAgain.focus();
    rerender(
      <div className="placement-panel">
        <button type="button">Outside</button>
        <PlacementActions
          actions={makeActions({ feedbackRevision: 1 })}
          editing={false}
          disabled={false}
          onEdit={() => {}}
          onBegin={() => {}}
          onReset={() => {}}
          onFinish={onFinish}
        />
      </div>,
    );
    expect(onFinish).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
    rerender(
      <div className="placement-panel">
        <button type="button">Outside</button>
        <PlacementActions
          actions={makeActions({ feedbackRevision: 2 })}
          editing={false}
          disabled={false}
          onEdit={() => {}}
          onBegin={() => {}}
          onReset={() => {}}
          onFinish={onFinish}
        />
      </div>,
    );
    expect(onFinish).not.toHaveBeenCalled();

    // 3. Feedback scroll runs before focused-button scroll so the focused control stays visible.
    const editBox = screen.getByRole('checkbox', { name: 'Edit placement' });
    editBox.focus();
    scrolled.length = 0;
    rerender(
      <div className="placement-panel">
        <button type="button">Outside</button>
        <PlacementActions
          actions={makeActions({ feedbackRevision: 3, message: 'Cannot clear saved placement.' })}
          editing={false}
          disabled={false}
          onEdit={() => {}}
          onBegin={() => {}}
          onReset={() => {}}
          onFinish={onFinish}
        />
      </div>,
    );
    expect(scrolled.map((el) => el.className || el.tagName)).toEqual([
      'placement-feedback',
      'INPUT',
    ]);

    // 4. Hidden fieldset while disabled does not call onFinish via revealFocused or onBlurCapture.
    hidden = true;
    rerender(
      <div className="placement-panel">
        <button type="button">Outside</button>
        <PlacementActions
          actions={makeActions({ feedbackRevision: 4 })}
          editing={false}
          disabled={true}
          onEdit={() => {}}
          onBegin={() => {}}
          onReset={() => {}}
          onFinish={onFinish}
        />
      </div>,
    );
    fireEvent.blur(editBox, { relatedTarget: null });
    expect(onFinish).not.toHaveBeenCalled();
  } finally {
    restoreLayout();
  }
});

it('syncs PlacementFeedback focus across backend recovery, resize, and unfocused updates', () => {
  const resize: Array<() => void> = [];
  const media: Array<() => void> = [];
  let rectReads = 0;
  let hidden = false;
  const restoreLayout = stubPlacementLayout({
    resize,
    media,
    onRect: () => {
      rectReads++;
    },
    hidden: () => hidden,
  });
  try {
    const makeActions = (overrides: Partial<PlacementControls> = {}): PlacementControls => ({
      id: 'A',
      place: { slot: { explicitContainerId: 'root', localU: 1, localV: 1 }, pinned: true },
      active: false,
      message: 'Added E and Arrival.',
      error: '',
      blocked: false,
      feedbackRevision: 0,
      version: 'harbor-free',
      hasChanges: true,
      canUndo: true,
      begin: () => true,
      cancel: () => false,
      undo: () => true,
      reset: () => true,
      ...overrides,
    });
    const onFinish = vi.fn();
    const { rerender } = render(
      <aside className="panel">
        <PlacementFeedback actions={makeActions()} editing={true} onFinish={onFinish} />
      </aside>,
    );
    const status = screen.getByRole('status');
    let scrollHeight = 120;
    const clientHeight = 60;
    Object.defineProperties(status, {
      scrollHeight: { configurable: true, get: () => scrollHeight },
      clientHeight: { configurable: true, get: () => clientHeight },
      scrollWidth: { configurable: true, get: () => 200 },
      clientWidth: { configurable: true, get: () => 200 },
    });

    // Unfocused updates must not trigger synchronous layout measurements.
    rectReads = 0;
    rerender(
      <aside className="panel">
        <PlacementFeedback
          actions={makeActions({ feedbackRevision: 1, message: 'Hovering cell.' })}
          editing={true}
          onFinish={onFinish}
        />
      </aside>,
    );
    expect(rectReads).toBe(0);

    const activeElementSpy = vi.spyOn(document, 'activeElement', 'get');
    try {
      // 1. ready -> lost -> ready with silent focus drop to body must not steal focus later.
      activeElementSpy.mockReturnValue(status);
      fireEvent.focus(status);
      rerender(
        <aside className="panel">
          <PlacementFeedback
            actions={makeActions({ feedbackRevision: 1 })}
            editing={true}
            onFinish={undefined}
          />
        </aside>,
      );
      expect(resize).toHaveLength(0);
      expect(media).toHaveLength(0);
      activeElementSpy.mockReturnValue(document.body);
      rerender(
        <aside className="panel">
          <PlacementFeedback
            actions={makeActions({ feedbackRevision: 2 })}
            editing={true}
            onFinish={onFinish}
          />
        </aside>,
      );
      expect(onFinish).not.toHaveBeenCalled();

      // 2. Focus acquired while lost (onFinish=undefined) is remembered once ready returns,
      // and widening >697px returns focus to the map.
      rerender(
        <aside className="panel">
          <PlacementFeedback
            actions={makeActions({ feedbackRevision: 2 })}
            editing={true}
            onFinish={undefined}
          />
        </aside>,
      );
      activeElementSpy.mockReturnValue(status);
      rerender(
        <aside className="panel">
          <PlacementFeedback
            actions={makeActions({ feedbackRevision: 2 })}
            editing={true}
            onFinish={onFinish}
          />
        </aside>,
      );
      expect(resize).toHaveLength(1);
      expect(media).toHaveLength(1);
      hidden = true;
      activeElementSpy.mockReturnValue(document.body);
      media[0]!();
      expect(onFinish).toHaveBeenCalledTimes(1);
      hidden = false;

      // 3A. Ordering A (ResizeObserver runs before Blink deferred blur): visible scroller
      // loses overflow while still activeElement -> returns focus while rectSpy reports visible.
      scrollHeight = 120;
      activeElementSpy.mockReturnValue(status);
      fireEvent.focus(status);
      scrollHeight = 60;
      rectReads = 0;
      resize[0]!();
      expect(rectReads).toBeGreaterThan(0);
      expect(onFinish).toHaveBeenCalledTimes(2);

      // 3B. Ordering B (blur(relatedTarget: null) runs before ResizeObserver):
      // clicking away while still scrollable does not hijack focus, but losing scroll does.
      scrollHeight = 120;
      activeElementSpy.mockReturnValue(status);
      fireEvent.focus(status);
      fireEvent.blur(status, { relatedTarget: null });
      expect(onFinish).toHaveBeenCalledTimes(2);

      fireEvent.focus(status);
      scrollHeight = 60;
      fireEvent.blur(status, { relatedTarget: null });
      expect(onFinish).toHaveBeenCalledTimes(3);

      // 3C. Silent drop to body while visible still restores focus through ResizeObserver.
      scrollHeight = 120;
      activeElementSpy.mockReturnValue(status);
      fireEvent.focus(status);
      activeElementSpy.mockReturnValue(document.body);
      rectReads = 0;
      resize[0]!();
      expect(rectReads).toBeGreaterThan(0);
      expect(onFinish).toHaveBeenCalledTimes(4);
    } finally {
      activeElementSpy.mockRestore();
    }

    // 4. Blur on embedded PlacementFeedback (onFinish=undefined) never measures layout.
    rerender(
      <aside className="panel">
        <PlacementFeedback
          actions={makeActions({ feedbackRevision: 3 })}
          editing={true}
          onFinish={undefined}
        />
      </aside>,
    );
    rectReads = 0;
    fireEvent.blur(screen.getByRole('status'), { relatedTarget: null });
    expect(rectReads).toBe(0);
    expect(onFinish).toHaveBeenCalledTimes(4);
  } finally {
    restoreLayout();
  }
});

it('falls back to Controls when closing the panel over a loading precomputed or foreign placed scene', async () => {
  const original = location.href;
  const restoreLayout = stubPlacementLayout();
  try {
    history.replaceState(null, '', '?scene=precomputed&drawer=controls');
    let emitSource: ((state: SourceState) => void) | undefined;
    let hasPlacement = false;
    const surface = document.createElement('div');
    surface.tabIndex = 0;
    openSessionMock.mockImplementation((host, _initial, _hud, onState, onSource) => {
      host.append(surface);
      emitSource = onSource;
      onState('ready');
      onSource({ kind: 'precomputed', state: 'loading' });
      return {
        engine: { getStats: () => ({ state: 'ready' }), dispose() {} },
        canvas: document.createElement('canvas'),
        surface,
        specimenSource: null,
        get hasPlacement() {
          return hasPlacement;
        },
        cancelPlacement: () => false,
        checkAfterFocus() {},
        revoke() {},
        apply() {},
        subscribeFrame: () => () => {},
        subscribeState: () => () => {},
        dispose() {
          surface.remove();
        },
      } as unknown as ReturnType<typeof openSession>;
    });
    render(<Workbench />);
    const controls = await screen.findByRole('button', { name: 'Controls' });
    fireEvent.click(screen.getByRole('button', { name: 'Close panel' }));
    expect(document.activeElement).toBe(controls);

    // Reopen panel and publish a placed source whose placement is no longer owned.
    fireEvent.click(controls);
    hasPlacement = false;
    act(() => {
      emitSource!({
        kind: 'placed',
        routes: [],
        placement: {
          id: undefined,
          place: null,
          active: false,
          message: '',
          error: '',
          blocked: false,
          feedbackRevision: 0,
          version: 'harbor-65',
          hasChanges: false,
          canUndo: false,
          begin: () => false,
          cancel: () => false,
          undo: () => false,
          reset: () => false,
        },
      });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close panel' }));
    expect(document.activeElement).toBe(controls);

    // Once owned again, closing the panel focuses the map surface.
    fireEvent.click(controls);
    hasPlacement = true;
    fireEvent.click(screen.getByRole('button', { name: 'Close panel' }));
    expect(document.activeElement).toBe(surface);
  } finally {
    restoreLayout();
    history.replaceState(null, '', original);
  }
});

it('keeps Workbench unavailable visible on Mermaid when unavailable source carries an error instead of saved text', async () => {
  const original = location.href;
  openSessionMock.mockImplementation((_host, _initial, _hud, onState, onSource) => {
    onState('failed');
    onSource({ kind: 'unavailable', error: 'Scene unavailable. Choose another scene preset.' });
    return {
      apply() {},
      dispose() {},
      ownsActiveScene: () => true,
    } as unknown as ReturnType<typeof openSession>;
  });
  try {
    history.replaceState(null, '', '?scene=mermaid-flowchart&drawer=closed');
    render(<Workbench />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Workbench unavailable');
    expect(alert.textContent).not.toContain('Open Controls to copy the source.');
  } finally {
    history.replaceState(null, '', original);
  }
});

it('shows Could not apply settings when switching away from a revoked Mermaid sheet fails while ready', async () => {
  const original = location.href;
  const apply = vi.fn<ReturnType<typeof openSession>['apply']>();
  openSessionMock.mockImplementation((_host, _initial, _hud, onState, onSource) => {
    onState('ready');
    onSource({ kind: 'unavailable', text: 'flowchart TD\nA --> B' });
    return {
      apply,
      dispose() {},
      ownsActiveScene: () => false,
    } as unknown as ReturnType<typeof openSession>;
  });
  try {
    history.replaceState(null, '', '?scene=mermaid-flowchart&drawer=controls');
    render(<Workbench />);
    await screen.findByLabelText('Mermaid source');
    const preset = screen.getByLabelText('Scene preset');
    apply.mockImplementationOnce(() => {
      throw new Error('Switch rejected');
    });
    fireEvent.change(preset, { target: { value: 'prisms-100' } });
    const alerts = await screen.findAllByRole('alert');
    const notice = alerts.find((element) => element.classList.contains('workbench-error'));
    expect(notice?.textContent).toContain('Could not apply settings');
    expect(notice?.textContent).toContain('Switch rejected');
  } finally {
    history.replaceState(null, '', original);
  }
});

it('recovers focus to Controls without flushSync warnings when Assets layout preview upload fails backend', async () => {
  const original = location.href;
  const restoreLayout = stubPlacementLayout();
  const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 240,
    bottom: 80,
    width: 240,
    height: 80,
    toJSON: () => ({}),
  });
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  let emitState: ((state: RenderBackendState) => void) | undefined;
  let emitSource: ((source: unknown) => void) | undefined;
  let specimenSource = { nodes: [], landmarks: [] };
  let failOnNextPreview = false;
  let triggeredFailure = false;
  const surface = document.createElement('div');
  surface.tabIndex = 0;
  openSessionMock.mockImplementation((host, _initial, _hud, onState, onSource) => {
    emitState = onState;
    emitSource = onSource as (source: unknown) => void;
    host.append(surface);
    onState('ready');
    onSource({ kind: 'placed', routes: [] });
    return {
      engine: {
        getStats: () => ({ state: triggeredFailure ? 'failed' : 'ready' }),
        specimens: [
          {
            id: 'prism',
            roles: ['node'],
            assembly: 'prism',
            variant: 'node',
            stage: 'base',
            footprint: [1, 1],
            heightEnvelope: 1,
          },
        ],
      },
      surface,
      get specimenSource() {
        return specimenSource;
      },
      hasPlacement: false,
      ownsActiveScene: () => true,
      apply() {},
      setPreviews(views: unknown[]) {
        if (views.length > 0 && failOnNextPreview) {
          failOnNextPreview = false;
          triggeredFailure = true;
          emitState!('failed');
        }
      },
      subscribeFrame: () => () => {},
      subscribeState: () => () => {},
      dispose() {
        surface.remove();
      },
    } as unknown as ReturnType<typeof openSession>;
  });
  try {
    history.replaceState(null, '', '?scene=prisms-100&drawer=assets');
    render(<Workbench />);
    const projection = await screen.findByLabelText('Preview projection');
    projection.focus();
    expect(document.activeElement).toBe(projection);

    failOnNextPreview = true;
    act(() => {
      specimenSource = { nodes: [], landmarks: [] };
      emitSource!({ kind: 'placed', routes: [] });
    });

    expect(triggeredFailure).toBe(true);
    const controls = screen.getByRole('button', { name: 'Controls' });
    expect(screen.queryByLabelText('Preview projection')).toBeNull();
    expect(document.activeElement).toBe(controls);
    const flushSyncWarnings = errorSpy.mock.calls.filter((args) =>
      args.some((arg) => String(arg).includes('flushSync')),
    );
    expect(flushSyncWarnings).toEqual([]);
  } finally {
    errorSpy.mockRestore();
    rectSpy.mockRestore();
    restoreLayout();
    history.replaceState(null, '', original);
  }
});

it('recovers focus across batched layout updates, clears armed recovery after flushSync, and avoids focusing a revoked graph surface', async () => {
  const original = location.href;
  const restoreLayout = stubPlacementLayout();
  const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 240,
    bottom: 80,
    width: 240,
    height: 80,
    toJSON: () => ({}),
  });
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  let emitState: ((state: RenderBackendState) => void) | undefined;
  let emitSource: ((source: unknown) => void) | undefined;
  let specimenSource = { nodes: [], landmarks: [] };
  let batchFailAndSource = false;
  let layoutApplyMode:
    'none' | 'null-and-throw' | 'backend-roundtrip' | 'duplicate-lost' | 'drakon' = 'none';
  let applyMode:
    'none' | 'lost-then-throw-queue' | 'unavailable-and-throw' | 'throw-only' | 'null-and-throw' =
    'none';
  let applyStep = 0;
  let backendState: RenderBackendState = 'ready';
  const surface = document.createElement('div');
  surface.tabIndex = 0;
  openSessionMock.mockImplementation((host, _initial, _hud, onState, onSource) => {
    emitState = (next) => {
      backendState = next;
      onState(next);
    };
    emitSource = onSource as (source: unknown) => void;
    host.append(surface);
    emitState('ready');
    emitSource({ kind: 'placed', routes: [] });
    return {
      engine: {
        getStats: () => ({ state: backendState }),
        specimens: [
          {
            id: 'prism',
            roles: ['node'],
            assembly: 'prism',
            variant: 'node',
            stage: 'base',
            footprint: [1, 1],
            heightEnvelope: 1,
          },
        ],
      },
      surface,
      get specimenSource() {
        return specimenSource;
      },
      hasPlacement: false,
      ownsActiveScene: () => true,
      apply() {
        if (applyMode === 'lost-then-throw-queue') {
          applyStep++;
          if (applyStep === 1) {
            // Queue a second settings change while applying.current === true so iteration 1 arms
            // restorePlacementFocus and iteration 2 triggers flushSync('lost') + throws.
            history.replaceState(null, '', '?scene=prisms-100&drawer=controls&mode=plan');
            window.dispatchEvent(new PopStateEvent('popstate'));
            return;
          }
          applyMode = 'none';
          emitState!('lost');
          throw new Error('queued apply failed');
        }
        if (applyMode === 'unavailable-and-throw') {
          applyMode = 'none';
          emitSource!({ kind: 'unavailable', error: 'scene lost during apply' });
          throw new Error('scene lost during apply');
        }
        if (applyMode === 'throw-only') {
          applyMode = 'none';
          throw new Error('second batched apply failed');
        }
        if (applyMode === 'null-and-throw') {
          applyMode = 'none';
          emitSource!(null);
          throw new Error('null source during layout apply');
        }
      },
      setPreviews(views: unknown[]) {
        if (views.length > 0 && batchFailAndSource) {
          batchFailAndSource = false;
          // Emit both state failure AND a subsequent placed source update inside layout effect.
          emitState!('failed');
          emitSource!({ kind: 'placed', routes: [] });
        } else if (views.length > 0 && layoutApplyMode === 'null-and-throw') {
          layoutApplyMode = 'none';
          applyMode = 'null-and-throw';
          history.replaceState(null, '', '?scene=prisms-100&drawer=assets&mode=plan');
          window.dispatchEvent(new PopStateEvent('popstate'));
        } else if (views.length > 0 && layoutApplyMode === 'backend-roundtrip') {
          layoutApplyMode = 'none';
          emitState!('lost');
          emitState!('ready');
        } else if (views.length > 0 && layoutApplyMode === 'duplicate-lost') {
          layoutApplyMode = 'none';
          emitState!('lost');
        } else if (views.length > 0 && layoutApplyMode === 'drakon') {
          layoutApplyMode = 'none';
          history.replaceState(null, '', '?scene=drakon&drawer=controls');
          window.dispatchEvent(new PopStateEvent('popstate'));
        }
      },
      subscribeFrame: () => () => {},
      subscribeState: () => () => {},
      dispose() {
        surface.remove();
      },
    } as unknown as ReturnType<typeof openSession>;
  });
  try {
    history.replaceState(null, '', '?scene=prisms-100&drawer=assets');
    render(<Workbench />);
    const projection = await screen.findByLabelText('Preview projection');
    projection.focus();
    expect(document.activeElement).toBe(projection);

    // 1. Batched backend='failed' + new placed source inside layout effect still recovers focus
    //    without pre-arming restorePlacementFocus via applyPending.
    batchFailAndSource = true;
    act(() => {
      specimenSource = { nodes: [], landmarks: [] };
      emitSource!({ kind: 'placed', routes: [] });
    });
    expect(batchFailAndSource).toBe(false);
    const controls = screen.getByRole('button', { name: 'Controls' });
    expect(document.activeElement).toBe(controls);

    // 2. SyncLane flushSync('lost') must preserve armed DefaultLane recovery for revoked source,
    //    and once committed must disarm recovery so a later 'ready' does NOT steal focus.
    act(() => {
      emitState!('ready');
    });
    const projection2 = await screen.findByLabelText('Preview projection');
    projection2.focus();
    expect(document.activeElement).toBe(projection2);
    act(() => {
      emitSource!({ kind: 'graph', state: { stage: 'revoked' } });
      emitState!('lost');
    });
    expect(document.activeElement).toBe(controls);
    controls.blur();
    expect(document.activeElement).toBe(document.body);
    act(() => {
      emitState!('ready');
    });
    expect(document.activeElement).toBe(document.body);

    // 3. Closing drawer on a revoked graph focuses Controls instead of unfocusable surface.
    surface.removeAttribute('tabindex');
    const closeBtn = screen.getByRole('button', { name: 'Close panel' });
    fireEvent.click(closeBtn);
    expect(document.activeElement).toBe(controls);

    // 4. Intervening flushSync('lost') during applying.current === true must NOT disarm
    //    restorePlacementFocus before applyPending's finally setSettings unmounts Assets.
    act(() => {
      emitSource!({ kind: 'placed', routes: [] });
      emitState!('ready');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Assets' }));
    const projection4 = await screen.findByLabelText('Preview projection');
    projection4.focus();
    expect(document.activeElement).toBe(projection4);
    applyMode = 'lost-then-throw-queue';
    applyStep = 0;
    act(() => {
      history.replaceState(null, '', '?scene=prisms-100&drawer=controls');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(applyStep).toBe(2);
    expect(document.activeElement).toBe(controls);

    // 5. Failing applyPending that emits a batched 'unavailable' source while focus is inside
    //    SOURCE_CONTROLS must still restore focus to Controls when React commits unmount.
    act(() => {
      emitSource!({ kind: 'placed', routes: [] });
      emitState!('ready');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Assets' }));
    const projection5 = await screen.findByLabelText('Preview projection');
    projection5.focus();
    expect(document.activeElement).toBe(projection5);
    applyMode = 'unavailable-and-throw';
    act(() => {
      history.replaceState(null, '', '?scene=prisms-100&drawer=assets&mode=plan');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(document.activeElement).toBe(controls);

    // 6. Second failing applyPending in the same React batch must NOT clear an armed
    //    restorePlacementFocus from an earlier update before commit unmounts Assets.
    act(() => {
      emitSource!({ kind: 'placed', routes: [] });
      emitState!('ready');
    });
    const projection6 = await screen.findByLabelText<HTMLSelectElement>('Preview projection');
    projection6.focus();
    expect(document.activeElement).toBe(projection6);
    act(() => {
      history.replaceState(null, '', '?scene=prisms-100&drawer=controls');
      window.dispatchEvent(new PopStateEvent('popstate'));
      applyMode = 'throw-only';
      history.replaceState(null, '', '?scene=prisms-100&drawer=controls&mode=plan');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(applyMode).toBe('none');
    expect(document.activeElement).toBe(controls);

    // 7. Failing applyPending entered inside layoutEffectDepth > 0 that emits deferred null
    //    source must still arm focus recovery without calling flushSync in useLayoutEffect
    //    and without pre-arming restorePlacementFocus via an earlier applyPending.
    act(() => {
      emitSource!({ kind: 'placed', routes: [] });
      emitState!('ready');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Assets' }));
    const projection7 = await screen.findByLabelText<HTMLSelectElement>('Preview projection');
    projection7.focus();
    expect(document.activeElement).toBe(projection7);
    layoutApplyMode = 'null-and-throw';
    act(() => {
      specimenSource = { nodes: [], landmarks: [] };
      emitSource!({ kind: 'placed', routes: [] });
    });
    expect(layoutApplyMode).toBe('none');
    expect(applyMode).toBe('none');
    expect(document.activeElement).toBe(controls);

    // 8. Deferred backend round-trip ('ready' -> 'lost' -> 'ready') inside layoutEffectDepth > 0
    //    triggered by a non-[backendVersion, settings, sourceVersion] render (metricsOpen toggle)
    //    must still commit the focus-recovery effect and disarm restorePlacementFocus so a later
    //    blur + unrelated update does not steal focus to Controls.
    act(() => {
      emitSource!({ kind: 'placed', routes: [] });
      emitState!('ready');
    });
    const projection8 = await screen.findByLabelText<HTMLSelectElement>('Preview projection');
    projection8.focus();
    expect(document.activeElement).toBe(projection8);
    layoutApplyMode = 'backend-roundtrip';
    specimenSource = { nodes: [], landmarks: [] };
    fireEvent.click(screen.getByRole('button', { name: 'Performance and state' }));
    expect(layoutApplyMode).toBe('none');
    expect(document.activeElement).toBe(projection8);
    projection8.blur();
    expect(document.activeElement).toBe(document.body);
    act(() => {
      emitSource!({ kind: 'placed', routes: [] });
    });
    expect(document.activeElement).toBe(document.body);

    // 9. Duplicate emitState('lost') (changed === false) inside layoutEffectDepth > 0 (triggered
    //    by a non-dependency metricsOpen toggle) must NOT arm stale recovery that steals focus on
    //    a later blur + unrelated source update, and a duplicate emitState('lost') in the same
    //    batch as a DefaultLane revocation must preserve recovery.
    act(() => {
      emitState!('lost');
    });
    projection8.focus();
    expect(document.activeElement).toBe(projection8);
    layoutApplyMode = 'duplicate-lost';
    specimenSource = { nodes: [], landmarks: [] };
    fireEvent.click(screen.getByRole('button', { name: 'Performance and state' }));
    expect(layoutApplyMode).toBe('none');
    expect(document.activeElement).toBe(projection8);
    projection8.blur();
    expect(document.activeElement).toBe(document.body);
    act(() => {
      emitSource!({ kind: 'placed', routes: [] });
    });
    expect(document.activeElement).toBe(document.body);
    projection8.focus();
    expect(document.activeElement).toBe(projection8);
    act(() => {
      emitSource!({ kind: 'graph', state: { stage: 'revoked' } });
      emitState!('lost');
    });
    expect(document.activeElement).toBe(controls);

    // 10. Entering applyPending targeting drakon inside layoutEffectDepth > 0 must avoid
    //     flushSync(() => setFitDrawer(...)) warnings.
    act(() => {
      emitSource!({ kind: 'placed', routes: [] });
      emitState!('ready');
    });
    layoutApplyMode = 'drakon';
    act(() => {
      specimenSource = { nodes: [], landmarks: [] };
      emitSource!({ kind: 'placed', routes: [] });
    });
    expect(layoutApplyMode).toBe('none');
    expect(controls.getAttribute('aria-expanded')).toBe('true');

    const flushSyncWarnings = errorSpy.mock.calls.filter((args) =>
      args.some((arg) => String(arg).includes('flushSync')),
    );
    expect(flushSyncWarnings).toEqual([]);
  } finally {
    errorSpy.mockRestore();
    rectSpy.mockRestore();
    restoreLayout();
    history.replaceState(null, '', original);
  }
});
