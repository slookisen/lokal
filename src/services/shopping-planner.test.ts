/**
 * shopping-planner.test.ts — shopping planner, slice S2: a list to a plan.
 *
 * planShopping() on the production schema in memory, and the REST route on a
 * local port. The road network is a fake; no request leaves the machine.
 *
 * Standalone: npx tsx src/services/shopping-planner.test.ts
 */
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";
import type { RouteProvider } from "./route-corridor-service";

export interface TestSummary { passed: number; failed: number; failures: string[] }

const HOME = { lat: 59.9, lng: 10.7 };

export async function runShoppingPlannerTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0, failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string): void => { if (cond) { passed++; if (opts.log) console.info(`  ✓ ${label}`); } else { failed++; failures.push(`✗ ${label}`); if (opts.log) console.info(`  ✗ ${label}`); } };
  const eq = (a: unknown, b: unknown, label: string): void => ok(JSON.stringify(a) === JSON.stringify(b), `${label} (expected ${JSON.stringify(b)}, got ${JSON.stringify(a)})`);

  const prevDb = __peekDbForTesting();
  const env = { ...process.env };
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  __setDbForTesting(db as any);
  const prevLog = console.log;
  const prevError = console.error;
  console.log = () => { /* quiet */ };
  let server: http.Server | undefined;
  try {
    __initSchemaForTesting(db as any);
    interface P { name: string; price?: number; availability?: string; source?: string }
    const add = (id: string, km: number, products: Array<string | P>, o: { precision?: string; delivery?: string; verified?: boolean; active?: boolean } = {}): void => {
      db.prepare(`
        INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, lat, lng, city, geo_precision, is_active, is_verified)
        VALUES (?, ?, 'test', 'test', ?, 'https://example.com', 'producer', ?, ?, ?, 'Testby', ?, ?, 0)
      `).run(id, `${id} gård`, `${id}@example.com`, `key-${id}`, HOME.lat + km / 111.19, HOME.lng, o.precision ?? "address", o.active === false ? 0 : 1);
      db.prepare("INSERT INTO agent_knowledge (agent_id, verification_status, phone, email, delivery_options) VALUES (?, ?, '22334455', ?, ?)")
        .run(id, o.verified === false ? "pending_verify" : "verified", `${id}@example.com`, o.delivery ? JSON.stringify([o.delivery]) : null);
      products.forEach((p, i) => {
        const x = typeof p === "string" ? { name: p } as P : p;
        db.prepare("INSERT INTO products (id, agent_id, name, name_norm, price_nok, availability, availability_source, availability_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))")
          .run(`${id}-${i}`, id, x.name, x.name.toLowerCase(), x.price ?? null, x.availability ?? "in_stock", x.source ?? "scraped");
      });
    };
    add("gront", 4, ["Poteter", { name: "Gulrøtter", price: 30 }, "Smørkniv av einer"]);
    add("meieri", 6, ["Hemsmør", "Gårdsost", { name: "Egg 12-pakning", price: 60, source: "producer_dashboard" }]);
    add("nabo", 2, ["Egg"]); // only a category label
    add("tom", 1, [{ name: "Poteter", availability: "out_of_stock" }]);
    add("skjult", 1, ["Poteter", "Gårdsost"], { active: false });
    add("uverifisert", 1, ["Poteter", "Gårdsost"], { verified: false });
    add("fjern", 45, ["Eplejuice"]);
    add("frakt", 10, ["Lynghonning 500g"], { delivery: "Sender med posten i hele landet" });
    add("tettsted", 8, ["Rugbrød"], { precision: "city" });

    const { planShopping, planRoutesByNow, PLAN_ITEMS_MAX, PLAN_MINUTES_SPARSE } = require("./shopping-planner") as typeof import("./shopping-planner");
    const { haversineDistanceKm } = require("./geo-distance") as typeof import("./geo-distance");
    let routes = 0;
    const roadAt = (minPerKm: number): RouteProvider => ({
      id: "fake", kind: "road",
      async fetchRoute(from, to, via) {
        routes++;
        const p = [from, ...(via ?? []), to];
        const legMinutes = p.slice(1).map((x, i) => haversineDistanceKm(p[i]!.lat, p[i]!.lng, x.lat, x.lng) * minPerKm);
        return { polyline: [], distanceKm: null, durationMinutes: legMinutes.reduce((a, b) => a + b, 0), legMinutes, provider: "fake", kind: "road" };
      },
    });
    const plan = (names: string[], more: object = {}, route: RouteProvider | null = roadAt(1.5)) =>
      planShopping({ items: names.map((name) => ({ name })), ...HOME, ...more } as any, { db, route });

    const list = await plan(["2 kg poteter", "gulrot", "12 egg", "smør", "ost", "kaffe"]);
    const top = list.plans[0]!;
    eq([list.status, top.items_covered, top.stops.map((s) => s.producer_id).sort()], ["ok", 5, ["gront", "meieri"]], "two stops cover five of six items");
    eq(top.drive_minutes, 18, "driving time is the round trip on the road network");
    eq(top.missing, ["kaffe"], "what is missing is said");
    eq(list.not_covered, [{ item: "kaffe", reason: "not_listed" }], "an item nobody lists");
    ok(!/known_price|total|sum/i.test(JSON.stringify(top)), "no sum: a price is per unit, not for the amount in the list");
    const lines = top.stops.flatMap((s) => s.items);
    eq(lines.find((l) => l.item === "poteter")?.quantity, "2 kg", "the quantity follows the item");
    eq(lines.filter((l) => l.confirmed).map((l) => l.item), ["egg"], "only the producer's own row is confirmed");
    const text = JSON.stringify(list);
    ok(!/@example\.com/.test(text), "no e-mail address in the answer");
    ok(!/Smørkniv|skjult|uverifisert/.test(text), "no butter knife, hidden or unverified producer");
    ok(!top.stops.some((s) => s.producer_id === "tom"), "a sold-out row is no reason to drive");
    ok(top.stops.every((s) => s.can_order === false && s.phone === "22334455" && s.profile_url.startsWith("https://")), "each stop says how to reach the producer");

    const label = await plan(["egg"], { maxStops: 1, maxMinutes: 12 });
    eq([label.status, label.not_covered[0]?.reason], ["no_plan", "outside_plan"], "eggs outside the limit are not covered by a category label nearby");
    eq(label.not_covered[0]?.producers?.map((p) => p.producer_id), ["meieri"], "and it says who lists them");
    add("etikett", 3, ["Honning"]);
    const only = await plan(["honning"], { maxMinutes: 12 });
    eq([only.status, only.not_covered[0]?.reason, only.not_covered[0]?.producers?.[0]?.producer_id], ["no_plan", "ask_producer", "etikett"], "a category label alone: ask the producer");
    db.prepare("DELETE FROM products WHERE agent_id = 'etikett'").run();
    const far = await plan(["poteter", "eplejuice"], { maxMinutes: 30 });
    eq(far.not_covered, [{ item: "eplejuice", reason: "not_listed" }], "outside the radius of a short limit: not listed in reach");
    const sparse = await plan(["eplejuice"], {}, roadAt(0.9));
    eq([sparse.status, sparse.limits], ["ok", { max_minutes: PLAN_MINUTES_SPARSE, max_stops: 3, extended: true }], "nothing within the hour: 90 minutes, and it says so");
    const own = await plan(["eplejuice"], { maxMinutes: 60 }, roadAt(0.9));
    eq(own.status, "no_plan", "the customer's own limit is never extended");

    const town = await plan(["brød"]);
    ok(town.plans[0]!.drive_minutes === 25 && town.plans[0]!.drive_approximate === true && !!town.plans[0]!.drive_note, `a stop placed at a town: rounded and marked (${town.plans[0]!.drive_minutes})`);
    const near = await plan(["brød"], {}, roadAt(0.1));
    eq([near.plans[0]!.drive_minutes, near.plans[0]!.same_area, near.plans[0]!.drive_approximate], [null, true, undefined], "a stop known only by the start's own town: no minutes");
    ok(/samme område/.test(near.plans[0]!.drive_note!) && /same area/.test(near.plans[0]!.drive_note!), "and it says why");
    const noRoad = await plan(["poteter"], {}, null);
    ok(noRoad.plans[0]!.drive_minutes === null && !!noRoad.plans[0]!.drive_note, "without a routing service no driving time is given");
    const straight = await plan(["poteter"], {}, { id: "s", kind: "road", async fetchRoute() { return { polyline: [], distanceKm: null, durationMinutes: null, provider: "straight-line-capped", kind: "straight_line" }; } });
    eq(straight.plans[0]!.drive_minutes, null, "a straight line is never called driving time");
    const noDelivery = await plan(["poteter"], { fulfilment: "delivery" });
    ok(noDelivery.status === "no_plan" && /levering/.test(noDelivery.note!) && !/kjøretid|driving time/i.test(noDelivery.note!), "nobody delivers it: the advice is pickup, not a longer drive");
    const delivery = await plan(["honning", "poteter"], { fulfilment: "delivery" });
    eq([delivery.plans[0]?.stops.map((s) => s.producer_id), delivery.plans[0]?.drive_minutes, delivery.limits], [["frakt"], null, undefined], "delivery: only producers who mention it, no driving");

    const { NoRouteError } = require("./route-corridor-service") as typeof import("./route-corridor-service");
    const isle = await plan(["poteter"], {}, { id: "f", kind: "road", async fetchRoute() { throw new NoRouteError("no road"); } });
    eq([isle.status, isle.not_covered[0]?.reason], ["no_plan", "outside_plan"], "no road there: no plan, and never «time unknown»");
    const down = await plan(["poteter"], {}, { id: "f", kind: "road", async fetchRoute() { throw new Error("503"); } });
    eq([down.status, down.plans[0]?.drive_minutes], ["ok", null], "the routing service is down: a plan without a time");

    const claim = await plan(["melk uten laktose", "økologiske poteter"]);
    ok(claim.status === "no_plan", "a claim nobody states is not covered by something simpler");
    eq((await plan(["egg", "12 egg", "eggs"])).items_total, 1, "the same food is counted once");
    const long = await plan(Array.from({ length: 30 }, (_, i) => `vare nummer ${String.fromCharCode(97 + i % 26)}${String.fromCharCode(97 + i)}`));
    eq([long.items_total, long.items_dropped?.length], [PLAN_ITEMS_MAX, 10], "a long list is cut, and the rest is named");
    const messy = await plan(["- [ ] ½ kg poteter", "2 store gulrøtter", "1 pk smør (til steking)"]);
    eq(messy.plans[0]?.stops.flatMap((s) => s.items.map((l) => [l.item, l.quantity])).sort(), [["gulrøtter", "2"], ["poteter", "½ kg"], ["smør", "1 pk"]], "a list as people write it");
    eq((await plan([])).status, "needs_items", "an empty list");
    eq((await planShopping({ items: [{ name: "egg" }] }, { db, route: null })).status, "needs_place", "no place: ask, do not guess");
    eq((await planShopping({ items: [{ name: "egg" }], near: "Ingensteds" }, { db, route: null, geocode: async () => null })).status, "place_not_found", "an unknown place");
    // A producer that takes orders: only the rows it stated itself can be ordered, with the food information shown first.
    add("bestill", 3, [{ name: "Rømme", price: 45, source: "producer_dashboard" }, "Salami"]);
    db.prepare("UPDATE agents SET is_verified = 1, order_notifications_opt_in = 1 WHERE id = 'bestill'").run();
    db.prepare("UPDATE products SET allergens = ? WHERE id = 'bestill-0'").run(JSON.stringify(["melk"]));
    const order = (await plan(["rømme", "salami"])).plans[0]!.stops[0]!;
    eq([order.producer_id, order.can_order, order.items.map((l) => l.product_id ?? null)], ["bestill", true, ["bestill-0", null]], "only the producer's own row can be ordered");
    ok(JSON.stringify(order.items[0]?.food_info?.allergens ?? null).includes("melk"), `allergens follow a row that can be ordered (${JSON.stringify(order.items[0]?.food_info)})`);

    // Review of lokal#2037, B2: a price the producer hides is not in the plan, except on a row that can be ordered here.
    const { OWNER_FEATURE_REGISTRY } = require("../owner-features/registry") as typeof import("../owner-features/registry");
    const { setOwnerFeatureValue } = require("../owner-features/resolve") as typeof import("../owner-features/resolve");
    const enforce = require("../owner-features/enforce") as typeof import("../owner-features/enforce");
    const live = OWNER_FEATURE_REGISTRY.map((e) => (e.key === "products.show_prices" ? { ...e, status: "live" as const } : e));
    db.prepare("UPDATE products SET price_nok = 99, unit = 'kg', name = 'Salami – kr 99/kg' WHERE id = 'bestill-1'").run();
    process.env.OWNER_FEATURES_ENFORCE = "1";
    process.env.OWNER_FEATURES_ALLOWED_SUBJECTS = "rfb:bestill";
    enforce.__setEnforceRegistryForTesting(live);
    try {
      const priceOf = async (): Promise<unknown[]> => (await plan(["rømme", "salami"])).plans[0]!.stops[0]!.items.map((l) => [l.item, l.price_nok ?? null, l.unit ?? null, /99/.test(l.product), l.can_order ?? false]);
      eq(await priceOf(), [["rømme", 45, null, false, true], ["salami", 99, "kg", true, false]], "prices shown: both rows have theirs");
      setOwnerFeatureValue("rfb", "bestill", "products.show_prices", false, { actor: "owner" }, { db, registry: live });
      eq(await priceOf(), [["rømme", 45, null, false, true], ["salami", null, null, false, false]], "prices hidden: only the row the customer can order here has one, and the name has none either");
      const outside = await plan(["salami"], { maxMinutes: 10 }, roadAt(9));
      ok(outside.not_covered[0]?.producers?.[0]?.producer_id === "bestill" && !/99/.test(JSON.stringify(outside)), `nor where it is named outside the plan (${JSON.stringify(outside.not_covered)})`);
    } finally {
      enforce.__setEnforceRegistryForTesting(null);
    }
    db.prepare("DELETE FROM products WHERE agent_id = 'bestill'").run();

    // N1: 8 km out and back at 4.6 min per km is 73.6, which rounds to 75.
    const edge = (await plan(["brød"], { maxMinutes: 74 }, roadAt(4.6))).plans[0]!;
    eq([edge.drive_minutes, edge.drive_approximate], [74, true], "a rounded time is never shown as longer than the limit");
    ok(/lengre enn grensen/.test(noRoad.plans[0]!.drive_note!) && /longer than the limit/.test(noRoad.plans[0]!.drive_note!), "N2: without a driving time it says the trip can be longer than the limit");
    // N3: roads slower than our guess need several rounds of questions, 60 ms each. The deadline is for all of them together.
    let asked = 0;
    const slow: RouteProvider = { id: "slow", kind: "road", async fetchRoute(...a) { asked++; await new Promise((r) => setTimeout(r, 60)); return roadAt(4).fetchRoute(...a); } };
    const many = { items: ["poteter", "gulrot", "egg", "smør", "ost", "brød", "honning"].map((name) => ({ name })), ...HOME };
    const inAll = await planShopping(many, { db, route: slow });
    const askedInAll = asked;
    asked = 0;
    const cut = await planShopping(many, { db, route: slow, routesTotalMs: 90 });
    ok(inAll.status === "ok" && cut.status === "ok" && asked > 0 && asked < askedInAll, `slow roads: no new round after the deadline, and still a plan (${asked} of ${askedInAll} routes)`);
    const none = await planShopping(many, { db, route: slow, routesTotalMs: 20 });
    eq([none.status, none.plans[0]?.drive_minutes], ["ok", null], "no answer in time: a plan without a driving time");
    // N4: the month's share opens day by day.
    const by = (d: string): number => planRoutesByNow(80_000, new Date(d));
    eq([by("2027-01-01T00:00:00Z"), by("2027-01-15T12:00:00Z"), by("2027-01-28T12:00:00Z"), by("2027-01-31T23:59:59Z"), by("2027-02-25T00:00:00Z")], [7225, 32516, 56000, 56000, 56000], "one busy day cannot use the month's routes");

    routes = 0;
    await plan(["poteter", "gulrot", "egg", "smør", "ost", "brød", "honning", "eplejuice"]);
    ok(routes <= 8, `at most 8 driving routes per answer (${routes})`);
    eq(JSON.stringify(await plan(["poteter", "ost", "brød"])), JSON.stringify(await plan(["poteter", "ost", "brød"])), "the same list gives the same answer");

    // ── REST ──
    process.env.ROUTING_PROVIDER = "none";
    const { catalogRouter } = require("../routes/marketplace-catalog") as typeof import("../routes/marketplace-catalog");
    const app = express();
    app.use(express.json());
    app.use("/api/marketplace/catalog", catalogRouter);
    server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server!.once("listening", r));
    const post = (body: unknown): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any }> => new Promise((resolve, reject) => {
      const data = JSON.stringify(body);
      const req = http.request({ host: "127.0.0.1", port: (server!.address() as AddressInfo).port, path: "/api/marketplace/catalog/shopping-plan", method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } }, (res) => {
        let s = ""; res.on("data", (c) => (s += c)); res.on("end", () => { let json: any = null; try { json = JSON.parse(s); } catch { /* html */ } resolve({ status: res.statusCode!, headers: res.headers, json }); });
      });
      req.on("error", reject); req.end(data);
    });
    delete process.env.SHOPPING_PLANNER_ENABLED;
    eq((await post({ items: ["egg"], ...HOME })).status, 404, "REST: flag off gives 404");
    process.env.SHOPPING_PLANNER_ENABLED = "1";
    const r = await post({ items: ["poteter", { name: "egg", quantity: 12 }], ...HOME });
    eq([r.status, r.json?.status, r.json?.plans?.[0]?.items_covered], [200, "ok", 2], "REST: a plan");
    eq(r.headers["cache-control"], "no-store", "REST: driving times are not kept by caches");
    eq((await post({ near: "Oslo" })).status, 400, "REST: no items");
    eq((await post({ text: "Handleliste: 2 kg poteter, 12 egg", ...HOME })).json?.plans?.[0]?.items_covered, 2, "REST: a pasted text");
    eq((await post({ items: ["egg", 7, null, { name: 3 }] })).json?.status, "needs_place", "REST: odd entries are skipped, no place asks for one");
    const errors: string[] = [];
    console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")); };
    db.exec("ALTER TABLE products RENAME TO products_gone");
    const broken = await post({ items: ["hemmelig vare"], ...HOME });
    ok(broken.status === 500 && !/hemmelig|59\.9/.test(errors.join(" ")), "REST: an error is logged without the list or the place");
  } catch (e: any) {
    failed++; failures.push("✗ unexpected: " + String(e?.stack || e));
  } finally {
    server?.close();
    console.log = prevLog;
    console.error = prevError;
    for (const k of ["SHOPPING_PLANNER_ENABLED", "ROUTING_PROVIDER", "OWNER_FEATURES_ENFORCE", "OWNER_FEATURES_ALLOWED_SUBJECTS"]) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
    __setDbForTesting(prevDb as any);
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runShoppingPlannerTests({ log: true }).then((s) => { console.log(`\n  shopping-planner: ${s.passed} passed, ${s.failed} failed`); for (const f of s.failures) console.log("  " + f); process.exit(s.failed ? 1 : 0); });
}
