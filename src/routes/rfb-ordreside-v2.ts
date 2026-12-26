/**
 * The buyer's order page, /ordre/:id, in the look of Rett fra Bonden's new
 * pages (A2A dev-request 2026-12-26-rfb-gamle-sider-nytt-design, N1), behind
 * RFB_HANDEL_V2_ENABLED (services/rfb-nye-forsider-flags.ts).
 *
 * buyer-order-card.ts writes the page as before and hands it to this frame in
 * place of ordersShell(): the same words, buttons and fields, in the same
 * order. What only an order has on its card is styled here; the rest is a
 * small page like the others (rfb-smasider-v2.ts), with the same head: no
 * address in it, for the address is the buyer's key to the order.
 */
import type { Request } from "express";
import { getVerticalFromHost } from "../services/analytics-service";
import { isRfbHandelV2Enabled } from "../services/rfb-nye-forsider-flags";
import { smasideV2 } from "./rfb-smasider-v2";

/** On for this request: the switch, and our own site. */
export function ordresideV2On(req: Request): boolean {
  return isRfbHandelV2Enabled() && getVerticalFromHost(req.hostname) === "rfb";
}

/** Takes the place of ordersShell() (owner-orders-view.ts), with the same title and robots. */
export const ordresideV2 = (title: string, body: string): string => smasideV2({ title: `${title} | Rett fra Bonden`, robots: "noindex, nofollow" }, body, CSS);

const CSS = `
  .sd2-lite .sd2-kort .mo-sub, .sd2-lite .sd2-kort .mo-hint { font-size: 16px; color: var(--dus); }
  .sd2-lite .mo-banner { padding: 14px 16px; border-radius: 14px; font-size: 17px; line-height: 1.45; } .mo-banner.ok { background: #e1edd9; color: var(--gran); } .mo-banner.warn { background: #fbeccf; color: #5e3d0c; }
  .sd2-lite .mo-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 14px; margin: 0; } .mo-who { font-size: 21px; font-weight: 600; } .mo-badge { padding: 5px 13px; border-radius: 999px; font-size: 15px; font-weight: 600; }
  .mo-wait { background: #fbeccf; color: #5e3d0c; } .mo-ok { background: #e1edd9; color: var(--gran); } .mo-end { background: #e6e4da; color: #3d443c; }
  .sd2-lite .sd2-kort .mo-detail > * + *, .sd2-lite .sd2-kort .mo-actions > * + *, .sd2-lite .sd2-kort .mo-form > button { margin-top: 14px; } .sd2-lite .sd2-kort .mo-form > input + button { margin-top: 0; } .sd2-lite .sd2-kort .mo-detail > .mo-pick-line { margin-top: 6px; } .sd2-lite .sd2-kort .mo-detail > .mo-actions { margin-top: 20px; }
  .sd2-lite .sd2-kort .mo-btn { width: 100%; } .sd2-lite .sd2-kort .mo-secondary { background: transparent; box-shadow: inset 0 0 0 2px var(--blad); color: var(--gran); } .sd2-lite .sd2-kort .mo-secondary:hover { background: #e1edd9; }
  .mo-pick { display: block; font-size: 17px; font-weight: 600; } .sd2-lite .sd2-kort .mo-pick textarea { margin-top: 8px !important; padding: 12px 14px !important; border: 1px solid #858c6e !important; border-radius: 14px !important; background: #fffefa; font: inherit; font-weight: 400; font-size: 17px !important; }
  .sd2-lite .mo-row > details { margin-top: 18px !important; border-top: 1px solid var(--strek) !important; } .mo-row summary { display: flex; align-items: center; justify-content: space-between; min-height: 56px; font-size: 18px; font-weight: 600; color: var(--gran); cursor: pointer; list-style: none; } .mo-row summary::-webkit-details-marker { display: none; }
  .mo-row summary::after { content: ""; width: 10px; height: 10px; margin: -4px 6px 0 14px; border: solid currentColor; border-width: 0 2px 2px 0; transform: rotate(45deg); } .mo-row details[open] > summary::after { margin-top: 6px; transform: rotate(225deg); }
  .mo-block { font-size: 17px; line-height: 1.5; color: var(--blekk); overflow-wrap: anywhere; } .sd2-lite .sd2-kort .mo-detail > * + .mo-block, .sd2-lite .sd2-kort .mo-detail > .mo-block + .mo-form { margin-top: 26px; } .mo-block > div { display: flex; flex-wrap: wrap; align-items: center; gap: 0 6px; min-height: 44px; }
  .sd2-lite .sd2-kort .mo-block ul { margin-top: 6px !important; } .sd2-lite .sd2-kort .mo-items li { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 14px; } .mo-items li > span + span { margin-left: auto; text-align: right; } .sd2-lite .sd2-kort .mo-sum { margin-top: 12px; font-weight: 600; } .sd2-lite .sd2-kort .mo-tl li { padding: 6px 0; border: 0; font-size: 16px; }
  #meldinger { scroll-margin-top: 84px; } .sd2-lite .sd2-kort #meldinger li { padding: 12px 14px !important; border: 0; border-radius: 14px !important; } #meldinger .mo-hint { font-size: 15px; } .sd2-lite .sd2-kort #meldinger p { font-size: 17px; }
`;
