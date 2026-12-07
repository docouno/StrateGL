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

export const volumeShaders: ShaderSource<
  ViewUniform | 'u_depth' | 'u_albedo' | 'u_masks' | 'u_region'
> = {
  name: 'volume',
  uniforms: [...viewUniforms, 'u_depth', 'u_albedo', 'u_masks', 'u_region'],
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
uniform vec2 u_depth;
out vec3 v_normal;
out vec2 v_uv;
flat out vec4 v_tintEmissive;

void main() {
  vec3 p = a_anchor + a_position * a_scale;
  float depth = u_iso ? H * (p.x + p.y) + p.z : p.z;
  gl_Position = vec4(clipXY(projectPosition(p)), -(u_depth.x * depth + u_depth.y), 1.0);
  v_normal = a_normal / a_scale;
  v_uv = a_uv;
  v_tintEmissive = a_tintEmissive;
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
out vec4 outColor;

void main() {
  vec2 uv = mix(u_region.xy, u_region.zw, clamp(v_uv, 0.0, 1.0));
  vec3 base = texture(u_albedo, uv).rgb;
  vec2 mask = texture(u_masks, uv).rg;
  vec3 tinted = mix(base, base * decodeSrgb(v_tintEmissive.rgb), mask.r);
  vec3 light = normalize(vec3(-1.0, -1.0, 2.0));
  float lit = u_iso ? 0.4 + 0.6 * max(0.0, dot(normalize(v_normal), light)) : 1.0;
  outColor = vec4(clamp(tinted * (lit + mask.g * v_tintEmissive.a), 0.0, 1.0), 1.0);
}
`,
};

const lineGeometry = `
vec2 perpendicular(vec2 v) { return vec2(-v.y, v.x); }

vec2 direction(vec2 v) {
  float size = length(v);
  return size > 0.0 ? v / size : vec2(0.0);
}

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
layout(location=4) in float a_prefix;
layout(location=6) in vec2 a_section;
layout(location=7) in vec3 a_spanDirection;
layout(location=8) in vec3 a_spanStart;
layout(location=9) in vec3 a_spanEnd;
layout(location=10) in vec4 a_spanResidual;
uniform float u_width;
uniform vec2 u_cssPerPixel;
uniform float u_dashPeriod;
uniform uvec2 u_phasePerStep;
flat out vec3 v_reference;
flat out vec2 v_direction;
flat out vec2 v_startDivider;
flat out vec2 v_endDivider;
flat out vec2 v_extensions;
flat out vec2 v_runStart;
flat out vec2 v_runEnd;

uvec2 multiplyWords(uint a, uint b) {
  // GLSL ES 3.00 has no extended multiply. Keep the 64-bit product in two words.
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

// Collinear sections and their neighbor descriptors can have different lengths.
vec3 axisDirection(vec3 v) {
  float largest = max(max(abs(v.x), abs(v.y)), abs(v.z));
  return largest > 0.0 ? v / largest : vec3(0.0);
}

float joinExtent(vec2 cut, vec2 along, float radius) {
  return radius * abs(dot(cut, perpendicular(along))) / max(0.00001, dot(cut, along));
}

// Only a nearby corner can change coverage or fold the dash phase at a cut.
// A negative result marks a partition boundary with no corner in reach.
float sectionExtension(vec3 point, vec3 axis, float distanceWorld, float cssPerWorld,
    vec2 sectionPoint, float reach, bool hasSource, inout vec2 cut, inout vec2 runEnd) {
  float distanceCss = hasSource ? length(sectionPoint - runEnd) : distanceWorld * cssPerWorld;
  if (distanceCss > reach) {
    cut = vec2(0.0);
    return -1.0;
  }
  if (!hasSource) {
    vec3 shift = axis * distanceWorld;
    vec3 end = point + shift;
    runEnd = projectPosition(end, sumError(point.xy, shift.xy, end.xy));
  }
  return distanceCss;
}

vec2 spanCut(vec2 start, vec2 end, float fraction) {
  return floatBitsToInt(fraction) < 0 ? mix(end, start, -fraction) : mix(start, end, fraction);
}

void main() {
  vec2 sectionStart = projectPosition(a_start);
  vec2 sectionEnd = projectPosition(a_end);
  bool hasSource = any(notEqual(a_spanDirection, vec3(0.0)));
  vec3 axis = axisDirection(hasSource ? a_spanDirection : a_end - a_start);
  v_direction = direction(projectDelta(axis));
  v_startDivider = divider(v_direction, direction(projectDelta(axisDirection(a_prev))));
  v_endDivider = divider(v_direction, direction(projectDelta(axisDirection(a_next))));
  float aa = length(u_cssPerPixel);
  float radius = u_width * 0.5 + aa;
  v_runStart = hasSource ? projectPosition(a_spanStart, a_spanResidual.xy) : sectionStart;
  v_runEnd = hasSource ? projectPosition(a_spanEnd, a_spanResidual.zw) : sectionEnd;
  bvec2 sliced = hasSource ? lessThan(a_section, vec2(1.0)) : greaterThan(a_section, vec2(0.0));
  if (hasSource) {
    sectionStart = sliced.x ? spanCut(v_runStart, v_runEnd, a_section.x) : v_runStart;
    sectionEnd = sliced.y ? spanCut(v_runStart, v_runEnd, a_section.y) : v_runEnd;
  }
  v_reference = vec3(sectionStart, u_dashPeriod > 0.0 ? prefixPhase(a_prefix) : 0.0);
  bool axial = axis.z == 0.0 && ((axis.x == 0.0) != (axis.y == 0.0));
  if (axial) {
    // Shift the phase origin by whole path steps before projection. A distant
    // screen-space start has already lost the low bits of the pixel position.
    bool sourceStart = hasSource && !sliced.x;
    vec3 start = sourceStart ? a_spanStart : a_start;
    vec2 residual = sourceStart ? a_spanResidual.xy : vec2(0.0);
    float steps = round(-dot(u_origin + start.xy, axis.xy));
    vec2 shift = steps * axis.xy;
    vec2 anchor = start.xy + shift;
    v_reference.xy = projectPosition(vec3(anchor, start.z), residual + sumError(start.xy, shift, anchor));
    if (u_dashPeriod > 0.0) v_reference.z += sign(steps) * prefixPhase(abs(steps));
  }
  v_extensions = vec2(0.0);
  if (any(sliced)) {
    vec3 worldDirection = normalize(axis);
    float cssPerWorld = length(projectDelta(worldDirection));
    float reach = 2.0 * (aa + joinExtent(v_startDivider, v_direction, radius)
      + joinExtent(v_endDivider, v_direction, radius));
    if (sliced.x) v_extensions.x = sectionExtension(a_start, -worldDirection, a_section.x,
      cssPerWorld, sectionStart, reach, hasSource, v_startDivider, v_runStart);
    if (sliced.y) v_extensions.y = sectionExtension(a_end, worldDirection, a_section.y,
      cssPerWorld, sectionEnd, reach, hasSource, v_endDivider, v_runEnd);
  }
  vec2 normal = perpendicular(v_direction);
  vec2 corner = quadCorner();
  vec2 cut = corner.x == 0.0 ? v_startDivider : v_endDivider;
  // Terminate both quads at the cut. Rasterization gives the shared edge one
  // owner when both sections use the same span direction.
  bool atCut = corner.x == 0.0 ? sliced.x : sliced.y;
  float extension = atCut ? 0.0 : aa + joinExtent(cut, v_direction, radius);
  vec2 anchor = corner.x == 0.0 ? sectionStart : sectionEnd;
  if (axial) {
    // Keep the offscreen quad corners close enough for their stroke width to
    // remain representable, including in the middle of a long isometric line.
    float distance = dot(anchor - v_reference.xy, v_direction);
    float reach = length(u_css) + length(v_reference.xy) + radius + extension;
    if (abs(distance) > reach) anchor = v_reference.xy + sign(distance) * reach * v_direction;
  }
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
flat in vec2 v_extensions;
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
  } else if (v_extensions.x >= 0.0) {
    coverage = min(coverage, edge(-dot(atRunStart, along), along));
  }
  if (dot(v_endDivider, v_endDivider) > 0.0) {
    float cutDistance = dot(atRunEnd, v_endDivider);
    if (cutDistance >= 0.0) discard;
    float fromJoin = dot(atRunEnd, along);
    fold = max(min(fold, -fromJoin), 2.0 * cutDistance / dot(v_endDivider, along) - fromJoin);
    coverage = min(coverage, bevel(atRunEnd, along, v_endDivider,
      -sign(dot(normal, v_endDivider)), radius));
  } else if (v_extensions.y >= 0.0) {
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
