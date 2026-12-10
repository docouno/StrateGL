// @vitest-environment node
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { buildDigest, confirmDisplay, displayVerdict, waitForReport } from '../benchmark/driver.js';

it('identifies measured content independently of request order or Git state', () => {
  const served = new Map([
    ['/index.html', 'aaa'],
    ['/assets/main.js', 'bbb'],
  ]);
  const result = buildDigest(served);
  expect(buildDigest(new Map([...served].reverse()))).toBe(result);
  served.set('/assets/main.js', 'ccc');
  expect(buildDigest(served)).not.toBe(result);
});

const timeout = Object.assign(new Error('no response'), { name: 'TimeoutError' });

it('leaves time for a complete diagnostic on a slow GPU', async () => {
  const waitFor = vi.fn().mockResolvedValue(undefined);
  const click = vi.fn();
  const onFailure = vi.fn();
  await waitForReport({ waitFor }, { click }, onFailure);
  expect(waitFor).toHaveBeenCalledWith({ timeout: 90 * 60_000 });
  expect(click).not.toHaveBeenCalled();
  expect(onFailure).not.toHaveBeenCalled();
});

it('cancels a stalled transport and waits for the partial report', async () => {
  const download = { waitFor: vi.fn().mockRejectedValueOnce(timeout).mockResolvedValue(undefined) };
  const cancel = { click: vi.fn().mockResolvedValue(undefined) };
  const onFailure = vi.fn();
  await waitForReport(download, cancel, onFailure);
  expect(cancel.click).toHaveBeenCalledOnce();
  expect(onFailure).toHaveBeenCalledOnce();
  expect(download.waitFor).toHaveBeenCalledTimes(2);
});

it.each([
  ['yes\n', 'unchanged', 'pass'],
  ['no\n', 'changed', 'invalid'],
  ['', 'unconfirmed', 'unverified'],
  ['unknown\n', 'unconfirmed', 'unverified'],
])('records the post-run operator answer %j', async (answer, display, status) => {
  const input = new PassThrough();
  const output = new PassThrough({ encoding: 'utf8' });
  const response = confirmDisplay(input, output, 'native', 120);
  expect(output.read()).toContain('entire Workbench frame visible');
  input.end(answer);
  const confirmation = await response;
  expect(confirmation).toBe(display);
  expect(displayVerdict('pass', [], confirmation)).toMatchObject({
    status,
    entireFrameConfirmed: answer === 'yes\n',
  });
  expect(displayVerdict('fail', ['missed threshold'], confirmation).reasons).toContain(
    'missed threshold',
  );
});
