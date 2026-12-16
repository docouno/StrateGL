import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { PyramidNavigation, PyramidRevealResult } from 'strategl';
import { afterEach, expect, it, vi } from 'vitest';
import { MapActions } from './MapActions.js';

afterEach(cleanup);

it('ignores a superseded result and leaves DOM focus alone after the user leaves the form', async () => {
  const reveal = vi.fn<PyramidNavigation['reveal']>();
  const onFocused = vi.fn();
  const waiting: ((value: PyramidRevealResult) => void)[] = [];
  reveal.mockImplementation(() => new Promise((resolve) => waiting.push(resolve)));
  render(
    <MapActions
      navigation={{ reveal, retry: vi.fn(), loadEntityEdges: vi.fn(), setEdgeHighlight: vi.fn() }}
      partial={false}
      onFocused={onFocused}
      onReopen={vi.fn()}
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
