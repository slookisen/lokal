/**
 * «Bank på»: the new pages of Opplevagent (A2A dev-request 2026-12-25-
 * opplevagent-bank-paa-forside-produsentside-og-besoksside), each behind its
 * own switch, off by default and read fresh on every call.
 *
 *  OPPLEVAGENT_FORSIDE_V3_ENABLED        the front page, «/» (Norwegian only)
 *  OPPLEVAGENT_FOR_PRODUSENTER_ENABLED   the page for those who make drinks, «/for-produsenter», with the invented place
 *                                        on «/for-produsenter/eksempel»; both are 404 while it is off
 *  OPPLEVAGENT_PROFIL_V2_ENABLED         the profile of a producer of drinks in the same look (Norwegian only)
 *  OPPLEVAGENT_HANDVERKSFILM_ENABLED     the three films about the craft; shows nothing by itself, and a film's file is
 *                                        a 404 while it is off
 *
 *  OPPLEVAGENT_ENKLE_SIDER_V2_ENABLED    the small pages around a visit, «Ta over profilen», the search for one's own business
 *                                        and the 404 page (routes/opplevagent-enkle-sider.ts)
 *  OPPLEVAGENT_LESESIDER_V2_ENABLED      the pages people read: contact, privacy, terms, the guides (routes/opplevagent-lesesider.ts)
 *  OPPLEVAGENT_GAA_UT_ENABLED            «Gå ut»: the entrance and the lists of the other experiences (routes/opplevagent-gaa-ut.ts)
 *  OPPLEVAGENT_OPPLEVELSE_V2_ENABLED     the page of one of those experiences, and of one provider (routes/opplevagent-opplevelse.ts)
 *  OPPLEVAGENT_TYPESIDER_V2_ENABLED     the page of one kind of producer, «/kategori/gardssalg/bryggeri» (routes/opplevagent-typeside.ts)
 *
 * A request inside runBankpaaPreview() (middleware/opplevagent-forhandsvisning.ts:
 * a browser with the secret preview link) gets all of it while the switches are
 * off for everybody else.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export const OPPLEVAGENT_FORSIDE_V3_FLAG = "OPPLEVAGENT_FORSIDE_V3_ENABLED";
export const OPPLEVAGENT_FOR_PRODUSENTER_FLAG = "OPPLEVAGENT_FOR_PRODUSENTER_ENABLED";
export const OPPLEVAGENT_PROFIL_V2_FLAG = "OPPLEVAGENT_PROFIL_V2_ENABLED";
export const OPPLEVAGENT_HANDVERKSFILM_FLAG = "OPPLEVAGENT_HANDVERKSFILM_ENABLED";
export const OPPLEVAGENT_ENKLE_SIDER_V2_FLAG = "OPPLEVAGENT_ENKLE_SIDER_V2_ENABLED";
export const OPPLEVAGENT_LESESIDER_V2_FLAG = "OPPLEVAGENT_LESESIDER_V2_ENABLED";
export const OPPLEVAGENT_GAA_UT_FLAG = "OPPLEVAGENT_GAA_UT_ENABLED";
export const OPPLEVAGENT_OPPLEVELSE_V2_FLAG = "OPPLEVAGENT_OPPLEVELSE_V2_ENABLED";
export const OPPLEVAGENT_TYPESIDER_V2_FLAG = "OPPLEVAGENT_TYPESIDER_V2_ENABLED";
export const BANKPAA_FLAGS = [
  OPPLEVAGENT_FORSIDE_V3_FLAG, OPPLEVAGENT_FOR_PRODUSENTER_FLAG, OPPLEVAGENT_PROFIL_V2_FLAG, OPPLEVAGENT_HANDVERKSFILM_FLAG, OPPLEVAGENT_LESESIDER_V2_FLAG,
  OPPLEVAGENT_ENKLE_SIDER_V2_FLAG, OPPLEVAGENT_GAA_UT_FLAG, OPPLEVAGENT_OPPLEVELSE_V2_FLAG,
  OPPLEVAGENT_TYPESIDER_V2_FLAG,
] as const;

const previewStore = new AsyncLocalStorage<true>();

export function runBankpaaPreview<T>(fn: () => T): T {
  return previewStore.run(true, fn);
}

export function isBankpaaPreview(): boolean {
  return previewStore.getStore() === true;
}

function on(env: NodeJS.ProcessEnv, name: string): boolean {
  const v = (env[name] || "").trim().toLowerCase();
  return v === "1" || v === "true" || isBankpaaPreview();
}

export function isOpplevagentForsideV3Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, OPPLEVAGENT_FORSIDE_V3_FLAG);
}

export function isOpplevagentForProdusenterEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, OPPLEVAGENT_FOR_PRODUSENTER_FLAG);
}

export function isOpplevagentProfilV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, OPPLEVAGENT_PROFIL_V2_FLAG);
}

export function isOpplevagentEnkleSiderV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, OPPLEVAGENT_ENKLE_SIDER_V2_FLAG);
}

export function isOpplevagentLesesiderV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, OPPLEVAGENT_LESESIDER_V2_FLAG);
}

export function isOpplevagentGaaUtEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, OPPLEVAGENT_GAA_UT_FLAG);
}

export function isOpplevagentOpplevelseV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, OPPLEVAGENT_OPPLEVELSE_V2_FLAG);
}

export function isOpplevagentTypesiderV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, OPPLEVAGENT_TYPESIDER_V2_FLAG);
}

/** The three films about the craft, on the pages that are on. */
export function isOpplevagentHandverksfilmEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, OPPLEVAGENT_HANDVERKSFILM_FLAG);
}

/** The pictures, clips, scripts and styles answer only while a page that uses them is on. */
export function isAnyBankpaaPageEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (isOpplevagentLesesiderV2Enabled(env)) return true;
  return isOpplevagentForsideV3Enabled(env) || isOpplevagentForProdusenterEnabled(env) || isOpplevagentProfilV2Enabled(env)
    || isOpplevagentEnkleSiderV2Enabled(env) || isOpplevagentGaaUtEnabled(env) || isOpplevagentOpplevelseV2Enabled(env)
    || isOpplevagentTypesiderV2Enabled(env);
}
