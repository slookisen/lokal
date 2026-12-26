/**
 * rfb-smasider-v2.test.ts — A2A dev-request
 * 2026-12-26-rfb-gamle-sider-nytt-design, N2: the small pages reached from an
 * e-mail or a payment, and /vilkar, in the look of the new pages.
 *
 *   m1  switch off: nothing of the new look, and the same page twice.
 *   m2  switch on: the same status, title, description, robots and headers. No address in the head.
 *   m3  every sentence, link and form of the page is still in the HTML, without script; no word is new.
 *   m4  the key in the address is not written on the page, and the page loads nothing from elsewhere.
 *   m5  Opplevagent's unsubscribe pages, and our routes on the sister sites, are the same with the switch on.
 *   m6  the buttons work from the new page: the answer after a press is in the new look too.
 *   m7  /vilkar: one main heading, the English text marked as English, and a list that leads to every part.
 *
 * Exported runRfbSmasiderV2Tests({log}) -> TestSummary; wired into tests/test.ts.
 * Standalone: npx tsx src/routes/rfb-smasider-v2.test.ts
 */

import crypto from "node:crypto";
import Database from "better-sqlite3";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } from "../database/init";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const FLAG = "RFB_SMASIDER_V2_ENABLED";
const ON: Record<string, string> = {
  OUTREACH_UNSUBSCRIBE_ENABLED: "1", STOCK_CHECK_EMAIL_ENABLED: "1", OWNER_PREVIEW_LINKS_ENABLED: "1", CLAIM_ACTION_LINKS_ENABLED: "true",
  OWNER_MONTHLY_REPORT_SEND_ENABLED: "1", UNSUBSCRIBE_TOKEN_SECRET: "smasider-test-secret", CLAIM_ACTION_LINK_SECRET: "smasider-test-claim-secret-0123456789",
  APP_URL: "https://rettfrabonden.com", OWNER_FEATURES_ALLOWED_SUBJECTS: "rfb:sma-varer",
};
const ENV_KEYS = [FLAG, ...Object.keys(ON), "BASE_URL", "ADMIN_KEY", "ANALYTICS_ADMIN_KEY", "DENTAL_DB_PATH", "EXPERIENCES_DB_PATH"];
interface Answer { status: number; html: string; head: http.IncomingHttpHeaders }

const LETTERS: Record<string, string> = { lt: "<", gt: ">", quot: '"', nbsp: " ", mdash: "—", ndash: "–", middot: "·", hellip: "…", laquo: "«", raquo: "»", copy: "©", amp: "&" };
const letters = (s: string): string => s.replace(/&#(x?)([\da-f]+);/gi, (_, x, n) => String.fromCodePoint(parseInt(n, x ? 16 : 10))).replace(/&(\w+);/g, (m, k) => LETTERS[k] ?? m);
export const tight = (s: string): string => letters(s).replace(/\s+/g, "");
/** What a reader sees of it, and that without the menu and the foot, which are the site's own. */
export const whole = (h: string): string => h.replace(/<head[\s\S]*?<\/head>|<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<!--[\s\S]*?-->/g, " ");
export const middle = (h: string): string => whole(h).replace(/<nav class="nav"[\s\S]*?<\/nav>|<footer[\s\S]*<\/footer>/g, " ");
export const sentences = (part: string): string[] => part.split(/<[^>]+>/).map((s) => letters(s).replace(/\s+/g, " ").trim()).filter(Boolean);
export const links = (part: string): string[] => [...part.matchAll(/<a [^>]*href="([^"]+)"/g)].map((m) => letters(m[1]));
/** Forms, fields and buttons, but not how they look, and without the key of a claim: it is new every time. */
export const forms = (h: string): string => (middle(h).match(/<(?:form|input|button|textarea)\b[^>]*>/g) ?? []).filter((t) => !/id="v3-/.test(t)).map((t) => t.replace(/ (?:class|style)="[^"]*"/g, "")).join("");
export const inHead = (h: string, tag: RegExp): string => (/<head>[\s\S]*?<\/head>/.exec(h)?.[0].match(tag) ?? []).join();
export const isNew = (h: string): boolean => (h.match(/id="v3"/g) ?? []).length === 1 && /sd2-/.test(h);
/** What a page with a key in its address must not have in the head. */
export const TOLD = /<link rel="(?:canonical|alternate|manifest)"|property="og:|name="twitter:|application\/ld\+json|serviceWorker|install-prompt/;
/** The page's own words, once each and in order: without the mark at the top of the old one, and what the new frame says itself. */
const FRAME = ["Rett fra", "Bonden", "Rett fra Bonden", "Hjem", "/", "Høydedata: U.S. Geological Survey og NOAA, via Terrain Tiles. Kyst og grenser: Natural Earth."];
export const told = (h: string): string => tight(sentences(middle(h)).filter((s) => !FRAME.includes(s)).join(""));

export async function runRfbSmasiderV2Tests(opts: { log?: boolean } = {}): Promise<TestSummary> {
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

  const env = process.env;
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, env[k]]));
  const setEnv = (key: string, value: string | null | undefined) => { if (value == null) delete env[key]; else env[key] = value; };
  const look = (on: boolean) => setEnv(FLAG, on ? "1" : null);
  const prevDb = __peekDbForTesting();
  const [prevLog, prevError] = [console.log, console.error];
  const db = new Database(":memory:");
  let server: http.Server | null = null;
  try {
    for (const k of ENV_KEYS) setEnv(k, ON[k]);
    env.DENTAL_DB_PATH = prevEnv.DENTAL_DB_PATH ?? ":memory:";
    env.EXPERIENCES_DB_PATH = prevEnv.EXPERIENCES_DB_PATH ?? ":memory:";
    __setDbForTesting(db as any);
    if (!log) console.log = () => { /* silence */ };
    __initSchemaForTesting(db as any);
    try { (require("../config/vertical-config") as typeof import("../config/vertical-config")).loadConfigsAtBoot({ dir: "./verticals" }); } catch { /* loaded already */ }

    // ── A producer with a claim that waits, one with goods whose stock date runs out, and one that has shown interest ──
    const farm = (id: string, name: string): string => {
      db.prepare("INSERT INTO agents (id, name, description, provider, contact_email, url, version, role, api_key, is_active, is_verified, last_seen_at) VALUES (?, ?, 'x', 'x', 'x@example.invalid', 'https://x.example.invalid', '1', 'producer', ?, 1, 0, datetime('now'))").run(id, name, `key-${id}`);
      return id;
    };
    farm("sma-varer", "Varegården");
    farm("sma-interesse", 'Ost & <b>Venner</b>');
    const krav = farm("sma-krav", "Kravgården");
    db.prepare("INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status, verification_code, expires_at) VALUES ('c1', ?, 'Kari Test', 'kari@example.invalid', 'pending_review', '000000', datetime('now', '+1 day'))").run(krav);
    db.prepare("INSERT INTO agent_owner_interest (agent_id, owner_interest, owner_interest_at) VALUES ('sma-interesse', 'confirmed_positive', datetime('now'))").run();
    db.prepare(`UPDATE agents SET order_notifications_opt_in = 1, is_verified = 1, trust_score = 0.7, lat = 59.91, lng = 10.75, city = 'Oslo', categories = '["vegetables"]', tags = '[]', catalog_hidden = 0, origin = 'discovery', contact_email = 'post@varer.example.no', url = 'https://varer.example.no', vertical_id = 'rfb', claimed_at = '2026-10-01T00:00:00.000Z' WHERE id = 'sma-varer'`).run();
    db.prepare("INSERT INTO agent_knowledge (agent_id, email, website, about, verification_status, verified_second_line) VALUES ('sma-varer', 'post@varer.example.no', 'https://varer.example.no', 'Liten gård.', 'verified', 0)").run();
    db.prepare("INSERT INTO agent_claims (id, agent_id, claimant_name, claimant_email, status, verified_at) VALUES ('c0', 'sma-varer', 'Eier', 'post@varer.example.no', 'verified', '2026-10-01T00:00:00.000Z')").run();
    const sju = new Date(Date.now() + 7 * 864e5);
    const notice = (nonce: string, ids: string[]): string => {
      db.prepare("INSERT INTO stock_check_notices (id, agent_id, product_ids, item_count, status, created_at, sent_at, link_expires_at) VALUES (?, 'sma-varer', ?, ?, 'sent', ?, ?, ?)")
        .run(crypto.createHash("sha256").update(nonce).digest("hex"), JSON.stringify(ids), ids.length, new Date().toISOString(), new Date().toISOString(), sju.toISOString());
      return `/lagerstatus/${stock.makeStockCheckToken("sma-varer", nonce, sju)}`;
    };
    const stock = require("../services/stock-check-reminder") as typeof import("../services/stock-check-reminder");
    const avmeld = require("../services/avmeld-service") as typeof import("../services/avmeld-service");
    const report = require("../services/owner-monthly-report") as typeof import("../services/owner-monthly-report");
    const milestone = require("../services/owner-milestone-email") as typeof import("../services/owner-milestone-email");
    const changes = require("../services/owner-changes-digest") as typeof import("../services/owner-changes-digest");
    const preview = require("./owner-preview") as typeof import("./owner-preview");
    const claims = require("./claim-action-link") as typeof import("./claim-action-link");
    const payments = require("./payments") as typeof import("./payments");
    db.prepare("INSERT INTO products (id, agent_id, name, name_norm, price_nok, unit, category, availability, availability_source, availability_updated_at) VALUES ('p1', 'sma-varer', 'Gulrot', 'gulrot', 30, 'kg', 'vegetables', 'in_stock', 'producer_dashboard', ?)").run(new Date(Date.now() - 13 * 864e5).toISOString());

    const app = express();
    app.set("trust proxy", true);
    for (const r of [require("./avmeld"), require("./rapport-avmeld"), preview, payments, require("./stock-check"), require("./order-activation-link"), claims, require("./discovery")]) app.use((r as any).default);
    app.use((_req, res) => { res.status(404).send("not found"); });
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as AddressInfo).port;
    const ask = (method: "GET" | "POST", p: string, host = "rettfrabonden.com", form = "", more: Record<string, string> = {}) => new Promise<Answer>((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port, path: p, method, agent: false, headers: { Host: host, "User-Agent": "Mozilla/5.0 Chrome/131.0.0.0", ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": String(Buffer.byteLength(form)) } : {}), ...more } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, html: String(Buffer.concat(chunks)), head: res.headers }));
      });
      r.on("error", reject);
      r.end(form);
    });
    const path = (url: string | null): string => String(url).replace(/^https?:\/\/[^/]+/, "");

    const token = {
      avmeld: path(avmeld.unsubscribeUrl("kari@example.invalid", "rfb")), rapport: path(report.ownerReportUnsubscribeUrl("sma-varer")), milepael: path(milestone.ownerMilestoneUnsubscribeUrl("sma-varer")),
      endring: path(changes.ownerChangesUnsubscribeUrl("sma-varer")), lager: notice("fast-nonce-for-testing-1", ["p1"]), tomt: notice("fast-nonce-for-testing-2", []),
      forhandsvis: `/forhandsvis/${preview.makeOwnerPreviewToken("sma-interesse", Math.floor(sju.getTime() / 1000))}`, utlopt: `/forhandsvis/${preview.makeOwnerPreviewToken("sma-interesse", 1)}`,
    };
    const oa = path(avmeld.unsubscribeUrl("kari@example.invalid", "experiences"));
    const claimLinks = (require("../services/claim-action-link") as typeof import("../services/claim-action-link")).createClaimActionLinks("c1") as { ok: boolean; links?: { action: string; url: string }[] };
    const krever = (claimLinks.links ?? []).map((l) => path(l.url));
    const WRONG = ["/avmeld/feil", "/rapport-avmeld/feil", "/milepael-avmeld/feil", "/endring-avmeld/feil", "/lagerstatus/feil", "/forhandsvis/feil", "/eierkrav/handling?t=feil"];
    const PAID = ["/betaling/takk", "/betaling/avbrutt"];
    const SMALL = [...Object.values(token), ...krever, ...WRONG, "/aktiver-bestillinger", ...PAID];
    const ALL = [...SMALL, "/vilkar", "/terms"];
    const all = async (host?: string): Promise<Record<string, Answer>> => Object.fromEntries(await Promise.all(ALL.map(async (p) => [p, await ask("GET", p, host)])));
    const other = async () => [await all("opplevagent.no"), await all("finn-tannlege.no"), { [oa]: await ask("GET", oa), feil: await ask("GET", "/avmeld/feil", "opplevagent.no") }];

    const off = await all();
    const otherOff = await other();
    look(true);
    const on = await all();
    const otherOn = await other();
    look(false);
    const again = await all();

    // ── m1 ──
    ok(krever.length >= 2 && Object.values(token).every((p) => !/null|undefined/.test(p)), "m1a: there is a link of every kind to try", [krever.length, token]);
    ok([...Object.values(token).filter((p) => p !== token.utlopt), ...krever, ...PAID, "/vilkar"].every((p) => off[p].status === 200) && off[token.utlopt].status === 410 && WRONG.every((p) => [400, 404].includes(off[p].status)), "m1b: and each of them answers", ALL.map((p) => [p.slice(0, 24), off[p].status]));
    ok(ALL.every((p) => !/id="v3"|sd2-|kart3d/.test(off[p].html)), "m1c: off: nothing of the new look", ALL.filter((p) => /id="v3"|sd2-|kart3d/.test(off[p].html)));
    ok(ALL.filter((p) => !krever.includes(p)).every((p) => off[p].html === again[p].html), "m1d: off again: the same page to the last letter");

    // The old /vilkar around the terms: its head, styles, scripts and foot. The terms are the same text in both looks, and may be edited. Changed on purpose? Then this is the new number.
    const around = off["/vilkar"].html.replace(/\r/g, "").replace(/<h1>Vilkår[\s\S]*(?=<footer>)/, "");
    const shape = crypto.createHash("sha256").update(around).digest("hex").slice(0, 16);
    ok(around.length < off["/vilkar"].html.length / 2 && shape === "a5bb6ef358f62055", "m1e: off: /vilkar is built as before", [around.length, shape]);

    // ── m2 ──
    ok(ALL.every((p) => isNew(on[p].html)), "m2a: on: every one of them has the new look", ALL.filter((p) => !isNew(on[p].html)));
    ok(ALL.every((p) => on[p].status === off[p].status), "m2b: with the same status");
    for (const [name, tag] of [["title", /<title>[^<]*<\/title>/g], ["robots", /<meta name="robots"[^>]*>/g], ["description", /<meta name="description"[^>]*>/g]] as [string, RegExp][])
      ok(ALL.every((p) => letters(inHead(on[p].html, tag)) === letters(inHead(off[p].html, tag))), `m2c: the same ${name}`, ALL.filter((p) => letters(inHead(on[p].html, tag)) !== letters(inHead(off[p].html, tag))).map((p) => [p, inHead(off[p].html, tag), inHead(on[p].html, tag)]));
    const HEADERS = ["cache-control", "referrer-policy", "x-robots-tag", "content-type"];
    ok(ALL.every((p) => HEADERS.every((h) => on[p].head[h] === off[p].head[h])), "m2d: the same headers", ALL.filter((p) => HEADERS.some((h) => on[p].head[h] !== off[p].head[h])));
    ok(ALL.filter((p) => !PAID.includes(p)).every((p) => !TOLD.test(on[p].html)), "m2e: no address, nothing to share and no app to install in the head", ALL.filter((p) => !PAID.includes(p) && TOLD.test(on[p].html)));

    // ── m3 ──
    const text = (h: string): string => tight(sentences(whole(h)).join(""));
    const lost = ALL.flatMap((p) => { const now = text(on[p].html); return sentences(whole(off[p].html)).filter((s) => !now.includes(tight(s))).map((s) => [p.slice(0, 24), s]); })
      .filter(([p, s]) => !(["/vilkar", "/terms"].includes(p) && ["Rett fra Bonden ·", "Privacy", "Source"].includes(s))); // the old page's own foot, in English: the site's foot leads to the same
    ok(lost.length === 0, "m3a: every sentence is still there", lost.slice(0, 8));
    const OURS = tight("Stans bevegelsen Hjem / Høydedata: U.S. Geological Survey og NOAA, via Terrain Tiles. Kyst og grenser: Natural Earth. På denne siden");
    const added = ALL.flatMap((p) => { const was = text(off[p].html) + OURS; return sentences(middle(on[p].html)).filter((s) => !was.includes(tight(s))).map((s) => [p.slice(0, 24), s]); });
    ok(added.length === 0, "m3b: and no word is new", added.slice(0, 8));
    ok(SMALL.every((p) => told(on[p].html) === told(off[p].html)), "m3h: once each, and in the same order", SMALL.filter((p) => told(on[p].html) !== told(off[p].html)).map((p) => [p.slice(0, 24), told(off[p].html), told(on[p].html)]));
    // The new /vilkar says its headings in a list too, over the terms: from the first line of them to the last they are the same.
    const terms = (h: string): string => { const t = told(h); return t.slice(t.indexOf("VelkommentilRettfraBonden"), t.lastIndexOf("Operator:")); };
    ok(terms(off["/vilkar"].html).length > 4000 && terms(on["/vilkar"].html) === terms(off["/vilkar"].html), "m3i: and so are the terms", [terms(off["/vilkar"].html).length, terms(on["/vilkar"].html).length]);
    const lostLinks = ALL.flatMap((p) => { const now = links(whole(on[p].html)); return links(whole(off[p].html)).filter((l) => !now.includes(l)).map((l) => [p.slice(0, 24), l]); });
    ok(lostLinks.length === 0, "m3c: every link too", lostLinks.slice(0, 8));
    const same = (p: string): boolean => { const cut = (s: string) => (krever.includes(p) ? s.replace(/value="[^"]{40,}"/g, "T") : s); return cut(forms(on[p].html)) === cut(forms(off[p].html)); };
    ok(ALL.every(same) && [token.avmeld, token.rapport, token.lager, krever[0]].every((p) => /<form [^>]*method="post"/i.test(forms(on[p].html)) && /<button/.test(forms(on[p].html))), "m3d: the forms and the buttons are the same", ALL.filter((p) => !same(p)).map((p) => [forms(off[p].html), forms(on[p].html)]));
    ok(on[token.lager].html.includes("Gulrot") && sentences(middle(on[token.tomt].html)).includes("Ingen varer å bekrefte"), "m3g: the stock page lists the goods, and says so when there are none");
    ok(ALL.every((p) => (middle(on[p].html).match(/<h1\b/g) ?? []).length === 1), "m3e: one main heading on every page", ALL.filter((p) => (middle(on[p].html).match(/<h1\b/g) ?? []).length !== 1));
    ok(on[token.forhandsvis].html.includes("<h1>Ost &amp; &lt;b&gt;Venner&lt;/b&gt;</h1>") && !/<b>Venner/.test(on[token.forhandsvis].html) && !/&amp;(?:amp|lt|gt|quot)/.test(on[token.forhandsvis].html), "m3f: a farm's name is text, never markup");

    // ── m4 ──
    const key = (p: string): string => p.split("/").pop() || "";
    ok(Object.values(token).every((p) => key(p).length > 20 && !on[p].html.includes(key(p))), "m4a: the key in the address is not on the page", Object.entries(token).filter(([, p]) => on[p].html.includes(key(p))).map(([k]) => k));
    ok(krever.every((p) => { const k = new URL(p, "https://x.no").searchParams.get("t") || ""; return !on[p].html.replace(/<input type="hidden"[^>]*>/g, "").includes(k); }), "m4b: a claim's key only where it was: in the form");
    const from = (h: string): string[] => (h.match(/<(?:script|img|link|source|iframe)\b[^>]*(?:src|href|srcset)="(?:https?:)?\/\/[^"]*"/g) ?? []).filter((t) => !/rel="(?:canonical|alternate)"/.test(t));
    ok(ALL.every((p) => from(on[p].html).length === 0), "m4c: nothing is fetched from another site", ALL.flatMap((p) => from(on[p].html)).slice(0, 4));
    ok(SMALL.every((p) => !/<script type="module"/.test(on[p].html)), "m4d: no script draws the land on the small pages");

    // ── m5 ──
    ok([0, 1, 2].every((i) => Object.keys(otherOff[i]).every((p) => krever.includes(p) || otherOn[i][p].html === otherOff[i][p].html)), "m5a: Opplevagent's pages and the sister sites are the same with the switch on", [0, 1, 2].flatMap((i) => Object.keys(otherOff[i]).filter((p) => !krever.includes(p) && otherOn[i][p].html !== otherOff[i][p].html).map((p) => [i, p.slice(0, 30)])));
    ok(otherOff[2][oa].html.includes("Opplevagent") && otherOff[2][oa].status === 200, "m5b: and one of them is an unsubscribe page of Opplevagent's");

    // ── m6 ──
    look(true);
    const press = async (p: string, form = "", more = {}) => { const a = await ask("POST", p, undefined, form, { Origin: "https://rettfrabonden.com", ...more }); return [a.status, isNew(a.html), /<h1>([^<]*)/.exec(a.html)?.[1]]; };
    const strange = await press(token.lager, "", { Origin: "https://ondt.example" });
    ok(strange[0] === 403 && strange[1] === true, "m6a: a press from another site is refused, in the new look", strange);
    const pressed = { avmeld: await press(token.avmeld), rapport: await press(token.rapport), milepael: await press(token.milepael), endring: await press(token.endring), lager: await press(token.lager), feil: await press("/avmeld/feil"), aktiver: await press("/aktiver-bestillinger") };
    ok(["avmeld", "rapport", "milepael", "endring", "lager"].every((k) => (pressed as any)[k][0] === 200) && Object.values(pressed).every((a) => a[1] === true), "m6b: the page after a press has the new look", pressed);
    ok(avmeld.isUnsubscribed("kari@example.invalid"), "m6c: and the press did what it said");
    look(false);

    // ── m7 ──
    const v = middle(on["/vilkar"].html);
    const english = /<section lang="en">([\s\S]*?)<\/section>/.exec(v)?.[1] ?? "";
    ok(/<h2 id="en">/.test(english) && !/<h[12](?! id="en")/.test(english) && (english.match(/<h3/g) ?? []).length > 5, "m7a: the English terms are one part of the page, marked as English");
    const ids = new Set([...v.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
    const inPage = links(v).filter((l) => l.startsWith("#"));
    ok(inPage.length > 5 && inPage.includes("#en") && inPage.every((l) => ids.has(decodeURIComponent(l.slice(1)))), "m7b: every link in the list leads to a part of it", inPage.filter((l) => !ids.has(decodeURIComponent(l.slice(1)))));
    ok(on["/vilkar"].html === on["/terms"].html, "m7c: the old addresses show the same page");
  } catch (err: any) {
    ok(false, "unexpected error", String(err?.stack || err));
  } finally {
    console.log = prevLog;
    console.error = prevError;
    if (server) await new Promise<void>((resolve) => { server!.closeAllConnections?.(); server!.close(() => resolve()); });
    for (const k of ENV_KEYS) setEnv(k, prevEnv[k]);
    __setDbForTesting(prevDb as any);
    db.close();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runRfbSmasiderV2Tests({ log: true }).then((r) => {
    console.info(`\n${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
