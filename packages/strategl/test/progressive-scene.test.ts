import v8 from 'node:v8';
import vm from 'node:vm';
import { expect, it, vi } from 'vitest';
import * as a11y from '../src/interaction/accessibility.js';
import { pickScene } from '../src/interaction/pick.js';
import {
  buildHighlights,
  buildOverviewTargets,
  buildTargetIndex,
  type TargetIndex,
} from '../src/interaction/target-index.js';
import { layoutGraph, packScene } from '../src/layout.js';
import { COARSE, FULL } from '../src/layout/detail.js';
import { encodeEdges } from '../src/layout/edges.js';
import { readGraph } from '../src/layout/graph.js';
import type { LayoutGraph, LayoutOptions } from '../src/layout/model.js';
import { drain } from '../src/layout/steps.js';
import type { GraphDelivery } from '../src/progressive/produce.js';
import type { GraphState } from '../src/progressive/source.js';
import { buildTargetDataFromSnapshot } from '../src/progressive/validate-delivery.js';
import type {
  RenderBackendState,
  RenderChunk,
  RenderFrame,
  RenderOverlay,
} from '../src/render/backend.js';
import { SEGMENT_STRIDE, type ChunkData } from '../src/render/descriptors.js';
import { WebGLRenderer } from '../src/render/webgl-renderer.js';
import * as webgl from '../src/render/webgl2.js';
import { worldPalette } from '../src/runtime/appearance.js';
import { mount, type EngineInteraction, type PyramidScene } from '../src/runtime/engine.js';
import * as hosts from '../src/runtime/graph-host.js';
import { prepareGraphScene } from '../src/runtime/graph-scene.js';
import * as ground from '../src/runtime/ground.js';
import { createHighlights } from '../src/runtime/highlights.js';
import * as runtimeInput from '../src/runtime/input.js';
import * as lines from '../src/runtime/lines.js';
import { createLodFrame } from '../src/runtime/lod-pages.js';
import * as runtimeScene from '../src/runtime/scene.js';
import { prepareScene, type SceneBinding } from '../src/runtime/scene.js';
import { summaryTemplates } from '../src/runtime/summary-blocks.js';
import * as surface from '../src/runtime/surface-size.js';
import * as transport from '../src/transport.js';
import { createViewportCamera, type ViewportCamera } from '../src/viewport/camera.js';
import { attachViewportNavigation } from '../src/viewport/navigation.js';
import * as assemblies from '../src/world/compile.js';
import { Prisms } from '../src/world/prisms.js';
import { Element as A11yElement } from './accessibility-fixture.js';
import { produceGraph } from './produce-graph.js';
import { summaryGraph } from './summary-fixture.js';

vi.mock('../src/render/webgl-renderer.js', () => ({
  WebGLRenderer: class {
    readonly resources: { check: () => void };
    constructor(gl?: { NO_ERROR?: number; getError?: () => number }) {
      this.resources = {
        check() {
          if (gl?.getError && gl.getError() !== (gl.NO_ERROR ?? 0)) {
            throw new Error('Mock GL error');
          }
        },
      };
    }
    poll() {
      return true;
    }
    finish() {}
    setAtlas() {}
    interruptDraw() {}
    dispose() {}
  },
}));
vi.mock('../src/runtime/surface-size.js', () => ({
  observeRuntimeSurface: () => ({
    readSize: () => ({ width: 0, height: 0 }),
    sizeIsCurrent: () => true,
  }),
}));
vi.mock('../src/runtime/input.js', () => ({
  attachRuntimeInput: () => ({
    placement: {
      active: false,
      revision: 0,
      cancel: () => false,
      prepare() {},
      commit() {},
      release() {},
    },
    detach() {},
    reset() {},
    hoverPreparedIntact: true,
    prepareHover() {},
    commitHover() {},
    discardHover() {},
    recordHover() {},
    commitMove() {},
    commit() {},
    flush() {},
    dispose() {},
  }),
}));
vi.mock(import('../src/interaction/accessibility.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  attachRuntimeAccessibility(_surface, _options, _keys, _receiver, onAttach) {
    const handle = { detach: () => undefined, dispose() {} };
    onAttach?.(handle);
    return handle;
  },
}));

const world = assemblies.compileWorldPack(Prisms);
const lod = { maxInstances: 10_000 };

it('keeps frame interruption and resolve tracking on the engine-owned backend', () => {
  const gl = { isContextLost: () => true };
  for (const create of [webgl.createWebGL2Backend, webgl.createExperimentalLodBackend]) {
    const canvas = Object.assign(new EventTarget(), { getContext: () => gl });
    const backend = create(canvas as unknown as HTMLCanvasElement);
    expect(backend).not.toHaveProperty('interruptDraw');
    expect(backend).not.toHaveProperty('hasBindings');
    expect(backend).not.toHaveProperty('enteredResolve');
    expect(backend).not.toHaveProperty('didEnterResolve');
    backend.dispose();
  }
});

it('stays disposed when a renderer query disposes the backend', () => {
  vi.useFakeTimers();
  const release = vi.spyOn(WebGLRenderer.prototype, 'dispose');
  try {
    const states: string[] = [];
    const gl = {
      NO_ERROR: 0,
      getError: () => 0,
      isContextLost: () => false,
      getExtension(name: string) {
        if (name === 'WEBGL_debug_renderer_info') {
          backend.dispose();
        }
        return null;
      },
    };
    const canvas = Object.assign(new EventTarget(), { getContext: () => gl });
    const backend = webgl.createWebGL2Backend(canvas as unknown as HTMLCanvasElement, {
      onStateChange: (state) => states.push(state),
    });
    vi.runAllTimers();
    expect(states).toEqual(['disposed']);
    expect(backend.state).toBe('disposed');
    expect(release).toHaveBeenCalledOnce();
  } finally {
    release.mockRestore();
    vi.useRealTimers();
  }
});

it('does not restart shader polling after disposal during a context restore', () => {
  vi.useFakeTimers();
  try {
    let lost = true;
    const gl = {
      NO_ERROR: 0,
      getError: () => 0,
      isContextLost: () => lost,
      getExtension(name: string) {
        if (name === 'KHR_parallel_shader_compile') {
          backend.dispose();
        }
        return null;
      },
    };
    const canvas = Object.assign(new EventTarget(), { getContext: () => gl });
    const backend = webgl.createWebGL2Backend(canvas as unknown as HTMLCanvasElement);
    lost = false;
    canvas.dispatchEvent(new Event('webglcontextrestored'));
    expect(backend.state).toBe('disposed');
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('rolls back publishCatalog when commitSceneChunks throws online or nested', () => {
  vi.useFakeTimers();
  const gl = {
    NO_ERROR: 0,
    RENDERER: 0x1f01,
    getError: () => 0,
    getParameter: () => 'MockGL',
    isContextLost: () => false,
    getExtension: () => null,
  };
  const canvas = Object.assign(new EventTarget(), { getContext: () => gl });
  const backend = webgl.createOwnedWebGL2Backend(canvas as unknown as HTMLCanvasElement, {});
  try {
    vi.runAllTimers();
    expect(backend.state).toBe('ready');
    const published: string[] = [];
    expect(() =>
      backend.commitSceneChunks(
        () => {
          throw new Error('online boom');
        },
        false,
        () => published.push('online-failed'),
      ),
    ).toThrow('online boom');
    expect(published).toEqual([]);

    backend.commitSceneChunks(
      () => {
        expect(() =>
          backend.commitSceneChunks(
            () => {
              throw new Error('nested boom');
            },
            false,
            () => published.push('nested-failed'),
          ),
        ).toThrow('nested boom');
      },
      false,
      (online) => published.push('outer:' + online),
    );
    expect(published).toEqual(['outer:true']);
  } finally {
    backend.dispose();
    vi.useRealTimers();
  }
});

it('routes nested offline commitSceneChunks through publishCatalog without mid-update or stale publishes', () => {
  const gl = {
    NO_ERROR: 0,
    RENDERER: 0x1f01,
    getError: () => 0,
    getParameter: () => 'MockGL',
    isContextLost: () => true,
    getExtension: () => null,
  };
  const canvas = Object.assign(new EventTarget(), { getContext: () => gl });
  const backend = webgl.createOwnedWebGL2Backend(canvas as unknown as HTMLCanvasElement, {});
  try {
    expect(backend.state).toBe('lost');
    const events: string[] = [];

    // 1. Nested offline commit defers inner publish until outer finishes and drops superseded outer publish.
    backend.commitSceneChunks(
      () => {
        events.push('outer:start:' + backend.hasBindings());
        backend.commitSceneChunks(
          () => {
            events.push('inner:body:' + backend.hasBindings());
          },
          false,
          (online) => events.push('inner:publish:' + online),
        );
        events.push('outer:after-inner:' + backend.hasBindings());
      },
      false,
      (online) => events.push('outer:publish:' + online),
    );
    expect(backend.hasBindings()).toBe(false);
    expect(events).toEqual([
      'outer:start:true',
      'inner:body:true',
      'outer:after-inner:true',
      'inner:publish:false',
    ]);

    // 2. Throwing nested offline commit rolls back publishCatalog to outer publish.
    events.length = 0;
    backend.commitSceneChunks(
      () => {
        expect(() =>
          backend.commitSceneChunks(
            () => {
              throw new Error('offline inner boom');
            },
            false,
            () => events.push('inner:failed'),
          ),
        ).toThrow('offline inner boom');
      },
      false,
      (online) => events.push('outer:publish:' + online),
    );
    expect(events).toEqual(['outer:publish:false']);

    // 3. Standalone throwing offline commit publishes nothing.
    events.length = 0;
    expect(() =>
      backend.commitSceneChunks(
        () => {
          throw new Error('offline standalone boom');
        },
        false,
        () => events.push('standalone:failed'),
      ),
    ).toThrow('offline standalone boom');
    expect(events).toEqual([]);

    // 4. Outer throw after a committed inner offline update still drains inner publish while preserving outer error.
    events.length = 0;
    expect(() =>
      backend.commitSceneChunks(
        () => {
          backend.commitSceneChunks(
            () => {},
            false,
            (online) => events.push('committed-inner:' + online),
          );
          throw new Error('outer after inner boom');
        },
        false,
        () => events.push('outer:stale'),
      ),
    ).toThrow('outer after inner boom');
    expect(backend.hasBindings()).toBe(false);
    expect(events).toEqual(['committed-inner:false']);

    // 5. Same-function-reference outer throw after a committed inner offline update keeps the inner publish.
    events.length = 0;
    const sharedOffline = (online: boolean) => events.push('shared:' + online);
    expect(() =>
      backend.commitSceneChunks(
        () => {
          backend.commitSceneChunks(() => {}, false, sharedOffline);
          throw new Error('shared offline outer boom');
        },
        false,
        sharedOffline,
      ),
    ).toThrow('shared offline outer boom');
    expect(backend.hasBindings()).toBe(false);
    expect(events).toEqual(['shared:false']);
  } finally {
    backend.dispose();
  }
});

it('defers publishCatalog through batchSceneChunks across mid-batch context loss and preserves same-callback inner commits', () => {
  vi.useFakeTimers();
  let lost = false;
  const gl = {
    NO_ERROR: 0,
    RENDERER: 0x1f01,
    getError: () => 0,
    getParameter: () => 'MockGL',
    isContextLost: () => lost,
    getExtension: () => null,
  };
  const canvas = Object.assign(new EventTarget(), { getContext: () => gl });
  const backend = webgl.createOwnedWebGL2Backend(canvas as unknown as HTMLCanvasElement, {});
  try {
    vi.runAllTimers();
    expect(backend.state).toBe('ready');
    const events: string[] = [];

    // 1. Same-function-reference rollback online: outer throw after committed inner still invokes inner publish.
    const sharedOnline = (online: boolean) => events.push('shared:' + online);
    expect(() =>
      backend.commitSceneChunks(
        () => {
          backend.commitSceneChunks(() => {}, false, sharedOnline);
          throw new Error('shared online outer boom');
        },
        false,
        sharedOnline,
      ),
    ).toThrow('shared online outer boom');
    expect(events).toEqual(['shared:true']);

    // 2. Context loss during commitSceneChunks inside batchSceneChunks must not flush mid-batch,
    // and a follow-up offline commitSceneChunks inside the same batchSceneChunks must keep hasBindings() === true.
    events.length = 0;
    backend.batchSceneChunks(() => {
      backend.commitSceneChunks(
        () => {
          lost = true;
          canvas.dispatchEvent(new Event('webglcontextlost'));
        },
        false,
        (online) => events.push('outer-lost:' + online),
      );
      events.push('between-commits:hasBindings=' + backend.hasBindings());
      backend.commitSceneChunks(
        () => {
          events.push('inner-offline:hasBindings=' + backend.hasBindings());
        },
        false,
        (online) => events.push('inner-offline:' + online),
      );
      events.push('end-of-batch:hasBindings=' + backend.hasBindings());
    });
    expect(backend.hasBindings()).toBe(false);
    expect(events).toEqual([
      'between-commits:hasBindings=false',
      'inner-offline:hasBindings=true',
      'end-of-batch:hasBindings=false',
      'inner-offline:false',
    ]);

    // 3. No-op onlyIfMutated batchSceneChunks must not invoke pendingPublish if context.isContextLost()
    // synchronously disposes the backend during exit flush.
    const canvas2 = Object.assign(new EventTarget(), {
      getContext: () => ({
        ...gl,
        isContextLost() {
          if (disposeOnCheck) {
            disposeOnCheck = false;
            backend2.dispose();
          }
          return false;
        },
      }),
    });
    let disposeOnCheck = false;
    const backend2 = webgl.createOwnedWebGL2Backend(canvas2 as unknown as HTMLCanvasElement, {});
    const events2: string[] = [];
    try {
      vi.runAllTimers();
      expect(backend2.state).toBe('ready');
      backend2.batchSceneChunks(() => {
        backend2.commitSceneChunks(
          () => {},
          true,
          (online) => events2.push('disposed:' + online),
        );
        disposeOnCheck = true;
      }, true);
      expect(disposeOnCheck).toBe(false);
      expect(backend2.state).toBe('disposed');
      expect(events2).toEqual([]);
    } finally {
      backend2.dispose();
    }

    // 4. No-op onlyIfMutated batchSceneChunks must deliver online=false if context.isContextLost()
    //    synchronously dispatches webglcontextlost + webglcontextrestored (moving state to 'pending').
    let flipToPending = false;
    const canvas3 = Object.assign(new EventTarget(), {
      getContext: () => ({
        ...gl,
        isContextLost() {
          if (flipToPending) {
            flipToPending = false;
            canvas3.dispatchEvent(new Event('webglcontextlost'));
            canvas3.dispatchEvent(new Event('webglcontextrestored'));
          }
          return false;
        },
      }),
    });
    const backend3 = webgl.createOwnedWebGL2Backend(canvas3 as unknown as HTMLCanvasElement, {});
    const events3: string[] = [];
    try {
      vi.runAllTimers();
      expect(backend3.state).toBe('ready');
      backend3.batchSceneChunks(() => {
        backend3.commitSceneChunks(
          () => {},
          true,
          (online) => events3.push('pending:' + online),
        );
        flipToPending = true;
      }, true);
      expect(flipToPending).toBe(false);
      expect(backend3.state).toBe('pending');
      expect(events3).toEqual(['pending:false']);
    } finally {
      backend3.dispose();
    }

    // 5. Nested online commitSceneChunks(..., false, publish) inside batchSceneChunks(..., true)
    //    must flush resources.check() on commit so OUT_OF_MEMORY fails the backend immediately
    //    and suppresses publish.
    let failNextCheck = false;
    const canvas4 = Object.assign(new EventTarget(), {
      getContext: () => ({
        ...gl,
        isContextLost: () => false,
        getError() {
          if (failNextCheck) {
            failNextCheck = false;
            return 0x0505;
          }
          return 0;
        },
      }),
    });
    const backend4 = webgl.createOwnedWebGL2Backend(canvas4 as unknown as HTMLCanvasElement, {});
    const events4: string[] = [];
    let stateDuringBatch = '';
    try {
      vi.runAllTimers();
      expect(backend4.state).toBe('ready');
      backend4.batchSceneChunks(() => {
        backend4.commitSceneChunks(
          () => {
            failNextCheck = true;
          },
          false,
          (online) => events4.push('oom:' + online),
        );
        stateDuringBatch = backend4.state;
      }, true);
      expect(failNextCheck).toBe(false);
      expect(stateDuringBatch).toBe('failed');
      expect(backend4.state).toBe('failed');
      expect(events4).toEqual([]);
    } finally {
      backend4.dispose();
    }

    // 6. Reentrant GPU writes queued during flushGpu inside nested batchSceneChunks +
    //    commitSceneChunks must be drained before resources.check() (failing immediately on
    //    reentrant OOM and using a single gl.getError() round trip on success).
    for (const oomOnReentrant of [true, false] as const) {
      let getErrorCalls5 = 0;
      let reentrantFailed5 = false;
      const canvas5 = Object.assign(new EventTarget(), {
        getContext: () => ({
          ...gl,
          isContextLost: () => false,
          getError() {
            getErrorCalls5++;
            return reentrantFailed5 ? 0x0505 : 0;
          },
        }),
      });
      const backend5 = webgl.createOwnedWebGL2Backend(canvas5 as unknown as HTMLCanvasElement, {});
      let atlasCalls = 0;
      const atlasSpy = vi.spyOn(WebGLRenderer.prototype, 'setAtlas').mockImplementation(() => {
        if (++atlasCalls === 1) {
          backend5.setMaterialAtlas(null);
        } else if (atlasCalls === 2 && oomOnReentrant) {
          reentrantFailed5 = true;
        }
      });
      const events5: string[] = [];
      let stateDuringBatch5 = '';
      try {
        vi.runAllTimers();
        expect(backend5.state).toBe('ready');
        getErrorCalls5 = 0;
        backend5.batchSceneChunks(() => {
          backend5.commitSceneChunks(
            () => {
              backend5.setMaterialAtlas(null);
            },
            true,
            (online) => events5.push('reentrant:' + online),
          );
          stateDuringBatch5 = backend5.state;
        }, true);
        expect(atlasCalls).toBe(2);
        expect(getErrorCalls5).toBe(1);
        if (oomOnReentrant) {
          expect(stateDuringBatch5).toBe('failed');
          expect(backend5.state).toBe('failed');
          expect(events5).toEqual([]);
        } else {
          expect(stateDuringBatch5).toBe('ready');
          expect(events5).toEqual(['reentrant:true']);
        }
      } finally {
        atlasSpy.mockRestore();
        backend5.dispose();
      }
    }

    // 7. A replacement commitSceneChunks installed synchronously during deliverPublish's
    //    context.isContextLost() probe must supersede the outgoing publish callback so stale
    //    pub1 is never delivered out of order after pub2.
    let replaceOnLostCheck = false;
    let lost6 = false;
    const events6: string[] = [];
    const canvas6 = Object.assign(new EventTarget(), {
      getContext: () => ({
        ...gl,
        isContextLost() {
          if (replaceOnLostCheck) {
            replaceOnLostCheck = false;
            lost6 = true;
            canvas6.dispatchEvent(new Event('webglcontextlost'));
          }
          return lost6;
        },
      }),
    });
    const backend6 = webgl.createOwnedWebGL2Backend(canvas6 as unknown as HTMLCanvasElement, {
      onStateChange(nextState) {
        if (nextState === 'lost') {
          backend6.commitSceneChunks(
            () => {},
            false,
            (online) => events6.push('pub2:' + online),
          );
        }
      },
    });
    try {
      vi.runAllTimers();
      expect(backend6.state).toBe('ready');
      backend6.batchSceneChunks(() => {
        backend6.commitSceneChunks(
          () => {},
          true,
          (online) => events6.push('pub1:' + online),
        );
        replaceOnLostCheck = true;
      }, true);
      expect(replaceOnLostCheck).toBe(false);
      expect(events6).toEqual(['pub2:false']);
    } finally {
      backend6.dispose();
    }
  } finally {
    backend.dispose();
    vi.useRealTimers();
  }
});

// Hold the context lost so lifecycle tests never need a drawing surface.
function container(): HTMLElement {
  class Element extends EventTarget {
    readonly style = {};
    readonly ownerDocument: object = doc;
    append() {}
    prepend() {}
    remove() {}
    setAttribute() {}
    getContext() {
      return { isContextLost: () => true };
    }
  }
  const doc = {
    defaultView: {
      HTMLElement: Element,
      AbortController,
      AbortSignal,
      performance,
      matchMedia: () => new EventTarget(),
    },
    createElement: () => new Element(),
  };
  return new Element() as unknown as HTMLElement;
}

it('validates options and abort signals in minimal DOM realms without SVGLength or WebGL2', async () => {
  const host = container();
  expect(() => mount(host, null as unknown as Parameters<typeof mount>[1])).toThrow(RangeError);
  const { mountAsync } = await import('../src/start.js');
  await expect(
    mountAsync(
      host,
      { graph: { input: summaryGraph(), version }, lod },
      AbortSignal.abort(new Error('stopped')),
    ),
  ).rejects.toThrow('stopped');
});

const version = { source: 's', view: 'v', data: 'd', access: 'a', layout: 'l' };

function pendingPyramid(onAbort: () => void): PyramidScene {
  return {
    limits: { maxBytes: 2_097_152, maxRecords: 32_768 },
    cache: { maxBytes: 2_097_152, maxRecords: 32_768 },
    source: {
      root: { version, partId: 0, byteLength: 16_384, recordCount: 512 },
      loadEntityEdges: vi.fn(),
      locate: () => Promise.resolve(null),
      loadPart(_ref, signal) {
        signal.addEventListener('abort', onAbort);
        return new Promise<ArrayBuffer>(() => {});
      },
    },
  };
}

it('rejects a null initial scene but permits clearing a mounted scene', () => {
  const host = container();
  expect(() => mount(host, { scene: null as never })).toThrow(
    'Expected exactly one scene or graph',
  );
  const engine = mount(host, { scene: pendingPyramid(() => {}), lod });
  try {
    engine.setScene(null);
    expect(engine.interaction.installation).toBeNull();
    expect(() => engine.interaction.subscribe(() => {})).toThrow('No current interaction');
    expect(engine.getStats().pyramid).toBeNull();
  } finally {
    engine.dispose();
  }
});

it('keeps the interaction captured during pyramid abort detached from the new graph', () => {
  let stale!: EngineInteraction;
  const engine = mount(container(), {
    scene: pendingPyramid(() => {
      stale = engine.interaction;
    }),
    lod,
  });
  try {
    const installation = engine.setGraph({ input: summaryGraph(), version }, { lod });
    expect(engine.interaction.installation).toBe(installation);
    expect(() => stale.sync({ installation })).toThrow('No current interaction');
    expect(() => stale.subscribe(() => {})).toThrow('No current interaction');
  } finally {
    engine.dispose();
  }
});

it('revokes an incoming graph synchronously from the outgoing pyramid abort', async () => {
  const events: GraphState[] = [];
  const updates: EngineInteraction['installation'][] = [];
  let revokedInteraction: EngineInteraction | undefined;
  const workerFactory = vi.fn(() => {
    throw new Error('Unexpected worker start');
  });
  const engine = mount(container(), {
    scene: pendingPyramid(() => engine.revokeGraph()),
    lod,
    workerFactory,
    onGraphState(event) {
      events.push(event);
      if (event.stage === 'revoked') {
        expect(engine.interaction.installation).toBeNull();
        engine.interaction.subscribe(() => updates.push(engine.interaction.installation));
        revokedInteraction = engine.interaction;
      }
    },
  });
  try {
    expect(engine.getStats().pyramid?.state).toBe('loading');
    const installation = engine.setGraph({ input: summaryGraph(), version }, { lod });
    expect(engine.interaction.installation).toBeNull();
    expect(engine.interaction).toBe(revokedInteraction);
    expect(engine.interaction.subscribe(() => {})).toBeTypeOf('function');
    expect(events).toEqual([{ stage: 'revoked', installation }]);
    await Promise.resolve();
    expect(workerFactory).not.toHaveBeenCalled();
    engine.revokeGraph();
    expect(events).toHaveLength(1);
    expect(engine.interaction.installation).toBeNull();
    expect(() => engine.panBy(1, 1)).toThrow('Engine has no active scene');
    const next = engine.setGraph({ input: summaryGraph(), version }, { lod });
    expect(engine.interaction).toBe(revokedInteraction);
    expect(engine.interaction.installation).toBe(next);
    expect(updates.at(-1)).toBe(next);
  } finally {
    engine.dispose();
  }
});

it('drops graph callbacks on disposal even before the first graph installation', () => {
  const create = vi.spyOn(hosts, 'createGraphHost');
  const onGraphState = vi.fn();
  const workerFactory = vi.fn(() => {
    throw new Error('Unexpected worker start');
  });
  try {
    const engine = mount(container(), {
      scene: pendingPyramid(() => {}),
      lod,
      onGraphState,
      workerFactory,
    });
    const [host] = create.mock.calls[0]!;
    engine.dispose();
    expect(host.onGraphState).toBeUndefined();
    expect(host.defaultWorkerFactory).toBeUndefined();
    expect(onGraphState).not.toHaveBeenCalled();
    expect(workerFactory).not.toHaveBeenCalled();
  } finally {
    create.mockRestore();
  }
});

it.each(['revokeGraph', 'dispose'] as const)(
  'discards the pending announcement when removeEventListener calls %s',
  async (action) => {
    const create = vi.spyOn(hosts, 'createGraphHost');
    const events: GraphState[] = [];
    const remove = vi.fn(() => {
      engine[action]();
      if (action === 'revokeGraph') {
        // Install before published() returns so the next clear cannot hide a stale announcement.
        engine.setGraph({ input: summaryGraph(), version }, { lod });
      }
    });
    const engine = mount(container(), {
      graph: {
        input: summaryGraph(),
        version,
        signal: { aborted: false, addEventListener() {}, removeEventListener: remove },
      },
      workerFactory: () => ({
        addEventListener() {},
        removeEventListener() {},
        postMessage() {},
        terminate() {},
      }),
      lod,
      onGraphState: (event) => events.push(event),
    });
    try {
      const created = create.mock.results[0]!;
      if (created.type !== 'return') {
        throw new Error('Missing graph host');
      }
      const host = created.value;
      const owner = host.opening!;
      await Promise.resolve();
      expect(remove).not.toHaveBeenCalled();
      host.markPublished(owner, deliveries().second);
      expect(remove).toHaveBeenCalledTimes(1);
      if (action === 'revokeGraph') {
        expect(host.opening).toBeDefined();
        expect(host.opening).not.toBe(owner);
        expect(engine.interaction.installation).toBe(host.opening!.installation);
      } else {
        expect(host.opening).toBeUndefined();
        expect(engine.interaction.installation).toBeNull();
        expect(engine.getStats().state).toBe('disposed');
      }
      const canAnnounce = vi.fn(() => true);
      host.flushPublished(host.opening ?? owner, canAnnounce);
      expect(canAnnounce).not.toHaveBeenCalled();
      expect(events.some((event) => event.stage === 'ready')).toBe(false);
    } finally {
      engine.dispose();
      create.mockRestore();
    }
  },
);

function sceneSteps(
  delivery: GraphDelivery,
  namespace: string,
  backend: Parameters<typeof prepareGraphScene>[5],
  compiled = world,
  mode: 'plan' | 'isometric' = 'isometric',
) {
  const targets =
    delivery.phase === 'complete'
      ? drain(buildTargetDataFromSnapshot(delivery.snapshot, false))
      : undefined;
  return prepareGraphScene(
    delivery,
    compiled,
    namespace,
    undefined,
    lod,
    backend,
    undefined,
    mode,
    targets,
  );
}

function deliveries(options: LayoutOptions = {}) {
  const input = {
    ...summaryGraph(),
    landmarks: [
      {
        id: 'tower',
        containerId: 'A2',
        kind: 'marker',
        footprint: [3, 2] as const,
        heightEnvelope: 10,
        ports: [{ id: 'raised', side: 'uMin' as const, u: 0, v: 1, z: 2 }],
      },
    ],
  };
  const results = produceGraph({ ...input, edges: encodeEdges(input) }, options);
  const [first, second] = Array.from(results).filter((value) => value !== undefined);
  if (first?.phase !== 'overview' || second?.phase !== 'complete') {
    throw new Error('Missing graph delivery');
  }
  return { input, first, second };
}

function renderer() {
  const pages = new Map<string, RenderChunk>();
  const costs = new Map<string, number>();
  const contacts = new Map<string, Float64Array>();
  return {
    pages,
    contacts,
    state: 'ready' as const,
    contextLost: false,
    batchSceneChunks(apply: () => void) {
      apply();
    },
    clearSceneChunks() {
      pages.clear();
      costs.clear();
      contacts.clear();
    },
    installSceneChunk(id: string, chunk: ChunkData, overlay?: RenderOverlay) {
      pages.set(id, chunk.source);
      let rows = 0;
      for (const { rectangles } of chunk.source.ground ?? []) {
        rows += rectangles.length / 4;
      }
      for (const { segments } of [
        ...(chunk.source.polylines ?? []),
        ...(overlay?.polylines ?? []),
      ]) {
        rows += segments.length / SEGMENT_STRIDE;
      }
      for (const { geometry } of chunk.source.volumes ?? []) {
        for (let i = 3; i < geometry.length; i += 6) {
          rows += Number(geometry[i]! > 0);
        }
      }
      costs.set(id, rows);
    },
    setChunk(id: string, chunk: RenderChunk | null) {
      if (chunk) {
        pages.set(id, chunk);
      } else {
        pages.delete(id);
        costs.delete(id);
        contacts.delete(id);
      }
    },
    setOverlay(id: string, overlay: RenderOverlay | null) {
      if (overlay) {
        costs.set(id, overlay.polylines[0]!.segments.length / SEGMENT_STRIDE);
        if (overlay.polylines[0]!.color === 'contact') {
          contacts.set(id, overlay.polylines[0]!.segments);
        }
      }
    },
    instanceCount(id: string) {
      return costs.get(id)!;
    },
  };
}

function graphSurface(customHost?: HTMLElement) {
  const host = customHost ?? container();
  const requestFrame = vi.fn<(callback: () => void) => number>().mockReturnValue(1);
  Object.assign(host.ownerDocument.defaultView!, {
    requestAnimationFrame: requestFrame,
    cancelAnimationFrame() {},
  });
  const size = { width: 800, height: 600 };
  vi.spyOn(surface, 'observeRuntimeSurface').mockImplementation((_, _v, _s, resize) => {
    resize(size.width, size.height);
    return {
      readSize: () => size,
      readInputScale: () => null,
      sizeIsCurrent: () => true,
      writeBackingSize: (_, out) => Object.assign(out, size),
    };
  });
  const base = renderer();
  const batch = vi.fn(
    (apply: () => void, _onlyIfMutated?: boolean, publish?: (online: boolean) => void) => {
      const before = base.pages.size;
      apply();
      publish?.(true);
      return before - base.pages.size;
    },
  );
  const install = vi.spyOn(base, 'installSceneChunk');
  const count = (ids: readonly string[]) =>
    ids.reduce((sum, id) => sum + base.instanceCount(id), 0);
  let rows = 0;
  const draw = vi.fn<
    (
      frame: RenderFrame,
      blend?: webgl.DetailBlend,
      text?: unknown,
      canSubmit?: () => boolean,
    ) => boolean
  >(({ chunks }, blend) => {
    rows = count(chunks);
    if (blend) {
      const highlights = count(blend.highlights);
      const secondary = count(blend.chunksB);
      rows += secondary + highlights;
      blend.submittedB = secondary + (blend.active === 'b' ? highlights : 0);
    }
    return true;
  });
  vi.spyOn(webgl, 'createOwnedWebGL2Backend').mockReturnValue({
    ...base,
    batchSceneChunks: batch,
    commitSceneChunks: batch,
    visitPages() {
      throw new Error('Progressive graphs have no ground labels');
    },
    error: null,
    gpuRenderer: null,
    chunkUploads: 0,
    previewChunkUploads: 0,
    attributeUploadBytes: 0,
    setTemplate() {},
    setMaterialAtlas() {},
    patchInstances() {},
    resizeDrawingBuffer() {
      return false;
    },
    hasBindings: () => false,
    didEnterResolve: () => false,
    interruptDraw() {},
    dispose() {},
    draw,
    get submittedInstances() {
      return rows;
    },
  });
  return { host, requestFrame, batch, install, draw, pages: base.pages };
}

function labelSurface(disposeAt?: string) {
  const { host, requestFrame, draw } = graphSurface();
  const snapshot = packScene(
    layoutGraph({
      containers: [{ id: 'root', parentId: null }],
      nodes: [{ id: 'n', containerId: 'root' }],
      landmarks: [],
      edges: [],
    }).scene,
  );
  const engine = mount(host, {
    scene: snapshot,
    viewMode: 'plan',
    labels: [{ kind: 'node', id: 'n', text: '京', priority: 1 }],
  });
  const fonts = Object.assign(new Set(), {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });
  const clearRect = vi.fn(() => {
    throw new Error('Scratch surface lost');
  });
  const canvas = {
    width: 0,
    getContext() {
      if (disposeAt === 'getContext') {
        engine.dispose();
      }
      return {
        clearRect,
        isContextLost: () => false,
        measureText() {
          if (disposeAt === 'measureText') {
            engine.dispose();
          }
          return { width: 0 };
        },
      };
    },
  };
  Object.assign(host.ownerDocument, { fonts, createElement: () => canvas });
  Object.assign(host.ownerDocument.defaultView!, {
    getComputedStyle() {
      if (disposeAt === 'getComputedStyle') {
        engine.dispose();
      }
      return { fontFamily: 'Map' };
    },
  });
  return { engine, snapshot, fonts, canvas, clearRect, requestFrame, draw };
}

it.each(['getComputedStyle', 'getContext', 'measureText'])(
  'releases the partial label frame on disposal during %s',
  (method) => {
    const { engine, fonts, canvas, requestFrame, draw } = labelSurface(method);
    try {
      expect(requestFrame.mock.calls.at(-1)![0]).not.toThrow();
      expect(engine.getStats()).toMatchObject({ state: 'disposed', frameId: 0 });
      expect(draw).not.toHaveBeenCalled();
      expect(fonts.addEventListener).toHaveBeenCalledTimes(3);
      expect(fonts.removeEventListener).toHaveBeenCalledTimes(3);
      expect(canvas.width).toBe(0);
    } finally {
      engine.dispose();
    }
  },
);

it('revokes labels and releases the snapshot without canvas calls during publication', () => {
  const { engine, snapshot, clearRect, requestFrame } = labelSurface();
  try {
    requestFrame.mock.calls.at(-1)![0]();
    engine.setLabels([]);
    expect(clearRect).not.toHaveBeenCalled();
    expect(requestFrame).toHaveBeenCalledTimes(2);
    requestFrame.mock.calls.at(-1)![0]();
    expect(engine.getStats().frameId).toBe(2);
    engine.setScene(null);
    expect(clearRect).not.toHaveBeenCalled();
    engine.setScene(snapshot);
  } finally {
    engine.dispose();
  }
});

it('validates visibility once and keeps silent changes silent, including inside the frame', () => {
  const { host, requestFrame, draw } = graphSurface();
  const snapshot = packScene(layoutGraph(summaryGraph()).scene);
  const label = { kind: 'node' as const, id: 'n1', text: 'Start', priority: 1 };
  for (const invalid of [0, null, 'false']) {
    expect(() => mount(host, { scene: snapshot, labelsVisible: invalid as never })).toThrow(
      RangeError,
    );
  }
  const visibility = vi.fn(() => false);
  const engine = mount(host, {
    scene: snapshot,
    get labelsVisible() {
      return visibility();
    },
    onFrame(id) {
      if (id === 1) {
        engine.setLabelsVisible(false);
      }
    },
  });
  const tick = () => requestFrame.mock.calls.at(-1)![0]();
  try {
    expect(visibility).toHaveBeenCalledOnce();
    draw.mockImplementationOnce(() => {
      engine.setLabelsVisible(true);
      return true;
    });
    tick();
    expect(engine.getStats()).toMatchObject({ frameId: 1, idle: true });
    engine.setLabels([label]);
    expect(() => engine.setLabels([{ ...label, text: '' }])).toThrow(RangeError);
    expect(() => engine.setLabelsVisible(1 as never)).toThrow(RangeError);
    engine.setLabelsVisible(false);
    expect(requestFrame).toHaveBeenCalledOnce();
    engine.setLabelsVisible(true);
    tick();
    expect(engine.getStats()).toMatchObject({ frameId: 2, idle: true });
    engine.setLabelsVisible(true);
    expect(requestFrame).toHaveBeenCalledTimes(2);
    engine.setScene(null);
    engine.setLabelsVisible(false);
    expect(requestFrame).toHaveBeenCalledTimes(2);
    engine.setScene(snapshot, { labels: [label] });
    tick();
    engine.setLabels([{ ...label, text: 'Next' }]);
    expect(requestFrame).toHaveBeenCalledTimes(3);
  } finally {
    engine.dispose();
  }
  expect(() => engine.setLabelsVisible(false)).toThrow(/disposed/);
});

it.each(['dispose', 'revokeGraph'] as const)(
  'stops prewarming and uploading when the root peak calls %s',
  async (action) => {
    const { host, batch, install } = graphSurface();
    const { input, second } = deliveries();
    const targets = drain(buildTargetDataFromSnapshot(second.snapshot, false));
    const run = vi.spyOn(transport, 'runTransport').mockImplementation(() => {});
    const engine = mount(host, { graph: { input, version }, lod });
    try {
      await Promise.resolve();
      const reads: string[] = [];
      const root = second.model.regions[second.model.root]!.peak!;
      for (const entity of [...second.snapshot.nodes, ...second.snapshot.landmarks]) {
        const attributes = entity.attributes;
        Object.defineProperty(entity, 'attributes', {
          get() {
            reads.push(entity.id);
            if (entity.id === root.id) {
              engine[action]();
              // Exclude the engine's own synchronous teardown batch.
              batch.mockClear();
            }
            return attributes;
          },
        });
      }
      run.mock.calls[0]![1].onComplete(second, targets);
      await vi.waitFor(() => expect(reads).toEqual([root.id]));
      expect(install).not.toHaveBeenCalled();
      expect(batch).not.toHaveBeenCalled();
    } finally {
      engine.dispose();
    }
  },
);

it.each(['revokeGraph', 'setGraph'] as const)(
  'abandons the frame when a detail attribute calls %s during upload',
  async (action) => {
    const { host, requestFrame, pages } = graphSurface();
    const create = vi.spyOn(hosts, 'createGraphHost');
    const input = {
      containers: [{ id: 'root', parentId: null }],
      nodes: [{ id: 'n', containerId: 'root' }],
      landmarks: [],
      edges: [],
    };
    // Plan pricing does not resolve attributes, so the first read is in append().
    const engine = mount(host, { graph: { input, version }, lod, viewMode: 'plan' });
    try {
      const created = create.mock.results[0]!;
      if (created.type !== 'return') {
        throw new Error('Missing graph host');
      }
      await vi.waitFor(() => expect(created.value.pending?.result).toBeDefined());
      const node = created.value.pending!.result!.snapshot.nodes[0]!;
      const attributes = node.attributes;
      const read = vi.fn(() => {
        if (action === 'revokeGraph') {
          engine.revokeGraph();
        } else {
          engine.setGraph({ input, version }, { lod });
        }
        return attributes;
      });
      Object.defineProperty(node, 'attributes', { get: read });
      expect(pages.size).toBeGreaterThan(0);
      expect(requestFrame.mock.calls.at(-1)![0]).not.toThrow();
      expect(read).toHaveBeenCalledOnce();
      expect(pages.size).toBe(0);
    } finally {
      engine.dispose();
    }
  },
);

it.each(['pricing', 'upload', 'highlights'] as const)(
  'stops reading pending graph attributes on disposal during %s',
  async (phase) => {
    const { host, requestFrame } = graphSurface();
    const create = vi.spyOn(hosts, 'createGraphHost');
    const input = {
      containers: [{ id: 'root', parentId: null }],
      nodes: ['a', 'b'].map((id) => ({ id, containerId: 'root' })),
      landmarks: [],
      edges: [],
    };
    const engine = mount(host, {
      graph: { input, version },
      lod,
      viewMode: phase === 'pricing' ? 'isometric' : 'plan',
      interaction: { defaultSelection: phase === 'highlights' ? ['a', 'b'] : [] },
    });
    try {
      const created = create.mock.results[0]!;
      if (created.type !== 'return') {
        throw new Error('Missing graph host');
      }
      await vi.waitFor(() => expect(created.value.pending?.result).toBeDefined());
      const pending = created.value.pending!;
      const append = vi.spyOn(pending.highlights, 'appendLod');
      const reads: string[] = [];
      for (const node of pending.result!.snapshot.nodes) {
        const attributes = node.attributes;
        Object.defineProperty(node, 'attributes', {
          get() {
            // Plan uploads visit both nodes before building their contours.
            if (phase !== 'highlights' || append.mock.calls.length) {
              reads.push(node.id);
              engine.dispose();
            }
            return attributes;
          },
        });
      }
      expect(requestFrame.mock.calls.at(-1)![0]).not.toThrow();
      expect(reads).toHaveLength(1);
      expect(engine.getStats().state).toBe('disposed');
    } finally {
      engine.dispose();
    }
  },
);

const frameChanges = [
  'setViewMode',
  'panBy',
  'select',
  'setDebug',
  'setPreviews',
  'setTheme',
  'setMonochrome',
  'setReducedMotion',
  'handoff',
] as const;

it.each(frameChanges)(
  'publishes the complete graph in the updated view after %s',
  async (action) => {
    const { host, requestFrame, pages, draw } = graphSurface();
    const input = {
      containers: [{ id: 'root', parentId: null }],
      nodes: [{ id: 'n', containerId: 'root' }],
      landmarks: [],
      edges: [],
    };
    const [overview, complete] = Array.from(produceGraph(input, {})).filter((step) => !!step);
    if (overview?.phase !== 'overview' || complete?.phase !== 'complete') {
      throw new Error('Missing graph delivery');
    }
    const run = vi.spyOn(transport, 'runTransport').mockImplementation(() => {});
    const events: GraphState[] = [];
    const engine = mount(host, {
      graph: { input, version },
      lod,
      viewMode: action === 'panBy' || action === 'setReducedMotion' ? 'isometric' : 'plan',
      reducedMotion: action !== 'handoff' && action !== 'setReducedMotion',
      onGraphState: (event) => events.push(event),
    });
    try {
      await Promise.resolve();
      const [request, owner] = run.mock.calls[0]!;
      request.onOverview(overview);
      await vi.waitFor(() => expect(requestFrame).toHaveBeenCalledOnce());
      requestFrame.mock.calls[0]![0]();
      expect(engine.getStats().detail).toBe('summary');
      owner.onComplete(complete, drain(buildTargetDataFromSnapshot(complete.snapshot, false)));
      await vi.waitFor(() => expect(requestFrame).toHaveBeenCalledTimes(2));
      if (action === 'setPreviews') {
        engine.setPreviews([
          {
            key: 'preview',
            specimenId: world.specimens[0]!.id,
            mode: 'plan',
            rectCss: { x: 0, y: 0, width: 80, height: 80 },
          },
        ]);
      }
      if (action === 'handoff') {
        engine.setViewMode('isometric');
      } else {
        // Full isometric pages resolve attributes while pricing. Plan reads them on upload.
        const node = complete.snapshot.nodes[0]!;
        const attributes = node.attributes;
        const before = engine.project(0, 0, 0, { x: 0, y: 0 });
        const mutate = vi.fn(() => {
          if (action === 'setViewMode') {
            engine.setViewMode('isometric');
          } else if (action === 'panBy') {
            engine.panBy(20, 0);
          } else if (action === 'setDebug') {
            engine.setDebug({ origin: true });
          } else if (action === 'setPreviews') {
            engine.setPreviews([]);
          } else if (action === 'setTheme') {
            engine.setTheme('light', false);
          } else if (action === 'setMonochrome') {
            engine.setTheme('dark', true);
          } else if (action === 'setReducedMotion') {
            engine.setReducedMotion(true);
          } else {
            engine.interaction.select('root');
          }
          return attributes;
        });
        Object.defineProperty(node, 'attributes', {
          get: vi.fn(() => attributes).mockImplementationOnce(mutate),
        });
        expect(requestFrame.mock.calls[1]![0]).not.toThrow();
        expect(mutate).toHaveBeenCalledOnce();
        expect(draw).toHaveBeenCalledOnce();
        expect(events.map((event) => event.stage)).toEqual(['overview']);
        expect(engine.getStats().frameId).toBe(1);
        expect(requestFrame).toHaveBeenCalledTimes(3);
        if (action === 'panBy') {
          expect(engine.project(0, 0, 0, { x: 0, y: 0 }).x).toBeCloseTo(before.x + 20);
        }
      }
      expect(requestFrame.mock.calls.at(-1)![0]).not.toThrow();
      expect(events.map((event) => event.stage)).toEqual(['overview', 'ready']);
      const submitted = draw.mock.calls.at(-1)![0];
      if (action === 'setPreviews') {
        expect(submitted.views).toHaveLength(0);
      } else if (action === 'setTheme') {
        expect(submitted.palette).toEqual(worldPalette(world, 'plan', 'light', false).palette);
      } else if (action === 'setMonochrome') {
        expect(submitted.palette).toEqual(worldPalette(world, 'plan', 'dark', true).palette);
      }
      expect(engine.getStats()).toMatchObject({
        frameId: 2,
        viewMode: ['setViewMode', 'panBy', 'setReducedMotion', 'handoff'].includes(action)
          ? 'isometric'
          : 'plan',
        detail: 'full',
        detailTransition: null,
        idle: true,
      });
      if (action === 'select') {
        expect(engine.interaction.selection).toEqual(['root']);
        expect([...pages.keys()].some((id) => id.startsWith('highlight:'))).toBe(true);
      }
    } finally {
      engine.dispose();
    }
  },
);

it('discards a blended frame when a getter enables reduced motion mid-transition', async () => {
  const { host, requestFrame, draw } = graphSurface();
  let now = 0;
  Object.assign(host.ownerDocument.defaultView!, { performance: { now: () => now } });
  const { input, first, second } = deliveries();
  const run = vi.spyOn(transport, 'runTransport').mockImplementation(() => {});
  const engine = mount(host, {
    graph: { input, version },
    lod,
    viewMode: 'plan',
    reducedMotion: false,
  });
  try {
    await Promise.resolve();
    const [request, owner] = run.mock.calls[0]!;
    request.onOverview(first);
    await vi.waitFor(() => expect(requestFrame).toHaveBeenCalledOnce());
    requestFrame.mock.calls[0]![0]();
    owner.onComplete(second, drain(buildTargetDataFromSnapshot(second.snapshot, false)));
    await vi.waitFor(() => expect(requestFrame).toHaveBeenCalledTimes(2));
    requestFrame.mock.calls[1]![0]();
    now = 30;
    requestFrame.mock.calls[2]![0]();
    const transition = engine.getStats().detailTransition;
    expect(transition).not.toBeNull();

    engine.interaction.select('tower');
    const peak = second.snapshot.landmarks[0]!;
    const attributes = peak.attributes;
    const reduce = vi.fn(() => {
      engine.setReducedMotion(true);
      return attributes;
    });
    Object.defineProperty(peak, 'attributes', {
      get: vi.fn(() => attributes).mockImplementationOnce(reduce),
    });
    now = 60;
    requestFrame.mock.calls[3]![0]();
    expect(reduce).toHaveBeenCalledOnce();
    expect(draw).toHaveBeenCalledTimes(3);
    expect(engine.getStats()).toMatchObject({ frameId: 3, detailTransition: transition });
    requestFrame.mock.calls[4]![0]();
    expect(draw).toHaveBeenCalledTimes(4);
    expect(engine.getStats()).toMatchObject({ frameId: 4, detailTransition: null, idle: true });
  } finally {
    engine.dispose();
  }
});

it('fits the ground below an extreme port during prewarm and first paint', async () => {
  const input: LayoutGraph = {
    containers: [
      {
        id: 'root',
        parentId: null,
        ports: [{ id: 'p', side: 'uMin', u: 0, v: 0, z: 1_000_000 }],
      },
    ],
    nodes: [{ id: 'n', containerId: 'root' }],
    edges: [],
    landmarks: [],
  };
  const { host, requestFrame, batch } = graphSurface();
  const create = vi.spyOn(hosts, 'createGraphHost');
  const engine = mount(host, { graph: { input, version }, lod, viewMode: 'isometric' });
  try {
    await vi.waitFor(() => expect(requestFrame).toHaveBeenCalledOnce());
    const [options] = create.mock.calls[0]!;
    const bounds = { minU: 2, minV: 4, minZ: 1, maxU: 10, maxV: 18, maxHeightZ: 1_000_000 };
    expect(options.getPrewarmView(bounds)?.camera).toMatchObject({ centerU: 6, centerV: 11 });
    batch.mockClear();
    requestFrame.mock.calls[0]![0]();
    expect(engine.getStats().visibleInstances).toBe(1);
    expect(engine.getStats().submittedInstances).toBeGreaterThan(0);
    expect(batch.mock.calls).toEqual([
      [expect.any(Function), true],
      [expect.any(Function), true],
    ]);
  } finally {
    engine.dispose();
  }
});

it('clears a multi-tile container hover in one batch', async () => {
  const { host, requestFrame, batch } = graphSurface();
  const input: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'n', containerId: 'root', footprint: [512, 512] }],
    edges: [],
    landmarks: [],
  };
  const engine = mount(host, {
    graph: { input, version },
    lod,
    interaction: { defaultHover: 'root' },
  });
  try {
    await vi.waitFor(() => expect(requestFrame).toHaveBeenCalledOnce());
    requestFrame.mock.calls[0]![0]();
    expect(engine.interaction.hoveredId).toBe('root');
    batch.mockClear();
    engine.interaction.setHover(null, 'pointer');
    expect(batch).toHaveBeenCalledExactlyOnceWith(expect.any(Function), true);
    expect(batch.mock.results[0]!.value).toBeGreaterThan(1);
  } finally {
    engine.dispose();
  }
});

function lazyView(delivery: GraphDelivery, camera: ViewportCamera) {
  const backend = renderer();
  const binding = drain(sceneSteps(delivery, 'lazy', backend, world, camera.mode));
  const index =
    delivery.phase === 'complete'
      ? buildTargetIndex(delivery.snapshot)
      : buildOverviewTargets(delivery);
  const highlights = createHighlights(backend, index.snapshot, world, 'lines', { lod: true });
  function draw(budget: number) {
    const chunks: string[] = [];
    const paint = worldPalette(world, camera.mode, 'dark', false, camera.cellPitchCss(1));
    const frame = createLodFrame(
      { ...binding.lod, budget },
      index,
      backend,
      {
        camera,
        widthPx: camera.widthCss,
        heightPx: camera.heightCss,
        background: paint.background,
        palette: paint.palette,
        chunks,
      },
      camera,
      highlights,
      {
        intent: { id: null, revision: 0 },
        focusOrigin: null,
        focusAncestors: [],
        reveal: null,
        selectionRevision: 0,
        selected: new Set<string>(),
      },
    );
    const view = frame.prepare(0, 0, true);
    const count = frame.append(view, chunks);
    expect(count).not.toBeNull();
    return { chunks, count, selection: frame.selection };
  }
  return { backend, draw, lazy: binding.lod.lazy! };
}

it('requires validated addresses before staging any complete graph pages', () => {
  const { second } = deliveries();
  const backend = renderer();
  expect(() => drain(prepareGraphScene(second, world, 'invalid', undefined, lod, backend))).toThrow(
    'Missing validated graph targets',
  );
  expect(backend.pages.size).toBe(0);
});

it('stops resolving summary peaks after the first attribute getter releases the scene', () => {
  const { second } = deliveries();
  const backend = renderer();
  const binding = drain(sceneSteps(second, 'summary', backend));
  const release = vi.fn(() => binding.release(backend as unknown as webgl.OwnedWebGL2Backend));
  for (const entity of [...second.snapshot.nodes, ...second.snapshot.landmarks]) {
    const attributes = entity.attributes;
    Object.defineProperty(entity, 'attributes', {
      get() {
        release();
        return attributes;
      },
    });
  }
  for (const part of second.model.regions.keys()) {
    binding.lod.lazy!.ensureSilhouette(part);
  }
  expect(release).toHaveBeenCalledOnce();
});

it('validates host accent keys in slices without copying the map', () => {
  const { first, second } = deliveries();
  const accents = new Map<string, string>();
  const targets = drain(buildTargetDataFromSnapshot(second.snapshot, false));
  const slots = new Map(targets.slots);
  for (let i = 0; i < 5000; i++) {
    const id = 'container-' + i;
    accents.set(id, '#abcdef');
    slots.set(id, 0);
  }
  accents.set(second.snapshot.nodes[0]!.id, '#abcdef');
  const iterate = vi.spyOn(accents, Symbol.iterator);
  const lookup = vi.spyOn(slots, 'get');
  drain(prepareGraphScene(first, world, 'overview', accents, lod, renderer()));
  const steps = prepareGraphScene(
    second,
    world,
    'graph',
    accents,
    lod,
    renderer(),
    undefined,
    'plan',
    {
      ...targets,
      slots,
    },
  );
  expect(steps.next().done).toBe(false);
  expect(iterate).not.toHaveBeenCalled();
  expect(lookup).toHaveBeenCalledTimes(4096);
  expect(() => steps.next()).toThrow('Invalid container accent');
  expect(lookup).toHaveBeenCalledTimes(accents.size);
});

it('defers a 12k-port page in the same leaf until visible and affordable', () => {
  const input = {
    containers: [{ id: 'r', parentId: null }],
    nodes: [
      { id: 'a', containerId: 'r' },
      {
        id: 'b',
        containerId: 'r',
        ports: Array.from({ length: 12_000 }, (_, i) => ({
          id: 'p' + i,
          side: 'uMin' as const,
          u: 0,
          v: i / 12_000,
          z: 0,
        })),
      },
    ],
    landmarks: [],
    edges: [],
  };
  const delivery = Array.from(produceGraph(readGraph(input), {})).find(
    (d) => d?.phase === 'complete',
  );
  if (delivery?.phase !== 'complete') {
    throw new Error('Missing complete graph');
  }
  const { model, snapshot } = delivery;
  expect(model.regionByRank[0]).toBe(model.regionByRank[1]);
  const part = model.regionByRank[0]!;
  const camera = createViewportCamera({ mode: 'plan', widthCss: 64, heightCss: 64 });
  const { backend, draw, lazy } = lazyView(delivery, camera);
  const { entityChunks, entityRows } = drain(buildTargetDataFromSnapshot(snapshot, false));
  function center(rank: number) {
    const chunk = snapshot.chunks[entityChunks[rank]!]!;
    const row = entityRows[rank]!;
    const centerU = chunk.origin[0]! + chunk.nodes.u[row]! + 0.5;
    const centerV = chunk.origin[1]! + chunk.nodes.v[row]! + 0.5;
    camera.flyTo({ centerU, centerV, zoom: 256 }, 0);
  }
  const price = vi.spyOn(ground, 'countDecorations');
  const allocate = vi.spyOn(lines, 'allocateObjectDecor');
  const install = vi.spyOn(backend, 'installSceneChunk');
  try {
    center(0);
    expect(draw(250_000).selection.level[part]).toBe(FULL);
    expect(price).not.toHaveBeenCalled();
    expect(allocate.mock.calls.every(([, ports]) => ports === 0)).toBe(true);
    const heavy = lazy.detailPages(part).find((page) => Array.isArray(page.full!.decor))!;
    const ids = heavy.full!.decor;
    expect(typeof ids).not.toBe('string');
    expect(backend.pages.has(heavy.plan)).toBe(false);
    expect([...ids].some((id) => backend.pages.has(id))).toBe(false);

    center(1);
    allocate.mockClear();
    expect(draw(256).selection.level[part]).toBe(COARSE);
    expect(price).toHaveBeenCalledTimes(1);
    expect(allocate).not.toHaveBeenCalled();
    expect([...ids].some((id) => backend.pages.has(id))).toBe(false);

    install.mockClear();
    const accepted = draw(250_000);
    expect(accepted.selection.level[part]).toBe(FULL);
    expect([...ids].every((id) => accepted.chunks.includes(id))).toBe(true);
    expect(allocate).toHaveBeenCalledTimes(ids.length);
    expect(install.mock.calls.filter(([, , overlay]) => overlay)).toHaveLength(ids.length);
    install.mockClear();
    allocate.mockClear();
    expect(draw(250_000).chunks).toEqual(accepted.chunks);
    expect(install).not.toHaveBeenCalled();
    expect(allocate).not.toHaveBeenCalled();
  } finally {
    install.mockRestore();
    allocate.mockRestore();
    price.mockRestore();
  }
});

it('skips grid construction and upload until the whole layer fits', () => {
  const input = {
    containers: [{ id: 'r', parentId: null }],
    nodes: [{ id: 'node', containerId: 'r', footprint: [120, 1] as const }],
    landmarks: [],
    edges: [],
  };
  const first = Array.from(produceGraph(readGraph(input), {})).find((d) => d?.phase === 'overview');
  if (first?.phase !== 'overview') {
    throw new Error('Missing graph overview');
  }
  const camera = createViewportCamera({
    mode: 'isometric',
    widthCss: 1600,
    heightCss: 1200,
    centerU: 60,
    zoom: 24,
  });
  expect(camera.cellPitchCss(1)).toBeGreaterThanOrEqual(12);
  const { draw, lazy, backend } = lazyView(first, camera);
  const build = vi.spyOn(lazy, 'ensureGrid');
  const install = vi.spyOn(backend, 'installSceneChunk');
  const budget = 96;
  const small = draw(budget);
  expect(small.selection.cost).toBeGreaterThan(0);
  expect(build).not.toHaveBeenCalled();
  expect(install.mock.calls.some(([id]) => id.endsWith(':grid'))).toBe(false);
  const large = draw(10_000);
  const grids = large.chunks.filter((id) => id.endsWith(':grid'));
  expect(grids).toHaveLength(2);
  for (const id of grids) {
    expect(lazy.priceGrid(id)).toBe(backend.instanceCount(id));
    expect(small.selection.cost + lazy.priceGrid(id)).toBeLessThanOrEqual(budget);
  }
  expect(large.count).toBeGreaterThan(budget);
  expect(large.count).toBe(large.chunks.reduce((sum, id) => sum + backend.instanceCount(id), 0));
});

it.each([
  { size: 1, plan: 0, isometric: 0 },
  { size: 2, plan: 1, isometric: 1 },
  { size: 257, plan: 22, isometric: 22 },
])('uploads only reachable, occupied summary rows at size $size', (fixture) => {
  const input = {
    containers: [{ id: 'r', parentId: null }],
    nodes: Array.from({ length: fixture.size }, (_, i) => ({
      id: 'n' + i,
      containerId: 'r',
      attributes: { metric: i === 1 ? 1 : 0 },
    })),
    landmarks: [],
    edges: [],
  };
  const templates = summaryTemplates();
  for (const delivery of produceGraph(readGraph(input), {})) {
    if (!delivery) {
      continue;
    }
    const backend = renderer();
    const binding = drain(sceneSteps(delivery, 'graph', backend));
    const { blocks, overview } = binding.lod.summary;
    const lazy = binding.lod.lazy!;
    const used = new Set<string>();
    for (const [i, { count, cells, peak }] of overview.model.regions.entries()) {
      for (const mode of ['plan', 'isometric'] as const) {
        lazy.ensureSummaryBlocks(i, mode);
        let rows = 0;
        const covered: string[] = [];
        const far = cells[0]?.far ?? false;
        const rects: [number, number, number, number][] = [];
        for (const tile of blocks[i]!) {
          const id = tile[mode];
          used.add(id);
          rows += backend.instanceCount(id);
          const { volumes, originU, originV } = backend.pages.get(id)!;
          expect(volumes!.length).toBeGreaterThan(0);
          for (const { geometry, template } of volumes!) {
            const vertices = templates.get(template)?.vertices ?? [0];
            expect(geometry.length).toBeGreaterThan(0);
            for (let j = 0; j < geometry.length; j += 6) {
              expect(geometry[j + 3]).toBeGreaterThan(0);
              const u = originU + geometry[j]!;
              const v = originV + geometry[j + 1]!;
              if (far) {
                rects.push([u, v, geometry[j + 3]!, geometry[j + 4]!]);
              } else {
                // Read the first vertex of each top face in the unit run.
                for (let k = 0; k < vertices.length; k += mode === 'plan' ? 32 : 192) {
                  covered.push([u + vertices[k]!, v].join(','));
                }
              }
            }
          }
        }
        if (far) {
          expect(rects.length).toBeGreaterThan(0);
          expect(rects.length).toBeLessThan(count);
          for (const [u, v, w, h] of rects) {
            expect(
              u + w <= peak!.u ||
                u >= peak!.u + peak!.spanU ||
                v + h <= peak!.v ||
                v >= peak!.v + peak!.spanV,
            ).toBe(true);
          }
        } else {
          // Plan retains the base under a peak only if the cell has other members.
          const omit = mode === 'isometric' || cells.some((cell) => cell.blockCount === 0);
          expect(covered).toHaveLength(count - Number(omit));
          expect(new Set(covered).size).toBe(covered.length);
          expect(covered.includes([peak!.u, peak!.v].join(','))).toBe(!omit);
        }
        if (i === overview.model.root) {
          expect(rows).toBe(fixture[mode]);
        }
      }
    }
    expect(new Set([...backend.pages.keys()].filter((id) => id.includes(':block:')))).toEqual(used);
  }
});

it('reserves full page slots for stage changes only in editable scenes', () => {
  const pack = structuredClone(Prisms);
  const variant = pack.assemblies[0]!.variants[0]!;
  const early = variant.stages[0]!;
  Object.assign(early, { boxes: early.boxes.slice(0, 1) });
  Object.assign(variant, {
    channels: [...variant.channels!, { attribute: 'scale', channel: 'height' }],
  });
  const compiled = assemblies.compileWorldPack(pack);
  const input = {
    containers: [{ id: 'r', parentId: null }],
    nodes: [
      { id: 'short', containerId: 'r', attributes: { metric: 0, scale: 1 } },
      { id: 'flat', containerId: 'r', attributes: { metric: 1, scale: 0 } },
      { id: 'tall', containerId: 'r', attributes: { metric: 1, scale: 1 } },
    ],
    landmarks: [],
    edges: [],
  };
  const flow = produceGraph(readGraph(input), {}, pack);
  const delivery = Array.from(flow).find((d) => d?.phase === 'complete');
  if (delivery?.phase !== 'complete') {
    throw new Error('Missing complete graph');
  }
  const backend = renderer();
  function slots(binding: SceneBinding) {
    const pages = binding.lod!.detail.flat();
    expect(pages).toHaveLength(1);
    const { geometry } = backend.pages.get(pages[0]!.full!.volume)!.volumes![0]!;
    return Array.from({ length: geometry.length / 6 }, (_, i) => {
      if (geometry[i * 6 + 3] === 0) {
        return 'empty';
      }
      return geometry[i * 6 + 5] === 0 ? 'flat' : 'box';
    });
  }
  const graph = drain(sceneSteps(delivery, 'graph', backend, compiled));
  expect(graph.lod.detail.flat()).toHaveLength(0);
  graph.lod.lazy!.ensureDetailPage(0, 0, 'isometric', FULL, true, true);
  const tall = ['box', 'box', 'box'];
  expect(slots(graph)).toEqual(['box', 'flat', ...tall]);

  const snapshot = structuredClone(delivery.snapshot);
  const placed = prepareScene(snapshot, compiled, 'placed', { lod });
  placed.install(backend);
  const neighbors = ['flat', 'empty', 'empty', ...tall];
  expect(slots(placed)).toEqual(['box', 'empty', 'empty', ...neighbors]);
  const writer = { patchInstances() {} };
  placed.patch(writer, 'short', 'metric', 1);
  expect(slots(placed)).toEqual([...tall, ...neighbors]);
  placed.patch(writer, 'flat', 'scale', 1);
  expect(slots(placed)).toEqual([...tall, ...tall, ...tall]);
});

it.each(['plan', 'isometric'] as const)(
  'uploads diagnostics only when the entire visible layer fits in %s',
  (mode) => {
    const { first, second } = deliveries();
    const camera = createViewportCamera({ mode, widthCss: 1600, heightCss: 1200, zoom: 1 });
    for (const delivery of [first, second]) {
      const backend = renderer();
      const binding = drain(sceneSteps(delivery, 'graph', backend));
      const index =
        delivery.phase === 'overview'
          ? buildOverviewTargets(delivery)
          : buildTargetIndex(delivery.snapshot);
      const highlights = createHighlights(backend, index.snapshot, world, 'lines', { lod: true });
      highlights.sync(buildHighlights(index, [], 'R', 'tower').targets);
      function draw(budget: number) {
        const chunks: string[] = [];
        const frame = createLodFrame(
          { ...binding.lod, budget },
          index,
          backend,
          { camera, widthPx: 1600, heightPx: 1200, background: [0, 0, 0, 1], chunks },
          camera,
          highlights,
          {
            intent: { id: null, revision: 0 },
            focusOrigin: 'tower',
            focusAncestors: [],
            reveal: null,
            selectionRevision: 0,
            selected: new Set<string>(),
          },
        );
        const view = frame.prepare(0, 0, true);
        expect(view.targets.visible('tower')).toBe(true);
        return { count: frame.append(view, chunks), chunks };
      }
      const base = draw(lod.maxInstances);
      expect(base.chunks.some((id) => id.endsWith(':grid'))).toBe(true);
      highlights.setDebug({ ports: true, origin: true, footprint: true });
      expect(backend.contacts.size).toBe(0);
      expect(draw(base.count! + 7)).toEqual(base);
      expect(backend.contacts.size).toBe(0);
      const complete = draw(base.count! + 8);
      expect(complete.count).toBe(base.count! + 8);
      expect(backend.contacts.size).toBe(1);
      const [id, segments] = [...backend.contacts][0]!;
      expect(complete.chunks).toContain(id);
      expect(segments[2]).toBe(mode === 'plan' ? 0 : 2);
      expect(draw(base.count! + 7)).toEqual(base);
      highlights.setDebug({});
      expect(backend.contacts.size).toBe(0);
      highlights.setDebug({ ports: true });
      backend.setOverlay = () => {
        backend.contextLost = true;
      };
      expect(draw(base.count! + 2).count).toBeNull();
      highlights.dispose();
    }
  },
);

function frame(
  binding: SceneBinding,
  index: TargetIndex,
  camera: ViewportCamera,
  backend: ReturnType<typeof renderer>,
  fromOverview = false,
) {
  const highlights = createHighlights(backend, index.snapshot, world, 'lines', { lod: true });
  const targets = ['R', 'tower'];
  highlights.sync(buildHighlights(index, targets, null, 'tower').targets);
  return createLodFrame(
    binding.lod!,
    index,
    backend,
    {
      camera,
      widthPx: camera.widthCss,
      heightPx: camera.heightCss,
      background: [0, 0, 0, 1],
      chunks: [],
    },
    camera,
    highlights,
    {
      intent: { id: 'tower', revision: 1 },
      focusOrigin: 'tower',
      focusAncestors: [],
      reveal: null,
      selectionRevision: 1,
      selected: new Set(targets),
    },
    fromOverview,
  );
}

it.each(['plan', 'isometric'] as const)(
  'hands the exact root to local detail with a nonzero promoted rank in %s',
  (mode) => {
    const { first, second } = deliveries({ origin: { u: 2 ** 40, v: -(2 ** 40) } });
    const peak = first.root.peak!;
    expect(peak).toMatchObject({ id: 'tower', rank: 36, containerId: 'A2', address: null });
    const camera = createViewportCamera({
      mode,
      centerU: peak.u + 1.5,
      centerV: peak.v + 1,
      zoom: 12,
      widthCss: 1600,
      heightCss: 1200,
    });
    const point = camera.project(camera.centerU, camera.centerV, peak.height, { x: 0, y: 0 });
    const early = renderer();
    const root = drain(sceneSteps(first, 'root', early));
    expect(root.snapshot).toBeUndefined();
    expect(root.index).toBeUndefined();
    expect(root.overview.index).toBe(first.overviewIndex);
    const before = frame(root, buildOverviewTargets(first), camera, early);
    const view = before.prepare(0, 0, false);
    expect(view.detail).toBe('summary');
    expect(view.targets.slots).toEqual([0, 1]);
    expect(view.targets.parent(1)).toBe(0);
    expect(view.detailAt(36)).toBe('coarse');
    expect(view.detailAt(0)).toBeUndefined();
    expect(view.targets.visible('n0')).toBe(false);
    expect(pickScene(root, camera, point.x, point.y, 'coarse', undefined, view)).toMatchObject({
      id: 'tower',
      address: null,
      fragmentIndex: peak.fragmentIndex,
      kind: 'landmark',
    });
    const cost = before.append(view, []);
    expect(cost).toBeGreaterThan(0);
    before.commit();
    expect(before.transitioning).toBe(false);

    const full = renderer();
    const resident = drain(sceneSteps(second, 'detail', full));
    expect(resident.index).toBe(second.index);
    expect(resident.overview.index).toBe(second.overviewIndex);
    expect(resident.overview.model).toBe(second.model);
    const after = frame(resident, buildTargetIndex(second.snapshot), camera, full, true);
    const start = after.prepare(0, 10, false);
    expect(start.detail).toBe('summary');
    expect(start.targets.visible('tower')).toBe(true);
    expect(start.targets.visible('n0')).toBe(false);
    expect(after.append(start, [])).toBe(cost);
    expect(pickScene(resident, camera, point.x, point.y, 'coarse', undefined, start)).toMatchObject(
      {
        id: 'tower',
        address: { kind: 'landmarks' },
        fragmentIndex: peak.fragmentIndex,
      },
    );
    after.commit();
    expect(after.transitioning).toBe(true);
    const middle = after.prepare(0, 100, false, after.selection, start);
    expect(middle.detail).toBe('summary');
    expect(after.blend).toMatchObject({ weightB: 0.5, active: 'a' });
    expect(after.append(middle, [])).toBeGreaterThan(cost!);
    after.commit();
    const end = after.prepare(0, 190, false, after.selection, middle);
    expect(end.targets.visible('tower')).toBe(true);
    expect(end.targets.visible('n0')).toBe(true);
    after.commit();
    expect(after.transitioning).toBe(false);
  },
);

it('keeps the same clipped root pages across deliveries at a distant origin', () => {
  const origin = { u: 2 ** 40, v: -(2 ** 40) };
  const { first, second } = deliveries({ padding: 32, origin });
  const { spanU, spanV } = first.root.fragment;
  const pages = [first, second].map((delivery) => {
    const binding = drain(sceneSteps(delivery, 'scene', renderer()));
    return binding.lod.ground[binding.overview.model.root]!;
  });
  expect(pages[0]).toEqual(pages[1]);
  expect(pages[0]!.length).toBeGreaterThan(1);
  let area = 0;
  for (const { bounds, originU, originV } of pages[0]!) {
    expect(originU).toBe(bounds.minU);
    expect(originV).toBe(bounds.minV);
    expect(bounds.minU).toBeGreaterThanOrEqual(origin.u);
    expect(bounds.minV).toBeGreaterThanOrEqual(origin.v);
    expect(bounds.maxU).toBeLessThanOrEqual(origin.u + spanU);
    expect(bounds.maxV).toBeLessThanOrEqual(origin.v + spanV);
    area += (bounds.maxU - bounds.minU) * (bounds.maxV - bounds.minV);
  }
  expect(area).toBe(spanU * spanV);
});

it('unwinds a partially registered candidate on cancellation and failed upload', () => {
  const { first, second } = deliveries({ padding: 32 });
  const backend = renderer();
  drain(sceneSteps(first, 'first', backend));
  const shown = backend.pages.size;
  const steps = sceneSteps(second, 'next', backend);
  while (backend.pages.size === shown && !steps.next().done) {
    // Cancel once the first batch has actually acquired resources.
  }
  expect(backend.pages.size).toBeGreaterThan(shown);
  const open: Generator<void, unknown> = steps;
  open.return(undefined);
  expect(backend.pages.size).toBe(shown);
  let count = 0;
  const interrupted = {
    ...backend,
    installSceneChunk(id: string, chunk: ChunkData) {
      backend.installSceneChunk(id, chunk);
      if (++count === 3) {
        throw new Error('Upload stopped');
      }
    },
  };
  expect(() => drain(sceneSteps(second, 'retry', interrupted))).toThrow('Upload stopped');
  expect(backend.pages.size).toBe(shown);
  expect([...backend.pages.keys()].every((id) => id.startsWith('first:'))).toBe(true);
});

it('keeps the hovered peak coarse through handoff without resolving a full contour', () => {
  const { first, second } = deliveries();
  const camera = createViewportCamera({ widthCss: 1600, heightCss: 1200, zoom: 1 });
  for (const delivery of [first, second]) {
    const backend = renderer();
    const binding = drain(sceneSteps(delivery, 'root', backend));
    const index =
      delivery.phase === 'overview'
        ? buildOverviewTargets(delivery)
        : buildTargetIndex(delivery.snapshot);
    const view = frame(binding, index, camera, backend, delivery === second).prepare(0, 0, false);
    expect(view.detailAt(first.root.peak!.rank)).toBe('coarse');
    const resolved = vi.spyOn(assemblies, 'resolveAssemblyOutline');
    const highlights = createHighlights(backend, index.snapshot, world, 'hover:', { lod: true });
    highlights.sync(buildHighlights(index, [], 'tower', null).targets);
    const used = new Set<string>();
    for (const mode of ['plan', 'isometric'] as const) {
      const pages: string[] = [];
      expect(highlights.appendLod(view, mode, () => [], 'hover', pages, 0)).toBe(1);
      used.add(pages[0]!);
    }
    expect(resolved.mock.calls.length).toBeGreaterThan(0);
    expect(resolved.mock.calls.every(([, request]) => request.detail === 'coarse')).toBe(true);
    resolved.mockRestore();
    expect(used.size).toBe(2);
    expect(new Set([...backend.pages.keys()].filter((id) => id.startsWith('hover:')))).toEqual(
      used,
    );
  }
});

it('prewarms and draws only visible ground tiles of a large child region', () => {
  const input: LayoutGraph = {
    containers: [
      { id: 'root', parentId: null },
      { id: 'R', parentId: 'root' },
    ],
    nodes: [{ id: 'tower', containerId: 'R', footprint: [512, 512] }],
    edges: [],
    landmarks: [],
  };
  const layout = { reserveRatio: 0, minFreeSlots: 0 };
  const delivery = Array.from(produceGraph(input, layout)).find((d) => d?.phase === 'complete');
  if (delivery?.phase !== 'complete') {
    throw new Error('Missing complete graph');
  }
  const { model, snapshot } = delivery;
  const part = model.regions.findIndex((r) => r.kind === 'primary' && r.id === 'R');
  const root = model.regions[part]!.fragment;
  const tiles = Array.from(ground.rootFrames(root, 0));
  expect(tiles.length).toBeGreaterThanOrEqual(64);
  const camera = createViewportCamera({ mode: 'plan', widthCss: 128, heightCss: 128 });
  function center(index: number) {
    const { minU, minV, maxU, maxV } = tiles[index]!.bounds;
    camera.flyTo({ centerU: (minU + maxU) / 2, centerV: (minV + maxV) / 2, zoom: 128 }, 0);
  }
  center(0);
  const backend = renderer();
  const binding = drain(
    prepareGraphScene(
      delivery,
      world,
      'large',
      undefined,
      { maxInstances: 150 },
      backend,
      undefined,
      'plan',
      drain(buildTargetDataFromSnapshot(snapshot, false)),
      { camera, pitchCss: camera.cellPitchCss(1) },
    ),
  );
  const prefix = 'large:p' + part + ':g';
  const isTile = (id: string) => id.startsWith(prefix) && !id.endsWith(':grid');
  const resident = () => [...backend.pages.keys()].filter(isTile);
  expect(resident()).toEqual([prefix + 0]);
  const lodFrame = frame(binding, buildTargetIndex(snapshot), camera, backend);
  const prepare = ground.createGroundBuilder(world);
  const last = tiles.length - 1;
  for (const index of [0, last, 0]) {
    center(index);
    const view = lodFrame.prepare(0, 0, true);
    const chunks: string[] = [];
    expect(lodFrame.append(view, chunks)).toBeGreaterThan(0);
    const id = prefix + index;
    expect(chunks.filter(isTile)).toEqual([id]);
    const chunk = tiles[index]!;
    expect(binding.lod.lazy!.getGroundTile(part, index)?.bounds).toEqual(chunk.bounds);
    expect(backend.pages.get(id)).toEqual(prepare({ root, chunk }, false));
    lodFrame.commit();
  }
  expect(resident()).toEqual([prefix + 0, prefix + last]);
});

it('recovers lazy primary ground state after a WebGL context loss inside ensureGroundTile', () => {
  const { second } = deliveries();
  const base = renderer();
  let lostOnce = false;
  const backend = {
    ...base,
    state: 'ready' as const,
    contextLost: false,
    installSceneChunk(id: string, chunk: ChunkData, overlay?: RenderOverlay) {
      base.installSceneChunk(id, chunk, overlay);
      if (!lostOnce && !id.startsWith('ctx:p0:') && id.includes(':p') && id.includes(':g')) {
        lostOnce = true;
        backend.contextLost = true;
      }
    },
  };
  const binding = drain(sceneSteps(second, 'ctx', backend));
  expect(lostOnce).toBe(false);
  expect(backend.contextLost).toBe(false);
  const index = buildTargetIndex(second.snapshot);
  const rootBounds = second.model.regions[second.model.root]!.bounds;
  const camera = createViewportCamera({ widthCss: 1280, heightCss: 720, zoom: 8 });
  camera.flyTo(
    {
      centerU: (rootBounds.minU + rootBounds.maxU) / 2,
      centerV: (rootBounds.minV + rootBounds.maxV) / 2,
      zoom: 8,
    },
    0,
  );
  const lodFrame = frame(binding, index, camera, backend, true);
  const firstView = lodFrame.prepare(0, 0, true);
  expect(lodFrame.append(firstView, [])).toBeNull();
  expect(lostOnce).toBe(true);

  backend.contextLost = false;
  const nextView = lodFrame.prepare(0, 16, true);
  const count = lodFrame.append(nextView, []);
  expect(count).not.toBeNull();
  expect(count!).toBeGreaterThan(0);
});

it('cooperatively slices prewarmView on direct/group frontiers, honors budgets, and supports ViewMode switching', () => {
  const input: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: Array.from({ length: 2_000 }, (_, i) => ({
      id: 'n' + i,
      containerId: 'root',
      heightEnvelope: 2,
    })),
    landmarks: [],
    edges: [],
  };
  const flow = produceGraph(readGraph(input), {}, Prisms);
  const complete = Array.from(flow).find((d) => d?.phase === 'complete');
  if (complete?.phase !== 'complete') {
    throw new Error('Missing complete graph');
  }
  expect(complete.model.regions.length).toBeGreaterThan(32);

  const rootBounds = complete.model.regions[complete.model.root]!.bounds;
  const centerU = (rootBounds.minU + rootBounds.maxU) / 2;
  const centerV = (rootBounds.minV + rootBounds.maxV) / 2;
  const prewarm = {
    camera: {
      mode: 'plan' as const,
      centerU,
      centerV,
      zoom: 4,
      widthCss: 1280,
      heightCss: 720,
    },
    pitchCss: 4,
  };

  // Run prepareGraphScene step-by-step and verify prewarm yields cooperatively before upload batches.
  const base = renderer();
  const targets = drain(buildTargetDataFromSnapshot(complete.snapshot, false));
  const steps = prepareGraphScene(
    complete,
    world,
    'pw',
    undefined,
    { maxInstances: 256 },
    base,
    undefined,
    'plan',
    targets,
    prewarm,
  );
  let yieldsBeforeUpload = 0;
  let totalYields = 0;
  let binding;
  for (;;) {
    const step = steps.next();
    if (step.done) {
      binding = step.value;
      break;
    }
    totalYields++;
    if (base.pages.size === 0) {
      yieldsBeforeUpload++;
    }
  }
  expect(yieldsBeforeUpload).toBeGreaterThanOrEqual(2);
  expect(totalYields).toBeGreaterThan(yieldsBeforeUpload);
  expect(base.pages.size).toBeGreaterThan(1);

  let cappedInstances = 0;
  for (const id of base.pages.keys()) {
    cappedInstances += base.instanceCount(id);
    // Plan prewarm must not eagerly upload isometric summary or coarse detail pages.
    expect(id).not.toMatch(/:i(?:$|:)/);
    expect(id).not.toContain(':coarse');
  }
  // Compare with a generous budget to prove maxInstances: 256 actually bounded prewarm.
  const wideBase = renderer();
  drain(
    prepareGraphScene(
      complete,
      world,
      'pw-wide',
      undefined,
      { maxInstances: 65_536 },
      wideBase,
      undefined,
      'plan',
      targets,
      prewarm,
    ),
  );
  let wideInstances = 0;
  for (const id of wideBase.pages.keys()) {
    wideInstances += wideBase.instanceCount(id);
  }
  expect(cappedInstances).toBeGreaterThan(0);
  expect(cappedInstances).toBeLessThanOrEqual(256);
  expect(cappedInstances).toBeLessThan(wideInstances);
  expect(base.pages.size).toBeLessThan(wideBase.pages.size);

  // Switching ViewMode after plan prewarm cleanly renders isometric without stale cached plan pages.
  const index = buildTargetIndex(complete.snapshot);
  const isoCamera = createViewportCamera({
    widthCss: 1280,
    heightCss: 720,
    mode: 'isometric',
    zoom: 8,
  });
  isoCamera.flyTo({ centerU, centerV, zoom: 8 }, 0);
  const lodFrame = frame(binding, index, isoCamera, base, true);
  const view = lodFrame.prepare(0, 0, true);
  const ids: string[] = [];
  const rows = lodFrame.append(view, ids);
  expect(rows).not.toBeNull();
  expect(rows!).toBeGreaterThan(0);
  expect(ids.length).toBeGreaterThan(0);
  const volumeOrSummaryIds = ids.filter((id) => !id.includes(':g'));
  expect(volumeOrSummaryIds.length).toBeGreaterThan(0);
  for (const id of volumeOrSummaryIds) {
    expect(id).not.toMatch(/:p(?:$|:)/);
    expect(id).not.toContain(':plan');
  }
});

it('renders valid heightEnvelope at MAX_VOLUME_EXTENT (2^32) in isometric and across plan -> isometric switch', () => {
  const maxHeight = 2 ** 32;
  const input: LayoutGraph = {
    containers: [{ id: 'root', parentId: null }],
    nodes: [{ id: 'tall', containerId: 'root', heightEnvelope: maxHeight }],
    landmarks: [],
    edges: [],
  };
  const results = Array.from(produceGraph(readGraph(input), {}, Prisms)).filter(
    (d): d is NonNullable<typeof d> => d !== undefined,
  );
  const [overview, complete] = results;
  if (overview?.phase !== 'overview' || complete?.phase !== 'complete') {
    throw new Error('Expected overview and complete deliveries');
  }

  // Direct isometric preparation for both overview and complete plus full detail upload.
  const isoBase = renderer();
  const ovBinding = drain(sceneSteps(overview, 'max-ov', isoBase));
  expect(ovBinding.bounds.maxHeightZ).toBe(maxHeight);
  const fullBinding = drain(sceneSteps(complete, 'max-full', isoBase));
  fullBinding.lod.lazy!.ensureDetailPage(complete.model.root, 0, 'isometric', FULL, true, true);
  expect(isoBase.pages.size).toBeGreaterThan(0);

  // Plan preparation followed by switching ViewMode to isometric.
  const planBase = renderer();
  const planBinding = drain(sceneSteps(complete, 'max-plan', planBase, world, 'plan'));
  const index = buildTargetIndex(complete.snapshot);
  const isoCamera = createViewportCamera({
    widthCss: 800,
    heightCss: 600,
    mode: 'isometric',
    zoom: 32,
  });
  isoCamera.flyTo({ centerU: 1.5, centerV: 1.5, zoom: 32 }, 0);
  const lodFrame = frame(planBinding, index, isoCamera, planBase, true);
  const view = lodFrame.prepare(0, 0, true);
  const ids: string[] = [];
  const rows = lodFrame.append(view, ids);
  expect(rows).not.toBeNull();
  expect(rows!).toBeGreaterThan(0);
});

it('invokes PlacementOptions.onInstall unbound with frozen policy and guards setScene(null) disposal', () => {
  const snapA = packScene(
    layoutGraph({
      containers: [{ id: 'root', parentId: null }],
      nodes: [
        { id: 'n0', containerId: 'root' },
        { id: 'n1', containerId: 'root' },
      ],
      landmarks: [],
      edges: [],
    }),
  );
  const snapB = packScene(
    layoutGraph({
      containers: [{ id: 'root', parentId: null }],
      nodes: [
        { id: 'n0', containerId: 'root' },
        { id: 'n1', containerId: 'root' },
      ],
      landmarks: [],
      edges: [],
    }),
  );
  const prepared = prepareScene(snapA, world, 'frozen-policy', {
    placement: { baseKey: 'frozen', canMove: () => true },
  });
  expect(Object.isFrozen(prepared.placementOptions)).toBe(true);

  const receivers: unknown[] = [];
  const makePlacement = (baseKey: string) => ({
    baseKey,
    canMove: () => true,
    onInstall(this: unknown) {
      receivers.push(this);
    },
  });
  const engine = mount(container(), {
    scene: snapA,
    worldPack: Prisms,
    placement: makePlacement('mount-key'),
  });
  try {
    engine.setScene(snapB, { placement: makePlacement('set-scene-key') });
    expect(receivers).toEqual([undefined, undefined]);

    // Untyped getter on setScene(null, options) disposing the engine must throw alive(), not crash.
    const hostile = {
      get placement() {
        engine.dispose();
        return undefined;
      },
    };
    expect(() =>
      (engine.setScene as (scene: null, options?: unknown) => void)(null, hostile),
    ).toThrow('Engine is disposed');
  } finally {
    if (engine.getStats().state !== 'disposed') {
      engine.dispose();
    }
  }
});

it('releases detached surface and canvas references after dispose even if engine and editor stay retained', async () => {
  v8.setFlagsFromString('--expose_gc');
  const runGc = vm.runInNewContext('gc') as () => void;
  const snap = packScene(
    layoutGraph({
      containers: [{ id: 'root', parentId: null }],
      nodes: [
        { id: 'n0', containerId: 'root' },
        { id: 'n1', containerId: 'root' },
      ],
      landmarks: [],
      edges: [],
    }),
  );
  let retainedEditor: unknown;
  let surfaceRef!: WeakRef<object>;
  let canvasRef!: WeakRef<object>;
  let removed = 0;
  let retainedEngine!: ReturnType<typeof mount>;
  (() => {
    const host = container();
    const doc = host.ownerDocument as unknown as {
      createElement: (tag: string) => { remove: () => void };
    };
    const origCreate = doc.createElement.bind(doc);
    doc.createElement = (tag: string) => {
      const el = origCreate(tag);
      const origRemove = el.remove.bind(el);
      el.remove = () => {
        removed++;
        origRemove();
      };
      if (tag === 'canvas') {
        canvasRef = new WeakRef(el);
      } else if (tag === 'div') {
        surfaceRef = new WeakRef(el);
      }
      return el;
    };
    retainedEngine = mount(host, {
      scene: snap,
      worldPack: Prisms,
      placement: {
        baseKey: 'dispose-gc',
        canMove: () => true,
        onInstall(editor) {
          retainedEditor = editor;
        },
      },
    });
    retainedEngine.dispose();
    expect(removed).toBeGreaterThanOrEqual(1);
  })();
  expect(retainedEditor).toBeDefined();
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    runGc();
  }
  expect(surfaceRef.deref()).toBeUndefined();
  expect(canvasRef.deref()).toBeUndefined();
  expect(retainedEditor).toBeDefined();
  expect(retainedEngine.getStats().state).toBe('disposed');
});

it('releases detached closed shadow root and surface after standalone navigation dispose', async () => {
  v8.setFlagsFromString('--expose_gc');
  const runGc = vm.runInNewContext('gc') as () => void;
  const camera = createViewportCamera({
    mode: 'plan',
    centerU: 0,
    centerV: 0,
    widthCss: 200,
    heightCss: 200,
    zoom: 16,
  });
  let shadowRef!: WeakRef<object>;
  let surfaceRef!: WeakRef<object>;
  let retainedHandle!: ReturnType<typeof attachViewportNavigation>;
  (() => {
    class MockShadowRoot extends EventTarget {
      readonly mode = 'closed';
      activeElement: object | null = null;
      host: MockEl;
      constructor(host: MockEl) {
        super();
        this.host = host;
      }
    }
    class MockEl extends EventTarget {
      readonly style = {};
      offsetWidth = 200;
      offsetHeight = 200;
      parentNode: MockEl | MockShadowRoot | MockDoc | null = null;
      assignedSlot = null;
      isConnected = true;
      ownerDocument: MockDoc;
      root: MockShadowRoot | MockDoc;
      constructor(doc: MockDoc, root: MockShadowRoot | MockDoc) {
        super();
        this.ownerDocument = doc;
        this.root = root;
      }
      getRootNode() {
        return this.root;
      }
      getBoundingClientRect() {
        return { left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200 } as DOMRect;
      }
      hasPointerCapture() {
        return false;
      }
      matches() {
        return false;
      }
      setPointerCapture() {}
      releasePointerCapture() {}
      focus() {}
    }
    class MockDoc extends EventTarget {
      activeElement: object | null = null;
      defaultView!: {
        HTMLElement: typeof MockEl;
        Element: typeof MockEl;
        ShadowRoot: typeof MockShadowRoot;
        Document: typeof MockDoc;
        AbortController: typeof AbortController;
        AbortSignal: typeof AbortSignal;
        ResizeObserver: new (cb: () => void) => {
          observe(): void;
          unobserve(): void;
          disconnect(): void;
        };
        MutationObserver: new (cb: () => void) => { observe(): void; disconnect(): void };
        setTimeout: typeof setTimeout;
        clearTimeout: typeof clearTimeout;
        matchMedia: () => EventTarget & { matches: boolean };
        getComputedStyle: () => {
          direction: string;
          writingMode: string;
          display: string;
          transform: string;
          scale: string;
          width: string;
          height: string;
        };
        addEventListener: EventTarget['addEventListener'];
        removeEventListener: EventTarget['removeEventListener'];
      };
    }
    const winTarget = new EventTarget();
    const doc = new MockDoc();
    doc.defaultView = {
      HTMLElement: MockEl,
      Element: MockEl,
      ShadowRoot: MockShadowRoot,
      Document: MockDoc,
      AbortController,
      AbortSignal,
      ResizeObserver: class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      setTimeout,
      clearTimeout,
      matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
      getComputedStyle: () => ({
        direction: 'ltr',
        writingMode: 'horizontal-tb',
        display: 'block',
        transform: 'none',
        scale: 'none',
        width: '200px',
        height: '200px',
      }),
      addEventListener: winTarget.addEventListener.bind(winTarget),
      removeEventListener: winTarget.removeEventListener.bind(winTarget),
    };
    const surf = new MockEl(doc, doc);
    surf.parentNode = doc;
    surfaceRef = new WeakRef(surf);
    (() => {
      const hostEl = new MockEl(doc, doc);
      const shadow = new MockShadowRoot(hostEl);
      surf.root = shadow;
      surf.parentNode = shadow;
      shadowRef = new WeakRef(shadow);
      retainedHandle = attachViewportNavigation(surf as unknown as HTMLElement, camera);
      // Reparent surface to document without refreshSize(), blur, or dispose().
      surf.root = doc;
      surf.parentNode = doc;
    })();
  })();
  // The detached closed ShadowRoot must be collectable before refreshSize() or dispose().
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    runGc();
  }
  expect(shadowRef.deref()).toBeUndefined();
  retainedHandle.dispose();
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    runGc();
  }
  expect(surfaceRef.deref()).toBeUndefined();
  // Retained disposed handle remains safe to call.
  expect(() => retainedHandle.refreshSize()).not.toThrow();
  expect(() => retainedHandle.dispose()).not.toThrow();
});

it('defers onFrame until accessibility finishes publishing after a reentrant swap and draw inside interaction.subscribe', async () => {
  const realA11y = await vi.importActual<typeof a11y>('../src/interaction/accessibility.js');
  const realInput = await vi.importActual<typeof runtimeInput>('../src/runtime/input.js');

  class MountA11yDoc extends EventTarget {
    activeElement: MountA11yElement | null = null;
    defaultView!: EventTarget & {
      performance: { now: () => number };
      Document: typeof MountA11yDoc;
      DocumentFragment: new () => unknown;
      ShadowRoot: new () => unknown;
      HTMLElement: typeof MountA11yElement;
      Element: typeof MountA11yElement;
      Node: typeof MountA11yElement;
      HTMLDetailsElement: new () => unknown;
      HTMLLabelElement: new () => unknown;
      AbortController: typeof AbortController;
      AbortSignal: typeof AbortSignal;
      ResizeObserver: new (cb: () => void) => {
        observe(): void;
        unobserve(): void;
        disconnect(): void;
      };
      MutationObserver: new (cb: () => void) => { observe(): void; disconnect(): void };
      setTimeout: typeof setTimeout;
      clearTimeout: typeof clearTimeout;
      matchMedia: () => EventTarget & { matches: boolean };
      getComputedStyle: () => {
        direction: string;
        writingMode: string;
        display: string;
        transform: string;
        scale: string;
        width: string;
        height: string;
      };
    };
    createElement(tag = 'div'): MountA11yElement {
      return new MountA11yElement(this, tag);
    }
    elementFromPoint(): MountA11yElement | null {
      return this.hitTarget;
    }
    getElementById(): MountA11yElement | null {
      return null;
    }
    hitTarget: MountA11yElement | null = null;
  }

  class MountA11yElement extends A11yElement {
    readonly tagName: string;
    isConnected = true;
    parentNode: MountA11yElement | null = null;
    offsetWidth = 800;
    offsetHeight = 600;
    private readonly captured = new Set<number>();
    constructor(doc: MountA11yDoc, tag = 'div') {
      super();
      this.tagName = tag.toUpperCase();
      Object.defineProperty(this, 'ownerDocument', { value: doc, configurable: true });
    }
    override append(child: A11yElement) {
      if (child instanceof MountA11yElement) {
        child.parentNode = this;
      }
      super.append(child);
    }
    prepend(child: A11yElement) {
      if (child instanceof MountA11yElement) {
        child.parentNode = this;
      }
      this.children.unshift(child);
    }
    contains(other: unknown): boolean {
      let cur = other as MountA11yElement | null;
      while (cur) {
        if (cur === this) {
          return true;
        }
        cur = cur.parentNode;
      }
      return false;
    }
    override getRootNode(): this {
      return (this as unknown as { ownerDocument: MountA11yDoc }).ownerDocument as unknown as this;
    }
    getBoundingClientRect(): DOMRect {
      return {
        left: 0,
        top: 0,
        right: 800,
        bottom: 600,
        width: 800,
        height: 600,
        x: 0,
        y: 0,
        toJSON() {
          return this;
        },
      };
    }
    setPointerCapture(id: number) {
      this.captured.add(id);
    }
    releasePointerCapture(id: number) {
      this.captured.delete(id);
    }
    hasPointerCapture(id: number) {
      return this.captured.has(id);
    }
    override matches(query: string): query is ':focus' {
      return (
        query === ':focus' &&
        (this as unknown as { ownerDocument: MountA11yDoc }).ownerDocument.activeElement === this
      );
    }
    focus() {
      (this as unknown as { ownerDocument: MountA11yDoc }).ownerDocument.activeElement = this;
    }
    getContext() {
      return { isContextLost: () => true };
    }
  }

  const makeHarness = () => {
    let nowMs = 100;
    const a11yDoc = new MountA11yDoc();
    a11yDoc.defaultView = Object.assign(new EventTarget(), {
      Document: MountA11yDoc,
      DocumentFragment: class {},
      ShadowRoot: class {},
      HTMLElement: MountA11yElement,
      Element: MountA11yElement,
      Node: MountA11yElement,
      HTMLDetailsElement: class {},
      HTMLLabelElement: class {},
      AbortController,
      AbortSignal,
      ResizeObserver: class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      setTimeout,
      clearTimeout,
      performance: { now: () => nowMs },
      matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
      getComputedStyle: () => ({
        direction: 'ltr',
        writingMode: 'horizontal-tb',
        display: 'block',
        transform: 'none',
        scale: 'none',
        width: '800px',
        height: '600px',
      }),
    });
    const hostEl = new MountA11yElement(a11yDoc);
    const { host, requestFrame, draw } = graphSurface(hostEl as unknown as HTMLElement);
    const readActivePosInSet = () => {
      let activeId: string | null = null;
      const findQueue: A11yElement[] = [hostEl];
      while (findQueue.length > 0) {
        const el = findQueue.shift()!;
        const descendant = el.getAttribute('aria-activedescendant');
        if (descendant) {
          activeId = descendant;
          break;
        }
        for (const child of el.children) {
          findQueue.push(child);
        }
      }
      if (!activeId) {
        return null;
      }
      const queue: A11yElement[] = [hostEl];
      while (queue.length > 0) {
        const el = queue.shift()!;
        if (el.id === activeId || el.getAttribute('id') === activeId) {
          return el.getAttribute('aria-posinset');
        }
        for (const child of el.children) {
          queue.push(child);
        }
      }
      return null;
    };
    const tick = (deltaMs = 16) => {
      nowMs += deltaMs;
      requestFrame.mock.calls.at(-1)![0]();
    };
    const setHitTarget = (el: MountA11yElement | null) => {
      a11yDoc.hitTarget = el;
    };
    return { a11yDoc, hostEl, host, requestFrame, draw, readActivePosInSet, tick, setHitTarget };
  };

  const makeSnapshot = (minFreeSlots = 1) =>
    packScene(
      layoutGraph(
        {
          containers: [{ id: 'root', parentId: null }],
          nodes: ['n0', 'n1', 'n2', 'n3'].map((id) => ({ id, containerId: 'root' })),
          landmarks: [],
          edges: [],
        },
        { minFreeSlots },
      ),
    );

  // 1. Standard deferred onFrame sees updated ARIA, permits undo, reports idle === false,
  //    and preserves frameTimeMs continuity into frame 3.
  {
    const attachSpy = vi
      .spyOn(a11y, 'attachRuntimeAccessibility')
      .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
    const { host, readActivePosInSet, tick } = makeHarness();
    let swappedTx:
      ReturnType<NonNullable<ReturnType<typeof mount>['placement']>['swap']> | undefined;
    let inSubscriber = false;
    const frameObservations: Array<{
      frameId: number;
      inSubscriber: boolean;
      posInSet: string | null;
      idle: boolean;
      frameTimeMs: number | null;
      undoOk?: boolean;
    }> = [];
    const engine = mount(host, {
      scene: makeSnapshot(),
      placement: {
        baseKey: 'reentrant-sub-onframe',
        canMove: () => true,
        canSwap: () => true,
      },
      onFrame(frameId) {
        const stats = engine.getStats();
        const posInSet = readActivePosInSet();
        const entry: {
          frameId: number;
          inSubscriber: boolean;
          posInSet: string | null;
          idle: boolean;
          frameTimeMs: number | null;
          undoOk?: boolean;
        } = {
          frameId,
          inSubscriber,
          posInSet,
          idle: stats.idle,
          frameTimeMs: stats.frameTimeMs,
        };
        if (frameId === 2 && swappedTx?.ok) {
          const undo = engine.placement!.undo(swappedTx.transaction);
          entry.undoOk = undo.ok;
        }
        frameObservations.push(entry);
      },
    });
    try {
      tick();
      expect(engine.getStats().frameId).toBe(1);
      engine.interaction.setFocus('n0');
      expect(readActivePosInSet()).toBe('1');
      let ran = false;
      const unsub = engine.interaction.subscribe(() => {
        if (ran) {
          return;
        }
        ran = true;
        unsub();
        inSubscriber = true;
        try {
          swappedTx = engine.placement!.swap('n0', 'n1', 0);
          expect(swappedTx).toMatchObject({ ok: true });
          tick();
        } finally {
          inSubscriber = false;
        }
      });
      engine.interaction.select('n0');
      expect(frameObservations).toHaveLength(2);
      expect(frameObservations[0]!.idle).toBe(false);
      expect(frameObservations[1]).toEqual({
        frameId: 2,
        inSubscriber: false,
        posInSet: '2',
        idle: false,
        frameTimeMs: null,
        undoOk: true,
      });
      tick();
      expect(frameObservations).toHaveLength(3);
      expect(frameObservations[2]!.idle).toBe(false);
      expect(frameObservations[2]!.frameTimeMs).toBe(16);
      expect(engine.getStats().idle).toBe(true);
      expect(readActivePosInSet()).toBe('1');
    } finally {
      attachSpy.mockRestore();
      engine.dispose();
    }
  }

  // 2. Throwing from deferred onFrame after mutating focus/selection flushes ARIA, secondary
  //    subscribers, and invalidation (and preserves an earlier subscriber error).
  for (const primarySubThrows of [false, true]) {
    const attachSpy = vi
      .spyOn(a11y, 'attachRuntimeAccessibility')
      .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
    const { host, requestFrame, readActivePosInSet, tick } = makeHarness();
    let secondSubNotified = 0;
    const engine = mount(host, {
      scene: makeSnapshot(),
      placement: {
        baseKey: `deferred-throw-${primarySubThrows}`,
        canMove: () => true,
        canSwap: () => true,
      },
      onFrame(frameId) {
        if (frameId === 2) {
          engine.interaction.setFocus('n2');
          engine.interaction.select('n2');
          throw new Error('deferred-frame-boom');
        }
      },
    });
    try {
      tick();
      engine.interaction.setFocus('n0');
      expect(readActivePosInSet()).toBe('1');
      let ran = false;
      const unsub = engine.interaction.subscribe(() => {
        if (ran) {
          return;
        }
        ran = true;
        unsub();
        expect(engine.placement!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
        tick();
        if (primarySubThrows) {
          throw new Error('primary-sub-boom');
        }
      });
      engine.interaction.subscribe(() => {
        if (engine.interaction.focusedId === 'n2') {
          secondSubNotified++;
        }
      });
      const rafBefore = requestFrame.mock.calls.length;
      expect(() => engine.interaction.select('n0')).toThrow(
        primarySubThrows ? 'primary-sub-boom' : 'deferred-frame-boom',
      );
      expect(engine.interaction.focusedId).toBe('n2');
      expect(engine.interaction.selection).toEqual(['n2']);
      expect(readActivePosInSet()).toBe('3');
      expect(secondSubNotified).toBeGreaterThan(0);
      expect(requestFrame.mock.calls.length).toBeGreaterThan(rafBefore);
      tick();
      expect(engine.getStats().frameId).toBe(3);
      expect(engine.getStats().frameTimeMs).toBe(16);
      expect(engine.getStats().idle).toBe(true);
    } finally {
      attachSpy.mockRestore();
      engine.dispose();
    }
  }

  // 3. Adaptive LOD: throwing from onChange after undo() inside deferred onFrame(2) still flushes
  //    highlightChanges so subsequent frames render without mandatory-instance mismatch.
  {
    const attachSpy = vi
      .spyOn(a11y, 'attachRuntimeAccessibility')
      .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
    const inputSpy = vi
      .spyOn(runtimeInput, 'attachRuntimeInput')
      .mockImplementationOnce(realInput.attachRuntimeInput);
    const { host, readActivePosInSet, tick } = makeHarness();
    let swappedTx:
      ReturnType<NonNullable<ReturnType<typeof mount>['placement']>['swap']> | undefined;
    const engine = mount(host, {
      scene: makeSnapshot(),
      lod: { maxInstances: 500 },
      placement: {
        baseKey: 'deferred-adaptive-undo-throw',
        canMove: () => true,
        canSwap: () => true,
        onChange(change) {
          if (change.kind === 'undo') {
            engine.interaction.select('n2', 'add');
            throw new Error('adaptive-undo-boom');
          }
        },
      },
      onFrame(frameId) {
        if (frameId === 2 && swappedTx?.ok) {
          engine.placement!.undo(swappedTx.transaction);
        }
      },
    });
    try {
      tick();
      expect(engine.getStats().frameId).toBe(1);
      engine.interaction.setFocus('n0');
      let ran = false;
      const unsub = engine.interaction.subscribe(() => {
        if (ran) {
          return;
        }
        ran = true;
        unsub();
        swappedTx = engine.placement!.swap('n0', 'n1', 0);
        expect(swappedTx).toMatchObject({ ok: true });
        tick();
      });
      expect(() => engine.interaction.select('n0')).toThrow('adaptive-undo-boom');
      expect(engine.placement!.revision).toBe(2);
      expect(engine.interaction.selection).toContain('n2');
      tick();
      expect(engine.getStats().frameId).toBe(3);
      engine.panBy(1, 0);
      tick();
      expect(engine.getStats().frameId).toBe(4);
      expect(readActivePosInSet()).toBe('1');
    } finally {
      attachSpy.mockRestore();
      inputSpy.mockRestore();
      engine.dispose();
    }
  }

  // 4. Nested swap + draw inside interaction.subscribe during outer frame 2 flush delivers
  //    onFrame(3) exactly once (never duplicating frame 3 after outer flush returns).
  {
    const attachSpy = vi
      .spyOn(a11y, 'attachRuntimeAccessibility')
      .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
    const { host, tick } = makeHarness();
    let secondTx:
      ReturnType<NonNullable<ReturnType<typeof mount>['placement']>['swap']> | undefined;
    const seen: Array<{
      frameId: number;
      revision: number;
      presentedCamera: boolean;
      undoOk?: boolean;
    }> = [];
    const engine = mount(host, {
      scene: makeSnapshot(),
      placement: {
        baseKey: 'nested-swap-single-onframe',
        canMove: () => true,
        canSwap: () => true,
      },
      onFrame(frameId) {
        const entry: {
          frameId: number;
          revision: number;
          presentedCamera: boolean;
          undoOk?: boolean;
        } = {
          frameId,
          revision: engine.placement!.revision,
          presentedCamera: engine.getPresentedCamera() !== null,
        };
        if (frameId === 3 && secondTx?.ok) {
          entry.undoOk = engine.placement!.undo(secondTx.transaction).ok;
        }
        seen.push(entry);
      },
    });
    try {
      tick();
      engine.interaction.setFocus('n0');
      expect(engine.placement!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
      let ran = false;
      const unsub = engine.interaction.subscribe(() => {
        if (ran) {
          return;
        }
        ran = true;
        unsub();
        secondTx = engine.placement!.swap('n0', 'n2', 1);
        expect(secondTx).toMatchObject({ ok: true });
        tick();
      });
      tick();
      expect(seen.map((e) => e.frameId)).toEqual([1, 3]);
      expect(seen[1]).toEqual({
        frameId: 3,
        revision: 2,
        presentedCamera: true,
        undoOk: true,
      });
    } finally {
      attachSpy.mockRestore();
      engine.dispose();
    }
  }

  // 5. Free move released before its preview frame still commits once the confirming frame
  //    renders while accessibility is publishing (describeTarget triggering a nested draw).
  {
    const attachSpy = vi
      .spyOn(a11y, 'attachRuntimeAccessibility')
      .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
    const inputSpy = vi
      .spyOn(runtimeInput, 'attachRuntimeInput')
      .mockImplementationOnce(realInput.attachRuntimeInput);
    const { a11yDoc, hostEl, host, tick, setHitTarget } = makeHarness();
    const changes: string[] = [];
    let nestedTickPending = false;
    const snap = makeSnapshot(2);
    const engine = mount(host, {
      scene: snap,
      viewMode: 'plan',
      accessibility: {
        describeTarget(target) {
          if (nestedTickPending) {
            nestedTickPending = false;
            tick();
          }
          return target.id;
        },
      },
      placement: {
        baseKey: 'free-move-release-during-publish',
        canMove: () => true,
        onChange(change) {
          changes.push(change.kind);
          onChangeIdle.push(engine.getStats().idle);
        },
      },
    });
    const onChangeIdle: boolean[] = [];
    try {
      tick();
      const surfaceEl = hostEl.children[0] as unknown as MountA11yElement;
      const canvasEl = surfaceEl.children.find(
        (c) => (c as unknown as MountA11yElement).tagName === 'CANVAS',
      ) as unknown as MountA11yElement | undefined;
      setHitTarget(canvasEl ?? surfaceEl);
      const cam = engine.getPresentedCamera()!;
      const probePlacement = prepareScene(snap, world, 'free-slot-probe', {
        placement: { baseKey: 'free-slot-probe', canMove: () => true },
      }).placement!;
      const originSlot = probePlacement.slotFor('n0')!;
      let freeWorld: { u: number; v: number } | undefined;
      for (let localU = 0; localU < 10 && !freeWorld; localU++) {
        for (let localV = 0; localV < 10 && !freeWorld; localV++) {
          const slot = { ...originSlot, localU, localV };
          if (probePlacement.check('n0', slot) === null) {
            freeWorld = probePlacement.world(slot);
          }
        }
      }
      expect(freeWorld).toBeDefined();
      const pt = {
        x: cam.widthCss / 2 + (freeWorld!.u + 0.5 - cam.centerU) * cam.zoom,
        y: cam.heightCss / 2 + (freeWorld!.v + 0.5 - cam.centerV) * cam.zoom,
      };
      const dispatchPtr = (type: string, x: number, y: number, buttons: number) => {
        const ev = Object.assign(new Event(type, { cancelable: true, bubbles: true }), {
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons,
          clientX: x,
          clientY: y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          getCoalescedEvents: () => [],
          composedPath: () => [
            canvasEl ?? surfaceEl,
            surfaceEl,
            hostEl,
            a11yDoc,
            a11yDoc.defaultView,
          ],
        });
        Object.defineProperty(ev, 'target', { value: canvasEl ?? surfaceEl, configurable: true });
        a11yDoc.defaultView.dispatchEvent(ev);
        surfaceEl.dispatchEvent(ev);
      };
      surfaceEl.focus();
      expect(engine.placement!.begin('n0')).toMatchObject({ ok: true });
      dispatchPtr('pointermove', pt.x, pt.y, 0);
      dispatchPtr('pointerdown', pt.x, pt.y, 1);
      // Release before the preview frame has rendered so the free move enters pending release.
      dispatchPtr('pointerup', pt.x, pt.y, 0);
      expect(engine.placement!.revision).toBe(0);
      expect(changes).toEqual([]);
      nestedTickPending = true;
      engine.interaction.setFocus('n0');
      expect(engine.placement!.revision).toBe(1);
      expect(changes).toEqual(['move']);
      expect(onChangeIdle).toEqual([false]);
      expect(engine.placement!.cancel()).toBe(false);
      // Consecutive frame scheduled by the deferred input flush preserves frameTimeMs continuity.
      tick();
      expect(engine.getStats().frameTimeMs).toBe(16);
      expect(engine.getStats().idle).toBe(true);
    } finally {
      attachSpy.mockRestore();
      inputSpy.mockRestore();
      engine.dispose();
    }
  }

  // 5b. Pre-draw hover revocation aborts submission via hoverPreparedIntact without flashing a
  //     staged entity hover or emitting a spurious controlled onHoverChange(target).
  {
    const attachSpy = vi
      .spyOn(a11y, 'attachRuntimeAccessibility')
      .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
    const inputSpy = vi
      .spyOn(runtimeInput, 'attachRuntimeInput')
      .mockImplementationOnce(realInput.attachRuntimeInput);
    const { a11yDoc, hostEl, host, draw, tick, setHitTarget } = makeHarness();
    const baseDraw = draw.getMockImplementation()!;
    const hoverProposals: Array<string | null> = [];
    const snap = makeSnapshot(2);
    const engine = mount(host, {
      scene: snap,
      viewMode: 'plan',
      interaction: {
        hover: null,
        onHoverChange(event) {
          hoverProposals.push(event.next?.id ?? null);
        },
      },
    });
    try {
      tick();
      const surfaceEl = hostEl.children[0] as unknown as MountA11yElement;
      const canvasEl = surfaceEl.children.find(
        (c) => (c as unknown as MountA11yElement).tagName === 'CANVAS',
      ) as unknown as MountA11yElement | undefined;
      setHitTarget(canvasEl ?? surfaceEl);
      const cam = engine.getPresentedCamera()!;
      const b1 = engine.interaction.getTarget('n1')!.bounds;
      const p1 = {
        x: cam.widthCss / 2 + ((b1.minU + b1.maxU) / 2 - cam.centerU) * cam.zoom,
        y: cam.heightCss / 2 + ((b1.minV + b1.maxV) / 2 - cam.centerV) * cam.zoom,
      };
      const makePtr = (type: string, x: number, y: number, buttons: number) => {
        const ev = Object.assign(new Event(type, { cancelable: true, bubbles: true }), {
          pointerId: 7,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons,
          clientX: x,
          clientY: y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          getCoalescedEvents: () => [],
          composedPath: () => [
            canvasEl ?? surfaceEl,
            surfaceEl,
            hostEl,
            a11yDoc,
            a11yDoc.defaultView,
          ],
        });
        Object.defineProperty(ev, 'target', { value: canvasEl ?? surfaceEl, configurable: true });
        return ev;
      };
      // Start on background, then pan n1 under the pointer so Frame 2 stages n1 via prepareHover().
      const down = makePtr('pointerdown', 10, 10, 1);
      a11yDoc.defaultView.dispatchEvent(down);
      surfaceEl.dispatchEvent(down);
      expect(hoverProposals).toEqual([]);
      engine.panBy(10 - p1.x, 10 - p1.y);
      let abortedPreDraw = false;
      draw.mockImplementationOnce((frame, blend, text, canSubmit) => {
        const upRevoke = makePtr('pointerup', 10, 10, 2);
        upRevoke.preventDefault();
        a11yDoc.defaultView.dispatchEvent(upRevoke);
        abortedPreDraw = canSubmit?.() === false;
        return abortedPreDraw ? false : baseDraw(frame, blend, text, canSubmit);
      });
      tick();
      expect(abortedPreDraw).toBe(true);
      expect(hoverProposals).toEqual([]);
      expect(engine.interaction.hoveredId).toBeNull();
      tick();
      expect(hoverProposals).toEqual([]);
      expect(engine.interaction.hoveredId).toBeNull();
      expect(engine.getStats().idle).toBe(true);

      // Complete prevented pointerup (buttons=0) mid-frame also aborts staged hover without sticking at idle.
      const down2 = makePtr('pointerdown', 10, 10, 1);
      a11yDoc.defaultView.dispatchEvent(down2);
      surfaceEl.dispatchEvent(down2);
      engine.panBy(0, 0);
      const cam2 = engine.getPresentedCamera()!;
      const p1Now = {
        x: cam2.widthCss / 2 + ((b1.minU + b1.maxU) / 2 - cam2.centerU) * cam2.zoom,
        y: cam2.heightCss / 2 + ((b1.minV + b1.maxV) / 2 - cam2.centerV) * cam2.zoom,
      };
      engine.panBy(10 - p1Now.x + 1, 10 - p1Now.y);
      let abortedFullUp = false;
      draw.mockImplementationOnce((frame, blend, text, canSubmit) => {
        const upFull = makePtr('pointerup', 10, 10, 0);
        upFull.preventDefault();
        a11yDoc.defaultView.dispatchEvent(upFull);
        surfaceEl.dispatchEvent(upFull);
        abortedFullUp = canSubmit?.() === false;
        return abortedFullUp ? false : baseDraw(frame, blend, text, canSubmit);
      });
      tick();
      expect(abortedFullUp).toBe(true);
      expect(hoverProposals).toEqual([]);
      tick();
      expect(hoverProposals).toEqual([]);
      expect(engine.interaction.hoveredId).toBeNull();
      expect(engine.getStats().idle).toBe(true);

      // Pre-draw non-owning revocation of a staged live background exit preserves explicit host hover.
      const downBg = makePtr('pointerdown', 780, 580, 1);
      a11yDoc.defaultView.dispatchEvent(downBg);
      surfaceEl.dispatchEvent(downBg);
      const upBg = makePtr('pointerup', 780, 580, 2);
      a11yDoc.defaultView.dispatchEvent(upBg);
      engine.interaction.sync({ hover: 'n1' });
      tick();
      expect(engine.interaction.hoveredId).toBe('n1');
      hoverProposals.length = 0;
      const downLiveExit = makePtr('pointerdown', 780, 580, 1);
      a11yDoc.defaultView.dispatchEvent(downLiveExit);
      surfaceEl.dispatchEvent(downLiveExit);
      const upNonOwn = makePtr('pointerup', 780, 580, 2);
      a11yDoc.defaultView.dispatchEvent(upNonOwn);
      engine.interaction.sync({ hover: 'n1' });
      engine.panBy(1, 0);
      let abortedLiveExit = false;
      draw.mockImplementationOnce((frame, blend, text, canSubmit) => {
        upNonOwn.preventDefault();
        abortedLiveExit = canSubmit?.() === false;
        return abortedLiveExit ? false : baseDraw(frame, blend, text, canSubmit);
      });
      tick();
      expect(abortedLiveExit).toBe(true);
      expect(hoverProposals).toEqual([]);
      tick();
      expect(hoverProposals).toEqual([]);
      expect(engine.interaction.hoveredId).toBe('n1');
      expect(engine.getStats().idle).toBe(true);
    } finally {
      attachSpy.mockRestore();
      inputSpy.mockRestore();
      engine.dispose();
    }
  }

  // 5c. Controlled explicit-LOD suppressed hover (displayedHover === null): non-owning pre-draw
  //     revocation aborts a speculative pointer restoration without unsuppressing the highlight.
  {
    const attachSpy = vi
      .spyOn(a11y, 'attachRuntimeAccessibility')
      .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
    const inputSpy = vi
      .spyOn(runtimeInput, 'attachRuntimeInput')
      .mockImplementationOnce(realInput.attachRuntimeInput);
    const { a11yDoc, hostEl, host, draw, tick, setHitTarget } = makeHarness();
    const baseDraw = draw.getMockImplementation()!;
    const restoreProposals: Array<string | null> = [];
    const snap = makeSnapshot(2);
    const engine = mount(host, {
      scene: snap,
      viewMode: 'plan',
      lod: { maxInstances: 500 },
      interaction: {
        hover: 'n1',
        onHoverChange(event) {
          restoreProposals.push(event.next?.id ?? null);
        },
      },
    });
    try {
      tick();
      const surfaceEl = hostEl.children[0] as unknown as MountA11yElement;
      const canvasEl = surfaceEl.children.find(
        (c) => (c as unknown as MountA11yElement).tagName === 'CANVAS',
      ) as unknown as MountA11yElement | undefined;
      setHitTarget(canvasEl ?? surfaceEl);
      const cam = engine.getPresentedCamera()!;
      const b1 = engine.interaction.getTarget('n1')!.bounds;
      const p1 = {
        x: cam.widthCss / 2 + ((b1.minU + b1.maxU) / 2 - cam.centerU) * cam.zoom,
        y: cam.heightCss / 2 + ((b1.minV + b1.maxV) / 2 - cam.centerV) * cam.zoom,
      };
      const makePtr = (type: string, x: number, y: number, buttons: number) => {
        const ev = Object.assign(new Event(type, { cancelable: true, bubbles: true }), {
          pointerId: 8,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons,
          clientX: x,
          clientY: y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          getCoalescedEvents: () => [],
          composedPath: () => [
            canvasEl ?? surfaceEl,
            surfaceEl,
            hostEl,
            a11yDoc,
            a11yDoc.defaultView,
          ],
        });
        Object.defineProperty(ev, 'target', { value: canvasEl ?? surfaceEl, configurable: true });
        return ev;
      };
      // Pan n1 off-screen so controlled hover becomes suppressed (displayedHover === null).
      engine.panBy(4000, 0);
      tick();
      const downOff = makePtr('pointerdown', p1.x, p1.y, 1);
      a11yDoc.defaultView.dispatchEvent(downOff);
      surfaceEl.dispatchEvent(downOff);
      const upRestore = makePtr('pointerup', p1.x, p1.y, 2);
      a11yDoc.defaultView.dispatchEvent(upRestore);
      // Sync keeps displayedHover === null on explicit LOD while making upRestore non-owning.
      engine.interaction.sync({ hover: 'n1' });
      restoreProposals.length = 0;
      engine.panBy(-4000, 0);
      let abortedRestore = false;
      draw.mockImplementationOnce((frame, blend, text, canSubmit) => {
        upRestore.preventDefault();
        abortedRestore = canSubmit?.() === false;
        return abortedRestore ? false : baseDraw(frame, blend, text, canSubmit);
      });
      tick();
      expect(abortedRestore).toBe(true);
      expect(restoreProposals).toEqual([]);
      tick();
      expect(restoreProposals).toEqual([]);
      expect(engine.interaction.hoveredId).toBe('n1');
      expect(engine.getStats().idle).toBe(true);
    } finally {
      attachSpy.mockRestore();
      inputSpy.mockRestore();
      engine.dispose();
    }
  }

  // 5d. Controlled explicit-LOD suppressed hover (displayedHover === null): a silent coordinate
  //     update while !pointerKnown does not strand displayedHover === null when a live pointermove
  //     later lands on the visible hovered node.
  {
    const attachSpy = vi
      .spyOn(a11y, 'attachRuntimeAccessibility')
      .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
    const inputSpy = vi
      .spyOn(runtimeInput, 'attachRuntimeInput')
      .mockImplementationOnce(realInput.attachRuntimeInput);
    const { a11yDoc, hostEl, host, requestFrame, draw, tick, setHitTarget } = makeHarness();
    const restoreProposals: Array<string | null> = [];
    const snap = makeSnapshot(2);
    const engine = mount(host, {
      scene: snap,
      viewMode: 'plan',
      lod: { maxInstances: 500 },
      interaction: {
        hover: 'n1',
        onHoverChange(event) {
          restoreProposals.push(event.next?.id ?? null);
        },
      },
    });
    const hasHoverChunk = () =>
      (draw.mock.calls.at(-1)?.[0]?.chunks ?? []).some((id) => id.startsWith('highlight:'));
    try {
      tick();
      expect(hasHoverChunk()).toBe(true);
      const surfaceEl = hostEl.children[0] as unknown as MountA11yElement;
      const canvasEl = surfaceEl.children.find(
        (c) => (c as unknown as MountA11yElement).tagName === 'CANVAS',
      ) as unknown as MountA11yElement | undefined;
      setHitTarget(canvasEl ?? surfaceEl);
      const cam = engine.getPresentedCamera()!;
      const b1 = engine.interaction.getTarget('n1')!.bounds;
      const p1 = {
        x: cam.widthCss / 2 + ((b1.minU + b1.maxU) / 2 - cam.centerU) * cam.zoom,
        y: cam.heightCss / 2 + ((b1.minV + b1.maxV) / 2 - cam.centerV) * cam.zoom,
      };
      const makePtr = (type: string, x: number, y: number, buttons: number) => {
        const ev = Object.assign(new Event(type, { cancelable: true, bubbles: true }), {
          pointerId: 9,
          pointerType: 'mouse',
          isPrimary: true,
          button: 0,
          buttons,
          clientX: x,
          clientY: y,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          getCoalescedEvents: () => [],
          composedPath: () => [
            canvasEl ?? surfaceEl,
            surfaceEl,
            hostEl,
            a11yDoc,
            a11yDoc.defaultView,
          ],
        });
        Object.defineProperty(ev, 'target', { value: canvasEl ?? surfaceEl, configurable: true });
        return ev;
      };
      // Pan n1 off-screen so controlled hover becomes suppressed (displayedHover === null).
      engine.panBy(4000, 0);
      tick();
      expect(hasHoverChunk()).toBe(false);
      // Transition hover while n1 is off-screen so recordHover('n1', 'sync', true) sets proposed = undefined.
      engine.interaction.sync({ hover: null });
      engine.interaction.sync({ hover: 'n1' });
      // Pan n1 back on-screen; displayedHover remains null.
      engine.panBy(-4000, 0);
      tick();
      expect(hasHoverChunk()).toBe(false);
      restoreProposals.length = 0;
      // Silent coordinate update on n1 while !pointerKnown via pointerdown focus listener calling sync({ hover: 'n1' }).
      let syncedOnFocus = false;
      const origFocus = surfaceEl.focus.bind(surfaceEl);
      surfaceEl.focus = () => {
        origFocus();
        if (!syncedOnFocus) {
          syncedOnFocus = true;
          engine.interaction.sync({ hover: 'n1' });
        }
      };
      const downSilent = makePtr('pointerdown', p1.x, p1.y, 1);
      a11yDoc.defaultView.dispatchEvent(downSilent);
      surfaceEl.dispatchEvent(downSilent);
      expect(syncedOnFocus).toBe(true);
      expect(hasHoverChunk()).toBe(false);
      // Cancel tap eligibility via a non-primary touch pointerdown without touching pointerKnown or proposed.
      const cancelTap = Object.assign(makePtr('pointerdown', 10, 10, 1), {
        pointerId: 10,
        pointerType: 'touch',
        isPrimary: false,
      });
      a11yDoc.defaultView.dispatchEvent(cancelTap);
      // Releasing on visible n1 (no tap selection/focus) probes needsHover('n1') and restores displayedHover without spurious onHoverChange.
      const framesBefore = requestFrame.mock.calls.length;
      const upLive = makePtr('pointerup', p1.x, p1.y, 0);
      a11yDoc.defaultView.dispatchEvent(upLive);
      surfaceEl.dispatchEvent(upLive);
      expect(engine.interaction.selection).toEqual([]);
      expect(engine.interaction.focusedId).toBeNull();
      expect(requestFrame.mock.calls.length).toBeGreaterThan(framesBefore);
      tick();
      expect(hasHoverChunk()).toBe(true);
      expect(restoreProposals).toEqual([]);
      expect(engine.interaction.hoveredId).toBe('n1');
      expect(engine.getStats().idle).toBe(true);
    } finally {
      attachSpy.mockRestore();
      inputSpy.mockRestore();
      engine.dispose();
    }
  }

  // 6. Deferred onFrame preserves frameTimeMs continuity for dirtyInvalidate-only adaptive focus
  //    refocus and controlled selection callbacks, reports idle === false throughout drain while
  //    deferred continuity is active, and resets continuity once truly idle.
  for (const mode of ['adaptive-refocus', 'controlled-select'] as const) {
    const attachSpy = vi
      .spyOn(a11y, 'attachRuntimeAccessibility')
      .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
    const { host, tick } = makeHarness();
    let controlledSelection: readonly string[] = [];
    const frameTimes: Array<number | null> = [];
    const selectionCallbackIdle: Array<{ beforeSync: boolean; afterSync: boolean }> = [];
    const engine = mount(host, {
      scene: makeSnapshot(),
      ...(mode === 'adaptive-refocus' ? { lod: { maxInstances: 500 } } : {}),
      ...(mode === 'controlled-select'
        ? {
            interaction: {
              selection: controlledSelection,
              onSelectionChange(event) {
                const beforeSync = engine.getStats().idle;
                controlledSelection = event.next;
                engine.interaction.sync({ selection: event.next });
                selectionCallbackIdle.push({
                  beforeSync,
                  afterSync: engine.getStats().idle,
                });
              },
            },
          }
        : {}),
      placement: {
        baseKey: `deferred-continuity-${mode}`,
        canMove: () => true,
        canSwap: () => true,
      },
      onFrame(frameId) {
        frameTimes.push(engine.getStats().frameTimeMs);
        if (frameId === 2) {
          if (mode === 'adaptive-refocus') {
            engine.interaction.setFocus('n0');
          } else {
            engine.interaction.select('n2', 'add');
          }
        }
      },
    });
    try {
      tick();
      engine.interaction.setFocus('n0');
      let ran = false;
      const unsub = engine.interaction.subscribe(() => {
        if (ran) {
          return;
        }
        ran = true;
        unsub();
        expect(engine.placement!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
        tick();
      });
      if (mode === 'controlled-select') {
        engine.interaction.setFocus('n1');
      } else {
        engine.interaction.select('n0');
      }
      if (mode === 'controlled-select') {
        expect(selectionCallbackIdle).toEqual([{ beforeSync: false, afterSync: false }]);
      }
      tick();
      expect(frameTimes).toEqual([null, null, 16]);
      expect(engine.getStats().idle).toBe(true);
      // Resuming from idle must report null frameTimeMs again.
      engine.panBy(1, 0);
      tick();
      expect(frameTimes[3]).toBeNull();
    } finally {
      attachSpy.mockRestore();
      engine.dispose();
    }
  }

  // 7. Reentrant renderFrame isolation: (a) an aborted offscreen nested frame does not blank an
  //    already-committed outer frame, and (b) a flight completed on a nested frame does not get
  //    re-invalidated by the outer frame's stale animated flag.
  {
    const attachSpy = vi
      .spyOn(a11y, 'attachRuntimeAccessibility')
      .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
    const { hostEl, host, draw, tick } = makeHarness();
    let abortNextDraw = false;
    const baseDraw = draw.getMockImplementation()!;
    draw.mockImplementation((frame, blend) => {
      if (abortNextDraw) {
        abortNextDraw = false;
        return false;
      }
      return baseDraw(frame, blend);
    });
    const engine = mount(host, {
      scene: makeSnapshot(),
      placement: {
        baseKey: 'reentrant-aborted-nested-frame',
        canMove: () => true,
        canSwap: () => true,
      },
    });
    try {
      tick();
      expect(engine.getStats().frameId).toBe(1);
      engine.interaction.setFocus('n0');
      expect(engine.placement!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
      let ran = false;
      const unsub = engine.interaction.subscribe(() => {
        if (ran) {
          return;
        }
        ran = true;
        unsub();
        abortNextDraw = true;
        tick();
      });
      tick();
      expect(engine.getStats().frameId).toBe(2);
      expect(engine.getPresentedCamera()).not.toBeNull();
      const surfaceEl = hostEl.children[0] as unknown as MountA11yElement;
      const canvasEl = surfaceEl.children.find(
        (c) => (c as unknown as MountA11yElement).tagName === 'CANVAS',
      );
      expect((canvasEl?.style as { visibility?: string } | undefined)?.visibility).not.toBe(
        'hidden',
      );
    } finally {
      attachSpy.mockRestore();
      engine.dispose();
    }
  }
  {
    const attachSpy = vi
      .spyOn(a11y, 'attachRuntimeAccessibility')
      .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
    const { host, requestFrame, tick } = makeHarness();
    const engine = mount(host, {
      scene: makeSnapshot(),
      placement: {
        baseKey: 'reentrant-flight-complete-no-extra-raf',
        canMove: () => true,
        canSwap: () => true,
      },
    });
    try {
      tick();
      engine.interaction.setFocus('n0');
      expect(engine.placement!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
      engine.flyTo({ centerU: 4, centerV: 4, zoom: 60 }, 50);
      let ran = false;
      let rafAfterNested = 0;
      const unsub = engine.interaction.subscribe(() => {
        if (ran) {
          return;
        }
        ran = true;
        unsub();
        // Complete the flight on the nested frame 3 so outer frame 2's animated flag is stale.
        tick(100);
        rafAfterNested = requestFrame.mock.calls.length;
      });
      tick(16);
      expect(engine.getStats().frameId).toBe(3);
      expect(requestFrame.mock.calls.length).toBe(rafAfterNested);
      expect(engine.getStats().idle).toBe(true);
    } finally {
      attachSpy.mockRestore();
      engine.dispose();
    }
  }

  // 8. Reentrant renderFrame continuity: (a) a nested frame committed during a committed outer
  //    frame preserves frameTimeMs continuity for both the nested frame and a follow-up frame
  //    scheduled before the outer frame exits, and (b) an aborted nested frame does not clobber
  //    continuity for the outer frame's follow-up frame.
  {
    const attachSpy = vi
      .spyOn(a11y, 'attachRuntimeAccessibility')
      .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
    const { host, tick } = makeHarness();
    const frameTimes: Array<{ frameId: number; frameTimeMs: number | null }> = [];
    const engine = mount(host, {
      scene: makeSnapshot(),
      placement: {
        baseKey: 'reentrant-frame-continuity',
        canMove: () => true,
        canSwap: () => true,
      },
      onFrame(frameId) {
        frameTimes.push({ frameId, frameTimeMs: engine.getStats().frameTimeMs });
      },
    });
    try {
      tick();
      engine.interaction.setFocus('n0');
      expect(engine.placement!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
      let ran = false;
      const unsub = engine.interaction.subscribe(() => {
        if (ran) {
          return;
        }
        ran = true;
        unsub();
        engine.panBy(1, 0);
        tick(16);
        // Schedule frame 4 after nested frame 3 has already exited its inner finally.
        engine.panBy(1, 0);
      });
      // Outer frame 2 resumes from idle, then nested frame 3 runs inside committedPresentation.flush().
      tick(16);
      // Frame 4 scheduled before outer frame 2 exits must stay continuous from frame 3.
      tick(16);
      expect(engine.getStats().idle).toBe(true);
      // Resuming from idle again must report null.
      engine.panBy(1, 0);
      tick(16);
      expect(frameTimes).toEqual([
        { frameId: 1, frameTimeMs: null },
        { frameId: 3, frameTimeMs: 16 },
        { frameId: 4, frameTimeMs: 16 },
        { frameId: 5, frameTimeMs: null },
      ]);
    } finally {
      attachSpy.mockRestore();
      engine.dispose();
    }
  }
  {
    const attachSpy = vi
      .spyOn(a11y, 'attachRuntimeAccessibility')
      .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
    const { host, draw, tick } = makeHarness();
    let abortNextDraw = false;
    const baseDraw = draw.getMockImplementation()!;
    draw.mockImplementation((frame, blend) => {
      if (abortNextDraw) {
        abortNextDraw = false;
        return false;
      }
      return baseDraw(frame, blend);
    });
    const frameTimes: Array<{ frameId: number; frameTimeMs: number | null }> = [];
    const engine = mount(host, {
      scene: makeSnapshot(),
      placement: {
        baseKey: 'reentrant-aborted-frame-continuity',
        canMove: () => true,
        canSwap: () => true,
      },
      onFrame(frameId) {
        frameTimes.push({ frameId, frameTimeMs: engine.getStats().frameTimeMs });
      },
    });
    try {
      tick();
      engine.interaction.setFocus('n0');
      expect(engine.placement!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
      let ran = false;
      const unsub = engine.interaction.subscribe(() => {
        if (ran) {
          return;
        }
        ran = true;
        unsub();
        abortNextDraw = true;
        tick(16);
        engine.panBy(1, 0);
      });
      tick(16);
      tick(16);
      expect(frameTimes).toEqual([
        { frameId: 1, frameTimeMs: null },
        { frameId: 2, frameTimeMs: null },
        { frameId: 3, frameTimeMs: 32 },
      ]);
      expect(engine.getStats().idle).toBe(true);
    } finally {
      attachSpy.mockRestore();
      engine.dispose();
    }
  }

  // 9. Deferred post-frame closures release scene bindings and reset idle across webglcontextlost
  //    followed by offline setScene inside drain().
  {
    v8.setFlagsFromString('--expose_gc');
    const runGc = vm.runInNewContext('gc') as () => void;
    const attachSpy = vi
      .spyOn(a11y, 'attachRuntimeAccessibility')
      .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
    let nowMs = 0;
    const requestFrame = vi.fn<(callback: () => void) => number>().mockReturnValue(1);
    const a11yDoc = new MountA11yDoc();
    a11yDoc.defaultView = Object.assign(new EventTarget(), {
      requestAnimationFrame: requestFrame,
      cancelAnimationFrame() {},
      Document: MountA11yDoc,
      DocumentFragment: class {},
      ShadowRoot: class {},
      HTMLElement: MountA11yElement,
      Element: MountA11yElement,
      Node: MountA11yElement,
      HTMLDetailsElement: class {},
      HTMLLabelElement: class {},
      AbortController,
      AbortSignal,
      ResizeObserver: class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      setTimeout,
      clearTimeout,
      performance: { now: () => nowMs },
      matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
      getComputedStyle: () => ({
        direction: 'ltr',
        writingMode: 'horizontal-tb',
        display: 'block',
        transform: 'none',
        scale: 'none',
        width: '800px',
        height: '600px',
      }),
    });
    const hostEl = new MountA11yElement(a11yDoc);
    const size = { width: 800, height: 600 };
    vi.spyOn(surface, 'observeRuntimeSurface').mockImplementation((_, _v, _s, resize) => {
      resize(size.width, size.height);
      return {
        readSize: () => size,
        readInputScale: () => null,
        sizeIsCurrent: () => true,
        writeBackingSize: (_, out) => Object.assign(out, size),
      };
    });
    const base = renderer();
    let backendState: RenderBackendState = 'ready';
    let contextLost = false;
    let notifyBackendState: ((state: RenderBackendState) => void) | undefined;
    const batch = (
      apply: () => void,
      _onlyIfMutated?: boolean,
      publish?: (online: boolean) => void,
    ) => {
      const before = base.pages.size;
      apply();
      publish?.(backendState === 'ready' && !contextLost);
      return before - base.pages.size;
    };
    vi.spyOn(webgl, 'createOwnedWebGL2Backend').mockImplementationOnce((_canvas, opts) => {
      notifyBackendState = opts?.onStateChange;
      return {
        ...base,
        get state() {
          return backendState;
        },
        get contextLost() {
          return contextLost;
        },
        batchSceneChunks: batch,
        commitSceneChunks: batch,
        visitPages() {
          throw new Error('Progressive graphs have no ground labels');
        },
        error: null,
        gpuRenderer: null,
        chunkUploads: 0,
        previewChunkUploads: 0,
        attributeUploadBytes: 0,
        setTemplate() {},
        setMaterialAtlas() {},
        patchInstances() {},
        resizeDrawingBuffer() {
          return false;
        },
        hasBindings: () => false,
        didEnterResolve: () => false,
        interruptDraw() {},
        dispose() {
          backendState = 'disposed';
        },
        draw: () => true,
        submittedInstances: 0,
      };
    });
    const makeSnap = (nodes: readonly string[]) =>
      packScene(
        layoutGraph(
          {
            containers: [{ id: 'root', parentId: null }],
            nodes: nodes.map((id) => ({ id, containerId: 'root' })),
            landmarks: [],
            edges: [],
          },
          { minFreeSlots: 1 },
        ),
      );
    const tick = (deltaMs = 16) => {
      nowMs += deltaMs;
      requestFrame.mock.calls.at(-1)![0]();
    };
    let snap1Ref!: WeakRef<object>;
    const snap2 = makeSnap(['a0', 'b0']);
    let describeTickArmed = false;
    let triggerOfflineReplace = false;
    let restored = false;
    const restoredDescribeIdle: boolean[] = [];
    const onFrameIds: number[] = [];

    const mountWithSnap1 = () => {
      const snap1 = makeSnap(['a0', 'a1']);
      snap1Ref = new WeakRef(snap1);
      return mount(hostEl as unknown as HTMLElement, {
        scene: snap1,
        accessibility: {
          describeTarget(target) {
            if (restored) {
              restoredDescribeIdle.push(engine.getStats().idle);
            }
            if (describeTickArmed) {
              describeTickArmed = false;
              tick(16);
            }
            if (triggerOfflineReplace) {
              triggerOfflineReplace = false;
              contextLost = true;
              backendState = 'lost';
              notifyBackendState?.('lost');
              engine.setScene(snap2);
            }
            return target.id;
          },
        },
        onFrame(frameId) {
          onFrameIds.push(frameId);
        },
      });
    };

    const engine = mountWithSnap1();
    try {
      tick(16);
      expect(onFrameIds).toEqual([1]);
      engine.panBy(1, 0);
      describeTickArmed = true;
      triggerOfflineReplace = true;
      engine.interaction.setFocus('a0');
      expect(engine.getStats().state).toBe('lost');
      expect(onFrameIds).toEqual([1]);
      for (let i = 0; i < 6; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        runGc();
      }
      expect(snap1Ref.deref()).toBeUndefined();

      restored = true;
      contextLost = false;
      backendState = 'ready';
      notifyBackendState?.('ready');
      expect(restoredDescribeIdle.length).toBeGreaterThan(0);
      expect(restoredDescribeIdle.every((idle) => idle === true)).toBe(true);
      expect(onFrameIds).toEqual([1]);
    } finally {
      attachSpy.mockRestore();
      engine.dispose();
    }
  }

  // 10. Nested renderFrame hitting !confirmSurfaceSize() (deferredSurfaceFrame) preserves
  //     frameTimeMs continuity across ResizeObserver delivery for both direct and deferred onFrame,
  //     while resize(0, 0) / setScene(null) keep getStats().idle === false throughout the callback
  //     and reset frameTimeMs continuity to null on recovery.
  for (const scenario of [
    'direct-deferred-surface',
    'deferred-surface-without-invalidate',
    'direct-zero-resize',
    'deferred-zero-resize',
    'deferred-zero-settles-idle',
    'deferred-clear-scene',
  ] as const) {
    const deferredMode =
      scenario !== 'direct-deferred-surface' && scenario !== 'direct-zero-resize';
    const zeroResize =
      scenario === 'direct-zero-resize' ||
      scenario === 'deferred-zero-resize' ||
      scenario === 'deferred-zero-settles-idle';
    const clearScene = scenario === 'deferred-clear-scene';
    const attachSpy = vi
      .spyOn(a11y, 'attachRuntimeAccessibility')
      .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
    let nowMs = 0;
    const requestFrame = vi.fn<(callback: () => void) => number>().mockReturnValue(1);
    const a11yDoc = new MountA11yDoc();
    a11yDoc.defaultView = Object.assign(new EventTarget(), {
      requestAnimationFrame: requestFrame,
      cancelAnimationFrame() {},
      Document: MountA11yDoc,
      DocumentFragment: class {},
      ShadowRoot: class {},
      HTMLElement: MountA11yElement,
      Element: MountA11yElement,
      Node: MountA11yElement,
      HTMLDetailsElement: class {},
      HTMLLabelElement: class {},
      AbortController,
      AbortSignal,
      ResizeObserver: class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      setTimeout,
      clearTimeout,
      performance: { now: () => nowMs },
      matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
      getComputedStyle: () => ({
        direction: 'ltr',
        writingMode: 'horizontal-tb',
        display: 'block',
        transform: 'none',
        scale: 'none',
        width: '800px',
        height: '600px',
      }),
    });
    const hostEl = new MountA11yElement(a11yDoc);
    const size = { width: 800, height: 600 };
    let currentSize = true;
    let triggerResize!: (width: number, height: number) => void;
    vi.spyOn(surface, 'observeRuntimeSurface').mockImplementation((_, _v, _s, resize) => {
      triggerResize = resize;
      resize(size.width, size.height);
      return {
        readSize: () => size,
        readInputScale: () => null,
        sizeIsCurrent: () => currentSize,
        writeBackingSize: (_, out) => Object.assign(out, size),
      };
    });
    const base = renderer();
    const batch = (
      apply: () => void,
      _onlyIfMutated?: boolean,
      publish?: (online: boolean) => void,
    ) => {
      const before = base.pages.size;
      apply();
      publish?.(true);
      return before - base.pages.size;
    };
    vi.spyOn(webgl, 'createOwnedWebGL2Backend').mockImplementationOnce(() => ({
      ...base,
      batchSceneChunks: batch,
      commitSceneChunks: batch,
      visitPages() {
        throw new Error('Progressive graphs have no ground labels');
      },
      error: null,
      gpuRenderer: null,
      chunkUploads: 0,
      previewChunkUploads: 0,
      attributeUploadBytes: 0,
      setTemplate() {},
      setMaterialAtlas() {},
      patchInstances() {},
      resizeDrawingBuffer() {
        return false;
      },
      hasBindings: () => false,
      didEnterResolve: () => false,
      interruptDraw() {},
      dispose() {},
      draw: () => true,
      submittedInstances: 0,
    }));
    const tick = (deltaMs = 16) => {
      nowMs += deltaMs;
      requestFrame.mock.calls.at(-1)![0]();
    };
    const frameTimes: Array<{ frameId: number; frameTimeMs: number | null }> = [];
    let idleInsideCallback: boolean | undefined;
    const engine = mount(hostEl as unknown as HTMLElement, {
      scene: makeSnapshot(),
      placement: {
        baseKey: `deferred-surface-frame-${scenario}`,
        canMove: () => true,
        canSwap: () => true,
      },
      onFrame(frameId) {
        frameTimes.push({ frameId, frameTimeMs: engine.getStats().frameTimeMs });
        if (frameId === 2) {
          if (zeroResize) {
            size.width = 0;
            size.height = 0;
            triggerResize(0, 0);
            idleInsideCallback = engine.getStats().idle;
            if (scenario !== 'deferred-zero-settles-idle') {
              size.width = 800;
              size.height = 600;
              triggerResize(800, 600);
            }
          } else if (clearScene) {
            engine.setScene(null);
            idleInsideCallback = engine.getStats().idle;
          } else {
            if (!deferredMode) {
              engine.panBy(1, 0);
            }
            // In deferredMode, skip panBy so continuous === false && deferredContinueFrameId === 2
            // when nested tick sets deferredSurfaceFrame = true, directly exercising preserveDeferredContinuity.
            currentSize = false;
            tick(8);
          }
        }
      },
    });
    try {
      tick(16);
      if (deferredMode) {
        engine.interaction.setFocus('n0');
        let ran = false;
        const unsub = engine.interaction.subscribe(() => {
          if (ran) {
            return;
          }
          ran = true;
          unsub();
          expect(engine.placement!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
          tick(16);
        });
        engine.interaction.select('n0');
      } else {
        engine.panBy(1, 0);
        tick(16);
      }
      if (scenario === 'deferred-zero-settles-idle' || clearScene) {
        expect(idleInsideCallback).toBe(false);
        expect(engine.getStats().idle).toBe(true);
      } else if (zeroResize) {
        expect(idleInsideCallback).toBe(false);
        expect(engine.getStats().idle).toBe(false);
        tick(16);
        expect(frameTimes).toEqual([
          { frameId: 1, frameTimeMs: null },
          { frameId: 2, frameTimeMs: null },
          { frameId: 3, frameTimeMs: null },
        ]);
        expect(engine.getStats().idle).toBe(true);
      } else {
        expect(engine.getStats().idle).toBe(false);
        // Deliver confirmed size via ResizeObserver; frame 3 runs immediately and keeps continuity.
        currentSize = true;
        nowMs += 8;
        triggerResize(800, 600);
        expect(frameTimes).toEqual([
          { frameId: 1, frameTimeMs: null },
          { frameId: 2, frameTimeMs: null },
          { frameId: 3, frameTimeMs: 16 },
        ]);
        expect(engine.getStats().idle).toBe(true);
      }
    } finally {
      attachSpy.mockRestore();
      engine.dispose();
    }
  }

  // 11. DeferredPostFrame does not retain replaced WorldPack / scene bindings across post-draw
  //     setWorldPack (Part A: beginDeferredPostFrame without storing binding) or same-snapshot
  //     style setScene without placement (Part B: !changingPack && !resetInput).
  {
    v8.setFlagsFromString('--expose_gc');
    const runGc = vm.runInNewContext('gc') as () => void;
    const makeA11yHost = (
      requestFrame: ReturnType<typeof vi.fn<(callback: () => void) => number>>,
      now: () => number,
    ) => {
      const a11yDoc = new MountA11yDoc();
      a11yDoc.defaultView = Object.assign(new EventTarget(), {
        requestAnimationFrame: requestFrame,
        cancelAnimationFrame() {},
        Document: MountA11yDoc,
        DocumentFragment: class {},
        ShadowRoot: class {},
        HTMLElement: MountA11yElement,
        Element: MountA11yElement,
        Node: MountA11yElement,
        HTMLDetailsElement: class {},
        HTMLLabelElement: class {},
        AbortController,
        AbortSignal,
        ResizeObserver: class {
          observe() {}
          unobserve() {}
          disconnect() {}
        },
        MutationObserver: class {
          observe() {}
          disconnect() {}
        },
        setTimeout,
        clearTimeout,
        performance: { now },
        matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
        getComputedStyle: () => ({
          direction: 'ltr',
          writingMode: 'horizontal-tb',
          display: 'block',
          transform: 'none',
          scale: 'none',
          width: '800px',
          height: '600px',
        }),
      });
      return new MountA11yElement(a11yDoc);
    };

    // Part A: post-draw setWorldPack(pack2) queues only runDeferredInputFlush without retaining
    // binding1 / pack1's compiled specimens before any subsequent setWorldPack or drain.
    {
      const attachSpy = vi
        .spyOn(a11y, 'attachRuntimeAccessibility')
        .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
      let nowMs = 0;
      const requestFrame = vi.fn<(callback: () => void) => number>().mockReturnValue(1);
      const hostEl = makeA11yHost(requestFrame, () => nowMs);
      const size = { width: 800, height: 600 };
      vi.spyOn(surface, 'observeRuntimeSurface').mockImplementation((_, _v, _s, resize) => {
        resize(size.width, size.height);
        return {
          readSize: () => size,
          readInputScale: () => null,
          sizeIsCurrent: () => true,
          writeBackingSize: (_, out) => Object.assign(out, size),
        };
      });
      const base = renderer();
      let armSwitchAfterNextDraw = false;
      let switchPackOnContextCheck = false;
      const engineRef: { current?: ReturnType<typeof mount> } = {};
      const batch = (
        apply: () => void,
        _onlyIfMutated?: boolean,
        publish?: (online: boolean) => void,
      ) => {
        const before = base.pages.size;
        apply();
        publish?.(true);
        return before - base.pages.size;
      };
      const pack2 = structuredClone(Prisms);
      vi.spyOn(webgl, 'createOwnedWebGL2Backend').mockImplementationOnce(() => ({
        ...base,
        get contextLost() {
          if (switchPackOnContextCheck) {
            switchPackOnContextCheck = false;
            engineRef.current!.setWorldPack(pack2);
          }
          return false;
        },
        batchSceneChunks: batch,
        commitSceneChunks: batch,
        visitPages() {
          throw new Error('Progressive graphs have no ground labels');
        },
        error: null,
        gpuRenderer: null,
        chunkUploads: 0,
        previewChunkUploads: 0,
        attributeUploadBytes: 0,
        setTemplate() {},
        setMaterialAtlas() {},
        patchInstances() {},
        resizeDrawingBuffer() {
          return false;
        },
        hasBindings: () => false,
        didEnterResolve: () => false,
        interruptDraw() {},
        dispose() {},
        draw: () => {
          if (armSwitchAfterNextDraw) {
            armSwitchAfterNextDraw = false;
            switchPackOnContextCheck = true;
          }
          return true;
        },
        submittedInstances: 0,
      }));
      const tick = (deltaMs = 16) => {
        nowMs += deltaMs;
        requestFrame.mock.calls.at(-1)![0]();
      };
      const engine = mount(hostEl as unknown as HTMLElement, {
        scene: makeSnapshot(),
        worldPack: structuredClone(Prisms),
        placement: {
          baseKey: 'deferred-binding-gc',
          canMove: () => true,
          canSwap: () => true,
        },
      });
      attachSpy.mockRestore();
      engineRef.current = engine;
      try {
        const specimens1Ref = (() => new WeakRef(engine.specimens))();
        expect(specimens1Ref.deref()).toBeDefined();
        tick(16);
        expect(engine.getStats().frameId).toBe(1);

        // Swap sets previousPlacement so Frame 2's committedPresentation.commit() sets publishing=true.
        // Arm post-draw setWorldPack(pack2) inside draw() so beginDeferredPostFrame queues only
        // runDeferredInputFlush without storing binding1/pack1. Check GC immediately without any
        // extra setWorldPack call.
        expect(engine.placement!.swap('n0', 'n1', 0)).toMatchObject({ ok: true });
        armSwitchAfterNextDraw = true;
        tick(16);
        expect(engine.getStats().frameId).toBe(2);
        expect(engine.getStats().idle).toBe(false);
        for (let i = 0; i < 6; i++) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          runGc();
        }
        expect(specimens1Ref.deref()).toBeUndefined();
      } finally {
        attachSpy.mockRestore();
        engine.dispose();
      }
    }

    // Part B: Same-snapshot style setScene (!changingPack && !resetInput, no placement) inside
    // drain with held publish must clear deferredPostFrame.binding so binding1 itself is GC'd
    // while pendingReleases is still waiting on heldPublish.
    {
      const attachSpy = vi
        .spyOn(a11y, 'attachRuntimeAccessibility')
        .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
      let binding1Ref: WeakRef<object> | undefined;
      const prepareSpy = vi
        .spyOn(runtimeScene, 'prepareScene')
        .mockImplementationOnce((...args) => {
          const binding = prepareScene(...args);
          binding1Ref = new WeakRef(binding);
          return binding;
        });
      let nowMs = 0;
      const requestFrame = vi.fn<(callback: () => void) => number>().mockReturnValue(1);
      const hostEl = makeA11yHost(requestFrame, () => nowMs);
      const size = { width: 800, height: 600 };
      vi.spyOn(surface, 'observeRuntimeSurface').mockImplementation((_, _v, _s, resize) => {
        resize(size.width, size.height);
        return {
          readSize: () => size,
          readInputScale: () => null,
          sizeIsCurrent: () => true,
          writeBackingSize: (_, out) => Object.assign(out, size),
        };
      });
      const base = renderer();
      let holdNextPublish = false;
      let heldPublish: (() => void) | undefined;
      const batch = (
        apply: () => void,
        _onlyIfMutated?: boolean,
        publish?: (online: boolean) => void,
      ) => {
        const before = base.pages.size;
        apply();
        if (holdNextPublish && publish) {
          holdNextPublish = false;
          heldPublish = () => publish(true);
        } else {
          publish?.(true);
        }
        return before - base.pages.size;
      };
      vi.spyOn(webgl, 'createOwnedWebGL2Backend').mockImplementationOnce(() => ({
        ...base,
        batchSceneChunks: batch,
        commitSceneChunks: batch,
        visitPages() {
          throw new Error('Progressive graphs have no ground labels');
        },
        error: null,
        gpuRenderer: null,
        chunkUploads: 0,
        previewChunkUploads: 0,
        attributeUploadBytes: 0,
        setTemplate() {},
        setMaterialAtlas() {},
        patchInstances() {},
        resizeDrawingBuffer() {
          return false;
        },
        hasBindings: () => false,
        didEnterResolve: () => false,
        interruptDraw() {},
        dispose() {},
        draw: () => true,
        submittedInstances: 0,
      }));
      const tick = (deltaMs = 16) => {
        nowMs += deltaMs;
        requestFrame.mock.calls.at(-1)![0]();
      };
      const snap = makeSnapshot();
      let describeArmed = false;
      const onFrameIds: number[] = [];
      const engineRef: { current?: ReturnType<typeof mount> } = {};
      const engine = mount(hostEl as unknown as HTMLElement, {
        scene: snap,
        accessibility: {
          describeTarget(target) {
            if (describeArmed) {
              describeArmed = false;
              tick(16);
              // Same-snapshot style setScene without placement (!changingPack && !resetInput)
              // must clear deferredPostFrame.binding before pendingReleases drains.
              holdNextPublish = true;
              engineRef.current!.setScene(snap, {
                containerAccents: new Map([['root', '#22aa66']]),
              });
            }
            return target.id;
          },
        },
        onFrame(frameId) {
          onFrameIds.push(frameId);
        },
      });
      // Restore spies immediately so mock.results cannot hold binding1 strongly.
      prepareSpy.mockRestore();
      attachSpy.mockRestore();
      engineRef.current = engine;
      try {
        expect(binding1Ref?.deref()).toBeDefined();
        tick(16);
        const beforeStyle = onFrameIds.length;
        engine.panBy(1, 0);
        describeArmed = true;
        engine.interaction.setFocus('n0');
        expect(heldPublish).toBeDefined();
        expect(engine.getStats().idle).toBe(false);
        for (let i = 0; i < 6; i++) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          runGc();
        }
        expect(binding1Ref?.deref()).toBeUndefined();
        heldPublish!();
        expect(onFrameIds.length).toBe(beforeStyle);
      } finally {
        prepareSpy.mockRestore();
        attachSpy.mockRestore();
        engine.dispose();
      }
    }
  }

  // 12. Throwing mid-commitSceneChunks during publishScene (both before apply() and after apply()
  //     when bound = true) clears pendingInstall in finally so replaced snapshot snap1 is GC'd
  //     before ready handoff and failed onInstall never fires on subsequent restore.
  for (const throwTiming of ['before-apply', 'after-apply'] as const) {
    v8.setFlagsFromString('--expose_gc');
    const runGc = vm.runInNewContext('gc') as () => void;
    const attachSpy = vi
      .spyOn(a11y, 'attachRuntimeAccessibility')
      .mockImplementationOnce(realA11y.attachRuntimeAccessibility);
    const nowMs = 0;
    const requestFrame = vi.fn<(callback: () => void) => number>().mockReturnValue(1);
    const a11yDoc = new MountA11yDoc();
    a11yDoc.defaultView = Object.assign(new EventTarget(), {
      requestAnimationFrame: requestFrame,
      cancelAnimationFrame() {},
      Document: MountA11yDoc,
      DocumentFragment: class {},
      ShadowRoot: class {},
      HTMLElement: MountA11yElement,
      Element: MountA11yElement,
      Node: MountA11yElement,
      HTMLDetailsElement: class {},
      HTMLLabelElement: class {},
      AbortController,
      AbortSignal,
      ResizeObserver: class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      setTimeout,
      clearTimeout,
      performance: { now: () => nowMs },
      matchMedia: () => Object.assign(new EventTarget(), { matches: false }),
      getComputedStyle: () => ({
        direction: 'ltr',
        writingMode: 'horizontal-tb',
        display: 'block',
        transform: 'none',
        scale: 'none',
        width: '800px',
        height: '600px',
      }),
    });
    const hostEl = new MountA11yElement(a11yDoc);
    const size = { width: 800, height: 600 };
    vi.spyOn(surface, 'observeRuntimeSurface').mockImplementation((_, _v, _s, resize) => {
      resize(size.width, size.height);
      return {
        readSize: () => size,
        readInputScale: () => null,
        sizeIsCurrent: () => true,
        writeBackingSize: (_, out) => Object.assign(out, size),
      };
    });
    const base = renderer();
    let throwInCommit = false;
    let notifyBackendState: ((state: RenderBackendState) => void) | undefined;
    const batch = (
      apply: () => void,
      _onlyIfMutated?: boolean,
      publish?: (online: boolean) => void,
    ) => {
      const before = base.pages.size;
      if (throwInCommit && throwTiming === 'before-apply') {
        throwInCommit = false;
        throw new Error('commit failed');
      }
      apply();
      if (throwInCommit && throwTiming === 'after-apply') {
        throwInCommit = false;
        throw new Error('commit failed');
      }
      publish?.(true);
      return before - base.pages.size;
    };
    vi.spyOn(webgl, 'createOwnedWebGL2Backend').mockImplementationOnce((_canvas, opts) => {
      notifyBackendState = opts?.onStateChange;
      return {
        ...base,
        batchSceneChunks: batch,
        commitSceneChunks: batch,
        visitPages() {
          throw new Error('Progressive graphs have no ground labels');
        },
        error: null,
        gpuRenderer: null,
        chunkUploads: 0,
        previewChunkUploads: 0,
        attributeUploadBytes: 0,
        setTemplate() {},
        setMaterialAtlas() {},
        patchInstances() {},
        resizeDrawingBuffer() {
          return false;
        },
        hasBindings: () => false,
        didEnterResolve: () => false,
        interruptDraw() {},
        dispose() {},
        draw: () => true,
        submittedInstances: 0,
      };
    });
    let snap1Ref!: WeakRef<object>;
    const mountInitial = () => {
      const s1 = makeSnapshot();
      snap1Ref = new WeakRef(s1);
      return mount(hostEl as unknown as HTMLElement, { scene: s1 });
    };
    const engine = mountInitial();
    attachSpy.mockRestore();
    const failedOnInstall = vi.fn();
    try {
      expect(snap1Ref.deref()).toBeDefined();
      throwInCommit = true;
      expect(() =>
        engine.setScene(makeSnapshot(), {
          placement: {
            baseKey: `throw-pending-install-${throwTiming}`,
            canMove: () => true,
            onInstall: failedOnInstall,
          },
        }),
      ).toThrow('commit failed');
      // Verify snap1 is already GC'd before ready handoff (proves finally cleared pendingInstall).
      for (let i = 0; i < 6; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        runGc();
      }
      expect(snap1Ref.deref()).toBeUndefined();
      // Subsequent ready handoff must not invoke failedOnInstall even when apply() set bound=true.
      notifyBackendState?.('ready');
      expect(failedOnInstall).not.toHaveBeenCalled();
    } finally {
      attachSpy.mockRestore();
      engine.dispose();
    }
  }
});
