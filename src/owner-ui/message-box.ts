// ─── «Skriv til oss» on the owner pages: the card ──────────────────────────
// dev-request 2026-12-26-skriv-til-oss-paa-eiersidene (slookisen/A2A), slice S2.
//
// Pure rendering, one card for both platforms and both the old and the new
// owner pages. `prefix` is the page's own class prefix (`ep` on Rett fra
// Bonden, `gc` on Opplevagent gårdssalg), so the card looks like its
// neighbours and follows their theme. No script: a plain form that works
// without JavaScript. Every message is escaped; nothing in it is linkified.

import { OWNER_PAGE_MESSAGE_MAX_CHARS, OWNER_PAGE_WAIT_TEXT, type OwnerPageThreadView } from "../services/owner-page-messages";

export const OWNER_MESSAGE_BOX_ANCHOR = "skriv-til-oss";
export const OWNER_MESSAGE_BOX_PARAM = "skriv";

/** Every text the owner sees in the box (the receipt e-mail is in owner-page-messages.ts). */
export const OWNER_MESSAGE_BOX_TEXTS = {
  title: "Skriv til oss",
  intro: "Vil du endre noe på profilen, eller lurer du på noe? Skriv det her.",
  label: "Meldingen din",
  button: "Send melding",
  fallbackBefore: "Du kan også skrive til ",
  fallbackAfter: ".",
  sentTitle: "Vi har fått meldingen din.",
  sentReply: "Svaret kommer her og på e-posten du er logget inn med.",
  errEmpty: "Skriv en melding før du sender.",
  errTooLong: "Meldingen er for lang. Den kan ha høyst 4000 tegn.",
  errRate: "Du har sendt mange meldinger den siste timen. Vent litt, og prøv igjen.",
  errFailed: "Meldingen ble ikke sendt. Prøv igjen.",
  threadTitle: "Meldingene dine",
  you: "Du",
  changesTitle: "Endringer du har bedt om",
  changeDone: "Utført",
  changeInProgress: "Ikke ferdig ennå",
  changeNotDone: "Ikke utført",
  helpBefore: "Trenger du hjelp? ",
  helpLink: "Skriv til oss",
  helpAfter: ".",
} as const;

export type OwnerMessageBoxError = "empty" | "too_long" | "rate_limited" | "failed";
const ERROR_TEXT: Record<OwnerMessageBoxError, string> = {
  empty: OWNER_MESSAGE_BOX_TEXTS.errEmpty,
  too_long: OWNER_MESSAGE_BOX_TEXTS.errTooLong,
  rate_limited: OWNER_MESSAGE_BOX_TEXTS.errRate,
  failed: OWNER_MESSAGE_BOX_TEXTS.errFailed,
};

function esc(v: unknown): string {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as Record<string, string>)[c]);
}

function when(ts: string): string {
  const t = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(ts) ? ts : `${ts.replace(" ", "T")}Z`);
  return Number.isFinite(t) ? new Intl.DateTimeFormat("nb-NO", { timeZone: "Europe/Oslo", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }).format(new Date(t)) : "";
}

const CSS = `
  .om-list { list-style: none; margin: 0; padding: 0; }
  .om-item { margin: 0 0 14px; padding: 0 0 0 12px; border-left: 3px solid currentColor; }
  .om-item p { margin: 2px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  .om-meta { font-size: 0.88rem; }
  .om-sub { font-size: 1rem; margin: 20px 0 8px; }
`;

export interface OwnerMessageBoxModel {
  prefix: "ep" | "gc";
  /** The form's POST path. */
  action: string;
  /** A fresh value per rendering: the same form sent twice is stored once. */
  idempotencyKey: string;
  contactEmail: string;
  /** Our own name on the replies. */
  platformName: string;
  thread: OwnerPageThreadView;
  sent?: boolean;
  error?: OwnerMessageBoxError | null;
  /** The text to keep in the field after a refused message. */
  draft?: string;
}

export function renderOwnerMessageBox(m: OwnerMessageBoxModel): string {
  const T = OWNER_MESSAGE_BOX_TEXTS;
  const p = m.prefix;
  const notice = m.error
    ? `<div class="${p}-alert ${p}-alert-error" role="alert" id="om-error">${esc(ERROR_TEXT[m.error])}</div>`
    : m.sent
      ? `<div class="${p}-alert ${p}-alert-ok" role="status"><strong>${esc(T.sentTitle)}</strong> ${esc(OWNER_PAGE_WAIT_TEXT)} ${esc(T.sentReply)}</div>`
      : "";
  const messages = m.thread.messages.length
    ? `<h3 class="om-sub">${esc(T.threadTitle)}</h3>
        <ul class="om-list">${m.thread.messages
          .map((x) => `<li class="om-item" data-from="${x.from}"><span class="om-meta"><strong>${esc(x.from === "owner" ? T.you : m.platformName)}</strong> · ${esc(when(x.at))}</span><p>${esc(x.text)}</p></li>`)
          .join("")}</ul>`
    : "";
  const STATE = { done: T.changeDone, in_progress: T.changeInProgress, not_done: T.changeNotDone } as const;
  const changes = m.thread.changes.length
    ? `<h3 class="om-sub">${esc(T.changesTitle)}</h3>
        <ul class="om-list">${m.thread.changes.map((c) => `<li data-change="${c.state}">${esc(c.what)}: <strong>${esc(STATE[c.state])}</strong></li>`).join("")}</ul>`
    : "";
  return `<div class="${p}-card" id="${OWNER_MESSAGE_BOX_ANCHOR}" data-owner-message-box="1">
        <style>${CSS}</style>
        <h2>${esc(T.title)}</h2>
        ${notice}<p>${esc(T.intro)}</p>
        <form method="post" action="${esc(m.action)}">
          <input type="hidden" name="idem" value="${esc(m.idempotencyKey)}">
          <div class="${p}-field">
            <label for="om-text">${esc(T.label)}</label>
            <textarea id="om-text" name="message" rows="5" maxlength="${OWNER_PAGE_MESSAGE_MAX_CHARS}" required${m.error ? ` aria-invalid="true" aria-describedby="om-error"` : ""}>${m.draft ? `\n${esc(m.draft)}` : ""}</textarea>
          </div>
          <div class="${p}-form-actions"><button type="submit" class="${p}-btn ${p}-btn-primary">${esc(T.button)}</button></div>
        </form>
        <p class="om-meta">${esc(T.fallbackBefore)}<a href="mailto:${esc(m.contactEmail)}">${esc(m.contactEmail)}</a>${esc(T.fallbackAfter)}</p>
        ${changes}${messages}
      </div>`;
}

/** The help line where the box exists: a link to it instead of the address. */
export function ownerMessageBoxHelpHtml(href: string): string {
  const T = OWNER_MESSAGE_BOX_TEXTS;
  return `${esc(T.helpBefore)}<a href="${esc(href)}">${esc(T.helpLink)}</a>${esc(T.helpAfter)}`;
}
