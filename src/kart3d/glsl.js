// Shader code shared by the map's materials. Every pow() has a base that cannot be negative: with a negative one the
// result is undefined, and some graphics cards then draw black or nothing.

/** The curve of the earth and the rings that spread from a place. */
export const COMMON = /* glsl */ `
uniform vec3 uCam, uAmbient, uHaze, uRingColor;
uniform float uCurve, uTime, uAmbientPower, uSunPower, uExposure, uFog;
uniform vec4 uRing[4];
uniform float uRingWidth;
float square(float x) { return x * x; }
float facing(vec3 a, vec3 b) { return clamp(dot(a, b), 0., 1.); }
vec3 bend(vec3 p) { vec2 d = p.xz - uCam.xz; p.y -= dot(d, d) * uCurve; return p; }
float rings(vec2 p) {
  float sum = 0.;
  for (int i = 0; i < 4; i++) {
    vec4 r = uRing[i];
    if (r.w <= 0.) continue;
    float d = length(p - r.xy), w = uRingWidth + r.z * .045;
    sum += r.w * (exp(-square((d - r.z) / w)) + .10 * (1. - smoothstep(0., max(r.z, .001), d)) * step(d, r.z));
  }
  return sum;
}`;

export const NOISE = /* glsl */ `
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float valueNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3. - 2. * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
float fbm(vec2 p) {
  float a = .5, s = 0.;
  for (int i = 0; i < OCTAVES; i++) { s += a * valueNoise(p); p = mat2(1.6, 1.2, -1.2, 1.6) * p; a *= .5; }
  return s;
}`;

export const SKY = /* glsl */ `
uniform vec3 uSun, uZenith, uHorizon, uGlow, uSunColor;
uniform float uStars, uDisc;
vec3 skyWithoutSun(vec3 d) {
  float h = max(d.y, 0.), s = facing(normalize(vec3(d.x + 1e-5, 0., d.z)), normalize(vec3(uSun.x, 0., uSun.z))), m = facing(d, uSun);
  vec3 c = mix(mix(uHorizon, uGlow, pow(s, 4.)), uZenith, 1. - exp(-h * 8.5));
  c += uGlow * pow(s, 9.) * exp(-h * 13.) * .30;
  return c + uSunColor * uDisc * pow(m, 22.) * .045;
}
vec3 sky(vec3 d) {
  float m = facing(d, uSun);
  return skyWithoutSun(d) + uSunColor * uDisc * (smoothstep(.99978, .99992, m) * 6. + pow(m, 3000.) * 1.3 + pow(m, 420.) * .30 + pow(m, 60.) * .10);
}
vec3 farAway(vec3 c, float distance, vec3 view, float density) {
  return mix(c, skyWithoutSun(normalize(vec3(-view.x, .02, -view.z))), 1. - exp(-pow(distance * density * uFog, 2.4)));
}`;

/** Film curve and a grain fine enough to hide banding in the sky. */
export const TONE = /* glsl */ `
vec3 tone(vec3 c) { c = max(c, 0.); c = (c * (2.51 * c + .03)) / (c * (2.43 * c + .59) + .14); return pow(clamp(c, 0., 1.), vec3(1. / 2.2)); }
float grain(vec2 p, float t) { return (fract(sin(dot(p + t * 61.7, vec2(12.9898, 78.233))) * 43758.5453) - .5) * .016; }
vec4 finish(vec3 c) { return vec4(tone(c * uExposure) + grain(gl_FragCoord.xy, fract(uTime)), 1.); }`;

/** From the scene to the maps, and where a neighbouring country lies in haze. */
export const MAPS = /* glsl */ `
uniform vec4 uArea;
uniform float uHeightScale;
uniform sampler2D tHeight, tMask;
vec2 toMap(vec2 xz) { return vec2((-xz.y * 100. - uArea.x) / (uArea.y - uArea.x), (uArea.w + xz.x * 100.) / (uArea.w - uArea.z)); }
float onMap(vec2 uv) { return step(0., uv.x) * step(uv.x, 1.) * step(0., uv.y) * step(uv.y, 1.); }
float neighbours(vec2 uv, vec3 mask) {
  float land = clamp(mask.g - mask.r, 0., 1.);
  float east = smoothstep(.62, .95, uv.y + .10 * sin(uv.x * 7.) + .05 * sin(uv.x * 17.)) * (1. - mask.r);
  return max(land, max(east, step(1., uv.y)));
}`;

export const SKY_VERTEX = /* glsl */ `
varying vec2 vPos;
void main() { vPos = position.xy; gl_Position = vec4(position.xy, 1., 1.); }`;

export const SKY_FRAGMENT = /* glsl */ `
varying vec2 vPos;
uniform mat4 uFromScreen;
uniform float uDip;
void main() {
  vec4 far = uFromScreen * vec4(vPos, 1., 1.);
  vec3 d = normalize(far.xyz / far.w - uCam);
  d = normalize(vec3(d.x, d.y + uDip, d.z));
  vec3 c = sky(d);
  if (uStars > .01 && d.y > 0.) {
    vec2 g = vec2(atan(d.x, -d.z) * 150., d.y * 170.), cell = floor(g);
    float r = hash(cell);
    vec2 at = vec2(hash(cell + 7.1), hash(cell + 3.3)) * .7 + .15;
    float star = (1. - smoothstep(0., .09, length(fract(g) - at))) * step(.93, r);
    c += star * uStars * (.5 + .5 * sin(uTime * 2. + r * 400.)) * smoothstep(.02, .35, d.y) * vec3(.75, .9, 1.) * (r - .93) * 14.;
  }
  gl_FragColor = finish(c);
}`;

/** A flat sheet that follows the curve: the sea (uLevel 0) and the two layers of mist. */
export const SHEET_VERTEX = /* glsl */ `
attribute float row;
uniform vec2 uGrid;
uniform float uSize, uLevel;
varying vec3 vWorld;
void main() {
  vec2 g = vec2(position.x, position.y + row) / uGrid - .5;
  vWorld = vec3(g.x * uSize, uLevel, g.y * uSize);
  gl_Position = projectionMatrix * viewMatrix * vec4(bend(vWorld), 1.);
}`;

// NEAR_GROUND: there may be ground close by over the country's own (naer.js). Without it both are as they were.
export const SEA_FRAGMENT = /* glsl */ `
varying vec3 vWorld;
uniform sampler2D tGlow;
void main() {
  vec2 uv = toMap(vWorld.xz);
  float inside = onMap(uv);
  vec3 mask = texture2D(tMask, uv).rgb * inside;
  vec3 V = normalize(uCam - vWorld);
  float D = length(uCam - vWorld);
  vec2 p = vWorld.xz * 26.;
  float t = uTime * .12;
  vec2 swell = vec2(fbm(p + t) - .5, fbm(p + 31. - t) - .5), n = swell * .42 / (1. + D * .18);
#ifdef NEAR_GROUND
  n = mix(n, ripples((vWorld.xz - uWideBox.xy) * 100., D) + swell * .06, uClose);
#endif
  vec3 N = normalize(vec3(n.x, 1., n.y)), R = reflect(-V, N);
  R.y = abs(R.y) + .015;
  float F = .03 + .97 * pow(1. - facing(V, N), 4.);
  vec3 c = mix(uAmbient * uAmbientPower * vec3(.10, .17, .20), sky(R) * .92, clamp(F * 1.25, 0., 1.));
  c += uSunColor * uSunPower * pow(facing(normalize(V + uSun), N), 420.) * 2.2 * (1. - .75 * smoothstep(.2, .5, uSun.y));
  float coast = mask.b * (1. - mask.g);
  c += (uAmbient * uAmbientPower * .55 + uSunColor * uSunPower * .06) * coast * coast * .8;
  c += texture2D(tGlow, uv).rgb * inside * .5 * (.4 + F);
  c += uRingColor * rings(vWorld.xz) * .55;
#ifdef NEAR_GROUND
  c += vec3(1., .55, .2) * uFarm.w * exp(-square(length(vWorld.xz - uFarm.xy) / .010)) * .05;
  c = valley(c, V, D, vWorld, 0., max(uNearOn * edgeOf(uvIn(vWorld.xz, uNearBox)), uWideOn * edgeWide(uvIn(vWorld.xz, uWideBox))));
#endif
  c = mix(c, uHaze * (.75 + .35 * fbm(vWorld.xz * 3. + uTime * .02)), neighbours(uv, mask) * .6);
  gl_FragColor = finish(farAway(c, D, V, .037));
}`;

export const LAND_VERTEX = /* glsl */ `
attribute float row;
uniform vec2 uGrid;
varying vec2 vUv;
varying vec3 vWorld;
varying float vMetres;
void main() {
  vUv = vec2(position.x, position.y + row) / uGrid;
  vMetres = texture2D(tHeight, vUv).r;
  vWorld = vec3(-mix(uArea.w, uArea.z, vUv.y) / 100., vMetres * uHeightScale - .003, -mix(uArea.x, uArea.y, vUv.x) / 100.);
  gl_Position = projectionMatrix * viewMatrix * vec4(bend(vWorld), 1.);
}`;

export const LAND_FRAGMENT = /* glsl */ `
uniform sampler2D tNormal, tGlow;
varying vec2 vUv;
varying vec3 vWorld;
varying float vMetres;
float shadow(vec3 p) {
  float along = length(uSun.xz), t = .012, open = 1.;
  for (int i = 0; i < SHADOW_STEPS; i++) {
    vec3 q = p + uSun * t / along;
    float ground = texture2D(tHeight, toMap(q.xz)).r * uHeightScale;
    open = min(open, 1. + (q.y - ground) * 46. / (t * 4. + .12));
    if (open <= 0. || q.y > .12) break;
    t = t * SHADOW_GROWTH + .004;
  }
  return clamp(open, 0., 1.);
}
void main() {
  if (texture2D(tMask, vUv).r < .42) discard;
#ifdef NEAR_GROUND
  if (insideBox(vWorld.xz, uNearBox, uNearOn, .012) > .5 || insideBox(vWorld.xz, uWideBox, uWideOn, .012) > .5 && share(edgeWide(uvIn(vWorld.xz, uWideBox)) * uWideOn) > .996) discard;
#endif
  vec3 tn = texture2D(tNormal, vUv).rgb;
  vec2 n = tn.rg * 2. - 1.;
  vec3 N = normalize(vec3(n.y * 1.35, sqrt(max(1. - dot(n, n), .02)), -n.x * 1.35));
  float open = tn.b, h = vMetres, north = clamp((-vWorld.z * 100. + 850.) / 1700., 0., 1.), steep = 1. - N.y, grainy = fbm(vWorld.xz * 90.);
  // What grows where: forest, fields low and flat, heath above the tree line, bare rock where it is steep, snow on top.
  vec3 forest = mix(vec3(.018, .050, .032), vec3(.050, .082, .038), grainy), field = mix(vec3(.13, .115, .045), vec3(.075, .10, .04), grainy);
  vec3 rock = mix(vec3(.075, .088, .095), vec3(.15, .155, .158), grainy);
  vec3 ground = mix(forest, field, (1. - smoothstep(30., 260., h)) * (1. - smoothstep(.02, .10, steep)) * .8);
  ground = mix(ground, vec3(.085, .088, .062), smoothstep(mix(780., 300., north), mix(1150., 560., north), h + grainy * 160.));
  ground = mix(ground, rock, smoothstep(.16, .42, steep));
  float snowLine = mix(1180., 560., north), snow = smoothstep(snowLine, snowLine + 360., h + (grainy - .5) * 420.) * (1. - smoothstep(.30, .62, steep));
  ground = mix(ground, vec3(.80, .85, .90), snow);
  vec3 V = normalize(uCam - vWorld);
  float D = length(uCam - vWorld), sun = facing(N, uSun), lit = sun > 0. ? shadow(vWorld + vec3(0., .004, 0.)) : 0.;
  vec3 c = ground * (uSunColor * uSunPower * sun * lit + uAmbient * uAmbientPower * (.35 + .65 * N.y) * open * open);
  c += ground * uGlow * .25 * facing(N, normalize(vec3(-uSun.x, .25, -uSun.z))) * open;
  c += snow * uSunColor * uSunPower * pow(facing(reflect(-V, N), uSun), 14.) * .12 * lit;
  c += uGlow * pow(1. - facing(V, N), 3.) * .10 * (.3 + lit);
  c += texture2D(tGlow, vUv).rgb * (dot(ground, vec3(.4)) * 5.5 + .05) * (.35 + .65 * open);
  c += uRingColor * rings(vWorld.xz) * (.10 + ground * 3.2) * (.5 + .5 * open);
  c = farAway(c, D, V, .036);
  gl_FragColor = finish(mix(c, uHaze, exp(-max(vWorld.y, 0.) * 26.) * (1. - exp(-D * .05 * uFog)) * .38));
}`;

export const MIST_FRAGMENT = /* glsl */ `
varying vec3 vWorld;
uniform float uLevel, uDensity, uMist;
void main() {
  vec2 uv = toMap(vWorld.xz);
  float inside = onMap(uv), ground = texture2D(tHeight, uv).r * uHeightScale * inside;
  vec3 mask = texture2D(tMask, uv).rgb * inside;
  float t = uTime * .012;
  vec2 drift = vec2(t, -t * .6);
  float curl = fbm(vWorld.xz * 3.4 - t) * 1.1, n = fbm(vWorld.xz * 1.5 + drift + curl), D = length(uCam - vWorld);
  float a = smoothstep(.36, .78, n + neighbours(uv, mask) * .34 + .05 * smoothstep(4., 16., D));
  a *= smoothstep(0., .030, uLevel - ground) * smoothstep(.25, 1.3, D) * uDensity * uMist;
  float towardsSun = fbm(vWorld.xz * 1.5 + uSun.xz * .09 + drift + curl);
  vec3 V = normalize(uCam - vWorld);
  vec3 c = mix(uHaze * .72, uHaze + uSunColor * uSunPower * .13, clamp((n - towardsSun) * 3.2 + .55, 0., 1.));
  c += uSunColor * uSunPower * .05 * pow(facing(-V, uSun), 4.) + uRingColor * rings(vWorld.xz) * .5;
  float far = 1. - exp(-pow(D * .036 * uFog, 2.4));
  gl_FragColor = vec4(tone(farAway(c, D, V, .036) * uExposure), a * (1. - far * .4));
}`;

/** How bright a producer's light is now: from what it was to what the last selection made it, a little apart from the others. */
const LIGHT_STATE = /* glsl */ `
attribute float seed, before, after;
uniform float uChange, uReveal;
float strength() {
  float m = clamp(uChange * 1.6 - seed * .6, 0., 1.);
  return mix(before, after, m * m * (3. - 2. * m)) * smoothstep(seed * .8, seed * .8 + .2, uReveal);
}`;

/**
 * TINTED: every light has a colour of its own (norge.js, `tint`), for the map of all three services on agentplatform.no.
 * Without it the lights are Rett fra Bonden's gold.
 */
const TINT_VERTEX = /* glsl */ `
#ifdef TINTED
attribute vec3 tint;
varying vec3 vTint;
#define PASS_TINT vTint = tint;
#else
#define PASS_TINT
#endif`;
const TINT_FRAGMENT = /* glsl */ `
#ifdef TINTED
varying vec3 vTint;
#define LIGHT_CORE mix(vTint, vec3(1.), .38)
#define LIGHT_HALO vTint
#define LIGHT_ON_GROUND vTint
#else
#define LIGHT_CORE vec3(1., .93, .78)
#define LIGHT_HALO vec3(1., .50, .14)
#define LIGHT_ON_GROUND vec3(1., .52, .18)
#endif`;

export const LIGHTS_VERTEX = /* glsl */ `${LIGHT_STATE}
attribute float claimed;
uniform float uPixels, uPointMax, uSquash, uSmall;
varying float vStrength, vTwinkle;
${TINT_VERTEX}
void main() {
  float s = strength();
  vStrength = s;
  PASS_TINT
  vTwinkle = .82 + .18 * sin(uTime * (1. + seed * 2.) + seed * 90.);
  vec4 q = viewMatrix * vec4(bend(vec3(position.x, position.y * uSquash, position.z)), 1.);
  gl_Position = projectionMatrix * q;
  // Its glow stands in front of the ground it lies on, not cut off by it.
  vec4 front = projectionMatrix * vec4(q.xyz * (1. - min(.030 * (1. - uSmall) / length(q.xyz), .3)), 1.);
  gl_Position.z = (front.z / front.w - .0006) * gl_Position.w;
  gl_PointSize = clamp((.030 + .030 * claimed + .045 * max(s - 1., 0.)) * uPixels / -q.z * (.6 + .4 * s) * uSmall, 2.2, uPointMax);
}`;

export const LIGHTS_FRAGMENT = /* glsl */ `
uniform float uLights;
varying float vStrength, vTwinkle;
${TINT_FRAGMENT}
void main() {
  float d = length(gl_PointCoord * 2. - 1.);
  if (d > 1.) discard;
  float s = clamp(vStrength, 0., 2.2);
  vec3 light = (LIGHT_CORE * exp(-d * d * 42.) * 2.4 + LIGHT_HALO * exp(-d * d * 7.) * (1. - d) * .62) * s * vTwinkle * uLights;
  // In daylight a light cannot be seen: it turns into a pin.
  float pin = (1. - smoothstep(.30, .42, d)) * clamp(1. - uLights * 1.5, 0., 1.) * clamp(s, 0., 1.);
  gl_FragColor = vec4(light + mix(vec3(.96, .40, .10), vec3(1.), 1. - smoothstep(.14, .20, d)) * pin, pin);
}`;

/** The same lights seen from straight above, drawn small and soft: the glow they throw on the ground. */
export const GLOW_VERTEX = /* glsl */ `${LIGHT_STATE}
uniform vec4 uArea;
varying float vStrength;
${TINT_VERTEX}
void main() {
  float s = strength();
  vStrength = s;
  PASS_TINT
  vec2 k = vec2((-position.z * 100. - uArea.x) / (uArea.y - uArea.x), (uArea.w + position.x * 100.) / (uArea.w - uArea.z));
  gl_Position = vec4(k * 2. - 1., 0., 1.);
  gl_PointSize = 16. + 10. * max(s - 1., 0.);
}`;

export const GLOW_FRAGMENT = /* glsl */ `
uniform float uLights;
varying float vStrength;
${TINT_FRAGMENT}
void main() {
  vec2 q = gl_PointCoord * 2. - 1.;
  float d = dot(q, q);
  if (d > 1.) discard;
  gl_FragColor = vec4(LIGHT_ON_GROUND * exp(-d * 4.5) * (1. - d) * .075 * vStrength * vStrength * min(uLights, 1.), 1.);
}`;

/** A thin beam of light over each producer a search found. */
export const BEAMS_VERTEX = /* glsl */ `
attribute vec3 foot;
attribute float shown, seed;
uniform float uRise, uBeamHeight, uSquash, uBeamWidth;
varying vec2 vPos;
varying float vStrength;
void main() {
  float g = clamp(uRise * 1.5 - seed * .5, 0., 1.), rest = 1. - g;
  float s = shown * (1. - rest * rest * rest);
  vStrength = s;
  vPos = position.xy;
  vec3 b = bend(vec3(foot.x, foot.y * uSquash, foot.z)), V = uCam - b, side = normalize(cross(vec3(0., 1., 0.), V));
  vec3 p = b + side * position.x * .012 * uBeamWidth * (.5 + length(V) * .22) + vec3(0., position.y * uBeamHeight * (.55 + .45 * seed) * s, 0.);
  gl_Position = projectionMatrix * viewMatrix * vec4(s > .01 ? p : vec3(0., -99., 0.), 1.);
}`;

export const BEAMS_FRAGMENT = /* glsl */ `
uniform float uBeamPower;
varying vec2 vPos;
varying float vStrength;
void main() {
  float x2 = vPos.x * vPos.x;
  float a = (exp(-x2 * 26.) * 1.1 + exp(-x2 * 4.) * .22) * pow(clamp(1. - vPos.y, 0., 1.), 1.6);
  gl_FragColor = vec4(vec3(1., .66, .28) * a * vStrength * uBeamPower, 1.);
}`;

/** A road of light over the land, drawn from one end to the other. */
export const ROUTE_VERTEX = /* glsl */ `
attribute vec3 onward;
attribute vec2 place;
uniform vec2 uScreen;
uniform float uSquash, uWidth, uLift;
varying vec2 vPlace;
void main() {
  vPlace = place;
  mat4 m = projectionMatrix * viewMatrix;
  vec4 a = m * vec4(bend(vec3(position.x, position.y * uSquash + uLift, position.z)), 1.), b = m * vec4(bend(vec3(onward.x, onward.y * uSquash + uLift, onward.z)), 1.);
  vec2 d = normalize((b.xy / b.w - a.xy / a.w) * uScreen + vec2(1e-5, 0.));
  a.xy += vec2(-d.y, d.x) * place.y * uWidth / uScreen * 2. * a.w;
  gl_Position = a;
}`;
export const ROUTE_FRAGMENT = /* glsl */ `
varying vec2 vPlace;
uniform float uDrawn;
void main() {
  if (vPlace.x > uDrawn) discard;
  float across = abs(vPlace.y), core = exp(-across * across * 26.), glow = exp(-across * across * 5.) * (1. - across);
  float pulse = pow(.5 + .5 * sin((vPlace.x * 9. - uTime * .35) * 6.2831), 12.), head = exp(-square((uDrawn - vPlace.x) * 40.)) * step(uDrawn, .999);
  gl_FragColor = vec4(vec3(1., .80, .50) * core * (1.05 + pulse * .9 + head * 3.) + vec3(1., .47, .12) * glow * (.42 + pulse * .3 + head), 1.);
}`;
