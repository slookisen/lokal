// Shader code for the cornfield on the producers' page. Noise, sky and tone come from glsl.js. As there, no pow() has
// a base that can be negative, and no smoothstep() has its edges the wrong way round.

export const FIELD = /* glsl */ `
uniform vec3 uCam, uAmbient, uCorn;
uniform float uTime, uAmbientPower, uSunPower, uExposure, uFog;
float square(float x) { return x * x; }
float facing(vec3 a, vec3 b) { return clamp(dot(a, b), 0., 1.); }`;

/** The rolling ground, and the gusts that cross it. ground() is also in aker.js, for the camera. */
export const WIND = /* glsl */ `
float ground(vec2 p) { return .55 * sin(p.x * .045 + .6) * cos(p.y * .035) + .22 * sin(p.x * .11 + p.y * .07) - .0128 * max(-p.y - 30., 0.); }
vec2 wind(vec2 p) {
  vec2 way = normalize(vec2(.86, -.5));
  float gust = fbm(p * .085 - way * uTime * .42), flutter = valueNoise(p * .42 - way * uTime * 1.25);
  float sway = sin(uTime * 2.6 + p.x * 2.1 + p.y * 1.7) * .5 + .5;
  return way * (smoothstep(.28, .78, gust) * .52 + flutter * .17 + sway * .035);
}`;

/** Sky, clouds, four ridges with spruces, and the farm on the hill with light in its windows. */
export const HORIZON_FRAGMENT = /* glsl */ `
varying vec2 vPos;
uniform mat4 uFromScreen;
uniform vec3 uFarm;
uniform float uClouds, uLamps;
float spruces(float x, float scale) {
  float tall = 0., cell = floor(x * scale);
  for (int k = -2; k <= 2; k++) {
    float i = cell + float(k), a = hash(vec2(i, scale)), b = hash(vec2(i + 31., scale));
    float middle = (i + .5 + (b - .5) * .9) / scale, t = 1. - abs(x - middle) * scale / (.42 + .30 * b);
    tall = max(tall, (.35 + .65 * a * a) * clamp(t, 0., 1.) * (1. + .10 * sin(t * 26. + a * 9.) * step(0., t)));
  }
  return tall;
}
float box(vec2 p, vec2 size) { vec2 d = abs(p) - size; return max(d.x, d.y); }
float inside(float distance, float soft) { return 1. - smoothstep(-soft, soft, distance); }
void main() {
  vec4 far = uFromScreen * vec4(vPos, 1., 1.);
  vec3 d = normalize(far.xyz / far.w - uCam), c = sky(d);
  if (d.y > -.05) {
    vec2 p = d.xz / (max(d.y, 0.) + .13) * .62;
    float t = uTime * .006, bent = fbm(p * 1.7 - t) * .8;
    float n = fbm(p * vec2(.7, 2.4) + t + bent), lit = fbm(p * vec2(.7, 2.4) + t + uSun.xz * .14 + bent);
    vec3 cloud = mix(uAmbient * uAmbientPower * .85 + uHorizon * .12, uGlow * .75 + uSunColor * uSunPower * .16, clamp((n - lit) * 4.5 + .5, 0., 1.));
    c = mix(c, cloud, smoothstep(.46, .80, n) * uClouds * smoothstep(-.02, .10, d.y) * .78);
    vec2 g = vec2(atan(d.x, -d.z) * 70., d.y * 80.), cell = floor(g);
    float star = 1. - smoothstep(0., .06, length(fract(g) - vec2(hash(cell + 7.1), hash(cell + 3.3)) * .7 - .15));
    c += star * step(.88, hash(cell)) * uStars * smoothstep(.12, .4, d.y);
  }
  float az = atan(d.x, -d.z), el = d.y + uCam.y * .0009;
  vec3 haze = skyWithoutSun(normalize(vec3(d.x, .03, d.z)));
  for (int i = 0; i < 4; i++) {
    float l = float(i), ridge = .098 - l * .021 + (fbm(vec2(az * (2.2 + l * 1.3) + l * 9.7, l)) - .5) * (.095 - l * .014), top = ridge;
    if (i >= 2) top += spruces(az + l, 230. - l * 42.) * (.0085 + l * .0052) * smoothstep(.30, .62, valueNoise(vec2(az * 5. + l * 4., l))) * (.65 + .7 * valueNoise(vec2(az * 21., l + 3.)));
    vec3 k = mix(vec3(.030, .050, .045) * (uAmbient * uAmbientPower * 2.2) + uSunColor * uSunPower * .006, haze, .80 - l * .17);
    k = mix(k, haze, (1. - smoothstep(ridge - .065, ridge + .01, el)) * .45);
    c = mix(c, k, inside(el - top, fwidth(el) * 1.1 + .00012));
  }
  // The farm: barn, house, storehouse and five spruces.
  vec2 f = vec2(az - uFarm.x, el - uFarm.y) / uFarm.z;
  float soft = fwidth(f.y) * 1.1;
  float roof = max(f.y - 1.12, abs(f.x) - 1.04 + max(f.y - .66, 0.) * .42);
  float barn = min(box(f - vec2(0., .28), vec2(.95, .40)), max(roof, .64 - f.y));
  vec2 h = f - vec2(-1.75, 0.), s = f - vec2(1.62, 0.);
  float house = min(box(h - vec2(0., .24), vec2(.40, .34)), max(abs(h.x) * .95 + h.y - 1.02, .54 - h.y));
  float store = min(box(s - vec2(0., .16), vec2(.20, .16)), min(box(s - vec2(0., .48), vec2(.31, .18)), max(abs(s.x) * .9 + s.y - 1., .62 - s.y)));
  float trees = 1.;
  for (int i = 0; i < 5; i++) {
    float n = float(i);
    vec2 o = f - vec2(-2.6 - n * .42 + .13 * sin(n * 5.), 0.);
    trees = min(trees, max(abs(o.x) * 3.1 + o.y - (1.05 + .45 * sin(n * 3.7 + 1.)) + .05 * sin(o.y * 34.), -o.y - .4));
  }
  float walls = min(barn, min(house, store));
  vec3 paint = mix(vec3(.10, .020, .014), vec3(.012, .022, .020), step(trees, walls)) * (uAmbient * uAmbientPower * 2.6) + uSunColor * uSunPower * .004;
  c = mix(c, mix(paint, haze, .26), inside(min(walls, trees), soft));
  float window = min(min(box(h - vec2(-.17, .27), vec2(.055, .075)), box(h - vec2(.15, .27), vec2(.055, .075))), box(f - vec2(.45, .22), vec2(.05)));
  c += vec3(1., .55, .18) * (inside(window, soft) * 1.7 + exp(-max(window, 0.) * 9.) * .16) * (.35 + uLamps);
  gl_FragColor = finish(c);
}`;

/** The ground under the corn, which far away is all there is to see of the field. */
export const GROUND_VERTEX = /* glsl */ `
varying vec3 vWorld;
void main() {
  vWorld = position;
  vWorld.y = ground(vWorld.xz) + smoothstep(26., 60., length(vWorld.xz - uCam.xz)) * .86;
  gl_Position = projectionMatrix * viewMatrix * vec4(vWorld, 1.);
}`;

const HAZE = /* glsl */ `
vec3 hazed(vec3 c, float distance, vec3 view) {
  return mix(c, skyWithoutSun(normalize(vec3(-view.x, .03, -view.z))), 1. - exp(-pow(distance * .0072 * uFog, 1.35)));
}`;

export const GROUND_FRAGMENT = /* glsl */ `${HAZE}
varying vec3 vWorld;
void main() {
  float distance = length(uCam - vWorld), gust = length(wind(vWorld.xz));
  vec3 view = normalize(uCam - vWorld);
  float rows = fbm(vWorld.xz * vec2(3., 1.4)), ears = valueNoise(vWorld.xz * vec2(16., 5.)), behind = pow(facing(-view, uSun), 5.);
  vec3 corn = uCorn * (.42 + .5 * rows + .28 * ears);
  vec3 c = corn * (uAmbient * uAmbientPower * .8 + uSunColor * uSunPower * (.10 + .30 * behind + .26 * gust)) * smoothstep(18., 46., distance);
  c += uCorn * uAmbient * .03 + uSunColor * uSunPower * behind * gust * .10;
  gl_FragColor = finish(hazed(c, distance, view));
}`;

/**
 * One straw. `part`: which part of it (0 stem, 1 leaf, 2 grain, 3 awn), how high up, and which side. `place`: where it
 * stands in the patch, its height and its turn. The patch follows the camera, but each straw stands still in the world.
 */
export const CORN_VERTEX = /* glsl */ `
attribute vec3 part;
attribute vec4 place;
uniform vec2 uPatch;
uniform float uPixel;
varying vec3 vWorld, vPart;
varying float vTone, vGust, vFar;
void main() {
  vec2 middle = vec2(uCam.x, uCam.z - uPatch.y * .44);
  vec2 foot = mod(place.xy * uPatch - middle + uPatch * .5, uPatch) - uPatch * .5 + middle;
  float far = length(foot - uCam.xz), turn = place.w * 6.2832, tall = .80 + .30 * place.z + .10 * valueNoise(foot * .5);
  vec3 p = position;
  p.xz = mat2(cos(turn), sin(turn), -sin(turn), cos(turn)) * p.xz;
  vec2 push = wind(foot);
  vec2 lean = (push * (.35 + .75 * place.z) + vec2(sin(place.z * 40.), cos(place.z * 70.)) * .10) * p.y * p.y * 1.05;
  float nod = smoothstep(.80, 1.12, part.y) * (.05 + .10 * place.z) * step(1.5, part.x);
  lean += normalize(push + .01) * nod * .55;
  p.xz += lean * tall;
  p.y = p.y * tall - dot(lean, lean) * .42 * tall - nod * .12;
  float whole = 1. - smoothstep(uPatch.y * .42, uPatch.y * .60, far);
  vWorld = vec3(foot.x + p.x, ground(foot) + p.y * mix(.7, 1., whole), foot.y + p.z);
  if (far < .55) vWorld.y -= (.55 - far) * 2.2; // none right in the lens
  vTone = place.z; vGust = length(push); vFar = far; vPart = part;
  // Stems and awns are thinner than a pixel at a distance: they are turned to the camera and kept about that wide.
  if (part.x < .5 || part.x > 2.5) {
    float own = part.x < .5 ? .0021 : .0007, depth = -(viewMatrix * vec4(vWorld, 1.)).z;
    vec3 across = normalize(cross(vec3(0., 1., 0.), uCam - vWorld));
    vWorld += across * part.z * (max(own, depth * uPixel * .55) - own * .2);
  }
  gl_Position = projectionMatrix * viewMatrix * vec4(vWorld, 1.);
}`;

export const CORN_FRAGMENT = /* glsl */ `${HAZE}
varying vec3 vWorld, vPart;
varying float vTone, vGust, vFar;
void main() {
  vec3 view = normalize(uCam - vWorld);
  bool grain = vPart.x > 1.5 && vPart.x < 2.5, awn = vPart.x > 2.5;
  float behind = facing(-view, uSun), wide = pow(behind, 6.), tight = pow(behind, 40.);
  float shade = .05 + .95 * square(smoothstep(.05, .95, vPart.y));
  vec3 k = uCorn * (.62 + .55 * vTone);
  k = mix(k, k * vec3(.78, .98, .62), step(vPart.x, 1.5) * .35 * (1. - clamp(vPart.y, 0., 1.)));
  if (grain) k *= .72 + .55 * (.5 + .5 * vPart.z);
  if (awn) k = mix(k, vec3(1., .86, .58), .45);
  float through = awn ? 1.45 : grain ? .52 : .60; // the low sun shines through it
  vec3 sun = uSunColor * uSunPower;
  vec3 c = k * (uAmbient * uAmbientPower * .95 * shade + sun * (.11 + .10 * (vPart.z * .5 + .5) + vGust * .16) * shade);
  c += k * sun * wide * through * shade * .62 + sun * tight * through * .30 * shade;
  gl_FragColor = finish(hazed(c, vFar, view));
}`;

/** Glints that rise from the corn. */
export const GLINTS_VERTEX = /* glsl */ `
attribute vec4 place;
uniform float uPixel, uGlint;
varying float vPower;
void main() {
  float life = fract(place.z + uTime * (.030 + .030 * place.w));
  vec2 foot = vec2((place.x - .5) * 26., -place.y * 24.) + uCam.xz;
  vec3 p = vec3(foot.x + sin(uTime * .6 + place.w * 40.) * .35 + life * 1.6, ground(foot) + .75 + life * life * 5.5 * (.4 + uGlint), foot.y);
  p.x += sin(life * 9. + place.x * 20.) * .22;
  vec4 at = viewMatrix * vec4(p, 1.);
  gl_Position = projectionMatrix * at;
  vPower = -at.z < .6 ? 0. : smoothstep(0., .08, life) * (1. - life) * uGlint * (.5 + .5 * sin(uTime * 3. + place.w * 90.));
  gl_PointSize = clamp((.030 + .045 * place.w * place.w) / (max(-at.z, .6) * uPixel), 1.5, 60.);
}`;

export const GLINTS_FRAGMENT = /* glsl */ `
varying float vPower;
void main() {
  float d = length(gl_PointCoord * 2. - 1.), core = exp(-d * d * 20.);
  gl_FragColor = vec4(mix(vec3(1., .62, .24), vec3(1., .93, .78), exp(-d * d * 18.)) * (core * 1.4 + exp(-d * d * 4.) * .20 * max(1. - d, 0.)) * vPower, 1.);
}`;
