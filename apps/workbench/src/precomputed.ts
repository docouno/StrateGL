import type { PyramidRef, PyramidSource } from 'strategl/layout';

export const overviewLimits = { maxBytes: 2_097_152, maxRecords: 32_768 };
export const overviewFile = 'assets/precomputed.bin';

export function precomputedScene() {
  const descriptor = document.querySelector<HTMLScriptElement>('#precomputed-root');
  if (!descriptor) {
    throw new Error('Missing precomputed map descriptor');
  }
  const root = JSON.parse(descriptor.textContent) as PyramidRef;
  const source: PyramidSource = {
    root,
    async loadChildren(ref, signal) {
      if (ref.partId !== root.partId) {
        throw new Error('Detail requests are disabled');
      }
      const response = await fetch('/' + overviewFile, { signal, cache: 'no-store' });
      if (!response.ok) {
        throw new Error('Overview unavailable (' + response.status + ')');
      }
      return response.arrayBuffer();
    },
  };
  return { source, limits: overviewLimits };
}
