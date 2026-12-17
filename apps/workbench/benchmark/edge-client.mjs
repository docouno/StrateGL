import { mount } from 'strategl';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
function check(ok, message) {
  if (!ok) {
    throw new Error(message);
  }
}

export async function hash(previous, edges) {
  const window = edges.map(({ id, directed, source: a, target: b }) => [
    id,
    directed,
    a.entityId,
    a.terminal,
    a.portId ?? null,
    b.entityId,
    b.terminal,
    b.portId ?? null,
  ]);
  const bytes = encoder.encode(previous + JSON.stringify(window));
  const result = await crypto.subtle.digest('SHA-256', bytes);
  return new Uint8Array(result).toHex();
}

function count(totals, key, n) {
  const metric = (totals[key] ??= { sum: 0, max: 0 });
  metric.sum += n;
  metric.max = Math.max(metric.max, n);
}

export async function open({
  limits,
  cache,
  maxInstances,
  mode,
  overview,
  lastId,
  middleId,
  missingId,
  pages,
  pageSize,
  balanced,
}) {
  const host = document.querySelector('main');
  const wire = {};
  const packets = [];
  let phase = 'open',
    locates = 0,
    selected,
    previous,
    issue;
  let maxSubmitted = 0;
  let hidden = document.hidden;
  document.addEventListener('visibilitychange', () => {
    hidden ||= document.hidden;
  });
  performance.setResourceTimingBufferSize(1);
  performance.addEventListener('resourcetimingbufferfull', () =>
    performance.clearResourceTimings(),
  );

  async function fetchBody(path, signal, body) {
    const response = await fetch(path, { signal, method: body ? 'POST' : 'GET', body });
    const n = Number(response.headers.get('content-length'));
    check(
      response.ok && !response.headers.get('content-encoding') && n > 0 && n <= limits.maxBytes,
      'Invalid body ' + path,
    );
    const data = await response.arrayBuffer();
    check(data.byteLength === n, 'Truncated ' + path);
    return data;
  }
  function pitch() {
    const a = engine.project(0, 0, 0, { x: 0, y: 0 }),
      b = engine.project(1, 0, 0, { x: 0, y: 0 });
    return Math.hypot(a.x - b.x, a.y - b.y);
  }
  const descriptor = await fetchBody('/root');
  const source = {
    root: JSON.parse(decoder.decode(descriptor)),
    async loadPart(ref, signal) {
      const packet = {
        partId: ref.partId,
        pitch: ref.partId === source.root.partId ? null : pitch(),
      };
      packets.push(packet);
      const data = await fetchBody('/part/' + ref.partId, signal);
      packet.bytes = data.byteLength;
      return data;
    },
    async locate() {
      locates++;
      throw new Error('Unexpected location request');
    },
    async loadEntityEdges(query, signal) {
      const totals = (wire[phase] ??= {});
      const request = encoder.encode(JSON.stringify(query));
      check(request.length <= limits.maxBytes, 'Oversized edge request');
      const data = await fetchBody('/edges/' + phase, signal, request);
      count(totals, 'request', request.length);
      count(totals, 'response', data.byteLength);
      const response = decoder.decode(data);
      // Compare both cursor fields on retries, keeping only one wire message.
      if (phase === 'repeat') {
        check(previous === response, 'Non-deterministic page reply');
      } else if (phase === 'scan') {
        previous = response;
      }
      return JSON.parse(response);
    },
  };
  async function settled(after) {
    const deadline = performance.now() + 30000;
    for (;;) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const stats = engine.getStats();
      const p = stats.pyramid;
      if (issue || stats.error || p?.error || p?.detail?.lastError) {
        throw issue ?? stats.error ?? p.error ?? p.detail.lastError.error;
      }
      if (p?.state === 'ready' && !p.detail.pending && stats.idle && stats.frameId > after) {
        return stats;
      }
      check(performance.now() < deadline, 'No idle map in ' + phase);
    }
  }
  const engine = mount(host, {
    scene: { source, limits, cache },
    lod: { maxInstances },
    viewMode: mode,
    reducedMotion: true,
    interaction: { hover: null },
    onFrame() {
      const stats = engine.getStats();
      maxSubmitted = Math.max(maxSubmitted, stats.submittedInstances);
      const detail = stats.pyramid?.detail;
      if (
        detail &&
        (detail.residentBytes + detail.reservedBytes > cache.maxBytes ||
          detail.residentRecords + detail.reservedRecords > cache.maxRecords ||
          detail.budgetBlocked ||
          detail.failed)
      ) {
        issue = new Error('Detail budget or delivery failure');
      }
    },
  });
  const first = await settled(0);
  const map = engine.pyramid;
  // Install on a small surface to keep the initial automatic fit cold, then
  // present the overview at the test viewport before the first edge command.
  const { centerU, centerV } = overview;
  host.style.width = '1280px';
  host.style.height = '720px';
  engine.flyTo({ centerU, centerV, zoom: mode === 'plan' ? 0.012 : 0.024 / Math.sqrt(1.25) }, 0);
  const initial = await settled(first.frameId);
  const canvas = host.querySelector('canvas');
  check(
    canvas.width === 1280 && canvas.height === 720 && Math.abs(pitch() - 0.012) < 1e-8,
    'Wrong overview',
  );
  const rootOnly = () => {
    check(packets.length === 1 && locates === 0, 'Unexpected reads before reveal');
  };
  rootOnly();
  if (balanced) {
    check(
      ['c0', 'c1', 'c4096'].every((id) => engine.interaction.getTarget(id)),
      'Missing overview branch',
    );
  }
  async function read(name, input) {
    phase = name;
    const result = await map.loadEntityEdges(input);
    if (result.status === 'error') {
      throw result.error;
    }
    return result;
  }

  window.trial = {
    async lookup() {
      const start = performance.now();
      const direct = await read('direct', { kind: 'edge', edgeId: lastId });
      check(direct.status === 'found', 'Direct lookup failed');
      rootOnly();
      const afterDirect = performance.now();
      const missing = await read('missing', { kind: 'edge', edgeId: missingId });
      check(missing.status === 'missing', 'Expected a miss');
      const afterMiss = performance.now();
      const middle = await read('middle', { kind: 'edge', edgeId: middleId });
      check(middle.status === 'found', 'Middle lookup failed');
      rootOnly();
      selected = balanced ? direct.edge : middle.edge;
      return {
        last: direct.edge,
        middle: middle.edge,
        directMs: afterDirect - start,
        missingMs: afterMiss - afterDirect,
        middleMs: performance.now() - afterMiss,
      };
    },
    async scan() {
      let input = { kind: 'adjacent', entityId: 'n0' };
      let digest = '',
        count = 0,
        repeatMs = 0;
      const repeats = [];
      const start = performance.now();
      for (let i = 0; i < pages; i++) {
        const result = await read('scan', input);
        const final = i === pages - 1;
        check(
          result.status === 'page' &&
            result.complete === final &&
            (result.continuation === null) === final,
          'Unexpected end of list',
        );
        check(
          final
            ? result.edges.length > 0 && result.edges.length <= pageSize
            : result.edges.length === pageSize,
          'Unexpected page size',
        );
        digest = await hash(digest, result.edges);
        count += result.edges.length;
        if (!i || i === Math.floor(pages / 2) || final) {
          const t = performance.now();
          const again = await read('repeat', input);
          check(
            again.status === 'page' &&
              again.complete === final &&
              JSON.stringify(again.edges) === JSON.stringify(result.edges),
            'Different result on retry',
          );
          repeatMs += performance.now() - t;
          repeats.push({ page: i, rows: again.edges.length });
        }
        input = { kind: 'continue', continuation: result.continuation };
      }
      previous = undefined;
      rootOnly();
      return {
        digest,
        count,
        pages,
        repeats,
        repeatMs,
        uniqueMs: performance.now() - start - repeatMs,
      };
    },
    async highlight() {
      phase = 'highlight';
      check(engine.getStats().frameId === initial.frameId, 'Edge read scheduled a frame');
      map.setEdgeHighlight(selected);
      const stats = await settled(initial.frameId);
      rootOnly();
      return stats;
    },
    async reveal() {
      phase = 'reveal';
      const before = engine.getStats().frameId;
      const t = performance.now();
      const status = await map.reveal(selected.target);
      const focusMs = performance.now() - t;
      const stats = await settled(before);
      const { focusedId } = engine.interaction;
      const address = engine.interaction.getTarget(selected.target.entityId)?.address;
      check(
        !hidden && !issue && locates === 0 && maxSubmitted <= maxInstances,
        'Interrupted or invalid run',
      );
      const storage = window.glStorage?.();
      engine.dispose();
      return {
        status,
        focusedId,
        address,
        stats,
        focusMs,
        locates,
        packets,
        wire,
        maxSubmitted,
        storage,
        disposed: window.glStorage?.(),
      };
    },
  };
  return { descriptorBytes: descriptor.byteLength, pitch: pitch(), initial };
}
