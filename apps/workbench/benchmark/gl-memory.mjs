// Installed only for the memory replay. Track storage at allocation time so a
// transient peak between frame callbacks survives the next delete or resize.
export function trackStorage(inspectLabels = false) {
  const api = WebGL2RenderingContext;
  const bound = new Map();
  const live = new Map();
  const totals = { buffers: 0, textures: 0, renderbuffers: 0 };
  let textureUnit = api.TEXTURE0;
  let bytes = 0;
  let peak = 0;
  let generation = 0;
  let context;

  function record(kind, resource, size) {
    if (!resource || !Number.isSafeInteger(size)) {
      throw new Error('Unrecognized WebGL storage');
    }
    const change = size - (live.get(resource) ?? 0);
    totals[kind] += change;
    bytes += change;
    peak = Math.max(peak, bytes);
    if (size) {
      live.set(resource, size);
    } else {
      live.delete(resource);
    }
  }

  window.glStorage = (resetPeak = false) => {
    const result = { ...totals, generation, bytes, peak };
    if (resetPeak) {
      peak = bytes;
    }
    return result;
  };
  window.addEventListener(
    'webglcontextlost',
    () => {
      generation++;
      bound.clear();
      live.clear();
      textureUnit = api.TEXTURE0;
      totals.buffers = totals.textures = totals.renderbuffers = bytes = peak = 0;
    },
    true,
  );

  const sizes = new Map([
    [api.RG8, 2],
    [api.RGBA8, 4],
    [api.SRGB8_ALPHA8, 4],
    [api.RGBA16F, 8],
    [api.DEPTH_COMPONENT24, 3],
  ]);

  function observe(method, account) {
    const original = api.prototype[method];
    api.prototype[method] = function (...args) {
      context ??= this;
      if (this !== context) {
        throw new Error('Expected one Workbench context');
      }
      const result = original.apply(this, args);
      account(...args);
      return result;
    };
  }

  // This renderer explicitly binds the destination before each storage call.
  for (const kind of ['Buffer', 'Renderbuffer', 'Texture']) {
    observe('bind' + kind, (target, resource) => {
      bound.set(kind === 'Texture' ? textureUnit : target, resource);
    });
    observe('delete' + kind, (resource) => {
      if (resource) {
        record(kind.toLowerCase() + 's', resource, 0);
      }
    });
  }
  observe('activeTexture', (unit) => (textureUnit = unit));
  function range(data, offset = 0, length = 0) {
    const stride = data.BYTES_PER_ELEMENT ?? 1;
    return length ? length * stride : data.byteLength - offset * stride;
  }
  observe('bufferData', (target, data, usage, offset, length) => {
    const size = typeof data === 'number' ? data : range(data, offset, length);
    record('buffers', bound.get(target), size);
  });
  observe('texImage2D', (target, level, format, width, height) => {
    if (target !== api.TEXTURE_2D || level !== 0) {
      throw new Error('Unexpected texture layout');
    }
    record('textures', bound.get(textureUnit), width * height * sizes.get(format));
  });
  observe('renderbufferStorage', (target, format, width, height) => {
    record('renderbuffers', bound.get(target), width * height * sizes.get(format));
  });

  if (!inspectLabels) {
    return;
  }

  // Volume attributes and labels both use DYNAMIC_DRAW. Identify label
  // buffers by the VAO's two-component origin and 11-float instance stride.
  const labels = new WeakMap();
  const formats = new WeakMap();
  const writes = [];
  let vao;
  let instances = 0;
  let glyphs = 0;
  const pointers = [];
  observe('bindVertexArray', (value) => (vao = value));
  observe('vertexAttribPointer', (location, size, type, normalized, stride, offset) => {
    if (location === 0 && size === 2 && stride === 44) {
      labels.set(vao, { buffer: bound.get(api.ARRAY_BUFFER), offset });
    }
  });
  observe('bufferData', (target, data) => {
    const buffer = bound.get(target);
    const allocated = live.get(buffer) ?? 0;
    writes.push({ buffer, allocated, bytes: typeof data === 'number' ? 0 : allocated });
  });
  observe('bufferSubData', (target, dst, data, offset, length) => {
    const buffer = bound.get(target);
    writes.push({ buffer, dst, bytes: range(data, offset, length) });
  });
  observe('texImage2D', (target, level, format, width, height, border, channels, type, data) => {
    const allocated = width * height * sizes.get(format);
    const kind = !data ? 'target' : format === api.RGBA8 ? 'msdf' : 'material';
    formats.set(bound.get(textureUnit), { kind, format });
    writes.push({ kind, width, height, allocated, bytes: data ? allocated : 0 });
  });
  observe('texSubImage2D', (target, level, x, y, width, height) => {
    const { kind, format } = formats.get(bound.get(textureUnit));
    writes.push({ kind, width, height, bytes: width * height * sizes.get(format) });
  });
  observe('drawElementsInstanced', (mode, count, type, offset, rows) => (instances += rows));
  const textBuffers = new WeakSet();
  observe('drawArraysInstanced', (mode, first, count, rows) => {
    instances += rows;
    const label = labels.get(vao);
    if (!label) {
      return;
    }
    textBuffers.add(label.buffer);
    // Only the untimed replay synchronizes with GL to inspect submitted rows.
    const saved = bound.get(api.ARRAY_BUFFER);
    const data = new Float32Array(rows * 11);
    context.bindBuffer(api.ARRAY_BUFFER, label.buffer);
    context.getBufferSubData(api.ARRAY_BUFFER, label.offset, data);
    context.bindBuffer(api.ARRAY_BUFFER, saved);
    for (let i = 0; i < data.length; i += 11) {
      const kind = data[i + 10];
      if (kind === 0) {
        glyphs++;
      } else if (kind === 2) {
        const radius = data[i + 2] / 2;
        const height = data[i + 5];
        pointers.push({
          x: data[i] + radius,
          y: data[i + 1] + height - Math.sign(height) * radius,
        });
      }
    }
  });
  window.glSubmission = () => {
    for (const write of writes) {
      if (write.buffer) {
        write.kind = textBuffers.has(write.buffer) ? 'labels' : 'geometry';
        delete write.buffer;
      }
    }
    const result = { instances, glyphs, pointers: pointers.splice(0), writes: writes.splice(0) };
    instances = glyphs = 0;
    return result;
  };
}
