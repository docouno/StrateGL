import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { mount, type Engine, type PlanDiagram, type RenderBackendState } from 'strategl';
import { layoutDiagram } from 'strategl/layout';
import { Workbench } from './Workbench';

vi.mock(import('strategl'), async (original) => ({
  ...(await original()),
  mount: vi.fn<typeof mount>(),
}));

const original = location.href;
afterEach(() => {
  cleanup();
  vi.mocked(mount).mockReset();
  history.replaceState(null, '', original);
});

async function session(failure: 'before' | 'after' | 'failed' | 'unknown' | 'foreign') {
  const highlight = vi.fn();
  const flyTo = vi.fn();
  const descriptions: string[] = [];
  vi.mocked(mount).mockImplementation((host, options) => {
    // A global description callback would also require map hierarchy
    // positions on every pointer selection.
    expect(options.accessibility?.describeTarget).toBeUndefined();
    host.append(document.createElement('canvas'));
    let state: RenderBackendState = 'ready';
    let current = options.scene as PlanDiagram | null;
    const interaction = {
      subscribe: () => () => {},
      getTarget(id: string) {
        return current &&
          (current.containerId === id || current.steps.some((step) => step.id === id))
          ? {
              kind: current.containerId === id ? 'container' : 'node',
              storage: 'snapshot',
              containerId: current.containerId,
              bounds: { minU: 0, minV: 0, maxU: 3, maxV: 1 },
            }
          : null;
      },
      focusedId: 'apply',
      selection: ['apply'],
    };
    return {
      getStats: () => ({ state, frameId: 0 }),
      interaction,
      flyTo,
      setDiagramHighlight: highlight,
      setScene(next: PlanDiagram | null) {
        if (!next) {
          current = null;
          return;
        }
        if (failure === 'before') {
          // Reject a real unsupported title before publishing the replacement.
          layoutDiagram(next, (layout) => ({
            ...layout,
            steps: layout.steps.map((s) => (s.id === 'apply' ? { ...s, text: '🙂' } : s)),
          }));
        }
        current = failure === 'foreign' ? { ...next, containerId: 'other' } : next;
        descriptions.push(current.steps.find((s) => s.id === 'apply')!.text);
        if (failure === 'failed') {
          state = 'failed';
          options.onStateChange!(state);
        }
        if (failure === 'unknown') {
          current = null;
        }
        throw new Error('test observer');
      },
      dispose() {},
    } as unknown as Engine;
  });
  history.replaceState(null, '', '?scene=routed-plan&drawer=controls');
  render(<Workbench />);
  const control = (name: string) => screen.getByRole('button', { name });
  fireEvent.click(await screen.findByRole('button', { name: 'Yes' }));
  fireEvent.click(control('Switch to B'));
  return { highlight, descriptions, control, flyTo };
}

it('keeps the previous sheet and its requested path on rejected geometry', async () => {
  const { highlight, descriptions, control, flyTo } = await session('before');
  expect(screen.getByRole('alert').textContent).toMatch(/Edit rejected.*unsupported/i);
  expect(control('Yes').getAttribute('aria-pressed')).toBe('true');
  expect(control('Skip')).toBeTruthy();
  expect(flyTo).toHaveBeenCalledOnce();
  expect(descriptions).toEqual([]);
  fireEvent.click(control('No'));
  expect(highlight).toHaveBeenLastCalledWith(['check-skip', 'skip-join', 'join-end']);
});

it('publishes the installed steps and traces the new path after a failed notification', async () => {
  const { highlight, descriptions, control, flyTo } = await session('after');
  expect(screen.getByRole('alert').textContent).toMatch(/Notification failed.*test observer/);
  expect(descriptions).toEqual(['Apply the reviewed changes']);
  expect(control('Clear').getAttribute('aria-pressed')).toBe('true');
  expect(control('Hold for review')).toBeTruthy();
  expect(flyTo).toHaveBeenCalledTimes(2);
  fireEvent.click(control('No'));
  expect(highlight).toHaveBeenLastCalledWith(['check-hold', 'hold-join', 'join-end']);
});

it.each(['unknown', 'foreign', 'failed'] as const)(
  'withdraws actions when the sheet is %s',
  async (failure) => {
    const { highlight, control } = await session(failure);
    expect(screen.getByText('Diagram unavailable.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Switch to A' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Trace path' })).toBeNull();
    expect((control('Run benchmark') as HTMLButtonElement).disabled).toBe(true);
    expect(highlight).toHaveBeenCalledOnce();
  },
);
