// Installed only for the memory replay. Track storage at allocation time so a
// transient peak between frame callbacks survives the next delete or resize.
export function trackStorage() {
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
  observe('bufferData', (target, data, usage, offset = 0, length = 0) => {
    const size =
      typeof data === 'number'
        ? data
        : length
          ? length * data.BYTES_PER_ELEMENT
          : data.byteLength - offset * (data.BYTES_PER_ELEMENT ?? 1);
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
}
