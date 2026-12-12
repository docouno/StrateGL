# World packs and Assembly

The `strategl` entry point exports `WorldPack`, the Tier 1 Assembly types, `compileWorldPack`, and the built-in `Prisms` pack. Compilation and instance resolution run in Node or the browser. Prisms generates its material tiles from code and can render offline.

## Draw a specimen

In a browser module with a canvas and an import map or bundler that resolves `strategl`, register the shared resources once, read the scene-level field style from `world.fieldStyle`, and submit the resolved instance. The example selects the first 3×1 node specimen and displays it in isometric view.

```js
import { Prisms, compileWorldPack, createViewportCamera, createWebGL2Backend } from 'strategl';

const world = compileWorldPack(Prisms);
const specimen = world.specimens.find(
  (item) => item.roles.includes('node') && item.footprint[0] === 3,
);

const canvas = document.querySelector('canvas');
const widthCss = 360;
const heightCss = 240;
canvas.style.width = widthCss + 'px';
canvas.style.height = heightCss + 'px';
canvas.width = Math.round(widthCss * devicePixelRatio);
canvas.height = Math.round(heightCss * devicePixelRatio);

const camera = createViewportCamera({
  widthCss, heightCss, mode: 'isometric', centerU: 1.5, centerV: 0.5, zoom: 64,
});
const view = { mode: camera.mode, theme: 'dark' };
const style = world.fieldStyle({ ...view, cellPitchCss: camera.cellPitchCss() });
const object = world.resolve({
  source: { type: 'specimen', id: specimen.id, lit: true },
  view,
  detail: 'full',
  appearance: { accent: '#55C8A6' },
});

const frame = {
  camera, widthPx: canvas.width, heightPx: canvas.height,
  background: style.background, chunks: ['specimen'],
};
// The backend starts pending and invokes invalidate once ready (and after context restore).
const backend = createWebGL2Backend(canvas, {
  invalidate: () => backend.draw(frame),
});
backend.setMaterialAtlas(world.atlas);
for (const [id, template] of world.templates) backend.setTemplate(id, template);

backend.setChunk('specimen', {
  originU: 0,
  originV: 0,
  geometryRevision: 0,
  ground: [{
    rectangles: new Float32Array([-1, -1, 5, 3]),
    color: style.field,
  }],
  volumes: object.parts.map(({ template, material, tint }) => ({
    template,
    material,
    geometry: new Float64Array([0, 0, 0, ...object.scale]),
    attributes: new Float32Array([...tint, object.emissive]),
  })),
});

// Call backend.dispose() when the canvas is unmounted.
```

The example draws the field and the assembly. Call `world.fieldStyle({ mode, theme, monochrome, cellPitchCss })` once per view to read background, field, outline, hairline, and contact ring styles (`contact.radiusWorld` is in world units). Submit closed SDF polylines using `style.outline` for the footprint and `style.contact` around each world-space port in the overlay pass. Prisms returns a 1 CSS px minor-guide style in isometric view at a cell pitch of at least 12 CSS pixels; a null hairline hides the guides. Plan recipes use an orthogonal rectangle, a state indicator, and physical contacts. [Render backend and polyline format](render-backend.md)

## Resolve placed objects

For a placed node pass `{ type: 'node', footprint, heightEnvelope }` as `source`. For a landmark, pass the same fields with `type: 'landmark'` and its `kind`. Unmapped kinds use the pack's landmark fallback. Physical ports for placed entities come directly from the layout snapshot (`PackedNode.ports` / `PackedLandmark.ports`, including empty arrays); authored catalog ports live on `world.specimens` and can serve as defaults when building layout inputs.

Placed objects accept fractional world spans, including sizes outside the specimen catalog. The mounted engine prepares both projections for the current stage. Each box's scaled width and depth must stay positive when rounded to Float32. For example, a width of `2^-149` at the origin can survive packing, while the top box of a Prisms node uses 46% of that width and rounds to zero. The engine rejects this geometry during scene preparation even when the initial view is plan.

When the [engine summarizes a region](spatial-summaries.md), it measures the upper face of the scaled isometric Coarse shell in both projections. A flat recipe contributes zero. Prisms derives the growth stage from `metric`. Writing an unrelated attribute such as `height` leaves the Prisms silhouette unchanged. Each promoted object uses Coarse geometry even alongside nearby Full assemblies. Replacing the pack resolves heights, elected peaks, silhouettes and page costs again at the same placements and instance limit.

- Full recipes use each box of the selected stage. Coarse recipes use a single enclosing box with 12 triangles. The local CPU silhouette (`AssemblyLocalBox` or footprint rectangle) matches the chosen recipe.
- Plan recipes use the full footprint at world `z = 0`. An isometric instance with a zero effective height uses the same flat rectangle at its placement's `baseZ`. For flat recipes, `object.scale[2]` is `1` while the flat template lies at `z = 0`.
- Positions are chunk-local in volume batches: pass `[localU, localV, baseZ, ...object.scale]` in isometric mode and `[localU, localV, 0, ...object.scale]` in plan mode. Use `part.tint` (not `object.accent`) together with `object.emissive` in `VolumeBatch.attributes` so structural materials keep their protected contrast. Add `baseZ` to a physical port's `z` in isometric mode and use `z = 0` in plan. Port coordinates, footprint, and origin are independent of growth and detail.
- Group instance rows by template and material when submitting low-level batches. Use `patchInstances` for color and lit-state edits. A fixed instance envelope also supports geometry range updates within the registered template. Use a new `geometryRevision` to replace the registration. [Render backend](render-backend.md)
- A pack's material IDs and template IDs identify resources for one active registration. Share those resources across its instances and retire its chunks before replacing it with another pack.

Prisms supplies dark and light palettes and a `monochrome: true` view option. Its structural colors remain protected when an instance has a very dark or very light accent. A mapped `color` channel takes precedence over `appearance.accent`, followed by the palette's accent. Both color inputs accept `#RRGGBB`; invalid inputs fall through. Prisms reads `metric` for six stages and `lit` for the indicator.

## Author a pack

A declaration consists of material tiles, opaque dark and light palettes (`alpha === 1` on all six colors), field styles, assemblies, and variant assignments. Each variant specifies its sample sizes (for the catalog and default authored ports), ordered stages, coarse and plan materials, and optional channel mappings. Each catalog entry's `sizes[].footprint` requires two positive integer spans up to `0xffffffff`. Use normalized `[0, 1]` box corners. Specimen envelopes and placed heights must stay within the renderer's local numeric range (`<= 2^32`). Use physical local coordinates for each sample size's authored ports, with a positive specimen envelope and each port on its declared side.

The pack below uses one material, declares its own assembly, and reuses the Prisms palettes and field styles. It goes through the same compiler and can be registered using the specimen example.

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

A `stage` channel chooses the last threshold at or below its value and defaults to the first stage. A `height` channel clamps a numeric factor to `[0, 1]` and defaults to 1. `color` resolves a valid `#RRGGBB` accent, and `indicator` enables emission for a boolean `true`. A catalog specimen fixes its stage and can explicitly set its `lit` state.

The shared opaque RGBA8 albedo and RG8 masks scale with the number of material tiles (`O(materials)`). The mask channels control tint and emission respectively. A material's `tintSource` defaults to `'accent'` and can select `'outline'` for contrast-protected structural surfaces. Monochrome converts palette colors and instance tints by linear relative luminance. Custom albedo pixels remain under the author's control, so use neutral albedo for a fully monochrome result.
