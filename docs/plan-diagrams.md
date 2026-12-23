# Routed plan diagrams

Use a `PlanDiagram` when the application knows which steps connect, how to place them and which connections to trace. A sheet has one container, eight step shapes and orthogonal strokes in the `plan` projection. The application supplies a synchronous layout function. StrateGL measures the text, checks the result, draws the sheet and handles interaction.

[Try the fork in Workbench](workbench.md#read-a-routed-plan). The [example strategy](../apps/workbench/src/routed-plan.ts) places a decision, two branches, a merge and a continuation from ordered data. The two branches share a final approach to the merge. Changing the title of one step makes that step wider and moves its neighbor.

## Build a sheet from Mermaid text

[Try the editable example](workbench.md#edit-a-mermaid-flowchart). Workbench uses a [small parser](../apps/workbench/src/mermaid-source.ts) and a [layered layout strategy](../apps/workbench/src/mermaid-plan.ts). Both run in Node and in the browser. The application owns the source and passes only the checked sheet to StrateGL.

```mermaid
flowchart TD
  A[Request refund] --> B{Expired?}
  B -->|No| C[Issue refund]
  B -->|Yes| D[Explain refusal]
  C --> E[Notify buyer]
  D --> E
```

The example accepts this subset of [Mermaid flowchart syntax](https://mermaid.js.org/syntax/flowchart.html).

- Use up to 4096 UTF-16 code units, including line endings, and at most 16 distinct steps. Use LF or CRLF. Blank lines, indentation and trailing spaces or tabs are allowed.
- Start with `flowchart TD`. Write one directed connection per subsequent nonblank line, either `term --> term` or `term -->|label| term`. Use one or more spaces or tabs between the header words and on each side of the complete arrow operator. Attach the pipes directly to the arrow.
- A term is `ID`, `ID[text]` for a rectangle, or `ID{text}` for a decision. An ID is one or more uppercase letters A–Z. Define each ID with its shape and text exactly once, at either end of an arrow. Other occurrences use the bare ID. Forward references work.
- Names and labels contain 1–32 characters from `A–Z`, `a–z`, `А–Я`, `а–я`, `Ёё`, `0–9` and `?`, with single spaces allowed between words. The limit includes spaces. The case-sensitive substrings `direction TB`, `direction BT`, `direction RL`, `direction LR` and `direction TD` are excluded even inside longer words to avoid [ambiguous directives](https://github.com/mermaid-js/mermaid/blob/mermaid%4013.0.0/packages/shared/src/parser/flow-lexer.ts#L572-L596).
- Start at one step and follow zero or more rectangles to a single decision. Give it exactly two labeled arrows to distinct targets. Every other step has at most one outgoing arrow, always unlabeled. Each branch has at least one rectangle of its own. The branches may end separately or merge at one rectangle and continue along a common chain. Every step and arrow must belong to one or both paths. Cycles, duplicate arrows, extra components, standalone definitions, comments, styles, HTML and other Mermaid constructs are unsupported.

The strategy puts each step one layer below its lowest predecessor. The first outgoing arrow in the text leads left, the second right. Neither wording nor branch length gives an outcome priority. The strategy measures the names and both exit labels before spacing the columns. Each branch reaches a separate port on the merge. A shared continuation is drawn once and traced on either path.

Step IDs come from the source. A connection uses `from:to`. Inserting `X[Check order]` between B and C replaces `B:C` with `B:X` and `X:C`. Selection and focus stay on C if it moves. Removing X clears any selection or focus on X. A successful edit clears the path even when only a label changed.

For example, adding `E -.-> F[Finish]` on line 7 rejects the whole edit because dotted arrows are unsupported. The field keeps the draft for correction. The previous sheet, camera, commands and requested path remain active. Replace that line with `E --> F[Finish]` to extend both paths.

## Draw two steps

The [DRAKON adapter](drakon.md) shows how an application can assign meaning to the shapes, follow branches by name and derive a path from questions and answers. The engine receives a flat sheet and a set of connection IDs.

Run the [standalone example](../packages/strategl/examples/plan-diagram.mjs) in Node from the repository root after `make setup`.

```sh
make build package=strategl
make exec package=strategl command='node examples/plan-diagram.mjs'
```

The example exports `drawPlan(title, geometryRevision)`. Copy the module next to this browser code and give the host element a width and height.

```js
import { mount } from 'strategl';
import { diagramReadingZoom } from 'strategl/layout';
import { drawPlan } from './plan-diagram.mjs';

export function showPlan(host) {
  const first = drawPlan('Check', 1);
  const engine = mount(host, { scene: first });
  const bounds = engine.interaction.getTarget(first.containerId).bounds;
  engine.flyTo({
    centerU: (bounds.minU + bounds.maxU) / 2,
    centerV: (bounds.minV + bounds.maxV) / 2,
    zoom: diagramReadingZoom,
  }, 0);
  engine.interaction.select('check');
  engine.interaction.setFocus('check');
  engine.setDiagramHighlight(['next']);
  return engine;
}
```

Call `engine.setDiagramHighlight([])` to clear the path and `engine.dispose()` when leaving the view. Step names for assistive technology follow the **installed** revision automatically. They include the direction of a pentagon and the presence of a crossbar. To override them, use [accessibility.describeTarget](picking-and-focus.md#diagram-steps).

## Write a strategy

Import `layoutDiagram`, `diagramReadingZoom` and the types from `strategl/layout`. The shared diagram types are also exported by `strategl`. A `LayoutStrategy<T>` takes the host's data and a context with `measure(text)`, and returns a `DiagramLayout`. `layoutDiagram(data, strategy, { geometryRevision: 1 })` calls the strategy once, copies its data and returns a checked `PlanDiagram` with `kind: 'diagram'`. The optional revision defaults to zero. Use a nonnegative safe integer and advance it when changing geometry. The result can be passed through `structuredClone`.

The strategy owns placement and routing. Return the steps in the application's reading order. Built-in [keyboard traversal](picking-and-focus.md#diagram-steps) uses spatial order. Give every table dense arrays and plain records with stable data properties. IDs are nonempty strings. Use finite world coordinates, increasing to the right and down. All heights above the sheet are zero.

| Record | Required data and meaning |
| --- | --- |
| `DiagramLayout` | `containerId`, one or more `steps`, `segments` and `connections`. The latter two arrays may be empty. |
| `DiagramStep` | `id`, `text`, `shape` (see [Step shapes](#step-shapes)), minimum corner `u, v`, positive `footprint: [width, height]` and `ports`. Fractional dimensions are allowed. The container and steps share an ID namespace. |
| `Port` | A step-local `id`, offsets `u, v`, `z: 0` and `side` (`uMin`, `uMax`, `vMin` or `vMax`). The point must lie on that side. At a rectangle corner, the side determines the outward direction. All other shapes accept only the midpoints of their bounding sides. |
| `DiagramSegment` | Unique `id` and two absolute points `from` and `to`, each with `u, v`. Change exactly one coordinate. |
| `DiagramConnection` | Unique `id`, `source` and `target` with both `entityId` and `portId`, boolean `directed` and an ordered, nonempty array of segment IDs in `segments`. An optional `exit: { text, u, v }` specifies a label and its absolute center. |

Segment and connection IDs have separate namespaces. A connection starts at its source port, goes straight out of that side and enters the target against its outward normal. Even an undirected connection follows the specified segment order and orientation. Endpoints must match exactly. Compute shared coordinates once and reuse them.

Split strokes at junctions. Share a run by reusing the **same segment ID** in each connection. At an interior junction, the consecutive pairs used by the connections must link every incident stroke into one group. Two paths touching or crossing independently are invalid, even if both are split at the meeting point. A shared endpoint uses one named port and one marker choice. Use every segment. A single connection cannot double back, revisit a point, cross itself or pass through a step.

## Step shapes

Coordinates below start at the upper left of a step of width `w` and height `h`. The center stays at `(w/2, h/2)` for every shape. Except for rectangles and diamonds, the width must be at least `1.5 * h`. The protected area must contain the entire padded label.

| `shape` | Outline | Protected area | Maximum rows |
| --- | --- | --- | --- |
| `rectangle` | Four bounding sides | `w × h` | 8 |
| `diamond` | The four side midpoints | Inside the diamond | 8 |
| `hexagon` | Horizontal edges inset by `h/4` at each end, tips at the left and right midpoints | `(w − h/2) × h` | 12 |
| `pentagon-up`, `pentagon-down` | Top or bottom tip at the side midpoint. The shoulders sit `h/4` from that side. The opposite side is flat. | `w × (h/2)` | 10 |
| `pentagon-up-marked`, `pentagon-down-marked` | Same perimeter, with a crossbar between the shoulders | `w × (h/2)` | 11 |
| `capsule` | Two horizontal edges and two semicircles of radius `h/2`, each drawn with eight equal-angle chords | `(w − h) × h` | 36 |

The row count covers both the base outline and a highlighted perimeter, plus one base row for a crossbar. Text and connections have separate costs. All vertices are fixed by the shape and footprint. The [DRAKON example](drakon.md) uses these geometric primitives to distinguish steps with the same text.

## Reserve space for reading

At `diagramReadingZoom` (48 CSS pixels per world unit), the type size is 16 CSS pixels per em. The device pixel ratio does not change layout. `measure(text)` returns the protected width and height in world units, including spaces, kerning and glyph overhangs. Use the same strings for measurement and drawing.

- Use a single nonblank line of printable ASCII, U+0400–045F or U+0490–0491. The [embedded font](map-font.md#embedded-msdf) covers these characters. Unsupported characters, line breaks and blank strings fail validation. Required text has no host font fallback.
- Expand each measured box by 6 CSS pixels on every side (add `12 / 48` to each dimension). Center the padded box inside the step. For a diamond, the sum of the padded width divided by the step width and the padded height divided by the step height must be at most one.
- Reserve a step's entire bounding box for routing. Keep independent boxes and strokes at least 8 CSS pixels apart, including nonadjacent pieces of the same route. Allow contact only at a port or a declared junction. Each segment needs at least 8 CSS pixels of length. The length check for a directed final segment requires 12 pixels. Its arrow extends 8 pixels back and 4 to each side. Keep the arrow box at least 8 pixels from every other stroke, every step except the target and every other arrow. Allow at least 16 pixels for the final segment to clear the preceding stroke or the source step.
- Place an exit label beside its connection's **unshared first segment**. Its center must project strictly inside that segment and be closer to it than to any other segment on the sheet. Leave the perpendicular to the segment unobstructed. The padded label box must clear all steps, strokes, markers and other padded labels.

These reservations use world distances at the reading zoom. The minimum clearance on an axis or between corners is the JavaScript value `8 / diagramReadingZoom`. The same minimum applies after packing step positions into chunks. A sheet has a half-unit outer margin. At higher zoom, text stays at 16 CSS pixels per em while shapes and arrow geometry grow. At zooms from 24 to 48 the text scales with the drawing. Below 24, text and arrowheads disappear. If the shortest segment or the nearest independent stroke clearance projects to less than 4 CSS pixels, all connections and their highlights disappear together. The request returns with the lines. Panning clips text at the viewport edge.

Use this API for a bounded local sheet. The engine allows up to 32,000 segment references across connections and a separate total of 32,000 drawing rows. That total includes field cells, perimeter sections, step outlines and crossbars, split strokes, arrow wings, non-space glyphs and the maximum simultaneous highlights. Before measuring the returned drawing, validation reserves the outlines, unsplit strokes, arrow wings, one field cell with its perimeter and one glyph per label. When installing a drawing, the engine measures each distinct label once and shares its glyph offsets. Every occurrence counts toward the limit. Preparation checks pairs of shapes and strokes. Very sparse sheets can exceed the limit even with few steps. Choose a compact layout and representable coordinates. Validation rejects a collapsed chunk section or a lost clearance. When packing the sheet, the engine allows at most 2⁻¹⁶ world units per axis for a port mismatch or a reduction in the outer margin.

## Trace a path

Pass any set of installed **connection IDs** as an array to `engine.setDiagramHighlight(ids)`. The engine copies the request. Repetition and order have no effect. Disjoint paths stay disjoint. A shared stroke or arrow appears once. A visible middle segment stays lit even with both endpoint steps offscreen. The engine uses the supplied geometry without searching the graph. The 3 CSS pixel accent leaves step selection, focus and camera unchanged.

Calling the command outside a diagram, passing a sparse array or including any invalid ID throws `RangeError`. A rejected request leaves the previous path intact. Map diagnostics `highlightedEdgeId` and `getStats().edgeHighlight` are both `null` on a presented diagram. Keep the requested path in the host if the UI needs to display it.

## Replace a sheet

Run the strategy again after an edit and call `engine.setScene(next)`. The engine validates and copies the sheet again before installation. It never keeps the application input or calls the strategy on pan, zoom or highlight. A strategy exception propagates. Invalid geometry or text throws `RangeError` before replacing a live sheet. Keep the previous UI and path on rejection.

Each successful installation clears the path and cancels pending taps, even with repeated IDs or an unchanged revision number. Engine-owned selection, hover and focus retain surviving IDs. For controlled state, [reconcile in the host](picking-and-focus.md#diagram-steps).

Clear interaction state when opening an unrelated document. When entering or leaving a diagram preset, Workbench first cancels any active graph or map. A cancellation handler can install another scene. Workbench stops map retries before the first read and calls `engine.setScene(null)` to detach the remaining controller. This keeps selection, focus, hover and listeners from crossing into the next document. Edits within a diagram keep the same controller.

A listener can throw after publication. Check which document is active before reporting a failed edit. The [Workbench session](../apps/workbench/src/session.ts) gives each candidate a unique container ID. It checks which of the previous and proposed containers is live, even when both sheets have the same steps. It also checks selection and focus before centering an address destination. Reserve those IDs for the corresponding documents throughout the session. A target lookup cannot distinguish different content published under the same container ID.

Workbench waits for a new frame after each installation before calling the sheet visible. If a subscriber reinstalls the previous sheet during an edit, Workbench resets the path controls and keeps the rejected draft for correction. If that subscriber also replaced the interaction controller, Workbench reloads the identified sheet at reading size on a fresh controller. This lets the session subscribe before another listener can revoke the sheet. If the renderer fails, another source takes over or the document cannot be identified, Workbench disables document actions and keeps the Mermaid text available to copy.

Local map presets can share the logical ID `root`. When switching back to a map, Workbench checks the last physical fragment against its live interaction target. Workbench gives that fragment a session-specific ID in the packed snapshot. For Shared corridors it names the lower container before layout so the router gets the canonical primary address. This check also works when the engine defers a nested notification or a benchmark stops before replacing the original map.

For a progressive graph, Workbench verifies the installation token and all five version keys on progress events. This keeps specimen actions tied to the requested graph even if a listener interrupts the return from `setGraph`.
