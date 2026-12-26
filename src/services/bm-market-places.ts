// ─── Bondens marked: which of our venues is which place ─────────────────────
//
// dev-request 2026-12-25-rfb-markedsdager-fra-nye-bondens-marked, slice 1.
//
// bondensmarked.no has one page per market place, /markedsplasser/<slug>. That
// slug is the identity of a place; a name can be spelled in many ways. This
// module reads the list of places, finds which of our venues is which place
// (stored as bm_place_slug in agents.bm_venue_meta), points rejected duplicates
// at the venue that was kept, and corrects the one known wrong address.
//
// planBmPlaces() is pure: rows and places in, plan out. applyBmPlacePlan()
// writes a plan; the caller owns the transaction. A wrong link sends market
// days to the wrong place, so every doubt ends as "no link" and is reported.

import { randomUUID } from "crypto";
import type { getDb } from "../database/init";
import { normaliseBmLocation, normaliseForMatch } from "./name-matcher";
import { haversineDistanceKm } from "./geo-distance";
import { resolveKommuneFromPostnummer } from "./norway-postnummer";
import { sameKommuneName } from "./fylke-2024-migration";
import { customerRuleSql } from "./customer-rule";
import { isAdminCorrectedField } from "./admin-corrected-address";
import { ownerLockReason } from "../routes/admin-agents-location-coherence-fix";
import { geocodeInvalidationFor } from "../routes/admin-knowledge";

type Db = ReturnType<typeof getDb>;

export const PLACE_LISTING_URL = "https://bondensmarked.no/markedsplasser";
const PLACE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,120}$/;
const PLACE_URL_RE = /^https?:\/\/(?:www\.)?bondensmarked\.no\/markedsplasser\/([^/?#]+)\/?$/i;
/** The source's own test rows. They have real Oslo and Bergen coordinates. */
const TEST_PLACE_RE = /^(test-mp|golden)-/;
const POINT_RADIUS_KM = 0.3;

export type FetchPage = (url: string) => Promise<string>;

export type BmPlaceRef = { slug: string; name: string };

export type BmPlaceDetail = BmPlaceRef & {
  street: string | null;
  postal_code: string | null;
  city: string | null;
  lat: number | null;
  lng: number | null;
  /** The «N kommende markeder» count, null when the page does not show one. */
  upcoming: number | null;
};

export type BmVenueRow = {
  id: string;
  name: string;
  city: string | null;
  is_active: number;
  agent_review_status: string | null;
  bm_venue_meta: string | null;
  merged_into: string | null;
  lat: number | null;
  lng: number | null;
  geo_precision: string | null;
  geocode_source: string | null;
  address: string | null;
  postal_code: string | null;
  curated_fields: string | null;
  field_provenance: string | null;
  owned: number;
  /** Fields a person corrected or emptied by hand (admin-corrected-address.ts). */
  admin_corrected: string[];
};

export type BmLinkRule = "slug" | "name_postcode" | "name_unique" | "point";
export type BmPlaceLink = {
  agent_id: string;
  agent_name: string;
  place_slug: string;
  place_name: string;
  rule: BmLinkRule;
  /** true when the slug is not stored on the row yet. */
  is_new: boolean;
};
export type BmDuplicate = { agent_id: string; agent_name: string; duplicate_of: string; kept_name: string; place_slug: string };
export type BmAddressChange = {
  agent_id: string;
  agent_name: string;
  field: "address" | "postal_code" | "city";
  old_value: string | null;
  new_value: string | null;
  reason: "fill_empty" | "replace_known_wrong" | "clear_known_wrong";
};
export type BmUnresolved = { agent_id: string; agent_name: string; reason: string; candidates: string[] };

export type BmPlacePlan = {
  links: BmPlaceLink[];
  duplicates: BmDuplicate[];
  address_changes: BmAddressChange[];
  unresolved: BmUnresolved[];
  /** Rows with an owner or a locked field. Matched for routing, never written. */
  untouched: Array<{ agent_id: string; agent_name: string; reason: string }>;
};

// ─── Reading bondensmarked.no ───────────────────────────────────────────────

export function extractJsonLdBlocks(html: string): string[] {
  const blocks: string[] = [];
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    blocks.push(m[1].trim());
  }
  return blocks;
}

function jsonLdNodes(html: string): any[] {
  const out: any[] = [];
  for (const raw of extractJsonLdBlocks(html)) {
    try {
      const parsed = JSON.parse(raw);
      out.push(...(Array.isArray(parsed) ? parsed : [parsed]));
    } catch {
      // One broken block must not hide the others.
    }
  }
  return out;
}

function cleanText(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v
    .replace(/<[^>]*>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&#x27;|&apos;/gi, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  return t || null;
}

/** The slug in a /markedsplasser/<slug> address, or null. */
export function placeSlugFromUrl(url: unknown): string | null {
  const m = typeof url === "string" ? PLACE_URL_RE.exec(url.trim()) : null;
  return m && PLACE_SLUG_RE.test(m[1]) ? m[1] : null;
}

/** Throws when the page is not a complete list: a partial list must not decide anything. */
export function parsePlaceListing(html: string): BmPlaceRef[] {
  for (const node of jsonLdNodes(html)) {
    const list = [node, node?.mainEntity].find((n) => n && Array.isArray(n.itemListElement) && n.numberOfItems !== undefined);
    if (!list) continue;
    const expected = Number(list.numberOfItems);
    const bySlug = new Map<string, BmPlaceRef>();
    for (const item of list.itemListElement) {
      const slug = placeSlugFromUrl(item?.url ?? item?.item?.url);
      const name = cleanText(item?.name ?? item?.item?.name);
      if (slug && name && !bySlug.has(slug)) bySlug.set(slug, { slug, name });
    }
    if (!Number.isInteger(expected) || expected < 1) throw new Error("place listing has no usable numberOfItems");
    if (bySlug.size < expected * 0.95) throw new Error(`place listing gave ${bySlug.size} of ${expected} places`);
    return [...bySlug.values()];
  }
  throw new Error("place listing has no ItemList JSON-LD");
}

/** Null when the page has no Place block for this slug. */
export function parsePlacePage(ref: BmPlaceRef, html: string): BmPlaceDetail | null {
  const node = jsonLdNodes(html).find((n) => n?.["@type"] === "Place" && placeSlugFromUrl(n.url) === ref.slug);
  if (!node) return null;
  const addr = node.address && typeof node.address === "object" ? node.address : {};
  const postal = cleanText(addr.postalCode);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const visible = html.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
  const count = />\s*(\d+)\s*<\/p>\s*<p[^>]*>\s*kommende\s+marked/i.exec(visible);
  return {
    slug: ref.slug,
    name: cleanText(node.name) ?? ref.name,
    street: cleanText(addr.streetAddress)?.replace(/[\s,]+$/, "") || null,
    postal_code: postal && /^\d{4}$/.test(postal) ? postal : null,
    city: cleanText(addr.addressLocality),
    lat: num(node.geo?.latitude),
    lng: num(node.geo?.longitude),
    upcoming: count ? parseInt(count[1], 10) : null,
  };
}

// ─── Reading our rows ───────────────────────────────────────────────────────

/** Active venues, and bm_venue rows that wait for review or were rejected. */
export function readBmVenueRows(db: Db): BmVenueRow[] {
  const rows = db.prepare(
    `SELECT a.id, a.name, a.city, a.is_active, a.agent_review_status, a.bm_venue_meta, a.merged_into,
            a.lat, a.lng, a.geo_precision, a.geocode_source,
            k.address, k.postal_code, k.curated_fields, k.field_provenance,
            ${customerRuleSql("a")} AS owned
       FROM agents a
  LEFT JOIN agent_knowledge k ON k.agent_id = a.id
      WHERE a.umbrella_type IN ('venue', 'bm_venue')
        AND (a.is_active = 1
             OR (a.umbrella_type = 'bm_venue' AND a.agent_review_status IN ('pending_review', 'rejected')))
      ORDER BY a.id`,
  ).all() as Array<Omit<BmVenueRow, "admin_corrected">>;
  return rows.map((r) => ({
    ...r,
    admin_corrected: (["address", "postal_code", "city"] as const).filter((f) => isAdminCorrectedField(db, r.id, f)),
  }));
}

/** {} for an empty column, null when it holds something that is not an object. */
export function parseVenueMeta(raw: string | null): Record<string, any> | null {
  if (!raw || !raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

const storedSlug = (r: BmVenueRow): string | null => {
  const s = parseVenueMeta(r.bm_venue_meta)?.bm_place_slug;
  return typeof s === "string" && s ? s : null;
};
const isRejected = (r: BmVenueRow) => r.is_active !== 1 && r.agent_review_status === "rejected";
const blank = (v: string | null) => !v || !v.trim();

/** «Berrvellene 7», 6817 Naustdal: one office address that was put on many venues. */
export function hasKnownWrongAddress(r: Pick<BmVenueRow, "address" | "postal_code">): boolean {
  if (!/^\s*berrvellene\s+7(?![0-9a-zæøå])/i.test(r.address ?? "")) return false;
  return (r.postal_code ?? "").trim() === "6817" || /\b6817\b/.test(r.address ?? "");
}

/** Why a row may not be written, or null. Unreadable lock data counts as locked. */
function untouchableReason(r: BmVenueRow): string | null {
  if (r.owned) return "owner_claimed";
  const reason = ownerLockReason(r.curated_fields, r.field_provenance, ["address", "postal_code", "postalCode", "city"]);
  if (reason) return reason;
  // Any other locked field: a person looks after this row.
  return (r.curated_fields ?? "").trim() && Object.keys(JSON.parse(r.curated_fields!)).length > 0 ? "owner_locked" : null;
}

// ─── Matching ───────────────────────────────────────────────────────────────

/**
 * One spelling for a place name: «BM Sæbø» = «Sæbø», «Digernes» = «Digerneset»,
 * «Åpen gård på Lista» = «Åpen gård Lista». A short word keeps its ending:
 * Ski is not Skien, and Voll is not Vollan.
 */
export function placeNameKey(name: string | null | undefined): string {
  const bare = normaliseForMatch(name ?? "").replace(/^bm\s+/, "").replace(/(^|\s)(?:pa|i)(?=\s)/g, " ");
  return bare.split(" ").filter(Boolean).map((word) => {
    const stem = normaliseBmLocation(word);
    return stem.length >= 5 ? stem : word;
  }).join(" ");
}

/** The one place a row's market days were at, as a name key. Null when none is stored, or several. */
export function onlyStoredPlace(meta: Record<string, any> | null): string | null {
  const texts = [...(Array.isArray(meta?.locations) ? meta.locations : []), meta?.first_location_text].filter((t) => typeof t === "string");
  const keys = new Set(texts.map(placeNameKey).filter(Boolean));
  return keys.size === 1 ? [...keys][0] : null;
}

function ourNameKeys(r: BmVenueRow): string[] {
  const keys = new Set<string>([placeNameKey(r.name)]);
  // «Lena (Innlandet)» is Lena, but only when our own city says Lena too.
  const noParen = r.name.replace(/\s*\([^)]*\)\s*$/, "");
  if (noParen !== r.name && r.city && placeNameKey(noParen) === placeNameKey(r.city)) keys.add(placeNameKey(noParen));
  // The stored place text is the source's own name. A row seen at two places is neither.
  keys.add(onlyStoredPlace(parseVenueMeta(r.bm_venue_meta)) ?? "");
  keys.delete("");
  return [...keys];
}

/** True when our city is the place's poststed, its kommune, or the place itself. */
function cityAgrees(r: BmVenueRow, p: BmPlaceDetail): boolean {
  if (blank(r.city)) return true;
  const kommune = p.postal_code ? resolveKommuneFromPostnummer(p.postal_code) : null;
  const names = [p.city, kommune && "kommune" in kommune ? kommune.kommune : null].filter((n): n is string => !!n);
  if (names.some((n) => sameKommuneName(r.city!, n))) return true;
  const key = placeNameKey(r.city);
  return key.length > 0 && ` ${placeNameKey(p.name)} `.includes(` ${key} `);
}

/** Only a point from a street address says where a venue is; a town centre does not. */
function hasUsablePoint(r: BmVenueRow): boolean {
  return r.lat !== null && r.lng !== null && r.geo_precision === "address" && !hasKnownWrongAddress(r);
}

function placesByName(places: BmPlaceRef[]): Map<string, BmPlaceRef[]> {
  const out = new Map<string, BmPlaceRef[]>();
  for (const p of places) {
    const k = placeNameKey(p.name);
    if (k) out.set(k, [...(out.get(k) ?? []), p]);
  }
  return out;
}

export type PlanInput = {
  venues: BmVenueRow[];
  places: BmPlaceRef[];
  details: ReadonlyMap<string, BmPlaceDetail>;
};

export function planBmPlaces(input: PlanInput): BmPlacePlan {
  const places = input.places.filter((p) => !TEST_PLACE_RE.test(p.slug));
  const { details } = input;
  const bySlug = new Map(places.map((p) => [p.slug, p]));
  const byName = placesByName(places);
  // Without every page, "only one place near here" is not known.
  const allPagesRead = places.every((p) => details.has(p.slug));

  const plan: BmPlacePlan = { links: [], duplicates: [], address_changes: [], unresolved: [], untouched: [] };
  const linkOf = new Map<string, BmPlaceLink>();
  const problem = new Map<string, BmUnresolved>();
  const taken = new Map<string, string>(); // place slug → the active venue that has it
  const locked = new Map<string, string>();

  const report = (r: BmVenueRow, reason: string, candidates: string[]) =>
    problem.set(r.id, { agent_id: r.id, agent_name: r.name, reason, candidates });
  const link = (r: BmVenueRow, p: BmPlaceRef, rule: BmLinkRule) => {
    linkOf.set(r.id, { agent_id: r.id, agent_name: r.name, place_slug: p.slug, place_name: p.name, rule, is_new: rule !== "slug" });
    problem.delete(r.id);
    if (r.is_active === 1) taken.set(p.slug, r.id);
  };

  const open: BmVenueRow[] = [];
  const slugOwners = new Map<string, number>();
  for (const r of input.venues) {
    const s = storedSlug(r);
    if (s && r.is_active === 1) slugOwners.set(s, (slugOwners.get(s) ?? 0) + 1);
  }
  for (const r of input.venues) {
    const why = untouchableReason(r);
    if (why) {
      locked.set(r.id, why);
      plan.untouched.push({ agent_id: r.id, agent_name: r.name, reason: why });
    }
    const s = storedSlug(r);
    if (parseVenueMeta(r.bm_venue_meta) === null) report(r, "meta_unreadable", []);
    else if (!s) open.push(r);
    else if (!bySlug.has(s)) report(r, "place_gone_from_list", [s]);
    else if (r.is_active === 1 && slugOwners.get(s)! > 1) report(r, "several_venues_same_place", [s]);
    else link(r, bySlug.get(s)!, "slug");
  }
  for (const [s, n] of slugOwners) if (n > 1) taken.set(s, "");

  const ourPostal = (r: BmVenueRow) => (hasKnownWrongAddress(r) || blank(r.postal_code) ? null : r.postal_code!.trim());
  const nameCandidates = (r: BmVenueRow) => {
    const found = new Map<string, BmPlaceRef>();
    for (const k of ourNameKeys(r)) for (const p of byName.get(k) ?? []) found.set(p.slug, p);
    return [...found.values()];
  };

  const rules: Array<[BmLinkRule, (r: BmVenueRow) => BmPlaceRef[]]> = [
    ["name_postcode", (r) => nameCandidates(r).filter((p) => ourPostal(r) !== null && details.get(p.slug)?.postal_code === ourPostal(r))],
    ["name_unique", (r) => {
      if (ourPostal(r) !== null) return [];
      const c = nameCandidates(r);
      if (c.length !== 1) return c;
      const d = details.get(c[0].slug);
      if (!d) return report(r, "place_page_not_read", [c[0].slug]), [];
      if (!cityAgrees(r, d)) return report(r, "city_disagrees", [c[0].slug]), [];
      return c;
    }],
    ["point", (r) => {
      if (isRejected(r) || !allPagesRead || !hasUsablePoint(r)) return [];
      const near = places.filter((p) => {
        const d = details.get(p.slug)!;
        return d.lat !== null && d.lng !== null && haversineDistanceKm(r.lat!, r.lng!, d.lat, d.lng) <= POINT_RADIUS_KM;
      });
      if (near.length !== 1) return near;
      const d = details.get(near[0].slug)!;
      // A place without a street has the middle of its postcode as its point.
      if (!d.street) return report(r, "point_is_town_centre", [d.slug]), [];
      if (!cityAgrees(r, d)) return report(r, "city_disagrees", [d.slug]), [];
      return near;
    }],
  ];

  for (const [rule, candidatesFor] of rules) {
    const claims = new Map<string, BmVenueRow[]>();
    for (const r of open) {
      if (linkOf.has(r.id)) continue;
      const c = candidatesFor(r);
      if (c.length > 1) report(r, "several_places", c.map((p) => p.slug));
      if (c.length !== 1) continue;
      const slug = c[0].slug;
      if (r.is_active !== 1) link(r, c[0], rule);
      else if (taken.has(slug)) report(r, "place_has_another_venue", [slug]);
      else claims.set(slug, [...(claims.get(slug) ?? []), r]);
    }
    for (const [slug, rows] of claims) {
      if (rows.length === 1) link(rows[0], bySlug.get(slug)!, rule);
      else for (const r of rows) report(r, "several_venues_same_place", [slug]);
    }
  }
  for (const r of open) {
    if (linkOf.has(r.id) || problem.has(r.id)) continue;
    // A same-named place that a rule refused, or nothing at all.
    const c = nameCandidates(r).map((p) => p.slug);
    report(r, c.length === 0 ? "no_place_found" : c.every((x) => details.has(x)) ? "postcode_disagrees" : "place_page_not_read", c);
  }

  const byId = new Map(input.venues.map((r) => [r.id, r]));
  for (const r of input.venues) {
    const l = linkOf.get(r.id);
    if (l) plan.links.push(l);

    if (isRejected(r)) {
      const meta = parseVenueMeta(r.bm_venue_meta) ?? {};
      if (!l || locked.has(r.id) || meta.duplicate_of || r.merged_into) continue;
      const kept = byId.get(taken.get(l.place_slug) ?? "");
      if (kept) plan.duplicates.push({ agent_id: r.id, agent_name: r.name, duplicate_of: kept.id, kept_name: kept.name, place_slug: l.place_slug });
      else report(r, "rejected_without_kept_venue", [l.place_slug]);
      continue;
    }
    // Waits for review while the place already has a venue: a likely duplicate for a person to reject.
    if (l && r.is_active !== 1 && taken.has(l.place_slug)) report(r, "place_has_another_venue", [l.place_slug]);
    if (locked.has(r.id)) continue;

    const wrong = hasKnownWrongAddress(r);
    const d = l ? details.get(l.place_slug) : undefined;
    // Linked, but its page did not answer: the next run has the right address.
    if (l && !d) continue;
    const set = (field: BmAddressChange["field"], next: string | null, reason: BmAddressChange["reason"]) => {
      const old = r[field];
      if ((old ?? "") === (next ?? "") || r.admin_corrected.includes(field)) return;
      plan.address_changes.push({ agent_id: r.id, agent_name: r.name, field, old_value: old, new_value: next, reason });
    };
    if (wrong) {
      set("address", d?.street ?? null, d?.street ? "replace_known_wrong" : "clear_known_wrong");
      set("postal_code", d?.postal_code ?? null, d?.postal_code ? "replace_known_wrong" : "clear_known_wrong");
    } else if (d) {
      // Street and postcode belong together: never complete one with another address's half.
      const samePostal = blank(r.postal_code) || r.postal_code!.trim() === d.postal_code;
      const sameStreet = blank(r.address) || (!!d.street && `${normaliseForMatch(r.address!)} `.startsWith(`${normaliseForMatch(d.street)} `));
      if (blank(r.address) && d.street && samePostal) set("address", d.street, "fill_empty");
      if (blank(r.postal_code) && d.postal_code && sameStreet) set("postal_code", d.postal_code, "fill_empty");
    }
    if (d?.city && blank(r.city)) set("city", titleCase(d.city), "fill_empty");
  }
  plan.unresolved = [...problem.values()];
  return plan;
}

/** «GAMLE FREDRIKSTAD» → «Gamle Fredrikstad», «MO I RANA» → «Mo i Rana». */
function titleCase(s: string): string {
  return s.toLowerCase().split(" ")
    .map((w, i) => (i > 0 && (w === "i" || w === "på" || w === "og") ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ");
}

// ─── Fetching what the plan needs ───────────────────────────────────────────

export type LoadedPlaces = { details: Map<string, BmPlaceDetail>; errors: string[] };

/** Reads the listing. Throws when it is missing, unreadable or suspiciously short. */
export async function fetchPlaceListing(fetchPage: FetchPage, venues: BmVenueRow[]): Promise<BmPlaceRef[]> {
  const places = parsePlaceListing(await fetchPage(PLACE_LISTING_URL));
  // The list can also be short and agree with itself: it must know most places we linked before.
  const slugs = new Set(places.map((p) => p.slug));
  const known = [...new Set(venues.map(storedSlug).filter((s): s is string => !!s))];
  const missing = known.filter((s) => !slugs.has(s));
  if (missing.length * 2 > known.length) throw new Error(`place listing lacks ${missing.length} of ${known.length} places we know`);
  return places;
}

/**
 * Reads the place pages the plan needs: same-named places and linked venues
 * that lack address data. Every page is read only when a venue still without a
 * link has a street-level point, because the point rule must know all places.
 */
export async function fetchPlaceDetails(
  fetchPage: FetchPage,
  venues: BmVenueRow[],
  places: BmPlaceRef[],
  concurrency: number,
): Promise<LoadedPlaces> {
  const loaded: LoadedPlaces = { details: new Map(), errors: [] };
  const tried = new Set<string>();
  const read = async (wanted: BmPlaceRef[]) => {
    const todo = wanted.filter((p) => !tried.has(p.slug) && !TEST_PLACE_RE.test(p.slug));
    for (let i = 0; i < todo.length; i += concurrency) {
      await Promise.all(todo.slice(i, i + concurrency).map(async (p) => {
        tried.add(p.slug);
        try {
          const d = parsePlacePage(p, await fetchPage(`${PLACE_LISTING_URL}/${p.slug}`));
          if (d) loaded.details.set(p.slug, d);
          else loaded.errors.push(`place page ${p.slug}: no Place JSON-LD, skipped`);
        } catch (e) {
          loaded.errors.push(`place page ${p.slug} skipped: ${e instanceof Error ? e.message : String(e)}`);
        }
      }));
    }
  };

  const byName = placesByName(places);
  const wanted = new Set<string>();
  for (const r of venues) {
    const s = storedSlug(r);
    if (!s) for (const k of ourNameKeys(r)) for (const p of byName.get(k) ?? []) wanted.add(p.slug);
    else if (!isRejected(r) && (blank(r.address) || blank(r.postal_code) || blank(r.city) || hasKnownWrongAddress(r))) wanted.add(s);
  }
  await read(places.filter((p) => wanted.has(p.slug)));

  const linked = new Set(planBmPlaces({ venues, places, details: loaded.details }).links.map((l) => l.agent_id));
  if (venues.some((r) => !linked.has(r.id) && !storedSlug(r) && !isRejected(r) && hasUsablePoint(r))) await read(places);
  return loaded;
}

// ─── Writing ────────────────────────────────────────────────────────────────

const AUDIT_SQL = `INSERT INTO agent_knowledge_audit
    (id, agent_id, field_name, old_value, new_value, changed_by, changed_by_email, changed_at, notes)
  VALUES (?, ?, ?, ?, ?, ?, NULL, datetime('now'), ?)`;

function writeMeta(db: Db, id: string, change: Record<string, unknown>): void {
  const row = db.prepare("SELECT bm_venue_meta FROM agents WHERE id = ?").get(id) as { bm_venue_meta: string | null } | undefined;
  const meta = { ...(parseVenueMeta(row?.bm_venue_meta ?? null) ?? {}), ...change };
  // JSON.stringify drops undefined, so { key: undefined } removes the key.
  db.prepare("UPDATE agents SET bm_venue_meta = ? WHERE id = ?").run(JSON.stringify(meta), id);
}

/**
 * Point a rejected place at the venue that was kept (null = undo). merged_into
 * makes the old address redirect; the audit row is the one a merge writes.
 */
export function setVenueDuplicateOf(db: Db, id: string, keptId: string | null, changedBy: "admin" | "system", notes: string): void {
  const row = db.prepare("SELECT merged_into, bm_venue_meta FROM agents WHERE id = ?").get(id) as { merged_into: string | null; bm_venue_meta: string | null };
  const old = row.merged_into || null;
  if (keptId || parseVenueMeta(row.bm_venue_meta)?.duplicate_of) writeMeta(db, id, { duplicate_of: keptId ?? undefined });
  if (old === keptId) return;
  db.prepare("UPDATE agents SET merged_into = ? WHERE id = ?").run(keptId, id);
  db.prepare(AUDIT_SQL).run(randomUUID(), id, keptId ? "merge" : "merged_into", keptId ? id : old, keptId, changedBy, notes);
}

/** Follows duplicate_of / merged_into to an active venue; null when there is none. */
export function resolveKeptVenue(db: Db, id: string): string | null {
  const stmt = db.prepare("SELECT id, umbrella_type, is_active, merged_into, bm_venue_meta FROM agents WHERE id = ?");
  const seen = new Set<string>();
  for (let next: string | null = id; next && !seen.has(next);) {
    seen.add(next);
    const row = stmt.get(next) as { id: string; umbrella_type: string | null; is_active: number; merged_into: string | null; bm_venue_meta: string | null } | undefined;
    if (!row) return null;
    if (row.is_active === 1) return row.umbrella_type === "venue" || row.umbrella_type === "bm_venue" ? row.id : null;
    const dup: unknown = parseVenueMeta(row.bm_venue_meta)?.duplicate_of;
    next = typeof dup === "string" && dup ? dup : row.merged_into;
  }
  return null;
}

/** Writes a plan. The caller owns the transaction, and reads the rows in the same tick. */
export function applyBmPlacePlan(db: Db, plan: BmPlacePlan, venues: BmVenueRow[]): void {
  const locked = new Set(plan.untouched.map((u) => u.agent_id));
  const tag = "bm-market-places (dev-request 2026-12-25-rfb-markedsdager-fra-nye-bondens-marked)";
  for (const l of plan.links) {
    if (l.is_new && !locked.has(l.agent_id)) writeMeta(db, l.agent_id, { bm_place_slug: l.place_slug });
  }
  for (const d of plan.duplicates) setVenueDuplicateOf(db, d.agent_id, d.duplicate_of, "system", `${tag}: same place ${d.place_slug}`);

  const byAgent = new Map<string, BmAddressChange[]>();
  for (const c of plan.address_changes) byAgent.set(c.agent_id, [...(byAgent.get(c.agent_id) ?? []), c]);
  const rows = new Map(venues.map((r) => [r.id, r]));
  for (const [id, changes] of byAgent) {
    const address = changes.find((c) => c.field === "address");
    const postal = changes.find((c) => c.field === "postal_code");
    const city = changes.find((c) => c.field === "city");
    const r = rows.get(id);
    // The point belonged to the old address. The geocode worker places the row again.
    // A postcode that was missing beside the same street moves nothing.
    const samePoint = !address && postal?.reason === "fill_empty" && r?.geo_precision === "address";
    const inv = geocodeInvalidationFor(db, id, address && { val: address.new_value }, postal && !samePoint ? { val: postal.new_value } : undefined, "bm-market-places");
    if (address || postal) {
      db.prepare("INSERT OR IGNORE INTO agent_knowledge (agent_id) VALUES (?)").run(id);
      if (address) db.prepare("UPDATE agent_knowledge SET address = ? WHERE agent_id = ?").run(address.new_value, id);
      if (postal) db.prepare("UPDATE agent_knowledge SET postal_code = ? WHERE agent_id = ?").run(postal.new_value, id);
      db.prepare("UPDATE agent_knowledge SET updated_at = ? WHERE agent_id = ?").run(new Date().toISOString(), id);
    }
    const agentUpdates = [...inv.agentColumnUpdates, ...(city ? [{ col: "city", val: city.new_value }] : [])];
    if (agentUpdates.length > 0) {
      db.prepare(`UPDATE agents SET ${agentUpdates.map((u) => `${u.col} = ?`).join(", ")} WHERE id = ?`).run(...agentUpdates.map((u) => u.val), id);
    }
    const oldPoint = inv.invalidated
      ? `; geocode reset (old lat=${r?.lat ?? "null"} lng=${r?.lng ?? "null"} geo_precision=${r?.geo_precision ?? "null"} geocode_source=${r?.geocode_source ?? "null"})`
      : "";
    changes.forEach((c, i) =>
      db.prepare(AUDIT_SQL).run(randomUUID(), id, c.field, c.old_value, c.new_value, "system", `${tag}: ${c.reason}${i === 0 ? oldPoint : ""}`));
  }
}

// ─── Finding the venue of a market day ──────────────────────────────────────

/** What one run knows about places while it files market days. Also holds places made in this run. */
export class BmPlaceIndex {
  private readonly byName: Map<string, BmPlaceRef[]>;
  private readonly slugs: Set<string>;
  private readonly venueBySlug = new Map<string, { id: string; active: boolean }>();
  private readonly slugByVenue = new Map<string, string>();
  private readonly redirects = new Map<string, string>();
  readonly locked: Set<string>;

  constructor(places: BmPlaceRef[], plan: BmPlacePlan, venues: BmVenueRow[]) {
    this.byName = placesByName(places);
    this.slugs = new Set(places.map((p) => p.slug));
    this.locked = new Set(plan.untouched.map((u) => u.agent_id));
    const rows = new Map(venues.map((r) => [r.id, r]));
    for (const l of plan.links) {
      const r = rows.get(l.agent_id)!;
      this.slugByVenue.set(r.id, l.place_slug);
      if (!isRejected(r) && !this.venueBySlug.get(l.place_slug)?.active) this.venueBySlug.set(l.place_slug, { id: r.id, active: r.is_active === 1 });
    }
    for (const d of plan.duplicates) this.redirects.set(d.agent_id, d.duplicate_of);
  }

  /** The place of a market day: its own place address, else a place name only one place has. */
  slugFor(record: { place_slug?: string | null; location_text: string }): string | null {
    if (record.place_slug && this.slugs.has(record.place_slug)) return record.place_slug;
    const c = this.byName.get(placeNameKey(record.location_text)) ?? [];
    return c.length === 1 ? c[0].slug : null;
  }
  venueFor(slug: string): { id: string; active: boolean } | null { return this.venueBySlug.get(slug) ?? null; }
  /** True when the venue is known to be another place than `slug`. */
  isOtherPlace(venueId: string, slug: string | null): boolean {
    const own = this.slugByVenue.get(venueId);
    return !!slug && !!own && own !== slug;
  }
  slugOfVenue(venueId: string): string | null { return this.slugByVenue.get(venueId) ?? null; }
  redirectOf(venueId: string): string | null { return this.redirects.get(venueId) ?? null; }
  addPending(slug: string, id: string): void {
    this.slugByVenue.set(id, slug);
    if (!this.venueBySlug.has(slug)) this.venueBySlug.set(slug, { id, active: false });
  }
}
