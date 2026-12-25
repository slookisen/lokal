// Regenerates the MCP Apps catalog submission screenshots in this directory.
// Loads EXPERIENCES_LIST_HTML / EXPERIENCE_DETAIL_HTML from
// src/routes/opplevagent-widgets.ts (source of truth, via tsx) so the
// screenshots can never drift from the live card markup — no copy of the
// template is committed here.
//
// The mock host sets ONLY what ChatGPT really provides: window.openai.toolOutput
// (the tool result's structuredContent) plus theme/locale. Until 2026-09-24 this
// script mocked a `getToolOutput()` function that ChatGPT never had, which is
// why the screenshots looked right while the real cards were empty
// (ChatGPT app review 2026-09-24; see opplevagent-widgets.ts).
//
// The data is what the live tools answered (live-data.json, unedited). Refresh it
// with --fetch, which asks https://opplevagent.no/mcp the calls in SHOTS.
//
// Usage: NODE_PATH=<path to playwright's install> node generate-screenshots.js [--fetch]
const { chromium } = require('playwright');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const DIR = __dirname;
const ROOT = path.join(DIR, '..', '..');

function loadTemplates() {
  const out = execFileSync(
    path.join(ROOT, 'node_modules', '.bin', 'tsx'),
    ['-e', "const w = require('./src/routes/opplevagent-widgets'); process.stdout.write(JSON.stringify({ list: w.EXPERIENCES_LIST_HTML, detail: w.EXPERIENCE_DETAIL_HTML }));"],
    { cwd: ROOT, encoding: 'utf8' },
  );
  return JSON.parse(out);
}

function mockPage(html, dataObj) {
  const inject = `<script>window.openai = { toolOutput: ${JSON.stringify(dataObj)}, theme: "light", locale: "nb-NO", openExternal: () => {}, sendFollowUpMessage: () => {} };</script>`;
  return html.replace('<script>', inject + '\n<script>');
}

async function shoot(browser, html, { name, data, width, scale, testWidths }) {
  const page = await browser.newPage({ viewport: { width, height: 100 }, deviceScaleFactor: scale });
  await page.setContent(mockPage(html, data), { waitUntil: 'networkidle' });
  await page.waitForTimeout(150);
  const box = await page.evaluate(() => ({
    w: Math.ceil(document.body.scrollWidth),
    h: Math.ceil(document.body.scrollHeight),
  }));
  await page.setViewportSize({ width: box.w, height: box.h });
  await page.screenshot({ path: path.join(DIR, name), fullPage: true });
  console.log(`${name}: css ${box.w}x${box.h} @${scale}x -> png width ~${Math.round(box.w * scale)}px`);
  await page.close();

  if (testWidths) {
    for (const w of testWidths) {
      const p2 = await browser.newPage({ viewport: { width: w, height: 100 } });
      await p2.setContent(mockPage(html, data), { waitUntil: 'networkidle' });
      await p2.waitForTimeout(150);
      const overflow = await p2.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
      console.log(`  [320px check] ${name} @ ${w}px viewport: horizontal-overflow=${overflow}`);
      await p2.close();
    }
  }
}

const MCP_URL = 'https://opplevagent.no/mcp';
const DATA_FILE = path.join(DIR, 'live-data.json');

// The prompt for each picture is in prompts.txt.
const SHOTS = [
  { name: '01-experiences-list-troms.png', card: 'list', tool: 'discover_experiences', args: { query: 'Hva kan vi finne på i Troms om vinteren?', fylke: 'Troms', season: 'winter', limit: 5 }, testWidths: [320] },
  { name: '02-experience-detail-arctic-explorer.png', card: 'detail', tool: 'get_experience', args: { id: '924a30d5-b9de-4926-947d-cd9a7a0e3bfc' }, testWidths: [320] },
  { name: '03-experience-detail-hvalsafari-tromso.png', card: 'detail', tool: 'get_experience', args: { id: 'b46ea137-a4d4-496e-a90b-7f64ffbd3ed9' } },
  { name: '04-experiences-list-hvalsafari.png', card: 'list', tool: 'discover_experiences', args: { query: 'hvalsafari', limit: 3 } },
];

async function rpc(headers, body) {
  const res = await fetch(MCP_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'user-agent': 'opplevagent-katalogbilder/1.0', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', ...body }),
  });
  if (!res.ok) throw new Error(`${MCP_URL} answered ${res.status}`);
  const text = await res.text();
  const data = text.split('\n').filter((l) => l.startsWith('data:')).pop();
  return { res, json: text ? JSON.parse(data ? data.slice(5) : text) : null };
}

async function fetchLiveData() {
  const { res } = await rpc({}, { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'opplevagent-katalogbilder', version: '1.0' } } });
  const session = { 'mcp-session-id': res.headers.get('mcp-session-id') };
  await rpc(session, { method: 'notifications/initialized' });
  const answers = {};
  for (const [i, s] of SHOTS.entries()) {
    const { json } = await rpc(session, { id: i + 2, method: 'tools/call', params: { name: s.tool, arguments: s.args } });
    if (!json?.result?.structuredContent) throw new Error(`${s.name}: no structuredContent in the answer`);
    answers[s.name] = json.result.structuredContent;
  }
  fs.writeFileSync(DATA_FILE, JSON.stringify({ fetched: new Date().toISOString().slice(0, 10), answers }, null, 2) + '\n');
}

(async () => {
  if (process.argv.includes('--fetch')) await fetchLiveData();
  const { answers } = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  const templates = loadTemplates();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined });
  for (const s of SHOTS) {
    await shoot(browser, templates[s.card], { name: s.name, data: answers[s.name], width: 420, scale: 3, testWidths: s.testWidths });
  }
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
