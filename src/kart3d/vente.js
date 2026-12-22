// Two small waits, apart from the pages so they can be tested.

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
