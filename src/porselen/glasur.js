// The drawing programs. The light that falls on the porcelain is baked (scripts/porselen/bake.py, Cycles) and read as a
// picture; what moves with the eye, the shine in the glaze and the gold, is worked out here, from the same lamps.
const HEAD = `#version 300 es
precision highp float;
uniform vec3 uEye; uniform vec2 uLean; uniform float uGold;`;

// One softbox seen in the reflection r: where it hangs (d), how wide and tall it looks (h), how soft its edge is.
const LAMPS = `
float box(vec3 r, vec3 d, vec2 h, float soft) {
  vec3 s = normalize(cross(vec3(0., 0., 1.), d)), t = cross(d, s);
  float k = dot(r, d);
  if (k <= .02) return 0.;
  vec2 p = abs(vec2(dot(r, s), dot(r, t)) / k) - h;
  vec2 q = 1. - smoothstep(vec2(-soft), vec2(soft), p);
  return q.x * q.y;
}
// The lamps of the pictures. They follow the pointer a little, so the shine glides over the glaze.
float lamps(vec3 r, float soft) {
  float turn = uLean.x * .34, tip = uLean.y * .16;
  mat2 m = mat2(cos(turn), -sin(turn), sin(turn), cos(turn));
  vec3 key = normalize(vec3(m * vec2(-.86, .34), .38 + tip)), back = normalize(vec3(m * vec2(-.1, .87), .5 + tip * .6)), fill = normalize(vec3(m * vec2(.83, -.32), .46));
  return 1.55 * box(r, key, vec2(.2, .32), soft) + 1.05 * box(r, back, vec2(.5, .1), soft) + .34 * box(r, fill, vec2(.28), soft);
}
// The gold sees the whole room: a light ceiling, the table's green from below, and the lamps.
vec3 gold(vec3 n, vec3 v) {
  vec3 r = reflect(-v, n);
  float up = r.z * .5 + .5;
  vec3 room = mix(vec3(.50, .53, .47), vec3(1.02, 1.04, 1.), smoothstep(.36, .92, up));
  float l = lamps(r, .12);
  vec3 c = vec3(.93, .72, .38) * (room * .96 + l * .95) + vec3(.03, .012, .0);
  float f = pow(1. - max(dot(n, v), 0.), 4.);
  c = mix(c, room + l, f * .35);
  return c / (1. + max(max(c.r, c.g), c.b) * .16);
}`;

export const LAND_V = `${HEAD}
in vec3 aPos; uniform mat4 uView; out vec3 vPos;
void main() { vPos = aPos; gl_Position = uView * vec4(aPos, 1.); }`;

export const LAND_F = `${HEAD}
uniform sampler2D uLys, uForm; uniform vec4 uMap; uniform float uNear; in vec3 vPos; out vec4 o;
${LAMPS}
void main() {
  if (vPos.z < 0.) discard;
  vec2 at = vec2(vPos.x / uMap.x + .5, .5 - vPos.y / uMap.y);
  vec3 light = texture(uLys, at).rgb, shape = texture(uForm, at + uMap.zw).rgb;
  vec2 xy = shape.rg * 2. - 1.;
  vec3 n = normalize(vec3(xy, sqrt(max(.05, 1. - dot(xy, xy)))));
  vec3 v = normalize(uEye - vPos), r = reflect(-v, n);
  float f = .045 + .955 * pow(1. - max(dot(n, v), 0.), 5.);
  // close up the glaze is calmer: the lamps are drawn out over ground that has no finer shape to break them
  vec3 c = light + (f * 1.25 + .006) * lamps(r, .09 + .16 * uNear) * (1. - .62 * uNear) * vec3(1., .985, .96);
  c += f * .35 * mix(vec3(.55, .72, .67), vec3(.94, .98, .97), r.z * .5 + .5) * (1. - light);
  c *= 1.075 + .03 * uNear; // as stillbilder.py does with the still picture
  float g = shape.b, w = max(fwidth(g) * .8, .012), in_ = smoothstep(.5 - w, .5 + w, g) * uGold;
  if (in_ > .001) {
    vec2 d = vec2(textureOffset(uForm, at + uMap.zw, ivec2(1, 0)).b - textureOffset(uForm, at + uMap.zw, ivec2(-1, 0)).b,
                  textureOffset(uForm, at + uMap.zw, ivec2(0, -1)).b - textureOffset(uForm, at + uMap.zw, ivec2(0, 1)).b);
    vec3 m = normalize(vec3(n.xy - d * 1.25, n.z));
    // where the gold meets the porcelain lies a hair of shade
    c *= 1. - .22 * smoothstep(.36, .5, g) * uGold;
    c = mix(c, gold(m, v) * (.62 + .38 * light.g), in_);
  }
  o = vec4(min(c, 1.), 1.);
}`;

export const TABLE_F = `${HEAD}
uniform sampler2D uSkygge; uniform vec4 uMap; in vec3 vPos; out vec4 o;
void main() {
  vec2 at = vec2(vPos.x / uMap.x + .5, .5 - vPos.y / uMap.y);
  vec2 rim = smoothstep(vec2(0.), vec2(.03), at) * smoothstep(vec2(0.), vec2(.03), 1. - at);
  float a = min(1., texture(uSkygge, at).r * 1.12) * rim.x * rim.y;
  o = vec4(vec3(.035, .165, .14) * a, a);
}`;

// A found clinic: a drop of gold on the glaze. Drawn as a flat square that looks like a ball.
export const DROP_V = `${HEAD}
in vec2 aCorner; in vec4 aDrop; // x, y, z, and when it lands
uniform mat4 uView; uniform vec3 uRight, uUp; uniform vec4 uSize; // radius, the clock, the marked one, shadow
flat out float vMark; out vec2 vUv; out vec3 vPos;
void main() {
  float t = clamp((uSize.y - aDrop.w) / .55, 0., 1.), fall = (1. - t) * (1. - t);
  float mark = float(gl_InstanceID) == uSize.z ? 1. : 0.;
  float r = uSize.x * smoothstep(0., .3, t) * (1. + .55 * mark);
  vec3 p = aDrop.xyz;
  vUv = aCorner; vMark = mark;
  if (uSize.w > .5) p += vec3(aCorner * r * (1.75 + 1.4 * fall), .004);
  else p += vec3(0., 0., r * .55 + fall * uSize.x * 26.) + (uRight * aCorner.x + uUp * aCorner.y) * r;
  vPos = p; gl_Position = uView * vec4(p, 1.);
  if (t <= 0.) gl_Position = vec4(2., 2., 2., 1.);
  gl_Position.z -= (uSize.w > .5 ? .0012 : .004) * gl_Position.w;
}`;
export const DROP_F = `${HEAD}
uniform vec3 uRight, uUp; uniform vec4 uSize; flat in float vMark; in vec2 vUv; in vec3 vPos; out vec4 o;
${LAMPS}
void main() {
  float d = length(vUv);
  if (uSize.w > .5) { float a = .42 * pow(max(0., 1. - d), 1.6); o = vec4(vec3(.03, .12, .1) * a, a); return; }
  float a = 1. - smoothstep(1. - fwidth(d) * 1.4, 1., d);
  if (a <= 0.) discard;
  vec3 v = normalize(uEye - vPos), n = normalize(uRight * vUv.x + uUp * vUv.y + v * sqrt(max(0., 1. - d * d)));
  vec3 c = gold(n, v) * (.72 + .28 * n.z);
  c = mix(c, vec3(.02, .2, .165) + lamps(reflect(-v, n), .08) * .8, vMark);
  o = vec4(min(c, 1.) * a, a);
}`;
