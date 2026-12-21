import assert from 'node:assert/strict';
import type { ViewMode } from 'strategl';
import type { PyramidPart } from 'strategl/layout';

interface Pixel {
  x: number;
  y: number;
  noPixelCenter?: true;
}

// For an axis-aligned rectangle the closest pixel center on each axis
// determines whether any pixel can sample the rectangle at this scale.
export function coversPixelCenter(center: number, span: number) {
  return Math.abs(Math.floor(center) + 0.5 - center) <= span / 2;
}

// Both cameras are affine. The measured projections of the root corners
// supply the basis, including the actual fit and the selected projection.
export function blockSamples(
  part: PyramidPart,
  corners: Pixel[],
  expanded: boolean,
  planAtDprOne = false,
) {
  const { minU, minV, maxU, maxV, maxHeightZ } = part.summary.bounds;
  const visible = expanded ? part.children : [part];
  function project(u: number, v: number, z: number): Pixel {
    function axis(key: 'x' | 'y') {
      const start = corners[0]![key];
      return (
        start +
        ((u - minU) / (maxU - minU)) * (corners[4]![key] - start) +
        ((v - minV) / (maxV - minV)) * (corners[2]![key] - start) +
        (maxHeightZ ? (z / maxHeightZ) * (corners[1]![key] - start) : 0)
      );
    }
    return { x: axis('x'), y: axis('y') };
  }
  return visible.map(({ summary }) => {
    const { fragment, cells } = summary;
    const points: Pixel[] = [];
    for (const cell of cells) {
      if (!cell.blockCount) {
        continue;
      }
      const { runs, peakOffset, blockHeight } = cell;
      let row = 0;
      for (let i = 0; i < runs.length; i += 6) {
        const u = fragment.u + runs[i]! + runs[i + 2]! / 2;
        const v = fragment.v + runs[i + 1]! + runs[i + 3]! / 2;
        for (let j = 0; j < runs[i + 5]!; j++, row++) {
          if (row !== peakOffset) {
            const point = project(u + j * runs[i + 4]!, v, blockHeight);
            if (planAtDprOne) {
              const width =
                (Math.abs(corners[4]!.x - corners[0]!.x) * runs[i + 2]!) / (maxU - minU);
              const height =
                (Math.abs(corners[2]!.y - corners[0]!.y) * runs[i + 3]!) / (maxV - minV);
              if (!coversPixelCenter(point.x, width) || !coversPixelCenter(point.y, height)) {
                point.noPixelCenter = true;
              }
            }
            points.push(point);
          }
        }
      }
    }
    return points;
  });
}

// A small peak can put the exact click pixel on the filtered boundary
// between the gray signal and the tinted face. The two textures share UVs.
// Interpolate linear albedo and mask with the same weight before lighting.
function filteredSignal(mode: ViewMode, rgb: number[]) {
  const linear = (byte: number) => ((byte / 255 + 0.055) / 1.055) ** 2.4;
  const tint = (mode === 'plan' ? [81, 204, 195] : [225, 233, 240]).map(linear);
  const light = mode === 'plan' ? 1 : 0.4 + 1.2 / Math.sqrt(6);
  for (let i = 0; i <= 255; i++) {
    const t = i / 255;
    const base = linear(144) * (1 - t) + t;
    if (
      tint.every((channel, k) => {
        const value = light * base * (1 - t + t * channel);
        const encoded = 255 * (1.055 * value ** (1 / 2.4) - 0.055);
        return Math.abs(rgb[k]! - encoded) <= 2;
      })
    ) {
      return true;
    }
  }
  return false;
}

export function checkCapture(mode: ViewMode, rgb: number[], blocks: number[][][], dpr = 2) {
  // Dark Prisms uses a gray indicator, a turquoise plan tile and a lit
  // isometric roof. Allow filtering around the indicator at small scales.
  // The unlit outline (#e1e9f0), white shell and blue blocks are distinct.
  const low = Math.min(...rgb);
  const high = Math.max(...rgb);
  const neutral = low >= 120 && high <= 165 && high - low <= 8;
  // The roof uses the outline material under the fixed isometric light.
  const face = mode === 'plan' ? [81, 204, 195] : [214, 221, 228];
  assert.ok(
    rgb.length === 3 &&
      ((dpr === 1 && filteredSignal(mode, rgb)) ||
        neutral ||
        face.every((channel, i) => Math.abs(channel - rgb[i]!) <= 5)),
    'No visible Prisms peak at the click pixel: ' + rgb.join(','),
  );
  assert.ok(blocks.length, 'Missing overview regions');
  return blocks.map((samples, region) => {
    // All fixtures have residual blocks in every displayed region. A few
    // centers can fall under a taller object or round onto a subpixel gap.
    const matched = samples.filter(
      ([r, g, b]) => r! >= 85 && g! >= 85 && b! >= 125 && b! - r! >= 28 && b! - g! >= 12,
    ).length;
    assert.ok(
      samples.length && matched >= 0.95 * samples.length,
      'Missing summary blocks in region ' + region + ' (' + matched + '/' + samples.length + ')',
    );
    return { sampled: samples.length, matched };
  });
}

// Count logical rows of the mounted cut from the same bounded packet.
// Technical groups carry no slots. A peak repeated by an ancestor still
// has one object anchor, address and input slot. Each uploaded page has
// one render anchor, including pages for the other projection.
export function clientRecords(part: PyramidPart, chunkUploads: number) {
  const regions = [part.summary, ...part.children.map((entry) => entry.summary)];
  const primaries = regions.filter((summary) => summary.kind === 'primary');
  const ids = new Set(part.objects.map((object) => object.id));
  for (const { peak } of regions) {
    if (peak) {
      ids.add(peak.id);
    }
  }
  const slots = primaries.length + ids.size;
  // Ground splits an axis only when its span loses Float32 precision.
  const spans = (n: number) => (Math.fround(n) === n ? 1 : 2);
  const groundRectangles = primaries.reduce(
    (n, { fragment }) => n + spans(fragment.spanU) * spans(fragment.spanV),
    0,
  );
  const { levelCount, nodeCount, leafCount } = part.index;
  return {
    index: { levels: levelCount, nodes: nodeCount, leaves: leafCount },
    regions: regions.length,
    primaries: primaries.length,
    objectAnchors: ids.size,
    addresses: ids.size,
    renderAnchors: chunkUploads,
    groundRectangles,
    perimeterSegments: 4 * primaries.length,
    inputSlots: slots,
    inputParentSlots: 2 * slots,
  };
}
