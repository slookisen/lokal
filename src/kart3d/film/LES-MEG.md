# Filmene på de to nye sidene

To filmer på 40 sekunder, hver i bredde og høyde. Bryter: `RFB_FORKLARINGSFILM_ENABLED`. Koden: `src/routes/rfb-forklaringsfilm.ts`.

| Fil | Side | Størrelse |
| --- | --- | --- |
| `film-kjopere-bred.mp4` | forsiden | 1920 × 1080, 30 bilder i sekundet |
| `film-kjopere-hoy.mp4` | forsiden, telefon i høyden | 720 × 1280, 30 bilder i sekundet |
| `film-produsenter-bred.mp4` | for produsenter | 1600 × 900, 25 bilder i sekundet |
| `film-produsenter-hoy.mp4` | for produsenter, telefon i høyden | 720 × 1280, 25 bilder i sekundet |

`.webp`-filene med samme navn er stillbildet som står på siden til noen starter filmen.

- Høyst 8 MB per film. Testen `rfb-forklaringsfilm.test.ts` feiler ellers.
- H.264 og AAC, med innholdsfortegnelsen først i fila, så filmen starter før alt er hentet.
- Alt som kan leses i filmene, er godkjent ordlyd og står i `src/routes/rfb-nye-forsider-tekster.ts`. Endres ordene, må filmen tas opp på nytt.
- Ingen produsent nevnes ved navn uten å ha sagt ja.
- Bildene er tegnet på datamaskin fra samme kart og åker som sidene. Høydedataene er de samme som i `../data/LES-MEG.md`.
- Musikken er laget fra bunnen av for filmene. Ingen andre har rettigheter til den.
