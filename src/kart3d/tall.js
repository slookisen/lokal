// The numbers on the map: the light of row 3 in the list has a 3 above it.
import { make } from "./kartlag.js";
import { spread } from "./naaler.js";

const ROOM = 30; // pixels between two numbers
const [WIDTH, ABOVE] = [28, 30]; // a number's own size, and how far over the light its middle is

export class Numbers {
  /** `frame`: the element whose corner is the map's. `hidden()`: nothing is shown now. `top()`: numbers higher up than this many pixels would lie among the page's words. */
  constructor(world, frame, { hidden, top }) {
    Object.assign(this, { world, hidden, top });
    this.box = frame.appendChild(make("div", "kl-lag"));
    this.box.setAttribute("aria-hidden", "true");
    this.all = new Map(); // id → { element, x, y, on }
    world.onFrame(() => this.#frame());
  }
  /** `list`: [{ id, number }], a producer with a light each. */
  set(list) {
    const wanted = new Map(list.map((n) => [n.id, n.number]));
    for (const [id, n] of this.all) if (!wanted.has(id)) { n.element.remove(); this.all.delete(id); }
    for (const [id, number] of wanted) {
      let n = this.all.get(id);
      if (!n) this.all.set(id, n = { element: this.box.appendChild(make("b", "kl-tall")), x: 0, y: 0, on: false });
      n.element.textContent = number;
    }
    this.world.touch();
  }
  /** The one of this row, in white. */
  mark(id) { for (const [key, n] of this.all) n.element.classList.toggle("kl-her", key === id); }
  /** The producer whose number is at this spot of the map. */
  at(x, y) {
    let best = null;
    let near = WIDTH / 2 + 5;
    for (const [id, n] of this.all) {
      const far = Math.hypot(n.x - x, n.y - ABOVE - y);
      if (n.on && far < near) { near = far; best = id; }
    }
    return best === null ? null : this.world.byId.get(best) ?? null;
  }
  #frame() {
    const { world } = this;
    const show = world.flying > 0.72 && !this.hidden();
    const top = this.top();
    const seen = [];
    for (const [id, n] of this.all) {
      const at = world.positionOf(id);
      const s = at && world.toScreen(world.drawnAt([at[0], at[1] + 0.02 * (1 - world.closeUp), at[2]]));
      n.on = show && !!s?.inFront && s.x > 0 && s.x < world.width && s.y - ABOVE - WIDTH / 2 > top && s.y < world.height;
      if (n.on) seen.push({ n, x: s.x, y: s.y }); else n.element.classList.remove("kl-paa");
    }
    for (const { n, x, y } of spread(seen, ROOM)) {
      Object.assign(n, { x, y });
      n.element.style.transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`;
      n.element.classList.add("kl-paa");
    }
  }
  end() { this.box.remove(); this.all.clear(); }
}
