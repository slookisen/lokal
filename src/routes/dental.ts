// ─── Dental Routes — Phase 6 (PR-89) ────────────────────────────────
//
// All endpoints under /api/tannlege/*. Mirrors the shape of
// /api/marketplace/* but every query goes through dental-store
// against /data/dental.db. Zero overlap with rfb's marketplace.ts.
//
// Mounted in src/index.ts as: app.use('/api/tannlege', dentalRoutes);
// (see src/index.ts.diff for the exact 3-line patch).
//
// Admin endpoints (POST/PUT) require X-Admin-Key header. Reuses the
// same env var as rfb (ADMIN_KEY || ANALYTICS_ADMIN_KEY) so ops only
// rotates one secret.

import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import {
  createDentalAgent,
  getDentalAgentById,
  getDentalAgentByOrgnr,
  listDentalAgents,
  listPublicDentalAgents,
  countPublicDentalAgents,
  listPoststeder,
  listShownSpecialistsForClinic,
  listChains,
  updateDentalAgent,
  DentalAgentSchema,
  ListFilterSchema,
  listExclusions,
  recordExclusion,
  ExclusionReason,
  bulkInsertFromMerged,
  normalizeOpeningHours,
  // enrichment-metode slice 1 (2026-07-16): dead-homepage parking
  recordDentalHomepageFetchResult,
  // dev-request 2026-07-12-dental-enrichment-universe-growth-and-queue-hygiene,
  // item 2a (2026-07-17): dead-extraction parking
  recordDentalExtractionResult,
  // dev-request 2026-07-12-dental-enrichment-universe-growth-and-queue-hygiene,
  // item 4 / slice 4a (2026-07-20): Stage V helfo_agreement auto-correction;
  // slice 4b (2026-08-07): generalized to treatments/opening_hours
  recordStageVFieldObservation,
  type StageVField,
  DENTAL_AGENT_WRITABLE_FIELDS,
  readDentalOwnerLocks,
  withoutDentalSideColumns,
  type DentalAgentRow,
} from "../services/dental-store";
import { shownDentalAgent, shownDentalFieldProvenance, isPrivateEnkAddress, hidesDentalPosition } from "../services/dental-places-display";
// A2A dev-request 2026-10-16-finn-tannlege-tillit-kilder-metode-ikon (F2-S8):
// GET /discover gives verification_status as the badge says it.
import { shownVerificationStatus } from "../services/dental-verified-claim";
import { withoutOwnerLocked } from "../services/dental-owner-lock";
import { placesDisplayPolicyEnabled } from "../services/places-display-policy";
// A2A dev-request 2026-10-16-finn-tannlege-tillit-kilder-metode-ikon (F2-S7):
// the raw REST answers give acute_vakt and helfo_agreement as the card does.
import { restClaimsRequireSource, withRestClaims, withRestVerificationStatus } from "../services/dental-rest-claims";
import { getDb } from "../database/db-factory";
import { isDisplayablePhone } from "../services/contact-normalizer";
import { isTestFingerprintPayload, DENTAL_SYNTHETIC_PROBE_IDS, isDentalSyntheticProbeId } from "../services/dental-contamination";
import { importValuesHidden, isHiddenImportRow } from "../services/dental-import-display";
import { mergeFieldProvenance } from "./admin-knowledge";
import {
  placesPeriodsToOpeningHours,
  isConfidentPlaceMatch,
  normalizePlacePhone,
  isValidHttpUrl,
  shouldUseEnterpriseFieldMask,
  type PlacesPlace,
} from "../services/dental-places";
import { nameSimilarity } from "../services/name-matcher";
import { placesFieldMask, dentalPlacesContactFieldsFetchEnabled, PLACES_DENTAL_CONTACT_FIELDS, placesAddressFetchEnabled, withoutPlacesAddressField } from "../services/places-match";
import { classifyHjemmeside } from "../services/dental-hjemmeside-classifier";
import { isPublicDentalServiceHost, DENTAL_CLINIC_CLASS_SQL, isDentalPublicCatalogClassFilterEnabled } from "../services/dental-catalog-class";
import { logPlacesCall, getPlacesUsageThisMonth } from "../services/places-usage-tracker";
import { findOrgnumberByName } from "../services/brreg-client";
import { buildProvenanceSummary } from "../services/cross-source-validator";
import { capFreeText } from "../utils/free-text";
import { planDentalSearch } from "../services/dental-query-parser";
import { getDentalSearchGazetteer } from "../services/dental-search-gazetteer";
import { toDentalClinicCard } from "../services/dental-clinic-card";
import { hasAcuteVaktQuote } from "../services/dental-acute-claim";
import { emailRevealGuardEnabled, revealEmailFor } from "../services/email-reveal-guard";
import { withEmailsRedactedIn } from "../services/email-text-redact";
import { dentalContactFormOnlyIds } from "../services/dental-contact-form-only";
import { ENRICHMENT_WRITE_PAUSE_HTTP_STATUS } from "../services/enrichment-write-pause";
import { dentalEnrichmentWritePauseBlock } from "../services/dental-enrichment-write-pause";
import { wantsStoredTopUp, notInClause, mergeSample } from "./recently-enriched-sample";

const router = Router();

// ─── Enrichment write-pause fence (dental) ──────────────────────────
// dev-request 2026-10-27-dental-skrivepause-gjerde-mangler-paa-tannlege-put
// (A2A, P0). The fence from lokal#667 (services/enrichment-write-pause.ts)
// was wired into the RFB and experiences write surfaces but never into this
// router, so the `dental` pause was enforced only by the enrichment SKILL's
// own prose check — which failed twice (2026-10-16, 2026-10-27: 57 field PUTs
// through PUT /agents/:id while the pause was on).
//
// Which DB: the `enrichment_write_pause` table lives on the MAIN database
// (database/init.ts), the same row GET/POST /admin/enrichment-write-pause
// ?vertical=dental reads and writes — NOT on dental.db. db-factory's
// getDb("rfb") delegates to that singleton. The THUNK is passed (not the
// handle) so a getDb() that throws fails CLOSED inside the fence as a 423
// `fail_closed:true` instead of escaping as a 500 (see EnrichmentWriteDb).
//
// Fenced here: PUT /agents/:id, POST /admin/claim-batch (empty batch, see
// there), POST /admin/stage-v-drift-result, POST /admin/google-places-batch
// (write mode). Left open on purpose: POST /admin/release-batch (releasing
// claims must keep working so nothing is stranded), POST
// /admin/homepage-fetch-result and /admin/extraction-result (strike counters,
// parking timestamps and needs_review — claim-pool bookkeeping and
// assessment, no clinic content; same reasoning as the /admin/run-verifier
// exemption in the service), and the non-enrichment admin writes (POST
// /agents, /exclusions, /agents/bulk-import).

// ─── Admin auth ─────────────────────────────────────────────────────
// Same shape as marketplace.ts:getAdminKey() — accept either env var
// so the enrichment pipeline can authenticate with the same key the
// dashboard uses.
function getAdminKey(): string {
  return process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const expected = getAdminKey();
  const provided = (req.headers["x-admin-key"] as string) || "";
  if (!expected || !provided || provided !== expected) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return;
  }
  next();
}

// The same key check as the admin guard above, without the 403: the two
// public GETs below answer every caller and only choose the view (A4-D).
function hasAdminKey(req: Request): boolean {
  const expected = getAdminKey();
  const provided = (req.headers["x-admin-key"] as string) || "";
  return !!expected && !!provided && provided === expected;
}

// dev-request 2026-10-16-rfb-strukturerte-data-tredjepartsrating-og-places-
// treffvakt, S4-A1b: the two public REST answers below leave out the stored
// Google rating (rating, rating_count, rating_source; PR-130, written only
// from Places), as the clinic card and the A2A answer do
// (dental-clinic-card.ts). Passing it on is «reshare» under the Places terms
// (protocols/juridisk-sjekk-google-ratinger-2026-10-17.md). The stored values
// stay untouched.
function withoutGoogleRating<T extends { rating?: unknown; rating_count?: unknown; rating_source?: unknown }>(
  agent: T
): Omit<T, "rating" | "rating_count" | "rating_source"> {
  const { rating: _rating, rating_count: _ratingCount, rating_source: _ratingSource, ...rest } = agent;
  return rest;
}

// Same dev-request, slice A4-D: a public answer shows the clinic as its page
// does (shownDentalAgent: an address, phone, website or opening hours that
// only Google Places gives, or that is marked wrong, is null) and leaves out
// field_provenance, which holds the Places values themselves. With a valid
// X-Admin-Key the answer is as before, stored values and field_provenance:
// the enrichment routine reads them back to decide what to write. With the
// rule switched off (PLACES_DISPLAY_POLICY_ENABLED) every caller gets that
// answer, but for a private address and a hidden position. Stage V's pending map (a read-only side
// column) is in neither.
// dev-request 2026-10-18-dental-privat-adresse-skjules: the private address
// of a sole proprietorship is hidden from a public answer whether or not the
// Places rule is on (shownDentalAgent); with the rule off the answer keeps
// field_provenance, less that address's entries.
// A2A dev-request 2026-10-16-finn-tannlege-tillit-kilder-metode-ikon (F2-S8):
// the side values the «Verifisert» claim reads are left out of both as well,
// so both answers are as before.
// F2-S7 (same dev-request): without the admin key, acute_vakt and
// helfo_agreement are the card's (withRestClaims: «Akuttvakt» and the Helfo
// claim only with a source); switch REST_CLAIMS_REQUIRE_SOURCE. Under the same
// switch (board decision V12, 2026-12-06), verification_status is the one A2A
// and /api/tannlege/discover give (withRestVerificationStatus:
// shownVerificationStatus, 'verified' only when the «Verifisert» rule passes,
// else 'pending_verify'). With the key: the stored values.
function restDentalAgent(agent: DentalAgentRow, adminView: boolean) {
  const shownAgent = adminView ? agent : shownDentalAgent(agent);
  const base = withoutDentalSideColumns(withoutGoogleRating(shownAgent));
  if (adminView) return base;
  const row = restClaimsRequireSource() ? withRestVerificationStatus(withRestClaims(base, shownAgent), shownAgent) : base;
  if (!placesDisplayPolicyEnabled()) return { ...row, field_provenance: shownDentalFieldProvenance(agent) };
  const { field_provenance: _provenance, ...shown } = row;
  return shown;
}

// The field_provenance the provenance summary on /agents/:id is built from:
// in a public answer without the entries of the fields the rules hide, so the
// summary names only the sources behind the values the answer shows (never
// google_places for a hidden one). Admin view: as stored. Places rule off: as
// stored, but for a private address.
function restSummaryProvenance(agent: DentalAgentRow, adminView: boolean) {
  return adminView ? agent.field_provenance : shownDentalFieldProvenance(agent);
}

// Whether a REST caller gets the admin view. While the rule is on, the two
// answers depend on X-Admin-Key, so no shared cache may keep one caller's
// view for another: Cache-Control: private and Vary: X-Admin-Key (the A4-S
// contract in the dev-request; res.vary keeps the Vary: Origin of the CORS
// layer). With the rule off every caller gets the same answer and the
// headers are as before, unless the answer has a clinic whose private
// address (dev-request 2026-10-18-dental-privat-adresse-skjules) or position
// (dev-request 2026-12-25-finn-tannlege-porselen-ny-nettside) is hidden.
// F2-S7: while REST_CLAIMS_REQUIRE_SOURCE is on, acute_vakt, helfo_agreement
// and their filters depend on the key too, so the same two headers are set.
// F2-S10 (same dev-request): while IMPORT_VALUES_HIDDEN is on, so do the rows
// listed and the import's address and website.
function restAdminView(req: Request, res: Response, agents: readonly DentalAgentRow[]): boolean {
  if (placesDisplayPolicyEnabled() || restClaimsRequireSource() || importValuesHidden() || agents.some((agent) => isPrivateEnkAddress(agent) || hidesDentalPosition(agent))) {
    res.vary("X-Admin-Key");
    res.set("Cache-Control", "private");
  }
  return hasAdminKey(req);
}

// dev-request 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting,
// slice 1 (S-A1/S-A3/S-A5): the two public answers below give a clinic's
// e-mail only within the per-IP limit of services/email-reveal-guard.ts
// (switch EMAIL_REVEAL_GUARD_DENTAL, default off). Over the limit, or for
// CCBot, `epost` is null — what a clinic without an e-mail has — and the
// field_provenance entries of the e-mail (when the answer has
// field_provenance) go too. The X-Admin-Key view (the enrichment routine's
// read-back) is not limited. With the switch on, the answer depends on the
// client, so it is Cache-Control: private. Switch off: nothing changes.
const EMAIL_PROVENANCE_KEYS: ReadonlySet<string> = new Set(["email", "epost"]);

function withoutEmailProvenance(prov: unknown): unknown {
  if (!prov || typeof prov !== "object" || Array.isArray(prov)) return prov;
  if (!Object.keys(prov).some((key) => EMAIL_PROVENANCE_KEYS.has(key))) return prov;
  return Object.fromEntries(Object.entries(prov).filter(([key]) => !EMAIL_PROVENANCE_KEYS.has(key)));
}

/**
 * The ids among `agents` whose e-mail this request may not see; null = both
 * switches off (change nothing).
 *
 * S-D3a (same dev-request): with CONTACT_FORM_DENTAL on, a clinic with the
 * contact-form-only flag has no e-mail in the public view either (the
 * X-Admin-Key view keeps it), and it is not passed to the guard, so it spends
 * no budget. That part depends on the flag, not on the client, so it adds no
 * Cache-Control. Switch off → the flag is not read.
 */
function restEmailWithheld(
  req: Request,
  res: Response,
  agents: ReadonlyArray<{ id: string; epost?: string | null }>,
  adminView: boolean
): ReadonlySet<string> | null {
  const flagged = adminView ? null : dentalContactFormOnlyIds(agents.filter((a) => !!a.epost).map((a) => a.id));
  const hasFlagged = flagged !== null && flagged.size > 0;
  if (!emailRevealGuardEnabled("dental")) return hasFlagged ? flagged : null;
  res.set("Cache-Control", "private");
  if (adminView) return null;
  const withEmail = agents.filter((a) => !!a.epost && !(hasFlagged && flagged.has(a.id))).map((a) => a.id);
  const allowed = revealEmailFor(req, "dental", withEmail);
  const withheld = allowed === null ? null : new Set(withEmail.filter((id) => !allowed.has(id)));
  if (!hasFlagged) return withheld;
  return new Set([...(withheld ?? []), ...flagged]);
}

/**
 * The clinic as this request may see it with its e-mail withheld: epost null
 * (and its provenance gone), and — S-A6a («fritekst») — an address in the
 * om_oss free text replaced (services/email-text-redact.ts).
 */
function withoutEmail<T extends { epost?: string | null }>(agent: T): T {
  const shown: T = withEmailsRedactedIn({ ...agent, epost: null }, ["om_oss"]);
  if ("field_provenance" in shown) {
    (shown as { field_provenance?: unknown }).field_provenance = withoutEmailProvenance((shown as { field_provenance?: unknown }).field_provenance);
  }
  return shown;
}

// ─── GET /api/tannlege/agents — list with filters ───────────────────
//   ?fylke=Oslo
//   ?chain_brand=Volvat
//   ?specialty=kjeveortopedi
//   ?verification_status=verified
//   ?enrichment_state=raw|enriched|thin_site
//   ?limit=50&offset=0
//
// PR-120: enrichment_state is now extracted from query params (was silently
// dropped before). Unknown enum values (for forward-compat) are silently
// ignored via safeParse — we strip failing fields and re-parse rather than
// returning 400, keeping the endpoint backward-compatible.
router.get("/agents", (req: Request, res: Response) => {
  try {
    // Build raw input from all supported query params (PR-120 adds enrichment_state).
    const rawFilter = {
      fylke: req.query.fylke as string | undefined,
      chain_brand: req.query.chain_brand as string | undefined,
      specialty: req.query.specialty as string | undefined,
      verification_status: req.query.verification_status as string | undefined,
      enrichment_state: req.query.enrichment_state as string | undefined,
      // Slice I-Y: a free-text LIKE pattern, cut like search text
      // (utils/free-text.ts). One past SQLite's pattern limit (50 000 bytes)
      // was an HTTP 500. A `q` that is no string is left to the schema.
      q: typeof req.query.q === "string" ? capFreeText(req.query.q) : (req.query.q as string | undefined),
      helfo_agreement: req.query.helfo_agreement as string | undefined,
      poststed: req.query.poststed as string | undefined,
      // acute_vakt: parse to number so z.literal(0|1) validates correctly
      acute_vakt: req.query.acute_vakt !== undefined
        ? (parseInt(req.query.acute_vakt as string, 10) as 0 | 1)
        : undefined,
    };
    // safeParse first; if enum fields hold unknown values strip them and
    // retry so the endpoint never 400s on unknown-but-harmless query values.
    let filterResult = ListFilterSchema.safeParse(rawFilter);
    if (!filterResult.success) {
      const badKeys = new Set(
        filterResult.error.issues
          .filter((i) => i.code === "invalid_value")
          .map((i) => i.path[0] as string)
      );
      if (badKeys.size > 0) {
        const stripped = Object.fromEntries(
          Object.entries(rawFilter).filter(([k]) => !badKeys.has(k))
        );
        filterResult = ListFilterSchema.safeParse(stripped);
      }
    }
    if (!filterResult.success) {
      // Remaining errors are genuinely invalid (e.g. type mismatches).
      res.status(400).json({ error: "Invalid query", details: filterResult.error.issues });
      return;
    }
    const filter = filterResult.data;
    const limit = Math.min(
      500,
      Math.max(1, parseInt((req.query.limit as string) || "50", 10) || 50)
    );
    const offset = Math.max(
      0,
      parseInt((req.query.offset as string) || "0", 10) || 0
    );

    // enrichment-metode slice 1: ?exclude_parked=1 skips clinics parked by 3
    // consecutive homepage-fetch failures (30d backoff) — the enrichment
    // routine's candidate listing. Absent param = unchanged behavior.
    const excludeParked = req.query.exclude_parked === "1" || req.query.exclude_parked === "true";
    // F2-S7: the key is read before the query, because without it the
    // acute_vakt, helfo_agreement and verification_status filters list only
    // rows whose answer has the value asked for (sourcedClaims). With the switch off, or with the
    // key, the options are as before.
    const sourcedClaims = restClaimsRequireSource() && !hasAdminKey(req);
    // F2-S10 (same dev-request, Daniel's choice B on question 32): without
    // the key, the rows the May 2026 directory import added on its own are
    // not listed (and `count` follows); with it, or with IMPORT_VALUES_HIDDEN
    // off, the options are as before.
    const excludeImportOnly = importValuesHidden() && !hasAdminKey(req);
    const rows = listDentalAgents(filter, limit, offset, {
      excludeParked,
      ...(sourcedClaims ? { sourcedClaims } : {}),
      ...(excludeImportOnly ? { excludeImportOnly } : {}),
    });
    const adminView = restAdminView(req, res, rows);
    const shownRows = rows.map((stored) => restDentalAgent(stored, adminView));
    const emailWithheld = restEmailWithheld(req, res, shownRows, adminView);
    const agents = shownRows.map((shown) => {
      const a = emailWithheld?.has(shown.id) ? withoutEmail(shown) : shown;
      return {
        ...a,
        telefon: isDisplayablePhone(a.telefon) ? a.telefon : null,
        mobil: isDisplayablePhone(a.mobil) ? a.mobil : null,
      };
    });
    res.json({ count: agents.length, agents });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: "Invalid query", details: err.issues });
      return;
    }
    console.error("[tannlege] /agents failed", err);
    res.status(500).json({ error: "Internal error" });
  }
});

// ─── GET /api/tannlege/agents/:id — single agent ────────────────────
router.get("/agents/:id", (req: Request, res: Response) => {
  const id = req.params.id as string;
  // Allow lookup by org_nr too, mirrors marketplace UX.
  const byOrgnr = /^\d{9}$/.test(id);
  const agent = byOrgnr
    ? getDentalAgentByOrgnr(id)
    : getDentalAgentById(id);
  // dev-request 2026-10-01-dental-testrad-ut-av-offentlig-visning: an org_nr
  // lookup (how outside consumers, e.g. the npm dental MCP client, resolve a
  // clinic) never resolves to the synthetic probe row (org_nr 999999999).
  // The by-id lookup is deliberately left alone: it is the enrichment
  // routine's read-back of its own probe PUT (§3.3 STOPs the cycle on a 404).
  if (!agent || (byOrgnr && isDentalSyntheticProbeId(agent.id))) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  // dev-request 2026-07-13-proveniens-transparens-side, slice 2: additive
  // entity-level provenance summary. agent.field_provenance is already
  // hydrated (dental-store's hydrateAgent parses the column); last_verified_at
  // is NOT part of the DentalAgent type/hydration, so read it directly here —
  // a small, scoped read rather than widening the shared hydration for every
  // caller. Omitted entirely when there's nothing to summarize.
  const verifiedRow = getDb("dental")
    .prepare("SELECT last_verified_at FROM dental_agents WHERE id = ?")
    .get(agent.id) as { last_verified_at: string | null } | undefined;
  const adminView = restAdminView(req, res, [agent]);
  // F2-S10: without the key a row the May 2026 directory import added on its
  // own is not found; with it the answer is as stored (the enrichment and
  // admin read-back). The headers restAdminView set stay on the 404.
  if (!adminView && isHiddenImportRow(agent)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const stored = restDentalAgent(agent, adminView);
  const emailWithheld = restEmailWithheld(req, res, [stored], adminView)?.has(stored.id) === true;
  const summaryProvenance = restSummaryProvenance(agent, adminView);
  const provenance = buildProvenanceSummary(
    ((emailWithheld ? withoutEmailProvenance(summaryProvenance) : summaryProvenance) as Record<string, unknown> | null) ?? null,
    verifiedRow?.last_verified_at ?? null
  );

  const shown = emailWithheld ? withoutEmail(stored) : stored;
  res.json({
    agent: {
      ...shown,
      telefon: isDisplayablePhone(shown.telefon) ? shown.telefon : null,
      mobil: isDisplayablePhone(shown.mobil) ? shown.mobil : null,
      ...(provenance ? { provenance } : {}),
    },
  });
});

// ─── GET /api/tannlege/agents/:id/specialists ───────────────────────
router.get("/agents/:id/specialists", (req: Request, res: Response) => {
  const id = req.params.id as string;
  const agent = getDentalAgentById(id);
  if (!agent) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  const specialists = listShownSpecialistsForClinic(agent);
  res.json({ count: specialists.length, specialists });
});

// ─── GET /api/tannlege/chains ───────────────────────────────────────
router.get("/chains", (_req: Request, res: Response) => {
  const chains = listChains();
  res.json({ count: chains.length, chains });
});

// ─── POST /api/tannlege/agents (admin) ──────────────────────────────
router.post("/agents", requireAdmin, (req: Request, res: Response) => {
  try {
    const parsed = DentalAgentSchema.parse(req.body);
    // Reject duplicates on org_nr — bulk pipeline should use the
    // dental-store.bulkInsertFromMerged() entry point which uses
    // INSERT OR IGNORE; this REST endpoint is for hand-curated entries.
    if (parsed.org_nr) {
      const existing = getDentalAgentByOrgnr(parsed.org_nr);
      if (existing) {
        res
          .status(409)
          .json({ error: "Agent with this org_nr already exists", id: existing.id });
        return;
      }
    }
    const id = createDentalAgent(parsed);
    res.status(201).json({ id });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: "Invalid body", details: err.issues });
      return;
    }
    console.error("[tannlege] POST /agents failed", err);
    res.status(500).json({ error: "Internal error" });
  }
});

// ─── Test-fingerprint guard (defense-in-depth) ──────────────────────
// Incident (2026-07-21, dev-requests/2026-07-21-dental-schema-probe-writepath-fix.md):
// two real production dental_agents rows were contaminated by two different
// actors writing test/probe payloads via PUT /api/tannlege/agents/:id — the
// hourly enrichment worker's own schema probe (already correctly isolated
// to a reserved id, no code change needed there) and the platform-
// orchestrator's ad-hoc post-deploy smoke tests, which had no code-level
// guard stopping a test payload from landing on a real clinic row. This
// guard closes that gap: reject (400) any PUT whose body matches the known
// contamination fingerprint UNLESS the target id is an explicitly
// allow-listed synthetic/sandboxed probe id.
//
// DENTAL_SYNTHETIC_PROBE_IDS + isTestFingerprintPayload moved to
// ../services/dental-contamination (2026-07-21 schema-probe-sweep follow-up)
// — both are now the single source of truth shared with the read-side
// repair sweep (admin-dental-schema-probe-sweep.ts), which needs to agree
// on the exact same reserved ids and per-field literal matches. See that
// module's doc comment for the full fingerprint definition.

// ─── The «Akuttvakt» quote on the PUT (F1-S4d) ──────────────────────
// A2A dev-request 2026-10-16-finn-tannlege-fasettsider, F1-S4d punkt 3.
// «Akuttvakt» is shown for acute_vakt = 1 when any acute_vakt source stores a
// quote (resolveAcuteClaim, F1-S4c), and mergeFieldProvenance now keeps the
// quote. So that only the extraction that writes acute_vakt can give «vakt»:
//   - when the validated body has acute_vakt, the quote (with its
//     quote_basis) is removed from every stored acute_vakt source before
//     the merge, also when the body has no field_provenance (then nothing
//     else in the column changes);
//   - an incoming acute_vakt source keeps its quote only when its value is
//     "1" and the validated body has acute_vakt = 1 (not stripped);
//     otherwise the quote is removed before the merge.
// acute_vakt = 1 without a quote is stored and shows «Tar imot
// akuttpasienter». The answer says acute_vakt_quote: "stored" (this PUT's
// quote is stored), "dropped" (a quote was sent, none is stored) or
// "missing" (acute_vakt in the body, no quote sent); the enrichment
// report counts it (SKILL §4.4).

/** The source without `quote` and `quote_basis`; the source itself when it has neither. */
function withoutQuote(source: unknown): unknown {
  if (!source || typeof source !== "object" || Array.isArray(source)) return source;
  if (!("quote" in source) && !("quote_basis" in source)) return source;
  const { quote: _quote, quote_basis: _quoteBasis, ...rest } = source as Record<string, unknown>;
  return rest;
}

/** The source's value is "1" (value or raw_value, as normaliseSource reads it, trimmed as dedupKey does). */
function sourceValueIsOne(source: unknown): boolean {
  if (!source || typeof source !== "object") return false;
  const s = source as { value?: unknown; raw_value?: unknown };
  const value = s.value ?? s.raw_value;
  return value != null && String(value).trim() === "1";
}

/**
 * `prov` with `fn` applied to each acute_vakt source, read as
 * mergeFieldProvenance reads a stored entry: an array, the `sources` array of
 * an object, or else the object as one source. `prov` itself when no source
 * changed, so the caller can tell whether anything was removed.
 */
function mapAcuteVaktSources(prov: Record<string, unknown>, fn: (source: unknown) => unknown): Record<string, unknown> {
  const entry = prov.acute_vakt;
  let next: unknown = entry;
  const mapAll = (sources: unknown[]) => {
    const mapped = sources.map(fn);
    return mapped.some((s, i) => s !== sources[i]) ? mapped : sources;
  };
  if (Array.isArray(entry)) {
    next = mapAll(entry);
  } else if (entry && typeof entry === "object") {
    const sources = (entry as { sources?: unknown }).sources;
    if (Array.isArray(sources)) {
      const mapped = mapAll(sources);
      if (mapped !== sources) next = { ...(entry as Record<string, unknown>), sources: mapped };
    } else {
      next = fn(entry);
    }
  }
  return next === entry ? prov : { ...prov, acute_vakt: next };
}

// ─── PUT /api/tannlege/agents/:id (admin) ───────────────────────────
router.put("/agents/:id", requireAdmin, (req: Request, res: Response) => {
  const id = req.params.id as string;
  try {
    // Enrichment write-pause fence (see dentalEnrichmentWritePauseBlock). This
    // is the route Stage X writes every field through, and the one that marks
    // a clinic enriched (`enrichment_state`). It is also the only generic
    // admin-key edit route for a dental clinic, so a manual (owner /
    // customer-service) correction sent through it is blocked too while the
    // pause is on: the two callers cannot be told apart here, and the pause
    // exists precisely because callers could not be trusted to say which
    // lane they are. Checked first, before any read or normalisation, so a
    // rejection changes nothing.
    const pauseBlock = dentalEnrichmentWritePauseBlock();
    if (pauseBlock) {
      res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
      return;
    }

    // Partial schema — every field optional. Casts to Partial<DentalAgent>.
    const PartialSchema = DentalAgentSchema.partial();
    const body: Record<string, unknown> =
      req.body && typeof req.body === "object" ? { ...(req.body as Record<string, unknown>) } : {};

    // Defense-in-depth: reject a known test/probe fingerprint outright for
    // any id that isn't an explicitly allow-listed synthetic probe id.
    // MUST run before the tolerant-strip / opening_hours normalization
    // logic below mutates `body` — a rejected test payload must be rejected
    // outright, not silently stripped as an "invalid field".
    if (isTestFingerprintPayload(body) && !DENTAL_SYNTHETIC_PROBE_IDS.has(id)) {
      res.status(400).json({
        error:
          "Test-fingerprint payload rejected for non-synthetic id. Use a reserved probe id (see DENTAL_SYNTHETIC_PROBE_IDS).",
      });
      return;
    }

    // PR-127: pre-normalize opening_hours (messy real-world hours) before
    // validation so a sloppy entry no longer 400s the whole record.
    let openingHoursDropped = 0;
    if ("opening_hours" in body && body.opening_hours != null) {
      const norm = normalizeOpeningHours(body.opening_hours);
      openingHoursDropped = norm.dropped;
      if (norm.value && norm.value.length) body.opening_hours = norm.value;
      else delete body.opening_hours; // nothing salvageable — don't fail the PUT
    }

    // PR-127: tolerant parse — strip any still-invalid top-level fields and
    // re-parse, mirroring the list-endpoint philosophy (never 400 a whole
    // enrichment PUT over one bad field). 422 only if NOTHING is valid.
    const strippedFields: string[] = [];
    let result = PartialSchema.safeParse(body);
    if (!result.success) {
      for (const issue of result.error.issues) {
        const key = issue.path[0];
        if (typeof key === "string" && key in body) {
          delete body[key];
          if (!strippedFields.includes(key)) strippedFields.push(key);
        }
      }
      result = PartialSchema.safeParse(body);
    }
    if (!result.success) {
      res.status(422).json({ error: "No valid fields in body", details: result.error.issues });
      return;
    }
    if (Object.keys(result.data).length === 0) {
      res.status(422).json({ error: "No valid fields in body", stripped_fields: strippedFields });
      return;
    }

    // orch-pr-20260719-dental-field-provenance: Stage X (the enrichment
    // worker) sends one field per PUT, sequentially, so a field_provenance
    // patch here must MERGE with what's already on the row, not overwrite it
    // — otherwise each subsequent PUT wipes out the provenance recorded by
    // the previous one. Mirrors the merge idiom already used by the Google
    // Places homepage-backfill block above (~line 1156): read the row's
    // current field_provenance, tolerate junk/missing JSON, merge via the
    // shared mergeFieldProvenance() helper. Only runs when the body actually
    // includes field_provenance or acute_vakt (F1-S4d, above) — no extra DB
    // read otherwise.
    const acuteVakt = result.data.acute_vakt;
    let incomingProv: Record<string, unknown> | null =
      result.data.field_provenance && typeof result.data.field_provenance === "object"
        ? (result.data.field_provenance as Record<string, unknown>)
        : null;
    const acuteVaktQuoteSent = incomingProv !== null && hasAcuteVaktQuote(incomingProv);
    if (incomingProv) {
      incomingProv = mapAcuteVaktSources(incomingProv, (s) =>
        acuteVakt === 1 && sourceValueIsOne(s) ? s : withoutQuote(s)
      );
    }
    // (field_provenance: null in the body still clears the column, quotes and all.)
    if (incomingProv || (acuteVakt !== undefined && result.data.field_provenance === undefined)) {
      const existingAgent = getDentalAgentById(id);
      let existingProv: Record<string, unknown> = {};
      if (
        existingAgent &&
        existingAgent.field_provenance &&
        typeof existingAgent.field_provenance === "object"
      ) {
        existingProv = existingAgent.field_provenance as Record<string, unknown>;
      }
      const storedProv = acuteVakt !== undefined ? mapAcuteVaktSources(existingProv, withoutQuote) : existingProv;
      if (incomingProv) {
        // A2A dev-request 2026-10-16-finn-tannlege-fasettsider, F1-S4f: the
        // audit entries other routes write here (`inactive` from
        // admin-dental-mark-inactive, `hjemmeside` from
        // admin-dental-hjemmeside-cleanup) are kept as stored, also when
        // this PUT sends sources for the same field (keepAuditEntries).
        result.data.field_provenance = mergeFieldProvenance(storedProv, incomingProv as any, { keepAuditEntries: true }) as any;
      } else if (storedProv !== existingProv) {
        // No field_provenance to merge: only the quotes go, every other entry
        // is written back as stored. mergeFieldProvenance would rewrite the
        // column (PR-28 drops a malformed source, such as one whose value is
        // not a string, and wraps a single record in a list).
        result.data.field_provenance = storedProv as any;
      }
    }
    // A2A dev-request 2026-12-28-cs-endringsvei-mangler-for-dental: fields the
    // clinic itself has corrected are not written (updateDentalAgent leaves
    // them and their sources as stored), so they are named here and not
    // counted as updated, and a quote for one is not stored.
    const ownerLocks = readDentalOwnerLocks(id);
    const ownerLocked = withoutOwnerLocked(result.data, ownerLocks).dropped;
    const acuteVaktQuote = "acute_vakt" in ownerLocks
      ? (acuteVaktQuoteSent ? "dropped" : undefined)
      : acuteVakt === 1 && result.data.field_provenance && hasAcuteVaktQuote(result.data.field_provenance)
        ? "stored"
        : acuteVaktQuoteSent
          ? "dropped"
          : acuteVakt !== undefined
            ? "missing"
            : undefined;

    const ok = updateDentalAgent(id, result.data);
    if (!ok) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json({
      id,
      updated: true,
      // enrichment-metode slice 1: the fields this PUT actually wrote — lets
      // the enrichment routine count agents_enriched truthfully (>=1 field).
      // Intersected with the store's allow-list (review fix): a schema-valid
      // key updateDentalAgent skips (id, available_specialties) is NOT written
      // and must not be counted.
      fields_updated: Object.keys(result.data).filter((k) => DENTAL_AGENT_WRITABLE_FIELDS.includes(k) && !ownerLocked.includes(k)),
      ...(ownerLocked.length ? { owner_locked_fields: ownerLocked } : {}),
      ...(strippedFields.length ? { stripped_fields: strippedFields } : {}),
      ...(openingHoursDropped ? { opening_hours_dropped: openingHoursDropped } : {}),
      ...(acuteVaktQuote ? { acute_vakt_quote: acuteVaktQuote } : {}),
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: "Invalid body", details: err.issues });
      return;
    }
    console.error("[tannlege] PUT /agents/:id failed", err);
    res.status(500).json({ error: "Internal error" });
  }
});

// ─── GET /api/tannlege/discover — public search ────────────────────
// The primary public search (dev-request 2026-10-16-tannlege-mcp-instrukser-og-
// klinikkort, S7). Same honest set and the same free-text reading as MCP
// tannlege_search: listPublicDentalAgents/countPublicDentalAgents leave out
// rejected, permanently closed, non-clinic and synthetic-probe rows, and `q`
// goes through planDentalSearch (parseDentalQuery). Explicit parameters win
// over what the text says. The envelope mirrors the marketplace discovery
// contract (so consumer agents have one mental model across verticals).
//   ?q=tannlege i Bergen   ?fylke=  ?specialty=  ?poststed=
//   ?helfo_agreement=true (alias ?helfo=)   ?akutt=1 (alias ?acute_vakt=)
//   ?chain_brand=  ?verification_status=  ?limit=20 (max 100)  ?offset=0
router.get("/discover", (req: Request, res: Response) => {
  try {
    const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);
    const explicit: Record<string, unknown> = {
      fylke: str(req.query.fylke),
      chain_brand: str(req.query.chain_brand),
      specialty: str(req.query.specialty),
      verification_status: str(req.query.verification_status),
      poststed: str(req.query.poststed),
      helfo_agreement: str(req.query.helfo_agreement) ?? str(req.query.helfo),
    };
    // akutt is an honest filter: 1/true/ja = the akutt claim (acute_vakt 1, S2b).
    const akutt = str(req.query.akutt) ?? str(req.query.acute_vakt);
    if (akutt !== undefined) {
      const on = ["1", "true", "ja"].includes(akutt.toLowerCase());
      const off = ["0", "false", "nei"].includes(akutt.toLowerCase());
      if (!on && !off) {
        res.status(400).json({ error: "Invalid query", details: [{ path: ["akutt"], message: "akutt must be 1 or 0" }] });
        return;
      }
      if (on) explicit.acute_vakt = 1;
    }
    const q = typeof req.query.q === "string" ? capFreeText(req.query.q) : undefined;
    const limit = Math.min(
      100,
      Math.max(1, parseInt((req.query.limit as string) || "20", 10) || 20)
    );
    const offset = Math.max(0, parseInt((req.query.offset as string) || "0", 10) || 0);

    const plan = planDentalSearch({
      query: q,
      explicit,
      gazetteer: () => getDentalSearchGazetteer(listPoststeder),
      count: (f) => countPublicDentalAgents(f as any),
    });
    const agents = listPublicDentalAgents(plan.filter as any, limit, offset);
    res.json({
      vertical: "dental",
      query: plan.filter,
      count: agents.length,
      total: plan.count,
      ...(plan.tolkning ? { tolkning: plan.tolkning } : {}),
      results: agents.map((stored) => shownDentalAgent(stored)).map((a) => ({
        // The card first (honest phone, akutt, badges, profil_url ...); the
        // keys /discover has always returned keep the values the page shows.
        ...toDentalClinicCard(a, "search"),
        id: a.id,
        chain_brand: a.chain_brand,
        available_specialties: a.available_specialties,
        // F2-S8: as A2A gives it ('pending_verify' where the claim hides a
        // stored 'verified'), so the field and the filter say the same.
        verification_status: shownVerificationStatus(a),
      })),
    });
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: "Invalid query", details: err.issues });
      return;
    }
    console.error("[tannlege] /discover failed", err);
    res.status(500).json({ error: "Internal error" });
  }
});

// ─── GET /api/tannlege/exclusions (admin) — PR-90 ───────────────────
// List current anti-rediscovery exclusions. Filter by reason.
router.get("/exclusions", requireAdmin, (req: Request, res: Response) => {
  try {
    const reason = req.query.reason as ExclusionReason | undefined;
    const limit = Math.min(
      500,
      Math.max(1, parseInt((req.query.limit as string) || "100", 10) || 100)
    );
    const exclusions = listExclusions({ reason, limit });
    res.json({ count: exclusions.length, exclusions });
  } catch (err) {
    console.error("[tannlege] GET /exclusions failed", err);
    res.status(500).json({ error: "Internal error" });
  }
});

// ─── POST /api/tannlege/exclusions (admin) — PR-90 ──────────────────
// Record a new exclusion. Body shape:
//   { orgnr?, hjemmesideUrl?, navnPattern?, reason, evidence?, notes?,
//     excludedBy?, reactivateAfter?, isPermanent? }
router.post("/exclusions", requireAdmin, (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    if (!body.reason) {
      res.status(400).json({ error: "Missing required field: reason" });
      return;
    }
    if (!body.orgnr && !body.hjemmesideUrl && !body.navnPattern) {
      res
        .status(400)
        .json({ error: "Need at least one of orgnr, hjemmesideUrl, navnPattern" });
      return;
    }
    const id = recordExclusion({
      orgnr: body.orgnr,
      hjemmesideUrl: body.hjemmesideUrl,
      navnPattern: body.navnPattern,
      reason: body.reason,
      evidence: body.evidence,
      notes: body.notes,
      excludedBy: body.excludedBy || "admin-manual",
      reactivateAfter: body.reactivateAfter,
      isPermanent: !!body.isPermanent,
    });
    res.status(201).json({ id, excluded: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[tannlege] POST /exclusions failed", err);
    res.status(400).json({ error: msg });
  }
});

// ─── POST /api/tannlege/agents/bulk-import (admin) — PR-90b ─────────
// Bulk-insert a large batch of agents in a single transaction. Used
// for the Phase A enrichment pipeline (6974 rows). Excluded rows are
// skipped via isExcluded(). Returns {inserted, skipped, excluded}.
//
// Body: { agents: MergedRow[] }
router.post("/agents/bulk-import", requireAdmin, (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const agents = body.agents;
    if (!Array.isArray(agents)) {
      res.status(400).json({ error: "Body must be { agents: [...] }" });
      return;
    }
    if (agents.length > 10000) {
      res.status(400).json({ error: "Max 10000 agents per call" });
      return;
    }
    const result = bulkInsertFromMerged(agents);
    res.json({ ok: true, ...result, total: agents.length });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[tannlege] POST /agents/bulk-import failed", err);
    res.status(500).json({ error: msg });
  }
});

// ─── PR-104: Multi-worker record-claim endpoints ────────────────────
// Mounted under /api/tannlege/admin/* (tannlege router is mounted at
// /api/tannlege in src/index.ts). So full paths become:
//   POST /api/tannlege/admin/claim-batch
//   POST /api/tannlege/admin/release-batch
//   GET  /api/tannlege/admin/claim-status

// POST /api/tannlege/admin/claim-batch
// Body: { worker_id: string, size: number, filter: {...} }
// Returns: { claimed: ClaimedRecord[], count: number }
router.post("/admin/claim-batch", requireAdmin, (req: Request, res: Response) => {
  try {
    const { claimBatch } = require("../services/dental-claim-service") as typeof import("../services/dental-claim-service");
    const { worker_id, size, filter } = req.body ?? {};
    if (typeof worker_id !== "string" || typeof size !== "number" || typeof filter !== "object") {
      res.status(400).json({ error: "Invalid body: need {worker_id, size, filter}" });
      return;
    }
    // Enrichment write-pause fence. Answered as an EMPTY batch (HTTP 200,
    // `claimed: []`, `count: 0`) carrying the standard pause body under
    // `enrichment_write_pause`, not as a 423: the dental enrichment worker
    // (A2A scheduled-agents/dental-agent-enrichment.md §4.1/§4.1b) reads
    // `.count` with jq and branches on `-eq 0`. A 423 body has no `count`, so
    // the worker's shell would compare `null` and fall through to processing
    // `.claimed[]`; an empty batch takes its existing "pool empty" path and
    // claims nothing. No row is claimed, so nothing is stranded either. The
    // RFB lane has no claim-batch equivalent (its batch routes write in the
    // same call and answer 423 — PUT /agents/:id here does the same).
    const pauseBlock = dentalEnrichmentWritePauseBlock();
    if (pauseBlock) {
      res.json({ claimed: [], count: 0, paused: true, enrichment_write_pause: pauseBlock });
      return;
    }
    const claimed = claimBatch(worker_id, size, filter ?? {});
    res.json({ claimed, count: claimed.length });
  } catch (err: any) {
    res.status(400).json({ error: err.message ?? "Internal error" });
  }
});

// POST /api/tannlege/admin/homepage-fetch-result
// Body: { agentId: string, ok: boolean, reason?: string }
// enrichment-metode slice 1 (2026-07-16): the dental enrichment routine fetches
// clinic homepages itself and REPORTS each outcome here; the server owns the
// strike counting (3 consecutive failures → parked 30d, success → full reset —
// PR #248 semantics). Parked clinics drop out of GET /agents?exclude_parked=1.
// `reason: "proxy_blocked"` (dev-request 2026-07-16-dental-hjemmeside-url-vask,
// item 4, 2026-07-21) is a no-strike outcome — see recordDentalHomepageFetchResult.
router.post("/admin/homepage-fetch-result", requireAdmin, (req: Request, res: Response) => {
  try {
    const { agentId, ok, reason } = (req.body ?? {}) as { agentId?: unknown; ok?: unknown; reason?: unknown };
    if (typeof agentId !== "string" || !agentId.trim() || typeof ok !== "boolean") {
      res.status(400).json({ error: "Invalid body: need {agentId: string, ok: boolean}" });
      return;
    }
    const reasonStr = typeof reason === "string" && reason.trim() ? reason.trim() : undefined;
    const r = recordDentalHomepageFetchResult(agentId.trim(), ok, reasonStr);
    if (!r.found) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json({
      agent_id: agentId.trim(),
      attempts: r.attempts,
      parked: r.parked,
      parked_now: r.parked_now,
      any_failure_streak: r.any_failure_streak,
      any_failure_parked: r.any_failure_parked,
      any_failure_parked_now: r.any_failure_parked_now,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message ?? "Internal error" });
  }
});

// POST /api/tannlege/admin/extraction-result
// Body: { agentId: string, ok: boolean, reason?: string }
// dev-request 2026-07-12-dental-enrichment-universe-growth-and-queue-hygiene,
// item 2a: mirrors POST /admin/homepage-fetch-result above but for
// extraction/enrichment failures instead of homepage-fetch failures — the
// daily claim-batch worker was repeatedly re-claiming dead records (thin
// directory-listing sites, non-clinic entities) because there was no
// attempts-counter/parking mechanism for extraction failures. The dental
// enrichment routine REPORTS each extraction outcome here; the server owns
// the strike counting (3 consecutive failures → parked 30d, success → full
// reset). Parked clinics drop out of the claim-batch pool via
// dental-claim-service.ts's buildWhereClause() excludeParkedExtraction
// option (opt-in). `reason` is optional and used for observability only
// (logged on failure) — it is not persisted.
//
// dev-request 2026-08-23-dental-wrong-entity-streak-parking (2026-08-24):
// `reason: "wrong_entity"` is now special-cased on the `ok:false` path — it
// signals a SEPARATE failure mode from an ordinary insufficient-yield
// extraction failure: the enrichment sub-agent flagged the fetched page as
// describing a DIFFERENT clinic (directory listing, wrong chain branch,
// same-named-but-different clinic), not that this clinic's own page yielded
// too little. It increments its own independent wrong_entity_streak (NOT
// extraction_attempts) and parks via wrong_entity_unreachable_since at 3
// strikes — see recordDentalExtractionResult()'s doc comment (dental-
// store.ts) for the full independent-streak design (mirrors the RFB
// agent_knowledge.wrong_entity_streak twin, PR #309). Any other reason (or
// none) behaves exactly as before this dev-request. The response now also
// reports the wrong-entity streak/parked state alongside the existing
// extraction-attempts fields.
router.post("/admin/extraction-result", requireAdmin, (req: Request, res: Response) => {
  try {
    const { agentId, ok, reason } = (req.body ?? {}) as { agentId?: unknown; ok?: unknown; reason?: unknown };
    if (typeof agentId !== "string" || !agentId.trim() || typeof ok !== "boolean") {
      res.status(400).json({ error: "Invalid body: need {agentId: string, ok: boolean}" });
      return;
    }
    const reasonStr = typeof reason === "string" && reason.trim() ? reason.trim() : undefined;
    const r = recordDentalExtractionResult(agentId.trim(), ok, reasonStr);
    if (!r.found) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json({
      agent_id: agentId.trim(),
      attempts: r.attempts,
      parked: r.parked,
      parked_now: r.parked_now,
      wrong_entity_streak: r.wrong_entity_streak,
      wrong_entity_parked: r.wrong_entity_parked,
      wrong_entity_parked_now: r.wrong_entity_parked_now,
      any_failure_streak: r.any_failure_streak,
      any_failure_parked: r.any_failure_parked,
      any_failure_parked_now: r.any_failure_parked_now,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message ?? "Internal error" });
  }
});

// POST /api/tannlege/admin/stage-v-drift-result
// Body: { agentId: string, field: "helfo_agreement"|"treatments"|"opening_hours", value: ... }
// dev-request 2026-07-12-dental-enrichment-universe-growth-and-queue-hygiene,
// item 4 / slice 4a (2026-07-20): Stage V (the enrichment routine's §5
// sample-verify) re-fetches a small sample of clinics each cycle and checks
// the site's signal against the DB value, but today can only flag a
// mismatch ("drift" → needs_review), never correct it. This route is the
// correction-reporting surface: Stage V calls it with the concrete value it
// found on-site; the server (recordStageVFieldObservation, dental-store.ts)
// owns the "2 consecutive matching contradictions → auto-correct" logic —
// a single differing observation is only parked as pending, not yet
// trusted. `field` is restricted to the three StageVField members — any
// other value 400s. This endpoint NEVER touches verification_status — the
// existing §5.3 drift→needs_review rule is completely unchanged (see
// recordStageVFieldObservation's own comment).
//
// slice 4b (2026-08-07): generalized from helfo_agreement-only to also
// accept treatments/opening_hours. Per-field body validation runs BEFORE
// calling recordStageVFieldObservation (400 on any failure), mirroring
// (not reusing directly — this route's bounds are intentionally stricter
// than the full-record PUT schema, see the schemas' own comments below)
// DentalAgentSchema's treatments/opening_hours element shapes so the stored
// shape can never diverge from what Stage X itself is allowed to write.
const STAGE_V_HELFO_VALUES = new Set(["true", "false", "unknown"]);
const STAGE_V_FIELDS = new Set<StageVField>(["helfo_agreement", "treatments", "opening_hours"]);

// A Stage V *observation*, not a full re-ingest — an unbounded array is a
// signal something is wrong upstream, not a legitimate correction, hence the
// explicit max-length guard (no such cap exists on the stored field itself).
const StageVTreatmentsValueSchema = z.array(z.string().trim().min(1)).min(1).max(50);

// Mirrors DentalAgentSchema.shape.opening_hours's inner object shape
// (day enum + HH:MM regex) exactly, plus a max-length guard: up to 14 rows
// (2x weekdays) covers a single split shift (e.g. lunch-closed = 2 rows/day)
// on every day of the week. Raised from 7 -> 14 (dev-request
// 2026-09-02-dental-stage-v-opening-hours-7-item-cap) after the 7-row cap
// structurally rejected every split-shift clinic's Stage V opening_hours
// correction (4 independent occurrences: 2026-08-29, 08-30, 09-01, 09-02).
// Deliberately NOT made unbounded like the underlying storage schema
// (DentalAgentSchema.shape.opening_hours, dental-store.ts) -- this guard is
// still meant to catch a genuinely malformed/runaway observation upstream,
// per that schema's own comment above (StageVTreatmentsValueSchema); 14 is
// the largest legitimate value for a single week under one split shift per
// day.
const StageVOpeningHoursValueSchema = z
  .array(
    z.object({
      day: z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]),
      open: z.string().regex(/^\d{2}:\d{2}$/),
      close: z.string().regex(/^\d{2}:\d{2}$/),
    })
  )
  .max(14);

router.post("/admin/stage-v-drift-result", requireAdmin, (req: Request, res: Response) => {
  try {
    const { agentId, field, value } = (req.body ?? {}) as {
      agentId?: unknown;
      field?: unknown;
      value?: unknown;
    };
    if (typeof agentId !== "string" || !agentId.trim()) {
      res.status(400).json({ error: "Invalid body: need {agentId: string, field: string, value: string}" });
      return;
    }
    if (typeof field !== "string" || !STAGE_V_FIELDS.has(field as StageVField)) {
      res.status(400).json({
        error: 'Invalid field: must be one of "helfo_agreement"|"treatments"|"opening_hours"',
      });
      return;
    }

    let observedValue: string | string[] | { day: string; open: string; close: string }[];
    if (field === "helfo_agreement") {
      if (typeof value !== "string" || !STAGE_V_HELFO_VALUES.has(value)) {
        res.status(400).json({ error: 'Invalid value: must be one of "true"|"false"|"unknown"' });
        return;
      }
      observedValue = value;
    } else if (field === "treatments") {
      const parsed = StageVTreatmentsValueSchema.safeParse(value);
      if (!parsed.success) {
        res.status(400).json({
          error: "Invalid value: treatments must be an array of 1-50 non-empty strings",
          details: parsed.error.issues,
        });
        return;
      }
      observedValue = parsed.data;
    } else {
      const parsed = StageVOpeningHoursValueSchema.safeParse(value);
      if (!parsed.success) {
        res.status(400).json({
          error: "Invalid value: opening_hours must be an array of up to 14 {day,open,close} objects",
          details: parsed.error.issues,
        });
        return;
      }
      observedValue = parsed.data;
    }

    // Enrichment write-pause fence: two matching observations auto-correct
    // helfo_agreement / treatments / opening_hours (+ field_provenance) on the
    // clinic, i.e. clinic content. Placed after the pure body validation and
    // before the only DB write, so a rejection changes nothing.
    const pauseBlock = dentalEnrichmentWritePauseBlock();
    if (pauseBlock) {
      res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
      return;
    }

    const r = recordStageVFieldObservation(agentId.trim(), field as StageVField, observedValue);
    if (!r.found) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json({ agent_id: agentId.trim(), field, ...r });
  } catch (err: any) {
    res.status(500).json({ error: err.message ?? "Internal error" });
  }
});

// POST /api/tannlege/admin/release-batch
// Body: { worker_id: string, ids: string[] }
router.post("/admin/release-batch", requireAdmin, (req: Request, res: Response) => {
  try {
    const { releaseBatch } = require("../services/dental-claim-service") as typeof import("../services/dental-claim-service");
    const { worker_id, ids } = req.body ?? {};
    if (typeof worker_id !== "string" || !Array.isArray(ids)) {
      res.status(400).json({ error: "Invalid body: need {worker_id, ids[]}" });
      return;
    }
    const released = releaseBatch(worker_id, ids);
    res.json({ released });
  } catch (err: any) {
    res.status(400).json({ error: err.message ?? "Internal error" });
  }
});

// GET /api/tannlege/admin/claim-status
router.get("/admin/claim-status", requireAdmin, (_req: Request, res: Response) => {
  try {
    const { claimStatus } = require("../services/dental-claim-service") as typeof import("../services/dental-claim-service");
    res.json({ workers: claimStatus() });
  } catch (err: any) {
    res.status(500).json({ error: err.message ?? "Internal error" });
  }
});

// ─── GET /api/tannlege/admin/geocode-status (admin) — PR-103 ────────
// Returns work-queue counts for the backend dental geocoding worker.
//   pending        : rows still to be processed (lat IS NULL AND
//                    geocode_confidence IS NULL AND non-empty address)
//   high/medium/low: rows already geocoded at each confidence level
//   no_match       : rows the ladder gave up on (we don't retry these)
//   total          : all rows in dental_agents (sanity / denominator)
//
// Mount path: /api/tannlege/admin/geocode-status (this router is
// mounted at /api/tannlege/ in src/index.ts). The route belongs here
// (rather than a separate file) so it lives next to the other
// /tannlege admin endpoints (exclusions, bulk-import).
router.get(
  "/admin/geocode-status",
  requireAdmin,
  (_req: Request, res: Response) => {
    try {
      // Lazy require so this file's top doesn't depend on db-factory
      // (it goes via dental-store like the other handlers do today).
      const { getDb } = require("../database/db-factory") as typeof import("../database/db-factory");
      const db = getDb("dental");

      // SQLite supports `COUNT(*) FILTER (WHERE ...)` since 3.30 — well
      // inside our better-sqlite3 12.x dependency. Single query, single
      // table scan, sub-millisecond on 2k rows.
      const counts = db
        .prepare(
          `SELECT
            COUNT(*) FILTER (
              WHERE lat IS NULL
                AND geocode_confidence IS NULL
                AND adresse IS NOT NULL
                AND adresse <> ''
                AND postnummer IS NOT NULL
                AND postnummer <> ''
            ) AS pending,
            COUNT(*) FILTER (WHERE geocode_confidence = 'high')     AS high,
            COUNT(*) FILTER (WHERE geocode_confidence = 'medium')   AS medium,
            COUNT(*) FILTER (WHERE geocode_confidence = 'low')      AS low,
            COUNT(*) FILTER (WHERE geocode_confidence = 'no_match') AS no_match,
            COUNT(*) AS total
          FROM dental_agents`
        )
        .get() as {
          pending: number;
          high: number;
          medium: number;
          low: number;
          no_match: number;
          total: number;
        };
      res.json({ ok: true, ...counts });
    } catch (err) {
      console.error("[tannlege] geocode-status failed", err);
      res.status(500).json({ error: "Internal error" });
    }
  }
);

// ─── GET /api/tannlege/admin/agents/recently-enriched ────────────────
// Slice 5 of dev-request 2026-07-13-enrichment-metode-maldrevet-evidens:
// mirrors marketplace.ts's GET /admin/agents/recently-enriched for the
// dental vertical — a random sample of recently-enriched clinics for the
// platform-verifier's weekly homepage spot-check. Serves the sample
// only; the spot-check logic (re-fetch + compare + escalate) lives in a
// separate SKILL.
//
// Query params:
//   ?since=<ISO-8601>  — default: 7 days before now (also the fallback
//                        for an unparseable value). Converted to SQLite
//                        'YYYY-MM-DD HH:MM:SS' (UTC) before the comparison:
//                        last_enriched_at is stored via datetime('now') in
//                        that format, and comparing it as text against an
//                        ISO string ('T' separator) dropped same-day rows
//                        (' ' < 'T').
//   ?limit=<int>       — default 10, clamped to [1, 50]
//   ?with_fields=1     — only clinics with at least one checkable value
//                        (telefon, adresse or om_oss non-empty). Off by default.
//                        Dev-request 2026-10-06-kvalitetsmaling-stikkprove-og-wcr
//                        slice 2 (W42 sampled rows with nothing to check).
//
//   ?include_stored=1  — top up the sample from content already stored when
//                        the window yields fewer than `limit` rows (dev-request
//                        slice c, 2026-11-20: the dental enrichment write pause
//                        empties the window, so the spot-check recorded
//                        insufficient_sample and the pause blinded its own
//                        follow-up). Window rows come first, exactly as without
//                        the param; the remainder is random clinics enriched at
//                        ANY time (last_enriched_at NOT NULL), ALWAYS with a
//                        checkable field (the with_fields rule), no duplicates,
//                        and not hidden from the public catalog (the same
//                        exclusion dental-store's publicOnly listing applies:
//                        verification_status != 'rejected' and is_inactive
//                        unset/0). Only with this param: each agent carries
//                        `sample_source: "recent" | "stored"` and the response
//                        carries `sample_source_counts: { recent, stored }`.
//                        Off by default (response unchanged).
//
// The window query has no activity filter (unlike rfb's agents.is_active —
// that is the pre-existing contract and is left untouched); only the stored
// top-up above excludes rejected/closed clinics.
//
// Auth: requireAdmin (same X-Admin-Key convention as the rest of this file).
// Returns: 200 { success, count, agents: [{ id, name, website,
//   last_enriched_at, field_provenance }] }
router.get("/admin/agents/recently-enriched", requireAdmin, (req: Request, res: Response) => {
  try {
    const db = getDb("dental");

    const DEFAULT_SINCE_DAYS = 7;
    const toSqliteDatetime = (d: Date): string => d.toISOString().slice(0, 19).replace("T", " ");
    let since = toSqliteDatetime(new Date(Date.now() - DEFAULT_SINCE_DAYS * 24 * 60 * 60 * 1000));
    const sinceParam = req.query.since;
    if (typeof sinceParam === "string" && sinceParam.trim()) {
      const parsed = new Date(sinceParam);
      if (!isNaN(parsed.getTime())) {
        since = toSqliteDatetime(parsed);
      }
    }

    let limit = parseInt((req.query.limit as string) || "10", 10);
    if (!Number.isFinite(limit)) limit = 10;
    limit = Math.min(50, Math.max(1, limit));

    const withFields = req.query.with_fields === "1";
    const checkableFieldsSql = `AND (COALESCE(TRIM(telefon), '') <> '' OR COALESCE(TRIM(adresse), '') <> '' OR COALESCE(TRIM(om_oss), '') <> '')`;
    const fieldsClause = withFields ? checkableFieldsSql : "";
    const includeStored = wantsStoredTopUp(req.query.include_stored);

    const rows = db
      .prepare(
        `SELECT id, navn, hjemmeside, last_enriched_at, field_provenance
           FROM dental_agents
          WHERE last_enriched_at >= ? ${fieldsClause}
          ORDER BY RANDOM()
          LIMIT ?`
      )
      .all(since, limit) as Array<{
        id: string;
        navn: string;
        hjemmeside: string | null;
        last_enriched_at: string | null;
        field_provenance: string | null;
      }>;

    type SampleRow = (typeof rows)[number];
    const toAgent = (r: SampleRow) => {
      let fieldProvenance: Record<string, unknown> = {};
      if (r.field_provenance) {
        try {
          const parsed = JSON.parse(r.field_provenance);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            fieldProvenance = parsed;
          }
        } catch { /* malformed → empty */ }
      }
      return {
        id: r.id,
        name: r.navn,
        website: r.hjemmeside,
        last_enriched_at: r.last_enriched_at,
        field_provenance: fieldProvenance,
      };
    };

    const agents = rows.map(toAgent);

    if (!includeStored) {
      res.json({ success: true, count: agents.length, agents });
      return;
    }

    // include_stored=1: top up from stored content (see the param doc above).
    let storedAgents: ReturnType<typeof toAgent>[] = [];
    const remaining = limit - agents.length;
    if (remaining > 0) {
      const exclude = notInClause("id", agents.map((a) => a.id));
      const storedRows = db
        .prepare(
          `SELECT id, navn, hjemmeside, last_enriched_at, field_provenance
             FROM dental_agents
            WHERE last_enriched_at IS NOT NULL
              AND verification_status != 'rejected'
              AND (is_inactive IS NULL OR is_inactive = 0)
              ${checkableFieldsSql} ${exclude.sql}
            ORDER BY RANDOM()
            LIMIT ?`
        )
        .all(...exclude.params, remaining) as SampleRow[];
      storedAgents = storedRows.map(toAgent);
    }
    const merged = mergeSample(agents, storedAgents, limit);
    res.json({
      success: true,
      count: merged.rows.length,
      agents: merged.rows,
      sample_source_counts: merged.counts,
    });
  } catch (err: any) {
    console.error("[tannlege] agents/recently-enriched failed", err);
    res.status(500).json({ error: "Internal error" });
  }
});

// ─── POST /api/tannlege/admin/google-places-batch (admin) — PR-128 ──────
//
// Dental Google-Places enrichment batch. THE KEY UNLOCK: backfill missing
// `hjemmeside` (homepage) so thin_site records re-enter the homepage-crawl
// pool, plus opportunistic fill of adresse / telefon / opening_hours.
//
// Mirrors the rfb google-rating-batch Places call pattern
// (places:searchText, X-Goog-Api-Key, X-Goog-FieldMask, body
// {textQuery,languageCode:"no"}) BUT fixes that endpoint's data-quality
// flaw: it blindly took data.places[0] with NO match validation, risking
// pulling a DIFFERENT clinic's data. Here every place must pass
// isConfidentPlaceMatch (name-similarity >= 0.55 AND a postnummer/poststed
// location cross-check) before we write anything.
//
// Write policy: FILL-ONLY. We never overwrite a non-empty column
// (Brreg-wins on adresse/telefon). field_provenance gets a google_places
// (Tier-A) entry for EVERY real value we got — even when the column was
// already populated — so the cross-source-validator can reach
// source_count>=2 (same rationale as the rfb endpoint's provenance merge).
//
// Body (all optional): { agentIds?: string[], limit?: number, write?: boolean }
//   write defaults to true; write=false → dry-run (lookup + decision, no DB write).
//
// Auth: requireAdmin.
const GooglePlacesBatchBodySchema = z.object({
  agentIds: z.array(z.string()).optional(),
  limit: z.number().int().positive().optional(),
  write: z.boolean().optional(),
});

// Local validation schema mirroring the dental-store opening_hours schema
// (kept private to dental-store, so re-declared here for the post-convert
// safety check before we write the column).
const OpeningHoursArraySchema = z.array(
  z.object({
    day: z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]),
    open: z.string().regex(/^\d{2}:\d{2}$/),
    close: z.string().regex(/^\d{2}:\d{2}$/),
  })
);

// ─── dev-request 2026-07-03-places-api-cost-reduction, measure 2 ───────────
// SKU field-splitting: Places API (New) Text Search bills the ENTIRE call at
// Enterprise-tier pricing (1,000 free calls/mo) the moment ANY Enterprise-tier
// field (rating, userRatingCount, websiteUri, internationalPhoneNumber)
// appears in the FieldMask — regardless of how many Essentials/Pro fields
// ride along. This endpoint requests websiteUri (→ hjemmeside) and
// internationalPhoneNumber (→ telefon), both Enterprise-tier, on every call —
// including for clinics that already have both columns filled, where a
// fill-only write policy means those two fields are looked up only to be
// thrown away.
//
// Fix: request the Enterprise-tier fields only while a clinic still has an
// empty hjemmeside OR telefon (there is something to gain from them). Once
// both are filled, use a Pro-tier-only mask (formattedAddress,
// regularOpeningHours, businessStatus, addressComponents — no websiteUri, no
// internationalPhoneNumber) for that clinic's request instead. No new column
// needed: fill-only semantics mean "already filled" IS the durable marker,
// unlike the RFB rating-batch (measure 2, RFB slice) where a rating can
// legitimately not exist yet at all.
//
// dev-request 2026-10-16-rfb-strukturerte-data-tredjepartsrating-og-places-
// treffvakt (S4-A2): built through the shared placesFieldMask with rating
// fetch off, so a Google rating field is never requested for a clinic, also
// not if RFB's GOOGLE_RATING_FETCH_ENABLED is set back. Daniel's decision 2
// covers finn-tannlege too. The masks are the same as before: dental has
// never requested one.
const PLACES_ENTERPRISE_FIELD_MASK = placesFieldMask(
  ["places.displayName", "places.formattedAddress", "places.internationalPhoneNumber", "places.websiteUri", "places.regularOpeningHours", "places.businessStatus", "places.addressComponents"],
  false
);
const PLACES_PRO_FIELD_MASK = placesFieldMask(
  ["places.displayName", "places.formattedAddress", "places.regularOpeningHours", "places.businessStatus", "places.addressComponents"],
  false
);
// dev-request 2026-10-16-rfb-strukturerte-data-tredjepartsrating-og-places-
// treffvakt (A6): the same masks without phone, website and opening hours,
// used while DENTAL_PLACES_CONTACT_FIELDS_FETCH_ENABLED (places-match.ts) is
// off. Only one tier is left: nothing in it is Enterprise-priced.
const withoutContactFields = (mask: string): string =>
  mask.split(",").filter((f) => !PLACES_DENTAL_CONTACT_FIELDS.includes(f)).join(",");
const PLACES_PRO_FIELD_MASK_NO_CONTACT = withoutContactFields(PLACES_PRO_FIELD_MASK);
// Same dev-request, A5: the request picks one of the masks above and drops
// places.formattedAddress from it (withoutPlacesAddressField) while
// PLACES_ADDRESS_FETCH_ENABLED (places-match.ts) is off. addressComponents
// stays for the match guard, read in memory only.

interface PlacesAgentRow {
  id: string;
  navn: string;
  postnummer: string | null;
  poststed: string | null;
  adresse: string | null;
  telefon: string | null;
  hjemmeside: string | null;
  opening_hours: string | null;
  field_provenance: string | null;
  enrichment_state: string | null;
}

function isEmptyCol(v: string | null | undefined): boolean {
  return v === null || v === undefined || String(v).trim() === "";
}

// ─── dev-request 2026-07-03-places-api-cost-reduction, measure 1 ───────────
// No-retry window for the auto-select pool: a record that already got a real
// Places lookup (matched OR confidently no-matched) is excluded from
// auto-select for this many days. A transport failure (api_error) never sets
// the marker, so it stays eligible next cycle — only a genuine Google answer
// starves the retry clock.
const PLACES_NO_RETRY_DAYS = 90;

router.post(
  "/admin/google-places-batch",
  requireAdmin,
  async (req: Request, res: Response) => {
    const placesKey = process.env.GOOGLE_PLACES_API_KEY;
    if (!placesKey) {
      res
        .status(503)
        .json({ success: false, error: "GOOGLE_PLACES_API_KEY not configured" });
      return;
    }

    let body: z.infer<typeof GooglePlacesBatchBodySchema>;
    try {
      body = GooglePlacesBatchBodySchema.parse(req.body ?? {});
    } catch (err) {
      if (err instanceof z.ZodError) {
        res.status(400).json({ error: "Invalid body", details: err.issues });
        return;
      }
      throw err;
    }

    const write = body.write !== false; // default true

    // Enrichment write-pause fence: write mode backfills hjemmeside / telefon /
    // adresse / opening_hours + field_provenance from Google Places into
    // dental_agents. Checked before any Places call or DB read. A dry run
    // (`write: false`) writes no clinic data and stays allowed.
    if (write) {
      const pauseBlock = dentalEnrichmentWritePauseBlock();
      if (pauseBlock) {
        res.status(ENRICHMENT_WRITE_PAUSE_HTTP_STATUS).json(pauseBlock);
        return;
      }
    }
    // A6: phone, website and opening hours from Places (see places-match.ts).
    const contactFetch = dentalPlacesContactFieldsFetchEnabled();
    // A5: the address from Places (see places-match.ts). While it is off no
    // row is selected for its empty address, no address is looked up or
    // written here (Brreg's included: by_field.adresse is 0), and the masks
    // carry no places.formattedAddress.
    const addressFetch = placesAddressFetchEnabled();
    // dev-request 2026-07-12-dental-enrichment-universe-growth-and-queue-hygiene,
    // item 1: raise the homepage-backfill default/cap 20/50 -> 100/cycle (the
    // universe-growth lever — at 20/day a full sweep of the ~5,670 homepage-
    // less records takes 283 days, at 100/day ~2 months). Paired with the
    // monthly Enterprise-tier hard-stop below so the higher ceiling can never
    // push the platform over the shared 1,000-call/mo free cap.
    const HARD_CAP = 100;
    const limit = Math.max(
      1,
      Math.min(HARD_CAP, body.limit ?? 100)
    );

    const db = getDb("dental");

    // ── Monthly Enterprise-tier hard-stop (safety pair for the raised limit
    // above) — this dev-request's own acceptance requirement: cap Places
    // spend so a bigger per-cycle limit can't push the account over the
    // free tier. Mirrors marketplace.ts's /admin/places-usage combined
    // rfb+dental count; leaves a buffer below the 1,000 free cap for rfb's
    // own same-day usage.
    //
    // Fail-CLOSED on a read failure (unlike places-usage-tracker.ts's own
    // internal reads, which are best-effort/observability-only and fail
    // toward 0 by design): this read now GATES real spend, so a DB-open or
    // query failure here must not silently look like "0 calls made this
    // month" — that would let a full HARD_CAP-sized run of Enterprise calls
    // through on exactly the failure path a cost hard-stop should be most
    // defensive about (independent-review finding, PR #272). Treat an
    // unreadable count as already at the hard stop instead.
    const ENTERPRISE_MONTHLY_HARD_STOP = 950;
    let enterpriseCallsThisMonth = ENTERPRISE_MONTHLY_HARD_STOP;
    try {
      const usage = [
        ...getPlacesUsageThisMonth(getDb("rfb"), "rfb"),
        ...getPlacesUsageThisMonth(db, "dental"),
      ];
      enterpriseCallsThisMonth = usage
        .filter((r) => r.sku === "text_search_enterprise")
        .reduce((sum, r) => sum + r.calls_this_month, 0);
    } catch {
      // read failed — enterpriseCallsThisMonth stays at ENTERPRISE_MONTHLY_HARD_STOP
      // (fail closed: this run makes zero Enterprise-tier calls, Pro-tier only)
    }
    let enterpriseCapped = false;

    // Marks a row as having had a real Places attempt (matched or a
    // confident no-match) — starts its 90-day no-retry window. Callers MUST
    // NOT call this for a transport failure (api_error): only a genuine
    // Google answer should starve the retry clock, per the dev-request's
    // safety note.
    function markPlacesAttempt(id: string, status: "matched" | "no_match"): void {
      if (!write) return; // dry-run: decision-only, no DB write
      db.prepare(
        `UPDATE dental_agents SET places_attempted_at = ?, places_match_status = ? WHERE id = ?`
      ).run(new Date().toISOString(), status, id);
    }

    // ── Selection ──────────────────────────────────────────────────────
    let rows: PlacesAgentRow[];
    if (Array.isArray(body.agentIds) && body.agentIds.length > 0) {
      const ids = body.agentIds.slice(0, limit);
      const placeholders = ids.map(() => "?").join(",");
      rows = db
        .prepare(
          `SELECT id, navn, postnummer, poststed, adresse, telefon, hjemmeside,
                  opening_hours, field_provenance, enrichment_state
             FROM dental_agents
            WHERE id IN (${placeholders})`
        )
        .all(...ids) as PlacesAgentRow[];
    } else {
      // Auto-select rows that NEED Places help. Priority: missing homepage
      // first (the key unlock), then missing addr/phone/opening_hours.
      // Rows never attempted come before any retry (retries oldest first),
      // so an expired no-retry window cannot put old A-names ahead of them.
      // Restricted to the enrichment states that can still benefit and
      // never rejected.
      // A6: with the contact fields off, only a missing address makes a row
      // worth a Places call (the fields below are the pre-A6 text verbatim).
      // A5: with the address off too, no field is left and no row is
      // selected (`0`); with only the address off, the contact fields alone.
      const missingFieldsSql = addressFetch
        ? contactFetch
          ? `hjemmeside IS NULL OR hjemmeside = ''
                 OR adresse    IS NULL OR adresse    = ''
                 OR telefon    IS NULL OR telefon    = ''
                 OR opening_hours IS NULL OR opening_hours = ''`
          : `adresse IS NULL OR adresse = ''`
        : contactFetch
          ? `hjemmeside IS NULL OR hjemmeside = ''
                 OR telefon    IS NULL OR telefon    = ''
                 OR opening_hours IS NULL OR opening_hours = ''`
          : `0`;
      const missingOrderSql = contactFetch
        ? addressFetch
          ? `CASE WHEN hjemmeside IS NULL OR hjemmeside = '' THEN 0 ELSE 1 END ASC,
              CASE WHEN (adresse IS NULL OR adresse = '')
                     OR (telefon IS NULL OR telefon = '')
                     OR (opening_hours IS NULL OR opening_hours = '') THEN 0 ELSE 1 END ASC,
              `
          : `CASE WHEN hjemmeside IS NULL OR hjemmeside = '' THEN 0 ELSE 1 END ASC,
              CASE WHEN (telefon IS NULL OR telefon = '')
                     OR (opening_hours IS NULL OR opening_hours = '') THEN 0 ELSE 1 END ASC,
              `
        : "";
      rows = db
        .prepare(
          `SELECT id, navn, postnummer, poststed, adresse, telefon, hjemmeside,
                  opening_hours, field_provenance, enrichment_state
             FROM dental_agents
            WHERE enrichment_state IN ('raw','thin_site','enriched')
              AND verification_status != 'rejected'
              AND (is_inactive IS NULL OR is_inactive = 0)
              AND ${DENTAL_CLINIC_CLASS_SQL}
              AND (${missingFieldsSql})
              AND (
                    places_attempted_at IS NULL
                 OR places_attempted_at < datetime('now', '-${PLACES_NO_RETRY_DAYS} days')
              )
            ORDER BY
              CASE WHEN places_attempted_at IS NULL THEN 0 ELSE 1 END ASC,
              ${missingOrderSql}              COALESCE(places_attempted_at, '') ASC,
              navn ASC
            LIMIT ?`
        )
        .all(limit) as PlacesAgentRow[];
    }

    // Pool-empty short-circuit (auto-select mode only): every eligible record
    // has already had a real Places attempt within the no-retry window — skip
    // the Google call entirely rather than re-querying nothing-new.
    if (rows.length === 0) {
      res.json({
        success: true,
        data: {
          processed: 0,
          matched: 0,
          no_match: 0,
          homepages_backfilled: 0,
          by_field: { hjemmeside: 0, adresse: 0, telefon: 0, opening_hours: 0 },
          write,
          results: [],
          pool_empty: true,
          places_api_calls: 0,
          enterprise_calls: 0,
          pro_calls: 0,
          places_calls: 0,
          enterprise_calls_this_month_before_run: enterpriseCallsThisMonth,
          enterprise_monthly_hard_stop: ENTERPRISE_MONTHLY_HARD_STOP,
          enterprise_capped: false,
        },
      });
      return;
    }

    const results: Array<{
      agentId: string;
      navn: string;
      status: "matched" | "no_confident_match" | "no_place" | "api_error" | "skipped_places_fields_disabled";
      nameSim: number;
      fields_written: string[];
      homepage_backfilled: boolean;
      place?: string;
    }> = [];

    let processed = 0;
    let matched = 0;
    let no_match = 0;
    let homepages_backfilled = 0;
    let placesCallsThisRun = 0;
    const by_field = { hjemmeside: 0, adresse: 0, telefon: 0, opening_hours: 0 };
    let enterpriseCalls = 0; // calls made with the Enterprise-tier mask
    let proCalls = 0;        // calls made with the Essentials/Pro-only mask

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row) continue;
      processed++;

      // A6: with phone, website and opening hours off, a row whose address is
      // filled has nothing left to fetch from Places. It is not sent to
      // Google (no fetch, no logPlacesCall) and gets no no-retry marker.
      // Only reachable through agentIds: auto-select picks missing addresses.
      // A5: with the address off too, no row has anything left to fetch.
      if (!contactFetch && !(addressFetch && isEmptyCol(row.adresse))) {
        results.push({
          agentId: row.id,
          navn: row.navn,
          status: "skipped_places_fields_disabled",
          nameSim: 0,
          fields_written: [],
          homepage_backfilled: false,
        });
        continue;
      }

      // Rate-limit politely between Places calls (~150ms), not before first.
      if (i > 0) await new Promise((r) => setTimeout(r, 150));

      const query = `${row.navn} ${row.poststed ?? ""} Norway`
        .replace(/\s*[—–-]\s*/g, " ")
        .replace(/\s+/g, " ")
        .trim();

      // Measure 2: only pay for Enterprise-tier fields while there's a
      // fill-only gain to be had from them (hjemmeside/telefon still empty).
      // Item 1 (this dev-request): gate that want on the monthly hard-stop
      // budget too — a row that wants Enterprise fields but the platform
      // has hit ENTERPRISE_MONTHLY_HARD_STOP this month still gets looked
      // up, just with the cheaper Pro-tier mask (see shouldUseEnterpriseFieldMask).
      const wantsEnterprise = contactFetch && (isEmptyCol(row.hjemmeside) || isEmptyCol(row.telefon));
      const needsEnterprise = shouldUseEnterpriseFieldMask(
        wantsEnterprise,
        enterpriseCallsThisMonth + enterpriseCalls,
        ENTERPRISE_MONTHLY_HARD_STOP
      );
      if (wantsEnterprise && !needsEnterprise) enterpriseCapped = true;
      const fieldMask = withoutPlacesAddressField(
        needsEnterprise
          ? PLACES_ENTERPRISE_FIELD_MASK
          : contactFetch
            ? PLACES_PRO_FIELD_MASK
            : PLACES_PRO_FIELD_MASK_NO_CONTACT,
        addressFetch
      );
      if (needsEnterprise) enterpriseCalls++; else proCalls++;

      // ── measure 3 of dev-request 2026-07-03-places-api-cost-reduction ──
      // BRREG-first: consult the free Brreg registry for this clinic's
      // address BEFORE relying on Google's (paid) answer, extending the
      // existing Brreg-wins fill-only policy below into an actual "ask
      // Brreg first" ordering. Only attempted when adresse is still empty
      // — a column that's already filled stays fill-only regardless of
      // source, unchanged from before. Phone is NOT looked up here: Brreg's
      // Enhetsregisteret API has no phone-number field, so telefon stays
      // Google-only exactly as before.
      // A5: not while address fetch is off (Phase 2G writes no address then).
      let brregAddr: string | null = null;
      if (addressFetch && isEmptyCol(row.adresse)) {
        try {
          const brregHit = await findOrgnumberByName(row.navn, row.postnummer);
          if (brregHit?.address) brregAddr = brregHit.address;
        } catch {
          // Brreg lookup failure is non-fatal — fall through to Google's answer.
        }
      }

      let place: PlacesPlace | undefined;
      try {
        placesCallsThisRun++;
        // measure 2 (dental slice, lokal#130): log the SKU tier actually
        // requested, not always "enterprise" — needsEnterprise/fieldMask
        // above already decide which mask this specific call uses. The mask
        // goes along so the log can show it asked for no Google rating
        // (S4-A2, places-usage-tracker.ts).
        logPlacesCall(
          db,
          "dental",
          "google-places-batch",
          needsEnterprise ? "text_search_enterprise" : "text_search_pro",
          fieldMask
        );
        const resp = await fetch(
          "https://places.googleapis.com/v1/places:searchText",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Goog-Api-Key": placesKey,
              "X-Goog-FieldMask": fieldMask,
            },
            body: JSON.stringify({ textQuery: query, languageCode: "no" }),
          }
        );
        if (!resp.ok) {
          results.push({
            agentId: row.id,
            navn: row.navn,
            status: "api_error",
            nameSim: 0,
            fields_written: [],
            homepage_backfilled: false,
          });
          continue;
        }
        const data = (await resp.json()) as { places?: PlacesPlace[] };
        place = (data.places || [])[0];
      } catch {
        results.push({
          agentId: row.id,
          navn: row.navn,
          status: "api_error",
          nameSim: 0,
          fields_written: [],
          homepage_backfilled: false,
        });
        continue;
      }

      if (!place) {
        markPlacesAttempt(row.id, "no_match");
        results.push({
          agentId: row.id,
          navn: row.navn,
          status: "no_place",
          nameSim: 0,
          fields_written: [],
          homepage_backfilled: false,
        });
        continue;
      }

      const nameSim = nameSimilarity(row.navn, place.displayName?.text ?? "");

      // ── MATCH VALIDATION (mandatory data-quality guard) ──────────────
      const confident = isConfidentPlaceMatch(
        { navn: row.navn, postnummer: row.postnummer, poststed: row.poststed },
        place
      );
      if (!confident) {
        no_match++;
        markPlacesAttempt(row.id, "no_match");
        results.push({
          agentId: row.id,
          navn: row.navn,
          status: "no_confident_match",
          nameSim,
          fields_written: [],
          homepage_backfilled: false,
          place: place.displayName?.text,
        });
        continue;
      }

      // ── Confident match — compute FILL-ONLY column writes ────────────
      matched++;
      markPlacesAttempt(row.id, "matched");
      const nowIso = new Date().toISOString();
      const patch: Record<string, unknown> = {};
      const fields_written: string[] = [];
      let homepage_backfilled = false;

      // Real values from Places (for provenance, regardless of column write).
      // measure 3: prefer the BRREG address looked up above when we have
      // one — Google's formattedAddress is only used as the fallback when
      // BRREG had nothing usable for this clinic.
      // A5: nothing of it is used while address fetch is off, also if
      // Google sends one it was not asked for.
      const placesAddr =
        addressFetch && typeof place.formattedAddress === "string"
          ? place.formattedAddress.trim()
          : "";
      const gAddr = brregAddr || placesAddr;
      const gAddrSource: "brreg" | "google_places" = brregAddr ? "brreg" : "google_places";
      // A6: with the contact fields off, nothing of them is used even if a
      // place carries them.
      const gPhone = contactFetch ? normalizePlacePhone(place.internationalPhoneNumber) : "";
      const gWebsite =
        contactFetch && typeof place.websiteUri === "string" ? place.websiteUri.trim() : "";
      // dev-request 2026-09-02-dental-hjemmeside-hygiene-og-brreg-gjenfinning
      // (steg 2): a Places websiteUri that is itself a directory / booking
      // portal / social page (dental-hjemmeside-classifier) or a
      // fylkeskommune/kommune dental-service page (dental-catalog-class) is
      // NEVER written as the clinic's own hjemmeside -- measured 189 + 50
      // such rows in the live catalog on 2026-09-02, several of them
      // written by this very endpoint (e.g. tannlegernorge.no for Høylandet
      // Tannklinikk, FUNN 2026-08-24/27/28). Address/phone/opening-hours
      // from the same match are still fill-only written below; only the
      // website column is withheld.
      const gWebsiteValid =
        isValidHttpUrl(gWebsite) &&
        !classifyHjemmeside(gWebsite).isBad &&
        !isPublicDentalServiceHost(gWebsite);
      const ohConverted = contactFetch
        ? placesPeriodsToOpeningHours(place.regularOpeningHours?.periods)
        : [];
      let ohValid = false;
      if (ohConverted.length > 0) {
        ohValid = OpeningHoursArraySchema.safeParse(ohConverted).success;
      }

      // hjemmeside — fill only, and re-pool thin_site on backfill.
      if (isEmptyCol(row.hjemmeside) && gWebsiteValid) {
        patch.hjemmeside = gWebsite;
        fields_written.push("hjemmeside");
        by_field.hjemmeside++;
        homepage_backfilled = true;
        homepages_backfilled++;
        if ((row.enrichment_state ?? "") === "thin_site") {
          patch.enrichment_state = "raw";
        }
      }

      // adresse — fill only (Brreg-wins). gAddr is BRREG's address when the
      // measure-3 lookup above found one, else Google's formattedAddress.
      if (isEmptyCol(row.adresse) && gAddr) {
        patch.adresse = gAddr;
        fields_written.push("adresse");
        by_field.adresse++;
      }

      // telefon — fill only (Brreg-wins), normalized.
      if (isEmptyCol(row.telefon) && gPhone) {
        patch.telefon = gPhone;
        fields_written.push("telefon");
        by_field.telefon++;
      }

      // opening_hours — fill only, must pass our schema.
      if (isEmptyCol(row.opening_hours) && ohValid) {
        patch.opening_hours = ohConverted;
        fields_written.push("opening_hours");
        by_field.opening_hours++;
      }

      // ── field_provenance — google_places (Tier-A) for every real value ──
      // (address provenance uses gAddrSource — "brreg" when measure 3's
      // BRREG-first lookup supplied the value, "google_places" otherwise.)
      const incomingProv: Record<
        string,
        { sources: Array<{ source_type: string; value: string; fetched_at: string }> }
      > = {};
      if (gAddr) {
        incomingProv.address = {
          sources: [{ source_type: gAddrSource, value: gAddr, fetched_at: nowIso }],
        };
      }
      if (gPhone) {
        incomingProv.phone = {
          sources: [{ source_type: "google_places", value: gPhone, fetched_at: nowIso }],
        };
      }
      if (gWebsiteValid) {
        incomingProv.website = {
          sources: [{ source_type: "google_places", value: gWebsite, fetched_at: nowIso }],
        };
      }
      if (ohValid) {
        incomingProv.opening_hours = {
          sources: [
            {
              source_type: "google_places",
              value: JSON.stringify(ohConverted),
              fetched_at: nowIso,
            },
          ],
        };
      }

      if (Object.keys(incomingProv).length > 0) {
        let existingProv: Record<string, unknown> = {};
        if (row.field_provenance) {
          try {
            const parsed = JSON.parse(row.field_provenance);
            if (parsed && typeof parsed === "object") {
              existingProv = parsed as Record<string, unknown>;
            }
          } catch {
            /* tolerate junk */
          }
        }
        // A2A dev-request 2026-10-16-finn-tannlege-fasettsider, F1-S4f: the
        // audit entries other routes write here (`inactive`, the hjemmeside
        // cleanup's, the offentlig klinikk correction's `directory_url`) are
        // kept as stored, as in the dental PUT (keepAuditEntries).
        patch.field_provenance = mergeFieldProvenance(existingProv, incomingProv, { keepAuditEntries: true });
      }

      // ── Apply (single updateDentalAgent call) unless dry-run ─────────
      if (write && Object.keys(patch).length > 0) {
        updateDentalAgent(row.id, patch as any);
      }

      results.push({
        agentId: row.id,
        navn: row.navn,
        status: "matched",
        nameSim,
        fields_written,
        homepage_backfilled,
        place: place.displayName?.text,
      });
    }

    res.json({
      success: true,
      data: {
        processed,
        matched,
        no_match,
        homepages_backfilled,
        by_field,
        write,
        results,
        places_api_calls: enterpriseCalls + proCalls,
        enterprise_calls: enterpriseCalls,
        pro_calls: proCalls,
        places_calls: placesCallsThisRun,
        enterprise_calls_this_month_before_run: enterpriseCallsThisMonth,
        enterprise_monthly_hard_stop: ENTERPRISE_MONTHLY_HARD_STOP,
        enterprise_capped: enterpriseCapped,
      },
    });
  }
);

export default router;
