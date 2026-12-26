/**
 * What is stored about a clinic, in the words a patient reads. The extraction
 * stores short codes beside free text («no», «panorama_xray», «wheelchair»);
 * the new pages of Finn-tannlege (A2A dev-request
 * 2026-12-25-finn-tannlege-porselen-ny-nettside) show «norsk»,
 * «panoramarøntgen», «rullestol». Only how it is shown: the API, MCP, A2A and
 * JSON-LD keep the stored value, and a value without a word here is shown as
 * stored.
 */
export const KLINIKKORD = {
  sprak: {
    no: "norsk", nb: "norsk", nn: "nynorsk", en: "engelsk", pl: "polsk", ar: "arabisk", ru: "russisk", uk: "ukrainsk", es: "spansk", de: "tysk",
    ur: "urdu", sv: "svensk", fa: "persisk", fr: "fransk", vi: "vietnamesisk", da: "dansk", ro: "rumensk", hu: "ungarsk", sq: "albansk",
    it: "italiensk", tr: "tyrkisk", is: "islandsk", hi: "hindi", se: "samisk", lt: "litauisk", lv: "latvisk", et: "estisk", pa: "punjabi",
    pt: "portugisisk", fi: "finsk", hr: "kroatisk", ku: "kurdisk", ta: "tamil", bg: "bulgarsk", so: "somali", az: "aserbajdsjansk", bs: "bosnisk",
    sr: "serbisk", mk: "makedonsk", ti: "tigrinja", el: "gresk", zh: "kinesisk", th: "thai", nl: "nederlandsk", cs: "tsjekkisk", sk: "slovakisk",
  },
  tilgang: { parking: "parkering", elevator: "heis", wheelchair: "rullestol", public_transit: "kollektivtransport", public_transport: "kollektivtransport" },
  teknologi: {
    panorama_xray: "panoramarøntgen", sedation: "sedasjon", "3d_scanner": "3D-skanner", cbct: "CBCT (3D-røntgen)", cad_cam: "CAD/CAM", laser: "laser",
    microscope: "mikroskop", intraoral_camera: "intraoralt kamera",
  },
  betaling: { helfo_direkte: "Helfo-direkteoppgjør", helfo_refusjon: "Helfo-refusjon", vipps: "Vipps", "helfo-direkteoppgjør": "Helfo-direkteoppgjør" },
  pasienter: { adults: "voksne", odontophobia: "odontofobi" },
  pris: { rimelig: "Rimelig", standard: "Standard", premium: "Premium", low: "Lavt", budget: "Lavt", medium: "Middels", mid: "Middels", high: "Høyt" },
} as const satisfies Record<string, Record<string, string>>;

export type KlinikkordSlag = keyof typeof KLINIKKORD;

export function klinikkord(kind: KlinikkordSlag, stored: string): string {
  const words: Record<string, string> = KLINIKKORD[kind];
  const key = stored.trim().toLowerCase();
  return Object.hasOwn(words, key) ? words[key]! : stored.trim();
}

/** The values in their words, each once, in the order stored. */
export function klinikkordListe(kind: KlinikkordSlag, stored: readonly string[]): string {
  return [...new Set(stored.map((s) => klinikkord(kind, s)))].join(", ");
}

/**
 * The street alone. Some rows carry the whole postal address in `adresse`
 * («Welhavens vei 9, 4319 SANDNES») beside the postnummer and the place.
 */
export function gateadresse(adresse: string, postnummer: string | null | undefined): string {
  const at = postnummer && /^\d{4}$/.test(postnummer) ? adresse.lastIndexOf(postnummer) : -1;
  if (at <= 0) return adresse.trim();
  const before = adresse.slice(0, at);
  // Only at the end, after a comma or a space, followed by a name and nothing more.
  return /[,\s]$/.test(before) && /^\d{4}\s+[^\d,]+$/.test(adresse.slice(at).trim()) ? before.replace(/[,\s]+$/, "") : adresse.trim();
}
