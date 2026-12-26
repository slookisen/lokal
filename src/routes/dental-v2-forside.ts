/**
 * Finn-tannlege's new front page (A2A dev-request
 * 2026-12-25-finn-tannlege-porselen-ny-nettside): Norway in white porcelain,
 * where the gold is the clinics. dental-seo.ts works out every number, name
 * and address and hands them in; this file only sets them.
 *
 * Without script it is a page with a search field that goes to /sok, links to
 * every place and the seven specialists in <details>. The script
 * (src/porselen/forside.js) makes the map live, lets the search answer on it
 * and turns the tooth.
 */
import { DENTAL_EMERGENCY_NOTICE } from "../config/dental-landing";
import { isDentalForKlinikkerEnabled } from "../services/dental-design-flags";
import { porselenUrl } from "../services/dental-porselen-filer";
import { serializeJsonForScript } from "../services/safe-script-json";
import { DENTAL_FOR_KLINIKKER_FINN_PATH, dentalV2GatekartButton, dentalV2GatekartWords, dentalV2Script, esc, IKON, tall } from "./dental-v2";
import { DENTAL_GATEKART_TEKST, DENTAL_V2_TEKST as T } from "./dental-v2-tekster";

export interface ForsideParts {
  total: number;
  acute: number;
  places: Array<{ label: string; href: string }>;
  fylker: Array<{ name: string; href: string; count: number }>;
  steder: Array<{ name: string; href: string; count: number }>;
  specialties: Array<{ slug: string; name: string; text: string }>;
  /** The traffic numbers with their explanations, as before. */
  traffic: string;
  mcpUrl: string;
  /** The clinics on the page of a place, for the names on the map. */
  countOf: (slug: string) => number;
}

/**
 * Where the names stand on the two still pictures, in per cent from the top
 * left corner: worked out by src/porselen/kamera.js from the pictures' own
 * cameras (dental-v2.test.ts works them out again). `line` is the thin line
 * from the place out to its name, clear of the coast, in per cent of the wide
 * picture.
 */
export const KARTNAVN: ReadonlyArray<{ name: string; slug: string; lat: number; lng: number; bred: readonly [number, number]; hoy: readonly [number, number]; line: number; left?: true }> = [
  { name: "Tromsø", slug: "tromsoe", lat: 69.65, lng: 18.95, bred: [43.5, 21.1], hoy: [39.8, 27.7], line: 3.2, left: true },
  { name: "Bodø", slug: "bodoe", lat: 67.28, lng: 14.4, bred: [42.4, 33.2], hoy: [39, 39.8], line: 7.2, left: true },
  { name: "Trondheim", slug: "trondheim", lat: 63.43, lng: 10.4, bred: [44.4, 54.8], hoy: [43.2, 60.2], line: 7.6, left: true },
  { name: "Bergen", slug: "bergen", lat: 60.39, lng: 5.32, bred: [37.1, 80.1], hoy: [34.7, 82.8], line: 4, left: true },
  { name: "Stavanger", slug: "stavanger", lat: 58.97, lng: 5.73, bred: [42.5, 89.9], hoy: [42.7, 91], line: 5.2, left: true },
  { name: "Oslo", slug: "oslo", lat: 59.91, lng: 10.75, bred: [57, 74.6], hoy: [61.8, 77.6], line: 8.6 },
  { name: "Kristiansand", slug: "kristiansand-s", lat: 58.15, lng: 8, bred: [53.8, 92], hoy: [58.2, 92.4], line: 4 },
];

/** The frames of one specialist's scene; the last is the finished treatment. */
export const TANN_RUTER = 20;

export const FORSIDE_CSS = `
.f-hero{position:relative;overflow:clip;background:linear-gradient(162deg,var(--mint1) 8%,#CBE1D8 52%,#A3CBBE)}
.f-inn{position:relative;z-index:2;max-width:1440px;margin:0 auto;padding:0 var(--ramme);pointer-events:none}
.f-inn>*>*{pointer-events:auto}
.f-ord h1{font-size:clamp(2.9rem,6.5vw,6.1rem);line-height:.95;letter-spacing:-.042em;font-weight:580;font-stretch:114%}
.f-ord .ingress{font-size:clamp(1.08rem,1.35vw,1.28rem);line-height:1.5;margin-top:clamp(16px,2vw,26px);max-width:32em;color:#1C433D}
.f-sok{display:flex;gap:8px;margin-top:clamp(20px,2.4vw,34px);padding:8px;max-width:590px;background:#fff;border-radius:22px;box-shadow:0 1px 0 #fff inset,0 2px 5px rgba(10,46,42,.07),0 30px 54px -26px rgba(10,46,42,.55)}
.f-sok:focus-within{box-shadow:0 0 0 3px var(--blekk),0 30px 54px -26px rgba(10,46,42,.55)}
.f-sok input{flex:1;min-width:0;border:0;background:none;padding:0 6px 0 18px;min-height:58px;font-size:1.15rem;outline:none;border-radius:16px;-webkit-appearance:none;appearance:none}
.f-sok input::placeholder{color:#56736D;opacity:1}
.f-sok .knapp{min-height:58px;padding:0 28px;font-size:1.08rem}
.f-snar{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px}
.f-snar a,.f-snar button{display:inline-flex;align-items:center;gap:8px;min-height:44px;padding:0 14px;border:0;border-radius:13px;background:rgba(252,253,252,.62);font-size:1rem;font-weight:500;text-decoration:none;cursor:pointer}
.f-snar a:hover,.f-snar button:hover{background:#fff}
.f-snar .naer{background:var(--blekk);color:#fff}
.f-snar .naer:hover{background:#12463F}
.f-snar .akutt{background:var(--rodlys,#F9E4DF);color:var(--akutt-fg)}
.f-note{margin-top:12px;font-size:.92rem;color:#24504A;min-height:1.5em}
.f-scene{position:relative}
.f-scene canvas{position:absolute;inset:0;width:100%;height:100%;opacity:0;transition:opacity .4s}
.f-hero.klar canvas{opacity:1}
.f-hero.klar .f-still{opacity:0;transition:opacity .4s .6s}
.f-ark{position:absolute;container-type:size;pointer-events:none}
.f-still{display:block;width:100%;height:100%}
.f-byer{--ark:1cqw;position:absolute;inset:0;margin:0;list-style:none;transition:opacity .3s}
.f-byer li{position:absolute;left:var(--x);top:var(--y);white-space:nowrap;font-size:.92rem;line-height:1;pointer-events:auto}
.f-byer li{width:0;height:0}
.f-byer li::before{content:"";position:absolute;left:5px;top:0;width:calc(var(--l)*var(--ark) - 5px);height:1px;background:linear-gradient(90deg,rgba(10,46,42,.8),rgba(10,46,42,.3))}
.f-byer .v::before{left:auto;right:5px;background:linear-gradient(270deg,rgba(10,46,42,.8),rgba(10,46,42,.3))}
.f-byer a{position:absolute;left:0;top:0;display:inline-flex;align-items:center;min-height:30px;padding:0 6px;font-weight:560;text-decoration:none;transform:translate(calc(var(--l)*var(--ark)),-50%)}
.f-byer .v a{transform:translate(calc(-100% - var(--l)*var(--ark)),-50%)}
.f-byer a span{margin-left:.4em;font-weight:420;color:#24504A}
.f-byer a:hover{text-decoration:underline}
.f-gull{position:absolute;z-index:2;font-size:.92rem;color:#1C433D;display:flex;align-items:center;gap:9px}
.f-gull::before{content:"";width:11px;height:11px;border-radius:50%;background:radial-gradient(circle at 35% 30%,#FFF3D2,#DDAA4B 45%,#8F621B)}
.f-hero.borte .f-byer,.f-hero.borte .f-gull{opacity:0;pointer-events:none;visibility:hidden}
.f-svar{display:none}
.f-hero.har-treff .f-svar{display:block}
.f-hero.har-treff .ingress,.f-hero.har-treff .f-snar{display:none}
.f-hero.har-treff .f-ord h1{font-size:clamp(1.5rem,2.2vw,1.9rem);letter-spacing:-.03em}
.f-treff h2{font-size:clamp(1.7rem,2.8vw,2.5rem)}
.f-treff .lest{color:#24504A;margin-top:6px}
.f-liste{list-style:none;margin-top:14px;border-radius:22px;background:rgba(252,253,252,.94);box-shadow:var(--skygge);overflow:hidden}
.f-liste li{position:relative;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 14px;padding:13px 14px 13px 20px;border-bottom:1px solid var(--strek)}
.f-liste li:last-child{border:0}
.f-liste li.valgt{background:var(--gulllys)}
.f-liste a.navn{font-weight:560;text-decoration:none;line-height:1.3;overflow-wrap:anywhere}
.f-liste a.navn::after{content:"";position:absolute;inset:0}
.f-liste .om{grid-column:1;font-size:.95rem;color:var(--dus)}
.f-liste .om b{font-weight:560;color:var(--blekk)}
.f-liste .ring{position:relative;z-index:1;grid-row:1/3;grid-column:2;align-self:center;display:inline-flex;align-items:center;gap:7px;min-height:44px;padding:0 13px;border-radius:12px;background:var(--mint1);font-weight:540;text-decoration:none;white-space:nowrap}
.f-liste .ring:hover{background:var(--blekk);color:#fff}
.f-videre{display:flex;flex-wrap:wrap;gap:10px;margin-top:16px;align-items:center}
.f-kartord{position:absolute;z-index:3;left:0;top:0;transform:translate(-50%,calc(-100% - 14px));background:var(--blekk);color:#fff;font-size:.95rem;font-weight:520;line-height:1.25;padding:9px 13px;border-radius:12px;pointer-events:none;max-width:260px;text-align:center}
@media(min-width:900px){
  .f-hero{min-height:calc(min(100svh,960px) - 72px);display:grid;align-items:center}
  .f-inn{width:100%;padding-block:36px 64px}
  .f-ord,.f-treff{max-width:620px;width:47%}
  .f-hero{align-content:center}
  .f-hero.har-treff{align-content:start}
  .f-hero.har-treff .f-inn:first-child{padding-bottom:0}
  .f-svar{padding-top:26px}
  .f-hero.har-treff .f-scene::after{content:"";position:absolute;inset:0 42% 0 0;background:linear-gradient(90deg,rgba(228,239,234,.96) 46%,rgba(228,239,234,0));pointer-events:none}
  .f-scene{position:absolute;inset:0}
  .f-ark{height:101%;aspect-ratio:1900/1500;top:-4.6%;left:74%;transform:translateX(-48%)}
  .f-gull{left:max(var(--ramme),calc((100vw - 1440px)/2 + var(--ramme)));bottom:62px}
  .f-scene .zoom{right:max(var(--ramme),calc((100vw - 1440px)/2 + var(--ramme)));top:28px}
  .f-hero:not(.har-treff) .f-scene .zoom{right:auto;top:auto;left:calc(max(var(--ramme),calc((100vw - 1440px)/2 + var(--ramme))) + 268px);bottom:50px}
}
@media(max-width:899px){
  .f-inn{padding-top:18px}
  .f-byer{--ark:1.727cqw}
  .f-byer li{left:var(--hx);top:var(--hy)}
  .f-scene{height:138vw;max-height:980px;margin-top:-6px}
  .f-ark{height:101%;aspect-ratio:1100/1500;top:-9.5%;left:50%;transform:translateX(-48%)}
  .f-gull{left:0;right:0;justify-content:center;bottom:42px}
  .f-hero:not(.har-treff):has(.zoom){padding-bottom:76px}
  .f-hero:not(.har-treff) .f-scene .zoom{right:auto;top:auto;left:50%;bottom:-24px;transform:translateX(-50%);white-space:nowrap}
  .f-hero.har-treff .f-scene{height:min(76vw,340px);margin:18px var(--ramme) 0;border-radius:24px;overflow:hidden;background:linear-gradient(158deg,#E3EFEA,#A6CDC0)}
  .f-treff{padding:22px 0 48px}
  .f-byer li{font-size:.86rem}
}
@media(min-width:560px) and (max-width:899px){.f-scene{height:104vw}}

.f-del{max-width:1440px;margin:0 auto;padding:clamp(56px,8vw,128px) var(--ramme)}
.f-del>h2,.f-h2{font-size:clamp(2.1rem,4.5vw,4rem);line-height:1;letter-spacing:-.036em}
.f-akutt{position:relative;z-index:3;max-width:1312px;margin:-34px auto 0;width:calc(100% - 2*var(--ramme));background:var(--porselen);border-radius:30px;box-shadow:var(--skygge);padding:clamp(24px,3.4vw,46px);display:grid;gap:18px 56px}
.f-akutt h2{font-size:clamp(1.9rem,3.4vw,3rem);line-height:1}
.f-akutt p{max-width:62ch;color:var(--g700)}
.f-akutt p a{font-weight:600;white-space:nowrap}
.f-akutt .valg{display:flex;flex-wrap:wrap;gap:10px;margin-top:20px}
.f-akutt .valg .nod{background:var(--akutt-bg);color:var(--akutt-fg);box-shadow:none}
.f-akutt .valg .nod:hover{background:var(--akutt-fg);color:#fff}
@media(min-width:900px){.f-akutt{grid-template-columns:minmax(0,.62fr) minmax(0,1fr);align-items:start}}
@media(max-width:899px){.f-akutt{margin-top:-22px;border-radius:24px}.f-akutt .knapp{flex:1 1 100%}}

.f-spes{display:grid;gap:8px 72px;grid-template-columns:minmax(0,1fr)}
.f-spes .ing{font-size:1.15rem;color:var(--dus);margin-top:14px}
.f-tann{position:relative;align-self:start}
.f-tann .scene{position:relative;aspect-ratio:1;border-radius:36px;background:radial-gradient(90% 80% at 32% 18%,#F2F8F5,#C9E0D6 62%,#A8CDC0);overflow:hidden;touch-action:pan-y;cursor:grab}
.f-tann .scene:active{cursor:grabbing}
.f-tann .scene img,.f-tann .scene canvas{position:absolute;inset:0;width:100%;height:100%}
.f-tann .scene canvas{opacity:0}
.f-tann.klar .scene canvas{opacity:1}
.f-tann.klar .scene img{opacity:0}
.f-tann .dra{display:none;margin-top:12px;align-items:center;gap:16px;font-size:.95rem;color:var(--dus)}
.f-tann.klar .dra{display:flex}
.f-tann .dra span{white-space:nowrap}
.f-tann input{flex:1;min-width:0;height:44px;appearance:none;-webkit-appearance:none;background:none;cursor:pointer}
.f-tann input::-webkit-slider-runnable-track{height:3px;border-radius:3px;background:linear-gradient(90deg,#E9BF6B,#C08A2F)}
.f-tann input::-moz-range-track{height:3px;border-radius:3px;background:linear-gradient(90deg,#E9BF6B,#C08A2F)}
.f-tann input::-webkit-slider-thumb{-webkit-appearance:none;width:28px;height:28px;margin-top:-12.5px;border-radius:50%;background:radial-gradient(circle at 34% 28%,#fff,#EEF5F2 55%,#C9DDD5);box-shadow:0 0 0 1px rgba(10,46,42,.2),0 5px 12px -4px rgba(10,46,42,.6)}
.f-tann input::-moz-range-thumb{width:28px;height:28px;border:0;border-radius:50%;background:radial-gradient(circle at 34% 28%,#fff,#EEF5F2 55%,#C9DDD5);box-shadow:0 0 0 1px rgba(10,46,42,.2),0 5px 12px -4px rgba(10,46,42,.6)}
.f-fag{border-top:1px solid var(--strek);margin-top:clamp(20px,3vw,38px)}
.f-fag details{border-bottom:1px solid var(--strek)}
.f-fag summary{list-style:none;cursor:pointer;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:0 16px;align-items:baseline;padding:15px 0;min-height:60px}
.f-fag summary::-webkit-details-marker{display:none}
.f-fag summary b{font-size:clamp(1.22rem,2vw,1.62rem);line-height:1.15;font-weight:540;font-stretch:112%;letter-spacing:-.024em}
.f-fag summary span{font-size:.98rem;color:var(--dus)}
.f-fag summary:hover b{text-decoration:underline;text-decoration-thickness:1.5px;text-underline-offset:.16em}
.f-fag details[open] summary span{color:var(--gulldyp);font-weight:560}
.f-fag details>div{padding:0 0 22px;max-width:60ch;color:var(--g700)}
.f-fag details .knapp{margin-top:16px}
@media(max-width:560px){.f-fag summary{grid-template-columns:minmax(0,1fr)}}
@media(min-width:1000px){.f-spes{grid-template-columns:minmax(0,1fr) minmax(0,1.02fr)}.f-tann{grid-row:1/3;position:sticky;top:96px}.f-tann .scene{max-height:calc(100vh - 190px);width:100%}}
@media(max-width:999px){.f-tann{position:sticky;top:62px;z-index:4;margin:18px calc(-1*var(--ramme)) 0;padding:8px var(--ramme) 4px;background:var(--mint1)}.f-tann .scene{aspect-ratio:auto;height:min(40svh,330px);border-radius:26px}.f-tann .scene img,.f-tann .scene canvas{object-fit:contain}.f-tann .dra{margin-top:0}}

.f-lys{background:linear-gradient(180deg,var(--mint2),#C5DDD4)}
.f-kort{display:grid;gap:36px 72px;grid-template-columns:minmax(0,1fr)}
.f-kort dl{border-top:1px solid var(--strek)}
.f-kort dl>div{padding:18px 0;border-bottom:1px solid var(--strek);display:grid;gap:4px 28px}
.f-kort dt{font-weight:560;font-size:1.1rem}
.f-kort dd{color:var(--g700);max-width:56ch}
.f-kort .eks{align-self:start}
.f-kort .eks .kk{padding:clamp(22px,3vw,36px);border-radius:28px;box-shadow:0 1px 0 #fff inset,0 50px 80px -46px rgba(10,46,42,.6),0 4px 14px rgba(10,46,42,.05)}
.f-kort .eks .kk:hover{transform:none}
.f-kort .eks strong{display:block;font-size:clamp(1.4rem,2.4vw,2rem);font-stretch:112%;font-weight:560;letter-spacing:-.026em;line-height:1.1}
.f-kort .eks .ring{min-height:52px;background:var(--mint1)}
@media(min-width:1000px){.f-kort{grid-template-columns:minmax(0,1fr) minmax(0,1.05fr)}.f-kort dl>div{grid-template-columns:200px minmax(0,1fr)}}

.f-fylker{list-style:none;display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr));gap:0 48px;margin-top:clamp(24px,3.4vw,48px)}
.f-fylker a{display:flex;align-items:baseline;justify-content:space-between;gap:14px;padding:13px 0 12px;min-height:56px;text-decoration:none;background:linear-gradient(90deg,#E3B45C,#BE8A30) 0 100%/var(--b) 3px no-repeat,linear-gradient(var(--strek),var(--strek)) 0 100%/100% 1px no-repeat;transition:background-size .3s}
.f-fylker b{font-size:1.32rem;font-weight:540;font-stretch:112%;letter-spacing:-.022em}
.f-fylker a:hover b{text-decoration:underline;text-decoration-thickness:1.5px;text-underline-offset:.16em}
.f-fylker span{color:var(--dus)}
@media(max-width:560px){.f-fylker{grid-template-columns:1fr 1fr;gap:0 22px}.f-fylker b{font-size:1.06rem}.f-fylker a{gap:6px;min-height:50px}.f-sok input{font-size:1rem;padding:0 4px 0 13px}.f-sok .knapp{padding:0 20px}}
.f-byliste{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px}
.f-del h3.liten{margin-top:44px;font-size:1.3rem}

.f-par{display:grid;gap:20px;max-width:1440px;margin:0 auto;padding:0 var(--ramme) clamp(48px,7vw,104px)}
.f-par section{border-radius:32px;padding:clamp(28px,3.6vw,54px);position:relative;overflow:hidden}
.f-par h2{font-size:clamp(1.9rem,3.2vw,2.9rem);line-height:1.02}
.f-par p{margin-top:14px;max-width:46ch}
.f-ai{background:var(--blekk);color:#CFE1DA}
.f-ai h2{color:#fff}
.f-ai .adr{display:flex;flex-wrap:wrap;gap:8px;margin-top:26px}
.f-ai code{display:flex;align-items:center;min-height:50px;padding:0 18px;border-radius:15px;background:rgba(255,255,255,.1);color:#fff;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.95rem;overflow-wrap:anywhere}
.f-ai .knapp{background:rgba(255,255,255,.14)}
.f-ai .knapp:hover{background:rgba(255,255,255,.24)}
.f-ai .knapp.lys{background:var(--porselen);color:var(--blekk)}
.f-speil{background:linear-gradient(150deg,#DDEBE5,#A9CFC2);min-height:400px}
.f-speil>*{position:relative;max-width:min(47%,400px)}
.f-speil img{position:absolute;right:0;bottom:0;width:min(57%,500px);max-width:none;height:auto;transform:translate(3%,16%)}
.f-speil form{display:flex;flex-wrap:wrap;gap:8px;margin-top:26px}
.f-speil input{flex:1 1 100%;min-width:0;min-height:54px;border:0;border-radius:15px;padding:0 18px;background:#fff;box-shadow:var(--skygge)}
.f-speil .knapp{min-height:54px}
@media(min-width:1000px){.f-par.to{grid-template-columns:minmax(0,1fr) minmax(0,1.3fr)}}
@media(max-width:640px){.f-par .f-speil{padding-bottom:290px}.f-speil>*{max-width:none}.f-speil img{width:86%;transform:translate(0,14%)}}

.f-tall{border-top:1px solid var(--strek);border-bottom:1px solid var(--strek);max-width:1312px;margin:0 auto clamp(48px,6vw,88px);width:calc(100% - 2*var(--ramme))}
.f-tall>summary{cursor:pointer;min-height:64px;display:flex;align-items:center;gap:12px;font-weight:520;list-style:none}
.f-tall>summary::-webkit-details-marker{display:none}
.f-tall>summary::after{content:"";margin-left:auto;width:10px;height:10px;border:solid currentColor;border-width:0 2px 2px 0;transform:rotate(45deg) translate(-3px,-3px);transition:transform .2s}
.f-tall[open]>summary::after{transform:rotate(225deg) translate(-3px,-3px)}
.proof-inner{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:22px 28px;padding:6px 0 18px}
.proof-val{font-size:1.8rem;font-weight:560;font-stretch:112%;letter-spacing:-.03em;line-height:1.1}
.proof-lbl{margin-top:4px}.proof-period,.proof-note{font-size:.92rem;color:var(--dus)}
.proof-note{padding-bottom:26px;max-width:110ch}
`;

function noticeHtml(): string {
  const { text, phones } = DENTAL_EMERGENCY_NOTICE;
  const numbers = new RegExp(`(${phones.map((p) => p.number).join("|")})`);
  return text.split(numbers).map((part) => {
    const phone = phones.find((p) => p.number === part);
    return phone ? `<a href="tel:${phone.tel}">${esc(part)}</a>` : esc(part);
  }).join("");
}

export function dentalForsideV2(p: ForsideParts): string {
  const wide = porselenUrl("norge-bred.webp");
  const wideSmall = porselenUrl("norge-bred-liten.webp");
  const tall_ = porselenUrl("norge-hoy.webp");
  const tallSmall = porselenUrl("norge-hoy-liten.webp");
  const mirror = porselenUrl("speil.webp");
  const last = String(TANN_RUTER - 1).padStart(2, "0");
  const frame = (slug: string, n: string) => porselenUrl(`${slug}-${n}.webp`);
  const first = p.specialties[0]!;
  const most = Math.max(1, ...p.fylker.map((f) => f.count));
  const names = KARTNAVN.map((k) => ({ ...k, count: p.countOf(k.slug) })).filter((k) => k.count > 0);
  const clinics = isDentalForKlinikkerEnabled();
  // The words the script uses, «%» for a number.
  const words = {
    tilbake: T.treff.tilbake, leter: T.treff.leter, feil: T.treff.feil, ingen: T.treff.ingen, ingenHjelp: T.treff.ingenHjelp, en: T.treff.en,
    flere: T.treff.flere("%"), alle: T.treff.alle("%"), kart: T.treff.kart("%", "%"),
    posisjon: T.naer.leter, nektet: T.naer.nektet, naermest: T.naer.tittel, luftlinje: T.naer.luftlinje, naerNote: T.naer.note,
  };

  return `
<main id="innhold">
  <section class="f-hero" id="kart" aria-label="Søk etter tannlege">
    <div class="f-inn"><div class="f-ord">
      <h1>Finn riktig tannlege for deg</h1>
      <p class="ingress">${esc(T.forsiden.ingress(tall(p.total))).replace("Helfo-avtale", `<span style="white-space:nowrap">Helfo-avtale</span>`)}</p>
      <form class="f-sok" action="/sok" method="get" role="search" aria-label="Søk etter tannlege">
        <label for="hero-q" class="skjult">Søk etter tannlege, poststed eller by</label>
        <input id="hero-q" name="q" type="search" placeholder="${T.forsiden.felt}" autocomplete="off" enterkeyhint="search">
        <button type="submit" class="knapp gull">${T.forsiden.sok}</button>
      </form>
      <div class="f-snar">
        <button type="button" class="naer" hidden>${T.naer.knapp}</button>
        ${p.places.map((l) => `<a href="${esc(l.href)}"${l.href.startsWith("/sted/") ? ` data-sted="${esc(l.href.slice(6))}"` : ` data-sok="${esc(l.label)}"`}>${esc(l.label)}</a>`).join("")}
        <a href="/sok?akutt=1" class="akutt">${T.meny.akutt}</a>
      </div>
      <p class="f-note" role="status"></p>
    </div></div>
    <div class="f-scene">
      <div class="f-ark">
        ${wide && tall_ ? `<picture><source media="(max-width:899px)" srcset="${tallSmall} 720w, ${tall_} 1100w" sizes="92vw"><img class="f-still" src="${wide}" srcset="${wideSmall} 1140w, ${wide} 1900w" sizes="(min-width:1500px) 1300px, 88vw" width="1900" height="1500" alt="Norge som et kart i hvitt porselen, med gull der klinikkene er" fetchpriority="high"></picture>` : ""}
      </div>
      <canvas aria-hidden="true"></canvas>
      <div class="f-ark"><ul class="f-byer">${names.map((k) => `<li${k.left ? ` class="v"` : ""} style="--x:${k.bred[0]}%;--y:${k.bred[1]}%;--hx:${k.hoy[0]}%;--hy:${k.hoy[1]}%;--l:${k.line}"><a href="/sted/${k.slug}" data-sted="${k.slug}">${esc(k.name)}<span>${tall(k.count)}</span></a></li>`).join("")}</ul></div>
      <p class="f-gull">${T.forsiden.gull}</p>
      ${dentalV2GatekartButton({ tittel: DENTAL_GATEKART_TEKST.tittel })}
      <div class="f-kartord" hidden></div>
    </div>
    <div class="f-inn f-svar"><div class="f-treff" aria-live="polite"></div></div>
  </section>

  <section class="f-akutt" aria-labelledby="akutt-t">
    <h2 id="akutt-t">${T.akutt.tittel}</h2>
    <div>
      <p>${noticeHtml()}</p>
      <div class="valg">
        <a class="knapp" href="tel:116117">${IKON.ring}${T.akutt.legevakt}, 116 117</a>
        <a class="knapp nod" href="tel:113">${T.akutt.nod}</a>
        <a class="knapp lys" href="/sok?akutt=1">${T.akutt.klinikker}</a>
      </div>
    </div>
  </section>

  <section class="f-del f-spes" id="spesialister" aria-labelledby="spes-t">
    <div><h2 class="f-h2" id="spes-t">${T.spesialister.tittel}</h2><p class="ing">${T.spesialister.ingress}</p></div>
    <div class="f-tann" data-ruter="${TANN_RUTER}">
      <div class="scene">${frame(first.slug, last) ? `<img src="${frame(first.slug, last)}" alt="Tenner i porselen, med gull på det spesialisten behandler" width="640" height="640" loading="lazy" decoding="async">` : ""}<canvas width="640" height="640" aria-hidden="true"></canvas></div>
      <label class="dra"><span>${T.spesialister.dra}</span><input type="range" min="0" max="${TANN_RUTER - 1}" value="${TANN_RUTER - 1}" step="1"></label>
    </div>
    <div class="f-fag">
      ${p.specialties.map((s, i) => {
        const [trouble, title, whom] = T.spesialister.rader[s.slug] ?? [s.name, "", s.name];
        const frames = Array.from({ length: TANN_RUTER }, (_, n) => frame(s.slug, String(n).padStart(2, "0"))).filter(Boolean);
        return `<details name="fag"${i === 0 ? " open" : ""} data-ruter="${frames.map((u) => u!.slice(u!.lastIndexOf("/") + 1)).join(" ")}"><summary><b>${esc(trouble)}</b><span>${esc(title)}</span></summary><div><p>${esc(s.text)}</p><a class="knapp" href="/spesialitet/${esc(s.slug)}">${esc(T.spesialister.se(whom))}</a></div></details>`;
      }).join("\n      ")}
    </div>
  </section>

  <div class="f-lys"><section class="f-del f-kort" aria-labelledby="kort-t">
    <h2 class="f-h2" id="kort-t" style="grid-column:1/-1">${T.kort.tittel}</h2>
    <div class="eks" aria-hidden="true"><div class="kk">
      <div><strong>Eksempel Tannklinikk</strong><div class="sted">Storgata 1, Stedet</div>
      <div class="merker"><span class="badge badge-open">Åpent nå</span><span class="badge badge-verified">Verifisert</span><span class="badge">Helfo-avtale</span><span class="badge badge-akutt">Tar imot akuttpasienter</span></div></div>
      <span class="ring">${IKON.ring}00 00 00 00</span></div></div>
    <div><dl>${T.kort.rader.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>
    <p style="margin-top:20px;color:var(--g700)">${esc(T.forsiden.gratis)} <a href="/proveniens">${T.kort.kilder}</a></p></div>
  </section></div>

  <section class="f-del" id="fylker" aria-labelledby="fylker-t">
    <h2 id="fylker-t">${T.steder.tittel}</h2>
    <ul class="f-fylker">${p.fylker.map((f) => `<li><a href="${esc(f.href)}" style="--b:${Math.max(2, Math.round((f.count / most) * 100))}%"><b>${esc(f.name)}</b><span>${tall(f.count)}<span class="skjult"> klinikker</span></span></a></li>`).join("")}</ul>
    ${p.steder.length ? `<h3 class="liten">${T.steder.byer}</h3><div class="f-byliste">${p.steder.map((s) => `<a class="spec-chip" href="${esc(s.href)}">${esc(s.name)}</a>`).join("")}</div>` : ""}
  </section>

  <div class="f-par${clinics ? " to" : ""}">
    <section class="f-ai" aria-labelledby="ai-t"><h2 id="ai-t">${T.assistent.tittel}</h2><p>${T.assistent.tekst}</p>
      <div class="adr"><code>${esc(p.mcpUrl)}</code><button type="button" class="knapp" data-kopier="${esc(p.mcpUrl)}" data-kopiert="${T.assistent.kopiert}" hidden>${T.assistent.kopier}</button><a class="knapp lys" href="/guide-tannlege-ai">${T.assistent.knapp}</a></div></section>
    ${clinics ? `<section class="f-speil" aria-labelledby="speil-t"><h2 id="speil-t">${T.klinikkbaand.tittel}</h2><p>${T.klinikkbaand.tekst}</p>
      <form action="${DENTAL_FOR_KLINIKKER_FINN_PATH}" method="get"><label class="skjult" for="speil-q">${T.klinikkbaand.felt}</label><input id="speil-q" name="klinikk" type="search" placeholder="${T.klinikkbaand.felt}" autocomplete="off"><button class="knapp" type="submit">${T.klinikkbaand.knapp}</button></form>
      ${mirror ? `<img src="${mirror}" alt="" width="900" height="900" loading="lazy" decoding="async">` : ""}</section>` : ""}
  </div>

  <details class="f-tall"><summary>${T.tall.tittel}</summary>${p.traffic}</details>
</main>${dentalV2GatekartWords()}<script type="application/json" id="f-tekst">${serializeJsonForScript(words)}</script>${dentalV2Script("forside")}`;
}
