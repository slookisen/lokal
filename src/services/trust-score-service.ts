import { getDb } from "../database/init";
import { getTrustEventCounts } from "./trust-event-service";
import { runChunked } from "./boot-job-gate";

// ─── Trust Score Service ──────────────────────────────────────
//
// Replaces the static 0.5 default with a real, dynamic reputation
// engine. The score drives ranking in discovery — sellers who claim
// their agent, fill in their info, and stay active float to the top.
//
// This is the core incentive loop: engagement → trust → visibility.
//
// ─── Formula (v1 — Soft Launch) ──────────────────────────────
//
// Score = weighted average of observable signals, scale 0.0 → 1.0
//
//   Signal                  Weight   Source
//   ─────────────────────── ──────── ──────────────────────────
//   Verification Level      30%      agent_claims.status + agents.is_verified
//   Data Completeness       20%      agent_knowledge fields filled
//   Activity / Freshness    20%      last_seen_at / owner_updated_at decay
//   Interaction Volume      20%      agent_metrics discovery+contact counts
//   Community Signal        10%      First-party reviews only (none yet → 0.3)
//
// Phase 1 (now):   verification + completeness only (50% of weight)
// Phase 2 (May):   + freshness decay
// Phase 3 (scale): + interaction success + community

// ─── Signal weights ──────────────────────────────────────────
//
// Transaction trust-ledger (dev-request 2026-07-13-pilot-ordre-loop):
// the interaction signal now also reads trust_events counts. Only COMPLETED
// transactions (order_completed / booking_attended) score.
//
// Deliberately NOT scored against the producer:
//   - order_declined: declining an order a producer can't fulfil is honest
//     behaviour, not a trust breach.
//   - order_no_show / booking_no_show: a no-show is the BUYER's failure,
//     and carts are anonymous — scoring it against the producer would let a
//     hostile buyer damage a producer's score by simply not showing up, and
//     would punish honest «Ikke hentet» bookkeeping. The ledger row is still
//     written (correct bookkeeping, ready the day buyer identity exists);
//     it just carries no score weight against the producer. Reversing this
//     is a Daniel-level product decision.
//
// Formula (documented here because the WEIGHTS themselves are UNCHANGED —
// existing scores must not jump while the ledger is empty):
//
//   base       = discovery*0.3 + contact*0.4 + chosen*0.3   (pre-existing)
//   completed  = count(order_completed) + count(booking_attended)
//   IF completed == 0 → interaction = base          (0 scored events =
//                                                    today's value, exactly)
//   ELSE:
//     txVolume    = min(1, log10(completed+1) / 1)  — 9 completed pickups
//                                                     max the volume term
//     interaction = max(base, base*0.6 + txVolume*0.4)
//
// The max(base, …) floor guarantees monotonicity: participating in the
// order loop can NEVER drop a producer below their pre-ledger value (an
// established producer with base≈0.998 must not fall to ≈0.72 after their
// first completed pickup — the raw blend alone would do exactly that).
// Completed pickups can only lift, and become the strongest interaction
// evidence on the platform once volume outgrows the base.

const WEIGHTS = {
  verification: 0.30,
  completeness: 0.20,
  freshness:    0.20,
  interaction:  0.20,
  community:    0.10,
} as const;

/** The weights, for the public page «Slik rangerer vi» (routes/slik-rangerer-vi.ts), which prints them. */
export const TRUST_SCORE_WEIGHTS = WEIGHTS;

/** Community signal for every agent until the platform collects its own reviews. */
const COMMUNITY_NEUTRAL = 0.3;

// ─── Formula version ─────────────────────────────────────────
// Bump whenever calculate() changes what it computes. The boot recalculation
// (scheduleBootTrustRecalc in boot-job-gate.ts, src/index.ts) stamps
// boot_job_state per version, so the first boot after a deploy with a new
// version recalculates every stored trust_score, also inside the 24 h skip
// window. "2026-10-17-community-first-party": S4-A1b, community no longer
// reads Google ratings.
export const TRUST_SCORE_FORMULA_VERSION = "2026-10-17-community-first-party";

// ─── Knowledge fields that count toward completeness ─────────
// Each field is worth equal share of the completeness score.
// JSON array fields count as "filled" if they have ≥1 item.

const KNOWLEDGE_FIELDS = [
  { column: "address",          type: "text" },
  { column: "postal_code",      type: "text" },
  { column: "website",          type: "text" },
  { column: "phone",            type: "text" },
  { column: "email",            type: "text" },
  { column: "opening_hours",    type: "json_array" },
  { column: "products",         type: "json_array" },
  { column: "about",            type: "text" },
  { column: "specialties",      type: "json_array" },
  { column: "certifications",   type: "json_array" },
  { column: "payment_methods",  type: "json_array" },
  { column: "delivery_options", type: "json_array" },
  { column: "images",           type: "json_array" },
] as const;

// ─── Freshness decay curve ───────────────────────────────────
// How quickly the freshness signal decays without activity.
//   ≤ 7 days:  1.0 (fully fresh)
//   ≤ 30 days: 0.8
//   ≤ 90 days: 0.5
//   ≤ 180 days: 0.2
//   > 180 days: 0.05

const FRESHNESS_TIERS = [
  { maxDays: 7,   score: 1.0 },
  { maxDays: 30,  score: 0.8 },
  { maxDays: 90,  score: 0.5 },
  { maxDays: 180, score: 0.2 },
] as const;

const FRESHNESS_FLOOR = 0.05;

// Prepared statements cached per DB handle: calculate() runs ~10 lookups per
// agent and used to re-prepare each one every time (boot-trust-recalc, slice 2
// of dev-request 2026-10-08-serverheng-...). Same SQL, same results.
const stmtCache = new WeakMap<object, Map<string, any>>();

class TrustScoreService {

  private stmt(db: any, sql: string): any {
    let m = stmtCache.get(db);
    if (!m) { m = new Map(); stmtCache.set(db, m); }
    let st = m.get(sql);
    if (!st) { st = db.prepare(sql); m.set(sql, st); }
    return st;
  }

  // ─── Calculate trust score for a single agent ──────────────
  calculate(agentId: string): number {
    const verification = this.verificationSignal(agentId);
    const completeness = this.completenessSignal(agentId);
    const freshness    = this.freshnessSignal(agentId);
    const interaction  = this.interactionSignal(agentId);
    const community    = this.communitySignal();

    const score =
      verification * WEIGHTS.verification +
      completeness * WEIGHTS.completeness +
      freshness    * WEIGHTS.freshness +
      interaction  * WEIGHTS.interaction +
      community    * WEIGHTS.community;

    // Clamp to 0.0–1.0 and round to 3 decimal places
    return Math.round(Math.min(1, Math.max(0, score)) * 1000) / 1000;
  }

  // ─── Recalculate and persist for a single agent ────────────
  update(agentId: string): number {
    const score = this.calculate(agentId);
    const db = getDb();
    db.prepare("UPDATE agents SET trust_score = ? WHERE id = ?").run(score, agentId);
    return score;
  }

  // ─── Recalculate ALL agents (batch) ────────────────────────
  // Called on deploy or as a periodic job. Returns count updated.
  recalculateAll(): { updated: number; avgScore: number; distribution: Record<string, number> } {
    const db = getDb();
    const agents = db.prepare("SELECT id FROM agents WHERE is_active = 1").all() as any[];

    const updateStmt = db.prepare("UPDATE agents SET trust_score = ? WHERE id = ?");
    let totalScore = 0;
    const distribution = { "0-20": 0, "21-40": 0, "41-60": 0, "61-80": 0, "81-100": 0 };

    const batchUpdate = db.transaction(() => {
      for (const agent of agents) {
        const score = this.calculate(agent.id);
        updateStmt.run(score, agent.id);
        totalScore += score;

        const pct = Math.round(score * 100);
        if (pct <= 20) distribution["0-20"]++;
        else if (pct <= 40) distribution["21-40"]++;
        else if (pct <= 60) distribution["41-60"]++;
        else if (pct <= 80) distribution["61-80"]++;
        else distribution["81-100"]++;
      }
    });

    batchUpdate();

    return {
      updated: agents.length,
      avgScore: agents.length > 0 ? Math.round((totalScore / agents.length) * 1000) / 1000 : 0,
      distribution,
    };
  }

  // ─── Recalculate ALL agents in event-loop-friendly slices ──
  // Same per-agent computation and result shape as recalculateAll(), but the
  // work is split into slices of `chunkSize` agents (each in its own short
  // transaction) with a setImmediate yield between slices, so no single
  // block holds the event loop for long (dev-request 2026-10-02-boot-jobber-
  // event-loop-stall-etter-deploy: the one-shot version blocked ~4.8 s).
  async recalculateAllChunked(opts: { chunkSize?: number; pauseMs?: number } = {}): Promise<{
    updated: number; avgScore: number; distribution: Record<string, number>; chunks: number;
  }> {
    const db = getDb();
    const agents = db.prepare("SELECT id FROM agents WHERE is_active = 1").all() as any[];
    const updateStmt = db.prepare("UPDATE agents SET trust_score = ? WHERE id = ?");
    let totalScore = 0;
    const distribution = { "0-20": 0, "21-40": 0, "41-60": 0, "61-80": 0, "81-100": 0 };

    const { chunks } = await runChunked(
      agents,
      (slice) => {
        db.transaction(() => {
          for (const agent of slice) {
            const score = this.calculate(agent.id);
            updateStmt.run(score, agent.id);
            totalScore += score;
            const pct = Math.round(score * 100);
            if (pct <= 20) distribution["0-20"]++;
            else if (pct <= 40) distribution["21-40"]++;
            else if (pct <= 60) distribution["41-60"]++;
            else if (pct <= 80) distribution["61-80"]++;
            else distribution["81-100"]++;
          }
        })();
      },
      { chunkSize: opts.chunkSize ?? 25, pauseMs: opts.pauseMs ?? 0 }
    );

    return {
      updated: agents.length,
      avgScore: agents.length > 0 ? Math.round((totalScore / agents.length) * 1000) / 1000 : 0,
      distribution,
      chunks,
    };
  }

  // ─── Get breakdown for debugging / seller dashboard ────────
  getBreakdown(agentId: string): {
    score: number;
    signals: {
      verification: { value: number; weight: number; detail: string };
      completeness: { value: number; weight: number; detail: string };
      freshness: { value: number; weight: number; detail: string };
      interaction: { value: number; weight: number; detail: string };
      community: { value: number; weight: number; detail: string };
    };
    tips: string[];
  } {
    const verification = this.verificationSignal(agentId);
    const completeness = this.completenessSignal(agentId);
    const freshness = this.freshnessSignal(agentId);
    const interaction = this.interactionSignal(agentId);
    const community = this.communitySignal();

    const score = this.calculate(agentId);

    // Generate actionable tips for sellers
    const tips: string[] = [];
    if (verification < 0.5) tips.push("Krev din agent for å øke tillitsscoren med opptil 30%");
    if (completeness < 0.5) tips.push("Legg til produkter, åpningstider og adresse for bedre synlighet");
    if (completeness < 0.8 && completeness >= 0.5) tips.push("Legg til bilder og sertifiseringer for enda bedre score");
    if (freshness < 0.5) tips.push("Oppdater profilen din jevnlig — aktive agenter rangeres høyere");

    const db = getDb();
    const agent = db.prepare("SELECT is_verified FROM agents WHERE id = ?").get(agentId) as any;
    const claimed = this.isAgentClaimed(agentId);

    let verificationDetail = "Ikke claima";
    if (agent?.is_verified) verificationDetail = "Verifisert av eier";
    else if (claimed) verificationDetail = "Claima, ikke verifisert av eier";

    return {
      score,
      signals: {
        verification: { value: verification, weight: WEIGHTS.verification, detail: verificationDetail },
        completeness: { value: completeness, weight: WEIGHTS.completeness, detail: `${Math.round(completeness * 100)}% av felter fylt ut` },
        freshness: { value: freshness, weight: WEIGHTS.freshness, detail: `Siste aktivitet: ${this.getLastActivityLabel(agentId)}` },
        interaction: { value: interaction, weight: WEIGHTS.interaction, detail: this.getInteractionDetail(agentId) },
        community: { value: community, weight: WEIGHTS.community, detail: this.getCommunityDetail() },
      },
      tips,
    };
  }

  // ═══════════════════════════════════════════════════════════════
  // SIGNAL CALCULATORS
  // Each returns a value between 0.0 and 1.0
  // ═══════════════════════════════════════════════════════════════

  private verificationSignal(agentId: string): number {
    const db = getDb();
    const agent = this.stmt(db, "SELECT is_verified FROM agents WHERE id = ?").get(agentId) as any;
    if (!agent) return 0;

    // Fully verified (claimed + code verified) = 1.0
    if (agent.is_verified === 1) return 1.0;

    // Claimed but not yet verified = 0.4
    if (this.isAgentClaimed(agentId)) return 0.4;

    // Has a pending claim = 0.15 (shows intent)
    const pendingClaim = this.stmt(db, 
      "SELECT COUNT(*) as c FROM agent_claims WHERE agent_id = ? AND status IN ('pending', 'code_sent')"
    ).get(agentId) as any;
    if (pendingClaim.c > 0) return 0.15;

    // Unclaimed, auto-seeded = 0.0
    return 0.0;
  }

  private completenessSignal(agentId: string): number {
    const db = getDb();
    const row = this.stmt(db, "SELECT * FROM agent_knowledge WHERE agent_id = ?").get(agentId) as any;

    // No knowledge record at all = base from agent table only
    if (!row) {
      // Check if the agent at least has basic fields
      const agent = this.stmt(db, "SELECT description, city, categories, tags FROM agents WHERE id = ?").get(agentId) as any;
      if (!agent) return 0;

      let filled = 0;
      let total = 4;
      if (agent.description && agent.description.length > 20) filled++;
      if (agent.city) filled++;
      if (agent.categories && JSON.parse(agent.categories || "[]").length > 0) filled++;
      if (agent.tags && JSON.parse(agent.tags || "[]").length > 0) filled++;

      // Agent-table-only completeness maxes at 0.3 (you need knowledge for higher)
      return (filled / total) * 0.3;
    }

    // Score each knowledge field
    let filled = 0;
    for (const field of KNOWLEDGE_FIELDS) {
      const val = row[field.column];
      if (field.type === "text") {
        if (val && val.trim().length > 0) filled++;
      } else if (field.type === "json_array") {
        try {
          const arr = JSON.parse(val || "[]");
          if (Array.isArray(arr) && arr.length > 0) filled++;
        } catch {
          // Invalid JSON = not filled
        }
      }
    }

    return filled / KNOWLEDGE_FIELDS.length;
  }

  private freshnessSignal(agentId: string): number {
    const db = getDb();

    // Find the most recent activity timestamp across all tables
    const agent = this.stmt(db, "SELECT last_seen_at, created_at FROM agents WHERE id = ?").get(agentId) as any;
    const knowledge = this.stmt(db, "SELECT owner_updated_at, last_enriched_at, updated_at FROM agent_knowledge WHERE agent_id = ?").get(agentId) as any;
    const metrics = this.stmt(db, "SELECT last_interaction_at FROM agent_metrics WHERE agent_id = ?").get(agentId) as any;

    const timestamps = [
      agent?.last_seen_at,
      agent?.created_at,
      knowledge?.owner_updated_at,
      knowledge?.last_enriched_at,
      knowledge?.updated_at,
      metrics?.last_interaction_at,
    ].filter(Boolean);

    if (timestamps.length === 0) return FRESHNESS_FLOOR;

    // Find the most recent timestamp
    const latest = timestamps.reduce((a, b) => (a > b ? a : b));
    const daysSince = (Date.now() - new Date(latest).getTime()) / (1000 * 60 * 60 * 24);

    for (const tier of FRESHNESS_TIERS) {
      if (daysSince <= tier.maxDays) return tier.score;
    }

    return FRESHNESS_FLOOR;
  }

  private interactionSignal(agentId: string): number {
    const db = getDb();
    const metrics = this.stmt(db, 
      "SELECT times_discovered, times_contacted, times_chosen FROM agent_metrics WHERE agent_id = ?"
    ).get(agentId) as any;

    const discovered = metrics?.times_discovered || 0;
    const contacted = metrics?.times_contacted || 0;
    const chosen = metrics?.times_chosen || 0;

    // Composite: being discovered is basic, contacted is better, chosen is best
    // Use logarithmic scale so early interactions matter more (incentivizes new sellers)
    const discoveryScore = Math.min(1, Math.log10(discovered + 1) / 2);    // 100 discovers = 1.0
    const contactScore   = Math.min(1, Math.log10(contacted + 1) / 1.5);   // ~30 contacts = 1.0
    const chosenScore    = Math.min(1, Math.log10(chosen + 1) / 1);        // 10 chosen = 1.0

    const base = discoveryScore * 0.3 + contactScore * 0.4 + chosenScore * 0.3;

    // Transaction trust-ledger blend — see the formula comment at WEIGHTS.
    // getTrustEventCounts is defensive (missing table → all zeros). Only
    // completed transactions score; no-shows/declines are ledger-only (see
    // the attribution note at WEIGHTS). With zero completed events this
    // returns exactly `base`, i.e. the pre-ledger value — existing scores
    // don't move while the ledger is empty.
    // Fase A1: `completed` excludes automatic closes (completedAuto) — an
    // order closed by the clock is not a confirmed transaction and does not score.
    const events = getTrustEventCounts(agentId);
    if (events.completed === 0) return base;

    const txVolume = Math.min(1, Math.log10(events.completed + 1) / 1); // 9 completed = 1.0

    // Monotonicity floor: participation can never lower the signal below
    // the producer's pre-ledger value.
    return Math.max(base, base * 0.6 + txVolume * 0.4);
  }

  private communitySignal(): number {
    // ── Community signal v3 (S4-A1b, 2026-10-17) ────────────────
    // Built on first-party data only: reviews the platform collects itself
    // (source 'first_party', RATING_MARKUP_SOURCES_ALLOWED in
    // structured-data-policy.ts). No such flow exists yet, so every agent
    // gets the neutral 0.3 that an agent without a rating had under v2.
    // v2 read the stored Google rating (agent_knowledge.google_rating /
    // google_review_count). It is no longer read: storing it is not allowed,
    // and ranking on it is not an allowed use under the EEA terms
    // (protocols/juridisk-sjekk-google-ratinger-2026-10-17.md; Daniel's
    // decision 2=A, dev-request 2026-10-16-rfb-strukturerte-data-
    // tredjepartsrating-og-places-treffvakt). Nothing else stands in for
    // it: completed orders and claims are already the interaction and
    // verification signals, and repeat buyers come from the same completed
    // conversations as times_chosen. An own-review flow is read here, with
    // TRUST_SCORE_FORMULA_VERSION bumped, when it exists.
    return COMMUNITY_NEUTRAL;
  }

  // ─── Helpers ───────────────────────────────────────────────

  private isAgentClaimed(agentId: string): boolean {
    const db = getDb();
    const row = this.stmt(db, 
      "SELECT COUNT(*) as c FROM agent_claims WHERE agent_id = ? AND status = 'verified'"
    ).get(agentId) as any;
    return row.c > 0;
  }

  private getLastActivityLabel(agentId: string): string {
    const db = getDb();
    const agent = db.prepare("SELECT last_seen_at, created_at FROM agents WHERE id = ?").get(agentId) as any;
    const knowledge = db.prepare("SELECT owner_updated_at, updated_at FROM agent_knowledge WHERE agent_id = ?").get(agentId) as any;

    const timestamps = [
      agent?.last_seen_at, agent?.created_at,
      knowledge?.owner_updated_at, knowledge?.updated_at,
    ].filter(Boolean);

    if (timestamps.length === 0) return "ukjent";

    const latest = timestamps.reduce((a, b) => (a > b ? a : b));
    const days = Math.floor((Date.now() - new Date(latest).getTime()) / (1000 * 60 * 60 * 24));

    if (days === 0) return "i dag";
    if (days === 1) return "i går";
    if (days < 7) return `${days} dager siden`;
    if (days < 30) return `${Math.floor(days / 7)} uker siden`;
    if (days < 365) return `${Math.floor(days / 30)} måneder siden`;
    return `${Math.floor(days / 365)} år siden`;
  }

  private getInteractionDetail(agentId: string): string {
    const db = getDb();
    const metrics = db.prepare(
      "SELECT times_discovered, times_contacted, times_chosen FROM agent_metrics WHERE agent_id = ?"
    ).get(agentId) as any;

    const parts: string[] = [];
    if (metrics?.times_discovered) parts.push(`${metrics.times_discovered} oppdaget`);
    if (metrics?.times_contacted) parts.push(`${metrics.times_contacted} kontaktet`);
    if (metrics?.times_chosen) parts.push(`${metrics.times_chosen} valgt`);

    // Transaction trust-ledger (pilot-ordre-loop): surface real outcomes too.
    const events = getTrustEventCounts(agentId);
    if (events.completed) parts.push(`${events.completed} fullført${events.completed === 1 ? "" : "e"} hentinger`);
    // Fase A1: orders closed automatically are shown apart — nobody confirmed the pickup.
    if (events.completedAuto) parts.push(`${events.completedAuto} lukket automatisk (henting ikke bekreftet)`);
    if (events.noShows) parts.push(`${events.noShows} ikke hentet`);

    return parts.length > 0 ? parts.join(", ") : "Ingen interaksjoner ennå";
  }

  // Shown on GET /agents/:id/trust (public) and the seller dashboard. No
  // stored Google rating here either: passing it on is «reshare» (S4-A1b).
  private getCommunityDetail(): string {
    return "Ingen egne omtaler på Rett fra Bonden ennå – samme nøytrale verdi for alle";
  }
}

// Singleton export
export const trustScoreService = new TrustScoreService();
