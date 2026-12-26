/**
 * The small pages around a visit on Opplevagent, in the look of «Bank på» (A2A
 * dev-request 2026-12-26-opplevagent-gamle-sider-nytt-design-og-videresending,
 * G2), behind OPPLEVAGENT_ENKLE_SIDER_V2_ENABLED: the form that was sent without
 * JavaScript, the receipt, the producer's and the guest's answers, the status,
 * calling a visit off, attendance, «Ta over profilen» up to the sign-in, the
 * search for one's own business, and the page that is not there.
 *
 * Only what is around the content is new. The content is the HTML each page
 * writes today, word for word, and css/enkel.css draws its class names. The
 * head stays as it is too, down to its first <style>.
 */
import { bankpaaManifest } from "../services/opplevagent-bankpaa-filer";
import { isOpplevagentEnkleSiderV2Enabled } from "../services/opplevagent-bankpaa-flags";
import { bilde, bunn, fil, medNyKropp, topp } from "./opplevagent-bankpaa-grunn";

/**
 * The picture beside the content: the same door, shut or open, or its rings close
 * up. Never a room with equipment: most of these pages carry a producer's name.
 */
export type Dor = "lukket" | "apen" | "ring";
const BILDE: Record<Dor, string> = { lukket: "navnedor-lukket", apen: "navnedor", ring: "ring" };

/** The door of a visit: it opens when the producer has said yes, and is shut again when the visit is called off. */
export function dorForBesok(booking: { status?: string | null; pre_status?: string | null }): Dor {
  return booking.status !== "cancelled" && booking.pre_status === "provider_confirmed" ? "apen" : "lukket";
}

/**
 * `html`, a whole page as it is today, with the new surroundings; unchanged while
 * the switch is off or the packed files are not there. `innhold`: the content,
 * when the page has no <main> to take it from.
 */
export function medEnkelKropp(html: string, dor: Dor, innhold?: string): string {
  if (!isOpplevagentEnkleSiderV2Enabled() || !bankpaaManifest()) return html;
  const start = html.indexOf("<main");
  const from = html.indexOf(">", start) + 1;
  const to = html.indexOf("</main>", from);
  const main = innhold ?? (start < 0 || to < 0 ? null : html.slice(from, to));
  if (main === null) return html;
  // The page's own scripts stand after its content.
  const scripts = innhold === undefined ? (html.slice(to).match(/<script\b[^>]*>[\s\S]*?<\/script>/g) ?? []).join("\n") : "";
  return enkelKropp(html, dor, main, scripts) ?? html;
}

/** The surroundings themselves. `lese`: for the pages people read (opplevagent-lesesider.ts), with their own styles on top. */
export function enkelKropp(html: string, dor: Dor, main: string, scripts: string, lese = false): string | null {
  const files = `<link rel="preload" href="${fil("font/bricolage.woff2")}" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${fil(lese ? "css/lese.css" : "css/enkel.css")}">`;
  return medNyKropp(html, files, `<a class="hopp" href="#main">Hopp til innhold</a>
${topp("enkel")}
<main id="main" class="enkel ${lese ? "lese " : ""}lys" tabindex="-1"><div class="dorside" aria-hidden="true">${bilde(BILDE[dor], "")}</div><div class="ark">${main}</div></main>
${bunn()}${scripts ? `\n${scripts}` : ""}`);
}
