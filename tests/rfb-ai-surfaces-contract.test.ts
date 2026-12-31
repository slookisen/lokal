/**
 * rfb-ai-surfaces-contract.test.ts — AI assistants get exactly what they get
 * today, whatever the front page looks like (dev-request 2026-12-22-rfb-nye-
 * forsider-kjopere-og-produsenter, S0 and AK2).
 *
 * Two new pages are coming to Rett fra Bonden: the buyers' front page (`/`)
 * and the producers' page (`/for-produsenter`). The site's owner has one hard
 * requirement: the answers AI agents get through MCP, A2A, the API and the
 * files they read must not change. This test holds that line:
 *
 *   1. builds the test environment's data (scripts/testmiljo/seed.ts) once and
 *      copies it, and starts the real app twice, on one copy each:
 *        A  the flags as in testmiljo.env, the new pages' flags off;
 *        B  the same, the new pages' flags on (NEW_PAGE_FLAGS);
 *   2. asks both the same questions in the same order: MCP `initialize`,
 *      `tools/list`, resources and a fixed set of tool calls; `/a2a`;
 *      `/api/marketplace/*`; `llms.txt`, `robots.txt`, the sitemap, the
 *      OpenAPI files; the agent card and the rest of `.well-known`; the front
 *      page's Link header, Markdown version and head (canonical, hreflang,
 *      robots, JSON-LD with SearchAction, the WebMCP scripts); the head, the
 *      questions with JSON-LD and the anchors of `/for-produsenter`; the order
 *      of the producers on `/sok` (rfb-ai-surfaces.ts);
 *   3. requires A to equal rfb-ai-surfaces.golden.txt, and B to equal A
 *      (the producers' page may get more anchors, not fewer).
 *
 * Part 3's second half needs no upkeep. The first half does when an answer is
 * changed ON PURPOSE (a new tool, a new line in llms.txt, a new test producer):
 *
 *     npx tsx tests/rfb-ai-surfaces-contract.test.ts --update
 *
 * then read `git diff tests/rfb-ai-surfaces.golden.txt`: every changed line is
 * something an AI assistant will read differently. The essentials below are
 * asserted on their own, so an update cannot remove them by mistake.
 *
 * Standalone: npx tsx tests/rfb-ai-surfaces-contract.test.ts
 * In the gate: tests/test.ts calls runRfbAiSurfacesContractTests().
 */

import { spawn, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { ENV_FILE, buildAppEnv, parseEnvFile, tsxCli } from "../scripts/testmiljo/launch";
import {
  baseEnv, cannotSpawn, freePort, installEmergencyCleanup, request, runSeed, spawnFailureVerdict, stopChild,
  type TestSummary,
} from "./testmiljo-ci.test";
import {
  ANCHORS, RFB_HOST, captureNeighbours, captureSurfaces, diffLines, fromText, normalise, toText, type Surface,
} from "./rfb-ai-surfaces";

const REPO_ROOT = path.resolve(__dirname, "..");
const APP = path.join(REPO_ROOT, "src", "index.ts");
export const GOLDEN_FILE = path.join(__dirname, "rfb-ai-surfaces.golden.txt");

/** The switches of the new pages. Run A has them off, run B on. */
export const NEW_PAGE_FLAGS = ["RFB_FORSIDE_V3_ENABLED", "RFB_FOR_PRODUSENTER_V2_ENABLED", "RFB_SIDEMAALING_ENABLED", "RFB_FORKLARINGSFILM_ENABLED", "RFB_KARTKORT_ENABLED", "RFB_PROFIL_V2_ENABLED", "RFB_LISTER_V2_ENABLED", "RFB_SIDER_V2_ENABLED"] as const;

/**
 * On in the test environment for a demonstration, not set in production, and they change what an AI assistant reads.
 * The shopping planner's own contract is pinned in fixtures/rfb-mcp-contract-freeze-shopping-planner.json; when it is
 * turned on in production, take its two switches out here and run --update.
 */
const AS_IN_PRODUCTION: Record<string, string> = { PRODUSENT_INSTRUKS_ENABLED: "0", SHOPPING_PLANNER_ENABLED: "0", RFB_ITEM_MATCH_ENABLED: "0" };

const BOOT_TIMEOUT_MS = 90_000;

interface App { name: string; port: number; child: ChildProcess; output: string[] }

function startApp(name: string, dir: string, port: number, flags: Record<string, string>): App {
  const fileEnv = parseEnvFile(fs.readFileSync(ENV_FILE, "utf8"));
  Object.assign(fileEnv, AS_IN_PRODUCTION, flags, {
    PORT: String(port),
    HOST: "127.0.0.1",
    BASE_URL: `http://${RFB_HOST}:${port}`,
    DB_PATH: path.join(dir, "lokal.db"),
    DENTAL_DB_PATH: path.join(dir, "dental.db"),
    EXPERIENCES_DB_PATH: path.join(dir, "experiences.db"),
    TESTMILJO: "1",
  });
  const child = spawn(process.execPath, [tsxCli(), APP], {
    cwd: REPO_ROOT,
    env: buildAppEnv(baseEnv(process.env), fileEnv),
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const app: App = { name, port, child, output: [] };
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (d) => { app.output.push(String(d)); });
  return app;
}

/** Resolves when the app answers /health; throws with the end of its output when it does not. */
async function healthy(app: App): Promise<void> {
  let spawnError: Error | null = null;
  app.child.on("error", (e) => { spawnError = e; });
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    if (app.child.exitCode !== null || app.child.signalCode !== null) break;
    try {
      if ((await request(app.port, RFB_HOST, "/health")).status === 200) return;
    } catch { /* not listening yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`app ${app.name} did not become healthy (exit ${app.child.exitCode ?? app.child.signalCode}): ${app.output.join("").slice(-1500)}`);
}

export async function runRfbAiSurfacesContractTests(opts: { log?: boolean; update?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const check = (cond: boolean, label: string, detail = ""): void => {
    if (cond) {
      passed++;
      if (opts.log) console.log(`  ok ${label}`);
    } else {
      failed++;
      failures.push(label + (detail ? `\n${detail}` : ""));
      if (opts.log) console.log(`  FAIL ${label}\n${detail}`);
    }
  };

  // ── 0. The normaliser: what it may and may not even out ──
  check(
    normalise("http://rettfrabonden.localhost:51234/sok", 51234) === "http://rettfrabonden.localhost:3100/sok" &&
      normalise("hentet 2026-12-22T10:11:12.123Z og 22. desember 2026", 1) === "hentet <time> og <date>" &&
      normalise("id 5f0c2b1e-1111-4222-8333-444455556666", 1) === "id <id>",
    "ais-0a: port, clock times, dates and random ids are evened out",
  );
  check(
    normalise("33 008 ganger, 14 km, 00000000-0000-4000-8001-000000000003", 1) === "33 008 ganger, 14 km, 00000000-0000-4000-8001-000000000003" &&
      normalise('"protocolVersion":"2025-06-18"', 1, { keepDates: true }) === '"protocolVersion":"2025-06-18"',
    "ais-0b: numbers, the seeded ids and (for MCP's protocol versions) dates are left alone",
  );
  {
    const long = "x".repeat(500);
    check(
      diffLines([`${long} old end`], [`${long} new end`]) === `- … ${"x".repeat(99)} old end\n+ … ${"x".repeat(99)} new end` &&
        diffLines(["a", "b"], ["b", "a"]) === "the same lines in another order or number" && diffLines(["a"], ["a"]) === "",
      "ais-0c: the failure message shows where in a long line the change is",
      diffLines([`${long} old end`], [`${long} new end`]),
    );
  }

  // The seed's and the launcher's path guard want <tmpdir>/<mkdtemp>/.testmiljo, so one temp dir per app.
  const tmpRoots = ["a", "b"].map((x) => fs.mkdtempSync(path.join(os.tmpdir(), `rfb-ai-surfaces-${x}-`)));
  const [dirA, dirB] = tmpRoots.map((root) => path.join(root, ".testmiljo"));
  const apps: App[] = [];
  const removers = tmpRoots.map((root, i) => installEmergencyCleanup(root, () => apps[i]?.child ?? null));

  try {
    // ── 1. One set of data, two copies, two running apps ──
    fs.mkdirSync(dirA);
    const seed = await runSeed(dirA, { ...baseEnv(process.env), NODE_ENV: "development" });
    if (seed.spawnError && cannotSpawn(seed.spawnError) && spawnFailureVerdict(seed.spawnError) === "skip") {
      console.log(`  rfb-ai-surfaces: SKIPPED — this machine cannot start a child process (${seed.spawnError.code})`);
      return { passed, failed, failures };
    }
    check(seed.code === 0, "ais-1: the test data is built", (seed.stderr || seed.stdout).slice(-800));
    if (seed.code !== 0) return { passed, failed, failures };
    fs.cpSync(dirA, dirB, { recursive: true });

    const all = (value: string) => Object.fromEntries(NEW_PAGE_FLAGS.map((f) => [f, value]));
    // Two ports for sure: B's questions answered by A would make every comparison pass.
    const portA = await freePort();
    let portB = await freePort();
    while (portB === portA) portB = await freePort();
    apps.push(startApp("A (new pages off)", dirA, portA, all("0")));
    apps.push(startApp("B (new pages on)", dirB, portB, all("1")));
    await Promise.all(apps.map(healthy));

    // ── 2. The same questions to both ──
    const [a, b] = await Promise.all(apps.map((app) => captureSurfaces({ port: app.port })));
    const [na, nb] = await Promise.all(apps.map((app) => captureNeighbours({ port: app.port })));

    if (opts.update) {
      fs.writeFileSync(GOLDEN_FILE, toText(a));
      console.log(`  wrote ${path.relative(REPO_ROOT, GOLDEN_FILE)} (${a.length} surfaces)`);
    }

    // ── 3. The essentials, on their own ──
    const of = (key: string): string => a.find((s) => s.key === key)?.lines.join("\n") ?? "";
    for (const tool of ["lokal_search", "lokal_discover", "lokal_info", "lokal_stats", "lokal_find_offers", "lokal_cart_submit"]) {
      check(of("MCP tools/list").includes(`"name":"${tool}"`), `ais-2: MCP offers ${tool}`);
    }
    check(/lokal/i.test(of("MCP initialize")) && of("MCP initialize").includes("protocolVersion"), "ais-2: MCP answers initialize");
    check(of('MCP tools/call lokal_search {"query":"poteter"}').includes("Testgården Varebod"), "ais-2: lokal_search finds the producer who sells potatoes");
    const offers = of('MCP tools/call lokal_find_offers {"items":["poteter","honning"],"near":"Hamar"}');
    check(offers.includes("Testpoteter") && offers.includes("Testgården Varebod"), "ais-2: lokal_find_offers finds potatoes for sale near Hamar", offers.slice(0, 400));
    check(of("GET /api/marketplace/agents/00000000-0000-4000-8001-000000000003/card").includes("status 200"), "ais-2: the producer card that search answers point at is there");
    const linked = of("The front page's sections that the files for assistants link to");
    check(linked.includes("on the page") && !linked.includes("MISSING"), "ais-3: every section of the front page that llms.txt and the agent card link to is on the page", linked);
    const front = of("GET / (text/html): headers and head");
    check(/^link: .*llms\.txt/m.test(front) || /^link: .*agent/m.test(front), "ais-3: the front page has the Link header for agents");
    check(front.includes("JSON-LD WebSite:") && front.includes('"@type":"SearchAction"') && front.includes("/sok?q={search_term_string}"), "ais-3: the front page has WebSite with SearchAction to /sok");
    check(front.includes("JSON-LD Organization:"), "ais-3: the front page has Organization");
    check(/^link canonical href="http:\/\/rettfrabonden\.localhost:3100"$/m.test(front), "ais-3: the front page is its own canonical");
    for (const lang of ["nb", "en", "x-default"]) check(front.includes(`hreflang="${lang}"`), `ais-3: the front page has hreflang ${lang}`);
    check(/^meta robots: index, follow/m.test(front), "ais-3: the front page may be indexed");
    check(front.includes('src="/webmcp.js"') && front.includes('src="/rfb-webmcp-sok.js"'), "ais-3: the front page carries the search tool for assistants in the browser");
    check(/^content-type: text\/markdown/m.test(of("GET / (text/markdown)")), "ais-3: the front page answers in Markdown when asked");
    check(of("GET /for-produsenter (text/html): headers and head").includes("JSON-LD FAQPage:"), "ais-3: /for-produsenter has its questions as JSON-LD");
    check(of("GET /llms.txt").includes("status 200") && of("GET /robots.txt").includes("status 200"), "ais-3: llms.txt and robots.txt answer");

    // ── 4. New pages off: as the file says ──
    const golden = fs.existsSync(GOLDEN_FILE) ? fromText(fs.readFileSync(GOLDEN_FILE, "utf8")) : [];
    const compare = (prefix: string, expected: Surface[], actual: Surface[], hint: string, moreAnchorsAllowed = false): void => {
      const names = (list: Surface[]) => list.map((s) => s.key).join("\n");
      check(names(expected) === names(actual), `${prefix}: the same surfaces, in the same order`, diffLines(expected.map((s) => s.key), actual.map((s) => s.key)));
      for (const s of actual) {
        const want = expected.find((e) => e.key === s.key);
        if (!want) continue;
        const gone = want.lines.filter((l) => !s.lines.includes(l));
        const diff = moreAnchorsAllowed && s.key.endsWith(ANCHORS) ? gone.map((l) => `- ${l}`).join("\n") : diffLines(want.lines, s.lines);
        check(diff === "", `${prefix}: ${s.key}`, diff && `${diff}\n${hint}`);
      }
    };
    compare("ais-4 (new pages off, against the file)", golden, fromText(toText(a)),
      "Changed on purpose? npx tsx tests/rfb-ai-surfaces-contract.test.ts --update, then read the diff of the file.");

    // ── 5. New pages on: exactly the same ──
    compare("ais-5 (new pages on, against off)", a, b, "The new pages must not change what AI assistants get.", true);
    compare("ais-6 (the other two sites, new pages on against off)", na, nb, "The new pages belong to Rett fra Bonden only.");
  } catch (err) {
    failed++;
    failures.push("unexpected error: " + String((err as Error)?.stack || err));
  } finally {
    await Promise.all(apps.map((app) => stopChild(app.child)));
    for (const root of tmpRoots) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    for (const remove of removers) remove();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  const started = Date.now();
  runRfbAiSurfacesContractTests({ log: process.argv.includes("--log"), update: process.argv.includes("--update") }).then((r) => {
    console.log(`rfb-ai-surfaces: ${r.passed} passed, ${r.failed} failed (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    for (const f of r.failures) console.log("  FAIL " + f);
    process.exit(r.failed === 0 ? 0 : 1);
  });
}
