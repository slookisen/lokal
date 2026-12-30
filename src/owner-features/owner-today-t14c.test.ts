/**
 * owner-today-t14c.test.ts — slice T14c (A2A dev-request 2026-10-30-rfb-eierportal-testrunde-1):
 * the approved «I dag» texts on the RFB owner-feature registry.
 *
 * Source of truth: A2A marketing-drafts/2026-11-25-rfb-eierportal-tekstpakke-t14c-i-dag.md
 * (VEDTATT, fix-up 4 2026-12-14), section «Tekster per nøkkel». Every row below is one
 * variant row of that pack, NO and EN copied verbatim with the pack's example values
 * substituted ({t1}=24, {t2}=72, {n}=10, {c}=50, {g}=24, {d}=3). The «Eksempel» part of
 * the pack's cells is documentation only and not part of the text.
 *
 *   r-*  each variant row: the exact NO/EN text, for every combination of the variant
 *        flags the row does not fix (buyerReceiptsOn, agentActionsOn, messagesOn,
 *        autocompleteOn, orderCapV2On).
 *   k-*  exactly the 19 OK keys have `today`; the 7 UAVKLART keys and auto.debio do not;
 *        no live entry has `today`; the gårdssalg registry has none.
 *   g-*  AK10 over all flag combinations and min / example / 4-digit numbers: ≤ 240 chars,
 *        not starting with «I dag»/«Today», no «{», «undefined» or «NaN».
 *   n-*  N6 pluralisation pinned as a deliberate choice («1 timer» / «1 hours»).
 *   f-*  the new facts (autocompleteGraceHours, autocompleteDefaultDays, agentActionsOn,
 *        messagesOn) follow the same env readers as the code.
 *
 * Pure (no DB). Standalone: npx tsx src/owner-features/owner-today-t14c.test.ts
 * Wired into `npm test` by tests/test.ts.
 */

import { OWNER_FEATURE_REGISTRY, GARDSSALG_OWNER_FEATURE_REGISTRY, ownerFeatureEntryForEnv, ownerFeatureStatus, type OwnerFeatureEntry } from "./registry";
import type { ForProdusenterFacts } from "./today-facts";

export interface TestSummary { passed: number; failed: number; failures: string[] }

/** The 19 keys with «Status: OK» in the pack. */
export const T14C_TODAY_KEYS = [
  "orders.pause", "orders.pickup_times", "orders.buyer_ai", "orders.messages", "orders.auto_close",
  "orders.daily_cap", "orders.min_value", "orders.lead_time", "orders.delivery", "orders.auto_confirm",
  "payments.pay_at_pickup", "notify.order_sms", "notify.report", "notify.milestones", "notify.changes",
  "auto.categories", "auto.affiliations", "auto.photos", "connect.own_ai",
] as const;

/** UAVKLART (7) and VENTER (auto.debio): no «I dag» line now (styrets vedtak V26). */
export const T14C_NO_TODAY_KEYS = [
  "contact.email_mode", "products.import", "orders.gardssalg", "payments.prepay",
  "stats.share_partner", "comms.beta", "comms.featured", "auto.debio",
] as const;

type Flags = Partial<Pick<ForProdusenterFacts, "buyerReceiptsOn" | "agentActionsOn" | "messagesOn" | "autocompleteOn" | "orderCapV2On">>;
interface PackRow { key: string; variant: string; facts: Flags; no: string; en: string }

/** One entry per variant row of the pack (29 rows for 19 keys). */
const PACK_ROWS: PackRow[] = [
  { key: "orders.pause", variant: "alltid", facts: {}, no: "Det finnes ingen egen ferieknapp. Slår du av «Ta imot bestillinger», får kunden kontaktinformasjonen din i stedet, og profilen er fortsatt synlig. Slå den på igjen når du er tilbake.", en: "There is no separate holiday switch. If you switch off “Accept orders”, the customer gets your contact details instead, and your profile stays visible. Switch it back on when you are back." },
  { key: "orders.pickup_times", variant: "alltid", facts: {}, no: "Du og kunden avtaler hentetiden for hver bestilling. Når du bekrefter, kan du legge inn et tidspunkt som kunden kan se. Faste hentetider finnes ikke.", en: "You and the customer agree the pickup time for each order. When you confirm, you can enter a time the customer can see. There are no fixed pickup times." },
  { key: "orders.buyer_ai", variant: "`buyerReceiptsOn` på og `agentActionsOn` på", facts: { buyerReceiptsOn: true, agentActionsOn: true }, no: "Kunden kan avbestille bestillingen selv, fra lenken i e-postkvitteringen eller med en AI-assistent. Du får e-post når det skjer. Kunden kan ikke endre varene i bestillingen.", en: "The customer can cancel the order themselves, from the link in the e-mail receipt or with an AI assistant. You get an e-mail when it happens. The customer cannot change the items in the order." },
  { key: "orders.buyer_ai", variant: "`buyerReceiptsOn` på og `agentActionsOn` av", facts: { buyerReceiptsOn: true, agentActionsOn: false }, no: "Kunden kan avbestille fra bestillingssiden, som kunden får lenke til på e-post, og du får e-post når det skjer. En AI-assistent kan ikke avbestille for kunden. Varene kan ikke endres i bestillingen.", en: "The customer can cancel from the order page, which the customer gets a link to by e-mail, and you get an e-mail when it happens. An AI assistant cannot cancel for the customer. The items cannot be changed in the order." },
  { key: "orders.buyer_ai", variant: "`buyerReceiptsOn` av og `agentActionsOn` på", facts: { buyerReceiptsOn: false, agentActionsOn: true }, no: "Kunden kan avbestille bestillingen med en AI-assistent, og du får e-post når det skjer. Kunden kan ikke endre varene i bestillingen.", en: "The customer can cancel the order with an AI assistant, and you get an e-mail when it happens. The customer cannot change the items in the order." },
  { key: "orders.buyer_ai", variant: "`buyerReceiptsOn` av og `agentActionsOn` av og `messagesOn` av", facts: { buyerReceiptsOn: false, agentActionsOn: false, messagesOn: false }, no: "Kunden kan ikke avbestille eller endre bestillingen gjennom Rett fra Bonden, heller ikke med en AI-assistent.", en: "The customer cannot cancel or change the order through Rett fra Bonden, not even with an AI assistant." },
  { key: "orders.buyer_ai", variant: "`buyerReceiptsOn` av og `agentActionsOn` av og `messagesOn` på", facts: { buyerReceiptsOn: false, agentActionsOn: false, messagesOn: true }, no: "Kunden kan ikke avbestille eller endre bestillingen selv, heller ikke med en AI-assistent. Unntak: skriver du til kunden i «Mine ordrer», får kunden e-post med lenke til bestillingssiden og kan avbestille der.", en: "The customer cannot cancel or change the order themselves, not even with an AI assistant. Exception: if you write to the customer in “Mine ordrer”, the customer gets an e-mail with a link to the order page and can cancel there." },
  { key: "orders.messages", variant: "`messagesOn` på OG `buyerReceiptsOn` på OG `agentActionsOn` på", facts: { messagesOn: true, buyerReceiptsOn: true, agentActionsOn: true }, no: "Kunden kan sende deg meldinger om en bestilling, via lenken i e-postkvitteringen eller med en AI-assistent. Du får dem på e-post og svarer i «Mine ordrer».", en: "The customer can send you messages about an order, via the link in the e-mail receipt or with an AI assistant. You get them by e-mail and reply in “Mine ordrer”." },
  { key: "orders.messages", variant: "`messagesOn` på OG `buyerReceiptsOn` på OG `agentActionsOn` av", facts: { messagesOn: true, buyerReceiptsOn: true, agentActionsOn: false }, no: "Kunden kan sende deg meldinger om en bestilling fra bestillingssiden, som kunden får lenke til på e-post. Du får dem på e-post og svarer i «Mine ordrer».", en: "The customer can send you messages about an order from the order page, which the customer gets a link to by e-mail. You get them by e-mail and reply in “Mine ordrer”." },
  { key: "orders.messages", variant: "`messagesOn` på OG `buyerReceiptsOn` av OG `agentActionsOn` på", facts: { messagesOn: true, buyerReceiptsOn: false, agentActionsOn: true }, no: "Kunden kan sende deg meldinger om en bestilling med en AI-assistent. Du får dem på e-post og svarer i «Mine ordrer».", en: "The customer can send you messages about an order with an AI assistant. You get them by e-mail and reply in “Mine ordrer”." },
  { key: "orders.messages", variant: "`messagesOn` på OG `buyerReceiptsOn` av OG `agentActionsOn` av", facts: { messagesOn: true, buyerReceiptsOn: false, agentActionsOn: false }, no: "Kunden kan ikke skrive til deg først. Skriver du til kunden i «Mine ordrer», får kunden e-post med lenke til bestillingssiden og kan svare der, hvis kunden har oppgitt e-post. Svaret får du på e-post.", en: "The customer cannot write to you first. If you write to the customer in “Mine ordrer”, the customer gets an e-mail with a link to the order page and can reply there, if they gave an e-mail address. You get the reply by e-mail." },
  { key: "orders.messages", variant: "ellers (`messagesOn` av)", facts: { messagesOn: false }, no: "Kunden kan ikke sende deg meldinger etter at bestillingen er sendt. Kundens kontaktinformasjon står i e-posten om bestillingen. Har kunden oppgitt e-post, går svaret ditt til kunden når du svarer på e-posten.", en: "The customer cannot send you messages after the order is sent. The customer's contact details are in the order e-mail. If the customer gave an e-mail address, your reply goes to the customer when you reply to that e-mail." },
  { key: "orders.auto_close", variant: "`autocompleteOn` på (ORDER_AUTOCOMPLETE_ENABLED)", facts: { autocompleteOn: true }, no: "En bekreftet bestilling lukkes av seg selv 24 timer etter hentetiden du la inn. Uten hentetid lukkes den 3 dager etter bekreftelsen. Du kan lukke den før med «Hentet».", en: "A confirmed order closes by itself 24 hours after the pickup time you entered. Without a pickup time it closes 3 days after confirmation. You can close it earlier with “Hentet”." },
  { key: "orders.auto_close", variant: "`autocompleteOn` av", facts: { autocompleteOn: false }, no: "Bekreftede bestillinger lukkes ikke av seg selv. Når kunden har hentet, trykker du «Hentet».", en: "Confirmed orders do not close by themselves. When the customer has picked up, you press “Hentet”." },
  { key: "orders.daily_cap", variant: "`orderCapV2On` av (grensen B4)", facts: { orderCapV2On: false }, no: "Du kan få inntil 10 bestillinger de siste 24 timene. Kommer det flere, får kunden kontaktinformasjonen din i stedet. Grensen kan du ikke endre.", en: "You can get up to 10 orders in the last 24 hours. If more come, the customer gets your contact details instead. You cannot change the limit." },
  { key: "orders.daily_cap", variant: "`orderCapV2On` på (grensene T11)", facts: { orderCapV2On: true }, no: "Får du flere enn 50 bestillinger på én dag, tar vi ikke imot flere til deg resten av dagen. Kundene får da kontaktinformasjonen din i stedet. Grensen kan du ikke endre.", en: "If you get more than 50 orders in one day, we do not accept more for you for the rest of the day. The customers then get your contact details instead. You cannot change the limit." },
  { key: "orders.min_value", variant: "alltid (eksempel fra spec, ordrett)", facts: {}, no: "Det er ikke noe minstebeløp for bestillinger.", en: "There is no minimum amount for orders." },
  { key: "orders.lead_time", variant: "alltid (eksempel fra spec, ordrett)", facts: {}, no: "Kunden kan bestille når som helst. Dere avtaler hentetiden for hver bestilling.", en: "The customer can order at any time. You agree the pickup time for each order." },
  { key: "orders.delivery", variant: "alltid (eksempel fra spec, ordrett)", facts: {}, no: "Kunden henter alltid varene hos deg. Levering er ikke mulig.", en: "The customer always picks up the goods from you. Delivery is not possible." },
  { key: "orders.auto_confirm", variant: "alltid (eksempel fra spec, ordrett)", facts: {}, no: "Du bekrefter eller avslår hver bestilling selv. Svarer du ikke, får du en påminnelse etter 24 timer, og etter 72 timer blir bestillingen kansellert.", en: "You confirm or decline each order yourself. If you do not answer, you get a reminder after 24 hours, and after 72 hours the order is cancelled." },
  { key: "payments.pay_at_pickup", variant: "alltid", facts: {}, no: "Kunden kan alltid velge å betale deg når varene hentes. Betalingen skjer mellom deg og kunden.", en: "The customer can always choose to pay you when the goods are picked up. The payment is between you and the customer." },
  { key: "notify.order_sms", variant: "alltid", facts: {}, no: "Du får beskjed om nye bestillinger på e-post, ikke på SMS. Vi sender ikke SMS til produsenter.", en: "You are told about new orders by e-mail, not by text message. We do not send text messages to producers." },
  { key: "notify.report", variant: "alltid (eksempel fra spec, ordrett)", facts: {}, no: "Vi sender ingen rapport på e-post. Tallene ser du i eierportalen.", en: "We do not send a report by e-mail. You can see the numbers in the owner portal." },
  { key: "notify.milestones", variant: "alltid", facts: {}, no: "Vi sender ingen e-post når profilen når 100, 500 eller 1000 visninger. Tallene ser du i eierportalen.", en: "We do not send an e-mail when your profile reaches 100, 500 or 1000 views. You can see the numbers in the owner portal." },
  { key: "notify.changes", variant: "alltid", facts: {}, no: "Vi sender ingen e-post når noe endres på profilen din. Endringene ser du i endringsloggen i eierportalen.", en: "We do not send an e-mail when something changes on your profile. You can see the changes in the change log in the owner portal." },
  { key: "auto.categories", variant: "alltid", facts: {}, no: "Vi plasserer profilen din i salgskanaler som Gårdsbutikk og Selvplukk, ut fra teksten på profilen. Det skjer hver dag. Valget her endrer ikke det.", en: "We place your profile in sales channels such as Farm shop and Pick-your-own, based on your profile text. This happens every day. This choice does not change that." },
  { key: "auto.affiliations", variant: "alltid", facts: {}, no: "Profilen din viser markeder, andelslag og nettverk du er koblet til. Du kan ikke skjule dem her.", en: "Your profile shows markets, cooperatives and networks you are linked to. You cannot hide them here." },
  { key: "auto.photos", variant: "alltid", facts: {}, no: "Vi henter ikke bilder fra nettsiden din. Valget her endrer ikke det.", en: "We do not fetch photos from your website. This choice does not change that." },
  { key: "connect.own_ai", variant: "alltid", facts: {}, no: "Din egen AI-assistent kan ikke kobles til eierportalen. Du svarer på bestillinger i e-posten eller i «Mine ordrer».", en: "Your own AI assistant cannot be connected to the owner portal. You answer orders in the e-mail or in “Mine ordrer”." },
];

const FLAG_NAMES = ["buyerReceiptsOn", "agentActionsOn", "messagesOn", "autocompleteOn", "orderCapV2On"] as const;

/** The pack's example values. */
function exampleFacts(base: ForProdusenterFacts): ForProdusenterFacts {
  return {
    ...base,
    reminderHours: 24, autocancelHours: 72, dailyCap: 10,
    orderLimits: { ...base.orderLimits, producerCeilingPerDay: 50 },
    autocompleteGraceHours: 24, autocompleteDefaultDays: 3,
  };
}

/** Every assignment of the five variant flags. */
function allFlagCombos(): Required<Flags>[] {
  const out: Required<Flags>[] = [];
  for (let m = 0; m < 1 << FLAG_NAMES.length; m++) {
    const f = {} as Required<Flags>;
    FLAG_NAMES.forEach((n, i) => { f[n] = !!(m & (1 << i)); });
    out.push(f);
  }
  return out;
}

export async function runOwnerTodayT14cTests(opts: { log?: boolean } = {}): Promise<TestSummary> {
  let passed = 0;
  let failed = 0;
  const failures: string[] = [];
  const log = opts.log !== false;
  const ok = (cond: boolean, name: string) => {
    if (cond) { passed++; if (log) console.info(`  ✓ ${name}`); }
    else { failed++; failures.push(name); if (log) console.info(`  ✗ ${name}`); }
  };

  try {
    const tf = require("./today-facts") as typeof import("./today-facts");
    const base = exampleFacts(tf.currentForProdusenterFacts({} as NodeJS.ProcessEnv));
    // The registry as it applies with every flag off. T17: orders.daily_cap is `live` behind
    // ORDER_OWNER_DAILY_CAP_ENABLED + ORDER_CAP_V2_ENABLED and keeps its approved text in whileFlagOff.
    const FLAGS_OFF = OWNER_FEATURE_REGISTRY.map((e) => ({ ...ownerFeatureEntryForEnv(e, {}), status: ownerFeatureStatus(e, {}) }) as OwnerFeatureEntry);
    const byKey = new Map<string, OwnerFeatureEntry>(FLAGS_OFF.map((e) => [e.key, e]));
    const combos = allFlagCombos();

    // ── r: every variant row, verbatim ──────────────────────────────────────
    ok(PACK_ROWS.length === 29, "r-00: 29 variant rows for the 19 keys");
    ok(new Set(PACK_ROWS.map((r) => r.key)).size === T14C_TODAY_KEYS.length && T14C_TODAY_KEYS.every((k) => PACK_ROWS.some((r) => r.key === k)), "r-00b: the rows cover exactly the 19 OK keys");
    PACK_ROWS.forEach((row, i) => {
      const e = byKey.get(row.key);
      const name = `r-${String(i + 1).padStart(2, "0")}: ${row.key} [${row.variant}]`;
      if (!e?.today) { ok(false, `${name}: entry has no today`); return; }
      const matching = combos.filter((c) => Object.entries(row.facts).every(([k, v]) => (c as any)[k] === v));
      const wrong = matching.filter((c) => {
        const t = e.today!({ ...base, ...c });
        return t.no !== row.no || t.en !== row.en;
      });
      ok(matching.length > 0 && wrong.length === 0, `${name}: exact NO/EN for all ${matching.length} matching flag combinations${wrong.length ? ` (wrong for ${JSON.stringify(wrong[0])}: ${JSON.stringify(e.today!({ ...base, ...wrong[0] }))})` : ""}`);
    });
    // Every flag combination lands on exactly one pack row per key (no uncovered branch).
    for (const key of T14C_TODAY_KEYS) {
      const rows = PACK_ROWS.filter((r) => r.key === key);
      const uncovered = combos.filter((c) => rows.filter((r) => Object.entries(r.facts).every(([k, v]) => (c as any)[k] === v)).length !== 1);
      ok(uncovered.length === 0, `r-cover ${key}: every flag combination matches exactly one pack row`);
    }

    // ── k: which entries carry `today` ──────────────────────────────────────
    const withToday = FLAGS_OFF.filter((e) => e.today).map((e) => e.key).sort();
    ok(JSON.stringify(withToday) === JSON.stringify([...T14C_TODAY_KEYS].sort()), `k-01: exactly the 19 OK keys have today (got ${withToday.join(", ")})`);
    for (const k of T14C_NO_TODAY_KEYS) {
      const e = byKey.get(k);
      ok(!!e && !e.today, `k-02 ${k}: exists and has no today (UAVKLART / VENTER)`);
    }
    ok(OWNER_FEATURE_REGISTRY.every((e) => e.status !== "live" || !e.today), "k-03: no live entry has today");
    ok(T14C_TODAY_KEYS.every((k) => byKey.get(k)?.status === "coming_soon" && (k === "orders.daily_cap" || k === "orders.auto_confirm" || !byKey.get(k)?.liveFlag)), "k-04: the 19 entries are still coming_soon with the flags off (orders.daily_cap T17 and orders.auto_confirm T18b have flags)");
    ok(GARDSSALG_OWNER_FEATURE_REGISTRY.every((e) => !e.today), "k-05: the gårdssalg registry has no today");

    // ── g: AK10 over all fact combinations ──────────────────────────────────
    const numberSets: Array<Partial<ForProdusenterFacts>> = [
      {},
      { reminderHours: 1, autocancelHours: 1, dailyCap: 1, autocompleteGraceHours: 1, autocompleteDefaultDays: 1, orderLimits: { ...base.orderLimits, producerCeilingPerDay: 1 } },
      { reminderHours: 9999, autocancelHours: 9999, dailyCap: 9999, autocompleteGraceHours: 9999, autocompleteDefaultDays: 9999, orderLimits: { ...base.orderLimits, producerCeilingPerDay: 9999 } },
    ];
    const problems: string[] = [];
    let checked = 0;
    for (const e of FLAGS_OFF.filter((x) => x.today)) {
      for (const nums of numberSets) for (const c of combos) {
        const t = e.today!({ ...base, ...nums, ...c });
        for (const lang of ["no", "en"] as const) {
          const s = t[lang];
          checked++;
          if (typeof s !== "string" || !s.trim()) problems.push(`${e.key}.${lang}: empty`);
          else {
            if (s.length > 240) problems.push(`${e.key}.${lang}: ${s.length} chars`);
            if (/^\s*(i dag|today)\b/i.test(s)) problems.push(`${e.key}.${lang}: starts with I dag/Today`);
            if (/undefined|NaN|\{/.test(s)) problems.push(`${e.key}.${lang}: contains undefined/NaN/{`);
          }
        }
      }
    }
    ok(checked > 0 && problems.length === 0, `g-01: AK10 holds for ${checked} texts ${[...new Set(problems)].slice(0, 5).join("; ")}`);

    // ── n: N6 pluralisation — deliberate choice ─────────────────────────────
    // Pack review N6: the texts write «{t1} timer», «{t2} timer», «{g} timer», «{d} dager»
    // (EN «hours»/«days»). The approved wording is kept as written; with a value of 1
    // the line reads «1 timer» / «1 dager». This test pins that as a deliberate choice
    // (no new inflected wording invented); change it only together with a new approved text.
    const one = { ...base, reminderHours: 1, autocancelHours: 1, autocompleteGraceHours: 1, autocompleteDefaultDays: 1, autocompleteOn: true };
    const ac = byKey.get("orders.auto_confirm")!.today!(one);
    ok(ac.no.includes("etter 1 timer, og etter 1 timer") && ac.en.includes("after 1 hours, and after 1 hours"), "n-01: N6 — orders.auto_confirm keeps «1 timer» / «1 hours» (deliberate, pack review N6)");
    const cl = byKey.get("orders.auto_close")!.today!(one);
    ok(cl.no.includes("1 timer etter hentetiden") && cl.no.includes("1 dager etter bekreftelsen") && cl.en.includes("1 hours after") && cl.en.includes("1 days after"), "n-02: N6 — orders.auto_close keeps «1 timer»/«1 dager» (deliberate, pack review N6)");

    // ── f: the new facts read the code's env readers ────────────────────────
    const fOff = tf.currentForProdusenterFacts({} as NodeJS.ProcessEnv);
    ok(fOff.autocompleteGraceHours === 24 && fOff.autocompleteDefaultDays === 3 && fOff.agentActionsOn === false && fOff.messagesOn === false, "f-01: defaults: {g}=24, {d}=3, agent actions and messages off");
    const fOn = tf.currentForProdusenterFacts({ ORDER_AUTOCOMPLETE_GRACE_HOURS: "12", ORDER_AUTOCOMPLETE_DEFAULT_DAYS: "5", ORDER_AGENT_ACTIONS_ENABLED: "1", ORDER_MESSAGES_ENABLED: "true" } as any);
    ok(fOn.autocompleteGraceHours === 12 && fOn.autocompleteDefaultDays === 5 && fOn.agentActionsOn === true && fOn.messagesOn === true, "f-02: env set: {g}=12, {d}=5, agent actions and messages on");
    const lc = require("../services/order-lifecycle") as typeof import("../services/order-lifecycle");
    const aa = require("../services/order-agent-actions-flag") as typeof import("../services/order-agent-actions-flag");
    const om = require("../services/order-messages") as typeof import("../services/order-messages");
    const envs: NodeJS.ProcessEnv[] = [{} as any, { ORDER_AUTOCOMPLETE_GRACE_HOURS: "0", ORDER_AUTOCOMPLETE_DEFAULT_DAYS: "x", ORDER_AGENT_ACTIONS_ENABLED: "true", ORDER_MESSAGES_ENABLED: "1" } as any, { ORDER_AGENT_ACTIONS_ENABLED: "yes", ORDER_MESSAGES_ENABLED: "0" } as any];
    ok(envs.every((env) => {
      const f = tf.currentForProdusenterFacts(env);
      return f.autocompleteGraceHours === lc.orderAutocompleteGraceHours(env) && f.autocompleteDefaultDays === lc.orderAutocompleteDefaultDays(env)
        && f.agentActionsOn === aa.isOrderAgentActionsEnabled(env) && f.messagesOn === om.isOrderMessagesEnabled(env);
    }), "f-03: the facts equal the code's readers (order-lifecycle, order-agent-actions-flag, order-messages) for several envs");
  } catch (err: any) {
    ok(false, "unexpected error: " + String(err?.stack || err));
  }
  return { passed, failed, failures };
}

if (require.main === module) {
  runOwnerTodayT14cTests({ log: true }).then((r) => {
    console.info(`\nowner-today-t14c: ${r.passed} passed, ${r.failed} failed`);
    process.exit(r.failed ? 1 : 0);
  });
}
