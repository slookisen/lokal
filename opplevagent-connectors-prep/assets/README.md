# Opplevagent MCP Apps — catalog screenshots

Katalog-klare skjermbilder av de to live `ui://opplevagent/...`-kortene
(`experiences-list`, `experience-detail`), produsert for Anthropics
connectors-katalog og gjenbrukt som valgfrie screenshots i
ChatGPT Apps-innsendingen. Se `prompts.txt` for prompt/bilde-paring.

## 320px-verifisering (AC3)

`generate-screenshots.js` måler begge korttypene ved en 320px bred skjerm hver gang
den kjøres. Sist kjørt 2026-12-25: ingen av dem flyter ut til siden.

## Hvordan bildene ble laget

`generate-screenshots.js` leser kortene (`EXPERIENCES_LIST_HTML`,
`EXPERIENCE_DETAIL_HTML`) fra `src/routes/opplevagent-widgets.ts` og fyller dem med
det verktøyene på https://opplevagent.no/mcp svarte. Svarene ligger uendret i
`live-data.json`. Bildene tas ved 420px CSS-bredde og 3x skala (1260px brede;
katalogen krever minst 1000px), fordi kortene vises i en smal kolonne i chatten.

Kjør på nytt når kortene endres, med ferske svar:
```
node opplevagent-connectors-prep/assets/generate-screenshots.js --fetch
```
Krever Playwright + en Chromium-binær (`PLAYWRIGHT_CHROMIUM_PATH` om den ikke
er på standard søkesti). Sett så `rendered` i `scripts/gen-connector-packs.ts`.

## Før bildene brukes

Kontroller hver pris, varighet og lenke i bildene på tilbyderens egen side. Første
utvalg 2026-12-25 viste en hvalsafari på 9–10 timer som 2,5 timer, fordi katalogen
hadde feil. Ta heller ikke med alkohol: katalogomtalen er markedsføring.

## Filer
- `01-experiences-list-kajakktur.png` — `experiences-list`-kortet.
- `02-experience-detail-arctic-explorer.png`, `03-experience-detail-kajakk-oslofjorden.png` —
  `experience-detail`-kortet.
- `prompts.txt` — prompten til hvert bilde (katalogkrav).
- `live-data.json` — svarene fra verktøyene som bildene viser.
