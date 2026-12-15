export async function hash(data) {
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const result = await crypto.subtle.digest('SHA-256', bytes);
  return new Uint8Array(result).toHex();
}

export function primaryGeometry(fragments) {
  return hash(
    fragments.map(({ fragmentId, logicalContainerId, spatialHostId, role, u, v, spanU, spanV }) => [
      fragmentId,
      logicalContainerId,
      spatialHostId,
      role,
      u,
      v,
      spanU,
      spanV,
    ]),
  );
}

// Count payload bytes separately from unique backing stores. A repeated
// reference to an existing view does not add another view to the message.
function size(value) {
  const seen = new Set();
  const buffers = new Set();
  let useful = 0;
  let views = 0;
  function collect(item) {
    if (!item || typeof item !== 'object' || seen.has(item)) {
      return;
    }
    seen.add(item);
    if (item instanceof ArrayBuffer || ArrayBuffer.isView(item)) {
      useful += item.byteLength;
      views++;
      buffers.add(item.buffer ?? item);
    } else {
      for (const child of item instanceof Map ? item.values() : Object.values(item)) {
        collect(child);
      }
    }
  }
  collect(value);
  let allocated = 0;
  for (const buffer of buffers) {
    allocated += buffer.byteLength;
  }
  return { useful, allocated, views, buffers: buffers.size };
}

export function createProbe(worker = false, containers = null) {
  const channel = new BroadcastChannel('opening');
  const log = {};
  const deliveries = {};
  const chunks = new Map();
  let first;
  let planFragments;
  let overviewMembers;
  const gate = Promise.withResolvers();
  let released = false;
  let finished = false;
  let trees = 0;
  function hydratePrimaries({ owners, boxes }) {
    return primaryGeometry(
      boxes.map(([role, u, v, spanU, spanV], i) => {
        const container = containers[owners[i]];
        return {
          fragmentId: 'p:' + container.id,
          logicalContainerId: container.id,
          spatialHostId: container.parentId ?? container.id,
          role,
          u,
          v,
          spanU,
          spanV,
        };
      }),
    );
  }
  function record(key, value) {
    if (worker) {
      channel.postMessage({ key, value });
    } else if (key === 'planFragments') {
      log.primariesPromise = hydratePrimaries(value);
      log.primariesPromise.then((digest) => {
        log.primaries = digest;
      });
    } else {
      log[key] = value;
    }
  }
  channel.onmessage = ({ data }) => {
    if (data === 'continue') {
      released = true;
      gate.resolve();
    } else if (data.key === 'planFragments') {
      log.primariesPromise = hydratePrimaries(data.value);
      log.primariesPromise.then((digest) => {
        log.primaries = digest;
      });
    } else {
      log[data.key] = data.value;
    }
  };
  return {
    deliveries,
    log,
    released: gate.promise,
    get trees() {
      return trees;
    },
    countTree() {
      trees++;
    },
    register(id, chunk) {
      if (!first) {
        chunks.set(id, chunk);
      }
    },
    submit(ids) {
      if (first) {
        return;
      }
      first = ids.map((id) => chunks.get(id));
      chunks.clear();
    },
    get first() {
      return first;
    },
    plan(plan) {
      if (finished || plan.placements) {
        throw new Error('Placement already finished');
      }
      let members = 0;
      let slots = 0;
      const histogram = {};
      for (const group of plan.groups) {
        const n = group.members.length;
        const slotCount = group.slots.length >>> 1;
        if (n !== slotCount) {
          throw new Error('Unbalanced slot group');
        }
        if (n > 1) {
          members += n;
          slots += slotCount;
          histogram[n] = (histogram[n] ?? 0) + 1;
        }
      }
      planFragments = {
        owners: Array.from(plan.fragmentOwners),
        boxes: plan.fragments.map(({ role, u, v, spanU, spanV }) => [role, u, v, spanU, spanV]),
      };
      record('plan', { worker, members, slots, histogram, trees });
    },
    finish() {
      if (!released) {
        throw new Error('Entered packGraphColumns before resume');
      }
      finished = true;
      record('resumed', true);
    },
    local(edges) {
      record('input', { ...size(edges), transferred: 0 });
    },
    send(target, message, buffers) {
      const key = message.delivery?.phase ?? 'input';
      const transferred = buffers.reduce((n, buffer) => n + buffer.byteLength, 0);
      const measured = size(message);
      target.postMessage(message, buffers);
      const detached = buffers.filter((buffer) => buffer.detached).length;
      record(key, {
        ...measured,
        transferred,
        transfers: buffers.length,
        copied: measured.allocated - transferred,
        detached,
        trees,
      });
    },
    captureMembers(members) {
      overviewMembers = members;
    },
    get overviewMembers() {
      return overviewMembers;
    },
    capture(result) {
      deliveries[result.phase] = result;
      const { phase, overviewIndex, index, ...data } = result;
      if (!log.plan?.worker && !log.input?.transfers) {
        log[phase] = { transferred: 0, trees };
      }
      log[phase + 'Received'] = {
        index: size([overviewIndex, index]),
        data: size(data),
      };
    },
    async wait() {
      record('planFragments', planFragments);
      record('held', true);
      const timeout = setTimeout(() => gate.reject(new Error('Opening barrier expired')), 120_000);
      try {
        await gate.promise;
      } finally {
        clearTimeout(timeout);
      }
    },
    release() {
      released = true;
      channel.postMessage('continue');
      gate.resolve();
    },
  };
}
