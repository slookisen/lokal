// The questions the conversation on Rett fra Bonden's new front page can show (A2A dev-request
// 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, S2). One a day, in a fixed round, and the answer is
// today's real hits for that question (services/rfb-samtale.ts): no producer is named here.
//
// A question belongs here when it reads well as «Hvem lager {vare} nær {sted}?» and several producers near the
// place list the goods. One without at least two hits on the day is passed over for the next.

export interface ConversationExample {
  id: string;
  /** The goods, as in the sentence and as the search words. */
  goods: string;
  place: string;
  lat: number;
  lng: number;
}

export const CONVERSATION_EXAMPLES: readonly ConversationExample[] = [
  { id: "ost-aurland", goods: "ost", place: "Aurland", lat: 60.905, lng: 7.187 },
  { id: "honning-melhus", goods: "honning", place: "Melhus", lat: 63.286, lng: 10.278 },
  { id: "brod-drammen", goods: "brød", place: "Drammen", lat: 59.744, lng: 10.204 },
  { id: "eplemost-odda", goods: "eplemost", place: "Odda", lat: 60.069, lng: 6.546 },
  { id: "honning-kristiansand", goods: "honning", place: "Kristiansand", lat: 58.159, lng: 8.018 },
  { id: "ost-svolvaer", goods: "ost", place: "Svolvær", lat: 68.234, lng: 14.568 },
  { id: "spekemat-otta", goods: "spekemat", place: "Otta", lat: 61.772, lng: 9.537 },
  { id: "brod-tromso", goods: "brød", place: "Tromsø", lat: 69.649, lng: 18.956 },
  { id: "ost-trondheim", goods: "ost", place: "Trondheim", lat: 63.431, lng: 10.395 },
  { id: "honning-hamar", goods: "honning", place: "Hamar", lat: 60.794, lng: 11.068 },
  { id: "syltetoy-lillehammer", goods: "syltetøy", place: "Lillehammer", lat: 61.115, lng: 10.466 },
];
