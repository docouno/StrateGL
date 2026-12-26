# Visual Workbench

Run `make setup`, then `make up app=workbench headless=1`. Open the URL from `make info`. The default scene has 10,000 nodes, 9,900 routed edges and a landmark, with the camera fitted to the root fragment. Drag to pan, scroll to zoom, or focus the graph and use the arrow and zoom keys.

**Nested graph** uses the [headless layout example](graph-layout.md). Open `/?scene=nested-graph&mode=plan&motion=reduce` or choose it under **Controls**. Select the small node directly below the 3×2 marker in plan view. Zoom and switch to isometric. The selection stays on `direct` in `root`. The weighted link to `peer` is present in the data without a drawn route.

**Assets** displays the Prisms catalog on the same WebGL 2 canvas as the graph. The initial comparison shows isometric and plan projections with physical ports. Scroll to compare growth stages, footprints and the landmark fallback. Choose a preview theme or switch on emissive materials, footprint outlines, ports and origins. Activate a card to frame its first matching instance in the scene. When a preset lacks an instance, the card explains why its action is unavailable. The drawer closes if it covers the destination at the center of the viewport.

**Controls** selects the preset, projection, color and motion preference. The two small-scene presets at the origin and at (+1,000,000, −1,000,000) use the same graph with matching sub-cell offsets. Multi-footprint presents a 1×1 node, a 3×1 node, and a 3×2 landmark. Press D to toggle the drawer or Escape to close it.

Expand **Performance and state** to compare the last presented detail, exact visible objects, submitted instances, the per-view limit and deferred expansions. During a blend the HUD shows the total submitted, the two view counts and which one controls interaction. When the engine can price a fresh attempt, the budget warning shows the required and available instance counts. If the only visible roof costs too much below the 6 CSS px entry threshold, `requiredInstances` can be `null` and the HUD shows no budget warning. [Zoom in to the threshold](spatial-summaries.md#budget-and-recovery) to try opening it again. FPS and p95 use up to 60 frame intervals from the current movement. A held drag that stops moving returns to **IDLE 0 FPS**. The first frame after a pause starts a new sample window.

For the [summary and LOD experiment](adr/004-spatial-summaries.md), open `/?spike=lod` to compare two synchronized views.

## Placement modes

Open `/?scene=placement-modes&placement=docked&mode=plan&drawer=controls`. Under **Highlight edge**, choose **Cross** to follow `gate.east` through the opening between west and east to `bar.west`. Choose **Inner** to trace the link from the 3×2 marker to the tower within west. Zoom in to compare the thicker shared walls with the passable outer edges. Select west and inspect the opening into the block of direct objects. Its full selection contour lets the wall and opening show through.

Select an object, then change **Placement**. **Separated** leaves space for corridors. **Continuous** joins the ground across siblings. **Docked** marks their shared walls and openings. Each choice [lays out the same graph](graph-layout.md#placement-modes), fits it to the viewport and keeps the selected IDs and requested edge. Switch to **Isometric** to inspect the same layout in another projection. Zoom out to see the summary and back in to recover the detailed route. In Plan, compare Cross across the open field with the turn through the docked portal at `(11, 9.5)`. Inner uses a different portal at `(6.5, 11)` inside west.

Changing placement updates the current URL in place for this preset only. Back and Forward apply the placement stored in each visited URL. Switching to another preset resets placement to **Separated**.

Workbench gives each new local snapshot a distinct `geometryRevision`. It checks the revision and fragment address through [`getTarget()`](picking-and-focus.md) before enabling commands. This preserves IDs when two layouts contain the same objects. If a replacement fails, Workbench keeps the previous map when it can verify its identity. When leaving a diagram, a rejected map restores the sheet, selected steps and traced path. If a listener throws after installation, the controls follow the installed scene and display a notification error.

## Shared corridors

Open `/?scene=shared-corridors&drawer=controls` at 1280 × 720 or larger. Select an object. Under **Highlight edge**, choose **A** to follow `tower.west` to `hall.west`. Switch to **B** for the corner entrance `depot.corner`. The lines share the exit and pass on opposite sides of the shelf, crossing the chunk boundary at v = 16 on u = 2.5 and u = 12.5 respectively. The old branch disappears and the camera and selection stay put. Try both Plan and Isometric.

Choose **Blocked** for an outward connection from the enclosing root to the tower. The line clears and the caption reports `blocked`. Choose **A** again and zoom out until its ends collapse. The caption changes to `hidden`. Zoom back in to restore the route or choose **Off** to remove the request. Pressed state reflects the active request (`highlightedEdgeId`), while the caption reports [the last presented frame](engine.md#highlight-one-edge). During context loss the control waits for the next frame and the request survives restoration. If the renderer fails or is disposed, the edge buttons are disabled and announce that the renderer is unavailable. The choice is local to this scene installation.

### Link a question to map objects

Open `/?scene=shared-corridors&mode=plan&drawer=controls`. Turn on **Show question** in Controls. On a new visit **Check deadlines** starts at the top left with no targets.

1. Select the lower left node (`hall`). Press **+ hall**. Selecting another node or moving the card over it leaves the list alone. Press **+** again to add the new selection. The button only adds the node it names, and only while that node is still the sole selection. You can also focus the map, use Home and the bracket keys to reach a node, press Enter or Space to select it, then Tab to the controls.
2. Choose **Box select** and drag across the centers of several nodes. A nonempty box result replaces the list. An empty result keeps it. Use **Clear** to remove all links. Escape cancels a box or a move. A second pointer, a change of projection or a resize also cancels the gesture.
3. Drag the dotted handle with a mouse or one finger. Alternatively, choose **Place** and tap the map, or pan with the arrow keys and choose **Center**. The handle stays at that ground point when you pan, zoom or switch projections. **Column** puts the same question beside the map. **Return** restores its previous position. Use **Auto** to recover a card that has gone off screen.
4. Try **Icon** or **Card** and either orientation in both projections. **Details** opens the question and its target list. **External link** makes the question open this guide in a new tab. Reload the page to check the saved position, appearance, action and target IDs.
5. Turn on **Show lines** and switch between edge highlights **A** and **B**. The orange lines connect the question to its targets. You can still select and pan through them. Zoom out until the line to a target disappears. Click its name under **Targets**, or press Enter or Space on the button. The camera frames that node. Workbench checks its visible center and live tree item before moving keyboard focus to the map. The selection stays put. A status message reports success or explains why the jump failed. Escape cancels a pending jump and leaves the drawer open.

The [example](../apps/workbench/src/question/MapQuestion.tsx) saves one record under `strategl.workbench.shared-corridors.question` in local storage on this origin. Turning the question off keeps the record. Lines start off each time you reopen the question. If Workbench rejects a scene change, the current map keeps its lines. An invalid record is ignored until you explicitly edit the question. If the browser denies storage, Workbench warns you and keeps your changes for the page's lifetime.

### How the links follow the map

The card and its SVG lines occupy the same grid cell as the map so host padding stays outside both layers. Scaling the map with CSS moves a placed handle and the line endpoints together while keeping the handle and text in screen CSS pixels. Near the right or bottom edges of the visible map, the card flips to stay inside the view while its placed handle stays pinned to the exact map point. If the handle leaves the visible map, the card and lines hide until it returns.

Opening **Assets** clips the question layer at the drawer so specimen previews stay clear. Dropping on a specimen cancels the move. After you close the drawer, the preview area stays reserved until the map replaces the last preview frame.

The drawer, performance HUD and error banners take precedence over the card. If any of them covers the center of the card action, Tab skips it. Close the drawer, collapse the HUD or use **Auto** to reach it again. When a jump lands under the card or column, Workbench hides the question while the map holds focus at that point. You can drag a visible card across a focused node without hiding the card or moving focus.

The camera can move before keyboard focus reaches the map. An explicit external focus change, manual navigation or Escape cancels the pending jump during that interval, while ordinary pointer hover and selection updates leave it intact.

A benchmark suspends the question until the map returns. If the scene is withdrawn, the question, route controls and specimen previews go away together. Choose a different preset and return to **Shared corridors** to reopen the saved question.

The application owns the DOM card, SVG lines and stable target IDs. It builds a spatial index and copies packed node coordinates before lending the snapshot to the engine. A box queries the chunks under the visible rectangle once on release. The [anchor check](../apps/workbench/src/question/anchors.ts) projects the footprint center in plan and the center of the actual Prisms roof in isometric. The height envelope can extend above that roof. A center qualifies only when a [CPU hit on the presented frame](picking-and-focus.md#read-a-mounted-frame) returns the same node. A covering prism, summary, preview or viewport edge can hide a line without removing the target. During a blend the active side supplies the hit.

To check the example, run `make test-webgl group=workbench`. The question and edge tests compare the installed map, both routes, blocked edge, visible and submitted counts, and pointer hits on the visible line. They exercise both projections at DPR 1 and 2, recovery from context loss, a held animation frame and return to **IDLE 0 FPS**. Run `make test-webgl group=engine` for direct checks of frame ownership and picking.

#### Check how much work a link needs

The [box tests](../apps/workbench/src/question/anchors.test.ts) run real CPU `pick()` over `buildFlatScene({ nodeCount, seed: 0 })` with 100 and 10,000 nodes (`384 × 144` CSS, center `(6.5, 1.5)`, zoom `32` plan or `64` isometric, box `(187, 10)` to `(357, 78)`). In both sizes the box visits one chunk, checks 12 nodes and picks two centers, `node-1` and `node-2`. The [presented-frame WebGL suite](../apps/workbench/webgl/runtime-presented.spec.ts) automates the same 100 vs 10,000 comparison on a mounted WebGL engine for both direct flat scenes and adaptive nested container chains (`64 × 64` plan, centered on the root fragment, zoom `1`, testing `pickPresented` before pointer input and in reverse order so the shared overview ranges build once), verifying zero extra frames, GPU reads or buffer writes.

Measure setup separately: the packed host index uses 3,808 and 340,568 bytes respectively, plus one ID reference and an anchor record per node. During map motion or handle drag, Workbench batches DOM reads before writes and reuses line endpoints on a stationary map. To verify idle, sample the frame ID, RAF requests and buffer writes over 300 ms using a timer after **IDLE 0 FPS**. These checks describe work and cache ownership; hardware frame times require a separate measurement.

## Move or swap nodes

Open `/?scene=placement&mode=plan&drawer=controls` or choose **Move or swap nodes** in **Controls**. In the 65-node Harbor grid, Gate and Pier stay fixed. All other nodes can move. Coordinates show the lower corner of a slot in world units relative to Harbor.

1. Start with **Reset placement** if you have saved edits. Select **A** at (1, 1) and choose **Link** to trace the route from `A.out` to **B**. Drag A over B at (3, 1). Wait for the two arrows. The status shows both destinations before release. Release to pin A at (3, 1). B takes (1, 1) and stays **Automatic**.
2. Zoom out to the overview, zoom back in and switch to **Isometric**. Selection follows A and Link follows both ends. Reopen the URL on the same origin. Check each node and choose **Undo**. Both return to their starting slots and automatic placement. Reopen again to check the restored positions.
3. In plan view, drag A to the free slot (5, 17) on the last row, below the gap between Gate and Pier. This move crosses a chunk boundary. Select B, choose **Choose destination**, point at A and wait for the arrows before clicking. Both nodes are now pinned. Reopen and undo to return A to (5, 17) pinned and B to (3, 1) automatic.
4. Try to drop B on Gate or Pier to see a refusal. A lane or an obscured target also blocks a drop. **Cancel** or Escape ends a pending gesture. With the drawer open, press Escape again to close it. **Reset placement** clears only this example's data.

The action buttons appear in **Controls** and stay available with the drawer closed. When **Undo** or **Reset placement** succeeds, keyboard focus returns to the graph. A refused command keeps focus on its button. On narrow screens, **Assets** shows the destination and any storage warning below the tabs. Switch to **Controls** or close the drawer to reach the buttons. Keep the node and destination clear of the heading and panels. Turn off **Edit placement** to pan from any node while viewing the same arrangement. Use `&lod=0` for direct rendering without adaptive detail. The other presets always use their own navigation controls.

Workbench saves the [accepted placement](engine.md#move-swap-and-restore-nodes) and latest move or swap together under `strategl.workbench.placement` in browser local storage. The URL carries the preset and viewing options. The data stays in this browser profile. An unreadable record, a different layout key or a stored position for Gate or Pier opens the original layout with editing disabled until an explicit reset. A mismatched undo record leaves the restored layout in place.

Use one tab for editing. Before saving or resetting, Workbench checks the record it last read or wrote. If the record has changed, Workbench leaves it intact. Reload to use the latest layout. Simultaneous writes can still race. A failed save shows **Unsaved changes** until a save or reset succeeds. Leaving or reloading the example discards unsaved changes.

## Edit a Mermaid flowchart

Open `/?scene=mermaid-flowchart&mode=plan&drawer=controls`. At 1280 × 720 the entire refund example fits beside the drawer at reading size. Follow **Expired?** to **Issue refund** or **Explain refusal**. Both routes end at **Notify buyer**.

1. Choose **Issue refund · C** under **Go to step**. Trace **No → C**, then **Yes → D**. **Clear** removes the accent.
2. In **Mermaid source**, replace `B -->|No| C[Issue refund]` with the following two lines and choose **Apply**.

   ```text
   B -->|No| X[Check order]
   X --> C[Issue refund]
   ```

3. The path clears. The selection and focus move with C. Trace **No → X** through C to the merge. **Yes → D** still goes directly from D to the merge. To see the order change, swap the two lines leaving B. The first exit goes on the left.
4. Append `E -.-> F[Finish]` and apply again. Focus returns to the source and the error identifies the unsupported line. Close the drawer and check the rejection notice below the drawing. Reopen **Controls**, change the arrow to `-->` and apply. Both paths now include **Finish**.

Typing keeps the installed sheet and its commands active. The footer distinguishes an unapplied draft, a rejection and a revision waiting for its first frame. A notification failure is reported separately. Each attempt reserves a new revision number, so numbers can skip. The usual drawer shortcuts leave text editing keys alone.

Use **Read plan** after zooming out. Choosing a step keeps both exits in view when the sheet fits. On smaller screens or wider sheets, the camera centers the chosen step at reading size. Pan to read text wider than the viewport. For a very long step ID, scroll within its button to read the full ID. On narrow screens, opening the metrics closes the drawer. Opening the drawer collapses the metrics.

Changing the theme or drawer preserves the source. If rendering fails or Workbench loses track of the installed sheet, copy your text from the read-only field in **Controls** before leaving. Leaving the preset discards the text, even when you use browser history. Each visit starts with the original example. The URL never includes your edits. After a rendering failure, reload the page to restart Workbench. See the [accepted syntax and graph limits](plan-diagrams.md#build-a-sheet-from-mermaid-text).

Cancelling while the benchmark loads leaves the path unchanged. Once measurements start, finishing or cancelling restores the last applied sheet and any draft with the path cleared. If the sheet cannot be restored, you can still copy the draft in **Controls**. Choose **Restore scene** to retry with the same revision and draft.

## Read a routed plan

Open `/?scene=routed-plan&mode=plan&drawer=controls`. At 1280 × 720, follow **Ready?** down to **Apply** or right to **Skip**. Both routes meet before **Record result** and continue to **Done**. Under **Trace path**, try **Yes**, **No** and **Clear**. Only the chosen branch and the common tail should light up.

Under **Go to step**, choose **Apply** with the pointer or keyboard. **Switch to B** widens the selected step to fit “Apply the reviewed changes” and moves the neighboring branch. Selection and focus stay on the same ID. The path clears. Switch back to A, choose **Skip**, then switch to B again. Its replacement, **Hold for review**, starts unselected. The [source strategy](../apps/workbench/src/routed-plan.ts) computes this geometry from the two input versions.

Drag to pan and scroll to zoom. Below 48 CSS pixels per unit, choose **Overview · Zoom in to read** or **Read plan** to restore reading size. On a small screen the camera centers the focused or selected step, or the first step if necessary. Use the step buttons to visit the rest. These reading commands collapse the metrics panel. The drawer closes if it would obscure the destination.

This preset always uses plan. Map names and edge routing controls apply again when you return to their maps. Running and cancelling the benchmark restores the current diagram revision with no path selected. Reloading or visiting the preset again starts at A. See the [diagram API](plan-diagrams.md) for admission limits and editing behavior.

## Review a DRAKON algorithm

Open `/?scene=drakon&mode=plan&drawer=controls` or choose **DRAKON · Review an algorithm**. Start in **Before** with the trace **Off**. Read the names from left to right. At **Retry?**, go down for **No** or turn right for **Yes**. The first path leads to **Process**. The second runs through **Wait** and returns to **Request**. Matching triangular flags mark that return. The accessible tree describes a branch name as a downward pentagon and an address as an upward pentagon. A crossbar closes each flag.

1. Choose **Late**. A request for A completes after you open B. **Show A** replaces B. Switch to **Guarded** and follow **Cancelled?** to **Discard A**. B stays visible. With **Inverted**, the answer changes but the path stays the same.
2. Try **Current** and **Retry**. Choose a numbered visit to center that step. In a short viewport, a question can sit above center to leave room for its lower answer. A repeated action appears twice in the list. Its line lights up once. **Off** clears the list and the accent.
3. Choose **Fit** for the whole sheet or **Read** for 48 CSS pixels per unit. In short windows, Fit can place the sheet beside the controls to give the branches more space. **Branch names** and **Addresses** work even with the trace off. Click or tap an address on the sheet. The **Follow to** button shows its destination in the top left, in place of the Workbench heading. Choose that button to jump to the branch name. To do this by keyboard, choose **Request** under **Branch names**, press Shift + Down three times, then Space, Tab and Enter. Keyboard navigation brings hidden steps and their answers into view. On a small screen, **Read** focuses on a step if the full sheet would overlap the controls. Only the **Follow to Process** command takes you from the selected address to the **Process** heading. Tree order and [spatial focus](picking-and-focus.md) are independent of execution order.
4. Try **Missing address** or **Unsupported loop**. Check the error and the name of the revision still on screen. In a short window, scroll the message independently of the controls. Select a valid source to continue.

The [structured input, rules and expected results](drakon.md) belong to the Workbench example. It uses local data and makes no map requests. Changing the source recomputes the current case. Switching presets or reloading starts a fresh visit at **Before** and **Off**. Returning from a benchmark keeps the edition and resets the trace and selection.

## Progressive opening

Open `/?scene=progressive-mixed&mode=plan&motion=reduce`. This small graph uses the packaged Worker. The graph status above the HUD shows the actual execution path. It can go straight from loading to ready if the full result arrives before the first frame. The root and the promoted tower are selectable during the overview. At full detail, compare `tower` in the nested branch and the wide `low` node. Both have a height envelope of four units and use different Prisms growth stages. Switch to isometric and inspect the same selection.

Choose **Progressive · Flat 100k** or open `/?scene=progressive-100k`. This uses the same edge-free input and 32,000-instance limit as **LOD · Flat 100k**. Workbench supplies its own module Worker using `installLayoutWorker` from `strategl/worker`. Both progressive presets hand the input directly to the engine. A startup failure switches execution to the main thread.

Pan or zoom while the graph opens. The **Assets** tab displays a status message while loading or overviewing and shows the specimen catalog once detail is ready. In **Controls**, choose **Revoke access** to clear the view and interaction state. Changing projection or theme keeps the view empty. **Reopen graph** supplies a fresh input and access version on the same canvas. The controls benchmark remains separate from the [cold opening measurements](opening-benchmark.md).

## Precomputed map

Open `/?scene=precomputed&mode=plan&drawer=controls` or choose **Precomputed map · Load regions**. Vite builds the 36-object `spatial-summaries` fixture in Node. Watch the network panel as you zoom. The HTML carries the root descriptor. Workbench fetches each required part at `/assets/precomputed/<partId>.bin`. The first interactive frame needs only the root. A close initial view can load more parts immediately.

Enter `n13` in **Map ID** and press Enter or **Go**. If the command succeeds while the form still has focus, Workbench moves browser focus to the graph. Press Space to select the target. Then go to `n1` and check that moving keyboard focus preserves selection. Try a container such as `A1`, zoom out and repeat in isometric view. The preset accepts `n0` through `n35` and containers `R`, `A`, `A1`, `A2` and `B`. A cold lookup fetches one `/assets/precomputed/location/<id>.json` file. A resident exact target needs no lookup.

To follow an edge, enter `n1` in **Map ID** and choose **List edges**. Select the `e13` row, then choose **Next page**. The first trace stays selected until you choose `e14` or **Off**. Alternatively enter `e14` in **Edge ID**, choose **Find edge** and select the result. The second link enters `n14.door14` from the right in plan view. The first enters `n13.door13` from above. When B is still loading both traces use the same entrance. **Last frame** reports the submitted path separately from the lookup result.

Use **Labels** to compare the same camera pose with and without text. While B is closed, look for its title “Север” at the center of the region. Once B opens, the title gives way to object names. At the initial 1280 × 720 view, the higher priority name “باب A14” wins the collision. Zoom in near `n14` to read “Маяк” on `n13` alongside it. The letter and digits in A14 read left to right. The map delivers all names in the binary parts. The `names` URL setting affects only the three local label presets.

Choose **Go to n14** to follow the selected endpoint. Listing `n14` instead lets you follow the incoming link back to `n1`. Edge files live under `/assets/precomputed/edges/`. Neither lookup changes the camera. Following a returned end uses its terminal directly. **Retry edges** repeats a failed lookup.

Closing the drawer preserves the page and trace. A pending lookup or jump continues, and you can check its result when you return to **Controls**. A jump that finishes after you leave the form keeps browser focus where you moved it. **Reopen map** cancels pending commands and clears the page, trace and results.

If a detail request fails, you can still use any visible ancestor. Restore connectivity and choose **Retry details** for the current view. The HUD refreshes map warnings when a frame is presented or a map state or error changes. A temporary limit during an outstanding request may appear only on the next update. **Reopen map** starts a fresh installation, including after an opening failure. You can change **Labels** while the root is loading or the map is unavailable. The first successful frame uses that setting. See the [map guide](precomputed-maps.md) for the host contract and [navigation benchmark](../apps/workbench/benchmark/README.md#navigating-precomputed-maps) for the million-object trials.

## Selectable spatial summaries

Open `/?scene=lod-regions&mode=plan&motion=allow&debug=none` with Prisms. Reverse a zoom before and after the midpoint. Watch the active side and submitted rows in **Performance and state**. A blend can exceed 154 rows in total while each view stays within the limit. Once settled the HUD returns to **IDLE 0 FPS**. Choose **Reduce** under **Reduced motion** for immediate changes or load `/?scene=lod-regions&mode=plan&motion=reduce`.

The two regions start as summaries at a pitch of 2 CSS pixels per world unit. At 1280 × 720, focus the surface and press Home and then `]` to focus L. Zoom in about twice over the center. L opens while R keeps its peak. Select an ordinary object in L. Press Escape once to clear focus, then pan slightly right. L retains its detail. Press End to focus the right peak. R opens and the left selection stays stored. Repeat with `mode=isometric`.

| Preset | Instance limit | What to inspect |
| --- | ---: | --- |
| `spatial-summaries` | 48,000 | Zoom out from the 36 objects to see the peaks in A1, A2 and B, then A and B, then the root. Zoom in to restore focus. |
| `lod-regions` | 154 | Two equally sized leaves compete for room. One opens at a time. |
| `lod-uneven` | 48,000 | Pan from a 9,000-object region to its one-object neighbor. The hidden region drops out of the expansion measure. |
| `lod-deep` | 48,000 | Follow 64 nested containers with extra siblings at every eighth level. |
| `lod-flat-100k` | 32,000 | At 1440 × 900, zoom to a pitch just above 3 near the center, pick an object, pan across group boundaries and return to the overview. |

The neighboring pair starts centered on the root. The other presets fit the root with 24 CSS pixels of padding. See [summary rules and measurements](spatial-summaries.md).

Switching to a different scene preset clears focus, selection and hover so a reused ID cannot highlight an unrelated object. Workbench clears these only after the engine accepts the replacement map and before showing its controls. If the engine rejects the map, zooming back in still returns keyboard focus to the original object.

Opening and closing a drawer preserves the camera and pending focus restoration. An Assets action can frame a resident object inside a closed region. Choosing a different specimen clears graph focus and cancels restoration while preserving the selection. Returning from a benchmark restores the overview.

## Inspect map labels

Open `/?scene=labels-sparse&mode=plan&night=0` at 1280 × 720 CSS pixels. Follow Bay Springs across the middle of the scene and Pier Way up the vertical corridor. Change to isometric view. The tower now covers the end of Bay Springs, so a plaque points to the middle of the street. Toggle **Labels** under **Controls** without moving the camera. Try `scene=labels-dense` and check the outline of West Quay, the stepped Town Hall and its route to the landing as you zoom. Some minor names stay hidden even where they would fit.

Add `&names=multilingual` to any of the three label presets. The names change while the geometry, priorities and initial camera stay fixed. Open `/?scene=labels-dense&names=multilingual&mode=plan&night=0` and look for the connected Arabic text next to Gate 12, the three Japanese characters along the vertical street and the color astronaut over the hall. Check the marks above the Cyrillic letters at the quay. The dynamic labels use the fonts available to the page. See [map font coverage](map-font.md) if a character is missing on your machine.

Open `/?scene=labels-regions&mode=plan&motion=allow&names=multilingual`. Zoom into the Chinese and Arabic region titles and reverse mid-transition. The active side supplies the titles or object names. Toggle **Labels** and reload to check the same dictionary with and without text.

Run `make test-webgl` for matched comparisons. The multilingual map tests save off/on PNG pairs at DPR 1 and 2, at 0, 40, 80, 120 and 160 ms. The camera moves from (16, 8) to (16.5, 8.5) at zoom 24 to 34 in plan and 48 to 68 in isometric view. The reversal tests save both sides of the midpoint. The route tests capture the same highlighted edge with names off and on. Run [make benchmark-labels](label-benchmark.md) for paired timings, storage and transfers.

## Reproduce a view

Copy the address bar to share the controls and the preset's initial framing. For example, open `/?scene=prisms-100&mode=plan&night=0&drawer=assets&previewTheme=light` to see the small scene in plan with the light gallery. Free camera movement, scroll position and pill expansion are local to the current view.

| Query | Values | Default |
| --- | --- | --- |
| `scene` | `prisms-100`, `prisms-10k`, `multi-footprint`, `labels-sparse`, `labels-dense`, `labels-regions`, `nested-graph`, `placement-modes`, `shared-corridors`, `placement`, `mermaid-flowchart`, `routed-plan`, `drakon`, `progressive-mixed`, `progressive-100k`, `precomputed`, `spatial-summaries`, `lod-regions`, `lod-uneven`, `lod-deep`, `lod-flat-100k`, `far-coords` | `prisms-10k` |
| `placement` | `separated`, `continuous`, `docked` on `placement-modes` | `separated` |
| `mode` | `isometric`, `plan` | `plan` for `mermaid-flowchart`, `routed-plan` and `drakon`, `isometric` otherwise |
| `pack` | `prisms` | `prisms` |
| `drawer` | `closed`, `assets`, `controls` | `closed` |
| `night`, `mono` | `1` or `0` for dark theme and monochrome respectively | `1`, `0` |
| `labels` | `1` shows eligible names on label presets, `placement` and `precomputed`, `0` hides them | `1` |
| `edit`, `lod` | `1` or `0` for editing and adaptive detail on `placement` | `1`, `1` |
| `names` | `base` or `multilingual` on label presets | `base` |
| `motion` | `system`, `reduce`, `allow` | `system` |
| `preview` | `iso`, `plan`, `both` | `both` |
| `previewTheme` | `inherit`, `dark`, `light` | `inherit` |
| `lit` | `1` enables emission, `0` uses normal lighting | `0` |
| `debug` | Comma-separated subset of `footprint,ports,origin` or `none` | `ports` |

Invalid and repeated parameters fall back to their individual defaults.

## Verify the build

Run `make test` for deterministic fixtures, URL parsing, metric boundaries and the public-import check. Run `make test-webgl` for library and app browser tests. After the pinned image and dependencies are available, the browser suite runs offline with SwiftShader and read-only baselines. It checks real input and projection changes, camera-only buffer writes, context recovery, idle rendering and specimen pixels.

Each group builds the same production app. Local runs check declarations and browser types for any selection. In CI the `workbench` job runs these shared checks once. Playwright discovers new tests under `apps/workbench/webgl` automatically. Only the file name determines the group, even in nested directories.

| Local command | Test files |
| --- | --- |
| `make test-webgl group=benchmark` | `workbench-benchmark.spec.ts`, including all five 120-frame trajectories on the 10k scene |
| `make test-webgl group=workbench` | All other files starting with `workbench-`, including visual regressions |
| `make test-webgl group=engine` | All remaining test files |

Use `make test-webgl WEBGL_OPTIONS='--grep @snapshot'` for visual comparisons across all groups. Preview them with `make test-webgl WEBGL_OPTIONS='--grep @snapshot --list'`. To focus on specific files locally, run `make test-webgl snapshot_options='runtime-pyramid workbench-precomputed'`.

In CI the Workbench job checks that the three groups cover the full suite exactly once. Each browser job compares its execution report with full discovery on that runner. A missing, skipped, repeated or unexpected test fails the job. CI rejects focused tests, custom filters and snapshot updates.

For an intentional visual change, run `make update-workbench-snapshots`, inspect the changed PNGs in `apps/workbench/webgl/baselines`, then rerun `make test-webgl`. Actual and diff images from failed comparisons go under `.artifacts/webgl/`. The update target uses the same pinned browser, viewport and device scale as the comparison.

## Measure performance

Run `make benchmark-placement placement_smoke=1` for a quick functional comparison or `make benchmark-placement` for the full [placement benchmark](placement-benchmark.md).

Use [M1 verification](m1.md) for combined navigation, displayed startup and transition-enabled frame timing. The Controls benchmark below uses the original direct scene.

**Run benchmark** in Controls starts three fresh 10k warm initializations and five 120-command camera trajectories on the current context. The app closes the drawer and clears interaction highlights for the run, then restores the selected preset and controls with the camera fitted. If Workbench cannot reinstall a local scene, it clears the temporary one. Choose **Restore scene** to retry or select another preset. **Download report** saves the measurements, environment and completion status. A cancelled run retains its completed measurements.

A warm initialization spans main-thread graph construction, snapshot packing, scene installation with buffer upload, camera fit and submission of the first frame. Each trajectory reports p50, p95 and maximum intervals between successive successful draw submissions. It also reports CPU frame preparation, runtime frame-start intervals, upload counts and detail level. Submission timing includes main-thread work and scheduling. GPU completion is asynchronous.

The headless suite validates the runner and its invariants. At DPR 2, all three warm runs must finish under 150 ms and p95 must be at most 16.6 ms in **each** pan, zoom and projection-switch series. Run the [hardware benchmark](../apps/workbench/benchmark/README.md) on a desktop or laptop to verify those thresholds for its active GPU and record the machine and display profile.

## Transition measurements

Run `make benchmark-detail detail_width=640` for the [timing and memory protocol](../apps/workbench/benchmark/README.md#local-detail-transitions) and raw JSON. This historical sample predates the bounded far grid and used build `589263d`, Chromium 156.0.8078.80 with ANGLE SwiftShader, 640 × 360 CSS and backing pixels, DPR 1, dark Prisms and no debug overlays. The 10k Controls benchmark uses reduced motion and stays separate.

Each row covers all successful frames after warmup, from the first command through idle. The second frame count is the reduced-motion control. Each interval starts at a mixed frame and ends at the next continuous frame. The two nearest-rank p95 values use the engine and submission callback clocks, respectively. A, B and total are independent maxima in submitted rows across mixed frames.

| Scene | View | Frames allow / reduce | Interruptions | Intervals | p95 ms frame / submission | Max A / B / total | Peak GL bytes | Sampled JS heap MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| lod-regions | plan | 134 / 22 | 4 | 104 | 40.5 / 40.6 | 140 / 140 / 268 | 4,599,872 | 8.3 |
| lod-regions | isometric | 126 / 22 | 4 | 96 | 40.6 / 40.8 | 144 / 144 / 274 | 4,599,872 | 8.4 |
| spatial-summaries | plan | 221 / 24 | 4 | 181 | 24.3 / 24.6 | 218 / 218 / 292 | 4,477,864 | 7.3 |
| spatial-summaries | isometric | 214 / 24 | 4 | 174 | 41.8 / 41.9 | 290 / 290 / 364 | 4,477,864 | 7.4 |
| lod-flat-100k | plan | 16 / 8 | 0 | 6 | 178.7 / 178.0 | 1,927 / 7,303 / 9,230 | 65,008,544 | 254.7 |
| lod-flat-100k | isometric | 12 / 8 | 0 | 2 | 316.4 / 313.7 | 2,616 / 9,960 / 12,576 | 65,008,544 | 298.4 |

The 100k pan checks coverage and budget. See [current grid measurements](spatial-summaries.md#grid-measurements) for the bounded grid. In this earlier build the single overview submitted up to 26,933 rows in plan and 26,935 in isometric. The mixed sample sizes are too small to characterize latency. At 1280 × 720 the four main timing runs captured 267 intervals with p95 between 76.0 and 107.2 ms. The 100k isometric memory replay missed every mixed frame after warmup at that size, so the runner rejected the series. The table uses a complete repeat at 640 × 360. None of these timings establish hardware frame rates. Each side stayed within its cap of 154, 48,000 or 32,000 rows, respectively. Warm replays recorded zero chunk uploads and zero attribute upload bytes.

Separate replays tracked simultaneous logical GL storage with three bytes per D24 pixel. Peak growth over a warm single view was 1,845,504 bytes for the neighbors and 1,843,200 elsewhere. The extra RGBA16F color alone accounted for 1,843,200 bytes. Repetition after warmup did not increase the peak. The transition controller adds four level arrays with one byte per region in each, totaling 12, 20 and 8,588 bytes across the respective scenes. JS lists, the page and the recorder contribute to the observed heap peak sampled via `performance.memory.usedJSHeapSize` at each successful frame. These peaks have distinct scopes and cannot be added to estimate VRAM or RSS.
