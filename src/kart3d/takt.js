// Keeps the picture moving on a slow machine: lowers the resolution while that helps, never below `floor`, and
// tells the page when even that is too slow, so it can go back to its still picture.
//
// A browser may also hold a page back by itself, for example to one frame a second behind another window. That is not
// the machine's fault, so before giving up over long gaps four frames are left undrawn: if the gaps stay as long with
// nothing to draw, the browser is holding back, and the map waits for it. It takes two such answers to give up: the
// browser may let go of the page in the middle of one. Four, because the graphics card has a queue: the first gaps
// with nothing drawn can still hold the end of an older drawing.
const WINDOW_FRAMES = 45;
const WINDOW_SECONDS = 1.5;
const LONG_FRAME = 0.25;
const LONG_FRAMES = 4;
const UNDRAWN_FRAMES = 4;
const PROOFS = 2;
const TOO_SLOW_SECONDS = 0.055;
const DROPPING_SECONDS = 0.024;
const SMOOTH_SECONDS = 0.0175;

export class Pace {
  /** `max` and `floor`: canvas pixels per CSS pixel. `apply(ratio)` sets it; `onSlow()` is called once at most. */
  constructor({ max, floor, apply, onSlow }) {
    Object.assign(this, { max, floor: Math.min(floor, max), apply, onSlow });
    this.ratio = max;
    this.ceiling = max;
    this.trial = null;
    this.held = false;
    this.slowWindows = this.smoothWindows = this.longFrames = this.undrawn = this.proofs = 0;
    this.sum = this.frames = 0;
    apply(max);
  }

  /** Call once per frame with the seconds since the one before. False: draw nothing this time. */
  frame(seconds) {
    if (this.stopped) return false;
    if (this.undrawn) {
      if (--this.undrawn) return false; // the gap behind this one had a drawing in it
      this.longFrames = 0;
      if (seconds > LONG_FRAME) this.proofs = 0;
      else if (++this.proofs >= PROOFS) this.#slow();
      return !this.stopped;
    }
    if (seconds > LONG_FRAME) {
      // One long gap is a hidden tab or a busy page. Several in a row: this machine, or a browser holding back.
      this.sum = this.frames = 0;
      if (++this.longFrames < LONG_FRAMES) return true;
      this.undrawn = UNDRAWN_FRAMES;
      return false;
    }
    this.longFrames = 0;
    this.#count(seconds);
    return !this.stopped;
  }

  #count(seconds) {
    this.sum += seconds;
    this.frames++;
    if (this.frames < WINDOW_FRAMES && (this.sum < WINDOW_SECONDS || this.frames < 6)) return;
    const mean = this.sum / this.frames;
    this.sum = this.frames = 0;
    this.#judge(mean);
  }

  #judge(mean) {
    this.proofs = 0;
    if (this.trial) {
      const helped = mean < this.trial.mean * 0.92;
      // No faster with fewer pixels: the browser holds the rate (power saving gives 30 frames a second) or the
      // processor is the limit. Give the pixels back and leave the resolution alone.
      if (!helped) { this.#set(this.trial.ratio); this.held = true; } else this.ceiling = this.trial.ratio * 0.97;
      this.trial = null;
    }
    this.slowWindows = mean > TOO_SLOW_SECONDS ? this.slowWindows + 1 : 0;
    if (this.slowWindows >= 2 && (this.held || this.ratio <= this.floor)) return this.#slow();
    this.smoothWindows = mean < SMOOTH_SECONDS ? this.smoothWindows + 1 : 0;
    if (mean > DROPPING_SECONDS && !this.held && this.ratio > this.floor) {
      this.trial = { ratio: this.ratio, mean };
      this.#set(Math.max(this.floor, this.ratio * 0.84));
    } else if (this.smoothWindows >= 4 && this.ratio < this.ceiling) {
      this.smoothWindows = 0;
      this.#set(Math.min(this.ceiling, this.ratio * 1.08));
    }
  }

  #set(ratio) { this.ratio = ratio; this.apply(ratio); }

  #slow() { this.stopped = true; this.onSlow?.(); }
}
