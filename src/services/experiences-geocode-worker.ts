// ─── Experiences Geocode Worker — dev-request 2026-07-04-opplevagent-naer-meg-geosok
// (item 1 of 4, 2026-07-10) ──────────────────────────────────────────────
//
// Backend Kartverket-based geocoding worker for the experiences vertical.
// Mirrors src/services/dental-geocode-worker.ts's pattern (idempotent SQL
// work-queue, injectable fetch/sleep deps for tests, try/catch-per-row so
// one bad record never crashes the tick) but adds a second tier: unlike
// dental_agents (each row IS an address-bearing entity), the experiences
// vertical is harvest-first — `experiences` rows often have no provider_id
// yet, and even when they do, an experience has no address of its own; its
// location comes from its provider. So this worker runs FOUR steps per
// tick, in order:
//
//   Step A — geocode experience_providers' street addresses via the
//            Kartverket adresse-API 4-step retry ladder (reusing
//            geocodeOne/kartverketQuery/transliterate/stripHouseLetterSuffix
//            from dental-geocode-worker.ts — those helpers are already
//            generic, taking plain address/postnummer/poststed strings),
//            then the kommune-scoped address query and the Stedsnavn tier.
//            Rotates (geocode_attempted_at) and parks after
//            AGENTS_GEOCODE_MAX_ATTEMPTS, and only ever lifts a row.
//   Step D — for providers with no point at all (Step A's no_match, or no
//            address), fall back to a kommune/fylke-centroid
//            lookup via geocodingService, tagged geocode_confidence=
//            'approximate' so the profile page can render it honestly
//            (added 2026-07-12, dev-request gardssalg-go-live-gate slice 3
//            — rural gårdssalg addresses often never resolve via the
//            adresse-API even though the kommune is known).
//   Step B — propagate a just-(or previously-)geocoded provider's REAL
//            address-precision lat/lon down to any of its experiences that
//            don't have a location yet (geo_precision='address'). Step D's
//            approximate fallback is deliberately excluded from this
//            propagation (see Step B's own comment below) — geo_precision=
//            'address' is the near-me search honesty rule (formatDistanceLabel(),
//            discoverExperiences()'s radius filter/sort all trust it to mean
//            a real street address).
//   Step C — for experiences that still have no location (unmatched to a
//            provider, or matched to a provider whose address geocoding
//            failed / is still pending), fall back to a kommune-centroid
//            lookup via geocodingService (geo_precision='kommune'). This
//            hits the Kartverket Stedsnavn API (not the adresse API), which
//            geocodingService already caches in-memory — cheap, and the
//            kommune namespace is small (~360) so it converges fast.
//   Step C2 — a stored kommune point that is another place with the same name
//            is replaced by the register's point (misplacedExperiences(), the
//            rule the distance search uses). Old and new point are logged in
//            experience_kommune_point_audit.
//
// Disable via env var RFB_DISABLE_EXPERIENCES_GEOCODE=1 (used in tests / dev).
// Gated in src/index.ts by ENABLE_EXPERIENCES=1 as well (no point ticking
// against a DB handle that isn't open).

import { randomUUID } from "node:crypto";
import { getDb } from "../database/db-factory";
import { misplacedExperiences } from "./experience-store";
import {
  geocodeOne,
  type GeocodeDeps,
} from "./dental-geocode-worker";
import { geocodingService } from "./geocoding-service";
import { AGENTS_GEOCODE_MAX_ATTEMPTS } from "./agents-geocode-worker";
import { isPlausibleNorwayCoord, NORWAY_BBOX } from "./geo-distance";
import { getJobLastCompletedAt, markJobCompleted, shouldSkipRecentRun } from "./boot-job-gate";
import { gardssalgEnkAddressHiddenSql } from "./gardssalg-enk-address";

/** serverheng slice 5: Step 0 (bbox repair) runs daily, not every tick. */
export const EXPERIENCES_BBOX_REPAIR_JOB = "experiences-geocode-bbox-repair";
export const EXPERIENCES_BBOX_REPAIR_MIN_INTERVAL_HOURS = 24;

const VERTICAL = "experiences";
/** Between two rows in Step F, as geocodeOne() waits between its own calls. */
const KARTVERKET_PAUSE_MS = 350;

// ── Fase 1b — is this free text actually an address? ─────────────────
// dev-request 2026-07-25-reisesok-korridor-discovery-og-naerhetssok.
//
// `experiences.meeting_point` is free text written for humans. Measured
// examples range from a real address ("Sjøgata 21, 8006 Bodø") to things that
// are not addresses at all ("ved brygga", "vi henter deg på hotellet",
// "oppmøte 30 min før avgang"). Feeding the second kind to Kartverket's
// adresse-API is exactly the class of confident-wrong-point bug Fase 0 spent
// its whole budget killing, so this is deliberately strict and refuses far
// more than it accepts: a street-ish word followed by a house number is the
// ONLY shape we accept, and a leading "oppmøte:"-style label is stripped
// first. When in doubt we return null and the row stays at kommune precision —
// an honest coarse position beats a precise wrong one.
// Review follow-up 5 — words that take a number but are NOT a street.
// The adresse-API is strictly conjunctive, so these false accepts returned 0
// hits and never wrote a wrong point; the reason to reject them up front is
// that they were the volume amplifier for B2 (13 of 29 adversarial inputs
// accepted → 13 futile requests per pass). Post boxes are the important class:
// «Postboks 123, 0150 Oslo» is a real postal address and NOT a location.
const NON_STREET_HEAD = /^(postboks|postbox|p\.?\s?b\.?|boks|bygg|byggetrinn|sal|rom|inngang|port|kai|spor|plattform|gate\s?nr|rv|fv|ev|e)$/i;

// Monotonic ms stamps for the rotation keys of Step A and Step F (review B2). datetime('now')
// is 1-second granular, so a whole batch would collapse to a single value and
// the ORDER BY would fall back to the `id` tiebreaker — reinstating exactly
// the "same rows every tick" defect the stamp exists to fix. Same helper shape
// as agents-geocode-worker.ts's nextAttemptStamp().
let lastAttemptStampMs = 0;
function nextAttemptStamp(): string {
  const now = Date.now();
  lastAttemptStampMs = now > lastAttemptStampMs ? now : lastAttemptStampMs + 1;
  return new Date(lastAttemptStampMs).toISOString();
}

type StreetShapeCore = { street: string; postnummer: string | null; careOfMatch: boolean };

/**
 * Result of parseStreetShapeCore(). `ok: true` carries the same fields as the
 * old bare-object return. `ok: false` carries a `reason` so the two callers
 * can tell guard-2's specific failure ("postnummer_is_housenumber" — the
 * house number and the only postnummer-shaped token in the string are the
 * SAME digits, e.g. "Vinjevegen 1075" where 1075 is both the house number and
 * what the postnummer scan finds) apart from every other rejection ("other" —
 * NON_STREET_HEAD, the word-count cap, foreign-country, not street-shaped at
 * all, etc). Bug fix 2026-09-12 (post-deploy live verification of PR #854):
 * guard 2 used to return a bare `null` indistinguishable from every other
 * guard, so a genuine street address whose house number simply happens to be
 * 4 digits (and therefore collides with the postnummer scan) was rejected
 * OUTRIGHT by parseStreetShapeWithoutPostnummer() too — even though this
 * collision means "there is no genuine postnummer here", exactly the
 * condition that function already treats as a green light to try the
 * kommune-fallback tier for every OTHER "postnummer absent" row.
 */
type StreetShapeCoreResult =
  | { ok: true; street: string; postnummer: string | null; careOfMatch: boolean }
  | { ok: false; reason: "postnummer_is_housenumber"; street: string }
  | { ok: false; reason: "other" };

/**
 * Guards 1+2 against a SINGLE comma segment: does it have the shape of a
 * Norwegian street address ("<name…> <number><optional letter>"), and is
 * that name not itself a NON_STREET_HEAD / longer than 3 words? Factored out
 * of parseStreetShapeCore() (dev-request
 * 2026-09-12-opplevagent-gaardsnavn-foran-gateadressen) so
 * parseStreetShapeWithoutPostnummer() can run it against MULTIPLE segments in
 * order — a farm/place name segment before the real street line ("Nedre
 * Røhne Gård, Jernbanegata 287") — while parseAddressLike() keeps testing
 * only `parts[0]`, unchanged. Returns null on ANY guard failure (no
 * street-shape match, NON_STREET_HEAD, or >3 name words); guard 3
 * (postnummer-collision) and guard 4 (foreign-country) are downstream of
 * this and unchanged — they still apply to whichever segment this function
 * picks, exactly as before for `parts[0]`.
 */
function evaluateSegmentStreetShape(
  segment: string
): { street: string; numberPart: string } | null {
  // "<name…> <number><optional letter>" — the shape of a Norwegian street
  // address. The name part must contain a letter and must not itself be the
  // postnummer segment.
  const streetMatch = segment.match(/^([\p{L}][\p{L}\s.'’-]{1,40}?)\s+(\d{1,4}\s?[A-Za-z]?)$/u);
  if (!streetMatch) return null;
  const namePart = streetMatch[1].trim();
  const numberPart = streetMatch[2].replace(/\s+/g, "");
  const street = `${namePart} ${numberPart}`;

  // Review follow-up 5, guard 1: reject heads that take a number but are not a
  // street — «Postboks 123», «P.b. 22», «Kai 4», «Bygg 3», «Sal 2», «Rom 12»,
  // «Inngang 2», «Rv 7». Compared on the LAST word of the name part, so
  // «Nedre Postboks» is rejected but «Postboksgata» (a real street) is not.
  const headWord = namePart.split(/\s+/).pop() || "";
  if (NON_STREET_HEAD.test(headWord)) return null;

  // Guard 2 (word count) is checked BEFORE guard 3 (postnummer collision) in
  // the caller — bug fix 2026-09-12: «Gården vår i Vestre Slidre 2966» must
  // be rejected as prose regardless of guard 3's collision check, since it
  // fires for BOTH reasons simultaneously (5-word name part AND its trailing
  // number collides with the postnummer scan) and the caller-visible "why"
  // has to be the prose rejection, not the (also true, but not the relevant)
  // collision one — see parseStreetShapeWithoutPostnummer()'s doc comment
  // below. A street name is at most a few words: «Gården vår i Vestre
  // Slidre» is prose; a real Norwegian street name is 1-3 words («Nedre
  // Slottsgate», «Kong Oscars gate»).
  if (namePart.split(/\s+/).length > 3) return null;

  return { street, numberPart };
}

/**
 * Shared core for parseAddressLike() and parseStreetShapeWithoutPostnummer()
 * (dev-request 2026-09-12-opplevagent-gateadresse-uten-postnummer). Runs
 * every guard parseAddressLike() has always run — delabel, care-of strip,
 * street-shape regex, NON_STREET_HEAD, name-word-count cap, "number is
 * secretly the postnummer", foreign-country check — MINUS the final
 * postnummer-required guard, which is the ONE guard the two functions
 * disagree on. Factored out so they can never drift apart on what counts as
 * "street-shaped and not obviously bogus" (both are still governed by the
 * exact same acceptance logic for everything up to that point).
 *
 * `opts.trySubsequentSegments` (dev-request
 * 2026-09-12-opplevagent-gaardsnavn-foran-gateadressen, parseStreetShapeWithoutPostnummer()
 * ONLY — parseAddressLike() never passes this, so it keeps testing `parts[0]`
 * alone, byte-identical to before): when `parts[0]` does not have street
 * shape (evaluateSegmentStreetShape() rejects it), try each SUBSEQUENT comma
 * segment in order — same guards, same function — and use the first one that
 * does. "Nedre Røhne Gård, Jernbanegata 287" -> parts[0] "Nedre Røhne Gård"
 * fails (no trailing number); parts[1] "Jernbanegata 287" passes and becomes
 * `street`. The segment(s) before the matched one are simply not looked at
 * again — they are never written back into `adresse` (that text is real,
 * useful information for visitors) and never appear in the Kartverket query
 * built from `street`. Guard 3 (postnummer-collision) and guard 4
 * (foreign-country) below still apply only to the ONE segment that matched
 * guards 1+2, exactly as they always applied to `parts[0]`.
 */
function parseStreetShapeCore(
  meetingPoint: string | null | undefined,
  opts: { trySubsequentSegments?: boolean } = {}
): StreetShapeCoreResult {
  const raw = (meetingPoint || "").trim();
  if (!raw || raw.length > 120) return { ok: false, reason: "other" };

  // Drop a leading label ("Oppmøte: …", "Møtested: …"). Bounded to a SHORT
  // single word plus an optional qualifier so it cannot eat a real place name:
  // «Oslo S: spor 12, 0154 Oslo» used to be delabelled to «spor 12» and then
  // parsed as a street (review follow-up 5). A label is a word like «Oppmøte»,
  // «Møtested», «Sted», «Adresse» — not an arbitrary ≤20-char prefix.
  const delabelled = raw.replace(/^(oppm(ø|o)te|m(ø|o)tested|m(ø|o)teplass|sted|adresse|hvor)\s*:\s*/i, "");

  // dev-request 2026-09-11 fix 2 — "c/o <name>, " / "v/ <name>, " prefix.
  // "c/o Josef Flatlandsmo, Åbyfaret 12B" names a CARE-OF recipient before the
  // real street line. Left in place, parts[0] below is the person's name (no
  // trailing number), so the street shape test never even sees the real
  // address one comma over — measured live: ~46 of 50 sampled backlog rows
  // misclassified as place names this way. Stripped from the string BEFORE
  // the comma split (not just parts[0] swapped out) so every downstream
  // guard — postnummer scan, NON_STREET_HEAD, foreign-country check, length
  // caps — sees the address exactly as if the care-of segment had never been
  // there. `<name>` is free text up to the next comma, per spec.
  const careOfMatch = delabelled.match(/^(?:c\s?\/\s?o|v\s?\/)\s+[^,]+,\s*/i);
  const addressPart = careOfMatch ? delabelled.slice(careOfMatch[0].length) : delabelled;

  const parts = addressPart.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return { ok: false, reason: "other" };

  // A 4-digit group anywhere in the string is a postnummer candidate. Guarded
  // against year-like numbers by requiring it to be followed by a word (the
  // poststed) or to end the string, and to not be part of a longer number.
  const postMatch = addressPart.match(/(?:^|[\s,])(\d{4})(?=[\s,]|$)/);
  const postnummer = postMatch ? postMatch[1] : null;

  // Guards 1+2, against parts[0] alone (parseAddressLike()'s unchanged
  // behavior), or against each part in order until one matches
  // (parseStreetShapeWithoutPostnummer() only).
  const candidateParts = opts.trySubsequentSegments ? parts : [parts[0]];
  let matched: { street: string; numberPart: string } | null = null;
  for (const part of candidateParts) {
    matched = evaluateSegmentStreetShape(part);
    if (matched) break;
  }
  if (!matched) return { ok: false, reason: "other" };
  const { street, numberPart } = matched;

  // Guard 3: the "house number" must not BE the postnummer. «Gården vår i
  // Vestre Slidre 2966» parsed as street «Gården vår i Vestre Slidre» + number
  // 2966, with 2966 simultaneously read as the postnummer — a whole sentence
  // masquerading as an address (caught by guard 2 above before this even
  // runs). Bug fix 2026-09-12: this ALSO fires for a genuine street address
  // whose house number simply happens to be 4 digits — "Vinjevegen 1075" —
  // because the postnummer-scan regex above finds that SAME trailing number
  // token. That is a real address, not prose, so this returns a discriminated
  // `postnummer_is_housenumber` result instead of a bare rejection:
  // parseAddressLike() still treats it as an unconditional reject (unchanged
  // behavior — every existing test result stays byte-identical), but
  // parseStreetShapeWithoutPostnummer() can recognise "the ONLY postnummer
  // candidate here is actually the house number" as equivalent to "there is
  // no genuine postnummer" and rescue the row into the kommune-fallback tier.
  if (postMatch && numberPart.replace(/[^\d]/g, "") === postMatch[1]) {
    return { ok: false, reason: "postnummer_is_housenumber", street };
  }

  // Guard 4: an explicitly FOREIGN address. «Vestergade 5, 8000 Aarhus,
  // Danmark» is perfectly address-shaped and its 8000 is a valid Norwegian
  // postnummer too (Trondheim) — the only signal that it is not ours is the
  // country. Kartverket only knows Norway, so this would silently place a
  // Danish meeting point in Trøndelag if the numbers happened to line up.
  if (/\b(danmark|denmark|sverige|sweden|finland|island|iceland|deutschland|germany|tyskland|nederland|holland|storbritannia|england|scotland|skottland)\b/i.test(addressPart)) {
    return { ok: false, reason: "other" };
  }

  return { ok: true, street, postnummer, careOfMatch: !!careOfMatch };
}

export function parseAddressLike(
  meetingPoint: string | null | undefined
): { street: string; postnummer: string | null } | null {
  const core = parseStreetShapeCore(meetingPoint);
  // Every non-ok outcome — including the new "postnummer_is_housenumber"
  // discriminated reason — maps to null here exactly as a bare `null` return
  // always did: guard 3 above always rejected this case outright for
  // parseAddressLike(), so this is unchanged behavior, not a new rule.
  if (!core.ok) return null;

  // A street with no postnummer anywhere is too weak: "Storgata 5" exists in
  // dozens of kommuner and geocodeOne would happily return the first one.
  // EXCEPT when a care-of prefix was stripped above: "c/o <name>," / "v/
  // <name>," is a specific, named-individual signal a bare street name is
  // not, and every caller of this function already knows the row's own
  // kommune — the disambiguation the postnummer exists for is available from
  // context instead. Existing bare-street rejections (no prefix) are
  // unaffected — "Storgata 5" alone is still refused.
  if (!core.postnummer && !core.careOfMatch) return null;

  return { street: core.street, postnummer: core.postnummer };
}

/**
 * dev-request 2026-09-12-opplevagent-gateadresse-uten-postnummer. Measured
 * 2026-09-12: rows like "Brennerivegen 10" (kommune Løten), "Havsjøveien 309"
 * (kommune Røros) are street-shaped and pass every guard above EXCEPT the
 * final postnummer-required one — parseAddressLike() rejects them and they
 * get misclassified as place names, routed to the Stedsnavn tier, which
 * never matches a street address. This is the "same match, minus the
 * postnummer requirement" twin of parseAddressLike(): it returns the parsed
 * street ONLY when a missing postnummer (and no care-of prefix) is the SOLE
 * reason parseAddressLike() would reject — never a looser matcher. If a
 * postnummer WAS found, or a care-of prefix WAS present, parseAddressLike()
 * already accepts (or rejects for an unrelated reason) and this function
 * must not double-handle it, so both return null in that case.
 *
 * Bug fix 2026-09-12 (post-deploy live verification of PR #854): a
 * `postnummer_is_housenumber` core result — guard 3's "the house number
 * happens to collide with the only postnummer-shaped token in the string"
 * case, e.g. "Vinjevegen 1075" — is ALSO treated as "no genuine postnummer",
 * the same green light as the core simply finding no 4-digit group at all.
 * That collision is the sole thing wrong with the row, and it isn't a real
 * postnummer, so this rescues it into the kommune-fallback tier exactly like
 * any other missing-postnummer street address. Every other rejection reason
 * ("other" — prose, NON_STREET_HEAD, foreign-country, not street-shaped)
 * still returns null here, unchanged.
 *
 * dev-request 2026-09-12-opplevagent-gaardsnavn-foran-gateadressen: passes
 * `trySubsequentSegments: true` to the shared core — the ONE behavioral
 * difference this dev-request adds on top of the above. "Nedre Røhne Gård,
 * Jernbanegata 287" has no street shape in `parts[0]` ("Nedre Røhne Gård" —
 * no trailing house number) but does in `parts[1]` ("Jernbanegata 287");
 * parseAddressLike() is never called with this option and so still tests
 * `parts[0]` alone, unchanged.
 */
export function parseStreetShapeWithoutPostnummer(
  meetingPointOrAddress: string | null | undefined
): { street: string } | null {
  const core = parseStreetShapeCore(meetingPointOrAddress, { trySubsequentSegments: true });
  if (!core.ok) {
    if (core.reason === "postnummer_is_housenumber") return { street: core.street };
    return null;
  }
  if (core.postnummer || core.careOfMatch) return null;
  return { street: core.street };
}

// ─── Kommune-disambiguated address fallback — dev-request 2026-09-12-
// opplevagent-gateadresse-uten-postnummer ───────────────────────────────────
// 22-23 of 43 sampled backlog rows shaped like parseStreetShapeWithoutPostnummer()
// above ARE resolvable via Kartverket's address search when the row's OWN
// `kommune` column is passed as `kommunenavn` disambiguation instead of a
// postnummer — Kartverket's address index accepts a kommunenavn filter, and a
// bare street name is often unique WITHIN one kommune even though it exists
// in dozens nationally (exactly the ambiguity parseAddressLike() itself
// refuses to guess through). dental-geocode-worker.ts's geocodeOne()/
// kartverketQuery() cannot express "kommunenavn instead of postnummer" or
// "tell me if there's more than one hit" (always treffPerSide=1) and must NOT
// be changed (other verticals depend on its exact behavior) — so this is a
// small, LOCAL query helper, never imported elsewhere. Same URL base, 8s
// timeout, User-Agent and swallow-all-errors-to-empty discipline as
// kartverketQuery().
const KARTVERKET_ADRESSE_BASE = "https://ws.geonorge.no/adresser/v1/sok";

export type KartverketAddressHit = {
  lat: number;
  lng: number;
  adressekode: string | number | null;
  postnummer: string | null;
  poststed: string | null;
  /**
   * Bug fix 2026-09-12 (post-deploy live verification of PR #854): the house
   * number and its optional letter suffix, e.g. `nummer: 10, bokstav: null`
   * for "Brennerivegen 10" or `nummer: 69, bokstav: "A"` for "Brennerivegen
   * 69A". `adressekode` identifies the STREET, not an individual address
   * point — Kartverket's own live response for "Brennerivegen 10" scoped to
   * kommune Løten returns 4 hits (house numbers 10, 100, 69A, 69B) ALL sharing
   * one `adressekode`, so pickUnambiguousKartverketHit() needs `nummer`/
   * `bokstav` to filter down to the house number actually requested BEFORE
   * applying the adressekode/50m clustering check below.
   */
  nummer: number | null;
  bokstav: string | null;
  /** «Storgata» and «BODØ», for a caller that checks that the answer is the street and the kommune it asked for. */
  adressenavn: string | null;
  kommunenavn: string | null;
};

type RawKartverketAdresseResponse = {
  adresser?: Array<{
    representasjonspunkt?: { lat: number; lon: number };
    adressekode?: string | number | null;
    postnummer?: string | null;
    poststed?: string | null;
    nummer?: number | null;
    bokstav?: string | null;
    adressenavn?: string | null;
    kommunenavn?: string | null;
  }>;
};

function parseKartverketAddressHits(data: RawKartverketAdresseResponse): KartverketAddressHit[] {
  const raw = Array.isArray(data?.adresser) ? data.adresser : [];
  const hits: KartverketAddressHit[] = [];
  for (const a of raw) {
    const p = a?.representasjonspunkt;
    if (!p || typeof p.lat !== "number" || typeof p.lon !== "number") continue;
    hits.push({
      lat: p.lat,
      lng: p.lon,
      adressekode: a?.adressekode ?? null,
      postnummer: typeof a?.postnummer === "string" ? a.postnummer : null,
      poststed: typeof a?.poststed === "string" ? a.poststed : null,
      nummer: typeof a?.nummer === "number" ? a.nummer : null,
      bokstav: typeof a?.bokstav === "string" ? a.bokstav : null,
      adressenavn: typeof a?.adressenavn === "string" ? a.adressenavn : null,
      kommunenavn: typeof a?.kommunenavn === "string" ? a.kommunenavn : null,
    });
  }
  return hits;
}

async function fetchKartverketAddressHits(
  url: string,
  fetchImpl: typeof fetch
): Promise<{ hits: KartverketAddressHit[] }> {
  try {
    const res = await fetchImpl(url, {
      headers: { "User-Agent": "RFBBot/1.0 (https://rettfrabonden.com)" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { hits: [] };
    const data = (await res.json()) as RawKartverketAdresseResponse;
    return { hits: parseKartverketAddressHits(data) };
  } catch {
    return { hits: [] };
  }
}

/**
 * `street` scoped to `kommunenavn` via Kartverket's own kommunenavn filter —
 * the disambiguation a postnummer normally provides. treffPerSide=5 (not
 * dental-geocode-worker.ts's 1): the caller needs to know whether there is
 * MORE than one hit, not just the first. Never throws — any network/HTTP/
 * parse problem resolves to an empty hit list, same discipline as
 * kartverketQuery(): a failed probe is never evidence for anything.
 */
export async function queryKartverketByStreetAndKommune(
  street: string,
  kommunenavn: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ hits: KartverketAddressHit[] }> {
  const url =
    `${KARTVERKET_ADRESSE_BASE}?sok=${encodeURIComponent(`${street} ${kommunenavn}`)}` +
    `&kommunenavn=${encodeURIComponent(kommunenavn)}&treffPerSide=5&utkoordsys=4258`;
  return fetchKartverketAddressHits(url, fetchImpl);
}

/** Fallback for a `kommune` value that isn't a real Kartverket kommunenavn: plain free text, no kommunenavn param, letting Kartverket's own analyzer handle it. */
async function queryKartverketFreeTextAddress(
  query: string,
  fetchImpl: typeof fetch
): Promise<{ hits: KartverketAddressHit[] }> {
  const url = `${KARTVERKET_ADRESSE_BASE}?sok=${encodeURIComponent(query)}&treffPerSide=5&utkoordsys=4258`;
  return fetchKartverketAddressHits(url, fetchImpl);
}

/** Equirectangular approximation — fine at the <1km scale the 50m check below needs; no existing distance helper in this file to reuse. */
function metersBetween(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const meanLatRad = toRad((a.lat + b.lat) / 2);
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const x = dLng * Math.cos(meanLatRad);
  return Math.sqrt(x * x + dLat * dLat) * R;
}

type KommuneDisambiguationResult =
  | { status: "hit"; lat: number; lng: number; postnummer: string | null; poststed: string | null }
  | { status: "ambiguous" }
  | { status: "no_match" };

/**
 * Bug fix 2026-09-12 (post-deploy live verification of PR #854): the TARGET
 * house number (and optional single-letter suffix) actually requested, parsed
 * off the trailing "<digits><optional letter>" of `street` — the exact same
 * shape parseStreetShapeCore()'s own `streetMatch` regex already extracts
 * (e.g. "10" out of "Brennerivegen 10", "69A" out of "Brennerivegen 69A").
 * `street` is always constructed by this file in that shape, so a failed
 * match here (defensive only) falls back to "no filtering" in the caller.
 */
function parseTargetHouseNumber(street: string): { nummer: number; bokstav: string | null } | null {
  const m = street.trim().match(/(\d{1,4})\s?([A-Za-z]?)$/);
  if (!m) return null;
  return { nummer: parseInt(m[1], 10), bokstav: m[2] ? m[2].toUpperCase() : null };
}

/**
 * Accept only on an unambiguous hit for the REQUESTED house number. A
 * Norwegian `adressekode` identifies the STREET, not an individual address
 * point — Kartverket's live response for "Brennerivegen 10" scoped to
 * kommune Løten returns 4 hits (house numbers 10, 100, 69A, 69B) ALL sharing
 * one `adressekode`, and the old code (pre this fix) treated that as
 * ambiguous even though house number 10 has exactly one matching hit. So
 * `hits` is FIRST filtered down to those whose `nummer` (and `bokstav`,
 * case-insensitively — an absent/empty `bokstav` on either side matches only
 * an absent/empty one, never wildcarded) matches the house number parsed out
 * of `street`. Only THEN is the existing accept/ambiguous logic applied, to
 * the filtered set:
 *   - 0 filtered hits -> `no_match` (Kartverket found the street but not that
 *     exact house number — an honest miss, not ambiguity).
 *   - 1 filtered hit -> `hit`.
 *   - >1 filtered hits -> `hit` only if they all share one `adressekode` AND
 *     sit within 50m of each other (Kartverket sometimes returns
 *     near-duplicate records for the very same address point); otherwise
 *     `ambiguous` — never guessed at.
 * If `street`'s trailing number can't be parsed (should not happen — this
 * file always constructs `street` in that shape), filtering is skipped and
 * every hit is considered, matching the pre-fix behavior as a safety net.
 */
function pickUnambiguousKartverketHit(hits: KartverketAddressHit[], street: string): KommuneDisambiguationResult {
  const target = parseTargetHouseNumber(street);
  const candidates = target
    ? hits.filter((h) => {
        if (h.nummer !== target.nummer) return false;
        const hitLetter = (h.bokstav || "").trim().toUpperCase();
        const targetLetter = target.bokstav || "";
        return hitLetter === targetLetter;
      })
    : hits;

  if (candidates.length === 0) return { status: "no_match" };
  if (candidates.length === 1) {
    const h = candidates[0];
    return { status: "hit", lat: h.lat, lng: h.lng, postnummer: h.postnummer, poststed: h.poststed };
  }
  const codes = new Set(candidates.map((h) => (h.adressekode == null ? null : String(h.adressekode))));
  const sameCode = codes.size === 1 && candidates[0].adressekode != null;
  let allWithin50m = true;
  outer:
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      if (metersBetween(candidates[i], candidates[j]) > 50) { allWithin50m = false; break outer; }
    }
  }
  if (sameCode && allWithin50m) {
    const h = candidates[0];
    return { status: "hit", lat: h.lat, lng: h.lng, postnummer: h.postnummer, poststed: h.poststed };
  }
  return { status: "ambiguous" };
}

/**
 * The missing-postnummer resolution: kommunenavn-scoped query first, and
 * ONLY when that comes back with ZERO hits (the row's `kommune` value isn't
 * a real Kartverket kommunenavn) one plain free-text retry. At most 2
 * Kartverket calls total per row for this path.
 */
async function resolveMissingPostnummerViaKommune(
  street: string,
  kommune: string,
  fetchImpl: typeof fetch
): Promise<KommuneDisambiguationResult> {
  const scoped = await queryKartverketByStreetAndKommune(street, kommune, fetchImpl);
  if (scoped.hits.length > 0) return pickUnambiguousKartverketHit(scoped.hits, street);
  const freeText = await queryKartverketFreeTextAddress(`${street}, ${kommune}`, fetchImpl);
  return pickUnambiguousKartverketHit(freeText.hits, street);
}

/** «KARASJOHKA - KARASJOK» is one kommune with two names: each of them, in lower case. */
export function kommuneNames(s: string | null | undefined): string[] {
  return (s ?? "").toLowerCase().split(/\s+[-–/]\s+|\//).map((x) => x.trim()).filter(Boolean);
}

/**
 * Step F's look-up. With a postnummer (as good as always, see
 * parseAddressLike), the answer must be that street, that number, that
 * postnummer and the row's own kommune. The API's text search alone is not
 * enough: «Olavs gate 5» gives St. Olavs gate 5, and a number the street does
 * not have gives the ones that begin like it.
 */
async function findMeetingPoint(
  address: { street: string; postnummer: string | null },
  kommune: string | null,
  fetchImpl: typeof fetch
): Promise<KommuneDisambiguationResult> {
  const { street, postnummer } = address;
  if (!postnummer) return kommune ? resolveMissingPostnummerViaKommune(street, kommune, fetchImpl) : { status: "no_match" };
  const number = parseTargetHouseNumber(street);
  if (!number) return { status: "no_match" };
  const { hits } = await fetchKartverketAddressHits(
    `${KARTVERKET_ADRESSE_BASE}?sok=${encodeURIComponent(street)}&nummer=${number.nummer}&postnummer=${postnummer}&treffPerSide=50&utkoordsys=4258`,
    fetchImpl
  );
  const plain = (s: string | null) => (s ?? "").toLowerCase().replace(/[.'’-]/g, " ").replace(/\s+/g, " ").trim();
  const name = plain(street.trim().replace(/\s*\d{1,4}\s?[A-Za-z]?$/, ""));
  const own = kommuneNames(kommune);
  return pickUnambiguousKartverketHit(
    hits.filter((h) =>
      plain(h.adressenavn) === name && h.postnummer === postnummer &&
      (own.length === 0 || kommuneNames(h.kommunenavn).some((n) => own.includes(n)))),
    street
  );
}

/**
 * True for a row whose `meeting_point` is a whole street address with its
 * source on record (experience-meeting-point-fact.ts): the place the provider
 * sends guests to. It goes before the provider's own address, which can be an
 * office somewhere else: Steps B and E leave the row alone, Step F looks it up.
 */
const GUEST_ADDRESS_SQL = `COALESCE(e.meeting_point GLOB '*[0-9A-Za-z], [0-9][0-9][0-9][0-9] *'
              AND CASE WHEN json_valid(e.content_field_evidence)
                       THEN json_extract(e.content_field_evidence, '$.meeting_point') END IS NOT NULL, 0)`;

// ─── Step A's provider ladder (Geokoding fase 1, 2026-12-06) ─────────────

type ProviderLadderRow = {
  id: string;
  adresse: string;
  postnummer: string | null;
  poststed: string | null;
  kommune: string | null;
  kommunenummer: string | null;
  lat: number | null;
  geocode_confidence: string | null;
  geocode_attempts: number | null;
};

type ProviderLiftCounter =
  | "providers_high"
  | "providers_medium"
  | "providers_low"
  | "providers_sted_fallback"
  | "providers_kommune_fallback_upgraded"
  | "providers_postal_mismatch";

type ProviderLift = {
  lat: number;
  lng: number;
  source: string;
  confidence: "high" | "medium" | "low" | "sted";
  /** Fills the row's postnummer/poststed only where empty (kommune tier); never replaces. */
  postnummer?: string | null;
  poststed?: string | null;
  counter: ProviderLiftCounter;
};

/**
 * Quality order of experience_providers.geocode_confidence, worst first. A
 * point may only replace the stored one when its rank is strictly higher —
 * the no-downgrade rule. NULL and 'no_match' (no point) rank lowest; a value
 * this worker does not write ranks with 'high', so it is never overwritten.
 */
const PROVIDER_CONFIDENCE_RANK: Record<string, number> = {
  no_match: 0, approximate: 1, sted: 2, low: 3, medium: 4, high: 5,
};
export function providerLiftRank(confidence: string | null | undefined): number {
  if (confidence == null) return 0;
  return PROVIDER_CONFIDENCE_RANK[confidence] ?? PROVIDER_CONFIDENCE_RANK.high;
}

/** Runs Step A's ladder for one row; the best corroborated point, or null. Never writes. */
async function runProviderLadder(
  row: ProviderLadderRow,
  deps: GeocodeDeps,
  stats: ExperiencesGeocodeResult
): Promise<ProviderLift | null> {
  const kommune = row.kommune && row.kommune.trim() ? row.kommune : null;
  const poststed = row.poststed ?? row.kommune ?? "";
  const parsed = parseAddressLike(row.adresse);

  // 1 + 2 — Kartverket adresse-API ladder, raw text first, then the cleaned street.
  const attempts: Array<[string, string]> = [[row.adresse, row.postnummer ?? ""]];
  if (parsed && parsed.street !== row.adresse.trim()) {
    attempts.push([parsed.street, parsed.postnummer ?? row.postnummer ?? ""]);
  }
  for (const [adresse, postnummer] of attempts) {
    const result = await geocodeOne(adresse, postnummer, poststed, deps);
    if (result.confidence === "no_match") continue;
    if (!isPlausibleNorwayCoord(result.lat, result.lng)) {
      // A geocoder answer that cannot be a Norwegian position is never written.
      stats.providers_implausible_rejected++;
      console.warn(
        `[experiences-geocode] rejected implausible coordinate for provider ${row.id}: ` +
        `${result.lat}/${result.lng} (${result.reason})`
      );
      continue;
    }
    return {
      lat: result.lat, lng: result.lng, source: "kartverket", confidence: result.confidence,
      counter: result.confidence === "high" ? "providers_high" : result.confidence === "medium" ? "providers_medium" : "providers_low",
    };
  }
  stats.providers_no_match++;

  // 3 — street-shaped: kommune-disambiguated address query (never Stedsnavn).
  const street = parsed?.street ?? parseStreetShapeWithoutPostnummer(row.adresse)?.street ?? null;
  if (street) {
    if (!kommune) return null;
    const kd = await resolveMissingPostnummerViaKommune(street, kommune, deps.fetchImpl ?? fetch);
    if (kd.status !== "hit" || !isPlausibleNorwayCoord(kd.lat, kd.lng)) return null;
    // The "Harstad pattern": a postnummer was already known and still missed.
    // The coordinate is written; the stored postnummer/poststed are left as
    // they are (never proven wrong, just unconfirmed) and only filled if empty.
    const hadStoredPostnummer = !!(row.postnummer && row.postnummer.trim());
    const postalMismatch = hadStoredPostnummer || !!parsed?.postnummer;
    return {
      lat: kd.lat, lng: kd.lng, source: "kartverket_kommune_fallback", confidence: "high",
      postnummer: hadStoredPostnummer ? row.postnummer : kd.postnummer,
      poststed: row.poststed && row.poststed.trim() ? row.poststed : kd.poststed,
      counter: postalMismatch ? "providers_postal_mismatch" : "providers_kommune_fallback_upgraded",
    };
  }

  // 4 — a place name: Stedsnavn scoped to the row's own kommune
  // (dev-request 2026-09-09-opplevagent-stedsetikett-poststed-og-kommunesentroide-kart, Skive 2).
  const sted = await geocodingService.geocodeStedInKommune(row.adresse, row.kommunenummer, row.kommune);
  if (!sted || !isPlausibleNorwayCoord(sted.lat, sted.lng)) return null;
  return {
    lat: sted.lat, lng: sted.lng, source: "stedsnavn_kommune", confidence: "sted",
    counter: "providers_sted_fallback",
  };
}

export type ExperiencesGeocodeResult = {
  providers_processed: number;
  providers_high: number;
  providers_medium: number;
  providers_low: number;
  providers_no_match: number;
  providers_kommune_fallback: number;
  providers_fallback_unresolved: number;
  /**
   * dev-request 2026-09-09-opplevagent-stedsetikett-poststed-og-
   * kommunesentroide-kart, Skive 2: rows whose place-name `adresse` (no house
   * number, so Step A/parseAddressLike() can't treat it as a street address)
   * resolved via Kartverket's Stedsnavn API scoped to the row's own kommune —
   * geocode_confidence='sted', a real (if approximate) point, distinct from
   * both a genuine street address and the coarser kommune-centroid fallback.
   */
  providers_sted_fallback: number;
  /**
   * dev-request 2026-09-12-opplevagent-gateadresse-uten-postnummer: Step A
   * (ladder step 3) rows that are street-shaped (parseStreetShapeWithoutPostnummer()) with
   * NO postnummer stored at all, resolved via the kommune-disambiguated
   * Kartverket address query instead of being misrouted to the Stedsnavn
   * tier. geocode_confidence='high', geocode_source=
   * 'kartverket_kommune_fallback' — the same address tier as Step A, just
   * reached via a kommune filter instead of a postnummer.
   */
  providers_kommune_fallback_upgraded: number;
  /**
   * dev-request 2026-09-12-opplevagent-gateadresse-uten-postnummer, the
   * "Harstad pattern": Step A's own geocodeOne() call already had a STORED
   * postnummer and still came back no_match (the stored postnummer disagrees
   * with Kartverket's index for that street). The kommune-disambiguated
   * retry (ladder step 3) resolved it anyway — the coordinate is written but the row's
   * already-stored postnummer/poststed are left untouched (never proven
   * wrong, just unconfirmed), so this is counted distinctly from
   * providers_kommune_fallback_upgraded above rather than silently folded
   * into it.
   */
  providers_postal_mismatch: number;
  /** Step A rows whose attempt counter reached AGENTS_GEOCODE_MAX_ATTEMPTS this tick (now parked). */
  providers_parked_now: number;
  /** Step A rows changed by someone else while the tick waited on Kartverket — write skipped. */
  providers_skipped_race: number;
  // 2026-08-25: a geocoder answer that cannot be a Norwegian position, refused
  // at the write instead of being stored (see Step A).
  providers_implausible_rejected: number;
  // Rows whose already-stored coordinate was impossible and has been cleared
  // so the normal ladder can resolve it properly (Step 0).
  providers_coords_reset: number;
  experiences_coords_reset: number;
  experiences_address_precision: number;
  experiences_kommune_precision: number;
  experiences_unresolved: number;
  /** Step C2 — kommune points that were another place's, now the register's. */
  experiences_kommune_point_repaired: number;
  /** Fase 1b — kommune-precision rows lifted to address precision this tick. */
  experiences_upgraded_to_address: number;
  /** Fase 1b — …of which came from a parseable `meeting_point`. */
  experiences_upgraded_from_meeting_point: number;
  /** Fase 1b — Step F rows whose meeting_point is not address-shaped (stamped, rotated). */
  meeting_point_not_addresslike: number;
  /** Fase 1b — Step F rows whose parsed address Kartverket could not find (stamped, rotated). */
  meeting_point_no_match: number;
  errors: number;
  duration_ms: number;
};

// Re-exported so callers/tests can inject the same deps shape used by
// dental-geocode-worker without importing that module directly.
export type { GeocodeDeps };

/**
 * Main tick. Runs Step A (provider address geocoding), Step D (provider
 * kommune/fylke-centroid fallback for providers Step A couldn't resolve at
 * address precision), Step B (propagate provider location -> experiences),
 * Step C (kommune-centroid fallback for experiences still unresolved), each
 * capped at `limit` rows so a large backlog can't runaway a single tick.
 */
export async function experiencesGeocodeTick(
  limit: number = 50,
  deps: GeocodeDeps = {},
  opts: { bboxRepairMinIntervalHours?: number } = {}
): Promise<ExperiencesGeocodeResult> {
  const start = Date.now();
  const db = getDb(VERTICAL);
  const stats: ExperiencesGeocodeResult = {
    providers_processed: 0,
    providers_high: 0,
    providers_medium: 0,
    providers_low: 0,
    providers_no_match: 0,
    providers_kommune_fallback: 0,
    providers_fallback_unresolved: 0,
    providers_sted_fallback: 0,
    providers_kommune_fallback_upgraded: 0,
    providers_postal_mismatch: 0,
    providers_parked_now: 0,
    providers_skipped_race: 0,
    providers_implausible_rejected: 0,
    providers_coords_reset: 0,
    experiences_coords_reset: 0,
    experiences_address_precision: 0,
    experiences_kommune_precision: 0,
    experiences_unresolved: 0,
    experiences_kommune_point_repaired: 0,
    experiences_upgraded_to_address: 0,
    experiences_upgraded_from_meeting_point: 0,
    meeting_point_not_addresslike: 0,
    meeting_point_no_match: 0,
    errors: 0,
    duration_ms: 0,
  };

  // ─── Step 0 — repair coordinates that cannot be Norwegian ──────────
  // Daniel, 2026-08-25: «har lagt med begge adressene på bildet. burde vært
  // lett å funnet selv, i stedet for å sette 0.0» — and he is right. Two
  // producers sat at lat 0 / lon 0 while their real street address was in
  // our own `adresse` column the whole time (and Kartverket resolves both on
  // the first query). Step A's gate below used to skip them, Step D stamped a
  // centroid that came back 0/0, and the row was then STUCK: every later step
  // keys on `lat IS NULL`, so a poisoned coordinate is never retried.
  //
  // This step is the way out. It clears any stored coordinate that cannot be
  // a Norwegian position, putting the row back in the normal ladder — Step A
  // will now geocode it from the address it already has. Self-healing: no
  // admin call, no manual SQL, and it also catches any future row that picks
  // up a bad coordinate from a source we don't control.
  const resetProviderCoords = db.prepare(
    `UPDATE experience_providers
        SET lat = NULL, lon = NULL, geocode_source = NULL, geocode_confidence = NULL,
            geocode_attempted_at = NULL, geocode_attempts = 0, updated_at = datetime('now')
      WHERE lat IS NOT NULL AND lon IS NOT NULL
        AND (lat NOT BETWEEN ${NORWAY_BBOX.minLat} AND ${NORWAY_BBOX.maxLat}
             OR lon NOT BETWEEN ${NORWAY_BBOX.minLon} AND ${NORWAY_BBOX.maxLon})`
  );
  const resetExperienceCoords = db.prepare(
    `UPDATE experiences
        SET loc_lat = NULL, loc_lon = NULL, geo_precision = NULL,
            updated_at = datetime('now')
      WHERE loc_lat IS NOT NULL AND loc_lon IS NOT NULL
        AND (loc_lat NOT BETWEEN ${NORWAY_BBOX.minLat} AND ${NORWAY_BBOX.maxLat}
             OR loc_lon NOT BETWEEN ${NORWAY_BBOX.minLon} AND ${NORWAY_BBOX.maxLon})`
  );
  // serverheng slice 5: the two full-table bbox UPDATEs run at most once per
  // BBOX_REPAIR_JOB interval (boot_job_state, default 24 h) instead of every
  // hourly tick. A poisoned coordinate is therefore healed within a day;
  // completion is stamped only when both statements succeeded.
  const bboxMinHours = opts.bboxRepairMinIntervalHours ?? EXPERIENCES_BBOX_REPAIR_MIN_INTERVAL_HOURS;
  const bboxLast = getJobLastCompletedAt(db, EXPERIENCES_BBOX_REPAIR_JOB);
  if (!shouldSkipRecentRun({ lastCompletedAt: bboxLast, now: new Date(), minIntervalHours: bboxMinHours })) {
    try {
      stats.providers_coords_reset = resetProviderCoords.run().changes;
      stats.experiences_coords_reset = resetExperienceCoords.run().changes;
      if (stats.providers_coords_reset || stats.experiences_coords_reset) {
        console.log(
          `[experiences-geocode] cleared impossible coordinates: ` +
          `providers=${stats.providers_coords_reset} experiences=${stats.experiences_coords_reset} ` +
          `(rows return to the normal geocode ladder)`
        );
      }
      markJobCompleted(db, EXPERIENCES_BBOX_REPAIR_JOB);
    } catch (err) {
      stats.errors++;
      console.error("[experiences-geocode] coordinate repair sweep failed:", err);
    }
  }

  // ─── Step A — provider address ladder, with rotation and parking ────
  // Geokoding fase 1 (2026-12-06). Step A used to select `lat IS NULL AND
  // geocode_confidence IS NULL` and so never revisited a row: anything that
  // once got a no_match or a kommune centroid stayed there for ever, and a
  // separate manual backlog sweep existed only to work around that. The tick
  // now drains on its own, with the RFB worker's pattern
  // (agents-geocode-worker.ts):
  //   • SELECT every provider with an address that is not yet at the ceiling
  //     ('high'), never-attempted first, then oldest attempt.
  //   • ALWAYS STAMP: geocode_attempted_at + geocode_attempts on every attempt,
  //     whatever the outcome, so an unlifted row rotates to the back.
  //   • PARK after AGENTS_GEOCODE_MAX_ATTEMPTS consecutive attempts without a
  //     lift. The counter resets to 0 whenever a row is lifted.
  //   • NEVER DOWNGRADE: a result replaces the stored point only when it is
  //     strictly better (providerLiftRank). A row that is not lifted keeps its
  //     lat/lon/confidence exactly as they were.
  // Only known ladder values are selected: a stored point with a confidence
  // this worker did not write (a seed's 'exact', or NULL beside a point) is
  // never re-geocoded or overwritten.
  //
  // The ladder (first hit wins):
  //   1. geocodeOne() on the raw `adresse` (+ postnummer, poststed ?? kommune).
  //      `postnummer` is not required: experience_providers often holds the
  //      whole address in `adresse` ("Utgårdsveien 4, 1684 Vesterøy").
  //   2. geocodeOne() on the cleaned street parseAddressLike() extracts, when
  //      it differs from the raw text (a "c/o <name>," prefix, a farm name).
  //   3. A street-shaped address with a kommune: the kommunenavn-scoped
  //      Kartverket query (resolveMissingPostnummerViaKommune) — for a missing
  //      postnummer, and for the "Harstad pattern" where a stored or embedded
  //      postnummer disagrees with Kartverket's index.
  //   4. Not street-shaped at all (a place name like "Innset"): the Stedsnavn
  //      lookup scoped to the row's own kommune (geocode_confidence='sted').
  // A street address is never sent to Stedsnavn, and an ambiguous answer is
  // never guessed at. Rows with no lift and no point become 'no_match', which
  // Step D below turns into an honest kommune centroid.
  const providerRows = db
    .prepare(
      `SELECT id, adresse, postnummer, poststed, kommune, kommunenummer, lat, geocode_confidence, geocode_attempts
         FROM experience_providers
        WHERE adresse IS NOT NULL AND TRIM(adresse) <> ''
          AND (geocode_confidence IN ('no_match', 'approximate', 'sted', 'low', 'medium')
               OR (geocode_confidence IS NULL AND lat IS NULL))
          AND COALESCE(geocode_attempts, 0) < ${AGENTS_GEOCODE_MAX_ATTEMPTS}
        ORDER BY (geocode_attempted_at IS NOT NULL), geocode_attempted_at ASC, id ASC
        LIMIT ?`
    )
    .all(limit) as ProviderLadderRow[];

  // Compare-and-swap: every Step A write only lands if the row still holds the
  // values this tick read. The ladder awaits Kartverket, and an owner/admin
  // can save a new address (and point) meanwhile; a stale answer must never
  // overwrite that. A miss is counted as providers_skipped_race, not retried.
  const UNCHANGED_SINCE_READ = `id = ? AND adresse IS ? AND postnummer IS ? AND poststed IS ?
        AND lat IS ? AND geocode_confidence IS ?`;
  const asRead = (row: ProviderLadderRow) =>
    [row.id, row.adresse, row.postnummer, row.poststed, row.lat, row.geocode_confidence] as const;
  // postnummer/poststed are only ever FILLED when empty, never replaced or nulled.
  const writeProviderLift = db.prepare(
    `UPDATE experience_providers
        SET lat = ?, lon = ?, geocode_source = ?, geocode_confidence = ?,
            postnummer = CASE WHEN postnummer IS NULL OR TRIM(postnummer) = '' THEN COALESCE(?, postnummer) ELSE postnummer END,
            poststed = CASE WHEN poststed IS NULL OR TRIM(poststed) = '' THEN COALESCE(?, poststed) ELSE poststed END,
            geocode_attempted_at = ?, geocode_attempts = 0, updated_at = datetime('now')
      WHERE ${UNCHANGED_SINCE_READ}`
  );
  const writeProviderNoMatch = db.prepare(
    `UPDATE experience_providers
        SET geocode_source = 'kartverket', geocode_confidence = 'no_match',
            geocode_attempted_at = ?, geocode_attempts = COALESCE(geocode_attempts, 0) + 1,
            updated_at = datetime('now')
      WHERE ${UNCHANGED_SINCE_READ}`
  );
  // Attempt-only: no position change, so updated_at is left alone.
  const stampProviderAttempt = db.prepare(
    `UPDATE experience_providers
        SET geocode_attempted_at = ?, geocode_attempts = COALESCE(geocode_attempts, 0) + 1
      WHERE ${UNCHANGED_SINCE_READ}`
  );
  const countRace = (row: ProviderLadderRow, changes: number): boolean => {
    if (changes > 0) return false;
    stats.providers_skipped_race++;
    console.warn(`[experiences-geocode] provider ${row.id} changed during the tick — left as is`);
    return true;
  };
  const recordNoLift = (row: ProviderLadderRow) => {
    try {
      const stmt = row.lat == null && row.geocode_confidence == null ? writeProviderNoMatch : stampProviderAttempt;
      if (countRace(row, stmt.run(nextAttemptStamp(), ...asRead(row)).changes)) return;
      if ((row.geocode_attempts ?? 0) + 1 >= AGENTS_GEOCODE_MAX_ATTEMPTS) stats.providers_parked_now++;
    } catch (err) {
      console.error(`[experiences-geocode] could not stamp provider attempt for ${row.id}:`, err);
    }
  };

  for (const row of providerRows) {
    try {
      stats.providers_processed++;
      const lift = await runProviderLadder(row, deps, stats);
      if (lift && providerLiftRank(lift.confidence) > providerLiftRank(row.geocode_confidence)) {
        const { changes } = writeProviderLift.run(
          lift.lat, lift.lng, lift.source, lift.confidence,
          lift.postnummer ?? null, lift.poststed ?? null,
          nextAttemptStamp(), ...asRead(row)
        );
        if (!countRace(row, changes)) stats[lift.counter]++;
      } else {
        recordNoLift(row);
      }
    } catch (err) {
      stats.errors++;
      console.error(`[experiences-geocode] provider geocoding failed for ${row.id}:`, err);
      // Errors rotate too, so a row that throws every tick cannot pin the head.
      recordNoLift(row);
    }
  }

  // ─── Step D — provider kommune/fylke-centroid fallback ─────────────
  // (numbered D, not C, to match the pre-existing Step C below it — dev-request
  // 2026-07-12-gardssalg-go-live-gate-dark-launch-og-onboarding slice 3: rural
  // gårdssalg addresses often never resolve via the Kartverket adresse-API,
  // yet the provider's own kommune/fylke IS known and geocodable.) Only for
  // rows with no point at all — Step A's no_match rows and rows with no
  // address — so it never overwrites a real geocode. geocode_confidence=
  // 'approximate' lets the profile route render an honest "ca. posisjon".
  // Step A keeps trying to lift these rows on later ticks until they park.
  const providerFallbackRows = db
    .prepare(
      `SELECT id, kommune, kommunenummer, fylke
         FROM experience_providers
        WHERE lat IS NULL
          AND (
            geocode_confidence = 'no_match'
            OR (
              geocode_confidence IS NULL
              AND (adresse IS NULL OR adresse = '')
            )
          )
          AND ((kommune IS NOT NULL AND kommune <> '') OR (fylke IS NOT NULL AND fylke <> ''))
        ORDER BY id
        LIMIT ?`
    )
    .all(limit) as Array<{ id: string; kommune: string | null; kommunenummer: string | null; fylke: string | null }>;

  const updateProviderApprox = db.prepare(
    `UPDATE experience_providers
        SET lat = ?, lon = ?, geocode_source = 'kommune_fallback', geocode_confidence = 'approximate',
            updated_at = datetime('now')
      WHERE id = ?`
  );

  for (const row of providerFallbackRows) {
    try {
      // dev-request 2026-07-25 fix 0a: geocodeKommune (Kartverket's kommune
      // REGISTER, keyed on kommunenummer when we have one) instead of the
      // free-text geocode() this used to call. Stedsnavn's fuzzy search
      // resolved «Flakstad» to the Navnegard «Flagstad» near Hamar, so every
      // Lofoten provider in that kommune was stored 780 km off.
      let geo = (row.kommune || row.kommunenummer)
        ? await geocodingService.geocodeKommune(row.kommune, row.kommunenummer)
        : null;
      if (!geo && row.fylke) {
        geo = await geocodingService.geocode(row.fylke);
      }
      // Coordinate sanity gate (Daniel, live sesjon 2026-08-24): a geocode
      // result that cannot be a Norwegian position — 0/0 "null island" is the
      // one seen on prod, where 2 providers ended up ~5 000 km off West
      // Africa and dragged the /kategori/gardssalg map's fitBounds() out over
      // the Atlantic — is treated as NOT resolved rather than written. The row
      // stays lat IS NULL, so this same fallback retries it next tick (exactly
      // what the "no negative-cache column" branch below already relies on),
      // instead of being poisoned with a coordinate no surface can trust. The
      // display-side gate in experience-store.ts's map queries hides the rows
      // already written before this guard existed; this stops new ones.
      if (geo && isPlausibleNorwayCoord(geo.lat, geo.lng)) {
        updateProviderApprox.run(geo.lat, geo.lng, row.id);
        stats.providers_kommune_fallback++;
      } else {
        // Genuine "can't resolve" -- same discipline as Step C: no
        // negative-cache column for this tier, left to retry next tick
        // (cheap once geocodingService's in-memory cache is warm).
        stats.providers_fallback_unresolved++;
      }
    } catch (err) {
      stats.errors++;
      console.error(`[experiences-geocode] provider kommune fallback failed for ${row.id}:`, err);
    }
  }

  // ─── Step B — propagate provider location -> experiences ──────────
  // Any experience still missing a location, matched to a provider that
  // already has a usable, address-precision geocode result. Single SQL
  // statement via a join, capped at `limit` rows per tick.
  //
  // Excludes 'approximate' (Step D's kommune/fylke-centroid fallback) as
  // well as 'no_match' — this UPDATE always writes geo_precision='address',
  // which formatDistanceLabel() (experience-store.ts) and discoverExperiences()'s
  // haversine radius filter/sort treat as a genuine street-address-level
  // position (the near-me search "honesty rule"). Propagating an approximate
  // provider position here would silently mislabel it as exact and corrupt
  // "within X km" results. Step D's approximate fallback is scoped to the
  // provider's own profile-page map for now (dev-request gardssalg-go-live-
  // gate slice 3) — propagating it to experiences is a distinct, un-asked-for
  // feature left for a future slice if wanted.
  // Also excludes 'sted' (dev-request 2026-09-09-opplevagent-stedsetikett-…,
  // Skive 2's new provider tier) for the exact same reason: a Stedsnavn-in-
  // kommune point is a real point but still only place-name-scale, not a
  // street address, so it must not silently become geo_precision='address'
  // here either. Propagating it to experiences (as its own 'sted' precision,
  // say) is the same distinct, un-asked-for future-slice feature the
  // 'approximate' comment above already defers.
  // Skive 5 (self-registration): a self-registered ENK whose owner has not
  // confirmed the visiting address has no public position, so it is never
  // copied onto its experiences either (gardssalg-enk-address.ts). Once the
  // owner confirms, the next tick propagates it as usual.
  try {
    const propagateRows = db
      .prepare(
        `SELECT e.id AS id, p.lat AS lat, p.lon AS lon
           FROM experiences e
           JOIN experience_providers p ON p.id = e.provider_id
          WHERE e.loc_lat IS NULL
            AND e.geo_precision IS NULL
            AND e.provider_id IS NOT NULL
            AND NOT ${GUEST_ADDRESS_SQL}
            AND p.lat IS NOT NULL
            AND p.lon IS NOT NULL
            AND p.geocode_confidence IS NOT NULL
            AND p.geocode_confidence NOT IN ('no_match', 'approximate', 'sted')
            AND NOT ${gardssalgEnkAddressHiddenSql("p")}
          ORDER BY e.id
          LIMIT ?`
      )
      .all(limit) as Array<{ id: string; lat: number; lon: number }>;

    const updateExperienceAddress = db.prepare(
      `UPDATE experiences
          SET loc_lat = ?, loc_lon = ?, geo_precision = 'address', updated_at = datetime('now')
        WHERE id = ?`
    );

    for (const row of propagateRows) {
      try {
        updateExperienceAddress.run(row.lat, row.lon, row.id);
        stats.experiences_address_precision++;
      } catch (err) {
        stats.errors++;
        console.error(`[experiences-geocode] provider->experience propagation failed for ${row.id}:`, err);
      }
    }
  } catch (err) {
    stats.errors++;
    console.error("[experiences-geocode] Step B (propagate) failed:", err);
  }

  // ─── Step C — kommune-centroid fallback ────────────────────────────
  // Covers unmatched experiences AND experiences whose provider has no
  // usable address / failed geocoding. Kommune name-space is small and
  // geocodingService caches lookups in-memory, so this converges fast
  // and never grows unbounded even though a failed lookup here doesn't
  // set any negative-cache column (there's no confidence tier for it,
  // just a genuine "can't resolve yet" -- retried next tick).
  const fallbackRows = db
    .prepare(
      // LEFT JOIN only to borrow the provider's kommunenummer when it has one
      // (the `experiences` table has no such column) — an exact register key
      // beats a fuzzy name lookup. Rows with no provider still work by name.
      `SELECT e.id AS id, e.kommune AS kommune, e.fylke AS fylke,
              p.kommunenummer AS kommunenummer
         FROM experiences e
         LEFT JOIN experience_providers p
                ON p.id = e.provider_id
               AND p.kommune IS NOT NULL
               AND LOWER(p.kommune) = LOWER(e.kommune)
        WHERE e.loc_lat IS NULL
          AND e.geo_precision IS NULL
          AND e.kommune IS NOT NULL
          AND e.kommune <> ''
        ORDER BY e.id
        LIMIT ?`
    )
    .all(limit) as Array<{ id: string; kommune: string; fylke: string | null; kommunenummer: string | null }>;

  const updateExperienceKommune = db.prepare(
    `UPDATE experiences
        SET loc_lat = ?, loc_lon = ?, geo_precision = 'kommune', updated_at = datetime('now')
      WHERE id = ?`
  );

  for (const row of fallbackRows) {
    try {
      // dev-request 2026-07-25 fix 0a — kommune REGISTER lookup, see Step D.
      let geo = await geocodingService.geocodeKommune(row.kommune, row.kommunenummer);
      if (!geo && row.fylke) {
        geo = await geocodingService.geocode(row.fylke);
      }
      if (geo) {
        updateExperienceKommune.run(geo.lat, geo.lng, row.id);
        stats.experiences_kommune_precision++;
      } else {
        // Genuine "can't resolve" -- no negative-cache column exists for
        // this tier, so leave geo_precision NULL and let it retry next
        // tick (cheap: cached after first hit, small kommune namespace).
        stats.experiences_unresolved++;
      }
    } catch (err) {
      stats.errors++;
      console.error(`[experiences-geocode] kommune fallback failed for ${row.id}:`, err);
    }
  }

  // ─── Step C2 — repair kommune points that are another place's ──────
  // Step C only fills rows without a point, so a point once taken from a place
  // with the same name stayed. Which rows, and which point, is the distance
  // search's rule. Each change and its audit row are one transaction.
  try {
    // A copy: the map is shared, and it is read anew once a row is written.
    const misplaced = [...misplacedExperiences()];
    const readPoint = db.prepare("SELECT kommune, fylke, loc_lat, loc_lon FROM experiences WHERE id = ?");
    const writePoint = db.prepare(
      `UPDATE experiences
          SET loc_lat = ?, loc_lon = ?, updated_at = datetime('now')
        WHERE id = ? AND geo_precision = 'kommune' AND loc_lat IS ? AND loc_lon IS ?`
    );
    const logPoint = db.prepare(
      `INSERT INTO experience_kommune_point_audit
         (id, experience_id, kommune, fylke, old_lat, old_lon, new_lat, new_lon)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const repair = db.transaction((id: string, lat: number, lng: number): boolean => {
      const row = readPoint.get(id) as
        { kommune: string | null; fylke: string | null; loc_lat: number | null; loc_lon: number | null } | undefined;
      if (!row || writePoint.run(lat, lng, id, row.loc_lat, row.loc_lon).changes === 0) return false;
      logPoint.run(randomUUID(), id, row.kommune, row.fylke, row.loc_lat, row.loc_lon, lat, lng);
      return true;
    });
    for (const [id, point] of misplaced) {
      if (!isPlausibleNorwayCoord(point.lat, point.lng)) continue;
      if (repair(id, point.lat, point.lng)) stats.experiences_kommune_point_repaired++;
    }
  } catch (err) {
    stats.errors++;
    console.error("[experiences-geocode] Step C2 (kommune point repair) failed:", err);
  }
  if (stats.experiences_kommune_point_repaired > 0) {
    console.log(`[experiences-geocode] replaced ${stats.experiences_kommune_point_repaired} kommune point(s) that were another place's`);
  }

  // ─── Step E — kommune-precision → address-precision UPGRADE ────────
  // dev-request 2026-07-25-reisesok-korridor-discovery-og-naerhetssok, Fase 1b.
  //
  // Measured live 2026-07-25: ~427 of 433 experiences are geocoded and 100 %
  // of them sit at geo_precision='kommune'. ZERO at address precision — so
  // everything in Bodø honestly reports distance_km 0, and a 10–25 km corridor
  // search (Fase 2) over those points would be meaningless.
  //
  // The cause is an ordering gap, not missing data: Step B only propagates a
  // provider's address-level position to experiences whose geo_precision IS
  // NULL. Any experience that Step C reached FIRST (its provider's address
  // geocoding was still pending, or the provider matched later) is pinned at
  // 'kommune' forever — even after Step A gives the provider a real street
  // position. Step E is the missing re-attempt: same join and the same
  // confidence gate as Step B ('no_match' and Step D's 'approximate' both
  // excluded — only a genuine address-level provider geocode may claim
  // geo_precision='address'), but for rows already tagged 'kommune'. Also
  // excludes 'sted' (Skive 2), same reasoning as Step B's own comment above.
  //
  // Strictly an upgrade: kommune → address. Nothing here can move a row the
  // other way.
  // Skive 5: the same hidden-ENK exclusion as Step B.
  try {
    const upgradeRows = db
      .prepare(
        `SELECT e.id AS id, p.lat AS lat, p.lon AS lon
           FROM experiences e
           JOIN experience_providers p ON p.id = e.provider_id
          WHERE e.geo_precision = 'kommune'
            AND NOT ${GUEST_ADDRESS_SQL}
            AND p.lat IS NOT NULL
            AND p.lon IS NOT NULL
            AND p.geocode_confidence IS NOT NULL
            AND p.geocode_confidence NOT IN ('no_match', 'approximate', 'sted')
            AND NOT ${gardssalgEnkAddressHiddenSql("p")}
          ORDER BY e.id
          LIMIT ?`
      )
      .all(limit) as Array<{ id: string; lat: number; lon: number }>;

    const upgradeToAddress = db.prepare(
      `UPDATE experiences
          SET loc_lat = ?, loc_lon = ?, geo_precision = 'address', updated_at = datetime('now')
        WHERE id = ? AND geo_precision = 'kommune'`
    );

    for (const row of upgradeRows) {
      try {
        upgradeToAddress.run(row.lat, row.lon, row.id);
        stats.experiences_upgraded_to_address++;
      } catch (err) {
        stats.errors++;
        console.error(`[experiences-geocode] address upgrade failed for ${row.id}:`, err);
      }
    }
  } catch (err) {
    stats.errors++;
    console.error("[experiences-geocode] Step E (address upgrade) failed:", err);
  }

  // ─── Step F — meeting_point as a last-resort address source ────────
  // Fase 1b, second half. Some experiences have no provider address at all
  // (unmatched, or the provider row carries none) but their own
  // `meeting_point` free text happens to BE an address. parseAddressLike()
  // above accepts only "<street> <number>" plus a postnummer and refuses
  // everything else — «ved brygga» must stay at kommune precision rather than
  // become a confident wrong point. Only a real Kartverket adresse-API hit
  // promotes the row.
  //
  // REVIEW B2 — ROTATION. Both give-up paths used to be a bare `continue`
  // with no write, while the selector was `WHERE geo_precision='kommune' …
  // ORDER BY e.id LIMIT ?`. The unresolvable residue was therefore re-selected
  // in exactly the same order every hour, forever, AND starved every row
  // behind the LIMIT (measured: 3 ticks, byte-identical row list, rows 4-6
  // never reached; ~100 zero-result Kartverket requests per hour, indefinitely,
  // against a free public API). meeting_point_geocode_attempted_at is now
  // stamped on EVERY attempt whatever the outcome, and the selector orders by
  // it — never-attempted first, then oldest — so a failure rotates to the back
  // of the queue instead of blocking it. Monotonic ms stamps for the same
  // reason as the agents worker: datetime('now') is 1-second granular and a
  // whole batch would collapse to one value, restoring the `id` tiebreaker and
  // with it the original defect.
  //
  // An address the provider gives guests, with its source (GUEST_ADDRESS_SQL),
  // is taken whatever the provider's own address is. A self-registered sole
  // trader's address stays private until the owner confirms it, as in B and E.
  const meetingPointRows = db
    .prepare(
      `SELECT e.id AS id, e.meeting_point AS meeting_point, e.kommune AS kommune, e.geo_precision AS geo_precision
         FROM experiences e
         LEFT JOIN experience_providers p ON p.id = e.provider_id
        WHERE e.meeting_point IS NOT NULL
          AND e.meeting_point <> ''
          AND NOT ${gardssalgEnkAddressHiddenSql("p")}
          AND ((e.geo_precision = 'kommune' AND (p.id IS NULL OR p.adresse IS NULL OR p.adresse = ''))
            OR (e.geo_precision IN ('kommune', 'sted') AND ${GUEST_ADDRESS_SQL}))
        ORDER BY (e.meeting_point_geocode_attempted_at IS NOT NULL),
                 e.meeting_point_geocode_attempted_at ASC,
                 e.id ASC
        LIMIT ?`
    )
    .all(limit) as Array<{
    id: string;
    meeting_point: string | null;
    kommune: string | null;
    geo_precision: string;
  }>;

  const upgradeFromMeetingPoint = db.prepare(
    `UPDATE experiences
        SET loc_lat = ?, loc_lon = ?, geo_precision = 'address',
            meeting_point_geocode_attempted_at = ?, updated_at = datetime('now')
      WHERE id = ? AND geo_precision = ?`
  );
  const stampMeetingPointAttempt = db.prepare(
    `UPDATE experiences SET meeting_point_geocode_attempted_at = ? WHERE id = ?`
  );
  // Guard the guard: a stamp failure must never abort the tick, and must never
  // be the reason a row is silently skipped.
  const stampAttempt = (id: string) => {
    try {
      stampMeetingPointAttempt.run(nextAttemptStamp(), id);
    } catch (err) {
      console.error(`[experiences-geocode] could not stamp meeting_point attempt for ${id}:`, err);
    }
  };

  for (const row of meetingPointRows) {
    try {
      const parsed = parseAddressLike(row.meeting_point);
      if (!parsed) {
        // Not address-shaped — leave it at kommune precision, honestly, and
        // stamp so it does not come back round on the very next tick.
        stats.meeting_point_not_addresslike++;
        stampAttempt(row.id);
        continue;
      }
      const result = await findMeetingPoint(parsed, row.kommune, deps.fetchImpl ?? fetch);
      await (deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(KARTVERKET_PAUSE_MS);
      if (result.status !== "hit") {
        stats.meeting_point_no_match++;
        stampAttempt(row.id);
        continue;
      }
      upgradeFromMeetingPoint.run(result.lat, result.lng, nextAttemptStamp(), row.id, row.geo_precision);
      stats.experiences_upgraded_to_address++;
      stats.experiences_upgraded_from_meeting_point++;
    } catch (err) {
      stats.errors++;
      console.error(`[experiences-geocode] meeting_point upgrade failed for ${row.id}:`, err);
      // Errors rotate too — a row that throws every tick must not pin the head
      // of the queue (same invariant as the agents worker's catch).
      stampAttempt(row.id);
    }
  }

  stats.duration_ms = Date.now() - start;
  return stats;
}
