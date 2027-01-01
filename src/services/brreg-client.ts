// ─── Brønnøysund Enhetsregisteret — name → orgnumber lookup (C.1-A, 2026-05-16) ──
//
// Used by Phase 5.11 C.1-A Debio cross-check (debio-cross-check.ts) to
// reverse-look-up the 9-digit orgnumber for a TRACES NT operator name,
// since TRACES exposes only name + address (no Norwegian orgnumber).
//
//   Base:   https://data.brreg.no/enhetsregisteret/api
//   Search: GET /enheter?navn={name}&size=5
//             → { "_embedded": { "enheter": [{ organisasjonsnummer, navn, ... }] } }
//
//   Open data, NLOD-licensed, ~60 req/s allowed. No auth required.
//
// Confidence rubric (must be ≥ 0.9 to return a match):
//   1.00 — normalised(name) == normalised(hit.navn)            (exact)
//   0.95 — first token matches AND postal code matches
//   0.80 — first token matches alone
//   < 0.90 → return null (caller falls through to fuzzy-match on agents)
//
// Per-process cache (Map<key,result>) keeps repeated lookups within a
// single run cheap. Cache key is "<normalisedName>|<postalCode|-->" so
// asking with vs without a postal code keeps separate entries.

export const BRREG_BASE_URL = "https://data.brreg.no/enhetsregisteret/api";
export const BRREG_SEARCH_PATH = "/enheter";
export const BRREG_SUB_UNIT_PATH = "/underenheter";
const REQUEST_TIMEOUT_MS = 15000;

export type BrregHit = {
  orgnumber: string;
  name: string;
  confidence: number;
  brreg_postal?: string | null;
  // ─── dev-request 2026-07-18-gardssalg-profilkvalitet-foer-outreach,
  // slice 5b ───────────────────────────────────────────────────────────────
  // The hit's raw poststed (town name), read the same way brreg_postal is
  // (forretningsadresse falling back to postadresse). Exists specifically so
  // callers needing an EXACT poststed comparison (e.g.
  // gardssalgOrgnrPostalCorroborated, experience-store.ts) never have to
  // parse it back out of the formatted `address` display string below — a
  // substring test against that string is unsafe (a short poststed like
  // "Nes" or "Os" is a substring of unrelated towns like "Sandnes"/"Oslo").
  brreg_poststed?: string | null;
  // ─── slice 5b hardening (integration review, 2026-07-19) ────────────────
  // How many hits in the SAME search response scored the exact-match tier
  // (1.0). findOrgnumberByName returns only the best hit, and with a strict
  // ">" comparison "best" among several 1.0 hits is response-ORDER-dependent
  // — e.g. "SOLBAKKEN GARD" (ENK) vs "SOLBAKKEN GARD AS" both prune to the
  // same name and both score 1.0. A caller writing identity keys must treat
  // exact_ties > 1 as ambiguous and refuse to auto-write.
  exact_ties?: number;
  // ─── dev-request 2026-07-03-places-api-cost-reduction, measure 3 ───────
  // Formatted street address ("<adresse>, <postnummer> <poststed>"), when
  // Brreg's response for this hit includes a usable street line. null when
  // Brreg has no street-level address for the hit (a bare postnummer alone
  // is not "usable" — callers should fall back to Google in that case).
  // Brreg's Enhetsregisteret API has no phone-number field at all, so there
  // is no equivalent "address" companion for phone.
  address: string | null;
};

type RawBrregAddress = {
  postnummer?: string | null;
  poststed?: string | null;
  adresse?: string[] | null;
  // Present on the real API; read only by fetchBrregAddressEvidence below.
  land?: string | null;
  landkode?: string | null;
  // Present on the real API; read only by lookupBrregEnhet below.
  kommune?: string | null;
  kommunenummer?: string | null;
};

type RawEnhet = {
  organisasjonsnummer: string;
  navn: string;
  forretningsadresse?: RawBrregAddress | null;
  postadresse?: RawBrregAddress | null;
};

// ─── formatBrregAddress ─────────────────────────────────────────────────
// Formats a Brreg address sub-object into a single display string, e.g.
// "Storgata 1, 0155 Oslo". Returns null unless there's an actual street
// line (`adresse`) — a postnummer/poststed with no street is not a usable
// address for our purposes (measure 3: only fall back to BRREG's address
// when it has something genuinely usable).
function formatBrregAddress(addr: RawBrregAddress | null | undefined): string | null {
  if (!addr) return null;
  const street = Array.isArray(addr.adresse)
    ? addr.adresse.filter((s): s is string => typeof s === "string" && s.trim() !== "").join(", ")
    : "";
  if (!street) return null;
  const tail = [addr.postnummer, addr.poststed]
    .filter((s): s is string => typeof s === "string" && s.trim() !== "")
    .join(" ");
  return tail ? `${street}, ${tail}` : street;
}

// ─── Normalisation ─────────────────────────────────────────────────────
// Lowercase + diacritic fold (æ→ae, ø→o, å→a) + drop punctuation +
// strip common organisation-form suffixes that appear inconsistently in
// TRACES vs Brreg (e.g. "AS", "DA", "ANS", "ENK", "SA"). We keep these
// when computing the first-word match but apply them when computing
// the exact-match comparison.
const ORG_SUFFIXES = new Set([
  "as", "asa", "da", "ans", "enk", "sa", "ba", "ks", "nuf", "stif", "stiftelse",
]);

export function normaliseName(s: string): string {
  return s
    .normalize("NFC")
    .toLowerCase()
    .replace(/æ/g, "ae").replace(/ø/g, "o").replace(/å/g, "a")
    .replace(/ä/g, "a").replace(/ö/g, "o").replace(/ü/g, "u")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normaliseNamePruned(s: string): string {
  const tokens = normaliseName(s).split(/\s+/).filter(Boolean);
  while (tokens.length > 1 && ORG_SUFFIXES.has(tokens[tokens.length - 1])) tokens.pop();
  return tokens.join(" ");
}

function firstToken(s: string): string {
  const t = normaliseName(s).split(/\s+/).filter(Boolean);
  return t[0] || "";
}

// ─── Confidence-scorer (pure; exported for tests) ──────────────────────
//   Returns 1.0 / 0.95 / 0.80 / 0.0 per the rubric.
export function scoreNameMatch(
  query: string,
  hitName: string,
  queryPostal: string | null,
  hitPostal: string | null,
): number {
  const a = normaliseNamePruned(query);
  const b = normaliseNamePruned(hitName);
  if (a.length > 0 && a === b) return 1.0;

  const qf = firstToken(query);
  const hf = firstToken(hitName);
  if (qf.length > 0 && qf === hf) {
    if (queryPostal && hitPostal && queryPostal.trim() === hitPostal.trim()) {
      return 0.95;
    }
    return 0.80;
  }
  return 0.0;
}

// ─── Per-process cache ─────────────────────────────────────────────────
const lookupCache: Map<string, BrregHit | null> = new Map();

export function __clearBrregCacheForTesting(): void {
  lookupCache.clear();
}

export function brregCacheSize(): number {
  return lookupCache.size;
}

// ─── Polite fetch with timeout ─────────────────────────────────────────
// Exported for the nightly Brreg discovery harvest (services/brreg-discovery-
// candidates.ts, dev-request 2026-11-29-discovery-oftere-og-kravgjennomgang 2b).
export async function fetchWithTimeout(
  url: string,
  ms: number,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetchImpl(url, {
      method: "GET",
      headers: {
        "User-Agent": "rettfrabonden.com-orchestrator (orchestrator@rettfrabonden.com)",
        "Accept": "application/json",
      },
      signal: ctl.signal,
    });
  } finally {
    clearTimeout(t);
  }
}

// ─── Org-nr direct verification (Slice 1 of dev-request ────────────────
//   2026-06-30-brreg-verification-gate) ──────────────────────────────────
//
// verifyOrgNumber(orgNr) does a DIRECT lookup by org-nr (not a name search)
// against GET /enheter/{orgNr}. Unlike findOrgnumberByName, there is no
// fuzzy matching here — the org-nr is already known, we just need Brreg's
// current record for it (active/inactive, registered name, NACE codes).
//
// Brreg's single-unit shape includes (per the real Enhetsregisteret API,
// same field-presence convention already used by experience-brreg.ts's
// BrregEntity): `konkurs: boolean`, `underAvvikling: boolean`,
// `underTvangsavviklingEllerTvangsopplosning: boolean`, and
// `slettedato: string | null` (presence = deleted/dissolved). There is no
// separate "konkursdato" field in the real API — bankruptcy is exposed as
// the `konkurs` boolean, which is the convention experience-brreg.ts
// already relies on, so verifyOrgNumber mirrors it for consistency.
//
// This function is intentionally NOT wired into any registration/
// enrichment endpoint yet — that's deferred to a later slice. It's purely
// additive: a reusable lookup a future caller can wire in.
export type BrregFlag = "dissolved" | "bankrupt" | "wrong_nace" | "name_mismatch" | "no_orgnr" | null;

export interface BrregVerifyResult {
  exists: boolean;
  active: boolean;           // false if konkurs / underAvvikling / underTvangsavviklingEllerTvangsopplosning / slettedato is set
  name: string | null;       // Brreg's registered name (foretaksnavn), for the caller to loosely compare
  nace: string[];            // naeringskode1..3 codes present, as an array of strings
  registrertDato: string | null;
  slettetDato: string | null;
  flag: BrregFlag;           // "dissolved" if slettetDato set, "bankrupt" if konkurs, else null when active+exists
  // Additive (dev-request 2026-08-09-daglig-outreach-klargjoering-og-
  // stoerrelsesgate, Skive 1) — read from the SAME GET /enheter/{orgNr}
  // response verifyOrgNumber() already fetches; no second HTTP call. Optional
  // (not just nullable) so existing callers that stub this whole result type
  // with a plain object (e.g. opplevelser-gardssalg-brreg-verify.test.ts,
  // written before this field existed) keep compiling untouched — a stub
  // that omits it reads back as `undefined`, which callers must treat
  // identically to `null` ("Brreg has no registered figure"; never "small").
  // null specifically means Brreg's response had no antallAnsatte at all
  // (common for enkeltpersonforetak / very small orgs); it must never be
  // treated as zero or as "liten" by a caller.
  employees?: number | null;
}

type RawEnhetDetail = {
  organisasjonsnummer?: string;
  navn?: string;
  konkurs?: boolean;
  underAvvikling?: boolean;
  underTvangsavviklingEllerTvangsopplosning?: boolean;
  slettedato?: string | null;
  registreringsdatoEnhetsregisteret?: string | null;
  naeringskode1?: { kode?: string } | null;
  naeringskode2?: { kode?: string } | null;
  naeringskode3?: { kode?: string } | null;
  // Additive (dev-request 2026-07-18-gardssalg-profilkvalitet-foer-outreach,
  // slice 3) — fetchBrregBusinessAddress() reads these; verifyOrgNumber()
  // never has, so their addition here is a no-op for every existing caller.
  forretningsadresse?: RawBrregAddress | null;
  postadresse?: RawBrregAddress | null;
  // Additive (dev-request 2026-08-09-daglig-outreach-klargjoering-og-
  // stoerrelsesgate) — the real Enhetsregisteret field for registered
  // employee count. Absent from the JSON entirely for many small/no-staff
  // orgs (not "0" — genuinely absent), which is exactly why `employees`
  // above is nullable rather than defaulting to 0.
  antallAnsatte?: number;
};

const SAFE_DEFAULT_VERIFY_RESULT: BrregVerifyResult = {
  exists: false,
  active: false,
  name: null,
  nace: [],
  registrertDato: null,
  slettetDato: null,
  flag: "no_orgnr",
  employees: null,
};

// Tiny separate per-process cache keyed by orgNr — org-nr lookups are cheap
// and direct, so this is mostly to avoid hammering Brreg on repeated calls
// for the same org-nr within one run. Not required by callers.
const verifyCache: Map<string, BrregVerifyResult> = new Map();

export function __clearBrregVerifyCacheForTesting(): void {
  verifyCache.clear();
}

export function brregVerifyCacheSize(): number {
  return verifyCache.size;
}

/**
 * verifyOrgNumber(orgNr) — direct Brreg lookup by org-nr (GET /enheter/{orgNr}).
 * On a 404 there the number is looked up as a sub-unit (verifySubUnit); a 404
 * there too means the org-nr doesn't exist in Brreg. Never throws: any
 * network/parse error or 404 resolves to the safe default result
 * (`exists: false`, `flag: "no_orgnr"`).
 *
 * Does NOT do fuzzy name matching (no query name is needed — the org-nr is
 * already known). `flag` here only ever comes back as "dissolved",
 * "bankrupt", or null (active+exists) — or "no_orgnr" via the safe default.
 * "wrong_nace" and "name_mismatch" are NOT computed here; they require
 * vertical-specific NACE allow-lists / a caller-supplied name to compare
 * against, so callers may set those themselves after inspecting the result.
 */
export async function verifyOrgNumber(
  orgNr: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BrregVerifyResult> {
  const cleanOrgNr = (orgNr || "").trim();
  if (!cleanOrgNr) return { ...SAFE_DEFAULT_VERIFY_RESULT };

  if (verifyCache.has(cleanOrgNr)) return { ...(verifyCache.get(cleanOrgNr) as BrregVerifyResult) };

  const url = `${BRREG_BASE_URL}${BRREG_SEARCH_PATH}/${encodeURIComponent(cleanOrgNr)}`;
  let res: Response;
  try {
    res = await fetchWithTimeout(url, REQUEST_TIMEOUT_MS, fetchImpl);
  } catch (err) {
    console.warn("[brreg-client] verifyOrgNumber fetch failed:", err instanceof Error ? err.message : err);
    return { ...SAFE_DEFAULT_VERIFY_RESULT };
  }

  if (res.status === 404) {
    const result = await verifySubUnit(cleanOrgNr, fetchImpl);
    if (result) verifyCache.set(cleanOrgNr, result);
    return { ...(result ?? SAFE_DEFAULT_VERIFY_RESULT) };
  }
  if (!res.ok) {
    return { ...SAFE_DEFAULT_VERIFY_RESULT };
  }

  let json: RawEnhetDetail;
  try {
    json = (await res.json()) as RawEnhetDetail;
  } catch {
    return { ...SAFE_DEFAULT_VERIFY_RESULT };
  }
  if (!json || typeof json.organisasjonsnummer !== "string") {
    return { ...SAFE_DEFAULT_VERIFY_RESULT };
  }

  const nace = [json.naeringskode1?.kode, json.naeringskode2?.kode, json.naeringskode3?.kode]
    .filter((k): k is string => typeof k === "string" && k.length > 0);

  const slettetDato = json.slettedato ?? null;
  const active =
    !json.konkurs &&
    !json.underAvvikling &&
    !json.underTvangsavviklingEllerTvangsopplosning &&
    !slettetDato;

  let flag: BrregFlag = null;
  if (slettetDato) flag = "dissolved";
  else if (json.konkurs) flag = "bankrupt";

  const result: BrregVerifyResult = {
    exists: true,
    active,
    name: typeof json.navn === "string" ? json.navn : null,
    nace,
    registrertDato: json.registreringsdatoEnhetsregisteret ?? null,
    slettetDato,
    flag,
    employees: typeof json.antallAnsatte === "number" ? json.antallAnsatte : null,
  };
  verifyCache.set(cleanOrgNr, result);
  return { ...result };
}

type RawUnderenhetDetail = RawUnderenhet & Pick<RawEnhetDetail,
  "navn" | "registreringsdatoEnhetsregisteret" | "naeringskode1" | "naeringskode2" | "naeringskode3" | "antallAnsatte">;

/**
 * verifyOrgNumber's answer for a number /enheter does not know: a sub-unit
 * (underenhet) has its own org.nr., which only GET /underenheter/{orgNr}
 * knows (A2A dev-request 2026-12-30-dental-orgnr-fra-brreg-underenheter). A
 * closed one is "dissolved". A sub-unit has no bankruptcy or deletion of its
 * own from its owner's, so a bankrupt or deleted main unit makes the sub-unit
 * so too. The safe default when neither register has the number; null (not
 * cached) when Brreg did not give a definite answer about the sub-unit or its
 * main unit.
 */
async function verifySubUnit(orgNr: string, fetchImpl: typeof fetch): Promise<BrregVerifyResult | null> {
  let json: RawUnderenhetDetail;
  try {
    const res = await fetchWithTimeout(`${BRREG_BASE_URL}${BRREG_SUB_UNIT_PATH}/${encodeURIComponent(orgNr)}`, REQUEST_TIMEOUT_MS, fetchImpl);
    if (res.status === 404) return { ...SAFE_DEFAULT_VERIFY_RESULT };
    if (!res.ok) return null;
    json = (await res.json()) as RawUnderenhetDetail;
  } catch (err) {
    console.warn("[brreg-client] verifyOrgNumber sub-unit lookup failed:", err instanceof Error ? err.message : err);
    return null;
  }
  if (!json || typeof json.organisasjonsnummer !== "string") return null;

  let slettetDato = trimOrNull(json.nedleggelsesdato) ?? trimOrNull(json.slettedato);
  let flag: BrregFlag = slettetDato ? "dissolved" : null;
  const parentOrgNr = trimOrNull(json.overordnetEnhet);
  if (!flag && parentOrgNr) {
    const parent = await lookupBrregEnhet(parentOrgNr, fetchImpl);
    if (parent.kind !== "found") return null;
    if (parent.slettet) {
      flag = "dissolved";
      slettetDato = parent.slettetDato;
    } else if (parent.konkurs) {
      flag = "bankrupt";
    }
  }
  return {
    exists: true,
    active: flag === null,
    name: typeof json.navn === "string" ? json.navn : null,
    nace: [json.naeringskode1?.kode, json.naeringskode2?.kode, json.naeringskode3?.kode]
      .filter((k): k is string => typeof k === "string" && k.length > 0),
    registrertDato: json.registreringsdatoEnhetsregisteret ?? null,
    slettetDato,
    flag,
    employees: typeof json.antallAnsatte === "number" ? json.antallAnsatte : null,
  };
}

// ─── Activity-description fallback (dev-request ────────────────────────
//     2026-06-30-open-stuck-verification-bucket) ─────────────────────────
//
// fetchBrregActivityDescription(orgNr) returns Brreg's own registered NACE
// activity-description text (naeringskode{1,2,3}.beskrivelse) for a given
// org number — used as a DESCRIPTION FALLBACK for agents whose homepage
// crawl failed during enrichment (the `http_unreachable` bucket), so they
// never got a real description. Brreg is already a trusted source
// elsewhere in this codebase (brreg-verification-gate, brreg-nace-
// discovery); this hits the SAME GET /enheter/{orgNr} endpoint
// verifyOrgNumber() already calls, but reads a field verifyOrgNumber never
// has — verifyOrgNumber only reads naeringskode{N}.kode (the numeric NACE
// code), never .beskrivelse (the human-readable activity-description text).
//
// Priority: naeringskode1's text, falling back to kode2, then kode3, if the
// higher-priority code has no non-empty beskrivelse. Returns null when none
// of the three has one.

type RawNaeringskode = { kode?: string; beskrivelse?: string | null } | null | undefined;

interface RawEnhetActivity {
  naeringskode1?: RawNaeringskode;
  naeringskode2?: RawNaeringskode;
  naeringskode3?: RawNaeringskode;
}

/**
 * Pure — picks the first non-empty `beskrivelse` from naeringskode1/2/3, in
 * that priority order. Exported for unit-testing without network I/O.
 */
export function pickBrregActivityDescription(enhet: RawEnhetActivity | null | undefined): string | null {
  if (!enhet) return null;
  for (const nk of [enhet.naeringskode1, enhet.naeringskode2, enhet.naeringskode3]) {
    const text = nk?.beskrivelse;
    if (typeof text === "string" && text.trim() !== "") return text.trim();
  }
  return null;
}

// Tiny per-process cache keyed by orgNr — mirrors verifyCache's rationale
// (avoid hammering Brreg on repeated calls for the same org-nr in one run).
const activityDescriptionCache: Map<string, string | null> = new Map();

export function __clearBrregActivityDescriptionCacheForTesting(): void {
  activityDescriptionCache.clear();
}

/**
 * fetchBrregActivityDescription(orgNr) — direct Brreg lookup by org-nr
 * (GET /enheter/{orgNr}), returning the registered NACE activity-description
 * text (see pickBrregActivityDescription). Never throws: any network/parse
 * error or 404 resolves to null — same safe-default convention as
 * verifyOrgNumber. Does not do fuzzy name matching; the org-nr is already
 * known.
 */
export async function fetchBrregActivityDescription(
  orgNr: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const cleanOrgNr = (orgNr || "").trim();
  if (!cleanOrgNr) return null;

  if (activityDescriptionCache.has(cleanOrgNr)) return activityDescriptionCache.get(cleanOrgNr) ?? null;

  const url = `${BRREG_BASE_URL}${BRREG_SEARCH_PATH}/${encodeURIComponent(cleanOrgNr)}`;
  let res: Response;
  try {
    res = await fetchWithTimeout(url, REQUEST_TIMEOUT_MS, fetchImpl);
  } catch (err) {
    console.warn(
      "[brreg-client] fetchBrregActivityDescription fetch failed:",
      err instanceof Error ? err.message : err,
    );
    return null;
  }

  if (res.status === 404) {
    activityDescriptionCache.set(cleanOrgNr, null);
    return null;
  }
  if (!res.ok) return null;

  let json: RawEnhetActivity;
  try {
    json = (await res.json()) as RawEnhetActivity;
  } catch {
    return null;
  }

  const result = pickBrregActivityDescription(json);
  activityDescriptionCache.set(cleanOrgNr, result);
  return result;
}

// ─── Business address (dev-request 2026-07-18-gardssalg-profilkvalitet- ──
//     foer-outreach, slice 3) ─────────────────────────────────────────────
//
// fetchBrregBusinessAddress(orgNr) returns Brreg's registered street address
// (forretningsadresse, falling back to postadresse when forretningsadresse
// has no usable street line) for a given org number — used to backfill
// experience_providers.adresse/postnummer/poststed for gårdssalg providers
// that never had a street address filled in (only 42 of 74 do). Hits the
// SAME GET /enheter/{orgNr} endpoint verifyOrgNumber() and
// fetchBrregActivityDescription() already call, reading yet another field
// neither of those two reads. Never throws — same safe-default discipline.
//
// "Usable" mirrors formatBrregAddress's existing convention above (used by
// findOrgnumberByName): only a non-empty `adresse` (street line) array
// counts as usable — a bare postnummer/poststed with no street line is not
// useful for our purposes, so pickBrregAddress returns null (not a partial
// object) rather than a result with adresse: null but postnummer/poststed
// filled in.

export type BrregAddress = {
  adresse: string | null;     // street line only, e.g. "Gårdsveien 12"
  postnummer: string | null;
  poststed: string | null;
};

function pickBrregAddress(
  forretningsadresse: RawBrregAddress | null | undefined,
  postadresse: RawBrregAddress | null | undefined,
): BrregAddress | null {
  for (const addr of [forretningsadresse, postadresse]) {
    if (!addr) continue;
    const street = Array.isArray(addr.adresse)
      ? addr.adresse.filter((s): s is string => typeof s === "string" && s.trim() !== "").join(", ")
      : "";
    if (!street) continue; // no usable street line on this sub-object — try the next one
    return {
      adresse: street,
      postnummer:
        typeof addr.postnummer === "string" && addr.postnummer.trim() !== "" ? addr.postnummer.trim() : null,
      poststed: typeof addr.poststed === "string" && addr.poststed.trim() !== "" ? addr.poststed.trim() : null,
    };
  }
  return null;
}

// Own small per-process cache keyed by orgNr — deliberately NOT shared with
// verifyCache/activityDescriptionCache (each of these three org-nr lookup
// functions caches independently, mirroring the file's existing convention).
const addressCache: Map<string, BrregAddress | null> = new Map();

export function __clearBrregAddressCacheForTesting(): void {
  addressCache.clear();
}

/**
 * fetchBrregBusinessAddress(orgNr) — direct Brreg lookup by org-nr
 * (GET /enheter/{orgNr}), returning the registered street address (see
 * pickBrregAddress above for the forretningsadresse -> postadresse fallback
 * and "usable street line" rule). Never throws: any network/parse error,
 * 404, or "no usable street line anywhere" resolves to null — same
 * safe-default convention as verifyOrgNumber/fetchBrregActivityDescription.
 * Does not do fuzzy name matching; the org-nr is already known.
 */
export async function fetchBrregBusinessAddress(
  orgNr: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BrregAddress | null> {
  const cleanOrgNr = (orgNr || "").trim();
  if (!cleanOrgNr) return null;

  if (addressCache.has(cleanOrgNr)) return addressCache.get(cleanOrgNr) ?? null;

  const url = `${BRREG_BASE_URL}${BRREG_SEARCH_PATH}/${encodeURIComponent(cleanOrgNr)}`;
  let res: Response;
  try {
    res = await fetchWithTimeout(url, REQUEST_TIMEOUT_MS, fetchImpl);
  } catch (err) {
    console.warn(
      "[brreg-client] fetchBrregBusinessAddress fetch failed:",
      err instanceof Error ? err.message : err,
    );
    return null;
  }

  if (res.status === 404) {
    addressCache.set(cleanOrgNr, null);
    return null;
  }
  if (!res.ok) return null;

  let json: RawEnhetDetail;
  try {
    json = (await res.json()) as RawEnhetDetail;
  } catch {
    return null;
  }

  const result = pickBrregAddress(json.forretningsadresse, json.postadresse);
  addressCache.set(cleanOrgNr, result);
  return result;
}

// ─── Address evidence for the dental address sweep ─────────────────────
// dev-request 2026-10-21-dental-brreg-adresse-feil-for-videre-sweep.
//
// fetchBrregBusinessAddress() above returns one street line and drops what
// the sweep needs to decide whether that line may be written: the
// organisation form (ENK or not), the status flags, the country, which of
// the two sub-objects the line came from, and the unit's active
// sub-units (underenheter) with their beliggenhetsadresse. This function
// returns all of it, from GET /enheter/{orgNr} plus
// GET /underenheter?overordnetEnhet={orgNr}. No cache: the sweep asks each
// org.nr once per call, and a cached status would hide a later
// underAvvikling/konkurs. Never throws: a transport failure, a non-2xx
// other than 404/410, or unparseable JSON is reported as
// { kind: "error" } so the caller can leave the row unstamped.

export type BrregAddressSource = "forretningsadresse" | "postadresse" | "beliggenhetsadresse";

export type BrregStructuredAddress = {
  adresse: string | null;      // street line(s) joined with ", "; null when Brreg has none
  postnummer: string | null;
  poststed: string | null;
  land: string | null;
  landkode: string | null;
};

export type BrregSubUnitAddress = {
  orgnumber: string;
  address: BrregStructuredAddress;
};

export type BrregAddressEvidence =
  | { kind: "error" }
  | { kind: "not_found" }
  | {
      kind: "found";
      orgForm: string | null;            // organisasjonsform.kode, e.g. "ENK", "AS", "NUF"
      konkurs: boolean;
      underAvvikling: boolean;           // underAvvikling OR underTvangsavviklingEllerTvangsopplosning
      slettet: boolean;                  // slettedato set, or HTTP 410 (Brreg's answer for a deleted unit)
      forretningsadresse: BrregStructuredAddress | null;
      postadresse: BrregStructuredAddress | null;
      /** Active sub-units (no nedleggelsesdato/slettedato) with a beliggenhetsadresse. */
      activeSubUnits: BrregSubUnitAddress[];
    };

function trimOrNull(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

function toStructuredAddress(addr: RawBrregAddress | null | undefined): BrregStructuredAddress | null {
  if (!addr || typeof addr !== "object") return null;
  const street = Array.isArray(addr.adresse)
    ? addr.adresse.filter((s): s is string => typeof s === "string" && s.trim() !== "").map((s) => s.trim()).join(", ")
    : "";
  return {
    adresse: street || null,
    postnummer: trimOrNull(addr.postnummer),
    poststed: trimOrNull(addr.poststed),
    land: trimOrNull(addr.land),
    landkode: trimOrNull(addr.landkode),
  };
}

type RawUnderenhet = {
  organisasjonsnummer?: string;
  overordnetEnhet?: string | null;
  beliggenhetsadresse?: RawBrregAddress | null;
  nedleggelsesdato?: string | null;
  slettedato?: string | null;
};

export async function fetchBrregAddressEvidence(
  orgNr: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BrregAddressEvidence> {
  const cleanOrgNr = (orgNr || "").trim();
  if (!cleanOrgNr) return { kind: "not_found" };

  const enhetUrl = `${BRREG_BASE_URL}${BRREG_SEARCH_PATH}/${encodeURIComponent(cleanOrgNr)}`;
  let res: Response;
  try {
    res = await fetchWithTimeout(enhetUrl, REQUEST_TIMEOUT_MS, fetchImpl);
  } catch {
    return { kind: "error" };
  }
  if (res.status === 404) return { kind: "not_found" };
  if (res.status === 410) {
    // Brreg answers a deleted unit with 410 Gone and a short body.
    return {
      kind: "found", orgForm: null, konkurs: false, underAvvikling: false, slettet: true,
      forretningsadresse: null, postadresse: null, activeSubUnits: [],
    };
  }
  if (!res.ok) return { kind: "error" };

  let json: RawEnhetDetail & { organisasjonsform?: { kode?: string } | null };
  try {
    json = (await res.json()) as typeof json;
  } catch {
    return { kind: "error" };
  }

  const underAvvikling = json.underAvvikling === true || json.underTvangsavviklingEllerTvangsopplosning === true;
  const konkurs = json.konkurs === true;
  const slettet = typeof json.slettedato === "string" && json.slettedato.trim() !== "";
  const base = {
    kind: "found" as const,
    orgForm: trimOrNull(json.organisasjonsform?.kode)?.toUpperCase() ?? null,
    konkurs,
    underAvvikling,
    slettet,
    forretningsadresse: toStructuredAddress(json.forretningsadresse),
    postadresse: toStructuredAddress(json.postadresse),
    activeSubUnits: [] as BrregSubUnitAddress[],
  };
  // A unit the sweep will skip anyway needs no sub-unit lookup.
  if (konkurs || underAvvikling || slettet) return base;

  const subUrl = `${BRREG_BASE_URL}/underenheter?overordnetEnhet=${encodeURIComponent(cleanOrgNr)}&size=50`;
  let subRes: Response;
  try {
    subRes = await fetchWithTimeout(subUrl, REQUEST_TIMEOUT_MS, fetchImpl);
  } catch {
    return { kind: "error" };
  }
  if (subRes.status === 404) return base;
  if (!subRes.ok) return { kind: "error" };
  let subJson: { _embedded?: { underenheter?: RawUnderenhet[] } };
  try {
    subJson = (await subRes.json()) as typeof subJson;
  } catch {
    return { kind: "error" };
  }
  const subs = Array.isArray(subJson?._embedded?.underenheter) ? subJson._embedded!.underenheter! : [];
  for (const u of subs) {
    if (trimOrNull(u.nedleggelsesdato) || trimOrNull(u.slettedato)) continue;
    const address = toStructuredAddress(u.beliggenhetsadresse);
    if (!address || !address.adresse) continue;
    base.activeSubUnits.push({ orgnumber: trimOrNull(u.organisasjonsnummer) ?? "", address });
  }
  return base;
}

// ─── Every unit with an industry code (A2A dev-request ──────────────────
//     2026-12-30-dental-orgnr-fra-brreg-underenheter) ────────────────────
//
// fetchBrregUnitsByNace() pages through GET /underenheter or /enheter with
// ?naeringskode=. The caller concludes from what is NOT in the list («exactly
// one»), so anything but the whole list is { ok: false }: a page that fails or
// is short, a total that changes on the way, a unit given twice, no units at
// all, or more than Brreg's paging reaches (10 000). No cache. Never throws.

export type BrregListedUnit = {
  orgNr: string;
  navn: string;
  orgForm: string | null;
  naeringskode1: string | null;
  /** The main unit's org.nr.; null for a main unit. */
  parentOrgNr: string | null;
  /** beliggenhetsadresse (sub-unit) or forretningsadresse (main unit). */
  address: BrregStructuredAddress | null;
  /** Closed, deleted, bankrupt or being wound up. */
  inactive: boolean;
};

export const BRREG_LIST_PAGE_SIZE = 1000;
const BRREG_LIST_MAX = 10_000;
const LIST_TIMEOUT_MS = 30_000;

export async function fetchBrregUnitsByNace(
  kind: "underenheter" | "enheter",
  naeringskode: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; units: BrregListedUnit[] } | { ok: false; reason: string }> {
  const fail = (reason: string) => ({ ok: false as const, reason: `${kind} ${naeringskode}: ${reason}` });
  const units = new Map<string, BrregListedUnit>();
  let total = -1;
  for (let page = 0; total === -1 || page * BRREG_LIST_PAGE_SIZE < total; page++) {
    let json: { _embedded?: Record<string, unknown>; page?: { totalElements?: unknown } };
    try {
      const url = `${BRREG_BASE_URL}/${kind}?naeringskode=${encodeURIComponent(naeringskode)}&size=${BRREG_LIST_PAGE_SIZE}&page=${page}`;
      const res = await fetchWithTimeout(url, LIST_TIMEOUT_MS, fetchImpl);
      if (!res.ok) return fail(`page ${page} answered HTTP ${res.status}`);
      json = (await res.json()) as typeof json;
    } catch (err) {
      return fail(`page ${page} failed (${err instanceof Error ? err.message : String(err)})`);
    }
    const pageTotal = json?.page?.totalElements;
    if (typeof pageTotal !== "number" || pageTotal <= 0) return fail(`page ${page} has no total`);
    if (pageTotal > BRREG_LIST_MAX) return fail(`${pageTotal} units is more than Brreg's paging reaches`);
    if (total !== -1 && pageTotal !== total) return fail("the total changed while the list was read");
    total = pageTotal;
    const list = json._embedded?.[kind];
    const expected = Math.min(BRREG_LIST_PAGE_SIZE, total - page * BRREG_LIST_PAGE_SIZE);
    if (!Array.isArray(list) || list.length !== expected) return fail(`page ${page} has ${Array.isArray(list) ? list.length : 0} of ${expected} units`);
    for (const raw of list as Array<RawUnderenhet & RawEnhetDetail & { organisasjonsform?: { kode?: string } | null }>) {
      const orgNr = trimOrNull(raw?.organisasjonsnummer);
      if (!orgNr) return fail(`page ${page} has a unit without an org.nr.`);
      units.set(orgNr, {
        orgNr,
        navn: trimOrNull(raw.navn) ?? "",
        orgForm: trimOrNull(raw.organisasjonsform?.kode)?.toUpperCase() ?? null,
        naeringskode1: trimOrNull(raw.naeringskode1?.kode),
        parentOrgNr: kind === "underenheter" ? trimOrNull(raw.overordnetEnhet) : null,
        address: toStructuredAddress(kind === "underenheter" ? raw.beliggenhetsadresse : raw.forretningsadresse),
        inactive: !!(trimOrNull(raw.nedleggelsesdato) || trimOrNull(raw.slettedato) || raw.konkurs || raw.underAvvikling || raw.underTvangsavviklingEllerTvangsopplosning),
      });
    }
  }
  return units.size === total ? { ok: true, units: [...units.values()] } : fail(`${units.size} different units of ${total}`);
}

// ─── Full unit lookup for gårdssalg self-registration (dev-request ─────
//     2026-11-01-opplevagent-drikkeprodusent-selvregistrering, skive 1) ───
//
// lookupBrregEnhet(orgNr) reads GET /enheter/{orgNr} once and returns every
// field the self-registration Brreg gate needs: name, status flags, all three
// NACE codes, organisation form and the business address with kommune.
// Unlike verifyOrgNumber() it keeps "Brreg did not answer" apart from "no such
// unit": a transport error, timeout, non-2xx other than 404/410 or bad JSON is
// { kind: "error" }, so the caller can refuse to publish anything instead of
// treating an outage as "org.nr does not exist". 410 Gone is Brreg's answer
// for a deleted unit and comes back as found + slettet. No cache: a cached
// status would hide a later konkurs/avvikling. Never throws.

export type BrregEnhetLookup =
  | { kind: "error" }
  | { kind: "not_found" }
  | {
      kind: "found";
      orgNr: string;
      navn: string | null;
      konkurs: boolean;
      underAvvikling: boolean;
      underTvangsavvikling: boolean;
      slettet: boolean;
      /** The date Brreg gives for the deletion; null when it gives none (HTTP 410). */
      slettetDato: string | null;
      /** Not konkurs, not under (tvangs)avvikling, not deleted. */
      active: boolean;
      /** naeringskode1 (the primary code), or null. */
      naeringskode1: string | null;
      /** naeringskode1..3, in that order, blanks dropped. */
      nace: string[];
      orgForm: string | null;
      adresse: string | null;
      postnummer: string | null;
      poststed: string | null;
      kommune: string | null;
      kommunenummer: string | null;
    };

export async function lookupBrregEnhet(
  orgNr: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<BrregEnhetLookup> {
  const cleanOrgNr = (orgNr || "").trim();
  if (!/^\d{9}$/.test(cleanOrgNr)) return { kind: "not_found" };
  const url = `${BRREG_BASE_URL}${BRREG_SEARCH_PATH}/${encodeURIComponent(cleanOrgNr)}`;
  let res: Response;
  try {
    res = await fetchWithTimeout(url, timeoutMs, fetchImpl);
  } catch (err) {
    console.warn("[brreg-client] lookupBrregEnhet fetch failed:", err instanceof Error ? err.message : err);
    return { kind: "error" };
  }
  if (res.status === 404) return { kind: "not_found" };
  const empty = {
    navn: null, naeringskode1: null, nace: [] as string[], orgForm: null,
    adresse: null, postnummer: null, poststed: null, kommune: null, kommunenummer: null,
  };
  if (res.status === 410) {
    return {
      kind: "found", orgNr: cleanOrgNr, ...empty,
      konkurs: false, underAvvikling: false, underTvangsavvikling: false, slettet: true, slettetDato: null, active: false,
    };
  }
  if (!res.ok) return { kind: "error" };
  let json: RawEnhetDetail & { organisasjonsform?: { kode?: string } | null };
  try {
    json = (await res.json()) as typeof json;
  } catch {
    return { kind: "error" };
  }
  if (!json || typeof json.organisasjonsnummer !== "string") return { kind: "error" };

  const konkurs = json.konkurs === true;
  const underAvvikling = json.underAvvikling === true;
  const underTvangsavvikling = json.underTvangsavviklingEllerTvangsopplosning === true;
  const slettet = typeof json.slettedato === "string" && json.slettedato.trim() !== "";
  const nace = [json.naeringskode1?.kode, json.naeringskode2?.kode, json.naeringskode3?.kode]
    .filter((k): k is string => typeof k === "string" && k.trim().length > 0)
    .map((k) => k.trim());
  const addr = json.forretningsadresse ?? json.postadresse ?? null;
  const structured = toStructuredAddress(addr);
  return {
    kind: "found",
    orgNr: cleanOrgNr,
    navn: trimOrNull(json.navn),
    konkurs,
    underAvvikling,
    underTvangsavvikling,
    slettet,
    slettetDato: trimOrNull(json.slettedato),
    active: !konkurs && !underAvvikling && !underTvangsavvikling && !slettet,
    naeringskode1: trimOrNull(json.naeringskode1?.kode),
    nace,
    orgForm: trimOrNull(json.organisasjonsform?.kode)?.toUpperCase() ?? null,
    adresse: structured?.adresse ?? null,
    postnummer: structured?.postnummer ?? null,
    poststed: structured?.poststed ?? null,
    kommune: trimOrNull(addr?.kommune),
    kommunenummer: trimOrNull(addr?.kommunenummer),
  };
}

// ─── Website (hjemmeside) lookup (dev-request 2026-07-12-experiences- ───
//     enrichment-supply-and-aggregator-hygiene, step 2, evidence-leg (b)) ──
//
// fetchBrregWebsite(orgNr) returns Brreg's own registered website field
// (`hjemmeside`) for a given org number — used as an evidence-leg for
// providers left hjemmeside-blank by step 1's aggregator-URL cleanup sweep,
// alongside leg (a)'s listing-page-link discovery. Hits the SAME
// GET /enheter/{orgNr} endpoint verifyOrgNumber()/
// fetchBrregActivityDescription()/fetchBrregBusinessAddress() already call,
// reading yet another field none of those three reads. Never throws — same
// safe-default discipline (any network/parse error or 404 resolves to
// null). Does not do fuzzy name matching; the org-nr is already known.

type RawEnhetContact = {
  hjemmeside?: string | null;
  epostadresse?: string | null;
  telefon?: string | null;
  mobil?: string | null;
};

/**
 * The self-reported contact block Brreg returns for an org-nr. Every field is
 * trimmed, with blank/whitespace-only treated as null. `telefon` prefers the
 * `telefon` field and falls back to `mobil` — Brreg registers them as two
 * separate optional fields and plenty of sole proprietorships fill in only
 * the mobile one.
 */
export type BrregContact = {
  hjemmeside: string | null;
  epost: string | null;
  telefon: string | null;
  // Additive (dev-request 2026-08-22-rfb-website-email-selvforsyning) — the
  // raw `mobil` field, exposed SEPARATELY from `telefon`'s own existing
  // telefon-preferred/mobil-fallback folding above. `telefon`'s value and
  // semantics are completely unchanged by this addition (every existing
  // caller reading only `.telefon`/`.epost`/`.hjemmeside` sees byte-identical
  // behaviour). This field exists for a caller that needs telefon AND mobil
  // as two INDEPENDENT evidence signals — e.g.
  // gardssalgWebsiteEvidenceMatch's (services/experience-store.ts) own
  // `target.telefon`/`target.mobil`, which already try both as separate
  // phone candidates; without this, a caller could only ever hand that
  // matcher the already-folded `telefon` value, silently discarding
  // whichever of the two numbers `telefon` didn't end up holding.
  mobil: string | null;
};

// Own small per-process cache keyed by orgNr — deliberately NOT shared with
// the other three org-nr lookup caches above (each of these functions
// caches independently, mirroring the file's existing convention).
// Caches the whole contact block, so fetchBrregWebsite() and
// fetchBrregContact() share one round-trip per org-nr instead of two.
const contactCache: Map<string, BrregContact | null> = new Map();

export function __clearBrregWebsiteCacheForTesting(): void {
  contactCache.clear();
}

function pickBrregContactField(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/**
 * fetchBrregContact(orgNr) — direct Brreg lookup by org-nr
 * (GET /enheter/{orgNr}), returning the entity's own registered contact
 * block: `hjemmeside`, `epostadresse` and `telefon`/`mobil`. All three come
 * out of the SAME response the other org-nr lookups in this file already
 * call, so this is one request, not three.
 *
 * Never throws: any network/parse error, 404, or missing/blank field
 * resolves to null (whole-result null on transport failure, per-field null
 * on an absent field) — same safe-default convention as verifyOrgNumber/
 * fetchBrregActivityDescription/fetchBrregBusinessAddress/fetchBrregWebsite.
 * Does not do fuzzy name matching; the org-nr is already known.
 *
 * dev-request 2026-07-26-brreg-kontakt-backfill: `epostadresse`/`telefon`/
 * `mobil` were present in this response all along and read by no code in the
 * repo — this is the function that reads them.
 */
export async function fetchBrregContact(
  orgNr: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BrregContact | null> {
  const cleanOrgNr = (orgNr || "").trim();
  if (!cleanOrgNr) return null;

  if (contactCache.has(cleanOrgNr)) return contactCache.get(cleanOrgNr) ?? null;

  const url = `${BRREG_BASE_URL}${BRREG_SEARCH_PATH}/${encodeURIComponent(cleanOrgNr)}`;
  let res: Response;
  try {
    res = await fetchWithTimeout(url, REQUEST_TIMEOUT_MS, fetchImpl);
  } catch (err) {
    console.warn(
      "[brreg-client] fetchBrregContact fetch failed:",
      err instanceof Error ? err.message : err,
    );
    return null;
  }

  if (res.status === 404) {
    contactCache.set(cleanOrgNr, null);
    return null;
  }
  if (!res.ok) return null;

  let json: RawEnhetContact;
  try {
    json = (await res.json()) as RawEnhetContact;
  } catch {
    return null;
  }

  const result: BrregContact = {
    hjemmeside: pickBrregContactField(json.hjemmeside),
    epost: pickBrregContactField(json.epostadresse),
    telefon: pickBrregContactField(json.telefon) ?? pickBrregContactField(json.mobil),
    mobil: pickBrregContactField(json.mobil),
  };
  contactCache.set(cleanOrgNr, result);
  return result;
}

/**
 * fetchBrregWebsite(orgNr) — direct Brreg lookup by org-nr
 * (GET /enheter/{orgNr}), returning the registered website (`hjemmeside`),
 * trimmed, with an empty string treated as null. Never throws: any
 * network/parse error, 404, or missing/blank field resolves to null.
 *
 * Now a thin projection of fetchBrregContact() (same endpoint, same cache,
 * same safe defaults) rather than a second request against the same URL —
 * observable behaviour for existing callers is unchanged.
 */
export async function fetchBrregWebsite(
  orgNr: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const contact = await fetchBrregContact(orgNr, fetchImpl);
  return contact?.hjemmeside ?? null;
}

// ─── Main entry ────────────────────────────────────────────────────────
//   findOrgnumberByName(name, postal?)
//   → top-confidence hit if score ≥ 0.9, else null.
//   Hits are cached per-process keyed by (normalised name, postal).
export async function findOrgnumberByName(
  name: string,
  postalCode?: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<BrregHit | null> {
  const cleanName = (name || "").trim();
  if (!cleanName) return null;

  const cacheKey = `${normaliseName(cleanName)}|${postalCode || "-"}`;
  if (lookupCache.has(cacheKey)) return lookupCache.get(cacheKey) ?? null;

  // Brreg's search expects `navn` URL-encoded; size=5 limits hits.
  const url = `${BRREG_BASE_URL}${BRREG_SEARCH_PATH}?navn=${encodeURIComponent(cleanName)}&size=5`;
  let res: Response;
  try {
    res = await fetchWithTimeout(url, REQUEST_TIMEOUT_MS, fetchImpl);
  } catch (err) {
    console.warn("[brreg-client] fetch failed:", err instanceof Error ? err.message : err);
    lookupCache.set(cacheKey, null);
    return null;
  }
  if (!res.ok) {
    lookupCache.set(cacheKey, null);
    return null;
  }
  let json: any;
  try { json = await res.json(); } catch { lookupCache.set(cacheKey, null); return null; }

  const enheter: RawEnhet[] =
    (json && json._embedded && Array.isArray(json._embedded.enheter))
      ? json._embedded.enheter as RawEnhet[]
      : [];

  let best: BrregHit | null = null;
  let exactTies = 0;
  for (const h of enheter) {
    if (!h || typeof h.organisasjonsnummer !== "string" || typeof h.navn !== "string") continue;
    const hitPostal = h.forretningsadresse?.postnummer ?? h.postadresse?.postnummer ?? null;
    const hitPoststed = h.forretningsadresse?.poststed ?? h.postadresse?.poststed ?? null;
    const score = scoreNameMatch(cleanName, h.navn, postalCode ?? null, hitPostal);
    if (score === 1.0) exactTies++;
    if (!best || score > best.confidence) {
      best = {
        orgnumber: h.organisasjonsnummer,
        name: h.navn,
        confidence: score,
        brreg_postal: hitPostal,
        brreg_poststed: hitPoststed,
        address: formatBrregAddress(h.forretningsadresse ?? h.postadresse ?? null),
      };
    }
  }
  if (best) best.exact_ties = exactTies;

  // Threshold: only return matches at confidence ≥ 0.9.
  const result: BrregHit | null = (best && best.confidence >= 0.9) ? best : null;
  lookupCache.set(cacheKey, result);
  return result;
}

// ─── Name+kommune search, raw hits (dev-request 2026-09-14-opplevagent- ──
//     karantene-utgang-brreg-krav, Trinn B) ───────────────────────────────
//
// findOrgnumberByName() above collapses to a single best-SCORED hit and has
// no kommunenummer param — not usable for Trinn B, whose own decision rule
// (services/experience-orgnr-from-name-kommune.ts) is exact-one-hit-vs-
// ambiguous, never "highest score wins". This is a second, independent
// search entry point: GET /enheter?navn=<navn>&kommunenummer=<knr>&size=5,
// returning the RAW hits, unscored — Trinn B applies its OWN corroboration
// rule (exact-one-hit / address-match / domain-match) on top of these, not
// this file's score>=0.9 rule (that rule stays exactly as-is for every
// existing findOrgnumberByName caller — nothing here changes it).
//
// Empirically verified (2026-09-17, manual curl against the real Brreg API)
// that `kommunenummer` is honoured as a genuine server-side filter, not
// ignored: a kommune with no matching entity returns 0 hits, not the
// unfiltered name-only count.
//
// Same fetch/timeout/error-handling/JSON-parsing shape as findOrgnumberByName
// above (fetchWithTimeout, BRREG_BASE_URL/BRREG_SEARCH_PATH, try/catch-
// returns-empty-array-never-throws) — deliberately not merged into that
// function, which has its own callers relying on its existing single-best-
// hit/scored-threshold return shape.
export type BrregNameKommuneHit = {
  orgnumber: string;
  name: string;
  address: string | null;
};

// Own small per-process cache, keyed "<name>|<kommunenummer>" — mirrors
// lookupCache's convention above. Caching here is a nice-to-have (Trinn B's
// batches are small and each row is looked up at most once per tick), not a
// requirement — kept simple and separate from lookupCache/verifyCache/etc.
const nameKommuneCache: Map<string, BrregNameKommuneHit[]> = new Map();

export function __clearBrregNameKommuneCacheForTesting(): void {
  nameKommuneCache.clear();
}

/**
 * searchBrregByNameAndKommune(navn, kommunenummer) — GET /enheter?navn=
 * <navn>&kommunenummer=<knr>&size=5, returning the raw hits (orgnumber,
 * name, formatted address), completely UNSCORED. Never throws: any network/
 * parse error resolves to an empty array (same convention as
 * findOrgnumberByName's own try/catch-returns-null, adapted to this
 * function's array return shape) — a caller must treat an empty array as
 * "no hits found", indistinguishable from a genuine zero-hit Brreg response.
 */
export async function searchBrregByNameAndKommune(
  navn: string,
  kommunenummer: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BrregNameKommuneHit[]> {
  const cleanName = (navn || "").trim();
  const cleanKommunenummer = (kommunenummer || "").trim();
  if (!cleanName || !cleanKommunenummer) return [];

  const cacheKey = `${normaliseName(cleanName)}|${cleanKommunenummer}`;
  if (nameKommuneCache.has(cacheKey)) return nameKommuneCache.get(cacheKey) ?? [];

  const url = `${BRREG_BASE_URL}${BRREG_SEARCH_PATH}?navn=${encodeURIComponent(cleanName)}&kommunenummer=${encodeURIComponent(cleanKommunenummer)}&size=5`;
  let res: Response;
  try {
    res = await fetchWithTimeout(url, REQUEST_TIMEOUT_MS, fetchImpl);
  } catch (err) {
    console.warn("[brreg-client] searchBrregByNameAndKommune fetch failed:", err instanceof Error ? err.message : err);
    return [];
  }
  if (!res.ok) return [];

  let json: any;
  try {
    json = await res.json();
  } catch {
    return [];
  }

  const enheter: RawEnhet[] =
    (json && json._embedded && Array.isArray(json._embedded.enheter))
      ? json._embedded.enheter as RawEnhet[]
      : [];

  const hits: BrregNameKommuneHit[] = [];
  for (const h of enheter) {
    if (!h || typeof h.organisasjonsnummer !== "string" || typeof h.navn !== "string") continue;
    hits.push({
      orgnumber: h.organisasjonsnummer,
      name: h.navn,
      address: formatBrregAddress(h.forretningsadresse ?? h.postadresse ?? null),
    });
  }

  nameKommuneCache.set(cacheKey, hits);
  return hits;
}
