/**
 * /selger in the look of Rett fra Bonden's new pages (A2A dev-request
 * 2026-12-24-rfb-nye-undersider-kart-og-profiler, S5), behind
 * RFB_SIDER_V2_ENABLED. selger.html stays as it is: rfb-ai-sjekk.ts, which
 * serves it, adds the land behind the page and these styles. They only hold
 * while the visitor finds, takes over or registers a farm; the owner's own
 * pages, behind the login, keep their look.
 *
 * src/kart3d/side.js draws the map: the producer the address names, and those
 * a search finds, are lit.
 */
import { RFB_PREVIEW_BADGE } from "../middleware/rfb-forhandsvisning";
import { kart3dEntryUrl } from "../services/rfb-kart-filer";
import { mapPointsAnswer } from "../services/rfb-kart";
import { isNyeForsiderPreview } from "../services/rfb-nye-forsider-flags";
import { serializeJsonForScript } from "../services/safe-script-json";
import { esc, nyeForsiderCss, nyeForsiderPreloads, picture } from "./rfb-nye-forsider-grunn";
import { KJOPER_TEKST as K } from "./rfb-nye-forsider-tekster";
import { sideScriptData } from "./rfb-sider-v2";

/** The page with the land behind it. `asked`: ?agent= in the address; nothing of it is written unless it is on the map. */
export function selgerV2(html: string, asked: unknown): string {
  const head = html.indexOf("</head>");
  const body = html.indexOf('<div class="container">');
  if (head < 0 || body < head) return html;
  const script = kart3dEntryUrl("side");
  const farm = typeof asked === "string" ? mapPointsAnswer().points.find((p) => p.id === asked) : undefined;
  return `${html.slice(0, head)}${nyeForsiderPreloads()}<style>${nyeForsiderCss()}${SELGER_CSS}</style>
${html.slice(head, body)}<div class="v3 sg2" id="v3">
    <div class="v3-scene" id="v3-scene" aria-hidden="true">
      ${picture("norge-bred.webp", "norge-hoy.webp", 'fetchpriority="high"')}
      <canvas hidden></canvas>
    </div>
    <script type="application/json" id="sd2-data">${serializeJsonForScript(sideScriptData(farm ? { sted: "selger", gard: farm.id } : { sted: "selger" }, script))}</script>
    ${script ? `<script type="module" src="${script}"></script>` : ""}
  </div>
  <div class="v3 sg2-over"><button type="button" class="v3-stans" id="v3-stans" hidden><i aria-hidden="true"></i><span>${esc(K.K23)}</span></button></div>${isNyeForsiderPreview() ? RFB_PREVIEW_BADGE : ""}
  ${html.slice(body)}`;
}

/** While the claim view is the one that is shown. Browsers without :has() keep today's look. */
const NOW = "body:has(#viewClaim:not(.hidden))";

const SELGER_CSS = `
  .sg2, .v3.sg2-over { display: none; }
  @supports selector(:has(a)) {
    ${NOW} { --forest: #2D5016; --forest-light: #1a3d0a; --gray-50: #eceee0; --gray-100: #e6e9d8; --gray-200: #d9ddca; --gray-300: #8f9a83; --gray-400: #46553e; --gray-500: #46553e; --gray-700: #2c3b26; --accent: #7a4a10; --radius: 14px; --shadow: none;
      font-family: Familjen, system-ui, -apple-system, "Segoe UI", sans-serif; font-size: 17px; line-height: 1.5; background: #061a21; }
    ${NOW} .sg2 { display: block; position: fixed; inset: 0; z-index: 0; background: none; }
    .sg2 .v3-scene { position: absolute; inset: 0; height: 100%; margin: 0; z-index: 0; }
    .sg2::after { content: ""; position: absolute; inset: 0; pointer-events: none; background: linear-gradient(94deg, rgba(4,18,24,.86), rgba(4,18,24,.6) 46%, rgba(4,18,24,0) 78%); }
    /* The button lies outside the land, which is under everything else: a finger must reach it over the bar on a phone. */
    ${NOW} .sg2-over { display: contents; } .sg2-over .v3-stans { position: fixed; z-index: 2; bottom: 84px; } /* clear of the button install-prompt.js lays in the corner */

    ${NOW} .topbar { min-height: 56px; padding: 0 max(24px, calc((100% - 1280px) / 2)); border: 0; background: rgba(6,26,33,.8); } ${NOW} .topbar-logo { display: inline-flex; align-items: center; min-height: 44px; color: #f6f3ea; } ${NOW} .topbar-logo span { color: #ffb45e; } ${NOW} .lang-toggle { min-width: 48px; min-height: 44px; border-color: rgba(246,243,234,.4); border-radius: 22px; color: #f6f3ea; font: inherit; font-size: 15px; } ${NOW} .lang-toggle:hover { background: rgba(246,243,234,.14); }
    ${NOW} .container { position: relative; z-index: 1; max-width: none; padding: 30px max(24px, calc((100% - 1280px) / 2)) 60px; pointer-events: none; }
    #viewClaim { max-width: 620px; } #viewClaim > * { pointer-events: auto; }
    #viewClaim h1, #viewClaim h2, #viewClaim h3 { letter-spacing: -.03em; line-height: 1.08; text-wrap: balance; }
    #viewClaim .claim-hero { padding: 26px 0 30px; border-radius: 0; background: none; color: #f6f3ea; text-align: left; } #viewClaim .claim-hero h1 { margin: 0; font-size: clamp(42px, 5vw, 70px); font-weight: 600; line-height: .98; } #viewClaim .claim-hero p { max-width: 34ch; margin: 16px 0 0; font-size: 20px; opacity: 1; }
    #viewClaim > .card { margin-bottom: 14px; padding: 26px 28px 28px; border: 0 !important; border-radius: 24px; background: #f6f3ea !important; color: #16280f; scroll-margin-top: 76px; }
    #viewClaim .card h2, #viewClaim .card h3 { padding: 0; border: 0; font-size: 28px !important; font-weight: 600; color: #1a3d0a !important; } #viewClaim #loginBanner h3 { font-size: 21px !important; } #viewClaim .card p { font-size: 17px !important; } #viewClaim .form-hint { margin-top: 5px; font-size: 15px !important; }
    #viewClaim .steps { gap: 8px 20px; flex-flow: row wrap; justify-content: flex-start; align-items: center; margin-bottom: 24px !important; } #viewClaim .step { font-size: 15px; } #viewClaim .step.active { color: #1a3d0a; } #viewClaim .step.done { color: #2D5016; } #viewClaim .step-num { width: 30px; height: 30px; border-color: #8f9a83; font-size: 15px; } #viewClaim .step.active .step-num { border-color: #ffb45e; background: #ffb45e; color: #2a1804; } #viewClaim .step.done .step-num { border-color: #2D5016; background: #2D5016; }
    #viewClaim .form-row { gap: 0 16px; } #viewClaim .form-group { margin-bottom: 18px; } #viewClaim .form-group > label { margin-bottom: 6px; font-size: 16px; font-weight: 600; color: #1a3d0a; } #viewClaim .form-group label span { font-size: 15px !important; }
    #viewClaim input:not([type=checkbox]), #viewClaim textarea { min-height: 52px; padding: 12px 15px !important; border: 1.5px solid #8f9a83 !important; border-radius: 13px !important; background: #fff; color: #16280f; font: inherit; font-size: 17px !important; } #viewClaim ::placeholder { color: #5f6c57; opacity: 1; }
    #viewClaim input[type=checkbox] { flex: none; width: 20px !important; height: 20px; accent-color: #2D5016; } #viewClaim label:has(> input[type=checkbox]) { min-height: 44px; padding-inline: 14px !important; border-radius: 22px !important; font-size: 16px !important; } #viewClaim #claimListedEmailWrong { margin-right: 4px; } #viewClaim label:has(> #claimListedEmailWrong) { padding-inline: 0 !important; }
    #viewClaim .btn { min-height: 52px; padding: 0 24px !important; border-radius: 14px; font: inherit; font-size: 17px !important; font-weight: 600; justify-content: center; } #viewClaim .btn-secondary { background: none; border: 2px solid #2D5016; } #viewClaim #btnClaimBack { min-height: 44px; font-size: 16px !important; }
    ${NOW} :focus-visible { outline: 3px solid #ffb45e; outline-offset: 3px; box-shadow: none; } #viewClaim .card :focus-visible { outline-color: #7a4a10; }
    #viewClaim #loginEmail { width: 250px !important; max-width: 100%; } #viewClaim #findMatchList > div { flex-wrap: wrap; gap: 14px; font-size: 17px; } #viewClaim #findMatchList > div > div:first-child { flex: 1 1 240px; } #viewClaim #findMatchList > div > div:last-child { margin-left: 0 !important; } #viewClaim #findMatchList strong { font-size: 20px; letter-spacing: -.02em; color: #1a3d0a; } #viewClaim #findMatchList span { font-size: 15px !important; } #viewClaim #findMatchList strong + span { display: inline-block; white-space: nowrap; }
    ${NOW} .company-foot { position: relative; z-index: 1; max-width: none; margin: 0; padding: 26px max(24px, calc((100% - 1280px) / 2)); border: 0; background: rgba(4,18,24,.86); color: #f6f3ea; text-align: left; font-size: 15px; } ${NOW} .company-foot a { display: inline-block; padding-block: 11px; margin-block: -11px; }
  }
  @media (max-width: 899px) {
    .sg2::after { background: linear-gradient(rgba(4,18,24,.7), rgba(4,18,24,.34) 45%, rgba(4,18,24,.5)); }
    .sg2-over .v3-stans { top: 6px; right: 80px; bottom: auto; justify-content: center; width: 44px; padding: 0; z-index: 60; } .sg2-over .v3-stans span { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    ${NOW} .topbar { padding-inline: 20px; } ${NOW} .container { padding: 14px 12px 40px; } #viewClaim { max-width: none; } #viewClaim .claim-hero { padding: 16px 8px 24px; } #viewClaim .claim-hero h1 { font-size: clamp(38px, 11vw, 54px); } #viewClaim .claim-hero p { font-size: 18px; }
    #viewClaim > .card { padding: 22px 18px 24px; border-radius: 22px; } #viewClaim .steps { flex-direction: row; } ${NOW} .company-foot { padding-inline: 20px; }
  }
`;
