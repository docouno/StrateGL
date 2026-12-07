import type { SrgbColor } from './render/backend.js';

export function srgbToLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

export function linearToSrgb(value: number): number {
  const encoded = value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055;
  return Math.min(1, Math.max(0, encoded));
}

export function srgbToGray([r, g, b, a]: SrgbColor): SrgbColor {
  const luminance = 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
  const unit = linearToSrgb(luminance);
  return [unit, unit, unit, a];
}
