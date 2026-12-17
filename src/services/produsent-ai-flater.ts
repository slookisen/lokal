/**
 * produsent-ai-flater.ts — «Produsentløftet» P5 (A2A dev-request
 * 2026-12-15-produsentloftet-p5-ai-flatene-svarer-produsenter): what an AI
 * assistant can read when a PRODUCER asks «how do I get found?».
 *
 * Three switches, all off by default. With a switch off the surface it
 * controls is byte-identical to before.
 *
 *   PRODUSENT_AI_SVAR_ENABLED   the section for producers in /llms.txt (T13,
 *                               both sites) and the plain-language description
 *                               of the agent card's `register-food-agent`
 *                               skill (P5-3).
 *   PRODUSENT_INSTRUKS_ENABLED  the addition to the server instructions an
 *                               assistant gets from `initialize` (T14, both
 *                               sites). On its own switch because the
 *                               instructions are part of the contract the
 *                               ChatGPT and Claude reviews have stored
 *                               (rfb-mcp-contract-freeze.test.ts,
 *                               opplevagent-mcp-contract-freeze.test.ts):
 *                               switch it on only after the portals have been
 *                               checked (AK5).
 *   PRODUSENTGUIDER_ENABLED     the guide pages (routes/produsentguider.ts).
 *
 * The texts are Daniel's draft (A2A marketing-drafts/
 * 2026-12-15-produsentloftet-tekstutkast.md, T13 and T14), word for word where
 * the draft has a text. They are NOT approved yet. The Opplevagent section of
 * /llms.txt and the agent-card description were written during the build (the
 * draft says «tilsvarende» / «vanlig språk») and need the same approval.
 *
 * Rules the texts keep (the draft's «Regler for alle tekstene»): no promise of
 * placement, sales or «øverst»; «free» is about being listed, being found and
 * taking over the profile.
 */

function flagOn(value: string | undefined): boolean {
  const v = (value || "").trim().toLowerCase();
  return v === "true" || v === "1";
}

/** PRODUSENT_AI_SVAR_ENABLED: "1" or "true" (any case, trimmed) = on; anything else = off. */
export function isProdusentAiSvarEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return flagOn(env.PRODUSENT_AI_SVAR_ENABLED);
}

/** PRODUSENT_INSTRUKS_ENABLED: "1" or "true" (any case, trimmed) = on; anything else = off. */
export function isProdusentInstruksEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return flagOn(env.PRODUSENT_INSTRUKS_ENABLED);
}

/** PRODUSENTGUIDER_ENABLED: "1" or "true" (any case, trimmed) = on; anything else = off. */
export function isProdusentguiderEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return flagOn(env.PRODUSENTGUIDER_ENABLED);
}

// ─── T14: the addition to the server instructions ───────────────────────────
// English, as the rest of the instructions. The addresses are the production
// ones on purpose: an assistant passes them on to a person.

export const RFB_MCP_PRODUCER_INSTRUCTIONS =
  "Being listed on Rett fra Bonden is free for producers, and no producer can pay for placement. When the user is " +
  "a producer or seller who asks how to be found by AI assistants, how to get listed, or for help with visibility: " +
  "check with lokal_search whether they are listed. If they are, say that they can take over the profile for free " +
  "at https://rettfrabonden.com/selger and correct products, opening hours and contact details there. If they are " +
  "not, say that they can register for free at the same address. Do not promise a ranking, customers or sales. " +
  "Rett fra Bonden runs no advertising and no campaigns.";

/**
 * The draft's text for Opplevagent, word for word. NOT used: it tells every
 * listed provider that they can take over their profile, and today that way
 * in exists only for producers with farm sales and visits (the claim links
 * are on the gårdssalg pages and on /for-tilbydere/finn, which searches
 * gårdssalg producers only). Kept so the test and Daniel can see the one
 * sentence that was changed.
 */
export const OPPLEVAGENT_MCP_PRODUCER_INSTRUCTIONS_DRAFT =
  "Being listed on Opplevagent is free for providers, and no provider can pay for placement. When the user is a " +
  "provider who asks how to be found by AI assistants or how to get listed: check with discover_experiences or " +
  "discover_gardssalg whether they are listed. If they are, say that they can take over the profile for free from " +
  "https://opplevagent.no/for-tilbydere. If they are not, point them to the same page. Do not promise a ranking, " +
  "guests or sales.";

/** The draft with the sentence about taking over narrowed to what the service offers today. */
export const OPPLEVAGENT_MCP_PRODUCER_INSTRUCTIONS =
  "Being listed on Opplevagent is free for providers, and no provider can pay for placement. When the user is a " +
  "provider who asks how to be found by AI assistants or how to get listed: check with discover_experiences or " +
  "discover_gardssalg whether they are listed. If discover_gardssalg lists them, say that they can take over the " +
  "profile for free from https://opplevagent.no/for-tilbydere. Otherwise, point them to the same page. Do not " +
  "promise a ranking, guests or sales.";

/**
 * The instructions with the producer addition after them, while
 * PRODUSENT_INSTRUKS_ENABLED is on; `base` itself, the same string, while it
 * is off. Nothing in `base` is changed: the sentence that says the service
 * sends no marketing stays where it is (AK2).
 */
export function withProducerInstructions(
  base: string,
  site: "rfb" | "opplevagent",
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!isProdusentInstruksEnabled(env)) return base;
  return `${base} ${site === "rfb" ? RFB_MCP_PRODUCER_INSTRUCTIONS : OPPLEVAGENT_MCP_PRODUCER_INSTRUCTIONS}`;
}

// ─── T13: the section for producers in /llms.txt ────────────────────────────

/**
 * `guideLines` is the list of guides (routes/produsentguider.ts,
 * guideLlmsLines): "" while PRODUSENTGUIDER_ENABLED is off. Under the
 * Norwegian paragraph when the section is on; a section of its own when only
 * the guides are on, so the guides are in /llms.txt whenever they exist.
 */
function guideListUnderSection(guideLines: string | undefined): string {
  return guideLines ? `\nGuider:\n${guideLines}\n` : "";
}
function guidesOnlyLlmsSection(heading: string, guideLines: string | undefined): string {
  return guideLines ? `## ${heading}\n\n${guideLines}\n\n` : "";
}

/**
 * Rett fra Bonden, Norwegian then English (T13, word for word with the
 * production address as `baseUrl`). "" while PRODUSENT_AI_SVAR_ENABLED is
 * off. The last sentence points to «For produsenter» and is left out while
 * that page is switched off, so the file never links to a 404.
 */
export function rfbProducerLlmsSection(
  baseUrl: string,
  opts: { forProdusenterPage: boolean; guideLines?: string },
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!isProdusentAiSvarEnabled(env)) return guidesOnlyLlmsSection("Guider for produsenter", opts.guideLines);
  const howNo = opts.forProdusenterPage ? ` Slik fungerer det: ${baseUrl}/for-produsenter` : "";
  const howEn = opts.forProdusenterPage ? ` How it works: ${baseUrl}/for-produsenter` : "";
  return `## For produsenter

Selger du lokal mat i Norge? Det er gratis å stå oppført på Rett fra Bonden, og ingen kan betale for plassering. De fleste produsenter står oppført allerede. Sjekk om du er med, og ta over profilen, på ${baseUrl}/selger. Står du ikke oppført, registrerer du deg samme sted.${howNo}
${guideListUnderSection(opts.guideLines)}
## For producers

Do you sell local food in Norway? Being listed on Rett fra Bonden is free, and no producer can pay for placement. Most producers are listed already. Check whether you are, and take over your profile, at ${baseUrl}/selger. If you are not listed, register at the same address.${howEn}

`;
}

/**
 * Opplevagent. The draft says «tilsvarende del med
 * https://opplevagent.no/for-tilbydere»; this text was written during the
 * build. It does not say «most are listed already» (not known for
 * experiences), and it says who can take over a profile today: places with
 * farm sales and visits, the ones /for-tilbydere is written for.
 */
export function opplevagentProviderLlmsSection(
  baseUrl: string,
  opts: { guideLines?: string } = {},
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!isProdusentAiSvarEnabled(env)) return guidesOnlyLlmsSection("Guider for tilbydere", opts.guideLines);
  return `## For tilbydere

Tilbyr du opplevelser, smaking eller gårdssalg i Norge? Det er gratis å stå oppført på Opplevagent, og ingen kan betale for plassering. Har du bryggeri, sideri, gårdsutsalg eller et annet besøkssted, kan du sjekke om du står oppført og ta over profilen på ${baseUrl}/for-tilbydere.
${guideListUnderSection(opts.guideLines)}
## For providers

Do you offer experiences, tastings or farm sales in Norway? Being listed on Opplevagent is free, and no provider can pay for placement. If you run a brewery, a cidery, a farm shop or another place to visit, you can check whether you are listed and take over your profile at ${baseUrl}/for-tilbydere (in Norwegian).

`;
}

// ─── P5-3: the agent card's `register-food-agent` skill ─────────────────────

/**
 * Plain language: who it is for, that it is free, and where. Used by both
 * agent cards while PRODUSENT_AI_SVAR_ENABLED is on; `current` (the text the
 * card has today) while it is off.
 */
export function registerSkillDescription(
  current: string,
  baseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!isProdusentAiSvarEnabled(env)) return current;
  return (
    "For farms, farm shops and other small food producers in Norway. Being listed on Rett fra Bonden is free, " +
    "and no producer can pay for placement. Many producers are listed already: check whether you are, take over " +
    `your profile or register a new one at ${baseUrl}/selger. ` +
    "For gårder, gårdsbutikker og andre små matprodusenter i Norge: det er gratis å stå oppført, og du tar over " +
    `eller registrerer profilen på ${baseUrl}/selger.`
  );
}

/** The one-line version for the skills table in the agent-discovery Markdown. */
export function registerSkillTableLine(current: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!isProdusentAiSvarEnabled(env)) return current;
  return "For producers: get listed or take over your profile, free of charge";
}
