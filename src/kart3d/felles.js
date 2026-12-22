// What the scripts of the two new pages share: who gets the 3D picture, when it starts, and the visitor's own stop.
export const calm = matchMedia("(prefers-reduced-motion: reduce)");
export const narrow = matchMedia("(max-width: 899px)"); // the size for phones

/** A machine and a connection fit for 3D. Everybody else keeps the still picture, and downloads none of it. */
export function fit() {
  const link = navigator.connection;
  if (calm.matches || link?.saveData || /2g/.test(link?.effectiveType ?? "")) return false;
  if ((navigator.deviceMemory ?? 8) < 2 || (navigator.hardwareConcurrency ?? 8) < 3) return false;
  const gl = document.createElement("canvas").getContext("webgl2", { failIfMajorPerformanceCaveat: true });
  gl?.getExtension("WEBGL_lose_context")?.loseContext();
  return !!gl;
}

/**
 * Runs `load` once the page is ready to use. The first second belongs to the page: asked at once, a browser still busy
 * with the page's first picture makes everything wait a quarter of a second for the graphics card; a second later it
 * answers in a few milliseconds.
 */
export function later(load) {
  const idle = () => (window.requestIdleCallback ? requestIdleCallback(load, { timeout: 1500 }) : load());
  const soon = () => setTimeout(idle, 1000);
  if (document.readyState === "complete") soon(); else addEventListener("load", soon, { once: true });
}

const PAUSE_KEY = "rfb-bevegelse";
/** Has the visitor stopped the motion before, on either page? */
export const storedPause = () => { try { return localStorage.getItem(PAUSE_KEY) === "av"; } catch { return false; } };
export const storePause = (paused) => { try { localStorage.setItem(PAUSE_KEY, paused ? "av" : "paa"); } catch { /* private window */ } };
