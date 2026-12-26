/**
 * bm-market-places.test.ts: which of our venues is which place at
 * bondensmarked.no, and where a market day goes (A2A dev-request
 * 2026-12-25-rfb-markedsdager-fra-nye-bondens-marked, slice 1).
 *
 * AK1: two spellings of one place give one venue.
 * AK2: a venue rejected as a duplicate is not made again.
 * AK3: a run against a season without market days makes no venue and says so
 *      without an error.
 * Plus the known wrong address, owner locks, the write pause, the dry run and
 * what happens when the source does not answer.
 *
 * Own in-memory database with the real schema, no network. The place blocks,
 * the count and the empty-season text are cut from the source's own pages
 * (read 2026-12-26). The page of a single market day has not been seen since
 * the source was rebuilt, so its place address is an assumption (slice 2).
 *
 * Wired into tests/test.ts. Standalone: npx tsx src/services/bm-market-places.test.ts
 */

import express from "express";
import type { AddressInfo } from "net";
import { getDb, __pinInMemoryDbForTesting } from "../database/init";
import { runBmEventsScraper, NO_MARKET_DAYS_NOTICE, __setBmEventsScraperFetchForTesting, type ScrapeResult } from "./bm-events-scraper";
import { hasKnownWrongAddress, parsePlaceListing, parsePlacePage, placeNameKey, placeSlugFromUrl, resolveKeptVenue } from "./bm-market-places";
import { setEnrichmentWritePause } from "./enrichment-write-pause";

export interface TestSummary { passed: number; failed: number; failures: string[] }

const HOST = "https://bondensmarked.no";

// ─── The source's pages ──────────────────────────────────────────────────────

type Place = { slug: string; name: string; street?: string; city?: string; postal?: string; lat?: number; lng?: number; upcoming?: number };

const BJERKREIM: Place = { slug: "bjerkreimsmarken", name: "Bjerkreimsmarken", street: "Vikesågata 57", city: "VIKESÅ", postal: "4389", lat: 58.6393015, lng: 6.1030976 };
const DIGERNES: Place = { slug: "digerneset", name: "Digerneset ", street: "Digernes Næringsområde 9", city: "SKODJE", postal: "6260", lat: 62.4936644, lng: 6.6084684 };
const FREDRIKSTAD: Place = { slug: "gamlebyen-i-fredrikstad", name: "Gamlebyen i Fredrikstad", street: "Kongens torv", city: "GAMLE FREDRIKSTAD", postal: "1632", lat: 59.2016377, lng: 10.9524329 };
const KAUPANGER: Place = { slug: "kaupangermart-n", name: "Kaupangermart´n", street: "Kjemsjøveien 1", city: "KOPPANG", postal: "2480", lat: 61.5711448, lng: 11.0501518 };
const LENA: Place = { slug: "lena", name: "Lena", city: "LENA", postal: "2850", lat: 60.6910088, lng: 10.7711828 };
const VINSLOTTET: Place = { slug: "vinslottet-pa-hasle", name: "Vinslottet på Hasle", street: "Bøkkerveien 4", city: "OSLO", postal: "0579", lat: 59.92698, lng: 10.7939975 };
const TEST_ROW: Place = { slug: "test-mp-1d00a251", name: "Test Marketplace 1d00a251", street: "Testveien 1", city: "OSLO", postal: "0150", lat: 59.92698, lng: 10.7939975 };
const ALL = [BJERKREIM, DIGERNES, FREDRIKSTAD, KAUPANGER, LENA, VINSLOTTET, TEST_ROW];

const ld = (o: unknown) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
const placeUrl = (slug: string) => `${HOST}/markedsplasser/${slug}`;

function placeListingHtml(places: Place[], numberOfItems = places.length): string {
  return `<html><head>${ld({
    "@context": "https://schema.org", "@type": "CollectionPage", name: "Markedsplasser", url: `${HOST}/markedsplasser`,
    mainEntity: { "@type": "ItemList", numberOfItems, itemListElement: places.map((p, i) => ({ "@type": "ListItem", position: i + 1, name: p.name, url: placeUrl(p.slug) })) },
  })}</head><body></body></html>`;
}

function placePageHtml(p: Place): string {
  return `<html><head>${ld({
    "@context": "https://schema.org", "@type": "BreadcrumbList",
    itemListElement: [{ "@type": "ListItem", position: 1, name: "Hjem", item: `${HOST}/` }, { "@type": "ListItem", position: 3, name: p.name }],
  })}${ld({
    "@context": "https://schema.org", "@type": "Place", name: p.name, url: placeUrl(p.slug),
    address: { "@type": "PostalAddress", addressCountry: "NO", streetAddress: p.street, addressLocality: p.city, postalCode: p.postal },
    geo: { "@type": "GeoCoordinates", latitude: p.lat, longitude: p.lng },
  })}</head><body><div><p class="text-2xl font-bold">${p.upcoming ?? 0}</p><p class="text-sm text-muted-foreground">kommende <!-- -->markeder</p></div>
  <section><h2 class="text-2xl font-semibold">Kommende markeder</h2></section></body></html>`;
}

const EMPTY_SEASON = `<html><body><main><div data-slot="empty-title" class="text-lg font-medium tracking-tight">Ingen kommende markeder funnet.</div></main></body></html>`;

type Day = { slug: string; name: string; location: string; place?: Place };
const dayPageHtml = (d: Day) => `<html><head>${ld({
  "@context": "https://schema.org", "@type": "Event", name: d.name, startDate: "2027-05-15T08:00:00+00:00", endDate: "2027-05-15T13:00:00+00:00",
  location: { "@type": "Place", name: d.location, ...(d.place ? { url: placeUrl(d.place.slug) } : {}) },
})}</head><body></body></html>`;

/** Answers every address of the source from memory. `broken` addresses answer 500. */
function serve(world: { places?: Place[]; days?: Day[]; markeder?: string; markedsplasser?: string; broken?: string[] }): string[] {
  const asked: string[] = [];
  const places = world.places ?? ALL;
  const days = world.days ?? [];
  __setBmEventsScraperFetchForTesting((async (input: string) => {
    const url = String(input);
    asked.push(url);
    if (world.broken?.some((b) => url.endsWith(b))) return new Response("nede", { status: 500 });
    const path = url.slice(HOST.length);
    if (path === "/markeder") return new Response(world.markeder ?? (days.length ? days.map((d) => `<a href="/markeder/${d.slug}">${d.name}</a>`).join("") : EMPTY_SEASON));
    if (path === "/markedsplasser") return new Response(world.markedsplasser ?? placeListingHtml(places));
    const day = days.find((d) => path === `/markeder/${d.slug}`);
    if (day) return new Response(dayPageHtml(day));
    const place = places.find((p) => path === `/markedsplasser/${p.slug}`);
    return place ? new Response(placePageHtml(place)) : new Response("ikke funnet", { status: 404 });
  }) as unknown as typeof fetch);
  return asked;
}

// ─── Our rows ────────────────────────────────────────────────────────────────

type Row = {
  id: string; name: string; type?: "venue" | "bm_venue"; status?: "pending_review" | "confirmed" | "rejected"; city?: string | null;
  address?: string | null; postal?: string | null; lat?: number; lng?: number; precision?: string; meta?: object | string;
  curated?: object | string; provenance?: object; claimed?: boolean;
};

function addVenue(r: Row): void {
  const db = getDb();
  const type = r.type ?? "venue";
  const active = type === "venue" || r.status === "confirmed" ? 1 : 0;
  const json = (v: object | string | undefined) => (v === undefined ? null : typeof v === "string" ? v : JSON.stringify(v));
  db.prepare(
    `INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, umbrella_type, agent_review_status, is_active,
                         city, lat, lng, geo_precision, bm_venue_meta, claimed_at)
     VALUES (?, ?, '', '', '', '', 'producer', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(r.id, r.name, `key-${r.id}`, type, r.status ?? null, active, r.city ?? null, r.lat ?? null, r.lng ?? null, r.precision ?? null, json(r.meta), r.claimed ? "2026-10-01T00:00:00Z" : null);
  db.prepare("INSERT INTO agent_knowledge (agent_id, address, postal_code, curated_fields, field_provenance) VALUES (?, ?, ?, COALESCE(?, '{}'), COALESCE(?, '{}'))")
    .run(r.id, r.address ?? null, r.postal ?? null, json(r.curated), json(r.provenance));
}

const agent = (id: string) => {
  const r = getDb().prepare(
    `SELECT a.name, a.city, a.lat, a.lng, a.geo_precision, a.merged_into, a.agent_review_status, a.is_active, a.bm_venue_meta, k.address, k.postal_code
       FROM agents a LEFT JOIN agent_knowledge k ON k.agent_id = a.id WHERE a.id = ?`,
  ).get(id) as any;
  return { ...r, meta: r.bm_venue_meta ? JSON.parse(r.bm_venue_meta) : {} };
};
const venueCount = () => (getDb().prepare("SELECT COUNT(*) AS n FROM agents WHERE umbrella_type IN ('venue', 'bm_venue')").get() as { n: number }).n;
const venueOf = (slug: string) => (getDb().prepare("SELECT venue_agent_id AS id FROM bm_market_events WHERE event_slug = ?").get(slug) as { id: string } | undefined)?.id ?? null;
const audit = (id: string) => getDb().prepare("SELECT field_name, old_value, new_value, changed_by, notes FROM agent_knowledge_audit WHERE agent_id = ? ORDER BY rowid").all(id) as any[];
/** Everything a run could write. */
const everything = () => JSON.stringify(["agents", "agent_knowledge", "agent_knowledge_audit", "bm_market_events"].map((t) => getDb().prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));

const WRONG = { address: "Berrvellene 7", postal: "6817" };

export async function runBmMarketPlacesTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const out: TestSummary = { passed: 0, failed: 0, failures: [] };
  const check = (cond: boolean, label: string, detail?: unknown) => {
    if (cond) out.passed++;
    else { out.failed++; out.failures.push(`✗ ${label}${detail === undefined ? "" : ` (got ${JSON.stringify(detail)})`}`); }
    if (opts.log) console.log(`  ${cond ? "ok" : "✗"} ${label}`);
  };
  const eq = (actual: unknown, expected: unknown, label: string) => check(JSON.stringify(actual) === JSON.stringify(expected), label, actual);
  const throws = (fn: () => unknown, re: RegExp, label: string) => {
    try { fn(); check(false, label, "no error"); } catch (e) { check(re.test(String((e as Error).message)), label, String(e)); }
  };
  const run = (over: { dryRun?: boolean; correctTimes?: boolean } = {}): Promise<ScrapeResult> => runBmEventsScraper({ correctTimes: false, ...over });
  /** One story with its own database. */
  const story = async (fn: () => Promise<void>) => {
    const restore = __pinInMemoryDbForTesting();
    try { await fn(); } finally { __setBmEventsScraperFetchForTesting(); restore(); }
  };

  // ── Reading the source ──
  {
    const list = parsePlaceListing(placeListingHtml(ALL));
    eq(list.length, 7, "listing: every place is read");
    eq(list[1], { slug: "digerneset", name: "Digerneset" }, "listing: the name is trimmed");
    throws(() => parsePlaceListing(placeListingHtml([LENA], 285)), /1 of 285/, "listing: a short list is refused, not used");
    throws(() => parsePlaceListing("<html><body>Just a moment...</body></html>"), /no ItemList/, "listing: a page without the list is refused");

    const d = parsePlacePage({ slug: DIGERNES.slug, name: "Digerneset" }, placePageHtml({ ...DIGERNES, upcoming: 3 }));
    eq(d, { slug: "digerneset", name: "Digerneset", street: "Digernes Næringsområde 9", postal_code: "6260", city: "SKODJE", lat: 62.4936644, lng: 6.6084684, upcoming: 3 }, "place page: address, point and the count of coming markets");
    eq(parsePlacePage({ slug: LENA.slug, name: "Lena" }, placePageHtml(LENA))?.street, null, "place page: no street is no street");
    eq(parsePlacePage({ slug: LENA.slug, name: "Lena" }, placePageHtml(DIGERNES)), null, "place page: another place's page is not used");

    eq(placeSlugFromUrl(placeUrl("lena")), "lena", "address: the slug is read");
    eq([placeSlugFromUrl("https://example.org/markedsplasser/lena"), placeSlugFromUrl(`${HOST}/markeder/lena`), placeSlugFromUrl(undefined)], [null, null, null], "address: another site, another page and no address give nothing");
    check(placeNameKey("BM Sæbø") === placeNameKey("Sæbø") && placeNameKey("Åpen gård på Lista") === placeNameKey("Åpen gård Lista"), "names: two spellings, one key");
    check(placeNameKey("Lyngdal") !== placeNameKey("Lyngdal Dyrskue"), "names: a longer name is another place");
    check(placeNameKey("Digernes") === placeNameKey("Digerneset") && placeNameKey("Ski") !== placeNameKey("Skien") && placeNameKey("Voll") !== placeNameKey("Vollan"), "names: an ending counts in a short name");
    eq(parsePlaceListing(placeListingHtml(ALL.slice(0, 2), 2)).length, 2, "listing: a complete list is used");
    throws(() => parsePlaceListing(placeListingHtml(ALL, 8)), /7 of 8/, "listing: one that lacks more than a few places is refused");
    eq([hasKnownWrongAddress({ address: "Berrvellene 7", postal_code: "6817" }), hasKnownWrongAddress({ address: "Berrvellene 7, 6817 Naustdal", postal_code: null }), hasKnownWrongAddress({ address: "Berrvellene 70", postal_code: "6817" }), hasKnownWrongAddress({ address: "Berrvellene 7", postal_code: "0150" })], [true, true, false, false], "the known wrong address is known, and only that one");
  }

  // ── AK1: one place, however it is spelled ──
  await story(async () => {
    serve({ days: [
      { slug: "bjerkreimsmarken-2027-05-15", name: "Bjerkreimsmarken", location: "Vikeså", place: BJERKREIM },
      { slug: "bjerkreimsmarknaden-2027-05-16", name: "Bjerkreimsmarknaden", location: "Bjerkreim", place: BJERKREIM },
    ] });
    const r = await run();
    eq(r.errors, [], "AK1: no errors");
    eq(venueCount(), 1, "AK1: two spellings with one place address give one venue");
    const id = venueOf("bjerkreimsmarken-2027-05-15");
    check(!!id && id === venueOf("bjerkreimsmarknaden-2027-05-16"), "AK1: both market days are on it");
    eq([agent(id!).meta.bm_place_slug, agent(id!).agent_review_status, agent(id!).is_active], ["bjerkreimsmarken", "pending_review", 0], "AK1: it knows its place, and waits for review");
    await run();
    eq([venueCount(), venueOf("bjerkreimsmarknaden-2027-05-16")], [1, id], "AK1: the next run makes nothing new");
  });
  await story(async () => {
    const torgA: Place = { ...LENA, slug: "torget-lena", name: "Torget" };
    const torgB: Place = { ...VINSLOTTET, slug: "torget-oslo", name: "Torget" };
    serve({ places: [torgA, torgB], days: [
      { slug: "torget-2027-05-15", name: "Torget", location: "Torget", place: torgA },
      { slug: "torget-2027-05-16", name: "Torget", location: "Torget", place: torgB },
    ] });
    await run();
    eq(venueCount(), 2, "AK1, the other way: one name at two places gives two venues");
    check(venueOf("torget-2027-05-15") !== venueOf("torget-2027-05-16"), "AK1, the other way: each day is at its own place");
  });
  await story(async () => {
    addVenue({ id: "bjerkreim", name: "Bjerkreimsmarken", type: "bm_venue", status: "confirmed", city: "Vikeså", address: "Vikesågata 57", postal: "4389" });
    serve({ days: [{ slug: "host-2027-09-01", name: "Høstmarked", location: "Bjerkreimsmarken" }] });
    const r = await run();
    eq([venueOf("host-2027-09-01"), venueCount(), r.matched_to_venue], ["bjerkreim", 1, 1], "a day without a place address goes by the place's name, not by the event's");
  });

  // ── AK2: a rejected duplicate stays gone ──
  await story(async () => {
    addVenue({ id: "kept", name: "Bjerkreimsmarken", type: "bm_venue", status: "confirmed", city: "Vikeså", address: "Vikesågata 57", postal: "4389" });
    addVenue({ id: "dup", name: "Bjerkreimsmarknaden", type: "bm_venue", status: "rejected", meta: { locations: ["Bjerkreimsmarken"] } });
    const days: Day[] = [
      { slug: "bjerkreimsmarknaden-2027-05-16", name: "Bjerkreimsmarknaden", location: "Bjerkreimsmarken", place: BJERKREIM },
      { slug: "bjerkreimsmarknaden-2027-05-17", name: "Bjerkreimsmarknaden", location: "Et sted uten side" },
    ];
    serve({ days });
    const r = await run();
    eq(r.places?.duplicates.map((d) => [d.agent_id, d.duplicate_of]), [["dup", "kept"]], "AK2: the rejected venue is linked to the one that was kept");
    eq([agent("dup").merged_into, agent("dup").meta.duplicate_of, agent("dup").agent_review_status], ["kept", "kept", "rejected"], "AK2: its old address leads there, and it is still rejected");
    eq([venueOf(days[0].slug), venueOf(days[1].slug)], ["kept", "kept"], "AK2: its market days are on the kept venue, with and without a place address");
    eq(audit("dup").map((a) => [a.field_name, a.new_value, a.changed_by]), [["merge", "kept", "system"]], "AK2: the link is written down once");
    const r2 = await run();
    eq([venueCount(), r2.places?.duplicates.length, audit("dup").length], [2, 0, 1], "AK2: the next run makes no venue and writes nothing more");
  });
  await story(async () => {
    addVenue({ id: "no", name: "Vinslottet", type: "bm_venue", status: "rejected", meta: { locations: ["Vinslottet på Hasle"] } });
    serve({ days: [
      { slug: "vinslottet-2027-05-15", name: "Vinslottet", location: "Hasle" },
      { slug: "jul-2027-12-01", name: "Julemarked", location: "Vinslottet på Hasle", place: VINSLOTTET },
    ] });
    const r = await run();
    eq([venueCount(), r.unmatched, r.upserted], [1, 2, 0], "AK2: a rejected venue with no kept one is not made again, under its own name or another");
    check(r.errors.length === 2 && r.errors.every((e) => /place was rejected \(no\)/.test(e)), "AK2: both days are reported with the reason", r.errors);
    check(r.places!.unresolved.some((u) => u.agent_id === "no" && u.reason === "rejected_without_kept_venue"), "AK2: and the venue is reported for a person to link");
  });

  // A rejected venue only takes the days of its own place.
  await story(async () => {
    const lyngdal: Place = { ...LENA, slug: "lyngdal", name: "Lyngdal", city: "LYNGDAL", postal: "4580" };
    addVenue({ id: "digerneset", name: "Digerneset", type: "bm_venue", status: "confirmed", city: "Skodje", address: "Digernes Næringsområde 9", postal: "6260" });
    addVenue({ id: "digernes", name: "Digernes", type: "bm_venue", status: "rejected", meta: { locations: ["Digerneset", "Skodje sentrum"] } });
    addVenue({ id: "vinslottet", name: "Vinslottet på Hasle", type: "bm_venue", status: "confirmed", city: "Oslo", address: "Bøkkerveien 4", postal: "0579" });
    addVenue({ id: "jul", name: "Julemarked", type: "bm_venue", status: "rejected", meta: { locations: ["Hasle", "Lyngdal"], duplicate_of: "vinslottet" } });
    serve({ places: [...ALL, lyngdal], days: [
      { slug: "skodjedagen-2027-05-15", name: "Skodjedagen", location: "Skodje sentrum" },
      { slug: "digernes-2027-05-16", name: "Digernes", location: "Skodje sentrum" },
      { slug: "vaar-2027-05-15", name: "Vårmarked", location: "Lyngdal", place: lyngdal },
      { slug: "jul-2027-12-01", name: "Julemarked", location: "Lyngdal", place: lyngdal },
      { slug: "jul-2027-12-02", name: "Julemarked", location: "Hasle" },
    ] });
    const r = await run();
    eq(r.errors, [], "rejected: no day is lost");
    const skodje = agent(venueOf("skodjedagen-2027-05-15")!);
    eq([skodje.name, skodje.agent_review_status], ["Skodjedagen", "pending_review"], "rejected: one of several stored places does not send a day to the kept venue");
    eq(venueOf("digernes-2027-05-16"), "digerneset", "rejected: its own name still does");
    eq(agent(venueOf("vaar-2027-05-15")!).meta.bm_place_slug, "lyngdal", "rejected: a day at a known place goes to that place, not to the kept venue");
    eq([venueOf("jul-2027-12-01"), venueOf("jul-2027-12-02")], [venueOf("vaar-2027-05-15"), "vinslottet"], "rejected: also when it has the rejected venue's name; without a place the name decides");
  });
  await story(async () => {
    const lyngdal: Place = { ...LENA, slug: "lyngdal", name: "Lyngdal", city: "LYNGDAL", postal: "4580" };
    addVenue({ id: "vinslottet", name: "Vinslottet på Hasle", type: "bm_venue", status: "confirmed", city: "Oslo", address: "Bøkkerveien 4", postal: "0579" });
    addVenue({ id: "jul", name: "Julemarked", type: "bm_venue", status: "rejected", meta: { duplicate_of: "vinslottet" } });
    serve({ places: [...ALL, lyngdal], days: [{ slug: "jul-2027-12-01", name: "Julemarked", location: "Lyngdal", place: lyngdal }] });
    const r = await run();
    const at = venueOf("jul-2027-12-01");
    eq([r.errors, at !== "vinslottet" && agent(at!).meta.bm_place_slug], [[], "lyngdal"], "rejected: the same name at a place known to be another gets its own venue");
  });
  await story(async () => {
    // The source has two pages for this place.
    const right: Place = { slug: "skulebrugarden-leknes", name: "Skulebrugården Leknes", street: "Storgata 1", city: "LEKNES", postal: "8370" };
    const double: Place = { ...right, slug: "skulbrugarden-leknes", name: "Skulbrugården Leknes" };
    addVenue({ id: "rett", name: right.name, type: "bm_venue", status: "confirmed", city: "Leknes", address: "Storgata 1", postal: "8370" });
    addVenue({ id: "dobbel", name: double.name, type: "bm_venue", status: "rejected", city: "Leknes", meta: { locations: [double.name], duplicate_of: "rett" } });
    serve({ places: [...ALL, right, double], days: [
      { slug: "a-2027-05-15", name: double.name, location: double.name, place: double },
      { slug: "b-2027-05-16", name: "Vårmarked", location: "Leknes", place: double },
    ] });
    const r = await run();
    eq([r.errors, venueCount(), venueOf("a-2027-05-15"), venueOf("b-2027-05-16")], [[], 2, "rett", "rett"], "AK2: a rejected place with a page of its own is not made again; its days go to the venue it is a duplicate of");
  });
  await story(async () => {
    addVenue({ id: "vinslottet", name: "Vinslottet på Hasle", type: "bm_venue", status: "confirmed", city: "Oslo", address: "Bøkkerveien 4", postal: "0579" });
    addVenue({ id: "tunet", name: "Hasletunet", type: "bm_venue", status: "rejected", meta: { locations: ["Haslevangen"], duplicate_of: "vinslottet" } });
    serve({ days: [{ slug: "host-2027-09-01", name: "Høstmarked", location: "Haslevangen" }] });
    await run();
    eq([venueOf("host-2027-09-01"), venueCount()], ["vinslottet", 2], "AK2: a day under another name, at the one place the rejected venue was seen, goes to the kept venue");
  });
  // A venue a person confirmed keeps its days, also when it could not be linked.
  for (const [why, confirmed] of [
    ["another postcode", [{ postal: "6200" }]],
    ["two active twins", [{ postal: "6260" }, { postal: "6260" }]],
    ["a place without a page", [{ city: "Oslo" }]],
  ] as Array<[string, Partial<Row>[]]>) {
    await story(async () => {
      addVenue({ id: "nei", name: "Digernes", type: "bm_venue", status: "rejected", meta: { locations: ["Digerneset"] } });
      confirmed.forEach((c, i) => addVenue({ id: `ja-${i}`, name: "Digernes", type: "bm_venue", status: "confirmed", ...c }));
      serve({ days: [{ slug: "digernes-2027-05-15", name: "Digernes", location: "Digerneset", place: DIGERNES }] });
      const r = await run();
      eq([venueOf("digernes-2027-05-15"), r.errors], ["ja-0", []], `confirmed: keeps its days beside a rejected one of the same name (${why})`);
    });
  }

  // ── A venue that is another place never gets the day ──
  await story(async () => {
    const torgA: Place = { ...LENA, slug: "torget-lena", name: "Torget" };
    const torgB: Place = { ...VINSLOTTET, slug: "torget-oslo", name: "Torget" };
    const bonde: Place = { ...KAUPANGER, slug: "bondetorget", name: "Bondetorget" };
    addVenue({ id: "torg-lena", name: "Torget", city: "Lena", meta: { bm_place_slug: "torget-lena" }, address: "x", postal: "2850" });
    addVenue({ id: "bonde-lena", name: "Bondetorget Lena", city: "Lena", meta: { bm_place_slug: "lena" }, address: "x", postal: "2850" });
    serve({ places: [torgA, torgB, bonde, LENA], days: [
      { slug: "torget-2027-05-15", name: "Torget", location: "Torget", place: torgB },
      { slug: "bonde-2027-05-15", name: "Bondetorget", location: "Bondetorget", place: bonde },
      { slug: "torget-2027-05-16", name: "Torget", location: "Torget", place: torgA },
    ] });
    await run();
    eq(["torget-2027-05-15", "bonde-2027-05-15"].map((d) => agent(venueOf(d)!).meta.bm_place_slug), ["torget-oslo", "bondetorget"], "another place: the same name, and a name inside its name, are not enough");
    eq(venueOf("torget-2027-05-16"), "torg-lena", "another place: the venue gets the days of its own");
  });

  // ── AK3: winter ──
  await story(async () => {
    addVenue({ id: "bjerkreim", name: "Bjerkreimsmarken", city: "Vikeså", address: "Vikesågata 57", postal: "4389" });
    addVenue({ id: "digernes", name: "Bondens marked Digerneset", city: "Skodje", address: "Digernes Næringsområde 9", postal: "6260" });
    addVenue({ id: "ukjent", name: "Et sted uten side", city: "Voss", address: "Vangsgata 1", postal: "5700" });
    serve({});
    const r = await run();
    eq([r.notices, r.errors], [[NO_MARKET_DAYS_NOTICE], []], "AK3: the empty season is a message, not an error");
    eq([venueCount(), r.auto_created_bm_venue, r.fetched], [3, 0, 0], "AK3: no new venues");
    eq([agent("bjerkreim").meta.bm_place_slug, agent("digernes").meta.bm_place_slug, agent("ukjent").meta.bm_place_slug ?? null], ["bjerkreimsmarken", "digerneset", null], "AK3: name and postcode link a venue to its place");
    eq(r.places!.unresolved.map((u) => [u.agent_id, u.reason]), [["ukjent", "no_place_found"]], "AK3: one without a page is reported");
    check(!r.places!.links.some((l) => l.place_slug.startsWith("test-mp-")), "AK3: the source's own test rows are not places");
    const before = everything();
    const asked = serve({});
    await run();
    eq(everything() === before, true, "AK3: a second run changes nothing");
    check(!asked.some((u) => u.endsWith("/bjerkreimsmarken")), "AK3: and does not read the page of a venue that is complete", asked);
  });
  await story(async () => {
    serve({ markeder: "<html><body><p>Laster …</p></body></html>" });
    const r = await run();
    check(r.notices.length === 0 && /0 event slugs and no empty-season message/.test(r.errors.join()), "a list page without days and without the message is an error", r.errors);
    serve({ markeder: "<html><body><script>t(\"Ingen kommende markeder funnet.\")</script></body></html>" });
    check((await run()).notices.length === 0, "the message counts only when the page shows it");
    addVenue({ id: "lena", name: "Lena", city: "Lena" });
    serve({ places: [{ ...LENA, upcoming: 4 }] });
    const r3 = await run();
    check(r3.notices.length === 0 && /1 place page\(s\) report coming markets \(e\.g\. lena: 4\)/.test(r3.errors.join()), "an empty list while a place has coming markets is an error", r3.errors);
  });

  // ── Links: every doubt is no link ──
  await story(async () => {
    const near: Place = { ...VINSLOTTET, slug: "nabo", name: "Nabotorget", lat: 59.9275, lng: 10.7945 };
    addVenue({ id: "alene", name: "Bondetorget", city: "Koppang", address: "Kjemsjøveien 1", postal: "2480", lat: 61.5711, lng: 11.0502, precision: "address" });
    addVenue({ id: "to-naer", name: "Hasletorget", city: "Oslo", address: "Bøkkerveien 2", postal: "0579", lat: 59.927, lng: 10.794, precision: "address" });
    addVenue({ id: "sentrum", name: "Bygdetorget", city: "Lena", address: "Fakkelgata 1", postal: "2851", lat: 60.691, lng: 10.7712, precision: "address" });
    addVenue({ id: "grovt", name: "Skodjetorget", city: "Skodje", lat: 62.4936, lng: 6.6084, precision: "postal" });
    addVenue({ id: "annet-postnr", name: "Digerneset", city: "Oslo", address: "Storgata 1", postal: "0155" });
    addVenue({ id: "annen-by", name: "Gamlebyen i Fredrikstad", city: "Bergen" });
    addVenue({ id: "tvilling-1", name: "Bjerkreimsmarken", city: "Vikeså", postal: "4389" });
    addVenue({ id: "tvilling-2", name: "Bjerkreimsmarken", city: "Vikeså", postal: "4389" });
    serve({ places: [...ALL, near] });
    const r = await run();
    eq(r.places!.links.map((l) => [l.agent_id, l.place_slug, l.rule]), [["alene", "kaupangermart-n", "point"]], "only the venue with one place at its street address is linked");
    const why = Object.fromEntries(r.places!.unresolved.map((u) => [u.agent_id, u.reason]));
    eq([why["to-naer"], why["sentrum"], why["grovt"], why["annet-postnr"], why["annen-by"], why["tvilling-1"], why["tvilling-2"]],
      ["several_places", "point_is_town_centre", "no_place_found", "postcode_disagrees", "city_disagrees", "several_venues_same_place", "several_venues_same_place"], "the others are reported with their reason");
  });

  await story(async () => {
    addVenue({ id: "har", name: "Digernes Handelspark", city: "Skodje", address: "Digernes Næringsområde 9", postal: "6260", meta: { bm_place_slug: "digerneset" } });
    addVenue({ id: "vil-ha", name: "Digerneset", city: "Skodje", address: "Digernes Næringsområde 9", postal: "6260" });
    addVenue({ id: "ski", name: "Ski", city: "Ski" });
    addVenue({ id: "lena-1", name: "Lena", city: "Lena", address: "x", postal: "2850", meta: { bm_place_slug: "lena" } });
    addVenue({ id: "lena-2", name: "Lena torg", city: "Lena", address: "x", postal: "2850", meta: { bm_place_slug: "lena" } });
    addVenue({ id: "lena-3", name: "Lena", city: "Lena", address: "x", postal: "2850" });
    serve({ places: [...ALL, { slug: "skien", name: "Skien", street: "Landmannstorget 1", city: "SKIEN", postal: "3724" }], days: [{ slug: "ski-2027-05-15", name: "Vårmarked", location: "Ski" }] });
    const r = await run();
    eq(r.places!.links.map((l) => l.agent_id), ["har"], "one place, one venue: neither a second venue nor two stored twins are linked");
    eq(r.places!.unresolved.map((u) => [u.agent_id, u.reason]).sort(), [["lena-1", "several_venues_same_place"], ["lena-2", "several_venues_same_place"], ["lena-3", "place_has_another_venue"], ["ski", "no_place_found"], ["vil-ha", "place_has_another_venue"]], "one place, one venue: each is reported");
    eq([agent("ski").address, venueOf("ski-2027-05-15")], [null, "ski"], "Ski does not get Skien's address, and keeps its market day");
  });

  // ── Addresses ──
  await story(async () => {
    addVenue({ id: "tom", name: "Gamlebyen i Fredrikstad", city: null });
    addVenue({ id: "feil", name: "Digerneset", city: "Skodje", ...WRONG, lat: 61.5, lng: 5.7, precision: "address" });
    addVenue({ id: "feil-uten-side", name: "Et sted uten side", city: "Voss", ...WRONG, lat: 61.5, lng: 5.7, precision: "address" });
    addVenue({ id: "annen", name: "Vinslottet på Hasle", city: "Oslo", address: "Haslevangen 16", postal: "0579" });
    addVenue({ id: "halv", name: "Kaupangermart´n", city: "Koppang", address: "Storgata 5" });
    serve({});
    const r = await run();
    eq([agent("tom").address, agent("tom").postal_code, agent("tom").city], ["Kongens torv", "1632", "Gamle Fredrikstad"], "address: empty fields are filled from the place");
    eq([agent("feil").address, agent("feil").postal_code, agent("feil").lat, agent("feil").geo_precision], ["Digernes Næringsområde 9", "6260", null, null], "address: the known wrong one is replaced, and its point goes with it");
    eq([agent("feil-uten-side").address, agent("feil-uten-side").postal_code, agent("feil-uten-side").lat], [null, null, null], "address: it is emptied where there is no place to read");
    eq([agent("annen").address, agent("annen").postal_code], ["Haslevangen 16", "0579"], "address: another address is left alone");
    eq([agent("halv").address, agent("halv").postal_code], ["Storgata 5", null], "address: a street is not given another street's postcode");
    eq(audit("feil").map((a) => [a.field_name, a.old_value, a.new_value, a.changed_by]), [["address", "Berrvellene 7", "Digernes Næringsområde 9", "system"], ["postal_code", "6817", "6260", "system"]], "address: old and new value are written down");
    check(/old lat=61\.5 lng=5\.7 geo_precision=address/.test(audit("feil")[0].notes), "address: so is the old point", audit("feil")[0].notes);
    eq(r.places!.address_changes.length, 7, "address: the answer lists every change");
    const before = everything();
    await run();
    eq(everything() === before, true, "address: a second run changes nothing");
  });
  await story(async () => {
    addVenue({ id: "uten-postnr", name: "Digerneset", city: "Skodje", address: "Digernes Næringsområde 9", lat: 62.4937, lng: 6.6085, precision: "address" });
    addVenue({ id: "grovt-punkt", name: "Kaupangermart´n", city: "Koppang", address: "Kjemsjøveien 1", lat: 61.57, lng: 11.05, precision: "city" });
    addVenue({ id: "annet-postnr", name: "Gamlebyen i Fredrikstad", city: "Fredrikstad", postal: "1601", meta: { bm_place_slug: "gamlebyen-i-fredrikstad" } });
    serve({});
    await run();
    eq([agent("uten-postnr").postal_code, agent("uten-postnr").lat, agent("uten-postnr").geo_precision], ["6260", 62.4937, "address"], "address: a missing postcode beside the same street keeps the exact point");
    eq([agent("grovt-punkt").postal_code, agent("grovt-punkt").lat], ["2480", null], "address: a rough point is placed again");
    eq([agent("annet-postnr").address, agent("annet-postnr").postal_code], [null, "1601"], "address: a postcode is not given another postcode's street");
  });
  await story(async () => {
    const lock = { address: { locked: true } };
    addVenue({ id: "kept", name: "Bjerkreimsmarken", type: "bm_venue", status: "confirmed", city: "Vikeså", address: "Vikesågata 57", postal: "4389" });
    addVenue({ id: "dup", name: "Bjerkreimsmarknaden", type: "bm_venue", status: "rejected", meta: { locations: ["Bjerkreimsmarken"] }, curated: lock });
    addVenue({ id: "venter", name: "Kaupangermart´n", type: "bm_venue", status: "pending_review", city: "Koppang", meta: { locations: ["Kaupangermart´n"] }, curated: lock });
    const before = ["dup", "venter"].map(agent);
    serve({ days: [{ slug: "k-2027-05-15", name: "Kaupangermart´n", location: "Koppang torg", place: KAUPANGER }] });
    const r = await run();
    eq([["dup", "venter"].map(agent), r.places!.duplicates, venueOf("k-2027-05-15")], [before, [], "venter"], "owner: a locked row is neither made a duplicate nor given the places seen, and still gets its day");
  });
  await story(async () => {
    addVenue({ id: "eier", name: "Digerneset", city: "Skodje", ...WRONG, claimed: true });
    addVenue({ id: "laast", name: "Lena", city: null, curated: { about: { locked: true } } });
    addVenue({ id: "uleselig", name: "Kaupangermart´n", city: null, curated: "{ikke json" });
    addVenue({ id: "for-haand", name: "Gamlebyen i Fredrikstad", city: "Fredrikstad", ...WRONG });
    getDb().prepare("INSERT INTO agent_knowledge_audit (id, agent_id, field_name, old_value, new_value, changed_by, changed_at, notes) VALUES ('a1', 'for-haand', 'address', 'Storgata 1', 'Berrvellene 7', 'admin', datetime('now'), 'content-correction-2026-12-01')").run();
    const rows = ["eier", "laast", "uleselig"];
    const before = rows.map(agent);
    serve({ days: [{ slug: "skodje-2027-05-15", name: "Vårmarked", location: "Digerneset", place: DIGERNES }] });
    const r = await run();
    eq(rows.map(agent), before, "owner: a claimed, a locked and an unreadable row are not written at all");
    eq(r.places!.untouched.map((u) => [u.agent_id, u.reason]), [["eier", "owner_claimed"], ["laast", "owner_locked"], ["uleselig", "owner_lock_unreadable"]], "owner: each is reported with its reason");
    eq(venueOf("skodje-2027-05-15"), "eier", "owner: the owner's venue still gets its market days");
    eq([agent("for-haand").address, agent("for-haand").postal_code], ["Berrvellene 7", "1632"], "a value a person set by hand stays, the other field is put right");
  });
  await story(async () => {
    addVenue({ id: "feil", name: "Digerneset", city: "Skodje", ...WRONG });
    setEnrichmentWritePause(getDb(), { vertical: "rfb", enabled: true, reason: "test", set_by: "test" } as any);
    serve({});
    const dry = await run({ dryRun: true });
    eq([dry.places!.address_changes.length, dry.notices.some((n) => /skrivepause: 2 adresserettinger ville ikke/.test(n))], [2, true], "write pause: a dry run shows the changes and says that they would not be written");
    const r = await run();
    eq([agent("feil").address, r.places!.address_changes.length], ["Berrvellene 7", 0], "write pause: no address is changed");
    check(r.notices.some((n) => /skrivepause: 2 adresserettinger/.test(n)), "write pause: the answer says so", r.notices);
    eq(agent("feil").meta.bm_place_slug, "digerneset", "write pause: the link is not producer content, and is kept");
  });

  // ── Dry run ──
  await story(async () => {
    addVenue({ id: "kept", name: "Bjerkreimsmarken", type: "bm_venue", status: "confirmed", city: "Vikeså", postal: "4389" });
    addVenue({ id: "dup", name: "Bjerkreimsmarknaden", type: "bm_venue", status: "rejected", meta: { locations: ["Bjerkreimsmarken"] } });
    addVenue({ id: "feil", name: "Digerneset", city: "Skodje", ...WRONG });
    addVenue({ id: "venter", name: "Kaupangermart´n", type: "bm_venue", status: "pending_review", meta: { locations: ["Kaupangermart´n"] } });
    const days: Day[] = [
      { slug: "a-2027-05-15", name: "Bjerkreimsmarknaden", location: "Bjerkreim", place: BJERKREIM },
      { slug: "b-2027-05-15", name: "Slottsmarked", location: "Vinslottet på Hasle", place: VINSLOTTET },
      { slug: "c-2027-05-16", name: "Sommermarked", location: "Hasle", place: VINSLOTTET },
      { slug: "d-2027-05-16", name: "Kaupangermart´n", location: "Kaupangermart´n", place: KAUPANGER },
    ];
    serve({ days });
    const before = everything();
    const dry = await run({ dryRun: true });
    eq(everything() === before, true, "dry run: nothing is written");
    eq([dry.dry_run, dry.upserted, dry.places!.duplicates.length, dry.places!.address_changes.length], [true, 0, 1, 6], "dry run: links and addresses are in the plan");
    eq(dry.planned_new_venues, [{ name: "Slottsmarked", place_slug: "vinslottet-pa-hasle" }], "dry run: one new venue for two days at one place");
    eq(dry.planned_events!.map((e) => e.agent_id), ["kept", "new:slottsmarked", "new:slottsmarked", "venter"], "dry run: where each day would go");

    const real = await run();
    eq(venueCount(), 5, "real run: the one venue of the plan is made");
    const made = venueOf("b-2027-05-15");
    eq(days.map((d) => venueOf(d.slug)), ["kept", made, made, "venter"], "real run: the days go where the plan said");
    eq([real.places!.address_changes.length, real.planned_events ?? null, real.planned_new_venues ?? null], [6, null, null], "real run: the same address changes, and no plan fields");
  });

  // Correcting stored times reads the source's own pages, by its own fetch.
  await story(async () => {
    const slug = "digerneset-2027-05-15";
    const lokallag: Record<string, string> = {
      "/lokallag": `<a href="/lokallag/more-og-romsdal"><p class="font-semibold leading-tight line-clamp-1">Møre og Romsdal</p></a>`,
      "/lokallag/more-og-romsdal": `<a href="/markeder/${slug}"><p class="text-base font-bold text-muted-foreground">11:00<!-- --> – <!-- -->16:00</p><h3 class="font-semibold tracking-tight line-clamp-1 text-lg">Digerneset</h3><span class="line-clamp-1">Digerneset, SKODJE</span></a>`,
    };
    addVenue({ id: "digernes", name: "Digerneset", city: "Skodje", address: "Digernes Næringsområde 9", postal: "6260" });
    serve({ days: [{ slug, name: "Digerneset", location: "Digerneset", place: DIGERNES }] });
    await run();
    const start = () => (getDb().prepare("SELECT start_at FROM bm_market_events WHERE event_slug = ?").get(slug) as { start_at: string }).start_at;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown) => {
      const page = lokallag[String(input).slice(HOST.length)];
      return page ? new Response(page) : new Response("ikke funnet", { status: 404 });
    }) as typeof fetch;
    try {
      const before = everything();
      const dry = await run({ dryRun: true, correctTimes: true });
      eq([dry.event_times_corrected, everything() === before], [1, true], "dry run: a wrong time is counted, not corrected");
      const real = await run({ correctTimes: true });
      eq([real.event_times_corrected, start().slice(11, 16)], [1, "11:00"], "real run: it is corrected");
    } finally { globalThis.fetch = realFetch; }
  });

  // ── A run writes everything or nothing ──
  await story(async () => {
    addVenue({ id: "bjerkreim", name: "Bjerkreimsmarken", city: "Vikeså", address: "Vikesågata 57", postal: "4389" });
    addVenue({ id: "feil", name: "Digerneset", city: "Skodje", ...WRONG });
    getDb().exec("CREATE TRIGGER stopp BEFORE UPDATE ON agent_knowledge BEGIN SELECT RAISE(ABORT, 'stopp'); END");
    serve({ days: [{ slug: "x-2027-05-15", name: "Nytt marked", location: "Et nytt sted" }] });
    const before = everything();
    const error = await run().then(() => null, (e) => String(e?.message ?? e));
    eq([/stopp/.test(error ?? ""), everything() === before], [true, true], "a run that fails halfway leaves nothing behind");
  });

  // ── When the source does not answer ──
  await story(async () => {
    addVenue({ id: "feil", name: "Digerneset", city: "Skodje", ...WRONG });
    const days: Day[] = [{ slug: "x-2027-05-15", name: "Nytt marked", location: "Et nytt sted" }];
    const before = everything();
    serve({ days, broken: ["/markedsplasser"] });
    const r = await run();
    check(/place list failed, nothing written: HTTP 500/.test(r.errors.join()), "no place list: the run says so", r.errors);
    eq([everything() === before, r.places], [true, null], "no place list: nothing is written, no venue is made");
    serve({ days, markedsplasser: placeListingHtml([LENA], 285) });
    await run();
    eq(everything() === before, true, "half a place list: nothing is written");
    serve({ broken: ["/markeder"] });
    check(/fetchEventSlugs failed: HTTP 500/.test((await run()).errors.join()) && everything() === before, "no market list: nothing is written");

    serve({ broken: ["/markedsplasser/digerneset"] });
    const r4 = await run();
    check(/place page digerneset skipped: HTTP 500/.test(r4.errors.join()), "one place page down: it is reported", r4.errors);
    eq([agent("feil").address, r4.places!.unresolved.map((u) => u.reason)], [null, ["place_page_not_read"]], "one place page down: the wrong address goes, and the venue is not linked yet");
    serve({});
    await run();
    eq([agent("feil").address, agent("feil").postal_code, agent("feil").meta.bm_place_slug], ["Digernes Næringsområde 9", "6260", "digerneset"], "the page is back: the next run links the venue and fills the right address");
  });
  await story(async () => {
    for (const p of [BJERKREIM, DIGERNES, LENA]) addVenue({ id: p.slug, name: p.name, meta: { bm_place_slug: p.slug }, city: "x", address: "x", postal: "0001" });
    serve({ places: [KAUPANGER, VINSLOTTET, LENA] });
    const before = everything();
    const r = await run();
    check(/lacks 2 of 3 places we know/.test(r.errors.join()) && everything() === before, "a place list without most places we know is refused", r.errors);
    serve({ places: [KAUPANGER, DIGERNES, LENA] });
    const r2 = await run();
    eq(r2.places!.unresolved.map((u) => [u.agent_id, u.reason]), [["bjerkreimsmarken", "place_gone_from_list"]], "one place gone from the list is reported");
    eq(agent("bjerkreimsmarken").meta.bm_place_slug, "bjerkreimsmarken", "and its venue keeps its link");
  });

  // ── The admin routes ──
  await story(async () => {
    const prevKey = process.env.ADMIN_KEY;
    process.env.ADMIN_KEY = "test-key";
    const app = express();
    app.use(express.json());
    app.use("/admin/bm-events", (await import("../routes/admin-bm-events")).default);
    const server = app.listen(0);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/admin/bm-events`;
      const post = async (path: string, body?: object, key: string | null = "test-key") => {
        const res = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...(key ? { "x-admin-key": key } : {}) }, body: JSON.stringify(body ?? {}) });
        return { status: res.status, body: (await res.json()) as any };
      };
      addVenue({ id: "kept", name: "Vinslottet på Hasle", type: "bm_venue", status: "confirmed" });
      addVenue({ id: "dup", name: "Vinslottet", type: "bm_venue", status: "pending_review" });
      addVenue({ id: "off", name: "Gammelt torg", type: "bm_venue", status: "rejected" });
      // No market days: a default run reads stored times from the source by its own fetch only when there are some.
      serve({});
      eq((await fetch(`${base}/scrape`, { method: "POST", headers: { "x-admin-key": "test-key" } })).status, 200, "route: a call without a body runs");
      serve({ days: [{ slug: "vinslottet-2027-05-15", name: "Vinslottet", location: "Hasle" }] });

      eq((await post("/scrape", { dryRun: true }, null)).status, 403, "route: the key is needed");
      const before = everything();
      for (const bad of ["true", 1, null]) eq((await post("/scrape", { dryRun: bad })).status, 400, `route: dryRun ${JSON.stringify(bad)} is refused, not run`);
      for (const q of ["?dryRun=1", "?dryRun=true", "?dry_run=1&async=1"]) eq((await post(`/scrape${q}`)).status, 400, `route: ${q} is refused, not run`);
      eq([(await post("/scrape", { dry_run: true })).status, everything() === before], [400, true], "route: so is dry_run in the body, and nothing is written");
      const untyped = await fetch(`${base}/scrape`, { method: "POST", headers: { "x-admin-key": "test-key", "content-type": "application/x-www-form-urlencoded" }, body: JSON.stringify({ dryRun: true }) });
      eq([untyped.status, everything() === before], [415, true], "route: a body that is not sent as JSON is refused, not run without its dryRun");
      const dry = await post("/scrape", { dryRun: true, correctTimes: false });
      eq([dry.status, dry.body.dry_run, everything() === before], [200, true, true], "route: a dry run answers with the plan and writes nothing");

      for (const bad of ["dup", "off", "finnes-ikke", "", 7]) eq((await post("/venues/dup/reject", { duplicate_of: bad })).status, 400, `reject: duplicate_of ${JSON.stringify(bad)} is refused`);
      eq(agent("dup").agent_review_status, "pending_review", "reject: a refused call changes nothing");
      const ok = await post("/venues/dup/reject", { duplicate_of: "kept" });
      eq([ok.status, ok.body.duplicate_of, agent("dup").agent_review_status, agent("dup").merged_into, resolveKeptVenue(getDb(), "dup")], [200, "kept", "rejected", "kept", "kept"], "reject: with the venue it is a duplicate of");
      await run();
      eq([venueOf("vinslottet-2027-05-15"), venueCount()], ["kept", 3], "reject: its next market day goes there, and no venue is made");
      eq((await post("/venues/dup/confirm")).status, 200, "confirm: a rejected venue can be confirmed");
      eq([agent("dup").is_active, agent("dup").merged_into, agent("dup").meta.duplicate_of ?? null], [1, null, null], "confirm: it is its own place again");
      eq([(await post("/venues/off/reject")).status, agent("off").merged_into], [200, null], "reject: without a duplicate, as before");
    } finally {
      server.close();
      if (prevKey === undefined) delete process.env.ADMIN_KEY; else process.env.ADMIN_KEY = prevKey;
    }
  });

  return out;
}

if (require.main === module) {
  runBmMarketPlacesTests({ log: true }).then((r) => {
    console.log(`\nbm-market-places: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log(f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
