import { check } from './placement-scene.mjs';

// The fixture is orthogonal and all its coordinates are multiples of 0.5.
function distance(a, b) {
  return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]);
}

// Loaded only in the untimed replay. A single main view draws ground, then
// volumes, then overlay lines. Shared mesh buffers keep their identity on pan.
export function observe() {
  let requests = 0;
  const request = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (callback) => {
    requests++;
    return request(callback);
  };
  const GL = WebGL2RenderingContext;
  const buffers = new WeakMap();
  const bound = new Map();
  const meshes = new WeakMap();
  const origins = new WeakSet();
  const widths = new WeakSet();
  let width;
  const spans = [];
  const pageData = new WeakMap();
  const writes = [];
  const deleted = [];
  const visible = new Set();
  let context, vao, origin, afterVolumes;
  let live = 0;
  let dynamicLines = 0;
  function watch(name, record) {
    const fn = GL.prototype[name];
    GL.prototype[name] = function (...args) {
      context ??= this;
      check(context === this, 'Multiple GL contexts');
      const result = fn.apply(this, args);
      record(result, ...args);
      return result;
    };
  }
  watch('createBuffer', (buffer) => {
    buffers.set(buffer, { role: 'template', capacity: 0 });
    live++;
  });
  watch('bindBuffer', (_, target, buffer) => bound.set(target, buffers.get(buffer)));
  watch('deleteBuffer', (_, buffer) => {
    const item = buffers.get(buffer);
    if (item) {
      live--;
      dynamicLines -= Number(!!item.dynamicLine);
      deleted.push(item);
      buffers.delete(buffer);
    }
  });
  function bytes(data, offset = 0, length = 0) {
    const unit = data.BYTES_PER_ELEMENT ?? 1;
    return length ? unit * length : data.byteLength - unit * offset;
  }
  watch('bufferData', (_, target, data, usage, offset, length) => {
    const item = bound.get(target);
    const reserve = typeof data === 'number';
    item.capacity = reserve ? data : bytes(data, offset, length);
    item.dynamic = usage === GL.DYNAMIC_DRAW;
    if (!item.dynamic && data instanceof Float32Array) {
      pageData.set(item, data.subarray(offset ?? 0, length ? (offset ?? 0) + length : undefined));
    }
    writes.push({ item, allocation: item.capacity, payload: reserve ? 0 : item.capacity });
  });
  watch('bufferSubData', (_, target, destination, data, offset, length) => {
    const item = bound.get(target);
    const payload = bytes(data, offset, length);
    check(destination + payload <= item.capacity, 'Out-of-range buffer update');
    writes.push({ item, allocation: 0, payload });
  });
  watch('getUniformLocation', (location, program, name) => {
    if (name === 'u_origin' && location) {
      origins.add(location);
    }
    if (name === 'u_width' && location) {
      widths.add(location);
    }
  });
  watch('uniform1f', (_, location, value) => {
    if (widths.has(location)) {
      width = value;
    }
  });
  watch('uniform2f', (_, location, u, v) => {
    if (origins.has(location)) {
      origin = [u, v].join();
    }
  });
  watch('bindVertexArray', (_, value) => (vao = value));
  watch('vertexAttribPointer', (_, index, size, type, normalized, stride) => {
    const item = bound.get(GL.ARRAY_BUFFER);
    if (index === 3 && size === 3 && stride === 60) {
      item.role = 'volume';
    } else if (index === 0 && size === 4) {
      item.role = 'ground';
    } else if (index === 0 && size === 3 && (stride === 96 || stride === 144)) {
      item.role = item.dynamic ? 'overlay' : 'line';
      item.stride = stride / Float32Array.BYTES_PER_ELEMENT;
      item.dynamicLine = item.dynamic;
      dynamicLines += Number(item.dynamic);
    } else {
      return;
    }
    if (item.role !== 'line') {
      pageData.delete(item);
    }
    meshes.set(vao, item);
  });
  watch('clear', () => {
    afterVolumes = false;
    spans.length = 0;
  });
  watch('drawElementsInstanced', () => {
    const item = meshes.get(vao);
    check(item?.role === 'volume' && origin !== undefined, 'Unidentified volume page');
    item.origin = origin;
    visible.add(origin);
    afterVolumes = true;
  });
  watch('drawArraysInstanced', (_, _mode, _first, _count, instances) => {
    const item = meshes.get(vao);
    if (item?.role === 'line') {
      item.role = afterVolumes ? 'overlay' : 'ground';
      if (!afterVolumes) {
        pageData.delete(item);
      }
    }
    // Original endpoints and the prefix identify the directed leg. A
    // clipped page also stores the endpoints it actually draws at word 24.
    if (item?.role === 'overlay' && !item.dynamic && width === 3) {
      const data = pageData.get(item);
      const [u, v] = origin.split(',').map(Number);
      const point = (i) => [u + data[i] + data[i + 6], v + data[i + 1] + data[i + 7]];
      for (let i = 0; i < instances * item.stride; i += item.stride) {
        const flags = data[i + 23];
        check(!(flags & 3) || item.stride === 36, 'Missing route cut coordinates');
        const start = point(i),
          end = point(i + 3);
        const from = flags & 1 ? point(i + 24) : start;
        const to = flags & 2 ? point(i + 27) : end;
        const prefix = data[i + 21] + data[i + 22];
        spans.push({ origin, start, end, from, to, prefix, offset: distance(start, from) });
      }
    }
  });
  return {
    get requests() {
      return requests;
    },
    verifyRoute(points, anchors) {
      // Only the route uses three-pixel static overlays with aligned chunk anchors.
      // Hover is dynamic and marker pages use their own slot origins.
      const parts = spans
        .filter((part) => anchors.includes(part.origin))
        .sort((a, b) => a.prefix - b.prefix || a.offset - b.offset);
      let section = 0;
      let prefix = 0;
      for (let i = 1; i < points.length; i++) {
        const start = points[i - 1],
          end = points[i];
        let tail = start;
        while (parts[section]?.prefix === prefix) {
          const part = parts[section++];
          const size = distance(part.from, part.to);
          check(
            distance(part.start, start) === 0 && distance(part.end, end) === 0,
            'Wrong directed route',
          );
          check(
            distance(tail, part.from) === 0 &&
              size > 0 &&
              size + distance(part.to, end) === distance(tail, end),
            'Disconnected or reversed route section',
          );
          tail = part.to;
        }
        check(distance(tail, end) === 0, 'Incomplete route leg');
        prefix += distance(start, end);
      }
      check(section === parts.length, 'Unexpected route sections');
    },
    pixel({ x, y }) {
      const color = new Uint8Array(4);
      const gl = context;
      gl.readPixels(
        Math.floor(x),
        gl.drawingBufferHeight - 1 - Math.floor(y),
        1,
        1,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        color,
      );
      check(color[3] === 255, 'Unreadable framebuffer');
      return [...color.slice(0, 3)];
    },
    finish() {
      const out = {
        allocBytes: 0,
        uploadBytes: 0,
        overlayBytes: 0,
        dynamicBytes: 0,
        groundBytes: 0,
        volumeBytes: 0,
        volumePages: 0,
        unseenLineBytes: 0,
        writes: writes.length,
        deleted: deleted.length,
        live,
        dynamicLines,
        removedDynamic: deleted.filter((b) => b.dynamicLine).length,
        visible: [...visible].sort(),
      };
      const changed = new Set();
      const volumes = new Set();
      for (const { item, allocation, payload } of writes) {
        out.allocBytes += allocation;
        out.uploadBytes += payload;
        if (item.role === 'overlay') {
          out.overlayBytes += payload;
        }
        if (item.dynamicLine) {
          out.dynamicBytes += payload;
        }
        if (item.role === 'ground') {
          out.groundBytes += payload;
        }
        if (item.role === 'line') {
          out.unseenLineBytes += payload;
        }
        if (item.role === 'volume') {
          out.volumeBytes += payload;
          volumes.add(item);
          if (item.origin) {
            changed.add(item.origin);
          }
        }
      }
      out.volumePages = volumes.size;
      out.changed = [...changed].sort();
      out.retiredGround = deleted.filter((item) => item.role === 'ground').length;
      writes.length = deleted.length = 0;
      visible.clear();
      return out;
    },
  };
}
