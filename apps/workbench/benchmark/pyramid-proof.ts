import assert from 'node:assert/strict';
import type { ViewMode } from 'strategl';
import type { PyramidPart } from 'strategl/layout';

// Install before the timed import. A visible window on a second monitor
// can lose and regain focus without ever becoming hidden.
export function monitorDisplay() {
  let interrupted = document.hidden || !document.hasFocus();
  function interrupt() {
    interrupted = true;
  }
  window.addEventListener('blur', interrupt);
  document.addEventListener('visibilitychange', interrupt);
  Object.defineProperty(window, 'displayInterrupted', {
    get: () => interrupted || document.hidden || !document.hasFocus(),
  });
}

interface Pixel {
  x: number;
  y: number;
}

// Both cameras are affine. The measured projections of the root corners
// supply the basis, including the actual fit and the selected projection.
export function blockSamples(part: PyramidPart, corners: Pixel[], expanded: boolean) {
  const { minU, minV, maxU, maxV, maxHeightZ } = part.summary.bounds;
  const visible = expanded ? part.children : [part];
  function project(u: number, v: number, z: number): Pixel {
    function axis(key: keyof Pixel) {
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
            points.push(project(u + j * runs[i + 4]!, v, blockHeight));
          }
        }
      }
    }
    return points;
  });
}

export function checkCapture(mode: ViewMode, rgb: number[], blocks: number[][][]) {
  // Dark Prisms uses a gray indicator, a turquoise plan tile and a lit
  // isometric roof. Allow filtering around the indicator at small scales.
  // The unlit outline (#e1e9f0), white shell and blue blocks are distinct.
  const low = Math.min(...rgb);
  const high = Math.max(...rgb);
  const neutral = low >= 120 && high <= 165 && high - low <= 8;
  // The roof uses the outline material under the fixed isometric light.
  const face = mode === 'plan' ? [81, 204, 195] : [214, 221, 228];
  assert.ok(
    rgb.length === 3 && (neutral || face.every((channel, i) => Math.abs(channel - rgb[i]!) <= 5)),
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
