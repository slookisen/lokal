// Small decisions, apart from the pages so they can be tested.

/** One question at a time: a new one, or stop(), drops the one under way. `busy(true|false)`: whether one is under way. */
export function oneAtATime(busy) {
  let now = null;
  return {
    start() { now?.abort(); now = new AbortController(); busy(true); return now; },
    is: (mine) => now === mine,
    done(mine) { if (now === mine) { now = null; busy(false); } },
    stop() { now?.abort(); now = null; busy(false); },
  };
}

const STEADY = { mouse: 5, touch: 10 }; // pixels a hand may drift and still tap

/** Has the pointer gone so far from where it came down that the map is being dragged? A finger that trembles still taps. */
export const isDrag = (from, to, pointerType) => Math.hypot(to[0] - from[0], to[1] - from[1]) >= (STEADY[pointerType] ?? STEADY.touch);

/**
 * Runs once, when any part of the element is well inside the window. No share of the element is asked for: one that is
 * higher than the window (a phone held sideways, a page zoomed in) never shows more than a part of itself.
 */
export function whenInView(element, run) {
  new IntersectionObserver((seen, watcher) => {
    if (!seen.some((s) => s.isIntersecting)) return;
    watcher.disconnect();
    run();
  }, { rootMargin: "0px 0px -25% 0px" }).observe(element);
}

/** Makes a change that gives some part of the page another height, and what is being read stays where it is. Safari does not see to that itself. */
export function keepingPlace(change) {
  const read = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
  const before = read?.getBoundingClientRect().top;
  change();
  const moved = read?.isConnected ? read.getBoundingClientRect().top - before : 0;
  if (Math.abs(moved) > 1) scrollBy({ top: moved, behavior: "instant" });
}

/** Runs `run` once, now or as soon as a scroll or a change of the window makes `seen()` true. */
export function atFirstSight(seen, run) {
  const look = new AbortController();
  const first = () => { if (!look.signal.aborted && seen()) { look.abort(); run(); } };
  for (const what of ["scroll", "resize"]) addEventListener(what, first, { passive: true, signal: look.signal });
  first();
}
