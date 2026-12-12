# ADR 04 — Spatial summaries and LOD transitions

**Recommended for M1** · [Issue #10](https://github.com/docouno/StrateGL/issues/10) · 12 December 2026

Use **instanced massing blocks** in both projections and **one pooled full-viewport color target** for a short linear cross-fade. Start at **69 CSS pixels** across the longer footprint axis, collapse below **58.65** and budget **64,000 visible instances per endpoint**. These are starting values for this fixture. The [mounted grid measurements](../spatial-summaries.md#grid-measurements) use the visible child extent or slot pitch and account for every main-view pass. The transition experiment remains separate.

Compare the two formats in [Workbench](../workbench.md) at `/?spike=lod`. See [the measurements and reproduction steps](lod/evidence.md) for all 64 cases and [ADR 03](003-recursive-packing.md) for the corresponding layout study.

## What changes on screen

![Prisms at the same camera. Instanced blocks on the left and a density plate on the right.](lod/summary.png)

The plate preserves the major streets and selected towers but turns the rest of the isometric district into a flat field. Blocks retain differences between high and low neighbourhoods. In [light plan view](lod/plan.png) the plate is calmer, especially at the smallest scales. Blocks preserve gaps between groups of roofs and share a geometry path with [coarse detail](lod/coarse.png). Choose one representation until a measured memory or draw limit justifies the extra atlas path.

- Compute a bounded grid from the footprint aspect ratio, with at most 16 bins per axis. Store occupancy and mean height per occupied bin. Narrow the blocks at the arterial gaps. Retain the tallest actual leaf, or four for districts at least 40 cells wide. Encode block footprint and height as instance transforms, density and height as tint. In plan use flat quads and draw peaks first at a depth tie. A collapsed district is one volume batch, including peaks.
- The alternative bakes the same statistics into a 32×32 atlas region per district. One shallow plate and the promoted peaks use per-instance material regions in one draw. This reduces the combined far-view rows from 10,976 to 1,226. It requires theme-dependent pixels and loses most of the height signal.
- The experiment uses the compiled Prisms coarse shell and plan template. The second pack replaces the material on the shell's face quads with a synthetic roof texture. [Close view](lod/detail.png) shows what the texture actually resolves to. This covers opaque textured faces. Cutout sprites, billboard sorting, mip selection and real art still need their own checks. The arterial positions come from the fixture's regular street grid. M1 must take real corridors from the layout producer.

## Transition choice

![Midpoint on identical block endpoints. Linear composite on the left and Bayer on the right.](lod/midpoint.png)

Render the complete outgoing and incoming visible sets with independent depth clears, including unchanged neighbours. Use one depth range and reference origin across both. Mix premultiplied linear colors once before sRGB encoding. Keep one extra color attachment per context generation, sharing the depth buffer sequentially. At 2560×1440 the incremental storage is **28.125 MiB** for RGBA16F or **14.063 MiB** for SRGB8_ALPHA8. Start with a **180 ms** fade for a settled change. Tune duration and interruption handling with real input.

| Candidate | Highest GPU p95 | Highest submission interval p95 | Observation |
| --- | ---: | ---: | --- |
| Full viewport | 2.756 ms | 8.8 ms | Smooth midpoint, simplest bounds contract |
| Scissored union | 2.681 ms | 8.5 ms | Same pixels, same allocation, inconsistent timing advantage |
| Complementary 4×4 Bayer | 2.088 ms | 8.5 ms | Retains opaque coverage but the screen grid cuts across diagonal streets |
| Hard swap | 2.755 ms | 8.6 ms | One endpoint, visible change in roof texture and silhouette |

Values are **maxima of separate p95s** over 16 cells each on one RTX 3070. Even a small mask still submits all the second endpoint's geometry. For the main isometric transition the conservative box fills the screen. The timings do not establish a stable speed ranking. Keep scissoring as an option for a demonstrably fill-limited adapter. If the second target cannot be afforded, prefer a hard swap for reduced motion and benchmark Bayer on the target device before accepting its grain. [Textured midpoint and swap](lod/roofs.png) show why the hard cut is risky even at 3 px/cell.

The sentinel test excludes leakage from hidden surfaces and the 0.75 alpha dip **where both endpoints cover the pixel**. At a changing silhouette, one endpoint may legitimately expose a street. A linear mix softens that boundary. The experiment makes no claim that arbitrary silhouette changes will be imperceptible.

## Selection and load

1. Cull world bounds including peak height with the public camera. Compare `camera.cellPitchCss(max(width, depth))` with 69 for a closed node and 69 × 0.85 for an open one. A 200×200 root opens at 0.345 CSS px/cell, a 23×23 block at 3 and a 6×6 sibling at 11.5. Both giant neighbours can expand in one frame. DPR only sizes the drawing buffer.
2. Reserve visible root summaries. Account for eligible previously open subtrees first, then consider new expansions. Within each group, rank by descending span, then ascending projected distance to the viewport centre **before zoom scaling**, then stable ID. Exchange a summary for all its visible children or all its coarse rows atomically. Before admitting new detail, reserve the greater of 2% of the cap and the cost of hidden summaries just beyond the viewport. The strip extends 1 CSS pixel plus 1.1% of the longer viewport dimension on each edge, enough for a centred zoom-out of about 2%. Charge these rows without drawing them. Retained detail may use this headroom. Keep the summary when the exchange would exceed budget. Continue with cheaper candidates.
3. At 3 px/cell the 48k trial deferred 50 expansions with blocks in each projection. The 64k budget admitted all visible candidates on the measured path. A two-endpoint pass can submit up to 128k rows, with **87,569** observed. This reservation bounds the workload. Hardware limits vary by device. A root set that alone exceeds the cap needs a coarser parent. The harness explicitly rejects it.

## Scope of the decision

Use these results to groom summary generation, retained chunk ownership and camera-driven selection. Keep the comparison factory experimental. The [mounted engine](../spatial-summaries.md#interrupting-a-transition) now handles retargeting, newly visible areas and interaction ownership. See [Workbench](../workbench.md#transition-measurements) for separate runtime measurements. The live comparison restarts from the previous target on rapid changes. The timing sweep isolates a single transition with warmed resident data. Revisit the choice if representative integrated GPUs miss the 16.6 ms target, the spare attachment strains memory, or real layouts and sprite silhouettes break the continuity seen here.

[Protocol](lod/protocol.md) · [Measurements, tests and reproduction](lod/evidence.md) · [Per-frame samples](lod/timings.json)
