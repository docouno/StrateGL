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

export function checkMapPresentation(phase) {
  const p = phase?.presentation;
  assert(
    p &&
      Number.isSafeInteger(p.sequence?.source_id) &&
      Number.isSafeInteger(p.sequence?.sequence_number) &&
      Number.isSafeInteger(p.rendererPid) &&
      typeof p.animationId === 'string' &&
      p.animationId.length > 0 &&
      Number.isFinite(p.startUs) &&
      Number.isFinite(p.submittedUs) &&
      Number.isFinite(p.presentedUs) &&
      p.startUs === phase.marksUs?.start &&
      p.submittedUs === phase.marksUs?.['draw:' + phase.frameId] &&
      p.startUs < p.submittedUs &&
      p.submittedUs < p.presentedUs &&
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
