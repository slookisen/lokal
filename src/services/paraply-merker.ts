/**
 * The marks of agentplatform.no and the three services, as inline SVG. `uid` keeps gradient ids unique when a mark
 * stands more than once on a page. Used by routes/agentplatform-site.ts and by the way between the sites
 * (services/paraply-overgang.ts).
 */
import type { CatalogVertical } from "./honest-count";

// The three services' own app icons (their live /favicon.svg), redrawn without
// filters and with ids prefixed so they can sit inline on one page.
export const SERVICE_MARKS: Record<CatalogVertical, (uid: string) => string> = {
  rfb: (uid: string) => `<svg viewBox="0 0 1024 1024" aria-hidden="true" focusable="false"><defs><linearGradient id="rfb-bg-${uid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#7AB83A"/><stop offset=".55" stop-color="#5A9A2E"/><stop offset="1" stop-color="#3E7A1E"/></linearGradient></defs><rect width="1024" height="1024" rx="228" fill="url(#rfb-bg-${uid})"/><path d="M512 820C512 760 512 680 512 580" stroke="#fff" stroke-width="42" stroke-linecap="round" fill="none"/><path d="M512 580C420 620 280 560 220 380C320 360 470 430 512 580Z" fill="#fff"/><path d="M512 580C604 620 744 560 804 380C704 360 554 430 512 580Z" fill="#fff"/></svg>`,
  experiences: (_uid: string) => `<svg viewBox="0 0 64 64" aria-hidden="true" focusable="false"><rect width="64" height="64" rx="17" fill="#ff5d3b"/><g transform="translate(12 13.6) scale(0.769)"><path d="M9 33 L24 11 L43 19 L31 38 Z" fill="none" stroke="#f7f4ee" stroke-width="2.4" stroke-linejoin="round" opacity="0.5"/><circle cx="9" cy="33" r="4.2" fill="#f7f4ee"/><circle cx="43" cy="19" r="4.2" fill="#f7f4ee"/><circle cx="31" cy="38" r="4.2" fill="#f7f4ee"/><path d="M24 3 C25.1 8.9 26.9 10.7 32.8 11.8 C26.9 12.9 25.1 14.7 24 20.6 C22.9 14.7 21.1 12.9 15.2 11.8 C21.1 10.7 22.9 8.9 24 3 Z" fill="#f7f4ee"/></g></svg>`,
  dental: (_uid: string) => `<svg viewBox="0 0 96 96" aria-hidden="true" focusable="false"><rect width="96" height="96" rx="19.2" fill="#0F766E"/><circle cx="40" cy="40" r="20" fill="none" stroke="#fff" stroke-width="6"/><line x1="54" y1="54" x2="70" y2="70" stroke="#fff" stroke-width="8" stroke-linecap="round"/><g transform="translate(27,18) scale(0.72)"><path d="M18 0 C8 0 2 7 2 16 C2 23 5 26 6 32 C7 39 9 46 12 46 C15 46 14 36 18 36 C22 36 21 46 24 46 C27 46 29 39 30 32 C31 26 34 23 34 16 C34 7 28 0 18 0 Z" fill="#fff"/></g></svg>`,
};

/** The company mark: a hub connecting the three services, in the colours of their lights on the front page's map. */
export const AGENTPLATFORM_MARK = `<svg viewBox="0 0 64 64" aria-hidden="true" focusable="false"><rect width="64" height="64" rx="16" fill="#0B1B2B"/><g stroke="#ffffff" stroke-opacity=".38" stroke-width="2.2" stroke-linecap="round"><path d="M32 31 19 21M32 31 45 21M32 31v14"/><path d="M19 21h26L32 45Z" stroke-opacity=".16" fill="none"/></g><circle cx="19" cy="21" r="5.6" fill="#FFB95E"/><circle cx="45" cy="21" r="5.6" fill="#FF957A"/><circle cx="32" cy="45" r="5.6" fill="#54E6D2"/><circle cx="32" cy="31" r="3.6" fill="#ffffff"/></svg>`;
