/**
 * experiences-a2a.ts — Forenklet A2A JSON-RPC 2.0 router for Opplevagent (opplevagent.no)
 *
 * orchestrator-pr-19: Host-aware A2A endpoint for the experiences vertical.
 * Mirrors src/routes/dental-a2a.ts.
 *
 * Supported methods:
 *   message/send  — natural-language or structured experience discovery
 *   tasks/send    — backward-compat alias for older A2A clients (<0.3)
 *
 * Skill `book_gardssalg` (O5-7): a message/send (or tasks/send) that names
 * skillId "book_gardssalg" (params.skillId, params.metadata.skillId or
 * params.message.metadata.skillId) and carries the booking fields as message
 * data runs the book_gardssalg MCP tool's own chain
 * (experiences-mcp.ts runBookGardssalgWithFunnelOutcome): same validation,
 * gates, caps, texts and O5-8 outcome row, and the same side-effect quota
 * numbers in an A2A bucket of its own.
 *
 * Intentionally does NOT implement tasks/get, tasks/list, or
 * agent/authenticatedExtendedCard: experience discovery is stateless
 * (request/response) so task-lifecycle methods add no value in v0.1.
 * They are NOT advertised in getExperiencesAgentCard().
 *
 * HOST ISOLATION: every query goes through the experiences store against
 * /data/experiences.db (getDb('experiences')) — NEVER the rfb `agents`
 * table or the dental DB. This router is mounted ONLY behind the
 * opplevagent.no host gate in src/index.ts.
 *
 * Rate-limiting note (same situation as dental-a2a):
 *   In src/index.ts the global `app.use("/a2a", jsonRpcLimiter)` is mounted
 *   AFTER the opplevagent host-gate. Because the gate calls
 *   experiencesA2aRouter(req, res, next) instead of next(), opplevagent
 *   requests never reach the global limiter mount. This router therefore
 *   applies `jsonRpcLimiter` (200 req / 15 min per IP) by importing it from
 *   security.ts. If the gate ordering ever changes and both limiters fire,
 *   the tighter of the two wins — harmless.
 */

import { isPlausibleNorwayCoord } from "../services/geo-distance";
import { Router, Request, Response } from "express";
import { z } from "zod";
import {
  discoverExperiences,
  discoverExperiencesFylkeFirst,
  discoverExperiencesRelaxed,
  buildNearestNote,
  buildTermsMatchedNote,
  buildKommuneEmptyNote,
  buildLeftOutNote,
  buildRelaxationNote,
  buildNarrowingSuggestions,
  formatFilterLabels,
  KOMMUNE_TO_FYLKE_STEP,
  // dev-request 2026-06-23-experiences-richer-profiles, faithfulness-
  // inflow slice (2026-08-25): the single-experience-by-UUID intent reads
  // through the PUBLISH-GATED by-id variant — same PUBLISH_GATE_SQL as the
  // discover skill — so a quarantined or dedup-merged-away row answers
  // with the same not-found text as a missing id.
  getPublishedExperienceById,
  listCategories,
  searchGardssalgProviders,
  type DiscoverFilter,
  type GardssalgSearchFilter,
  type RelaxedDiscoverResult,
} from "../services/experience-store";
import {
  AMBIGUOUS_PLACE_WORDS,
  interpretDiscoverQuery,
  interpretDiscoverQueryNearTown,
  isStockfishPurchase,
  leftOutCategories,
  matchesAsWordPrefix,
  parseExperiencesIntent,
  readAsNearTown,
  GARDSSALG_CATEGORY,
  NEAR_PLACE_RADIUS_KM,
} from "../services/experiences-query-intent";
import { isKnownActivityWord, searchWordVariants } from "../services/opplevagent-search-words";
import { cityToFylke } from "../services/norway-fylke";
import { isKommuneName } from "../services/norway-place-points";
import { foreignPlaceIn } from "../services/outside-norway";
import { safeHonestCatalogCount } from "../services/honest-count";
import { getExperiencesAgentCard } from "../services/experiences-agent-card";
import { jsonRpcLimiter } from "../middleware/security";
import { conversationService, buildRequestMeta, isInternalTraffic, type RequestMeta } from "../services/conversation-service";
import { a2aLookupCountable } from "../services/a2a-traffic-classifier";
import { hashIP } from "../services/analytics-service";
import { recordA2aDelivery } from "../services/profile-ai-deliveries";
import { aiProfileLinksJson } from "../middleware/ai-profile-links";
import { a2aMessageData } from "../utils/a2a-message";
import { capFreeText, capName } from "../utils/free-text";
import { rpcInternalErrorReply } from "../utils/internal-error";
// The booking object (isBookingPaused under the hood, same as
// experiences-mcp.ts's discover_gardssalg tool): searchGardssalgProviders()'s
// base WHERE clause already excludes catalog_hidden=1 rows entirely, so no
// catalog_hidden arg is needed. One shared note source (dev-request
// 2026-10-22-opplevagent-mine-valg-gardssalg, G1 item 7).
import { gardssalgBookingStatus } from "../services/gardssalg-booking-gate";
import rateLimit from "express-rate-limit";
import { MCP_RATE_LIMIT_PROFILES, googleRangesAwareMax, sendMcpRateLimited } from "../middleware/mcp-rate-limit";
import { aiClientFromHeaders, sourceClientLabel } from "../utils/url-utm";
// Types only: the router itself is require()d on use (it starts a session
// timer when loaded), as mcp-tool-manifest.ts does.
import type { BookGardssalgArgs } from "./experiences-mcp";

export { parseExperiencesIntent };

const router = Router();

// dev-request 2026-07-25-gardssalg-a2a-nl-routing: same convention as
// booking-store.ts / opplevelser.ts / experiences-mcp.ts's discover_gardssalg
// tool (APP_URL = process.env.APP_URL || "https://opplevagent.no") — used to
// build the gårdssalg profile_url below, mirroring that tool's formatting
// exactly.
const APP_URL = process.env.APP_URL || "https://opplevagent.no";

// ─── Conversation logging (dev-request 2026-07-10-opplevagent-conversation-logging, slice 1) ──
// Deliberate, narrow exception to this file's "never touch the rfb DB" host
// isolation: `conversations` is a SHARED cross-vertical table living in the
// MAIN db (see conversation-service.ts), tagged per-row with vertical_id —
// it is not experience CONTENT, it is agent-traffic observability, and the
// dev-request's whole point is to start populating it for 'experiences' so
// slice 2's vertical-filter (and the future /samtaler-style page) has real
// data. Experience content queries still go exclusively through
// experience-store.ts / getDb('experiences') — untouched by this.
//
// FAIL-OPEN IS ABSOLUTE: these are live, agent-facing endpoints. A logging
// failure (DB hiccup, unexpected shape) must NEVER change the response a
// real agent gets — every call site wraps this in try/catch and ignores it.
export interface ExperiencesRequestCtx {
  requestMeta?: RequestMeta;
  clientIdentity?: string;
}

function logExperiencesInteraction(opts: {
  skill: string;
  queryText?: string;
  ctx?: ExperiencesRequestCtx;
}): void {
  conversationService.startConversation({
    verticalId: "experiences",
    source: "a2a",
    queryText: opts.queryText || opts.skill,
    clientIdentity: opts.ctx?.clientIdentity,
    requestMeta: opts.ctx?.requestMeta,
    autoRespond: false,
  });
}

// ─── JSON-RPC helpers ────────────────────────────────────────

function rpcOk(id: unknown, result: unknown) {
  return { jsonrpc: "2.0", result, id };
}
function rpcErr(id: unknown, code: number, message: string, data?: unknown) {
  const err: Record<string, unknown> = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: "2.0", error: err, id };
}

/**
 * The answer to a request that failed inside the handler: JSON-RPC's generic
 * -32603 "Internal error", without the detail. dev-request
 * 2026-10-17-integrasjonstest-oppfolging, slice I-Y3 (FUNN
 * a2a-mcp-intern-feiltekst-rest): the error's own message went to the caller
 * as `data`, as Finn-tannlege A2A's did until slice I-Y2. The detail is
 * logged instead, without the request (`where` says which step failed;
 * utils/internal-error.ts).
 */
function rpcInternalError(id: unknown, where: string, err: unknown) {
  return rpcInternalErrorReply("experiences-a2a", id, where, err);
}

// ─── Zod envelope schema ─────────────────────────────────────

const RpcEnvelopeSchema = z.object({
  jsonrpc: z.literal("2.0"),
  method: z.string(),
  params: z.unknown().optional(),
  id: z.union([z.string(), z.number(), z.null()]),
});

// ─── Text extractor (mirrors dental a2a.ts approach) ─────────

// The text is cut to MAX_FREE_TEXT_CHARS (2000) by the helper the three
// platforms share (utils/free-text.ts, dev-request 2026-10-17-integrasjonstest-
// oppfolging, slice I-Y), at a word boundary. This file used to cut at 2000
// itself, in the middle of a word, and the piece before the cut was read
// («Bergen» of «Bergensbanen» as the kommune). A word the cut splits is now
// dropped whole.

function extractText(msg: unknown): string | null {
  if (typeof msg === "string") return capFreeText(msg);
  if (msg && typeof msg === "object") {
    const m = msg as Record<string, unknown>;
    if (typeof m.text === "string" && m.text) return capFreeText(m.text);
    if (Array.isArray(m.parts)) {
      for (const p of m.parts) {
        if (!p || typeof p !== "object") continue;
        const part = p as Record<string, unknown>;
        if (typeof part.text === "string" && part.text) {
          if (part.type !== undefined && part.type !== "text") continue;
          if (part.kind !== undefined && part.kind !== "text") continue;
          return capFreeText(part.text);
        }
      }
    }
  }
  return null;
}

// ─── Intent parser ───────────────────────────────────────────
// parseExperiencesIntent() and its helpers (FYLKER, matchesAsWordPrefix,
// detectKommune, detectRegion) live in services/experiences-query-intent.ts
// (dev-request 2026-10-16-opplevagent-mcp-fritekst-query, S1), shared with the
// MCP tool. Re-exported here so existing callers keep importing it from this
// router.

/**
 * The search words of a message in which parseExperiencesIntent() found
 * nothing ("hvalsafari"), read by interpretDiscoverQuery() — the interpreter
 * discover_experiences and REST /discover?q= use (dev-request 2026-10-16-
 * opplevagent-mcp-fritekst-query, S5). parseExperiencesIntent() itself is
 * unchanged. Asked for only when messageAsSearch() has no answer. Undefined, so
 * the message keeps its count:0 answer:
 *   - when it names a place outside Norway ("kongekrabbe i Russland") or asks
 *     to buy food ("kjøpe tørrfisk"): the early returns of discover_experiences
 *     and REST run before the interpreter (felles regel 3), and a Norwegian
 *     row that mentions Russia must not answer a question about Russia;
 *   - when the interpreter reads a place that parseExperiencesIntent() does
 *     not know ("hvalsafari i Nord-Norge", "i Lyngen", "Hordaland"): the place
 *     words are no search words there, so the rest alone would answer a place
 *     question with rows from the whole country.
 */
function messageSearchTerms(text: string, read = interpretDiscoverQuery(text)): string[] | undefined {
  if (foreignPlaceIn(text) || isStockfishPurchase(text)) return undefined;
  if (read.kommune || read.kommuner || read.fylke || read.fylker || read.near) return undefined;
  return read.terms;
}

/**
 * A message with a Norwegian place no experience mentions («Sandvika»,
 * «badstue i Høvik»): what is near it, or the nearest that has the words, as
 * discover_experiences and REST answer it. Null for any other message, and
 * when only something without the words, the activity, the season, the weather
 * or indoors/outdoors asked for is near.
 */
function messageNearPlace(text: string, { near, terms, category, not_categories, season, weather, indoor_outdoor }: ReturnType<typeof interpretDiscoverQuery>) {
  if (!near || foreignPlaceIn(text) || isStockfishPurchase(text) || category === GARDSSALG_CATEGORY) return null;
  const asked = { category, not_categories, season, weather, indoor_outdoor, text_terms: terms };
  const filter = { lat: near.lat, lng: near.lng, radius_km: NEAR_PLACE_RADIUS_KM, ...asked };
  const { results, relaxedKeys, textTermsMatched } = discoverExperiencesRelaxed(filter, 20, { nearestOfKind: true });
  const hasActivity = terms?.some(isKnownActivityWord);
  if (results.length === 0 || relaxedKeys.some((k) => k !== "radius_km" && !(k === "text_terms" && hasActivity))) return null;
  const summary = (relaxedKeys.includes("radius_km")
    ? buildNearestNote(near.name, NEAR_PLACE_RADIUS_KM, results[0].distance_km)
    : `Fant ${results.length} opplevelse(r) innen ${NEAR_PLACE_RADIUS_KM} km fra ${near.name}, de nærmeste først. / ` +
      `Found ${results.length} experience(s) within ${NEAR_PLACE_RADIUS_KM} km of ${near.name}, nearest first.`) +
    (textTermsMatched !== undefined ? ` ${buildTermsMatchedNote(terms?.length ?? 0, textTermsMatched)}` : "");
  return { results, summary, filter: { near, radius_km: NEAR_PLACE_RADIUS_KM, ...asked } };
}

/** Words that say where or how in general; an experience has them in its text by chance («utenfor sentrum», sheepskin for «sola skinner»). */
const GENERAL_PLACE_WORDS: ReadonlySet<string> = new Set(["sentrum", "downtown", "centre", "center", "byen", "området", "regionen", "nærheten", "naturen", "skinner"]);
/** «vinteraktiviteter», «rains», «inne»: what parseExperiencesIntent() reads from the start of a word. */
const CONSTRAINT_WORDS = {
  season: /^(vinter|winter|sommer|summer|vår|spring|høst|autumn|fall)/,
  weather: /^(regn|rain|snø|snow|sol|clear)/,
  // not «innen 50 km», «uten bil», «utenfor»
  indoor_outdoor: /^(inne(?!n$|nfor|nlands|hold)|indoor|ute(?!n$|nfor|nlands)|outdoor|friluft)/,
} as const;
const PLACE_KEYS = ["kommune", "kommuner", "fylke", "fylker"] as const;
const FROM_TO = /(?<!\p{L})(?:fra|from)\s+\p{L}+\s+(?:til|to)\s+(?=\p{L})/giu;
const EVERYDAY_PLACE_WORDS: ReadonlySet<string> = new Set(Object.keys(AMBIGUOUS_PLACE_WORDS).map((w) => w.toLowerCase()));
/**
 * Whether `place` is an everyday word here («når sola skinner»), which the
 * interpreter leaves out on purpose, and not the place: «sola», «Sola museum»,
 * «hol rafting», «aktiviteter hol», «Sola strand», «Strandaområdet».
 */
function isEverydayUse(place: string, text: string, words: string[]): boolean {
  const name = place.toLowerCase(), said = text.trim().split(/\s+/);
  if (!EVERYDAY_PLACE_WORDS.has(name) || words.some((t) => t.startsWith(name) && /(?:område(?:t|ne)|region(?:en)?|distriktet|traktene)$/.test(t))) return false;
  const capital = said.includes(place);
  const outermost = words.includes(name) && [said[0], said[said.length - 1]].some((w) => w!.toLowerCase() === name);
  if (said.length === 1 || (capital && said.length === 2)) return false;
  return !(capital || outermost) || !words.every((t) => t === name || isKnownActivityWord(t));
}
/** «fra Oslo til Tromsø» is about Tromsø; «fra Bergen til fjorden» still about Bergen. */
function aboutTheDestination(text: string): string {
  const there = text.replace(FROM_TO, "i ");
  if (there === text) return text;
  try {
    const read = interpretDiscoverQueryNearTown(there);
    return read.near || PLACE_KEYS.some((k) => read[k] !== undefined) ? there : text;
  } catch {
    return text; // the handler's own search answers with the error
  }
}
const inPattern = (word: string) => word.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
/** «nordlys i januar», «kajakk i helga», «padling på fjorden»: when, or where in general, and no place with a name. */
const NO_NAMES: ReadonlySet<string> = new Set([
  "januar", "februar", "mars", "april", "mai", "juni", "juli", "august", "september", "oktober", "november", "desember",
  "january", "february", "march", "may", "june", "july", "october", "december",
  "helg", "helga", "helgen", "helgene", "kveld", "kvelden", "natt", "natten", "ferien", "romjula", "jula", "julen", "julaften", "nyttår", "påske", "påska", "påsken", "pinsen",
  "weekend", "weekends", "evening", "night", "morning", "christmas", "easter",
  "fjord", "fjorden", "fjordene", "sjøen", "havet", "vannet", "elva", "elven", "stranda", "stranden", "fjellet", "fjell", "skogen", "vidda", "isen", "snøen",
]);
/** The word after one of these is a place, known or not («kajakk i Nydalen»); after «fra» only with a capital («fra Nydalen», not «fra båt»). */
function standsAsPlace(text: string, word: string): boolean {
  if (NO_NAMES.has(word)) return false;
  const after = (prepositions: string, by: string, name: string) => new RegExp(`(?<!\\p{L})(?:${prepositions})\\s+${inPattern(name)}(?!\\p{L})`, "u").test(by);
  return after("i|på|ved|nær|rundt|nærheten av|in|at|near|around|on|close to", text.toLowerCase(), word)
    || after("fra|til|utenfor|from|to|outside", text, word.charAt(0).toUpperCase() + word.slice(1));
}
/** «alt unntatt kajakk» asks for no kayak; no search here reads that, so the word is no filter either. */
const NEGATION = /(?<!\p{L})(?:ikke|unntatt|bortsett fra|annet enn|except|other than|not)(?!\p{L})/iu;

/**
 * What a message asks for: interpretDiscoverQueryNearTown()'s reading, as
 * discover_experiences and REST /discover?q= have it, and beside it what only
 * parseExperiencesIntent() reads, which knows a place, a season, the weather
 * and indoors/outdoors from a part of a word («Bergensområdet»,
 * «vinteraktiviteter», «when it rains»). `words` are the search words left;
 * `read` are those that gave a place or a constraint, never what a hit must
 * have; `nearTown` is the reading for messageNearPlace().
 */
function readMessage(text: string) {
  // «uten friluft» is no wish for the outdoors.
  const { rest: said } = leftOutCategories(text);
  const older = parseExperiencesIntent(said);
  const { hasContent: _hasContent, terms = [], ...asked } = interpretDiscoverQueryNearTown(text);
  // «hol rafting», «sola museum»: a kommune without experiences, read as its fylke with the name first, is still the kommune.
  const first = terms[0];
  if (asked.fylke && older.kommune && (terms.length > 1 || asked.category) && first === older.kommune.toLowerCase() && EVERYDAY_PLACE_WORDS.has(first) && text.trim().toLowerCase().startsWith(first) && isKommuneName(first) && cityToFylke(first) === asked.fylke) {
    delete asked.fylke;
    asked.kommune = older.kommune;
    terms.shift();
  }
  const words = terms.filter((t) => !GENERAL_PLACE_WORDS.has(t));
  const read = new Set<string>();
  // An activity («snøscooter», «fallskjerm») is no weather or season.
  const take = (by: string[]) => {
    if (by.length > 0 && by.every(isKnownActivityWord)) return false;
    for (const t of by) if (!isKnownActivityWord(t)) read.add(t);
    return true;
  };
  const constraint = <K extends keyof typeof CONSTRAINT_WORDS>(key: K, alsoWithout: boolean) => {
    if (asked[key] !== undefined || older[key] === undefined) return;
    const by = words.filter((t) => CONSTRAINT_WORDS[key].test(t));
    if ((by.length > 0 || alsoWithout) && take(by)) (asked as DiscoverFilter)[key] = older[key];
  };
  constraint("season", false); // «vår» is also «our»
  constraint("weather", /fint vær/i.test(said));
  constraint("indoor_outdoor", /friluft/i.test(said)); // also read as a category
  // «friluftsliv» is being outdoors, more than the one category with that word in its name.
  if (asked.category === "natur_friluft" && asked.indoor_outdoor === "outdoor" && /friluft/i.test(said)) delete asked.category;
  const olderPlace = older.kommune ?? older.kommuner?.join() ?? older.fylke;
  if (olderPlace && !asked.near && !PLACE_KEYS.some((k) => asked[k] !== undefined)) {
    const by = words.filter((t) => { const o = parseExperiencesIntent(t); return (o.kommune ?? o.kommuner?.join() ?? o.fylke) === olderPlace; });
    if (!isEverydayUse(older.kommune ?? "", text, words) && take(by)) for (const k of ["kommune", "kommuner", "fylke"] as const) if (older[k] !== undefined) (asked as Record<string, unknown>)[k] = older[k];
  }
  const left = words.filter((t) => !read.has(t));
  return { asked, words, read, nearTown: { hasContent: true, ...asked, terms: left.length > 0 ? left : undefined } };
}

type Found = RelaxedDiscoverResult["results"][number];
const ownTexts = (row: Found) => [row.title, row.title_no, row.description];
/** Where the search looks for a word (text_terms), the subcategory too: Raumabanen has «tog» only there. */
const searchedTexts = (row: Found) => [...ownTexts(row), row.subcategory];
/** Whether a row says `word`, or another word for an activity: at the start of one of its words, but for the ending («clear skies» is not «huskies», «Andenes» not «Hestmanden»). */
function says(row: Found, word: string, textsOf = searchedTexts): boolean {
  const starts = [word.length >= 6 ? word.slice(0, -2) : word, ...(isKnownActivityWord(word) ? searchWordVariants(word) : [])];
  return new RegExp(`(?<!\\p{L})(?:${starts.map(inPattern).join("|")})`, "iu").test([...textsOf(row), row.kommune, ...row.tags].join(" "));
}

/** «Ingen av dem nevner «nydalen»»: the words that no experience in the answer has, also not as the last part of a longer word («fjellhytte»). */
function noneMentions(words: string[], shown: Found[]): string {
  const texts = shown.flatMap(searchedTexts).join(" ");
  const missing = words.slice(0, 10).filter((t) => !shown.some((r) => says(r, t)) && !new RegExp(`\\p{L}{3}${inPattern(t)}(?!\\p{L})`, "iu").test(texts));
  if (missing.length === 0) return "";
  const named = missing.map((t) => `«${t}»`).join(", ");
  return `Ingen av dem nevner ${named}. / None of them mentions ${named}.`;
}

/**
 * The message searched as REST /discover?q= does it. The place, the season, the
 * weather and the category are filters, and so is an activity in it
 * («hundesledetur i Tromsø» is the dog sledding there, not everything in
 * Tromsø). Any other word («kos for barn i Bergen») decides only what comes
 * first. The place is kept, a kommune with nothing gives its fylke, and what
 * was let go of is in relaxedKeys and `note`. Null when nothing is found or the
 * message is not for this: the older reading below then answers as before. So
 * also for
 *   - a town and no more («Geilo»), or with words that are in no experience:
 *     what is near the town, below;
 *   - only words, when not all of them are in one experience. Fewer of them only
 *     when one is an activity and no other word stands as a place
 *     («king crab fishing», not «kajakk i Nydalen»).
 * Only words, and all of them found, is the keyword answer below: an empty filter.
 */
function messageAsSearch(text: string, { asked, words, read }: ReturnType<typeof readMessage>): { filter: DiscoverFilter; relaxed?: RelaxedDiscoverResult; note?: string } | null {
  if (foreignPlaceIn(text) || isStockfishPurchase(text) || NEGATION.test(leftOutCategories(text).rest) || asked.near || asked.category === GARDSSALG_CATEGORY) return null;
  const { near: _near, ...where } = asked;
  const placeKeys = PLACE_KEYS.filter((k) => where[k] !== undefined);
  // What is left out («uten museum») is no search on its own.
  const { not_categories } = where;
  const usable = (r: RelaxedDiscoverResult) => r.results.length > 0 && Object.entries(r.appliedFilter).some(([k, v]) => k !== "not_categories" && v !== undefined);
  const unknownPlace = placeKeys.length === 0 && words.some((t) => !read.has(t) && !isKnownActivityWord(t) && standsAsPlace(text, t));
  if (Object.keys(where).every((k) => k === "not_categories")) {
    if (words.length === 0) return not_categories ? { filter: { not_categories } } : null;
    if (discoverExperiences({ ...where, text_terms: words }, 1).length > 0) return { filter: {} };
    if (!words.some(isKnownActivityWord) || unknownPlace) return null;
    const relaxed = discoverExperiencesRelaxed({ ...where, text_terms: words }, 20);
    return usable(relaxed) ? { filter: { ...where, text_terms: words }, relaxed, note: noneMentions(words, relaxed.results) } : null;
  }
  const town = readAsNearTown({ hasContent: true, ...where, terms: words });
  if (town && !town.terms && !town.category) return null;
  // A category is not the place: «museum i Nydalen», «Andenes med overnatting» (nothing there, but experiences that name Andenes).
  // With a season or the weather too, the older reading would answer with everything in it.
  if (placeKeys.length === 0 && where.category !== undefined && where.season === undefined && where.weather === undefined && where.indoor_outdoor === undefined && words.some((t) => !isKnownActivityWord(t))) {
    if (unknownPlace) return null;
    const names = words.filter((t) => !isKnownActivityWord(t));
    const inIt = (filter: DiscoverFilter, textsOf = searchedTexts) => discoverExperiences({ ...filter, text_terms: words }, 100).some((r) => names.every((t) => says(r, t, textsOf)));
    // A subcategory elsewhere is no reason to let go of the category: «overnatting og mattur» stays places to stay.
    if (!inIt(where) && inIt({ not_categories }, ownTexts)) return null;
  }

  const must = words.filter((t) => !read.has(t) && (isKnownActivityWord(t) || (where.fylke !== undefined && cityToFylke(t) === where.fylke)));
  // A word that gave the place or the season may still name something («flåmsbana»); a short one («inne», «rains») does not.
  const others = words.filter((t) => !must.includes(t) && (!read.has(t) || t.length >= 7));
  const search = (terms: string[]) => discoverExperiencesRelaxed({ ...where, ...(terms.length > 0 ? { text_terms: terms } : {}) }, 20, { protectKeys: placeKeys, widenKommuneToFylke: true });
  let relaxed = search(must);
  if (!usable(relaxed)) return null;
  let wordsGone = relaxed.relaxedKeys.includes("text_terms") && relaxed.textTermsMatched === undefined;
  // «hundekjøring med overnatting i Tromsø»: the dog sledding there, before what else there is to stay in.
  if (wordsGone && must.length > 0 && where.category !== undefined) {
    const { category: _category, ...anyKind } = where;
    const activity = discoverExperiencesRelaxed({ ...anyKind, text_terms: must }, 20, { protectKeys: placeKeys, widenKommuneToFylke: true });
    if (usable(activity) && (!activity.relaxedKeys.includes("text_terms") || activity.textTermsMatched !== undefined)) {
      relaxed = { ...activity, relaxedKeys: ["category", ...activity.relaxedKeys] };
      wordsGone = false;
    }
  }
  if (town && wordsGone) return null;
  const filter: DiscoverFilter = { ...where, ...(must.length > 0 ? { text_terms: must } : {}) };
  if (others.length === 0) return { filter, relaxed };

  // The ones with the most of all the words come first: every word, or more of them than the activity alone.
  const most = search([...must, ...others]);
  const matched = most.relaxedKeys.length === 0 ? must.length + others.length : most.relaxedKeys.join() === "text_terms" ? most.textTermsMatched ?? 0 : 0;
  const inResult = new Set(relaxed.results.map((r) => r.id));
  let first = matched > (must.length > 0 ? 1 : 0) ? most.results.filter((r) => others.some((t) => says(r, t))) : [];
  if (must.length > 0 && !wordsGone && first.some((r) => inResult.has(r.id))) first = first.filter((r) => inResult.has(r.id));
  if (wordsGone && first.length > 0) return { filter: { ...where, text_terms: [...must, ...others] }, relaxed: most };
  const ids = new Set(first.map((r) => r.id));
  const results = [...first, ...relaxed.results.filter((r) => !ids.has(r.id))].slice(0, 20);
  const note = [
    first.length === 0 || results.length === first.length || others.every((t) => read.has(t)) ? ""
      : first.length === 1 ? "Den første har flest av ordene i spørsmålet. / The first one has the most of the words in the question."
      : `De ${first.length} første har flest av ordene i spørsmålet. / The first ${first.length} have the most of the words in the question.`,
    noneMentions(others.filter((t) => !read.has(t)), results),
  ].filter(Boolean).join(" ");
  return { filter, relaxed: { ...relaxed, results }, note: note || undefined };
}

// ─── Gårdssalg intent detection (dev-request 2026-07-25-gardssalg-a2a-nl-
// routing) ──────────────────────────────────────────────────────────────
// Gårdssalg producers (Brreg-registered Norwegian farm-sale drink producers
// — bryggeri/cideri/vingård/destilleri/mjøderi/seltzeri) live in
// `experience_providers`, a DISTINCT dataset from the generic `experiences`
// table parseExperiencesIntent()/discoverExperiencesRelaxed() query. Before
// this dev-request, message/send ALWAYS fell through to the generic
// discover branch below, so a query like "hvor kan jeg booke en
// sidersmaking i Hardanger?" never matched a real gårdssalg producer.
//
// Producer-type keywords are checked in priority order (first match wins)
// because some are substrings of others (e.g. "sideri" vs "sider") — see
// the dev-request spec for why the order below is deliberate, not
// alphabetical. All matching goes through matchesAsWordPrefix (never a raw
// regex \b — see that function's own doc comment for why æøå require it).
const GARDSSALG_PRODUCER_TYPE_KEYWORDS: Array<[keyword: string, producerType: string]> = [
  ["bryggeri", "bryggeri"],
  ["sideri", "cideri"],
  ["cideri", "cideri"],
  ["sider", "cideri"],
  ["vingård", "vingård"],
  ["destilleri", "destilleri"],
  ["brenneri", "destilleri"],
  ["mjøderi", "mjøderi"],
  ["mjød", "mjøderi"],
  ["seltzeri", "seltzeri"],
  ["seltzer", "seltzeri"],
];

// Gårdssalg-intent-only trigger words: signal gårdssalg intent WITHOUT
// implying a specific producer_type. Checked only when no producer-type
// keyword matched. Note: "bryggeribesøk" and "sidersmaking" do NOT need an
// entry here — they already contain "bryggeri"/"sider" as word-prefix
// substrings and are caught by the table above (verified in
// experiences-a2a.test.ts rather than assumed).
const GARDSSALG_INTENT_TRIGGER_WORDS: string[] = ["gårdssalg", "gårdsbutikk"];

export function detectGardssalgIntent(lower: string): { isGardssalg: boolean; producer_type?: string } {
  for (const [keyword, producerType] of GARDSSALG_PRODUCER_TYPE_KEYWORDS) {
    if (matchesAsWordPrefix(lower, keyword)) {
      return { isGardssalg: true, producer_type: producerType };
    }
  }
  for (const keyword of GARDSSALG_INTENT_TRIGGER_WORDS) {
    if (matchesAsWordPrefix(lower, keyword)) {
      return { isGardssalg: true };
    }
  }
  return { isGardssalg: false };
}

/**
 * Whether a message/send counts as an AI lookup («AI-søk», dev-request
 * 2026-10-13-statistikk-riktig-for-investorer, S7): it asked something, an
 * external caller (not spam, a probe or our own traffic) got data back, under
 * the per-IP cap (a2a-traffic-classifier.ts a2aLookupCountable). Logged with
 * the call by mcp-usage-logger.ts.
 *
 * Asked something = categories, an experience by id, a gårdssalg search, or a
 * discover with a parsed filter. A discover with no filter (an empty message,
 * data {}, or only a sort order) answers with the first 20 published rows,
 * which is not an answer to a question.
 */
export function experiencesAskedSomething(result: object): boolean {
  const md = (result as { result?: { metadata?: { skill?: unknown; filter?: unknown } } }).result?.metadata;
  if (md?.skill === "opplevelser_categories" || md?.skill === "opplevelser_info" || md?.skill === "gardssalg_discover") return true;
  const filter = md?.filter;
  return md?.skill === "opplevelser_discover" && !!filter && typeof filter === "object" &&
    Object.entries(filter as Record<string, unknown>).some(([k, v]) => k !== "sort" && v !== undefined && v !== null && v !== "");
}

function a2aRequestCountable(ipHash: string, meta: RequestMeta, params: unknown, result: object): boolean {
  const message = params && typeof params === "object" ? (params as Record<string, unknown>).message : undefined;
  const text = extractText(message);
  // A DataPart counts as message.data (I-X, utils/a2a-message.ts).
  const data = a2aMessageData(message);
  return a2aLookupCountable({
    vertical: "experiences",
    ipHash,
    text: text ?? (data !== undefined ? JSON.stringify(data) : ""),
    ua: meta.userAgent,
    hasStructuredData: !text,
    isInternal: isInternalTraffic(meta),
    askedSomething: experiencesAskedSomething(result),
    response: result,
  });
}

// ─── message/send handler (exported for unit tests) ──────────

export function handleExperiencesMessageSend(
  params: unknown,
  id: unknown,
  ctx?: ExperiencesRequestCtx
): object {
  const p = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
  const message = p.message;

  if (!message) {
    return rpcErr(id, -32602, "Invalid params: 'message' required");
  }

  // Parse intent
  const messageText = extractText(message);
  const searchText = aboutTheDestination(messageText ?? "");
  let filter: DiscoverFilter = {};

  if (messageText) {
    filter = parseExperiencesIntent(leftOutCategories(searchText).rest);
  } else if (message && typeof message === "object") {
    // message.data, or the first standard DataPart (I-X, utils/a2a-message.ts).
    const data = a2aMessageData(message);
    if (data && typeof data === "object") {
      const d = data as Record<string, unknown>;
      // Slice I-Y2: the data's strings are cut to MAX_FREE_TEXT_CHARS
      // (utils/a2a-message.ts), and the place names to MAX_NAME_CHARS
      // (utils/free-text.ts), as in discover_experiences.
      if (typeof d.fylke === "string") filter.fylke = capName(d.fylke);
      if (typeof d.kommune === "string") filter.kommune = capName(d.kommune);
      if (typeof d.category === "string") filter.category = d.category;
      if (d.indoor_outdoor === "indoor" || d.indoor_outdoor === "outdoor" || d.indoor_outdoor === "both") {
        filter.indoor_outdoor = d.indoor_outdoor;
      }
      if (d.weather === "rain" || d.weather === "snow" || d.weather === "clear" || d.weather === "any") {
        filter.weather = d.weather;
      }
      if (typeof d.season === "string") filter.season = d.season;
      if (typeof d.group_size === "number") filter.group_size = d.group_size;
      if (typeof d.age === "number") filter.age = d.age;
      if (typeof d.max_price === "number") filter.max_price = d.max_price;
      if (typeof d.duration_max === "number") filter.duration_max = d.duration_max;
      if (typeof d.language === "string") filter.language = d.language;
      // near-me geo args (dev-request 2026-07-04-opplevagent-naer-meg-geosok,
      // item 2) — same lat/lng/radius_km/sort args as the REST discover
      // endpoint and the discover_experiences MCP tool.
      if (typeof d.lat === "number") filter.lat = d.lat;
      if (typeof d.lng === "number") filter.lng = d.lng;
      if (typeof d.radius_km === "number") filter.radius_km = d.radius_km;
      if (d.sort === "distance") filter.sort = d.sort;
    }
  }

  const lowerText = (messageText || "").toLowerCase();

  // Special intent: list categories
  if (
    lowerText.includes("kategori") ||
    lowerText.includes("categories") ||
    lowerText.includes("category")
  ) {
    try {
      const categories = listCategories();
      try { logExperiencesInteraction({ skill: "opplevelser_categories", queryText: messageText || undefined, ctx }); } catch { /* fail-open: never affects the response */ }
      return rpcOk(id, {
        taskId: `experiences-categories-${Date.now()}`,
        status: { state: "completed", timestamp: new Date().toISOString() },
        artifacts: [
          {
            artifactId: "categories",
            name: "experience-categories",
            parts: [{ kind: "data", data: { categories } }],
          },
        ],
        metadata: { skill: "opplevelser_categories" },
      });
    } catch (err: unknown) {
      return rpcInternalError(id, "message/send (opplevelser_categories)", err);
    }
  }

  // Special intent: single experience by UUID
  const idMatch = lowerText.match(
    /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/
  );
  if (idMatch) {
    try {
      // Publish-gated read (see the import comment above): a quarantined or
      // merged-away row answers with the same "Ingen opplevelse funnet"
      // artifact as a missing id.
      const exp = getPublishedExperienceById(idMatch[1]!);
      try { logExperiencesInteraction({ skill: "opplevelser_info", queryText: messageText || idMatch[1], ctx }); } catch { /* fail-open: never affects the response */ }
      if (!exp) {
        return rpcOk(id, {
          taskId: `experiences-info-${Date.now()}`,
          status: { state: "completed", timestamp: new Date().toISOString() },
          artifacts: [
            {
              artifactId: "experience",
              name: "experience",
              parts: [{ kind: "text", text: `Ingen opplevelse funnet med id ${idMatch[1]}` }],
            },
          ],
          metadata: { skill: "opplevelser_info", id: idMatch[1] },
        });
      }
      return rpcOk(id, {
        taskId: `experiences-info-${Date.now()}`,
        status: { state: "completed", timestamp: new Date().toISOString() },
        artifacts: [
          {
            artifactId: "experience",
            name: "experience",
            parts: [{ kind: "data", data: exp }],
          },
        ],
        metadata: { skill: "opplevelser_info", id: idMatch[1] },
      });
    } catch (err: unknown) {
      return rpcInternalError(id, "message/send (opplevelser_info)", err);
    }
  }

  // Special intent: gårdssalg (farm-sale drink producers) — a DISTINCT
  // dataset from the generic `experiences` table below, backed by
  // searchGardssalgProviders() over experience_providers. Must be checked
  // BEFORE the generic "Default: discover" fallback, or a query like
  // "hvor kan jeg booke en sidersmaking i Hardanger?" would silently fall
  // through to (and never match) the generic path.
  const gardssalgIntent = detectGardssalgIntent(leftOutCategories(lowerText).rest);
  if (gardssalgIntent.isGardssalg) {
    try {
      // kommune/fylke reuse the exact detectKommune()/FYLKER resolution
      // already baked into `filter` above (from parseExperiencesIntent(),
      // or from the structured message.data branch) — no second location
      // parse.
      const gardssalgFilter: GardssalgSearchFilter = {};
      if (filter.kommune) gardssalgFilter.kommune = filter.kommune;
      if (filter.fylke) gardssalgFilter.fylke = filter.fylke;
      if (gardssalgIntent.producer_type) gardssalgFilter.producer_type = gardssalgIntent.producer_type;

      // lat/lng/radius_km: reuse `filter`'s own extraction when present
      // (the structured-data-only path above already populated it, same as
      // the generic branch). The gårdssalg intent signal (unlike fylke/
      // kommune/category) can ALSO fire off free text (e.g. "sidersmaking"),
      // in which case parseExperiencesIntent() — untouched, never producing
      // lat/lng — is what filled `filter`; this independently reads
      // message.data too so a caller combining NL text (for intent) with a
      // structured lat/lng origin still gets geo-sorted gårdssalg results.
      // Scoped entirely to this branch — never touches `filter` itself, so
      // the shared generic-discover path below is completely unaffected.
      let gLat = typeof filter.lat === "number" ? filter.lat : undefined;
      let gLng = typeof filter.lng === "number" ? filter.lng : undefined;
      let gRadiusKm = typeof filter.radius_km === "number" ? filter.radius_km : undefined;
      if ((gLat === undefined || gLng === undefined) && message && typeof message === "object") {
        // message.data, or the first standard DataPart (I-X, utils/a2a-message.ts).
        const data = a2aMessageData(message);
        if (data && typeof data === "object") {
          const d = data as Record<string, unknown>;
          if (typeof d.lat === "number") gLat = d.lat;
          if (typeof d.lng === "number") gLng = d.lng;
          if (typeof d.radius_km === "number") gRadiusKm = d.radius_km;
        }
      }
      if (typeof gLat === "number") gardssalgFilter.lat = gLat;
      if (typeof gLng === "number") gardssalgFilter.lng = gLng;
      if (typeof gRadiusKm === "number") gardssalgFilter.radius_km = gRadiusKm;
      // booking_live is deliberately NEVER set from NL text — a query
      // asking "where can I book X" must show honest booking status per
      // result, not silently filter out paused producers.

      const results = searchGardssalgProviders(gardssalgFilter, 20, { surface: "a2a" });
      const hasGeo = typeof gardssalgFilter.lat === "number" && typeof gardssalgFilter.lng === "number";

      const summaryText =
        results.length === 0
          ? "Ingen gårdssalg-produsenter funnet med de angitte filtrene. / No gårdssalg producers found matching the given filters."
          : `Fant ${results.length} gårdssalg-produsent(er). / Found ${results.length} gårdssalg producer(s).`;

      // Per-row shape mirrors discover_gardssalg (experiences-mcp.ts)
      // EXACTLY — same field names, same gardssalgBookingStatus()-derived booking
      // object, same bilingual notes, same profile_url template, same
      // hasGeo-gated distance_km.
      const producers = results.map((row) => {
        return {
          // provider_id for book_gardssalg / POST /api/opplevelser/book (added
          // 2026-09-16, dev-request …-en-setning-booking-via-ai — same
          // additive field as discover_gardssalg + REST /discover).
          id: row.id,
          navn: row.navn,
          fylke: row.fylke ?? null,
          kommune: row.kommune ?? null,
          producer_type: row.producer_type ?? null,
          // An impossible coordinate is reported as "we do not know", not as a
          // position (Daniel 2026-08-25). An agent that trusts lat/lon would
          // otherwise route a traveller at a producer sitting on 0/0.
          lat: isPlausibleNorwayCoord(row.lat, row.lon) ? row.lat : null,
          lon: isPlausibleNorwayCoord(row.lat, row.lon) ? row.lon : null,
          geocode_confidence: row.geocode_confidence ?? null,
          booking: gardssalgBookingStatus(row),
          profile_url: row.slug ? `${APP_URL}/kategori/gardssalg/produsent/${row.slug}` : null,
          ...(hasGeo ? { distance_km: row.distance_km ?? null } : {}),
        };
      });

      try { logExperiencesInteraction({ skill: "gardssalg_discover", queryText: messageText || undefined, ctx }); } catch { /* fail-open: never affects the response */ }

      return rpcOk(id, {
        taskId: `gardssalg-discover-${Date.now()}`,
        status: { state: "completed", timestamp: new Date().toISOString() },
        artifacts: [
          {
            artifactId: "gardssalg-discover-summary",
            name: "gardssalg-discover-summary",
            parts: [{ kind: "text", text: summaryText }],
          },
          {
            artifactId: "gardssalg_producers",
            name: "gardssalg-discover-results",
            parts: [{ kind: "data", data: { count: results.length, producers } }],
          },
        ],
        metadata: {
          skill: "gardssalg_discover",
          filter: gardssalgFilter,
          parsedFrom: messageText || null,
        },
      });
    } catch (err: unknown) {
      return rpcInternalError(id, "message/send (gardssalg_discover)", err);
    }
  }

  // Default: discover
  let leftOut: string[] | undefined; // «uten museum»
  let nearPoint: { name: string; lat: number; lng: number } | undefined;
  const leftOutNote = () => {
    if (!leftOut) return "";
    const at = nearPoint ? { lat: nearPoint.lat, lng: nearPoint.lng, radius_km: NEAR_PLACE_RADIUS_KM } : filter;
    return ` ${buildLeftOutNote({ ...at, not_categories: leftOut }, nearPoint?.name)}`;
  };
  const nearbyAnswer = (nearby: NonNullable<ReturnType<typeof messageNearPlace>>) => {
    try { logExperiencesInteraction({ skill: "opplevelser_discover", queryText: messageText || undefined, ctx }); } catch { /* fail-open: never affects the response */ }
    return rpcOk(id, {
      taskId: `experiences-discover-${Date.now()}`,
      status: { state: "completed", timestamp: new Date().toISOString() },
      artifacts: [
        { artifactId: "discover-summary", name: "experience-discover-summary", parts: [{ kind: "text", text: nearby.summary + leftOutNote() }] },
        { artifactId: "discover-results", name: "experience-discover-results", parts: [{ kind: "data", data: { count: nearby.results.length, experiences: nearby.results } }] },
      ],
      metadata: { skill: "opplevelser_discover", filter: nearby.filter, parsedFrom: messageText },
    });
  };
  try {
    const said = searchText ? readMessage(searchText) : null;
    leftOut = said?.asked.not_categories;
    nearPoint = said?.asked.near;
    const near = said?.asked.near ? messageNearPlace(searchText, said.nearTown) : null;
    if (near) return nearbyAnswer(near);
    const searched = said ? messageAsSearch(searchText, said) : null;
    if (searched) filter = searched.filter;

    // dev-request 2026-09-06-opplevagent-discovery-nulltreff-standardliste:
    // an unrecognised NL query (real text, but parseExperiencesIntent() found
    // NO signal at all — no kommune/fylke/weather/indoor_outdoor/season) must
    // never silently fall through to discoverExperiencesRelaxed({}, 20), which
    // is just "the first 20 published rows" — an unfiltered "standard list"
    // that looks like a real match to a calling agent. This check only fires
    // for a genuine free-text query with zero parsed keys; the deliberate
    // structured "browse" path (message.data present, possibly `{}`) never
    // reaches here with non-empty messageText, so it is unaffected — see the
    // messageText/filter construction above.
    if (messageText && messageText.trim().length > 0 && Object.keys(filter).length === 0) {
      // dev-request 2026-10-16-opplevagent-mcp-fritekst-query, S5: first the
      // message's search words (messageSearchTerms). Every word must be in
      // the row (discoverExperiences, not the relaxed search): dropping words
      // until something matches would turn "zzzqqq ingen treff xyzzy" into
      // the rows that happen to say "ingen".
      // «flam»: a town the older reading does not know is what is near it, as «Flåm» is.
      const town = readAsNearTown(interpretDiscoverQuery(searchText));
      const nearby = town && messageNearPlace(searchText, town);
      if (nearby) return nearbyAnswer(nearby);
      const textTerms = messageSearchTerms(searchText);
      const keywordHits = textTerms ? discoverExperiences({ text_terms: textTerms, not_categories: leftOut }, 20) : [];
      if (textTerms && keywordHits.length > 0) {
        const termList = textTerms.join(", ");
        const keywordSummary =
          `Fant ${keywordHits.length} opplevelse(r) som inneholder søkeordene (${termList}). ` +
          "Spørringen nevner verken kommune/fylke, sesong, vær eller inne/ute. / " +
          `Found ${keywordHits.length} experience(s) containing the search words (${termList}). ` +
          "The query names no kommune/fylke, season, weather or indoor/outdoor.";

        try { logExperiencesInteraction({ skill: "opplevelser_discover", queryText: messageText, ctx }); } catch { /* fail-open: never affects the response */ }

        return rpcOk(id, {
          taskId: `experiences-discover-${Date.now()}`,
          status: { state: "completed", timestamp: new Date().toISOString() },
          artifacts: [
            {
              artifactId: "discover-summary",
              name: "experience-discover-summary",
              parts: [{ kind: "text", text: keywordSummary + leftOutNote() }],
            },
            {
              artifactId: "discover-results",
              name: "experience-discover-results",
              parts: [{
                kind: "data",
                // A text message has no origin: no distance fields (as hasGeo below).
                data: { count: keywordHits.length, experiences: keywordHits.map(({ distance_km, geo_precision, ...rest }) => rest) },
              }],
            },
          ],
          metadata: {
            skill: "opplevelser_discover",
            filter: { text_terms: textTerms, ...(leftOut ? { not_categories: leftOut } : {}) },
            parsedFrom: messageText,
          },
        });
      }

      // Search words that were tried and matched nothing get their own text.
      const summaryText = textTerms
        ? "Spørringen nevner verken kommune/fylke, sesong, vær eller inne/ute, og ingen opplevelse inneholder alle søkeordene i den — ingen treff. " +
          "Prøv f.eks. «hva kan vi finne på i Tromsø om vinteren?». / " +
          "The query names no kommune/fylke, season, weather or indoor/outdoor, and no experience contains all of its search words — no matches. " +
          'Try e.g. "what can we do in Tromsø in winter?".'
        : "Fant ingen gjenkjennelige søkekriterier i spørringen (kommune/fylke, sesong, vær, inne/ute) — ingen treff. " +
          "Prøv f.eks. «hva kan vi finne på i Tromsø om vinteren?». / " +
          "No recognisable search criteria in the query (kommune/fylke, season, weather, indoor/outdoor) — no matches. " +
          'Try e.g. "what can we do in Tromsø in winter?".';

      try { logExperiencesInteraction({ skill: "opplevelser_discover", queryText: messageText || undefined, ctx }); } catch { /* fail-open: never affects the response */ }

      return rpcOk(id, {
        taskId: `experiences-discover-${Date.now()}`,
        status: { state: "completed", timestamp: new Date().toISOString() },
        artifacts: [
          {
            artifactId: "discover-summary",
            name: "experience-discover-summary",
            parts: [{ kind: "text", text: summaryText + leftOutNote() }],
          },
          {
            artifactId: "discover-results",
            name: "experience-discover-results",
            parts: [{ kind: "data", data: { count: 0, experiences: [] } }],
          },
        ],
        metadata: {
          skill: "opplevelser_discover",
          filter,
          parsedFrom: messageText || null,
          zero_hit_reason: "unrecognized_query",
        },
      });
    }

    if (leftOut) filter = { ...filter, not_categories: leftOut };
    // «Hammerfest»: a kommune without experiences gives the rest of its fylke.
    const relaxed = searched?.relaxed ?? discoverExperiencesFylkeFirst(filter, 20);
    // «Rjukan», «museum Jessheim»: a town read as its fylke, with nothing that has its name. What is near it, as REST answers.
    // «Sandvika i regnvær»: no kommune or fylke is read, only the weather.
    const read = searchText && !searched ? interpretDiscoverQuery(searchText) : null;
    const town = read?.near && !filter.kommune && !filter.fylke ? read : read && relaxed.relaxedKeys.length > 0 ? readAsNearTown(read) : null;
    const nearTown = town ? messageNearPlace(searchText, town) : null;
    if (nearTown) return nearbyAnswer(nearTown);
    const { results, relaxedKeys, textTermsMatched } = relaxed;
    const relaxationNote = buildRelaxationNote(relaxedKeys);

    // Second path to the same "unfiltered standard list" symptom: the
    // filter HAD keys, but discoverExperiencesRelaxed() relaxed every single
    // one of them away (RELAX_ORDER exhausted) — the landed-on result set is
    // just the unfiltered top-N again, wearing a relaxation note. Every
    // original constraint present is present again as a dropped key
    // (relaxedKeys is filter-derived, so this only compares against keys
    // that were actually in the original filter — lat/lng/radius_km/sort are
    // never in RELAX_ORDER and so can never spuriously satisfy this).
    const originalFilterKeyCount = Object.keys(filter).length - (leftOut ? 1 : 0); // what is left out is never relaxed
    const relaxationExhausted =
      originalFilterKeyCount > 0 && relaxedKeys.length === originalFilterKeyCount && !relaxedKeys.includes(KOMMUNE_TO_FYLKE_STEP) && textTermsMatched === undefined;

    const suggestions = buildNarrowingSuggestions(results, relaxedKeys);

    try { logExperiencesInteraction({ skill: "opplevelser_discover", queryText: messageText || undefined, ctx }); } catch { /* fail-open: never affects the response */ }

    if (relaxationExhausted) {
      const labels = formatFilterLabels(relaxedKeys);
      const exhaustedSummary =
        `Ingen opplevelser funnet med de angitte filtrene — heller ikke etter å ha løsnet: ${labels}. / ` +
        `No experiences found matching the given filters — not even after relaxing: ${labels}.`;

      return rpcOk(id, {
        taskId: `experiences-discover-${Date.now()}`,
        status: { state: "completed", timestamp: new Date().toISOString() },
        artifacts: [
          {
            artifactId: "discover-summary",
            name: "experience-discover-summary",
            parts: [{ kind: "text", text: exhaustedSummary + leftOutNote() }],
          },
          {
            artifactId: "discover-results",
            name: "experience-discover-results",
            parts: [{ kind: "data", data: { count: 0, experiences: [] } }],
          },
        ],
        metadata: {
          skill: "opplevelser_discover",
          filter,
          parsedFrom: messageText || null,
          relaxed_filters: relaxedKeys,
          zero_hit_reason: "relaxation_exhausted",
          // Still useful "try kommune=X" hints — computed from the fully-
          // relaxed result set, which reflects what the DB actually has.
          suggestions: suggestions.length > 0 ? suggestions : undefined,
        },
      });
    }

    let summaryText =
      results.length === 0
        ? "Ingen opplevelser funnet med de angitte filtrene. / No experiences found matching the given filters."
        : `Fant ${results.length} opplevelse(r). / Found ${results.length} experience(s).`;
    if (relaxationNote) summaryText += ` ${relaxationNote}`;
    if (textTermsMatched !== undefined) summaryText += ` ${buildTermsMatchedNote(filter.text_terms?.length ?? 0, textTermsMatched)}`;
    if (searchText && filter.kommune && relaxed.appliedFilter.fylke && relaxedKeys.includes(KOMMUNE_TO_FYLKE_STEP)) summaryText += ` ${buildKommuneEmptyNote(filter.kommune, relaxed.appliedFilter.fylke)}`;
    if (searched?.note) summaryText += ` ${searched.note}`;
    summaryText += leftOutNote();

    // distance_km/geo_precision are only meaningful (and only ever present)
    // when an origin was given — omitting lat/lng must produce byte-identical
    // rows to before this feature existed. Mirrors the hasGeo gating in the
    // REST endpoint (opplevelser.ts) and the MCP tool (experiences-mcp.ts).
    // Needed here specifically because hydrateExperience() unconditionally
    // sets geo_precision on every row regardless of whether an origin was
    // queried, so it must be explicitly stripped rather than merely omitted.
    const hasGeo = typeof filter.lat === "number" && typeof filter.lng === "number";
    const experiences = hasGeo
      ? results
      : results.map(({ distance_km, geo_precision, ...rest }) => rest);

    return rpcOk(id, {
      taskId: `experiences-discover-${Date.now()}`,
      status: { state: "completed", timestamp: new Date().toISOString() },
      artifacts: [
        {
          artifactId: "discover-summary",
          name: "experience-discover-summary",
          parts: [{ kind: "text", text: summaryText }],
        },
        {
          artifactId: "discover-results",
          name: "experience-discover-results",
          parts: [{ kind: "data", data: { count: results.length, experiences } }],
        },
      ],
      metadata: {
        skill: "opplevelser_discover",
        filter,
        parsedFrom: messageText || null,
        relaxed_filters: relaxedKeys.length > 0 ? relaxedKeys : undefined,
        suggestions: suggestions.length > 0 ? suggestions : undefined,
      },
    });
  } catch (err: unknown) {
    return rpcInternalError(id, "message/send (opplevelser_discover)", err);
  }
}

// ─── book_gardssalg skill (O5-7) ─────────────────────────────

/** The A2A skill id of a gårdssalg visit request: the MCP tool's own name. */
export const A2A_BOOK_GARDSSALG_SKILL = "book_gardssalg";

/** The skill id a message/send names (params.skillId, params.metadata.skillId or message.metadata.skillId), as in a2a.ts. */
export function requestedExperiencesSkillId(params: unknown): string | undefined {
  const p = params && typeof params === "object" ? (params as any) : undefined;
  const id = p?.skillId ?? p?.metadata?.skillId ?? p?.message?.metadata?.skillId;
  return typeof id === "string" && id.trim() ? id.trim() : undefined;
}

/** Whether a JSON-RPC body is a book_gardssalg call (message/send or tasks/send naming the skill). */
export function isA2aBookGardssalgCall(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  return (b.method === "message/send" || b.method === "tasks/send") && requestedExperiencesSkillId(b.params) === A2A_BOOK_GARDSSALG_SKILL;
}

/**
 * A book_gardssalg message/send: the booking fields come as message data
 * (a DataPart, or message.data), are read with the tool's own loose input
 * schema, and go to the tool's own chain. The answer carries the tool's JSON
 * payload unchanged as a DataPart and its `message` as a TextPart. Nothing
 * about the guest is logged here: the interaction row holds the booking
 * reference only, as the MCP tool's does.
 */
export async function handleExperiencesBookGardssalg(
  params: unknown,
  id: unknown,
  ctx: { requestMeta?: RequestMeta; headers?: Record<string, string | string[] | undefined> } = {},
): Promise<object> {
  const p = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
  if (!p.message) return rpcErr(id, -32602, "Invalid params: 'message' required");
  const data = a2aMessageData(p.message);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return rpcErr(id, -32602, "Invalid params: book_gardssalg needs the booking fields as message data (a DataPart).");
  }
  const mcp = require("./experiences-mcp") as typeof import("./experiences-mcp");
  const args = z.object(mcp.bookGardssalgInputShape()).safeParse(data);
  if (!args.success) {
    const issues = args.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    return rpcErr(id, -32602, `Invalid params: ${issues}`);
  }
  const sourceClient = sourceClientLabel(aiClientFromHeaders(ctx.headers, null));
  try {
    const result = await mcp.runBookGardssalgWithFunnelOutcome(args.data as BookGardssalgArgs, {
      sourceClient: () => sourceClient,
      logInteraction: (bookingRef) => logExperiencesInteraction({ skill: A2A_BOOK_GARDSSALG_SKILL, queryText: bookingRef, ctx: { requestMeta: ctx.requestMeta } }),
    });
    let payload: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(String(result.content?.[0]?.text ?? ""));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
    } catch { /* the tool's internal-error text is not JSON */ }
    // The tool already logged the error; the answer is JSON-RPC's generic one.
    if (!payload) return rpcErr(id, -32603, "Internal error");
    const text = typeof payload.message === "string" ? payload.message : null;
    return rpcOk(id, {
      taskId: `gardssalg-book-${Date.now()}`,
      status: { state: result.isError ? "failed" : "completed", timestamp: new Date().toISOString() },
      artifacts: [
        {
          artifactId: "gardssalg-book-result",
          name: "gardssalg-book-result",
          parts: [...(text ? [{ kind: "text", text }] : []), { kind: "data", data: payload }],
        },
      ],
      metadata: { skill: A2A_BOOK_GARDSSALG_SKILL },
    });
  } catch (err: unknown) {
    return rpcInternalError(id, "message/send (book_gardssalg)", err);
  }
}

/** Experience and gårdssalg ids in a message/send answer (discover lists or the single experience). */
export function experiencesAnswerProfileIds(answer: unknown): string[] {
  const ids: string[] = [];
  const artifacts = (answer as any)?.result?.artifacts;
  if (!Array.isArray(artifacts)) return ids;
  for (const a of artifacts) {
    for (const part of Array.isArray(a?.parts) ? a.parts : []) {
      const d = part?.data;
      if (!d || typeof d !== "object") continue;
      for (const list of [d.experiences, d.producers]) {
        if (Array.isArray(list)) for (const x of list) if (typeof x?.id === "string") ids.push(x.id);
      }
      if (a.name === "experience" && typeof d.id === "string") ids.push(d.id);
    }
  }
  return ids;
}

// ─── Apply jsonRpcLimiter to /a2a on this router ──────────────
// See module docstring for why this is done here rather than in index.ts.
router.use(jsonRpcLimiter);

// O5-7: book_gardssalg's side-effect quota, the MCP profile's own numbers and
// key (MCP_RATE_LIMIT_PROFILES.experiences.sideEffect), in a bucket of its own
// for /a2a. Skipped for every other request. Mounted as middleware on the
// dispatcher route itself (not as a route of its own), so findRouteHandler()
// in the «Mine valg» switch probe still reaches the dispatcher.
const BOOK_GARDSSALG_QUOTA = MCP_RATE_LIMIT_PROFILES.experiences.sideEffect;
const bookGardssalgLimiter = rateLimit({
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false, creationStack: false },
  handler: sendMcpRateLimited,
  windowMs: BOOK_GARDSSALG_QUOTA.windowMs,
  max: googleRangesAwareMax(BOOK_GARDSSALG_QUOTA.max, BOOK_GARDSSALG_QUOTA.keyGenerator),
  keyGenerator: BOOK_GARDSSALG_QUOTA.keyGenerator,
  skip: (req) => !isA2aBookGardssalgCall(req.body),
});

// ─── GET /a2a — health check & agent card ────────────────────
router.get("/a2a", (_req: Request, res: Response) => {
  res.json(getExperiencesAgentCard(safeHonestCatalogCount("experiences")));
});

// ─── POST /a2a — JSON-RPC 2.0 dispatcher ─────────────────────
// «Klikk fra AI-svar» slice 3: profile links in the answer are tagged for AI (utm_medium=a2a).
router.post("/a2a", aiProfileLinksJson("a2a"), bookGardssalgLimiter, (req: Request, res: Response) => {
  const body = req.body && typeof req.body === "object" ? req.body : null;
  if (!body) {
    res.status(400).json(rpcErr(null, -32700, "Parse error: body must be JSON. Set Content-Type: application/json."));
    return;
  }

  const parsed = RpcEnvelopeSchema.safeParse(body);
  if (!parsed.success) {
    res.status(400).json(
      rpcErr((body as any).id ?? null, -32600, "Invalid Request: must include jsonrpc:'2.0', method, and id")
    );
    return;
  }

  const { method, params, id } = parsed.data;

  try {
    switch (method) {
      case "message/send":
      case "tasks/send": { // Backward-compat alias for older A2A clients (<0.3)
        const requestMeta = buildRequestMeta(req);
        if (requestedExperiencesSkillId(params) === A2A_BOOK_GARDSSALG_SKILL) {
          // A visit request is no lookup: not an AI-search count, no delivery row.
          (res.locals ||= {}).a2aCountable = false;
          handleExperiencesBookGardssalg(params, id, { requestMeta, headers: req.headers })
            .then((result) => res.json(result))
            .catch((err: unknown) => res.json(rpcInternalError(id, "POST /a2a (book_gardssalg)", err)));
          break;
        }
        const result = handleExperiencesMessageSend(params, id, { requestMeta });
        (res.locals ||= {}).a2aCountable = a2aRequestCountable(hashIP(req.ip || "unknown"), requestMeta, params, result);
        // «Med i AI-svar»: the experiences / producers in a countable answer, once per profile.
        recordA2aDelivery(req, res, experiencesAnswerProfileIds(result), JSON.stringify(params ?? null), "experiences");
        res.json(result);
        break;
      }
      default:
        res.json(rpcErr(id, -32601, `Method not found: ${method}`));
    }
  } catch (err: unknown) {
    res.json(rpcInternalError(id, "POST /a2a", err));
  }
});

export default router;
