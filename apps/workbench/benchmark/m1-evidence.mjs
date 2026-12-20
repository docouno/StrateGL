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

export function checkMapReplay({ storage, revocation }) {
  for (const name of [
    'initial',
    'initialCheck',
    'replacement',
    'replacementCheck',
    'revokeAndDispose',
  ]) {
    const phase = storage?.phases?.[name];
    assert(
      phase?.samples?.length &&
        (phase.dumpAttempts === 1 || phase.dumpAttempts === 2) &&
        phase.rendererPeakRssBytes > 0 &&
        phase.gl,
      'Missing map memory evidence for ' + name,
    );
  }
  assert.equal(revocation?.disposed?.bytes, 0, 'Map still owns WebGL storage');
}
