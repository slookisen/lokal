/**
 * «/for-klinikker» (A2A dev-request
 * 2026-12-25-finn-tannlege-porselen-ny-nettside): a clinic writes its name and
 * sees itself in a dental mirror, exactly as a patient sees its card, with
 * what the profile lacks beside it and the way to put it right. Off until
 * DENTAL_FOR_KLINIKKER_ENABLED (services/dental-design-flags.ts): next(), a 404.
 *
 * Read-only: the page stores nothing and sends nothing. There is no login and
 * no owner's claim on finn-tannlege.com, so the way to correct a profile is
 * the one the site has, an e-mail from the clinic's own post program.
 *
 *  ?klinikk=<name>   the public clinics the store's own search finds
 *  ?id=<id>          one of them in the mirror
 */
import type { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { generalLimiter } from "../middleware/security";
import { isDentalForKlinikkerEnabled } from "../services/dental-design-flags";
import { porselenUrl } from "../services/dental-porselen-filer";
import type { DentalAgentRow } from "../services/dental-store";
import { capFreeText } from "../utils/free-text";
import { DENTAL_FOR_KLINIKKER_FINN_PATH, DENTAL_FOR_KLINIKKER_PATH, dentalV2Card, dentalV2Script, esc, tall, type CardParts } from "./dental-v2";
import { DENTAL_V2_TEKST } from "./dental-v2-tekster";

export const KLINIKKER_TEKST = {
  tittel: "Se klinikken slik pasientene ser den",
  ingress: "Skriv navnet på klinikken. Speilet viser kortet ditt i oversikten, og hva som mangler på profilen.",
  felt: "Navnet på klinikken",
  knapp: "Se i speilet",
  velg: "Hvilken er din?",
  ingen: "Vi fant ingen klinikk med det navnet.",
  ingenHjelp: "Prøv navnet slik det står i Brønnøysundregistrene, eller skriv til oss.",
  viser: "Dette ser pasientene",
  mangler: "Dette mangler på profilen",
  komplett: "Profilen har alt vi viser.",
  rett: "Send oss det som mangler",
  rettMer: "Er noe feil, retter vi det samme vei.",
  profil: "Åpne profilen",
  annen: "Se en annen klinikk",
  vilkar: [
    ["Gratis", "Oppføring er gratis. Vi tar ikke betalt for å vises i søkeresultatene."],
    ["Ingen kan kjøpe plass", "Klinikker med «Verifisert» kommer først. Rekkefølgen er ellers den samme for alle."],
    ["Pasienten ringer dere", "Vi bestiller ikke time og tar ikke imot betaling. Telefonnummeret og bestillingssiden er deres egne."],
    ["Med når noen spør en assistent", "Claude, ChatGPT og andre assistenter kan søke i den samme oversikten. Svaret viser det som står på profilen."],
  ],
  kilder: "Hvor opplysningene kommer fra",
  skriv: "Skriv til oss",
  feltnavn: {
    telefon: "Telefon", adresse: "Adresse", nettside: "Nettside", apningstider: "Åpningstider", timebestilling: "Timebestilling på nett",
    behandlinger: "Behandlinger", om: "Om klinikken", sprak: "Språk", betaling: "Betalingsmåter", tilgjengelighet: "Tilgjengelighet",
  },
} as const;
const T = KLINIKKER_TEKST;

type Field = keyof typeof T.feltnavn;

/** Which of the profile's fields a patient sees filled in. Read from the row as shown (shownDentalAgent), never the stored one. */
export function profileFields(shown: DentalAgentRow): Array<{ field: Field; has: boolean }> {
  const text = (v: unknown): boolean => typeof v === "string" && v.trim().length > 0;
  const list = (v: unknown): boolean => Array.isArray(v) && v.length > 0;
  return [
    { field: "telefon", has: text(shown.telefon) }, { field: "adresse", has: text(shown.adresse) },
    { field: "nettside", has: text(shown.hjemmeside) }, { field: "apningstider", has: list(shown.opening_hours) },
    { field: "timebestilling", has: text(shown.online_booking_url) }, { field: "behandlinger", has: list(shown.treatments) },
    { field: "om", has: text(shown.om_oss) }, { field: "sprak", has: list(shown.languages_spoken) },
    { field: "betaling", has: list(shown.payment_options) }, { field: "tilgjengelighet", has: list(shown.accessibility) },
  ];
}

export interface ForKlinikkerDeps {
  baseUrl: string;
  shell(content: string, opts: { title: string; description: string; canonical: string; robots?: string; extraCss?: string }): string;
  search(q: string): { total: number; rows: DentalAgentRow[] };
  /** A clinic the public pages show, or undefined. */
  find(id: string): DentalAgentRow | undefined;
  shown(row: DentalAgentRow): DentalAgentRow;
  card(row: DentalAgentRow): CardParts;
}

export const KLINIKKER_CSS = `
.k-topp{position:relative;overflow:clip;background:linear-gradient(162deg,var(--mint1) 6%,#CBE1D8 54%,#9FC8BB)}
.k-inn{max-width:1440px;margin:0 auto;padding:clamp(26px,5vw,72px) var(--ramme) clamp(40px,6vw,90px);display:grid;gap:34px 56px;align-items:center}
.k-ord h1{font-size:clamp(2.5rem,5.5vw,5.1rem);line-height:.98;letter-spacing:-.04em;font-weight:580;font-stretch:114%}
.k-ord .ingress{font-size:clamp(1.08rem,1.35vw,1.26rem);margin-top:22px;max-width:34em;color:#1C433D}
.k-sok{display:flex;gap:8px;margin-top:28px;padding:8px;max-width:560px;background:#fff;border-radius:22px;box-shadow:0 1px 0 #fff inset,0 30px 54px -26px rgba(10,46,42,.55)}
.k-sok:focus-within{box-shadow:0 0 0 3px var(--blekk)}
.k-sok input{flex:1;min-width:0;border:0;background:none;padding:0 6px 0 16px;min-height:56px;font-size:1.12rem;outline:none;-webkit-appearance:none;appearance:none}
.k-sok input::placeholder{color:#56736D;opacity:1}
.k-sok .knapp{min-height:56px}
/* the handle runs out of the page on the right */
.k-speil{position:relative;justify-self:end;width:min(100% + var(--ramme),760px);margin-right:calc(-1*max(var(--ramme),(100vw - 1440px)/2 + var(--ramme)));aspect-ratio:1}
.k-speil>img{position:absolute;inset:0;width:100%;height:100%}
.k-glass{position:absolute;left:9.2%;top:5.3%;width:64.7%;height:64.7%;border-radius:50%;display:grid;place-items:center;text-align:center;padding:9%}
.k-glass strong{display:block;font-stretch:112%;font-weight:580;letter-spacing:-.03em;line-height:1.05;font-size:clamp(1.25rem,2.5vw,2.05rem);overflow-wrap:anywhere;text-wrap:balance}
.k-glass .sted{color:#24504A;margin-top:8px;font-size:clamp(.9rem,1.2vw,1.05rem);line-height:1.35}
.k-glass .merker{display:flex;flex-wrap:wrap;gap:5px;justify-content:center;margin-top:12px}
.k-glass::before{content:"";position:absolute;inset:6%;border-radius:50%;background:radial-gradient(circle at 34% 26%,rgba(255,255,255,.72),rgba(236,245,241,.42) 55%,rgba(236,245,241,.1) 78%,transparent)}
.k-glass>div{position:relative}
.k-glass .badge:not(.badge-open){background:rgba(255,255,255,.8)}
.k-glass .tlf{margin-top:12px;font-weight:580}
.k-velg{list-style:none;margin-top:16px;max-width:560px;border-radius:20px;overflow:hidden;background:rgba(252,253,252,.95);box-shadow:var(--skygge)}
.k-velg li+li{border-top:1px solid var(--strek)}
.k-velg a{display:block;padding:13px 20px;text-decoration:none}
.k-velg a:hover{background:var(--gulllys)}
.k-velg b{display:block;font-weight:560}
.k-velg span{color:var(--dus);font-size:.95rem}
.k-spor{margin-top:26px;font-size:1.3rem}
.k-felt{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,230px),1fr));gap:26px 44px;margin-top:28px}
.k-felt h2{font-size:1.2rem}
.k-felt ul{list-style:none;margin-top:8px}
.k-felt li{display:flex;align-items:center;gap:11px;padding:7px 0}
.k-felt li::before{content:"";flex:none;width:13px;height:13px;border-radius:50%}
.k-felt .har li::before{background:radial-gradient(circle at 35% 30%,#FFF3D2,#DDAA4B 45%,#8F621B)}
.k-felt .mangler li::before{box-shadow:inset 0 0 0 1.500px #4D6E67}
.k-gjor{display:flex;flex-wrap:wrap;gap:10px;margin-top:26px}
.k-note{margin-top:14px;color:#24504A;max-width:48ch}
@media(min-width:980px){.k-inn{grid-template-columns:minmax(0,1fr) minmax(0,.94fr);min-height:calc(min(100svh,940px) - 72px)}}
@media(max-width:979px){.k-inn.valgt .k-speil{order:-1;width:min(100% + var(--ramme),480px)}.k-inn{gap:18px}}
.k-vilkar{max-width:1312px;margin:0 auto;padding:clamp(48px,7vw,104px) var(--ramme);display:grid;gap:0 72px}
.k-vilkar div{padding:24px 0;border-top:1px solid var(--strek)}
.k-vilkar h2{font-size:clamp(1.4rem,2.4vw,2rem)}
.k-vilkar p{margin-top:8px;color:var(--g700);max-width:50ch}
.k-vilkar .k-gjor{grid-column:1/-1;border-top:1px solid var(--strek);margin:0;padding-top:28px}
@media(min-width:860px){.k-vilkar{grid-template-columns:1fr 1fr}}
`.replace(/(\.\d)00(?=px|%)/g, "$1");

const ADDRESS = "kontakt@finn-tannlege.com";

export function klinikkerMailto(name: string, orgNr: string | null | undefined, missing: string[]): string {
  const subject = `Rettelse på Finn-tannlege: ${name}${orgNr ? ` (org.nr ${orgNr})` : ""}`;
  const body = `Hei.\n\nDette gjelder ${name}${orgNr ? `, org.nr ${orgNr}` : ""}.\n\n${missing.map((m) => `${m}: `).join("\n")}\n\nHilsen\n`;
  return `mailto:${ADDRESS}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

function mirror(card: CardParts | null): string {
  // Empty glass for a card; before a clinic is chosen the tooth is in it.
  const picture = porselenUrl(card ? "speil-stort.webp" : "speil.webp") ?? porselenUrl("speil.webp");
  if (!picture) return card ? `<div role="list">${dentalV2Card(card)}</div>` : "";
  return `<div class="k-speil"><img src="${picture}" alt="" width="1200" height="1200" fetchpriority="high" decoding="async">${card ? `<div class="k-glass"><div><strong>${esc(card.name)}</strong>
    <div class="sted">${esc(card.place)}</div>
    ${card.badges.length ? `<div class="merker">${card.badges.slice(0, 4).map(([cls, label]) => `<span class="badge ${cls}">${esc(label)}</span>`).join("")}</div>` : ""}
    ${card.phone ? `<div class="tlf">${esc(card.phone.label)}</div>` : ""}</div></div>` : ""}</div>`;
}

export function registerDentalForKlinikker(router: Router, deps: ForKlinikkerDeps): void {
  const page = (search: boolean) => (req: Request, res: Response, next: NextFunction): void => {
    if (!isDentalForKlinikkerEnabled()) { next(); return; }
    const one = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
    const q = search ? capFreeText(one(req.query.klinikk)) : "";
    const id = search ? one(req.query.id).slice(0, 80) : "";
    const clinic = id ? deps.find(id) : undefined;
    const found = !clinic && q ? deps.search(q) : null;
    const sole = found?.total === 1 ? found.rows[0] : undefined;
    const row = clinic ?? sole;

    const form = `<form class="k-sok" action="${DENTAL_FOR_KLINIKKER_FINN_PATH}" method="get" role="search" aria-label="${T.knapp}">
        <label class="skjult" for="k-q">${T.felt}</label><input id="k-q" name="klinikk" type="search" value="${esc(q)}" placeholder="${T.felt}" autocomplete="off" enterkeyhint="search" required>
        <button class="knapp gull" type="submit">${T.knapp}</button></form>`;

    let words: string;
    let card: CardParts | null = null;
    if (row) {
      card = deps.card(row);
      const fields = profileFields(deps.shown(row));
      const has = fields.filter((f) => f.has).map((f) => T.feltnavn[f.field]);
      const missing = fields.filter((f) => !f.has).map((f) => T.feltnavn[f.field]);
      const items = (list: string[]) => `<ul>${list.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`;
      words = `<div class="k-ord"><h1 style="font-size:clamp(2rem,4vw,3.5rem)">${esc(card.name)}</h1>
      <div class="k-felt">${has.length ? `<div class="har"><h2>${T.viser}</h2>${items(has)}</div>` : ""}<div class="mangler"><h2>${missing.length ? T.mangler : T.komplett}</h2>${missing.length ? items(missing) : ""}</div></div>
      <div class="k-gjor"><a class="knapp gull" href="${esc(klinikkerMailto(card.name, row.org_nr, missing))}">${missing.length ? T.rett : T.skriv}</a><a class="knapp lys" href="${esc(card.href)}">${T.profil}</a></div>
      <p class="k-note">${T.rettMer}</p>
      <p class="k-note"><a href="${DENTAL_FOR_KLINIKKER_PATH}">${T.annen}</a></p></div>`;
    } else {
      const list = found && found.rows.length
        ? `<h2 class="k-spor">${T.velg}</h2><ul class="k-velg">${found.rows.map((r) => { const c = deps.card(r); return `<li><a href="${DENTAL_FOR_KLINIKKER_FINN_PATH}?id=${encodeURIComponent(r.id)}"><b>${esc(c.name)}</b><span>${esc(c.place)}</span></a></li>`; }).join("")}</ul>${found.total > found.rows.length ? `<p class="k-note"><a href="/sok?q=${encodeURIComponent(q)}">${esc(DENTAL_V2_TEKST.treff.alle(tall(found.total)))}</a></p>` : ""}`
        : q || id ? `<h2 class="k-spor">${T.ingen}</h2><p class="k-note">${T.ingenHjelp} <a href="mailto:${ADDRESS}">${ADDRESS}</a></p>` : "";
      words = `<div class="k-ord"><h1>${T.tittel}</h1><p class="ingress">${T.ingress}</p>${form}<div role="status">${list}</div></div>`;
    }

    const html = `
<main id="innhold">
  <div class="k-topp"><div class="k-inn${row ? " valgt" : ""}">${words}${mirror(card)}</div></div>
  <section class="k-vilkar" aria-label="For klinikker">${T.vilkar.map(([h, p]) => `<div><h2>${esc(h)}</h2><p>${esc(p)}</p></div>`).join("")}
    <div class="k-gjor"><a class="knapp" href="mailto:${ADDRESS}">${T.skriv}</a><a class="knapp lys" href="/proveniens">${T.kilder}</a></div></section>
</main>${dentalV2Script("klinikker")}`;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(deps.shell(html, {
      title: "For klinikker — Finn-tannlege.com",
      description: `${T.tittel}. ${T.vilkar[0][1]}`,
      canonical: `${deps.baseUrl}${DENTAL_FOR_KLINIKKER_PATH}`,
      extraCss: KLINIKKER_CSS,
      ...(search ? { robots: "noindex, follow" } : {}),
    }));
  };
  // The page itself may be indexed and is never limited; its search is an unbounded query space, as /sok.
  router.get(DENTAL_FOR_KLINIKKER_PATH, page(false));
  const whenOn: RequestHandler = (_req, _res, next) => (isDentalForKlinikkerEnabled() ? next() : next("route")); // off: the 404 is not counted
  router.get(DENTAL_FOR_KLINIKKER_FINN_PATH, whenOn, generalLimiter, page(true));
}
