/**
 * recently-enriched-sample.ts — shared helpers for the `include_stored=1`
 * top-up on the three verifier spot-check sample endpoints:
 *   GET /api/marketplace/admin/agents/recently-enriched   (marketplace.ts)
 *   GET /api/tannlege/admin/agents/recently-enriched      (dental.ts)
 *   GET /api/opplevelser/admin/providers/recently-enriched (opplevelser.ts)
 *
 * Why: the endpoints only return rows enriched inside the `since` window. While
 * a vertical's enrichment writes are paused the window is empty, the weekly
 * spot-check records `insufficient_sample`, and the pause blinds its own
 * follow-up measurement. With `include_stored=1` the sample is topped up with
 * random rows of content already stored in the DB (enriched at some point,
 * outside the window), each row marked with `sample_source`.
 *
 * Read-only. Default (param absent / any value other than the literal "1")
 * leaves every endpoint's response byte-identical to before.
 */

import { latestFieldSourceRecord } from "../services/field-spot-check-site-search";

export type SampleSource = "recent" | "stored";

/** Only the literal value "1" enables the top-up (same rule as with_fields). */
export function wantsStoredTopUp(param: unknown): boolean {
  return param === "1";
}

/**
 * `AND <column> NOT IN (?, ?, …)` with one bound parameter per id, or an empty
 * clause when there is nothing to exclude. `column` is always a hard-coded
 * identifier from the caller, never request input.
 */
export function notInClause(column: string, ids: string[]): { sql: string; params: string[] } {
  if (ids.length === 0) return { sql: "", params: [] };
  return { sql: `AND ${column} NOT IN (${ids.map(() => "?").join(", ")})`, params: ids };
}

/**
 * Recent rows first, then stored rows not already present (by id), capped at
 * `limit`. Every row gets a `sample_source` marker; counts are returned for the
 * top-level `sample_source_counts`.
 */
export function mergeSample<T extends { id: string }>(
  recent: T[],
  stored: T[],
  limit: number,
): { rows: Array<T & { sample_source: SampleSource }>; counts: { recent: number; stored: number } } {
  const seen = new Set<string>();
  const rows: Array<T & { sample_source: SampleSource }> = [];
  for (const r of recent) {
    if (rows.length >= limit) break;
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    rows.push({ ...r, sample_source: "recent" });
  }
  const recentCount = rows.length;
  for (const r of stored) {
    if (rows.length >= limit) break;
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    rows.push({ ...r, sample_source: "stored" });
  }
  return { rows, counts: { recent: recentCount, stored: rows.length - recentCount } };
}

// ── fresh / stock marking (RFB spot-check sample) ─────────────────────────────
// Dev-request 2026-11-30-stikkproeve-leser-kildesiden-og-pause-paa-ferske-
// skrivinger, part B1: the write pause is to be computed on FRESH writes only.
// Each checkable field in the sample is marked `fresh` when the provenance
// record for its stored value (picked exactly as the spot-check picks the
// field's source: latestFieldSourceRecord) is dated inside the sample window,
// otherwise `stock` (older, undated, or no provenance at all).

export type FieldFreshness = "fresh" | "stock";

export interface FieldFreshnessEntry {
  freshness: FieldFreshness;
  /** fetched_at of the provenance record used, or null when none/undated. */
  source_date: string | null;
  /** source_url of that record, or null. */
  source_url: string | null;
}

/** Checkable fields -> provenance keys (RFB writes the field name). */
export const SPOT_CHECK_FIELD_PROVENANCE_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  phone: ["phone"],
  address: ["address"],
  about: ["about"],
});

/**
 * fresh/stock per checkable field with a non-blank stored value (fields with
 * nothing stored are not checked by the spot-check and are left out). PURE.
 */
export function computeFieldFreshness(
  provenance: Record<string, unknown> | null | undefined,
  storedValues: Readonly<Record<string, string | null | undefined>>,
  sinceMs: number,
): Record<string, FieldFreshnessEntry> {
  const out: Record<string, FieldFreshnessEntry> = {};
  for (const [field, keys] of Object.entries(SPOT_CHECK_FIELD_PROVENANCE_KEYS)) {
    const stored = storedValues[field];
    if (typeof stored !== "string" || !stored.trim()) continue;
    const rec = latestFieldSourceRecord(provenance, keys, stored, { requireSourceUrl: false });
    const at = rec?.fetched_at ? Date.parse(rec.fetched_at) : NaN;
    out[field] = {
      freshness: Number.isFinite(at) && at >= sinceMs ? "fresh" : "stock",
      source_date: rec?.fetched_at ?? null,
      source_url: rec?.source_url ?? null,
    };
  }
  return out;
}

/** True when at least one field is marked fresh (B1 eligibility). */
export function hasFreshField(freshness: Readonly<Record<string, FieldFreshnessEntry>>): boolean {
  return Object.values(freshness).some((f) => f.freshness === "fresh");
}
