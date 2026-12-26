// rfb-paraply-email-domains.ts — the curated umbrella/trade-association
// e-mail domains (RFB). A leaf module (no imports) so that both the verifier
// (agents/lokal-agent-verifier.ts, which re-exports it under the same name)
// and the outreach_ready_pool VIEW built in database/init.ts can read the
// SAME list without an import cycle. See the doc comment on the re-export in
// lokal-agent-verifier.ts for what the list is for.
export const RFB_PARAPLY_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "hanen.no",
  "bondensmarked.no",
  "bondensmarkedtroms.no",
  "bondesmarked.no",
  "rekonorge.no",
  "rekoring.no",
  "reko.no",
  "mathallenoslo.no",
  "matarena.no",
  "smakfravest.no",
  "osteloypa.no",
]);
