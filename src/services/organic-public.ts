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
import { readableProse } from "./description-quality";

/** The producer's name when it has no valid Debio status, null when it has one. */
function unverifiedName(agentId: string, conn?: any): { name: string } | null {
  try {
    const db = conn ?? getDb();
    const agent = db.prepare("SELECT id, name, debio_verified FROM agents WHERE id = ?").get(agentId) as
      { id: string; name?: string; debio_verified?: unknown } | undefined;
    return debioStatusShown(agent, db) ? null : { name: agent?.name ?? "" };
  } catch {
    return { name: "" };
  }
}

/** Free text about producer `agentId` as a public surface may show it («» when nothing is left). */
export function publicAgentText<T extends string | null | undefined>(agentId: string, text: T, conn?: any): T | string {
  if (!text || !containsOrganicClaim(text)) return text;
  const unverified = unverifiedName(agentId, conn);
  return unverified ? dropOrganicSentences(text, [unverified.name]) : text;
}

/** A product name of producer `agentId` as a public surface may show it. */
export function publicAgentProductName<T extends string | null | undefined>(agentId: string, name: T, conn?: any): T | string {
  if (!name || !containsOrganicClaim(name)) return name;
  const unverified = unverifiedName(agentId, conn);
  return unverified ? publicProductName(name, [unverified.name]) : name;
}

/** Order lines with the public product name (a copy; the stored snapshot is not touched). */
export function withPublicSnapshotNames<T extends { name_snapshot: string | null }>(agentId: string, items: T[], conn?: any): T[] {
  return items.map((i) => ({ ...i, name_snapshot: publicAgentProductName(agentId, i.name_snapshot, conn) }));
}

/**
 * A map keyed by stored catalog names (products.name_norm) also answers to the
 * public name of each, which is what a card built from the public product list
 * looks up. The stored names keep their own entries, and a public name is added
 * only where no catalog row of the producer is stored under it and no earlier
 * alias took it (stored names in order), so «egg» never gets the organic row's
 * id, stock or link while the producer has a row of that name.
 */
export function withPublicNameKeys<V>(agentId: string, map: Map<string, V>, normalize: (name: string) => string, conn?: any): Map<string, V> {
  const claimed = [...map.keys()].filter((k) => containsOrganicClaim(k)).sort();
  if (claimed.length === 0) return map;
  let stored: Set<string>;
  try {
    const rows = (conn ?? getDb()).prepare("SELECT name_norm FROM products WHERE agent_id = ?").all(agentId) as Array<{ name_norm: string }>;
    stored = new Set(rows.map((r) => r.name_norm));
  } catch {
    return map;
  }
  for (const key of claimed) {
    const alias = normalize(publicAgentProductName(agentId, key, conn));
    if (alias !== key && !stored.has(alias) && !map.has(alias)) map.set(alias, map.get(key) as V);
  }
  return map;
}

/**
 * Should an automatic (admin-key) write be refused because the public reads
 * withhold the stored text it would replace? A routine that reads a producer
 * without a Debio status sees the text without its organic sentences, or as
 * empty, and would overwrite the rest of it. A deliberate rewrite goes through
 * POST /admin/agents/content-correction.
 */
export function withheldTextBlocksWrite(conn: any, agentId: string, field: "about" | "description", incoming: unknown): boolean {
  if (typeof incoming !== "string") return false;
  try {
    const row = (field === "about"
      ? conn.prepare("SELECT about AS value FROM agent_knowledge WHERE agent_id = ?")
      : conn.prepare("SELECT description AS value FROM agents WHERE id = ?")).get(agentId) as { value: string | null } | undefined;
    const stored = row?.value?.trim();
    if (!stored || stored === incoming.trim()) return false;
    const read = readableProse(stored) as string;
    return publicAgentText(agentId, read, conn) !== read;
  } catch {
    return false;
  }
}
