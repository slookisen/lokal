/**
 * The look of Finn-tannlege's new pages: porcelain, gold and a mint surface.
 * The first part restyles what every page already has (the classes and the
 * variables of DENTAL_CSS in dental-seo.ts), so a page one reads gets the new
 * look with its markup as it was. The second part is new: nav, footer, cards,
 * lists with the map, the profile. The front page and /for-klinikker add
 * their own (dental-v2-forside.ts, dental-for-klinikker.ts).
 *
 * Contrast (WCAG 2.2 AA) is checked for every pair in dental-v2.test.ts.
 */
export const DENTAL_V2_FARGER = {
  blekk: "#0A2E2A", dus: "#3C5C56", mint1: "#E9F2EE", mint2: "#D3E6DE", mint3: "#B4D4C9", porselen: "#FCFDFC",
  gull: "#D8A648", gulldyp: "#74500F", gulllys: "#F6E9CB", rod: "#8E2A1C", rodlys: "#F9E4DF",
} as const;
const F = DENTAL_V2_FARGER;

export function dentalV2Css(fontUrl: string | null): string {
  return `
<style>
${fontUrl ? `@font-face{font-family:"Porselen Sans";src:url("${fontUrl}") format("woff2");font-weight:380 700;font-stretch:100% 115%;font-display:swap}` : ""}
@font-face{font-family:"Porselen Reserve";src:local("Arial");size-adjust:101%;ascent-override:98%;descent-override:26%}
*{margin:0;padding:0;box-sizing:border-box}
:root{
  --blekk:${F.blekk};--dus:${F.dus};--mint1:${F.mint1};--mint2:${F.mint2};--mint3:${F.mint3};--porselen:${F.porselen};
  --gull:${F.gull};--gulldyp:${F.gulldyp};--gulllys:${F.gulllys};--strek:rgba(10,46,42,.14);
  --skygge:0 1px 0 #fff inset,0 1px 2px rgba(10,46,42,.06),0 18px 36px -22px rgba(10,46,42,.34);
  --ramme:clamp(18px,4.4vw,64px);
  --teal-700:${F.blekk};--teal-800:#12463F;--teal-400:${F.gulldyp};--navy:${F.blekk};--section-bg:${F.mint1};
  --helfo-bg:${F.mint2};--helfo-fg:${F.blekk};--akutt-bg:${F.rodlys};--akutt-fg:${F.rod};
  --g50:#F4F9F7;--g100:${F.mint1};--g200:rgba(10,46,42,.14);--g500:${F.dus};--g700:#25453F;--white:${F.porselen};
  --r-sm:12px;--r-md:16px;--r-lg:22px;--shadow-sm:var(--skygge);--shadow-md:var(--skygge);
}
html{scroll-behavior:smooth;scroll-padding-top:88px;-webkit-text-size-adjust:100%}
body{font-family:"Porselen Sans","Porselen Reserve",system-ui,sans-serif;font-size:1.0625rem;font-weight:400;line-height:1.6;color:var(--blekk);background:var(--mint1);-webkit-font-smoothing:antialiased;display:flex;flex-direction:column;min-height:100vh;overflow-x:clip}
main{flex:1 0 auto}
a{color:var(--blekk);text-decoration:underline;text-decoration-color:rgba(10,46,42,.35);text-decoration-thickness:1px;text-underline-offset:.2em}
a:hover{text-decoration-color:currentColor}
h1,h2,h3,.section-title,.profile-name{font-stretch:112%;font-weight:560;letter-spacing:-.026em;line-height:1.08;text-wrap:balance;color:var(--blekk)}
p,li,dd{text-wrap:pretty}
button,input,select,textarea{font:inherit;color:inherit}
:focus-visible{outline:3px solid var(--blekk);outline-offset:3px;border-radius:6px}
::selection{background:var(--gull);color:var(--blekk)}
.skjult{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.hopp{position:absolute;left:12px;top:-80px;z-index:300;background:var(--blekk);color:#fff;padding:12px 18px;border-radius:12px}
.hopp:focus{top:10px}

/* NAV */
.topp{position:sticky;top:0;z-index:100;background:color-mix(in srgb,var(--mint1) 88%,transparent);backdrop-filter:blur(14px) saturate(1.2);-webkit-backdrop-filter:blur(14px) saturate(1.2)}
.topp-in{max-width:1440px;margin:0 auto;padding:0 var(--ramme);height:72px;display:flex;align-items:center;gap:32px}
.merke{display:flex;align-items:center;gap:10px;font-stretch:112%;font-weight:620;font-size:1.16rem;letter-spacing:-.02em;text-decoration:none;min-height:44px;margin-right:auto}
.merke svg{width:30px;height:30px;flex:none}
.topp-lenker{display:flex;gap:4px;align-items:center}
.topp-lenker a{display:flex;align-items:center;min-height:44px;padding:0 14px;border-radius:12px;font-size:.98rem;font-weight:480;text-decoration:none}
.topp-lenker a:hover{background:rgba(10,46,42,.07)}
.topp-lenker a.for{margin-left:8px;box-shadow:inset 0 0 0 1px var(--strek)}
.meny{display:none}
@media(max-width:860px){
  .topp-in{height:62px;gap:12px}
  .topp-lenker{display:none}
  .meny{display:block}
  .meny>summary{display:flex;align-items:center;gap:10px;min-height:44px;padding:0 4px 0 14px;font-weight:540;cursor:pointer;list-style:none;border-radius:12px}
  .meny>summary::-webkit-details-marker{display:none}
  .meny>summary i{position:relative;width:20px;height:12px;border-block:2px solid currentColor;transition:border-color .15s}
  .meny>summary i::before,.meny>summary i::after{content:"";position:absolute;left:0;right:0;top:3px;height:2px;background:currentColor;opacity:0;transition:transform .2s,opacity .1s}
  .meny[open]>summary i{border-color:transparent}
  .meny[open]>summary i::before{opacity:1;transform:rotate(45deg)}
  .meny[open]>summary i::after{opacity:1;transform:rotate(-45deg)}
  .meny-ark{position:absolute;left:0;right:0;top:62px;background:var(--mint1);padding:6px var(--ramme) 26px;box-shadow:0 30px 40px -20px rgba(10,46,42,.35);border-top:1px solid var(--strek);max-height:calc(100dvh - 62px);overflow-y:auto;overscroll-behavior:contain}
  .meny-ark a{display:flex;align-items:center;min-height:58px;font-stretch:112%;font-weight:520;font-size:1.4rem;letter-spacing:-.02em;text-decoration:none;border-bottom:1px solid var(--strek)}
}
@media(max-width:899px) and (max-height:500px){.meny-ark{display:grid;grid-template-columns:1fr 1fr;gap:0 32px}.meny-ark a{min-height:52px;font-size:1.2rem}}

/* WHAT EVERY PAGE HAS HAD */
.container{width:100%;max-width:1180px;margin:0 auto;padding:0 var(--ramme)}
.section{padding:72px 0}.section-alt{background:var(--mint2)}
.section-title{font-size:clamp(1.5rem,2.6vw,2.1rem);margin-bottom:10px}
.section-sub{color:var(--dus);margin-bottom:28px}
.badge{display:inline-flex;align-items:center;gap:5px;min-height:28px;padding:2px 11px;border-radius:9px;font-size:.86rem;font-weight:520;background:var(--mint1);color:var(--blekk)}
.badge-verified{background:var(--gulllys);color:var(--gulldyp)}
.badge-akutt{background:var(--akutt-bg);color:var(--akutt-fg)}
.badge-open{background:var(--blekk);color:#fff}
.badge-closed{background:transparent;color:var(--dus);box-shadow:inset 0 0 0 1px var(--strek)}
.badge-chain{background:transparent;box-shadow:inset 0 0 0 1px var(--strek)}
.btn-primary,.btn-secondary,.knapp{display:inline-flex;align-items:center;justify-content:center;gap:9px;min-height:50px;padding:0 24px;border:0;border-radius:15px;font-weight:560;font-size:1rem;text-decoration:none;cursor:pointer;transition:transform .15s,background .15s,box-shadow .15s}
.btn-primary,.knapp{background:var(--blekk);color:#fff;box-shadow:inset 0 1px 0 rgba(255,255,255,.16)}
.btn-primary:hover,.knapp:hover{background:#12463F;color:#fff}
.btn-secondary,.knapp.lys{background:var(--porselen);color:var(--blekk);box-shadow:inset 0 0 0 1px var(--strek)}
.btn-secondary:hover,.knapp.lys:hover{background:#fff;box-shadow:inset 0 0 0 1.5px var(--blekk)}
.knapp.gull{background:linear-gradient(178deg,#E9BF6B,#D5A145 62%,#C68F33);color:var(--blekk);box-shadow:inset 0 1px 0 rgba(255,255,255,.55),0 10px 22px -12px rgba(116,80,15,.75)}
.knapp.gull:hover{background:linear-gradient(178deg,#F0CB7E,#DBA94F 62%,#CC963A);color:var(--blekk)}
.btn-primary:active,.btn-secondary:active,.knapp:active{transform:translateY(1px)}
.result-meta{color:var(--dus);margin:0 0 14px}
.empty-state{padding:56px 0;text-align:left}
.empty-state h1,.empty-state h3{font-size:clamp(1.8rem,4vw,2.8rem);margin-bottom:12px}
.empty-state p{color:var(--dus);max-width:52ch}
.empty-state>div{justify-content:flex-start!important}
.pagination{display:flex;flex-wrap:wrap;gap:6px;margin:34px 0}
.page-btn{display:inline-flex;align-items:center;justify-content:center;min-width:46px;min-height:46px;padding:0 14px;border-radius:13px;text-decoration:none;font-weight:500}
.page-btn:hover{background:var(--porselen)}
.page-btn.active{background:var(--blekk);color:#fff}
.page-gap{display:inline-flex;align-items:center;padding:0 4px;color:var(--dus)}
.section-box{background:var(--porselen);border-radius:var(--r-lg);box-shadow:var(--skygge);padding:clamp(20px,2.6vw,32px);margin-bottom:18px}
.section-box h1{font-size:1.6rem;margin-bottom:12px}
main>.container>h1[style]{font-size:clamp(2.2rem,5vw,3.7rem)!important;font-weight:540!important;line-height:1.02;margin-bottom:14px!important}
.section-box h2{font-size:1.32rem;margin-bottom:14px}
.info-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:18px 28px}
.info-item{min-width:0}
.info-label{font-size:.9rem;color:var(--dus)}
.info-value{font-weight:500;overflow-wrap:anywhere}
.hours-table{width:100%;border-collapse:collapse}
.hours-table td{padding:7px 0;border-bottom:1px solid var(--strek)}
.hours-table tr:last-child td{border:0}
.hours-table td:first-child{color:var(--dus)}
.spec-list{display:flex;flex-wrap:wrap;gap:8px}
.spec-tag,.spec-chip{display:inline-flex;align-items:center;gap:6px;min-height:44px;padding:0 16px;border-radius:13px;background:var(--porselen);box-shadow:inset 0 0 0 1px var(--strek);font-size:.98rem;font-weight:480;text-decoration:none}
.section-box .spec-tag{background:var(--mint1);box-shadow:none}
a.spec-tag:hover,.spec-chip:hover{box-shadow:inset 0 0 0 1.5px var(--blekk);background:#fff}
.disclaimer{font-size:.92rem;color:var(--dus);margin-top:22px}
.helfo-box{background:var(--mint2);border-radius:var(--r-lg);padding:26px 28px;margin:30px 0}
.helfo-box h3,.akutt-banner h3{font-size:1.2rem;margin-bottom:8px}
.akutt-banner{background:var(--akutt-bg);border-radius:var(--r-lg);padding:22px 26px;color:#5B1A10}
.akutt-banner a{color:var(--akutt-fg);font-weight:600}
.akutt-banner.emergency-notice{border-left:0!important;margin-bottom:22px}
.content-page{max-width:820px;margin:0 auto;padding:clamp(36px,6vw,80px) var(--ramme) 90px}
.content-page h1{font-size:clamp(min(2.2rem,8.9vw),5vw,3.7rem);line-height:1.02;margin-bottom:26px}
.content-page h2{font-size:clamp(1.4rem,2.4vw,1.8rem);margin:46px 0 12px}
.content-page h3{font-size:1.16rem;margin:26px 0 8px}
.content-page p,.content-page li{color:var(--g700);margin-bottom:12px;max-width:68ch}
.content-page code{overflow-wrap:anywhere}
.content-page ul,.content-page ol{padding-left:22px;margin-bottom:14px}
.content-page table{width:100%;border-collapse:collapse;font-size:.98rem}
.content-page th,.content-page td{text-align:left;vertical-align:top;padding:12px 14px 12px 0;border-bottom:1px solid var(--strek)}
.content-page a,.section-box a:not(.spec-tag):not(.spec-chip):not(.btn-secondary):not(.knapp){font-weight:500}
.content-page:has(.method-table-wrap){max-width:1240px}
.co-sec{margin-top:48px;padding-top:28px;border-top:1px solid var(--strek)}
.co-facts{display:grid;grid-template-columns:max-content 1fr;gap:8px 22px}.co-facts dt{color:var(--dus)}
@media(max-width:480px){.co-facts{grid-template-columns:1fr;gap:2px}.co-facts dd{margin-bottom:10px}}
input[type=text],input[type=email],input[type=search],textarea,select{background:#fff}
.landing-facts,.landing-faq{margin-bottom:22px}

/* THE HEAD OF A LIST, A PROFILE AND A PAGE OF NOTHING */
.hode{padding:clamp(28px,4.6vw,64px) 0 clamp(20px,3vw,36px)}
.hode h1{font-size:clamp(2.3rem,5.4vw,4.2rem);line-height:1}
.sti{display:flex;flex-wrap:wrap;gap:2px 14px;font-size:.98rem;margin-bottom:14px}
.sti a{display:inline-flex;align-items:center;min-height:32px;color:var(--dus)}
.hode .antall{margin-top:16px;font-size:1.12rem;color:var(--dus)}

/* A LIST WITH ITS MAP */
.todelt{display:grid;grid-template-columns:minmax(0,1fr);gap:28px;max-width:1440px;margin:0 auto;padding:0 var(--ramme) 84px}
.kartflate{position:relative;overflow:hidden;border-radius:26px;background:linear-gradient(158deg,#E3EFEA,#A6CDC0);height:clamp(230px,36vh,330px)}
.kartflate canvas{position:absolute;inset:0;width:100%;height:100%;display:block;opacity:0;transition:opacity .5s}
.kartflate.klar canvas{opacity:1}
.kartflate img{position:absolute;height:128%;top:-10%;left:50%;transform:translateX(-50%);transition:opacity .5s}
.kartflate.klar img{opacity:0;transition:opacity .4s .6s}
.kartflate .note{position:absolute;left:10px;bottom:10px;max-width:min(30ch,calc(100% - 20px));padding:8px 13px 9px;border-radius:14px;background:var(--porselen);box-shadow:0 1px 2px rgba(10,46,42,.1),0 10px 22px -14px rgba(10,46,42,.5);font-size:.84rem;line-height:1.35;color:var(--blekk);text-wrap:balance;pointer-events:none}
.zoom{position:absolute;z-index:4;right:10px;top:10px;display:inline-flex;align-items:center;gap:9px;min-height:46px;padding:0 16px 0 13px;border:0;border-radius:14px;background:var(--porselen);box-shadow:0 1px 2px rgba(10,46,42,.1),0 12px 24px -14px rgba(10,46,42,.6);font-weight:560;font-size:.98rem;cursor:pointer;transition:background .15s,color .15s}
.zoom:hover{background:var(--blekk);color:#fff}
.zoom[hidden]{display:none}
.zoom svg{flex:none}
.trykk{cursor:zoom-in}
@media(min-width:1000px){
  .todelt{grid-template-columns:minmax(0,1.18fr) minmax(0,1fr);gap:44px;align-items:start}
  .todelt>.kartflate{order:2;position:sticky;top:92px;height:min(760px,calc(100vh - 124px))}
}
.clinic-list{display:flex;flex-direction:column;gap:12px}
.kk{position:relative;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px 18px;background:var(--porselen);border-radius:20px;box-shadow:var(--skygge);padding:20px 22px;transition:transform .18s,box-shadow .18s}
.kk:hover,.kk.valgt{box-shadow:0 1px 0 #fff inset,0 0 0 1.5px var(--gull),0 22px 40px -24px rgba(10,46,42,.5)}
.kk h2,.kk h3{font-size:1.22rem;line-height:1.2}
.kk h2 a,.kk h3 a{text-decoration:none}
.kk h2 a::after,.kk h3 a::after{content:"";position:absolute;inset:0;border-radius:20px}
.kk .sted{color:var(--dus)}
.kk .merker{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.kk .fag{position:relative;display:flex;flex-wrap:wrap;gap:0 14px;margin-top:4px;font-size:.95rem}
.kk .fag a{display:inline-flex;align-items:center;min-height:32px}
.kk .ring{position:relative;z-index:1;align-self:start;display:inline-flex;align-items:center;gap:8px;min-height:46px;padding:0 16px;border-radius:13px;background:var(--mint1);font-weight:560;text-decoration:none;white-space:nowrap}
.kk .ring:hover{background:var(--blekk);color:#fff}
@media(max-width:560px){.kk{grid-template-columns:minmax(0,1fr);padding:18px}.kk .ring{justify-self:start;margin-top:6px}}
.kapping{list-style:none}

/* SEARCH */
.btn-call,.btn-book{display:inline-flex;align-items:center;justify-content:center;gap:9px;min-height:54px;padding:0 24px;border-radius:16px;font-weight:560;text-decoration:none}
.btn-call{background:var(--blekk);color:#fff}
.btn-call:hover{background:#12463F}
.btn-book{background:linear-gradient(178deg,#E9BF6B,#D5A145 62%,#C68F33);color:var(--blekk);box-shadow:inset 0 1px 0 rgba(255,255,255,.55),0 10px 22px -12px rgba(116,80,15,.75)}
.btn-book:hover{background:linear-gradient(178deg,#F0CB7E,#DBA94F 62%,#CC963A)}
.pr-gjor .btn-secondary{min-height:54px;border-radius:16px}
.ledd{margin-top:18px;max-width:64ch;font-size:1.1rem;color:var(--g700)}
.filter{margin-top:26px;background:var(--porselen);border-radius:24px;box-shadow:var(--skygge);padding:14px;display:flex;flex-wrap:wrap;gap:12px;align-items:center}
.filter input[type=search],.filter select{min-height:52px;border:0;border-radius:14px;background:var(--mint1);padding:0 16px;min-width:0}
.filter input[type=search]{flex:1 1 260px;font-size:1.1rem}
.filter select{flex:0 1 210px;padding-right:34px;appearance:none;-webkit-appearance:none;background:var(--mint1) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8' fill='none' stroke='%230A2E2A' stroke-width='2'%3E%3Cpath d='m1 1 5 5 5-5'/%3E%3C/svg%3E") no-repeat right 15px center}
.filter .hak{display:inline-flex;align-items:center;gap:9px;min-height:52px;padding:0 14px;border-radius:14px;cursor:pointer}
.filter .hak:hover{background:var(--mint1)}
.filter .hak input{width:20px;height:20px;accent-color:var(--blekk)}
@media(max-width:560px){.filter select{flex:1 1 45%}.filter .knapp{flex:1 1 100%}.filter .hak{flex:1 1 40%;padding:0 6px}}

/* PROFILE */
.pr{display:grid;grid-template-columns:minmax(0,1fr);gap:0;width:100%;max-width:1440px;margin:0 auto;padding:0 var(--ramme) 80px}
.pr-topp{min-width:0;padding:clamp(24px,3.6vw,52px) 0 clamp(22px,2.8vw,40px)}
.pr-topp h1{font-size:clamp(2.1rem,4.7vw,4.1rem);line-height:1.02;overflow-wrap:break-word;hyphens:auto}
.pr-topp .sted{margin-top:12px;font-size:1.15rem;color:var(--dus)}
.pr-topp .merker{display:flex;flex-wrap:wrap;gap:8px;margin-top:18px}
.pr-gjor{display:flex;flex-wrap:wrap;gap:10px;margin-top:26px}
.pr-gjor svg{flex:none}
@media(max-width:480px){.pr-gjor>a{flex:1 1 auto}}
.pr-side{display:flex;flex-direction:column;gap:18px;min-width:0;margin-bottom:18px}
.pr-side .section-box{margin:0}
.pr-side .kartflate{height:300px}
.pr-hoved{min-width:0}
.pr-hoved .section-box>p{max-width:70ch}
@media(min-width:1000px){
  .pr{grid-template-columns:minmax(0,1.42fr) minmax(0,1fr);grid-template-rows:auto 1fr;column-gap:44px;align-items:start}
  .pr-side{grid-column:2;grid-row:1/3;margin:28px 0 0}
  .pr-side .kartflate{height:min(500px,56vh)}
}
.pr .clinic-list .kk{box-shadow:none;background:var(--mint1)}
.pr .clinic-list .kk .ring{background:var(--porselen)}

/* FOOTER */
.bunn{background:var(--blekk);color:#C5D9D2;margin-top:auto}
.bunn a{color:#EAF3EF;text-decoration-color:rgba(234,243,239,.35)}
.bunn-in{max-width:1440px;margin:0 auto;padding:clamp(44px,6vw,84px) var(--ramme) 44px}
.bunn-spalter{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:36px 48px}
@media(max-width:560px){.bunn-spalter{grid-template-columns:1fr 1fr;gap:34px 22px}.bunn-spalter a{padding:4px 0;line-height:1.3}}
@media(max-width:359px){.bunn-spalter{grid-template-columns:1fr}}
.bunn h2{color:#fff;font-size:1.2rem;margin-bottom:10px}
.bunn-spalter a{display:flex;align-items:center;min-height:40px;text-decoration:none}
.bunn-spalter a:hover{text-decoration:underline}
.bunn-nederst{margin-top:44px;padding-top:24px;border-top:1px solid rgba(234,243,239,.18);font-size:.94rem;display:grid;gap:8px}
.bunn-nederst>*{max-width:110ch}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{transition:none!important;animation-duration:.01ms!important}html{scroll-behavior:auto}}
@media print{.topp,.bunn,.kartflate{display:none}body{background:#fff}}
</style>`;
}
