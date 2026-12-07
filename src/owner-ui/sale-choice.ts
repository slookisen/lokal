// ─── «Mine valg»: «Slik vil du selge» (enklere eiersider, skive 3) ──────────
// dev-request 2026-11-29-eiersider-enklere-kom-i-gang-og-innstillinger, spec
// punkt 3 (B: one choice for selling) and punkt 7 (behind
// OWNER_SIMPLE_PAGES_ENABLED, default off, `pilot`).
// Texts: marketing-drafts/2026-11-29-utkast-eiersider-tekstpakke-a-e.md
// section 3, verbatim (approved by the board's T5 decision 2026-12-06).
//
// No new switch and no new rule. The two answers ARE today's two RFB levels
// (owner-features/changes.ts OWNER_LEVELS), applied with applyOwnerLevel —
// the same write path, keys and values as the level picker («Hvor aktiv vil
// du være?») and the «Ta imot bestillinger» switch (orders.enabled):
//   «Ta imot bestillinger for henting» = level «Utnytte mulighetene»
//                                        (orders.enabled on, products.stock_check on)
//   «Bare vis kontaktinformasjon»      = level «Minst mulig» (orders.enabled off)
// Which answer is marked is read from orders.enabled alone, so an owner who
// already has orders on sees answer 1 and nothing is written by showing it.
//
// The order gate is unchanged: what is missing comes from cart-service
// orderReadiness() (isEligibleForRealOrder with orders on, explained by
// explainNotEligible) through resolve.ts readOrderReadiness, one line per
// reason in ORDER_REQUIREMENT_TEXTS (tekstpakken: «uendret»). «Du har ingen
// varer som kan bestilles ennå.» shows only when the order gate's own
// orderable count is 0.
//
// Answer 2 («Send kunden til nettbutikken min») is NOT here: it appears only
// when dev-request 2026-11-21-rfb-kjop-i-nettbutikken-for-produsenter-med-
// egen-butikk is built and switched on, and its text is written with that
// case. Hook: add its answer to OWNER_SALE_ANSWERS (with its level/keys) and
// its texts to OWNER_SALE_CHOICE_TEXTS.answers there; nothing else here
// assumes two answers.
//
// Pure rendering (renderOwnerSaleChoice); ownerSaleChoiceModel does the reads
// and never throws (a failed read fails closed: «cannot take orders»).

import {
  orderRequirementText, readOrderReadiness,
  type ResolvedOwnerFeatures,
} from "../owner-features/resolve";
import type { OwnerLevelKey } from "../owner-features/changes";

/** The card's element id (and «Mine valg» anchor / region, owner-features/anchors.ts). */
export const OWNER_SALE_ANCHOR = "salg";

/** The POST tail on «Mine valg» (routes/owner-features.ts POST /eier/:agentId/valg/salg). */
export const OWNER_SALE_POST_TAIL = "/salg";

/** The answers in page order → the existing RFB level each one applies. */
export const OWNER_SALE_ANSWERS = [
  { key: "bestillinger", level: "utnytte_mulighetene" },
  // Answer 2 («Send kunden til nettbutikken min») goes here once the webshop case is built and on.
  { key: "kontakt", level: "minst_mulig" },
] as const satisfies ReadonlyArray<{ key: string; level: OwnerLevelKey }>;

export type OwnerSaleAnswer = (typeof OWNER_SALE_ANSWERS)[number]["key"];

/** A submitted answer → its level; anything else (unknown, prototype names) → null. */
export function ownerSaleAnswerLevel(raw: unknown): OwnerLevelKey | null {
  if (typeof raw !== "string") return null;
  const a = OWNER_SALE_ANSWERS.find((x) => x.key === raw);
  return a ? a.level : null;
}

/** «Mine valg» path for the card (Kom i gang step 2 goes here with the flag on). */
export function ownerSaleChoiceHref(agentId: string): string {
  return `/eier/${encodeURIComponent(agentId)}/valg#${OWNER_SALE_ANCHOR}`;
}

/** Every text (tekstpakke section 3, verbatim). */
export const OWNER_SALE_CHOICE_TEXTS = {
  title: "Slik vil du selge",
  help: "Velg ett. Du kan bytte når som helst. Det du har skrevet inn, endres ikke.",
  answers: {
    bestillinger: {
      title: "Ta imot bestillinger for henting",
      body: "Kunden bestiller hos oss og henter varene hos deg. Du får bestillingen på e-post. Kunden betaler når varene hentes. Rett fra Bonden tar ikke betalt.",
    },
    kontakt: {
      title: "Bare vis kontaktinformasjon",
      body: "Kunden ser profilen og kontaktinformasjonen din, og tar kontakt selv. Ingen bestillinger.",
    },
  },
  missingIntro: "Du kan ikke ta imot bestillinger ennå. Dette mangler:",
  noItems: "Du har ingen varer som kan bestilles ennå.",
  noItemsButton: "Gå til varene",
} as const;

export interface OwnerSaleChoiceModel {
  agentId: string;
  /** From orders.enabled (resolved): on → «bestillinger», else «kontakt». */
  selected: OwnerSaleAnswer;
  /**
   * orders.enabled cannot be changed by the owner now (kill switch, admin
   * lock, …): the resolver's own reason, shown instead of the buttons. null =
   * changeable (or only a requirement missing, which the lines below say).
   */
  lockedReason: string | null;
  /** One line per unmet order-gate requirement (ORDER_REQUIREMENT_TEXTS), deduplicated; [] = the gate is ready. */
  missing: string[];
  /** The order gate's orderable count (with orders on) is 0. */
  noItems: boolean;
  /** «Gå til varene». */
  itemsHref: string;
  /** The page's POST action (…/valg/salg). */
  action: string;
}

/** Reads only (never writes, never throws). */
export function ownerSaleChoiceModel(
  db: any, agentId: string, resolved: ResolvedOwnerFeatures, opts: { itemsHref: string; action: string },
): OwnerSaleChoiceModel {
  const r = resolved.byKey["orders.enabled"];
  const selected: OwnerSaleAnswer = r?.value === true ? "bestillinger" : "kontakt";
  // F9: never the bare «Dette valget kan ikke endres nå.» — the resolver's own reason.
  const lockedReason = r && r.block && r.block !== "requirement_not_met" ? (r.reason?.no ?? null) : null;
  let ready = false;
  let missingCodes: string[] = ["producer_not_eligible"];
  let orderable = 0;
  try {
    const x = readOrderReadiness(db, agentId);
    ready = x.ready;
    missingCodes = x.ready ? [] : x.missing.length ? x.missing : ["producer_not_eligible"];
    orderable = x.orderableIfOn;
  } catch {
    ready = false;
  }
  const missing: string[] = [];
  if (!ready) for (const c of missingCodes) {
    const t = orderRequirementText(c).no;
    if (!missing.includes(t)) missing.push(t);
  }
  return { agentId, selected, lockedReason, missing, noItems: orderable === 0, itemsHref: opts.itemsHref, action: opts.action };
}

function esc(v: unknown): string {
  return String(v ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as Record<string, string>
  )[c]);
}

/** The card's CSS (T6 tokens only; no fixed widths — it reflows at 375 px). */
export const OWNER_SALE_CHOICE_CSS = `
  .ow-sale-answers { list-style: none; margin: 12px 0 0; padding: 0; display: grid; gap: 12px; }
  .ow-sale-answer { border: 1px solid var(--ow-border); border-radius: 10px; padding: 14px; }
  .ow-sale-answer[aria-current="true"] { border-color: var(--ow-accent-line); box-shadow: inset 0 0 0 1px var(--ow-accent-line); }
  .ow-sale-answer h3 { font-size: 1rem; margin: 0; overflow-wrap: anywhere; }
  .ow-sale-answer p { margin: 6px 0 0; overflow-wrap: anywhere; }
  .ow-sale-answer form { margin: 10px 0 0; }
  .ow-sale-answer .ep-btn { min-height: 44px; max-width: 100%; white-space: normal; }
  .ow-sale-done { color: var(--ow-ok-text); }
  .ow-sale-missing { margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--ow-divider); }
  .ow-sale-missing p, .ow-sale-missing li { color: var(--ow-warn); }
  .ow-sale-missing ul { margin: 6px 0 0; padding-left: 20px; }
  .ow-sale-missing li { margin: 4px 0 0; overflow-wrap: anywhere; }
  .ow-sale-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
  .ow-sale-actions .ep-btn { min-height: 44px; }
`;

/** What is missing before orders can be taken ("" when nothing is). */
function missingHtml(m: OwnerSaleChoiceModel): string {
  const T = OWNER_SALE_CHOICE_TEXTS;
  if (m.missing.length === 0 && !m.noItems) return "";
  const lines = m.missing.map((t) => `<li data-sale-missing="1">${esc(t)}</li>`).join("");
  const noItems = m.noItems
    ? `<li data-sale-no-items="1">${esc(T.noItems)}<div class="ow-sale-actions"><a class="ep-btn ep-btn-secondary" href="${esc(m.itemsHref)}">${esc(T.noItemsButton)}</a></div></li>`
    : "";
  return `<div class="ow-sale-missing" data-sale="missing">
            <p>${esc(T.missingIntro)}</p>
            <ul>${lines}${noItems}</ul>
          </div>`;
}

/**
 * PURE: the card. `noticeHtml` is the page's message when it belongs here
 * (T5 anchor contract), already rendered by the page.
 */
export function renderOwnerSaleChoice(m: OwnerSaleChoiceModel, noticeHtml = ""): string {
  const T = OWNER_SALE_CHOICE_TEXTS;
  // A hard requirement stops switching orders ON (applyOwnerLevel → not_ready); then no button.
  const ordersBlocked = m.missing.length > 0;
  const items = OWNER_SALE_ANSWERS.map((a) => {
    const t = T.answers[a.key];
    const current = m.selected === a.key;
    const canPick = !current && !m.lockedReason && !(a.key === "bestillinger" && ordersBlocked);
    const head = current
      ? `<h3>${esc(t.title)} <span class="ow-sale-done" aria-hidden="true">✓</span></h3>`
      : `<h3>${esc(t.title)}</h3>`;
    const button = canPick
      ? `<form method="post" action="${esc(m.action)}"><input type="hidden" name="svar" value="${esc(a.key)}"><button type="submit" class="ep-btn ep-btn-${a.key === "bestillinger" ? "primary" : "secondary"}">${esc(t.title)}</button></form>`
      : "";
    return `<li class="ow-sale-answer" data-sale-answer="${esc(a.key)}"${current ? ` aria-current="true"` : ""}>
          ${head}
          <p>${esc(t.body)}</p>${button}${a.key === "bestillinger" ? missingHtml(m) : ""}
        </li>`;
  }).join("");
  return `<section class="ep-card" id="${OWNER_SALE_ANCHOR}" aria-labelledby="ow-sale-h" data-sale-selected="${esc(m.selected)}">
        <style>${OWNER_SALE_CHOICE_CSS}</style>
        <h2 id="ow-sale-h">${esc(T.title)}</h2>
        <p>${esc(T.help)}</p>${m.lockedReason ? `
        <p class="mv-reason" data-sale-locked="1">${esc(m.lockedReason)}</p>` : ""}
        ${noticeHtml}
        <ul class="ow-sale-answers">${items}
        </ul>
      </section>`;
}
