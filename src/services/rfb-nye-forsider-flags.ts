/**
 * The two new pages of Rett fra Bonden (A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter), each behind its own
 * switch, off by default and read fresh on every call.
 *
 *  RFB_FORSIDE_V3_ENABLED          the front page for buyers, «/»
 *  RFB_FOR_PRODUSENTER_V2_ENABLED  the page for producers, «/for-produsenter»
 *  RFB_SIDEMAALING_ENABLED         the two pages tell, without saying who, whether the 3D picture was shown
 *                                  and how soon the page could be used (S5 part 3, routes/rfb-sidemaaling.ts)
 *  RFB_FORKLARINGSFILM_ENABLED     the short film on each of the two pages (S4); shows nothing by itself
 *  RFB_KARTKORT_ENABLED            the lights on the buyers' map open the producer's card, and the map can be opened
 *                                  over the whole window (A2A dev-request 2026-12-24-rfb-nye-undersider-kart-og-profiler,
 *                                  S1; routes/rfb-kartkort.ts); shows nothing without a page that draws the map
 *  RFB_PROFIL_V2_ENABLED           the producers' profiles in the same look, standing in the land around the farm (the
 *                                  same dev-request, S3; routes/rfb-profil-v2.ts)
 *  RFB_LISTER_V2_ENABLED           the pages with a list of producers in the same look, with the list's lights on the map
 *                                  beside it (the same dev-request, S4; routes/rfb-lister-v2.ts)
 *  RFB_SIDER_V2_ENABLED            the other pages in the same look: the pages one reads, the forms, /reise, the networks,
 *                                  /samtaler, /selger and the pages for what is not there (the same dev-request, S5;
 *                                  routes/rfb-sider-v2.ts, rfb-samtaler-v2.ts and rfb-selger-v2.ts)
 *  RFB_SMASIDER_V2_ENABLED         the small pages reached from an e-mail, /vilkar and «Under godkjenning» on a new profile, in the same look (A2A dev-request
 *                                  2026-12-26-rfb-gamle-sider-nytt-design, N2; routes/rfb-smasider-v2.ts)
 *  RFB_HANDEL_V2_ENABLED           the shopping list and the buyer's order page, in the same look (the same dev-request, N1;
 *                                  routes/rfb-handleliste-v2.ts, routes/rfb-ordreside-v2.ts)
 *  RFB_ENGELSK_V2_ENABLED          the English pages in the same look (the same dev-request, N4; routes/rfb-engelske-tekster.ts):
 *                                  each one when the switch of its Norwegian page is on too. Shows nothing by itself
 *
 * The first two may hold a share of the visitors (S5 part 2): «10», «50» or
 * «100» per cent. «1» and «true» are everybody, as for every other switch;
 * anything else is nobody. Who is in the share: rfb-andel.ts.
 *
 * These pages draw the same map of Norway. What the map needs (routes/rfb-kart.ts:
 * the points, the map search and the packed 3D files) answers only while at
 * least one of the pages is on; with both off it is 404, as if it did not exist.
 *
 * A request inside runNyeForsiderPreview() (middleware/rfb-forhandsvisning.ts:
 * a browser with the secret preview link) gets both pages, films and cards included,
 * while the switches are off for everybody else.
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
export const RFB_SIDEMAALING_FLAG = "RFB_SIDEMAALING_ENABLED";
export const RFB_FORKLARINGSFILM_FLAG = "RFB_FORKLARINGSFILM_ENABLED";
export const RFB_KARTKORT_FLAG = "RFB_KARTKORT_ENABLED";
export const RFB_PROFIL_V2_FLAG = "RFB_PROFIL_V2_ENABLED";
export const RFB_LISTER_V2_FLAG = "RFB_LISTER_V2_ENABLED";
export const RFB_SIDER_V2_FLAG = "RFB_SIDER_V2_ENABLED";
export const RFB_SMASIDER_V2_FLAG = "RFB_SMASIDER_V2_ENABLED";
export const RFB_HANDEL_V2_FLAG = "RFB_HANDEL_V2_ENABLED";
export const RFB_ENGELSK_V2_FLAG = "RFB_ENGELSK_V2_ENABLED";

function on(env: NodeJS.ProcessEnv, name: string): boolean {
  const v = (env[name] || "").trim().toLowerCase();
  return v === "1" || v === "true";
}

export type NewPageFlag = typeof RFB_FORSIDE_V3_FLAG | typeof RFB_FOR_PRODUSENTER_V2_FLAG;
export type Share = 0 | 10 | 50 | 100;

/** How many of a hundred visitors the page is open to. A value nobody has agreed on opens it to nobody. */
export function newPageShare(flag: NewPageFlag, env: NodeJS.ProcessEnv = process.env): Share {
  if (on(env, flag)) return 100;
  const v = (env[flag] || "").trim();
  return v === "10" ? 10 : v === "50" ? 50 : v === "100" ? 100 : 0;
}

/** The films on the two pages. The film's file is a 404 while this is off. */
export function isRfbForklaringsfilmEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, RFB_FORKLARINGSFILM_FLAG) || isNyeForsiderPreview();
}

/** The cards on the map and «Utforsk kartet». The card's route is a 404 while this is off. */
export function isRfbKartkortEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, RFB_KARTKORT_FLAG) || isNyeForsiderPreview();
}

/** The new profile page. Off, the profile is byte for byte the one from before. */
export function isRfbProfilV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, RFB_PROFIL_V2_FLAG) || isNyeForsiderPreview();
}

/** The new list pages: the search, places, sales channels. Off, they are byte for byte the ones from before. */
export function isRfbListerV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, RFB_LISTER_V2_FLAG) || isNyeForsiderPreview();
}

/** The rest of the pages in the new look: the ones one reads, forms, «Langs ruten», networks, conversations. Off, they are byte for byte the ones from before. */
export function isRfbSiderV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, RFB_SIDER_V2_FLAG) || isNyeForsiderPreview();
}

/** The small pages reached from an e-mail, and the terms. Off, they are byte for byte the ones from before. */
export function isRfbSmasiderV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, RFB_SMASIDER_V2_FLAG) || isNyeForsiderPreview();
}

/** The shopping list and the buyer's order page. Off, they are byte for byte the ones from before. */
export function isRfbHandelV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, RFB_HANDEL_V2_FLAG) || isNyeForsiderPreview();
}

/** The English pages. Off, they are byte for byte the ones from before, whatever the Norwegian ones look like. */
export function isRfbEngelskV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, RFB_ENGELSK_V2_FLAG) || isNyeForsiderPreview();
}

/** The new look on a page in this language, where `ready` says that it is on for the Norwegian one. Swedish keeps the look it has. */
export function inNewLook(lang: string | undefined, ready: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  return ready && (lang === "no" || (lang === "en" && isRfbEngelskV2Enabled(env)));
}

/** The map's routes and files: on while a page that draws the map is on for anybody. */
export function isRfbKartEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return newPageShare(RFB_FORSIDE_V3_FLAG, env) > 0 || newPageShare(RFB_FOR_PRODUSENTER_V2_FLAG, env) > 0 || isRfbProfilV2Enabled(env) || isRfbListerV2Enabled(env) || isRfbSiderV2Enabled(env) || isRfbSmasiderV2Enabled(env) || isRfbHandelV2Enabled(env);
}

/** The pages' own report. Not in the preview: those visits are ours. */
export function isRfbSidemaalingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, RFB_SIDEMAALING_FLAG) && !isNyeForsiderPreview();
}
