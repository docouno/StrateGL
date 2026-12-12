import { mount } from 'strategl';

async function read(path, budget, signal) {
  const response = await fetch(path, { signal });
  const length = Number(response.headers.get('content-length'));
  if (!response.ok || !(length > 0 && length <= budget)) {
    throw new Error('Rejected ' + path);
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength !== length) {
    throw new Error('Truncated ' + path);
  }
  return buffer;
}

// The descriptor has the same UTF-16LE representation charged by the builder.
function descriptor(buffer) {
  const view = new DataView(buffer);
  let offset = 0;
  const u32 = () => {
    const value = view.getUint32(offset, true);
    offset += 4;
    return value;
  };
  const version = {};
  for (const field of ['source', 'view', 'data', 'access', 'layout']) {
    let value = '';
    for (let i = u32(); i > 0; i--) {
      value += String.fromCharCode(view.getUint16(offset, true));
      offset += 2;
    }
    version[field] = value;
  }
  const ref = { version, partId: u32(), byteLength: u32(), recordCount: u32() };
  if (offset !== buffer.byteLength) {
    throw new Error('Invalid descriptor');
  }
  return ref;
}

export function start({ limits, maxInstances, mode }) {
  const lod = { maxInstances };
  let engine;
  let phase;
  const requests = [];
  let next;
  let click;
  let pressed;
  let pressedAt;
  let interrupted = document.hidden;
  document.addEventListener('visibilitychange', () => {
    interrupted ||= document.hidden;
  });
  document.addEventListener(
    'pointerdown',
    (event) => {
      pressed = engine.getStats().frameId;
      pressedAt = { x: event.clientX, y: event.clientY };
    },
    true,
  );

  const mark = (label) => performance.mark(phase + ':' + label);
  const options = {
    lod,
    viewMode: mode,
    reducedMotion: false,
    interaction: {
      hover: null,
      onSelectionChange({ source, hit, target }) {
        if (source === 'pointer') {
          click = { pressed, pressedAt, released: engine.getStats().frameId, hit, target };
        }
      },
    },
    onPyramidStateChange(status) {
      if (status.state === 'error') {
        next?.reject(status.error);
      }
    },
    onFrame(frameId) {
      if (next && engine.getStats().pyramid?.state === 'ready') {
        mark('draw:' + frameId);
        next.resolve(frameId);
        next = null;
      }
    },
  };
  async function load(name) {
    phase = name;
    click = pressed = undefined;
    const path = '/' + phase + '/';
    const ref = await read(path + 'ref', limits.maxBytes);
    const root = descriptor(ref);
    mark('descriptor');
    let reads = 0;
    const source = {
      root,
      async loadChildren(request, signal) {
        requests.push(request);
        if (++reads !== 1 || request.partId !== root.partId || !(signal instanceof AbortSignal)) {
          throw new Error('Unexpected detail read');
        }
        mark('request');
        const packet = await read(path + request.partId, limits.maxBytes - ref.byteLength, signal);
        mark('received');
        return packet;
      },
    };
    const scene = { source, limits };
    const ready = (next = Promise.withResolvers());
    const timeout = setTimeout(() => ready.reject(new Error('No selectable frame')), 30000);
    try {
      if (!engine) {
        engine = mount(document.querySelector('main'), { scene, ...options });
      } else {
        engine.setScene(scene, { lod });
      }
      const frameId = await ready.promise;
      const stats = engine.getStats();
      const canvas = document.querySelector('canvas');
      const gl = canvas.getContext('webgl2');
      return {
        frameId,
        stats,
        reads,
        viewport: [
          canvas.clientWidth,
          canvas.clientHeight,
          devicePixelRatio,
          gl.drawingBufferWidth,
          gl.drawingBufferHeight,
        ],
        screen: [screen.width, screen.height, screen.colorDepth],
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  window.trial = {
    replace: () => load('replacement'),
    stats: () => engine.getStats(),
    check({ overview, click: point }) {
      const project = ({ u, v, z }) =>
        engine.project(u, v, mode === 'plan' ? 0 : z, { x: 0, y: 0 });
      const has = (id) => !!engine.interaction.getTarget(id);
      const a = project({ u: 0, v: 0, z: 0 });
      const b = project({ u: overview.extent, v: 0, z: 0 });
      const { minU, maxU, minV, maxV, maxHeightZ } = overview.bounds;
      const corners = [];
      for (const u of [minU, maxU]) {
        for (const v of [minV, maxV]) {
          for (const z of [0, maxHeightZ]) {
            corners.push(project({ u, v, z }));
          }
        }
      }
      return {
        corners,
        children: overview.children.every((child) => has(child.peak.id) && has(child.id)),
        screenPoint: project(point),
        pitch: Math.hypot(a.x - b.x, a.y - b.y),
        target: engine.interaction.getTarget(point.id),
        root: has(overview.id),
        interrupted,
      };
    },
    click: () => click,
    revoke(id) {
      mark('revoke');
      const before = performance.now();
      engine.setScene(null);
      const revokeMs = performance.now() - before;
      mark('revoked');
      const cleared =
        engine.getStats().pyramid === null &&
        !engine.interaction.getTarget(id) &&
        !engine.interaction.selection.length &&
        !engine.interaction.focusedId &&
        !engine.interaction.hoveredId &&
        !document.querySelector('[aria-activedescendant]');
      const gl = window.glStorage?.();
      engine.dispose();
      return { revokeMs, cleared, interrupted, requests, gl, disposed: window.glStorage?.() };
    },
  };
  return load('initial');
}
