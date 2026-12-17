/**
 * «Produsentløftet» P4-2 / P4-3 / P4-4 (A2A dev-request 2026-12-15-
 * produsentloftet-p4-sjekk-og-lavere-terskel-inn): the queue behind «Vi lager
 * profilen for deg» and «Tips oss om en produsent», on Rett fra Bonden and
 * Opplevagent.
 *
 * What the queue is, and is not:
 *  - One row per request or tip in `profile_requests`. A person works the
 *    queue through /admin/profile-requests. The answer is due within
 *    PROFILE_REQUEST_DUE_BUSINESS_DAYS working days; the morning report
 *    (cs-watchdog buildDailyDigest) has a line for the queue and a finding
 *    when a row has waited longer.
 *  - NOTHING here creates, changes or publishes a profile. A profile is made
 *    the way it is today (self-registration and its review, or the admin
 *    register route), with the checks that apply there. Closing a row only
 *    records what happened and, for a request, may send the submitter one
 *    e-mail with a link to a profile that is ALREADY public.
 *  - A tip stores a name and a place: nothing about the person who sent it
 *    (no e-mail, no IP, no User-Agent).
 *  - A request stores the submitter's e-mail address for the reply only. It
 *    is deleted in the same statement that closes the row.
 */
import { randomUUID } from "crypto";
import type Database from "better-sqlite3";
import { isBlocked } from "./blocklist-service";
import { hasInternalNote, looksLikeCodeArtifact, looksLikeThemeSpam } from "./description-quality";
import { businessDaysSince } from "./gardssalg-self-register";
import { isOpplevagentProfileRequestsEnabled, isRfbProfileRequestsEnabled } from "./veier-inn-flags";

export type ProfileRequestPlatform = "rfb" | "opplevagent";
export type ProfileRequestKind = "lag_profil" | "tips";
export type ProfileRequestOutcome = "profile_ready" | "already_listed" | "not_eligible" | "spam" | "no_action";

export const PROFILE_REQUEST_OUTCOMES: readonly ProfileRequestOutcome[] = ["profile_ready", "already_listed", "not_eligible", "spam", "no_action"];

/** The answer is due within this many working days (the case's «svar innen tre virkedager»). */
export const PROFILE_REQUEST_DUE_BUSINESS_DAYS = 3;

/** With this many open rows on a platform the forms stop taking new ones (a flood must not bury real requests). */
export const PROFILE_REQUESTS_MAX_OPEN = 500;

export const PROFILE_REQUEST_LIMITS = { name: 120, place: 80, linkOrPhone: 300, email: 254 } as const;

export interface ProfileRequestRow {
  id: string;
  platform: ProfileRequestPlatform;
  kind: ProfileRequestKind;
  name: string;
  place: string;
  link_or_phone: string | null;
  reply_email: string | null;
  status: "open" | "closed";
  outcome: ProfileRequestOutcome | null;
  profile_ref: string | null;
  note: string | null;
  created_at: string;
  closed_at: string | null;
}

/** Created at startup by database/init.ts; also callable from tests. Additive and idempotent. */
export function ensureProfileRequestsTable(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS profile_requests (
      id TEXT PRIMARY KEY,
      platform TEXT NOT NULL CHECK (platform IN ('rfb', 'opplevagent')),
      kind TEXT NOT NULL CHECK (kind IN ('lag_profil', 'tips')),
      name TEXT NOT NULL,
      place TEXT NOT NULL,
      link_or_phone TEXT,
      reply_email TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
      outcome TEXT,
      profile_ref TEXT,
      note TEXT,
      created_at TEXT NOT NULL,
      closed_at TEXT,
      CHECK (kind = 'lag_profil' OR reply_email IS NULL),
      CHECK (status = 'open' OR reply_email IS NULL)
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_profile_requests_open ON profile_requests(platform, status, created_at)`);
}

export function profileRequestsEnabled(platform: ProfileRequestPlatform, env: NodeJS.ProcessEnv = process.env): boolean {
  return platform === "rfb" ? isRfbProfileRequestsEnabled(env) : isOpplevagentProfileRequestsEnabled(env);
}

// ─── Reading a submitted form ───────────────────────────────────────────────

export type ProfileRequestField = "name" | "place" | "link_or_phone" | "email";

export interface ProfileRequestInput {
  name: string;
  place: string;
  linkOrPhone: string | null;
  email: string | null;
}

export type ProfileRequestParse =
  | { ok: true; input: ProfileRequestInput }
  | { ok: false; errors: Partial<Record<ProfileRequestField, string>>; values: Record<ProfileRequestField, string> };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function oneLine(v: unknown): string {
  return typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim() : "";
}

/** Text that is not a name or a place: code, an internal note, theme spam, a link, markup. */
function looksLikeJunk(text: string): boolean {
  return looksLikeCodeArtifact(text) || hasInternalNote(text) || looksLikeThemeSpam(text) || /https?:\/\/|www\.|[<>{}]/i.test(text);
}

/** A link (a host with a dot) or a phone number (at least eight digits). */
export function isLinkOrPhone(text: string): boolean {
  if (/[<>{}"'`\\]/.test(text)) return false;
  const digits = text.replace(/\D/g, "");
  if (/^[+\d][\d\s()-]*$/.test(text)) return digits.length >= 8 && digits.length <= 15;
  return /^(https?:\/\/)?([a-z0-9æøå-]+\.)+[a-zæøå]{2,}(\/\S*)?$/i.test(text);
}

/**
 * Validates one submitted form. Field errors are shown beside the field, in
 * the language of the page (English exists for the tip form on Rett fra
 * Bonden). `kind` decides which fields exist: a tip has a name and a place
 * only, and anything else in the body is ignored.
 */
export function parseProfileRequestForm(kind: ProfileRequestKind, body: Record<string, unknown> | null | undefined, lang: "no" | "en" = "no"): ProfileRequestParse {
  const b = body || {};
  const en = lang === "en";
  const values: Record<ProfileRequestField, string> = {
    name: oneLine(b.name),
    place: oneLine(b.place),
    link_or_phone: kind === "lag_profil" ? oneLine(b.link_or_phone) : "",
    email: kind === "lag_profil" ? oneLine(b.email).toLowerCase() : "",
  };
  const errors: Partial<Record<ProfileRequestField, string>> = {};
  if (values.name.length < 2) errors.name = en ? "Write the name." : "Skriv navnet.";
  else if (values.name.length > PROFILE_REQUEST_LIMITS.name) errors.name = en ? `The name can have up to ${PROFILE_REQUEST_LIMITS.name} characters.` : `Navnet kan ha inntil ${PROFILE_REQUEST_LIMITS.name} tegn.`;
  else if (looksLikeJunk(values.name)) errors.name = en ? "Write only the name." : "Skriv bare navnet.";
  if (values.place.length < 2) errors.place = en ? "Write the place." : "Skriv stedet.";
  else if (values.place.length > PROFILE_REQUEST_LIMITS.place) errors.place = en ? `The place can have up to ${PROFILE_REQUEST_LIMITS.place} characters.` : `Stedet kan ha inntil ${PROFILE_REQUEST_LIMITS.place} tegn.`;
  else if (looksLikeJunk(values.place)) errors.place = en ? "Write only the place." : "Skriv bare stedet.";
  if (kind === "lag_profil") {
    if (!values.link_or_phone) errors.link_or_phone = "Skriv en lenke eller et telefonnummer.";
    else if (values.link_or_phone.length > PROFILE_REQUEST_LIMITS.linkOrPhone) errors.link_or_phone = `Feltet kan ha inntil ${PROFILE_REQUEST_LIMITS.linkOrPhone} tegn.`;
    else if (!isLinkOrPhone(values.link_or_phone)) errors.link_or_phone = "Skriv én lenke eller ett telefonnummer.";
    if (!values.email) errors.email = "Skriv e-postadressen din.";
    else if (values.email.length > PROFILE_REQUEST_LIMITS.email || !EMAIL_RE.test(values.email)) errors.email = "Sjekk e-postadressen.";
  }
  if (Object.keys(errors).length) return { ok: false, errors, values };
  return {
    ok: true,
    input: {
      name: values.name,
      place: values.place,
      linkOrPhone: kind === "lag_profil" ? values.link_or_phone : null,
      email: kind === "lag_profil" ? values.email : null,
    },
  };
}

// ─── Writing ────────────────────────────────────────────────────────────────

export type ProfileRequestSubmitResult =
  | { status: "stored"; id: string }
  /** The same name and place (for a request: from the same address) is already waiting in the queue: nothing new is stored. */
  | { status: "duplicate" }
  /** The submitter's e-mail address is on the blocklist: nothing is stored, and the answer is the same as for a stored row. */
  | { status: "blocked" }
  | { status: "queue_full" };

/**
 * Stores one request or tip. Synchronous (one transaction), so two identical
 * submissions at once give one row. Never touches `agents` or any other table.
 */
export function submitProfileRequest(
  db: Database.Database,
  platform: ProfileRequestPlatform,
  kind: ProfileRequestKind,
  input: ProfileRequestInput,
  now: Date = new Date(),
): ProfileRequestSubmitResult {
  if (kind === "lag_profil" && input.email && isBlocked({ email: input.email }).blocked) return { status: "blocked" };
  return db.transaction((): ProfileRequestSubmitResult => {
    const open = (db.prepare(`SELECT COUNT(*) AS n FROM profile_requests WHERE platform = ? AND status = 'open'`).get(platform) as { n: number }).n;
    if (open >= PROFILE_REQUESTS_MAX_OPEN) return { status: "queue_full" };
    // The same thing sent twice. A request is the same only when it comes from the
    // same address: another person asking about the same producer is promised an
    // answer too, so that row is stored. Compared here and not in SQL: SQLite's
    // LOWER() leaves Æ, Ø and Å alone. At most PROFILE_REQUESTS_MAX_OPEN rows.
    const key = (name: string, place: string, email: string | null) =>
      `${name.toLocaleLowerCase("nb")}\u0000${place.toLocaleLowerCase("nb")}\u0000${kind === "lag_profil" ? (email || "").toLowerCase() : ""}`;
    const wanted = key(input.name, input.place, input.email);
    const openRows = db.prepare(`SELECT name, place, reply_email FROM profile_requests WHERE platform = ? AND kind = ? AND status = 'open'`).all(platform, kind) as Array<{ name: string; place: string; reply_email: string | null }>;
    if (openRows.some((r) => key(r.name, r.place, r.reply_email) === wanted)) return { status: "duplicate" };
    const id = randomUUID();
    db.prepare(
      `INSERT INTO profile_requests (id, platform, kind, name, place, link_or_phone, reply_email, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
    ).run(id, platform, kind, input.name, input.place, kind === "lag_profil" ? input.linkOrPhone : null, kind === "lag_profil" ? input.email : null, now.toISOString());
    return { status: "stored", id };
  })();
}

export function getProfileRequest(db: Database.Database, id: string): ProfileRequestRow | null {
  return (db.prepare(`SELECT * FROM profile_requests WHERE id = ?`).get(id) as ProfileRequestRow | undefined) ?? null;
}

export interface ProfileRequestListEntry extends ProfileRequestRow {
  age_business_days: number | null;
  overdue: boolean;
}

export function isProfileRequestOverdue(ageBusinessDays: number | null): boolean {
  return ageBusinessDays !== null && ageBusinessDays > PROFILE_REQUEST_DUE_BUSINESS_DAYS;
}

/** The queue, oldest first. `status` "open" (default) or "closed" (newest closed first, at most `limit`). */
export function listProfileRequests(
  db: Database.Database,
  opts: { platform?: ProfileRequestPlatform; status?: "open" | "closed"; limit?: number } = {},
  now: Date = new Date(),
): ProfileRequestListEntry[] {
  const status = opts.status === "closed" ? "closed" : "open";
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 200)), 500);
  const where = [`status = ?`];
  const params: unknown[] = [status];
  if (opts.platform) { where.push(`platform = ?`); params.push(opts.platform); }
  const order = status === "open" ? `created_at ASC, id ASC` : `closed_at DESC, id ASC`;
  const rows = db.prepare(`SELECT * FROM profile_requests WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ?`).all(...params, limit) as ProfileRequestRow[];
  return rows.map((r) => {
    const age = r.status === "open" ? businessDaysSince(r.created_at, now) : null;
    return { ...r, age_business_days: age, overdue: isProfileRequestOverdue(age) };
  });
}

/**
 * Closes an open row and deletes the submitter's e-mail address in the same
 * statement. false when the row is not open (unknown id, or closed already).
 */
export function closeProfileRequest(
  db: Database.Database,
  id: string,
  o: { outcome: ProfileRequestOutcome; profileRef?: string | null; note?: string | null },
  now: Date = new Date(),
): boolean {
  const note = o.note ? oneLine(o.note).slice(0, 500) : null;
  const r = db
    .prepare(`UPDATE profile_requests SET status = 'closed', outcome = ?, profile_ref = ?, note = ?, closed_at = ?, reply_email = NULL WHERE id = ? AND status = 'open'`)
    .run(o.outcome, o.profileRef ? String(o.profileRef).slice(0, 300) : null, note, now.toISOString(), id);
  return r.changes === 1;
}

// ─── The morning report ─────────────────────────────────────────────────────

export interface ProfileRequestQueueAge {
  platform: ProfileRequestPlatform;
  open: number;
  oldest_created_at: string | null;
  oldest_business_days: number | null;
  overdue: boolean;
}

const QUEUE_LABEL: Record<ProfileRequestPlatform, string> = {
  rfb: "Forespørsler og tips, Rett fra Bonden",
  opplevagent: "Forespørsler og tips, Opplevagent",
};

/**
 * One entry per platform whose forms are switched on, and one per platform
 * that still has open rows although its forms are switched off: the people
 * who sent them were told they would get an answer, and switching the forms
 * off (the rollback) does not answer them. A platform with the switch off and
 * no open rows gives no entry, so the report is as before until the forms
 * have been used. null when the table is missing in this database while a
 * form is switched on.
 */
export function profileRequestQueueAges(db: Database.Database, now: Date = new Date(), env: NodeJS.ProcessEnv = process.env): ProfileRequestQueueAge[] | null {
  try {
    const out: ProfileRequestQueueAge[] = [];
    for (const platform of ["rfb", "opplevagent"] as const) {
      const row = db.prepare(`SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM profile_requests WHERE platform = ? AND status = 'open'`).get(platform) as { n: number; oldest: string | null };
      const open = Number(row?.n ?? 0);
      if (open === 0 && !profileRequestsEnabled(platform, env)) continue;
      const oldest = open > 0 ? row?.oldest ?? null : null;
      const days = oldest ? businessDaysSince(oldest, now) : null;
      out.push({ platform, open, oldest_created_at: oldest, oldest_business_days: days, overdue: isProfileRequestOverdue(days) });
    }
    return out;
  } catch {
    // No table: unknown while a form is switched on; nothing to report while both are off (as before the forms existed).
    return (["rfb", "opplevagent"] as const).some((p) => profileRequestsEnabled(p, env)) ? null : [];
  }
}

/**
 * The queue's lines in the morning report, in the form the two review queues
 * have there, and one finding per platform with a row older than the limit.
 * No lines at all while both switches are off and no row is open.
 */
export function profileRequestDigestLines(ages: ProfileRequestQueueAge[] | null): { lines: string[]; findings: string[] } {
  const lines: string[] = [];
  const findings: string[] = [];
  if (ages === null) return { lines: ["• Forespørsler og tips: ukjent (tabellen finnes ikke)"], findings };
  for (const a of ages) {
    const label = QUEUE_LABEL[a.platform];
    if (a.open === 0) { lines.push(`• ${label}: 0 åpne`); continue; }
    const days = a.oldest_business_days === null ? "ukjent alder" : `${a.oldest_business_days} virkedag${a.oldest_business_days === 1 ? "" : "er"}`;
    const date = a.oldest_created_at ? ` (${String(a.oldest_created_at).slice(0, 10)})` : "";
    const openTxt = `${a.open} ${a.open === 1 ? "åpen" : "åpne"}`;
    lines.push(`• ${label}: ${openTxt}, eldste ${days}${date}${a.overdue ? " ⚠" : ""}`);
    if (a.overdue) {
      findings.push(`FUNN: ${label} har en rad som har ventet ${days} (over ${PROFILE_REQUEST_DUE_BUSINESS_DAYS}) — ${openTxt}. Køen: GET /admin/profile-requests.`);
    }
  }
  return { lines, findings };
}
