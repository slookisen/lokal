/**
 * email-reveal-guard.test.ts — dev-request
 * 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting, slice 1.
 *
 *   S   the switch per host (default off) and the limit from the env
 *   C   CCBot by User-Agent, any case
 *   L   the limit: distinct profiles, repeat views free, a list counts each
 *       profile, the rest of a list over the limit gets nothing
 *   W   the sliding hour (injected clock)
 *   K   one counter per host and client; IPv6 grouped per /56; keys hashed
 *   M   the memory bound (client cap, least recently seen evicted, sweep)
 *   R   revealEmailFor: switch off = null (no-op, also for CCBot); CCBot and
 *       a missing IP get nothing; the log line has counts and ids only
 *   T   S-A4 trap block: a hit withholds every id for that client on that
 *       host for 24 h (injected clock), other clients and hosts unaffected,
 *       switch off records nothing, no IP records nothing, a renewed hit
 *       extends the block, memory bound, log lines without IP or e-mail
 *   F   S-A6b Fetch Metadata: cross-site / same-site / subresource hits
 *       register no block; same-origin / none navigation and absent headers
 *       do; the skip log line carries no IP
 *   V   S-A6b verified AI readers (V63) are exempt from the trap (sync cache
 *       and the awaited settle); an unverified client with an AI-reader UA
 *       is blocked
 *   Y   S-A6b Retry-After for a trap-blocked client = remaining block time
 *   N   daily counter of withheld reveals (dev-request
 *       2026-12-26-epostvern-teller-for-avviste-visninger): every reason per
 *       day and host, writes add up, switch off counts nothing, a failed
 *       write is kept and shown, 90-day prune, admin read (403, window, no
 *       IP or ids)
 *
 * S–Y: no DB, no HTTP; N uses its own in-memory DB and a local server. Standalone: npx tsx src/services/email-reveal-guard.test.ts
 * Wired into tests/test.ts via runEmailRevealGuardTests().
 */

import {
  EMAIL_REVEAL_DEFAULT_LIMIT,
  EMAIL_REVEAL_TRAP_BLOCK_MS,
  EmailRevealStore,
  EmailRevealTrapStore,
  recordEmailRevealTrapHit,
  settleEmailRevealTrapAiReader,
  emailRevealTrapRetryAfterSeconds,
  emailTrapFetchSkip,
  __emailRevealAiReadersSettledForTesting,
  emailRevealBaseLimit,
  emailRevealGuardEnabled,
  isCcBotUserAgent,
  revealEmailFor,
  __resetEmailRevealGuardForTesting,
} from "./email-reveal-guard";
import Database from "better-sqlite3";
import express from "express";
import type { AddressInfo } from "net";
import { __initSchemaForTesting } from "../database/init";
import { createEmailRevealWithheldStore } from "./email-reveal-withheld-store";
import adminEmailRevealWithheldRoutes from "../routes/admin-email-reveal-withheld";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export async function runEmailRevealGuardTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const ok = (cond: boolean, label: string) => {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  };
  const eq = (actual: unknown, expected: unknown, label: string) =>
    ok(JSON.stringify(actual) === JSON.stringify(expected), `${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  const sorted = (s: ReadonlySet<string> | null) => (s === null ? null : [...s].sort());

  const envKeys = ["EMAIL_REVEAL_GUARD_DENTAL", "EMAIL_REVEAL_GUARD_RFB", "EMAIL_REVEAL_GUARD_EXPERIENCES", "EMAIL_REVEAL_PER_IP_PER_HOUR", "ADMIN_KEY", "ANALYTICS_ADMIN_KEY"];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  try {
    // ── S: switch and limit ──────────────────────────────────────────────
    eq(emailRevealGuardEnabled("dental", {}), false, "S1: no env -> off (default)");
    for (const v of ["on", "1", "true", " ON ", "True"]) {
      eq(emailRevealGuardEnabled("dental", { EMAIL_REVEAL_GUARD_DENTAL: v }), true, `S2: ${JSON.stringify(v)} -> on`);
    }
    for (const v of ["off", "0", "false", "", "yes", "enabled"]) {
      eq(emailRevealGuardEnabled("dental", { EMAIL_REVEAL_GUARD_DENTAL: v }), false, `S3: ${JSON.stringify(v)} -> off`);
    }
    eq(
      [emailRevealGuardEnabled("rfb", { EMAIL_REVEAL_GUARD_DENTAL: "on" }), emailRevealGuardEnabled("experiences", { EMAIL_REVEAL_GUARD_DENTAL: "on" }),
        emailRevealGuardEnabled("rfb", { EMAIL_REVEAL_GUARD_RFB: "1" }), emailRevealGuardEnabled("experiences", { EMAIL_REVEAL_GUARD_EXPERIENCES: "1" })],
      [false, false, true, true],
      "S4: one switch per host"
    );
    eq(emailRevealBaseLimit({}), EMAIL_REVEAL_DEFAULT_LIMIT, "S5: no limit env -> 30");
    eq(EMAIL_REVEAL_DEFAULT_LIMIT, 30, "S5b: the default is 30");
    eq([emailRevealBaseLimit({ EMAIL_REVEAL_PER_IP_PER_HOUR: "5" }), emailRevealBaseLimit({ EMAIL_REVEAL_PER_IP_PER_HOUR: " 0 " })], [5, 0], "S6: a whole number is taken");
    for (const v of ["-1", "abc", "2.5", "1e3", "9999999"]) {
      eq(emailRevealBaseLimit({ EMAIL_REVEAL_PER_IP_PER_HOUR: v }), 30, `S7: ${JSON.stringify(v)} -> the default`);
    }

    // ── C: CCBot ─────────────────────────────────────────────────────────
    for (const ua of ["CCBot/2.0 (https://commoncrawl.org/faq/)", "ccbot", "Mozilla/5.0 (compatible; CCBot/3.1)"]) {
      eq(isCcBotUserAgent(ua), true, `C1: ${JSON.stringify(ua)} is CCBot`);
    }
    for (const ua of ["Mozilla/5.0", "GPTBot/1.0", "ClaudeBot/1.0", "", undefined, null]) {
      eq(isCcBotUserAgent(ua as string | undefined), false, `C2: ${JSON.stringify(ua)} is not CCBot`);
    }

    // ── L: the limit ─────────────────────────────────────────────────────
    let t = 1_000_000;
    const clock = () => t;
    {
      const s = new EmailRevealStore({ now: clock });
      const k = s.clientKey("203.0.113.7");
      eq(sorted(s.reveal("dental", k, ["a", "b"], 3)), ["a", "b"], "L1: under the limit -> all");
      eq(sorted(s.reveal("dental", k, ["a", "b", "a"], 3)), ["a", "b"], "L2: repeat views (and duplicates) count once");
      eq(sorted(s.reveal("dental", k, ["c", "d", "e"], 3)), ["c"], "L3: a list counts each profile; once at the limit the rest get nothing");
      eq(sorted(s.reveal("dental", k, ["a", "d"], 3)), ["a"], "L4: over the limit, a profile already counted is still free; a new one is not");
      eq(sorted(s.reveal("dental", k, [], 3)), [], "L5: an empty list");
      eq(sorted(new EmailRevealStore({ now: clock }).reveal("dental", k, ["a"], 0)), [], "L6: limit 0 -> nothing");
      const s2 = new EmailRevealStore({ now: clock });
      const ids = Array.from({ length: 200 }, (_, i) => `p${i}`);
      let got = 0;
      for (const id of ids) got += s2.reveal("dental", k, [id], 30).size;
      eq(got, 30, "L7: 200 profiles one by one from one IP -> e-mail in exactly 30 (AC1 at the guard)");
      eq(s2.reveal("dental", k, ids, 30).size, 30, "L8: ... and the same 200 as one list -> the same 30");
    }

    // ── W: the sliding hour ──────────────────────────────────────────────
    {
      t = 5_000_000;
      const s = new EmailRevealStore({ now: clock });
      const k = s.clientKey("198.51.100.2");
      s.reveal("dental", k, ["a"], 3);
      t += 30 * 60_000;
      s.reveal("dental", k, ["b", "c"], 3);
      t += 29 * 60_000;
      eq(sorted(s.reveal("dental", k, ["d"], 3)), [], "W1: 59 min after the first -> still at the limit");
      t += 60_000;
      eq(sorted(s.reveal("dental", k, ["d", "e"], 3)), ["d"], "W2: 60 min after «a» -> one slot free again (sliding, not a fixed hour)");
      eq(sorted(s.reveal("dental", k, ["a"], 3)), [], "W3: «a» left the window, so it counts anew (and the window is full)");
      t += 30 * 60_000;
      eq(sorted(s.reveal("dental", k, ["a", "x"], 3)), ["a", "x"], "W4: «b» and «c» left too -> two new slots");
    }

    // ── K: keys and hosts ────────────────────────────────────────────────
    {
      const s = new EmailRevealStore({ now: clock });
      const k1 = s.clientKey("203.0.113.9");
      const k2 = s.clientKey("203.0.113.10");
      s.reveal("dental", k1, ["a", "b"], 2);
      eq(sorted(s.reveal("dental", k2, ["c"], 2)), ["c"], "K1: another IP has its own count");
      eq(sorted(s.reveal("rfb", k1, ["c"], 2)), ["c"], "K2: another host has its own count");
      eq(sorted(s.reveal("dental", k1, ["c"], 2)), [], "K3: the same host and IP share one count (pages and APIs alike)");
      ok(!k1.includes("203.0.113.9") && /^[A-Za-z0-9_-]{16}$/.test(k1), "K4: the key is a fixed-size hash, never the IP");
      eq(s.clientKey("2001:db8:1:100::1") === s.clientKey("2001:db8:1:1ff::2"), true, "K5: IPv6 grouped per /56, as the rate limiters do");
      eq(new EmailRevealStore().clientKey("203.0.113.9") === k1, false, "K6: the salt is random per store (process)");
    }

    // ── M: memory ────────────────────────────────────────────────────────
    {
      t = 10_000_000;
      const s = new EmailRevealStore({ now: clock, maxClients: 3 });
      const keys = ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4", "192.0.2.5"].map((ip) => s.clientKey(ip));
      s.reveal("dental", keys[0]!, ["a"], 1);
      s.reveal("dental", keys[1]!, ["a"], 1);
      s.reveal("dental", keys[2]!, ["a"], 1);
      s.reveal("dental", keys[0]!, ["a"], 1); // seen again: now the most recent
      s.reveal("dental", keys[3]!, ["a"], 1);
      eq(s.size("dental"), 3, "M1: never more clients than the cap");
      eq(sorted(s.reveal("dental", keys[0]!, ["b"], 1)), [], "M2: a recently seen client keeps its count");
      eq(sorted(s.reveal("dental", keys[1]!, ["b"], 1)), ["b"], "M3: the least recently seen was evicted (its count starts again)");
      const big = new EmailRevealStore({ now: clock, maxClients: 50 });
      for (let i = 0; i < 1000; i++) big.reveal("dental", big.clientKey(`10.0.${i >> 8}.${i & 255}`), ["a", "b", "c"], 30);
      eq(big.size("dental"), 50, "M4: 1000 clients through a cap of 50 -> 50 held");
      t += 61 * 60_000;
      big.reveal("dental", big.clientKey("198.51.100.200"), ["a"], 30);
      eq(big.size("dental"), 1, "M5: after the hour, the sweep drops every expired client");
      const s3 = new EmailRevealStore({ now: clock });
      s3.reveal("dental", s3.clientKey("192.0.2.9"), ["z"], 0);
      eq(s3.size("dental"), 0, "M6: a client given nothing is not held");
    }

    // ── R: revealEmailFor ────────────────────────────────────────────────
    {
      const lines: string[] = [];
      t = 20_000_000;
      __resetEmailRevealGuardForTesting({ now: clock, log: (l) => lines.push(l) });
      const req = (ip: string | undefined, ua?: string) => ({ ip, headers: ua === undefined ? {} : { "user-agent": ua } }) as any;
      delete process.env.EMAIL_REVEAL_GUARD_DENTAL;
      process.env.EMAIL_REVEAL_PER_IP_PER_HOUR = "2";
      eq(revealEmailFor(req("203.0.113.1"), "dental", ["a"]), null, "R1: switch off -> null (the caller changes nothing)");
      eq(revealEmailFor(req("203.0.113.1", "CCBot/2.0"), "dental", ["a"]), null, "R2: switch off -> null also for CCBot");
      eq(lines.length, 0, "R3: switch off -> nothing logged");
      process.env.EMAIL_REVEAL_GUARD_DENTAL = "on";
      eq(revealEmailFor(req("203.0.113.1", "CCBot/2.0 (https://commoncrawl.org/faq/)"), "dental", ["a", "b"]), new Set() as any, "R4: CCBot -> nothing, also on its first request");
      eq(sorted(revealEmailFor(req("203.0.113.1", "Mozilla/5.0"), "dental", ["a", "b", "c"])), ["a", "b"],
        "R5: the same IP as a browser -> its own limit applies (CCBot's request counted nothing)");
      eq(sorted(revealEmailFor(req(""), "dental", ["a"])), [], "R6: no usable IP -> fail closed (nothing)");
      eq(sorted(revealEmailFor(req(undefined), "dental", ["a"])), [], "R6b: ... also when req.ip is undefined");
      eq(sorted(revealEmailFor(req("203.0.113.1"), "rfb", ["a"])), null, "R7: the RFB switch is still off");
      eq(sorted(revealEmailFor(req("203.0.113.1"), "dental", [])), [], "R8: switch on, no profile with e-mail -> empty, not null");
      const parsed = lines.map((l) => JSON.parse(l));
      eq(parsed.map((p) => [p.evt, p.reason, p.revealed, p.withheld]), [
        ["email_reveal_withheld", "ccbot", 0, 2],
        ["email_reveal_withheld", "limit", 2, 1],
        ["email_reveal_withheld", "no_ip", 0, 1],
        ["email_reveal_withheld", "no_ip", 0, 1],
      ], "R9: one log line per request with e-mail withheld: reason and counts");
      eq(parsed[1].profile_ids, ["c"], "R10: ... with the withheld profile ids");
      ok(lines.every((l) => !l.includes("@") && !l.includes("203.0.113")), "R11: no e-mail address and no IP in any log line");
      lines.length = 0;
      revealEmailFor(req("203.0.113.50"), "dental", Array.from({ length: 12 }, (_, i) => `id${i}`));
      eq(JSON.parse(lines[0]!).profile_ids.length, 5, "R12: at most five ids per log line");
    }

    // ── T: trap block (S-A4) ─────────────────────────────────────────────
    {
      const lines: string[] = [];
      t = 30_000_000;
      // S-A6b: the trap now asks the AI-reader verifier; no list loads here (no network).
      __resetEmailRevealGuardForTesting({ now: clock, log: (l) => lines.push(l), aiReaders: { ipListFetcher: async () => new Response("no", { status: 404 }) as any } });
      const req = (ip: string | undefined, ua?: string) => ({ ip, headers: ua === undefined ? {} : { "user-agent": ua } }) as any;
      delete process.env.EMAIL_REVEAL_PER_IP_PER_HOUR;
      delete process.env.EMAIL_REVEAL_GUARD_DENTAL;
      delete process.env.EMAIL_REVEAL_GUARD_RFB;
      eq(recordEmailRevealTrapHit(req("198.51.100.1"), "dental"), "off", "T1: switch off -> the hit is not recorded");
      eq(lines.length, 0, "T2: switch off -> nothing logged");
      process.env.EMAIL_REVEAL_GUARD_DENTAL = "on";
      process.env.EMAIL_REVEAL_GUARD_RFB = "on";
      eq(sorted(revealEmailFor(req("198.51.100.1"), "dental", ["a"])), ["a"], "T3: a hit while the switch was off left no block");
      eq(recordEmailRevealTrapHit(req(""), "dental"), "no_ip", "T4: no usable IP -> nothing recorded");
      eq(recordEmailRevealTrapHit(req(undefined), "dental"), "no_ip", "T4b: ... also when req.ip is undefined");
      lines.length = 0;
      eq(recordEmailRevealTrapHit(req("198.51.100.2", "GPTBot/1.2"), "dental"), "blocked", "T5: switch on -> blocked (an AI-reader UA alone does not exempt)");
      eq(sorted(revealEmailFor(req("198.51.100.2"), "dental", ["a", "b"])), [], "T6: the blocked client gets no e-mail on any profile");
      eq(sorted(revealEmailFor(req("198.51.100.2"), "dental", ["a"])), [], "T6b: ... also on a profile it was not refused before");
      eq(sorted(revealEmailFor(req("198.51.100.3"), "dental", ["a", "b"])), ["a", "b"], "T7: another IP is unaffected");
      eq(sorted(revealEmailFor(req("198.51.100.2"), "rfb", ["a"])), ["a"], "T8: another host is unaffected (one block per host)");
      t += EMAIL_REVEAL_TRAP_BLOCK_MS - 1;
      eq(sorted(revealEmailFor(req("198.51.100.2"), "dental", ["c"])), [], "T9: still blocked just before 24 h");
      t += 1;
      eq(sorted(revealEmailFor(req("198.51.100.2"), "dental", ["c"])), ["c"], "T10: after 24 h the block has expired");
      eq(recordEmailRevealTrapHit(req("198.51.100.2"), "dental"), "blocked", "T11: a hit after expiry is a new block");
      t += 1000;
      eq(recordEmailRevealTrapHit(req("198.51.100.2"), "dental"), "renewed", "T12: a hit within a block renews it");
      t += EMAIL_REVEAL_TRAP_BLOCK_MS - 500;
      eq(sorted(revealEmailFor(req("198.51.100.2"), "dental", ["d"])), [], "T13: the renewed block runs 24 h from the latest hit");
      process.env.EMAIL_REVEAL_GUARD_DENTAL = "off";
      eq(revealEmailFor(req("198.51.100.2"), "dental", ["d"]), null, "T14: switch off while blocked -> null (no change, as on main)");
      process.env.EMAIL_REVEAL_GUARD_DENTAL = "on";
      const parsed = lines.map((l) => JSON.parse(l));
      const hits = parsed.filter((p) => p.evt === "email_reveal_trap_hit");
      await __emailRevealAiReadersSettledForTesting();
      eq(hits.map((p) => [p.host, p.reason, p.renewed]), [["dental", "trap_hit", false], ["dental", "trap_hit", false], ["dental", "trap_hit", true]], "T15: one trap_hit log line per recorded hit");
      ok(hits.every((p) => typeof p.client === "string" && p.client.length === 12), "T16: ... with the hashed client id");
      ok(parsed.filter((p) => p.evt === "email_reveal_withheld").every((p) => p.reason === "trap_blocked" && p.revealed === 0), "T17: withheld lines for the blocked client have reason trap_blocked");
      ok(lines.every((l) => !l.includes("@") && !l.includes("198.51.100") && !l.includes("GPTBot")), "T18: no e-mail address, no IP and no User-Agent in any log line");
      // memory bound
      let tt = 0;
      const ts = new EmailRevealTrapStore({ now: () => tt, maxBlocked: 3, blockMs: 100 });
      for (const k of ["k1", "k2", "k3", "k4"]) ts.block("rfb", k);
      eq([ts.size("rfb"), ts.isBlocked("rfb", "k1"), ts.isBlocked("rfb", "k4")], [3, false, true], "T19: at the cap the oldest block is dropped");
      tt = 100;
      ts.block("rfb", "k5");
      eq([ts.size("rfb"), ts.isBlocked("rfb", "k2"), ts.isBlocked("rfb", "k5")], [1, false, true], "T20: expired blocks are pruned first");
      eq(ts.size("dental"), 0, "T21: hosts are separate");
    }

    // ── F: Fetch Metadata (S-A6b) ────────────────────────────────────────
    {
      const lines: string[] = [];
      t = 40_000_000;
      __resetEmailRevealGuardForTesting({ now: clock, log: (l) => lines.push(l) });
      process.env.EMAIL_REVEAL_GUARD_DENTAL = "on";
      const req = (ip: string, h: Record<string, string> = {}) => ({ ip, headers: { "user-agent": "Mozilla/5.0", ...h } }) as any;
      const blocked = (ip: string) => sorted(revealEmailFor(req(ip), "dental", ["a"]))!.length === 0;
      eq(recordEmailRevealTrapHit(req("192.0.2.10", { "sec-fetch-site": "cross-site", "sec-fetch-dest": "image", "sec-fetch-mode": "no-cors" }), "dental"),
        "skipped_cross_site", "F1: cross-site <img> hit -> skipped");
      eq(blocked("192.0.2.10"), false, "F2: ... and that IP still gets e-mail");
      eq(recordEmailRevealTrapHit(req("192.0.2.11", { "sec-fetch-site": "cross-site", "sec-fetch-dest": "document" }), "dental"), "skipped_cross_site", "F3: cross-site navigation (a link on another site) -> skipped");
      eq(recordEmailRevealTrapHit(req("192.0.2.12", { "sec-fetch-site": "same-site", "sec-fetch-dest": "document" }), "dental"), "skipped_cross_site", "F4: same-site -> skipped (conservative)");
      for (const dest of ["image", "script", "style", "font", "iframe", "frame", "embed", "object", "worker", "manifest", "audio", "video", "track", "serviceworker", "sharedworker", "some-future-dest"]) {
        eq(recordEmailRevealTrapHit(req("192.0.2.13", { "sec-fetch-site": "same-origin", "sec-fetch-dest": dest }), "dental"), "skipped_subresource", `F5: same-origin Sec-Fetch-Dest ${dest} -> skipped`);
      }
      eq(recordEmailRevealTrapHit(req("192.0.2.14", { "sec-fetch-dest": "image" }), "dental"), "skipped_subresource", "F6: Sec-Fetch-Dest image without Sec-Fetch-Site -> skipped");
      eq([blocked("192.0.2.11"), blocked("192.0.2.12"), blocked("192.0.2.13"), blocked("192.0.2.14")], [false, false, false, false], "F7: no skipped hit left a block");
      eq(recordEmailRevealTrapHit(req("192.0.2.20", { "sec-fetch-site": "same-origin", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" }), "dental"), "blocked", "F8: same-origin navigation (the hidden link followed) -> blocked");
      eq(recordEmailRevealTrapHit(req("192.0.2.21", { "sec-fetch-site": "none", "sec-fetch-dest": "document" }), "dental"), "blocked", "F9: typed URL (none) -> blocked");
      eq(recordEmailRevealTrapHit(req("192.0.2.22", { "sec-fetch-site": "Same-Origin ", "sec-fetch-dest": "EMPTY" }), "dental"), "blocked", "F10: same-origin fetch, any case / spaces -> blocked");
      eq(recordEmailRevealTrapHit(req("192.0.2.23"), "dental"), "blocked", "F11: no Sec-Fetch headers (legacy client, curl) -> blocked as before");
      eq(recordEmailRevealTrapHit(req("192.0.2.24", { "sec-fetch-site": "", "sec-fetch-dest": "" }), "dental"), "blocked", "F12: empty Sec-Fetch headers count as absent -> blocked");
      eq([blocked("192.0.2.20"), blocked("192.0.2.21"), blocked("192.0.2.22"), blocked("192.0.2.23"), blocked("192.0.2.24")], [true, true, true, true, true], "F13: those clients are blocked");
      eq(emailTrapFetchSkip(req("192.0.2.25", { "sec-fetch-site": "cross-site\n{\"x\":1}" })), { skip: "cross_site", site: "other" }, "F14: an odd header value is logged as \"other\"");
      const parsed = lines.map((l) => JSON.parse(l));
      const ignored = parsed.filter((p) => p.evt === "email_reveal_trap_ignored");
      eq(ignored.length, 20, "F15: one email_reveal_trap_ignored line per skipped hit");
      eq(ignored[0], { evt: "email_reveal_trap_ignored", host: "dental", skip: "cross_site", site: "cross-site" }, "F16: ... with host, skip reason and the header token only");
      ok(lines.every((l) => !l.includes("192.0.2.")), "F17: no IP in any log line");
      delete process.env.EMAIL_REVEAL_GUARD_DENTAL;
      eq(recordEmailRevealTrapHit(req("192.0.2.30", { "sec-fetch-site": "cross-site" }), "dental"), "off", "F18: switch off -> off (nothing logged)");
      eq(lines.length, parsed.length, "F19: ... no log line");
    }

    // ── V: verified AI readers are exempt (S-A6b, V63) ───────────────────
    {
      const lines: string[] = [];
      t = 50_000_000;
      const { AI_READER_IP_LISTS } = await import("./email-reveal-ai-readers");
      const listUrl = AI_READER_IP_LISTS["openai-chatgpt-user"].url;
      let fetches = 0;
      const fcrdnsHosts: Record<string, string> = { "66.249.66.1": "crawl-66-249-66-1.googlebot.com" };
      __resetEmailRevealGuardForTesting({
        now: clock,
        log: (l) => lines.push(l),
        aiReaders: {
          resolver: {
            reverse: async (ip: string) => { if (fcrdnsHosts[ip]) return [fcrdnsHosts[ip]!]; throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }); },
            resolve4: async (h: string) => Object.entries(fcrdnsHosts).filter(([, n]) => n === h).map(([ip]) => ip),
            resolve6: async () => [],
          },
          ipListFetcher: async (url: string) => {
            fetches++;
            return new Response(url === listUrl ? JSON.stringify({ prefixes: [{ ipv4Prefix: "198.51.100.128/28" }] }) : "no", { status: url === listUrl ? 200 : 404 }) as any;
          },
        } as any,
      });
      process.env.EMAIL_REVEAL_GUARD_DENTAL = "on";
      const CHATGPT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot";
      const GOOGLE = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
      const req = (ip: string, ua: string) => ({ ip, headers: { "user-agent": ua } }) as any;
      const blocked = (ip: string) => sorted(revealEmailFor(req(ip, "Mozilla/5.0"), "dental", ["a"]))!.length === 0;
      // awaited settle: list not loaded yet -> the settle waits for it, then the hit is exempt
      await settleEmailRevealTrapAiReader(req("198.51.100.130", CHATGPT), "dental");
      eq(fetches, 1, "V1: the settle fetched the operator's list");
      eq(recordEmailRevealTrapHit(req("198.51.100.130", CHATGPT), "dental"), "skipped_ai_reader", "V2: ChatGPT-User from a listed IP -> exempt, also on its first hit");
      eq(blocked("198.51.100.130"), false, "V3: ... no block");
      eq(recordEmailRevealTrapHit(req("198.51.100.200", CHATGPT), "dental"), "blocked", "V4: the same UA from an IP outside the list -> blocked (UA alone never exempts)");
      eq(blocked("198.51.100.200"), true, "V5: ... and that IP is blocked");
      eq(recordEmailRevealTrapHit(req("198.51.100.131", "Mozilla/5.0"), "dental"), "blocked", "V6: a listed IP without an AI-reader UA -> blocked");
      // FCrDNS (Googlebot): the settle awaits the lookup
      await settleEmailRevealTrapAiReader(req("66.249.66.1", GOOGLE), "dental");
      eq(recordEmailRevealTrapHit(req("66.249.66.1", GOOGLE), "dental"), "skipped_ai_reader", "V7: Googlebot with forward-confirmed rDNS -> exempt after the awaited settle");
      await settleEmailRevealTrapAiReader(req("203.0.113.66", GOOGLE), "dental");
      eq(recordEmailRevealTrapHit(req("203.0.113.66", GOOGLE), "dental"), "blocked", "V8: a Googlebot UA whose rDNS fails -> blocked");
      eq(recordEmailRevealTrapHit(req("66.249.66.1", "CCBot/2.0 Googlebot"), "dental"), "blocked", "V9: a CCBot UA is never exempt, even from a verified IP");
      const parsed = lines.map((l) => JSON.parse(l));
      ok(parsed.some((p) => p.evt === "email_reveal_trap_ignored" && p.skip === "ai_reader" && p.operator === "openai"), "V10: the exempt hit is logged (skip ai_reader, operator)");
      ok(lines.every((l) => !l.includes("198.51.100.") && !l.includes("66.249.66.") && !l.includes("203.0.113.")), "V11: no IP in any log line");
      delete process.env.EMAIL_REVEAL_GUARD_DENTAL;
      const before = fetches;
      __resetEmailRevealGuardForTesting({ now: clock, log: (l) => lines.push(l), aiReaders: { ipListFetcher: async () => { fetches++; return new Response("no", { status: 404 }) as any; } } as any });
      await settleEmailRevealTrapAiReader(req("198.51.100.130", CHATGPT), "dental");
      eq(fetches, before, "V12: switch off -> the settle fetches nothing");
    }

    // ── Y: Retry-After for a trap-blocked client (S-A6b) ─────────────────
    {
      t = 60_000_000;
      __resetEmailRevealGuardForTesting({ now: clock, log: () => {} });
      const req = (ip: string) => ({ ip, headers: {} }) as any;
      eq(emailRevealTrapRetryAfterSeconds(req("192.0.2.50"), "dental"), null, "Y1: switch off -> null");
      process.env.EMAIL_REVEAL_GUARD_DENTAL = "on";
      eq(emailRevealTrapRetryAfterSeconds(req("192.0.2.50"), "dental"), null, "Y2: not blocked -> null");
      recordEmailRevealTrapHit(req("192.0.2.50"), "dental");
      eq(emailRevealTrapRetryAfterSeconds(req("192.0.2.50"), "dental"), 86_400, "Y3: just blocked -> 86400 s");
      t += 1500;
      eq(emailRevealTrapRetryAfterSeconds(req("192.0.2.50"), "dental"), 86_399, "Y4: 1.5 s later -> 86399 (rounded up)");
      t += EMAIL_REVEAL_TRAP_BLOCK_MS - 1500 - 1;
      eq(emailRevealTrapRetryAfterSeconds(req("192.0.2.50"), "dental"), 1, "Y5: 1 ms left -> 1 s");
      t += 1;
      eq(emailRevealTrapRetryAfterSeconds(req("192.0.2.50"), "dental"), null, "Y6: expired -> null");
      eq(emailRevealTrapRetryAfterSeconds(req(""), "dental"), null, "Y7: no IP -> null");
      eq(emailRevealTrapRetryAfterSeconds(req("192.0.2.50"), "rfb"), null, "Y8: other host -> null");
      delete process.env.EMAIL_REVEAL_GUARD_DENTAL;
    }

    // ── N: daily counter and admin read ──────────────────────────────────
    {
      const db = new Database(":memory:");
      __initSchemaForTesting(db);
      const DAY = 86_400_000;
      // The route's window ends today, so the clock is built from the real date.
      const midnight = Math.floor(Date.now() / DAY) * DAY;
      const day = (ago: number) => new Date(midnight - ago * DAY).toISOString().slice(0, 10);
      let now = midnight - 1; // the last ms of yesterday
      let dbDown = false;
      const counter = createEmailRevealWithheldStore({
        getDb: () => { if (dbDown) throw new Error("db down"); return db; },
        now: () => now,
        flushEveryMs: null,
      });
      __resetEmailRevealGuardForTesting({ now: clock, log: () => {}, withheld: counter });
      const req = (ip: string | undefined, ua = "Mozilla/5.0") => ({ ip, headers: { "user-agent": ua } }) as any;
      const stored = () => db.prepare("SELECT * FROM email_reveal_withheld_daily ORDER BY day, host, reason").all();
      const row = (d: string, host: string, reason: string, requests: number, emails_withheld: number) => ({ day: d, host, reason, requests, emails_withheld });

      delete process.env.EMAIL_REVEAL_GUARD_DENTAL;
      delete process.env.EMAIL_REVEAL_GUARD_RFB;
      delete process.env.EMAIL_REVEAL_GUARD_EXPERIENCES;
      process.env.EMAIL_REVEAL_PER_IP_PER_HOUR = "1";
      eq(revealEmailFor(req("192.0.2.60", "CCBot/2.0"), "dental", ["secret-a", "secret-b"]), null, "N1: switch off -> null, as before");
      eq(revealEmailFor(req(""), "dental", ["secret-a"]), null, "N2: ... also without an IP");
      eq([counter.writerStats().pending_requests, counter.read(day(1), day(0))], [0, []], "N3: switch off -> nothing counted");

      process.env.EMAIL_REVEAL_GUARD_DENTAL = "on";
      process.env.EMAIL_REVEAL_GUARD_RFB = "on";
      eq(sorted(revealEmailFor(req("192.0.2.61"), "dental", ["secret-a", "secret-b", "secret-c"])), ["secret-a"], "N4: the answer is unchanged by the counting");
      revealEmailFor(req("192.0.2.61"), "dental", ["secret-a"]); // nothing withheld
      eq(stored(), [], "N5: the request path does not write the DB");
      now = midnight; // the next UTC day
      revealEmailFor(req("192.0.2.62", "CCBot/2.0"), "dental", ["secret-a", "secret-b"]);
      revealEmailFor(req(""), "rfb", ["secret-a"]);
      recordEmailRevealTrapHit(req("192.0.2.63"), "rfb");
      revealEmailFor(req("192.0.2.63"), "rfb", ["secret-a", "secret-b"]);
      counter.flush();
      eq(stored(), [
        row(day(1), "dental", "limit", 1, 2),
        row(day(0), "dental", "ccbot", 1, 2),
        row(day(0), "rfb", "no_ip", 1, 1),
        row(day(0), "rfb", "trap_blocked", 1, 2),
      ], "N6: all four reasons, on the event's day (not the write's) and host");

      revealEmailFor(req("192.0.2.64", "CCBot/2.0"), "dental", ["secret-a", "secret-b", "secret-c"]);
      counter.flush();
      counter.flush();
      eq(stored()[1], row(day(0), "dental", "ccbot", 2, 5), "N7: two writes add up, an empty one adds nothing");

      dbDown = true;
      let threw = false;
      let answer: string[] | null = null;
      try { answer = sorted(revealEmailFor(req("192.0.2.65", "CCBot/2.0"), "dental", ["secret-a"])); counter.flush(); } catch { threw = true; }
      const down = counter.writerStats();
      eq([threw, answer, down.errors, down.pending_requests, down.pending_emails_withheld, down.last_error_at],
        [false, [], 1, 1, 1, new Date(now).toISOString()], "N8: DB failure -> no error in the request; shown in the writer status, counts kept");
      dbDown = false;
      db.exec("CREATE TRIGGER fail_rfb BEFORE INSERT ON email_reveal_withheld_daily WHEN NEW.host = 'rfb' BEGIN SELECT RAISE(ABORT, 'no'); END");
      revealEmailFor(req(""), "rfb", ["secret-a"]);
      counter.flush();
      eq([stored()[1], counter.writerStats().errors, counter.writerStats().pending_requests], [row(day(0), "dental", "ccbot", 2, 5), 2, 2], "N9: a failing statement rolls the whole write back");
      db.exec("DROP TRIGGER fail_rfb");
      counter.flush();
      eq([stored()[1], stored()[2], counter.writerStats().pending_requests],
        [row(day(0), "dental", "ccbot", 3, 6), row(day(0), "rfb", "no_ip", 2, 2), 0], "N10: the next write adds the kept counts exactly once");

      const ins = db.prepare("INSERT INTO email_reveal_withheld_daily VALUES (?, 'dental', 'limit', 1, 1)");
      ins.run(day(90));
      ins.run(day(91));
      now = midnight + 3_600_000;
      counter.flush();
      eq((db.prepare("SELECT day FROM email_reveal_withheld_daily WHERE day < ? ORDER BY day").all(day(1)) as any[]).map((r) => r.day), [day(90)], "N11: rows older than 90 days are deleted");

      // admin read, with one count still in memory
      now = midnight;
      revealEmailFor(req("192.0.2.66", "CCBot/2.0"), "dental", ["secret-a"]);
      process.env.ADMIN_KEY = "test-key";
      delete process.env.ANALYTICS_ADMIN_KEY;
      delete process.env.EMAIL_REVEAL_GUARD_RFB;
      const app = express();
      app.use("/admin/email-reveal", adminEmailRevealWithheldRoutes);
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
      try {
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/admin/email-reveal/withheld`;
        const get = async (query = "", key: string | null = "test-key") => {
          const r = await fetch(url + query, { headers: key === null ? {} : { "x-admin-key": key } });
          return { status: r.status, cache: r.headers.get("cache-control"), text: await r.text() };
        };
        eq([(await get("", null)).status, (await get("", "wrong")).status], [403, 403], "N12: no or wrong key -> 403");
        const res = await get();
        const body = JSON.parse(res.text);
        eq([res.status, res.cache, body.days, body.from, body.to], [200, "no-store", 7, day(6), day(0)], "N13: default window of 7 days including today, no-store");
        eq(body.switches, { dental: true, rfb: false, experiences: false }, "N14: switch status per host");
        eq(body.rows, [
          row(day(1), "dental", "limit", 1, 2),
          row(day(0), "dental", "ccbot", 4, 7),
          row(day(0), "rfb", "no_ip", 2, 2),
          row(day(0), "rfb", "trap_blocked", 1, 2),
        ], "N15: stored rows plus the counts not yet written, once");
        eq([body.totals, body.by_host.dental.requests, body.by_host.rfb.by_reason.no_ip, body.by_host.experiences.requests, body.by_reason.limit],
          [{ requests: 8, emails_withheld: 13 }, 5, { requests: 2, emails_withheld: 2 }, 0, { requests: 1, emails_withheld: 2 }], "N16: sums per host and reason");
        eq([body.writer.pending_requests, body.writer.errors], [1, 2], "N17: writer status");
        ok(!res.text.includes("192.0.2.") && !res.text.includes("secret-") && !res.text.includes("@") && !res.text.includes("Mozilla"),
          "N18: no IP, profile id, e-mail or User-Agent in the answer");
        const one = JSON.parse((await get("?days=1")).text);
        eq([one.from, one.totals.requests], [day(0), 7], "N19: days=1 is today only");
        eq((await get("?days=90")).status, 200, "N20: days=90 is accepted");
        for (const q of ["?days=0", "?days=91", "?days=1.5", "?days=abc", "?days=", "?days=-1", "?days=1&days=2"]) {
          eq((await get(q)).status, 400, `N21: ${q} -> 400`);
        }
        dbDown = true;
        const failedRead = await get();
        eq([failedRead.status, JSON.parse(failedRead.text)], [500, { error: "withheld read failed" }], "N22: DB read failure -> 500, generic error");
        delete process.env.ADMIN_KEY;
        eq((await get()).status, 503, "N23: no key configured -> 503");
      } finally {
        server.closeAllConnections?.();
        server.close();
        db.close();
      }
    }
  } catch (err: any) {
    failed++;
    failures.push("email reveal guard: unexpected error: " + String(err?.stack || err?.message || err));
  } finally {
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
    __resetEmailRevealGuardForTesting();
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  console.log("── email reveal guard (dev-request 2026-09-09-epost-eksponering-skjerming-mot-masseinnhosting, slice 1) ──");
  runEmailRevealGuardTests({ log: true }).then((r) => {
    console.log(`\nemail reveal guard: ${r.passed} passed, ${r.failed} failed`);
    if (r.failures.length) console.log(r.failures.join("\n"));
    process.exit(r.failed > 0 ? 1 : 0);
  });
}
