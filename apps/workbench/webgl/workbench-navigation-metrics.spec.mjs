import { expect, test } from '@playwright/test';
import { checkCoverage, packetAvailability } from '../benchmark/navigation-metrics-coverage.mjs';

test('requires a completed client read for every expansion in this installation', () => {
  const packets = packetAvailability([
    {
      requests: [
        { installation: 1, id: 1, partId: 0 },
        { installation: 1, id: 3, partId: 1 },
      ],
      deliveries: [{ id: 1, order: 2 }],
    },
    {
      requests: [
        { installation: 1, id: 5, partId: 2 }, // failed
        { installation: 1, id: 6, partId: 2 }, // retry
        { installation: 1, id: 8, partId: 2 }, // reread after eviction
        { installation: 2, id: 9, partId: 0 },
        { installation: 2, id: 11, partId: 1 },
      ],
      deliveries: [
        { id: 3, order: 4 },
        { id: 6, order: 7 },
        { id: 9, order: 10 },
        { id: 11, order: 12 },
        { id: 8, order: 13 }, // stale delivery from the first installation
      ],
    },
  ]);
  // The terminal and its promoted peak have the same visible footprint.
  const region = (partId) => ({
    partId,
    bounds: { minU: 0, minV: 0, minZ: 0, maxU: 5, maxV: 5, maxHeightZ: 1 },
    runs: [[partId, 0, 1, 1, 1, 2, 1, -1]],
  });
  const peak = [2, 0, 1, 1, 1];
  const terminal = { ...region(2), runs: [], peak, objects: [peak] };
  const root = { ...region(0), children: [{ ...region(1), children: [terminal] }] };
  function draw(throughRead, kind, installation = 1) {
    const frame = {
      mode: 'plan',
      pose: { centerU: 0, centerV: 0, zoom: 16 },
      installation,
      throughRead,
    };
    const x = { root: 0, child: 1, peak: 0, exact: 2 }[kind];
    const side = { instances: 1, buffers: [1], draws: [kind === 'peak' ? 2 : 0, 0, 1, 6] };
    const handle = { kind: 'volume', object: kind === 'peak' || kind === 'exact' };
    const geometry = new Map([[1, { handle, anchors: [x, 0, 1, 1, 1] }]]);
    checkCoverage(frame, side, geometry, root, () => null, null, packets(frame));
  }
  draw(3, 'child');
  expect(() => draw(3, 'peak')).toThrow('Incomplete or overlapping coverage');
  draw(5, 'peak');
  expect(() => draw(5, 'exact')).toThrow('Incomplete or overlapping coverage');
  expect(() => draw(6, 'exact')).toThrow('Incomplete or overlapping coverage');
  draw(7, 'exact');
  expect(() => draw(8, 'exact')).toThrow('Incomplete or overlapping coverage');
  expect(() => draw(9, 'root', 2)).toThrow('Missing root delivery');
  draw(10, 'child', 2);
  expect(() => draw(11, 'peak', 2)).toThrow('Incomplete or overlapping coverage');
  draw(12, 'peak', 2);
  expect(() => draw(13, 'exact', 2)).toThrow('Incomplete or overlapping coverage');
});
