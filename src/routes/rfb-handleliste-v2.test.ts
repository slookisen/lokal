/**
 * rfb-handleliste-v2.test.ts — A2A dev-request
 * 2026-12-26-rfb-gamle-sider-nytt-design, N1: the shopping list in the look of
 * the new pages.
 *
 *   h1  switch off: the page as handleliste-page.ts writes it, and nothing of the new look.
 *   h2  switch on: the same head (title, description, addresses, robots) and headers.
 *   h3  the same words in the same order, the same fields, buttons, links and ids; the script and its texts to the letter.
 *   h4  every name the old styles knew has a style in the new ones.
 *   h5  English, and a page that is written in another way, are shown as before.
 *
 * Exported runRfbHandlelisteV2Tests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-handleliste-v2.test.ts
 */

import Database from "better-sqlite3";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { forms, inHead, isNew, links, middle, told } from "./rfb-smasider-v2.test";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const FLAG = "RFB_HANDEL_V2_ENABLED";
/** Switches that change the words of the list or its script: the new frame must know the page in each of them. */
const KINDS: Record<string, Record<string, string>> = {
  plain: {},
  payments: { PAYMENTS_ENABLED: "1", STRIPE_SECRET_KEY: "sk_test_x" },
  "right away": { ORDER_AUTO_CONFIRM_ENABLED: "1" },
  caps: { ORDER_CAP_NOTICE_ENABLED: "1", ORDER_CAP_V2_ENABLED: "1" },
};
const ENV_KEYS = [FLAG, "HANDLELISTE_ENABLED", ...new Set(Object.values(KINDS).flatMap((k) => Object.keys(k)))];

export async function runRfbHandlelisteV2Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string, detail?: unknown): void => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${label}`); }
    else {
      failed++;
      const msg = `✗ ${label}${detail === undefined ? "" : ` — ${JSON.stringify(detail)?.slice(0, 900)}`}`;
      failures.push(msg);
      if (log) console.info(`  ${msg}`);
    }
  };

  const initMod = require("../database/init") as typeof import("../database/init");
  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  const setEnv = (key: string, value: string | null | undefined) => { if (value == null) delete env[key]; else env[key] = value; };
  const prevDb = initMod.__peekDbForTesting();
  const prevLog = console.log;
  const db = new Database(":memory:");
  let server: http.Server | null = null;
  try {
    for (const k of ENV_KEYS) setEnv(k, null);
    if (!log) console.log = () => { /* silence */ };
    initMod.__setDbForTesting(db as any);
    initMod.__initSchemaForTesting(db as any);
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot({ dir: "./verticals" }); } catch { /* loaded already */ }
    const list = require("./handleliste-page") as typeof import("./handleliste-page");
    const { handlelisteV2, handlelisteV2Shell } = require("./rfb-handleliste-v2") as typeof import("./rfb-handleliste-v2");
    const app = express();
    app.use((req, _res, next) => { (req as any).lang = req.headers["x-test-lang"] === "en" ? "en" : "no"; next(); });
    app.use((require("./seo") as typeof import("./seo")).default as any);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const get = (path: string, lang = "no") => new Promise<{ status: number; html: string; head: http.IncomingHttpHeaders }>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path, agent: false, headers: { Host: "rettfrabonden.com", "x-test-lang": lang } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, html: String(Buffer.concat(chunks)), head: res.headers }));
      }).on("error", reject);
    });

    ok((await get("/handleliste")).status === 404, "h1a: the list's own switch still decides whether there is a page");
    setEnv("HANDLELISTE_ENABLED", "1");
    const ids = (h: string): string => (middle(h).match(/ id="hl-[^"]*"/g) ?? []).join();
    const scripts = (h: string): string => (/<script type="application\/json" id="hl-copy">[\s\S]*?<\/script>\s*<script>[\s\S]*?<\/script>/.exec(h) ?? [""])[0];
    const seen = new Set<string>();
    for (const [kind, flags] of Object.entries(KINDS)) {
      for (const [k, v] of Object.entries(flags)) setEnv(k, v);
      const written = list.buildHandelistePage("no").content;
      seen.add(written);
      const off = await get("/handleliste");
      const enOff = await get("/shopping-list", "en");
      setEnv(FLAG, "1");
      const on = await get("/handleliste");
      const enOn = await get("/shopping-list", "en");
      setEnv(FLAG, null);

      ok(off.status === 200 && off.html.includes(written) && off.html.includes(list.HANDELISTE_CSS) && !/id="v3"|sd2-|kart3d/.test(off.html), `h1b: off: the page as it was written, with its own styles (${kind})`);
      ok(on.status === 200 && isNew(on.html) && !on.html.includes("hl-wrap"), `h2a: on: the new look (${kind})`);
      const HEAD = /<title>[^<]*<\/title>|<meta (?:name|property)="[^"]*"[^>]*>|<link rel="(?:canonical|alternate|manifest|icon)"[^>]*>|<script type="application\/ld\+json">[\s\S]*?<\/script>/g;
      ok(inHead(on.html, HEAD) === inHead(off.html, HEAD) && /<link rel="canonical" href="[^"]*\/handleliste"/.test(on.html), `h2b: the same title, description, addresses and data in the head (${kind})`, [inHead(off.html, HEAD), inHead(on.html, HEAD)]);
      ok(["cache-control", "x-robots-tag", "content-type"].every((h) => !!on.head[h] && on.head[h] === off.head[h]), `h2c: the same headers (${kind})`);
      ok(told(on.html) === told(off.html) && told(on.html).length > 400, `h3a: the same words, once each and in the same order (${kind})`, [told(off.html), told(on.html)]);
      ok(forms(on.html) === forms(off.html) && ids(on.html) === ids(off.html) && ids(on.html).split(",").length > 20, `h3b: the same fields, buttons and ids (${kind})`);
      ok(links(middle(on.html)).join() === links(middle(off.html)).join() && links(middle(on.html)).includes("/kjopsvilkar"), `h3c: the same links (${kind})`, [links(middle(off.html)), links(middle(on.html))]);
      ok(scripts(on.html).length > 9000 && scripts(on.html) === scripts(off.html), `h3d: the script and its texts, to the letter (${kind})`);
      ok((middle(on.html).match(/<h1\b/g) ?? []).length === 1 && /<noscript><div class="hl-msg">/.test(on.html), `h3e: one main heading, and the line for who has no script (${kind})`);
      ok(enOff.status === 200 && enOn.html === enOff.html && !isNew(enOn.html), `h5a: the English page is the one from before (${kind})`);
      for (const k of Object.keys(flags)) setEnv(k, null);
    }

    ok(seen.size === Object.keys(KINDS).length, "h1c: each of those switches does change what is written", seen.size);

    const names = (css: string): Set<string> => new Set(css.match(/\.hl-[a-z]+\b/g) ?? []);
    const css = handlelisteV2Shell().extraCss;
    const missing = [...names(list.HANDELISTE_CSS)].filter((n) => n !== ".hl-wrap" && !names(css).has(n));
    ok(names(list.HANDELISTE_CSS).size > 15 && missing.length === 0, "h4a: every name the old styles knew has a style in the new ones", missing);
    ok(/\.hl2 \[hidden\] \{ display: none !important; \}/.test(css) && /\.hl-hp \{ position: absolute; left: -9999px;/.test(css), "h4b: a step that is not shown stays hidden, and so does the field no person fills in");
    const RULES = [".v3-film", ".hl-step :focus-visible { outline-color: var(--blad); }", "scroll-margin-block: 84px 24px;", "scroll-margin-top: 72px;", ".hl-offer.sel {", ".hl2 .hl-hint { margin: 0 0 12px; }", ".hl-hint a, .hl-handoff .hl-meta a {", "min-height: 44px; margin: 20px 0;"];
    ok(RULES.every((r) => css.includes(r)), "h4c: the frame's styles, and those a phone and a keyboard depend on", RULES.filter((r) => !css.includes(r)));
    // The font is only asked for where the map is built (npm run build), which it is not in every checkout.
    ok(handlelisteV2Shell().preloads === (require("./rfb-nye-forsider-grunn") as typeof import("./rfb-nye-forsider-grunn")).nyeForsiderPreloads() && !/noscript[^{}]*\{[^}]*(?:display: none|visibility: hidden)/.test(css), "h4d: the font is asked for at once, as on the other new pages, and the line for who has no script is not hidden");

    const farm = { producer_name: "Ost & <b>Venner</b> $&", offers: [{ product_id: "p1", product_name: "</script><h1>x</h1> $'", producer: { agent_id: "a", name: "Ost & <b>Venner</b>", can_order: true } }] } as any;
    const before = list.buildHandelistePage("no", farm).content;
    const after = handlelisteV2(before) ?? "";
    ok(after !== "" && told(after) === told(before) && scripts(after) === scripts(before) && (after.match(/<h1\b/g) ?? []).length === 1, "h3f: a farm chosen in advance comes along, its name never as markup");
    ok(handlelisteV2(before.replace("hl-lede", "hl-other")) === null && handlelisteV2(before.replace("</h1>", "<em>x</em></h1>")) === null, "h5b: a page written in another way is not cut to pieces: null, and the route shows it as before");
  } catch (err: any) {
    ok(false, "unexpected error", String(err?.stack || err));
  } finally {
    console.log = prevLog;
    if (server) await new Promise<void>((resolve) => { server!.closeAllConnections?.(); server!.close(() => resolve()); });
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k]);
    initMod.__setDbForTesting(prevDb as any);
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbHandlelisteV2Tests({ log: true }).then((r) => {
    console.info(`\n${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
