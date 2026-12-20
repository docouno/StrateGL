# Hardware benchmark

Run `make setup` on the machine you want to measure. The original Controls benchmark and [device measurements](../../../docs/m1.md#measure-a-device) accept desktop and laptop GPUs. The M1 reference comparison requires an active NVIDIA GeForce RTX 3070. A passing result applies to the recorded machine and display settings. Use the same setup for before-and-after comparisons.

The Make target builds the Workbench and runs the Playwright client in the pinned container. The visible Chromium window uses the host GPU. Linux Docker host networking provides access to Chromium's loopback debugging port.

## Prepare the display and Chromium

For the reference run use a display mode that fits 2560 × 1440 physical pixels and set Chromium to DPR 2. Device measurements can also use 1280 × 720 physical pixels at DPR 1. Keep display synchronization enabled, choose a fixed display mode and refresh rate, and keep power settings stable. Start a dedicated Chromium with an empty profile on a free loopback port. Run this command in a separate terminal at the repository root, substituting the name of the installed Chromium executable as needed.

```sh
run_dir=".artifacts/8-visual-workbench-and-benchmarks"
mkdir -p "$run_dir"
profile_dir=$(mktemp -d "$PWD/$run_dir/chromium.XXXXXXXX")
chromium --user-data-dir="$profile_dir" \
  --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 \
  --no-first-run --no-default-browser-check about:blank
```

Open `chrome://gpu` in this dedicated instance. Check WebGL hardware acceleration and identify the active adapter, especially on laptops with switchable graphics. Record the exact unmasked WebGL renderer expected from that adapter, including any ANGLE wrapper. If needed, a diagnostic run on the verified adapter supplies the string in `environment.renderer`.

## Record the operator profile

Create `.artifacts/8-visual-workbench-and-benchmarks/operator.json` before the run. Replace the example text and refresh rate with this machine's details. Record the GPU that actually renders the scene. A diagnostic profile can set `refreshHz` to `null` when the display has no known refresh rate. Keep `hardwareAccelerationConfirmed` false until the browser's hardware acceleration and active adapter are confirmed.

```json
{
  "machine": "Machine model or workstation identifier",
  "cpu": "CPU model",
  "gpu": "Active GPU model",
  "hardwareAccelerationConfirmed": false,
  "expectedRenderer": "Exact renderer string",
  "displayMode": "2560 x 1600 at 200% scale",
  "refreshHz": 120
}
```

## Run and interpret the report

```sh
make benchmark-workbench cdp=http://127.0.0.1:9222 \
  profile=.artifacts/8-visual-workbench-and-benchmarks/operator.json
```

Keep the measurement window in the foreground until it closes. The command creates an isolated browser context, opens the production build in a fully visible 1280 × 720 CSS frame and asks the compositor to place the dedicated window in fullscreen. If the desktop keeps Chromium’s toolbar visible, press F11 in the measurement window. An interactive run waits up to two minutes for the viewport to fit. The driver checks the reported screen size, actual canvas, WebGL drawing buffer and DPR before clicking **Run benchmark**. If the display cannot fit the workload, the command reports the observed size and exits before measuring. **Cancel benchmark** ends the run and preserves completed samples. If the hardware and measurements qualify for evaluation, the CLI asks whether the entire Workbench frame stayed visible on the display in the recorded physical mode and refresh rate throughout the measurement. Answer `yes` or `no` in the terminal after observing the run. A clipped or obscured frame, a changed display mode or a changed refresh rate invalidates the run. Only an affirmative answer records `entireFrameConfirmed: true`. EOF, an unattended run, or no answer within two minutes leaves the report unverified. A software diagnostic finishes without a prompt. If the browser never finishes, the CLI requests cancellation at 90 minutes and collects the partial report when the tab responds. Each invocation writes a fresh `report.json` in the printed directory under `.artifacts/8-visual-workbench-and-benchmarks/benchmark/`.

- `pass` requires hardware acceleration on the recorded GPU, a matching unmasked renderer, DPR 2, a 1280 × 720 CSS viewport, a 2560 × 1440 drawing buffer, post-run display confirmation and all numeric gates. Only `pass` exits with status zero.
- `fail` identifies measured thresholds missed on qualified hardware. All three fresh 10k warm initializations must take less than 150 ms. Each of five 120-command trajectories must independently reach a nearest-rank p95 of at most 16.6 ms on the raw submission intervals.
- `unverified` preserves diagnostic measurements from a different or unconfirmed environment. `invalid` records interrupted runs, runtime faults and missing samples.

The report records the source commit and worktree state. `operator.buildSha` identifies the bytes served to Chromium, including local edits. It is the SHA-256 of each sorted asset path (including the leading slash), a NUL byte, its lowercase SHA-256 hex digest and a newline, concatenated for all served files. It also includes the browser and OS, display settings, GPU observations and operator confirmation alongside the same measurements available from the UI download. Warm initialization covers fresh layout, packing, scene installation, fitting and submission of the first frame after shader warmup. Each trajectory records post-submission intervals, runtime frame intervals and CPU preparation times. These CPU-clock measurements include browser scheduling. GPU completion timestamps require a different measurement.

## Local detail transitions

Run `make benchmark-detail` for a separate diagnostic on headless Chromium and SwiftShader at 640 × 360 CSS pixels and DPR 1. The target prints a fresh path to `report.json`. Set `detail_dpr=2` to change the backing size. Use `detail_width=1280` for a 1280 × 720 CSS viewport. Large drawing buffers on software renderers can skip a whole transition between frames. Report each size separately.

The runner sends wheel and keyboard events to Prisms in both projections. Each trial warms the scene with reduced motion, then warms the requested setting. Motion-enabled trials allow up to five warmup cycles and require a mixed frame before taking measurements. `warmFrames` gives the number of initial frames to exclude. The recorded commands, successful frames and engine statistics cover full turns, reversals, focus changes and pans in neighboring regions, a nested zoom sequence and a separate 100k pan. The reduced-motion control repeats the commands. A mixed frame starts an interval ending on the following continuous frame, including a final single view. Both p95 values use nearest rank, one for engine frame timestamps and one for submission callbacks. Each main timing series requires at least 20 mixed intervals and a real interruption. The 100k check requires a mixed frame. The command fails if the workload cannot produce those samples.

A separate replay tracks logical WebGL buffer, texture and renderbuffer storage, charging three bytes per depth pixel for D24. It reports the simultaneous peak, the increase over the warm single view and the extra color texture. It samples Chromium's `performance.memory.usedJSHeapSize` at each successful frame with precise memory reporting enabled. The observed heap includes the page and recorder, and may miss peaks between callbacks. A null value means unavailable. These diagnostics cannot establish physical VRAM, process RSS, GPU completion times or hardware acceptance.

## Opening precomputed maps

Run `make benchmark-pyramid pyramid_cases=balanced:36` for a small end-to-end check. Run `make benchmark-pyramid` for the full diagnostic. The container uses headless Chromium and SwiftShader. A successful command means that the behavioral checks passed. Its timing remains unverified. Each invocation prints a fresh directory under `.artifacts/26/pyramid`. Expect substantial memory, temporary storage and runtime for the full host audit. The cases run sequentially.

Use a comma-separated subset to repeat specific inputs, for example `pyramid_cases=wide:10000,flat:100000`. The full matrix covers the two-district fixture (`balanced:36`), a seeded tree (`balanced:1000000`), a wide root (`wide:10000`, `wide:100000`, `wide:1000000`), a flat leaf (`flat:100000`) and high-degree controls (`star:100000` and `wide-star:1000000`). The large fixtures use a visible 32 × 32 winner with a height envelope of 64. This profile isolates the first interactive frame by setting the cache to exactly one root and its external descriptor. The host writes the limits before generation. Each root including its external descriptor and each part must fit 2,097,152 bytes and 32,768 records. Each view has a 32,000-instance budget.

For hardware acceptance, [prepare the display and Chromium](#prepare-the-display-and-chromium) on the [M1 reference workstation](../../../docs/m1.md). Save the [operator profile](#record-the-operator-profile) as `.artifacts/26/operator.json` after confirming WebGL uses the NVIDIA GeForce RTX 3070 in `chrome://gpu`. Run the complete matrix in an interactive terminal. Keep the window visible through all trials and confirm the display after the run.

```sh
make benchmark-pyramid cdp=http://127.0.0.1:9222 profile=.artifacts/26/operator.json
```

- The host builds and audits both editions in a fresh Node process for each case. See `host.json` for the geometry reference, actual part sizes, root index metadata, full write volume, audit, timing and memory. The temporary range archives are removed after the audit. Only the two bounded responses and their JSON descriptors are available to the loopback provider. File reads finish before timing.
- The browser starts in a fresh context with a blank 1280 × 720 CSS surface at DPR 2. The shell keeps module links in an inert template. After the start mark the browser activates the links, imports the client and fetches the root descriptor concurrently. The client calls `mountAsync` from `strategl/start` so WebGL setup can overlap the remaining engine import. The engine requests the packet once after accepting the descriptor. The timer includes both HTTP responses, module loading, mount, WebGL initialization, decoding, validation, index activation, drawing and presentation. A resource loaded before the mark invalidates the run. Local assets use `Cache-Control: no-store`. GPU driver caches are left untouched. Nothing is subtracted from elapsed time.
- To diagnose a slow opening, compare the initial `marksUs` entries for `modulesAndRef` (client and starter evaluated, descriptor headers available), `descriptor` (parsed), `request`, `mounted`, `received`, `backendReady` and `draw:<frameId>` with `presentation.presentedUs`. The engine can still be loading after `modulesAndRef`. Backend initialization can overlap packet delivery. Only the complete interval to presentation counts toward the limit.
- Each timed trial saves a compressed trace excerpt and screenshots of the first frame and its attribute-only replacement. The runner links the engine frame ID inside `FireAnimationFrame` to its Chromium animation ID, the corresponding `AnimationFrame::Presentation` and a complete `PipelineReporter` on the same renderer and presentation sequence. A missing or ambiguous link on either the initial opening or the replacement yields no presentation time and fails the gate. The runner captures the frame before sending a native pointer press and release at the projected peak. The hit, version and frame ID must match. After tracing stops, it checks the peak material at that exact pixel and projects the non-peak support centers from the bounded root onto the saved screenshot. Every displayed region must show the blue block material at 95% or more of its samples. This allows for occlusion by taller peaks and subpixel gaps. At DPR 1 in plan view, the runner records `unsampledBlocks` separately for projected rectangles containing no physical pixel center. The sample set is determined by geometry before pixel colors are read. The exact peak pixel can contain a filtered mix of the signal and face. The runner verifies the shared filter weight against the Prisms albedo, mask and lighting. The DPR 2 reference checks are unchanged. A separate measurement covers synchronous revocation.
- Hardware acceptance requires three independent openings strictly below 100 ms for **each** combination of the balanced and wide million-object maps and both projections. All twelve must qualify. Partial, software and unconfirmed runs cannot pass. A connected hardware command exits successfully only on a pass.
- Each memory replay records opening, the first interaction check, replacement, the second check and revocation with disposal separately in `storage.phases`. It samples renderer heap and backing storage through CDP and a dedicated child Node HTTP provider process at phase boundaries and at 10 ms intervals, skipping ticks while a previous probe is pending. Sample request and response times use the same Node clock as the phase boundaries in milliseconds. A slow response can leave gaps. Chromium trace boundaries in microseconds identify the renderer RSS dumps for that phase. Renderer high-water RSS is in bytes and may reset after a dump. Provider high-water RSS is the isolated provider process's Linux `maxRSS` in KiB and excludes the Playwright runner and retained reports.
- The isolated provider serves both original buffers and their JSON descriptors directly. Each edition transfers one descriptor and one packet. The index shares the packet. After measurement the runner opens a private copy of the same root in Node to calculate logical rows in `records`. It counts each unique object once, one input slot per object or primary, both parent buffers, ground rectangles and perimeter segments. Render anchors use the observed chunk uploads. See `host.json` for part totals and root index metadata. Logical WebGL storage tracks allocation and deletion with a fresh peak per phase. These measurements overlap and have different peak times. Do not add them or infer physical GPU memory from them.

If Chromium explicitly declines a memory snapshot, the replay waits 50 ms and repeats that request once on the same page. It records `dumpAttempts` for the phase, keeps the highest observed renderer memory use across the whole phase and requires a renderer sample after the retry. A second refusal fails the replay. The timed openings and clicks are never repeated by this logic.

## Navigating precomputed maps

Run the following after `make setup`. The first command exercises small inputs. The second runs the full matrix sequentially in pinned headless Chromium with SwiftShader. Allow several GiB of RAM and temporary storage. These instrumented runs check behavior and record timings. Hardware acceptance requires a separate run on the target device.

```sh
make benchmark-navigation navigation_cases=deep:10000,wide:10000,flat:10000
make benchmark-navigation
```

The runner opens the production [Workbench preset](../../../docs/workbench.md#precomputed-map) in both projections at 1280 × 720 CSS pixels, DPR 2, with motion enabled. It starts with seed 9, Prisms, a 2,097,152-byte and 32,768-record part limit, a 32 MiB and 1,048,576-record cache, and 32,000 instances per view. Separate trials restrict individual budgets. To repeat a subset, pass a comma-separated list through `navigation_cases`.

| Default input  | What to check                                                                                                                                                                             |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deep:1000000` | Follow six primary levels below the root and return. The balanced fixture adds two generations below the owner of n0. Only its objects are redistributed, round-robin across four leaves. |
| `wide:1000000` | Move between groups under a root with a million immediate children. The single object per leaf is also its peak. Check the exact terminal address.                                        |
| `flat:100000`  | Move between technical groups of one large leaf. A second publication reorders ordinary objects. The old terminal no longer contains the ID.                                              |

A separate Node process builds and audits the map against a local layout. It keeps an ID index and file ranges for individual packets. The client receives the opening descriptor and requests specific locations and parts. The runner compares cold, resident and post-eviction trips, separating address resolution and missing path packets from reads needed by visible neighbors. A warm trip through unchanged resident data should require no additional reads or geometry uploads.

Each invocation prints a fresh directory under `.artifacts/27-load-map-regions/`. Check `report.json` for the source revision, profile, browser and results by input and projection. For each run, compare the expected route and reads in `trips` with `metrics.counts`, `metrics.cachePeaks` and individual `metrics.phases`. See each input's `host.json` for the preparation audit. The projection directories include screenshots and raw `metrics.json.gz` samples.

- The provider reopens issued packets after sampling to reconstruct the expected ground, peaks, blocks and exact objects. The runner compares submitted footprints with a complete visible cut of that tree on every presented map frame, including both sides of each transition. A region can expand only after the Workbench has read and size-checked its latest requested packet in that installation. In the raw series, request IDs and `deliveries.order` share one browser sequence. Each frame records its last event in `throughRead`.
- Every successful ID command must show the exact object on the active side of the frame that confirms focus. Its footprint comes from the host's current layout. A promoted peak alone cannot confirm the command.
- The runner tracks the root's GPU pages throughout the installation and the selected path across eviction pressure. Across camera moves and reversals it checks each exact row, ground rectangle, peak and block page against its live buffer. Each geometry buffer must be drawn and released within the installation that created it. The raw series records the installation at buffer creation, on every frame and at deletion. The live buffer count for each support and complete page, including offscreen rows, cannot exceed the number of delivered owners. A child with the same peak ID as its parent inherits the parent's page. Matching blocks on different levels keep separate owners. Replacing a buffer for the same owner requires a release, a new installation or WebGL context recovery. `metrics.coverage` counts the checked sides and successful commands (`focused`) and lists protected buffer IDs at the return visit. The raw series includes the reference trees and draw inputs.
- `clientAborts` counts interrupted fetches and body reads. Revoking an installation after its root has arrived does not increase this count.
- Frame and submission intervals cover adjacent active frames, measured at the engine frame clock and the submission callback respectively. Compare p50, p95 and maximum independently from provider elapsed time and time from submitting an ID to the command result.
- The memory sampler requests Chromium heap and backing storage through CDP and measures the provider process every 20 ms, skipping overlapping probes. Samples can miss short peaks. Provider high-water RSS comes from Linux `maxRSS` in KiB. Chromium memory traces supply renderer high-water RSS.
- Logical WebGL storage includes the transition targets and charges three bytes per depth pixel for D24. Buffer and vertex array identities, writes, draws and deletions track geometry reuse and disposal. These figures include instrumentation costs, have different scopes and can peak at different times. Keep them separate. They do not measure physical VRAM or GPU completion.

## Tracing precomputed edges

Run `make benchmark-edges` for direct lookup, full adjacency scans, deterministic retries, endpoint navigation in both projections and an isolated memory replay. The target generates the original ADR 03 balanced input and a star with one million objects each. It builds and serves each map in separate Node processes. Chromium consumes the built package through public entry points over loopback HTTP. The inputs, packet store, indexes and `report.json` stay under `.artifacts/29/edges/run.*/`. Use `EDGE_ARTIFACTS_DIR` to choose another output directory.

Read the [procedure and measured results](../../../docs/precomputed-edge-measurements.md) for message accounting, scan verification and memory limitations.
