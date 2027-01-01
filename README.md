# StrateGL

StrateGL is a TypeScript library for visualizing spatial graphs. This repository contains the library and its browser workbench.

- [`packages/strategl`](packages/strategl) is the `strategl` ESM package. All entry points are safe to import in Node. Use [`strategl/start`](docs/engine.md#load-the-engine-on-demand) to start WebGL while loading the engine. `strategl` exposes a browser engine with the Prisms theme, a WorldPack compiler, a WebGL 2 renderer, CPU picking, and accessible navigation. `strategl/layout` lays out nested graphs, routes individual edges, packs scenes and builds spatial indexes, and `strategl/worker` runs the [progressive layout worker](docs/worker.md) with automatic main-thread fallback.
- [`apps/workbench`](apps/workbench) is a full-screen visual workbench for exploring Prisms scenes, inspecting the specimen catalog, and measuring the public engine.

To [open an in-memory graph progressively](docs/engine.md#opening-an-in-memory-graph), pass `graph` and an instance budget to `mount`. Try `/?scene=progressive-mixed` or `/?scene=progressive-100k&mode=plan` in Workbench.

For a hierarchy without coordinates, start with [nested graph layout](docs/graph-layout.md) and the [Node example](packages/strategl/examples/nested-graph.mjs). Open `/?scene=nested-graph&mode=plan` in Workbench to try it. Compare [three placement modes](docs/workbench.md#placement-modes) on one graph at `/?scene=placement-modes&placement=docked&mode=plan&drawer=controls`.

[Move, swap and restore nodes](docs/engine.md#move-swap-and-restore-nodes) at `/?scene=placement&mode=plan&drawer=controls`. Drag A over B and wait for both arrows before releasing, or use **Choose destination** to move A to a free slot. Use **Apply update** to [change the data](docs/workbench.md#update-harbor), then reopen the example. **Undo** restores the previous positions if they are still available.

To [review a DRAKON algorithm](docs/drakon.md), open `/?scene=drakon&mode=plan&drawer=controls`. Choose **Late** and switch from **Before** to **Guarded** to see how a cancellation check keeps the newer map visible. **Retry** shows two visits to the same request.

To [edit a Mermaid flowchart](docs/workbench.md#edit-a-mermaid-flowchart), open `/?scene=mermaid-flowchart&mode=plan&drawer=controls`. Insert a step on one branch, choose **Apply** and trace both outcomes. The [example adapter](docs/plan-diagrams.md#build-a-sheet-from-mermaid-text) lives in Workbench.

For a small diagram with explicit paths, try `/?scene=routed-plan&mode=plan&drawer=controls`. Read the fork, trace **Yes** and **No**, then select **Apply** and switch to revision B. The [plan diagram guide](docs/plan-diagrams.md) and [Node example](packages/strategl/examples/plan-diagram.mjs) show how to size the steps and supply a route.

Trace an edge through [shared corridors](docs/graph-layout.md#route-one-edge) at `/?scene=shared-corridors&drawer=controls`. Switch between A and B to follow the same exit to different entrances. See the [measurements](docs/edge-routing-measurements.md) for path lengths and query costs.

Open `/?scene=overlay-regions&mode=plan&drawer=controls` and turn on **Show question** to [reveal overlay targets across map regions](docs/workbench.md#overlay-regions). Compare a small target set against a 48-target group, open collapsed regions from their count badges, switch editions and reload, and compare LRU eviction against partial and full access revocation.

To load regions as you navigate, try `/?scene=precomputed&mode=plan&drawer=controls`, enter `n1` in **Map ID** and choose **List edges**. Choose **Next page**, select `e14` and follow it with **Go to n14**. Toggle **Labels** to compare the same view. The host can publish titles and names with the map so they arrive as each region loads. The [precomputed map guide](docs/precomputed-maps.md) covers building a host index, opening from one packet, tracing a link to an unloaded region, returning to an ID after eviction and revoking access. Run `make exec package=strategl command='node examples/precomputed.mjs'` after building to open and query individual parts.

Try [adaptive detail](docs/spatial-summaries.md) with `/?scene=lod-regions&mode=plan&motion=allow`. Zoom in, reverse partway, then move focus between the [two neighboring regions](docs/workbench.md#selectable-spatial-summaries). The focused region gets detail while the other stays on the map. Use `scene=lod-flat-100k` for a single large leaf.

Try [map labels](docs/engine.md#map-labels) with `/?scene=labels-sparse&mode=plan`. Switch to isometric view to see Bay Springs move above the tower. Open `/?scene=labels-dense&mode=plan&names=multilingual` for Cyrillic, CJK, joined emoji and bidirectional text. Compare the same camera with **Labels** on and off in Controls. The [map font guide](docs/map-font.md) explains which scripts need fonts on the host.

Use the [engine runtime guide](docs/engine.md) to mount a graph, navigate, and render live specimen previews. See [World packs and Assembly](docs/world-packs.md) to render Prisms and author a pack. See [Render backend](docs/render-backend.md) for a first frame, retained resources, and context recovery. See [Viewport camera and frame loop](docs/viewport.md) for a browser example, projection units and input handling. See [Spatial snapshots](docs/spatial-snapshots.md) for chunk ownership, the column format and a runnable Node example.

See [Picking and focus](docs/picking-and-focus.md) to query visible chunks, resolve pointer hits, manage interaction state and add keyboard focus.

The M1 studies cover [recursive packing and routing](docs/adr/003-recursive-packing.md) and [spatial summaries and LOD transitions](docs/adr/004-spatial-summaries.md). Open `/?spike=lod` in Workbench for the side-by-side comparison.

## Develop

Use Linux (x86-64 or ARM64) with a POSIX shell, GNU coreutils, `awk`, and `grep`. Install Git, GNU Make, `curl`, and system CA certificates. Use a local Docker Engine with Docker Compose 5.0 or later.

The initial setup downloads the pinned tools, container images, and dependencies. See [Devkit 0.6.0](https://github.com/docouno/devkit/releases/tag/v0.6.0).

```sh
make setup
make doctor
make check test build package
```

The combined command shares one library build across the four targets. During development, run `make check test build` or any of those targets individually. Packaging requires a clean Git checkout. Run `make package package=strategl` for packaging alone. The npm tarball and validation receipt go to `packages/strategl/release/`. See the [Devkit project guide](.devkit/runtime/GUIDE.md) for additional commands and the dependency workflow.

## Browser verification

After `make setup`, run `make test-webgl` for the full browser suite. It builds the Workbench and library, then runs engine tests, visual regressions and the 10k benchmark against the production build in pinned Chromium with SwiftShader. The first run pulls a separate Playwright image. Results are stored under `.artifacts/webgl/`.

Pull requests targeting `main` and pushes to `main` run the workspace commands above in `quality` alongside three independent browser jobs. To reproduce a browser failure, run `make test-webgl group=engine`, `make test-webgl group=workbench` or `make test-webgl group=benchmark`. See the [Workbench guide](docs/workbench.md#verify-the-build) for test selection and snapshot updates. The required `verify` check needs all four jobs to pass. For a transient failure, rerun the failed jobs in GitHub Actions to repeat the affected checks and `verify`.

Use `make test-opening` to [interact before placement finishes](docs/opening-matrix.md), `make opening-routes` to [compare route quality](docs/opening-study.md), and `make benchmark-opening` for [cold opening diagnostics](docs/opening-benchmark.md). Run `make verify-m1` for the [full M1 checks](docs/m1.md). After the build, run [`make measure-m1`](docs/m1.md#measure-a-device) in the background on a desktop or laptop. An optional visible run verifies the device. The [RTX 3070 reference comparison](docs/m1.md#reference-workstation) uses a separate verdict.

Run `make test-transfer` to [measure overview and branch transfers](docs/spatial-summaries.md#worker-probe) and exercise CPU picking in Chromium.

Use these commands for [opening](apps/workbench/benchmark/README.md#opening-precomputed-maps), [repeated navigation](apps/workbench/benchmark/README.md#navigating-precomputed-maps) and [edge access](docs/precomputed-edge-measurements.md) on large maps. The full runs process inputs sequentially and need several GiB of RAM and temporary disk space.

```sh
make test-webgl WEBGL_OPTIONS='runtime-pyramid runtime-navigation workbench-precomputed workbench-map-edges workbench-map-labels'
make benchmark-pyramid pyramid_cases=balanced:36
make benchmark-pyramid
make benchmark-navigation
make benchmark-edges
make benchmark-detail
```

## Open the workbench

```sh
make up app=workbench headless=1
make info
```

Open the loopback URL reported by `make info`. The initial overview shows Prisms 10k. Open **Assets** to compare specimens or **Controls** to switch scenes and run the benchmark. The Vite development server reads the library directly from its workspace source so edits appear as you work.

Run `make down` to stop the server. Use `make down cleanup=1` to also release the checkout's port lease.

## License

The code is licensed under [MIT](LICENSE). The embedded [Noto Sans font data](docs/map-font.md) is licensed under the [SIL Open Font License 1.1](packages/strategl/src/labels/OFL.txt).
