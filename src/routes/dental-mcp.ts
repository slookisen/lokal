/**
 * dental-mcp.ts — Streamable HTTP MCP server for finn-tannlege.com
 *
 * PR-114: Mirrors the mcp.ts (rfb) architecture with session management,
 * idle-cleanup, and registerTools pattern — but calls dental-store directly.
 *
 * Endpoint: POST https://finn-tannlege.com/mcp
 *           GET  https://finn-tannlege.com/mcp  (SSE stream for notifications)
 *           DELETE https://finn-tannlege.com/mcp (session cleanup)
 *
 * ChatGPT / Claude Desktop: paste https://finn-tannlege.com/mcp as the MCP URL.
 */

import { mcpPackageVersion } from "../config/mcp-versions";
import { Router, Request, Response } from "express";
import { randomUUID } from "crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

import {
  listPublicDentalAgents,
  countPublicDentalAgents,
  getDentalAgentByOrgnr,
  getDentalAgentById,
  getDentalStats,
  listChains,
  listPoststeder,
  listShownSpecialistsForClinic,
} from "../services/dental-store";
import { isDentalSyntheticProbeId } from "../services/dental-contamination";
import { isHiddenImportRow } from "../services/dental-import-display";
import {
  isDentalQueryParserDisabled,
  parseDentalQuery,
  planDentalSearch,
  tolkningFilter,
  type DentalQueryFilter,
  type DentalSearchTolkning,
  type DentalTolkningFilter,
} from "../services/dental-query-parser";
import { key as fylkeKey, normaliseFylke } from "../services/norway-fylke";
import type { PlaceGazetteer } from "../services/search-intent/norwegian-query";
import { capFreeText, capName } from "../utils/free-text";
import { getDentalSearchGazetteer } from "../services/dental-search-gazetteer";
import { recordMcpDelivery } from "../services/profile-ai-deliveries";
import { tagMcpToolResults } from "../middleware/ai-profile-links";
import { toDentalClinicCard, type DentalSearchCard } from "../services/dental-clinic-card";
import { DENTAL_EMERGENCY_NOTICE } from "../config/dental-landing";

import { createMcpRateLimiters, MCP_RATE_LIMIT_PROFILES } from "../middleware/mcp-rate-limit";
import { isMcpInitializeRequestBody, sendMcpSessionNotFound } from "../services/mcp-session-protocol";
import { serveMcpRequestWithoutSession, shouldServeUnknownMcpIdStateless, TerminatedMcpIds } from "../services/mcp-stale-id-recovery";
import { serveModernMcpRequest } from "../services/mcp-modern-era";
import { companyFooterLineHtml } from "../services/company-legal";
import { setMcpSessionAssistant } from "../services/mcp-usage-logger";
import { aiClientFromHeaders } from "../utils/url-utm";
import { BRAND_ENTITIES, brandMcpIcons } from "../config/brand-entities";
import { mcpInternalErrorText, mcpToolInternalErrorResult } from "../utils/internal-error";
import { MCP_MAX_TOOL_INPUT_ELEMENTS } from "../services/mcp-input-limits";
import { emailRevealGuardEnabled, revealEmailFor } from "../services/email-reveal-guard";
import { withEmailsRedactedIn } from "../services/email-text-redact";
import { dentalContactFormOnlyIds } from "../services/dental-contact-form-only";

const router = Router();

// Rate limiting for all routes on this router (dev-request
// 2026-10-16-mcp-rate-limit-dental-opplevagent-per-okt): this router's own
// buckets — IP brake, then a quota per MCP session (else per recognized
// consumer key, else per IP). Not dentalLimiter, which /api/tannlege and
// dental /a2a keep. See middleware/mcp-rate-limit.ts.
router.use(createMcpRateLimiters({ ...MCP_RATE_LIMIT_PROFILES.dental, isKnownSession: hasDentalMcpSession }).chain);

// ─── Server instructions and serverInfo ──────────────────────
// A2A dev-request 2026-10-16-tannlege-mcp-instrukser-og-klinikkort (S4a), after
// OPPLEVAGENT_MCP_INSTRUCTIONS (experiences-mcp.ts). Facts about what the
// server covers and returns; nothing about other servers or their tools, and no
// figures (the catalog count lives in honest-count). The server card in
// dental-seo.ts reads the title, description and icons below, so there is no
// copy to keep in step. Locked by dental-mcp-instructions.test.ts.
// The brand's name (in the title), URL (websiteUrl) and PNG icons (icons) come
// from BRAND_ENTITIES.dental (A2A dev-request
// 2026-10-16-merkevare-entitet-og-connector-pakker, G3-S5;
// dental-mcp-serverinfo-icons.test.ts).
// The emergency claim (`akutt`) reads the same everywhere it is described, here
// and in the tool texts below: «Akuttvakt» only with a stored quote from the
// source (F1-S4c in 2026-10-16-finn-tannlege-fasettsider), otherwise «Tar imot
// akuttpasienter» (G3-S6d; dental-mcp-instructions.test.ts D11). Since F1-S4e
// D11 reads the Norwegian «akuttvakt» too, so tannlege_stats glosses the claim
// as «(akutt)»: «akuttvakt» names only the narrow vakt claim.

/** Server-wide guidance returned from `initialize`, read by clients alongside the tool descriptions. */
export const DENTAL_MCP_INSTRUCTIONS =
  "Finn-tannlege is a read-only directory of dental clinics in Norway only: general dentists, orthodontists and " +
  "other specialists. When the user asks about a place outside Norway, say that Finn-tannlege only covers Norway; " +
  "do not present Norwegian clinics as an answer unless the user asks for Norway. " +
  "Pass the user's request, with any place they named, in tannlege_search's `query`. Set `fylke`, `spesialitet`, " +
  "`helfo` or `akutt` only when the user states that filter explicitly. " +
  "The response's `tolkning` shows how the request was read (place, specialty, filters, or a fallback to a plain " +
  "text search). `count` is the number of matching clinics; `klinikker` lists the first of them. " +
  "Helfo (`helfo_agreement`) means the clinic has a direct-settlement agreement (direkteoppgjør) with Helfo: " +
  "Helfo's share of a treatment that qualifies for support is settled with the clinic, and the patient pays the " +
  "rest. It does not mean the treatment is free. " +
  "An emergency claim (`akutt`) is «Akuttvakt» (`akutt`: \"vakt\"), an emergency duty backed by a stored quote " +
  "from the source, or «Tar imot akuttpasienter» (`akutt`: \"accepts\"), which only says that the clinic takes " +
  "emergency patients. " +
  "For acute toothache or a dental injury, give the clinic's phone number and the advice on the municipal " +
  "out-of-hours dental service (kommunal tannlegevakt) from tannlege_akutt. Finn-tannlege gives no medical or " +
  "dental advice. " +
  "Finn-tannlege takes no bookings and no payments: the user books through the clinic's `online_booking_url` " +
  "when it has one, or by phone. `prisniva` is set only when the price level has a source, and the answers carry " +
  "no ratings or reviews.";

/** serverInfo title; also the server card's title. */
export const DENTAL_MCP_SERVER_TITLE = `${BRAND_ENTITIES.dental.name} — Norwegian dental clinic search`;

/** serverInfo description; the server card puts the catalog count in front of it. */
export const DENTAL_MCP_SERVER_DESCRIPTION =
  "Find a dentist (tannlege), orthodontist (kjeveortoped) or emergency dentist (akutt tannlege) in Norway by " +
  "place, county (fylke), specialty, Helfo direct-billing agreement or emergency care. Supports natural-language " +
  "queries in Norwegian and English. Read-only: no booking, no payment and no dental advice.";

/** serverInfo icons: the brand's 512 PNG logo, then its 192 (G3-S5); the server card's `icon` is icons[0].src. */
export const DENTAL_MCP_SERVER_ICONS = brandMcpIcons(BRAND_ENTITIES.dental);

// ─── Zod input schemas (exported for testing — pr114-01) ─────

export const TannlegeSearchInputSchema = {
  query: z.string().optional().describe(
    "Free-text search (name or city). Examples: 'Oslo tannklinikk', 'kjeveortoped Bergen'"
  ),
  fylke: z.string().optional().describe(
    "Norwegian county (fylke). Examples: 'Oslo', 'Vestland', 'Rogaland'"
  ),
  spesialitet: z.string().optional().describe(
    "Specialty slug. Examples: 'kjeveortopedi', 'endodonti', 'periodonti'"
  ),
  helfo: z.boolean().optional().describe(
    "If true, only return clinics with Helfo direct-billing agreement"
  ),
  akutt: z.boolean().optional().describe(
    "If true, only return clinics with an emergency claim: «Akuttvakt» backed by a stored source quote, or «Tar imot akuttpasienter»."
  ),
  limit: z.number().min(1).max(25).default(10).describe(
    "Max results (default 10, max 25)"
  ),
};

export const TannlegeInfoInputSchema = {
  org_nr: z.string().regex(/^\d{9}$/).optional().describe(
    "9-digit Norwegian organisation number. Example: '912345678'"
  ),
  id: z.string().uuid().optional().describe(
    "Clinic UUID (alternative to org_nr)"
  ),
};

export const TannlegeAkuttInputSchema = {
  fylke: z.string().optional().describe(
    "Limit to clinics in this county. Examples: 'Oslo', 'Vestland'"
  ),
};

// ─── Tool helpers (exported for unit testing — pr114-04) ─────

export interface SearchResult {
  count: number;
  klinikker: DentalSearchCard[];
}

/** The search card per clinic (services/dental-clinic-card.ts, shared with A2A). */
export function buildSearchResults(
  agents: ReturnType<typeof listPublicDentalAgents>
): SearchResult["klinikker"] {
  return agents.map((a) => toDentalClinicCard(a, "search"));
}

// ─── tannlege_akutt: how `fylke` is read (S8) ────────────────
// A2A dev-request 2026-10-16-tannlege-mcp-instrukser-og-klinikkort, S8 (FUNN
// tannlege-akutt-fylke-ukjent-sted-null): a place normaliseFylke() did not
// know went to the store as a county and matched no clinic, so «Sandvika»
// gave nothing and no reason. A county, or a town the store reads as its
// county (normaliseFylke also reads cityToFylke's towns), still filters as
// the county, so «Bergen» covers all of Vestland. Any other value is read
// with tannlege_search's place lookup (parseDentalQuery: poststed, kommune,
// landsdel …), and only its place is used: the akutt filter applies within
// it. A value with no place lists nothing; there is no fall back to the whole
// country. `tolkning` says which of the three it was. Only the answer
// changes: the tool's title, description and inputSchema are as before
// (tools/list, D10c in dental-mcp-instructions.test.ts).

/** The parser's filter fields that name a place. Its specialty, Helfo, akutt and name words are not read here. */
const AKUTT_PLACE_FIELDS = [
  "poststed_in", "postnummer_in", "poststed_or_postnummer", "fylke", "fylke_in",
] as const satisfies ReadonlyArray<keyof DentalQueryFilter>;

/** tannlege_akutt's `tolkning`: tannlege_search's form, with `filter` null when no place was found and nothing was searched. */
export interface DentalAkuttTolkning extends Omit<DentalSearchTolkning, "filter"> {
  filter: DentalTolkningFilter | null;
}

export interface DentalAkuttPlan {
  /** The store filter, or null when the place was not found (nothing is searched, `count` is 0). */
  filter: Record<string, unknown> | null;
  /** null without `fylke` and with the parser switched off: the answer is the old one. */
  tolkning: DentalAkuttTolkning | null;
}

/**
 * The store filter and `tolkning` for tannlege_akutt's `fylke` (S8, above).
 * With DENTAL_QUERY_PARSER_DISABLED the value is a county filter as before
 * S8, so the parser's switch restores this tool's old answer too.
 */
export function planDentalAkutt(fylke: string | undefined, gazetteer: () => PlaceGazetteer): DentalAkuttPlan {
  // S2b: acute_vakt 1 is the akutt claim in the public store (DENTAL_ACUTE_CLAIM_SQL).
  const akutt = { acute_vakt: 1 };
  if (!fylke) return { filter: akutt, tolkning: null };
  if (isDentalQueryParserDisabled()) return { filter: { ...akutt, fylke }, tolkning: null };

  const sporring = fylke.trim();
  const plan = (filter: Record<string, unknown> | null, tolket_som: string[]): DentalAkuttPlan => ({
    filter,
    tolkning: { sporring, tolket_som, filter: filter && tolkningFilter(filter), fallback: false },
  });

  // As before S8: the value itself, which the store folds with normaliseFylke.
  const county = normaliseFylke(fylke);
  if (county) {
    const line = fylkeKey(sporring) === fylkeKey(county) ? `sted: ${county} (fylke)` : `sted: ${county} (fylke; «${sporring}»)`;
    return plan({ ...akutt, fylke }, [line, "akutt: ja"]);
  }

  const parsed = parseDentalQuery(sporring, gazetteer());
  const place = Object.fromEntries(
    AKUTT_PLACE_FIELDS.filter((field) => parsed.filter[field] !== undefined).map((field) => [field, parsed.filter[field]])
  );
  // No place: a word the parser does not know as one, or a poststed with no
  // clinic (the parser's poststeder are the catalog's).
  if (Object.keys(place).length === 0) {
    return plan(null, [
      `sted: ukjent («${sporring}»)`,
      `merknad: «${sporring}» ble ikke funnet som fylke, kommune eller poststed med tannklinikker, så ingen klinikker er listet; ` +
        "tannlege_search med stedet i query og akutt: true kan prøves, eller tannlege_akutt uten fylke for hele landet",
    ]);
  }
  // The parser's line for the place it used. Anything else it read (a
  // specialty, name words, a second place) is not used here, and is noted.
  const isPlaceLine = (line: string) => line.startsWith("sted: ");
  const rest = parsed.interpretation.some((line) => !isPlaceLine(line) && line !== "akutt: ja");
  return plan({ ...akutt, ...place }, [
    ...parsed.interpretation.filter(isPlaceLine),
    "akutt: ja",
    ...(rest ? ["merknad: bare stedet brukes, ikke resten av teksten"] : []),
  ]);
}

/**
 * The whole text of a tool result when the tool fails inside. dev-request
 * 2026-10-17-integrasjonstest-oppfolging, slice I-Y3 (FUNN
 * a2a-mcp-intern-feiltekst-rest): the error's own message went to the
 * client («Søkefeil: …», «Feil: …»), SQLite's for one. The wording is Rett
 * fra Bonden's MCP_INTERNAL_ERROR_TEXT (routes/mcp.ts), from the same
 * template (utils/internal-error.ts).
 */
export const DENTAL_MCP_INTERNAL_ERROR_TEXT = mcpInternalErrorText("Finn-tannlege");

/** A failed tool's isError result with DENTAL_MCP_INTERNAL_ERROR_TEXT. The detail is logged with the tool's name, not its arguments. */
function toolInternalError(tool: string, err: unknown) {
  return mcpToolInternalErrorResult("dental-mcp", DENTAL_MCP_INTERNAL_ERROR_TEXT, tool, err);
}

// ─── Tool registrations ──────────────────────────────────────

export function registerDentalTools(server: McpServer): void {
  // «Klikk fra AI-svar» slice 3: clinic profile links in every tool result
  // are tagged for AI (utm_medium=mcp) here, never in clinicProfileUrl.
  tagMcpToolResults(server);

  // «Med i AI-svar» (dev-request 2026-10-14-med-i-ai-svar-per-profil, S2): the
  // clinics a data tool hands the caller, counted with the same rules as rfb
  // (profile-ai-deliveries.ts recordMcpDelivery).
  type ToolExtra = { sessionId?: string; requestInfo?: { headers?: Record<string, string | string[] | undefined> } } | undefined;
  const deliver = (tool: string, args: unknown, extra: ToolExtra, profileIds: string[]) => {
    recordMcpDelivery({
      vertical: "dental",
      tool,
      args,
      profileIds,
      clientName: (server as any).server?.getClientVersion?.()?.name ?? null,
      headers: extra?.requestInfo?.headers,
      sessionId: extra?.sessionId,
    });
  };

  // Tool 1: tannlege_search
  server.registerTool(
    "tannlege_search",
    {
      title: "Search Norwegian dental clinics",
      description:
        "Find a dentist (tannlege), orthodontist (kjeveortoped) or emergency dentist (akutt tannlege) in Norway " +
        "by place, county (fylke), specialty, Helfo direct billing or emergency care. " +
        "The request can go in `query` as written, such as 'kjeveortoped i Bergen med Helfo-avtale'; the response's " +
        "`tolkning` shows how it was read, and `count` is the number of matching clinics. " +
        "Each clinic has its name, address, postcode, place, county, phone, website, Helfo status, emergency status " +
        "(`akutt`) and profile URL, and when known its online booking link, opening hours, specialties, chain and a " +
        "price level that has a source.",
      inputSchema: TannlegeSearchInputSchema,
      annotations: {
        title: "Search Norwegian dental clinics",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, fylke: fylkeAsSent, spesialitet, helfo, akutt, limit }, extra) => {
      // dev-request 2026-10-17-integrasjonstest-oppfolging, slice I-Y2 (FUNN
      // strukturerte-stedsfelt-uten-lengdetak): `fylke` is a place name, cut
      // to MAX_NAME_CHARS at a word boundary (utils/free-text.ts).
      const fylke = capName(fylkeAsSent);
      try {
        // dev-request 2026-10-16-tannlege-sok-naturlig-sprak (S3): `query`
        // goes through the shared parser; the explicit arguments win over
        // what it found (helfo/akutt false removes a parsed one). The store
        // also reads a slug or synonym in `spesialitet` («kjeveortoped»,
        // «orthodontist») as the stored specialty name, and acute_vakt 1 (from
        // `akutt` or the parser) as the akutt claim the card shows (S2b).
        const explicit: Record<string, unknown> = {};
        if (fylke) explicit.fylke = fylke;
        if (spesialitet) explicit.specialty = spesialitet;
        if (helfo !== undefined) explicit.helfo_agreement = helfo ? "true" : undefined;
        if (akutt !== undefined) explicit.acute_vakt = akutt ? 1 : undefined;
        // Slice I-Y: at most MAX_FREE_TEXT_CHARS of `query` reach the search,
        // cut at a word boundary (utils/free-text.ts). The parser reads 256 of
        // them. All of it reached the delivery log and, with the parser
        // switched off (DENTAL_QUERY_PARSER_DISABLED), the whole-text search,
        // where a text past SQLite's LIKE pattern limit was a search error.
        const queryText = query === undefined ? undefined : capFreeText(query);

        const plan = planDentalSearch({
          query: queryText,
          explicit,
          gazetteer: () => getDentalSearchGazetteer(listPoststeder),
          count: (f) => countPublicDentalAgents(f as any),
        });
        const agents = listPublicDentalAgents(plan.filter as any, limit ?? 10);
        const klinikker = buildSearchResults(agents);

        // `tolkning` (only when a query was parsed) says what the search used.
        const result = { count: plan.count, klinikker, ...(plan.tolkning ? { tolkning: plan.tolkning } : {}) };
        deliver("tannlege_search", { query: queryText, fylke, spesialitet, helfo, akutt, limit }, extra, agents.map((a) => a.id));
        // Compact JSON: indentation was a third of a 25-card answer (S4b keeps it near 12 KB).
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
        };
      } catch (err: any) {
        return toolInternalError("tannlege_search", err);
      }
    }
  );

  // Tool 2: tannlege_info
  server.registerTool(
    "tannlege_info",
    {
      title: "Get full details for a dental clinic",
      description:
        "Get the full record of one dental clinic in Norway, a dentist (tannlege) or specialist practice, " +
        "by organisation number (org_nr) or id. " +
        "Returns name, address, phone, mobile, e-mail, website, online booking link, Helfo status, the emergency " +
        "claim («Akuttvakt» only when an emergency duty has a stored quote from the source; «Tar imot " +
        "akuttpasienter» when the clinic says it takes emergency patients), specialties, chain, specialists, " +
        "treatments, opening hours, payment options, the clinic's own description and profile URL.",
      inputSchema: TannlegeInfoInputSchema,
      annotations: {
        title: "Get dental clinic details",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ org_nr, id }, extra) => {
      try {
        if (!org_nr && !id) {
          return {
            content: [{ type: "text" as const, text: "Feil: oppgi enten org_nr (9 siffer) eller id (UUID)." }],
            isError: true,
          };
        }

        const agent = org_nr
          ? getDentalAgentByOrgnr(org_nr)
          : id
          ? getDentalAgentById(id)
          : null;

        // The synthetic schema-probe row (org_nr 999999999) is not a clinic.
        // F2-S10: nor is a row the May 2026 directory import added on its own
        // public (no org.nr., so only an id lookup can reach it).
        if (!agent || isDentalSyntheticProbeId(agent.id) || isHiddenImportRow(agent)) {
          return {
            content: [{ type: "text" as const, text: "Klinikk ikke funnet." }],
            isError: true,
          };
        }

        // The detail card: the keys this tool has always returned, with the
        // phone, acute_vakt (only with «Akuttvakt», F1-S4c) and profile-link
        // rules of the search card.
        const card = toDentalClinicCard(agent, "detail", { specialists: listShownSpecialistsForClinic(agent) });
        // S-D3a: a contact-form-only clinic (CONTACT_FORM_DENTAL on) has epost
        // null, as a clinic without e-mail, and is not counted by the guard.
        // S-A6a («fritekst»): withheld, an address in om_oss goes too.
        const result = card.epost && (dentalContactFormOnlyIds([agent.id])?.has(agent.id) === true || !dentalMcpEmailAllowed(agent.id)) ? withEmailsRedactedIn({ ...card, epost: null }, ["om_oss"]) : card;

        deliver("tannlege_info", { org_nr, id }, extra, [agent.id]);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err: any) {
        return toolInternalError("tannlege_info", err);
      }
    }
  );

  // Tool 3: tannlege_stats
  server.registerTool(
    "tannlege_stats",
    {
      title: "Norwegian dental market statistics",
      description:
        "Counts of dentist practices (tannlegeklinikker) in Norway: the total, per county (fylke), and how many " +
        "have Helfo direct billing, belong to a chain, show an emergency claim (akutt) or list a specialist. " +
        "An emergency claim is «Akuttvakt», an emergency duty backed by a stored quote from the source, or «Tar " +
        "imot akuttpasienter», that the clinic says it takes emergency patients.",
      inputSchema: {},
      annotations: {
        title: "Norwegian dental market statistics",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const stats = getDentalStats();
        const explanation = {
          ...stats,
          _forklaring: {
            total: "Totalt antall tannlegeklinikker i databasen (ekskl. avviste).",
            helfo_count: "Antall klinikker med Helfo-direkteoppgjørsavtale.",
            chain_count: "Antall klinikker som er del av en kjede.",
            // «Akuttvakt» only with a stored quote (F1-S4c), as the tool texts say; response text, not tools/list (F1-S4e round 3).
            acute_count:
              "Antall klinikker som viser akuttpåstand på kortet: «Akuttvakt» (med lagret sitat) eller «Tar imot akuttpasienter». " +
              "Samme tall som tannlege_akutt.count og /sok?akutt=1.",
            specialist_clinic_count: "Antall klinikker som viser minst én spesialitet på kortet.",
            per_fylke: "Fordeling per norsk fylke, sortert etter antall.",
          },
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(explanation, null, 2) }],
        };
      } catch (err: any) {
        return toolInternalError("tannlege_stats", err);
      }
    }
  );

  // Tool 4: tannlege_akutt
  server.registerTool(
    "tannlege_akutt",
    {
      title: "Find dental clinics for emergency care in Norway",
      description:
        "Find an emergency dentist (akutt tannlege) in Norway: dental clinics that say they take emergency " +
        "patients, optionally in one county (fylke). " +
        "Each clinic's `akutt` is \"vakt\" only when its emergency duty has a stored quote from the source (badge " +
        "«Akuttvakt»), and \"accepts\" when the clinic says it takes emergency patients («Tar imot akuttpasienter»). " +
        "`count` is the number of matching clinics. " +
        "Each clinic has its address, phone and profile URL, and when known its opening hours and online booking " +
        "link. The response also has advice on the municipal out-of-hours dental service (kommunal tannlegevakt).",
      inputSchema: TannlegeAkuttInputSchema,
      annotations: {
        title: "Find dental clinics for emergency care",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ fylke: fylkeAsSent }) => {
      // Slice I-Y2: a place name, cut as in tannlege_search.
      const fylke = capName(fylkeAsSent);
      try {
        // S2b: the public store reads acute_vakt 1 as the akutt claim
        // (DENTAL_ACUTE_CLAIM_SQL), so `count` and every card here are clinics
        // whose `akutt` is "vakt" or "accepts", never a bare flag. S8: `fylke`
        // is a county, or else a place read as tannlege_search reads one
        // (planDentalAkutt); for a place that is not found the filter is null
        // and nothing is searched.
        const { filter, tolkning } = planDentalAkutt(fylke, () => getDentalSearchGazetteer(listPoststeder));

        const agents = filter ? listPublicDentalAgents(filter as any, 25) : [];
        const total = filter ? countPublicDentalAgents(filter as any) : 0;
        const klinikker = buildSearchResults(agents);

        // A2A dev-request 2026-10-16-finn-tannlege-fasettsider (F1-S4c): the
        // advice is the reviewed emergency notice of the tannlegevakt pages
        // (113, legevakten 116 117, the local tannlegevakt and the caveat of
        // /vilkar pkt. 3), not a claim about what clinics with a badge do.
        // `tolkning` (S8, only when `fylke` was read) comes last, so the keys
        // before it are the answer as it was.
        const result = {
          count: total,
          klinikker,
          rad_om_kommunal_tannlegevakt: DENTAL_EMERGENCY_NOTICE.text,
          ...(tolkning ? { tolkning } : {}),
        };

        // Compact JSON, as tannlege_search: up to 25 cards.
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
        };
      } catch (err: any) {
        return toolInternalError("tannlege_akutt", err);
      }
    }
  );

  // Tool 5: tannlege_kjeder
  server.registerTool(
    "tannlege_kjeder",
    {
      title: "List Norwegian dental chains",
      description:
        "List dentist chains (tannlegekjeder) in Norway that are registered in the directory, " +
        "each with its number of clinic locations.",
      inputSchema: {},
      annotations: {
        title: "List Norwegian dental chains",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        // S6: the chains come from the clinics' chain_brand (dental_chains is
        // empty), each with its antall_lokasjoner_i_db from one GROUP BY in
        // listChains() instead of a count query per chain.
        const kjeder = listChains();
        const result = { count: kjeder.length, kjeder };

        // Compact JSON, as tannlege_search.
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result) }],
        };
      } catch (err: any) {
        return toolInternalError("tannlege_kjeder", err);
      }
    }
  );
}

// ─── E-mail reveal guard (dev-request 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting, S-A5) ──
// tannlege_info shares the dental counter of the REST, A2A and profile-page
// answers (services/email-reveal-guard.ts). The tool handler runs inside the
// POST handler's transport.handleRequest, so the Express request (req.ip, the
// app's one trusted client IP, and the User-Agent) reaches it through this
// store. Switch off → revealEmailFor is null and the card is unchanged. Switch
// on with no request in reach (not over HTTP) → fail closed, as for no IP.
const dentalMcpRequestStore = new AsyncLocalStorage<Request>();

/** Whether this request may see clinic `id`'s e-mail (true when the switch is off). */
function dentalMcpEmailAllowed(id: string): boolean {
  if (!emailRevealGuardEnabled("dental")) return true;
  const req = dentalMcpRequestStore.getStore();
  if (!req) return false;
  const allowed = revealEmailFor(req, "dental", [id]);
  return allowed === null || allowed.has(id);
}

// ─── Session management ──────────────────────────────────────
// Each MCP client gets its own transport+server pair.
// Sessions are cleaned up after 30 min of inactivity (mirrors mcp.ts).

interface DentalMcpSession {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  lastActivity: number;
}

const dentalSessions = new Map<string, DentalMcpSession>();
// F1-3: ids this process ended (DELETE or idle sweep) keep their 404.
const terminatedDentalSessions = new TerminatedMcpIds();
const DENTAL_SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes

// The rate limiter's "is this a live session?" check (router.use at the top
// of this file): only a session this router minted gets its own bucket.
export function hasDentalMcpSession(sessionId: string): boolean {
  return dentalSessions.has(sessionId);
}

// Cleanup stale sessions every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [id, session] of dentalSessions) {
    if (now - session.lastActivity > DENTAL_SESSION_TTL_MS) {
      session.transport.close?.();
      dentalSessions.delete(id);
      terminatedDentalSessions.add(id);
    }
  }
}, 5 * 60 * 1000);

/** One McpServer with the full tool set; used by a new session and by the stateless answer to an unknown id (F1-3). */
function buildDentalMcpServer(): McpServer {
  const server = new McpServer({
    name: "finn-tannlege",
    version: mcpPackageVersion("dental"),
    title: DENTAL_MCP_SERVER_TITLE,
    description: DENTAL_MCP_SERVER_DESCRIPTION,
    websiteUrl: BRAND_ENTITIES.dental.url,
    icons: DENTAL_MCP_SERVER_ICONS,
  }, { instructions: DENTAL_MCP_INSTRUCTIONS, maxToolInputElements: MCP_MAX_TOOL_INPUT_ELEMENTS });
  registerDentalTools(server);
  return server;
}

async function getOrCreateDentalSession(
  sessionId: string | undefined,
  isInitialize: boolean
): Promise<{ id: string; session: DentalMcpSession } | { notFound: true }> {
  if (sessionId && dentalSessions.has(sessionId)) {
    const session = dentalSessions.get(sessionId)!;
    session.lastActivity = Date.now();
    return { id: sessionId, session };
  }

  if (!isInitialize) {
    // Not an initialize call, and the top guard above didn't find (or
    // wasn't given) a live session — either a session id was PROVIDED but
    // is unknown/expired (e.g. the in-memory map was wiped by a
    // deploy/restart), or NO session id was sent at all. Per the MCP spec
    // both are a 404, not a silently-created new session — creating one
    // here would leave a phantom, never properly-negotiated session that
    // still fails every subsequent call (the SDK's own transport would
    // reject it with a misleading 400 "Server not initialized" the moment
    // a real request reached it, since this fresh transport instance never
    // actually ran `initialize`). This is AC2 of the filed dev-request:
    // "tools/list uten sesjon og uten forutgående initialize -> 404".
    // Nothing is inserted into dentalSessions on this branch.
    return { notFound: true };
  }

  // Either no session id was sent at all (a legitimate fresh `initialize`),
  // or the client sent `initialize` together with a stale/foreign
  // `mcp-session-id` header (e.g. retrying after a 404, or after this
  // process restarted and wiped the map). Either way, `initialize` ALWAYS
  // mints the server's own id — a client-supplied id is never adopted here.
  const id = randomUUID();

  const server = buildDentalMcpServer();

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => id,
  });

  await server.connect(transport);

  const session: DentalMcpSession = {
    transport,
    server,
    lastActivity: Date.now(),
  };
  dentalSessions.set(id, session);
  return { id, session };
}

// ─── Routes ─────────────────────────────────────────────────

// POST /mcp — Main MCP message handler (JSON-RPC over HTTP)
// PR-115: the dental host-gate in index.ts dispatches the UNstripped path
// ("/mcp") into this router (no app.use prefix mounting, mirroring
// dental-a2a.ts). Routes therefore match both "/" and "/mcp" so the router
// works under either mounting style and never falls through (next()) to
// rfb's /mcp router.
router.post(["/", "/mcp"], async (req: Request, res: Response) => {
  try {
    // MCP 2026-07-28 (no session), when it is on; every other request goes on below as before.
    if (await dentalMcpRequestStore.run(req, () => serveModernMcpRequest(req, res, buildDentalMcpServer))) return;
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    // F1-3: an id this process does not know (e.g. from before a deploy) on a
    // stateless request is answered without a session instead of a 404.
    if (shouldServeUnknownMcpIdStateless(sessionId, (id) => dentalSessions.has(id) || terminatedDentalSessions.has(id), req.body)) {
      await dentalMcpRequestStore.run(req, () => serveMcpRequestWithoutSession(buildDentalMcpServer(), req, res, req.body));
      return;
    }
    const result = await getOrCreateDentalSession(sessionId, isMcpInitializeRequestBody(req.body));
    if ("notFound" in result) {
      sendMcpSessionNotFound(res);
      return;
    }
    // Usage log (dev-request 2026-12-06-brukslogg-chatgpt-kall-uten-klientnavn):
    // the assistant from this request's headers and the session's initialize
    // client name (dental keeps no session identity of its own).
    const { session } = result;
    setMcpSessionAssistant(res, () => aiClientFromHeaders(req.headers, session.server.server?.getClientVersion?.()?.name ?? null));
    await dentalMcpRequestStore.run(req, () => result.session.transport.handleRequest(req, res, req.body));
  } catch (err: any) {
    console.error("[dental-mcp] POST error:", err.message);
    if (!res.headersSent) {
      res.status(500).json({ error: "MCP transport error" });
    }
  }
});

// GET /mcp — SSE stream for server-to-client notifications
router.get(["/", "/mcp"], async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  if (!sessionId || !dentalSessions.has(sessionId)) {
    // Return a human-friendly landing page for browser GET (Accept: text/html, no session).
    // The MCP POST/session handshake path is unaffected — this branch only fires when
    // there is no valid session header, which a real MCP client would never send as GET.
    const accept = req.headers["accept"] || "";
    if (accept.includes("text/html")) {
      res.status(200).contentType("text/html").send(`<!doctype html>
<html lang="no">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Finn-tannlege MCP — Model Context Protocol</title>
<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:60px auto;padding:0 24px;color:#1a1a1a;line-height:1.6}
h1{font-size:1.5rem;margin-bottom:.25rem}p{margin:.75rem 0}code{background:#f0f0f0;padding:2px 6px;border-radius:4px;font-size:.9em}
pre{background:#f6f8fa;border:1px solid #e1e4e8;border-radius:6px;padding:16px;overflow-x:auto;font-size:.85rem}
a{color:#0070f3}.back{display:inline-block;margin-top:24px;color:#555;text-decoration:none;font-size:.9rem}
.company-line{margin-top:32px;padding-top:12px;border-top:1px solid #e1e4e8;font-size:.8rem;color:#666}.company-line a{color:inherit}</style>
</head>
<body>
<h1>Finn-tannlege MCP-endepunkt</h1>
<p>Dette er Finn-tannlege sitt <a href="https://modelcontextprotocol.io" rel="noopener">Model Context Protocol</a>-endepunkt (Streamable HTTP). Det er designet for AI-agenter og MCP-klienter, ikke nettlesere.</p>
<p><strong>Koble til fra Claude Desktop / ChatGPT:</strong><br>Lim inn denne URL-en som MCP-server:</p>
<pre>https://finn-tannlege.com/mcp</pre>
<p><strong>Tilgjengelige verktøy:</strong></p>
<ul>
<li><code>tannlege_search</code> — fritekstsøk blant tannleger</li>
<li><code>tannlege_info</code> — hent én tannlege med full profil</li>
<li><code>tannlege_stats</code> — plattformstatistikk (antall klinikker, byer, kjeder)</li>
<li><code>tannlege_akutt</code> — finn akutt-/ø-hjelpstannleger nær deg</li>
<li><code>tannlege_kjeder</code> — tannlegekjeder og deres klinikker</li>
</ul>
<p><strong>For utviklere — eksempel (cURL):</strong></p>
<pre>curl -X POST https://finn-tannlege.com/mcp \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'</pre>
<p>Se også: <a href="/.well-known/agent-card.json">Agent Card</a> · <a href="/openapi.json">OpenAPI 3.1</a> · <a href="/llms.txt">llms.txt</a></p>
<a class="back" href="/">← Tilbake til Finn-tannlege</a>
<footer class="company-line">${companyFooterLineHtml("nb", { contactHref: "/kontakt" })}</footer>
</body></html>`);
      return;
    }
    // Non-browser caller with no valid session (never sent one, or sent an
    // unknown/expired one) on a GET: same premise as the POST-side 404 —
    // this must never have created a session, so there is nothing to clean
    // up here either.
    sendMcpSessionNotFound(res);
    return;
  }
  const session = dentalSessions.get(sessionId)!;
  session.lastActivity = Date.now();
  await session.transport.handleRequest(req, res, req.body);
});

// DELETE /mcp — Session cleanup
router.delete(["/", "/mcp"], async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;
  if (sessionId && dentalSessions.has(sessionId)) {
    const session = dentalSessions.get(sessionId)!;
    session.transport.close?.();
    dentalSessions.delete(sessionId);
    terminatedDentalSessions.add(sessionId);
  }
  res.status(200).json({ ok: true });
});

// PR-115: hard stop — any /mcp/* subpath that didn't match above must NOT
// fall through to rfb's /mcp router via next().
router.use((_req: Request, res: Response) => {
  res.status(404).json({ error: "Not found on Finn-tannlege MCP endpoint" });
});

export default router;
