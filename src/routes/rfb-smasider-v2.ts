/**
 * The small pages somebody reaches from an e-mail, and the terms, in the look
 * of Rett fra Bonden's new pages (A2A dev-request
 * 2026-12-26-rfb-gamle-sider-nytt-design, N2), Norwegian, behind
 * RFB_SMASIDER_V2_ENABLED (services/rfb-nye-forsider-flags.ts).
 *
 * Unsubscribing (avmeld.ts, rapport-avmeld.ts), «Bekreft lagerstatus»
 * (stock-check.ts), the link that is replaced (order-activation-link.ts), the
 * owner's preview (owner-preview.ts), the answer to an owner claim
 * (claim-action-link.ts), the pages after a payment (payments.ts) and /vilkar
 * (discovery.ts). Each file writes its page as before and hands the words over:
 * here they are only moved, not one is added.
 *
 * The menu, the foot and the styles are those of shell() in seo.ts. The head is
 * the page's own from before: its title and what it told a search engine, no
 * address and nothing to share. The address of these pages is a key, and must
 * not be written on them. No script draws the map: one still picture, so the
 * page answers at once on a bad line.
 */
import type { Request } from "express";
import { getVerticalFromHost } from "../services/analytics-service";
import { isRfbSmasiderV2Enabled } from "../services/rfb-nye-forsider-flags";
import { nyeForsiderPreloads, picture } from "./rfb-nye-forsider-grunn";
import { rfbSiderV2Css, rfbSideV2, sideSource } from "./rfb-sider-v2";
import { shell, sideWords } from "./seo";

/** On for this request: the switch, and our own site. Some of these routes answer on the sister sites too, where the menu would lead astray. */
export function smasiderV2(req: Request): boolean {
  return isRfbSmasiderV2Enabled() && getVerticalFromHost(req.hostname) === "rfb";
}

/** What the page keeps of shell()'s head. All else in it is for pages with an address to find and share. */
const HEAD = /<meta charset="[^"]*">|<meta name="(?:viewport|theme-color)"[^>]*>|<link rel="(?:icon|apple-touch-icon|preload)"[^>]*>|<noscript>[\s\S]*?<\/noscript>|<style>[\s\S]*?<\/style>/g;

interface PageHead {
  /** Finished, as the page always wrote it. */
  title: string;
  description?: string;
  robots?: string;
}

const attr = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function page(head: PageHead, main: string, css: string): string {
  const whole = shell(head.title, "", main, { lang: "no", noEnglish: true, extraCss: rfbSiderV2Css() + css, preloads: nyeForsiderPreloads() });
  const end = whole.indexOf("</head>");
  const start = whole.indexOf("<head>") + "<head>".length;
  const own = [
    ...(head.robots ? [`<meta name="robots" content="${attr(head.robots)}">`] : []),
    `<title>${attr(head.title)}</title>`,
    ...(head.description ? [`<meta name="description" content="${attr(head.description)}">`] : []),
  ];
  const kept = whole.slice(start, end).match(HEAD) ?? [];
  return `${whole.slice(0, start)}\n  ${[...kept.slice(0, 2), ...own, ...kept.slice(2)].join("\n  ")}\n${whole.slice(end)}`;
}

/** A small page whose file writes the whole of it. `css`: what only that page has on its card. */
export const smasideV2 = (head: PageHead, written: string, css = ""): string => page(head, smasideMain(written), LITE_CSS + css);

/** For a page that goes through shell() already, and keeps the head it has (payments.ts). */
export const smasideInShell = () => ({ extraCss: rfbSiderV2Css() + LITE_CSS, preloads: nyeForsiderPreloads() });

/** The page as its file writes it, one heading and what follows: the heading on the land, the rest on a card. */
export function smasideMain(written: string): string {
  const inner = /^\s*<(div|main) class="(?:ep-card|pay-wrap)">([\s\S]*)<\/\1>\s*$/.exec(written)?.[2] ?? written;
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(inner);
  const rest = h1 ? inner.slice(0, h1.index) + inner.slice(h1.index + h1[0].length) : inner;
  return `
  <main class="v3 sd2 sd2-lite" id="v3">
    <div class="v3-film">
      <div class="v3-scene" aria-hidden="true">
        ${picture("norge-bred.webp", "norge-hoy.webp", 'fetchpriority="high"')}
      </div>
      <section class="sd2-topp">
        ${h1 ? `<h1>${h1[1]}</h1>` : ""}
        ${rest.trim() ? `<div class="sd2-kort">${rest}</div>` : ""}
      </section>
      <div class="sd2-fot">${sideSource()}</div>
    </div>
  </main>`;
}

/**
 * The terms, a page one reads. The two parts come as discovery.ts writes them,
 * each with its own h1: the English one becomes a part of the page, with its
 * headings one step down. Of the old foot's links only the last one here is
 * not in the site's own.
 */
export function vilkarV2(head: PageHead, norwegian: string, english: string): string {
  const down = english.replace(/<(\/?)h2\b/g, "<$1h3").replace(/<h1 id="en">([\s\S]*?)<\/h1>/, '<h2 id="en">$1</h2>');
  const words = `<article class="v2-page"><p><a href="#en">English</a></p>${norwegian}
<section lang="en">${down}
<p><a href="/.well-known/agent-card.json">Agent Card</a></p></section></article>`;
  return page(head, rfbSideV2("/vilkar", words, sideWords()) ?? words, VILKAR_CSS);
}

/** Nothing to choose a language for: the page says the same in both, or only what the link is about. On a phone the menu button and the foot's last links are big enough for a thumb. */
const SHELL_CSS = `
  .nav .lang-switch { display: none; }
  @media (max-width: 899px) { .nav .nav-menu-btn { min-height: 44px; } .ft-company a { display: inline-flex; align-items: center; min-height: 44px; } }`;

const VILKAR_CSS = `
  ${SHELL_CSS}
  .sd2-ord a[href="#en"] { display: inline-flex; align-items: center; min-height: 44px; color: inherit; text-decoration: underline; text-underline-offset: 4px; }
  .sd2-brod section[lang=en] { margin-top: 4em; padding-top: 1.4em; border-top: 2px solid var(--gran); }
`;

const LITE_CSS = `
  ${SHELL_CSS}
  .sd2-lite .sd2-topp { justify-content: center; align-items: flex-start; gap: 26px; min-height: 100vh; min-height: 100svh; padding: 92px var(--kant) 72px; }
  .sd2-lite .sd2-topp::before { background: linear-gradient(94deg, rgba(4,18,24,.84), rgba(4,18,24,.4) 60%, rgba(4,18,24,.2)); }
  .sd2-lite h1 { max-width: min(12em, 100%); overflow-wrap: break-word; font-size: clamp(36px, 4.6vw, 64px); }
  .sd2-lite .sd2-kort { width: min(620px, 100%); }
  .sd2-lite .sd2-kort > * { margin: 0; } .sd2-lite .sd2-kort > * + * { margin-top: 16px; }
  .sd2-lite .sd2-kort p, .sd2-lite .sd2-kort li, .sd2-lite .sd2-kort dl { font-size: 18px; line-height: 1.5; color: var(--blekk); overflow-wrap: anywhere; }
  .sd2-lite .sd2-kort p a:not(.btn, .ep-btn) { text-decoration: underline; text-underline-offset: 3px; }
  .sd2-lite .sd2-kort > h2 { margin-top: 34px; } .sd2-lite .sd2-kort h3 { margin: 22px 0 0; font-size: 19px; color: var(--gran); } .sd2-lite .sd2-kort dt { margin-top: 10px; }
  .sd2-lite .sd2-kort .ep-muted, .sd2-lite .sd2-kort .ep-audit-meta { font-size: 16px; color: var(--dus); }
  .sd2-lite .sd2-kort ul { display: grid; } .sd2-lite .sd2-kort li { padding: 12px 0; border-top: 1px solid var(--strek); } .sd2-lite .sd2-kort li:last-child { border-bottom: 1px solid var(--strek); } .sd2-lite li .ep-audit-meta { display: block; }
  .sd2-lite .sd2-kort button, .sd2-lite .sd2-kort a.ep-btn, .sd2-lite .sd2-kort a.btn { display: inline-flex; align-items: center; justify-content: center; width: auto; min-height: 54px; margin: 0; padding: 0 26px; border-radius: 14px; background: var(--blad); color: #fff; font-size: 18px; font-weight: 600; line-height: 1.2; text-align: center; text-decoration: none; }
  .sd2-lite .sd2-kort a.ep-btn:hover, .sd2-lite .sd2-kort a.btn:hover { background: var(--gran); }
  @media (max-width: 899px) {
    .sd2-lite .sd2-topp { justify-content: flex-start; gap: 20px; padding: 84px 12px 36px; } .sd2-lite h1 { padding: 0 8px; font-size: clamp(32px, 9.4vw, 46px); }
    .sd2-lite .sd2-topp::before { background: linear-gradient(rgba(4,18,24,.74), rgba(4,18,24,.42) 40%, rgba(4,18,24,.5)); }
    .sd2-lite .sd2-kort button, .sd2-lite .sd2-kort a.ep-btn, .sd2-lite .sd2-kort a.btn { width: 100%; padding: 8px 16px; }
  }
`;
