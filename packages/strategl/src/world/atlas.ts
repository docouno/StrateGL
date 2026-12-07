import type { MaterialAtlas, MaterialRegion } from '../render/backend.js';
import { isTypedArray } from '../render/limits.js';
import type { WorldMaterials, WorldMaterialTile } from './types.js';
import { addId, check, checkObject, forEachDense, own } from './validate.js';

/** Pack equal-sized material tiles in declaration order. */
export function createMaterialAtlas(source: WorldMaterials): MaterialAtlas {
  const input = checkObject(source, 'WorldMaterials') as unknown as WorldMaterials;
  const tileWidth = own(input, 'tileWidth');
  const tileHeight = own(input, 'tileHeight');
  const tiles = own(input, 'tiles');
  check(
    typeof tileWidth === 'number' &&
      Number.isSafeInteger(tileWidth) &&
      tileWidth > 0 &&
      typeof tileHeight === 'number' &&
      Number.isSafeInteger(tileHeight) &&
      tileHeight > 0 &&
      Array.isArray(tiles) &&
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
  const validated: { id: string; albedo: Uint8Array; masks: Uint8Array }[] = [];
  forEachDense(tiles, 'materials.tiles', (raw, index) => {
    const tile = checkObject(raw, `material tile ${index}`) as unknown as WorldMaterialTile;
    const id = addId(ids, own(tile, 'id'), 'materials');
    const albedoBytes = own(tile, 'albedo');
    const maskBytes = own(tile, 'masks');
    check(
      isTypedArray(albedoBytes, '[object Uint8Array]') &&
        albedoBytes.length === tilePixels * 4 &&
        isTypedArray(maskBytes, '[object Uint8Array]') &&
        maskBytes.length === tilePixels * 2,
      `Invalid material tile "${id}" byte arrays`,
    );
    for (let i = 3; i < albedoBytes.length; i += 4) {
      check(albedoBytes[i] === 255, `Material tile "${id}" must be opaque`);
    }
    validated.push({ id, albedo: albedoBytes, masks: maskBytes });
  });

  const albedo = new Uint8Array(pixels * 4);
  const masks = new Uint8Array(pixels * 2);
  const materials: MaterialRegion[] = validated.map((tile, index) => {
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
