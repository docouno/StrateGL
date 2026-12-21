# Map font

## Embedded MSDF

Labels consisting entirely of U+0020–007E, U+0400–045F and U+0490–0491 use the upright [Noto Sans 2.015](https://github.com/google/fonts/tree/2984c575fdce412ee02b2baaba67672b9a9434d8/ofl/notosans) Regular instance (weight 400, width 100). This includes printable ASCII, basic Cyrillic and names mixing the two scripts. The embedded atlas and measurements are derived font data under the [SIL Open Font License 1.1](../packages/strategl/src/labels/OFL.txt). Copyright 2022 The Noto Project Authors. The package and the production Workbench both include the notice and license in `dist/OFL.txt`. The package metadata lists both MIT for the code and OFL-1.1 for the font data. Retain them when redistributing the embedded data.

[Plan diagrams](plan-diagrams.md#reserve-space-for-reading) use only this embedded repertoire. They reserve their text area during layout and prepare all required glyphs on installation. The dynamic font rules below apply to map labels.

A space advances the pen without a quad. The line includes both the advance and the full glyph fields, with normalized UVs from the top left. Its nominal height is 31/24 em. Tall accents such as those in U+0400 extend the bounds symmetrically while the baseline stays 0.25 em below center. The engine retains measured bounds and a glyph count per name. For map labels, only accepted names expand into glyphs, reusing storage sized for the longest visible line.

The root module includes the encoded data even when a mounted scene has no labels. Only the measurement tables enter `strategl/layout`. The two generated files occupy 497,167 bytes (183,159 bytes with GNU `gzip -9 -n`). The 336 × 336 atlas is stored as base64 RGB. The first draw that needs it decodes a shared 451,584-byte RGBA array using a temporary 338,688-byte binary string. Each renderer uploads its own linear RGBA8 copy with no mipmaps. Measurement initializes 81,446 bytes of shared tables (193 × 9 float32 values and 193 × 193 signed 16-bit adjustments). A 15,328-byte temporary array stores the 1,916 nonzero pairs as 32-bit indices and deltas. These counts exclude per-label geometry and runtime overhead.

## Host fonts and text shaping

Set the map container’s CSS `font-family` before mounting. The first dynamic measurement captures the computed family list of the mounted surface, falling back to `sans-serif`. The library uses normal weight and style. The host supplies coverage through its own fonts and the system, including color emoji. The library ships no font loader. Rendering can differ between machines. A successful font load does not guarantee that the face covers every character.

Dynamic names use a detached canvas from the surface document only for measuring and rasterizing text. The engine draws the scene in WebGL. It uses two texels per CSS pixel at every device pixel ratio. Titles use 36 texels per em, other labels use 32. The protected rectangle includes pen advance, actual ink on either side of the baseline, overhangs and the halo. A transparent border isolates each raster from its neighbors.

- Simple Han, kana and Hangul syllables (U+4E00–9FFF, U+3041–3096, U+30A1–30FA and U+AC00–D7A3) can share monochrome signed distance fields by character and size. For multiple characters the engine compares the advances, ink extents and rendered mask with the whole line. A difference of more than one texel in the measurements or a different mask selects whole-line rendering.
- Other dynamic names are shaped as one line. The first strong character sets direction as in HTML `dir=auto`, with left-to-right as the default. The browser handles joining, bidirectional ordering, combining marks, variation selectors and emoji sequences. The RGBA page preserves intrinsic colors and stores premultiplied linear channels. It distinguishes exact strings, sizes and ink colors. Light and dark themes share the same memory allowance.

Owners with the same dynamic name and size share measurements per font revision. They retain separate anchors and placement history. The engine first checks whether the bounds of the whole line can fit. Only then does it compare masks for a possible split and recheck placement using the final bounds and glyph count. If the browser cannot create a 2D context or reports its loss, the engine can still draw cached glyphs. A temporary read failure affects all owners of that run or glyph at that size in the current frame. The engine retries on the next requested frame.

A pending face may initially use a system fallback. When a face in the captured stack succeeds or fails, the next visible label frame remeasures current dynamic names as needed and rechecks placement. While labels are hidden, a font change alone requests no frame. A frame also checks for replacement, removal or changes to the descriptors of loaded faces, including their Unicode ranges, even if the document’s font count stays the same. Even equal widths can yield different pixels. Only changed pixels require new transfers for resident entries. The engine does not track arbitrary changes to container CSS after capturing the stack.

## Admission and memory limits

Each engine allocates pages on demand. The GPU limits are 1 MiB for the base atlas, 1 MiB for a 1024 × 1024 R8 page and 4 MiB for a 1024 × 1024 RGBA8 page. A glyph occupies one 64 × 64 cell. A shaped line takes adjacent cells within one row. Each dynamic page holds at most 256 entries. A frame pins all the entries needed for its accepted names across both passes. Before reading any missing glyph or run pixels, the engine checks whether the entire name can fit alongside the pinned entries. Other entries are evicted in least-recently-used order. [Hiding labels](engine.md#map-labels) leaves glyphs and runs eligible for reuse. Removing the last owner of a string releases its run entries, including when a map part leaves the cache while text is hidden. Replacing or revoking a map or scene snapshot releases all remaining runs, even if the new scene repeats a name. Individual characters can stay cached. After context loss the engine repopulates GPU pages from the current demand.

The limit for dynamic text is 1,024 UTF-16 code units per name and one row including borders. If the context is unavailable, the raster is empty or unsafe, or the whole name cannot fit, the engine omits the visual name. There is no truncation, wrapping or scaling to fit. Supply accessible names separately via [the engine API](engine.md#map-labels).

The 8 MiB CPU limit counts the shared decoded base once per engine, both dynamic page mirrors, one 1024 × 64 canvas, temporary image reads, the base decoder, a reusable R8 workspace for staging a complete word and the distance transform buffers. It describes logical storage and excludes browser font memory, garbage awaiting collection and driver allocations. Keys reference at most 262,144 UTF-16 code units for runs. A snapshot stores its supplied names. A precomputed map stores owners only for installed parts. Owners within one installation share base font metrics by exact text and platform metrics by text and font size. The packet cache charges the encoded names separately from the pixel budget. Each submitted instance uses 44 bytes before capacity rounding. See the [benchmark procedure](label-benchmark.md) for measurements and eviction checks.

## Reproducing the asset

Only font maintainers need these tools. Normal builds and clients use the checked-in modules offline. The reference build used Linux x86-64, GCC 13.3, CMake 3.31.6, FreeType 2.13.3 and [msdf-atlas-gen 1.4](https://github.com/Chlumsky/msdf-atlas-gen/tree/v1.4) with its pinned msdfgen 1.13 submodule. Use Python 3.12 with `uharfbuzz==0.52.0` for the offline pair extraction. Start at the repository root with FreeType development headers installed.

```sh
root=$PWD
mkdir -p .artifacts/map-font
cd "$(mktemp -d .artifacts/map-font/run.XXXXXXXX)"
git clone --branch v1.4 --depth 1 --recurse-submodules https://github.com/Chlumsky/msdf-atlas-gen.git
cmake -S msdf-atlas-gen -B build -DCMAKE_BUILD_TYPE=Release \
  -DMSDF_ATLAS_USE_VCPKG=OFF -DMSDF_ATLAS_USE_SKIA=OFF \
  -DMSDF_ATLAS_NO_ARTERY_FONT=ON -DMSDFGEN_DISABLE_PNG=ON
cmake --build build -j2
curl -fLsS 'https://raw.githubusercontent.com/google/fonts/2984c575fdce412ee02b2baaba67672b9a9434d8/ofl/notosans/NotoSans%5Bwdth,wght%5D.ttf' -o NotoSans.ttf
PATH="$PWD/build/bin:$PATH" python3 "$root/packages/strategl/tools/map-font.py"
sha256sum NotoSans.ttf atlas.rgb font-data.ts font-metrics.ts
gzip -9 -n -c font-data.ts font-metrics.ts | wc -c
cmp font-data.ts "$root/packages/strategl/src/labels/font-data.ts"
cmp font-metrics.ts "$root/packages/strategl/src/labels/font-metrics.ts"
```

[The generator](../packages/strategl/tools/map-font.py) uses a tight square pack at 24 texels per em with a six-texel distance range, zero inner and one texel of outer padding, vertical pixel alignment, seed zero and one thread. A change to the input, metrics or packing warrants a new visual inspection.

The generator checks nominal glyph IDs, advances, coverage and ink inside each field. HarfBuzz extracts GPOS kerning with localized substitutions disabled. Cyrillic pairs and adjacent punctuation use the Cyrillic script. Other pairs use Latin, except for letters from different scripts, which receive no adjustment. The generator rejects substitutions and position changes that cannot be represented by a change in the first glyph's advance.

| File | SHA-256 |
| --- | --- |
| `NotoSans.ttf` | `bfb7bb691513f12e734dc346c03a03f784912432d7e3fa8e56efcf906fe86b3d` |
| `atlas.rgb` | `5f3fb02d8e35bee4296891999049d6ce749a5049c19335e137e4bf19ca004d05` |
| `font-data.ts` | `535d753ecb2ef66d29cf709a70fab1d542089831a07fffc98616097efcf7b5ea` |
| `font-metrics.ts` | `a662df818b742e28994d4099b3839188b5189a1fdcbe797407454a674b0974a8` |
