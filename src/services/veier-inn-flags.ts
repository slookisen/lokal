/**
 * «Produsentløftet» P4 (A2A dev-request 2026-12-15-produsentloftet-p4-sjekk-
 * og-lavere-terskel-inn): the three switches. All are off unless the
 * environment says "1" or "true"; each is read fresh on every call.
 *
 *  RFB_AI_SJEKK_ENABLED                  the check on /selger («Se hva AI-assistenter får vite om gården din»)
 *  RFB_PROFILE_REQUESTS_ENABLED          «Vi lager profilen for deg» and «Tips oss om en produsent» on Rett fra Bonden
 *  OPPLEVAGENT_PROFILE_REQUESTS_ENABLED  the same two forms on Opplevagent, and «Registrer bedriften» shown on
 *                                        «For tilbydere» (the latter only while GARDSSALG_SELF_REGISTER_ENABLED is on too)
 */
export const RFB_AI_SJEKK_FLAG = "RFB_AI_SJEKK_ENABLED";
export const RFB_PROFILE_REQUESTS_FLAG = "RFB_PROFILE_REQUESTS_ENABLED";
export const OPPLEVAGENT_PROFILE_REQUESTS_FLAG = "OPPLEVAGENT_PROFILE_REQUESTS_ENABLED";

function on(env: NodeJS.ProcessEnv, name: string): boolean {
  const v = (env[name] || "").trim().toLowerCase();
  return v === "1" || v === "true";
}

export function isRfbAiSjekkEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, RFB_AI_SJEKK_FLAG);
}

export function isRfbProfileRequestsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, RFB_PROFILE_REQUESTS_FLAG);
}

export function isOpplevagentProfileRequestsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, OPPLEVAGENT_PROFILE_REQUESTS_FLAG);
}
