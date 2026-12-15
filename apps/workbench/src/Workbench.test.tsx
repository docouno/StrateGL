import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GraphState, RenderBackendState } from 'strategl';
import type * as Benchmark from './benchmark.js';
import { Controls } from './Controls.js';
import { PerfMonitor } from './perf-monitor.js';
import type { openSession } from './session.js';
import { defaultSettings, type Settings } from './settings.js';
import { Workbench } from './Workbench.js';

const openSessionMock = vi.fn<typeof openSession>();
vi.mock('./session.js', () => ({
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
    openSessionMock.mockImplementation((_host, _initial, _hud, onState, onGraph) => {
      onState('ready');
      onGraph({ stage: 'ready', execution: 'main' } as GraphState);
      return {
        engine: { getStats: () => ({ state: 'ready' }) },
        isGraph: true,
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
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ mode: 'plan' }));
  });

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
    openSessionMock.mockImplementation(
      (
        _host: HTMLElement,
        _initial: Settings,
        _hud: PerfMonitor,
        onState: (state: RenderBackendState) => void,
        onGraph: (state: GraphState | null) => void,
      ) => {
        onState('ready');
        onGraph(null);
        return {
          engine: { getStats: () => ({ state: 'ready' }), dispose() {} },
          canvas: document.createElement('canvas'),
          surface: document.createElement('div'),
          specimenSource,
          isGraph: true,
          revoke() {},
          apply() {},
          subscribeFrame: () => () => {},
          subscribeState: () => () => {},
          dispose() {},
        } as unknown as ReturnType<typeof openSession>;
      },
    );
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
        isGraph={true}
        graph={null}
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
    let emitMapState: ((state: 'loading' | 'ready' | 'error' | null) => void) | undefined;
    openSessionMock.mockImplementation(
      (
        _host: HTMLElement,
        _initial: Settings,
        _hud: PerfMonitor,
        onState: (state: RenderBackendState) => void,
        _onGraph: (state: GraphState | null) => void,
        onMapState?: (state: 'loading' | 'ready' | 'error' | null) => void,
      ) => {
        emitState = onState;
        emitMapState = onMapState;
        onState('ready');
        onMapState?.('loading');
        return {
          engine: { getStats: () => ({ state: 'ready' }), dispose() {} },
          canvas: document.createElement('canvas'),
          surface: document.createElement('div'),
          specimenSource: null,
          isGraph: false,
          revoke() {},
          apply() {},
          subscribeFrame: () => () => {},
          subscribeState: () => () => {},
          dispose() {},
        } as unknown as ReturnType<typeof openSession>;
      },
    );
    render(<Workbench />);
    expect(
      await screen.findByText('Specimens will appear when the precomputed overview is ready.'),
    ).toBeTruthy();
    expect(emitMapState).toBeTypeOf('function');
    expect(emitState).toBeTypeOf('function');

    // Switch to Controls tab inside <Workbench /> to verify real state transitions end-to-end.
    fireEvent.click(screen.getByRole('button', { name: 'Controls' }));
    const runBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Run benchmark' });
    expect(runBtn.disabled).toBe(false);
    expect(runBtn.getAttribute('aria-disabled')).toBe('true');
    runBtn.focus();
    expect(document.activeElement).toBe(runBtn);

    // Map error clears loading state so Run benchmark becomes truly disabled.
    act(() => {
      emitMapState!('error');
    });
    expect(runBtn.disabled).toBe(true);
    expect(runBtn.getAttribute('aria-disabled')).toBeNull();

    // Map reset to null re-enters loading while backend is ready.
    act(() => {
      emitMapState!(null);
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
