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

it('waits for the run to finish before checking for the report', async () => {
  const download = { waitFor: vi.fn() };
  const cancel = { waitFor: vi.fn(), click: vi.fn() };
  const onFailure = vi.fn();
  await waitForReport(download, cancel, onFailure);
  expect(cancel.waitFor).toHaveBeenCalledWith({ state: 'detached', timeout: 90 * 60_000 });
  expect(download.waitFor).toHaveBeenCalledWith({ timeout: 1_000 });
  expect(cancel.click).not.toHaveBeenCalled();
  expect(onFailure).not.toHaveBeenCalled();
});

it('cancels a stalled transport and waits for the partial report', async () => {
  const download = { waitFor: vi.fn() };
  const cancel = {
    waitFor: vi.fn().mockRejectedValue(timeout),
    click: vi.fn().mockResolvedValue(undefined),
  };
  const onFailure = vi.fn();
  await waitForReport(download, cancel, onFailure);
  expect(onFailure).toHaveBeenCalledOnce();
  expect(cancel.click).toHaveBeenCalledWith({ timeout: 15_000 });
  expect(download.waitFor).toHaveBeenCalledWith({ timeout: 30_000 });
});

it('reports the local diagnostic as soon as a run ends without a report', async () => {
  const download = { waitFor: vi.fn().mockRejectedValue(timeout) };
  const cancel = { waitFor: vi.fn(), click: vi.fn() };
  const diagnostic = 'Failed to load the benchmark module';
  await expect(
    waitForReport(download, cancel, vi.fn(), () => Promise.resolve(diagnostic)),
  ).rejects.toThrow(diagnostic);
  expect(download.waitFor).toHaveBeenCalledExactlyOnceWith({ timeout: 1_000 });
  expect(cancel.click).not.toHaveBeenCalled();
});

it.each(['run', 'report'])('propagates page closure while waiting for the %s', async (stage) => {
  const error = new Error('Page closed');
  const download = { waitFor: vi.fn() };
  const cancel = { waitFor: vi.fn(), click: vi.fn() };
  const readDiagnostic = vi.fn();
  const closed = stage === 'run' ? cancel : download;
  closed.waitFor.mockRejectedValue(error);
  await expect(waitForReport(download, cancel, vi.fn(), readDiagnostic)).rejects.toBe(error);
  expect(cancel.click).not.toHaveBeenCalled();
  expect(readDiagnostic).not.toHaveBeenCalled();
  expect(download.waitFor).toHaveBeenCalledTimes(stage === 'run' ? 0 : 1);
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
