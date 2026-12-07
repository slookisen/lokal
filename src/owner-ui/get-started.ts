// ─── Owner portal: «Kom i gang» on «Oversikt» (enklere eiersider, skive 1+2) ─
// dev-request 2026-11-29-eiersider-enklere-kom-i-gang-og-innstillinger, spec
// punkt 1 (A: «Kom i gang») and punkt 7 (one flag, default off, `pilot`).
// Texts: marketing-drafts/2026-11-29-utkast-eiersider-tekstpakke-a-e.md
// section 1, with the board's corrections of 2026-12-06 (T5): step 3 has no
// button, the step-1 website button says «varer», and nothing about the
// 14-day e-mail or «på vent».
//
// Flag: OWNER_SIMPLE_PAGES_ENABLED — "1"/"true" = every owner, "pilot" = the
// owner pilot list (owner-flag-mode.ts ownerFlagEnabledFor), anything else =
// off. The portal only uses it where the owner shell (dashboard) is on, so
// with the flag off every page is byte-identical to before.
//
// No new rule for «can take orders»: the card reads the same things the
// order port and the switch use — orders.enabled (resolveOwnerFeatures), the
// orderable count (cart-service countOrderableProducts) and the real-order
// gate (cart-service isEligibleForRealOrder). Nothing here writes a choice;
// the only writes are this card's own state (closed / «Du er klar» shown) in
// owner_get_started.
//
// Pure rendering below (ownerGetStartedView + renderOwnerGetStarted); the
// DB helpers are tolerant (a DB without the table reads as «nothing stored»).

import { getDb } from "../database/init";
import { ownerFlagEnabledFor } from "../owner-features/owner-flag-mode";

export const OWNER_SIMPLE_PAGES_FLAG = "OWNER_SIMPLE_PAGES_ENABLED";

/** The flag is on for this owner (off / pilot list / all). Never throws. */
export function ownerSimplePagesEnabledFor(agentId: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return ownerFlagEnabledFor(OWNER_SIMPLE_PAGES_FLAG, agentId, env);
  } catch {
    return false;
  }
}

/** The «Profil» page that holds the profile form with the flag on. */
export function ownerProfilePagePath(agentId: string): string {
  return `/eier/${encodeURIComponent(agentId)}/profil`;
}

/** The POST that closes the card («Lukk dette kortet»). */
export function ownerGetStartedClosePath(agentId: string): string {
  return `/eier/${encodeURIComponent(agentId)}/kom-i-gang/lukk`;
}

/** Every text of the card (tekstpakke section 1, approved with the T5 corrections). */
export const OWNER_GET_STARTED_TEXTS = {
  title: "Kom i gang",
  status: {
    notYet: "Kundene finner deg, men de kan ikke bestille ennå.",
    onNoItems: "Bestillinger er på, men ingen varer kan bestilles ennå.",
    contactOnly: "Kundene finner deg og tar kontakt med deg. Du trenger ikke gjøre noe mer.",
  },
  step1: "Steg 1: Varene dine",
  step1Ready: {
    title: "Varene dine ligger klare",
    body: "Vi har hentet {N} fra {domene} {dato}. Se over dem og velg hvilke som skal vises på profilen din. Ingenting vises for kunder før du har bekreftet. Mangler det noe, kan du legge det til selv.",
    checkPrice: "Noen av varene er merket «Sjekk prisen».",
    button: "Se over varene",
    notNow: "Ikke nå",
  },
  step1Website: {
    title: "Hent varene dine fra nettsiden din",
    body: "Vi kan lese varer og priser fra {domene} og legge dem klare til deg. Du ser alt først og velger selv hva som publiseres. Ingenting hentes før du trykker.",
    button: "Hent varer fra nettsiden min",
    notNow: "Ikke nå",
  },
  step1Add: {
    title: "Legg inn den første varen din",
    body: "Skriv navn, pris og enhet. Det tar under ett minutt. Du kan legge til flere senere.",
    button: "Legg inn en vare",
  },
  step2: "Steg 2: Slik vil du selge",
  step2Body: "Velg hvordan kundene skal få varene dine.",
  step2Button: "Velg hvordan du vil selge",
  step2Locked: "Gjør steg 1 først.",
  step3: "Steg 3: Ferdig",
  step3Body: "Bestillinger kommer til deg på e-post. Du svarer med ett trykk, og du trenger ikke logge inn.",
  optOut: "Vil du ikke ta imot bestillinger? Da trenger du ikke gjøre noe. Kundene ser profilen din og kontaktinformasjonen din.",
  optOutButton: "Lukk dette kortet",
  readyTitle: "Du er klar",
  readyBody: "Du er klar. Kundene kan bestille varene dine, og du får e-post for hver bestilling.",
} as const;

/** Step 1 follows what the owner has (the route decides it from the existing cards' own conditions). */
export type OwnerGetStartedStep1 =
  | { kind: "ready"; count: number; domain: string; dateText: string; hasCheckPrice: boolean; href: string; dismissAction: string }
  | { kind: "website"; domain: string; fetchAction: string; dismissAction: string }
  | { kind: "add"; href: string };

/** The facts the card is computed from (all existing reads; see overview-data.ts). */
export interface OwnerGetStartedFacts {
  /** orders.enabled («Ta imot bestillinger»), as resolved for «Mine valg». */
  ordersEnabled: boolean;
  /** cart-service countOrderableProducts — the order port's own count. */
  orderableCount: number;
  /** cart-service isEligibleForRealOrder — the order port's real-order gate. */
  orderPortReady: boolean;
  /** The profile has at least one vare (products row). */
  hasItems: boolean;
  /** The owner explicitly chose the contact-only level («Minst mulig» = OWNER_LEVEL_DEFAULT_KEY). */
  contactOnlyChosen: boolean;
  /** «Lukk dette kortet» was pressed. */
  dismissed: boolean;
  /** «Du er klar» was already shown once. */
  readyShown: boolean;
  step1: OwnerGetStartedStep1;
  /** Where step 2 goes: «Slik vil du selge» on «Mine valg» (sale-choice.ts ownerSaleChoiceHref, skive 3). */
  step2Href: string;
}

export type OwnerGetStartedView =
  | {
    kind: "card";
    status: "not_yet" | "on_no_items" | "contact_only";
    step1: OwnerGetStartedStep1;
    step1Done: boolean;
    step2Done: boolean;
    step2Href: string;
  }
  | { kind: "ready_once" }
  | { kind: "none" };

/** The order port would take a real order now (orders on + an orderable vare + the real-order gate). */
export function ownerCanTakeOrders(f: Pick<OwnerGetStartedFacts, "ordersEnabled" | "orderableCount" | "orderPortReady">): boolean {
  return f.ordersEnabled && f.orderableCount > 0 && f.orderPortReady;
}

/** The owner chose not to sell here (contact-only level, or closed the card with «Vil du ikke ta imot bestillinger?»). */
export function ownerChoseContactOnly(f: Pick<OwnerGetStartedFacts, "ordersEnabled" | "contactOnlyChosen" | "dismissed">): boolean {
  return !f.ordersEnabled && (f.contactOnlyChosen || f.dismissed);
}

/**
 * «Alt er i orden. Du har ingenting som venter.» may be said: only when the
 * owner can take orders, or chose contact-only (AK2).
 */
export function ownerAllClearAllowed(f: OwnerGetStartedFacts): boolean {
  return ownerCanTakeOrders(f) || ownerChoseContactOnly(f);
}

/** PURE: what the top of «Oversikt» shows. */
export function ownerGetStartedView(f: OwnerGetStartedFacts): OwnerGetStartedView {
  if (ownerCanTakeOrders(f)) return f.readyShown ? { kind: "none" } : { kind: "ready_once" };
  if (f.dismissed) return { kind: "none" };
  const status = f.ordersEnabled ? "on_no_items" : f.contactOnlyChosen ? "contact_only" : "not_yet";
  return { kind: "card", status, step1: f.step1, step1Done: f.hasItems, step2Done: f.ordersEnabled, step2Href: f.step2Href };
}

function esc(v: unknown): string {
  return String(v ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as Record<string, string>
  )[c]);
}

/** The card's CSS (T6 tokens only; no fixed widths — it reflows at 375 px). */
export const OWNER_GET_STARTED_CSS = `
  .ow-gs-status { margin: 0 0 12px; font-weight: 600; }
  .ow-gs-steps { list-style: none; margin: 0; padding: 0; }
  .ow-gs-step { padding: 12px 0; border-top: 1px solid var(--ow-divider); }
  .ow-gs-step h3 { font-size: 1rem; margin: 0 0 6px; overflow-wrap: anywhere; }
  .ow-gs-step p { margin: 6px 0 0; overflow-wrap: anywhere; }
  .ow-gs-step[data-locked="1"] { color: var(--ow-muted); }
  .ow-gs-done { color: var(--ow-ok-text); }
  .ow-gs-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 10px; }
  .ow-gs-actions form { margin: 0; }
  .ow-gs-actions .ep-btn { min-height: 44px; }
  .ow-gs-optout { margin: 0; padding-top: 12px; border-top: 1px solid var(--ow-divider); }
  .ow-gs-optout p { margin: 0; overflow-wrap: anywhere; }
`;

function step1Html(s: OwnerGetStartedStep1, done: boolean): string {
  const T = OWNER_GET_STARTED_TEXTS;
  const head = `<h3>${esc(T.step1)}${done ? ` <span class="ow-gs-done" aria-hidden="true">✓</span>` : ""}</h3>`;
  if (done) return `<li class="ow-gs-step" data-step="1" data-done="1">${head}</li>`;
  if (s.kind === "ready") {
    const n = s.count === 1 ? "1 vare" : `${Math.max(0, Math.floor(s.count))} varer`;
    const body = T.step1Ready.body.replace("{N}", n).replace("{domene}", s.domain).replace("{dato}", s.dateText).replace(/\s+\./g, ".");
    return `<li class="ow-gs-step" data-step="1" data-step1="ready">${head}
          <p><strong>${esc(T.step1Ready.title)}</strong></p>
          <p>${esc(body)}</p>${s.hasCheckPrice ? `
          <p data-gs-check-price="1">${esc(T.step1Ready.checkPrice)}</p>` : ""}
          <div class="ow-gs-actions"><a class="ep-btn ep-btn-primary" href="${esc(s.href)}">${esc(T.step1Ready.button)}</a><form method="post" action="${esc(s.dismissAction)}"><button type="submit" class="ep-btn ep-btn-secondary">${esc(T.step1Ready.notNow)}</button></form></div>
        </li>`;
  }
  if (s.kind === "website") {
    return `<li class="ow-gs-step" data-step="1" data-step1="website">${head}
          <p><strong>${esc(T.step1Website.title)}</strong></p>
          <p>${esc(T.step1Website.body.replace("{domene}", s.domain))}</p>
          <div class="ow-gs-actions"><form method="post" action="${esc(s.fetchAction)}"><button type="submit" class="ep-btn ep-btn-primary">${esc(T.step1Website.button)}</button></form><form method="post" action="${esc(s.dismissAction)}"><button type="submit" class="ep-btn ep-btn-secondary">${esc(T.step1Website.notNow)}</button></form></div>
        </li>`;
  }
  return `<li class="ow-gs-step" data-step="1" data-step1="add">${head}
          <p><strong>${esc(T.step1Add.title)}</strong></p>
          <p>${esc(T.step1Add.body)}</p>
          <div class="ow-gs-actions"><a class="ep-btn ep-btn-primary" href="${esc(s.href)}">${esc(T.step1Add.button)}</a></div>
        </li>`;
}

/** The card, the one-time «Du er klar» card, or "" (PURE; `agentId` only builds the close POST). */
export function renderOwnerGetStarted(agentId: string, v: OwnerGetStartedView): string {
  const T = OWNER_GET_STARTED_TEXTS;
  if (v.kind === "none") return "";
  if (v.kind === "ready_once") {
    return `
      <section class="ep-card" id="kom-i-gang" aria-labelledby="ow-gs-h" data-gs="ready">
        <h2 id="ow-gs-h">${esc(T.readyTitle)}</h2>
        <p>${esc(T.readyBody)}</p>
      </section>`;
  }
  const statusText = v.status === "on_no_items" ? T.status.onNoItems : v.status === "contact_only" ? T.status.contactOnly : T.status.notYet;
  const step2 = v.step2Done
    ? `<li class="ow-gs-step" data-step="2" data-done="1"><h3>${esc(T.step2)} <span class="ow-gs-done" aria-hidden="true">✓</span></h3></li>`
    : !v.step1Done
      ? `<li class="ow-gs-step" data-step="2" data-locked="1"><h3>${esc(T.step2)}</h3>
          <p>${esc(T.step2Body)}</p>
          <p>${esc(T.step2Locked)}</p>
        </li>`
      : `<li class="ow-gs-step" data-step="2"><h3>${esc(T.step2)}</h3>
          <p>${esc(T.step2Body)}</p>
          <div class="ow-gs-actions"><a class="ep-btn ep-btn-primary" href="${esc(v.step2Href)}">${esc(T.step2Button)}</a></div>
        </li>`;
  // Step 3 is shown once orders are on (T5: no button).
  const step3 = v.step2Done
    ? `<li class="ow-gs-step" data-step="3"><h3>${esc(T.step3)}</h3>
          <p>${esc(T.step3Body)}</p>
        </li>`
    : "";
  return `
      <section class="ep-card" id="kom-i-gang" aria-labelledby="ow-gs-h" data-gs="card" data-gs-status="${esc(v.status)}">
        <h2 id="ow-gs-h">${esc(T.title)}</h2>
        <p class="ow-gs-status">${esc(statusText)}</p>
        <ol class="ow-gs-steps">
        ${step1Html(v.step1, v.step1Done)}
        ${step2}${step3}
        </ol>
        <div class="ow-gs-optout" data-gs="optout">
          <p>${esc(T.optOut)}</p>
          <div class="ow-gs-actions"><form method="post" action="${esc(ownerGetStartedClosePath(agentId))}"><button type="submit" class="ep-btn ep-btn-secondary">${esc(T.optOutButton)}</button></form></div>
        </div>
      </section>`;
}

// ── State (owner_get_started; created idempotently in database/init.ts) ─────

export interface OwnerGetStartedStored {
  dismissed: boolean;
  readyShown: boolean;
}

/** Tolerant read: no table / no row → nothing stored. */
export function readOwnerGetStarted(agentId: string, db: any = getDb()): OwnerGetStartedStored {
  try {
    const row = db.prepare("SELECT dismissed_at, ready_shown_at FROM owner_get_started WHERE agent_id = ?").get(agentId) as
      | { dismissed_at: string | null; ready_shown_at: string | null } | undefined;
    return { dismissed: !!row?.dismissed_at, readyShown: !!row?.ready_shown_at };
  } catch {
    return { dismissed: false, readyShown: false };
  }
}

/** «Lukk dette kortet»: the first time is kept (idempotent). */
export function markOwnerGetStartedDismissed(agentId: string, db: any = getDb(), now: Date = new Date()): void {
  db.prepare(
    `INSERT INTO owner_get_started (agent_id, dismissed_at) VALUES (?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET dismissed_at = COALESCE(owner_get_started.dismissed_at, excluded.dismissed_at)`,
  ).run(agentId, now.toISOString());
}

/** «Du er klar» has been shown (idempotent; the first time is kept). */
export function markOwnerGetStartedReadyShown(agentId: string, db: any = getDb(), now: Date = new Date()): void {
  db.prepare(
    `INSERT INTO owner_get_started (agent_id, ready_shown_at) VALUES (?, ?)
       ON CONFLICT(agent_id) DO UPDATE SET ready_shown_at = COALESCE(owner_get_started.ready_shown_at, excluded.ready_shown_at)`,
  ).run(agentId, now.toISOString());
}
