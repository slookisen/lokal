/*
 * rfb-webmcp-sok.js — Rett fra Bonden's WebMCP search tool (front page and /sok).
 *
 * A2A dev-request 2026-12-21-webmcp-forsok-leseverktoy-for-sok-paa-nettsidene
 * (S2). Served only while RFB_WEBMCP_ENABLED is on (services/webmcp-flags.ts),
 * after /webmcp.js (src/webmcp/webmcp.js), which does the registering; this file only describes the
 * tool. One read-only tool: the site's own producer search, the same
 * producers in the same order as the search page (GET /api/webmcp/rfb/sok,
 * routes/rfb-webmcp.ts). No e-mail, phone or address in the answer; no
 * conversation with a producer is opened.
 */
(function () {
  "use strict";
  try {
    var api = window.LokalWebMcp;
    if (!api || typeof api.registerTool !== "function") return;

    var ENDPOINT = "/api/webmcp/rfb/sok";
    var MAX_LIMIT = 10;

    function pageLang() {
      try {
        var l = String((document.documentElement && document.documentElement.lang) || "").toLowerCase();
        return l.indexOf("en") === 0 ? "en" : "no";
      } catch (e) { return "no"; }
    }

    /** The answer with each profile as a full URL on this page's own origin. */
    function withProfileUrls(body) {
      var producers = (body && body.producers) || [];
      var out = [];
      for (var i = 0; i < producers.length; i++) {
        var p = producers[i];
        out.push({
          name: p.name,
          place: p.place,
          products: p.products,
          categories: p.categories,
          category_match_only: p.category_match_only,
          profile_url: new URL(p.profile_path, window.location.origin).href
        });
      }
      var answer = { query: body.query, count: out.length, producers: out };
      var markets = (body && body.markets) || [];
      if (markets.length) {
        answer.markets = markets.map(function (m) {
          return { name: m.name, place: m.place, next_market_day: m.next_market_day, profile_url: new URL(m.profile_path, window.location.origin).href };
        });
      }
      if (body.note) answer.note = body.note;
      return answer;
    }

    function execute(input) {
      var q = input && typeof input.query === "string" ? input.query.trim() : "";
      if (!q) {
        return Promise.reject(new Error("`query` is empty. Pass what the user is looking for, a place, or both, in the user's own words (for example «honning Trondheim»)."));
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
          return withProfileUrls(body);
        }, function () {
          throw new Error("The search failed (HTTP " + res.status + "). Try again, or use the search box on the page.");
        });
      });
    }

    api.registerTool({
      name: "search_producers",
      title: "Search local food producers",
      description:
        "Search Rett fra Bonden for small-scale food producers in Norway: farms, farm shops and other local producers. " +
        "Use when the user wants to find who sells a food product, who is near a place, or a producer by name. " +
        "Pass the user's own words in `query`, in Norwegian or English: a product, a place or both (for example «honning Trondheim» or «lamb near Voss»). " +
        "Returns up to 10 producers in the same order as this site's search page, each with name, place, listed products, categories and a link to the producer's profile on this site. " +
        "A producer with category_match_only=true is listed only for its broad category, so the user should ask that producer whether they sell the product. " +
        "Read-only: it contacts no producer and returns no e-mail, phone number or address; the profile page has the contact details. " +
        "Product names come from the producers' own profiles.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            minLength: 1,
            description: "What the user is looking for: a product, a place in Norway, a producer name, or a mix, in the user's own words."
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: MAX_LIMIT,
            description: "How many producers to return, 1 to 10. Default 10."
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
          producers: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                place: { type: ["string", "null"] },
                products: { type: "array", items: { type: "string" } },
                categories: { type: "array", items: { type: "string" } },
                category_match_only: { type: "boolean" },
                profile_url: { type: "string" }
              },
              required: ["name", "products", "category_match_only", "profile_url"]
            }
          },
          markets: {
            type: "array",
            description: "Only when the query names a market, for example «Bondens marked Oslo».",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                place: { type: ["string", "null"] },
                next_market_day: { type: ["string", "null"] },
                profile_url: { type: "string" }
              },
              required: ["name", "profile_url"]
            }
          },
          note: { type: "string" }
        },
        required: ["query", "count", "producers"]
      },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
      execute: execute
    });
  } catch (e) { /* no WebMCP here, or it refused the tool: the page is unchanged */ }
})();
