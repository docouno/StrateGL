import type { MaterialAtlas, MaterialRegion } from '../render/backend.js';
import type { WorldMaterials } from './types.js';

export function check(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new RangeError(message);
  }
}

export function addId(ids: Set<string>, id: string, context: string): void {
  check(
    typeof id === 'string' && id.trim().length > 0 && !ids.has(id),
    `Invalid or duplicate ID "${id}" in ${context}`,
  );
  ids.add(id);
}

function isBytes(value: Uint8Array): boolean {
  return (
    ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]'
  );
}

/** Pack equal-sized material tiles in declaration order. */
export function createMaterialAtlas({
  tileWidth,
  tileHeight,
  tiles,
}: WorldMaterials): MaterialAtlas {
  check(
    Number.isSafeInteger(tileWidth) &&
      tileWidth > 0 &&
      Number.isSafeInteger(tileHeight) &&
      tileHeight > 0 &&
      tiles.length > 0,
    'Expected positive material tile dimensions and at least one tile',
  );
  const columns = Math.min(
    tiles.length,
    Math.ceil(Math.sqrt((tiles.length * tileHeight) / tileWidth)),
  );
  const width = columns * tileWidth;
  const height = Math.ceil(tiles.length / columns) * tileHeight;
  const pixels = width * height;
  check(Number.isSafeInteger(pixels * 4), 'Material atlas dimensions exceed the supported range');

  const ids = new Set<string>();
  const tilePixels = tileWidth * tileHeight;
  for (const tile of tiles) {
    addId(ids, tile.id, 'materials');
    check(
      isBytes(tile.albedo) &&
        tile.albedo.length === tilePixels * 4 &&
        isBytes(tile.masks) &&
        tile.masks.length === tilePixels * 2,
      `Invalid material tile "${tile.id}" byte arrays`,
    );
    for (let i = 3; i < tile.albedo.length; i += 4) {
      check(tile.albedo[i] === 255, `Material tile "${tile.id}" must be opaque`);
    }
  }

  const albedo = new Uint8Array(pixels * 4);
  const masks = new Uint8Array(pixels * 2);
  const materials: MaterialRegion[] = tiles.map((tile, index) => {
    const x = (index % columns) * tileWidth;
    const y = Math.floor(index / columns) * tileHeight;
    for (let row = 0; row < tileHeight; row++) {
      const start = row * tileWidth;
      const end = start + tileWidth;
      const offset = (y + row) * width + x;
      albedo.set(tile.albedo.subarray(start * 4, end * 4), offset * 4);
      masks.set(tile.masks.subarray(start * 2, end * 2), offset * 2);
    }
    return { id: tile.id, x, y, width: tileWidth, height: tileHeight };
  });
  return { width, height, albedo, masks, materials };
}
