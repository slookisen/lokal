// ─── slik-rangerer-vi.ts — the public page «Slik rangerer vi» ───────────────
// A2A dev-request 2026-12-15-produsentloftet-p1-loftet-og-tekstene (P1-2),
// text T7 in marketing-drafts/2026-12-15-produsentloftet-tekstutkast.md.
// GET /slik-rangerer-vi on rettfrabonden.com (+ /en/…, registered in seo.ts)
// and on opplevagent.no (registered in experiences-seo.ts), only while
// PRODUSENTLOFTET_ENABLED is on.
//
// The page is a public claim about how results are ordered, so every sentence
// must stay TRUE to what the code does:
//
//   Rett fra Bonden
//   - Every search surface (the /sok page, the REST search, MCP and A2A) calls
//     MarketplaceRegistry.discover(), so people and AI assistants get the same
//     order. What an owner hides from AI assistants is a visibility choice,
//     not an ordering one.
//   - discover() orders by calculateRelevance(): category 0.25, product 0.25,
//     tags 0.15, skills 0.10, distance 0.15 (only with a place), then
//     0.05 × trust score and 0.05 for «Verifisert av eier». The last two are
//     at most 0.10, but real scores are low (one matching category gives
//     0.25), and producers that match equally differ ONLY by those two. So
//     the page gives the profile no size: it says that the profile decides
//     between equal matches and can outweigh some kilometres (0.10 is the
//     distance term's value for about 13 km at the default 20 km radius).
//   - A producer that hides its address («Bare sted») is measured from a
//     coarse position in every search with a place, the offers included
//     (owner-features/hidden-position.ts). Distance still counts.
//   - A producer whose product list names the product asked for comes before
//     one that only carries the category.
//   - A name search answers with the name matches alone. When only part of
//     the name matches: at most ten, chosen by the number of name words
//     matched and then trust_score; with a place the nearest first.
//   - Lists without a search (getActiveAgents: the city and county pages,
//     «Verifisert av eier», the API's producer list) are ordered by
//     trust_score, then newest first. The trust score
//     (trust-score-service.ts) is the weighted sum TRUST_SCORE_WEIGHTS; the
//     page prints those weights from the constant itself.
//   - Lists with their own order (routes/seo.ts): the front page's selection
//     (pickFrontPageProducers(): six of the producers verified by their owner,
//     a new six every day, in a fixed round; the front page from before
//     RFB_FORSIDE_V2_ENABLED chose by trust score, 0.35 or more, and that code
//     still stands for the switch off), the sales-channel pages («Verifisert av
//     eier» first, trust score, name), the two «other producers» sections at
//     the bottom of a profile (our own cross-check of the data,
//     agent_knowledge.verification_status, first; then how much data we hold,
//     enrichment_status; then RANDOM(); the category section puts other
//     places before the profile's own), and network pages (name; trust score
//     then name).
//   - The shopping list and the offers search order by distance
//     (catalog-offers.ts), as /kjopsvilkar already says; producers with the
//     product come before producers that only match the category.
//
//   Opplevagent — the website and the AI surfaces order DIFFERENTLY, and the
//   page says so:
//   - The website's search (/sok: searchPublishedExperiences) and every list
//     (CARD_ORDER): data confidence, then the title. Not by how well the text
//     matches. Distance only when the visitor picks it («Avstand», «Nærmest
//     deg først»), or searches by place alone. A search started from a
//     category or county page shows the hits from there as a group of their
//     own, first (splitBoostedRows in routes/experiences-seo.ts).
//   - AI assistants (REST/MCP/A2A: queryDiscoverExperiences): the text match
//     first (more of the words, then a match in the title), then the data
//     confidence, then price and booking link, then the title. With a place:
//     the nearest first. With added_since: the newest first.
//   - Producers with farm sale: the website's list and search are by name
//     (listGardssalgProviders, searchGardssalgProvidersByQuery). AI
//     assistants (searchGardssalgProviders): an exact name first, then a name
//     that starts with the query, then by name; the nearest first with a
//     place. Whether the owner has taken over the profile does not move it.
//   - Titles and names are compared as stored (SQLite's default collation),
//     so the page says «etter tittel» / «etter navn», not «alfabetisk».
//
//   Both: no payment value is read by any of this code, and the platform sells
//   no advertising.
//
// slik-rangerer-vi.test.ts reads the ordering code and compares it with
// RANKING_CODE_DOCUMENTED below. A change in the ordering fails that test
// until this page (and the snapshot) is updated; changed wording needs
// Daniel's approval again.

import { localizedPath, Lang } from "../i18n/t";
import { TRUST_SCORE_WEIGHTS } from "../services/trust-score-service";
import { FOR_PRODUSENTER_PATH, isForProdusenterPageEnabled } from "./rfb-for-produsenter-anchors";
import { FORSIDE } from "./opplevagent-bankpaa-tekster";
import { GAA_UT, OPPLEVELSE } from "./opplevagent-gaa-ut-tekster";

import { shoppingPlannerEnabled } from "../services/shopping-planner";
import { MINUTES_PER_ITEM } from "../services/shopping-trip";
import { publishedDateText, SLIK_RANGERER_VI_OPPDATERT_ENV } from "../services/produsentloftet";

export { SLIK_RANGERER_VI_PATH } from "../services/produsentloftet";
/** The day the text of each page was last changed (Rett fra Bonden: goods that stand in names, and the markets first, approved by Daniel 2026-12-25; Opplevagent: the list of doors on the front page, «Bank på», approved the same day and on from 2026-12-26; and the order of the lists of other experiences, «Gå ut», approved 2026-12-26 and on from 2026-12-27; what the search finds with other words and nearby, A2A dev-request 2026-12-28-titler-og-markedssider). */
export const SLIK_RANGERER_VI_TEXT_DATE = { rfb: "2026-12-25", opplevagent: "2026-12-28" } as const;
/** «Sist oppdatert»: the day the flag was turned on when SLIK_RANGERER_VI_OPPDATERT says it, else the day the text was last changed. The later of the two stands. */
export function slikRangererViLastUpdated(site: keyof typeof SLIK_RANGERER_VI_TEXT_DATE, env: NodeJS.ProcessEnv = process.env): { no: string; en: string } {
  return publishedDateText(SLIK_RANGERER_VI_OPPDATERT_ENV, SLIK_RANGERER_VI_TEXT_DATE[site], env);
}

function esc(text: string | number): string {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const pct = (w: number): string => `${Math.round(w * 100)}`;

/** Title and meta description, per site and language. */
export function slikRangererViMeta(site: "rfb" | "opplevagent", lang: Lang): { title: string; description: string } {
  if (site === "opplevagent") {
    return {
      title: "Slik rangerer vi",
      description: "Slik sorterer Opplevagent opplevelser og produsenter, på nettsiden og for AI-assistenter. Ingen kan betale for plass, og vi selger ikke annonser.",
    };
  }
  return lang === "en"
    ? {
        title: "How we rank | Rett fra Bonden",
        description: "How Rett fra Bonden orders results: by how well they match your search and how near they are. Nobody can pay for a place, and we sell no advertising.",
      }
    : {
        title: "Slik rangerer vi | Rett fra Bonden",
        description: "Slik sorterer Rett fra Bonden treffene: etter hvor godt de passer til søket ditt og hvor nær de er. Ingen kan betale for plass, og vi selger ikke annonser.",
      };
}

/** The trust-score weights as list items, printed from TRUST_SCORE_WEIGHTS so the page cannot drift from the formula. */
function trustWeightItems(lang: "no" | "en"): string {
  const w = TRUST_SCORE_WEIGHTS;
  const rows: Array<[number, string]> = lang === "en"
    ? [
        [w.verification, "the owner has taken over the profile"],
        [w.completeness, "the profile is filled in, among other things address, opening hours, products, contact details and a description"],
        [w.freshness, "something has happened on the profile recently"],
        [w.interaction, "how often the profile is found, contacted and chosen, and orders that have been picked up"],
        [w.community, "the same value for everyone today (reserved for our own reviews, which we do not collect yet)"],
      ]
    : [
        [w.verification, "eieren har tatt over profilen"],
        [w.completeness, "profilen er fylt ut, blant annet med adresse, åpningstider, varer, kontaktinfo og beskrivelse"],
        [w.freshness, "det har skjedd noe på profilen nylig"],
        [w.interaction, "hvor ofte profilen blir funnet, kontaktet og valgt, og bestillinger som er hentet"],
        [w.community, "samme verdi for alle i dag (satt av til egne omtaler, som vi ikke samler inn ennå)"],
      ];
  return rows.map(([weight, text]) => `<li data-trust-weight="${pct(weight)}"><strong>${pct(weight)}&nbsp;%</strong>: ${esc(text)}</li>`).join("\n      ");
}

/** Rett fra Bonden's page body (inside seo.ts's shell(), PERSONVERN_CSS classes). */
export function renderSlikRangererViRfb(lang: Lang, env: NodeJS.ProcessEnv = process.env): string {
  const en = lang === "en";
  const terms = localizedPath("/kjopsvilkar", lang);
  // Shopping planner: only while SHOPPING_PLANNER_ENABLED is on. The rule is services/shopping-trip.ts.
  const plan = !shoppingPlannerEnabled(env) ? "" : en
    ? `\n    <p>When we make a shopping plan, we first find the producer that has the most of your items. We add a stop only when it gives you more items and costs at most ${MINUTES_PER_ITEM} minutes of extra driving per item. If two trips give you equally many items, the shortest comes first. Items we are not sure about do not count.</p>`
    : `\n    <p>Når vi lager en handleplan, finner vi først produsenten som har flest av varene dine. Vi legger til et stopp bare når det gir deg flere varer og koster høyst ${MINUTES_PER_ITEM} minutter ekstra kjøring per vare. Gir to turer like mange varer, kommer den korteste først. Varer vi er usikre på, teller ikke.</p>`;
  const producers = isForProdusenterPageEnabled(env)
    ? localizedPath(FOR_PRODUSENTER_PATH, lang)
    : "/selger";
  if (en) {
    return `
  <section class="pv-hero">
    <h1>How we rank</h1>
    <p>Nobody can pay for a place. We sell no advertising, and we do not charge for being listed.</p>
  </section>

  <section class="pv-sec" data-page="slik-rangerer-vi">
    <h2 id="search">When you search</h2>
    <p>Results are ordered by how well they match what you wrote: category, products and keywords. If you give a place, distance counts.</p>
    <p>Producers whose product list has the product you ask for come before those who are only in the right category. If you write a producer's name together with a product, as in «brakstad kjøtt», we show that producer first when it is in the right category. This does not always apply when the name is also a place, an ordinary word or used by many producers.</p>
    <p>The profile counts too. If the owner has taken over the profile, and it is filled in and active, the producer comes higher. Between producers that match your search equally well, this decides the order. It can also outweigh distance: the difference between two profiles can equal up to two thirds of the distance you search within.</p>
    <p>The exception is a search we read as a search for a producer's name. That is the case when you write a name, and also when the search has a word that is common in names, such as «gård», «butikk», «ysteri» or «marked». It can also be the case when a word you write is in the name of a producer, but not when the word is a product that several others sell: if you search for «sjokolade» only, you first get the producers with «sjokolade» in their name, and then the others with chocolate on their product list. If the search also has a word for a category, as in «sjokolade egg», it is an ordinary search by the category.</p>
    <p>If you search for Bondens marked, you get the markets first.</p>
    <p>Small words such as «med» and «fra» are not counted as part of the name. Neither are words the search recognises as a category, such as «egg». Other words for products, such as «biff» and «asparges», are counted as part of the name.</p>
    <p>If there are producers that have all the words that are left in their name, we show only them, and then neither category, products nor profile count. If you search for «gård med egg», you get the producers with «gård» in their name, whether they have eggs or not. Several can have the same words in their name, and the one whose name is exactly what you wrote does not come before the others for that reason. If you have given a place, the nearest come first, and producers outside the distance you chose are included only when we have no other name matches to show. If you have not given a place, they are listed by where in the country they are, from south to north, with those we have no position for first. If one of the words in the name is also the name of a place, the search can read it as a place, and distance is then counted from there.</p>
    <p>If no producer has all the words in its name, we look for those that have some of them. Words of fewer than three letters do not count then, and neither do words that are common in names, such as «gård» and «butikk». Names of places do not count as long as other words give matches. We show up to ten producers: those with the most of the words in their name, and among those with equally many, the ones weighted highest (see the weights below). If you have given a place, the nearest come first. If you search for «gård med asparges», and nobody has both words in their name, you get the producers with «asparges» in their name, if there are any.</p>
    <p>If we find nobody that way either, it is no longer a search for a name. The search then runs as an ordinary search: by the category and the keywords if the search has any, and otherwise by profile and distance only. Keywords are words such as «økologisk» (organic), «fersk» (fresh) and «billig» (cheap). If any of the producers in the category and within the distance you search in are marked with the keyword, you get only them; if none of them are, we disregard the keyword. If you search for «gård med biff», and no producer has «biff» in its name, you therefore get the producers ordered by profile, whatever words you wrote. If you write «gård med fersk biff», and nobody has «fersk» or «biff» in their name, you get the producers marked with the keyword «fersk».</p>

    <h2 id="lists">In lists without a search</h2>
    <p>In the overviews of producers, for a town or a county for example, profiles come first when the owner has taken them over, they are filled in, and something has happened on them recently. It also counts how often the profile is found, contacted and chosen, and whether orders have been picked up. If two profiles are otherwise equal, the newest comes first.</p>
    <p>This is how the order in the lists is weighted:</p>
    <ul>
      ${trustWeightItems("en")}
    </ul>
    <p>Some lists have their own rules:</p>
    <ul>
      <li>On the front page we show six producers verified by their owner. We change them every day, so everyone gets a turn.</li>
      <li>In the list for each sales channel, profiles the owner has taken over come first. Then the weighting decides, and last the name.</li>
      <li>At the bottom of a profile page we suggest other producers, from the same place and from the same category. Profiles whose details we have checked come first there, and then those we have the most details about. Between equal profiles the order is drawn at random each time. In the suggestions from the same category, producers from other places come before those from the same place.</li>
      <li>On the pages of networks and markets, local branches are listed by name, and affiliated producers by weighting and then name.</li>
    </ul>

    <h2 id="offers">Shopping list and offers</h2>
    <p>In the shopping list and the offers search, offers are ordered by distance from the place you give. Producers that have the product come before producers that are only in the right category. See the <a href="${terms}">terms of purchase</a>.</p>${plan}

    <h2 id="ai">AI assistants</h2>
    <p>When an AI assistant searches for you, it gets the results ordered in the same way as the search on the website. If the assistant asks for producers that are new since a date, the newest come first. What the assistant chooses to show you, it decides itself.</p>

    <h2 id="equal">The same for everyone</h2>
    <p>All producers get the same tools, whatever their size. We try new tools with a few producers first, before everyone gets them. Taking over your profile is free. <a href="${producers}">For producers</a>.</p>

    <p class="pv-updated">Last updated: ${slikRangererViLastUpdated("rfb", env).en}</p>
  </section>`;
  }
  return `
  <section class="pv-hero">
    <h1>Slik rangerer vi</h1>
    <p>Ingen kan betale for plass. Vi selger ikke annonser, og vi tar ikke betalt for å stå oppført.</p>
  </section>

  <section class="pv-sec" data-page="slik-rangerer-vi">
    <h2 id="sok">Når du søker</h2>
    <p>Treffene sorteres etter hvor godt de passer til det du skrev: kategori, varer og stikkord. Oppgir du et sted, teller avstanden.</p>
    <p>Produsenter som har varen du spør om i varelista si, kommer foran dem som bare står i riktig kategori. Skriver du navnet på en produsent sammen med en vare, som i «brakstad kjøtt», viser vi den produsenten først når den er i riktig kategori. Det gjelder ikke alltid når navnet også er et sted, et vanlig ord eller brukt av mange produsenter.</p>
    <p>Profilen teller også. Har eieren tatt over profilen, og er den utfylt og aktiv, kommer produsenten høyere. Mellom produsenter som passer like godt til søket, er det dette som avgjør rekkefølgen. Det kan også veie tyngre enn avstanden: forskjellen mellom to profiler kan tilsvare inntil to tredeler av avstanden du søker innenfor.</p>
    <p>Unntaket er søk vi leser som søk etter navnet til en produsent. Det gjelder når du skriver et navn, og også når søket har et ord som ofte står i navn, som «gård», «butikk», «ysteri» eller «marked». Det kan også gjelde når et ord du skriver, står i navnet til en produsent, men ikke når ordet er en vare som flere andre selger: Søker du bare etter «sjokolade», får du først produsentene med «sjokolade» i navnet, og så de andre som har sjokolade i varelista. Har søket også et ord for en kategori, som i «sjokolade egg», er det et vanlig søk etter kategorien.</p>
    <p>Søker du etter Bondens marked, får du markedene først.</p>
    <p>Småord som «med» og «fra» regner vi ikke som del av navnet. Det gjør vi heller ikke med ord søket kjenner igjen som en kategori, som «egg». Andre ord for varer, som «biff» og «asparges», regner vi som del av navnet.</p>
    <p>Finnes det produsenter som har alle ordene som er igjen, i navnet sitt, viser vi bare dem, og da teller verken kategori, varer eller profil. Søker du etter «gård med egg», får du produsentene med «gård» i navnet, enten de har egg eller ikke. Flere kan ha de samme ordene i navnet, og den som heter akkurat det du skrev, kommer ikke foran de andre av den grunn. Har du oppgitt et sted, kommer de nærmeste først, og produsenter utenfor avstanden du har valgt, tar vi bare med når vi ikke har andre navnetreff å vise. Har du ikke oppgitt et sted, står de etter hvor i landet de ligger, fra sør mot nord, med dem vi ikke har posisjon for, først. Er et av ordene i navnet også et stedsnavn, kan søket lese det som et sted, og da regnes avstanden derfra.</p>
    <p>Har ingen produsent alle ordene i navnet, ser vi etter dem som har noen av ordene. Da teller ikke ord på under tre bokstaver, og heller ikke ord som er vanlige i navn, som «gård» og «butikk». Stedsnavn teller ikke så lenge andre ord gir treff. Vi viser inntil ti produsenter: dem med flest av ordene i navnet, og blant dem med like mange ord dem som er vektet høyest (se vektene under). Har du oppgitt et sted, kommer de nærmeste først. Søker du etter «gård med asparges», og ingen har begge ordene i navnet, får du produsentene med «asparges» i navnet, om det finnes noen.</p>
    <p>Finner vi ingen på den måten heller, er det ikke lenger et navnesøk. Da går søket som et vanlig søk: etter kategorien og stikkordene om søket har slike, og ellers bare etter profilen og avstanden. Stikkord er ord som «økologisk», «fersk» og «billig». Er noen av produsentene i kategorien og innenfor avstanden du søker i, merket med stikkordet, får du bare dem; er ingen av dem det, ser vi bort fra stikkordet. Søker du etter «gård med biff», og ingen produsent har «biff» i navnet, får du derfor produsentene sortert etter profilen, uansett hvilke ord du skrev. Skriver du «gård med fersk biff», og ingen har «fersk» eller «biff» i navnet, får du produsentene som er merket med stikkordet «fersk».</p>

    <h2 id="lister">I lister uten søk</h2>
    <p>I oversiktene over produsenter, for eksempel for en by eller et fylke, kommer profiler først når eieren har tatt dem over, de er fylt ut, og det nylig har skjedd noe på dem. Det teller også hvor ofte profilen blir funnet, kontaktet og valgt, og om bestillinger er hentet. Er to profiler ellers like, kommer den nyeste først.</p>
    <p>Slik er rekkefølgen i listene vektet:</p>
    <ul>
      ${trustWeightItems("no")}
    </ul>
    <p>Noen lister har egne regler:</p>
    <ul>
      <li>På forsiden viser vi seks produsenter som er verifisert av eieren. Vi bytter dem ut hver dag, så alle får sin tur.</li>
      <li>I lista for hver salgskanal kommer profiler som eieren har tatt over, først. Deretter avgjør vektingen, og til slutt navnet.</li>
      <li>Nederst på en profilside foreslår vi andre produsenter, fra samme sted og fra samme kategori. Der kommer profiler der vi har kontrollert opplysningene, først, og deretter dem vi har mest opplysninger om. Mellom like profiler trekkes rekkefølgen tilfeldig hver gang. I forslagene fra samme kategori står produsenter fra andre steder foran dem fra samme sted.</li>
      <li>På sidene til nettverk og markeder står lokallag etter navn, og tilknyttede produsenter etter vekting og deretter navn.</li>
    </ul>

    <h2 id="tilbud">Handleliste og tilbud</h2>
    <p>I handlelisten og tilbudssøket sorteres tilbudene etter avstand fra stedet du oppgir. Produsenter som har varen, kommer foran produsenter som bare står i riktig kategori. Se <a href="${terms}">kjøpsvilkårene</a>.</p>${plan}

    <h2 id="ai">AI-assistenter</h2>
    <p>Når en AI-assistent søker for deg, får den treffene sortert på samme måte som søket på nettsiden. Ber assistenten om produsenter som er nye siden en dato, kommer de nyeste først. Hva assistenten velger å vise deg, bestemmer den selv.</p>

    <h2 id="likt">Likt for alle</h2>
    <p>Alle produsenter får de samme verktøyene, uansett størrelse. Nye verktøy prøver vi først ut med noen få produsenter, før alle får dem. Det er gratis å ta over profilen. <a href="${producers}">For produsenter</a>.</p>

    <p class="pv-updated">Sist oppdatert: ${slikRangererViLastUpdated("rfb", env).no}</p>
  </section>`;
}

/** Opplevagent's page body (inside experiences-seo.ts's legalPage()). Norwegian only, like /for-tilbydere. */
/** `nearestOnFrontPage`: the front page has the doors, and with them «Nærmest meg» (routes/opplevagent-forside-v3.ts). `gaaUt`: the lists are those of «Gå ut» (routes/opplevagent-gaa-ut.ts), which stand by name. `opplevelse`: so are the pages of one provider and of one experience (routes/opplevagent-opplevelse.ts). */
export function renderSlikRangererViOpplevagent(env: NodeJS.ProcessEnv = process.env, nearestOnFrontPage = false, gaaUt = false, opplevelse = false): string {
  return `<div data-page="slik-rangerer-vi">
<h1>Slik rangerer vi</h1>
<p>Ingen kan betale for plass. Vi selger ikke annonser, og vi tar ikke betalt for å stå oppført.</p>
<h2 id="sok">Når du søker på nettsiden</h2>
<p>Søket finner opplevelser der ordene dine står i tittelen, beskrivelsen, kategorien eller stedet. Gir ordene dine få treff, leter vi også etter andre ord for det samme. Nevner du et sted vi ikke har noe fra, viser vi det som er innen 50 km. Treffene sorteres ikke etter hvor godt de passer. Opplevelsene vi er sikrest på opplysningene til, kommer først, og deretter sorteres de etter tittel.</p>
<p>Har du oppgitt et sted, kan du velge å sortere etter avstand. Da kommer de nærmeste først. Søker du bare på et sted, uten ord, kommer også de nærmeste først.</p>
<p>Søker du fra siden til en kategori eller et fylke, står treffene derfra for seg, foran de andre.</p>
<h2 id="lister">I lister uten søk</h2>
<p>${gaaUt ? esc(GAA_UT.rangering) : "Opplevelsene vi er sikrest på opplysningene til, kommer først. Deretter sorteres de etter tittel. På sidene for fylke og kommune kan du velge «Nærmest deg først». Da sorteres de etter avstand."}${opplevelse ? ` ${esc(OPPLEVELSE.rangering)}` : ""}</p>
<h2 id="gardssalg">Gårdssalg og besøk hos produsenter</h2>
<p>Lista er sortert etter navn. Det samme gjelder når du søker etter en produsent på nettsiden.${nearestOnFrontPage ? ` ${esc(FORSIDE.rangering)}` : ""}</p>
<h2 id="ai">AI-assistenter</h2>
<p>AI-assistenter som søker etter opplevelser, får treffene i en annen rekkefølge enn søket på nettsiden. Først kommer treffene som har flest av ordene, og treff i tittelen kommer foran treff i beskrivelsen. Er treffene ellers like, kommer de vi er sikrest på opplysningene til, først. Deretter kommer de som har både pris og lenke til bestilling, så de som har én av delene, og til slutt sorteres de etter tittel.</p>
<p>Oppgir assistenten en posisjon (koordinater), kommer de nærmeste først. Oppgir den bare navnet på en kommune eller et fylke, får den treffene derfra i rekkefølgen over. Har vi ingenting fra stedet, leter vi lenger unna, de nærmeste først, eller i resten av fylket. Ber den om det som er nytt siden en dato, kommer det nyeste først.</p>
<p>Søker assistenten etter produsenter med gårdssalg, kommer den som heter akkurat det den søkte på, først, og deretter de som har et navn som begynner slik. Resten står etter navn. Oppgir assistenten en posisjon (koordinater), kommer de nærmeste først. Oppgir den bare navnet på en kommune eller et fylke, får den produsentene derfra i rekkefølgen over.</p>
<p>Hva assistenten velger å vise deg, bestemmer den selv.</p>
<h2 id="likt">Likt for alle</h2>
<p>Produsenter med gårdssalg og besøk kan ta over profilen sin gratis, og de får de samme verktøyene uansett størrelse. Nye verktøy prøver vi først ut med noen få produsenter, før alle får dem. <a href="/for-tilbydere">For tilbydere</a>.</p>
<p><strong>Sist oppdatert:</strong> ${slikRangererViLastUpdated("opplevagent", env).no}</p>
</div>`;
}

// ─── The ordering code this page describes ──────────────────────────────────
// slik-rangerer-vi.test.ts extracts these statements from the source files and
// compares them with this snapshot, whitespace-normalised. When the test
// fails, the ordering has changed: read the new code, correct the text above
// where it no longer holds (new wording goes to Daniel), and only then update
// the snapshot.

export const RANKING_CODE_DOCUMENTED = {
  /** services/marketplace-registry.ts calculateRelevance(): every `score +=`. */
  rfbRelevanceTerms: [
    "score += 0.25 * (matches.length / query.categories.length);",
    "score += 0.1;",
    "score += 0.25 * productScore;",
    "score += 0.15 * (matches.length / wordTags.length);",
    "score += 0.1 * (matches.length / query.skills.length);",
    "score += 0.15 * distScore;",
    "score += 0.05 * agent.trustScore;",
    "score += 0.05;",
  ],
  /** calculateRelevance(): the scale the distance term is measured on (20 km unless the search says otherwise), and the cap. */
  rfbRelevanceScale: [
    "const maxDist = query.maxDistanceKm || 20;",
    "const distScore = Math.max(0, 1 - dist / maxDist);",
    "return { score: Math.min(1, score), reasons };",
  ],
  /** services/marketplace-registry.ts discover(): every sort, with its whole comparator. The first is the name search when only part of the name matches. */
  rfbDiscoverSorts: [
    "fuzzyRows.sort((a, b) => { if (b.matchedCount !== a.matchedCount) return b.matchedCount - a.matchedCount; return (b.row.trust_score || 0) - (a.row.trust_score || 0); })",
    "results.sort((a, b) => b.relevanceScore - a.relevanceScore)",
    "results.sort((a, b) => documented(b) - documented(a))",
    "results.sort((a, b) => Number(m(b).listed) - Number(m(a).listed) || m(b).terms - m(a).terms || m(b).best - m(a).best)",
    "results.sort((a, b) => Number(makers.has(b.agent.id)) - Number(makers.has(a.agent.id)))",
    "if (named.size > 0) results.sort((a, b) => Number(named.has(b.agent.id)) - Number(named.has(a.agent.id)))",
    "results.sort((a, b) => (createdMs.get(b.agent.id) ?? 0) - (createdMs.get(a.agent.id) ?? 0))",
  ],
  /** discover(): the name search's base order for ties, the base score of a whole and a partial name match, and the cut at ten for partial matches. */
  rfbNameSearch: [
    "const nameOrderSql = \"ORDER BY lat, lng, rowid\";",
    "geoFiltered, query, 0.9, `Navnematch: \"${nameQuery}\"`,",
    "fuzzyCandidates = this.filterNameCandidatesByGeo(fuzzyCandidates, query, meta).slice(0, 10);",
    "fuzzyCandidates, query, 0.75, `Mulig navnematch: \"${nameQuery}\"`, 10,",
  ],
  /** services/marketplace-registry.ts buildNameMatchResults(): the sort for name matches (score, then nearest). */
  rfbNameMatchSorts: [
    "results.sort((a, b) => { if (b.relevanceScore !== a.relevanceScore) return b.relevanceScore - a.relevanceScore; const da = rankDistance.get(a.agent.id) ?? Infinity; const db = rankDistance.get(b.agent.id) ?? Infinity; return da - db; })",
  ],
  /** buildNameMatchResults(): the score of a name match (the base score, less for distance when a place is given). */
  rfbNameMatchScore: [
    "relevanceScore: Math.max(score, baseScore) - penalty,",
  ],
  /** services/marketplace-registry.ts getActiveAgents(): the ORDER BY of every list query. */
  rfbListOrderBy: [
    "ORDER BY trust_score DESC, created_at DESC, rowid ASC",
    "ORDER BY trust_score DESC, created_at DESC, rowid ASC",
    "ORDER BY trust_score DESC, created_at DESC, rowid ASC",
  ],
  /** services/catalog-offers.ts: every sort (offers and category matches by distance; a producer's own product list by name). */
  rfbOfferSorts: [
    // itemCandidatesNear(): the shopping planner's producers per item, nearest first; the plan itself is ranked in shopping-trip.ts.
    "return [...best.values()].sort(byDistance)",
    "const offerRows = [...bestOffer.values()].sort(byDistance)",
    ".sort(byDistance)",
    ".sort((a, b) => a.product_name.trim().localeCompare(b.product_name.trim(), \"nb\") || a.product_id.localeCompare(b.product_id))",
  ],
  /** services/catalog-offers.ts byDistance(): nearest first, the producer's id for equal distances. */
  rfbOfferByDistance: [
    "function byDistance(a: OfferCandidate, b: OfferCandidate): number {",
    "return a.dist - b.dist || a.r.agent_id.localeCompare(b.r.agent_id);",
    "}",
  ],
  /** services/trust-score-service.ts WEIGHTS. */
  trustWeights: { verification: 0.30, completeness: 0.20, freshness: 0.20, interaction: 0.20, community: 0.10 },
  /** services/trust-score-service.ts calculate(): the whole sum. Five signals, each times its weight, and nothing else. */
  rfbTrustCalculate: [
    "calculate(agentId: string): number {",
    "const verification = this.verificationSignal(agentId);",
    "const completeness = this.completenessSignal(agentId);",
    "const freshness    = this.freshnessSignal(agentId);",
    "const interaction  = this.interactionSignal(agentId);",
    "const community    = this.communitySignal();",
    "const score =",
    "verification * WEIGHTS.verification +",
    "completeness * WEIGHTS.completeness +",
    "freshness    * WEIGHTS.freshness +",
    "interaction  * WEIGHTS.interaction +",
    "community    * WEIGHTS.community;",
    "return Math.round(Math.min(1, Math.max(0, score)) * 1000) / 1000;",
    "}",
  ],
  /**
   * services/marketplace-registry.ts recalculateTrustScore(): an older writer
   * of the same trust_score column, still called when a conversation is
   * completed (conversation-service.ts). Verification, completed contacts,
   * volume and repeat buyers: the same kinds of signal as the page names.
   */
  rfbLegacyTrustTerms: [
    "score += 0.15;",
    "score += 0.15 * completionRate;",
    "score += 0.10 * volumeScore;",
    "score += 0.10 * loyaltyScore;",
  ],
  /**
   * routes/seo.ts: every sort on the Rett fra Bonden pages. In order: the
   * sales-channel lists (owner-verified, trust score, name); the sales-channel
   * cards by their count; the front page's selection (claimed, owner-verified,
   * trust score); the radius choices; the sales-channel index by count; the
   * /mat landing pages for the sitemap; a place page's most common categories;
   * «Mente du»-suggestions (trust score; name likeness then trust score); and
   * «Andre i <sted>» on a profile (trust score).
   */
  rfbPageSorts: [
    "list.sort((x: any, y: any) => { if (x.isVerified && !y.isVerified) return -1; if (!x.isVerified && y.isVerified) return 1; const dt = (y.trustScore || 0) - (x.trustScore || 0); if (dt !== 0) return dt; return String(x.name || \"\").localeCompare(String(y.name || \"\"), \"nb\"); })",
    ".sort((a, b) => (counts[b] || 0) - (counts[a] || 0))",
    ".sort((a: any, b: any) => { if (a.isClaimed && !b.isClaimed) return -1; if (!a.isClaimed && b.isClaimed) return 1; if (a.isVerified && !b.isVerified) return -1; if (!a.isVerified && b.isVerified) return 1; return (b.trustScore || 0) - (a.trustScore || 0); })",
    ".sort((a, b) => a - b)",
    "const ordered = [...SALGSKANAL_CATEGORY_SLUGS].sort( (a, b) => (counts[b] || 0) - (counts[a] || 0), )",
    "return out.sort((x, y) => matLandingPath(x.category.slug, x.placeSlug).localeCompare(matLandingPath(y.category.slug, y.placeSlug)))",
    ".sort((a, b) => b[1] - a[1])",
    ".sort((a, b) => (b.trustScore || 0) - (a.trustScore || 0))",
    "scored.sort( (a, b) => b.score - a.score || (b.agent.trustScore || 0) - (a.agent.trustScore || 0) )",
    "}).sort((a: any, b: any) => (b.trustScore || 0) - (a.trustScore || 0))",
  ],
  /**
   * routes/seo.ts: every ORDER BY on the Rett fra Bonden pages. In order: the
   * networks on the front page (member count, name); «Andre lokale
   * matprodusenter i <sted>» and «Andre <kategori>-produsenter i Norge» at the
   * bottom of a profile (our own check of the data, then how much data we
   * hold, then RANDOM(); the second puts other places first); a network's
   * local branches (name) and affiliated producers (trust score, name); and
   * three lists of market days by date.
   */
  rfbPageOrderBys: [
    "ORDER BY COALESCE(umbrella_member_count, 0) DESC, name ASC",
    "ORDER BY CASE WHEN k.verification_status = 'verified' THEN 0 ELSE 1 END, CASE WHEN k.enrichment_status = 'rich' THEN 0 WHEN k.enrichment_status = 'partial' THEN 1 ELSE 2 END, RANDOM()",
    "ORDER BY CASE WHEN ? IS NOT NULL AND a.city = ? THEN 1 ELSE 0 END, CASE WHEN k.verification_status = 'verified' THEN 0 ELSE 1 END, CASE WHEN k.enrichment_status = 'rich' THEN 0 WHEN k.enrichment_status = 'partial' THEN 1 ELSE 2 END, RANDOM()",
    "ORDER BY name ASC",
    "ORDER BY a.trust_score DESC, a.name ASC",
    "ORDER BY e.start_at ASC",
    "ORDER BY e.start_at ASC",
    "ORDER BY e.start_at ASC",
  ],
  /** routes/seo.ts: with RFB_FORSIDE_V2_ENABLED off, the front page's selection takes profiles with a trust score of 0.35 or more. */
  rfbFeaturedFilter: [
    "const featuredCandidates = agents.filter((a: any) => a.trustScore >= 0.35);",
  ],
  /** services/experience-store.ts: the ordering constants and the discover query's ORDER BY. */
  oaOrder: {
    cardOrder: "ORDER BY CASE e.confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, e.title ASC",
    dataCompleteOrder: "((e.price_from IS NOT NULL) + (NULLIF(TRIM(e.booking_url), '') IS NOT NULL)) DESC",
    discoverOrderBy: "ORDER BY ${textOrderSql}CASE e.confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, ${DISCOVER_DATA_COMPLETE_ORDER}, e.title ASC",
  },
  /** services/experience-store.ts buildDiscoverWhere(): what the discover ORDER BY starts with: the number of words matched, the number matched in the title, and with added_since the newest first. */
  oaTextOrder: [
    "let textOrderSql = \"\";",
    "const titleRank = `(${titleHits.join(\" + \")}) DESC, `;",
    "textOrderSql = `${textMatchedSql} DESC, ${titleRank}`;",
    "textOrderSql = titleRank;",
    "const recency = \"julianday(e.created_at) DESC, \";",
    "textOrderSql = textMatchedSql ? `${textMatchedSql} DESC, ${recency}${textOrderSql.slice(`${textMatchedSql} DESC, `.length)}` : `${recency}${textOrderSql}`;",
  ],
  /** services/experience-store.ts queryDiscoverExperiences(): the sorts after the SQL (with a place: nearest first; with added_since: newest first). */
  oaDiscoverSorts: [
    "results.sort((a, b) => a.distance_km - b.distance_km)",
    "results.sort((a, b) => (createdDay.get(b.id) ?? 0) - (createdDay.get(a.id) ?? 0))",
  ],
  /** services/experience-store.ts listGardssalgProviders() + searchGardssalgProviders(): ORDER BY and sorts. */
  oaGardssalgOrder: [
    "ORDER BY navn",
    "ORDER BY navn",
    ".sort((a, b) => a.rank - b.rank || a.i - b.i)",
    "withDistance.sort((a, b) => a.distance_km - b.distance_km)",
  ],
  /** services/experience-store.ts gardssalgQueryRank(): 0 = the name is exactly what was searched for, 1 = the name starts with it, 2 = every other match. */
  oaGardssalgRank: [
    "export function gardssalgQueryRank(",
    "row: { navn: string; slug: string | null; poststed: string | null; kommune: string | null; producer_type?: string | null },",
    "qTerms: string[],",
    "termProducerTypes: ReadonlyArray<readonly string[] | null> = [],",
    "): number | null {",
    "if (qTerms.length === 0) return 2;",
    "const navn = (row.navn ?? \"\").toLocaleLowerCase(\"nb-NO\");",
    "const hay = [navn, row.slug ?? \"\", row.poststed ?? \"\", row.kommune ?? \"\"]",
    ".map((v) => String(v).toLocaleLowerCase(\"nb-NO\"));",
    "for (const [i, t] of qTerms.entries()) {",
    "if (hay.some((h) => h.includes(t))) continue;",
    "if (row.producer_type && termProducerTypes[i]?.includes(row.producer_type)) continue;",
    "return null;",
    "}",
    "const whole = qTerms.join(\" \");",
    "if (navn === whole) return 0;",
    "if (navn.startsWith(whole)) return 1;",
    "return 2;",
    "}",
  ],
  /**
   * The Opplevagent website. `storeOrder`: searchPublishedExperiences() (the
   * /sok page) orders with CARD_ORDER, as the lists do (`cardOrderUses` = the
   * four queries that use it; the fourth is listGaaUtRows(), «Gå ut»). `relatedOrder`: «lignende opplevelser».
   * `producerOrder`: the website's search for producers. `pageCalls` and
   * `pageSorts`: routes/experiences-seo.ts, where distance is used only when
   * the visitor asks for it (`sort=distance`); the first sort is the
   * drink-type chips on the front page (by count). `boostGroups`: a search
   * started from a category or county page shows the hits from there first,
   * as a group of their own.
   */
  oaWebsite: {
    boostGroups: [
      "function splitBoostedRows(",
      "rows: ExperienceCardRow[],",
      "boost: SearchBoostContext | undefined",
      "): { boosted: ExperienceCardRow[]; rest: ExperienceCardRow[] } {",
      "if (!boost || (!boost.category && !boost.fylke)) return { boosted: [], rest: rows };",
      "const boosted: ExperienceCardRow[] = [];",
      "const rest: ExperienceCardRow[] = [];",
      "for (const r of rows) {",
      "const inBoost =",
      "(!!boost.category && r.category === boost.category) ||",
      "(!!boost.fylke && r.fylke === boost.fylke);",
      "(inBoost ? boosted : rest).push(r);",
      "}",
      "return { boosted, rest };",
      "}",
    ],
    storeOrder: [
      "${CARD_ORDER}",
    ],
    cardOrderUses: 7,
    relatedOrder: [
      "ORDER BY CASE e.confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, e.title ASC",
    ],
    producerOrder: [
      "ORDER BY navn",
    ],
    pageCalls: [
      "sok = runOpplevagentSokTextSearch(q, {",
      "const sortDistance = hasGeo && String(req.query.sort ?? \"\") === \"distance\";",
      "allCards = allPublishedExperienceCards();",
      "rows = sok.rows;",
      // The tag filters read every experience in the lists' order (A2A dev-request 2026-12-28-opplevagent-sok-forstaar-sporsmalet).
      "rows = allCards.filter((r) => activeTags.every((t) => r.tags.includes(t))).slice(0, 60);",
      // runOpplevagentSokTextSearch() (services/experience-store.ts): /sok's free-text search, also called by the WebMCP
      // tool's endpoint. The rows with the words as written and the rows that answer the question as it is read, in the
      // lists' order; only a place alone that no experience mentions gives the nearest first, as the page says.
      "const written = searchPublishedExperiences(q, limit);",
      "if (foreignPlaceIn(q) || intent.isStockfishPurchase(q)) return { rows: written };",
      "if (written.length >= OPPLEVAGENT_SOK_NAME_HITS && isInPublishedName(q)) return { rows: written };",
      "const nearest = discoverExperiences({ ...filter, lat: place.lat, lng: place.lng, radius_km: opts.radiusKm ?? intent.NEAR_PLACE_RADIUS_KM }, limit);",
      "if (nearest.length === 0) return { rows: written };",
      "if (Object.values(filter).some((v) => v !== undefined)) return { rows, near: place };",
      "return { rows: rows.sort((a, b) => (at.get(a.id ?? \"\") ?? 0) - (at.get(b.id ?? \"\") ?? 0)), near: place, nearestFirst: true };",
      "if (!hasContent || category === intent.GARDSSALG_CATEGORY || (category && written.length > 0)) return { rows: written };",
      "if (near) return nearRows(near, filter);",
      "return getDb(VERTICAL)",
      "if (town) return nearRows(town.near, { ...filter, fylke: undefined, text_terms: town.terms });",
      "return { rows: rows.map(hydrateCardRow) };",
      "export const OPPLEVAGENT_SOK_TEXT_LIMIT = 60;",
    ],
    pageSorts: [
      ".sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, \"nb\"))",
      "rows = [...rows].sort((a, b) => { const da = distanceMap.get(a.slug)?.distance_km; const db = distanceMap.get(b.slug)?.distance_km; if (da == null && db == null) return 0; if (da == null) return 1; if (db == null) return -1; return da - db; })",
    ],
  },
  /**
   * «Gå ut» (routes/opplevagent-gaa-ut.ts), every sort: the seasons of one
   * experience, the groups of a list (the kinds as they stand in the list of
   * kinds, the counties by name), the experiences by name, inside a group and
   * where there is one group only, the kind a provider has most of (its
   * picture), and the list of counties. `oaOpplevelseSorts`
   * (routes/opplevagent-opplevelse.ts): the six at the foot of an experience. Said on the page
   * with GAA_UT.rangering and OPPLEVELSE.rangering while the switches are on.
   */
  oaOpplevelseSorts: [
    "const rows = listGaaUtRows({ fylke: d.fylke }).filter((r) => annen(r) && (r.category === d.category || slagVises(r.category))).sort(naer)",
  ],
  oaGaaUtSorts: [
    "ord.sort((a, b) => ARET.indexOf(a) - ARET.indexOf(b))",
    ".sort(([a], [b]) => plass(a) - plass(b) || nb(a, b))",
    "rader: list.sort((a, b) => nb(navnPa(a), navnPa(b)))",
    "const fylker = listPublishedFylker().sort((a, b) => nb(a.fylke, b.fylke))",
    "return slagBilde([...antall.entries()].sort((a, b) => b[1] - a[1])",
    ": gruppe(\"\", (alle ? [...rows].sort((a, b) => nb(navnPa(a), navnPa(b)))",
  ],
  /**
   * The entry files AI assistants and other programs search through (routes/mcp.ts, a2a.ts, marketplace.ts,
   * experiences-mcp.ts, experiences-a2a.ts): every `.sort(`, `.toSorted(`, `.reverse(` and `.toReversed(` in them.
   * None of them reorders a search result.
   */
  entryFileSorts: {
    "routes/mcp.ts": [
      "const topCities = [...cities.entries()].sort((a, b) => b[1] - a[1])",
    ],
    "routes/a2a.ts": [],
    "routes/marketplace.ts": [
      "matches.sort((a, b) => b.similarity - a.similarity)",
      ".sort((a, b) => a[0].localeCompare(b[0]))",
      ".sort((a, b) => { if (a.trust_score !== b.trust_score) return a.trust_score - b.trust_score; if (a.junkSignalCount !== b.junkSignalCount) return b.junkSignalCount - a.junkSignalCount; const aAt = a.last_enrichment_attempt_at; const bAt = b.last_enrichment_attempt_at; if (aAt === null || bAt === null) { if (aAt === bAt) return 0; return aAt === null ? -1 : 1; } return aAt < bAt ? -1 : aAt > bAt ? 1 : 0; })",
    ],
    "routes/experiences-mcp.ts": [],
    "routes/experiences-a2a.ts": [],
  },
  /** The same files, every ORDER BY (routes/marketplace.ts is read handler by handler below). None of them orders producers or experiences in a search. */
  entryFileOrderBys: {
    "routes/mcp.ts": [
      // The goods one producer has entered in the owner portal, by name, inside that producer's own card (productsForCard).
      "ORDER BY name COLLATE NOCASE, id",
      "ORDER BY COALESCE(umbrella_member_count, 0) DESC, name ASC",
      "ORDER BY p.name ASC",
      "ORDER BY u.name ASC",
      "ORDER BY e.start_at ASC",
    ],
    "routes/a2a.ts": [],
    "routes/experiences-mcp.ts": [],
    "routes/experiences-a2a.ts": [],
  },
  /**
   * Every handler and function that calls a search function of the page, in file order: what it reorders
   * after the call, its ORDER BYs, and the payment words in its code. «betaling» is the line of a search hit
   * that says how a buyer can pay the producer; «boost» is the name of the page a search started on (the
   * category or county whose hits are shown first, see oaWebsite.boostGroups).
   */
  searchHandlers: [
    { file: "routes/mcp.ts", start: "server.registerTool(", reorders: [], orderBys: [], paymentWords: ["betaling"] },
    { file: "routes/mcp.ts", start: "server.registerTool(", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/a2a.ts", start: "async function handleMessageSend(params: any, id: any, req: Request, res: Response) {", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/marketplace.ts", start: "router.post(\"/discover\")", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/marketplace.ts", start: "router.get(\"/search\")", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/seo.ts", start: "router.get(\"/sok\")", reorders: [".sort((a, b) => a - b)"], orderBys: [], paymentWords: [] },
    { file: "services/rfb-search-widening.ts", start: "export function widenSearch(", reorders: [], orderBys: [], paymentWords: [] },
    // The search of GET /sok, moved out of the handler unchanged (its cut lines keep /sok's old fingerprint), and the
    // WebMCP tool's endpoint, which calls it and only cuts the list to the tool's `limit` (A2A dev-request 2026-12-21-webmcp-forsok-…).
    { file: "services/rfb-sok-search.ts", start: "export async function runSokSearch(input: SokSearchInput): Promise<SokSearchResult> {", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/rfb-webmcp.ts", start: "export async function rfbWebMcpSearch(req: Request, res: Response, next: NextFunction): Promise<void> {", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/rfb-kart.ts", start: "export async function rfbKartSearch(req: Request, res: Response, next: NextFunction): Promise<void> {", reorders: [], orderBys: [], paymentWords: [] },
    // Today's conversation on the front page: only producers who list the goods, and two of them by turns, so nobody has a fixed place.
    { file: "services/rfb-samtale.ts", start: "async function hitsFor(example: ConversationExample, turn: number): Promise<ConversationHit[]> {", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/experiences-mcp.ts", start: "server.registerTool(", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/experiences-mcp.ts", start: "server.registerTool(", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/experiences-a2a.ts", start: "function messageNearPlace(text: string, { near, terms, category, not_categories, season, weather, indoor_outdoor }: ReturnType<typeof interpretDiscoverQuery>) {", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/experiences-a2a.ts", start: "function messageAsSearch(text: string, { asked, words, read }: ReturnType<typeof readMessage>): { filter: DiscoverFilter; relaxed?: RelaxedDiscoverResult; note?: string } | null {", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/experiences-a2a.ts", start: "export function handleExperiencesMessageSend(", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/opplevelser.ts", start: "function discoverFromFreeText(filter: DiscoverFilter, queryText: string, limit: number): Record<string, unknown> {", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/opplevelser.ts", start: "router.get(\"/discover\")", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/experiences-seo.ts", start: "function buildExperiencesSitemapXml(): string {", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/experiences-seo.ts", start: "router.get(\"/opplevelser\")", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/experiences-seo.ts", start: "function renderGardssalgCatalogPage(opts: { typeSlug?: string | null; page: number; ids?: string[]; lang?: Lang }): string | null {", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/experiences-seo.ts", start: "router.get(\"/kategori/:category\")", reorders: [], orderBys: [], paymentWords: ["boost"] },
    { file: "routes/experiences-seo.ts", start: "router.get(\"/fylke/:fylke\")", reorders: [], orderBys: [], paymentWords: ["boost"] },
    { file: "routes/experiences-seo.ts", start: "router.get(\"/kommune/:kommune\")", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/experiences-seo.ts", start: "router.get(\"/kategori/:category/:kommune\")", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/experiences-seo.ts", start: "router.get(\"/tilbyder/:providerSlugOrId\")", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/experiences-seo.ts", start: "function resolvePlaceGeoSort(", reorders: [], orderBys: [], paymentWords: [] },
    { file: "routes/experiences-seo.ts", start: "router.get(\"/sok\")", reorders: ["rows = [...rows].sort((a, b) => { const da = distanceMap.get(a.slug)?.distance_km; const db = distanceMap.get(b.slug)?.distance_km; if (da == null && db == null) return 0; if (da == null) return 1; if (db == null) return -1; return da - db; })"], orderBys: [], paymentWords: ["boost","boosted"] },
    { file: "routes/experiences-seo.ts", start: "router.get(\"/for-tilbydere/finn\")", reorders: [], orderBys: [], paymentWords: [] },
    // The WebMCP tool's endpoint: calls runOpplevagentSokTextSearch() (services/experience-store.ts, the free-text search of
    // Opplevagent's GET /sok) and only cuts the list to the tool's `limit` (A2A dev-request 2026-12-21-webmcp-forsok-…, S3).
    { file: "routes/opplevagent-webmcp.ts", start: "export async function opplevagentWebMcpSearch(req: Request, res: Response, next: NextFunction): Promise<void> {", reorders: [], orderBys: [], paymentWords: [] },
  ],
  /**
   * The functions that rank, each as a fingerprint of its code (comments removed, white space collapsed).
   * The lists above name the sorts, the ORDER BYs and the score terms; this catches a change on any other line.
   */
  rankingBodies: {
    "marketplace-registry.ts calculateRelevance()": "b2957ecf0b51152f",
    "marketplace-registry.ts buildNameMatchResults()": "664c5177f8cf50bb",
    "marketplace-registry.ts filterNameCandidatesByGeo()": "719f326ff244b7ca",
    "trust-score-service.ts verificationSignal()": "43d1d327a8e4272b",
    "trust-score-service.ts completenessSignal()": "4bff211445ded4f2",
    "trust-score-service.ts freshnessSignal()": "46d9238b1303539f",
    "trust-score-service.ts interactionSignal()": "b316e91617506d5c",
    "trust-score-service.ts communitySignal()": "d494f152d0065ea0",
    "experience-store.ts searchGardssalgProviders(), from the query to the end": "6ac80f56990bbe8c",
    "experiences-seo.ts renderBoostedResultsHtml()": "c60c9241be6b28e1",
    "marketplace-registry.ts discover()": "6bc437b7e432ba95",
    "marketplace-registry.ts getActiveAgents()": "13caba68acd50f95",
    "catalog-offers.ts findOffers()": "b0d7ee5705c73d91",
    // The shopping planner: which producers and stops a plan has («Når vi lager en handleplan …»).
    "catalog-offers.ts itemCandidatesNear()": "b18084b37d5c922d",
    "shopping-trip.ts compareTrips()": "d8190373a4eaf901",
    "shopping-trip.ts bestTrips()": "808162053aab0b84",
    "rfb-search-widening.ts nearFirst()": "3a5565bfe43c498c",
  },
  /**
   * parseNaturalQuery(): what makes a search a name search without a name
   * being written: the words that are common in names, and where they count
   * (as a whole word; as the end of a word only when the search is one word
   * or the word stands in a producer's name).
   */
  rfbNameSearchTrigger: [
    "const nameIndicators = [\"gård\", \"gard\", \"farm\", \"mat\", \"ysteri\", \"bakeri\", \"bryggeri\", \"marked\", \"butikk\", \"kooperativ\", \"meieri\", \"slakteri\", \"gardsmat\", \"gardsutsalg\"];",
    "const indicatorIndex = queryWords.findIndex(w => { const low = w.toLowerCase().replace(/[.,!?]/g, \"\"); return nameIndicators.includes(low) || (nameIndicators.some(ind => low.endsWith(ind)) && (oneWord || isNameWord(low))); });"
  ],
  /** The functions every producer and every experience passes through on its way into a list or a search, as fingerprints. */
  listingBodies: {
    "marketplace-registry.ts rowToAgent()": "473c1ecd70d09fd1",
    "experience-store.ts listPublishedExperiences()": "9613b962201ff53d",
    "experience-store.ts discoverExperiences()": "aafa75c7e0bea543",
    "experience-store.ts discoverExperiencesRelaxed()": "74ff27bccb470618",
    "experience-store.ts queryDiscoverExperiences()": "94a2546aec7f5a2b",
    "experience-store.ts listGardssalgProviders()": "1fba596f3cb9c48c"
  },
  /** Per handler that passes a search on: a fingerprint of its lines that filter or cut a list (slik-rangerer-vi.test.ts c-18c). */
  searchHandlerCuts: [
    "routes/mcp.ts: server.registerTool(: 1f6f56a4fde47a46",
    "routes/mcp.ts: server.registerTool(: 592a688936d6a757",
    "routes/a2a.ts: async function handleMessageSend(params: any, id: any, req: : e147e253d564ef10",
    "routes/marketplace.ts: router.post(\"/discover\"): c43361daae9dbb68",
    "routes/marketplace.ts: router.get(\"/search\"): d1c8204dbda75941",
    "routes/seo.ts: router.get(\"/sok\"): e3b0c44298fc1c14",
    "services/rfb-search-widening.ts: export function widenSearch(: 97c2d7455afb2af9",
    "services/rfb-sok-search.ts: export async function runSokSearch(input: SokSearchInput): P: fbaf15f9af4afbdd",
    "routes/rfb-webmcp.ts: export async function rfbWebMcpSearch(req: Request, res: Res: e0ea7ee9733d61a2",
    "routes/rfb-kart.ts: export async function rfbKartSearch(req: Request, res: Respo: e3b0c44298fc1c14",
    "services/rfb-samtale.ts: async function hitsFor(example: ConversationExample, turn: n: d32e339735e8efa9",
    "routes/experiences-mcp.ts: server.registerTool(: c4a97d6dbe1d7b30",
    "routes/experiences-mcp.ts: server.registerTool(: e3b0c44298fc1c14",
    // A place no experience mentions: what discoverExperiencesRelaxed() finds near it, nearest first.
    "routes/experiences-a2a.ts: function messageNearPlace(text: string, { near, terms, categ: e3b0c44298fc1c14",
    // The place and the activity of a message, searched as REST /discover?q= does it. Its lines pick words and filter keys, and put the
    // hits with the most of the words first (as the page says for AI assistants), each hit once and at most 20.
    "routes/experiences-a2a.ts: function messageAsSearch(text: string, { asked, words, read : 40b30804adf9afbf",
    "routes/experiences-a2a.ts: export function handleExperiencesMessageSend(: e3b0c44298fc1c14",
    "routes/opplevelser.ts: function discoverFromFreeText(filter: DiscoverFilter, queryT: 45daf832626b4967",
    "routes/opplevelser.ts: router.get(\"/discover\"): 332e321ceede82fb",
    "routes/experiences-seo.ts: function buildExperiencesSitemapXml(): string {: fc0b69edf3223cfe",
    "routes/experiences-seo.ts: router.get(\"/opplevelser\"): e3b0c44298fc1c14",
    "routes/experiences-seo.ts: function renderGardssalgCatalogPage(opts: { typeSlug?: strin: 6197168ba0645ffc",
    "routes/experiences-seo.ts: router.get(\"/kategori/:category\"): 6d9b40dac76c93d8",
    "routes/experiences-seo.ts: router.get(\"/fylke/:fylke\"): a6ba9894857d2b36",
    "routes/experiences-seo.ts: router.get(\"/kommune/:kommune\"): f821d18f4d349430",
    "routes/experiences-seo.ts: router.get(\"/kategori/:category/:kommune\"): 6d9b40dac76c93d8",
    "routes/experiences-seo.ts: router.get(\"/tilbyder/:providerSlugOrId\"): 6d9b40dac76c93d8",
    "routes/experiences-seo.ts: function resolvePlaceGeoSort(: e3b0c44298fc1c14",
    "routes/experiences-seo.ts: router.get(\"/sok\"): a173618254aac2af",
    "routes/experiences-seo.ts: router.get(\"/for-tilbydere/finn\"): 70f2ff150c71410b",
    "routes/opplevagent-webmcp.ts: export async function opplevagentWebMcpSearch(req: Request, : 82887440d93ba538",
  ],
  /** The files that import services/billing-service.ts (p-14). */
  billingServiceImporters: ["routes/admin-billing.ts"],
  /**
   * How many times «billing_» stands in each source file, strings included
   * (p-15; fifth review, and every file since the sixth). The nine are the
   * table definitions, the billing service reads and writes its own tables,
   * and the provider file names its environment variables. None of the three
   * is on the path of a search or a list.
   */
  billingTableMentions: { "database/init.ts": 9, "services/billing-provider.ts": 4, "services/billing-service.ts": 14 } as Record<string, number>,
  /** Fifth review: in the handlers that build a list from getActiveAgents(), the lines that filter or cut it, by fingerprint (c-18d). */
  listHandlerCuts: [
    "routes/seo.ts: router.get(\"/:city\"): 93b15046450a1141",
    "routes/marketplace.ts: router.get(\"/agents\"): 5810d7ad232bc245",
  ],
  /** The routes behind the offers search and the shopping list: every sort and ORDER BY in them. */
  offerRouteOrder: {
    "routes/marketplace-catalog.ts": [
      "ORDER BY p.updated_at DESC, p.id",
      "ORDER BY p.updated_at DESC, p.id",
      "ORDER BY name_norm"
    ],
    "routes/handleliste-page.ts": []
  },
  /**
   * Every source file that calls a search or list function of the page, or
   * names the trust score. A file that starts doing so is new here and fails
   * p-10, so somebody reads it.
   */
  rankingPathFiles: [
    "_seeds/seed-expansion-v2.ts",
    "_seeds/seed-expansion-v3.ts",
    "_seeds/seed-expansion-v4.ts",
    "_seeds/seed-expansion-v5.ts",
    "_seeds/seed-expansion-v6.ts",
    "_seeds/seed-expansion-v7.ts",
    "_seeds/seed-expansion-v8.ts",
    "_seeds/seed-norway-expansion.ts",
    "_seeds/seed-oslo-real.ts",
    "database/init.ts",
    "routes/a2a.ts",
    "routes/admin-agents-duplicate-slugs.ts",
    "routes/admin-agents.ts",
    "routes/admin-hanen.ts",
    "routes/admin-outreach-pool.ts",
    "routes/admin-search-insights.ts",
    "routes/discovery.ts",
    "routes/experiences-a2a.ts",
    "routes/experiences-mcp.ts",
    "routes/experiences-seo.ts",
    "routes/marketplace-catalog.ts",
    "routes/marketplace.ts",
    "routes/mcp.ts",
    "routes/opplevagent-webmcp.ts",
    "routes/opplevelser.ts",
    "routes/rfb-kart.ts",
    "routes/rfb-webmcp.ts",
    "routes/seo.ts",
    "services/bm-events-scraper.ts",
    "services/catalog-offers.ts",
    "services/conversation-service.ts",
    "services/experience-store.ts",
    // Asks whether any experience mentions a place name; ranks nothing.
    "services/experiences-query-intent.ts",
    "services/gardssalg-booking-resolve.ts",
    "services/knowledge-service.ts",
    "services/marketplace-registry.ts",
    "services/opplevagent-dorer.ts",
    "services/rfb-kart.ts",
    "services/rfb-samtale.ts",
    "services/rfb-search-widening.ts",
    "services/rfb-sok-search.ts",
    "services/trust-score-service.ts"
  ],
  /**
   * In those files: every name (a field, a variable, a function) made of a
   * word for something paid for, or «featured». None of them is read by a
   * sort, a filter or a score. A new name fails p-11: read what it does
   * before it is listed here.
   */
  paidNames: {
    "database/init.ts": [
      "application_fee_ore",
      "billing_entitlements",
      "billing_subscriptions",
      "billing_webhook_events",
      "blocklist_plan",
      "idx_billing_entitlements_agent_id",
      "idx_billing_subscriptions_agent_id",
      "idx_billing_subscriptions_stripe_subscription_id",
      "produsent_premium_199",
      "produsent_premium_499",
      "stripe_account_id",
      "stripe_customer_id",
      "stripe_event_id",
      "stripe_fee_ore",
      "stripe_subscription_id"
    ],
    "routes/admin-hanen.ts": [
      "promoted"
    ],
    "routes/experiences-seo.ts": [
      "SearchBoostContext",
      "boostContext",
      "boostHidden",
      "boostLabel",
      "boostQ",
      "boosted",
      "boostedSection",
      "categoryBoostRaw",
      "fylkeBoostRaw",
      "hasBoost",
      "inBoost",
      "renderApproxPlacementCard",
      "renderBoostedResultsHtml",
      "splitBoostedRows"
    ],
    // «plan» is a shopping plan here (services/shopping-planner.ts), not something paid for.
    "routes/marketplace-catalog.ts": [
      "PlanItemInput",
      "plan",
      "planShopping",
      "readPlanItems",
      "shoppingPlanLimiter"
    ],
    "routes/mcp.ts": [
      "PLAN_SHOPPING_LIMIT",
      "PLAN_SHOPPING_TOOLS",
      "RFB_PLAN_SENTENCE",
      "lokal_plan_shopping",
      "pay_at_pickup",
      "plan",
      "planShopping",
      "planShoppingKey",
      "plans",
      "resolvePaymentsStripeClient"
    ],
    "routes/opplevelser.ts": [
      "GardssalgQualityPlanItem",
      "GardssalgRollbackPlanItem",
      "GsExpConflictPlanItem",
      "GsExpConflictRollbackPlanItem",
      "commission_rate",
      "getCommissionStatement",
      "ownerClaimPromoted",
      "planExperienceConflictRollback",
      "planGardssalgBookingActivation",
      "planGardssalgContentRollback",
      "planGardssalgExperienceConflictRemediation",
      "planGardssalgFieldReplacement",
      "planGardssalgRollbackVetoOverride",
      "planGardssalgWebsiteVerificationRemediation",
      "planOne",
      "promoted",
      "promoted_at"
    ],
    "routes/seo.ts": [
      "BETALING_PATH",
      "featuredCandidates",
      "featuredCards",
      "featuredChoices",
      "featuredDebioOff",
      "featuredInfo",
      "featuredKnowledge",
      "featuredOrganicAllowed",
      "planTool",
      "renderBetalingContent"
    ],
    // The plan for which venue is which place at bondensmarked.no: no payment, sort or score.
    "services/bm-events-scraper.ts": [
      "BmPlacePlan",
      "applyBmPlacePlan",
      "plan",
      "planBmPlaces"
    ],
    "services/experience-store.ts": [
      "GardssalgRollbackPlanItem",
      "planGardssalgContentRollback",
      "planGardssalgRollbackVetoOverride"
    ]
  },
  /** Every line in src/ that writes agents.trust_score, counted per file. */
  trustScoreWriters: {
    "services/marketplace-registry.ts": 1,
    "services/trust-score-service.ts": 3
  },
  /** discover(): the product match behind «varen i varelista», and how the words of a name are counted. */
  rfbDiscoverRankLines: [
    "const matchedCount = distinctiveWords.filter(w => agentName.includes(w)).length;",
    "const documented = (r: DiscoveryResult) => (productMatchMap.has(r.agent.id) ? 1 : 0);",
  ],
} as const;
