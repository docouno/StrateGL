import { ISO_HEIGHT } from '../viewport/geometry.js';
import type { ShaderSource } from './webgl-resources.js';

const viewUniforms = ['u_css', 'u_origin', 'u_originResidual', 'u_zoom', 'u_iso'] as const;
type ViewUniform = (typeof viewUniforms)[number];

const header = `#version 300 es
precision highp float;
precision highp int;
`;

const projection = `
uniform vec2 u_css;
uniform vec2 u_origin;
uniform vec2 u_originResidual;
uniform float u_zoom;
uniform bool u_iso;
const float H = ${ISO_HEIGHT};

vec2 projectDelta(vec3 p) {
  return u_zoom * (u_iso ? vec2(p.x - p.y, 0.5 * (p.x + p.y) - H * p.z) : p.xy);
}

// Keep the low word when different chunk anchors describe the same vertex.
vec2 sumError(vec2 a, vec2 b, vec2 sum) {
  vec2 bPart = sum - a;
  return (a - (sum - bPart)) + (b - bPart);
}

vec2 projectPosition(vec3 p, vec2 localResidual) {
  vec2 sum = u_origin + p.xy;
  vec2 error = sumError(u_origin, p.xy, sum);
  return projectDelta(vec3(sum + ((error + u_originResidual) + localResidual), p.z));
}

vec2 projectPosition(vec3 p) {
  return projectPosition(p, vec2(0.0));
}

vec2 clipXY(vec2 p) {
  return p * vec2(2.0, -2.0) / u_css;
}

vec2 quadCorner() {
  return vec2(gl_VertexID & 1, (gl_VertexID >> 1) & 1);
}
`;

const colorFragment =
  header +
  `
uniform vec4 u_color;
out vec4 outColor;
void main() { outColor = u_color; }
`;

export const groundShaders: ShaderSource<ViewUniform | 'u_color'> = {
  name: 'ground',
  uniforms: [...viewUniforms, 'u_color'],
  vertex:
    header +
    projection +
    `
layout(location=0) in vec4 a_rect;
void main() {
  vec2 p = a_rect.xy + quadCorner() * a_rect.zw;
  gl_Position = vec4(clipXY(projectPosition(vec3(p, 0.0))), 0.0, 1.0);
}
`,
  fragment: colorFragment,
};

const transfer = `
vec3 decodeSrgb(vec3 rgb) {
  return mix(rgb / 12.92, pow((rgb + 0.055) / 1.055, vec3(2.4)),
    greaterThan(rgb, vec3(0.04045)));
}

vec3 encodeSrgb(vec3 rgb) {
  return mix(12.92 * rgb, 1.055 * pow(rgb, vec3(1.0 / 2.4)) - 0.055,
    greaterThan(rgb, vec3(0.0031308)));
}
`;

const wordMultiplication = `
// Build the high and low words from 16-bit limbs.
uvec2 multiplyWords(uint a, uint b) {
  uint bottom = (a & 0xffffu) * (b & 0xffffu);
  uint middle = (a >> 16u) * (b & 0xffffu) + (bottom >> 16u);
  uint crossTerm = (a & 0xffffu) * (b >> 16u) + (middle & 0xffffu);
  uint high = (a >> 16u) * (b >> 16u) + (middle >> 16u) + (crossTerm >> 16u);
  return uvec2(high, (crossTerm << 16u) | (bottom & 0xffffu));
}
`;

export const VOLUME_CLIP_W: number = 2 ** -16;
export const VOLUME_DEPTH_UNIT: number = 2 ** -24;

export const volumeShaders: ShaderSource<
  | ViewUniform
  | 'u_originTail'
  | 'u_depthOrigin'
  | 'u_depthScale'
  | 'u_depthShift'
  | 'u_albedo'
  | 'u_masks'
  | 'u_region'
> = {
  name: 'volume',
  uniforms: [
    ...viewUniforms,
    'u_originTail',
    'u_depthOrigin',
    'u_depthScale',
    'u_depthShift',
    'u_albedo',
    'u_masks',
    'u_region',
  ],
  vertex:
    header +
    projection +
    `
layout(location=0) in vec3 a_position;
layout(location=1) in vec3 a_normal;
layout(location=2) in vec2 a_uv;
layout(location=3) in vec3 a_anchor;
layout(location=4) in vec3 a_scale;
layout(location=5) in vec4 a_tintEmissive;
layout(location=6) in vec3 a_anchorLow;
layout(location=7) in vec3 a_scaleLow;
layout(location=8) in vec3 a_logScale;
// Projected base high, low, tail and the unprojected base's tail.
layout(location=9) in vec4 a_height;
// Half-projected scale in three words, then the unprojected scale's third word.
layout(location=10) in vec4 a_elevationScale;
uniform vec2 u_originTail;
uniform vec3 u_depthOrigin;
uniform float u_depthScale;
uniform vec3 u_depthShift;
out vec3 v_normal;
out vec2 v_uv;
flat out vec4 v_tintEmissive;
flat out vec3 v_logScale;

const float CLIP_W = ${VOLUME_CLIP_W};
const float DEPTH_UNIT = ${VOLUME_DEPTH_UNIT};
const float PRECISE_HEIGHT = 1073741824.0;
const float H_MIDDLE = ${Math.fround(ISO_HEIGHT - Math.fround(ISO_HEIGHT))};
const float H_TAIL = ${ISO_HEIGHT - Math.fround(ISO_HEIGHT) - Math.fround(ISO_HEIGHT - Math.fround(ISO_HEIGHT))};

struct SplitPosition { vec2 high; vec2 low; };

SplitPosition addPosition(SplitPosition a, SplitPosition b) {
  vec2 high = a.high + b.high;
  vec2 low = a.low + b.low;
  vec2 highError = sumError(a.high, b.high, high);
  vec2 carry = highError + low;
  vec2 result = high + carry;
  vec2 residual = sumError(high, carry, result) + (
    sumError(highError, low, carry) + sumError(a.low, b.low, low));
  return SplitPosition(result, residual);
}

SplitPosition rebasePosition(SplitPosition value, SplitPosition reference, vec2 tail) {
  // Adjacent high words can cancel almost entirely against the low words.
  // Normalize their difference before adding tails or local vertex offsets.
  SplitPosition relative = addPosition(value, SplitPosition(-reference.high, -reference.low));
  return addPosition(relative, SplitPosition(tail, vec2(0.0)));
}

struct HeightPosition { vec2 high; vec2 middle; vec2 tail; };

HeightPosition addHeight(HeightPosition a, HeightPosition b) {
  vec2 high = a.high + b.high;
  vec2 middle = a.middle + b.middle;
  vec2 highError = sumError(a.high, b.high, high);
  vec2 carry = highError + middle;
  vec2 leading = high + carry;
  vec2 leadingError = sumError(high, carry, leading);
  vec2 residual = sumError(highError, middle, carry)
    + sumError(a.middle, b.middle, middle) + (a.tail + b.tail);
  vec2 trailing = leadingError + residual;
  return HeightPosition(leading, trailing, sumError(leadingError, residual, trailing));
}

vec3 multiplicationError(vec3 a, vec3 b, vec3 product) {
  vec3 hiA = uintBitsToFloat(floatBitsToUint(a) & uvec3(0xfffff000u));
  vec3 hiB = uintBitsToFloat(floatBitsToUint(b) & uvec3(0xfffff000u));
  vec3 loA = a - hiA;
  vec3 loB = b - hiB;
  return ((hiA * hiB - product + loA * hiB) + hiA * loB) + loA * loB;
}

HeightPosition multiplyHeight(vec3 words, float factor) {
  vec3 products = words * factor;
  vec3 errors = multiplicationError(words, vec3(factor), products);
  return addHeight(HeightPosition(products.xx, errors.xx, vec2(0.0)),
    HeightPosition(products.yy, errors.yy, products.zz + errors.zz));
}

float leadingWord(HeightPosition value) {
  return value.high.x != 0.0 ? value.high.x
    : value.middle.x != 0.0 ? value.middle.x : value.tail.x;
}

int heightExponent(HeightPosition value) {
  float top = leadingWord(value);
  uint bits = floatBitsToUint(abs(top));
  int exponent = int((bits >> 23u) & 255u) - 127;
  if ((bits & 0x7fffffu) == 0u && top == value.high.x &&
    sign(top) * (value.middle.x + value.tail.x) < 0.0) exponent--;
  return exponent;
}

HeightPosition roundHeightToFloat64(HeightPosition value) {
  int exponent = heightExponent(value);
  // At this magnitude the Float64 ULP would underflow the Float32 correction.
  if (exponent < -73) return value;
  float step = exp2(float(exponent - 52));
  float ticks = roundEven(value.middle.x / step);
  float middle = ticks * step;
  float delta = value.middle.x - middle;
  float remainder = delta + value.tail.x;
  float error = sumError(vec2(delta), value.tail, vec2(remainder)).x;
  float fraction = remainder / step;
  float lower = floor(fraction);
  float distance = fraction - lower;
  // The Float32 leading word is an even multiple of a Float64 ULP.
  float odd = mod(mod(ticks, 2.0) + mod(lower, 2.0), 2.0);
  bool aboveHalf = distance > 0.5 || (distance == 0.5 &&
    (error > 0.0 || (error == 0.0 && odd != 0.0)));
  return HeightPosition(value.high, vec2(middle), vec2((lower + float(aboveHalf)) * step));
}

${wordMultiplication}

uvec2 addWords64(uvec2 a, uvec2 b) {
  uint low = a.x + b.x;
  return uvec2(low, a.y + b.y + uint(low < a.x));
}

// Recover the exact 53-bit binary64 significand from its Float32 words.
uvec2 heightWord(float value, int exponent) {
  if (value == 0.0) return uvec2(0u);
  uint bits = floatBitsToUint(abs(value));
  int shift = int((bits >> 23u) & 255u) - 127 - exponent + 29;
  uint word = (bits & 0x7fffffu) | 0x800000u;
  uvec2 result;
  if (shift < 0) result = uvec2(word >> uint(-shift), 0u);
  else if (shift == 0) result = uvec2(word, 0u);
  else if (shift < 32) result = uvec2(word << uint(shift), word >> uint(32 - shift));
  else result = uvec2(0u, word << uint(shift - 32));
  return value > 0.0 ? result : addWords64(~result, uvec2(1u, 0u));
}

uvec2 heightSignificand(HeightPosition value, int exponent, float direction) {
  return addWords64(addWords64(heightWord(value.high.x * direction, exponent),
    heightWord(value.middle.x * direction, exponent)), heightWord(value.tail.x * direction, exponent));
}

HeightPosition multiplyFloat64(HeightPosition a, HeightPosition b) {
  float aSign = sign(leadingWord(a));
  float bSign = sign(leadingWord(b));
  int aExp = heightExponent(a);
  int bExp = heightExponent(b);
  if (aSign == 0.0 || bSign == 0.0) return HeightPosition(vec2(0.0), vec2(0.0), vec2(0.0));
  if (aExp < -73 || bExp < -73 || aExp + bExp < -73) {
    // At very small magnitudes Float32 residual underflow is subpixel.
    return multiplyHeight(vec3(a.high.x, a.middle.x, a.tail.x), leadingWord(b));
  }
  uvec2 x = heightSignificand(a, aExp, aSign);
  uvec2 y = heightSignificand(b, bExp, bSign);
  uvec2 low = multiplyWords(x.x, y.x).yx;
  uvec2 middle = addWords64(addWords64(uvec2(low.y, 0u),
    multiplyWords(x.x, y.y).yx), multiplyWords(x.y, y.x).yx);
  uvec2 high = addWords64(uvec2(middle.y, 0u), multiplyWords(x.y, y.y).yx);
  // Keep the entire 106-bit product until rounding. Close midpoints cannot
  // be distinguished by a truncated Float32 expansion of the product.
  uint carry = (high.y >> 9u) & 1u;
  uint shift = 20u + carry;
  uvec2 mantissa = uvec2((middle.x >> shift) | (high.x << (32u - shift)),
    (high.x >> shift) | (high.y << (32u - shift)));
  uint roundBit = 1u << (shift - 1u);
  bool sticky = low.x != 0u || (middle.x & (roundBit - 1u)) != 0u;
  if ((middle.x & roundBit) != 0u && (sticky || (mantissa.x & 1u) != 0u)) {
    mantissa = addWords64(mantissa, uvec2(1u, 0u));
  }
  float exponent = float(aExp + bExp + int(carry));
  float direction = aSign * bSign;
  return HeightPosition(
    vec2(direction * float((mantissa.y << 3u) | (mantissa.x >> 29u)) * exp2(exponent - 23.0)),
    vec2(direction * float((mantissa.x >> 5u) & 0xffffffu) * exp2(exponent - 47.0)),
    vec2(direction * float(mantissa.x & 31u) * exp2(exponent - 52.0)));
}

HeightPosition projectFloat64Height(HeightPosition world) {
  return multiplyFloat64(world, HeightPosition(vec2(0.5 * H), vec2(0.5 * H_MIDDLE), vec2(0.5 * H_TAIL)));
}

HeightPosition projectedElevation(float scaledZ, HeightPosition local) {
  HeightPosition base = HeightPosition(0.5 * a_height.xx, 0.5 * a_height.yy, 0.5 * a_height.zz);
  // A Float64 ULP remains subpixel at this magnitude even at maximum zoom.
  bool tallLocal = abs(scaledZ) >= PRECISE_HEIGHT;
  if (a_position.z == 0.0 || (!tallLocal && abs(a_anchor.z) < PRECISE_HEIGHT)) {
    return addHeight(base, multiplyHeight(a_elevationScale.xyz, a_position.z));
  }

  HeightPosition world = addHeight(HeightPosition(a_anchor.zz, a_anchorLow.zz, vec2(a_height.w)), local);
  HeightPosition rounded = roundHeightToFloat64(world);
  HeightPosition error = addHeight(world, HeightPosition(-rounded.high, -rounded.middle, -rounded.tail));
  // Camera focus on a tall local surface uses its rounded world coordinate,
  // even when a small base was rounded away. Keep small local offsets
  // relative when the absolute Float64 coordinate cannot represent them.
  if (tallLocal || (error.high.x == 0.0 && error.middle.x == 0.0 && error.tail.x == 0.0)) {
    return projectFloat64Height(rounded);
  }
  return addHeight(base, projectFloat64Height(local));
}

void main() {
  vec3 scaled = a_position * a_scale;
  vec3 scaledLow = multiplicationError(a_position, a_scale, scaled) + a_position * a_scaleLow;
  SplitPosition local = addPosition(
    SplitPosition(a_anchor.xy, a_anchorLow.xy), SplitPosition(scaled.xy, scaledLow.xy));
  HeightPosition localZ = HeightPosition(scaled.zz, scaledLow.zz, vec2(0.0));
  if (a_position.z != 0.0 && max(abs(a_anchor.z), abs(scaled.z)) >= PRECISE_HEIGHT) {
    localZ = multiplyFloat64(HeightPosition(a_scale.zz, a_scaleLow.zz, vec2(a_elevationScale.w)),
      HeightPosition(a_position.zz, vec2(0.0), vec2(0.0)));
  }

  vec2 projected;
  SplitPosition camera = SplitPosition(u_origin, u_originResidual);
  if (u_iso) {
    // Height cancels from the horizontal diagonal. Subtract the camera axes
    // before introducing small vertex offsets into their potentially large chart.
    SplitPosition diagonal = rebasePosition(
      SplitPosition(u_origin.xx * CLIP_W, u_originResidual.xx * CLIP_W),
      SplitPosition(u_origin.yy * CLIP_W, u_originResidual.yy * CLIP_W),
      (u_originTail.xx - u_originTail.yy) * CLIP_W);
    vec2 localHigh = local.high * CLIP_W;
    vec2 localLow = local.low * CLIP_W;
    SplitPosition localDiagonal = addPosition(SplitPosition(localHigh.xx, localLow.xx),
      SplitPosition(-localHigh.yy, -localLow.yy));
    diagonal = addPosition(diagonal, localDiagonal);

    HeightPosition elevation = projectedElevation(scaled.z, localZ);
    HeightPosition vertical = addHeight(
      HeightPosition(0.5 * u_origin, 0.5 * u_originResidual, 0.5 * u_originTail),
      HeightPosition(-elevation.high, -elevation.middle, -elevation.tail));
    vertical = addHeight(vertical, HeightPosition(0.5 * local.high, 0.5 * local.low, vec2(0.0)));
    vec2 screenHeight = (vertical.high * CLIP_W + vertical.middle * CLIP_W) + vertical.tail * CLIP_W;
    projected = vec2(diagonal.high.x + diagonal.low.x, screenHeight.x + screenHeight.y);
  } else {
    SplitPosition relative = addPosition(camera, local);
    relative = addPosition(relative, SplitPosition(u_originTail, vec2(0.0)));
    projected = relative.high * CLIP_W + relative.low * CLIP_W;
  }
  // A shared power-of-two clip W leaves the projection unchanged and keeps
  // off-screen vertices finite through the diagonal and viewport transforms.
  vec2 screen = projected * ((u_zoom / u_css) * vec2(2.0, -2.0));

  // Subtract the frame center in world units before applying the depth scale.
  // Power-of-two scaling keeps the operands finite before they cancel.
  HeightPosition depth = addHeight(
    HeightPosition(a_anchor.zz * DEPTH_UNIT, a_anchorLow.zz * DEPTH_UNIT, vec2(a_height.w * DEPTH_UNIT)),
    HeightPosition(-u_depthOrigin.xx, -u_depthOrigin.yy, -u_depthOrigin.zz));
  depth = addHeight(depth, HeightPosition(localZ.high * DEPTH_UNIT,
    localZ.middle * DEPTH_UNIT, localZ.tail * DEPTH_UNIT));
  depth = addHeight(depth, HeightPosition(u_depthShift.xx, u_depthShift.yy, u_depthShift.zz));
  if (u_iso) {
    SplitPosition xy = addPosition(
      SplitPosition(local.high.xx * DEPTH_UNIT, local.low.xx * DEPTH_UNIT),
      SplitPosition(local.high.yy * DEPTH_UNIT, local.low.yy * DEPTH_UNIT));
    vec3 horizontal = vec3(xy.high.x, xy.low.x, 0.0);
    HeightPosition heading = addHeight(multiplyHeight(horizontal, H), multiplyHeight(horizontal, H_MIDDLE));
    depth = addHeight(depth, addHeight(heading, multiplyHeight(horizontal, H_TAIL)));
  }
  float clipDepth = ((depth.high.x + depth.middle.x) + depth.tail.x) * u_depthScale;
  gl_Position = vec4(screen, -clipDepth, CLIP_W);
  v_normal = a_normal;
  v_uv = a_uv;
  v_tintEmissive = a_tintEmissive;
  v_logScale = a_logScale;
}
`,
  fragment:
    header +
    transfer +
    `
uniform highp sampler2D u_albedo;
uniform highp sampler2D u_masks;
uniform vec4 u_region;
uniform bool u_iso;
in vec3 v_normal;
in vec2 v_uv;
flat in vec4 v_tintEmissive;
flat in vec3 v_logScale;
out vec4 outColor;

vec3 transformedNormal(vec3 normal) {
  bvec3 present = notEqual(normal, vec3(0.0));
  uint components = uint(present.x) + uint(present.y) + uint(present.z);
  // An axis stays an axis under any positive diagonal scale.
  if (components <= 1u) return sign(normal);
  vec3 exponent = mix(vec3(-1024.0), log2(abs(normal)) - v_logScale, present);
  float largest = max(exponent.x, max(exponent.y, exponent.z));
  return normalize(sign(normal) * exp2(exponent - largest));
}

void main() {
  vec2 uv = mix(u_region.xy, u_region.zw, clamp(v_uv, 0.0, 1.0));
  vec3 base = texture(u_albedo, uv).rgb;
  vec2 mask = texture(u_masks, uv).rg;
  vec3 tinted = mix(base, base * decodeSrgb(v_tintEmissive.rgb), mask.r);
  vec3 light = normalize(vec3(-1.0, -1.0, 2.0));
  float lit = u_iso ? 0.4 + 0.6 * max(0.0, dot(transformedNormal(v_normal), light)) : 1.0;
  outColor = vec4(clamp(tinted * (lit + mask.g * v_tintEmissive.a), 0.0, 1.0), 1.0);
}
`,
};

const lineGeometry = `
vec2 perpendicular(vec2 v) { return vec2(-v.y, v.x); }

vec2 divider(vec2 along, vec2 neighbor) {
  vec2 sum = along + neighbor;
  // A vanishing projected neighbor or a reversal makes a butt endpoint.
  return dot(neighbor, neighbor) > 0.0 && dot(sum, sum) > 1e-8 ? normalize(sum) : vec2(0.0);
}
`;

export const lineShaders: ShaderSource<
  | ViewUniform
  | 'u_width'
  | 'u_cssPerPixel'
  | 'u_dash'
  | 'u_dashPeriod'
  | 'u_phasePerStep'
  | 'u_color'
> = {
  name: 'polyline',
  uniforms: [
    ...viewUniforms,
    'u_width',
    'u_cssPerPixel',
    'u_dash',
    'u_dashPeriod',
    'u_phasePerStep',
    'u_color',
  ],
  vertex:
    header +
    projection +
    lineGeometry +
    `
layout(location=0) in vec3 a_start;
layout(location=1) in vec3 a_end;
layout(location=2) in vec3 a_prev;
layout(location=3) in vec3 a_next;
layout(location=4) in vec3 a_path; // prefix high/low words, two cut bits and the axial bit
layout(location=5) in vec3 a_spanDirection;
layout(location=6) in vec3 a_spanStart;
layout(location=7) in vec3 a_spanEnd;
layout(location=8) in vec3 a_spanStartLow;
layout(location=9) in vec3 a_spanEndLow;
layout(location=10) in vec3 a_cutStartLow;
layout(location=11) in vec3 a_cutEndLow;
uniform float u_width;
uniform vec2 u_cssPerPixel;
uniform float u_dashPeriod;
uniform uvec2 u_phasePerStep;
flat out vec3 v_reference;
flat out vec2 v_direction;
flat out vec2 v_startDivider;
flat out vec2 v_endDivider;
flat out vec2 v_runStart;
flat out vec2 v_runEnd;

${wordMultiplication}

float prefixPhase(float steps) {
  const float WORD = 4294967296.0;
  float pitch = u_iso ? u_zoom * sqrt(1.25) : u_zoom;
  float fraction = fract(steps) * pitch;
  if (steps < 1.0) return mod(fraction, u_dashPeriod);

  // The integer part is a Float32 mantissa times a power of two. Unsigned
  // overflow discards complete dash cycles before we go back to CSS pixels.
  uint bits = floatBitsToUint(floor(steps));
  int shift = int((bits >> 23u) & 255u) - 150;
  uint mantissa = ((bits & 0x7fffffu) | 0x800000u) >> uint(max(0, -shift));
  uvec2 product = multiplyWords(mantissa, u_phasePerStep.y);
  uint high = mantissa * u_phasePerStep.x + product.x;
  if (shift >= 64) high = 0u;
  else if (shift >= 32) high = product.y << uint(shift - 32);
  else if (shift > 0) high = (high << uint(shift)) | (product.y >> uint(32 - shift));
  return mod((float(high) / WORD) * u_dashPeriod + fraction, u_dashPeriod);
}

// The input contains the two ground diagonals and the isometric vertical.
vec2 planDelta(vec3 v) {
  return vec2(v.y + 0.5 * v.x, v.y - 0.5 * v.x);
}

vec2 lineDirection(vec3 v) {
  vec2 projected = u_iso ? v.xz : planDelta(v);
  float largest = max(abs(projected.x), abs(projected.y));
  return largest > 0.0 ? normalize(projected / largest) : vec2(0.0);
}

// Subtract the projected height before rounding camera-relative coordinates.
struct LinePoint { vec2 high; vec2 low; };
LinePoint linePoint(vec3 p, vec3 low) {
  if (!u_iso) return LinePoint(p.xy, low.xy);
  vec2 ground = p.xy - p.zz;
  return LinePoint(ground, sumError(p.xy, -p.zz, ground) + (low.xy - low.zz));
}

vec2 projectPoint(LinePoint p) {
  return projectPosition(vec3(p.high, 0.0), p.low);
}

// Keep the low word when scaling a long span by the camera's approximate parameter.
vec2 productError(vec2 a, float b, vec2 product) {
  vec2 hiA = uintBitsToFloat(floatBitsToUint(a) & uvec2(0xfffff000u));
  float hiB = uintBitsToFloat(floatBitsToUint(b) & 0xfffff000u);
  vec2 loA = a - hiA;
  float loB = b - hiB;
  return ((hiA * hiB - product + loA * hiB) + hiA * loB) + loA * loB;
}

vec2 cameraAnchor(LinePoint a, LinePoint b, vec2 first, vec2 last) {
  vec2 projected = last - first;
  float t = abs(projected.x) > abs(projected.y) ? -first.x / projected.x : -first.y / projected.y;
  t = clamp(t, 0.0, 1.0);
  vec2 delta = b.high - a.high;
  vec2 lowDelta = sumError(b.high, -a.high, delta)
    + (b.low - a.low);
  vec2 shift = t * delta;
  vec2 local = a.high + shift;
  vec2 low = sumError(a.high, shift, local) + a.low
    + t * lowDelta + productError(delta, t, shift);
  return projectPoint(LinePoint(local, low));
}

float joinExtent(vec2 cut, vec2 along, float radius) {
  return radius * abs(dot(cut, perpendicular(along))) / max(0.00001, dot(cut, along));
}

void main() {
  vec2 sectionStart = projectPoint(linePoint(a_start, a_cutStartLow));
  vec2 sectionEnd = projectPoint(linePoint(a_end, a_cutEndLow));
  v_direction = lineDirection(a_spanDirection);
  v_startDivider = divider(v_direction, lineDirection(a_prev));
  v_endDivider = divider(v_direction, lineDirection(a_next));
  float aa = length(u_cssPerPixel);
  float radius = u_width * 0.5 + aa;
  LinePoint first = linePoint(a_spanStart, a_spanStartLow);
  LinePoint last = linePoint(a_spanEnd, a_spanEndLow);
  v_runStart = projectPoint(first);
  v_runEnd = projectPoint(last);
  v_reference = vec3(sectionStart, 0.0);
  bool axial = (int(a_path.z) & 4) != 0;
  if (!axial && any(notEqual(v_runStart, v_runEnd)) && length(sectionStart) > length(u_css)) {
    v_reference.xy = cameraAnchor(first, last, v_runStart, v_runEnd);
  }
  if (u_dashPeriod > 0.0) {
    v_reference.z = prefixPhase(a_path.x) + sign(a_path.y) * prefixPhase(abs(a_path.y));
    if (!axial) v_reference.z += dot(v_reference.xy - v_runStart, v_direction);
  }
  if (axial) {
    // All pieces shift from the true start by whole path steps before projection.
    vec2 axis = sign(planDelta(a_spanDirection));
    float steps = round(-dot(u_origin + first.high, axis));
    vec2 shift = steps * axis;
    vec2 anchor = first.high + shift;
    vec2 residual = first.low + sumError(first.high, shift, anchor);
    v_reference.xy = projectPoint(LinePoint(anchor, residual));
    if (u_dashPeriod > 0.0) v_reference.z += sign(steps) * prefixPhase(abs(steps));
  }
  vec2 normal = perpendicular(v_direction);
  vec2 corner = quadCorner();
  vec2 cut = corner.x == 0.0 ? v_startDivider : v_endDivider;
  // Terminate both quads at the cut. Rasterization gives the shared edge one
  // owner when both sections use the same span direction.
  int sideBit = corner.x == 0.0 ? 1 : 2;
  bool atCut = (int(a_path.z) & sideBit) != 0;
  float extension = atCut ? 0.0 : aa + joinExtent(cut, v_direction, radius);
  vec2 anchor = corner.x == 0.0 ? sectionStart : sectionEnd;
  // Keep the stroke width representable at offscreen quad corners.
  float distance = dot(anchor - v_reference.xy, v_direction);
  float reach = length(u_css) + length(v_reference.xy) + radius + extension;
  if (abs(distance) > reach) anchor = v_reference.xy + sign(distance) * reach * v_direction;
  vec2 offset = (2.0 * corner.x - 1.0) * extension * v_direction
    + (2.0 * corner.y - 1.0) * radius * normal;
  gl_Position = vec4(clipXY(anchor + offset), 0.0, 1.0);
}
`,
  fragment:
    header +
    lineGeometry +
    `
uniform vec2 u_css;
uniform vec2 u_cssPerPixel;
uniform vec4 u_color;
uniform float u_width;
uniform vec2 u_dash;
uniform float u_dashPeriod;
flat in vec3 v_reference;
flat in vec2 v_direction;
flat in vec2 v_startDivider;
flat in vec2 v_endDivider;
flat in vec2 v_runStart;
flat in vec2 v_runEnd;
out vec4 outColor;

float edge(float distance, vec2 normal) {
  return clamp(0.5 - distance / dot(abs(normal), u_cssPerPixel), 0.0, 1.0);
}

float bevel(vec2 p, vec2 along, vec2 cut, float side, float radius) {
  if (side == 0.0) return 1.0;
  vec2 outward = side * perpendicular(cut);
  return edge(dot(p, outward) - radius * dot(cut, along), outward);
}

void main() {
  vec2 along = v_direction;
  vec2 normal = perpendicular(along);
  float radius = 0.5 * u_width;
  // Both halves use the same pixel center and join position at the ownership
  // boundary. Interpolated offsets from two quads can disagree at the cut.
  vec2 pixel = gl_FragCoord.xy * u_cssPerPixel - 0.5 * u_css;
  pixel.y = -pixel.y;
  vec2 atReference = pixel - v_reference.xy;
  vec2 atRunStart = pixel - v_runStart;
  vec2 atRunEnd = pixel - v_runEnd;
  // Measure from the nearer endpoint to keep subpixel detail on long spans.
  vec2 nearest = dot(atReference, atReference) <= dot(atRunEnd, atRunEnd) ? atReference : atRunEnd;
  float coverage = edge(abs(dot(nearest, normal)) - radius, normal);
  float fold = 0.0;
  if (dot(v_startDivider, v_startDivider) > 0.0) {
    float cutDistance = dot(atRunStart, v_startDivider);
    if (cutDistance < 0.0) discard;
    // Fold distance to the joint only inside its corner. Farther along
    // the stroke, dash boundaries stay perpendicular to the centerline.
    float fromJoin = dot(atRunStart, along);
    fold = min(max(0.0, -fromJoin), 2.0 * cutDistance / dot(v_startDivider, along) - fromJoin);
    coverage = min(coverage, bevel(atRunStart, along, v_startDivider,
      sign(dot(normal, v_startDivider)), radius));
  } else {
    coverage = min(coverage, edge(-dot(atRunStart, along), along));
  }
  if (dot(v_endDivider, v_endDivider) > 0.0) {
    float cutDistance = dot(atRunEnd, v_endDivider);
    if (cutDistance >= 0.0) discard;
    float fromJoin = dot(atRunEnd, along);
    fold = max(min(fold, -fromJoin), 2.0 * cutDistance / dot(v_endDivider, along) - fromJoin);
    coverage = min(coverage, bevel(atRunEnd, along, v_endDivider,
      -sign(dot(normal, v_endDivider)), radius));
  } else {
    coverage = min(coverage, edge(dot(atRunEnd, along), along));
  }

  if (u_dash.x > 0.0) {
    float phase = mod(v_reference.z + dot(atReference, along) + fold + 0.5 * u_dash.y,
      u_dashPeriod) - 0.5 * u_dash.y;
    float d = abs(phase - 0.5 * u_dash.x) - 0.5 * u_dash.x;
    coverage = min(coverage, edge(d, along));
  }
  outColor = u_color * coverage;
}
`,
};

export const resolveShaders: ShaderSource<'u_linear' | 'u_alpha' | 'u_premultiply'> = {
  name: 'resolve',
  uniforms: ['u_linear', 'u_alpha', 'u_premultiply'],
  vertex:
    header +
    `
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`,
  fragment:
    header +
    transfer +
    `
uniform highp sampler2D u_linear;
uniform bool u_alpha;
uniform bool u_premultiply;
out vec4 outColor;
void main() {
  vec4 c = texelFetch(u_linear, ivec2(gl_FragCoord.xy), 0);
  if (!u_alpha) {
    outColor = vec4(encodeSrgb(clamp(c.rgb, 0.0, 1.0)), 1.0);
  } else if (c.a > 0.0) {
    vec3 srgb = encodeSrgb(clamp(c.rgb / c.a, 0.0, 1.0));
    outColor = vec4(u_premultiply ? c.a * srgb : srgb, c.a);
  } else {
    outColor = vec4(0.0);
  }
}
`,
};
