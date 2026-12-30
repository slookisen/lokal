/**
 * Opplevagent's front page, «Bank på» (A2A dev-request 2026-12-25-opplevagent-
 * bank-paa-forside-produsentside-og-besoksside, S2): a door to knock on, all
 * the producers of drinks as doors in a street, and the craft behind them, step
 * by step. Behind OPPLEVAGENT_FORSIDE_V3_ENABLED, «/» only (Norwegian).
 *
 * Everything is in the HTML and can be used without a script: the search goes to
 * /sok, every door is a link to the producer's profile, the steps are a list.
 * js/forside.js adds the search in the page, the nearest first, the moving
 * pictures and the sound of a knock.
 *
 * The other experiences keep their way in: the categories and counties stand as
 * links under the doors, with today's anchors («#kategorier», «#fylker»).
 */
import type { Dor, DorType } from "../services/opplevagent-dorer";
import {
  DRIKKER, HANDVERK_BILDER, type Drikk, bilde, bunn, esc, ettBilde, fil, fill, filmknapp, filmvindu, harFilm, hodeFiler, num, produsentPath, produsentsiden, skript, stoppknapp, topp,
} from "./opplevagent-bankpaa-grunn";
import { FORSIDE as T, FORSIDE_SKRIPT, HANDVERK, STEDSTYPE } from "./opplevagent-bankpaa-tekster";
import { GAA_UT, GAA_UT_SLAG } from "./opplevagent-gaa-ut-tekster";
import { isOpplevagentGaaUtEnabled } from "../services/opplevagent-bankpaa-flags";

export interface ForsideData {
  dorer: readonly Dor[];
  opplevelser: number;
  kommuner: number;
  /** Categories, counties and municipalities with their addresses, for the links under the doors. */
  kategorier: ReadonlyArray<{ href: string; navn: string; antall: number }>;
  fylker: ReadonlyArray<{ href: string; navn: string; antall: number }>;
  /** The municipalities with the most, as on today's page. */
  steder: ReadonlyArray<{ href: string; navn: string; antall: number }>;
  /** «Spørsmål og svar» from FOR_TILBYDERE_FAQ_ENABLED; "" while it is off. */
  sporsmal: string;
  aiLenke: string;
  chatgptLenke: string;
}

/** Wine, fruit wine and mead share a button. */
const gruppe = (t: DorType | null): string => (t === "m" ? "f" : t ?? "x");

export function dor(d: Dor): string {
  const small = [d.sted, d.type ? STEDSTYPE[d.type] : ""].filter(Boolean).map(esc).join(" · ");
  return `<li data-t="${gruppe(d.type)}" data-s="${esc(d.ord)}"${d.tar ? ' data-tar="1"' : ""}${d.pos ? ` data-p="${d.pos[0]},${d.pos[1]}"` : ""}><a class="hus h${d.dor}" href="${produsentPath(d.slug)}"><span class="b"></span>${d.tar ? `<em class="tar">${esc(T.tarImot)}</em>` : ""}<b>${esc(d.navn)}</b>${small ? `<small>${small}</small>` : ""}</a></li>`;
}

/**
 * From this many on, those who take requests also stand in a row of their own over the list: all of
 * them, by name. With one or two, the row would put a single producer forward.
 */
export const RAD_FRA = 3;

function rad(d: readonly Dor[]): string {
  const open = d.filter((x) => x.tar);
  return open.length < RAD_FRA ? "" : `<div class="rad3"><div class="ramme"><h3 id="rad3">${esc(T.radH3)}</h3><p>${esc(T.radT)}</p></div><ul class="dorer" aria-labelledby="rad3">${open.map(dor).join("")}</ul></div>\n`;
}

const NESTE: Record<Drikk, Drikk> = { ol: "destillat", destillat: "sider", sider: "ol" };

function lop(k: Drikk, first: boolean): string {
  const { steg, sek } = HANDVERK_BILDER[k];
  const { film, trinn } = HANDVERK[k];
  const next = `<div class="videre"><a class="knapp" href="#handverket" data-velg="${NESTE[k]}">${esc(fill(T.nesteDor, { navn: HANDVERK[NESTE[k]].navn }))}</a></div>`;
  return `<div class="lop" id="lop-${k}" role="tabpanel" aria-labelledby="fane-${k}" data-lop="${k}" style="--n:${trinn.length}"${first ? "" : " hidden"}>
<p class="vh" role="status"></p><div class="visning"><div class="rom" aria-hidden="true">${bilde(steg[0], "", 'loading="lazy" width="1600" height="900"')}<video muted loop playsinline preload="none" tabindex="-1"></video></div>${stoppknapp()}
<ol class="trinn">${trinn.map(([t, x], n) => `<li data-f="${steg[n]}"${n ? "" : ' class="na"'}><h3>${esc(t)}</h3><p>${esc(x)}</p>${n === trinn.length - 1 ? next : ""}</li>`).join("")}</ol>
${harFilm(k) ? `<button class="knapp hele" type="button" ${filmknapp(k)}>${esc(T.seFilmen)} <span>${esc(fill(T.sek, { sek }))}</span></button>` : ""}
<div class="steg" role="group" aria-label="${esc(fill(T.stegene, { film }))}">${trinn.map(([t], n) => `<button type="button" data-i="${n}"${n ? "" : ' aria-current="step"'}><span>${esc(t)}</span></button>`).join("")}</div></div><div class="rulle"></div></div>`;
}

const lenker = (list: ForsideData["kategorier"]): string =>
  `<ul class="lenker">${list.map((l) => `<li><a href="${esc(l.href)}">${esc(l.navn)}</a>${l.antall > 0 ? ` <span>${num(l.antall)}</span>` : ""}</li>`).join("")}</ul>`;

/** The way to everything that is not drink from a farm: under the doors, and with «Gå ut» on through the same open gate as /opplevelser. */
function annet(d: ForsideData): string {
  const ord = `<p class="ingress">${esc(fill(T.annet, { antall: num(d.opplevelser), kommuner: num(d.kommuner) }))}</p><div class="rad"><a class="knapp stille" href="/opplevelser">${esc(T.seAlle)}</a><a class="knapp stille" href="/reise">${esc(T.langsRuten)}</a></div>`;
  return isOpplevagentGaaUtEnabled()
    ? `<div class="gaaut"><a class="port" href="/opplevelser" tabindex="-1" aria-hidden="true">${ettBilde("port-annet", "", 'loading="lazy" width="960" height="1199"')}</a><div class="ramme"><h2>${esc(GAA_UT.h1)}</h2>${ord.replace("knapp stille", "knapp")}</div></div>`
    : `<div class="ramme andre">${ord}</div>`;
}
/** With «Gå ut» on, a category has the name its page has. */
const slagene = (list: ForsideData["kategorier"]): ForsideData["kategorier"] =>
  isOpplevagentGaaUtEnabled() ? list.map((l) => ({ ...l, navn: GAA_UT_SLAG[l.href.replace("/kategori/", "")]?.navn ?? l.navn })) : list;

export const forsideHode = (): string => hodeFiler("forside", "dor");

export function forsideKropp(d: ForsideData): string {
  const n = (t: string) => d.dorer.filter((x) => gruppe(x.type) === t).length;
  const some = d.dorer.some((x) => x.tar);
  const total = d.dorer.length;
  const short = (t: string, text: string) => `<a href="#dorer" data-vis="${t}"><b>${esc(text)}</b> <span>${n(t)}</span></a>`;
  const filter = (t: string, text: string) => (n(t) ? `<button type="button" data-t="${t}" aria-pressed="false">${esc(text)} <span>${n(t)}</span></button>` : "");
  return `<a class="hopp" href="#dorer">${esc(T.hopp)}</a>
<div class="alt">${topp("forside")}<main id="hovedinnhold">
<section class="inngang" id="inngang" aria-label="${esc(T.dora)}"><div class="scene"><div class="lerret">${bilde("dor", T.altDor, 'fetchpriority="high" width="1920" height="1080"')}<video muted playsinline preload="none" tabindex="-1" aria-hidden="true"></video><button class="ring js-bare" id="bank" type="button"><span>${esc(T.bankKnapp)}</span></button></div></div>
<div class="ord"><div class="ramme"><h1>${esc(T.h1)}</h1><p class="ingress">${esc(T.ingress)}</p>
<form class="sok" action="/sok" method="get" role="search"><label class="vh" for="q">${esc(T.stedEllerNavn)}</label><input id="q" name="q" type="search" placeholder="${esc(T.stedEllerNavn)}" autocomplete="off" enterkeyhint="search"><button class="knapp">${esc(T.sok)}</button></form>
<div class="slag">${short("b", T.bryggerier)}${short("s", T.siderier)}${short("d", T.destillerier)}${short("f", T.vinOgMjod)}<a href="/opplevelser"><b>${esc(T.andreOpplevelser)}</b>${d.opplevelser > 0 ? ` <span>${num(d.opplevelser)}</span>` : ""}</a></div></div></div>
<div class="inne" id="inne"><div class="ramme"><p class="h" tabindex="-1">${esc(T.inne)}</p><ul><li><a class="knapp" href="#dorer">${esc(T.finnSted)}</a></li><li><a class="knapp stille" href="#handverket" data-velg="destillat">${esc(T.seHandverket)}</a></li></ul><button class="ut" type="button" id="ut">${esc(T.gaUt)}</button></div></div></section>
<section class="gata" id="dorer"><div class="ramme"><div class="hode"><h2>${esc(T.dorerH2)}</h2><p class="ingress">${esc(fill(some ? T.dorerNoen : T.dorerIngen, { antall: total }))}</p></div></div>
${rad(d.dorer)}<div class="ramme"><div class="filter js-bare" role="group" aria-label="${esc(T.velgBlant)}"><label class="vh" for="finn">${esc(T.stedEllerNavn)}</label><input type="search" id="finn" placeholder="${esc(T.proveSted)}" autocomplete="off">
<button type="button" data-t="" aria-pressed="true">${esc(T.alle)} <span>${total}</span></button>${filter("b", T.bryggeri)}${filter("s", T.sideri)}${filter("d", T.destilleri)}${filter("f", T.vinOgMjod)}${some ? `<button type="button" id="tar" aria-pressed="false">${esc(T.tarImot)}</button>` : ""}<button type="button" id="naer">${esc(T.naermest)}</button></div>
<p class="status" role="status" id="status" tabindex="-1">${esc(T.sortert)}</p></div>
<ul class="dorer" id="liste">${d.dorer.map(dor).join("")}</ul><div class="flere"><button class="knapp" type="button" id="flere" hidden>${esc(T.visFlere)}</button><button class="knapp" type="button" id="alle" hidden>${esc(T.visAlle)}</button><a class="knapp stille" id="sokalt" href="/sok" hidden>${esc(T.sokAlt)}</a><a class="tekstlenke" href="/kategori/gardssalg">${esc(T.paKart)}</a><p>${esc(T.dorerLaget)}</p></div></section>
<section class="annet" id="kategorier">${annet(d)}
${d.kategorier.length || d.fylker.length || d.steder.length ? `<div class="ramme veier">${d.kategorier.length ? `<div><h3>${esc(T.etterKategori)}</h3>${lenker(slagene(d.kategorier))}</div>` : ""}${d.fylker.length ? `<div id="fylker"><h3>${esc(T.etterFylke)}</h3>${lenker(d.fylker)}</div>` : ""}${d.steder.length ? `<div><h3>${esc(T.etterKommune)}</h3>${lenker(d.steder)}</div>` : ""}</div>` : ""}</section>
<section class="lys slik" id="slik"><div class="ramme" id="slik-funker-det"><h2>${esc(T.slikH2)}</h2><ol><li>${ettBilde("steg-gata", T.slik1alt)}<h3>${esc(T.slik1)}</h3><p>${esc(T.slik1t)}</p></li><li>${ettBilde("steg-ring", T.slik2alt)}<h3>${esc(T.slik2)}</h3><p>${esc(some ? T.slik2noen : T.slik2ingen)}</p></li><li>${ettBilde("steg-svar", T.slik3alt)}<h3>${esc(T.slik3)}</h3><p>${esc(T.slik3t)}</p></li></ol>
<div class="regel"><p>${esc(T.regel1)}</p><p>${esc(T.regel2)}</p><p>${esc(T.regel3)}</p></div></div></section>
<section class="lys assistent"><div class="ramme"><div><h2>${esc(T.aiH2)}</h2><p class="ingress">${esc(T.aiIngress)}</p><p class="under"><a class="tekstlenke" href="${esc(d.chatgptLenke)}" target="_blank" rel="noopener">${esc(T.chatgpt)}</a> <a class="tekstlenke" href="${esc(d.aiLenke)}">${esc(T.aiLenke)}</a></p></div>
<div class="samtale"><p class="til">${esc(T.aiEksempel)}</p><q>${esc(T.aiSpor)}</q><ol><li>${esc(T.ai1)}</li><li>${esc(T.ai2)}</li><li>${esc(T.ai3)}</li></ol></div></div></section>
<section class="handverk" id="handverket"><div class="ramme velg"><div><h2>${esc(T.handverkH2)}</h2><p class="ingress dempet">${esc(T.handverkIngress)}</p></div>
<div class="faner" role="tablist" aria-label="${esc(T.velgHandverk)}">${DRIKKER.map((k, i) => `<button class="fane" role="tab" id="fane-${k}" aria-controls="lop-${k}" aria-selected="${i === 0}"${i ? ' tabindex="-1"' : ""}><span class="d"><img src="${fil(`dorer/${HANDVERK_BILDER[k].dor}.webp`)}" alt="" loading="lazy"><img src="${fil(`dorer/${HANDVERK_BILDER[k].dor}${HANDVERK_BILDER[k].bak}.webp`)}" alt="" loading="lazy"></span><b>${esc(HANDVERK[k].navn)}</b><i></i></button>`).join("")}</div></div>
${DRIKKER.map((k, i) => lop(k, i === 0)).join("\n")}
<div class="ramme ogsa"><div><h3>${esc(T.vin)}</h3><p>${esc(T.vinT)}</p></div><div><h3>${esc(T.mjod)}</h3><p>${esc(T.mjodT)}</p></div></div></section>
${d.sporsmal}<section class="innside"><div class="scene"><div class="lerret">${bilde("inne", T.altInne, 'loading="lazy" width="1600" height="900"')}</div></div><div class="ramme"><h2>${esc(T.innsideH2)}</h2><p class="ingress">${esc(T.innsideT)}</p><a class="knapp" href="${produsentsiden()}">${esc(T.seHvaDuFar)}</a></div></section>
</main></div>${bunn()}
${filmvindu()}
${skript("forside", { ord: FORSIDE_SKRIPT })}`;
}
