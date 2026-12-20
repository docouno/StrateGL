import assert from 'node:assert/strict';

export function checkMemoryReplay(memory) {
  assert(
    memory?.dumpComplete === true && memory.page.frames.length > 0,
    'Missing opening memory replay',
  );
  assert.deepEqual(memory.errors, []);
  assert(
    memory.peakRss.some((s) => s.page && s.bytes > 0),
    'Missing memory high-water mark',
  );
}

export function checkMapPresentation(p) {
  assert(
    p &&
      Number.isFinite(p.elapsedMs) &&
      p.elapsedMs > 0 &&
      (p.presentedUs - p.startUs) / 1000 === p.elapsedMs,
    'Missing or inconsistent map presentation',
  );
}
