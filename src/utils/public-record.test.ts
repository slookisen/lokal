/**
 * What the open pages and streams show of a search or a conversation: no
 * position, no browser string, no e-mail address or phone number the asker
 * wrote (src/utils/public-record.ts). Run by tests/test.ts, and alone:
 * `npx tsx src/utils/public-record.test.ts`.
 *
 *   p1  the functions alone
 *   p2  what is stored: no position in the log, whoever writes
 *   p3  what is shown of rows stored before: every open reader
 *   p4  the one-time clean-up of what was stored before (services/stored-positions.ts)
 *   p5  an A2A search near a position, all the way
 */
import http from "http";
import Database from "better-sqlite3";

type Summary = { passed: number; failed: number; failures: string[] };

const LAT = 59.91234, LNG = 10.75678;
const BROWSER = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Secret/1.0";
const MAIL = "kari@example.org", PHONE = "91234567";
/** Nothing of the asker: the position to any precision that means a place, the browser, the e-mail address, the phone number. */
// Not a clock: 15:59:10.756 is a time, "lng":10.75 is a position.
const POSITION = /(?<!\d\d:\d\d:)(?:59\.9|10\.75)/;
const LEAK = /(?<!\d\d:\d\d:)(?:59\.9|10\.75)|Mozilla|Secret\/|kari@example\.org|91234567(?!-)|77\.123456|near-gard/;

export async function runPublicRecordTests(): Promise<Summary> {
  const failures: string[] = [];
  let passed = 0;
  const ok = (cond: boolean, name: string, got?: unknown) => {
    if (cond) { passed++; return; }
    failures.push(got === undefined ? name : `${name}\n      got: ${JSON.stringify(got)?.slice(0, 700)}`);
  };
  const same = (got: unknown, want: unknown, name: string) => ok(JSON.stringify(got) === JSON.stringify(want), name, got);

  const { __setDbForTesting, __initSchemaForTesting, __peekDbForTesting } = require("../database/init") as typeof import("../database/init");
  const { interactionLogger } = require("../services/interaction-logger") as typeof import("../services/interaction-logger");
  const { conversationService } = require("../services/conversation-service") as typeof import("../services/conversation-service");
  const record = require("./public-record") as typeof import("./public-record");
  let server: http.Server | null = null;
  const before = __peekDbForTesting();
  const live: string[] = [];
  const hear = (event: unknown) => { live.push(JSON.stringify(event)); };
  try {
    // ── p1 ──
    const parsed = { categories: ["honey"], location: { lat: LAT, lng: LNG }, maxDistanceKm: 30 };
    same(record.withoutPosition(parsed), { categories: ["honey"], maxDistanceKm: 30 }, "p1a: the position goes, and the object it stood in; the rest stays");
    same(record.withoutPosition({ location: { lat: LAT, lng: LNG, city: "Voss" }, list: [{ latitude: "59.91234" }, 1] }), { location: { city: "Voss" }, list: [{}, 1] }, "p1b: at every depth, also as text; the place's name stays");
    const plain = { name: "Test Gård", position: "daglig leder", nested: { a: [1, "b"] } };
    ok(record.withoutPosition(plain) === plain, "p1c: nothing to take out: the same object, and a job title is no place on the map");
    same(record.withoutPositionText(JSON.stringify(parsed)), JSON.stringify({ categories: ["honey"], maxDistanceKm: 30 }), "p1d: a structured query's text");
    ok(!LEAK.test(record.withoutPositionText(JSON.stringify(parsed).slice(0, 60))), "p1e: a text that was cut", record.withoutPositionText(JSON.stringify(parsed).slice(0, 60)));
    same([record.withoutPositionText("ost i Voss"), record.withoutPositionText(undefined), record.withoutPositionText(null)], ["ost i Voss", undefined, null], "p1f: any other text as it is");
    const seller = { senderRole: "seller", content: `Ring ${PHONE}`, metadata: { ua: "x" } };
    ok(record.publicMessage(seller) === seller, "p1g: a seller's message is the producer's own");

    same(record.withoutPosition({ near: "59.91234,10.75678", user_lat: LAT, latlng: [LAT, LNG], location: [LAT, LNG], bbox: [[59, 10], [60, 11]], area: { coordinates: [[[LNG, LAT], [LNG, LAT]]] }, my_location: [LAT, LNG], bounds: { north: 60, east: 11 }, center: { x: 1, y: 2 }, radius: 30 }), { radius: 30 }, "p1h: the other ways to write one");
    const words = { near: ["Voss", "Bergen"], center: { name: "sentrum" }, position: "3 dager i uka", location: { city: "Voss" } };
    ok(record.withoutPosition(words) === words, "p1i: words under such a key are kept");
    same(["honning nær 59.91234, 10.75678 i dag", "lat 59,91234 lng 10,75678", "59.91234 N, 10.75678 E"].map(record.publicText), ["honning nær [skjult posisjon] i dag", "lat [skjult posisjon]", "[skjult posisjon] E"], "p1j: typed in a sentence: hidden");
    const prices = ["49.90, 59.90 eller 12.500, 15.000 kr", "0.750, 0.500 l", "12.2026, 01.2027", "org.nr. 938.635.676, 912.345.678", "60 kg, 11 kasser"];
    same(prices.map(record.publicText), prices, "p1k: prices, volumes, dates and organisation numbers are not");
    same(record.withoutPosition({ message: { text: JSON.stringify(parsed) } }), { message: { text: JSON.stringify({ categories: ["honey"], maxDistanceKm: 30 }) } }, "p1l: a structured query sent as text");
    const ids = ["near-gard", "pr-gard"];
    same(record.withoutAskersPlace({ query: "ost", metadata: { parsed }, matchedAgentIds: ids, resultCount: 2 }), { query: "ost", metadata: { parsed: { categories: ["honey"], maxDistanceKm: 30 } }, matchedAgentIds: [], resultCount: 2 }, "p1m: near a position: how many matched, not which, for they come nearest first");
    same(record.withoutAskersPlace({ query: "ost", metadata: { parsed: {} }, matchedAgentIds: ids }).matchedAgentIds, ids, "p1n: any other search keeps them");
    // The asker decides the length (1 MB in A2A): the work must grow with it, not with its square. Squared, each of these takes minutes.
    const MB = 1_000_000;
    for (const [name, text] of [["dots", "a.".repeat(MB / 2)], ["a number and spaces", `1${" ".repeat(MB)}x`], ["a latitude and spaces", `59.912${" ".repeat(MB)}`], ["digits", "9".repeat(MB)], ["latitudes", "59.912 ".repeat(MB / 7)], ["an address without an end", `a@${"a.".repeat(MB / 2)}1`], ["addresses", "a@a.".repeat(MB / 4)], ["broken JSON", `{"lat" ${" ".repeat(MB)}`], ["broken JSON, many keys", `{${"\"lat\"  ".repeat(MB / 7)}`]] as const) {
      const from = Date.now();
      record.publicText(text);
      record.withoutPosition({ near: text, message: { text } });
      ok(Date.now() - from < 4000, `p1o: 1 MB of ${name} is read at once`, Date.now() - from);
    }
    {
      let nested: unknown = [...new Array(MB / 2).fill(1), "x"];
      for (let i = 0; i < 2000; i++) nested = { near: nested };
      const from = Date.now();
      record.withoutPosition(nested);
      ok(Date.now() - from < 2000, "p1p: 1 MB under 2000 position keys, one inside the other, is read at once", Date.now() - from);
    }

    // ── p2 ──
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    __setDbForTesting(db as any);
    __initSchemaForTesting(db as any);
    db.prepare("INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, is_active) VALUES ('pr-gard', 'Test Gård', 'Honning', 'x', 'x@example.org', 'https://a.example', 'producer', 'pr-key', 'Voss', 1)").run();
    interactionLogger.on("interaction", hear);
    interactionLogger.log("search", { query: `ost ${MAIL}`, metadata: { parsed, geoSource: "browser" }, matchedAgentIds: ids, resultCount: 2 });
    interactionLogger.log("discover", { query: JSON.stringify(parsed), metadata: { query: parsed }, matchedAgentIds: ids, resultCount: 2 });
    const rows = db.prepare("SELECT query, metadata, matched_agent_ids AS ids, result_count AS n FROM interactions ORDER BY rowid DESC LIMIT 2").all() as Array<{ query: string; metadata: string; ids: string; n: number }>;
    ok(rows.every((r) => r.ids === "[]" && r.n === 2), "p2d: how many producers matched near it, not which", rows);
    ok(rows.length === 2 && rows.every((r) => !POSITION.test(r.query + r.metadata)) && rows.some((r) => r.metadata.includes('"geoSource":"browser"')), "p2a: the log keeps that a position was given, never the position", rows);
    ok(live.length === 2 && !live.some((line) => LEAK.test(line)), "p2b: nor does the live event", live);
    const started = conversationService.startConversation({ sellerAgentId: "pr-gard", queryText: JSON.stringify(parsed), source: "a2a", autoRespond: false });
    const kept = JSON.stringify([db.prepare("SELECT * FROM conversations WHERE id = ?").get(started.id), db.prepare("SELECT * FROM messages WHERE conversation_id = ?").all(started.id)]);
    ok(kept.includes("honey") && !POSITION.test(kept), "p2c: a conversation started by a structured query keeps the query without the position", kept);

    // ── p3 ──
    const structured = JSON.stringify(parsed);
    const task = "11111111-2222-4333-8444-555555555555", conv = "66666666-2222-4333-8444-555555555555", conv2 = "77777777-2222-4333-8444-555555555555";
    const now = new Date().toISOString();
    db.prepare("INSERT INTO tasks (id, method, result, params, status, created_at, updated_at) VALUES (?, 'message/send', ?, ?, 'completed', ?, ?)")
      .run(task, JSON.stringify({ type: "discovery", count: 1, agents: [{ agent: { id: "near-gard", location: { distanceKm: 77.123456 } }, matchReasons: ["77.123456 km unna"] }] }), JSON.stringify({ message: { parts: [{ kind: "text", text: `ost, svar til ${MAIL}` }, { kind: "data", data: parsed }] } }), now, now);
    const addConv = db.prepare("INSERT INTO conversations (id, seller_agent_id, status, query_text, task_id, source, created_at, updated_at) VALUES (?, ?, 'open', ?, ?, 'web', ?, ?)");
    const addMsg = db.prepare("INSERT INTO messages (id, conversation_id, sender_role, content, message_type, metadata, created_at) VALUES (?, ?, 'system', ?, 'info', ?, ?)");
    for (const [id, asked] of [[conv, structured], [conv2, `ost, ring ${PHONE} eller ${MAIL}`]] as const) {
      addConv.run(id, "pr-gard", asked, task, now, now);
      addMsg.run(`m-${id}`, id, `Søk: "${asked}" → Match: Test Gård (Voss).`, JSON.stringify({ queryText: asked, source: "web", ua: BROWSER }), now);
    }
    const oldLog = db.prepare("INSERT INTO interactions (id, type, query, metadata, matched_agent_ids, created_at) VALUES (?, 'search', ?, ?, ?, ?)");
    oldLog.run("old-1", structured, JSON.stringify({ parsedQuery: { ...parsed, note: `ring ${PHONE} eller ${MAIL}` }, method: "message/send", taskId: "91234567-2222-4333-8444-555555555555" }), JSON.stringify(ids), now);
    oldLog.run("old-2", "ost", JSON.stringify({ parsedQuery: { categories: ["cheese"] } }), JSON.stringify(["far-gard"]), now);

    const express = require("express") as typeof import("express");
    const app = express();
    app.use(express.json());
    app.use((require("../routes/a2a") as any).default);
    app.use((require("../routes/conversation-ui") as any).default);
    server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const port = (server.address() as { port: number }).port;
    /** The answer; a stream is read until it has been quiet for a moment. */
    const read = (method: string, url: string, body?: unknown) => new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: url, method, headers: { "content-type": "application/json" } }, (res) => {
        let text = "";
        let quiet: NodeJS.Timeout;
        const done = () => { clearTimeout(quiet); res.destroy(); resolve({ status: res.statusCode ?? 0, text }); };
        const wait = () => { clearTimeout(quiet); quiet = setTimeout(done, 400); };
        res.setEncoding("utf8");
        res.on("data", (part) => { text += part; wait(); });
        res.on("end", done);
        wait();
      });
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
    for (const [name, method, url, body, has] of [
      ["the log", "GET", "/api/interactions?limit=50", undefined, "old-1"],
      ["the log, an id that looks like a phone number", "GET", "/api/interactions?limit=50", undefined, "91234567-2222-4333-8444-555555555555"],
      ["the log, a search without a position", "GET", "/api/interactions?limit=50", undefined, "far-gard"],
      ["the log's numbers", "GET", "/api/interactions/stats", undefined, "topSearches"],
      ["the conversations", "GET", "/api/conversations?limit=50", undefined, conv],
      ["one conversation, structured", "GET", `/api/conversations/${conv}`, undefined, conv],
      ["one conversation, text", "GET", `/api/conversations/${conv2}`, undefined, "[skjult e-post]"],
      ["the page «Samtaler»", "GET", "/samtaler", undefined, "Samtaler"],
      ["a conversation's page, structured", "GET", `/samtale/${conv}`, undefined, "honey"],
      ["a conversation's page, text", "GET", `/samtale/${conv2}`, undefined, "[skjult e-post]"],
      ["the replay, structured", "POST", `/api/ag-ui/conversation/${conv}/run`, {}, "StateSnapshot"],
      ["the replay, text", "POST", `/api/ag-ui/conversation/${conv2}/run`, {}, "StateSnapshot"],
      ["a task by its id", "POST", "/a2a", { jsonrpc: "2.0", id: 1, method: "tasks/get", params: { taskId: task } }, '"result":{"type":"discovery","count":1}'],
      ["the tasks", "POST", "/a2a", { jsonrpc: "2.0", id: 1, method: "tasks/list", params: {} }, task],
    ] as Array<[string, string, string, unknown, string]>) {
      const { status, text } = await read(method, url, body);
      const leak = LEAK.exec(text);
      ok(status === 200 && text.includes(has), `p3: ${name}: answers with the row`, [status, text.slice(0, 300)]);
      ok(!leak, `p3: ${name}: nothing of the asker`, leak && text.slice(Math.max(0, leak.index - 160), leak.index + 60));
    }

    {
      const long = await read("POST", "/api/conversations", { sellerAgentId: "pr-gard", queryText: "honning ".repeat(5_000) });
      const kept = (db.prepare("SELECT MAX(length(query_text)) AS n FROM conversations").get() as { n: number }).n;
      ok(long.status === 200 && kept > 100 && kept <= 2000, "p3: a conversation's opening text has a limit", [long.status, kept]);
    }

    // ── p5: a structured A2A search near a position, from the question to what a stranger reads ──
    db.prepare("INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, lat, lng, geo_precision, categories, is_active) VALUES ('near-gard', 'Nær Gård', 'Honning', 'x', 'y@example.org', 'https://b.example', 'producer', 'pr-key2', 'Oslo', 59.95, 10.70, 'address', '[\"honey\"]', 1)").run();
    const send = { jsonrpc: "2.0", id: 1, method: "message/send", params: { message: { role: "user", parts: [{ kind: "data", data: parsed }] } } };
    const reply = JSON.parse((await read("POST", "/a2a", send)).text).result;
    const own = JSON.stringify(reply.artifacts);
    ok(own.includes("near-gard") && own.includes("distanceKm"), "p5a: the asker gets the producers and how far they are", own.slice(0, 400));
    const seen = JSON.parse((await read("POST", "/a2a", { jsonrpc: "2.0", id: 2, method: "tasks/get", params: { id: reply.task.id } })).text).result.task;
    ok(seen.status?.state === "completed" && !("params" in seen) && JSON.stringify(seen.result) === '{"type":"discovery","count":1}', "p5b: a stranger with the task's id gets how it went and how many", seen);
    const stored = JSON.stringify([db.prepare("SELECT * FROM tasks WHERE id = ?").get(reply.task.id), db.prepare("SELECT * FROM interactions WHERE type = 'search' AND metadata LIKE ?").all(`%${reply.task.id}%`)]);
    ok(!POSITION.test(stored) && !/distanceKm|near-gard/.test(stored) && stored.includes("honey"), "p5c: and no more than that is stored", stored);

    // ── p4 ──
    const { clearStoredPositions } = require("../services/stored-positions") as typeof import("../services/stored-positions");
    const all = () => ["interactions", "conversations", "messages", "tasks"].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Array<Record<string, unknown>>);
    oldLog.run("old-3", "ost i Voss", '{"note":"latin","latest":1,"near":"Voss"}', '["far-gard"]', now);
    oldLog.run("old-4", "x", '{"lat":59.9', '["near-gard"]', now);
    oldLog.run("old-6", "x", JSON.stringify({ query: { userLat: LAT, Location: [LAT, LNG] } }), '["near-gard"]', now);
    oldLog.run("old-5", "x", JSON.stringify({ query: { bounds: { north: LAT, east: LNG } } }), '["near-gard"]', now);
    db.prepare("INSERT INTO interactions (id, type, query, ip_hash, created_at) VALUES ('hash-1', 'search', 'ost', 'aaaa', '2026-09-24T18:00:00.000Z'), ('hash-2', 'search', 'ost', 'bbbb', '2026-09-26T18:00:00.000Z')").run();
    db.prepare("INSERT INTO contact_clicks (agent_id, kind, session_id, created_at) VALUES ('pr-gard', 'tel', 'aaaa:Mozilla/5.0', '2026-09-24 18:00:00'), ('pr-gard', 'tel', 'bbbb:cccc', '2026-09-26 18:00:00')").run();
    db.prepare("INSERT INTO tasks (id, method, params, result, status, created_at, updated_at) VALUES ('task-2', 'message/send', ?, '{\"agents\":[{\"id\":\"near-gard\"', 'completed', ?, ?), ('task-3', 'message/send', '{\"message\":{\"text\":\"ost\"}}', '{\"count\":1,\"agents\":[{\"id\":\"far-gard\"}]}', 'completed', ?, ?)").run(JSON.stringify({ message: { text: structured } }), now, now, now, now);
    db.prepare("UPDATE agents SET lat = ?, lng = ? WHERE id = 'pr-gard'").run(LAT, LNG);
    const was = all();
    same(clearStoredPositions(db as any), { interactions: 4, conversations: 1, messages: 1, tasks: 2, addressHashes: 2 }, "p4a: only the rows that hold a position are changed, and the hashes from before the salt");
    const is = all(), text = JSON.stringify(is);
    const of = (id: string) => is.flat().find((row) => row.id === id)!;
    ok(!POSITION.test(text) && !text.includes("77.123456"), "p4b: no position is left, a cut row and a text inside a task included, nor a distance from one", /.{120}(?:(?<!\d\d:\d\d:)(?:59\.9|10\.75)|77\.123456)/.exec(text)?.[0]);
    const without = (rows: typeof was, columns: string[]) => rows.map((table) => table.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !columns.includes(key)))));
    const touched = ["query", "metadata", "matched_agent_ids", "ip_hash", "query_text", "content", "params", "result"];
    same(without(is, touched), without(was, touched), "p4c: no row is lost, and nothing else in them is changed");
    ok(JSON.stringify(is[2]).includes("Secret/1.0") && JSON.stringify(is[3]).includes(MAIL) && JSON.stringify(is[1]).includes("honey"), "p4d: the words of a search and our own traffic class are as they were");
    same(db.prepare("SELECT lat, lng FROM agents WHERE id = 'pr-gard'").get(), { lat: LAT, lng: LNG }, "p4e: a producer's own position is left alone");
    same(clearStoredPositions(db as any), { interactions: 0, conversations: 0, messages: 0, tasks: 0, addressHashes: 0 }, "p4f: a second run finds nothing");
    ok(!!db.prepare("SELECT 1 FROM migrations WHERE name = 'clear_stored_search_positions_v1'").get(), "p4g: it is run once, when the database is opened");
    same(["old-1", "old-4", "old-5", "old-6", "old-2", "old-3"].map((id) => of(id).matched_agent_ids), ["[]", "[]", "[]", "[]", '["far-gard"]', '["far-gard"]'], "p4h: near a position: not which producers matched; any other search keeps them");
    same([task, "task-2", "task-3"].map((id) => of(id).result), ['{"type":"discovery","count":1}', null, '{"count":1,"agents":[{"id":"far-gard"}]}'], "p4i: nor in the answer that was stored");
    same(["hash-1", "hash-2"].map((id) => of(id).ip_hash), [null, "bbbb"], "p4j: a hash made with the salt stays");
    same(db.prepare("SELECT kind, session_id AS s FROM contact_clicks ORDER BY id").all(), [{ kind: "tel", s: null }, { kind: "tel", s: "bbbb:cccc" }], "p4k: so with the contact clicks, and no click is lost");
  } catch (e) {
    ok(false, "the public-record tests threw", (e as Error).stack);
  } finally {
    if (server) await new Promise((resolve) => { server!.closeAllConnections?.(); server!.close(resolve); });
    interactionLogger.off("interaction", hear);
    __setDbForTesting(before as any);
  }
  return { passed, failed: failures.length, failures };
}

if (require.main === module) {
  runPublicRecordTests().then((r) => { console.log(`${r.passed} passed, ${r.failed} failed`); for (const f of r.failures) console.log(`  ✗ ${f}`); process.exit(r.failed ? 1 : 0); });
}
