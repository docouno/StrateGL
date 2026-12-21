import { expect, test } from '@playwright/test';
import { trackStorage } from '../benchmark/gl-memory.mjs';
import {
  checkCoverage,
  packetAvailability,
  releasePage,
  residentPages,
} from '../benchmark/navigation-metrics-coverage.mjs';
import { observeNavigation } from '../benchmark/navigation-metrics-page.mjs';
import { delivery, limits } from './pyramid-fixture.js';
import { mountRenderer } from './renderer-fixture.js';
import { rendered, runtimePage } from './runtime-fixture.js';

test('separates summary blocks from object pages even for one instance', async ({ page }) => {
  await page.addInitScript(trackStorage);
  await page.addInitScript(observeNavigation);
  await mountRenderer(page);
  const kinds = await page.evaluate(async () => {
    const lab = window.renderLab;
    await lab.ready;
    lab.backend.setTemplate('box', lab.box());
    lab.backend.setMaterialAtlas(lab.atlas());
    const one = lab.volume([0, 0, 0, 1, 1, 1], [1, 0, 0, 0]);
    const two = lab.volume([0, 0, 0, 1, 1, 1, 2, 0, 0, 1, 1, 1], [1, 0, 0, 0, 0, 1, 0, 0]);
    lab.backend.setChunk(
      'summary',
      lab.chunk([
        one,
        { ...one, material: ['plain'] },
        two,
        { ...two, material: ['plain', 'glow'] },
      ]),
    );
    return JSON.parse(window.__takeNavigationMeasurements())
      .writes.filter((write) => write.method === 'bufferData' && write.handle.kind === 'volume')
      .map((write) => write.handle.object);
  });
  expect(kinds).toEqual([false, true, false, true]);
});

for (const kind of ['snapshot', 'map']) {
  test('counts only the first scene view after initializing a ' + kind, async ({ page }) => {
    await runtimePage(page);
    await page.evaluate(trackStorage);
    await page.evaluate(observeNavigation);
    await page.evaluate(
      ({ map, limits }) => {
        const lab = window.runtimeLab;
        window.journey = { pose: () => null };
        const engine = lab.mount({
          scene: map
            ? {
                source: {
                  root: map.root,
                  loadPart: async () => Uint8Array.from(map.bytes).buffer,
                  locate: async () => null,
                  loadEntityEdges: async () => {
                    throw new Error('Unexpected edge request');
                  },
                },
                cache: map.cache,
                limits,
              }
            : lab.layout.packScene(lab.scene()),
          ...(map && { lod: { maxInstances: 32000 } }),
          onFrame() {
            window.__measureNavigation({ type: 'frame', stats: engine.getStats() });
          },
        });
        window.__measureNavigation({ type: 'mount', engine });
      },
      { map: kind === 'map' ? delivery() : null, limits },
    );
    await rendered(page);
    const first = await page.evaluate(
      () => JSON.parse(window.__takeNavigationMeasurements()).frames[0],
    );
    expect(first.submitted).toBeGreaterThan(0);
    expect(first.views).toHaveLength(1);
    expect(first.views[0].instances).toBe(first.submitted);
  });
}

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
  const peak = { id: 'a', box: [2, 0, 1, 1, 1] };
  const terminal = { ...region(2), runs: [], peak, objects: [peak.box] };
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
    const handle = { installation, kind: 'volume', object: kind === 'peak' || kind === 'exact' };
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

test('tracks a terminal across a reversal until its buffer is released', () => {
  const bounds = { minU: 0, minV: 0, minZ: 0, maxU: 5, maxV: 5, maxHeightZ: 1 };
  const peak = { id: 'a', box: [2, 0, 1, 1, 1] };
  const terminal = { partId: 1, bounds, runs: [], peak, objects: [peak.box] };
  const root = { partId: 0, bounds, runs: [], children: [terminal] };
  const geometry = new Map();
  const owner = residentPages(root, 'plan', null, geometry);
  function upload(id, offset) {
    const handle = { id, installation: 1, kind: 'volume', object: true };
    geometry.set(id, { handle, anchors: [offset, 0, 1, 1, 1] });
  }
  function draw(id, centerU, origin, installation = 1) {
    const frame = { installation, mode: 'plan', pose: { centerU, centerV: 0, zoom: 16 } };
    const side = { instances: 1, buffers: [id], draws: [origin - centerU, 0, 1, 6] };
    checkCoverage(frame, side, geometry, root, owner, null, () => true);
  }
  upload(1, 2);
  draw(1, 0, 0);
  upload(2, 0);
  draw(2, 1, 2); // Same footprint on the summary side.
  draw(1, 2, 0);
  draw(2, 1, 2);
  upload(3, 2);
  draw(1, 0, 0);
  expect(() => releasePage(geometry, 3, 1)).toThrow('Never submitted geometry buffer 3');
  expect(() => draw(3, 0, 0)).toThrow('Reuploaded a resident object page');
  geometry.delete(3);
  // Identical packet coordinates cannot justify carrying an old page across installations.
  expect(() => draw(1, 0, 0, 2)).toThrow('Drew geometry from another installation');
  expect(() => releasePage(geometry, 1, 2)).toThrow('Retained geometry across installations');
  expect(releasePage(geometry, 1, 1)).toBeNull();
  upload(4, 2);
  draw(4, 0, 0);
  expect(() => draw(4, 0, 1)).toThrow('Moved a resident object page');
});

test('tracks ground, peak and block buffers outside the selected path until release', () => {
  const bounds = { minU: 0, minV: 0, minZ: 0, maxU: 5, maxV: 5, maxHeightZ: 1 };
  const leaf = {
    partId: 2,
    bounds,
    ground: [0, 0, 5, 5, 0],
    peak: { id: 'a', box: [2, 0, 1, 1, 1] },
    runs: [[1, 0, 1, 1, 1, 2, 2, -1]],
  };
  const group = { partId: 1, bounds, runs: [], children: [leaf] };
  const root = { partId: 0, bounds, runs: [], children: [group] };
  const geometry = new Map();
  const owner = residentPages(root, 'plan', null, geometry);
  const frame = { mode: 'plan', pose: { centerU: 0, centerV: 0, zoom: 16 } };
  function upload(id) {
    geometry.set(id, { handle: { kind: 'ground' }, anchors: [0, 0, 5, 5] });
    geometry.set(id + 1, { handle: { kind: 'perimeter', field: id } });
    geometry.set(id + 2, { handle: { kind: 'volume', object: true }, anchors: [0, 0, 1, 1, 1] });
    geometry.set(id + 3, { handle: { kind: 'volume' }, anchors: [1, 0, 1, 1, 1] });
  }
  function draw(field, peak, block) {
    const side = {
      instances: 7,
      buffers: [field, field + 1, peak, block],
      draws: [0, 0, 1, 6, 0, 0, 4, 6, 2, 0, 1, 6, 0, 0, 1, 12],
    };
    checkCoverage(frame, side, geometry, root, owner, null, () => true);
  }
  upload(1);
  draw(1, 3, 4);
  upload(5);
  expect(() => draw(5, 3, 4)).toThrow('Reuploaded a resident ground page');
  expect(() => draw(1, 7, 4)).toThrow('Reuploaded a resident peak page');
  expect(() => draw(1, 3, 8)).toThrow('Reuploaded a resident block page');
  draw(1, 3, 4);
  for (const id of [1, 2, 3, 4]) {
    geometry.delete(id);
  }
  draw(5, 7, 8);
});

test('counts one page for each chain of inherited peak IDs', () => {
  const bounds = { minU: 0, minV: 0, minZ: 0, maxU: 5, maxV: 5, maxHeightZ: 1 };
  // Give two different peaks the same footprint to isolate the ID check.
  const region = (partId, id, children) => ({
    partId,
    bounds,
    runs: [],
    peak: { id, box: [2, 0, 1, 1, 1] },
    children,
  });
  const leaf = region(3, 'b');
  const group = region(2, 'b', [leaf]);
  const child = region(1, 'a', [group]);
  const root = region(0, 'a', [child]);
  for (const mode of ['plan', 'isometric']) {
    const geometry = new Map();
    const owner = residentPages(root, mode, null, geometry);
    const frame = { mode, pose: { centerU: 0, centerV: 0, zoom: 16 } };
    function draw(id, through) {
      const handle = { kind: 'volume', object: true };
      geometry.set(id, { handle, anchors: [0, 0, 1, 1, 1] });
      const side = { instances: 1, buffers: [id], draws: [2, 0, 1, mode === 'plan' ? 6 : 36] };
      checkCoverage(frame, side, geometry, root, owner, null, (partId) => partId <= through);
      return geometry.get(id).owner;
    }
    expect(draw(1, 0)).toEqual({ permanent: true });
    expect(() => draw(2, 0)).toThrow('Reuploaded a resident peak page');
    expect(draw(2, 1)).toBeNull(); // The child's packet introduces b.
    expect(() => draw(3, 3)).toThrow('Reuploaded a resident peak page');
    geometry.delete(2);
    expect(draw(3, 3)).toBeNull();
  }
});

test('allows one live block page per delivered level with all matching supports', () => {
  const bounds = { minU: 0, minV: 0, minZ: 0, maxU: 5, maxV: 5, maxHeightZ: 1 };
  const runs = [[0, 0, 1, 1, 1, 2, 2, -1]];
  const leaf = { partId: 3, bounds, runs };
  const partial = { partId: 2, bounds, runs: [[0, 0, 1, 1, 1, 2, 1, -1]], children: [leaf] };
  const group = { partId: 1, bounds, runs, children: [partial] };
  const root = { partId: 0, bounds, runs: [], children: [group] };
  const geometry = new Map();
  const owner = residentPages(root, 'plan', null, geometry);
  const frame = { mode: 'plan', pose: { centerU: 0, centerV: 0, zoom: 16 } };
  function draw(id, through, copies = 2) {
    geometry.set(id, { handle: { kind: 'volume' }, anchors: [0, 0, 1, 1, 1] });
    const side = { instances: 1, buffers: [id], draws: [0, 0, 1, 6 * copies] };
    checkCoverage(frame, side, geometry, root, owner, null, (partId) => partId <= through);
  }
  draw(1, 1, 1); // The smaller page shares the first support of the larger one.
  draw(2, 1);
  expect(() => draw(3, 1)).toThrow('Reuploaded a resident');
  draw(3, 2);
  expect(() => draw(4, 2)).toThrow('Reuploaded a resident');
  geometry.delete(3);
  draw(4, 2);
  expect(() => draw(5, 2, 1)).toThrow('Reuploaded a resident');
});
