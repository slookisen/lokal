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
 */

export const RFB_FORSIDE_V3_FLAG = "RFB_FORSIDE_V3_ENABLED";
export const RFB_FOR_PRODUSENTER_V2_FLAG = "RFB_FOR_PRODUSENTER_V2_ENABLED";

function on(env: NodeJS.ProcessEnv, name: string): boolean {
  const v = (env[name] || "").trim().toLowerCase();
  return v === "1" || v === "true";
}

export function isRfbForsideV3Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, RFB_FORSIDE_V3_FLAG);
}

export function isRfbForProdusenterV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, RFB_FOR_PRODUSENTER_V2_FLAG);
}

/** The map's routes and files: on while a page that draws the map is on. */
export function isRfbKartEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isRfbForsideV3Enabled(env) || isRfbForProdusenterV2Enabled(env);
}
