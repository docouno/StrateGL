import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PyramidNavigation, PyramidRevealResult } from 'strategl';
import { afterEach, expect, it, vi } from 'vitest';
import { PerfMonitor } from './perf-monitor.js';
import { MapActions } from './MapActions.js';
import { useMapActions } from './use-map-actions.js';

afterEach(cleanup);

const monitor = new PerfMonitor();

function Panel({
  navigation,
  onFocused = vi.fn(),
  hidden = false,
}: {
  navigation: PyramidNavigation | null;
  onFocused?: () => void;
  hidden?: boolean;
}) {
  const actions = useMapActions(navigation);
  return hidden ? null : (
    <MapActions
      actions={actions}
      partial={false}
      onFocused={onFocused}
      onReopen={vi.fn()}
      disabled={false}
      monitor={monitor}
      sceneFrameId={0}
    />
  );
}

it('keeps a pending jump with the map but leaves focus ownership with the original form', async () => {
  const navigation = map();
  const onFocused = vi.fn();
  let finish!: (result: PyramidRevealResult) => void;
  navigation.reveal.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const panel = render(<Panel navigation={navigation} onFocused={onFocused} />);
  fireEvent.change(screen.getByLabelText('Map ID'), { target: { value: 'n13' } });
  fireEvent.click(screen.getByText('Go'));
  const signal = navigation.reveal.mock.calls[0]![1]!.signal!;
  panel.rerender(<Panel navigation={navigation} hidden />);
  await Promise.resolve();
  expect(signal.aborted).toBe(false);
  panel.rerender(<Panel navigation={navigation} onFocused={onFocused} />);
  screen.getByLabelText('Map ID').focus();
  expect(screen.getByRole('status').textContent).toBe('Finding target…');
  await act(() => Promise.resolve(finish('focused')));
  expect(screen.getByRole('status').textContent).toBe('Map target focused.');
  expect(onFocused).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Map ID'), { target: { value: 'n14' } });
  fireEvent.click(screen.getByText('Go'));
  panel.rerender(<Panel navigation={map()} />);
  await Promise.resolve();
  expect(navigation.reveal.mock.calls[1]![1]!.signal!.aborted).toBe(true);
  expect(screen.queryByRole('status')).toBeNull();
});

it('ignores a superseded result and leaves DOM focus alone after the user leaves the form', async () => {
  const reveal = vi.fn<PyramidNavigation['reveal']>();
  const onFocused = vi.fn();
  const waiting: ((value: PyramidRevealResult) => void)[] = [];
  reveal.mockImplementation(() => new Promise((resolve) => waiting.push(resolve)));
  render(
    <Panel
      navigation={{ reveal, retry: vi.fn(), loadEntityEdges: vi.fn(), setEdgeHighlight: vi.fn() }}
      onFocused={onFocused}
    />,
  );
  const field = screen.getByLabelText('Map ID');
  field.focus();
  for (const id of ['one', 'two']) {
    fireEvent.change(field, { target: { value: id } });
    fireEvent.click(screen.getByText('Go'));
  }
  expect(reveal.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  await act(() => Promise.resolve(waiting[0]!('focused')));
  expect(screen.getByRole('status').textContent).toBe('Finding target…');
  const other = screen.getByText('Reopen map');
  other.focus();
  await act(() => Promise.resolve(waiting[1]!('focused')));
  expect(document.activeElement).toBe(other);
  expect(onFocused).not.toHaveBeenCalled();
});

const a = { entityId: 'a', terminal: 0, portId: 'east' };
const b = { entityId: 'b', terminal: 1, portId: 'west' };
const row = { id: 'ab', directed: false, source: a, target: b };

function map() {
  return {
    loadEntityEdges: vi.fn<PyramidNavigation['loadEntityEdges']>(),
    reveal: vi.fn<PyramidNavigation['reveal']>().mockResolvedValue('focused'),
    retry: vi.fn(),
    setEdgeHighlight: vi.fn<PyramidNavigation['setEdgeHighlight']>(),
  };
}

it('preserves the pending status of a new jump from the previous cancellation', () => {
  const navigation = map();
  navigation.reveal.mockImplementation(() => new Promise(() => {}));
  render(<Panel navigation={navigation} />);
  const field = screen.getByLabelText('Map ID');
  const go = screen.getByText('Go');
  fireEvent.change(field, { target: { value: 'first' } });
  fireEvent.click(go);
  const previous = navigation.reveal.mock.calls[0]![1]!.signal!;
  previous.addEventListener('abort', () => go.click());
  fireEvent.change(field, { target: { value: 'second' } });
  expect(navigation.reveal.mock.calls[1]![0]).toBe('second');
  expect(screen.getByRole('status').textContent).toBe('Finding target…');
});

it.each([false, true])(
  'follows the accepted opposite endpoint of an incoming undirected edge, loop=%s',
  async (loop) => {
    const navigation = map();
    const edge = { ...row, target: loop ? { ...a, portId: 'west' } : b };
    navigation.loadEntityEdges.mockResolvedValue({
      status: 'page',
      edges: [edge],
      complete: true,
      continuation: null,
    });
    render(<Panel navigation={navigation} />);
    fireEvent.change(screen.getByLabelText('Map ID'), { target: { value: edge.target.entityId } });
    fireEvent.click(screen.getByText('List edges'));
    fireEvent.click(
      await screen.findByRole('button', {
        name: loop ? 'ab · a.east — a.west' : 'ab · a.east — b.west',
      }),
    );
    expect(navigation.setEdgeHighlight.mock.calls[0]![0]).toBe(edge);
    expect(navigation.reveal).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Go to a'));
    await screen.findByText('Map target focused.');
    expect(navigation.reveal.mock.calls[0]![0]).toBe(edge.source);
    expect(navigation.loadEntityEdges).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Off'));
    expect(navigation.setEdgeHighlight).toHaveBeenLastCalledWith(null);
  },
);

it('finishes navigation without taking DOM focus when the trace button goes away', async () => {
  const navigation = map();
  navigation.loadEntityEdges.mockResolvedValue({ status: 'found', edge: row });
  const onFocused = vi.fn();
  let finish!: (result: PyramidRevealResult) => void;
  navigation.reveal.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  render(<Panel navigation={navigation} onFocused={onFocused} />);
  const field = screen.getByLabelText('Edge ID');
  fireEvent.change(field, { target: { value: row.id } });
  fireEvent.click(screen.getByText('Find edge'));
  fireEvent.click(await screen.findByText('ab · a.east — b.west'));
  fireEvent.click(screen.getByText('Go to b'));
  fireEvent.click(screen.getByText('Off'));
  expect(screen.queryByText('Go to b')).toBeNull();
  field.focus();
  await act(() => Promise.resolve(finish('focused')));
  expect(screen.getByRole('status').textContent).toBe('Map target focused.');
  expect(document.activeElement).toBe(field);
  expect(onFocused).not.toHaveBeenCalled();
});

it('retries the same failed lookup, retains the selection separately and resets on replacement', async () => {
  const navigation = map();
  navigation.loadEntityEdges
    .mockResolvedValueOnce({ status: 'error', error: new Error('Unreadable response') })
    .mockResolvedValueOnce({ status: 'found', edge: row })
    .mockResolvedValueOnce({ status: 'missing' })
    .mockImplementationOnce(() => new Promise(() => {}));
  const panel = render(<Panel navigation={navigation} />);
  const field = screen.getByLabelText('Edge ID');
  fireEvent.change(field, { target: { value: 'ab' } });
  fireEvent.click(screen.getByText('Find edge'));
  await screen.findByText('Unreadable response');
  fireEvent.change(field, { target: { value: 'other' } });
  fireEvent.click(screen.getByText('Retry edges'));
  const button = await screen.findByRole('button', { name: 'ab · a.east — b.west' });
  expect(navigation.loadEntityEdges.mock.calls[1]![0]).toEqual({ kind: 'edge', edgeId: 'ab' });
  expect(navigation.setEdgeHighlight).not.toHaveBeenCalled();
  fireEvent.click(button);
  fireEvent.click(screen.getByText('Find edge'));
  await screen.findByText('No edge found for this ID.');
  expect(screen.getByText('Go to b')).toBeTruthy();
  fireEvent.click(screen.getByText('Find edge'));
  expect(screen.getByText('Loading edges…')).toBeTruthy();
  panel.rerender(<Panel navigation={map()} />);
  expect(screen.queryByText('Go to b')).toBeNull();
  expect(screen.queryByText('Loading edges…')).toBeNull();
  await Promise.resolve();
  expect(navigation.loadEntityEdges.mock.calls.at(-1)![1]!.signal!.aborted).toBe(true);
});
