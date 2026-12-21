# Graph opening

Run `make setup`, then `make benchmark-opening` for the offline Chromium diagnostic. The command builds the package, generates the [packing fixtures](opening-study.md) and runs the published ESM entry point in a fresh page per opening. The command prints a new directory under `.artifacts/25/` (override with `OPENING_DIR=...`). Keep its `report.json` and compressed Chromium traces together. The report updates after each case.

For a short diagnostic, select cases by regular expression.

```sh
OPENING_CASES='^balanced-50000/isometric/main$' make benchmark-opening
```

## Target hardware

Use [device measurements](m1.md#measure-a-device) for background diagnostics or a visible profile on an integrated or discrete GPU. The reference run below is specific to M1.

Follow the [Chromium and display instructions](../apps/workbench/benchmark/README.md#prepare-the-display-and-chromium) on the [M1 reference workstation](m1.md). Use a dedicated Chromium profile. Record the [operator profile](../apps/workbench/benchmark/README.md#record-the-operator-profile) in `.artifacts/25/operator.json` after confirming the active NVIDIA GeForce RTX 3070. Confirm the exact unmasked renderer, display mode, refresh rate and hardware acceleration. Keep the whole measurement window visible and focused. The driver asks for display confirmation after the series.

```sh
make benchmark-opening cdp=http://127.0.0.1:9222 profile=.artifacts/25/operator.json
```

The hardware command runs 32 cases. The 24 progressive openings each combine one of `flat`, `balanced` and `zipf`, 50,000 or 100,000 nodes, `plan` or `isometric`, and the default module Worker or automatic fallback with Worker unavailable from startup. Every case uses seed 9, three weighted edges per node, dark Prisms, reduced motion, initial fit, 1280 × 720 CSS pixels and DPR 2. A fixed limit of 200,000 instances leaves room for complete ground, coverage runs and the promoted object across the matrix. Each frame reports actual submissions. This experiment targets opening latency. The [movement benchmark](m1.md#motion) has its own workload and limits.

The eight 10k cases use the balanced graph and default Worker in both projections. Each view has one cold mount and three warm installations. Each warm trial first opens a separate edition on the same engine, waits for the exact peak row, revokes the warmup and verifies the old target is gone. Timing starts just before `setGraph`. Cold trials and the larger inputs start just before `mount`. The separate memory replay covers cold openings.

- `pass` requires all hardware, correctness and evidence checks, each progressive opening **under 250 ms**, each warm opening **under 150 ms** and each 10k cold opening **under 300 ms** (target under 250 ms). Only a hardware pass exits successfully in CDP mode.
- `fail` records a missed timing threshold on verified hardware.
- `invalid` records a broken run, such as a transport mismatch, missing pick, resize or incomplete buffer accounting.
- `unverified` records a software or unconfirmed environment or inadequate trace evidence. Offline diagnostics exit successfully when unverified. The nested `time.presentation.status` compares the raw interval to the numeric threshold only. Read the enclosing cell and report statuses for hardware qualification.

## Reading the timeline

Each cold run starts in an empty context with a single WebGL surface. The host imports the public module, receives the raw graph and checks its SHA-256 before measuring. Fixture generation time appears in `fixture.generateMs`. The host process obtains the expected peak ID independently from envelope and ID order because these fixtures use one growth stage. The engine receives no derived geometry, indices, initial snapshot, prepared Worker or warmed WebGL context.

1. `open/start` marks the handoff immediately before `mount` or the warm installation. The duration includes Worker startup and module delivery, input conversion, computation, transport, validation, index binding, shader compilation, uploads, drawing and presentation. No stage duration is subtracted.
2. Each `open/frame/<frameId>` records a successful draw with active targets. The page checks the projected corners, canvas dimensions, CSS visibility and opacity. Both probe points must hit the canvas in the document. Two synchronous pointer moves check the ground and promoted object through controlled hover without accepting highlight changes. A real browser click checks selection after timing stops.
3. The trace reader matches the frame mark to its renderer thread, animation callback, document frame, WebGL mailbox and main compositor task. It joins the full 64-bit main frame ID to its first draw because a delayed submission may span several display intervals. It checks the layer tree, source and sequence of the scheduled and submitted frames, complete presentation reports, the animation ID in `AnimationFrame::Presentation` and matching `Display::FrameDisplayed` feedback. Missing or ambiguous evidence yields `unverified`.
4. Trace events and marks use the same monotonic microsecond clock. `time.presentation.intervals` records half-open intervals for each frame. Confirmed picking starts at its frame mark and ends at the start of the next draw's `FireAnimationFrame` callback. The next display ends the visibility interval. Losing visibility, focus or the context invalidates the run. The first nonempty overlap with verified coverage and hits determines `t1`.

The engine can switch targets inside a callback before it emits the next frame mark. If the first possible display falls in that gap, the timing is `unverified`. For example, take marks at 220 and 235 ms and displays at 240 and 257 ms. Only the second frame qualifies, giving 257 ms. If the second callback starts at 235 ms and its mark arrives at 242 ms, the first display at 240 ms is ambiguous.

## Checking frame coverage

The host selects a [reference profile](../apps/workbench/benchmark/open-coverage.ts) by graph, SHA-256 and projection before opening. It keeps these values out of the measured page. After the run it checks the root and peak bounds and the exact submitted and visible instance counts and detail level of every draw. The overview exposes one promoted object. A ready frame can expose more regions at the same camera and must provide the peak's final row address. A run can start directly with a ready frame.

The host also checks the container and primary fragment at `(root.maxU - 0.25, root.maxV - 0.25, 0)`. During overview only the root `c0` owns ground. For ready frames, find the deepest primary covering this point in the independent Node result `layoutGraph(input).scene.fragments`. In both Zipf fixtures the [only child shares the root bounds](graph-layout.md#input-and-ownership), so the probe must hit `c1` and `p:c1` in ready. Flat and balanced fixtures still require `c0` and `p:c0`. These expectations hold in both projections.

The [functional matrix](opening-matrix.md) verifies the submitted overview against final placements. When geometry or batching changes, regenerate the profiles with `make test-opening` and the Node ground check above. Check that all launch paths agree for each input hash and projection. Use the root bounds and winner from `expected.root` and the fields `overviewRows`, `readyRows`, `readyVisible` and `readyDetail` at the original fit without highlights. A timing run cannot supply its own reference values.

The report includes the source commit, tree, dirty flag, browser version, renderer and a [build digest](../apps/workbench/benchmark/README.md#run-and-interpret-the-report) over the package's ESM filenames and bytes. Page state times and long tasks use page-relative milliseconds. Each case keeps the raw timing trace, with a short collection tail after completion to receive compositor feedback.

## Separate cost and recovery replays

- `memory.transfers` measures actual `postMessage` calls at the sender for input, overview and completion. `useful` sums distinct view lengths. `backing` counts backing stores once per message. `dataBytes` covers the graph or delivery and `index` isolates index storage. `copied` covers any non-transferred buffers copied by structured clone. The transfer list records actual transferred bytes, buffer count and detachment count. Object counts and string value lengths in UTF-16 code units describe structured-clone overhead separately. Fallback has zero cross-thread transfers.
- `memory.peakRss` reports process high-water marks from Chromium's background memory dump after disposal. The page renderer has `page: true`. Browser and GPU processes may outlive individual contexts. `memory.samples` records the page's JS heap and backing storage via CDP every 50 ms plus collection overhead, including preparation, coexistence of overview and detail, and disposal. Sampling can miss transient peaks and excludes other isolates. The host retains its graph. Instrumentation also consumes memory.
- `memory.afterDispose` records live and peak logical WebGL storage using the [allocation tracker](../apps/workbench/benchmark/README.md#local-detail-transitions), including three bytes per depth pixel. Physical VRAM and allocator overhead are unknown. The process, heap, backing-store and logical GL peaks have different scopes and times. Do not add them.
- `diagnostics` includes separate probes for a throwing factory, the one-second startup timeout and a lost Worker after transfer. The host checks the order, installation, execution path, reason and timestamps in `page.states`. A throwing factory starts on the main thread with `Layout worker unavailable`. Recovery requires a Worker loss after transfer and a fresh host installation using a Worker.

The timeout probe requires a Worker loading event followed by main-thread loading on the same installation with `Layout worker startup timed out`. At least one second must elapse from `page.t0` to fallback, allowing one 0.1 ms tick of Chromium clock precision. The engine starts the timer before registering listeners and reporting Worker loading, so that event can arrive late. Failure to create the silent Worker invalidates the probe. The timeout remains in its diagnostic duration and never extends the threshold.
