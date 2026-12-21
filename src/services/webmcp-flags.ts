/**
 * WebMCP trial (A2A dev-request 2026-12-21-webmcp-forsok-leseverktoy-for-sok-
 * paa-nettsidene): one read-only search tool per site, offered to an AI
 * assistant in the browser (ChatGPT desktop app's «site tools», Chrome's
 * WebMCP). Each site has its own switch, off unless the environment says "1"
 * or "true"; read fresh on every call.
 *
 *  RFB_WEBMCP_ENABLED  the producer search tool on Rett fra Bonden's front page
 *                      and /sok (and /en), its endpoint GET /api/webmcp/rfb/sok and
 *                      the two scripts /webmcp.js and /rfb-webmcp-sok.js
 *  OPPLEVAGENT_WEBMCP_ENABLED
 *                      the experience search tool on Opplevagent's front page and
 *                      /sok (S3), its endpoint GET /api/webmcp/opplevagent/sok and
 *                      the two scripts /webmcp.js and /opplevagent-webmcp-sok.js
 *
 * Off: the pages carry no script tag, and the endpoint and the scripts answer
 * 404, as if they did not exist.
 */
import fs from "fs";
import path from "path";

export const RFB_WEBMCP_FLAG = "RFB_WEBMCP_ENABLED";

function on(env: NodeJS.ProcessEnv, name: string): boolean {
  const v = (env[name] || "").trim().toLowerCase();
  return v === "1" || v === "true";
}

export function isRfbWebMcpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, RFB_WEBMCP_FLAG);
}

export const OPPLEVAGENT_WEBMCP_FLAG = "OPPLEVAGENT_WEBMCP_ENABLED";

export function isOpplevagentWebMcpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env, OPPLEVAGENT_WEBMCP_FLAG);
}

/** The shared WebMCP module (src/webmcp/webmcp.js): every WebMCP-specific shape lives there. */
export const WEBMCP_MODULE_SRC = "/webmcp.js";
/** Rett fra Bonden's tool (src/webmcp/rfb-webmcp-sok.js), registered through the shared module. */
export const RFB_WEBMCP_TOOL_SRC = "/rfb-webmcp-sok.js";
/** Opplevagent's tool (src/webmcp/opplevagent-webmcp-sok.js), registered through the same shared module. */
export const OPPLEVAGENT_WEBMCP_TOOL_SRC = "/opplevagent-webmcp-sok.js";

export type WebMcpScriptName = "webmcp.js" | "rfb-webmcp-sok.js" | "opplevagent-webmcp-sok.js";

/**
 * The browser scripts live in src/webmcp/ (dist/webmcp/ in the image), not in
 * src/public/: express.static would serve them with the switch off. Each site
 * serves them from its own route while its switch is on (routes/rfb-webmcp.ts,
 * routes/opplevagent-webmcp.ts).
 */
export const WEBMCP_SCRIPT_DIR = path.join(__dirname, "..", "webmcp");

/** Reads one of the WebMCP browser scripts (cached after the first read). */
const scriptCache = new Map<string, string>();
export function webMcpScript(fileName: WebMcpScriptName): string {
  let body = scriptCache.get(fileName);
  if (body === undefined) {
    body = fs.readFileSync(path.join(WEBMCP_SCRIPT_DIR, fileName), "utf8");
    scriptCache.set(fileName, body);
  }
  return body;
}

/**
 * The two script tags for Rett fra Bonden's front page and /sok, or "" with
 * the switch off (the page is then byte for byte as before). Same-origin
 * files, so the one CSP (middleware/security.ts, script-src 'self') lets them
 * run; `defer` keeps their order: the module first, then the tool.
 */
export function rfbWebMcpScriptTags(env: NodeJS.ProcessEnv = process.env): string {
  if (!isRfbWebMcpEnabled(env)) return "";
  return `\n  <script defer src="${WEBMCP_MODULE_SRC}"></script>\n  <script defer src="${RFB_WEBMCP_TOOL_SRC}"></script>`;
}

/**
 * The two script tags for Opplevagent's front page and /sok, or "" with the
 * switch off (the page is then byte for byte as before). Same shape and the
 * same CSP reasoning as rfbWebMcpScriptTags().
 */
export function opplevagentWebMcpScriptTags(env: NodeJS.ProcessEnv = process.env): string {
  if (!isOpplevagentWebMcpEnabled(env)) return "";
  return `\n<script defer src="${WEBMCP_MODULE_SRC}"></script>\n<script defer src="${OPPLEVAGENT_WEBMCP_TOOL_SRC}"></script>`;
}
