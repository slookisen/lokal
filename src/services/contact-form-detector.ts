// ─── Contact-form detector (offline, pure) ──────────────────────────────────
//
// dev-request 2026-10-03-rfb-kontaktskjema-henvendelser, slice 1 (endring 1,
// kartlegging): read a producer page's HTML and describe each contact form on
// it — action, method, charset, fields with a classified role, captcha, and
// whether the form is on the producer's own site — plus the reason a later
// submission lane would have to skip it.
//
// This module only READS a string. It submits nothing, fetches nothing, opens
// no DB, and has no flag or route. robots.txt is not re-implemented here: the
// pure parser in ./product-import/robots.ts (parseRobotsTxt + isPathAllowed)
// is the one to use for the form's action URL.
//
// The markup is parsed by parse5, a spec-compliant implementation of the HTML
// tokenizer AND tree builder (owner choice A, 2026-11-07, after review r1–r4
// found tokenizer bypasses each round). Everything below is derived from the
// resulting tree: comments, character references, foreign content (svg/math),
// raw-text elements, scope boundaries, <select> mode, <template> and nested
// forms are all the parser's job. On top of the tree the detector stays
// conservative: anything it cannot model exactly makes a form MORE likely to
// be skipped (captcha anywhere on the page, a "*" in a label = required, an
// unknown producer host = not same-site, a submit button posting elsewhere =
// not same-site, and the page-level conditions in ContactFormUntrustedReason
// = no form on the page is same-site), never less.
//
// "Same site" means the producer's OWN host (leading "www." stripped) or a
// subdomain of it — never a sibling, a parent, or anything else that merely
// shares a registrable domain or hosting suffix (review B2, 2026-11-05) —
// and only when the producer's website is a front page (review r2 B2).

import { defaultTreeAdapter, html as parse5Html, parse, parseFragment } from "parse5";
import type { DefaultTreeAdapterMap, DefaultTreeAdapterTypes, ParserError, TreeAdapter } from "parse5";
import { isHostedPlatformHost, isRootWebsite, normalizeHost, registrableDomain, stripWww, websiteHost } from "./claim-domain-rule";

export type ContactFieldRole =
  | "name"
  | "email"
  | "phone"
  | "company"
  | "subject"
  | "message"
  | "consent_required_own_data"
  | "optional_checkbox"
  | "hidden"
  | "other";

export type ContactFormSkipReason =
  | "captcha"
  | "annet_domene"
  | "telefon_paakrevd"
  | "melding_for_lang"
  | "mangler_meldingsfelt"
  | "mangler_epostfelt"
  | "metode_dialog";

/**
 * Why no form on a page counts as on the producer's own host (fail closed).
 *   html_for_stor            — input above CONTACT_FORM_MAX_HTML_CHARS; not parsed at all.
 *   html_for_dyp             — more than CONTACT_FORM_MAX_DEPTH open elements; parse aborted.
 *   html_for_mange_tagger    — more than CONTACT_FORM_MAX_ELEMENTS elements (parse aborted) or
 *                              more than CONTACT_FORM_MAX_END_TAGS end tags (not parsed).
 *   html_avbrutt             — the input ends inside a tag, comment, CDATA section or raw-text
 *                              element (typically a cut-off download: what follows is unknown).
 *   skjema_uten_slutttagg    — a <form> was not closed by its own </form>: the parser's form
 *                              element pointer may then attach controls outside the form's
 *                              subtree, which the tree does not show.
 *   noscript_avvik           — the page parses to different forms with scripting off
 *                              (<noscript> content as markup) than with scripting on.
 *   select_avvik             — a <select> holds markup other than option/optgroup/hr/script/
 *                              template, which browsers with the newer customizable-select
 *                              parser keep but parse5's (older) "in select" mode drops; or a
 *                              <select> was not closed by its own </select> (parse5 7.3 still
 *                              lets <textarea>/<keygen> close a select, current browsers do
 *                              not, so what follows lands elsewhere — review r5 B1).
 *   utdata_for_stor          — the survey would be larger than CONTACT_FORM_OUTPUT_FACTOR × the
 *                              html + CONTACT_FORM_OUTPUT_SLACK JSON characters (review r8 B1):
 *                              the page is not cleared; `forms` is empty (formsTotal and
 *                              pageCaptcha are still reported).
 */
export type ContactFormUntrustedReason =
  | "html_for_stor"
  | "html_for_dyp"
  | "html_for_mange_tagger"
  | "html_avbrutt"
  | "skjema_uten_slutttagg"
  | "noscript_avvik"
  | "select_avvik"
  | "utdata_for_stor";

export interface ContactFormField {
  /**
   * The `name` attribute (what the form submits), or null when absent or longer than
   * FIELD_NAME_MAX_CHARS (review r8 N2: a cut name would submit under the wrong key, so it is
   * reported as unknown instead).
   */
  name: string | null;
  /** Lower-cased input type; "textarea" / "select" for those elements. */
  type: string;
  required: boolean;
  maxLength: number | null;
  role: ContactFieldRole;
  /** Label / placeholder / aria-label text used for classification (trimmed). */
  label: string;
}

/** A submit control (`<button>`, `<input type=submit|image>`) that overrides the form's action or method. */
export interface ContactFormSubmitAction {
  /**
   * Absolute URL the control submits to (its `formaction`, else the form's action), or null if
   * unresolvable or longer than CONTACT_FORM_MAX_ACTION_CHARS (null is never same-site).
   */
  action: string | null;
  /** Its `formmethod`, lower case, or null when it has none (the form's method applies). */
  method: "get" | "post" | "dialog" | null;
}

export interface DetectedContactForm {
  /** 0-based position among ALL <form> elements on the page. */
  index: number;
  /**
   * Absolute action URL (the page URL when absent/empty), resolved against <base href>; null when
   * unresolvable or longer than CONTACT_FORM_MAX_ACTION_CHARS (review r8 B1) — null is never
   * same-site, so such a form is skipped as "annet_domene".
   */
  action: string | null;
  method: "get" | "post" | "dialog";
  /** First token of accept-charset, lower case, or null. */
  acceptCharset: string | null;
  fields: ContactFormField[];
  /**
   * Submit controls owned by the form with their own `formaction` / `formmethod` (review B1), the
   * first SUBMIT_ACTIONS_MAX_ENTRIES of them (review r8 B1). `sameSiteAsProducer` and `skipReason`
   * are computed over ALL of them before the cut.
   */
  submitActions: ContactFormSubmitAction[];
  /** Submit controls left out of `submitActions` by its entry cap (0 when none). */
  submitActionsOmitted: number;
  captcha: boolean;
  /** Page, form action AND every submit control's action are on the producer's own host. */
  sameSiteAsProducer: boolean;
  messageMaxLength: number | null;
  phoneRequired: boolean;
  hasMessageField: boolean;
  hasEmailField: boolean;
  /**
   * Names/labels of required fields the rules cannot fill ("other", or a required optional-type box such as
   * newsletter): each cut to UNFILLABLE_ENTRY_MAX_CHARS, at most UNFILLABLE_MAX_ENTRIES (review r7 B1).
   */
  unfillableRequired: string[];
  /** Required unfillable fields left out of `unfillableRequired` by its entry cap (0 when none). */
  unfillableRequiredOmitted: number;
  skipReason: ContactFormSkipReason | null;
}

export interface ContactFormSurvey {
  pageUrl: string;
  pageHost: string | null;
  /** The producer's own host ("www." stripped), or null (missing/unparseable/hosted platform/bare suffix). */
  producerDomain: string | null;
  /** Captcha script/widget found anywhere on the page (applies to every form). */
  pageCaptcha: boolean;
  /** <meta charset> / http-equiv charset of the page, lower case, or null. */
  pageCharset: string | null;
  /** Number of <form> elements on the page (contact or not). */
  formsTotal: number;
  /** Forms that have a message field and are not search/login forms. */
  forms: DetectedContactForm[];
  /** Set when no form on the page may count as same-site (see ContactFormUntrustedReason); null otherwise. */
  untrustedReason: ContactFormUntrustedReason | null;
}

/** Pages larger than this are not parsed at all (untrustedReason "html_for_stor"): bounds the parse cost. */
export const CONTACT_FORM_MAX_HTML_CHARS = 2_000_000;
/**
 * Most open elements at once. Several tree-builder steps scan the stack of
 * open elements, so the parse cost is (tokens × depth); real pages stay far
 * below this (Blink flattens the DOM at 512).
 */
export const CONTACT_FORM_MAX_DEPTH = 256;
/** Most elements created during a parse (real pages: a few thousand). */
export const CONTACT_FORM_MAX_ELEMENTS = 60_000;
/**
 * Most "</" sequences in the input. An end tag creates no element but may scan
 * the whole stack of open elements (an unmatched </h1>, </li> …), so end tags
 * are bounded separately; counting "</" over-counts (text, scripts), never under.
 */
export const CONTACT_FORM_MAX_END_TAGS = 60_000;

/**
 * Label-derived output budget per survey (review r7 B1): Σ over every reported field of its `label`
 * (counted as JSON-escaped characters) is at most max(html length, this). One label may cover many
 * fields (wrapping them, or <label for> shared by many ids), so without a total the per-field cut
 * alone let 0.4 MB of HTML produce 240 MB of output. Fields past the budget get a cut or empty
 * `label`; their role, `required` (incl. the "*" flag) and name are computed from the full text first.
 */
export const CONTACT_FORM_LABEL_BUDGET_MIN = 64 * 1024;
/** Each `unfillableRequired` entry is cut to this many characters (review r7 B1). */
export const UNFILLABLE_ENTRY_MAX_CHARS = 100;
/** At most this many `unfillableRequired` entries per form; the rest are counted in `unfillableRequiredOmitted`. */
export const UNFILLABLE_MAX_ENTRIES = 50;

/**
 * Resolved action URLs (form `action`, each `formaction`) longer than this become null (review r8
 * B1): one long action (or <base href>) was otherwise copied into every form and every submit
 * control, 148 KB of HTML → 200 MB of JSON. Null is never same-site (fail closed). 2048 is the
 * long-standing practical URL limit; a real contact form's action is far shorter.
 */
export const CONTACT_FORM_MAX_ACTION_CHARS = 2048;
/** At most this many `submitActions` per form; the rest are counted in `submitActionsOmitted` (review r8 B1). */
export const SUBMIT_ACTIONS_MAX_ENTRIES = 50;
/** A field `name` longer than this is reported as null (review r8 N2). */
export const FIELD_NAME_MAX_CHARS = 200;
/**
 * Hard ceiling on the survey (review r8 B1, owner decision "A+"): when its JSON would be longer than
 * CONTACT_FORM_OUTPUT_FACTOR × html length + CONTACT_FORM_OUTPUT_SLACK characters, the page is not
 * cleared (untrustedReason "utdata_for_stor", no forms). The per-field caps above keep ordinary
 * pages far below it; this closes the whole amplification class (r6/r7/r8) whatever path a later
 * change opens. The slack covers small pages: a fixed structure per field/form (≈100 chars for a
 * 7-char `<input>`), the minimum label budget (64 KB) and a few long actions.
 */
export const CONTACT_FORM_OUTPUT_FACTOR = 2;
export const CONTACT_FORM_OUTPUT_SLACK = 256 * 1024;

/**
 * `s` cut to at most `n` UTF-16 code units without splitting a surrogate pair (review r8 N3): a
 * high surrogate left as the last unit is dropped too.
 */
export function sliceUnits(s: string, n: number): string {
  if (s.length <= n) return s;
  if (n <= 0) return "";
  const last = s.charCodeAt(n - 1);
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? n - 1 : n);
}

/** Attribute values (decoded by the parser; first occurrence wins, as in HTML). */
type Attrs = Map<string, string>;

// ── Classification ──────────────────────────────────────────────────────────

const CAPTCHA_NAME_RE = /captcha|g-recaptcha|h-captcha|cf-turnstile|frc-/i;
/**
 * A captcha widget class: any class token containing "captcha" (g-recaptcha,
 * h-captcha, frc-captcha, my-captcha-box …) or exactly "cf-turnstile". Token
 * checks are plain substring/equality tests, never a backtracking regex over
 * the attribute (review r5 B2: `[\w-]*captcha[\w-]*` was quadratic on one long
 * token). Splitting on any JS whitespace (a superset of HTML's ASCII
 * whitespace) and matching "captcha" anywhere in a token only ever finds MORE
 * captchas than the old regex, i.e. more forms skipped (fail closed).
 */
function captchaClass(cls: string): boolean {
  if (!cls) return false;
  const lower = cls.toLowerCase();
  if (lower.includes("captcha")) return true;
  return lower.includes("cf-turnstile") && lower.split(/\s+/).includes("cf-turnstile");
}
/** script / iframe / link / img URLs of captcha providers (review N2: ALTCHA, Arkose/FunCaptcha, friendly-challenge). */
const CAPTCHA_SCRIPT_SRC_RE =
  /recaptcha|hcaptcha\.com|challenges\.cloudflare\.com\/turnstile|friendlycaptcha|friendly-challenge|frc-captcha|captcha|\baltcha|arkoselabs|funcaptcha/i;
const CAPTCHA_INLINE_RE =
  /grecaptcha|hcaptcha|turnstile\.render|friendlychallenge|friendly-challenge|data-sitekey|\baltcha|arkoselabs|arkoseenforcement|funcaptcha/i;
/** Custom-element captcha widgets: <altcha-widget>, <mt-captcha> … */
const CAPTCHA_TAG_RE = /altcha|captcha/i;

const RE_EMAIL = /e-?post|e-?mail|\bmail\b|epost/i;
const RE_PHONE = /telefon|\btlf|mobil|phone|\btel\b|\btelephone/i;
const RE_COMPANY = /firma|bedrift|company|organisa[st]ion|virksomhet|foretak|selskap/i;
const RE_SUBJECT = /emne|subject|tittel|\btopic|regarding|anledning|\bsak\b|overskrift/i;
const RE_MESSAGE = /melding|beskjed|message|kommentar|comment|henvendelse|sp(?:ø|o)rsm(?:å|a)l|question|enquiry|inquiry|\bbody\b|\btext\b|tekst|your-message/i;
const RE_NAME = /navn|\bname\b|fullname|full-name|firstname|first-name|lastname|last-name|your-name|_name\b|-name\b|name_|fornavn|etternavn/i;
const RE_NEWSLETTER = /nyhetsbrev|newsletter|markedsf(?:ø|o)ring|marketing|abonn|subscri|tilbud|kampanje|reklame|offers?\b|updates?\b|oppdatering/i;
const RE_OWN_DATA_CONSENT = /samtykke|consent|personvern|privacy|gdpr|lagr(?:es|e|ing)|\bstored?\b|behandl|opplysning|personal data|data protection|personopplysning/i;

function attrHint(a: Attrs): string {
  return [a.get("name"), a.get("id"), a.get("placeholder"), a.get("aria-label"), a.get("title"), a.get("autocomplete")]
    .filter((v): v is string => !!v)
    .map((v) => v.slice(0, MAX_HINT_CHARS)) // cut each part before joining (review r6 N3)
    .join(" ");
}

/**
 * Label / placeholder / hint text longer than this is cut (review r5 N2, r6 B1):
 * each label's text once when it is collected, a field's accumulated label text,
 * the text shown per field and the classification hint. A real label is far
 * shorter. The total label output of a survey is bounded separately
 * (CONTACT_FORM_LABEL_BUDGET_MIN, review r7 B1), since one long label may
 * cover many fields. A "*" anywhere in a label's full text is kept as a flag
 * (labelStar), so isRequired sees it even past the cut.
 */
const MAX_HINT_CHARS = 2000;

/** Collapse whitespace and cut to MAX_HINT_CHARS. */
function boundedText(s: string): string {
  return sliceUnits(cleanText(s), MAX_HINT_CHARS).trim();
}

function classify(type: string, a: Attrs, label: string, labelStar = false): ContactFieldRole {
  const hint = `${attrHint(a).slice(0, MAX_HINT_CHARS)} ${label.slice(0, MAX_HINT_CHARS)}`.slice(0, MAX_HINT_CHARS);
  const ac = (a.get("autocomplete") || "").toLowerCase();
  if (type === "hidden") return "hidden";
  if (CAPTCHA_NAME_RE.test(a.get("name") || "")) return "other";
  if (type === "checkbox") {
    if (RE_NEWSLETTER.test(hint)) return "optional_checkbox";
    const req = isRequired(a, label) || labelStar;
    if (req && RE_OWN_DATA_CONSENT.test(hint)) return "consent_required_own_data";
    return req ? "other" : "optional_checkbox";
  }
  if (type === "radio" || type === "file" || type === "password" || type === "search") return "other";
  if (type === "email" || ac === "email") return "email";
  if (type === "tel" || ac === "tel") return "phone";
  if (type === "textarea") return "message";
  if (RE_EMAIL.test(hint)) return "email";
  if (RE_PHONE.test(hint)) return "phone";
  if (RE_COMPANY.test(hint) || ac === "organization") return "company";
  if (RE_SUBJECT.test(hint)) return "subject";
  if (type !== "select" && RE_MESSAGE.test(hint)) return "message";
  if (type !== "select" && (RE_NAME.test(hint) || ac === "name" || ac === "given-name" || ac === "family-name")) {
    return "name";
  }
  return "other";
}

function isRequired(a: Attrs, label: string): boolean {
  if (a.has("required")) return true;
  if ((a.get("aria-required") || "").toLowerCase() === "true") return true;
  if (/(?:^|[\s_-])(?:required|validates-as-required|is-required|gfield_contains_required)(?:\s|$)/i.test(a.get("class") || "")) {
    return true;
  }
  return /\*/.test(label);
}

/**
 * `maxlength` by the HTML rules for non-negative integers (review N4):
 * leading whitespace, optional sign, then the leading digits ("10.5" and
 * "10abc" → 10). No digits, a negative value or an unsafe integer → null.
 */
export function parseMaxLength(value: string | undefined): number | null {
  const m = /^[\t\n\f\r ]*([+-]?)(\d+)/.exec(value || "");
  if (!m) return null;
  const v = parseInt(m[2]!, 10);
  if (!Number.isSafeInteger(v)) return null;
  if (m[1] === "-" && v !== 0) return null;
  return v;
}

/** Collapse whitespace (text from the tree is already decoded by the parser). */
function cleanText(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/**
 * The producer's own host with a leading "www." stripped, or null: website
 * missing or unparseable, a hosted/social platform (never the producer's own
 * site — isHostedPlatformHost, as in claim-domain-rule), a bare public
 * suffix such as "co.uk", or a website that is not a front page.
 *
 * Same precedence as P1 in claim-domain-rule (review r2 B2): only a ROOT
 * website (isRootWebsite: empty path, "/", or /no, /en, /home …) makes its
 * host the producer's own. A website with a path on an unknown host
 * (lokalmatportal.no/produsent/gard) is a page ABOUT the farm on someone
 * else's site, so the whole host must not count as the producer's.
 */
export function producerOwnHost(producerWebsite: string): string | null {
  const host = websiteHost(producerWebsite);
  if (!host || isHostedPlatformHost(host)) return null;
  if (!isRootWebsite(producerWebsite)) return null;
  const own = stripWww(host);
  if (registrableDomain(own) === null) return null;
  return own;
}

/**
 * Does `url` (http/https, no userinfo) live on the producer's own host
 * `ownHost` or a subdomain of it? Siblings (shop.gard.no for sub.gard.no),
 * parents (oslo.no for a.oslo.no) and other tenants of a shared suffix
 * (other.webador.no for gard.webador.no) do NOT match (review B2). PURE.
 */
export function urlIsOnProducerHost(url: string | null, ownHost: string | null): boolean {
  if (!url || !ownHost) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  if (u.username || u.password) return false;
  if (u.port) return false; // a non-default port is another origin (review r3 N3); default ports read as ""
  const host = normalizeHost(u.hostname);
  if (!host) return false;
  if (host !== ownHost && isHostedPlatformHost(host)) return false;
  return host === ownHost || host.endsWith(`.${ownHost}`);
}

// ── Detector ────────────────────────────────────────────────────────────────

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
type Template = DefaultTreeAdapterTypes.Template;
type TextNode = DefaultTreeAdapterTypes.TextNode;

const NS_HTML = parse5Html.NS.HTML;

/** Thrown from the tree adapter / error handler to abort a parse that exceeds a bound. */
class ParseLimit extends Error {
  constructor(readonly reason: ContactFormUntrustedReason) {
    super(`contact-form-detector: parse aborted (${reason})`);
  }
}

/** Parse errors that mean the input ended in the middle of a construct (html_avbrutt). */
const EOF_ERRORS: ReadonlySet<string> = new Set([
  "eof-in-tag",
  "eof-in-comment",
  "eof-in-cdata",
  "eof-in-doctype",
  "eof-in-script-html-comment-like-text",
  "eof-in-element-that-can-contain-only-text",
]);

interface Parsed {
  doc: DefaultTreeAdapterTypes.Document;
  /** The input ended inside a tag, comment, CDATA section or raw-text element. */
  eofInside: boolean;
}

/**
 * Parse `html` into a spec-compliant document tree with parse5, aborting with
 * ParseLimit when the open-element depth or the element count passes its
 * bound. With the end-tag bound checked before parsing (countEndTags), the
 * tree builder's work is at most O((elements + end tags) × depth) plus linear
 * tokenizing, i.e. bounded for any input under CONTACT_FORM_MAX_HTML_CHARS.
 *
 * `scriptingEnabled` decides how <noscript> is parsed: true = as raw text, as
 * in a browser with scripting on (the normal visitor); false = as markup.
 * sourceCodeLocationInfo is on because the form checks need to know whether a
 * <form> was closed by its own </form> (location.endTag).
 */
function parseBounded(html: string, scriptingEnabled: boolean): Parsed {
  let depth = 0;
  let elements = 0;
  let eofInside = false;
  const treeAdapter: TreeAdapter<DefaultTreeAdapterMap> = {
    ...defaultTreeAdapter,
    createElement(tagName, namespaceURI, attrs) {
      if (++elements > CONTACT_FORM_MAX_ELEMENTS) throw new ParseLimit("html_for_mange_tagger");
      return defaultTreeAdapter.createElement(tagName, namespaceURI, attrs);
    },
    onItemPush() {
      if (++depth > CONTACT_FORM_MAX_DEPTH) throw new ParseLimit("html_for_dyp");
    },
    onItemPop() {
      depth--;
    },
  };
  const doc = parse(html, {
    scriptingEnabled,
    sourceCodeLocationInfo: true,
    treeAdapter,
    // parse5 reports tokenizer errors only; they are used to spot input that ends mid-construct.
    onParseError(e: ParserError) {
      if (EOF_ERRORS.has(e.code)) eofInside = true;
    },
  });
  return { doc, eofInside };
}

/** Number of "</" in `html`, counting stops just past `limit`. Linear. */
function countEndTags(html: string, limit: number): number {
  let n = 0;
  for (let i = html.indexOf("</"); i >= 0 && n <= limit; i = html.indexOf("</", i + 2)) n++;
  return n;
}

/**
 * Decode character references in TEXT as the HTML tokenizer does (parse5 in
 * RCDATA state, so markup stays literal). Attribute values and text read from
 * the tree are already decoded by the parser; this is a utility for callers.
 */
export function decodeEntities(s: string): string {
  if (!s) return "";
  const context = defaultTreeAdapter.createElement("textarea", NS_HTML, []);
  const frag = parseFragment(context, s, {});
  return frag.childNodes.map((n) => (n.nodeName === "#text" ? (n as TextNode).value : "")).join("");
}

interface RawField {
  type: string;
  attrs: Attrs;
  /** Text of the enclosing label(s) without `for`, bounded to MAX_HINT_CHARS. */
  labelText: string;
  /** A "*" anywhere in the full text of such a label. */
  labelStar: boolean;
}

interface RawForm {
  attrs: Attrs;
  fields: RawField[];
  /** Attributes of the submit controls (button / input type=submit|image) the form OWNS. */
  submitters: Attrs[];
  captcha: boolean;
  search: boolean;
}

interface LabelCtx {
  forId: string | null;
  parts: string[];
  /** Fields inside a label without `for`. */
  fields: RawField[];
}

/** A listed form control (input / button / select / textarea) in tree order, before form ownership is resolved. */
interface Control {
  attrs: Attrs;
  /** Nearest ancestor <form> in the tree, or null. */
  ancestorForm: RawForm | null;
  /** A submit button (button / input type=submit|image). */
  submit: boolean;
  /** The field, unless the control is a button-like input or a button. */
  field: RawField | null;
}

/** What the detector reads from one parsed document. */
interface PageModel {
  /** Every HTML <form> in the document tree (template contents excluded), in tree order. */
  forms: RawForm[];
  /** href of the first <base> with an href in the tree, or undefined. */
  baseHref: string | undefined;
  pageCaptcha: boolean;
  pageCharset: string | null;
  /** `<label for=id>` text (bounded to MAX_HINT_CHARS) and whether its full text holds a "*". */
  labelFor: Map<string, { text: string; star: boolean }>;
  /** A <form> that was not closed by its own </form> (see skjema_uten_slutttagg). */
  unclosedForm: boolean;
  /** A <noscript> with non-whitespace text (raw text when scripting is on). */
  noscriptContent: boolean;
  /** A <select> whose source holds tags that the newer select parser would keep (see select_avvik). */
  selectDivergence: boolean;
}

/** Text under these elements is not label text (script, style, a textarea's default value …). */
const NON_LABEL_TEXT_PARENTS: ReadonlySet<string> = new Set([
  "script", "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext",
]);

/** Tags parse5's "in select" mode keeps inside a <select>; anything else may parse differently in current browsers. */
const SELECT_CONTENT_TAGS: ReadonlySet<string> = new Set(["option", "optgroup", "hr", "script", "template"]);
const SOURCE_TAG_RE = /<\/?([A-Za-z][^\t\n\f\r />]*)/g;

function attrsOf(el: Element): Attrs {
  const m: Attrs = new Map();
  for (const a of el.attrs) if (!m.has(a.name)) m.set(a.name, a.value);
  return m;
}

function captchaUrl(a: Attrs): boolean {
  return ["src", "data-src", "data-lazy-src", "href"].some((k) => CAPTCHA_SCRIPT_SRC_RE.test(a.get(k) || ""));
}

/** Input types HTML knows; any other value (" email", "tex t") is the Text state. */
const INPUT_TYPES: ReadonlySet<string> = new Set([
  "hidden", "text", "search", "tel", "url", "email", "password", "date", "month", "week", "time",
  "datetime-local", "number", "range", "color", "checkbox", "radio", "file", "submit", "image", "reset", "button",
]);

/** ASCII-only lower case, as HTML keyword matching ("İ"/"K" are not folded to ASCII). */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (c) => c.toLowerCase());
}

/**
 * An input's type state. `type` is an enumerated attribute: matched ASCII
 * case-insensitively and NOT whitespace-trimmed (HTML does not trim
 * enumerated attributes; review r3 B4), so " email" is an invalid value and,
 * like a missing one, the Text state.
 */
function inputTypeOf(a: Attrs): string {
  const t = asciiLower(a.get("type") ?? "text");
  return INPUT_TYPES.has(t) ? t : "text";
}

/**
 * Is this element a submit button? `<button>` unless its type is EXACTLY
 * (ASCII case-insensitively) "button" or "reset" — "button " or "\tbutton"
 * is an invalid value, i.e. submit (review r3 B4); `<input>` only when its
 * type is exactly "submit" or "image".
 */
function isSubmitControl(tag: string, a: Attrs): boolean {
  if (tag === "button") {
    const t = asciiLower(a.get("type") ?? "submit");
    return t !== "button" && t !== "reset";
  }
  if (tag === "input") {
    const t = inputTypeOf(a);
    return t === "submit" || t === "image";
  }
  return false;
}

/**
 * Read the parsed document: forms with the fields and submit buttons they
 * OWN, the document base, captcha markers, charset and labels, plus the
 * page-level conditions the detector fails closed on.
 *
 * Form ownership follows HTML's "reset the form owner": a listed control with
 * a `form` attribute belongs to the FIRST element in tree order whose id is
 * exactly that value, if that element is a <form> (else to no form); without
 * the attribute it belongs to its nearest ancestor <form>. One id map, built
 * in the same pass, keeps this O(n) however many forms share an id (review
 * r2 B3). The parser's form-element-pointer association, which can attach a
 * control outside a form's subtree, only happens for a <form> that was not
 * closed by its own </form>; such a page is flagged (unclosedForm).
 *
 * Template contents are inert (not in the document tree): they are walked for
 * captcha markers only. One iterative pass over the tree: O(nodes).
 */
function buildModel(doc: DefaultTreeAdapterTypes.Document, html: string): PageModel {
  const forms: RawForm[] = [];
  const formOf = new Map<Element, RawForm>();
  const idMap = new Map<string, Element>();
  const controls: Control[] = [];
  const labels: LabelCtx[] = [];
  let baseHref: string | undefined;
  let baseSeen = false;
  let pageCaptcha = false;
  let pageCharset: string | null = null;
  let unclosedForm = false;
  let noscriptContent = false;
  let selectDivergence = false;

  interface Frame {
    node: Node;
    form: RawForm | null;
    label: LabelCtx | null;
    /** Inside template contents. */
    inert: boolean;
  }
  const stack: Frame[] = [{ node: doc, form: null, label: null, inert: false }];
  const pushChildren = (children: Node[], form: RawForm | null, label: LabelCtx | null, inert: boolean): void => {
    for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i]!, form, label, inert });
  };

  while (stack.length > 0) {
    const { node, form, label, inert } = stack.pop()!;
    if (node.nodeName === "#text") {
      const text = (node as TextNode).value;
      const parent = node.parentNode;
      const ptag = parent && "tagName" in parent ? parent.tagName : "";
      if (ptag === "script") {
        if (CAPTCHA_INLINE_RE.test(text)) pageCaptcha = true;
      } else if (ptag === "noscript") {
        // Raw text with scripting on; a captcha in the fallback still marks the page.
        if (!inert && /\S/.test(text)) noscriptContent = true;
        if (CAPTCHA_INLINE_RE.test(text) || CAPTCHA_SCRIPT_SRC_RE.test(text)) pageCaptcha = true;
      } else if (!inert && label && !NON_LABEL_TEXT_PARENTS.has(ptag)) {
        label.parts.push(text);
      }
      continue;
    }
    if (!("tagName" in node)) {
      // Document, doctype, comment.
      if ("childNodes" in node) pushChildren(node.childNodes, form, label, inert);
      continue;
    }

    const el = node as Element;
    const tag = el.tagName;
    const isHtml = el.namespaceURI === NS_HTML;
    const a = attrsOf(el);
    const cls = a.get("class") || "";
    const markerCaptcha =
      captchaClass(cls) || a.has("data-sitekey") || CAPTCHA_NAME_RE.test(a.get("id") || "") || CAPTCHA_TAG_RE.test(tag);

    if (isHtml && tag === "template") {
      // Inert contents: captcha markers only (a page that ships one is treated as having one).
      if (markerCaptcha) pageCaptcha = true;
      pushChildren((el as Template).content.childNodes, null, null, true);
      continue;
    }
    if (tag === "script" || tag === "link") {
      if (captchaUrl(a) || markerCaptcha) pageCaptcha = true;
    } else if (!(isHtml && tag === "form" && !inert) && (markerCaptcha || ((tag === "iframe" || tag === "img") && captchaUrl(a)))) {
      if (form && !inert) form.captcha = true;
      else pageCaptcha = true;
    }

    let childForm = form;
    let childLabel = label;
    if (!inert) {
      const id = a.get("id");
      if (id && !idMap.has(id)) idMap.set(id, el); // first in tree order; "" is never an id
    }
    if (isHtml && !inert) {
      switch (tag) {
        case "base":
          // Only the FIRST <base href> in tree order sets the document base (review r2 B1).
          if (!baseSeen && a.has("href")) {
            baseSeen = true;
            baseHref = a.get("href");
          }
          break;
        case "meta": {
          const cs = a.get("charset") || (/charset=([^\s;"']+)/i.exec(a.get("content") || "")?.[1] ?? "");
          if (cs && !pageCharset) pageCharset = cs.toLowerCase();
          break;
        }
        case "form": {
          const rf: RawForm = {
            attrs: a,
            fields: [],
            submitters: [],
            captcha: markerCaptcha,
            search: (a.get("role") || "").toLowerCase() === "search",
          };
          forms.push(rf);
          formOf.set(el, rf);
          childForm = rf;
          if (!el.sourceCodeLocation?.endTag) unclosedForm = true;
          break;
        }
        case "label":
          childLabel = { forId: a.get("for") || null, parts: [], fields: [] };
          labels.push(childLabel);
          break;
        case "select": {
          const loc = el.sourceCodeLocation;
          // Closed by anything but its own </select> (<textarea>, <keygen>, <input>, a table end
          // tag, EOF …): parse5's old "in select" rules may differ from the browser's → fail closed.
          if (!loc?.endTag) {
            selectDivergence = true;
            break;
          }
          const from = loc.startTag?.endOffset ?? html.length;
          const to = loc.endTag.startOffset;
          const body = html.slice(from, Math.max(from, to));
          SOURCE_TAG_RE.lastIndex = 0;
          for (let m = SOURCE_TAG_RE.exec(body); m; m = SOURCE_TAG_RE.exec(body)) {
            if (!SELECT_CONTENT_TAGS.has(m[1]!.toLowerCase())) {
              selectDivergence = true;
              break;
            }
          }
          break;
        }
      }
      if (tag === "input" || tag === "button" || tag === "select" || tag === "textarea") {
        const submit = isSubmitControl(tag, a);
        const type = tag === "input" ? inputTypeOf(a) : tag;
        const field: RawField | null =
          tag === "button" || ["submit", "button", "reset", "image"].includes(type) ? null : { type, attrs: a, labelText: "", labelStar: false };
        if (field && label && !label.forId) label.fields.push(field);
        controls.push({ attrs: a, ancestorForm: form, submit, field });
      } else if (form && tag !== "form" && (a.get("role") || "").toLowerCase() === "search") {
        form.search = true;
      }
    }
    pushChildren(el.childNodes, childForm, childLabel, inert);
  }

  // Form ownership (see above): form="id" → first element with that id, if a <form>; else the ancestor form.
  for (const c of controls) {
    let owner: RawForm | null;
    if (c.attrs.has("form")) {
      const target = idMap.get(c.attrs.get("form")!); // exact, no trimming (review r3 B5)
      owner = target ? formOf.get(target) ?? null : null;
    } else {
      owner = c.ancestorForm;
    }
    if (!owner) continue;
    if (c.submit) owner.submitters.push(c.attrs);
    if (c.field) {
      owner.fields.push(c.field);
      if (CAPTCHA_NAME_RE.test(c.attrs.get("name") || "")) owner.captcha = true;
      if (c.field.type === "search") owner.search = true;
    }
  }

  // Each label's text is cleaned and cut ONCE (review r6 B1); a field gets a bounded copy,
  // and a field inside several labels keeps at most MAX_HINT_CHARS in all.
  const labelFor = new Map<string, { text: string; star: boolean }>();
  for (const l of labels) {
    const full = l.parts.join(" ");
    const star = full.includes("*");
    const text = boundedText(full);
    if (l.forId) labelFor.set(l.forId, { text, star });
    else {
      for (const f of l.fields) {
        if (star) f.labelStar = true;
        if (f.labelText.length < MAX_HINT_CHARS) f.labelText = sliceUnits(`${f.labelText} ${text}`, MAX_HINT_CHARS).trim();
      }
    }
  }

  return { forms, baseHref, pageCaptcha, pageCharset, labelFor, unclosedForm, noscriptContent, selectDivergence };
}

/** What decides where each form posts and what it sends; equal in two parses = the same forms. */
function formSignature(m: PageModel): string {
  return JSON.stringify([
    m.baseHref ?? null,
    m.forms.map((f) => [
      f.attrs.get("action") ?? null,
      f.attrs.get("method") ?? null,
      f.attrs.get("accept-charset") ?? null,
      f.fields.map((x) => [x.type, x.attrs.get("name") ?? null]),
      f.submitters.map((s) => [s.get("formaction") ?? null, s.get("formmethod") ?? null]),
    ]),
  ]);
}

function checkMessageLength(messageLength: number): void {
  if (typeof messageLength !== "number" || !Number.isFinite(messageLength) || messageLength < 0) {
    throw new RangeError(`contact-form-detector: messageLength must be a finite number >= 0, got ${String(messageLength)}`);
  }
}

/**
 * Describe every contact form on a page. PURE: reads `html` only.
 *
 * A form is reported when it has a message field (a textarea, or a text field
 * named/labelled like a message) and is neither a search form nor a login form
 * (password field). Whether it also has an e-mail field is reported and feeds
 * the skip reason. `messageLength` (optional) is the length of the exact
 * message the lane would send; it only feeds `skipReason`. A NaN, infinite
 * or negative `messageLength` throws a RangeError (review N3).
 *
 * The page is parsed as a browser with scripting on parses it. When it has
 * <noscript> content it is parsed a second time with scripting off; if the
 * forms differ, the page is untrusted (noscript_avvik, review r3 N1). When
 * `untrustedReason` is set, no form on the page is same-site.
 */
export function detectContactForms(
  html: string,
  pageUrl: string,
  producerWebsite: string,
  messageLength = 0,
): ContactFormSurvey {
  checkMessageLength(messageLength);
  const src = html || "";
  const pageHost = (() => {
    try {
      return normalizeHost(new URL(pageUrl).hostname);
    } catch {
      return null;
    }
  })();
  const producerDomain = producerOwnHost(producerWebsite);
  const nothing = (reason: ContactFormUntrustedReason): ContactFormSurvey => ({
    pageUrl,
    pageHost,
    producerDomain,
    pageCaptcha: false,
    pageCharset: null,
    formsTotal: 0,
    forms: [],
    untrustedReason: reason,
  });

  // Bound the parse cost: an oversized page is not parsed at all.
  if (src.length > CONTACT_FORM_MAX_HTML_CHARS) return nothing("html_for_stor");
  if (countEndTags(src, CONTACT_FORM_MAX_END_TAGS) > CONTACT_FORM_MAX_END_TAGS) return nothing("html_for_mange_tagger");
  let parsed: Parsed;
  try {
    parsed = parseBounded(src, true);
  } catch (e) {
    if (e instanceof ParseLimit) return nothing(e.reason);
    throw e;
  }
  const model = buildModel(parsed.doc, src);
  let untrusted: ContactFormUntrustedReason | null = parsed.eofInside
    ? "html_avbrutt"
    : model.unclosedForm
      ? "skjema_uten_slutttagg"
      : model.selectDivergence
        ? "select_avvik"
        : null;
  let pageCaptcha = model.pageCaptcha;
  if (model.noscriptContent) {
    try {
      const alt = buildModel(parseBounded(src, false).doc, src);
      pageCaptcha = pageCaptcha || alt.pageCaptcha;
      if (alt.selectDivergence) untrusted ??= "select_avvik";
      if (alt.unclosedForm || formSignature(alt) !== formSignature(model)) untrusted ??= "noscript_avvik";
    } catch (e) {
      if (!(e instanceof ParseLimit)) throw e;
      untrusted ??= e.reason;
    }
  }

  let baseUrl = pageUrl;
  if (model.baseHref !== undefined) {
    try {
      baseUrl = new URL(model.baseHref, pageUrl).toString(); // the URL parser strips what HTML strips
    } catch {
      /* unparseable base: the document URL is the fallback base URL */
    }
  }
  const pageSameSite = untrusted === null && urlIsOnProducerHost(pageUrl, producerDomain);

  /**
   * An action attribute resolved as a browser does: absent or EXACTLY empty →
   * the document URL, else (whitespace included, not trimmed) against <base>.
   */
  const resolved = new Map<string, string | null>();
  const resolveAction = (raw: string | undefined): string | null => {
    const key = raw ?? "";
    let r = resolved.get(key);
    if (r === undefined) {
      try {
        r = key ? new URL(key, baseUrl).toString() : new URL(pageUrl).toString();
        // Too long to report (review r8 B1): null, i.e. never same-site → the form fails closed.
        if (r.length > CONTACT_FORM_MAX_ACTION_CHARS) r = null;
      } catch {
        r = null;
      }
      resolved.set(key, r);
    }
    return r;
  };
  /** urlIsOnProducerHost, memoised per URL (many buttons often share one formaction). */
  const onHost = new Map<string | null, boolean>();
  const isOwn = (url: string | null): boolean => {
    let v = onHost.get(url);
    if (v === undefined) onHost.set(url, (v = urlIsOnProducerHost(url, producerDomain)));
    return v;
  };
  /** method / formmethod: ASCII case-insensitive, no trimming (review r3 N4); any other value is GET. */
  const parseMethod = (raw: string): "get" | "post" | "dialog" => {
    const m = asciiLower(raw);
    return m === "post" ? "post" : m === "dialog" ? "dialog" : "get";
  };

  /** Remaining label budget (JSON-escaped characters) for the whole survey (review r7 B1). */
  let labelBudget = Math.max(src.length, CONTACT_FORM_LABEL_BUDGET_MIN);
  const spendLabel = (label: string): string => {
    if (!label || labelBudget <= 0) return "";
    const cost = JSON.stringify(label).length - 2;
    if (cost <= labelBudget) {
      labelBudget -= cost;
      return label;
    }
    // Over budget: keep a prefix whose escaped length fits, then nothing more for any later field.
    let cut = sliceUnits(label, labelBudget);
    while (cut && JSON.stringify(cut).length - 2 > labelBudget) cut = sliceUnits(cut, Math.floor(cut.length / 2));
    labelBudget = 0;
    return cut.trim();
  };

  /** Output ceiling (review r8 B1, see CONTACT_FORM_OUTPUT_SLACK) and the running size of `forms`. */
  const outputLimit = CONTACT_FORM_OUTPUT_FACTOR * src.length + CONTACT_FORM_OUTPUT_SLACK;
  let outputSize = 0;
  let outputTooBig = false;

  const forms: DetectedContactForm[] = [];
  model.forms.forEach((rf, index) => {
    if (outputTooBig) return;
    const fields: ContactFormField[] = rf.fields.map((f) => {
      const id = f.attrs.get("id");
      const forLabel = id ? model.labelFor.get(id) : undefined;
      const labelText = boundedText(`${f.labelText} ${forLabel?.text ?? ""}`);
      const labelStar = f.labelStar || !!forLabel?.star;
      const role = classify(f.type, f.attrs, labelText, labelStar);
      const shown = boundedText(
        [labelText, f.attrs.get("placeholder")?.slice(0, MAX_HINT_CHARS), f.attrs.get("aria-label")?.slice(0, MAX_HINT_CHARS)]
          .filter((v): v is string => !!v)
          .join(" "),
      );
      const name = f.attrs.get("name") ?? null;
      return {
        name: name !== null && name.length > FIELD_NAME_MAX_CHARS ? null : name,
        type: f.type,
        required: f.type === "hidden" ? false : labelStar || isRequired(f.attrs, labelText),
        maxLength: parseMaxLength(f.attrs.get("maxlength")),
        role,
        label: shown,
      };
    });

    const textNames = rf.fields.filter((f) => f.type === "text").map((f) => (f.attrs.get("name") || "").toLowerCase());
    const looksLikeSearch =
      rf.search ||
      (!fields.some((f) => f.type === "textarea") &&
        textNames.length === 1 &&
        ["q", "s", "query", "search", "sok", "søk", "keyword", "keywords"].includes(textNames[0]!));
    if (looksLikeSearch) return;
    if (fields.some((f) => f.type === "password")) return;
    // Prefer a <textarea>: a single-line input drops line breaks (review N1).
    const messages = fields.filter((f) => f.role === "message");
    const message = messages.find((f) => f.type === "textarea") ?? messages[0] ?? null;
    if (!message) return;

    const action = resolveAction(rf.attrs.get("action"));
    const method = parseMethod(rf.attrs.get("method") || "get");
    const ac = (rf.attrs.get("accept-charset") || "").trim().split(/[\s,]+/)[0] || "";

    // Every submit button the form owns may be the one used; each with a
    // formaction / formmethod must stay on the producer's host. The checks
    // (sameSiteAsProducer, skipReason) run over ALL of them; only the first
    // SUBMIT_ACTIONS_MAX_ENTRIES are reported (review r8 B1).
    const submitActions: ContactFormSubmitAction[] = [];
    for (const s of rf.submitters) {
      const hasAction = s.has("formaction");
      const hasMethod = s.has("formmethod");
      if (!hasAction && !hasMethod) continue;
      submitActions.push({
        action: hasAction ? resolveAction(s.get("formaction")) : action,
        method: hasMethod ? parseMethod(s.get("formmethod") || "") : null,
      });
    }

    const unfillable = rf.fields
      .map((raw, i) => ({ rawName: raw.attrs.get("name") ?? null, f: fields[i]! }))
      .filter(({ f }) => f.required && (f.role === "other" || f.role === "optional_checkbox"));
    const unfillableRequired = unfillable
      .slice(0, UNFILLABLE_MAX_ENTRIES)
      .map(({ rawName, f }) => sliceUnits(rawName || f.label || f.type, UNFILLABLE_ENTRY_MAX_CHARS));
    // Only now, with role / required / unfillable taken from the full text, is each label charged to the budget.
    for (const f of fields) f.label = spendLabel(f.label);

    const detected: DetectedContactForm = {
      index,
      action,
      method,
      acceptCharset: ac ? ac.toLowerCase() : null,
      fields,
      submitActions,
      submitActionsOmitted: 0,
      captcha: pageCaptcha || rf.captcha,
      sameSiteAsProducer:
        pageSameSite &&
        isOwn(action) &&
        submitActions.every((s) => isOwn(s.action)),
      messageMaxLength: message.maxLength,
      phoneRequired: fields.some((f) => f.role === "phone" && f.required),
      hasMessageField: true,
      hasEmailField: fields.some((f) => f.role === "email"),
      unfillableRequired,
      unfillableRequiredOmitted: unfillable.length - unfillableRequired.length,
      skipReason: null,
    };
    detected.skipReason = formSkipReason(detected, messageLength);
    // Cut only after sameSiteAsProducer and skipReason have seen every submit control.
    if (submitActions.length > SUBMIT_ACTIONS_MAX_ENTRIES) {
      detected.submitActions = submitActions.slice(0, SUBMIT_ACTIONS_MAX_ENTRIES);
      detected.submitActionsOmitted = submitActions.length - SUBMIT_ACTIONS_MAX_ENTRIES;
    }
    // Running output size (review r8 B1): stop adding forms once the ceiling is passed, so the
    // total is never stringified when it could be huge. Each form alone is bounded by the caps.
    outputSize += jsonLength(detected) + 1;
    if (outputSize > outputLimit) {
      outputTooBig = true;
      return;
    }
    forms.push(detected);
  });

  const survey: ContactFormSurvey = {
    pageUrl,
    pageHost,
    producerDomain,
    pageCaptcha,
    pageCharset: model.pageCharset,
    formsTotal: model.forms.length,
    forms,
    untrustedReason: untrusted,
  };
  if (outputTooBig || jsonLength(survey) > outputLimit) {
    return { ...nothing("utdata_for_stor"), pageCaptcha, formsTotal: model.forms.length };
  }
  return survey;
}

/** JSON length of `v`, or Infinity when it cannot be stringified (a RangeError on a huge string). */
function jsonLength(v: unknown): number {
  try {
    return JSON.stringify(v).length;
  } catch {
    return Infinity;
  }
}

/**
 * Why a submission lane must skip this form, or null. PURE.
 *
 * `messageLength` is the length of the exact message that would be sent (count
 * CRLF line breaks as two, to be safe). A message longer than the field's
 * maxlength is skipped (`melding_for_lang`) — it is never truncated. A NaN,
 * infinite or negative `messageLength` throws a RangeError (review N3).
 */
export function formSkipReason(
  form: Pick<DetectedContactForm, "captcha" | "sameSiteAsProducer" | "phoneRequired" | "messageMaxLength" | "fields"> &
    Partial<Pick<DetectedContactForm, "hasMessageField" | "hasEmailField" | "method" | "submitActions">>,
  messageLength: number,
): ContactFormSkipReason | null {
  checkMessageLength(messageLength);
  if (form.captcha) return "captcha";
  if (!form.sameSiteAsProducer) return "annet_domene";
  // method=dialog (on the form or a submit control's formmethod) closes a
  // <dialog> and sends nothing (review N4).
  if (form.method === "dialog" || (form.submitActions ?? []).some((s) => s.method === "dialog")) return "metode_dialog";
  const hasMessage = form.hasMessageField ?? form.fields.some((f) => f.role === "message");
  if (!hasMessage) return "mangler_meldingsfelt";
  const hasEmail = form.hasEmailField ?? form.fields.some((f) => f.role === "email");
  if (!hasEmail) return "mangler_epostfelt";
  if (form.phoneRequired) return "telefon_paakrevd";
  if (form.messageMaxLength !== null && messageLength > form.messageMaxLength) return "melding_for_lang";
  return null;
}
