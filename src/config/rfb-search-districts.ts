// ─── Districts in Rett fra Bonden's search ────────────────────────────────
//
// A2A dev-request 2026-12-25-rfb-fylke-fra-postregisteret-og-fylkessok, part 3.
// Districts people name when they look for food («lokalmat Toten»). None is a
// kommune or a poststed, so the search took them for producer names
// («gårdsbutikk Hadeland» gave farm shops in Rogaland), or the place lookup
// found something else («Sogn» in Oslo, one producer's farm for «Helgeland»).
//
// A circle, because a district has no register of its towns: the middle and the
// radius that covers it, set by hand from Kartverket's map (whole tenths of a
// degree or finer). It bounds a search and nothing else; it is never shown as
// a producer's position.
//
// Left out: names that are also everyday words («Lista», «Land»), and names of
// two places far apart («Rolvsøya»).

export interface RfbSearchDistrict {
  name: string;
  aliases?: readonly string[];
  lat: number;
  lng: number;
  radiusKm: number;
}

export const RFB_SEARCH_DISTRICTS: readonly RfbSearchDistrict[] = [
  // Østlandet
  { name: "Toten", lat: 60.67, lng: 10.8, radiusKm: 30 },
  { name: "Hadeland", lat: 60.37, lng: 10.53, radiusKm: 28 },
  { name: "Romerike", aliases: ["Øvre Romerike", "Nedre Romerike"], lat: 60.08, lng: 11.25, radiusKm: 38 },
  { name: "Follo", lat: 59.72, lng: 10.8, radiusKm: 20 },
  { name: "Hurum", lat: 59.62, lng: 10.5, radiusKm: 17 },
  { name: "Numedal", lat: 60.05, lng: 9.2, radiusKm: 50 },
  { name: "Grenland", lat: 59.15, lng: 9.65, radiusKm: 22 },
  { name: "Sauherad", lat: 59.43, lng: 9.3, radiusKm: 18 },
  { name: "Valdres", lat: 61.05, lng: 9.05, radiusKm: 45 },
  { name: "Gudbrandsdalen", aliases: ["Gudbrandsdal"], lat: 61.6, lng: 9.85, radiusKm: 75 },
  { name: "Hedmarken", aliases: ["Hedemarken"], lat: 60.82, lng: 11.1, radiusKm: 32 },
  { name: "Helgøya", lat: 60.73, lng: 11.0, radiusKm: 12 },
  { name: "Østerdalen", aliases: ["Østerdal"], lat: 61.6, lng: 11.1, radiusKm: 90 },
  { name: "Solør", lat: 60.5, lng: 11.95, radiusKm: 38 },
  { name: "Finnskogen", lat: 60.6, lng: 12.3, radiusKm: 35 },
  { name: "Eiker", lat: 59.77, lng: 9.9, radiusKm: 20 },
  { name: "Vest-Telemark", lat: 59.45, lng: 8.3, radiusKm: 45 },
  { name: "Glåmdalen", lat: 60.35, lng: 12.0, radiusKm: 45 },
  // Sørlandet and Vestlandet
  { name: "Dalane", lat: 58.5, lng: 6.2, radiusKm: 30 },
  { name: "Ryfylke", lat: 59.2, lng: 6.3, radiusKm: 45 },
  { name: "Haugalandet", lat: 59.45, lng: 5.5, radiusKm: 35 },
  { name: "Hardanger", lat: 60.3, lng: 6.6, radiusKm: 45 },
  { name: "Sunnhordland", lat: 59.85, lng: 5.55, radiusKm: 40 },
  { name: "Nordhordland", lat: 60.65, lng: 5.35, radiusKm: 35 },
  { name: "Sotra", lat: 60.3, lng: 5.05, radiusKm: 20 },
  { name: "Midhordland", aliases: ["Midthordland"], lat: 60.25, lng: 5.45, radiusKm: 30 },
  { name: "Sogn", aliases: ["Indre Sogn", "Ytre Sogn"], lat: 61.15, lng: 7.0, radiusKm: 65 },
  { name: "Nordfjord", lat: 61.87, lng: 6.0, radiusKm: 50 },
  { name: "Kandal", lat: 61.67, lng: 6.38, radiusKm: 25 },
  // Midt-Norge and Nord-Norge
  { name: "Fosen", lat: 63.85, lng: 10.1, radiusKm: 55 },
  { name: "Orkdalen", lat: 63.2, lng: 9.8, radiusKm: 35 },
  { name: "Gauldalen", lat: 63.0, lng: 10.6, radiusKm: 45 },
  { name: "Innherred", lat: 63.87, lng: 11.4, radiusKm: 40 },
  { name: "Namdalen", aliases: ["Namdal", "Ytre Namdal", "Indre Namdal"], lat: 64.55, lng: 12.0, radiusKm: 75 },
  { name: "Helgeland", lat: 65.95, lng: 13.3, radiusKm: 110 },
  { name: "Salten", lat: 67.3, lng: 15.0, radiusKm: 70 },
  { name: "Ofoten", lat: 68.4, lng: 17.2, radiusKm: 50 },
  { name: "Gimsøy", aliases: ["Gimsøya"], lat: 68.3, lng: 14.2, radiusKm: 20 },
  // City areas: the names of config/norway-search-areas.ts, as the city's surroundings
  { name: "Osloområdet", aliases: ["Stor-Oslo"], lat: 59.91, lng: 10.75, radiusKm: 30 },
  { name: "Bergensområdet", aliases: ["Bergenområdet", "Stor-Bergen"], lat: 60.39, lng: 5.32, radiusKm: 35 },
  { name: "Stavangerregionen", aliases: ["Stavangerområdet", "Nord-Jæren", "Stor-Stavanger"], lat: 58.93, lng: 5.73, radiusKm: 25 },
  { name: "Trondheimsområdet", aliases: ["Trondheimområdet", "Stor-Trondheim"], lat: 63.4, lng: 10.4, radiusKm: 40 },
];
