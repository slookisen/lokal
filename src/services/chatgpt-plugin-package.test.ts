/**
 * chatgpt-plugin-package.test.ts — the ChatGPT plugin packages built from
 * the submission files must pass the final-submission limits OpenAI
 * documents (plugins/deploy/submission-errors), so a package that would be
 * refused at "Submit for review" fails here first.
 *
 *   p1-p6   every package validates: listing limits, category, four HTTPS
 *           listing URLs, 5 positive + 3 negative cases, one streamable-http
 *           MCP server at the production /mcp URL
 *   p7-p9   mapping: publisher is the company, negative cases carry their
 *           expected answer, no demo URL unless one is passed
 *   p10     the logo files are square PNGs of at least 48 px
 *   p11     the starter prompts are positive test prompts, and every tool a
 *           positive case names is one the submission file declares
 *   d1-d3   Finn-tannlege (A2A 2026-12-05-finn-tannlege-fra-egendefinert-
 *           gpt-til-chatgpt-plugin, S2): its declared tools are exactly the
 *           tools dental-mcp.ts registers, and no listing text, starter
 *           prompt, capability or positive case asks about symptoms or
 *           health (negative cases may: they test the refusal)
 *   v1-v5   the validator catches what final submission rejects
 *
 * Standalone: npx tsx src/services/chatgpt-plugin-package.test.ts
 */

import * as fs from "fs";
import * as path from "path";
import {
  PLUGIN_APPS, buildMcpJson, buildPluginManifest, validatePluginManifest, type SubmissionFile,
} from "./chatgpt-plugin-package";

export interface TestSummary {
  passed: number;
  failed: number;
  failures: string[];
}

const ROOT = path.join(__dirname, "../..");

export function runChatgptPluginPackageTests(opts: { log?: boolean } = {}): TestSummary {
  const log = opts.log ?? false;
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  function assertTrue(cond: boolean, label: string): void {
    if (cond) {
      passed++;
      if (log) console.log(`  ok ${label}`);
    } else {
      failed++;
      failures.push(`✗ ${label}`);
      if (log) console.log(`  ✗ ${label}`);
    }
  }

  try {
    for (const spec of PLUGIN_APPS) {
      const submission = JSON.parse(fs.readFileSync(path.join(ROOT, spec.submissionFile), "utf8")) as SubmissionFile;
      const manifest: any = buildPluginManifest(spec, submission);
      const mcp: any = buildMcpJson(spec);
      const errors = validatePluginManifest(manifest, mcp);
      const ext = manifest.extensions["com.openai"];
      assertTrue(errors.length === 0, `p1: ${spec.name} passes the final-submission checks (${errors.join("; ") || "no errors"})`);
      assertTrue(ext.interface.displayName === submission.app_info.display_name && ext.interface.longDescription === submission.app_info.description,
        `p2: ${spec.name} listing text comes from ${spec.submissionFile}`);
      assertTrue(ext.review.test_cases.positive.length === 5 && ext.review.test_cases.negative.length === 3,
        `p3: ${spec.name} carries five positive and three negative cases`);
      assertTrue(ext.review.test_cases.positive.every((c: any, i: number) => c.prompt === submission.test_cases[i].user_prompt && c.expected_behavior === submission.test_cases[i].expected_output),
        `p4: ${spec.name} positive cases keep the submitted prompt and expected result`);
      assertTrue(JSON.stringify(Object.values(mcp.mcpServers)) === JSON.stringify([{ type: "streamable-http", url: spec.mcpUrl, extensions: { "com.openai": { auth: { type: "none" } } } }]) && spec.mcpUrl === `${spec.site}/mcp`,
        `p5: ${spec.name} mcp.json declares the one production MCP server`);
      assertTrue(["websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"].every((k) => ext.interface[k].startsWith(spec.site)),
        `p6: ${spec.name} listing URLs are on its own site`);
      assertTrue(ext.interface.developerName === "AGENTPLATFORM.NO AS" && manifest.author.name === "AGENTPLATFORM.NO AS",
        `p7: ${spec.name} publisher is AGENTPLATFORM.NO AS, the operator the legal pages name`);
      assertTrue(ext.review.test_cases.negative.every((c: any, i: number) => c.description.includes(`Expected: ${submission.negative_test_cases[i].expected_output}`)),
        `p8: ${spec.name} negative cases carry their expected answer in the description`);
      assertTrue(!("demo_recording_url" in ext.review) && (buildPluginManifest(spec, submission, { demoRecordingUrl: "https://youtu.be/x" }) as any).extensions["com.openai"].review.demo_recording_url === "https://youtu.be/x",
        `p9: ${spec.name} has no demo URL unless one is passed (the old videos predate the fixes)`);
      const png = fs.readFileSync(path.join(ROOT, spec.logoSource));
      const w = png.readUInt32BE(16);
      const h = png.readUInt32BE(20);
      assertTrue(png.subarray(1, 4).toString() === "PNG" && w === h && w >= 48, `p10: ${spec.name} logo is a square PNG of at least 48 px (${w}x${h})`);
      const declared = Object.keys((submission as any).tools ?? {});
      const triggered = submission.test_cases.flatMap((c) => (c.tools_triggered ?? "").split(",").map((t) => t.trim()).filter(Boolean));
      assertTrue(spec.defaultPrompt.every((p) => submission.test_cases.some((c) => c.user_prompt === p)) && triggered.every((t) => declared.includes(t)),
        `p11: ${spec.name} starter prompts are positive test prompts and named tools are declared (${triggered.filter((t) => !declared.includes(t)).join(", ") || "all declared"})`);
    }

    // Finn-tannlege: a directory, not a health service.
    const dentalSpec = PLUGIN_APPS.find((a) => a.name === "finn-tannlege-no");
    assertTrue(dentalSpec !== undefined, "d1: PLUGIN_APPS has the Finn-tannlege package");
    if (dentalSpec) {
      const dental = JSON.parse(fs.readFileSync(path.join(ROOT, dentalSpec.submissionFile), "utf8"));
      const source = fs.readFileSync(path.join(ROOT, "src/routes/dental-mcp.ts"), "utf8");
      const registered = [...source.matchAll(/registerTool\(\s*"([a-z_]+)"/g)].map((m) => m[1]).sort();
      const declared = Object.keys(dental.tools ?? {}).sort();
      assertTrue(registered.length > 0 && JSON.stringify(declared) === JSON.stringify(registered),
        `d2: Finn-tannlege declares exactly the tools dental-mcp.ts registers (declared ${declared.join(", ")}; registered ${registered.join(", ")})`);
      const HEALTH = /symptom|smerte|tannpine|toothache|\bpain|\bhurt|diagnos|sykdom|illness|medical history|helseopplysning/i;
      const texts: string[] = [
        dental.app_info.display_name, dental.app_info.subtitle, dental.app_info.description,
        ...dentalSpec.capabilities, ...dentalSpec.defaultPrompt,
        ...dental.test_cases.flatMap((c: any) => [c.description, c.user_prompt, c.expected_output]),
      ];
      const hits = texts.filter((t) => HEALTH.test(t));
      assertTrue(hits.length === 0 && dental.negative_test_cases.some((c: any) => HEALTH.test(c.user_prompt)),
        `d3: no Finn-tannlege listing text or positive case asks about symptoms or health, and a negative case tests the refusal (${hits.join(" | ") || "none"})`);
    }

    const spec = PLUGIN_APPS[0];
    const submission = JSON.parse(fs.readFileSync(path.join(ROOT, spec.submissionFile), "utf8")) as SubmissionFile;
    const base = () => JSON.parse(JSON.stringify(buildPluginManifest(spec, submission)));
    const mcp = buildMcpJson(spec);
    let m = base();
    m.extensions["com.openai"].interface.displayName = "Rett fra Bonden — lokal mat fra hele Norge";
    assertTrue(validatePluginManifest(m, mcp).some((e) => e.startsWith("displayName")), "v1: a display name over 30 characters is caught");
    m = base();
    m.extensions["com.openai"].interface.category = "Food";
    assertTrue(validatePluginManifest(m, mcp).some((e) => e.startsWith("category")), "v2: a category the portal does not list is caught");
    m = base();
    m.extensions["com.openai"].review.test_cases.positive.pop();
    assertTrue(validatePluginManifest(m, mcp).some((e) => e.includes("five positive")), "v3: four positive cases are caught");
    m = base();
    m.extensions["com.openai"].interface.brandColor = "#A8E6A0";
    assertTrue(validatePluginManifest(m, mcp).some((e) => e.startsWith("brandColor")), "v4: a brand colour without 2:1 contrast on white is caught");
    assertTrue(validatePluginManifest(base(), { mcpServers: {} }).some((e) => e.startsWith("mcp.json")), "v5: a package without its MCP server is caught");
    const noAuth: any = structuredClone(mcp);
    for (const s of Object.values(noAuth.mcpServers) as any[]) delete s.extensions;
    assertTrue(validatePluginManifest(base(), noAuth).some((e) => e.includes("auth.type")), "v6: an MCP server without auth.type is caught (the portal refuses it)");
  } catch (err: any) {
    failed++;
    failures.push("chatgpt-plugin-package: unexpected error: " + String(err?.stack || err));
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  const s = runChatgptPluginPackageTests({ log: true });
  console.log(`\n${s.passed} passed, ${s.failed} failed`);
  for (const f of s.failures) console.log(f);
  process.exit(s.failed > 0 ? 1 : 0);
}
