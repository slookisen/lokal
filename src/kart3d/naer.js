// The ground around one place, close up: 36 x 36 km from Kartverket's heights, with real fields, forest and water, and
// 144 x 144 km around that a little coarser, so there is no edge to see from any height.
// It lies in the same axes as the country (projeksjon.js) and grows out of it: with `uNearOn` at 0 it is the country's
// own ground, at 1 the close one, and it always meets the country at its edge.
import { DataTexture, FloatType, LinearFilter, LinearMipmapLinearFilter, NoColorSpace, RedFormat, Texture } from "./tre.js";
import { toPlane, toScene } from "./projeksjon.js";

// As in scripts/kart3d/lag-terreng.py. The close squares lie on a grid, so neighbours share one.
export const HALF_KM = 18;
export const WIDE_KM = 72;
const GRID_KM = 12;
const SIDE = 360;

export const NEAR = /* glsl */ `
uniform vec3 uNearBox, uWideBox;
uniform float uNearOn, uWideOn;
float insideBox(vec2 xz, vec3 box, float on, float inset) { vec2 d = abs(xz - box.xy) / box.z; return step(.001, on) * step(max(d.x, d.y), 1. - inset); }
vec2 uvIn(vec2 xz, vec3 box) { return vec2(.5 - (xz.y - box.y) / (2. * box.z), .5 + (xz.x - box.x) / (2. * box.z)); }
float edgeOf(vec2 uv) { vec2 d = min(uv, 1. - uv); return smoothstep(0., .13, min(d.x, d.y)); }
float edgeWide(vec2 uv) { vec2 d = min(uv, 1. - uv); return smoothstep(0., .27, min(d.x, d.y)); }
/** How much of the wider ground shows over the country's own near its edge, so there is no line to see between them. */
float share(float w) { return smoothstep(.01, .30, w); }`;

export const CLOSE = /* glsl */ `
uniform vec4 uFarm;
uniform float uBase, uClose;
/** Noise with its slope: value, and how it changes along each axis. */
vec3 bumps(vec2 p) {
  vec2 i = floor(p), f = fract(p), k = f * f * (3. - 2. * f), dk = 6. * f * (1. - f);
  float a = hash(i), b = hash(i + vec2(1, 0)), c = hash(i + vec2(0, 1)), d = hash(i + vec2(1, 1));
  return vec3(mix(mix(a, b, k.x), mix(c, d, k.x), k.y), dk * vec2(mix(b - a, d - c, k.y), mix(c - a, d - b, k.x)));
}
/** The sea and the lakes close up: ripples, and a breeze that leaves some of it still. km: from the middle of the close ground. */
vec2 ripples(vec2 km, float D) {
  float t = uTime * .5, breeze = smoothstep(.3, .75, valueNoise(km * .55 + t * .03));
  vec2 n = bumps(km * vec2(9., 5.) + t * vec2(.5, .2)).yz * .016 * exp(-D * .5) + bumps(km * vec2(21., 13.) - t * vec2(.6, .5)).yz * .022 * exp(-D * 1.2) + bumps(km * vec2(57., 38.) + t).yz * .03 * exp(-D * 3.);
  return n * (.35 + breeze);
}
/** Mist that lies along the valley floor in the evening, thickest a little away from the camera. */
vec3 valley(vec3 c, vec3 V, float D, vec3 P, float metres, float edge) {
  vec2 km = (P.xz - uWideBox.xy) * 100.;
  float up = (metres - uBase) / 190.;
  float n = fbm(km * .42 + vec2(uTime * .012, 0.) + fbm(km * .9 - uTime * .008)), a = exp(-max(up, 0.) * max(up, 0.) * 2.4) * smoothstep(.34, .80, n) * smoothstep(.05, .30, D) * .62 * edge * (1. - smoothstep(.7, 2.1, D));
  vec3 m = uHaze * .82 + uSunColor * uSunPower * (.045 + .09 * pow(facing(-V, uSun), 3.)) + vec3(1., .55, .2) * uFarm.w * .22 * exp(-square(length(P.xz - uFarm.xy) / .028));
  return mix(c, m, a);
}
`;

const SHARED = /* glsl */ `
uniform sampler2D tNearH, tNearN, tNearD, tWideH, tWideN, tWideD, tNormal, tGlow;
#ifdef WIDE
#define BOX uWideBox
#else
#define BOX uNearBox
#endif
float metresIn(vec2 xz) {
  vec2 w = uvIn(xz, uWideBox);
  float h = mix(texture2D(tHeight, toMap(xz)).r, texture2D(tWideH, w).r, edgeWide(w) * uWideOn);
#ifndef WIDE
  vec2 n = uvIn(xz, uNearBox);
  h = mix(h, texture2D(tNearH, n).r, edgeOf(n) * uNearOn);
#endif
  return h;
}`;

export const NEAR_VERTEX = /* glsl */ `${SHARED}
attribute float row;
uniform vec2 uGrid;
varying vec2 vUv, vKm;
varying vec3 vWorld;
varying float vMetres;
varying vec2 vEdges;
void main() {
  vUv = vec2(position.x, position.y + row) / uGrid;
  vec2 xz = vec2(BOX.x + (vUv.y - .5) * 2. * BOX.z, BOX.y - (vUv.x - .5) * 2. * BOX.z), w = uvIn(xz, uWideBox);
  vKm = vec2(xz.x - uWideBox.x, uWideBox.y - xz.y) * 100.;
  vMetres = metresIn(xz);
  float wide = edgeWide(w) * uWideOn, near = 0., blue = texture2D(tWideD, w).b, lift = mix(-.0031, .00002, wide);
#ifndef WIDE
  near = edgeOf(vUv) * uNearOn; blue = mix(blue, texture2D(tNearD, vUv).b, wide > .001 ? near : 1.); lift = mix(lift - .00006, .00004, near);
#endif
  vEdges = vec2(near, wide);
  float sea = step(.42, blue) * step(vMetres, 14.); // the sea is drawn by the sea
  vWorld = vec3(xz.x, mix(vMetres * uHeightScale, -.0006, sea * max(near, wide)) + lift, xz.y);
  vec4 seen = viewMatrix * vec4(bend(vWorld), 1.);
#ifdef WIDE
  seen.xyz *= 1. - .004 * (1. - smoothstep(.2, .5, wide)) / max(length(seen.xyz), .05); // where the two lie on each other: in front of the country's own
#endif
  gl_Position = projectionMatrix * seen;
}`;

export const NEAR_FRAGMENT = /* glsl */ `${SHARED}${CLOSE}
varying vec2 vUv, vKm, vEdges;
varying vec3 vWorld;
varying float vMetres;
float groundAt(vec2 xz) { return metresIn(xz) * uHeightScale; }
float shadow(vec3 p) {
  float along = length(uSun.xz), t = .0016, open = 1.;
  for (int i = 0; i < SHADOW_STEPS + SHADOW_MORE; i++) {
    vec3 q = p + uSun * t / along;
    open = min(open, 1. + (q.y - groundAt(q.xz)) * 60. / (t * 4. + .02));
    if (open <= 0. || q.y > .12) break;
    t = t * 1.27 + .0009;
  }
  return clamp(open, 0., 1.);
}
/** Fields side by side, long and narrow, turned a little from farm to farm: which one, and how near its border. */
vec3 plots(vec2 p) {
  vec2 farm = floor(p * .42 + .3 * vec2(sin(p.y * .9), sin(p.x * .8))); float t = hash(farm) * 3.14159;
  vec2 q = mat2(cos(t), -sin(t), sin(t), cos(t)) * p; float row = floor(q.y * 3.4);
  float wide = 1.1 + hash(vec2(row, farm.x)) * 1.5, x = q.x * wide + hash(vec2(row, farm.y + 3.)) * 7., cell = floor(x);
  vec2 e = vec2(.5 - abs(fract(x) - .5), .5 - abs(fract(q.y * 3.4) - .5)) / vec2(wide, 3.4);
  return vec3(hash(vec2(cell, row) + farm * 17.), hash(vec2(row, cell) + farm * 5. + 3.7), min(e.x, e.y));
}
vec3 slope(vec3 t) { vec2 q = clamp((t.rg * 255. - 127.5) / 127.5, -.985, .985); q /= 1. - abs(q); float E = uHeightScale * 1e5; return normalize(vec3(-q.y * E, 1., q.x * E)); }
void main() {
#ifdef WIDE
  float part = share(vEdges.y);
  if (insideBox(vWorld.xz, uNearBox, uNearOn, .03) > .5 || part < .004) discard;
#else
  const float part = 1.;
#endif
  vec2 map = toMap(vWorld.xz), wideUv = uvIn(vWorld.xz, uWideBox);
  float vEdge = max(vEdges.x, vEdges.y);
  vec3 cover = texture2D(tWideD, wideUv).rgb, wn = texture2D(tWideN, wideUv).rgb;
#ifndef WIDE
  cover = mix(cover, texture2D(tNearD, vUv).rgb, vEdges.y > .001 ? vEdges.x : 1.);
  vec3 tn = texture2D(tNearN, vUv).rgb;
#endif
  float D = length(uCam - vWorld), fine = exp(-D * 2.2), sea = 1. - texture2D(tMask, map).r;
  vec3 V = normalize(uCam - vWorld);
  float jag = (valueNoise(vKm * 11.) + valueNoise(vKm * 29.) * .6 - .8) * exp(-D * 1.6);
  float wet = smoothstep(.45, .62, cover.b) * vEdge;
  if (vEdge < .5 && sea > .58) discard;
  if (wet > .5) {
    if (vMetres < 14.) discard;
    vec2 n = ripples(vKm, D);
    vec3 N = normalize(vec3(n.x, 1., n.y)), R = reflect(-V, N); R.y = abs(R.y) + .01;
    float F = .035 + .965 * pow(1. - facing(V, N), 4.);
    vec3 w = mix(uAmbient * uAmbientPower * vec3(.07, .13, .15), sky(R) * .9, clamp(F * 1.2, 0., 1.));
    w += uSunColor * uSunPower * pow(facing(normalize(V + uSun), N), 420.) * 1.9;
    float fd = length((vWorld.xz - uFarm.xy) * vec2(1.)) / max(uFarm.z, .001);
    w += vec3(1., .55, .2) * uFarm.w * exp(-fd * fd * .8) * .10 + uRingColor * rings(vWorld.xz) * .5 + texture2D(tGlow, map).rgb * .4;
    gl_FragColor = finish(farAway(valley(w, V, D, vWorld, vMetres, vEdge), D, V, .037)); gl_FragColor.a = part; return;
  }
  vec3 bn = texture2D(tNormal, map).rgb; vec2 bq = bn.rg * 2. - 1.;
  vec3 N = normalize(mix(vec3(bq.y * 1.35, sqrt(max(1. - dot(bq, bq), .02)), -bq.x * 1.35), slope(wn), vEdges.y));
  float open = mix(bn.b, wn.b, vEdges.y);
#ifndef WIDE
  N = normalize(mix(N, slope(tn), vEdges.x)); open = mix(open, tn.b, vEdges.x);
#endif
  float h = vMetres, north = clamp((-vWorld.z * 100. + 850.) / 1700., 0., 1.);
  vec3 d1 = bumps(vKm * 2.3), d2 = bumps(vKm * 6.1 + 7.), d3 = bumps(vKm * 15.7 + 3.), d4 = FINEST;
  float w2 = exp(-D * .5), w3 = exp(-D * 1.1), w4 = exp(-D * 3.2); d2 = vec3(mix(.5, d2.x, w2), d2.yz * w2);
  float grainy = mix(fbm(vWorld.xz * 90.), d1.x * .34 + d2.x * .28 + d3.x * .22 + d4.x * .16, vEdge);
  float canopy = d3.x * .55 * w3 + d4.x * .45 * w4 + .5 * (1. - .55 * w3 - .45 * w4), steep = 1. - N.y;
  vec3 real = normalize(vec3(N.x, N.y * 2.2, N.z)); float rough = 1. - real.y; // as steep as it is, not as drawn
  vec3 plot = plots(vKm); plot.xy = mix(vec2(.47, .5), plot.xy, exp(-D * .32));
  vec3 forest = mix(vec3(.009, .027, .020), vec3(.034, .062, .028), canopy * .7 + d1.x * .45 - .08);
  forest = mix(forest, mix(vec3(.018, .050, .032), vec3(.050, .082, .038), grainy) * 1.05 + vec3(.012, .004, 0.), 1. - exp(-D * .7)); // from afar as the country is drawn
  forest = mix(forest, vec3(.085, .085, .030), smoothstep(.62, .80, d2.x * .6 + d3.x * .4) * .35 * (1. - north));
  vec3 field = mix(mix(vec3(.195, .150, .055), vec3(.080, .118, .036), smoothstep(.40, .55, plot.x)), vec3(.105, .070, .040), step(.80, plot.y));
  field *= (.80 + .35 * plot.y) * mix(1., .35 + .65 * smoothstep(.006, .022, plot.z), w3);
  vec3 heath = mix(vec3(.050, .052, .032), vec3(.110, .098, .060), grainy * 1.2 - .1);
  float strata = .5 + .5 * sin(h * .055 + d1.x * 9. + d2.x * 4.);
  vec3 rock = mix(vec3(.040, .050, .058), vec3(.180, .178, .172), clamp((d2.x * .3 + d3.x * .35 + d4.x * .35 - .5) * 1.9 + .42 + (strata - .5) * .22, 0., 1.));
  float tree = mix(smoothstep(.38, .52, cover.g + jag * .35), 1. - smoothstep(mix(780., 300., north), mix(1150., 560., north), h), 1. - vEdge);
  float open_ = smoothstep(.40, .56, cover.r + jag * .10) * (1. - smoothstep(mix(520., 160., north), mix(700., 300., north), h)) * (1. - smoothstep(.012, .045, rough + (d2.x - .5) * .02)) * vEdge;
  vec3 ground = mix(heath, forest, tree);
  vec3 pasture = mix(vec3(.050, .072, .028), vec3(.120, .118, .052), grainy);
  ground = mix(ground, pasture, smoothstep(.40, .56, cover.r + jag * .2) * (1. - tree) * (1. - smoothstep(.10, .24, rough)) * vEdge * .85);
  ground = mix(ground, field, open_ * (1. - tree * .9));
  ground = mix(ground, rock, smoothstep(.13, .30, rough + (grainy - .5) * .16));
  float snowLine = mix(1180., 560., north), snow = smoothstep(snowLine, snowLine + 360., h + (grainy - .5) * 380. + (d3.x - .5) * 260. * w3 + (d4.x - .5) * 200. * w4) * (1. - smoothstep(.20, .40, rough + (d2.x - .5) * .16));
  ground = mix(ground, vec3(.80, .85, .90), snow);
  // What the heights are too coarse to show: gullies and ledges, the crowns of trees, drifts of snow.
  float wild = (1. - open_ * (1. - tree)) * (.35 + smoothstep(.04, .22, rough)) * vEdge;
  vec2 relief = (d1.yz * .16 + d2.yz * .22 * w3 + d3.yz * .16 * w3) * wild * (1. - .45 * snow) + (d3.yz * .20 * w3 + d4.yz * .30 * w4) * tree * vEdge;
  N = normalize(N - vec3(relief.x, 0., relief.y));
  float sun = facing(N, uSun), lit = sun > 0. ? shadow(vWorld + vec3(0., .0006, 0.)) : 0.;
  vec3 c = ground * (uSunColor * uSunPower * sun * lit + uAmbient * uAmbientPower * (.35 + .65 * N.y) * open * open);
  c += ground * uGlow * .25 * facing(N, normalize(vec3(-uSun.x, .25, -uSun.z))) * open;
  c += snow * uSunColor * uSunPower * pow(facing(reflect(-V, N), uSun), 14.) * .12 * lit;
  c += uGlow * pow(1. - facing(V, N), 3.) * .07 * (.3 + lit);
  c += texture2D(tGlow, map).rgb * (dot(ground, vec3(.4)) * 5.5 + .05) * (.35 + .65 * open) * mix(1., .55, vEdge);
  float fd = length(vWorld.xz - uFarm.xy) / max(uFarm.z, .001);
  vec3 lamp = mix(ground, vec3(dot(ground, vec3(.33))), .55) + .012;
  c += vec3(1., .58, .25) * uFarm.w * (exp(-fd * fd * 7.) * 7. + exp(-fd * fd * .8) * 1.9) * lamp * (.4 + .6 * open);
  c += uRingColor * rings(vWorld.xz) * (.10 + ground * 3.2) * (.5 + .5 * open);
  c = valley(c, V, D, vWorld, vMetres, vEdge);
  c = farAway(c, D, V, .036);
  gl_FragColor = finish(mix(c, uHaze, exp(-max(vWorld.y, 0.) * 26.) * (1. - exp(-D * .05 * uFog)) * .38));
  gl_FragColor.a = part;
}`;

const texture = (bitmap) => {
  const t = new Texture(bitmap);
  Object.assign(t, { flipY: false, colorSpace: NoColorSpace, minFilter: LinearMipmapLinearFilter, anisotropy: 8, needsUpdate: true, onUpdate: () => bitmap.close() }); // once on the graphics card, the picture itself is let go
  return t;
};

/** The square that holds the ground around a place, as scripts/kart3d/lag-terreng.py cuts them: its name and its middle. */
export function squareFor(lat, lng, wide) {
  if (wide) {
    const [a, b] = [(Math.round(lat * 3) / 3).toFixed(2), (Math.round(lng * 1.5) / 1.5).toFixed(2)];
    return { name: `b${a}_${b}`, ...toPlane(Number(a), Number(b)) };
  }
  const { u, v } = toPlane(lat, lng);
  const [i, j] = [Math.round(u / GRID_KM), Math.round(v / GRID_KM)];
  return { name: `n${i}_${j}`, u: i * GRID_KM, v: j * GRID_KM };
}

/** The packed square: its heights in eighths of a metre, SIDE x SIDE, and its two pictures. lag-terreng.py has the format. */
export async function unpack(buffer) {
  const [packed, normals, cover, step, every] = new Uint32Array(buffer.slice(0, 20));
  const part = (from, length) => new Blob([buffer.slice(from, from + length)], { type: "image/webp" });
  const inflated = new Blob([buffer.slice(20, 20 + packed)]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const bytes = new Uint8Array(await new Response(inflated).arrayBuffer());
  const side = SIDE / every;
  const count = side * side;
  const h = new Uint16Array(count);
  for (let i = 0; i < count; i++) {
    const [x, y] = [i % side, Math.floor(i / side)];
    const guess = x && y ? h[i - 1] + h[i - side] - h[i - side - 1] : x ? h[i - 1] : y ? h[i - side] : 0;
    const z = bytes[i] | (bytes[count + i] << 8);
    h[i] = guess + (z & 1 ? -((z + 1) >> 1) : z >> 1);
  }
  const heights = new Float32Array(SIDE * SIDE);
  const where = Array.from({ length: SIDE }, (_, x) => {
    const at = every === 1 ? x : Math.max(0, Math.min(side - 1.001, (x + 0.5) / every - 0.5));
    return [Math.min(side - 2, Math.floor(at)), at];
  });
  for (let y = 0; y < SIDE; y++) {
    const [j, yy] = where[y];
    for (let x = 0; x < SIDE; x++) {
      const [i, xx] = where[x];
      const [p, q, o] = [xx - i, yy - j, j * side + i];
      heights[y * SIDE + x] = (((h[o] * (1 - p) + h[o + 1] * p) * (1 - q) + (h[o + side] * (1 - p) + h[o + side + 1] * p) * q) * step) / 8;
    }
  }
  return { heights, normals: part(20 + packed, normals), cover: part(20 + packed + normals, cover) };
}

/** Fetches the ground around a place: { box, textures, metresAt(u, v), wetAt(u, v) }. Null where there is none. */
export async function loadNear(url, lat, lng, { wide = false } = {}) {
  const half = wide ? WIDE_KM : HALF_KM;
  const { name, u: u0, v: v0 } = squareFor(lat, lng, wide);
  const answer = await fetch(url + name);
  if (answer.status === 204) return null;
  if (!answer.ok) throw new Error(`${name} ${answer.status}`);
  const { heights, normals, cover } = await unpack(await answer.arrayBuffer());
  const picture = (blob) => createImageBitmap(blob, { premultiplyAlpha: "none", colorSpaceConversion: "none" });
  const [normalMap, coverMap] = await Promise.all([picture(normals), picture(cover)]);
  const h = new DataTexture(heights, SIDE, SIDE, RedFormat, FloatType);
  h.minFilter = h.magFilter = LinearFilter;
  h.needsUpdate = true;
  // An iPhone from before iOS 16.4 has no OffscreenCanvas.
  const sheet = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(SIDE, SIDE) : Object.assign(document.createElement("canvas"), { width: SIDE, height: SIDE });
  const small = sheet.getContext("2d", { willReadFrequently: true });
  small.drawImage(coverMap, 0, 0, SIDE, SIDE);
  const wet = small.getImageData(0, 0, SIDE, SIDE).data;
  const [x, , z] = toScene(u0, v0);
  const across = (u, v) => [Math.floor(((u - u0) / half / 2 + 0.5) * SIDE), Math.floor(((v0 - v) / half / 2 + 0.5) * SIDE)];
  const cell = (u, v) => {
    const [i, j] = across(u, v);
    return i < 0 || j < 0 || i >= SIDE || j >= SIDE ? -1 : j * SIDE + i;
  };
  // The valley floor around the place, where the mist lies.
  let base = Infinity;
  const place = toPlane(lat, lng);
  const [ci, cj] = across(place.u, place.v);
  const reach = SIDE * 0.15;
  for (let j = cj - reach; j < cj + reach; j += 3) {
    for (let i = ci - reach; i < ci + reach; i += 3) if (i >= 0 && j >= 0 && i < SIDE && j < SIDE) base = Math.min(base, heights[Math.floor(j) * SIDE + Math.floor(i)]);
  }
  return {
    base, box: [x, z, half / 100], textures: [h, texture(normalMap), texture(coverMap)],
    metresAt: (u, v) => { const c = cell(u, v); return c < 0 ? null : heights[c]; },
    fieldAt: (u, v) => { const c = cell(u, v); return c >= 0 ? wet[c * 4] / 255 : 0; },
    wetAt: (u, v) => { const c = cell(u, v); return c >= 0 && wet[c * 4 + 2] > 110; },
  };
}
