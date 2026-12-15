// Inject before the page loads, only on the untimed replay. Track logical
// storage lifetimes independently of GL. Keep identities weak so the probe
// does not extend the lifetime of revoked names or released pixel buffers.
export function trackLabelMemory(compareMasks = false) {
  const allocations = new WeakMap();
  const pages = {};
  const work = {};
  const sizes = {
    Float32Array: { 4096: 'distance' },
    Float64Array: { 64: 'line', 65: 'edges' },
    Int32Array: { 64: 'vertices' },
    Uint8Array: { 1048576: 'mono', 4194304: 'color' },
  };
  const events = [];
  let live = 0;
  let peak = 0;
  let canvas;
  let canvasBytes = 0;
  let decodeBytes = 0;
  let encodedBytes = 0;
  let glyphBytes = 0;
  let pairBytes = 0;
  let sparseBytes = 0;
  let images = 0;
  let fills = 0;
  let previous = 0;
  let msdfHash;
  let text;
  const masks = new Map();

  function record(kind, change, temporary = 0) {
    live += change;
    peak = Math.max(peak, live + temporary);
    events.push({ kind, change, temporary, live });
    if (peak > 8 * 1024 * 1024) {
      throw new Error('CPU label storage budget exceeded');
    }
  }

  const decode = window.atob;
  window.atob = (value) => {
    const raw = decode(value);
    if (encodedBytes) {
      throw new Error('Repeated atlas decode');
    }
    encodedBytes = value.length;
    decodeBytes = raw.length;
    // Reconstruct the expected RGBA fingerprint directly from the encoded RGB,
    // before the renderer creates its upload buffer.
    let hash = 2166136261;
    for (let i = 0; i < raw.length; i++) {
      hash = Math.imul(hash ^ raw.charCodeAt(i), 16777619);
      if (i % 3 === 2) {
        hash = Math.imul(hash ^ 255, 16777619);
      }
    }
    msdfHash = hash >>> 0;
    return raw;
  };

  const pixelStores = [
    'ArrayBuffer',
    'SharedArrayBuffer',
    'DataView',
    'Uint8ClampedArray',
    'Uint8Array',
    'Int8Array',
  ];
  function backing(value) {
    return ArrayBuffer.isView(value) ? value.buffer : value;
  }
  function allocation(name, value, input) {
    const buffer = backing(value);
    if (allocations.has(buffer)) {
      return;
    }
    const { byteLength: bytes } = buffer;
    const { length } = value;
    if (name === 'Float32Array' && Array.isArray(input) && length === 193 * 9) {
      allocations.set(buffer, { kind: 'glyphs', bytes });
      glyphBytes += bytes;
    } else if (name === 'Int16Array' && length === 193 * 193) {
      allocations.set(buffer, { kind: 'pairs', bytes });
      pairBytes += bytes;
    } else if (name === 'Int32Array' && Array.isArray(input) && length === 1916 * 2) {
      allocations.set(buffer, { kind: 'sparse', bytes });
      sparseBytes += bytes;
    } else if (name === 'Uint8Array' && decodeBytes && bytes === (decodeBytes / 3) * 4) {
      allocations.set(buffer, { kind: 'msdf', bytes });
      record('msdf', bytes, decodeBytes);
      decodeBytes = 0;
    } else if (canvas && sizes[name]?.[length]) {
      const kind = sizes[name][length];
      allocations.set(buffer, { kind, bytes });
      work[kind] = (work[kind] ?? 0) + bytes;
      // A lazy allocation can happen while consuming the first ImageData.
      record(kind, bytes, previous);
    } else if (
      allocations.has(backing(input)) ||
      ((canvas || encodedBytes) &&
        (bytes >= 1024 ** 2 || (bytes >= 4096 && pixelStores.includes(name))))
    ) {
      // An unknown page or tile-sized copy invalidates the run even when its
      // exact lifetime is unknown. Charge its backing store once immediately.
      allocations.set(buffer, { kind: 'unattributed', bytes });
      work.unattributed = (work.unattributed ?? 0) + bytes;
      record('unattributed', bytes, previous);
    }
  }
  const constructors = new Set([
    ...pixelStores,
    ...Object.keys(sizes),
    'Int16Array',
    'Uint16Array',
    'Uint32Array',
    'Float16Array',
    'BigInt64Array',
    'BigUint64Array',
  ]);
  for (const name of constructors) {
    if (!window[name]) {
      continue;
    }
    window[name] = new Proxy(window[name], {
      construct(target, args, receiver) {
        const value = Reflect.construct(target, args, receiver);
        allocation(name, value, args[0]);
        return value;
      },
    });
    // The global and a pixel view's own constructor must agree. Copies
    // created through either reference need to enter the same ledger.
    window[name].prototype.constructor = window[name];
  }

  // Native copies bypass the global constructors. Track direct copies of
  // known stores, including views whose element type differs from the page.
  for (const [target, methods] of [
    [
      Object.getPrototypeOf(Uint8Array.prototype),
      ['slice', 'map', 'filter', 'with', 'toReversed', 'toSorted', 'set'],
    ],
    [Object.getPrototypeOf(Uint8Array), ['from']],
    [ArrayBuffer.prototype, ['slice']],
    [window, ['structuredClone']],
  ]) {
    for (const method of methods) {
      const copy = target[method];
      target[method] = function (...args) {
        const source = target === window || method === 'from' || method === 'set' ? args[0] : this;
        const result = copy.apply(this, args);
        if (allocations.has(backing(source))) {
          // A length-only constructor cannot identify the source. set writes
          // an existing view, and from may already have charged the result.
          const destination = method === 'set' ? this : result;
          allocation(destination.constructor.name, destination, source);
        }
        return result;
      };
    }
  }

  // Exercise the hooks before loading the stress scene. Tiny copies must
  // register by source identity alone, without any size-based classification.
  if (compareMasks) {
    const source = new Uint32Array(2);
    allocations.set(source.buffer, { kind: 'control', bytes: source.byteLength });
    const target = new Uint32Array(6);
    const view = target.subarray(1, 3);
    view.set(source);
    view.set(new Uint32Array(source.buffer));
    const copies = [
      target,
      new Uint32Array(source),
      new source.constructor(source),
      new Uint8ClampedArray(source),
      Uint32Array.from(source),
      source.buffer.slice(0),
      structuredClone(source),
      source.slice(),
      source.map((v) => v),
      source.filter(() => true),
      source.with(0, 0),
      source.toReversed(),
      source.toSorted(),
    ];
    const expected = copies.reduce((sum, store) => sum + store.byteLength, 0);
    if (
      copies.some((store) => !allocations.has(backing(store))) ||
      events.length !== copies.length ||
      work.unattributed !== expected ||
      peak !== expected
    ) {
      throw new Error('CPU probe missed or double-counted a direct pixel copy');
    }
    events.length = live = peak = 0;
    delete work.unattributed;
  }

  const original = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (kind, ...args) {
    const context = original.call(this, kind, ...args);
    if (kind === '2d' && !this.isConnected && this !== canvas) {
      if (canvas || !context) {
        throw new Error('Unexpected raster surface');
      }
      canvas = this;
      canvasBytes = canvas.width * canvas.height * 4;
      record('canvas', canvasBytes);
      for (const prop of ['width', 'height']) {
        const descriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, prop);
        Object.defineProperty(canvas, prop, {
          get: descriptor.get,
          set(value) {
            descriptor.set.call(this, value);
            const bytes = canvas.width * canvas.height * 4;
            record('resize', bytes - canvasBytes);
            canvasBytes = bytes;
          },
        });
      }
      const measure = context.measureText.bind(context);
      context.measureText = (text) => {
        previous = 0;
        return measure(text);
      };
      const draw = context.fillText.bind(context);
      const read = context.getImageData.bind(context);
      context.fillText = (...params) => {
        fills++;
        if (compareMasks) {
          text = params[0];
        }
        return draw(...params);
      };
      context.getImageData = (...params) => {
        const image = read(...params);
        const bytes = image.data.buffer.byteLength;
        allocations.set(image.data.buffer, { kind: 'image', bytes });
        // In the stress run each raster is a single draw. Capture its shape
        // before any distance transform, packing, eviction or GPU upload.
        if (compareMasks && fills === 1) {
          let mask = 2166136261;
          for (let i = 3; i < image.data.length; i += 4) {
            mask = Math.imul(mask ^ (image.data[i] >> 7), 16777619);
          }
          masks.set(text, mask >>> 0);
        }
        // A composed CJK line is compared against the still-live browser
        // rendering. Other reads consume the image before starting another.
        record('image', 0, bytes + (fills > 1 ? previous : 0));
        images++;
        previous = bytes;
        fills = 0;
        return image;
      };
    }
    return context;
  };

  window.labelMemory = {
    page(kind, data) {
      const allocation = allocations.get(data.buffer);
      const expected = { msdf: 'msdf', sdf: 'mono', runs: 'color' }[kind];
      if (allocation?.kind !== expected || (pages[kind] && pages[kind] !== allocation)) {
        throw new Error('Unattributed or replaced CPU page ' + kind);
      }
      pages[kind] = allocation;
    },
    reads: () => images,
    report() {
      const mirrors = Object.fromEntries(Object.entries(pages).map(([k, b]) => [k, b.bytes]));
      return {
        peak,
        live,
        mirrors,
        canvasBytes,
        work,
        encodedBytes,
        msdfHash,
        masks: [...masks],
        glyphBytes,
        pairBytes,
        sparseBytes,
        images,
        events: events.slice(),
      };
    },
  };
}

export function checkMsdf(write, cpu, generation) {
  if (
    write.generation !== generation ||
    !write.bytes ||
    write.bytes !== write.allocated ||
    write.bytes !== cpu.mirrors.msdf ||
    !Number.isInteger(write.hash) ||
    write.hash !== cpu.msdfHash
  ) {
    throw new Error('Missing or incorrect MSDF transfer in generation ' + generation);
  }
}

export function checkMemory(cpu, gl, dynamic) {
  const { mirrors, work, canvasBytes, peak, live, images, glyphBytes, pairBytes } = cpu;
  const { msdf, sdf, runs } = gl.atlas;
  const expected = dynamic
    ? {
        distance: 32768,
        vertices: 256,
        line: 512,
        edges: 520,
        mono: 2 * 1024 ** 2,
        color: 4 * 1024 ** 2,
      }
    : {};
  if (
    Object.keys(work).length !== Object.keys(expected).length ||
    Object.keys(work).some((key) => work[key] !== expected[key]) ||
    canvasBytes !== (dynamic ? 1024 * 64 * 4 : 0) ||
    !msdf ||
    msdf !== mirrors.msdf ||
    sdf !== (mirrors.sdf ?? 0) ||
    runs !== (mirrors.runs ?? 0) ||
    Boolean(images) !== dynamic ||
    glyphBytes !== 193 * 9 * 4 ||
    pairBytes !== 193 * 193 * 2 ||
    cpu.sparseBytes !== 1916 * 2 * 4 ||
    peak > 8 * 1024 * 1024 ||
    gl.atlasPeak !== msdf + sdf + runs ||
    peak <= live
  ) {
    throw new Error(
      'Unaccounted label memory ' + JSON.stringify({ ...cpu, events: undefined, gpu: gl.atlas }),
    );
  }
  return {
    gpuPeak: gl.atlasPeak,
    textures: gl.atlas,
    cpuPeak: peak,
    cpuRetained: live,
    glyphBytes,
    pairBytes,
    images,
  };
}
