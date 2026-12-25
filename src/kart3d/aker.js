// The cornfield behind the top of the producers' page: straws with grain and awns in the wind, one unit is a metre,
// and the camera looks towards -z. It walks into the field and the evening turns to dusk as the page goes down.
import * as field from "./aker-glsl.js";
import { NOISE, SKY, SKY_VERTEX, TONE } from "./glsl.js";
import { mixMoods } from "./lys.js";
import { openLoop, toward } from "./sloyfe.js";
import { Pace } from "./takt.js";
import { createRenderer } from "./tegner.js";
import {
  AdditiveBlending, BufferAttribute, BufferGeometry, Color, DoubleSide, InstancedBufferAttribute, InstancedBufferGeometry,
  Matrix4, Mesh, PerspectiveCamera, PlaneGeometry, Points, Scene, ShaderMaterial, Vector2, Vector3,
} from "./tre.js";

const EVENING = {
  sun: [0.26, 0.105, -0.96], zenith: "#1f5878", horizon: "#dfa08e", glow: "#ffb168", sunColor: "#ffb469", sunPower: 3, disc: 1,
  ambient: "#6f8296", ambientPower: 0.62, stars: 0, exposure: 1, clouds: 1, corn: "#d99a3c", fog: 0.9,
};
const DUSK = {
  sun: [0.3, 0.03, -0.95], zenith: "#0a2740", horizon: "#41707f", glow: "#e98a63", sunColor: "#ff9a68", sunPower: 0.75, disc: 0.5,
  ambient: "#5a86a0", ambientPower: 0.8, stars: 0.7, exposure: 1.05, clouds: 0.8, corn: "#b99350", fog: 0.8,
};

/** How many straws near and far, and glints. The patch is as wide as the picture sees, so a phone needs far fewer. */
const DETAIL = {
  small: { near: 2600, far: 14_000, glints: 450, defines: { OCTAVES: 3 } },
  large: { near: 5200, far: 46_000, glints: 900, defines: { OCTAVES: 4 } },
};
const NEAR_PATCH = 9;
const FAR_DEPTH = 62;

const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const mix = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a)); return t * t * (3 - 2 * t); };
/** The same ground as in the shader (WIND in aker-glsl.js). */
const groundAt = (x, z) => 0.55 * Math.sin(x * 0.045 + 0.6) * Math.cos(z * 0.035) + 0.22 * Math.sin(x * 0.11 + z * 0.07) - 0.0128 * Math.max(-z - 30, 0);

/** The same field every time: a row of numbers from 0 to 1 that only depends on the seed. */
export function randomFrom(seed) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

/** The geometry of one straw: stem, two leaves (near only), and an ear of grains with an awn on each. */
export function straw(random, near) {
  const position = [];
  const part = [];
  const index = [];
  const point = (x, y, z, kind, high, side) => { position.push(x, y, z); part.push(kind, high, side); return position.length / 3 - 1; };
  const strip = (a, b, more) => { if (more) index.push(a - 2, b - 2, a, b - 2, b, a); };
  const height = 0.98;

  const joints = near ? 5 : 2;
  for (let i = 0; i <= joints; i++) {
    const t = i / joints;
    const y = t * height * 0.86;
    strip(point(-0.0022, y, 0, 0, t * 0.86, -1), point(0.0022, y, 0, 0, t * 0.86, 1), i > 0);
  }
  if (near) {
    for (const [from, way, long] of [[0.34, 1, 0.3], [0.52, -1, 0.26]]) {
      for (let i = 0; i <= 5; i++) {
        const t = i / 5;
        const x = way * t * long * 0.75;
        const y = from + t * long * 0.8 - t * t * long * 1.05;
        const half = 0.0085 * (1 - t * t);
        strip(point(x, y, -half, 1, y, -1), point(x, y, half, 1, y, 1), i > 0);
      }
    }
  }
  const grains = near ? 11 : 4;
  for (let i = 0; i < grains; i++) {
    const t = i / (grains - 1);
    const y = height * 0.845 + t * 0.105;
    const wide = near ? 0.0085 * (1 - 0.45 * t * t) : 0.0125 * (1 - 0.5 * t);
    const tall = near ? 0.0155 : 0.036;
    const high = 0.86 + t * 0.14;
    for (const side of near ? [-1, 1] : [0]) {
      const x = side * 0.0062 * (1 - 0.3 * t);
      const z = near ? (i % 2 ? 0.0035 : -0.0035) : 0;
      const left = point(x - wide * 0.55, y + tall * 0.45, z, 2, high, -1);
      const right = point(x + wide * 0.55, y + tall * 0.45, z, 2, high, 1);
      const tip = point(x + side * 0.004, y + tall * 1.25, z, 2, high + 0.01, 0.2);
      const foot = point(x, y, z, 2, high, 0);
      const front = point(x, y + tall * 0.5, z + wide * 0.6, 2, high, 0.1);
      index.push(foot, right, front, right, tip, front, tip, left, front, left, foot, front);
      const out = (side || (i % 2 ? 1 : -1)) * (0.018 + 0.03 * (1 - t));
      const half = near ? 0.00085 : 0.0021;
      const a = point(x - half, y + tall, z, 3, 0.9 + t * 0.1, -1);
      const b = point(x + half, y + tall, z, 3, 0.9 + t * 0.1, 1);
      const end = point(x + out, y + tall + (near ? 0.115 : 0.13) * (0.75 + 0.25 * random()), z + (random() - 0.5) * 0.03, 3, 1.1, 0);
      index.push(a, b, end);
    }
  }
  return { position: new Float32Array(position), part: new Float32Array(part), index };
}

class Field {
  constructor({ small }) {
    this.detail = small ? DETAIL.small : DETAIL.large;
    this.scene = new Scene();
    this.camera = new PerspectiveCamera(42, 1, 0.03, 900);
    this.drawn = [];
    const vector = () => ({ value: new Vector3() });
    const color = () => ({ value: new Color() });
    const number = (value) => ({ value });
    this.u = {
      uCam: vector(), uTime: number(0), uAmbient: color(), uAmbientPower: number(1), uCorn: color(), uFog: number(1), uExposure: number(1),
      uSun: vector(), uSunColor: color(), uSunPower: number(1), uZenith: color(), uHorizon: color(), uGlow: color(), uStars: number(0), uDisc: number(1),
      uClouds: number(1), uLamps: number(0), uGlint: number(1), uPixel: number(0.001),
      uFromScreen: { value: new Matrix4() }, uFarm: { value: new Vector3(0.4, 0.034, 0.03) },
    };
    this.farPatch = new Vector2(58, FAR_DEPTH);

    const screen = new BufferGeometry(); // one triangle that covers the whole picture
    screen.setAttribute("position", new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    this.#add(new Mesh(screen, this.#material(SKY_VERTEX, field.HORIZON_FRAGMENT, { depthWrite: false, depthTest: false })), -10);
    const ground = new PlaneGeometry(700, 420, 140, 160);
    ground.rotateX(-Math.PI / 2);
    ground.translate(0, 0, -200);
    this.#add(new Mesh(ground, this.#material(field.GROUND_VERTEX, field.GROUND_FRAGMENT)), 0);
    const random = randomFrom(11);
    this.#addCorn(random, true, this.detail.near, new Vector2(NEAR_PATCH, NEAR_PATCH));
    this.#addCorn(random, false, this.detail.far, this.farPatch);
    const glints = new BufferGeometry();
    glints.setAttribute("position", new BufferAttribute(new Float32Array(this.detail.glints * 3), 3));
    glints.setAttribute("place", new BufferAttribute(this.#places(random, this.detail.glints), 4));
    this.#add(new Points(glints, this.#material(field.GLINTS_VERTEX, field.GLINTS_FRAGMENT, { transparent: true, depthWrite: false, blending: AdditiveBlending })), 5);
  }

  #places(random, count) { return Float32Array.from({ length: count * 4 }, random); }

  #material(vertexShader, fragmentShader, { uniforms = {}, ...rest } = {}) {
    return new ShaderMaterial({
      uniforms: { ...this.u, ...uniforms }, defines: this.detail.defines,
      vertexShader: field.FIELD + NOISE + field.WIND + vertexShader,
      fragmentShader: `precision highp float;${field.FIELD}${NOISE}${SKY}${TONE}${field.WIND}${fragmentShader}`,
      ...rest,
    });
  }

  #add(object, order) {
    object.frustumCulled = false;
    object.renderOrder = order;
    this.scene.add(object);
    this.drawn.push(object);
  }

  #addCorn(random, near, count, patch) {
    const { position, part, index } = straw(random, near);
    const g = new InstancedBufferGeometry();
    g.setAttribute("position", new BufferAttribute(position, 3));
    g.setAttribute("part", new BufferAttribute(part, 3));
    g.setIndex(index);
    g.setAttribute("place", new InstancedBufferAttribute(this.#places(random, count), 4));
    this.#add(new Mesh(g, this.#material(field.CORN_VERTEX, field.CORN_FRAGMENT, { side: DoubleSide, uniforms: { uPatch: { value: patch } } })), 1);
  }

  /** `step` 0 at the top of the page, 1 at the end of the field. `lean`: where the mouse is, -1 to 1. */
  look(step, time, lean, upright) {
    const { u, camera } = this;
    const mood = mixMoods(EVENING, DUSK, smooth(0.12, 0.95, step));
    u.uSun.value.set(...mood.sun).normalize();
    for (const [uniform, key] of [["uZenith", "zenith"], ["uHorizon", "horizon"], ["uGlow", "glow"], ["uSunColor", "sunColor"], ["uAmbient", "ambient"], ["uCorn", "corn"]]) u[uniform].value.copy(mood[key]);
    for (const [uniform, key] of [["uSunPower", "sunPower"], ["uDisc", "disc"], ["uAmbientPower", "ambientPower"], ["uStars", "stars"], ["uExposure", "exposure"], ["uClouds", "clouds"], ["uFog", "fog"]]) u[uniform].value = mood[key];
    u.uGlint.value = mix(1, 2.4, smooth(0, 0.7, step));
    u.uLamps.value = smooth(0.2, 0.9, step) * 1.6;
    u.uFarm.value.x = upright ? 0.31 : 0.4;
    const z = -step * 11;
    const eye = groundAt(0, z) + mix(1.24, 2.15, smooth(0, 0.5, step)) - 0.25 * smooth(0.6, 1, step);
    camera.fov = upright ? 58 : mix(40, 37, step);
    camera.position.set(lean[0] * 0.1 + Math.sin(time * 0.17) * 0.05, eye + Math.sin(time * 0.31) * 0.018 - lean[1] * 0.03, z);
    camera.lookAt((upright ? 1.7 : 1.15) + lean[0] * 0.25, eye + (upright ? 0.12 : 0.17), z - 10);
    camera.updateProjectionMatrix();
    // As wide a patch as the picture sees at the far end, and a little more.
    this.farPatch.x = clamp(2.5 * FAR_DEPTH * Math.tan((camera.fov * Math.PI) / 360) * camera.aspect, 24, 90);
  }

  draw(renderer, time, pixelsHigh) {
    const { u, camera } = this;
    camera.updateMatrixWorld();
    u.uTime.value = time;
    u.uCam.value.copy(camera.position);
    u.uPixel.value = (2 * Math.tan((camera.fov * Math.PI) / 360)) / pixelsHigh;
    u.uFromScreen.value.multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse);
    renderer.clear();
    renderer.render(this.scene, camera);
  }

  dispose() {
    for (const object of this.drawn) { object.geometry.dispose(); object.material.dispose(); }
  }
}

/**
 * Opens the field in `canvas` and draws it. Resolves to null when this machine should keep the still picture.
 *   small    the size for phones            upright()  the picture is taller than it is wide
 *   step()   how far down the page is, 0 to 1
 *   onFail(why)  the field gave up ("slow", "lost"); the page goes back to the still picture
 */
export async function openField(canvas, { small, upright, step, onFail }) {
  const renderer = createRenderer(canvas);
  if (!renderer) return null;
  const world = new Field({ small });
  let ready = false;
  let failed = null;
  let loop = null;
  const stop = () => {
    loop?.stop();
    canvas.removeEventListener("webglcontextlost", onLost);
    setTimeout(() => { world.dispose(); renderer.dispose(); }, 0); // it may be in the middle of a frame
  };
  const fail = (why) => { if (failed) return; failed = why; if (ready) { stop(); onFail(why); } };
  const onLost = (e) => { e.preventDefault(); fail("lost"); };
  canvas.addEventListener("webglcontextlost", onLost);
  const resize = () => {
    const [width, height] = [Math.max(1, canvas.clientWidth), Math.max(1, canvas.clientHeight)];
    renderer.setSize(width, height, false);
    world.camera.aspect = width / height;
  };
  resize();
  const device = window.devicePixelRatio || 1;
  const pace = new Pace({
    max: Math.min(device, small ? 1.8 : 1.5), floor: Math.min(device, small ? 1 : 0.8),
    apply: (ratio) => renderer.setPixelRatio(ratio), onSlow: () => fail("slow"),
  });
  let time = 0;
  let current = step();
  world.look(current, time, [0, 0], upright());
  try {
    await renderer.compileAsync(world.scene, world.camera);
  } catch (err) {
    stop();
    throw err;
  }
  if (failed) { stop(); onFail(failed); return null; }
  loop = openLoop(canvas, {
    resize,
    draw: (seconds, elapsed) => {
      if (!loop.paused) time += seconds;
      current = toward(current, clamp(step()), seconds, 0.18);
      if (!pace.frame(elapsed) || failed) return;
      world.look(current, time, loop.lean, upright());
      world.draw(renderer, time, canvas.height);
    },
  });
  ready = true;
  loop.start(); // the first picture before the page shows the canvas
  return {
    stop, touch: loop.touch,
    get paused() { return loop.paused; },
    set paused(value) { loop.paused = value; },
    set asleep(value) { loop.asleep = value; },
    get resolution() { return pace.ratio; },
  };
}
