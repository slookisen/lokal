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
  small: { land: [760, 264], sea: [120, 120], mist: [80, 80], defines: { SHADOW_STEPS: 14, SHADOW_GROWTH: "1.38", OCTAVES: 4 } },
  large: { land: [1500, 520], sea: [220, 220], mist: [160, 160], defines: { SHADOW_STEPS: 26, SHADOW_GROWTH: "1.19", OCTAVES: 5 } },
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
  /** `terrain` from loadTerrain(), `points` from GET /api/kart/rfb. */
  constructor(terrain, points, { small }) {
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
      uCam: vector(), uCurve: number(CURVE), uTime: number(0), uFog: number(1), uExposure: number(1),
      uRing: { value: [0, 1, 2, 3].map(() => new Vector4()) }, uRingColor: { value: new Color("#ff9d52") },
      uSun: vector(), uSunColor: color(), uSunPower: number(1), uAmbient: color(), uAmbientPower: number(1),
      uZenith: color(), uHorizon: color(), uGlow: color(), uHaze: color(), uStars: number(1), uDisc: number(1), uLights: number(1),
      tHeight: { value: height }, tNormal: { value: normal }, tMask: { value: mask }, tGlow: { value: this.glow.texture },
      uArea: { value: new Vector4(AREA.u0, AREA.u1, AREA.v0, AREA.v1) }, uHeightScale: number(HEIGHT_SCALE),
      uFromScreen: { value: new Matrix4() }, uDip: number(0), uPixels: number(1), uPointMax: number(190),
      uChange: number(1), uReveal: number(1), uRise: number(0), uBeamHeight: number(0.55), uBeamPower: number(0.85),
    };
    this.setMood("dawn");
    this.#addGround();
    this.#addLights();
  }

  #material(vertexShader, fragmentShader, options = {}) {
    const { uniforms = {}, ...rest } = options;
    return new ShaderMaterial({
      uniforms: { ...this.u, ...uniforms }, defines: this.detail.defines,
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
    const { land, sea, mist } = this.detail;
    const size = ([x, y]) => ({ value: new Vector2(x, y) });
    const screen = new BufferGeometry();
    // One triangle that covers the whole picture.
    screen.setAttribute("position", new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    this.#add(new Mesh(screen, this.#material(glsl.SKY_VERTEX, glsl.SKY_FRAGMENT, { depthWrite: false, depthTest: false })), -10);
    this.#add(new Mesh(grid(...sea), this.#material(glsl.SHEET_VERTEX, glsl.SEA_FRAGMENT, {
      side: DoubleSide, uniforms: { uGrid: size(sea), uSize: { value: 80 }, uLevel: { value: 0 } },
    })), -5);
    this.#add(new Mesh(grid(...land), this.#material(glsl.LAND_VERTEX, glsl.LAND_FRAGMENT, { side: DoubleSide, uniforms: { uGrid: size(land) } })), 0);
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
    this.positions = position;
    this.#add(new Points(g, this.#material(glsl.LIGHTS_VERTEX, glsl.LIGHTS_FRAGMENT, {
      transparent: true, depthWrite: false, blending: CustomBlending, blendSrc: OneFactor, blendDst: OneMinusSrcAlphaFactor,
    })), 6);

    this.glowScene = new Scene();
    this.glowCamera = new Camera();
    this.#add(new Points(g, new ShaderMaterial({
      uniforms: this.u, vertexShader: glsl.GLOW_VERTEX, fragmentShader: `precision highp float;${glsl.GLOW_FRAGMENT}`,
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
      this.shown.array[i] = beams ? 1 : 0;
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
    u.uPixels.value = renderer.getDrawingBufferSize(new Vector2()).y / (2 * Math.tan((camera.fov * Math.PI) / 360));
  }

  /** Draws the picture at `time` seconds. The renderer must not clear by itself (kart.js). */
  draw(renderer, time) {
    this.u.uTime.value = time;
    this.#aim(renderer);
    this.beams.visible = this.u.uRise.value > 0;
    renderer.setRenderTarget(this.glow);
    renderer.clear();
    renderer.render(this.glowScene, this.glowCamera);
    renderer.setRenderTarget(null);
    renderer.clear();
    renderer.render(this.scene, this.camera);
  }

  dispose() {
    for (const o of this.drawn) { o.geometry.dispose(); o.material.dispose(); }
    for (const t of this.terrain.textures) t.dispose();
    this.glow.dispose();
  }
}
