// Norway in 3D: the terrain from real heights, and one light per producer where the producer is.
// The scene's axes: x across the land, y up, -z north; 1 unit is 100 km (projeksjon.js).
import {
  AdditiveBlending, BufferAttribute, BufferGeometry, Camera, Color, CustomBlending, DoubleSide, HalfFloatType,
  InstancedBufferAttribute, InstancedBufferGeometry, Matrix4, Mesh, OneFactor, OneMinusSrcAlphaFactor,
  PerspectiveCamera, Points, Scene, ShaderMaterial, Vector2, Vector3, Vector4, WebGLRenderTarget,
} from "./tre.js";
import * as glsl from "./glsl.js";
import { mixMoods } from "./lys.js";
import { AREA, HEIGHT_SCALE, toMap, toScene } from "./projeksjon.js";
import { placePoints } from "./plassering.js";

export const CURVE = 0.011;
/** Metres a light floats over the ground. */
const LIGHT_METRES = 40;
const DETAIL = {
  small: { land: [760, 264], near: [250, 250], sea: [120, 120], mist: [80, 80], defines: { SHADOW_STEPS: 14, SHADOW_GROWTH: "1.38", OCTAVES: 4, SHADOW_MORE: 1, FINEST: "vec3(.5, 0., 0.)" } },
  large: { land: [1500, 520], near: [420, 420], sea: [220, 220], mist: [160, 160], defines: { SHADOW_STEPS: 26, SHADOW_GROWTH: "1.19", OCTAVES: 5, SHADOW_MORE: 6, FINEST: "bumps(vKm * 39. + 5.)" } },
};

/** One row of a grid, drawn once per row: a few kilobytes instead of a mesh of a million points built in the browser. */
function grid(columns, rows) {
  const strip = new Float32Array((columns + 1) * 6);
  const index = new Uint16Array(columns * 6);
  for (let x = 0; x <= columns; x++) {
    strip.set([x, 0, 0, x, 1, 0], x * 6);
    if (x < columns) index.set([x * 2, x * 2 + 1, x * 2 + 2, x * 2 + 2, x * 2 + 1, x * 2 + 3], x * 6);
  }
  const g = new InstancedBufferGeometry();
  g.setAttribute("position", new BufferAttribute(strip, 3));
  g.setAttribute("row", new InstancedBufferAttribute(Float32Array.from({ length: rows }, (_, y) => y), 1));
  g.setIndex(new BufferAttribute(index, 1));
  g.instanceCount = rows;
  return g;
}

/** An even number from 0 to 1 for a producer, the same on every visit. */
function seedOf(id) {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

export class NorwayMap {
  /** `terrain` from loadTerrain(), `points` from GET /api/kart/rfb. `near`: naer.js, for a map that can go close to a farm. `tint(point)`: each light's own colour as [r, g, b]; without it they are gold. */
  constructor(terrain, points, { small, near = null, tint = null }) {
    this.nearby = near;
    this.tint = tint;
    this.detail = small ? DETAIL.small : DETAIL.large;
    this.terrain = terrain;
    this.scene = new Scene();
    this.camera = new PerspectiveCamera(32, 1, 0.02, 90);
    this.placed = placePoints(points);
    this.indexOf = new Map(this.placed.map((p, i) => [p.point.id, i]));
    this.drawn = [];

    const vector = () => ({ value: new Vector3() });
    const color = () => ({ value: new Color() });
    const number = (value) => ({ value });
    const [height, normal, mask] = terrain.textures;
    this.glow = new WebGLRenderTarget(1024, 356, { type: HalfFloatType, depthBuffer: false });
    this.u = {
      uCam: vector(), uCurve: number(CURVE), uTime: number(0), uFog: number(1), uMist: number(1), uExposure: number(1),
      uRing: { value: [0, 1, 2, 3].map(() => new Vector4(0, 0, 0, 0)) }, uRingColor: { value: new Color("#ff9d52") },
      uSun: vector(), uSunColor: color(), uSunPower: number(1), uAmbient: color(), uAmbientPower: number(1),
      uZenith: color(), uHorizon: color(), uGlow: color(), uHaze: color(), uStars: number(1), uDisc: number(1), uLights: number(1),
      tHeight: { value: height }, tNormal: { value: normal }, tMask: { value: mask }, tGlow: { value: this.glow.texture },
      uArea: { value: new Vector4(AREA.u0, AREA.u1, AREA.v0, AREA.v1) }, uHeightScale: number(HEIGHT_SCALE),
      uFromScreen: { value: new Matrix4() }, uDip: number(0), uPixels: number(1), uPointMax: number(190),
      // Close to a farm (verden.js): how close, how flat the land is drawn, how small the lights are.
      uClose: number(0), uSquash: number(1), uSmall: number(1), uRingWidth: number(0.05), uBeamWidth: number(1),
      uFarm: { value: new Vector4(0, 0, 0.012, 0) }, uBase: number(0),
      uNearBox: { value: new Vector3(0, 0, 1) }, uNearOn: number(0), uWideBox: { value: new Vector3(0, 0, 1) }, uWideOn: number(0),
      tNearH: { value: null }, tNearN: { value: null }, tNearD: { value: null }, tWideH: { value: null }, tWideN: { value: null }, tWideD: { value: null },
      uScreen: { value: new Vector2(1, 1) }, uDrawn: number(0), uWidth: number(13), uLift: number(0.012), // the road of light
      uChange: number(1), uReveal: number(1), uRise: number(0), uBeamHeight: number(0.55), uBeamPower: number(0.85),
    };
    this.setMood("dawn");
    this.#addGround();
    this.#addLights();
  }

  #material(vertexShader, fragmentShader, options = {}) {
    const { uniforms = {}, defines = {}, ...rest } = options;
    return new ShaderMaterial({
      uniforms: { ...this.u, ...uniforms }, defines: { ...this.detail.defines, ...defines },
      vertexShader: glsl.COMMON + glsl.MAPS + vertexShader,
      fragmentShader: `precision highp float;${glsl.COMMON}${glsl.NOISE}${glsl.SKY}${glsl.TONE}${glsl.MAPS}${fragmentShader}`,
      ...rest,
    });
  }

  #add(object, order, to = this.scene) {
    object.frustumCulled = false;
    object.renderOrder = order;
    to.add(object);
    this.drawn.push(object);
    return object;
  }

  #addGround() {
    const { land, sea, mist, near } = this.detail;
    const size = ([x, y]) => ({ value: new Vector2(x, y) });
    const screen = new BufferGeometry();
    // One triangle that covers the whole picture.
    screen.setAttribute("position", new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    this.#add(new Mesh(screen, this.#material(glsl.SKY_VERTEX, glsl.SKY_FRAGMENT, { depthWrite: false })), -1);
    const { nearby } = this;
    const known = nearby ? `\n#define NEAR_GROUND\n${nearby.NEAR}${nearby.CLOSE}` : "";
    this.#add(new Mesh(grid(...sea), this.#material(glsl.SHEET_VERTEX, known + glsl.SEA_FRAGMENT, {
      side: DoubleSide, uniforms: { uGrid: size(sea), uSize: { value: 80 }, uLevel: { value: 0 } },
    })), -2);
    this.#add(new Mesh(grid(...land), this.#material(glsl.LAND_VERTEX, known + glsl.LAND_FRAGMENT, { side: DoubleSide, uniforms: { uGrid: size(land) } })), -3);
    if (nearby) {
      // The nearest first: what lies behind it is then never worked out.
      const ground = (more) => this.#material(nearby.NEAR + nearby.NEAR_VERTEX, nearby.NEAR + nearby.NEAR_FRAGMENT, { side: DoubleSide, uniforms: { uGrid: size(near) }, ...more });
      this.close = this.#add(new Mesh(grid(...near), ground({})), -5);
      this.around = this.#add(new Mesh(grid(...near), ground({ defines: { WIDE: 1 }, transparent: true })), -4); // over the country's own, thinner towards its edge
      this.close.visible = this.around.visible = false;
    }
    [[0.018, 0.8], [0.034, 0.55]].forEach(([level, density], i) => {
      this.#add(new Mesh(grid(...mist), this.#material(glsl.SHEET_VERTEX, glsl.MIST_FRAGMENT, {
        side: DoubleSide, transparent: true, depthWrite: false,
        uniforms: { uGrid: size(mist), uSize: { value: 60 }, uLevel: { value: level }, uDensity: { value: density } },
      })), 2 + i);
    });
  }

  #addLights() {
    const n = this.placed.length;
    const position = new Float32Array(n * 3);
    const seed = new Float32Array(n);
    const claimed = new Float32Array(n);
    this.placed.forEach(({ point, u, v }, i) => {
      position.set(this.at(u, v, LIGHT_METRES), i * 3);
      seed[i] = seedOf(point.id);
      claimed[i] = point.claimed ? 1 : 0;
    });
    this.before = new BufferAttribute(new Float32Array(n).fill(1), 1);
    this.after = new BufferAttribute(new Float32Array(n).fill(1), 1);
    const g = new BufferGeometry();
    g.setAttribute("position", new BufferAttribute(position, 3));
    g.setAttribute("seed", new BufferAttribute(seed, 1));
    g.setAttribute("claimed", new BufferAttribute(claimed, 1));
    g.setAttribute("before", this.before);
    g.setAttribute("after", this.after);
    const tinted = this.tint ? { defines: { TINTED: 1 } } : {};
    if (this.tint) g.setAttribute("tint", new BufferAttribute(Float32Array.from(this.placed.flatMap(({ point }) => this.tint(point))), 3));
    this.positions = position;
    this.standing = position.slice();
    this.lightPosition = g.attributes.position;
    this.#add(new Points(g, this.#material(glsl.LIGHTS_VERTEX, glsl.LIGHTS_FRAGMENT, {
      ...tinted,
      transparent: true, depthWrite: false, blending: CustomBlending, blendSrc: OneFactor, blendDst: OneMinusSrcAlphaFactor,
    })), 6);

    this.glowScene = new Scene();
    this.glowCamera = new Camera();
    this.#add(new Points(g, new ShaderMaterial({
      ...tinted, uniforms: this.u, vertexShader: glsl.GLOW_VERTEX, fragmentShader: `precision highp float;${glsl.GLOW_FRAGMENT}`,
      transparent: true, depthTest: false, depthWrite: false, blending: AdditiveBlending,
    })), 0, this.glowScene);

    const beam = new InstancedBufferGeometry();
    beam.setAttribute("position", new BufferAttribute(new Float32Array([-1, 0, 0, 1, 0, 0, 1, 1, 0, -1, 1, 0]), 3));
    beam.setIndex([0, 1, 2, 0, 2, 3]);
    this.shown = new InstancedBufferAttribute(new Float32Array(n), 1);
    beam.setAttribute("foot", new InstancedBufferAttribute(position, 3));
    beam.setAttribute("seed", new InstancedBufferAttribute(seed, 1));
    beam.setAttribute("shown", this.shown);
    this.beams = this.#add(new Mesh(beam, this.#material(glsl.BEAMS_VERTEX, glsl.BEAMS_FRAGMENT, {
      transparent: true, depthWrite: false, blending: AdditiveBlending, side: DoubleSide,
    })), 7);
  }

  /** A place on the ground (kilometres from toPlane), `metres` over it, as [x, y, z] in the scene. */
  at(u, v, metres = 0) {
    const m = toMap(u, v);
    return toScene(u, v, this.terrain.metresAt(m.x, m.y) + metres);
  }

  /** A line of light through these [x, y, z] in the scene; null takes it away. */
  route(places) {
    if (this.road) {
      this.scene.remove(this.road);
      this.road.geometry.dispose();
      this.road.material.dispose();
      this.drawn.splice(this.drawn.indexOf(this.road), 1);
      this.road = null;
    }
    if (!places) return;
    const n = places.length;
    const [position, onward, place] = [new Float32Array(n * 6), new Float32Array(n * 6), new Float32Array(n * 4)];
    const index = [];
    places.forEach((p, i) => {
      const [before, after] = [places[i - 1] ?? p, places[i + 1] ?? p];
      const q = p.map((x, k) => x + after[k] - before[k]); // along the bend, so its two edges have no gaps
      for (const s of [0, 1]) {
        position.set(p, (i * 2 + s) * 3);
        onward.set(q, (i * 2 + s) * 3);
        place.set([i / (n - 1), s * 2 - 1], (i * 2 + s) * 2);
      }
      if (i) index.push(i * 2 - 2, i * 2 - 1, i * 2, i * 2, i * 2 - 1, i * 2 + 1);
    });
    const g = new BufferGeometry();
    g.setAttribute("position", new BufferAttribute(position, 3));
    g.setAttribute("onward", new BufferAttribute(onward, 3));
    g.setAttribute("place", new BufferAttribute(place, 2));
    g.setIndex(index);
    this.road = this.#add(new Mesh(g, this.#material(glsl.ROUTE_VERTEX, glsl.ROUTE_FRAGMENT, {
      transparent: true, depthWrite: false, depthTest: false, blending: AdditiveBlending, side: DoubleSide,
    })), 5);
    this.u.uDrawn.value = 0;
  }

  /** Fetches the ground around a place, `wide` or close; it is drawn once its uniform is over 0. Null where there is none, undefined when another place came first. */
  async openNear(url, lat, lng, wide = false) {
    this.asked ??= {};
    const mine = (this.asked[wide] = {});
    const ground = await this.nearby.loadNear(url, lat, lng, { wide });
    if (this.asked[wide] === mine) return ground;
    ground?.textures.forEach((t) => t.dispose());
    return undefined;
  }
  forgetNear(wide) { if (this.asked) this.asked[wide] = null; }

  /** Metres over the sea in the finest ground there is here. */
  metresIn(u, v) { return this.near?.metresAt(u, v) ?? this.wide?.metresAt(u, v) ?? null; }

  useNear(ground, wide = false) {
    const [slot, name] = wide ? ["wide", "Wide"] : ["near", "Near"];
    this[slot]?.textures.forEach((t) => t.dispose());
    this[slot] = ground;
    this.u[`u${name}On`].value = 0;
    ["H", "N", "D"].forEach((k, i) => { this.u[`t${name}${k}`].value = ground?.textures[i] ?? null; }); // never one that is let go
    if (ground) {
      this.u[`u${name}Box`].value.set(...ground.box);
      if (!wide || !this.near) this.u.uBase.value = ground.base;
    }
    this.#standLights();
  }

  /** Puts every light on the finest ground there is where it stands. */
  #standLights() {
    const { near, wide } = this;
    this.positions.set(this.standing);
    if (near || wide) {
      this.placed.forEach(({ point, u, v }, i) => {
        if (!near || near.metresAt(u, v) === null) {
          const m = wide?.metresAt(u, v) ?? null;
          if (m !== null) this.positions.set(toScene(u, v, m + 30), i * 3);
          return;
        }
        // Most are known by their town only, rounded to a kilometre: the light goes to the lowest open land close by.
        let [a, b, best] = [u, v, Infinity];
        const reach = point.exact ? 0.7 : 2.6;
        for (let k = 0; k < 220; k++) {
          const r = reach * Math.sqrt(k / 220), x = u + Math.cos(k * 2.39996) * r, y = v + Math.sin(k * 2.39996) * r;
          const m = near.metresAt(x, y);
          if (m === null || near.wetAt(x, y)) continue;
          const cost = r * 45 + (m - near.base) * 0.9 - near.fieldAt(x, y) * 90;
          if (cost < best) [a, b, best] = [x, y, cost];
        }
        const m = near.metresAt(a, b);
        if (m !== null) this.positions.set(toScene(a, b, m + 25), i * 3);
      });
    }
    this.lightPosition.needsUpdate = true;
    for (const o of this.drawn) if (o.geometry.attributes.foot) o.geometry.attributes.foot.needsUpdate = true;
  }

  /** A name in lys.js MOODS, or a mood from mixMoods(). */
  setMood(mood) {
    const m = typeof mood === "string" ? mixMoods(mood, mood, 0) : mood;
    const u = this.u;
    u.uSun.value.set(...m.sun).normalize();
    for (const [name, value] of [["uZenith", m.zenith], ["uHorizon", m.horizon], ["uGlow", m.glow], ["uSunColor", m.sunColor], ["uAmbient", m.ambient], ["uHaze", m.haze]]) u[name].value.copy(value);
    for (const [name, value] of [["uSunPower", m.sunPower], ["uAmbientPower", m.ambientPower], ["uStars", m.stars], ["uDisc", m.disc], ["uLights", m.lights], ["uExposure", m.exposure]]) u[name].value = value;
  }

  /**
   * Lights the producers in `ids` and dims the rest; null lights everyone as before. Returns how many of them are on
   * the map. The change is drawn as `u.uChange` goes from 0 to 1, the beams rise as `u.uRise` does.
   */
  select(ids, { hit = 1.7, rest = 0.16, beams = true } = {}) {
    const from = this.before.array;
    const to = this.after.array;
    const t = Math.min(1, Math.max(0, this.u.uChange.value));
    for (let i = 0; i < from.length; i++) from[i] += (to[i] - from[i]) * t;
    to.fill(ids ? rest : 1);
    this.shown.array.fill(0);
    let found = 0;
    for (const id of ids ?? []) {
      const i = this.indexOf.get(id);
      if (i === undefined) continue;
      to[i] = hit;
      this.shown.array[i] = beams === true || beams?.has?.(id) ? 1 : 0;
      found++;
    }
    for (const attribute of [this.before, this.after, this.shown]) attribute.needsUpdate = true;
    this.u.uChange.value = 0;
    this.u.uRise.value = 0;
    return found;
  }

  /** Ring `i` (0-3) around a place in the scene. */
  ring(i, x, z, radius, power) { this.u.uRing.value[i].set(x, z, radius, power); }

  /** A place in the scene to pixels in a picture of `width` by `height`. */
  toScreen(position, width, height) {
    const p = new Vector3(...position);
    const c = this.camera.position;
    p.y *= this.u.uSquash.value;
    p.y -= ((p.x - c.x) ** 2 + (p.z - c.z) ** 2) * CURVE;
    p.project(this.camera);
    return { x: (p.x * 0.5 + 0.5) * width, y: (-p.y * 0.5 + 0.5) * height, inFront: p.z < 1 };
  }

  /**
   * The producer whose light is nearest a tap, within `reach` pixels; null for none. A light a search has dimmed is
   * passed over, so a tap among the hits never opens somebody else.
   */
  lightAt(x, y, width, height, reach = 24) {
    let best = null;
    let nearest = reach;
    for (let i = 0; i < this.placed.length; i++) {
      if (this.after.array[i] < 0.5) continue;
      const s = this.toScreen(this.positions.subarray(i * 3, i * 3 + 3), width, height);
      if (!s.inFront) continue;
      const d = Math.hypot(s.x - x, s.y - y);
      if (d < nearest) { nearest = d; best = this.placed[i].point; }
    }
    return best;
  }

  /**
   * Readies everything the first picture needs, a piece at a time, so the page stays usable: the shaders are built
   * beside the page where the browser can, then the textures go to the graphics card one by one.
   */
  async prepare(renderer, pause) {
    this.#aim(renderer);
    renderer.setRenderTarget(this.glow);
    const glow = renderer.compileAsync(this.glowScene, this.glowCamera);
    renderer.setRenderTarget(null);
    await Promise.all([glow, renderer.compileAsync(this.scene, this.camera)]);
    for (const texture of this.terrain.textures) {
      await pause();
      renderer.initTexture(texture);
    }
    await pause();
  }

  #aim(renderer) {
    const { u, camera } = this;
    camera.updateMatrixWorld();
    u.uCam.value.copy(camera.position);
    u.uFromScreen.value.multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse);
    const dip = 2 * Math.sqrt(CURVE * Math.max(camera.position.y, 0));
    u.uDip.value = dip / Math.hypot(1, dip);
    u.uPixels.value = renderer.getDrawingBufferSize(u.uScreen.value).y / (2 * Math.tan((camera.fov * Math.PI) / 360));
  }

  /** Draws the picture at `time` seconds. The renderer must not clear by itself (kart.js). */
  draw(renderer, time) {
    this.u.uTime.value = time;
    this.#aim(renderer);
    this.beams.visible = this.u.uRise.value > 0;
    if (this.nearby) {
      this.close.visible = this.u.uNearOn.value > 0.001 && !!this.near;
      this.around.visible = this.u.uWideOn.value > 0.001 && !!this.wide;
    }
    renderer.setRenderTarget(this.glow);
    renderer.clear();
    renderer.render(this.glowScene, this.glowCamera);
    renderer.setRenderTarget(null);
    renderer.clear();
    renderer.render(this.scene, this.camera);
  }

  dispose() {
    for (const o of this.drawn) { o.geometry.dispose(); o.material.dispose(); }
    for (const ground of [this.near, this.wide]) ground?.textures.forEach((t) => t.dispose());
    for (const t of this.terrain.textures) t.dispose();
    this.glow.dispose();
  }
}
