# Opplevagent MCP Apps — catalog screenshots

Katalog-klare skjermbilder av de to live `ui://opplevagent/...`-kortene
(`experiences-list`, `experience-detail`), produsert for Anthropics
connectors-katalog og gjenbrukt som valgfrie screenshots i
ChatGPT Apps-innsendingen. Se `prompts.txt` for prompt/bilde-paring.

## 320px-verifisering (AC3)

Testet 2026-08-24 (`generate-screenshots.js`, `testWidths: [320]`): begge
kort-typene rendret ved en 320px CSS-viewport uten horisontal overflow
(`document.documentElement.scrollWidth <= clientWidth`, målt automatisk,
ikke antatt). **Resultat: OK — ingen fiks nødvendig.** Begge maler bruker
`viewport-width=device-width` + flyt-layout (ingen faste breddepiksler,
`badge`-spennene er `inline-block` og wrapper naturlig), så dette var
forventet, men bekreftet mekanisk fremfor antatt.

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

## Filer
- `01-experiences-list-troms.png`, `04-experiences-list-hvalsafari.png` —
  `experiences-list`-kortet.
- `02-experience-detail-arctic-explorer.png`, `03-experience-detail-hvalsafari-tromso.png` —
  `experience-detail`-kortet.
- `prompts.txt` — prompten til hvert bilde (katalogkrav).
- `live-data.json` — svarene fra verktøyene som bildene viser.

Bildene viser ingen alkohol: katalogomtalen er markedsføring.
