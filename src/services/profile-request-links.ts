/**
 * «Produsentløftet» P4 (A2A dev-request 2026-12-15-produsentloftet-p4-sjekk-
 * og-lavere-terskel-inn): the links INTO the two forms, as the small pieces
 * of HTML the page files put in place. Each returns "" while its switch is
 * off, so every page is byte-identical to before then.
 */
import { isOpplevagentProfileRequestsEnabled, isRfbProfileRequestsEnabled } from "./veier-inn-flags";
import { LAG_PROFIL_LINK_LABEL, OA_REGISTER_LINK_LABEL, PROFILE_REQUEST_PATHS, tipsLinkLabel, tipsLinkLead, type RequestLang } from "./profile-request-texts";

function esc(s: unknown): string {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function rfbTipsHref(lang: RequestLang, q?: string): string {
  const base = (lang === "en" ? "/en" : "") + PROFILE_REQUEST_PATHS.rfb.tips;
  const name = (q || "").trim().slice(0, 120);
  return name ? `${base}?navn=${encodeURIComponent(name)}` : base;
}

/** Rett fra Bonden's footer, «For produsenter» column: one more link. */
export function rfbFooterTipsLinkHtml(lang: RequestLang, env: NodeJS.ProcessEnv = process.env): string {
  if (!isRfbProfileRequestsEnabled(env)) return "";
  return `<a href="${rfbTipsHref(lang)}" data-veier-inn="tips">${esc(tipsLinkLabel("rfb", lang))}</a>`;
}

/** Rett fra Bonden's search without hits: «Savner du en produsent? Tips oss om en produsent». `q` fills the form's name field. */
export function rfbSearchTipsHtml(lang: RequestLang, q?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!isRfbProfileRequestsEnabled(env)) return "";
  return `<p style="margin-top:8px;" data-veier-inn="tips">${esc(tipsLinkLead("rfb", lang))} <a href="${esc(rfbTipsHref(lang, q))}">${esc(tipsLinkLabel("rfb", lang))}</a></p>`;
}

/**
 * Opplevagent «For tilbydere» and its search without hits: the ways in for a
 * provider that is not listed. «Registrer bedriften» only while the
 * registration form exists (`selfRegister`: GARDSSALG_SELF_REGISTER_ENABLED
 * and its path, passed by the page).
 */
export function opplevagentEntryLinksHtml(o: { selfRegisterPath: string | null; q?: string }, env: NodeJS.ProcessEnv = process.env): string {
  if (!isOpplevagentProfileRequestsEnabled(env)) return "";
  const name = (o.q || "").trim().slice(0, 120);
  const qs = name ? `?navn=${encodeURIComponent(name)}` : "";
  const links = [
    o.selfRegisterPath ? `<a href="${esc(o.selfRegisterPath + qs)}">${esc(OA_REGISTER_LINK_LABEL)}</a>` : "",
    `<a href="${esc(PROFILE_REQUEST_PATHS.opplevagent.lag_profil + qs)}">${esc(LAG_PROFIL_LINK_LABEL)}</a>`,
    `<a href="${esc(PROFILE_REQUEST_PATHS.opplevagent.tips + qs)}">${esc(tipsLinkLabel("opplevagent"))}</a>`,
  ].filter(Boolean);
  return `<p class="ft-veier-inn" data-veier-inn="1"><strong>Står du ikke oppført?</strong> ${links.join(" · ")}</p>`;
}
