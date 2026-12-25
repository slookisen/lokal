// Which values count as visibly wrong on a profile (rfb-profile-faults.ts).
// A2A dev-request 2026-12-25-rfb-berikelse-etter-sok-og-feil.
// Run alone: npx tsx src/services/rfb-profile-faults.test.ts

import { profileFaults, type ProfileFaultFields } from "./rfb-profile-faults";

export function runRfbProfileFaultsTests(): { passed: number; failed: number; failures: string[] } {
  let passed = 0;
  const failures: string[] = [];
  const good: ProfileFaultFields = {
    city: "Hamar",
    about: "Gården på Hamar lager ost av melk fra egne kyr. Gårdsbutikken har åpent på lørdager.",
    description: "Ostegård på Hamar med egne kyr.",
    address: "Gårdsvegen 1, 2316 Hamar",
    postal_code: "2316",
    website: "https://garden.no/",
    products: '[{"name":"Brunost"},{"name":"Honning"}]',
  };
  const is = (name: string, change: Partial<ProfileFaultFields>, want: string[]) => {
    const got = profileFaults({ ...good, ...change });
    if (JSON.stringify(got) === JSON.stringify(want)) { passed++; console.log(`  ✓ ${name}`); }
    else { failures.push(`${name} (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`); console.log(`  ✗ ${failures[failures.length - 1]}`); }
  };

  is("a sound profile has none", {}, []);
  is("empty fields are missing, not wrong", { about: null, description: "", address: null, postal_code: null, website: null, products: "[]" }, []);
  is("a menu for a text", { about: "Hovedside - Line Gard Gardsutsal Gardsdrifta Om oss Kontakt Gardsutsal Gardsdrifta Om oss Kontakt Line Gard blogg" }, ["text"]);
  is("a shop's buttons for a text", { about: "Reinhartsen – Fiskeeksperten Nettbutikk Kokebok Engros Catering Mer Facebook Instagram Linkedin 0 kr 0 Handlekurv" }, ["text"]);
  is("our own note for a text", { about: "Oppdaget via brreg-nace-discovery" }, ["text"]);
  is("a short, plain text is thin, not wrong", { about: "Vi har høner." }, []);
  is("a menu after a long name, in capitals", { about: "Aarvik Gård HEIM OVERNATTING BAKERI KURS OM OSS KONTAKT NYHENDE" }, ["text"]);
  is("the same three menu items twice", { about: "Gilhus Gård Kulturer Gårdsfolket Grøntbua Kulturer Gårdsfolket Grøntbua Gilhus er med sine 90 mål en liten gård." }, ["text"]);
  is("four menu words are enough, also in capitals", { about: "Gården FORSIDE PRODUKTER GALLERI KONTAKT" }, ["text"]);
  is("the link past the menu", { about: "Athena´s Home Bakery Gå til hovedinnhold Velkommen til oss. Vi er et lite hjemmebakeri på Sundvollen." }, ["text"]);
  is("code for a text", { about: "window.dataLayer = window.dataLayer || []; function gtag(){dataLayer.push(arguments);} gtag('js', new Date());" }, ["text"]);
  is("contact lines for a text", { about: "post@garden.no 951 54 655 Følg oss på Facebook og Instagram" }, ["text"]);
  is("the short text has its own fault", { description: "Hjem - Lyngnes Gård Hjem Produkter Om oss Kontakt Login / Register Eplejuice Fantastisk god eplejuice." }, ["summary"]);
  is("our own note for the short text", { description: "Oppdaget via Brreg NACE-søk" }, ["summary"]);
  for (const t of [
    "Rakfisk fra Valdres, salg via bestilling og Bondens Marked i Oslo.",
    "Søndre Forøya Gård driver fruktdyrking og bygdeturisme i Balsfjord, Troms.",
    "Finn Hunstad AS i Svinndal (Våler, Østfold) — produksjon av kjøtt- og fjørfevarer.",
    "Småbruk i Melum, Skien. Inn På Tunet, Gårdsbutikk, rideundervisning og hundekurs",
    "Honningprodusent på Innherred med bigårder på Åsen, Ronglan, Munkeby, Bjørga, Lysthaugen og Vuku. Mild stedshonning.",
    "Nordre Hov Gård dyrker poteter på Toten. Nordre Hov Gård har gårdsbutikk. Hos Nordre Hov Gård kan du hente på lørdager.",
    "Gården ligger i dalen. Gårdsbutikken er åpen fra mai til jul. Gårdsbutikken er åpen fra 10 på lørdager.",
    "Gården har Gårdsbutikk, Catering og Overnatting, og selger egg. Kontakt oss på Facebook eller Instagram.",
    "Vi har Butikk, Catering og Overnatting på gården.",
    "Kontakt gården på Facebook, Instagram eller i Butikken.",
    "Gården tilbyr Overnatting, Catering, Kurs og Butikk.",
    "Øvre Nordgarden Gård dyrker poteter på Toten, og Øvre Nordgarden Gård leverer dem hele vinteren.",
    "melk fra Nordre Hov, ost fra Nordre Hov, egg fra Nordre Hov og bær fra Nordre Hov",
  ]) is(`plain prose: ${t.slice(0, 40)}…`, { about: t, description: t }, []);
  is("no place", { city: null }, ["no_place"]);
  is("a country for a place", { city: "Norge" }, ["no_place"]);
  is("the address text has another postcode", { address: "Gårdsvegen 1, 2318 Hamar" }, ["place"]);
  is("a town that also is a poststed in the postcode's fylke", { city: "Herøy", address: null, postal_code: "6090" }, []);
  is("a town in another fylke than the postcode", { city: "Tromsø" }, ["place"]);
  is("a neighbouring town in the same fylke", { city: "Lillehammer" }, []);
  is("a hamlet the register does not know", { city: "Øvre-Ål" }, []);
  is("a postcode the register does not know", { city: "Tromsø", address: null, postal_code: "0000" }, []);
  is("a directory for a website", { website: "https://www.yelp.com/search?find_desc=garden" }, ["website"]);
  is("a tourist guide for a website", { website: "https://visitvestfold.com/garden" }, ["website"]);
  is("a company register for a website", { website: "https://www.proff.no/selskap/garden" }, ["website"]);
  is("a social page for a website", { website: "https://nb-no.facebook.com/garden" }, ["website"]);
  is("a result page for a website", { website: "https://www.google.no/search?q=garden" }, ["website"]);
  is("a directory without https", { website: "www.facebook.com/garden" }, ["website"]);
  is("an own site without https", { website: "garden.no" }, []);
  is("only our own category names for products", { products: '[{"name":"Honning"},{"name":"Grønnsaker"}]' }, ["products"]);
  is("a category name with a price is a product", { products: '[{"name":"Grønnsaker","price":"120"}]' }, []);
  is("a beekeeper sells honey", { products: '[{"name":"Honning"}]' }, []);
  is("products written as text", { products: "Ost, honning" }, []);
  is("several at once, in a fixed order", { about: "Oppdaget via lokal-agent-discovery", city: "Noreg", website: "https://facebook.com/garden" }, ["text", "no_place", "website"]);

  return { passed, failed: failures.length, failures };
}

if (require.main === module) {
  const { passed, failed } = runRfbProfileFaultsTests();
  console.log(`rfb-profile-faults: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}
