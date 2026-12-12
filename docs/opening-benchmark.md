# Cold graph opening

Run `make setup`, then `make benchmark-opening` for the offline Chromium diagnostic. The command builds the package, generates the [packing fixtures](opening-study.md) and runs the published ESM entry point in a fresh page per opening. The command prints a new directory under `.artifacts/25/`. Keep its `report.json` and compressed Chromium traces together. The report updates after each case.

For a short diagnostic, select cases by regular expression.

```sh
OPENING_CASES='^balanced-50000/isometric/main$' make benchmark-opening
```

## Target hardware

Follow the [Chromium and display instructions](../apps/workbench/benchmark/README.md#prepare-the-display-and-chromium) on the target laptop. Use an empty, dedicated Chromium profile. Record the [operator profile](../apps/workbench/benchmark/README.md#record-the-operator-profile) in `.artifacts/25/operator.json` and add `"integratedLaptopConfirmed": true` only after checking that the active adapter is the laptop's integrated GPU. Confirm the exact unmasked renderer, display mode, refresh rate and hardware acceleration. Keep the whole measurement window visible and focused. The driver asks for display confirmation after the series.

```sh
make benchmark-opening cdp=http://127.0.0.1:9222 profile=.artifacts/25/operator.json
```

The hardware command always runs all 24 cases. Each combines one of `flat`, `balanced` and `zipf`, 50,000 or 100,000 nodes, `plan` or `isometric`, and the default module Worker or automatic fallback with Worker unavailable from startup. Every case uses seed 9, three weighted edges per node, dark Prisms, reduced motion, initial fit, 1280 × 720 CSS pixels and DPR 2. A fixed limit of 200,000 instances leaves room for complete ground, coverage runs and the promoted object across the matrix. Each frame reports actual submissions. This experiment targets opening latency. The [movement benchmark](workbench.md#measure-performance) has its own workload and limits.

- `pass` requires all hardware, correctness and evidence checks and **strictly less than 250 ms** for every opening. Only a hardware pass exits successfully in CDP mode.
- `fail` records a missed timing threshold on verified hardware.
- `invalid` records a broken run, such as a transport mismatch, missing pick, resize or incomplete buffer accounting.
- `unverified` records a software or unconfirmed environment or inadequate trace evidence. Offline diagnostics exit successfully when unverified. The nested `time.presentation.status` compares the raw interval to the numeric threshold only. Read the enclosing cell and report statuses for hardware qualification.

## Reading the timeline

Each time run starts in an empty context with a single WebGL surface. The host imports the public module, receives the raw graph and checks its SHA-256 before measuring. Fixture generation time appears in `fixture.generateMs`. The host process obtains the expected peak ID independently from envelope and ID order because these fixtures use one growth stage. The engine receives no derived geometry, indices, initial snapshot, prepared Worker or warmed WebGL context.

1. `open/start` marks the handoff immediately before `mount`. The duration includes Worker startup and module delivery, input conversion, computation, transport, validation, index binding, shader compilation, uploads, drawing and presentation. No stage duration is subtracted.
2. Each `open/frame/<frameId>` records a successful draw with active targets. The page checks the projected corners, instance counts, drawing surface, root hit and promoted-object hit at that camera. Two synchronous pointer moves exercise CPU picking through controlled hover without accepting highlight changes. A real browser click checks selection after timing stops. The [functional matrix](opening-matrix.md) checks coverage against the complete placements separately.
3. The trace reader matches the frame mark to its renderer thread, animation callback, document frame, WebGL mailbox and main compositor task. It joins the full 64-bit main frame ID to its first draw because a delayed submission may span several display intervals. It checks the layer tree, source and sequence of the scheduled and submitted frames, complete presentation reports, the animation ID in `AnimationFrame::Presentation` and matching `Display::FrameDisplayed` feedback. Missing or ambiguous evidence yields `unverified`.
4. Trace events and marks use the same monotonic microsecond clock. `time.presentation.intervals` records half-open target and visibility intervals for each frame of the installation. A new frame ends the previous target interval even if it kept the same peak. The next display ends the previous visibility interval. Losing visibility, focus or the context invalidates the run. The first nonempty overlap with proven hits determines `t1`. For activations at 220 and 235 ms with displays at 240 and 257 ms, the result is 257 ms. The first display has already lost its targets.

The report includes the source commit, tree, dirty flag, browser version, renderer and a [build digest](../apps/workbench/benchmark/README.md#run-and-interpret-the-report) over the package's ESM filenames and bytes. Page state times and long tasks use page-relative milliseconds. Each case keeps the raw timing trace, with a short collection tail after completion to receive compositor feedback.

## Separate cost and recovery replays

- `memory.transfers` measures actual `postMessage` calls at the sender for input, overview and completion. `useful` sums distinct view lengths. `backing` counts backing stores once per message. `dataBytes` covers the graph or delivery and `index` isolates index storage. `copied` covers additional buffers such as the declarative material tiles. The transfer list records actual transferred bytes, buffer count and detachment count. Object counts and string value lengths in UTF-16 code units describe structured-clone overhead separately. Fallback has zero cross-thread transfers.
- `memory.peakRss` reports process high-water marks from Chromium's background memory dump after disposal. The page renderer has `page: true`. Browser and GPU processes may outlive individual contexts. `memory.samples` records the page's JS heap and backing storage via CDP every 50 ms plus collection overhead, including preparation, coexistence of overview and detail, and disposal. Sampling can miss transient peaks and excludes other isolates. The host retains its graph. Instrumentation also consumes memory.
- `memory.afterDispose` records live and peak logical WebGL storage using the [allocation tracker](../apps/workbench/benchmark/README.md#local-detail-transitions), including three bytes per depth pixel. Physical VRAM and allocator overhead are unknown. The process, heap, backing-store and logical GL peaks have different scopes and times. Do not add them.
- `diagnostics` includes separate probes for a throwing factory, the one-second startup timeout and a lost Worker after transfer. Recovery requires a fresh host installation. The timeout remains in its diagnostic duration and never extends the threshold.
