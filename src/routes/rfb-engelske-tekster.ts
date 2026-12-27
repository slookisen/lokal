/**
 * The words of Rett fra Bonden's new look in English (A2A dev-request
 * 2026-12-26-rfb-gamle-sider-nytt-design, N4), behind RFB_ENGELSK_V2_ENABLED
 * (services/rfb-nye-forsider-flags.ts), and the one place the new look asks for
 * its words in either language: tekster(lang).
 *
 * The keys are those of the Norwegian lists (rfb-nye-forsider-tekster.ts,
 * rfb-undersider-tekster.ts, rfb-ai-sjekk.ts). A text that was on the English
 * pages before is written as it was there. rfb-engelske-tekster.test.ts holds
 * every text to the list that is approved word for word; one that waits for
 * approval may stand here while the switch is off in fly.toml.
 *
 * Two parts have no English words, so the English pages do without them: the
 * films, which say what they say in Norwegian, and the panel of «Veien dit»
 * (the button leads to Google Maps, as before).
 */
import { COMPANY_INFO } from "../config/company-info";
import { localizedPath, type Lang } from "../i18n/t";
import type { SELGER_AI_SJEKK_TEXTS, SELGER_PROFILE_REQUEST_TEXTS } from "./rfb-ai-sjekk";
import { I_DRIFT, KJOPER_TEKST, PRODUSENT_TEKST } from "./rfb-nye-forsider-tekster";
import { KART_TEKST, LISTE_TEKST, PROFIL_TEKST, SIDE_TEKST } from "./rfb-undersider-tekster";

/** The languages of the new look. Swedish keeps the look it has. */
export type SideLang = "no" | "en";

/** The same lists with other words in them; a missing or an extra text does not compile. */
type Words<T> = T extends string ? string : { readonly [K in keyof T]: Words<T[K]> };

export const KJOPER_EN: Words<Omit<typeof KJOPER_TEKST, "K12" | "K13">> = {
  K1: "Every light is a producer, a shop or a market.",
  K2: "What are you in the mood for?",
  K3: "Results for {vare} within {km} km of {sted}: {n}.",
  K3_uten_vare: "Results within {km} km of {sted}: {n}.",
  K3_uten_sted: "Results for {vare}: {n}.",
  K4: "Results near {sted}",
  K5: "Show the whole country again",
  K6: "Ask your AI assistant. Find the farmer.",
  K7: "Who makes {vare} near {sted}?",
  K8: "Searching Rett fra Bonden",
  K9: "These match:",
  K10: "The conversation is an illustration. The results are real and were fetched on {dato}.",
  K11: "Being found with us costs nothing. A producer can be part of the answer when they match what you ask for.",
  K14: "There is someone behind every light",
  K16: "Add Rett fra Bonden, and ask the way you usually do.",
  K17: "Connect Rett fra Bonden, and ask the way you usually do.",
  K19: "The pictures are computer-generated and do not show a real farm. The map is built from open elevation data.",
  K20: "No results for “{ord}”. Showing everything near {sted}.",
  deg: "you",
  K21: "Few results near {sted}. Showing all of Norway.",
  K22: "See all results",
  K23: "Stop the animation",
  K24: "Start the animation",
  K25: "Elevation data: U.S. Geological Survey and NOAA, via Terrain Tiles. Coast and borders: Natural Earth",
};

export const PRODUSENT_EN: Words<Omit<typeof PRODUSENT_TEKST, "B5" | "steg">> & { steg: ReadonlyArray<{ nr: string; tittel: string; tekst: string }> } = {
  B1: "See whether your farm is listed",
  B2: "Who sells {vare} near {sted}?",
  B3: { eksempel: "Example", hva: "Opening hours", fra: "Saturday 10:00–14:00", rettet: "corrected to", til: "Saturday 10:00–16:00" },
  B4: {
    eksempel: "Example", hva: "New order",
    varer: [["Honey, 500 g", "2 jars"], ["Eggs, 12", "1 carton"]],
    hentes: "Pickup on Saturday between 11:00 and 13:00", knapp: "Confirm the order",
  },
  B7: "How to take over the profile",
  steg: [
    { nr: "B8", tittel: "Find it.", tekst: "Search for your name. If there is no profile, you can register a new one." },
    { nr: "B9", tittel: "Confirm that it is you.", tekst: "We normally send a 6-digit code to the e-mail address on the profile." },
    { nr: "B10", tittel: "You decide.", tekst: "Edit your products, opening hours and contact details. What you write yourself is never overwritten." },
  ],
  B11: "Which one is yours?",
  B12: { sporsmal: "Who is behind this?", svar: `${COMPANY_INFO.legalName}, org. no. ${COMPANY_INFO.orgNrDisplay}.` },
  B13: { sporsmal: "Where does the information come from?", svar: "Publicly available sources, such as websites and public registers." },
  B14: { sporsmal: "Would you rather not be listed here?", lenke: "Contact us", rest: ", and we will delete the profile." },
  B15: "If you want, customers can order for pickup. You switch it on and off yourself.",
  B16: "Approximate location",
  B17: "Search again",
};

/** Most of these were on the English pages before. */
export const I_DRIFT_EN: Words<typeof I_DRIFT> = {
  ingenKanBetale: "Nobody can pay to get ahead.",
  slikRangererVi: "How we rank",
  tilBordet: "Straight from the farmer to your table.",
  trengerPosisjon: "To show what is near you we need your location — allow it in your browser, or type a place name.",
  ingenResultater: "No results for “{ord}”",
  verifisertAvEier: "Verified by owner",
  nullKroner: "NOK 0",
};

export const KART_EN: Words<typeof KART_TEKST> = {
  seProfilen: "View profile",
  lukk: "Close",
  forrige: "Previous",
  neste: "Next",
  utforsk: "Explore the map",
  utforskHint: "Tap a light to meet the producer. Drag to move the map.",
  sokIKart: "Search for food, place or producer",
  alle: "All",
  inn: "Zoom in",
  ut: "Zoom out",
};

export const PROFIL_EN: Words<typeof PROFIL_TEKST> = {
  ring: "Call",
  skriv: "Send e-mail",
  nettside: "Website",
  veien: "Directions",
  kontaktkort: "Download contact card",
  produkter: "Products",
  omtrent: "The light is roughly where the farm is.",
  omraade: "The light shows the area, not the farm itself.",
  naboene: "The neighbours",
  naboeneUnder: "The nearest producers around {sted}.",
  naboeneTrykk: "Tap a light or a name.",
  bakken: "The land close to the farms: elevation data from Kartverket, via Terrain Tiles, and land cover from © ESA WorldCover 2021, with modified Copernicus Sentinel data (CC BY 4.0)",
};

export const LISTE_EN: Words<typeof LISTE_TEKST> = {
  visFlere: "Show {n} more",
  visBare: "Show only",
  illustrasjon: "Illustration",
};

export const SIDE_EN: Words<typeof SIDE_TEKST> = {
  innhold: "On this page",
  tomt: "No farm light shines here",
};

/** The check on «For producers». On /selger, which is in Norwegian, the texts of rfb-ai-sjekk.ts stand. */
export const SJEKK_EN: Words<Omit<typeof SELGER_AI_SJEKK_TEXTS, "title" | "showCard">> = {
  lede: "Type the name of the farm, the shop or the business.",
  button: "Check",
  loading: "Fetching …",
  cardLead: "This is what an AI assistant gets when someone asks about {navn}:",
  cardFailed: "We could not fetch the card just now. Please try again in a moment.",
  noCard: "AI assistants do not get the card for {navn} from us at the moment. Either it is switched off under “Mine valg” (My choices), or the profile is new and has not been reviewed yet.",
  views: "Page views",
  aiSearch: "In AI searches",
  missingLead: "This is missing:",
  missing: { opening_hours: "opening hours", products: "products", phone: "phone number", description: "description" },
  takeOver: "Take over the profile",
  free: "It is free and takes a couple of minutes.",
  notFound: "We could not find {navn}. Try another spelling. If we still cannot find you, you are probably not listed yet.",
  selfRegister: "Register yourself",
};

export const PROFILFORESPORSEL_EN: Words<typeof SELGER_PROFILE_REQUEST_TEXTS> = { makeProfile: "Let us make the profile for you" };

/** Headings and lines that the English pages had in Norwegian. The Norwegian ones stand in routes/seo.ts. */
export const DELER_EN = {
  bilder: "Pictures",
  finnOss: "Find us",
  sprak: "Languages",
  kontakt: "Contact",
  markedsdager: "Upcoming market days",
  markederUka: "markets this week",
  markeder30: "markets in the next 30 days",
  lokallag: "Local chapters in the network",
  markedsplasser: "Market locations",
  lokallagOgMarkedsplasser: "Local chapters and market locations",
  produsenterINettverket: "Producers in the network",
  antallProdusenter: "producers",
  antallMarkedsplasser: "market locations",
  ingenMedlemmer: "No producers are linked to {navn} yet. If you are a producer and sell through this network, you can add the link from your own profile page.",
  ingenBeskrivelse: "A description of this network will be added soon.",
  norskeTekster: "Some of the producers’ texts are only in Norwegian.",
  vanligeVarer: "Most common here: {varer}.",
  enVerifisert: "1 of the producers is verified, and you can contact them directly, with no middlemen and no ads.",
  flereVerifisert: "{n} of the producers are verified, and you can contact them directly, with no middlemen and no ads.",
  taKontakt: "You can contact all of the producers directly, with no middlemen and no ads.",
  /** The button of public/install-prompt.js, a file of its own: it says this there. */
  hjemskjerm: "Add to home screen",
  nettverk: "Market network",
  salgssted: "Market location",
  bransjeorganisasjon: "Trade association",
  sertifisering: "Certification body",
  samvirke: "Cooperative",
} as const;

/** What «Langs ruten» says when the way, or a producer on it, is not known well enough (services/route-corridor-service.ts says it in Norwegian). */
export const REISE_EN = {
  ingenRute: "We cannot calculate driving routes right now, so we cannot say what lies along the way. Search near a place instead.",
  ukjentSted: "We could not find the place “{sted}”. Try another place name.",
  ikkeSvar: "The route calculation did not answer. Try again in a moment.",
  luftlinje: "We do not have a real driving route here, so this is the straight line between the places, not the road. The order is right, but we give no distance to the route.",
  luftlinjeKvote: "We have used up this month’s quota for route calculation, so this is the straight line between the places, not the road. The order is right, but we give no distance to the route. Real driving routes will be back at the start of next month.",
  bareOmtrent: "None of the places along this route are located precisely enough for us to say how far from the road they are. Below we show which places along the route have something to offer.",
} as const;

/** The goods in the day's conversation (config/rfb-samtale-eksempler.ts), as they stand in K7 and B2. */
export const VARER_EN: Readonly<Record<string, string>> = {
  ost: "cheese", honning: "honey", "brød": "bread", eplemost: "apple juice", spekemat: "cured meat", "syltetøy": "jam",
};

const NO = { K: KJOPER_TEKST, B: PRODUSENT_TEKST, I: I_DRIFT, KART: KART_TEKST, P: PROFIL_TEKST, L: LISTE_TEKST, S: SIDE_TEKST };
const EN = { K: KJOPER_EN, B: PRODUSENT_EN, I: I_DRIFT_EN, KART: KART_EN, P: PROFIL_EN, L: LISTE_EN, S: SIDE_EN };

export type Tekster = typeof EN;
export function tekster(lang: SideLang = "no"): Tekster {
  return lang === "en" ? EN : NO;
}

/** An address on this site, in the page's language. */
export const adresse = (path: string, lang: SideLang = "no"): string => localizedPath(path, lang as Lang);
