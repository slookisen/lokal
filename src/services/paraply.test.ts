/**
 * paraply.test.ts — agentplatform.no's front page as a way into the three services (A2A dev-request
 * 2026-12-25-agentplatform-no-renovering).
 *
 *   (a) the lights: rounded, no id or name, only in Norway, a service that fails leaves only its own lights out, and a
 *       clinic registered at its owner's home has none
 *   (b) the way in: only a visit to a front page with agentplatform.no's utm_source gets the veil, in the page's <head>,
 *       and both sides draw the same veil
 *   (c) the front page: every link to a service is a plain link that works without the script, the pictures and the
 *       script come from this site, and nothing is stored in the browser
 *   (d) the files of the map on this host: the pictures and scripts, not the films
 *
 * Standalone: npx tsx src/services/paraply.test.ts        In the gate: tests/test.ts.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import express from "express";
import { createAgentplatformHostGate, createAgentplatformRouter } from "../routes/agentplatform-site";
import type { CatalogVertical } from "./honest-count";
import { createUmbrellaPoints, lightsOf, UMBRELLA_POINTS_RETRY_MS, UMBRELLA_POINTS_TTL_MS } from "./paraply-kart";
import { SERVICE_MARKS } from "./paraply-merker";
import { ARRIVAL_HASH, arrivalHead, departureCss, paraplyArrival, VEIL_IN_MS } from "./paraply-overgang";
import { __setKart3dDirForTesting } from "./rfb-kart-filer";

const SERVICES: Array<[CatalogVertical, string]> = [["rfb", "rettfrabonden.com"], ["experiences", "opplevagent.no"], ["dental", "finn-tannlege.com"]];
const FROM = "utm_source=agentplatform.no&utm_medium=referral&utm_campaign=paraply";

type Answer = { status: number; headers: http.IncomingHttpHeaders; body: string; raw: Buffer };

export async function runParaplyTests(opts: { log?: boolean } = {}): Promise<{ passed: number; failed: number; failures: string[] }> {
  let passed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, name: string, detail?: unknown) => {
    if (cond) { passed++; if (opts.log) console.log(`  ✓ ${name}`); }
    else failures.push(detail === undefined ? name : `${name} — ${(JSON.stringify(detail) ?? String(detail)).slice(0, 400)}`);
  };
  const same = (got: unknown, want: unknown, name: string) => ok(JSON.stringify(got) === JSON.stringify(want), name, { got, want });

  const files = fs.mkdtempSync(path.join(os.tmpdir(), "paraply-"));
  const servers: http.Server[] = [];
  const open = async (app: express.Express) => {
    const server = http.createServer(app);
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as { port: number };
    return (p: string, host: string, method = "GET", headers: Record<string, string> = {}): Promise<Answer> => new Promise((resolve, reject) => {
      http.request({ host: "127.0.0.1", port, path: p, method, headers: { host, ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c as Buffer));
        res.on("end", () => { const raw = Buffer.concat(chunks); resolve({ status: res.statusCode ?? 0, headers: res.headers, body: raw.toString("utf8"), raw }); });
      }).on("error", reject).end();
    });
  };

  try {
    // ── (a) the lights ────────────────────────────────────────────────────
    same(lightsOf([{ lat: 59.91273, lng: 10.74609 }, { lat: 59.9141, lng: 10.7502 }, { lat: 59.9099, lng: 10.7481 }]), [5991, 1075], "a1: a position is rounded to 0.01 degree, and one place is one light");
    same(lightsOf([{ lat: 0, lng: 0 }, { lat: 55.67, lng: 12.56 }, { lat: Number.NaN, lng: 10 }, { lat: 78.22, lng: 15.63 }, { lat: 69.65, lng: 18.96 }]), [6965, 1896], "a2: no position, Copenhagen and Svalbard are not on this map");
    let reads = 0;
    let now = 0;
    let broken: CatalogVertical | null = "experiences";
    const quiet = console.error;
    const points = createUmbrellaPoints((v) => {
      reads++;
      if (v === broken) throw new Error("not ready");
      return [{ lat: 60.1234, lng: 11.4321, id: "hemmelig-id", name: "Hemmelig gård" } as { lat: number; lng: number }];
    }, () => now);
    console.error = () => {};
    try {
      same(JSON.parse(points().json.toString()), { rfb: [6012, 1143], experiences: [], dental: [6012, 1143] }, "a3: a service that fails leaves out its own lights and nobody else's");
      now = UMBRELLA_POINTS_RETRY_MS - 1; points();
      same(reads, 3, "a4: … and the answer is kept until the retry");
      broken = null;
      now = UMBRELLA_POINTS_RETRY_MS;
      same(JSON.parse(points().json.toString()).experiences, [6012, 1143], "a5: … when its lights are back");
      now += UMBRELLA_POINTS_TTL_MS - 1; points();
      same(reads, 6, "a6: a whole answer is kept for its full time");
      ok(!/hemmelig/i.test(points().json.toString()) && zlib.gunzipSync(points().gzip).equals(points().json), "a7: the answer has no id or name, and the packed copy is the same");
    } finally {
      console.error = quiet;
    }

    // The clinics with the real query, on an empty database of their own.
    const dentalPath = process.env.DENTAL_DB_PATH;
    process.env.DENTAL_DB_PATH = ":memory:";
    const restoreModules = (require("../../tests/module-cache") as typeof import("../../tests/module-cache")).swapOutModules(
      ["../database/db-factory", "./dental-store", "./dental-catalog-class"].map((m) => require.resolve(m)));
    try {
      const { getDb } = require("../database/db-factory") as typeof import("../database/db-factory");
      const store = require("./dental-store") as typeof import("./dental-store");
      const clinic = (navn: string, org_nr: string, adresse: string, organisasjonsform: string, lat: number, more = "") => {
        const id = store.createDentalAgent({ navn, org_nr, adresse, organisasjonsform, poststed: "OSLO", fylke: "Oslo", postnummer: "0150" } as Parameters<typeof store.createDentalAgent>[0]);
        getDb("dental").prepare(`UPDATE dental_agents SET catalog_class = 'klinikk', lat = ?, lng = 10.7389${more} WHERE id = ?`).run(lat, id);
      };
      clinic("Storgata Tannklinikk AS", "918760001", "Storgata 1", "AS", 59.91);
      clinic("Tannlege Kari Testesen", "918760002", "Testveien 5, c/o Kari Testesen", "ENK", 59.92);
      clinic("Tannlege Ola Testesen", "918760003", "Torggata 3", "ENK", 59.93);
      clinic("Nedlagt Tannklinikk AS", "918760004", "Kirkegata 2", "AS", 59.94, ", is_inactive = 1");
      same(lightsOf(store.listHonestDentalPlaces()).filter((_, i) => i % 2 === 0).sort(), [5991, 5993], "a8: a clinic registered at its owner's home has no light, and neither has one that is closed");
    } finally {
      if (dentalPath === undefined) delete process.env.DENTAL_DB_PATH; else process.env.DENTAL_DB_PATH = dentalPath;
      restoreModules();
    }

    // ── (b) the way in ────────────────────────────────────────────────────
    const page = "<!doctype html><html><head><title>x</title></head><body>a page</body></html>";
    const site = express();
    site.set("trust proxy", true);
    site.use(paraplyArrival);
    site.get(["/", "/en", "/sok"], (_req, res) => { res.send(page); });
    site.get("/no-head", (_req, res) => { res.send("<p>x</p>"); });
    site.post("/", (_req, res) => { res.send(page); });
    const visit = await open(site);
    for (const [service, host] of SERVICES) {
      for (const p of ["/", "/en"]) {
        const r = await visit(`${p}?${FROM}`, host);
        same(r.body, page.replace("</head>", `${arrivalHead(service)}</head>`), `b1: ${host}${p} from agentplatform.no starts under the veil of ${service}, and the rest of the page is as it was`);
      }
      for (const p of ["/", "/en", "/?utm_source=chatgpt.com", "/?utm_source=agentplatform.no.evil.example", "/?utm_source=x&utm_source=agentplatform.no", `/sok?${FROM}`]) {
        same((await visit(p, host)).body, page, `b2: ${host}${p} is untouched`);
      }
    }
    same((await visit(`/?${FROM}`, "rettfrabonden.com", "POST")).body, page, "b3: only GET");
    const plain = express();
    plain.use(paraplyArrival);
    plain.get("/", (_req, res) => { res.json({ head: "</head>" }); });
    plain.get("/en", (_req, res) => { res.status(503).send(page); });
    const visitPlain = await open(plain);
    same((await visitPlain(`/?${FROM}`, "rettfrabonden.com")).body, '{"head":"</head>"}', "b4: an answer that is not a page is untouched");
    same((await visitPlain(`/en?${FROM}`, "rettfrabonden.com")).body, page, "b5: … and so is an error page");
    for (const [service] of SERVICES) {
      const head = arrivalHead(service);
      const pictures = [...head.matchAll(/url\((?:"[^"]*"|data:image\/webp[^)]*)\)/g)].map((m) => m[0]);
      ok(pictures.length === 3 && pictures.every((x) => departureCss().includes(x)), `b6: ${service}: both sides draw the same veil, wide, upright and mark`, pictures.length);
      ok(Buffer.byteLength(head) < 4500 && !/https?:\/\/(?!www\.w3\.org)/.test(head), `b7: ${service}: the way in is under 4.5 kB and loads nothing`, Buffer.byteLength(head));
      ok(head.includes(`l.hash!=="${ARRIVAL_HASH}"`) && head.includes("prefers-reduced-motion:reduce") && !/localStorage|sessionStorage|cookie/.test(head), `b8: ${service}: the veil shows only after the flight, not with reduced motion, and nothing is stored`);
      ok(/<svg [^>]*>[\s\S]*<\/svg>/.test(SERVICE_MARKS[service]("t")), `b9: ${service} has a mark`);
    }
    const index = fs.readFileSync(path.join(__dirname, "../index.ts"), "utf8");
    const at = index.indexOf("app.use(paraplyArrival);");
    ok(at > index.indexOf("app.use(createAgentplatformHostGate());") && ['require("./routes/dental-seo")', 'require("./routes/experiences-seo")', 'app.use(express.static(path.join(__dirname, "public")'].every((x) => index.indexOf(x) > at),
      "b10: index.ts has the way in before the front pages of the three services");

    // ── (c) the front page, (d) the files ─────────────────────────────────
    const put = (name: string, body: string) => { fs.writeFileSync(path.join(files, name), body); return name; };
    const entries: Record<string, string> = { "paraply": put("paraply-AAAA1111.js", "1"), "familjen.woff2": put("familjen-aaaa1111.woff2", "f"), "norge-bred.webp": put("norge-bred-aaaa1111.webp", "n") };
    for (const n of ["natt", "nordlys", "klar"]) for (const shape of ["bred", "hoy"]) entries[`paraply-${n}-${shape}.webp`] = put(`paraply-${n}-${shape}-aaaa1111.webp`, n);
    entries["paraply-rfb-hoy.webp"] = put("paraply-rfb-hoy-aaaa1111.webp", "r");
    entries["film-kjopere-bred.mp4"] = put("film-kjopere-bred-aaaa1111.mp4", "film");
    const typeOf = (n: string) => n.endsWith(".js") ? "text/javascript; charset=utf-8" : n.endsWith(".mp4") ? "video/mp4" : n.endsWith(".woff2") ? "font/woff2" : "image/webp";
    fs.writeFileSync(path.join(files, "manifest.json"), JSON.stringify({ entries, files: Object.fromEntries(Object.values(entries).map((n) => [n, { type: typeOf(n), bytes: 1 }])) }));

    const umbrella = async () => {
      const app = express();
      app.use(createAgentplatformHostGate(createAgentplatformRouter({ readCount: () => 100, readPlaces: () => [{ lat: 63.43, lng: 10.39 }] })));
      return open(app);
    };
    const HOST = "agentplatform.no";
    __setKart3dDirForTesting(files);
    const get = await umbrella();
    for (const p of ["/", "/en"]) {
      const { body } = await get(p, HOST);
      for (const [service, host] of SERVICES) {
        const links = [...body.matchAll(new RegExp(`<a [^>]*data-til="${service}"[^>]*>`, "g"))].map((m) => m[0]);
        ok(links.length >= 3 && links.every((l) => l.includes(`href="https://${host}/`) && l.includes("utm_source=agentplatform.no")), `c1: ${p}: every way to ${host} is a plain link`, links);
      }
      const loaded = [...body.matchAll(/(?:src|srcset|import)[=\s(]*["']([^"']+)["']|url\("?(\/[^")]+)/g)].map((m) => m[1] ?? m[2]).filter((u) => u && !u.startsWith("data:"));
      ok(loaded.length >= 9 && loaded.every((u) => /^\/(?!\/)/.test(u)), `c2: ${p}: pictures, typeface and script come from this site`, loaded);
      for (const u of new Set(loaded)) ok((await get(u, HOST)).status === 200, `c3: ${p}: ${u} is there`);
      const data = JSON.parse(/<script type="application\/json" id="ap-data">([\s\S]*?)<\/script>/.exec(body)?.[1] ?? "null");
      ok(data?.spor === ARRIVAL_HASH && data.slor === VEIL_IN_MS && data.punkter === "/kart/punkter.json", `c4: ${p}: the script gets the mark in the address and the time of the veil from the same place as the other side`, data);
      ok(body.includes("U.S. Geological Survey") && body.includes("Natural Earth"), `c5: ${p}: the map's sources are named`);
    }
    const scripts = ["paraply.js", "paraply-scene.js", "paraply-bilder.js", "nordlys.js"].map((f) => fs.readFileSync(path.join(__dirname, "../kart3d", f), "utf8")).join("\n");
    ok(!/localStorage|sessionStorage|indexedDB|document\.cookie|sendBeacon|storedPause|storePause/.test(scripts), "c6: the front page's scripts store and send nothing, felles.js's stored pause included");
    const lights = await get("/kart/punkter.json", HOST, "GET", { "accept-encoding": "gzip" });
    same([lights.status, lights.headers["content-encoding"], lights.headers["cache-control"], JSON.parse(zlib.gunzipSync(lights.raw).toString())],
      [200, "gzip", `public, max-age=${UMBRELLA_POINTS_TTL_MS / 1000}`, { rfb: [6343, 1039], experiences: [6343, 1039], dental: [6343, 1039] }], "d1: /kart/punkter.json");
    const film = await get("/kart3d/film-kjopere-bred-aaaa1111.mp4", HOST);
    ok(film.status === 404 && (await get("/kart3d/manifest.json", HOST)).status === 404 && (await get("/kart3d/..%2f..%2findex.ts", HOST)).status === 404, "d2: the films, the list of files and other paths are not served here", film.status);

    fs.mkdirSync(path.join(files, "tom"));
    __setKart3dDirForTesting(path.join(files, "tom"));
    const bare = await (await umbrella())("/", HOST);
    ok(bare.status === 200 && !bare.body.includes('id="ap-data"') && SERVICES.every(([, host]) => bare.body.includes(`href="https://${host}/`)), "c7: without the built files the page is whole, with plain links and no script");
  } catch (e) {
    ok(false, "the umbrella tests threw", (e as Error).stack);
  } finally {
    __setKart3dDirForTesting(null);
    await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
    fs.rmSync(files, { recursive: true, force: true });
  }
  return { passed, failed: failures.length, failures };
}

if (require.main === module) {
  runParaplyTests({ log: true }).then((r) => {
    for (const f of r.failures) console.log(`  ✗ ${f}`);
    console.log(`paraply: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
