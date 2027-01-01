// ─── POST /admin/dental/brreg-underenhet-match ──────────────────────────────
//
// A2A dev-request 2026-12-30-dental-orgnr-fra-brreg-underenheter, slice 1.
//
// WHY: the clinics the May 2026 directory import added have no org.nr. and are
// not public (dental-import-display.ts, rule (a)). Many are sub-units
// (underenheter) in Brreg, most of them public clinics under a county. This
// job finds them there and stores the sub-unit's org.nr., name, form, industry
// code and address, each with its source, and the clinic is shown again with
// those values alone (rule (c) of the same module).
//
// Body: { dry_run?: boolean (default true), limit?: number (default 25) }.
//   1. All sub-units and main units with NACE 86.230 or 86.221 are read as
//      lists (fetchBrregUnitsByNace), never one name search per clinic. «Only
//      one» can only be said of a whole list, so a list that is not whole ends
//      the call (502) with nothing written.
//   2. Every active row without an org.nr. is grouped (dental-sub-unit-
//      match.ts) and counted, all of them and the enriched ones apart.
//   3. A row is written only when exactly one sub-unit has its name,
//      postnummer and street address, and none of SubUnitMatchHold holds it
//      back. The rest is reported.
//   4. `limit` caps how many rows are written (dry run: shown in `results`).
//      Enriched rows come first.
//
// A write is one transaction per row and re-reads the row in it. It sets
// org_nr (the sub-unit's own, never the main unit's: a county's has another
// NACE and is on no single clinic), navn, organisasjonsform, naeringskode,
// adresse, postnummer and poststed. A column whose value already has an
// official source is left alone. Nothing is written while the dental
// write-pause is on (423; a dry run answers), and a row where the clinic
// itself has corrected one of the columns is not touched.
//
// Rollback: each record this job adds to field_provenance has previous_value,
// what the column held before (null for nothing), as the hjemmeside cleanup
// keeps it, and one call gives all its records the same fetched_at. Writing
// the previous values back (PUT /api/tannlege/agents/:id) leaves the row
// without an org.nr., so it is hidden again. Older records are kept.

import { Router, Request, Response } from "express";
import { getDb } from "../database/db-factory";
import {
  BRREG_BASE_URL,
  BRREG_SUB_UNIT_PATH,
  fetchBrregUnitsByNace,
  lookupBrregEnhet,
  type BrregListedUnit,
} from "../services/brreg-client";
import { DENTAL_NOT_SYNTHETIC_PROBE_SQL } from "../services/dental-contamination";
import { dentalEnrichmentWritePauseBlock } from "../services/dental-enrichment-write-pause";
import { BRREG_SUB_UNIT_SOURCE, fylkeOfPostnummer, hasOfficialSource, isImportOnlyRow } from "../services/dental-import-display";
import { parseDentalOwnerLocks } from "../services/dental-owner-lock";
import { isExcluded } from "../services/dental-store";
import { indexUnits, SUB_UNIT_MATCH_GROUPS, type SubUnitMatchGroup } from "../services/dental-sub-unit-match";
import { ENRICHMENT_WRITE_PAUSE_HTTP_STATUS } from "../services/enrichment-write-pause";

function getAdminKey(): string {
  return process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
}

function requireAdmin(req: Request, res: Response): boolean {
  const expected = getAdminKey();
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

export const SUB_UNIT_MATCH_CAP = 500;
const DENTAL_NACE = "86.230";
/** 86.221 too: a clinic registered there is no match, but it makes a name ambiguous. */
const LISTED_NACE = [DENTAL_NACE, "86.221"] as const;

/** Test-only fetch, as in admin-dental-brreg-address-sweep.ts. */
let fetchImpl: typeof fetch = (...args) => fetch(...args);
export function __setSubUnitMatchFetchForTesting(impl?: typeof fetch): void {
  fetchImpl = impl ?? ((...args) => fetch(...args));
}
/** Test-only: runs between the decision about a row and its write. */
let beforeWrite: ((id: string) => void) | null = null;
export function __setSubUnitMatchBeforeWriteForTesting(hook: ((id: string) => void) | null): void {
  beforeWrite = hook;
}

const WRITTEN_COLUMNS = ["org_nr", "navn", "organisasjonsform", "naeringskode", "adresse", "postnummer", "poststed"] as const;
type WrittenColumn = (typeof WRITTEN_COLUMNS)[number];

type Row = Record<WrittenColumn, string | null> & {
  id: string;
  fylke: string | null;
  hjemmeside: string | null;
  enrichment_state: string | null;
  website_ownership: string | null;
  field_provenance: string | null;
  owner_corrected_fields: string | null;
};

const ROW_SQL = `SELECT id, ${WRITTEN_COLUMNS.join(", ")}, fylke, hjemmeside, enrichment_state, website_ownership, field_provenance, owner_corrected_fields
  FROM dental_agents
 WHERE (org_nr IS NULL OR trim(org_nr) = '')
   AND (is_inactive IS NULL OR is_inactive = 0)
   AND (verification_status IS NULL OR verification_status <> 'rejected')
   AND ${DENTAL_NOT_SYNTHETIC_PROBE_SQL}`;

/** Why a row with exactly one sub-unit is still not written. */
export type SubUnitMatchHold =
  | "possible_duplicate"     // the sub-unit or its main unit is a clinic row at the same postnummer
  | "org_nr_taken"           // another row, elsewhere, has the sub-unit's org.nr.
  | "shared_sub_unit"        // two rows match the same sub-unit
  | "other_industry_code"    // the sub-unit's NACE is not 86.230
  | "incomplete_sub_unit"    // Brreg has no form or poststed for it
  | "main_unit_not_active"   // bankrupt, deleted or being wound up
  | "main_unit_unknown"      // Brreg did not give a definite answer about it
  | "excluded_org_nr"        // on the list of org.nr. that are never clinics
  | "not_an_import_row"      // has a form or NACE already, so it is public as it is
  | "fylke_mismatch"         // the stored fylke is not the postnummer's, so the page would place it wrong
  | "owner_locked"           // the clinic itself has corrected one of the columns
  | "changed_meanwhile"      // another writer was there first
  | "write_pause";           // the pause was turned on during the call

const digits = (orgNr: string | null): string => (orgNr ?? "").replace(/\D/g, "");

function valuesOf(unit: BrregListedUnit): Record<WrittenColumn, string> | null {
  const { adresse, postnummer, poststed } = unit.address ?? {};
  if (!unit.navn || !unit.orgForm || !unit.naeringskode1 || !adresse || !postnummer || !poststed) return null;
  return { org_nr: unit.orgNr, navn: unit.navn, organisasjonsform: unit.orgForm, naeringskode: unit.naeringskode1, adresse, postnummer, poststed };
}

function provenanceOf(raw: string | null): Record<string, unknown> {
  try {
    const v = JSON.parse(raw ?? "");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** The entry with `record` last. Whatever is stored there already stays. */
function withRecord(entry: unknown, record: Record<string, unknown>): unknown {
  if (Array.isArray(entry)) return [...entry, record];
  const sources = entry && typeof entry === "object" ? (entry as { sources?: unknown }).sources : undefined;
  if (Array.isArray(sources)) return { ...(entry as object), sources: [...sources, record] };
  return entry === undefined || entry === null ? [record] : [entry, record];
}

/** The columns to set and the field_provenance to go with them. */
function planWrite(row: Row, values: Record<WrittenColumn, string>, fetchedAt: string): { set: Partial<Record<WrittenColumn, string>>; provenance: string } {
  const provenance = provenanceOf(row.field_provenance);
  const set: Partial<Record<WrittenColumn, string>> = {};
  const url = `${BRREG_BASE_URL}${BRREG_SUB_UNIT_PATH}/${values.org_nr}`;
  for (const column of WRITTEN_COLUMNS) {
    if (hasOfficialSource(column, row[column], row)) continue;
    set[column] = values[column];
    provenance[column] = withRecord(provenance[column], {
      source_type: BRREG_SUB_UNIT_SOURCE, value: values[column], fetched_at: fetchedAt, url, previous_value: row[column] ?? null,
    });
  }
  return { set, provenance: JSON.stringify(provenance) };
}

const router = Router();

router.post("/brreg-underenhet-match", async (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.dry_run !== undefined && typeof body.dry_run !== "boolean") {
    res.status(400).json({ error: "dry_run må være boolsk true/false" });
    return;
  }
  if (body.limit !== undefined && !(typeof body.limit === "number" && Number.isInteger(body.limit) && body.limit >= 1)) {
    res.status(400).json({ error: "limit må være et helt tall fra 1" });
    return;
  }
  const dryRun = body.dry_run !== false;
  const limit = Math.min(SUB_UNIT_MATCH_CAP, (body.limit as number | undefined) ?? 25);
  try {
    if (!dryRun) {
      const pauseBlock = dentalEnrichmentWritePauseBlock();
      if (pauseBlock) {
        res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
        return;
      }
    }

    const fetchedAt = new Date().toISOString();
    const kinds = ["underenheter", "enheter"] as const;
    const lists = await Promise.all(kinds.flatMap((kind) => LISTED_NACE.map((nace) => fetchBrregUnitsByNace(kind, nace, fetchImpl))));
    const failed = lists.flatMap((l) => (l.ok ? [] : [l.reason]));
    if (failed.length > 0) {
      res.status(502).json({ error: "Listene fra Brønnøysundregistrene er ikke komplette. Ingenting er skrevet.", details: failed });
      return;
    }
    // A unit with both codes is in both lists.
    const unitsIn = (from: number): BrregListedUnit[] =>
      [...new Map(lists.slice(from, from + LISTED_NACE.length).flatMap((l) => (l.ok ? l.units : [])).map((u) => [u.orgNr, u])).values()];
    const subUnits = unitsIn(0);
    const mainUnits = unitsIn(LISTED_NACE.length);
    const index = indexUnits(subUnits, mainUnits);

    const db = getDb("dental");
    const rows = db.prepare(`${ROW_SQL} ORDER BY CASE WHEN enrichment_state = 'enriched' THEN 0 ELSE 1 END, id`).all() as Row[];
    const matches = rows.map((row) => ({ row, ...index.match(row) }));
    const rowsOfUnit = new Map<string, number>();
    for (const m of matches) if (m.group === "unique_sub_unit") rowsOfUnit.set(m.units[0]!.orgNr, (rowsOfUnit.get(m.units[0]!.orgNr) ?? 0) + 1);

    /** Rows that already have the sub-unit's or its main unit's org.nr. */
    const takenBy = (unit: BrregListedUnit, postnummer: string | null): SubUnitMatchHold | null => {
      const wanted = [unit.orgNr, unit.parentOrgNr].filter((o): o is string => !!o);
      const holders = db.prepare(
        `SELECT org_nr, postnummer FROM dental_agents WHERE replace(trim(org_nr), ' ', '') IN (${wanted.map(() => "?").join(", ")})`,
      ).all(...wanted) as Array<{ org_nr: string; postnummer: string | null }>;
      if (holders.some((h) => (h.postnummer ?? "").trim() === (postnummer ?? "").trim())) return "possible_duplicate";
      return holders.some((h) => digits(h.org_nr) === unit.orgNr) ? "org_nr_taken" : null;
    };
    const mainByOrgNr = new Map(mainUnits.map((u) => [u.orgNr, u]));
    const mainStatus = new Map<string, SubUnitMatchHold | null>();
    const mainUnitHold = async (parentOrgNr: string | null): Promise<SubUnitMatchHold | null> => {
      if (!parentOrgNr) return "main_unit_unknown";
      const listed = mainByOrgNr.get(parentOrgNr);
      if (listed) return listed.inactive ? "main_unit_not_active" : null;
      // A county has another NACE than its clinics, so it is in neither list.
      if (!mainStatus.has(parentOrgNr)) {
        const main = await lookupBrregEnhet(parentOrgNr, fetchImpl);
        mainStatus.set(parentOrgNr, main.kind !== "found" ? "main_unit_unknown" : main.active ? null : "main_unit_not_active");
      }
      return mainStatus.get(parentOrgNr)!;
    };
    const rowHold = (row: Row, unit: BrregListedUnit): SubUnitMatchHold | null => {
      const taken = takenBy(unit, row.postnummer);
      if (taken) return taken;
      if ((rowsOfUnit.get(unit.orgNr) ?? 0) > 1) return "shared_sub_unit";
      if (unit.naeringskode1 !== DENTAL_NACE) return "other_industry_code";
      if (!valuesOf(unit)) return "incomplete_sub_unit";
      if (isExcluded(unit.orgNr, null).excluded) return "excluded_org_nr";
      if (!isImportOnlyRow(row)) return "not_an_import_row";
      if ((row.fylke ?? "").trim() !== "" && !fylkeOfPostnummer(row.postnummer, row.fylke)) return "fylke_mismatch";
      const locks = parseDentalOwnerLocks(row.owner_corrected_fields);
      return WRITTEN_COLUMNS.some((column) => column in locks) ? "owner_locked" : null;
    };

    const write = db.transaction((row: Row, unit: BrregListedUnit): SubUnitMatchHold | null => {
      const now = db.prepare(`${ROW_SQL} AND id = ?`).get(row.id) as Row | undefined;
      if (!now || JSON.stringify(now) !== JSON.stringify(row)) return "changed_meanwhile";
      const taken = takenBy(unit, row.postnummer);
      if (taken) return taken;
      const { set, provenance } = planWrite(row, valuesOf(unit)!, fetchedAt);
      const columns = Object.keys(set);
      db.prepare(`UPDATE dental_agents SET ${columns.map((c) => `${c} = @${c}`).join(", ")}, field_provenance = @provenance, updated_at = datetime('now') WHERE id = @id`)
        .run({ ...set, provenance, id: row.id });
      return null;
    });

    type Count = { all: number; enriched: number };
    const count = (into: Record<string, Count>, key: string, row: Row): void => {
      const c = (into[key] ??= { all: 0, enriched: 0 });
      c.all++;
      if (row.enrichment_state === "enriched") c.enriched++;
    };
    const groups: Record<string, Count> = Object.fromEntries(SUB_UNIT_MATCH_GROUPS.map((g) => [g, { all: 0, enriched: 0 }]));
    const population: Record<string, Count> = {};
    const held: Record<string, Count> = {};
    const writable: Record<string, Count> = { writable: { all: 0, enriched: 0 } };
    const results: Array<Record<string, unknown>> = [];
    const reported: Array<{ id: string; navn: string | null; group: SubUnitMatchGroup; held_by?: SubUnitMatchHold; org_nr: string[] }> = [];
    let written = 0;
    let handled = 0;

    for (const { row, group, units } of matches) {
      count(population, "rows", row);
      count(groups, group, row);
      const report = (hold?: SubUnitMatchHold): void => {
        if (hold) count(held, hold, row);
        reported.push({ id: row.id, navn: row.navn, group, ...(hold ? { held_by: hold } : {}), org_nr: units.slice(0, 5).map((u) => u.orgNr) });
      };
      if (group !== "unique_sub_unit") {
        report();
        continue;
      }
      const unit = units[0]!;
      const hold = rowHold(row, unit) ?? (await mainUnitHold(unit.parentOrgNr));
      if (hold) {
        report(hold);
        continue;
      }
      count(writable, "writable", row);
      if (handled >= limit) continue;
      handled++;
      if (!dryRun) {
        beforeWrite?.(row.id);
        // Reading the lists takes a while: the pause may have come on since.
        const stopped = dentalEnrichmentWritePauseBlock() ? "write_pause" : write.immediate(row, unit);
        if (stopped) {
          report(stopped);
          continue;
        }
        written++;
      }
      const { set } = planWrite(row, valuesOf(unit)!, fetchedAt);
      results.push({
        id: row.id,
        status: dryRun ? "would_write" : "written",
        main_unit_org_nr: unit.parentOrgNr,
        before: Object.fromEntries(Object.keys(set).map((c) => [c, row[c as WrittenColumn]])),
        after: set,
      });
    }

    res.json({
      success: true,
      data: {
        dry_run: dryRun,
        fetched_at: fetchedAt,
        units_read: { sub_units: subUnits.length, main_units: mainUnits.length },
        rows: population.rows ?? { all: 0, enriched: 0 },
        groups,
        unique_sub_unit: { ...writable, held },
        limit,
        written,
        results,
        reported,
      },
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message ?? "Internal error" });
  }
});

export default router;
