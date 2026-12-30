// ─── Dental DB Schema — Phase 6 (PR-89) ─────────────────────────────
//
// Fresh schema for /data/dental.db. NOT an ALTER on rfb's lokal.db.
// Validated locally via /tmp/dental-poc/dental.db before this PR.
//
// Tables:
//   - dental_agents              one row per clinic (organisasjon)
//   - dental_persons             one row per practitioner (HPR-linked)
//   - dental_clinic_affiliations many-to-many person × clinic (ambulant model)
//   - dental_chains              detected chain brands (Volvat, Colosseum, ...)
//   - dental_verifier_findings   per-agent verifier evidence trail
//
// AMBULANT MODEL: ~60-75% of specialists practice at multiple clinics
// (A6 deep-dive 2026-05-27). dental_clinic_affiliations encodes that
// as first-class data; available_specialties on dental_agents is the
// denormalized read-side cache (recomputed via dental-store).
//
// Per Appendix C #2: each CREATE TABLE wrapped in try/catch so a
// partial-init from an earlier boot doesn't crash a re-deploy.

import Database from "better-sqlite3";
// dental-catalog-class.ts is a pure, dependency-free module (no getDb, no
// other service import) -- safe to import here with zero require-cycle
// risk, unlike dental-store.ts (see the 5c backfill comment below for why
// THAT one must not be imported from inside schema-init).
import { DENTAL_CLINIC_CLASS_SQL } from "../services/dental-catalog-class";
// The same holds here: nothing dental-import-display.ts imports opens a DB.
import { DENTAL_SUB_UNIT_CANDIDATE_SQL, dentalSubUnitShows } from "../services/dental-import-display";

export function initDentalSchema(db: Database.Database): void {
  // dev-request 2026-08-24-tannlege-sok-case-folding-oe: SQLite's built-in
  // LIKE / LOWER() / UPPER() only case-fold ASCII (A-Z/a-z) -- confirmed
  // empirically, e.g. LOWER('Ø') returns 'Ø' unchanged, not 'ø'. That is
  // NOT specific to Ø: none of Æ/Ø/Å fold via the built-ins. The reported
  // bug ("Tromsø" -> 0 hits, "TROMSØ" -> 79) looked Ø-specific only because
  // `poststed` is stored ALL-UPPERCASE (Posten/BRREG convention, e.g.
  // "TROMSØ") while natural Norwegian queries are mixed-case: for
  // Å-cities the letter is virtually always the initial, already-capital
  // letter of the name ("Ålesund"), so it happens to already match the
  // uppercase-stored column without any folding being needed -- Å never
  // actually folded either, the mismatch just never had a chance to show.
  // Ø (and Æ) very often appear lowercase mid/end-of-word in the natural
  // spelling ("Tromsø", "Bodø", "Førde"), so the same missing fold is
  // exposed there. This is a QUERY-side comparison bug, not a stored-data
  // bug -- `poststed` being uppercase is an intentional, pre-existing
  // convention (see dental-store.ts listPoststeder) and is left alone.
  //
  // Fix: a deterministic scalar function backed by JS's Unicode-aware
  // String.prototype.toLowerCase() (which folds Æ/Ø/Å correctly, unlike
  // SQLite's ASCII-only LOWER()), used on BOTH sides of every free-text
  // LIKE comparison in dental-store.ts so the match no longer depends on
  // SQLite's internal case-fold table at all.
  db.function("nb_lower", { deterministic: true }, (value: unknown) =>
    typeof value === "string" ? value.toLowerCase() : value
  );
  // A2A dev-request 2026-12-30-dental-orgnr-fra-brreg-underenheter: the display
  // rule for clinics that got their org.nr. from a Brreg sub-unit, asked by the
  // public queries (dentalSubUnitShowsSql in dental-import-display.ts).
  db.function("dental_sub_unit_shows", (what: unknown, value: unknown, prov: unknown, ownership: unknown, site: unknown, postnummer: unknown) =>
    dentalSubUnitShows(what, value, prov, ownership, site, postnummer)
  );

  // dental_agents — one row per clinic (organisasjon)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS dental_agents (
        id TEXT PRIMARY KEY,
        org_nr TEXT UNIQUE,
        navn TEXT NOT NULL,
        vertical TEXT DEFAULT 'dental' CHECK(vertical='dental'),
        -- Core contact
        postnummer TEXT,
        poststed TEXT,
        fylke TEXT,
        adresse TEXT,
        telefon TEXT,
        mobil TEXT,
        epost TEXT,
        hjemmeside TEXT,
        -- Brreg metadata
        antall_ansatte INTEGER,
        organisasjonsform TEXT,
        registreringsdato TEXT,
        naeringskode TEXT,
        -- Dental-specifics
        treatments TEXT,
        helfo_agreement TEXT,
        languages_spoken TEXT,
        acute_vakt INTEGER,
        price_band TEXT,
        -- Chain affiliation (denormalized for fast read)
        chain_brand TEXT,
        is_chain_member INTEGER DEFAULT 0,
        chain_parent_orgnr TEXT,
        -- Specialties at this clinic (aggregated from affiliations, denormalized)
        available_specialties TEXT,
        -- Agent-system fields
        enrichment_state TEXT DEFAULT 'raw',
        verification_status TEXT DEFAULT 'pending_verify',
        last_verified_at TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        last_enriched_at TEXT
      );
    `);
  } catch (e) {
    console.log(`[dental] dental_agents init skipped: ${(e as Error).message}`);
  }

  // ── Dead-homepage parking (enrichment-metode slice 1, 2026-07-16) ─────────
  // Mirrors agent_knowledge's PR #248 columns: consecutive fetch-failure counter
  // + park stamp at 3 (30d backoff). Idempotent ALTERs — error = already present.
  const dentalParkingCols = [
    "ALTER TABLE dental_agents ADD COLUMN homepage_fetch_attempts INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE dental_agents ADD COLUMN homepage_unreachable_since TEXT",
  ];
  for (const stmt of dentalParkingCols) {
    try { db.exec(stmt); } catch { /* already present */ }
  }

  // ── Dead-extraction parking (dev-request 2026-07-12-dental-enrichment-
  // universe-growth-and-queue-hygiene, item 2a, 2026-07-17): mirrors the
  // homepage-parking columns immediately above, but for enrichment/extraction
  // failures (thin directory-listing sites, non-clinic entities that
  // repeatedly fail deep-scrape) instead of homepage-fetch failures. Same
  // semantics: 3 consecutive extraction failures park the clinic
  // (extraction_unreachable_since stamped) for 30 days; a successful
  // extraction fully resets. Idempotent ALTERs — error = already present.
  const dentalExtractionParkingCols = [
    "ALTER TABLE dental_agents ADD COLUMN extraction_attempts INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE dental_agents ADD COLUMN extraction_unreachable_since TEXT",
  ];
  for (const stmt of dentalExtractionParkingCols) {
    try { db.exec(stmt); } catch { /* already present */ }
  }

  // ── Wrong-entity parking (dev-request 2026-08-23-dental-wrong-entity-
  // streak-parking, 2026-08-24): an INDEPENDENT strike counter from
  // extraction_attempts/extraction_unreachable_since above. That mechanism
  // only tracks "fetched fine but never yielded >=3 committable fields"
  // (reason:"insufficient_yield ..."); it does NOT track the separate
  // failure mode where the enrichment sub-agent flags the fetched page as
  // describing a DIFFERENT clinic entirely (directory listing, wrong chain
  // branch, same-named-but-different clinic — reason:"wrong_entity"). Before
  // this column pair existed, a wrong_entity result just released the claim
  // with no backoff, so those records got re-claimed and re-flagged every
  // single cycle forever. Mirrors the RFB/`agent_knowledge.wrong_entity_streak`
  // twin (PR #309) at the CONCEPT level (an independent streak so the two
  // failure kinds never contaminate each other's counter), but reuses THIS
  // file's own stamp-based idiom (dentalExtractionParkingCols immediately
  // above) rather than PR #309's rotation-based one, since dental's
  // schema/idiom differs slightly from agent_knowledge's: 3 consecutive
  // wrong_entity results stamp wrong_entity_unreachable_since (30-day
  // backoff, same DENTAL_PARK_AFTER_ATTEMPTS/DENTAL_PARK_BACKOFF_MS tuning
  // constants as extraction_attempts), and any real-yield success
  // (`ok:true`) resets BOTH streaks/stamps to 0/NULL. Idempotent ALTERs —
  // error = already present.
  const dentalWrongEntityParkingCols = [
    "ALTER TABLE dental_agents ADD COLUMN wrong_entity_streak INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE dental_agents ADD COLUMN wrong_entity_unreachable_since TEXT",
  ];
  for (const stmt of dentalWrongEntityParkingCols) {
    try { db.exec(stmt); } catch { /* already present */ }
  }

  // ── Any-failure parking (dev-request 2026-09-11-dental-completion-mode-
  // filter-mangler-parkerings-eksklusjon, 2026-09-13): a FOURTH, independent
  // streak, layered on top of the three reason-specific ones above rather
  // than replacing or merging them (that "counters never interact" invariant
  // stays exactly as documented on wrong_entity_streak above). Root cause
  // (verified by reading the current code + prod data, not assumed from the
  // filed report text): `excludeParkedExtraction` in dental-claim-service.ts
  // already gates the claim pool UNCONDITIONALLY on `enrichment_state` -- it
  // was NOT missing from the completion-mode path as the filed report
  // (dental-enrichment-runs/2026-09-11.md's FUNN, repeated 10x since
  // 2026-08-31) claimed. The REAL bug: a record whose enrichment sub-agent
  // classifies its daily failure DIFFERENTLY from one cycle to the next
  // (e.g. "insufficient_yield" one day, "dead homepage" the next, "wrong_
  // entity" the day after) never accumulates 3 CONSECUTIVE strikes on any
  // ONE of the three existing counters, so none of them ever trips --
  // confirmed against prod for the report's own 4 named clinics (Hareid,
  // Åmot Tannklinikk: homepage_fetch_attempts and extraction_attempts each
  // sit at 1-2, never 3, because the two failure classes alternate). This
  // counter tracks "ANY failure, any reason" instead, so a record that keeps
  // failing for a genuinely mixed set of reasons still gets parked after 3
  // consecutive failed cycles. Idempotent ALTERs -- error = already present.
  const dentalAnyFailureParkingCols = [
    "ALTER TABLE dental_agents ADD COLUMN any_failure_streak INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE dental_agents ADD COLUMN any_failure_unreachable_since TEXT",
  ];
  for (const stmt of dentalAnyFailureParkingCols) {
    try { db.exec(stmt); } catch { /* already present */ }
  }

  // ── Stage V helfo_agreement auto-correction (dev-request 2026-07-12-dental-
  // enrichment-universe-growth-and-queue-hygiene, item 4 / slice 4a, 2026-07-20):
  // Stage V re-fetches a sample of clinics each cycle and checks the site's
  // helfo-signal against the DB value; today it can only flag ("drift" →
  // needs_review), never correct. This column stores a PENDING contradicting
  // observation per field — keyed by field name (JSON map) so a future item-4b
  // slice can reuse the same column for treatments/opening_hours without a new
  // migration — until the SAME value is seen twice in a row, at which point
  // recordStageVFieldObservation() (dental-store.ts) auto-corrects and clears
  // the pending entry. This slice only ever reads/writes the "helfo_agreement"
  // key. Nullable JSON map: {"<field>": {"value": "<str>", "observed_at":
  // "<ISO>"}}. Idempotent ALTER — error = already present.
  try {
    db.exec("ALTER TABLE dental_agents ADD COLUMN stage_v_pending_correction TEXT");
  } catch { /* already present */ }

  // dental_persons — one row per practitioner (HPR-linked when known)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS dental_persons (
        id TEXT PRIMARY KEY,
        navn TEXT NOT NULL,
        hpr_nr TEXT UNIQUE,
        primary_specialty TEXT,
        all_specialties TEXT,
        own_orgnr TEXT,
        fylke_residence TEXT,
        is_active INTEGER DEFAULT 1,
        source TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );
    `);
  } catch (e) {
    console.log(`[dental] dental_persons init skipped: ${(e as Error).message}`);
  }

  // dental_clinic_affiliations — many-to-many person × clinic.
  // UNIQUE(person_id, clinic_agent_id, specialty_used_here) so the
  // same person can be linked to the same clinic for different
  // specialties (rare but valid: a dentist who is both an ordinary
  // tannlege and an endodontist at the same place).
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS dental_clinic_affiliations (
        id TEXT PRIMARY KEY,
        person_id TEXT NOT NULL,
        clinic_agent_id TEXT NOT NULL,
        affiliation_type TEXT,
        role TEXT,
        specialty_used_here TEXT,
        schedule_pattern TEXT,
        is_active INTEGER DEFAULT 1,
        source TEXT,
        evidence_url TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (person_id) REFERENCES dental_persons(id),
        FOREIGN KEY (clinic_agent_id) REFERENCES dental_agents(id),
        UNIQUE(person_id, clinic_agent_id, specialty_used_here)
      );
    `);
  } catch (e) {
    console.log(`[dental] dental_clinic_affiliations init skipped: ${(e as Error).message}`);
  }

  // dental_chains — 24 detected chains per A6 deep-dive
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS dental_chains (
        id TEXT PRIMARY KEY,
        chain_brand TEXT UNIQUE NOT NULL,
        parent_orgnr TEXT,
        website TEXT,
        num_locations_advertised INTEGER,
        tier TEXT,
        confidence TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );
    `);
  } catch (e) {
    console.log(`[dental] dental_chains init skipped: ${(e as Error).message}`);
  }

  // dental_verifier_findings — verifier-SKILL evidence trail
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS dental_verifier_findings (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        check_type TEXT NOT NULL,
        status TEXT NOT NULL,
        evidence TEXT,
        notes TEXT,
        checked_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (agent_id) REFERENCES dental_agents(id)
      );
    `);
  } catch (e) {
    console.log(`[dental] dental_verifier_findings init skipped: ${(e as Error).message}`);
  }

  // dental_exclusions (PR-90): anti-rediscovery list. When Brreg
  // discovery re-runs, this table tells us which org_nrs / URLs we
  // have already determined are NOT valid dental clinics — so we
  // don't re-insert them (suppliers, dead domains, booking portals
  // misclassified under NACE 86.230, etc).
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS dental_exclusions (
        id TEXT PRIMARY KEY,
        org_nr TEXT,
        hjemmeside_url TEXT,
        navn_pattern TEXT,
        reason TEXT NOT NULL,
        evidence TEXT,
        notes TEXT,
        excluded_at TEXT DEFAULT (datetime('now')),
        excluded_by TEXT NOT NULL,
        reactivate_after TEXT,
        is_permanent INTEGER DEFAULT 0
      );
    `);
  } catch (e) {
    console.log(`[dental] dental_exclusions init skipped: ${(e as Error).message}`);
  }

  // dev-request 2026-07-03-places-api-cost-reduction, measure 2: shared-shape
  // call-usage log (same schema as the rfb copy in src/database/init.ts —
  // physically separate DB files, aggregated at read-time). Observability
  // only.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS places_api_call_log (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        vertical   TEXT NOT NULL,
        endpoint   TEXT NOT NULL,
        sku        TEXT NOT NULL,
        called_at  TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  } catch (e) {
    console.log(`[dental] places_api_call_log init skipped: ${(e as Error).message}`);
  }

  // Indexes — wrapped in try/catch so re-deploy is safe
  const indexes = [
    "CREATE INDEX IF NOT EXISTS idx_dental_org_nr ON dental_agents(org_nr)",
    "CREATE INDEX IF NOT EXISTS idx_dental_fylke ON dental_agents(fylke)",
    // dev-request 2026-09-26-dental-forside-og-sted-synkron-3s: supports the
    // two GROUP BY poststed[, fylke] queries in listPoststeder() (homepage +
    // /sted/:slug, via getCachedPoststeder()). No poststed index existed
    // before this; the old correlated-subquery version of that function
    // scanned the whole table once per distinct poststed regardless.
    "CREATE INDEX IF NOT EXISTS idx_dental_poststed ON dental_agents(poststed)",
    "CREATE INDEX IF NOT EXISTS idx_dental_chain ON dental_agents(chain_brand)",
    "CREATE INDEX IF NOT EXISTS idx_dental_verification ON dental_agents(verification_status)",
    "CREATE INDEX IF NOT EXISTS idx_aff_person ON dental_clinic_affiliations(person_id)",
    "CREATE INDEX IF NOT EXISTS idx_aff_clinic ON dental_clinic_affiliations(clinic_agent_id)",
    "CREATE INDEX IF NOT EXISTS idx_persons_hpr ON dental_persons(hpr_nr)",
    "CREATE INDEX IF NOT EXISTS idx_excl_orgnr ON dental_exclusions(org_nr)",
    "CREATE INDEX IF NOT EXISTS idx_excl_url ON dental_exclusions(hjemmeside_url)",
    "CREATE INDEX IF NOT EXISTS idx_excl_reason ON dental_exclusions(reason)",
    "CREATE INDEX IF NOT EXISTS idx_places_api_call_log_called_at ON places_api_call_log(called_at)",
    // dev-request 2026-09-02-dental-permanent-triage-needs-review-drain (3c-1):
    // the dental-triage picker looks up a row's recent triage findings.
    "CREATE INDEX IF NOT EXISTS idx_dvf_agent_check ON dental_verifier_findings(agent_id, check_type)",
  ];
  for (const stmt of indexes) {
    try {
      db.exec(stmt);
    } catch (e) {
      console.log(`[dental] index init skipped: ${(e as Error).message}`);
    }
  }

  // ─── PR-100: additive schema extension for enrichment pipeline v1.3 ───
  // Adds 16 columns to dental_agents (6 geocoding + 10 deep-scrape).
  // Idempotent: PRAGMA table_info() gate ensures running twice is a no-op.
  // ALL columns are nullable TEXT/REAL — no backfill required, no breaking
  // change to existing reads. JSON columns are stored as TEXT.
  try {
    const existingColumns = new Set(
      (db.prepare('PRAGMA table_info(dental_agents)').all() as Array<{ name: string }>)
        .map((r) => r.name)
    );
    const newColumns: Array<[string, string]> = [
      // Geocoding (6)
      ['lat', 'REAL'],
      ['lng', 'REAL'],
      ['geocode_source', 'TEXT'],
      ['geocode_confidence', 'TEXT'],
      ['opening_hours', 'TEXT'],
      ['field_provenance', 'TEXT'],
      // Deep-scrape (10)
      ['om_oss', 'TEXT'],
      ['specialists', 'TEXT'],
      ['treatment_tech', 'TEXT'],
      ['equipment_brands', 'TEXT'],
      ['patient_focus', 'TEXT'],
      ['accessibility', 'TEXT'],
      ['payment_options', 'TEXT'],
      ['online_booking_url', 'TEXT'],
      ['social_media', 'TEXT'],
      ['treatments_subtypes', 'TEXT'],
    ];
    for (const [name, type] of newColumns) {
      if (!existingColumns.has(name)) {
        db.exec(`ALTER TABLE dental_agents ADD COLUMN ${name} ${type}`);
      }
    }
  } catch (e) {
    console.log(`[dental] PR-100 column extension skipped: ${(e as Error).message}`);
  }

  // ─── PR-104 (2026-06-03): Multi-worker record-claim infrastructure ───
  //   - worker_id: which scheduled-task / process has claimed this record.
  //   - claimed_at: Unix epoch ms when claim was made. Auto-released after
  //     CLAIM_TIMEOUT_MS (30 min) so a crashed worker doesn't lock records
  //     forever.
  const pr104Cols = [
    { name: "worker_id", sql: "ALTER TABLE dental_agents ADD COLUMN worker_id TEXT" },
    { name: "claimed_at", sql: "ALTER TABLE dental_agents ADD COLUMN claimed_at INTEGER" },
  ];
  for (const { name, sql } of pr104Cols) {
    try {
      db.exec(sql);
      console.log(`[init-dental] added column ${name}`);
    } catch (err: any) {
      if (!String(err.message ?? err).includes("duplicate column name")) throw err;
    }
  }

  // Index for claim queries — speeds up SELECT WHERE worker_id IS NULL AND ...
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_dental_claim ON dental_agents (worker_id, claimed_at)");
  } catch (err) {
    console.warn("[init-dental] PR-104 index creation warning:", err);
  }

  // ─── PR-130 (2026-06-27): Google Places rating + price-band provenance ──────
  //   Additive only — all new columns nullable, no backfill required.
  //   - rating REAL               Google Places rating (0.0–5.0, one decimal)
  //   - rating_count INTEGER       Google Places user_ratings_total
  //   - rating_source TEXT         provenance: 'google_places|YYYY-MM-DD'
  //   - price_band TEXT CHECK(...)  enum guard: rimelig | standard | premium | ukjent
  //                                NB: price_band (no CHECK) already exists from PR-89.
  //                                We leave the old column intact for backward-compat;
  //                                new writes target price_band (we add the CHECK via a
  //                                new column price_band_check that the store prefers).
  //                                Simplest migration: treat old price_band as-is, add
  //                                rating_count / rating / rating_source / price_band_source.
  //   - price_band_source TEXT     provenance: source + date price_band was set
  const pr130Cols: Array<{ name: string; sql: string }> = [
    { name: "rating",            sql: "ALTER TABLE dental_agents ADD COLUMN rating REAL" },
    { name: "rating_count",      sql: "ALTER TABLE dental_agents ADD COLUMN rating_count INTEGER" },
    { name: "rating_source",     sql: "ALTER TABLE dental_agents ADD COLUMN rating_source TEXT" },
    { name: "price_band_source", sql: "ALTER TABLE dental_agents ADD COLUMN price_band_source TEXT" },
  ];
  for (const { name, sql } of pr130Cols) {
    try {
      db.exec(sql);
      console.log(`[init-dental] PR-130 added column ${name}`);
    } catch (err: any) {
      if (!String(err.message ?? err).includes("duplicate column name")) throw err;
    }
  }

  // Index on rating — enables future "top-rated clinics" sort without full scan
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_dental_rating ON dental_agents (rating)");
  } catch (err) {
    console.warn("[init-dental] PR-130 rating index warning:", err);
  }

  // ─── dev-request 2026-07-03-places-api-cost-reduction, measure 1 ──────────
  //   Phase-2G no-retry marker — stops the same never-matching records from
  //   being re-sent to Google Places every cycle (was ~600+ wasted calls/mo).
  //   - places_attempted_at TEXT   ISO timestamp of the last real Places
  //                                lookup for this row (matched OR
  //                                no-confident-match; NEVER set on a
  //                                transport error — see safety note in the
  //                                dev-request, a transient 429/5xx/timeout
  //                                must not permanently starve a record).
  //   - places_match_status TEXT   'matched' | 'no_match' — informational.
  const placesAttemptCols: Array<{ name: string; sql: string }> = [
    { name: "places_attempted_at", sql: "ALTER TABLE dental_agents ADD COLUMN places_attempted_at TEXT" },
    { name: "places_match_status", sql: "ALTER TABLE dental_agents ADD COLUMN places_match_status TEXT" },
  ];
  for (const { name, sql } of placesAttemptCols) {
    try {
      db.exec(sql);
      console.log(`[init-dental] added column ${name}`);
    } catch (err: any) {
      if (!String(err.message ?? err).includes("duplicate column name")) throw err;
    }
  }
  try {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_dental_places_attempted ON dental_agents (places_attempted_at)"
    );
  } catch (err) {
    console.warn("[init-dental] places_attempted_at index warning:", err);
  }

  // ─── dev-request 2026-07-18-dental-hjemmeside-directory-portal-cleanup ────
  //   Additive-only: dental_agents.hjemmeside is meant to be a clinic's OWN
  //   homepage, but a lot of rows actually carry a directory-listing site, a
  //   booking portal, or an industry-association URL instead (legelisten.no,
  //   tannlegerinorge.no, ...), which pollutes downstream enrichment. Rather
  //   than deleting those bad values, POST /admin/dental/hjemmeside-cleanup-
  //   sweep (src/routes/admin-dental-hjemmeside-cleanup.ts) moves them here
  //   and clears hjemmeside — reversible, and directory_url IS NULL doubles
  //   as the "not yet cleaned" marker for that sweep's candidate query.
  //   Idempotent ALTER — error = already present.
  try {
    db.exec("ALTER TABLE dental_agents ADD COLUMN directory_url TEXT");
  } catch { /* already present */ }

  // ─── dev-request 2026-07-16-dental-hjemmeside-url-vask, item 2 (nedlagt-
  //   flagging, 2026-07-23): permanent inactive/closed-clinic flag. There is
  //   no live fylkeskommune "-stengt" page scraper (separate future
  //   follow-up) -- the confirmed-closed list is gathered manually via
  //   research and applied via POST /admin/dental/mark-inactive
  //   (src/routes/admin-dental-mark-inactive.ts) by explicit id, not a
  //   sweep. A flagged clinic is hidden from every public search/stats path
  //   (src/services/dental-store.ts) and from the enrichment claim-batch
  //   pool (src/services/dental-claim-service.ts) -- unconditionally, same
  //   as the existing verification_status='rejected' exclusion, since a
  //   permanently-closed clinic should never be enriched again. Idempotent
  //   ALTERs -- error = already present.
  const dentalInactiveCols = [
    "ALTER TABLE dental_agents ADD COLUMN is_inactive INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE dental_agents ADD COLUMN inactive_reason TEXT",
    "ALTER TABLE dental_agents ADD COLUMN inactive_since TEXT",
  ];
  for (const stmt of dentalInactiveCols) {
    try { db.exec(stmt); } catch { /* already present */ }
  }

  // ─── dev-request 2026-09-02-dental-catalog-class-triage (steg 1 of the
  //   2026-09-02 dental pipeline review): additive catalog_class column so
  //   the claim pool, Places auto-select and (later) the public listing can
  //   tell a patient-facing clinic from the Brreg-sweep residue (sole
  //   proprietors under their own name, dental labs, holding vehicles,
  //   county-directory rows). Written only by POST /admin/dental/catalog-
  //   class-backfill (src/routes/admin-dental-catalog-class.ts) from the pure
  //   classifier in src/services/dental-catalog-class.ts. NULL = never
  //   classified = treated as a clinic everywhere (classification is additive
  //   and only ever REMOVES rows that positively matched a non-clinic rule).
  //   catalog_class_source records the rule id ("rules_v1:<rule>") or a later
  //   reviewer ("sonnet"/"manual"). Idempotent ALTERs -- error = already present.
  const dentalCatalogClassCols = [
    "ALTER TABLE dental_agents ADD COLUMN catalog_class TEXT",
    "ALTER TABLE dental_agents ADD COLUMN catalog_class_source TEXT",
    "ALTER TABLE dental_agents ADD COLUMN catalog_class_at TEXT",
  ];
  for (const stmt of dentalCatalogClassCols) {
    try { db.exec(stmt); } catch { /* already present */ }
  }
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_dental_catalog_class ON dental_agents (catalog_class)");
  } catch (err) {
    console.warn("[init-dental] catalog_class index warning:", err);
  }

  // ─── dev-request 2026-09-02-dental-hjemmeside-hygiene-og-brreg-gjenfinning
  //   (steg 2): no-retry marker for POST /admin/dental/brreg-address-sweep
  //   (src/routes/admin-dental-brreg-address-sweep.ts), mirroring
  //   places_attempted_at -- a row Brreg had no usable street line for is not
  //   re-asked every cycle. Idempotent ALTER.
  try {
    db.exec("ALTER TABLE dental_agents ADD COLUMN brreg_address_attempted_at TEXT");
  } catch { /* already present */ }

  // ─── dev-request 2026-09-02-dental-hjemmeside-hygiene-og-brreg-gjenfinning
  //   (slice 2d): no-retry marker for POST /admin/dental/offentlig-klinikk-
  //   hjemmeside-korrigering (src/routes/admin-dental-offentlig-klinikk-
  //   hjemmeside-korrigering.ts) — the ONE-TIME correction pass for the
  //   ~186-row cohort classified catalog_class='offentlig_klinikk' whose
  //   hjemmeside was actually enriched from a fylkeskommune/kommune
  //   directory page (isPublicDentalServiceHost(), dental-catalog-class.ts)
  //   instead of the clinic's own site. Stamped whether or not a genuine
  //   replacement site was found for the row — a row this one-off pass
  //   already tried and found nothing for must not be re-fetched (free
  //   Brreg lookup + a page fetch, sometimes a Brave search call) on every
  //   single call. Unlike brreg_address_attempted_at just above (a 90-day
  //   cooldown for a RECURRING cadence step), this marker has no cooldown /
  //   TTL at all: this is a one-off backfill over a fixed, already-known
  //   cohort, not a step that re-runs against fresh data every cycle, so
  //   there is nothing to gain from ever re-trying a row this pass already
  //   visited — a human can always re-open a specific row by clearing this
  //   column by hand if a later Brreg registration makes a retry worthwhile.
  //   Idempotent ALTER — error = already present.
  try {
    db.exec("ALTER TABLE dental_agents ADD COLUMN offentlig_klinikk_korrigering_attempted_at TEXT");
  } catch { /* already present */ }

  // ─── dev-request 2026-09-02-dental-verifier-website-ownership ────────────
  //   Dental had NO automated verifier: verification_status='verified' (92
  //   of 6975 rows then) was set without any rule, mostly by the enrichment
  //   routine through PUT rather than by hand as this comment first said
  //   (F2-S8 of A2A dev-request 2026-10-16-finn-tannlege-tillit-kilder-
  //   metode-ikon; the public pages now show the badge only when the
  //   verifier's rule passes on the stored fields). This adds the columns
  //   src/services/dental-verifier.ts needs. The dev-request
  //   that filed this claimed website_ownership/website_ownership_checked_at/
  //   brreg_status/brreg_checked_at/last_verified_at already existed on
  //   dental_agents — verified directly against this file before writing a
  //   line of migration code: only `verification_status` and
  //   `last_verified_at` (Phase 6 base schema, top of this file) actually do.
  //   The other four do not exist and are added here, plus three more the
  //   verifier also needs that the dev-request didn't mention at all
  //   (specialists_verified, verifier_review_reason, website_ownership_streak).
  //
  //   - website_ownership TEXT: 'verified' | 'unverified' | 'n/a' | NULL
  //     (never checked). 'verified' = the fetched hjemmeside mentions this
  //     clinic's own org_nr, or its normalized name + poststed/postnummer.
  //     'unverified' = the page was fetched but didn't mention this clinic
  //     (or the fetch failed in a non-transient way — a dead/wrong URL IS a
  //     statement about the stored value, same precedent
  //     gardssalg-website-verification.ts already established for its own
  //     "unverified" bucket). 'n/a' = hjemmeside is blank — nothing to check,
  //     never fetched, never counts as a strike either way.
  //   - website_ownership_checked_at TEXT: ISO timestamp of the last
  //     REAL fetch attempt (never stamped on a cache-skip or a transient
  //     failure) -- backs the 7-day don't-refetch-a-resolved-homepage TTL.
  //   - website_ownership_streak INTEGER: consecutive 'unverified' results.
  //     Deliberately a NEW, independent counter from the existing
  //     wrong_entity_streak pair added just above by dev-request 2026-08-23-
  //     dental-wrong-entity-streak-parking -- that counter is written ONLY
  //     by recordDentalExtractionResult(), driven by the enrichment SKILL's
  //     own sub-agent judging a DEEP-SCRAPE result as describing a different
  //     clinic. This verifier's website-ownership check is a completely
  //     separate call path (a live homepage refetch + substring match, no
  //     LLM sub-agent involved) checking a related but distinct question.
  //     Writing to the SAME wrong_entity_streak column from a second,
  //     independent caller would be exactly the cross-contamination that
  //     column's own doc comment (this file, ~line 124) and its dedicated
  //     test suite (dental-wrong-entity-streak.test.ts) says the two-way
  //     split exists to prevent -- a third, unrelated source incrementing
  //     that same counter defeats the point of it being "independent" at
  //     all. So: a new, third, equally-independent counter, mirroring the
  //     same stamp-based idiom (3 strikes -> needs_review, any 'verified'
  //     result resets to 0, per the RFB agent_knowledge.wrong_entity_streak
  //     precedent's own "any success resets the strike counter" semantics).
  //   - brreg_status TEXT: 'active' | 'dissolved' | 'bankrupt' |
  //     'orgnr_not_found_or_unreachable' | NULL (no org_nr / never checked).
  //     The last bucket is deliberately NOT split into "not found" vs.
  //     "network error" -- verifyOrgNumber() (services/brreg-client.ts)
  //     itself cannot tell those apart (its own doc comment: "Never throws:
  //     any network/parse error or 404 resolves to the safe default
  //     result"), and this exact ambiguity already has an established name
  //     elsewhere in this codebase (routes/opplevelser.ts's own
  //     "orgnr_not_found_or_unreachable" comment) -- reused verbatim here
  //     rather than inventing a second name for the same gap. Only a
  //     genuine 200-response 'dissolved'/'bankrupt' outcome ever sets
  //     is_inactive/downgrades a clinic -- this ambiguous bucket alone never
  //     does (same fail-closed-but-not-punitive precedent as fetch-page.ts's
  //     'transient' persistence class).
  //   - brreg_checked_at TEXT: ISO timestamp of the last verifyOrgNumber()
  //     call for this clinic.
  //   - specialists_verified INTEGER: 1 when listSpecialistsForClinic() (this
  //     clinic's dental_clinic_affiliations, already INNER JOINed against
  //     dental_persons -- the HPR-linked table) returns at least one active
  //     row. Informational; never gates the verified/downgrade rules.
  //   - verifier_review_reason TEXT: short machine-readable reason the
  //     verifier itself set verification_status='needs_review' (e.g.
  //     'brreg_dissolved', 'brreg_bankrupt', 'brreg_nace_mismatch',
  //     'website_ownership_streak') -- distinct from any future generic
  //     "review_reason" concept, and from RFB agent_knowledge's own
  //     verification_review_reason column (a different table, different
  //     vertical, never shared per this codebase's vertical-isolation
  //     convention).
  //   All nullable/zero-defaulted, purely additive. Idempotent ALTERs --
  //   error = already present.
  const dentalVerifierCols = [
    "ALTER TABLE dental_agents ADD COLUMN website_ownership TEXT",
    "ALTER TABLE dental_agents ADD COLUMN website_ownership_checked_at TEXT",
    "ALTER TABLE dental_agents ADD COLUMN website_ownership_streak INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE dental_agents ADD COLUMN brreg_status TEXT",
    "ALTER TABLE dental_agents ADD COLUMN brreg_checked_at TEXT",
    "ALTER TABLE dental_agents ADD COLUMN specialists_verified INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE dental_agents ADD COLUMN verifier_review_reason TEXT",
  ];
  for (const stmt of dentalVerifierCols) {
    try { db.exec(stmt); } catch { /* already present */ }
  }
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_dental_last_verified_at ON dental_agents (last_verified_at)");
  } catch (err) {
    console.warn("[init-dental] last_verified_at index warning:", err);
  }

  // A2A dev-request 2026-12-30-dental-orgnr-fra-brreg-underenheter: every
  // public query asks which clinics got their org.nr. from a Brreg sub-unit;
  // without this it would read the whole field_provenance column to know.
  try {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_dental_sub_unit ON dental_agents (id) WHERE ${DENTAL_SUB_UNIT_CANDIDATE_SQL}`);
  } catch (err) {
    console.warn("[init-dental] sub-unit index warning:", err);
  }

  // ─── dev-request 2026-09-02-dental-profilkvalitet-finn-tannlege (5c) ────
  //   One-time backfill: is_chain_member defaulted to 0 on every row even
  //   when chain_brand already held a real brand name (chain detection
  //   populates chain_brand but nothing ever flipped this column). Wired in
  //   here — not a manual admin endpoint — so it runs automatically on
  //   every deploy, same as the catalog_class columns/index above. The
  //   extra `is_chain_member != 1` guard makes every run AFTER the first a
  //   true no-op (nothing left to touch), and it never resets a row back to
  //   0 -- ongoing sync for chain_brand becoming empty again is handled by
  //   updateDentalAgent() (dental-store.ts) on the write path, going
  //   forward, per this same dev-request.
  try {
    db.exec(
      "UPDATE dental_agents SET is_chain_member = 1 " +
        "WHERE chain_brand IS NOT NULL AND chain_brand <> '' " +
        "AND (is_chain_member IS NULL OR is_chain_member != 1)"
    );
  } catch (err) {
    console.warn("[init-dental] is_chain_member backfill warning:", err);
  }

  // ─── dev-request 2026-09-02-dental-profilkvalitet-finn-tannlege (5c) ────
  //   One-time bulk backfill: available_specialties was empty on every row
  //   despite dental_clinic_affiliations already holding the data to
  //   compute it -- recomputeAvailableSpecialties() (dental-store.ts) was
  //   only ever wired to run INCREMENTALLY, from createAffiliation(), so
  //   every affiliation that existed before that wiring (the bulk
  //   ambulant-model import) never got its clinic's available_specialties
  //   populated. Re-derive it here for every clinic-class row
  //   (DENTAL_CLINIC_CLASS_SQL — same "is this a clinic" gate the claim pool
  //   and Places auto-select already use) that has at least one active
  //   affiliation with a specialty on it.
  //
  //   Deliberately NOT calling dental-store.ts's recomputeAvailableSpecialties()
  //   itself: that function calls getDb("dental") internally, and this code
  //   runs from INSIDE that very getDb("dental") call (initDentalSchema is
  //   invoked by db-factory.ts before the handle is cached in its `handles`
  //   map) — a reentrant getDb("dental") at that point would not find a
  //   cached handle yet and would open a second connection and recurse into
  //   initDentalSchema again. So this duplicates that function's SQL
  //   directly against the `db` handle already in hand, producing the exact
  //   same JSON shape (DISTINCT specialty_used_here, sorted, JSON.stringify)
  //   so the two are provably equivalent.
  //
  //   Idempotent via the `available_specialties IS NULL OR = ''` guard: only
  //   ever fills an EMPTY value, so a subsequent boot is a cheap no-op and
  //   this never clobbers a value the incremental path (or a later manual
  //   correction) already computed. It also never stamps updated_at, so it
  //   stays invisible to "last touched" queries — this is a read-side cache
  //   fill from data that already existed, not a content change.
  try {
    const clinicIdsWithSpecialtyAffiliations = db.prepare(`
      SELECT DISTINCT a.clinic_agent_id AS id
      FROM dental_clinic_affiliations a
      JOIN dental_agents da ON da.id = a.clinic_agent_id
      WHERE a.is_active = 1
        AND a.specialty_used_here IS NOT NULL AND a.specialty_used_here <> ''
        AND ${DENTAL_CLINIC_CLASS_SQL}
        AND (da.available_specialties IS NULL OR da.available_specialties = '')
    `).all() as Array<{ id: string }>;

    const selectSpecialtiesForClinic = db.prepare(`
      SELECT DISTINCT specialty_used_here
      FROM dental_clinic_affiliations
      WHERE clinic_agent_id = ? AND is_active = 1
        AND specialty_used_here IS NOT NULL AND specialty_used_here <> ''
    `);
    const fillAvailableSpecialties = db.prepare(
      "UPDATE dental_agents SET available_specialties = ? " +
        "WHERE id = ? AND (available_specialties IS NULL OR available_specialties = '')"
    );

    for (const { id } of clinicIdsWithSpecialtyAffiliations) {
      const rows = selectSpecialtiesForClinic.all(id) as Array<{ specialty_used_here: string }>;
      const specialties = rows.map((r) => r.specialty_used_here).sort();
      if (specialties.length > 0) {
        fillAvailableSpecialties.run(JSON.stringify(specialties), id);
      }
    }
  } catch (err) {
    console.warn("[init-dental] available_specialties bulk backfill warning:", err);
  }

  // ─── dev-request 2026-09-02-dental-permanent-triage-needs-review-drain
  //   (Skive 3b, 2026-09-09): repeat-park → needs_review triage columns.
  //   Each of dental_agents' three independent "3 strikes → park for 30
  //   days" counters (homepage_unreachable_since, extraction_unreachable_
  //   since, wrong_entity_unreachable_since — see dental-store.ts) treats a
  //   FIRST-EVER park and a REPEAT park (parking lapsed after 30 days and
  //   the row hit 3 strikes again) identically today. Behind
  //   DENTAL_REPEAT_PARK_TO_REVIEW=true, a REPEAT park additionally routes
  //   the row to verification_status='needs_review' so a permanently-dead
  //   record eventually drains into human triage instead of being re-parked
  //   forever. `review_reason` records which repeat-park branch fired
  //   ('dead_homepage_repeat' | 'insufficient_yield_repeat' |
  //   'wrong_entity_repeat'); `review_since` is the same stamp timestamp as
  //   the re-parked `_unreachable_since` column, for provenance/sort.
  //
  //   NOT `verifier_review_reason`: that column (dentalVerifierCols block
  //   above) is a distinct, already-shipped mechanism owned by
  //   src/services/dental-verifier.ts's automated re-verification sweep —
  //   this is the separate "review_reason" concept that column's own doc
  //   comment explicitly reserved for later. The two are never read or
  //   written by each other's code path.
  //
  //   Nullable TEXT, purely additive. Idempotent ALTERs -- error = already
  //   present.
  const dentalRepeatParkReviewCols = [
    "ALTER TABLE dental_agents ADD COLUMN review_reason TEXT",
    "ALTER TABLE dental_agents ADD COLUMN review_since TEXT",
  ];
  for (const stmt of dentalRepeatParkReviewCols) {
    try { db.exec(stmt); } catch { /* already present */ }
  }

  // ─── dev-request 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting,
  // S-D3a («Kontaktskjema som valg per profil», finn-tannlege.com) ──────────
  // contact_form_only: 1 = the clinic asked that its e-mail is not shown;
  // with CONTACT_FORM_DENTAL on, the clinic page shows a contact form instead
  // and the public REST/A2A/MCP answers leave the e-mail out
  // (services/dental-contact-form-only.ts). DEFAULT 0, so every existing row
  // is a no-op; hydrateAgent does not read it, so no answer carries it. Only
  // writer: POST /admin/dental/agents/:id/contact-form-only. Read only while
  // the switch is on. Rollback: switch off (the column is additive).
  try {
    db.exec("ALTER TABLE dental_agents ADD COLUMN contact_form_only INTEGER NOT NULL DEFAULT 0");
  } catch { /* already present */ }

  // ─── A2A dev-request 2026-12-28-cs-endringsvei-mangler-for-dental ────────
  // owner_corrected_fields: JSON map of the columns customer service has
  // corrected on the clinic's own word, which the automatic writers leave
  // alone (services/dental-owner-lock.ts). NULL (every existing row) = no
  // lock, so a no-op. Only writer: services/dental-owner-correction.ts.
  // hydrateAgent does not read it, so no answer carries it.
  try {
    db.exec("ALTER TABLE dental_agents ADD COLUMN owner_corrected_fields TEXT");
  } catch { /* already present */ }

  // dev-request 2026-09-02-dental-permanent-triage-needs-review-drain, slice
  // 3c-2: once-per-file ledger + per-path failure counter for the dental-
  // triage judgement file queue (services/dental-triage-judgement-job.ts on
  // the shared proposal file queue). Same shape as the experiences queue
  // tables in init-experiences.ts; here because the job's rows and these
  // ledgers share the dental DB. Additive, idempotent.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS dental_triage_judgement_files (
        path TEXT PRIMARY KEY,
        sha TEXT NOT NULL,
        processed_at TEXT NOT NULL,
        result_json TEXT
      )
    `);
  } catch (e) {
    console.log(`[dental] dental_triage_judgement_files init skipped: ${(e as Error).message}`);
  }
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS dental_triage_judgement_failures (
        path TEXT PRIMARY KEY,
        fail_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        last_failed_at TEXT
      )
    `);
  } catch (e) {
    console.log(`[dental] dental_triage_judgement_failures init skipped: ${(e as Error).message}`);
  }

  console.log("[dental] schema initialized");
}
