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
  is("empty fields are missing, not wrong", { about: null, address: null, postal_code: null, website: null, products: "[]" }, []);
  is("a menu for a text", { about: "Hovedside - Line Gard Gardsutsal Gardsdrifta Om oss Kontakt Gardsutsal Gardsdrifta Om oss Kontakt Line Gard blogg" }, ["text"]);
  is("a shop's buttons for a text", { about: "Reinhartsen – Fiskeeksperten Nettbutikk Kokebok Engros Catering Mer Facebook Instagram Linkedin 0 kr 0 Handlekurv" }, ["text"]);
  is("our own note for a text", { about: "Oppdaget via brreg-nace-discovery" }, ["text"]);
  is("a short, plain text is thin, not wrong", { about: "Vi har høner." }, []);
  is("no place", { city: null }, ["no_place"]);
  is("a country for a place", { city: "Norge" }, ["no_place"]);
  is("the address text has another postcode", { address: "Gårdsvegen 1, 2318 Hamar" }, ["place"]);
  is("a town in another fylke than the postcode", { city: "Tromsø" }, ["place"]);
  is("a neighbouring town in the same fylke", { city: "Lillehammer" }, []);
  is("a hamlet the register does not know", { city: "Øvre-Ål" }, []);
  is("a postcode the register does not know", { city: "Tromsø", address: null, postal_code: "0000" }, []);
  is("a directory for a website", { website: "https://www.yelp.com/search?find_desc=garden" }, ["website"]);
  is("a tourist guide for a website", { website: "https://visitvestfold.com/garden" }, ["website"]);
  is("only our own category names for products", { products: '[{"name":"Honning"},{"name":"Grønnsaker"}]' }, ["products"]);
  is("a category name with a price is a product", { products: '[{"name":"Honning","price":"120"}]' }, []);
  is("products written as text", { products: "Ost, honning" }, []);
  is("several at once, in a fixed order", { about: "Oppdaget via lokal-agent-discovery", city: "Noreg", website: "https://facebook.com/garden" }, ["text", "no_place", "website"]);

  return { passed, failed: failures.length, failures };
}

if (require.main === module) {
  const { passed, failed } = runRfbProfileFaultsTests();
  console.log(`rfb-profile-faults: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}
