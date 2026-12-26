// Norway in porcelain, drawn live: the still picture's own light, with shine and gold that answer to the pointer, a
// camera that can travel, and found clinics as drops of gold. Plain WebGL2, no library.
//
// Nothing moves by itself: it draws while something is on its way somewhere, and then rests.
import { decodeHeights } from "../kart3d/hoyde.js";
import { DROP_F, DROP_V, LAND_F, LAND_V, TABLE_F } from "./glasur.js";
import { between, clamp, ease, groundAt, matrix, place, project, shotFor, smooth, STILLS, STILL_FOV, toward } from "./kamera.js";
import HEIGHTS from "./data/hoyde.bin";
import LIGHT from "./data/lys.webp";
import SHAPE from "./data/form.webp";
import SHADOW from "./data/skygge.webp";

const COLS = 1024; // north
const ROWS = 355; // across
const LOW = -0.03; // what pakk.py prints
const HIGH = 0.25493049578309074;
const FULL = [2048, 710];
const PX = 1973.2733311417454 / 2048 / 100;
const SIZE = [FULL[1] * PX, FULL[0] * PX]; // the pictures' area, across and north
const MOST_DROPS = 1200;

/** Heights on the grid, and the triangles where there is land. `step` 2 for phones. */
function land(bytes, step) {
  const q = decodeHeights(bytes, COLS, ROWS);
  const zAt = (r, c) => LOW + (q[r * COLS + c] / 4095) * (HIGH - LOW);
  const xOf = (r) => (r * ((FULL[1] - 1) / (ROWS - 1)) - FULL[1] / 2) * PX;
  const yOf = (c) => (c * ((FULL[0] - 1) / (COLS - 1)) - FULL[0] / 2) * PX;
  const w = Math.floor((COLS - 1) / step) + 1;
  const h = Math.floor((ROWS - 1) / step) + 1;
  const name = new Int32Array(w * h).fill(-1);
  const pos = [];
  const tri = [];
  const vertex = (j, i) => {
    const k = j * w + i;
    if (name[k] < 0) { name[k] = pos.length / 3; pos.push(xOf(j * step), yOf(i * step), zAt(j * step, i * step)); }
    return name[k];
  };
  const wet = (j, i) => zAt(j * step, i * step) <= LOW + 0.0002;
  for (let j = 0; j < h - 1; j++) {
    for (let i = 0; i < w - 1; i++) {
      if (wet(j, i) && wet(j + 1, i) && wet(j, i + 1) && wet(j + 1, i + 1)) continue;
      const [a, b, c, d] = [vertex(j, i), vertex(j + 1, i), vertex(j + 1, i + 1), vertex(j, i + 1)];
      tri.push(a, b, c, a, c, d);
    }
  }
  /** The surface at a point, between the grid's own. */
  const heightAt = (x, y) => {
    const r = clamp((x / PX + FULL[1] / 2) * ((ROWS - 1) / (FULL[1] - 1)), 0, ROWS - 1.001);
    const c = clamp((y / PX + FULL[0] / 2) * ((COLS - 1) / (FULL[0] - 1)), 0, COLS - 1.001);
    const [r0, c0] = [Math.floor(r), Math.floor(c)];
    const [fr, fc] = [r - r0, c - c0];
    return Math.max(0, (zAt(r0, c0) * (1 - fc) + zAt(r0, c0 + 1) * fc) * (1 - fr) + (zAt(r0 + 1, c0) * (1 - fc) + zAt(r0 + 1, c0 + 1) * fc) * fr);
  };
  return { pos: new Float32Array(pos), tri: new Uint32Array(tri), heightAt };
}

function program(gl, vertex, fragment) {
  const p = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, source);
    gl.compileShader(s);
    gl.attachShader(p, s);
  }
  gl.bindAttribLocation(p, 0, "aPos");
  gl.bindAttribLocation(p, 1, "aCorner");
  gl.bindAttribLocation(p, 2, "aDrop");
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`porselen: ${gl.getProgramInfoLog(p) || "no program"}`);
  const at = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) { const { name } = gl.getActiveUniform(p, i); at[name] = gl.getUniformLocation(p, name); }
  return { p, at };
}

async function picture(url) {
  const answer = await fetch(url);
  if (!answer.ok) throw new Error(`porselen: ${answer.status} ${url}`);
  return createImageBitmap(await answer.blob(), { colorSpaceConversion: "none", premultiplyAlpha: "none" });
}

function texture(gl, unit, image) {
  const t = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, image);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const sharp = gl.getExtension("EXT_texture_filter_anisotropic");
  if (sharp) gl.texParameteri(gl.TEXTURE_2D, sharp.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(sharp.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
  image.close?.();
}

/**
 * Draws on `canvas`. `frame()` answers where the still picture lies on it, { x, y, width, height } in CSS pixels, so the
 * first live picture falls exactly on the still one; `kind` is which still («bred» or «hoy»). `onFrame(view)` is called
 * for each picture, for the names that lie over it. `onLost` when the graphics card lets go: show the still again.
 * It answers when the graphics card has drawn the first picture, so nothing is taken away before the map is there.
 * `calm`, for people who asked for less motion: the camera is there at once, the drops lie there, and nothing leans.
 */
export async function mountMap(canvas, { frame, kind = "bred", light = false, calm = false, onFrame, onLost }) {
  const [bytes, ...images] = await Promise.all([
    fetch(HEIGHTS).then((a) => { if (!a.ok) throw new Error(`porselen: ${a.status}`); return a.arrayBuffer(); }),
    picture(LIGHT), picture(SHAPE), picture(SHADOW),
  ]);
  const gl = canvas.getContext("webgl2", { alpha: true, antialias: true, premultipliedAlpha: true, powerPreference: "low-power" });
  if (!gl) throw new Error("porselen: no webgl2");
  const ground = land(new Uint8Array(bytes), light ? 2 : 1);
  images.forEach((image, unit) => texture(gl, unit, image));
  const programs = { land: program(gl, LAND_V, LAND_F), table: program(gl, LAND_V, TABLE_F), drop: program(gl, DROP_V, DROP_F) };

  const shape = (fill) => { const v = gl.createVertexArray(); gl.bindVertexArray(v); fill(); gl.bindVertexArray(null); return v; };
  const buffer = (type, data, use = gl.STATIC_DRAW) => { const b = gl.createBuffer(); gl.bindBuffer(type, b); gl.bufferData(type, data, use); return b; };
  const landShape = shape(() => {
    buffer(gl.ARRAY_BUFFER, ground.pos);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    buffer(gl.ELEMENT_ARRAY_BUFFER, ground.tri);
  });
  const [tx, ty] = [SIZE[0] / 2, SIZE[1] / 2];
  const tableShape = shape(() => {
    buffer(gl.ARRAY_BUFFER, new Float32Array([-tx, -ty, 0, tx, -ty, 0, -tx, ty, 0, tx, ty, 0]));
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
  });
  let dropBuffer;
  const dropShape = shape(() => {
    buffer(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]));
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
    dropBuffer = buffer(gl.ARRAY_BUFFER, new Float32Array(MOST_DROPS * 4), gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(2, 1);
  });
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.clearColor(0, 0, 0, 0);

  let width = 1, height = 1, ratio = 1;
  let shot = STILLS[kind];
  let hold = null; // { points, room } when the map shows an answer, or null for the still picture's own place
  let lens = { f: 1, cx: 0, cy: 0 };
  let trip = null; // { from, to, lensFrom, t, long, lift, done }
  let drops = []; // { x, y, z, data }
  let dropsAge = 99;
  let dropsLast = 0;
  let marked = -1;
  let inlay = 1, inlayTo = 1;
  let lean = [0, 0], leanTo = [0, 0];
  let request = 0, last = 0, stopped = false, seen = true;
  let slow = 0;

  const stillLens = () => {
    const s = frame();
    return { f: s.height / 2 / Math.tan(STILL_FOV / 2), cx: s.x + s.width / 2 - width / 2, cy: s.y + s.height / 2 - height / 2 };
  };
  const roomLens = () => {
    if (!hold) return stillLens();
    const free = hold.room();
    return { f: Math.max(width, height) * 1.25, cx: free.x + free.width / 2 - width / 2, cy: free.y + free.height / 2 - height / 2 };
  };
  const holdShot = () => { const free = hold.room(); return shotFor(hold.points, { width: free.width, height: free.height, f: Math.max(width, height) * 1.25, least: 1.5 }); };
  const wanted = () => (trip ? trip.t : 1);

  function size() {
    const box = canvas.getBoundingClientRect();
    if (!box.width || !box.height) return;
    [width, height] = [box.width, box.height];
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    // The answer keeps its place when the page around it gets another shape.
    if (hold) { if (trip) trip.to = holdShot(); else shot = holdShot(); }
    if (!trip) lens = roomLens();
    wake();
  }

  function draw(seconds) {
    lean = lean.map((x, i) => toward(x, leanTo[i], seconds, 0.22));
    inlay = calm ? inlayTo : toward(inlay, inlayTo, seconds, 0.18);
    dropsAge += seconds;
    if (trip) {
      trip.t = Math.min(1, trip.t + seconds / trip.long);
      const k = ease(trip.t);
      const to = roomLens();
      shot = between(trip.from, trip.to, k, trip.lift);
      lens = { f: trip.lensFrom.f + (to.f - trip.lensFrom.f) * k, cx: trip.lensFrom.cx + (to.cx - trip.lensFrom.cx) * k, cy: trip.lensFrom.cy + (to.cy - trip.lensFrom.cy) * k };
      if (trip.t >= 1) { const { done } = trip; trip = null; done(); }
    }
    // The pointer also tips the whole picture a hair, so the glaze has depth.
    const tilted = { ...shot, a: shot.a + lean[0] * 0.035, e: shot.e - lean[1] * 0.018 };
    const view = matrix(tilted, { width, height, ...lens });
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const use = ({ p, at }) => {
      gl.useProgram(p);
      gl.uniformMatrix4fv(at.uView, false, view.m);
      if (at.uEye) gl.uniform3fv(at.uEye, view.eye);
      if (at.uLean) gl.uniform2f(at.uLean, lean[0], lean[1]);
      if (at.uGold) gl.uniform1f(at.uGold, inlay);
      if (at.uNear) gl.uniform1f(at.uNear, 1 - smooth(6, 20, shot.r));
      if (at.uMap) gl.uniform4f(at.uMap, SIZE[0], SIZE[1], 0.5 / FULL[1], -0.5 / FULL[0]);
      if (at.uLys) gl.uniform1i(at.uLys, 0);
      if (at.uForm) gl.uniform1i(at.uForm, 1);
      if (at.uSkygge) gl.uniform1i(at.uSkygge, 2);
      if (at.uRight) { gl.uniform3fv(at.uRight, view.right); gl.uniform3fv(at.uUp, view.up); }
      return at;
    };
    gl.disable(gl.DEPTH_TEST);
    use(programs.table);
    gl.bindVertexArray(tableShape);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.enable(gl.DEPTH_TEST);
    use(programs.land);
    gl.bindVertexArray(landShape);
    gl.drawElements(gl.TRIANGLES, ground.tri.length, gl.UNSIGNED_INT, 0);
    if (drops.length) {
      const at = use(programs.drop);
      const pixels = clamp(9.5 - Math.log2(1 + drops.length / 8) * 0.95, 4.2, 9.5) * (light ? 1.05 : 1.12);
      const r = (pixels * tilted.r) / lens.f;
      gl.bindVertexArray(dropShape);
      gl.depthMask(false);
      gl.uniform4f(at.uSize, r, dropsAge, marked, 1);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, drops.length);
      gl.depthMask(true);
      gl.uniform4f(at.uSize, r, dropsAge, marked, 0);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, drops.length);
    }
    gl.bindVertexArray(null);
    onFrame?.({ at: (x, y) => project(view, [x, y, ground.heightAt(x, y) + 0.02], width, height), travelling: wanted() < 1, width, height, distance: shot.r });
  }

  const moving = () => trip || dropsAge < dropsLast + 0.6 || Math.abs(inlay - inlayTo) > 0.004 || Math.hypot(lean[0] - leanTo[0], lean[1] - leanTo[1]) > 0.002;
  function run(now) {
    request = 0;
    if (stopped || !seen || document.hidden) { last = 0; return; }
    const elapsed = last ? (now - last) / 1000 : 1 / 60;
    last = now;
    draw(Math.min(elapsed, 0.05));
    // Too heavy for this machine: fewer pixels, down to one per CSS pixel.
    slow = elapsed > 0.034 && elapsed < 0.5 ? slow + 1 : Math.max(0, slow - 1);
    if (slow > 12 && ratio > 1) { slow = 0; ratio = Math.max(1, ratio * 0.75); size(); }
    if (moving()) wake(); else last = 0;
  }
  function wake() { if (!request && !stopped) request = requestAnimationFrame(run); }

  const onMove = (e) => {
    if (calm || e.pointerType === "touch") return;
    leanTo = [clamp((e.clientX / innerWidth) * 2 - 1, -1, 1), clamp((e.clientY / innerHeight) * 2 - 1, -1, 1)];
    wake();
  };
  // On a phone the shine follows the scrolling instead.
  const onScroll = () => { if (light && seen && !calm) { leanTo = [clamp(scrollY / Math.max(1, height), 0, 1) * 1.2, 0]; wake(); } };
  const eye = new IntersectionObserver((list) => { seen = list[list.length - 1].isIntersecting; if (seen) wake(); });
  const ruler = new ResizeObserver(size);
  const onLostContext = (e) => { e.preventDefault(); stop(); onLost?.(); };
  const onShow = () => wake();
  function stop() {
    stopped = true;
    cancelAnimationFrame(request);
    eye.disconnect(); ruler.disconnect();
    removeEventListener("pointermove", onMove); removeEventListener("scroll", onScroll);
    document.removeEventListener("visibilitychange", onShow);
  }

  ratio = Math.min(devicePixelRatio || 1, light ? 2 : 1.75);
  size();
  lens = roomLens();
  eye.observe(canvas); ruler.observe(canvas);
  addEventListener("pointermove", onMove, { passive: true });
  addEventListener("scroll", onScroll, { passive: true });
  document.addEventListener("visibilitychange", onShow);
  canvas.addEventListener("webglcontextlost", onLostContext);

  draw(0);
  const first = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.flush();
  await new Promise((done) => {
    const ask = () => { if (!gl.isContextLost() && gl.clientWaitSync(first, 0, 0) === gl.TIMEOUT_EXPIRED) setTimeout(ask, 16); else done(); };
    ask();
  });
  if (stopped || gl.isContextLost()) throw new Error("porselen: the graphics card let go");
  gl.deleteSync(first);

  const travel = (to, long, lift) => new Promise((done) => {
    trip?.done();
    trip = { from: shot, to, lensFrom: lens, t: 0, long: calm ? 0.001 : long, lift, done };
    wake();
  });

  return {
    stop, size,
    /** A phone turned on its side: the other still picture now lies under the map. */
    lie(other) { kind = other; if (!hold) { trip?.done(); trip = null; shot = STILLS[kind]; } size(); },
    /** Lamps from a slider or the page itself, -1 to 1. */
    lean(x, y = 0) { leanTo = [x, y]; wake(); },
    /** Back to the whole country, where the still picture lies. */
    home() { hold = null; inlayTo = 1; drops = []; marked = -1; return travel(STILLS[kind], 1.5, 0.05); },
    /**
     * Goes to `points` ([x, y] from place()) inside the free part of the canvas; `room()` answers with it ({ x, y, width, height }, CSS pixels).
     */
    show(points, room) {
      if (!points.length) return Promise.resolve();
      hold = { points, room };
      const to = holdShot();
      const way = Math.hypot(to.at[0] - shot.at[0], to.at[1] - shot.at[1]);
      const near = shot.r < 9 && way > 1.2;
      return travel(to, clamp(1.1 + way * 0.09, 1.1, 1.9), near ? 0.5 : 0);
    },
    /** Lets `found` ({ x, y, i }, `i` its number in the caller's list) fall on the land as drops; the rest of the gold steps back. */
    drop(found, after = 0) {
      drops = found.slice(0, MOST_DROPS).map((d) => ({ ...d, z: ground.heightAt(d.x, d.y) }));
      const mid = drops.reduce((m, d) => [m[0] + d.x / drops.length, m[1] + d.y / drops.length], [0, 0]);
      const far = Math.max(0.05, ...drops.map((d) => Math.hypot(d.x - mid[0], d.y - mid[1])));
      const data = new Float32Array(drops.length * 4);
      dropsLast = 0;
      drops.forEach((d, i) => {
        const when = after + (Math.hypot(d.x - mid[0], d.y - mid[1]) / far) * 0.55 + ((i * 7919) % 13) * 0.012;
        dropsLast = Math.max(dropsLast, when);
        data.set([d.x, d.y, d.z, when], i * 4);
      });
      gl.bindBuffer(gl.ARRAY_BUFFER, dropBuffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, data);
      dropsAge = calm ? 99 : 0;
      marked = -1;
      inlayTo = drops.length ? 0 : 1;
      wake();
    },
    mark(i) { const n = drops.findIndex((d) => d.i === i); if (marked !== n) { marked = n; wake(); } },
    /** The drop nearest a point on the canvas (CSS pixels), within `reach` pixels: its number, or -1. */
    dropAt(x, y, reach) {
      const view = matrix(shot, { width, height, ...lens });
      let best = -1, least = reach;
      drops.forEach((d, i) => { const [px, py] = project(view, [d.x, d.y, d.z + 0.01], width, height); const far = Math.hypot(px - x, py - y); if (far < least) { least = far; best = i; } });
      return best < 0 ? -1 : drops[best].i;
    },
    /** Every drop within `reach` pixels: their numbers. */
    dropsAt(x, y, reach) {
      const view = matrix(shot, { width, height, ...lens });
      return drops.filter((d) => { const [px, py] = project(view, [d.x, d.y, d.z + 0.01], width, height); return Math.hypot(px - x, py - y) < reach; }).map((d) => d.i);
    },
    /** What lies under a point on the canvas: { at: [lat, lng], perKm }, `perKm` pixels to the kilometre there. */
    landAt(x, y) {
      const view = matrix(shot, { width, height, ...lens });
      const at = groundAt(view, x, y, width, height);
      return at && { at, perKm: lens.f / shot.r / 100 };
    },
    dropPlace(i) { const d = drops.find((x) => x.i === i); if (!d) return null; return project(matrix(shot, { width, height, ...lens }), [d.x, d.y, d.z + 0.03], width, height); },
  };
}
export { place };
