// What lies on the map: the name of the light under the mouse, the card of the producer whose light was tapped, and
// the names of farms and places. The page hands over every word, and says where on the page the map can be tapped.
import { clamp } from "./kamera.js";
import { boxAt, farmView, kmBetween, nearestOf, stepFrom, withoutPlace } from "./utsnitt.js";
import { Explorer } from "./utforsk.js";
import { enlarged } from "./vente.js";

export const upright = matchMedia("(max-width: 899px) and (max-aspect-ratio: 1/1)");
export const narrow = matchMedia("(max-width: 899px)");
const root = document.documentElement;

export function make(tag, className = "", text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}
export function button(className, text, onClick) {
  const element = make("button", className, text);
  element.type = "button";
  element.addEventListener("click", onClick);
  return element;
}

/** Back to where the keyboard was, but never to a field: on a phone that opens the keyboard. */
const giveFocus = (element) => { if (element?.isConnected && !/^(?:INPUT|SELECT|BODY)$/.test(element.tagName)) element.focus({ preventScroll: true }); };

const REACH = { mouse: 18, touch: 30 }; // pixels from the light that still count as on it
const GOODS = 6;
const NAME_REACH = 9; // pixels from a name that still count as on it
const SWIPE = 45; // pixels across the card
/** What a name on the map must not cover. */
const TAKEN = ".kl-kort,.kl-utforsk > :not(.kl-flate),.nav,.kl-tall.kl-paa";

export class MapLayer {
  /**
   *   world     openWorld() (verden.js), whose canvas has its corner in the window's
   *   points    GET /api/kart/rfb's points     words     the page's texts (KART_TEKST and the categories)
   *   cardUrl   GET /api/kart/rfb/kort/        searchUrl GET /api/kart/rfb/sok
   *   tappable(event)  is this spot of the page the map?     home()  puts the page's own view back
   *   among()   the ids of the search on the page, for «Forrige» and «Neste»; null for none
   * and, for a page with a list of its own beside the map:
   *   frame     the element the names lie in, whose corner is the map's; the window without it
   *   around()  the ids «Utforsk kartet» starts at; the whole country without it
   *   townNames the page's own view has the names of the towns too     taken  what they must not cover there
   *   ends()    what names the two ends of the road the page shows: (wanted, room) => void; none for no road
   *   numberAt(x, y)  the producer whose number on the map is there    onPoint(point)  the light under the mouse; null for none
   */
  constructor(world, options) {
    Object.assign(this, options, { world });
    this.card = null; // { point, element, from }
    this.explorer = null;
    this.pointed = null;
    this.names = new Map();
    this.sinceNames = 0;
    this.gone = new AbortController();
    this.box = (this.frame ?? document.body).appendChild(make("div", "kl-lag")); // the names; the card and the rows say the same aloud
    this.box.setAttribute("aria-hidden", "true");
    this.label = this.box.appendChild(make("div", "kl-lysnavn"));
    this.towns = this.#towns();
    this.placed = this.points.filter((p) => world.positionOf(p.id));
    world.onFrame((_, seconds) => this.#frame(seconds));
    this.#listen();
    this.#clearCorner();
    setTimeout(() => this.#resume()); // when the page has shown its own view
  }

  /** Android's «Legg til på hjemskjerm» (install-prompt.js) lies in the lower right corner: it waits while the map's own buttons are down there. */
  #clearCorner() {
    const buttons = document.getElementById("v3-stans");
    if (!buttons) return;
    const corner = new IntersectionObserver((seen) => root.classList.toggle("kl-hjorne", seen.at(-1).isIntersecting), { rootMargin: "-50% 0px 0px 0px" });
    corner.observe(buttons);
    this.gone.signal.addEventListener("abort", () => { corner.disconnect(); root.classList.remove("kl-hjorne"); });
  }

  /** The visitor is looking at a card, or at the map alone: the page leaves the camera be. */
  get busy() { return !!(this.card || this.explorer); }

  /** The towns with most producers, for names on the map from afar. */
  #towns() {
    const byPlace = new Map();
    for (const p of this.points) {
      if (!p.place || p.place === "Norge") continue;
      byPlace.set(p.place, [...(byPlace.get(p.place) ?? []), p]);
    }
    // The name stands where most of them are together, so two towns with one name do not meet halfway.
    const together = (all) => all.map((p) => all.filter((q) => kmBetween(p, q) < 18)).reduce((a, b) => (b.length > a.length ? b : a));
    return [...byPlace].map(([name, all]) => {
      const here = together(all);
      const mean = (key) => here.reduce((sum, p) => sum + p[key], 0) / here.length;
      return { name, count: here.length, at: this.world.at(mean("lat"), mean("lng"), 60) };
    }).sort((a, b) => b.count - a.count).slice(0, 140);
  }

  /** The map gave up (too slow a machine). An open card stays until Esc, «Lukk» or a scroll: whoever reads it is not to lose it. */
  end() {
    this.gone.abort();
    this.world = null;
    if (this.card) {
      const { element } = this.card;
      const reading = element.contains(document.activeElement);
      element.classList.add("kl-uten-kart");
      document.body.append(element); // moving it drops the focus
      if (reading) element.querySelector("[tabindex],a,button")?.focus({ preventScroll: true });
      addEventListener("scroll", () => this.closeCard(), { once: true, passive: true });
    }
    this.explorer?.close();
    this.box.remove();
    this.names.clear();
    root.classList.remove("kl-over-lys", "kl-med-kort"); // the page's words are back
  }

  // ── The lights ──
  /** What is under the pointer: a producer, a town (by its name, in the map alone), null for bare map, undefined outside it. */
  #under(e) {
    const onMap = this.explorer ? this.explorer.isMap(e) : this.tappable(e);
    if (!onMap) return undefined;
    const box = this.world.canvas.getBoundingClientRect();
    const [x, y] = [e.clientX - box.left, e.clientY - box.top];
    const named = (reach) => {
      const key = this.#nameAt(e, reach);
      return this.world.byId.get(key) ?? (this.explorer ? this.towns.find((t) => `town ${t.name}` === key) : undefined);
    };
    return (this.busy ? null : this.numberAt?.(x, y)) ?? named(0) ?? this.world.lightAt(x, y, REACH[e.pointerType] ?? REACH.touch) ?? named(NAME_REACH) ?? null;
  }
  /** The key of the name that is there: one taps what one can read, and the light under it is small. */
  #nameAt(e, reach) {
    return boxAt([...this.names].filter(([, n]) => n.shown).map(([key, n]) => [key, n.element.getBoundingClientRect()]), e.clientX, e.clientY, reach);
  }
  #listen() {
    const { signal } = this.gone;
    let waiting = 0;
    addEventListener("pointermove", (e) => {
      if (e.pointerType !== "mouse" || waiting || this.explorer?.dragging) return;
      waiting = requestAnimationFrame(() => {
        waiting = 0;
        if (!this.world) return;
        const thing = this.world.flying < 1 ? null : this.#under(e) ?? null; // on the way, the lights pass under the mouse
        this.point(thing?.at ? null : thing);
        root.classList.toggle("kl-over-lys", !!thing);
      });
    }, { passive: true, signal });
    let finger = false;
    let pressed;
    addEventListener("pointerdown", (e) => {
      finger = e.pointerType !== "mouse";
      pressed = this.#under(e);
    }, { passive: true, capture: true, signal });
    addEventListener("click", (e) => {
      const aimed = finger ? pressed : this.pointed; // the map may be moving: one gets the name one reads
      pressed = null;
      const under = this.explorer?.justDragged() ? undefined : this.#under(e);
      if (under === undefined) return;
      const thing = aimed ?? under;
      if (!thing) this.closeCard();
      else if (thing.at) this.explorer.goTo(thing.at);
      else if (thing !== this.card?.point) {
        e.preventDefault();
        // For a finger the card comes with the whole map: the page behind stands still, and the finger takes the map on to the next.
        if (finger) this.explore();
        this.open(thing);
      }
    }, { signal });
    addEventListener("keydown", (e) => { // also when the map is gone: the card may still be there
      if (e.key !== "Escape") return;
      if (this.card) this.closeCard(); else this.explorer?.close();
    });
  }
  /** Shows the name of a light; null hides it. */
  point(point) {
    if (point === this.pointed) return;
    this.pointed = point;
    this.onPoint?.(point);
    if (!point || point === this.card?.point) { this.label.classList.remove("kl-paa"); return; }
    this.label.replaceChildren(withoutPlace(point.name, point.place), make("small", "", point.place ?? ""));
  }

  // ── The card ──
  /** The producers «Forrige» and «Neste» go through: the search's when this is one of them, else from neighbour to neighbour. */
  #company(point) {
    const ids = this.explorer?.chosen ?? this.among?.();
    if (ids?.length > 1 && ids.length <= 60 && ids.includes(point.id)) return { way: ids.map((id) => this.world.byId.get(id)).filter(Boolean) };
    return { way: [point], all: this.placed };
  }
  #step(step) {
    if (!this.world || !this.card) return;
    const { point, company } = this.card;
    this.open(stepFrom(company.way, point, step, company.all), company);
  }
  /** The card's frame. It stands still from one producer to the next, and only its words change. */
  #frameOfCard() {
    const element = make("section", "kl-kort");
    element.setAttribute("role", "dialog");
    element.setAttribute("aria-labelledby", "kl-kort-navn");
    // One finger drawn across the card goes on, as the buttons do. Two of them make the card larger.
    let down = null;
    element.addEventListener("pointerdown", (e) => { down = e.pointerType === "touch" && e.isPrimary && !enlarged() ? e : null; });
    element.addEventListener("pointerup", (e) => {
      if (e.pointerId !== down?.pointerId) return;
      const [dx, dy] = [e.clientX - down.clientX, e.clientY - down.clientY];
      down = null;
      if (Math.abs(dx) > SWIPE && Math.abs(dx) > Math.abs(dy) * 2) this.#step(dx < 0 ? 1 : -1);
    });
    (this.explorer?.element ?? document.body).append(element); // the explorer is a modal dialog: what lies outside it is not read
    return element;
  }
  /** Opens a producer's card, and flies down to the light. */
  open(point, company = this.#company(point)) {
    const { world, words } = this;
    if (!world?.positionOf(point.id)) return;
    this.point(null);
    const from = this.card ? this.card.from : document.activeElement;
    const element = this.card?.element ?? this.#frameOfCard();
    if (this.card) element.style.setProperty("--kh", `${element.offsetHeight}px`); // the buttons stay where the finger is
    const close = button("kl-lukk", "", () => this.closeCard());
    close.setAttribute("aria-label", words.lukk);
    const name = make("h2", "", withoutPlace(point.name, point.place));
    Object.assign(name, { id: "kl-kort-navn", tabIndex: -1, translate: false });
    const where = make("p", "kl-hvor", point.place ?? "");
    if (point.claimed) where.append(point.place ? " · " : "", make("em", "", words.verifisert));
    const goods = make("p", "kl-varer", point.categories.map((c) => words.kategorier[c]).filter(Boolean).join(", "));
    goods.hidden = !goods.textContent;
    const profile = make("a", "kl-profil", words.seProfilen);
    profile.href = point.path;
    // Back from the profile, the map is as it was left, also when the page has to be loaded anew (#resume).
    profile.addEventListener("click", (e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey) return; // to another tab
      if (profile.pathname === location.pathname) { // it lies behind the map already
        e.preventDefault();
        if (this.explorer) this.explorer.close(); else this.closeCard();
      } else if (this.explorer) history.replaceState({ ...history.state, kart: point.id, kartY: this.explorer.top }, "");
    });
    const turn = make("div", "kl-bla");
    turn.append(button("", words.forrige, () => this.#step(-1)), button("", words.neste, () => this.#step(1)));
    element.replaceChildren(close, name, where, goods, profile, turn);
    root.classList.add("kl-med-kort");
    this.card = { point, element, from, company };

    const spot = upright.matches ? [0.5, 0.36] : this.explorer ? [0.42, 0.52] : [0.62, 0.48];
    // So near that the land is seen, so far off that some neighbours are: they are the way on.
    const r = clamp((nearestOf(point, this.placed, 3).at(-1)?.km ?? 0) * 0.03, this.explorer ? 0.24 : 0.3, 0.6);
    if (!narrow.matches) { // beside the light
      element.style.setProperty("--kx", `${Math.min(innerWidth - 372, innerWidth * spot[0] + 46)}px`);
      element.style.setProperty("--ky", `${Math.max(24, innerHeight * (1 - spot[1]) - 200)}px`);
    }
    world.go({
      near: point, farm: point.id, light: { ids: [point.id], hit: 1.7, rest: 0.62 },
      shot: farmView(world, point.id, { r, where: spot, f: upright.matches ? 40 : 34 }),
    });
    name.focus({ preventScroll: true });
    this.#holdStill(element);
    this.#fill(point, element, goods);
  }
  /** A finger on the card moves the card's own text when there is more of it than there is room for, and never the page behind. */
  #holdStill(element) { element.style.touchAction = element.scrollHeight > element.clientHeight + 1 ? "pan-y pinch-zoom" : "pinch-zoom"; }
  /** What they sell, from the profile. Without an answer the card stands as it is. */
  async #fill(point, element, goods) {
    try {
      const answer = await fetch(this.cardUrl + encodeURIComponent(point.id), { headers: { Accept: "application/json" } });
      if (!answer.ok) return;
      const { goods: list, goods_nb: nb = [], about, about_lang: aboutLang } = await answer.json();
      if (this.card?.point !== point) return;
      const said = list.length ? list.slice(0, GOODS) : [about].filter(Boolean);
      // The farm's own words, on an English page: marked as the Norwegian they are.
      const words = said.map((it) => { const own = list.length ? nb.includes(it) : aboutLang; return own ? Object.assign(make("span", "", it), { lang: "nb" }) : it; });
      if (said.length) { goods.replaceChildren(...words.flatMap((it, n) => (n ? [", ", it] : [it]))); goods.hidden = false; this.#holdStill(element); }
    } catch { /* the card stands as it is */ }
  }
  /** `stay`: something else decides what the map shows next. */
  closeCard({ stay = false } = {}) {
    if (!this.card) return;
    const { element, from, point } = this.card;
    this.card = null;
    element.remove();
    root.classList.remove("kl-med-kort");
    if (stay) return;
    giveFocus(from);
    if (!this.world) return;
    if (this.explorer) this.explorer.stay(point); else this.home();
  }

  /** The page has moved on from the map. */
  leave() { if (this.card && !this.explorer) this.closeCard(); }

  // ── The map alone ──
  explore({ again = false } = {}) {
    if (this.explorer || !this.world) return;
    this.closeCard({ stay: true });
    this.point(null);
    const from = document.activeElement;
    this.explorer = new Explorer(this, () => {
      if (this.world) this.closeCard({ stay: true });
      this.explorer = null;
      if (this.world) this.home();
      giveFocus(from);
    }, again);
  }
  /** The page was left from the map alone, for a profile: the map comes back, with the card that was open. */
  #resume() {
    const { kart: was, kartY, ...state } = history.state ?? {};
    if (!was || !this.world) return;
    // Whoever has begun to write, or has read on, while the map was on its way is not to have it in the face.
    if (document.activeElement !== document.body || Math.abs(scrollY - kartY) > innerHeight / 2) return history.replaceState(state, "");
    this.explore({ again: true });
    const point = this.world.byId.get(was);
    if (point) this.open(point);
  }

  // ── Names ──
  #put(element, x, y, on) {
    element.style.transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`;
    element.classList.toggle("kl-paa", on);
  }
  #onScreen(id) {
    const at = this.world.positionOf(id);
    return at && this.world.toScreen(at);
  }
  #frame(seconds) {
    const { world, label } = this;
    if (!world) return;
    if (this.pointed && this.pointed !== this.card?.point) {
      const s = this.#onScreen(this.pointed.id);
      const card = this.card?.element.getBoundingClientRect();
      const right = (card && s?.x < card.left ? card.left : world.width) - label.offsetWidth - 8;
      if (s?.inFront) this.#put(label, Math.max(8, Math.min(s.x - label.offsetWidth / 2, right)), Math.max(8, s.y - label.offsetHeight - 16), true);
    }
    this.sinceNames += seconds;
    if (this.sinceNames > 0.3) { this.sinceNames = 0; this.#chooseNames(); }
    for (const n of this.names.values()) {
      const s = world.toScreen(n.at());
      const x = s.x - n.width / 2;
      this.#put(n.element, n.within ? clamp(x, 8, world.width - n.width - 8) : x, s.y - n.element.offsetHeight - n.up, n.shown && s.inFront);
    }
  }
  /** Farms close by, or the largest towns from afar, with none on top of another or on the page's own words. */
  #chooseNames() {
    const { world } = this;
    const wanted = new Map();
    const r = world.shown?.r ?? 9;
    const ends = !this.card && this.ends?.();
    if ((this.busy || this.townNames || ends) && (world.flying > 0.8 || (this.busy && world.close))) {
      const taken = [];
      for (const element of document.querySelectorAll(this.taken && !this.busy ? `${TAKEN},${this.taken}` : TAKEN)) {
        const b = element.getBoundingClientRect();
        if (b.width && b.bottom > 0 && b.top < innerHeight && getComputedStyle(element).opacity > 0.1 && element.checkVisibility?.({ visibilityProperty: true }) !== false) taken.push([b.left - 6, b.top - 4, b.right + 6, b.bottom + 4]);
      }
      const room = (x, y, width, height, keep = true) => {
        const k = [x - width / 2 - 5, y - height - 3, x + width / 2 + 5, y + 4];
        if (k[0] < 4 || k[2] > world.width - 4 || k[1] < 4 || k[3] > world.height) return false;
        if (taken.some((q) => k[0] < q[2] && k[2] > q[0] && k[1] < q[3] && k[3] > q[1])) return false;
        if (keep) taken.push(k);
        return true;
      };
      const most = narrow.matches ? 9 : 14;
      if (ends) ends(wanted, room);
      if (this.busy && r < 1.6) this.#farmNames(wanted, room, most);
      else if (this.explorer || ((this.townNames || ends) && !this.card)) {
        const least = r > 9 ? 9 : r > 4 ? 5 : 2;
        for (const town of this.towns) {
          if (wanted.size >= most || town.count < least) break;
          const s = world.toScreen(town.at);
          if (s.inFront && room(s.x, s.y - 8, town.name.length * 8.6 + 8, 21)) wanted.set(`town ${town.name}`, { text: town.name, className: "kl-sted", at: () => town.at, up: 6 });
        }
      }
    }
    this.#showNames(wanted);
  }
  #farmNames(wanted, room, most) {
    const { world } = this;
    const lit = world.map.after.array;
    const seen = [];
    world.map.placed.forEach(({ point }, i) => {
      const own = this.card?.point === point;
      if (lit[i] < 0.3 && !own) return;
      const s = this.#onScreen(point.id);
      if (!s?.inFront || s.x < 0 || s.x > world.width || s.y < 60 || s.y > world.height) return;
      // This farm first, then those that have their name already, then from the middle of the picture and out.
      seen.push({ point, s, own, rank: own ? -1 : this.names.has(point.id) ? 0 : 1, far: Math.hypot(s.x - world.width / 2, s.y - world.height / 2) });
    });
    seen.sort((a, b) => a.rank - b.rank || a.far - b.far);
    for (const { point, s, own } of seen) {
      if (wanted.size >= most) break;
      const text = withoutPlace(point.name, point.place);
      if (room(s.x, s.y - 12, Math.min(230, text.length * 7.6 + 6), 20)) wanted.set(point.id, { text, className: own ? "kl-valgt" : "", at: () => world.positionOf(point.id), up: 10 });
    }
  }
  #showNames(wanted) {
    for (const [key, n] of this.names) {
      if (wanted.has(key)) continue;
      n.shown = false;
      n.leaving ||= setTimeout(() => { n.element.remove(); if (this.names.get(key) === n) this.names.delete(key); }, 320);
    }
    for (const [key, n] of wanted) {
      const there = this.names.get(key);
      if (there) {
        clearTimeout(there.leaving);
        Object.assign(there, { leaving: 0, shown: true });
        if (there.className !== n.className) { // the card is another farm's now
          there.element.classList.toggle("kl-valgt", !!n.className);
          Object.assign(there, { className: n.className, width: there.element.offsetWidth });
        }
        continue;
      }
      const element = this.box.appendChild(make("span", `kl-navn ${n.className}`, n.text));
      element.translate = false;
      const made = { ...n, element, width: element.offsetWidth, shown: false, leaving: 0 };
      this.names.set(key, made);
      requestAnimationFrame(() => { made.shown = true; });
    }
  }
}
