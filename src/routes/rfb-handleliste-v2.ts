/**
 * The shopping list, /handleliste, in the look of Rett fra Bonden's new pages
 * (A2A dev-request 2026-12-26-rfb-gamle-sider-nytt-design, N1), behind
 * RFB_HANDEL_V2_ENABLED (services/rfb-nye-forsider-flags.ts), /en/shopping-list
 * behind RFB_ENGELSK_V2_ENABLED too.
 *
 * handleliste-page.ts writes the page as before: the words, the four steps, the
 * fields and the script that fills them. Here the heading and the line under it
 * go on the land, the steps on cards under them, and what the script makes gets
 * its style by the names it has. Nothing is added, and the script is the same.
 */
import { nyeForsiderPreloads, picture } from "./rfb-nye-forsider-grunn";
import type { SideLang } from "./rfb-engelske-tekster";
import { rfbSiderV2Css, sideSource } from "./rfb-sider-v2";

/** The page in its new frame, or null when it is not written as this file knows it: then it is shown as before. */
export function handlelisteV2(content: string, lang: SideLang = "no"): string | null {
  const [, h1, lede, steps] = /^\s*<main class="hl-wrap">\s*<h1>([^<]*)<\/h1>\s*<p class="hl-lede">([^<]*)<\/p>([\s\S]*)<\/main>\s*$/.exec(content) ?? [];
  if (!steps) return null;
  return `
  <main class="v3 sd2 hl2" id="v3">
    <div class="v3-film">
      <div class="v3-scene" aria-hidden="true">
        ${picture("norge-bred.webp", "norge-hoy.webp", 'fetchpriority="high"')}
      </div>
      <section class="sd2-topp">
        <h1>${h1}</h1>
        <p class="hl-lede">${lede}</p>${steps}
      </section>
      <div class="sd2-fot">${sideSource(lang)}</div>
    </div>
  </main>`;
}

export const handlelisteV2Shell = (planner = false) => ({ extraCss: rfbSiderV2Css() + CSS + (planner ? PLAN_CSS_V2 : ""), preloads: nyeForsiderPreloads() });

/** The script scrolls to the step it shows. The first one lies under the heading, so there it is the top of the page. */
const CSS = `
  @media (max-width: 899px) { .nav .nav-menu-btn { min-height: 44px; } .ft-company a { display: inline-flex; align-items: center; min-height: 44px; } }
  .hl2 [hidden] { display: none !important; }
  .hl2 .sd2-topp { justify-content: flex-start; min-height: 100vh; min-height: 100svh; padding: 104px var(--kant) 72px; }
  .hl2 .sd2-topp::before { background: linear-gradient(94deg, rgba(4,18,24,.84), rgba(4,18,24,.4) 60%, rgba(4,18,24,.2)); }
  .hl2 h1 { max-width: 100%; font-size: clamp(36px, 4.6vw, 64px); } .hl2 .hl-lede { max-width: 36em; margin: 16px 0 28px; font-size: clamp(17px, 1.4vw, 20px); line-height: 1.5; }
  .hl2 form, .hl2 noscript > div { width: min(760px, 100%); }
  .hl-step { padding: clamp(22px, 2.6vw, 38px); border-radius: 26px; background: var(--papir); color: var(--blekk); box-shadow: 0 40px 90px -40px rgba(0,10,15,.9); scroll-margin-top: 72px; } #hl-s1 { scroll-margin-top: 200vh; }
  .hl2 h2 { margin: 0 0 18px; font-size: 25px; line-height: 1.2; color: var(--gran); } .hl2 h3 { margin: 28px 0 12px; font-size: 20px; line-height: 1.3; color: var(--gran); } .hl2 h2 + div h3:first-child { margin-top: 0; }

  /* Fields and buttons. Going back with the keyboard, the one it stops at stays clear of the menu. */
  .hl-step :focus-visible { outline-color: var(--blad); } .hl-step :is(a, button, input, textarea) { scroll-margin-block: 84px 24px; }
  .hl-row { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px; margin-bottom: 16px; } .hl-row label { display: flex; flex: 1 1 200px; flex-direction: column; gap: 6px; min-width: 0; font-size: 16px; font-weight: 600; } .hl-row label.hl-qty { flex: 0 0 96px; }
  .hl2 input:not([type=radio], [type=checkbox]), .hl2 textarea { width: 100%; min-height: 52px; padding: 12px 14px; border: 1px solid #7f8a6c; border-radius: 13px; background: #fffef9; color: var(--blekk); font: inherit; font-size: 18px; font-weight: 400; } .hl2 textarea { display: block; min-height: 96px; margin-top: 6px; resize: vertical; } .hl2 ::placeholder { color: #5d6655; opacity: 1; }
  .hl2 #hl-s3 > label:not(.hl-check) { font-size: 16px !important; font-weight: 600; }
  .hl-btn { display: inline-flex; align-items: center; justify-content: center; min-height: 52px; padding: 8px 22px; border: 2px solid var(--blad); border-radius: 14px; background: transparent; color: var(--gran); font: inherit; font-size: 17px; font-weight: 600; line-height: 1.2; text-align: center; text-decoration: none; cursor: pointer; } .hl-btn:hover { background: #e1edd9; }
  .hl-btn.primary { background: var(--blad); color: #fff; font-size: 18px; } .hl-btn.primary:hover { border-color: var(--gran); background: var(--gran); } .hl-btn[disabled] { opacity: .6; cursor: default; }
  .hl-actions { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 24px; } .hl-item > .hl-btn { margin: 4px 10px 0 0; } .hl-item + .hl-item { margin-top: 26px; padding-top: 26px; border-top: 1px solid var(--strek); }
  .hl-check { display: flex; gap: 14px; align-items: flex-start; min-height: 44px; margin: 20px 0; font-size: 17px; line-height: 1.5; cursor: pointer; } .hl-check input { flex: none; width: 26px; height: 26px; margin: 0; accent-color: var(--blad); }
  .hl-hp { position: absolute; left: -9999px; width: 1px; height: 1px; overflow: hidden; }

  /* What the script fills in: the producers to choose from, the summary and the answer. */
  .hl-offer { position: relative; display: block; margin-bottom: 12px; padding: 16px 16px 16px 56px; border: 1px solid #a9af98; border-radius: 16px; background: #fffef9; cursor: pointer; } .hl-offer:hover { border-color: var(--blad); } .hl-offer.sel { border-color: var(--blad); background: #eef5e6; box-shadow: inset 0 0 0 1px var(--blad); }
  .hl-offer input { position: absolute; top: 16px; left: 16px; width: 24px; height: 24px; margin: 0; accent-color: var(--blad); } .hl-offer > div:first-child { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; } .hl-name { font-size: 18px; font-weight: 600; line-height: 1.35; }
  .hl-badge { padding: 4px 11px; border-radius: 999px; background: #e1edd9; color: var(--gran); font-size: 14px; font-weight: 600; } .hl-badge.warn { background: #fbeccf; color: #5e3d0c; }
  .hl-meta, .hl-hint { font-size: 16px; line-height: 1.5; color: var(--dus); } .hl-meta { margin-top: 5px; } .hl2 .hl-hint { margin: 0 0 12px; }
  .hl-hint a, .hl-handoff .hl-meta a { display: inline-block; padding-block: 11px; margin-block: -11px; color: var(--blad); font-weight: 600; text-decoration: underline; text-underline-offset: 3px; }
  .hl-msg { margin: 16px 0; padding: 14px 16px; border-radius: 14px; background: #fbeccf; color: #5e3d0c; font-size: 17px; line-height: 1.45; } .hl-ok { background: #e1edd9; color: var(--gran); }
  .hl-handoff { margin: 0 0 16px; padding: 18px; border: 1px solid var(--strek); border-radius: 16px; background: #fffef9; font-size: 17px; } .hl-handoff .hl-btn { margin-top: 12px; } .hl-handoff .hl-meta a { display: inline-flex; align-items: center; min-height: 44px; margin: 0 18px 0 0; padding: 0; }
  .hl-handoff pre { margin: 6px 0 0; padding: 14px; border-radius: 12px; background: #eeebdf; font: inherit; font-size: 16px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
  @media (max-width: 899px) {
    .hl2 .sd2-topp { padding: 84px 12px 36px; } .hl2 h1, .hl2 .hl-lede { padding-inline: 8px; } .hl2 h1 { font-size: clamp(32px, 9.4vw, 46px); } .hl2 .hl-lede { margin: 12px 0 22px; }
    .hl2 .sd2-topp::before { background: linear-gradient(rgba(4,18,24,.78), rgba(4,18,24,.5) 40%, rgba(4,18,24,.5)); }
    .hl-row label { flex-basis: 100%; } .hl-row > .hl-btn { flex: 1; } .hl-actions { flex-wrap: nowrap; } .hl-actions .hl-btn { padding-inline: 16px; } .hl-actions .primary { flex: 1; min-width: 0; font-size: 17px; }
  }
`;

/** The shopping planner's parts of the page (handleliste-plan.ts), only while SHOPPING_PLANNER_ENABLED is on. */
const PLAN_CSS_V2 = `
  .hl2 select { width: 100%; min-height: 52px; padding: 12px 14px; border: 1px solid #7f8a6c; border-radius: 13px; background: #fffef9; color: var(--blekk); font: inherit; font-size: 18px; font-weight: 400; }
  .hl2 #hl-list { min-height: 220px; line-height: 1.5; }
  .hl-plan { margin: 0 0 16px; padding: 20px; border: 1px solid #a9af98; border-radius: 16px; background: #fffef9; } .hl-plan.top { border: 2px solid var(--blad); background: #f3f8ee; } .hl2 .hl-plan h3 { margin: 0 0 4px; }
  .hl-plan ol { list-style: decimal; margin: 16px 0; padding-left: 26px; } .hl-plan ol > li { margin-bottom: 16px; } .hl-plan ol > li::marker { font-weight: 700; color: var(--gran); } .hl-plan .hl-badge { display: inline-block; margin-left: 10px; }
  .hl-plan ul, .hl-rest { list-style: disc; margin: 6px 0; padding-left: 20px; font-size: 17px; line-height: 1.5; } .hl-rest li { margin-bottom: 8px; }
  .hl-how { margin: 20px 0 0; font-size: 15px; } .hl-how a { display: inline-block; padding-block: 11px; color: var(--dus); font-weight: 400; text-decoration: underline; text-underline-offset: 3px; }
  .hl-links { display: flex; flex-wrap: wrap; gap: 0 20px; } .hl-rest a { display: inline-block; margin-block: -11px; padding-block: 11px; } .hl-links a { display: inline-flex; align-items: center; min-height: 44px; } .hl-links a, .hl-rest a { color: var(--blad); font-weight: 600; text-decoration: underline; text-underline-offset: 3px; }
  .hl-line { margin: 0 0 16px; } .hl-line label { display: inline-flex; align-items: center; gap: 12px; margin-top: 8px; font-size: 16px; font-weight: 600; } .hl2 .hl-line input[type=number] { width: 104px; }
  #hl-own { margin-top: 28px; padding-top: 4px; border-top: 1px solid var(--strek); }
`;
