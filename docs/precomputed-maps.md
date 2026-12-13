# Opening a precomputed map

A host can prepare a map once and let a browser show and select objects with every detail request blocked. The browser needs one root descriptor and one bounded binary response. The host owns storage, authorization and delivery. Keep a [local snapshot](spatial-snapshots.md) when the application needs all objects resident and editable.

## Build and publish

Run the [complete Node example](../packages/strategl/examples/precomputed.mjs) from this repository.

```sh
make setup
make build package=strategl
make exec package=strategl command='node examples/precomputed.mjs'
```

The example keeps one version in a Map, opens its root, then selects a different object from each terminal. For a minimal static site, run the following in a Node ESM project with `strategl` installed. Serve the resulting files alongside the browser example. Publish the directory only after a successful build.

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
const root = buildLayoutPyramid(graph, { limits, version }, (ref, bytes) => {
  writeFileSync(ref.partId + '.bin', new Uint8Array(bytes));
});
writeFileSync('root.json', JSON.stringify(root));
```

`buildLayoutPyramid(graph, { version, limits, layout?, worldPack? }, emit)` runs synchronously. It uses [the grid layout](graph-layout.md) and the resolved [WorldPack](world-packs.md) heights, with Prisms as the default. It calls `emit(ref, buffer)` once per part, children before parent. Each buffer is independent and can be transferred immediately. Exceptions stop the build. Discard the incomplete publication. Large stores can append parts to one file and keep byte ranges on the host.

A `PyramidRef` names a packet by `version` and unsigned 32-bit `partId`, with the exact `byteLength` and `recordCount`. Five opaque nonempty strings identify one immutable authorization and layout.

| Key | Change it when |
| --- | --- |
| `source` | Switching datasets |
| `view` | Changing the logical view or the recipe used to resolve objects |
| `data` | Changing a fact, including a color or height attribute |
| `access` | Changing permissions |
| `layout` | Changing placement, grouping or geometry |

Change all applicable keys. Never reuse the same tuple for different contents. Compute aggregates, peaks and references from authorized input. Validate the requested identity and cap the read at the provider before allocating or serving bytes. The engine can check consistency within one response. Only the host can establish the truth of hidden contents.

## Mount just the root

Give the graph element a nonzero CSS size. Run this browser module with a bundler or an import map.

```js
import { mount } from 'strategl';

const root = await (await fetch('./root.json')).json();
const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const source = {
  root,
  async loadChildren(ref, signal) {
    if (ref.partId !== root.partId) throw new Error('Detail is disabled');
    const response = await fetch('./' + ref.partId + '.bin', { signal });
    if (!response.ok) throw new Error('Map unavailable');
    return response.arrayBuffer();
  },
};
const host = document.body.appendChild(document.createElement('div'));
host.style.height = '480px';
const engine = mount(host, {
  scene: { source, limits },
  lod: { maxInstances: 32_000 },
  viewMode: 'plan',
  onPyramidStateChange({ state, error }) {
    if (error) console.error(error);
    else console.log(state);
  },
});
```

Mount returns immediately. The engine checks both limits before calling `loadChildren` once with a copied ref and an AbortSignal. It prepares the delivered index, ground, blocks and exact objects. The first submitted view already has working input. The [detail selector](spatial-summaries.md) chooses the root or one complete available expansion under the CSS thresholds and instance limit. A terminal can expand to Coarse. An unloaded level stays closed, including during zoom, keyboard navigation and clicks.

For the running version open [the Workbench preset](workbench.md#precomputed-overview). It builds in Node and serves only the descriptor and root. See [the engine lifecycle](engine.md#opening-and-revoking-a-map) for replacement, failure and retry.

## Reading one part

The same source interface can also supply individual parts. In the static example, allow the chosen child file in the provider and request a fresh copy of the root. Use the actual entry returned by an open parent in the same library instance.

```js
import { openPyramidPart } from 'strategl/layout';

const { signal } = new AbortController();
const parent = openPyramidPart(
  await source.loadChildren(root, signal),
  { kind: 'root', ref: root },
  limits,
);
const entry = parent.children.find(child => child.summary.id === 'B');
const part = openPyramidPart(
  await source.loadChildren(entry.ref, signal),
  { kind: 'child', entry },
  limits,
);
console.log(part.summary.count, part.objects.length);
```

An open consumes one attached fixed-length ArrayBuffer. Treat it as transferred even if validation later fails. Retain the original in storage and send an exact-size copy. The returned part is immutable. Reading public typed arrays makes inspection copies. The engine and [standalone pick](picking-and-focus.md#open-parts) use the checked index directly. Standalone reads leave mounted state untouched. Check that the request still belongs to the current publication after every wait.

## Packet and limits

Both limits are required positive Uint32 values. Each part and the entire opening must independently fit both. The benchmark fixes them at **2,097,152 bytes and 32,768 records** before generation. Add the external descriptor once to the root. It costs six records and `32 + 2 * sum(version string lengths)` bytes in the binary accounting. JSON and HTTP overhead depend on the host. A budget error reports the required size. Long IDs, attributes or port lists can exceed a limit even for a single object.

- The [format](../packages/strategl/src/layout/pyramid-format.ts) has a 56-byte little-endian header. Its 14 Uint32 fields are magic `0x50594c53`, format `1`, byte length, record count, directory length, part ID, dictionary references for the five keys in table order, pack ID reference, terminal object count and index leaf count. Other formats are rejected.
- Sixteen directory rows give offset, byte length and record count. The sections hold strings, entries, summaries, fragments, portal links, points, leaves, grids, objects, attributes, ports, cells, runs, index identity, child sizes and the packed spatial index. Sections start at eight-byte boundaries with zero padding. Strings are length-prefixed UTF-16LE code units. Float64 geometry uses local offsets and explicit anchors. Decoded object positions are in world coordinates.
- Count the header, every directory row, dictionary string, table row, support run and represented rectangle, each repeated record, the embedded index identity and every index level, node and leaf reference. The packet length includes all padding. The reader checks the directory and counts before decoding variable-size sections, then validates geometry, statistics, peaks and the index against the actual records.
- A part carries its summary and the full next set of child summaries with references, or up to 256 exact objects at a terminal. The builder groups up to eight physical children at a time. Mixed containers have a separate branch for direct objects. Technical groups have no selectable identity. The [near and far grids](spatial-summaries.md#what-the-overview-preserves) are shared with local rendering.
- Each child reference has one 52-byte size row. It records ten variable table counts, dictionary bytes, expanded run copies and index leaves. The reader prices the complete layout with the same alignment and counting rules as the writer. It checks both totals against the reference and the limits, then compares the actual section counts when the child arrives. Each child must match its parent entry, including the parent part ID, child count, pack, summary and half-open terminal interval `[firstTerminal, endTerminal)`. Ordered child intervals partition their parent's interval. Empty terminals also have an ordinal. The root starts at zero and has no parent. The host audits membership across the whole tree.

## Measurement

Run `make benchmark-pyramid pyramid_cases=balanced:36` for a quick check and `make benchmark-pyramid` for the full production build matrix. The [measurement procedure](../apps/workbench/benchmark/README.md#opening-precomputed-maps) separates host preparation and storage I/O from first presentation, attribute replacement, revocation and memory replays. The hardware target of **under 100 ms** remains unverified until all twelve cold openings on a confirmed integrated laptop GPU qualify. Software WebGL runs are diagnostic.
