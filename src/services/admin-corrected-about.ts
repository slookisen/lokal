// ─── Admin-corrected about guard ─────────────────────────────────────────────
// dev-request 2026-12-04-rfb-om-oss-tekst-uten-privatpersoners-navn, slice 2
// (spec point 3). Incident 2026-12-11: the enrichment routine's admin-key
// PUT /api/marketplace/agents/:id/knowledge put a different text over an
// «Om oss» text a person had just corrected.
//
// POST /admin/agents/content-correction (field "about") writes
// agent_knowledge.about with one audit row: field_name 'about', changed_by
// 'admin', notes starting with "content-correction-", new_value = the text
// written to the column. Same rule as the address guard
// (services/admin-corrected-address.ts, which holds the shared check):
// protected while the LATEST real about change in the audit log is such a
// correction AND its new_value is still the column's value. A newer
// content-correction takes over and protects its own value; an owner write
// (owner-portal audit row, or an owner write that changes the column without
// an audit row) lifts the guard. Fails open.
//
// Automatic/admin write paths call adminCorrectedAboutBlocks() and report
// ADMIN_CORRECTED ("admin_corrected"). Owner lanes (claim token / API key →
// ownerUpdate, the owner portal) never call it — the owner always wins.

import { adminCorrectedFieldBlocks, isAdminCorrectedField } from "./admin-corrected-address";

export { ADMIN_CORRECTED, CONTENT_CORRECTION_NOTES_PREFIX } from "./admin-corrected-address";

type DbLike = Parameters<typeof isAdminCorrectedField>[0];

/** True when the agent's about text is an admin content-correction still in the column. */
export function isAdminCorrectedAbout(db: DbLike, agentId: string): boolean {
  return isAdminCorrectedField(db, agentId, "about");
}

/**
 * Should an automatic (non-owner) write of `incoming` to agent_knowledge.about
 * be refused? True only when the about is admin-corrected and `incoming` is a
 * different value (compared trimmed). `undefined` and the same value never are.
 */
export function adminCorrectedAboutBlocks(db: DbLike, agentId: string, incoming: unknown): boolean {
  return adminCorrectedFieldBlocks(db, agentId, "about", incoming);
}
