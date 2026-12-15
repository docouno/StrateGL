// Inject before the page loads, only on the untimed replay. Track logical
// storage lifetimes independently of GL. Keep identities weak so the probe
// does not extend the lifetime of revoked names or released pixel buffers.
export function trackLabelMemory() {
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
    return raw;
  };

  function allocation(name, value, input) {
    if (allocations.has(value.buffer)) {
      return;
    }
    const { byteLength: bytes, length } = value;
    if (name === 'Float32Array' && Array.isArray(input) && length === 193 * 9) {
      glyphBytes += bytes;
    } else if (name === 'Int16Array' && length === 193 * 193) {
      pairBytes += bytes;
    } else if (name === 'Int32Array' && Array.isArray(input) && length === 1916 * 2) {
      sparseBytes += bytes;
    } else if (name === 'Uint8Array' && decodeBytes && bytes === (decodeBytes / 3) * 4) {
      allocations.set(value.buffer, { kind: 'msdf', bytes });
      record('msdf', bytes, decodeBytes);
      decodeBytes = 0;
    } else if (canvas && sizes[name]?.[length]) {
      const kind = sizes[name][length];
      allocations.set(value.buffer, { kind, bytes });
      work[kind] = (work[kind] ?? 0) + bytes;
      // A lazy allocation can happen while consuming the first ImageData.
      record(kind, bytes, previous);
    } else if (canvas && name === 'Uint8Array' && typeof input === 'number' && bytes >= 4096) {
      work.unattributed = (work.unattributed ?? 0) + bytes;
    }
  }
  for (const name of [...Object.keys(sizes), 'Int16Array']) {
    window[name] = new Proxy(window[name], {
      construct(target, args, receiver) {
        const value = Reflect.construct(target, args, receiver);
        allocation(name, value, args[0]);
        return value;
      },
    });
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
        return draw(...params);
      };
      context.getImageData = (...params) => {
        const image = read(...params);
        const bytes = image.data.buffer.byteLength;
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
        glyphBytes,
        pairBytes,
        sparseBytes,
        images,
        events: events.slice(),
      };
    },
  };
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
