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
 *   fl1-fl23   late routines (dev-request 2026-12-31-varsel-uteblitte-rutiner-paa-dagtid):
 *              the ledger of 22.–31.12 replayed, the stop on 31.12 and the days before it.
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

/*
 * Every run of the Claude routines from 2026-12-22T00:00Z to 2026-12-31T19:00Z, read from
 * /admin/runs (fire-markers left out). `c615+2` = started by cron 615 minutes after
 * 2026-12-22T00:00Z and finished 2 minutes later; s = signal, m = manual.
 */
const LEDGER_FROM = Date.parse("2026-12-22T00:00:00.000Z");
const LEDGER: Record<string, string> = {
  "daniel-daily-brief": "c615+2 c2055+3 c3495+3 c4935+3 c6375+3 c7815+3 c9255+3 c10695+3 c12135+3",
  "dental-agent-enrichment": "c393+0 c1832+6 c3273+7 c4713+8 c6153+10 c7593+8 c9033+3 c10472+3 c11913+6 c13353+7",
  "experiences-enrichment": "c249+0 c375+2 c391+0 c1687+0 c1815+12 c1837+0 c3130+0 c3255+32 c3303+0 c4567+0 c4695+27 c4741+0 c6008+0 c6135+6 c6161+0 c7448+0 c7575+9 c7600+0 c8889+0 c9015+10 c9041+0 c10329+0 c10455+9 c10474+0 c11768+0 c11895+6 c11919+0 c13208+0 c13335+14 c13357+0",
  "lokal-agent-discovery": "c366+15 c3246+10 c7566+18 c10446+11 c13326+18",
  "lokal-agent-enrichment": "c370+5 c1810+19 c3251+13 c4691+16 c6131+21 c7571+16 c9011+16 c10451+14 c11891+15 c13330+15",
  "marketing-comms-agent": "c490+9 c1930+8 c3370+12 c4810+12 c6280+3 c7720+1 c9160+2 c10600+2 c12040+1",
  "opplevagent-outreach-agent": "c512+2 c1952+1 c3392+1 c4832+1 c9152+1 c10592+2 c12032+1 c13472+2",
  "orchestrator-v3-controller": "c514+6 c1954+6 c3394+4 c4834+5 c6274+4 c7714+8 c9153+7 c10593+6 c12033+7",
  "platform-orchestrator": "s408+5 c526+21 s554+12 s574+7 s992+5 s1028+74 s1108+149 s1207+51 s1267+53 s1350+2 s1398+2 s1435+2 s1530+180 s1722+45 s1772+2 s1782+25 s1812+2 s1822+1 c1966+51 s2022+13 s2047+79 s2135+50 s2192+42 s2242+33 s2302+4 s2410+3 s3000+42 s3047+10 s3067+8 s3087+1 c3405+19 s3436+51 s3496+4 s3538+23 s3571+53 s3631+9 s3645+1 s3655+48 s3715+22 s3745+1 s3755+70 s3950+9 s4548+26 s4585+2 s4594+2 s4626+2 s4655+3 s4686+3 s4715+3 s4746+1 s4776+2 c4845+6 s4885+1 s4914+4 s4943+3 s5068+32 s5111+55 s5171+39 s5262+48 s5324+18 s5354+2 s5407+6 s5424+5 s5434+13 s5456+1 s5545+30 s5606+27 s5698+13 s5756+3 s5797+8 s5834+7 s5876+8 s5914+35 s5954+13 s5974+6 s5984+3 s5994+2 c6285+7 s6320+2 s6406+31 s6446+2 s6454+2 s6483+5 s6519+57 s6603+23 s6636+17 s6659+16 s6681+20 s6712+42 s6759+28 s6819+5 s6859+4 s6922+3 s6959+2 s6993+2 s7023+5 s7061+17 s7088+11 s7105+3 s7135+5 s7167+8 s7223+11 s7260+4 s7294+2 s7322+1 s7352+5 s7390+2 s7421+2 s7458+2 s7547+2 s7723+32 c7725+0 s7763+4 s7773+2 s7892+2 s7924+3 s8494+33 c9165+7 s9177+2 s9187+48 s9267+2 s9388+2 s9452+20 s9600+22 s9631+2 s9641+2 s9671+27 s9711+57 s9779+78 s9869+2 s9879+44 s9929+2 s9939+1 s9994+32 s10029+79 s10119+35 s10159+9 s10179+32 s10219+2 s10229+1 s10332+2 c10606+11 s10629+1 s10639+1 s10944+16 s11150+19 s11173+2 s11183+1 s11919+9 s11933+1 s11943+2 c12046+8 s12063+1 s12073+1 s12703+7 s12863+19 s12889+63 s12959+8 s13957+12 s13978+10 s13992+9 s14012+17 s14032+7 s14052+18 s14082+18",
  "platform-verifier": "c367+6 c727+2 c1087+2 c1808+2 c2168+2 c2528+2 c3248+2 c3608+1 c3968+1 c4687+2 c5048+1 c5407+2 c6128+2 c6488+1 c6848+2 c7567+2 c7928+2 c8288+2 c9008+8 c9368+2 c9728+2 c10448+2 c10808+1 c11168+2 c11888+2 c12248+1 c12608+2 c13328+2 c14048+2",
  "rfb-ai-visibility-growth": "c361+7 c1801+5 c3241+4 c4681+5 c6121+5 c7561+5 c9001+5 c10441+4 c11881+4 c13321+4",
  "rfb-customer-service": "c365+2 c665+2 c906+1 c1806+2 c2106+2 c2346+2 c3246+2 c3546+1 c3785+1 c4686+2 c4986+2 c5226+8 c6126+3 c6426+3 c6666+2 c7566+2 c7865+2 c8105+2 c9006+2 c9306+7 c9545+5 c10445+5 c10746+2 c10985+2 c11886+2 c12186+2 c12426+1 c13325+2 c13866+8",
  "rfb-profile-translation": "c255+2 c1695+5 c3135+3 c4575+4 c6015+5 c7455+3 c8895+4 c10335+3 c11775+4 c13215+4",
  "rfb-supervisor": "c505+2 c1945+3 c3385+3 c4826+4 c6265+3 c7705+2 c9145+2 c10586+3 c12025+2 c13466+2",
};

function ledgerRows() {
  const at = (min: number) => new Date(LEDGER_FROM + min * 60_000).toISOString();
  const source: Record<string, string> = { c: "cron", s: "signal", m: "manual" };
  return Object.entries(LEDGER).flatMap(([agent, runs]) =>
    runs.split(" ").map((r) => {
      const [, src, start, dur] = /^([csm])(\d+)\+(\d+)$/.exec(r)!;
      return { run_id: `run-${agent}-${start}`, agent, trigger_source: source[src], started_at: at(+start), finished_at: at(+start + +dur) };
    }),
  );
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

      // ── late routines ───────────────────────────────────────────────
      db.prepare("DELETE FROM runs").run();
      db.prepare("DELETE FROM cs_alert_log").run();
      const rows = ledgerRows();
      // A row reaches the ledger when its run is finished.
      const seenAt = (nowMs: number, from = rows) => from.filter((r) => Date.parse(r.finished_at) <= nowMs);
      const lateAt = (iso: string, from = rows) => fsm.computeLateRoutines(seenAt(Date.parse(iso), from), { nowMs: Date.parse(iso) });
      const namesAt = (iso: string, from = rows) => lateAt(iso, from).map((l) => l.agent);
      const three = ["orchestrator-v3-controller", "marketing-comms-agent", "platform-orchestrator"];

      eq(namesAt("2026-12-31T10:40:00Z"), three.slice(0, 1), "fl1: 31.12 10:40Z → only the controller is more than 2 h late");
      eq(lateAt("2026-12-31T10:50:00Z"), [
        { agent: three[0], expectedAt: "2026-12-31T08:33:00.000Z", lastRunAt: "2026-12-30T08:33:00.000Z" },
        { agent: three[1], expectedAt: "2026-12-31T08:40:00.000Z", lastRunAt: "2026-12-30T08:40:00.000Z" },
        { agent: three[2], expectedAt: "2026-12-31T08:46:00.000Z", lastRunAt: lateAt("2026-12-31T10:50:00Z")[2]?.lastRunAt },
      ], "fl2: 31.12 10:50Z → three routines, with planned and last start");
      ok(!namesAt("2026-12-31T18:30:00Z").includes("rfb-customer-service") && namesAt("2026-12-31T14:00:00Z").includes("rfb-customer-service"), "fl3: a routine that runs again (15:06Z) is not late any more, though its 11:06Z run never came");

      // Every half hour of two ordinary days, 30.12 and 31.12 up to the stop.
      const most: number[] = [];
      for (let t = Date.parse("2026-12-30T00:00:00Z"); t <= Date.parse("2026-12-31T10:30:00Z"); t += 30 * 60_000) most.push(namesAt(new Date(t).toISOString()).length);
      ok(most.length === 70 && Math.max(...most) === 0, `fl4: no routine is late at any tick from 30.12 00:00Z to 31.12 10:30Z (most: ${Math.max(...most)})`);

      const without = (agent: string, fromIso: string) => rows.filter((r) => r.agent !== agent || r.started_at < fromIso);
      eq(namesAt("2026-12-31T10:50:00Z", without("marketing-comms-agent", "2026-12-29T00:00:00Z")), [three[0], three[2]], "fl5: paused two days before → does not count");
      eq(namesAt("2026-12-31T10:50:00Z", without("marketing-comms-agent", "2026-12-30T00:00:00Z")), three, "fl6: …one missed day before is not a pause yet (a stop two days running is seen)");
      eq(fsm.computeLateRoutines(seenAt(Date.parse("2026-12-31T10:50:00Z")), { nowMs: Date.parse("2026-12-31T10:50:00Z"), claudeAgents: three.slice(0, 2) }).length, 2, "fl7: a routine left out of FLEET_SILENCE_AGENTS never counts");
      eq(namesAt("2026-12-26T12:00:00Z").length + namesAt("2026-12-25T12:00:00Z").length, 0, "fl8: with fewer than six days of history nothing is judged");
      // opplevagent-outreach-agent runs on weekdays only: never late, not even on Saturday 26.12 or Sunday 27.12.
      ok(!["2026-12-26T12:00:00Z", "2026-12-27T12:00:00Z", "2026-12-30T12:00:00Z"].some((t) => namesAt(t).includes("opplevagent-outreach-agent")), "fl9: a weekday routine is not late at the weekend");
      const byHand = [...rows, { run_id: "run-hand", agent: three[1], trigger_source: "manual", started_at: "2026-12-31T09:30:00.000Z", finished_at: "2026-12-31T09:40:00.000Z" }];
      eq(namesAt("2026-12-31T10:50:00Z", byHand), [three[0], three[2]], "fl10: a run started by hand clears the routine");
      const marker = [...rows, { run_id: "firemarker-x", agent: three[2], trigger_source: "signal", started_at: "2026-12-31T09:30:00.000Z", finished_at: "2026-12-31T09:30:00.000Z" }];
      eq(namesAt("2026-12-31T10:50:00Z", marker), three, "fl11: …a fire-marker does not");
      eq(fsm.computeLateRoutines([{ run_id: "x", agent: three[0], trigger_source: "cron", started_at: "garbage" }], { nowMs: T0.getTime() }), [], "fl12: an unreadable time is skipped");

      // The whole of 31.12 through the runner, a tick every 30 min, with the default readers.
      const put = db.prepare(
        `INSERT INTO runs (run_id, vertical, agent, trigger_source, started_at, finished_at, status, claims, evidence)
         VALUES (?, 'rfb', ?, ?, ?, ?, 'completed', '[]', '[]')`,
      );
      const mails: { at: string; subject: string; textContent: string }[] = [];
      let waiting = rows;
      for (let t = Date.parse("2026-12-30T00:00:00Z"); t <= Date.parse("2026-12-31T14:30:00Z"); t += 30 * 60_000) {
        for (const r of seenAt(t, waiting)) put.run(r.run_id, r.agent, r.trigger_source, r.started_at, r.finished_at);
        waiting = waiting.filter((r) => Date.parse(r.finished_at) > t);
        await fsm.runFleetSilenceWatch({ now: new Date(t), env: envOn, send: async (o: any) => { mails.push({ at: new Date(t).toISOString(), ...o }); return { success: true }; } });
      }
      eq(mails.map((m) => [m.at, m.subject]), [["2026-12-31T11:00:00.000Z", "Flåtevakt: 3 planlagte rutiner har ikke kjørt"]], "fl13: 30.12 and 31.12 replayed → one e-mail, 31.12 11:00Z");
      ok(three.every((a) => mails[0]?.textContent.includes(`- ${a}: skulle startet 31.12.2026`)) && /marketing-comms-agent: skulle startet 31\.12\.2026, 09:40 \(Oslo\), kjørte sist 30\.12\.2026, 09:40/.test(mails[0]?.textContent ?? ""), `fl14: the e-mail names the routines, when they should have started and when they last ran (${mails[0]?.textContent})`);
      const env11 = rowOf("run-2026-12-31T110000-fleet-silence-watch");
      ok(/late=orchestrator-v3-controller,marketing-comms-agent,platform-orchestrator late_alert_sent=true/.test(env11?.notes ?? "") && env11?.status === "completed", `fl15: …and so does the run-envelope (${env11?.notes})`);
      ok(/ late=- late_alert_sent=null/.test(rowOf("run-2026-12-30T120000-fleet-silence-watch")?.notes ?? ""), "fl16: an ordinary tick says that none is late");

      db.prepare("DELETE FROM cs_alert_log").run();
      const at11 = { now: new Date("2026-12-31T11:01:00Z"), env: envOn, readPlanned: () => seenAt(Date.parse("2026-12-31T11:01:00Z")) };
      const l1 = await fsm.runFleetSilenceWatch({ ...at11, send: async () => ({ success: false }) });
      eq([l1.late_alert_sent, rowOf(l1.run_id)?.status, db.prepare("SELECT COUNT(*) c FROM cs_alert_log").get()], [false, "partial", { c: 0 }], "fl17: the relay refuses → partial, not recorded, so the next tick tries again");
      const n1 = sends.length;
      const l2 = await fsm.runFleetSilenceWatch({ ...at11, now: new Date("2026-12-31T11:02:00Z"), send, readRuns: () => [] });
      eq([l2.result?.status, l2.late.length, l2.late_alert_sent, sends.length - n1], ["fleet_silent", 3, null, 1], "fl18: the whole fleet silent → only the alert that says so");
      db.prepare("DELETE FROM cs_alert_log").run();
      const l3 = await fsm.runFleetSilenceWatch({ ...at11, now: new Date("2026-12-31T11:03:00Z"), send, readRuns: () => [], readPlanned: () => { throw new Error("db gone"); } });
      eq([l3.alert_sent, l3.late_alert_sent, rowOf(l3.run_id)?.status], [true, null, "partial"], "fl19: a fault in the late check leaves the silence alert alone, and shows in the envelope");

      const at1050 = Date.parse("2026-12-31T10:50:00Z");
      const n2 = sends.length;
      const l4 = await fsm.runFleetSilenceWatch({ now: new Date(at1050), send, env: envOn, readPlanned: () => seenAt(at1050, byHand) });
      eq([l4.late.length, l4.late_alert_sent, sends.length - n2], [2, null, 0], "fl20: two late routines → no e-mail");

      // Four daily routines, planned 09:00Z until day 10, then at `hour`.
      const moved = (hour: number) => ["platform-verifier", "rfb-supervisor", "dental-agent-enrichment", "daniel-daily-brief"].flatMap((agent) =>
        Array.from({ length: 12 }, (_, d) => ({ run_id: `run-${agent}-${d}`, agent, trigger_source: "cron", started_at: new Date(Date.UTC(2026, 10, 1 + d, d < 10 ? 9 : hour)).toISOString() })));
      const mostLate = (hour: number) => Math.max(...Array.from({ length: 96 }, (_, i) => Date.UTC(2026, 10, 11, 0, 30 * i)).map((t) =>
        fsm.computeLateRoutines(moved(hour).filter((r) => Date.parse(r.started_at) <= t), { nowMs: t }).length));
      eq([mostLate(8), mostLate(6), mostLate(10)], [0, 0, 0], "fl21: four routines moved 1 h or 3 h earlier, or 1 h later → none is late, that day or the next");
      eq(mostLate(15), 4, "fl22: …moved 6 h later they are late until they start, as the plan is not known yet");
      const gone = moved(9).filter((r) => r.started_at < "2026-11-11");
      eq(["2026-11-11T11:30:00Z", "2026-11-12T11:30:00Z", "2026-11-13T11:30:00Z"].map((t) => fsm.computeLateRoutines(gone, { nowMs: Date.parse(t) }).length), [4, 4, 0], "fl23: four routines that stop or are paused → late for two days, then not");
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
