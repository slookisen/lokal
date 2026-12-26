/**
 * Finn-tannlege's new look (A2A dev-request
 * 2026-12-25-finn-tannlege-porselen-ny-nettside), behind three switches, all
 * off by default and read fresh on every call.
 *
 *  DENTAL_DESIGN_V2_ENABLED        every page of finn-tannlege.com in the new look: front page with the porcelain
 *                                  map, search, lists, clinic profile and the pages one reads (routes/dental-v2*.ts)
 *  DENTAL_FOR_KLINIKKER_ENABLED    the page for clinics, «/for-klinikker», and the links to it, once the first is on
 *                                  too (it is drawn in the new look); a 404 while off
 *  DENTAL_GATEKART_ENABLED         the street map that opens from the porcelain map (A2A dev-request
 *                                  2026-12-26-finn-tannlege-gatekart), once the first is on too: its button, its address
 *                                  (/api/kart/tannlege/utvalg) and its line on /personvern. Its pictures come from
 *                                  Kartverket, straight to the visitor's browser, and only when somebody opens it
 *
 * Off, every page is byte for byte the one from before. The map's addresses
 * (routes/dental-kart.ts) answer only while the first is on.
 *
 * A request inside runDentalPreview() (middleware/dental-forhandsvisning.ts: a
 * browser with the secret preview link) gets all three, while the switches are off
 * for everybody else.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export const DENTAL_DESIGN_V2_FLAG = "DENTAL_DESIGN_V2_ENABLED";
export const DENTAL_FOR_KLINIKKER_FLAG = "DENTAL_FOR_KLINIKKER_ENABLED";
export const DENTAL_GATEKART_FLAG = "DENTAL_GATEKART_ENABLED";
export const DENTAL_PREVIEW_COOKIE = "ft_forhandsvisning";

const previewStore = new AsyncLocalStorage<true>();

export function runDentalPreview<T>(fn: () => T): T {
  return previewStore.run(true, fn);
}

export function isDentalPreview(): boolean {
  return previewStore.getStore() === true;
}

function on(env: NodeJS.ProcessEnv, name: string): boolean {
  const v = (env[name] || "").trim().toLowerCase();
  return v === "1" || v === "true";
}

export function isDentalDesignV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, DENTAL_DESIGN_V2_FLAG) || isDentalPreview();
}

export function isDentalForKlinikkerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (on(env, DENTAL_FOR_KLINIKKER_FLAG) && on(env, DENTAL_DESIGN_V2_FLAG)) || isDentalPreview();
}

export function isDentalGatekartEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (on(env, DENTAL_GATEKART_FLAG) && on(env, DENTAL_DESIGN_V2_FLAG)) || isDentalPreview();
}

/** The map's addresses and the packed files: on while a page that uses them is. */
export function isDentalKartEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isDentalDesignV2Enabled(env);
}
