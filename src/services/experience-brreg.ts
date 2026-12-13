// ─── Experiences Brreg-verifier — Phase 7 (Skjer) ───────────────────
//
// SERVER-SIDE port of code-updates/experiences-harvest/brreg-verify.mjs.
// Resolves a harvested provider_name (+ optional kommune) to a Brreg
// org_nr and an active/inactive verdict. Brreg is the VERIFIER here, not
// the discovery source. This runs inside the lokal app (which CAN reach
// data.brreg.no) rather than the harvest sandbox (which cannot).
//
// CRITICAL LESSON (sample run 2026-06-14, ported verbatim): the Brreg
// `navn` search is fuzzy and returns NOISE (e.g. "Go Fjords"→FJORDS AS
// film co). So we NEVER blind-accept the top hit — a candidate passes
// only a name-similarity gate AND a NACE-plausibility gate (kommune is a
// tiebreaker). Names that fail fall through to `unverified` (website-
// fallback / manual review) rather than being force-matched.
//
// ZERO coupling to rfb/dental. Uses global fetch (Node 18+); tests inject
// a stub via __setBrregFetchForTesting (no real network in the suite).

// ── Injectable fetch (test seam, mirrors init.__setDbForTesting) ─────
type FetchLike = (url: string, init?: unknown) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

let _injectedFetch: FetchLike | null = null;

/** Test-only: override the fetch used for Brreg calls. Pass null to clear. */
export function __setBrregFetchForTesting(fn: FetchLike | null): void {
  _injectedFetch = fn;
}
function resolveFetch(override?: FetchLike): FetchLike {
  if (override) return override;
  if (_injectedFetch) return _injectedFetch;
  // Global fetch (Node 18+ / the lokal runtime). Cast: the DOM lib's
  // Response is structurally compatible with the slice we use.
  return ((globalThis as unknown as { fetch: FetchLike }).fetch) as FetchLike;
}

const BRREG = "https://data.brreg.no/enhetsregisteret/api/enheter";
const UA = "SkjerBot/0.1 (+https://skjer.org/bot; Brreg-verifier)";

// Experience-plausible NACE prefixes (SN2025) — ported from brreg-verify.mjs.
//
// Farm / food / drink families added 2026-09-29 (owner decision: A2A
// daniel-responses/2026-09-29-live-svar-backup-b9-cs-laas.md, B19 — «Ja du
// kan gjøre det … overlapp med rfb profiler … det gjør ingenting»). WHY:
// since the catalog was scoped to gårdssalg + mat/drikke (A2A dev-request
// 2026-09-18-opplevagent-skop-katalogen-til-gardssalg-og-drikke, lokal
// #880/#934), the providers the catalog actually wants are farms, dairies,
// bakeries, breweries, cideries, distilleries — and NONE of their NACE codes
// were on this tourism-only list, so the accept gate in classifyProvider()
// (`best.sim >= 0.6 && naceOk(best.nace)`) could never return
// verified_active for them, however exact the name match. The 2026-09-28
// fleet audit (A2A audit-reports/2026-09-28-flaategjennomgang.md, N3) found
// 863/902 mat_drikke experience rows stuck in needs_review, with this list
// one of the two named causes (the other was the #934 scope-SQL bug).
//
// PREFIX SEMANTICS. naceOk() is `kode.startsWith(p)` against Brreg's
// `naeringskode1.kode`, which is the 5-digit Norwegian subclass "NN.NNN"
// (e.g. "01.410", "10.510", "11.050" — the SAME format
// GARDSSALG_NACE_PRODUCER_TYPE in routes/opplevelser.ts and the rfb
// BRREG_NACE_ALLOWLIST in routes/admin-agents.ts key on). So "01.4" matches
// exactly SN group 01.4 (subclasses 01.41x–01.49x) and nothing else — a
// "NN.N" prefix can never bleed into a sibling group because the first digit
// after the dot IS the group digit. Deliberately NOT a bare "01." (would
// admit 01.6 agricultural contract/support services and 01.7 hunting) and
// NOT 46.x/47.x (wholesale/retail: a shop sharing a farm's name is exactly
// the wrong-entity match this gate exists to refuse). Group contents below
// are NACE Rev. 2.1 / SN2025 as best verifiable offline (the repo holds no
// SN2025 code table); division 01/10/11 group boundaries are unchanged from
// SN2007, which is what the prefix choice actually depends on:
//   - "01.1" non-perennial crops (vegetables, potatoes, cereals) — gårdsbruk
//   - "01.2" perennial crops, incl. 01.210 grapes (Hebnes Vingård's own code,
//             see GARDSSALG_NACE_PRODUCER_TYPE) and fruit/berries
//   - "01.3" plant propagation (planteskoler — a real gårdssalg type)
//   - "01.4" animal husbandry (melk/storfe/sau/gris/fjørfe, 01.41x–01.49x)
//   - "01.5" mixed farming (01.500)
//   - "10."  the WHOLE food-manufacturing division (slakteri 10.1, fisk 10.2,
//             frukt/saft 10.3, meieri/ysteri 10.5, mølle 10.6, bakeri 10.7,
//             øvrig 10.8). Known over-reach: 10.9 animal feed — tolerated,
//             the ≥0.6 name gate still has to pass first.
//   - "11.0" the whole beverages group (11.010 destilleri … 11.050 bryggeri —
//             the GARDSSALG_NACE_PRODUCER_TYPE set — plus malt and mineralvann/
//             brus; division 11 has no group other than 11.0).
const NACE_ALLOW = [
  "50.10",
  "55.20", "55.30",
  "77.21",
  "79.11", "79.12",
  "90.0",
  "91.21",
  "93.11", "93.13", "93.19", "93.21",
  "93.29",
  "49.34",
  "49.39",
  // Farm / food / drink — B19 2026-09-29, see block comment above.
  "01.1", "01.2", "01.3", "01.4", "01.5",
  "10.",
  "11.0",
];

export const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

const norm = (s: string): string =>
  (s || "")
    .toLowerCase()
    .replace(/\b(as|asa|enk|ans|sa|da)\b/g, "")
    .replace(/[^a-z0-9æøå ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The name-match threshold of the Brreg enrichment accept gate
 * (classifyProvider below). Exported so the gårdssalg self-registration Brreg
 * gate and duplicate check (services/gardssalg-self-register.ts) use the same
 * number instead of a copy.
 */
export const BRREG_NAME_SIMILARITY_MIN = 0.6;

export function nameSimilarity(a: string, b: string): number {
  const A = new Set(norm(a).split(" ").filter(Boolean));
  const B = new Set(norm(b).split(" ").filter(Boolean));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / Math.min(A.size, B.size); // token-overlap (containment)
}

const naceOk = (kode?: string): boolean =>
  !!kode && NACE_ALLOW.some((p) => kode.startsWith(p));

// Active = not bankrupt, not under liquidation/compulsory dissolution and
// not deleted. (brreg-verify.mjs used the first three flags; `slettedato`
// set ⇒ deleted ⇒ inactive, also handled here per the task's Glaciertour
// exclusion requirement.)
interface BrregEntity {
  organisasjonsnummer?: string;
  navn?: string;
  konkurs?: boolean;
  underAvvikling?: boolean;
  underTvangsavviklingEllerTvangsopplosning?: boolean;
  slettedato?: string | null;
  naeringskode1?: { kode?: string };
  forretningsadresse?: { kommune?: string };
}
const isActive = (e: BrregEntity): boolean =>
  !e.konkurs &&
  !e.underAvvikling &&
  !e.underTvangsavviklingEllerTvangsopplosning &&
  !e.slettedato;

async function brregByName(name: string, fetchImpl: FetchLike): Promise<BrregEntity[]> {
  const url = `${BRREG}?navn=${encodeURIComponent(name)}&size=5`;
  const res = await fetchImpl(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  if (!res.ok) return [];
  const j = (await res.json()) as { _embedded?: { enheter?: BrregEntity[] } } | null;
  return j?._embedded?.enheter ?? [];
}

// ── Classification ───────────────────────────────────────────────────
export type BrregClass = "verified_active" | "inactive" | "unverified";

export interface ProviderInput {
  name: string;
  kommune?: string | null;
}

export interface BrregVerdict {
  provider_name: string;
  classification: BrregClass;
  org_nr: string | null;
  brreg_verified: 0 | 1;
  brreg_active: 0 | 1 | null;
  matched_navn?: string | null;
  naeringskode?: string | null;
  match_confidence?: "high" | "medium" | null;
  /** True when >=2 Brreg candidates share the provider's (normalized) name AND kommune could not disambiguate the best-scoring one — either its kommune doesn't match the provider's (reason `name_collision_kommune_mismatch`) or the kommune is missing on the provider row or on that entity, so it is UNKNOWN rather than a match (reason `name_collision_kommune_unknown`). Accept was refused rather than risk matching the WRONG entity (see the name_collision branch in classifyProvider()). A single name hit never sets this. */
  name_collision: boolean;
  reason: string;
}

/**
 * Resolve ONE provider → a Brreg verdict. Ported from brreg-verify.mjs's
 * `verify()` (the name-search + dual-gate path; the website-orgnr fallback
 * in the .mjs was truncated, so a no-confident-match here yields
 * `unverified` for website-fallback / manual review downstream).
 *
 * Classes:
 *   - verified_active : confident Brreg match AND entity active
 *   - inactive        : confident Brreg match BUT slettet / konkurs / avvikling
 *   - unverified      : no confident name match (brreg_verified=0)
 */
export async function classifyProvider(
  provider: ProviderInput,
  opts: { fetchImpl?: FetchLike } = {}
): Promise<BrregVerdict> {
  const fetchImpl = resolveFetch(opts.fetchImpl);
  const candidates = await brregByName(provider.name, fetchImpl);

  let best: { e: BrregEntity; sim: number; nace?: string; kommuneOk: boolean } | null = null;
  let bestScore = 0;
  for (const e of candidates) {
    const sim = nameSimilarity(provider.name, e.navn || "");
    const nace = e.naeringskode1?.kode;
    const kommuneOk =
      !provider.kommune ||
      !e.forretningsadresse?.kommune ||
      norm(provider.kommune) === norm(e.forretningsadresse.kommune);
    // Accept gate: strong name match AND plausible NACE (kommune is a tiebreaker).
    const score = (sim >= BRREG_NAME_SIMILARITY_MIN ? sim : 0) * (naceOk(nace) ? 1 : 0.2) * (kommuneOk ? 1 : 0.7);
    if (score > bestScore) {
      bestScore = score;
      best = { e, sim, nace, kommuneOk };
    }
  }

  // Name-collision gate: multiple Brreg entities share (roughly) the same
  // name and the best-scoring candidate's kommune does NOT match the
  // provider's — kommune failed to disambiguate, so accepting the top hit
  // risks attaching data (phone/email/description) from the WRONG entity.
  // Refuse to guess: fall through to `unverified` instead of force-matching.
  //
  // A MISSING kommune (on the provider row, or on the best-scoring entity)
  // is UNKNOWN, not a match, once there are >=2 name hits: `kommuneOk` is
  // lenient (true when either side lacks kommune) so it can't disambiguate
  // anything, and the first name hit would otherwise win silently
  // (dev-request 2026-12-04-opplevagent-navnekollisjon-rader-uten-kommune).
  // A single name hit is unaffected.
  const collisionCandidates = candidates.filter((c) => nameSimilarity(provider.name, c.navn || "") >= BRREG_NAME_SIMILARITY_MIN);
  const kommuneUnknown = !!best && (!provider.kommune || !best.e.forretningsadresse?.kommune);
  if (collisionCandidates.length >= 2 && best && (best.kommuneOk === false || kommuneUnknown)) {
    return {
      provider_name: provider.name,
      classification: "unverified",
      org_nr: null,
      brreg_verified: 0,
      brreg_active: null,
      matched_navn: null,
      naeringskode: null,
      match_confidence: null,
      name_collision: true,
      reason: best.kommuneOk === false ? "name_collision_kommune_mismatch" : "name_collision_kommune_unknown",
    };
  }

  if (best && best.sim >= BRREG_NAME_SIMILARITY_MIN && naceOk(best.nace)) {
    const active = isActive(best.e);
    return {
      provider_name: provider.name,
      classification: active ? "verified_active" : "inactive",
      org_nr: best.e.organisasjonsnummer ?? null,
      brreg_verified: 1,
      brreg_active: active ? 1 : 0,
      matched_navn: best.e.navn ?? null,
      naeringskode: best.nace ?? null,
      match_confidence: best.sim >= 0.85 && best.kommuneOk ? "high" : "medium",
      name_collision: false,
      reason: active ? "ok" : "matched_but_inactive",
    };
  }

  // No plausible name match → unverified (website-fallback / manual review).
  return {
    provider_name: provider.name,
    classification: "unverified",
    org_nr: null,
    brreg_verified: 0,
    brreg_active: null,
    matched_navn: null,
    naeringskode: null,
    match_confidence: null,
    name_collision: false,
    reason: "no_confident_brreg_match",
  };
}
