import {
  compileWorldPack,
  createFrameLoop,
  createViewportCamera,
  type Bounds,
  type FrameClock,
  type RenderBackend,
  type RenderFrame,
  type VolumeBatch,
  type WorldPack,
  Prisms,
} from 'strategl';

declare const clock: FrameClock;
const loop = createFrameLoop(() => {}, clock);
const camera = createViewportCamera({ now: () => clock.now(), invalidate: loop.invalidate });
declare const bounds: Bounds;
camera.fitBounds(bounds);
loop.dispose();

declare const backend: RenderBackend;
declare const frame: RenderFrame;
backend.draw(frame);

const declaration: WorldPack = Prisms;
const world = compileWorldPack(declaration);
const [item] = world.specimens;
if (item) {
  const instance = world.resolve({
    source: { type: 'specimen', id: item.id },
    view: { mode: 'plan' },
  });
  const [part] = instance.parts;
  if (part) {
    const batch: VolumeBatch = {
      template: part.template,
      material: part.material,
      geometry: new Float64Array([0, 0, 0, ...instance.scale]),
      attributes: new Float32Array([...part.tint, instance.emissive]),
    };
    backend.setChunk('specimen', {
      originU: 0,
      originV: 0,
      geometryRevision: 0,
      attributeRevision: 0,
      volumes: [batch],
    });
  }
}
