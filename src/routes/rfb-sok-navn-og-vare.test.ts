/**
 * rfb-sok-navn-og-vare.test.ts — A2A dev-request
 * 2026-12-25-rfb-sok-navn-ved-siden-av-vare: «brakstad kjøtt» gives H. Brakstad
 * Eftf. first and the other butchers after, the same on every surface: MCP
 * lokal_search, /sok, GET /api/marketplace/search and POST /a2a.
 *
 * In-memory DB with the production schema (restored in finally), geocoder
 * offline, no network.
 *
 * Exported runRfbSokNavnOgVareTests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-sok-navn-og-vare.test.ts
 */

import { EventEmitter } from "node:events";
import type { Seed } from "./rfb-kategorietiketter-ikke-tilbud.test";
import { captureTools, enterFixtures, namesIn, textOf } from "./rfb-sok-ukjente-ord-bakeri-sted.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const BERGEN = [60.393, 5.324, "Bergen"] as const, HAMAR = [60.7945, 11.068, "Hamar"] as const;

let n = 0;
function seed(name: string, [lat, lng, city]: readonly [number, number, string], category: string, product: string): Seed {
  return {
    id: `2e000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, name, lat, lng, city, categories: [category],
    products: [{ name: product, category }], catalog: [{ name: product, priceNok: 50, category }],
  };
}

const SEEDS: Seed[] = [
  seed("Bergslammet", BERGEN, "meat", "Lammelår"),
  seed("Fanaviltet", BERGEN, "meat", "Hjortestek"),
  seed("Askøysvinet", BERGEN, "meat", "Koteletter"),
  seed("Hamarstorfeet", HAMAR, "meat", "Entrecote"),
  seed("H. Brakstad Eftf — Godvik", BERGEN, "meat", "Pinnekjøtt"),
  // Named, but in another category
  seed("Ullgris Setesdal", [58.83, 7.8, "Bygland"], "market", "Henting"),
  // In more names than three
  ...["Nord", "Sør", "Øst", "Vest"].map((w) => seed(`Solbakken ${w}`, HAMAR, "eggs", "Egg")),
  // A word that is a product too
  seed("Delikatesse Hansen", HAMAR, "bakery", "Kringle"),
  seed("Sjømathjørnet", BERGEN, "fish", "Delikatesse av sei"),
  seed("Fjordsilda", BERGEN, "fish", "Sild"),
];

const SURFACES = ["mcp", "sok", "api", "a2a"] as const;
type Surface = (typeof SURFACES)[number];

let ipSeq = 0;
/** One request through router.handle(); the JSON body of the answer. */
function call(router: any, method: "GET" | "POST", path: string, query: Record<string, string>, body?: unknown): Promise<any> {
  return new Promise((resolve) => {
    ipSeq++;
    const ip = `10.129.${Math.floor(ipSeq / 250)}.${ipSeq % 250}`;
    const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "curl/8.5.0" };
    const req: any = {
      method, url: path, originalUrl: path, path, query, headers, body, ip, socket: { remoteAddress: ip },
      get: (name: string) => headers[name.toLowerCase()], header: (name: string) => headers[name.toLowerCase()],
    };
    const res: any = Object.assign(new EventEmitter(), { statusCode: 200, locals: {} });
    for (const m of ["setHeader", "header", "set", "vary", "type", "append"]) res[m] = () => res;
    res.getHeader = () => undefined;
    res.status = (code: number) => { res.statusCode = code; return res; };
    res.json = res.send = (payload: unknown) => { resolve(payload); return res; };
    router.handle(req, res, (err?: unknown) => resolve({ error: String(err ?? "no route") }));
  });
}

export async function runRfbSokNavnOgVareTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const print = console.log;
  const same = (actual: unknown, expected: unknown, label: string): void => {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    if (a === e) { passed++; if (log) print(`  ✓ ${label}`); return; }
    failed++;
    failures.push(`${label} (expected ${e}, got ${a})`);
    if (log) print(`  ✗ ${label} (expected ${e}, got ${a})`);
  };

  const fixtures = enterFixtures(SEEDS);
  console.log = () => { /* silence module chatter */ };
  const { a2aConversationCap } = require("../services/a2a-traffic-classifier") as typeof import("../services/a2a-traffic-classifier");
  a2aConversationCap.reset();
  try {
    const { marketplaceRegistry, nameWrittenOtherwise, PRODUCT_CATEGORY_KEYWORDS } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    (marketplaceRegistry as any)._agentsCache = null;
    const { SHOP_WORDS } = require("../services/search-intent/rfb-filler-words") as typeof import("../services/search-intent/rfb-filler-words");
    const { runSokSearch } = require("../services/rfb-sok-search") as typeof import("../services/rfb-sok-search");
    const apiRouter = (require("./marketplace") as any).default;
    const a2aRouter = (require("./a2a") as any).default;
    const tools = captureTools();
    const on: Record<Surface, (q: string) => Promise<string[]>> = {
      mcp: async (q) => namesIn(textOf(await tools.get("lokal_search")!({ query: q, limit: 20 }))),
      sok: async (q) => (await runSokSearch({ q, coords: null, radiusKm: 30, heleNorge: false, trackDiscovery: false })).results.map((x: any) => x.agent.name),
      api: async (q) => ((await call(apiRouter, "GET", "/search", { q, limit: "20" })).results ?? []).map((x: any) => x.agent.name),
      a2a: async (q) => {
        const r = await call(a2aRouter, "POST", "/a2a", {}, { jsonrpc: "2.0", method: "message/send", id: "g", params: { message: { role: "user", parts: [{ kind: "text", text: q }] } } });
        return (r?.result?.artifacts?.[0]?.parts?.[0]?.data?.agents ?? []).map((x: any) => x.agent.name);
      },
    };
    // 1. The producer the other word names comes first, and the rest of the butchers stay
    for (const s of SURFACES) {
      const got = await on[s]("brakstad kjøtt");
      same([got[0], [...got].sort()], ["H. Brakstad Eftf — Godvik", ["Askøysvinet", "Bergslammet", "Fanaviltet", "H. Brakstad Eftf — Godvik", "Hamarstorfeet"]], `1: «brakstad kjøtt» [${s}]`);
      same((await on[s]("brakstad kjøtt Bergen"))[0], "H. Brakstad Eftf — Godvik", `1b: with its place [${s}]`);
      same((await on[s]("kjøtt brakstad åpningstider"))[0], "H. Brakstad Eftf — Godvik", `1c: the words the other way round [${s}]`);
      same((await on[s]("ullgris kjøtt"))[0], "Ullgris Setesdal", `1d: also when it is in another category [${s}]`);
    }
    // 2. A place still counts
    same((await on.mcp("brakstad kjøtt Hamar")).includes("H. Brakstad Eftf — Godvik") && (await on.mcp("brakstad kjøtt Hamar"))[0] !== "Hamarstorfeet", false, "2: not first in a town it is not in");
    // 3. No name
    same((await on.mcp("solbakken kjøtt")).filter((x) => x.startsWith("Solbakken")), [], "3: a word of more than three names");
    same((await on.mcp("fisk og delikatesse"))[0], "Sjømathjørnet", "3b: a word that is a product");
    same((await on.mcp("xyzzy kjøtt")).length, 5, "3c: a word of nothing");
  } catch (err) {
    failed++;
    failures.push("unexpected error: " + String((err as Error)?.stack ?? err));
  } finally {
    console.log = print;
    a2aConversationCap.reset();
    fixtures.restore();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbSokNavnOgVareTests({ log: true }).then((r) => {
    console.log(`rfb-sok-navn-og-vare: ${r.passed} passed, ${r.failed} failed`);
    for (const f of r.failures) console.log("  FAIL " + f);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
