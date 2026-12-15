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
    [api.R8, 1],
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
  const textures = new WeakMap();
  const textBuffers = new WeakSet();
  const samplers = { msdf: 'u_msdf', sdf: 'u_sdf', runs: 'u_runs' };
  const names = ['msdf', 'plaques', 'pointers', 'sdf', 'runs'];
  const atlas = { msdf: 0, sdf: 0, runs: 0 };
  const samples = [];
  let atlasPeak = 0;
  let nextId = 0;
  window.addEventListener(
    'webglcontextlost',
    () => {
      atlas.msdf = atlas.sdf = atlas.runs = 0;
    },
    true,
  );
  const writes = [];
  let vao;
  let instances = 0;
  const counts = [0, 0, 0, 0, 0];
  const pointers = [];
  let ground = 0;
  let first = 0;
  let blend;
  // With the drawer shut, each clear starts a main view. The non-instanced
  // triangle into the first color target composites the second view.
  observe('clear', () => (first = instances));
  observe('drawArrays', () => {
    if (context.getParameter(api.DRAW_FRAMEBUFFER_BINDING)) {
      blend = { a: first, b: instances - first };
    }
  });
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
    writes.push({
      buffer,
      dst,
      bytes: range(data, offset, length),
      sourceCapacity: data.buffer.byteLength,
    });
  });
  // Attribute writes at submission. An RGBA8 allocation with no source could
  // be a color target or the run page. Only a sampled row identifies the latter.
  observe('texImage2D', (target, level, format, width, height, border, channels, type, data) => {
    const allocated = width * height * sizes.get(format);
    const kind = format === api.SRGB8_ALPHA8 || format === api.RG8 ? 'material' : undefined;
    const texture = { id: ++nextId, kind, format, width, height, allocated, slots: new Map() };
    textures.set(bound.get(textureUnit), texture);
    const write = { texture, width, height, allocated, bytes: data ? allocated : 0 };
    writes.push(write);
    if (format === api.RGBA8 && data) {
      window.labelMemory.page('msdf', data);
      if (channels !== api.RGBA || type !== api.UNSIGNED_BYTE || data.byteLength !== allocated) {
        throw new Error('Unexpected MSDF upload layout');
      }
      let hash = 2166136261;
      for (const byte of data) {
        hash = Math.imul(hash ^ byte, 16777619);
      }
      write.hash = hash >>> 0;
    }
  });
  observe('framebufferTexture2D', (target, point, unit, value) => {
    if (value) {
      textures.get(value).kind = 'target';
    }
  });
  observe('deleteTexture', (value) => {
    const texture = textures.get(value);
    if (texture?.kind in samplers) {
      writes.push({ texture, released: texture.allocated, bytes: 0 });
    }
  });

  // Fingerprint just the uploaded rectangle, honoring source offset and pitch.
  observe('texSubImage2D', (target, level, x, y, width, height, format, type, data, offset = 0) => {
    const texture = textures.get(bound.get(textureUnit));
    const stride = sizes.get(texture.format);
    const write = { texture, x, y, width, height, bytes: width * height * stride };
    writes.push(write);
    if (texture.kind === 'material') {
      return;
    }
    const pitch = context.getParameter(api.UNPACK_ROW_LENGTH) || width;
    if (
      level ||
      type !== api.UNSIGNED_BYTE ||
      context.getParameter(api.UNPACK_SKIP_PIXELS) ||
      context.getParameter(api.UNPACK_SKIP_ROWS) ||
      x % 64 ||
      y % 64 ||
      width % 64 ||
      height !== 64 ||
      width + x > 1024 ||
      y + height > 1024 ||
      (stride === 1 && width !== 64) ||
      offset + ((height - 1) * pitch + width) * stride > data.byteLength
    ) {
      throw new Error('Unaccounted label upload');
    }
    window.labelMemory.page(stride === 1 ? 'sdf' : 'runs', data);
    let hash = 2166136261;
    let mask = 2166136261;
    let nonzero = false;
    for (let row = 0; row < height; row++) {
      const start = offset + row * pitch * stride;
      for (let i = start; i < start + width * stride; i++) {
        const byte = data[i];
        if (byte) {
          nonzero = true;
        }
        hash = Math.imul(hash ^ byte, 16777619);
        // R8 has its contour at 0.5. In RGBA the last channel is coverage.
        if ((i + 1) % stride === 0) {
          mask = Math.imul(mask ^ (byte >> 7), 16777619);
        }
      }
    }
    if (!nonzero) {
      throw new Error('Empty atlas upload');
    }
    write.hash = hash >>> 0;
    write.mask = mask >>> 0;
    write.replaced = [];
    for (const [slot, old] of texture.slots) {
      if (old.y === y && old.x < x + width && old.x + old.width > x) {
        write.replaced.push(old.hash);
        texture.slots.delete(slot);
      }
    }
    texture.slots.set(y * 1024 + x, write);
  });
  function sampled(kind) {
    const program = context.getParameter(api.CURRENT_PROGRAM);
    const location = context.getUniformLocation(program, samplers[kind]);
    const texture =
      location && textures.get(bound.get(api.TEXTURE0 + context.getUniform(program, location)));
    if (
      !texture ||
      (texture.kind && texture.kind !== kind) ||
      texture.format !== (kind === 'sdf' ? api.R8 : api.RGBA8) ||
      (kind !== 'msdf' && (texture.width !== 1024 || texture.height !== 1024))
    ) {
      throw new Error('Unexpected texture for ' + kind);
    }
    texture.kind = kind;
    return texture;
  }
  observe('drawElementsInstanced', (mode, count, type, offset, rows) => (instances += rows));
  observe('drawArraysInstanced', (mode, first, count, rows) => {
    instances += rows;
    const label = labels.get(vao);
    if (!label) {
      return;
    }
    const program = context.getParameter(api.CURRENT_PROGRAM);
    if (context.getUniform(program, context.getUniformLocation(program, 'u_ground'))) {
      ground += rows;
    }
    textBuffers.add(label.buffer);
    // Only the untimed replay synchronizes with GL to inspect submitted rows.
    const saved = bound.get(api.ARRAY_BUFFER);
    const data = new Float32Array(rows * 11);
    context.bindBuffer(api.ARRAY_BUFFER, label.buffer);
    context.getBufferSubData(api.ARRAY_BUFFER, label.offset, data);
    context.bindBuffer(api.ARRAY_BUFFER, saved);
    const pages = {};
    for (let i = 0; i < data.length; i += 11) {
      const index = data[i + 10];
      const kind = names[index];
      if (!kind) {
        throw new Error('Unexpected label instance kind');
      }
      counts[index]++;
      if (index === 2) {
        const radius = data[i + 2] / 2;
        const height = data[i + 5];
        pointers.push({
          x: data[i] + radius,
          y: data[i + 1] + height - Math.sign(height) * radius,
        });
      }
      if (kind in samplers) {
        const page = (pages[kind] ??= sampled(kind));
        if (index !== 0) {
          const left = data[i + 6] * page.width;
          const top = data[i + 7] * page.height;
          const right = data[i + 8] * page.width;
          const bottom = data[i + 9] * page.height;
          const slot = page.slots.get(Math.floor(top / 64) * 65536 + Math.floor(left / 64) * 64);
          if (!slot || right > slot.x + slot.width || bottom > slot.y + slot.height) {
            throw new Error('Sample outside uploaded slot for ' + kind);
          }
          slot.sampled = true;
          samples.push({ kind, x: slot.x, y: slot.y, hash: slot.hash, mask: slot.mask });
        }
      }
    }
  });
  window.glSubmission = () => {
    for (const write of writes) {
      if (write.buffer) {
        write.kind = textBuffers.has(write.buffer) ? 'labels' : 'geometry';
        delete write.buffer;
      } else {
        const { kind, id, format } = write.texture;
        if (!kind || (write.mask !== undefined && !write.sampled)) {
          throw new Error('Unattributed or unused texture transfer');
        }
        Object.assign(write, { kind, id, format, generation });
        delete write.texture;
        if (kind in atlas) {
          atlas[kind] += (write.allocated ?? 0) - (write.released ?? 0);
          atlasPeak = Math.max(atlasPeak, atlas.msdf + atlas.sdf + atlas.runs);
          if (atlas.msdf > 2 ** 20 || atlas.sdf > 2 ** 20 || atlas.runs > 2 ** 22) {
            throw new Error('Atlas GPU budget exceeded');
          }
        }
      }
    }
    const result = {
      instances,
      ground,
      blend,
      counts: Object.fromEntries(names.map((name, i) => [name, counts[i]])),
      glyphs: counts[0] + counts[3] + counts[4],
      pointers: pointers.splice(0),
      samples: samples.splice(0),
      writes: writes.splice(0),
      atlas: { ...atlas },
      atlasPeak,
      generation,
    };
    ground = instances = 0;
    blend = undefined;
    counts.fill(0);
    return result;
  };
}
