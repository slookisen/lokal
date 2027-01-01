# Testmiljø (lokal kopi med oppdiktede data)

En lokal, kjørbar kopi av hele løsningen (Rett fra Bonden, Opplevagent gårdssalg,
Finn-tannlege) med oppdiktede data — for å se på og klikke gjennom endringer før
de går i prod. Du logger inn som en oppdiktet eier uten e-post, og e-post fanges
i stedet for å sendes.

## Kommandoer

| Kommando | Hva den gjør |
|---|---|
| `npm run testmiljo` | Bygger testdata i `.testmiljo/` hvis en database mangler, og starter appen på port 3100 med innstillingene i `testmiljo.env`. Åpne <http://rettfrabonden.localhost:3100/testmiljo>. Ctrl+C stopper. |
| `npm run testmiljo:nullstill` | Sletter databasene og de fangede e-postene i `.testmiljo/` og bygger testdataene på nytt (starter ikke appen). Stopp appen først. |
| `npm run testmiljo:lagre -- <navn>` | Lagrer et øyeblikksbilde av databasene. Se «Øyeblikksbilder». |
| `npm run testmiljo:hent -- <navn>` | Setter et lagret øyeblikksbilde tilbake. Stopp appen først. |

Fungerer på Windows og Linux (ren node/tsx, ingen bash). `.testmiljo/` er i
`.gitignore`.

## Adresser

Hver plattform har sitt eget lokale navn. Nettleseren finner dem uten oppsett,
og innloggingen holder seg til navnet du logget inn på.

| Plattform | Adresse |
|---|---|
| Rett fra Bonden | <http://rettfrabonden.localhost:3100> |
| Opplevagent | <http://opplevagent.localhost:3100> |
| Finn-tannlege | <http://finn-tannlege.localhost:3100> |

Lenker og videresendinger som peker til domenene i prod, skrives om til de
lokale navnene. Det dekker vanlige sider og videresendinger, ikke alt: JSON,
statiske filer og adresser som bygges i skript, skrives ikke om. Se på
adresselinjen hvis du er i tvil om hvor du er.

`http://localhost:3100/` gir også Rett fra Bonden, men uten innlogging.

## Logg inn som eier

Åpne `/testmiljo` på plattformens adresse, for eksempel
<http://opplevagent.localhost:3100/testmiljo>. Siden lister eierne som finnes i
testdataene. «Logg inn» lager en vanlig innloggingslenke og følger den, så økten
og alt etterpå er det samme som i prod. Du logger inn på Rett fra Bonden fra
`rettfrabonden.localhost` og på Opplevagent fra `opplevagent.localhost`.

## E-post

Ingen e-post sendes. Alt appen ville sendt, ligger på `/testmiljo/epost`, nyeste
først, med emne, mottaker, innhold og tekstversjon. Lenkene i e-posten peker til
testmiljøet. Listen ligger i `.testmiljo/outbox.jsonl` og tømmes ved nullstilling.

### Kvartalsrapporten til eiere

`/testmiljo/rapport` viser hvem som får rapporten for siste hele kvartal, med
tallene bak, linjene e-posten har, og hvorfor de andre ikke får den. Det er samme
tørrkjøring som admin-ruten `GET /admin/owner-monthly-report/dry-run` gir i prod
(admin-sidene svarer ikke i testmiljøet). «Se e-posten» viser e-posten for én
produsent uten å sende den. Knappen «Send rapportene til e-postkassen» kjører
sendejobben; e-postene havner på `/testmiljo/epost`, sammen med én kontrollkopi
første gang. Avmeldingslenken i e-posten virker (testmiljøet lager en egen
signeringsverdi ved hver oppstart, så en lenke fra forrige oppstart virker ikke).
Den første rapporten gjelder januar–mars 2027. Før april 2027 viser siden et
tidligere kvartal, og det kan ikke sendes, så knappen vises ikke.
Seedingen gir «Testgården Nyeier» alle linjene, søk og manglende varer,
«Testgården Varebod» bare linjen for Google-søk, og «Testgården Nettside» så små
tall at den ikke får noen rapport. Gå til nytt kvartal med
`npm run testmiljo:nullstill`.
Flagget er `OWNER_MONTHLY_REPORT_SEND_ENABLED` (på i `testmiljo.env`, av i prod).

## Utgående kall

Tjeneren får ikke koble til noe utenfor maskinen. Forsøk vises nederst på
`/testmiljo`. Skal noe slippes gjennom, for eksempel en nettside du vil prøve
vareopphenting mot, legger du verten i `TESTMILJO_ALLOW_OUTBOUND` i
`testmiljo.env`. Sperren gjelder hovedprosessen, ikke arbeidertråder.

## Funksjonsflagg (flaggfilen)

Alle funksjonsflagg for testmiljøet settes i én fil: `testmiljo.env` i roten
av repoet. Prod leser den aldri, og testmiljøet leser ikke prod.

- **Regelen:** hvert flagg har verdien det har i prod. Unntaket er
  bakgrunnsjobber som går mot nettet, kaller en språkmodell, sender e-post
  eller skriver om data på timer. De er av her selv om de er på i prod, og hver
  slik linje er merket `# prod: … — off here because …`.
- **Prod-verdien** er bare kjent for flagg som står i `fly.toml` under `[env]`.
  Flagg som ikke står der, er enten ikke satt i prod eller satt som en
  Fly-hemmelighet, som repoet ikke ser. De har kodens standardverdi, skrevet ut.
- **«UNDER TEST»-blokken** nederst slår på det som prøves ut. Nå er det
  eierdashbordene for de oppdiktede eierne: Rett fra Bonden-eierportalen og
  gårdssalg-dashbordet med adresseskjemaet, med
  `OWNER_FEATURES_ALLOWED_SUBJECTS` satt til eiernes faste id-er fra seedingen
  (unntatt «Testgården Gratispost» og «Testgården Avslått», se under).
  Du trenger ikke sette noe selv for å se dem. Blokken slår også på
  «Produsentløftet» (`PRODUSENTLOFTET_ENABLED=1`): siden «Slik rangerer vi»,
  banneret på profiler uten eier, toppen av «For produsenter» og «For tilbydere»
  og hilsenen «Hvorfor er dette gratis?». Flagget er på i prod, og ordlyden er
  godkjent av Daniel 18.12.2026, unntatt to setninger på Opplevagent som står i
  kommentaren over flagget i `testmiljo.env`. «Sist oppdatert» på «Slik rangerer vi»
  og i guidene er dagen flagget ble slått på: `SLIK_RANGERER_VI_OPPDATERT` og
  `PRODUSENTGUIDER_OPPDATERT` (ISO-dato, f.eks. `2026-12-20`) settes sammen med
  flagget, og begge står i `fly.toml`. Uten verdi står dagen teksten sist ble endret.
- **Navn som testen finner:** testen finner bare flagg med de vanlige navnemønstrene
  (`FLAG_NAME_RE` i `src/testmiljo/testmiljo.test.ts`: blant annet `*_ENABLED`,
  `*_DISABLED`, `*_LIVE`, `*_MODE`, `*_SYNC`, `ENABLE_*`, `DISABLE_*`, `SKIP_*`),
  eller flagg som står på `FLAG_FILE_EXTRA_FLAGS` i samme fil. Et flagg med et annet
  navn må legges til på den listen, ellers ser testen det ikke.
- **Når flagget er på i prod:** flytt linjen ut av «UNDER TEST»-blokken til sin
  vanlige plass, med prod-verdien. Ikke slett den: koden leser fortsatt flagget, og
  da feiler testen (f3). Ikke la den stå to ganger: da feiler testen på duplikat (f1).
- **Nytt flagg:** `npm test` feiler hvis koden leser et flagg som ikke står i
  `testmiljo.env`, eller hvis et flagg fra `fly.toml [env]` har en annen verdi
  der uten å stå på unntakslisten i testen (`FLAG_FILE_PROD_EXCEPTIONS` i
  `src/testmiljo/testmiljo.test.ts`, med en grunn). En PR som legger til et
  flagg, legger det også inn i `testmiljo.env`.

## AI-flatene og guidene («Produsentløftet» P5)

Tre flagg står på i «UNDER TEST»-blokken. `PRODUSENT_AI_SVAR_ENABLED` og
`PRODUSENTGUIDER_ENABLED` er på i prod. `PRODUSENT_INSTRUKS_ENABLED` er av i
prod til portalene er sjekket. Ordlyden er godkjent av Daniel 18.12.2026.

- **`PRODUSENTGUIDER_ENABLED`:** fire guider. På Rett fra Bonden:
  <http://rettfrabonden.localhost:3100/guide-bli-funnet-av-ai>,
  `/guide-sju-opplysninger` og `/guide-reko-uten-nettside`. På Opplevagent:
  <http://opplevagent.localhost:3100/guide-bli-funnet-av-ai>. Guidene står i
  `sitemap.xml` og `llms.txt`, og lenkes fra «For tilbydere» (og fra «For
  produsenter» når `FOR_PRODUSENTER_PAGE_ENABLED` står på). Lenken «Sjekk om du
  står oppført» bærer `utm_source=produsentguide`, så besøkene kan telles.
- **`PRODUSENT_AI_SVAR_ENABLED`:** avsnittet «For produsenter» i
  <http://rettfrabonden.localhost:3100/llms.txt> og «For tilbydere» i
  <http://opplevagent.localhost:3100/llms.txt>, og beskrivelsen av
  `register-food-agent` i `/.well-known/agent-card.json`.
- **`PRODUSENT_INSTRUKS_ENABLED`:** tillegget i instruksen AI-assistenter får
  når de kobler seg til (`initialize` på `/mcp`). Resten av instruksen er som
  før. I prod skal dette flagget ikke på før portalene til ChatGPT og Claude er
  sjekket (akseptkriterium 5 i saken).

## 3D-kartet til de nye sidene

De to nye sidene på Rett fra Bonden (`RFB_FORSIDE_V3_ENABLED` for forsiden,
`RFB_FOR_PRODUSENTER_V2_ENABLED` for `/for-produsenter`) får et kart over Norge i
3D. Med begge bryterne av svarer rutene under 404. Er minst én på, finnes de på
Rett fra Bonden:

- <http://rettfrabonden.localhost:3100/api/kart/rfb>: ett punkt per produsent som
  er synlig i listene og har en plassering. Ingen adresse, e-post eller telefon.
  Har eieren valgt å vise bare stedet, har gården ikke noe punkt.
- <http://rettfrabonden.localhost:3100/api/kart/rfb/sok?q=honning>: de samme
  produsentene i samme rekkefølge som `/sok`. Søket åpner ingen samtale og logges
  som egen kilde `kart` i `analytics_queries`.
- `/kart3d/<fil>`: de pakkede filene. `npm run testmiljo` pakker dem ved start;
  `npm run build:kart3d` gjør det alene. Kildene ligger i `src/kart3d/`, og
  `src/kart3d/data/LES-MEG.md` forteller hvor høydedataene kommer fra.

Uten skjermkort, eller når maskinen er for treg, blir stillbildet stående.

### Den nye forsiden for kjøpere

`RFB_FORSIDE_V3_ENABLED=1` står i `testmiljo.env`, så <http://rettfrabonden.localhost:3100/>
viser den nye forsiden (bare norsk; `/en` er som før). Sett 0 for å se dagens forside.

- De nye tekstene ligger samlet i `src/routes/rfb-nye-forsider-tekster.ts`. En ny eller endret tekst må
  godkjennes først; `rfb-nye-forsider-tekster.test.ts` feiler til den er det.
- Samtalen på siden bytter spørsmål hver dag (`src/config/rfb-samtale-eksempler.ts`).
- Prøv også med «reduser bevegelse» slått på i systemet, og uten JavaScript: da står
  stillbildet, og søket går til `/sok`.

### Kortet bak hvert lys

`RFB_KARTKORT_ENABLED=1` står i `testmiljo.env`: trykk på et lys på forsiden, så kommer kortet til
produsenten, og kartet flyr dit. «Utforsk kartet» åpner kartet i hele vinduet. Sett 0 for å se
forsiden som før.

- Varene på kortet hentes fra `/api/kart/rfb/kort/<id>`. Det teller ikke som et besøk på profilen;
  det gjør først «Se profilen».
- Tekstene ligger i `src/routes/rfb-undersider-tekster.ts` og godkjennes på samme måte som de andre.

### Den nye profilsiden

`RFB_PROFIL_V2_ENABLED=1` står i `testmiljo.env`: hver profil (bare norsk) står i landskapet rundt gården,
med naboene på kartet og alt det samme innholdet under. Sett 0 for å se profilen som før.

- Landskapet nær gårdene er en egen fil. Hent den én gang med `node scripts/kart3d/hent-terreng.js src/kart3d`.
  Uten den vises landet med grovere høyder.

### «Veien dit» på profilen

`VEIEN_DIT_RFB_ENABLED=1` står i `testmiljo.env`: på den nye profilsiden åpner «Veien dit» et felt som sier hva
posisjonen brukes til. Nettleseren spør først når du trykker en gang til. Sett 0 for å se lenken som før.

- Ruta er oppdiktet og kommer fra testmiljøet selv (`ROUTING_PROVIDER=osrm`, `src/testmiljo/road-router.ts`), også på `/reise`.
- `/produsent/testgarden-last` har nøyaktig posisjon og får en rute uten ferge. `/produsent/testgarden-gratispost` får en med
  ferge. De andre får omtrentlig avstand til stedet, når stedet er kjent uten oppslag på nettet.
- Når svaret er en rute, tegner kartet den fra den blå prikken (deg) til gården, og ordene på siden viker til feltet lukkes.
  Med «Stans bevegelsen» står streken der med en gang. Uten kart (redusert bevegelse, svak maskin) står tallene i feltet alene.
- Prøv også å si nei til posisjonen, og å slå av JavaScript: knappen til Google Maps virker begge deler.
- Åpninger og klikk til Google Maps telles per dag og profil i `rfb_veien_dit_daily`, uten posisjon, og leses på
  `/admin/analytics/rfb-nye-forsider` (`veien_dit`). De er ikke med i kontaktklikkene.
- Tekstene ligger i `src/routes/rfb-undersider-tekster.ts` (`VEIEN_TEKST`) og godkjennes på samme måte som de andre.

### De nye listesidene

`RFB_LISTER_V2_ENABLED=1` står i `testmiljo.env`: søket (`/sok`), stedene (`/hamar`, `/vestland`), salgskanalene
(`/kategori`), `/mat/<vare>/<sted>` og `/verifisert-av-eier` (bare norsk) har lista på papir og de samme
produsentene som lys på kartet ved siden av. Tallet på lyset er tallet i lista. Sett 0 for å se sidene som før.
- Prøv en gård med nøyaktig sted, en med bare tettsted og en uten sted på kartet. Eieren bestemmer hva som vises.
- Tekstene ligger i `src/routes/rfb-undersider-tekster.ts` og godkjennes på samme måte som de andre.

### De andre sidene

`RFB_SIDER_V2_ENABLED=1` står i `testmiljo.env` (bare norsk). Sett 0 for å se sidene som før.
- Lesesidene (`/om`, `/personvern` og de andre) og skjemaene (`/kontakt`, `/tips-oss`): de samme ordene, med landet
  bak overskriften og en liste over delene på siden.
- `/reise`: søk fra Oslo til Trondheim. Stoppene er lys med tall, og en linje av lys viser rekkefølgen, ikke veien.
- `/samtaler`: spørsmål og svar som bobler. Kartet følger samtalen du leser.
- `/selger`: selve siden er `src/public/selger.html`, uendret. Landet og stilen legges rundt når den sendes. Søk etter
  en gård: treffene lyser, og den du velger, vises på nært hold. Eierens egne sider bak innloggingen er som før.
- En adresse som ikke finnes, for eksempel `/produsent/finnes-ikke`.

### Småsidene fra e-post, og vilkårene

`RFB_SMASIDER_V2_ENABLED=1` står i `testmiljo.env` (bare norsk). Sett 0 for å se sidene som før.
- `/vilkar`: de samme vilkårene med landet bak overskriften og en liste over delene. Den engelske teksten står nederst.
- Avmelding, «Bekreft lagerstatus», forhåndsvisningen til en gård, svaret på et eierkrav og sidene etter en betaling:
  ett bilde og et kort med de samme ordene. Lenkene med gyldig nøkkel står i e-postene på `/testmiljo`. Uten nøkkel ser
  du siden for en ugyldig lenke, for eksempel `/rapport-avmeld/feil`. Noen av dem har sin egen bryter, som er av her:
  `OUTREACH_UNSUBSCRIBE_ENABLED`, `STOCK_CHECK_EMAIL_ENABLED`, `OWNER_PREVIEW_LINKS_ENABLED` og `PAYMENTS_ENABLED`.

### Handlelista og kjøperens ordreside

`RFB_HANDEL_V2_ENABLED=1` står i `testmiljo.env`. Sett 0 for å se sidene som før.
- `HANDLELISTE_ENABLED=1` slår på `/handleliste`. Ordene, knappene og det de gjør, er de samme.
- Ordresiden `/ordre/…`: sett også `ORDER_BUYER_RECEIPTS_ENABLED=1`, send en bestilling fra handlelista, og åpne lenken i
  kvitteringen på `/testmiljo`. Sett `ORDER_MESSAGES_ENABLED=1` for å se meldingene.

### De engelske sidene

`RFB_ENGELSK_V2_ENABLED=1` står i `testmiljo.env`. Sett 0 for å se sidene som før. En side får den nye stilen på engelsk
når både denne og sidens egen bryter er på. Svensk er som før.
- Åpne `/en`, og bytt språk øverst på en side du kjenner på norsk.
- Ordene ligger i `src/routes/rfb-engelske-tekster.ts`. `src/routes/rfb-engelske-tekster.test.ts` sier hvilke som venter
  på Daniel. Bryteren kan ikke stå på i `fly.toml` før alle er godkjent.
- Filmene og «Veien dit» er bare på norsk. `/samtaler`, `/selger`, `/mat/…` og `/vilkar` finnes ikke på engelsk.
- Produsentenes egne ord står på norsk, merket som norsk, når det ikke finnes en publisert oversettelse.

### Den nye toppen på siden for produsenter

`RFB_FOR_PRODUSENTER_V2_ENABLED=1` står i `testmiljo.env`, så
<http://rettfrabonden.localhost:3100/for-produsenter> har den nye toppen (bare norsk).
Menyen, spørsmålene og svarene under er som før. Sett 0 for å se dagens side.

- Skriv «Kandal»: siden spør hvilken det er. Skriv hele navnet på en produsent: kortet
  AI-assistentene får, og gården på kartet. «Ta over profilen» går til `/selger`.
- Toppen følger «Produsentløftet» (`PRODUSENTLOFTET_ENABLED`) og sjekken på `/selger`
  (`RFB_AI_SJEKK_ENABLED`). Er sjekken av, går feltet til `/selger`.

### Åpen for en andel av de besøkende

De to bryterne kan også settes til `10`, `50` eller `100` prosent. Alt annet enn det, `1` og
`true` er av. Samme adresse får samme side hver gang, uten informasjonskapsel. Kjente roboter og
AI-assistenter får dagens side til den er åpen for alle.

På din egen maskin er du alltid én og samme besøkende, så du får enten den ene eller den andre.
Hvem som får hva, prøves i `src/routes/rfb-andel-og-maaling.test.ts`.

### Den anonyme målingen

`RFB_SIDEMAALING_ENABLED` (på her, av i drift) lar hver av de to sidene sende én melding per besøk:
om 3D-bildet eller stillbildet ble vist, og hvor raskt siden kunne brukes. Det som lagres, er
et tall per dag og type nettleser i `rfb_sidemaaling_daily`. Ingen id, ingen IP-adresse.
Tallene, og sammenligningen av de to gruppene, leses på
`/admin/analytics/rfb-nye-forsider?dager=14` med admin-nøkkelen.

### Filmene

`RFB_FORKLARINGSFILM_ENABLED=1` står i `testmiljo.env`, så hver av de to sidene har en film på 40 sekunder:
på forsiden etter bordet, på siden for produsenter etter de tre kortene. Sett 0 for å se sidene uten.

- Filmen hentes først når noen trykker på den. Alt den sier, står som tekst ved siden av.
- Hold telefonen i høyden: da får du en egen film i høydeformat.
- Filene ligger i `src/kart3d/film/`, og `LES-MEG.md` der forteller hvordan de er laget.

## WebMCP-forsøket (søkeverktøy på nettsiden)

`RFB_WEBMCP_ENABLED=1` står i «UNDER TEST»-blokken (av i prod; Daniel slår det
på med en egen flagg-PR). Da tilbyr forsiden og `/sok` på Rett fra Bonden (norsk
og `/en`) ett leseverktøy, `search_producers`, til en KI-assistent i nettleseren.
Verktøyet gir de samme produsentene, i samme rekkefølge, som søkesiden gir for de
samme ordene, uten e-post, telefon eller adresse, og det åpner ingen samtale.
Svaret kommer fra <http://rettfrabonden.localhost:3100/api/webmcp/rfb/sok?q=honning>,
som kan åpnes rett i nettleseren. Kallene logges som egen kilde `webmcp` i
`analytics_queries`. Med flagget av svarer ruten og de to skriptene 404, og sidene
er som før.

`OPPLEVAGENT_WEBMCP_ENABLED=1` står ved siden av (også av i prod, egen flagg-PR).
Da tilbyr forsiden og `/sok` på Opplevagent ett leseverktøy, `search_experiences`.
Det gir de samme opplevelsene, i samme rekkefølge, som søkesiden gir for de samme
ordene (navn, sted, kategori, pris fra med enhet når den finnes, og lenke til
opplevelsens side), uten e-post, telefon eller adresse. Gårdssalg-produsentene i
søkesidens «Produsenter»-del er ikke med i denne runden. Svaret kommer fra
<http://opplevagent.localhost:3100/api/webmcp/opplevagent/sok?q=testopplevelse>. Kallene
logges som kilde `webmcp` med `vertical_id` `experiences`. Med flagget av svarer
ruten og de to skriptene 404 på Opplevagent, og sidene er som før.

Slik ses verktøyet:

- **ChatGPTs skrivebordsapp:** åpne <http://rettfrabonden.localhost:3100/sok> eller
  <http://opplevagent.localhost:3100/sok> i appens innebygde nettleser. Verktøyet skal stå under «Site tools». Før hvilket
  grensesnitt som virket (`document.modelContext` eller `window.toolManager`). Kan
  appen ikke åpne den lokale adressen, eller har kontoen ikke site tools, føres
  det som resultat (AK8 i saken).
- **Chrome:** slå på `chrome://flags/#enable-webmcp-testing`, start Chrome på nytt,
  og installer utvidelsen «Model Context Tool Inspector». Åpne forsiden eller
  `/sok`; utvidelsen viser verktøyet og kan kalle det (for eksempel med
  `{"query": "honning"}` på Rett fra Bonden eller `{"query": "testopplevelse"}` på
  Opplevagent).

## Hva som ligger i testdataene

Alle e-postadresser er på `.invalid`-domener, alle navn er oppdiktet
(«Testgården …», «Testgjest 1» …). Faste id-er; opprettet-tidspunkter er faste,
mens besøks- og hentetider regnes fra dagen seedingen kjører (så «kommende»
forblir kommende).

- **Rett fra Bonden** (`lokal.db`): profil uten eier («Testgården Uteneier», med 37
  sidevisninger fra mennesker og 12 AI-treff, så banneret «Ta over profilen» viser
  profilens eget tall når `PRODUSENTLOFTET_ENABLED` er på; de andre profilene uten
  eier har ingen tall og viser banneret uten) · profil med ny eier og
  ingen varer · eier med varer og bestillinger (pending, confirmed, ready,
  completed, declined, cancelled) og sjekket profil (`verification_status =
  'verified'`), så «Ta imot bestillinger» kan slås på og bestillinger tas imot ·
  eier med nettside (`http://localhost/eksempel`) og varer, men usjekket profil,
  så «Ta imot bestillinger» avvises, og med fire ubehandlede vareforslag (ett merket
  «Sjekk prisen», ett uten pris merket «Pris ikke oppgitt»), så kortet «Varene dine er hentet» vises (flaggene
  `PRODUCT_IMPORT_ENABLED=pilot` og `PRODUCT_PREFETCH_OWNER_ENABLED=1` i «UNDER TEST»-blokken)
  · to profiler i en dublettgruppe (samme org.nr.) · låst profil (om-tekst og
  åpningstider låst av kundeservice i `curated_fields`) · eier uten
  «Verifisert»-merke («Testgården Gratispost»: koden gikk til en gratis
  e-postadresse, kravet har `recommendation = 'farm_email_free_mail'`), som står
  i admin-køen `claim-review-queue` som «Manuell vurdering av merket». Denne
  eieren står med vilje ikke i `OWNER_FEATURES_ALLOWED_SUBJECTS`: uten «Mine valg»
  viser `/eier/<id>/portal` kortet «Bestillinger» med teksten om at merket kommer
  når gården er bekreftet · eier med avslått merke («Testgården Avslått»: som
  over, men en admin har avslått merket, `badge_declined_at` satt, så den står ikke
  lenger i admin-køen), heller ikke i `OWNER_FEATURES_ALLOWED_SUBJECTS`; kortet «Bestillinger» ber om lenke til
  nettsiden eller org.nr.
- **Opplevagent gårdssalg** (`experiences.db`): produsent uten eier («Testsideriet
  Uteneier», med 5 AI-treff i `lokal.db`, der tallene for alle sidene ligger) · eier uten
  forespørsler · eier med besøksforespørsler i alle tilstander koden kjenner
  (venter, bekreftet kommende, bekreftet passert, nytt tidspunkt foreslått,
  avslått, utløpt, kansellert, møtt, ikke møtt).
- **Finn-tannlege** (`dental.db`): fire klinikker.
- **Forsidene («Produsentløftet» P2):** i `lokal.db` ligger én samtale der en
  kjøper spurte etter poteter nær Gjøvik og fikk det automatiske svaret om
  «Testgården Varebod» (del 2 på forsiden, og `/samtaler`), og ett
  markedsnettverk, «Testmarkedet» (søkesiden og `/markedsnettverk`). Svaret har
  samme form som et ekte automatisk svar, med kontaktdel og profillenke;
  forsiden viser det fram til kontaktdelen. To av testgårdene står i
  salgskanalen «Gårdsbutikk» og én i «Hjemlevering», så «Bla etter salgskanal»
  på `/sok` viser «2 produsenter» og «1 produsent». Del 2 viser bare spørsmål
  som står på lista i `src/config/forside-ekte-sporsmal.ts` (Daniel 18.12.2026:
  bare spørsmål som er sett over på forhånd). Lista har sju ord fra 21.12.2026
  (honning, brød, kjøtt, egg, grønnsaker, urter, fenalår), og i testmiljøet står
  i tillegg spørsmålet fra den seedede samtalen på den, så delen kan ses her. Et
  søk du selv gjør, blir en samtale, men kommer ikke på forsiden uten å stå på
  lista. Søker du på ett av de sju ordene, viser forsiden søket ditt når søket
  gir treff og nettleseren ikke er merket som vår egen (cookien fra
  `/admin/analytics/mark-owner`; da telles søket som internt). Innlogging som
  eier av en testgård endrer ikke dette. Testdataene har ingen produsent med
  urter. Den engelske forsiden (`/en`) har ikke del 2: spørsmål og svar er på
  norsk. Med
  `RFB_FORSIDE_V2_ENABLED=1` (i «UNDER TEST»-blokken) viser forsiden søk og én
  tallinje, spørsmålet, de tre eierverifiserte testgårdene og produsentbåndet.
  Byttet fra dag til dag ses først med flere enn seks verifiserte, og er prøvd
  med fast klokke i `src/routes/produsentloftet-p2.test.ts`. Tallet for AI-treff
  i tallinja og båndet vises når databasen har AI-treff. «Spørsmål og svar»
  nederst vises når `FOR_PRODUSENTER_PAGE_ENABLED` også er på.
  `OPPLEVAGENT_FORSIDE_V2_ENABLED=1` gir tilbyderbåndet og blokken for
  AI-assistenter uten kode på Opplevagents forside.

## Sikkerhet

- Seedingen leser aldri fra prod eller nettet. Den bruker appens egen
  skjema-kode (`src/database/init*.ts`), så tabellene er de ekte.
- Den nekter å kjøre (exit ≠ 0) når `NODE_ENV=production`, når `FLY_APP_NAME`
  eller `FLY_MACHINE_ID` er satt, og når en databasesti ligger utenfor en
  `.testmiljo/`-mappe.
- Oppstarteren gir appen bare arvede miljøvariabler på en tillatelsesliste. Det er
  navnene `PATH`, `PATHEXT`, `HOME`, `USER`, `USERNAME`, `LOGNAME`, `SHELL`, `LANG`,
  `LANGUAGE`, `TZ`, `TERM`, `COLORTERM`, `NO_COLOR`, `FORCE_COLOR`, `TMPDIR`, `TMP`,
  `TEMP`, `SYSTEMROOT`, `SYSTEMDRIVE`, `WINDIR`, `COMSPEC`, `USERPROFILE`, `APPDATA`,
  `LOCALAPPDATA`, `PROGRAMDATA`, `PROGRAMFILES`, `PROGRAMFILES(X86)`,
  `COMMONPROGRAMFILES`, `HOMEDRIVE`, `HOMEPATH`, `NUMBER_OF_PROCESSORS`,
  `PROCESSOR_ARCHITECTURE`, `OS`, `NODE_EXTRA_CA_CERTS`, `CI`, `TSX_TSCONFIG_PATH` og
  `TSX_DISABLE_CACHE`, og alle som begynner med `LC_`. Store og små bokstaver spiller
  ingen rolle. Navn som ser ut som hemmeligheter slippes aldri gjennom, selv om
  de skulle stå på listen: et navn med en del som `KEY`, `APIKEY`, `TOKEN`, `SECRET`,
  `PASS`, `PASSWORD`, `PAT` eller `CREDENTIAL(S)`, hvor som helst i navnet, og
  `SMTP_*`, `FLY_*` og `DATABASE_URL`. Alt annet fra skallet når ikke appen. `testmiljo.env`
  legges på etterpå og vinner over en arvet verdi. Et flagg du setter i skallet,
  kommer derfor ikke til appen: endre det i `testmiljo.env` i stedet (i din egen
  kopi, uten å committe den, for en engangstest). LLM-kall, SMTP og betalings-API-er
  er av. Bakgrunnsjobber som går mot nettet eller skriver om data på timer er slått
  av i `testmiljo.env`. Admin-sider svarer «Admin not configured» (ingen admin-nøkkel
  i testmiljøet).
- Koden i `src/testmiljo/` virker bare når `TESTMILJO=1` og miljøet ikke er
  produksjon (`NODE_ENV=production` eller en Fly-variabel). Settes `TESTMILJO`
  i produksjon, ignoreres den, og oppstarten skriver én feillinje i loggen.
  Den stopper ikke appen der.
- Lokalt nekter appen å starte ved feil oppsett: en annen verdi enn `1`,
  e-postlegitimasjon i miljøet, manglende egne databasestier, eller en `HOST`
  som åpner porten mot nettverket.
- `/testmiljo` svarer bare denne maskinen, bare på de lokale navnene, ikke
  gjennom en tunnel eller mellomtjener, og ikke på skriving fra et annet nettsted.
- Ikke publiser port 3100 (ngrok, portvideresending i editoren og lignende).
  Sjekkene over kjenner igjen de vanlige tunnelene, men ikke en som skriver om
  `Host` uten å legge til noe. Bak en slik tunnel ser alle ut som denne maskinen.
- Hastighetsgrensene per IP hoppes over i testmiljøet, siden alle lokale kall
  kommer fra 127.0.0.1. `TESTMILJO_RATE_LIMITS=on` beholder dem.
- Søket slår opp stedsnavn mot Kartverket (`ws.geonorge.no`). Sperren for utgående
  kall stopper det som standard, og forsøket vises nederst på `/testmiljo`. Vil du
  at stedsoppslaget skal virke, legger du `ws.geonorge.no` i
  `TESTMILJO_ALLOW_OUTBOUND` i `testmiljo.env`.
- Handlingstokens og agentnøkler i testdataene er faste, lesbare tekster, for
  eksempel `testmiljo-agent-<n>`, `testmiljo-ordre-<n>`, `testmiljo-claim-<n>` og
  `testmiljo-svar-<tilstand>`. De er oppdiktede og finnes bare i den lokale databasen. De
  er ikke gyldige i prod. Bruk dem aldri andre steder.

## Sjekken, forespørsler og tips («Produsentløftet» P4)

Tre flagg står på i «UNDER TEST»-blokken (`RFB_AI_SJEKK_ENABLED`,
`RFB_PROFILE_REQUESTS_ENABLED`, `OPPLEVAGENT_PROFILE_REQUESTS_ENABLED`). De to
første er på i prod, den siste er av. Ordlyden er godkjent av Daniel 18.12.2026.

- **Sjekken:** <http://rettfrabonden.localhost:3100/selger>. Søk på
  «Testgården». Hvert treff har «Se kortet», som viser det AI-assistenter får
  vite om profilen, hva som mangler, og «Ta over profilen». Et søk uten treff
  gir de to veiene inn: «Registrer deg selv» og «La oss lage profilen for deg».
- **Skjemaene:** `/lag-profilen` og `/tips-oss` på Rett fra Bonden,
  `/for-tilbydere/lag-profilen` og `/for-tilbydere/tips` på Opplevagent.
  Lenkene står nederst på sidene, under et tomt søk og på «For tilbydere».
- **Køen:** <http://rettfrabonden.localhost:3100/testmiljo/foresporsler> viser
  åpne og lukkede rader for begge plattformene. Der lukker du en rad, med eller
  uten svar på e-post. Svaret havner i e-postkassen (`/testmiljo/epost`). Ingen
  profil lages av køen: profilen lager du for hånd, og oppgir den når du lukker.
- **Testdata:** fire rader ligger i køen fra start: en forespørsel som har
  ventet over tre virkedager («Testgården Ventetid»), et ferskt tips, en
  forespørsel på Opplevagent og en lukket rad.

## Øyeblikksbilder

Et øyeblikksbilde er en lagret kopi av de tre databasene, slik at du kan komme
tilbake til en tilstand etter at du har klikket rundt.

- `npm run testmiljo:lagre -- <navn>` lagrer `lokal.db`, `dental.db` og
  `experiences.db`, og `outbox.jsonl` hvis den finnes, i
  `.testmiljo/oyeblikk/<navn>/`. Der ligger også `meta.json` med tidspunkt,
  git-commit og antall rader. Lagringen bruker SQLites egen konsistente kopi
  (`VACUUM INTO`), så appen kan gå mens du lagrer.
- `npm run testmiljo:hent -- <navn>` setter bildet tilbake. Appen må være stoppet.
  Finnes det en `-wal`-, `-shm`- eller `-journal`-fil ved en av databasene, nekter
  kommandoen og ber deg stoppe appen. Hver fil byttes atomisk for seg, ikke alle tre
  samlet. Stopper det midtveis, melder kommandoen hvilke filer som er hentet.
  Kjør `hent` på nytt. Har bildet ingen `outbox.jsonl`, slettes den fangede
  e-postlisten.
- Uten navn skriver begge kommandoene ut bildene som finnes og avslutter med feil.
- Navnet kan bare ha små bokstaver a–z, tall og bindestrek, ikke bindestrek først,
  og maks 40 tegn. Windows-reserverte navn nektes: `con`, `prn`, `aux`, `nul`,
  `com1`–`com9` og `lpt1`–`lpt9`.
- Lagrer du med et navn som finnes, erstattes det gamle bildet, men først når det
  nye er ferdig.
- Kommandoene nekter å kjøre i prod (samme sperre som seedingen), og ingen sti
  under `.testmiljo/oyeblikk` kan være en symlenke.

## Filer

- `scripts/testmiljo/seed.ts` — bygger de tre databasene (kan også kjøres
  direkte: `npx tsx scripts/testmiljo/seed.ts [--dir <…/.testmiljo>]`).
- `scripts/testmiljo/launch.ts` — oppstarteren bak npm-kommandoene.
- `scripts/testmiljo/snapshot.ts` — øyeblikksbildene (`testmiljo:lagre`, `testmiljo:hent`).
- `testmiljo.env` — innstillingene for testmiljøet (hver linje er forklart).
- `src/testmiljo/` — bryteren (`guard.ts`), oppstartssjekken (`boot.ts`), de
  lokale adressene (`hosts.ts`), sperren for utgående kall (`outbound-guard.ts`),
  e-postfangsten (`outbox.ts`) og sidene under `/testmiljo` (`router.ts`).
- `.claude/launch.json` — lar en Claude Code-økt i repoet starte testmiljøet i
  nettleserruten (oppføringen `testmiljo`).
- `tests/testmiljo.test.ts` — tester (del av `npm test`).
