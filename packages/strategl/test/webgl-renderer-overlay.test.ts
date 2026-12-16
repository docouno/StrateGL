import { describe, expect, it } from 'vitest';
import type { RenderOverlay } from '../src/render/backend.js';
import { WebGLRenderer } from '../src/render/webgl-renderer.js';
import { GLResources } from '../src/render/webgl-resources.js';

function overlay(revision: number): RenderOverlay {
  return {
    revision,
    polylines: [
      {
        color: [0, 1, 0, 1],
        width: 2,
        widthUnit: 'css',
        segments: new Float64Array([-1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]),
      },
    ],
  };
}

// The public backend copies descriptors. Engine pages can share the same
// immutable object, so exercise ownership directly below that boundary.
function fixture() {
  let vao: object | null = null;
  let buffer: object | null = null;
  let hook: (() => void) | undefined;
  const live = new Set<object>();
  const pairs = new Map<object, object>();
  let pointers = 0;
  let created = 0;
  function allocate() {
    const resource = {};
    created++;
    live.add(resource);
    return resource;
  }
  function release(resource: object) {
    expect(live.delete(resource)).toBe(true);
  }
  const gl = {
    createBuffer: allocate,
    createVertexArray: allocate,
    deleteBuffer: release,
    deleteVertexArray: release,
    bindBuffer(_: number, value: object | null) {
      buffer = value;
    },
    bindVertexArray(value: object | null) {
      vao = value;
    },
    bufferData() {
      pairs.set(vao!, buffer!);
      const run = hook;
      hook = undefined;
      run?.();
    },
    enableVertexAttribArray() {},
    vertexAttribDivisor() {},
    vertexAttribPointer() {
      expect(live.has(vao!)).toBe(true);
      expect(live.has(buffer!)).toBe(true);
      expect(pairs.get(vao!)).toBe(buffer);
      pointers++;
    },
  } as unknown as WebGL2RenderingContext;
  const renderer = Object.assign(Object.create(WebGLRenderer.prototype) as object, {
    gl,
    resources: new GLResources(gl),
    overlays: new Map(),
    staticOverlays: new WeakMap(),
  }) as unknown as WebGLRenderer;
  return {
    interrupt(run: () => void) {
      hook = run;
    },
    set(id: string, value: RenderOverlay | null, current = () => true) {
      renderer.setOverlay(id, value, current);
      expect([vao, buffer]).toEqual([null, null]);
    },
    get size() {
      return live.size;
    },
    get created() {
      return created;
    },
    get pointers() {
      return pointers;
    },
  };
}

describe('shared static overlay ownership', () => {
  it('detaches an old shared owner exactly once on nested removal', () => {
    const lab = fixture();
    const old = overlay(1);
    lab.set('a', old);
    lab.set('b', old);
    expect(lab.created).toBe(2);
    let valid = true;
    lab.interrupt(() => {
      valid = false;
      lab.set('a', null);
    });
    lab.set('a', overlay(2), () => valid);
    expect(lab.size).toBe(2);
    expect(lab.pointers).toBe(8);
    lab.set('b', null);
    expect(lab.size).toBe(0);
  });

  it.each(['a', 'b'])('balances a duplicate static upload into slot %s', (id) => {
    const lab = fixture();
    const same = overlay(1);
    lab.interrupt(() => lab.set(id, same));
    lab.set('a', same);
    expect(lab.created).toBe(4);
    expect(lab.pointers).toBe(16);
    expect(lab.size).toBe(2);
    lab.set('a', null);
    expect(lab.size).toBe(id === 'a' ? 0 : 2);
    lab.set('b', null);
    expect(lab.size).toBe(0);
  });

  it('drops a displaced entry when the slot returns to the original descriptor', () => {
    const lab = fixture();
    const same = overlay(1);
    lab.interrupt(() => lab.set('a', overlay(2)));
    lab.set('a', same);
    lab.set('b', same);
    expect(lab.size).toBe(2);
    lab.set('a', null);
    lab.set('b', null);
    expect(lab.size).toBe(0);
  });
});
