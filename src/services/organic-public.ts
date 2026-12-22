// ─── Organic claims on public reads: the per-producer check ─────────────────
// Daniel 2026-12-22: no producer is shown with «økologisk» that is not
// verified. organic-claims.ts holds the word list and the pure text rules;
// this module applies them by agent id, for surfaces that hold a text and an
// id. Read-side only: nothing here writes, and stored text is never changed.
//
// «Verified» is debioStatusShown (debio-approval.ts), the signal behind the
// badge. A text without an organic word costs no database read. No row or a
// failed read counts as not verified.

import { getDb } from "../database/init";
import { debioStatusShown } from "./debio-approval";
import { containsOrganicClaim, dropOrganicSentences, publicProductName } from "./organic-claims";

/** The producer's name when it has no valid Debio status, null when it has one. */
function unverifiedName(agentId: string): { name: string } | null {
  try {
    const db = getDb();
    const agent = db.prepare("SELECT id, name, debio_verified FROM agents WHERE id = ?").get(agentId) as
      { id: string; name?: string; debio_verified?: unknown } | undefined;
    return debioStatusShown(agent, db) ? null : { name: agent?.name ?? "" };
  } catch {
    return { name: "" };
  }
}

/** Free text about producer `agentId` as a public surface may show it («» when nothing is left). */
export function publicAgentText<T extends string | null | undefined>(agentId: string, text: T): T | string {
  if (!text || !containsOrganicClaim(text)) return text;
  const unverified = unverifiedName(agentId);
  return unverified ? dropOrganicSentences(text, [unverified.name]) : text;
}

/** A product name of producer `agentId` as a public surface may show it. */
export function publicAgentProductName<T extends string | null | undefined>(agentId: string, name: T): T | string {
  if (!name || !containsOrganicClaim(name)) return name;
  const unverified = unverifiedName(agentId);
  return unverified ? publicProductName(name, [unverified.name]) : name;
}
