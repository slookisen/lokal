# Porselenskartet

Norge i porselen med gull der klinikkene er, på finn-tannlege.com. `../kart.js` tegner det i nettleseren.

| Fil | Innhold |
|---|---|
| `hoyde.bin` | høyden på porselenet, 1024 × 355 punkter |
| `lys.webp` | lyset og skyggene på porselenet sett rett ovenfra, med gullet i |
| `form.webp` | glasurens helning (rød, grønn) og hvor gullet ligger (blå) |
| `skygge.webp` | skyggen på bordet |

Bildene i `../bilder/` (kartet, speilet og tennene) er tegnet på datamaskin med de samme skriptene. Det er ingen
fotografier her.

**Kilder** (bunnen av sidene krediterer dem, `dental-v2.ts`):

- Høydene: `../../kart3d/data/hoyde-2048.bin`, altså Terrain Tiles på AWS med GMTED2010 og SRTM («courtesy of the U.S.
  Geological Survey») og ETOPO1 (NOAA). Se `../../kart3d/data/LES-MEG.md`.
- Riksgrensen og kysten: Natural Earth, 1:10 mill.
- Gullet: klinikkene i oversikten den 25. desember 2026. Et enkeltpersonforetak ligger aldri på sin egen adresse, men
  midt mellom de andre klinikkene i samme postnummer, distrikt eller poststed. Regelen er den samme som i
  `src/services/dental-kart.ts`. Fila med klinikkene skal ikke i git.

**Høydefila.** 12 bit per punkt. Lagret er forskjellen fra `venstre + over - skrått over` (0 utenfor kanten), skrevet
som `d * 2` for d ≥ 0 og `-d * 2 - 1` ellers: først den lave byten for alle punktene, så den høye.

**Ny utgave.** I en tom mappe med Blender som Python-modul (`bpy`), `numpy`, `scipy`, `scikit-image` og `Pillow`, med
skriptene fra `scripts/porselen`. Hvordan hvert skript kalles, står øverst i det.

1. `prep.py`: høydene og klinikkene til tabeller.
2. `bake.py`, så `pakk.py`: filene i denne mappa.
3. `kart.py` to ganger, så `stillbilder.py`: stillbildene av kartet. Kameraene der og `STILLS` i `../kamera.js` hører
   sammen: stillbildet ligger på skjermen til det levende kartet er klart, og de to skal falle oppå hverandre.
4. `speil.py` og `tann.py`, så `tilnett.py`: speilet og de sju tannscenene med 20 bilder hver.
