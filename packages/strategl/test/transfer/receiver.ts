import { check } from '../../src/guards.js';
import { pickOverview } from '../../src/interaction/pick.js';
import { validateOverviewIndex } from '../../src/layout/overview-index.js';
import { decodeSpatialIndex, ensureFragmentTreeValid } from '../../src/layout/spatial-index.js';
import { RUN_STRIDE } from '../../src/layout/summary.js';
import { validateSceneSnapshot } from '../../src/layout/validate-snapshot.js';
import {
  builds,
  dataset,
  detailHits,
  geometryRevision,
  measure,
  type measureBuffers,
  rejects,
  screen,
  verify,
  type Delivery,
  type Detail,
  type Overview,
  type Part,
  type Request,
} from './parts.js';

interface Confirmation {
  id: Part['id'];
  builds: number;
  detached: number;
  control?: ReturnType<typeof measureBuffers>;
}

function request(worker: Worker, id: Part['id']) {
  const expected: Request = { dataset, id, geometryRevision };
  return new Promise<{ delivery: Delivery; confirmation: Confirmation }>((resolve, reject) => {
    let delivery: Delivery;
    const timeout = setTimeout(() => reject(new Error('Worker timeout: ' + id)), 10000);
    worker.onerror = (error) => reject(new Error(error.message));
    worker.onmessage = ({ data }: MessageEvent<Delivery | Confirmation>) => {
      if ('part' in data) {
        delivery = data;
      } else {
        clearTimeout(timeout);
        resolve({ delivery, confirmation: data });
      }
    };
    worker.postMessage(expected);
  }).then(({ delivery, confirmation }) => {
    verify(delivery, expected);
    rejects(() => verify(delivery, { ...expected, dataset: 'stale' }), 'Wrong delivery');
    const received = measure(delivery.part);
    check(
      confirmation.id === id &&
        confirmation.detached === received.total.buffers &&
        confirmation.builds > 0,
      'Missing producer proof',
    );
    return { delivery, report: { ...confirmation, sent: delivery.sent, received } };
  });
}

function checkOverview({ data, index }: Overview) {
  const { regions, ground, links, silhouettes } = data;
  validateOverviewIndex(index, regions, geometryRevision, ground);
  check(
    ground.map((f) => f.logicalContainerId).join() === 'R,A,B' &&
      links.join() === 'B,A' &&
      regions.length === 2 &&
      silhouettes.length === 2,
    'Wrong overview roots',
  );
  check(
    JSON.stringify(data)
      .match(/"n\d+"/g)
      ?.join() === '"n12","n0"',
    'Leaked detail rows',
  );
  for (const [i, region] of regions.entries()) {
    check(
      region.id === links[i] &&
        region.count === (i === 0 ? 24 : 12) &&
        region.kind === 'primary' &&
        !('rows' in region || 'parent' in region || 'children' in region || 'end' in region) &&
        region.fragment === ground.find((f) => f.logicalContainerId === region.id) &&
        silhouettes[i]?.type === 'boxes',
      'Invalid overview link',
    );
    let members = 0;
    for (const { runs, count, peakOffset, blockCount } of region.cells) {
      check(
        runs instanceof Float64Array &&
          runs.length % RUN_STRIDE === 0 &&
          runs.byteLength === runs.buffer.byteLength &&
          runs.every(Number.isSafeInteger),
        'Invalid coverage',
      );
      let copies = 0;
      for (let j = 0; j < runs.length; j += RUN_STRIDE) {
        const n = runs[j + 5]!;
        check(
          n > 0 &&
            runs[j + 2] === 1 &&
            runs[j + 3] === 1 &&
            runs[j + 4]! >= (n === 1 ? 0 : 1) &&
            runs[j]! >= 0 &&
            runs[j]! + (n - 1) * runs[j + 4]! < region.fragment.spanU &&
            runs[j + 1]! >= 0 &&
            runs[j + 1]! < region.fragment.spanV,
          'Invalid support run',
        );
        copies += n;
      }
      check(
        copies === count &&
          peakOffset >= -1 &&
          peakOffset < count &&
          blockCount === count - Number(peakOffset !== -1),
        'Invalid member count',
      );
      members += count;
    }
    check(members === region.count, 'Missing coverage');
  }

  const visits = { regions: 0, cells: 0 };
  const ids: string[] = [];
  for (const mode of ['plan', 'isometric'] as const) {
    function expect(id: string, owner: string, u: number, v: number, z: number) {
      const { camera, xCss, yCss } = screen(mode, u, v, z);
      const hit = pickOverview({ ...data, index, geometryRevision }, camera, xCss, yCss, visits);
      const point = hit.worldPoint;
      check(
        hit.id === id &&
          hit.fragmentId === 'p:' + owner &&
          (owner === id
            ? hit.kind === 'container'
            : hit.kind === 'node' && hit.containerId === owner) &&
          hit.geometryRevision === geometryRevision &&
          !('address' in hit) &&
          !('fragmentIndex' in hit) &&
          Math.abs(point.u - u) < 1e-6 &&
          Math.abs(point.v - v) < 1e-6 &&
          Math.abs(point.z - (mode === 'plan' ? 0 : z)) < 1e-6,
        mode + ' expected ' + id + ' at ' + [u, v, z].join() + ', got ' + JSON.stringify(hit),
      );
      ids.push(hit.id);
    }
    expect('n0', 'A1', 4.5, 19.5, 3.98);
    expect('n12', 'B', 3.5, 3.5, 2.985);
    expect('A', 'A', 10.5, 19.5, 0.885); // n3 is part of a five-object group with n9.
    expect('B', 'B', 9.5, 3.5, 0.36);
    expect('A', 'A', 7.5, 19.5, 0); // Gap between n1 and n2.
    expect('R', 'R', 5, 15, 0);
    if (mode === 'isometric') {
      expect('A', 'A', 7, 19.5, 0.18); // uMax of the n1 support.
    }
  }
  check(visits.cells > 0 && visits.regions > 0 && visits.regions < ids.length * 2, 'No pruning');
  return { visits, ids };
}

function checkDetail(part: Detail, before: Delivery['before']) {
  const { id, data, index } = part;
  const { snapshot, parentId, spatialHostId } = data;
  const actual = validateSceneSnapshot(snapshot);
  check(
    parentId === 'R' &&
      spatialHostId === 'R' &&
      snapshot.containers[0]!.parentId === null &&
      snapshot.fragments[0]!.spatialHostId === id &&
      snapshot.origin.u === 0 &&
      snapshot.origin.v === 0 &&
      snapshot.containers.map((c) => c.id).join() === (id === 'A' ? 'A,A1,A2' : 'B') &&
      actual.nodeCount === (id === 'A' ? 12 : 24) &&
      snapshot.nodes.every((n, i) => n.id === 'n' + (i + (id === 'A' ? 0 : 12))),
    'Invalid detail part',
  );
  const tree = decodeSpatialIndex(index);
  check(!tree.chunkTreeValidated && tree.validatedEntityChunks !== null, 'Expected a fresh index');
  ensureFragmentTreeValid(tree);
  const after = detailHits(part);
  check(JSON.stringify(after) === JSON.stringify(before), 'Pick changed in transit');
  const ids = after.map((hit) => hit.kind === 'node' && hit.id);
  const expected = id === 'A' ? 'n0,n3,n10,n0,n3,n10' : 'n12,n15,n12,n15';
  check(ids.join() === expected, 'Wrong detail IDs');
  const chunks = tree.validatedEntityChunks.filter(Boolean).length;
  check(tree.chunkTreeValidated && chunks === tree.chunkCount, 'Did not visit the received index');

  const corrupt = structuredClone(index);
  decodeSpatialIndex(corrupt).entityTreeIndices[0] = 0xffffffff;
  rejects(() => detailHits({ ...part, index: corrupt }), 'Invalid spatial tree leaf index');
  structuredClone(corrupt, { transfer: [corrupt.buffer] });
  rejects(() => detailHits({ ...part, index: corrupt }), 'Detached spatial index');
  return { ids, chunks };
}

export async function run() {
  const worker = new Worker('/producer.js', { type: 'module' });
  try {
    const { delivery, report } = await request(worker, 'overview');
    const overview = delivery.part;
    check(overview.id === 'overview', 'Expected the overview first');
    const overviewHits = checkOverview(overview);
    const corrupt = structuredClone(overview);
    corrupt.index.refs[0] = 0xffffffff;
    rejects(() => checkOverview(corrupt), 'Overview index does not match');
    const reports: object[] = [{ ...report, ...overviewHits }];
    for (const id of overview.data.links) {
      const next = await request(worker, id);
      check(next.delivery.part.id === id, 'Wrong detail address');
      const detail = checkDetail(next.delivery.part, next.delivery.before);
      reports.push({ ...next.report, ...detail });
    }
    check(
      JSON.stringify(checkOverview(overview)) === JSON.stringify(overviewHits),
      'Lost the overview',
    );
    check(builds() === 0, 'Receiver rebuilt a tree');
    return { reports, receiverBuilds: builds() };
  } finally {
    worker.terminate();
  }
}
