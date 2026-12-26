// When to draw: while the canvas is on the screen in a tab that is shown, and while something in it moves.

/** Moves `from` towards `to`, halfway in `half` seconds, whatever the frame rate. */
export const toward = (from, to, seconds, half) => to + (from - to) * 2 ** (-seconds / half);

const SETTLE_SECONDS = 2.5;

/**
 * draw(seconds, elapsed): `elapsed` since the last frame, `seconds` the same but at most `longest`, for what moves.
 * With `paused` the picture stands still: it is drawn only for a while after touch(), a scroll or a new size.
 * With `asleep` it is not drawn at all: another picture lies on top of it.
 */
export function openLoop(canvas, { draw, resize, longest = 0.05 }) {
  let frame = 0;
  let last = 0;
  let settle = SETTLE_SECONDS;
  let paused = false;
  let asleep = false;
  let visible = true;
  let stopped = false;
  let pointer = [0, 0];
  let lean = [0, 0];

  const run = (now) => {
    frame = 0;
    if (stopped || asleep || !visible || document.hidden) return;
    const elapsed = last ? (now - last) / 1000 : 1 / 60;
    last = now;
    const seconds = Math.min(elapsed, longest);
    settle -= seconds;
    lean = lean.map((x, i) => toward(x, paused ? 0 : pointer[i], seconds, 0.35));
    draw(seconds, elapsed);
    if (!paused || settle > 0) wake();
    else last = 0;
  };
  const wake = () => { if (!frame && !stopped && !asleep && visible && !document.hidden) frame = requestAnimationFrame(run); };
  const touch = () => { settle = SETTLE_SECONDS; if (!frame) last = 0; wake(); };
  const onShow = () => { last = 0; touch(); };
  const onMove = (e) => { if (e.pointerType === "mouse") pointer = [(e.clientX / innerWidth) * 2 - 1, (e.clientY / innerHeight) * 2 - 1]; };
  const watcher = new IntersectionObserver((seen) => { visible = seen[seen.length - 1].isIntersecting; if (visible) onShow(); });
  const size = new ResizeObserver(() => { if (!stopped) { resize(); touch(); } });

  return {
    /** Something changed: draw, also while the motion is stopped, until it has come to rest. */
    touch,
    /** Draws the first picture at once. */
    start() {
      watcher.observe(canvas);
      size.observe(canvas);
      addEventListener("scroll", touch, { passive: true });
      addEventListener("pointermove", onMove, { passive: true });
      document.addEventListener("visibilitychange", onShow);
      run(performance.now());
    },
    stop() {
      stopped = true;
      cancelAnimationFrame(frame);
      watcher.disconnect();
      size.disconnect();
      removeEventListener("scroll", touch);
      removeEventListener("pointermove", onMove);
      document.removeEventListener("visibilitychange", onShow);
    },
    /** Where the mouse is, -1 to 1 from the middle, softened. */
    get lean() { return lean; },
    get paused() { return paused; },
    set paused(value) { paused = value; touch(); },
    set asleep(value) { if (asleep === value) return; asleep = value; if (!asleep) onShow(); },
  };
}
