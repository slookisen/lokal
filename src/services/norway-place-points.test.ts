/**
 * norway-place-points.test.ts — A2A dev-request
 * 2026-12-23-rfb-stedsoppslag-velger-feil-by-ved-like-navn: a place search uses
 * the official place that has the name, not the first settlement or producer
 * with it. Also the look-ups behind GET /geocode, lokal_geocode and
 * lokal_find_offers' `near` (geocode()) and a search text (extractAndGeocode()).
 *
 * Exported runNorwayPlacePointsTests({log}) -> TestSummary; wired into
 * tests/test.ts. Standalone: npx tsx src/services/norway-place-points.test.ts
 */

import * as fs from "fs";
import * as path from "path";
import { __clearGeocodeCacheForTesting, __setGeocodingFetchForTesting, geocodingService } from "./geocoding-service";
import { haversineDistanceKm } from "./geo-distance";
import { placeAreaIn, placeNameParts, placePoint, settledPlaceIn } from "./norway-place-points";
import { kommuner2024, officialPoststedKommuner } from "./norway-postnummer";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

/** The place asked for, a point in it, and the area it must lie within (km). */
const PLACES: ReadonlyArray<[typed: string, lat: number, lng: number, withinKm: number]> = [
  // AK1, AK4: names several places share. Before, the first settlement or producer with the name.
  ["Sandvika", 59.891, 10.525, 5], ["Høvik", 59.898, 10.58, 5], ["Gjerdrum", 60.08, 11.03, 8], ["Rolvsøy", 59.27, 11.0, 5],
  ["Åsen", 63.61, 11.05, 6], ["Straume", 60.36, 5.12, 6], ["Gravdal", 68.12, 13.55, 6], ["Ask", 60.48, 5.2, 6], ["Hellvik", 58.49, 5.85, 6],
  ["Leikanger", 61.18, 6.85, 8], ["Brekke", 61.02, 5.45, 12], ["Flå", 60.43, 9.47, 12], ["Åkra", 59.8, 6.05, 12], ["Godøya", 62.47, 6.0, 5],
  ["Hemnes", 66.1, 13.7, 15], ["Hemnes, Akershus", 59.69, 11.46, 8], ["Sørum", 60.0, 11.26, 12], ["Nesodden", 59.84, 10.66, 10], ["Herøy", 62.33, 5.66, 10], ["Os", 60.19, 5.47, 6],
  ["Nes", 60.12, 11.47, 12], ["Bø", 59.41, 9.07, 6], ["Sande", 59.59, 10.21, 6], ["Kvaløya", 69.68, 18.85, 15], ["Valle", 59.21, 7.53, 8],
  // Known to Kartverket's place names only as something that is no settlement, or not at all.
  ["Haslum", 59.915, 10.56, 4], ["Eidsberg", 59.5, 11.3, 6], ["Hosle", 59.93, 10.57, 4], ["Eiksmarka", 59.95, 10.62, 4], ["Gardermoen", 60.19, 11.1, 6],
  ["Hafrsfjord", 58.95, 5.65, 5], ["Knapstad", 59.61, 11.05, 5],
  // The kommuner AK2 names, and one of the same name as a farm.
  ["Frøya", 63.72, 8.6, 25], ["Sunndal", 62.67, 8.55, 12], ["Tysnes", 60.0, 5.55, 12], ["Flakstad", 68.1, 13.2, 15],
  // Another spelling, the area behind the name, the country, a postnummer, an address.
  ["Hovik", 59.898, 10.58, 5], ["Aas", 59.66, 10.79, 5], ["Stoeren", 63.04, 10.29, 6], ["Sandvika, Bærum", 59.891, 10.525, 5],
  ["Sandvika i Bærum", 59.891, 10.525, 5], ["Sandvika, Baerum, Norway", 59.891, 10.525, 5], ["Sandvika Norway", 59.891, 10.525, 5], ["1337", 59.891, 10.525, 5],
  ["1337 Sandvika", 59.891, 10.525, 5], ["Storgata 1, 1337 Sandvika", 59.891, 10.525, 5], ["Bergen, Norge", 60.39, 5.32, 3],
  ["Herøy, Nordland", 65.98, 12.28, 10], ["Herøy (Møre og Romsdal)", 62.33, 5.66, 10], ["Våler, Østfold", 59.49, 10.86, 10], ["Våler, Innlandet", 60.67, 11.84, 10],
  ["Frogner, Lillestrøm", 60.02, 11.11, 5], ["Frogner, Akershus", 60.02, 11.11, 5], ["Frogner", 59.92, 10.71, 3], ["2000", 59.95, 11.05, 5],
  ["Os i Østerdalen", 62.49, 11.22, 6], ["Bø, Vesterålen", 68.7, 14.55, 15], ["Grünerløkka, Oslo", 59.92, 10.76, 3], ["Toten", 60.67, 10.8, 1],
];

/** A search text and the place it is read as: a point, or null for no place. */
const TEXTS: ReadonlyArray<[text: string, place: [lat: number, lng: number, withinKm: number] | null]> = [
  // A comma lists places or goods: the first town stands.
  ["farm shops in Oslo, Bergen, Trondheim", [59.91, 10.75, 8]],
  ["egg i Førde, Florø, Måløy", [61.45, 5.85, 8]],
  ["lam i Trondheim, sylte og ribbe", [63.43, 10.4, 8]],
  ["fisk i Bergen, torsken må være fersk", [60.39, 5.32, 8]],
  ["lamb in Oslo, bones for broth", [59.91, 10.75, 8]],
  // A town with a farm word behind it gives way only to a larger one.
  ["Trondheim gårdsbutikk sylte og ribbe", [63.43, 10.4, 8]],
  ["Førde gårdsutsalg torsken", [61.45, 5.85, 8]],
  // A village with «i» before it stands, unless another place has it too.
  ["egg i Fjellgrenda og sylte", [70.1, 28.5, 1]],
  ["egg i Fjellgrenda sender til Oslo", [70.1, 28.5, 1]],
  ["egg fra Fjellgrenda i Oslo", [59.91, 10.75, 8]],
  ["egg Sandvika", [59.891, 10.525, 5]],
  ["egg i Sandvika, Bærum", [59.891, 10.525, 5]],
  ["gårdsbutikk Bærum Sandvika", [59.891, 10.525, 5]],
  ["Where can I buy honey near Baerum?", [59.89, 10.53, 5]],
  ["honning Os i Østerdalen", [62.49, 11.22, 6]],
  ["honning i Os", [60.19, 5.47, 6]],
  ["bær Våler i Solør", [60.67, 11.84, 6]],
  ["kjøtt Herøy Nordland", [65.98, 12.28, 10]],
  ["fisk Bergen Fana", [60.26, 5.33, 6]],
  ["Bjørndal Oppdal", [62.6, 9.68, 6]],
  ["ost Bergen sentrum", [60.39, 5.32, 3]],
  ["brød Torshov Oslo", [59.94, 10.76, 3]],
  // Review of lokal#2001. Words side by side are no name together, and a word spelled like «Bønes» or «Gålå» is a word.
  ["kake for de minste i Trondheim", [63.43, 10.4, 5]],
  ["mat for de minste", null],
  ["her and there", null],
  ["beef bones Oslo", [59.91, 10.75, 5]],
  ["beef bones", null],
  ["gala apples Oslo", [59.91, 10.75, 5]],
  ["egg i Gala", [61.51, 9.78, 8]],
  ["fish tromso", [69.65, 18.96, 5]],
  ["cheese kabelvag", [68.21, 14.48, 6]],
  // A price or a year is no postal code; a postal code has its place beside it, or is the whole search.
  ["kjøttkasse 2000 kr Bergen", [60.39, 5.32, 5]],
  ["kjøtt under 2000 kr", null],
  ["2020 årgang sider", null],
  ["egg 1337 Sandvika", [59.891, 10.525, 5]],
  ["1337", [59.891, 10.525, 5]],
  // The text says which of several places with one name, also when the register has only the others.
  ["egg i Leirvik på Stord", [59.78, 5.5, 5]],
  ["egg i Leirvik", [59.78, 5.5, 5]],
  ["Ask i Gjerdrum", [60.07, 11.03, 5]],
  ["kjøtt Ask Gjerdrum", [60.07, 11.03, 5]],
  ["ost i Ask, Gjerdrum", [60.07, 11.03, 5]],
  ["egg i Ask", [60.48, 5.2, 6]],
  ["Kvam i Gudbrandsdalen", [61.7, 9.7, 8]],
  ["egg i Frogner i Lillestrøm", [60.02, 11.11, 5]],
  ["egg på Mo i Rana", [66.31, 14.14, 5]],
  ["honning i Bergen", [60.39, 5.32, 5]],
  ["ost Bodø Narvik", [67.28, 14.4, 5]],
  ["Bodø og Narvik i Nordland", [67.28, 14.4, 5]],
  ["Bærum, Sandvika", [59.891, 10.525, 5]],
  // A name with an official name in it, and a farm called what a place is called.
  ["Ny-Ålesund", [78.92, 11.93, 5]],
  ["Voll gård Trondheim", [63.43, 10.4, 5]],
  ["Bakkebygda Gard — Florø", [61.6, 5.03, 5]],
  ["finnes det egg nå", null],
  ["moden ost", null],
  ["sau og lam", null],
];

/** Settlements Kartverket has and the register lacks: name, kommune, point. */
const SETTLEMENTS: ReadonlyArray<[name: string, kommunenummer: string, lat: number, lng: number]> = [
  ["Leirvik", "4614", 59.78, 5.5], ["Ask", "3230", 60.07, 11.03], ["Ny-Ålesund", "2100", 78.92, 11.93],
];

/** Kartverket's answer for a name only it knows: a settlement called that, far from everything above. */
const STEDSNAVN_FAR_AWAY = (name: string) => ({
  navn: [{ navneobjekttype: "Tettsted", representasjonspunkt: { nord: 70.1, øst: 28.5 }, stedsnavn: [{ skrivemåte: name, navnestatus: "hovednavn" }] }],
});

export async function runNorwayPlacePointsTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const summary: TestSummary = { passed: 0, failed: 0, failures: [] };
  const check = (ok: boolean, label: string) => {
    if (ok) summary.passed++;
    else { summary.failed++; summary.failures.push(label); }
    if (opts.log) console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
  };
  const at = (r: { lat: number; lng: number } | null, lat: number, lng: number, withinKm: number) =>
    !!r && haversineDistanceKm(r.lat, r.lng, lat, lng) <= withinKm;
  const shown = (r: { name: string; lat: number; lng: number } | null) => (r ? `${r.name} ${r.lat}, ${r.lng}` : "no place");

  // ── The register ──
  const data = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data", "stedspunkt-2026.json"), "utf-8"));
  const poststeder = [...officialPoststedKommuner().keys()];
  const missing = poststeder.filter((p) => p !== "OPPLAND" && !placePoint(p));
  check(missing.length <= 1, `every official poststed has a point, but for one with no addresses (missing: ${missing.join(", ")})`);
  check(data.kommuner.length === 357, `every kommune has a point (${data.kommuner.length})`);
  const outside = [...data.poststeder, ...data.kommuner].filter(([, lat, lng, r]: number[]) => !(lat > 57.9 && lat < 71.3 && lng > 4.4 && lng < 31.3 && r >= 20 && r <= 30));
  // Svalbard is Norway too, north of the mainland.
  check(outside.every(([, lat]: number[]) => lat > 74), `every point is in Norway with a radius of 20 to 30 km (${JSON.stringify(outside).slice(0, 200)})`);
  check(/CC BY 4\.0/.test(data.meta.license) && /Kartverket/.test(data.meta.source), "the register names its source and licence");
  check(placePoint("Oppland") === null, "«Oppland» is the old fylke in a search, not the poststed");
  check(placePoint("as") === null && placePoint("ha") === null, "a two-letter ASCII spelling is an everyday word, not «Ås» or «Hå»");
  check(placePoint("Herøy")?.name === "Herøy (Møre og Romsdal)" && placePoint("Våler i Solør")?.name === "Våler i Solør",
    "a kommune name two kommuner share is shown with its fylke, a poststed in lower case");
  check(placePoint("Sandvika", placeAreaIn("Nordland")) === null, "a place that is not in the area asked for is no answer");
  check(settledPlaceIn("egg i Sandvika") === null, "one plain place in a text is left to the lookup word by word");
  check(JSON.stringify(placeNameParts("Storgata 1, N-1337 Sandvika, Norway")) === JSON.stringify(["Storgata 1", "Sandvika"]),
    `an address is taken apart without its postnummer and country (${JSON.stringify(placeNameParts("Storgata 1, N-1337 Sandvika, Norway"))})`);

  // ── The lookups, with Kartverket answering for every name it is asked about ──
  const asked: string[] = [];
  __setGeocodingFetchForTesting((async (url: any) => {
    const u = new URL(String(url));
    const name = u.searchParams.get("sok") ?? "";
    asked.push(`${u.pathname} ${name} ${u.searchParams.get("knr") ?? ""}`);
    const settlement = SETTLEMENTS.find(([n, nr]) => n.toLowerCase() === name.toLowerCase() && [null, nr].includes(u.searchParams.get("knr")));
    const body = u.pathname.includes("/sted") && settlement
      ? { navn: [{ navneobjekttype: "Tettsted", representasjonspunkt: { nord: settlement[2], øst: settlement[3] }, stedsnavn: [{ skrivemåte: settlement[0], navnestatus: "hovednavn" }] }] }
      : u.pathname.includes("/sted") && /^(bakkebygda|fjellgrenda)$/i.test(name) && !u.searchParams.get("knr") ? STEDSNAVN_FAR_AWAY(name)
      : u.pathname.includes("/sted") && name === "Lillevik" && u.searchParams.get("knr") === "3201"
        ? { navn: [{ navneobjekttype: "Grend", representasjonspunkt: { nord: 59.92, øst: 10.5 }, stedsnavn: [{ skrivemåte: name, navnestatus: "hovednavn" }] }] }
        : { navn: [], kommuner: [] };
    return { ok: true, status: 200, json: async () => body } as any;
  }) as typeof fetch);
  try {
    for (const [typed, lat, lng, withinKm] of PLACES) {
      __clearGeocodeCacheForTesting();
      const r = await geocodingService.geocode(typed);
      check(at(r, lat, lng, withinKm), `geocode(«${typed}») is within ${withinKm} km of ${lat}, ${lng} (${shown(r)})`);
    }
    check(asked.length === 0, `no official place asks Kartverket (${asked.slice(0, 5).join(" | ")})`);

    for (const [text, place] of TEXTS) {
      __clearGeocodeCacheForTesting();
      const r = await geocodingService.extractAndGeocode(text);
      check(place ? at(r, ...place) : r === null, `«${text}» is ${place ? `at ${place.join(", ")}` : "no place"} (${shown(r)})`);
    }

    // A name only Kartverket knows gives way to an official place far from it, and stands alone.
    __clearGeocodeCacheForTesting();
    const beside = await geocodingService.extractAndGeocode("egg Bakkebygda Sandvika");
    check(at(beside, 59.891, 10.525, 5), `«egg Bakkebygda Sandvika» is Sandvika, not a Bakkebygda in Finnmark (${shown(beside)})`);
    const alone = await geocodingService.extractAndGeocode("egg Fjellgrenda");
    check(at(alone, 70.1, 28.5, 1), `«egg Fjellgrenda» is still the settlement Kartverket has (${shown(alone)})`);

    // A small place with its kommune: Kartverket is asked in that kommune; if it knows none, the kommune is the answer.
    const small = await geocodingService.geocode("Lillevik, Bærum");
    check(at(small, 59.92, 10.5, 1), `«Lillevik, Bærum» is the Lillevik in Bærum (${shown(small)})`);
    const unknown = await geocodingService.geocode("Ukjentvika, Bærum");
    check(at(unknown, 59.89, 10.53, 3), `«Ukjentvika, Bærum» falls back to Bærum (${shown(unknown)})`);
    check((await geocodingService.geocode("1337"))?.name === "Sandvika", "a postal code answers with the place's name in lower case");
    check((await geocodingService.geocode("Norge")) === null, "the country is no point");
    check((await geocodingService.geocode("zzqx")) === null, "a name nobody knows is no place");

    // A long text costs no more than its first words.
    asked.length = 0;
    const started = Date.now();
    await geocodingService.extractAndGeocode("Sande Os Nes Herøy Våler ".repeat(1600));
    check(Date.now() - started < 1500, `40 000 characters of place names are read in ${Date.now() - started} ms`);

    // Kartverket down: a kommune is found by its number, never as a namesake.
    __setGeocodingFetchForTesting((async () => { throw new Error("down"); }) as unknown as typeof fetch);
    const prevError = console.error;
    console.error = () => { /* the lookups log that Kartverket is down */ };
    const wrong: string[] = [];
    try {
      const names = new Map(kommuner2024().map((k) => [k.kommunenummer, k.kommune]));
      for (const [nr, lat, lng] of data.kommuner) {
        __clearGeocodeCacheForTesting();
        const r = await geocodingService.geocodeKommune(names.get(nr), nr);
        if (!at(r, lat, lng, 50)) wrong.push(`${names.get(nr)} ${nr}: ${shown(r)}`);
      }
      __clearGeocodeCacheForTesting();
      check((await geocodingService.geocodeKommune("Herøy")) === null, "a name two kommuner share is no kommune without its number");
    } finally {
      console.error = prevError;
    }
    check(wrong.length === 0, `with Kartverket down every kommune is found by its number (${wrong.slice(0, 5).join(" | ")})`);
  } finally {
    __setGeocodingFetchForTesting(undefined);
    __clearGeocodeCacheForTesting();
  }
  return summary;
}

if (require.main === module) {
  runNorwayPlacePointsTests({ log: false }).then((s) => {
    console.log(`${s.passed} passed, ${s.failed} failed`);
    for (const f of s.failures) console.log("  FAIL " + f);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
