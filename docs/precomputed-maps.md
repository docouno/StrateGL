# Navigating a precomputed map

Prepare a map on the host. A browser can show and select objects after receiving one root descriptor and one bounded binary response, even when detail requests are blocked. As you zoom, the engine loads visible regions. Use [`reveal`](#return-to-an-id) to return to a specific object after its region leaves the cache. The host owns storage, authorization and delivery.

Use a [local snapshot](spatial-snapshots.md) for in-place edits, [map labels](engine.md#map-labels) or [edge highlighting](engine.md#highlight-one-edge). A precomputed map rejects the `labels` and `routing` options. Switching from a snapshot to a map clears its labels and highlighted edge.

## Build and publish

Run the [complete Node example](../packages/strategl/examples/precomputed.mjs) from this repository.

```sh
make setup
make build package=strategl
make exec package=strategl command='node examples/precomputed.mjs'
```

The example stores parts and locations in memory, opens the root, then looks up and picks an ordinary object in each of two terminals. To try the same map in a browser, run the following in a Node ESM project with `strategl` installed. Use a fresh directory per publication and serve the files alongside the browser example after the whole build succeeds.

```js
import { writeFileSync } from 'node:fs';
import { buildLayoutPyramid } from 'strategl/layout';

const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const version = { source: 'demo', view: 'prisms', data: '1', access: 'public', layout: 'grid' };
const graph = {
  containers: [
    { id: 'R', parentId: null },
    { id: 'A', parentId: 'R' },
    { id: 'B', parentId: 'R' },
  ],
  nodes: Array.from({ length: 36 }, (_, i) => ({
    id: 'n' + i,
    containerId: i < 12 ? 'A' : 'B',
    attributes: { metric: Number(i === 0 || i === 12) },
  })),
  landmarks: [],
  edges: [],
};
// These demo IDs are short ASCII names suitable for filenames.
function onLocation(id, terminal) {
  writeFileSync('id-' + id + '.json', JSON.stringify({ version, id, terminal }));
}
const root = buildLayoutPyramid(graph, { limits, version, onLocation }, (ref, bytes) => {
  writeFileSync(ref.partId + '.bin', new Uint8Array(bytes));
});
writeFileSync('root.json', JSON.stringify(root));
```

`buildLayoutPyramid(graph, { version, limits, layout?, worldPack?, onLocation? }, emit)` runs synchronously. It uses [the grid layout](graph-layout.md) and the resolved [WorldPack](world-packs.md) heights, with Prisms as the default. It calls `emit(ref, buffer)` once per part, children before parent. Each buffer is independent and can be transferred immediately.

The optional `onLocation(id, terminal)` receives one pair per container, node and landmark. A container names its first terminal, including for the root and empty containers. An object names the terminal containing its exact row. Technical groups and repeated peaks add no IDs. For large inputs, stream these pairs to a host index and append packets to a file with a table of byte ranges. Publish the index, parts and root atomically. If either callback throws, discard the entire build.

A `PyramidRef` names a packet by `version` and unsigned 32-bit `partId`, with the exact `byteLength` and `recordCount`. Five opaque nonempty strings identify one immutable authorization and layout.

| Key | Change it when |
| --- | --- |
| `source` | Switching datasets |
| `view` | Changing the logical view or the recipe used to resolve objects |
| `data` | Changing a fact, including a color or height attribute |
| `access` | Changing permissions |
| `layout` | Changing placement, grouping or geometry |

Change all applicable keys. Never reuse the same tuple for different contents. Compute aggregates, peaks and references from authorized input. Validate the requested identity and cap the read at the provider before allocating or serving bytes. The engine can check consistency within one response. Only the host can establish the truth of hidden contents.

## Mount the map

Run this browser module with a bundler or an import map. It assumes a trusted, size-limited static server for the example files. For a streaming provider, see how [Workbench caps decoded responses](../apps/workbench/src/precomputed.ts).

```js
import { mount } from 'strategl';

const root = await (await fetch('./root.json')).json();
const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const cache = { maxBytes: 32 * 1024 * 1024, maxRecords: 1_048_576 };
const source = {
  root,
  async loadPart(ref, signal) {
    const response = await fetch('./' + ref.partId + '.bin', { signal });
    const encoding = response.headers.get('content-encoding')?.toLowerCase();
    const length =
      !encoding || encoding === 'identity' ? response.headers.get('content-length') : null;
    if (response.ok && (length === null || Number(length) === ref.byteLength)) {
      return response.arrayBuffer();
    }
    response.body?.cancel().catch(() => {});
    throw new Error('Map unavailable');
  },
  async locate(id, signal) {
    if (!/^(R|A|B|n[0-9]{1,2})$/.test(id)) return null;
    const response = await fetch('./id-' + id + '.json', { signal });
    if (response.ok) return response.json();
    response.body?.cancel().catch(() => {});
    if (response.status === 404) return null;
    throw new Error('Location unavailable');
  },
};
const host = document.body.appendChild(document.createElement('div'));
host.style.height = '480px';
const engine = mount(host, {
  scene: { source, limits, cache },
  lod: { maxInstances: 32_000 },
  viewMode: 'plan',
  onPyramidStateChange(status) {
    if (status.state === 'error') console.error(status.error);
    if (status.state === 'ready' && status.detail.lastError) {
      console.warn(status.detail.lastError);
    }
  },
});
```

Mount returns immediately. After checking both limits, the engine calls `loadPart` with a copied root ref and an `AbortSignal`. The first interactive frame uses only this packet. Subsequent [detail decisions](spatial-summaries.md#loading-visible-regions) may trigger more reads at the same camera pose. A slow or failed request leaves its previous coverage usable while neighboring regions can open.

Forward the signal supplied to each `loadPart` or `locate` call to the transport and stop work on abort. A late reply cannot satisfy a new attempt. Cancel unread response bodies, including 404 responses for missing IDs, so slow transfers do not tie up connections needed for retries.

Reject an uncompressed part as soon as its declared length differs from `ref.byteLength`. For compressed responses, `Content-Length` measures the encoded bytes. A streaming provider should bound the decoded bytes as they arrive and verify the final part size.

## Return to an ID

After the first successful frame, save `engine.pyramid` with the action that needs the map. This `PyramidNavigation` handle stays stable until replacement or revocation. For example, run this from a button handler after the map is ready.

```js
const map = engine.pyramid;
if (map) {
  const result = await map.reveal('n13');
  if (engine.pyramid === map && result === 'focused') {
    console.log(engine.interaction.getTarget('n13'));
  }
}
```

`reveal(id, { location?, signal? })` reuses a resident exact row or primary. For a cold target it accepts a `PyramidLocation` hint with `{ version, id, terminal }` or calls `source.locate(id, signal)` once. To cancel a pending return, pass an `AbortController`'s `signal` to `reveal` and call `abort()`. The engine discards a hint from a different version. After regrouping, publish a new `layout` key and issue the command on the new handle. The same terminal number can now identify a different object.

Starting at the root, the engine follows the single child interval containing the terminal number. A successful lookup reads at most one packet per missing level. Visible neighbors may load independently. A container needs only its primary. A promoted object still needs its exact row. Once the path confirms the ID, the engine frames the target without a camera flight. Normal detail transitions still apply.

| `PyramidRevealResult` | Meaning |
| --- | --- |
| `focused` | The active frame shows the target and commits keyboard focus. Selection and browser focus stay unchanged. |
| `missing` | The host returned `null` for an absent or inaccessible ID. |
| `cancelled` | The signal, a newer action, a lost surface or a change of installation interrupted the command. |
| `budget` | A request, the protected path or the required rendering exceeds a limit. |
| `error` | The provider failed, the current address or packet was invalid, or the camera could not expose the target. |

Invalid arguments reject the promise with `TypeError` before interrupting an existing command. A hint must include a nonempty ID, a Uint32 terminal number and all five nonempty version keys. A well-formed hint for the current version returns `error` if its ID differs or its terminal falls outside the map. A new valid reveal supersedes the previous one, even for the same ID. Camera commands, changing projection, moving or clearing focus and activating a different target also cancel the pending return. Blurring the surface preserves it. See [picking and focus](picking-and-focus.md#open-parts) for keyboard traversal and [the engine lifecycle](engine.md#opening-and-revoking-a-map) for diagnostics, retry and revocation.

## Reading one part

Use the same source independently of the mounted map. Request a fresh copy of the root. Pass an entry returned by an open parent or a plain structured-cloned or JSON copy of that entry.

```js
import { openPyramidPart } from 'strategl/layout';

const { signal } = new AbortController();
const parent = openPyramidPart(
  await source.loadPart(root, signal),
  { kind: 'root', ref: root },
  limits,
);
const entry = parent.children.find(child => child.summary.id === 'B');
const part = openPyramidPart(
  await source.loadPart(entry.ref, signal),
  { kind: 'child', entry },
  limits,
);
console.log(part.summary.count, part.objects.length);
```

An open consumes one attached fixed-length ArrayBuffer. Treat it as transferred even if validation later fails. Retain the original in storage and send an exact-size copy. The returned part and its public views (including `part.index` metadata and summary cell `runs`) are frozen and immutable. The engine and [standalone pick](picking-and-focus.md#open-parts) use the checked index directly. Standalone reads leave mounted state untouched. Check that the request still belongs to the current publication after every wait.

## Packet and limits

Supply positive Uint32 values for both `maxBytes` and `maxRecords` in each of `limits` and `cache`. Both budgets must accommodate the root plus its external descriptor. Charge the descriptor once at six records and `32 + 2 * sum(version string lengths)` bytes. JSON and HTTP overhead depend on the host. The values in the example are the navigation benchmark profile. Set your own before generation.

- `limits` bounds one packet or location request or response. A long ID, attributes or port list can exceed a limit even for one object. A location request costs one record and `4 + 2 * id.length` bytes. A successful response costs seven records for the ID, five version strings (each string priced like the ID) and a four-byte terminal number. A null result costs one record and four bytes.
- `cache` bounds resident packets plus active reservations on both axes. Space is reserved before each read. Multiple consumers of one packet share a single request. Up to three visible reads can run at once, leaving a fourth slot for the path to an ID. The host handles one active location lookup separately.
- The engine protects the root, both sides of a transition, active paths and accepted selections. Under pressure it evicts the least recently used unprotected leaves first. Deselect to release a branch. Focus and hover alone do not keep an offscreen part resident. If space still falls short, the engine keeps the available coverage. Packet budgets exclude host storage, JavaScript objects and GPU allocations.
- `lod.maxInstances` independently bounds each [rendered view](spatial-summaries.md#budget-and-recovery). It counts the submitted pages and mandatory contours.

### Packet layout

- The [format](../packages/strategl/src/layout/pyramid-format.ts) has a 56-byte little-endian header. Its 14 Uint32 fields are magic `0x50594c53`, format `1`, byte length, record count, directory length, part ID, dictionary references for the five keys in table order, pack ID reference, terminal object count and index leaf count. Other formats are rejected.
- Fifteen directory rows give offset, byte length and record count. The sections hold strings, entries, summaries, fragments, portal links, points, leaves, grids, objects, attributes, ports, cells, runs, index identity and the packed spatial index. Sections start at eight-byte boundaries with zero padding. Strings are length-prefixed UTF-16LE code units. Float64 geometry uses local offsets and explicit anchors. Decoded object positions are in world coordinates.
- Count the header, every directory row, dictionary string, table row, support run and represented rectangle, each repeated record, the embedded index identity and every index level, node and leaf reference. The packet length includes all padding. The reader checks the directory and counts before decoding variable-size sections, then validates wire bounds, local layout-neutral invariants, render/pick safety, statistics, peaks and the index against the actual records.
- A part carries its summary and the full next set of child summaries with references, or up to 256 exact objects at a terminal. The builder groups up to eight physical children at a time. Mixed containers have a separate branch for direct objects. Technical groups have no selectable identity. The [near and far grids](spatial-summaries.md#what-the-overview-preserves) are shared with local rendering.
- Each child entry records its `PyramidRef`, `parentPartId`, `childCount`, summary and half-open terminal interval `[firstTerminal, endTerminal)`. Ordered child intervals partition their parent's interval. Empty terminals also have an ordinal. The root starts at zero and has no parent. When a child part arrives, the reader verifies that its header, totals, pack, summary and interval match its parent entry and fit the declared limits. Client validation stays layout-neutral and bounded to the delivered packet. The host audits hidden levels and membership across the whole tree.

## Measurement

Try the [Workbench preset](workbench.md#precomputed-map) or run [`make benchmark-navigation`](../apps/workbench/benchmark/README.md#navigating-precomputed-maps) to measure repeated trips in both projections, including cold paths, cache hits and returns after eviction.

Run `make benchmark-pyramid pyramid_cases=balanced:36` for a quick check and `make benchmark-pyramid` for the full production build matrix. The [measurement procedure](../apps/workbench/benchmark/README.md#opening-precomputed-maps) separates host preparation and storage I/O from first presentation, attribute replacement, revocation and memory replays. The hardware target of **under 100 ms** remains unverified until all twelve cold openings on a confirmed integrated laptop GPU qualify. Software WebGL runs are diagnostic.
