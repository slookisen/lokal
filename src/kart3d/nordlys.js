// The northern lights over the map, for the pages that ask for them: curtains of light that hang behind the country.
import { AdditiveBlending, BufferAttribute, DoubleSide, InstancedBufferAttribute, InstancedBufferGeometry, Mesh, ShaderMaterial } from "./tre.js";
import { COMMON, NOISE } from "./glsl.js";

const ACROSS = 220;

const VERTEX = /* glsl */ `
attribute vec4 curtain;
uniform float uAurora;
varying vec2 vPos;
varying vec2 vKind;
void main() {
  vPos = position.xy;
  vKind = curtain.zw;
  float s = position.x, t = uTime * .05 + curtain.w * 9.;
  // The curtain folds: a slow wave, and a quicker one in it.
  float x = (s - .5) * 30. + curtain.x, fold = sin(s * 7. + t) * 1.5 + sin(s * 17. - t * 1.7) * .55 + sin(s * 41. + t * 2.3) * .16;
  vec3 p = vec3(x + fold * .5, 1.0 + curtain.z * position.y + .5 * sin(s * 5. + t), curtain.y + fold);
  gl_Position = projectionMatrix * viewMatrix * vec4(uAurora > .001 ? bend(p) : vec3(0., -99., 0.), 1.);
}`;

const FRAGMENT = /* glsl */ `
uniform float uAurora;
varying vec2 vPos;
varying vec2 vKind;
void main() {
  float s = vPos.x, h = vPos.y, t = uTime * .09;
  float rays = .35 + .65 * square(valueNoise(vec2(s * 120. + vKind.y * 40., t * 1.4)));
  float where = smoothstep(.25, .75, fbm(vec2(s * 5. + vKind.y * 13. - t * .3, t * .25)));
  // Bright and sharp along the lower edge, long and thin upwards.
  float up = smoothstep(0., .07, h) * exp(-h * 3.6) * (1. - h);
  vec3 c = mix(vec3(.10, .92, .60), vec3(.20, .34, .95), smoothstep(.06, .5, h));
  gl_FragColor = vec4(c * rays * where * up * smoothstep(0., .12, s) * smoothstep(1., .88, s) * uAurora, 1.);
}`;

/** Hangs the lights in `map` (norge.js). Returns the uniform that turns them up, 0 to 1. */
export function addAurora(map) {
  const strip = new Float32Array((ACROSS + 1) * 6);
  const index = [];
  for (let i = 0; i <= ACROSS; i++) {
    strip.set([i / ACROSS, 0, 0, i / ACROSS, 1, 0], i * 6);
    if (i < ACROSS) index.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 2, i * 2 + 1, i * 2 + 3);
  }
  const g = new InstancedBufferGeometry();
  g.setAttribute("position", new BufferAttribute(strip, 3));
  g.setIndex(index);
  // x, how far north, how tall, its own number.
  const curtains = [[0, -14, 5.2, 0.13], [3, -17, 6.4, 0.57], [-4, -20, 7, 0.91]];
  g.setAttribute("curtain", new InstancedBufferAttribute(new Float32Array(curtains.flat()), 4));
  g.instanceCount = curtains.length;
  const power = { value: 0 };
  const mesh = new Mesh(g, new ShaderMaterial({
    uniforms: { ...map.u, uAurora: power }, defines: { OCTAVES: 3 },
    vertexShader: COMMON + VERTEX, fragmentShader: `precision highp float;${COMMON}${NOISE}${FRAGMENT}`,
    transparent: true, depthWrite: false, blending: AdditiveBlending, side: DoubleSide,
  }));
  mesh.frustumCulled = false;
  mesh.renderOrder = 1;
  map.scene.add(mesh);
  map.drawn.push(mesh);
  return power;
}
