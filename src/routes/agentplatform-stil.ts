/**
 * The styles of agentplatform.no (routes/agentplatform-site.ts). Night at the top of every page, paper below it.
 *
 * The front page's picture has three layers in `.reise`: the still picture of each part of the page (0), the 3D map that
 * takes its place when it is ready (1, src/kart3d/paraply.js), and the words (2). `ap-3d` is on `.reise` while the map
 * is there, `ap-reiser` on <html> while the visitor is on the way to a service (services/paraply-overgang.ts).
 */
import { departureCss } from "../services/paraply-overgang";

export function agentplatformCss(fontUrl: string | null): string {
  return (fontUrl ? `@font-face{font-family:Familjen;src:url("${fontUrl}") format("woff2");font-weight:400 700;font-display:swap}` : "") + BASE + FRONT + PAPER + SUBPAGES + LAST + departureCss();
}

const BASE = `
:root{
  --bg:#eef3f6;--surface:#fff;--ink:#07131f;--ink-2:#2f3f4e;--muted:#536372;--line:#d0dbe3;--focus:#0b62d6;
  --natt:#040b14;--natt-ink:#eef5fa;--natt-2:#bccbd7;--natt-line:rgba(210,232,248,.2);
  --l-rfb:#ffb95e;--l-oa:#ff957a;--l-ft:#54e6d2;
  --kant:max(24px,4.5vw,calc((100vw - 1320px)/2));--ut:cubic-bezier(.2,.7,.2,1);
  color-scheme:light;
}
@media (prefers-color-scheme:dark){:root{
  --bg:#07101a;--surface:#0d1926;--ink:#eaf2f8;--ink-2:#c3d0db;--muted:#8fa0b0;--line:#1c2c3b;--focus:#8cc4ff;color-scheme:dark;
}}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;scroll-behavior:smooth;background:var(--natt)}
body{margin:0;background:var(--bg);color:var(--ink);font:400 18px/1.5 Familjen,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale}
img,svg{display:block;max-width:100%}
a{color:inherit;text-underline-offset:.2em;text-decoration-thickness:1px}
h1,h2,h3{font-weight:600;letter-spacing:-.03em;line-height:1.02;margin:0;text-wrap:balance}
p{margin:0;text-wrap:pretty}
:focus-visible{outline:3px solid var(--focus);outline-offset:3px;border-radius:6px}
.wrap{width:100%;padding-inline:var(--kant)}
.nw{white-space:nowrap}
.sr{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.skip{position:absolute;left:16px;top:-60px;z-index:100;background:#fff;color:#07131f;padding:12px 18px;border-radius:10px;font-weight:600}
.skip:focus{top:12px}

.hdr{position:absolute;inset:0 0 auto;z-index:5;color:var(--natt-ink);--focus:#fff}
.hdr.is-solid{position:relative;background:var(--natt)}
.hdr-in{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:76px}
.brand{display:inline-flex;align-items:center;gap:11px;min-height:44px;text-decoration:none;font-weight:600;font-size:20px;letter-spacing:-.02em}
.brand svg{width:30px;height:30px}
.nav{display:flex;align-items:center;gap:clamp(18px,2.4vw,34px)}
.nav a{display:inline-flex;align-items:center;min-height:44px;font-size:16px;font-weight:500;text-decoration:none}
.nav a:hover,.ftr a:hover{text-decoration:underline}
@media (max-width:520px){.nav .opt-2{display:none}}
@media (max-width:374px){.brand span span{display:none}}
`;

const FRONT = `
.reise{position:relative;isolation:isolate;color:var(--natt-ink);background:var(--natt);--focus:#fff}
/* Each layer is as tall as its part of the page, and the picture in it stands still while the words go by. */
.verden,.bilde{position:absolute;inset:0;overflow:clip;pointer-events:none}
.verden{z-index:1}.bilde{z-index:0}
.verden>div,.bilde img,.bilde::after{position:sticky;top:0;width:100%;height:100vh;height:100lvh}
.verden canvas{display:block;width:100%;height:100%;opacity:0;transition:opacity 1.2s ease}
.verden canvas[hidden]{display:none}
.bilde img{max-width:none;object-fit:cover;object-position:60% 50%}
/* The words stand on the dark side of the picture; the shade follows the picture, not the page. */
.bilde::after,.verden>div::after{content:"";display:block;background:linear-gradient(90deg,rgba(3,10,18,.8),rgba(3,10,18,.58) 38%,rgba(3,10,18,0) 70%)}
.bilde::after{margin-top:-100vh;margin-top:-100lvh}
.verden>div::after{position:absolute;inset:0;opacity:0;transition:opacity .4s ease}
.ap-3d .verden canvas,.ap-3d .verden>div::after{opacity:1}
.ap-3d .kapittel .bilde{display:none}
.ap-3d .apning .bilde{visibility:hidden;transition:visibility 0s 1.2s}

.apning,.kapittel{position:relative}
.apning .wrap,.kapittel .wrap{position:relative;z-index:2}
.apning .wrap{display:flex;flex-direction:column;justify-content:center;min-height:100vh;min-height:100svh;padding-block:96px 56px}
.apning h1{font-size:clamp(40px,min(6vw,10.4vh),92px);max-width:11.4em}
.apning h1 span{white-space:nowrap}
.l-rfb{color:var(--l-rfb)}.l-oa{color:var(--l-oa)}.l-ft{color:var(--l-ft)}
.apning .lead{font-size:clamp(18px,1.5vw,22px);line-height:1.42;color:var(--natt-2);max-width:25em;margin-top:clamp(18px,2.6vh,30px)}
.porter{list-style:none;margin:clamp(24px,5vh,52px) 0 0;padding:0;width:min(100%,560px);border-bottom:1px solid var(--natt-line)}
.port{display:grid;grid-template-columns:12px 1fr auto 24px;align-items:center;gap:18px;min-height:clamp(56px,8.4vh,72px);border-top:1px solid var(--natt-line);text-decoration:none;transition:color .25s}
.port i{width:10px;height:10px;border-radius:50%;background:var(--l);box-shadow:0 0 14px 3px color-mix(in srgb,var(--l) 55%,transparent);transition:transform .4s var(--ut),box-shadow .4s}
.port b{font-size:clamp(20px,1.9vw,26px);font-weight:600;letter-spacing:-.02em}
.port span{color:var(--natt-2);font-size:16px;font-variant-numeric:tabular-nums}
.port strong{font-weight:600;color:var(--natt-ink)}
.port svg{width:22px;height:22px;transition:transform .4s var(--ut)}
.s-rfb{--l:var(--l-rfb)}.s-oa{--l:var(--l-oa)}.s-ft{--l:var(--l-ft)}
.port:hover,.port:focus-visible{color:var(--l)}
.port:hover i,.port:focus-visible i{transform:scale(1.5);box-shadow:0 0 26px 7px color-mix(in srgb,var(--l) 60%,transparent)}
.port:hover svg,.port:focus-visible svg,.knapp:hover svg{transform:translateX(5px)}

/* Each picture is held for a while before the next: the words stand still in the part of the page that is over one screen. */
.kapittel{min-height:135vh;min-height:135svh}
.kapittel .wrap{position:sticky;top:0;display:flex;flex-direction:column;justify-content:center;align-items:flex-start;min-height:100vh;min-height:100svh;padding-block:88px}
.kapittel .merke svg{width:60px;height:60px}
.kapittel h2{font-size:clamp(46px,min(7.4vw,13vh),116px);line-height:.94;letter-spacing:-.04em;max-width:6.4em;margin-top:26px}
.kapittel p{font-size:clamp(18px,1.6vw,23px);line-height:1.42;max-width:24em;margin-top:24px}
.knapp{display:inline-flex;align-items:center;gap:12px;min-height:58px;padding:0 26px;border-radius:14px;background:var(--l,var(--ink));color:#07131f;font-weight:600;font-size:19px;letter-spacing:-.01em;text-decoration:none;transition:filter .25s}
.knapp svg{width:22px;height:22px;flex:none;transition:transform .4s var(--ut)}
.knapp:hover{filter:brightness(1.08)}
.videre{display:flex;flex-wrap:wrap;align-items:center;gap:16px 24px;margin-top:36px}
.videre span{color:var(--natt-ink);font-size:17px;font-variant-numeric:tabular-nums}
.videre strong{color:var(--natt-ink);font-weight:600}

/* The button stands at the foot of the screen for as long as there is a picture, and leaves with it. */
.lag{position:absolute;inset:0;z-index:3;padding-inline:var(--kant);pointer-events:none}
.stans{position:sticky;top:calc(100vh - 64px);top:calc(100svh - 64px);display:flex;align-items:center;gap:10px;width:max-content;min-height:44px;margin-left:auto;padding:0 14px;border:1px solid var(--natt-line);border-radius:12px;background:rgba(4,11,20,.62);color:var(--natt-ink);font-family:inherit;font-size:15px;font-weight:500;line-height:1;cursor:pointer;pointer-events:auto}
.stans .start,.er-stanset .stopp{display:none}.er-stanset .start{display:block}
.stans[hidden]{display:none}
.stans:hover{background:rgba(4,11,20,.85)}

@media (max-aspect-ratio:4/5){
  .bilde::after,.verden>div::after{background:linear-gradient(0deg,rgba(3,10,18,.95),rgba(3,10,18,.82) 38%,rgba(3,10,18,0) 64%)}
  .bilde img{object-position:50% 50%}
  .apning .wrap{justify-content:flex-end;padding-bottom:28px}
  .kapittel .wrap{justify-content:flex-end;padding-bottom:84px}
  .apning h1{font-size:clamp(30px,min(8.7vw,5.6vh),76px)}
  .kapittel h2{font-size:clamp(46px,13.4vw,112px)}
  .kapittel .merke svg{width:52px;height:52px}
  .kapittel h2{margin-top:20px}.kapittel p{margin-top:16px}.videre{margin-top:26px}
  .port{gap:14px;min-height:56px}
  .port b{white-space:nowrap}
}
@media (max-width:899px) and (max-aspect-ratio:4/5){.stans span{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}.stans{top:76px;width:44px;padding:0;justify-content:center}}
@media (max-width:374px){.port{gap:12px;grid-template-columns:10px 1fr auto 20px}.port b{font-size:19px}.port span{font-size:15px}}
@media (max-height:520px) and (min-aspect-ratio:4/5){
  .bilde::after,.verden>div::after{background:linear-gradient(90deg,rgba(3,10,18,.82),rgba(3,10,18,.62) 52%,rgba(3,10,18,0) 84%)}
  .apning .wrap{padding-block:76px 20px}.apning h1{font-size:34px}.apning .lead{font-size:16px;margin-top:10px}
  .porter{margin-top:14px}.port{min-height:46px}.port b{font-size:18px}
  .kapittel .merke{display:none}.kapittel h2{font-size:48px;margin:0}.kapittel p{margin-top:12px}.videre{margin-top:18px}
}

/* Where the words reach further into the picture, so does the shade. */
@media (min-aspect-ratio:801/1000) and (max-width:900px) and (min-height:521px){.bilde::after,.verden>div::after{background:linear-gradient(90deg,rgba(3,10,18,.82),rgba(3,10,18,.66) 56%,rgba(3,10,18,.12) 92%)}}
@media (max-aspect-ratio:4/5) and (max-height:680px){.bilde::after,.verden>div::after{background:linear-gradient(0deg,rgba(3,10,18,.95),rgba(3,10,18,.84) 46%,rgba(3,10,18,.5) 66%,rgba(3,10,18,0) 88%)}}

/* On the way to a service: the words go first, then the picture. */
.reise .wrap,.hdr,.stans{transition:opacity .3s ease}
.ap-reiser .reise .wrap,.ap-reiser .hdr,.ap-reiser .stans,.ap-reiser .verden>div::after{opacity:0}
.ap-reiser{cursor:progress}
.ap-reiser body,.ap-reiser .stans{pointer-events:none}
/* The words of a part come and go while the pictures change, and stand still in full strength while the picture does. */
@supports (animation-timeline:view()){@media (prefers-reduced-motion:no-preference){
  .kapittel{view-timeline:--kap block}
  .ap-3d .kapittel .wrap>*{animation:ap-inn linear both,ap-ut linear forwards;animation-timeline:--kap,--kap;animation-range:entry 45% entry 92%,exit 6% exit 55%}
  @keyframes ap-inn{from{opacity:0;transform:translateY(40px)}}
  @keyframes ap-ut{to{opacity:0}}
}}
`;

const PAPER = `
main section:not(.apning,.kapittel){padding-block:clamp(72px,11vw,136px)}
main section+section:not(.apning,.kapittel){padding-top:0}
main h2{font-size:clamp(34px,4.6vw,64px)}
.kicker{font-size:16px;font-weight:500;color:var(--muted);margin-bottom:12px}
.lead,.sec-lead{font-size:clamp(19px,1.6vw,23px);line-height:1.42;color:var(--ink-2);max-width:31em;margin-top:22px}
.sum{font-size:clamp(19px,1.6vw,23px);color:var(--ink-2);margin-top:8px}
.sum strong{font-weight:600;color:var(--ink)}
.sec-head{margin-bottom:44px}
.pillars,.offers,.steps{display:grid;grid-template-columns:repeat(3,1fr);gap:clamp(28px,4vw,64px);list-style:none;margin:clamp(44px,6vw,80px) 0 0;padding:0}
.offers,.steps{margin-top:0}
.pillars>*,.offers>*,.steps>*{border-top:2px solid var(--ink);padding-top:20px}
.pillars h3,.offers h3,.steps h3{font-size:25px;letter-spacing:-.02em;line-height:1.12}
.pillars p,.offers p,.steps p{color:var(--ink-2);margin-top:12px}
.step-n{font-size:16px;font-weight:500;color:var(--muted);display:block;margin-bottom:10px}
@media (max-width:860px){.pillars,.offers,.steps{grid-template-columns:1fr}}

.dev-table{width:100%;border-collapse:collapse;margin-top:44px}
.dev-table th,.dev-table td{text-align:left;vertical-align:middle;padding:18px 24px 18px 0;border-top:1px solid var(--line)}
.dev-table th{border-top:0;font-size:16px;font-weight:500;color:var(--muted);padding-block:0 12px}
.dev-svc{display:flex;align-items:center;gap:14px;font-weight:600;font-size:20px;white-space:nowrap}
.dev-svc svg{width:32px;height:32px}
code{font:15px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;overflow-wrap:anywhere}
@media (max-width:860px){
  .dev-table thead{display:none}
  .dev-table,.dev-table tbody,.dev-table tr,.dev-table td{display:block}
  .dev-table tr{border-top:1px solid var(--line);padding-block:18px}
  .dev-table td{border:0;padding:5px 0}
  .dev-table td[data-l]{display:flex;flex-wrap:wrap;justify-content:space-between;gap:2px 16px}
  .dev-table td[data-l]::before{content:attr(data-l);color:var(--muted);font-size:16px}
}

.teaser{display:grid;grid-template-columns:1fr auto;gap:24px 48px;align-items:end;padding:clamp(32px,5vw,72px);border-radius:28px;text-decoration:none;color:var(--natt-ink);background:var(--natt);overflow:hidden;position:relative;isolation:isolate}
.teaser::before{content:"";position:absolute;inset:0;z-index:-1;background:radial-gradient(60% 90% at 8% 110%,rgba(255,185,94,.5),transparent 70%),radial-gradient(50% 90% at 52% 125%,rgba(255,149,122,.42),transparent 70%),radial-gradient(60% 100% at 100% 110%,rgba(84,230,210,.42),transparent 70%)}
.teaser p{color:var(--natt-2);max-width:34em;margin-top:18px}
.teaser .kicker{margin:0 0 12px}
.go,.inline-cta{display:inline-flex;align-items:center;gap:10px;font-weight:600;white-space:nowrap}
.go svg,.inline-cta svg,.facts-more svg{width:22px;height:22px;transition:transform .4s var(--ut)}
.teaser:hover .go svg,.inline-cta:hover svg,.facts-more a:hover svg{transform:translateX(5px)}
@media (max-width:860px){.teaser{grid-template-columns:1fr}}

.about{display:grid;grid-template-columns:1.15fr 1fr;gap:clamp(40px,7vw,120px);align-items:start}
@media (max-width:860px){.about{grid-template-columns:1fr}}
.about>div>p{font-size:clamp(18px,1.45vw,21px);line-height:1.5;color:var(--ink-2);margin-top:22px;max-width:32em}
.about .founder{display:grid;gap:2px;color:var(--ink);margin-top:34px}
.founder strong{font-weight:600}
.founder span{color:var(--muted);font-size:17px}
.facts-card .facts-h{font-size:25px;letter-spacing:-.02em;line-height:1.12;margin:0 0 18px}
.facts-card dl{margin:0}
.facts-card dl>div{display:grid;grid-template-columns:minmax(9.5em,1fr) 1.5fr;gap:4px 20px;padding:13px 0;border-top:1px solid var(--line);font-size:17px}
.facts-card dt{color:var(--muted)}
.facts-card dd{margin:0;overflow-wrap:anywhere}
@media (max-width:460px){.facts-card dl>div{grid-template-columns:1fr}}
.facts-more{border-top:1px solid var(--line);padding-top:6px}
.facts-more a{display:inline-flex;align-items:center;gap:10px;min-height:44px;font-weight:600;text-decoration:none}

.contact{display:grid;grid-template-columns:1.15fr 1fr;gap:28px clamp(40px,7vw,120px);align-items:end;border-top:2px solid var(--ink);padding-top:clamp(28px,4vw,52px)}
@media (max-width:860px){.contact{grid-template-columns:1fr}}
.contact>div{min-width:0}
.contact p{color:var(--ink-2);margin-top:16px;max-width:32em}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:12px;min-height:56px;padding:12px 24px;border-radius:14px;font-weight:600;font-size:18px;text-decoration:none;max-width:100%}
.btn-primary{background:var(--ink);color:var(--bg)}
.btn-primary:hover{background:var(--ink-2)}
.btn-ghost{box-shadow:inset 0 0 0 1px currentColor}
.btn svg{width:20px;height:20px;flex:none}
.btn-mail span{overflow-wrap:anywhere;min-width:0}
.ctas{display:flex;flex-wrap:wrap;gap:14px;margin-top:34px}
`;

const SUBPAGES = `
.hero{position:relative;isolation:isolate;overflow:hidden;color:var(--natt-ink);background:var(--natt);--focus:#fff}
main section.hero:not(.apning,.kapittel){padding-block:clamp(132px,20vh,220px) clamp(64px,9vw,120px)}
main section.hero+section:not(.apning,.kapittel){padding-top:clamp(72px,11vw,136px)}
.hero .bilde{z-index:-2}.hero .bilde img{position:absolute;height:100%}.hero .bilde::after{display:none}
.hero::after{content:"";position:absolute;inset:0;z-index:-1;background:linear-gradient(90deg,rgba(3,10,18,.82),rgba(3,10,18,.5) 46%,rgba(3,10,18,.05) 80%)}
.hero h1{font-size:clamp(38px,5.4vw,80px);max-width:11.5em}
.hero .lead,.hero .kicker{color:var(--natt-2)}
.hero .btn-primary{background:var(--natt-ink);color:#07131f}
@media (max-aspect-ratio:4/5){.hero::after{background:rgba(3,10,18,.68)}}

.band{background:var(--natt);color:var(--natt-ink);--focus:#fff}
main section.band:not(.apning,.kapittel){padding-block:clamp(72px,11vw,136px)}
main section.band+section:not(.apning,.kapittel){padding-top:clamp(72px,11vw,136px)}
.band .sec-lead,.band .kicker{color:var(--natt-2)}
.metrics{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,270px),1fr));gap:44px clamp(28px,4vw,64px);margin-top:clamp(40px,5vw,72px)}
.metric{border-top:1px solid var(--natt-line);padding-top:18px}
.metric strong{display:block;font-size:clamp(40px,4vw,56px);font-weight:600;letter-spacing:-.04em;line-height:1.05;font-variant-numeric:tabular-nums}
.metric span{display:block}
.metric .m-label{font-weight:600;font-size:20px;letter-spacing:-.01em;margin-top:8px}
.metric .m-period,.metric .m-def,.m-updated{color:var(--natt-2);font-size:16px;line-height:1.45}
.metric .m-def{margin-top:10px}
.m-updated{margin-top:44px}
.invest{border-top:2px solid var(--ink);padding-top:clamp(28px,4vw,52px)}
.invest>p:not(.kicker){color:var(--ink-2);max-width:36em;margin-top:18px}
.inline-cta{min-height:44px;color:var(--ink);text-decoration:none}
.invest>.disclaimer{color:var(--muted);font-size:16px}

.page{padding-block:clamp(56px,8vw,104px)}
.page .wrap>*{max-width:44rem}
.page h1{font-size:clamp(34px,5vw,64px);overflow-wrap:break-word;hyphens:auto}
.page h2{font-size:26px;letter-spacing:-.02em;line-height:1.12;margin-top:48px}
.page p,.page li{color:var(--ink-2)}
.page p{margin-top:16px}
.page .kicker{margin:0 0 12px}
.page ul{padding-left:22px;margin:14px 0 0}
.page li{padding-block:4px}
.page .facts-card{margin-top:56px}
.page .facts-card h2{margin-top:0}
.nf-links{margin-top:26px;border-bottom:1px solid var(--line)}
.nf-links a{display:flex;align-items:center;gap:16px;min-height:68px;border-top:1px solid var(--line);text-decoration:none;font-weight:600;font-size:20px}
.nf-links a:hover span{text-decoration:underline}
.nf-links svg{width:36px;height:36px}

.ftr{background:var(--natt);color:var(--natt-2);padding-block:clamp(56px,7vw,96px) 40px;font-size:17px;--focus:#fff}
.ftr-grid{display:grid;grid-template-columns:2fr 1fr 1fr;gap:44px}
.ftr a{text-decoration:none}
.ftr .brand{color:var(--natt-ink)}
.ftr-brand p{margin-top:8px;max-width:22em}
.ftr .ftr-h{font-size:17px;letter-spacing:0;color:var(--natt-ink);margin-bottom:8px}
.ftr ul{list-style:none;margin:0;padding:0}
.ftr li a{display:inline-flex;align-items:center;min-height:36px}
@media (pointer:coarse){.ftr li a{min-height:44px}}
.ftr-base{display:grid;gap:10px;border-top:1px solid var(--natt-line);margin-top:48px;padding-top:24px;font-size:16px}
.ftr-base>span:first-child{color:var(--natt-ink);text-wrap:balance}
.ftr-base>span:not(:first-child){max-width:60em}
@media (max-width:860px){.ftr-grid{grid-template-columns:1fr 1fr}.ftr-brand{grid-column:1/-1}}
`;

const LAST = `
@media (prefers-reduced-motion:reduce){html{scroll-behavior:auto}*,*::before,*::after{transition:none!important;animation:none!important}}
@media print{
  :root{--natt:#fff;--natt-ink:#000;--natt-2:#333;--natt-line:#bbb;--l-rfb:#000;--l-oa:#000;--l-ft:#000;color-scheme:light}
  .verden,.bilde,.lag,.hero::after,.teaser::before{display:none}.port i{visibility:hidden}.hdr{position:static}
  .knapp,.btn{background:none!important;color:#000!important;border:1px solid}
  .kapittel{min-height:0}.apning .wrap,.kapittel .wrap{position:static;min-height:0;padding-block:24px}
  .ap-3d .kapittel .wrap>*{animation:none}
}
`;
