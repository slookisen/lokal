/**
 * Upper bounds on MCP tool input (GHSA-46jr-4wx8-v453: one oversized request
 * could exhaust memory during validation). The SDK leaves
 * `maxToolInputElements` off by default, so every McpServer sets it explicitly.
 *
 * Largest legitimate use today: lokal_find_offers with a shopping list of a
 * dozen items; lokal_discover with at most ~11 categories. The element budget
 * counts array items AND object keys across the whole argument tree.
 *
 * The list caps (MCP_MAX_FILTER_LIST, MCP_MAX_SHOPPING_ITEMS) are checked in
 * the lokal_discover / lokal_find_offers handlers, not with `.max()` in their
 * inputSchema: `.max()` adds maxItems to tools/list, and the Rett fra Bonden
 * MCP contract is frozen while OpenAI reviews the ChatGPT app
 * (tests/fixtures/rfb-mcp-contract-freeze.json).
 */

/** Per tools/call: array items + object keys. Real calls use < 40. */
export const MCP_MAX_TOOL_INPUT_ELEMENTS = 200;

/** `categories` / `tags` in lokal_discover (only ~11 categories / 5 tags exist). */
export const MCP_MAX_FILTER_LIST = 20;

/** `items` in lokal_find_offers (a shopping list; real lists are < 20). */
export const MCP_MAX_SHOPPING_ITEMS = 50;

/**
 * The isError result of a tool call whose list input `field` has more than
 * `max` entries (NO / EN). The handler returns it before it reads the list.
 */
export function mcpListTooLongResult(field: string, max: number, sent: number) {
  return {
    content: [{
      type: "text" as const,
      text: `\`${field}\` kan ha høyst ${max} verdier, men fikk ${sent}. / \`${field}\` takes at most ${max} values, but got ${sent}.`,
    }],
    isError: true as const,
  };
}

// ─── `added_since` in lokal_discover (dev-request ───────────────────────────
// 2026-12-05-chatgpt-verktoy-gjentatte-kall-og-nytt-siden-filter, S2) ────────

/** Longest accepted `added_since` text ("2026-12-05T10:15:30.123+01:00" is 29). */
export const MCP_ADDED_SINCE_MAX_CHARS = 40;
/** Earliest / latest accepted `added_since` instant (no producer is older; a date this far ahead is a typo). */
export const MCP_ADDED_SINCE_MIN = "2000-01-01T00:00:00Z";
export const MCP_ADDED_SINCE_MAX = "2100-01-01T00:00:00Z";

/** ISO date, or ISO date-time with optional seconds/fraction and an optional `Z` / `±HH:MM` offset (UTC when none). */
const ADDED_SINCE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?)?$/i;

/**
 * Parse `added_since` to epoch milliseconds. A bare date is that day's 00:00
 * UTC; a date-time without an offset is read as UTC. null for anything else:
 * a malformed text, a calendar date that does not exist (2026-02-30), an
 * out-of-range time or offset, or an instant outside
 * [MCP_ADDED_SINCE_MIN, MCP_ADDED_SINCE_MAX). Pure.
 */
export function parseMcpAddedSince(raw: string): number | null {
  if (typeof raw !== "string" || raw.length > MCP_ADDED_SINCE_MAX_CHARS) return null;
  const m = ADDED_SINCE_RE.exec(raw.trim());
  if (!m) return null;
  const [, y, mo, d, hh = "00", mi = "00", ss = "00", tz] = m;
  const year = Number(y), month = Number(mo), day = Number(d);
  const hour = Number(hh), minute = Number(mi), second = Number(ss);
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null;
  const dayStart = Date.UTC(year, month - 1, day);
  if (new Date(dayStart).getUTCDate() !== day) return null; // 2026-02-30 rolls over
  let offsetMin = 0;
  if (tz && tz.toUpperCase() !== "Z") {
    const oh = Number(tz.slice(1, 3)), om = Number(tz.slice(4, 6));
    if (oh > 14 || om > 59) return null;
    offsetMin = (tz[0] === "-" ? -1 : 1) * (oh * 60 + om);
  }
  const frac = /\.(\d{1,9})/.exec(raw);
  const ms = frac ? Math.floor(Number(`0.${frac[1]}`) * 1000) : 0;
  const t = Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMin * 60_000;
  if (t < Date.parse(MCP_ADDED_SINCE_MIN) || t >= Date.parse(MCP_ADDED_SINCE_MAX)) return null;
  return t;
}

/** The isError result of a tool call whose `added_since` parseMcpAddedSince() rejects (NO / EN). */
export function mcpInvalidAddedSinceResult(field = "added_since") {
  return {
    content: [{
      type: "text" as const,
      text: `\`${field}\` må være en ISO-dato (ÅÅÅÅ-MM-DD) eller ISO-tidspunkt mellom 2000 og 2100. / \`${field}\` must be an ISO date (YYYY-MM-DD) or ISO date-time between 2000 and 2100.`,
    }],
    isError: true as const,
  };
}
