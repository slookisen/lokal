/**
 * «Veien dit» on a producer's new profile page (A2A dev-request
 * 2026-12-25-veien-dit-kart-paa-profilene, S3a), behind VEIEN_DIT_RFB_ENABLED.
 *
 * Without script the button is a link to Google Maps. With it, src/kart3d/veien.js
 * makes the link a button that opens this panel; nothing is asked and nothing is
 * sent before a second press, inside it. Everything the panel shows is here:
 * the script loads nothing.
 */
import { mapboxAttribution } from "../services/mapbox-attribution";
import { serializeJsonForScript } from "../services/safe-script-json";
import { esc } from "./rfb-nye-forsider-grunn";
import { PROFIL_TEKST, VEIEN_TEKST as V } from "./rfb-undersider-tekster";
import { VEIEN_DIT_PATHS, VEIEN_DIT_TALL_PATH } from "./veien-dit-api";

/** The link that becomes the button. */
export const VEIEN_LINK_ID = "pf2-veien-lenke";

/** The way there in Google Maps, from where the visitor is. Only for a street address: without one it could lead to a wrong farm. */
export function googleRouteUrl(place: string): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(place)}`;
}

export function veienPanel(i: { id: string; mapsUrl: string; mapsText: string; script: string }): string {
  const { sporsmaal, ja, aapne: _a, personvern: _p, personvernMottaker: _m, personvernUtenfor: _u, ...tekst } = V;
  const forScript = { id: i.id, svar: VEIEN_DIT_PATHS.rfb, tall: VEIEN_DIT_TALL_PATH, tekst };
  return `
        <div class="pf2-glass pf2-veien" id="pf2-veien" role="group" aria-label="${esc(PROFIL_TEKST.veien)}" hidden>
          <style>${VEIEN_CSS}</style>
          <div data-veien="spor"><p>${esc(sporsmaal)}</p>
            <button type="button" class="pf2-knapp pf2-gull">${esc(ja)}</button></div>
          <p class="pf2-veien-svar" role="status"></p>
          <a class="pf2-knapp" href="${esc(i.mapsUrl)}" target="_blank" rel="noopener">${esc(i.mapsText)}</a>
          <div data-veien="kilde" hidden>${mapboxAttribution("mapbox", "no")}</div>
        </div>
        <script type="application/json" id="pf2-veien-data">${serializeJsonForScript(forScript)}</script>
        <script type="module" src="${esc(i.script)}"></script>`;
}

const VEIEN_CSS = `.pf2-veien{width:min(480px,100%);margin-top:14px;padding:20px;font-size:17px;line-height:1.45}.pf2-veien .pf2-knapp{width:100%;margin-top:14px;padding:0 14px}.pf2 button.pf2-knapp{font-size:17px;font-weight:600;cursor:pointer}.pf2 .pf2-veien [aria-disabled=true]{opacity:.6;cursor:default}.pf2-veien .pf2-veien-svar{margin:0;font-size:19px;font-weight:600;white-space:pre-line}.pf2-veien [data-veien=spor]:not([hidden])+.pf2-veien-svar:not(:empty){margin-top:14px}.pf2-veien .mbx{margin:18px 0 0;font-size:14.5px}.pf2-veien .mbx p:last-child{margin:0}`;
