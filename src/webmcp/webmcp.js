/*
 * webmcp.js — the one place that knows the WebMCP interfaces.
 *
 * A2A dev-request 2026-12-21-webmcp-forsok-leseverktoy-for-sok-paa-nettsidene
 * (S1). A site script describes its tool ONCE, in one neutral shape:
 *
 *   { name, title?, description, inputSchema, outputSchema?, annotations, execute }
 *
 * and calls window.LokalWebMcp.registerTool(tool). This module registers it
 * through every WebMCP interface the page has, in the shape each one wants:
 *
 *   document.modelContext.registerTool(tool, options)
 *       Chrome's imperative API (developer.chrome.com/docs/ai/webmcp,
 *       imperative page updated 2026-11-26): a flat tool —
 *       name, description, inputSchema, outputSchema?, annotations, execute.
 *   window.toolManager.registerTool(tool, options)
 *       The draft (webmachinelearning.github.io/webmcp, Draft Community Group
 *       Report 18 December 2026): name and execute at the top, and title,
 *       description, inputSchema, outputSchema (required there) and
 *       annotations under naturalLanguageProperties.
 *
 * Which of the two ChatGPT's in-app browser reads is not documented; the trial
 * is how we find out. When the draft changes, this file is what changes.
 *
 * With neither interface on the page this does nothing and throws nothing.
 * Every call is wrapped, and a registration promise that rejects is caught, so
 * no error reaches the console. Shared by both sites (Rett fra Bonden now,
 * Opplevagent later): no site-specific text here.
 */
(function (root) {
  "use strict";

  var ANNOTATION_KEYS = ["readOnlyHint", "untrustedContentHint", "consequentialHint", "debugging"];

  function annotationsOf(tool) {
    var out = {};
    var a = (tool && tool.annotations) || {};
    for (var i = 0; i < ANNOTATION_KEYS.length; i++) {
      var k = ANNOTATION_KEYS[i];
      if (typeof a[k] === "boolean") out[k] = a[k];
    }
    return out;
  }

  /** The tool as Chrome's document.modelContext.registerTool wants it (flat). */
  function toModelContextTool(tool) {
    var out = {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: annotationsOf(tool),
      execute: tool.execute
    };
    if (tool.title) out.title = tool.title;
    if (tool.outputSchema) out.outputSchema = tool.outputSchema;
    return out;
  }

  /** The tool as the draft's window.toolManager.registerTool wants it (naturalLanguageProperties). */
  function toToolManagerTool(tool) {
    var nl = {
      description: tool.description,
      inputSchema: tool.inputSchema,
      // Required by the draft; a tool without one gets the widest object schema.
      outputSchema: tool.outputSchema || { type: "object" },
      annotations: annotationsOf(tool)
    };
    if (tool.title) nl.title = tool.title;
    return { name: tool.name, execute: tool.execute, naturalLanguageProperties: nl };
  }

  /** A promise that rejects (duplicate name, schema refused) must not reach the console. */
  function quiet(result) {
    try {
      if (result && typeof result.then === "function") result.then(null, function () {});
    } catch (e) { /* nothing */ }
  }

  /**
   * Registers `tool` through each interface present on `win` (default: the
   * page's window). Returns the names of the interfaces it was handed to
   * ("modelContext", "toolManager"); [] when there is none. Never throws.
   */
  function registerTool(tool, win) {
    var used = [];
    var w = win || root;
    if (!tool || !w) return used;
    try {
      var mc = w.document && w.document.modelContext;
      if (mc && typeof mc.registerTool === "function") {
        quiet(mc.registerTool(toModelContextTool(tool), {}));
        used.push("modelContext");
      }
    } catch (e) { /* this interface refused the tool; the other may still take it */ }
    try {
      var tm = w.toolManager;
      if (tm && typeof tm.registerTool === "function") {
        quiet(tm.registerTool(toToolManagerTool(tool), {}));
        used.push("toolManager");
      }
    } catch (e) { /* nothing */ }
    return used;
  }

  var api = { registerTool: registerTool, toModelContextTool: toModelContextTool, toToolManagerTool: toToolManagerTool };
  try {
    if (root) root.LokalWebMcp = api;
  } catch (e) { /* nothing */ }
})(typeof window !== "undefined" ? window : this);
