/**
 * The short film on each of Rett fra Bonden's two new pages (A2A dev-request
 * 2026-12-22-rfb-nye-forsider-kjopere-og-produsenter, S4), behind
 * RFB_FORKLARINGSFILM_ENABLED (services/rfb-nye-forsider-flags.ts).
 *
 * Each film is in two shapes, wide and upright, packed with the map's files
 * (src/kart3d/film/). Nothing of the film is fetched before somebody starts
 * it; the still picture is fetched when it comes near the screen. The film has
 * music and no speech, and everything it says stands beside it as text.
 *
 * Without script the browser's own player stands there with its buttons. With
 * script src/kart3d/film.js puts one large play button on the picture; its
 * name is the section's heading.
 */
import { kart3dEntryUrl } from "../services/rfb-kart-filer";
import { isRfbForklaringsfilmEnabled } from "../services/rfb-nye-forsider-flags";
import { esc, picture, TALL } from "./rfb-nye-forsider-grunn";
import { FILM_SVAR, FILM_TEKST as F, I_DRIFT, KJOPER_TEKST, PRODUSENT_TEKST } from "./rfb-nye-forsider-tekster";

type Film = "kjopere" | "produsenter";

/** What stands beside each film, in the order the film says it. `q` is the question somebody asks an assistant. */
const SAYS: Readonly<Record<Film, { heading: string; under: string | null; lines: ReadonlyArray<string | { q: string }> }>> = {
  kjopere: {
    heading: KJOPER_TEKST.K12, under: KJOPER_TEKST.K13,
    lines: [F.F1, { q: F.F2 }, F.F3, FILM_SVAR.kjopere, F.F4, F.F5, I_DRIFT.tilBordet, F.F6],
  },
  produsenter: {
    heading: PRODUSENT_TEKST.B5, under: null,
    lines: [F.F7, { q: F.F8 }, FILM_SVAR.produsenter, F.F10, F.F9, I_DRIFT.verifisertAvEier, I_DRIFT.nullKroner, F.F4, F.F11],
  },
};

/** The section with the film, or nothing while the switch is off or the files are not packed. */
export function filmSection(film: Film): string {
  if (!isRfbForklaringsfilmEnabled()) return "";
  const [wide, tall] = ["bred", "hoy"].map((shape) => kart3dEntryUrl(`film-${film}-${shape}.mp4`));
  const still = picture(`film-${film}-bred.webp`, `film-${film}-hoy.webp`, 'loading="lazy" decoding="async"');
  if (!wide || !tall || !still) return "";
  const { heading, under, lines } = SAYS[film];
  return `<section class="v3-kino" id="filmen" data-v3="filmen" aria-labelledby="v3-kino-tittel">
      <div class="v3-kino-topp">
        <h2 id="v3-kino-tittel">${esc(heading)}</h2>${under ? `
        <p>${esc(under)}</p>` : ""}
      </div>
      <div class="v3-lerret" id="v3-lerret">
        ${still}
        <video controls playsinline preload="none" aria-labelledby="v3-kino-tittel" aria-describedby="v3-kino-tekst">
          <source src="${tall}" type="video/mp4" media="${TALL}">
          <source src="${wide}" type="video/mp4">
        </video>
      </div>
      <ul class="v3-kino-tekst" id="v3-kino-tekst">
        ${lines.map((line) => (typeof line === "string" ? `<li>${esc(line)}</li>` : `<li><q>${esc(line.q)}</q></li>`)).join("\n        ")}
      </ul>
    </section>`;
}

/** Added to the page's own styles while the film is on. */
export const filmCss = (): string => (isRfbForklaringsfilmEnabled() ? FILM_CSS : "");

const FILM_CSS = `
  .v3-kino { display: grid; grid-template-columns: minmax(0, 2.6fr) minmax(230px, 1fr); gap: clamp(22px, 3vw, 44px); align-items: center; padding: clamp(56px, 8vw, 110px) var(--kant); background: var(--natt); color: var(--papir); --glod: #ffb45e; }
  .v3-kino-topp { grid-column: 1 / -1; }
  .v3-kino h2 { font-size: clamp(34px, min(5vw, 9vh), 76px); letter-spacing: -.038em; }
  .v3-kino-topp p { margin-top: 14px; font-size: clamp(17px, 1.5vw, 22px); }
  /* Never taller than the screen under the menu, so a phone held sideways shows the whole film. */
  .v3-lerret { position: relative; aspect-ratio: 16 / 9; width: 100%; width: min(100%, calc((100svh - 80px) * 16 / 9)); margin-inline: auto; border-radius: clamp(14px, 1.6vw, 24px); overflow: hidden; background: #0b1c22; scroll-margin-top: 72px; /* under the menu, which stays */ }
  .v3-lerret img, .v3-lerret video { position: absolute; inset: 0; width: 100%; height: 100%; display: block; object-fit: cover; }
  .v3-lerret video { object-fit: contain; }
  .v3-lerret .v3-venter { visibility: hidden; }
  .v3-lerret .v3-gar { background: #0b1c22; }
  .v3 .v3-lerret video:focus-visible { outline-offset: -4px; border-radius: clamp(14px, 1.6vw, 24px); }
  .v3-spill { position: absolute; inset: 0; width: 100%; border: 0; padding: 0; background: linear-gradient(rgba(6,26,33,.08), rgba(6,26,33,.34)); color: #16280f; cursor: pointer; display: grid; place-items: center; }
  .v3-spill[hidden] { display: none; }
  .v3-spill svg { width: clamp(76px, 9vw, 124px); height: auto; filter: drop-shadow(0 12px 30px rgba(0,12,18,.5)); transition: scale .3s cubic-bezier(.2,.8,.2,1); }
  .v3-spill:hover svg { scale: 1.06; }
  .v3 .v3-spill:focus-visible { outline-offset: -8px; border-radius: clamp(14px, 1.6vw, 24px); }
  .v3-kino-tekst { font-size: 16.5px; line-height: 1.38; }
  .v3-kino-tekst li { padding: 9px 0; border-top: 1px solid rgba(246,243,234,.2); }
  .v3-kino-tekst q { quotes: "«" "»"; color: #ffc98a; font-weight: 600; }
  @media (max-width: 899px) { .v3-kino { grid-template-columns: minmax(0, 1fr); padding: 56px 20px 52px; } }
  /* The upright film, where the upright picture is chosen: as large as the screen lets it be seen whole. */
  @media ${TALL} {
    .v3-kino { grid-template-columns: minmax(0, 1fr); }
    .v3-lerret { aspect-ratio: 9 / 16; width: min(100%, 50vh); width: min(100%, 50svh); margin-inline: auto; }
    /* What the film says, as running text: a list of lines took as much of a phone as half the film. */
    .v3-kino-tekst { font-size: 16px; line-height: 1.5; }
    .v3-kino-tekst li { display: inline; padding: 0; border: 0; }
    .v3-kino-tekst li:not(:last-child)::after { content: " · "; content: " · " / ""; opacity: .6; }
  }
  @media (max-width: 899px) and ${TALL} { .v3-kino { gap: 18px; padding: 44px 20px 40px; } }
  /* Until it is started: the middle of the still picture in the wide shape (AK10, a front page of at most seven phone
     screens). The film opens upright on the press, and the box stays so (film.js). Without script the player needs all of it. */
  @media ${TALL} and (scripting: enabled) {
    .v3-lerret:not(.v3-apnet) { aspect-ratio: 16 / 9; width: 100%; }
  }
`;
