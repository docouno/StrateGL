# Evidence for ADR 04

## Reproduce

After `make setup`, use `make up app=workbench headless=1` and append `/?spike=lod` to the origin from `make info`. Drag either panel to pan. Wheel or change **Pitch** to run the hysteretic selector. **Reset** returns to the 3 px/cell transition. With **Scrub** on, **Mix** compares two fresh cuts at 105% and 95% of the gate, holding the camera fixed. Away from a gate the cuts can coincide. Select the same summary on both sides to isolate a transition, or the same transition to isolate a summary. The panels share camera, pack and theme. Each has its own render backend.

- `make test` exercises the fixture and selector. `make test-webgl` runs `webgl/lod.spec.ts` with SwiftShader. The linked-panel test writes the six ADR captures in its Playwright output directory. They are 1281×720 CSS at DPR 1, with equal 640-pixel panels. The real DPR comparison uses a separate single panel.
- For hardware, build with `make build app=workbench`. From `apps/workbench`, run `node benchmark/lod.mjs ../../.artifacts/lod/run-1` using Node 24, desktop Google Chrome and X11. Keep the dedicated window visible on a display that fits 2560×1440 physical pixels. The script starts and closes its own browser and serves only local build assets through Playwright. `--smoke` limits the matrix to isometric Prisms blocks. A complete report has 64 unique cells. Partial files are diagnostics only.
- The experiment used the M0 renderer at `550c5af32992ae6701f9008f1954b3bf8df7f739` plus the comparison passes in this change. [Fixture and selector](../../../apps/workbench/src/lod/city.ts) SHA-256 `a3139e7a54d545c42bcb3156baa8b244b635f9e1cd43dfd2d786abf0797398dd`. Seed `0x10c17`, 74,772 leaves, 458 containers. Two adjacent 200×200 districts subdivide into 99, 48 and 23 cell sides with two- or three-cell streets, followed by leaves. A row of 48 tiny siblings and 240 rank-size siblings with width `max(6, round(96 × rank^-0.56))` share the root level.
- Hardware build SHA-256 `bbe7a0a557376182fdc0a3df2430f642f18f2bcd08d257be2ccc1d539a7a6756` via [buildDigest](../../../apps/workbench/benchmark/driver.ts). Chrome 155.0.8059.84, ANGLE OpenGL 4.5 on GeForce RTX 3070, NVIDIA 615.78.08, i7-14700K, Linux, primary 3440×1440 at 143.91 Hz. Fullscreen browser 1720×720 CSS at DPR 2, canvas 1280×720 CSS, drawing buffer 2560×1440. This is a separate GPU experiment from the operator-confirmed Workbench engine benchmark.

## Hardware matrix

[Driver](../../../apps/workbench/benchmark/lod.mjs) and [raw milliseconds](timings.json). Isometric uses dark, plan uses light. Theme is paired with projection, so cross-projection differences cannot isolate a theme effect. Within a row the inputs and camera path are identical. For frame i use s = sin(iπ/60), pitch × (1 + 0.02s), centre (202 + 5s, 110), incoming weight 0.5 + 0.48s. Rotate method order between rows. Swap chooses the incoming endpoint at half weight. The 0.345 run stresses small damage at the root gate, the 3 run the simultaneous change across both districts.

Each cell warms for 24 frames, then records 120 successive submissions. The first interval starts at the last warm submission. `EXT_disjoint_timer_query_webgl2` spans the draw including the resolve. Read results after submission and reject disjoint, missing or invalid samples. Submission intervals also include selection, scheduling and query overhead. Neither measures display latency. No shader compilation, cold uploads, text, networking or worker work is timed. One sweep cannot resolve small differences between methods.

**GPU p95 / submission interval p95, ms**. Each statistic is sorted sample 114 of 120. Rows is the maximum sum of both endpoint costs, including duplicate unchanged neighbours, even for single-pass alternatives. Area is mean clipped bounding-box area as a fraction of the canvas. No expansions were deferred in this sweep.

| View | Pack | Format | Pitch | Rows | Area | Bbox | Full | Bayer | Swap |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| isometric | prisms | blocks | 0.345 | 10976 | 0.02 | 0.839 / 8.2 | 0.238 / 7.9 | 0.254 / 7.8 | 0.627 / 7.8 |
| isometric | prisms | blocks | 3 | 87569 | 1 | 2.267 / 8.4 | 2.661 / 7.9 | 2.088 / 8.0 | 1.069 / 8.6 |
| isometric | prisms | tile | 0.345 | 1226 | 0.02 | 0.440 / 7.8 | 0.418 / 7.9 | 0.205 / 7.9 | 0.218 / 7.7 |
| isometric | prisms | tile | 3 | 73437 | 1 | 1.925 / 7.7 | 1.657 / 7.5 | 1.075 / 7.8 | 1.977 / 7.9 |
| isometric | roofs | blocks | 0.345 | 10976 | 0.02 | 0.989 / 8.1 | 0.402 / 8.0 | 0.318 / 8.0 | 0.431 / 7.7 |
| isometric | roofs | blocks | 3 | 87569 | 1 | 1.756 / 8.2 | 2.756 / 8.0 | 1.872 / 8.4 | 0.918 / 8.2 |
| isometric | roofs | tile | 0.345 | 1226 | 0.02 | 0.318 / 7.8 | 0.542 / 7.9 | 0.155 / 7.8 | 0.233 / 7.8 |
| isometric | roofs | tile | 3 | 73437 | 1 | 2.681 / 8.5 | 2.087 / 8.3 | 1.023 / 8.4 | 2.755 / 8.2 |
| plan | prisms | blocks | 0.345 | 10976 | 0.011 | 0.266 / 8.2 | 1.538 / 7.9 | 0.232 / 7.9 | 0.251 / 7.9 |
| plan | prisms | blocks | 3 | 85811 | 0.793 | 0.739 / 8.0 | 0.705 / 8.2 | 0.668 / 8.1 | 0.530 / 8.3 |
| plan | prisms | tile | 0.345 | 1226 | 0.011 | 0.863 / 7.9 | 0.629 / 7.7 | 0.350 / 7.8 | 0.459 / 7.8 |
| plan | prisms | tile | 3 | 72979 | 0.793 | 0.892 / 8.1 | 0.629 / 8.2 | 1.247 / 8.2 | 0.657 / 8.2 |
| plan | roofs | blocks | 0.345 | 10976 | 0.011 | 0.454 / 7.8 | 0.506 / 7.8 | 0.322 / 7.8 | 0.345 / 7.9 |
| plan | roofs | blocks | 3 | 85811 | 0.793 | 1.554 / 8.2 | 1.121 / 8.8 | 1.345 / 8.1 | 0.508 / 7.9 |
| plan | roofs | tile | 0.345 | 1226 | 0.011 | 1.256 / 8.0 | 0.597 / 7.9 | 0.323 / 7.7 | 0.341 / 8.0 |
| plan | roofs | tile | 3 | 72979 | 0.793 | 1.359 / 8.4 | 0.616 / 8.0 | 1.938 / 8.5 | 1.167 / 8.1 |

## Size and budget probes

At the same centre and CSS viewport, put the 23-cell districts on their expansion boundary. Each row changes both pitch and gate to ask what becomes visible if we promote those districts earlier or later. New expansions leave at least 2% of each finite cap for visibility changes. These are counts from a fresh cut, independent of GPU timing.

| Pitch | Gate (CSS px) | Iso blocks required | Plan blocks required | Deferred at 64k (iso / plan) | Deferred at 48k (iso / plan) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | 46 | 65,712 | 64,248 | 11 / 6 | 65 / 60 |
| 3 | 69 | 61,448 | 61,443 | 0 / 0 | 50 / 50 |
| 4 | 92 | 47,369 | 43,770 | 0 / 0 | 1 / 0 |

At 2 px the visible neighbourhood costs more while a single roof still spans only a few samples. At 4 px the footprint leaves more headroom but holds back the individual buildings longer. Three is the earliest of these three gates to cover both neighbours with the proposed ceiling. This is a workload choice, not a perceptual optimum.

Run from `apps/workbench` after building the library to reproduce the counts.

```js
// node --input-type=module on stdin
import { createViewportCamera } from 'strategl';
import { city, frontier } from './src/lod/city.ts';

const { roots } = city();
for (const mode of ['isometric', 'plan']) {
  for (const pitch of [2, 3, 4]) {
    const view = createViewportCamera({
      widthCss: 1280, heightCss: 720, centerU: 202, centerV: 110,
      mode, zoom: mode === 'plan' ? pitch : 2 * pitch / Math.sqrt(1.25)
    });
    for (const cap of [Infinity, 64000, 48000]) {
      const cut = frontier(roots, view, 'blocks', new Set(), cap, pitch * 23);
      console.log(mode, pitch, cap, cut.instances, cut.deferred);
    }
  }
}
```

## Correctness and corrections

- The [selector tests](../../../apps/workbench/src/lod/city.test.ts) check enclosure, independent sibling expansion, culling, budget priority and repeated crossings. Integer subdivision replaced a fractional split that allowed edge buildings to overhang the declared bounds. The first run on that invalid fixture is excluded.
- Oscillation exposed two distinct problems. Multiplication rounded an exact 85% boundary down. Comparing with a small relative tolerance fixes the equality case. Projecting then subtracting the screen centre changed the order of tied candidates under pressure. Ranking the projected centre deltas before zoom removes that dependency. The 48k stress case checks the full open set while alternating 2.99 and 3.01 in both formats and projections.
- A separate 1440×900 plan case at (202, 150) exposed budget flicker. A shelf entering the frustum consumes 554 rows. Alternating the same two pitches toggled two fully visible districts, with 182 and 180 open. Holding 2% of the 64k cap for retention (1,280 rows) keeps the same 177 open IDs for 20 alternations, while row counts move between 62,595 and 63,149. This margin covers the measured change. At (202, 120), five entering candidates used to evict a fully visible district even with the reserve. Processing retained subtrees first keeps all 177 original districts open. One newly visible district can expand, four stay summarized. A fixed margin alone failed when two edges moved together.
- At 1600×1200 plan, (220, 152) and pitches 4.07 ↔ 4.05, 1,330 new rows exceeded the 1,280 reserve. A fully visible sibling toggled every frame. At 1280×720, (202, 90), 3.01 ↔ 2.99 and 48k, 1,205 rows exceeded 960. The selector now charges hidden summaries in a narrow strip at every exposed hierarchy level before admitting new detail. Both tests retain the full set of open IDs over 20 alternations. Submitted costs alternate between 62,598 and 63,928 in the first case, 46,791 and 47,996 in the second. The strip covers a small zoom-out around the centre. Large zoom steps, pans beyond the strip and a root set over budget remain outside the stability guarantee.
- [SwiftShader tests](../../../apps/workbench/webgl/lod.spec.ts) change the browser DPR between 1 and 2 at fixed 640×360 CSS. They compare open IDs and submitted chunks at five pitches. Both large siblings open and the tiny neighbour remains a single batch. At 0.5 px/cell the test intercepts the instanced volume draws and checks counts and sizes against the entire visible frontier. A separate 32×16 sample region on transparent black pairs red and blue foregrounds with a hidden green sentinel aligned to the viewing ray. In both projections and both target formats, the midpoint has zero green and alpha 255 throughout. The composite has equal red and blue channels within one code value. Bayer selects exactly 256 pixels per endpoint.
- An early comparison found a few changed pixels outside the damage box. Sharing the depth reference and scale eliminated them. The regression compares **every RGBA byte** of full and bounded draws at the root gate, including terrain outside the clipped region. Captures inspect normal presentation separately from framebuffer reads.
