// ─── A clinic's own corrections, written by customer service ─────────────────
// A2A dev-request 2026-12-28-cs-endringsvei-mangler-for-dental (Daniel's
// choice A, 2026-12-29): the server's change requests (cs-change-requests.ts)
// can change a clinic on finn-tannlege.com, with the same proof of ownership as
// on Rett fra Bonden.
//
// This file knows the clinic's fields: which a change request may set, what a
// value is stored as (planDentalField), the write itself
// (applyDentalOwnerCorrection) and whether the public page shows it
// (dentalFieldShown). Who may ask, the queue and the retries are in
// cs-change-requests.ts, the only caller; no HTTP route reaches the write.
//
// The write
//   - is one transaction, so a clinic never gets half a correction,
//   - records the source «owner» in field_provenance for each column, which is
//     also what makes the display rules show the value (Places, May import),
//   - locks the columns against the automatic writers (dental-owner-lock.ts),
//   - does NOT ask the enrichment write pause. The pause stops enrichment,
//     whose values have failed a spot check; a clinic correcting its own page
//     is not enrichment. Same line as the producer's own edit in
//     routes/marketplace.ts.

import { getDb } from "../database/db-factory";
import { mergeFieldProvenance } from "../routes/admin-knowledge";
import { isPlaceholderDescription } from "../routes/dental-seo";
import { clockTime, parseOpeningHoursText, timeMinutes, WEEKDAY_NAMES } from "../utils/opening-hours";
import { classifyPhoneForWrite, phonesMatch } from "./contact-normalizer";
import { classifyHjemmeside } from "./dental-hjemmeside-classifier";
import { DENTAL_ADDRESS_COLUMNS, DENTAL_OWNER_LOCK_COLUMN, parseDentalOwnerLocks } from "./dental-owner-lock";
import { DentalAgentSchema, type DentalAgent } from "./dental-store";
import { containsEmailAddress } from "./email-text-redact";
import { resolveKommuneFromPostnummer, poststedForPostnummer } from "./norway-postnummer";
import { parseAddressUnit } from "./opplevagent-address-unit";
import { canonicalOpeningHours } from "./places-display-policy";

/** Field name in a change request → the longest text it takes. Names as on Rett fra Bonden where the field is the same. */
export const DENTAL_OWNER_FIELDS: Record<string, { max: number }> = {
  name: { max: 200 },
  email: { max: 254 },
  phone: { max: 40 },
  mobile: { max: 40 },
  website: { max: 500 },
  bookingUrl: { max: 500 },
  address: { max: 300 },
  openingHours: { max: 1000 },
  about: { max: 2000 },
  acute: { max: 10 },
};

/** Fields an empty value clears. A clinic always has a name and a place, and «acute» says ja or nei. */
const CLEARABLE = new Set(["email", "phone", "mobile", "website", "bookingUrl", "openingHours", "about"]);

const COLUMN: Record<string, string> = {
  name: "navn",
  email: "epost",
  phone: "telefon",
  mobile: "mobil",
  website: "hjemmeside",
  bookingUrl: "online_booking_url",
  openingHours: "opening_hours",
  about: "om_oss",
  acute: "acute_vakt",
};

type HoursRow = { day: "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun"; open: string; close: string };
const DAYS: readonly HoursRow["day"][] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

/** What a field's value is stored as. */
export type DentalFieldPlan = { ok: true; set: Partial<DentalAgent> } | { ok: false; reason: string; expected?: string };

const no = (reason: string, expected?: string): DentalFieldPlan => ({ ok: false, reason, ...(expected ? { expected } : {}) });

function webAddress(value: string): string | null {
  const text = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  try {
    const u = new URL(text);
    if (!/^https?:$/.test(u.protocol) || !/^[^.\s]+(\.[^.\s]+)+$/.test(u.hostname) || u.username || u.password) return null;
    return text;
  } catch {
    return null;
  }
}

/**
 * «Man–fre 09:00–18:00, lør 10:00–14:00» as day rows. The clinic's opening
 * hours are rows on the page, so text that is not in the day-and-time form is
 * refused, not stored: «lørdag etter avtale» has no row.
 */
function hoursRows(value: string): HoursRow[] | null {
  const entries = parseOpeningHoursText(value.trim());
  if (!entries) return null;
  const rows: HoursRow[] = [];
  for (const e of entries) {
    if (e.open === undefined || e.close === undefined) continue; // «søn stengt»: a day without a row
    const open = clockTime(e.open);
    const close = clockTime(e.close);
    if (open === null || close === null || timeMinutes(open)! >= timeMinutes(close)! || close === "24:00") return null;
    for (const d of e.days) rows.push({ day: DAYS[d]!, open, close });
  }
  if (rows.length === 0) return null;
  return rows.sort((a, b) => DAYS.indexOf(a.day) - DAYS.indexOf(b.day) || a.open.localeCompare(b.open));
}

/** What `value` for `field` is stored as, or why it is refused. Pure. */
export function planDentalField(field: string, value: string, clinic: { org_nr?: string | null } = {}): DentalFieldPlan {
  const v = value.trim();
  if (!Object.prototype.hasOwnProperty.call(DENTAL_OWNER_FIELDS, field)) return no("ukjent_felt");
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) return no("kontrolltegn");
  if (v === "") {
    return CLEARABLE.has(field) ? { ok: true, set: { [COLUMN[field]!]: null } as Partial<DentalAgent> } : no("kan_ikke_tommes");
  }
  let set: Partial<DentalAgent>;
  switch (field) {
    case "name":
      set = { navn: v.replace(/\s+/g, " ") };
      if (!/\p{L}/u.test(v)) return no("ugyldig_navn");
      break;
    case "email":
      set = { epost: v.toLowerCase() };
      break;
    case "phone":
    case "mobile": {
      // The page shows only a number that is a Norwegian one, and never the org.nr.
      const c = classifyPhoneForWrite(v, clinic.org_nr);
      if (c.rejected) return no(`telefon_avvist: ${c.failedRules.join(", ")}`, "norsk nummer med 8 sifre");
      set = field === "phone" ? { telefon: v } : { mobil: v };
      break;
    }
    case "website": {
      const url = webAddress(v);
      if (!url) return no("ugyldig_nettadresse");
      const bad = classifyHjemmeside(url);
      if (bad.isBad) return no(`ikke_klinikkens_egen_nettside: ${bad.reason}`, "klinikkens egen nettside, ikke katalog eller sosiale medier");
      set = { hjemmeside: url };
      break;
    }
    case "bookingUrl": {
      const url = webAddress(v);
      if (!url) return no("ugyldig_nettadresse");
      set = { online_booking_url: url };
      break;
    }
    case "address": {
      const a = parseAddressUnit(v);
      if (!a.ok) return no(a.reason, "gate og husnummer, postnummer og poststed, f.eks. «Stavangergata 44B, 0467 Oslo»");
      const place = resolveKommuneFromPostnummer(a.postnummer);
      if (!("fylke" in place)) return no(`fylke_ikke_funnet: ${place.needs_review}`);
      set = { adresse: a.street, postnummer: a.postnummer, poststed: poststedForPostnummer(a.postnummer)!, fylke: place.fylke };
      break;
    }
    case "openingHours": {
      const rows = hoursRows(v);
      if (!rows) return no("apningstider_ikke_lest", "dager og klokkeslett, f.eks. «Man–fre 09:00–18:00, lør 10:00–14:00»");
      set = { opening_hours: rows };
      break;
    }
    case "about":
      // The page leaves out a text this short, and an e-mail address in one.
      if (isPlaceholderDescription(v)) return no("for_kort_tekst", "minst 20 tegn om klinikken");
      if (containsEmailAddress(v)) return no("epost_i_teksten", "e-postadressen settes i feltet email");
      set = { om_oss: v };
      break;
    default: {
      // acute: «Tar imot akuttpasienter». Never «Akuttvakt», which needs a
      // quote from the clinic's page (dental-acute-claim.ts).
      const word = v.toLowerCase();
      if (word !== "ja" && word !== "nei") return no("ugyldig_verdi", "«ja» eller «nei»");
      set = { acute_vakt: word === "ja" ? 1 : 0 };
    }
  }
  const checked = DentalAgentSchema.partial().safeParse(set);
  if (!checked.success) return no(`ugyldig_verdi: ${checked.error.issues[0]?.message ?? "avvist"}`);
  return { ok: true, set };
}

// ─── The stored row ──────────────────────────────────────────────────────────

type Row = Record<string, unknown>;

const OWNER_COLUMNS = [...new Set([...Object.values(COLUMN), ...DENTAL_ADDRESS_COLUMNS, "patient_focus"])];
const ROW_SQL = `SELECT id, org_nr, ${OWNER_COLUMNS.join(", ")}, lat, lng, geocode_source, geocode_confidence, website_ownership,
                        stage_v_pending_correction, field_provenance, ${DENTAL_OWNER_LOCK_COLUMN} AS owner_locks
                   FROM dental_agents WHERE id = ?`;

function readRow(id: string): Row | null {
  return (getDb("dental").prepare(ROW_SQL).get(id) as Row | undefined) ?? null;
}

function jsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string") return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function jsonList(raw: unknown): unknown[] {
  if (typeof raw !== "string") return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

const text = (v: unknown): string | null => (v === null || v === undefined || v === "" ? null : String(v));

/** The field as stored, as one text (the change request's snapshot and logs). */
export function dentalStoredText(id: string, field: string): string | null {
  const row = readRow(id);
  if (!row) return null;
  if (field === "address") {
    const place = [text(row.postnummer), text(row.poststed)].filter(Boolean).join(" ");
    return [text(row.adresse), place].filter(Boolean).join(", ") || null;
  }
  const column = COLUMN[field];
  return column ? text(row[column]) : null;
}

/** Is `value` what the clinic has stored for `field`? */
export function dentalFieldStored(id: string, field: string, value: string): boolean {
  const row = readRow(id);
  const plan = row && planDentalField(field, value, { org_nr: text(row.org_nr) });
  if (!row || !plan || !plan.ok) return false;
  return Object.entries(plan.set).every(([column, want]) => {
    if (column === "opening_hours") return canonicalOpeningHours(row.opening_hours) === canonicalOpeningHours(want);
    return text(row[column]) === text(want);
  });
}

// ─── The write ───────────────────────────────────────────────────────────────

export interface DentalMapPoint {
  lat: number;
  lon: number;
  confidence: string;
}

export type DentalOwnerCorrectionResult = { ok: true; columns: string[] } | { ok: false; reason: string };

/** Every column a correction of these fields touches, as stored now (for the change request's snapshot). */
export function dentalColumnsBefore(id: string, fields: readonly string[]): Record<string, unknown> | null {
  const row = readRow(id);
  if (!row) return null;
  const columns = new Set<string>();
  for (const f of fields) {
    if (f === "address") for (const c of [...DENTAL_ADDRESS_COLUMNS, "lat", "lng", "geocode_source", "geocode_confidence"]) columns.add(c);
    else if (COLUMN[f]) columns.add(COLUMN[f]!);
    if (f === "acute") columns.add("patient_focus");
  }
  return Object.fromEntries([...columns].map((c) => [c, row[c] ?? null]));
}

/**
 * Write the clinic's corrections in one transaction. `point` is the map point
 * of a new address, looked up before the call; without one an address is
 * refused, so the map never shows the old place under a new street.
 */
export function applyDentalOwnerCorrection(
  id: string,
  changes: Record<string, string>,
  ctx: { changeRequestId: string; now: Date; point?: DentalMapPoint | null },
): DentalOwnerCorrectionResult {
  const db = getDb("dental");
  const at = ctx.now.toISOString();
  return db.transaction((): DentalOwnerCorrectionResult => {
    const row = readRow(id);
    if (!row) return { ok: false, reason: "klinikken_finnes_ikke" };
    const set: Record<string, unknown> = {};
    const lockColumns = new Set<string>();
    for (const [field, value] of Object.entries(changes)) {
      const plan = planDentalField(field, value, { org_nr: text(row.org_nr) });
      if (!plan.ok) return { ok: false, reason: `${field}: ${plan.reason}` };
      Object.assign(set, plan.set);
      for (const c of Object.keys(plan.set)) lockColumns.add(c);
    }
    if (Object.keys(set).length === 0) return { ok: false, reason: "ingen_endringer" };

    const provenance = jsonObject(row.field_provenance);
    if ("adresse" in set) {
      if (!ctx.point) return { ok: false, reason: "address: kartpunkt_mangler" };
      Object.assign(set, { lat: ctx.point.lat, lng: ctx.point.lon, geocode_source: "kartverket", geocode_confidence: ctx.point.confidence });
    }
    if ("hjemmeside" in set && text(set.hjemmeside) !== text(row.hjemmeside)) {
      // The verifier's verdict was about the old site; it looks at the new one
      // on its next round.
      Object.assign(set, { website_ownership: null, website_ownership_checked_at: null, website_ownership_streak: 0 });
    }
    if ("opening_hours" in set) {
      // Stage V's parked correction is about the old hours, and hides the
      // hours for as long as it stands (dental-places-display.ts).
      const pending = jsonObject(row.stage_v_pending_correction);
      delete pending.opening_hours;
      set.stage_v_pending_correction = Object.keys(pending).length ? JSON.stringify(pending) : null;
    }
    if ("acute_vakt" in set) {
      // An old source's quote must not turn «ja» into «Akuttvakt» on a clinic
      // that did not have it, and says nothing when the answer is «nei».
      if (set.acute_vakt === 0 || row.acute_vakt !== 1) delete provenance.acute_vakt;
      if (set.acute_vakt === 0) {
        // «akutt» as a patient group gives the same badge (resolveAcuteClaim).
        const focus = jsonList(row.patient_focus);
        const kept = focus.filter((f) => !(typeof f === "string" && /akutt/i.test(f)));
        if (kept.length !== focus.length) set.patient_focus = kept;
        lockColumns.add("patient_focus");
      }
    }

    const sources: Record<string, { sources: Array<{ source_type: string; value: string; fetched_at: string }> }> = {};
    for (const column of lockColumns) {
      const value = set[column];
      if (value === null || value === undefined) continue;
      sources[column] = { sources: [{ source_type: "owner", value: typeof value === "string" ? value : JSON.stringify(value), fetched_at: at }] };
    }
    set.field_provenance = mergeFieldProvenance(provenance, sources, { keepAuditEntries: true });
    const locks = parseDentalOwnerLocks(row.owner_locks);
    for (const column of lockColumns) locks[column] = { at, by: `cs-change-request:${ctx.changeRequestId}` };
    set[DENTAL_OWNER_LOCK_COLUMN] = locks;

    const names = Object.keys(set);
    const bound = names.map((c) => {
      const value = set[c];
      return value !== null && typeof value === "object" ? JSON.stringify(value) : value;
    });
    const res = db.prepare(`UPDATE dental_agents SET ${names.map((c) => `${c} = ?`).join(", ")}, updated_at = datetime('now') WHERE id = ?`).run(...bound, id);
    return res.changes === 1 ? { ok: true, columns: [...lockColumns] } : { ok: false, reason: "ingen_rad_endret" };
  })();
}

// ─── Read-back from the public page ──────────────────────────────────────────

/** The clinic's own part of its page: the cards of other clinics in the same place come after this heading. */
export function clinicOwnPart(html: string): string {
  const cut = html.search(/<h2>\s*Flere tannleger i /);
  return cut === -1 ? html : html.slice(0, cut);
}

/** The opening-hours table on the clinic's page, as day rows. */
export function shownHoursRows(html: string): HoursRow[] {
  const table = /<table class="hours-table"[^>]*>([\s\S]*?)<\/table>/.exec(html)?.[1] ?? "";
  const rows: HoursRow[] = [];
  for (const m of table.matchAll(/<tr><td>([^<]+)<\/td><td>(\d{2}:\d{2})–(\d{2}:\d{2})<\/td>/g)) {
    const day = WEEKDAY_NAMES.no.indexOf(m[1]!);
    if (day !== -1) rows.push({ day: DAYS[day]!, open: m[2]!, close: m[3]! });
  }
  return rows;
}

/** Page text with tags out and entities read, for comparing with a stored text. */
function pageText(html: string): string {
  return html
    .replace(/<[^<>]*>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&#x27;/gi, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

const telLinks = (html: string): string[] => [...html.matchAll(/href="tel:([^"]+)"/g)].map((m) => m[1]!);

/** «Hjemmeside» as the page writes it: the address without its protocol. */
const bareAddress = (url: string): string => url.replace(/^https?:\/\//i, "").toLowerCase();

/**
 * Does the clinic's page show `value` for `field` (for an empty value: no
 * longer show anything there)? `street` is the page's JSON-LD streetAddress
 * values. An e-mail may stand behind «Vis e-post», so the caller also accepts
 * it from the database.
 */
export function dentalFieldShown(field: string, value: string, html: string, street: readonly string[]): boolean {
  const own = clinicOwnPart(html);
  const plan = planDentalField(field, value);
  if (!plan.ok) return false;
  const set = plan.set;
  const cleared = value.trim() === "";
  const words = pageText(own);
  switch (field) {
    case "name": {
      const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(own)?.[1] ?? "";
      return pageText(h1) === set.navn!.toLowerCase();
    }
    case "phone":
    case "mobile": {
      const want = field === "phone" ? set.telefon : set.mobil;
      // Cleared: the page has no line with this label.
      if (cleared) return !own.includes(`<div class="info-label">${field === "phone" ? "Telefon" : "Mobil"}</div>`);
      return telLinks(own).some((t) => phonesMatch(t, want!));
    }
    case "website":
      if (cleared) return !own.includes('<div class="info-label">Hjemmeside</div>');
      return words.includes(bareAddress(set.hjemmeside!));
    case "bookingUrl":
      // The link goes through the counting redirect, so the page has the button, not the address.
      return /class="btn-book"/.test(own) !== cleared;
    case "address":
      return (street.includes(set.adresse!) || words.includes(set.adresse!.toLowerCase())) && words.includes(set.postnummer!);
    case "openingHours": {
      const rows = shownHoursRows(own);
      return cleared ? rows.length === 0 : canonicalOpeningHours(rows) === canonicalOpeningHours(set.opening_hours);
    }
    case "about":
      return cleared ? !own.includes("<h2>Om klinikken</h2>") : words.includes(value.replace(/\s+/g, " ").trim().toLowerCase());
    case "email":
      return cleared ? !/<div class="info-label">E-post<\/div>/.test(own) : words.includes(set.epost!);
    default:
      // The class on an element, not the rule in the page's own CSS.
      return /class="[^"]*\bbadge-akutt\b/.test(own) === (set.acute_vakt === 1);
  }
}
