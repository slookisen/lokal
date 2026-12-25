// The map behind agentplatform.no's front page: the camera follows the page down from the whole country to each service,
// leans towards the one the visitor points at, and flies into it when the visitor goes there.
import { clamp, ease, mix } from "./kamera.js";
import { mixMoods, openMap } from "./kart.js";
import { addAurora } from "./nordlys.js";
import { ALONE, AMONG, LIGHT, PICTURES, SKIES, pictureOf } from "./paraply-bilder.js";
import { mixShots } from "./scene.js";
import { openLoop, toward } from "./sloyfe.js";
import { Color } from "./tre.js";

/** A wide picture in a window that is not: more of the country instead of a slice of it. */
const WIDE_ENOUGH = 1.5;
/** How much of a service's own light and shot there is in the first picture while the visitor points at it. */
const LEAN = { sky: 0.42, shot: 0.09 };

/** The points as the map takes them, from GET /kart/punkter.json: { service: [lat, lng, lat, lng, …] } in hundredths of a degree. */
export function pointsOf(answer) {
  return Object.keys(LIGHT).flatMap((service) => {
    const flat = answer[service] ?? [];
    return Array.from({ length: flat.length >> 1 }, (_, i) => ({ id: `${service}${i}`, service, lat: flat[i * 2] / 100, lng: flat[i * 2 + 1] / 100, exact: true }));
  });
}

/**
 * Opens the map in `canvas` and draws it. Resolves to null when this machine should keep the still pictures.
 *   answer   GET /kart/punkter.json      small   the size for phones
 *   tall()   is the screen held upright   step()  where the page is among the pictures
 *   onFail(why)  the map gave up; the page goes back to the still pictures
 */
export async function openUmbrella(canvas, { answer, small, tall, step, onFail }) {
  const points = pointsOf(answer);
  const idsOf = Object.fromEntries(Object.keys(LIGHT).map((service) => [service, points.filter((p) => p.service === service).map((p) => p.id)]));
  const tints = Object.fromEntries(Object.entries(LIGHT).map(([service, color]) => [service, new Color(color).toArray()]));
  let aurora = null;
  let ready = false;
  let early = null; // gave up while it was opening
  const view = await openMap(canvas, {
    points, small, tint: (p) => tints[p.service], dress: (map) => { aurora = addAurora(map); },
    onFail: (why) => { if (!ready) { early = why; return; } stop(); onFail(why); },
  });
  if (early) { view?.close(); onFail(early); return null; }
  if (!view) return null;
  const { map } = view;

  let shots;
  const measure = () => {
    const upright = tall();
    const fit = (shot) => {
      const lens = upright ? shot.f : shot.f * Math.max(1, Math.min(1.5, WIDE_ENOUGH / (view.width / view.height)));
      return { ...shot, f: lens, s: SKIES[shot.s] };
    };
    shots = PICTURES.map((picture) => {
      const rest = fit(upright ? picture.tall : picture.wide);
      const arrive = upright && picture.arriveTall ? fit(picture.arriveTall) : rest;
      return { rest, arrive: { ...arrive, p: arrive.p.map((x, i) => mix(x, arrive.l[i], picture.into ?? 0)) }, aurora: picture.aurora };
    });
  };
  measure();

  const last = PICTURES.length - 1;
  let current = clamp(step(), 0, last);
  let time = 0;
  let pointed = null; // the service under the pointer, or in focus
  const lean = Object.fromEntries(Object.keys(LIGHT).map((service) => [service, 0]));
  let goal = null; // the service the visitor is on the way to
  let way = 0; // how far, 0 to 1
  let speed = 0;
  let from = null; // the picture the way there started in, when it was not the page's own
  let drawn = null;
  let lit = "";

  const light = () => {
    const alone = goal ?? PICTURES[Math.round(current)].lit;
    const who = alone ?? pointed;
    const name = `${who}${!!alone}`;
    if (name === lit) return;
    lit = name;
    map.select(who ? idsOf[who] : null, alone ? ALONE : AMONG);
  };

  const draw = (seconds, elapsed) => {
    if (!loop.paused) time += seconds;
    current = toward(current, clamp(step(), 0, last), seconds, 0.14);
    const i = Math.min(last - 1, Math.floor(current));
    const t = ease(current - i);
    let shot = mixShots(shots[i].rest, shots[i + 1].rest, t);
    let glow = mix(shots[i].aurora, shots[i + 1].aurora, t);
    const near = 1 - clamp(current * 2); // only the first picture leans
    for (const service of Object.keys(lean)) {
      lean[service] = toward(lean[service], pointed === service && !goal ? near : 0, seconds, 0.3);
      if (lean[service] < 0.002) continue;
      const other = shots[PICTURES.indexOf(pictureOf(service))];
      shot = { ...mixShots(shot, { ...other.rest, s: shot.s }, lean[service] * LEAN.shot), s: mixMoods(shot.s, other.rest.s, lean[service] * LEAN.sky) };
      glow = mix(glow, other.aurora, lean[service] * LEAN.sky);
    }
    if (goal) {
      way = clamp(way + seconds * speed);
      const there = shots[PICTURES.indexOf(pictureOf(goal))];
      shot = mixShots(from?.shot ?? shot, there.arrive, ease(way));
      glow = mix(from?.glow ?? glow, there.aurora, ease(way));
      if (way === 0 && speed < 0) goal = null;
    }
    drawn = { shot, glow };
    light();
    place(shot);
    aurora.value = glow;
    map.u.uChange.value = Math.min(1, map.u.uChange.value + seconds * (goal ? 2 : 1.3));
    view.draw(elapsed, { still: loop.paused });
  };

  function place(shot) {
    const { camera } = map;
    const { lean: mouse } = loop;
    const reach = Math.hypot(...shot.p.map((x, i) => x - shot.l[i])) * 0.022 * (1 - (goal ? ease(way) : 0));
    camera.fov = shot.f;
    camera.position.set(
      shot.p[0] + mouse[0] * reach + Math.sin(time * 0.11) * reach * 0.7,
      shot.p[1] - mouse[1] * reach * 0.5,
      shot.p[2] + Math.cos(time * 0.09) * reach * 0.5,
    );
    camera.lookAt(...shot.l);
    camera.setViewOffset(view.width, view.height, shot.o[0] * view.width, shot.o[1] * view.height, view.width, view.height);
    camera.updateProjectionMatrix();
    const mood = typeof shot.s !== "string" && shot.s.zenith instanceof Color ? shot.s : mixMoods(shot.s, shot.s, 0);
    // The sun is up in one picture only. It is gone before the next sky is half here, not left as a grey disc in it.
    map.setMood({ ...mood, disc: clamp(mood.disc * 2 - 1) });
  }

  const loop = openLoop(canvas, { draw, resize: () => { view.resize(canvas.clientWidth, canvas.clientHeight); measure(); } });

  let stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    loop.stop();
    setTimeout(view.close, 0); // after the call that brought us here: the map may be in the middle of a frame
  }

  const scene = {
    stop,
    get paused() { return loop.paused; },
    set paused(value) { loop.paused = value; },
    /** The visitor points at this service in the first picture; null for none. */
    point(service) { if (pointed !== service) { pointed = service; loop.touch(); } },
    /** Flies to the service. Returns the seconds it takes: the way from another picture is longer than from its own. */
    fly(service) {
      const there = PICTURES.indexOf(pictureOf(service));
      const lasts = Math.abs(there - current) < 0.5 ? 0.9 : 1.5;
      if (goal && goal !== service) { from = drawn; way = 0; } // on the way back from another one
      goal = service;
      speed = 1 / lasts;
      loop.touch();
      return lasts;
    },
    /** The visitor came back: out again, to where the page is. */
    back() { from = null; speed = -1 / 1.1; loop.touch(); },
  };
  ready = true;
  loop.start(); // the first picture before the page shows the canvas
  return scene;
}
