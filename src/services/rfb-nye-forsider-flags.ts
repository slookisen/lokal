/**
 * The two new pages of Rett fra Bonden (A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter), each behind its own
 * switch, off unless the environment says "1" or "true"; read fresh on every
 * call.
 *
 *  RFB_FORSIDE_V3_ENABLED          the front page for buyers, «/» (Norwegian only)
 *  RFB_FOR_PRODUSENTER_V2_ENABLED  the page for producers, «/for-produsenter»
 *
 * Both pages draw the same map of Norway. What the map needs (routes/rfb-kart.ts:
 * the points, the map search and the packed 3D files) answers only while at
 * least one of the pages is on; with both off it is 404, as if it did not exist.
 *
 * A request inside runNyeForsiderPreview() (middleware/rfb-forhandsvisning.ts:
 * a browser with the secret preview link) gets both pages while the switches
 * are off for everybody else.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export const RFB_PREVIEW_PATH = "/forhandsvisning";
export const RFB_PREVIEW_COOKIE = "rfb_forhandsvisning";

/** Any address that may hold the preview's key, however it is written and on whatever site: it must not be stored anywhere. */
export function isPreviewPath(path: string): boolean {
  return /forh(?:a|å|%c3%a5)ndsvisning/i.test(path);
}

const previewStore = new AsyncLocalStorage<true>();

export function runNyeForsiderPreview<T>(fn: () => T): T {
  return previewStore.run(true, fn);
}

export function isNyeForsiderPreview(): boolean {
  return previewStore.getStore() === true;
}

export const RFB_FORSIDE_V3_FLAG = "RFB_FORSIDE_V3_ENABLED";
export const RFB_FOR_PRODUSENTER_V2_FLAG = "RFB_FOR_PRODUSENTER_V2_ENABLED";

function on(env: NodeJS.ProcessEnv, name: string): boolean {
  const v = (env[name] || "").trim().toLowerCase();
  return v === "1" || v === "true";
}

export function isRfbForsideV3Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, RFB_FORSIDE_V3_FLAG) || isNyeForsiderPreview();
}

export function isRfbForProdusenterV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, RFB_FOR_PRODUSENTER_V2_FLAG) || isNyeForsiderPreview();
}

/** The map's routes and files: on while a page that draws the map is on. */
export function isRfbKartEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isRfbForsideV3Enabled(env) || isRfbForProdusenterV2Enabled(env);
}
