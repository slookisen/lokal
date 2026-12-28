/**
 * The profile of a producer of drinks in the look of «Bank på» (A2A dev-request
 * 2026-12-25-opplevagent-bank-paa-forside-produsentside-og-besoksside, S3).
 * Behind OPPLEVAGENT_PROFIL_V2_ENABLED, Norwegian only.
 *
 * It says what today's page says: routes/experiences-seo.ts has read the
 * producer, decided what may be shown (hidden e-mail, contact form, review,
 * pause, map precision) and hands over the finished pieces. Nothing is looked
 * up here, and nothing is said about the place that is not on it today.
 *
 * What is different on purpose, by the owner's rules for a catalogue that names
 * makers of alcohol: the list of products is not shown, only a link to the
 * producer's own site; «smaking» is not used about a visit; and the picture is a door with the name on the
 * beam over it and a road between trees behind it, marked as made on a computer, never equipment next to a real
 * name.
 *
 * The request form posts to /kategori/gardssalg/book/<slug> as today's form
 * does. With a script it is sent to /api/opplevelser/book instead, so the guest
 * stays on the page; both end in the same request with the same rules.
 */
import { GUEST_TOKEN_PARAM } from "../services/gardssalg-attendance-guard";
import { isOpplevagentForsideV3Enabled } from "../services/opplevagent-bankpaa-flags";
import { isGamleSiderVidereEnabled } from "../services/opplevagent-gamle-sider";
import {
  bilde, bunn, eierPath, esc, ettBilde, fil, fillHtml, harKlipp, hodeFiler, skript, topp,
} from "./opplevagent-bankpaa-grunn";
import { PROFIL as T, PROFIL_SKRIPT } from "./opplevagent-bankpaa-tekster";

export interface ProfilDeler {
  slug: string;
  id: string;
  navn: string;
  sted: string;
  /** The page of this kind of drink, for the breadcrumb; null when there is none. */
  typeSide: { navn: string; href: string } | null;
  /** «Bryggeri»; "" when the kind is not known. */
  type: string;
  /** Finished HTML from today's page. */
  tall: string;
  omTittel: string;
  om: string;
  besokTittel: string;
  besok: string;
  praktiskTittel: string;
  fakta: ReadonlyArray<readonly [string, string]>;
  /** Counts clicks on phone, e-mail and website, as today. */
  klikkskript: string;
  kontaktTittel: string;
  kontakt: string;
  stedTittel: string;
  kart: string;
  eier: string;
  lenkTilOss: string;
  slutt: string;
  /** The producer's own site through today's counting link; null when there is none. */
  nettside: string | null;
  harProdukter: boolean;
  /** Can a guest send a request now, and if not: has the owner paused? */
  tar: boolean;
  pause: boolean;
  harEier: boolean;
  bookHref: string;
  forsteTid: string;
}

/**
 * The door with the name on the beam goes up when the profile opens. Set before the first picture is
 * drawn, so that the open door is not seen first; not for those who have just opened a door on the
 * front page, want no motion, save data or have a slow line. The closed door is asked for at once, or
 * the scene would be dark until the styles have come. Whatever happens, the door stands open after four seconds.
 */
const lukket = (): string => `<script>try{(function(c){if(matchMedia("(prefers-reduced-motion:reduce)").matches||c.saveData||/2g/.test(c.effectiveType||"")||sessionStorage.getItem("bp-dor"))return;var r=document.documentElement.classList,l=document.createElement("link");l.rel="preload";l.as="image";l.type="image/avif";l.fetchPriority="high";l.href=matchMedia("(min-aspect-ratio:4/5)").matches?"${fil("bilder/navnedor-lukket-b.avif")}":"${fil("bilder/navnedor-lukket-h.avif")}";document.head.append(l);r.add("lukket");setTimeout(function(){r.remove("lukket")},4000)})(navigator.connection||{})}catch(e){}</script>`;

export const profilHode = (): string => `${harKlipp("navnedor-b") && harKlipp("navnedor-h") ? lukket() : ""}${hodeFiler("profil", "navnedor")}`;

function skjema(p: ProfilDeler): string {
  const optional = ` <i>${esc(T.valgfritt)}</i>`;
  const field = (id: string, label: string, input: string, wide = true) => `<div${wide ? ' class="hel"' : ""}><label for="${id}">${label}</label>${input}</div>`;
  return `<form id="skjema" method="post" action="${esc(p.bookHref)}">
<h2>${esc(T.sporBesok)}</h2><p class="inn">${fillHtml(T.svarer, { navn: esc(p.navn) })}</p>
<input type="hidden" name="provider_id" value="${esc(p.id)}"><input type="hidden" name="lang" value="nb"><div class="felt">
${field("slot_at", esc(T.datoTid), `<input id="slot_at" name="slot_at" type="datetime-local" value="${esc(p.forsteTid)}" autocomplete="off" required>`)}
${field("party_size", esc(T.antall), `<input id="party_size" name="party_size" type="number" min="1" max="50" value="2" inputmode="numeric" autocomplete="off" required>`)}
${field("guest_name", esc(T.navn), `<input id="guest_name" name="guest_name" type="text" maxlength="200" autocomplete="name" required>`)}
${field("guest_email", esc(T.epost), `<input id="guest_email" name="guest_email" type="email" autocomplete="email" inputmode="email" required>`)}
${field("guest_phone", esc(T.telefon) + optional, `<input id="guest_phone" name="guest_phone" type="tel" maxlength="30" autocomplete="tel" inputmode="tel">`)}
${field("notes", esc(T.kommentar) + optional, `<textarea id="notes" name="notes" maxlength="500" rows="3" autocomplete="off"></textarea>`)}
</div><button class="knapp">${esc(T.send)}</button><p class="feil" id="svar" role="status" aria-live="polite"></p>
<p class="liten">${esc(T.ikkeAvtalt)}</p><p class="liten">${fillHtml(T.utenSkript, { denne: `<a href="${esc(p.bookHref)}">${esc(T.denneSiden)}</a>` })}</p></form>`;
}

export function profilKropp(p: ProfilDeler): string {
  const status = p.tar ? T.tarImot : p.pause ? T.pause : T.tarIkke;
  const under = [p.type, p.sted].filter(Boolean).map(esc).join(" · ");
  const claim = p.harEier ? "" : ` ${esc(T.erDetteDin)} <a href="${eierPath(p.slug)}">${esc(T.taOverBesok)}</a>.`;
  const products = p.nettside && p.harProdukter
    ? `<p class="produkter">${fillHtml(T.produkter, { nettsiden: `<a href="${p.nettside}" target="_blank" rel="noopener nofollow">${fillHtml(T.nettsiden, { navn: esc(p.navn) })}</a>` })}</p>` : "";
  return `<a class="hopp" href="#om">${esc(T.hopp)}</a>
<div class="alt">${topp("profil")}<main id="main">
<section class="sted eget"><div class="scene"><div class="lerret">${bilde("navnedor", T.altBjelke, 'fetchpriority="high" width="1920" height="1080"')}<video muted playsinline preload="none" tabindex="-1" aria-hidden="true"></video><output class="skilt" aria-hidden="true" id="skilt"><span>${esc(p.navn)}</span></output></div></div>
<div class="ord"><div class="ramme"><h1>${esc(p.navn)}</h1>${under ? `<p class="under">${under}</p>` : ""}<p class="stat${p.tar ? " tar" : ""}">${esc(status)}</p><div class="rad"><a class="knapp" href="#bank">${esc(p.tar ? T.sporBesok : T.taKontakt)}</a></div><p class="bilde">${esc(T.bilde)}</p></div></div></section>
<section class="lys kropp" id="om"><div class="ramme"><div class="tekst">
<nav class="breadcrumb" aria-label="${esc(T.brodsmuler)}"><a href="/">${esc(T.forsiden)}</a> · <a href="${isGamleSiderVidereEnabled() && isOpplevagentForsideV3Enabled() ? "/#dorer" : "/kategori/gardssalg"}">${esc(T.gardssalg)}</a> · ${p.typeSide ? `<a href="${esc(p.typeSide.href)}">${esc(p.typeSide.navn)}</a> · ` : ""}${esc(p.navn)}</nav>
<h2>${p.omTittel}</h2><div class="om">${p.om}${products}</div>
<h2>${p.besokTittel}</h2><div class="om">${p.besok}</div>
${p.fakta.length ? `<h2>${p.praktiskTittel}</h2><dl class="fakta">${p.fakta.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join("")}</dl>` : ""}${p.klikkskript}
<div class="gml">${p.tall}</div></div>
<div class="side"><div class="bank" id="bank" data-t="skjema">${p.tar ? `<div class="dor" aria-hidden="true">${ettBilde("bryter-av", "")}</div>
${skjema(p)}` : `<div class="kontakt-na"><h2>${p.kontaktTittel}</h2><p class="inn">${esc(status)}${claim}</p>${p.kontakt}</div>`}
<a id="reserve-owner-cta" class="knapp eierknapp" hidden></a></div></div>
<div class="rest"><div class="gml kart"><h2>${p.stedTittel}</h2>${p.kart}</div>
<div class="gml to">${p.eier}${p.lenkTilOss}</div></div></div>
<div class="ramme"><p class="smaa juridisk">${esc(T.juridisk)}</p></div>${p.slutt}</section>
</main></div>${bunn()}
${skript("profil", { ord: PROFIL_SKRIPT, bekreft: `${p.bookHref}/confirm/`, nokkel: GUEST_TOKEN_PARAM })}`;
}
