/*
 * opplevagent-webmcp-sok.js — Opplevagent's WebMCP search tool (front page and /sok).
 *
 * A2A dev-request 2026-12-21-webmcp-forsok-leseverktoy-for-sok-paa-nettsidene
 * (S3). Served only while OPPLEVAGENT_WEBMCP_ENABLED is on
 * (services/webmcp-flags.ts), after /webmcp.js (src/webmcp/webmcp.js), which
 * does the registering; this file only describes the tool. One read-only
 * tool: the site's own experience search, the same experiences in the same
 * order as the search page (GET /api/webmcp/opplevagent/sok,
 * routes/opplevagent-webmcp.ts). No e-mail, phone or address in the answer;
 * nothing is booked and nothing is sent to a provider.
 */
(function () {
  "use strict";
  try {
    var api = window.LokalWebMcp;
    if (!api || typeof api.registerTool !== "function") return;

    var ENDPOINT = "/api/webmcp/opplevagent/sok";
    var MAX_LIMIT = 10;

    function pageLang() {
      try {
        var l = String((document.documentElement && document.documentElement.lang) || "").toLowerCase();
        return l.indexOf("en") === 0 ? "en" : "no";
      } catch (e) { return "no"; }
    }

    /** The answer with each experience page as a full URL on this page's own origin. */
    function withExperienceUrls(body) {
      var experiences = (body && body.experiences) || [];
      var out = [];
      for (var i = 0; i < experiences.length; i++) {
        var e = experiences[i];
        var item = {
          name: e.name,
          place: e.place,
          category: e.category,
          experience_url: new URL(e.experience_path, window.location.origin).href
        };
        if (typeof e.price_from === "number") {
          item.price_from = e.price_from;
          item.price_unit = e.price_unit;
          item.currency = e.currency;
        }
        out.push(item);
      }
      var answer = { query: body.query, count: out.length, experiences: out };
      if (body.note) answer.note = body.note;
      return answer;
    }

    function execute(input) {
      var q = input && typeof input.query === "string" ? input.query.trim() : "";
      if (!q) {
        return Promise.reject(new Error("`query` is empty. Pass the kind of experience, a place in Norway, or both, in the user's own words (for example «hvalsafari Tromsø»)."));
      }
      var params = new URLSearchParams();
      params.set("q", q);
      var limit = input && input.limit;
      if (typeof limit === "number" && isFinite(limit)) {
        params.set("limit", String(Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit)))));
      }
      params.set("lang", pageLang());
      return fetch(ENDPOINT + "?" + params.toString(), {
        credentials: "same-origin",
        headers: { Accept: "application/json" }
      }).then(function (res) {
        return res.json().then(function (body) {
          if (!res.ok) {
            throw new Error((body && body.message) || ("The search failed (HTTP " + res.status + "). Try again, or use the search box on the page."));
          }
          return withExperienceUrls(body);
        }, function () {
          throw new Error("The search failed (HTTP " + res.status + "). Try again, or use the search box on the page.");
        });
      });
    }

    api.registerTool({
      name: "search_experiences",
      title: "Search experiences in Norway",
      description:
        "Search Opplevagent for experiences in Norway: activities, tours, tastings, museums and other things to do. " +
        "Use when the user wants to find something to do, an activity in or near a place, or an experience by name. " +
        "Pass the user's own words in `query`, in Norwegian or English: a kind of experience, a place or both (for example «hvalsafari Tromsø» or «kayak Bergen»); every word must match. " +
        "Returns up to 10 experiences in the same order as this site's search page, each with name, place, category, the price from in NOK when the experience lists one (with price_unit: per_adult is the adult price, not the lowest price for all ages) and a link to the experience's page on this site. " +
        "Read-only: it books nothing, contacts no provider and returns no e-mail, phone number or address; booking and payment are with the provider, from the experience page. " +
        "Names and prices come from the providers' own listings.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            minLength: 1,
            description: "What the user is looking for: a kind of experience, a place in Norway, an experience name, or a mix, in the user's own words."
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: MAX_LIMIT,
            description: "How many experiences to return, 1 to 10. Default 10."
          }
        },
        required: ["query"],
        additionalProperties: false
      },
      outputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          count: { type: "integer" },
          experiences: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                place: { type: ["string", "null"] },
                category: { type: "string" },
                price_from: { type: "number" },
                price_unit: { type: ["string", "null"] },
                currency: { type: "string", enum: ["NOK"] },
                experience_url: { type: "string" }
              },
              required: ["name", "category", "experience_url"]
            }
          },
          note: { type: "string" }
        },
        required: ["query", "count", "experiences"]
      },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      execute: execute
    });
  } catch (e) { /* no WebMCP here, or it refused the tool: the page is unchanged */ }
})();
