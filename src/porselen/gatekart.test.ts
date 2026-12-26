/**
 * gatekart.test.ts — A2A dev-request 2026-12-26-finn-tannlege-gatekart: the
 * street map of Finn-tannlege, run. The page's own scripts (apne.js,
 * gatekart.js) and Leaflet, packed as the build step packs them, in a small
 * stand-in for a browser: elements, events, focus and a history that steps back
 * and forward. How it looks is not tried here; what it does is.
 *
 *   k1  a press on the porcelain map, on few or many clinics or on none, opens
 *       it with clinics in view, and «Lukk», Escape and the back button each
 *       close it, one step back and no more.
 *   k2  a clinic: its card, its links, and names that hold markup are text.
 *   k3  what goes wrong: Kartverket, the clinics or both silent; the script
 *       gone (a new version of the site), or slow and the visitor back already;
 *       a map that cannot open leaves nothing over the page.
 *   k4  the history: back from a clinic's page, and several steps at once.
 *   k5  after closing, nothing of it is left listening.
 *
 * Exported runGatekartTests({log}) -> Promise<TestSummary>; wired into
 * tests/test.ts. Standalone: npx tsx src/porselen/gatekart.test.ts
 */
import * as path from "node:path";
import * as vm from "node:vm";
import { DENTAL_GATEKART_TEKST, DENTAL_V2_TEKST } from "../routes/dental-v2-tekster";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

type Any = any;

const HITS = DENTAL_V2_TEKST.treff;
/** The words as the page hands them over (dentalV2GatekartWords() in routes/dental-v2.ts): «%» where a value goes. */
const WORDS = { ...Object.fromEntries(Object.entries(DENTAL_GATEKART_TEKST).map(([k, v]) => [k, typeof v === "function" ? v("%") : v])), flere: HITS.flere("%"), en: HITS.en, kart: HITS.kart("%", "%") };

// ─── The stand-in for a browser: only what the two scripts and Leaflet use ───

class Listens {
  heard: Array<{ type: string; fn: Any; once: boolean }> = [];
  addEventListener(type: string, fn: Any, how?: Any): void { if (fn && !this.heard.some((h) => h.type === type && h.fn === fn)) this.heard.push({ type, fn, once: !!how?.once }); }
  removeEventListener(type: string, fn: Any): void { this.heard = this.heard.filter((h) => h.type !== type || h.fn !== fn); }
  hear(e: Any): void {
    for (const h of [...this.heard]) {
      if (h.type !== e.type || e.halted) continue;
      if (h.once) this.removeEventListener(h.type, h.fn);
      if (typeof h.fn === "function") h.fn.call(this, e); else h.fn.handleEvent(e);
    }
  }
}

class Node_ extends Listens {
  parentNode: Any = null;
  childNodes: Any[] = [];
  constructor(readonly ownerDocument: Any, readonly nodeType: number, readonly tagName = "", public data = "") { super(); }
  get textContent(): string { return this.nodeType === 3 ? this.data : this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(t: string) { this.replaceChildren(...(t === "" ? [] : [t])); }
  get children(): Any[] { return this.childNodes.filter((c) => c.nodeType === 1); }
  get firstChild(): Any { return this.childNodes[0] ?? null; }
  get lastChild(): Any { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get childElementCount(): number { return this.children.length; }
  get isConnected(): boolean { let n: Any = this; while (n.parentNode) n = n.parentNode; return n === this.ownerDocument; }
  contains(o: Any): boolean { for (let n = o; n; n = n.parentNode) if (n === this) return true; return false; }
  append(...kids: Any[]): void { for (const k of kids.flatMap((x) => (x?.nodeType === 11 ? [...x.childNodes] : [x]))) { const n = typeof k === "string" ? new Node_(this.ownerDocument, 3, "", k) : k; n.remove(); n.parentNode = this; this.childNodes.push(n); } }
  appendChild(k: Any): Any { this.append(k); return k; }
  insertBefore(k: Any, before: Any): Any { this.append(k); if (before) { this.childNodes.pop(); this.childNodes.splice(this.childNodes.indexOf(before), 0, k); } return k; }
  removeChild(k: Any): Any { this.childNodes = this.childNodes.filter((c) => c !== k); k.parentNode = null; return k; }
  replaceChildren(...kids: Any[]): void { for (const c of [...this.childNodes]) this.removeChild(c); this.append(...kids); }
  remove(): void { this.parentNode?.removeChild(this); }
}

class Element_ extends Node_ {
  attrs = new Map<string, string>();
  style: Any = { setProperty(k: string, v: string) { this[k] = v; }, transform: "" };
  open = false;
  constructor(doc: Any, tag: string) { super(doc, 1, tag.toUpperCase()); }
  setAttribute(k: string, v: Any): void { this.attrs.set(k, String(v)); }
  getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
  removeAttribute(k: string): void { this.attrs.delete(k); }
  get className(): string { return this.attrs.get("class") ?? ""; }
  set className(v: string) { this.attrs.set("class", v); }
  get classList(): Any {
    const has = (): string[] => this.className.split(/\s+/).filter(Boolean);
    return {
      contains: (c: string) => has().includes(c),
      add: (...cs: string[]) => { this.className = [...new Set([...has(), ...cs])].join(" "); },
      remove: (...cs: string[]) => { this.className = has().filter((c) => !cs.includes(c)).join(" "); },
      toggle: (c: string, on = !has().includes(c)) => { this.className = [...has().filter((x) => x !== c), ...(on ? [c] : [])].join(" "); },
    };
  }
  get id(): string { return this.attrs.get("id") ?? ""; }
  get hidden(): boolean { return this.attrs.has("hidden"); }
  set hidden(v: boolean) { if (v) this.attrs.set("hidden", ""); else this.attrs.delete("hidden"); }
  get dataset(): Any { return Object.fromEntries([...this.attrs].filter(([k]) => k.startsWith("data-")).map(([k, v]) => [k.slice(5), v])); }
  get clientWidth(): number { return 390; }
  get clientHeight(): number { return 844; }
  get offsetWidth(): number { return 300; }
  get offsetHeight(): number { return 60; }
  getBoundingClientRect(): Any { return { x: 0, y: 0, left: 0, top: 0, right: 390, bottom: 844, width: 390, height: 844 }; }
  matches(q: string): boolean {
    return q.split(",").some((one) => {
      const m = /^([a-z][a-z0-9]*)?(?:#([\w-]+))?((?:\.[\w-]+)*)(?:\[([\w-]+)\])?$/i.exec(one.trim());
      return !!m && (!m[1] || m[1].toUpperCase() === this.tagName) && (!m[2] || m[2] === this.id) && (m[3] ?? "").split(".").filter(Boolean).every((c) => this.classList.contains(c)) && (!m[4] || this.attrs.has(m[4]));
    });
  }
  closest(q: string): Any { for (let n: Any = this; n?.nodeType === 1; n = n.parentNode) if (n.matches(q)) return n; return null; }
  querySelectorAll(q: string): Any[] { return this.children.flatMap((c) => [...(c.matches(q) ? [c] : []), ...c.querySelectorAll(q)]); }
  querySelector(q: string): Any { return this.querySelectorAll(q)[0] ?? null; }
  focus(): void { if (this.isConnected) { this.ownerDocument.activeElement = this; this.hear({ type: "focus", target: this }); } }
  blur(): void { /* nothing here asks for it */ }
  getContext(): Any { return { measureText: (t: string) => ({ width: t.length * 7 }) }; }
  showModal(): void { this.open = true; }
  close(): void { this.open = false; this.hear({ type: "close", target: this }); }
}
/** A page at `/start`, then at `url` with the button on it. `packed` is the scripts; `serve(url)` answers fetch. */
function page(packed: string, opts: { url?: string; valg?: Any; serve: (url: string) => Any }) {
  const document: Any = new Element_(null, "#document");
  document.ownerDocument = document;
  const make = (tag: string): Element_ => new Element_(document, tag);
  Object.assign(document, {
    createElement: make, createElementNS: (_: string, tag: string) => make(tag), createDocumentFragment: () => new Node_(document, 11), documentElement: make("html"), head: make("head"), body: make("body"),
    getElementById: (id: string) => document.querySelector(`#${id}`),
  });
  document.append(document.documentElement);
  document.documentElement.append(document.head, document.body);
  document.activeElement = document.body;
  const box = make("div");
  const button = make("button");
  button.setAttribute("data-gatekart", JSON.stringify(opts.valg ?? { tittel: "Tannlege i Testby", valg: "sted=testby" }));
  button.hidden = true;
  const words = make("script");
  words.setAttribute("id", "gk-tekst");
  words.textContent = JSON.stringify(WORDS);
  document.body.append(box, words);
  box.append(button);

  const win: Any = Object.assign(new Listens(), {
    document, devicePixelRatio: 2, innerWidth: 390, innerHeight: 844, HTMLDialogElement: Element_, navigator: { userAgent: "Chrome", platform: "" },
    matchMedia: () => ({ matches: true, addEventListener() { /* never changes */ } }), // the visitor wants no movement: every step is done at once
    getComputedStyle: (e: Any) => ({ position: "relative", fontFamily: "Sans", ...e.style }), requestAnimationFrame: (fn: Any) => setTimeout(() => fn(Date.now()), 0), cancelAnimationFrame: clearTimeout,
    setTimeout, clearTimeout, URL, URLSearchParams, console: { ...console, warn: (...said: unknown[]) => { if (process.env.GK_SI) console.info(...said); } },
    fetch: async (url: string) => { const body = await opts.serve(url); return { ok: body !== null, status: body === null ? 500 : 200, json: async () => JSON.parse(JSON.stringify(body)) }; },
  });
  // Listeners in the window of a vm context are called on its global object, which this is.
  for (const f of ["addEventListener", "removeEventListener", "hear"] as const) win[f] = (Listens.prototype as Any)[f].bind(win);
  win.window = win.self = document.defaultView = win;

  const steps: Array<{ url: string; state: Any }> = [{ url: "/start", state: null }, { url: opts.url ?? "/sted/testby", state: null }];
  let now = 1;
  const seen = { reloads: 0, backs: 0 };
  win.location = { get href() { return steps[now]!.url; }, reload: () => { seen.reloads++; }, protocol: "https:" };
  win.history = {
    get state() { return steps[now]!.state; },
    pushState: (state: Any, _: string, url = steps[now]!.url) => { steps.splice(++now, Infinity, { url, state: JSON.parse(JSON.stringify(state)) }); },
    replaceState: (state: Any) => { steps[now]!.state = JSON.parse(JSON.stringify(state)); },
    go: (n: number) => { seen.backs++; setTimeout(() => { now = Math.max(0, now + n); win.hear({ type: "popstate", state: steps[now]!.state, stopImmediatePropagation() { this.halted = true; } }); }, 1); },
    back: () => win.history.go(-1),
  };
  const ctx = vm.createContext(win);
  vm.runInContext(packed, ctx);

  const act = (target: Any, type: string, more: Any = {}): Any => {
    const e: Any = { type, target, button: 0, clientX: 0, clientY: 0, detail: 1, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, stopImmediatePropagation() { this.halted = this.stopped = true; }, ...more };
    for (let n = target; n && !e.stopped; n = n === document ? win : n.parentNode) { e.currentTarget = n; n.hear(e); }
    return e;
  };
  return {
    win, document, button, box, seen, act, steps, at: () => now,
    /** As side.js and forside.js do; `theirs` hears the steps the street map does not keep to itself. */
    start(theirs: () => void = () => { /* a list hears none */ }) { const s = win.Gatekart.gatekart(button, { box: () => box.getBoundingClientRect() }); win.addEventListener("popstate", theirs); return s; },
    dialog: () => document.querySelector("dialog") as Any,
    bubbles: () => document.querySelectorAll(".gk-b") as Any[],
    message: () => { const m = document.querySelector(".gk-beskjed"); return m && !m.hidden ? m.textContent : ""; },
    /** Kartverket answers for the pictures asked for so far, or does not. */
    tiles(come: boolean) { for (const img of document.querySelectorAll("img.leaflet-tile")) if (!img.answered) { img.answered = true; act(img, come ? "load" : "error", { stopped: true }); img.hear({ type: come ? "load" : "error", target: img }); } },
  };
}

export async function runGatekartTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${label}`); return; }
    failed++;
    failures.push(`${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 400)}`}`);
    if (log) console.info(`  ✗ ${failures[failures.length - 1]}`);
  };
  const eq = (a: unknown, b: unknown, label: string): void => ok(JSON.stringify(a) === JSON.stringify(b), label, { got: a, want: b });
  /** Until `there()`, for at most two seconds. */
  const until = async (there: () => unknown): Promise<boolean> => { for (let i = 0; i < 400; i++) { if (there()) return true; await new Promise((r) => setTimeout(r, 5)); } return !!there(); };
  const rest = (ms = 30): Promise<void> => new Promise((r) => setTimeout(r, ms));

  const { buildSync } = require("esbuild") as typeof import("esbuild");
  const pack = (without: string[] = []): string => buildSync({
    entryPoints: [path.join(__dirname, "apne.js")], bundle: true, write: false, format: "iife", globalName: "Gatekart", target: ["es2022"], platform: "browser", loader: { ".css": "text" }, logLevel: "silent", external: without,
  }).outputFiles[0]!.text;
  const whole = pack();
  /** As when the browser asks for a script the server no longer has: fetching it fails. */
  const gone = pack(["./gatekart.js"]);

  const T = DENTAL_GATEKART_TEKST;
  // Thirty clinics in a town, four of them at one address, two of them only about there.
  const town = Array.from({ length: 30 }, (_, i) => [i < 4 ? 59.91 : 59.9 + i / 400, i < 4 ? 10.75 : 10.7 + ((i * 7) % 30) / 300, i > 27 ? 1 : 0, `Klinikk ${i + 1}`, `92720${String(1000 + i)}`, "Storgata 1, Testby", i === 5 ? "22110099" : "", []]);
  town[5]![3] = "<img src=x onerror=alert(1)> & Co";
  const answers = (over: Record<string, Any> = {}) => (url: string): Any => (url in over ? over[url] : url.startsWith("/api/kart/tannlege/utvalg") ? { antall: 30, nokler: town.map((r) => r[4]) } : town);
  const press = town.map((r) => [r[0], r[1]]);

  // ── k1 ──
  for (const [what, open] of [
    ["the button", (p: Any) => p.act(p.button, "click")], ["a press on thirty clinics", (_: Any, s: Any) => s.open(null, press)], ["a press on eight clinics", (_: Any, s: Any) => s.open(null, press.slice(0, 8))],
    ["a press on one clinic", (_: Any, s: Any) => s.open(null, press.slice(5, 6))], ["a press on the land", (_: Any, s: Any) => s.open({ at: [59.93, 10.74], perKm: 2 })], ["a press far from any clinic", (_: Any, s: Any) => s.open({ at: [69, 18], perKm: 2 })],
  ] as Array<[string, (p: Any, s: Any) => void]>) {
    const p = page(whole, { serve: answers() });
    const s = p.start();
    open(p, s);
    ok(await until(() => p.bubbles().length > 0), `k1a: ${what} opens it with clinics in view`, p.message());
    eq([p.dialog()?.open, p.document.activeElement?.id, p.at()], [true, "gk-t", 2], `k1a: ${what}: over the page, the heading is read, one step on`);
    p.act(p.dialog().querySelector(".gk-lukk"), "click");
    ok(await until(() => !p.dialog()), `k1b: ${what}: «Lukk» closes it`);
    await rest();
    eq([p.at(), p.seen.backs], [1, 1], `k1b: ${what}: and it is one step back`);
  }
  {
    const p = page(whole, { serve: answers() });
    p.start();
    p.act(p.button, "click");
    await until(() => p.bubbles().length > 0);
    ok(p.act(p.dialog(), "cancel").defaultPrevented, "k1c: Escape is the street map's own");
    ok(await until(() => !p.dialog()), "k1c: and closes it");
    await rest();
    p.act(p.button, "click");
    ok(await until(() => p.bubbles().length > 0), "k1d: it opens again");
    p.win.history.back();
    ok(await until(() => !p.dialog()), "k1d: the back button closes it");
    await rest();
    eq(p.at(), 1, "k1d: and the page is still the same");
  }

  // ── k2 ──
  {
    const p = page(whole, { serve: answers() });
    p.start().open(null, press.slice(5, 6));
    await until(() => p.bubbles().length > 0);
    const one = p.bubbles().find((b) => b.getAttribute("aria-label") === town[5]![3]);
    ok(!!one, "k2a: a clinic alone is a button with its name", p.bubbles().map((b) => b.getAttribute("aria-label")));
    p.act(one, "click");
    const card = p.document.querySelector(".gk-kort");
    eq([card.hidden, card.querySelector("h3").textContent, card.querySelectorAll("img").length], [false, town[5]![3], 0], "k2b: a press gives its card, and a name with markup in it is text");
    eq(card.querySelectorAll("a").map((a: Any) => [a.getAttribute("href"), a.textContent]), [["tel:22110099", T.ring("22110099")], ["/klinikk/img-src-x-onerror-alert-1-co--927201005", T.se]], "k2c: with its phone number and its page");
    ok(p.act(p.dialog(), "cancel").defaultPrevented && card.hidden && !!p.dialog(), "k2d: Escape closes the card first");
    eq(p.document.activeElement?.getAttribute("aria-label"), town[5]![3], "k2d: and the keyboard is where it was");
  }
  {
    const p = page(whole, { valg: { tittel: "Klinikken", klinikk: town[5] }, serve: () => { throw new Error("asked for the clinics"); } });
    p.start();
    p.act(p.button, "click");
    ok(await until(() => p.document.querySelector(".gk-kort h3") || p.document.querySelector("h3")), "k2e: from a clinic's own page its card is open, and nothing is fetched", p.message());
    eq(p.document.querySelector(".gk-kort").querySelectorAll("a").length, 1, "k2e: without a link to the page one is on");
  }

  // ── k3 ──
  for (const [what, over, tiles, says] of [
    ["Kartverket silent", {}, false, T.feilKart], ["the clinics silent", { "/api/kart/tannlege": null }, true, T.feilKlinikker], ["the choice silent", { "/api/kart/tannlege/utvalg?sted=testby": null }, true, T.feilKlinikker],
    ["both silent", { "/api/kart/tannlege": null }, false, T.feilKlinikker], ["both there", {}, true, ""],
  ] as Array<[string, Record<string, Any>, boolean, string]>) {
    for (const first of ["the pictures", "the clinics"]) {
      let answer = (): void => { /* set below */ };
      const wait = first === "the pictures" ? new Promise<void>((r) => { answer = r; }) : null;
      const p = page(whole, { serve: async (url) => { await wait; return answers(over)(url); } });
      p.start().open(null, press);
      await until(() => p.document.querySelectorAll("img.leaflet-tile").length > 3);
      if (wait) { p.tiles(tiles); answer(); await rest(); } else { await rest(); p.tiles(tiles); }
      eq(p.message(), says, `k3a: ${what} (${first} first): it says so`);
      p.act(p.dialog().querySelector(".gk-lukk"), "click");
      ok(await until(() => !p.dialog()), `k3a: ${what} (${first} first): and it can be closed`);
    }
  }
  {
    const p = page(gone, { serve: answers() });
    p.start();
    p.act(p.button, "click");
    ok(await until(() => p.seen.reloads > 0), "k3b: the script is gone: the page is fetched again");
    await rest();
    eq([p.seen, p.win.history.state?.gk, p.dialog()], [{ reloads: 1, backs: 0 }, true, null], "k3b: once, and remembers that the street map was asked for");
    // The page as it comes back, with the script still gone.
    const again = page(gone, { serve: answers() });
    again.win.history.replaceState({ gk: true });
    again.start();
    await rest();
    eq([again.seen, again.dialog()], [{ reloads: 0, backs: 0 }, null], "k3c: still gone after that: the page is as it was, and not fetched over and over");
    again.act(again.button, "click");
    await until(() => again.seen.reloads > 0);
    eq([again.seen.reloads, again.at(), again.steps.length], [1, 1, 2], "k3c: another press tries once more, without another step in the history");
    const off = page(gone, { serve: answers({ "/sted/testby": null }) });
    off.start();
    off.act(off.button, "click");
    ok(await until(() => off.seen.backs > 0), "k3d: with no answer from the site the page stays, one step back");
    await rest();
    eq([off.seen, off.at()], [{ reloads: 0, backs: 1 }, 1], "k3d: and no more");
  }
  for (const [what, packed] of [["and it fails", gone], ["and it comes", whole]] as const) {
    const p = page(packed, { serve: answers() });
    p.start();
    p.act(p.button, "click");
    p.win.hear({ type: "popstate", state: null, stopImmediatePropagation() { /* the visitor is back before the script is here */ } });
    await rest(60);
    eq([p.seen, p.dialog()], [{ reloads: 0, backs: 0 }, null], `k3e: back while the script is on its way, ${what}: nothing more happens`);
  }
  {
    const p = page(whole, { serve: answers() });
    const real = p.document.createElement;
    p.document.createElement = (tag: string) => { const e = real(tag); if (tag === "dialog") e.showModal = () => { e.open = true; throw new Error("something went wrong"); }; return e; };
    p.start();
    const before = p.win.heard.length;
    p.act(p.button, "click");
    await until(() => p.seen.backs > 0);
    await rest();
    eq([p.dialog(), p.at(), p.win.heard.length - before, p.seen.reloads], [null, 1, 0, 0], "k3f: a street map that cannot open leaves nothing over the page");
  }

  // ── k4 ──
  {
    const p = page(whole, { serve: answers() });
    p.start().open(null, press.slice(5, 6));
    await until(() => p.bubbles().length > 0);
    p.act(p.bubbles().find((b) => b.getAttribute("aria-label") === town[5]![3]), "click");
    const view = p.win.history.state.gk;
    ok(Array.isArray(view) && view[3] === town[5]![4], "k4a: where one is, and the clinic in the card, is in the history", view);
    const back = page(whole, { serve: answers() });
    back.win.history.replaceState({ gk: view });
    back.start();
    ok(await until(() => back.document.querySelector("h3")), "k4b: back from the clinic's page: the street map is open at the same clinic");
    eq([back.document.querySelector("h3").textContent, back.win.history.state.gk], [town[5]![3], view], "k4b: and at the same place");
  }
  {
    let theirs = 0;
    const p = page(whole, { url: "/", serve: answers(), valg: { tittel: "Alle", valg: "" } });
    p.start(() => { theirs++; });
    p.win.history.pushState({ q: 1 }, "", "/?q=testby");
    p.act(p.button, "click");
    await until(() => p.bubbles().length > 0);
    p.win.history.back();
    await until(() => !p.dialog());
    await rest();
    eq([theirs, p.win.location.href], [0, "/?q=testby"], "k4c: one step back closes the street map, and the search under it is left alone");
    p.act(p.button, "click");
    await until(() => p.bubbles().length > 0);
    p.win.history.go(-2);
    ok(await until(() => !p.dialog()), "k4d: two steps back close it too");
    await rest();
    eq([theirs, p.win.location.href], [1, "/"], "k4d: and the page hears that the search is gone");
  }
  {
    const p = page(whole, { serve: answers() });
    p.start();
    p.win.history.replaceState = () => { throw new Error("too often"); };
    p.act(p.button, "click");
    ok(await until(() => p.bubbles().length > 0) && p.message() === "", "k4e: a browser that will not remember where one is, still shows it", p.message());
  }

  // ── k5 ──
  {
    const p = page(whole, { serve: answers() });
    p.start();
    const count = (): number => p.win.heard.length + p.document.heard.length + p.document.body.heard.length;
    const before = count();
    for (let i = 0; i < 2; i++) {
      p.act(p.button, "click");
      await until(() => p.bubbles().length > 0);
      p.act(p.dialog().querySelector(".gk-lukk"), "click");
      await until(() => !p.dialog());
      await rest();
    }
    eq([count() - before, p.document.querySelectorAll("#gk-stil").length], [0, 1], "k5: after closing it twice nothing of it listens, and its styles are there once");
  }

  return { passed, failed, failures };
}

if (process.argv[1]?.endsWith("porselen/gatekart.test.ts")) {
  runGatekartTests({ log: true }).then((r) => {
    console.info(`gatekart: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
