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

Omit `workerFactory` to use the packaged entry. Allow the worker script under the site's content security policy. Check the execution field in a production build to verify that the browser actually ran the worker.

## Ownership and failure

Keep the authorized graph immutable while it is in use. Change the appropriate version fields whenever the source, logical view, data, access or layout configuration changes. The client owns the input records throughout. StrateGL reads graph fields by name, including inherited properties and getters. It reads rows, footprints and ports by index and copies the own enumerable string keys of attributes and edge metadata. For a WorldPack, StrateGL captures the declared own fields, including non-enumerable fields, and the enumerable entries of the landmark dictionary. Extra properties such as application methods stay on the host. Layout, validation and snapshot hashing use the same captured values.

For each node and landmark, the worker receives only numeric inputs to the selected variant's `stage` and `height` channels. Each channel with data uses a transferable 64-bit floating-point column indexed by source rank. Missing or nonnumeric values use a NaN marker. When both channels read the same attribute, that value travels once.

The client checks node and landmark ports against the declared footprint and height envelope while resolving edge endpoints. If rounding the envelope to 32 bits puts a port above it, the client sends the highest port to preserve exact bounds. The worker also receives all container ports so it can check their coordinates after placement and account for their height. Port coordinates, sides and owner ranks travel in separate columns. Landmark kinds and port IDs share a string table. Each occurrence uses a 32-bit index.

The worker returns geometry and references to the source records. The client restores container ports and the promoted object's full record from its private copy of the input. It checks both deliveries against that copy, including the port bounds and the original height envelopes. The final snapshot retains all captured ports and attributes.

StrateGL builds private columns for numeric values and references and transfers their backing buffers once. The worker receives a copy of the two endpoint ranks and weight for each edge. The client retains the original columns to reconstruct the final edge records without reading the graph again. This costs an extra 16 bytes per edge during worker execution (two 32-bit ranks and one 64-bit weight). Edge IDs and metadata stay on the client. A run that starts on the main thread needs no transfer copy. On delivery, cells with different promoted objects can share the same run table. The receiver restores those references so both execution paths reuse the same coverage buffers. Containers that share an entire grid also share the array of cells across the transfer.

- The worker has one second to announce the current protocol. A missing worker, a startup error or an invalid handshake switches execution to `main` once. The same calculation then runs in browser tasks so that input and rendering can proceed between slices.
- After transfer, the worker has 30 seconds to send the overview. A second 30-second wait for detail starts when the overview passes validation. A timeout, malformed result or worker loss after transfer fails the run. The engine can keep an already displayed, authorized overview interactive. Otherwise it leaves the view empty. Resupply current authorized input through `engine.setGraph` to retry.
- Aborting the graph's `signal` stops pending work. To withdraw access, call `engine.revokeGraph()` and discard the host's cached snapshots, UI state and copies of the old data.

## Running without a mounted engine

`createWorkerTransport(workerFactory?)` from `strategl/worker` returns a single-use transport. Call `run` once with `input`, `version`, optional `layout`, `worldPack` and `signal`, and the four callbacks below. Keep all input and result objects immutable. Use a new transport for another request.

| Callback | Meaning |
| --- | --- |
| `onStart(execution, reason?)` | Execution starts on `worker` or `main`. Switching to the main thread issues another notification with a reason. |
| `onOverview(result)` | The root, its promoted object and matching overview index passed validation. |
| `onComplete(result)` | The snapshot, spatial index, summary hierarchy and overview index passed validation. |
| `onError(reason)` | The run failed. No further results will arrive. |

Before `onOverview`, the receiver verifies the expanded coverage and each cell's member set against `coverageChecksum` from the placement plan. This 32-bit checksum detects accidental corruption without repeating the layout. Use a trusted worker, since a producer can change both the data and the checksum.

These callbacks report computational progress. Frame submission and display occur separately in a mounted engine. Calling `dispose()` or aborting the signal closes the active channel and cancels outstanding tasks without a terminal callback. Repeated disposal is safe.
