import { ISO_HEIGHT } from '../viewport/geometry.js';
import { LABEL_ATLAS_SIZE, SDF_RANGE } from './label-batch.js';
import type { ShaderSource } from './webgl-resources.js';

export type ViewUniform =
  'u_css' | 'u_origin' | 'u_originResidual' | 'u_zoom' | 'u_iso' | 'u_clipScale' | 'u_clipOffset';

export type GroundUniform = ViewUniform | 'u_color';
export type LabelUniform =
  'u_css' | 'u_scale' | 'u_field' | 'u_lightInk' | 'u_msdf' | 'u_sdf' | 'u_runs' | 'u_ground';
export type VolumeUniform =
  | ViewUniform
  | 'u_mask'
  | 'u_depthScale'
  | 'u_depthShift'
  | 'u_depthLift'
  | 'u_assemblyRay'
  | 'u_albedo'
  | 'u_masks'
  | 'u_accentTint'
  | 'u_outlineTint'
  | 'u_monochrome';
export type LineUniform =
  | ViewUniform
  | 'u_width'
  | 'u_cssPerPixel'
  | 'u_viewportOrigin'
  | 'u_cssOffset'
  | 'u_dash'
  | 'u_dashPeriod'
  | 'u_phasePerStep'
  | 'u_color';
export type ResolveUniform =
  'u_next' | 'u_clip' | 'u_progress' | 'u_linear' | 'u_alpha' | 'u_premultiply';

const VIEW_UNIFORMS: readonly ViewUniform[] = [
  'u_css',
  'u_origin',
  'u_originResidual',
  'u_zoom',
  'u_iso',
  'u_clipScale',
  'u_clipOffset',
];

const HEADER = `#version 300 es
precision highp float;
precision highp int;
`;

function projectionSnippet(): string {
  return `
uniform vec2 u_css;
uniform vec2 u_clipScale;
uniform vec2 u_clipOffset;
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

vec2 cameraDelta(vec2 p, vec2 localResidual) {
  vec2 sum = u_origin + p;
  vec2 error = sumError(u_origin, p, sum);
  return sum + ((error + u_originResidual) + localResidual);
}

vec2 projectPosition(vec3 p, vec2 localResidual) {
  return projectDelta(vec3(cameraDelta(p.xy, localResidual), p.z));
}

vec2 projectPosition(vec3 p) {
  return projectPosition(p, vec2(0.0));
}

vec2 clipXY(vec2 p) {
  return p * u_clipScale + u_clipOffset;
}

vec2 quadCorner() {
  return vec2(gl_VertexID & 1, (gl_VertexID >> 1) & 1);
}
`;
}

export function createGroundShaders(): ShaderSource<GroundUniform> {
  return {
    name: 'ground',
    uniforms: [...VIEW_UNIFORMS, 'u_color'],
    vertex:
      HEADER +
      projectionSnippet() +
      `
layout(location=0) in vec4 a_rect;
void main() {
  vec2 p = a_rect.xy + quadCorner() * a_rect.zw;
  // Clip the fill on world axes before projecting. At high zoom a long,
  // narrow field can collapse to a line in clip space. This square encloses
  // the ground viewport in both projections. The perimeter is independent.
  float radius = (u_css.x + u_css.y) / u_zoom;
  vec2 delta = clamp(cameraDelta(p, vec2(0.0)), -radius, radius);
  gl_Position = vec4(clipXY(projectDelta(vec3(delta, 0.0))), 0.0, 1.0);
}
`,
    fragment:
      HEADER +
      `
uniform vec4 u_color;
out vec4 outColor;
void main() { outColor = u_color; }
`,
  };
}

export function createVolumeShaders(
  assemblyDepth: boolean,
  bayer = false,
): ShaderSource<VolumeUniform> {
  const hHi = Math.fround(ISO_HEIGHT);
  const hLo = Math.fround(ISO_HEIGHT - hHi);
  return {
    name: 'volume',
    uniforms: [
      ...VIEW_UNIFORMS,
      ...(bayer ? (['u_mask'] as const) : []),
      'u_depthScale',
      'u_depthShift',
      'u_albedo',
      'u_masks',
      'u_accentTint',
      'u_outlineTint',
      'u_monochrome',
      ...(assemblyDepth ? (['u_depthLift', 'u_assemblyRay'] as const) : []),
    ],
    vertex:
      HEADER +
      projectionSnippet() +
      `
layout(location=0) in vec3 a_position;
layout(location=1) in vec3 a_normal;
layout(location=2) in vec2 a_uv;
layout(location=3) in vec3 a_anchor;
layout(location=4) in vec3 a_anchorLow;
layout(location=5) in vec3 a_scale;
layout(location=6) in vec3 a_scaleLow;
layout(location=7) in vec3 a_logScale;
layout(location=8) in vec4 a_tintEmissive;
layout(location=9) in vec4 a_region;
uniform vec3 u_accentTint;
uniform vec3 u_outlineTint;
uniform bool u_monochrome;
uniform float u_depthScale;
uniform vec2 u_depthShift;
out vec3 v_normal;
out vec2 v_uv;
flat out vec4 v_tintEmissive;
flat out vec3 v_logScale;
flat out vec4 v_region;
${
  assemblyDepth
    ? `uniform vec2 u_depthLift;
flat out vec2 v_depthPlane;
flat out int v_faceAxis;`
    : ''
}

const float H_HI = ${hHi};
const float H_LO = ${hLo};

vec2 twoSum(float a, float b) {
  float s = a + b;
  float bb = s - a;
  return vec2(s, (a - (s - bb)) + (b - bb));
}

vec2 ddAdd(vec2 a, vec2 b) {
  vec2 s = twoSum(a.x, b.x);
  return twoSum(s.x, s.y + (a.y + b.y));
}

vec3 mulError3(vec3 a, vec3 b, vec3 p) {
  vec3 hiA = uintBitsToFloat(floatBitsToUint(a) & uvec3(0xfffff000u));
  vec3 hiB = uintBitsToFloat(floatBitsToUint(b) & uvec3(0xfffff000u));
  vec3 loA = a - hiA;
  vec3 loB = b - hiB;
  return ((hiA * hiB - p + loA * hiB) + hiA * loB) + loA * loB;
}

float mulError1(float a, float b, float p) {
  float hiA = uintBitsToFloat(floatBitsToUint(a) & 0xfffff000u);
  float hiB = uintBitsToFloat(floatBitsToUint(b) & 0xfffff000u);
  float loA = a - hiA;
  float loB = b - hiB;
  return ((hiA * hiB - p + loA * hiB) + hiA * loB) + loA * loB;
}

vec2 ddMul(vec2 a, vec2 b) {
  float p = a.x * b.x;
  return twoSum(p, mulError1(a.x, b.x, p) + (a.x * b.y + a.y * b.x));
}

void main() {
  vec3 scaled = a_position * a_scale;
  vec3 scaledLow = mulError3(a_position, a_scale, scaled) + a_position * a_scaleLow;
  vec2 localU = ddAdd(vec2(a_anchor.x, a_anchorLow.x), vec2(scaled.x, scaledLow.x));
  vec2 localV = ddAdd(vec2(a_anchor.y, a_anchorLow.y), vec2(scaled.y, scaledLow.y));
  vec2 localZ = ddAdd(vec2(a_anchor.z, a_anchorLow.z), vec2(scaled.z, scaledLow.z));

  vec2 relU = ddAdd(vec2(u_origin.x, u_originResidual.x), localU);
  vec2 relV = ddAdd(vec2(u_origin.y, u_originResidual.y), localV);
  vec2 du = relU;
  vec2 dv = relV;
  vec2 dx;
  vec2 projected;
  v_uv = a_uv;
  if (u_iso) {
    dx = ddAdd(relU, -relV);
    vec2 elev = ddMul(localZ, vec2(H_HI, H_LO));
    du = ddAdd(relU, -elev);
    dv = ddAdd(relV, -elev);
    vec2 dy = ddAdd(du, dv);
    projected = u_zoom * vec2(dx.x + dx.y, 0.5 * (dy.x + dy.y));
  } else {
    projected = u_zoom * vec2(relU.x + relU.y, relV.x + relV.y);
  }

  vec2 depth = ddAdd(u_depthShift, localZ);
  ${
    assemblyDepth
      ? `// Along an isometric ray, Z increases towards the camera.
  // Use one physical plane coordinate for all triangles in an Assembly face.
  v_faceAxis = a_normal.z != 0.0 ? 2 : (a_normal.x != 0.0 ? 0 : 1);
  v_depthPlane = v_faceAxis == 2 ? depth : ddAdd(v_faceAxis == 0 ? relU : relV, -u_depthLift);

  // Clip oversized unit boxes in the axes of each face. Projecting their
  // unbounded corners first can round a narrow face down to a line.
  // Keep the original depth plane and move the UVs with the clipped edges.
  float radius = (u_css.x + u_css.y) / u_zoom;
  // Flat templates can share scale data with their isometric view.
  // Their stored elevation must not change planar clipping or UVs.
  if (max(max(a_scale.x, a_scale.y), u_iso ? a_scale.z : 1.0) > radius) {
    if (v_faceAxis == 2) {
      vec2 face = vec2(du.x, dv.x);
      vec2 clipped = clamp(face, -radius, radius);
      v_uv += (clipped - face) / a_scale.xy;
      projected = projectDelta(vec3(clipped, 0.0));
    } else if (u_iso && a_scale.z > 0.0) {
      // The free axis runs across the side. The fixed axis minus H*z
      // gives its vertical coordinate before the isometric shear.
      bool fixedU = v_faceAxis == 0;
      vec2 face = vec2(fixedU ? -dx.x : dx.x, fixedU ? du.x : dv.x);
      vec2 clipped = clamp(face, -radius, radius);
      v_uv += (clipped - face) / vec2(fixedU ? a_scale.y : a_scale.x, -H * a_scale.z);
      projected = u_zoom * vec2(fixedU ? -clipped.x : clipped.x, clipped.y + 0.5 * clipped.x);
    }
  }`
      : `if (u_iso) {
    depth = ddAdd(depth, ddMul(ddAdd(localU, localV), vec2(H_HI, H_LO)));
  }`
  }
  float clipDepth = (depth.x + depth.y) * u_depthScale;
  gl_Position = vec4(clipXY(projected), -clipDepth, 1.0);
  v_normal = a_normal;
  vec3 tint = a_tintEmissive.rgb;
  if (tint.r == -1.0) tint = u_accentTint;
  else if (tint.r == -2.0) tint = u_outlineTint;
  if (u_monochrome) tint = vec3(dot(tint, vec3(0.2126, 0.7152, 0.0722)));
  v_tintEmissive = vec4(tint, a_tintEmissive.a);
  v_logScale = a_logScale;
  v_region = a_region;
}
`,
    fragment:
      HEADER +
      `
${bayer ? 'uniform vec2 u_mask;' : ''}
uniform highp sampler2D u_albedo;
uniform highp sampler2D u_masks;
uniform bool u_iso;
in vec3 v_normal;
in vec2 v_uv;
flat in vec4 v_tintEmissive;
flat in vec3 v_logScale;
flat in vec4 v_region;
${
  assemblyDepth
    ? `uniform vec4 u_assemblyRay;
uniform float u_depthScale;
flat in vec2 v_depthPlane;
flat in int v_faceAxis;`
    : ''
}
out vec4 outColor;

vec3 transformedNormal(vec3 normal) {
  vec3 magnitude = abs(normal);
  bvec3 present = greaterThan(magnitude, vec3(0.0));
  uint components = uint(present.x) + uint(present.y) + uint(present.z);
  // An axis stays an axis under any positive diagonal scale.
  if (components <= 1u) return sign(normal);
  vec3 exponent = mix(vec3(-1024.0), log2(mix(vec3(1.0), magnitude, present)) - v_logScale, present);
  float largest = max(exponent.x, max(exponent.y, exponent.z));
  return normalize(sign(normal) * exp2(exponent - largest));
}

void main() {
  ${
    assemblyDepth
      ? `// Reconstruct ray height from the pixel center, independent
  // of the box anchor and how its face was triangulated.
  gl_FragDepth = gl_FragCoord.z;
  if (u_iso) {
    float depth = v_depthPlane.x + v_depthPlane.y;
    if (v_faceAxis != 2) {
      vec2 p = (gl_FragCoord.xy - u_assemblyRay.xy) * u_assemblyRay.zw;
      float onPlane = p.y + (v_faceAxis == 0 ? 0.5 * p.x : -0.5 * p.x);
      depth = ((v_depthPlane.x - onPlane) + v_depthPlane.y) / ${ISO_HEIGHT};
    }
    gl_FragDepth = 0.5 - 0.5 * u_depthScale * depth;
  }`
      : ''
  }
  ${
    bayer
      ? `// One complementary decision for every overlapping surface of an endpoint.
  const int ranks[16] = int[16](0,8,2,10,12,4,14,6,3,11,1,9,15,7,13,5);
  ivec2 pixel = ivec2(gl_FragCoord.xy) & 3;
  bool incoming = float(ranks[pixel.y*4+pixel.x])+0.5 < u_mask.y*16.0;
  if (u_mask.x != 0.0 && incoming != (u_mask.x > 0.0)) discard;`
      : ''
  }
  vec2 uv = mix(v_region.xy, v_region.zw, clamp(v_uv, 0.0, 1.0));
  vec3 base = texture(u_albedo, uv).rgb;
  vec2 mask = texture(u_masks, uv).rg;
  vec3 tinted = mix(base, base * v_tintEmissive.rgb, mask.r);
  vec3 light = normalize(vec3(-1.0, 1.0, 2.0));
  float lit = u_iso ? 0.4 + 0.6 * max(0.0, dot(transformedNormal(v_normal), light)) : 1.0;
  outColor = vec4(clamp(tinted * (lit + mask.g * v_tintEmissive.a), 0.0, 1.0), 1.0);
}
`,
  };
}

export function createLineShaders(solidAxis = false): ShaderSource<LineUniform> {
  // Whole, solid axis-aligned spans share the full SDF and join math. Make
  // the unused clipping, oblique projection and dash paths dead at link time.
  const period = solidAxis ? 'const float u_dashPeriod = 0.0;' : 'uniform float u_dashPeriod;';
  const lineGeometry = `
vec2 perpendicular(vec2 v) { return vec2(-v.y, v.x); }

vec2 divider(vec2 along, vec2 neighbor) {
  vec2 sum = along + neighbor;
  // A vanishing projected neighbor or a reversal makes a butt endpoint.
  return dot(neighbor, neighbor) > 0.0 && dot(sum, sum) > 1e-8 ? normalize(sum) : vec2(0.0);
}
`;
  return {
    name: solidAxis ? 'axis outline' : 'polyline',
    uniforms: [
      ...VIEW_UNIFORMS,
      'u_width',
      'u_cssPerPixel',
      'u_viewportOrigin',
      'u_cssOffset',
      'u_dash',
      'u_dashPeriod',
      'u_phasePerStep',
      'u_color',
    ],
    vertex:
      HEADER +
      projectionSnippet() +
      lineGeometry +
      `
layout(location=0) in vec3 a_spanStart;
layout(location=1) in vec3 a_spanEnd;
layout(location=2) in vec3 a_prev;
layout(location=3) in vec3 a_next;
layout(location=4) in vec3 a_path; // prefix high/low words, two cut bits and the axial bit
layout(location=5) in vec3 a_spanDirection;
layout(location=6) in vec3 a_cutStart;
layout(location=7) in vec3 a_cutEnd;
layout(location=8) in vec3 a_spanStartLow;
layout(location=9) in vec3 a_spanEndLow;
layout(location=10) in vec3 a_cutStartLow;
layout(location=11) in vec3 a_cutEndLow;
uniform float u_width;
uniform vec2 u_cssPerPixel;
${period}
uniform uvec2 u_phasePerStep;
flat out vec3 v_reference;
flat out vec2 v_direction;
flat out vec2 v_startDivider;
flat out vec2 v_endDivider;
flat out vec2 v_runStart;
flat out vec2 v_runEnd;

// Build the high and low words from 16-bit limbs.
uvec2 multiplyWords(uint a, uint b) {
  uint bottom = (a & 0xffffu) * (b & 0xffffu);
  uint middle = (a >> 16u) * (b & 0xffffu) + (bottom >> 16u);
  uint crossTerm = (a & 0xffffu) * (b >> 16u) + (middle & 0xffffu);
  uint high = (a >> 16u) * (b >> 16u) + (middle >> 16u) + (crossTerm >> 16u);
  return uvec2(high, (crossTerm << 16u) | (bottom & 0xffffu));
}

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

// Even a half-ulp error in the length of a long diagonal can move the
// pattern by several pixels. Recover the low word from the difference
// between the squared displacement and the squared rounded length.
vec2 planSteps(vec2 delta, vec2 tail, float t) {
  vec2 d = delta + tail;
  float span = length(d);
  if (span == 0.0) return vec2(0.0);
  vec3 v = vec3(d, span);
  vec3 hi = uintBitsToFloat(floatBitsToUint(v) & uvec3(0xfffff000u));
  vec3 lo = v - hi;
  vec3 q = v * v;
  vec3 error = ((hi * hi - q) + 2.0 * hi * lo) + lo * lo;
  float diff = (max(q.x, q.y) - q.z) + min(q.x, q.y);
  diff += (error.x + error.y - error.z) + 2.0 * dot(d, sumError(delta, tail, d));
  float steps = span * t;
  float low = productError(vec2(span), t, vec2(steps)).x + t * (diff / (2.0 * span));
  return vec2(steps, low);
}

vec2 cameraAnchor(LinePoint a, LinePoint b, vec2 first, vec2 last, out vec2 steps) {
  vec2 projected = last - first;
  float t = abs(projected.x) > abs(projected.y) ? -first.x / projected.x : -first.y / projected.y;
  t = clamp(t, 0.0, 1.0);
  vec2 delta = b.high - a.high;
  vec2 lowDelta = sumError(b.high, -a.high, delta)
    + (b.low - a.low);
  steps = !u_iso && u_dashPeriod > 0.0 ? planSteps(delta, lowDelta, t) : vec2(0.0);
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
  v_direction = lineDirection(a_spanDirection);
  v_startDivider = divider(v_direction, lineDirection(a_prev));
  v_endDivider = divider(v_direction, lineDirection(a_next));
  float aa = length(u_cssPerPixel);
  float radius = u_width * 0.5 + aa;
  LinePoint first = linePoint(a_spanStart, a_spanStartLow);
  LinePoint last = linePoint(a_spanEnd, a_spanEndLow);
  v_runStart = projectPoint(first);
  v_runEnd = projectPoint(last);
  ${solidAxis ? 'const int flags = 4;' : 'int flags = int(a_path.z);'}
  vec2 sectionStart = (flags & 1) != 0 ? projectPoint(linePoint(a_cutStart, a_cutStartLow)) : v_runStart;
  vec2 sectionEnd = (flags & 2) != 0 ? projectPoint(linePoint(a_cutEnd, a_cutEndLow)) : v_runEnd;
  v_reference = vec3(sectionStart, 0.0);
  bool axial = (flags & 4) != 0;
  vec2 anchorSteps = vec2(0.0);
  if (axial) {
    // All pieces shift from the true start by whole path steps before projection.
    vec2 axis = sign(planDelta(a_spanDirection));
    float steps = round(-dot(u_origin + first.high, axis));
    vec2 shift = steps * axis;
    vec2 anchor = first.high + shift;
    vec2 residual = first.low + sumError(first.high, shift, anchor);
    v_reference.xy = projectPoint(LinePoint(anchor, residual));
    anchorSteps.x = steps;
  } else {
    // Both sides of a cut must use the same reference for plan dashes.
    if (!u_iso && u_dashPeriod > 0.0) v_reference.xy = v_runStart;
    if (any(notEqual(v_runStart, v_runEnd)) && length(v_reference.xy) > length(u_css)) {
      v_reference.xy = cameraAnchor(first, last, v_runStart, v_runEnd, anchorSteps);
    }
  }
  if (u_dashPeriod > 0.0) {
    // Reduce both pairs of words with one copy of the integer phase math.
    vec4 words = vec4(a_path.xy, anchorSteps);
    vec4 phase = vec4(0.0);
    for (int i = 0; i < 4; ++i) {
      if (words[i] != 0.0) phase[i] = sign(words[i]) * prefixPhase(abs(words[i]));
    }
    float shift = u_iso && !axial ? dot(v_reference.xy - v_runStart, v_direction) : phase.z + phase.w;
    v_reference.z = (phase.x + phase.y) + shift;
  }
  vec2 normal = perpendicular(v_direction);
  vec2 corner = quadCorner();
  vec2 cut = corner.x == 0.0 ? v_startDivider : v_endDivider;
  // Terminate both quads at the cut. Rasterization gives the shared edge one
  // owner when both sections use the same span direction.
  int sideBit = corner.x == 0.0 ? 1 : 2;
  bool atCut = (flags & sideBit) != 0;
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
      HEADER +
      lineGeometry +
      `
uniform vec2 u_cssPerPixel;
uniform vec2 u_viewportOrigin;
uniform vec2 u_cssOffset;
uniform vec4 u_color;
uniform float u_width;
${solidAxis ? 'const vec2 u_dash = vec2(0.0);' : 'uniform vec2 u_dash;'}
${period}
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
  vec2 pixel = (gl_FragCoord.xy - u_viewportOrigin) * u_cssPerPixel + u_cssOffset;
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
}

export function createLabelShaders(range: number): ShaderSource<LabelUniform> {
  return {
    name: 'labels',
    uniforms: [
      'u_css',
      'u_scale',
      'u_field',
      'u_lightInk',
      'u_msdf',
      'u_sdf',
      'u_runs',
      'u_ground',
    ],
    vertex:
      HEADER +
      `
layout(location=0) in vec2 a_origin;
layout(location=1) in vec2 a_x;
layout(location=2) in vec2 a_y;
layout(location=3) in vec4 a_uv;
layout(location=4) in float a_kind;
uniform vec2 u_css;
out vec2 v_uv;
out vec2 v_offset;
flat out vec2 v_half;
flat out float v_kind;
flat out vec4 v_limits;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, (gl_VertexID >> 1) & 1);
  vec2 pixel = a_origin + corner.x * a_x + corner.y * a_y;
  gl_Position = vec4((2.0 * pixel / u_css - 1.0) * vec2(1.0, -1.0), 0.0, 1.0);
  v_uv = mix(a_uv.xy, a_uv.zw, corner);
  v_half = 0.5 * vec2(length(a_x), length(a_y));
  v_offset = (2.0 * corner - 1.0) * v_half;
  v_kind = a_kind;
  v_limits = a_uv + vec4(0.5, 0.5, -0.5, -0.5) / float(${LABEL_ATLAS_SIZE});
}
`,
    fragment:
      HEADER +
      `
uniform highp sampler2D u_msdf;
uniform highp sampler2D u_sdf;
uniform highp sampler2D u_runs;
uniform vec2 u_scale;
uniform vec3 u_field;
uniform bool u_lightInk;
uniform bool u_ground;
in vec2 v_uv;
in vec2 v_offset;
flat in vec2 v_half;
flat in float v_kind;
flat in vec4 v_limits;
out vec4 outColor;

// Keep filtering and the ground halo inside this run, even beside a reused slot.
vec4 runAt(vec2 offset) {
  vec2 uv = clamp(v_uv + offset / float(${LABEL_ATLAS_SIZE}), v_limits.xy, v_limits.zw);
  return textureLod(u_runs, uv, 0.0);
}

void main() {
  float sd = 0.0;
  if (v_kind == 0.0) {
    vec3 msd = textureLod(u_msdf, v_uv, 0.0).rgb;
    sd = max(min(msd.r, msd.g), min(max(msd.r, msd.g), msd.b)) - 0.5;
  } else if (v_kind == 3.0) {
    sd = textureLod(u_sdf, clamp(v_uv, v_limits.xy, v_limits.zw), 0.0).r - 0.5;
  }
  vec2 gradient = vec2(dFdx(sd), dFdy(sd));
  // Two taps straddling a thin stem can see the same distance. Use the
  // projected em normal as a lower bound when the local gradient collapses.
  float scale = v_kind == 3.0
    ? float(${LABEL_ATLAS_SIZE}) / float(${SDF_RANGE})
    : float(textureSize(u_msdf, 0).y) / float(${range});
  vec2 normal = vec2(dFdx(v_uv.y), dFdy(v_uv.y)) * scale;
  vec3 ink = u_lightInk ? vec3(0.90) : vec3(0.009);
  vec3 paper = mix(u_field, u_lightInk ? vec3(0.008) : vec3(1.0), 0.6);
  float aa = 1.0 / min(u_scale.x, u_scale.y);

  if (v_kind == 0.0 || v_kind == 3.0) {
    float width = clamp(max(length(gradient), 0.75 * length(normal)), 1.0 / 255.0, 1.0);
    float css = max(length(gradient * u_scale), 0.75 * length(normal * u_scale));
    // Linear blending optically thins dark ink on light paper. Keep both
    // the subpixel weight compensation and the CSS halo inside the field.
    float room = 0.5 - width * 0.5;
    float weight = u_lightInk ? 0.0 : min(0.24 * width, room);
    sd += weight;
    float halo = u_ground ? min(1.15 * css, room - weight) : 0.0;
    float fill = clamp(0.5 + sd / width, 0.0, 1.0);
    float coverage = clamp(0.5 + (sd + halo) / width, 0.0, 1.0);
    outColor = vec4(ink * fill + paper * (coverage - fill), coverage);
  } else if (v_kind == 4.0) {
    vec4 run = runAt(vec2(0.0));
    // Approximate 1 - (1 - coverage)^2.2 for dark ink on light paper.
    // Scale all four channels to preserve the premultiplied hue.
    if (!u_lightInk) run *= 2.0 - run.a;
    if (u_ground) {
      // Two texels per CSS pixel. Dilate alpha behind the premultiplied color.
      float halo = max(runAt(vec2(-2.0, 0.0)).a, runAt(vec2(2.0, 0.0)).a);
      halo = max(halo, max(runAt(vec2(0.0, -2.0)).a, runAt(vec2(0.0, 2.0)).a));
      halo = max(halo, max(runAt(vec2(-1.5, -1.5)).a, runAt(vec2(1.5, 1.5)).a));
      halo = max(halo, max(runAt(vec2(-1.5, 1.5)).a, runAt(vec2(1.5, -1.5)).a));
      run += vec4(paper, 1.0) * (halo * (1.0 - run.a));
    }
    outColor = run;
  } else if (v_kind == 1.0) {
    vec2 q = abs(v_offset) - v_half + 5.5;
    float edge = min(max(q.x, q.y), 0.0) + length(max(q, vec2(0.0))) - 5.0;
    float alpha = 0.96 * clamp(0.5 - edge / aa, 0.0, 1.0);
    float rim = clamp(0.5 + (edge + 0.8) / aa, 0.0, 1.0);
    outColor = vec4(mix(paper, ink, 0.18 * rim) * alpha, alpha);
  } else {
    // The local y axis always points from the plaque to the anchor.
    vec2 p = v_offset - vec2(0.0, v_half.y - v_half.x);
    float edge = min(length(p) - 2.2, max(abs(p.x) - 0.7, p.y));
    float fill = clamp(0.5 - edge / aa, 0.0, 1.0);
    float alpha = clamp(0.5 - (edge - 1.0) / aa, 0.0, 1.0);
    outColor = vec4(ink * fill + paper * (alpha - fill), alpha);
  }
}
`,
  };
}

const fullscreenVertex =
  HEADER +
  `
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

// The destination already holds A. Let fixed-function blending interpolate
// premultiplied RGBA before highlights, specimen views and the canvas resolve.
export function createBlendShaders(): ShaderSource<'u_linear'> {
  return {
    name: 'blend',
    uniforms: ['u_linear'],
    vertex: fullscreenVertex,
    fragment:
      HEADER +
      `
uniform highp sampler2D u_linear;
out vec4 outColor;
void main() {
  outColor = texelFetch(u_linear, ivec2(gl_FragCoord.xy), 0);
}
`,
  };
}

export function createResolveShaders(lod = false): ShaderSource<ResolveUniform> {
  return {
    name: 'resolve',
    uniforms: [
      ...(lod ? (['u_next', 'u_clip', 'u_progress'] as const) : []),
      'u_linear',
      'u_alpha',
      'u_premultiply',
    ],
    vertex: fullscreenVertex,
    fragment:
      HEADER +
      `
vec3 encodeSrgb(vec3 rgb) {
  return mix(12.92 * rgb, 1.055 * pow(rgb, vec3(1.0 / 2.4)) - 0.055,
    greaterThan(rgb, vec3(0.0031308)));
}

${
  lod
    ? `uniform highp sampler2D u_next;
uniform vec4 u_clip;
uniform float u_progress;`
    : ''
}
uniform highp sampler2D u_linear;
uniform bool u_alpha;
uniform bool u_premultiply;
out vec4 outColor;
void main() {
  vec4 c = texelFetch(u_linear, ivec2(gl_FragCoord.xy), 0);
  ${
    lod
      ? `if (u_progress > 0.0 && all(greaterThanEqual(gl_FragCoord.xy,u_clip.xy))
      && all(lessThan(gl_FragCoord.xy,u_clip.zw))) {
    c = mix(c, texelFetch(u_next, ivec2(gl_FragCoord.xy), 0), u_progress);
  }`
      : ''
  }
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
}
