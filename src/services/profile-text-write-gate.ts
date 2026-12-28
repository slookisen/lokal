// ─── The text rules of the profile write routes, in one place ───────────────
// dev-request 2026-12-28-cs-endringsforesporsel-lagrer-serverens-feiltekst
// (slookisen/A2A). PUT /api/marketplace/agents/:id/knowledge and PUT
// /agents/:id/description refuse a text for a handful of reasons (page code,
// an internal note, an organic claim without a Debio status, a stored text the
// public reads withhold). A customer-service change request writes through the
// same routes, but its dry run did not know the rules: it said yes and the
// write then answered 400. The routes and the dry run now call this module, so
// they cannot disagree.
//
// Nothing here writes or logs. A refusal carries the exact status and JSON
// body the route answers with. `admin` = the X-Admin-Key lane; the organic
// rules apply there only (the owner's own lanes: claim token / API key).

import { getDb } from "../database/init";
import {
  gateOrganicFieldsForWrite, hasInternalNote, hasValidDebioStatus, looksLikeCodeArtifact, looksLikeThemeSpam,
  organicClaimGateEnabled, REFUSED_ORGANIC_CLAIM_UNVERIFIED, storableProse, type OrganicFieldsGate,
} from "./description-quality";
import { readDebioVerified } from "./debio-approval";
import { withheldTextBlocksWrite } from "./organic-public";
import { productsWriteError } from "./knowledge-service";
import { adminCorrectedAboutBlocks, ADMIN_CORRECTED } from "./admin-corrected-about";

export interface WriteRefusal {
  /** The body field the refusal is about. */
  field: string;
  status: number;
  body: Record<string, unknown>;
}

// ─── Økologi S3b: organic-claim write gate for the ADMIN lanes ──────────────
// A2A dev-request 2026-10-28-rfb-okologisk-merking-debio-register-og-
// tekstrevisjon, S3 punkt 1 (automatic doors). RFB_ORGANIC_CLAIM_GATE on and
// the producer has no valid Debio status (agents.debio_verified, the S0
// rule): the gate result for this body, else null (flag off, verified
// producer → the caller writes the body exactly as before). Only ever called
// for the X-Admin-Key lane of a route: the owner's own lanes (claim token /
// agent API key) are a later slice (S3c) and are not gated here.
// `agentId` null = a net-new agent (registration), which never has a status.
export function adminOrganicGate(agentId: string | null, body: Record<string, unknown>): OrganicFieldsGate | null {
  if (!organicClaimGateEnabled()) return null;
  if (agentId !== null && hasValidDebioStatus(readDebioVerified(getDb(), agentId))) return null;
  return gateOrganicFieldsForWrite(body);
}

/** The 400 body of a refused free-text write (route's own {success, error} shape + outcome code). */
export function organicRefusalBody(field: string, agentId: string | null): Record<string, unknown> {
  return {
    success: false,
    error: `${field} contains an organic claim for a producer without Debio status — rejected`,
    outcome: REFUSED_ORGANIC_CLAIM_UNVERIFIED,
    field,
    ...(agentId ? { agent_id: agentId } : {}),
  };
}

export const WITHHELD_ORGANIC_TEXT = "stored_organic_text_withheld";

/** The 409 body of a write that would replace text the public reads withhold. */
export function withheldRefusalBody(field: string, agentId: string): Record<string, unknown> {
  return {
    success: false,
    error: `the stored ${field} has an organic sentence that public reads leave out — not replaced from here; use POST /admin/agents/content-correction`,
    outcome: WITHHELD_ORGANIC_TEXT,
    field,
    agent_id: agentId,
  };
}

const refuse = (field: string, error: string, extra: Record<string, unknown> = {}): WriteRefusal => ({
  field,
  status: 400,
  body: { success: false, error, ...extra },
});

/** Page code or an internal note in `text` (already in its stored form). */
function junkRefusal(field: "about" | "description", text: string): WriteRefusal | null {
  if (looksLikeCodeArtifact(text)) return refuse(field, `${field} contains code/script artifacts — rejected`);
  if (hasInternalNote(text)) return refuse(field, `${field} contains an internal pipeline note — rejected`);
  return null;
}

export type KnowledgeWriteGate =
  | { refusal: WriteRefusal }
  /** `body`: what to write — `about` as it is stored (HTML codes decoded), organic list entries in `stripped` removed. */
  | { refusal: null; body: Record<string, unknown>; stripped: readonly string[] };

/** The content rules of PUT /agents/:id/knowledge. Never mutates `given`. */
export function gateKnowledgeWrite(agentId: string, given: Record<string, unknown>, opts: { admin: boolean }): KnowledgeWriteGate {
  let body = given;
  if (typeof given.about === "string") {
    // upsertKnowledge() stores about with its HTML codes decoded: every check
    // from here on, the organic one included, judges that text.
    const about = storableProse(given.about);
    body = { ...given, about };
    const junk = junkRefusal("about", about);
    if (junk) return { refusal: junk };
  }
  // Integration test 2026-10-17 (I-G): products the write path cannot store
  // (text, a null product, a product whose name is not text) used to throw a
  // TypeError in normalizeProducts, answered as 400 with the raw JavaScript
  // text. Refused here with the field's path; upsertKnowledge applies the
  // same check.
  const productsError = productsWriteError(body.products);
  if (productsError) return { refusal: refuse(productsError.field, productsError.message, { field: productsError.field }) };
  // Økologi S3b: free text (about, a product note) with an organic claim is
  // refused; specialties, certifications and product names lose their organic
  // entries.
  const og = opts.admin ? adminOrganicGate(agentId, body) : null;
  if (og && og.refused.length > 0) {
    const field = og.refused[0].field;
    return { refusal: { field, status: 400, body: organicRefusalBody(field, agentId) } };
  }
  if (og && og.stripped.length > 0) return { refusal: null, body: og.data, stripped: og.stripped };
  return { refusal: null, body, stripped: [] };
}

/**
 * Why PUT /agents/:id/knowledge (admin lane) leaves an `about` out of an
 * otherwise accepted write and answers 200 with about_rejected_reason; null =
 * it is written. The way in for such a text is content-correction
 * (correctionText below).
 *   - admin_corrected: a person corrected the stored about (dev-request
 *     2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn, slice 2).
 *   - stored_organic_text_withheld: the routine reads this about without its
 *     organic sentences (or as empty), so it does not replace it from here.
 */
export function adminAboutRejectedReason(agentId: string, about: unknown): string | null {
  if (about === undefined || about === null) return null;
  if (adminCorrectedAboutBlocks(getDb(), agentId, about)) return ADMIN_CORRECTED;
  if (withheldTextBlocksWrite(getDb(), agentId, "about", about)) return WITHHELD_ORGANIC_TEXT;
  return null;
}

export type DescriptionWriteGate = { refusal: WriteRefusal } | { refusal: null; updates: { name?: string; description?: string } };

/** The rules of PUT /agents/:id/description for its two fields; `updates` = the values to write. */
export function gateDescriptionWrite(agentId: string, body: Record<string, unknown>, opts: { admin: boolean }): DescriptionWriteGate {
  const updates: { name?: string; description?: string } = {};
  if (typeof body.name === "string") {
    const trimmed = body.name.trim();
    if (trimmed.length < 1 || trimmed.length > 200) return { refusal: refuse("name", "name må være 1-200 tegn etter trim.") };
    updates.name = trimmed;
  } else if (body.name !== undefined) {
    return { refusal: refuse("name", "name må være string.") };
  }

  if (typeof body.description === "string") {
    // storableProse: the text updateAgent() stores is the one judged here.
    const trimmed = storableProse(body.description.trim());
    if (trimmed.length < 1 || trimmed.length > 500) return { refusal: refuse("description", "description må være 1-500 tegn etter trim.") };
    // dev-request 2026-08-24-produsentbeskrivelser-skrapt-js-opprydding: a
    // producer pasting scraped page text into their own profile (claim token)
    // is as real a path as the admin one, so this holds for every lane.
    const junk = junkRefusal("description", trimmed);
    if (junk) return { refusal: junk };
    if (opts.admin) {
      const og = adminOrganicGate(agentId, { description: trimmed });
      if (og && og.refused.length > 0) {
        return { refusal: { field: "description", status: 400, body: organicRefusalBody("description", agentId) } };
      }
      if (withheldTextBlocksWrite(getDb(), agentId, "description", trimmed)) {
        return { refusal: { field: "description", status: 409, body: withheldRefusalBody("description", agentId) } };
      }
    }
    updates.description = trimmed;
  } else if (body.description !== undefined) {
    return { refusal: refuse("description", "description må være string.") };
  }
  return { refusal: null, updates };
}

// ─── POST /admin/agents/content-correction: the text itself ─────────────────

export const CONTENT_CORRECTION_MAX_TEXT = 8000;

export interface CorrectionRefusal {
  outcome: "invalid_item" | "refused_junk_text";
  detail: string;
}

/** The same content gates as every other description/about door, plus gambling spam. */
export function correctionJunk(text: string): CorrectionRefusal | null {
  if (looksLikeCodeArtifact(text)) return { outcome: "refused_junk_text", detail: "text looks like a code artifact" };
  if (hasInternalNote(text)) return { outcome: "refused_junk_text", detail: "text contains an internal pipeline note" };
  // dev-request 2026-09-16-kaprede-produsentdomener-kasino-spam-i-beskrivelser.
  if (looksLikeThemeSpam(text)) return { outcome: "refused_junk_text", detail: "text looks like gambling/theme spam (hijacked domain)" };
  return null;
}

/** A description / about item: the text as it is stored, or why it is refused (the organic gate comes after). */
export function correctionText(raw: unknown): { ok: true; text: string } | ({ ok: false } & CorrectionRefusal) {
  // HTML codes are decoded first: the gates judge the text that is stored
  // («&#248;kologisk» is «økologisk»).
  const text = typeof raw === "string" ? storableProse(raw.trim()) : "";
  if (!text) return { ok: false, outcome: "invalid_item", detail: "text required (non-empty)" };
  if (text.length > CONTENT_CORRECTION_MAX_TEXT) {
    return { ok: false, outcome: "invalid_item", detail: `text exceeds ${CONTENT_CORRECTION_MAX_TEXT} chars` };
  }
  // A correction is never the way junk gets back in.
  const junk = correctionJunk(text);
  return junk ? { ok: false, ...junk } : { ok: true, text };
}

// ─── The dry run of a customer-service change request ───────────────────────

/** The server's text for a refused change: the field, its reason and, when it has one, its outcome code. */
export interface ChangeTextRefusal {
  field: string;
  reason: string;
  outcome?: string;
}

/**
 * Would the admin-key writes of these bodies be refused for what the texts
 * say? The routes' own rules, in the order the job calls the routes. An about
 * the knowledge route leaves to content-correction is judged by that route's
 * rules instead, so one that goes through there is not refused here.
 */
export function changeTextRefusal(agentId: string, description: Record<string, unknown>, knowledge: Record<string, unknown>): ChangeTextRefusal | null {
  const asRefusal = (r: WriteRefusal): ChangeTextRefusal => ({
    field: r.field,
    reason: String(r.body.error),
    ...(typeof r.body.outcome === "string" ? { outcome: r.body.outcome } : {}),
  });
  const d = gateDescriptionWrite(agentId, description, { admin: true });
  if (d.refusal) return asRefusal(d.refusal);
  const k = gateKnowledgeWrite(agentId, knowledge, { admin: true });
  if (k.refusal) return asRefusal(k.refusal);
  if (adminAboutRejectedReason(agentId, k.body.about)) {
    const c = correctionText(knowledge.about);
    if (!c.ok) return { field: "about", reason: c.detail, outcome: c.outcome };
  }
  return null;
}
