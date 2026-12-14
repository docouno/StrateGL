# Progressive layout workers

The [engine](engine.md) owns a dedicated layout worker for each graph opening. The package ships a module worker alongside the ESM entry points. Importing `strategl`, `strategl/layout` or `strategl/worker` registers no handlers and starts no work. Browsers load the worker when the engine needs a calculation. A valid initial snapshot bypasses it.

## Using an application worker

If your bundler or deployment needs an explicit worker entry, create an application module such as `layout.worker.ts`.

```ts
import { installLayoutWorker } from 'strategl/worker';

installLayoutWorker();
```

Return a fresh dedicated worker each time the factory runs. The engine terminates it after accepting the final result or abandoning the job.

```ts
import { mount, type GraphVersion } from 'strategl';
import type { LayoutGraph } from 'strategl/layout';

export function open(host: HTMLElement, input: LayoutGraph, version: GraphVersion) {
  return mount(host, {
    graph: {
      input,
      version,
      workerFactory: () => new Worker(new URL('./layout.worker.ts', import.meta.url), {
        type: 'module',
      }),
    },
    lod: { maxInstances: 64_000 },
    onGraphState(event) {
      if (event.stage !== 'revoked') {
        console.info(event.stage, event.execution, event.reason);
      }
    },
  });
}
```

Omit `workerFactory` to use the packaged entry, or set it once on `mount` (`EngineOptions.workerFactory`) so every `setGraph` on that engine shares the same factory (per-source `GraphSource.workerFactory` overrides it). Allow the worker script under the site's content security policy. Check the execution field in a production build to verify that the browser actually ran the worker.

## Ownership and failure

Supply the authorized graph and declarative `WorldPack` as plain, immutable data objects. The client owns the input records. The engine borrows nested `attributes`, `ports` and `edges` even after `ready`. Keep the input immutable until replacement, revocation or disposal. Change the appropriate version fields whenever the source, logical view, data, access or layout configuration changes. Extra host properties stay on the client.

On the main thread, StrateGL extracts a compact GPU-free height specification from the declarative `WorldPack` (no compiled materials, textures, or `WorldPack` objects are sent to the worker) and packs numeric geometry, parent/container indices, resolved stage/height values, container IDs, and compact UTF-16 entity ID code units (`idUnits`/`idOffsets`, used solely for exact lexicographic peak tie-breaking without structured-cloning string arrays) into transferable typed columns. Node and landmark ports (except Float32-raised port tops), landmark kinds, raw attributes, edge IDs, and edge metadata stay on the main thread.

The client checks node and landmark ports against the declared footprint and height envelope while resolving edge endpoints. If rounding the envelope to 32 bits puts a port above it, the client sends only the highest port bound numerically to preserve exact bounds. Container port names and coordinates travel in compact columnar form so the worker can validate and account for container port extents after placement.

The worker speaks protocol `strategl.layout.1` and returns columnar chunk geometry, summary cells/runs, and packed spatial/overview indexes backed by pooled `ArrayBuffer`s. The client reconstructs chunk views cooperatively, attaches main-thread identities, ports, attributes, and edges, and validates delivery structure, checksums, bounds, and indices before publishing.

StrateGL builds private numeric columns and transfers their backing buffers once. Edges travel as three typed columns (`from`, `to`, and `weights` — 16 bytes per edge: two 32-bit endpoint ranks and one 64-bit weight). Edge IDs and metadata stay on the client. A run that starts on the main thread skips the cross-thread transfer copy. On delivery, cells with different promoted objects can share the same run table, and containers that share an entire grid share the array of cells across the transfer.

- The worker has one second to announce the current protocol. A missing worker, a startup error or an invalid handshake switches execution to `main` once. The same calculation then runs in browser tasks so that input and rendering can proceed between slices.
- After transfer, the worker has 30 seconds to send the overview. A second 30-second wait for detail starts when the overview passes validation. A timeout, malformed result or worker loss after transfer fails the run. The engine can keep an already displayed, authorized overview interactive. Otherwise it leaves the view empty. Resupply current authorized input through `engine.setGraph` to retry.
- Aborting the graph's `signal` stops pending layout and validation before completion. Once the engine publishes `ready`, aborting the signal leaves background saving for `onSnapshot` running. To withdraw access and cancel saving, call `engine.revokeGraph()` and discard the host's cached snapshots, UI state and copies of the old data.

## Running without a mounted engine

`createWorkerTransport(workerFactory?)` from `strategl/worker` returns a single-use transport. Call `run` once with `input`, `version`, optional `layout`, `worldPack` and `signal`, and the four callbacks below. Keep input and result objects immutable while the transport or any consumer uses them. Results borrow nested records from the input. Use a new transport for another request.

| Callback | Meaning |
| --- | --- |
| `onStart(execution, reason?)` | Execution starts on `worker` or `main`. Switching to the main thread issues another notification with a reason. |
| `onOverview(result)` | The root, its promoted object and matching overview index passed validation. |
| `onComplete(result)` | The snapshot, spatial index, summary tree and overview index passed validation. |
| `onError(reason)` | The run failed. No further results will arrive. |

Before `onOverview`, the receiver validates the delivery structure, root bounds, peak identity, wire `members` bijectivity, `coverageChecksum` against the expanded cell runs, and `OverviewIndex`, then strips the internal `members` array and `coverageChecksum` before invoking `onOverview`. This lightweight check catches transport corruption without repeating layout on the main thread or retaining the member table during Stage 2. Use a trusted worker, since a producer controls both the data and checksum.

These callbacks report computational progress. Frame submission and display occur separately in a mounted engine. Calling `dispose()` or aborting the signal closes the active channel and cancels outstanding tasks without a terminal callback. Repeated disposal is safe.
