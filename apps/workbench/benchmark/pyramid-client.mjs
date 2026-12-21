import { mountAsync } from 'strategl/start';

async function read(response, path, budget) {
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

function descriptor(buffer) {
  return JSON.parse(new TextDecoder().decode(buffer));
}

export function start({ limits, maxInstances, mode, cache }, initialRef) {
  const lod = { maxInstances };
  let engine;
  let phase;
  const requests = [];
  let next;
  let click;
  let pressed;
  let pressedAt;
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (!engine) {
        return;
      }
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
    onStateChange(state) {
      if (state === 'ready') {
        mark('backendReady');
      }
    },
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
        if (window.displayInterrupted) {
          next.reject(new Error('Display interrupted during map submission'));
        } else {
          next.resolve(frameId);
        }
        next = null;
      }
    },
  };
  async function load(name, openingCache, response) {
    phase = name;
    click = pressed = undefined;
    const path = '/' + phase + '/';
    const ref = await read(response ?? (await fetch(path + 'ref')), path + 'ref', limits.maxBytes);
    const root = descriptor(ref);
    mark('descriptor');
    let reads = 0;
    const source = {
      root,
      async loadEntityEdges(query) {
        requests.push(query);
        throw new Error('Unexpected edge request');
      },
      async locate(id) {
        requests.push({ id });
        throw new Error('Unexpected location request');
      },
      async loadPart(request, signal) {
        requests.push(request);
        if (++reads !== 1 || request.partId !== root.partId || !(signal instanceof AbortSignal)) {
          throw new Error('Unexpected detail read');
        }
        mark('request');
        const url = path + request.partId;
        const packet = await read(await fetch(url, { signal }), url, limits.maxBytes);
        mark('received');
        return packet;
      },
    };
    const scene = { source, limits, cache: openingCache };
    const ready = (next = Promise.withResolvers());
    const opening = new AbortController();
    const timeout = setTimeout(() => {
      const error = new Error('No selectable frame');
      if (engine) {
        ready.reject(error);
      } else {
        opening.abort(error);
      }
    }, 30000);
    try {
      if (!engine) {
        engine = await mountAsync(
          document.querySelector('main'),
          { scene, ...options },
          opening.signal,
        );
        mark('mounted');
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
    replace: (nextCache) => load('replacement', nextCache),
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
        interrupted: window.displayInterrupted,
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
      return {
        revokeMs,
        cleared,
        interrupted: window.displayInterrupted,
        requests,
        gl,
        disposed: window.glStorage?.(),
      };
    },
  };
  return load('initial', cache, initialRef);
}
