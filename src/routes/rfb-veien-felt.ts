/**
 * «Veien dit» on a producer's new profile page (A2A dev-request
 * 2026-12-25-veien-dit-kart-paa-profilene, S3a), behind VEIEN_DIT_RFB_ENABLED.
 *
 * Without script the button is a link to Google Maps. With it, src/kart3d/veien.js
 * makes the link a button that opens this panel; nothing is asked and nothing is
 * sent before a second press, inside it. Everything the panel shows is here:
 * the script loads nothing. With a road in the answer, the map behind draws it
 * (S3b: profil.js, profil-verden.js openRoad()), where the page has the map.
 */
import { mapboxAttribution } from "../services/mapbox-attribution";
import { serializeJsonForScript } from "../services/safe-script-json";
import { esc } from "./rfb-nye-forsider-grunn";
import { KART_TEKST, PROFIL_TEKST, VEIEN_TEKST as V } from "./rfb-undersider-tekster";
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
          <button type="button" class="pf2-veien-lukk" aria-label="${esc(KART_TEKST.lukk)}"></button>
          <div data-veien="spor"><p>${esc(sporsmaal)}</p>
            <button type="button" class="pf2-knapp pf2-gull">${esc(ja)}</button></div>
          <p class="pf2-veien-svar" role="status"></p>
          <a class="pf2-knapp" href="${esc(i.mapsUrl)}" target="_blank" rel="noopener">${esc(i.mapsText)}</a>
          <div data-veien="kilde" hidden>${mapboxAttribution("mapbox", "no")}</div>
        </div>
        <script type="application/json" id="pf2-veien-data">${serializeJsonForScript(forScript)}</script>
        <script type="module" src="${esc(i.script)}"></script>`;
}

const VEIEN_CSS = `.pf2-veien{width:min(480px,100%);margin-top:14px;padding:20px;font-size:17px;line-height:1.45}.pf2-veien .pf2-knapp{width:100%;margin-top:14px;padding:0 14px}.pf2 button.pf2-knapp{font-size:17px;font-weight:600;cursor:pointer}.pf2 .pf2-veien [aria-disabled=true]{opacity:.6;cursor:default}.pf2-veien .pf2-veien-svar{margin:0;font-size:19px;font-weight:600;white-space:pre-line}.pf2-veien [data-veien=spor]:not([hidden])+.pf2-veien-svar:not(:empty){margin-top:14px}.pf2-veien .mbx{margin:18px 0 0;font-size:14.5px}.pf2-veien .mbx p:last-child{margin:0}`
  // The way out of the panel, as on the map's card (rfb-kartkort.ts).
  + `.pf2-ord .pf2-veien{position:relative}.pf2-veien [data-veien=spor] p,.pf2-veien .pf2-veien-svar{padding-right:34px}.pf2-veien-lukk{position:absolute;right:6px;top:6px;width:44px;height:44px;border:0;border-radius:12px;background:none;cursor:pointer}.pf2-veien-lukk:hover{background:rgba(246,243,234,.14)}.pf2-veien-lukk::before,.pf2-veien-lukk::after{content:"";position:absolute;left:13px;top:21px;width:18px;height:2.4px;border-radius:2px;background:var(--papir);rotate:45deg}.pf2-veien-lukk::after{rotate:-45deg}`
  // While the map shows the road (profil.js), the page's words step back, as for a card. The panel stays where it is.
  // On a phone the answer lifts them up in front of the farm's own light (in a low window the question does too): darker there, so they can be read.
  + `.pf2-sti,.pf2-ord>*{transition:opacity .35s}.pf2-rute .pf2-topp::before{opacity:0}.pf2-rute .pf2-sti,.pf2-rute .pf2-ord>:not(.pf2-veien),.pf2-rute .pf2-topp .pf2-note{opacity:0;visibility:hidden;transition:opacity .35s,visibility 0s .35s}.kl-navn.kl-fra{width:20px;height:20px;padding:0;border:4px solid #fff;border-radius:50%;background:#2f7de1;box-shadow:0 0 0 2px rgba(4,18,24,.55),0 0 16px 4px rgba(120,180,255,.6)}html:has(.pf2-veien:not([hidden])) #pwa-install-btn{visibility:hidden!important}@media (max-width:899px){.pf2-topp:has(.pf2-veien:not([hidden])>[data-veien=spor][hidden])::before{background:linear-gradient(rgba(4,18,24,.5),rgba(4,18,24,.35) 12%,rgba(4,18,24,.84) 32%,rgba(4,18,24,.95) 60%)}.pf2-veien{padding:16px 18px}.pf2-veien .pf2-knapp{margin-top:12px}.pf2-veien .mbx{margin-top:10px;font-size:14px;line-height:1.4}.pf2-veien .mbx p{margin:0 0 4px}}@media (max-width:899px) and (max-height:740px){.pf2-topp:has(.pf2-veien:not([hidden]))::before{background:linear-gradient(rgba(4,18,24,.5),rgba(4,18,24,.35) 12%,rgba(4,18,24,.84) 32%,rgba(4,18,24,.95) 60%)}}@media (prefers-reduced-motion:reduce){.pf2-sti,.pf2-ord>*,.pf2-rute .pf2-ord>*{transition:none}}`;
