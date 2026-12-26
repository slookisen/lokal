/**
 * The pages people read on Opplevagent, in the look of «Bank på» (A2A dev-request
 * 2026-12-26-opplevagent-gamle-sider-nytt-design-og-videresending, G3), behind
 * OPPLEVAGENT_LESESIDER_V2_ENABLED: contact, privacy, terms, «Slik rangerer vi»,
 * how the information is checked, «For tilbydere», «Slik fungerer det», the two
 * guides, and the pages behind the link for no more e-mail.
 *
 * As with the small pages (opplevagent-enkle-sider.ts) only what is around the
 * content is new. The content is the HTML each page writes today, word for word,
 * and css/enkel.css and css/lese.css draw its class names. The head stays as it
 * is, down to its first <style>. Pages in other languages are left as they are.
 */
import { bankpaaManifest } from "../services/opplevagent-bankpaa-filer";
import { isOpplevagentLesesiderV2Enabled } from "../services/opplevagent-bankpaa-flags";
import { enkelKropp, type Dor } from "./opplevagent-enkle-sider";

/** The page's own bars, which the new header and footer take the place of. */
const EGEN_TOPP = /^\s*(?:<a class="skip-link"[\s\S]*?<\/a>\s*)?(?:<header class="site-nav">[\s\S]*?<\/header>|<nav class="gom-nav">[\s\S]*?<\/nav>)/;

/** What the page says: its <main>, or else all that stands between its own header and its last footer. Null when that cannot be told. */
export function innholdAv(html: string): string | null {
  const main = /<main\b[^>]*>([\s\S]*?)<\/main>/.exec(html);
  if (main) return main[1]!;
  const start = html.indexOf("<body>");
  const end = html.lastIndexOf("<footer");
  return start < 0 || end < start ? null : html.slice(start + "<body>".length, end).replace(EGEN_TOPP, "");
}

/** `html`, a whole page as it is today, with the new surroundings; unchanged while the switch is off, the packed files are not there, or the address is one in another language. `lang`: the language of the address. */
export function medLesekropp(html: string, dor: Dor, lang?: string): string {
  if (!isOpplevagentLesesiderV2Enabled() || !bankpaaManifest() || (lang ?? "no") !== "no") return html;
  const innhold = innholdAv(html);
  if (innhold === null) return html;
  // The scripts of the page itself stand after its footer.
  const after = html.slice(Math.max(html.lastIndexOf("</footer>"), html.lastIndexOf("</main>")));
  const scripts = (after.match(/<script\b[^>]*>[\s\S]*?<\/script>/g) ?? []).join("\n");
  return enkelKropp(html, dor, innhold, scripts, true) ?? html;
}
