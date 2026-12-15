# Map font

Map labels use the upright [Noto Sans 2.015](https://github.com/google/fonts/tree/2984c575fdce412ee02b2baaba67672b9a9434d8/ofl/notosans) Regular instance (weight 400, width 100). The embedded atlas and measurements are derived font data under the [SIL Open Font License 1.1](../packages/strategl/src/labels/OFL.txt). Copyright 2022 The Noto Project Authors. The package and the production Workbench both include the notice and license in `dist/OFL.txt`. The package metadata lists both MIT for the code and OFL-1.1 for the font data. Retain them when redistributing the embedded data.

The root module includes the data even when a mounted scene has no labels. The 232 × 232 atlas is stored as base64 RGB. The first draw that needs it decodes a shared 215,296-byte RGBA array. Each renderer uploads its own linear RGBA8 copy with no mipmaps. Measurement initializes 21,470 bytes of shared tables (95 × 9 float32 values and 95 × 95 signed 16-bit pair adjustments). These counts exclude the encoded module, temporary storage, per-label geometry and runtime overhead.

The atlas covers U+0020 through U+007E. A space advances the pen without a quad. A single unsupported character suppresses the entire visual label. The coordinates start at the top left. The generator normalizes UVs and centers the vertical span of all glyph quads on the line, placing the baseline 0.25 em below center. Each string's horizontal extent includes both the pen advance and the full quads. Pair adjustments come from the same font's GPOS data. The engine retains the measured bounds and glyph count per name. Only accepted names expand into individual glyphs, reusing storage sized for the longest visible line.

## Reproducing the asset

Only font maintainers need these tools. Normal builds and clients use the checked-in module offline. The reference build used Linux x86-64, GCC 13.3, CMake 3.31.6, FreeType 2.13.3 and [msdf-atlas-gen 1.4](https://github.com/Chlumsky/msdf-atlas-gen/tree/v1.4) with its pinned msdfgen 1.13 submodule. Use Python 3.12 with `uharfbuzz==0.52.0` for the offline pair extraction. Start at the repository root with FreeType development headers installed.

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
sha256sum NotoSans.ttf atlas.rgb font-data.ts
cmp font-data.ts "$root/packages/strategl/src/labels/font-data.ts"
```

[The generator](../packages/strategl/tools/map-font.py) uses a tight square pack at 24 texels per em with a six-texel distance range, zero inner and one texel of outer padding, vertical pixel alignment, seed zero and one thread. A change to the input, metrics or packing warrants a new visual inspection.

| File | SHA-256 |
| --- | --- |
| `NotoSans.ttf` | `bfb7bb691513f12e734dc346c03a03f784912432d7e3fa8e56efcf906fe86b3d` |
| `atlas.rgb` | `41822ddeec2d1638c3e3ac60d490134272ef316fc8e9d7d112698b9a92cd74cd` |
| `font-data.ts` | `f2cb54d5a71069083bc2ded37f8735fbc7ee0ab3999f0321f81f3b1166cfab78` |
