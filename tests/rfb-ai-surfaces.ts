/**
 * rfb-ai-surfaces.ts — reads every surface an AI assistant, a crawler or a
 * search engine reads on Rett fra Bonden, from a running copy of the app, and
 * writes each answer as plain text lines that can be compared.
 *
 * Used by rfb-ai-surfaces-contract.test.ts. No assertions here.
 *
 * What is made equal before the comparison: the port, clock times, dates and
 * random ids. Nothing else: the words, the numbers and the order of the
 * answers are what the contract is about. (MCP's protocol versions are written
 * as dates; they are left alone.)
 */

import * as crypto from "crypto";
import * as http from "http";
import { request } from "./testmiljo-ci.test";

export const RFB_HOST = "rettfrabonden.localhost";
export const OA_HOST = "opplevagent.localhost";
export const DENTAL_HOST = "finn-tannlege.localhost";
/** BASE_URL's port in the output, whatever port the app got. */
const SHOWN_PORT = "3100";

/**
 * Nobody's browser string: the page views are counted as nobody's. The MCP calls below are still counted as fetched by
 * an assistant (services/profile-ai-deliveries.ts), and written to the database once a minute.
 */
const UA = "ai-surfaces-contract";

const SEEDED = {
  uteneier: "00000000-0000-4000-8001-000000000001",
  varebod: "00000000-0000-4000-8001-000000000003",
  nettside: "00000000-0000-4000-8001-000000000004",
  testmarkedet: "00000000-0000-4000-800b-000000000004",
};

export interface Surface {
  /** What was asked, e.g. "GET /llms.txt" or "MCP tools/call lokal_search {…}". */
  key: string;
  lines: string[];
}

// ─── Making two runs comparable ─────────────────────────────────────────────

const NO_MONTH = "jan(?:uar)?|feb(?:ruar)?|mars?|apr(?:il)?|mai|juni?|juli?|aug(?:ust)?|sep(?:t(?:ember)?)?|okt(?:ober)?|nov(?:ember)?|des(?:ember)?";
const EN_MONTH = "January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec";

export function normalise(text: string, port: number, opts: { keepDates?: boolean } = {}): string {
  let s = text.replace(/\r\n/g, "\n")
    .replace(new RegExp(`(localhost|127\\.0\\.0\\.1)(:|%3A)${port}\\b`, "g"), `$1$2${SHOWN_PORT}`)
    // Random ids. The seed's own ids (00000000-0000-4000-8…) stay: they say which producer.
    .replace(/\b(?!00000000-0000-4000-8)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>");
  if (opts.keepDates) return s;
  s = s
    .replace(/\b20\d\d-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?/g, "<time>")
    .replace(/\b20\d\d-\d\d-\d\d\b/g, "<date>")
    .replace(new RegExp(`\\b\\d{1,2}\\. (?:${NO_MONTH})\\.?(?: 20\\d\\d)?\\b`, "gi"), "<date>")
    .replace(new RegExp(`\\b(?:\\d{1,2} (?:${EN_MONTH})|(?:${EN_MONTH}) \\d{1,2},?)(?: 20\\d\\d)?\\b`, "g"), "<date>")
    // Counts say «siden <dato>» until the counting is a year old, then «siste 12 måneder».
    .replace(/\b(?:siden|since) <date>|\b(?:de )?siste 12 måned(?:er|ene)\b|\b(?:the )?(?:last|past) 12 months\b/gi, "<period>")
    .replace(/(©|&copy;) ?20\d\d/g, "$1 <year>");
  return s;
}

const MAX_LINE = 20_000;
/** A long line keeps its start for the reader and a checksum of the whole for the comparison. */
function shorten(line: string): string {
  if (line.length <= MAX_LINE) return line;
  const sha = crypto.createHash("sha256").update(line).digest("hex").slice(0, 24);
  return `${line.slice(0, 400)} … [${line.length} characters, sha256 ${sha}]`;
}

/** JSON as lines: one per top-level key, and one per element of a list under it. Key order is kept. */
function jsonLines(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => `- ${JSON.stringify(v)}`);
  if (value === null || typeof value !== "object") return [JSON.stringify(value)];
  const out: string[] = [];
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined) continue;
    if (Array.isArray(v) && v.length > 0) {
      out.push(`${k}:`);
      for (const x of v) out.push(`  - ${JSON.stringify(x)}`);
    } else {
      out.push(`${k}: ${JSON.stringify(v)}`);
    }
  }
  return out;
}

interface Res { status: number; headers: http.IncomingHttpHeaders; body: string }

/** The headers an agent or a crawler acts on. */
const HEADERS = ["content-type", "cache-control", "content-language", "link", "vary", "x-robots-tag", "location", "access-control-allow-origin"] as const;

function headLines(res: Res): string[] {
  const out = [`status ${res.status}`];
  for (const h of HEADERS) {
    const v = res.headers[h];
    if (v !== undefined) out.push(`${h}: ${Array.isArray(v) ? v.join(", ") : v}`);
  }
  return out;
}

function bodyLines(res: Res): string[] {
  if (/json/.test(String(res.headers["content-type"] ?? ""))) {
    try { return jsonLines(JSON.parse(res.body)); } catch { /* not JSON after all: as text */ }
  }
  // A sitemap entry is one line, whatever its indentation.
  const text = /<urlset/.test(res.body) ? res.body.replace(/>\s+</g, "><").replace(/<url>/g, "\n<url>").replace(/<\/urlset>/, "\n</urlset>") : res.body;
  return text.split("\n").map((l) => l.trimEnd()).filter((l) => l !== "");
}

function checksum(text: string): string {
  return `sha256 ${crypto.createHash("sha256").update(text).digest("hex")}`;
}

// ─── HTML: the parts machines read ──────────────────────────────────────────

const decode = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** The head of a page: language, title, description, canonical, hreflang, robots, share tags, JSON-LD, scripts for assistants. */
export function headOf(html: string): string[] {
  const head = html.slice(0, html.indexOf("</head>"));
  const out: string[] = [];
  out.push(`html lang: ${/<html lang="([^"]*)"/.exec(html)?.[1] ?? "(none)"}`);
  out.push(`title: ${decode(/<title>([^<]*)<\/title>/.exec(head)?.[1] ?? "(none)")}`);
  for (const m of head.matchAll(/<meta (?:name|property)="([^"]+)" content="([^"]*)"/g)) {
    if (/^(description|robots|og:|twitter:)/.test(m[1])) out.push(`meta ${m[1]}: ${decode(m[2])}`);
  }
  for (const m of head.matchAll(/<link rel="(canonical|alternate)"([^>]*)>/g)) out.push(`link ${m[1]}${m[2]}`);
  out.push(...jsonLdOf(html));
  for (const m of html.matchAll(/<script[^>]*\bsrc="([^"]*webmcp[^"]*)"[^>]*>/g)) out.push(`script for assistants: ${m[0]}`);
  // Counted however they are written: a second robots tag or another block of data is seen even in a form the patterns above do not read.
  const count = (pattern: RegExp) => (html.match(pattern) ?? []).length;
  out.push(`in all: ${count(/<meta\b[^>]*\bname\s*=\s*["']?(?:robots|googlebot|bingbot)\b/gi)} robots, ${count(/<link\b[^>]*\brel\s*=\s*["']?canonical\b/gi)} canonical, ` +
    `${count(/<link\b[^>]*\brel\s*=\s*["']?alternate\b/gi)} alternate, ${count(/<script\b[^>]*ld\+json/gi)} JSON-LD, ${count(/<title\b/gi)} title`);
  return out;
}

export function jsonLdOf(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    const o = JSON.parse(m[1]);
    out.push(`JSON-LD ${String(o["@type"])}:`);
    for (const l of jsonLines(o)) out.push(`  ${l}`);
  }
  return out;
}

/** The parts of a page a link from outside can point at: the ids of its sections, its questions and what its own menu jumps to. */
export function anchorsOf(html: string): string[] {
  const targets = new Set([...html.matchAll(/href="[^"]*#([^"]+)"/g)].map((m) => m[1]));
  return [...html.matchAll(/<([a-z0-9]+)\b[^>]*?\sid="([^"]+)"/g)]
    .filter((m) => targets.has(m[2]) || m[1] === "section" || m[1] === "details")
    .map((m) => m[2]);
}

/** Which sections of the front page the files for assistants link to («/#…», «/en#…»), and whether the page has them. */
function linkedSections(surfaces: readonly Surface[], pages: Record<string, string>): string[] {
  const text = surfaces.filter((s) => /llms|well-known|markdown|agents\.txt/.test(s.key)).flatMap((s) => s.lines).join("\n");
  const links = [...text.matchAll(/localhost:\d+(\/en)?\/?#([A-Za-z0-9_-]+)/g)].map((m) => `${m[1] ?? "/"}#${m[2]}`);
  return [...new Set(links)].sort().map((link) => {
    const [page, id] = link.split("#");
    return `${link}: ${new RegExp(`\\sid="${id}"`).test(pages[page] ?? "") ? "on the page" : "MISSING"}`;
  });
}

// ─── The surfaces ───────────────────────────────────────────────────────────

const WELL_KNOWN = [
  "agent-card.json", "agent.json", "agents.json", "agents.txt", "ai-plugin.json", "api-catalog", "jwks.json",
  "mcp", "mcp.json", "mcp-server.json", "mcp/server-card.json", "mcp/server-cards.json",
  "agent-skills/index.json", "skills/index.json", "oauth-protected-resource", "openai-apps-challenge",
];

const TEXT_FILES = ["/llms.txt", "/llms-full.txt", "/robots.txt", "/sitemap.xml", "/agents.txt", "/openapi.json"];

/** Files served as they lie in the repo: their own diff shows the words, so a checksum is enough here. */
const REPO_FILES = ["/openapi.yaml", "/webmcp.js", "/rfb-webmcp-sok.js"];

const REST_GETS = [
  "/api",
  "/api/marketplace/search?q=poteter",
  "/api/marketplace/search?q=honning",
  "/api/marketplace/search?q=lam%20n%C3%A6r%20Hamar",
  "/api/marketplace/search?q=Testg%C3%A5rden%20Varebod",
  "/api/marketplace/agents?limit=5",
  "/api/marketplace/stats",
  "/api/marketplace/umbrellas",
  `/api/marketplace/agents/${SEEDED.varebod}/info`,
  // The card search and discover answers point at (`card_url`, `agentCardUrl`).
  `/api/marketplace/agents/${SEEDED.varebod}/card`,
  `/api/marketplace/agents/${SEEDED.varebod}/knowledge`,
  `/api/marketplace/agents/${SEEDED.uteneier}/ai-sjekk`,
  `/agents/${SEEDED.varebod}/agent.json`,
  "/api/webmcp/rfb/sok?q=honning",
  "/api/webmcp/rfb/sok?q=poteter&limit=2&lang=en",
];

/** The fixed set of tool calls. Reads only; no order is sent. */
const TOOL_CALLS: Array<[string, Record<string, unknown>]> = [
  ["lokal_search", { query: "poteter" }],
  ["lokal_search", { query: "honning", limit: 3 }],
  ["lokal_search", { query: "lam nær Hamar" }],
  ["lokal_search", { query: "Testgården Varebod" }],
  ["lokal_search", { query: "cheese in Stockholm" }],
  ["lokal_discover", { categories: ["vegetables"] }],
  ["lokal_discover", { categories: ["honey"], lat: 60.79, lng: 10.69, maxDistanceKm: 80 }],
  ["lokal_info", { agentId: SEEDED.varebod }],
  ["lokal_info", { agentId: SEEDED.uteneier }],
  ["lokal_stats", {}],
  ["lokal_find_offers", { items: ["poteter", "honning"] }],
  ["lokal_find_offers", { items: ["poteter", "honning"], near: "Hamar" }],
  ["lokal_geocode", { place: "Hamar" }],
  ["lokal_bm_next_markets", { days: 90 }],
  ["lokal_list_umbrellas", {}],
  ["lokal_get_umbrella_members", { umbrellaId: SEEDED.testmarkedet }],
  ["lokal_get_producer_affiliations", { producerId: SEEDED.varebod }],
];

const A2A_QUESTIONS = ["Hvem selger poteter?", "honning", "Testgården Varebod"];

const SEARCH_PAGES = ["/sok?q=poteter", "/sok?q=honning", "/en/sok?q=honning"];

/** Ends the key of a list of anchors: a page may get more of them, never fewer. */
export const ANCHORS = ": anchors";

export interface CaptureOptions {
  port: number;
}

/** Reads all surfaces in a fixed order and returns them ready to compare. */
export async function captureSurfaces({ port }: CaptureOptions): Promise<Surface[]> {
  const out: Surface[] = [];
  const add = (key: string, raw: string[], opts: { keepDates?: boolean } = {}) => {
    const lines = raw.map((l) => shorten(normalise(l, port, opts)));
    // Several addresses give one document (agent-card.json and agent.json): say so instead of repeating it.
    // Not for lists of anchors: a page may get more of them without the other language getting them too.
    const twin = lines.length > 5 && !key.endsWith(ANCHORS) && out.find((s) => s.lines.length === lines.length && s.lines.every((l, i) => l === lines[i]));
    out.push({ key, lines: twin ? [`the same answer as ${twin.key}`] : lines });
  };
  const get = (p: string, headers: Record<string, string> = {}, host = RFB_HOST): Promise<Res> =>
    request(port, host, p, { headers: { Accept: "*/*", "User-Agent": UA, "Accept-Language": "nb", ...headers } });

  // «How often have assistants fetched me», asked before this run fetches anybody (see UA).
  const counted = `/api/marketplace/agents/${SEEDED.uteneier}/ai-sjekk`;
  const countedAnswer = await get(counted);

  // ── MCP: handshake, lists, calls ──
  let id = 0;
  let sessionId = "";
  let handshake: string[] = [];
  const rpc = async (method: string, params: unknown): Promise<any> => {
    const res = await request(port, RFB_HOST, "/mcp", {
      json: { jsonrpc: "2.0", id: ++id, method, params },
      headers: {
        "User-Agent": UA, Accept: "application/json, text/event-stream",
        ...(sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-06-18" } : {}),
      },
    });
    if (!sessionId) {
      sessionId = String(res.headers["mcp-session-id"] ?? "");
      handshake = headLines(res);
    }
    const data = /^data: (.*)$/m.exec(res.body)?.[1] ?? res.body;
    let answer: any;
    try { answer = JSON.parse(data); } catch { answer = { status: res.status, body: res.body }; }
    // The result, or the error as it was answered (without the running request number).
    return answer.result ?? { ...answer, id: undefined };
  };
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: UA, version: "1.0.0" } });
  add("MCP initialize", [...handshake, ...jsonLines(init)], { keepDates: true });
  add("MCP tools/list", jsonLines(await rpc("tools/list", {})), { keepDates: true });
  const resources = await rpc("resources/list", {});
  add("MCP resources/list", jsonLines(resources), { keepDates: true });
  for (const r of resources.resources ?? []) {
    const uri = String(r.uri).replace("{agentId}", SEEDED.varebod);
    add(`MCP resources/read ${uri}`, jsonLines(await rpc("resources/read", { uri })));
  }
  add("MCP prompts/list", jsonLines(await rpc("prompts/list", {})), { keepDates: true });
  for (const [name, args] of TOOL_CALLS) {
    const result = await rpc("tools/call", { name, arguments: args });
    const lines: string[] = [];
    for (const c of result.content ?? []) lines.push(...(c.type === "text" ? String(c.text).split("\n") : [JSON.stringify(c)]));
    if (result.structuredContent) lines.push("structuredContent:", ...jsonLines(result.structuredContent).map((l) => `  ${l}`));
    if (result.isError || !result.content) lines.push(JSON.stringify(result));
    add(`MCP tools/call ${name} ${JSON.stringify(args)}`, lines.filter((l) => l.trim() !== ""));
  }

  // ── A2A ──
  add("GET /a2a", await get("/a2a").then((r) => [...headLines(r), ...bodyLines(r)]));
  for (const q of A2A_QUESTIONS) {
    const res = await request(port, RFB_HOST, "/a2a", {
      json: { jsonrpc: "2.0", id: 1, method: "message/send", params: { message: { role: "user", messageId: "contract-1", parts: [{ kind: "text", text: q }] } } },
      headers: { "User-Agent": UA },
    });
    const body = JSON.parse(res.body);
    add(`POST /a2a message/send «${q}»`, [`status ${res.status}`, ...jsonLines(body.result ?? body)]);
  }

  // ── Files, .well-known, REST ──
  for (const p of TEXT_FILES) add(`GET ${p}`, await get(p).then((r) => [...headLines(r), ...bodyLines(r)]));
  for (const p of REPO_FILES) add(`GET ${p}`, await get(p).then((r) => [...headLines(r), checksum(r.body.replace(/\r\n/g, "\n"))]));
  for (const p of WELL_KNOWN) {
    add(`GET /.well-known/${p}`, await get(`/.well-known/${p}`).then((r) => [...headLines(r), ...bodyLines(r)]), { keepDates: /^mcp/.test(p) });
  }
  for (const p of REST_GETS) {
    const r = p === counted ? countedAnswer : await get(p);
    add(`GET ${p}`, [...headLines(r), ...bodyLines(r)]);
  }
  for (const body of [{ categories: ["vegetables"], limit: 5 }, { categories: ["honey"], lat: 60.79, lng: 10.69, maxDistanceKm: 80, limit: 5 }]) {
    const res = await request(port, RFB_HOST, "/api/marketplace/discover", { json: body, headers: { "User-Agent": UA } });
    add(`POST /api/marketplace/discover ${JSON.stringify(body)}`, [...headLines(res), ...bodyLines(res)]);
  }

  // ── The search page: which producers, in which order ──
  for (const p of SEARCH_PAGES) {
    const r = await get(p, { Accept: "text/html" });
    const profiles = [...r.body.matchAll(/href="((?:\/en)?\/produsent\/[a-z0-9-]+)"/g)].map((m) => m[1]);
    add(`GET ${p}: producers in order`, [`status ${r.status}`, ...profiles.filter((x, i) => profiles.indexOf(x) === i)]);
  }

  // ── The pages this contract is for ──
  const front: Record<string, string> = {};
  for (const p of ["/", "/en"]) {
    const r = await get(p, { Accept: "text/html", "Accept-Language": p === "/en" ? "en" : "nb" });
    front[p] = r.body;
    add(`GET ${p} (text/html): headers and head`, [...headLines(r), ...headOf(r.body)]);
  }
  add("GET / (text/markdown)", await get("/", { Accept: "text/markdown" }).then((r) => [...headLines(r), ...bodyLines(r)]));
  for (const p of ["/for-produsenter", "/en/for-produsenter"]) {
    const r = await get(p, { Accept: "text/html", "Accept-Language": p.startsWith("/en") ? "en" : "nb" });
    add(`GET ${p} (text/html): headers and head`, [...headLines(r), ...headOf(r.body)]);
    add(`GET ${p}${ANCHORS}`, anchorsOf(r.body));
  }
  add("The front page's sections that the files for assistants link to", linkedSections(out, front));
  return out;
}

/**
 * The neighbours on the same machine (Opplevagent, Finn-tannlege), as one
 * checksum per page. Compared between the two runs only, never with the file:
 * their own words are not this contract's business.
 */
export async function captureNeighbours({ port }: CaptureOptions): Promise<Surface[]> {
  const out: Surface[] = [];
  for (const host of [OA_HOST, DENTAL_HOST]) {
    for (const p of ["/", "/llms.txt", "/robots.txt", "/sitemap.xml", "/.well-known/agent-card.json"]) {
      const r = await request(port, host, p, { headers: { "User-Agent": UA, "Accept-Language": "nb" } });
      out.push({ key: `GET ${host}${p}`, lines: [...headLines(r), checksum(normalise(r.body, port))] });
    }
  }
  return out;
}

// ─── The file with the expected answers ─────────────────────────────────────

export function toText(surfaces: Surface[]): string {
  return surfaces.map((s) => `=== ${s.key}\n${s.lines.join("\n")}\n`).join("\n");
}

export function fromText(text: string): Surface[] {
  const out: Surface[] = [];
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    if (line.startsWith("=== ")) out.push({ key: line.slice(4), lines: [] });
    else if (out.length > 0 && line !== "") out[out.length - 1].lines.push(line);
  }
  return out;
}

/** The part of a line around character `at`, where it starts to differ. */
function around(line: string, at: number): string {
  const from = Math.max(0, at - 100);
  return `${from > 0 ? "… " : ""}${line.slice(from, from + 300)}${line.length > from + 300 ? " …" : ""}`;
}

/** The first lines that differ, each cut to the place where it does, for the failure message; "" when equal. */
export function diffLines(expected: readonly string[], actual: readonly string[], max = 6): string {
  const out: string[] = [];
  const e = new Set(expected);
  const a = new Set(actual);
  const gone = expected.filter((l) => !a.has(l));
  const come = actual.filter((l) => !e.has(l));
  for (let i = 0; i < Math.min(max, Math.max(gone.length, come.length)); i++) {
    const [x, y] = [gone[i], come[i]];
    let at = 0;
    if (x !== undefined && y !== undefined) while (at < x.length && x[at] === y[at]) at++;
    // Two lines with nothing in common are not a changed line: show both from the start.
    if (x !== undefined) out.push(`- ${around(x, at)}`);
    if (y !== undefined) out.push(`+ ${around(y, at)}`);
  }
  if (out.length === 0 && expected.join("\n") !== actual.join("\n")) out.push("the same lines in another order or number");
  return out.join("\n");
}
