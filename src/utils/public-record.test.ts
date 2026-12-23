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
 */
import http from "http";
import Database from "better-sqlite3";

type Summary = { passed: number; failed: number; failures: string[] };

const LAT = 59.91234, LNG = 10.75678;
const BROWSER = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Secret/1.0";
const MAIL = "kari@example.org", PHONE = "91234567";
/** Nothing of the asker: the position to any precision that means a place, the browser, the e-mail address, the phone number. */
const LEAK = /59\.9|10\.75|Mozilla|Secret\/|kari@example\.org|91234567(?!-)|77\.123456/;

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
    same(record.withoutPosition({ near: "59.91234,10.75678", user_lat: LAT, latlng: [LAT, LNG], center: { x: 1, y: 2 }, radius: 30 }), { radius: 30 }, "p1h: the other ways to write one");
    const words = { near: "Voss", center: "sentrum", position: "3 dager i uka" };
    ok(record.withoutPosition(words) === words, "p1i: words under such a key are kept");
    same([record.publicText("honning nær 59.91234, 10.75678 i dag"), record.publicText("egg til 49.90, 59.90 eller 12.500 kr")], ["honning nær [skjult posisjon] i dag", "egg til 49.90, 59.90 eller 12.500 kr"], "p1j: typed in a sentence: hidden; prices are not");
    const answer = { type: "discovery", count: 1, agents: [{ agent: { id: "a", location: { lat: 1, lng: 2, city: "Voss", distanceKm: 1.234, distanceLabel: "1,2 km" } }, relevanceScore: 0.9, matchReasons: ["1,2 km unna"] }] };
    same(record.withoutDistances(answer), { type: "discovery", count: 1, agents: [{ agent: { id: "a", location: { lat: 1, lng: 2, city: "Voss" } } }] }, "p1k: a stored answer keeps the producers and where they are, not how far from the asker");
    same([record.withoutPositionText("ost i Voss"), record.withoutPositionText(undefined), record.withoutPositionText(null)], ["ost i Voss", undefined, null], "p1f: any other text as it is");
    const seller = { senderRole: "seller", content: `Ring ${PHONE}`, metadata: { ua: "x" } };
    ok(record.publicMessage(seller) === seller, "p1g: a seller's message is the producer's own");

    // ── p2 ──
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    __setDbForTesting(db as any);
    __initSchemaForTesting(db as any);
    db.prepare("INSERT INTO agents (id, name, description, provider, contact_email, url, role, api_key, city, is_active) VALUES ('pr-gard', 'Test Gård', 'Honning', 'x', 'x@example.org', 'https://a.example', 'producer', 'pr-key', 'Voss', 1)").run();
    interactionLogger.on("interaction", hear);
    interactionLogger.log("search", { query: `ost ${MAIL}`, metadata: { parsed, geoSource: "browser" } });
    interactionLogger.log("discover", { query: JSON.stringify(parsed), metadata: { query: parsed } });
    const rows = db.prepare("SELECT query, metadata FROM interactions ORDER BY rowid DESC LIMIT 2").all() as Array<{ query: string; metadata: string }>;
    ok(rows.length === 2 && rows.every((r) => !/59\.9|10\.75/.test(r.query + r.metadata)) && rows.some((r) => r.metadata.includes('"geoSource":"browser"')), "p2a: the log keeps that a position was given, never the position", rows);
    ok(live.length === 2 && !live.some((line) => LEAK.test(line)), "p2b: nor does the live event", live);
    const started = conversationService.startConversation({ sellerAgentId: "pr-gard", queryText: JSON.stringify(parsed), source: "a2a", autoRespond: false });
    const kept = JSON.stringify([db.prepare("SELECT * FROM conversations WHERE id = ?").get(started.id), db.prepare("SELECT * FROM messages WHERE conversation_id = ?").all(started.id)]);
    ok(kept.includes("honey") && !/59\.9|10\.75/.test(kept), "p2c: a conversation started by a structured query keeps the query without the position", kept);

    // ── p3 ──
    const structured = JSON.stringify(parsed);
    const task = "11111111-2222-4333-8444-555555555555", conv = "66666666-2222-4333-8444-555555555555", conv2 = "77777777-2222-4333-8444-555555555555";
    const now = new Date().toISOString();
    db.prepare("INSERT INTO tasks (id, method, result, params, status, created_at, updated_at) VALUES (?, 'message/send', ?, ?, 'completed', ?, ?)")
      .run(task, JSON.stringify({ type: "discovery", count: 1, agents: [{ agent: { id: "pr-gard", name: "Test Gård", location: { lat: 60.1, lng: 6.1, distanceKm: 77.123456 } }, matchReasons: ["77.123456 km unna"] }] }), JSON.stringify({ message: { parts: [{ kind: "text", text: `ost, svar til ${MAIL}` }, { kind: "data", data: parsed }] } }), now, now);
    const addConv = db.prepare("INSERT INTO conversations (id, seller_agent_id, status, query_text, task_id, source, created_at, updated_at) VALUES (?, ?, 'open', ?, ?, 'web', ?, ?)");
    const addMsg = db.prepare("INSERT INTO messages (id, conversation_id, sender_role, content, message_type, metadata, created_at) VALUES (?, ?, 'system', ?, 'info', ?, ?)");
    for (const [id, asked] of [[conv, structured], [conv2, `ost, ring ${PHONE} eller ${MAIL}`]] as const) {
      addConv.run(id, "pr-gard", asked, task, now, now);
      addMsg.run(`m-${id}`, id, `Søk: "${asked}" → Match: Test Gård (Voss).`, JSON.stringify({ queryText: asked, source: "web", ua: BROWSER }), now);
    }
    db.prepare("INSERT INTO interactions (id, type, query, metadata, created_at) VALUES ('old-1', 'search', ?, ?, ?)").run(structured, JSON.stringify({ parsedQuery: { ...parsed, note: `ring ${PHONE} eller ${MAIL}` }, method: "message/send", taskId: "91234567-2222-4333-8444-555555555555" }), now);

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
    ok((await read("GET", "/api/interactions?limit=50")).text.includes("91234567-2222-4333-8444-555555555555"), "p3: the log: an id that looks like a phone number is left whole");
    for (const [name, method, url, body, has] of [
      ["the log", "GET", "/api/interactions?limit=50", undefined, "old-1"],
      ["the log's numbers", "GET", "/api/interactions/stats", undefined, "topSearches"],
      ["the conversations", "GET", "/api/conversations?limit=50", undefined, conv],
      ["one conversation, structured", "GET", `/api/conversations/${conv}`, undefined, conv],
      ["one conversation, text", "GET", `/api/conversations/${conv2}`, undefined, "[skjult e-post]"],
      ["the page «Samtaler»", "GET", "/samtaler", undefined, "Samtaler"],
      ["a conversation's page, structured", "GET", `/samtale/${conv}`, undefined, "honey"],
      ["a conversation's page, text", "GET", `/samtale/${conv2}`, undefined, "[skjult e-post]"],
      ["the replay, structured", "POST", `/api/ag-ui/conversation/${conv}/run`, {}, "StateSnapshot"],
      ["the replay, text", "POST", `/api/ag-ui/conversation/${conv2}/run`, {}, "StateSnapshot"],
      ["a task by its id", "POST", "/a2a", { jsonrpc: "2.0", id: 1, method: "tasks/get", params: { taskId: task } }, "honey"],
      ["the tasks", "POST", "/a2a", { jsonrpc: "2.0", id: 1, method: "tasks/list", params: {} }, task],
    ] as Array<[string, string, string, unknown, string]>) {
      const { status, text } = await read(method, url, body);
      const leak = LEAK.exec(text);
      ok(status === 200 && text.includes(has), `p3: ${name}: answers with the row`, [status, text.slice(0, 300)]);
      ok(!leak, `p3: ${name}: nothing of the asker`, leak && text.slice(Math.max(0, leak.index - 160), leak.index + 60));
    }

    // ── p4 ──
    const { clearStoredPositions } = require("../services/stored-positions") as typeof import("../services/stored-positions");
    const all = () => ["interactions", "conversations", "messages", "tasks"].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() as Array<Record<string, unknown>>);
    db.prepare("INSERT INTO interactions (id, type, query, metadata, created_at) VALUES ('old-2', 'search', 'ost i Voss', '{\"note\":\"latin\",\"latest\":1}', ?)").run(now);
    db.prepare("INSERT INTO interactions (id, type, query, metadata, created_at) VALUES ('old-3', 'search', 'x', '{\"lat\":59.9', ?)").run(now);
    db.prepare("UPDATE agents SET lat = ?, lng = ? WHERE id = 'pr-gard'").run(LAT, LNG);
    const was = all();
    const cleared = clearStoredPositions(db as any);
    const is = all();
    same(cleared, { interactions: 2, conversations: 1, messages: 1, tasks: 1 }, "p4a: only the rows that hold a position are changed");
    ok(!/77\.123456/.test(JSON.stringify(is[3])) && JSON.stringify(is[3]).includes("Test Gård"), "p4i: nor the distances from it in the answer that was stored");
    ok(!/59\.9|10\.75/.test(JSON.stringify(is)), "p4b: no position is left, a cut row included", /.{120}(?:59\.9|10\.75)/.exec(JSON.stringify(is))?.[0]);
    const without = (rows: typeof was, columns: string[]) => rows.map((table) => table.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !columns.includes(key)))));
    const touched = ["query", "metadata", "query_text", "content", "params", "result"];
    same(without(is, touched), without(was, touched), "p4c: no row is lost, and nothing else in them is changed");
    ok(JSON.stringify(is[2]).includes("Secret/1.0") && JSON.stringify(is[3]).includes(MAIL) && JSON.stringify(is[1]).includes("honey"), "p4d: the words of a search and our own traffic class are as they were");
    same(db.prepare("SELECT lat, lng FROM agents WHERE id = 'pr-gard'").get(), { lat: LAT, lng: LNG }, "p4e: a producer's own position is left alone");
    same(clearStoredPositions(db as any), { interactions: 0, conversations: 0, messages: 0, tasks: 0 }, "p4f: a second run finds nothing");
    ok(!!db.prepare("SELECT 1 FROM migrations WHERE name = 'clear_stored_search_positions_v1'").get(), "p4g: it is run once, when the database is opened");
    const { marketplaceRegistry } = require("../services/marketplace-registry") as typeof import("../services/marketplace-registry");
    const made = marketplaceRegistry.createTask("message/send", { message: { parts: [{ kind: "data", data: parsed }] } });
    const params = (db.prepare("SELECT params FROM tasks WHERE id = ?").get(made.id) as { params: string }).params;
    ok(params.includes("honey") && !/59\.9|10\.75/.test(params), "p4h: a new task is stored without the position", params);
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
