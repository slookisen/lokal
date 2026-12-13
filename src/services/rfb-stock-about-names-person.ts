// ─── RFB stock count: stored «om oss» texts that name a private person ──────
//
// A2A dev-request 2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn,
// spec point 5 (AK4). The write guard (services/about-text-guard.ts, reason
// about_names_person) stops NEW automatic about texts that name a private
// person; this counts the STORED stock: it runs the same names rule
// (findPersonNames, with the profile's own name as the exception) over the
// about text of every RFB profile and stores the outcome per profile in
// rfb_stock_about_names_person:
//   names_person — the stored about names at least one person;
//   clean        — it names none;
//   empty        — no stored about (blank or NULL); not counted as a text.
// Each row also carries the about text's source (see aboutSourceOf) and how
// many distinct names matched. The names themselves and any contact data are
// never stored.
//
// READ-ONLY towards profiles: it reads agents / agent_knowledge /
// agent_knowledge_audit and writes nothing but its own table. Owner-written,
// curated and admin-corrected texts are counted under their own source and
// never modified. No LLM, no network; one synchronous pass (~1,400 rows).
// A run replaces the whole table (profiles that left the population drop
// out), inside one transaction.

import { randomUUID } from "crypto";
import type Database from "better-sqlite3";
import { findPersonNames } from "./about-text-guard";
import { isAdminCorrectedAbout } from "./admin-corrected-about";
import { RFB_STOCK_POPULATION_SQL } from "./rfb-stock-field-check";

export type AboutNamesOutcome = "names_person" | "clean" | "empty";

/** Source labels that do not come from a provenance record's source_type. */
export const ABOUT_SOURCE_CONTENT_CORRECTION = "content-correction";
export const ABOUT_SOURCE_OWNER = "owner";
export const ABOUT_SOURCE_CURATED = "curated";
export const ABOUT_SOURCE_UNKNOWN = "unknown";

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function provenanceRecords(entry: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(entry)) return entry.filter((r) => r && typeof r === "object") as Array<Record<string, unknown>>;
  if (entry && typeof entry === "object") {
    const sources = (entry as { sources?: unknown }).sources;
    if (Array.isArray(sources)) return sources.filter((r) => r && typeof r === "object") as Array<Record<string, unknown>>;
    return [entry as Record<string, unknown>];
  }
  return [];
}

/**
 * The about text's source, PURE given its inputs. In order:
 *   adminCorrected                      -> content-correction
 *   curated_fields.about.by === "owner" -> owner
 *   curated_fields.about (other locks)  -> curated
 *   field_provenance.about: the record for the stored value wins, then the
 *   latest fetched_at (later position breaks ties) — the same pick as
 *   latestFieldSourceRecord — and its source_type (or legacy `source`);
 *   otherwise                           -> unknown
 */
export function aboutSourceOf(input: {
  about: string;
  fieldProvenance: unknown;
  curatedFields: unknown;
  adminCorrected: boolean;
}): string {
  if (input.adminCorrected) return ABOUT_SOURCE_CONTENT_CORRECTION;
  const curated = parseJsonObject(input.curatedFields)?.about;
  if (curated && typeof curated === "object") {
    return (curated as { by?: unknown }).by === "owner" ? ABOUT_SOURCE_OWNER : ABOUT_SOURCE_CURATED;
  }
  const prov = parseJsonObject(input.fieldProvenance);
  const target = input.about.trim().toLowerCase();
  let best: { type: string | null; valueMatch: boolean; at: number } | null = null;
  for (const rec of provenanceRecords(prov?.about)) {
    const valueMatch = typeof rec.value === "string" && rec.value.trim().toLowerCase() === target;
    const parsed = typeof rec.fetched_at === "string" ? Date.parse(rec.fetched_at) : NaN;
    const at = Number.isFinite(parsed) ? parsed : -Infinity;
    const rawType = typeof rec.source_type === "string" ? rec.source_type : typeof rec.source === "string" ? rec.source : "";
    const type = rawType.trim() || null;
    if (!best || (valueMatch && !best.valueMatch) || (valueMatch === best.valueMatch && at >= best.at)) {
      best = { type, valueMatch, at };
    }
  }
  return best?.type ?? ABOUT_SOURCE_UNKNOWN;
}

export interface AboutNamesPersonSummary {
  run_id: string | null;
  checked_at: string | null;
  /** RFB profiles in the last run (every outcome). */
  profiles: number;
  /** Profiles with a stored about text (names_person + clean). */
  with_about: number;
  names_person: number;
  clean: number;
  empty: number;
  /** Per about source: names_person / clean counts (empty rows are left out). */
  by_source: Record<string, { names_person: number; clean: number }>;
}

/** Read the stored outcome rows into the response shape. Read-only. */
export function summarizeAboutNamesPerson(db: Database.Database): AboutNamesPersonSummary {
  const rows = db
    .prepare(
      `SELECT outcome, source, COUNT(*) AS n FROM rfb_stock_about_names_person GROUP BY outcome, source ORDER BY source`,
    )
    .all() as Array<{ outcome: AboutNamesOutcome; source: string; n: number }>;
  const last = db
    .prepare(`SELECT run_id, checked_at FROM rfb_stock_about_names_person ORDER BY checked_at DESC LIMIT 1`)
    .get() as { run_id: string; checked_at: string } | undefined;
  const out: AboutNamesPersonSummary = {
    run_id: last?.run_id ?? null,
    checked_at: last?.checked_at ?? null,
    profiles: 0,
    with_about: 0,
    names_person: 0,
    clean: 0,
    empty: 0,
    by_source: {},
  };
  for (const r of rows) {
    out.profiles += r.n;
    out[r.outcome] += r.n;
    if (r.outcome === "empty") continue;
    out.with_about += r.n;
    const s = (out.by_source[r.source] ??= { names_person: 0, clean: 0 });
    s[r.outcome] += r.n;
  }
  return out;
}

/**
 * Scan every RFB profile's stored about, replace rfb_stock_about_names_person
 * with the outcome per profile, and return the summary. Writes only that table.
 */
export function countStoredAboutNamesPerson(db: Database.Database): AboutNamesPersonSummary {
  const profiles = db
    .prepare(
      `SELECT a.id AS agent_id, a.name AS name, k.about AS about,
              k.field_provenance AS field_provenance, k.curated_fields AS curated_fields
         FROM agents a
         LEFT JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE ${RFB_STOCK_POPULATION_SQL}
        ORDER BY a.id`,
    )
    .all() as Array<{
    agent_id: string;
    name: string | null;
    about: string | null;
    field_provenance: string | null;
    curated_fields: string | null;
  }>;
  const runId = randomUUID();
  const checkedAt = new Date().toISOString();
  const rows = profiles.map((p) => {
    const about = typeof p.about === "string" ? p.about : "";
    if (!about.trim()) {
      return { agent_id: p.agent_id, outcome: "empty" as const, source: ABOUT_SOURCE_UNKNOWN, matched: 0 };
    }
    const names = findPersonNames(about, p.name);
    const source = aboutSourceOf({
      about,
      fieldProvenance: p.field_provenance,
      curatedFields: p.curated_fields,
      adminCorrected: isAdminCorrectedAbout(db, p.agent_id),
    });
    return {
      agent_id: p.agent_id,
      outcome: names.length > 0 ? ("names_person" as const) : ("clean" as const),
      source,
      matched: names.length,
    };
  });
  const insert = db.prepare(
    `INSERT INTO rfb_stock_about_names_person (agent_id, outcome, source, matched_names, run_id, checked_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    db.prepare(`DELETE FROM rfb_stock_about_names_person`).run();
    for (const r of rows) insert.run(r.agent_id, r.outcome, r.source, r.matched, runId, checkedAt);
  })();
  return summarizeAboutNamesPerson(db);
}
