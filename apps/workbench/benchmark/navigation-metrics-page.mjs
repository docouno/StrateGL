// Runs before the production Workbench mounts. Nothing below holds on to
// packet buffers, WebGL objects that the renderer released, or source rows.
export function observeNavigation() {
  performance.mark('initial:start');
  performance.mark('memory:navigation:start');
  performance.setResourceTimingBufferSize(8192);

  function batch() {
    return {
      frames: [],
      writes: [],
      requests: [],
      deliveries: [],
      aborts: [],
      reveals: [],
      profiles: [],
    };
  }

  let out = batch();
  let installation = 0;
  // Order fetches and completed reads against submissions even when their
  // timestamps tie. The signal identifies one attempt across batch drains.
  let readOrder = 0;
  const attempts = new WeakMap();
  let readStats;
  let rendererReady = false;
  let submitted;
  let lastFrame;
  const cache = (stats) => {
    const detail = stats?.pyramid?.detail;
    if (!detail) {
      return null;
    }
    const { residentBytes, reservedBytes, residentRecords, reservedRecords } = detail;
    return {
      ...detail,
      lastError: detail.lastError?.error.message ?? null,
      bytes: residentBytes + reservedBytes,
      records: residentRecords + reservedRecords,
    };
  };

  // Fetch is synchronous with the reservation. A short-lived reservation
  // can disappear before the next successful frame or CDP sample.
  const fetch = window.fetch;
  window.fetch = function (url, options) {
    const path = new URL(url, location.href).pathname;
    if (path.startsWith('/maps/')) {
      const match = /\/(\d+)\.bin$/.exec(path);
      const partId = match ? Number(match[1]) : null;
      const stats = readStats?.();
      if (match && !stats?.pyramid?.detail) {
        const profile = JSON.parse(document.querySelector('#precomputed-root').textContent);
        out.profiles.push({ installation: ++installation, ...profile });
      }
      const id = ++readOrder;
      if (match) {
        attempts.set(options.signal, id);
      }
      out.requests.push({
        id,
        installation,
        partId,
        path,
        startedMs: performance.now(),
        cache: cache(stats),
      });
      // The installation signal can outlive a delivered root. Count an
      // interrupted fetch or stream, never the later revocation itself.
      function interrupted() {
        if (options.signal.aborted) {
          out.aborts.push({ id, atMs: performance.now() });
        }
      }
      return fetch.call(this, url, options).then(
        (response) => {
          if (response.body) {
            const getReader = response.body.getReader;
            response.body.getReader = function (...args) {
              const reader = getReader.apply(this, args);
              void reader.closed.catch(interrupted);
              return reader;
            };
          }
          return response;
        },
        (error) => {
          interrupted();
          throw error;
        },
      );
    }
    return fetch.call(this, url, options);
  };

  document.addEventListener('submit', () => (submitted = performance.now()), true);

  const gl = WebGL2RenderingContext;
  let handles = new WeakMap();
  const meshes = new WeakMap();
  const bound = new Map();
  const uniforms = new WeakMap();
  let originU, originV, upload;
  let serial = 0;
  let liveBuffers = 0;
  let vao;
  let scissor = false;
  let views = [];
  let overlay = null;
  let weight = null;

  function tap(method, observe) {
    const original = gl.prototype[method];
    gl.prototype[method] = function (...args) {
      const result = original.apply(this, args);
      observe(args, result);
      return result;
    };
  }

  tap('createBuffer', (_, buffer) => {
    if (buffer) {
      handles.set(buffer, { id: ++serial, installation });
      liveBuffers++;
    }
  });
  tap('bindBuffer', ([target, buffer]) => bound.set(target, handles.get(buffer)));
  tap('bindVertexArray', ([next]) => {
    vao = next;
    upload = undefined;
  });
  tap('getUniformLocation', ([, name], location) => {
    if (location) {
      uniforms.set(location, name);
    }
  });
  tap('uniform2f', ([location, u, v]) => {
    switch (uniforms.get(location)) {
      case 'u_origin':
        originU = u;
        originV = v;
        break;
      case 'u_originResidual':
        originU += u;
        originV += v;
    }
  });
  tap('deleteBuffer', ([buffer]) => {
    const handle = handles.get(buffer);
    if (handle) {
      out.writes.push({ method: 'deleteBuffer', handle, installation });
      handles.delete(buffer);
      liveBuffers--;
    }
  });
  for (const method of ['bufferData', 'bufferSubData']) {
    tap(method, ([target, a, b, offset = 0, length = 0]) => {
      const handle = bound.get(target);
      const full = method === 'bufferData';
      const source = full ? a : b;
      const stride = source.BYTES_PER_ELEMENT ?? 1;
      const bytes =
        typeof source === 'number'
          ? source
          : length
            ? length * stride
            : source.byteLength - offset * stride;
      if (full && !handle.kind) {
        handle.dynamic = b === gl.DYNAMIC_DRAW;
        if (!vao) {
          handle.kind = 'template';
        } else {
          upload = source;
        }
      }
      out.writes.push({ method, handle, bytes, offset: full ? 0 : a });
    });
  }

  // The first input of a VAO names its instance stream. Template vertices
  // are bound afterwards. Dynamic line writes track changes of focus.
  tap('vertexAttribPointer', ([location, size, , , , offset]) => {
    if (vao && !meshes.has(vao)) {
      const handle = bound.get(gl.ARRAY_BUFFER);
      // A prepared surface borrows template vertices before its first
      // instance stream. This VAO has no scene data or instance draws.
      if (handle.kind === 'template') {
        return;
      }
      handle.kind =
        location === 3 ? 'volume' : size === 4 ? 'ground' : handle.dynamic ? 'outline' : 'line';
      if (handle.kind === 'ground') {
        out.writes.at(-1).anchors = Array.from(upload);
      }
      // A primary installs its rectangle and static perimeter together.
      // A separate contour uses the line shader too, even when immutable.
      const field = out.writes.at(-2);
      if (
        handle.kind === 'line' &&
        field?.method === 'bufferData' &&
        field.handle.kind === 'ground'
      ) {
        handle.kind = 'perimeter';
        handle.field = field.handle.id;
      }
      meshes.set(vao, handle);
    }
    const handle = meshes.get(vao);
    if (handle?.kind !== 'volume') {
      return;
    }
    if (location === 8) {
      // The color input starts after packed high/low position and size
      // triples plus three normal terms. Keep only the Coarse supports.
      const anchors = [];
      for (let i = 0; i < offset / 4; i += 15) {
        anchors.push(
          upload[i] + upload[i + 3],
          upload[i + 1] + upload[i + 4],
          upload[i + 6] + upload[i + 9],
          upload[i + 7] + upload[i + 10],
          upload[i + 8] + upload[i + 11],
        );
      }
      out.writes.at(-1).anchors = anchors;
      upload = undefined;
    }
  });
  // Both summary blocks and exact objects bind a UV rectangle. Only
  // objects and promoted peaks advance the region on every instance.
  tap('vertexAttribDivisor', ([location, divisor]) => {
    const handle = meshes.get(vao);
    if (location === 9 && handle?.kind === 'volume') {
      handle.object = divisor === 1;
    }
  });
  window.addEventListener(
    'webglcontextlost',
    () => {
      handles = new WeakMap();
      liveBuffers = 0;
      rendererReady = false;
      bound.clear();
      vao = null;
      views = [];
      overlay = weight = null;
    },
    true,
  );

  // Target storage can be cleared before or after mount. Only a ready
  // renderer draws views. Count empty sides of transitions as well.
  const view = () => ({ instances: 0, buffers: [], draws: [] });
  tap('enable', ([cap]) => {
    if (cap === gl.SCISSOR_TEST) {
      scissor = true;
    }
  });
  tap('disable', ([cap]) => {
    if (cap === gl.SCISSOR_TEST) {
      scissor = false;
    }
  });
  tap('clear', () => {
    if (readStats && !scissor) {
      rendererReady ||= readStats().state === 'ready';
      if (rendererReady) {
        views.push(view());
      }
    }
  });
  tap('blendColor', ([, , , alpha]) => {
    if (alpha > 0) {
      weight = alpha;
      overlay = view();
    }
  });
  function draw(count, indices) {
    if (!scissor) {
      const side = overlay ?? views.at(-1);
      side.instances += count;
      const handle = meshes.get(vao);
      if (handle.kind === 'volume' && handle.object === undefined) {
        throw new Error('Missing volume material layout');
      }
      side.buffers.push(handle.id);
      side.draws.push(originU, originV, count, indices);
    }
  }
  tap('drawArraysInstanced', (args) => draw(args[3], 0));
  tap('drawElementsInstanced', (args) => draw(args[4], args[1]));

  window.__measureNavigation = (event) => {
    if (event.type === 'mount') {
      rendererReady = false;
      readStats = () => event.engine.getStats();
    } else if (event.type === 'part' && !event.signal.aborted) {
      const id = attempts.get(event.signal);
      out.deliveries.push({ id, order: ++readOrder, atMs: performance.now() });
    } else if (event.type === 'reveal') {
      const atMs = performance.now();
      out.reveals.push({
        id: event.id,
        result: event.result,
        frameId: readStats().frameId,
        atMs,
        elapsedMs: submitted === undefined ? null : atMs - submitted,
      });
      submitted = undefined;
    } else if (event.type === 'frame') {
      const { stats, submittedAtMs, focusedId } = event;
      const { frameId, frameAtMs, frameTimeMs, cpuFramePrepMs } = stats;
      const continuous = frameTimeMs !== null && lastFrame?.frameId + 1 === frameId;
      const frame = {
        installation,
        frameId,
        frameAtMs,
        submittedAtMs,
        startIntervalMs: continuous ? frameAtMs - lastFrame.frameAtMs : null,
        submissionIntervalMs: continuous ? submittedAtMs - lastFrame.submittedAtMs : null,
        cpuFramePrepMs,
        focusedId,
        pose: window.journey.pose(),
        mode: stats.viewMode,
        renderer: stats.gpuRenderer,
        submitted: stats.submittedInstances,
        transition: stats.detailTransition,
        required: stats.requiredInstances,
        chunkUploads: stats.chunkUploads,
        cache: cache(stats),
        storage: window.glStorage(),
        throughWrite: out.writes.length,
        throughRead: readOrder,
        views,
        overlay,
        weight,
      };
      out.frames.push(frame);
      lastFrame = frame;
      views = [];
      overlay = weight = null;
    }
  };

  // Drain between actions so the browser's heap does not accumulate a
  // history of the trip. The peak includes transient render targets.
  window.__takeNavigationMeasurements = () => {
    const stats = readStats?.();
    const transfers = performance
      .getEntriesByType('resource')
      .filter((entry) => new URL(entry.name).pathname.startsWith('/maps/'))
      .map(({ name, startTime, responseEnd, encodedBodySize }) => ({
        path: new URL(name).pathname,
        startTime,
        responseEnd,
        encodedBodySize,
      }));
    performance.clearResourceTimings();
    const result = JSON.stringify({
      ...out,
      transfers,
      installation,
      atMs: performance.now(),
      frameId: stats?.frameId,
      idle: stats?.idle,
      cache: cache(stats),
      storage: window.glStorage(true),
      liveBuffers,
    });
    out = batch();
    return result;
  };
}
