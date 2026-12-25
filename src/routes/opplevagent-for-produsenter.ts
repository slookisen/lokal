/**
 * The page for those who make drinks, «/for-produsenter», and the invented
 * place on «/for-produsenter/eksempel» (A2A dev-request 2026-12-25-
 * opplevagent-bank-paa-forside-produsentside-og-besoksside, S1). Behind
 * OPPLEVAGENT_FOR_PRODUSENTER_ENABLED. «/for-tilbydere» stays as it is, for
 * every kind of provider.
 *
 * The reader stands inside the door: someone knocks, and only the reader can
 * open. Their business is found among the producers on the site
 * (/for-produsenter/navn.json), and the way on is today's «Ta over profilen».
 *
 * With a producer's own name over the door the pictures show a closed door and
 * an empty yard, never equipment we have not seen, and the page says that only
 * the name is theirs. The name comes from the catalogue, so nobody can put any
 * other name there.
 */
import {
  DRIKKER, EKSEMPEL_PATH, HANDVERK_BILDER, KONTAKT_EPOST, type Drikk, bilde, brev, bunn, eierPath, esc, ettBilde, fill, fillHtml, filmknapp, filmvindu, harFilm, hodeFiler, mailto, num, produsentsiden, skript, stoppknapp, topp,
} from "./opplevagent-bankpaa-grunn";
import { EKSEMPEL as E, EKSEMPEL_SKRIPT, HANDVERK, PRODUSENT as T, PRODUSENT_SKRIPT } from "./opplevagent-bankpaa-tekster";

export const produsenterHode = (): string => hodeFiler("produsenter", "inne");

export interface ProdusenterData {
  antall: number;
  /** Has anybody turned visits on? */
  noenTarImot: boolean;
  /** «12 483» and «siden 26. oktober 2026»; null while the number is not known. */
  ai: { antall: string; periode: string } | null;
}

const EKS: Array<[Drikk, string]> = [["ol", T.eksOl], ["destillat", T.eksDestillat], ["sider", T.eksSider]];
const FILM_BILDE: Record<Drikk, string> = { ol: "kok", destillat: "brenneri", sider: "presse" };

export function produsenterKropp(d: ProdusenterData): string {
  const lede = fillHtml(T.ingress, { mer: `<span class="mer">${esc(T.ingressMer)}</span>` });
  const films = DRIKKER.every(harFilm) ? DRIKKER : []; // «Tre filmer»
  return `<a class="hopp" href="#navn">${esc(T.hopp)}</a>
<div class="alt">${topp("produsenter")}<main id="hovedinnhold">
<section class="hall" id="hall" data-t="a"><div class="scene"><div class="lerret">${bilde("inne", T.altInne, 'fetchpriority="high" width="1920" height="1080"')}<video muted playsinline preload="none" tabindex="-1" aria-hidden="true"></video></div></div><div class="scene over"><div class="lerret"><button class="ring js-bare" id="hvem" type="button"><span>${esc(T.seHvem)}</span></button></div></div>
<div class="ord"><div class="ramme"><div class="a"><h1>${esc(T.h1)}</h1><p class="ingress">${lede}</p><div class="rad"><a class="knapp" href="#navn">${esc(T.finnBedriften)}</a><a class="knapp stille" href="#eksempel">${esc(T.seEksempel)}</a></div></div>
<div class="b">${brev(T.brevTil)}</div>
<div class="c"><p class="h" id="utfall" tabindex="-1"></p><p class="ingress" id="utfall-t"></p><div class="rad"><a class="knapp" href="#navn">${esc(T.finnBedriften)}</a><button class="knapp stille" id="igjen" type="button">${esc(T.svarIgjen)}</button></div></div></div></div></section>
<section class="navn" id="navn"><div class="vegg"><div class="bjelke">${bilde("bjelke", T.altBjelke, 'loading="lazy" width="1920" height="1080"')}<output class="skilt" aria-hidden="true" id="skilt"><span>${esc(T.navnetDitt)}</span></output></div><p class="lapp">${esc(T.eksempelLapp)}</p></div>
<div class="ramme skjema"><h2>${esc(T.navnH2)}</h2><form class="felt" id="navneskjema" action="/for-tilbydere/finn" method="get"><label class="vh" for="bedrift">${esc(T.navnFelt)}</label><input id="bedrift" name="q" list="bedrifter" autocomplete="off" maxlength="80" placeholder="${esc(T.navnFelt)}"><datalist id="bedrifter"></datalist><button class="knapp">${esc(T.sok)}</button></form><div class="treff" id="treff" role="status" tabindex="-1"><p class="dempet">${esc(fill(T.antall, { antall: num(d.antall) }))}</p></div></div></section>
<section class="lys eksempel" id="eksempel"><div class="ramme"><h2>${esc(T.eksH2)}</h2><p class="ingress">${esc(T.eksT)}</p></div><ul>${EKS.map(([k, t]) => `<li><a href="${EKSEMPEL_PATH}?type=${k}"><span class="tlf">${ettBilde(`tlf-${k}`, "", 'loading="lazy" width="390" height="2400"')}</span><b>${esc(t)}</b> <small>${esc(T.seSiden)}</small></a></li>`).join("")}</ul></section>
<section class="tale"><div class="utsikt">${bilde("ute", T.altUte, 'loading="lazy" width="1920" height="1080"')}</div><div class="ramme"><p class="merke-eks">${esc(T.taleEks)}</p><div class="spoer"><p class="hvem">${esc(T.taleSpor)}</p><blockquote>${esc(T.taleSporsmal)}</blockquote></div><div class="svarer"><p class="hvem">${esc(T.taleSlaar)}</p><blockquote>${fillHtml(T.taleSvar, { navn: `<b id="talenavn">${esc(T.bedriftenDin)}</b>` })}</blockquote>${d.ai ? `<p class="fot">${esc(fill(T.taleTall, d.ai))}</p>` : ""}</div></div></section>
<section class="bryter" id="bryter"><div class="ramme"><div class="t"><h2>${esc(T.bryterH2)}</h2><p class="prov">${esc(T.bryterT)}${d.noenTarImot ? "" : ` ${esc(T.bryterForst)}`}</p></div>
<div class="dor">${ettBilde("bryter-av", T.altBryter)}${ettBilde("port-ol", "")}<video muted playsinline preload="none" tabindex="-1" aria-hidden="true"></video><output class="skilt" aria-hidden="true" id="skilt2" hidden><span></span></output><p class="lapp">${esc(T.eksempelLapp)}</p><button class="vipp js-bare" type="button" role="switch" aria-checked="false" id="vipp" aria-labelledby="vipp-n"><span class="p" aria-hidden="true"></span><span><b id="vipp-n">${esc(T.taImot)}</b><small>${esc(T.av)}</small></span></button></div>
<div class="e"><p class="sier" id="sier" role="status">${esc(T.sierAv)}</p><p class="styr">${esc(T.styr)}</p></div></div></section>
<section class="lys far"><div class="ramme"><h2>${esc(T.farH2)}</h2><dl>
${([[T.far1, T.far1t], [T.far2, T.far2t], [T.far3, T.far3t], [T.far4, T.far4t]] as const).map(([t, x]) => `<div><dt>${esc(t)}</dt><dd>${esc(x)}</dd></div>`).join("\n")}</dl></div></section>
<section class="lys steg"><div class="ramme"><h2>${esc(T.stegH2)}</h2><ol><li><h3>${esc(T.steg1)}</h3><p>${esc(T.steg1t)}</p></li><li><h3>${esc(T.steg2)}</h3><p>${esc(T.steg2t)}</p></li><li><h3>${esc(T.steg3)}</h3><p>${fillHtml(T.steg3t, { epost: mailto() })}</p></li></ol><a class="knapp mork" href="#navn">${esc(T.finnBedriften)}</a></div></section>
${films.length ? `<section class="filmer"><div class="ramme"><h2>${esc(T.filmH2)}</h2><p class="ingress dempet">${esc(T.filmT)}</p></div><ul>${films.map((k) => `<li><button type="button" ${filmknapp(k)}><span class="b">${ettBilde(`${FILM_BILDE[k]}-h`, "")}</span><b>${esc(HANDVERK[k].film)}</b><small>${esc(fill(T.filmSek, { sek: HANDVERK_BILDER[k].sek }))}</small></button></li>`).join("")}</ul></section>` : ""}
<section class="lys spor"><div class="ramme"><h2>${esc(T.sporH2)}</h2>${T.sporsmal.map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${fillHtml(a, { epost: mailto() })}</p></details>`).join("")}</div></section>
<section class="sist"><div class="scene"><div class="lerret">${bilde("ring", T.altRing, 'loading="lazy" width="1920" height="1080"')}</div></div><div class="ramme"><h2>${esc(T.sistH2)}</h2><div class="rad"><a class="knapp" href="#navn">${esc(T.finnBedriften)}</a><a class="knapp stille" id="tilside" href="${EKSEMPEL_PATH}">${esc(T.seEksempel)}</a></div></div></section>
</main></div>${bunn()}
${filmvindu()}
${skript("produsenter", { ord: PRODUSENT_SKRIPT, navnetDitt: T.navnetDitt, bedriftenDin: T.bedriftenDin, av: T.av, sierAv: T.sierAv, eksempel: EKSEMPEL_PATH, epost: KONTAKT_EPOST })}`;
}

// ─── The example ─────────────────────────────────────────────────────────────

const ROM: Record<Drikk, { tre: readonly string[]; film: string }> = {
  destillat: { tre: ["brenneri", "kjoler", "lager"], film: "fatild-b" },
  ol: { tre: ["mesk", "kok", "tanker"], film: "aks-b" },
  sider: { tre: ["eple", "presse", "kjeller"], film: "vask-b" },
};

export const erDrikk = (v: unknown): v is Drikk => typeof v === "string" && Object.hasOwn(ROM, v);

/** `eget`: a producer in the catalogue who looks at the example with their own name over the door. */
export interface EksempelValg {
  type: Drikk;
  eget: { navn: string; slug: string } | null;
}

export const eksempelTittel = (v: EksempelValg): string =>
  v.eget ? fill(E.eget.tittel, { navn: v.eget.navn }) : fill(E.tittel, { navn: E.steder[v.type].navn });
export const eksempelHode = (v: EksempelValg): string => hodeFiler("eksempel", v.eget ? "bjelke" : `rom-${v.type}`);

const RAMMER = [
  `<path d="M14 58V32l26-18 26 18v26z"/><path d="M33 58V40h14v18M40 40v18"/><path d="M8 58h64"/>`,
  `<path d="M24 17c0-6 32-6 32 0v29c0 6-32 6-32 0z"/><path d="M24 17c0 6 32 6 32 0"/><circle cx="40" cy="35" r="6.5"/><path d="M29 50v8M51 50v8"/><path d="M8 58h64"/>`,
  `<path d="M6 58l20-30 11 16 9-12 28 26z"/><circle cx="56" cy="20" r="7"/><path d="M6 58h68"/>`,
];

export function eksempelKropp(v: EksempelValg): string {
  const S = E.steder[v.type];
  const own = v.eget;
  const O = E.eget;
  const owner = own ? eierPath(own.slug) : "";
  const place = S.navn.replace(/ (\S+)$/, "\u00a0$1"); // «i Hardanger» on one line
  const fact = (label: string, value: string) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`;
  const error = (id: string, text: string) => `<p class="feil" id="f-${id}" hidden>${esc(text)}</p>`;
  const sign = (id: string) => (own ? `<output class="skilt" aria-hidden="true" id="${id}"><span>${esc(own.navn)}</span></output>` : "");
  const hero = own
    ? `<p class="eks">${esc(O.merke)}</p><h1 id="navn" class="vh">${esc(own.navn)}</h1><p class="stor">${esc(O.stor)}</p><p class="under">${esc(O.under)}</p><div class="rad"><a class="knapp" href="${owner}">${esc(E.taOver)}</a><a class="knapp stille" href="#bank">${esc(O.prov)}</a></div>`
    : `<p class="eks">${esc(E.merke)}</p><h1 id="navn">${esc(place)}</h1><p class="under">${esc(E.under)}</p><div class="rad"><a class="knapp" href="#bank">${esc(E.spor)}</a></div>`;
  const see = own
    ? `<section class="faarse tomme lys"><div class="ramme"><h2>${esc(O.bilderH2)}</h2></div><ul>${O.rammer.map(([t, x], i) => `<li><svg viewBox="0 0 80 72" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true">${RAMMER[i]}</svg><b>${esc(t)}</b><small>${esc(x)}</small></li>`).join("")}</ul></section>`
    : `<section class="faarse"><div class="ramme"><h2>${esc(E.farSe)}</h2></div><ul>${ROM[v.type].tre.map((f, i) => `<li>${ettBilde(`${f}-h`, "", 'loading="lazy" width="900" height="1600"')}<b>${esc(S.tre[i])}</b></li>`).join("")}</ul></section>`;
  const film = !own && harFilm(v.type)
    ? `<section class="hvordan"><div class="ramme"><div><h2>${esc(HANDVERK[v.type].film)}</h2><p class="ingress dempet">${esc(fill(S.film, { sek: HANDVERK_BILDER[v.type].sek }))}</p></div><button class="b" type="button" ${filmknapp(v.type)} aria-label="${esc(E.seFilmen)}">${ettBilde(ROM[v.type].film, "")}</button></div></section>`
    : "";
  return `<a class="hopp" href="#bank">${esc(E.hopp)}</a>
<div class="alt">${topp("produsenter")}<main id="hovedinnhold">
<section class="sted${own ? " eget" : ""}"><div class="scene"><div class="lerret">${own ? bilde("bjelke", O.alt, 'fetchpriority="high" width="1920" height="1080"') : `${bilde(`rom-${v.type}`, S.alt, 'fetchpriority="high" width="1440" height="810"')}<video muted playsinline loop preload="none" tabindex="-1" aria-hidden="true"></video>`}${sign("skilt")}</div></div>${own ? "" : stoppknapp()}
<div class="ord"><div class="ramme">${hero}</div></div></section>
${see}
<section class="lys kropp"><div class="ramme"><div><h2>${esc(E.omH2)}</h2><p class="om">${esc(own ? O.om : S.om)}</p>
${own ? `<p class="merk">${esc(O.merk)}</p>` : ""}<dl class="fakta">${fact(own ? O.farSe : E.duFarSe, own ? O.farSeV : S.se)}${fact(E.varighet, E.varighetV)}${fact(E.gruppe, E.gruppeV)}${fact(E.sprak, E.sprakV)}${fact(E.apent, E.apentV)}${fact(E.alder, own ? O.alder : S.alder)}${fact(E.bevilling, own ? O.bevilling : E.bevillingV)}${fact(E.pris, own ? O.pris : E.prisV)}</dl>
<div class="naa"><h3>${esc(own ? O.vei : E.nar)}</h3><p>${esc(own ? O.veiT : S.vei)}</p><ul class="kontakt"><li>${esc(E.telefon)}</li><li>${esc(E.epost)}</li><li>${esc(E.nettside)}</li><li>${esc(E.kart)}</li></ul><p class="smaa">${esc(E.lenkerEkte)}</p></div></div>
<div class="bank${own ? " eget" : ""}" id="bank" data-t="skjema"><div class="dor" aria-hidden="true">${ettBilde("bryter-av", "")}${ettBilde(`port-${own ? "annet" : v.type}`, "")}<video muted playsinline preload="none" tabindex="-1"></video><i></i>${sign("skilt2")}</div>
<form id="skjema" novalidate><h2>${esc(E.spor)}</h2><p class="inn">${esc(E.svarer)}</p><div class="felt">
<div><label for="dag">${esc(E.dag)}</label><input id="dag" type="date" required aria-describedby="f-dag">${error("dag", E.feilDag)}</div><div><label for="tid">${esc(E.klokka)}</label><input id="tid" type="time" value="13:00" min="10:00" max="16:00" required aria-describedby="f-tid">${error("tid", E.feilTid)}</div>
<div class="hel"><span class="l" id="ant-l">${esc(E.hvorMange)}</span><div class="teller" role="group" aria-labelledby="ant-l"><button type="button" data-d="-1" aria-label="${esc(E.farre)}">−</button><output id="ant" aria-live="polite">${esc(fill(EKSEMPEL_SKRIPT.personer, { antall: 2 }))}</output><button type="button" data-d="1" aria-label="${esc(E.flere)}">+</button></div></div>
<div class="hel"><label for="hvem">${esc(E.navn)}</label><input id="hvem" autocomplete="off" required aria-describedby="f-hvem">${error("hvem", E.feilNavn)}</div>
<div class="hel"><label for="post">${esc(E.epost)}</label><input id="post" type="email" autocomplete="off" required aria-describedby="f-post">${error("post", E.feilEpost)}</div>
<div class="hel"><label for="mld">${esc(E.melding)} <i>${esc(E.valgfritt)}</i></label><textarea id="mld" maxlength="500"></textarea></div></div>
<button class="knapp js-bare">${esc(E.send)}</button><p class="liten">${esc(E.ikkeAvtalt)}</p></form>
<div class="takk" id="takk" tabindex="-1"><h2>${esc(E.banket)}</h2><p id="kvitt"></p><p>${esc(E.banketT)}</p><button class="knapp" type="button" id="se-brev">${esc(E.seBrev)}</button><p class="liten">${esc(E.ingentingSendt)}</p></div>
<div class="post">${brev(E.brevTil, true)}</div>
<div class="utfall" id="utfall" tabindex="-1"><h2></h2><p></p>${own ? `<a class="knapp" id="ja-eier" href="${owner}" hidden>${esc(E.taOver)}</a>` : ""}<button class="ny" type="button" id="ny">${esc(E.seSkjemaet)}</button></div></div></div></section>
${film}
<section class="eier"><div class="ramme"><p class="ingress">${esc(own ? O.eierT : E.eierT)}</p><a class="knapp" href="${own ? owner : produsentsiden()}">${esc(own ? E.taOver : E.seHvaDuFar)}</a></div></section>
</main></div>${bunn()}
${filmvindu()}
${skript("eksempel", { ord: EKSEMPEL_SKRIPT, type: v.type, eget: own !== null })}`;
}
