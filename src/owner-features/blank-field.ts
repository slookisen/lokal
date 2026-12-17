// ─── Is a profile field empty? ──────────────────────────────────────────────
// agent_knowledge.opening_hours and .products hold more than one form: a JSON
// list (enrichment, a CS change request), a JSON string (the owner portal's
// «Åpningstider» since T0d, see routes/owner-portal.ts ownerProfileStoredText)
// and, in older rows, the raw text. The owner portal's tip and the monthly
// report's suggestion both ask «has the owner filled this in?», and they must
// give the same answer, so both use this one function.

/** true for nothing, "", "[]", "{}", "null", an empty list or an empty object. Free text and a JSON string with text are filled. */
export function ownerProfileFieldBlank(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v as object).length === 0;
  const t = String(v).trim();
  if (t === "" || t === "[]" || t === "{}" || t === "null") return true;
  try {
    const p = JSON.parse(t);
    if (Array.isArray(p)) return p.length === 0;
    if (p && typeof p === "object") return Object.keys(p).length === 0;
    if (typeof p === "string") return p.trim() === "";
  } catch { /* free text: not blank */ }
  return false;
}
