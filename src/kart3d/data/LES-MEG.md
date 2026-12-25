# Terrenget på 3D-kartet

Norge fra åpne høydedata, i to størrelser: den lille til telefon, den store til PC.

| Fil | Innhold |
|---|---|
| `hoyde-1024.bin`, `hoyde-2048.bin` | meter over havet, 1024 × 355 og 2048 × 710 punkter |
| `normal-2048.webp`, `normal-4096.webp` | bakkens helning (rød, grønn) og hvor åpent det ligger (blå) |
| `maske-1024.webp`, `maske-2048.webp` | Norge (rød), alt land (grønn), avstand til kysten (blå) |

**Kilder** (sidene som viser kartet, skal kreditere dem):

- Høydene: Terrain Tiles på AWS (https://registry.opendata.aws/terrain-tiles/), zoomnivå 7. Der er dataene for området
  GMTED2010 og SRTM («courtesy of the U.S. Geological Survey») og ETOPO1 (NOAA). Det står i filenes eget felt
  `x-amz-meta-x-imagery-sources`. Terrain Tiles har Kartverkets data først fra zoomnivå 10, så de er ikke brukt her.
- Riksgrensene og kysten i maskene: Natural Earth, 1:10 mill. (fritt tilgjengelig, «public domain»), gjennom npm-pakken
  `world-atlas` (ISC), fila `countries-10m.json`.

**Høydefilene.** Hvert punkt er `v = round(sqrt(meter / 2210) * 1023)`, rad for rad. Lagret er forskjellen fra
`venstre + over - skrått over` (0 utenfor kanten), skrevet som `d * 2` for d ≥ 0 og `-d * 2 - 1` ellers: først den lave
byten for alle punktene, så den høye. `../hoyde.js` leser dem.

**Landskapet nær gårdene** er for stort for git (172 MB) og ligger som en fil på GitHub-utgivelsen `kart-terreng-1`.
`../terreng.json` har adressen, størrelsen og sha256, og `scripts/kart3d/hent-terreng.js` henter den når bildet til
driften bygges. Uten fila tegner kartet landet med dataene over.

- Rutene: 36 × 36 km med 100 m mellom punktene, og 144 × 144 km med 400 m. Med er steder med en
  produsent, og noen få til (`ALSO` i skriptet).
- Høydene: Terrain Tiles på AWS, zoomnivå 11 og 10. Der er dataene for Norge fra Kartverkets digitale terrengmodell
  («© Kartverket»).
- Markslaget (åker, skog, vann): © ESA WorldCover-prosjektet 2021, med bearbeidede Copernicus Sentinel-data (2021),
  CC BY 4.0. Sidene som viser landskapet, krediterer begge (`PROFIL_TEKST.bakken`).
- Ny utgave: `python scripts/kart3d/lag-terreng.py` (står øverst i fila), ny utgivelse med nytt navn, og nye tall i
  `../terreng.json`.
- Lokalt: `node scripts/kart3d/hent-terreng.js src/kart3d` legger fila der testmiljøet leser den.

**Projeksjonen** står i `../projeksjon.js`. Den og filene her hører sammen.
