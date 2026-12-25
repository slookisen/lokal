import { v4 as uuid } from "uuid";
import { getDb } from "../database/init";
import { interactionLogger } from "./interaction-logger";
import { marketplaceRegistry } from "./marketplace-registry";
import { knowledgeService, parseProductPrice, isProductHeader, isProductNoise, aboutIsOwnerWritten } from "./knowledge-service";
import { slugify } from "../utils/slug";
import { formatAddressLine } from "../utils/address-format";
import { openingHoursText } from "../utils/opening-hours";
import { trustScoreService } from "./trust-score-service";
import { isInternalTraffic, type RequestMeta } from "./internal-traffic";
import { notOwnerHiddenSql, isContactHiddenAgentId, HIDDEN_CONTACT_NOTE_NB } from "./agent-visibility";
import { isDebioVerifiedValue, stripOrganicCategories } from "./organic-claims";
import { textEntries } from "../utils/text-entries";
import { withoutPositionText } from "../utils/public-record";
import {
  COUNTABLE_CONV_SQL,
  countableConvSql,
  classifyA2aTrafficDetailed,
  isPublicQuestion,
  toStoredTrafficClass,
  type A2aTrafficClass,
  type StoredTrafficClass,
} from "./a2a-traffic-classifier";

// ─── Conversation Service ───────────────────────────────────
// This is what makes Lokal an OPERATOR, not just a registry.
//
// Flow:
//   1. Buyer agent searches → gets results
//   2. Buyer picks a seller → conversation created
//   3. System posts initial match message
//   4. Seller responds with offer (price, availability)
//   5. Buyer accepts → transaction recorded
//   6. Both agents build reputation
//
// Every step is logged. The conversation is the unit of value
// — it's how we measure that Lokal creates real connections.

export type ConversationStatus = "open" | "negotiating" | "accepted" | "completed" | "expired" | "cancelled";
export type MessageType = "text" | "offer" | "accept" | "reject" | "info";
export type SenderRole = "buyer" | "seller" | "system";

export type ConversationSource = "a2a" | "mcp" | "web" | "api";

// ─── Internal-traffic classification (rfb-samtaler item 3) ───────────────────
// The rules (admin key, owner cookie, own-only UA markers) and their rationale
// live in internal-traffic.ts since slice I-Z, so analytics-service.ts can use
// them too; re-exported here for the existing importers.
export { buildRequestMeta, isInternalTraffic, type RequestMeta } from "./internal-traffic";

export type TrafficClassBucket = "external" | "probe" | "spam" | "internal";

interface SellerSnapshot {
  name: string | null;
  trustBefore: number | null;
  trustAfter?: number;
  timesContactedBefore: number;
  countableBefore: number;
}

export interface TrafficClassBackfillResult {
  mode: "dry_run" | "apply";
  action: "backfill" | "reset";
  scanned: number;
  reclassified: Record<string, number>;
  by_rule: Record<string, number>;
  counts_before: Record<TrafficClassBucket, number>;
  counts_after: Record<TrafficClassBucket, number>;
  affected_sellers: number;
  top_affected_sellers: Array<{
    seller_agent_id: string;
    name: string | null;
    conversations: number;
    times_contacted_before: number;
    times_contacted_after: number;
    trust_score_before: number | null;
    trust_score_after?: number;
  }>;
  notes: string[];
}

export interface Conversation {
  id: string;
  buyerAgentId?: string;
  buyerAgentName?: string;
  sellerAgentId?: string;   // absent for verticals with no agents-table seller row (see startConversation)
  sellerAgentName?: string;
  status: ConversationStatus;
  queryText?: string;
  taskId?: string;
  source: ConversationSource;
  messages: ConversationMessage[];
  createdAt: string;
  updatedAt: string;
}

export interface ConversationMessage {
  id: string;
  conversationId: string;
  senderRole: SenderRole;
  senderAgentId?: string;
  senderAgentName?: string;
  content: string;
  messageType: MessageType;
  metadata: Record<string, any>;
  createdAt: string;
}

// ─── Integration test 2026-10-17 (I-G): opening hours of the auto-reply ────
/**
 * The «Åpningstider» text of the seller's auto-reply, "" when there is none.
 * I-G: a string reached `.slice(0, 7).map` and threw the whole reply away.
 * I-H: the entries and their text come from utils/opening-hours.ts
 * (openingHoursText), the reading lokal_info (formatOpeningHoursForMcp in
 * routes/mcp.ts) and the producer page use too, so the reply shows the same
 * hours as they do: {day, open, close} renders as before ("Man
 * 10:00–17:00"), the other stored forms and day names ("Lørdag", "Man-fre")
 * are read, text is shown as it is, and anything unusable is skipped. At
 * most 7 entries, as before.
 */
export function openingHoursReplyText(openingHours: unknown): string {
  return openingHoursText(openingHours, 7);
}

/**
 * Økologi S0b: a seller's categories as public A2A text/JSON shows them — an
 * organic category («organic») only with a valid Debio status
 * (organic-claims.ts). Read-side only: agents.categories is unchanged.
 */
function publicCategories(row: { categories?: string | null; debio_verified?: unknown } | undefined): string[] {
  const stored = row?.categories ? JSON.parse(row.categories) : [];
  return isDebioVerifiedValue(row?.debio_verified) ? stored : stripOrganicCategories(textEntries(stored));
}

// ─── Third-person auto-reply (dev-request 2026-11-06-rfb-svar-til-kjoperagenter-tredje-person) ──
// The owner's decision: «Svar til kjøperagenter i tredje person, ikke i
// produsentens navn». The platform's automated reply about a producer must
// never read as if the producer answered: it opens with this marker, speaks
// of the producer in the third person («Ifølge profilen til <Navn> …»), and
// text the owner wrote themselves is quoted unchanged, labelled as fetched
// from the profile. RFB only: generateSellerResponse() runs only for a seller
// row in `agents` (dental and opplevagent start no auto-reply).

/** The marker every automated reply about a producer opens with. */
export const AUTO_REPLY_MARKER = "Automatisk svar fra Rett fra Bonden";

/** The marker line every automated reply about a producer opens with. */
export const AUTO_REPLY_MARKER_LINE = `${AUTO_REPLY_MARKER}.`;

/** Owner-written text, unchanged, labelled as fetched from the profile. */
export function fromProfileQuote(name: string, text: string): string {
  return `Fra profilen til ${name}: "${text}"`;
}

/**
 * A stored auto-reply as the third-person reply reads it. Replies stored
 * before this change were written in the producer's name («Hei fra X! 👋»,
 * «Vi har det du leter etter:», «Kontakt oss:», «Se profilen vår», «Ta gjerne
 * kontakt …»); the public pages show them with those lines in the third
 * person and the marker on top. Display only: the stored row is unchanged.
 * A reply that already carries the marker, or any other text, is returned as
 * given.
 */
export function thirdPersonAutoReply(content: string, sellerName?: string | null): string {
  if (typeof content !== "string" || content.startsWith(AUTO_REPLY_MARKER)) return content;
  const lines = content.split("\n");
  const greeting = /^Hei fra (.+)! \u{1F44B}$/u.exec(lines[0] ?? "");
  if (!greeting) return content;
  const name = (sellerName && sellerName.trim()) || greeting[1]!;
  const productIntro = (line: string | undefined) =>
    line === "Vi har det du leter etter:" || /^Her er det vi tilbyr \(\d+ produkter\):$/.test(line ?? "");
  const out = lines.map((line, i) => {
    // As generateSellerResponse opens: the marker, then the products'
    // third-person intro, or «Ifølge profilen til <Navn>:» without products.
    if (i === 0) return productIntro(lines[1]) ? AUTO_REPLY_MARKER_LINE : `${AUTO_REPLY_MARKER_LINE}\nIfølge profilen til ${name}:`;
    if (line === "Vi har det du leter etter:") return `Ifølge profilen til ${name} har de dette som passer søket:`;
    const all = /^Her er det vi tilbyr \((\d+) produkter\):$/.exec(line);
    if (all) return `Ifølge profilen til ${name} tilbyr de (${all[1]} produkter):`;
    if (line === "Kontakt oss:") return "Kontakt:";
    if (line.startsWith("\u{1F517} Se profilen vår: ")) return `\u{1F517} Se profilen til ${name}: ${line.slice("\u{1F517} Se profilen vår: ".length)}`;
    if (line === "Ta gjerne kontakt for spørsmål eller bestilling!") return `Ta kontakt med ${name} direkte for spørsmål eller bestilling.`;
    return line;
  });
  return out.join("\n");
}

/** How many hidden conversations the public list reads past to find those it shows. */
const PUBLIC_LIST_SLACK = 1000;

class ConversationService {
  // ─── Start a conversation ────────────────────────────────
  // Called when a buyer agent wants to connect with a seller.
  // The seller agent auto-responds with relevant info from its
  // knowledge base — no LLM needed, pure template logic.
  startConversation(opts: {
    buyerAgentId?: string;
    buyerAgentName?: string;
    // sellerAgentId is OPTIONAL: verticals without an `agents`-table row per
    // listing (e.g. experiences, whose providers live in the separate
    // experience_providers table) log conversations with no seller agent.
    // `seller_agent_id` has a live FK to agents(id) (foreign_keys=ON) — NULL
    // is the only safe value when there is no real agents row; a made-up
    // string would throw a FK-constraint error on insert.
    sellerAgentId?: string;
    sellerName?: string;       // display fallback when sellerAgentId is absent (no DB lookup)
    queryText?: string;
    taskId?: string;
    source?: "a2a" | "mcp" | "web" | "api";
    clientIdentity?: string;   // e.g. "ChatGPT", "Claude Desktop", "Cursor"
    requestMeta?: RequestMeta; // classification signals from the live request (UA / admin-key / owner-cookie)
    // a2a-traffic-classifier verdict. Default 'external'. 'internal' lands in
    // is_internal (its one home); 'spam'/'probe' in traffic_class.
    trafficClass?: A2aTrafficClass;
    autoRespond?: boolean;  // default true — seller agent replies automatically
    verticalId?: string;    // default 'rfb' — per-vertical scoping (Phase 4.6b)
  }): Conversation {
    const db = getDb();
    const id = uuid();
    const now = new Date().toISOString();
    const source = opts.source || "api";
    // A structured query's text without its position (utils/public-record.ts): a conversation is open to everyone.
    opts = { ...opts, queryText: withoutPositionText(opts.queryText) };
    const verticalId = opts.verticalId || "rfb";

    // (item 3) Classify at write-time. Conservative: only confident-internal
    // requests are flagged; everything else stays 0 (external, publicly counted).
    const isInternal = isInternalTraffic(opts.requestMeta) || opts.trafficClass === "internal" ? 1 : 0;
    const trafficClass: StoredTrafficClass = toStoredTrafficClass(opts.trafficClass);
    const countable = !isInternal && trafficClass === "external";

    db.prepare(`
      INSERT INTO conversations (id, buyer_agent_id, seller_agent_id, status, query_text, task_id, source, is_internal, traffic_class, vertical_id, created_at, updated_at)
      VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, opts.buyerAgentId || null, opts.sellerAgentId || null, opts.queryText || null, opts.taskId || null, source, isInternal, trafficClass, verticalId, now, now);

    // Get seller info for the system message — only when there IS a seller
    // agent row to look up (see sellerAgentId doc above).
    let sellerName = opts.sellerName || "Ukjent selger";
    let sellerCity = "";
    let sellerCategories = "";
    if (opts.sellerAgentId) {
      const seller = db.prepare("SELECT name, categories, city, debio_verified FROM agents WHERE id = ?").get(opts.sellerAgentId) as any;
      sellerName = seller?.name || sellerName;
      sellerCity = seller?.city || "";
      sellerCategories = publicCategories(seller).join(", ");
    }

    // System message introducing the match
    const clientTag = opts.clientIdentity ? ` via ${opts.clientIdentity}` : "";
    const systemMsg = !opts.sellerAgentId
      ? (opts.queryText ? `Søk: "${opts.queryText}".${clientTag}` : `Ny samtale startet.${clientTag}`)
      : opts.queryText
        ? `Søk: "${opts.queryText}" → Match: ${sellerName} (${sellerCity}). Kategorier: ${sellerCategories}.${clientTag}`
        : `Ny samtale startet med ${sellerName} (${sellerCity}).${clientTag}`;

    this.addMessage({
      conversationId: id,
      senderRole: "system",
      content: systemMsg,
      messageType: "info",
      // Persist the classification-relevant UA (a non-PII client string, same
      // class as the already-stored clientIdentity) on the opening system
      // message so the history backfill can re-apply the SAME rules and so the
      // write-time decision is auditable/reversible.
      metadata: { sellerAgentId: opts.sellerAgentId, queryText: opts.queryText, source, ...(opts.clientIdentity ? { clientIdentity: opts.clientIdentity } : {}), ...(opts.requestMeta?.userAgent ? { ua: opts.requestMeta.userAgent } : {}) },
      verticalId,
    });

    // ─── Seller agent auto-response ──────────────────────────
    // The seller agent "wakes up" and responds with what it knows.
    // This is template-based, using the knowledge we've enriched.
    // No-op without a real seller agent row (nothing to look up a knowledge base for).
    // Never for spam/probe — nobody is there to read it.
    if (opts.autoRespond !== false && opts.sellerAgentId && trafficClass === "external") {
      const autoReply = this.generateSellerResponse(opts.sellerAgentId, opts.queryText);
      if (autoReply) {
        this.addMessage({
          conversationId: id,
          senderRole: "seller",
          senderAgentId: opts.sellerAgentId,
          content: autoReply.text,
          messageType: autoReply.type,
          metadata: autoReply.metadata,
          verticalId,
        });
      }
    }

    // Log the interaction — RFB ONLY. interactionLogger is a single
    // process-wide singleton that feeds RFB's PUBLIC /api/live SSE dashboard
    // and /api/interactions(/stats) endpoints (see routes/a2a.ts) — none of
    // which are vertical-aware. Un-gating this for other verticals would leak
    // opplevagent query text/conversation ids onto RFB's public activity feed
    // and inflate its public counters, which is exactly the regression the
    // vertical-filter work in this file exists to prevent. Spam/probe rows
    // stay off that public feed too, and so do our own (slice I-Z: a /sok
    // search by the verification probes logged its conversation here).
    if (verticalId === "rfb" && countable) {
      interactionLogger.log("message", {
        agentId: opts.buyerAgentId,
        query: opts.queryText,
        matchedAgentIds: opts.sellerAgentId ? [opts.sellerAgentId] : [],
        metadata: { conversationId: id, type: "conversation_started", source },
      });
    }

    // Update seller metrics — only when there IS a seller agent row, and only
    // for countable traffic (same predicate the traffic-class backfill
    // recomputes times_contacted from).
    if (opts.sellerAgentId && countable) {
      this.incrementMetric(opts.sellerAgentId, "times_contacted");
    }

    // Pass verticalId through explicitly: getConversation()'s default filter
    // is 'rfb' (see its doc), which would wrongly hide the row we just wrote
    // for any other vertical.
    return this.getConversation(id, { verticalId })!;
  }

  // ─── Seller agent auto-response generator ─────────────────
  // Uses knowledge data to craft a helpful, natural response.
  // No LLM needed — templates + data = good enough for v1.
  generateSellerResponse(
    sellerAgentId: string,
    queryText?: string
  ): { text: string; type: MessageType; metadata: Record<string, any> } | null {
    const info = knowledgeService.getAgentInfo(sellerAgentId);
    if (!info) return null;

    const { agent, knowledge: k } = info;
    const parts: string[] = [];
    const meta: Record<string, any> = { autoGenerated: true };

    // Marker: the platform answers, not the producer (third person below).
    parts.push(AUTO_REPLY_MARKER_LINE);

    // Match query to relevant products if possible
    const queryLower = (queryText || "").toLowerCase();
    // Defensive: some agents have a non-array `products` field (string or null);
    // "|| []" doesn't protect against that — use Array.isArray.
    const productsList = Array.isArray(k.products) ? k.products : [];
    const allProducts = productsList.filter((p: any) => {
      const name = (p.name || "").trim();
      return name && !isProductNoise(name) && !isProductHeader(name);
    });

    const matchedProducts = queryLower ? allProducts.filter((p: any) => {
      const pName = (p.name || "").toLowerCase();
      // I-G: the category is DB JSON; an object or a number threw here.
      const pCat = typeof p.category === "string" ? p.category.toLowerCase() : "";
      return queryLower.split(/\s+/).some((word: string) =>
        word.length > 2 && (pName.includes(word) || pCat.includes(word))
      );
    }) : [];

    // Show matched products (all of them) or a compact overview of all products
    if (matchedProducts.length > 0) {
      parts.push(`Ifølge profilen til ${agent.name} har de dette som passer søket:`);
      for (const p of matchedProducts.slice(0, 15)) {
        const { cleanName, price } = parseProductPrice(p);
        const priceStr = price ? ` — ${price}` : "";
        const organic = p.organic ? " 🌿" : "";
        parts.push(`• ${cleanName}${priceStr}${organic}`);
      }
      if (matchedProducts.length > 15) {
        parts.push(`  _...og ${matchedProducts.length - 15} flere_`);
      }
      meta.products = matchedProducts;
    } else if (allProducts.length > 0) {
      // Show all products grouped by section headers from the original data
      parts.push(`Ifølge profilen til ${agent.name} tilbyr de (${allProducts.length} produkter):`);
      let currentSection = "";
      let shown = 0;
      for (const p of productsList) {
        const name = (p.name || "").trim();
        if (!name) continue;
        if (isProductNoise(name)) continue;

        // Section header
        if (isProductHeader(name)) {
          const headerText = name.replace(/[\p{Emoji_Presentation}\p{Emoji}\uFE0F]/gu, "").trim();
          if (headerText && headerText !== currentSection) {
            currentSection = headerText;
            parts.push(`\n**${headerText}**`);
          }
          continue;
        }

        const { cleanName, price } = parseProductPrice(p);
        const priceStr = price ? ` — ${price}` : "";
        parts.push(`• ${cleanName}${priceStr}`);
        shown++;
        if (shown >= 30) {
          parts.push(`  _...og ${allProducts.length - shown} flere produkter_`);
          break;
        }
      }
      meta.products = allProducts;
    } else {
      parts.push(`Ifølge profilen til ${agent.name}:`);
    }

    // Text the owner wrote themselves (their own `about`, curated_fields
    // about.by === "owner"): shown unchanged, labelled as fetched from the
    // profile. The public read of getAgentInfo (organic gate, junk guard)
    // decides what that text is; scraped text is not shown here, as before.
    const ownAbout = typeof k.about === "string" ? k.about.trim() : "";
    if (ownAbout && aboutIsOwnerWritten(knowledgeService.getKnowledge(sellerAgentId)?.curatedFields)) {
      parts.push(`\n${fromProfileQuote(agent.name, ownAbout)}`);
    }

    // Specialties
    if (k.specialties?.length) {
      parts.push(`\nSpesialiteter: ${k.specialties.join(", ")}`);
    }

    // Opening hours (an array, or free text — see openingHoursReplyText)
    const hours = openingHoursReplyText(k.openingHours);
    if (hours) {
      parts.push(`\n🕐 Åpningstider: ${hours}`);
    }

    // Contact info — never for a catalog_hidden row (the hidden test
    // fixture): its contact details are a real person's (agent-visibility.ts).
    if (isContactHiddenAgentId(getDb(), sellerAgentId)) {
      parts.push(`\n${HIDDEN_CONTACT_NOTE_NB}`);
    } else {
      const contact: string[] = [];
      if (k.address) contact.push(`📍 ${formatAddressLine(k.address, k.postalCode, agent.city)}`);
      if (k.phone) contact.push(`📞 ${k.phone}`);
      if (k.email) contact.push(`✉️ ${k.email}`);
      if (k.website) contact.push(`🌐 ${k.website}`);
      if (contact.length) {
        parts.push(`\nKontakt:\n${contact.join("\n")}`);
      }
    }

    // Delivery info
    if (k.deliveryOptions?.length) {
      let deliveryLine = `🚚 Levering: ${k.deliveryOptions.join(", ")}`;
      if (k.deliveryRadius) deliveryLine += ` (inntil ${k.deliveryRadius} km)`;
      if (k.minOrderValue) deliveryLine += ` — min. bestilling ${k.minOrderValue} kr`;
      parts.push(deliveryLine);
    }

    // Payment methods
    if (k.paymentMethods?.length) {
      parts.push(`💳 Betaling: ${k.paymentMethods.join(", ")}`);
    }

    // Certifications as trust signal
    if (k.certifications?.length) {
      parts.push(`✅ ${k.certifications.join(", ")}`);
    }

    // Profile link
    const BASE_URL = process.env.BASE_URL || "https://rettfrabonden.com";
    const slug = slugify(agent.name);
    parts.push(`\n🔗 Se profilen til ${agent.name}: ${BASE_URL}/produsent/${slug}`);

    // Closing
    parts.push(`\nTa kontakt med ${agent.name} direkte for spørsmål eller bestilling.`);

    // Determine message type: if we have products with potential pricing, it's an "offer"
    const msgType: MessageType = allProducts.length > 0 ? "offer" : "text";

    return {
      text: parts.join("\n"),
      type: msgType,
      metadata: meta,
    };
  }

  // ─── Add a message to a conversation ─────────────────────
  addMessage(opts: {
    conversationId: string;
    senderRole: SenderRole;
    senderAgentId?: string;
    content: string;
    messageType?: MessageType;
    metadata?: Record<string, any>;
    verticalId?: string;    // default 'rfb' — should match the parent conversation's vertical
  }): ConversationMessage {
    const db = getDb();
    const id = uuid();
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO messages (id, conversation_id, sender_role, sender_agent_id, content, message_type, metadata, vertical_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, opts.conversationId, opts.senderRole,
      opts.senderAgentId || null, opts.content,
      opts.messageType || "text",
      JSON.stringify(opts.metadata || {}), opts.verticalId || "rfb", now
    );

    // Update conversation timestamp + status
    if (opts.messageType === "offer") {
      db.prepare("UPDATE conversations SET status = 'negotiating', updated_at = ? WHERE id = ?").run(now, opts.conversationId);
    } else if (opts.messageType === "accept") {
      db.prepare("UPDATE conversations SET status = 'accepted', updated_at = ? WHERE id = ?").run(now, opts.conversationId);
    } else if (opts.messageType === "reject") {
      db.prepare("UPDATE conversations SET status = 'cancelled', updated_at = ? WHERE id = ?").run(now, opts.conversationId);
    } else {
      db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(now, opts.conversationId);
    }

    // Emit for SSE — RFB ONLY (see the matching gate + rationale in
    // startConversation() above: interactionLogger's SSE feed and
    // /api/interactions endpoints are RFB-public and not vertical-aware).
    const msg = this.getMessage(id)!;
    if ((opts.verticalId || "rfb") === "rfb") {
      interactionLogger.emit("message", msg);
    }

    return msg;
  }

  // ─── Complete a transaction ──────────────────────────────
  completeTransaction(conversationId: string, opts: {
    totalAmountNok?: number;
    products?: string[];
  } = {}): Conversation {
    const db = getDb();
    const now = new Date().toISOString();
    const conv = this.getConversation(conversationId);
    if (!conv) throw new Error("Conversation not found");
    // Transactions are an RFB-only marketplace concept (buyer/seller deal
    // completion) and always have a real seller agent — the optional
    // sellerAgentId on startConversation is for the seller-less vertical
    // conversations (e.g. experiences) that never reach completeTransaction.
    if (!conv.sellerAgentId) throw new Error("completeTransaction: conversation has no seller agent");

    db.prepare("UPDATE conversations SET status = 'completed', updated_at = ? WHERE id = ?").run(now, conversationId);

    // System message
    this.addMessage({
      conversationId,
      senderRole: "system",
      content: opts.totalAmountNok
        ? `Handel fullført! Totalbeløp: ${opts.totalAmountNok} NOK.`
        : "Handel fullført!",
      messageType: "info",
      metadata: { ...opts, type: "transaction_complete" },
    });

    // Update seller metrics
    this.incrementMetric(conv.sellerAgentId, "times_chosen");
    if (opts.totalAmountNok) {
      this.addRevenue(conv.sellerAgentId, opts.totalAmountNok);
    }

    // Log transaction
    interactionLogger.log("transaction", {
      agentId: conv.buyerAgentId,
      matchedAgentIds: [conv.sellerAgentId],
      metadata: {
        conversationId,
        totalAmountNok: opts.totalAmountNok,
        products: opts.products,
      },
    });

    // Recalculate seller trust score based on real performance
    try {
      marketplaceRegistry.recalculateTrustScore(conv.sellerAgentId);
    } catch { /* non-critical */ }

    // Check if this is a repeat buyer
    if (conv.buyerAgentId) {
      const prevDeals = (db.prepare(`
        SELECT COUNT(*) as c FROM conversations
        WHERE buyer_agent_id = ? AND seller_agent_id = ? AND status = 'completed' AND id != ?
      `).get(conv.buyerAgentId, conv.sellerAgentId, conversationId) as any).c;

      if (prevDeals > 0) {
        // Repeat buyer — update metric
        db.prepare(`
          UPDATE agent_metrics SET repeat_buyer_count = repeat_buyer_count + 1, updated_at = ?
          WHERE agent_id = ?
        `).run(now, conv.sellerAgentId);
      }
    }

    return this.getConversation(conversationId)!;
  }

  // ─── Get a conversation with messages ────────────────────
  // vertical-filter (Phase 4.6b-minimum, dev-request 2026-07-10-opplevagent-conversation-logging):
  // defaults to 'rfb' when verticalId is omitted so every pre-existing RFB call
  // site (all rows were 'rfb' before any other vertical logged conversations)
  // is byte-for-byte unchanged. Pass the row's own vertical explicitly when
  // fetching a just-written non-'rfb' conversation (see startConversation).
  getConversation(id: string, opts: { verticalId?: string } = {}): Conversation | null {
    const db = getDb();
    const row = db.prepare(`
      SELECT c.*,
        ba.name as buyer_name,
        sa.name as seller_name
      FROM conversations c
      LEFT JOIN agents ba ON c.buyer_agent_id = ba.id
      LEFT JOIN agents sa ON c.seller_agent_id = sa.id
      WHERE c.id = ?
    `).get(id) as any;

    if (!row) return null;
    if (row.vertical_id !== (opts.verticalId || "rfb")) return null;

    const messages = this.getMessages(id);
    return {
      id: row.id,
      buyerAgentId: row.buyer_agent_id,
      buyerAgentName: row.buyer_name,
      sellerAgentId: row.seller_agent_id,
      sellerAgentName: row.seller_name,
      status: row.status,
      queryText: row.query_text,
      taskId: row.task_id,
      source: row.source || "api",
      messages,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  // ─── List recent conversations ──────────────────────────
  // vertical-filter: same default-'rfb' contract as getConversation() above.
  listConversations(opts: { limit?: number; status?: string; agentId?: string; source?: string; includeInternal?: boolean; verticalId?: string } = {}): Conversation[] {
    const db = getDb();
    let sql = `
      SELECT c.*,
        ba.name as buyer_name,
        sa.name as seller_name
      FROM conversations c
      LEFT JOIN agents ba ON c.buyer_agent_id = ba.id
      LEFT JOIN agents sa ON c.seller_agent_id = sa.id
      WHERE c.vertical_id = ?
    `;
    const params: any[] = [opts.verticalId || "rfb"];

    // (item 3) Public list = external traffic only (not internal, not
    // classified spam/probe). Admin path opts-in to all.
    if (!opts.includeInternal) { sql += ` AND ${countableConvSql("c")}`; }
    if (opts.status) { sql += " AND c.status = ?"; params.push(opts.status); }
    if (opts.source) { sql += " AND c.source = ?"; params.push(opts.source); }
    if (opts.agentId) {
      sql += " AND (c.buyer_agent_id = ? OR c.seller_agent_id = ?)";
      params.push(opts.agentId, opts.agentId);
    }
    sql += " ORDER BY c.updated_at DESC LIMIT ?";
    const limit = opts.limit || 50; // negative: no bound, as SQLite reads it

    let rows: any[];
    if (opts.includeInternal) {
      rows = db.prepare(sql).all(...params, limit) as any[];
    } else {
      // The public list also leaves out an advertisement that was stored as an ordinary question. It must not take the
      // place of one that is shown, so the list is read on past it, but never through the whole table.
      rows = [];
      for (const row of db.prepare(sql).iterate(...params, limit < 0 ? limit : limit + PUBLIC_LIST_SLACK) as Iterable<any>) {
        if (!isPublicQuestion(row.query_text)) continue;
        rows.push(row);
        if (rows.length === limit) break;
      }
    }
    return rows.map(row => ({
      id: row.id,
      buyerAgentId: row.buyer_agent_id,
      buyerAgentName: row.buyer_name,
      sellerAgentId: row.seller_agent_id,
      sellerAgentName: row.seller_name,
      status: row.status,
      queryText: row.query_text,
      taskId: row.task_id,
      source: row.source || "api",
      messages: this.getMessages(row.id),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  // ─── Conversation stats by source ─────────────────────────
  // (item 3) PUBLIC counters exclude internal fleet/verifier traffic by default
  // — a verifier probe run must NOT increment the numbers a visitor sees — and
  // classified spam/probe rows (COUNTABLE_CONV_SQL). Pass
  // { includeInternal: true } for the ADMIN view, which still shows full totals.
  // vertical-filter: same default-'rfb' contract as getConversation() above.
  // allVerticals / since (dev-request 2026-10-13-statistikk-riktig-for-
  // investorer, S3): the admin dashboard counts the chosen window and site;
  // `since` is any date string SQLite's datetime() reads (rows hold both ISO
  // and 'YYYY-MM-DD HH:MM:SS' timestamps, so both sides are normalised).
  getSourceStats(opts: { includeInternal?: boolean; verticalId?: string; allVerticals?: boolean; since?: string } = {}): { source: string; count: number; lastActivity: string }[] {
    const db = getDb();
    let where = opts.allVerticals ? "WHERE 1 = 1" : "WHERE vertical_id = ?";
    const params: any[] = opts.allVerticals ? [] : [opts.verticalId || "rfb"];
    if (opts.since) { where += " AND datetime(created_at) > datetime(?)"; params.push(opts.since); }
    if (!opts.includeInternal) { where += ` AND ${COUNTABLE_CONV_SQL}`; }
    const rows = db.prepare(`
      SELECT COALESCE(source, 'api') as source, COUNT(*) as count,
        MAX(updated_at) as last_activity
      FROM conversations
      ${where}
      GROUP BY COALESCE(source, 'api')
      ORDER BY count DESC
    `).all(...params) as any[];
    return rows.map(r => ({ source: r.source, count: r.count, lastActivity: r.last_activity }));
  }

  // ─── Best-effort history backfill of is_internal (item 3) ────────────────
  // Re-applies the SAME conservative rules used at write-time (isInternalTraffic)
  // to the User-Agent persisted on each conversation's opening system message,
  // and flags the confident-internal ones.
  //   • Idempotent  — only ever SETS is_internal=1 on matching rows; already-
  //                   flagged rows are skipped; never flips a flag back to 0.
  //   • Reversible  — resetInternalFlags() (or a code-revert + column reset)
  //                   restores the prior "counts include everything" behaviour.
  //   • Conservative— rows with no persisted UA (true legacy history created
  //                   before UA capture) match nothing and stay UNFLAGGED. We do
  //                   NOT guess at them; they simply keep counting until a
  //                   knowable signal exists. Returns {scanned, flagged}.
  backfillInternalFlags(): { scanned: number; flagged: number } {
    const db = getDb();
    const rows = db.prepare(`
      SELECT c.id as cid,
        (SELECT m.metadata FROM messages m
           WHERE m.conversation_id = c.id AND m.sender_role = 'system'
           ORDER BY m.created_at ASC LIMIT 1) as meta
      FROM conversations c
      WHERE (c.is_internal IS NULL OR c.is_internal = 0)
    `).all() as any[];
    const upd = db.prepare(`UPDATE conversations SET is_internal = 1 WHERE id = ? AND (is_internal IS NULL OR is_internal = 0)`);
    let flagged = 0;
    const tx = db.transaction((items: any[]) => {
      for (const r of items) {
        let ua: string | undefined;
        try { ua = JSON.parse(r.meta || "{}").ua; } catch { ua = undefined; }
        if (isInternalTraffic({ userAgent: ua })) {
          upd.run(r.cid);
          flagged++;
        }
      }
    });
    tx(rows);
    return { scanned: rows.length, flagged };
  }

  // Reversal for the backfill (rollback aid). Clears every internal flag so the
  // public counters revert to full totals. Returns how many rows were cleared.
  resetInternalFlags(): { cleared: number } {
    const db = getDb();
    const info = db.prepare(`UPDATE conversations SET is_internal = 0 WHERE is_internal = 1`).run();
    return { cleared: info.changes as number };
  }

  // ─── Traffic-class breakdown (admin) ─────────────────────────────────────
  // Every conversation lands in exactly one bucket: is_internal wins, then
  // traffic_class. Default vertical 'rfb' like every other reader here;
  // allVerticals for the backfill, which scans every row.
  getTrafficClassBreakdown(opts: { verticalId?: string; allVerticals?: boolean } = {}): Record<TrafficClassBucket, number> {
    const db = getDb();
    const where = opts.allVerticals ? "" : "WHERE vertical_id = ?";
    const params = opts.allVerticals ? [] : [opts.verticalId || "rfb"];
    const rows = db.prepare(`
      SELECT CASE WHEN COALESCE(is_internal,0)=1 THEN 'internal' ELSE COALESCE(traffic_class,'external') END AS cls,
        COUNT(*) AS n
      FROM conversations ${where}
      GROUP BY cls
    `).all(...params) as Array<{ cls: string; n: number }>;
    const out: Record<TrafficClassBucket, number> = { external: 0, probe: 0, spam: 0, internal: 0 };
    for (const r of rows) if (r.cls in out) out[r.cls as TrafficClassBucket] = r.n;
    return out;
  }

  // ─── traffic_class history backfill (a2a spam guard) ─────────────────────
  // Re-applies a2a-traffic-classifier to every still-'external' row, from the
  // UA persisted on its opening system message + query_text — the same inputs
  // the write-time guard now sees. Same discipline as backfillInternalFlags():
  //   • dry-run unless apply — reports what WOULD change, writes nothing
  //   • never deletes; only ever moves 'external' → 'spam' | 'probe', and
  //     stamps traffic_class_backfilled_at so resetTrafficClassBackfill() can
  //     revert exactly the rows THIS backfill changed (idempotent: a second
  //     run finds nothing left to move)
  //   • internal rows (is_internal=1) are left alone — internal wins
  // On apply it recomputes agent_metrics.times_contacted for every affected
  // seller from its countable conversations, then re-runs the live trust
  // score (trustScoreService.update) for them — the spam had pinned their
  // contact signal at max. times_discovered is deliberately NOT touched: it
  // is historically inflated (every discover() candidate used to be counted)
  // and has no per-row source to recompute from.
  backfillTrafficClass(opts: { apply?: boolean } = {}): TrafficClassBackfillResult {
    const db = getDb();
    const apply = !!opts.apply;
    const countsBefore = this.getTrafficClassBreakdown({ allVerticals: true });
    const rows = db.prepare(`
      SELECT c.id as cid, c.seller_agent_id as seller, c.query_text as q, c.is_internal as internal,
        (SELECT m.metadata FROM messages m
           WHERE m.conversation_id = c.id AND m.sender_role = 'system'
           ORDER BY m.created_at ASC LIMIT 1) as meta
      FROM conversations c
      WHERE COALESCE(c.traffic_class,'external') = 'external'
    `).all() as Array<{ cid: string; seller: string | null; q: string | null; internal: number | null; meta: string | null }>;

    const changes: Array<{ cid: string; seller: string | null; cls: "spam" | "probe" }> = [];
    const byRule: Record<string, number> = {};
    for (const r of rows) {
      let ua: string | undefined;
      try { ua = JSON.parse(r.meta || "{}").ua; } catch { ua = undefined; }
      const verdict = classifyA2aTrafficDetailed({
        text: r.q,
        ua,
        isInternal: r.internal === 1 || isInternalTraffic({ userAgent: ua }),
      });
      if (verdict.cls !== "spam" && verdict.cls !== "probe") continue;
      changes.push({ cid: r.cid, seller: r.seller, cls: verdict.cls });
      byRule[verdict.ruleId || verdict.cls] = (byRule[verdict.ruleId || verdict.cls] || 0) + 1;
    }

    const perSeller = new Map<string, number>();
    for (const c of changes) if (c.seller) perSeller.set(c.seller, (perSeller.get(c.seller) || 0) + 1);
    const sellers = this.snapshotSellers([...perSeller.keys()]);

    if (apply && changes.length > 0) {
      const now = new Date().toISOString();
      const upd = db.prepare(`
        UPDATE conversations SET traffic_class = ?, traffic_class_backfilled_at = ?
        WHERE id = ? AND COALESCE(traffic_class,'external') = 'external'
      `);
      db.transaction(() => {
        for (const c of changes) upd.run(c.cls, now, c.cid);
        this.recountTimesContacted([...perSeller.keys()]);
      })();
      this.refreshTrust(sellers);
    }

    const counted = { spam: 0, probe: 0 };
    for (const c of changes) counted[c.cls]++;
    const countsAfter = apply
      ? this.getTrafficClassBreakdown({ allVerticals: true })
      : { ...countsBefore, external: countsBefore.external - changes.length, spam: countsBefore.spam + counted.spam, probe: countsBefore.probe + counted.probe };

    return {
      mode: apply ? "apply" : "dry_run",
      action: "backfill",
      scanned: rows.length,
      reclassified: counted,
      by_rule: byRule,
      counts_before: countsBefore,
      counts_after: countsAfter,
      affected_sellers: perSeller.size,
      top_affected_sellers: this.topAffected(perSeller, sellers, apply ? undefined : -1),
      notes: [
        "times_discovered is historically inflated (every discover() candidate was counted before the spam guard) and is deliberately left unchanged.",
        ...(apply ? [] : ["dry-run: nothing written. Re-send with {\"apply\":true} to write."]),
      ],
    };
  }

  // Reversal: puts every row THIS backfill moved back to 'external' (rows
  // stamped traffic_class_backfilled_at), then recomputes times_contacted
  // and trust for those sellers. Dry-run unless apply, like the backfill.
  resetTrafficClassBackfill(opts: { apply?: boolean } = {}): TrafficClassBackfillResult {
    const db = getDb();
    const apply = !!opts.apply;
    const countsBefore = this.getTrafficClassBreakdown({ allVerticals: true });
    const rows = db.prepare(`
      SELECT id as cid, seller_agent_id as seller, traffic_class as cls, COALESCE(is_internal,0) as internal
      FROM conversations WHERE traffic_class_backfilled_at IS NOT NULL
    `).all() as Array<{ cid: string; seller: string | null; cls: string; internal: number }>;

    const perSeller = new Map<string, number>();
    for (const r of rows) if (r.seller) perSeller.set(r.seller, (perSeller.get(r.seller) || 0) + 1);
    const sellers = this.snapshotSellers([...perSeller.keys()]);

    if (apply && rows.length > 0) {
      db.transaction(() => {
        db.prepare(`
          UPDATE conversations SET traffic_class = 'external', traffic_class_backfilled_at = NULL
          WHERE traffic_class_backfilled_at IS NOT NULL
        `).run();
        this.recountTimesContacted([...perSeller.keys()]);
      })();
      this.refreshTrust(sellers);
    }

    const countsAfter = { ...countsBefore };
    if (!apply) {
      for (const r of rows) {
        if (r.internal === 1) continue;
        if (r.cls === "spam" || r.cls === "probe") { countsAfter[r.cls]--; countsAfter.external++; }
      }
    }
    return {
      mode: apply ? "apply" : "dry_run",
      action: "reset",
      scanned: rows.length,
      reclassified: { external: rows.length },
      by_rule: {},
      counts_before: countsBefore,
      counts_after: apply ? this.getTrafficClassBreakdown({ allVerticals: true }) : countsAfter,
      affected_sellers: perSeller.size,
      top_affected_sellers: this.topAffected(perSeller, sellers, apply ? undefined : 1),
      notes: [
        "times_contacted is recomputed from countable conversations, so after a reset it equals the live row count (rows pruned by tasks-prune are not resurrected).",
        ...(apply ? [] : ["dry-run: nothing written. Re-send with {\"reset\":true,\"apply\":true} to write."]),
      ],
    };
  }

  // times_contacted := countable conversations for each seller.
  private recountTimesContacted(sellerIds: string[]): void {
    const db = getDb();
    const now = new Date().toISOString();
    const ensure = db.prepare(`INSERT OR IGNORE INTO agent_metrics (agent_id) VALUES (?)`);
    const recount = db.prepare(`
      UPDATE agent_metrics SET times_contacted = (
        SELECT COUNT(*) FROM conversations WHERE seller_agent_id = ? AND ${COUNTABLE_CONV_SQL}
      ), updated_at = ? WHERE agent_id = ?
    `);
    for (const id of sellerIds) {
      ensure.run(id);
      recount.run(id, now, id);
    }
  }

  private snapshotSellers(sellerIds: string[]): Map<string, SellerSnapshot> {
    const db = getDb();
    const get = db.prepare(`
      SELECT a.name, a.trust_score,
        COALESCE(m.times_contacted, 0) AS times_contacted,
        (SELECT COUNT(*) FROM conversations c WHERE c.seller_agent_id = a.id AND ${countableConvSql("c")}) AS countable
      FROM agents a LEFT JOIN agent_metrics m ON m.agent_id = a.id
      WHERE a.id = ?
    `);
    const out = new Map<string, SellerSnapshot>();
    for (const id of sellerIds) {
      const r = get.get(id) as { name: string; trust_score: number | null; times_contacted: number; countable: number } | undefined;
      out.set(id, {
        name: r?.name ?? null,
        trustBefore: r?.trust_score ?? null,
        timesContactedBefore: r?.times_contacted ?? 0,
        countableBefore: r?.countable ?? 0,
      });
    }
    return out;
  }

  private refreshTrust(sellers: Map<string, SellerSnapshot>): void {
    for (const [id, s] of sellers) {
      try { s.trustAfter = trustScoreService.update(id); } catch { /* non-critical — next boot recalculates all */ }
    }
  }

  // Top-10 sellers by reclassified rows. `projectSign` is set on a dry run:
  // the projected times_contacted is today's countable count −1×n (backfill)
  // or +1×n (reset). On apply the real post-write value is read back.
  private topAffected(perSeller: Map<string, number>, sellers: Map<string, SellerSnapshot>, projectSign?: number): TrafficClassBackfillResult["top_affected_sellers"] {
    const db = getDb();
    const readContacted = db.prepare(`SELECT times_contacted FROM agent_metrics WHERE agent_id = ?`);
    return [...perSeller.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([id, n]) => {
        const s = sellers.get(id);
        const after = projectSign === undefined
          ? ((readContacted.get(id) as { times_contacted: number } | undefined)?.times_contacted ?? 0)
          : Math.max(0, (s?.countableBefore ?? 0) + projectSign * n);
        return {
          seller_agent_id: id,
          name: s?.name ?? null,
          conversations: n,
          times_contacted_before: s?.timesContactedBefore ?? 0,
          times_contacted_after: after,
          trust_score_before: s?.trustBefore ?? null,
          ...(s?.trustAfter !== undefined ? { trust_score_after: s.trustAfter } : {}),
        };
      });
  }

  // ─── Get agent metrics (seller dashboard / social proof) ─
  getAgentMetrics(agentId: string): any {
    const db = getDb();
    // Ensure row exists
    db.prepare(`
      INSERT OR IGNORE INTO agent_metrics (agent_id) VALUES (?)
    `).run(agentId);

    const metrics = db.prepare("SELECT * FROM agent_metrics WHERE agent_id = ?").get(agentId) as any;
    const agent = db.prepare("SELECT name, city, categories, debio_verified FROM agents WHERE id = ?").get(agentId) as any;

    return {
      agentId,
      agentName: agent?.name,
      city: agent?.city,
      categories: publicCategories(agent),
      timesDiscovered: metrics.times_discovered,
      timesContacted: metrics.times_contacted,
      timesChosen: metrics.times_chosen,
      totalRevenueNok: metrics.total_revenue_nok,
      repeatBuyerCount: metrics.repeat_buyer_count,
      conversionRate: metrics.times_discovered > 0
        ? ((metrics.times_chosen / metrics.times_discovered) * 100).toFixed(1) + "%"
        : "0%",
      lastInteractionAt: metrics.last_interaction_at,
    };
  }

  // ─── Leaderboard (social proof) ──────────────────────────
  // S2c-2 (dev-request 2026-10-22-rfb-mine-valg-eierbrytere): without the
  // profiles whose owner switched off «Vis meg på topplister»
  // (visibility.leaderboard, or visibility.profile). "" — the query as
  // before — unless OWNER_FEATURES_ENFORCE is on and someone is hidden.
  getLeaderboard(limit = 10): any[] {
    const db = getDb();
    const rows = db.prepare(`
      SELECT m.*, a.name, a.city, a.categories, a.trust_score, a.debio_verified
      FROM agent_metrics m
      JOIN agents a ON m.agent_id = a.id
      WHERE a.is_active = 1${notOwnerHiddenSql("leaderboard", "a")}
      ORDER BY m.times_chosen DESC, m.times_contacted DESC
      LIMIT ?
    `).all(limit) as any[];

    return rows.map(r => ({
      agentId: r.agent_id,
      agentName: r.name,
      city: r.city,
      categories: publicCategories(r),
      trustScore: r.trust_score,
      timesDiscovered: r.times_discovered,
      timesContacted: r.times_contacted,
      timesChosen: r.times_chosen,
      totalRevenueNok: r.total_revenue_nok,
      repeatBuyerCount: r.repeat_buyer_count,
    }));
  }

  // ─── Private helpers ─────────────────────────────────────

  private getMessages(conversationId: string): ConversationMessage[] {
    const db = getDb();
    const rows = db.prepare(`
      SELECT m.*, a.name as sender_name
      FROM messages m
      LEFT JOIN agents a ON m.sender_agent_id = a.id
      WHERE m.conversation_id = ?
      ORDER BY m.created_at ASC
    `).all(conversationId) as any[];

    return rows.map(r => ({
      id: r.id,
      conversationId: r.conversation_id,
      senderRole: r.sender_role,
      senderAgentId: r.sender_agent_id,
      senderAgentName: r.sender_name,
      content: r.content,
      messageType: r.message_type,
      metadata: r.metadata ? JSON.parse(r.metadata) : {},
      createdAt: r.created_at,
    }));
  }

  private getMessage(id: string): ConversationMessage | null {
    const db = getDb();
    const r = db.prepare(`
      SELECT m.*, a.name as sender_name
      FROM messages m
      LEFT JOIN agents a ON m.sender_agent_id = a.id
      WHERE m.id = ?
    `).get(id) as any;

    if (!r) return null;
    return {
      id: r.id,
      conversationId: r.conversation_id,
      senderRole: r.sender_role,
      senderAgentId: r.sender_agent_id,
      senderAgentName: r.sender_name,
      content: r.content,
      messageType: r.message_type,
      metadata: r.metadata ? JSON.parse(r.metadata) : {},
      createdAt: r.created_at,
    };
  }

  private incrementMetric(agentId: string, field: string): void {
    const db = getDb();
    const now = new Date().toISOString();
    try {
      db.prepare(`INSERT OR IGNORE INTO agent_metrics (agent_id) VALUES (?)`).run(agentId);
      db.prepare(`UPDATE agent_metrics SET ${field} = ${field} + 1, last_interaction_at = ?, updated_at = ? WHERE agent_id = ?`)
        .run(now, now, agentId);
    } catch { /* non-critical */ }
  }

  private addRevenue(agentId: string, amount: number): void {
    const db = getDb();
    const now = new Date().toISOString();
    try {
      db.prepare(`INSERT OR IGNORE INTO agent_metrics (agent_id) VALUES (?)`).run(agentId);
      db.prepare(`UPDATE agent_metrics SET total_revenue_nok = total_revenue_nok + ?, updated_at = ? WHERE agent_id = ?`)
        .run(amount, now, agentId);
    } catch { /* non-critical */ }
  }
}

// Singleton
export const conversationService = new ConversationService();
