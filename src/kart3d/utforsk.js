// «Utforsk kartet»: the map alone, over the whole window. Drag it, pinch or scroll to go nearer, search, or show one
// kind of goods. A tap on a light opens the same card as on the page (kartlag.js).
import { clamp, smooth } from "./kamera.js";
import { sentenceFor } from "./ord.js";
import { button, make, upright } from "./kartlag.js";
import { groupView, withoutPlace } from "./utsnitt.js";
import { isDrag, oneAtATime } from "./vente.js";

const RAD = Math.PI / 180;
const FARTHEST = 19;
const EDGE = { x: [-4.2, 4.2], z: [-9.8, 9.6] }; // how far the middle of the picture may go
const CONTROLS = "button,input,form,a,.kl-slag,.kl-kort,.kl-treff";
const ROWS = 60; // a longer list of hits is no way to a producer; the search is
const ARROWS = { ArrowLeft: [70, 0], ArrowRight: [-70, 0], ArrowUp: [0, 70], ArrowDown: [0, -70] };

export class Explorer {
  /** `again`: the page was left from here, and the visitor is back; the browser's history has the map already. */
  constructor(layer, onClose, again = false) {
    Object.assign(this, { layer, world: layer.world, onClose });
    this.chosen = null; // the ids of a search or a kind of goods; null for everyone
    this.view = null; // the place in the middle of the picture (l), how far off (r), and the lens
    this.goal = 0; // the distance a zoom is on its way to
    this.dragging = false;
    this.dragEnded = 0;
    this.asking = oneAtATime((busy) => this.element.setAttribute("aria-busy", String(busy)));
    this.#build(layer.words);
    this.#hands();
    document.body.append(this.element);
    document.documentElement.classList.add("kl-i-kartet");
    // The phone's Back button closes the map, and does not leave the page.
    if (!again) history.pushState({ ...history.state, kart: true }, "");
    this.top = scrollY;
    this.gone = new AbortController();
    addEventListener("popstate", () => this.close({ back: true }), { signal: this.gone.signal });
    // Two fingers on the map move the map, unless the visitor has made the window larger (on the card, to read it): then they take it back.
    visualViewport.addEventListener("resize", () => this.element.classList.toggle("kl-storre", visualViewport.scale > 1.01), { signal: this.gone.signal });
    this.show(true, layer.around?.());
    this.closer.focus({ preventScroll: true });
  }

  #build(words) {
    const el = (this.element = make("div", "kl-utforsk"));
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    el.setAttribute("aria-label", words.utforsk);
    el.tabIndex = -1; // a click on the map gives it the arrow keys

    const line = make("div", "kl-linje");
    this.form = make("form", "kl-sok");
    this.input = make("input");
    Object.assign(this.input, { type: "search", name: "q", placeholder: words.sokIKart, enterKeyHint: "search", autocomplete: "off", maxLength: 200 });
    this.input.setAttribute("aria-label", words.sokIKart);
    this.form.append(this.input, make("button", "", words.sok));
    this.form.addEventListener("submit", (e) => { e.preventDefault(); this.#search(); });
    this.closer = button("kl-ut", words.lukk, () => this.close());
    line.append(this.form, this.closer);

    const { points } = this.layer;
    const count = new Map();
    for (const p of points) for (const c of p.categories) count.set(c, (count.get(c) ?? 0) + 1);
    const kinds = [...count].filter(([c, n]) => words.kategorier[c] && n > 5).sort((a, b) => b[1] - a[1]);
    this.kinds = make("div", "kl-slag");
    for (const [kind, n] of [["", points.length], ...kinds]) {
      const b = button("", kind ? words.kategorier[kind] : words.alle, () => this.#only(kind, b));
      b.setAttribute("aria-pressed", String(!kind));
      b.append(make("small", "", n.toLocaleString("nb-NO")));
      this.kinds.append(b);
    }

    const zoom = make("div", "kl-zoom");
    for (const [sign, name, by] of [["+", words.inn, 0.55], ["−", words.ut, 1.8]]) {
      const b = button("", sign, () => this.zoom(by));
      b.setAttribute("aria-label", name);
      zoom.append(b);
    }
    this.note = make("p", "kl-hint", words.utforskHint);
    this.note.setAttribute("role", "status");
    this.hiding = setTimeout(() => this.note.classList.add("kl-borte"), 7000);
    this.rows = make("ul", "kl-treff"); // the lights as a list, for the keyboard and for whoever listens; seen while it has focus
    this.rows.setAttribute("aria-label", words.utforsk);
    this.rows.hidden = true;
    el.append(make("div", "kl-flate"), line, this.kinds, this.note, this.rows, zoom); // the first is the map under the fingers
  }
  /** The producers that are lit, when there are few enough to go through. */
  #list() {
    const all = this.chosen && this.chosen.length <= ROWS ? this.chosen.map((id) => this.world.byId.get(id)).filter(Boolean) : [];
    this.rows.replaceChildren(...all.map((point) => {
      const b = button("", withoutPlace(point.name, point.place), () => this.layer.open(point));
      b.translate = false;
      if (point.place) b.append(make("small", "", point.place));
      const li = make("li");
      li.append(b);
      return li;
    }));
    this.rows.hidden = !all.length;
  }

  /** Is this spot the map, and not a button on it? */
  isMap(e) { return this.element.contains(e.target) && !e.target.closest(CONTROLS); }
  /** The click that ends a drag is not a tap. */
  justDragged() { return performance.now() - this.dragEnded < 60; }

  close({ back = false } = {}) {
    if (!this.element.isConnected) return;
    this.gone.abort();
    // The page stands where it was, whatever a phone's keyboard or the way back in the history has moved.
    const still = () => { if (Math.abs(scrollY - this.top) > 1) scrollTo({ top: this.top, behavior: "instant" }); };
    if (!back) { addEventListener("popstate", still, { once: true }); history.back(); }
    clearTimeout(this.hiding);
    this.asking.stop();
    this.element.remove();
    document.documentElement.classList.remove("kl-i-kartet");
    still();
    this.onClose();
  }

  // ── What is shown ──
  #press(pressed) { for (const b of this.kinds.children) b.setAttribute("aria-pressed", String(b === pressed)); }
  #only(kind, pressed) {
    this.asking.stop();
    this.#press(pressed);
    this.chosen = kind ? this.layer.points.filter((p) => p.categories.includes(kind)).map((p) => p.id) : null;
    this.#list();
    this.input.value = "";
    clearTimeout(this.hiding);
    this.note.classList.add("kl-borte"); // it may be about the search before this
    this.layer.closeCard({ stay: true });
    this.show(!this.moved);
  }
  async #search() {
    const q = this.input.value.trim();
    if (!q) return;
    if (matchMedia("(pointer: coarse)").matches) this.input.blur(); // the keyboard goes away
    const { words, searchUrl } = this.layer;
    const query = new URLSearchParams({ q });
    const mine = this.asking.start();
    const slow = setTimeout(() => mine.abort(), 12_000);
    let answer = null;
    try {
      const got = await fetch(`${searchUrl}?${query}`, { signal: mine.signal, headers: { Accept: "application/json" } });
      if (got.ok) answer = await got.json();
    } catch { /* no answer */ }
    clearTimeout(slow);
    if (!this.asking.is(mine)) return; // a newer search, a kind of goods, or the map is closed
    this.asking.done(mine);
    if (!answer) { location.assign(`/sok?${query}`); return; } // the search page can still answer
    if (answer.go_to) { location.assign(answer.go_to); return; }
    const ids = answer.producers.filter((p) => p.position).map((p) => p.id);
    this.#say(sentenceFor(answer, words.svar));
    if (!ids.length) { this.input.select(); return; }
    this.#press(null);
    this.chosen = ids;
    this.#list();
    this.layer.closeCard({ stay: true });
    this.show(true);
  }
  #say(text) {
    clearTimeout(this.hiding);
    this.note.classList.remove("kl-borte");
    this.note.textContent = text;
  }

  /** `anew`: a view that holds what is chosen, or `around` these producers with everyone lit; else where the visitor has moved the map. */
  show(anew = false, around = null) {
    const { world, chosen } = this;
    if (anew || !this.view) {
      this.moved = false;
      this.goal = 0;
      const all = upright.matches
        ? { l: [-0.1, 0, 4.3], r: 14.5, a: 0.02, e: 1, f: 44, o: [0, 0.03] }
        : { l: [0.1, 0, 4.9], r: 9.6, a: 0, e: 0.8, f: 44, o: [0, 0.02] };
      const area = upright.matches ? [0.08, 0.22, 0.92, 0.9] : [0.12, 0.2, 0.88, 0.92];
      const held = chosen ?? around;
      const some = held?.length && held.length < 700 ? groupView(world, held, area, { nearest: Math.max(0.7, world.nearest), f: 40 })?.() : null;
      this.view = { ...(some ?? all) };
    }
    const v = this.view;
    world.go({
      near: null, farm: null, follow: true, mist: 0.3,
      light: chosen ? { ids: chosen, hit: 1.9, rest: 0.1, beams: chosen.length < 180 } : null,
      shot: () => {
        const near = smooth(Math.log(2.2), Math.log(0.4), Math.log(v.r)); // lower over the land, and evening, close by
        return { ...v, e: v.e + (0.62 - v.e) * near, s: near > 0.5 ? "evening" : "dawn" };
      },
    });
  }

  /** To a town: so near that its farms have their names. */
  goTo([x, , z], r = 0.8) {
    this.moved = true;
    this.goal = 0;
    this.view = { ...this.view, l: [x, 0, z], r: Math.max(r, this.world.nearest), o: [0, 0.02], f: 40 };
    this.show();
  }
  /** The card is closed: still by that farm, a little farther off, with the neighbours to choose from. */
  stay({ id }) { this.goTo(this.world.positionOf(id), 0.5); }

  // ── Moving it ──
  /** Moves the map so many pixels, as seen from the distance `r`. */
  #move(dx, dy, r = this.view.r) {
    const { world, view: v } = this;
    this.layer.point(null);
    this.moved = true;
    const a = world.shown.a;
    const across = (2 * r * Math.tan((v.f * RAD) / 2)) / world.height;
    const along = across / Math.max(0.35, Math.sin(world.shown.e));
    v.l = [
      clamp(v.l[0] - Math.cos(a) * dx * across - Math.sin(a) * dy * along, ...EDGE.x), 0,
      clamp(v.l[2] + Math.sin(a) * dx * across - Math.cos(a) * dy * along, ...EDGE.z),
    ];
    world.touch();
  }
  /** From the farm on the card to the same place, free to move. */
  #leaveCard() {
    if (!this.layer.card) return;
    this.layer.closeCard({ stay: true });
    const { shown } = this.world;
    this.view = { ...shown, r: Math.max(shown.r, this.world.nearest), l: [shown.l[0], 0, shown.l[2]], o: [0, 0.02], f: 40 };
    this.show();
  }
  /** Goes nearer (`by` under 1) or farther off. The spot at x, y in the window stays where it is. */
  zoom(by, x = this.world.width / 2, y = this.world.height / 2) {
    this.#leaveCard();
    const { view: v, world } = this;
    const from = this.goal || v.r;
    const r = clamp(from * by, world.nearest, FARTHEST);
    const grow = r / from - 1;
    this.#move((x - world.width / 2) * grow, (y - world.height / 2) * grow, from);
    this.goal = r;
    if (this.gliding) return;
    const step = () => {
      this.gliding = 0;
      if (!this.goal || !this.element.isConnected) return;
      this.view.r += (this.goal - this.view.r) * (world.paused ? 1 : 0.2);
      world.touch();
      if (Math.abs(this.goal / this.view.r - 1) < 0.004) { this.view.r = this.goal; this.goal = 0; } else this.gliding = requestAnimationFrame(step);
    };
    this.gliding = requestAnimationFrame(step);
  }

  #hands() {
    const el = this.element;
    el.addEventListener("click", () => {}); // an iPhone sends a tap on to the window only from what listens itself
    const fingers = new Map();
    let down = null; // where the first finger came down
    let apart = 0;
    let speed = [0, 0];
    let last = 0;
    const gap = () => { const [a, b] = [...fingers.values()]; return Math.hypot(a[0] - b[0], a[1] - b[1]); };
    el.addEventListener("pointerdown", (e) => {
      if (e.button || !this.isMap(e)) return;
      el.focus({ preventScroll: true });
      el.setPointerCapture(e.pointerId);
      fingers.set(e.pointerId, [e.clientX, e.clientY]);
      if (fingers.size === 1) down = [e.clientX, e.clientY];
      speed = [0, 0];
      this.goal = 0;
      if (fingers.size === 2) apart = gap();
    });
    el.addEventListener("pointermove", (e) => {
      const before = fingers.get(e.pointerId);
      if (!before) return;
      const [dx, dy] = [e.clientX - before[0], e.clientY - before[1]];
      fingers.set(e.pointerId, [e.clientX, e.clientY]);
      if (!this.dragging) {
        if (fingers.size === 1 && !isDrag(down, fingers.get(e.pointerId), e.pointerType)) return;
        this.dragging = true;
        el.classList.add("kl-drar");
        this.#leaveCard();
      }
      if (fingers.size === 1) {
        this.#move(dx, dy);
        const now = performance.now();
        speed = [dx, dy].map((d) => d / Math.max(8, now - last));
        last = now;
      } else if (fingers.size === 2) {
        const { view: v, world } = this;
        const [a, b] = [...fingers.values()];
        const now = gap();
        const r = clamp(v.r * clamp(apart / Math.max(1, now), 0.8, 1.25), world.nearest, FARTHEST);
        const grow = r / v.r - 1;
        this.#move(((a[0] + b[0]) / 2 - world.width / 2) * grow + dx / 2, ((a[1] + b[1]) / 2 - world.height / 2) * grow + dy / 2);
        v.r = r;
        apart = now;
      }
    });
    const lift = (e) => {
      if (!fingers.delete(e.pointerId)) return;
      if (fingers.size === 2) apart = gap();
      if (fingers.size || !this.dragging) return;
      this.dragging = false;
      this.dragEnded = performance.now();
      el.classList.remove("kl-drar");
      if (this.dragEnded - last > 60 || this.world.paused) return;
      let [x, y] = speed.map((s) => s * 16); // it slides on a little, and comes to rest
      const slide = () => {
        if (fingers.size || !el.isConnected || this.layer.card || Math.hypot(x, y) < 0.3) return;
        this.#move(x, y);
        x *= 0.93;
        y *= 0.93;
        requestAnimationFrame(slide);
      };
      slide();
    };
    el.addEventListener("pointerup", lift);
    el.addEventListener("pointercancel", lift);
    el.addEventListener("wheel", (e) => {
      if (!this.isMap(e)) return;
      e.preventDefault();
      this.zoom(Math.exp(clamp(e.deltaY, -160, 160) * 0.0022), e.clientX, e.clientY);
    }, { passive: false });
    el.addEventListener("keydown", (e) => {
      if (e.target.closest("input,.kl-kort,.kl-treff") || e.ctrlKey || e.metaKey || e.altKey) return;
      const way = ARROWS[e.key];
      if (way) { e.preventDefault(); this.#leaveCard(); this.#move(...way); } else if (e.key === "+" || e.key === "-") this.zoom(e.key === "+" ? 0.6 : 1.7);
    });
  }
}
