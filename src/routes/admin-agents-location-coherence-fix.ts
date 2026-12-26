// ─── Admin: POST /admin/agents/location-coherence-fix ───────────────────────
//
// dev-request 2026-12-04-rfb-gamle-feil-i-sted-og-avstand, slice S3. Fixes the
// rows S1 (GET /admin/agents/location-coherence) puts in the
// `postnummer_mismatch` class: the postnummer written in the address text
// differs from the stored agent_knowledge.postal_code (Myrvang Gård:
// "Sundliveien 416, 9360 Bardu", stored 9107, city Tromsø).
//
// DRY-RUN IS THE DEFAULT. Only a JSON body with `apply` set to the boolean
// `true` writes; anything else (no body, "true", 1, dry_run:false, …) is a
// dry-run that makes no DB writes and no audit rows.
//
// A row is fixed only when Kartverket (adresser/v1/sok, through the postal
// backfill's probeKartverket — the same client, behind the shared
// kartverket-budget token bucket) finds the street with the postnummer from
// the address text and every hit carries exactly that postnummer. No match, a
// transport error (probeKartverket folds those into no_match), an ambiguous or
// truncated answer, or a different postnummer: the row is reported with a
// reason and left alone.
//
// On a fix:
//   - agent_knowledge.postal_code := the address-text postnummer;
//   - agents.city := the kommune of that postnummer from the bundled register
//     (resolveKommuneFromPostnummer) — unless the stored city already is the
//     poststed or kommune of the new postnummer, then it is kept;
//   - the geocode fields are reset through geocodeInvalidationFor(), the same
//     helper PUT /admin/knowledge uses, so the geocode worker re-places the row;
//   - one agent_knowledge_audit row per changed field (postal_code, city) with
//     old and new value (changed_by 'admin'); the postal_code row's notes carry
//     the old point and its source so a rollback can restore it.
// Owner-locked rows are never touched: a curated_fields entry for postal_code
// or city (owner portal / customer service lock), or an owner provenance record
// on either field, skips the row (unreadable lock data also skips: fail closed).
// A profile that has an owner (customerRuleSql: claimed, or a verified claim) is
// skipped as a whole: the address may be the owner's own words, so a person decides.
// A postnummer or city a person corrected (admin-corrected-address.ts, the guard
// PUT /admin/knowledge has) is not overwritten either.
// Kartverket takes time, so each row is read again after its lookup and skipped
// if anything in it changed. Nothing is awaited between that read and the write.
// The enrichment write-pause fence applies to an apply call (423 when paused),
// and a pause set during the call stops the rows that are left.
//
// Kartverket lookups are capped per call (`limit`, default 50, max 200) and
// run one at a time; rows past the cap are reported as lookup_cap_reached.
// The response carries ids, postnummer and city values only — no contact data.

import { Router, Request, Response } from "express";
import { randomUUID } from "crypto";
import { getDb } from "../database/init";
import { classifyLocationCoherence } from "./admin-agents-location-coherence";
import { geocodeInvalidationFor } from "./admin-knowledge";
import { parseAddressParts, probeKartverket } from "../services/agents-postal-backfill";
import { budgetedFetch } from "../services/kartverket-budget";
import { poststedForPostnummer, resolveKommuneFromPostnummer } from "../services/norway-postnummer";
import { sameKommuneName } from "../services/fylke-2024-migration";
import { adminCorrectedFieldBlocks } from "../services/admin-corrected-address";
import { customerRuleSql } from "../services/customer-rule";
import {
  ENRICHMENT_WRITE_PAUSE_HTTP_STATUS,
  enrichmentWritePauseBlockForAgents,
} from "../services/enrichment-write-pause";

const router = Router();

function requireAdmin(req: Request, res: Response): boolean {
  const expected = process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
  if (!expected) {
    res.status(503).json({ error: "Admin not configured" });
    return false;
  }
  if (((req.headers["x-admin-key"] as string) || "") !== expected) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return false;
  }
  return true;
}

export const LOOKUP_LIMIT_DEFAULT = 50;
export const LOOKUP_LIMIT_MAX = 200;

type Deps = { fetchImpl: typeof fetch; sleep: (ms: number) => Promise<void> };
const defaultDeps = (): Deps => ({
  fetchImpl: fetch,
  sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
});
let depsOverride: Partial<Deps> | null = null;

/** Test seam: inject the Kartverket fetch (and sleep); null restores the real ones. */
export function __setLocationCoherenceFixDepsForTesting(d: Partial<Deps> | null): void {
  depsOverride = d;
}

export type FixOutcome = "would_fix" | "fixed" | "skipped";

export interface FixRowResult {
  id: string;
  old_postnummer: string | null;
  new_postnummer: string | null;
  old_city: string | null;
  new_city: string | null;
  outcome: FixOutcome;
  reason?: string;
  geocode_invalidated?: boolean;
}

interface Row {
  id: string;
  city: string | null;
  lat: number | null;
  lng: number | null;
  geo_precision: string | null;
  geocode_source: string | null;
  postal_code: string | null;
  address: string | null;
  curated_fields: string | null;
  field_provenance: string | null;
  owned: number;
}

const ROW_SQL = `SELECT a.id, a.city, a.lat, a.lng, a.geo_precision, a.geocode_source,
                k.postal_code, k.address, k.curated_fields, k.field_provenance,
                ${customerRuleSql("a")} AS owned
           FROM agents a
      LEFT JOIN agent_knowledge k ON k.agent_id = a.id
          WHERE COALESCE(a.vertical_id, 'rfb') = 'rfb'
            AND a.role = 'producer'
            AND a.is_active = 1`;

const LOCK_KEYS = ["postal_code", "postalCode", "city"];

function parseObj(raw: string | null): Record<string, unknown> | null {
  if (raw == null || raw.trim() === "") return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** null = not locked; otherwise the skip reason. */
export function ownerLockReason(
  curatedFields: string | null,
  fieldProvenance: string | null,
  lockKeys: readonly string[] = LOCK_KEYS,
): string | null {
  const locks = parseObj(curatedFields);
  const prov = parseObj(fieldProvenance);
  if (locks === null || prov === null) return "owner_lock_unreadable";
  for (const k of lockKeys) {
    if (Object.prototype.hasOwnProperty.call(locks, k)) return "owner_locked";
    const recs = prov[k];
    const list = Array.isArray(recs) ? recs : recs && typeof recs === "object" ? [recs] : [];
    for (const r of list) {
      const st = r && typeof r === "object" ? (r as { source_type?: unknown }).source_type : null;
      if (typeof st === "string" && st.startsWith("owner")) return "owner_locked";
    }
  }
  return null;
}

function parseLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === "") return LOOKUP_LIMIT_DEFAULT;
  const n = parseInt(String(raw), 10);
  if (!Number.isFinite(n) || n < 0) return LOOKUP_LIMIT_DEFAULT;
  return Math.min(n, LOOKUP_LIMIT_MAX);
}

router.post("/", async (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  try {
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
    // Only the boolean true writes. Everything else is a dry-run.
    const apply = body.apply === true;
    const lookupLimit = parseLimit(body.limit ?? req.query?.limit);
    const deps: Deps = { ...defaultDeps(), ...(depsOverride ?? {}) };
    const kartverketFetch = budgetedFetch(deps.fetchImpl, deps.sleep);

    const db = getDb();
    const rows = db.prepare(`${ROW_SQL} ORDER BY a.id`).all() as Row[];
    const rereadRow = db.prepare(`${ROW_SQL} AND a.id = ?`);

    const candidates: Array<{ row: Row; stored: string; embedded: string }> = [];
    for (const r of rows) {
      const v = classifyLocationCoherence({ address: r.address, postal_code: r.postal_code, city: r.city });
      if (v.classes.includes("postnummer_mismatch") && v.stored_postnummer && v.address_postnummer) {
        candidates.push({ row: r, stored: v.stored_postnummer, embedded: v.address_postnummer });
      }
    }

    if (apply && candidates.length > 0) {
      const pauseBlock = enrichmentWritePauseBlockForAgents(getDb, candidates.map((c) => c.row.id));
      if (pauseBlock) {
        res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
        return;
      }
    }

    const results: FixRowResult[] = [];
    const skipped: Record<string, number> = {};
    let lookupsUsed = 0;
    let fixedCount = 0;
    let paused = false;
    const skip = (base: Omit<FixRowResult, "outcome" | "reason">, reason: string) => {
      skipped[reason] = (skipped[reason] ?? 0) + 1;
      results.push({ ...base, outcome: "skipped", reason });
    };

    for (const { row, stored, embedded } of candidates) {
      const base = {
        id: row.id,
        old_postnummer: stored,
        new_postnummer: null as string | null,
        old_city: row.city,
        new_city: null as string | null,
      };

      if (paused) { skip(base, "write_paused"); continue; }
      if (row.owned) { skip(base, "owner_claimed"); continue; }
      const lock = ownerLockReason(row.curated_fields, row.field_provenance);
      if (lock) { skip(base, lock); continue; }

      const place = resolveKommuneFromPostnummer(embedded);
      if (!("kommune" in place)) { skip(base, "address_postnummer_not_in_register"); continue; }

      const { street } = parseAddressParts(row.address ?? "");
      if (!street || !/\d/.test(street)) { skip(base, "address_has_no_house_number"); continue; }

      if (lookupsUsed >= lookupLimit) { skip(base, "lookup_cap_reached"); continue; }
      lookupsUsed++;
      const probe = await probeKartverket(street, embedded, null, kartverketFetch);
      if (JSON.stringify(rereadRow.get(row.id)) !== JSON.stringify(row)) { skip(base, "changed_since_read"); continue; }
      if (probe.status !== "resolved") {
        skip(base, `kartverket_${probe.status}`);
        continue;
      }
      if (probe.postal_code !== embedded) { skip(base, "kartverket_other_postnummer"); continue; }

      // Confirmed. City: keep it when it already names the new postnummer's
      // poststed or kommune; otherwise the kommune from the register.
      const oldCity = typeof row.city === "string" ? row.city : null;
      const poststed = poststedForPostnummer(embedded);
      const cityAlreadyRight =
        !!oldCity && oldCity.trim() !== "" &&
        [poststed, place.kommune].some((n) => !!n && sameKommuneName(oldCity, n));
      const newCity = cityAlreadyRight ? oldCity : place.kommune;
      if (adminCorrectedFieldBlocks(db, row.id, "postal_code", embedded) || adminCorrectedFieldBlocks(db, row.id, "city", newCity)) {
        skip(base, "admin_corrected");
        continue;
      }
      const planned = { ...base, new_postnummer: embedded, new_city: newCity };

      if (!apply) {
        results.push({ ...planned, outcome: "would_fix" });
        continue;
      }

      if (enrichmentWritePauseBlockForAgents(getDb, [row.id])) {
        paused = true;
        skip(base, "write_paused");
        continue;
      }

      const inv = geocodeInvalidationFor(db, row.id, undefined, { val: embedded }, "location-coherence-fix");
      const agentUpdates: { col: string; val: unknown }[] = [...inv.agentColumnUpdates];
      if (newCity !== oldCity) agentUpdates.push({ col: "city", val: newCity });
      const now = new Date().toISOString();
      const tag = `location-coherence-fix (dev-request 2026-12-04-rfb-gamle-feil-i-sted-og-avstand S3): kartverket confirmed "${probe.query}"`;
      db.transaction(() => {
        db.prepare("UPDATE agent_knowledge SET postal_code = ?, updated_at = ? WHERE agent_id = ?").run(embedded, now, row.id);
        if (agentUpdates.length > 0) {
          const set = agentUpdates.map((u) => `${u.col} = ?`).join(", ");
          db.prepare(`UPDATE agents SET ${set} WHERE id = ?`).run(...agentUpdates.map((u) => u.val), row.id);
        }
        const audit = db.prepare(
          `INSERT INTO agent_knowledge_audit
             (id, agent_id, field_name, old_value, new_value, changed_by, changed_by_email, changed_at, notes)
           VALUES (?, ?, ?, ?, ?, 'admin', NULL, datetime('now'), ?)`,
        );
        const oldPoint = inv.invalidated
          ? `; geocode reset (old lat=${row.lat ?? "null"} lng=${row.lng ?? "null"} geo_precision=${row.geo_precision ?? "null"} geocode_source=${row.geocode_source ?? "null"})`
          : "";
        audit.run(randomUUID(), row.id, "postal_code", row.postal_code, embedded, tag + oldPoint);
        if (newCity !== oldCity) audit.run(randomUUID(), row.id, "city", oldCity, newCity, tag);
      })();
      fixedCount++;
      results.push({ ...planned, outcome: "fixed", geocode_invalidated: inv.invalidated });
    }

    const wouldFix = results.filter((r) => r.outcome === "would_fix").length;
    res.json({
      success: true,
      dry_run: !apply,
      scanned_count: rows.length,
      candidates: candidates.length,
      lookup_limit: lookupLimit,
      lookups_used: lookupsUsed,
      counts: {
        ...(apply ? { fixed: fixedCount } : { would_fix: wouldFix }),
        skipped: Object.values(skipped).reduce((a, b) => a + b, 0),
        skipped_by_reason: skipped,
      },
      rows: results,
    });
  } catch (err) {
    console.error("[admin-agents] location-coherence-fix failed:", err);
    res.status(500).json({ success: false, error: "internal error" });
  }
});

export default router;
