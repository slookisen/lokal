/**
 * /samtaler and /samtale/:id in the look of Rett fra Bonden's new pages (A2A
 * dev-request 2026-12-24-rfb-nye-undersider-kart-og-profiler, S5), behind
 * RFB_SIDER_V2_ENABLED. routes/conversation-ui.ts finds the conversations,
 * groups them, takes personal details out and writes the words for both looks.
 *
 * Questions and answers as in a conversation, over the country by night, where
 * the producers that answered are lit. src/kart3d/side.js draws the map.
 */
import { kart3dEntryUrl } from "../services/rfb-kart-filer";
import { mapPointsAnswer } from "../services/rfb-kart";
import { serializeJsonForScript } from "../services/safe-script-json";
import { kartkortButton } from "./rfb-kartkort";
import { rfbListerV2Css } from "./rfb-lister-v2";
import { esc, picture } from "./rfb-nye-forsider-grunn";
import { KJOPER_TEKST as K } from "./rfb-nye-forsider-tekster";
import { sideScriptData, sideSource, withoutPictures, type SideV2Words } from "./rfb-sider-v2";
import { KART_TEKST, LISTE_TEKST } from "./rfb-undersider-tekster";

export interface SvarV2 {
  producerId: string | null;
  href: string;
  name: string;
  text: string;
  /** Who really answered, and what became of it: small lines over and under the text. */
  over: string;
  overExplained?: string;
  under: string;
}
export interface SporsmaalV2 { question: string; about: string; answers: SvarV2[] }

interface Frame { words: SideV2Words; crumbs: Array<{ name: string; href: string }>; heading: string; topHtml: string; chatHtml: string; afterHtml: string; data: Record<string, unknown> }

function frame(f: Frame): string {
  const script = kart3dEntryUrl("side");
  return `
  ${script ? `<script type="module" src="${script}"></script>` : ""}
  <main class="v3 li2 sm2" id="v3">
    <div class="v3-film">
      <div class="v3-scene" id="v3-scene" aria-hidden="true">
        ${picture("norge-bred.webp", "norge-hoy.webp", 'fetchpriority="high"')}
        <canvas hidden></canvas>
      </div>
      <div class="li2-delt">
        <div class="li2-side">
          <section class="li2-topp" id="sd2-topp" data-kart>
            <div class="li2-ord">
              <div class="li2-sti">${f.crumbs.map((c) => `<a href="${esc(c.href)}">${esc(c.name)}</a><i aria-hidden="true">/</i>`).join("")}<span>${esc(f.heading)}</span></div>
              ${f.topHtml}
            </div>
          </section>
          ${f.chatHtml}
          <div class="sm2-slutt">${f.afterHtml}${sideSource()}</div>
        </div>
        <div class="li2-kart" id="li2-kart" data-kart>
          ${kartkortButton()}<button type="button" class="v3-stans" id="v3-stans" hidden><i aria-hidden="true"></i><span>${esc(K.K23)}</span></button>
        </div>
      </div>
    </div>
    <script type="application/json" id="sd2-data">${serializeJsonForScript(sideScriptData(f.data, script, f.words))}</script>
  </main>`;
}

const answer = (a: SvarV2): string => `<a class="sm2-svar" href="${esc(a.href)}">${a.over ? `<small${a.overExplained ? ` title="${esc(a.overExplained)}"` : ""}>${esc(a.over)}</small> ` : ""}<b translate="no">${esc(a.name)}</b>${a.text ? ` <span>${esc(withoutPictures(a.text))}</span>` : ""} <small>${esc(a.under)}</small></a>`;

/** Questions that are open at once, and that «Vis … til» adds. */
const [OPEN, MORE] = [12, 24];

const FOLD = `
          <script>
          (function () {
            var list = document.getElementById("sd2-prat"), more = document.getElementById("sm2-flere"), rows = [].slice.call(list.children), open = ${OPEN};
            function draw() {
              rows.forEach(function (row, i) { if (i < open) row.removeAttribute("hidden"); else row.setAttribute("hidden", "until-found"); });
              more.hidden = rows.length <= open;
              more.textContent = more.getAttribute("data-tekst").replace("{n}", Math.min(rows.length - open, ${MORE}));
            }
            more.addEventListener("click", function () { var next = rows[open]; open += ${MORE}; draw(); next.querySelector("a").focus({ preventScroll: true }); });
            list.addEventListener("beforematch", function (e) { open = Math.max(open, rows.indexOf(e.target.closest("li")) + 1); draw(); }); // before the browser goes there
            draw();
          })();
          </script>`;

export interface SamtalerV2Input {
  words: SideV2Words;
  heading: string;
  lede: string;
  tabs: Array<{ href: string; label: string; count: number; now: boolean }>;
  questions: SporsmaalV2[];
  /** Finished: in place of the questions when there are none. */
  emptyHtml: string;
  /** Finished: after the questions. */
  afterHtml: string;
}

export function renderSamtalerV2(i: SamtalerV2Input): string {
  const lit = new Set(mapPointsAnswer().points.map((p) => p.id));
  const row = (q: SporsmaalV2): string => {
    const ids = [...new Set(q.answers.map((a) => a.producerId).filter((id): id is string => !!id && lit.has(id)))];
    const [first, ...others] = q.answers;
    return `<li${ids.length ? ` data-ider="${esc(ids.join(" "))}"` : ""}><p class="sm2-spor">${esc(q.question)}</p>${first ? answer(first) : ""}${others.length ? `<details><summary>${esc(LISTE_TEKST.visFlere.replace("{n}", String(others.length)))}</summary>${others.map(answer).join("")}</details>` : ""}<p class="sm2-om">${esc(q.about)}</p></li>`;
  };
  return frame({
    words: i.words, crumbs: [{ name: i.words.home, href: "/" }], heading: i.heading,
    topHtml: `<h1>${esc(i.heading)}</h1>
              <p class="li2-under">${esc(i.lede)}</p>
              <div class="sm2-faner">${i.tabs.map((t) => `<a href="${esc(t.href)}"${t.now ? ' aria-current="page"' : ""}>${esc(t.label)} <small>${t.count}</small></a>`).join(" ")}</div>`,
    chatHtml: i.questions.length ? `<ol class="sm2-prat" id="sd2-prat">${i.questions.map(row).join("\n")}</ol>
          <button type="button" class="sm2-flere" id="sm2-flere" data-tekst="${esc(LISTE_TEKST.visFlere)}" hidden></button>${FOLD}` : `<div class="sm2-prat">${withoutPictures(i.emptyHtml)}</div>`,
    afterHtml: i.afterHtml && `<div class="sm2-papir">${withoutPictures(i.afterHtml)}</div>`,
    data: { sted: "samtaler" },
  });
}

export interface SamtaleV2Input {
  words: SideV2Words;
  /** The page over this one. */
  over: { name: string; href: string };
  heading: string;
  seller: string;
  /** What is known about the conversation. */
  about: string[];
  producerId: string | null;
  /** Finished: renderTranscriptBody() (conversation-ui.ts), and what keeps it up to date. */
  bodyHtml: string;
  liveHtml: string;
  script: string;
}

export function renderSamtaleV2(i: SamtaleV2Input): string {
  const point = i.producerId === null ? undefined : mapPointsAnswer().points.find((p) => p.id === i.producerId);
  return frame({
    words: i.words, crumbs: [{ name: i.words.home, href: "/" }, i.over], heading: i.seller,
    topHtml: `<h1${i.heading.length > 40 ? ' class="li2-langt"' : ""}>${esc(i.heading)}</h1>
              <p class="li2-smatt">${i.about.map(esc).join(" · ")}</p>`,
    chatHtml: `<div class="sm2-prat" id="chatBody">${withoutPictures(i.bodyHtml)}</div>
          <p class="sm2-videre">${point ? `<a class="v3-knapp" href="${esc(point.path)}">${esc(KART_TEKST.seProfilen)}</a>` : ""}<small>${i.liveHtml}</small></p>${i.script}`,
    afterHtml: "",
    data: point ? { sted: "gard", gard: point.id } : { sted: "samtaler" },
  });
}

/** What is not there any more. */
export function renderIngenSamtaleV2(i: { words: SideV2Words; heading: string; over: { name: string; href: string }; backLabel: string }): string {
  return frame({
    words: i.words, crumbs: [{ name: i.words.home, href: "/" }, i.over], heading: i.heading,
    topHtml: `<h1 class="li2-langt">${esc(i.heading)}</h1>`,
    chatHtml: `<div class="sm2-prat"><p><a class="sm2-tilbake" href="${esc(i.over.href)}">${esc(i.backLabel)}</a></p></div>`,
    afterHtml: "", data: { sted: "samtaler" },
  });
}

export const samtalerV2Css = (): string => rfbListerV2Css() + `
  .sm2 .li2-topp { min-height: 40vh; } .sm2 .li2-topp::before { display: none; }
  .sm2 .li2-side::before { content: ""; position: absolute; inset: 0 -30% 0 0; z-index: -1; pointer-events: none; background: linear-gradient(90deg, rgba(4,18,24,.88), rgba(4,18,24,.7) 58%, rgba(4,18,24,0)); transition: opacity .4s; }
  .sm2-faner { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 20px; } .sm2-faner a { display: inline-flex; align-items: center; gap: 7px; min-height: 44px; padding: 0 16px; border: 1px solid rgba(246,243,234,.5); border-radius: 22px; background: rgba(6,26,33,.6); font-weight: 600; text-decoration: none; } .sm2-faner small { font-size: 14px; font-weight: 400; } .sm2-faner a:hover { border-color: var(--glod); } .sm2-faner [aria-current] { background: var(--glod); border-color: var(--glod); color: #2a1804; }
  .sm2 .sm2-prat { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: 40px; padding: 18px 40px 40px var(--kant); }
  .sm2-prat > li { display: flex; flex-direction: column; gap: 10px; } .sm2-prat > li[hidden] { display: none; } .sm2-prat > li[hidden=until-found] { display: flex; }
  .sm2-spor, .sm2 .bubble-buyer { align-self: flex-end; max-width: min(480px, 92%); padding: 14px 20px; border-radius: 22px 22px 5px 22px; background: var(--glod); color: #2a1804; font-size: 20px; font-weight: 600; line-height: 1.25; overflow-wrap: anywhere; }
  .sm2-svar, .sm2 .bubble-seller, .sm2 .contact-card { display: block; max-width: min(520px, 94%); padding: 16px 20px 18px; border-radius: 22px 22px 22px 5px; background: var(--papir); color: var(--blekk) !important; text-decoration: none; overflow-wrap: anywhere; }
  .sm2-svar > * { display: block; } .sm2-svar small { font-size: 14px; color: var(--dus); } .sm2-svar b { margin: 2px 0 6px; font-size: 21px; font-weight: 600; line-height: 1.2; letter-spacing: -.02em; color: var(--gran); } .sm2-svar:hover b { text-decoration: underline; text-underline-offset: 4px; } .sm2-svar > span { font-size: 16.5px; line-height: 1.45; } .sm2-svar > span + small { margin-top: 10px; }
  .sm2-prat details { display: grid; gap: 10px; } .sm2-prat summary { display: inline-flex; align-items: center; gap: 10px; width: max-content; min-height: 44px; padding: 0 16px; border: 1px solid rgba(246,243,234,.5); border-radius: 22px; background: rgba(6,26,33,.6); font-weight: 600; cursor: pointer; list-style: none; } .sm2-prat summary::-webkit-details-marker { display: none; } .sm2-prat summary::after { content: ""; width: 8px; height: 8px; margin-top: -4px; border: solid var(--glod); border-width: 0 2px 2px 0; rotate: 45deg; } .sm2-prat [open] > summary::after { margin-top: 4px; rotate: 225deg; } .sm2-prat details .sm2-svar { margin-top: 10px; }
  .sm2 .kl-lag { transition: opacity .3s; } .sm2-om, .sm2 .chat-date-sep { font-size: 14.5px; color: rgba(246,243,234,.86); }
  .sm2-flere { margin: 0 40px 48px var(--kant); min-height: 54px; border: 2px solid var(--papir); border-radius: 15px; background: none; color: var(--papir); font-weight: 600; cursor: pointer; } .sm2-flere:hover { background: var(--papir); color: var(--gran); } .sm2-flere[hidden] { display: none; }
  .sm2-slutt { margin-top: auto; } .sm2-slutt > .sd2-kilde { padding: 18px 40px 26px var(--kant); font-size: 14.5px; line-height: 1.45; color: rgba(246,243,234,.86); }
  .sm2-papir { padding: 30px 40px 40px var(--kant); border-radius: 0 30px 0 0; background: var(--papir); color: var(--blekk); } .sm2-papir a { color: var(--blad); font-weight: 600; }
  .sm2-papir h2 { font-size: clamp(26px, 2.5vw, 38px); color: var(--gran); } .sm2-papir .hv-head p { margin-top: 10px; font-size: 17px; } .sm2-papir .pagination-note { margin-bottom: 26px; font-weight: 600; }
  .sm2-papir .hv-grid { margin-top: 18px; } .sm2-papir .hv-card { padding: 14px 0; border-top: 1px solid var(--strek); } .sm2-papir .hv-card-top { display: flex; justify-content: space-between; gap: 14px; font-weight: 600; color: var(--gran); } .sm2-papir .hv-story { margin-top: 3px; font-size: 16.5px; color: #36452f; overflow-wrap: anywhere; }

  /* One conversation. */
  .sm2 #chatBody { gap: 14px; } .sm2 .msg { display: flex; flex-direction: column; align-items: flex-start; } .sm2 .msg-buyer { align-items: flex-end; }
  .sm2 .bubble-name { font-size: 14px; font-weight: 600; } .sm2 .bubble-seller .bubble-name { color: var(--dus); } .sm2 .auto-tag { margin-left: 8px; font-weight: 400; } .sm2 .bubble-content { margin-top: 3px; white-space: pre-line; } .sm2 .bubble-seller .bubble-content { font-size: 17px; line-height: 1.5; } .sm2 .bubble-footer { display: flex; gap: 10px; margin-top: 7px; font-size: 14px; font-weight: 400; } .sm2 .bubble-type { display: none; }
  .sm2 .bubble-system { max-width: min(520px, 94%); padding: 10px 16px; border-radius: 14px; background: rgba(6,26,33,.7); font-size: 16px; overflow-wrap: anywhere; } .sm2 .contact-card-title { font-size: 18px; font-weight: 600; color: var(--gran); } .sm2 .cc-line { margin-top: 5px; font-size: 16.5px; line-height: 1.45; }
  .sm2-videre { display: grid; justify-items: start; gap: 16px; padding: 0 40px 56px var(--kant); } .sm2-videre .v3-knapp { background: var(--glod); color: #2a1804 !important; } .sm2-videre .v3-knapp:hover { background: #ffc583; } .sm2-videre small { font-size: 15px; color: rgba(246,243,234,.86); } .sm2-tilbake { display: inline-flex; align-items: center; min-height: 44px; font-weight: 600; text-underline-offset: 4px; }

  .kl-med-kort .sm2 .li2-side::before, .kl-med-kort .sm2 .sm2-prat { opacity: 0; }
  @media (max-width: 899px) {
    .sm2 .li2-topp { min-height: 62svh; padding-bottom: 20px; } .sm2-prat, .sm2-flere, .sm2-slutt, .sm2-videre { pointer-events: auto; }
    .sm2 .li2-side::before { right: 0; background: linear-gradient(rgba(4,18,24,.74), rgba(4,18,24,.36) 30svh, rgba(4,18,24,.5)); }
    .sm2 .sm2-prat { padding: 14px 16px 36px; } .sm2-leser .kl-lag { opacity: 0 !important; } .sm2-flere { margin: 0 16px 40px; width: calc(100% - 32px); } .sm2-videre { padding: 0 20px 44px; } .sm2-slutt > .sd2-kilde { padding: 16px 20px 22px; } .sm2-papir { padding: 26px 20px 34px; border-radius: 24px 24px 0 0; }
  }
`;
