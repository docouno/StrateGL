# World packs and Assembly

The `strategl` entry point exports `WorldPack`, the Tier 1 Assembly types, `compileWorldPack`, and the built-in `Prisms` pack. Compilation and instance resolution run in Node or the browser. Prisms generates its material tiles from code and can render offline.

## Draw a specimen

In a browser module with a canvas and an import map or bundler that resolves `strategl`, register the shared resources once and submit the resolved instance. The example selects the first 3×1 node specimen and displays it in isometric view.

```js
import { Prisms, compileWorldPack, createViewportCamera, createWebGL2Backend } from 'strategl';

const world = compileWorldPack(Prisms);
const specimen = world.specimens.find(
  (item) => item.roles.includes('node') && item.footprint[0] === 3,
);
const view = { mode: 'isometric', theme: 'dark', cellPitchCss: 32 };
const object = world.resolve({
  source: { type: 'specimen', id: specimen.id, lit: true },
  view,
  detail: 'full',
  appearance: { accent: '#55C8A6' },
});

const canvas = document.querySelector('canvas');
const widthCss = 360;
const heightCss = 240;
canvas.style.width = widthCss + 'px';
canvas.style.height = heightCss + 'px';
canvas.width = Math.round(widthCss * devicePixelRatio);
canvas.height = Math.round(heightCss * devicePixelRatio);

const camera = createViewportCamera({
  widthCss, heightCss, mode: view.mode, centerU: 1.5, centerV: 0.5,
  zoom: view.mode === 'isometric' ? 64 : 32,
});
const frame = {
  camera, widthPx: canvas.width, heightPx: canvas.height,
  background: object.style.background, chunks: ['specimen'],
};
const backend = createWebGL2Backend(canvas, {
  invalidate: () => backend.draw(frame),
});
backend.setMaterialAtlas(world.atlas);
for (const [id, template] of world.templates) backend.setTemplate(id, template);

backend.setChunk('specimen', {
  originU: 0,
  originV: 0,
  geometryRevision: 0,
  attributeRevision: 0,
  ground: [{
    rectangles: new Float32Array([-1, -1, 5, 3]),
    color: object.style.field,
  }],
  volumes: object.parts.map(({ template, material, tint }) => ({
    template,
    material,
    geometry: new Float64Array([0, 0, 0, ...object.scale]),
    attributes: new Float32Array([...tint, object.emissive]),
  })),
});
backend.draw(frame);

// Call backend.dispose() when the canvas is unmounted.
```

The example draws the field and the assembly. Submit closed SDF polylines using `object.style.outline` for the footprint and `object.style.contact` for route contacts. Build each ring around the corresponding world-space port using the supplied radius in world units. Submit the stroke in the overlay pass. Prisms returns a 1 CSS px minor-guide style in isometric view at a cell pitch of at least 12 CSS pixels. A null hairline means the guides are hidden. Plan recipes use an orthogonal rectangle, a state indicator and physical contacts. [Render backend and polyline format](render-backend.md)

## Resolve placed objects

For a placed node pass `{ type: 'node', footprint, heightEnvelope, ports }` as `source`. For a landmark, pass the same values with `type: 'landmark'` and its `kind`. Unmapped kinds use the pack's landmark fallback. Use the footprint and envelope from the layout row and the ports and attributes from its snapshot record. Pass an empty array when the snapshot has no ports. The catalog describes authored ports, which can also serve as defaults when creating layout inputs.

- Full recipes use each box of the selected stage. Coarse recipes use a single enclosing box with 12 triangles. The local CPU silhouette follows the chosen recipe.
- Plan recipes use the full footprint at world Z=0. An isometric instance with a zero effective height uses the same rectangle at its placement's base Z.
- Positions are relative to the owning chunk in volume batches. Use the local anchor and the returned scale. Add `baseZ` to a physical port's Z in isometric mode and use Z=0 in plan. Port coordinates, footprint and origin are independent of growth and detail.
- Group instance rows by template and material when submitting batches. A color or lit-state edit can update attributes in place. A stage, representation or scale change uses a new geometry revision.
- A pack's material IDs and template IDs identify resources for one active registration. Share those resources across its instances and retire its chunks before replacing it with another pack.

Prisms supplies dark and light palettes and a `monochrome: true` view option. Its structural colors remain protected when an instance has a very dark or very light accent. A mapped color takes precedence over `appearance.accent`, followed by the palette's accent. Both color inputs accept `#RRGGBB`. Invalid inputs fall through. Prisms reads `metric` for six stages and `lit` for the indicator.

## Author a pack

A declaration consists of material tiles, a pair of palettes, field styles, assemblies and variant assignments. Each variant specifies its sample sizes, ordered stages, coarse and plan materials, and optional channel mappings. Use normalized `[0, 1]` box corners. The compiled specimen must fit the renderer’s numeric range in both projections, including its authored port elevations. Use physical local coordinates for the ports of each sample size, with a positive specimen envelope and each port on its declared side.

The pack below uses one material, declares its own assembly and reuses the Prisms palettes and field styles. It goes through the same compiler and can be registered using the specimen example.

```js
const defaultVariant = { assembly: 'beacon', variant: 'standard' };
const beacon = compileWorldPack({
  id: 'my-beacons',
  palettes: Prisms.palettes,
  field: Prisms.field,
  materials: {
    tileWidth: 1,
    tileHeight: 1,
    tiles: [{
      id: 'paint',
      albedo: Uint8Array.of(255, 255, 255, 255),
      masks: Uint8Array.of(255, 96),
    }],
  },
  assemblies: [{
    id: 'beacon',
    variants: [{
      id: 'standard',
      coarseMaterial: 'paint',
      planMaterial: 'paint',
      sizes: [{
        footprint: [3, 1],
        heightEnvelope: 1,
        ports: [{ id: 'in', side: 'vMin', u: 0.5, v: 0, z: 0 }],
      }],
      channels: [{ attribute: 'active', channel: 'indicator' }],
      stages: [{
        id: 'base',
        threshold: 0,
        boxes: [
          { min: [0, 0, 0], max: [1, 1, 0.2], material: 'paint' },
          { min: [0.18, 0.2, 0.2], max: [0.42, 0.82, 1], material: 'paint' },
        ],
      }],
    }],
  }],
  node: defaultVariant,
  landmarkFallback: defaultVariant,
});
```

A `stage` channel chooses the last threshold at or below its value and defaults to the first stage. A `height` channel clamps a numeric factor to `[0, 1]` and defaults to 1. `color` resolves a valid hex accent, and `indicator` enables emission for a boolean true. A catalog specimen fixes its stage and can explicitly set its lit state.

The shared opaque RGBA8 albedo and RG8 masks scale with the number of material tiles. The mask channels control tint and emission respectively. A material's tint source defaults to the instance accent and can select the palette outline color. Monochrome converts palette colors and instance tints by linear relative luminance. Custom albedo pixels remain under the author's control, so use neutral albedo for a fully monochrome result.
