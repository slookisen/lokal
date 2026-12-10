/**
 * fleet-silence.test.ts — dev-request 2026-11-05-ingen-varsel-ved-tom-token-fleet-stillstand
 * (slookisen/A2A), option A: server-side alert to the admin when the
 * Claude-routine fleet (or its controller) has gone silent.
 *
 *   fs1-fs12   computeFleetSilence (pure): ok, fleet_silent > 16 h, fire-markers
 *              and server jobs ignored (the 04.11 scenario), controller_silent,
 *              precedence, no runs at all, unparseable times, env overrides.
 *   fs13-fs30  runFleetSilenceWatch / tickFleetSilenceWatch against an in-memory
 *              DB: one e-mail per episode, none on the second tick, a new
 *              episode alerts again, a failed send is not recorded, missing
 *              admin address, run-envelope as fleet-silence-watch, flag off →
 *              no-op, 30-min throttle, the default ledger reader.
 *
 * Standalone:
 *   node node_modules/tsx/dist/cli.mjs src/services/fleet-silence.test.ts
 */

import Database from "better-sqlite3";
import * as initMod from "../database/init";
import { __resetDbFactoryForTesting } from "../database/db-factory";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

export function runFleetSilenceTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function ok(cond: boolean, label: string): void {
    if (cond) { passed++; if (log) console.log(`  ok ${label}`); }
    else { failed++; failures.push(`✗ ${label}`); if (log) console.log(`  ✗ ${label}`); }
  }
  function eq(actual: unknown, expected: unknown, label: string): void {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    ok(a === e, `${label} (expected ${e}, got ${a})`);
  }

  return (async () => {
    const prevDb = initMod.__peekDbForTesting();
    const prevExperiencesDbPath = process.env.EXPERIENCES_DB_PATH;
    process.env.EXPERIENCES_DB_PATH = ":memory:";
    __resetDbFactoryForTesting();
    const db = new Database(":memory:");
    try {
      initMod.__setDbForTesting(db as any);
      initMod.__initSchemaForTesting(db as any);
      const fsm = require("./fleet-silence") as typeof import("./fleet-silence");

      const T0 = new Date("2026-12-04T10:00:00.000Z");
      const ago = (h: number, from: Date = T0) => new Date(from.getTime() - h * 3600_000).toISOString();
      const run = (agent: string, hAgo: number, id?: string, from: Date = T0) => ({
        run_id: id ?? `run-${agent}-${hAgo}`,
        agent,
        started_at: ago(hAgo + 0.1, from),
        finished_at: ago(hAgo, from),
      });

      // ── pure ────────────────────────────────────────────────────────
      const healthy = [run("platform-verifier", 2), run("orchestrator-v3-controller", 20), run("loop-dispatcher", 0.1)];
      const r1 = fsm.computeFleetSilence(healthy, { nowMs: T0.getTime() });
      eq([r1.status, r1.lastClaudeAgent, r1.silenceH], ["ok", "platform-verifier", 2], "fs1: recent routine run + controller 20 h → ok");
      eq([r1.fleetMaxSilenceH, r1.controllerMaxSilenceH], [16, 30], "fs2: default thresholds 16 h / 30 h");

      const silent = [run("platform-verifier", 17), run("orchestrator-v3-controller", 20)];
      const r2 = fsm.computeFleetSilence(silent, { nowMs: T0.getTime() });
      eq([r2.status, r2.silenceH, r2.lastClaudeRunAt], ["fleet_silent", 17, ago(17)], "fs3: newest routine run 17 h ago → fleet_silent");
      eq(fsm.computeFleetSilence([run("platform-verifier", 15.9), run("orchestrator-v3-controller", 20)], { nowMs: T0.getTime() }).status, "ok", "fs4: 15.9 h (a long night) → ok");

      // 04.11: the loop-dispatcher keeps firing (server job + fire-markers under routine names).
      const outage = [
        run("platform-verifier", 50),
        run("orchestrator-v3-controller", 60),
        run("loop-dispatcher", 1 / 60),
        run("platform-orchestrator", 0.05, "firemarker-2026-12-04T0957-platform-orchestrator"),
        run("experiences-enrichment", 0.2, "firemarker-2026-12-04T0948-experiences-enrichment"),
        run("cs-watchdog", 0.5),
        run("rfb-marketing-platform", 1),
        run("gardssalg-outreach-platform", 1),
        run("daniel-manual-trigger", 2),
      ];
      const r3 = fsm.computeFleetSilence(outage, { nowMs: T0.getTime() });
      eq([r3.status, r3.lastClaudeAgent, r3.silenceH], ["fleet_silent", "platform-verifier", 50], "fs5: server-job rows and fire-markers do not mask a 50-h fleet silence");
      eq(r3.countedRuns, 2, "fs6: only the two real routine runs are counted");

      const ctrl = [run("platform-verifier", 1), run("rfb-supervisor", 3), run("orchestrator-v3-controller", 31)];
      const r4 = fsm.computeFleetSilence(ctrl, { nowMs: T0.getTime() });
      eq([r4.status, r4.silenceH, r4.lastControllerRunAt], ["controller_silent", 31, ago(31)], "fs7: others run, controller 31 h → controller_silent");
      eq(fsm.computeFleetSilence([run("platform-verifier", 1)], { nowMs: T0.getTime() }).status, "controller_silent", "fs8: controller absent from the window → controller_silent");
      eq(fsm.computeFleetSilence([run("platform-verifier", 20), run("orchestrator-v3-controller", 40)], { nowMs: T0.getTime() }).status, "fleet_silent", "fs9: fleet_silent takes precedence over controller_silent");

      const r5 = fsm.computeFleetSilence([run("loop-dispatcher", 0.1)], { nowMs: T0.getTime(), readWindowH: 72 });
      eq([r5.status, r5.lastClaudeRunAt, r5.silenceH], ["fleet_silent", null, 72], "fs10: no routine runs in the window → silent since the window start");

      const r6 = fsm.computeFleetSilence(
        [{ run_id: "x", agent: "platform-verifier", started_at: "garbage", finished_at: null }, { run_id: "y", agent: "rfb-supervisor", started_at: ago(5), finished_at: null }, run("orchestrator-v3-controller", 6)],
        { nowMs: T0.getTime() },
      );
      eq([r6.status, r6.lastClaudeAgent, r6.silenceH], ["ok", "rfb-supervisor", 5], "fs11: unparseable time skipped, started_at fallback used");

      const cfg = fsm.resolveFleetSilenceConfig({ FLEET_SILENCE_AGENTS: " my-routine , other ", FLEET_SILENCE_MAX_HOURS: "4", FLEET_SILENCE_CONTROLLER_MAX_HOURS: "abc" } as any);
      eq([cfg.claudeAgents, cfg.fleetMaxSilenceH, cfg.controllerMaxSilenceH], [["my-routine", "other"], 4, 30], "fs12: env overrides (invalid number → default)");
      const r7 = fsm.computeFleetSilence([run("my-routine", 5), run("orchestrator-v3-controller", 2)], { nowMs: T0.getTime(), ...cfg });
      eq(r7.status, "fleet_silent", "fs12b: overridden allowlist + 4-h threshold → 5 h is fleet_silent");
      ok(fsm.fleetSilenceWatchEnabled({} as any) && fsm.fleetSilenceWatchEnabled({ FLEET_SILENCE_WATCH_ENABLED: "1" } as any) && !fsm.fleetSilenceWatchEnabled({ FLEET_SILENCE_WATCH_ENABLED: "false" } as any) && !fsm.fleetSilenceWatchEnabled({ FLEET_SILENCE_WATCH_ENABLED: "0" } as any), "fs12c: flag default ON, only false/0 disables");

      // ── runner ──────────────────────────────────────────────────────
      const sends: any[] = [];
      let sendOk: boolean | "throw" = true;
      const send = async (o: any) => {
        if (sendOk === "throw") throw new Error("relay down");
        sends.push(o);
        return sendOk ? { success: true } : { success: false, error: "relay down" };
      };
      let ledger: any[] = outage;
      const readRuns = () => ledger;
      const envOn = { ADMIN_NOTIFICATION_EMAIL: "admin@example.no" } as any;
      const rowOf = (id: string) => db.prepare("SELECT * FROM runs WHERE run_id = ?").get(id) as any;

      const a1 = await fsm.runFleetSilenceWatch({ now: T0, send, readRuns, env: envOn });
      eq([a1.result?.status, a1.alert_sent, sends.length], ["fleet_silent", true, 1], "fs13: fleet silent → exactly one e-mail");
      ok(sends[0]?.to === "admin@example.no" && sends[0]?.omitAgentHeader === true, "fs14: to ADMIN_NOTIFICATION_EMAIL, no agent header");
      ok(/^Flåtevakt: ingen Claude-rutine har kjørt på 50 t$/.test(sends[0]?.subject ?? ""), `fs15: Norwegian subject (${sends[0]?.subject})`);
      ok(/platform-verifier/.test(sends[0]?.textContent) && /claude\.ai\/code\/routines/.test(sends[0]?.textContent) && /16 t/.test(sends[0]?.textContent) && /30 t/.test(sends[0]?.textContent), "fs16: body names last agent, thresholds and the routines hint");
      eq(a1.alert_key, `fleet-silence:fleet:${ago(50)}`, "fs17: alert key per silence episode");
      const env1 = rowOf(a1.run_id);
      ok(!!env1 && env1.agent === "fleet-silence-watch" && env1.trigger_source === "cron" && env1.status === "completed" && /status=fleet_silent/.test(env1.notes) && /silenceH=50/.test(env1.notes), "fs18: run-envelope fleet-silence-watch/cron with status and silenceH in notes");

      const a2 = await fsm.runFleetSilenceWatch({ now: new Date(T0.getTime() + 30 * 60_000), send, readRuns, env: envOn });
      eq([a2.alert_sent, sends.length], [null, 1], "fs19: second tick in the same episode → no e-mail");
      ok(!!rowOf(a2.run_id), "fs20: …but its own run-envelope is still recorded");
      const a3 = await fsm.runFleetSilenceWatch({ now: new Date(T0.getTime() + 24 * 3600_000 + 60_000), send, readRuns, env: envOn });
      eq([a3.alert_sent, sends.length], [true, 2], "fs21: same episode after 24 h → re-alerted once");

      // A routine run resumes, then the fleet goes silent again → new episode.
      const T1 = new Date(T0.getTime() + 2 * 24 * 3600_000);
      ledger = [run("rfb-supervisor", 17, undefined, T1), run("orchestrator-v3-controller", 20, undefined, T1)];
      const a4 = await fsm.runFleetSilenceWatch({ now: T1, send, readRuns, env: envOn });
      eq([a4.result?.status, a4.alert_sent, sends.length], ["fleet_silent", true, 3], "fs22: new episode after a resumed run → alerts again");

      // Send failure → not recorded, retried next tick.
      ledger = [run("rfb-supervisor", 1, undefined, T1)];
      sendOk = false;
      const a5 = await fsm.runFleetSilenceWatch({ now: new Date(T1.getTime() + 60_000), send, readRuns, env: envOn });
      eq([a5.result?.status, a5.alert_sent], ["controller_silent", false], "fs23: controller_silent, relay refuses → alert_sent false");
      eq(rowOf(a5.run_id)?.status, "partial", "fs24: …envelope partial");
      sendOk = "throw";
      const a5b = await fsm.runFleetSilenceWatch({ now: new Date(T1.getTime() + 61_000), send, readRuns, env: envOn });
      eq(a5b.alert_sent, false, "fs25: a throwing relay is caught");
      sendOk = true;
      const before = sends.length;
      const a6 = await fsm.runFleetSilenceWatch({ now: new Date(T1.getTime() + 62_000), send, readRuns, env: envOn });
      eq([a6.alert_sent, sends.length - before], [true, 1], "fs26: failed sends were not recorded → next tick alerts");
      ok(/^Flåtevakt: controlleren har ikke kjørt på 72 t$/.test(sends[sends.length - 1]?.subject ?? ""), `fs27: controller subject (${sends[sends.length - 1]?.subject})`);

      // Missing admin address → logged, not recorded.
      ledger = [run("rfb-supervisor", 40, undefined, T1)];
      const a7 = await fsm.runFleetSilenceWatch({ now: new Date(T1.getTime() + 120_000), send, readRuns, env: {} as any, adminEmail: null });
      eq([a7.alert_sent, rowOf(a7.run_id)?.status], [false, "partial"], "fs28: no ADMIN_NOTIFICATION_EMAIL → not sent, envelope partial");
      ok(!!db.prepare("SELECT 1 FROM cs_alert_log WHERE alert_key = ?").get(a7.alert_key) === false, "fs28b: …and the key is not recorded");

      // A throwing reader never escapes.
      const a8 = await fsm.runFleetSilenceWatch({ now: new Date(T1.getTime() + 180_000), send, readRuns: () => { throw new Error("db gone"); }, env: envOn });
      eq([a8.result, rowOf(a8.run_id)?.status], [null, "failed"], "fs29: reader throws → no throw out, envelope failed");

      // ── tick: flag, throttle, default reader ───────────────────────
      const n0 = sends.length;
      const t0 = await fsm.tickFleetSilenceWatch(null, { send, readRuns, env: { FLEET_SILENCE_WATCH_ENABLED: "false", ADMIN_NOTIFICATION_EMAIL: "admin@example.no" } as any });
      eq([t0.ran, sends.length - n0], [false, 0], "fs30: flag off → no-op");

      // Default reader against the real runs table (listRecentRuns-style real clock).
      db.prepare("DELETE FROM runs").run();
      db.prepare("DELETE FROM cs_alert_log").run();
      const now = new Date();
      const ins = db.prepare(
        `INSERT INTO runs (run_id, vertical, agent, trigger_source, started_at, finished_at, status, claims, evidence)
         VALUES (?, 'rfb', ?, 'cron', ?, ?, 'completed', '[]', '[]')`,
      );
      ins.run("run-pv-old", "platform-verifier", ago(20.1, now), ago(20, now));
      ins.run("run-ctrl-old", "orchestrator-v3-controller", ago(21.1, now), ago(21, now));
      ins.run("run-ld-now", "loop-dispatcher", ago(0.02, now), ago(0.01, now));
      ins.run("firemarker-x-platform-orchestrator", "platform-orchestrator", ago(0.02, now), ago(0.01, now));
      ins.run("run-pv-ancient", "platform-verifier", ago(100, now), ago(100, now));
      const read = fsm.readFleetRuns(fsm.DEFAULT_CLAUDE_ROUTINE_AGENTS, 72, now.getTime());
      eq(read.map((r) => r.run_id).sort(), ["run-ctrl-old", "run-pv-old"], "fs31: default reader returns real routine rows in the window only");
      const t1 = await fsm.tickFleetSilenceWatch(null, { now, send, env: envOn });
      eq([t1.ran, t1.run?.result?.status, t1.run?.alert_sent], [true, "fleet_silent", true], "fs32: tick with the default reader → fleet_silent and alerted");
      const t2 = await fsm.tickFleetSilenceWatch(null, { now: new Date(now.getTime() + 10 * 60_000), send, env: envOn });
      eq(t2.ran, false, "fs33: next 10-min tick is throttled (persisted stamp, survives a restart)");
      const t3 = await fsm.tickFleetSilenceWatch(t1.lastRunAt, { now: new Date(now.getTime() + 30 * 60_000), send, env: envOn });
      eq([t3.ran, t3.run?.alert_sent], [true, null], "fs34: 30 min later it evaluates again, same episode → no second e-mail");
    } catch (err: any) {
      failed++;
      failures.push("unexpected error: " + String(err?.stack || err));
    } finally {
      try { db.close(); } catch { /* already closed */ }
      initMod.__setDbForTesting(prevDb as any);
      if (prevExperiencesDbPath === undefined) delete process.env.EXPERIENCES_DB_PATH;
      else process.env.EXPERIENCES_DB_PATH = prevExperiencesDbPath;
      __resetDbFactoryForTesting();
    }
    if (log) console.log(`\n${passed} passed, ${failed} failed`);
    return { passed, failed, failures };
  })();
}

if (require.main === module) {
  runFleetSilenceTests({ log: true }).then((s) => {
    for (const f of s.failures) console.log(f);
    process.exit(s.failed > 0 ? 1 : 0);
  });
}
