import { RGB } from './font-data.js';

export { FONT_HEIGHT, FONT_RANGE, FONT_WIDTH } from './font-data.js';

let pixels: Uint8Array<ArrayBuffer> | undefined;

export function fontPixels(): Uint8Array<ArrayBuffer> {
  if (!pixels) {
    const raw = atob(RGB);
    const rgba = new Uint8Array((raw.length / 3) * 4);
    for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
      rgba[j] = raw.charCodeAt(i);
      rgba[j + 1] = raw.charCodeAt(i + 1);
      rgba[j + 2] = raw.charCodeAt(i + 2);
      rgba[j + 3] = 255;
    }
    pixels = rgba;
  }
  return pixels;
}
