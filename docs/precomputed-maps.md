# Navigating a precomputed map

Prepare a map on the host. A browser can show and select objects after receiving one root descriptor and one bounded binary response, even when detail requests are blocked. As you zoom, the engine loads visible regions. Use [`reveal`](#return-to-an-id) to return to a specific object after its region leaves the cache. The host owns storage, authorization and delivery.

[Publish names](#publish-names) with the map and [trace one edge](#trace-one-edge) before both endpoints are visible. A region can show its title while its exact objects are still loading. To edit names in place or use [routing by ID](engine.md#highlight-one-edge) over a complete layout, supply a [local snapshot](spatial-snapshots.md). The `labels` and `routing` scene options belong to snapshots. Switching to a map clears the snapshot's labels and highlighted edge.

## Build and publish

Run the [complete Node example](../packages/strategl/examples/precomputed.mjs) from this repository.

```sh
make setup
make build package=strategl
make exec package=strategl command='node examples/precomputed.mjs'
```

The Node example builds location, edge and adjacency indexes, finds a link both directly and on a second page and picks an object in each of two terminals. It checks where the title of B and the names of its objects arrive.

The browser example below publishes a smaller dataset with just one edge, `e13`. It uses a different `data` key because the Node example also has `e14`. Run the following in a Node ESM project with `strategl` installed. Use a fresh directory per publication and serve the files alongside the browser example after the whole build succeeds.

```js
import { writeFileSync } from 'node:fs';
import { buildLayoutPyramid, pyramidEdgeReplyCost } from 'strategl/layout';

const limits = { maxBytes: 2_097_152, maxRecords: 32_768 };
const version = { source: 'demo', view: 'prisms', data: 'named-edge', access: 'public', layout: 'grid-2' };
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
  edges: [{
    id: 'e13', directed: true,
    source: { entityId: 'n1' }, target: { entityId: 'n13' },
  }],
};
// These demo IDs are short ASCII names suitable for filenames.
const locations = new Map();
function onLocation(id, terminal) {
  locations.set(id, terminal);
  writeFileSync('id-' + id + '.json', JSON.stringify({ version, id, terminal }));
}
function labelFor(id, kind) {
  if (kind === 'container' && id === 'B') return { text: 'North', priority: 1 };
  if (kind === 'node' && id === 'n13') return { text: 'Beacon', priority: 2 };
}
const root = buildLayoutPyramid(graph, { limits, version, labelFor, onLocation }, (ref, bytes) => {
  writeFileSync(ref.partId + '.bin', new Uint8Array(bytes));
});
// The demo has one link and one complete page for each of its two ends.
function store(name, reply) {
  const { bytes, records } = pyramidEdgeReplyCost(reply);
  if (bytes > limits.maxBytes || records > limits.maxRecords) throw new Error('Over budget');
  writeFileSync(name + '.json', JSON.stringify(reply));
}
const end = ref => ({ ...ref, terminal: locations.get(ref.entityId) });
const [link] = graph.edges;
const edge = { ...link, source: end(link.source), target: end(link.target) };
store('edge-' + edge.id, { kind: 'edge', version, edgeId: edge.id, status: 'found', edge });
for (const { entityId } of [edge.source, edge.target]) {
  store('list-' + entityId, {
    kind: 'adjacent', version, entityId, cursor: null,
    status: 'page', edges: [edge], complete: true, nextCursor: null,
  });
}
writeFileSync('root.json', JSON.stringify(root));
```

`buildLayoutPyramid(graph, { version, limits, layout?, worldPack?, labelFor?, onLocation? }, emit)` runs synchronously. It uses [the grid layout](graph-layout.md) and the resolved [WorldPack](world-packs.md) heights, with Prisms as the default. It calls `emit(ref, buffer)` once per part, children before parent. Each buffer is independent and can be transferred immediately.

Precomputed maps use separated shelves. Omit `placementMode` from `layout`. A defined value fails the build before any parts are emitted. The same [leaf-local slot assignment](graph-layout.md#weighted-placement-and-progressive-opening) runs in `layoutGraph` and the progressive producer. Publish a new `version.layout` when regenerating parts after an assignment change, even if the packet format is unchanged.

The optional `onLocation(id, terminal)` receives one pair per container, node and landmark. A container names its first terminal, including for the root and empty containers. An object names the terminal containing its exact row. Technical groups and repeated peaks add no IDs. For large inputs, stream these pairs to a host index and append packets to a file with a table of byte ranges. Publish the indexes, edge rows, parts and root atomically. If any callback or validation fails, discard the entire build, including parts and locations already emitted.

### Publish names

The optional `labelFor(id, kind)` callback runs once per physical container, node and landmark on a successful build. Return `undefined` to omit that owner or return a plain object with a nonblank string `text` and a finite number `priority`. Keep the result independent of call order. The builder copies both fields, preserves the exact text and supplies the ID and kind. Multiple owners can use the same text. See [map labels](engine.md#map-labels) for script coverage, priority and collision rules.

| Owner | Where its name arrives |
| --- | --- |
| Root container | In its own packet |
| Other container | With the child summary in the parent packet, even when the parent is a technical group |
| Node or landmark | In the terminal with its exact object row |

For example, the root delivers North. Opening B replaces that title with eligible object names such as Beacon. A promoted peak is still selectable while B is closed, but only its exact object can display its name. Technical groups, ports and edge highlights have no name of their own. Labels require no lookup, extra read or cache pin.

### Version the publication

A `PyramidRef` names a packet by `version` and unsigned 32-bit `partId`, with the exact `byteLength` and `recordCount`. Five opaque nonempty strings identify one immutable authorization and layout.

| Key | Change it when |
| --- | --- |
| `source` | Switching datasets |
| `view` | Changing the logical view or the recipe used to resolve objects |
| `data` | Adding, removing or changing names, priorities, edges or attributes |
| `access` | Changing permissions |
| `layout` | Changing placement, grouping or geometry |

Change all applicable keys. Never reuse the same tuple for different contents. Give the descriptor, parts, locations and edge replies the same version. Build summaries, names, peaks and references only from data the recipient may read. A hidden label is still present in the packet. Validate the requested identity and cap the read at the provider before allocating or serving bytes. The engine can check consistency within one response. Only the host can establish the truth of hidden contents.

## Mount the map

Run this browser module with a bundler or an import map. It assumes a trusted, size-limited static server for the example files. For a streaming provider, see how [Workbench caps decoded responses](../apps/workbench/src/precomputed.ts).

```js
import { mountAsync } from 'strategl/start';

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
  async loadEntityEdges({ limits, ...key }, signal) {
    // Serve files built for this exact edition and limits.
    const direct = key.kind === 'edge';
    if (!direct && key.cursor !== null) throw new Error('Invalid continuation');
    const file = direct ? 'edge-' + encodeURIComponent(key.edgeId)
                        : 'list-' + encodeURIComponent(key.entityId);
    const response = await fetch('./' + file + '.json', { signal });
    if (response.status === 200) return response.json();
    response.body?.cancel().catch(() => {});
    if (response.status !== 404) throw new Error('Edge index unavailable');
    return direct
      ? { ...key, status: 'missing' }
      : { ...key, status: 'page', edges: [], complete: true, nextCursor: null };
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
const engine = await mountAsync(host, {
  scene: { source, limits, cache },
  lod: { maxInstances: 32_000 },
  viewMode: 'plan',
  labelsVisible: true,
  onPyramidStateChange(status) {
    if (status.state === 'error') console.error(status.error);
    if (status.state === 'ready' && status.detail.lastError) {
      console.warn(status.detail.lastError);
    }
  },
});
```

The [asynchronous entry](engine.md#load-the-engine-on-demand) resolves with the engine handle. After checking both limits, the engine calls `loadPart` with a copied root ref and an `AbortSignal`. The first interactive frame uses only this packet and the latest label visibility setting. You can call `engine.setLabelsVisible(false)` immediately, including while `engine.pyramid` is still `null`. Subsequent [detail decisions](spatial-summaries.md#loading-visible-regions) may trigger more reads at the same camera pose. A slow or failed request leaves its previous coverage usable while neighboring regions can open.

Forward the signal supplied to each `loadPart`, `locate` or `loadEntityEdges` call to the transport and stop work on abort. A late reply cannot satisfy a new attempt. Cancel unread response bodies, including 404 responses for missing IDs, so slow transfers do not tie up connections needed for retries.

Reject any declared `Content-Length` over the transport limit before reading the body. For an uncompressed part it must also equal `ref.byteLength`. Compression can make a small packet larger on the wire. Bound decoded bytes as they arrive and verify the final part size. Fetch exposes decoded chunks, so the server must enforce the wire limit even when it sends no length header.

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

Pass a nonempty ID, a `PyramidLocation` object with `{ version, id, terminal }` or the original `source` or `target` of an [accepted edge](#trace-one-edge) to `map.reveal(target, { signal? })`. A current location or accepted endpoint takes the address directly. For an ID or a location from another edition, the engine uses a resident exact row or primary, then calls `source.locate(id, signal)` once if needed. Abort the signal to cancel. After regrouping, publish a new `layout` key, get the new handle and look the edge up again. The same terminal number can now identify a different object.

Starting at the root, the engine follows the single child interval containing the terminal number. A successful lookup reads at most one packet per missing level. Visible neighbors may load independently. A container needs only its primary. A promoted object still needs its exact row. Once the path confirms the ID, the engine frames the target without a camera flight. Normal detail transitions still apply.

| `PyramidRevealResult` | Meaning |
| --- | --- |
| `focused` | The active frame shows the target and commits keyboard focus. Selection and browser focus stay unchanged. |
| `missing` | The host returned `null` for an absent or inaccessible ID. |
| `cancelled` | The signal, a newer action, a lost surface or a change of installation interrupted the command. |
| `budget` | A request, the protected path or the required rendering exceeds a limit. |
| `error` | The provider failed, the current address or packet was invalid, or the camera could not expose the target. |

Invalid arguments reject the promise with `TypeError` before interrupting an existing command. A hint must include a nonempty ID, a Uint32 terminal number and all five nonempty version keys. A current address returns `error` if the path contradicts its ID or the terminal falls outside the map. A new valid reveal supersedes the previous one, even for the same ID. Camera commands, changing projection, moving or clearing focus and activating a different target also cancel the pending return. Blurring the surface preserves it. See [picking and focus](picking-and-focus.md#open-parts) for keyboard traversal and [the engine lifecycle](engine.md#opening-and-revoking-a-map) for diagnostics, retry and revocation.

## Trace one edge

Keep the handle that issued a read. In a click handler, look up a known ID directly, even if its owner has thousands of pages. Choose when to highlight the result and when to follow it.

```js
async function trace(engine, edgeId, signal) {
  const map = engine.pyramid;
  if (!map) return;
  const result = await map.loadEntityEdges({ kind: 'edge', edgeId }, { signal });
  if (engine.pyramid !== map || signal?.aborted) return;
  if (result.status === 'found') {
    map.setEdgeHighlight(result.edge);
    // Attach this callback to a separate action in the UI.
    return () => map.reveal(result.edge.target);
  }
  if (result.status === 'error') console.warn(result.error.message);
}
const follow = await trace(engine, 'e13');
```

For discovery, start with `{ kind: 'adjacent', entityId: 'n1' }`. Use the original continuation for the next page. Retrying the same input replaces that page. Keep only the rows your UI still needs.

```js
async function list(map, input, signal) {
  const result = await map.loadEntityEdges(input, { signal });
  if (engine.pyramid !== map || signal?.aborted) return;
  if (result.status !== 'page') return result;
  const { edges, continuation } = result;
  return {
    edges,
    retry: () => list(map, input, signal),
    next: continuation && (() => list(map, { kind: 'continue', continuation }, signal)),
  };
}
```

| `PyramidEdgeResult.status` | What the application receives |
| --- | --- |
| `found` | One `edge` with `id`, `directed`, `source` and `target`. Each end has an `entityId`, a `terminal` and an optional `portId`. |
| `missing` | No accessible edge with the requested ID. |
| `page` | Frozen `edges` in host order. When `complete` is false, `continuation` is an opaque object. On the final page it is `null`. Only a successful full traversal establishes absence in the list. |
| `budget` | The request header or the next indivisible row exceeds the message limits. |
| `cancelled` | An abort, a newer read, an invalidated installation or a foreign continuation ended the request. |
| `error` | The source failed or returned invalid data. Inspect `result.error.message` and retry the same input. |

Each valid read supersedes the pending edge read, including a retry or a local budget refusal. A pre-aborted signal or a copied or foreign continuation leaves that read alone. Invalid arguments reject with `TypeError`. Reads do not change camera, selection, focus, detail counters or the chosen edge. They can finish during WebGL context loss. The engine retains no page history.

Use `map.setEdgeHighlight(edge)` with a returned row and `map.setEdgeHighlight(null)` to clear it. A copied or foreign row throws synchronously. A copied endpoint or one from a different installation rejects `reveal` with `TypeError`. The engine recognizes rows, endpoints and continuations by object identity, even when two installations have identical versions. On replacement or revocation, release your references, clear your UI and discard pending results. A detached handle ignores selection changes and cancels reads and returns.

The request ID is visible immediately in `engine.highlightedEdgeId`. Inspect [`edgeHighlight`](engine.md#highlight-one-edge) after the next frame. The line follows the active side of a detail transition. An exposed object uses its exact port. A summarized or offscreen end can use the nearest visible physical entrance on its branch, up to the common ancestor. A promoted peak and a technical group cannot substitute for an exact endpoint. Two ends behind the same temporary entrance produce `hidden` until the branches separate. Expanding, collapsing or evicting a region updates the line without reading the edge again or pinning a packet. [Toggling names](engine.md#map-labels) preserves the trace, including a pending jump to its endpoint.

With two exact endpoints the router uses the same separated clearances as the complete [grid layout](graph-layout.md#route-one-edge). It uses the two physical branches, the leaf grids and the known endpoint bounds. A shortcut across another slot or a sibling may be unsafe even if no obstacle is currently loaded. Loading or evicting an unrelated part cannot change an exact path. Changing an endpoint from a temporary entrance to its real port can change the whole path.

### Edge provider contract

All three source methods are required. The root and part packets carry no list of edges. Prepare two indexes over the authorized graph during publication. Map each edge ID to one row, and each entity ID to an ordered sequence of row references. Use `onLocation` for the terminal of each real end. An edge read should never traverse the adjacency list to find one ID. A page should seek directly to its cursor and visit only a bounded prefix. See the [complete provider example](../packages/strategl/examples/precomputed.mjs).

`source.loadEntityEdges(query, signal)` receives a frozen `PyramidEdgeQuery` with `limits` and a `PyramidEdgeHeader`. Every reply echoes exactly that header, including the five version keys, without `limits`.

| Header fields besides `version` | Fields added in the reply |
| --- | --- |
| `kind: 'edge', edgeId` | `status: 'found', edge` with the requested ID, or `status: 'missing'` |
| `kind: 'adjacent', entityId, cursor` | `status: 'page', edges, complete, nextCursor` |
| Either header | `status: 'budget'` if even the first row cannot fit with its required header |

Use `cursor: null` for the first page. Include incoming and outgoing edges, each loop once and each parallel edge separately. Keep the order, page boundaries and cursor tokens stable for the same query. Every partial page needs at least one row and a nonempty `nextCursor` different from `cursor`. A final page has `complete: true, nextCursor: null`. Only a complete first page may be empty, including for an unknown or inaccessible entity. Reject transport failures. The host must enforce authorization, hidden membership, global uniqueness, complete coverage and acyclic cursors.

Use ordinary records with own enumerable data properties, dense arrays and nonempty string IDs. Omit an absent port. Each terminal is a Uint32 within the root interval and must agree across all occurrences of its entity in the reply. The engine checks the entire message, including the echo on a miss or budget refusal, before publishing immutable copies. A duplicate edge ID within a page, an unrelated row, a malformed cursor or an oversized reply fails the whole read. This validation is independent of the cache. Contradictions found in resident geometry or port data block the selected row even if the contradicting part is later evicted.

### Pricing a message

`strategl/layout` exports `pyramidEdgeHeaderCost(header, nextCursor?)`, `pyramidEdgeRowCost(edge)` and `pyramidEdgeReplyCost(reply)`. Each returns a `PyramidEdgeCost` with `{ bytes, records }`. Apply both limits independently to the request and response. For each candidate prefix, charge the cursor needed **after** it if more rows remain. If the next row would exceed either limit, return the accepted prefix and its cursor or `budget` when the prefix is empty.

Let `S(s) = 4 + 2 * s.length` for a JavaScript string. Charge each occurrence in UTF-16 code units, even if strings repeat.

| Item | Logical bytes | Records |
| --- | --- | --- |
| Header | 16 + sum of S for the five keys + S for the requested ID + S for a non-null input cursor | 7 |
| Partial page | Add S for the next cursor | 0 |
| Edge | 8 + S for its ID | 1 |
| Each of its two ends | 4 + S for the entity ID + S for a present port ID | 1 |

Cap actual wire and decoded bytes separately before parsing. Retained application rows, temporary validation copies and the selected line are outside the packet cache.

## Host overlays, eviction and revocation

When an application overlays host-owned target sets (such as saved selections, hierarchy filters or overlapping tag queries) across regions of a precomputed map:

- **Keep membership and counts on the host.** The engine stays domain-neutral: it stores no tags, permissions or per-region match totals. At overview zoom, read [`engine.getPresentedContainers(frameId)`](picking-and-focus.md#read-a-mounted-frame) to place host badges on collapsed containers (`state === 'summary'`), clearly marking any host-capped totals as partial rather than substituting loaded client counts for complete totals.
- **Highlight without selecting.** Pass authorized target IDs to [`engine.setTargetHighlights(ids)`](engine.md#highlight-target-sets). Unloaded IDs are accepted without calling `loadPart` or `locate`, do not alter `engine.interaction.selection`, and do not pin cache entries. Exact objects light up as their regions open; summary peaks are never highlighted.
- **Reveal regions and matches on demand.** Use `engine.pyramid.reveal(containerId)` to open a collapsed region and `engine.pyramid.reveal(objectId)` to load the path to a specific match. Draw an exact application connector only after [`getPresentedTarget(frameId, id)`](picking-and-focus.md#read-a-mounted-frame) confirms `representation === 'exact'` and `pickPresented` hits that exact object.
- **Separate LRU eviction from access revocation.** Normal cache eviction (`stats.pyramid.detail.evictions`) unloads offscreen parts while keeping host target sets, counts and `highlightedTargetIds` intact; calling `reveal()` later reloads only the evicted path. When permissions shrink or are revoked, clear host target sets and persisted IDs synchronously, abort pending host and reveal requests, drop late responses, and call `engine.setScene(nextRestrictedMap, options)` or `engine.setScene(null)`.

## Reading one part

Use the same source independently of the mounted map. Request a fresh copy of the root. To open a child, pass its entry from the open parent or use `structuredClone(entry)`. The reader compares the summary exactly. A JSON round trip turns `-0` in a peak attribute into `0`, which fails that comparison.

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
console.log(parent.labels); // B's title
console.log(part.labels);   // n13's name
console.log(part.summary.count, part.objects.length);
```

Each part exposes a frozen `readonly PyramidLabel[]` in `part.labels`, empty for parts without names. Each frozen record has `kind` (`'container'`, `'node'` or `'landmark'`), `id`, `text` and `priority`. The order follows local owner addresses, independently of display priority. A parent entry can verify a child without holding any of the child's exact names.

An open consumes one attached fixed-length ArrayBuffer. Treat it as transferred even if validation later fails. Retain the original in storage and send an exact-size copy. The returned part and its public views (including `part.index` metadata and summary cell `runs`) are frozen and immutable. The engine and [standalone pick](picking-and-focus.md#open-parts) use the checked index directly. Standalone reads leave mounted state untouched. Check that the request still belongs to the current publication after every wait.

## Packet and limits

Supply positive Uint32 values for both `maxBytes` and `maxRecords` in each of `limits` and `cache`. Both budgets must accommodate the root plus its external descriptor. Charge the descriptor once at six records and `32 + 2 * sum(version string lengths)` bytes. JSON and HTTP overhead depend on the host. The values in the example are the navigation benchmark profile. Set your own before generation.

- `limits` bounds one packet or one location or edge message. A long ID, name, set of attributes or port list can exceed a limit even for one object. A location request costs one record and `4 + 2 * id.length` bytes. A successful response costs seven records for the ID, five version strings (each string priced like the ID) and a four-byte terminal number. A null result costs one record and four bytes.
- `cache` bounds resident packets plus active reservations on both axes. Space is reserved before each read. Multiple consumers of one packet share a single request. Up to three visible reads can run at once, leaving a fourth slot for the path to an ID. One location lookup and one edge read can proceed independently.
- The engine protects the root, both sides of a transition, active paths and accepted selections. Under pressure it evicts the least recently used unprotected leaves first. Deselect to release a branch. Focus and hover alone do not keep an offscreen part resident. If space still falls short, the engine keeps the available coverage. Packet budgets exclude host storage, JavaScript objects and GPU allocations.
- `lod.maxInstances` independently bounds each [rendered view](spatial-summaries.md#budget-and-recovery). It counts submitted pages, mandatory contours and optional rows. Labels use only the space left after the chosen edge, hover, target highlights, guides and diagnostic marks.

### Packet layout

- The [format](../packages/strategl/src/layout/pyramid-format.ts) has a 56-byte little-endian header. Its 14 Uint32 fields are magic `0x50594c53`, format `2`, byte length, record count, directory length, part ID, dictionary references for the five keys in table order, pack ID reference, terminal object count and index leaf count. Other formats are rejected.
- Sixteen directory rows of 12 bytes give offset, byte length and record count. The first section starts at byte 248. The sections hold strings, entries, summaries, fragments, portal links, points, leaves, grids, objects, attributes, ports, cells, runs, labels, index identity and the packed spatial index. Sections start at eight-byte boundaries with zero padding. Strings are length-prefixed UTF-16LE code units. Float64 geometry uses local offsets and explicit anchors. Decoded object positions are in world coordinates.
- The labels section is always present, with zero length and count when empty. Each 16-byte row holds a Uint32 owner address, a one-based Uint32 text reference into the packet dictionary and a Float64 priority. Address zero denotes the root title. A child title uses `1 + childIndex`. An exact name uses `1 + childCount + objectIndex`. Only primary entries can carry titles. The reader rejects missing owners, duplicate or out-of-order addresses, invalid text or nonfinite priorities. One invalid row rejects the entire packet.
- Charge each label once for its row and each distinct new string once for its dictionary entry (`4 + 2 * text.length` bytes). Each adds one record. Strings already in the same packet cost only the row for each additional name. Include section alignment in the byte budget.
- Count the header, every directory row, dictionary string, table row, support run and represented rectangle, each repeated record, the embedded index identity and every index level, node and leaf reference. The packet length includes all padding. The reader checks the directory and counts before decoding variable-size sections, then validates wire bounds, local layout-neutral invariants, render/pick safety, statistics, peaks and the index against the actual records.
- A part carries its summary and the full next set of child summaries with references, or up to 256 exact objects at a terminal. The builder groups up to eight physical children at a time. Mixed containers have a separate branch for direct objects. Technical groups have no selectable identity. The [near and far grids](spatial-summaries.md#what-the-overview-preserves) are shared with local rendering.
- Each child entry records its `PyramidRef`, `parentPartId`, `childCount`, summary and half-open terminal interval `[firstTerminal, endTerminal)`. Ordered child intervals partition their parent's interval. Empty terminals also have an ordinal. The root starts at zero and has no parent. When a child part arrives, the reader verifies that its header, totals, pack, summary and interval match its parent entry and fit the declared limits. Client validation stays layout-neutral and bounded to the delivered packet. The host audits hidden levels and membership across the whole tree.

## Measurement

Run [`make benchmark-edges`](precomputed-edge-measurements.md) to check one direct lookup, full pagination, bounded retries and a cold return on two million-object maps.

Try the [Workbench preset](workbench.md#precomputed-map) or run [`make benchmark-navigation`](../apps/workbench/benchmark/README.md#navigating-precomputed-maps) to measure repeated trips in both projections, including cold paths, cache hits and returns after eviction.

Run `make benchmark-pyramid pyramid_cases=balanced:36` for a quick check and `make benchmark-pyramid` for the full production build matrix. The [measurement procedure](../apps/workbench/benchmark/README.md#opening-precomputed-maps) separates host preparation and storage I/O from first presentation, attribute replacement, revocation and memory replays. The hardware target of **under 100 ms** remains unverified until all twelve cold openings on the [verified RTX 3070 workstation](m1.md) qualify. Software WebGL runs are diagnostic.
