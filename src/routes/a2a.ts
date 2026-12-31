import { safeHonestCatalogCount } from "../services/honest-count";
import { debioStatusShown } from "../services/debio-approval";
import { Router, Request, Response } from "express";
import { agentCardService, store } from "../services";
import { marketplaceRegistry, type DiscoverMeta } from "../services/marketplace-registry";
import { buildSearchNote, formatPlaceLabel } from "../utils/geo-query";
import { DiscoveryQuerySchema, type DiscoveryQuery } from "../models/marketplace";
import { interactionLogger, InteractionEvent } from "../services/interaction-logger";
import { conversationService, buildRequestMeta, isInternalTraffic, type MessageType } from "../services/conversation-service";
import {
  classifyA2aTraffic,
  hasDiscoveryIntent,
  a2aConversationCap,
  recordA2aGuardOutcome,
} from "../services/a2a-traffic-classifier";
import { hashIP } from "../services/analytics-service";
import { discoveryService } from "../services/discovery-service";
import { knowledgeService, relabelCertifications, productEntries, parseProductPrice, publicOwnerAboutText, publicSeason } from "../services/knowledge-service";
import { catalogNameNorm, softStockByNameNorm, stockSoftExpiryBuyerTextNb } from "../services/stock-soft-expiry";
import { stripOrganicEntries, publicOrganicProducts } from "../services/organic-claims";
import { textEntries } from "../utils/text-entries";
import { answerWithoutPlace, publicConversation, publicMessage, publicTask, withoutPosition } from "../utils/public-record";
import { getDb } from "../database/init";
import { isAgentIdPubliclyVisible, isDelistedAgentId, isMergedDuplicateId, ownerHidesAgent, isContactHiddenAgentId, withoutContactFields } from "../services/agent-visibility";
import { isDisplayablePhone } from "../services/contact-normalizer";
import { isJunkDescription } from "../services/description-quality";
import { signAgentCard, getJWKS } from "../services/agent-card-signing";
import { agentCardUsageLogger } from "../services/mcp-usage-logger";
import { recordA2aDelivery } from "../services/profile-ai-deliveries";
import { aiProfileLinksJson } from "../middleware/ai-profile-links";
import { agentCardProvider } from "../services/company-legal";
import { rfbAgentCardFaqLinks } from "./rfb-for-produsenter";
import { isPaymentsEnabled } from "../services/payment-service";
import { shoppingPlannerEnabled } from "../services/shopping-planner";
import { a2aMessageData, capA2aData } from "../utils/a2a-message";
import { capFreeText } from "../utils/free-text";
import { logInternalError, rpcInternalErrorReply } from "../utils/internal-error";
import { searchCountable } from "../services/search-tracking";
import { publicAgentInfo, publicFieldChoices } from "../owner-features/enforce";
import { emailRevealGuardEnabled, withKnowledgeEmailNull } from "../services/email-reveal-guard";
import { rfbEmailHiddenIds } from "../services/contact-form-only";
import { redactEmailsInText, withEmailsRedactedIn } from "../services/email-text-redact";
import { guardConversationEmails, messageForStream, conversationListLimit, liveStreamCacheControl } from "../services/conversation-email-guard";
import type { GeoResult } from "../services/geocoding-service";
import { marketDayText, marketsAskedFor, producersBesideMarkets } from "../services/rfb-market-search";
import { readSearchText, geocodeSearchPlace, discoveryQueryOf, placeGivenUp, outsideNorwayText, noProductMatchText } from "../services/rfb-search-reading";
import { isNameMatch, widenedNote, widenSearch } from "../services/rfb-search-widening";
import { A2A_PROTOCOL_VERSION } from "../services/a2a-protocol-version";
import {
  isOrderAgentActionsEnabled,
  orderIdForTaskRequest,
  getOrderTask,
  cancelOrderTask,
  managePickupOrderSkill,
  rfbJsonRpcMethods,
  A2A_TASK_NOT_FOUND,
  A2A_TASK_NOT_CANCELABLE,
  type OrderTaskRpcResult,
} from "../services/order-a2a-task";

// ─── A2A Routes ──────────────────────────────────────────────
// Two protocols served here:
//   1. REST endpoints (for humans/dashboards)
//   2. JSON-RPC 2.0 at /a2a (for agent-to-agent — A2A spec)
//
// Why both? A2A mandates JSON-RPC, but dashboards need REST.
// The hybrid approach means we're both human-friendly AND
// agent-compatible. No one else in the food space does this.

const router = Router();
const BASE_URL = process.env.BASE_URL || "http://localhost:3000";

// ─── Producer-answer skill (dev-request 2026-11-06-rfb-svar-til-kjoperagenter-tredje-person) ──
// The skill that starts a conversation record per matching producer used to
// be «agent-conversation» / «Start Agent Negotiation». Nothing is negotiated:
// the platform answers in the third person from the producer's public
// profile, marked «Automatisk svar fra Rett fra Bonden». The card shows only
// the new id; the old id is still read as an alias of it.
export const PRODUCER_ANSWER_SKILL_ID = "producer-profile-answer";
export const RFB_SKILL_ALIASES: Readonly<Record<string, string>> = { "agent-conversation": PRODUCER_ANSWER_SKILL_ID };

/** A requested skill id with an old id read as its current one; undefined when none was sent. */
export function resolveRfbSkillId(skillId: unknown): string | undefined {
  if (typeof skillId !== "string" || !skillId.trim()) return undefined;
  const id = skillId.trim();
  return RFB_SKILL_ALIASES[id] ?? id;
}

/** The skill id a message/send names (params.skillId, params.metadata.skillId or message.metadata.skillId). */
export function requestedRfbSkillId(params: any): string | undefined {
  return resolveRfbSkillId(params?.skillId ?? params?.metadata?.skillId ?? params?.message?.metadata?.skillId);
}

function producerAnswerSkill(): Record<string, unknown> {
  return {
    id: PRODUCER_ANSWER_SKILL_ID,
    name: "Answer about a producer from its profile",
    description: "message/send starts a conversation record with the best-matching producers. Each one gets an automated answer from Rett fra Bonden in the third person, built from the producer's public profile and marked «Automatisk svar fra Rett fra Bonden». The producer does not answer, and nothing is agreed or ordered.",
    tags: ["producer info", "contact", "local food"],
    examples: ["Which farms near Trondheim sell honey, and how do I contact them?"],
  };
}

// ─── A2A v0.3.0 spec-compliant response helpers (Phase 4.13 / WO #4) ──
// Spec: task.status is an object {state, timestamp}, not a bare string.
// Spec: artifacts[] use {artifactId, name, parts: [{kind, ...}]}, not {type, data}.
export function toA2AStatus(state: string, timestamp?: string) {
  return { state, timestamp: timestamp || new Date().toISOString() };
}

export function toA2ATask(task: any): any {
  if (!task) return task;
  // If status is already an object (already spec-shape), pass through.
  if (task.status && typeof task.status === "object" && "state" in task.status) return task;
  return {
    ...task,
    status: toA2AStatus(String(task.status || "unknown"), task.updatedAt || task.updated_at),
  };
}

export function toA2ADataArtifact(opts: { artifactId: string; name: string; data: any }) {
  return {
    artifactId: opts.artifactId,
    name: opts.name,
    parts: [{ kind: "data", data: opts.data }],
  };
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
  return rpcInternalErrorReply("a2a", id, where, err);
}


// ═══════════════════════════════════════════════════════════════
// JSON-RPC 2.0 ENDPOINT (Gap 3 fix)
// This is what makes us A2A-compatible.
//
// Consumer agents send:
//   POST /a2a
//   {"jsonrpc":"2.0","method":"message/send","params":{...},"id":"1"}
//
// We respond with standard JSON-RPC results.
// ═══════════════════════════════════════════════════════════════

// ─── GET /a2a — Health check & agent card discovery ─────────
// A2A registries (a2aregistry.org, etc.) send GET requests to check
// health. Returning the agent card here makes us conformant and
// lets registries verify we're alive without needing a POST.
router.get("/a2a", (_req: Request, res: Response) => {
  try {
    const agents = marketplaceRegistry.getActiveAgents();
    const cities = [...new Set(agents.map((a: any) => a.city).filter(Boolean))];
    const card = {
      name: "Rett fra Bonden",
      description: `A2A marketplace for local food in Norway. Connect AI agents with ${agents.length}+ local farms, shops, cooperatives, farm shops, REKO rings, and markets, cross-checked against the Brønnøysund register. Agent-markedsplass for lokal mat i Norge.`,
      url: process.env.BASE_URL || "https://rettfrabonden.com",
      // T3 (dev-request 2026-10-08-juridisk-info-nettsteder-agentplatform-as):
      // same provider as the .well-known card (getRegistryCard) — the company.
      provider: {
        ...agentCardProvider(),
        contactUrl: `${process.env.BASE_URL || "https://rettfrabonden.com"}/kontakt`,
        description: "Open agent-to-agent food marketplace operator. Norges første A2A-markedsplass for lokal mat.",
      },
      version: "1.0.0",
      // A2A top-level protocol fields, alongside legacy `authentication`/`interfaces`
      // below (dev-request 2026-07-13-a2a-card-v1-signing slice 1). Kept in parity
      // with marketplaceRegistry.getRegistryCard() per that dev-request's acceptance
      // criterion 4. protocolVersion: the ONE constant (A2A dev-request F1-4).
      protocolVersion: A2A_PROTOCOL_VERSION,
      preferredTransport: "JSONRPC",
      additionalInterfaces: [
        { url: `${process.env.BASE_URL || "https://rettfrabonden.com"}/api/marketplace`, transport: "HTTP+JSON" },
      ],
      documentationUrl: `${process.env.BASE_URL || "https://rettfrabonden.com"}/teknologi`,
      // dev-request 2026-07-25-proveniens-transparens: additive link to the
      // public "how we verify our data" page (field_provenance / cross-source
      // agreement machinery, already live server-side — this is docs only,
      // no new behavior). Not referenced by any auth/security logic.
      provenancePageUrl: `${process.env.BASE_URL || "https://rettfrabonden.com"}/proveniens`,
      defaultInputModes: ["text/plain", "application/json"],
      defaultOutputModes: ["application/json"],
      capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: true },
      // dev-request 2026-12-07-a2a-registry-metodekonformans-feiler: agent/getAuthenticatedExtendedCard answers -32601 here.
      supportsAuthenticatedExtendedCard: false,
      authentication: { schemes: ["apiKey"], credentials: null },
      securitySchemes: {
        apiKey: {
          type: "apiKey",
          in: "header",
          name: "X-API-Key",
          description: "API key received upon registration. Required for write operations. Read/search operations are open.",
        },
        // dev-request 2026-07-13-agent-identity-usage-ledger, slice 2 (docs-only
        // advertisement — issuance/rate-limiting/ledger already shipped in
        // PR #337/#350). A SECOND, unrelated scheme that happens to share the
        // same X-API-Key header name as `apiKey` above — that's intentional,
        // not a typo/collision; see the description below.
        consumerApiKey: {
          type: "apiKey",
          in: "header",
          name: "X-API-Key",
          description:
            "Free, voluntary consumer-identity key for AI agents calling this API — get one via POST /api/keys (optional label/contact_email in the JSON body), no login or account needed. " +
            "Uses the SAME header name (X-API-Key) as the `apiKey` scheme above, but is a separate, optional credential for a different purpose: read/search calls are already fully open with no key at all, and nothing here is required. " +
            "Sending a consumer key raises your rate-limit ceiling on the general REST and /a2a surface (about 3x) and gets your calls counted in a per-key usage ledger — note that /api/marketplace/search and /api/marketplace/discover currently sit behind a separate, static per-IP quota that a consumer key does not raise. " +
            "Gratis, frivillig forbruker-identitetsnøkkel for AI-agenter — hentes via POST /api/keys, ingen innlogging eller konto kreves. " +
            "Bruker samme headernavn (X-API-Key) som apiKey-skjemaet over, men er en egen, valgfri legitimasjon til et annet formål — les/søk er allerede helt åpent uten nøkkel, og ingenting her er obligatorisk. " +
            "Gir høyere rate-grense på det generelle REST-/a2a-grensesnittet (ca. 3x) og en egen forbrukslogg — merk at /api/marketplace/search og /api/marketplace/discover i dag ligger bak en egen, flat kvote som ikke økes av nøkkelen.",
        },
      },
      security: [],
      interfaces: [
        { type: "json-rpc", url: `${process.env.BASE_URL || "https://rettfrabonden.com"}/a2a`, methods: rfbJsonRpcMethods(), description: "A2A JSON-RPC 2.0 endpoint" },
        { type: "rest", url: `${process.env.BASE_URL || "https://rettfrabonden.com"}/api/marketplace`, description: "REST API for search, discovery, registration" },
      ],
      skills: [
        { id: "discover-local-food-agents", name: "Discover Local Food Agents", description: `Search ${agents.length}+ local food producers in Norway, cross-checked against the Brønnøysund register`, tags: ["local food", "farm direct", "Norway"], examples: ["Find farms near Oslo", "finn grønnsaker i Bergen"] },
        producerAnswerSkill(),
        { id: "build-shopping-cart", name: "Build a shopping cart", description: `Cart and order flow is available via the MCP server (POST /mcp): ${shoppingPlannerEnabled() ? "plan a whole shopping list with lokal_plan_shopping, " : ""}find offers with lokal_find_offers, then lokal_cart_create, lokal_cart_add_item, lokal_cart_view and lokal_cart_submit (${isPaymentsEnabled() ? "pickup order; producers that take prepayment return a Stripe payment link the buyer approves themselves, the others are paid at pickup" : "pickup order, no payment"}). Not available through message/send on /a2a.`, tags: ["cart", "order", "local food", "pickup", "mcp"], examples: ["MCP tools/call lokal_find_offers {items: [\"potet\"], near: \"Oslo\"}", "MCP tools/call lokal_cart_create"] },
        // Fase B3 (mine ordrer): only with ORDER_AGENT_ACTIONS_ENABLED on; off, the card is unchanged.
        ...(isOrderAgentActionsEnabled() ? [managePickupOrderSkill()] : []),
      ],
      "x-lokal": { type: "registry", region: "Norway", stats: { totalAgents: agents.length, cities: cities.slice(0, 30) } },
    };
    // JWS card signing (dev-request 2026-07-13-a2a-card-v1-signing slice 2) —
    // sign the card exactly as assembled above (no `signatures` key present
    // yet), then attach only if a signing key is actually configured.
    const signatures = signAgentCard(card);
    if (signatures.length > 0) (card as any).signatures = signatures;
    res.json(card);
  } catch (err: any) {
    // Slice I-Y3: the error's own message is logged, not sent (as rpcInternalError).
    logInternalError("a2a", "GET /a2a agent card", err);
    res.status(500).json({ error: "Failed to generate agent card" });
  }
});

// «Klikk fra AI-svar» slice 3: profile links in the answer are tagged for AI (utm_medium=a2a).
router.post("/a2a", aiProfileLinksJson("a2a"), (req: Request, res: Response) => {
  // Defensive: a request without Content-Type: application/json (or with a malformed
  // body) leaves req.body as undefined, and destructuring it throws — Express then
  // emits a default HTML 500 to a JSON-RPC client. Return a clean parse error instead.
  // (Hardened 2026-04-30 after a2aregistry maintainer note flagged "404 Not Found" —
  //  the leak path was actually 500/HTML when the prober omits Content-Type.)
  const body = (req.body && typeof req.body === "object") ? req.body : null;
  if (!body) {
    res.status(400).json({
      jsonrpc: "2.0",
      error: { code: -32700, message: "Parse error: request body must be JSON. Send 'Content-Type: application/json'." },
      id: null,
    });
    return;
  }
  const { jsonrpc, method, params, id } = body;

  // Validate JSON-RPC envelope
  if (jsonrpc !== "2.0" || !method || id === undefined) {
    res.status(400).json({
      jsonrpc: "2.0",
      error: { code: -32600, message: "Invalid Request: must include jsonrpc:'2.0', method, and id" },
      id: id ?? null,
    });
    return;
  }

  try {
    // A2A v1.0 renamed the core methods (SendMessage/GetTask/ListTasks); they
    // used to fall through to -32601. Same handlers, same guards.
    switch (method) {
      case "message/send":
      case "tasks/send": // Backward-compat alias for older A2A clients (<0.3)
      case "SendMessage": // A2A v1.0
        // Slice I-AA: a text is read with its place looked up (async); a
        // failure outside the handler's own try gets this catch's answer.
        handleMessageSend(params, id, req, res).catch((err) => {
          if (!res.headersSent) res.json(rpcInternalError(id, "POST /a2a", err));
        });
        break;
      case "tasks/get":
      case "GetTask": // A2A v1.0
        handleTasksGet(params, id, res);
        break;
      case "tasks/list":
      case "ListTasks": // A2A v1.0
        handleTasksList(params, id, res);
        break;
      case "tasks/cancel":
      case "CancelTask": // A2A v1.0
        // Fase B3: only the buyer's pickup order can be cancelled, and only
        // with ORDER_AGENT_ACTIONS_ENABLED on. Off: "Method not found" as before.
        if (!isOrderAgentActionsEnabled()) {
          res.json({ jsonrpc: "2.0", error: { code: -32601, message: `Method not found: ${method}` }, id });
          break;
        }
        handleTasksCancel(params, id, res).catch((err) => {
          if (!res.headersSent) res.json(rpcInternalError(id, "POST /a2a tasks/cancel", err));
        });
        break;
      case "agent/authenticatedExtendedCard":
        handleExtendedCard(params, id, req, res);
        break;
      case "agent/info":
        handleAgentInfo(params, id, req, res);
        break;
      default:
        res.json({
          jsonrpc: "2.0",
          error: { code: -32601, message: `Method not found: ${method}` },
          id,
        });
    }
  } catch (err: any) {
    res.json(rpcInternalError(id, "POST /a2a", err));
  }
});

// ─── message/send ────────────────────────────────────────────
// The primary A2A interaction method.
// Consumer agent sends a message, we process it and return results.
//
// Two modes:
//   1. Natural language: { message: { text: "finn grønnsaker..." } }
//   2. Structured:       { message: { data: { categories: [...] } } }, or the
//      standard DataPart { message: { parts: [{ kind: "data", data: {...} }] } }
//
// Returns a task with results (or "working" status for async).

const NO_INTENT_NOTE =
  "Fant ingen matforespørsel i meldingen — prøv f.eks. «honning i Oslo». " +
  "No food query detected in the message — try e.g. \"honey in Oslo\".";

/**
 * Slice I-AA: the note to a text with a place whose words the parser could
 * not read match no product of the producers there (DiscoverMeta.unmatchedTerms).
 * lokal_search lists those producers, marked as no matches; this answer has
 * none, since a client reads `agents` as matches and the top three would get
 * a conversation.
 */
function areaNoProductMatchNote(terms: readonly string[]): string {
  const words = `«${terms.join(" ")}»`;
  return `🔎 Ingen produsent i området har ${words} i produktlista, så søket gir ingen treff der. Søk uten sted for hele landet. / ` +
    `No producer in the area lists ${words}, so there are no matches there. Search without a place to cover all of Norway.`;
}

/**
 * The most characters of a structured query's JSON that RFB A2A logs, stores
 * and echoes as it was sent. dev-request
 * 2026-10-17-integrasjonstest-oppfolging, slice I-Y3 (FUNN
 * rfb-a2a-strukturert-melding-totalstorrelse): capA2aData bounds each field,
 * but a message that spread 1 MB over many keys, or nested it in an object,
 * went whole to the interactions log, to the query_text of each conversation
 * it started and back in the answer (`parsedQuery`). A real structured query
 * is a few hundred characters. The fields a discovery reads take at most
 * about 16 500 within their caps (`query` and `drinkSubcategory` of 2000,
 * and three lists of 50 names of 80), and past the bound they are kept with
 * their values (boundedA2aQuery), so the bound drops only what the
 * discovery never reads.
 */
export const MAX_A2A_QUERY_JSON_CHARS = 16_384;

/**
 * A structured query (modes 2 and 3) as RFB A2A logs, stores and echoes it:
 * `sent` itself when its JSON is within MAX_A2A_QUERY_JSON_CHARS, so a real
 * query is the same object as before. A longer one is the fields of it the
 * discovery read, with the values it read (`read`, the query the handler
 * parsed for the search, so a `limit` of 0 is the 20 the search used), and
 * only those that were sent. The search reads `read` either way, and the
 * traffic class the query as sent (handleMessageSend). A query the schema
 * rejects is answered as invalid before this, so nothing of it is logged or
 * echoed.
 */
export function boundedA2aQuery(sent: unknown, read: DiscoveryQuery): unknown {
  if (!sent || typeof sent !== "object" || Array.isArray(sent)) return sent;
  if (JSON.stringify(sent).length <= MAX_A2A_QUERY_JSON_CHARS) return sent;
  return Object.fromEntries(Object.entries(read).filter(([key]) => Object.hasOwn(sent, key)));
}

async function handleMessageSend(params: any, id: any, req: Request, res: Response) {
  const message = params?.message;
  if (!message) {
    res.json({
      jsonrpc: "2.0",
      error: { code: -32602, message: "Invalid params: 'message' required" },
      id,
    });
    return;
  }

  // Create a task for lifecycle tracking
  const task = marketplaceRegistry.createTask("message/send", params, params?.agentId);

  let discoveryQuery: any;

  // Extract text from various A2A message formats.
  // The spec has shifted across versions and clients are inconsistent:
  //   v0.1:  { type: "text", text: "..." }   (legacy `type` discriminator)
  //   v0.2+: { kind: "text", text: "..." }   (current spec uses `kind`)
  //   liberal: { text: "..." }               (no discriminator at all)
  //   bare:    "honning"                     (string instead of object)
  //   flat:    { text: "honning" }           (no parts array)
  // Bug observed in conversation logs: parts with bare `{text: "honning"}`
  // returned null, which made the caller fall back to JSON.stringify(params)
  // and the user saw the whole envelope rendered as the query.
  const extractText = (msg: any): string | null => {
    if (typeof msg === "string") return msg;
    if (msg.text) return msg.text;
    if (msg.parts && Array.isArray(msg.parts)) {
      // Accept any part that carries a `text` field, regardless of how
      // (or whether) the discriminator is named.
      const textPart = msg.parts.find((p: any) => {
        if (!p || typeof p.text !== "string" || !p.text) return false;
        if (p.type !== undefined && p.type !== "text") return false;
        if (p.kind !== undefined && p.kind !== "text") return false;
        return true;
      });
      if (textPart) return textPart.text;
    }
    return null;
  };

  // Slice I-Y: at most MAX_FREE_TEXT_CHARS of the text are read, cut at a
  // word boundary (utils/free-text.ts); it used to reach the parser whole. A
  // `text` that is no string (a client bug) is passed on as before.
  const rawText = extractText(message);
  const messageText = typeof rawText === "string" ? capFreeText(rawText) : rawText;
  // message.data, or the first standard DataPart (dev-request 2026-10-17-
  // integrasjonstest-oppfolging, I-X: utils/a2a-message.ts).
  const messageData = a2aMessageData(message);

  // Mode 1: Natural language search (flat text, parts array, or string)
  // Slice I-AA (dev-request 2026-10-17-integrasjonstest-oppfolging): read as
  // MCP lokal_search reads it (services/rfb-search-reading.ts): a place
  // outside Norway gets no producers, and the place in the text is looked
  // up below, once the traffic class is known. «honning Trondheim» used to
  // be answered with honey producers in Tønsberg, Hurum and Stathelle, and
  // «cheese in Stockholm» with Norwegian dairies.
  let outsideNorway: string | null = null;
  if (messageText) {
    const read = readSearchText(messageText);
    discoveryQuery = read.parsed;
    outsideNorway = read.outsideNorway;
  }
  // Mode 2: Structured discovery query
  else if (messageData) {
    discoveryQuery = messageData;
  }
  // Mode 3: Treat entire params as query
  // Slice I-Y2: cut as the data of Mode 2 is (capA2aData). These fields went
  // whole to discover(): 100 000 categories, within the 1 MB body limit,
  // blocked the process for about 46 s with 1500 producers. Params within
  // the caps are the same object, so such a message answers as before.
  else {
    discoveryQuery = capA2aData(params);
  }

  // ─── Spam guard (2026-10-04) ──────────────────────────────
  // Classify the caller and check the query actually asks for something.
  // Only external traffic WITH intent, under the per-ip_hash cap, may start
  // conversations, count as a 'search' interaction and bump discovery
  // counters. Everything else still gets a valid completed task (results for
  // intent queries, an empty result + note for no-intent text) but leaves no
  // public trace. Real buyer queries take exactly the old path.
  // Slice I-Y3: the class reads the query as sent (each field cut by
  // capA2aData, every key kept), not the bounded one that is logged below:
  // a spam marker in a key the discovery never reads, such as implant_id,
  // still counts past MAX_A2A_QUERY_JSON_CHARS (review of lokal#1171).
  const classifiedText = messageText || JSON.stringify(discoveryQuery);
  const requestMeta = buildRequestMeta(req);
  const trafficClass = classifyA2aTraffic({
    text: classifiedText,
    ua: requestMeta.userAgent,
    hasStructuredData: !messageText,
    isInternal: isInternalTraffic(requestMeta),
  });
  // Slice I-AA: only external and internal traffic has its text read as a
  // search the way lokal_search reads it. Spam and probe traffic is read as
  // before: the words the parser cannot read, which nearly every such payload
  // has, are no search (so it gets no discover() at all), and no place is
  // looked up. Looking up a text's place is up to 114 sequential requests to
  // Kartverket (MAX_GEOCODE_WORDS), and the misses would fill the geocode
  // cache that lokal_search and /sok share (review of lokal#1193, B1). A
  // place is looked up only for a text that asks for something
  // (hasDiscoveryIntent): a place alone, or a greeting the geocoder may know
  // as a place («hei»), stays no search, as before, so it starts no
  // conversations.
  const readAsSearch = trafficClass === "external" || trafficClass === "internal";
  let place: GeoResult | null = null;
  if (messageText && readAsSearch && !outsideNorway && hasDiscoveryIntent(discoveryQuery, { text: messageText })) {
    place = await geocodeSearchPlace(discoveryQuery, messageText);
  }
  const hasIntent = hasDiscoveryIntent(discoveryQuery, { structured: !messageText, unknownTerms: readAsSearch, text: messageText ?? undefined });
  const capKey = req.ip ? hashIP(req.ip) : "unknown";
  const rateCapped = trafficClass === "external" && hasIntent && a2aConversationCap.isOver(capKey);
  const countable = trafficClass === "external" && hasIntent && !rateCapped;
  // Logged with the call (mcp-usage-logger.ts): «AI-søk» counts a countable
  // request that got results (dev-request 2026-10-13-statistikk-riktig-for-
  // investorer, S7). Set again once discovery has answered; an invalid query
  // or an error stays not countable.
  (res.locals ||= {}).a2aCountable = false;

  // Execute discovery
  const startTime = Date.now();
  try {
    // Slice I-AA: a text's product, name and unknown words reach discover(),
    // as lokal_search's do (discoveryQueryOf); the parse dropped them, so
    // «Which farms in Innlandet sell lamb?» was a search for any meat. A
    // structured query is parsed as before.
    const page = { limit: discoveryQuery.limit || 20, offset: discoveryQuery.offset || 0 };
    const query = messageText
      ? discoveryQueryOf(discoveryQuery, page)
      : DiscoveryQuerySchema.parse({ ...discoveryQuery, ...page });
    // Slice I-Y3: what is logged, stored and echoed of a structured query is
    // bounded in total (boundedA2aQuery); a real query is the same object.
    const loggedQuery = messageText ? discoveryQuery : boundedA2aQuery(discoveryQuery, query);
    const queryText = messageText || JSON.stringify(loggedQuery);

    // dev-request 2026-09-06-rfb-sok-adjektiv-tags-er-hardt-filter, round-3
    // review finding: this A2A discovery flow (Mode 1 via parseNaturalQuery's
    // tagMap, Modes 2/3 via caller-supplied `tags`) never read
    // discoverMeta.tagsRelaxed — a dropped tag filter (step 4 of discover())
    // went unreported here, unlike every other discover() caller.
    // No intent → no discover() at all: an empty query used to fall back to
    // the nationwide trust ranking (full-table scan + ~1.2 s event-loop block
    // per spam call) and hand the same three producers every payload.
    // Slice I-AA: a text naming a place outside Norway gets no producers.
    // When the words the parser could not read match no product name
    // (discover() step 3c, meta.unmatchedTerms), the answer has no
    // producers either: nationwide discover() gives none, and near a place
    // the producers there are no matches, nor counted as discovered.
    let discoverMeta: DiscoverMeta = {};
    // The markets the text asks for («bondens marked oslo»), before the producers.
    const markets = messageText && readAsSearch && !outsideNorway ? marketsAskedFor(messageText, null, "ai") : [];
    const marketData = markets.length > 0 ? {
      markets: markets.map((m) => ({ name: m.name, city: m.city || undefined, nextMarketDay: marketDayText(m.next) || null, profileUrl: `${BASE_URL}/produsent/${m.slug}` })),
    } : {};
    let found = hasIntent && !outsideNorway
      ? marketplaceRegistry.discover(query, discoverMeta, { trackDiscovery: false, audience: "ai" })
      : [];
    // Few near the place the text names: further out, as lokal_search does.
    const widened = place && markets.length === 0 ? widenSearch(discoveryQuery, found, discoverMeta, page.limit) : null;
    if (widened) ({ results: found, meta: discoverMeta } = widened);
    const unmatchedTerms = markets.length > 0 ? undefined : discoverMeta.unmatchedTerms;
    const results = markets.length > 0 ? producersBesideMarkets(found, query, discoverMeta) : unmatchedTerms ? [] : found;
    if (countable && markets.length === 0) marketplaceRegistry.incrementDiscovery(results.map((r) => r.agent.id));
    // The answer's copy of the rows: page code and scraped menus in a stored
    // description are left out, as /search and /discover do. A copy, because
    // the rows are shared with other requests.
    const answerAgents = results.map((r) =>
      isJunkDescription(r.agent.description) ? { ...r, agent: { ...r.agent, description: "" } } : r);
    const tagsRelaxed = !unmatchedTerms && !!discoverMeta.tagsRelaxed;
    res.locals.a2aCountable = countable && results.length + markets.length > 0;
    // «Med i AI-svar»: the producers in a countable answer, once per profile.
    recordA2aDelivery(req, res, results.map((r) => r.agent.id), queryText);
    const durationMs = Date.now() - startTime;

    // Complete the task with results
    const answer = { type: "discovery", count: results.length, agents: answerAgents, ...marketData };
    const nearPosition = withoutPosition(params) !== params;
    marketplaceRegistry.updateTask(task.id, "completed", nearPosition ? answerWithoutPlace(answer) : answer);

    // Log the interaction (this powers the live dashboard) — countable only.
    if (countable) {
      interactionLogger.log("search", {
        agentId: params?.agentId,
        query: queryText,
        resultCount: results.length,
        matchedAgentIds: results.map(r => r.agent.id),
        metadata: {
          taskId: task.id,
          parsedQuery: loggedQuery,
          method: "message/send",
        },
        ipAddress: req.ip,
        durationMs,
      });
    }

    // ─── Auto-start conversations with top matches ────────────
    // When an A2A agent searches, we create conversations with
    // the best matches so seller agents can auto-respond.
    // This makes the system "alive" — every real search creates dialog.
    const conversations: any[] = [];
    // Not those a wider circle added: the buyer asked for producers near the place.
    const topResults = countable ? (widened ? widened.near : results).slice(0, 3) : []; // Top 3 matches get conversations
    if (countable && results.length > 0) a2aConversationCap.record(capKey);
    for (const r of topResults) {
      try {
        const conv = conversationService.startConversation({
          buyerAgentId: params?.agentId || undefined,
          sellerAgentId: r.agent.id,
          queryText,
          taskId: task.id,
          source: "a2a",
          requestMeta, // (item 3) internal-traffic classification
          trafficClass,
          autoRespond: true, // Seller agent auto-replies
        });
        conversations.push({
          conversationId: conv.id,
          sellerAgentId: r.agent.id,
          sellerAgentName: conv.sellerAgentName,
          status: conv.status,
          messageCount: conv.messages.length,
          viewUrl: `${BASE_URL}/samtale/${conv.id}`,
        });
      } catch { /* non-critical — don't break search if conv fails */ }
    }
    recordA2aGuardOutcome(
      trafficClass !== "external" ? trafficClass
        : !hasIntent ? "no_intent"
        : rateCapped ? "rate_capped"
        : topResults.length > 0 ? "conversations" : "no_results",
    );

    // dev-request 2026-09-06-rfb-sok-adjektiv-tags-er-hardt-filter: same
    // honest signal /search, /discover and the MCP tools already surface —
    // present only when the tag filter was actually dropped, so a
    // tagsRelaxed:false result is byte-identical to before this change.
    // A name with nobody near the place, answered from all of Norway, is
    // reported the same way.
    const placeLabel = place ? formatPlaceLabel(place.name) : undefined;
    const geoRelaxed = widened ? widened.radiusKm === undefined : placeGivenUp(discoverMeta, results, placeLabel);
    const relaxedFilters = geoRelaxed || tagsRelaxed
      ? [...(geoRelaxed ? ["geo"] : []), ...(tagsRelaxed ? ["tags"] : [])]
      : undefined;
    // The skill the caller named, its old id read as the current one
    // (RFB_SKILL_ALIASES); absent when none was named, so such an answer is
    // as before.
    const skill = requestedRfbSkillId(params);
    // Slice I-AA: lokal_search's texts for a place outside Norway and for
    // words that match no product nationwide (services/rfb-search-reading.ts).
    const note = outsideNorway ? outsideNorwayText(outsideNorway)
      : unmatchedTerms ? (query.location ? areaNoProductMatchNote(unmatchedTerms) : noProductMatchText(unmatchedTerms))
      : hasIntent ? [
          widened?.radiusKm !== undefined && placeLabel ? widenedNote(widened, { no: placeLabel, en: placeLabel }, query.maxDistanceKm) : undefined,
          buildSearchNote({
            geoDropped: geoRelaxed, geoPlaceLabel: placeLabel,
            nameQuery: isNameMatch(results[0]) ? (query as any)._nameQuery : undefined, tagsDropped: tagsRelaxed,
          }),
        ].filter(Boolean).join(" ") || undefined
      : NO_INTENT_NOTE;

    // A2A response format — now includes conversation links
    res.json({
      jsonrpc: "2.0",
      result: {
        task: {
          id: task.id,
          status: toA2AStatus("completed"),
        },
        artifacts: [
          toA2ADataArtifact({
            artifactId: `search-${task.id}`,
            name: "search-results",
            data: {
              count: results.length,
              agents: answerAgents,
              ...marketData,
              conversations,
              parsedQuery: loggedQuery,
              relaxed_filters: relaxedFilters,
              skill,
              note,
            },
          }),
        ],
      },
      id,
    });
  } catch (err: any) {
    // Slice I-Y3 (FUNN a2a-mcp-intern-feiltekst-rest): an invalid query is
    // the caller's to read, as before: Zod's issues, which name the fields
    // and the expected types (of at most the capped entries, capA2aData).
    // Any other failure here is ours, a database error for one, and it went
    // to the caller as "Invalid discovery query" with its own message, also
    // through tasks/get (the task's error). It is now a generic -32603, and
    // the detail is logged (rpcInternalError).
    if (err?.name === "ZodError") {
      marketplaceRegistry.updateTask(task.id, "failed", null, err.message);
      res.json({
        jsonrpc: "2.0",
        error: { code: -32602, message: "Invalid discovery query", data: err.message },
        id,
      });
      return;
    }
    marketplaceRegistry.updateTask(task.id, "failed", null, "Internal error");
    res.json(rpcInternalError(id, "message/send", err));
  }
}

// ─── tasks/get ───────────────────────────────────────────────
// Check the status of a previously submitted task.
// Part of the A2A task lifecycle (Gap 7 fix).

function taskIdOf(params: any): any {
  // v1.0 GetTask may address the task by resource name "tasks/<id>".
  return params?.taskId || params?.id
    || (typeof params?.name === "string" ? params.name.replace(/^tasks\//, "") : undefined);
}

function marketplaceTaskExists(taskId: string): boolean {
  return !!marketplaceRegistry.getTask(taskId);
}

function sendOrderTaskReply(r: OrderTaskRpcResult, id: any, res: Response): void {
  res.json("error" in r ? { jsonrpc: "2.0", error: r.error, id } : { jsonrpc: "2.0", result: r.result, id });
}

function handleTasksGet(params: any, id: any, res: Response) {
  const taskId = taskIdOf(params);
  // Fase B3: with ORDER_AGENT_ACTIONS_ENABLED on, an order id ("order:<id>",
  // or the bare id with metadata.buyer_ref and no marketplace task of that id)
  // is the buyer's pickup order. Off, or any other id: unchanged.
  if (typeof taskId === "string" && taskId && isOrderAgentActionsEnabled()) {
    const orderId = orderIdForTaskRequest(taskId, params, marketplaceTaskExists);
    if (orderId !== null) {
      sendOrderTaskReply(getOrderTask(orderId, params), id, res);
      return;
    }
  }
  if (!taskId) {
    res.json({
      jsonrpc: "2.0",
      error: { code: -32602, message: "Invalid params: 'taskId' required" },
      id,
    });
    return;
  }

  const task = marketplaceRegistry.getTask(taskId);
  if (!task) {
    res.json({
      jsonrpc: "2.0",
      error: { code: -32602, message: `Task not found: ${taskId}` },
      id,
    });
    return;
  }

  res.json({
    jsonrpc: "2.0",
    result: { task: toA2ATask(publicTask(task)) }, // its id is in the open lists
    id,
  });
}

// ─── tasks/cancel (Fase B3) ──────────────────────────────────
// Only reached with ORDER_AGENT_ACTIONS_ENABLED on. A pickup order: the
// buyer's withdraw / cancel through the shared order-action layer (channel
// 'a2a'). A marketplace task finishes inside message/send, so it cannot be
// cancelled.

async function handleTasksCancel(params: any, id: any, res: Response) {
  const taskId = taskIdOf(params);
  if (typeof taskId !== "string" || !taskId) {
    res.json({ jsonrpc: "2.0", error: { code: -32602, message: "Invalid params: 'taskId' required" }, id });
    return;
  }
  const orderId = orderIdForTaskRequest(taskId, params, marketplaceTaskExists);
  if (orderId === null) {
    res.json(marketplaceTaskExists(taskId)
      ? { jsonrpc: "2.0", error: { code: A2A_TASK_NOT_CANCELABLE, message: `Task cannot be canceled: ${taskId}` }, id }
      : { jsonrpc: "2.0", error: { code: A2A_TASK_NOT_FOUND, message: `Task not found: ${taskId}` }, id });
    return;
  }
  sendOrderTaskReply(await cancelOrderTask(orderId, params), id, res);
}

// ─── tasks/list ──────────────────────────────────────────────
// List tasks for a given consumer agent.

function handleTasksList(params: any, id: any, res: Response) {
  const tasks = marketplaceRegistry.listTasks(params?.agentId, params?.status);
  res.json({
    jsonrpc: "2.0",
    result: { tasks: tasks.map(toA2ATask) },
    id,
  });
}

// ─── agent/authenticatedExtendedCard ─────────────────────────
// Returns the full registry card with live inventory stats.
// Authenticated: requires API key for extended data.

function handleExtendedCard(params: any, id: any, req: Request, res: Response) {
  const registryCard = marketplaceRegistry.getRegistryCard(BASE_URL);
  const stats = marketplaceRegistry.getStats();

  res.json({
    jsonrpc: "2.0",
    result: {
      card: registryCard,
      liveStats: stats,
    },
    id,
  });
}

// ─── agent/info ──────────────────────────────────────────────
// Buyer agent asks: "tell me about this seller"
// Returns structured knowledge — address, products, hours, etc.
// This is the core of the dummy-agent system: every seller has
// an agent that can answer based on what we know about them.

/**
 * B2b-2 (bestillinger, «myk utløp»): agent/info's product list. A product
 * whose catalog row is in the soft window (STOCK_SOFT_EXPIRY_ENABLED on and
 * the producer on the owner-features allowlist, stock-soft-expiry.ts) gets
 * stock_confirmed_at, needs_producer_confirmation: true and stock_note (the
 * buyer text with the date: the producer confirms the order). Nothing in the
 * window → the info object as it was, untouched.
 */
export function withSoftStockProducts<T extends { knowledge: any }>(info: T, agentId: string): T {
  const products = info?.knowledge?.products;
  if (!Array.isArray(products) || products.length === 0) return info;
  const soft = softStockByNameNorm(getDb(), agentId);
  if (soft.size === 0) return info;
  let changed = false;
  const out = products.map((p: any) => {
    if (!p || typeof p !== "object" || typeof p.name !== "string") return p;
    const f = soft.get(catalogNameNorm(parseProductPrice(p).cleanName));
    if (!f) return p;
    changed = true;
    return { ...p, ...f, stock_note: stockSoftExpiryBuyerTextNb(f.stock_confirmed_at) };
  });
  return changed ? { ...info, knowledge: { ...info.knowledge, products: out } } : info;
}

/** The info without its contact fields when the row is catalog_hidden for this view; else the same object. */
function withoutHiddenRowContact<T extends { knowledge: any }>(info: T, agentId: string): T {
  return isContactHiddenAgentId(getDb(), agentId) ? { ...info, knowledge: withoutContactFields(info.knowledge) } : info;
}

function handleAgentInfo(params: any, id: any, req: Request, res: Response) {
  const agentId = params?.agentId;
  if (!agentId) {
    res.json({
      jsonrpc: "2.0",
      error: { code: -32602, message: "Invalid params: 'agentId' required" },
      id,
    });
    return;
  }

  const info = knowledgeService.getAgentInfo(agentId);
  // S2c-2 (dev-request 2026-10-22-rfb-mine-valg-eierbrytere): a profile whose
  // owner hid it (visibility.profile) or hid it from AI assistants
  // (visibility.ai_assistants) reads like an unknown id. No query unless
  // OWNER_FEATURES_ENFORCE is on and the id is allowlisted.
  // A merged-away duplicate reads like an unknown id too (isMergedDuplicate).
  if (!info || ownerHidesAgent(String(agentId), "ai_assistants") || isDelistedAgentId(String(agentId)) ||
    isMergedDuplicateId(getDb(), String(agentId))) {
    res.json({
      jsonrpc: "2.0",
      error: { code: -32602, message: `Agent not found: ${agentId}` },
      id,
    });
    return;
  }

  // Log the interaction: not for our own traffic or a probe (slice I-Z,
  // searchCountable), as its REST twin GET /api/marketplace/agents/:id/info.
  if (searchCountable({ meta: buildRequestMeta(req) })) {
    interactionLogger.log("view", {
      agentId,
      metadata: { type: "a2a_agent_info", buyerAgent: params?.buyerAgentId },
    });
  }

  // dev-request 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting,
  // S-A5 (RFB A2A): knowledge.email follows the rfb per-IP limit of
  // services/email-reveal-guard.ts, the counter the profile page and the
  // REST answers share (switch EMAIL_REVEAL_GUARD_RFB, default off). Over
  // the limit, or for CCBot, it reads null as for a producer without one.
  // Switch on: Cache-Control: private. Switch off: nothing changes.
  // S-D2: null for a contact-form-only profile too (CONTACT_FORM_RFB on).
  let shown = publicAgentInfo(info, publicFieldChoices(agentId));
  const emailWithheld = rfbEmailHiddenIds(req, res, shown.knowledge.email ? [String(agentId)] : []);
  if (emailWithheld?.has(String(agentId))) shown = withKnowledgeEmailNull(shown);

  res.json({
    jsonrpc: "2.0",
    result: {
      task: { id: `info-${agentId}`, status: toA2AStatus("completed") },
      artifacts: [
        toA2ADataArtifact({
          artifactId: `info-${agentId}`,
          name: "agent-info",
          // S2c-1: without what the owner hid (not enforced = as before).
          // B2b-2: products in the stock rule's soft window carry the date.
          // A catalog_hidden row (the hidden test fixture) never shows its
          // contact details (agent-visibility.ts, as lokal_info).
          data: withSoftStockProducts(withoutHiddenRowContact(shown, String(agentId)), String(agentId)),
        }),
      ],
    },
    id,
  });
}

// ═══════════════════════════════════════════════════════════════
// REST ENDPOINTS (backward compat + human use)
// ═══════════════════════════════════════════════════════════════

// GET /.well-known/agent-card.json — A2A Agent Card discovery (protocolVersion: A2A_PROTOCOL_VERSION)
// The official A2A spec requires agent-card.json, not agent.json.
// We serve both paths: the correct one and the legacy one for backward compat.
function serveAgentCard(_req: Request, res: Response) {
  const registryCard = marketplaceRegistry.getRegistryCard(BASE_URL);
  const legacyProducers = agentCardService.generateRegistry(BASE_URL);

  const card = {
    ...registryCard,
    producers: legacyProducers,
    endpoints: {
      jsonrpc: `${BASE_URL}/a2a`,
      discover: `${BASE_URL}/api/marketplace/discover`,
      search: `${BASE_URL}/api/marketplace/search`,
      register: `${BASE_URL}/api/marketplace/register`,
      agents: `${BASE_URL}/api/marketplace/agents`,
      mcp: `${BASE_URL}/mcp`,
      llms: `${BASE_URL}/llms.txt`,
      openapi: `${BASE_URL}/openapi.json`,
    },
    // A2A dev-request 2026-11-06-faq-fra-forsiden-begge-plattformer: the FAQ
    // pages, only while FOR_PRODUSENTER_PAGE_ENABLED is on (no key when off,
    // so the card is unchanged).
    ...rfbAgentCardFaqLinks(BASE_URL),
  };

  // JWS card signing (dev-request 2026-07-13-a2a-card-v1-signing slice 2) —
  // this card is NOT byte-identical to the inline GET /a2a card above (it has
  // extra producers/endpoints fields), so it gets its own signature computed
  // over its own exact content.
  const signatures = signAgentCard(card);
  if (signatures.length > 0) (card as any).signatures = signatures;

  // A2A spec recommends caching headers: Cache-Control + ETag
  const etag = `"v1-${Date.now().toString(36)}"`;
  res.header("Cache-Control", "public, max-age=3600");
  res.header("ETag", etag);
  res.json(card);
}

router.get("/.well-known/agent-card.json", agentCardUsageLogger("rfb"), serveAgentCard); // A2A well-known path
router.get("/.well-known/agent.json", agentCardUsageLogger("rfb"), serveAgentCard);       // Legacy compat

// GET /.well-known/jwks.json — JWKS for verifying A2A agent-card signatures
// (dev-request 2026-07-13-a2a-card-v1-signing slice 2). Same key across all
// three verticals (one Fly app serves all of them).
router.get("/.well-known/jwks.json", (_req: Request, res: Response) => {
  res.json(getJWKS());
});

// GET /agents/:id/agent.json — Individual producer Agent Card (enriched with knowledge)
//
// SEED STORE ONLY. agentCardService.generateCard() reads the legacy in-memory
// store (services/store.ts), not the marketplace registry, and that store is
// filled only by seedData() on an empty database (index.ts). In production it
// is empty, so this route answers 404 for every marketplace producer (the
// lokal#1114 review measured 500 of 500), and the `producers` list of
// /.well-known/agent-card.json above, built from the same store, is empty too.
// Integration test 2026-10-17, slice I-H (FUNN a2a-produsent-agent-json-404)
// checked that no discovery surface points here: llms.txt, llms-full.txt,
// openapi.json and /.well-known/agent-card.json do not, and the search and
// discover answers give /api/marketplace/agents/:id/card as card_url /
// agentCardUrl. That route already builds the per-producer card from
// marketplaceRegistry.getAgentCard() with the knowledge fields, so this one
// is left as it is. Before linking this path from a discovery surface, build
// it the same way. (rfb-apningstider-normaliserer.test.ts fails if a
// non-test source file links it.)
router.get("/agents/:id/agent.json", (req: Request, res: Response) => {
  // Same public by-id gate as /api/marketplace/agents/:id/card (dev-request
  // 2026-10-01-rfb-skjult-testprodusent-for-ordreflyt): 404 like an unknown id
  // for the hidden test fixture, a non-RFB-vertical row, or an unvetted
  // self-registered agent — see isQuarantinedFromPublicView.
  // S2c-2: audience "ai" — an A2A card is for AI agents (visibility.ai_assistants).
  if (marketplaceRegistry.isQuarantinedFromPublicView(req.params.id as string, { audience: "ai" })) {
    res.status(404).json({ error: "Agent not found" });
    return;
  }
  const card = agentCardService.generateCard(req.params.id as string, BASE_URL);
  if (!card) {
    res.status(404).json({ error: "Agent not found" });
    return;
  }

  // Enrich with knowledge data so buyer-agents get the full picture
  const knowledge = knowledgeService.getKnowledge(req.params.id as string);
  if (knowledge) {
    // PR-95: fetch debio_verified flag for cert-relabelling consistency
    const debioRow = getDb()
      .prepare("SELECT debio_verified FROM agents WHERE id = ?")
      .get(req.params.id as string) as { debio_verified?: number } | undefined;
    const isDebioVerified = debioStatusShown({ id: req.params.id, debio_verified: debioRow?.debio_verified }, getDb());
    // dev-request 2026-07-04-rfb-datakvalitet item 1 (description sanitizer,
    // render-guard-only slice): x-knowledge.about is public, unauthenticated
    // A2A/MCP JSON output — never return scraped nav/boilerplate junk here.
    let safeAbout = knowledge.about;
    if (safeAbout && isJunkDescription(safeAbout)) {
      console.log(`[description-guard] suppressed junk knowledge.about (agent.json x-knowledge) for ${req.params.id} (${card.name})`);
      safeAbout = undefined;
    }
    // Økologi S3c-2: owner-written about of a producer without a valid Debio
    // status → no organic sentence (gate off = unchanged).
    safeAbout = publicOwnerAboutText(req.params.id as string, safeAbout);
    // dev-request 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting,
    // S-A5 (RFB A2A): x-knowledge.email follows the rfb per-IP limit (as
    // agent/info above); withheld it is left out as for a producer without
    // one. Switch on: Cache-Control: private instead of public. Off: as before.
    // S-D2: left out for a contact-form-only profile too (CONTACT_FORM_RFB on).
    const agentId = req.params.id as string;
    const emailWithheld = rfbEmailHiddenIds(req, res, knowledge.email ? [agentId] : []);
    // S-A6a («fritekst»): withheld, an address in the card's description and
    // in x-knowledge.about is replaced too (services/email-text-redact.ts).
    const freeTextWithheld = !!knowledge.email && emailWithheld?.has(agentId) === true;
    if (freeTextWithheld) safeAbout = redactEmailsInText(safeAbout);
    const enriched: Record<string, any> = freeTextWithheld ? withEmailsRedactedIn({ ...card }, ["description"]) : { ...card };
    enriched["x-knowledge"] = {
      address: knowledge.address,
      postalCode: knowledge.postalCode,
      phone: isDisplayablePhone(knowledge.phone) ? knowledge.phone : undefined,
      email: emailWithheld?.has(agentId) ? undefined : knowledge.email,
      website: knowledge.website,
      openingHours: knowledge.openingHours,
      // Integration test 2026-10-17 (I-G): products is DB JSON. Stored as
      // text, `products?.map` threw, and so did `p.name` on a null product;
      // it is read in getAgentInfo's fixed shape (productEntries).
      // Økologi S0: no organic claim without a valid Debio status
      // (organic-claims.ts) — organic:false, organic words out of specialties.
      products: (isDebioVerified ? productEntries(knowledge.products) : publicOrganicProducts(productEntries(knowledge.products), [card.name])).map((p: any) => ({
        name: p.name, category: p.category, seasonal: p.seasonal, months: p.months,
        organic: isDebioVerified ? p.organic : (p.organic === undefined ? undefined : false),
        price: p.price, priceUnit: p.priceUnit,
      })),
      specialties: isDebioVerified ? knowledge.specialties : stripOrganicEntries(textEntries(knowledge.specialties)),
      certifications: relabelCertifications(knowledge.certifications, isDebioVerified),
      paymentMethods: knowledge.paymentMethods,
      deliveryOptions: knowledge.deliveryOptions,
      deliveryRadius: knowledge.deliveryRadius,
      // No googleRating/googleReviewCount: passing Google's rating on is
      // "reshare" under its Places terms (dev-request 2026-10-16-rfb-
      // strukturerte-data-tredjepartsrating-og-places-treffvakt, S4-A1a).
      externalLinks: knowledge.externalLinks,
      seasonality: isDebioVerified || !Array.isArray(knowledge.seasonality)
        ? knowledge.seasonality
        : knowledge.seasonality.map((s) => publicSeason(s, String(card.name))),
      about: safeAbout,
      dataSource: knowledge.dataSource,
      lastEnrichedAt: knowledge.lastEnrichedAt,
    };
    // Remove undefined values
    const xk = enriched["x-knowledge"];
    for (const key of Object.keys(xk)) {
      if (xk[key] === undefined || xk[key] === null) delete xk[key];
    }
    // Private only when the per-IP guard is on (the answer then varies by
    // client); S-D2's contact-form flag is per profile, so it stays public.
    res.header("Cache-Control", emailRevealGuardEnabled("rfb") ? "private" : "public, max-age=1800");
    res.json(enriched);
    return;
  }

  res.header("Cache-Control", "public, max-age=1800");
  res.json(card);
});

// ─── Host-locked vertical detection for /api/stats ──────────────────────
// a2a.ts is mounted ONCE, globally, at root (app.use("/", a2aRoutes) in
// index.ts) and the finn-tannlege.com / opplevagent.no host-routing gates
// in index.ts both pass /api/* through to this same shared router — so
// without this, GET /api/stats answered EVERY host with RFB's `agents`
// table numbers (marketplaceRegistry.getStats()), even on the dental/
// experiences hosts. Host signal: req.hostname substring match — same
// hostname-based lock routes/analytics.ts's lockedVerticalForHost() already
// uses to scope /admin/analytics per-host. Kept as a small local mirror
// (not a cross-route import — routes/*.ts don't import each other
// elsewhere in this codebase) with the IDENTICAL substrings, rather than
// reusing analytics.ts's helper directly.
function lockedVerticalForStatsHost(req: Request): "dental" | "experiences" | undefined {
  const h = (req.hostname || "").toLowerCase();
  if (h.includes("finn-tannlege")) return "dental";
  if (h.includes("opplevagent")) return "experiences";
  return undefined;
}

// GET /api/stats — Platform stats (combined)
router.get("/api/stats", (req: Request, res: Response) => {
  const legacyStats = store.getStats();

  // dental/experiences hosts get their OWN vertical's numbers; every other
  // host (rettfrabonden.com, lokal.fly.dev, localhost, ...) keeps the exact
  // pre-existing marketplaceRegistry.getStats() call/behavior — untouched,
  // since /health also depends on that same cached call (see
  // marketplace-registry.ts's getStats() doc comment).
  //
  // dental-store.ts/experience-store.ts are require()'d HERE, lazily,
  // rather than statically imported at module top-level: a2a.ts is
  // require()'d very early by unrelated test setup (tests/test.ts, well
  // before any dental-store fixture block runs), and a static top-level
  // import would drag dental-store.ts's module (and the db-factory handle
  // it captures at that time) into the cache prematurely — which several
  // existing dental-store test blocks aren't defensive against (they
  // assume dental-store.ts is untouched until they first require() it). A
  // lazy require here keeps a2a.ts's own module load side-effect-free for
  // dental/experiences, matching its behavior before this change.
  const statsVertical = lockedVerticalForStatsHost(req);
  const registryStats =
    statsVertical === "dental" ? (require("../services/dental-store") as typeof import("../services/dental-store")).getDentalMarketplaceStats() :
    statsVertical === "experiences" ? (require("../services/experience-store") as typeof import("../services/experience-store")).getExperiencesMarketplaceStats() :
    marketplaceRegistry.getStats();

  // ONE catalog number per vertical (services/honest-count.ts) — the same value
  // llms.txt, the agent card, mcp.json/server-card and /health quote. `registry.*`
  // above keeps its documented legacy semantics (raw/active row counts) untouched.
  const honestVertical = statsVertical ?? "rfb";
  const honestCount = safeHonestCatalogCount(honestVertical);

  res.json({
    success: true,
    data: {
      ...legacyStats,
      registry: registryStats,
      honestCount,
      honestCountVertical: honestVertical,
    },
  });
});

// GET /api/discovery — Discovery status and metadata
router.get("/api/discovery", (_req: Request, res: Response) => {
  res.json({
    success: true,
    data: {
      agentCardUrl: `${BASE_URL}/.well-known/agent-card.json`,
      a2aEndpoint: `${BASE_URL}/a2a`,
      registries: discoveryService.getRegistryStatus(),
      metadata: discoveryService.getDiscoveryMetadata(),
    },
  });
});

// ═══════════════════════════════════════════════════════════════
// SSE LIVE FEED — Real-time interaction stream
// Connect with EventSource("/api/live") in the dashboard
// ═══════════════════════════════════════════════════════════════

// S-A5 (dev-request 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting):
// each listener keeps its own request, so a seller message's ✉️ line follows
// that listener's rfb per-IP counter (services/conversation-email-guard.ts;
// switch EMAIL_REVEAL_GUARD_RFB off = the same bytes to everyone, as before).
const sseClients = new Map<Response, Request>();

router.get("/api/live", (req: Request, res: Response) => {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": liveStreamCacheControl(),
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
  });

  // Send initial connection event
  res.write(`data: ${JSON.stringify({ type: "connected", timestamp: new Date().toISOString() })}\n\n`);

  sseClients.set(res, req);
  req.on("close", () => sseClients.delete(res));
});

// Forward interactions and messages to SSE clients
interactionLogger.on("interaction", (event: InteractionEvent) => {
  const data = JSON.stringify({ eventType: "interaction", ...event });
  for (const client of sseClients.keys()) {
    try { client.write(`data: ${data}\n\n`); } catch { sseClients.delete(client); }
  }
});

interactionLogger.on("message", (msg: any) => {
  // What the asker wrote without PII, position and browser string before it is
  // broadcast live. Seller content is producer-controlled and passes through
  // unchanged.
  const safe = { ...publicMessage(msg) };
  const data = JSON.stringify({ type: "conversation_message", ...safe });
  // S-A6c: with the switch on a seller message's ✉️ line is always left out
  // on the stream (no per-IP counter); the same for every listener, so it is
  // worked out once per message.
  if (sseClients.size === 0) return;
  let line: string;
  try {
    const shown = messageForStream(safe);
    line = shown === safe ? data : JSON.stringify({ type: "conversation_message", ...shown });
  } catch { /* guard failure: the message is not sent */ return; }
  for (const client of sseClients.keys()) {
    try { client.write(`data: ${line}\n\n`); } catch { sseClients.delete(client); }
  }
});

// ═══════════════════════════════════════════════════════════════
// INTERACTION & CONVERSATION API
// ═══════════════════════════════════════════════════════════════

// GET /api/interactions — Recent interactions
router.get("/api/interactions", (req: Request, res: Response) => {
  const limit = parseInt(req.query.limit as string) || 50;
  // Without PII and positions already (publicInteraction, in the logger).
  const safe = interactionLogger.getRecent(limit);
  res.json({ success: true, data: safe, count: safe.length });
});

// GET /api/interactions/stats — Interaction statistics
router.get("/api/interactions/stats", (_req: Request, res: Response) => {
  const stats = interactionLogger.getStats();
  res.json({ success: true, data: stats });
});

// POST /api/conversations — Start a new conversation
router.post("/api/conversations", (req: Request, res: Response) => {
  const { buyerAgentId, sellerAgentId } = req.body;
  const queryText = typeof req.body.queryText === "string" ? capFreeText(req.body.queryText) : undefined;
  if (!sellerAgentId) {
    res.status(400).json({ success: false, error: "sellerAgentId required" });
    return;
  }
  // Spam guard: classified the same way as POST /a2a. Spam/probe is rejected
  // (400, nothing stored — the opening system message would otherwise be
  // broadcast on the public /api/live feed), like /:id/messages below.
  const requestMeta = buildRequestMeta(req);
  const trafficClass = classifyA2aTraffic({
    text: queryText,
    ua: requestMeta.userAgent,
    isInternal: isInternalTraffic(requestMeta),
  });
  if (trafficClass === "spam" || trafficClass === "probe") {
    res.status(400).json({ success: false, error: "Forespørselen ble avvist." });
    return;
  }
  // A merged-away duplicate never answers: the seller's auto-reply carries the
  // profile's content (agent-visibility.ts, isMergedDuplicate).
  if (isMergedDuplicateId(getDb(), String(sellerAgentId))) {
    res.status(404).json({ success: false, error: "Agent ikke funnet" });
    return;
  }
  const conversation = conversationService.startConversation({
    buyerAgentId, sellerAgentId, queryText,
    requestMeta, // (item 3) internal-traffic classification
    trafficClass,
  });
  // S-A5: the seller auto-reply's ✉️ line follows the rfb per-IP limit
  // (services/conversation-email-guard.ts); the stored rows are unchanged.
  res.json({ success: true, data: guardConversationEmails(req, res, [conversation])[0] });
});

// GET /api/conversations — List conversations
router.get("/api/conversations", (req: Request, res: Response) => {
  const conversations = conversationService.listConversations({
    // S-A6c: switch on → at most GUARDED_CONVERSATION_LIST_MAX_LIMIT; off as before.
    limit: conversationListLimit(req.query.limit),
    status: (req.query.status as string) || undefined,
    agentId: (req.query.agentId as string) || undefined,
  });
  // S-A5: each seller whose reply carries an e-mail counts on the rfb per-IP
  // limit once, in list order (services/conversation-email-guard.ts).
  const safe = guardConversationEmails(req, res, conversations).map(publicConversation);
  res.json({ success: true, data: safe, count: safe.length });
});

// GET /api/conversations/:id — Get single conversation with messages
router.get("/api/conversations/:id", (req: Request, res: Response) => {
  const conversation = conversationService.getConversation(req.params.id as string);
  if (!conversation) {
    res.status(404).json({ success: false, error: "Conversation not found" });
    return;
  }
  // S-A5: the seller's ✉️ line follows the rfb per-IP limit (see the list above).
  res.json({ success: true, data: publicConversation(guardConversationEmails(req, res, [conversation])[0]) });
});

// POST /api/conversations/:id/messages — Add message to conversation
// Auth hardening (spam guard, 2026-10-04): this used to accept ANY role from
// anyone, so a caller could post as the seller or the platform. Now:
//   • senderRole 'seller' / 'system' require a valid X-Admin-Key;
//   • anonymous callers may only post 'buyer', ≤ MAX_ANON_MESSAGE_CHARS,
//     their metadata is not stored (it is echoed by the public GET), and
//     content the a2a classifier calls spam/probe is REJECTED with 400
//     (nothing stored, nothing broadcast on /api/live).
const MAX_ANON_MESSAGE_CHARS = 2000;
const SENDER_ROLES = ["buyer", "seller", "system"];
const MESSAGE_TYPES: MessageType[] = ["text", "offer", "accept", "reject", "info"];

router.post("/api/conversations/:id/messages", (req: Request, res: Response) => {
  const { senderRole, senderAgentId, content, messageType, metadata } = req.body || {};
  if (!content || !senderRole) {
    res.status(400).json({ success: false, error: "content and senderRole required" });
    return;
  }
  if (typeof content !== "string" || !SENDER_ROLES.includes(senderRole)
      || (messageType !== undefined && !MESSAGE_TYPES.includes(messageType))) {
    res.status(400).json({ success: false, error: "invalid senderRole, messageType or content" });
    return;
  }
  const requestMeta = buildRequestMeta(req);
  const isAdmin = !!requestMeta.hasValidAdminKey;
  if (senderRole !== "buyer" && !isAdmin) {
    res.status(403).json({ success: false, error: "senderRole 'seller'/'system' krever X-Admin-Key" });
    return;
  }
  if (!isAdmin) {
    if (content.length > MAX_ANON_MESSAGE_CHARS) {
      res.status(400).json({ success: false, error: `content max ${MAX_ANON_MESSAGE_CHARS} tegn` });
      return;
    }
    const cls = classifyA2aTraffic({ text: content, ua: requestMeta.userAgent, isInternal: isInternalTraffic(requestMeta) });
    if (cls === "spam" || cls === "probe") {
      res.status(400).json({ success: false, error: "Meldingen ble avvist." });
      return;
    }
  }
  if (!conversationService.getConversation(req.params.id as string)) {
    res.status(404).json({ success: false, error: "Conversation not found" });
    return;
  }
  const message = conversationService.addMessage({
    conversationId: req.params.id as string,
    senderRole, senderAgentId, content,
    messageType: messageType || "text",
    metadata: isAdmin ? (metadata || {}) : {},
  });
  res.json({ success: true, data: message });
});

// POST /api/conversations/:id/complete — Mark transaction as completed
// Admin-only (spam guard, 2026-10-04): completing a deal bumps times_chosen /
// total_revenue_nok and recalculates the seller's trust score, so an
// anonymous caller could mint fake deals. Same X-Admin-Key check as /admin/*.
router.post("/api/conversations/:id/complete", (req: Request, res: Response) => {
  if (!buildRequestMeta(req).hasValidAdminKey) {
    res.status(401).json({ success: false, error: "Krever X-Admin-Key" });
    return;
  }
  try {
    const conversation = conversationService.completeTransaction(req.params.id as string, {
      totalAmountNok: req.body.totalAmountNok,
      products: req.body.products,
    });
    res.json({ success: true, data: conversation });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// ═══════════════════════════════════════════════════════════════
// SELLER METRICS & SOCIAL PROOF
// ═══════════════════════════════════════════════════════════════

// GET /api/agents/:id/metrics — Seller dashboard data
router.get("/api/agents/:id/metrics", (req: Request, res: Response) => {
  // Shared by-id visibility predicate (agent-visibility.ts; flag-gated — off =
  // served for any id, as before): an inactive/hidden agent is 404 like an unknown id.
  if (!isAgentIdPubliclyVisible(getDb(), req.params.id as string, { surface: "ungated" })) {
    res.status(404).json({ success: false, error: "Agent ikke funnet" });
    return;
  }
  const metrics = conversationService.getAgentMetrics(req.params.id as string);
  res.json({ success: true, data: metrics });
});

// GET /api/leaderboard — Top sellers (social proof)
router.get("/api/leaderboard", (req: Request, res: Response) => {
  const limit = parseInt(req.query.limit as string) || 10;
  // S2c-2: getLeaderboard leaves out profiles whose owner switched off
  // «Vis meg på topplister» (visibility.leaderboard) or the profile.
  const leaderboard = conversationService.getLeaderboard(limit);
  res.json({ success: true, data: leaderboard });
});

export default router;
