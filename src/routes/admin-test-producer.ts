// ─── Admin: POST /admin/test-producer ────────────────────────────────────
//
// dev-request 2026-10-01-rfb-skjult-testprodusent-for-ordreflyt (Design 3–5).
// One hidden RFB test producer so Daniel can place REAL test orders through
// the full strict gate (cross-check + owner claim + opt-in + recipient)
// without SQL on the Fly volume and without the row being publicly visible.
// Same idea as opplevagent's POST /admin/gardssalg/test-provider, for `agents`.
//
// The trust gates are NOT touched: isProducerEligible(), isEligibleForRealOrder()
// (services/cart-service.ts) and resolveOrderNotificationRecipient()
// (services/order-notify-service.ts) stay byte-identical (pinned by a test).
// The fixture passes them because its DATA is set here, never because a gate
// exempts it.
//
// Body: { apply?: true, mode?: "arm" | "retire", email?: string, agent_id?: string, owner_email?: string }
//   * dry-run by DEFAULT — `apply` must be an explicit truthy form (same parse
//     as POST /admin/agents/deactivate). Dry-run returns the plan + per-field
//     changes and writes nothing.
//   * mode "arm" (default) — requires `email` (the order-notification
//     destination, i.e. Daniel's own inbox). Sets on the fixture row:
//     catalog_hidden=1, is_active=1, is_verified=1, order_notifications_opt_in=1,
//     order_notification_email=<email>; agent_knowledge.verification_status=
//     'verified', verified_second_line=0; and the product «Testpoteter (kun
//     test)» (availability_source 'admin_producer_confirmed' since skive 4, so
//     the fixture stays orderable for the rehearsal) in_stock with a fresh availability timestamp (re-armed on every
//     call). is_verified=1 is written for the same reason as the cross-check
//     status: isEligibleForRealOrder() requires an owner-confirmed profile, and
//     a newly created fixture has no owner claim of its own (the legacy row
//     already carries Daniel's, so there it is a no-op).
//   * `owner_email` (optional, ONLY with mode "arm"; with "retire" → 400; same
//     shape check as `email`) — dev-request 2026-10-22-rfb-mine-valg-eierbrytere,
//     slice S2d-1 (AC21): also sets the fixture's OWNER LOGIN, so a magic link
//     to that address opens «Mine valg» (/eier/<id>/valg) for the fixture:
//     agent_knowledge.email=<owner_email> (the address POST
//     /api/agents/:id/request-magic-link matches) and claimed_at=COALESCE(
//     claimed_at, now) (verified ownership by customerRuleSql, so
//     isVerifiedOwner is true; an existing claimed_at is never overwritten).
//     Planned/audited as the fields `agent_knowledge.email` and `claimed_at`,
//     pinned to the fixture like every other write. The apply response then
//     carries `owner_login` { email, verified_owner, allowlisted, valg_path,
//     magic_link_request }. This endpoint sends NO e-mail — the owner asks for
//     the link through the normal owner flow. The page also needs
//     OWNER_FEATURES_ALLOWED_SUBJECTS=rfb:<id> (an env change, not done here).
//     Without `owner_email` the behaviour and response are unchanged.
//   * mode "webshop_product" (A2A dev-request 2026-11-21-rfb-kjop-i-nettbutikken-
//     for-produsenter-med-egen-butikk, AK5) — needs NO e-mail and touches only
//     an EXISTING fixture (none → 409 no_test_fixture: arm one first). Upserts
//     the product «Testvare med nettbutikklenke (kun test)» as an owner-approved
//     import row (source 'owner_import', owner_confirmed_at, fetched_at, 49 kr,
//     in_stock) whose source_url is a page on the fixture's OWN website, so the
//     row passes the link rule (services/webshop-link.ts) and the owner can
//     switch «Send kunden til nettbutikken min» on. Optional `website` (an
//     http(s) address) first sets agent_knowledge.website on the fixture; without
//     it the stored website is used (none → 409 no_website). The link rule itself
//     is NOT touched: the write is checked with webshopProductLink() inside the
//     transaction and rolled back if the row does not pass. `email` and
//     `owner_email` are not read (owner_email → 400, as for retire). The response
//     carries `webshop` { product_id, source_url, website, has_webshop_links }.
//     Mode "retire" leaves this product as it is (the fixture is inactive then).
//   * mode "retire" — is_active=0 and the product out_of_stock. A later "arm"
//     re-arms it (idempotent both ways). Retire leaves the owner login as is.
//
// Which row (never more than ONE):
//   1. `agent_id` given → that row, which MUST already be a fixture
//      (origin='test_fixture' AND catalog_hidden=1). Anything else is refused
//      with 409 not_a_test_fixture and zero writes — this endpoint can never
//      verify, un-hide or touch a real producer. The single exception is the
//      hard-coded LEGACY_TEST_FIXTURE_ID below.
//   2. no `agent_id` → the one existing fixture row; if none exists, the legacy
//      pilot row «Test Gard Brreg» (dff0c55e…, which carries Daniel's owner
//      claim) is adopted (origin='test_fixture', catalog_hidden=1); if that is
//      gone too, a new fixture row is created (arm only). More than one fixture
//      row → 409, nothing written.
//
// Every write below the guard is pinned to `origin='test_fixture' AND
// catalog_hidden=1` in its OWN WHERE clause (adoption is pinned to the literal
// legacy id), so even a logic slip above cannot reach a real producer. One
// agent_knowledge_audit row per changed field (changed_by='admin').
//
// Rollback: retire via this endpoint (or UPDATE agents SET is_active=0 WHERE
// origin='test_fixture'); the catalog_hidden column is additive and can stay.

import { Router, Request, Response } from "express";
import { randomUUID, randomBytes } from "crypto";
import { getDb } from "../database/init";
import { marketplaceRegistry } from "../services/marketplace-registry";
import { isEligibleForRealOrder } from "../services/cart-service";
import { invalidateSitemapCache } from "./seo";
import { customerRuleSql } from "../services/customer-rule";
import { isSubjectAllowedForOwnerFeatures } from "../owner-features/allowlist";
import { hasWebshopLinks, webshopProductLink } from "../services/webshop-link";

const router = Router();

// ── Injectable DB seam (tests only) — same convention as admin-agents-deactivate.ts
let dbOverrideForTesting: ReturnType<typeof getDb> | null = null;

/** Test-only. Pass null to clear. Never called by production code. */
export function __setTestProducerDbForTesting(db: ReturnType<typeof getDb> | null): void {
  dbOverrideForTesting = db;
}

function resolveDb(): ReturnType<typeof getDb> {
  return dbOverrideForTesting ?? getDb();
}

// Copied (not shared) — same convention as every sibling admin-agents-* route.
function getAdminKey(): string {
  return process.env.ADMIN_KEY || process.env.ANALYTICS_ADMIN_KEY || "";
}

function requireAdmin(req: Request, res: Response): boolean {
  const expected = getAdminKey();
  if (!expected) {
    res.status(503).json({ error: "Admin not configured" });
    return false;
  }
  const provided = (req.headers["x-admin-key"] as string) || "";
  if (provided !== expected) {
    res.status(403).json({ error: "Krever X-Admin-Key header" });
    return false;
  }
  return true;
}

export const TEST_FIXTURE_ORIGIN = "test_fixture";
/** The 2026-10-01 pilot row «Test Gard Brreg» (owner-claimed by Daniel) — the only non-fixture row this route may adopt. */
export const LEGACY_TEST_FIXTURE_ID = "dff0c55e-8770-47cb-9e19-bd8099fcd5d5";
export const TEST_FIXTURE_PRODUCT_NAME = "Testpoteter (kun test)";
// Same normalisation as product-catalog-sync.ts's normalizeName(), so the
// upsert below converges on the row the daily catalog sync would create.
const TEST_FIXTURE_PRODUCT_NAME_NORM = TEST_FIXTURE_PRODUCT_NAME.toLowerCase().trim().replace(/\s+/g, " ");
const NEW_FIXTURE_NAME = "Testprodusent (kun test)";
const EMAIL_SHAPE_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** SQL pin repeated in every fixture write's own WHERE clause. */
function fixturePin(alias?: string): string {
  const p = alias ? `${alias}.` : "";
  return `${p}origin = '${TEST_FIXTURE_ORIGIN}' AND ${p}catalog_hidden = 1`;
}
const FIXTURE_PIN = fixturePin();

/** «Kjøp i nettbutikken» AK5: the fixture's one product with a link to its own web shop. */
export const TEST_FIXTURE_WEBSHOP_PRODUCT_NAME = "Testvare med nettbutikklenke (kun test)";
const TEST_FIXTURE_WEBSHOP_PRODUCT_NAME_NORM = TEST_FIXTURE_WEBSHOP_PRODUCT_NAME.toLowerCase().trim().replace(/\s+/g, " ");
export const TEST_FIXTURE_WEBSHOP_PRODUCT_PATH = "/kun-test/testvare-med-nettbutikklenke";

type Mode = "arm" | "retire" | "webshop_product";
type Target = "existing" | "adopt_legacy" | "create";

interface FixtureRow {
  id: string;
  name: string;
  origin: string | null;
  catalog_hidden: number | null;
  is_active: number | null;
  is_verified: number | null;
  umbrella_type: string | null;
  order_notifications_opt_in: number | null;
  order_notification_email: string | null;
  has_knowledge: number;
  verification_status: string | null;
  verified_second_line: number | null;
  claimed_at: string | null;
  knowledge_email: string | null;
}

interface Change {
  field: string;
  old: string | null;
  new: string | null;
}

function readRow(db: ReturnType<typeof getDb>, id: string): FixtureRow | undefined {
  return db
    .prepare(
      `SELECT a.id, a.name, a.origin, a.catalog_hidden, a.is_active, a.is_verified, a.umbrella_type,
              a.order_notifications_opt_in, a.order_notification_email,
              CASE WHEN k.agent_id IS NULL THEN 0 ELSE 1 END AS has_knowledge,
              k.verification_status, k.verified_second_line,
              a.claimed_at, k.email AS knowledge_email
         FROM agents a
         LEFT JOIN agent_knowledge k ON k.agent_id = a.id
        WHERE a.id = ?`,
    )
    .get(id) as FixtureRow | undefined;
}

export function isTestFixtureRow(row: { origin?: string | null; catalog_hidden?: number | null } | undefined): boolean {
  return !!row && row.origin === TEST_FIXTURE_ORIGIN && row.catalog_hidden === 1;
}

function readProduct(db: ReturnType<typeof getDb>, agentId: string): { id: string; availability: string } | undefined {
  return db
    .prepare(`SELECT id, availability FROM products WHERE agent_id = ? AND name_norm = ?`)
    .get(agentId, TEST_FIXTURE_PRODUCT_NAME_NORM) as { id: string; availability: string } | undefined;
}

type Resolution =
  | { ok: true; target: Target; row: FixtureRow | undefined }
  | { ok: false; status: number; body: Record<string, unknown> };

/** Picks the ONE row this call may touch, or refuses. Read-only. */
function resolveTarget(db: ReturnType<typeof getDb>, agentId: string | undefined, mode: Mode): Resolution {
  if (agentId !== undefined) {
    const row = readRow(db, agentId);
    if (!row) return { ok: false, status: 404, body: { error: "agent_not_found", agent_id: agentId } };
    if (isTestFixtureRow(row)) return { ok: true, target: "existing", row };
    if (row.id === LEGACY_TEST_FIXTURE_ID && !row.umbrella_type) return { ok: true, target: "adopt_legacy", row };
    return {
      ok: false,
      status: 409,
      body: {
        error: "not_a_test_fixture",
        agent_id: agentId,
        detail: "Endepunktet skriver kun til raden med origin='test_fixture' AND catalog_hidden=1 — ingenting er endret.",
      },
    };
  }

  const fixtures = db
    .prepare(`SELECT id FROM agents WHERE ${FIXTURE_PIN} ORDER BY created_at, id`)
    .all() as Array<{ id: string }>;
  if (fixtures.length > 1) {
    return {
      ok: false,
      status: 409,
      body: { error: "multiple_test_fixtures", ids: fixtures.map((f) => f.id), detail: "Oppgi agent_id — ingenting er endret." },
    };
  }
  if (fixtures.length === 1) return { ok: true, target: "existing", row: readRow(db, fixtures[0].id) };

  const legacy = readRow(db, LEGACY_TEST_FIXTURE_ID);
  if (legacy && !legacy.umbrella_type) return { ok: true, target: "adopt_legacy", row: legacy };
  if (mode === "retire") return { ok: false, status: 404, body: { error: "no_test_fixture", detail: "Ingen fixture-rad å retirere." } };
  return { ok: true, target: "create", row: undefined };
}

function str(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

/** Per-field changes this call makes (or would make). Pure. */
function planChanges(
  target: Target,
  mode: Mode,
  row: FixtureRow | undefined,
  product: { availability: string } | undefined,
  email: string | null,
  ownerEmail: string | null = null,
  nowIso: string = new Date().toISOString(),
): Change[] {
  const changes: Change[] = [];
  const push = (field: string, oldV: unknown, newV: unknown) => {
    if (str(oldV) !== str(newV)) changes.push({ field, old: str(oldV), new: str(newV) });
  };
  if (target === "create") push("agents.row", null, "created");
  if (target === "create" || target === "adopt_legacy") {
    push("origin", row?.origin ?? null, TEST_FIXTURE_ORIGIN);
    push("catalog_hidden", row?.catalog_hidden ?? null, 1);
  }
  if (mode === "arm") {
    push("is_active", row?.is_active ?? null, 1);
    push("is_verified", row?.is_verified ?? null, 1);
    push("order_notifications_opt_in", row?.order_notifications_opt_in ?? null, 1);
    push("order_notification_email", row?.order_notification_email ?? null, email);
    push("verification_status", row?.verification_status ?? null, "verified");
    push("verified_second_line", row?.verified_second_line ?? null, 0);
    push(`product_availability:${TEST_FIXTURE_PRODUCT_NAME}`, product?.availability ?? null, "in_stock");
    if (ownerEmail !== null) {
      push("agent_knowledge.email", row?.knowledge_email ?? null, ownerEmail);
      push("claimed_at", row?.claimed_at ?? null, row?.claimed_at ?? nowIso);
    }
  } else {
    push("is_active", row?.is_active ?? null, 0);
    if (product) push(`product_availability:${TEST_FIXTURE_PRODUCT_NAME}`, product.availability, "out_of_stock");
  }
  return changes;
}

class FixtureGuardError extends Error {}

/**
 * Applies the plan in ONE transaction and returns the fixture id + the changes
 * actually made (re-planned from a fresh read inside the transaction, so the
 * audit rows match what was written even if the row moved since the dry-run
 * view). Throws on any guard miss — nothing is committed then.
 */
function applyPlan(
  db: ReturnType<typeof getDb>,
  target: Target,
  mode: Mode,
  existingId: string | undefined,
  email: string | null,
  ownerEmail: string | null = null,
): { id: string; changes: Change[] } {
  const tx = db.transaction((): { id: string; changes: Change[] } => {
    const fresh = existingId ? readRow(db, existingId) : undefined;
    if (target === "existing" && !isTestFixtureRow(fresh)) throw new FixtureGuardError("row is no longer a test fixture");
    const nowIso = new Date().toISOString();
    const changes = planChanges(target, mode, fresh, fresh ? readProduct(db, fresh.id) : undefined, email, ownerEmail, nowIso);
    let id = existingId ?? "";
    if (target === "create") {
      id = randomUUID();
      db.prepare(
        `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key,
                             city, categories, is_active, is_verified, origin, is_vetted, catalog_hidden)
         VALUES (?, ?, ?, 'test_fixture', 'testprodusent@test-fixture.invalid', 'https://test-fixture.invalid',
                 'producer', ?, 'Oslo', '["vegetables"]', 1, 1, ?, 1, 1)`,
      ).run(
        id,
        NEW_FIXTURE_NAME,
        "Skjult testprodusent for ordreflyt-testing (kun test — aldri offentlig).",
        `fixture_${randomBytes(16).toString("hex")}`,
        TEST_FIXTURE_ORIGIN,
      );
      db.prepare(`INSERT INTO agent_knowledge (agent_id, about, products) VALUES (?, ?, ?)`).run(
        id,
        "Testprodusent for Rett fra Bonden. Dette er ikke en ekte gård; profilen brukes til å teste bestillingsflyten.",
        JSON.stringify([{ name: TEST_FIXTURE_PRODUCT_NAME, price: "30 kr/kg", category: "Grønnsaker" }]),
      );
    } else if (target === "adopt_legacy") {
      // Pinned to the literal legacy id — never any other row.
      const r = db
        .prepare(`UPDATE agents SET origin = ?, catalog_hidden = 1 WHERE id = ? AND id = ?`)
        .run(TEST_FIXTURE_ORIGIN, id, LEGACY_TEST_FIXTURE_ID);
      if (r.changes !== 1) throw new FixtureGuardError("legacy adoption matched no row");
    }

    if (mode === "arm") {
      const r = db
        .prepare(
          `UPDATE agents SET is_active = 1, is_verified = 1, order_notifications_opt_in = 1, order_notification_email = ?
            WHERE id = ? AND ${FIXTURE_PIN}`,
        )
        .run(email, id);
      if (r.changes !== 1) throw new FixtureGuardError("fixture pin matched no row");
      db.prepare(`INSERT OR IGNORE INTO agent_knowledge (agent_id) SELECT id FROM agents WHERE id = ? AND ${FIXTURE_PIN}`).run(id);
      db.prepare(
        `UPDATE agent_knowledge SET verification_status = 'verified', verified_second_line = 0
          WHERE agent_id = ? AND agent_id IN (SELECT id FROM agents WHERE ${FIXTURE_PIN})`,
      ).run(id);
      if (ownerEmail !== null) {
        // S2d-1 (AC21): the owner login — same fixture pin as every write here.
        const k1 = db
          .prepare(`UPDATE agent_knowledge SET email = ? WHERE agent_id = ? AND agent_id IN (SELECT id FROM agents WHERE ${FIXTURE_PIN})`)
          .run(ownerEmail, id);
        if (k1.changes !== 1) throw new FixtureGuardError("fixture pin matched no agent_knowledge row");
        const c1 = db
          .prepare(`UPDATE agents SET claimed_at = COALESCE(claimed_at, ?) WHERE id = ? AND ${FIXTURE_PIN}`)
          .run(nowIso, id);
        if (c1.changes !== 1) throw new FixtureGuardError("fixture pin matched no row");
      }
      // Keep the product listed in agent_knowledge too, so lokal_info (by id)
      // shows it with its catalog product_id.
      const k = db.prepare(`SELECT products FROM agent_knowledge WHERE agent_id = ?`).get(id) as { products: string | null } | undefined;
      let products: any[] = [];
      try {
        const parsed = JSON.parse(k?.products || "[]");
        if (Array.isArray(parsed)) products = parsed;
      } catch { /* malformed → rewrite below */ }
      if (!products.some((p) => String(p?.name ?? "").trim().toLowerCase() === TEST_FIXTURE_PRODUCT_NAME_NORM)) {
        products.push({ name: TEST_FIXTURE_PRODUCT_NAME, price: "30 kr/kg", category: "Grønnsaker" });
        db.prepare(
          `UPDATE agent_knowledge SET products = ? WHERE agent_id = ? AND agent_id IN (SELECT id FROM agents WHERE ${FIXTURE_PIN})`,
        ).run(JSON.stringify(products), id);
      }
      db.prepare(
        `INSERT INTO products (id, agent_id, name, name_norm, unit, price_nok, currency, availability, category,
                               source, availability_updated_at, availability_source, created_at, updated_at)
         SELECT ?, a.id, ?, ?, 'kg', 30, 'NOK', 'in_stock', 'Grønnsaker', 'enrichment', ?, 'admin_producer_confirmed', datetime('now'), datetime('now')
           FROM agents a WHERE a.id = ? AND ${fixturePin("a")}
         ON CONFLICT(agent_id, name_norm) DO UPDATE SET
           unit = COALESCE(products.unit, 'kg'),
           availability = 'in_stock',
           availability_updated_at = excluded.availability_updated_at,
           availability_source = 'admin_producer_confirmed',
           updated_at = datetime('now')`,
      ).run(randomUUID(), TEST_FIXTURE_PRODUCT_NAME, TEST_FIXTURE_PRODUCT_NAME_NORM, new Date().toISOString(), id);
    } else {
      const r = db.prepare(`UPDATE agents SET is_active = 0 WHERE id = ? AND ${FIXTURE_PIN}`).run(id);
      if (r.changes !== 1) throw new FixtureGuardError("fixture pin matched no row");
      db.prepare(
        `UPDATE products SET availability = 'out_of_stock', availability_updated_at = ?, updated_at = datetime('now')
          WHERE agent_id = ? AND name_norm = ? AND agent_id IN (SELECT id FROM agents WHERE ${FIXTURE_PIN})`,
      ).run(new Date().toISOString(), id, TEST_FIXTURE_PRODUCT_NAME_NORM);
    }

    const audit = db.prepare(
      `INSERT INTO agent_knowledge_audit
         (id, agent_id, field_name, old_value, new_value, changed_by, changed_by_email, changed_at, notes)
       VALUES (?, ?, ?, ?, ?, 'admin', NULL, datetime('now'), ?)`,
    );
    for (const c of changes) {
      audit.run(randomUUID(), id, c.field, c.old, c.new, `admin/test-producer ${mode} (${target})`);
    }
    return { id, changes };
  });
  return tx();
}

/** An http(s) website as a URL (a bare «gard.no» gets https://), or null. */
function parseFixtureWebsite(raw: string | null | undefined): URL | null {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s || s.length > 500 || /[\x00-\x20\x7f]/.test(s)) return null;
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return null;
  // A domain name only: no IP literal, no internal host, no trailing dot.
  if (!/^([a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(u.hostname)) return null;
  return u;
}

interface WebshopProductRow {
  id: string;
  source: string | null;
  source_url: string | null;
  owner_confirmed_at: string | null;
  availability: string | null;
}

function readWebshopProduct(db: ReturnType<typeof getDb>, agentId: string): WebshopProductRow | undefined {
  return db
    .prepare(`SELECT id, source, source_url, owner_confirmed_at, availability FROM products WHERE agent_id = ? AND name_norm = ?`)
    .get(agentId, TEST_FIXTURE_WEBSHOP_PRODUCT_NAME_NORM) as WebshopProductRow | undefined;
}

function readWebsite(db: ReturnType<typeof getDb>, agentId: string): string | null {
  const k = db.prepare(`SELECT website FROM agent_knowledge WHERE agent_id = ?`).get(agentId) as { website: string | null } | undefined;
  return k?.website ?? null;
}

/** Per-field changes of mode "webshop_product" (or what it would change). Pure. */
function planWebshopChanges(
  storedWebsite: string | null,
  newWebsite: string | null,
  product: WebshopProductRow | undefined,
  sourceUrl: string,
  nowIso: string,
): Change[] {
  const changes: Change[] = [];
  const push = (field: string, oldV: unknown, newV: unknown) => {
    if (str(oldV) !== str(newV)) changes.push({ field, old: str(oldV), new: str(newV) });
  };
  const n = TEST_FIXTURE_WEBSHOP_PRODUCT_NAME;
  if (newWebsite !== null) push("agent_knowledge.website", storedWebsite, newWebsite);
  push(`product_source:${n}`, product?.source ?? null, "owner_import");
  push(`product_source_url:${n}`, product?.source_url ?? null, sourceUrl);
  push(`product_owner_confirmed_at:${n}`, product?.owner_confirmed_at ?? null, product?.owner_confirmed_at ?? nowIso);
  push(`product_availability:${n}`, product?.availability ?? null, "in_stock");
  return changes;
}

type WebshopPlan =
  | { ok: true; website: string; sourceUrl: string; changes: Change[] }
  | { ok: false; status: number; body: Record<string, unknown> };

/** The website the link goes to and the product page on it. Read-only. */
function planWebshopProduct(db: ReturnType<typeof getDb>, agentId: string, newWebsite: string | null, nowIso: string): WebshopPlan {
  const stored = readWebsite(db, agentId);
  const site = parseFixtureWebsite(newWebsite ?? stored);
  if (!site) {
    return {
      ok: false,
      status: 409,
      body: { error: "no_website", detail: "Testprodusenten har ikke et brukbart nettsted. Oppgi { website } — ingenting er endret." },
    };
  }
  const sourceUrl = `${site.origin}${TEST_FIXTURE_WEBSHOP_PRODUCT_PATH}`;
  return {
    ok: true,
    website: newWebsite ?? (stored as string),
    sourceUrl,
    changes: planWebshopChanges(stored, newWebsite, readWebshopProduct(db, agentId), sourceUrl, nowIso),
  };
}

/**
 * Mode "webshop_product" in ONE transaction: optional website, the product
 * upsert, the link-rule check and one audit row per changed field. Every
 * write repeats the fixture pin. Throws (nothing committed) on a guard miss
 * or when the written row does not pass the link rule.
 */
function applyWebshopProduct(
  db: ReturnType<typeof getDb>,
  id: string,
  newWebsite: string | null,
): { changes: Change[]; productId: string; sourceUrl: string; website: string } {
  const tx = db.transaction(() => {
    if (!isTestFixtureRow(readRow(db, id))) throw new FixtureGuardError("row is no longer a test fixture");
    const nowIso = new Date().toISOString();
    const plan = planWebshopProduct(db, id, newWebsite, nowIso);
    if (!plan.ok) throw new FixtureGuardError("the fixture has no usable website");
    if (newWebsite !== null) {
      db.prepare(`INSERT OR IGNORE INTO agent_knowledge (agent_id) SELECT id FROM agents WHERE id = ? AND ${FIXTURE_PIN}`).run(id);
      const w = db
        .prepare(`UPDATE agent_knowledge SET website = ? WHERE agent_id = ? AND agent_id IN (SELECT id FROM agents WHERE ${FIXTURE_PIN})`)
        .run(newWebsite, id);
      if (w.changes !== 1) throw new FixtureGuardError("fixture pin matched no agent_knowledge row");
    }
    db.prepare(
      `INSERT INTO products (id, agent_id, name, name_norm, unit, price_nok, currency, availability, category,
                             source, source_url, owner_confirmed_at, fetched_at,
                             availability_updated_at, availability_source, created_at, updated_at)
       SELECT ?, a.id, ?, ?, 'stk', 49, 'NOK', 'in_stock', 'Grønnsaker', 'owner_import', ?, ?, ?, ?, 'admin_producer_confirmed', datetime('now'), datetime('now')
         FROM agents a WHERE a.id = ? AND ${fixturePin("a")}
       ON CONFLICT(agent_id, name_norm) DO UPDATE SET
         source = 'owner_import',
         source_url = excluded.source_url,
         owner_confirmed_at = COALESCE(products.owner_confirmed_at, excluded.owner_confirmed_at),
         fetched_at = excluded.fetched_at,
         price_nok = COALESCE(products.price_nok, 49),
         availability = 'in_stock',
         availability_updated_at = excluded.availability_updated_at,
         availability_source = 'admin_producer_confirmed',
         updated_at = datetime('now')`,
    ).run(randomUUID(), TEST_FIXTURE_WEBSHOP_PRODUCT_NAME, TEST_FIXTURE_WEBSHOP_PRODUCT_NAME_NORM, plan.sourceUrl, nowIso, nowIso, nowIso, id);
    const after = readWebshopProduct(db, id);
    if (!after) throw new FixtureGuardError("fixture pin matched no row");
    // The link rule is the judge, not this route: no link → nothing is committed.
    if (!webshopProductLink(db, id, after.id)) throw new FixtureGuardError("the product does not pass the link rule");
    const audit = db.prepare(
      `INSERT INTO agent_knowledge_audit
         (id, agent_id, field_name, old_value, new_value, changed_by, changed_by_email, changed_at, notes)
       VALUES (?, ?, ?, ?, ?, 'admin', NULL, datetime('now'), 'admin/test-producer webshop_product (existing)')`,
    );
    for (const c of plan.changes) audit.run(randomUUID(), id, c.field, c.old, c.new);
    return { changes: plan.changes, productId: after.id, sourceUrl: plan.sourceUrl, website: plan.website };
  });
  return tx();
}

function isValidEmailShape(v: string): boolean {
  return !!v && v.length <= 254 && EMAIL_SHAPE_RE.test(v) && !/[\x00-\x1f\x7f]/.test(v);
}

/**
 * S2d-1 (AC21): read-only view of the fixture's owner login after apply. The
 * verified_owner check is the isVerifiedOwner rule (customerRuleSql) against
 * the row; no session is involved and no e-mail is sent.
 */
function ownerLogin(db: ReturnType<typeof getDb>, id: string, email: string) {
  const r = db.prepare(`SELECT ${customerRuleSql("a")} AS owned FROM agents a WHERE a.id = ?`).get(id) as { owned?: number } | undefined;
  return {
    email,
    verified_owner: !!r && r.owned === 1,
    allowlisted: isSubjectAllowedForOwnerFeatures("rfb", id),
    valg_path: `/eier/${id}/valg`,
    magic_link_request: `POST /api/agents/${id}/request-magic-link`,
  };
}

function parseApply(req: Request): boolean {
  const v = (req.body ?? {}).apply;
  return (
    v === true || v === 1 || v === "1" || v === "true" ||
    req.query?.apply === "1" || req.query?.apply === "true"
  );
}

router.post("/", (req: Request, res: Response) => {
  if (!requireAdmin(req, res)) return;
  const body = (req.body ?? {}) as { mode?: unknown; email?: unknown; agent_id?: unknown; owner_email?: unknown; website?: unknown };
  const apply = parseApply(req);

  const mode: Mode | null =
    body.mode === undefined || body.mode === "arm" ? "arm"
    : body.mode === "retire" ? "retire"
    : body.mode === "webshop_product" ? "webshop_product"
    : null;
  if (!mode) {
    res.status(400).json({ error: "mode må være 'arm' (standard), 'retire' eller 'webshop_product'" });
    return;
  }
  if (body.agent_id !== undefined && (typeof body.agent_id !== "string" || !body.agent_id.trim())) {
    res.status(400).json({ error: "agent_id må være en ikke-tom streng" });
    return;
  }
  const agentId = typeof body.agent_id === "string" ? body.agent_id.trim() : undefined;

  const db = resolveDb();
  // The fixture guard runs FIRST, so a probe against a real producer id is
  // refused as not_a_test_fixture regardless of the rest of the body.
  const resolved = resolveTarget(db, agentId, mode);
  if (!resolved.ok) {
    res.status(resolved.status).json({ success: false, dry_run: !apply, ...resolved.body });
    return;
  }

  if (body.website !== undefined && mode !== "webshop_product") {
    res.status(400).json({ error: "website er bare gyldig med mode 'webshop_product'" });
    return;
  }

  let email: string | null = null;
  if (mode === "arm") {
    email = typeof body.email === "string" ? body.email.trim() : "";
    if (!isValidEmailShape(email)) {
      res.status(400).json({ error: "mode 'arm' krever en gyldig { email } (mottaker for ordrevarselet)" });
      return;
    }
  }

  let ownerEmail: string | null = null;
  if (body.owner_email !== undefined) {
    if (mode !== "arm") {
      res.status(400).json({ error: "owner_email er bare gyldig med mode 'arm'" });
      return;
    }
    ownerEmail = typeof body.owner_email === "string" ? body.owner_email.trim() : "";
    if (!isValidEmailShape(ownerEmail)) {
      res.status(400).json({ error: "owner_email må være en gyldig e-postadresse (eier-innloggingen for «Mine valg»)" });
      return;
    }
  }

  const { target, row } = resolved;

  if (mode === "webshop_product") {
    let newWebsite: string | null = null;
    if (body.website !== undefined) {
      const site = parseFixtureWebsite(typeof body.website === "string" ? body.website : "");
      if (!site) {
        res.status(400).json({ error: "website må være en gyldig http(s)-adresse" });
        return;
      }
      newWebsite = site.origin;
    }
    if (target !== "existing" || !row) {
      res.status(409).json({
        success: false,
        dry_run: !apply,
        error: "no_test_fixture",
        detail: "mode 'webshop_product' krever en eksisterende testprodusent (kjør mode 'arm' først) — ingenting er endret.",
      });
      return;
    }
    const plan = planWebshopProduct(db, row.id, newWebsite, new Date().toISOString());
    if (!plan.ok) {
      res.status(plan.status).json({ success: false, dry_run: !apply, ...plan.body });
      return;
    }
    if (!apply) {
      res.json({ success: true, dry_run: true, mode, target, agent_id: row.id, changes: plan.changes });
      return;
    }
    try {
      const out = applyWebshopProduct(db, row.id, newWebsite);
      res.json({
        success: true,
        dry_run: false,
        mode,
        target,
        agent_id: row.id,
        changes: out.changes,
        audit_rows: out.changes.length,
        webshop: {
          product_id: out.productId,
          name: TEST_FIXTURE_WEBSHOP_PRODUCT_NAME,
          source_url: out.sourceUrl,
          website: out.website,
          has_webshop_links: hasWebshopLinks(db, row.id),
        },
      });
    } catch (e: any) {
      const guard = e instanceof FixtureGuardError;
      res.status(guard ? 409 : 500).json({ success: false, dry_run: false, error: guard ? "fixture_guard_refused" : "write_failed", detail: e?.message ?? String(e) });
    }
    return;
  }

  if (!apply) {
    const changes = planChanges(target, mode, row, row ? readProduct(db, row.id) : undefined, email, ownerEmail);
    res.json({ success: true, dry_run: true, mode, target, agent_id: row?.id ?? null, changes });
    return;
  }

  let id: string;
  let changes: Change[];
  try {
    ({ id, changes } = applyPlan(db, target, mode, row?.id, email, ownerEmail));
  } catch (e: any) {
    const guard = e instanceof FixtureGuardError;
    res.status(guard ? 409 : 500).json({ success: false, dry_run: false, error: guard ? "fixture_guard_refused" : "write_failed", detail: e?.message ?? String(e) });
    return;
  }

  // The public list caches may still hold the legacy row from before adoption.
  marketplaceRegistry._agentsCache = null;
  marketplaceRegistry._statsCache = null;
  marketplaceRegistry._agentsCacheTime = 0;
  marketplaceRegistry._statsCacheTime = 0;
  invalidateSitemapCache();

  const after = readProduct(db, id);
  res.json({
    success: true,
    dry_run: false,
    mode,
    target,
    agent_id: id,
    changes,
    audit_rows: changes.length,
    product: after ? { id: after.id, name: TEST_FIXTURE_PRODUCT_NAME, availability: after.availability } : null,
    // Read-only evaluation of the UNCHANGED strict gate against the new state.
    can_order: isEligibleForRealOrder(id, db),
    products_url: `/api/marketplace/catalog/agents/${id}/products`,
    ...(ownerEmail !== null ? { owner_login: ownerLogin(db, id, ownerEmail) } : {}),
  });
});

export default router;
