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

// Parts of a town (PR-78, moved here 2026-12-25). geocodingService.geocode() answers with the point and the radius,
// and the search reads the name as a place («bakeri Furuset», «lokalmat Tøyen»), not as a producer or a product.
//
// Hand-kept because Kartverket's place register, asked for the name alone, answers with another place: the island
// Greenland for «Grønland», a hamlet in Nordland for «Vika», a farm in Lier for «Oppsal», and nothing for «Godvik».
// The points are the register's own with the kommune given.
//
// Left out: names shared with a place of the same size («Hasle», «Hoff», «Eidsvåg», «Skjold»), and «Kvadraturen» and
// «Bryggen», which more than one town has. «Roa» is the poststed in Lunner, not Røa typed without ø.
export const RFB_TOWN_PARTS: readonly RfbSearchDistrict[] = [
  // Oslo
  { name: "Oppsal", lat: 59.886, lng: 10.879, radiusKm: 4 },
  { name: "Bøler", aliases: ["boler"], lat: 59.881, lng: 10.864, radiusKm: 4 },
  { name: "Manglerud", lat: 59.890, lng: 10.845, radiusKm: 4 },
  { name: "Grünerløkka", aliases: ["grunerlokka"], lat: 59.923, lng: 10.760, radiusKm: 3 },
  { name: "Vålerenga", aliases: ["valerenga"], lat: 59.910, lng: 10.778, radiusKm: 3 },
  { name: "Tøyen", aliases: ["toyen"], lat: 59.917, lng: 10.769, radiusKm: 3 },
  { name: "Sagene", lat: 59.937, lng: 10.760, radiusKm: 3 },
  { name: "Frogner", lat: 59.924, lng: 10.706, radiusKm: 4 },
  { name: "Majorstuen", lat: 59.928, lng: 10.715, radiusKm: 3 },
  { name: "Bjørvika", aliases: ["bjorvika"], lat: 59.907, lng: 10.755, radiusKm: 2 },
  { name: "Bislett", lat: 59.925, lng: 10.738, radiusKm: 2 },
  { name: "St. Hanshaugen", aliases: ["st-hanshaugen", "st hanshaugen", "sankthanshaugen"], lat: 59.929, lng: 10.737, radiusKm: 3 },
  { name: "Torshov", lat: 59.940, lng: 10.760, radiusKm: 3 },
  { name: "Sinsen", lat: 59.943, lng: 10.785, radiusKm: 3 },
  { name: "Carl Berner", lat: 59.927, lng: 10.789, radiusKm: 3 },
  { name: "Ekeberg", lat: 59.890, lng: 10.770, radiusKm: 4 },
  { name: "Holmlia", lat: 59.838, lng: 10.799, radiusKm: 4 },
  { name: "Mortensrud", lat: 59.842, lng: 10.836, radiusKm: 4 },
  { name: "Bjørndal", aliases: ["bjorndal"], lat: 59.823, lng: 10.829, radiusKm: 4 },
  { name: "Tveita", lat: 59.916, lng: 10.864, radiusKm: 3 },
  { name: "Furuset", lat: 59.940, lng: 10.901, radiusKm: 4 },
  { name: "Lambertseter", lat: 59.871, lng: 10.806, radiusKm: 4 },
  { name: "Linderud", lat: 59.951, lng: 10.840, radiusKm: 4 },
  { name: "Romsås", aliases: ["romsas"], lat: 59.963, lng: 10.886, radiusKm: 5 },
  { name: "Nydalen", lat: 59.948, lng: 10.762, radiusKm: 4 },
  { name: "Storo", lat: 59.946, lng: 10.776, radiusKm: 3 },
  { name: "Bryn", lat: 59.913, lng: 10.819, radiusKm: 3 },
  { name: "Skøyen", aliases: ["skoyen"], lat: 59.923, lng: 10.677, radiusKm: 4 },
  { name: "Smestad", lat: 59.939, lng: 10.667, radiusKm: 4 },
  { name: "Røa", lat: 59.948, lng: 10.642, radiusKm: 4 },
  { name: "Grønland", aliases: ["gronland"], lat: 59.912, lng: 10.763, radiusKm: 2 },
  { name: "Vika", lat: 59.914, lng: 10.732, radiusKm: 2 },
  { name: "Kampen", lat: 59.913, lng: 10.780, radiusKm: 2 },
  { name: "Ensjø", aliases: ["ensjo"], lat: 59.913, lng: 10.789, radiusKm: 3 },
  { name: "Helsfyr", lat: 59.913, lng: 10.802, radiusKm: 3 },
  { name: "Sørenga", aliases: ["sorenga"], lat: 59.901, lng: 10.751, radiusKm: 2 },
  { name: "Holmenkollen", lat: 59.960, lng: 10.664, radiusKm: 4 },
  { name: "Lilleaker", lat: 59.921, lng: 10.635, radiusKm: 3 },
  { name: "Årvoll", aliases: ["arvoll"], lat: 59.946, lng: 10.815, radiusKm: 3 },
  { name: "Nordstrand", lat: 59.874, lng: 10.812, radiusKm: 4 },
  { name: "Alnabru", lat: 59.929, lng: 10.838, radiusKm: 3 },
  { name: "Youngstorget", lat: 59.914, lng: 10.749, radiusKm: 2 },
  { name: "Birkelunden", lat: 59.926, lng: 10.760, radiusKm: 2 },
  { name: "Vulkan", lat: 59.923, lng: 10.752, radiusKm: 2 },
  // Bergen
  { name: "Fyllingsdalen", lat: 60.358, lng: 5.265, radiusKm: 5 },
  { name: "Sandviken", lat: 60.412, lng: 5.314, radiusKm: 4 },
  { name: "Åsane", aliases: ["asane"], lat: 60.460, lng: 5.327, radiusKm: 6 },
  { name: "Laksevåg", aliases: ["laksevag"], lat: 60.382, lng: 5.270, radiusKm: 5 },
  { name: "Loddefjord", lat: 60.350, lng: 5.183, radiusKm: 5 },
  { name: "Nesttun", lat: 60.317, lng: 5.358, radiusKm: 5 },
  { name: "Arna", lat: 60.421, lng: 5.480, radiusKm: 6 },
  { name: "Paradis (Bergen)", lat: 60.357, lng: 5.336, radiusKm: 4 },
  { name: "Godvik", lat: 60.379, lng: 5.198, radiusKm: 4 },
  { name: "Danmarks plass", aliases: ["danmarksplass"], lat: 60.377, lng: 5.339, radiusKm: 3 },
  { name: "Lagunen", lat: 60.297, lng: 5.331, radiusKm: 4 },
  { name: "Rådal", aliases: ["radal"], lat: 60.297, lng: 5.331, radiusKm: 4 },
  { name: "Mjølkeråen", aliases: ["mjolkeraen"], lat: 60.490, lng: 5.268, radiusKm: 4 },
  { name: "Olsvik", lat: 60.386, lng: 5.212, radiusKm: 4 },
  { name: "Sandsli", lat: 60.295, lng: 5.284, radiusKm: 4 },
  // Trondheim
  { name: "Sluppen", lat: 63.398, lng: 10.391, radiusKm: 4 },
  { name: "Lade", lat: 63.452, lng: 10.444, radiusKm: 5 },
  { name: "Heimdal", lat: 63.355, lng: 10.341, radiusKm: 5 },
  { name: "Singsaker", lat: 63.428, lng: 10.412, radiusKm: 3 },
  { name: "Ila", lat: 63.434, lng: 10.366, radiusKm: 3 },
  { name: "Lerkendal", lat: 63.412, lng: 10.408, radiusKm: 3 },
  { name: "City Syd", lat: 63.361, lng: 10.376, radiusKm: 4 },
  { name: "Midtbyen", lat: 63.431, lng: 10.397, radiusKm: 3 },
  { name: "Solsiden", lat: 63.435, lng: 10.412, radiusKm: 3 },
  { name: "Flatåsen", aliases: ["flatasen"], lat: 63.375, lng: 10.342, radiusKm: 4 },
  { name: "Jakobsli", lat: 63.413, lng: 10.501, radiusKm: 4 },
  // Stavanger
  { name: "Madla", lat: 58.953, lng: 5.671, radiusKm: 5 },
  { name: "Storhaug", lat: 58.972, lng: 5.751, radiusKm: 3 },
  { name: "Hillevåg", aliases: ["hillevag"], lat: 58.939, lng: 5.726, radiusKm: 4 },
  { name: "Hundvåg", aliases: ["hundvag"], lat: 58.998, lng: 5.751, radiusKm: 5 },
  { name: "Jåttåvågen", aliases: ["jattavagen"], lat: 58.918, lng: 5.739, radiusKm: 3 },
  // Kristiansand
  { name: "Vågsbygd", aliases: ["vagsbygd"], lat: 58.124, lng: 7.956, radiusKm: 5 },
  { name: "Sørlandsparken", aliases: ["sorlandsparken"], lat: 58.176, lng: 8.128, radiusKm: 5 },
  // Drammen
  { name: "Gulskogen", lat: 59.746, lng: 10.165, radiusKm: 4 },
  // Tromsø
  { name: "Kaldfjord", lat: 69.682, lng: 18.740, radiusKm: 6 },
];
