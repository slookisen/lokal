// Searches we wrote ourselves: the examples in the agent cards, the MCP tool texts, the API description, the
// guides, the README and the ChatGPT app's test cases. Assistants, crawlers and reviewers send them back word
// for word, and they are then stored like any other search. Nobody asked them, so the owner report and the
// profile never show them as something people asked for (services/searched-terms-rule.ts, A2A dev-request
// 2026-12-15-produsentloftet-p3, F2 rule 5).
//
// Write a new example here too. owner-monthly-report-job.test.ts reads the two agent cards, lokal_search's
// query text, the guide, brand-entities.ts, mcp-server/manifest.json, custom-gpt-instructions.md and
// SETUP-GUIDE.md, and fails when one of their examples is missing; the other places below are not read. The same words typed by a person cannot be told from the
// example and are left out with it. Only the whole text counts: «fersk honning Trondheim» is a person's search.

import { CONVERSATION_EXAMPLES } from "./rfb-samtale-eksempler";

export const RFB_EXAMPLE_QUERIES: readonly string[] = [
  // services/marketplace-registry.ts, the agent card
  "Find organic vegetable farms near Oslo",
  "finn ferske grønnsaker i Bergen",
  "fresh fish suppliers Tromsø",
  "Register my organic farm in Bergen",
  "registrer en gård i Oslo",
  "cheese producers with pickup in Oslo",
  "finn honning med levering nær Trondheim",
  // routes/a2a.ts, the extended card and the answers to a message without a food query
  "Which farms near Trondheim sell honey, and how do I contact them?",
  "Find farms near Oslo",
  "finn grønnsaker i Bergen",
  "honning i Oslo",
  "honey in Oslo",
  // routes/mcp.ts, lokal_search
  "vegetables near Oslo",
  "Bjørndal Gård",
  "honey Trondheim",
  "bryggeri i Agder",
  "drikkesteder",
  "vingård",
  "cideri",
  "Bjørndal Gård Oppdal",
  "beefburger pris",
  "ost Trondheim",
  // mcp/server.ts, the local MCP server
  "fresh vegetables near Grünerløkka",
  "honey Oslo",
  "local eggs",
  // routes/rfb-webmcp.ts
  "honning Trondheim",
  "lamb near Voss",
  // routes/discovery.ts, llms.txt
  "honning Oslo",
  // i18n/locales, the first step on the older front page («økologisk kjøtt» names no place and is an ordinary search)
  "grønnsaker i Oslo",
  "vegetables in Oslo",
  // SETUP-GUIDE.md
  "finn lokal honning i Oslo",
  "Finn ferske grønnsaker nær Grünerløkka i Oslo",
  "finn lokal mat i Bergen",
  // mcp-server/manifest.json
  "Hvor finner jeg fersk honning i Oslo?",
  "organic vegetables near Grunerloekka",
  "gaardsbutikker i Lofoten",
  // custom-gpt-instructions.md, the conversation starters
  "Finn lokalprodusert mat nær meg",
  "Økologisk honning i Oslo",
  "Hvor kan jeg kjøpe fersk fisk i Bergen?",
  "Vis meg gårdsbutikker i Trøndelag",
  // routes/rfb-nye-forsider-tekster.ts, the films (the day's conversation on the front page is added below)
  "Hvem lager ost nær Undredal?",
  "Hvem selger honning nær Melhus?",
  // routes/seo.ts, /teknologi and /guide-mat-ai in both languages
  "vegetables oslo",
  "grønnsaker oslo",
  "Find honey in Bergen",
  "Find lamb in Trondheim",
  "Finn økologisk honning i Bergen",
  "Finn lammekjøtt i Trondheim",
  "Find vegetables near Bergen",
  "What does Bjørndal Gård sell, and how much does it cost?",
  "Which farmers sell at Bondens marked in Oslo, and when is the next market day?",
  "Where can I buy honey near Trondheim?",
  "Add two jars of honey from that producer to my cart",
  "Finn grønnsaker nær Bergen",
  "Hva selger Bjørndal Gård, og hva koster det?",
  "Hvilke bønder selger på Bondens marked i Oslo, og når er neste markedsdag?",
  "Hvor kan jeg kjøpe honning nær Trondheim?",
  "Legg to glass honning fra den produsenten i handlekurven min",
  // config/brand-entities.ts
  "Which farms in Innlandet sell lamb?",
  "What organic cheese producers are there in Norway?",
  "Where can I buy reindeer meat in Finnmark?",
  // openapi.yaml and README.md
  "økologisk ost nær Bergen",
  "organic vegetables near Oslo",
  "Find cheese near Bergen",
  "Finn økologiske grønnsaker nær Oslo som leverer hjem",
  "Which dairy farms in Rogaland sell raw milk directly to consumers?",
  "Compare three honey producers in Innlandet — who ships nationwide?",
  // chatgpt-app-submission.json, the test cases a reviewer runs
  "Find a farm in Vestfold with raw honey",
  "Where can I buy stockfish in Lofoten?",
  ...CONVERSATION_EXAMPLES.map((e) => `Hvem lager ${e.goods} nær ${e.place}?`),
];

/** Capitals, spaces, quotation marks around the text and the mark that ends it make no other question. */
const exampleKey = (text: string): string =>
  text.normalize("NFC").toLowerCase().replace(/\s+/g, " ").replace(/^[\s"'«»“”‘’]+|[\s"'«»“”‘’.?!]+$/g, "");

const KEYS: ReadonlySet<string> = new Set(RFB_EXAMPLE_QUERIES.map(exampleKey));

/** Is all of `text` one of our own examples? */
export const isRfbExampleQuery = (text: string): boolean => KEYS.has(exampleKey(text));
